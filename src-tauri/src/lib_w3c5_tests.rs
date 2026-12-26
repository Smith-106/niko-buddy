// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use super::*;
use crate::tauri_test_harness::{build_mock_app, global_test_serial};

#[test]
fn w3c5_windowless_reopen_and_repeated_dyn_focus_callback() {
    let _serial = global_test_serial();
    let windowless = tauri::test::mock_builder()
        .build(tauri::test::mock_context(tauri::test::noop_assets()))
        .expect("build windowless mock app");
    handle_reopen_visibility(windowless.handle(), true);
    handle_reopen_visibility(windowless.handle(), false);

    let (app, _win) = build_mock_app(|b| b);
    let mut focus_count = 0usize;
    let mut on_focus = |_w: &tauri::WebviewWindow<tauri::test::MockRuntime>| {
        focus_count += 1;
    };
    focus_existing_main_window(app.handle(), &mut on_focus);
    handle_run_event_inner(app.handle(), tauri::RunEvent::Ready, &mut on_focus);
    assert_eq!(focus_count, 2);
}

#[test]
fn w3c9_register_runtime_plugins_and_windowless_ready_event() {
    let _serial = global_test_serial();
    let mut context = tauri::test::mock_context(tauri::test::noop_assets());
    // tauri-plugin-updater requires an object with `pubkey` in `plugins.updater`.
    context.config_mut().plugins.0.insert(
        "updater".to_string(),
        serde_json::json!({
            "pubkey": "",
            "endpoints": []
        }),
    );
    let windowless_app = register_runtime_plugins(tauri::test::mock_builder())
        .build(context)
        .expect("build windowless mock app with runtime plugins");

    let mut focus_count = 0usize;
    let mut on_focus = |_w: &tauri::WebviewWindow<tauri::test::MockRuntime>| {
        focus_count += 1;
    };
    handle_run_event_inner(
        windowless_app.handle(),
        tauri::RunEvent::Ready,
        &mut on_focus,
    );
    assert_eq!(focus_count, 0);
}

#[cfg(feature = "test-vault-stub")]
#[test]
fn w3c8_test_vault_stub_app_lifecycle_helpers() {
    use tauri::Manager;

    struct TrustedStoreRestore(
        Option<std::sync::Arc<mcp_server::trusted_workspaces::TrustedWorkspacesStore>>,
    );
    impl Drop for TrustedStoreRestore {
        fn drop(&mut self) {
            crate::fs_scope::swap_global_trusted_store_for_test(self.0.take());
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

    let _serial = global_test_serial();
    let prev_store = crate::fs_scope::swap_global_trusted_store_for_test(None);
    let _restore_store = TrustedStoreRestore(prev_store);
    let proxy_keys = [
        "HTTP_PROXY",
        "HTTPS_PROXY",
        "NO_PROXY",
        "http_proxy",
        "https_proxy",
        "no_proxy",
    ];
    let _restore_env = EnvRestore(
        proxy_keys
            .into_iter()
            .map(|k| (k, std::env::var_os(k)))
            .collect(),
    );

    let mut app = register_app_commands_for_test(tauri::test::mock_builder())
        .build(tauri::test::mock_context(tauri::test::noop_assets()))
        .expect("build mock app with register_app_commands_for_test");
    let _main = tauri::WebviewWindowBuilder::new(&app, "main", Default::default())
        .build()
        .expect("build mock main window");
    setup_app_for_test(&mut app).expect("setup_app_for_test should succeed");
    assert!(app.try_state::<CanonCommandState>().is_some());
    assert!(app.try_state::<mcp_server::McpServerHandle>().is_some());
    cleanup_on_exit_for_test(app.handle());
}

#[test]
fn w3c11_setup_products_and_resolve_path_result_cover_custom_mcp_startup() {
    use tauri::Manager;

    struct TrustedStoreRestore(
        Option<std::sync::Arc<mcp_server::trusted_workspaces::TrustedWorkspacesStore>>,
    );
    impl Drop for TrustedStoreRestore {
        fn drop(&mut self) {
            crate::fs_scope::swap_global_trusted_store_for_test(self.0.take());
        }
    }

    let _serial = global_test_serial();
    let prev_store = crate::fs_scope::swap_global_trusted_store_for_test(None);
    let _restore_store = TrustedStoreRestore(prev_store);

    assert_eq!(
        resolve_path_result(Ok(std::path::PathBuf::from("ok-path"))).unwrap(),
        std::path::PathBuf::from("ok-path")
    );
    let err = resolve_path_result(Err(tauri::Error::AssetNotFound("missing".into())))
        .expect_err("Err path result must propagate string");
    assert!(err.contains("missing"), "got: {err}");

    let err_paths = ResolvedAppPaths {
        app_data_dir: Err("no-data-dir".into()),
        app_config_dir: Err("no-config-dir".into()),
        app_local_data_dir: Err("no-local-dir".into()),
        resource_dir: None,
    };
    let custom_cfg = mcp_server::McpStartupConfig {
        port_override: Some((46871, mcp_server::startup_config::McpPortSource::Cli)),
        autostart: false,
        autostart_explicit: false,
        autostart_scope: mcp_server::session::SessionScope::Read,
        warnings: vec!["w3c11 startup warning".to_string()],
    };
    let prepared = prepare_app_setup_products(&err_paths, &custom_cfg);
    assert!(prepared.trusted_workspaces.is_fail_closed());

    let (mut app, _win) = build_mock_app(|b| b);
    setup_app_inner_with_mcp_config(&mut app, &mut |_| {}, &mut |_| {}, custom_cfg)
        .expect("setup_app_inner_with_mcp_config with custom config");
    assert!(app.try_state::<mcp_server::McpServerHandle>().is_some());
    cleanup_on_exit(app.handle());
}
