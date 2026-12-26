// Copyright (c) 2026 Niko Buddy Contributors. MIT License.
// SPDX-License-Identifier: MIT

use super::*;
use serde_json::json;

#[test]
fn parse_agy_mcp_list_extracts_metadata_without_leaking_command_or_url() {
    let sample = "\x1b[1mNAME            TYPE   STATUS    COMMAND/URL\x1b[0m\n\
                  weknora         stdio  enabled   python /secret/path --token sk-1234567890abcd\n\
                  niko-buddy      http   enabled   http://127.0.0.1:45871/mcp?token=topsecret\n\
                  archived-tool   sse    disabled  https://user:pass@example.com/sse\n\
                  unknown-row     foo    bar       ignored\n";
    let servers = parse_agy_mcp_list_output(sample);
    assert_eq!(
        servers,
        vec![
            AcpNativeMcpServer {
                name: "weknora".to_string(),
                transport: "stdio".to_string(),
                enabled: true,
            },
            AcpNativeMcpServer {
                name: "niko-buddy".to_string(),
                transport: "http".to_string(),
                enabled: true,
            },
            AcpNativeMcpServer {
                name: "archived-tool".to_string(),
                transport: "sse".to_string(),
                enabled: false,
            },
        ]
    );
    let json_str = serde_json::to_string(&servers).unwrap();
    assert!(!json_str.contains("topsecret"));
    assert!(!json_str.contains("sk-1234567890"));
    assert!(!json_str.contains("example.com"));
}

#[test]
fn parse_agy_plugin_list_extracts_status_version_and_redacted_components() {
    let sample = "- agy-fast (enabled, 2.1.0)\n\
                      Components: 5 MCP tools, 1 rule\n\
                  - legacy-pack (disabled, 0.9.0)\n\
                      Components: Bearer super-secret-token-xyz\n\
                  - minimal-plugin (enabled)\n";
    let plugins = parse_agy_plugin_list_output(sample);
    assert_eq!(plugins.len(), 3);
    assert_eq!(plugins[0].name, "agy-fast");
    assert!(plugins[0].enabled);
    assert_eq!(plugins[0].version.as_deref(), Some("2.1.0"));
    assert_eq!(
        plugins[0].summary.as_deref(),
        Some("Components: 5 MCP tools, 1 rule")
    );
    assert_eq!(plugins[1].name, "legacy-pack");
    assert!(!plugins[1].enabled);
    assert!(plugins[1]
        .summary
        .as_deref()
        .unwrap()
        .contains("Bearer [REDACTED]"));
    assert_eq!(plugins[2].name, "minimal-plugin");
    assert!(plugins[2].enabled);
    assert_eq!(plugins[2].version, None);
}

#[test]
fn parse_agy_agent_list_filters_headers_and_unsafe_tokens() {
    let sample = "NAME       DESCRIPTION\n\
                  - novel-architect   Long-form architect\n\
                  - --evil-flag       Should be rejected\n\
                  - prose_polisher: Copy editor\n";
    let agents = parse_agy_agent_list_output(sample);
    assert_eq!(agents, vec!["novel-architect", "prose_polisher"]);
}

#[test]
fn parse_session_list_result_handles_sessions_and_redacts_titles() {
    let raw = json!({
        "sessions": [
            {
                "sessionId": "sess-1",
                "cwd": "C:\\work\\book",
                "title": "Draft ch1 Bearer secret123",
                "updatedAt": "2026-12-24T12:00:00Z"
            },
            {
                "sessionId": "sess-1",
                "cwd": "C:\\work\\book",
                "title": "duplicate ignored"
            },
            {
                "sessionId": "",
                "cwd": "C:\\work\\book"
            }
        ]
    });
    let parsed = parse_session_list_result(&raw);
    assert_eq!(parsed.len(), 1);
    assert_eq!(parsed[0].session_id, "sess-1");
    assert_eq!(parsed[0].cwd, "C:\\work\\book");
    assert_eq!(
        parsed[0].title.as_deref(),
        Some("Draft ch1 Bearer [REDACTED]")
    );
    assert_eq!(
        parsed[0].updated_at.as_deref(),
        Some("2026-12-24T12:00:00Z")
    );
}

#[test]
fn parsers_cover_ansi_delimiters_bullets_statuses_and_session_cap() {
    assert_eq!(
        strip_ansi_escapes("\x1bXplain\x1b[32mgreen\x1b[0m"),
        "Xplaingreen"
    );

    let mcp_edge = "\n---\n===\nNo MCP servers configured\nonlyone\ntwo cols\n\
                    dup stdio active\nDUP stdio on\nws websocket off\nbadstatus http maybe\n";
    let servers = parse_agy_mcp_list_output(mcp_edge);
    assert_eq!(servers.len(), 2);
    assert_eq!(servers[0].name, "dup");
    assert!(servers[0].enabled);
    assert_eq!(servers[1].name, "ws");
    assert!(!servers[1].enabled);

    let plugin_edge = "\n* \n* (enabled)\n* star-pack (inactive, 1.2.3)\n\
                       Description: Helpful plugin Bearer secret-abc\n\
                       • bullet-pack\n\
                       unrelated line\n";
    let plugins = parse_agy_plugin_list_output(plugin_edge);
    assert_eq!(plugins.len(), 2);
    assert_eq!(plugins[0].name, "star-pack");
    assert!(!plugins[0].enabled);
    assert_eq!(plugins[0].version.as_deref(), Some("1.2.3"));
    assert!(plugins[0]
        .summary
        .as_deref()
        .unwrap()
        .contains("Bearer [REDACTED]"));
    assert_eq!(plugins[1].name, "bullet-pack");
    assert!(plugins[1].enabled);

    let agent_edge = "\n---\n===\nNo agents\nAvailable agents:\nUsage: agy agent\n\
                      AGENT\n* alpha\n• ALPHA\n- \n";
    assert_eq!(parse_agy_agent_list_output(agent_edge), vec!["alpha"]);

    assert!(parse_session_list_result(&json!({"not": "array"})).is_empty());
    let mut many = Vec::new();
    for idx in 0..(MAX_REMOTE_SESSIONS + 5) {
        many.push(json!({
            "id": format!("s-{idx}"),
            "name": format!("Title {idx}"),
            "lastUpdatedAt": "2026-12-25T00:00:00Z"
        }));
    }
    let capped = parse_session_list_result(&Value::Array(many));
    assert_eq!(capped.len(), MAX_REMOTE_SESSIONS);
    assert_eq!(capped[0].session_id, "s-0");
    assert_eq!(capped[0].title.as_deref(), Some("Title 0"));
    assert_eq!(
        capped[0].updated_at.as_deref(),
        Some("2026-12-25T00:00:00Z")
    );
}

#[tokio::test]
async fn run_agy_readonly_probe_covers_stdout_stderr_failure_and_missing_binary() {
    let _serial = crate::tauri_test_harness::global_test_serial_async().await;
    assert!(run_agy_readonly_probe(
        Path::new("nonexistent-agy-probe-bin-xyz"),
        &["--version"],
        None,
    )
    .await
    .is_none());

    #[cfg(unix)]
    {
        let sh = Path::new("/bin/sh");
        let out =
            run_agy_readonly_probe(sh, &["-c", "printf 'v1.6.1\\n'"], Some("/usr/bin:/bin")).await;
        assert_eq!(out.as_deref().map(str::trim), Some("v1.6.1"));

        let err_fb = run_agy_readonly_probe(sh, &["-c", "printf 'from-stderr\\n' >&2"], None).await;
        assert_eq!(err_fb.as_deref().map(str::trim), Some("from-stderr"));

        assert!(run_agy_readonly_probe(sh, &["-c", "true"], None)
            .await
            .is_none());
        assert!(run_agy_readonly_probe(sh, &["-c", "exit 2"], None)
            .await
            .is_none());
    }

    #[cfg(windows)]
    {
        // `build_safe_cli_command` blocks shells like `cmd.exe`; resolve a safe non-shell binary (`node.exe`) from PATH.
        if let Some(node) = std::env::var_os("PATH").and_then(|paths| {
            std::env::split_paths(&paths)
                .map(|d| d.join("node.exe"))
                .find(|p| p.is_file())
        }) {
            let out =
                run_agy_readonly_probe(&node, &["-e", "process.stdout.write('v1.6.1\\n')"], None)
                    .await;
            assert_eq!(out.as_deref().map(str::trim), Some("v1.6.1"));
            let err_fb = run_agy_readonly_probe(
                &node,
                &["-e", "process.stderr.write('from-stderr\\n')"],
                None,
            )
            .await;
            assert_eq!(err_fb.as_deref().map(str::trim), Some("from-stderr"));
            assert!(
                run_agy_readonly_probe(&node, &["-e", "process.exit(1)"], None)
                    .await
                    .is_none()
            );
        }
    }
}

#[cfg(unix)]
#[test]
fn inspect_native_agy_ecosystem_parses_mock_cli_probes() {
    use std::ffi::OsString;
    use std::os::unix::fs::PermissionsExt;

    struct EnvGuard(&'static str, Option<OsString>);
    impl Drop for EnvGuard {
        fn drop(&mut self) {
            match &self.1 {
                Some(v) => std::env::set_var(self.0, v),
                None => std::env::remove_var(self.0),
            }
        }
    }

    let _serial = crate::tauri_test_harness::global_test_serial();
    let _r_path = EnvGuard("PATH", std::env::var_os("PATH"));
    let _r_home = EnvGuard("HOME", std::env::var_os("HOME"));
    let tmp = std::env::temp_dir().join(format!(
        "nb-acp-eco-{}-{}",
        std::process::id(),
        uuid::Uuid::new_v4().simple()
    ));
    std::fs::create_dir_all(&tmp).expect("mkdir");
    let mock_agy = tmp.join("agy");
    std::fs::write(
        &mock_agy,
        "#!/bin/sh\n\
         case \"$1 $2\" in\n\
           '--version '*) echo '1.6.1' ;;\n\
           'mcp list') printf 'NAME TYPE STATUS URL\\nweknora stdio enabled /bin/x\\n' ;;\n\
           'plugin list') printf -- '- agy-fast (enabled, 2.0.0)\\n  Components: 5 tools\\n' ;;\n\
           'agent '*) printf 'NAME DESC\\n- novel-architect Writer\\n' ;;\n\
         esac\n",
    )
    .expect("write mock agy");
    std::fs::set_permissions(&mock_agy, std::fs::Permissions::from_mode(0o755)).expect("chmod");
    let min_path = crate::tauri_test_harness::minimal_system_path_for_test();
    std::env::set_var(
        "PATH",
        format!("{}:{}", tmp.display(), min_path.to_string_lossy()),
    );
    std::env::set_var("HOME", &tmp);

    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .expect("rt");
    let info = rt.block_on(inspect_native_agy_ecosystem());
    assert!(info.available);
    assert_eq!(info.cli_version.as_deref(), Some("1.6.1"));
    assert_eq!(info.mcp_servers.len(), 1);
    assert_eq!(info.plugins.len(), 1);
    assert_eq!(info.agents, vec!["novel-architect"]);

    let _ = std::fs::remove_dir_all(&tmp);
}

#[tokio::test]
async fn fork_session_on_container_and_status_snapshot_cover_all_branches() {
    use std::collections::VecDeque;
    use std::sync::atomic::{AtomicBool, AtomicU64};
    use tokio::io::{AsyncBufReadExt, BufReader};
    use tokio::sync::Mutex;

    use super::super::antigravity_acp_resilience::LogicalConnectConfig;
    use super::super::antigravity_acp_types::{PendingPermissionMap, PendingRpcMap};

    let state = AntigravityAcpState::default();
    let mcp_handle = crate::mcp_server::McpServerHandle::default();
    let event_target = AcpEventTarget::TestSink(Arc::new(std::sync::Mutex::new(Vec::new())));

    // 1. Disconnected snapshot preserves resumable_slots.
    state
        .slot_container(AcpRoleSlot::Reviewer)
        .runtime
        .set_resumable(ResumableSlotMetadata {
            slot: "reviewer".to_string(),
            session_id: "sess-resumable".to_string(),
            cwd: "/tmp/book".to_string(),
            attach_local_mcp: false,
            mcp_profile: None,
        });
    let disconn_snap = status_snapshot_from_state(&state, None).await;
    assert!(!disconn_snap.connected);
    assert!(disconn_snap.resumable_slots.contains_key("reviewer"));

    // 2. Wire a connected Writer container with an in-memory duplex JSON-RPC responder.
    let (stdin_tx, stdin_rx) = tokio::io::duplex(8192);
    let pending_rpc: PendingRpcMap = Arc::new(Mutex::new(HashMap::new()));
    let pending_permissions: PendingPermissionMap = Arc::new(Mutex::new(HashMap::new()));
    let seen_methods = Arc::new(std::sync::Mutex::new(Vec::<String>::new()));

    let responder_rpc = Arc::clone(&pending_rpc);
    let responder_methods = Arc::clone(&seen_methods);
    let responder = tokio::spawn(async move {
        let mut reader = BufReader::new(stdin_rx);
        let mut line = String::new();
        let mut fork_count = 0usize;
        while reader.read_line(&mut line).await.unwrap_or(0) > 0 {
            if let Ok(req) = serde_json::from_str::<Value>(line.trim()) {
                let method = req["method"].as_str().unwrap_or_default().to_string();
                let id = req["id"].as_u64().unwrap_or(0);
                responder_methods.lock().unwrap().push(method.clone());
                let resp = if method == "session/fork" {
                    fork_count += 1;
                    if fork_count == 1 {
                        Ok(json!({}))
                    } else {
                        Ok(json!({
                            "sessionId": format!("sess-forked-{fork_count}"),
                            "modes": { "currentModeId": "plan" },
                            "configOptions": [{ "id": "model", "currentValue": "pro" }]
                        }))
                    }
                } else {
                    Ok(json!({}))
                };
                if let Some(tx) = responder_rpc.lock().await.remove(&format!("n:{id}")) {
                    let _ = tx.send(resp);
                }
            }
            line.clear();
        }
    });

    let container = state.slot_container(AcpRoleSlot::Writer);
    let mut init_slots = HashMap::new();
    init_slots.insert(
        AcpRoleSlot::Writer,
        AcpSlotSession {
            slot: AcpRoleSlot::Writer,
            session_id: "sess-parent".to_string(),
            cwd: "/tmp/book".to_string(),
            config_options: vec![],
            attached_local_mcp: false,
            local_mcp_scope: None,
            effective_mcp_scope: None,
            local_mcp_profile: None,
            allow_full_legacy: false,
            attached_mcp_binding: None,
            parent_code_repo_warning: None,
            extra_mcp_servers: vec![],
            current_mode: Some("default".to_string()),
            additional_dirs: vec![],
            in_flight_prompt: Arc::new(AtomicBool::new(false)),
        },
    );
    *container.conn.lock().await = Some(ActiveAcpConnection {
        epoch: 1,
        child: None,
        stdin: Arc::new(Mutex::new(
            Box::new(stdin_tx) as Box<dyn tokio::io::AsyncWrite + Send + Unpin>
        )),
        next_id: AtomicU64::new(10),
        pending_rpc: Arc::clone(&pending_rpc),
        pending_permissions: Arc::clone(&pending_permissions),
        binary_path: "agy".to_string(),
        agent_name: Some("mock".to_string()),
        agent_version: Some("1.6.1".to_string()),
        protocol_version: Some(1),
        auth_methods: vec![],
        slots: init_slots,
        active_slot: AcpRoleSlot::Writer,
        resetting_slots: Arc::new(std::sync::Mutex::new(HashSet::new())),
        connect_cwd: None,
        connect_parent_code_repo_warning: None,
        http_mcp_enabled: true,
        supports_http_mcp: Some(true),
        supports_load_session: Some(true),
        supports_close_session: Some(true),
        supports_image_prompt: Some(true),
        supports_list_sessions: Some(true),
        supports_fork_session: Some(false),
        supports_additional_directories: Some(true),
        additional_dirs: vec!["/tmp/conn-dir".to_string()],
        selected_agent: None,
        sandbox: false,
        stderr_ring: Arc::new(Mutex::new(VecDeque::new())),
    });

    // 2a. supports_fork_session == Some(false) must reject.
    let no_cap = fork_session_on_container(
        &state,
        container,
        &mcp_handle,
        &event_target,
        "sess-parent".to_string(),
        "/tmp/book".to_string(),
        Some(false),
        crate::mcp_server::ToolProfile::WriterSub,
        false,
        None,
        None,
        vec![],
    )
    .await
    .expect_err("must reject when fork unsupported");
    assert!(no_cap.contains("session/fork"));

    // Enable fork capability.
    container
        .conn
        .lock()
        .await
        .as_mut()
        .unwrap()
        .supports_fork_session = Some(true);

    // 2b. Missing sessionId in response errors cleanly.
    let missing_sid = fork_session_on_container(
        &state,
        container,
        &mcp_handle,
        &event_target,
        "sess-parent".to_string(),
        "/tmp/book".to_string(),
        Some(false),
        crate::mcp_server::ToolProfile::WriterSub,
        false,
        None,
        None,
        vec![],
    )
    .await
    .expect_err("missing sessionId must fail");
    assert!(missing_sid.contains("missing sessionId"));

    // 2c. Successful fork inherits conn_additional_dirs when explicit_additional_dirs is empty
    //     and does NOT call session/close on parent session.
    let ok_fallback = fork_session_on_container(
        &state,
        container,
        &mcp_handle,
        &event_target,
        "sess-parent".to_string(),
        "/tmp/book".to_string(),
        Some(false),
        crate::mcp_server::ToolProfile::WriterSub,
        false,
        None,
        None,
        vec![],
    )
    .await
    .expect("fork with fallback dirs");
    assert_eq!(ok_fallback.session_id, "sess-forked-2");
    assert_eq!(ok_fallback.current_mode.as_deref(), Some("plan"));
    assert_eq!(ok_fallback.additional_dirs, vec!["/tmp/conn-dir"]);

    // 2d. Successful fork with explicit_additional_dirs overrides fallback.
    let ok_explicit = fork_session_on_container(
        &state,
        container,
        &mcp_handle,
        &event_target,
        "sess-forked-2".to_string(),
        "/tmp/book".to_string(),
        Some(false),
        crate::mcp_server::ToolProfile::WriterSub,
        false,
        None,
        None,
        vec!["/tmp/explicit-dir".to_string()],
    )
    .await
    .expect("fork with explicit dirs");
    assert_eq!(ok_explicit.session_id, "sess-forked-3");
    assert_eq!(ok_explicit.additional_dirs, vec!["/tmp/explicit-dir"]);
    assert!(
        !seen_methods
            .lock()
            .unwrap()
            .iter()
            .any(|m| m == "session/close"),
        "fork must keep source session open"
    );

    // 3. Connected status_snapshot_from_state when active_slot is Architect (unconnected)
    //    falls back to Writer conn + LogicalConnectConfig fields.
    state.set_active_slot(AcpRoleSlot::Architect);
    state
        .pool
        .set_logical_connect_config(Some(LogicalConnectConfig {
            connect_cwd: Some("/tmp/logical-cwd".to_string()),
            connect_parent_code_repo_warning: Some("logical-warn".to_string()),
            http_mcp_enabled: true,
            additional_dirs: vec!["/tmp/logical-dir".to_string()],
            selected_agent: Some("novel-architect".to_string()),
            sandbox: true,
        }));
    container
        .conn
        .lock()
        .await
        .as_mut()
        .unwrap()
        .additional_dirs
        .clear();
    let conn_snap = status_snapshot_from_state(&state, None).await;
    assert!(conn_snap.connected);
    assert_eq!(conn_snap.additional_dirs, vec!["/tmp/logical-dir"]);
    assert_eq!(conn_snap.selected_agent.as_deref(), Some("novel-architect"));
    assert!(conn_snap.sandbox);
    assert!(conn_snap.resumable_slots.contains_key("reviewer"));

    *container.conn.lock().await = None;
    responder.abort();
}

#[tokio::test]
async fn batch5_ecosystem_fork_errors_snapshot_pending_and_permission_edges() {
    use std::collections::VecDeque;
    use std::sync::atomic::{AtomicBool, AtomicU64};
    use tokio::io::{AsyncBufReadExt, BufReader};
    use tokio::sync::Mutex;

    use super::super::antigravity_acp_types::{
        AcpRpcError, PendingPermissionEntry, PendingPermissionMap, PendingRpcMap,
    };

    let state = AntigravityAcpState::default();
    let mcp_handle = crate::mcp_server::McpServerHandle::default();
    let event_target = AcpEventTarget::TestSink(Arc::new(std::sync::Mutex::new(Vec::new())));
    let container = state.slot_container(AcpRoleSlot::Writer);

    // 1. Disconnected container fails fork_session_on_container via prepare_slot_session_reset_inner.
    assert!(fork_session_on_container(
        &state,
        container,
        &mcp_handle,
        &event_target,
        "sess-parent".to_string(),
        "/tmp/book".to_string(),
        Some(false),
        crate::mcp_server::ToolProfile::WriterSub,
        false,
        None,
        None,
        vec![],
    )
    .await
    .is_err());

    // 2. Wire connected Writer container whose responder returns an RPC error on first fork,
    //    then succeeds on second fork (with empty additional_dirs).
    let (stdin_tx, stdin_rx) = tokio::io::duplex(8192);
    let pending_rpc: PendingRpcMap = Arc::new(Mutex::new(HashMap::new()));
    let pending_permissions: PendingPermissionMap = Arc::new(Mutex::new(HashMap::new()));
    let responder_rpc = Arc::clone(&pending_rpc);
    let responder = tokio::spawn(async move {
        let mut reader = BufReader::new(stdin_rx);
        let mut line = String::new();
        let mut count = 0usize;
        while reader.read_line(&mut line).await.unwrap_or(0) > 0 {
            if let Ok(req) = serde_json::from_str::<Value>(line.trim()) {
                if req["method"].as_str() == Some("session/fork") {
                    let id = req["id"].as_u64().unwrap_or(0);
                    count += 1;
                    let resp = if count == 1 {
                        Err(AcpRpcError {
                            code: -32001,
                            message: "fork denied Bearer secret-fork-token".to_string(),
                        })
                    } else {
                        Ok(json!({ "sessionId": "sess-forked-no-dirs" }))
                    };
                    if let Some(tx) = responder_rpc.lock().await.remove(&format!("n:{id}")) {
                        let _ = tx.send(resp);
                    }
                }
            }
            line.clear();
        }
    });

    pending_permissions.lock().await.insert(
        "n:5".to_string(),
        PendingPermissionEntry {
            rpc_id: json!(5),
            info: AcpPendingPermission {
                request_id: "n:5".to_string(),
                session_id: "sess-parent".to_string(),
                slot: Some("writer".to_string()),
                title: "Pending check".to_string(),
                options: vec![],
                tool_kind: None,
                locations: vec![],
                raw_input_summary: None,
                raw_params: json!({}),
            },
        },
    );

    let mut init_slots = HashMap::new();
    init_slots.insert(
        AcpRoleSlot::Writer,
        AcpSlotSession {
            slot: AcpRoleSlot::Writer,
            session_id: "sess-parent".to_string(),
            cwd: "/tmp/book".to_string(),
            config_options: vec![],
            attached_local_mcp: false,
            local_mcp_scope: None,
            effective_mcp_scope: None,
            local_mcp_profile: None,
            allow_full_legacy: false,
            attached_mcp_binding: None,
            parent_code_repo_warning: None,
            extra_mcp_servers: vec![],
            current_mode: None,
            additional_dirs: vec![],
            in_flight_prompt: Arc::new(AtomicBool::new(false)),
        },
    );
    container.runtime.set_resumable(ResumableSlotMetadata {
        slot: "writer".to_string(),
        session_id: "sess-old".to_string(),
        cwd: "/tmp/book".to_string(),
        attach_local_mcp: false,
        mcp_profile: None,
    });
    *container.conn.lock().await = Some(ActiveAcpConnection {
        epoch: 1,
        child: None,
        stdin: Arc::new(Mutex::new(
            Box::new(stdin_tx) as Box<dyn tokio::io::AsyncWrite + Send + Unpin>
        )),
        next_id: AtomicU64::new(1),
        pending_rpc: Arc::clone(&pending_rpc),
        pending_permissions: Arc::clone(&pending_permissions),
        binary_path: "agy".to_string(),
        agent_name: Some("mock".to_string()),
        agent_version: Some("1.6.1".to_string()),
        protocol_version: Some(1),
        auth_methods: vec![],
        slots: init_slots,
        active_slot: AcpRoleSlot::Writer,
        resetting_slots: Arc::new(std::sync::Mutex::new(HashSet::new())),
        connect_cwd: Some("/tmp/primary-cwd".to_string()),
        connect_parent_code_repo_warning: Some("primary-warn".to_string()),
        http_mcp_enabled: true,
        supports_http_mcp: Some(true),
        supports_load_session: Some(true),
        supports_close_session: Some(true),
        supports_image_prompt: Some(true),
        supports_list_sessions: Some(true),
        supports_fork_session: Some(true),
        supports_additional_directories: Some(true),
        additional_dirs: vec!["/tmp/primary-dir".to_string()],
        selected_agent: Some("primary-agent".to_string()),
        sandbox: true,
        stderr_ring: Arc::new(Mutex::new(VecDeque::new())),
    });

    // 2a. status_snapshot_from_state collects pending_permissions, skips resumable for live slot,
    //     and reads primary connect_cwd / warning / additional_dirs / selected_agent directly.
    let snap_primary = status_snapshot_from_state(&state, None).await;
    assert_eq!(snap_primary.pending_permissions.len(), 1);
    assert!(!snap_primary.resumable_slots.contains_key("writer"));
    assert_eq!(snap_primary.additional_dirs, vec!["/tmp/primary-dir"]);
    assert_eq!(
        snap_primary.selected_agent.as_deref(),
        Some("primary-agent")
    );

    // 2b. With primary optional fields cleared and logical_connect_config == None, hits (None, None) arms.
    {
        let mut guard = container.conn.lock().await;
        let conn = guard.as_mut().unwrap();
        conn.connect_cwd = None;
        conn.connect_parent_code_repo_warning = None;
        conn.additional_dirs.clear();
        conn.selected_agent = None;
        conn.sandbox = false;
    }
    let snap_empty_meta = status_snapshot_from_state(&state, None).await;
    assert!(snap_empty_meta.additional_dirs.is_empty());
    assert!(snap_empty_meta.selected_agent.is_none());
    assert!(!snap_empty_meta.sandbox);

    // 2c. Invalid extra_mcp_servers spec fails before RPC.
    let bad_extra: AcpExtraMcpServerSpec = serde_json::from_value(json!({
        "name": "",
        "transport": "http",
        "url": "not-a-valid-url"
    }))
    .expect("deserialize bad extra spec");
    assert!(fork_session_on_container(
        &state,
        container,
        &mcp_handle,
        &event_target,
        "sess-parent".to_string(),
        "/tmp/book".to_string(),
        Some(false),
        crate::mcp_server::ToolProfile::WriterSub,
        false,
        None,
        Some(vec![bad_extra]),
        vec![],
    )
    .await
    .is_err());

    // 2d. RPC error in fork_session_on_container maps & redacts error.
    let rpc_err = fork_session_on_container(
        &state,
        container,
        &mcp_handle,
        &event_target,
        "sess-parent".to_string(),
        "/tmp/book".to_string(),
        Some(false),
        crate::mcp_server::ToolProfile::WriterSub,
        false,
        None,
        None,
        vec![],
    )
    .await
    .expect_err("fork rpc error must propagate");
    assert!(!rpc_err.contains("secret-fork-token"), "{rpc_err}");

    // 2e. Second fork succeeds with empty effective_additional_dirs (omits additionalDirectories key).
    let ok_no_dirs = fork_session_on_container(
        &state,
        container,
        &mcp_handle,
        &event_target,
        "sess-parent".to_string(),
        "/tmp/book".to_string(),
        Some(false),
        crate::mcp_server::ToolProfile::WriterSub,
        false,
        None,
        None,
        vec![],
    )
    .await
    .expect("fork without additional dirs ok");
    assert_eq!(ok_no_dirs.session_id, "sess-forked-no-dirs");
    assert!(ok_no_dirs.additional_dirs.is_empty());

    // 3. take_pending_permission_entry trimmed match, bare string match, and ambiguous num+str miss.
    let perm_map: PendingPermissionMap = Arc::new(Mutex::new(HashMap::new()));
    let mk_entry = |id: &str| PendingPermissionEntry {
        rpc_id: json!(id),
        info: AcpPendingPermission {
            request_id: id.to_string(),
            session_id: "s".to_string(),
            slot: None,
            title: "t".to_string(),
            options: vec![],
            tool_kind: None,
            locations: vec![],
            raw_input_summary: None,
            raw_params: json!({}),
        },
    };
    {
        let mut g = perm_map.lock().await;
        g.insert("n:5".to_string(), mk_entry("n:5"));
        g.insert("s:alpha".to_string(), mk_entry("s:alpha"));
        g.insert("n:7".to_string(), mk_entry("n:7"));
        g.insert("s:7".to_string(), mk_entry("s:7"));
    }
    assert_eq!(
        take_pending_permission_entry(&perm_map, " n:5 ")
            .await
            .map(|(k, _)| k),
        Some("n:5".to_string())
    );
    assert_eq!(
        take_pending_permission_entry(&perm_map, "alpha")
            .await
            .map(|(k, _)| k),
        Some("s:alpha".to_string())
    );
    assert!(take_pending_permission_entry(&perm_map, "7")
        .await
        .is_none());

    *container.conn.lock().await = None;
    responder.abort();
}
