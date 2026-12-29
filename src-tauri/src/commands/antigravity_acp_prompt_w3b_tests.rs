// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use super::*;
use crate::commands::antigravity_acp_demux::RunningConnectionFuture;
use crate::commands::antigravity_acp_types::{
    AcpPendingPermission, AcpRpcError, AcpSlotSession, PendingPermissionEntry,
};
use crate::mcp_server::session::SessionScope;
use crate::mcp_server::{LocalMcpBinding, ToolProfile};
use std::collections::{HashMap, HashSet, VecDeque};
use std::future::Future;
use std::pin::Pin;
use std::sync::atomic::{AtomicBool, AtomicU64};
use tokio::io::{AsyncBufReadExt, BufReader, DuplexStream};
use tokio::sync::Mutex;

struct MutatingMcpSource {
    fingerprints: std::sync::Mutex<VecDeque<Option<LocalMcpBinding>>>,
    conn_info: Option<(u16, String, LocalMcpBinding)>,
    clear_on_fingerprint: Option<Arc<SlotConnectionContainer<ActiveAcpConnection>>>,
    clear_on_conn_info: Option<Arc<SlotConnectionContainer<ActiveAcpConnection>>>,
}

impl MutatingMcpSource {
    fn new(
        fps: Vec<Option<LocalMcpBinding>>,
        conn_info: Option<(u16, String, LocalMcpBinding)>,
    ) -> Self {
        Self {
            fingerprints: std::sync::Mutex::new(fps.into()),
            conn_info,
            clear_on_fingerprint: None,
            clear_on_conn_info: None,
        }
    }
}

impl McpAttachmentSource for MutatingMcpSource {
    fn running_binding_fingerprint<'a>(
        &'a self,
    ) -> Pin<Box<dyn Future<Output = Option<LocalMcpBinding>> + Send + 'a>> {
        let next = {
            let mut g = self.fingerprints.lock().expect("fp lock");
            if g.len() > 1 {
                g.pop_front().flatten()
            } else {
                g.front().cloned().flatten()
            }
        };
        let clear = self.clear_on_fingerprint.clone();
        Box::pin(async move {
            if let Some(c) = clear {
                *c.conn.lock().await = None;
            }
            next
        })
    }

    fn running_connection_info_with_binding(
        &self,
        _profile: ToolProfile,
    ) -> RunningConnectionFuture<'_> {
        let info = self.conn_info.clone();
        let clear = self.clear_on_conn_info.clone();
        Box::pin(async move {
            if let Some(c) = clear {
                *c.conn.lock().await = None;
            }
            info
        })
    }
}

fn binding(gen: u64, fp: &str) -> LocalMcpBinding {
    LocalMcpBinding {
        port: 7450,
        scope: SessionScope::Project,
        token_fingerprint: fp.to_string(),
        generation: gen,
    }
}

async fn install_slot(
    state: &AntigravityAcpState,
    slot: AcpRoleSlot,
    sid: &str,
    attached: Option<LocalMcpBinding>,
    profile: Option<String>,
    extra: Vec<AcpExtraMcpServerSpec>,
) -> (DuplexStream, PendingRpcMap, PendingPermissionMap) {
    let container = state.slot_container(slot);
    let epoch = container.bump_epoch();
    let (stdin_w, stdin_r) = tokio::io::duplex(16_384);
    let stdin: AcpStdinWriter = Arc::new(Mutex::new(Box::new(stdin_w)));
    let pending_rpc: PendingRpcMap = Arc::new(Mutex::new(HashMap::new()));
    let pending_permissions: PendingPermissionMap = Arc::new(Mutex::new(HashMap::new()));
    let mut slots = HashMap::new();
    slots.insert(
        slot,
        AcpSlotSession {
            slot,
            session_id: sid.to_string(),
            cwd: "/tmp/w3b-acp".to_string(),
            config_options: vec![json!({ "id": "existing" })],
            attached_local_mcp: attached.is_some(),
            local_mcp_scope: attached.as_ref().map(|b| b.scope.as_str().to_string()),
            effective_mcp_scope: attached
                .as_ref()
                .map(|b| slot.effective_scope(b.scope).as_str().to_string()),
            local_mcp_profile: profile,
            allow_full_legacy: false,
            attached_mcp_binding: attached,
            parent_code_repo_warning: None,
            extra_mcp_servers: extra,
            current_mode: None,
            additional_dirs: Vec::new(),
            in_flight_prompt: Arc::new(AtomicBool::new(false)),
        },
    );
    *container.conn.lock().await = Some(ActiveAcpConnection {
        epoch,
        child: None,
        stdin,
        next_id: AtomicU64::new(1),
        pending_rpc: Arc::clone(&pending_rpc),
        pending_permissions: Arc::clone(&pending_permissions),
        binary_path: "/fake/agy".to_string(),
        agent_name: Some("test-agent".to_string()),
        agent_version: Some("1.0".to_string()),
        protocol_version: Some(1),
        auth_methods: vec![],
        slots,
        active_slot: slot,
        resetting_slots: Arc::new(std::sync::Mutex::new(HashSet::new())),
        connect_cwd: None,
        connect_parent_code_repo_warning: None,
        http_mcp_enabled: true,
        supports_http_mcp: Some(true),
        supports_load_session: Some(true),
        supports_close_session: None,
        supports_image_prompt: None,
        supports_list_sessions: None,
        supports_fork_session: None,
        supports_additional_directories: None,
        additional_dirs: Vec::new(),
        selected_agent: None,
        sandbox: false,
        stderr_ring: Arc::new(Mutex::new(VecDeque::new())),
    });
    (stdin_r, pending_rpc, pending_permissions)
}

fn spawn_responder(
    stdin_r: DuplexStream,
    pending_rpc: PendingRpcMap,
    replies: Vec<Result<Value, AcpRpcError>>,
) -> tokio::task::JoinHandle<Vec<Value>> {
    tokio::spawn(async move {
        let mut reader = BufReader::new(stdin_r);
        let mut captured = Vec::new();
        let mut queue: VecDeque<_> = replies.into();
        while let Some(reply) = queue.pop_front() {
            let mut line = String::new();
            if reader.read_line(&mut line).await.unwrap_or(0) == 0 {
                break;
            }
            let Ok(val) = serde_json::from_str::<Value>(&line) else {
                continue;
            };
            if let Some(id_val) = val.get("id") {
                if val.get("method").is_some() {
                    let key = crate::commands::antigravity_acp_protocol::rpc_id_key(id_val);
                    captured.push(val);
                    if let Some(tx) = pending_rpc.lock().await.remove(&key) {
                        let _ = tx.send(reply);
                    }
                } else {
                    queue.push_front(reply);
                }
            }
        }
        captured
    })
}

fn event_sink() -> (Arc<std::sync::Mutex<Vec<Value>>>, AcpEventTarget) {
    let sink = Arc::new(std::sync::Mutex::new(Vec::new()));
    let target = AcpEventTarget::TestSink(Arc::clone(&sink));
    (sink, target)
}

fn extra_spec(name: &str) -> AcpExtraMcpServerSpec {
    AcpExtraMcpServerSpec {
        name: name.to_string(),
        server_id: None,
        transport: "http".to_string(),
        url: Some("https://mcp.example.com/mcp".to_string()),
        command: None,
        args: None,
        env: None,
        read_only: true,
    }
}

#[tokio::test]
async fn acquire_prompt_context_rejects_wrong_sid_and_in_flight() {
    let state = AntigravityAcpState::default();
    let container = Arc::clone(state.slot_container(AcpRoleSlot::Writer));
    let _ = install_slot(&state, AcpRoleSlot::Writer, "s-1", None, None, vec![]).await;

    assert!(
        acquire_prompt_context(&container, AcpRoleSlot::Writer, "s-wrong", None)
            .await
            .is_err()
    );

    let _ctx = acquire_prompt_context(&container, AcpRoleSlot::Writer, "s-1", None)
        .await
        .expect("first acquire");
    assert!(
        acquire_prompt_context(&container, AcpRoleSlot::Writer, "s-1", None)
            .await
            .is_err()
    );
}

#[tokio::test]
async fn refresh_stale_mcp_covers_invalid_profile_closed_conn_and_extra_servers() {
    let b1 = binding(1, "fp-1");
    let b2 = binding(2, "fp-2");
    let (_sink, target) = event_sink();

    // 1) Invalid profile error path (L141).
    let s1 = AntigravityAcpState::default();
    let c1 = Arc::clone(s1.slot_container(AcpRoleSlot::Reviewer));
    let _ = install_slot(
        &s1,
        AcpRoleSlot::Reviewer,
        "sid-1",
        Some(b1.clone()),
        Some("writer-sub".to_string()),
        vec![],
    )
    .await;
    let ctx1 = acquire_prompt_context(&c1, AcpRoleSlot::Reviewer, "sid-1", None)
        .await
        .expect("ctx1");
    let m1 = MutatingMcpSource::new(
        vec![Some(b2.clone())],
        Some((7450, "tok".into(), b2.clone())),
    );
    let err_prof = refresh_stale_mcp_binding_if_needed(&s1, &c1, &m1, &target, "sid-1", &ctx1)
        .await
        .unwrap_err();
    assert!(err_prof.contains("read-only"), "got: {err_prof}");

    // 2) Connection closed during running_connection_info_with_binding (L170).
    let s2 = AntigravityAcpState::default();
    let c2 = Arc::clone(s2.slot_container(AcpRoleSlot::Writer));
    let _ = install_slot(
        &s2,
        AcpRoleSlot::Writer,
        "sid-2",
        Some(b1.clone()),
        Some("writer-sub".to_string()),
        vec![],
    )
    .await;
    let ctx2 = acquire_prompt_context(&c2, AcpRoleSlot::Writer, "sid-2", None)
        .await
        .expect("ctx2");
    let mut m2 = MutatingMcpSource::new(
        vec![Some(b2.clone())],
        Some((7450, "tok".into(), b2.clone())),
    );
    m2.clear_on_conn_info = Some(Arc::clone(&c2));
    let err_closed = refresh_stale_mcp_binding_if_needed(&s2, &c2, &m2, &target, "sid-2", &ctx2)
        .await
        .unwrap_err();
    assert!(
        err_closed.contains("closed during MCP refresh"),
        "got: {err_closed}"
    );

    // 3) Valid extra MCP server extends refresh_servers; empty configOptions preserves existing (L176-182, 224-229).
    let s3 = AntigravityAcpState::default();
    let c3 = Arc::clone(s3.slot_container(AcpRoleSlot::Writer));
    let (r3, rpc3, _) = install_slot(
        &s3,
        AcpRoleSlot::Writer,
        "sid-3",
        Some(b1.clone()),
        Some("writer-sub".to_string()),
        vec![extra_spec("ext-ok")],
    )
    .await;
    let ctx3 = acquire_prompt_context(&c3, AcpRoleSlot::Writer, "sid-3", None)
        .await
        .expect("ctx3");
    let m3 = MutatingMcpSource::new(
        vec![Some(b2.clone()), Some(b2.clone())],
        Some((7450, "tok".into(), b2.clone())),
    );
    let resp3 = spawn_responder(
        r3,
        rpc3,
        vec![Ok(json!({ "sessionId": "sid-3", "configOptions": [] }))],
    );
    refresh_stale_mcp_binding_if_needed(&s3, &c3, &m3, &target, "sid-3", &ctx3)
        .await
        .expect("refresh with valid extra mcp");
    let captured3 = resp3.await.expect("responder3");
    let servers = captured3[0]["params"]["mcpServers"]
        .as_array()
        .expect("mcpServers");
    assert!(servers.iter().any(|v| v["name"] == "ext-ok"));

    // 4) Invalid extra MCP server logs warning and proceeds (L184-186).
    let s4 = AntigravityAcpState::default();
    let c4 = Arc::clone(s4.slot_container(AcpRoleSlot::Writer));
    let (r4, rpc4, _) = install_slot(
        &s4,
        AcpRoleSlot::Writer,
        "sid-4",
        Some(b1),
        Some("writer-sub".to_string()),
        vec![extra_spec("niko-buddy-spoof")],
    )
    .await;
    let ctx4 = acquire_prompt_context(&c4, AcpRoleSlot::Writer, "sid-4", None)
        .await
        .expect("ctx4");
    let m4 = MutatingMcpSource::new(
        vec![Some(b2.clone()), Some(b2.clone())],
        Some((7450, "tok".into(), b2)),
    );
    let _resp4 = spawn_responder(r4, rpc4, vec![Ok(json!({ "sessionId": "sid-4" }))]);
    refresh_stale_mcp_binding_if_needed(&s4, &c4, &m4, &target, "sid-4", &ctx4)
        .await
        .expect("invalid extra mcp is skipped with warning");
}

#[tokio::test]
async fn prompt_on_container_covers_closed_before_send_and_cancel_error_drain() {
    let b1 = binding(1, "fp-same");

    // 1) Closed connection right before sending session/prompt (L295).
    let s1 = AntigravityAcpState::default();
    let c1 = Arc::clone(s1.slot_container(AcpRoleSlot::Writer));
    let _ = install_slot(
        &s1,
        AcpRoleSlot::Writer,
        "sid-close",
        Some(b1.clone()),
        Some("writer-sub".to_string()),
        vec![],
    )
    .await;
    let mut m1 = MutatingMcpSource::new(vec![Some(b1.clone())], None);
    m1.clear_on_fingerprint = Some(Arc::clone(&c1));
    let (_sink1, target1) = event_sink();
    let err_before_send = prompt_on_container(
        &s1,
        &c1,
        &m1,
        &target1,
        "sid-close".into(),
        "hello".into(),
        None,
        None,
    )
    .await
    .unwrap_err();
    assert!(
        err_before_send.contains("closed before sending prompt"),
        "got: {err_before_send}"
    );

    // 2) RPC error -32097 drains pending permission, emits resolved, sends session/cancel (L315-334).
    let s2 = AntigravityAcpState::default();
    let c2 = Arc::clone(s2.slot_container(AcpRoleSlot::Writer));
    let (r2, rpc2, perms2) =
        install_slot(&s2, AcpRoleSlot::Writer, "sid-err", None, None, vec![]).await;
    perms2.lock().await.insert(
        "perm-1".to_string(),
        PendingPermissionEntry {
            rpc_id: json!("perm-1"),
            info: AcpPendingPermission {
                request_id: "perm-1".to_string(),
                session_id: "sid-err".to_string(),
                slot: Some("writer".to_string()),
                title: "Allow?".to_string(),
                options: vec![],
                tool_kind: None,
                locations: vec![],
                raw_input_summary: None,
                raw_params: json!({}),
            },
        },
    );
    let m2 = MutatingMcpSource::new(vec![], None);
    let (sink2, target2) = event_sink();
    let _resp2 = spawn_responder(
        r2,
        rpc2,
        vec![Err(AcpRpcError {
            code: -32097,
            message: "cancelled with apiKey=sk-1234567890abcdef".to_string(),
        })],
    );
    let err_cancel = prompt_on_container(
        &s2,
        &c2,
        &m2,
        &target2,
        "sid-err".into(),
        "hi".into(),
        None,
        None,
    )
    .await
    .unwrap_err();
    assert!(err_cancel.contains("-32097"), "got: {err_cancel}");
    assert!(perms2.lock().await.is_empty());
    let events = sink2.lock().expect("sink2").clone();
    assert!(events.iter().any(|e| e["kind"] == "permission_resolved"));
}

#[test]
fn w0_6_in_flight_prompt_guard_sets_clamps_and_resets_permission_timeout() {
    use super::super::antigravity_acp_resilience::SlotRuntime;

    let runtime = Arc::new(SlotRuntime::default());
    let flag = Arc::new(AtomicBool::new(false));
    {
        let _guard = InFlightPromptGuard::try_acquire(Arc::clone(&flag))
            .expect("acquire")
            .with_permission_timeout(Arc::clone(&runtime), Some(180));
        assert_eq!(runtime.permission_timeout_ms(), 180_000);
    }
    assert_eq!(runtime.permission_timeout_ms(), 0);
    assert!(!flag.load(Ordering::Acquire));

    // Upper bound clamping (> 600s -> 600s) and interactive None / Some(0) -> 0.
    {
        let _guard = InFlightPromptGuard::try_acquire(Arc::clone(&flag))
            .expect("acquire clamped")
            .with_permission_timeout(Arc::clone(&runtime), Some(9999));
        assert_eq!(runtime.permission_timeout_ms(), 600_000);
    }
    assert_eq!(runtime.permission_timeout_ms(), 0);

    {
        let _guard = InFlightPromptGuard::try_acquire(Arc::clone(&flag))
            .expect("acquire none")
            .with_permission_timeout(Arc::clone(&runtime), None);
        assert_eq!(runtime.permission_timeout_ms(), 0);
    }
}
