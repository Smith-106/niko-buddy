// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use super::*;
use crate::tauri_test_harness::{build_mock_app, global_test_serial};

#[test]
fn __000_init_test_logger() {
    crate::tauri_test_harness::ensure_test_logger();
}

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
    setup_app_inner(&mut full_app, &mut |_| focused = true, &mut |_| {
        remote_registered = true
    })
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
    handle_run_event_inner(full_app.handle(), tauri::RunEvent::Ready, &mut |_| {
        ready_focused = true;
    });
    assert!(ready_focused, "RunEvent::Ready should trigger focus hook");

    handle_run_event_inner(full_app.handle(), tauri::RunEvent::Exit, &mut |_| {});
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
    focus_existing_main_window(app.handle(), &mut |_| focused = true);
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

    let (mut app, win) = build_mock_app(register_app_commands);
    setup_app_inner(&mut app, &mut |_| {}, &mut |_| {})
        .expect("setup_app_inner should succeed with full command registry");

    // 单元测试进程内 `TEST_ENFORCE_LOCK_GATE` 为 thread_local!，不跨 Tokio worker 生效；
    // 因此本用例对所有可选参数命令传入类型错误 JSON 让 serde 在进入异步体前同步拒绝，
    // 仅对严格无副作用的只读/停止类 0 参数命令传 `{}`（全量跨线程 app_lock 拒绝由
    // `tests/command_registry_lock_tests.rs` 在独立集成测试进程中验证）。
    let probes: &[(&str, serde_json::Value)] = &[
        ("confirm_gate_classify", serde_json::json!({})),
        ("confirm_gate_pending", serde_json::json!({})),
        ("confirm_gate_resolve", serde_json::json!({})),
        ("confirm_gate_loop_state", serde_json::json!({})),
        ("app_lock_set_passphrase", serde_json::json!({})),
        ("app_lock_verify", serde_json::json!({})),
        ("app_lock_state", serde_json::json!({})),
        ("app_lock_lock_now", serde_json::json!({})),
        ("vault_put_secret", serde_json::json!({})),
        ("vault_status", serde_json::json!({})),
        (
            "vault_has_any_llm_key",
            serde_json::json!({"extraKeys": 123}),
        ),
        ("mcp_server_start", serde_json::json!({"scope": 123})),
        ("mcp_server_stop", serde_json::json!({})),
        ("mcp_server_status", serde_json::json!({})),
        ("mcp_server_set_port", serde_json::json!({"port": "bad"})),
        ("mcp_server_token_status", serde_json::json!({})),
        ("mcp_server_copy_token", serde_json::json!({"profile": 123})),
        (
            "mcp_server_write_antigravity_config",
            serde_json::json!({"profile": 123}),
        ),
        ("mcp_session_grant_full", serde_json::json!({})),
        ("mcp_session_revoke_full", serde_json::json!({})),
        ("mcp_session_grant_auto", serde_json::json!({})),
        ("mcp_session_revoke_auto", serde_json::json!({})),
        ("mcp_server_rotate_token", serde_json::json!({})),
        ("mcp_clipper_token_status", serde_json::json!({})),
        ("mcp_clipper_allowed_extensions_get", serde_json::json!({})),
        ("mcp_clipper_allowed_extensions_add", serde_json::json!({})),
        (
            "mcp_clipper_allowed_extensions_remove",
            serde_json::json!({}),
        ),
        ("trusted_workspace_roots_get", serde_json::json!({})),
        ("trusted_workspace_roots_add", serde_json::json!({})),
        ("trusted_workspace_roots_remove", serde_json::json!({})),
        ("trusted_workspace_is_trusted", serde_json::json!({})),
        ("mcp_state_respond", serde_json::json!({})),
        ("batch_replace_preview", serde_json::json!({})),
        ("export_pdf", serde_json::json!({})),
        ("batch_replace_apply", serde_json::json!({})),
        ("mcp_transport_get_mode", serde_json::json!({})),
        ("mcp_transport_set_mode", serde_json::json!({})),
        ("mcp_transport_set_server_override", serde_json::json!({})),
        ("mcp_remote_connect", serde_json::json!({})),
        ("mcp_remote_request", serde_json::json!({})),
        ("mcp_remote_close", serde_json::json!({})),
        ("mcp_remote_set_credential", serde_json::json!({})),
        ("mcp_remote_has_credential", serde_json::json!({})),
        ("mcp_remote_delete_credential", serde_json::json!({})),
        ("vault_get_secret", serde_json::json!({})),
        ("vault_has_secret", serde_json::json!({})),
        ("vault_delete_secret", serde_json::json!({})),
        ("snapshot_list_chain", serde_json::json!({})),
        ("snapshot_preview_point", serde_json::json!({})),
        ("snapshot_restore_atomic", serde_json::json!({})),
        ("read_file", serde_json::json!({})),
        ("write_file", serde_json::json!({})),
        ("append_file", serde_json::json!({})),
        ("write_file_atomic", serde_json::json!({})),
        ("write_files_atomic", serde_json::json!({})),
        ("list_directory", serde_json::json!({"path": 123})),
        ("copy_file", serde_json::json!({})),
        ("copy_directory", serde_json::json!({})),
        ("preprocess_file", serde_json::json!({})),
        ("delete_file", serde_json::json!({})),
        ("find_related_wiki_pages", serde_json::json!({})),
        ("create_directory", serde_json::json!({})),
        ("file_exists", serde_json::json!({})),
        ("path_is_directory", serde_json::json!({})),
        ("get_file_modified_time", serde_json::json!({})),
        ("get_file_size", serde_json::json!({})),
        ("get_file_md5", serde_json::json!({})),
        ("read_file_as_base64", serde_json::json!({})),
        ("fs_pick_open", serde_json::json!({"options": 123})),
        ("fs_pick_save", serde_json::json!({"options": 123})),
        ("get_executable_dir", serde_json::json!({})),
        ("get_resource_dir", serde_json::json!({})),
        ("get_app_runtime_info", serde_json::json!({})),
        ("secret_put", serde_json::json!({})),
        ("secret_delete", serde_json::json!({})),
        ("skill_bundle_export", serde_json::json!({})),
        ("skill_bundle_verify", serde_json::json!({})),
        ("skill_bundle_import", serde_json::json!({})),
        (
            "skill_bundle_list_installed",
            serde_json::json!({"destRoot": 123}),
        ),
        (
            "skill_bundle_list_trusted_publishers",
            serde_json::json!({"destRoot": 123}),
        ),
        ("skill_bundle_add_trusted_publisher", serde_json::json!({})),
        (
            "skill_bundle_revoke_trusted_publisher",
            serde_json::json!({}),
        ),
        ("skill_bundle_mark_reviewed", serde_json::json!({})),
        (
            "skill_bundle_export_declarative_skill_md",
            serde_json::json!({}),
        ),
        ("sync_configure", serde_json::json!({})),
        ("sync_config_read", serde_json::json!({"projectPath": 123})),
        ("sync_test", serde_json::json!({})),
        ("sync_status", serde_json::json!({"projectPath": 123})),
        ("sync_push", serde_json::json!({})),
        ("sync_pull", serde_json::json!({})),
        ("sync_conflicts", serde_json::json!({"projectPath": 123})),
        ("sync_batches", serde_json::json!({"projectPath": 123})),
        ("sync_apply_per_item_decision", serde_json::json!({})),
        ("sync_scheduler_start", serde_json::json!({})),
        ("sync_scheduler_stop", serde_json::json!({})),
        ("sync_scheduler_status", serde_json::json!({})),
        ("sync_now", serde_json::json!({"projectPath": 123})),
        ("create_project", serde_json::json!({})),
        ("open_project", serde_json::json!({})),
        ("open_project_folder", serde_json::json!({})),
        ("open_file_location", serde_json::json!({})),
        ("vector_upsert_chunks", serde_json::json!({})),
        ("vector_search_chunks", serde_json::json!({})),
        ("vector_delete_page", serde_json::json!({})),
        ("vector_count_chunks", serde_json::json!({})),
        ("vector_legacy_row_count", serde_json::json!({})),
        ("vector_drop_legacy", serde_json::json!({})),
        ("vector_run_startup_reconcile", serde_json::json!({})),
        ("vector_reconcile_pages", serde_json::json!({})),
        ("vector_trigger_idle_compaction", serde_json::json!({})),
        ("antigravity_subagent_run", serde_json::json!({})),
        ("antigravity_subagent_cancel", serde_json::json!({})),
        ("antigravity_acp_status", serde_json::json!({})),
        ("antigravity_acp_connect", serde_json::json!({"cwd": 123})),
        (
            "antigravity_acp_disconnect",
            serde_json::json!({"slot": 123}),
        ),
        ("antigravity_acp_authenticate", serde_json::json!({})),
        ("antigravity_acp_new_session", serde_json::json!({})),
        ("antigravity_acp_load_session", serde_json::json!({})),
        ("antigravity_acp_prompt", serde_json::json!({})),
        ("antigravity_acp_cancel", serde_json::json!({})),
        ("antigravity_acp_set_config_option", serde_json::json!({})),
        ("antigravity_acp_set_mode", serde_json::json!({})),
        ("antigravity_acp_list_sessions", serde_json::json!({})),
        ("antigravity_acp_fork_session", serde_json::json!({})),
        ("antigravity_acp_respond_permission", serde_json::json!({})),
        ("antigravity_acp_switch_slot", serde_json::json!({})),
        (
            "writer_plugin_status",
            serde_json::json!({"projectPath": 123}),
        ),
        ("writer_plugin_sync_project", serde_json::json!({})),
        (
            "writer_plugin_install_global",
            serde_json::json!({"enable": "bad"}),
        ),
        ("claude_cli_spawn", serde_json::json!({})),
        ("claude_cli_kill", serde_json::json!({})),
        ("claude_cli_terminate", serde_json::json!({})),
        ("codex_cli_spawn", serde_json::json!({})),
        ("codex_cli_kill", serde_json::json!({})),
        ("mcp_stdio_spawn", serde_json::json!({})),
        ("mcp_stdio_register", serde_json::json!({})),
        ("mcp_stdio_unregister", serde_json::json!({})),
        ("mcp_stdio_list_registered", serde_json::json!({})),
        ("mcp_stdio_write", serde_json::json!({})),
        ("mcp_stdio_read", serde_json::json!({})),
        ("mcp_stdio_cancel_read", serde_json::json!({})),
        ("mcp_stdio_request", serde_json::json!({})),
        ("mcp_stdio_cancel_request", serde_json::json!({})),
        ("mcp_stdio_kill", serde_json::json!({})),
        (
            "cursor_proxy_ensure",
            serde_json::json!({"forceRestart": "bad"}),
        ),
        ("cursor_proxy_status", serde_json::json!({})),
        ("cursor_proxy_stop", serde_json::json!({})),
        ("mark_style_exemplar", serde_json::json!({})),
        (
            "load_style_exemplars",
            serde_json::json!({"projectPath": 123}),
        ),
        ("delete_style_exemplar", serde_json::json!({})),
        ("start_project_file_watcher", serde_json::json!({})),
        ("stop_project_file_watcher", serde_json::json!({})),
        ("rescan_project_files", serde_json::json!({})),
        ("retry_file_change_task", serde_json::json!({})),
        ("ignore_file_change_task", serde_json::json!({})),
        ("export_backup", serde_json::json!({})),
        ("import_backup", serde_json::json!({})),
        ("cancel_backup", serde_json::json!({})),
        ("set_proxy_env", serde_json::json!({})),
        ("canon_export_project", serde_json::json!({})),
        ("canon_restore_project", serde_json::json!({})),
        ("canon_verify_export", serde_json::json!({})),
        ("canon_auto_backup", serde_json::json!({})),
        ("export_novel_docx", serde_json::json!({})),
        ("export_novel_epub", serde_json::json!({})),
        ("log_diagnostic", serde_json::json!({})),
        ("get_recent_diagnostic_logs", serde_json::json!({})),
        ("canon_query", serde_json::json!({})),
        ("canon_query_batch", serde_json::json!({})),
        ("canon_facts_known_by", serde_json::json!({})),
        ("canon_ingest_episode", serde_json::json!({})),
        ("canon_supersede_edges", serde_json::json!({})),
        ("canon_query_episodes", serde_json::json!({})),
        ("canon_get_revision", serde_json::json!({})),
        ("canon_save_divergence_trace", serde_json::json!({})),
        ("canon_load_divergence_trace", serde_json::json!({})),
        ("canon_search", serde_json::json!({})),
        ("canon_rerank_local", serde_json::json!({})),
        ("canon_upsert_entities", serde_json::json!({})),
        ("canon_retract_transaction", serde_json::json!({})),
        ("safe_fetch_web_page", serde_json::json!({})),
        ("safe_http_fetch", serde_json::json!({})),
        ("safe_http_cancel", serde_json::json!({})),
        ("set_air_gap_mode", serde_json::json!({"enabled": "bad"})),
        ("get_air_gap_mode", serde_json::json!({})),
        ("dpapi_is_supported_cmd", serde_json::json!({})),
        ("dpapi_encrypt_secret_cmd", serde_json::json!({})),
        ("dpapi_decrypt_secret_cmd", serde_json::json!({})),
        ("reference_pack_inspect", serde_json::json!({})),
        ("reference_pack_search", serde_json::json!({})),
        ("wiki_fts_rebuild", serde_json::json!({})),
        ("wiki_fts_upsert", serde_json::json!({})),
        ("wiki_fts_delete", serde_json::json!({})),
        ("wiki_fts_search", serde_json::json!({})),
        ("wiki_fts_stats", serde_json::json!({})),
        ("wiki_upsert_chunk_kg_refs", serde_json::json!({})),
        ("wiki_preview_delete_chunk_kg_refs", serde_json::json!({})),
        ("crash_recovery_write", serde_json::json!({})),
        ("crash_recovery_list", serde_json::json!({})),
        ("crash_recovery_clear", serde_json::json!({})),
        ("scan_cloud_conflict_copies", serde_json::json!({})),
        ("chunk_texts_simd_batch", serde_json::json!({})),
    ];
    for (cmd, payload) in probes {
        let res = invoke_ipc_raw(&win, cmd, payload.clone());
        if let Err(err) = res {
            let msg = err.to_string();
            assert!(
                !(msg.contains("Command ") && msg.contains(" not found"))
                    && !msg.contains("unknown command"),
                "command {cmd} failed to dispatch: {msg}"
            );
        }
    }
    cleanup_on_exit(app.handle());
}

#[test]
fn resolve_log_level_filter_honors_env_overrides_and_falls_back() {
    struct EnvGuard(Vec<(&'static str, Option<std::ffi::OsString>)>);
    impl Drop for EnvGuard {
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
    let _restore = EnvGuard(vec![
        ("QMAI_LOG_LEVEL", std::env::var_os("QMAI_LOG_LEVEL")),
        ("RUST_LOG", std::env::var_os("RUST_LOG")),
    ]);

    std::env::set_var("QMAI_LOG_LEVEL", "debug");
    std::env::remove_var("RUST_LOG");
    assert_eq!(resolve_log_level_filter(), log::LevelFilter::Debug);

    std::env::set_var("QMAI_LOG_LEVEL", "not-a-level");
    std::env::set_var("RUST_LOG", "hyper=warn,trace");
    assert_eq!(resolve_log_level_filter(), log::LevelFilter::Trace);

    std::env::set_var("QMAI_LOG_LEVEL", "invalid");
    std::env::set_var("RUST_LOG", "foo=info");
    assert_eq!(resolve_log_level_filter(), log::LevelFilter::Info);
}

#[test]
fn handle_navigation_url_and_windowless_lifecycle_helpers() {
    let _serial = global_test_serial();

    let allowed = tauri::Url::parse("tauri://localhost/index.html").expect("valid allowed url");
    assert!(handle_navigation_url(&allowed));
    let blocked = tauri::Url::parse("https://evil.example/phish").expect("valid blocked url");
    assert!(!handle_navigation_url(&blocked));

    // 无 "main" 窗口的 MockApp：focus 与 Ready 均应安全跳过而不 panic。
    let app = tauri::test::mock_builder()
        .build(tauri::test::mock_context(tauri::test::noop_assets()))
        .expect("build windowless mock app");
    let mut focused = false;
    focus_existing_main_window(app.handle(), &mut |_| focused = true);
    assert!(!focused, "windowless app must not invoke focus hook");

    let mut ready_focused = false;
    handle_run_event_inner(app.handle(), tauri::RunEvent::Ready, &mut |_| {
        ready_focused = true;
    });
    assert!(!ready_focused);

    #[cfg(not(target_os = "macos"))]
    {
        let (_app2, win2) = build_mock_app(|b| b);
        let mut called = false;
        focus_existing_main_window(_app2.handle(), &mut |_| called = true);
        assert!(called);
        let _ = win2;
    }
}

fn multi_arg_serde_probes_group_a() -> Vec<(&'static str, serde_json::Value)> {
    use serde_json::json;
    vec![
        (
            "confirm_gate_classify",
            json!({"op": "read", "target": "x", "actor": 123}),
        ),
        (
            "confirm_gate_resolve",
            json!({"requestId": "r1", "decision": "allow", "note": 123}),
        ),
        (
            "app_lock_set_passphrase",
            json!({"passphrase": "secret", "currentPassphrase": 123}),
        ),
        (
            "batch_replace_preview",
            json!({"projectPath": "p", "files": [], "rule": "bad"}),
        ),
        (
            "batch_replace_apply",
            json!({"projectPath": "p", "files": [], "rule": "bad"}),
        ),
        (
            "canon_upsert_entities",
            json!({"projectId": "p", "entities": "bad"}),
        ),
        (
            "canon_retract_transaction",
            json!({"projectId": "p", "edgeIds": "bad"}),
        ),
        ("canon_query", json!({"projectId": "p", "filter": "bad"})),
        (
            "canon_query_batch",
            json!({"projectId": "p", "filters": "bad"}),
        ),
        (
            "canon_facts_known_by",
            json!({"projectId": "p", "pov": "a", "atChapter": 1, "includeInvalidated": false, "offset": 0, "limit": "bad"}),
        ),
        (
            "canon_ingest_episode",
            json!({"projectId": "p", "episode": "bad"}),
        ),
        (
            "canon_supersede_edges",
            json!({"projectId": "p", "request": "bad"}),
        ),
        (
            "canon_query_episodes",
            json!({"projectId": "p", "chapterNumber": 1, "offset": 0, "limit": "bad"}),
        ),
        (
            "canon_save_divergence_trace",
            json!({"projectId": "p", "traceJson": 123}),
        ),
        (
            "canon_search",
            json!({"projectId": "p", "query": "q", "entityType": "c", "chapterMin": 1, "chapterMax": 2, "limit": 5, "budgetMs": 100, "queryEmbedding": [], "povCharacter": 123}),
        ),
        (
            "canon_rerank_local",
            json!({"query": "q", "candidates": [], "queryEmbedding": [], "modelPath": "m", "timeoutMs": 100, "localFilesOnly": "bad"}),
        ),
        (
            "antigravity_acp_connect",
            json!({"cwd": "p", "enableHttpMcp": false, "slot": "writer", "additionalDirs": [], "agent": "a", "sandbox": "bad"}),
        ),
        (
            "antigravity_acp_authenticate",
            json!({"methodId": "m", "slot": 123}),
        ),
        (
            "antigravity_acp_new_session",
            json!({"cwd": "p", "attachLocalMcp": false, "mcpProfile": "p", "slot": "s", "allowFullLegacy": false, "extraMcpServers": [], "additionalDirs": "bad"}),
        ),
        (
            "antigravity_acp_load_session",
            json!({"sessionId": "sid", "cwd": "p", "attachLocalMcp": false, "mcpProfile": "p", "slot": "s", "allowFullLegacy": false, "extraMcpServers": [], "additionalDirs": "bad"}),
        ),
        (
            "antigravity_acp_prompt",
            json!({"sessionId": "sid", "text": "hi", "contextTitle": "t", "contextText": "c", "extraContexts": [], "images": [], "slot": "writer", "permissionTimeoutSecs": "bad"}),
        ),
        (
            "antigravity_acp_cancel",
            json!({"sessionId": "sid", "slot": 123}),
        ),
        (
            "antigravity_acp_set_config_option",
            json!({"sessionId": "sid", "configId": "c", "value": "v", "slot": 123}),
        ),
        (
            "antigravity_acp_set_mode",
            json!({"sessionId": "sid", "modeId": "plan", "slot": 123}),
        ),
        (
            "antigravity_acp_list_sessions",
            json!({"cwd": "p", "slot": 123}),
        ),
        (
            "antigravity_acp_fork_session",
            json!({"sessionId": "sid", "cwd": "p", "attachLocalMcp": false, "mcpProfile": "p", "slot": "s", "allowFullLegacy": false, "extraMcpServers": [], "additionalDirs": "bad"}),
        ),
        (
            "antigravity_acp_respond_permission",
            json!({"requestId": "r", "optionId": "o", "confirmHighRiskOverride": "bad"}),
        ),
        (
            "mcp_clipper_allowed_extensions_add",
            json!({"extensionId": 123}),
        ),
        (
            "mcp_clipper_allowed_extensions_remove",
            json!({"extensionId": 123}),
        ),
        (
            "antigravity_subagent_run",
            json!({"task": "t", "role": "r", "workspacePath": "w", "contextExcerpt": "c", "model": "m", "effort": "e", "sandbox": true, "timeoutSecs": 5, "runId": 123}),
        ),
        (
            "claude_cli_spawn",
            json!({"streamId": "s", "model": "m", "messages": [], "isolateLocalConfig": true, "jsonSchema": null, "retryAttempt": "bad"}),
        ),
        (
            "codex_cli_spawn",
            json!({"streamId": "s", "model": "m", "prompt": "p", "isolateLocalConfig": true, "timeoutMinutes": "bad"}),
        ),
        (
            "export_novel_docx",
            json!({"chapters": [], "exportPath": 123}),
        ),
        (
            "export_novel_epub",
            json!({"chapters": [], "exportPath": "x.epub", "meta": "bad"}),
        ),
        (
            "mark_style_exemplar",
            json!({"projectPath": "p", "mark": "bad"}),
        ),
        (
            "delete_style_exemplar",
            json!({"projectPath": "p", "exemplarId": 123}),
        ),
    ]
}

fn multi_arg_serde_probes_group_b() -> Vec<(&'static str, serde_json::Value)> {
    use serde_json::json;
    vec![
        (
            "start_project_file_watcher",
            json!({"projectId": "p", "projectPath": "d", "sourceWatchConfig": "bad"}),
        ),
        (
            "rescan_project_files",
            json!({"projectId": "p", "projectPath": "d", "sourceWatchConfig": "bad"}),
        ),
        (
            "retry_file_change_task",
            json!({"projectId": "p", "projectPath": "d", "taskId": 123}),
        ),
        (
            "ignore_file_change_task",
            json!({"projectId": "p", "projectPath": "d", "taskId": 123}),
        ),
        ("read_file", json!({"path": "p", "exactUtf8": "bad"})),
        ("write_file", json!({"path": "p", "contents": 123})),
        ("append_file", json!({"path": "p", "contents": 123})),
        ("write_file_atomic", json!({"path": "p", "contents": 123})),
        (
            "write_files_atomic",
            json!({"files": [], "expectedContents": "bad"}),
        ),
        ("list_directory", json!({"path": "p", "maxDepth": "bad"})),
        (
            "copy_file",
            json!({"source": "a", "destination": "b", "exclusive": "bad"}),
        ),
        ("copy_directory", json!({"source": "a", "destination": 123})),
        ("delete_file", json!({"path": "p", "expectedContent": 123})),
        (
            "find_related_wiki_pages",
            json!({"projectPath": "p", "sourceName": 123}),
        ),
        ("log_diagnostic", json!({"message": "m", "level": 123})),
        ("get_recent_diagnostic_logs", json!({"maxLines": "bad"})),
        (
            "mcp_stdio_unregister",
            json!({"tupleSha256": "abc", "options": "bad"}),
        ),
        ("mcp_stdio_write", json!({"pid": 1, "data": 123})),
        (
            "mcp_stdio_request",
            json!({"pid": 1, "requestId": "r", "data": "d", "timeoutMs": "bad"}),
        ),
        (
            "mcp_stdio_cancel_request",
            json!({"pid": 1, "requestId": 123}),
        ),
        ("mcp_stdio_read", json!({"pid": 1, "timeoutMs": "bad"})),
        ("create_project", json!({"name": "n", "path": 123})),
        (
            "reference_pack_search",
            json!({"packPath": "p", "query": "q", "collections": [], "limit": 5, "includeDrafts": "bad"}),
        ),
        ("safe_http_fetch", json!({"req": "bad"})),
        (
            "secret_put",
            json!({"service": "s", "account": "a", "secret": 123}),
        ),
        ("secret_delete", json!({"service": "s", "account": 123})),
        (
            "skill_bundle_export",
            json!({"skillIds": [], "sourceRoot": "s", "destPath": 123}),
        ),
        (
            "skill_bundle_verify",
            json!({"bundlePath": "b", "destRoot": 123}),
        ),
        (
            "skill_bundle_import",
            json!({"bundlePath": "b", "destRoot": "d", "confirmed": "bad"}),
        ),
        (
            "skill_bundle_add_trusted_publisher",
            json!({"destRoot": "d", "publisherId": "p", "keyId": "k", "publicKeyBase64": "pk", "confirmed": "bad"}),
        ),
        (
            "skill_bundle_revoke_trusted_publisher",
            json!({"destRoot": "d", "publisherId": "p", "keyId": "k", "confirmed": "bad"}),
        ),
        (
            "skill_bundle_mark_reviewed",
            json!({"installedDir": "d", "reviewed": true, "confirmed": true, "reviewerNote": 123}),
        ),
        (
            "skill_bundle_export_declarative_skill_md",
            json!({"installedDir": "d", "destRoot": "r", "skillId": "s", "overwrite": "bad"}),
        ),
    ]
}

fn multi_arg_serde_probes_group_c() -> Vec<(&'static str, serde_json::Value)> {
    use serde_json::json;
    vec![
        (
            "sync_scheduler_start",
            json!({"projectPath": "p", "deviceId": "d", "intervalMinutes": "bad"}),
        ),
        ("sync_now", json!({"projectPath": "p", "deviceId": 123})),
        (
            "sync_configure",
            json!({"projectPath": "p", "config": "bad"}),
        ),
        (
            "sync_push",
            json!({"projectPath": "p", "artifactPath": "a", "deviceId": 123}),
        ),
        (
            "sync_pull",
            json!({"projectPath": "p", "manifestId": "m", "deviceId": 123}),
        ),
        (
            "sync_apply_per_item_decision",
            json!({"projectPath": "p", "manifestId": "m", "revision": 1, "direction": "push", "ts": "t", "deviceId": "d", "actor": "a", "items": "bad"}),
        ),
        (
            "vector_upsert_chunks",
            json!({"projectPath": "p", "pageId": "pg", "chunks": "bad"}),
        ),
        (
            "vector_search_chunks",
            json!({"projectPath": "p", "queryEmbedding": [], "topK": "bad"}),
        ),
        (
            "vector_delete_page",
            json!({"projectPath": "p", "pageId": 123}),
        ),
        (
            "vector_run_startup_reconcile",
            json!({"projectPath": "p", "expected": "bad"}),
        ),
        (
            "vector_reconcile_pages",
            json!({"projectPath": "p", "expectedPageIds": [], "pruneStale": "bad"}),
        ),
        (
            "safe_fetch_web_page",
            json!({"url": "https://example.com", "maxRedirects": "bad"}),
        ),
        (
            "wiki_fts_upsert",
            json!({"projectPath": "p", "filePath": 123}),
        ),
        (
            "wiki_fts_delete",
            json!({"projectPath": "p", "filePath": 123}),
        ),
        (
            "wiki_fts_search",
            json!({"projectPath": "p", "query": "q", "limit": "bad"}),
        ),
        (
            "wiki_upsert_chunk_kg_refs",
            json!({"projectPath": "p", "docRelPathsToReplace": [], "refs": "bad"}),
        ),
        (
            "wiki_preview_delete_chunk_kg_refs",
            json!({"projectPath": "p", "docRelPaths": [], "chapterNum": 1, "applyDelete": "bad"}),
        ),
        (
            "crash_recovery_write",
            json!({"projectPath": "p", "targetRelPath": "QM/chapters/ch1.md", "content": "c", "baseMtimeMs": "bad"}),
        ),
        (
            "crash_recovery_clear",
            json!({"projectPath": "p", "targetRelPath": 123}),
        ),
        (
            "chunk_texts_simd_batch",
            json!({"items": [], "options": "bad"}),
        ),
        (
            "writer_plugin_sync_project",
            json!({"projectPath": "p", "includeClaudeMd": "bad"}),
        ),
        ("vault_put_secret", json!({"key": "k", "secret": 123})),
        (
            "mcp_transport_set_mode",
            json!({"projectPath": "p", "transport": "stdio", "allowHttp": false, "allowLoopback": false, "allowPlaintextHttp": "bad"}),
        ),
        (
            "mcp_transport_set_server_override",
            json!({"projectPath": "p", "serverId": "s", "overrideCfg": "bad"}),
        ),
        (
            "mcp_remote_connect",
            json!({"projectPath": "p", "serverId": "s", "transport": "http", "endpoint": 123}),
        ),
        (
            "mcp_remote_request",
            json!({"projectPath": "p", "serverId": "s", "payload": "p", "timeoutMs": "bad"}),
        ),
        (
            "mcp_remote_set_credential",
            json!({"serverId": "s", "token": 123}),
        ),
        (
            "mcp_server_write_antigravity_config",
            json!({"profile": "full", "dualProfile": "bad"}),
        ),
        (
            "mcp_server_write_antigravity_config",
            json!({"profile": "full", "dualProfile": false, "compact": "bad"}),
        ),
        (
            "mcp_state_respond",
            json!({"id": "i", "ok": true, "value": null, "error": 123}),
        ),
        (
            "export_pdf",
            json!({"projectPath": "p", "target": "t", "title": "ti", "paragraphs": "bad"}),
        ),
        (
            "snapshot_list_chain",
            json!({"projectPath": "p", "offset": 0, "limit": "bad"}),
        ),
        (
            "snapshot_preview_point",
            json!({"projectPath": "p", "snapshotId": 123}),
        ),
        (
            "snapshot_restore_atomic",
            json!({"projectPath": "p", "snapshotId": "s", "confirmToken": 123}),
        ),
    ]
}

#[test]
fn multi_arg_command_serde_rejections_cover_prefix_paths_without_side_effects() {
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

    let (mut app, win) = build_mock_app(register_app_commands);
    setup_app_inner(&mut app, &mut |_| {}, &mut |_| {})
        .expect("setup_app_inner should succeed for serde matrix");

    for (cmd, payload) in multi_arg_serde_probes_group_a()
        .into_iter()
        .chain(multi_arg_serde_probes_group_b())
        .chain(multi_arg_serde_probes_group_c())
    {
        let err = invoke_ipc_raw(&win, cmd, payload)
            .expect_err(&format!("expected serde rejection for {cmd}"))
            .to_string();
        assert!(
            !(err.contains("Command ") && err.contains(" not found"))
                && !err.contains("unknown command"),
            "command {cmd} failed to dispatch: {err}"
        );
    }
    cleanup_on_exit(app.handle());
}

#[test]
fn setup_app_inner_with_mcp_config_and_clipper_acp_commands_dispatch() {
    use crate::credential_vault::VaultBackend;
    use crate::tauri_test_harness::invoke_ipc_raw;
    use std::collections::HashMap;
    use std::sync::{Arc, Mutex};
    use tauri::Manager;

    struct MemVault(Mutex<HashMap<(String, String), String>>);
    impl VaultBackend for MemVault {
        fn set(&self, service: &str, account: &str, secret: &str) -> Result<(), String> {
            self.0.lock().unwrap().insert(
                (service.to_string(), account.to_string()),
                secret.to_string(),
            );
            Ok(())
        }
        fn get(&self, service: &str, account: &str) -> Result<Option<String>, String> {
            Ok(self
                .0
                .lock()
                .unwrap()
                .get(&(service.to_string(), account.to_string()))
                .cloned())
        }
        fn delete(&self, service: &str, account: &str) -> Result<bool, String> {
            Ok(self
                .0
                .lock()
                .unwrap()
                .remove(&(service.to_string(), account.to_string()))
                .is_some())
        }
    }
    struct VaultGuard;
    impl Drop for VaultGuard {
        fn drop(&mut self) {
            crate::credential_vault::__set_test_backend(None);
        }
    }
    struct TrustedStoreRestore(Option<Arc<mcp_server::trusted_workspaces::TrustedWorkspacesStore>>);
    impl Drop for TrustedStoreRestore {
        fn drop(&mut self) {
            crate::fs_scope::swap_global_trusted_store_for_test(self.0.take());
        }
    }
    struct EnvRestore(&'static str, Option<std::ffi::OsString>);
    impl Drop for EnvRestore {
        fn drop(&mut self) {
            match &self.1 {
                Some(v) => std::env::set_var(self.0, v),
                None => std::env::remove_var(self.0),
            }
        }
    }

    let _serial = global_test_serial();
    let _vault_serial = crate::credential_vault::vault_test_serial();
    crate::credential_vault::__set_test_backend(Some(Arc::new(MemVault(Mutex::new(
        HashMap::new(),
    )))));
    let _vault_guard = VaultGuard;
    let prev_store = crate::fs_scope::swap_global_trusted_store_for_test(None);
    let _restore_store = TrustedStoreRestore(prev_store);
    let _path_restore = EnvRestore("PATH", std::env::var_os("PATH"));
    std::env::set_var(
        "PATH",
        crate::tauri_test_harness::minimal_system_path_for_test(),
    );

    let (mut app, win) = build_mock_app(register_app_commands);
    let startup_cfg = mcp_server::McpStartupConfig {
        port_override: Some((46321, mcp_server::McpPortSource::Cli)),
        autostart: true,
        autostart_explicit: true,
        // Full scope is fail-closed refused by autostart_from_startup_config, exercising
        // the spawn branch without binding a background port.
        autostart_scope: mcp_server::session::SessionScope::Full,
        warnings: vec!["ignored test startup warning".to_string()],
    };
    setup_app_inner_with_mcp_config(&mut app, &mut |_| {}, &mut |_| {}, startup_cfg)
        .expect("setup_app_inner_with_mcp_config succeeds");

    let handle = app.state::<mcp_server::McpServerHandle>();
    assert_eq!(handle.configured_port(), 46321);
    assert_eq!(handle.port_source(), mcp_server::McpPortSource::Cli);

    for (cmd, payload) in [
        ("mcp_clipper_rotate_token", serde_json::json!({})),
        ("mcp_clipper_get_pairing_token", serde_json::json!({})),
        ("antigravity_acp_ecosystem_info", serde_json::json!({})),
        ("secret_available", serde_json::json!({})),
        ("get_device_fingerprint_cmd", serde_json::json!({})),
        ("get_device_key_material_v2_cmd", serde_json::json!({})),
        ("acquire_wake_lock", serde_json::json!({})),
        ("release_wake_lock", serde_json::json!({})),
    ] {
        let res = invoke_ipc_raw(&win, cmd, payload);
        if let Err(err) = res {
            let msg = err.to_string();
            assert!(
                !(msg.contains("Command ") && msg.contains(" not found"))
                    && !msg.contains("unknown command"),
                "command {cmd} failed to dispatch: {msg}"
            );
        }
    }

    cleanup_on_exit(app.handle());
}
