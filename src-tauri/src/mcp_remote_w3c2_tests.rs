// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use super::*;

struct TempDirGuard(std::path::PathBuf);

impl TempDirGuard {
    fn new(tag: &str) -> Self {
        let dir = std::env::temp_dir().join(format!(
            "nb-mcp-remote-w3c2-{tag}-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(&dir).expect("mkdir");
        Self(dir)
    }
    fn path(&self) -> &Path {
        &self.0
    }
}

impl Drop for TempDirGuard {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

#[test]
fn w3c2_ingest_remote_payload_rejects_bad_paths_and_non_regular_target() {
    let tmp = TempDirGuard::new("ingest");
    let root = tmp.path();
    let payload = RemotePayload {
        server_id: "srv-w3c2".to_string(),
        transport: "http".to_string(),
        origin: "https://example.com".to_string(),
        body: "hello".to_string(),
        audit_pending: true,
    };

    assert!(ingest_remote_payload(root, "out.md", &payload, AuditVerdict::Block).is_err());

    let mut local_payload = payload.clone();
    local_payload.audit_pending = false;
    assert!(ingest_remote_payload(root, "out.md", &local_payload, AuditVerdict::Allow).is_err());

    let mut no_origin = payload.clone();
    no_origin.origin = "   ".to_string();
    assert!(ingest_remote_payload(root, "out.md", &no_origin, AuditVerdict::Allow).is_err());

    for bad in ["", "a:b.md", "../escape.md", "CON.md", "."] {
        assert!(
            ingest_remote_payload(root, bad, &payload, AuditVerdict::Allow).is_err(),
            "must reject target={bad:?}"
        );
    }
    #[cfg(not(windows))]
    assert!(ingest_remote_payload(root, "/etc/passwd", &payload, AuditVerdict::Allow).is_err());
    #[cfg(windows)]
    assert!(ingest_remote_payload(root, r"C:\Windows\x", &payload, AuditVerdict::Allow).is_err());

    let dir_target = root.join("as-dir");
    std::fs::create_dir_all(&dir_target).unwrap();
    assert!(ingest_remote_payload(root, "as-dir", &payload, AuditVerdict::Allow).is_err());

    #[cfg(unix)]
    {
        let real = root.join("real.md");
        std::fs::write(&real, b"r").unwrap();
        let sym = root.join("sym.md");
        std::os::unix::fs::symlink(&real, &sym).unwrap();
        assert!(ingest_remote_payload(root, "sym.md", &payload, AuditVerdict::Allow).is_err());
    }
}

#[test]
fn w3c2_parse_remote_host_ipv6_and_close_empty_server_id() {
    let url = reqwest::Url::parse("https://[2606:2800:220:1:248:1893:25c8:1946]/mcp").unwrap();
    assert!(matches!(parse_remote_host(&url), Ok(RemoteHost::Ip(_))));
    assert!(mcp_remote_close("   ").is_err());
    let tmp = TempDirGuard::new("count");
    let _ = open_session_count_for_project(tmp.path());
}

#[test]
fn w3c4_audit_verdict_redact_endpoint_and_validation_edges() {
    assert_eq!(AuditVerdict::parse("ALLOW").unwrap(), AuditVerdict::Allow);
    assert_eq!(AuditVerdict::parse("block").unwrap(), AuditVerdict::Block);
    assert_eq!(
        AuditVerdict::parse(" Review ").unwrap(),
        AuditVerdict::Review
    );
    assert!(AuditVerdict::parse("unknown").is_err());

    let redacted = redact_endpoint("https://user:secret@example.com/mcp?tok=abc\n");
    assert!(!redacted.contains("secret"), "{redacted}");
    assert!(!redacted.contains("tok=abc"), "{redacted}");
    assert!(!redacted.contains('\n'), "{redacted}");
    assert!(redacted.ends_with("?***"), "{redacted}");

    let bad_urls = [
        "",
        "https://\texample.com/mcp",
        "ftp://example.com/mcp",
        "https://user:pass@example.com/mcp",
        "https://[::1/mcp",
        "https://example.com:bad/mcp",
        "https:///mcp",
        "https://sub.localhost/mcp",
        "http://example.com/mcp",
    ];
    for url in bad_urls {
        assert!(
            validate_remote_endpoint_with_policy(url, false, false).is_err(),
            "expected invalid endpoint: {url:?}"
        );
    }

    let tmp = TempDirGuard::new("connect-empty");
    let err = mcp_remote_connect_with_overrides(tmp.path(), "   ", None, None);
    assert!(matches!(err, Err(McpError::NotConnected(_))));

    let cfg = mcp_transport_set_mode_with_policy(tmp.path(), "stdio", false, false, false);
    assert!(cfg.is_ok());
}

#[test]
fn w3c5_live_session_count_scope_deny_and_unix_symlink_parent_escape() {
    let tmp = TempDirGuard::new("w3c5-sess");
    let root = tmp.path();

    // L740: open_session_count_for_project with a live session actually inside SESSIONS.
    let proj_key = canonical_project_key(root);
    let skey = session_key(&proj_key, "w3c5-cnt-srv");
    let live_session = RemoteSession {
        server_id: "w3c5-cnt-srv".to_string(),
        transport: "http".to_string(),
        endpoint: "https://example.com/mcp".to_string(),
        credential_present: false,
        opt_in: true,
        allow_loopback: false,
        allow_plaintext_http: false,
        session_id: None,
        protocol_version: None,
        message_endpoint: None,
    };
    {
        let mut guard = sessions();
        let map = guard.get_or_insert_with(HashMap::new);
        map.insert(
            skey.clone(),
            StoredRemoteSession {
                session: live_session,
            },
        );
    }
    assert!(open_session_count_for_project(root) >= 1);
    {
        let mut guard = sessions();
        if let Some(map) = guard.as_mut() {
            map.remove(&skey);
        }
    }

    // L851: Unix symlink parent escaping project root must be blocked after canonicalization.
    #[cfg(unix)]
    {
        let outside = TempDirGuard::new("w3c5-outside");
        let link_parent = root.join("esc-dir");
        std::os::unix::fs::symlink(outside.path(), &link_parent).expect("symlink dir");
        let payload = RemotePayload {
            server_id: "srv-w3c5".to_string(),
            transport: "http".to_string(),
            origin: "https://example.com".to_string(),
            body: "blocked".to_string(),
            audit_pending: true,
        };
        let err = ingest_remote_payload(root, "esc-dir/out.md", &payload, AuditVerdict::Allow)
            .expect_err("symlink parent escape must be rejected");
        assert!(matches!(err, McpError::AuditBlocked(_)), "got: {err:?}");
    }
}

#[test]
fn w3c5_mcp_remote_close_enforces_fs_scope() {
    let _serial = crate::tauri_test_harness::global_test_serial();
    let tmp = TempDirGuard::new("w3c5-close-scope");
    let root_str = tmp.path().to_string_lossy().to_string();

    // L1076: mcp_remote_close with Some(project_path) fails fs_scope when denied.
    let err = crate::fs_scope::with_test_scope_override(true, None, || {
        tauri::async_runtime::block_on(api::mcp_remote_close(
            Some(root_str),
            "w3c5-close-srv".to_string(),
        ))
    })
    .expect_err("unregistered mcp_remote_close must fail fs_scope");
    assert!(err.contains("FS_SCOPE_DENIED"), "got: {err}");
}

#[derive(Default)]
struct W3c6MemoryVault {
    entries: Mutex<HashMap<(String, String), String>>,
}

impl crate::credential_vault::VaultBackend for W3c6MemoryVault {
    fn set(&self, service: &str, account: &str, secret: &str) -> Result<(), String> {
        self.entries
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .insert(
                (service.to_string(), account.to_string()),
                secret.to_string(),
            );
        Ok(())
    }

    fn get(&self, service: &str, account: &str) -> Result<Option<String>, String> {
        Ok(self
            .entries
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get(&(service.to_string(), account.to_string()))
            .cloned())
    }

    fn delete(&self, service: &str, account: &str) -> Result<bool, String> {
        Ok(self
            .entries
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(&(service.to_string(), account.to_string()))
            .is_some())
    }
}

struct W3c6FailingVault(&'static str);

impl crate::credential_vault::VaultBackend for W3c6FailingVault {
    fn set(&self, _service: &str, _account: &str, _secret: &str) -> Result<(), String> {
        Err(self.0.to_string())
    }

    fn get(&self, _service: &str, _account: &str) -> Result<Option<String>, String> {
        Err(self.0.to_string())
    }

    fn delete(&self, _service: &str, _account: &str) -> Result<bool, String> {
        Err(self.0.to_string())
    }
}

struct W3c6VaultScope;

impl W3c6VaultScope {
    fn install(backend: std::sync::Arc<dyn crate::credential_vault::VaultBackend>) -> Self {
        crate::mcp_remote_http::clear_remote_credential_cache();
        crate::credential_vault::__set_test_backend(Some(backend));
        Self
    }
}

impl Drop for W3c6VaultScope {
    fn drop(&mut self) {
        crate::mcp_remote_http::clear_remote_credential_cache();
        crate::credential_vault::__set_test_backend(None);
    }
}

async fn w3c6_read_http_request_full(s: &mut tokio::net::TcpStream) {
    use tokio::io::AsyncReadExt;

    let mut buf = Vec::with_capacity(1024);
    let mut chunk = [0u8; 1024];
    let mut expected_total: Option<usize> = None;

    while buf.len() < 16 * 1024 {
        let Ok(Ok(n)) =
            tokio::time::timeout(std::time::Duration::from_secs(2), s.read(&mut chunk)).await
        else {
            break;
        };
        if n == 0 {
            break;
        }
        buf.extend_from_slice(&chunk[..n]);
        if expected_total.is_none() {
            if let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
                let header_end = pos + 4;
                let headers = String::from_utf8_lossy(&buf[..pos]);
                let content_len = headers
                    .lines()
                    .find_map(|line| {
                        let (k, v) = line.split_once(':')?;
                        if k.trim().eq_ignore_ascii_case("content-length") {
                            v.trim().parse::<usize>().ok()
                        } else {
                            None
                        }
                    })
                    .unwrap_or(0);
                expected_total = Some((header_end + content_len).min(16 * 1024));
            }
        }
        if let Some(total) = expected_total {
            if buf.len() >= total {
                break;
            }
        }
    }
}

#[test]
fn w3c6_mcp_remote_config_close_scope_and_ingest_errors() {
    let vault = crate::credential_vault::vault_test_serial();
    let vault_scope = W3c6VaultScope::install(std::sync::Arc::new(W3c6MemoryVault::default()));

    let tmp1 = TempDirGuard::new("w3c6-p1");
    let tmp2 = TempDirGuard::new("w3c6-p2");
    let root1 = tmp1.path();
    let root2 = tmp2.path();

    // L119: set_server_override_checked with valid endpoint, whitespace endpoint, and None.
    assert!(mcp_transport_set_server_override_checked(
        root1,
        "w3c6-ov",
        Some(crate::mcp_transport::ServerTransportOverride {
            transport: Some("http".to_string()),
            allow_http: Some(true),
            allow_loopback: None,
            allow_plaintext_http: None,
            endpoint: Some("https://example.com/mcp".to_string()),
        }),
    )
    .is_ok());
    assert!(mcp_transport_set_server_override_checked(
        root1,
        "w3c6-ov",
        Some(crate::mcp_transport::ServerTransportOverride {
            transport: Some("http".to_string()),
            allow_http: Some(true),
            allow_loopback: None,
            allow_plaintext_http: None,
            endpoint: Some("   ".to_string()),
        }),
    )
    .is_ok());
    assert!(mcp_transport_set_server_override_checked(root1, "w3c6-ov", None).is_ok());

    // L543: malformed transport name in config causes connect to return TransportUnsupported.
    let cfg_path1 = mcp_transport::transport_config_path(root1);
    std::fs::create_dir_all(cfg_path1.parent().unwrap()).expect("mkdir .novel");
    std::fs::write(&cfg_path1, r#"{"transport":"bogus","allow_http":true}"#).expect("write bogus");
    assert!(matches!(
        mcp_remote_connect_with_overrides(root1, "w3c6-bad-cfg", None, None),
        Err(McpError::TransportUnsupported(_))
    ));

    // L626: valid session followed by bogus transport config fails request planning.
    mcp_transport_set_mode_with_policy(root1, "http", true, true, true).expect("set mode");
    mcp_remote_connect_with_overrides(
        root1,
        "w3c6-req-bad",
        Some("http"),
        Some("https://example.com/mcp"),
    )
    .expect("connect valid");
    std::fs::write(&cfg_path1, r#"{"transport":"bogus","allow_http":true}"#).expect("write bogus");
    assert!(matches!(
        mcp_remote_request_with_timeout(root1, "w3c6-req-bad", "{}", None),
        Err(McpError::TransportUnsupported(_))
    ));
    let _ = mcp_remote_close_in_project(root1, "w3c6-req-bad");

    // L720: close_matching_sessions removes sessions across multiple projects.
    mcp_transport_set_mode_with_policy(root1, "http", true, true, true).expect("mode1");
    mcp_transport_set_mode_with_policy(root2, "http", true, true, true).expect("mode2");
    mcp_remote_connect_with_overrides(
        root1,
        "w3c6-multi",
        Some("http"),
        Some("https://example.com/mcp"),
    )
    .expect("connect1");
    mcp_remote_connect_with_overrides(
        root2,
        "w3c6-multi",
        Some("http"),
        Some("https://example.com/mcp"),
    )
    .expect("connect2");
    assert!(mcp_remote_close("w3c6-multi").expect("close multi"));

    // L838: regular file blocking parent directory creation fails cross-platform.
    let payload = RemotePayload {
        server_id: "srv-w3c6".to_string(),
        transport: "http".to_string(),
        origin: "https://example.com".to_string(),
        body: "data".to_string(),
        audit_pending: true,
    };
    let blocker = root1.join("blocker");
    std::fs::write(&blocker, b"not-a-dir").expect("write blocker");
    assert!(matches!(
        ingest_remote_payload(root1, "blocker/out.md", &payload, AuditVerdict::Allow),
        Err(McpError::Transport(_))
    ));

    // L874 & L879: Unix non-root permission errors on parent dir during ingest.
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;

        struct RestoreMode(std::path::PathBuf, u32);
        impl Drop for RestoreMode {
            fn drop(&mut self) {
                let _ = std::fs::set_permissions(&self.0, std::fs::Permissions::from_mode(self.1));
            }
        }

        let parent = root1.join("perm-dir");
        std::fs::create_dir_all(&parent).expect("mkdir perm-dir");
        let orig = std::fs::metadata(&parent)
            .expect("meta")
            .permissions()
            .mode();
        let target = parent.join("out.md");

        let g_no_exec = RestoreMode(parent.clone(), orig);
        std::fs::set_permissions(&parent, std::fs::Permissions::from_mode(0o600))
            .expect("chmod 600");
        if std::fs::symlink_metadata(&target).is_err() {
            assert!(matches!(
                ingest_remote_payload(root1, "perm-dir/out.md", &payload, AuditVerdict::Allow),
                Err(McpError::AuditBlocked(_) | McpError::Transport(_))
            ));
        }
        drop(g_no_exec);

        let g_ro = RestoreMode(parent.clone(), orig);
        std::fs::set_permissions(&parent, std::fs::Permissions::from_mode(0o555))
            .expect("chmod 555");
        let probe = parent.join("w3c6-probe.tmp");
        if std::fs::write(&probe, b"p").is_err() {
            assert!(matches!(
                ingest_remote_payload(root1, "perm-dir/out.md", &payload, AuditVerdict::Allow),
                Err(McpError::Transport(_))
            ));
        } else {
            let _ = std::fs::remove_file(&probe);
        }
        drop(g_ro);
    }

    // Drop vault lock before acquiring global_test_serial to avoid lock-order inversion.
    drop(vault_scope);
    drop(vault);

    // L937: api::mcp_transport_get_mode enforces fs_scope.
    let _global = crate::tauri_test_harness::global_test_serial();
    let root_str = root1.to_string_lossy().to_string();
    let scope_err = crate::fs_scope::with_test_scope_override(true, None, || {
        tauri::async_runtime::block_on(api::mcp_transport_get_mode(root_str))
    })
    .expect_err("unregistered mcp_transport_get_mode must fail fs_scope");
    assert!(scope_err.contains("FS_SCOPE_DENIED"), "got: {scope_err}");
}

#[tokio::test]
async fn w3c6_api_remote_request_and_vault_error_branches() {
    use tokio::io::AsyncWriteExt;

    let _vault = crate::credential_vault::vault_test_serial_async().await;
    let mem_scope = W3c6VaultScope::install(std::sync::Arc::new(W3c6MemoryVault::default()));

    let tmp = TempDirGuard::new("w3c6-api");
    let root = tmp.path();
    let root_str = root.to_string_lossy().to_string();

    // L1088: api::mcp_remote_close(None, blank) returns Err.
    assert!(api::mcp_remote_close(None, "   ".to_string())
        .await
        .is_err());

    // L1047: api::mcp_remote_request with allowed scope but no open session returns Err.
    let no_sess = api::mcp_remote_request(
        root_str.clone(),
        "w3c6-no-sess".to_string(),
        "{}".to_string(),
        None,
    )
    .await
    .expect_err("missing session must fail");
    assert!(no_sess.contains("MCP_NOT_CONNECTED"), "got: {no_sess}");

    // L896 & L898: update_session_credential_presence with matching and non-matching live sessions.
    mcp_transport_set_mode_with_policy(root, "http", true, true, true).expect("mode");
    mcp_remote_connect_with_overrides(
        root,
        "w3c6-cred-srv",
        Some("http"),
        Some("https://example.com/mcp"),
    )
    .expect("connect cred srv");
    mcp_remote_connect_with_overrides(
        root,
        "w3c6-other-srv",
        Some("http"),
        Some("https://example.com/mcp"),
    )
    .expect("connect other srv");
    assert!(
        api::mcp_remote_set_credential("w3c6-cred-srv".into(), "tok-1".into())
            .await
            .expect("set cred")
    );
    assert!(api::mcp_remote_has_credential("w3c6-cred-srv".into())
        .await
        .expect("has cred"));
    assert!(api::mcp_remote_delete_credential("w3c6-cred-srv".into())
        .await
        .expect("del cred"));
    let _ = mcp_remote_close_in_project(root, "w3c6-cred-srv");
    let _ = mcp_remote_close_in_project(root, "w3c6-other-srv");

    // L1054: api::mcp_remote_request with session_id=None receiving HTTP 500 returns Transport Err.
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let (stop_tx, mut stop_rx) = tokio::sync::oneshot::channel::<()>();
    let srv = tokio::spawn(async move {
        let mut s = tokio::select! {
            _ = &mut stop_rx => return,
            res = listener.accept() => match res {
                Ok((sock, _)) => sock,
                Err(_) => return,
            },
        };
        w3c6_read_http_request_full(&mut s).await;
        let _ = s
            .write_all(
                b"HTTP/1.1 500 Internal Server Error\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
            )
            .await;
        let _ = s.shutdown().await;
    });
    mcp_remote_connect_with_overrides(
        root,
        "w3c6-http-500",
        Some("http"),
        Some(&format!("http://127.0.0.1:{port}/mcp")),
    )
    .expect("connect http 500");
    let req_err = api::mcp_remote_request(
        root_str,
        "w3c6-http-500".into(),
        r#"{"jsonrpc":"2.0","id":1,"method":"ping"}"#.into(),
        Some(3_000),
    )
    .await
    .expect_err("HTTP 500 must fail");
    assert!(req_err.contains("500"), "got: {req_err}");
    let _ = mcp_remote_close_in_project(root, "w3c6-http-500");
    let _ = stop_tx.send(());
    tokio::time::timeout(std::time::Duration::from_secs(5), srv)
        .await
        .expect("mock http server timed out")
        .unwrap();

    // L1128, L1148, L1170: FailingVault errors propagate from credential commands.
    drop(mem_scope);
    let _fail_scope = W3c6VaultScope::install(std::sync::Arc::new(W3c6FailingVault("vault boom")));
    assert!(
        api::mcp_remote_set_credential("w3c6-fail-srv".into(), "tok-x".into())
            .await
            .is_err()
    );
    assert!(api::mcp_remote_has_credential("w3c6-fail-srv".into())
        .await
        .is_err());
    assert!(api::mcp_remote_delete_credential("w3c6-fail-srv".into())
        .await
        .is_err());
}

#[test]
fn w3c7_trailing_dot_empty_host_and_unix_abs_target() {
    assert!(matches!(
        validate_remote_endpoint_with_policy("https://./mcp", false, false),
        Err(McpError::Transport(_))
    ));
    assert!(matches!(
        validate_remote_endpoint_with_policy("https://.../mcp", false, false),
        Err(McpError::Transport(_))
    ));

    #[cfg(unix)]
    {
        let tmp = TempDirGuard::new("w3c7-abs");
        let payload = RemotePayload {
            server_id: "srv-w3c7".to_string(),
            transport: "http".to_string(),
            origin: "https://example.com".to_string(),
            body: "blocked".to_string(),
            audit_pending: true,
        };
        assert!(matches!(
            ingest_remote_payload(tmp.path(), "/abs/w3c7.md", &payload, AuditVerdict::Allow),
            Err(McpError::AuditBlocked(_))
        ));
    }
}

#[tokio::test]
async fn w3c7_api_remote_request_200_init_and_404_evict() {
    use tokio::io::AsyncWriteExt;

    let _vault = crate::credential_vault::vault_test_serial_async().await;
    let _scope = W3c6VaultScope::install(std::sync::Arc::new(W3c6MemoryVault::default()));

    let tmp = TempDirGuard::new("w3c7-api-life");
    let root = tmp.path();
    let root_str = root.to_string_lossy().to_string();

    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let srv = tokio::spawn(async move {
        let init_body = r#"{"result":{"protocolVersion":"2025-03-26"}}"#;
        let resp_ok = format!(
            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nMcp-Session-Id: sid-w3c7\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{init_body}",
            init_body.len()
        );
        let resp_404 =
            "HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n".to_string();
        for resp in [resp_ok, resp_404] {
            let Ok((mut s, _)) = listener.accept().await else {
                break;
            };
            w3c6_read_http_request_full(&mut s).await;
            let _ = s.write_all(resp.as_bytes()).await;
            let _ = s.shutdown().await;
        }
    });

    mcp_transport_set_mode_with_policy(root, "http", true, true, true).expect("set mode");
    mcp_remote_connect_with_overrides(
        root,
        "w3c7-life",
        Some("http"),
        Some(&format!("http://127.0.0.1:{port}/mcp")),
    )
    .expect("connect life");

    // 200 OK initialize populates session_id and negotiated protocol_version (L910-915).
    let init_res = api::mcp_remote_request(
        root_str.clone(),
        "w3c7-life".into(),
        r#"{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-03-26"}}"#.into(),
        Some(3_000),
    )
    .await
    .expect("initialize ok");
    assert!(
        init_res.body.contains("2025-03-26"),
        "got: {}",
        init_res.body
    );

    // Subsequent 404 with active session_id evicts the session (L926-930).
    let expired_err = api::mcp_remote_request(
        root_str,
        "w3c7-life".into(),
        r#"{"jsonrpc":"2.0","id":2,"method":"ping"}"#.into(),
        Some(3_000),
    )
    .await
    .expect_err("404 with active session_id must evict");
    assert!(
        expired_err.contains("MCP_NOT_CONNECTED"),
        "got: {expired_err}"
    );
    assert_eq!(open_session_count_for_project(root), 0);

    tokio::time::timeout(std::time::Duration::from_secs(5), srv)
        .await
        .expect("w3c7 mock server timed out")
        .unwrap();
}

#[tokio::test]
async fn w3c9_api_apply_session_outcome_ignores_removed_session() {
    use tokio::io::AsyncWriteExt;

    let _vault = crate::credential_vault::vault_test_serial_async().await;
    let _scope = W3c6VaultScope::install(std::sync::Arc::new(W3c6MemoryVault::default()));

    let tmp = TempDirGuard::new("w3c9-removed");
    let root = tmp.path();
    let root_str = root.to_string_lossy().to_string();

    let (seen_tx, seen_rx) = tokio::sync::oneshot::channel::<()>();
    let (release_tx, release_rx) = tokio::sync::oneshot::channel::<()>();
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let srv = tokio::spawn(async move {
        let Ok((mut s, _)) = listener.accept().await else {
            return;
        };
        w3c6_read_http_request_full(&mut s).await;
        let _ = seen_tx.send(());
        let _ = tokio::time::timeout(std::time::Duration::from_secs(3), release_rx).await;
        let body = r#"{"result":{"ok":true}}"#;
        let resp = format!(
            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nMcp-Session-Id: sid-w3c9\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
            body.len()
        );
        let _ = s.write_all(resp.as_bytes()).await;
        let _ = s.shutdown().await;
    });

    mcp_transport_set_mode_with_policy(root, "http", true, true, true).expect("set mode");
    mcp_remote_connect_with_overrides(
        root,
        "w3c9-removed",
        Some("http"),
        Some(&format!("http://127.0.0.1:{port}/mcp")),
    )
    .expect("connect removed");

    let req_task = tokio::spawn(api::mcp_remote_request(
        root_str,
        "w3c9-removed".into(),
        r#"{"jsonrpc":"2.0","id":1,"method":"ping"}"#.into(),
        Some(5_000),
    ));

    tokio::time::timeout(std::time::Duration::from_secs(3), seen_rx)
        .await
        .expect("server did not receive request in time")
        .expect("seen_tx dropped");
    // Remove session before HTTP response finishes so apply_session_outcome hits missing-entry return (L908).
    let removed = mcp_remote_close_in_project(root, "w3c9-removed").expect("close in flight");
    assert!(removed.is_some());
    let _ = release_tx.send(());

    let res = tokio::time::timeout(std::time::Duration::from_secs(5), req_task)
        .await
        .expect("req_task timed out")
        .expect("req_task join")
        .expect("in-flight request still returns Ok");
    assert!(res.body.contains("\"ok\":true"), "got: {}", res.body);
    assert_eq!(open_session_count_for_project(root), 0);

    tokio::time::timeout(std::time::Duration::from_secs(5), srv)
        .await
        .expect("w3c9 mock server timed out")
        .unwrap();
}

#[tokio::test(flavor = "current_thread")]
async fn w3c10_api_remaining_commands_reject_when_app_locked() {
    let _locked = crate::app_lock::TestLockedAppGuard::locked_async().await;
    let tmp = TempDirGuard::new("w3c10-locked");
    let root_str = tmp.path().to_string_lossy().to_string();

    let errs = [
        api::mcp_transport_set_mode(root_str.clone(), "http".to_string(), true, None, None)
            .await
            .expect_err("mcp_transport_set_mode must reject when locked"),
        api::mcp_transport_set_server_override(root_str.clone(), "srv".to_string(), None)
            .await
            .expect_err("mcp_transport_set_server_override must reject when locked"),
        api::mcp_remote_connect(root_str.clone(), "srv".to_string(), None, None)
            .await
            .expect_err("mcp_remote_connect must reject when locked"),
        api::mcp_remote_request(root_str.clone(), "srv".to_string(), "{}".to_string(), None)
            .await
            .expect_err("mcp_remote_request must reject when locked"),
        api::mcp_remote_close(Some(root_str), "srv".to_string())
            .await
            .expect_err("mcp_remote_close must reject when locked"),
        api::mcp_remote_set_credential("srv".to_string(), "tok".to_string())
            .await
            .expect_err("mcp_remote_set_credential must reject when locked"),
        api::mcp_remote_has_credential("srv".to_string())
            .await
            .expect_err("mcp_remote_has_credential must reject when locked"),
        api::mcp_remote_delete_credential("srv".to_string())
            .await
            .expect_err("mcp_remote_delete_credential must reject when locked"),
    ];
    for err in errs {
        assert!(
            err.contains("[app_lock]"),
            "expected app_lock err, got: {err}"
        );
    }
}

#[tokio::test]
async fn w3c10_api_and_override_param_validation_errors() {
    let _global = crate::tauri_test_harness::global_test_serial_async().await;
    let tmp = TempDirGuard::new("w3c10-param-val");
    let root = tmp.path();
    let root_str = root.to_string_lossy().to_string();

    // L122: empty server_id in set_server_override_checked.
    assert!(mcp_transport_set_server_override_checked(root, "   ", None).is_err());
    // L965: invalid transport mode in api::mcp_transport_set_mode.
    assert!(
        api::mcp_transport_set_mode(root_str.clone(), "bogus".to_string(), false, None, None)
            .await
            .is_err()
    );
    // L1014: empty server_id in api::mcp_remote_connect.
    assert!(
        api::mcp_remote_connect(root_str.clone(), "   ".to_string(), None, None)
            .await
            .is_err()
    );
    // L1083: empty server_id in api::mcp_remote_close with project path.
    assert!(api::mcp_remote_close(Some(root_str), "   ".to_string())
        .await
        .is_err());
}
