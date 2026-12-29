// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use super::*;
use crate::tauri_test_harness::{build_mock_app, global_test_serial, global_test_serial_async};
use tauri::Manager;

struct TempDirGuard(PathBuf);

impl TempDirGuard {
    fn new(tag: &str) -> Self {
        let path = std::env::temp_dir().join(format!(
            "nb-fs-w3c5-{tag}-{}-{}",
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

fn pending_task_json(id: &str, project_id: &str, rel: &str) -> FileChangeTask {
    serde_json::from_value(serde_json::json!({
        "id": id,
        "projectId": project_id,
        "path": rel,
        "kind": "modified",
        "status": "pending",
        "hashBefore": null,
        "hashAfter": null,
        "size": 5,
        "mtimeMs": 1000,
        "createdAt": 1000,
        "updatedAt": 1000,
        "retryCount": 0,
        "error": null,
        "needsRerun": false,
    }))
    .expect("deserialize task")
}

fn poisoned_file_sync_state() -> FileSyncState {
    let state = FileSyncState::default();
    let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        let _guard = state.inner.lock().unwrap();
        panic!("intentional mutex poison for test");
    }));
    state
}

#[test]
fn w3c5_file_sync_prepare_rescan_retry_enqueue_and_queue_flip_errors() {
    let _serial = global_test_serial();
    let _wgen = super::tests::WATCHER_GEN_TEST_LOCK
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    let tmp = TempDirGuard::new("matrix");

    crate::fs_scope::init_app_dirs(crate::fs_scope::AppDirs::default());
    crate::fs_scope::grant_dir_subtree(&tmp.0).expect("grant tmp root");

    // 1) prepare_project_file_watcher fails when snapshot path is a directory (L179)
    let p_snap_dir = tmp.0.join("snap-dir");
    fs::create_dir_all(p_snap_dir.join(SNAPSHOT_FILE)).unwrap();
    assert!(prepare_project_file_watcher(
        "p1",
        &p_snap_dir.to_string_lossy(),
        None,
        &mut |_| {},
        &mut |_| {},
    )
    .is_err());

    // 2) prepare_project_file_watcher fails in process_queue_inner via on_queue flip (L180)
    let p_flip_prep = tmp.0.join("flip-prep");
    fs::create_dir_all(p_flip_prep.join(".niko-buddy")).unwrap();
    write_queue(
        &p_flip_prep,
        &FileChangeQueue {
            version: 1,
            tasks: vec![pending_task_json("t1", "p1", "QM/ch01.md")],
        },
    )
    .unwrap();
    let flip_root = p_flip_prep.clone();
    let mut flipped = false;
    assert!(prepare_project_file_watcher(
        "p1",
        &p_flip_prep.to_string_lossy(),
        None,
        &mut |_| {
            if !flipped {
                flipped = true;
                let snap = flip_root.join(SNAPSHOT_FILE);
                let _ = fs::remove_file(&snap);
                let _ = fs::create_dir_all(&snap);
            }
        },
        &mut |_| {},
    )
    .is_err());

    // 3) rescan_project_files_inner fails when .niko-buddy is a regular file (L453)
    let p_nb_file = tmp.0.join("nb-file");
    fs::create_dir_all(&p_nb_file).unwrap();
    fs::write(p_nb_file.join(".niko-buddy"), b"not-a-dir").unwrap();
    assert!(rescan_project_files_inner(
        "p1",
        &p_nb_file.to_string_lossy(),
        None,
        &mut |_| {},
        &mut |_| {},
    )
    .is_err());

    // 4) rescan_project_files_inner & retry_file_change_task_inner fail via on_queue flip (L456, L506)
    let p_flip_rescan = tmp.0.join("flip-rescan");
    fs::create_dir_all(p_flip_rescan.join(".niko-buddy")).unwrap();
    write_queue(
        &p_flip_rescan,
        &FileChangeQueue {
            version: 1,
            tasks: vec![pending_task_json("t2", "p1", "QM/ch02.md")],
        },
    )
    .unwrap();
    let fr = p_flip_rescan.clone();
    let mut flipped_r = false;
    assert!(rescan_project_files_inner(
        "p1",
        &p_flip_rescan.to_string_lossy(),
        None,
        &mut |_| {
            if !flipped_r {
                flipped_r = true;
                let q = fr.join(".niko-buddy/file-change-queue.json");
                let _ = fs::remove_file(&q);
                let _ = fs::create_dir_all(&q);
            }
        },
        &mut |_| {},
    )
    .is_err());

    let p_flip_retry = tmp.0.join("flip-retry");
    fs::create_dir_all(p_flip_retry.join(".niko-buddy")).unwrap();
    write_queue(
        &p_flip_retry,
        &FileChangeQueue {
            version: 1,
            tasks: vec![pending_task_json("t3", "p1", "QM/ch03.md")],
        },
    )
    .unwrap();
    let ft = p_flip_retry.clone();
    let mut flipped_t = false;
    assert!(retry_file_change_task_inner(
        "p1",
        &p_flip_retry.to_string_lossy(),
        "t3",
        &mut |_| {
            if !flipped_t {
                flipped_t = true;
                let q = ft.join(".niko-buddy/file-change-queue.json");
                let _ = fs::remove_file(&q);
                let _ = fs::create_dir_all(&q);
            }
        },
        &mut |_| {},
    )
    .is_err());

    // 5) enqueue_paths snapshot dir (L880), NUL rel (L896), missing rel (L921), queue dir (L931)
    assert!(enqueue_paths(&p_snap_dir, "p1", BTreeSet::from(["QM/a.md".to_string()])).is_err());

    let p_enq = tmp.0.join("enq");
    fs::create_dir_all(p_enq.join(".niko-buddy")).unwrap();
    assert!(enqueue_paths_with_snapshot(
        &p_enq,
        "p1",
        BTreeSet::from(["bad\0rel.md".to_string()]),
        FileSnapshot::default(),
    )
    .is_err());
    assert!(enqueue_paths_with_snapshot(
        &p_enq,
        "p1",
        BTreeSet::from(["QM/missing.md".to_string()]),
        FileSnapshot::default(),
    )
    .is_ok());

    let p_qdir = tmp.0.join("qdir");
    fs::create_dir_all(p_qdir.join("QM")).unwrap();
    fs::write(p_qdir.join("QM/new.md"), b"hello").unwrap();
    fs::create_dir_all(p_qdir.join(".niko-buddy/file-change-queue.json")).unwrap();
    assert!(enqueue_paths_with_snapshot(
        &p_qdir,
        "p1",
        BTreeSet::from(["QM/new.md".to_string()]),
        FileSnapshot::default(),
    )
    .is_err());

    // 6) process_queue_with_final_queue on_queue flips queue file to directory (L1077)
    let p_pq = tmp.0.join("pq-flip");
    fs::create_dir_all(p_pq.join(".niko-buddy")).unwrap();
    write_queue(
        &p_pq,
        &FileChangeQueue {
            version: 1,
            tasks: vec![pending_task_json("t4", "p1", "QM/ch04.md")],
        },
    )
    .unwrap();
    let pq_root = p_pq.clone();
    let mut flipped_pq = false;
    assert!(process_queue_with_final_queue(
        &p_pq,
        "p1",
        &mut |_| {
            if !flipped_pq {
                flipped_pq = true;
                let q = pq_root.join(".niko-buddy/file-change-queue.json");
                let _ = fs::remove_file(&q);
                let _ = fs::create_dir_all(&q);
            }
        },
        &mut |_| {},
    )
    .is_err());
}

#[tokio::test]
async fn w3c5_start_and_stop_project_file_watcher_error_and_poison_paths() {
    let _serial = global_test_serial_async().await;
    let tmp = TempDirGuard::new("watcher-cmd");
    let proj = tmp.0.join("proj");
    fs::create_dir_all(&proj).unwrap();

    crate::fs_scope::init_app_dirs(crate::fs_scope::AppDirs::default());
    crate::fs_scope::grant_dir_subtree(&tmp.0).expect("grant tmp root");

    let (app, _win) = build_mock_app(|b| b.manage(poisoned_file_sync_state()));

    // Out-of-scope path hits L407
    #[cfg(windows)]
    let outside = r"C:\Windows\System32\niko-fs-w3c5-deny";
    #[cfg(not(windows))]
    let outside = "/etc/niko-fs-w3c5-deny";
    assert!(start_project_file_watcher(
        app.handle().clone(),
        app.state::<FileSyncState>(),
        "p1".to_string(),
        outside.to_string(),
        None,
    )
    .await
    .is_err());

    // Valid project path with poisoned FileSyncState hits L411
    let set_err = start_project_file_watcher(
        app.handle().clone(),
        app.state::<FileSyncState>(),
        "p1".to_string(),
        proj.to_string_lossy().to_string(),
        None,
    )
    .await
    .expect_err("poisoned state must fail set_watcher");
    assert!(set_err.contains("poisoned"), "unexpected error: {set_err}");

    // Poisoned FileSyncState in stop_project_file_watcher hits L431
    let stop_err = stop_project_file_watcher(app.state::<FileSyncState>())
        .await
        .expect_err("poisoned state must fail take_watcher");
    assert!(
        stop_err.contains("poisoned"),
        "unexpected error: {stop_err}"
    );

    // Clean state stop_project_file_watcher covers L426 happy path
    let (clean_app, _w2) = build_mock_app(|b| b.manage(FileSyncState::default()));
    stop_project_file_watcher(clean_app.state::<FileSyncState>())
        .await
        .expect("clean stop must succeed");
}

#[cfg(unix)]
mod unix_tests {
    use super::*;
    use std::os::unix::fs::PermissionsExt;

    struct ModeRestoreGuard(Vec<(PathBuf, u32)>);

    impl ModeRestoreGuard {
        fn new() -> Self {
            Self(Vec::new())
        }

        fn set_mode(&mut self, path: &Path, mode: u32) -> std::io::Result<()> {
            let orig = fs::symlink_metadata(path)?.permissions().mode();
            fs::set_permissions(path, fs::Permissions::from_mode(mode))?;
            self.0.push((path.to_path_buf(), orig));
            Ok(())
        }
    }

    impl Drop for ModeRestoreGuard {
        fn drop(&mut self) {
            for (path, mode) in self.0.iter().rev() {
                let _ = fs::set_permissions(path, fs::Permissions::from_mode(*mode));
            }
        }
    }

    #[test]
    fn w3c5_unix_file_sync_permission_errors() {
        let _serial = global_test_serial();
        let _wgen = super::super::tests::WATCHER_GEN_TEST_LOCK
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let tmp = TempDirGuard::new("unix-perm");

        crate::fs_scope::init_app_dirs(crate::fs_scope::AppDirs::default());
        crate::fs_scope::grant_dir_subtree(&tmp.0).expect("grant tmp root");

        let proj = tmp.0.join("proj");
        let nb = proj.join(".niko-buddy");
        fs::create_dir_all(proj.join("QM")).unwrap();
        fs::create_dir_all(&nb).unwrap();
        let ch = proj.join("QM/ch01.md");
        fs::write(&ch, b"hello").unwrap();

        let mut probe_modes = ModeRestoreGuard::new();
        probe_modes.set_mode(&nb, 0o555).unwrap();
        if fs::write(nb.join(".probe"), b"x").is_ok() {
            // Running as root: skip chmod-based assertions cleanly.
            return;
        }
        drop(probe_modes);

        // Seed queue with one pending task and snapshot with app-written file so L611 triggers.
        let app_file = proj.join("QM/app-written.md");
        fs::write(&app_file, b"app").unwrap();
        let mut init_snap = FileSnapshot {
            version: 1,
            updated_at: now_ms(),
            files: BTreeMap::new(),
        };
        init_snap.files.insert(
            "QM/app-written.md".to_string(),
            FileMeta {
                hash: None,
                size: 3,
                mtime_ms: 1000,
            },
        );
        write_snapshot(&proj, &init_snap).unwrap();
        write_queue(
            &proj,
            &FileChangeQueue {
                version: 1,
                tasks: vec![pending_task_json("t1", "p1", "QM/ch01.md")],
            },
        )
        .unwrap();

        let (app, _win) = build_mock_app(|b| b.manage(FileSyncState::default()));
        let active_gen = WATCHER_GENERATION.load(Ordering::SeqCst);

        // 1) Read-only .niko-buddy hits L543 (ignore_file_change_task_inner) and L1045 (process_queue_with_final_queue)
        let mut nb_ro = ModeRestoreGuard::new();
        nb_ro.set_mode(&nb, 0o555).unwrap();
        assert!(
            ignore_file_change_task_inner("p1", &proj.to_string_lossy(), "t1", &mut |_| {})
                .is_err()
        );
        assert!(process_queue_with_final_queue(&proj, "p1", &mut |_| {}, &mut |_| {}).is_err());

        // 2) handle_changed_paths with app-written ignored path & read-only .niko-buddy hits L611
        mark_app_write_path(&app_file);
        assert!(handle_changed_paths(
            app.handle(),
            &proj,
            "p1",
            &SourceWatchConfig::default(),
            active_gen,
            vec![app_file],
        )
        .is_err());
        drop(nb_ro);

        // 3) chmod 0o000 on QM/ch01.md hits L910 (hydrate_meta_hash) and L619 (handle_changed_paths)
        let mut ch_ro = ModeRestoreGuard::new();
        ch_ro.set_mode(&ch, 0o000).unwrap();
        if fs::read(&ch).is_ok() {
            return;
        }
        assert!(enqueue_paths_with_snapshot(
            &proj,
            "p1",
            BTreeSet::from(["QM/ch01.md".to_string()]),
            FileSnapshot::default(),
        )
        .is_err());
        assert!(handle_changed_paths(
            app.handle(),
            &proj,
            "p1",
            &SourceWatchConfig::default(),
            active_gen,
            vec![ch],
        )
        .is_err());
    }

    #[test]
    fn w3c6_unix_file_sync_supplemental_watch_and_commit_write_errors() {
        let _serial = global_test_serial();
        let _wgen = super::super::tests::WATCHER_GEN_TEST_LOCK
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let tmp = TempDirGuard::new("w3c6-unix");

        crate::fs_scope::init_app_dirs(crate::fs_scope::AppDirs::default());
        crate::fs_scope::grant_dir_subtree(&tmp.0).expect("grant tmp root");

        // Probe non-root enforcement before chmod-based assertions.
        let probe_dir = tmp.0.join("probe");
        fs::create_dir_all(&probe_dir).unwrap();
        let mut probe = ModeRestoreGuard::new();
        probe.set_mode(&probe_dir, 0o555).unwrap();
        if fs::write(probe_dir.join(".probe"), b"x").is_ok() {
            return;
        }
        drop(probe);

        let (app, _win) = build_mock_app(|b| b.manage(FileSyncState::default()));

        // 1) supplemental_watch_dirs points to unreadable dir outside root -> hits L366-371
        let outside_qm = tmp.0.join("outside-qm");
        fs::create_dir_all(&outside_qm).unwrap();
        let mut qm_guard = ModeRestoreGuard::new();
        qm_guard.set_mode(&outside_qm, 0o000).unwrap();
        if fs::read_dir(&outside_qm).is_err() {
            let p_sup = tmp.0.join("proj-sup");
            fs::create_dir_all(&p_sup).unwrap();
            std::os::unix::fs::symlink(&outside_qm, p_sup.join("QM")).unwrap();
            let _ = start_project_file_watcher_blocking(
                app.handle(),
                "p-sup",
                &p_sup.to_string_lossy(),
                None,
            );
        }
        drop(qm_guard);

        // 2) write_snapshot fails inside process_queue_with_final_queue (L1128)
        let p_snap_ro = tmp.0.join("proj-snap-ro");
        let nb_snap = p_snap_ro.join(".niko-buddy");
        fs::create_dir_all(p_snap_ro.join("QM")).unwrap();
        fs::create_dir_all(&nb_snap).unwrap();
        fs::write(p_snap_ro.join("QM/ch01.md"), b"hello").unwrap();
        write_queue(
            &p_snap_ro,
            &FileChangeQueue {
                version: 1,
                tasks: vec![pending_task_json("tsnap", "p-s", "QM/ch01.md")],
            },
        )
        .unwrap();
        let mut snap_guard: Option<ModeRestoreGuard> = None;
        let nb_snap_clone = nb_snap.clone();
        let res_snap = process_queue_with_final_queue(
            &p_snap_ro,
            "p-s",
            &mut |_| {
                if snap_guard.is_none() {
                    let mut g = ModeRestoreGuard::new();
                    let _ = g.set_mode(&nb_snap_clone, 0o555);
                    snap_guard = Some(g);
                }
            },
            &mut |_| {},
        );
        drop(snap_guard);
        assert!(res_snap.is_err(), "write_snapshot failure must propagate");

        // 3) write_queue fails with snapshot_dirty=false (task removed in on_queue) (L1133)
        let p_q_ro = tmp.0.join("proj-q-ro");
        let nb_q = p_q_ro.join(".niko-buddy");
        fs::create_dir_all(p_q_ro.join("QM")).unwrap();
        fs::create_dir_all(&nb_q).unwrap();
        fs::write(p_q_ro.join("QM/ch01.md"), b"hello").unwrap();
        write_queue(
            &p_q_ro,
            &FileChangeQueue {
                version: 1,
                tasks: vec![pending_task_json("tqueue", "p-q", "QM/ch01.md")],
            },
        )
        .unwrap();
        let mut q_guard: Option<ModeRestoreGuard> = None;
        let p_q_clone = p_q_ro.clone();
        let nb_q_clone = nb_q.clone();
        let res_q = process_queue_with_final_queue(
            &p_q_ro,
            "p-q",
            &mut |_| {
                if q_guard.is_none() {
                    let _ = write_queue(
                        &p_q_clone,
                        &FileChangeQueue {
                            version: 1,
                            tasks: vec![],
                        },
                    );
                    let mut g = ModeRestoreGuard::new();
                    let _ = g.set_mode(&nb_q_clone, 0o555);
                    q_guard = Some(g);
                }
            },
            &mut |_| {},
        );
        drop(q_guard);
        assert!(res_q.is_err(), "write_queue failure must propagate");
    }
}

#[test]
fn w3c6_file_sync_rescan_overflow_collect_known_and_midflight_delete() {
    let _serial = global_test_serial();
    let _wgen = super::tests::WATCHER_GEN_TEST_LOCK
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    let tmp = TempDirGuard::new("w3c6-cross");
    let root = tmp.0.clone();
    fs::create_dir_all(root.join("QM")).unwrap();
    fs::create_dir_all(root.join(".niko-buddy")).unwrap();
    fs::write(root.join("QM/ch01.md"), b"hello").unwrap();
    fs::write(root.join("purpose.md"), b"purpose").unwrap();

    crate::fs_scope::init_app_dirs(crate::fs_scope::AppDirs::default());
    crate::fs_scope::grant_dir_subtree(&tmp.0).expect("grant tmp root");

    let (app, _win) = build_mock_app(|b| b.manage(FileSyncState::default()));
    let active_gen = WATCHER_GENERATION.load(Ordering::SeqCst);

    // 1) run_file_watcher_worker_loop: overflow set before rescan timeout skips rescan (L252)
    let (tx, rx) = mpsc::sync_channel::<PathBuf>(8);
    let overflow = Arc::new(AtomicBool::new(false));
    let overflow_bg = Arc::clone(&overflow);
    let root_loop = root.clone();
    let handle_loop = app.handle().clone();
    let worker = std::thread::spawn(move || {
        run_file_watcher_worker_loop(
            rx,
            overflow,
            handle_loop,
            root_loop,
            "p-ov".to_string(),
            SourceWatchConfig::default(),
            active_gen,
            Duration::from_millis(20),
            80,
            true,
        );
    });
    std::thread::sleep(Duration::from_millis(25));
    overflow_bg.store(true, Ordering::Relaxed);
    std::thread::sleep(Duration::from_millis(120));
    drop(tx);
    worker.join().expect("overflow worker loop exits cleanly");

    // 2) collect_known_paths on directory inserts watched file (L720)
    let cfg = SourceWatchConfig::default();
    let rules = SourceWatchRules::new(&cfg);
    let mut rels = BTreeSet::new();
    collect_known_paths(
        &root,
        &root.join("QM"),
        &FileSnapshot::default(),
        &mut rels,
        &rules,
    );
    assert!(rels.contains("QM/ch01.md"));

    // 3) enqueue_rescan_changes & enqueue_rescan_changes_for_prefixes (L797, L837-838, L844, L854)
    let fresh_root = tmp.0.join("fresh");
    fs::create_dir_all(fresh_root.join("QM")).unwrap();
    fs::create_dir_all(fresh_root.join(".niko-buddy")).unwrap();
    fs::write(fresh_root.join("QM/new.md"), b"new-body").unwrap();
    fs::write(fresh_root.join("purpose.md"), b"purpose-body").unwrap();
    enqueue_rescan_changes(&fresh_root, "p-f", &cfg).expect("enqueue rescan");
    assert!(!read_queue(&fresh_root).unwrap().tasks.is_empty());

    let pfx_root = tmp.0.join("pfx");
    fs::create_dir_all(pfx_root.join("QM")).unwrap();
    fs::create_dir_all(pfx_root.join(".niko-buddy")).unwrap();
    fs::write(pfx_root.join("QM/p.md"), b"pfx").unwrap();
    fs::write(pfx_root.join("purpose.md"), b"purpose-pfx").unwrap();
    enqueue_rescan_changes_for_prefixes(&pfx_root, "p-p", &["purpose.md", "QM"], &cfg)
        .expect("enqueue prefixes");
    let pfx_paths: BTreeSet<String> = read_queue(&pfx_root)
        .unwrap()
        .tasks
        .into_iter()
        .map(|t| t.path)
        .collect();
    assert!(pfx_paths.contains("QM/p.md"));
    assert!(pfx_paths.contains("purpose.md"));

    // 4) handle_changed_paths with directory containing new watched file (L601)
    let dir_root = tmp.0.join("dir-chg");
    fs::create_dir_all(dir_root.join("QM")).unwrap();
    fs::create_dir_all(dir_root.join(".niko-buddy")).unwrap();
    fs::write(dir_root.join("QM/from_dir.md"), b"from-dir").unwrap();
    handle_changed_paths(
        app.handle(),
        &dir_root,
        "p-d",
        &cfg,
        active_gen,
        vec![dir_root.join("QM")],
    )
    .expect("handle dir change");
    assert!(read_snapshot(&dir_root)
        .unwrap()
        .files
        .contains_key("QM/from_dir.md"));

    // 5) process_queue_with_final_queue task deleted mid-flight hits L1122
    let del_root = tmp.0.join("midflight-del");
    fs::create_dir_all(del_root.join(".niko-buddy")).unwrap();
    write_queue(
        &del_root,
        &FileChangeQueue {
            version: 1,
            tasks: vec![pending_task_json("tdel", "p-del", "QM/ch01.md")],
        },
    )
    .unwrap();
    let del_clone = del_root.clone();
    let mut cleared = false;
    let (done, final_q) = process_queue_with_final_queue(
        &del_root,
        "p-del",
        &mut |_| {
            if !cleared {
                cleared = true;
                let _ = write_queue(
                    &del_clone,
                    &FileChangeQueue {
                        version: 1,
                        tasks: vec![],
                    },
                );
            }
        },
        &mut |_| {},
    )
    .expect("mid-flight deletion must succeed cleanly");
    assert!(done.is_empty());
    assert!(final_q.tasks.is_empty());
}

#[cfg(unix)]
#[test]
fn w3c7_unix_handle_changed_paths_surfaces_eloop_errors() {
    use std::os::unix::fs::symlink;

    let _serial = global_test_serial();
    let _wgen = super::tests::WATCHER_GEN_TEST_LOCK
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    let tmp = TempDirGuard::new("w3c7-eloop");
    let root = tmp.0.clone();
    fs::create_dir_all(root.join("QM")).expect("mkdir QM");
    fs::create_dir_all(root.join(".niko-buddy")).expect("mkdir .niko-buddy");

    crate::fs_scope::init_app_dirs(crate::fs_scope::AppDirs::default());
    crate::fs_scope::grant_dir_subtree(&tmp.0).expect("grant tmp root");

    let (app, _win) = build_mock_app(|b| b.manage(FileSyncState::default()));
    let active_gen = WATCHER_GENERATION.load(Ordering::SeqCst);
    let cfg = SourceWatchConfig::default();

    // L611: root-proof ELOOP through app_write_ignored -> sync_snapshot_paths -> read_meta.
    let loop_a = root.join("QM/loop_a.md");
    let loop_b = root.join("QM/loop_b.md");
    symlink(&loop_b, &loop_a).expect("symlink loop_a");
    symlink(&loop_a, &loop_b).expect("symlink loop_b");
    mark_app_write_path(&loop_a);
    let err_sync = handle_changed_paths(
        app.handle(),
        &root,
        "p-eloop-sync",
        &cfg,
        active_gen,
        vec![loop_a],
    )
    .expect_err("app-ignored symlink loop must fail sync_snapshot_paths");
    assert!(err_sync.contains("metadata failed for"), "{err_sync}");

    // L619: root-proof ELOOP through enqueue_paths -> read_meta_fast.
    let loop_c = root.join("QM/loop_c.md");
    let loop_d = root.join("QM/loop_d.md");
    symlink(&loop_d, &loop_c).expect("symlink loop_c");
    symlink(&loop_c, &loop_d).expect("symlink loop_d");
    let err_enq = handle_changed_paths(
        app.handle(),
        &root,
        "p-eloop-enq",
        &cfg,
        active_gen,
        vec![loop_c],
    )
    .expect_err("symlink loop must fail enqueue_paths");
    assert!(err_enq.contains("metadata failed for"), "{err_enq}");
}

#[test]
fn w3c8_handle_watcher_event_sync_channel_ok_err_and_overflow() {
    let root = PathBuf::from("/tmp/nb-w3c8-root");
    let p1 = root.join("QM/ch01.md");
    let p2 = root.join("QM/ch02.md");
    let overflow = AtomicBool::new(false);
    let (tx, rx) = mpsc::sync_channel::<PathBuf>(1);

    // Ok (fits): single path enqueued, overflow stays false.
    handle_watcher_event(
        Ok(notify::Event::new(notify::EventKind::Any).add_path(p1.clone())),
        &tx,
        &root,
        &overflow,
    );
    assert!(!overflow.load(Ordering::Relaxed));
    assert_eq!(rx.try_recv().ok(), Some(p1.clone()));

    // Ok (overflow): second unique path overflows capacity-1 channel.
    handle_watcher_event(
        Ok(notify::Event::new(notify::EventKind::Any)
            .add_path(p1.clone())
            .add_path(p2)),
        &tx,
        &root,
        &overflow,
    );
    assert!(overflow.load(Ordering::Relaxed));
    assert_eq!(rx.try_recv().ok(), Some(p1.clone()));
    assert!(rx.try_recv().is_err());

    // Err (fits): root_for_error enqueued, overflow stays false.
    overflow.store(false, Ordering::Relaxed);
    handle_watcher_event(
        Err(notify::Error::generic("watch boom")),
        &tx,
        &root,
        &overflow,
    );
    assert!(!overflow.load(Ordering::Relaxed));
    assert_eq!(rx.try_recv().ok(), Some(root.clone()));

    // Err (overflow): pre-fill channel so error rescan signal sets overflow.
    tx.try_send(p1).expect("fill channel");
    handle_watcher_event(
        Err(notify::Error::generic("watch overflow")),
        &tx,
        &root,
        &overflow,
    );
    assert!(overflow.load(Ordering::Relaxed));
}

#[test]
fn w3c8_worker_loop_rescan_200_and_process_queue_on_queue_branches() {
    let _serial = global_test_serial();
    let _wgen = super::tests::WATCHER_GEN_TEST_LOCK
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    let tmp = TempDirGuard::new("w3c8-queue");
    let root = tmp.0.join("worker");
    fs::create_dir_all(root.join("QM")).unwrap();
    fs::create_dir_all(root.join(".niko-buddy")).unwrap();
    fs::write(root.join("QM/w.md"), b"worker").unwrap();

    crate::fs_scope::init_app_dirs(crate::fs_scope::AppDirs::default());
    crate::fs_scope::grant_dir_subtree(&tmp.0).expect("grant tmp root");

    let (app, _win) = build_mock_app(|b| b.manage(FileSyncState::default()));
    let active_gen = WATCHER_GENERATION.load(Ordering::SeqCst);

    // 1) run_file_watcher_worker_loop with rescan_on=true, rescan_ms=200 (receives path,
    //    hits debounce and rescan timeout, then exits cleanly on disconnect).
    //    Note: rescan_ms=0 never polls Disconnected (file_sync.rs L242-244), so 200ms is used.
    let (tx, rx) = mpsc::sync_channel::<PathBuf>(8);
    let overflow = Arc::new(AtomicBool::new(false));
    let root_loop = root.clone();
    let handle_loop = app.handle().clone();
    let worker = std::thread::spawn(move || {
        run_file_watcher_worker_loop(
            rx,
            overflow,
            handle_loop,
            root_loop,
            "p-w3c8".to_string(),
            SourceWatchConfig::default(),
            active_gen,
            Duration::from_millis(15),
            200,
            true,
        );
    });
    tx.send(root.join("QM/w.md")).unwrap();
    std::thread::sleep(Duration::from_millis(260));
    drop(tx);
    worker.join().expect("rescan_ms=200 worker exits cleanly");
    assert!(read_snapshot(&root).unwrap().files.contains_key("QM/w.md"));

    // 2) maybe_periodic_rescan error branch (L657): snapshot path is a directory.
    let rescan_err_root = tmp.0.join("rescan-err");
    fs::create_dir_all(rescan_err_root.join(SNAPSHOT_FILE)).unwrap();
    let mut last_rescan = 0i64;
    maybe_periodic_rescan(
        app.handle(),
        &rescan_err_root,
        "p-rescan-err",
        &SourceWatchConfig::default(),
        active_gen,
        &mut last_rescan,
        0,
        true,
    );
    assert!(last_rescan > 0);

    // 3) process_queue_with_final_queue L1088-1092:
    //    on_queue bumps updated_at AND sets needs_rerun=true while status stays Processing.
    let stale_root = tmp.0.join("pq-stale-rerun");
    fs::create_dir_all(stale_root.join("QM")).unwrap();
    fs::create_dir_all(stale_root.join(".niko-buddy")).unwrap();
    fs::write(stale_root.join("QM/stale.md"), b"stale").unwrap();
    write_queue(
        &stale_root,
        &FileChangeQueue {
            version: 1,
            tasks: vec![pending_task_json("t-stale", "p-s", "QM/stale.md")],
        },
    )
    .unwrap();
    let stale_clone = stale_root.clone();
    let mut bumped = false;
    let (_, q_stale) = process_queue_with_final_queue(
        &stale_root,
        "p-s",
        &mut |_| {
            if !bumped {
                bumped = true;
                let mut q = read_queue(&stale_clone).unwrap();
                if let Some(t) = q.tasks.iter_mut().find(|t| t.id == "t-stale") {
                    t.needs_rerun = true;
                    t.updated_at = t.updated_at.saturating_add(1);
                }
                let _ = write_queue(&stale_clone, &q);
            }
        },
        &mut |_| {},
    )
    .expect("stale needs_rerun requeues and completes");
    assert!(bumped);
    assert!(q_stale.tasks.is_empty());

    // 4) process_queue_with_final_queue L1105-1107:
    //    on_queue sets needs_rerun=true keeping status=Processing and identical updated_at.
    let rerun_root = tmp.0.join("pq-rerun");
    fs::create_dir_all(rerun_root.join("QM")).unwrap();
    fs::create_dir_all(rerun_root.join(".niko-buddy")).unwrap();
    fs::write(rerun_root.join("QM/rerun.md"), b"rerun").unwrap();
    write_queue(
        &rerun_root,
        &FileChangeQueue {
            version: 1,
            tasks: vec![pending_task_json("t-rerun", "p-r", "QM/rerun.md")],
        },
    )
    .unwrap();
    let rerun_clone = rerun_root.clone();
    let mut marked = false;
    let (_, q_rerun) = process_queue_with_final_queue(
        &rerun_root,
        "p-r",
        &mut |_| {
            if !marked {
                marked = true;
                let mut q = read_queue(&rerun_clone).unwrap();
                if let Some(t) = q.tasks.iter_mut().find(|t| t.id == "t-rerun") {
                    t.needs_rerun = true;
                }
                let _ = write_queue(&rerun_clone, &q);
            }
        },
        &mut |_| {},
    )
    .expect("needs_rerun requeues and completes");
    assert!(marked);
    assert!(q_rerun.tasks.is_empty());

    // 5) process_queue_with_final_queue L1113-1117:
    //    NUL byte in task path triggers resolve_task_meta_reuse_or_hash Err -> Failed.
    let err_root = tmp.0.join("pq-meta-err");
    fs::create_dir_all(err_root.join(".niko-buddy")).unwrap();
    write_queue(
        &err_root,
        &FileChangeQueue {
            version: 1,
            tasks: vec![pending_task_json("t-err", "p-e", "bad\0rel.md")],
        },
    )
    .unwrap();
    let (_, q_err) = process_queue_with_final_queue(&err_root, "p-e", &mut |_| {}, &mut |_| {})
        .expect("meta error records Failed task");
    assert_eq!(q_err.tasks.len(), 1);
    assert_eq!(q_err.tasks[0].status, FileChangeStatus::Failed);
    assert_eq!(q_err.tasks[0].retry_count, 1);
    assert!(q_err.tasks[0].error.is_some());
}

#[cfg(unix)]
#[test]
fn w3c8_unix_worker_loop_eloop_logs_change_handling_error() {
    use std::os::unix::fs::symlink;

    let _serial = global_test_serial();
    let _wgen = super::tests::WATCHER_GEN_TEST_LOCK
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    let tmp = TempDirGuard::new("w3c8-eloop-loop");
    let root = tmp.0.clone();
    fs::create_dir_all(root.join("QM")).expect("mkdir QM");
    fs::create_dir_all(root.join(".niko-buddy")).expect("mkdir .niko-buddy");
    let loop_a = root.join("QM/loop_a.md");
    let loop_b = root.join("QM/loop_b.md");
    symlink(&loop_b, &loop_a).expect("symlink loop_a");
    symlink(&loop_a, &loop_b).expect("symlink loop_b");

    crate::fs_scope::init_app_dirs(crate::fs_scope::AppDirs::default());
    crate::fs_scope::grant_dir_subtree(&tmp.0).expect("grant tmp root");

    let (app, _win) = build_mock_app(|b| b.manage(FileSyncState::default()));
    let active_gen = WATCHER_GENERATION.load(Ordering::SeqCst);

    // L274: symlink loop fails handle_changed_paths inside worker loop debounce arm.
    let (tx, rx) = mpsc::sync_channel::<PathBuf>(4);
    let overflow = Arc::new(AtomicBool::new(false));
    let root_loop = root.clone();
    let handle_loop = app.handle().clone();
    let worker = std::thread::spawn(move || {
        run_file_watcher_worker_loop(
            rx,
            overflow,
            handle_loop,
            root_loop,
            "p-eloop-loop".to_string(),
            SourceWatchConfig::default(),
            active_gen,
            Duration::from_millis(10),
            5000,
            false,
        );
    });
    tx.send(loop_a).expect("send loop_a");
    std::thread::sleep(Duration::from_millis(50));
    drop(tx);
    worker.join().expect("eloop worker exits cleanly");
}

#[test]
fn w3c10_live_watcher_corrupt_rescan_queue_and_remaining_zero() {
    let _serial = global_test_serial();
    let _wgen = super::tests::WATCHER_GEN_TEST_LOCK
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    let tmp = TempDirGuard::new("w3c10-sync");

    crate::fs_scope::init_app_dirs(crate::fs_scope::AppDirs::default());
    crate::fs_scope::grant_dir_subtree(&tmp.0).expect("grant tmp root");

    let (app, _win) = build_mock_app(|b| b.manage(FileSyncState::default()));

    // 1) Live watcher callback path (L342-344): write QM/inotify-live.md and poll up to 2s.
    let live_root = tmp.0.join("live");
    fs::create_dir_all(live_root.join("QM")).unwrap();
    fs::create_dir_all(live_root.join(".niko-buddy")).unwrap();
    let (watcher, _wroot, _wq, _gen) = start_project_file_watcher_blocking(
        app.handle(),
        "p-w3c10-live",
        &live_root.to_string_lossy(),
        None,
    )
    .expect("start live watcher");
    fs::write(live_root.join("QM/inotify-live.md"), b"live-change").unwrap();
    let mut saw_live = false;
    for _ in 0..40 {
        if let Ok(snap) = read_snapshot(&live_root) {
            if snap.files.contains_key("QM/inotify-live.md") {
                saw_live = true;
                break;
            }
        }
        std::thread::sleep(Duration::from_millis(50));
    }
    drop(watcher);
    assert!(
        saw_live,
        "live watcher must ingest QM/inotify-live.md within 2s"
    );

    // 2) Empty project + corrupt queue -> rescan_watch_roots fails at process_queue (L667).
    let active_gen = WATCHER_GENERATION.load(Ordering::SeqCst);
    let bad_q_root = tmp.0.join("bad-q");
    fs::create_dir_all(bad_q_root.join(".niko-buddy")).unwrap();
    fs::write(
        bad_q_root.join(".niko-buddy/file-change-queue.json"),
        b"{bad-queue",
    )
    .unwrap();
    let err_rescan = rescan_watch_roots(
        app.handle(),
        &bad_q_root,
        "p-w3c10-badq",
        &SourceWatchConfig::default(),
        active_gen,
    )
    .expect_err("corrupt queue must fail rescan_watch_roots");
    assert!(!err_rescan.is_empty());

    // 3) Worker loop with rescan_on=true, rescan_ms=20, debounce=40 + 1 valid event (L242-244).
    let loop_root = tmp.0.join("rem-zero");
    fs::create_dir_all(loop_root.join("QM")).unwrap();
    fs::create_dir_all(loop_root.join(".niko-buddy")).unwrap();
    let evt_path = loop_root.join("QM/evt.md");
    fs::write(&evt_path, b"evt").unwrap();
    let (tx, rx) = mpsc::sync_channel::<PathBuf>(8);
    let overflow = Arc::new(AtomicBool::new(false));
    let worker_root = loop_root.clone();
    let worker_app = app.handle().clone();
    let worker = std::thread::spawn(move || {
        run_file_watcher_worker_loop(
            rx,
            overflow,
            worker_app,
            worker_root,
            "p-w3c10-rem0".to_string(),
            SourceWatchConfig::default(),
            active_gen,
            Duration::from_millis(40),
            20,
            true,
        );
    });
    tx.send(evt_path).expect("send valid event");
    std::thread::sleep(Duration::from_millis(120));
    drop(tx);
    worker.join().expect("worker loop exits cleanly");
    assert!(read_snapshot(&loop_root)
        .unwrap()
        .files
        .contains_key("QM/evt.md"));
}

#[tokio::test]
async fn e4_2_file_sync_commands_reject_when_app_locked() {
    let _locked = crate::app_lock::TestLockedAppGuard::locked_async().await;
    let (app, _win) = build_mock_app(|b| b.manage(FileSyncState::default()));

    let rescan_err = rescan_project_files(app.handle().clone(), "p1".into(), "proj".into(), None)
        .await
        .expect_err("rescan_project_files must reject when locked");
    assert!(
        rescan_err.contains(crate::app_lock::APP_LOCK_LOCKED_ERR),
        "got: {rescan_err}"
    );

    let retry_err = retry_file_change_task(
        app.handle().clone(),
        "p1".into(),
        "proj".into(),
        "t1".into(),
    )
    .await
    .expect_err("retry_file_change_task must reject when locked");
    assert!(
        retry_err.contains(crate::app_lock::APP_LOCK_LOCKED_ERR),
        "got: {retry_err}"
    );

    let ignore_err = ignore_file_change_task(
        app.handle().clone(),
        "p1".into(),
        "proj".into(),
        "t1".into(),
    )
    .await
    .expect_err("ignore_file_change_task must reject when locked");
    assert!(
        ignore_err.contains(crate::app_lock::APP_LOCK_LOCKED_ERR),
        "got: {ignore_err}"
    );
}
