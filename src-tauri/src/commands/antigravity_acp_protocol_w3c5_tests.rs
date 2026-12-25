// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use super::*;
use std::pin::Pin;
use std::task::{Context, Poll};
use tokio::io::AsyncWrite;

struct FailingAsyncWrite;

impl AsyncWrite for FailingAsyncWrite {
    fn poll_write(
        self: Pin<&mut Self>,
        _cx: &mut Context<'_>,
        _buf: &[u8],
    ) -> Poll<std::io::Result<usize>> {
        Poll::Ready(Err(std::io::Error::new(
            std::io::ErrorKind::BrokenPipe,
            "simulated write failure",
        )))
    }

    fn poll_flush(self: Pin<&mut Self>, _cx: &mut Context<'_>) -> Poll<std::io::Result<()>> {
        Poll::Ready(Ok(()))
    }

    fn poll_shutdown(self: Pin<&mut Self>, _cx: &mut Context<'_>) -> Poll<std::io::Result<()>> {
        Poll::Ready(Ok(()))
    }
}

#[test]
fn w3c5_detect_parent_code_repo_warning_nonexistent_and_markers() {
    let missing = std::env::temp_dir().join(format!(
        "nb-acp-proto-missing-{}",
        uuid::Uuid::new_v4().simple()
    ));
    assert!(detect_parent_code_repo_warning(&missing).is_none());

    let root = std::env::temp_dir().join(format!(
        "nb-acp-proto-w3c5-{}-{}",
        std::process::id(),
        uuid::Uuid::new_v4().simple()
    ));
    let nested = root.join("child").join("leaf");
    std::fs::create_dir_all(&nested).expect("mkdir nested");
    std::fs::create_dir_all(root.join(".git")).expect("mkdir .git");
    std::fs::write(root.join("AGENTS.md"), b"rules").expect("write AGENTS.md");
    std::fs::write(root.join("GEMINI.md"), b"rules").expect("write GEMINI.md");

    let warning = detect_parent_code_repo_warning(&nested).expect("parent markers detected");
    assert!(warning.contains(".git"), "got: {warning}");
    assert!(warning.contains("AGENTS.md"), "got: {warning}");
    assert!(warning.contains("GEMINI.md"), "got: {warning}");

    let _ = std::fs::remove_dir_all(&root);
}

#[test]
fn w3c5_parse_permission_request_edge_cases() {
    let params = serde_json::json!({
        "sessionId": "s-w3c5",
        "toolCall": {
            "title": "Run tool",
            "locations": [
                "   ",
                { "path": "/tmp/a.txt", "line": 12 },
                { "path": "/tmp/b.txt" },
                { "noPath": true },
                42
            ],
            "rawInput": { "cmd": "ls", "secret": "sk-1234567890abcdef" }
        },
        "options": [
            { "name": "missing id" },
            { "optionId": "allow_once", "name": "Allow once", "kind": "allow_once" }
        ]
    });
    let parsed = parse_permission_request("n:99".to_string(), &params);
    assert_eq!(parsed.locations, vec!["/tmp/a.txt:12", "/tmp/b.txt"]);
    assert_eq!(parsed.options.len(), 1);
    assert_eq!(parsed.options[0].option_id, "allow_once");
    assert!(parsed
        .raw_input_summary
        .unwrap_or_default()
        .contains("[REDACTED]"));
}

#[tokio::test]
async fn w3c5_write_jsonrpc_line_to_surfaces_io_error() {
    let writer = Arc::new(Mutex::new(FailingAsyncWrite));
    let err = write_jsonrpc_line_to(&writer, &serde_json::json!({"jsonrpc": "2.0"}))
        .await
        .expect_err("write failure must surface");
    assert!(err.contains("Failed to write"), "got: {err}");
}

#[tokio::test]
async fn w3c7_protocol_flush_error_raw_input_variants_and_resolve_cwd() {
    struct FlushFailWrite;
    impl AsyncWrite for FlushFailWrite {
        fn poll_write(
            self: Pin<&mut Self>,
            _cx: &mut Context<'_>,
            buf: &[u8],
        ) -> Poll<std::io::Result<usize>> {
            Poll::Ready(Ok(buf.len()))
        }
        fn poll_flush(self: Pin<&mut Self>, _cx: &mut Context<'_>) -> Poll<std::io::Result<()>> {
            Poll::Ready(Err(std::io::Error::new(
                std::io::ErrorKind::BrokenPipe,
                "flush failed",
            )))
        }
        fn poll_shutdown(self: Pin<&mut Self>, _cx: &mut Context<'_>) -> Poll<std::io::Result<()>> {
            Poll::Ready(Ok(()))
        }
    }

    let writer = Arc::new(Mutex::new(FlushFailWrite));
    let err = write_jsonrpc_line_to(&writer, &serde_json::json!({"jsonrpc": "2.0"}))
        .await
        .expect_err("flush failure must surface");
    assert!(err.contains("Failed to flush"), "got: {err}");

    let blank_raw = parse_permission_request(
        "s:1".to_string(),
        &serde_json::json!({ "toolCall": { "rawInput": "   " } }),
    );
    assert!(blank_raw.raw_input_summary.is_none());
    let str_raw = parse_permission_request(
        "s:2".to_string(),
        &serde_json::json!({ "toolCall": { "rawInput": "Bearer tok-w3c7" } }),
    );
    assert_eq!(
        str_raw.raw_input_summary.as_deref(),
        Some("Bearer [REDACTED]")
    );

    assert!(resolve_spawn_cwd(Some("relative/w3c7")).is_err());

    let dir = std::env::temp_dir().join(format!(
        "nb-acp-proto-w3c7-{}-{}",
        std::process::id(),
        uuid::Uuid::new_v4().simple()
    ));
    std::fs::create_dir_all(&dir).expect("mkdir");
    let f = dir.join("not-dir.txt");
    std::fs::write(&f, b"x").expect("write");
    assert!(resolve_spawn_cwd(Some(&f.to_string_lossy())).is_err());

    #[cfg(unix)]
    {
        let dangling = dir.join("dangling-link");
        std::os::unix::fs::symlink(dir.join("missing-target"), &dangling).expect("symlink");
        assert!(resolve_spawn_cwd(Some(&dangling.to_string_lossy())).is_err());
    }
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn w3c9_parse_agent_capabilities_session_capabilities_variants() {
    let v1 = parse_agent_capabilities(&serde_json::json!({
        "agentCapabilities": {
            "mcpCapabilities": { "http": true },
            "sessionCapabilities": { "load": {}, "close": {} }
        }
    }));
    assert_eq!(v1.supports_http_mcp, Some(true));
    assert_eq!(v1.supports_load_session, Some(true));
    assert_eq!(v1.supports_close_session, Some(true));

    let snake = parse_agent_capabilities(&serde_json::json!({
        "agent_capabilities": {
            "session_capabilities": { "load": true, "close": false }
        }
    }));
    assert_eq!(snake.supports_http_mcp, Some(false));
    assert_eq!(snake.supports_load_session, Some(true));
    assert_eq!(snake.supports_close_session, Some(false));

    let empty = parse_agent_capabilities(&serde_json::json!({}));
    assert_eq!(empty.supports_close_session, None);
}

#[test]
fn w4_protocol_mode_updates_extra_mcp_validation_and_prompt_attachments() {
    use std::sync::atomic::AtomicBool;

    let make_slot = |slot: AcpRoleSlot, sid: &str| AcpSlotSession {
        slot,
        session_id: sid.to_string(),
        cwd: "/tmp".to_string(),
        config_options: Vec::new(),
        attached_local_mcp: false,
        local_mcp_scope: None,
        effective_mcp_scope: None,
        local_mcp_profile: None,
        allow_full_legacy: false,
        attached_mcp_binding: None,
        in_flight_prompt: Arc::new(AtomicBool::new(false)),
        parent_code_repo_warning: None,
        extra_mcp_servers: Vec::new(),
        current_mode: None,
        additional_dirs: Vec::new(),
    };

    // 1) apply_current_mode_update_to_slots: matching sid, unknown sid, None active slot, empty map.
    let mut slots = HashMap::new();
    slots.insert(AcpRoleSlot::Writer, make_slot(AcpRoleSlot::Writer, "sid-w"));
    slots.insert(
        AcpRoleSlot::Reviewer,
        make_slot(AcpRoleSlot::Reviewer, "sid-r"),
    );
    assert!(apply_current_mode_update_to_slots(
        &mut slots,
        AcpRoleSlot::Writer,
        Some("sid-r"),
        "review".to_string()
    ));
    assert_eq!(
        slots[&AcpRoleSlot::Reviewer].current_mode.as_deref(),
        Some("review")
    );
    assert!(!apply_current_mode_update_to_slots(
        &mut slots,
        AcpRoleSlot::Writer,
        Some("sid-unknown"),
        "plan".to_string()
    ));
    assert!(apply_current_mode_update_to_slots(
        &mut slots,
        AcpRoleSlot::Writer,
        None,
        "code".to_string()
    ));
    assert_eq!(
        slots[&AcpRoleSlot::Writer].current_mode.as_deref(),
        Some("code")
    );
    let mut empty_slots = HashMap::new();
    assert!(!apply_current_mode_update_to_slots(
        &mut empty_slots,
        AcpRoleSlot::Writer,
        None,
        "code".to_string()
    ));

    // 2) build_validated_extra_mcp_servers edge branches.
    let make_spec = |name: &str, transport: &str| AcpExtraMcpServerSpec {
        name: name.to_string(),
        server_id: None,
        transport: transport.to_string(),
        url: None,
        command: None,
        args: None,
        env: None,
        read_only: true,
    };

    assert!(
        build_validated_extra_mcp_servers(None, AcpRoleSlot::Writer, true, Some(true))
            .unwrap()
            .0
            .is_empty()
    );
    assert!(
        build_validated_extra_mcp_servers(Some(&[]), AcpRoleSlot::Writer, true, Some(true))
            .unwrap()
            .0
            .is_empty()
    );
    let too_many: Vec<_> = (0..=MAX_EXTRA_MCP_SERVERS)
        .map(|i| make_spec(&format!("srv-{i}"), "stdio"))
        .collect();
    assert!(build_validated_extra_mcp_servers(
        Some(&too_many),
        AcpRoleSlot::Writer,
        true,
        Some(true)
    )
    .unwrap_err()
    .contains("Too many"));

    // Invalid name & duplicate name
    assert!(build_validated_extra_mcp_servers(
        Some(&[make_spec("bad name!", "stdio")]),
        AcpRoleSlot::Writer,
        true,
        Some(true)
    )
    .is_err());
    let dup = vec![
        AcpExtraMcpServerSpec {
            command: Some("node".into()),
            ..make_spec("DupSrv", "stdio")
        },
        AcpExtraMcpServerSpec {
            command: Some("node".into()),
            ..make_spec("dupsrv", "stdio")
        },
    ];
    assert!(
        build_validated_extra_mcp_servers(Some(&dup), AcpRoleSlot::Writer, true, Some(true))
            .unwrap_err()
            .contains("Duplicate")
    );

    // HTTP skipped when disabled or unsupported
    let http_spec = AcpExtraMcpServerSpec {
        url: Some("https://kb.example.com/mcp".into()),
        ..make_spec("kb-http", "http")
    };
    assert!(build_validated_extra_mcp_servers(
        Some(std::slice::from_ref(&http_spec)),
        AcpRoleSlot::Writer,
        false,
        Some(true)
    )
    .unwrap()
    .0
    .is_empty());
    assert!(build_validated_extra_mcp_servers(
        Some(&[http_spec]),
        AcpRoleSlot::Writer,
        true,
        Some(false)
    )
    .unwrap()
    .0
    .is_empty());

    // HTTP validation errors: missing URL, bad scheme, whitespace, empty host, bad serverId
    assert!(build_validated_extra_mcp_servers(
        Some(&[make_spec("no-url", "http")]),
        AcpRoleSlot::Writer,
        true,
        Some(true)
    )
    .unwrap_err()
    .contains("requires a URL"));
    for bad_url in [
        "ftp://example.com/mcp",
        "https://example.com/bad url",
        "https:///missing-host",
    ] {
        let s = AcpExtraMcpServerSpec {
            url: Some(bad_url.into()),
            ..make_spec("bad-url", "sse")
        };
        assert!(build_validated_extra_mcp_servers(
            Some(&[s]),
            AcpRoleSlot::Writer,
            true,
            Some(true)
        )
        .is_err());
    }
    let blank_id = AcpExtraMcpServerSpec {
        server_id: Some("   ".into()),
        ..make_spec("fallback-srv", "http")
    };
    assert_eq!(
        resolve_extra_mcp_vault_lookup_id(&blank_id, "fallback-srv").unwrap(),
        "fallback-srv"
    );
    let long_id = AcpExtraMcpServerSpec {
        server_id: Some("a".repeat(129)),
        ..make_spec("long-id", "http")
    };
    assert!(resolve_extra_mcp_vault_lookup_id(&long_id, "long-id").is_err());

    // stdio errors: empty cmd, too many args, newline arg, too many env, bad env key, NUL env val
    assert!(build_validated_extra_mcp_servers(
        Some(&[make_spec("no-cmd", "stdio")]),
        AcpRoleSlot::Writer,
        true,
        Some(true)
    )
    .is_err());
    let many_args = AcpExtraMcpServerSpec {
        command: Some("node".into()),
        args: Some(vec!["a".into(); MAX_EXTRA_MCP_ARGS + 1]),
        ..make_spec("many-args", "stdio")
    };
    assert!(build_validated_extra_mcp_servers(
        Some(&[many_args]),
        AcpRoleSlot::Writer,
        true,
        Some(true)
    )
    .unwrap_err()
    .contains("max args"));
    let nl_arg = AcpExtraMcpServerSpec {
        command: Some("node".into()),
        args: Some(vec!["ok\nbad".into()]),
        ..make_spec("nl-arg", "stdio")
    };
    assert!(build_validated_extra_mcp_servers(
        Some(&[nl_arg]),
        AcpRoleSlot::Writer,
        true,
        Some(true)
    )
    .is_err());
    let mut big_env = HashMap::new();
    for i in 0..=MAX_EXTRA_MCP_ENV {
        big_env.insert(format!("K_{i}"), "v".to_string());
    }
    assert!(build_validated_extra_mcp_servers(
        Some(&[AcpExtraMcpServerSpec {
            command: Some("node".into()),
            env: Some(big_env),
            ..make_spec("big-env", "stdio")
        }]),
        AcpRoleSlot::Writer,
        true,
        Some(true)
    )
    .unwrap_err()
    .contains("max env"));
    let mut bad_key_env = HashMap::new();
    bad_key_env.insert("BAD-KEY".to_string(), "1".to_string());
    assert!(build_validated_extra_mcp_servers(
        Some(&[AcpExtraMcpServerSpec {
            command: Some("node".into()),
            env: Some(bad_key_env),
            ..make_spec("bad-env-key", "stdio")
        }]),
        AcpRoleSlot::Writer,
        true,
        Some(true)
    )
    .unwrap_err()
    .contains("invalid env var key"));
    let mut bad_val_env = HashMap::new();
    bad_val_env.insert("GOOD_KEY".to_string(), "val\0bad".to_string());
    assert!(build_validated_extra_mcp_servers(
        Some(&[AcpExtraMcpServerSpec {
            command: Some("node".into()),
            env: Some(bad_val_env),
            ..make_spec("bad-env-val", "stdio")
        }]),
        AcpRoleSlot::Writer,
        true,
        Some(true)
    )
    .unwrap_err()
    .contains("invalid control characters"));
    assert!(build_validated_extra_mcp_servers(
        Some(&[make_spec("bad-tr", "ws")]),
        AcpRoleSlot::Writer,
        true,
        Some(true)
    )
    .unwrap_err()
    .contains("Unsupported external MCP transport"));

    // 3) validate_prompt_inputs_with_attachments: image-only prompt allowed; size/empty guards enforced.
    assert_eq!(
        validate_prompt_inputs_with_attachments(" sid-1 ", "   ", None, true).unwrap(),
        ("sid-1".to_string(), String::new())
    );
    assert!(validate_prompt_inputs_with_attachments("sid-1", "   ", None, false).is_err());
    assert!(validate_prompt_inputs_with_attachments(
        "sid-1",
        &"x".repeat(MAX_PROMPT_TEXT_BYTES + 1),
        None,
        false
    )
    .is_err());
    assert!(validate_prompt_inputs_with_attachments(
        "sid-1",
        "ok",
        Some(&"c".repeat(MAX_CONTEXT_TEXT_BYTES + 1)),
        false
    )
    .is_err());
    assert!(validate_prompt_inputs_with_attachments("   ", "ok", None, false).is_err());
}
