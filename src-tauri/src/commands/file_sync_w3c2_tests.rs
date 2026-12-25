// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use super::*;
use crate::tauri_test_harness::{build_mock_app, global_test_serial};

struct TempDirGuard(PathBuf);

impl TempDirGuard {
    fn new(tag: &str) -> Self {
        let path = std::env::temp_dir().join(format!(
            "niko-fs-w3c2-{tag}-{}-{}",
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

fn make_task(
    id: &str,
    project_id: &str,
    rel: &str,
    status: FileChangeStatus,
    retry_count: u32,
) -> FileChangeTask {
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
        retry_count,
        error: None,
        needs_rerun: false,
    }
}

#[test]
fn worker_loop_covers_periodic_rescan_debounce_and_disconnect() {
    let _serial = global_test_serial();
    let _watcher_gen_guard = super::tests::WATCHER_GEN_TEST_LOCK
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    let (app, _win) = build_mock_app(|b| b);
    let handle = app.handle().clone();

    let dir = TempDirGuard::new("worker-loop");
    let root = dir.0.clone();
    fs::create_dir_all(root.join("QM")).unwrap();
    fs::write(root.join("QM/ch1.md"), b"# ch1").unwrap();
    ensure_sync_dir(&root).unwrap();

    let active_gen = WATCHER_GENERATION.fetch_add(1, Ordering::SeqCst) + 1;
    let (tx, rx) = mpsc::channel::<PathBuf>();
    let overflow = Arc::new(AtomicBool::new(false));
    let app_for_thread = handle.clone();
    let root_for_thread = root.clone();
    let cfg = SourceWatchConfig::default();

    let join = std::thread::spawn(move || {
        run_file_watcher_worker_loop(
            rx,
            overflow,
            app_for_thread,
            root_for_thread,
            "p-w3c2".to_string(),
            cfg,
            active_gen,
            Duration::from_millis(10),
            15,
            true,
        );
    });

    // 等一次 periodic rescan 超时触发
    std::thread::sleep(Duration::from_millis(35));
    // 发送变更路径走 debounce -> handle_changed_paths -> rescan
    tx.send(root.join("QM/ch1.md")).unwrap();
    std::thread::sleep(Duration::from_millis(45));
    drop(tx);
    join.join()
        .expect("worker loop should exit cleanly on disconnect");

    let snap = read_snapshot(&root).unwrap();
    assert!(snap.files.contains_key("QM/ch1.md"));

    // rescan_on = false 分支：收到路径后走 debounce + disconnect 退出
    let (tx2, rx2) = mpsc::channel::<PathBuf>();
    let overflow2 = Arc::new(AtomicBool::new(false));
    let app_for_thread2 = handle.clone();
    let root_for_thread2 = root.clone();
    let cfg2 = SourceWatchConfig::default();
    let join2 = std::thread::spawn(move || {
        run_file_watcher_worker_loop(
            rx2,
            overflow2,
            app_for_thread2,
            root_for_thread2,
            "p-w3c2".to_string(),
            cfg2,
            active_gen,
            Duration::from_millis(10),
            5000,
            false,
        );
    });
    tx2.send(root.join("ignored.bin")).unwrap();
    std::thread::sleep(Duration::from_millis(30));
    drop(tx2);
    join2
        .join()
        .expect("disabled rescan loop should exit cleanly");
}

#[test]
fn handle_changed_paths_and_rescan_roots_cover_empty_app_write_and_stale_gen() {
    let _serial = global_test_serial();
    let _watcher_gen_guard = super::tests::WATCHER_GEN_TEST_LOCK
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    let (app, _win) = build_mock_app(|b| b);
    let handle = app.handle().clone();

    let dir = TempDirGuard::new("changed-paths");
    let root = dir.0.clone();
    fs::create_dir_all(root.join("QM/sub")).unwrap();
    fs::create_dir_all(root.join("wiki")).unwrap();
    let doc = root.join("QM/sub/a.md");
    fs::write(&doc, b"hello").unwrap();
    let app_file = root.join("wiki/self.md");
    fs::write(&app_file, b"app").unwrap();
    fs::write(root.join("purpose.md"), b"purpose").unwrap();
    ensure_sync_dir(&root).unwrap();

    let mut snap = FileSnapshot::default();
    snap.files.insert(
        "QM/removed.md".to_string(),
        FileMeta {
            hash: Some("old".to_string()),
            size: 1,
            mtime_ms: 1,
        },
    );
    write_snapshot(&root, &snap).unwrap();

    let cfg = SourceWatchConfig::default();
    let active_gen = WATCHER_GENERATION.fetch_add(1, Ordering::SeqCst) + 1;

    // 1) 忽略扩展名且文件存在 -> rels 为空早退
    let ignored = root.join("noise.bin");
    fs::write(&ignored, b"x").unwrap();
    handle_changed_paths(&handle, &root, "p1", &cfg, active_gen, vec![ignored]).unwrap();

    // 2) app 写入抑制 + 目录遍历 + 已删除快照项
    mark_app_write_path(&app_file);
    handle_changed_paths(
        &handle,
        &root,
        "p1",
        &cfg,
        active_gen,
        vec![
            app_file.clone(),
            root.join("QM/sub"),
            root.join("QM/removed.md"),
        ],
    )
    .unwrap();

    let snap_after = read_snapshot(&root).unwrap();
    assert!(snap_after.files.contains_key("QM/sub/a.md"));
    assert!(snap_after.files.contains_key("wiki/self.md"));
    assert!(!snap_after.files.contains_key("QM/removed.md"));

    // 3) maybe_periodic_rescan：禁用 / 未到期 / 到期且过期 gen / 到期且活跃 gen
    let mut last = now_ms();
    maybe_periodic_rescan(
        &handle, &root, "p1", &cfg, active_gen, &mut last, 1000, false,
    );
    maybe_periodic_rescan(
        &handle, &root, "p1", &cfg, active_gen, &mut last, 60_000, true,
    );
    let mut due = now_ms() - 5_000;
    maybe_periodic_rescan(
        &handle,
        &root,
        "p1",
        &cfg,
        active_gen.wrapping_sub(1),
        &mut due,
        10,
        true,
    );
    let mut due_active = now_ms() - 5_000;
    maybe_periodic_rescan(
        &handle,
        &root,
        "p1",
        &cfg,
        active_gen,
        &mut due_active,
        10,
        true,
    );
    assert!(read_snapshot(&root)
        .unwrap()
        .files
        .contains_key("purpose.md"));

    // 4) rescan_watch_roots 过期 gen 直接返回 Ok
    rescan_watch_roots(&handle, &root, "p1", &cfg, active_gen.wrapping_sub(1)).unwrap();

    // 5) maybe_periodic_rescan 错误分支：传入文件而非目录
    let file_as_root = root.join("not_a_dir.txt");
    fs::write(&file_as_root, b"x").unwrap();
    let mut due_err = now_ms() - 5_000;
    maybe_periodic_rescan(
        &handle,
        &file_as_root,
        "p1",
        &cfg,
        active_gen,
        &mut due_err,
        10,
        true,
    );
}

#[test]
fn prepare_start_stop_and_queue_edge_branches() {
    let _serial = global_test_serial();
    let _watcher_gen_guard = super::tests::WATCHER_GEN_TEST_LOCK
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    let (app, _win) = build_mock_app(|b| b);
    let handle = app.handle().clone();

    let dir = TempDirGuard::new("start-stop");
    let root = dir.0.clone();
    fs::create_dir_all(root.join("QM")).unwrap();
    fs::write(root.join("QM/doc.md"), b"doc").unwrap();
    crate::fs_scope::init_app_dirs(crate::fs_scope::AppDirs::default());
    crate::fs_scope::grant_dir_subtree(&root).expect("grant root");

    let proj_str = root.to_string_lossy().to_string();

    // 1) start_project_file_watcher_blocking 成功并验证 stop_sync / clear_watcher
    let (watcher, out_root, queue, _gen) =
        start_project_file_watcher_blocking(&handle, "p-start", &proj_str, None)
            .expect("start watcher blocking");
    assert_eq!(out_root, root);
    assert!(queue.tasks.is_empty());

    let state = FileSyncState::default();
    let _ = state
        .set_watcher(
            Some(watcher),
            Some("p-start".to_string()),
            Some(root.clone()),
        )
        .unwrap();
    state.stop_sync();
    state.clear_watcher().unwrap();

    // 2) prepare_project_file_watcher 目标是文件而非目录 -> 报错
    let bad_file = root.join("as_file.txt");
    fs::write(&bad_file, b"f").unwrap();
    assert!(prepare_project_file_watcher(
        "p-bad",
        &bad_file.to_string_lossy(),
        None,
        &mut |_| {},
        &mut |_| {},
    )
    .is_err());

    // 3) enqueue_paths 空集合早退 & enqueue_paths_with_snapshot 新建 / 未变化
    ensure_sync_dir(&root).unwrap();
    enqueue_paths(&root, "p-q", BTreeSet::new()).unwrap();
    let snap = read_snapshot(&root).unwrap();
    enqueue_paths_with_snapshot(
        &root,
        "p-q",
        BTreeSet::from(["QM/nonexistent.md".to_string()]),
        snap,
    )
    .unwrap();

    // 4) upsert_task: Processing -> needs_rerun, Failed(<MAX) -> Pending, Failed(>=MAX) -> keep Failed
    let mut q = FileChangeQueue {
        version: 1,
        tasks: vec![
            make_task(
                "t-proc",
                "p-q",
                "QM/proc.md",
                FileChangeStatus::Processing,
                0,
            ),
            make_task(
                "t-fail-low",
                "p-q",
                "QM/low.md",
                FileChangeStatus::Failed,
                1,
            ),
            make_task(
                "t-fail-max",
                "p-q",
                "QM/max.md",
                FileChangeStatus::Failed,
                MAX_RETRY_COUNT,
            ),
        ],
    };
    let now = now_ms();
    upsert_task(
        &mut q,
        "p-q",
        "QM/proc.md",
        FileChangeKind::Modified,
        None,
        None,
        now,
    );
    assert!(q.tasks[0].needs_rerun);
    upsert_task(
        &mut q,
        "p-q",
        "QM/low.md",
        FileChangeKind::Modified,
        None,
        None,
        now,
    );
    assert_eq!(q.tasks[1].status, FileChangeStatus::Pending);
    upsert_task(
        &mut q,
        "p-q",
        "QM/max.md",
        FileChangeKind::Modified,
        None,
        None,
        now,
    );
    assert_eq!(q.tasks[2].status, FileChangeStatus::Failed);
    assert!(q.tasks[2]
        .error
        .as_deref()
        .unwrap_or("")
        .contains("Retry limit"));

    // 5) process_queue_with_final_queue 空队列直接回调并返回 Ok
    write_queue(
        &root,
        &FileChangeQueue {
            version: 1,
            tasks: vec![],
        },
    )
    .unwrap();
    let mut q_calls = 0usize;
    let (changed, final_q) =
        process_queue_with_final_queue(&root, "p-q", &mut |_| q_calls += 1, &mut |_| {}).unwrap();
    assert!(changed.is_empty());
    assert!(final_q.tasks.is_empty());
    assert_eq!(q_calls, 1);

    // 6) enqueue_rescan_changes_for_prefixes 覆盖空 rels 与 file/dir prefix
    enqueue_rescan_changes_for_prefixes(
        &root,
        "p-q",
        &["purpose.md", "QM", "missing_dir"],
        &SourceWatchConfig::default(),
    )
    .unwrap();
    assert!(
        !read_queue(&root).unwrap().tasks.is_empty()
            || read_snapshot(&root)
                .unwrap()
                .files
                .contains_key("QM/doc.md")
    );
}
