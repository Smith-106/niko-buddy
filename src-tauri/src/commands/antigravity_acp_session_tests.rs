use super::super::antigravity_acp_demux::RunningConnectionFuture;
use super::super::antigravity_acp_prompt::{
    acquire_prompt_context, build_prompt_blocks, emit_local_mcp_stale_event,
    refresh_stale_mcp_binding_if_needed,
};
use super::super::antigravity_acp_protocol::{
    compute_local_mcp_staleness, resolve_slot_mcp_profile,
};
use super::super::antigravity_acp_types::{
    AcpPendingPermission, AcpRpcError, PendingPermissionEntry,
};
use super::*;
use crate::mcp_server::session::SessionScope;
use crate::mcp_server::{LocalMcpBinding, ProfileTokens, ToolProfile};
use std::future::Future;
use std::path::PathBuf;
use std::pin::Pin;
use tokio::io::{AsyncBufReadExt, DuplexStream};
use tokio::process::Command;

struct TempDirGuard {
    path: PathBuf,
}

impl TempDirGuard {
    fn new(tag: &str) -> Self {
        let path = std::env::temp_dir().join(format!(
            "nb-w28-acp-{tag}-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(&path).expect("create temp dir");
        Self { path }
    }
}

impl Drop for TempDirGuard {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.path);
    }
}

#[derive(Default)]
struct ScriptedMcpSource {
    fingerprints: std::sync::Mutex<VecDeque<Option<LocalMcpBinding>>>,
    conn_info: std::sync::Mutex<Option<(u16, String, LocalMcpBinding)>>,
    profile_tokens: std::sync::Mutex<Option<ProfileTokens>>,
    requested_profiles: std::sync::Mutex<Vec<ToolProfile>>,
}

impl ScriptedMcpSource {
    fn fixed(
        binding: Option<LocalMcpBinding>,
        info: Option<(u16, String, LocalMcpBinding)>,
    ) -> Self {
        let mut q = VecDeque::new();
        q.push_back(binding);
        Self {
            fingerprints: std::sync::Mutex::new(q),
            conn_info: std::sync::Mutex::new(info),
            profile_tokens: std::sync::Mutex::new(None),
            requested_profiles: std::sync::Mutex::new(Vec::new()),
        }
    }

    fn sequence(
        fps: Vec<Option<LocalMcpBinding>>,
        info: Option<(u16, String, LocalMcpBinding)>,
    ) -> Self {
        Self {
            fingerprints: std::sync::Mutex::new(fps.into()),
            conn_info: std::sync::Mutex::new(info),
            profile_tokens: std::sync::Mutex::new(None),
            requested_profiles: std::sync::Mutex::new(Vec::new()),
        }
    }

    fn with_profile_tokens(
        port: u16,
        tokens: ProfileTokens,
        scope: SessionScope,
        generation: u64,
    ) -> Self {
        let binding = LocalMcpBinding {
            port,
            scope,
            token_fingerprint: tokens.combined_fingerprint(),
            generation,
        };
        let mut q = VecDeque::new();
        q.push_back(Some(binding.clone()));
        Self {
            fingerprints: std::sync::Mutex::new(q),
            conn_info: std::sync::Mutex::new(Some((port, String::new(), binding))),
            profile_tokens: std::sync::Mutex::new(Some(tokens)),
            requested_profiles: std::sync::Mutex::new(Vec::new()),
        }
    }

    fn requested_profiles(&self) -> Vec<ToolProfile> {
        self.requested_profiles
            .lock()
            .expect("requested_profiles lock")
            .clone()
    }
}

impl McpAttachmentSource for ScriptedMcpSource {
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
        Box::pin(async move { next })
    }

    fn running_connection_info_with_binding(
        &self,
        profile: ToolProfile,
    ) -> RunningConnectionFuture<'_> {
        self.requested_profiles
            .lock()
            .expect("requested_profiles lock")
            .push(profile);
        let scoped_token = self
            .profile_tokens
            .lock()
            .expect("profile_tokens lock")
            .as_ref()
            .map(|tokens| tokens.token_for(profile).to_string());
        let val = self.conn_info.lock().expect("info lock").clone().map(
            |(port, fallback_token, binding)| {
                (port, scoped_token.unwrap_or(fallback_token), binding)
            },
        );
        Box::pin(async move { val })
    }
}

fn make_binding(gen_num: u64, fp: &str, scope: SessionScope) -> LocalMcpBinding {
    LocalMcpBinding {
        port: 7450,
        scope,
        token_fingerprint: fp.to_string(),
        generation: gen_num,
    }
}

fn make_perm(req_id: &str, session_id: &str, slot: Option<&str>) -> PendingPermissionEntry {
    PendingPermissionEntry {
        rpc_id: json!(req_id),
        info: AcpPendingPermission {
            request_id: req_id.to_string(),
            session_id: session_id.to_string(),
            slot: slot.map(str::to_string),
            title: "Confirm".to_string(),
            options: vec![],
            tool_kind: None,
            locations: vec![],
            raw_input_summary: None,
            raw_params: json!({}),
        },
    }
}

async fn install_conn(
    state: &AntigravityAcpState,
    slot: AcpRoleSlot,
    session: Option<(&str, &str, Option<LocalMcpBinding>)>,
    http_mcp_enabled: bool,
    supports_http_mcp: Option<bool>,
    supports_load_session: Option<bool>,
) -> (DuplexStream, PendingRpcMap, PendingPermissionMap, u64) {
    let container = state.slot_container(slot);
    let epoch = container.bump_epoch();
    let (stdin_w, stdin_r) = tokio::io::duplex(16_384);
    let stdin: AcpStdinWriter = Arc::new(Mutex::new(Box::new(stdin_w)));
    let pending_rpc: PendingRpcMap = Arc::new(Mutex::new(HashMap::new()));
    let pending_permissions: PendingPermissionMap = Arc::new(Mutex::new(HashMap::new()));
    let mut slots = HashMap::new();
    if let Some((sid, cwd, binding)) = session {
        slots.insert(
            slot,
            AcpSlotSession {
                slot,
                session_id: sid.to_string(),
                cwd: cwd.to_string(),
                config_options: vec![],
                attached_local_mcp: binding.is_some(),
                local_mcp_scope: binding.as_ref().map(|b| b.scope.as_str().to_string()),
                effective_mcp_scope: binding
                    .as_ref()
                    .map(|b| slot.effective_scope(b.scope).as_str().to_string()),
                local_mcp_profile: Some(slot.default_profile().as_str().to_string()),
                allow_full_legacy: false,
                attached_mcp_binding: binding,
                parent_code_repo_warning: None,
                extra_mcp_servers: Vec::new(),
                current_mode: None,
                additional_dirs: Vec::new(),
                in_flight_prompt: Arc::new(AtomicBool::new(false)),
            },
        );
    }
    let active = ActiveAcpConnection {
        epoch,
        child: None,
        stdin,
        next_id: AtomicU64::new(10),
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
        http_mcp_enabled,
        supports_http_mcp,
        supports_load_session,
        supports_close_session: None,
        supports_image_prompt: None,
        supports_list_sessions: None,
        supports_fork_session: None,
        supports_additional_directories: None,
        additional_dirs: Vec::new(),
        selected_agent: None,
        sandbox: false,
        stderr_ring: Arc::new(Mutex::new(VecDeque::new())),
    };
    *container.conn.lock().await = Some(active);
    (stdin_r, pending_rpc, pending_permissions, epoch)
}

fn spawn_rpc_responder(
    stdin_r: DuplexStream,
    pending_rpc: PendingRpcMap,
    responses: Vec<Result<Value, AcpRpcError>>,
) -> tokio::task::JoinHandle<Vec<Value>> {
    tokio::spawn(async move {
        let mut reader = BufReader::new(stdin_r);
        let mut captured = Vec::new();
        let mut queue: VecDeque<Result<Value, AcpRpcError>> = responses.into();
        while let Some(reply) = queue.pop_front() {
            let mut line = String::new();
            let n = reader.read_line(&mut line).await.unwrap_or(0);
            if n == 0 {
                break;
            }
            let Ok(val) = serde_json::from_str::<Value>(&line) else {
                continue;
            };
            if let Some(id_val) = val.get("id") {
                let key = crate::commands::antigravity_acp_protocol::rpc_id_key(id_val);
                if val.get("method").is_some() {
                    captured.push(val);
                    if let Some(tx) = pending_rpc.lock().await.remove(&key) {
                        let _ = tx.send(reply);
                    }
                } else {
                    // Response frame written by drain_session_permissions; keep reply for next request.
                    queue.push_front(reply);
                }
            }
        }
        captured
    })
}

#[test]
fn pure_slot_cwd_prompt_blocks_and_stale_event_helpers() {
    assert_eq!(resolve_explicit_writer_slot(None).expect("none"), None);
    assert_eq!(
        resolve_explicit_writer_slot(Some("writer")).expect("w"),
        Some(AcpRoleSlot::Writer)
    );
    assert_eq!(
        resolve_explicit_writer_slot(Some("reviewer")).expect("r"),
        Some(AcpRoleSlot::Reviewer)
    );
    assert_eq!(
        resolve_explicit_writer_slot(Some("architect")).expect("a"),
        Some(AcpRoleSlot::Architect)
    );
    assert!(resolve_explicit_writer_slot(Some("unknown")).is_err());

    let tmp = TempDirGuard::new("cwd");
    let dir_str = tmp.path.to_string_lossy().to_string();
    assert_eq!(
        validate_session_workspace_cwd(&format!("  {dir_str}  ")).expect("valid cwd"),
        dir_str
    );
    assert!(validate_session_workspace_cwd("").is_err());
    assert!(validate_session_workspace_cwd("relative/path").is_err());
    assert!(validate_session_workspace_cwd(&tmp.path.join("missing").to_string_lossy()).is_err());
    let reg = tmp.path.join("file.txt");
    std::fs::write(&reg, b"x").expect("write");
    assert!(validate_session_workspace_cwd(&reg.to_string_lossy()).is_err());

    #[cfg(windows)]
    let outside = r"C:\Windows\System32\nb-w28-acp-deny";
    #[cfg(not(windows))]
    let outside = "/etc/nb-w28-acp-deny";
    assert!(validate_session_workspace_cwd(outside)
        .expect_err("out of scope")
        .contains("FS_SCOPE_DENIED"));

    let b1 = build_prompt_blocks(None, None, "hello".into());
    assert_eq!(b1.len(), 1);
    assert_eq!(b1[0]["text"], "hello");

    let b2 = build_prompt_blocks(Some("T".into()), Some("   \n ".into()), "hello".into());
    assert_eq!(b2.len(), 1);

    let b3 = build_prompt_blocks(
        Some("Chapter 1".into()),
        Some("  scene text  ".into()),
        "continue".into(),
    );
    assert_eq!(b3.len(), 2);
    assert!(b3[0]["text"]
        .as_str()
        .unwrap_or("")
        .contains("[Attached context: Chapter 1]\nscene text"));
    assert_eq!(b3[1]["text"], "continue");

    let sink = Arc::new(std::sync::Mutex::new(Vec::new()));
    let target = AcpEventTarget::TestSink(Arc::clone(&sink));
    emit_local_mcp_stale_event(
        &target,
        AcpRoleSlot::Architect,
        "s-1",
        "server_restarted",
        "msg",
    );
    let emitted = sink.lock().expect("sink").clone();
    assert_eq!(emitted.len(), 1);
    assert_eq!(emitted[0]["kind"], "local_mcp_stale");
    assert_eq!(emitted[0]["slot"], "architect");
    assert_eq!(emitted[0]["sessionId"], "s-1");
    assert_eq!(emitted[0]["reason"], "server_restarted");
}

#[tokio::test]
async fn find_container_and_spawn_child_missing_binary_errors() {
    let tmp = TempDirGuard::new("find");
    let missing_bin = tmp.path.join("definitely-missing-agy-binary-w28");
    assert!(spawn_acp_child_process(&missing_bin, &[], &tmp.path, false)
        .await
        .expect_err("missing bin")
        .contains("Failed to start official `agy acp`"));
    assert!(spawn_acp_child_process(&missing_bin, &[], &tmp.path, true)
        .await
        .expect_err("missing bin http_mcp")
        .contains("Failed to start official `agy acp`"));

    let state = AntigravityAcpState::default();
    assert!(find_container_for_session_or_slot(&state, "s1", None)
        .await
        .is_err());
    assert!(
        find_container_for_session_or_slot(&state, "s1", Some("writer"))
            .await
            .is_err()
    );
    assert!(
        find_container_for_session_or_slot(&state, "s1", Some("bogus"))
            .await
            .is_err()
    );

    let cwd = tmp.path.to_string_lossy().to_string();
    let _w = install_conn(
        &state,
        AcpRoleSlot::Writer,
        Some(("sess-w", &cwd, None)),
        true,
        Some(true),
        Some(true),
    )
    .await;
    let _r = install_conn(
        &state,
        AcpRoleSlot::Reviewer,
        Some(("sess-r", &cwd, None)),
        true,
        Some(true),
        Some(true),
    )
    .await;
    state.set_active_slot(AcpRoleSlot::Writer);

    let (slot_w, _) = find_container_for_session_or_slot(&state, "sess-w", None)
        .await
        .expect("find writer");
    assert_eq!(slot_w, AcpRoleSlot::Writer);

    let (slot_r, _) = find_container_for_session_or_slot(&state, "sess-r", None)
        .await
        .expect("find reviewer via fallback order");
    assert_eq!(slot_r, AcpRoleSlot::Reviewer);

    let (slot_explicit, _) = find_container_for_session_or_slot(&state, "sess-r", Some("reviewer"))
        .await
        .expect("explicit reviewer");
    assert_eq!(slot_explicit, AcpRoleSlot::Reviewer);

    assert!(
        find_container_for_session_or_slot(&state, "sess-w", Some("reviewer"))
            .await
            .is_err()
    );
    let missing_err = find_container_for_session_or_slot(&state, "sess-nope", None)
        .await
        .err()
        .expect("unknown session");
    assert!(
        missing_err.contains("not an active slot session"),
        "{missing_err}"
    );
}

#[tokio::test]
async fn new_session_on_container_reset_drain_mcp_plan_and_error_paths() {
    let tmp = TempDirGuard::new("new-sess");
    let cwd = tmp.path.to_string_lossy().to_string();
    let events = Arc::new(std::sync::Mutex::new(Vec::new()));
    let event_target = AcpEventTarget::TestSink(Arc::clone(&events));
    let state = AntigravityAcpState::default();

    // Disconnected prepare_slot_session_reset fails closed.
    assert!(prepare_slot_session_reset(
        state.slot_container(AcpRoleSlot::Writer),
        AcpRoleSlot::Writer,
        &event_target,
        false,
        "reset",
    )
    .await
    .is_err());

    // Resolve MCP plan disabled vs enabled for Writer and read-only Reviewer.
    let binding = make_binding(1, "fp-1", SessionScope::Full);
    let mcp = ScriptedMcpSource::fixed(
        Some(binding.clone()),
        Some((7450, "tok-secret".to_string(), binding.clone())),
    );
    let (p_off, s_off, ro_off) = resolve_session_mcp_plan(
        &mcp,
        AcpRoleSlot::Writer,
        Some(false),
        true,
        Some(true),
        ToolProfile::WriterSub,
    )
    .await;
    assert!(!p_off.attached_local_mcp);
    assert!(s_off.is_none());
    assert!(!ro_off);

    let (p_rev, s_rev, ro_rev) = resolve_session_mcp_plan(
        &mcp,
        AcpRoleSlot::Reviewer,
        Some(true),
        true,
        Some(true),
        ToolProfile::Reviewer,
    )
    .await;
    assert!(p_rev.attached_local_mcp);
    assert_eq!(s_rev.as_deref(), Some("project"));
    assert!(ro_rev);

    // Happy path: drains orphaned permission from old session + unmapped late permission.
    let (stdin_r, pending_rpc, pending_perms, _epoch) = install_conn(
        &state,
        AcpRoleSlot::Writer,
        Some(("sess-old", &cwd, None)),
        true,
        Some(true),
        Some(true),
    )
    .await;
    {
        let mut pm = pending_perms.lock().await;
        pm.insert("p-old".into(), make_perm("p-old", "sess-old", None));
        pm.insert(
            "p-stale".into(),
            make_perm("p-stale", "sess-orphan", Some("writer")),
        );
    }

    // In-flight prompt blocks reset.
    {
        let g = state.slot_container(AcpRoleSlot::Writer).conn.lock().await;
        g.as_ref().expect("conn").slots[&AcpRoleSlot::Writer]
            .in_flight_prompt
            .store(true, Ordering::Release);
    }
    assert!(prepare_slot_session_reset(
        state.slot_container(AcpRoleSlot::Writer),
        AcpRoleSlot::Writer,
        &event_target,
        false,
        "reset ACP slot",
    )
    .await
    .err()
    .expect("in-flight blocks reset")
    .contains("in flight"));
    {
        let g = state.slot_container(AcpRoleSlot::Writer).conn.lock().await;
        g.as_ref().expect("conn").slots[&AcpRoleSlot::Writer]
            .in_flight_prompt
            .store(false, Ordering::Release);
    }

    let responder = spawn_rpc_responder(
        stdin_r,
        pending_rpc,
        vec![
            Ok(json!({
                "sessionId": "sess-fresh",
                "configOptions": [{"id": "mode", "value": "fast"}]
            })),
            Ok(json!({ "sessionId": "   " })),
            Err(AcpRpcError {
                code: -32001,
                message: "failed auth Bearer secret-token-xyz".to_string(),
            }),
        ],
    );

    let res = new_session_on_container(
        &state,
        state.slot_container(AcpRoleSlot::Writer),
        &mcp,
        &event_target,
        cwd.clone(),
        Some(true),
        ToolProfile::WriterSub,
        false,
        Some("parent repo warning".to_string()),
    )
    .await
    .expect("new_session ok");
    assert_eq!(res.session_id, "sess-fresh");
    assert_eq!(res.config_options.len(), 1);
    assert!(res.attached_local_mcp);
    assert_eq!(
        res.parent_code_repo_warning.as_deref(),
        Some("parent repo warning")
    );
    assert!(events.lock().expect("ev").len() >= 2);

    // Missing/blank sessionId returns Err.
    let miss = new_session_on_container(
        &state,
        state.slot_container(AcpRoleSlot::Writer),
        &mcp,
        &event_target,
        cwd.clone(),
        Some(false),
        ToolProfile::WriterSub,
        false,
        None,
    )
    .await
    .expect_err("blank sessionId rejected");
    assert!(miss.contains("missing sessionId"), "{miss}");

    // RPC error is redacted.
    let rpc_err = new_session_on_container(
        &state,
        state.slot_container(AcpRoleSlot::Writer),
        &mcp,
        &event_target,
        cwd.clone(),
        Some(false),
        ToolProfile::WriterSub,
        false,
        None,
    )
    .await
    .expect_err("rpc err");
    assert!(!rpc_err.contains("secret-token-xyz"), "{rpc_err}");
    let _ = responder.await;

    // Superseded epoch in commit_slot_session_and_drain returns superseded_error.
    let c = state.slot_container(AcpRoleSlot::Writer);
    let (stdin_ref, perms_ref) = {
        let g = c.conn.lock().await;
        let active = g.as_ref().expect("active");
        (
            Arc::clone(&active.stdin),
            Arc::clone(&active.pending_permissions),
        )
    };
    let sup_err = commit_slot_session_and_drain(
        &state,
        c,
        &event_target,
        999_999,
        &stdin_ref,
        &perms_ref,
        AcpRoleSlot::Writer,
        "s-x".into(),
        cwd,
        vec![],
        p_off,
        None,
        false,
        false,
        None,
        Vec::new(),
        Vec::new(),
        None,
        Vec::new(),
        json!({}),
        "superseded!",
    )
    .await
    .expect_err("superseded");
    assert_eq!(sup_err, "superseded!");
}

#[tokio::test]
async fn load_session_and_prompt_preflight_refresh_branches() {
    let tmp = TempDirGuard::new("prompt");
    let cwd = tmp.path.to_string_lossy().to_string();
    let events = Arc::new(std::sync::Mutex::new(Vec::new()));
    let event_target = AcpEventTarget::TestSink(Arc::clone(&events));
    let state = AntigravityAcpState::default();
    let empty_mcp = ScriptedMcpSource::fixed(None, None);

    // load_session_on_container input validation.
    assert!(load_session_on_container(
        &state,
        state.slot_container(AcpRoleSlot::Writer),
        &empty_mcp,
        &event_target,
        "   ".into(),
        cwd.clone(),
        None,
        None,
        false,
    )
    .await
    .expect_err("empty sid")
    .contains("cannot be empty"));

    assert!(load_session_on_container(
        &state,
        state.slot_container(AcpRoleSlot::Writer),
        &empty_mcp,
        &event_target,
        "s-1".into(),
        tmp.path.join("no-dir").to_string_lossy().to_string(),
        None,
        None,
        false,
    )
    .await
    .expect_err("bad cwd")
    .contains("Invalid session workspace directory"));

    // Disconnected acquire_prompt_context fails closed.
    assert!(acquire_prompt_context(
        state.slot_container(AcpRoleSlot::Writer),
        AcpRoleSlot::Writer,
        "s-1",
        None,
    )
    .await
    .is_err());

    // perform_session_load_rpc falls back to requested sid when response omits sessionId.
    let b1 = make_binding(1, "fp-old", SessionScope::Project);
    let b2 = make_binding(2, "fp-new", SessionScope::Project);
    let b3 = make_binding(3, "fp-changed-again", SessionScope::Project);
    let (stdin_r, pending_rpc, _, _ep) = install_conn(
        &state,
        AcpRoleSlot::Writer,
        Some(("sess-p", &cwd, Some(b1.clone()))),
        true,
        Some(true),
        Some(true),
    )
    .await;

    let responder = spawn_rpc_responder(
        stdin_r,
        pending_rpc,
        vec![
            // 1) load_session_on_container omitting sessionId
            Ok(json!({ "configOptions": [{"k": 1}] })),
            // 2) refresh_stale_mcp_binding_if_needed RPC error
            Err(AcpRpcError {
                code: -1,
                message: "load fail".into(),
            }),
            // 3) refresh succeeds -> still stale after recheck
            Ok(json!({ "sessionId": "sess-p", "configOptions": [{"k": 2}] })),
            // 4) refresh succeeds + recheck fresh -> followed by 5) session/prompt ok
            Ok(json!({ "sessionId": "sess-p", "configOptions": [{"k": 3}] })),
            Ok(json!({ "stopReason": "end_turn" })),
        ],
    );

    let loaded = load_session_on_container(
        &state,
        state.slot_container(AcpRoleSlot::Writer),
        &ScriptedMcpSource::fixed(Some(b1.clone()), Some((7450, "t1".into(), b1.clone()))),
        &event_target,
        "sess-p".into(),
        cwd.clone(),
        Some(true),
        None,
        false,
    )
    .await
    .expect("load session ok");
    assert_eq!(loaded.session_id, "sess-p");
    assert_eq!(loaded.config_options.len(), 1);

    // Resetting slot blocks acquire_prompt_context.
    let resetting_set = {
        let g = state.slot_container(AcpRoleSlot::Writer).conn.lock().await;
        Arc::clone(&g.as_ref().expect("conn").resetting_slots)
    };
    let _reset_guard =
        SlotResetGuard::try_acquire(resetting_set, AcpRoleSlot::Writer).expect("lock");
    assert!(acquire_prompt_context(
        state.slot_container(AcpRoleSlot::Writer),
        AcpRoleSlot::Writer,
        "sess-p",
        None,
    )
    .await
    .err()
    .expect("resetting blocks prompt")
    .contains("resetting"));
    drop(_reset_guard);

    // Stale binding where running_connection_info_with_binding returns None fails closed.
    let mcp_no_info = ScriptedMcpSource::fixed(Some(b2.clone()), None);
    let no_info_err = prompt_on_container(
        &state,
        state.slot_container(AcpRoleSlot::Writer),
        &mcp_no_info,
        &event_target,
        "sess-p".into(),
        "hi".into(),
        None,
        None,
    )
    .await
    .expect_err("missing attachment info");
    assert!(
        no_info_err.contains("Failed to build refreshed"),
        "{no_info_err}"
    );

    // Clear cooldown, test refresh RPC error.
    state.pool.refresh_cooldown.clear(AcpRoleSlot::Writer);
    let mcp_b2 = ScriptedMcpSource::fixed(Some(b2.clone()), Some((7450, "t2".into(), b2.clone())));
    let load_fail_err = prompt_on_container(
        &state,
        state.slot_container(AcpRoleSlot::Writer),
        &mcp_b2,
        &event_target,
        "sess-p".into(),
        "hi".into(),
        None,
        None,
    )
    .await
    .expect_err("refresh rpc fail");
    assert!(load_fail_err.contains("refresh failed"), "{load_fail_err}");

    // Cooldown active rejects immediate retry.
    let cd_err = prompt_on_container(
        &state,
        state.slot_container(AcpRoleSlot::Writer),
        &mcp_b2,
        &event_target,
        "sess-p".into(),
        "hi".into(),
        None,
        None,
    )
    .await
    .expect_err("cooldown");
    assert!(cd_err.contains("cooldown"), "{cd_err}");

    // Clear cooldown, refresh succeeds but recheck sees b3 (still stale).
    state.pool.refresh_cooldown.clear(AcpRoleSlot::Writer);
    let mcp_still_stale = ScriptedMcpSource::sequence(
        vec![Some(b2.clone()), Some(b3.clone())],
        Some((7450, "t2".into(), b2.clone())),
    );
    let still_err = prompt_on_container(
        &state,
        state.slot_container(AcpRoleSlot::Writer),
        &mcp_still_stale,
        &event_target,
        "sess-p".into(),
        "hi".into(),
        None,
        None,
    )
    .await
    .expect_err("still stale");
    assert!(still_err.contains("remained stale"), "{still_err}");

    // Clear cooldown, refresh to b3 succeeds and recheck matches b3 -> prompt executes!
    state.pool.refresh_cooldown.clear(AcpRoleSlot::Writer);
    let mcp_b3 = ScriptedMcpSource::fixed(Some(b3.clone()), Some((7450, "t3".into(), b3.clone())));
    let prompt_res = prompt_on_container(
        &state,
        state.slot_container(AcpRoleSlot::Writer),
        &mcp_b3,
        &event_target,
        "sess-p".into(),
        "write next paragraph".into(),
        Some("Outline".into()),
        Some("hero arrives".into()),
    )
    .await
    .expect("prompt after refresh ok");
    assert_eq!(prompt_res.stop_reason.as_deref(), Some("end_turn"));

    // Non-stale branch returns Ok directly without calling refresh.
    {
        let ctx = acquire_prompt_context(
            state.slot_container(AcpRoleSlot::Writer),
            AcpRoleSlot::Writer,
            "sess-p",
            None,
        )
        .await
        .expect("ctx");
        refresh_stale_mcp_binding_if_needed(
            &state,
            state.slot_container(AcpRoleSlot::Writer),
            &mcp_b3,
            &event_target,
            "sess-p",
            &ctx,
        )
        .await
        .expect("fresh binding no-op");
    }

    // Server stopped branch emits local_mcp_stale.
    let stopped_err = prompt_on_container(
        &state,
        state.slot_container(AcpRoleSlot::Writer),
        &empty_mcp,
        &event_target,
        "sess-p".into(),
        "hi".into(),
        None,
        None,
    )
    .await
    .expect_err("stopped");
    assert!(stopped_err.contains("stopped"), "{stopped_err}");

    // Unsupported loadSession when stale fails closed.
    {
        let mut g = state.slot_container(AcpRoleSlot::Writer).conn.lock().await;
        g.as_mut().expect("conn").supports_load_session = Some(false);
    }
    let no_load_err = prompt_on_container(
        &state,
        state.slot_container(AcpRoleSlot::Writer),
        &mcp_b2,
        &event_target,
        "sess-p".into(),
        "hi".into(),
        None,
        None,
    )
    .await
    .expect_err("no loadSession");
    assert!(no_load_err.contains("loadSession"), "{no_load_err}");

    let _ = responder.await;
}

#[test]
fn def_w2_032_resolve_slot_spawn_cwd_rejects_broken_configured_cwd() {
    let valid_dir =
        std::env::temp_dir().join(format!("niko-def-w2-032-slot-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&valid_dir).unwrap();
    let valid_str = valid_dir.to_string_lossy().to_string();
    let missing_str = valid_dir.join("deleted-dir").to_string_lossy().to_string();

    // Explicit configured connect_cwd that no longer exists must fail closed instead of
    // silently falling back to fallback_cwd or the global CLI workspace.
    let err = resolve_slot_spawn_cwd(Some(&missing_str), &valid_str)
        .expect_err("broken connect_cwd must not fall back");
    assert!(err.contains("Failed to inspect"), "{err}");

    // Explicit non-empty fallback_cwd that is missing must also fail closed when connect_cwd is None.
    let fb_err = resolve_slot_spawn_cwd(None, &missing_str)
        .expect_err("broken fallback_cwd must not fall back");
    assert!(fb_err.contains("Failed to inspect"), "{fb_err}");

    // Valid configured or fallback directories succeed.
    assert_eq!(
        resolve_slot_spawn_cwd(Some(&valid_str), &missing_str).expect("valid connect_cwd"),
        valid_dir
    );
    assert_eq!(
        resolve_slot_spawn_cwd(None, &valid_str).expect("valid fallback_cwd"),
        valid_dir
    );

    let _ = std::fs::remove_dir_all(&valid_dir);
}

#[test]
fn def_w2_064_parse_init_auth_methods_rejects_malformed_payload() {
    assert!(parse_init_auth_methods(&json!({}))
        .expect("absent ok")
        .is_empty());
    assert!(parse_init_auth_methods(&json!({ "authMethods": null }))
        .expect("null ok")
        .is_empty());

    let valid = parse_init_auth_methods(&json!({
        "authMethods": [{ "id": "oauth", "name": "Google OAuth", "description": "Sign in" }]
    }))
    .expect("valid authMethods");
    assert_eq!(valid.len(), 1);
    assert_eq!(valid[0].id, "oauth");

    let wrong_type = parse_init_auth_methods(&json!({ "authMethods": "oauth" }))
        .expect_err("string authMethods must fail");
    assert!(wrong_type.contains("authMethods"), "{wrong_type}");

    let missing_field = parse_init_auth_methods(&json!({ "authMethods": [{ "id": "oauth" }] }))
        .expect_err("incomplete authMethod object must fail");
    assert!(missing_field.contains("authMethods"), "{missing_field}");
}

#[tokio::test]
async fn per_profile_slot_attachment_and_reviewer_refresh_isolate_tokens_with_shared_binding() {
    let tokens_v1 = ProfileTokens {
        writer_sub: "tok-writer-v1-aaaa".to_string(),
        reviewer: "tok-reviewer-v1-bbbb".to_string(),
        architect: "tok-architect-v1-cccc".to_string(),
        full_legacy: "tok-full-legacy-v1-dddd".to_string(),
    };
    let mcp_v1 =
        ScriptedMcpSource::with_profile_tokens(7460, tokens_v1.clone(), SessionScope::Project, 1);
    let shared_binding_v1 = mcp_v1
        .running_binding_fingerprint()
        .await
        .expect("v1 binding");
    assert_eq!(
        shared_binding_v1.token_fingerprint,
        tokens_v1.combined_fingerprint()
    );

    let slot_expectations = [
        (AcpRoleSlot::Writer, ToolProfile::WriterSub),
        (AcpRoleSlot::Reviewer, ToolProfile::Reviewer),
        (AcpRoleSlot::Architect, ToolProfile::Architect),
    ];
    for (slot, expected_profile) in slot_expectations {
        let resolved_profile = resolve_slot_mcp_profile(slot, None).expect("default slot profile");
        assert_eq!(resolved_profile, expected_profile);
        let (plan, _, _) = resolve_session_mcp_plan(
            &mcp_v1,
            slot,
            Some(true),
            true,
            Some(true),
            resolved_profile,
        )
        .await;
        assert!(plan.attached_local_mcp);
        assert_eq!(
            plan.local_mcp_profile.as_deref(),
            Some(expected_profile.as_str())
        );
        assert_eq!(plan.attached_mcp_binding, Some(shared_binding_v1.clone()));
        assert_eq!(
            compute_local_mcp_staleness(
                plan.attached_mcp_binding.as_ref(),
                Some(&shared_binding_v1)
            ),
            (false, None),
            "shared 4-token binding must never trigger false-positive token_rotated"
        );

        let auth_header = plan.mcp_servers[0]["headers"][0]["value"]
            .as_str()
            .expect("Authorization header");
        assert_eq!(
            auth_header,
            format!("Bearer {}", tokens_v1.token_for(expected_profile))
        );
        for (other_profile, other_tok) in tokens_v1.entries() {
            if other_profile != expected_profile {
                assert!(
                    !auth_header.contains(other_tok),
                    "slot `{}` must not receive `{}` token",
                    slot.as_str(),
                    other_profile.as_str()
                );
            }
        }
    }
    assert_eq!(
        mcp_v1.requested_profiles(),
        vec![
            ToolProfile::WriterSub,
            ToolProfile::Reviewer,
            ToolProfile::Architect,
        ]
    );

    // Rotate tokens and confirm Reviewer stale refresh requests ONLY ToolProfile::Reviewer.
    let tokens_v2 = ProfileTokens {
        writer_sub: "tok-writer-v2-eeee".to_string(),
        reviewer: "tok-reviewer-v2-ffff".to_string(),
        architect: "tok-architect-v2-gggg".to_string(),
        full_legacy: "tok-full-legacy-v2-hhhh".to_string(),
    };
    let mcp_v2 =
        ScriptedMcpSource::with_profile_tokens(7460, tokens_v2.clone(), SessionScope::Project, 2);
    let shared_binding_v2 = mcp_v2
        .running_binding_fingerprint()
        .await
        .expect("v2 binding");
    assert_ne!(
        shared_binding_v2.token_fingerprint,
        shared_binding_v1.token_fingerprint
    );

    let tmp = TempDirGuard::new("reviewer-refresh");
    let cwd = tmp.path.to_string_lossy().to_string();
    let events = Arc::new(std::sync::Mutex::new(Vec::new()));
    let event_target = AcpEventTarget::TestSink(Arc::clone(&events));
    let state = AntigravityAcpState::default();
    let (stdin_r, pending_rpc, _, _ep) = install_conn(
        &state,
        AcpRoleSlot::Reviewer,
        Some(("sess-rev", &cwd, Some(shared_binding_v1))),
        true,
        Some(true),
        Some(true),
    )
    .await;
    let responder = spawn_rpc_responder(
        stdin_r,
        pending_rpc,
        vec![
            Ok(json!({ "sessionId": "sess-rev" })),
            Ok(json!({ "stopReason": "end_turn" })),
        ],
    );

    let prompt_res = prompt_on_container(
        &state,
        state.slot_container(AcpRoleSlot::Reviewer),
        &mcp_v2,
        &event_target,
        "sess-rev".to_string(),
        "audit chapter 1".to_string(),
        None,
        None,
    )
    .await
    .expect("reviewer prompt after rotated refresh");
    assert_eq!(prompt_res.stop_reason.as_deref(), Some("end_turn"));
    assert_eq!(mcp_v2.requested_profiles(), vec![ToolProfile::Reviewer]);

    let captured = responder.await.expect("responder join");
    let load_req = captured
        .iter()
        .find(|req| req["method"] == "session/load")
        .expect("session/load captured");
    let load_auth = load_req["params"]["mcpServers"][0]["headers"][0]["value"]
        .as_str()
        .expect("session/load Authorization");
    assert_eq!(load_auth, format!("Bearer {}", tokens_v2.reviewer));
    assert!(!load_auth.contains(&tokens_v2.writer_sub));
    assert!(!load_auth.contains(&tokens_v2.architect));
    assert!(!load_auth.contains(&tokens_v2.full_legacy));
}

#[tokio::test]
async fn writer_opted_in_full_legacy_persists_across_stale_mcp_refresh_and_unopted_fails_closed() {
    let tokens_v1 = ProfileTokens {
        writer_sub: "tok-writer-opt-v1".to_string(),
        reviewer: "tok-reviewer-opt-v1".to_string(),
        architect: "tok-architect-opt-v1".to_string(),
        full_legacy: "tok-full-legacy-opt-v1".to_string(),
    };
    let tokens_v2 = ProfileTokens {
        writer_sub: "tok-writer-opt-v2".to_string(),
        reviewer: "tok-reviewer-opt-v2".to_string(),
        architect: "tok-architect-opt-v2".to_string(),
        full_legacy: "tok-full-legacy-opt-v2".to_string(),
    };
    let mcp_v1 =
        ScriptedMcpSource::with_profile_tokens(7461, tokens_v1.clone(), SessionScope::Project, 1);
    let mcp_v2 =
        ScriptedMcpSource::with_profile_tokens(7461, tokens_v2.clone(), SessionScope::Project, 2);

    let tmp = TempDirGuard::new("writer-optin-refresh");
    let cwd = tmp.path.to_string_lossy().to_string();
    let events = Arc::new(std::sync::Mutex::new(Vec::new()));
    let event_target = AcpEventTarget::TestSink(Arc::clone(&events));
    let state = AntigravityAcpState::default();

    // Un-opted-in load_session_on_container for full-legacy fails closed before RPC.
    let denied = load_session_on_container(
        &state,
        state.slot_container(AcpRoleSlot::Writer),
        &mcp_v1,
        &event_target,
        "sess-writer-denied".to_string(),
        cwd.clone(),
        Some(true),
        Some("full-legacy".to_string()),
        false,
    )
    .await
    .expect_err("unopted full-legacy must fail closed");
    assert!(denied.contains("allow_full_legacy"), "{denied}");

    // Opted-in new_session_on_container persists allow_full_legacy = true on AcpSlotSession.
    let (stdin_r, pending_rpc, _, _ep) = install_conn(
        &state,
        AcpRoleSlot::Writer,
        None,
        true,
        Some(true),
        Some(true),
    )
    .await;
    let responder = spawn_rpc_responder(
        stdin_r,
        pending_rpc,
        vec![
            Ok(json!({ "sessionId": "sess-writer-legacy" })),
            Ok(json!({ "sessionId": "sess-writer-legacy" })),
            Ok(json!({ "stopReason": "end_turn" })),
        ],
    );

    let created = new_session_on_container(
        &state,
        state.slot_container(AcpRoleSlot::Writer),
        &mcp_v1,
        &event_target,
        cwd.clone(),
        Some(true),
        ToolProfile::FullLegacy,
        true,
        None,
    )
    .await
    .expect("opted-in writer full-legacy session must succeed");
    assert_eq!(created.local_mcp_profile.as_deref(), Some("full-legacy"));

    // Rotate MCP token and send prompt -> stale refresh must preserve FullLegacy via persisted opt-in.
    let prompt_res = prompt_on_container(
        &state,
        state.slot_container(AcpRoleSlot::Writer),
        &mcp_v2,
        &event_target,
        "sess-writer-legacy".to_string(),
        "continue draft".to_string(),
        None,
        None,
    )
    .await
    .expect("opted-in writer prompt after rotated refresh");
    assert_eq!(prompt_res.stop_reason.as_deref(), Some("end_turn"));
    assert_eq!(mcp_v2.requested_profiles(), vec![ToolProfile::FullLegacy]);

    let captured = responder.await.expect("responder join");
    let load_req = captured
        .iter()
        .find(|req| req["method"] == "session/load")
        .expect("session/load captured during stale refresh");
    let load_auth = load_req["params"]["mcpServers"][0]["headers"][0]["value"]
        .as_str()
        .expect("session/load Authorization");
    assert_eq!(load_auth, format!("Bearer {}", tokens_v2.full_legacy));
    assert!(!load_auth.contains(&tokens_v2.writer_sub));
}

fn write_fake_acp_script(dir: &Path, name: &str, body_windows: &str, body_unix: &str) -> PathBuf {
    #[cfg(windows)]
    {
        let _ = body_unix;
        let path = dir.join(format!("{name}.cmd"));
        std::fs::write(&path, body_windows).expect("write fake acp cmd");
        path
    }
    #[cfg(not(windows))]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = body_windows;
        let path = dir.join(name);
        std::fs::write(&path, body_unix).expect("write fake acp sh");
        let mut perms = std::fs::metadata(&path).expect("stat script").permissions();
        perms.set_mode(0o755);
        std::fs::set_permissions(&path, perms).expect("chmod 0755 script");
        path
    }
}

#[tokio::test]
async fn wave2b_spawn_and_init_with_fake_acp_binary_and_session_error_paths() {
    let tmp = TempDirGuard::new("fake-acp");
    let events = Arc::new(std::sync::Mutex::new(Vec::new()));
    let event_target = AcpEventTarget::TestSink(Arc::clone(&events));
    let state = AntigravityAcpState::default();

    // 1) Happy path with 32 stderr lines (fills ring + triggers pop_front + Bearer redaction).
    let fake_ok = write_fake_acp_script(
        &tmp.path,
        "fake-agy-ok",
        "@echo off\r\nfor /L %%i in (1,1,32) do echo stderr-line-%%i Bearer ya29.secret_stderr_tok 1>&2\r\nset \"line=\"\r\nset /p line=\r\necho {\"jsonrpc\":\"2.0\",\"id\":1,\"result\":{\"protocolVersion\":1,\"agentInfo\":{\"name\":\"fake-agy\",\"version\":\"1.0\"},\"agentCapabilities\":{\"loadSession\":true,\"mcpCapabilities\":{\"http\":true}}}}\r\n:loop\r\nset \"line=\"\r\nset /p line=\r\nif not defined line exit /b 0\r\ngoto loop\r\n",
        "#!/bin/sh\ni=1\nwhile [ \"$i\" -le 32 ]; do\n  echo \"stderr-line-$i Bearer ya29.secret_stderr_tok\" >&2\n  i=$((i + 1))\ndone\nread -r line || exit 0\nprintf '%s\\n' '{\"jsonrpc\":\"2.0\",\"id\":1,\"result\":{\"protocolVersion\":1,\"agentInfo\":{\"name\":\"fake-agy\",\"version\":\"1.0\"},\"agentCapabilities\":{\"loadSession\":true,\"mcpCapabilities\":{\"http\":true}}}}'\nwhile read -r line; do :; done\n",
    );

    let (cwd_out, _warn) = spawn_and_initialize_slot_connection_with_bin(
        &event_target,
        &state,
        AcpRoleSlot::Writer,
        &tmp.path,
        true,
        &fake_ok,
    )
    .await
    .expect("spawn and init with fake agy ok");
    assert_eq!(cwd_out, tmp.path.to_string_lossy());

    // Wait briefly for stderr reader task to observe all 32 lines and redact secrets.
    for _ in 0..40 {
        let len = events.lock().expect("ev").len();
        if len >= 32 {
            break;
        }
        tokio::time::sleep(Duration::from_millis(15)).await;
    }
    {
        let evs = events.lock().expect("ev");
        assert!(evs.iter().any(|e| e["kind"] == "stderr"));
        for e in evs.iter().filter(|e| e["kind"] == "stderr") {
            let msg = e["message"].as_str().unwrap_or("");
            assert!(!msg.contains("ya29.secret_stderr_tok"), "unredacted: {msg}");
        }
    }
    {
        let g = state.slot_container(AcpRoleSlot::Writer).conn.lock().await;
        let conn = g.as_ref().expect("writer connected");
        assert_eq!(conn.agent_name.as_deref(), Some("fake-agy"));
        assert_eq!(conn.supports_load_session, Some(true));
        assert_eq!(conn.supports_http_mcp, Some(true));
        assert!(conn.stderr_ring.lock().await.len() <= STDERR_RING_CAPACITY);
    }

    // 2) ensure_slot_connected_for_session early-returns Ok when target slot is already connected.
    ensure_slot_connected_for_session(
        &event_target,
        &state,
        AcpRoleSlot::Writer,
        &tmp.path.to_string_lossy(),
    )
    .await
    .expect("already connected slot returns Ok");

    // 3) Malformed authMethods returns explicit protocol error and clears child.
    let fake_bad_auth = write_fake_acp_script(
        &tmp.path,
        "fake-agy-bad-auth",
        "@echo off\r\necho bad-auth-stderr 1>&2\r\nset \"line=\"\r\nset /p line=\r\necho {\"jsonrpc\":\"2.0\",\"id\":1,\"result\":{\"protocolVersion\":1,\"authMethods\":\"invalid\"}}\r\n",
        "#!/bin/sh\necho bad-auth-stderr >&2\nread -r line || exit 0\nprintf '%s\\n' '{\"jsonrpc\":\"2.0\",\"id\":1,\"result\":{\"protocolVersion\":1,\"authMethods\":\"invalid\"}}'\n",
    );
    let bad_auth_err = spawn_and_initialize_slot_connection_with_bin(
        &event_target,
        &state,
        AcpRoleSlot::Reviewer,
        &tmp.path,
        false,
        &fake_bad_auth,
    )
    .await
    .expect_err("malformed authMethods must error");
    assert!(
        bad_auth_err.contains("malformed `authMethods`"),
        "{bad_auth_err}"
    );

    // 4) initialize RPC error appends redacted stderr tail and kills child.
    let fake_init_err = write_fake_acp_script(
        &tmp.path,
        "fake-agy-init-err",
        "@echo off\r\necho init-boom Bearer ya29.secret_init_err 1>&2\r\nset \"line=\"\r\nset /p line=\r\necho {\"jsonrpc\":\"2.0\",\"id\":1,\"error\":{\"code\":-32000,\"message\":\"boom\"}}\r\n",
        "#!/bin/sh\necho 'init-boom Bearer ya29.secret_init_err' >&2\nread -r line || exit 0\nprintf '%s\\n' '{\"jsonrpc\":\"2.0\",\"id\":1,\"error\":{\"code\":-32000,\"message\":\"boom\"}}'\n",
    );
    let init_err = spawn_and_initialize_slot_connection_with_bin(
        &event_target,
        &state,
        AcpRoleSlot::Architect,
        &tmp.path,
        false,
        &fake_init_err,
    )
    .await
    .expect_err("init RPC error must fail");
    assert!(!init_err.contains("ya29.secret_init_err"), "{init_err}");
    assert!(init_err.contains("boom"), "{init_err}");

    // 5) ensure_slot_connected_for_session fails when nothing is connected.
    let empty_state = AntigravityAcpState::default();
    let disc_err = ensure_slot_connected_for_session(
        &event_target,
        &empty_state,
        AcpRoleSlot::Reviewer,
        &tmp.path.to_string_lossy(),
    )
    .await
    .expect_err("disconnected state must fail");
    assert!(disc_err.contains("not connected"), "{disc_err}");

    // 6) load_session_on_container_with_extra_mcp rejects non-directory cwd & bad extra MCP.
    let reg_file = tmp.path.join("not-a-dir.txt");
    std::fs::write(&reg_file, b"x").expect("write reg file");
    let mcp = ScriptedMcpSource::fixed(None, None);
    let non_dir_err = load_session_on_container_with_extra_mcp(
        &state,
        state.slot_container(AcpRoleSlot::Writer),
        &mcp,
        &event_target,
        "s-nd".to_string(),
        reg_file.to_string_lossy().to_string(),
        Some(false),
        None,
        false,
        None,
    )
    .await
    .expect_err("non-directory cwd must fail");
    assert!(
        non_dir_err.contains("Invalid session workspace directory"),
        "{non_dir_err}"
    );

    let bad_extra = vec![AcpExtraMcpServerSpec {
        name: "bad server".to_string(),
        server_id: None,
        transport: "http".to_string(),
        url: Some("http://127.0.0.1:1/mcp".to_string()),
        command: None,
        args: None,
        env: None,
        read_only: true,
    }];
    let bad_extra_err = load_session_on_container_with_extra_mcp(
        &state,
        state.slot_container(AcpRoleSlot::Writer),
        &mcp,
        &event_target,
        "s-be".to_string(),
        tmp.path.to_string_lossy().to_string(),
        Some(false),
        None,
        false,
        Some(bad_extra),
    )
    .await
    .expect_err("invalid extra MCP must fail");
    assert!(!bad_extra_err.is_empty());

    // 7) prepare_slot_session_reset fails when SlotResetGuard is already held.
    let resetting_set = {
        let g = state.slot_container(AcpRoleSlot::Writer).conn.lock().await;
        Arc::clone(&g.as_ref().expect("writer conn").resetting_slots)
    };
    let _held = SlotResetGuard::try_acquire(resetting_set, AcpRoleSlot::Writer).expect("hold");
    assert!(prepare_slot_session_reset(
        state.slot_container(AcpRoleSlot::Writer),
        AcpRoleSlot::Writer,
        &event_target,
        false,
        "reset",
    )
    .await
    .is_err());
    drop(_held);

    state.stop_sync();
}

#[tokio::test]
async fn w3b_session_derives_logical_config_and_rejects_invalid_load_and_extra_mcp() {
    let sink = Arc::new(std::sync::Mutex::new(Vec::new()));
    let event_target = AcpEventTarget::TestSink(Arc::clone(&sink));
    let state = AntigravityAcpState::default();
    let mcp = ScriptedMcpSource::fixed(None, None);

    // 1) load_session_on_container_with_extra_mcp rejects empty sessionId and relative cwd.
    let empty_sid_err = load_session_on_container_with_extra_mcp(
        &state,
        state.slot_container(AcpRoleSlot::Writer),
        &mcp,
        &event_target,
        "   ".to_string(),
        "/tmp".to_string(),
        Some(false),
        None,
        false,
        None,
    )
    .await
    .expect_err("empty sessionId must fail");
    assert!(empty_sid_err.contains("cannot be empty"), "{empty_sid_err}");

    let rel_cwd_err = load_session_on_container_with_extra_mcp(
        &state,
        state.slot_container(AcpRoleSlot::Writer),
        &mcp,
        &event_target,
        "sid-rel".to_string(),
        "relative/path".to_string(),
        Some(false),
        None,
        false,
        None,
    )
    .await
    .expect_err("relative cwd must fail");
    assert!(
        rel_cwd_err.contains("Invalid session workspace directory"),
        "{rel_cwd_err}"
    );

    // 2) new_session_on_container_with_extra_mcp fails closed when disconnected.
    let tmp = std::env::temp_dir().join(format!("niko-acp-sess-w3b-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&tmp).unwrap();
    let new_disc_err = new_session_on_container_with_extra_mcp(
        &state,
        state.slot_container(AcpRoleSlot::Writer),
        &mcp,
        &event_target,
        tmp.to_string_lossy().to_string(),
        Some(false),
        crate::mcp_server::ToolProfile::WriterSub,
        false,
        None,
        None,
    )
    .await
    .expect_err("disconnected new_session must fail");
    assert!(new_disc_err.contains("not connected"), "{new_disc_err}");
    let _ = std::fs::remove_dir_all(&tmp);
    state.stop_sync();
}

#[tokio::test]
async fn w3b_session_derived_config_load_capability_and_extra_mcp_errors() {
    let sink = Arc::new(std::sync::Mutex::new(Vec::new()));
    let event_target = AcpEventTarget::TestSink(Arc::clone(&sink));
    let state = AntigravityAcpState::default();
    let mcp = ScriptedMcpSource::fixed(None, None);
    let tmp = std::env::temp_dir().join(format!("niko-acp-sess-w3b-d-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&tmp).unwrap();

    // Install a fake active connection on Writer (without supports_load_session and with missing connect_cwd)
    // so secondary slot derives LogicalConnectConfig and fails cleanly inside resolve_slot_spawn_cwd.
    let writer_container = state.slot_container(AcpRoleSlot::Writer);
    let writer_epoch = writer_container.bump_epoch();
    let missing_cwd = tmp
        .join("missing-derived-cwd")
        .to_string_lossy()
        .to_string();
    let active = ActiveAcpConnection {
        epoch: writer_epoch,
        child: None,
        stdin: Arc::new(Mutex::new(Box::new(Vec::<u8>::new()))),
        next_id: AtomicU64::new(2),
        pending_rpc: Arc::new(Mutex::new(HashMap::new())),
        pending_permissions: Arc::new(Mutex::new(HashMap::new())),
        binary_path: "fake-agy".to_string(),
        agent_name: None,
        agent_version: None,
        protocol_version: Some(1),
        auth_methods: Vec::new(),
        slots: HashMap::new(),
        active_slot: AcpRoleSlot::Writer,
        resetting_slots: Arc::new(std::sync::Mutex::new(HashSet::new())),
        connect_cwd: Some(missing_cwd),
        connect_parent_code_repo_warning: None,
        http_mcp_enabled: false,
        supports_http_mcp: Some(false),
        supports_load_session: Some(false),
        supports_close_session: None,
        supports_image_prompt: None,
        supports_list_sessions: None,
        supports_fork_session: None,
        supports_additional_directories: None,
        additional_dirs: Vec::new(),
        selected_agent: None,
        sandbox: false,
        stderr_ring: Arc::new(Mutex::new(VecDeque::new())),
    };
    *writer_container.conn.lock().await = Some(active);
    state.pool.set_logical_connect_config(None);

    let derived_err = ensure_slot_connected_for_session(
        &event_target,
        &state,
        AcpRoleSlot::Reviewer,
        &tmp.to_string_lossy(),
    )
    .await
    .expect_err("derived missing connect_cwd must fail closed without spawning");
    assert!(derived_err.contains("Failed to inspect"), "{derived_err}");

    // 4) prepare_slot_session_reset rejects load_session when capability is false.
    let no_load_err = prepare_slot_session_reset(
        writer_container,
        AcpRoleSlot::Writer,
        &event_target,
        true,
        "load",
    )
    .await
    .err()
    .expect("loadSession=false must fail");
    assert!(no_load_err.contains("loadSession"), "{no_load_err}");

    // 5) new_session_on_container_with_extra_mcp rejects invalid extra MCP server spec.
    let bad_extra = vec![AcpExtraMcpServerSpec {
        name: "bad name".to_string(),
        server_id: None,
        transport: "http".to_string(),
        url: Some("https://example.com/mcp".to_string()),
        command: None,
        args: None,
        env: None,
        read_only: true,
    }];
    let bad_extra_err = new_session_on_container_with_extra_mcp(
        &state,
        writer_container,
        &mcp,
        &event_target,
        tmp.to_string_lossy().to_string(),
        Some(false),
        crate::mcp_server::ToolProfile::WriterSub,
        false,
        None,
        Some(bad_extra),
    )
    .await
    .expect_err("invalid extra MCP must fail");
    assert!(bad_extra_err.contains("name"), "{bad_extra_err}");

    // 6) find_container_for_session_or_slot when requested_slot is disconnected returns Err.
    let disc_slot_err = find_container_for_session_or_slot(&state, "sid-x", Some("reviewer"))
        .await
        .err()
        .expect("disconnected requested slot must fail");
    assert!(disc_slot_err.contains("not connected"), "{disc_slot_err}");

    let _ = std::fs::remove_dir_all(&tmp);
    state.stop_sync();
}

#[tokio::test]
async fn w3c_session_stderr_epoch_mismatch_and_superseded_initialize() {
    let sink = Arc::new(std::sync::Mutex::new(Vec::new()));
    let event_target = AcpEventTarget::TestSink(Arc::clone(&sink));
    let state = AntigravityAcpState::default();
    let tmp = std::env::temp_dir().join(format!("niko-acp-sess-w3c-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&tmp).unwrap();

    // 1) Stale epoch causes spawn_slot_stderr_task to exit before pushing into ring.
    #[cfg(windows)]
    let mut err_child = Command::new("cmd")
        .args(["/C", "echo should-be-dropped 1>&2"])
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .expect("spawn stderr child win");
    #[cfg(not(windows))]
    let mut err_child = Command::new("sh")
        .args(["-c", "echo should-be-dropped >&2"])
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .expect("spawn stderr child unix");
    let stderr = err_child.stderr.take().expect("stderr");
    let ring: StderrRing = Arc::new(Mutex::new(VecDeque::new()));
    let epoch = Arc::new(AtomicU64::new(5));
    spawn_slot_stderr_task(
        event_target.clone(),
        stderr,
        Arc::clone(&ring),
        epoch,
        4,
        "writer".to_string(),
    );
    let _ = err_child.wait().await;
    tokio::time::sleep(Duration::from_millis(60)).await;
    assert!(ring.lock().await.is_empty(), "stale epoch must drop stderr");

    // 2) Pre-seeded initialize response with bumped epoch triggers superseded branch.
    let writer_c = state.slot_container(AcpRoleSlot::Writer);
    let my_epoch = writer_c.bump_epoch();
    let pending_rpc: PendingRpcMap = Arc::new(Mutex::new(HashMap::new()));
    let pending_rpc_resp = Arc::clone(&pending_rpc);
    let writer_c_bump = Arc::clone(writer_c);
    tokio::spawn(async move {
        for _ in 0..200 {
            if let Some(tx) = pending_rpc_resp.lock().await.remove("n:1") {
                writer_c_bump.bump_epoch();
                let _ = tx.send(Ok(json!({ "protocolVersion": 1 })));
                break;
            }
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    });
    #[cfg(windows)]
    let child = Command::new("cmd")
        .args(["/C", "ping -n 6 127.0.0.1 >nul"])
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .kill_on_drop(true)
        .spawn()
        .expect("spawn child win");
    #[cfg(not(windows))]
    let child = Command::new("sleep")
        .arg("10")
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .kill_on_drop(true)
        .spawn()
        .expect("spawn child unix");
    let sup_err = initialize_and_register_slot_connection(
        &state,
        writer_c,
        AcpRoleSlot::Writer,
        my_epoch,
        child,
        Arc::new(Mutex::new(Box::new(Vec::<u8>::new()))),
        pending_rpc,
        Arc::new(Mutex::new(HashMap::new())),
        Arc::new(Mutex::new(VecDeque::new())),
        "fake-agy".to_string(),
        tmp.to_string_lossy().into_owned(),
        None,
        false,
        AcpConnectLaunchOptions::default(),
    )
    .await
    .expect_err("bumped epoch must fail as superseded");
    assert!(sup_err.contains("superseded"), "{sup_err}");

    let _ = std::fs::remove_dir_all(&tmp);
    state.stop_sync();
}

#[cfg(unix)]
#[tokio::test]
async fn w3c_unix_parity_spawn_handshake_stderr_ring_and_bad_auth() {
    use std::os::unix::fs::PermissionsExt;

    let sink = Arc::new(std::sync::Mutex::new(Vec::new()));
    let event_target = AcpEventTarget::TestSink(Arc::clone(&sink));
    let state = AntigravityAcpState::default();
    let tmp = std::env::temp_dir().join(format!("niko-acp-sess-unix-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&tmp).unwrap();

    let script = tmp.join("bad-auth-agy.sh");
    std::fs::write(
        &script,
        "#!/bin/sh\n\
         echo 'unix-init-stderr' >&2\n\
         IFS= read -r _line\n\
         echo '{\"jsonrpc\":\"2.0\",\"id\":1,\"result\":{\"protocolVersion\":1,\"authMethods\":\"not-an-array\"}}'\n\
         exec sleep 5\n",
    )
    .expect("write sh");
    let mut perms = std::fs::metadata(&script).expect("stat").permissions();
    perms.set_mode(0o755);
    std::fs::set_permissions(&script, perms).expect("chmod 0o755");

    let err = tokio::time::timeout(
        Duration::from_secs(10),
        spawn_and_initialize_slot_connection_with_bin(
            &event_target,
            &state,
            AcpRoleSlot::Writer,
            &tmp,
            false,
            &script,
        ),
    )
    .await
    .expect("unix bad auth handshake timeout")
    .expect_err("malformed authMethods must fail");
    assert!(err.contains("authMethods"), "{err}");

    let _ = std::fs::remove_dir_all(&tmp);
    state.stop_sync();
}

#[tokio::test]
async fn w3c4_missing_binary_logical_cfg_and_whitespace_stderr() {
    let tmp = TempDirGuard::new("w3c4-sess");
    let sink = Arc::new(std::sync::Mutex::new(Vec::new()));
    let event_target = AcpEventTarget::TestSink(Arc::clone(&sink));
    let state = AntigravityAcpState::default();

    // Missing binary fails cleanly through spawn_and_initialize_slot_connection_with_bin.
    let missing = tmp.path.join("missing-agy-w3c4");
    let err = spawn_and_initialize_slot_connection_with_bin(
        &event_target,
        &state,
        AcpRoleSlot::Writer,
        &tmp.path,
        false,
        &missing,
    )
    .await
    .expect_err("missing bin must fail");
    assert!(err.contains("Failed to start official `agy acp`"), "{err}");

    // Logical connect config branch in ensure_slot_connected_for_session rejects relative cwd
    // before spawning any external agy binary.
    state
        .pool
        .set_logical_connect_config(Some(LogicalConnectConfig {
            connect_cwd: Some("relative/not-absolute".to_string()),
            connect_parent_code_repo_warning: None,
            http_mcp_enabled: false,
            ..Default::default()
        }));
    let cwd_err = ensure_slot_connected_for_session(
        &event_target,
        &state,
        AcpRoleSlot::Reviewer,
        "relative/fallback",
    )
    .await
    .expect_err("relative connect_cwd must fail before spawn");
    assert!(!cwd_err.is_empty());

    // Whitespace-only stderr line is ignored by spawn_slot_stderr_task without emitting events.
    #[cfg(unix)]
    let mut cmd = {
        let mut c = Command::new("/bin/sh");
        c.args(["-c", "printf '   \\n\\t\\n' >&2"]);
        c
    };
    #[cfg(windows)]
    let mut cmd = {
        let mut c = Command::new("cmd");
        c.args(["/C", "echo. 1>&2"]);
        c
    };
    cmd.stderr(Stdio::piped()).kill_on_drop(true);
    let mut child = cmd.spawn().expect("spawn stderr stub");
    let stderr = child.stderr.take().expect("stderr");
    let ring: StderrRing = Arc::new(Mutex::new(VecDeque::new()));
    let epoch = Arc::new(AtomicU64::new(1));
    spawn_slot_stderr_task(
        event_target.clone(),
        stderr,
        Arc::clone(&ring),
        epoch,
        1,
        "writer".to_string(),
    );
    let _ = child.wait().await;
    tokio::time::sleep(Duration::from_millis(50)).await;
    assert!(sink.lock().expect("sink").is_empty());
    assert!(ring.lock().await.is_empty());
}

#[tokio::test]
async fn p1_2_spawn_acp_child_process_rejects_ps1_and_unsafe_cmd_args() {
    let tmp = TempDirGuard::new("p1-2-safe-cli");
    let ps1 = tmp.path.join("agy.ps1");
    std::fs::write(&ps1, "Write-Output 'blocked'\n").expect("write ps1");

    let err_ps1 = spawn_acp_child_process(&ps1, &["acp".to_string()], &tmp.path, false)
        .await
        .expect_err("spawn_acp_child_process must reject .ps1");
    assert!(
        err_ps1.contains(".ps1") || err_ps1.contains("PowerShell"),
        "unexpected err: {err_ps1}"
    );

    #[cfg(windows)]
    {
        let cmd = tmp.path.join("raw-agy.cmd");
        std::fs::write(&cmd, "@echo off\r\necho hi\r\n").expect("write cmd");
        let err_meta = spawn_acp_child_process(
            &cmd,
            &["acp".to_string(), "evil&calc".to_string()],
            &tmp.path,
            false,
        )
        .await
        .expect_err("non-npm .cmd with metachars must be rejected");
        assert!(
            err_meta.contains("安全拒绝") || err_meta.contains("批处理"),
            "unexpected err: {err_meta}"
        );
    }
}

#[tokio::test]
async fn resolve_extra_mcp_vault_tokens_reads_vault_and_enforces_reviewer_and_http_guards() {
    use crate::credential_vault::{__set_test_backend, vault_test_serial_async, VaultBackend};

    struct MapVault(std::sync::Mutex<HashMap<(String, String), String>>);
    impl VaultBackend for MapVault {
        fn set(&self, service: &str, account: &str, secret: &str) -> Result<(), String> {
            self.0.lock().expect("vault lock").insert(
                (service.to_string(), account.to_string()),
                secret.to_string(),
            );
            Ok(())
        }
        fn get(&self, service: &str, account: &str) -> Result<Option<String>, String> {
            Ok(self
                .0
                .lock()
                .expect("vault lock")
                .get(&(service.to_string(), account.to_string()))
                .cloned())
        }
        fn delete(&self, service: &str, account: &str) -> Result<bool, String> {
            Ok(self
                .0
                .lock()
                .expect("vault lock")
                .remove(&(service.to_string(), account.to_string()))
                .is_some())
        }
    }

    struct VaultResetGuard;
    impl Drop for VaultResetGuard {
        fn drop(&mut self) {
            __set_test_backend(None);
        }
    }

    let _serial = vault_test_serial_async().await;
    let vault = Arc::new(MapVault(std::sync::Mutex::new(HashMap::new())));
    __set_test_backend(Some(vault));
    let _reset = VaultResetGuard;

    crate::credential_vault::vault_put_secret(
        "mcp:weknora-id".to_string(),
        "tok-weknora-secret".to_string(),
    )
    .expect("put weknora token");
    crate::credential_vault::vault_put_secret(
        "mcp:rw-sse-id".to_string(),
        "tok-rw-sse-secret".to_string(),
    )
    .expect("put rw sse token");

    let specs = vec![
        AcpExtraMcpServerSpec {
            server_id: Some("weknora-id".to_string()),
            name: "weknora-kb".to_string(),
            transport: "http".to_string(),
            command: None,
            args: None,
            url: Some("http://127.0.0.1:8080/mcp".to_string()),
            env: None,
            read_only: true,
        },
        AcpExtraMcpServerSpec {
            server_id: Some("rw-sse-id".to_string()),
            name: "rw-remote".to_string(),
            transport: "sse".to_string(),
            command: None,
            args: None,
            url: Some("https://remote.example.com/sse".to_string()),
            env: None,
            read_only: false,
        },
        AcpExtraMcpServerSpec {
            server_id: Some("local-stdio-id".to_string()),
            name: "local-stdio".to_string(),
            transport: "stdio".to_string(),
            command: Some("node".to_string()),
            args: Some(vec!["server.js".to_string()]),
            url: None,
            env: None,
            read_only: true,
        },
    ];

    // Writer slot with HTTP MCP enabled resolves both HTTP/SSE vault tokens (stdio skipped).
    let writer_tokens =
        resolve_extra_mcp_vault_tokens(&specs, AcpRoleSlot::Writer, true, Some(true)).await;
    assert_eq!(writer_tokens.len(), 2);
    assert_eq!(
        writer_tokens.get("weknora-id").map(|s| s.as_str()),
        Some("tok-weknora-secret")
    );
    assert_eq!(
        writer_tokens.get("rw-sse-id").map(|s| s.as_str()),
        Some("tok-rw-sse-secret")
    );

    // Reviewer slot MUST skip non-read-only external MCP tokens.
    let reviewer_tokens =
        resolve_extra_mcp_vault_tokens(&specs, AcpRoleSlot::Reviewer, true, Some(true)).await;
    assert_eq!(reviewer_tokens.len(), 1);
    assert_eq!(
        reviewer_tokens.get("weknora-id").map(|s| s.as_str()),
        Some("tok-weknora-secret")
    );
    assert!(!reviewer_tokens.contains_key("rw-sse-id"));

    // Disabled HTTP MCP or unsupported agent returns empty map without querying Vault.
    assert!(
        resolve_extra_mcp_vault_tokens(&specs, AcpRoleSlot::Writer, false, Some(true))
            .await
            .is_empty()
    );
    assert!(
        resolve_extra_mcp_vault_tokens(&specs, AcpRoleSlot::Writer, true, Some(false))
            .await
            .is_empty()
    );
}

#[tokio::test]
async fn fork_session_on_container_sends_session_fork_with_additional_dirs_and_never_closes_parent()
{
    use super::super::antigravity_acp_ecosystem::fork_session_on_container;

    let tmp = TempDirGuard::new("fork-session");
    let extra_tmp = TempDirGuard::new("fork-extra");
    let cwd = tmp.path.to_string_lossy().to_string();
    let extra_dir = extra_tmp.path.to_string_lossy().to_string();
    let events = Arc::new(std::sync::Mutex::new(Vec::new()));
    let event_target = AcpEventTarget::TestSink(Arc::clone(&events));
    let state = AntigravityAcpState::default();
    let mcp = ScriptedMcpSource::fixed(None, None);

    let (stdin_r, pending_rpc, _, _ep) = install_conn(
        &state,
        AcpRoleSlot::Writer,
        Some(("sess-parent", &cwd, None)),
        true,
        Some(true),
        Some(true),
    )
    .await;
    {
        let mut g = state.slot_container(AcpRoleSlot::Writer).conn.lock().await;
        let conn = g.as_mut().expect("writer conn");
        conn.supports_close_session = Some(true);
        conn.supports_fork_session = Some(true);
    }

    let responder = spawn_rpc_responder(
        stdin_r,
        pending_rpc,
        vec![Ok(json!({
            "sessionId": "sess-child-forked",
            "modes": { "currentModeId": "plan" },
            "configOptions": [{ "id": "mode", "currentValue": "plan" }]
        }))],
    );

    let forked = fork_session_on_container(
        &state,
        state.slot_container(AcpRoleSlot::Writer),
        &mcp,
        &event_target,
        "sess-parent".to_string(),
        cwd.clone(),
        Some(false),
        ToolProfile::WriterSub,
        false,
        None,
        None,
        vec![extra_dir.clone()],
    )
    .await
    .expect("session/fork should succeed");

    assert_eq!(forked.session_id, "sess-child-forked");
    assert_eq!(forked.current_mode.as_deref(), Some("plan"));
    assert_eq!(forked.additional_dirs, vec![extra_dir.clone()]);

    let captured = responder.await.expect("responder join");
    assert_eq!(captured.len(), 1);
    assert_eq!(captured[0]["method"], "session/fork");
    assert_eq!(captured[0]["params"]["sessionId"], "sess-parent");
    assert_eq!(
        captured[0]["params"]["additionalDirectories"],
        json!([extra_dir])
    );
    assert!(
        !captured.iter().any(|req| req["method"] == "session/close"),
        "session/fork must never close the parent session"
    );
}

#[tokio::test]
async fn prompt_on_container_with_attachments_sends_image_and_extra_contexts_over_jsonrpc() {
    use super::super::antigravity_acp_attachments::{
        AcpPromptFileContext, AcpPromptImageAttachment,
    };
    use super::super::antigravity_acp_prompt::prompt_on_container_with_attachments;

    let tmp = TempDirGuard::new("prompt-attachments");
    let cwd = tmp.path.to_string_lossy().to_string();
    let events = Arc::new(std::sync::Mutex::new(Vec::new()));
    let event_target = AcpEventTarget::TestSink(Arc::clone(&events));
    let state = AntigravityAcpState::default();
    let mcp = ScriptedMcpSource::fixed(None, None);

    let (stdin_r, pending_rpc, _, _ep) = install_conn(
        &state,
        AcpRoleSlot::Writer,
        Some(("sess-mm", &cwd, None)),
        true,
        Some(true),
        Some(true),
    )
    .await;

    let responder = spawn_rpc_responder(
        stdin_r,
        pending_rpc,
        vec![Ok(json!({ "stopReason": "end_turn" }))],
    );

    let res = prompt_on_container_with_attachments(
        &state,
        state.slot_container(AcpRoleSlot::Writer),
        &mcp,
        &event_target,
        "sess-mm".to_string(),
        "Compare this cover sketch with the outline".to_string(),
        Some("chapter-1.md".to_string()),
        Some("Primary scene".to_string()),
        vec![AcpPromptFileContext {
            title: "outline.md".to_string(),
            text: "Arc 1 beat sheet".to_string(),
        }],
        vec![AcpPromptImageAttachment {
            mime_type: "image/png".to_string(),
            data_base64: "iVBORw0KGgo=".to_string(),
            name: Some("cover.png".to_string()),
        }],
        None,
    )
    .await
    .expect("multimodal prompt should succeed");

    assert_eq!(res.stop_reason.as_deref(), Some("end_turn"));

    let captured = responder.await.expect("responder join");
    assert_eq!(captured.len(), 1);
    assert_eq!(captured[0]["method"], "session/prompt");
    let blocks = captured[0]["params"]["prompt"]
        .as_array()
        .expect("prompt blocks array");
    assert_eq!(blocks.len(), 4);
    assert_eq!(blocks[0]["type"], "text");
    assert!(blocks[0]["text"]
        .as_str()
        .unwrap()
        .contains("[Attached context: chapter-1.md]"));
    assert_eq!(blocks[1]["type"], "text");
    assert!(blocks[1]["text"]
        .as_str()
        .unwrap()
        .contains("[Attached context: outline.md]"));
    assert_eq!(
        blocks[2],
        json!({ "type": "image", "mimeType": "image/png", "data": "iVBORw0KGgo=" })
    );
    assert_eq!(
        blocks[3],
        json!({ "type": "text", "text": "Compare this cover sketch with the outline" })
    );
}
