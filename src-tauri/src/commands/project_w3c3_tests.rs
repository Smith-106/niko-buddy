// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use super::*;
use crate::tauri_test_harness::{build_mock_app, global_test_serial};

struct TempDirGuard {
    path: PathBuf,
    links: Vec<PathBuf>,
}

impl TempDirGuard {
    fn new(tag: &str) -> Self {
        let path = std::env::temp_dir().join(format!(
            "nb-proj-w3c3-{tag}-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4().simple()
        ));
        fs::create_dir_all(&path).expect("create temp dir");
        Self {
            path,
            links: Vec::new(),
        }
    }

    #[cfg(unix)]
    fn register_link(&mut self, link: PathBuf) {
        self.links.push(link);
    }
}

impl Drop for TempDirGuard {
    fn drop(&mut self) {
        for link in self.links.drain(..).rev() {
            let _ = fs::remove_file(&link);
        }
        let _ = fs::remove_dir_all(&self.path);
    }
}

#[test]
fn w3c3_strip_windows_verbatim_path_handles_drive_unc_and_plain() {
    assert_eq!(
        strip_windows_verbatim_path(Path::new(r"\\?\C:\Users\demo\book")),
        Some(PathBuf::from(r"C:\Users\demo\book"))
    );
    assert_eq!(
        strip_windows_verbatim_path(Path::new(r"\\?\UNC\server\share\book")),
        Some(PathBuf::from(r"\\server\share\book"))
    );
    assert_eq!(strip_windows_verbatim_path(Path::new("/tmp/plain")), None);
}

#[test]
fn w3c3_allow_project_asset_scope_with_covers_canonical_error_and_fallback() {
    let tmp = TempDirGuard::new("asset-scope");
    let mut allowed: Vec<(PathBuf, bool)> = Vec::new();

    // Existing dir succeeds.
    allow_project_asset_scope_with(&tmp.path, &mut |dir, recursive| {
        allowed.push((dir.to_path_buf(), recursive));
        Ok(())
    });
    assert_eq!(allowed.len(), if cfg!(windows) { 2 } else { 1 });
    assert!(allowed[0].1);

    // Existing dir with failing allow_dir logs warning without panicking.
    allow_project_asset_scope_with(&tmp.path, &mut |_, _| Err("scope denied".to_string()));

    // Missing dir hits canonicalize Err fallback to raw root (both Ok and Err).
    let missing = tmp.path.join("does-not-exist");
    let mut fallback_calls: Vec<(PathBuf, bool)> = Vec::new();
    allow_project_asset_scope_with(&missing, &mut |dir, recursive| {
        fallback_calls.push((dir.to_path_buf(), recursive));
        Ok(())
    });
    assert_eq!(fallback_calls, vec![(missing.clone(), true)]);

    allow_project_asset_scope_with(&missing, &mut |_, _| Err("fallback denied".to_string()));
}

#[test]
fn w3c3_apply_project_runtime_hooks_with_tolerates_watcher_failure() {
    let mut scoped: Vec<PathBuf> = Vec::new();
    let mut watched: Vec<String> = Vec::new();

    apply_project_runtime_hooks_with(
        "/tmp/example-project",
        &mut |root| scoped.push(root.to_path_buf()),
        &mut |p| {
            watched.push(p.to_string());
            Err("inotify exhausted".to_string())
        },
    );

    assert_eq!(scoped, vec![PathBuf::from("/tmp/example-project")]);
    assert_eq!(watched, vec!["/tmp/example-project".to_string()]);
}

#[test]
fn w3c3_open_and_create_project_core_and_optional_app_wrappers() {
    let _serial = global_test_serial();
    let tmp = TempDirGuard::new("core-hooks");
    let parent_str = tmp.path.to_string_lossy().to_string();

    // 1) `create_project_core` with hook.
    let mut created_hook_paths = Vec::new();
    let mut create_hook = |p: &str| created_hook_paths.push(p.to_string());
    let proj_a = create_project_core(
        "proj-a".to_string(),
        parent_str.clone(),
        Some(&mut create_hook),
    )
    .expect("create_project_core with hook");
    assert_eq!(created_hook_paths, vec![proj_a.path.clone()]);

    // 2) `create_project_core` without hook via thin wrapper.
    let proj_b = create_project_with_optional_app::<tauri::test::MockRuntime>(
        None,
        "proj-b".to_string(),
        parent_str,
    )
    .expect("create_project_with_optional_app(None)");
    assert_eq!(proj_b.name, "proj-b");

    // 3) `open_project_core` with hook and without hook.
    let mut opened_hook_paths = Vec::new();
    let mut open_hook = |p: &str| opened_hook_paths.push(p.to_string());
    let reopened =
        open_project_core(&proj_a.path, Some(&mut open_hook)).expect("open_project_core with hook");
    assert_eq!(opened_hook_paths, vec![reopened.path.clone()]);

    let reopened_no_hook =
        open_project_core(&proj_b.path, None).expect("open_project_core without hook");
    assert_eq!(reopened_no_hook.name, "proj-b");

    // 4) Thin wrapper with real MockRuntime AppHandle (with StatusWatcherState managed & stopped).
    let (app, _win) =
        build_mock_app(|b| b.manage(crate::status_watcher::StatusWatcherState::default()));
    let opened_with_app = open_project_with_optional_app(Some(app.handle()), &proj_a.path)
        .expect("open_project_with_optional_app(Some)");
    assert_eq!(opened_with_app.name, "proj-a");
    crate::status_watcher::stop_status_watcher(app.handle());
}

#[test]
fn w3c3_project_ipc_commands_reject_when_app_locked() {
    let _serial = global_test_serial();
    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .expect("build runtime");
    let (app, _win) = build_mock_app(|b| b);

    rt.block_on(async {
        let _locked = crate::app_lock::TestLockedAppGuard::locked_async().await;
        let expected = crate::app_lock::APP_LOCK_LOCKED_ERR;

        let e1 = create_project(app.handle().clone(), "x".to_string(), "/tmp".to_string())
            .await
            .expect_err("create_project must reject while locked");
        assert!(e1.contains(expected), "{e1}");

        let e2 = open_project(app.handle().clone(), "/tmp".to_string())
            .await
            .expect_err("open_project must reject while locked");
        assert!(e2.contains(expected), "{e2}");

        let e3 = open_project_folder(app.handle().clone(), "/tmp".to_string())
            .await
            .expect_err("open_project_folder must reject while locked");
        assert!(e3.contains(expected), "{e3}");

        let e4 = open_file_location(app.handle().clone(), "/tmp/a.md".to_string())
            .await
            .expect_err("open_file_location must reject while locked");
        assert!(e4.contains(expected), "{e4}");
    });
}

#[cfg(unix)]
#[test]
fn w3c3_unix_prepare_open_migrate_failure_and_reveal_symlink_rejected() {
    let _serial = global_test_serial();
    let mut tmp = TempDirGuard::new("unix-open-migrate");
    let proj = tmp.path.join("proj");
    fs::create_dir_all(proj.join(KNOWLEDGE_DIR)).expect("mkdir QM");
    fs::write(proj.join("schema.md"), b"# schema").expect("write schema.md");

    let outside = tmp.path.join("outside");
    fs::create_dir_all(&outside).expect("mkdir outside");
    let sym_legacy = proj.join(LEGACY_META_DIR);
    std::os::unix::fs::symlink(&outside, &sym_legacy).expect("symlink legacy meta");
    tmp.register_link(sym_legacy);

    // `prepare_project_open` passes root/marker validation, then fails inside `migrate_project_dirs`.
    let err = prepare_project_open(&proj.to_string_lossy()).expect_err("symlink legacy must fail");
    assert!(
        err.contains("符号链接") || err.contains("symlink") || err.contains("重解析点"),
        "unexpected error: {err}"
    );

    // `validate_open_file_location_target` rejects symlink file targets.
    let real_file = tmp.path.join("real.md");
    fs::write(&real_file, b"hi").expect("write real.md");
    let link_file = proj.join("sym.md");
    std::os::unix::fs::symlink(&real_file, &link_file).expect("symlink file");
    tmp.register_link(link_file.clone());
    let reveal_err = validate_open_file_location_target(&link_file.to_string_lossy())
        .expect_err("symlink reveal must fail");
    assert!(
        reveal_err.contains("符号链接")
            || reveal_err.contains("symlink")
            || reveal_err.contains("重解析点")
            || reveal_err.contains("FS_SCOPE_DENIED"),
        "unexpected error: {reveal_err}"
    );
}
