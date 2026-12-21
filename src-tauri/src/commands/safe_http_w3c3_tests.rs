// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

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
