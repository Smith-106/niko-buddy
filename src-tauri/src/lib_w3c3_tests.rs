// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use super::*;
use crate::tauri_test_harness::{build_mock_app, global_test_serial};

struct TempDirGuard(std::path::PathBuf);

impl TempDirGuard {
    fn new(tag: &str) -> Self {
        let path = std::env::temp_dir().join(format!(
            "nb-lib-w3c3-{tag}-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(&path).expect("create temp dir");
        Self(path)
    }
}

impl Drop for TempDirGuard {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

struct EnvRestore(Vec<(&'static str, Option<std::ffi::OsString>)>);

impl Drop for EnvRestore {
    fn drop(&mut self) {
        for (k, v) in &self.0 {
            match v {
                Some(val) => std::env::set_var(k, val),
                None => std::env::remove_var(k),
            }
        }
    }
}

#[test]
fn w3c3_init_proxy_from_app_data_dir_handles_missing_corrupt_and_ok_store() {
    let _serial = global_test_serial();
    let keys = [
        "HTTP_PROXY",
        "HTTPS_PROXY",
        "NO_PROXY",
        "http_proxy",
        "https_proxy",
        "no_proxy",
    ];
    let _restore = EnvRestore(keys.into_iter().map(|k| (k, std::env::var_os(k))).collect());

    // Err branch logs warning without panicking.
    init_proxy_from_app_data_dir(Err("app_data_dir unavailable"));

    // Corrupt store JSON hits error branch without panicking.
    let tmp = TempDirGuard::new("proxy");
    std::fs::write(tmp.0.join("app-state.json"), b"{corrupt-json").expect("write corrupt");
    init_proxy_from_app_data_dir(Ok(&tmp.0));

    // Empty dir (no store file) hits Ok(summary) info branch.
    let empty = TempDirGuard::new("proxy-empty");
    init_proxy_from_app_data_dir(Ok(&empty.0));
}

#[test]
fn w3c3_build_fs_scope_app_dirs_handles_all_ok_and_all_err() {
    let tmp = TempDirGuard::new("app-dirs");
    let ok_paths = ResolvedAppPaths {
        app_data_dir: Ok(tmp.0.join("data")),
        app_config_dir: Ok(tmp.0.join("config")),
        app_local_data_dir: Ok(tmp.0.join("local")),
        resource_dir: Some(tmp.0.join("res")),
    };
    let ok_dirs = build_fs_scope_app_dirs(&ok_paths);
    assert_eq!(ok_dirs.app_data_dir, Some(tmp.0.join("data")));
    assert_eq!(ok_dirs.app_config_dir, Some(tmp.0.join("config")));
    assert_eq!(ok_dirs.app_local_data_dir, Some(tmp.0.join("local")));
    assert_eq!(ok_dirs.resource_dir, Some(tmp.0.join("res")));
    assert_eq!(
        ok_dirs.user_assets_root,
        Some(tmp.0.join("data").join(".niko-buddy").join("user-assets"))
    );

    let err_paths = ResolvedAppPaths {
        app_data_dir: Err("no data".to_string()),
        app_config_dir: Err("no config".to_string()),
        app_local_data_dir: Err("no local".to_string()),
        resource_dir: None,
    };
    let err_dirs = build_fs_scope_app_dirs(&err_paths);
    assert!(err_dirs.app_data_dir.is_none());
    assert!(err_dirs.app_config_dir.is_none());
    assert!(err_dirs.app_local_data_dir.is_none());
    assert!(err_dirs.resource_dir.is_none());
    assert!(err_dirs.user_assets_root.is_none());
}

#[test]
fn w3c3_init_trusted_workspaces_store_covers_ok_corrupt_and_missing_dir() {
    // Missing app_data_dir locks store fail-closed.
    let fail_closed = init_trusted_workspaces_store(Err("app_data_dir missing"));
    assert!(fail_closed.is_fail_closed());

    // Corrupt trusted-workspaces.json falls back to write-disabled in-memory store.
    let tmp_bad = TempDirGuard::new("tw-bad");
    std::fs::write(tmp_bad.0.join("trusted-workspaces.json"), b"{bad-json")
        .expect("write bad json");
    let fallback = init_trusted_workspaces_store(Ok(&tmp_bad.0));
    assert!(!fallback.is_fail_closed());
    assert!(fallback.get_roots().is_empty());

    // Directory at trusted-workspaces.json also triggers fallback cleanly.
    let tmp_dir = TempDirGuard::new("tw-dir");
    std::fs::create_dir_all(tmp_dir.0.join("trusted-workspaces.json")).expect("mkdir blocker");
    let fallback_dir = init_trusted_workspaces_store(Ok(&tmp_dir.0));
    assert!(!fallback_dir.is_fail_closed());
    assert!(fallback_dir.get_roots().is_empty());

    // Clean directory initializes writable persistent store.
    let tmp_ok = TempDirGuard::new("tw-ok");
    let ok_store = init_trusted_workspaces_store(Ok(&tmp_ok.0));
    assert!(!ok_store.is_fail_closed());
    assert!(!ok_store.is_write_disabled());
    assert!(ok_store.get_roots().is_empty());
}

#[test]
fn w3c3_dispatch_run_event_and_non_lifecycle_event_handling() {
    let mut ready = 0usize;
    let mut reopen = Vec::new();
    let mut exit = 0usize;

    dispatch_run_event(
        &tauri::RunEvent::Ready,
        &mut || ready += 1,
        &mut |has_vis| reopen.push(has_vis),
        &mut || exit += 1,
    );
    assert_eq!((ready, reopen.len(), exit), (1, 0, 0));

    dispatch_run_event(
        &tauri::RunEvent::MainEventsCleared,
        &mut || ready += 1,
        &mut |has_vis| reopen.push(has_vis),
        &mut || exit += 1,
    );
    assert_eq!((ready, reopen.len(), exit), (1, 0, 0));

    dispatch_run_event(
        &tauri::RunEvent::Exit,
        &mut || ready += 1,
        &mut |has_vis| reopen.push(has_vis),
        &mut || exit += 1,
    );
    assert_eq!((ready, reopen.len(), exit), (1, 0, 1));

    let (app, _win) = build_mock_app(|b| b);
    let mut focused = false;
    handle_run_event_inner(
        app.handle(),
        tauri::RunEvent::MainEventsCleared,
        &mut |_| {
            focused = true;
        },
    );
    assert!(!focused, "MainEventsCleared must not trigger focus hook");
}

#[test]
fn w3c4_extracted_startup_and_reopen_helpers() {
    let _serial = global_test_serial();
    let ok_path = std::path::PathBuf::from("sample-dir");
    assert_eq!(resolve_path_result(Ok(ok_path.clone())).unwrap(), ok_path);
    let err_msg =
        resolve_path_result(Err(tauri::Error::Io(std::io::Error::other("disk down")))).unwrap_err();
    assert!(err_msg.contains("disk down"), "{err_msg}");

    apply_resource_dir_hint(None);
    let tmp = TempDirGuard::new("res-hint");
    apply_resource_dir_hint(Some(&tmp.0));

    let _log_builder = core_log_plugin_builder();
    let flags = core_window_state_flags();
    assert!(!flags.contains(tauri_plugin_window_state::StateFlags::DECORATIONS));

    assert_startup_hard_rules_result(Ok(()));

    let (app, _win) = build_mock_app(|b| b);
    handle_reopen_visibility(app.handle(), true);
    handle_reopen_visibility(app.handle(), false);

    let msg = build_startup_error_message(&tauri::Error::Io(std::io::Error::other("boom")));
    assert!(msg.contains("boom"), "{msg}");
}

#[test]
#[should_panic(expected = "[write_authority] hard rule violation at startup")]
fn w3c4_assert_startup_hard_rules_result_panics_on_err() {
    assert_startup_hard_rules_result(Err("rule broken".to_string()));
}
