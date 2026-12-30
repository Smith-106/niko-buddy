// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use super::legacy_test_compat::{execute_safe_http_request, SafeHttpRequest};
use super::*;
use tokio::io::{AsyncReadExt, AsyncWriteExt};

#[tokio::test]
async fn w3c2_resolve_and_validate_addrs_covers_ssrf_and_port_fixup() {
    let public = validate_outbound_url_policy("https://example.com/api").unwrap();
    let empty_err = resolve_and_validate_addrs(&public, |_, _| async { Ok(vec![]) }).await;
    assert!(empty_err.unwrap_err().contains("empty addresses"));

    let rebind_err = resolve_and_validate_addrs(&public, |_, _| async {
        Ok(vec!["127.0.0.1:443".parse().unwrap()])
    })
    .await;
    assert!(rebind_err.unwrap_err().contains("DNS rebinding"));

    let ok_pinned = resolve_and_validate_addrs(&public, |_, _| async {
        Ok(vec![
            "93.184.216.34:0".parse().unwrap(),
            "93.184.216.34:443".parse().unwrap(),
        ])
    })
    .await
    .unwrap()
    .unwrap();
    assert_eq!(ok_pinned, vec!["93.184.216.34:443".parse().unwrap()]);

    let local = validate_outbound_url_policy("http://localhost:11434/v1").unwrap();
    let local_bad = resolve_and_validate_addrs(&local, |_, _| async {
        Ok(vec!["93.184.216.34:11434".parse().unwrap()])
    })
    .await;
    assert!(local_bad.unwrap_err().contains("disallowed IP"));
}

#[tokio::test]
async fn w3c2_execute_safe_http_streams_and_handles_redirects_and_errors() {
    let _serial = crate::tauri_test_harness::global_test_serial_async().await;
    // Ensure proxy env vars don't bypass direct-connect pinning during local loopback tests.
    let keys = [
        "HTTP_PROXY",
        "http_proxy",
        "HTTPS_PROXY",
        "https_proxy",
        "ALL_PROXY",
        "all_proxy",
    ];
    let saved: Vec<_> = keys.iter().map(|k| (*k, std::env::var_os(k))).collect();
    for k in keys {
        std::env::remove_var(k);
    }
    struct Restore(Vec<(&'static str, Option<std::ffi::OsString>)>);
    impl Drop for Restore {
        fn drop(&mut self) {
            for (k, v) in &self.0 {
                match v {
                    Some(val) => std::env::set_var(k, val),
                    None => std::env::remove_var(k),
                }
            }
        }
    }
    let _restore = Restore(saved);

    // Input validation errors before network
    let bad_b64 = SafeHttpRequest {
        request_id: "r1".into(),
        url: "http://127.0.0.1:9/".into(),
        method: Some("POST".into()),
        headers: None,
        body_base64: Some("!!!not-base64!!!".into()),
        timeout_ms: Some(1000),
        vault_auth: None,
    };
    assert!(
        execute_safe_http_request(bad_b64, |_, _| async { Ok(vec![]) }, |_| Ok(()))
            .await
            .is_err()
    );

    let bad_method = SafeHttpRequest {
        request_id: "r2".into(),
        url: "http://127.0.0.1:9/".into(),
        method: Some("BAD METHOD".into()),
        headers: None,
        body_base64: None,
        timeout_ms: Some(1000),
        vault_auth: None,
    };
    assert!(
        execute_safe_http_request(bad_method, |_, _| async { Ok(vec![]) }, |_| Ok(()))
            .await
            .is_err()
    );

    let bad_hdr = SafeHttpRequest {
        request_id: "r3".into(),
        url: "http://127.0.0.1:9/".into(),
        method: Some("GET".into()),
        headers: Some(vec![("Bad Header".into(), "v".into())]),
        body_base64: None,
        timeout_ms: Some(1000),
        vault_auth: None,
    };
    assert!(
        execute_safe_http_request(bad_hdr, |_, _| async { Ok(vec![]) }, |_| Ok(()))
            .await
            .is_err()
    );

    // Local mock server: 302 redirect (POST->GET) -> 200 chunked streaming
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let srv = tokio::spawn(async move {
        // Hop 1: 302 redirect to /final
        let (mut s1, _) = listener.accept().await.unwrap();
        let mut buf = [0u8; 2048];
        let _ = s1.read(&mut buf).await;
        let _ = s1
            .write_all(b"HTTP/1.1 302 Found\r\nLocation: /final\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
            .await;
        let _ = s1.shutdown().await;

        // Hop 2: 200 OK body
        let (mut s2, _) = listener.accept().await.unwrap();
        let n = s2.read(&mut buf).await.unwrap_or(0);
        let req2 = String::from_utf8_lossy(&buf[..n]).to_string();
        assert!(
            req2.starts_with("GET /final "),
            "expected POST->GET downgrade, got: {req2}"
        );
        let _ = s2
            .write_all(b"HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\nContent-Length: 5\r\nConnection: close\r\n\r\nhello")
            .await;
        let _ = s2.shutdown().await;
    });

    let mut events = Vec::new();
    let req = SafeHttpRequest {
        request_id: "r4".into(),
        url: format!("http://127.0.0.1:{port}/start"),
        method: Some("POST".into()),
        headers: Some(vec![
            ("".into(), "ignored".into()),
            ("Content-Type".into(), "text/plain".into()),
        ]),
        body_base64: Some(base64::engine::general_purpose::STANDARD.encode(b"body")),
        timeout_ms: Some(5000),
        vault_auth: None,
    };
    execute_safe_http_request(
        req,
        |_, _| async { Ok(vec![]) },
        |ev| {
            events.push(ev);
            Ok(())
        },
    )
    .await
    .expect("redirect + stream ok");
    srv.await.unwrap();
    assert!(matches!(
        events.first(),
        Some(SafeHttpStreamEvent::Headers { status: 200, .. })
    ));
    assert!(matches!(events.last(), Some(SafeHttpStreamEvent::End)));

    // Too many redirects
    let loop_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let loop_port = loop_listener.local_addr().unwrap().port();
    let loop_srv = tokio::spawn(async move {
        for _ in 0..=MAX_REDIRECT_HOPS + 1 {
            let Ok((mut s, _)) = loop_listener.accept().await else {
                break;
            };
            let mut buf = [0u8; 1024];
            let _ = s.read(&mut buf).await;
            let _ = s
                .write_all(b"HTTP/1.1 302 Found\r\nLocation: /loop\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
                .await;
            let _ = s.shutdown().await;
        }
    });
    let loop_req = SafeHttpRequest {
        request_id: "r5".into(),
        url: format!("http://127.0.0.1:{loop_port}/loop"),
        method: Some("GET".into()),
        headers: None,
        body_base64: None,
        timeout_ms: Some(5000),
        vault_auth: None,
    };
    let err = execute_safe_http_request(loop_req, |_, _| async { Ok(vec![]) }, |_| Ok(()))
        .await
        .unwrap_err();
    assert!(err.contains("Too many redirects"), "got: {err}");
    loop_srv.abort();

    // Invalid redirect Location & non-UTF8 Location
    let bad_loc_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let bad_loc_port = bad_loc_listener.local_addr().unwrap().port();
    let bad_loc_srv = tokio::spawn(async move {
        let (mut s1, _) = bad_loc_listener.accept().await.unwrap();
        let mut buf = [0u8; 1024];
        let _ = s1.read(&mut buf).await;
        let _ = s1
            .write_all(b"HTTP/1.1 302 Found\r\nLocation: \xff\xfe\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
            .await;
        let _ = s1.shutdown().await;

        let (mut s2, _) = bad_loc_listener.accept().await.unwrap();
        let _ = s2.read(&mut buf).await;
        let _ = s2
            .write_all(b"HTTP/1.1 302 Found\r\nLocation: http://[::invalid\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
            .await;
        let _ = s2.shutdown().await;
    });
    for rid in ["r6", "r7"] {
        let req = SafeHttpRequest {
            request_id: rid.into(),
            url: format!("http://127.0.0.1:{bad_loc_port}/"),
            method: Some("GET".into()),
            headers: None,
            body_base64: None,
            timeout_ms: Some(5000),
            vault_auth: None,
        };
        assert!(
            execute_safe_http_request(req, |_, _| async { Ok(vec![]) }, |_| Ok(()))
                .await
                .is_err()
        );
    }
    bad_loc_srv.abort();

    // State cancel on missing id returns false
    let state = SafeHttpState::default();
    assert!(!state.cancel("missing"));
    state.stop_sync();
}
