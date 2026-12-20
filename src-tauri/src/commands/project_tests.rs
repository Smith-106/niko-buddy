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

    let opened = open_project_with_optional_app(None, &proj_root.to_string_lossy())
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
    let err_empty = validate_wiki_project_root(&empty_dir).expect_err("empty dir must fail");
    assert!(err_empty.contains("不是有效的项目文件夹"));

    let md_only = tmp.path().join("md-only");
    fs::create_dir_all(&md_only).expect("mkdir md_only");
    fs::write(md_only.join("draft.md"), "# draft").expect("write md");
    validate_wiki_project_root(&md_only).expect("md-only dir should auto-bootstrap");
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
