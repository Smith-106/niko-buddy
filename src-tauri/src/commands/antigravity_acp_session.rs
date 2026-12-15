// Copyright (c) 2026 Niko Buddy Contributors. MIT License.
// SPDX-License-Identifier: MIT

//! Process spawning, slot connection initialization, session/new & session/load
//! container workflows, and prompt execution with preflight MCP refresh
//! (extracted from `antigravity_acp.rs` in Wave 4 Phase B).

use std::collections::{HashMap, HashSet, VecDeque};
use std::path::{Path, PathBuf};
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
    disconnect_slot_container, run_stdout_demux_loop, send_rpc_request,
    sync_slot_session_route_cache, McpAttachmentSource, ProductionDemuxSink,
};
use super::antigravity_acp_protocol::{
    build_acp_args, build_initialize_params, build_permission_resolved_event,
    compute_local_mcp_staleness, detect_parent_code_repo_warning, drain_session_permissions,
    drain_unmapped_session_permissions, merge_loopback_no_proxy, parse_agent_capabilities,
    parse_prompt_result, plan_local_mcp_attachment, resolve_acp_slot,
    resolve_live_slot_for_command, resolve_slot_mcp_profile_with_opt_in, resolve_spawn_cwd,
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

/// Strictly parse optional `authMethods` from ACP `initialize` response.
/// Absent or explicit `null` means no auth methods; any malformed non-null payload
/// logs a warning and returns an explicit protocol error instead of silently dropping it.
pub(crate) fn parse_init_auth_methods(init_res: &Value) -> Result<Vec<AcpAuthMethod>, String> {
    match init_res.get("authMethods") {
        None | Some(Value::Null) => Ok(Vec::new()),
        Some(raw) => serde_json::from_value::<Vec<AcpAuthMethod>>(raw.clone()).map_err(|e| {
            log::warn!("[antigravity-acp] malformed `authMethods` in initialize response: {e}");
            format!("Invalid ACP `initialize` response: malformed `authMethods`: {e}")
        }),
    }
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
    let auth_methods = match parse_init_auth_methods(&init_res) {
        Ok(methods) => methods,
        Err(err) => {
            clear_exit_guard_if_epoch(&container.exit_guard, my_epoch);
            let _ = child.start_kill();
            tokio::task::yield_now().await;
            return Err(redact_sensitive_text(&err));
        }
    };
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

    sync_slot_session_route_cache(&container.conn, target_slot, my_epoch, &active.slots);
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

/// Strictly resolve the spawn working directory for lazy secondary-slot connects.
/// If `connect_cwd` is explicitly configured (non-empty), it MUST validate cleanly via
/// `resolve_spawn_cwd` — never silently falling back to `fallback_cwd` or the global workspace.
pub(crate) fn resolve_slot_spawn_cwd(
    connect_cwd: Option<&str>,
    fallback_cwd: &str,
) -> Result<PathBuf, String> {
    if let Some(configured) = connect_cwd.map(str::trim).filter(|s| !s.is_empty()) {
        return resolve_spawn_cwd(Some(configured));
    }
    resolve_spawn_cwd(Some(fallback_cwd))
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

    let effective_cwd = resolve_slot_spawn_cwd(cfg.connect_cwd.as_deref(), fallback_cwd)?;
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
    if trimmed_cwd.is_empty() || !cwd_path.is_absolute() {
        return Err(format!(
            "Invalid session workspace directory (must be an existing absolute path): {trimmed_cwd}"
        ));
    }
    crate::fs_scope::assert_path(cwd_path, crate::fs_scope::Access::Read)?;
    let meta = std::fs::metadata(cwd_path).map_err(|e| {
        format!("Invalid session workspace directory (cannot access `{trimmed_cwd}`): {e}")
    })?;
    if !meta.is_dir() {
        return Err(format!(
            "Invalid session workspace directory (must be an existing absolute path): {trimmed_cwd}"
        ));
    }
    Ok(trimmed_cwd)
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
            mcp_source
                .running_connection_info_with_binding(resolved_profile)
                .await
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
    allow_full_legacy: bool,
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
                        allow_full_legacy: target_slot == AcpRoleSlot::Writer && allow_full_legacy,
                        attached_mcp_binding: plan.attached_mcp_binding.clone(),
                        parent_code_repo_warning: parent_code_repo_warning.clone(),
                        in_flight_prompt: Arc::new(AtomicBool::new(false)),
                    },
                );
                active.active_slot = target_slot;
                sync_slot_session_route_cache(
                    &container.conn,
                    target_slot,
                    my_epoch,
                    &active.slots,
                );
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
    allow_full_legacy: bool,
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
        allow_full_legacy,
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
    allow_full_legacy: bool,
) -> Result<AcpSessionResult, String> {
    let target_slot = container.slot;
    let resolved_profile = resolve_slot_mcp_profile_with_opt_in(
        target_slot,
        mcp_profile.as_deref(),
        allow_full_legacy,
    )?;
    let trimmed_sid = session_id.trim().to_string();
    if trimmed_sid.is_empty() {
        return Err("ACP sessionId cannot be empty".to_string());
    }
    let trimmed_cwd = cwd.trim().to_string();
    let cwd_path = Path::new(&trimmed_cwd);
    if trimmed_cwd.is_empty() || !cwd_path.is_absolute() {
        return Err(format!(
            "Invalid session workspace directory (must be an existing absolute path): {trimmed_cwd}"
        ));
    }
    let check_cwd = cwd_path.to_path_buf();
    let trimmed_cwd_for_err = trimmed_cwd.clone();
    let parent_code_repo_warning = tokio::task::spawn_blocking(move || {
        let meta = std::fs::metadata(&check_cwd).map_err(|e| {
            format!(
                "Invalid session workspace directory (cannot access `{trimmed_cwd_for_err}`): {e}"
            )
        })?;
        if !meta.is_dir() {
            return Err(format!(
                "Invalid session workspace directory (must be an existing absolute path): {trimmed_cwd_for_err}"
            ));
        }
        Ok::<Option<String>, String>(detect_parent_code_repo_warning(&check_cwd))
    })
    .await
    .map_err(|e| format!("Invalid session workspace directory (validation task error): {e}"))??;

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
        allow_full_legacy,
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
    slot_allow_full_legacy: bool,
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
    let slot_sess =
        resolve_live_slot_for_command(&conn.slots, target_slot, sid, Some(target_slot.as_str()))?;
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
        slot_allow_full_legacy: slot_sess.allow_full_legacy,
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

    let resolved_profile = resolve_slot_mcp_profile_with_opt_in(
        target_slot,
        ctx.slot_profile.as_deref(),
        ctx.slot_allow_full_legacy,
    )?;
    let running_info = mcp_source
        .running_connection_info_with_binding(resolved_profile)
        .await;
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
    let (still_stale, still_reason) =
        compute_local_mcp_staleness(plan.attached_mcp_binding.as_ref(), recheck_binding.as_ref());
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

#[cfg(test)]
mod w28_coverage_tests {
    use super::super::antigravity_acp_demux::RunningConnectionFuture;
    use super::super::antigravity_acp_protocol::resolve_slot_mcp_profile;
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
            let val = self
                .conn_info
                .lock()
                .expect("info lock")
                .clone()
                .map(|(port, fallback_token, binding)| {
                    (port, scoped_token.unwrap_or(fallback_token), binding)
                });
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
        assert!(
            validate_session_workspace_cwd(&tmp.path.join("missing").to_string_lossy()).is_err()
        );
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

        let (slot_explicit, _) =
            find_container_for_session_or_slot(&state, "sess-r", Some("reviewer"))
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
        let mcp_b2 =
            ScriptedMcpSource::fixed(Some(b2.clone()), Some((7450, "t2".into(), b2.clone())));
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
        let mcp_b3 =
            ScriptedMcpSource::fixed(Some(b3.clone()), Some((7450, "t3".into(), b3.clone())));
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
        let mcp_v1 = ScriptedMcpSource::with_profile_tokens(
            7460,
            tokens_v1.clone(),
            SessionScope::Project,
            1,
        );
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
            let resolved_profile =
                resolve_slot_mcp_profile(slot, None).expect("default slot profile");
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
        let mcp_v2 = ScriptedMcpSource::with_profile_tokens(
            7460,
            tokens_v2.clone(),
            SessionScope::Project,
            2,
        );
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
    async fn writer_opted_in_full_legacy_persists_across_stale_mcp_refresh_and_unopted_fails_closed(
    ) {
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
        let mcp_v1 = ScriptedMcpSource::with_profile_tokens(
            7461,
            tokens_v1.clone(),
            SessionScope::Project,
            1,
        );
        let mcp_v2 = ScriptedMcpSource::with_profile_tokens(
            7461,
            tokens_v2.clone(),
            SessionScope::Project,
            2,
        );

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
}
