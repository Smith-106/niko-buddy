use super::*;
use crate::tauri_test_harness::{build_mock_app, global_test_serial, invoke_ipc_json};

struct TempProjectDir(PathBuf);

impl TempProjectDir {
    fn new(tag: &str) -> Self {
        let dir = std::env::temp_dir().join(format!(
            "niko-proj-cov-{tag}-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4().simple()
        ));
        fs::create_dir_all(&dir).expect("create temp dir");
        Self(dir)
    }

    fn path(&self) -> &Path {
        &self.0
    }
}

impl Drop for TempProjectDir {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

struct UnlockOnDrop;

impl Drop for UnlockOnDrop {
    fn drop(&mut self) {
        crate::app_lock::__set_unlocked_for_test(true);
    }
}

fn try_create_dir_link(link: &Path, target: &Path) -> bool {
    #[cfg(unix)]
    {
        std::os::unix::fs::symlink(target, link).is_ok()
    }
    #[cfg(windows)]
    {
        std::os::windows::fs::symlink_dir(target, link).is_ok()
            || std::process::Command::new("cmd")
                .args([
                    "/c",
                    "mklink",
                    "/J",
                    &link.to_string_lossy(),
                    &target.to_string_lossy(),
                ])
                .stdout(std::process::Stdio::null())
                .stderr(std::process::Stdio::null())
                .status()
                .is_ok_and(|s| s.success())
    }
    #[cfg(not(any(unix, windows)))]
    {
        let _ = (link, target);
        false
    }
}

fn remove_dir_link(link: &Path) {
    #[cfg(windows)]
    let _ = fs::remove_dir(link);
    #[cfg(not(windows))]
    let _ = fs::remove_file(link);
}

#[test]
fn allow_project_asset_scope_handles_existing_and_missing_dirs() {
    let _serial = global_test_serial();
    let (app, _win) = build_mock_app(|b| b);
    let tmp = TempProjectDir::new("asset-scope");
    let existing = tmp.path().join("book");
    fs::create_dir_all(&existing).expect("create book dir");
    let missing = tmp.path().join("nonexistent-book");

    allow_project_asset_scope(app.handle(), &existing);
    allow_project_asset_scope(app.handle(), &missing);
}

#[test]
fn ipc_open_project_folder_and_open_file_location_enforce_lock_and_guards() {
    let _serial = global_test_serial();
    let _unlock_guard = UnlockOnDrop;
    let tmp = TempProjectDir::new("ipc-opener");
    crate::fs_scope::init_app_dirs(crate::fs_scope::AppDirs::default());
    crate::fs_scope::grant_dir_subtree(tmp.path()).expect("grant temp dir");

    let (_app, win) = build_mock_app(|b| {
        b.plugin(tauri_plugin_opener::init())
            .invoke_handler(tauri::generate_handler![
                open_project_folder,
                open_file_location,
            ])
    });

    // 锁定状态下两个命令都必须被 app_lock 拒绝（在当前线程 runtime 启用 TestLockedAppGuard）。
    {
        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .expect("current-thread runtime");
        let app_handle = _app.handle().clone();
        let folder_path = tmp.path().to_string_lossy().into_owned();
        let file_path = tmp.path().join("missing.md").to_string_lossy().into_owned();
        rt.block_on(async move {
            let _locked = crate::app_lock::TestLockedAppGuard::locked_async().await;
            let locked_folder = open_project_folder(app_handle.clone(), folder_path)
                .await
                .expect_err("open_project_folder must reject when locked");
            assert!(locked_folder.contains("[app_lock]"), "got: {locked_folder}");
            let locked_file = open_file_location(app_handle, file_path)
                .await
                .expect_err("open_file_location must reject when locked");
            assert!(locked_file.contains("[app_lock]"), "got: {locked_file}");
        });
    }

    // 解锁状态下校验非法输入与不存在文件（绝不拉起系统资源管理器）。
    crate::app_lock::__set_unlocked_for_test(true);

    let err_empty_folder = invoke_ipc_json(
        &win,
        "open_project_folder",
        serde_json::json!({ "path": "   " }),
    )
    .expect_err("blank path must fail");
    assert!(err_empty_folder.to_string().contains("不能为空"));

    let err_ctrl_folder = invoke_ipc_json(
        &win,
        "open_project_folder",
        serde_json::json!({ "path": "bad\npath" }),
    )
    .expect_err("control char path must fail");
    assert!(err_ctrl_folder.to_string().contains("控制字符"));

    let err_missing_folder = invoke_ipc_json(
        &win,
        "open_project_folder",
        serde_json::json!({ "path": tmp.path().join("no-such-proj").to_string_lossy() }),
    )
    .expect_err("missing folder must fail");
    assert!(err_missing_folder.to_string().contains("不存在"));

    let err_denied_folder = invoke_ipc_json(
        &win,
        "open_project_folder",
        serde_json::json!({ "path": tmp.path().join(".ssh").to_string_lossy() }),
    )
    .expect_err("credential dir must fail");
    assert!(err_denied_folder.to_string().contains("FS_SCOPE_DENIED"));

    let err_missing_file = invoke_ipc_json(
        &win,
        "open_file_location",
        serde_json::json!({ "path": tmp.path().join("does-not-exist.md").to_string_lossy() }),
    )
    .expect_err("missing file must fail");
    assert!(err_missing_file.to_string().contains("文件不存在"));

    let err_bad_file = invoke_ipc_json(
        &win,
        "open_file_location",
        serde_json::json!({ "path": "   " }),
    )
    .expect_err("blank file path must fail");
    assert!(!err_bad_file.to_string().is_empty());
}

#[test]
fn prepare_open_and_recovery_cover_empty_control_legacy_and_journal_branches() {
    let _serial = global_test_serial();
    let _unlock_guard = UnlockOnDrop;
    crate::app_lock::__set_unlocked_for_test(true);

    let err_empty = prepare_project_open("  ").expect_err("empty path must fail");
    assert!(err_empty.contains("不能为空"));
    let err_ctrl = prepare_project_open("foo\0bar").expect_err("control char must fail");
    assert!(err_ctrl.contains("控制字符"));

    let tmp = TempProjectDir::new("open-recovery");
    let proj_root = tmp.path().join("legacy-with-journal");
    fs::create_dir_all(proj_root.join(LEGACY_KNOWLEDGE_DIR)).expect("create legacy wiki dir");
    fs::write(proj_root.join("schema.md"), "# schema").expect("write schema");
    let chapter = proj_root.join("ch1.md");
    let after_bytes = b"crashed-chapter";
    fs::write(&chapter, after_bytes).expect("write chapter");

    use base64::{engine::general_purpose::STANDARD as B64, Engine as _};
    let journal = serde_json::json!({
        "schema_version": 1,
        "pid": 999_997_u32,
        "entries": [{
            "target": chapter.to_string_lossy(),
            "existed_before": true,
            "before_base64": B64.encode(b"original-chapter"),
            "after_sha256": crate::commands::backup_stage::sha256_hex(after_bytes),
        }]
    });
    fs::write(
        proj_root.join(".nb-batch-journal-999997-0.json"),
        serde_json::to_vec(&journal).expect("serialize journal"),
    )
    .expect("write journal");

    let opened = open_project_with_optional_app::<tauri::test::MockRuntime>(
        None,
        &proj_root.to_string_lossy(),
    )
    .expect("open project with legacy dir and interrupted journal");
    assert_eq!(opened.name, "legacy-with-journal");
    assert!(proj_root.join(KNOWLEDGE_DIR).is_dir());
    assert_eq!(
        fs::read_to_string(&chapter).expect("read recovered chapter"),
        "original-chapter"
    );
}

#[test]
fn create_validate_write_and_bootstrap_cover_remaining_branches() {
    let _serial = global_test_serial();
    let _unlock_guard = UnlockOnDrop;
    crate::app_lock::__set_unlocked_for_test(true);

    let tmp = TempProjectDir::new("misc-branches");

    // create_project_impl: 目标目录已存在。
    let existing_target = tmp.path().join("already-here");
    fs::create_dir_all(&existing_target).expect("mkdir existing");
    let err_exists = create_project_impl(
        "already-here".to_string(),
        tmp.path().to_string_lossy().into_owned(),
    )
    .expect_err("existing project dir must fail");
    assert!(err_exists.contains("目录已存在"), "got: {err_exists}");

    // create_project_impl & validate_wiki_project_root: 符号链接/Junction 目标拒绝。
    let real_outside = tmp.path().join("outside-real");
    fs::create_dir_all(&real_outside).expect("mkdir outside");
    let link_target = tmp.path().join("linked-book");
    if try_create_dir_link(&link_target, &real_outside) {
        let err_create_link = create_project_impl(
            "linked-book".to_string(),
            tmp.path().to_string_lossy().into_owned(),
        )
        .expect_err("symlink target must fail");
        assert!(err_create_link.contains("符号链接或重解析点"));

        let err_val_link =
            validate_wiki_project_root(&link_target).expect_err("symlink root must fail");
        assert!(err_val_link.contains("符号链接或重解析点"));
        remove_dir_link(&link_target);
    }

    // validate_wiki_project_root: 不存在 / 普通文件 / 空目录 / 仅含 .md 文件自动建 schema.md 与 QM/。
    let err_missing = validate_wiki_project_root(&tmp.path().join("missing-root"))
        .expect_err("missing root must fail");
    assert!(err_missing.contains("路径不存在"));

    let plain_file = tmp.path().join("not-a-folder.txt");
    fs::write(&plain_file, "hi").expect("write file");
    let err_file = validate_wiki_project_root(&plain_file).expect_err("file root must fail");
    assert!(err_file.contains("不是文件夹"));

    let empty_dir = tmp.path().join("empty-dir");
    fs::create_dir_all(&empty_dir).expect("mkdir empty");
    let err_empty_unauth = validate_wiki_project_root(&empty_dir)
        .expect_err("unauthorized empty dir must fail with FS_SCOPE_DENIED before probing .md");
    assert!(
        err_empty_unauth.contains("FS_SCOPE_DENIED"),
        "expected FS_SCOPE_DENIED without existence oracle, got: {err_empty_unauth}"
    );
    crate::fs_scope::grant_dir_subtree(&empty_dir).expect("grant empty dir");
    let err_empty =
        validate_wiki_project_root(&empty_dir).expect_err("authorized empty dir must still fail");
    assert!(err_empty.contains("不是有效的项目文件夹"));

    let md_only = tmp.path().join("md-only");
    fs::create_dir_all(&md_only).expect("mkdir md_only");
    fs::write(md_only.join("draft.md"), "# draft").expect("write md");
    let err_unauth_md =
        validate_wiki_project_root(&md_only).expect_err("unauthorized md-only dir must be denied");
    assert!(err_unauth_md.contains("FS_SCOPE_DENIED"), "{err_unauth_md}");
    assert!(!md_only.join("schema.md").exists());
    assert!(!md_only.join(KNOWLEDGE_DIR).exists());

    crate::fs_scope::grant_dir_subtree(&md_only).expect("grant md-only subtree");
    validate_wiki_project_root(&md_only).expect("authorized md-only dir should auto-bootstrap");
    assert!(md_only.join("schema.md").is_file());
    assert!(md_only.join(KNOWLEDGE_DIR).is_dir());

    // write_project_file: 父路径被文件占用（Windows 报 create_dir_all，Unix 因 ENOTDIR 在 symlink_metadata 拒绝）& 目标本身是目录。
    let err_parent_file = write_project_file(plain_file.join("child.md"), "x")
        .expect_err("parent being a file must fail");
    assert!(
        err_parent_file.contains("Failed to create parent dirs")
            || err_parent_file.contains("读取项目文件元数据失败"),
        "{err_parent_file}"
    );

    let err_target_dir =
        write_project_file(empty_dir.clone(), "x").expect_err("target being a dir must fail");
    assert!(err_target_dir.contains("Failed to write file"));

    // bootstrap_novel_status: 已存在 .novel/status.json 时直接幂等返回 Ok(())。
    let status_root = tmp.path().join("has-status");
    fs::create_dir_all(status_root.join(".novel")).expect("mkdir .novel");
    fs::write(
        status_root.join(".novel").join("status.json"),
        r#"{"ok":1}"#,
    )
    .expect("write");
    bootstrap_novel_status(&status_root).expect("existing status.json should short-circuit Ok");
    assert_eq!(
        fs::read_to_string(status_root.join(".novel").join("status.json")).expect("read"),
        r#"{"ok":1}"#
    );

    // validate_open_project_folder_target 空路径与控制字符。
    assert!(validate_open_project_folder_target("")
        .expect_err("empty")
        .contains("不能为空"));
    assert!(validate_open_project_folder_target("a\0b")
        .expect_err("nul")
        .contains("控制字符"));
}

#[test]
fn ipc_create_and_open_project_roundtrip_and_runtime_hooks_with_mock_runtime() {
    let _serial = global_test_serial();
    let _unlock_guard = UnlockOnDrop;
    let tmp = TempProjectDir::new("ipc-create-open");
    crate::fs_scope::init_app_dirs(crate::fs_scope::AppDirs::default());

    let (app, win) = build_mock_app(|b| {
        b.invoke_handler(tauri::generate_handler![create_project, open_project])
    });

    // 1) 未注册 StatusWatcherState 时调用 apply_project_runtime_hooks 仅 warn 降级不阻断。
    let hook_dir = tmp.path().join("hook-fallback");
    fs::create_dir_all(&hook_dir).expect("mkdir hook_dir");
    apply_project_runtime_hooks(app.handle(), &hook_dir.to_string_lossy());

    // 2) 锁定态下两个命令均必须拒绝。
    {
        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .expect("current_thread runtime");
        let app_handle = app.handle().clone();
        let parent_str = tmp.path().to_string_lossy().into_owned();
        rt.block_on(async move {
            let _locked = crate::app_lock::TestLockedAppGuard::locked_async().await;
            let err_create =
                create_project(app_handle.clone(), "locked-book".into(), parent_str.clone())
                    .await
                    .expect_err("create_project must reject while locked");
            assert!(err_create.contains("[app_lock]"), "{err_create}");
            let err_open = open_project(app_handle, parent_str)
                .await
                .expect_err("open_project must reject while locked");
            assert!(err_open.contains("[app_lock]"), "{err_open}");
        });
    }

    // 3) 解锁态注册 StatusWatcherState 后完整跑通 create_project 与 open_project IPC。
    use tauri::Manager;
    app.manage(crate::status_watcher::StatusWatcherState::default());
    crate::app_lock::__set_unlocked_for_test(true);

    let created = invoke_ipc_json(
        &win,
        "create_project",
        serde_json::json!({
            "name": "mock-novel",
            "path": tmp.path().to_string_lossy(),
        }),
    )
    .expect("create_project IPC should succeed");
    let created_path = created["path"].as_str().expect("project path").to_string();
    assert_eq!(created["name"], "mock-novel");

    let opened = invoke_ipc_json(
        &win,
        "open_project",
        serde_json::json!({ "path": created_path }),
    )
    .expect("open_project IPC should succeed");
    assert_eq!(opened["name"], "mock-novel");

    // create_project_with_optional_app(None) 路径。
    let headless = create_project_with_optional_app::<tauri::test::MockRuntime>(
        None,
        "headless-novel".into(),
        tmp.path().to_string_lossy().into_owned(),
    )
    .expect("headless create should succeed");
    assert_eq!(headless.name, "headless-novel");
}

mod migration_tests {
    use super::*;

    struct TempRoot(PathBuf);

    impl TempRoot {
        fn new(tag: &str) -> Self {
            let dir = std::env::temp_dir().join(format!(
                "niko-migrate-{tag}-{}-{}",
                std::process::id(),
                uuid::Uuid::new_v4().simple()
            ));
            fs::create_dir_all(&dir).unwrap();
            Self(dir)
        }

        fn path(&self) -> &Path {
            &self.0
        }

        fn seed(&self, name: &str, marker: &str) {
            let dir = self.0.join(name);
            fs::create_dir_all(&dir).unwrap();
            fs::write(dir.join("marker.txt"), marker).unwrap();
        }

        fn has(&self, name: &str) -> bool {
            self.0.join(name).exists()
        }

        fn marker(&self, name: &str) -> String {
            fs::read_to_string(self.0.join(name).join("marker.txt")).unwrap()
        }
    }

    impl Drop for TempRoot {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn migrates_all_three_legacy_dirs() {
        let root = TempRoot::new("all");
        root.seed(LEGACY_META_DIR, "meta");
        root.seed(LEGACY_KNOWLEDGE_DIR, "knowledge");

        migrate_project_dirs(root.path()).unwrap();

        assert!(root.has(META_DIR));
        assert!(!root.has(LEGACY_META_DIR));
        assert!(root.has(KNOWLEDGE_DIR));
        assert!(!root.has(LEGACY_KNOWLEDGE_DIR));
        assert_eq!(root.marker(META_DIR), "meta");
        assert_eq!(root.marker(KNOWLEDGE_DIR), "knowledge");
    }

    #[test]
    fn noop_when_nothing_to_migrate() {
        let root = TempRoot::new("empty");
        migrate_project_dirs(root.path()).unwrap();
        assert!(!root.has(META_DIR));
        assert!(!root.has(KNOWLEDGE_DIR));
    }

    #[test]
    fn never_overwrites_existing_target() {
        let root = TempRoot::new("conflict");
        root.seed(META_DIR, "current");
        root.seed(LEGACY_META_DIR, "legacy");
        root.seed(KNOWLEDGE_DIR, "current-knowledge");
        root.seed(LEGACY_KNOWLEDGE_DIR, "legacy-knowledge");

        migrate_project_dirs(root.path()).unwrap();

        assert_eq!(root.marker(META_DIR), "current");
        assert_eq!(root.marker(KNOWLEDGE_DIR), "current-knowledge");
        assert_eq!(
            fs::read_to_string(
                root.path()
                    .join(LEGACY_CONFLICTS_DIR)
                    .join(LEGACY_META_DIR)
                    .join("marker.txt")
            )
            .unwrap(),
            "legacy"
        );
        assert_eq!(
            fs::read_to_string(
                root.path()
                    .join(LEGACY_CONFLICTS_DIR)
                    .join(LEGACY_KNOWLEDGE_DIR)
                    .join("marker.txt")
            )
            .unwrap(),
            "legacy-knowledge"
        );
        assert!(!root.has(LEGACY_META_DIR));
        assert!(!root.has(LEGACY_KNOWLEDGE_DIR));
    }

    #[test]
    fn is_idempotent_across_repeated_runs() {
        let root = TempRoot::new("idem");
        root.seed(LEGACY_META_DIR, "meta");
        root.seed(LEGACY_KNOWLEDGE_DIR, "knowledge");

        migrate_project_dirs(root.path()).unwrap();
        migrate_project_dirs(root.path()).unwrap();
        migrate_project_dirs(root.path()).unwrap();

        assert_eq!(root.marker(META_DIR), "meta");
        assert_eq!(root.marker(KNOWLEDGE_DIR), "knowledge");
    }

    #[test]
    fn first_legacy_meta_name_wins_when_both_present() {
        let root = TempRoot::new("twogen");
        root.seed(LEGACY_META_DIR, "llm-wiki");
        root.seed(LEGACY_QMAI_DIR, "qmai");

        migrate_project_dirs(root.path()).unwrap();

        assert_eq!(root.marker(META_DIR), "llm-wiki");
        assert!(!root.has(LEGACY_QMAI_DIR));
        assert_eq!(
            fs::read_to_string(
                root.path()
                    .join(LEGACY_CONFLICTS_DIR)
                    .join(LEGACY_QMAI_DIR)
                    .join("marker.txt")
            )
            .unwrap(),
            "qmai"
        );
    }

    #[test]
    fn qmai_dir_migrates_when_llm_wiki_absent() {
        let root = TempRoot::new("qmai");
        root.seed(LEGACY_QMAI_DIR, "qmai");

        migrate_project_dirs(root.path()).unwrap();

        assert_eq!(root.marker(META_DIR), "qmai");
        assert!(!root.has(LEGACY_QMAI_DIR));
    }

    #[test]
    fn skips_when_target_path_is_occupied_by_a_file() {
        let root = TempRoot::new("occupied");
        root.seed(LEGACY_KNOWLEDGE_DIR, "k");
        fs::write(root.path().join(KNOWLEDGE_DIR), b"blocker").unwrap();
        migrate_project_dirs(root.path()).unwrap();
        assert!(root.has(LEGACY_KNOWLEDGE_DIR));
    }

    #[test]
    fn report_lists_migrated_and_skipped_steps() {
        let root = TempRoot::new("report");
        root.seed(LEGACY_META_DIR, "meta");
        root.seed(LEGACY_KNOWLEDGE_DIR, "knowledge");

        let report = migrate_project_dirs(root.path()).unwrap();

        assert_eq!(report.steps.len(), 3);
        assert_eq!(report.steps[0].action, MigrationAction::Migrated);
        assert_eq!(
            report.steps[1].action,
            MigrationAction::SkippedSourceMissing
        );
        assert_eq!(report.steps[2].action, MigrationAction::Migrated);
        assert_eq!(report.migrated().len(), 2);
        assert_eq!(report.skipped().len(), 1);
        assert!(!report.is_noop());
    }

    #[test]
    fn report_marks_coexisting_dirs_as_merged() {
        let root = TempRoot::new("report-conflict");
        root.seed(META_DIR, "current");
        root.seed(LEGACY_META_DIR, "legacy");

        let report = migrate_project_dirs(root.path()).unwrap();

        assert_eq!(report.steps[0].action, MigrationAction::Merged);
        assert_eq!(report.merged().len(), 1);
        assert_eq!(report.migrated().len(), 0);
        assert!(!report.is_noop());
        assert_eq!(root.marker(META_DIR), "current");
    }

    #[test]
    fn dry_run_predicts_without_touching_fs() {
        let root = TempRoot::new("dryrun");
        root.seed(LEGACY_QMAI_DIR, "qmai");

        let predicted = migrate_project_dirs_dry_run(root.path());
        assert!(root.has(LEGACY_QMAI_DIR));
        assert!(!root.has(META_DIR));
        assert_eq!(
            predicted.steps[0].action,
            MigrationAction::SkippedSourceMissing
        );
        assert_eq!(predicted.steps[1].action, MigrationAction::Migrated);
        assert_eq!(
            predicted.steps[2].action,
            MigrationAction::SkippedSourceMissing
        );
        let actual = migrate_project_dirs(root.path()).unwrap();
        assert_eq!(actual, predicted);
    }

    #[test]
    fn rollback_restores_completed_renames_in_reverse_order() {
        let root = TempRoot::new("rollback");
        root.seed(META_DIR, "meta-moved");
        root.seed(KNOWLEDGE_DIR, "knowledge-moved");
        let completed: Vec<(&'static str, &'static str)> = vec![
            (LEGACY_META_DIR, META_DIR),
            (LEGACY_KNOWLEDGE_DIR, KNOWLEDGE_DIR),
        ];

        let (rolled_back, failed) = rollback_renames(root.path(), &completed);

        assert_eq!(rolled_back, 2);
        assert!(failed.is_empty());
        assert!(root.has(LEGACY_META_DIR));
        assert!(root.has(LEGACY_KNOWLEDGE_DIR));
        assert!(!root.has(META_DIR));
        assert!(!root.has(KNOWLEDGE_DIR));
        assert_eq!(root.marker(LEGACY_META_DIR), "meta-moved");
        assert_eq!(root.marker(LEGACY_KNOWLEDGE_DIR), "knowledge-moved");
    }

    #[test]
    fn rollback_never_overwrites_a_recreated_legacy_dir() {
        let root = TempRoot::new("rollback-conflict");
        root.seed(META_DIR, "moved");
        root.seed(LEGACY_META_DIR, "recreated");
        let completed: Vec<(&'static str, &'static str)> = vec![(LEGACY_META_DIR, META_DIR)];

        let (rolled_back, failed) = rollback_renames(root.path(), &completed);

        assert_eq!(rolled_back, 0);
        assert_eq!(failed.len(), 1);
        assert_eq!(root.marker(LEGACY_META_DIR), "recreated");
        assert_eq!(root.marker(META_DIR), "moved");
    }

    #[test]
    fn rollback_is_noop_when_nothing_completed() {
        let root = TempRoot::new("rollback-empty");
        assert_eq!(rollback_renames(root.path(), &[]), (0, Vec::new()));
    }

    #[test]
    fn legacy_book_fixture_migrates_to_current_layout() {
        let root = TempRoot::new("legacy-book");
        root.seed(LEGACY_META_DIR, "legacy-meta");
        root.seed(LEGACY_KNOWLEDGE_DIR, "legacy-knowledge");
        root.seed("raw/sources", "source");
        root.seed("exports", "export");
        fs::write(root.path().join("complete-novel.md"), "# 老书正文\n").unwrap();

        let report = migrate_project_dirs(root.path()).unwrap();

        assert!(!root.has(LEGACY_META_DIR));
        assert!(!root.has(LEGACY_KNOWLEDGE_DIR));
        assert!(root.has(META_DIR));
        assert!(root.has(KNOWLEDGE_DIR));
        assert_eq!(root.marker(META_DIR), "legacy-meta");
        assert_eq!(root.marker(KNOWLEDGE_DIR), "legacy-knowledge");
        assert_eq!(root.marker("raw/sources"), "source");
        assert_eq!(root.marker("exports"), "export");
        assert_eq!(
            fs::read_to_string(root.path().join("complete-novel.md")).unwrap(),
            "# 老书正文\n"
        );
        assert_eq!(report.migrated().len(), 2);
        assert!(!report.is_noop());
    }

    #[test]
    fn legacy_book_fixture_migration_is_repeatable() {
        let root = TempRoot::new("legacy-book-repeat");
        root.seed(LEGACY_META_DIR, "m");
        root.seed(LEGACY_KNOWLEDGE_DIR, "k");

        migrate_project_dirs(root.path()).unwrap();
        let second = migrate_project_dirs(root.path()).unwrap();

        assert!(second.is_noop());
        assert_eq!(root.marker(META_DIR), "m");
        assert_eq!(root.marker(KNOWLEDGE_DIR), "k");
    }

    #[test]
    fn conflicts_report_classifies_files_without_touching_fs() {
        let root = TempRoot::new("g4-classify");
        root.seed(META_DIR, "current");
        root.seed(LEGACY_META_DIR, "legacy");
        let legacy = root.path().join(LEGACY_META_DIR);
        let current = root.path().join(META_DIR);
        fs::write(legacy.join("same.json"), "{}").unwrap();
        fs::write(current.join("same.json"), "{}").unwrap();
        fs::create_dir_all(legacy.join("sub")).unwrap();
        fs::write(legacy.join("sub").join("old.md"), "old").unwrap();
        fs::write(current.join("new-only.md"), "new").unwrap();

        let reports = migrate_project_dirs_conflicts(root.path()).unwrap();
        let meta = reports
            .iter()
            .find(|r| r.from == LEGACY_META_DIR)
            .expect("conflict report");

        assert_eq!(meta.to, META_DIR);
        assert_eq!(meta.only_in_legacy, vec!["sub/old.md".to_string()]);
        assert_eq!(meta.identical, vec!["same.json".to_string()]);
        assert_eq!(meta.conflicting, vec!["marker.txt".to_string()]);
        assert!(meta.has_conflicts());
        assert_eq!(root.marker(META_DIR), "current");
        assert_eq!(root.marker(LEGACY_META_DIR), "legacy");
        assert!(legacy.join("sub").join("old.md").exists());
        assert!(!current.join("sub").exists());
    }

    #[test]
    fn conflicts_report_empty_when_no_coexisting_dirs() {
        let empty = TempRoot::new("g4-empty");
        assert!(migrate_project_dirs_conflicts(empty.path())
            .unwrap()
            .is_empty());

        let renamable = TempRoot::new("g4-renamable");
        renamable.seed(LEGACY_KNOWLEDGE_DIR, "k");
        assert!(migrate_project_dirs_conflicts(renamable.path())
            .unwrap()
            .is_empty());
        assert!(renamable.has(LEGACY_KNOWLEDGE_DIR));
    }

    #[test]
    fn conflicts_report_identical_only_has_no_conflicts() {
        let root = TempRoot::new("g4-identical");
        root.seed(KNOWLEDGE_DIR, "same");
        root.seed(LEGACY_KNOWLEDGE_DIR, "same");

        let reports = migrate_project_dirs_conflicts(root.path()).unwrap();
        let knowledge = reports
            .iter()
            .find(|r| r.from == LEGACY_KNOWLEDGE_DIR)
            .expect("conflict report");
        assert_eq!(knowledge.identical, vec!["marker.txt".to_string()]);
        assert!(knowledge.only_in_legacy.is_empty());
        assert!(!knowledge.has_conflicts());
    }

    #[test]
    fn conflicts_report_marks_file_placeholder_as_whole_conflict() {
        let root = TempRoot::new("g4-placeholder");
        root.seed(LEGACY_KNOWLEDGE_DIR, "k");
        fs::write(root.path().join(KNOWLEDGE_DIR), "placeholder").unwrap();

        let reports = migrate_project_dirs_conflicts(root.path()).unwrap();
        let knowledge = reports
            .iter()
            .find(|r| r.from == LEGACY_KNOWLEDGE_DIR)
            .expect("conflict report");
        assert_eq!(knowledge.conflicting, vec![".".to_string()]);
        assert!(knowledge.has_conflicts());
    }

    #[test]
    fn merge_moves_unique_files_drops_identical_and_backs_up_conflicts() {
        let root = TempRoot::new("g4-merge");
        root.seed(META_DIR, "current");
        root.seed(LEGACY_META_DIR, "legacy");
        let legacy = root.path().join(LEGACY_META_DIR);
        let current = root.path().join(META_DIR);
        fs::create_dir_all(legacy.join("sub")).unwrap();
        fs::write(legacy.join("sub").join("old.md"), "old").unwrap();
        fs::write(legacy.join("same.json"), "{}").unwrap();
        fs::write(current.join("same.json"), "{}").unwrap();
        fs::write(legacy.join("diff.json"), "legacy-version").unwrap();
        fs::write(current.join("diff.json"), "current-version").unwrap();

        let report = migrate_project_dirs(root.path()).unwrap();

        assert_eq!(report.steps[0].action, MigrationAction::Merged);
        assert_eq!(
            fs::read_to_string(current.join("sub").join("old.md")).unwrap(),
            "old"
        );
        assert_eq!(
            fs::read_to_string(current.join("diff.json")).unwrap(),
            "current-version"
        );
        assert_eq!(
            fs::read_to_string(
                root.path()
                    .join(LEGACY_CONFLICTS_DIR)
                    .join(LEGACY_META_DIR)
                    .join("diff.json")
            )
            .unwrap(),
            "legacy-version"
        );
        assert!(!legacy.join("same.json").exists());
        assert_eq!(fs::read_to_string(current.join("same.json")).unwrap(), "{}");
        assert!(!root.has(LEGACY_META_DIR));
    }

    #[test]
    fn merge_keeps_target_only_files_and_is_idempotent() {
        let root = TempRoot::new("g4-idem");
        root.seed(META_DIR, "current");
        root.seed(LEGACY_META_DIR, "legacy");
        let current = root.path().join(META_DIR);
        fs::write(current.join("new-only.md"), "new").unwrap();

        migrate_project_dirs(root.path()).unwrap();
        let second = migrate_project_dirs(root.path()).unwrap();

        assert_eq!(
            fs::read_to_string(current.join("new-only.md")).unwrap(),
            "new"
        );
        assert!(second.is_noop());
        assert_eq!(root.marker(META_DIR), "current");
    }

    #[test]
    fn rollback_merges_restores_moved_in_and_backed_up_files() {
        let root = TempRoot::new("g4-rollback");
        root.seed(META_DIR, "current");
        root.seed(LEGACY_META_DIR, "legacy");
        let legacy = root.path().join(LEGACY_META_DIR);
        let current = root.path().join(META_DIR);
        fs::create_dir_all(legacy.join("sub")).unwrap();
        fs::write(legacy.join("sub").join("old.md"), "old").unwrap();
        fs::write(legacy.join("diff.json"), "legacy-version").unwrap();
        fs::write(current.join("diff.json"), "current-version").unwrap();

        let mut record = MergeRecord::default();
        merge_legacy_into_target(root.path(), LEGACY_META_DIR, META_DIR, &mut record).unwrap();
        assert!(!legacy.join("sub").join("old.md").exists());

        let (rolled_back, failed) = rollback_merges(root.path(), &[record]);
        assert_eq!(rolled_back, 3);
        assert!(failed.is_empty());
        assert_eq!(
            fs::read_to_string(legacy.join("sub").join("old.md")).unwrap(),
            "old"
        );
        assert_eq!(
            fs::read_to_string(legacy.join("diff.json")).unwrap(),
            "legacy-version"
        );
        assert_eq!(root.marker(LEGACY_META_DIR), "legacy");
        assert!(!current.join("sub").join("old.md").exists());
        assert_eq!(
            fs::read_to_string(current.join("diff.json")).unwrap(),
            "current-version"
        );
    }

    #[test]
    fn capabilities_default_excludes_unused_window_creation_permissions() {
        let cap_path = Path::new(env!("CARGO_MANIFEST_DIR")).join("capabilities/default.json");
        let raw = fs::read_to_string(&cap_path).expect("read capabilities/default.json");
        let parsed: serde_json::Value =
            serde_json::from_str(&raw).expect("parse capabilities/default.json");
        let permissions = parsed
            .get("permissions")
            .and_then(|v| v.as_array())
            .expect("permissions array");
        for forbidden in [
            "core:window:allow-create",
            "core:webview:allow-create-webview-window",
        ] {
            assert!(!permissions.iter().any(|p| p.as_str() == Some(forbidden)));
        }
    }

    #[test]
    fn capabilities_default_forbids_legacy_http_plugin_ipc_bypass() {
        let cap_path = Path::new(env!("CARGO_MANIFEST_DIR")).join("capabilities/default.json");
        let raw = fs::read_to_string(&cap_path).expect("read capabilities/default.json");
        let parsed: serde_json::Value =
            serde_json::from_str(&raw).expect("parse capabilities/default.json");
        let permissions = parsed
            .get("permissions")
            .and_then(|v| v.as_array())
            .expect("permissions array");
        let has_http_plugin_perm = permissions.iter().any(|p| {
            p.as_str().is_some_and(|s| s.starts_with("http:"))
                || p.get("identifier")
                    .and_then(|id| id.as_str())
                    .is_some_and(|s| s.starts_with("http:"))
        });
        assert!(!has_http_plugin_perm);

        let lib_rs_path = Path::new(env!("CARGO_MANIFEST_DIR")).join("src/lib.rs");
        let lib_rs = fs::read_to_string(&lib_rs_path).expect("read src/lib.rs");
        assert!(!lib_rs.contains("tauri_plugin_http::init"));
    }

    #[test]
    fn tauri_conf_asset_protocol_scope_excludes_wildcard_all() {
        let conf_path = Path::new(env!("CARGO_MANIFEST_DIR")).join("tauri.conf.json");
        let raw = fs::read_to_string(&conf_path).expect("read tauri.conf.json");
        let parsed: serde_json::Value = serde_json::from_str(&raw).expect("parse tauri.conf.json");
        let asset_protocol = parsed
            .pointer("/app/security/assetProtocol")
            .expect("app.security.assetProtocol");
        assert_eq!(
            asset_protocol.get("enable").and_then(|v| v.as_bool()),
            Some(true)
        );
        let scope = asset_protocol
            .get("scope")
            .and_then(|v| v.as_array())
            .expect("assetProtocol.scope array");
        assert!(!scope.iter().any(|entry| entry.as_str() == Some("**")));
        assert!(scope.is_empty());
        let csp = parsed
            .pointer("/app/security/csp")
            .and_then(|v| v.as_str())
            .expect("app.security.csp");
        assert!(!csp.contains("worker-src 'self' blob: data:") && !csp.contains(" data:;"));
    }

    #[test]
    fn create_project_impl_rejects_traversal_reserved_names_and_bad_parent_paths() {
        let _serial = crate::agent_gate::gate_test_serial();
        let parent = TempRoot::new("r2-s13-proj");
        let parent_str = parent.path().to_string_lossy().to_string();

        for bad_name in [
            "",
            "   ",
            " lead",
            "trail ",
            ".",
            "..",
            "../escape",
            "a/b",
            r"a\b",
            "CON",
            "nul.md",
            "COM1",
            "bad.",
            "a:b",
            "a\0b",
        ] {
            assert!(create_project_impl(bad_name.to_string(), parent_str.clone()).is_err());
        }

        for bad_parent in [
            "".to_string(),
            "   ".to_string(),
            format!("{parent_str}\0tail"),
            format!("{parent_str}/../escape"),
        ] {
            assert!(create_project_impl("valid-book".to_string(), bad_parent).is_err());
        }

        let blocker_file = parent.path().join("not-a-dir");
        fs::write(&blocker_file, "x").unwrap();
        let under_file = blocker_file.join("nested").join("sub");
        assert!(create_project_impl(
            "valid-book".to_string(),
            under_file.to_string_lossy().into()
        )
        .is_err());

        let outside = TempRoot::new("r2-s13-outside");
        let link_ancestor = parent.path().join("linked-ancestor");
        if try_create_dir_link(&link_ancestor, outside.path()) {
            let nested_under_link = link_ancestor.join("uncreated").join("deep");
            assert!(create_project_impl(
                "valid-book".to_string(),
                nested_under_link.to_string_lossy().into(),
            )
            .is_err());
            assert!(!outside.path().join("uncreated").exists());
            remove_dir_link(&link_ancestor);
        }
    }

    #[test]
    fn create_project_impl_rejects_higher_ancestor_symlink_through_existing_subdir() {
        let _serial = crate::agent_gate::gate_test_serial();
        let parent = TempRoot::new("r3-proj-high-link");
        let outside = TempRoot::new("r3-proj-high-outside");
        let existing_sub = outside.path().join("existing-real-dir");
        fs::create_dir_all(&existing_sub).unwrap();

        let link_ancestor = parent.path().join("linked-high-ancestor");
        if try_create_dir_link(&link_ancestor, outside.path()) {
            let nested_under_existing = link_ancestor
                .join("existing-real-dir")
                .join("uncreated")
                .join("deep");
            let err = create_project_impl(
                "escape-book".to_string(),
                nested_under_existing.to_string_lossy().into(),
            )
            .expect_err("higher ancestor symlink must fail");
            assert!(err.contains("符号链接或重解析点"), "{err}");
            assert!(!existing_sub.join("uncreated").exists());
            remove_dir_link(&link_ancestor);
        }
    }

    #[test]
    fn create_project_impl_bootstraps_schema_valid_novel_status_json() {
        let _serial = crate::agent_gate::gate_test_serial();
        let parent = TempRoot::new("proj-status-bootstrap");
        let target = parent.path().join("fresh-novel");

        let project =
            create_project_impl("fresh-novel".to_string(), target.to_string_lossy().into())
                .expect("create_project_impl should succeed");

        let status_path = PathBuf::from(&project.path)
            .join(".novel")
            .join("status.json");
        assert!(status_path.is_file());
        let raw = fs::read_to_string(&status_path).expect("read status.json");
        let parsed: serde_json::Value = serde_json::from_str(&raw).expect("valid JSON");

        assert_eq!(parsed["schema_version"], "1");
        assert_eq!(parsed["source"], "deep_chapter_generation");
        assert_eq!(parsed["status"], "completed");
        assert!(parsed["active_step_index"].is_null());
        assert_eq!(parsed["current_task"]["task_id"], "tsk-project-bootstrap");
        assert_eq!(parsed["current_task"]["status"], "completed");
        assert_eq!(parsed["draft"]["draft_status"], "pending");
        assert_eq!(parsed["canon_migration"], "dual");
        assert!(parsed.get("project_path").is_none());
    }

    #[cfg(windows)]
    #[test]
    fn project_open_and_reveal_guards_reject_windows_junction() {
        struct Cleanup {
            junction: PathBuf,
        }
        impl Drop for Cleanup {
            fn drop(&mut self) {
                let _ = std::fs::remove_dir(&self.junction);
            }
        }

        let root = TempRoot::new("proj-junction-guard");
        let outside = root.path().join("outside");
        let linked_proj = root.path().join("linked_proj");
        let safe_proj = root.path().join("safe_proj");
        let reveal_junction = safe_proj.join("linked_sub");
        fs::create_dir_all(&outside).unwrap();
        fs::create_dir_all(&safe_proj).unwrap();
        fs::write(outside.join("schema.md"), "# outside").unwrap();
        fs::write(outside.join("note.md"), "secret").unwrap();

        let _c1 = Cleanup {
            junction: linked_proj.clone(),
        };
        let _c2 = Cleanup {
            junction: reveal_junction.clone(),
        };

        assert!(try_create_dir_link(&linked_proj, &outside));
        assert!(try_create_dir_link(&reveal_junction, &outside));
        assert!(assert_project_open_path_safe(&linked_proj).is_err());
        assert!(assert_file_reveal_path_safe(&reveal_junction.join("note.md")).is_err());
        assert!(assert_project_open_path_safe(&safe_proj).is_ok());
    }

    #[test]
    fn create_and_open_reject_fs_scope_credential_root_before_mutations() {
        let _serial = crate::agent_gate::gate_test_serial();
        let parent = TempRoot::new("proj-fs-scope-cred");

        let cred_parent = parent.path().join(".ssh");
        let create_err =
            create_project_impl("book".to_string(), cred_parent.to_string_lossy().into())
                .expect_err("credential dir parent must be rejected before mkdir");
        assert!(create_err.contains("FS_SCOPE_DENIED"), "{create_err}");
        assert!(!cred_parent.exists());

        let existing_cred_proj = parent.path().join("wrapped").join(".ssh");
        fs::create_dir_all(&existing_cred_proj).unwrap();
        fs::write(existing_cred_proj.join("schema.md"), "# trap").unwrap();
        let open_err = prepare_project_open(&existing_cred_proj.to_string_lossy())
            .expect_err("prepare_project_open must reject credential project root");
        assert!(open_err.contains("FS_SCOPE_DENIED"), "{open_err}");
        assert!(!existing_cred_proj.join(KNOWLEDGE_DIR).exists());
    }

    #[test]
    fn open_project_folder_and_open_file_location_enforce_fs_scope_and_fail_closed_bind() {
        let _serial = crate::agent_gate::gate_test_serial();
        let root = TempRoot::new("std002-009-guards");

        let unregistered_md_dir = root.path().join("unregistered_notes");
        fs::create_dir_all(&unregistered_md_dir).unwrap();
        let unregistered_file = unregistered_md_dir.join("note.md");
        fs::write(&unregistered_file, "# standalone markdown").unwrap();
        let unregistered_missing = unregistered_md_dir.join("missing.md");

        let denied_dir = root.path().join("app_data_denied");
        fs::create_dir_all(&denied_dir).unwrap();
        fs::write(denied_dir.join("schema.md"), "# denied").unwrap();
        fs::create_dir_all(denied_dir.join(KNOWLEDGE_DIR)).unwrap();

        let registered_proj = root.path().join("registered_book");
        fs::create_dir_all(&registered_proj).unwrap();
        fs::write(registered_proj.join("schema.md"), "# ok").unwrap();
        fs::create_dir_all(registered_proj.join(KNOWLEDGE_DIR)).unwrap();
        let registered_file = registered_proj.join(KNOWLEDGE_DIR).join("ch1.md");
        fs::write(&registered_file, "chapter 1").unwrap();

        crate::fs_scope::with_test_scope_override(true, None, || {
            let err_folder =
                validate_open_project_folder_target(&unregistered_md_dir.to_string_lossy())
                    .expect_err("unregistered folder with .md must be denied");
            assert!(err_folder.contains("FS_SCOPE_DENIED"), "{err_folder}");
            assert!(!unregistered_md_dir.join("schema.md").exists());
            assert!(!unregistered_md_dir.join(KNOWLEDGE_DIR).exists());

            let err_existing =
                validate_open_file_location_target(&unregistered_file.to_string_lossy())
                    .expect_err("unregistered existing file must be denied");
            assert!(err_existing.contains("FS_SCOPE_DENIED"), "{err_existing}");
            let err_missing =
                validate_open_file_location_target(&unregistered_missing.to_string_lossy())
                    .expect_err("unregistered missing file must be denied before exists()");
            assert!(err_missing.contains("FS_SCOPE_DENIED"), "{err_missing}");
        });

        let override_dirs = crate::fs_scope::AppDirs {
            app_data_dir: Some(denied_dir.clone()),
            ..Default::default()
        };
        crate::fs_scope::with_test_scope_override(true, Some(override_dirs), || {
            let err_denied_folder =
                validate_open_project_folder_target(&denied_dir.to_string_lossy())
                    .expect_err("app_data_dir deny root must be denied");
            assert!(
                err_denied_folder.contains("FS_SCOPE_DENIED"),
                "{err_denied_folder}"
            );

            prepare_project_open(&registered_proj.to_string_lossy())
                .expect("valid project root should register and open");
            let prev_gate_root = crate::agent_gate::active_gate_project_root();

            let bind_err = bind_gate_project_root(&denied_dir)
                .expect_err("bind_gate_project_root must fail closed on denied root");
            assert!(bind_err.contains("FS_SCOPE_DENIED"), "{bind_err}");
            assert_eq!(
                crate::agent_gate::active_gate_project_root(),
                prev_gate_root
            );

            let missing_root = root.path().join("does_not_exist");
            assert!(bind_gate_project_root(&missing_root).is_err());
            assert_eq!(
                crate::agent_gate::active_gate_project_root(),
                prev_gate_root
            );

            let ok_folder = validate_open_project_folder_target(&registered_proj.to_string_lossy())
                .expect("registered project root should pass open_project_folder guard");
            assert_eq!(ok_folder, fs::canonicalize(&registered_proj).unwrap());

            let ok_file = validate_open_file_location_target(&registered_file.to_string_lossy())
                .expect("registered project file should pass open_file_location guard");
            assert_eq!(ok_file, fs::canonicalize(&registered_file).unwrap());
        });
    }

    #[test]
    fn aud_s03_validate_and_migrate_reject_symlink_and_reparse_escapes() {
        let outside = TempRoot::new("aud-s03-outside");
        let outside_missing = outside.path().join("never-create-here");

        let proj_schema = TempRoot::new("aud-s03-schema");
        fs::create_dir_all(proj_schema.path().join(KNOWLEDGE_DIR)).unwrap();
        let schema_link = proj_schema.path().join("schema.md");
        #[cfg(unix)]
        let linked_schema = std::os::unix::fs::symlink(&outside_missing, &schema_link).is_ok();
        #[cfg(windows)]
        let linked_schema = std::os::windows::fs::symlink_file(&outside_missing, &schema_link)
            .is_ok()
            || std::process::Command::new("cmd")
                .args([
                    "/c",
                    "mklink",
                    "/J",
                    &schema_link.to_string_lossy(),
                    &outside_missing.to_string_lossy(),
                ])
                .stdout(std::process::Stdio::null())
                .stderr(std::process::Stdio::null())
                .status()
                .is_ok_and(|s| s.success());
        if linked_schema {
            let err = validate_wiki_project_root(proj_schema.path())
                .expect_err("dangling schema.md symlink/reparse must be rejected");
            assert!(err.contains("符号链接或重解析点"), "{err}");
            assert!(!outside_missing.exists());
            #[cfg(windows)]
            let _ = fs::remove_dir(&schema_link).or_else(|_| fs::remove_file(&schema_link));
        }

        let proj_mig = TempRoot::new("aud-s03-migrate");
        let legacy_sub = proj_mig.path().join(LEGACY_KNOWLEDGE_DIR).join("escape");
        fs::create_dir_all(&legacy_sub).unwrap();
        fs::write(legacy_sub.join("secret.md"), "payload").unwrap();
        let target_qm = proj_mig.path().join(KNOWLEDGE_DIR);
        fs::create_dir_all(&target_qm).unwrap();
        let target_escape = target_qm.join("escape");
        if try_create_dir_link(&target_escape, outside.path()) {
            let err = migrate_project_dirs(proj_mig.path())
                .expect_err("migration merge into symlink/junction subdir must fail");
            assert!(err.contains("符号链接或重解析点"), "{err}");
            assert!(!outside.path().join("secret.md").exists());
            remove_dir_link(&target_escape);
        }
    }

    #[test]
    fn validate_and_write_cover_qm_blocker_and_symlink_guards() {
        let tmp = TempRoot::new("proj-qm-blocker");

        // schema.md 存在但 QM 是普通文件 -> has_wiki=false -> 自动创建 QM 目录失败。
        let qm_file_proj = tmp.path().join("qm-is-file");
        fs::create_dir_all(&qm_file_proj).unwrap();
        fs::write(qm_file_proj.join("schema.md"), "# schema").unwrap();
        fs::write(qm_file_proj.join(KNOWLEDGE_DIR), "blocker").unwrap();
        let err_qm = validate_wiki_project_root(&qm_file_proj)
            .expect_err("QM occupied by file must fail create_dir_all");
        assert!(err_qm.contains("自动创建 wiki 目录失败"), "{err_qm}");

        // 符号链接标记 QM / .wiki / .novel 均在 inspect_marker 被拒绝。
        let outside = tmp.path().join("outside-target");
        fs::create_dir_all(&outside).unwrap();
        for marker in [KNOWLEDGE_DIR, LEGACY_KNOWLEDGE_DIR, ".novel"] {
            let proj = tmp
                .path()
                .join(format!("link-marker-{}", marker.trim_start_matches('.')));
            fs::create_dir_all(&proj).unwrap();
            let link = proj.join(marker);
            if try_create_dir_link(&link, &outside) {
                let err =
                    validate_wiki_project_root(&proj).expect_err("symlink marker must be rejected");
                assert!(err.contains("符号链接或重解析点"), "{err}");
                remove_dir_link(&link);
            }
        }

        // write_project_file 拒绝目标自身或父目录为符号链接/重解析点。
        let link_parent = tmp.path().join("linked-parent");
        if try_create_dir_link(&link_parent, &outside) {
            let err_parent = write_project_file(link_parent.join("note.md"), "hi")
                .expect_err("symlink parent must be rejected");
            assert!(err_parent.contains("符号链接或重解析点"), "{err_parent}");
            remove_dir_link(&link_parent);
        }

        // prepare_project_open 与 validate_open_project_folder_target 对符号链接项目根均拒绝。
        let link_root = tmp.path().join("linked-open-root");
        if try_create_dir_link(&link_root, &outside) {
            let err_open = prepare_project_open(&link_root.to_string_lossy())
                .expect_err("symlink root open must fail");
            assert!(err_open.contains("symlink or reparse point"), "{err_open}");
            let err_folder = validate_open_project_folder_target(&link_root.to_string_lossy())
                .expect_err("symlink folder target must fail");
            assert!(
                err_folder.contains("symlink or reparse point"),
                "{err_folder}"
            );
            remove_dir_link(&link_root);
        }
    }

    #[cfg(unix)]
    #[test]
    fn validate_wiki_project_root_unix_enotdir_and_readonly_schema_fail() {
        use std::os::unix::fs::PermissionsExt;

        let tmp = TempRoot::new("proj-unix-errs");
        let file = tmp.path().join("regular");
        fs::write(&file, "x").unwrap();

        let err_enotdir = validate_wiki_project_root(&file.join("child"))
            .expect_err("path under regular file must return ENOTDIR");
        assert!(err_enotdir.contains("读取项目根目录"), "{err_enotdir}");

        let ro_proj = tmp.path().join("ro-proj");
        fs::create_dir_all(ro_proj.join(KNOWLEDGE_DIR)).unwrap();
        let orig_mode = fs::metadata(&ro_proj).unwrap().permissions().mode();
        fs::set_permissions(&ro_proj, fs::Permissions::from_mode(0o555)).unwrap();
        let res = validate_wiki_project_root(&ro_proj);
        fs::set_permissions(&ro_proj, fs::Permissions::from_mode(orig_mode)).unwrap();
        if let Err(err) = res {
            assert!(err.contains("自动创建 schema.md 失败"), "{err}");
        }
    }

    #[test]
    fn wave3c_project_create_open_scope_and_bootstrap_edges() {
        let _serial = crate::tauri_test_harness::global_test_serial();
        let tmp = TempRoot::new("w3c-proj");
        crate::fs_scope::init_app_dirs(crate::fs_scope::AppDirs::default());
        crate::fs_scope::grant_dir_subtree(tmp.path()).expect("grant tmp");

        // 1. create_project_impl invalid name, empty/control/traversal path, existing dir, file parent
        assert!(
            create_project_impl("../bad".into(), tmp.path().to_string_lossy().into_owned())
                .is_err()
        );
        assert!(create_project_impl("ok".into(), "   ".into()).is_err());
        assert!(create_project_impl("ok".into(), "bad\0path".into()).is_err());
        assert!(
            create_project_impl("ok".into(), format!("{}/../x", tmp.path().display())).is_err()
        );

        let file_parent = tmp.path().join("file-parent");
        fs::write(&file_parent, "x").expect("write file parent");
        let fp_err = create_project_impl("p".into(), file_parent.to_string_lossy().into_owned())
            .expect_err("file parent must fail");
        assert!(fp_err.contains("不是目录"), "{fp_err}");

        let existing = tmp.path().join("existing");
        fs::create_dir_all(&existing).expect("mkdir existing");
        let ex_err =
            create_project_impl("existing".into(), tmp.path().to_string_lossy().into_owned())
                .expect_err("existing project dir must fail");
        assert!(ex_err.contains("目录已存在"), "{ex_err}");

        // 2. strict-scope denial on create_project_impl & open helpers
        let outside = TempRoot::new("w3c-proj-out");
        crate::fs_scope::with_test_scope_override(true, None, || {
            assert!(create_project_impl(
                "scoped".into(),
                outside.path().join(".ssh").to_string_lossy().into_owned()
            )
            .is_err());
            assert!(prepare_project_open(&outside.path().to_string_lossy()).is_err());
            assert!(
                validate_open_project_folder_target(&outside.path().to_string_lossy()).is_err()
            );
            assert!(validate_open_file_location_target(
                &outside.path().join("a.md").to_string_lossy()
            )
            .is_err());
        });

        // 3. create_project_impl happy path + bootstrap_novel_status idempotent when existing
        let created =
            create_project_impl("novel_a".into(), tmp.path().to_string_lossy().into_owned())
                .expect("create project ok");
        let created_path = PathBuf::from(&created.path);
        assert!(created_path.join("schema.md").is_file());
        assert!(created_path.join("purpose.md").is_file());
        assert!(created_path.join("QM/index.md").is_file());
        assert!(created_path.join("QM/log.md").is_file());
        assert!(created_path.join("QM/overview.md").is_file());
        assert!(created_path.join(".obsidian/app.json").is_file());
        let status_path = created_path.join(".novel/status.json");
        let before_status = fs::read_to_string(&status_path).expect("read status");
        bootstrap_novel_status(&created_path).expect("idempotent status bootstrap");
        assert_eq!(
            fs::read_to_string(&status_path).expect("read status 2"),
            before_status
        );

        // 4. validate_open_file_location_target missing file & validate_wiki_project_root errors/md-only
        let miss_file = created_path.join("missing-chapter.md");
        let miss_err = validate_open_file_location_target(&miss_file.to_string_lossy())
            .expect_err("missing file must fail");
        assert!(miss_err.contains("文件不存在"), "{miss_err}");
        assert!(validate_wiki_project_root(&miss_file).is_err());
        assert!(validate_wiki_project_root(&file_parent).is_err());

        let md_only = tmp.path().join("md-only");
        fs::create_dir_all(&md_only).expect("mkdir md_only");
        fs::write(md_only.join("draft.md"), "# hi").expect("write draft");
        validate_wiki_project_root(&md_only).expect("md-only project auto-bootstraps");
        assert!(md_only.join("schema.md").is_file());
        assert!(md_only.join(KNOWLEDGE_DIR).is_dir());

        let empty_dir = tmp.path().join("empty-dir");
        fs::create_dir_all(&empty_dir).expect("mkdir empty_dir");
        assert!(validate_wiki_project_root(&empty_dir).is_err());

        // 5. Unix ENOTDIR and symlink parent/target checks in create_project_impl
        #[cfg(unix)]
        {
            let enotdir_parent = file_parent.join("child");
            assert!(
                create_project_impl("x".into(), enotdir_parent.to_string_lossy().into_owned())
                    .is_err()
            );
            let sym_parent = tmp.path().join("sym-parent");
            if try_create_dir_link(&sym_parent, outside.path()) {
                assert!(
                    create_project_impl("y".into(), sym_parent.to_string_lossy().into_owned())
                        .is_err()
                );
                remove_dir_link(&sym_parent);
            }
            let sym_target = tmp.path().join("sym-proj");
            if try_create_dir_link(&sym_target, outside.path()) {
                assert!(create_project_impl(
                    "sym-proj".into(),
                    tmp.path().to_string_lossy().into_owned()
                )
                .is_err());
                remove_dir_link(&sym_target);
            }
        }
    }

    #[test]
    fn p1_1_open_project_blocks_unapproved_plain_md_dir_and_allows_marked_or_authorized_dirs() {
        let _serial = global_test_serial();
        let tmp = TempProjectDir::new("p1-1-open-guard");
        crate::fs_scope::init_app_dirs(crate::fs_scope::AppDirs::default());

        // 1) 未授权的普通目录即使含 README.md 也必须被拒绝，且绝不创建 schema.md / QM/ 或扩权 fs_scope。
        let plain_desktop_like = tmp.path().join("plain-desktop");
        fs::create_dir_all(&plain_desktop_like).expect("mkdir plain-desktop");
        fs::write(plain_desktop_like.join("README.md"), "# readme").expect("write readme");

        let err = prepare_project_open(&plain_desktop_like.to_string_lossy())
            .expect_err("unapproved plain md dir must be rejected");
        assert!(err.contains("FS_SCOPE_DENIED"), "unexpected err: {err}");
        assert!(
            !plain_desktop_like.join("schema.md").exists(),
            "must not silently create schema.md"
        );
        assert!(
            !plain_desktop_like.join(KNOWLEDGE_DIR).exists(),
            "must not silently create QM/"
        );
        assert!(
            !crate::fs_scope::is_directory_explicitly_authorized(&plain_desktop_like),
            "rejected dir must not be registered in fs_scope"
        );

        // 2) 具备规范项目标识（schema.md / QM/ / .novel/）的既有项目允许直接打开（兼容最近列表与自动重开）。
        for (folder, setup) in [
            ("marked-schema", "schema"),
            ("marked-qm", "qm"),
            ("marked-novel", "novel"),
        ] {
            let dir = tmp.path().join(folder);
            fs::create_dir_all(&dir).expect("mkdir marked");
            match setup {
                "schema" => fs::write(dir.join("schema.md"), "# schema").expect("write schema"),
                "qm" => fs::create_dir_all(dir.join(KNOWLEDGE_DIR)).expect("mkdir QM"),
                "novel" => fs::create_dir_all(dir.join(".novel")).expect("mkdir .novel"),
                _ => unreachable!(),
            }
            let proj = prepare_project_open(&dir.to_string_lossy())
                .unwrap_or_else(|e| panic!("marked project {folder} should open directly: {e}"));
            assert_eq!(proj.name, folder);
            assert!(crate::fs_scope::is_directory_explicitly_authorized(&dir));
        }

        // 3) 经原生目录选择器（grant_dir_subtree）显式授权后的普通 .md 目录允许初始化并打开。
        crate::fs_scope::grant_dir_subtree(&plain_desktop_like).expect("grant subtree");
        let opened = prepare_project_open(&plain_desktop_like.to_string_lossy())
            .expect("explicitly granted md-only dir should open");
        assert_eq!(opened.name, "plain-desktop");
        assert!(plain_desktop_like.join("schema.md").is_file());
        assert!(plain_desktop_like.join(KNOWLEDGE_DIR).is_dir());

        // 4) 位于全局 TrustedWorkspacesStore 内的普通 .md 目录允许初始化并打开。
        let trusted_parent = tmp.path().join("trusted-root");
        let trusted_md = trusted_parent.join("book-md");
        fs::create_dir_all(&trusted_md).expect("mkdir trusted_md");
        fs::write(trusted_md.join("ch1.md"), "# ch1").expect("write ch1");

        let store = std::sync::Arc::new(
            crate::mcp_server::trusted_workspaces::TrustedWorkspacesStore::in_memory(),
        );
        store
            .add_root(&trusted_parent.to_string_lossy())
            .expect("trust parent");
        let prev = crate::fs_scope::swap_global_trusted_store_for_test(Some(store));
        let trusted_res = prepare_project_open(&trusted_md.to_string_lossy());
        crate::fs_scope::swap_global_trusted_store_for_test(prev);
        let trusted_proj = trusted_res.expect("trusted workspace md-only dir should open");
        assert_eq!(trusted_proj.name, "book-md");
        assert!(trusted_md.join("schema.md").is_file());

        // 5) 显式授权但不含任何普通 .md 文件的目录（仅含子目录、非 .md 文件或符号链接 .md）必须返回明确错误
        let empty_granted = tmp.path().join("empty-granted");
        fs::create_dir_all(empty_granted.join("nested-dir")).expect("mkdir nested");
        fs::write(empty_granted.join("notes.txt"), "plain text").expect("write txt");
        #[cfg(unix)]
        {
            let _ = std::os::unix::fs::symlink(
                plain_desktop_like.join("README.md"),
                empty_granted.join("linked.md"),
            );
        }
        crate::fs_scope::grant_dir_subtree(&empty_granted).expect("grant empty_granted");
        let empty_err = validate_wiki_project_root(&empty_granted)
            .expect_err("authorized dir without regular .md file must be rejected");
        assert!(
            empty_err.contains("不是有效的项目文件夹"),
            "unexpected empty_granted err: {empty_err}"
        );
    }
}
