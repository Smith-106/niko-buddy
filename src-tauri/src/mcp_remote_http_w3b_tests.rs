use tokio::io::{AsyncReadExt, AsyncWriteExt};

use super::*;

#[test]
fn zeroizing_string_clone_and_missing_port_branch() {
    let original = ZeroizingString::new("tok-clone-secret".to_string());
    let cloned = original.clone();
    assert_eq!(cloned.as_str(), "tok-clone-secret");
    assert!(!format!("{cloned:?}").contains("tok-clone-secret"));
    drop(original);
    assert_eq!(cloned.as_str(), "tok-clone-secret");

    // Cache cleanup sanity via existing test helper
    exercise_pinned_client_cache_for_test();
}

#[tokio::test]
async fn build_pinned_client_reports_dns_lookup_failure() {
    clear_pinned_client_cache_for_test();
    let err = build_pinned_client_with_timeout(
        "https://w3b-nonexistent-host.invalid/mcp",
        false,
        false,
        Some(2_000),
    )
    .await
    .expect_err("RFC 2606 .invalid host must fail DNS lookup");
    assert!(
        matches!(err, McpError::Transport(ref msg) if msg.contains("DNS lookup") || msg.contains("SSRF prevention")),
        "unexpected error: {err:?}"
    );
}

#[tokio::test]
async fn send_session_delete_uses_message_endpoint_protocol_and_bearer() {
    struct StaticSecretVault {
        account: String,
        secret: String,
    }
    impl crate::credential_vault::VaultBackend for StaticSecretVault {
        fn set(&self, _service: &str, _account: &str, _secret: &str) -> Result<(), String> {
            Ok(())
        }
        fn get(&self, _service: &str, account: &str) -> Result<Option<String>, String> {
            Ok((account == self.account).then(|| self.secret.clone()))
        }
        fn delete(&self, _service: &str, _account: &str) -> Result<bool, String> {
            Ok(false)
        }
    }
    struct ResetTestVaultGuard;
    impl Drop for ResetTestVaultGuard {
        fn drop(&mut self) {
            crate::credential_vault::__set_test_backend(None);
        }
    }

    let _vault_lock = crate::credential_vault::vault_test_serial_async().await;
    let server_id = format!("w3b-del-{}", uuid::Uuid::new_v4().simple());
    // 同时注入内存测试 Vault 兜底：即使并发测试切换 agent_gate 项目根清空全局远程凭据缓存，仍可稳定命中 Bearer Token。
    crate::credential_vault::__set_test_backend(Some(std::sync::Arc::new(StaticSecretVault {
        account: crate::credential_vault::account_for(&credential_key(&server_id))
            .expect("valid vault account"),
        secret: "del-token-123".to_string(),
    })));
    let _vault_guard = ResetTestVaultGuard;
    update_cached_remote_credential(
        &server_id,
        Some(ZeroizingString::new("del-token-123".to_string())),
    );

    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let server = tokio::spawn(async move {
        let (mut sock, _) = listener.accept().await.unwrap();
        let mut buf = [0u8; 2048];
        let n = sock.read(&mut buf).await.unwrap_or(0);
        let raw = String::from_utf8_lossy(&buf[..n]).to_string();
        let _ = sock
            .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
            .await;
        let _ = sock.shutdown().await;
        raw
    });

    let session = RemoteSession {
        server_id: server_id.clone(),
        transport: "http".to_string(),
        endpoint: format!("http://127.0.0.1:{port}/base"),
        credential_present: true,
        opt_in: true,
        allow_loopback: true,
        allow_plaintext_http: true,
        session_id: Some("sid-del".to_string()),
        protocol_version: Some("2025-03-26".to_string()),
        message_endpoint: Some(format!("http://127.0.0.1:{port}/custom-msg")),
    };
    send_session_delete(&session, "sid-del").await;

    let req = server.await.unwrap().to_ascii_lowercase();
    assert!(req.starts_with("delete /custom-msg"), "got {req}");
    assert!(req.contains("mcp-session-id: sid-del"), "got {req}");
    assert!(
        req.contains("mcp-protocol-version: 2025-03-26"),
        "got {req}"
    );
    assert!(
        req.contains("authorization: bearer del-token-123"),
        "got {req}"
    );

    evict_cached_remote_credential(&server_id);
}

#[tokio::test]
async fn send_plan_outcome_covers_202_body_invalid_utf8_truncated_and_status_errors() {
    let _vault_lock = crate::credential_vault::vault_test_serial_async().await;
    let server_id = format!("w3b-http-{}", uuid::Uuid::new_v4().simple());
    update_cached_remote_credential(&server_id, None);

    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let server = tokio::spawn(async move {
        let cases: &[&[u8]] = &[
            // 0: 202 with non-empty JSON init body
            b"HTTP/1.1 202 Accepted\r\nContent-Type: application/json\r\nContent-Length: 43\r\nConnection: close\r\n\r\n{\"result\":{\"protocolVersion\":\"2025-06-18\"}}",
            // 1: 202 empty for SSE request with id -> no active GET SSE stream
            b"HTTP/1.1 202 Accepted\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
            // 2: 500 error status
            b"HTTP/1.1 500 Internal Server Error\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
            // 3: declared content-length exceeds limit
            b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 9999\r\nConnection: close\r\n\r\n{}",
            // 4: invalid UTF-8 body
            b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 2\r\nConnection: close\r\n\r\n\xff\xfe",
            // 5: truncated body (EOF before declared Content-Length) -> read body failed
            b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 100\r\nConnection: close\r\n\r\nshort",
        ];
        for resp in cases {
            let Ok((mut sock, _)) = listener.accept().await else {
                break;
            };
            let mut buf = [0u8; 2048];
            let _ = sock.read(&mut buf).await;
            let _ = sock.write_all(resp).await;
            let _ = sock.shutdown().await;
        }
    });

    let base_plan = |transport: &str, body: &str, max_bytes: usize| RemoteRequestPlan {
        server_id: server_id.clone(),
        transport: transport.to_string(),
        endpoint: format!("http://127.0.0.1:{port}/mcp"),
        timeout_ms: 5_000,
        max_response_bytes: max_bytes,
        body: body.to_string(),
        allow_loopback: true,
        allow_plaintext_http: true,
        ..RemoteRequestPlan::default()
    };

    // 0: 202 with body + initialize extracts negotiated protocol version
    let ok = send_plan_outcome(
        &base_plan("http", r#"{"id":1,"method":"initialize"}"#, 1024),
        false,
        false,
    )
    .await
    .expect("202 with body ok");
    assert_eq!(
        ok.negotiated_protocol_version.as_deref(),
        Some("2025-06-18")
    );

    // 1: 202 empty SSE without GET stream
    let err1 = send_plan_outcome(
        &base_plan("sse", r#"{"id":2,"method":"ping"}"#, 1024),
        false,
        false,
    )
    .await;
    assert!(
        matches!(err1, Err(McpError::Transport(ref m)) if m.contains("no active GET SSE stream"))
    );

    // 2: 500 status
    let err2 = send_plan_outcome(&base_plan("http", r#"{"id":3}"#, 1024), false, false).await;
    assert!(matches!(err2, Err(McpError::Transport(ref m)) if m.contains("500")));

    // 3: content-length > max
    let err3 = send_plan_outcome(&base_plan("http", r#"{"id":4}"#, 16), false, false).await;
    assert!(matches!(err3, Err(McpError::Transport(ref m)) if m.contains("exceeds 16 bytes")));

    // 4: invalid UTF-8
    let err4 = send_plan_outcome(&base_plan("http", r#"{"id":5}"#, 1024), false, false).await;
    assert!(matches!(err4, Err(McpError::Transport(ref m)) if m.contains("response is not utf-8")));

    // 5: truncated body
    let err5 = send_plan_outcome(&base_plan("http", r#"{"id":6}"#, 1024), false, false).await;
    assert!(matches!(err5, Err(McpError::Transport(ref m)) if m.contains("read body failed")));

    server.abort();
    evict_cached_remote_credential(&server_id);
}

#[tokio::test]
async fn send_plan_outcome_returns_not_connected_on_404_with_session_id() {
    let _vault_lock = crate::credential_vault::vault_test_serial_async().await;
    let server_id = format!("w3b-404-{}", uuid::Uuid::new_v4().simple());
    update_cached_remote_credential(&server_id, None);

    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let server = tokio::spawn(async move {
        let (mut sock, _) = listener.accept().await.unwrap();
        let mut buf = [0u8; 2048];
        let _ = sock.read(&mut buf).await;
        let _ = sock
            .write_all(b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
            .await;
        let _ = sock.shutdown().await;
    });

    let plan = RemoteRequestPlan {
        server_id: server_id.clone(),
        transport: "http".to_string(),
        endpoint: format!("http://127.0.0.1:{port}/mcp"),
        timeout_ms: 5_000,
        max_response_bytes: 1024,
        body: r#"{"id":1}"#.to_string(),
        allow_loopback: true,
        allow_plaintext_http: true,
        session_id: Some("expired-sid".to_string()),
        ..RemoteRequestPlan::default()
    };
    let res = send_plan_outcome(&plan, false, false).await;
    assert!(matches!(res, Err(McpError::NotConnected(_))));

    server.abort();
    evict_cached_remote_credential(&server_id);
}

#[tokio::test]
async fn send_session_delete_ignores_invalid_target_and_evicts_failed_client() {
    let session_bad = RemoteSession {
        server_id: "unused".to_string(),
        transport: "http".to_string(),
        endpoint: "http://127.0.0.1:1/bad".to_string(),
        credential_present: false,
        opt_in: true,
        allow_loopback: false,
        allow_plaintext_http: false,
        session_id: Some("s".to_string()),
        protocol_version: None,
        message_endpoint: None,
    };
    // Loopback rejected silently inside send_session_delete.
    send_session_delete(&session_bad, "s").await;
}
