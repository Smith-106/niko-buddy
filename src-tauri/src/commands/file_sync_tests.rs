use super::*;
use crate::commands::file_sync_watch::wildcard_match;
use crate::panic_guard::run_guarded;

fn temp_root(name: &str) -> PathBuf {
    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    let root = std::env::temp_dir().join(format!("llm-wiki-file-sync-{name}-{stamp}"));
    fs::create_dir_all(root.join("raw/sources")).unwrap();
    root
}

fn default_watch_config() -> SourceWatchConfig {
    SourceWatchConfig::default()
}

fn apply_task_to_snapshot(root: &Path, task: &FileChangeTask) -> Result<(), String> {
    let meta = read_meta(root, &task.path)?;
    with_queue_lock(root, || write_task_meta_to_snapshot(root, task, meta))
}

#[test]
fn md5_detects_same_size_content_changes() {
    let root = temp_root("same-size");
    let rel = "raw/sources/a.md";
    fs::write(root.join(rel), "aaaa").unwrap();

    ensure_sync_dir(&root).unwrap();
    enqueue_rescan_changes(&root, "p1", &default_watch_config()).unwrap();
    let first = read_queue(&root).unwrap().tasks[0].clone();
    apply_task_to_snapshot(&root, &first).unwrap();
    write_queue(
        &root,
        &FileChangeQueue {
            version: 1,
            tasks: vec![],
        },
    )
    .unwrap();

    fs::write(root.join(rel), "bbbb").unwrap();
    enqueue_paths(&root, "p1", BTreeSet::from([rel.to_string()])).unwrap();
    let queue = read_queue(&root).unwrap();

    assert_eq!(queue.tasks.len(), 1);
    assert_eq!(queue.tasks[0].kind, FileChangeKind::Modified);
    assert_ne!(queue.tasks[0].hash_before, queue.tasks[0].hash_after);

    let _ = fs::remove_dir_all(root);
}

#[test]
fn repeated_changes_upsert_one_pending_task() {
    let root = temp_root("dedupe");
    let rel = "raw/sources/a.md";
    fs::write(root.join(rel), "one").unwrap();

    ensure_sync_dir(&root).unwrap();
    enqueue_paths(&root, "p1", BTreeSet::from([rel.to_string()])).unwrap();
    fs::write(root.join(rel), "two").unwrap();
    enqueue_paths(&root, "p1", BTreeSet::from([rel.to_string()])).unwrap();

    let queue = read_queue(&root).unwrap();
    assert_eq!(queue.tasks.len(), 1);
    assert_eq!(queue.tasks[0].status, FileChangeStatus::Pending);
    assert_eq!(queue.tasks[0].path, rel);

    let _ = fs::remove_dir_all(root);
}

#[test]
fn directory_delete_expands_snapshot_children() {
    let root = temp_root("dir-delete");
    let a = "raw/sources/folder/a.md";
    let b = "raw/sources/folder/b.md";
    fs::create_dir_all(root.join("raw/sources/folder")).unwrap();
    fs::write(root.join(a), "a").unwrap();
    fs::write(root.join(b), "b").unwrap();

    ensure_sync_dir(&root).unwrap();
    sync_snapshot_paths(&root, BTreeSet::from([a.to_string(), b.to_string()])).unwrap();
    fs::remove_dir_all(root.join("raw/sources/folder")).unwrap();

    let mut rels = BTreeSet::new();
    let snapshot = read_snapshot(&root).unwrap();
    let config = default_watch_config();
    let rules = SourceWatchRules::new(&config);
    collect_known_paths(
        &root,
        &root.join("raw/sources/folder"),
        &snapshot,
        &mut rels,
        &rules,
    );

    assert_eq!(rels, BTreeSet::from([a.to_string(), b.to_string()]));

    let _ = fs::remove_dir_all(root);
}

#[test]
fn prefix_rescan_detects_raw_source_mount_style_changes() {
    let root = temp_root("prefix-rescan");
    let old = "raw/sources/old.md";
    let new = "raw/sources/new.md";
    fs::write(root.join(old), "old").unwrap();

    ensure_sync_dir(&root).unwrap();
    sync_snapshot_paths(&root, BTreeSet::from([old.to_string()])).unwrap();
    fs::remove_file(root.join(old)).unwrap();
    fs::write(root.join(new), "new").unwrap();

    enqueue_rescan_changes_for_prefixes(&root, "p1", &["raw/sources"], &default_watch_config())
        .unwrap();
    let queue = read_queue(&root).unwrap();
    let by_path = queue
        .tasks
        .iter()
        .map(|task| (task.path.as_str(), task.kind.clone()))
        .collect::<BTreeMap<_, _>>();

    assert_eq!(by_path.get(old), Some(&FileChangeKind::Deleted));
    assert_eq!(by_path.get(new), Some(&FileChangeKind::Created));

    let _ = fs::remove_dir_all(root);
}

#[test]
fn app_written_paths_update_snapshot_without_queueing() {
    let root = temp_root("app-write");
    let rel = "raw/sources/a.md";
    let path = root.join(rel);
    fs::write(&path, "old").unwrap();

    ensure_sync_dir(&root).unwrap();
    sync_snapshot_paths(&root, BTreeSet::from([rel.to_string()])).unwrap();
    fs::write(&path, "new").unwrap();
    mark_app_write_path(&path);

    let mut app_written_rels = BTreeSet::new();
    let snapshot = read_snapshot(&root).unwrap();
    if is_app_write_ignored(&path) {
        let config = default_watch_config();
        let rules = SourceWatchRules::new(&config);
        collect_known_paths(&root, &path, &snapshot, &mut app_written_rels, &rules);
    }
    sync_snapshot_paths(&root, app_written_rels).unwrap();

    let queue = read_queue(&root).unwrap();
    let snapshot = read_snapshot(&root).unwrap();
    assert!(queue.tasks.is_empty());
    assert_eq!(
        snapshot.files.get(rel).and_then(|m| m.hash.clone()),
        read_meta(&root, rel).unwrap().and_then(|m| m.hash)
    );

    let _ = fs::remove_dir_all(root);
}

#[test]
fn retry_limit_keeps_failed_task_failed_on_new_changes() {
    let root = temp_root("retry-limit");
    let rel = "raw/sources/a.md";
    fs::write(root.join(rel), "one").unwrap();

    ensure_sync_dir(&root).unwrap();
    let mut queue = FileChangeQueue {
        version: 1,
        tasks: vec![FileChangeTask {
            id: "t1".into(),
            project_id: "p1".into(),
            path: rel.into(),
            kind: FileChangeKind::Modified,
            status: FileChangeStatus::Failed,
            hash_before: None,
            hash_after: None,
            size: None,
            mtime_ms: None,
            created_at: 1,
            updated_at: 1,
            retry_count: MAX_RETRY_COUNT,
            error: Some("failed".into()),
            needs_rerun: false,
        }],
    };
    upsert_task(
        &mut queue,
        "p1",
        rel,
        FileChangeKind::Modified,
        None,
        read_meta(&root, rel).unwrap(),
        now_ms(),
    );

    assert_eq!(queue.tasks.len(), 1);
    assert_eq!(queue.tasks[0].status, FileChangeStatus::Failed);
    assert_eq!(queue.tasks[0].retry_count, MAX_RETRY_COUNT);

    let _ = fs::remove_dir_all(root);
}

#[test]
fn watch_rules_exclude_temporary_and_app_dirs() {
    let config = default_watch_config();
    let rules = SourceWatchRules::new(&config);
    assert!(should_watch_rel("raw/sources/document.docx", &rules));
    assert!(should_watch_rel("wiki/concepts/topic.md", &rules));
    assert!(!should_watch_rel(
        ".llm-wiki/file-change-queue.json",
        &rules
    ));
    assert!(!should_watch_rel("raw/sources/~$Document.docx", &rules));
    assert!(!should_watch_rel(
        "raw/sources/.~lock.Document.odt#",
        &rules
    ));
    assert!(!should_watch_rel("raw/sources/Thumbs.db", &rules));
    assert!(!should_watch_rel("raw/sources/desktop.ini", &rules));
    assert!(!should_watch_rel("raw/sources/download.crdownload", &rules));
    assert!(!should_watch_rel(".vscode/settings.json", &rules));
    assert!(!should_watch_rel("wiki/media/image.png", &rules));
}

#[test]
fn source_watch_config_filters_raw_source_extensions_and_dirs() {
    let config = SourceWatchConfig {
        include_extensions: vec!["md".into(), "pdf".into()],
        exclude_dirs: vec!["drafts".into(), "subdir/drafts".into()],
        exclude_globs: vec!["*.private.*".into()],
        ..SourceWatchConfig::default()
    };
    let config = normalize_source_watch_config(Some(config));
    let rules = SourceWatchRules::new(&config);

    assert!(should_watch_rel("raw/sources/final.md", &rules));
    assert!(!should_watch_rel("raw/sources/data.json", &rules));
    assert!(!should_watch_rel("raw/sources/drafts/final.md", &rules));
    assert!(!should_watch_rel(
        "raw/sources/subdir/drafts/final.md",
        &rules
    ));
    assert!(!should_watch_rel("raw/sources/report.private.md", &rules));
    assert!(should_watch_rel("wiki/index.md", &rules));
}

#[test]
fn source_watch_config_skips_oversized_raw_sources() {
    let root = temp_root("max-size");
    let rel = "raw/sources/large.md";
    fs::write(root.join(rel), vec![b'x'; 2 * 1024 * 1024]).unwrap();
    let config = SourceWatchConfig {
        max_file_size_mb: 1,
        ..SourceWatchConfig::default()
    };
    let config = normalize_source_watch_config(Some(config));
    let rules = SourceWatchRules::new(&config);

    assert_eq!(
        relative_watch_path(&root, &root.join(rel), &rules, None),
        None
    );

    let _ = fs::remove_dir_all(root);
}

#[test]
fn source_watch_defaults_are_loaded_from_shared_json_and_tolerate_missing_fields() {
    let default = SourceWatchConfig::default();
    assert!(default.include_extensions.contains(&"md".to_string()));
    assert!(default.exclude_dirs.contains(&".git".to_string()));

    let partial: SourceWatchConfig =
        serde_json::from_str(r#"{"enabled":false,"includeExtensions":["md"]}"#).unwrap();
    assert!(!partial.enabled);
    assert!(partial.auto_ingest);
    assert!(partial.exclude_dirs.contains(&".git".to_string()));
}

#[test]
fn wildcard_match_is_unicode_character_based() {
    assert!(wildcard_match("?稿.md", "草稿.md"));
    assert!(wildcard_match("草*.md", "草稿文件.md"));
    assert!(!wildcard_match("??.md", "草稿文件.md"));
}

#[test]
fn normalize_rel_path_tolerates_current_dir_segments() {
    let path = Path::new("raw").join(".").join("sources").join("doc.md");
    assert_eq!(
        normalize_rel_path(&path),
        Some("raw/sources/doc.md".to_string())
    );
}

#[test]
fn queue_lock_recovers_after_poison() {
    let root = temp_root("poison");
    let lock = queue_lock_for(&root);
    let _ = std::thread::spawn(move || {
        let _guard = lock.lock().unwrap();
        panic!("poison file sync lock");
    })
    .join();

    let result = with_queue_lock(&root, || Ok(42));
    assert_eq!(result.unwrap(), 42);

    let _ = fs::remove_dir_all(root);
}

#[test]
fn concurrent_enqueue_paths_do_not_drop_tasks() {
    let root = temp_root("concurrent");
    ensure_sync_dir(&root).unwrap();
    let mut handles = Vec::new();
    for i in 0..16 {
        let root = root.clone();
        let rel = format!("raw/sources/{i}.md");
        fs::write(root.join(&rel), format!("content {i}")).unwrap();
        handles.push(std::thread::spawn(move || {
            enqueue_paths(&root, "p1", BTreeSet::from([rel])).unwrap();
        }));
    }
    for handle in handles {
        handle.join().unwrap();
    }

    let queue = with_queue_lock(&root, || read_queue(&root)).unwrap();
    assert_eq!(queue.tasks.len(), 16);

    let _ = fs::remove_dir_all(root);
}

#[test]
fn path_key_is_stable_after_leaf_deletion() {
    let root = temp_root("path-key");
    let path = root.join("raw/sources/a.md");
    fs::write(&path, "content").unwrap();
    let before = path_key(&path);
    fs::remove_file(&path).unwrap();
    let after = path_key(&path);

    assert_eq!(before, after);

    let _ = fs::remove_dir_all(root);
}

#[test]
#[cfg(windows)]
fn windows_path_key_is_case_insensitive() {
    assert_eq!(
        normalize_path_key(Path::new(r"C:\Proj\raw\sources\File.md")),
        normalize_path_key(Path::new(r"c:\proj\RAW\sources\file.md"))
    );
}

#[test]
fn process_queue_updates_snapshot_and_removes_done_tasks() {
    let root = temp_root("process-e2e");
    let rel = "raw/sources/a.md";
    fs::write(root.join(rel), "content").unwrap();

    ensure_sync_dir(&root).unwrap();
    enqueue_paths(&root, "p1", BTreeSet::from([rel.to_string()])).unwrap();

    let mut queue_emits = 0;
    let mut changed_emits = 0;
    process_queue_inner(&root, "p1", &mut |_| queue_emits += 1, &mut |tasks| {
        if !tasks.is_empty() {
            changed_emits += 1;
        }
    })
    .unwrap();

    let queue = with_queue_lock(&root, || read_queue(&root)).unwrap();
    let snapshot = with_queue_lock(&root, || read_snapshot(&root)).unwrap();
    assert!(queue.tasks.is_empty());
    assert!(snapshot.files.contains_key(rel));
    assert!(queue_emits >= 1);
    assert_eq!(changed_emits, 1);

    let _ = fs::remove_dir_all(root);
}

#[test]
fn process_queue_flushes_changed_tasks_before_returning_error() {
    let root = temp_root("flush-on-error");
    ensure_sync_dir(&root).unwrap();
    let rels = (0..26)
        .map(|i| {
            let rel = format!("raw/sources/{i}.md");
            fs::write(root.join(&rel), format!("content {i}")).unwrap();
            rel
        })
        .collect::<BTreeSet<_>>();
    enqueue_paths(&root, "p1", rels).unwrap();

    let snapshot_path = root.join(SNAPSHOT_FILE);
    let mut queue_emits = 0;
    let mut changed_count = 0;
    let result = process_queue_inner(
        &root,
        "p1",
        &mut |_| {
            queue_emits += 1;
            if queue_emits == 2 {
                fs::remove_file(&snapshot_path).unwrap();
                fs::create_dir_all(&snapshot_path).unwrap();
            }
        },
        &mut |tasks| changed_count += tasks.len(),
    );

    assert!(result.is_err());
    assert_eq!(changed_count, QUEUE_EMIT_EVERY);

    let _ = fs::remove_dir_all(root);
}

#[test]
fn should_descend_dir_prunes_ignored_trees_and_batched_queue_reuses_hash() {
    let root = temp_root("prune-and-batch");
    let config = normalize_source_watch_config(Some(SourceWatchConfig {
        exclude_dirs: vec!["drafts".into(), "node_modules".into()],
        ..SourceWatchConfig::default()
    }));
    let rules = SourceWatchRules::new(&config);

    assert!(should_descend_dir(&root, &root, &rules));
    assert!(should_descend_dir(&root, &root.join("QM"), &rules));
    assert!(should_descend_dir(&root, &root.join("QM/chapters"), &rules));
    assert!(should_descend_dir(&root, &root.join("wiki"), &rules));
    assert!(should_descend_dir(&root, &root.join("raw"), &rules));
    assert!(should_descend_dir(&root, &root.join("raw/sources"), &rules));
    assert!(should_descend_dir(
        &root,
        &root.join("raw/sources/valid"),
        &rules
    ));

    assert!(!should_descend_dir(&root, &root.join(".git"), &rules));
    assert!(!should_descend_dir(&root, &root.join(".hidden"), &rules));
    assert!(!should_descend_dir(
        &root,
        &root.join(".niko-buddy"),
        &rules
    ));
    assert!(!should_descend_dir(&root, &root.join("QM/media"), &rules));
    assert!(!should_descend_dir(&root, &root.join("wiki/media"), &rules));
    assert!(!should_descend_dir(
        &root,
        &root.join("raw/sources/node_modules"),
        &rules
    ));
    assert!(!should_descend_dir(
        &root,
        &root.join("raw/sources/drafts"),
        &rules
    ));
    assert!(!should_descend_dir(&root, &root.join("unrelated"), &rules));

    // 2s racy-mtime 窗口内不得复用旧 hash_after（必须重算真实 MD5）；超出窗口且稳定时复用入队哈希。
    let reuse_rel = "raw/sources/reuse.md";
    let reuse_full = root.join(reuse_rel);
    fs::write(&reuse_full, "reuse-body").unwrap();
    let fast_fresh = read_meta_fast(&root, reuse_rel).unwrap().unwrap();
    let racy_task = FileChangeTask {
        id: "reuse-racy".into(),
        project_id: "p1".into(),
        path: reuse_rel.into(),
        kind: FileChangeKind::Created,
        status: FileChangeStatus::Processing,
        hash_before: None,
        hash_after: Some("sentinel-cached-md5".into()),
        size: Some(fast_fresh.size),
        mtime_ms: Some(fast_fresh.mtime_ms),
        created_at: now_ms(),
        updated_at: now_ms(),
        retry_count: 0,
        error: None,
        needs_rerun: false,
    };
    let rehashed = resolve_task_meta_reuse_or_hash(&root, &racy_task)
        .unwrap()
        .unwrap();
    assert_ne!(
        rehashed.hash.as_deref(),
        Some("sentinel-cached-md5"),
        "2s racy 窗口内必须重算真实 MD5 而非复用缓存哈希"
    );

    let old_time = std::time::SystemTime::now() - Duration::from_secs(5);
    fs::OpenOptions::new()
        .write(true)
        .open(&reuse_full)
        .unwrap()
        .set_modified(old_time)
        .unwrap();
    let fast = read_meta_fast(&root, reuse_rel).unwrap().unwrap();
    let sentinel_task = FileChangeTask {
        id: "reuse-1".into(),
        project_id: "p1".into(),
        path: reuse_rel.into(),
        kind: FileChangeKind::Created,
        status: FileChangeStatus::Processing,
        hash_before: None,
        hash_after: Some("sentinel-cached-md5".into()),
        size: Some(fast.size),
        mtime_ms: Some(fast.mtime_ms),
        created_at: now_ms(),
        updated_at: now_ms(),
        retry_count: 0,
        error: None,
        needs_rerun: false,
    };
    let reused = resolve_task_meta_reuse_or_hash(&root, &sentinel_task)
        .unwrap()
        .unwrap();
    assert_eq!(reused.hash.as_deref(), Some("sentinel-cached-md5"));

    // 30 个任务跨批次（PROCESS_BATCH_SIZE = 25）一次性提交并清空队列
    ensure_sync_dir(&root).unwrap();
    let rels = (0..30)
        .map(|i| {
            let rel = format!("raw/sources/batch-{i}.md");
            fs::write(root.join(&rel), format!("batch content {i}")).unwrap();
            rel
        })
        .collect::<BTreeSet<_>>();
    enqueue_paths(&root, "p1", rels).unwrap();
    let done = process_queue_inner(&root, "p1", &mut |_| {}, &mut |_| {}).unwrap();
    assert_eq!(done.len(), 30);
    let queue = with_queue_lock(&root, || read_queue(&root)).unwrap();
    let snapshot = with_queue_lock(&root, || read_snapshot(&root)).unwrap();
    assert!(queue.tasks.is_empty());
    assert_eq!(snapshot.files.len(), 30);

    let _ = fs::remove_dir_all(root);
}

pub(super) static WATCHER_GEN_TEST_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

#[test]
fn file_sync_commands_reject_out_of_scope_paths_fail_closed() {
    let _watcher_gen_guard = WATCHER_GEN_TEST_LOCK
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    #[cfg(windows)]
    let outside = r"C:\Windows\System32\niko-file-sync-scope-deny";
    #[cfg(not(windows))]
    let outside = "/etc/niko-file-sync-scope-deny";

    let gen_before = WATCHER_GENERATION.load(Ordering::SeqCst);

    for err in [
        prepare_project_file_watcher("p1", outside, None, &mut |_| {}, &mut |_| {})
            .expect_err("start_project_file_watcher must reject out-of-scope"),
        rescan_project_files_inner("p1", outside, None, &mut |_| {}, &mut |_| {})
            .expect_err("rescan_project_files must reject out-of-scope"),
        retry_file_change_task_inner("p1", outside, "task-1", &mut |_| {}, &mut |_| {})
            .expect_err("retry_file_change_task must reject out-of-scope"),
        ignore_file_change_task_inner("p1", outside, "task-1", &mut |_| {})
            .expect_err("ignore_file_change_task must reject out-of-scope"),
    ] {
        assert!(
            err.contains("FS_SCOPE_DENIED"),
            "expected FS_SCOPE_DENIED, got: {err}"
        );
    }

    assert_eq!(
        WATCHER_GENERATION.load(Ordering::SeqCst),
        gen_before,
        "denied watcher start must not bump watcher generation"
    );
    assert!(!Path::new(outside).exists());
}

#[test]
fn write_json_replaces_existing_file_in_place() {
    let root = temp_root("write-json-replace");
    let target = root.join("state.json");
    let first = serde_json::json!({ "version": 1, "note": "initial" });
    let second = serde_json::json!({ "version": 2, "note": "updated" });

    write_json(target.clone(), &first).unwrap();
    write_json(target.clone(), &second).unwrap();

    let text = fs::read_to_string(&target).unwrap();
    let parsed: serde_json::Value = serde_json::from_str(&text).unwrap();
    assert_eq!(parsed, second);

    let leftover_tmp: Vec<_> = fs::read_dir(&root)
        .unwrap()
        .filter_map(Result::ok)
        .filter(|entry| entry.file_name().to_string_lossy().ends_with(".tmp"))
        .collect();
    assert!(leftover_tmp.is_empty(), "expected no leftover .tmp files");

    let _ = fs::remove_dir_all(root);
}

#[test]
fn dedup_event_paths_keeps_first_occurrence_order() {
    let a = PathBuf::from("raw/sources/a.md");
    let b = PathBuf::from("raw/sources/b.md");
    let c = PathBuf::from("QM/c.md");

    let deduped = dedup_event_paths(vec![a.clone(), b.clone(), a.clone(), c.clone(), b.clone()]);

    assert_eq!(deduped, vec![a, b, c]);
}

#[test]
fn supplemental_watch_dirs_skips_regular_nested_dirs_under_root() {
    let root = temp_root("supplemental-watch-regular-dirs");
    fs::create_dir_all(root.join("raw/sources")).unwrap();
    fs::create_dir_all(root.join("QM")).unwrap();
    fs::create_dir_all(root.join("wiki")).unwrap();

    let extra = supplemental_watch_dirs(&root);
    assert!(
        extra.is_empty(),
        "regular nested subdirs already covered by recursive root watch must not duplicate watchers: {extra:?}"
    );

    let _ = fs::remove_dir_all(root);
}

#[test]
fn file_sync_stop_sync_bumps_generation_even_when_poisoned() {
    let _watcher_gen_guard = WATCHER_GEN_TEST_LOCK
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    let before = WATCHER_GENERATION.load(Ordering::SeqCst);
    let state = Arc::new(FileSyncState::default());
    let cloned = Arc::clone(&state);
    let _ = std::thread::spawn(move || {
        let _guard = cloned.inner.lock().unwrap();
        panic!("poison file sync mutex");
    })
    .join();
    state.stop_sync();
    let after = WATCHER_GENERATION.load(Ordering::SeqCst);
    assert!(after > before);
}

#[test]
fn drain_watcher_overflow_only_resets_its_own_flag_and_marks_root() {
    let root = PathBuf::from("E:/tmp/overflow-project");
    let flag_a = Arc::new(AtomicBool::new(true));
    let flag_b = Arc::new(AtomicBool::new(true));
    let mut pending = BTreeSet::new();

    drain_watcher_overflow(&flag_a, &mut pending, &root);

    assert!(!flag_a.load(Ordering::Relaxed));
    assert!(flag_b.load(Ordering::Relaxed));
    assert!(pending.contains(&root));
}

#[tokio::test]
async fn rescan_runs_via_spawn_blocking_without_blocking_executor() {
    let tmp = temp_root("async-spawn-blocking");
    let path_str = tmp.to_string_lossy().to_string();
    let res = tauri::async_runtime::spawn_blocking(move || {
        run_guarded("rescan_project_files_test", || {
            rescan_project_files_inner("p-async", &path_str, None, &mut |_| {}, &mut |_| {})
        })
    })
    .await
    .expect("spawn_blocking task should join");

    assert!(res.is_ok(), "unexpected error: {res:?}");
    let _ = fs::remove_dir_all(tmp);
}

#[test]
fn watcher_commands_enforce_app_lock_gate_in_entry_blocks() {
    let src = include_str!("file_sync.rs");
    let prod_section = src.split("\nmod tests {").next().unwrap_or(src);
    let start_block = prod_section
        .split("pub async fn start_project_file_watcher<R: tauri::Runtime>(")
        .nth(1)
        .and_then(|rest| rest.split("pub async fn stop_project_file_watcher(").next())
        .expect("start_project_file_watcher block");
    let stop_block = prod_section
        .split("pub async fn stop_project_file_watcher(")
        .nth(1)
        .and_then(|rest| rest.split("fn rescan_project_files_inner(").next())
        .expect("stop_project_file_watcher block");
    assert!(
        start_block.contains("crate::app_lock::require_unlocked_async().await?"),
        "missing require_unlocked_async in start_project_file_watcher"
    );
    assert!(
        stop_block.contains("crate::app_lock::require_unlocked_async().await?"),
        "missing require_unlocked_async in stop_project_file_watcher"
    );
}

#[test]
fn ipc_file_sync_commands_lock_gate_events_and_watcher_switch() {
    use crate::tauri_test_harness::{build_mock_app, global_test_serial, invoke_ipc_json};
    use tauri::{Listener, Manager};

    struct UnlockOnDrop;
    impl Drop for UnlockOnDrop {
        fn drop(&mut self) {
            crate::app_lock::__set_unlocked_for_test(true);
        }
    }

    let _serial = global_test_serial();
    let _watcher_gen_guard = WATCHER_GEN_TEST_LOCK
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    let _unlock = UnlockOnDrop;

    let base = temp_root("ipc-base");
    let proj_a = base.join("proj-a");
    let proj_b = base.join("proj-b");
    fs::create_dir_all(proj_a.join("raw/sources")).unwrap();
    fs::create_dir_all(proj_b.join("raw/sources")).unwrap();
    fs::write(proj_a.join("raw/sources/a.md"), "alpha").unwrap();
    fs::write(proj_b.join("raw/sources/b.md"), "beta").unwrap();

    crate::fs_scope::init_app_dirs(crate::fs_scope::AppDirs::default());
    crate::fs_scope::grant_dir_subtree(&base).expect("grant base");

    let (app, win) = build_mock_app(|b| {
        b.manage(FileSyncState::default())
            .invoke_handler(tauri::generate_handler![
                start_project_file_watcher,
                stop_project_file_watcher,
                rescan_project_files,
                retry_file_change_task,
                ignore_file_change_task,
            ])
    });

    // 锁定状态直接拒绝 start_project_file_watcher / stop_project_file_watcher
    {
        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .expect("current-thread runtime");
        let app_clone = app.handle().clone();
        let proj_a_str = proj_a.to_string_lossy().to_string();
        rt.block_on(async move {
            let _locked = crate::app_lock::TestLockedAppGuard::locked_async().await;
            let start_err = start_project_file_watcher(
                app_clone.clone(),
                app_clone.state::<FileSyncState>(),
                "pA".to_string(),
                proj_a_str,
                None,
            )
            .await
            .expect_err("start must reject when locked");
            assert!(start_err.contains("[app_lock]"), "got: {start_err}");
            let stop_err = stop_project_file_watcher(app_clone.state::<FileSyncState>())
                .await
                .expect_err("stop must reject when locked");
            assert!(stop_err.contains("[app_lock]"), "got: {stop_err}");
        });
    }

    crate::app_lock::__set_unlocked_for_test(true);

    let (q_tx, q_rx) = mpsc::channel::<serde_json::Value>();
    let (c_tx, c_rx) = mpsc::channel::<serde_json::Value>();
    let _q_listener = app.listen(EVENT_QUEUE_UPDATED, move |event| {
        if let Ok(val) = serde_json::from_str::<serde_json::Value>(event.payload()) {
            let _ = q_tx.send(val);
        }
    });
    let _c_listener = app.listen(EVENT_CHANGED, move |event| {
        if let Ok(val) = serde_json::from_str::<serde_json::Value>(event.payload()) {
            let _ = c_tx.send(val);
        }
    });

    let proj_a_str = proj_a.to_string_lossy().to_string();
    let proj_b_str = proj_b.to_string_lossy().to_string();

    // 启动监听 proj_a
    let started_a = invoke_ipc_json(
        &win,
        "start_project_file_watcher",
        serde_json::json!({
            "projectId": "pA",
            "projectPath": proj_a_str,
            "sourceWatchConfig": null
        }),
    )
    .expect("start watcher A");
    assert!(started_a["tasks"].is_array());
    assert!(q_rx.recv_timeout(Duration::from_secs(5)).is_ok());
    let changed_ev = c_rx
        .recv_timeout(Duration::from_secs(5))
        .expect("changed A");
    assert_eq!(changed_ev["projectId"], "pA");

    // 同一根目录重开（跳过 evict 分支，仍 drop prev_watcher）
    invoke_ipc_json(
        &win,
        "start_project_file_watcher",
        serde_json::json!({
            "projectId": "pA",
            "projectPath": proj_a_str,
            "sourceWatchConfig": null
        }),
    )
    .expect("restart watcher A");

    // 切换至不同根目录 proj_b（触发 old_root evict 与 drop prev_watcher）
    invoke_ipc_json(
        &win,
        "start_project_file_watcher",
        serde_json::json!({
            "projectId": "pB",
            "projectPath": proj_b_str,
            "sourceWatchConfig": null
        }),
    )
    .expect("switch watcher to B");

    // rescan_project_files 检测新文件并触发事件
    fs::write(proj_b.join("raw/sources/b2.md"), "beta2").unwrap();
    let rescan = invoke_ipc_json(
        &win,
        "rescan_project_files",
        serde_json::json!({
            "projectId": "pB",
            "projectPath": proj_b_str,
            "sourceWatchConfig": null
        }),
    )
    .expect("rescan B");
    assert!(rescan["changedTasks"]
        .as_array()
        .is_some_and(|arr| arr.iter().any(|t| t["path"] == "raw/sources/b2.md")));

    // retry_file_change_task 重试失败任务
    write_queue(
        &proj_b,
        &FileChangeQueue {
            version: 1,
            tasks: vec![
                FileChangeTask {
                    id: "retry-1".into(),
                    project_id: "pB".into(),
                    path: "raw/sources/b2.md".into(),
                    kind: FileChangeKind::Modified,
                    status: FileChangeStatus::Failed,
                    hash_before: None,
                    hash_after: None,
                    size: None,
                    mtime_ms: None,
                    created_at: 1,
                    updated_at: 1,
                    retry_count: MAX_RETRY_COUNT,
                    error: Some("err".into()),
                    needs_rerun: false,
                },
                FileChangeTask {
                    id: "ign-1".into(),
                    project_id: "pB".into(),
                    path: "raw/sources/b.md".into(),
                    kind: FileChangeKind::Modified,
                    status: FileChangeStatus::Failed,
                    hash_before: None,
                    hash_after: None,
                    size: None,
                    mtime_ms: None,
                    created_at: 1,
                    updated_at: 1,
                    retry_count: 1,
                    error: Some("err".into()),
                    needs_rerun: false,
                },
            ],
        },
    )
    .unwrap();
    let after_retry = invoke_ipc_json(
        &win,
        "retry_file_change_task",
        serde_json::json!({
            "projectId": "pB",
            "projectPath": proj_b_str,
            "taskId": "retry-1"
        }),
    )
    .expect("retry task");
    assert_eq!(after_retry["tasks"].as_array().unwrap().len(), 1);
    assert_eq!(after_retry["tasks"][0]["id"], "ign-1");

    // ignore_file_change_task 移除剩余任务
    let after_ign = invoke_ipc_json(
        &win,
        "ignore_file_change_task",
        serde_json::json!({
            "projectId": "pB",
            "projectPath": proj_b_str,
            "taskId": "ign-1"
        }),
    )
    .expect("ignore task");
    assert!(after_ign["tasks"].as_array().unwrap().is_empty());

    // 停止监听（清理 old_watcher 与 evict pool）
    invoke_ipc_json(&win, "stop_project_file_watcher", serde_json::json!({}))
        .expect("stop watcher");

    // 空任务 emit_changed_batch 立即返回，不发空事件
    while c_rx.try_recv().is_ok() {}
    emit_changed_batch(app.handle(), "pB", Vec::new());
    assert!(c_rx.try_recv().is_err());

    let _ = fs::remove_dir_all(base);
}

#[test]
fn handle_changed_paths_periodic_rescan_and_worker_loop_branches() {
    use crate::tauri_test_harness::{build_mock_app, global_test_serial};
    use tauri::Listener;

    let _serial = global_test_serial();
    let _watcher_gen_guard = WATCHER_GEN_TEST_LOCK
        .lock()
        .unwrap_or_else(|e| e.into_inner());

    let root = temp_root("worker-branches");
    fs::create_dir_all(root.join("raw/sources/sub")).unwrap();
    fs::create_dir_all(root.join("QM")).unwrap();
    ensure_sync_dir(&root).unwrap();

    let (app, _win) = build_mock_app(|b| b);
    let (c_tx, c_rx) = mpsc::channel::<serde_json::Value>();
    let (q_tx, q_rx) = mpsc::channel::<serde_json::Value>();
    let _c_sub = app.listen(EVENT_CHANGED, move |event| {
        if let Ok(val) = serde_json::from_str::<serde_json::Value>(event.payload()) {
            let _ = c_tx.send(val);
        }
    });
    let _q_sub = app.listen(EVENT_QUEUE_UPDATED, move |event| {
        if let Ok(val) = serde_json::from_str::<serde_json::Value>(event.payload()) {
            let _ = q_tx.send(val);
        }
    });

    let cfg = default_watch_config();
    let gen = WATCHER_GENERATION.fetch_add(1, Ordering::SeqCst) + 1;

    // 1. 过期代次直接返回
    handle_changed_paths(app.handle(), &root, "p1", &cfg, gen.wrapping_sub(1), vec![]).unwrap();
    rescan_watch_roots(app.handle(), &root, "p1", &cfg, gen.wrapping_sub(1)).unwrap();

    // 2. 空 rels（只有被忽略路径）直接返回
    let ignored_file = root.join("ignore.bin");
    fs::write(&ignored_file, "x").unwrap();
    handle_changed_paths(app.handle(), &root, "p1", &cfg, gen, vec![ignored_file]).unwrap();

    // 3. app_written + 目录遍历 + 单文件 + 确认删除路径
    let deleted_rel = "raw/sources/gone.md";
    let app_rel = "raw/sources/app_written.md";
    let dir_rel = "raw/sources/sub/nested.md";
    let single_rel = "QM/single.md";
    fs::write(root.join(deleted_rel), "old-gone").unwrap();
    fs::write(root.join(app_rel), "app-v1").unwrap();
    sync_snapshot_paths(
        &root,
        BTreeSet::from([deleted_rel.to_string(), app_rel.to_string()]),
    )
    .unwrap();
    fs::remove_file(root.join(deleted_rel)).unwrap();
    fs::write(root.join(app_rel), "app-v2").unwrap();
    mark_app_write_path(&root.join(app_rel));
    fs::write(root.join(dir_rel), "nested").unwrap();
    fs::write(root.join(single_rel), "single").unwrap();

    handle_changed_paths(
        app.handle(),
        &root,
        "p1",
        &cfg,
        gen,
        vec![
            root.join(app_rel),
            root.join("raw/sources/sub"),
            root.join(single_rel),
            root.join(deleted_rel),
        ],
    )
    .unwrap();
    let changed = c_rx.recv_timeout(Duration::from_secs(5)).expect("changed");
    let paths: Vec<&str> = changed["tasks"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|t| t["path"].as_str())
        .collect();
    assert!(paths.contains(&dir_rel));
    assert!(paths.contains(&single_rel));
    assert!(paths.contains(&deleted_rel));
    assert!(!paths.contains(&app_rel));

    // 4. maybe_periodic_rescan（关闭 / 未到周期 / 到期执行）
    let mut last_ts = now_ms();
    maybe_periodic_rescan(
        app.handle(),
        &root,
        "p1",
        &cfg,
        gen,
        &mut last_ts,
        100,
        false,
    );
    maybe_periodic_rescan(
        app.handle(),
        &root,
        "p1",
        &cfg,
        gen,
        &mut last_ts,
        10_000,
        true,
    );
    let mut stale_ts = now_ms() - 500;
    fs::write(root.join("QM/periodic.md"), "periodic").unwrap();
    maybe_periodic_rescan(
        app.handle(),
        &root,
        "p1",
        &cfg,
        gen,
        &mut stale_ts,
        100,
        true,
    );
    assert!(q_rx.recv_timeout(Duration::from_secs(5)).is_ok());

    // 5. run_file_watcher_worker_loop（非周期模式）：覆盖 >256 批量排空、overflow 与防抖触发
    let (tx1, rx1) = mpsc::channel::<PathBuf>();
    let overflow1 = Arc::new(AtomicBool::new(true));
    let app1 = app.handle().clone();
    let root1 = root.clone();
    let cfg1 = cfg.clone();
    let worker1 = std::thread::spawn(move || {
        run_file_watcher_worker_loop(
            rx1,
            overflow1,
            app1,
            root1,
            "p1".to_string(),
            cfg1,
            gen,
            Duration::from_millis(30),
            10_000,
            false,
        );
    });
    fs::write(root.join("raw/sources/w1.md"), "w1").unwrap();
    for i in 0..260 {
        tx1.send(root.join(format!("raw/sources/burst-{i}.md")))
            .unwrap();
    }
    tx1.send(root.join("raw/sources/w1.md")).unwrap();
    // 等待防抖处理完成
    let _ = c_rx.recv_timeout(Duration::from_secs(5));
    drop(tx1);
    worker1.join().expect("worker1 join");

    // 6. run_file_watcher_worker_loop（周期模式）：覆盖 timeout 触发周期扫描与接收事件路径
    while q_rx.try_recv().is_ok() {}
    let (tx2, rx2) = mpsc::channel::<PathBuf>();
    let overflow2 = Arc::new(AtomicBool::new(false));
    let app2 = app.handle().clone();
    let root2 = root.clone();
    let cfg2 = cfg.clone();
    let worker2 = std::thread::spawn(move || {
        run_file_watcher_worker_loop(
            rx2,
            overflow2,
            app2,
            root2,
            "p1".to_string(),
            cfg2,
            gen,
            Duration::from_millis(20),
            50,
            true,
        );
    });
    // 等待至少一次周期扫描队列事件
    assert!(q_rx.recv_timeout(Duration::from_secs(5)).is_ok());
    tx2.send(root.join("QM/single.md")).unwrap();
    let _ = q_rx.recv_timeout(Duration::from_secs(5));
    drop(tx2);
    worker2.join().expect("worker2 join");

    let _ = fs::remove_dir_all(root);
}

#[test]
fn file_sync_remaining_edge_branches_for_coverage() {
    let _watcher_gen_guard = WATCHER_GEN_TEST_LOCK
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    let root = temp_root("edge-branches");
    ensure_sync_dir(&root).unwrap();

    // 1. stop_sync 在携带 project_path 且 poisoned 时触发 evict_wiki_fts_ro_pool_for_project
    let state = Arc::new(FileSyncState::default());
    state
        .set_watcher(None, Some("p-evict".into()), Some(root.clone()))
        .unwrap();
    let state_clone = Arc::clone(&state);
    let _ = std::thread::spawn(move || {
        let _g = state_clone.inner.lock().unwrap();
        panic!("poison with project_path");
    })
    .join();
    state.stop_sync();

    // 2. collect_known_paths 含 `..` 路径触发 normalize_rel_path -> None
    let cfg = default_watch_config();
    let rules = SourceWatchRules::new(&cfg);
    let mut rels = BTreeSet::new();
    collect_known_paths(
        &root,
        &root.join("raw/sources/../outside.md"),
        &FileSnapshot::default(),
        &mut rels,
        &rules,
    );
    assert!(rels.is_empty());

    // 3. enqueue_rescan_changes / enqueue_paths 对已稳定未变更文件直接跳过
    let stable_rel = "raw/sources/stable.md";
    let stable_full = root.join(stable_rel);
    fs::write(&stable_full, "stable").unwrap();
    let old_time = std::time::SystemTime::now() - Duration::from_secs(10);
    fs::OpenOptions::new()
        .write(true)
        .open(&stable_full)
        .unwrap()
        .set_modified(old_time)
        .unwrap();
    sync_snapshot_paths(&root, BTreeSet::from([stable_rel.to_string()])).unwrap();
    enqueue_paths(&root, "p1", BTreeSet::new()).unwrap();
    enqueue_rescan_changes(&root, "p1", &cfg).unwrap();
    enqueue_paths(&root, "p1", BTreeSet::from([stable_rel.to_string()])).unwrap();
    assert!(read_queue(&root).unwrap().tasks.is_empty());

    // 4. process_queue_with_final_queue: 并发变更（updated_at 不一致）导致 needs_rerun 重置为 Pending，以及非 Processing 任务跳过
    write_queue(
        &root,
        &FileChangeQueue {
            version: 1,
            tasks: vec![
                FileChangeTask {
                    id: "race-rerun".into(),
                    project_id: "p1".into(),
                    path: stable_rel.into(),
                    kind: FileChangeKind::Modified,
                    status: FileChangeStatus::Pending,
                    hash_before: None,
                    hash_after: None,
                    size: None,
                    mtime_ms: None,
                    created_at: 1,
                    updated_at: 1,
                    retry_count: 0,
                    error: None,
                    needs_rerun: false,
                },
                FileChangeTask {
                    id: "race-failed".into(),
                    project_id: "p1".into(),
                    path: stable_rel.into(),
                    kind: FileChangeKind::Modified,
                    status: FileChangeStatus::Pending,
                    hash_before: None,
                    hash_after: None,
                    size: None,
                    mtime_ms: None,
                    created_at: 1,
                    updated_at: 1,
                    retry_count: 0,
                    error: None,
                    needs_rerun: false,
                },
            ],
        },
    )
    .unwrap();
    let mut injected = false;
    let (_done, final_q) = process_queue_with_final_queue(
        &root,
        "p1",
        &mut |_| {
            if !injected {
                injected = true;
                let mut q = read_queue(&root).unwrap();
                for t in &mut q.tasks {
                    if t.id == "race-rerun" {
                        t.updated_at += 5;
                        t.needs_rerun = true;
                    } else if t.id == "race-failed" {
                        t.status = FileChangeStatus::Failed;
                    }
                }
                write_queue(&root, &q).unwrap();
            }
        },
        &mut |_| {},
    )
    .unwrap();
    assert!(final_q
        .tasks
        .iter()
        .any(|t| t.id == "race-failed" && t.status == FileChangeStatus::Failed));
    assert!(!final_q.tasks.iter().any(|t| t.id == "race-rerun"));

    // 5. sync_snapshot_paths 与 process_queue_with_final_queue 的底层 I/O 错误分支
    #[cfg(windows)]
    let (bad_rel, _hold_lock) = {
        use std::os::windows::fs::OpenOptionsExt;
        let rel = "raw/sources/locked-err.md".to_string();
        let full = root.join(&rel);
        fs::write(&full, "locked-body").unwrap();
        let guard = fs::OpenOptions::new()
            .read(true)
            .write(true)
            .share_mode(0)
            .open(&full)
            .expect("lock file exclusively");
        (rel, Some(guard))
    };
    #[cfg(not(windows))]
    let (bad_rel, _hold_lock): (String, Option<fs::File>) =
        ("raw/sources/bad\0name.md".to_string(), None);

    assert!(sync_snapshot_paths(&root, BTreeSet::from([bad_rel.clone()])).is_err());

    write_queue(
        &root,
        &FileChangeQueue {
            version: 1,
            tasks: vec![FileChangeTask {
                id: "err-task".into(),
                project_id: "p1".into(),
                path: bad_rel,
                kind: FileChangeKind::Modified,
                status: FileChangeStatus::Pending,
                hash_before: None,
                hash_after: None,
                size: None,
                mtime_ms: None,
                created_at: 1,
                updated_at: 1,
                retry_count: 0,
                error: None,
                needs_rerun: false,
            }],
        },
    )
    .unwrap();
    let (_, q_after_err) =
        process_queue_with_final_queue(&root, "p1", &mut |_| {}, &mut |_| {}).unwrap();
    let failed = q_after_err
        .tasks
        .iter()
        .find(|t| t.id == "err-task")
        .expect("failed task kept in queue");
    assert_eq!(failed.status, FileChangeStatus::Failed);
    assert_eq!(failed.retry_count, 1);
    assert!(failed.error.is_some());
    drop(_hold_lock);

    let _ = fs::remove_dir_all(root);
}

#[test]
fn w3c_file_sync_corrupt_state_rescan_and_apply_task_branches() {
    let _serial = crate::tauri_test_harness::global_test_serial();
    let _watcher_gen_guard = WATCHER_GEN_TEST_LOCK
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    let root = temp_root("w3c-corrupt-and-rescan");
    let rel_unchanged = "raw/sources/unchanged.md";
    let rel_changed = "raw/sources/changed.md";
    let rel_deleted = "raw/sources/deleted.md";
    fs::write(root.join(rel_unchanged), "same").unwrap();
    fs::write(root.join(rel_changed), "v1").unwrap();
    fs::write(root.join(rel_deleted), "gone").unwrap();

    ensure_sync_dir(&root).unwrap();
    let cfg = default_watch_config();
    enqueue_rescan_changes(&root, "p1", &cfg).unwrap();
    let tasks = read_queue(&root).unwrap().tasks;
    for t in &tasks {
        apply_task_to_snapshot(&root, t).unwrap();
    }
    write_queue(
        &root,
        &FileChangeQueue {
            version: 1,
            tasks: vec![],
        },
    )
    .unwrap();

    // Update one file, remove one file, leave one unchanged.
    fs::write(root.join(rel_changed), "v2-updated").unwrap();
    fs::remove_file(root.join(rel_deleted)).unwrap();
    sync_snapshot_paths(&root, BTreeSet::from([rel_deleted.to_string()])).unwrap();
    assert!(!read_snapshot(&root)
        .unwrap()
        .files
        .contains_key(rel_deleted));

    enqueue_rescan_changes_for_prefixes(&root, "p1", &[rel_unchanged, "raw/sources"], &cfg)
        .unwrap();
    let queued = read_queue(&root).unwrap();
    assert!(queued.tasks.iter().any(|t| t.path == rel_changed));

    // apply_task_to_snapshot on a deleted file removes cleanly without error.
    let del_task = FileChangeTask {
        id: "del-1".into(),
        project_id: "p1".into(),
        path: rel_deleted.into(),
        kind: FileChangeKind::Deleted,
        status: FileChangeStatus::Pending,
        hash_before: None,
        hash_after: None,
        size: None,
        mtime_ms: None,
        created_at: 1,
        updated_at: 1,
        retry_count: 0,
        error: None,
        needs_rerun: false,
    };
    apply_task_to_snapshot(&root, &del_task).unwrap();

    // Corrupt snapshot surfaces Err across rescan/sync helpers.
    fs::write(root.join(SNAPSHOT_FILE), "{bad-json").unwrap();
    assert!(sync_snapshot_paths(&root, BTreeSet::from([rel_unchanged.to_string()])).is_err());
    assert!(enqueue_rescan_changes(&root, "p1", &cfg).is_err());
    assert!(enqueue_rescan_changes_for_prefixes(&root, "p1", &["raw/sources"], &cfg).is_err());

    // Corrupt queue surfaces Err across prepare/rescan/retry/ignore helpers.
    fs::write(
        root.join(".niko-buddy/file-change-queue.json"),
        "{bad-queue",
    )
    .unwrap();
    let p_str = root.to_string_lossy().to_string();
    assert!(prepare_project_file_watcher("p1", &p_str, None, &mut |_| {}, &mut |_| {}).is_err());
    assert!(rescan_project_files_inner("p1", &p_str, None, &mut |_| {}, &mut |_| {}).is_err());
    assert!(retry_file_change_task_inner("p1", &p_str, "del-1", &mut |_| {}, &mut |_| {}).is_err());
    assert!(ignore_file_change_task_inner("p1", &p_str, "del-1", &mut |_| {}).is_err());

    let _ = fs::remove_dir_all(root);
}

#[test]
fn w3c_file_sync_worker_loop_handles_rescan_overflow_and_error() {
    let _serial = crate::tauri_test_harness::global_test_serial();
    let _watcher_gen_guard = WATCHER_GEN_TEST_LOCK
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    let root = temp_root("w3c-worker-loop");
    ensure_sync_dir(&root).unwrap();
    fs::write(root.join("raw/sources/a.md"), "hello").unwrap();
    // Corrupt snapshot so handle_changed_paths returns Err inside worker loop.
    fs::write(root.join(SNAPSHOT_FILE), "{not-valid-snapshot").unwrap();

    let (app, _win) = crate::tauri_test_harness::build_mock_app(|b| b);
    let (tx, rx) = mpsc::channel::<PathBuf>();
    let overflow = Arc::new(AtomicBool::new(true));
    let watch_gen = WATCHER_GENERATION.fetch_add(1, Ordering::SeqCst) + 1;
    let changed_path = root.join("raw/sources/a.md");
    let sender = std::thread::spawn(move || {
        let _ = tx.send(changed_path);
        // Wait longer than debounce (5ms) so Timeout fires and invokes handle_changed_paths.
        std::thread::sleep(Duration::from_millis(40));
        drop(tx);
    });

    // Run with rescan_on=true and non-zero rescan_ms (rescan_ms=0 never polls Disconnected),
    // so overflow drain, error handling, periodic rescan timeout, and disconnect exit all run.
    run_file_watcher_worker_loop(
        rx,
        overflow,
        app.handle().clone(),
        root.clone(),
        "p1".to_string(),
        default_watch_config(),
        watch_gen,
        Duration::from_millis(5),
        10,
        true,
    );
    let _ = sender.join();

    // Second pass with empty channel + overflow=false hits rescan timeout (L253-257) then break.
    let (tx2, rx2) = mpsc::channel::<PathBuf>();
    let sender2 = std::thread::spawn(move || {
        std::thread::sleep(Duration::from_millis(25));
        drop(tx2);
    });
    run_file_watcher_worker_loop(
        rx2,
        Arc::new(AtomicBool::new(false)),
        app.handle().clone(),
        root.clone(),
        "p1".to_string(),
        default_watch_config(),
        watch_gen,
        Duration::from_millis(5),
        10,
        true,
    );
    let _ = sender2.join();

    let _ = fs::remove_dir_all(root);
}
