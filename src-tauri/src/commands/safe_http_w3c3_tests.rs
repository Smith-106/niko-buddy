// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use super::legacy_test_compat::{execute_safe_http_request, safe_http_fetch, SafeHttpRequest};
use super::*;
use crate::tauri_test_harness::build_mock_app;
use tauri::Manager;
use tokio::io::{AsyncReadExt, AsyncWriteExt};

#[test]
fn w3c3_validate_redirect_hop_blocks_public_to_local_and_allows_valid() {
    let public_origin =
        validate_outbound_url_policy("https://api.example.com/v1/chat").expect("public https");
    assert!(!public_origin.is_local_http);

    for local_raw in [
        "http://127.0.0.1:8080/internal",
        "http://localhost:11434/api/tags",
        "http://192.168.1.5:8000/status",
    ] {
        let target = reqwest::Url::parse(local_raw).expect("parse local url");
        let err = validate_redirect_hop(&public_origin, &target)
            .expect_err("public -> local redirect must be blocked");
        assert!(
            err.contains("Blocked redirect from public origin to local/private address"),
            "unexpected err for {local_raw}: {err}"
        );
    }

    let public_next = reqwest::Url::parse("https://cdn.example.com/asset").expect("parse public");
    let ok_public =
        validate_redirect_hop(&public_origin, &public_next).expect("public -> public allowed");
    assert!(!ok_public.is_local_http);

    let local_origin = validate_outbound_url_policy("http://127.0.0.1:8080/a").expect("local");
    let local_next = reqwest::Url::parse("http://127.0.0.1:8080/b").expect("parse local next");
    let ok_local =
        validate_redirect_hop(&local_origin, &local_next).expect("local -> local allowed");
    assert!(ok_local.is_local_http);
}

#[tokio::test]
async fn w3c3_system_dns_lookup_reports_invalid_host_error() {
    let err = system_dns_lookup("bad\0host.invalid".to_string(), 443)
        .await
        .expect_err("NUL hostname must fail DNS lookup immediately");
    assert!(
        err.contains("network error: DNS lookup failed for bad\0host.invalid"),
        "got: {err}"
    );
}

#[test]
fn w3c3_safe_http_fetch_rejects_when_app_locked() {
    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .expect("build current_thread runtime");
    let _locked = rt.block_on(crate::app_lock::TestLockedAppGuard::locked_async());

    let (app, _win) = build_mock_app(|b| b.manage(SafeHttpState::default()));
    let state = app.state::<SafeHttpState>();
    let channel = tauri::ipc::Channel::new(|_| Ok(()));
    let err = rt
        .block_on(safe_http_fetch(
            state,
            SafeHttpRequest {
                request_id: "w3c3-locked".to_string(),
                url: "https://example.com/".to_string(),
                method: Some("GET".to_string()),
                headers: None,
                body_base64: None,
                timeout_ms: None,
                vault_auth: None,
            },
            channel,
        ))
        .expect_err("locked app must reject safe_http_fetch");
    assert!(
        err.contains(crate::app_lock::APP_LOCK_LOCKED_ERR),
        "got: {err}"
    );
}

#[tokio::test]
async fn w3c3_resolve_and_validate_addrs_dyn_and_execute_direct_dyn() {
    let _serial = crate::tauri_test_harness::global_test_serial_async().await;
    const PROXY_KEYS: &[&str] = &[
        "HTTP_PROXY",
        "http_proxy",
        "HTTPS_PROXY",
        "https_proxy",
        "ALL_PROXY",
        "all_proxy",
    ];
    let saved: Vec<_> = PROXY_KEYS
        .iter()
        .map(|k| (*k, std::env::var_os(k)))
        .collect();
    for k in PROXY_KEYS {
        std::env::remove_var(k);
    }
    struct RestoreEnv(Vec<(&'static str, Option<std::ffi::OsString>)>);
    impl Drop for RestoreEnv {
        fn drop(&mut self) {
            for (k, v) in &self.0 {
                match v {
                    Some(val) => std::env::set_var(k, val),
                    None => std::env::remove_var(k),
                }
            }
        }
    }
    let _restore = RestoreEnv(saved);

    let public = validate_outbound_url_policy("https://example.com/v1").expect("public");
    let mut called = 0usize;
    let res = resolve_and_validate_addrs(&public, |_domain, port| {
        called += 1;
        async move {
            Ok(vec![SocketAddr::new(
                "93.184.216.34".parse().unwrap(),
                port,
            )])
        }
    })
    .await
    .expect("resolve ok")
    .expect("pinned some");
    assert_eq!(called, 1);
    assert_eq!(res.len(), 1);
    assert_eq!(res[0].port(), 443);

    // Emit error on Headers stops streaming immediately.
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let srv = tokio::spawn(async move {
        let (mut s, _) = listener.accept().await.unwrap();
        let mut buf = [0u8; 512];
        let _ = s.read(&mut buf).await;
        let _ = s
            .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok")
            .await;
    });
    let err = execute_safe_http_request(
        SafeHttpRequest {
            request_id: "w3c3-hdr-err".into(),
            url: format!("http://127.0.0.1:{port}/"),
            method: Some("GET".into()),
            headers: None,
            body_base64: None,
            timeout_ms: Some(3_000),
            vault_auth: None,
        },
        |_, _| async { Ok(vec![]) },
        |ev| match ev {
            SafeHttpStreamEvent::Headers { .. } => Err("headers emit failed".into()),
            _ => Ok(()),
        },
    )
    .await
    .expect_err("headers emit error must abort");
    srv.await.unwrap();
    assert_eq!(err, "headers emit failed");
}

#[tokio::test]
async fn w3c7_trailing_dot_host_non_utf8_header_and_chunk_emit_error() {
    let _serial = crate::tauri_test_harness::global_test_serial_async().await;
    const PROXY_KEYS: &[&str] = &[
        "HTTP_PROXY",
        "http_proxy",
        "HTTPS_PROXY",
        "https_proxy",
        "ALL_PROXY",
        "all_proxy",
    ];
    let saved: Vec<_> = PROXY_KEYS
        .iter()
        .map(|k| (*k, std::env::var_os(k)))
        .collect();
    for k in PROXY_KEYS {
        std::env::remove_var(k);
    }
    struct RestoreEnv(Vec<(&'static str, Option<std::ffi::OsString>)>);
    impl Drop for RestoreEnv {
        fn drop(&mut self) {
            for (k, v) in &self.0 {
                match v {
                    Some(val) => std::env::set_var(k, val),
                    None => std::env::remove_var(k),
                }
            }
        }
    }
    let _restore = RestoreEnv(saved);

    // L374: trailing-dot local hostname triggers raw_lower != *domain resolve_to_addrs pinning.
    let trailing = validate_outbound_url_policy("http://localhost.:8080/v1").expect("localhost.");
    let pinned = [SocketAddr::new("127.0.0.1".parse().unwrap(), 8080)];
    assert!(build_hop_client(&trailing, Some(&pinned), Some(1_000)).is_ok());

    // L523 & L548: non-UTF8 response header is skipped, and Chunk emit error aborts cleanly.
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let srv = tokio::spawn(async move {
        let (mut s, _) = listener.accept().await.unwrap();
        let mut buf = [0u8; 512];
        let _ = s.read(&mut buf).await;
        let _ = s
            .write_all(
                b"HTTP/1.1 200 OK\r\nX-Bad-Utf8: \xff\xfe\r\nContent-Length: 5\r\nConnection: close\r\n\r\nhello",
            )
            .await;
        let _ = s.shutdown().await;
    });

    let mut saw_bad_header = false;
    let err = execute_safe_http_request(
        SafeHttpRequest {
            request_id: "w3c7-chunk-err".into(),
            url: format!("http://127.0.0.1:{port}/"),
            method: Some("GET".into()),
            headers: None,
            body_base64: None,
            timeout_ms: Some(3_000),
            vault_auth: None,
        },
        |_, _| async { Ok(vec![]) },
        |ev| match ev {
            SafeHttpStreamEvent::Headers { headers, .. } => {
                saw_bad_header = headers
                    .iter()
                    .any(|(k, _)| k.eq_ignore_ascii_case("x-bad-utf8"));
                Ok(())
            }
            SafeHttpStreamEvent::Chunk { .. } => Err("chunk emit failed".into()),
            _ => Ok(()),
        },
    )
    .await
    .expect_err("chunk emit error must abort");
    srv.await.unwrap();
    assert!(!saw_bad_header, "non-UTF8 header must be skipped");
    assert_eq!(err, "chunk emit failed");
}

#[test]
fn w3c7_safe_http_fetch_happy_path_unlocked() {
    let _serial = crate::tauri_test_harness::global_test_serial();
    const PROXY_KEYS: &[&str] = &[
        "HTTP_PROXY",
        "http_proxy",
        "HTTPS_PROXY",
        "https_proxy",
        "ALL_PROXY",
        "all_proxy",
    ];
    let saved: Vec<_> = PROXY_KEYS
        .iter()
        .map(|k| (*k, std::env::var_os(k)))
        .collect();
    for k in PROXY_KEYS {
        std::env::remove_var(k);
    }
    struct RestoreEnv(Vec<(&'static str, Option<std::ffi::OsString>)>);
    impl Drop for RestoreEnv {
        fn drop(&mut self) {
            for (k, v) in &self.0 {
                match v {
                    Some(val) => std::env::set_var(k, val),
                    None => std::env::remove_var(k),
                }
            }
        }
    }
    let _restore = RestoreEnv(saved);

    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .expect("build current_thread runtime");

    let (app, _win) = build_mock_app(|b| b.manage(SafeHttpState::default()));
    let state = app.state::<SafeHttpState>();
    let ended = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
    let ended_cb = std::sync::Arc::clone(&ended);
    let channel = tauri::ipc::Channel::new(move |msg| {
        if let tauri::ipc::InvokeResponseBody::Json(raw) = msg {
            if raw.contains("\"end\"") || raw.contains("End") {
                ended_cb.store(true, std::sync::atomic::Ordering::Release);
            }
        }
        Ok(())
    });

    rt.block_on(async move {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let srv = tokio::spawn(async move {
            let (mut s, _) = listener.accept().await.unwrap();
            let mut buf = [0u8; 512];
            let _ = s.read(&mut buf).await;
            let _ = s
                .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok")
                .await;
            let _ = s.shutdown().await;
        });

        let res = safe_http_fetch(
            state,
            SafeHttpRequest {
                request_id: "w3c7-ok".to_string(),
                url: format!("http://127.0.0.1:{port}/"),
                method: Some("GET".to_string()),
                headers: None,
                body_base64: None,
                timeout_ms: Some(3_000),
                vault_auth: None,
            },
            channel,
        )
        .await;
        srv.await.unwrap();
        assert!(res.is_ok(), "unexpected safe_http_fetch error: {res:?}");
    });
    assert!(ended.load(std::sync::atomic::Ordering::Acquire));
}

#[test]
fn w3c9_is_tun_fake_ip_v4_handles_v4_and_v6() {
    assert!(is_tun_fake_ip_v4("198.18.0.1".parse().unwrap()));
    assert!(is_tun_fake_ip_v4("198.19.255.254".parse().unwrap()));
    assert!(!is_tun_fake_ip_v4("198.20.0.1".parse().unwrap()));
    assert!(!is_tun_fake_ip_v4("10.0.0.1".parse().unwrap()));
    assert!(!is_tun_fake_ip_v4("::1".parse().unwrap()));
}

#[tokio::test]
async fn w4_air_gap_registry_cold_start_persist_and_commands() {
    let _serial = crate::tauri_test_harness::global_test_serial_async().await;
    let _air_gap = AirGapTestGuard::lock_async().await;

    // 1) register_active_state + set_air_gap_mode_enabled(true) aborts in-flight requests.
    let active_state = SafeHttpState::default();
    register_active_state(&active_state);
    let pending_task = tokio::spawn(async {
        tokio::time::sleep(std::time::Duration::from_secs(60)).await;
    });
    active_state.insert("req-airgap-abort".to_string(), pending_task.abort_handle());
    set_air_gap_mode_enabled(true);
    let join_err = pending_task
        .await
        .expect_err("enabling air-gap must abort registered active task");
    assert!(join_err.is_cancelled());

    let req_err = require_air_gap_disabled("cloud-cli")
        .expect_err("require_air_gap_disabled must fail when enabled");
    assert!(req_err.contains("[SEC-AIRGAP]"), "got: {req_err}");
    set_air_gap_mode_enabled(false);
    require_air_gap_disabled("cloud-cli").expect("disabled air-gap allows channel");

    // 2) set_air_gap_mode without configured config_path updates in-memory state cleanly.
    crate::air_gap::reset_config_path_for_test();
    let _ = crate::air_gap::set_air_gap_mode(true);

    // 3) init_air_gap_from_app_data_dir: fallback app-state.json, missing, valid true/false, corrupt, dir error.
    let dir = std::env::temp_dir().join(format!(
        "nb-safe-http-airgap-{}-{}",
        std::process::id(),
        uuid::Uuid::new_v4().simple()
    ));
    std::fs::create_dir_all(&dir).expect("mkdir");

    // Missing both -> false
    init_air_gap_from_app_data_dir(&dir);
    assert!(!is_air_gap_mode_enabled());

    // Fallback to app-state.json::offlineMode = true
    std::fs::write(dir.join("app-state.json"), r#"{"offlineMode": true}"#).expect("write state");
    init_air_gap_from_app_data_dir(&dir);
    assert!(is_air_gap_mode_enabled());

    // Persisted valid true & false via air_gap::set_air_gap_mode (writes air-gap.json)
    crate::air_gap::set_air_gap_mode(false).expect("persist false");
    init_air_gap_from_app_data_dir(&dir);
    assert!(!is_air_gap_mode_enabled());
    crate::air_gap::set_air_gap_mode(true).expect("persist true");
    init_air_gap_from_app_data_dir(&dir);
    assert!(is_air_gap_mode_enabled());

    // Corrupt air-gap.json -> fail-closed true
    set_air_gap_mode_enabled(false);
    std::fs::write(
        dir.join(crate::air_gap::AIR_GAP_CONFIG_FILENAME),
        "{not-valid-json",
    )
    .expect("write corrupt");
    init_air_gap_from_app_data_dir(&dir);
    assert!(is_air_gap_mode_enabled());

    // Non-NotFound read error (directory at state path) -> fail-closed true
    set_air_gap_mode_enabled(false);
    std::fs::remove_file(dir.join(crate::air_gap::AIR_GAP_CONFIG_FILENAME)).expect("rm corrupt");
    std::fs::create_dir_all(dir.join(crate::air_gap::AIR_GAP_CONFIG_FILENAME))
        .expect("mkdir state path");
    init_air_gap_from_app_data_dir(&dir);
    assert!(is_air_gap_mode_enabled());

    // Reset state path before testing commands.
    crate::air_gap::reset_config_path_for_test();
    set_air_gap_mode_enabled(false);

    // 4) set_air_gap_mode & get_air_gap_mode commands (unlocked with all 6 managed states, then locked after releasing global_test_serial).
    let (app, _win) = build_mock_app(|b| {
        b.manage(SafeHttpState::default())
            .manage(crate::commands::antigravity_acp::AntigravityAcpState::default())
            .manage(crate::commands::antigravity_subagent::AntigravitySubagentState::default())
            .manage(crate::commands::claude_cli::ClaudeCliState::default())
            .manage(crate::commands::codex_cli::CodexCliState::default())
            .manage(crate::commands::cursor_cli::CursorProxyState::default())
    });

    assert!(set_air_gap_mode(app.handle().clone(), true)
        .await
        .expect("enable air gap"));
    assert!(get_air_gap_mode().await.expect("get air gap true"));
    assert!(!set_air_gap_mode(app.handle().clone(), false)
        .await
        .expect("disable air gap"));
    assert!(!get_air_gap_mode().await.expect("get air gap false"));
    assert!(
        !set_air_gap_mode_with_handle::<tauri::test::MockRuntime>(None, false)
            .await
            .expect("set without handle")
    );

    let _ = std::fs::remove_dir_all(&dir);
    drop(_air_gap);
    drop(_serial);

    // Locked app check runs after dropping global_test_serial to avoid lock-order inversion with vault_test_serial.
    {
        let _locked = crate::app_lock::TestLockedAppGuard::locked_async().await;
        let lock_err = set_air_gap_mode(app.handle().clone(), true)
            .await
            .expect_err("locked app must reject set_air_gap_mode");
        assert!(
            lock_err.contains(crate::app_lock::APP_LOCK_LOCKED_ERR),
            "got: {lock_err}"
        );
    }
}
