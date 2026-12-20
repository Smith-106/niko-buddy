use super::*;

struct TempDirGuard {
    path: PathBuf,
}

impl TempDirGuard {
    fn new(tag: &str) -> Self {
        let path = std::env::temp_dir().join(format!(
            "nb-w30-filesync-{tag}-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4().simple()
        ));
        fs::create_dir_all(&path).expect("create temp dir");
        Self { path }
    }
}

impl Drop for TempDirGuard {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.path);
    }
}

fn sample_task(
    id: &str,
    project_id: &str,
    path: &str,
    status: FileChangeStatus,
    retry_count: u32,
    needs_rerun: bool,
    error: Option<&str>,
) -> FileChangeTask {
    FileChangeTask {
        id: id.to_string(),
        project_id: project_id.to_string(),
        path: path.to_string(),
        kind: FileChangeKind::Modified,
        status,
        hash_before: Some("aaa".to_string()),
        hash_after: Some("bbb".to_string()),
        size: Some(4),
        mtime_ms: Some(100),
        created_at: 100,
        updated_at: 100,
        retry_count,
        error: error.map(str::to_string),
        needs_rerun,
    }
}

#[test]
fn dto_derives_and_file_sync_state_poison_paths() {
    let _watcher_gen_guard = super::tests::WATCHER_GEN_TEST_LOCK
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    let meta = FileMeta {
        hash: Some("h".into()),
        size: 10,
        mtime_ms: 20,
    };
    let meta_rt: FileMeta = serde_json::from_str(&serde_json::to_string(&meta).unwrap()).unwrap();
    assert_eq!(meta_rt.size, meta.clone().size);
    assert!(format!("{meta:?}").contains("mtime_ms"));

    let snap = FileSnapshot::default();
    assert!(format!("{snap:?}").contains("files"));
    let snap_rt: FileSnapshot =
        serde_json::from_str(&serde_json::to_string(&snap).unwrap()).unwrap();
    assert!(snap_rt.files.is_empty());

    for st in [
        FileChangeStatus::Pending,
        FileChangeStatus::Processing,
        FileChangeStatus::Done,
        FileChangeStatus::Failed,
        FileChangeStatus::Superseded,
    ] {
        let rt: FileChangeStatus =
            serde_json::from_str(&serde_json::to_string(&st).unwrap()).unwrap();
        assert_eq!(rt, st.clone());
        assert!(!format!("{st:?}").is_empty());
    }

    let task = sample_task(
        "t1",
        "p1",
        "QM/a.md",
        FileChangeStatus::Superseded,
        0,
        false,
        None,
    );
    assert!(format!("{task:?}").contains("Superseded"));
    let rescan = FileChangeRescanResult {
        queue: FileChangeQueue {
            version: 1,
            tasks: vec![task.clone()],
        },
        changed_tasks: vec![task.clone()],
    };
    let rescan_rt: FileChangeRescanResult =
        serde_json::from_str(&serde_json::to_string(&rescan).unwrap()).unwrap();
    assert_eq!(
        rescan_rt.changed_tasks.len(),
        rescan.clone().changed_tasks.len()
    );
    assert!(format!("{rescan:?}").contains("changed_tasks"));

    let payload = FileSyncPayload {
        project_id: "p1".into(),
        tasks: vec![task],
    };
    assert!(format!("{:?}", payload.clone()).contains("project_id"));
    assert_eq!(serde_json::to_value(&payload).unwrap()["projectId"], "p1");

    // FileSyncState 正常 set/take/clear（含旧根路径交接）与 poisoned 错误分支
    let state = FileSyncState::default();
    let (prev_w, prev_r) = state
        .set_watcher(None, Some("p1".into()), Some(PathBuf::from("C:/tmp/p1")))
        .unwrap();
    assert!(prev_w.is_none());
    assert!(prev_r.is_none());
    let (prev_w2, prev_r2) = state
        .set_watcher(None, Some("p2".into()), Some(PathBuf::from("C:/tmp/p2")))
        .unwrap();
    assert!(prev_w2.is_none());
    assert_eq!(prev_r2.as_deref(), Some("C:/tmp/p1"));
    let (taken_w, taken_r) = state.take_watcher().unwrap();
    assert!(taken_w.is_none());
    assert_eq!(taken_r.as_deref(), Some("C:/tmp/p2"));
    state.clear_watcher().unwrap();

    let poisoned = Arc::new(FileSyncState::default());
    let p_clone = Arc::clone(&poisoned);
    let _ = std::thread::spawn(move || {
        let _g = p_clone.inner.lock().unwrap();
        panic!("poison file sync state");
    })
    .join();
    assert!(poisoned
        .set_watcher(None, None, None)
        .unwrap_err()
        .contains("poisoned"));
    assert!(poisoned.clear_watcher().unwrap_err().contains("poisoned"));
    // stop_sync 是 poison-safe 的
    poisoned.stop_sync();
}

#[test]
fn inner_commands_collect_sync_prefixes_upsert_and_process_queue() {
    let _watcher_gen_guard = super::tests::WATCHER_GEN_TEST_LOCK
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    let tmp = TempDirGuard::new("inner");
    let outside = TempDirGuard::new("outside");
    let root = &tmp.path;
    let proj_str = root.to_string_lossy().to_string();
    fs::create_dir_all(root.join("QM")).unwrap();
    fs::create_dir_all(root.join("wiki")).unwrap();
    fs::write(root.join("QM/ch1.md"), "# ch1").unwrap();
    fs::write(root.join("purpose.md"), "purpose").unwrap();
    fs::write(root.join("ignore.bin"), "bin").unwrap();

    crate::fs_scope::with_test_scope_override(false, None, || {
        // prepare_project_file_watcher 预置 Processing 任务并扫描新文件
        ensure_sync_dir(root).unwrap();
        write_queue(
            root,
            &FileChangeQueue {
                version: 1,
                tasks: vec![sample_task(
                    "old-proc",
                    "p1",
                    "QM/ch1.md",
                    FileChangeStatus::Processing,
                    0,
                    true,
                    Some("interrupted"),
                )],
            },
        )
        .unwrap();
        let mut q_emits = 0usize;
        let mut c_emits = 0usize;
        let (out_root, _cfg, gen) = prepare_project_file_watcher(
            "p1",
            &proj_str,
            None,
            |_| q_emits += 1,
            |tasks| c_emits += tasks.len(),
        )
        .unwrap();
        assert_eq!(out_root, *root);
        assert!(gen > 0);
        assert!(q_emits >= 1 && c_emits >= 1);
        assert!(!is_active_watcher_generation(u64::MAX));

        // rescan_project_files_inner 检测新增与删除
        fs::write(root.join("wiki/added.md"), "# added").unwrap();
        fs::remove_file(root.join("QM/ch1.md")).unwrap();
        let mut rescan_q = 0usize;
        let rescan =
            rescan_project_files_inner("p1", &proj_str, None, |_| rescan_q += 1, |_| {}).unwrap();
        assert!(rescan_q >= 1);
        assert!(rescan
            .changed_tasks
            .iter()
            .any(|t| t.path == "wiki/added.md"));
        assert!(rescan.changed_tasks.iter().any(|t| t.path == "QM/ch1.md"));

        // retry_file_change_task_inner 重试匹配任务并保留其他任务
        fs::write(root.join("wiki/retry.md"), "# retry").unwrap();
        write_queue(
            root,
            &FileChangeQueue {
                version: 1,
                tasks: vec![
                    sample_task(
                        "retry-me",
                        "p1",
                        "wiki/retry.md",
                        FileChangeStatus::Failed,
                        MAX_RETRY_COUNT,
                        false,
                        Some("prev err"),
                    ),
                    sample_task(
                        "other-task",
                        "p2",
                        "wiki/other.md",
                        FileChangeStatus::Failed,
                        1,
                        false,
                        Some("keep"),
                    ),
                ],
            },
        )
        .unwrap();
        let after_retry =
            retry_file_change_task_inner("p1", &proj_str, "retry-me", |_| {}, |_| {}).unwrap();
        assert_eq!(after_retry.tasks.len(), 1);
        assert_eq!(after_retry.tasks[0].id, "other-task");

        // ignore_file_change_task_inner 移除匹配任务
        let mut ign_emits = 0usize;
        let after_ign = ignore_file_change_task_inner("p2", &proj_str, "other-task", |_| {
            ign_emits += 1;
        })
        .unwrap();
        assert_eq!(ign_emits, 1);
        assert!(after_ign.tasks.is_empty());
    });

    // collect_known_paths 全分支
    let cfg = SourceWatchConfig::default();
    let rules = SourceWatchRules::new(&cfg);
    let mut snap = FileSnapshot::default();
    snap.files.insert(
        "QM/deleted.md".into(),
        FileMeta {
            hash: Some("x".into()),
            size: 1,
            mtime_ms: 1,
        },
    );
    snap.files.insert(
        "QM/gone/sub.md".into(),
        FileMeta {
            hash: Some("y".into()),
            size: 1,
            mtime_ms: 1,
        },
    );
    let mut rels = BTreeSet::new();
    collect_known_paths(root, &root.join("wiki"), &snap, &mut rels, &rules);
    collect_known_paths(
        root,
        &outside.path.join("wiki/x.md"),
        &snap,
        &mut rels,
        &rules,
    );
    collect_known_paths(root, &root.join("ignore.bin"), &snap, &mut rels, &rules);
    collect_known_paths(root, &root.join("purpose.md"), &snap, &mut rels, &rules);
    collect_known_paths(root, &root.join("QM/deleted.md"), &snap, &mut rels, &rules);
    collect_known_paths(root, &root.join("QM/gone"), &snap, &mut rels, &rules);
    assert!(rels.contains("wiki/added.md"));
    assert!(rels.contains("purpose.md"));
    assert!(rels.contains("QM/deleted.md"));
    assert!(rels.contains("QM/gone/sub.md"));
    assert!(!rels.contains("ignore.bin"));

    // sync_snapshot_paths 同时插入存在文件与删除已删文件
    fs::write(root.join("QM/live.md"), "live").unwrap();
    let mut sync_set = BTreeSet::new();
    sync_set.insert("QM/live.md".to_string());
    sync_set.insert("wiki/retry.md".to_string());
    fs::remove_file(root.join("wiki/retry.md")).unwrap();
    sync_snapshot_paths(root, sync_set).unwrap();
    let snap_after = read_snapshot(root).unwrap();
    assert!(snap_after.files.contains_key("QM/live.md"));
    assert!(!snap_after.files.contains_key("wiki/retry.md"));

    // enqueue_rescan_changes_for_prefixes（单文件、目录、缺失前缀、未变更跳过与已删检测）
    enqueue_rescan_changes_for_prefixes(root, "p1", &["purpose.md", "QM", "schema.md"], &cfg)
        .unwrap();
    assert!(read_queue(root).unwrap().tasks.is_empty());
    fs::write(root.join("purpose.md"), "purpose updated v2").unwrap();
    fs::remove_file(root.join("QM/live.md")).unwrap();
    enqueue_rescan_changes_for_prefixes(root, "p1", &["purpose.md", "QM", "schema.md"], &cfg)
        .unwrap();
    let prefix_q = read_queue(root).unwrap();
    assert!(prefix_q.tasks.iter().any(|t| t.path == "purpose.md"));
    assert!(prefix_q.tasks.iter().any(|t| t.path == "QM/live.md"));

    // enqueue_paths: 未变更与 (None, None) 缺失文件均跳过
    write_queue(
        root,
        &FileChangeQueue {
            version: 1,
            tasks: vec![],
        },
    )
    .unwrap();
    let mut noop_rels = BTreeSet::new();
    noop_rels.insert("wiki/added.md".to_string());
    noop_rels.insert("wiki/never-existed.md".to_string());
    enqueue_paths(root, "p1", noop_rels).unwrap();
    assert!(read_queue(root).unwrap().tasks.is_empty());

    // upsert_task 全状态分支
    let mut q = FileChangeQueue {
        version: 1,
        tasks: vec![
            sample_task(
                "f-low",
                "p1",
                "QM/fl.md",
                FileChangeStatus::Failed,
                1,
                false,
                Some("e"),
            ),
            sample_task(
                "f-max",
                "p1",
                "QM/fm.md",
                FileChangeStatus::Failed,
                MAX_RETRY_COUNT,
                false,
                Some("e"),
            ),
            sample_task(
                "proc",
                "p1",
                "QM/pr.md",
                FileChangeStatus::Processing,
                0,
                false,
                Some("e"),
            ),
            sample_task(
                "pend",
                "p1",
                "QM/pe.md",
                FileChangeStatus::Pending,
                0,
                false,
                Some("e"),
            ),
        ],
    };
    upsert_task(
        &mut q,
        "p1",
        "QM/fl.md",
        FileChangeKind::Modified,
        None,
        None,
        200,
    );
    assert_eq!(q.tasks[0].status, FileChangeStatus::Pending);
    assert!(q.tasks[0].error.is_none());
    upsert_task(
        &mut q,
        "p1",
        "QM/fm.md",
        FileChangeKind::Modified,
        None,
        None,
        200,
    );
    assert_eq!(q.tasks[1].status, FileChangeStatus::Failed);
    assert!(q.tasks[1].error.as_deref().unwrap().contains("Retry limit"));
    upsert_task(
        &mut q,
        "p1",
        "QM/pr.md",
        FileChangeKind::Modified,
        None,
        None,
        200,
    );
    assert!(q.tasks[2].needs_rerun);
    assert!(q.tasks[2].error.is_none());
    upsert_task(
        &mut q,
        "p1",
        "QM/pe.md",
        FileChangeKind::Modified,
        None,
        None,
        200,
    );
    assert!(q.tasks[3].error.is_none());

    // process_queue_inner: needs_rerun 二次重跑 + QUEUE_EMIT_EVERY (25) 分批触发
    let mut batch_tasks = vec![sample_task(
        "rerun-1",
        "p1",
        "wiki/added.md",
        FileChangeStatus::Pending,
        0,
        true,
        None,
    )];
    for i in 0..QUEUE_EMIT_EVERY {
        batch_tasks.push(sample_task(
            &format!("bulk-{i}"),
            "p1",
            "wiki/added.md",
            FileChangeStatus::Pending,
            0,
            false,
            None,
        ));
    }
    write_queue(
        root,
        &FileChangeQueue {
            version: 1,
            tasks: batch_tasks,
        },
    )
    .unwrap();
    let mut batch_emits = 0usize;
    let done = process_queue_inner(root, "p1", |_| batch_emits += 1, |_| {}).unwrap();
    assert_eq!(done.len(), QUEUE_EMIT_EVERY + 2);
    assert!(batch_emits >= 3);

    // process_queue_inner: 损坏队列 JSON 触发 pick_result Err
    fs::write(root.join(".niko-buddy/file-change-queue.json"), b"{corrupt").unwrap();
    let mut err_cb_called = false;
    let err = process_queue_inner(root, "p1", |_| {}, |_| err_cb_called = true).unwrap_err();
    assert!(!err.is_empty());
    assert!(err_cb_called);
}

#[tokio::test]
async fn run_file_sync_blocking_returns_ok_and_err() {
    let ok = run_file_sync_blocking("w30_ok", || Ok(42usize))
        .await
        .unwrap();
    assert_eq!(ok, 42);
    let err = run_file_sync_blocking::<(), _>("w30_err", || Err("boom".into()))
        .await
        .unwrap_err();
    assert_eq!(err, "boom");
}

#[test]
fn rescan_prefixes_detects_same_size_same_mtime_overwrite_within_racy_window() {
    let root = std::env::temp_dir().join(format!(
        "nb-rev007-prefix-racy-{}-{}",
        std::process::id(),
        uuid::Uuid::new_v4().simple()
    ));
    fs::create_dir_all(root.join("wiki/chapters")).unwrap();
    ensure_sync_dir(&root).unwrap();

    let single_rel = "wiki/single.md";
    let dir_rel = "wiki/chapters/ch-01.md";
    let single_full = root.join(single_rel);
    let dir_full = root.join(dir_rel);
    fs::write(&single_full, b"orig-single-1").unwrap();
    fs::write(&dir_full, b"orig-nested-1").unwrap();
    let mtime_single = fs::metadata(&single_full).unwrap().modified().unwrap();
    let mtime_dir = fs::metadata(&dir_full).unwrap().modified().unwrap();

    let mut files = BTreeMap::new();
    let single_old = read_meta(&root, single_rel).unwrap().unwrap();
    let dir_old = read_meta(&root, dir_rel).unwrap().unwrap();
    files.insert(single_rel.to_string(), single_old.clone());
    files.insert(dir_rel.to_string(), dir_old.clone());
    write_snapshot(
        &root,
        &FileSnapshot {
            version: 1,
            updated_at: now_ms(),
            files,
        },
    )
    .unwrap();

    // 在 2s racy 窗口内以完全相同长度和相同 mtime 覆写文件，分别覆盖单文件与目录前缀两条分支。
    fs::write(&single_full, b"next-single-2").unwrap();
    fs::OpenOptions::new()
        .write(true)
        .open(&single_full)
        .unwrap()
        .set_modified(mtime_single)
        .unwrap();
    fs::write(&dir_full, b"next-nested-2").unwrap();
    fs::OpenOptions::new()
        .write(true)
        .open(&dir_full)
        .unwrap()
        .set_modified(mtime_dir)
        .unwrap();

    let cfg = SourceWatchConfig::default();
    enqueue_rescan_changes_for_prefixes(&root, "p1", &[single_rel, "wiki/chapters"], &cfg).unwrap();

    let queue = read_queue(&root).unwrap();
    let single_task = queue
        .tasks
        .iter()
        .find(|t| t.path == single_rel)
        .expect("single-file prefix overwrite within racy window must be enqueued");
    assert_eq!(single_task.kind, FileChangeKind::Modified);
    assert_ne!(single_task.hash_after, single_old.hash);

    let dir_task = queue
        .tasks
        .iter()
        .find(|t| t.path == dir_rel)
        .expect("directory prefix overwrite within racy window must be enqueued");
    assert_eq!(dir_task.kind, FileChangeKind::Modified);
    assert_ne!(dir_task.hash_after, dir_old.hash);

    let _ = fs::remove_dir_all(&root);
}
