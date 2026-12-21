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
