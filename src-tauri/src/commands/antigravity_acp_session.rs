// Copyright (c) 2026 Niko Buddy Contributors. MIT License.
// SPDX-License-Identifier: MIT

//! Process spawning, slot connection initialization, session/new & session/load
//! container workflows, and prompt execution with preflight MCP refresh
//! (extracted from `antigravity_acp.rs` in Wave 4 Phase B).

use std::collections::{HashMap, HashSet, VecDeque};
use std::path::Path;
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;
use std::time::Duration;

use serde_json::{json, Value};
use tauri::AppHandle;
use tokio::io::BufReader;
use tokio::process::{Child, ChildStderr, Command};
use tokio::sync::Mutex;

use super::antigravity_acp_demux::{
    disconnect_slot_container, run_stdout_demux_loop, send_rpc_request, McpAttachmentSource,
    ProductionDemuxSink,
};
use super::antigravity_acp_protocol::{
    build_acp_args, build_initialize_params, build_permission_resolved_event,
    compute_local_mcp_staleness, detect_parent_code_repo_warning, drain_session_permissions,
    drain_unmapped_session_permissions, merge_loopback_no_proxy, parse_agent_capabilities,
    parse_prompt_result, plan_local_mcp_attachment, resolve_acp_slot,
    resolve_live_slot_for_command, resolve_slot_mcp_profile, resolve_spawn_cwd,
    suppress_windows_console, LocalMcpAttachmentPlan,
};
use super::antigravity_acp_resilience::{
    clear_slot_exit_guard_if_epoch as clear_exit_guard_if_epoch, LogicalConnectConfig,
    SlotConnectionContainer,
};
use super::antigravity_acp_sanitize::{
    append_stderr_tail, read_bounded_line, redact_sensitive_text, sanitize_context_title,
    sanitize_session_raw_result,
};
use super::antigravity_acp_types::{
    emit_acp_event, AcpAuthMethod, AcpEventTarget, AcpPromptResult, AcpRoleSlot, AcpSessionResult,
    AcpSlotSession, AcpStdinWriter, ActiveAcpConnection, AntigravityAcpState, InFlightPromptGuard,
    PendingPermissionMap, PendingRpcMap, SlotResetGuard, StderrRing, INITIALIZE_TIMEOUT_SECS,
    MAX_ACP_STDOUT_LINE_BYTES, MAX_STDERR_LINE_BYTES, PROMPT_TIMEOUT_SECS, SESSION_OP_TIMEOUT_SECS,
    STDERR_RING_CAPACITY,
};
use super::antigravity_cli::find_agy_command;
use super::cli_resolver::child_path_env;
use super::local_cli_config::apply_local_cli_environment;
use super::process_tree;

async fn spawn_acp_child_process(
    bin: &Path,
    args: &[String],
    effective_cwd: &Path,
    http_mcp: bool,
) -> Result<Child, String> {
    let mut cmd = Command::new(bin);
    suppress_windows_console(&mut cmd);
    let env_info = apply_local_cli_environment(&mut cmd);
    // MUST run AFTER `apply_local_cli_environment` (which otherwise overwrites or clears NO_PROXY).
    if http_mcp {
        let merged_no_proxy = merge_loopback_no_proxy(env_info.no_proxy.as_deref());
        cmd.env("NO_PROXY", &merged_no_proxy);
        cmd.env("no_proxy", &merged_no_proxy);
    }
    if let Some(path_env) = child_path_env().await {
        cmd.env("PATH", path_env);
    }
    cmd.current_dir(effective_cwd);
    cmd.args(args)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    process_tree::configure_isolated_process_group(cmd.as_std_mut());

    cmd.spawn()
        .map_err(|e| format!("Failed to start official `agy acp`: {e}"))
}

fn spawn_slot_stderr_task(
    app: AppHandle,
    stderr: ChildStderr,
    stderr_ring: StderrRing,
    conn_epoch: Arc<AtomicU64>,
    my_epoch: u64,
    slot_name: String,
) {
    // Spawn bounded, epoch-fenced, Bearer-redacting stderr reader (diagnostics only).
    tokio::spawn(async move {
        let mut reader = BufReader::new(stderr);
        while let Ok(Some(line)) = read_bounded_line(&mut reader, MAX_STDERR_LINE_BYTES).await {
            if conn_epoch.load(Ordering::Acquire) != my_epoch {
                break;
            }
            let trimmed = line.trim();
            if !trimmed.is_empty() {
                let redacted = redact_sensitive_text(trimmed);
                {
                    let mut ring = stderr_ring.lock().await;
                    if ring.len() >= STDERR_RING_CAPACITY {
                        ring.pop_front();
                    }
                    ring.push_back(redacted.clone());
                }
                log::debug!("[antigravity-acp stderr:{slot_name}] {redacted}");
                emit_acp_event(
                    &app,
                    json!({
                        "kind": "stderr",
                        "slot": slot_name,
                        "message": redacted,
                    }),
                );
            }
        }
    });
}

#[allow(clippy::too_many_arguments)]
async fn initialize_and_register_slot_connection(
    state: &AntigravityAcpState,
    container: &Arc<SlotConnectionContainer<ActiveAcpConnection>>,
    target_slot: AcpRoleSlot,
    my_epoch: u64,
    mut child: Child,
    stdin: AcpStdinWriter,
    pending_rpc: PendingRpcMap,
    pending_permissions: PendingPermissionMap,
    stderr_ring: StderrRing,
    bin_str: String,
    effective_cwd_str: String,
    parent_code_repo_warning: Option<String>,
    http_mcp: bool,
) -> Result<(String, Option<String>), String> {
    // Perform official ACP v1 `initialize` handshake.
    let init_res = match send_rpc_request(
        &stdin,
        &pending_rpc,
        1,
        "initialize",
        build_initialize_params(),
        Duration::from_secs(INITIALIZE_TIMEOUT_SECS),
    )
    .await
    {
        Ok(res) => res,
        Err(e) => {
            clear_exit_guard_if_epoch(&container.exit_guard, my_epoch);
            let _ = child.start_kill();
            tokio::task::yield_now().await;
            return Err(redact_sensitive_text(
                &append_stderr_tail(e.into_string(), &stderr_ring).await,
            ));
        }
    };

    let protocol_version = init_res.get("protocolVersion").and_then(Value::as_u64);
    let agent_name = init_res
        .get("agentInfo")
        .and_then(|v| v.get("name"))
        .and_then(Value::as_str)
        .map(String::from);
    let agent_version = init_res
        .get("agentInfo")
        .and_then(|v| v.get("version"))
        .and_then(Value::as_str)
        .map(String::from);
    let auth_methods: Vec<AcpAuthMethod> = init_res
        .get("authMethods")
        .and_then(|v| serde_json::from_value(v.clone()).ok())
        .unwrap_or_default();
    let parsed_caps = parse_agent_capabilities(&init_res);

    let mut guard = container.conn.lock().await;
    if container.current_epoch() != my_epoch {
        clear_exit_guard_if_epoch(&container.exit_guard, my_epoch);
        let _ = child.start_kill();
        return Err("ACP connection superseded or cancelled".to_string());
    }

    let active = ActiveAcpConnection {
        epoch: my_epoch,
        child: Some(child),
        stdin,
        next_id: AtomicU64::new(2),
        pending_rpc,
        pending_permissions,
        binary_path: bin_str,
        agent_name,
        agent_version,
        protocol_version,
        auth_methods,
        slots: HashMap::new(),
        active_slot: target_slot,
        resetting_slots: Arc::new(std::sync::Mutex::new(HashSet::new())),
        connect_cwd: Some(effective_cwd_str.clone()),
        connect_parent_code_repo_warning: parent_code_repo_warning.clone(),
        http_mcp_enabled: http_mcp,
        supports_http_mcp: parsed_caps.supports_http_mcp,
        supports_load_session: parsed_caps.supports_load_session,
        stderr_ring,
    };

    *guard = Some(active);
    container.runtime.clear_resumable();
    container.runtime.set_last_exit_reason(None);
    state.pool.refresh_cooldown.clear(target_slot);

    Ok((effective_cwd_str, parent_code_repo_warning))
}

pub(crate) async fn spawn_and_initialize_slot_connection(
    app: &AppHandle,
    state: &AntigravityAcpState,
    target_slot: AcpRoleSlot,
    effective_cwd: &Path,
    http_mcp: bool,
) -> Result<(String, Option<String>), String> {
    let container = state.slot_container(target_slot);
    disconnect_slot_container(container, None, true).await;
    let my_epoch = container.bump_epoch();

    let bin = find_agy_command().await?;
    let bin_str = bin.to_string_lossy().to_string();
    let args = build_acp_args(http_mcp);
    let effective_cwd_str = effective_cwd.to_string_lossy().to_string();
    let warning_cwd = effective_cwd.to_path_buf();
    let parent_code_repo_warning =
        tokio::task::spawn_blocking(move || detect_parent_code_repo_warning(&warning_cwd))
            .await
            .unwrap_or(None);

    let mut child = spawn_acp_child_process(&bin, &args, effective_cwd, http_mcp).await?;

    let exit_tree = child.id().and_then(process_tree::attach_pid);
    if !container.install_exit_guard_if_epoch(my_epoch, exit_tree) {
        let _ = child.start_kill();
        return Err("ACP connection superseded or cancelled".to_string());
    }

    let child_stdin = child
        .stdin
        .take()
        .ok_or_else(|| "Missing stdin handle on agy acp".to_string())?;
    let stdin: AcpStdinWriter = Arc::new(Mutex::new(Box::new(child_stdin)));
    let stdout = child
        .stdout
        .take()
        .ok_or_else(|| "Missing stdout handle on agy acp".to_string())?;
    let stderr = child
        .stderr
        .take()
        .ok_or_else(|| "Missing stderr handle on agy acp".to_string())?;

    let pending_rpc: PendingRpcMap = Arc::new(Mutex::new(HashMap::new()));
    let pending_permissions: PendingPermissionMap = Arc::new(Mutex::new(HashMap::new()));
    let stderr_ring: StderrRing =
        Arc::new(Mutex::new(VecDeque::with_capacity(STDERR_RING_CAPACITY)));

    spawn_slot_stderr_task(
        app.clone(),
        stderr,
        Arc::clone(&stderr_ring),
        Arc::clone(&container.conn_epoch),
        my_epoch,
        target_slot.as_str().to_string(),
    );

    // Spawn bounded, epoch-fenced stdout JSON-RPC demultiplexer isolated to this slot.
    let demux_sink = ProductionDemuxSink {
        my_slot: target_slot,
        my_epoch,
        conn_epoch: Arc::clone(&container.conn_epoch),
        pending_rpc: Arc::clone(&pending_rpc),
        pending_permissions: Arc::clone(&pending_permissions),
        stdin: Arc::clone(&stdin),
        conn: Arc::clone(&container.conn),
        exit_guard: Arc::clone(&container.exit_guard),
        runtime: Arc::clone(&container.runtime),
        event_target: AcpEventTarget::App(app.clone()),
    };
    tokio::spawn(async move {
        run_stdout_demux_loop(
            BufReader::new(stdout),
            demux_sink,
            MAX_ACP_STDOUT_LINE_BYTES,
        )
        .await;
    });

    initialize_and_register_slot_connection(
        state,
        container,
        target_slot,
        my_epoch,
        child,
        stdin,
        pending_rpc,
        pending_permissions,
        stderr_ring,
        bin_str,
        effective_cwd_str,
        parent_code_repo_warning,
        http_mcp,
    )
    .await
}

pub(crate) async fn ensure_slot_connected_for_session(
    app: &AppHandle,
    state: &AntigravityAcpState,
    target_slot: AcpRoleSlot,
    fallback_cwd: &str,
) -> Result<(), String> {
    if state
        .slot_container(target_slot)
        .conn
        .lock()
        .await
        .is_some()
    {
        return Ok(());
    }

    let logical = if let Some(cfg) = state.pool.logical_connect_config() {
        Some(cfg)
    } else {
        let mut derived = None;
        for slot in AcpRoleSlot::ALL {
            if let Some(c) = state.slot_container(slot).conn.lock().await.as_ref() {
                derived = Some(LogicalConnectConfig {
                    connect_cwd: c.connect_cwd.clone(),
                    connect_parent_code_repo_warning: c.connect_parent_code_repo_warning.clone(),
                    http_mcp_enabled: c.http_mcp_enabled,
                });
                break;
            }
        }
        derived
    };

    let Some(cfg) = logical else {
        return Err("Antigravity ACP is not connected".to_string());
    };

    let preferred_cwd = cfg
        .connect_cwd
        .as_deref()
        .filter(|p| Path::new(p).is_dir())
        .unwrap_or(fallback_cwd);
    let effective_cwd = resolve_spawn_cwd(Some(preferred_cwd))?;
    spawn_and_initialize_slot_connection(
        app,
        state,
        target_slot,
        &effective_cwd,
        cfg.http_mcp_enabled,
    )
    .await?;
    Ok(())
}

pub(crate) async fn find_container_for_session_or_slot<'a>(
    state: &'a AntigravityAcpState,
    sid: &str,
    requested_slot: Option<&str>,
) -> Result<
    (
        AcpRoleSlot,
        &'a Arc<SlotConnectionContainer<ActiveAcpConnection>>,
    ),
    String,
> {
    if let Some(raw_slot) = requested_slot {
        let target_slot = resolve_acp_slot(Some(raw_slot), AcpRoleSlot::Writer)?;
        let container = state.slot_container(target_slot);
        let guard = container.conn.lock().await;
        let conn = guard
            .as_ref()
            .ok_or_else(|| "Antigravity ACP is not connected".to_string())?;
        let _ = resolve_live_slot_for_command(&conn.slots, target_slot, sid, Some(raw_slot))?;
        return Ok((target_slot, container));
    }

    let active_slot = state.active_slot();
    let mut ordered_slots = Vec::with_capacity(3);
    ordered_slots.push(active_slot);
    for slot in AcpRoleSlot::ALL {
        if slot != active_slot {
            ordered_slots.push(slot);
        }
    }

    let mut any_connected = false;
    for slot in ordered_slots {
        let container = state.slot_container(slot);
        let guard = container.conn.lock().await;
        if let Some(conn) = guard.as_ref() {
            any_connected = true;
            if conn.find_slot_by_session_id(sid).is_some() {
                return Ok((slot, container));
            }
        }
    }

    if !any_connected {
        Err("Antigravity ACP is not connected".to_string())
    } else {
        Err(format!("ACP session `{sid}` is not an active slot session"))
    }
}

pub(crate) fn resolve_explicit_writer_slot(
    slot: Option<&str>,
) -> Result<Option<AcpRoleSlot>, String> {
    slot.map(|raw| resolve_acp_slot(Some(raw), AcpRoleSlot::Writer))
        .transpose()
}

pub(crate) fn validate_session_workspace_cwd(cwd: &str) -> Result<String, String> {
    let trimmed_cwd = cwd.trim().to_string();
    let cwd_path = Path::new(&trimmed_cwd);
    if !trimmed_cwd.is_empty() && cwd_path.is_absolute() {
        crate::fs_scope::assert_path(cwd_path, crate::fs_scope::Access::Read)?;
        if cwd_path.is_dir() {
            return Ok(trimmed_cwd);
        }
    }
    Err(format!(
        "Invalid session workspace directory (must be an existing absolute path): {trimmed_cwd}"
    ))
}

struct PreparedSlotReset {
    my_epoch: u64,
    stdin: AcpStdinWriter,
    pending_rpc: PendingRpcMap,
    pending_permissions: PendingPermissionMap,
    rpc_id: u64,
    http_mcp_enabled: bool,
    supports_http_mcp: Option<bool>,
    _slot_reset_guard: SlotResetGuard,
}

async fn prepare_slot_session_reset(
    container: &Arc<SlotConnectionContainer<ActiveAcpConnection>>,
    target_slot: AcpRoleSlot,
    event_target: &AcpEventTarget,
    require_load_session: bool,
    in_flight_action_verb: &str,
) -> Result<PreparedSlotReset, String> {
    let (
        old_slot_session_id,
        my_epoch,
        stdin,
        pending_rpc,
        pending_permissions,
        rpc_id,
        http_mcp_enabled,
        supports_http_mcp,
        supports_load_session,
        _slot_reset_guard,
    ) = {
        let guard = container.conn.lock().await;
        let conn = guard
            .as_ref()
            .ok_or_else(|| "Antigravity ACP is not connected".to_string())?;
        if require_load_session && conn.supports_load_session != Some(true) {
            return Err(
                "Antigravity ACP agent does not advertise loadSession capability; start a new session instead"
                    .to_string(),
            );
        }
        if conn
            .slots
            .get(&target_slot)
            .is_some_and(|s| s.in_flight_prompt.load(Ordering::Acquire))
        {
            return Err(format!(
                "Cannot {in_flight_action_verb} `{}` while a prompt is in flight on that slot; cancel or wait for completion first",
                target_slot.as_str()
            ));
        }
        let slot_reset_guard =
            SlotResetGuard::try_acquire(Arc::clone(&conn.resetting_slots), target_slot)?;
        let old_slot_session_id = conn.slots.get(&target_slot).map(|s| s.session_id.clone());
        (
            old_slot_session_id,
            conn.epoch,
            Arc::clone(&conn.stdin),
            Arc::clone(&conn.pending_rpc),
            Arc::clone(&conn.pending_permissions),
            conn.next_id.fetch_add(1, Ordering::Relaxed),
            conn.http_mcp_enabled,
            conn.supports_http_mcp,
            conn.supports_load_session,
            slot_reset_guard,
        )
    };

    if require_load_session && supports_load_session != Some(true) {
        return Err("Antigravity ACP agent does not advertise loadSession capability".to_string());
    }

    // Drain ONLY orphaned pending permission prompts from THIS slot's prior session (never touching other live slots).
    if let Some(old_sid) = old_slot_session_id.as_deref() {
        let drained_before = drain_session_permissions(&pending_permissions, &stdin, old_sid).await;
        for item in drained_before {
            event_target.emit(build_permission_resolved_event(
                &item.request_id,
                None,
                Some(item.session_id.as_str()),
                item.slot.as_deref().or(Some(target_slot.as_str())),
            ));
        }
    }

    Ok(PreparedSlotReset {
        my_epoch,
        stdin,
        pending_rpc,
        pending_permissions,
        rpc_id,
        http_mcp_enabled,
        supports_http_mcp,
        _slot_reset_guard,
    })
}

async fn resolve_session_mcp_plan<M: McpAttachmentSource>(
    mcp_source: &M,
    target_slot: AcpRoleSlot,
    attach_local_mcp: Option<bool>,
    http_mcp_enabled: bool,
    supports_http_mcp: Option<bool>,
    resolved_profile: crate::mcp_server::ToolProfile,
) -> (LocalMcpAttachmentPlan, Option<String>, bool) {
    let running_info =
        if attach_local_mcp == Some(true) && http_mcp_enabled && supports_http_mcp != Some(false) {
            mcp_source.running_connection_info_with_binding().await
        } else {
            None
        };
    let plan = plan_local_mcp_attachment(
        attach_local_mcp,
        http_mcp_enabled,
        supports_http_mcp,
        running_info,
        resolved_profile,
    );
    let effective_mcp_scope = plan
        .attached_mcp_binding
        .as_ref()
        .map(|b| target_slot.effective_scope(b.scope).as_str().to_string());
    let read_only = target_slot.is_read_only();
    (plan, effective_mcp_scope, read_only)
}

#[allow(clippy::too_many_arguments)]
async fn commit_slot_session_and_drain(
    state: &AntigravityAcpState,
    container: &Arc<SlotConnectionContainer<ActiveAcpConnection>>,
    event_target: &AcpEventTarget,
    my_epoch: u64,
    stdin: &AcpStdinWriter,
    pending_permissions: &PendingPermissionMap,
    target_slot: AcpRoleSlot,
    session_id: String,
    trimmed_cwd: String,
    config_options: Vec<Value>,
    plan: LocalMcpAttachmentPlan,
    effective_mcp_scope: Option<String>,
    read_only: bool,
    parent_code_repo_warning: Option<String>,
    sanitized_raw_result: Value,
    superseded_error: &str,
) -> Result<AcpSessionResult, String> {
    let live_ids = {
        let mut guard = container.conn.lock().await;
        match guard.as_mut() {
            Some(active) if active.epoch == my_epoch => {
                active.slots.insert(
                    target_slot,
                    AcpSlotSession {
                        slot: target_slot,
                        session_id: session_id.clone(),
                        cwd: trimmed_cwd.clone(),
                        config_options: config_options.clone(),
                        attached_local_mcp: plan.attached_local_mcp,
                        local_mcp_scope: plan.local_mcp_scope.clone(),
                        effective_mcp_scope: effective_mcp_scope.clone(),
                        local_mcp_profile: plan.local_mcp_profile.clone(),
                        attached_mcp_binding: plan.attached_mcp_binding.clone(),
                        parent_code_repo_warning: parent_code_repo_warning.clone(),
                        in_flight_prompt: Arc::new(AtomicBool::new(false)),
                    },
                );
                active.active_slot = target_slot;
                active.live_session_ids()
            }
            _ => {
                return Err(superseded_error.to_string());
            }
        }
    };

    state.set_active_slot(target_slot);
    container.runtime.clear_resumable();
    state.pool.refresh_cooldown.clear(target_slot);

    // Drain any late permission requests from unmapped/replaced sessions while preserving all live slots.
    let drained_after =
        drain_unmapped_session_permissions(pending_permissions, stdin, &live_ids).await;
    for item in drained_after {
        event_target.emit(build_permission_resolved_event(
            &item.request_id,
            None,
            Some(item.session_id.as_str()),
            item.slot.as_deref(),
        ));
    }

    Ok(AcpSessionResult {
        slot: target_slot.as_str().to_string(),
        session_id,
        cwd: trimmed_cwd,
        config_options,
        attached_local_mcp: plan.attached_local_mcp,
        local_mcp_scope: plan.local_mcp_scope,
        effective_mcp_scope,
        local_mcp_profile: plan.local_mcp_profile,
        local_mcp_skip_reason: plan.local_mcp_skip_reason,
        read_only,
        parent_code_repo_warning,
        raw_result: sanitized_raw_result,
    })
}

#[allow(clippy::too_many_arguments)]
pub(crate) async fn new_session_on_container<M: McpAttachmentSource>(
    state: &AntigravityAcpState,
    container: &Arc<SlotConnectionContainer<ActiveAcpConnection>>,
    mcp_source: &M,
    event_target: &AcpEventTarget,
    trimmed_cwd: String,
    attach_local_mcp: Option<bool>,
    resolved_profile: crate::mcp_server::ToolProfile,
    parent_code_repo_warning: Option<String>,
) -> Result<AcpSessionResult, String> {
    let target_slot = container.slot;
    let prepared = prepare_slot_session_reset(
        container,
        target_slot,
        event_target,
        false,
        "reset ACP slot",
    )
    .await?;

    let (plan, effective_mcp_scope, read_only) = resolve_session_mcp_plan(
        mcp_source,
        target_slot,
        attach_local_mcp,
        prepared.http_mcp_enabled,
        prepared.supports_http_mcp,
        resolved_profile,
    )
    .await;

    let raw_result = send_rpc_request(
        &prepared.stdin,
        &prepared.pending_rpc,
        prepared.rpc_id,
        "session/new",
        json!({
            "cwd": trimmed_cwd,
            "mcpServers": plan.mcp_servers,
        }),
        Duration::from_secs(SESSION_OP_TIMEOUT_SECS),
    )
    .await
    .map_err(|e| redact_sensitive_text(&e.into_string()))?;

    let sanitized_raw_result = sanitize_session_raw_result(raw_result);
    let session_id = sanitized_raw_result
        .get("sessionId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "ACP session/new response missing sessionId".to_string())?
        .to_string();

    let config_options = sanitized_raw_result
        .get("configOptions")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();

    commit_slot_session_and_drain(
        state,
        container,
        event_target,
        prepared.my_epoch,
        &prepared.stdin,
        &prepared.pending_permissions,
        target_slot,
        session_id,
        trimmed_cwd,
        config_options,
        plan,
        effective_mcp_scope,
        read_only,
        parent_code_repo_warning,
        sanitized_raw_result,
        "ACP connection superseded or closed during session/new",
    )
    .await
}

pub(crate) async fn perform_session_load_rpc(
    stdin: &AcpStdinWriter,
    pending_rpc: &PendingRpcMap,
    id: u64,
    session_id: &str,
    cwd: &str,
    mcp_servers: Vec<Value>,
) -> Result<(String, Vec<Value>, Value), String> {
    let raw_result = send_rpc_request(
        stdin,
        pending_rpc,
        id,
        "session/load",
        json!({
            "sessionId": session_id,
            "cwd": cwd,
            "mcpServers": mcp_servers,
        }),
        Duration::from_secs(SESSION_OP_TIMEOUT_SECS),
    )
    .await
    .map_err(|e| redact_sensitive_text(&e.into_string()))?;

    let sanitized_raw_result = sanitize_session_raw_result(raw_result);
    let effective_session_id = sanitized_raw_result
        .get("sessionId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(session_id)
        .to_string();
    let config_options = sanitized_raw_result
        .get("configOptions")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();

    Ok((effective_session_id, config_options, sanitized_raw_result))
}

#[allow(clippy::too_many_arguments)]
pub(crate) async fn load_session_on_container<M: McpAttachmentSource>(
    state: &AntigravityAcpState,
    container: &Arc<SlotConnectionContainer<ActiveAcpConnection>>,
    mcp_source: &M,
    event_target: &AcpEventTarget,
    session_id: String,
    cwd: String,
    attach_local_mcp: Option<bool>,
    mcp_profile: Option<String>,
) -> Result<AcpSessionResult, String> {
    let target_slot = container.slot;
    let resolved_profile = resolve_slot_mcp_profile(target_slot, mcp_profile.as_deref())?;
    let trimmed_sid = session_id.trim().to_string();
    if trimmed_sid.is_empty() {
        return Err("ACP sessionId cannot be empty".to_string());
    }
    let trimmed_cwd = cwd.trim().to_string();
    let cwd_path = Path::new(&trimmed_cwd);
    if trimmed_cwd.is_empty() || !cwd_path.is_absolute() || !cwd_path.is_dir() {
        return Err(format!(
            "Invalid session workspace directory (must be an existing absolute path): {trimmed_cwd}"
        ));
    }
    let warning_cwd = cwd_path.to_path_buf();
    let parent_code_repo_warning =
        tokio::task::spawn_blocking(move || detect_parent_code_repo_warning(&warning_cwd))
            .await
            .unwrap_or(None);

    let prepared = prepare_slot_session_reset(
        container,
        target_slot,
        event_target,
        true,
        "load session into ACP slot",
    )
    .await?;

    let (plan, effective_mcp_scope, read_only) = resolve_session_mcp_plan(
        mcp_source,
        target_slot,
        attach_local_mcp,
        prepared.http_mcp_enabled,
        prepared.supports_http_mcp,
        resolved_profile,
    )
    .await;

    let (effective_session_id, config_options, sanitized_raw_result) = perform_session_load_rpc(
        &prepared.stdin,
        &prepared.pending_rpc,
        prepared.rpc_id,
        &trimmed_sid,
        &trimmed_cwd,
        plan.mcp_servers.clone(),
    )
    .await?;

    commit_slot_session_and_drain(
        state,
        container,
        event_target,
        prepared.my_epoch,
        &prepared.stdin,
        &prepared.pending_permissions,
        target_slot,
        effective_session_id,
        trimmed_cwd,
        config_options,
        plan,
        effective_mcp_scope,
        read_only,
        parent_code_repo_warning,
        sanitized_raw_result,
        "ACP connection superseded or closed during session/load",
    )
    .await
}

pub(crate) fn emit_local_mcp_stale_event(
    event_target: &AcpEventTarget,
    slot: AcpRoleSlot,
    session_id: &str,
    reason: &str,
    message: &str,
) {
    event_target.emit(json!({
        "kind": "local_mcp_stale",
        "slot": slot.as_str(),
        "sessionId": session_id,
        "reason": reason,
        "message": message,
    }));
}

struct PromptExecutionContext {
    my_epoch: u64,
    stdin: AcpStdinWriter,
    pending_rpc: PendingRpcMap,
    attached_binding: Option<crate::mcp_server::LocalMcpBinding>,
    supports_load_session: Option<bool>,
    http_mcp_enabled: bool,
    supports_http_mcp: Option<bool>,
    slot_cwd: String,
    slot_profile: Option<String>,
    _in_flight_guard: InFlightPromptGuard,
}

async fn acquire_prompt_context(
    container: &Arc<SlotConnectionContainer<ActiveAcpConnection>>,
    target_slot: AcpRoleSlot,
    sid: &str,
) -> Result<PromptExecutionContext, String> {
    let guard = container.conn.lock().await;
    let conn = guard
        .as_ref()
        .ok_or_else(|| "Antigravity ACP is not connected".to_string())?;
    let slot_sess = resolve_live_slot_for_command(
        &conn.slots,
        target_slot,
        sid,
        Some(target_slot.as_str()),
    )?;
    if SlotResetGuard::is_resetting(&conn.resetting_slots, target_slot) {
        return Err(format!(
            "Cannot send prompt while ACP slot `{}` is resetting its session; wait for completion first",
            target_slot.as_str()
        ));
    }
    let prompt_guard = InFlightPromptGuard::try_acquire(Arc::clone(&slot_sess.in_flight_prompt))?;
    Ok(PromptExecutionContext {
        my_epoch: conn.epoch,
        stdin: Arc::clone(&conn.stdin),
        pending_rpc: Arc::clone(&conn.pending_rpc),
        attached_binding: slot_sess.attached_mcp_binding.clone(),
        supports_load_session: conn.supports_load_session,
        http_mcp_enabled: conn.http_mcp_enabled,
        supports_http_mcp: conn.supports_http_mcp,
        slot_cwd: slot_sess.cwd.clone(),
        slot_profile: slot_sess.local_mcp_profile.clone(),
        _in_flight_guard: prompt_guard,
    })
}

async fn refresh_stale_mcp_binding_if_needed<M: McpAttachmentSource>(
    state: &AntigravityAcpState,
    container: &Arc<SlotConnectionContainer<ActiveAcpConnection>>,
    mcp_source: &M,
    event_target: &AcpEventTarget,
    sid: &str,
    ctx: &PromptExecutionContext,
) -> Result<(), String> {
    let Some(attached_binding) = ctx.attached_binding.as_ref() else {
        return Ok(());
    };
    let target_slot = container.slot;
    let current_binding = mcp_source.running_binding_fingerprint().await;
    let (stale, reason_opt) =
        compute_local_mcp_staleness(Some(attached_binding), current_binding.as_ref());
    if !stale {
        return Ok(());
    }

    let reason = reason_opt.unwrap_or("server_restarted");
    if current_binding.is_none() || reason == "mcp_server_stopped" {
        let msg = "Local MCP server stopped; restart local MCP server and resume or recreate this session before prompting.";
        emit_local_mcp_stale_event(event_target, target_slot, sid, reason, msg);
        return Err(msg.to_string());
    }
    if ctx.supports_load_session != Some(true) {
        let msg = format!(
            "Local MCP binding is stale ({reason}) and ACP agent does not advertise loadSession refresh; start a new session."
        );
        emit_local_mcp_stale_event(event_target, target_slot, sid, reason, &msg);
        return Err(msg);
    }
    if let Err(remaining) = state.pool.refresh_cooldown.try_acquire(target_slot) {
        let msg = format!(
            "Local MCP binding is stale ({reason}); automatic session/load refresh is in cooldown ({:.1}s remaining).",
            remaining.as_secs_f64()
        );
        emit_local_mcp_stale_event(event_target, target_slot, sid, reason, &msg);
        return Err(msg);
    }

    let resolved_profile = resolve_slot_mcp_profile(target_slot, ctx.slot_profile.as_deref())?;
    let running_info = mcp_source.running_connection_info_with_binding().await;
    let plan = plan_local_mcp_attachment(
        Some(true),
        ctx.http_mcp_enabled,
        ctx.supports_http_mcp,
        running_info,
        resolved_profile,
    );
    if !plan.attached_local_mcp || plan.attached_mcp_binding.is_none() {
        let skip = plan
            .local_mcp_skip_reason
            .as_deref()
            .unwrap_or("mcp_server_not_running");
        let msg = format!(
            "Failed to build refreshed local MCP attachment for `{}` ({skip}); aborting prompt.",
            target_slot.as_str()
        );
        emit_local_mcp_stale_event(event_target, target_slot, sid, reason, &msg);
        return Err(msg);
    }

    let refresh_rpc_id = {
        let guard = container.conn.lock().await;
        let conn = guard
            .as_ref()
            .filter(|c| c.epoch == ctx.my_epoch)
            .ok_or_else(|| "Antigravity ACP connection closed during MCP refresh".to_string())?;
        conn.next_id.fetch_add(1, Ordering::Relaxed)
    };

    let (_loaded_sid, refreshed_opts, _) = match perform_session_load_rpc(
        &ctx.stdin,
        &ctx.pending_rpc,
        refresh_rpc_id,
        sid,
        &ctx.slot_cwd,
        plan.mcp_servers,
    )
    .await
    {
        Ok(v) => v,
        Err(err) => {
            let msg = format!("Automatic ACP session/load refresh failed ({reason}): {err}");
            emit_local_mcp_stale_event(event_target, target_slot, sid, reason, &msg);
            return Err(msg);
        }
    };

    let effective_mcp_scope = plan
        .attached_mcp_binding
        .as_ref()
        .map(|b| target_slot.effective_scope(b.scope).as_str().to_string());
    {
        let mut guard = container.conn.lock().await;
        if let Some(active) = guard.as_mut().filter(|c| c.epoch == ctx.my_epoch) {
            if let Some(slot_sess) = active.slots.get_mut(&target_slot) {
                if slot_sess.session_id == sid {
                    slot_sess.attached_local_mcp = plan.attached_local_mcp;
                    slot_sess.local_mcp_scope = plan.local_mcp_scope.clone();
                    slot_sess.effective_mcp_scope = effective_mcp_scope;
                    slot_sess.local_mcp_profile = plan.local_mcp_profile.clone();
                    slot_sess.attached_mcp_binding = plan.attached_mcp_binding.clone();
                    if !refreshed_opts.is_empty() {
                        slot_sess.config_options = refreshed_opts;
                    }
                }
            }
        }
    }

    let recheck_binding = mcp_source.running_binding_fingerprint().await;
    let (still_stale, still_reason) = compute_local_mcp_staleness(
        plan.attached_mcp_binding.as_ref(),
        recheck_binding.as_ref(),
    );
    if still_stale {
        let effective_reason = still_reason.unwrap_or(reason);
        let msg = format!(
            "Local MCP remained stale after session/load refresh ({effective_reason}); aborting prompt."
        );
        emit_local_mcp_stale_event(event_target, target_slot, sid, effective_reason, &msg);
        return Err(msg);
    }

    Ok(())
}

fn build_prompt_blocks(
    context_title: Option<String>,
    context_text: Option<String>,
    prompt_text: String,
) -> Vec<Value> {
    let mut prompt_blocks: Vec<Value> = Vec::new();
    if let Some(ctx) = context_text
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        let label = sanitize_context_title(context_title.as_deref());
        prompt_blocks.push(json!({
            "type": "text",
            "text": format!("[Attached context: {label}]\n{ctx}"),
        }));
    }
    prompt_blocks.push(json!({
        "type": "text",
        "text": prompt_text,
    }));
    prompt_blocks
}

#[allow(clippy::too_many_arguments)]
pub(crate) async fn prompt_on_container<M: McpAttachmentSource>(
    state: &AntigravityAcpState,
    container: &Arc<SlotConnectionContainer<ActiveAcpConnection>>,
    mcp_source: &M,
    event_target: &AcpEventTarget,
    sid: String,
    prompt_text: String,
    context_title: Option<String>,
    context_text: Option<String>,
) -> Result<AcpPromptResult, String> {
    let ctx = acquire_prompt_context(container, container.slot, &sid).await?;

    // Guardrail G-A3 + NB-05 fail-closed preflight before sending `session/prompt`:
    // If local MCP binding became stale, attempt at most one `session/load` refresh under
    // `RefreshCooldown` and re-verify before sending the prompt; otherwise fail closed.
    refresh_stale_mcp_binding_if_needed(state, container, mcp_source, event_target, &sid, &ctx)
        .await?;

    let prompt_rpc_id = {
        let guard = container.conn.lock().await;
        let conn = guard
            .as_ref()
            .filter(|c| c.epoch == ctx.my_epoch)
            .ok_or_else(|| "Antigravity ACP connection closed before sending prompt".to_string())?;
        conn.next_id.fetch_add(1, Ordering::Relaxed)
    };

    let prompt_blocks = build_prompt_blocks(context_title, context_text, prompt_text);
    let raw_result = send_rpc_request(
        &ctx.stdin,
        &ctx.pending_rpc,
        prompt_rpc_id,
        "session/prompt",
        json!({
            "sessionId": sid,
            "prompt": prompt_blocks,
        }),
        Duration::from_secs(PROMPT_TIMEOUT_SECS),
    )
    .await
    .map_err(|e| redact_sensitive_text(&e.into_string()))?;

    Ok(parse_prompt_result(raw_result))
}
