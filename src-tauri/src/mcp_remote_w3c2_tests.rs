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
