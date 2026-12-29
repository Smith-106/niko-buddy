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
use tokio::io::BufReader;
use tokio::process::{Child, ChildStderr};
use tokio::sync::Mutex;

use super::antigravity_acp_attachments::extract_initial_mode;
use super::antigravity_acp_demux::{
    disconnect_slot_container, run_stdout_demux_loop, send_rpc_request,
    sync_slot_session_route_cache, McpAttachmentSource, ProductionDemuxSink,
};
#[cfg(test)]
pub(crate) use super::antigravity_acp_prompt::prompt_on_container;
pub(crate) use super::antigravity_acp_prompt::prompt_on_container_with_attachments;
use super::antigravity_acp_protocol::{
    build_acp_args_with_options, build_initialize_params, build_permission_resolved_event,
    build_validated_extra_mcp_servers_with_vault_tokens, detect_parent_code_repo_warning,
    drain_session_permissions, drain_unmapped_session_permissions, merge_loopback_no_proxy,
    parse_agent_capabilities, plan_local_mcp_attachment_with_channel_secret, resolve_acp_slot,
    resolve_extra_mcp_vault_lookup_id, resolve_live_slot_for_command,
    resolve_slot_mcp_profile_with_opt_in, resolve_spawn_cwd, suppress_windows_console,
    LocalMcpAttachmentPlan,
};
use super::antigravity_acp_resilience::{
    take_slot_exit_guard_if_epoch, LogicalConnectConfig, SlotConnectionContainer,
};
use super::antigravity_acp_sanitize::{
    append_stderr_tail, read_bounded_line, redact_sensitive_text, sanitize_session_raw_result,
};
use super::antigravity_acp_types::{
    AcpAuthMethod, AcpEventTarget, AcpExtraMcpServerSpec, AcpRoleSlot, AcpSessionResult,
    AcpSlotSession, AcpStdinWriter, ActiveAcpConnection, AntigravityAcpState, PendingPermissionMap,
    PendingRpcMap, SlotResetGuard, StderrRing, INITIALIZE_TIMEOUT_SECS, MAX_ACP_STDOUT_LINE_BYTES,
    MAX_STDERR_LINE_BYTES, SESSION_OP_TIMEOUT_SECS, STDERR_RING_CAPACITY,
};
use super::antigravity_cli::find_agy_command;
use super::cli_resolver::{build_safe_cli_command, child_path_env};
use super::local_cli_config::apply_local_cli_environment;
use super::process_tree;
use crate::err_ctx::{OptionCtxExt, ResultCtxExt};

async fn spawn_acp_child_process(
    bin: &Path,
    args: &[String],
    effective_cwd: &Path,
    http_mcp: bool,
) -> Result<Child, String> {
    crate::commands::safe_http::require_air_gap_disabled("antigravity-acp")?;
    let mut cmd = build_safe_cli_command(bin, args, Some(effective_cwd))?;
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
    cmd.stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    process_tree::configure_isolated_process_group(cmd.as_std_mut());

    cmd.spawn().ctx("Failed to start official `agy acp`")
}

fn spawn_slot_stderr_task(
    event_target: AcpEventTarget,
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
                event_target.emit(json!({
                    "kind": "stderr",
                    "slot": slot_name,
                    "message": redacted,
                }));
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

#[derive(Debug, Clone, Default)]
pub(crate) struct AcpConnectLaunchOptions {
    pub additional_dirs: Vec<String>,
    pub selected_agent: Option<String>,
    pub sandbox: bool,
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
    launch_options: AcpConnectLaunchOptions,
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
            if let Some(tree) = take_slot_exit_guard_if_epoch(&container.exit_guard, my_epoch) {
                tree.terminate_async().await;
            }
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
            if let Some(tree) = take_slot_exit_guard_if_epoch(&container.exit_guard, my_epoch) {
                tree.terminate_async().await;
            }
            let _ = child.start_kill();
            tokio::task::yield_now().await;
            return Err(redact_sensitive_text(&err));
        }
    };
    let parsed_caps = parse_agent_capabilities(&init_res);

    let mut guard = container.conn.lock().await;
    if container.current_epoch() != my_epoch {
        drop(guard);
        if let Some(tree) = take_slot_exit_guard_if_epoch(&container.exit_guard, my_epoch) {
            tree.terminate_async().await;
        }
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
        supports_close_session: parsed_caps.supports_close_session,
        supports_image_prompt: parsed_caps.supports_image_prompt,
        supports_list_sessions: parsed_caps.supports_list_sessions,
        supports_fork_session: parsed_caps.supports_fork_session,
        supports_additional_directories: parsed_caps.supports_additional_directories,
        additional_dirs: launch_options.additional_dirs,
        selected_agent: launch_options.selected_agent,
        sandbox: launch_options.sandbox,
        stderr_ring,
    };

    sync_slot_session_route_cache(&container.conn, target_slot, my_epoch, &active.slots);
    *guard = Some(active);
    container.runtime.clear_resumable();
    container.runtime.set_last_exit_reason(None);
    state.pool.refresh_cooldown.clear(target_slot);

    Ok((effective_cwd_str, parent_code_repo_warning))
}

#[cfg(test)]
pub(crate) async fn spawn_and_initialize_slot_connection(
    event_target: &AcpEventTarget,
    state: &AntigravityAcpState,
    target_slot: AcpRoleSlot,
    effective_cwd: &Path,
    http_mcp: bool,
) -> Result<(String, Option<String>), String> {
    spawn_and_initialize_slot_connection_with_options(
        event_target,
        state,
        target_slot,
        effective_cwd,
        http_mcp,
        AcpConnectLaunchOptions::default(),
    )
    .await
}

pub(crate) async fn spawn_and_initialize_slot_connection_with_options(
    event_target: &AcpEventTarget,
    state: &AntigravityAcpState,
    target_slot: AcpRoleSlot,
    effective_cwd: &Path,
    http_mcp: bool,
    launch_options: AcpConnectLaunchOptions,
) -> Result<(String, Option<String>), String> {
    let bin = find_agy_command().await?;
    spawn_and_initialize_slot_connection_with_bin_and_options(
        event_target,
        state,
        target_slot,
        effective_cwd,
        http_mcp,
        &bin,
        launch_options,
    )
    .await
}

#[cfg(test)]
pub(crate) async fn spawn_and_initialize_slot_connection_with_bin(
    event_target: &AcpEventTarget,
    state: &AntigravityAcpState,
    target_slot: AcpRoleSlot,
    effective_cwd: &Path,
    http_mcp: bool,
    bin: &Path,
) -> Result<(String, Option<String>), String> {
    spawn_and_initialize_slot_connection_with_bin_and_options(
        event_target,
        state,
        target_slot,
        effective_cwd,
        http_mcp,
        bin,
        AcpConnectLaunchOptions::default(),
    )
    .await
}

pub(crate) async fn spawn_and_initialize_slot_connection_with_bin_and_options(
    event_target: &AcpEventTarget,
    state: &AntigravityAcpState,
    target_slot: AcpRoleSlot,
    effective_cwd: &Path,
    http_mcp: bool,
    bin: &Path,
    launch_options: AcpConnectLaunchOptions,
) -> Result<(String, Option<String>), String> {
    let container = state.slot_container(target_slot);
    disconnect_slot_container(container, None, true).await;
    let my_epoch = container.bump_epoch();

    let bin_str = bin.to_string_lossy().to_string();
    let args = build_acp_args_with_options(
        http_mcp,
        &launch_options.additional_dirs,
        launch_options.selected_agent.as_deref(),
        launch_options.sandbox,
    );
    let effective_cwd_str = effective_cwd.to_string_lossy().to_string();
    let warning_cwd = effective_cwd.to_path_buf();
    let parent_code_repo_warning =
        tokio::task::spawn_blocking(move || detect_parent_code_repo_warning(&warning_cwd))
            .await
            .unwrap_or(None);

    let mut child = spawn_acp_child_process(bin, &args, effective_cwd, http_mcp).await?;

    let exit_tree = child.id().and_then(process_tree::attach_pid);
    if !container.install_exit_guard_if_epoch(my_epoch, exit_tree) {
        let _ = child.start_kill();
        return Err("ACP connection superseded or cancelled".to_string());
    }

    let child_stdin = child
        .stdin
        .take()
        .ok_or_msg("Missing stdin handle on agy acp")?;
    let stdin: AcpStdinWriter = Arc::new(Mutex::new(Box::new(child_stdin)));
    let stdout = child
        .stdout
        .take()
        .ok_or_msg("Missing stdout handle on agy acp")?;
    let stderr = child
        .stderr
        .take()
        .ok_or_msg("Missing stderr handle on agy acp")?;

    let pending_rpc: PendingRpcMap = Arc::new(Mutex::new(HashMap::new()));
    let pending_permissions: PendingPermissionMap = Arc::new(Mutex::new(HashMap::new()));
    let stderr_ring: StderrRing =
        Arc::new(Mutex::new(VecDeque::with_capacity(STDERR_RING_CAPACITY)));

    spawn_slot_stderr_task(
        event_target.clone(),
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
        event_target: event_target.clone(),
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
        launch_options,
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
    event_target: &AcpEventTarget,
    state: &AntigravityAcpState,
    target_slot: AcpRoleSlot,
    fallback_cwd: &str,
) -> Result<(), String> {
    crate::commands::safe_http::require_air_gap_disabled("antigravity-acp")?;
    let target_container = state.slot_container(target_slot);
    if target_container.conn.lock().await.is_some() {
        return Ok(());
    }

    // RS-11：串行化同槽位的并发懒连接并做双重检查，避免同时 spawn 互相 kill。
    let _connect_guard = target_container.connect_lock.lock().await;
    if target_container.conn.lock().await.is_some() {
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
                    additional_dirs: c.additional_dirs.clone(),
                    selected_agent: c.selected_agent.clone(),
                    sandbox: c.sandbox,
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
    spawn_and_initialize_slot_connection_with_options(
        event_target,
        state,
        target_slot,
        &effective_cwd,
        cfg.http_mcp_enabled,
        AcpConnectLaunchOptions {
            additional_dirs: cfg.additional_dirs,
            selected_agent: cfg.selected_agent,
            sandbox: cfg.sandbox,
        },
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
            .ok_or_msg("Antigravity ACP is not connected")?;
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
    let meta = std::fs::metadata(cwd_path).ctx_fmt(format_args!(
        "Invalid session workspace directory (cannot access `{trimmed_cwd}`)"
    ))?;
    if !meta.is_dir() {
        return Err(format!(
            "Invalid session workspace directory (must be an existing absolute path): {trimmed_cwd}"
        ));
    }
    Ok(trimmed_cwd)
}

pub(crate) struct PreparedSlotReset {
    pub(crate) my_epoch: u64,
    pub(crate) stdin: AcpStdinWriter,
    pub(crate) pending_rpc: PendingRpcMap,
    pub(crate) pending_permissions: PendingPermissionMap,
    pub(crate) rpc_id: u64,
    pub(crate) http_mcp_enabled: bool,
    pub(crate) supports_http_mcp: Option<bool>,
    pub(crate) supports_fork_session: Option<bool>,
    pub(crate) conn_additional_dirs: Vec<String>,
    pub(crate) _slot_reset_guard: SlotResetGuard,
}

async fn prepare_slot_session_reset(
    container: &Arc<SlotConnectionContainer<ActiveAcpConnection>>,
    target_slot: AcpRoleSlot,
    event_target: &AcpEventTarget,
    require_load_session: bool,
    in_flight_action_verb: &str,
) -> Result<PreparedSlotReset, String> {
    prepare_slot_session_reset_inner(
        container,
        target_slot,
        event_target,
        require_load_session,
        in_flight_action_verb,
        None,
    )
    .await
}

pub(crate) async fn prepare_slot_session_reset_inner(
    container: &Arc<SlotConnectionContainer<ActiveAcpConnection>>,
    target_slot: AcpRoleSlot,
    event_target: &AcpEventTarget,
    require_load_session: bool,
    in_flight_action_verb: &str,
    skip_close_session_id: Option<&str>,
) -> Result<PreparedSlotReset, String> {
    let (
        old_slot_session_id,
        close_rpc_id,
        my_epoch,
        stdin,
        pending_rpc,
        pending_permissions,
        rpc_id,
        http_mcp_enabled,
        supports_http_mcp,
        supports_load_session,
        supports_fork_session,
        conn_additional_dirs,
        _slot_reset_guard,
    ) = {
        let guard = container.conn.lock().await;
        let conn = guard
            .as_ref()
            .ok_or_msg("Antigravity ACP is not connected")?;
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
        let should_close_old = conn.supports_close_session == Some(true)
            && old_slot_session_id
                .as_deref()
                .is_some_and(|old| Some(old) != skip_close_session_id);
        let close_rpc_id = should_close_old.then(|| conn.next_id.fetch_add(1, Ordering::Relaxed));
        (
            old_slot_session_id,
            close_rpc_id,
            conn.epoch,
            Arc::clone(&conn.stdin),
            Arc::clone(&conn.pending_rpc),
            Arc::clone(&conn.pending_permissions),
            conn.next_id.fetch_add(1, Ordering::Relaxed),
            conn.http_mcp_enabled,
            conn.supports_http_mcp,
            conn.supports_load_session,
            conn.supports_fork_session,
            conn.additional_dirs.clone(),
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
        // Best-effort ACP `session/close` (`agy 1.5.31+` / `1.6.1+`) to release the replaced session cleanly.
        if let Some(cid) = close_rpc_id {
            let _ = send_rpc_request(
                &stdin,
                &pending_rpc,
                cid,
                "session/close",
                json!({ "sessionId": old_sid }),
                Duration::from_millis(800),
            )
            .await;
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
        supports_fork_session,
        conn_additional_dirs,
        _slot_reset_guard,
    })
}

pub(crate) async fn resolve_session_mcp_plan(
    mcp_source: &dyn McpAttachmentSource,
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
    let channel_secret = if running_info.is_some() {
        mcp_source.embedded_channel_secret()
    } else {
        None
    };
    let plan = plan_local_mcp_attachment_with_channel_secret(
        attach_local_mcp,
        http_mcp_enabled,
        supports_http_mcp,
        running_info,
        resolved_profile,
        channel_secret.as_deref(),
    );
    let effective_mcp_scope = plan
        .attached_mcp_binding
        .as_ref()
        .map(|b| target_slot.effective_scope(b.scope).as_str().to_string());
    let read_only = target_slot.is_read_only();
    (plan, effective_mcp_scope, read_only)
}

#[allow(clippy::too_many_arguments)]
pub(crate) async fn commit_slot_session_and_drain(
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
    extra_mcp_servers: Vec<AcpExtraMcpServerSpec>,
    attached_extra_mcp_names: Vec<String>,
    current_mode: Option<String>,
    additional_dirs: Vec<String>,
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
                        extra_mcp_servers,
                        current_mode: current_mode.clone(),
                        additional_dirs: additional_dirs.clone(),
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
        attached_extra_mcp_names,
        current_mode,
        additional_dirs,
        raw_result: sanitized_raw_result,
    })
}

#[cfg(test)]
#[allow(clippy::too_many_arguments)]
pub(crate) async fn new_session_on_container(
    state: &AntigravityAcpState,
    container: &Arc<SlotConnectionContainer<ActiveAcpConnection>>,
    mcp_source: &dyn McpAttachmentSource,
    event_target: &AcpEventTarget,
    trimmed_cwd: String,
    attach_local_mcp: Option<bool>,
    resolved_profile: crate::mcp_server::ToolProfile,
    allow_full_legacy: bool,
    parent_code_repo_warning: Option<String>,
) -> Result<AcpSessionResult, String> {
    new_session_on_container_with_extra_mcp(
        state,
        container,
        mcp_source,
        event_target,
        trimmed_cwd,
        attach_local_mcp,
        resolved_profile,
        allow_full_legacy,
        parent_code_repo_warning,
        None,
    )
    .await
}

async fn lookup_extra_mcp_vault_bearer_token(
    server_id: &str,
) -> Option<crate::mcp_remote_http::ZeroizingString> {
    let trimmed = server_id.trim();
    if trimmed.is_empty() || trimmed.len() > 128 || trimmed.chars().any(char::is_control) {
        return None;
    }
    let cred_key = crate::mcp_remote::credential_key(trimmed);
    let fetched =
        crate::panic_guard::run_guarded_blocking("acp_lookup_extra_mcp_vault_token", move || {
            crate::credential_vault::vault_get_secret(cred_key)
        })
        .await
        .ok()?;
    fetched
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty() && !s.chars().any(char::is_control))
        .map(crate::mcp_remote_http::ZeroizingString::new)
}

pub(crate) async fn resolve_extra_mcp_vault_tokens(
    specs: &[AcpExtraMcpServerSpec],
    slot: AcpRoleSlot,
    http_mcp_enabled: bool,
    supports_http_mcp: Option<bool>,
) -> HashMap<String, crate::mcp_remote_http::ZeroizingString> {
    let mut tokens = HashMap::new();
    if specs.is_empty() || !http_mcp_enabled || supports_http_mcp == Some(false) {
        return tokens;
    }
    for spec in specs {
        if slot.is_read_only() && !spec.read_only {
            continue;
        }
        let transport = spec.transport.trim().to_ascii_lowercase();
        if transport != "http" && transport != "sse" {
            continue;
        }
        let name = spec.name.trim();
        let Ok(lookup_id) = resolve_extra_mcp_vault_lookup_id(spec, name) else {
            continue;
        };
        if tokens.contains_key(&lookup_id) {
            continue;
        }
        if let Some(secret) = lookup_extra_mcp_vault_bearer_token(&lookup_id).await {
            tokens.insert(lookup_id, secret);
        }
    }
    tokens
}

#[cfg(test)]
#[allow(clippy::too_many_arguments)]
pub(crate) async fn new_session_on_container_with_extra_mcp(
    state: &AntigravityAcpState,
    container: &Arc<SlotConnectionContainer<ActiveAcpConnection>>,
    mcp_source: &dyn McpAttachmentSource,
    event_target: &AcpEventTarget,
    trimmed_cwd: String,
    attach_local_mcp: Option<bool>,
    resolved_profile: crate::mcp_server::ToolProfile,
    allow_full_legacy: bool,
    parent_code_repo_warning: Option<String>,
    extra_mcp_servers: Option<Vec<AcpExtraMcpServerSpec>>,
) -> Result<AcpSessionResult, String> {
    new_session_on_container_with_options(
        state,
        container,
        mcp_source,
        event_target,
        trimmed_cwd,
        attach_local_mcp,
        resolved_profile,
        allow_full_legacy,
        parent_code_repo_warning,
        extra_mcp_servers,
        Vec::new(),
    )
    .await
}

#[allow(clippy::too_many_arguments)]
pub(crate) async fn new_session_on_container_with_options(
    state: &AntigravityAcpState,
    container: &Arc<SlotConnectionContainer<ActiveAcpConnection>>,
    mcp_source: &dyn McpAttachmentSource,
    event_target: &AcpEventTarget,
    trimmed_cwd: String,
    attach_local_mcp: Option<bool>,
    resolved_profile: crate::mcp_server::ToolProfile,
    allow_full_legacy: bool,
    parent_code_repo_warning: Option<String>,
    extra_mcp_servers: Option<Vec<AcpExtraMcpServerSpec>>,
    explicit_additional_dirs: Vec<String>,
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

    let (mut plan, effective_mcp_scope, read_only) = resolve_session_mcp_plan(
        mcp_source,
        target_slot,
        attach_local_mcp,
        prepared.http_mcp_enabled,
        prepared.supports_http_mcp,
        resolved_profile,
    )
    .await;

    let extra_specs = extra_mcp_servers.unwrap_or_default();
    let vault_tokens = resolve_extra_mcp_vault_tokens(
        &extra_specs,
        target_slot,
        prepared.http_mcp_enabled,
        prepared.supports_http_mcp,
    )
    .await;
    let (extra_values, attached_extra_mcp_names) =
        build_validated_extra_mcp_servers_with_vault_tokens(
            Some(&extra_specs),
            target_slot,
            prepared.http_mcp_enabled,
            prepared.supports_http_mcp,
            &vault_tokens,
            Some(std::path::Path::new(&trimmed_cwd)),
        )?;
    drop(vault_tokens);
    plan.mcp_servers.extend(extra_values);

    let effective_additional_dirs = if !explicit_additional_dirs.is_empty() {
        explicit_additional_dirs
    } else {
        prepared.conn_additional_dirs.clone()
    };
    let mut rpc_params = json!({
        "cwd": trimmed_cwd,
        "mcpServers": plan.mcp_servers,
    });
    if !effective_additional_dirs.is_empty() {
        if let Some(obj) = rpc_params.as_object_mut() {
            obj.insert(
                "additionalDirectories".to_string(),
                json!(effective_additional_dirs),
            );
        }
    }

    let raw_result = send_rpc_request(
        &prepared.stdin,
        &prepared.pending_rpc,
        prepared.rpc_id,
        "session/new",
        rpc_params,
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
        .ok_or_msg("ACP session/new response missing sessionId")?
        .to_string();

    let config_options = sanitized_raw_result
        .get("configOptions")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let current_mode = extract_initial_mode(&sanitized_raw_result);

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
        extra_specs,
        attached_extra_mcp_names,
        current_mode,
        effective_additional_dirs,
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
    additional_dirs: &[String],
) -> Result<(String, Vec<Value>, Value), String> {
    let mut params = json!({
        "sessionId": session_id,
        "cwd": cwd,
        "mcpServers": mcp_servers,
    });
    if !additional_dirs.is_empty() {
        if let Some(obj) = params.as_object_mut() {
            obj.insert("additionalDirectories".to_string(), json!(additional_dirs));
        }
    }
    let raw_result = send_rpc_request(
        stdin,
        pending_rpc,
        id,
        "session/load",
        params,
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

#[cfg(test)]
#[allow(clippy::too_many_arguments)]
pub(crate) async fn load_session_on_container(
    state: &AntigravityAcpState,
    container: &Arc<SlotConnectionContainer<ActiveAcpConnection>>,
    mcp_source: &dyn McpAttachmentSource,
    event_target: &AcpEventTarget,
    session_id: String,
    cwd: String,
    attach_local_mcp: Option<bool>,
    mcp_profile: Option<String>,
    allow_full_legacy: bool,
) -> Result<AcpSessionResult, String> {
    load_session_on_container_with_extra_mcp(
        state,
        container,
        mcp_source,
        event_target,
        session_id,
        cwd,
        attach_local_mcp,
        mcp_profile,
        allow_full_legacy,
        None,
    )
    .await
}

#[cfg(test)]
#[allow(clippy::too_many_arguments)]
pub(crate) async fn load_session_on_container_with_extra_mcp(
    state: &AntigravityAcpState,
    container: &Arc<SlotConnectionContainer<ActiveAcpConnection>>,
    mcp_source: &dyn McpAttachmentSource,
    event_target: &AcpEventTarget,
    session_id: String,
    cwd: String,
    attach_local_mcp: Option<bool>,
    mcp_profile: Option<String>,
    allow_full_legacy: bool,
    extra_mcp_servers: Option<Vec<AcpExtraMcpServerSpec>>,
) -> Result<AcpSessionResult, String> {
    load_session_on_container_with_options(
        state,
        container,
        mcp_source,
        event_target,
        session_id,
        cwd,
        attach_local_mcp,
        mcp_profile,
        allow_full_legacy,
        extra_mcp_servers,
        Vec::new(),
    )
    .await
}

#[allow(clippy::too_many_arguments)]
pub(crate) async fn load_session_on_container_with_options(
    state: &AntigravityAcpState,
    container: &Arc<SlotConnectionContainer<ActiveAcpConnection>>,
    mcp_source: &dyn McpAttachmentSource,
    event_target: &AcpEventTarget,
    session_id: String,
    cwd: String,
    attach_local_mcp: Option<bool>,
    mcp_profile: Option<String>,
    allow_full_legacy: bool,
    extra_mcp_servers: Option<Vec<AcpExtraMcpServerSpec>>,
    explicit_additional_dirs: Vec<String>,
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
    let parent_code_repo_warning = crate::panic_guard::run_guarded_blocking(
        "antigravity_acp_load_session_cwd",
        move || {
            let meta = std::fs::metadata(&check_cwd).ctx_fmt(format_args!(
                "Invalid session workspace directory (cannot access `{trimmed_cwd_for_err}`)"
            ))?;
            if !meta.is_dir() {
                return Err(format!(
                    "Invalid session workspace directory (must be an existing absolute path): {trimmed_cwd_for_err}"
                ));
            }
            Ok::<Option<String>, String>(detect_parent_code_repo_warning(&check_cwd))
        },
    )
    .await?;

    let prepared = prepare_slot_session_reset_inner(
        container,
        target_slot,
        event_target,
        true,
        "load session into ACP slot",
        Some(trimmed_sid.as_str()),
    )
    .await?;

    let (mut plan, effective_mcp_scope, read_only) = resolve_session_mcp_plan(
        mcp_source,
        target_slot,
        attach_local_mcp,
        prepared.http_mcp_enabled,
        prepared.supports_http_mcp,
        resolved_profile,
    )
    .await;

    let extra_specs = extra_mcp_servers.unwrap_or_default();
    let vault_tokens = resolve_extra_mcp_vault_tokens(
        &extra_specs,
        target_slot,
        prepared.http_mcp_enabled,
        prepared.supports_http_mcp,
    )
    .await;
    let (extra_values, attached_extra_mcp_names) =
        build_validated_extra_mcp_servers_with_vault_tokens(
            Some(&extra_specs),
            target_slot,
            prepared.http_mcp_enabled,
            prepared.supports_http_mcp,
            &vault_tokens,
            Some(std::path::Path::new(&trimmed_cwd)),
        )?;
    drop(vault_tokens);
    plan.mcp_servers.extend(extra_values);

    let effective_additional_dirs = if !explicit_additional_dirs.is_empty() {
        explicit_additional_dirs
    } else {
        prepared.conn_additional_dirs.clone()
    };

    let _replay_guard = container.runtime.enter_session_load_replay();
    let (effective_session_id, config_options, sanitized_raw_result) = perform_session_load_rpc(
        &prepared.stdin,
        &prepared.pending_rpc,
        prepared.rpc_id,
        &trimmed_sid,
        &trimmed_cwd,
        plan.mcp_servers.clone(),
        &effective_additional_dirs,
    )
    .await?;
    drop(_replay_guard);
    let current_mode = extract_initial_mode(&sanitized_raw_result);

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
        extra_specs,
        attached_extra_mcp_names,
        current_mode,
        effective_additional_dirs,
        sanitized_raw_result,
        "ACP connection superseded or closed during session/load",
    )
    .await
}

#[cfg(test)]
#[path = "antigravity_acp_session_tests.rs"]
mod w28_coverage_tests;

#[cfg(test)]
#[path = "antigravity_acp_session_w3c5_tests.rs"]
mod w3c5_tests;
