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
