use std::collections::{HashMap, HashSet};
use std::io;
use std::path::PathBuf;
use std::pin::Pin;
use std::sync::atomic::AtomicBool;
use std::sync::Arc;
use std::task::{Context, Poll};

use serde_json::{json, Value};
use tokio::io::AsyncWrite;
use tokio::sync::Mutex;

use super::*;
use crate::mcp_server::session::SessionScope;

struct TempDirGuard(PathBuf);

impl TempDirGuard {
    fn new(tag: &str) -> Self {
        let dir =
            std::env::temp_dir().join(format!("niko-acp-proto-w3b-{tag}-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).expect("create temp dir");
        Self(dir)
    }
}

impl Drop for TempDirGuard {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

struct FailingWriter {
    fail_write: bool,
    fail_flush: bool,
    buf: Vec<u8>,
}

impl AsyncWrite for FailingWriter {
    fn poll_write(
        self: Pin<&mut Self>,
        _cx: &mut Context<'_>,
        data: &[u8],
    ) -> Poll<io::Result<usize>> {
        let this = self.get_mut();
        if this.fail_write {
            return Poll::Ready(Err(io::Error::new(io::ErrorKind::BrokenPipe, "write boom")));
        }
        this.buf.extend_from_slice(data);
        Poll::Ready(Ok(data.len()))
    }

    fn poll_flush(self: Pin<&mut Self>, _cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        if self.get_mut().fail_flush {
            return Poll::Ready(Err(io::Error::other("flush boom")));
        }
        Poll::Ready(Ok(()))
    }

    fn poll_shutdown(self: Pin<&mut Self>, _cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        Poll::Ready(Ok(()))
    }
}

fn make_slot_session(slot: AcpRoleSlot, session_id: &str) -> AcpSlotSession {
    AcpSlotSession {
        slot,
        session_id: session_id.to_string(),
        cwd: "/tmp/novel".to_string(),
        config_options: Vec::new(),
        attached_local_mcp: false,
        local_mcp_scope: None,
        effective_mcp_scope: None,
        local_mcp_profile: None,
        allow_full_legacy: false,
        attached_mcp_binding: None,
        parent_code_repo_warning: None,
        extra_mcp_servers: Vec::new(),
        current_mode: None,
        additional_dirs: Vec::new(),
        in_flight_prompt: Arc::new(AtomicBool::new(false)),
    }
}

fn make_perm_entry(
    rpc_id: Value,
    req_id: &str,
    session_id: &str,
    slot: Option<&str>,
) -> PendingPermissionEntry {
    PendingPermissionEntry {
        rpc_id,
        info: AcpPendingPermission {
            request_id: req_id.to_string(),
            session_id: session_id.to_string(),
            slot: slot.map(str::to_string),
            title: "Allow tool".to_string(),
            options: Vec::new(),
            tool_kind: None,
            locations: Vec::new(),
            raw_input_summary: None,
            raw_params: Value::Null,
        },
    }
}

fn make_spec(name: &str, transport: &str) -> AcpExtraMcpServerSpec {
    AcpExtraMcpServerSpec {
        name: name.to_string(),
        server_id: None,
        transport: transport.to_string(),
        url: None,
        command: None,
        args: None,
        env: None,
        read_only: true,
    }
}

#[test]
fn protocol_builders_proxy_caps_and_staleness_cover_all_branches() {
    assert_eq!(build_acp_args(false), vec!["acp"]);
    assert_eq!(build_acp_args(true), vec!["acp", "--process-per-session"]);

    let init = build_initialize_params();
    assert_eq!(init["protocolVersion"], json!(1));
    assert_eq!(init["clientInfo"]["name"], json!("niko-buddy"));

    assert_eq!(
        build_permission_response_result(Some("  allow  "))["outcome"]["optionId"],
        json!("allow")
    );
    assert_eq!(
        build_permission_response_result(Some("   "))["outcome"]["outcome"],
        json!("cancelled")
    );
    assert_eq!(
        build_permission_response_result(None)["outcome"]["outcome"],
        json!("cancelled")
    );

    assert_eq!(merge_loopback_no_proxy(None), "127.0.0.1,localhost,::1");
    assert_eq!(
        merge_loopback_no_proxy(Some(" , LocalHost, example.com, 127.0.0.1, ")),
        "LocalHost,example.com,127.0.0.1,::1"
    );

    let empty_caps = parse_agent_capabilities(&json!({}));
    assert_eq!(empty_caps.supports_http_mcp, None);
    assert_eq!(empty_caps.supports_load_session, None);
    let snake_caps = parse_agent_capabilities(&json!({
        "agent_capabilities": { "mcp_capabilities": { "http": true }, "load_session": true }
    }));
    assert_eq!(snake_caps.supports_http_mcp, Some(true));
    assert_eq!(snake_caps.supports_load_session, Some(true));
    let false_caps = parse_agent_capabilities(&json!({
        "agentCapabilities": { "mcpCapabilities": { "http": false } }
    }));
    assert_eq!(false_caps.supports_http_mcp, Some(false));
    assert_eq!(false_caps.supports_load_session, Some(false));

    let base = LocalMcpBinding {
        port: 1000,
        scope: SessionScope::Project,
        token_fingerprint: "fp1".to_string(),
        generation: 1,
    };
    assert_eq!(
        compute_local_mcp_staleness(None, Some(&base)),
        (false, None)
    );
    assert_eq!(
        compute_local_mcp_staleness(Some(&base), None),
        (true, Some("mcp_server_stopped"))
    );
    assert_eq!(
        compute_local_mcp_staleness(
            Some(&base),
            Some(&LocalMcpBinding {
                port: 2000,
                ..base.clone()
            })
        ),
        (true, Some("port_changed"))
    );
    assert_eq!(
        compute_local_mcp_staleness(
            Some(&base),
            Some(&LocalMcpBinding {
                token_fingerprint: "fp2".into(),
                ..base.clone()
            })
        ),
        (true, Some("token_rotated"))
    );
    assert_eq!(
        compute_local_mcp_staleness(
            Some(&base),
            Some(&LocalMcpBinding {
                scope: SessionScope::Read,
                ..base.clone()
            })
        ),
        (true, Some("scope_changed"))
    );
    assert_eq!(
        compute_local_mcp_staleness(
            Some(&base),
            Some(&LocalMcpBinding {
                generation: 2,
                ..base.clone()
            })
        ),
        (true, Some("server_restarted"))
    );

    let prompt_res = parse_prompt_result(json!({ "stop_reason": "  end_turn ", "usage": null }));
    assert_eq!(prompt_res.stop_reason.as_deref(), Some("end_turn"));
    assert!(prompt_res.usage.is_none());
    let prompt_with_usage =
        parse_prompt_result(json!({ "stopReason": " ", "usage": { "tokens": 7 } }));
    assert!(prompt_with_usage.stop_reason.is_none());
    assert_eq!(prompt_with_usage.usage, Some(json!({ "tokens": 7 })));
}

#[test]
fn clean_display_path_and_parent_repo_warning_detect_markers() {
    assert_eq!(
        clean_display_path(Path::new(r"\\?\UNC\server\share\book")),
        r"\\server\share\book"
    );
    assert_eq!(clean_display_path(Path::new(r"\\?\C:\books")), r"C:\books");
    assert_eq!(clean_display_path(Path::new("/tmp/books")), "/tmp/books");

    let temp = TempDirGuard::new("repo-markers");
    let nested = temp.0.join("sub").join("novel");
    std::fs::create_dir_all(&nested).unwrap();
    let own_git = nested.join(".git");
    std::fs::create_dir_all(&own_git).unwrap();
    assert!(detect_parent_code_repo_warning(&nested).is_none());

    std::fs::write(temp.0.join(".git"), b"gitdir: ..").unwrap();
    std::fs::write(temp.0.join("AGENTS.md"), b"# rules").unwrap();
    std::fs::write(temp.0.join("GEMINI.md"), b"# gemini").unwrap();
    let warning = detect_parent_code_repo_warning(&nested).expect("parent repo warning");
    assert!(warning.contains(".git"), "{warning}");
    assert!(warning.contains("AGENTS.md"), "{warning}");
    assert!(warning.contains("GEMINI.md"), "{warning}");
}

#[test]
fn slot_profile_and_command_resolution_cover_opt_in_and_error_branches() {
    assert_eq!(
        resolve_acp_mcp_profile(None).unwrap(),
        ToolProfile::WriterSub
    );
    assert!(resolve_acp_mcp_profile(Some("bogus")).is_err());

    assert_eq!(
        resolve_acp_slot(None, AcpRoleSlot::Architect).unwrap(),
        AcpRoleSlot::Architect
    );
    assert!(resolve_acp_slot(Some("bad"), AcpRoleSlot::Writer).is_err());

    assert_eq!(
        resolve_slot_mcp_profile_with_opt_in(AcpRoleSlot::Reviewer, Some("reviewer"), false)
            .unwrap(),
        ToolProfile::Reviewer
    );
    assert!(
        resolve_slot_mcp_profile_with_opt_in(AcpRoleSlot::Reviewer, Some("writer-sub"), true)
            .is_err()
    );
    assert_eq!(
        resolve_slot_mcp_profile_with_opt_in(AcpRoleSlot::Architect, Some("architect"), false)
            .unwrap(),
        ToolProfile::Architect
    );
    assert!(
        resolve_slot_mcp_profile_with_opt_in(AcpRoleSlot::Architect, Some("reviewer"), true)
            .is_err()
    );
    assert_eq!(
        resolve_slot_mcp_profile_with_opt_in(AcpRoleSlot::Writer, Some("full-legacy"), true)
            .unwrap(),
        ToolProfile::FullLegacy
    );
    assert!(
        resolve_slot_mcp_profile_with_opt_in(AcpRoleSlot::Writer, Some("full-legacy"), false)
            .is_err()
    );
    assert!(
        resolve_slot_mcp_profile_with_opt_in(AcpRoleSlot::Writer, Some("reviewer"), true).is_err()
    );

    let mut slots = HashMap::new();
    slots.insert(
        AcpRoleSlot::Writer,
        make_slot_session(AcpRoleSlot::Writer, "sid-w"),
    );
    slots.insert(
        AcpRoleSlot::Reviewer,
        make_slot_session(AcpRoleSlot::Reviewer, "sid-r"),
    );

    assert_eq!(
        resolve_slot_for_session_in_pool(&slots, AcpRoleSlot::Writer, Some("sid-r")),
        Some(AcpRoleSlot::Reviewer)
    );
    assert_eq!(
        resolve_slot_for_session_in_pool(&slots, AcpRoleSlot::Writer, Some("missing")),
        None
    );
    assert_eq!(
        resolve_slot_for_session_in_pool(&slots, AcpRoleSlot::Writer, None),
        Some(AcpRoleSlot::Writer)
    );

    assert!(apply_config_options_update_to_slots(
        &mut slots,
        AcpRoleSlot::Writer,
        Some("sid-r"),
        vec![json!({ "id": "m" })]
    ));
    assert!(!apply_config_options_update_to_slots(
        &mut slots,
        AcpRoleSlot::Writer,
        Some("unmapped"),
        vec![]
    ));
    assert!(apply_config_options_update_to_slots(
        &mut slots,
        AcpRoleSlot::Writer,
        None,
        vec![json!({ "id": "w" })]
    ));
    assert!(!apply_config_options_update_to_slots(
        &mut slots,
        AcpRoleSlot::Architect,
        None,
        vec![]
    ));

    assert!(
        resolve_live_slot_for_command(&slots, AcpRoleSlot::Writer, "sid-w", Some("writer")).is_ok()
    );
    assert!(
        resolve_live_slot_for_command(&slots, AcpRoleSlot::Writer, "sid-w", Some("bad")).is_err()
    );
    assert!(
        resolve_live_slot_for_command(&slots, AcpRoleSlot::Writer, "sid-a", Some("architect"))
            .is_err()
    );
    assert!(
        resolve_live_slot_for_command(&slots, AcpRoleSlot::Writer, "sid-r", Some("writer"))
            .is_err()
    );
    assert!(resolve_live_slot_for_command(&slots, AcpRoleSlot::Writer, "sid-w", None).is_ok());
    assert!(resolve_live_slot_for_command(&slots, AcpRoleSlot::Writer, "sid-r", None).is_ok());
    assert!(resolve_live_slot_for_command(&slots, AcpRoleSlot::Writer, "missing", None).is_err());
}

#[test]
fn attachment_plan_and_extra_mcp_validation_cover_error_branches() {
    let p_none = plan_local_mcp_attachment(None, true, Some(true), None, ToolProfile::WriterSub);
    assert!(!p_none.attached_local_mcp);
    assert!(p_none.local_mcp_skip_reason.is_none());
    assert_eq!(
        plan_local_mcp_attachment(Some(true), false, Some(true), None, ToolProfile::WriterSub)
            .local_mcp_skip_reason
            .as_deref(),
        Some("http_mcp_disabled")
    );
    assert_eq!(
        plan_local_mcp_attachment(Some(true), true, Some(false), None, ToolProfile::WriterSub)
            .local_mcp_skip_reason
            .as_deref(),
        Some("agent_unsupported")
    );
    assert_eq!(
        plan_local_mcp_attachment(Some(true), true, Some(true), None, ToolProfile::WriterSub)
            .local_mcp_skip_reason
            .as_deref(),
        Some("mcp_server_not_running")
    );

    assert_eq!(
        build_validated_extra_mcp_servers(None, AcpRoleSlot::Writer, true, Some(true)).unwrap(),
        (Vec::new(), Vec::new())
    );
    assert_eq!(
        build_validated_extra_mcp_servers(Some(&[]), AcpRoleSlot::Writer, true, Some(true))
            .unwrap(),
        (Vec::new(), Vec::new())
    );

    let too_many: Vec<AcpExtraMcpServerSpec> = (0..9)
        .map(|i| AcpExtraMcpServerSpec {
            url: Some("https://example.com/mcp".to_string()),
            ..make_spec(&format!("s{i}"), "http")
        })
        .collect();
    assert!(build_validated_extra_mcp_servers(
        Some(&too_many),
        AcpRoleSlot::Writer,
        true,
        Some(true)
    )
    .is_err());

    let bad_name = [make_spec("bad name", "http")];
    assert!(build_validated_extra_mcp_servers(
        Some(&bad_name),
        AcpRoleSlot::Writer,
        true,
        Some(true)
    )
    .is_err());

    let dup = [
        AcpExtraMcpServerSpec {
            url: Some("https://example.com/a".into()),
            ..make_spec("dup", "http")
        },
        AcpExtraMcpServerSpec {
            url: Some("https://example.com/b".into()),
            ..make_spec("DUP", "sse")
        },
    ];
    assert!(
        build_validated_extra_mcp_servers(Some(&dup), AcpRoleSlot::Writer, true, Some(true))
            .is_err()
    );

    let bad_urls = [
        None,
        Some("ftp://example.com/mcp".to_string()),
        Some("https://example.com/has space".to_string()),
        Some("https:///no-host".to_string()),
    ];
    for url in bad_urls {
        let spec = [AcpExtraMcpServerSpec {
            url,
            ..make_spec("sse-srv", "sse")
        }];
        assert!(build_validated_extra_mcp_servers(
            Some(&spec),
            AcpRoleSlot::Writer,
            true,
            Some(true)
        )
        .is_err());
    }

    let too_many_args = [AcpExtraMcpServerSpec {
        command: Some("node".into()),
        args: Some(vec!["a".into(); 33]),
        ..make_spec("stdio-args", "stdio")
    }];
    assert!(build_validated_extra_mcp_servers(
        Some(&too_many_args),
        AcpRoleSlot::Writer,
        true,
        Some(true)
    )
    .is_err());

    let bad_arg = [AcpExtraMcpServerSpec {
        command: Some("node".into()),
        args: Some(vec!["line1\nline2".into()]),
        ..make_spec("stdio-bad-arg", "stdio")
    }];
    assert!(build_validated_extra_mcp_servers(
        Some(&bad_arg),
        AcpRoleSlot::Writer,
        true,
        Some(true)
    )
    .is_err());

    let mut big_env = HashMap::new();
    for i in 0..33 {
        big_env.insert(format!("K{i}"), "v".into());
    }
    let too_many_env = [AcpExtraMcpServerSpec {
        command: Some("node".into()),
        env: Some(big_env),
        ..make_spec("stdio-env-cap", "stdio")
    }];
    assert!(build_validated_extra_mcp_servers(
        Some(&too_many_env),
        AcpRoleSlot::Writer,
        true,
        Some(true)
    )
    .is_err());

    let bad_env_key = [AcpExtraMcpServerSpec {
        command: Some("node".into()),
        env: Some(HashMap::from([("BAD-KEY".into(), "ok".into())])),
        ..make_spec("stdio-bad-env-key", "stdio")
    }];
    assert!(build_validated_extra_mcp_servers(
        Some(&bad_env_key),
        AcpRoleSlot::Writer,
        true,
        Some(true)
    )
    .is_err());

    let bad_env_val = [AcpExtraMcpServerSpec {
        command: Some("node".into()),
        env: Some(HashMap::from([("GOOD_KEY".into(), "bad\0val".into())])),
        ..make_spec("stdio-bad-env-val", "stdio")
    }];
    assert!(build_validated_extra_mcp_servers(
        Some(&bad_env_val),
        AcpRoleSlot::Writer,
        true,
        Some(true)
    )
    .is_err());

    let unknown_tr = [make_spec("weird", "grpc")];
    assert!(build_validated_extra_mcp_servers(
        Some(&unknown_tr),
        AcpRoleSlot::Writer,
        true,
        Some(true)
    )
    .is_err());
}

#[test]
fn prompt_validation_permission_parser_rpc_id_and_resolved_event_cover_edges() {
    assert!(validate_prompt_inputs("sid", &"a".repeat(MAX_PROMPT_TEXT_BYTES + 1), None).is_err());
    assert!(validate_prompt_inputs("sid", "   ", None).is_err());
    assert!(
        validate_prompt_inputs("sid", "ok", Some(&"c".repeat(MAX_CONTEXT_TEXT_BYTES + 1))).is_err()
    );
    assert!(validate_prompt_inputs("  ", "ok", None).is_err());
    assert_eq!(
        validate_prompt_inputs(" sid ", " hi ", None).unwrap(),
        ("sid".into(), "hi".into())
    );

    let mut locs = vec![
        json!("  a.md  "),
        json!({ "path": "b.md", "line": 12 }),
        json!({ "path": "c.md", "line": -3 }),
        json!(42),
    ];
    for i in 0..40 {
        locs.push(json!(format!("extra-{i}.md")));
    }
    let parsed = parse_permission_request(
        "req-1".into(),
        &json!({
            "sessionId": "sid-1",
            "toolCall": {
                "title": "Edit chapter",
                "kind": "edit",
                "locations": locs,
                "rawInput": "   "
            },
            "options": [
                { "id": "opt-a", "label": "Allow", "kind": "allow_once" },
                { "optionId": "opt-b" }
            ]
        }),
    );
    assert_eq!(parsed.locations.len(), MAX_PERMISSION_LOCATIONS);
    assert_eq!(parsed.locations[0], "a.md");
    assert_eq!(parsed.locations[1], "b.md:12");
    assert_eq!(parsed.locations[2], "c.md");
    assert!(parsed.raw_input_summary.is_none());
    assert_eq!(parsed.options.len(), 2);
    assert_eq!(parsed.options[0].option_id, "opt-a");
    assert_eq!(parsed.options[0].name, "Allow");
    assert_eq!(parsed.options[1].name, "opt-b");

    let parsed_obj = parse_permission_request(
        "req-2".into(),
        &json!({
            "toolCall": { "rawInput": { "cmd": "ls" } }
        }),
    );
    assert!(parsed_obj
        .raw_input_summary
        .as_deref()
        .unwrap_or("")
        .contains("cmd"));

    assert_eq!(rpc_id_key(&json!([1, 2])), "j:[1,2]");

    let evt_plain = build_permission_resolved_event("r1", None, Some(" "), Some(""));
    assert!(evt_plain.get("sessionId").is_none());
    assert!(evt_plain.get("slot").is_none());
    let evt_full =
        build_permission_resolved_event("r2", Some("opt"), Some(" sid-9 "), Some(" writer "));
    assert_eq!(evt_full["sessionId"], json!("sid-9"));
    assert_eq!(evt_full["slot"], json!("writer"));
}

#[tokio::test]
async fn write_errors_rollback_and_permission_drainers_work() {
    let write_fail = Arc::new(Mutex::new(FailingWriter {
        fail_write: true,
        fail_flush: false,
        buf: Vec::new(),
    }));
    let err = write_jsonrpc_line_to(&write_fail, &json!({ "ok": true }))
        .await
        .expect_err("write failure must propagate");
    assert!(err.contains("Failed to write to agy acp stdin"), "{err}");

    let flush_fail = Arc::new(Mutex::new(FailingWriter {
        fail_write: false,
        fail_flush: true,
        buf: Vec::new(),
    }));
    let err = write_jsonrpc_line_to(&flush_fail, &json!({ "ok": true }))
        .await
        .expect_err("flush failure must propagate");
    assert!(err.contains("Failed to flush agy acp stdin"), "{err}");

    let pending: PendingPermissionMap = Arc::new(Mutex::new(HashMap::new()));
    let epoch = AtomicU64::new(5);
    rollback_permission_if_epoch(
        &epoch,
        &pending,
        4,
        "skip".into(),
        make_perm_entry(json!(1), "skip", "s1", None),
    )
    .await;
    assert!(pending.lock().await.is_empty());
    rollback_permission_if_epoch(
        &epoch,
        &pending,
        5,
        "keep".into(),
        make_perm_entry(json!(2), "keep", "s1", Some("writer")),
    )
    .await;
    assert_eq!(pending.lock().await.len(), 1);

    pending.lock().await.insert(
        "s2".into(),
        make_perm_entry(json!(3), "s2", "s2", Some("reviewer")),
    );
    pending
        .lock()
        .await
        .insert("s3".into(), make_perm_entry(json!(4), "s3", "s3", None));

    let sink = Arc::new(Mutex::new(Vec::<u8>::new()));
    let stale = drain_stale_session_permissions(&pending, &sink, "s1").await;
    assert_eq!(stale.len(), 2);
    assert_eq!(pending.lock().await.len(), 1);

    pending.lock().await.insert(
        "live".into(),
        make_perm_entry(json!(5), "live", "s-live", Some("architect")),
    );
    let mut live_ids = HashSet::new();
    live_ids.insert("s-live".to_string());
    let unmapped = drain_unmapped_session_permissions(&pending, &sink, &live_ids).await;
    assert_eq!(unmapped.len(), 1);
    assert_eq!(unmapped[0].request_id, "keep");

    let by_sess = drain_session_permissions(&pending, &sink, "s-live").await;
    assert_eq!(by_sess.len(), 1);
    assert_eq!(by_sess[0].slot.as_deref(), Some("architect"));

    pending.lock().await.insert(
        "last".into(),
        make_perm_entry(json!(6), "last", "s-last", None),
    );
    let all_drained = drain_pending_permissions(&pending, &sink).await;
    assert_eq!(all_drained, vec!["last"]);
    let raw_out = String::from_utf8(sink.lock().await.clone()).unwrap();
    assert!(raw_out.contains("cancelled"), "{raw_out}");
}

#[cfg(unix)]
#[test]
fn resolve_spawn_cwd_fails_on_dangling_symlink() {
    let temp = TempDirGuard::new("dangling-cwd");
    let link = temp.0.join("dangling");
    std::os::unix::fs::symlink(temp.0.join("nonexistent"), &link).unwrap();
    let err = resolve_spawn_cwd(Some(&link.to_string_lossy()))
        .expect_err("dangling symlink must fail metadata access");
    assert!(err.contains("Failed to access"), "{err}");
}
