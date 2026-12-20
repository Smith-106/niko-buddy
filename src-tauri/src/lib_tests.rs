// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use super::*;
use crate::tauri_test_harness::{build_mock_app, global_test_serial};

#[test]
fn aud_o03_parse_log_level_filter_handles_bare_and_directive_strings() {
    assert_eq!(parse_log_level_filter("off"), Some(log::LevelFilter::Off));
    assert_eq!(
        parse_log_level_filter("error"),
        Some(log::LevelFilter::Error)
    );
    assert_eq!(parse_log_level_filter("WARN"), Some(log::LevelFilter::Warn));
    assert_eq!(
        parse_log_level_filter("warning"),
        Some(log::LevelFilter::Warn)
    );
    assert_eq!(parse_log_level_filter("info"), Some(log::LevelFilter::Info));
    assert_eq!(
        parse_log_level_filter("debug"),
        Some(log::LevelFilter::Debug)
    );
    assert_eq!(
        parse_log_level_filter("trace"),
        Some(log::LevelFilter::Trace)
    );
    assert_eq!(
        parse_log_level_filter("hyper=warn,error"),
        Some(log::LevelFilter::Error)
    );
    assert_eq!(parse_log_level_filter("foo=info, ,bar=debug"), None);
    assert_eq!(parse_log_level_filter(""), None);
    assert_eq!(parse_log_level_filter("invalid_level"), None);
}

#[test]
fn resolve_log_level_filter_and_hard_rules_work() {
    let _level = resolve_log_level_filter();
    assert_startup_hard_rules();
}

#[test]
fn aud_s08_webview_navigation_allowlist_blocks_untrusted_origins() {
    for allowed in [
        "about:blank",
        "tauri://localhost/index.html",
        "http://tauri.localhost/",
        "https://tauri.localhost/app",
    ] {
        let url = tauri::Url::parse(allowed).expect("valid allowed url");
        assert!(
            is_allowed_webview_navigation(&url),
            "expected allowed navigation for {allowed}"
        );
    }

    for blocked in [
        "https://example.com/",
        "http://evil.com/phish",
        "https://tauri.localhost.evil.com/",
        "file:///C:/Windows/System32/calc.exe",
        "javascript:alert(1)",
        "data:text/html,<h1>x</h1>",
        "http://127.0.0.1:8080/admin",
    ] {
        let url = tauri::Url::parse(blocked).expect("valid blocked url");
        assert!(
            !is_allowed_webview_navigation(&url),
            "expected blocked navigation for {blocked}"
        );
    }

    #[cfg(debug_assertions)]
    {
        let dev_url = tauri::Url::parse("http://localhost:2420/").expect("dev url");
        assert!(is_allowed_webview_navigation(&dev_url));
    }
}

#[test]
fn set_proxy_env_enforces_lock_and_updates_when_unlocked() {
    let _serial = global_test_serial();
    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .expect("build current_thread runtime");

    // 1) 锁定态必须被 app_lock 拒绝。
    rt.block_on(async {
        let _locked = crate::app_lock::TestLockedAppGuard::locked_async().await;
        let err = set_proxy_env(proxy::ProxyConfig::default())
            .await
            .expect_err("set_proxy_env must reject while locked");
        assert!(
            err.contains(crate::app_lock::APP_LOCK_LOCKED_ERR),
            "unexpected error: {err}"
        );
    });

    // 2) 解锁态执行后恢复原有代理环境变量，避免污染同进程测试。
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
    let keys = [
        "HTTP_PROXY",
        "HTTPS_PROXY",
        "NO_PROXY",
        "http_proxy",
        "https_proxy",
        "no_proxy",
    ];
    let _restore = EnvRestore(keys.into_iter().map(|k| (k, std::env::var_os(k))).collect());

    crate::app_lock::__set_unlocked_for_test(true);
    let summary = rt
        .block_on(set_proxy_env(proxy::ProxyConfig::default()))
        .expect("set_proxy_env should succeed when unlocked");
    assert!(!summary.is_empty());
}

#[test]
fn setup_app_inner_and_lifecycle_handlers_work_with_mock_runtime() {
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

    // 1) 未注册任何 state 时调用 cleanup_on_exit 不应 panic。
    let (bare_app, bare_win) = build_mock_app(|b| b);
    bare_app.manage(status_watcher::StatusWatcherState::default());
    cleanup_on_exit(bare_app.handle());

    // handle_window_event 处理非 CloseRequested 事件。
    handle_window_event(
        &bare_win.as_ref().window(),
        &tauri::WindowEvent::Focused(true),
    );

    // 2) 通过 setup_app_inner 完整初始化 MockRuntime App 并验证所有核心状态。
    let (mut full_app, _full_win) = build_mock_app(|b| b);
    let mut focused = false;
    let mut remote_registered = false;
    setup_app_inner(
        &mut full_app,
        |_| focused = true,
        |_| remote_registered = true,
    )
    .expect("setup_app_inner should succeed with MockRuntime");

    assert!(focused, "main window focus hook should run during setup");
    assert!(
        remote_registered,
        "remote notification hook should run during setup"
    );
    assert!(full_app.try_state::<CanonCommandState>().is_some());
    assert!(full_app
        .try_state::<commands::claude_cli::ClaudeCliState>()
        .is_some());
    assert!(full_app
        .try_state::<commands::antigravity_acp::AntigravityAcpState>()
        .is_some());
    assert!(full_app
        .try_state::<commands::antigravity_subagent::AntigravitySubagentState>()
        .is_some());
    assert!(full_app
        .try_state::<commands::codex_cli::CodexCliState>()
        .is_some());
    assert!(full_app
        .try_state::<commands::mcp_stdio::McpStdioState>()
        .is_some());
    assert!(full_app
        .try_state::<commands::safe_http::SafeHttpState>()
        .is_some());
    assert!(full_app
        .try_state::<commands::cursor_cli::CursorProxyState>()
        .is_some());
    assert!(full_app
        .try_state::<commands::file_sync::FileSyncState>()
        .is_some());
    assert!(full_app
        .try_state::<commands::sync_scheduler::SyncSchedulerState>()
        .is_some());
    assert!(full_app
        .try_state::<status_watcher::StatusWatcherState>()
        .is_some());
    assert!(full_app
        .try_state::<mcp_server::McpServerHandle>()
        .is_some());
    assert!(full_app
        .try_state::<mcp_server::state_bridge::StateBridgeState>()
        .is_some());
    assert!(full_app
        .try_state::<std::sync::Arc<mcp_server::trusted_workspaces::TrustedWorkspacesStore>>()
        .is_some());

    // 3) handle_run_event_inner 覆盖 Ready 与 Exit 两条核心生命周期分支。
    let mut ready_focused = false;
    handle_run_event_inner(full_app.handle(), tauri::RunEvent::Ready, |_| {
        ready_focused = true;
    });
    assert!(ready_focused, "RunEvent::Ready should trigger focus hook");

    handle_run_event_inner(full_app.handle(), tauri::RunEvent::Exit, |_| {});
}

#[cfg(not(windows))]
#[test]
fn show_startup_error_box_is_noop_on_non_windows() {
    show_startup_error_box("ignored on non-windows");
}

#[test]
fn navigation_guard_plugin_and_focus_helper_work_with_mock_runtime() {
    let _serial = global_test_serial();
    let (app, _win) = build_mock_app(|b| b.plugin(navigation_guard_plugin()));
    let mut focused = false;
    focus_existing_main_window(app.handle(), |_| focused = true);
    assert!(focused, "focus helper should visit main window");
}

#[test]
fn full_command_registry_dispatches_on_mock_runtime_without_side_effects() {
    use crate::tauri_test_harness::invoke_ipc_raw;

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

    let (mut app, win) = build_mock_app(|b| register_app_commands!(b));
    setup_app_inner(&mut app, |_| {}, |_| {})
        .expect("setup_app_inner should succeed with full command registry");

    // 1) 锁定态下探测全部命令：必选参数命令在反序列化层即返回 missing field 错误，
    //    零参数/全可选参数命令在 app_lock 守卫处立即返回 [app_lock] 错误，均无磁盘/网络副作用。
    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .expect("build runtime for lock guard");
    let _locked = rt.block_on(crate::app_lock::TestLockedAppGuard::locked_async());

    let all_commands = [
        "confirm_gate_classify",
        "confirm_gate_pending",
        "confirm_gate_resolve",
        "confirm_gate_loop_state",
        "app_lock_set_passphrase",
        "app_lock_verify",
        "app_lock_state",
        "vault_put_secret",
        "vault_status",
        "mcp_server_start",
        "mcp_server_stop",
        "mcp_server_status",
        "mcp_server_token_status",
        "mcp_server_write_antigravity_config",
        "mcp_session_grant_full",
        "mcp_session_revoke_full",
        "mcp_session_grant_auto",
        "mcp_session_revoke_auto",
        "mcp_server_rotate_token",
        "trusted_workspace_roots_get",
        "trusted_workspace_roots_add",
        "trusted_workspace_roots_remove",
        "trusted_workspace_is_trusted",
        "mcp_state_respond",
        "batch_replace_preview",
        "export_pdf",
        "batch_replace_apply",
        "mcp_transport_get_mode",
        "mcp_transport_set_mode",
        "mcp_transport_set_server_override",
        "mcp_remote_connect",
        "mcp_remote_request",
        "mcp_remote_close",
        "mcp_remote_set_credential",
        "mcp_remote_has_credential",
        "mcp_remote_delete_credential",
        "vault_get_secret",
        "vault_has_secret",
        "vault_delete_secret",
        "snapshot_list_chain",
        "snapshot_preview_point",
        "snapshot_restore_atomic",
        "read_file",
        "write_file",
        "append_file",
        "write_file_atomic",
        "write_files_atomic",
        "list_directory",
        "copy_file",
        "copy_directory",
        "preprocess_file",
        "delete_file",
        "find_related_wiki_pages",
        "create_directory",
        "file_exists",
        "path_is_directory",
        "get_file_modified_time",
        "get_file_size",
        "get_file_md5",
        "read_file_as_base64",
        "fs_pick_open",
        "fs_pick_save",
        "get_executable_dir",
        "get_resource_dir",
        "secret_put",
        "secret_delete",
        "secret_available",
        "skill_bundle_export",
        "skill_bundle_verify",
        "skill_bundle_import",
        "skill_bundle_list_installed",
        "skill_bundle_list_trusted_publishers",
        "skill_bundle_add_trusted_publisher",
        "skill_bundle_revoke_trusted_publisher",
        "skill_bundle_mark_reviewed",
        "skill_bundle_export_declarative_skill_md",
        "sync_configure",
        "sync_config_read",
        "sync_test",
        "sync_status",
        "sync_push",
        "sync_pull",
        "sync_conflicts",
        "sync_batches",
        "sync_apply_per_item_decision",
        "sync_scheduler_start",
        "sync_scheduler_stop",
        "sync_scheduler_status",
        "sync_now",
        "create_project",
        "open_project",
        "open_project_folder",
        "open_file_location",
        "vector_upsert_chunks",
        "vector_search_chunks",
        "vector_delete_page",
        "vector_count_chunks",
        "vector_legacy_row_count",
        "vector_drop_legacy",
        "vector_run_startup_reconcile",
        "vector_reconcile_pages",
        "vector_trigger_idle_compaction",
        "claude_cli_detect",
        "antigravity_cli_detect",
        "antigravity_subagent_run",
        "antigravity_subagent_cancel",
        "antigravity_acp_status",
        "antigravity_acp_connect",
        "antigravity_acp_disconnect",
        "antigravity_acp_authenticate",
        "antigravity_acp_new_session",
        "antigravity_acp_load_session",
        "antigravity_acp_prompt",
        "antigravity_acp_cancel",
        "antigravity_acp_set_config_option",
        "antigravity_acp_respond_permission",
        "antigravity_acp_switch_slot",
        "writer_plugin_status",
        "writer_plugin_sync_project",
        "writer_plugin_install_global",
        "claude_cli_spawn",
        "claude_cli_kill",
        "claude_cli_terminate",
        "codex_cli_detect",
        "codex_cli_spawn",
        "codex_cli_kill",
        "mcp_stdio_spawn",
        "mcp_stdio_register",
        "mcp_stdio_unregister",
        "mcp_stdio_list_registered",
        "mcp_stdio_write",
        "mcp_stdio_read",
        "mcp_stdio_cancel_read",
        "mcp_stdio_request",
        "mcp_stdio_cancel_request",
        "mcp_stdio_kill",
        "cursor_cli_detect",
        "cursor_proxy_ensure",
        "cursor_proxy_status",
        "cursor_proxy_stop",
        "mark_style_exemplar",
        "load_style_exemplars",
        "delete_style_exemplar",
        "extract_and_save_pdf_images_cmd",
        "extract_and_save_office_images_cmd",
        "start_project_file_watcher",
        "stop_project_file_watcher",
        "rescan_project_files",
        "retry_file_change_task",
        "ignore_file_change_task",
        "export_backup",
        "import_backup",
        "cancel_backup",
        "set_proxy_env",
        "canon_export_project",
        "canon_restore_project",
        "canon_verify_export",
        "canon_auto_backup",
        "get_device_fingerprint_cmd",
        "get_device_key_material_v2_cmd",
        "acquire_wake_lock",
        "release_wake_lock",
        "export_novel_docx",
        "export_novel_epub",
        "log_diagnostic",
        "canon_query",
        "canon_query_batch",
        "canon_facts_known_by",
        "canon_ingest_episode",
        "canon_supersede_edges",
        "canon_query_episodes",
        "canon_get_revision",
        "canon_save_divergence_trace",
        "canon_load_divergence_trace",
        "canon_search",
        "canon_rerank_local",
        "canon_upsert_entities",
        "safe_fetch_web_page",
        "safe_http_fetch",
        "safe_http_cancel",
        "reference_pack_inspect",
        "reference_pack_search",
        "wiki_fts_rebuild",
        "wiki_fts_upsert",
        "wiki_fts_delete",
        "wiki_fts_search",
        "wiki_fts_stats",
    ];
    for cmd in all_commands {
        let res = invoke_ipc_raw(&win, cmd, serde_json::json!({}));
        if let Err(err) = res {
            let msg = err.to_string();
            assert!(
                !msg.contains("not found") && !msg.contains("unknown command"),
                "command {cmd} failed to dispatch: {msg}"
            );
        }
    }
    drop(_locked);
    cleanup_on_exit(app.handle());
}
