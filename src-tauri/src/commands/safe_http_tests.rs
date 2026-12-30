use super::*;
use crate::tauri_test_harness::{
    build_mock_app, global_test_serial, global_test_serial_async, invoke_ipc_json,
};
use std::net::{Ipv4Addr, Ipv6Addr};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;

struct EnvVarGuard {
    saved: Vec<(&'static str, Option<String>)>,
}

impl EnvVarGuard {
    fn clear(vars: &[&'static str]) -> Self {
        let mut saved = Vec::with_capacity(vars.len());
        for &k in vars {
            saved.push((k, std::env::var(k).ok()));
            std::env::remove_var(k);
        }
        Self { saved }
    }
}

impl Drop for EnvVarGuard {
    fn drop(&mut self) {
        for (k, v) in self.saved.drain(..) {
            if let Some(val) = v {
                std::env::set_var(k, val);
            } else {
                std::env::remove_var(k);
            }
        }
    }
}

struct AppLockRestoreGuard(bool);

impl Drop for AppLockRestoreGuard {
    fn drop(&mut self) {
        crate::app_lock::__set_unlocked_for_test(self.0);
    }
}

const PROXY_ENV_VARS: &[&str] = &[
    "HTTPS_PROXY",
    "https_proxy",
    "HTTP_PROXY",
    "http_proxy",
    "ALL_PROXY",
    "all_proxy",
    "NO_PROXY",
    "no_proxy",
];

#[test]
fn policy_blocks_private_https_and_allows_ll1_local_http() {
    assert!(validate_outbound_url_policy("https://api.openai.com/v1/chat").is_ok());
    assert!(validate_outbound_url_policy("http://127.0.0.1:11434/api/chat").is_ok());
    assert!(validate_outbound_url_policy("http://localhost:11434/v1/models").is_ok());
    assert!(validate_outbound_url_policy("http://192.168.1.20:8080/v1").is_ok());
    assert!(validate_outbound_url_policy("http://10.0.0.5:8080/v1").is_ok());
    assert!(validate_outbound_url_policy("http://172.16.0.10:8080/v1").is_ok());
    assert!(validate_outbound_url_policy("http://[::1]:11434/v1").is_ok());
    assert!(validate_outbound_url_policy("http://box.local:8080/v1").is_ok());
    assert!(validate_outbound_url_policy("https://1.1.1.1/dns-query").is_ok());

    for bad in [
        "http://example.com/v1",
        "http://169.254.169.254/latest/meta-data",
        "https://127.0.0.1/admin",
        "https://10.0.0.1/secret",
        "https://metadata.google.internal/",
        "https://user:pass@api.example.com/",
        "file:///etc/passwd",
        "not a url at all",
        "data:text/plain,hello",
    ] {
        assert!(
            validate_outbound_url_policy(bad).is_err(),
            "expected blocked URL: {bad}"
        );
    }
}

#[test]
fn host_ip_and_local_helpers_cover_variants() {
    assert!(is_local_http_hostname("localhost"));
    assert!(is_local_http_hostname("[::1]"));
    assert!(is_local_http_hostname("::1"));
    assert!(is_local_http_hostname("ollama.local."));
    assert!(is_local_http_hostname("10.1.2.3"));
    assert!(is_local_http_hostname("172.16.5.6"));
    assert!(is_local_http_hostname("172.31.255.254"));
    assert!(!is_local_http_hostname("172.32.0.1"));
    assert!(is_local_http_hostname("192.168.0.1"));
    assert!(!is_local_http_hostname("example.com"));

    assert!(is_allowed_local_http_ip(IpAddr::V4(Ipv4Addr::new(
        127, 0, 0, 1
    ))));
    assert!(is_allowed_local_http_ip(IpAddr::V4(Ipv4Addr::new(
        10, 2, 3, 4
    ))));
    assert!(is_allowed_local_http_ip(IpAddr::V4(Ipv4Addr::new(
        172, 20, 0, 1
    ))));
    assert!(is_allowed_local_http_ip(IpAddr::V4(Ipv4Addr::new(
        192, 168, 1, 1
    ))));
    assert!(is_allowed_local_http_ip(IpAddr::V6(Ipv6Addr::LOCALHOST)));
    assert!(!is_allowed_local_http_ip(IpAddr::V4(Ipv4Addr::new(
        8, 8, 8, 8
    ))));
    assert!(!is_allowed_local_http_ip(IpAddr::V6(Ipv6Addr::new(
        0x2001, 0xdb8, 0, 0, 0, 0, 0, 1
    ))));

    assert_eq!(
        parse_host_ip("[::1%lo0]"),
        Some(IpAddr::V6(Ipv6Addr::LOCALHOST))
    );
    assert_eq!(
        parse_host_ip("[fe80::1%eth0]"),
        Some(IpAddr::V6(Ipv6Addr::new(0xfe80, 0, 0, 0, 0, 0, 0, 1)))
    );
    assert_eq!(parse_host_ip("[not-an-ip]"), None);
    assert_eq!(
        parse_host_ip("1.1.1.1."),
        Some(IpAddr::V4(Ipv4Addr::new(1, 1, 1, 1)))
    );
    assert_eq!(parse_host_ip("api.example.com"), None);

    let a = reqwest::Url::parse("https://api.example.com/a").unwrap();
    let b = reqwest::Url::parse("https://API.EXAMPLE.COM:443/b").unwrap();
    let c = reqwest::Url::parse("https://api.example.com:8443/b").unwrap();
    let d = reqwest::Url::parse("http://api.example.com/a").unwrap();
    let e = reqwest::Url::parse("https://other.example.com/a").unwrap();
    assert!(!is_cross_origin(&a, &b));
    assert!(is_cross_origin(&a, &c));
    assert!(is_cross_origin(&a, &d));
    assert!(is_cross_origin(&a, &e));
}

#[test]
fn proxy_env_detection_and_hop_client_options() {
    let _serial = global_test_serial();
    let _env = EnvVarGuard::clear(PROXY_ENV_VARS);
    assert!(!has_configured_proxy_for_scheme("https"));
    assert!(!has_configured_proxy_for_scheme("http"));

    std::env::set_var("HTTPS_PROXY", "http://127.0.0.1:8888");
    assert!(has_configured_proxy_for_scheme("https"));
    assert!(!has_configured_proxy_for_scheme("http"));
    std::env::remove_var("HTTPS_PROXY");

    std::env::set_var("HTTP_PROXY", "http://127.0.0.1:8888");
    assert!(has_configured_proxy_for_scheme("http"));
    assert!(!has_configured_proxy_for_scheme("https"));

    let _env_clear = EnvVarGuard::clear(PROXY_ENV_VARS);
    let validated = validate_outbound_url_policy("https://api.openai.com./v1/chat").unwrap();
    let pinned = [SocketAddr::new(IpAddr::V4(Ipv4Addr::new(1, 1, 1, 1)), 443)];
    assert!(build_hop_client(&validated, Some(&pinned), Some(0)).is_ok());
    assert!(build_hop_client(&validated, Some(&pinned), Some(5_000)).is_ok());
    assert!(build_hop_client(&validated, None, None).is_ok());
}

#[tokio::test]
async fn dns_rebinding_to_private_or_metadata_ip_is_blocked() {
    let validated =
        validate_outbound_url_policy("https://rebind.attacker.example/v1/chat").unwrap();
    for bad_ip in [
        IpAddr::V4(Ipv4Addr::new(127, 0, 0, 1)),
        IpAddr::V4(Ipv4Addr::new(169, 254, 169, 254)),
        IpAddr::V4(Ipv4Addr::new(10, 0, 0, 5)),
        IpAddr::V4(Ipv4Addr::new(100, 64, 0, 1)),
        IpAddr::V6(Ipv6Addr::LOCALHOST),
    ] {
        let err = resolve_and_validate_addrs(&validated, |_, port| async move {
            Ok(vec![SocketAddr::new(bad_ip, port)])
        })
        .await
        .expect_err("must reject private resolved IP");
        assert!(err.contains("DNS rebinding SSRF prevention"), "got: {err}");
    }

    // IP literal skips DNS resolver
    let ip_validated = validate_outbound_url_policy("https://1.1.1.1/").unwrap();
    assert_eq!(
        resolve_and_validate_addrs(&ip_validated, |_, _| async {
            Err("should not be called".into())
        })
        .await
        .unwrap(),
        None
    );

    // Resolver error & empty results propagate cleanly
    let err_res =
        resolve_and_validate_addrs(&validated, |_, _| async { Err("boom resolver".into()) })
            .await
            .unwrap_err();
    assert!(err_res.contains("boom resolver"));

    let err_empty = resolve_and_validate_addrs(&validated, |_, _| async { Ok(vec![]) })
        .await
        .unwrap_err();
    assert!(err_empty.contains("empty addresses"));

    // Port 0 fixup + dedup
    let ok = resolve_and_validate_addrs(&validated, |_, _| async {
        Ok(vec![
            SocketAddr::new(IpAddr::V4(Ipv4Addr::new(1, 1, 1, 1)), 0),
            SocketAddr::new(IpAddr::V4(Ipv4Addr::new(1, 1, 1, 1)), 443),
        ])
    })
    .await
    .unwrap()
    .unwrap();
    assert_eq!(
        ok,
        vec![SocketAddr::new(IpAddr::V4(Ipv4Addr::new(1, 1, 1, 1)), 443)]
    );
}

#[tokio::test]
async fn local_http_domain_cannot_resolve_to_metadata_or_public_ip() {
    let validated = validate_outbound_url_policy("http://ollama.local:11434/api/tags").unwrap();
    assert!(validated.is_local_http);
    let err = resolve_and_validate_addrs(&validated, |_, port| async move {
        Ok(vec![SocketAddr::new(
            IpAddr::V4(Ipv4Addr::new(169, 254, 169, 254)),
            port,
        )])
    })
    .await
    .expect_err("must reject metadata IP for .local");
    assert!(err.contains("disallowed IP"), "got: {err}");

    let ok = resolve_and_validate_addrs(&validated, |_, port| async move {
        Ok(vec![SocketAddr::new(
            IpAddr::V4(Ipv4Addr::new(192, 168, 1, 55)),
            port,
        )])
    })
    .await
    .expect("RFC 1918 IP allowed for .local HTTP");
    assert_eq!(ok.unwrap().len(), 1);
}

#[test]
fn cross_origin_redirect_strips_auth_and_cookie_headers() {
    let headers = vec![
        ("Authorization".into(), "Bearer secret".into()),
        ("Proxy-Authorization".into(), "Basic xyz".into()),
        ("Cookie".into(), "sid=1".into()),
        ("Content-Type".into(), "application/json".into()),
        ("X-Trace".into(), "keep".into()),
    ];
    let stripped = prepare_redirect_headers(&headers, true, true);
    assert_eq!(stripped, vec![("X-Trace".into(), "keep".into())]);

    let same_origin = prepare_redirect_headers(&headers, false, false);
    assert_eq!(same_origin.len(), 5);
}

#[test]
fn safe_http_state_insert_replace_remove_cancel_and_stop_sync() {
    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_time()
        .build()
        .unwrap();
    rt.block_on(async {
        let state = SafeHttpState::default();
        let t1 = tokio::spawn(async {
            tokio::time::sleep(Duration::from_secs(60)).await;
        });
        let t2 = tokio::spawn(async {
            tokio::time::sleep(Duration::from_secs(60)).await;
        });
        let t3 = tokio::spawn(async {
            tokio::time::sleep(Duration::from_secs(60)).await;
        });
        let seq1 = state.insert("dup".into(), t1.abort_handle());
        let seq2 = state.insert("dup".into(), t2.abort_handle());
        assert_ne!(seq1, seq2);
        assert!(t1.await.unwrap_err().is_cancelled());

        // Stale seq from superseded request must NOT remove newer concurrent request entry.
        state.remove("dup", seq1);
        assert!(!state.cancel("missing"));
        assert!(state.cancel("dup"));
        assert!(t2.await.unwrap_err().is_cancelled());

        let seq3 = state.insert("rem".into(), t3.abort_handle());
        state.remove("rem", seq3);
        assert!(!state.cancel("rem"));
        t3.abort();

        let t4 = tokio::spawn(async {
            tokio::time::sleep(Duration::from_secs(60)).await;
        });
        let _seq4 = state.insert("stop".into(), t4.abort_handle());
        state.stop_sync();
        assert!(t4.await.unwrap_err().is_cancelled());
    });
}

#[test]
fn request_and_event_types_exercise_debug_clone_and_serde() {
    let req: SafeHttpRequest = serde_json::from_value(serde_json::json!({
        "requestId": "r1",
        "url": "http://127.0.0.1:8080/x",
        "method": "POST",
        "headers": [["X-A", "1"]],
        "bodyBase64": "aGVsbG8=",
        "timeoutMs": 1234
    }))
    .unwrap();
    let req_clone = req.clone();
    assert!(format!("{req_clone:?}").contains("r1"));

    let validated = validate_outbound_url_policy("http://127.0.0.1:8080/x").unwrap();
    let v2 = validated.clone();
    assert_eq!(validated, v2);
    assert!(format!("{v2:?}").contains("127.0.0.1"));

    for ev in [
        SafeHttpStreamEvent::Headers {
            status: 200,
            status_text: "OK".into(),
            final_url: "http://127.0.0.1/".into(),
            headers: vec![("k".into(), "v".into())],
        },
        SafeHttpStreamEvent::Chunk {
            data_base64: "YQ==".into(),
        },
        SafeHttpStreamEvent::End,
        SafeHttpStreamEvent::Error {
            message: "err".into(),
        },
    ] {
        let ev2 = ev.clone();
        assert!(!format!("{ev2:?}").is_empty());
        assert!(serde_json::to_string(&ev2).is_ok());
    }
}

#[tokio::test]
async fn streams_chunks_over_local_loopback_http() {
    let _serial = global_test_serial_async().await;
    let _env = EnvVarGuard::clear(PROXY_ENV_VARS);
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let server = tokio::spawn(async move {
        let (mut sock, _) = listener.accept().await.unwrap();
        let mut req_buf = [0u8; 1024];
        let _ = sock.read(&mut req_buf).await;
        let resp = "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nContent-Length: 11\r\nConnection: close\r\n\r\ndata: hello";
        sock.write_all(resp.as_bytes()).await.unwrap();
    });

    let mut events = Vec::new();
    execute_safe_http_request(
        SafeHttpRequest {
            request_id: "req-1".into(),
            url: format!("http://127.0.0.1:{}/stream", addr.port()),
            method: Some("GET".into()),
            headers: None,
            body_base64: None,
            timeout_ms: Some(5_000),
            connect_timeout_ms: None,
            vault_auth: None,
            redirect: None,
        },
        |_, _| async { Ok(vec![]) },
        |ev| {
            events.push(ev);
            Ok(())
        },
    )
    .await
    .expect("loopback stream should succeed");

    server.await.unwrap();
    assert!(matches!(
        events.first(),
        Some(SafeHttpStreamEvent::Headers { status: 200, .. })
    ));
    assert!(matches!(events.last(), Some(SafeHttpStreamEvent::End)));
    let combined: Vec<u8> = events
        .iter()
        .filter_map(|e| match e {
            SafeHttpStreamEvent::Chunk { data_base64 } => base64::engine::general_purpose::STANDARD
                .decode(data_base64)
                .ok(),
            _ => None,
        })
        .flatten()
        .collect();
    assert_eq!(String::from_utf8(combined).unwrap(), "data: hello");
}

#[tokio::test]
async fn execute_safe_http_request_covers_input_validation_and_body_errors() {
    let _serial = global_test_serial_async().await;
    let _env = EnvVarGuard::clear(PROXY_ENV_VARS);

    // Invalid base64
    let err = execute_safe_http_request(
        SafeHttpRequest {
            request_id: "b64".into(),
            url: "http://127.0.0.1:9/".into(),
            method: Some("POST".into()),
            headers: None,
            body_base64: Some("!!!not-base64!!!".into()),
            timeout_ms: None,
            connect_timeout_ms: None,
            vault_auth: None,
            redirect: None,
        },
        |_, _| async { Ok(vec![]) },
        |_| Ok(()),
    )
    .await
    .unwrap_err();
    assert!(err.contains("Invalid base64 request body"), "got: {err}");

    // Invalid HTTP method
    let err = execute_safe_http_request(
        SafeHttpRequest {
            request_id: "meth".into(),
            url: "http://127.0.0.1:9/".into(),
            method: Some("BAD METHOD".into()),
            headers: None,
            body_base64: None,
            timeout_ms: None,
            connect_timeout_ms: None,
            vault_auth: None,
            redirect: None,
        },
        |_, _| async { Ok(vec![]) },
        |_| Ok(()),
    )
    .await
    .unwrap_err();
    assert!(err.contains("Invalid HTTP method"), "got: {err}");

    // Invalid header name
    let err = execute_safe_http_request(
        SafeHttpRequest {
            request_id: "hn".into(),
            url: "http://127.0.0.1:9/".into(),
            method: Some("GET".into()),
            headers: Some(vec![
                ("   ".into(), "skip".into()),
                ("bad header".into(), "v".into()),
            ]),
            body_base64: None,
            timeout_ms: None,
            connect_timeout_ms: None,
            vault_auth: None,
            redirect: None,
        },
        |_, _| async { Ok(vec![]) },
        |_| Ok(()),
    )
    .await
    .unwrap_err();
    assert!(err.contains("Invalid header name"), "got: {err}");

    // Invalid header value
    let err = execute_safe_http_request(
        SafeHttpRequest {
            request_id: "hv".into(),
            url: "http://127.0.0.1:9/".into(),
            method: Some("GET".into()),
            headers: Some(vec![("X-Test".into(), "bad\r\nvalue".into())]),
            body_base64: None,
            timeout_ms: None,
            connect_timeout_ms: None,
            vault_auth: None,
            redirect: None,
        },
        |_, _| async { Ok(vec![]) },
        |_| Ok(()),
    )
    .await
    .unwrap_err();
    assert!(err.contains("Invalid header value"), "got: {err}");

    // Connection refused send error
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let closed_port = listener.local_addr().unwrap().port();
    drop(listener);
    let err = execute_safe_http_request(
        SafeHttpRequest {
            request_id: "conn".into(),
            url: format!("http://127.0.0.1:{closed_port}/"),
            method: Some("POST".into()),
            headers: Some(vec![
                ("   ".into(), "ignored".into()),
                ("X-Ok".into(), "1".into()),
            ]),
            body_base64: Some(base64::engine::general_purpose::STANDARD.encode(b"payload")),
            timeout_ms: Some(2_000),
            connect_timeout_ms: None,
            vault_auth: None,
            redirect: None,
        },
        |_, _| async { Ok(vec![]) },
        |_| Ok(()),
    )
    .await
    .unwrap_err();
    assert!(err.contains("error sending request for url"), "got: {err}");
}

#[tokio::test]
async fn execute_safe_http_request_covers_redirects_and_emit_and_body_errors() {
    let _serial = global_test_serial_async().await;
    let _env = EnvVarGuard::clear(PROXY_ENV_VARS);

    // 1) POST -> 302 redirect downgrades to GET, strips auth cross-port, succeeds
    let target = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let target_port = target.local_addr().unwrap().port();
    let redirector = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let redir_port = redirector.local_addr().unwrap().port();

    let t_srv = tokio::spawn(async move {
        let (mut s, _) = target.accept().await.unwrap();
        let mut buf = [0u8; 2048];
        let n = s.read(&mut buf).await.unwrap();
        let req_text = String::from_utf8_lossy(&buf[..n]).to_string();
        assert!(req_text.starts_with("GET /final "), "got: {req_text}");
        assert!(!req_text.to_ascii_lowercase().contains("authorization:"));
        s.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok")
            .await
            .unwrap();
    });
    let r_srv = tokio::spawn(async move {
        let (mut s, _) = redirector.accept().await.unwrap();
        let mut buf = [0u8; 2048];
        let _ = s.read(&mut buf).await;
        let resp = format!(
            "HTTP/1.1 302 Found\r\nLocation: http://127.0.0.1:{target_port}/final\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
        );
        s.write_all(resp.as_bytes()).await.unwrap();
    });

    let mut evs = Vec::new();
    execute_safe_http_request(
        SafeHttpRequest {
            request_id: "redir-ok".into(),
            url: format!("http://127.0.0.1:{redir_port}/start"),
            method: Some("POST".into()),
            headers: Some(vec![
                ("Authorization".into(), "Bearer s".into()),
                ("Content-Type".into(), "application/json".into()),
            ]),
            body_base64: Some(base64::engine::general_purpose::STANDARD.encode(b"{}")),
            timeout_ms: Some(5_000),
            connect_timeout_ms: None,
            vault_auth: None,
            redirect: None,
        },
        |_, _| async { Ok(vec![]) },
        |ev| {
            evs.push(ev);
            Ok(())
        },
    )
    .await
    .unwrap();
    t_srv.await.unwrap();
    r_srv.await.unwrap();
    assert!(matches!(evs.last(), Some(SafeHttpStreamEvent::End)));

    // 2) Redirect loop > MAX_REDIRECT_HOPS
    let loop_srv_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let loop_port = loop_srv_listener.local_addr().unwrap().port();
    let loop_srv = tokio::spawn(async move {
        for _ in 0..=MAX_REDIRECT_HOPS {
            let (mut s, _) = loop_srv_listener.accept().await.unwrap();
            let mut buf = [0u8; 1024];
            let _ = s.read(&mut buf).await;
            s.write_all(b"HTTP/1.1 307 Temporary Redirect\r\nLocation: /again\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
                .await
                .unwrap();
        }
    });
    let err = execute_safe_http_request(
        SafeHttpRequest {
            request_id: "loop".into(),
            url: format!("http://127.0.0.1:{loop_port}/again"),
            method: Some("GET".into()),
            headers: None,
            body_base64: None,
            timeout_ms: Some(5_000),
            connect_timeout_ms: None,
            vault_auth: None,
            redirect: None,
        },
        |_, _| async { Ok(vec![]) },
        |_| Ok(()),
    )
    .await
    .unwrap_err();
    loop_srv.await.unwrap();
    assert!(err.contains("Too many redirects"), "got: {err}");

    // 3) Non-UTF8 Location header
    let bad_loc = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let bad_loc_port = bad_loc.local_addr().unwrap().port();
    let bad_loc_srv = tokio::spawn(async move {
        let (mut s, _) = bad_loc.accept().await.unwrap();
        let mut buf = [0u8; 1024];
        let _ = s.read(&mut buf).await;
        s.write_all(b"HTTP/1.1 301 Moved Permanently\r\nLocation: /\xff\xfe\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
            .await
            .unwrap();
    });
    let err = execute_safe_http_request(
        SafeHttpRequest {
            request_id: "nonutf8".into(),
            url: format!("http://127.0.0.1:{bad_loc_port}/x"),
            method: Some("GET".into()),
            headers: None,
            body_base64: None,
            timeout_ms: Some(5_000),
            connect_timeout_ms: None,
            vault_auth: None,
            redirect: None,
        },
        |_, _| async { Ok(vec![]) },
        |_| Ok(()),
    )
    .await
    .unwrap_err();
    bad_loc_srv.await.unwrap();
    assert!(err.contains("non-UTF8 redirect Location"), "got: {err}");

    // 4) Invalid redirect Location
    let inv_loc = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let inv_loc_port = inv_loc.local_addr().unwrap().port();
    let inv_loc_srv = tokio::spawn(async move {
        let (mut s, _) = inv_loc.accept().await.unwrap();
        let mut buf = [0u8; 1024];
        let _ = s.read(&mut buf).await;
        s.write_all(b"HTTP/1.1 303 See Other\r\nLocation: http://[::invalid\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
            .await
            .unwrap();
    });
    let err = execute_safe_http_request(
        SafeHttpRequest {
            request_id: "invloc".into(),
            url: format!("http://127.0.0.1:{inv_loc_port}/x"),
            method: Some("GET".into()),
            headers: None,
            body_base64: None,
            timeout_ms: Some(5_000),
            connect_timeout_ms: None,
            vault_auth: None,
            redirect: None,
        },
        |_, _| async { Ok(vec![]) },
        |_| Ok(()),
    )
    .await
    .unwrap_err();
    inv_loc_srv.await.unwrap();
    assert!(err.contains("Invalid redirect Location"), "got: {err}");

    // 5) Emit error stops streaming
    let emit_err_l = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let emit_err_port = emit_err_l.local_addr().unwrap().port();
    let emit_srv = tokio::spawn(async move {
        let (mut s, _) = emit_err_l.accept().await.unwrap();
        let mut buf = [0u8; 1024];
        let _ = s.read(&mut buf).await;
        s.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nhi")
            .await
            .unwrap();
    });
    let err = execute_safe_http_request(
        SafeHttpRequest {
            request_id: "emit-err".into(),
            url: format!("http://127.0.0.1:{emit_err_port}/x"),
            method: Some("GET".into()),
            headers: None,
            body_base64: None,
            timeout_ms: Some(5_000),
            connect_timeout_ms: None,
            vault_auth: None,
            redirect: None,
        },
        |_, _| async { Ok(vec![]) },
        |_| Err("channel dead".into()),
    )
    .await
    .unwrap_err();
    emit_srv.await.unwrap();
    assert_eq!(err, "channel dead");

    // 6) Truncated body produces read error
    let trunc_l = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let trunc_port = trunc_l.local_addr().unwrap().port();
    let trunc_srv = tokio::spawn(async move {
        let (mut s, _) = trunc_l.accept().await.unwrap();
        let mut buf = [0u8; 1024];
        let _ = s.read(&mut buf).await;
        s.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 100\r\nConnection: close\r\n\r\nabc")
            .await
            .unwrap();
        let _ = s.shutdown().await;
    });
    let err = execute_safe_http_request(
        SafeHttpRequest {
            request_id: "trunc".into(),
            url: format!("http://127.0.0.1:{trunc_port}/x"),
            method: Some("GET".into()),
            headers: None,
            body_base64: None,
            timeout_ms: Some(5_000),
            connect_timeout_ms: None,
            vault_auth: None,
            redirect: None,
        },
        |_, _| async { Ok(vec![]) },
        |_| Ok(()),
    )
    .await
    .unwrap_err();
    trunc_srv.await.unwrap();
    assert!(
        err.contains("network error reading response body"),
        "got: {err}"
    );
}

#[test]
fn mock_runtime_ipc_covers_safe_http_fetch_and_cancel() {
    let _serial = global_test_serial();
    let _lock_guard = AppLockRestoreGuard(true);
    let _env = EnvVarGuard::clear(PROXY_ENV_VARS);

    let (_app, win) = build_mock_app(|b| {
        b.manage(SafeHttpState::default())
            .invoke_handler(tauri::generate_handler![safe_http_fetch, safe_http_cancel])
    });

    // 1) Locked rejection
    crate::app_lock::__set_unlocked_for_test(false);
    let locked_err = invoke_ipc_json(
        &win,
        "safe_http_fetch",
        serde_json::json!({
            "req": {
                "requestId": "locked-1",
                "url": "http://127.0.0.1:9/"
            },
            "onEvent": "__CHANNEL__:1"
        }),
    )
    .unwrap_err();
    assert!(!locked_err.is_null());
    crate::app_lock::__set_unlocked_for_test(true);

    // 2) safe_http_cancel returns false when missing
    let cancelled = invoke_ipc_json(
        &win,
        "safe_http_cancel",
        serde_json::json!({ "requestId": "missing-id" }),
    )
    .expect("cancel missing should succeed");
    assert_eq!(cancelled, serde_json::json!(false));

    // 3) safe_http_fetch error path emits Error event and returns Err
    let err = invoke_ipc_json(
        &win,
        "safe_http_fetch",
        serde_json::json!({
            "req": {
                "requestId": "blocked-1",
                "url": "http://example.com/blocked"
            },
            "onEvent": "__CHANNEL__:2"
        }),
    )
    .unwrap_err();
    assert!(err.to_string().contains("SEC-02"), "got: {err}");

    // 4) safe_http_fetch against loopback server exercises spawn/send/emit/cleanup
    let (port, server_thread) = {
        let std_listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = std_listener.local_addr().unwrap().port();
        let handle = std::thread::spawn(move || {
            use std::io::{Read, Write};
            if let Ok((mut stream, _)) = std_listener.accept() {
                let mut buf = [0u8; 1024];
                let _ = stream.read(&mut buf);
                let _ = stream.write_all(
                    b"HTTP/1.1 200 OK\r\nContent-Length: 4\r\nConnection: close\r\n\r\npong",
                );
            }
        });
        (port, handle)
    };

    // On MockRuntime, Channel::__CHANNEL__:N invokes a stub callback; whether send succeeds or fails,
    // the full command lifecycle (spawn, request, headers, emit, cleanup) runs end-to-end.
    let _res = invoke_ipc_json(
        &win,
        "safe_http_fetch",
        serde_json::json!({
            "req": {
                "requestId": "ok-1",
                "url": format!("http://127.0.0.1:{port}/ping"),
                "method": "GET",
                "timeoutMs": 5000
            },
            "onEvent": "__CHANNEL__:3"
        }),
    );
    let _ = server_thread.join();

    // 5) safe_http_fetch cancellation via safe_http_cancel hits join_err.is_cancelled()
    let std_slow = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let slow_port = std_slow.local_addr().unwrap().port();
    let (accepted_tx, accepted_rx) = std::sync::mpsc::channel();
    let (release_tx, release_rx) = std::sync::mpsc::channel();
    let slow_srv = std::thread::spawn(move || {
        use std::io::Read;
        if let Ok((mut stream, _)) = std_slow.accept() {
            let mut buf = [0u8; 512];
            let _ = stream.read(&mut buf);
            let _ = accepted_tx.send(());
            let _ = release_rx.recv_timeout(std::time::Duration::from_secs(5));
        }
    });
    let win_clone = win.clone();
    let fetch_thread = std::thread::spawn(move || {
        invoke_ipc_json(
            &win_clone,
            "safe_http_fetch",
            serde_json::json!({
                "req": {
                    "requestId": "cancel-me",
                    "url": format!("http://127.0.0.1:{slow_port}/slow"),
                    "method": "GET",
                    "timeoutMs": 10000
                },
                "onEvent": "__CHANNEL__:4"
            }),
        )
    });
    let _ = accepted_rx.recv_timeout(std::time::Duration::from_secs(3));
    let cancel_res = invoke_ipc_json(
        &win,
        "safe_http_cancel",
        serde_json::json!({ "requestId": "cancel-me" }),
    )
    .expect("cancel call should succeed");
    assert_eq!(cancel_res, serde_json::json!(true));
    let fetch_res = fetch_thread.join().unwrap();
    let _ = release_tx.send(());
    let _ = slow_srv.join();
    let fetch_err = fetch_res.unwrap_err().to_string();
    assert!(
        fetch_err.contains("AbortError: request cancelled"),
        "expected cancelled error, got: {fetch_err}"
    );
}

#[tokio::test]
async fn execute_safe_http_request_covers_proxy_and_redirect_guards() {
    let _serial = global_test_serial_async().await;
    let _env = EnvVarGuard::clear(PROXY_ENV_VARS);

    // 1) Configured proxy skips DNS pinning (line 399) and fails fast on closed local proxy
    let closed_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let closed_port = closed_listener.local_addr().unwrap().port();
    drop(closed_listener);
    std::env::set_var("HTTP_PROXY", format!("http://127.0.0.1:{closed_port}"));
    let proxy_err = execute_safe_http_request(
        SafeHttpRequest {
            request_id: "proxy".into(),
            url: format!("http://127.0.0.1:{closed_port}/"),
            method: Some("GET".into()),
            headers: None,
            body_base64: None,
            timeout_ms: Some(1_000),
            connect_timeout_ms: None,
            vault_auth: None,
            redirect: None,
        },
        |_, _| async { Err("resolver must be skipped when proxy configured".into()) },
        |_| Ok(()),
    )
    .await
    .unwrap_err();
    std::env::remove_var("HTTP_PROXY");
    assert!(
        proxy_err.contains("error sending request for url"),
        "got: {proxy_err}"
    );

    // 2) DNS resolver error inside execute_safe_http_request (line 401)
    let dns_err = execute_safe_http_request(
        SafeHttpRequest {
            request_id: "dns-fail".into(),
            url: "https://rebind.attacker.example/v1".into(),
            method: Some("GET".into()),
            headers: None,
            body_base64: None,
            timeout_ms: Some(1_000),
            connect_timeout_ms: None,
            vault_auth: None,
            redirect: None,
        },
        |_, _| async { Err("simulated dns failure".into()) },
        |_| Ok(()),
    )
    .await
    .unwrap_err();
    assert!(dns_err.contains("simulated dns failure"), "got: {dns_err}");

    // 3) 302 without Location header streams body instead of redirecting (line 468)
    let noloc_l = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let noloc_port = noloc_l.local_addr().unwrap().port();
    let noloc_srv = tokio::spawn(async move {
        let (mut s, _) = noloc_l.accept().await.unwrap();
        let mut buf = [0u8; 1024];
        let _ = s.read(&mut buf).await;
        s.write_all(b"HTTP/1.1 302 Found\r\nContent-Length: 4\r\nConnection: close\r\n\r\nbody")
            .await
            .unwrap();
    });
    let mut events = Vec::new();
    execute_safe_http_request(
        SafeHttpRequest {
            request_id: "noloc".into(),
            url: format!("http://127.0.0.1:{noloc_port}/"),
            method: Some("GET".into()),
            headers: None,
            body_base64: None,
            timeout_ms: Some(5_000),
            connect_timeout_ms: None,
            vault_auth: None,
            redirect: None,
        },
        |_, _| async { Ok(vec![]) },
        |ev| {
            events.push(ev);
            Ok(())
        },
    )
    .await
    .unwrap();
    noloc_srv.await.unwrap();
    assert!(matches!(
        events.first(),
        Some(SafeHttpStreamEvent::Headers { status: 302, .. })
    ));
    assert!(matches!(events.last(), Some(SafeHttpStreamEvent::End)));
}

#[tokio::test]
async fn execute_safe_http_request_covers_blocked_redirect_and_chunk_end_emit_errors() {
    let _serial = global_test_serial_async().await;
    let _env = EnvVarGuard::clear(PROXY_ENV_VARS);

    // 1) Redirect to blocked public HTTP origin fails policy check (line 450)
    let bad_redir_l = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let bad_redir_port = bad_redir_l.local_addr().unwrap().port();
    let bad_redir_srv = tokio::spawn(async move {
        let (mut s, _) = bad_redir_l.accept().await.unwrap();
        let mut buf = [0u8; 1024];
        let _ = s.read(&mut buf).await;
        s.write_all(b"HTTP/1.1 302 Found\r\nLocation: http://example.com/\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
            .await
            .unwrap();
    });
    let redir_err = execute_safe_http_request(
        SafeHttpRequest {
            request_id: "bad-redir".into(),
            url: format!("http://127.0.0.1:{bad_redir_port}/"),
            method: Some("GET".into()),
            headers: None,
            body_base64: None,
            timeout_ms: Some(5_000),
            connect_timeout_ms: None,
            vault_auth: None,
            redirect: None,
        },
        |_, _| async { Ok(vec![]) },
        |_| Ok(()),
    )
    .await
    .unwrap_err();
    bad_redir_srv.await.unwrap();
    assert!(redir_err.contains("SEC-02"), "got: {redir_err}");

    // 2) Emit failure on Chunk (lines 496-497) and End (line 499)
    for fail_on_chunk in [true, false] {
        let l = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let p = l.local_addr().unwrap().port();
        let srv = tokio::spawn(async move {
            let (mut s, _) = l.accept().await.unwrap();
            let mut buf = [0u8; 1024];
            let _ = s.read(&mut buf).await;
            s.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nhi")
                .await
                .unwrap();
        });
        let err = execute_safe_http_request(
            SafeHttpRequest {
                request_id: if fail_on_chunk { "ec" } else { "ee" }.into(),
                url: format!("http://127.0.0.1:{p}/"),
                method: Some("GET".into()),
                headers: None,
                body_base64: None,
                timeout_ms: Some(5_000),
                connect_timeout_ms: None,
                vault_auth: None,
                redirect: None,
            },
            |_, _| async { Ok(vec![]) },
            |ev| match ev {
                SafeHttpStreamEvent::Chunk { .. } if fail_on_chunk => Err("chunk fail".into()),
                SafeHttpStreamEvent::End if !fail_on_chunk => Err("end fail".into()),
                _ => Ok(()),
            },
        )
        .await
        .unwrap_err();
        srv.await.unwrap();
        assert_eq!(
            err,
            if fail_on_chunk {
                "chunk fail"
            } else {
                "end fail"
            }
        );
    }
}

#[test]
fn mock_runtime_ipc_resolves_localhost_domain() {
    let _serial = global_test_serial();
    let _lock_guard = AppLockRestoreGuard(true);
    let _env = EnvVarGuard::clear(PROXY_ENV_VARS);
    crate::app_lock::__set_unlocked_for_test(true);

    let std_listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let port = std_listener.local_addr().unwrap().port();
    let handle = std::thread::spawn(move || {
        use std::io::{Read, Write};
        if let Ok((mut stream, _)) = std_listener.accept() {
            let mut buf = [0u8; 1024];
            let _ = stream.read(&mut buf);
            let _ = stream
                .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok");
        }
    });

    let (_app, win) = build_mock_app(|b| {
        b.manage(SafeHttpState::default())
            .invoke_handler(tauri::generate_handler![safe_http_fetch])
    });
    // Using "localhost" instead of "127.0.0.1" exercises the real tokio::net::lookup_host path.
    let _ = invoke_ipc_json(
        &win,
        "safe_http_fetch",
        serde_json::json!({
            "req": {
                "requestId": "localhost-dns",
                "url": format!("http://localhost:{port}/ping"),
                "method": "GET",
                "timeoutMs": 5000
            },
            "onEvent": "__CHANNEL__:5"
        }),
    );
    let _ = handle.join();
}

#[test]
fn w3c_safe_http_policy_unknown_port_and_trailing_dot_pin() {
    let _serial = global_test_serial();
    let _env = EnvVarGuard::clear(PROXY_ENV_VARS);

    // Custom scheme with no known default port hits `port_or_known_default().ok_or_msg(...)`.
    let err = validate_outbound_url_policy("custom://example.com/")
        .expect_err("unknown port scheme must fail");
    assert!(err.contains("port"), "{err}");

    // Trailing dot hostname exercises `raw_lower != *domain` pinning branch inside build_hop_client.
    let validated = validate_outbound_url_policy("https://api.openai.com./v1/models")
        .expect("trailing dot https public url allowed by policy");
    let pinned = ["127.0.0.1:443".parse::<SocketAddr>().unwrap()];
    let client = build_hop_client(&validated, Some(&pinned), Some(1_000));
    assert!(
        client.is_ok(),
        "build_hop_client must succeed for trailing-dot host"
    );
}

#[tokio::test]
async fn bug00_tun_fake_ip_allowed_for_public_https_domain_and_blocked_for_ip_literal() {
    // 1. Raw IP literal in 198.18.0.0/15 remains strictly blocked at URL policy stage.
    assert!(validate_outbound_url_policy("https://198.18.5.245/v1/embeddings").is_err());
    assert!(validate_outbound_url_policy("https://198.19.255.1/v1/chat").is_err());

    // 2. Public HTTPS domain resolved through Clash/Mihomo TUN Fake-IP (198.18.0.0/15) is permitted.
    let validated = validate_outbound_url_policy("https://api.siliconflow.cn/v1/embeddings")
        .expect("public https domain allowed by policy");
    let fake_ip = IpAddr::V4(Ipv4Addr::new(198, 18, 5, 245));
    let resolved = resolve_and_validate_addrs(&validated, |_, port| async move {
        Ok(vec![SocketAddr::new(fake_ip, port)])
    })
    .await
    .expect("TUN Fake-IP must be allowed for resolved public HTTPS domains")
    .expect("pinned socket addr");
    assert_eq!(resolved, vec![SocketAddr::new(fake_ip, 443)]);

    // 3. Real SSRF targets (loopback / RFC1918 / link-local metadata / CGNAT) remain blocked.
    for blocked_ip in [
        IpAddr::V4(Ipv4Addr::new(127, 0, 0, 1)),
        IpAddr::V4(Ipv4Addr::new(10, 0, 0, 1)),
        IpAddr::V4(Ipv4Addr::new(169, 254, 169, 254)),
        IpAddr::V4(Ipv4Addr::new(100, 64, 0, 1)),
    ] {
        assert!(
            resolve_and_validate_addrs(&validated, |_, port| async move {
                Ok(vec![SocketAddr::new(blocked_ip, port)])
            })
            .await
            .is_err(),
            "SSRF target {blocked_ip} must stay blocked"
        );
    }
}

#[tokio::test]
async fn p1_3_proxy_mode_blocks_metadata_and_non_loopback_rfc1918_ssrf() {
    let _serial = global_test_serial_async().await;
    let _env = EnvVarGuard::clear(PROXY_ENV_VARS);

    // 1) 云元数据与 IPv6 link-local / IMDSv2 地址在直连与代理策略层一律拦截。
    for meta_url in [
        "http://169.254.169.254/latest/meta-data/",
        "https://169.254.169.254/latest/meta-data/",
        "http://metadata.google.internal/computeMetadata/v1/",
        "https://metadata.google.internal/computeMetadata/v1/",
        "http://metadata.goog/computeMetadata/v1/",
        "https://metadata.goog/computeMetadata/v1/",
        "http://100.100.100.200/latest/meta-data/",
        "https://100.100.100.200/latest/meta-data/",
        "http://[fe80::1]/",
        "https://[fe80::1]/",
        "http://[fd00:ec2::254]/latest/meta-data/",
        "https://[fd00:ec2::254]/latest/meta-data/",
        "http://metadata.local/secret",
        "http://.local/secret",
    ] {
        assert!(
            validate_outbound_url_policy(meta_url).is_err(),
            "metadata/link-local URL must be blocked: {meta_url}"
        );
    }

    // 2) 启用代理后，非回环 RFC1918 私网 IP 字面量与 .local 主机绝不允许借道代理绕过校验。
    std::env::set_var("HTTP_PROXY", "http://127.0.0.1:7890");
    for lan_url in [
        "http://10.0.0.5:8080/v1",
        "http://172.16.0.10:8080/v1",
        "http://192.168.1.20:11434/api/tags",
        "http://ollama.local:11434/api/tags",
    ] {
        let validated = validate_outbound_url_policy(lan_url).expect("direct LAN http policy");
        let hop_err = validate_proxy_hop_policy(&validated)
            .expect_err("proxied non-loopback private/LAN request must be rejected");
        assert!(
            hop_err.contains("non-loopback private/LAN"),
            "unexpected err for {lan_url}: {hop_err}"
        );

        let exec_err = execute_safe_http_request(
            SafeHttpRequest {
                request_id: "p1-3-proxy-lan".into(),
                url: lan_url.into(),
                method: Some("GET".into()),
                headers: None,
                body_base64: None,
                timeout_ms: Some(1_000),
                connect_timeout_ms: None,
                vault_auth: None,
                redirect: None,
            },
            |_, _| async { Err("resolver must not be called".into()) },
            |_| Ok(()),
        )
        .await
        .expect_err("execute_safe_http_request must reject proxied LAN target");
        assert!(exec_err.contains("[SEC-02]"), "got: {exec_err}");
    }

    // 3) 本地回环地址（localhost / 127.0.0.1 / [::1]）在代理模式下显式走直连/Pinning 分支，不依赖 NO_PROXY。
    for loopback_url in [
        "http://127.0.0.1:11434/api/tags",
        "http://localhost:11434/api/tags",
        "http://[::1]:11434/api/tags",
    ] {
        let validated = validate_outbound_url_policy(loopback_url).expect("loopback ok");
        assert!(
            validate_proxy_hop_policy(&validated).is_ok(),
            "loopback should pass proxy hop policy: {loopback_url}"
        );
        assert!(
            !should_use_proxy_for_url(&validated),
            "loopback host must bypass proxy without relying on NO_PROXY: {loopback_url}"
        );
    }

    // 4) 端到端实测：HTTP_PROXY 指向不可达黑洞端口且未设 NO_PROXY 时，回环请求仍直连成功。
    std::env::set_var("HTTP_PROXY", "http://127.0.0.1:1");
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let srv = tokio::spawn(async move {
        for _ in 0..2 {
            let (mut s, _) = listener.accept().await.unwrap();
            let mut buf = [0u8; 1024];
            let _ = s.read(&mut buf).await;
            s.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok")
                .await
                .unwrap();
        }
    });
    for target in [
        format!("http://127.0.0.1:{port}/ping"),
        format!("http://localhost:{port}/ping"),
    ] {
        let mut events = Vec::new();
        execute_safe_http_request(
            SafeHttpRequest {
                request_id: "p2-loopback-direct".into(),
                url: target.clone(),
                method: Some("GET".into()),
                headers: None,
                body_base64: None,
                timeout_ms: Some(5_000),
                connect_timeout_ms: None,
                vault_auth: None,
                redirect: None,
            },
            |_, p| async move { Ok(vec![SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), p)]) },
            |ev| {
                events.push(ev);
                Ok(())
            },
        )
        .await
        .unwrap_or_else(|e| panic!("loopback {target} must bypass HTTP_PROXY directly: {e}"));
        assert!(matches!(
            events.first(),
            Some(SafeHttpStreamEvent::Headers { status: 200, .. })
        ));
    }
    srv.await.unwrap();
    std::env::remove_var("HTTP_PROXY");

    // 5) 补齐 validate_proxy_hop_policy 与 HTTPS 代理模式判定分支（云元数据 / 非回环私有 IP / HTTPS_PROXY）
    let meta_validated = ValidatedOutboundUrl {
        url: reqwest::Url::parse("https://169.254.169.254/latest/meta-data/").unwrap(),
        is_local_http: false,
        domain: None,
        port: 443,
    };
    assert!(validate_proxy_hop_policy(&meta_validated)
        .unwrap_err()
        .contains("cloud metadata/link-local"));

    let private_https = ValidatedOutboundUrl {
        url: reqwest::Url::parse("https://10.0.0.8/v1").unwrap(),
        is_local_http: false,
        domain: None,
        port: 443,
    };
    assert!(validate_proxy_hop_policy(&private_https)
        .unwrap_err()
        .contains("private/reserved"));

    let public_https = validate_outbound_url_policy("https://api.example.com/v1").unwrap();
    assert!(!should_use_proxy_for_url(&public_https));
    std::env::set_var("HTTPS_PROXY", "http://127.0.0.1:7890");
    assert!(has_configured_proxy_for_scheme("https"));
    assert!(should_use_proxy_for_url(&public_https));
    assert!(build_hop_client(&public_https, None, Some(1_000)).is_ok());

    // 6) 补齐云元数据 IPv4-mapped IPv6、zone ID、local/TUN IP 与代理 hop 执行路径覆盖
    for host in [
        "sub.metadata.google.internal",
        "sub.metadata.goog",
        "metadata.azure.internal",
        "instance-data.ec2.internal",
        "192.0.0.192",
        "[::ffff:169.254.169.254]",
        "[::ffff:100.100.100.200]",
        "[::ffff:192.0.0.192]",
        "[fe80::1%eth0]",
    ] {
        assert!(
            is_cloud_metadata_host(host),
            "expected cloud metadata/link-local host: {host}"
        );
    }
    assert!(!is_cloud_metadata_host("[::ffff:8.8.8.8]"));
    assert!(!is_cloud_metadata_host("api.example.com"));
    assert_eq!(
        parse_host_ip("[fe80::1%eth0]"),
        Some(IpAddr::V6("fe80::1".parse().unwrap()))
    );
    assert!(is_tun_fake_ip_v4(IpAddr::V4(Ipv4Addr::new(198, 18, 0, 1))));
    assert!(is_tun_fake_ip_v4(IpAddr::V4(Ipv4Addr::new(
        198, 19, 255, 1
    ))));
    assert!(!is_tun_fake_ip_v4(IpAddr::V4(Ipv4Addr::new(8, 8, 8, 8))));
    assert!(!is_tun_fake_ip_v4(IpAddr::V6(
        std::net::Ipv6Addr::LOCALHOST
    )));
    assert!(is_allowed_local_http_ip(IpAddr::V4(Ipv4Addr::new(
        10, 0, 0, 1
    ))));
    assert!(is_allowed_local_http_ip(IpAddr::V4(Ipv4Addr::new(
        172, 16, 0, 1
    ))));
    assert!(is_allowed_local_http_ip(IpAddr::V4(Ipv4Addr::new(
        192, 168, 1, 1
    ))));
    assert!(!is_allowed_local_http_ip(IpAddr::V4(Ipv4Addr::new(
        8, 8, 8, 8
    ))));
    assert!(is_allowed_local_http_ip(IpAddr::V6(
        std::net::Ipv6Addr::LOCALHOST
    )));
    assert!(!is_allowed_local_http_ip(IpAddr::V6(
        "2001:db8::1".parse().unwrap()
    )));
    assert!(!is_local_http_hostname(""));
    assert!(!is_local_http_hostname("foo.metadata.local"));
    assert!(!is_local_http_hostname("foo..local"));
    assert!(is_local_http_hostname("ollama.local."));
    assert!(is_local_http_hostname("172.16.0.1"));
    assert!(is_local_http_hostname("192.168.1.1"));
    assert!(!is_local_http_hostname("8.8.8.8"));

    let closed_proxy = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let closed_proxy_port = closed_proxy.local_addr().unwrap().port();
    drop(closed_proxy);
    std::env::set_var(
        "HTTPS_PROXY",
        format!("http://127.0.0.1:{closed_proxy_port}"),
    );
    let proxied_err = execute_safe_http_request(
        SafeHttpRequest {
            request_id: "p2-https-proxy-hop".into(),
            url: "https://api.example.com/v1".into(),
            method: Some("GET".into()),
            headers: None,
            body_base64: None,
            timeout_ms: Some(1_000),
            connect_timeout_ms: None,
            vault_auth: None,
            redirect: None,
        },
        // #136.3: proxy mode still validates DNS against SSRF; public IP passes to the closed proxy.
        |_, port| async move {
            Ok(vec![SocketAddr::new(
                IpAddr::V4(Ipv4Addr::new(93, 184, 216, 34)),
                port,
            )])
        },
        |_| Ok(()),
    )
    .await
    .expect_err("unreachable local HTTPS_PROXY must fail at send, after passing proxy hop policy");
    assert!(
        proxied_err.contains("error sending request for url"),
        "expected proxy send error after passing DNS SSRF validation: {proxied_err}"
    );
    std::env::remove_var("HTTPS_PROXY");

    // 7) 补齐 IPv4-compatible IPv6（or_else(|| v6.to_ipv4())）、无 hostname URL 代理校验与保留域名边界分支
    for compat_host in [
        "[::169.254.169.254]",
        "[::100.100.100.200]",
        "[::192.0.0.192]",
    ] {
        assert!(
            is_cloud_metadata_host(compat_host),
            "IPv4-compatible IPv6 metadata host must be blocked: {compat_host}"
        );
    }
    assert!(!is_cloud_metadata_host("[::8.8.8.8]"));
    assert!(!is_cloud_metadata_host("[2001:db8::1]"));

    assert!(!is_local_http_hostname("169.254.169.254"));
    assert!(is_local_http_hostname("127.0.0.1"));
    assert!(is_loopback_http_hostname("127.0.0.2"));
    assert!(!is_loopback_http_hostname("192.168.1.1"));
    assert!(!is_loopback_http_hostname("example.com"));

    for reserved_https in [
        "https://localhost/v1",
        "https://sub.localhost/v1",
        "https://box.local/v1",
        "https://host.localdomain/v1",
        "https://svc.internal/v1",
        "mailto:user@example.com",
    ] {
        assert!(
            validate_outbound_url_policy(reserved_https).is_err(),
            "reserved/hostless URL must be rejected: {reserved_https}"
        );
    }

    let hostless_validated = ValidatedOutboundUrl {
        url: reqwest::Url::parse("data:text/plain,hello").unwrap(),
        is_local_http: false,
        domain: None,
        port: 443,
    };
    let hostless_err = validate_proxy_hop_policy(&hostless_validated)
        .expect_err("hostless URL must be rejected by validate_proxy_hop_policy");
    assert!(
        hostless_err.contains("URL missing hostname"),
        "unexpected err: {hostless_err}"
    );
}

#[derive(Default)]
struct SafeHttpTestVault {
    entries: Mutex<HashMap<(String, String), String>>,
}

impl crate::credential_vault::VaultBackend for SafeHttpTestVault {
    fn set(&self, service: &str, account: &str, secret: &str) -> Result<(), String> {
        let mut guard = lock_recover(&self.entries);
        guard.insert(
            (service.to_string(), account.to_string()),
            secret.to_string(),
        );
        Ok(())
    }

    fn get(&self, service: &str, account: &str) -> Result<Option<String>, String> {
        let guard = lock_recover(&self.entries);
        Ok(guard
            .get(&(service.to_string(), account.to_string()))
            .cloned())
    }

    fn delete(&self, service: &str, account: &str) -> Result<bool, String> {
        let mut guard = lock_recover(&self.entries);
        Ok(guard
            .remove(&(service.to_string(), account.to_string()))
            .is_some())
    }
}

struct SafeHttpVaultGuard;

impl SafeHttpVaultGuard {
    fn install() -> Self {
        crate::credential_vault::__set_test_backend(Some(Arc::new(SafeHttpTestVault::default())));
        Self
    }
}

impl Drop for SafeHttpVaultGuard {
    fn drop(&mut self) {
        crate::credential_vault::__set_test_backend(None);
    }
}

#[tokio::test]
async fn air_gap_mode_blocks_public_and_lan_and_allows_loopback() {
    let _serial = global_test_serial_async().await;
    let _air_gap_guard = AirGapTestGuard::lock_async().await;
    let _env = EnvVarGuard::clear(PROXY_ENV_VARS);

    assert!(!get_air_gap_mode().await.unwrap());
    assert!(set_air_gap_mode_with_handle::<tauri::Wry>(None, true)
        .await
        .unwrap());
    assert!(get_air_gap_mode().await.unwrap());
    assert!(is_air_gap_mode_enabled());

    // 公网 HTTPS 与非回环 RFC1918 / mDNS 地址必须被物理拦截且不触发 DNS 解析
    for blocked_url in [
        "https://api.openai.com/v1/chat/completions",
        "http://192.168.1.10:11434/v1/models",
        "http://10.0.0.5:8080/v1/chat",
        "http://172.16.0.10:8080/v1/chat",
        "http://ollama.local:11434/api/tags",
    ] {
        let err = execute_safe_http_request(
            SafeHttpRequest {
                request_id: "airgap-block".into(),
                url: blocked_url.into(),
                method: Some("GET".into()),
                headers: None,
                body_base64: None,
                timeout_ms: Some(1_000),
                connect_timeout_ms: None,
                vault_auth: None,
                redirect: None,
            },
            |_, _| async { Err("resolver must not be called in air-gap mode".into()) },
            |_| Ok(()),
        )
        .await
        .expect_err("air-gap must block non-loopback target");
        assert!(
            err.contains(
                "[SEC-AIRGAP] Air-gap/offline mode is enabled: blocked outbound request to"
            ),
            "unexpected err for {blocked_url}: {err}"
        );
    }

    // 严格回环主机（127.0.0.1 与 localhost）在 Air-Gap 模式下允许直连
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let srv = tokio::spawn(async move {
        for _ in 0..2 {
            let (mut s, _) = listener.accept().await.unwrap();
            let mut buf = [0u8; 1024];
            let _ = s.read(&mut buf).await;
            s.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok")
                .await
                .unwrap();
        }
    });
    for loopback_url in [
        format!("http://127.0.0.1:{port}/health"),
        format!("http://localhost:{port}/health"),
    ] {
        let mut events = Vec::new();
        execute_safe_http_request(
            SafeHttpRequest {
                request_id: "airgap-loopback-ok".into(),
                url: loopback_url.clone(),
                method: Some("GET".into()),
                headers: None,
                body_base64: None,
                timeout_ms: Some(5_000),
                connect_timeout_ms: None,
                vault_auth: None,
                redirect: None,
            },
            |_, p| async move { Ok(vec![SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), p)]) },
            |ev| {
                events.push(ev);
                Ok(())
            },
        )
        .await
        .unwrap_or_else(|e| panic!("air-gap must allow loopback {loopback_url}: {e}"));
        assert!(matches!(
            events.first(),
            Some(SafeHttpStreamEvent::Headers { status: 200, .. })
        ));
    }
    srv.await.unwrap();

    // 从回环服务发起的 302 跳转至公网/非回环局域网地址在下一跳前也必须被 Air-Gap 阻断
    let redir_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let redir_port = redir_listener.local_addr().unwrap().port();
    let redir_srv = tokio::spawn(async move {
        let (mut s, _) = redir_listener.accept().await.unwrap();
        let mut buf = [0u8; 1024];
        let _ = s.read(&mut buf).await;
        s.write_all(
            b"HTTP/1.1 302 Found\r\nLocation: https://api.openai.com/leak\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
        )
        .await
        .unwrap();
    });
    let redir_err = execute_safe_http_request(
        SafeHttpRequest {
            request_id: "airgap-redir-block".into(),
            url: format!("http://127.0.0.1:{redir_port}/jump"),
            method: Some("GET".into()),
            headers: None,
            body_base64: None,
            timeout_ms: Some(5_000),
            connect_timeout_ms: None,
            vault_auth: None,
            redirect: None,
        },
        |_, _| async { Err("resolver must not be called on air-gap blocked redirect".into()) },
        |_| Ok(()),
    )
    .await
    .expect_err("air-gap must block redirect hop to public origin");
    redir_srv.await.unwrap();
    assert!(
        redir_err.contains("[SEC-AIRGAP] Air-gap/offline mode is enabled: blocked outbound request to api.openai.com."),
        "got: {redir_err}"
    );

    assert!(!set_air_gap_mode_with_handle::<tauri::Wry>(None, false)
        .await
        .unwrap());
    assert!(!get_air_gap_mode().await.unwrap());
}

#[tokio::test]
async fn vault_auth_enforces_allowlist_and_strips_header_on_cross_origin_redirect() {
    let _serial = global_test_serial_async().await;
    let _vault_serial = crate::credential_vault::vault_test_serial_async().await;
    let _vault_guard = SafeHttpVaultGuard::install();
    let _env = EnvVarGuard::clear(PROXY_ENV_VARS);

    crate::credential_vault::vault_put_secret(
        "llm-key:providerConfigs:openai.apiKey".to_string(),
        "sk-vault-secret-998877".to_string(),
    )
    .expect("seed llm key");
    crate::credential_vault::vault_put_secret(
        "applock:passphrase".to_string(),
        "super-secret-passphrase".to_string(),
    )
    .expect("seed applock secret");
    crate::credential_vault::vault_put_secret(
        "mcp-server:bearer-token:architect".to_string(),
        "mcp-secret-token".to_string(),
    )
    .expect("seed mcp token");

    // 1) 严禁读取非 llm-key: 命名空间及畸形键
    for forbidden_key in [
        "applock:passphrase",
        "mcp-server:bearer-token:architect",
        "mcp-remote:github",
        "llm-key:",
        "llm-key:bad\r\nkey",
        " llm-key:openai",
        "llm-key:dir/escape",
    ] {
        let err = resolve_vault_auth_header(&SafeHttpVaultAuth {
            vault_key: forbidden_key.to_string(),
            header_name: "authorization".to_string(),
            value_prefix: Some("Bearer ".to_string()),
        })
        .expect_err("forbidden vault_key must fail closed");
        assert!(
            !err.contains("super-secret-passphrase") && !err.contains("mcp-secret-token"),
            "error must never leak secret: {err}"
        );
    }

    // 2) 严禁注入白名单外的任意 HTTP 头
    for forbidden_header in [
        "host",
        "cookie",
        "proxy-authorization",
        "x-custom-secret",
        "",
    ] {
        let err = resolve_vault_auth_header(&SafeHttpVaultAuth {
            vault_key: "llm-key:providerConfigs:openai.apiKey".to_string(),
            header_name: forbidden_header.to_string(),
            value_prefix: None,
        })
        .expect_err("disallowed header_name must be rejected");
        assert!(err.contains("[SEC-VAULT-AUTH]"), "got: {err}");
        assert!(!err.contains("sk-vault-secret-998877"));
    }

    // 3) 拒绝含 CRLF / 控制字符或超长 (>32) 的 value_prefix
    for bad_prefix in [
        "Bearer \r\nX-Injected: 1",
        "Bearer \nInjected",
        "Bearer\x00",
        "012345678901234567890123456789012",
    ] {
        let err = resolve_vault_auth_header(&SafeHttpVaultAuth {
            vault_key: "llm-key:providerConfigs:openai.apiKey".to_string(),
            header_name: "authorization".to_string(),
            value_prefix: Some(bad_prefix.to_string()),
        })
        .expect_err("invalid value_prefix must be rejected");
        assert!(err.contains("Invalid value_prefix"), "got: {err}");
    }

    // 4) 缺失密钥返回明确错误且不泄露明文
    let missing_err = resolve_vault_auth_header(&SafeHttpVaultAuth {
        vault_key: "llm-key:missing:key".to_string(),
        header_name: "x-api-key".to_string(),
        value_prefix: None,
    })
    .expect_err("missing vault secret must error");
    assert!(
        missing_err.contains("missing or empty"),
        "got: {missing_err}"
    );

    // 5) 端到端：初始跳替换同名旧头并注入 Vault 密钥，跨源 302（不同端口）自动剥离该头
    let target = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let target_port = target.local_addr().unwrap().port();
    let redirector = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let redir_port = redirector.local_addr().unwrap().port();

    let hop1_srv = tokio::spawn(async move {
        let (mut s, _) = redirector.accept().await.unwrap();
        let mut buf = [0u8; 4096];
        let n = s.read(&mut buf).await.unwrap();
        let req_text = String::from_utf8_lossy(&buf[..n]).to_string();
        let lower = req_text.to_ascii_lowercase();
        assert!(
            req_text.contains("Bearer sk-vault-secret-998877"),
            "hop 1 must receive vault-injected secret, got: {req_text}"
        );
        assert!(
            !req_text.contains("stale-placeholder"),
            "old duplicate Authorization header must be replaced, got: {req_text}"
        );
        assert_eq!(
            lower.matches("authorization:").count(),
            1,
            "Authorization header must not be duplicated, got: {req_text}"
        );
        let resp = format!(
            "HTTP/1.1 302 Found\r\nLocation: http://127.0.0.1:{target_port}/next\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
        );
        s.write_all(resp.as_bytes()).await.unwrap();
    });

    let hop2_srv = tokio::spawn(async move {
        let (mut s, _) = target.accept().await.unwrap();
        let mut buf = [0u8; 4096];
        let n = s.read(&mut buf).await.unwrap();
        let req_text = String::from_utf8_lossy(&buf[..n]).to_string();
        assert!(
            !req_text.to_ascii_lowercase().contains("authorization:"),
            "cross-origin redirect hop must strip vault-injected Authorization header, got: {req_text}"
        );
        assert!(
            !req_text.contains("sk-vault-secret-998877"),
            "cross-origin redirect hop must never leak vault secret, got: {req_text}"
        );
        s.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok")
            .await
            .unwrap();
    });

    let mut events = Vec::new();
    execute_safe_http_request(
        SafeHttpRequest {
            request_id: "vault-auth-e2e".into(),
            url: format!("http://127.0.0.1:{redir_port}/v1/chat"),
            method: Some("POST".into()),
            headers: Some(vec![
                ("Authorization".into(), "Bearer stale-placeholder".into()),
                ("X-Trace".into(), "keep-me".into()),
            ]),
            body_base64: Some(base64::engine::general_purpose::STANDARD.encode(b"{}")),
            timeout_ms: Some(5_000),
            connect_timeout_ms: None,
            redirect: None,
            vault_auth: Some(SafeHttpVaultAuth {
                vault_key: "llm-key:providerConfigs:openai.apiKey".to_string(),
                header_name: " Authorization ".to_string(),
                value_prefix: Some("Bearer ".to_string()),
            }),
        },
        |_, _| async { Ok(vec![]) },
        |ev| {
            events.push(ev);
            Ok(())
        },
    )
    .await
    .expect("vault_auth request with cross-origin redirect must succeed");

    hop1_srv.await.unwrap();
    hop2_srv.await.unwrap();
    assert!(matches!(events.last(), Some(SafeHttpStreamEvent::End)));

    // 6) SEC-P1-4: 明文非回环 HTTP（LAN/mDNS）严禁携带 vault_auth 凭据
    for plaintext_lan_url in [
        "http://192.168.1.10:11434/v1/chat",
        "http://10.0.0.5:8080/v1/chat",
        "http://ollama.local:11434/v1/chat",
    ] {
        let lan_err = execute_safe_http_request(
            SafeHttpRequest {
                request_id: "vault-auth-plaintext-lan".into(),
                url: plaintext_lan_url.into(),
                method: Some("POST".into()),
                headers: None,
                body_base64: None,
                timeout_ms: Some(1_000),
                connect_timeout_ms: None,
                redirect: None,
                vault_auth: Some(SafeHttpVaultAuth {
                    vault_key: "llm-key:providerConfigs:openai.apiKey".to_string(),
                    header_name: "authorization".to_string(),
                    value_prefix: Some("Bearer ".to_string()),
                }),
            },
            |_, _| async {
                Err("resolver must not be called for blocked plaintext vault_auth".into())
            },
            |_| Ok(()),
        )
        .await
        .expect_err("plaintext non-loopback HTTP with vault_auth must fail closed");
        assert!(
            lan_err.contains("[SEC-VAULT-AUTH]"),
            "unexpected err for {plaintext_lan_url}: {lan_err}"
        );
    }

    // 7) SEC-P1-4: http://localhost + vault_auth 若 DNS 重绑定至非回环 IP，仍拒绝发送凭据
    let rebind_err = execute_safe_http_request(
        SafeHttpRequest {
            request_id: "vault-auth-localhost-rebind".into(),
            url: "http://localhost:11434/v1/chat".into(),
            method: Some("POST".into()),
            headers: None,
            body_base64: None,
            timeout_ms: Some(1_000),
            connect_timeout_ms: None,
            redirect: None,
            vault_auth: Some(SafeHttpVaultAuth {
                vault_key: "llm-key:providerConfigs:openai.apiKey".to_string(),
                header_name: "authorization".to_string(),
                value_prefix: Some("Bearer ".to_string()),
            }),
        },
        |_, p| async move {
            Ok(vec![SocketAddr::new(
                IpAddr::V4(Ipv4Addr::new(192, 168, 1, 50)),
                p,
            )])
        },
        |_| Ok(()),
    )
    .await
    .expect_err("localhost DNS rebinding to LAN IP with vault_auth must fail closed");
    assert!(
        rebind_err.contains("[SEC-VAULT-AUTH]"),
        "unexpected rebind err: {rebind_err}"
    );
}

#[tokio::test]
async fn set_air_gap_mode_rejects_when_app_is_locked() {
    let _serial = global_test_serial_async().await;
    let _air_gap_guard = AirGapTestGuard::lock_async().await;
    let _locked = crate::app_lock::TestLockedAppGuard::locked_async().await;

    let err = set_air_gap_mode_with_handle::<tauri::Wry>(None, true)
        .await
        .expect_err("set_air_gap_mode must reject while locked");
    assert!(
        err.contains(crate::app_lock::APP_LOCK_LOCKED_ERR),
        "unexpected lock error: {err}"
    );
    assert!(!is_air_gap_mode_enabled());
}

#[tokio::test]
async fn set_air_gap_mode_enabled_stops_active_cloud_transports() {
    let _serial = global_test_serial_async().await;
    let _air_gap_guard = AirGapTestGuard::lock_async().await;

    let app = tauri::test::mock_app();
    let safe_http_state = SafeHttpState::default();
    let sleeper = tokio::spawn(async {
        tokio::time::sleep(Duration::from_secs(60)).await;
    });
    let abort_handle = sleeper.abort_handle();
    safe_http_state.insert("airgap-in-flight-req".into(), abort_handle);
    app.manage(safe_http_state);
    app.manage(crate::commands::antigravity_acp::AntigravityAcpState::default());
    app.manage(crate::commands::antigravity_subagent::AntigravitySubagentState::default());
    app.manage(crate::commands::claude_cli::ClaudeCliState::default());
    app.manage(crate::commands::codex_cli::CodexCliState::default());
    app.manage(crate::commands::cursor_cli::CursorProxyState::default());

    assert!(set_air_gap_mode(app.handle().clone(), true).await.unwrap());
    assert!(
        sleeper
            .await
            .expect_err("in-flight safe_http task must be aborted")
            .is_cancelled(),
        "enabling air-gap must abort in-flight safe_http tasks"
    );
    let acp_err = require_air_gap_disabled("antigravity-acp")
        .expect_err("antigravity-acp must be blocked when air-gap is enabled");
    assert!(acp_err.contains("[SEC-AIRGAP]"));
}

#[tokio::test]
async fn air_gap_cold_start_restores_persisted_state_and_fails_closed_on_corrupt_file() {
    let _serial = global_test_serial_async().await;
    let _air_gap_guard = AirGapTestGuard::lock_async().await;

    let tmp_dir = std::env::temp_dir().join(format!(
        "nb-air-gap-cold-start-{}-{}",
        std::process::id(),
        uuid::Uuid::new_v4().simple()
    ));
    std::fs::create_dir_all(&tmp_dir).unwrap();

    // 1) Fallback to app-state.json::offlineMode = true when air-gap-mode.json is absent
    std::fs::write(tmp_dir.join("app-state.json"), r#"{"offlineMode": true}"#).unwrap();
    init_air_gap_from_app_data_dir(&tmp_dir);
    assert!(is_air_gap_mode_enabled());
    assert!(require_air_gap_disabled("claude_cli").is_err());

    // 2) Corrupt air-gap-mode.json fails closed (enabled = true)
    set_air_gap_mode_enabled(false);
    std::fs::write(tmp_dir.join("air-gap-mode.json"), "{corrupt-json").unwrap();
    init_air_gap_from_app_data_dir(&tmp_dir);
    assert!(is_air_gap_mode_enabled());

    // 3) Valid air-gap-mode.json overrides app-state.json
    std::fs::write(tmp_dir.join("air-gap-mode.json"), r#"{"enabled": false}"#).unwrap();
    init_air_gap_from_app_data_dir(&tmp_dir);
    assert!(!is_air_gap_mode_enabled());
    assert!(require_air_gap_disabled("codex_cli").is_ok());

    // 4) Enabling air-gap aborts active registered SafeHttpState requests
    let state = SafeHttpState::default();
    register_active_state(&state);
    let task = tokio::spawn(async {
        tokio::time::sleep(std::time::Duration::from_secs(30)).await;
    });
    let abort_handle = task.abort_handle();
    {
        let mut guard = state.active.lock().unwrap_or_else(|e| e.into_inner());
        guard.insert("req-air-gap-abort".to_string(), (1, abort_handle));
    }
    set_air_gap_mode_enabled(true);
    let join_err = task
        .await
        .expect_err("active request must be aborted on air-gap");
    assert!(join_err.is_cancelled());

    set_air_gap_mode_enabled(false);
    let _ = std::fs::remove_dir_all(&tmp_dir);
}

#[tokio::test]
async fn inline_vault_tokens_inject_over_streaming_sse_and_redact_final_url() {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    let _serial = global_test_serial_async().await;
    let _vault_serial = crate::credential_vault::vault_test_serial_async().await;
    let _vault_guard = SafeHttpVaultGuard::install();
    let _env = EnvVarGuard::clear(PROXY_ENV_VARS);

    crate::credential_vault::vault_put_secret(
        "llm-key:providerConfigs:openai.apiKey".to_string(),
        "sk-inline-stream-secret-42".to_string(),
    )
    .expect("seed openai key");
    crate::credential_vault::vault_put_secret(
        "llm-key:providerConfigs:gemini.apiKey".to_string(),
        "AIzaInlineQuerySecret99".to_string(),
    )
    .expect("seed gemini key");
    crate::credential_vault::vault_put_secret(
        "applock:passphrase".to_string(),
        "must-never-leak".to_string(),
    )
    .expect("seed reserved key");

    // 1) Reject reserved namespace, disallowed header, and plaintext non-loopback HTTP.
    let err_hdr = resolve_header_value_vault_refs(
        "cookie",
        "session=vault::llm-key:providerConfigs:openai.apiKey",
    )
    .expect_err("disallowed header must fail closed");
    assert!(err_hdr.contains("[SEC-VAULT-AUTH]"));

    let err_reserved =
        resolve_header_value_vault_refs("authorization", "Bearer vault::applock:passphrase")
            .expect_err("reserved namespace must fail closed");
    assert!(!err_reserved.contains("must-never-leak"));

    let mut dns_public = |_d: String, _p: u16| -> BoxedDnsFuture {
        Box::pin(async { Ok(vec!["93.184.216.34:80".parse().unwrap()]) })
    };
    let mut ignore_emit = |_: SafeHttpStreamEvent| Ok(());
    let plain_err = execute_safe_http_request_dyn(
        SafeHttpRequest {
            request_id: "req-plain-vault-block".to_string(),
            url: "http://example.com/v1/chat".to_string(),
            method: Some("POST".to_string()),
            headers: Some(vec![(
                "Authorization".to_string(),
                "Bearer vault::llm-key:providerConfigs:openai.apiKey".to_string(),
            )]),
            body_base64: None,
            timeout_ms: Some(5_000),
            connect_timeout_ms: None,
            vault_auth: None,
            redirect: None,
        },
        &mut dns_public,
        &mut ignore_emit,
    )
    .await
    .expect_err("plaintext non-loopback vault injection must fail");
    assert!(
        plain_err.contains("[SEC-02]") || plain_err.contains("[SEC-VAULT-AUTH]"),
        "unexpected error: {plain_err}"
    );

    let mut dns_lan = |_d: String, _p: u16| -> BoxedDnsFuture {
        Box::pin(async { Ok(vec!["192.168.1.10:80".parse().unwrap()]) })
    };
    let lan_plain_err = execute_safe_http_request_dyn(
        SafeHttpRequest {
            request_id: "req-lan-plain-vault-block".to_string(),
            url: "http://192.168.1.10/v1/chat".to_string(),
            method: Some("POST".to_string()),
            headers: Some(vec![(
                "Authorization".to_string(),
                "Bearer vault::llm-key:providerConfigs:openai.apiKey".to_string(),
            )]),
            body_base64: None,
            timeout_ms: Some(5_000),
            connect_timeout_ms: None,
            vault_auth: None,
            redirect: None,
        },
        &mut dns_lan,
        &mut ignore_emit,
    )
    .await
    .expect_err("plaintext LAN non-loopback vault injection must fail");
    assert!(
        lan_plain_err.contains("[SEC-VAULT-AUTH]"),
        "unexpected error: {lan_plain_err}"
    );

    // 2) End-to-end streaming SSE over loopback: inline Bearer + query ?key= injected in Rust,
    //    never sent as literal `vault::`, and real query secret redacted from final_url event.
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let server = tokio::spawn(async move {
        let (mut sock, _) = listener.accept().await.unwrap();
        let mut buf = vec![0u8; 4096];
        let n = sock.read(&mut buf).await.unwrap();
        let req_text = String::from_utf8_lossy(&buf[..n]).to_string();
        let resp = concat!(
            "HTTP/1.1 200 OK\r\n",
            "Content-Type: text/event-stream\r\n",
            "Connection: close\r\n\r\n",
            "data: {\"delta\":\"ok\"}\n\n"
        );
        sock.write_all(resp.as_bytes()).await.unwrap();
        req_text
    });

    let mut events = Vec::new();
    let mut emit = |evt: SafeHttpStreamEvent| {
        events.push(evt);
        Ok(())
    };
    let mut dns_loopback = |_: String, p: u16| -> BoxedDnsFuture {
        Box::pin(async move { Ok(vec![format!("127.0.0.1:{p}").parse().unwrap()]) })
    };
    execute_safe_http_request_dyn(
        SafeHttpRequest {
            request_id: "req-inline-sse".to_string(),
            url: format!(
                "http://127.0.0.1:{port}/v1/stream?key=vault::llm-key:providerConfigs:gemini.apiKey"
            ),
            method: Some("POST".to_string()),
            headers: Some(vec![(
                "Authorization".to_string(),
                "Bearer vault::llm-key:providerConfigs:openai.apiKey".to_string(),
            )]),
            body_base64: None,
            timeout_ms: Some(5_000),
            connect_timeout_ms: None,
            vault_auth: None,
            redirect: None,
        },
        &mut dns_loopback,
        &mut emit,
    )
    .await
    .expect("inline vault streaming SSE succeeds");

    let captured_req = server.await.unwrap();
    assert!(captured_req.contains("Bearer sk-inline-stream-secret-42"));
    assert!(captured_req.contains("key=AIzaInlineQuerySecret99"));
    assert!(!captured_req.contains("vault::llm-key"));

    let headers_evt = events.iter().find_map(|evt| match evt {
        SafeHttpStreamEvent::Headers {
            final_url, status, ..
        } => Some((*status, final_url.clone())),
        _ => None,
    });
    let (status, final_url) = headers_evt.expect("Headers event received");
    assert_eq!(status, 200);
    assert!(
        final_url.contains("[REDACTED]"),
        "final_url must redact query secret: {final_url}"
    );
    assert!(!final_url.contains("AIzaInlineQuerySecret99"));
    assert!(events
        .iter()
        .any(|evt| matches!(evt, SafeHttpStreamEvent::Chunk { .. })));
    assert!(events
        .iter()
        .any(|evt| matches!(evt, SafeHttpStreamEvent::End)));
}

#[test]
fn w2d_no_proxy_matching_supports_wildcards_domains_ips_cidrs_and_ports() {
    // 通配与精确/后缀域名匹配
    assert!(matches_no_proxy_list("*", "api.example.com", 443));
    assert!(matches_no_proxy_list("ollama.local", "ollama.local", 11434));
    assert!(matches_no_proxy_list("example.com", "api.example.com", 443));
    assert!(matches_no_proxy_list(
        ".example.com",
        "api.example.com",
        443
    ));
    assert!(matches_no_proxy_list(".example.com", "example.com", 443));
    assert!(!matches_no_proxy_list(
        ".example.com",
        "badexample.com",
        443
    ));
    assert!(matches_no_proxy_list("*.local", "nas.local", 8080));
    assert!(!matches_no_proxy_list("*.local", "local", 8080));
    assert!(!matches_no_proxy_list("*.local", "notlocal", 8080));

    // IP 字面量、IPv4/IPv6 CIDR 与可选端口限定
    let default_list = "localhost,127.0.0.1,[::1],127.0.0.0/8,10.0.0.0/8,172.16.0.0/12,192.168.0.0/16,fc00::/7,*.local";
    assert!(matches_no_proxy_list(default_list, "192.168.1.20", 11434));
    assert!(matches_no_proxy_list(default_list, "10.2.3.4", 8080));
    assert!(matches_no_proxy_list(default_list, "172.31.255.254", 8080));
    assert!(!matches_no_proxy_list(default_list, "172.32.0.1", 8080));
    assert!(matches_no_proxy_list(default_list, "[fd12:3456::1]", 11434));
    assert!(!matches_no_proxy_list(default_list, "[2001:db8::1]", 443));
    assert!(!matches_no_proxy_list(default_list, "api.openai.com", 443));

    assert!(matches_no_proxy_list(
        "192.168.1.20:11434,[fd00::1]:8080,internal.corp:8443",
        "192.168.1.20",
        11434
    ));
    assert!(!matches_no_proxy_list(
        "192.168.1.20:11434",
        "192.168.1.20",
        8080
    ));
    assert!(matches_no_proxy_list("[fd00::1]:8080", "[fd00::1]", 8080));
    assert!(!matches_no_proxy_list("[fd00::1]:8080", "[fd00::1]", 9090));
    assert!(matches_no_proxy_list(
        "internal.corp:8443",
        "sub.internal.corp",
        8443
    ));
    assert!(!matches_no_proxy_list(
        "internal.corp:8443",
        "sub.internal.corp",
        443
    ));
}

#[tokio::test]
async fn w2d_no_proxy_bypasses_lan_deadlock_while_keeping_metadata_blocked() {
    let _serial = global_test_serial_async().await;
    let _env = EnvVarGuard::clear(PROXY_ENV_VARS);

    std::env::set_var("HTTP_PROXY", "http://127.0.0.1:8756");
    std::env::set_var("HTTPS_PROXY", "http://127.0.0.1:8756");
    std::env::set_var("no_proxy", "192.168.0.0/16,fc00::/7,*.local");

    let lan_v4 = validate_outbound_url_policy("http://192.168.1.20:11434/api/tags")
        .expect("RFC1918 LAN HTTP allowed");
    assert!(
        !should_use_proxy_for_url(&lan_v4),
        "NO_PROXY/no_proxy CIDR match must bypass HTTP_PROXY for LAN IPv4"
    );

    let lan_ula = validate_outbound_url_policy("http://[fd12:3456::1]:11434/api/tags")
        .expect("ULA LAN HTTP allowed");
    assert!(
        !should_use_proxy_for_url(&lan_ula),
        "NO_PROXY/no_proxy CIDR match must bypass HTTP_PROXY for IPv6 ULA"
    );

    let lan_mdns = validate_outbound_url_policy("http://ollama.local:11434/api/tags")
        .expect(".local LAN HTTP allowed");
    assert!(
        !should_use_proxy_for_url(&lan_mdns),
        "NO_PROXY/no_proxy *.local must bypass HTTP_PROXY"
    );

    // 命中 NO_PROXY 的 .local 端到端直连（不经不可达 HTTP_PROXY），仍通过 DNS Pinning 校验。
    std::env::set_var("HTTP_PROXY", "http://127.0.0.1:1");
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let srv = tokio::spawn(async move {
        let (mut s, _) = listener.accept().await.unwrap();
        let mut buf = [0u8; 1024];
        let _ = s.read(&mut buf).await;
        s.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok")
            .await
            .unwrap();
    });
    let mut events = Vec::new();
    execute_safe_http_request(
        SafeHttpRequest {
            request_id: "w2d-lan-no-proxy-bypass".into(),
            url: format!("http://ollama.local:{port}/api/tags"),
            method: Some("GET".into()),
            headers: None,
            body_base64: None,
            timeout_ms: Some(5_000),
            connect_timeout_ms: None,
            vault_auth: None,
            redirect: None,
        },
        |_, p| async move { Ok(vec![SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), p)]) },
        |ev| {
            events.push(ev);
            Ok(())
        },
    )
    .await
    .expect("NO_PROXY-matched .local host must connect directly without proxy deadlock");
    srv.await.unwrap();
    assert!(matches!(
        events.first(),
        Some(SafeHttpStreamEvent::Headers { status: 200, .. })
    ));

    // 未命中 NO_PROXY 的公网 HTTPS 仍使用 HTTPS_PROXY。
    let public_https = reqwest::Url::parse("https://api.github.com/repos/a/b").unwrap();
    assert_eq!(
        resolve_configured_proxy_for_url(&public_https).expect("valid proxy"),
        Some("http://127.0.0.1:8756".to_string())
    );

    // 即使设置 NO_PROXY=*，云元数据与 AWS IMDSv2 仍被无条件拦截。
    std::env::set_var("NO_PROXY", "*");
    assert!(validate_outbound_url_policy("http://169.254.169.254/latest/meta-data/").is_err());
    assert!(validate_outbound_url_policy("http://[fd00:ec2::254]/latest/meta-data/").is_err());
    assert!(!is_private_lan_ip(IpAddr::V6(
        "fd00:ec2::254".parse().unwrap()
    )));
    assert_eq!(
        resolve_configured_proxy_for_url(&public_https).expect("bypassed by *"),
        None
    );

    // 非法或指向云元数据的代理配置必须 fail-closed。
    std::env::remove_var("NO_PROXY");
    std::env::remove_var("no_proxy");
    std::env::set_var("HTTPS_PROXY", "http://169.254.169.254:80");
    assert!(resolve_configured_proxy_for_url(&public_https).is_err());
    std::env::set_var("HTTPS_PROXY", "file:///etc/passwd");
    assert!(resolve_configured_proxy_for_url(&public_https).is_err());
}

#[tokio::test]
async fn issue136_3_proxy_mode_still_enforces_dns_ssrf_validation() {
    let _serial = global_test_serial_async().await;
    let _env = EnvVarGuard::clear(PROXY_ENV_VARS);
    std::env::set_var("HTTPS_PROXY", "http://127.0.0.1:8756");

    for blocked_ip in [
        IpAddr::V4(Ipv4Addr::new(127, 0, 0, 1)),
        IpAddr::V4(Ipv4Addr::new(169, 254, 169, 254)),
        IpAddr::V4(Ipv4Addr::new(10, 0, 0, 8)),
    ] {
        let err = execute_safe_http_request(
            SafeHttpRequest {
                request_id: "proxy-ssrf-rebind".into(),
                url: "https://rebind.attacker.example/v1/chat".into(),
                method: Some("GET".into()),
                headers: None,
                body_base64: None,
                timeout_ms: Some(1_000),
                connect_timeout_ms: None,
                vault_auth: None,
                redirect: None,
            },
            move |_, port| async move { Ok(vec![SocketAddr::new(blocked_ip, port)]) },
            |_| Ok(()),
        )
        .await
        .expect_err("proxied domain resolving to private/metadata IP must be rejected");
        assert!(
            err.contains("DNS rebinding SSRF prevention"),
            "expected SSRF rejection for {blocked_ip}, got: {err}"
        );
    }
}

#[tokio::test]
async fn issue196_7_connect_timeout_ms_deserializes_clamps_and_validates_vault_auth() {
    let _serial = global_test_serial_async().await;
    let _vault_serial = crate::credential_vault::vault_test_serial_async().await;
    let _vault_guard = SafeHttpVaultGuard::install();
    let _env = EnvVarGuard::clear(PROXY_ENV_VARS);

    // 1) resolve_connect_timeout_ms defaults, clamps floor & ceiling cleanly
    assert_eq!(resolve_connect_timeout_ms(None), DEFAULT_CONNECT_TIMEOUT_MS);
    assert_eq!(
        resolve_connect_timeout_ms(Some(0)),
        DEFAULT_CONNECT_TIMEOUT_MS
    );
    assert_eq!(resolve_connect_timeout_ms(Some(10)), MIN_CONNECT_TIMEOUT_MS);
    assert_eq!(resolve_connect_timeout_ms(Some(3_500)), 3_500);
    assert_eq!(
        resolve_connect_timeout_ms(Some(MAX_REQUEST_TIMEOUT_MS + 99_999)),
        MAX_REQUEST_TIMEOUT_MS
    );

    // 2) SafeHttpRequest JSON camelCase deserialization preserves connectTimeoutMs and defaults to None when omitted
    let parsed_with: SafeHttpRequest = serde_json::from_str(
        r#"{"requestId":"r-ct-1","url":"https://api.openai.com/v1/chat/completions","connectTimeoutMs":4200}"#,
    )
    .expect("deserialize with connectTimeoutMs");
    assert_eq!(parsed_with.connect_timeout_ms, Some(4_200));

    let parsed_without: SafeHttpRequest = serde_json::from_str(
        r#"{"requestId":"r-ct-2","url":"https://api.openai.com/v1/chat/completions"}"#,
    )
    .expect("deserialize without connectTimeoutMs");
    assert_eq!(parsed_without.connect_timeout_ms, None);

    // 3) build_hop_client separates pool entries by effective connect_timeout_ms and executes cleanly
    let validated =
        validate_outbound_url_policy("https://api.openai.com/v1/chat/completions").unwrap();
    let pinned = [SocketAddr::new(
        IpAddr::V4(Ipv4Addr::new(93, 184, 216, 34)),
        443,
    )];
    assert!(build_hop_client(&validated, Some(&pinned), Some(2_500)).is_ok());
    assert!(build_hop_client(&validated, Some(&pinned), Some(8_000)).is_ok());

    // 4) End-to-end loopback request with explicit connect_timeout_ms + SafeHttpVaultAuth header injection
    let key = format!("llm-key:issue196-7-{}", uuid::Uuid::new_v4().simple());
    crate::credential_vault::vault_put_secret(key.clone(), "sk-1967-secret".to_string())
        .expect("seed vault");

    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let srv = tokio::spawn(async move {
        let (mut s, _) = listener.accept().await.unwrap();
        let mut buf = [0u8; 2048];
        let n = s.read(&mut buf).await.unwrap_or(0);
        let req_raw = String::from_utf8_lossy(&buf[..n]).to_string();
        s.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok")
            .await
            .unwrap();
        req_raw
    });

    let mut events = Vec::new();
    execute_safe_http_request(
        SafeHttpRequest {
            request_id: "issue196-7-loopback-vault".into(),
            url: format!("http://127.0.0.1:{port}/v1/chat/completions"),
            method: Some("POST".into()),
            headers: Some(vec![("Content-Type".into(), "application/json".into())]),
            body_base64: Some(base64::engine::general_purpose::STANDARD.encode(b"{}")),
            timeout_ms: Some(5_000),
            connect_timeout_ms: Some(2_000),
            redirect: None,
            vault_auth: Some(SafeHttpVaultAuth {
                vault_key: key.clone(),
                header_name: "Authorization".into(),
                value_prefix: Some("Bearer ".into()),
            }),
        },
        |_, _| async { Ok(vec![]) },
        |ev| {
            events.push(ev);
            Ok(())
        },
    )
    .await
    .expect("loopback vault_auth + connect_timeout_ms request should succeed");
    let received_raw = srv.await.unwrap();
    assert!(
        received_raw
            .to_ascii_lowercase()
            .contains("authorization: bearer sk-1967-secret"),
        "expected injected Authorization header, got: {received_raw}"
    );
    assert!(matches!(
        events.first(),
        Some(SafeHttpStreamEvent::Headers { status: 200, .. })
    ));

    // 5) SafeHttpVaultAuth rejects plaintext non-loopback HTTP even with valid vault_key
    let lan_err = execute_safe_http_request(
        SafeHttpRequest {
            request_id: "issue196-7-lan-vault-reject".into(),
            url: "http://192.168.1.99:11434/v1/chat/completions".into(),
            method: Some("POST".into()),
            headers: None,
            body_base64: None,
            timeout_ms: Some(2_000),
            connect_timeout_ms: Some(1_000),
            redirect: None,
            vault_auth: Some(SafeHttpVaultAuth {
                vault_key: key.clone(),
                header_name: "Authorization".into(),
                value_prefix: Some("Bearer ".into()),
            }),
        },
        |_, _| async { Ok(vec![]) },
        |_| Ok(()),
    )
    .await
    .expect_err("vault_auth over plaintext non-loopback HTTP must be rejected");
    assert!(lan_err.contains("[SEC-VAULT-AUTH]"), "got: {lan_err}");

    let _ = crate::credential_vault::vault_delete_secret(key);
}

#[tokio::test]
async fn execute_safe_http_request_blocks_302_when_redirect_error_is_set() {
    let _serial = global_test_serial_async().await;
    let _env = EnvVarGuard::clear(PROXY_ENV_VARS);

    let next_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let next_port = next_listener.local_addr().unwrap().port();
    let next_hit = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
    let next_hit_clone = std::sync::Arc::clone(&next_hit);
    let next_srv = tokio::spawn(async move {
        if let Ok(Ok((mut sock, _))) =
            tokio::time::timeout(Duration::from_millis(300), next_listener.accept()).await
        {
            next_hit_clone.store(true, std::sync::atomic::Ordering::SeqCst);
            let mut buf = [0u8; 512];
            let _ = sock.read(&mut buf).await;
            let _ = sock
                .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok")
                .await;
        }
    });

    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let srv = tokio::spawn(async move {
        let (mut sock, _) = listener.accept().await.unwrap();
        let mut buf = [0u8; 1024];
        let _ = sock.read(&mut buf).await;
        let resp = format!(
            "HTTP/1.1 302 Found\r\nLocation: http://127.0.0.1:{next_port}/next\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
        );
        sock.write_all(resp.as_bytes()).await.unwrap();
    });

    let mut events = Vec::new();
    let err = execute_safe_http_request(
        SafeHttpRequest {
            request_id: "fix1-redirect-error".into(),
            url: format!("http://127.0.0.1:{port}/api/tags"),
            method: Some("GET".into()),
            headers: None,
            body_base64: None,
            timeout_ms: Some(5_000),
            connect_timeout_ms: None,
            vault_auth: None,
            redirect: Some("error".into()),
        },
        |_, _| async { Ok(vec![]) },
        |ev| {
            events.push(ev);
            Ok(())
        },
    )
    .await
    .expect_err("redirect='error' must fail-closed on 302 without following");

    srv.await.unwrap();
    next_srv.await.unwrap();
    assert!(
        err.contains("[SEC-02]") && err.to_ascii_lowercase().contains("redirect"),
        "expected redirect blocked error, got: {err}"
    );
    assert!(
        !next_hit.load(std::sync::atomic::Ordering::SeqCst),
        "redirect target must never be contacted when redirect='error'"
    );
    assert!(
        events.is_empty(),
        "no Headers event should be emitted when 302 is blocked"
    );
}
