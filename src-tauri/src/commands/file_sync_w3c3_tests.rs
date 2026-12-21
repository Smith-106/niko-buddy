// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use super::*;
use crate::tauri_test_harness::{build_mock_app, global_test_serial};

struct TempDirGuard(PathBuf);

impl TempDirGuard {
    fn new(tag: &str) -> Self {
        let path = std::env::temp_dir().join(format!(
            "nb-fs-w3c3-{tag}-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4().simple()
        ));
        fs::create_dir_all(&path).expect("create temp dir");
        Self(path)
    }
}

impl Drop for TempDirGuard {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

fn make_task(id: &str, project_id: &str, rel: &str, status: FileChangeStatus) -> FileChangeTask {
    let now = now_ms();
    FileChangeTask {
        id: id.to_string(),
        project_id: project_id.to_string(),
        path: rel.to_string(),
        kind: FileChangeKind::Modified,
        status,
        hash_before: None,
        hash_after: None,
        size: None,
        mtime_ms: None,
        created_at: now,
        updated_at: now,
        retry_count: 0,
        error: None,
        needs_rerun: false,
    }
}

#[test]
fn w3c3_drain_pending_paths_handles_overflow_every_256_entries() {
    let tmp = TempDirGuard::new("drain");
    let root = tmp.0.clone();
    let (tx, rx) = mpsc::channel::<PathBuf>();
    let overflow = AtomicBool::new(true);
    let mut pending = BTreeSet::new();

    for i in 0..260 {
        tx.send(root.join(format!("QM/ch-{i}.md"))).unwrap();
    }
    drop(tx);

    drain_pending_paths(&rx, &overflow, &mut pending, &root);
    assert!(pending.len() >= 260);
    assert!(!overflow.load(Ordering::Relaxed));
}

#[test]
fn w3c3_worker_loop_rescan_off_idle_disconnect_and_watcher_state_edges() {
    let _serial = global_test_serial();
    let _gen_guard = super::tests::WATCHER_GEN_TEST_LOCK
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    let (app, _win) = build_mock_app(|b| b);
    let handle = app.handle().clone();
    let tmp = TempDirGuard::new("worker-off");
    let root = tmp.0.clone();
    ensure_sync_dir(&root).unwrap();
    let active_gen = WATCHER_GENERATION.fetch_add(1, Ordering::SeqCst) + 1;

    // rescan_on = false，未收到任何路径直接断开（命中 rx.recv() => Err(_) => break）
    let (tx, rx) = mpsc::channel::<PathBuf>();
    let overflow = Arc::new(AtomicBool::new(false));
    let handle_c = handle.clone();
    let root_c = root.clone();
    let join = std::thread::spawn(move || {
        run_file_watcher_worker_loop(
            rx,
            overflow,
            handle_c,
            root_c,
            "p-w3c3".to_string(),
            SourceWatchConfig::default(),
            active_gen,
            Duration::from_millis(10),
            5000,
            false,
        );
    });
    drop(tx);
    join.join().expect("idle rescan-off loop should exit");

    // stop_sync 在无 watcher 状态下仍安全执行
    let state = FileSyncState::default();
    state.stop_sync();
    assert!(state.take_watcher().unwrap().0.is_none());

    // path_is_confirmed_absent 区分存在与不存在
    let existing = root.join("exists.md");
    fs::write(&existing, b"ok").unwrap();
    assert!(!path_is_confirmed_absent(&existing));
    assert!(path_is_confirmed_absent(&root.join("missing.md")));
}

#[test]
fn w3c3_dyn_inner_helpers_rescan_prefixes_and_queue_error_paths() {
    let _serial = global_test_serial();
    let _gen_guard = super::tests::WATCHER_GEN_TEST_LOCK
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    let tmp = TempDirGuard::new("dyn-helpers");
    let root = tmp.0.clone();
    fs::create_dir_all(root.join("QM")).unwrap();
    fs::create_dir_all(root.join("wiki")).unwrap();
    fs::write(root.join("purpose.md"), b"purpose v1").unwrap();
    fs::write(root.join("QM/ch1.md"), b"chapter 1").unwrap();
    fs::write(root.join("wiki/entity.md"), b"entity 1").unwrap();
    let proj_str = root.to_string_lossy().to_string();

    crate::fs_scope::with_test_scope_override(false, None, || {
        let mut q_calls = 0usize;
        let mut c_calls = 0usize;
        let (_, _, gen) = prepare_project_file_watcher(
            "p-w3c3",
            &proj_str,
            None,
            &mut |_| q_calls += 1,
            &mut |tasks| c_calls += tasks.len(),
        )
        .expect("prepare watcher ok");
        assert!(gen > 0);
        assert!(q_calls >= 1);
        assert!(c_calls >= 3);

        // 文件与目录内容未变：再次 prefix rescan 应命中 unchanged 且保持队列为空
        enqueue_rescan_changes_for_prefixes(
            &root,
            "p-w3c3",
            &["purpose.md", "QM", "wiki"],
            &SourceWatchConfig::default(),
        )
        .expect("prefix rescan ok");

        // 删除已知文件并新增文件 -> rescan_project_files_inner 检出
        fs::remove_file(root.join("QM/ch1.md")).unwrap();
        fs::write(root.join("QM/ch2.md"), b"chapter 2").unwrap();
        let res = rescan_project_files_inner(
            "p-w3c3",
            &proj_str,
            None,
            &mut |_| q_calls += 1,
            &mut |tasks| c_calls += tasks.len(),
        )
        .expect("rescan ok");
        assert!(res.changed_tasks.iter().any(|t| t.path == "QM/ch2.md"));
        assert!(res.changed_tasks.iter().any(|t| t.path == "QM/ch1.md"));

        // retry / ignore 路径走 &mut dyn FnMut
        write_queue(
            &root,
            &FileChangeQueue {
                version: 1,
                tasks: vec![
                    make_task("t-retry", "p-w3c3", "QM/ch2.md", FileChangeStatus::Failed),
                    make_task("t-ign", "p-w3c3", "QM/ign.md", FileChangeStatus::Pending),
                ],
            },
        )
        .unwrap();
        let after_ign =
            ignore_file_change_task_inner("p-w3c3", &proj_str, "t-ign", &mut |_| q_calls += 1)
                .expect("ignore ok");
        assert_eq!(after_ign.tasks.len(), 1);
        let after_retry = retry_file_change_task_inner(
            "p-w3c3",
            &proj_str,
            "t-retry",
            &mut |_| q_calls += 1,
            &mut |_| {},
        )
        .expect("retry ok");
        assert!(after_retry.tasks.is_empty());

        // update_result Err 分支：回调在 processing emit 后把 snapshot 文件替换成目录
        let snap_path = root.join(SNAPSHOT_FILE);
        write_queue(
            &root,
            &FileChangeQueue {
                version: 1,
                tasks: vec![make_task(
                    "t-snap-err",
                    "p-w3c3",
                    "wiki/entity.md",
                    FileChangeStatus::Pending,
                )],
            },
        )
        .unwrap();
        let mut flipped = false;
        let mut err_flushed = 0usize;
        let err = process_queue_with_final_queue(
            &root,
            "p-w3c3",
            &mut |_| {
                if !flipped {
                    flipped = true;
                    let _ = fs::remove_file(&snap_path);
                    let _ = fs::create_dir_all(&snap_path);
                }
            },
            &mut |tasks| err_flushed += tasks.len(),
        )
        .expect_err("snapshot dir replacement must fail update");
        assert!(!err.is_empty());
        assert_eq!(err_flushed, 0);
    });
}
