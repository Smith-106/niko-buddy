// Copyright (c) 2026 Niko Buddy Contributors. MIT License.
// SPDX-License-Identifier: MIT

//! Official Google Antigravity Agent Client Protocol (ACP v1) stdio client.
//!
//! Architecture & Google Terms of Service compliance invariants (§6, updated 2026-11-30):
//! 1. Launches ONLY the unmodified official `agy` binary with `["acp"]`
//!    (and `--process-per-session` only when attaching a local HTTP MCP server),
//!    as explicitly permitted for third-party UI wrappers under §6 and documented
//!    at https://antigravity.google/docs/ide/extensions/acp.
//! 2. NEVER passes `--dangerously-skip-permissions` or `--override_user_agent_name`.
//! 3. ALWAYS advertises honest `clientInfo` (`name: "niko-buddy"`,
//!    `version: env!("CARGO_PKG_VERSION")`) — never spoofs Zed, JetBrains, Xcode,
//!    or Android Studio.
//! 4. NEVER reads, extracts, stores, or proxies Google OAuth tokens, NEVER acts as
//!    a raw model proxy for an external agent loop (§6(b)), and NEVER pools/resells
//!    individual entitlements (§6(c)); authentication is handled natively by `agy acp`.
//! 5. NEVER auto-approves `session/request_permission` — every permission prompt is
//!    forwarded to the user UI and waits for explicit Allow / Deny or Cancel.
//! 6. Owns a Windows JobObject (`ProcessTree`) and shuts down cleanly on
//!    `RunEvent::Exit`, leaving zero orphan child processes.

use std::path::{Path, PathBuf};
use std::sync::atomic::Ordering;
use std::sync::Arc;
use std::time::Duration;

use serde_json::{json, Value};
use tauri::{AppHandle, State};

use super::antigravity_acp_demux::{
    any_slot_connected, disconnect_inner, send_rpc_request, status_snapshot_from_state,
};
use super::antigravity_acp_guard::validate_permission_decision_against_draft_first;
use super::antigravity_acp_protocol::{
    build_permission_resolved_event, build_permission_response_result,
    detect_parent_code_repo_warning as proto_detect_parent_code_repo_warning,
    drain_session_permissions, resolve_acp_slot, resolve_live_slot_for_command,
    resolve_slot_mcp_profile_with_opt_in, resolve_spawn_cwd, rollback_permission_if_epoch,
    validate_prompt_inputs, write_jsonrpc_line,
};
use super::antigravity_acp_resilience::LogicalConnectConfig;
use super::antigravity_acp_sanitize::{append_stderr_tail, sanitize_rpc_payload};
use super::antigravity_acp_session::{
    ensure_slot_connected_for_session, find_container_for_session_or_slot,
    load_session_on_container_with_extra_mcp, new_session_on_container_with_extra_mcp,
    prompt_on_container, resolve_explicit_writer_slot, spawn_and_initialize_slot_connection,
    validate_session_workspace_cwd,
};
#[cfg(test)]
use super::antigravity_acp_session::{load_session_on_container, new_session_on_container};
use super::antigravity_acp_types::{
    emit_acp_event, AcpEventTarget, AcpExtraMcpServerSpec, PendingPermissionEntry,
    PendingPermissionMap, AUTHENTICATE_TIMEOUT_SECS, SESSION_OP_TIMEOUT_SECS,
};
use crate::mcp_server::McpServerHandle;

// Re-export crate-internal & runtime surface so internal callers (`lib.rs`,
// `antigravity_acp_resilience.rs`, `antigravity_subagent.rs`, `writer_plugin.rs`)
// preserve zero import changes after modular decomposition.
pub(crate) use super::antigravity_acp_protocol::{
    clean_display_path, detect_parent_code_repo_warning, merge_loopback_no_proxy,
};
pub(crate) use super::antigravity_acp_sanitize::redact_sensitive_text;
pub(crate) use super::antigravity_acp_types::{
    AcpPromptResult, AcpRoleSlot, AcpSessionResult, AcpStatusSnapshot, AntigravityAcpState,
};
#[cfg(test)]
use super::antigravity_acp_types::{AcpRpcError, DEFAULT_ACP_SLOT};

#[cfg(test)]
use super::antigravity_acp_resilience::clear_slot_exit_guard_if_epoch as clear_exit_guard_if_epoch;
#[cfg(test)]
use super::local_cli_config::ensure_cli_workspace_dir;
#[cfg(all(test, windows))]
use super::process_tree;
#[cfg(test)]
use super::process_tree::ProcessTree;
#[cfg(test)]
use super::{
    antigravity_acp_demux::*, antigravity_acp_protocol::*, antigravity_acp_resilience::*,
    antigravity_acp_sanitize::*, antigravity_acp_types::*,
};
#[cfg(test)]
use crate::mcp_server::session::SessionScope;
#[cfg(test)]
use crate::mcp_server::{LocalMcpBinding, ToolProfile};
#[cfg(test)]
use std::collections::{HashMap, HashSet, VecDeque};
#[cfg(test)]
use std::future::Future;
#[cfg(test)]
use std::pin::Pin;
#[cfg(test)]
use std::sync::atomic::{AtomicBool, AtomicU64};
#[cfg(test)]
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
#[cfg(test)]
use tokio::sync::{oneshot, Mutex};

#[tauri::command]
pub async fn antigravity_acp_status(
    state: State<'_, AntigravityAcpState>,
    mcp_handle: State<'_, McpServerHandle>,
) -> Result<AcpStatusSnapshot, String> {
    crate::panic_guard::run_guarded_async("antigravity_acp_status", async move {
        crate::app_lock::require_unlocked_async().await?;
        let current_binding = mcp_handle.running_binding_fingerprint().await;
        Ok(status_snapshot_from_state(&state, current_binding.as_ref()).await)
    })
    .await
}

#[tauri::command]
pub async fn antigravity_acp_connect(
    app: AppHandle,
    state: State<'_, AntigravityAcpState>,
    cwd: Option<String>,
    enable_http_mcp: Option<bool>,
    slot: Option<String>,
) -> Result<AcpStatusSnapshot, String> {
    crate::panic_guard::run_guarded_async("antigravity_acp_connect", async move {
        crate::app_lock::require_unlocked_async().await?;
        let target_slot = resolve_acp_slot(slot.as_deref(), AcpRoleSlot::Writer)?;
        let http_mcp = enable_http_mcp.unwrap_or(false);
        let effective_cwd = {
            #[cfg(test)]
            {
                if let Some(trimmed_cwd) = cwd.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
                    crate::fs_scope::assert_path(
                        Path::new(trimmed_cwd),
                        crate::fs_scope::Access::Read,
                    )?;
                }
                resolve_spawn_cwd(cwd.as_deref())?
            }
            #[cfg(not(test))]
            {
                let cwd_owned = cwd.clone();
                tokio::task::spawn_blocking(move || -> Result<PathBuf, String> {
                    if let Some(trimmed_cwd) = cwd_owned
                        .as_deref()
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                    {
                        crate::fs_scope::assert_path(
                            Path::new(trimmed_cwd),
                            crate::fs_scope::Access::Read,
                        )?;
                    }
                    resolve_spawn_cwd(cwd_owned.as_deref())
                })
                .await
                .map_err(|e| format!("Failed to validate ACP connect cwd: {e}"))??
            }
        };

        let (effective_cwd_str, parent_code_repo_warning) = spawn_and_initialize_slot_connection(
            &app,
            &state,
            target_slot,
            &effective_cwd,
            http_mcp,
        )
        .await?;

        state.set_active_slot(target_slot);
        state
            .pool
            .set_logical_connect_config(Some(LogicalConnectConfig {
                connect_cwd: Some(effective_cwd_str),
                connect_parent_code_repo_warning: parent_code_repo_warning,
                http_mcp_enabled: http_mcp,
            }));

        Ok(status_snapshot_from_state(&state, None).await)
    })
    .await
}

#[tauri::command]
pub async fn antigravity_acp_disconnect(
    app: AppHandle,
    state: State<'_, AntigravityAcpState>,
    slot: Option<String>,
) -> Result<(), String> {
    crate::panic_guard::run_guarded_async("antigravity_acp_disconnect", async move {
        crate::app_lock::require_unlocked_async().await?;
        let target_slot = match slot.as_deref() {
            Some(raw) => Some(resolve_acp_slot(Some(raw), AcpRoleSlot::Writer)?),
            None => None,
        };
        let target = AcpEventTarget::App(app);
        disconnect_inner(&state, target_slot, Some(&target)).await;
        Ok(())
    })
    .await
}

#[tauri::command]
pub async fn antigravity_acp_authenticate(
    state: State<'_, AntigravityAcpState>,
    method_id: String,
    slot: Option<String>,
) -> Result<Value, String> {
    crate::panic_guard::run_guarded_async("antigravity_acp_authenticate", async move {
        crate::app_lock::require_unlocked_async().await?;
        let trimmed = method_id.trim().to_string();
        if trimmed.is_empty() {
            return Err("Authentication methodId cannot be empty".to_string());
        }

        let explicit_slot = resolve_explicit_writer_slot(slot.as_deref())?;

        let candidate_slots: Vec<AcpRoleSlot> = if let Some(s) = explicit_slot {
            vec![s]
        } else {
            let active = state.active_slot();
            let mut order = vec![active];
            for s in AcpRoleSlot::ALL {
                if s != active {
                    order.push(s);
                }
            }
            order
        };

        let mut rpc_target = None;
        for s in candidate_slots {
            let guard = state.slot_container(s).conn.lock().await;
            if let Some(conn) = guard.as_ref() {
                rpc_target = Some((
                    Arc::clone(&conn.stdin),
                    Arc::clone(&conn.pending_rpc),
                    conn.next_id.fetch_add(1, Ordering::Relaxed),
                    Arc::clone(&conn.stderr_ring),
                ));
                break;
            }
        }

        let (stdin, pending_rpc, id, stderr_ring) =
            rpc_target.ok_or_else(|| "Antigravity ACP is not connected".to_string())?;

        match send_rpc_request(
            &stdin,
            &pending_rpc,
            id,
            "authenticate",
            json!({ "methodId": trimmed }),
            Duration::from_secs(AUTHENTICATE_TIMEOUT_SECS),
        )
        .await
        {
            Ok(res) => Ok(sanitize_rpc_payload(res)),
            Err(e) => Err(redact_sensitive_text(
                &append_stderr_tail(e.into_string(), &stderr_ring).await,
            )),
        }
    })
    .await
}

#[allow(clippy::too_many_arguments)]
#[tauri::command]
pub async fn antigravity_acp_new_session(
    app: AppHandle,
    state: State<'_, AntigravityAcpState>,
    mcp_handle: State<'_, McpServerHandle>,
    cwd: String,
    attach_local_mcp: Option<bool>,
    mcp_profile: Option<String>,
    slot: Option<String>,
    allow_full_legacy: Option<bool>,
    extra_mcp_servers: Option<Vec<AcpExtraMcpServerSpec>>,
) -> Result<AcpSessionResult, String> {
    crate::panic_guard::run_guarded_async("antigravity_acp_new_session", async move {
        crate::app_lock::require_unlocked_async().await?;
        // Validate explicit slot & profile strictly BEFORE spawning processes, locking connection, or issuing RPC.
        let target_slot =
            resolve_explicit_writer_slot(slot.as_deref())?.unwrap_or_else(|| state.active_slot());
        let allow_full_legacy = allow_full_legacy.unwrap_or(false);
        let resolved_profile = resolve_slot_mcp_profile_with_opt_in(
            target_slot,
            mcp_profile.as_deref(),
            allow_full_legacy,
        )?;

        let (trimmed_cwd, parent_code_repo_warning) = {
            #[cfg(test)]
            {
                let trimmed_cwd = validate_session_workspace_cwd(&cwd)?;
                let warning_cwd = PathBuf::from(&trimmed_cwd);
                let warning = tokio::task::spawn_blocking(move || {
                    proto_detect_parent_code_repo_warning(&warning_cwd)
                })
                .await
                .unwrap_or(None);
                (trimmed_cwd, warning)
            }
            #[cfg(not(test))]
            {
                let cwd_owned = cwd.clone();
                tokio::task::spawn_blocking(move || -> Result<(String, Option<String>), String> {
                    let trimmed_cwd = validate_session_workspace_cwd(&cwd_owned)?;
                    let warning = proto_detect_parent_code_repo_warning(Path::new(&trimmed_cwd));
                    Ok((trimmed_cwd, warning))
                })
                .await
                .map_err(|e| format!("Failed to validate ACP session workspace: {e}"))??
            }
        };

        ensure_slot_connected_for_session(&app, &state, target_slot, &trimmed_cwd).await?;
        let container = state.slot_container(target_slot);
        let event_target = AcpEventTarget::App(app);

        new_session_on_container_with_extra_mcp(
            &state,
            container,
            &*mcp_handle,
            &event_target,
            trimmed_cwd,
            attach_local_mcp,
            resolved_profile,
            allow_full_legacy,
            parent_code_repo_warning,
            extra_mcp_servers,
        )
        .await
    })
    .await
}

#[allow(clippy::too_many_arguments)]
#[tauri::command]
pub async fn antigravity_acp_load_session(
    app: AppHandle,
    state: State<'_, AntigravityAcpState>,
    mcp_handle: State<'_, McpServerHandle>,
    session_id: String,
    cwd: String,
    attach_local_mcp: Option<bool>,
    mcp_profile: Option<String>,
    slot: Option<String>,
    allow_full_legacy: Option<bool>,
    extra_mcp_servers: Option<Vec<AcpExtraMcpServerSpec>>,
) -> Result<AcpSessionResult, String> {
    crate::panic_guard::run_guarded_async("antigravity_acp_load_session", async move {
        crate::app_lock::require_unlocked_async().await?;
        let target_slot =
            resolve_explicit_writer_slot(slot.as_deref())?.unwrap_or_else(|| state.active_slot());
        let allow_full_legacy = allow_full_legacy.unwrap_or(false);
        let _ = resolve_slot_mcp_profile_with_opt_in(
            target_slot,
            mcp_profile.as_deref(),
            allow_full_legacy,
        )?;
        let trimmed_sid = session_id.trim().to_string();
        if trimmed_sid.is_empty() {
            return Err("ACP sessionId cannot be empty".to_string());
        }
        let trimmed_cwd = {
            #[cfg(test)]
            {
                validate_session_workspace_cwd(&cwd)?
            }
            #[cfg(not(test))]
            {
                let cwd_owned = cwd.clone();
                tokio::task::spawn_blocking(move || validate_session_workspace_cwd(&cwd_owned))
                    .await
                    .map_err(|e| format!("Failed to validate ACP session workspace: {e}"))??
            }
        };

        ensure_slot_connected_for_session(&app, &state, target_slot, &trimmed_cwd).await?;
        let container = state.slot_container(target_slot);
        let event_target = AcpEventTarget::App(app);

        load_session_on_container_with_extra_mcp(
            &state,
            container,
            &*mcp_handle,
            &event_target,
            trimmed_sid,
            trimmed_cwd,
            attach_local_mcp,
            mcp_profile,
            allow_full_legacy,
            extra_mcp_servers,
        )
        .await
    })
    .await
}

#[allow(clippy::too_many_arguments)]
#[tauri::command]
pub async fn antigravity_acp_prompt(
    app: AppHandle,
    state: State<'_, AntigravityAcpState>,
    mcp_handle: State<'_, McpServerHandle>,
    session_id: String,
    text: String,
    context_title: Option<String>,
    context_text: Option<String>,
    slot: Option<String>,
) -> Result<AcpPromptResult, String> {
    crate::panic_guard::run_guarded_async("antigravity_acp_prompt", async move {
        crate::app_lock::require_unlocked_async().await?;
        if let Some(raw) = slot.as_deref() {
            let _ = resolve_acp_slot(Some(raw), AcpRoleSlot::Writer)?;
        }
        let (sid, prompt_text) =
            validate_prompt_inputs(&session_id, &text, context_text.as_deref())?;
        let (_, container) =
            find_container_for_session_or_slot(&state, &sid, slot.as_deref()).await?;
        let event_target = AcpEventTarget::App(app);

        prompt_on_container(
            &state,
            container,
            &*mcp_handle,
            &event_target,
            sid,
            prompt_text,
            context_title,
            context_text,
        )
        .await
    })
    .await
}

#[tauri::command]
pub async fn antigravity_acp_cancel(
    app: AppHandle,
    state: State<'_, AntigravityAcpState>,
    session_id: String,
    slot: Option<String>,
) -> Result<(), String> {
    crate::panic_guard::run_guarded_async("antigravity_acp_cancel", async move {
        crate::app_lock::require_unlocked_async().await?;
        let explicit_slot = resolve_explicit_writer_slot(slot.as_deref())?;
        let sid = session_id.trim().to_string();
        if sid.is_empty() {
            return Ok(());
        }

        let target_tuple = if let Some(target_slot) = explicit_slot {
            let container = state.slot_container(target_slot);
            let guard = container.conn.lock().await;
            let Some(conn) = guard.as_ref() else {
                return Ok(());
            };
            let slot_sess = resolve_live_slot_for_command(
                &conn.slots,
                target_slot,
                &sid,
                Some(target_slot.as_str()),
            )?;
            Some((
                Arc::clone(&conn.stdin),
                Arc::clone(&conn.pending_permissions),
                Some(slot_sess.slot.as_str().to_string()),
            ))
        } else {
            let active_slot = state.active_slot();
            let mut order = vec![active_slot];
            for s in AcpRoleSlot::ALL {
                if s != active_slot {
                    order.push(s);
                }
            }
            let mut matched = None;
            for s in order {
                let guard = state.slot_container(s).conn.lock().await;
                if let Some(conn) = guard.as_ref() {
                    if let Some(found_sess) = conn.find_slot_by_session_id(&sid) {
                        matched = Some((
                            Arc::clone(&conn.stdin),
                            Arc::clone(&conn.pending_permissions),
                            Some(found_sess.slot.as_str().to_string()),
                        ));
                        break;
                    }
                }
            }
            if matched.is_none() {
                log::warn!(
                    "[antigravity-acp] cancel ignored: session `{sid}` does not match any live slot"
                );
            }
            matched
        };

        let Some((stdin, pending_perms, resolved_slot_name)) = target_tuple else {
            return Ok(());
        };

        // Cancel ONLY outstanding permission prompts belonging to `sid` (never touching other live slots).
        let drained = drain_session_permissions(&pending_perms, &stdin, &sid).await;
        for item in drained {
            emit_acp_event(
                &app,
                build_permission_resolved_event(
                    &item.request_id,
                    None,
                    Some(item.session_id.as_str()),
                    item.slot.as_deref().or(resolved_slot_name.as_deref()),
                ),
            );
        }

        let notification = json!({
            "jsonrpc": "2.0",
            "method": "session/cancel",
            "params": { "sessionId": sid },
        });
        write_jsonrpc_line(&stdin, &notification).await
    })
    .await
}

#[tauri::command]
pub async fn antigravity_acp_set_config_option(
    state: State<'_, AntigravityAcpState>,
    session_id: String,
    config_id: String,
    value: String,
    slot: Option<String>,
) -> Result<Value, String> {
    crate::panic_guard::run_guarded_async("antigravity_acp_set_config_option", async move {
        crate::app_lock::require_unlocked_async().await?;
        if let Some(raw) = slot.as_deref() {
            let _ = resolve_acp_slot(Some(raw), AcpRoleSlot::Writer)?;
        }
        let trimmed_sid = session_id.trim().to_string();
        let (_, container) =
            find_container_for_session_or_slot(&state, &trimmed_sid, slot.as_deref()).await?;

        let (my_epoch, stdin, pending_rpc, id) = {
            let guard = container.conn.lock().await;
            let conn = guard
                .as_ref()
                .ok_or_else(|| "Antigravity ACP is not connected".to_string())?;
            (
                conn.epoch,
                Arc::clone(&conn.stdin),
                Arc::clone(&conn.pending_rpc),
                conn.next_id.fetch_add(1, Ordering::Relaxed),
            )
        };

        let raw_res = send_rpc_request(
            &stdin,
            &pending_rpc,
            id,
            "session/set_config_option",
            json!({
                "sessionId": trimmed_sid,
                "configId": config_id.trim(),
                "value": value.trim(),
            }),
            Duration::from_secs(SESSION_OP_TIMEOUT_SECS),
        )
        .await
        .map_err(|e| redact_sensitive_text(&e.into_string()))?;

        let res = sanitize_rpc_payload(raw_res);

        if let Some(opts) = res.get("configOptions").and_then(Value::as_array) {
            if let Some(active) = container.conn.lock().await.as_mut() {
                if active.epoch == my_epoch {
                    if let Some(slot_sess) = active.find_slot_mut_by_session_id(&trimmed_sid) {
                        slot_sess.config_options = opts.clone();
                    }
                }
            }
        }

        Ok(res)
    })
    .await
}

/// 从 `pending_permissions` 中按类型化 `rpc_id_key` 精确摘取待确认权限条目。
///
/// 1. 优先精确匹配 `request_id`（保留 `"s: 1 "` 等含首尾空白的字符串 JSON-RPC id 原样）。
/// 2. 若包含额外首尾空白再退回 trim 精确匹配。
/// 3. 兼容仅传入未加前缀原始请求 ID 的外部调用方：仅当 `n:<raw>` / `s:<raw>` 存在唯一无歧义匹配时放行；
///    若同值数值键与字符串键同时存在，fail-closed 返回 `None` 拒绝猜测。
async fn take_pending_permission_entry(
    pending_permissions: &PendingPermissionMap,
    request_id: &str,
) -> Option<(String, PendingPermissionEntry)> {
    let mut guard = pending_permissions.lock().await;
    if let Some(entry) = guard.remove(request_id) {
        return Some((request_id.to_string(), entry));
    }
    let trimmed = request_id.trim();
    if trimmed != request_id {
        if let Some(entry) = guard.remove(trimmed) {
            return Some((trimmed.to_string(), entry));
        }
    }
    if !trimmed.is_empty()
        && !trimmed.starts_with("n:")
        && !trimmed.starts_with("s:")
        && !trimmed.starts_with("b:")
        && !trimmed.starts_with("j:")
    {
        let num_key = format!("n:{trimmed}");
        let str_key = format!("s:{trimmed}");
        let has_num = guard.contains_key(&num_key);
        let has_str = guard.contains_key(&str_key);
        if has_num ^ has_str {
            let matched_key = if has_num { num_key } else { str_key };
            if let Some(entry) = guard.remove(&matched_key) {
                return Some((matched_key, entry));
            }
        }
    }
    None
}

#[tauri::command]
pub async fn antigravity_acp_respond_permission(
    app: AppHandle,
    state: State<'_, AntigravityAcpState>,
    request_id: String,
    option_id: Option<String>,
    confirm_high_risk_override: Option<bool>,
) -> Result<(), String> {
    crate::panic_guard::run_guarded_async("antigravity_acp_respond_permission", async move {
        crate::app_lock::require_unlocked_async().await?;

        let mut any_connected = false;
        let mut matched = None;
        for slot in AcpRoleSlot::ALL {
            let container = state.slot_container(slot);
            let guard = container.conn.lock().await;
            if let Some(conn) = guard.as_ref() {
                any_connected = true;
                if let Some((matched_key, entry)) =
                    take_pending_permission_entry(&conn.pending_permissions, &request_id).await
                {
                    matched = Some((
                        container,
                        conn.epoch,
                        Arc::clone(&conn.stdin),
                        Arc::clone(&conn.pending_permissions),
                        matched_key,
                        entry,
                    ));
                    break;
                }
            }
        }

        let Some((container, my_epoch, stdin, pending_perms, req_key, entry)) = matched else {
            if !any_connected {
                return Err("Antigravity ACP is not connected".to_string());
            }
            let display_id = request_id.trim();
            return Err(format!(
                "No pending ACP permission request with id `{display_id}`"
            ));
        };

        // Rust-side Draft-first hard guard: never allow `allow_always` on protected formal paths
        // or `.novel/status.json`, and require explicit two-step override for one-shot Allow.
        if let Err(guard_err) = validate_permission_decision_against_draft_first(
            &entry.info,
            option_id.as_deref(),
            confirm_high_risk_override.unwrap_or(false),
        ) {
            rollback_permission_if_epoch(
                &container.conn_epoch,
                &pending_perms,
                my_epoch,
                req_key,
                entry,
            )
            .await;
            return Err(guard_err);
        }

        let resolved_session_id = entry.info.session_id.clone();
        let mut resolved_slot = entry.info.slot.clone();

        let reply = json!({
            "jsonrpc": "2.0",
            "id": entry.rpc_id.clone(),
            "result": build_permission_response_result(option_id.as_deref()),
        });
        if let Err(err) = write_jsonrpc_line(&stdin, &reply).await {
            rollback_permission_if_epoch(
                &container.conn_epoch,
                &pending_perms,
                my_epoch,
                req_key,
                entry,
            )
            .await;
            return Err(err);
        }

        if resolved_slot.is_none() && !resolved_session_id.is_empty() {
            let guard = container.conn.lock().await;
            if let Some(conn) = guard.as_ref().filter(|c| c.epoch == my_epoch) {
                resolved_slot = conn
                    .find_slot_by_session_id(&resolved_session_id)
                    .map(|s| s.slot.as_str().to_string());
            }
            if resolved_slot.is_none() {
                resolved_slot = Some(container.slot.as_str().to_string());
            }
        }

        emit_acp_event(
            &app,
            build_permission_resolved_event(
                &req_key,
                option_id.as_deref(),
                Some(resolved_session_id.as_str()),
                resolved_slot.as_deref(),
            ),
        );
        Ok(())
    })
    .await
}

#[tauri::command]
pub async fn antigravity_acp_switch_slot(
    state: State<'_, AntigravityAcpState>,
    mcp_handle: State<'_, McpServerHandle>,
    slot: String,
) -> Result<AcpStatusSnapshot, String> {
    crate::panic_guard::run_guarded_async("antigravity_acp_switch_slot", async move {
        crate::app_lock::require_unlocked_async().await?;
        let target_slot = resolve_acp_slot(Some(slot.as_str()), AcpRoleSlot::Writer)?;
        if !any_slot_connected(&state).await && state.pool.logical_connect_config().is_none() {
            return Err("Antigravity ACP is not connected".to_string());
        }
        state.set_active_slot(target_slot);
        let current_binding = mcp_handle.running_binding_fingerprint().await;
        Ok(status_snapshot_from_state(&state, current_binding.as_ref()).await)
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn build_acp_args_never_bypasses_permissions_or_spoofs_user_agent() {
        for enable_http in [false, true] {
            let args = build_acp_args(enable_http);
            assert_eq!(args[0], "acp");
            assert!(
                !args
                    .iter()
                    .any(|a| a.contains("dangerously-skip-permissions")
                        || a.contains("override_user_agent_name")
                        || a.contains("--yolo")),
                "ACP args must remain strictly compliant: {args:?}"
            );
        }
        assert_eq!(build_acp_args(false), vec!["acp"]);
        assert_eq!(build_acp_args(true), vec!["acp", "--process-per-session"]);
    }

    #[test]
    fn initialize_params_use_honest_niko_buddy_client_info() {
        let params = build_initialize_params();
        assert_eq!(params["protocolVersion"], 1);
        let name = params["clientInfo"]["name"].as_str().unwrap();
        assert_eq!(name, "niko-buddy");
        for forbidden in ["zed", "jetbrains", "intellij", "xcode", "android"] {
            assert!(
                !name.to_ascii_lowercase().contains(forbidden),
                "clientInfo must never spoof whitelisted IDE `{forbidden}`"
            );
        }
        assert!(!params["clientInfo"]["version"].as_str().unwrap().is_empty());
    }

    #[test]
    fn permission_response_maps_selected_and_cancelled_outcomes() {
        let selected = build_permission_response_result(Some("allow_once"));
        assert_eq!(selected["outcome"]["outcome"], "selected");
        assert_eq!(selected["outcome"]["optionId"], "allow_once");

        let cancelled_none = build_permission_response_result(None);
        assert_eq!(cancelled_none["outcome"]["outcome"], "cancelled");

        let cancelled_blank = build_permission_response_result(Some("   "));
        assert_eq!(cancelled_blank["outcome"]["outcome"], "cancelled");
    }

    #[test]
    fn parse_permission_request_extracts_title_and_options() {
        let params = json!({
            "sessionId": "sess-1",
            "title": "Edit chapter-01.md",
            "options": [
                { "optionId": "allow_once", "name": "Allow once", "kind": "allow_once" },
                { "optionId": "reject_once", "name": "Reject", "kind": "reject_once" }
            ]
        });
        let parsed = parse_permission_request("42".to_string(), &params);
        assert_eq!(parsed.request_id, "42");
        assert_eq!(parsed.session_id, "sess-1");
        assert_eq!(parsed.title, "Edit chapter-01.md");
        assert_eq!(parsed.options.len(), 2);
        assert_eq!(parsed.options[0].option_id, "allow_once");
        assert_eq!(parsed.options[1].name, "Reject");
    }

    #[test]
    fn stop_sync_recovers_from_poisoned_exit_guard_without_deadlocking() {
        let state = Arc::new(AntigravityAcpState::default());
        for slot in AcpRoleSlot::ALL {
            let poison_target = Arc::clone(&state.slot_container(slot).exit_guard);
            let _ = std::thread::spawn(move || {
                let _guard = poison_target.lock().unwrap();
                panic!("intentional poison to verify Rust 2021 stop_sync safety");
            })
            .join();
            assert!(state.slot_container(slot).exit_guard.is_poisoned());
        }

        let (tx, rx) = std::sync::mpsc::channel();
        let state_for_stop = Arc::clone(&state);
        std::thread::spawn(move || {
            state_for_stop.stop_sync();
            let _ = tx.send(());
        });
        rx.recv_timeout(Duration::from_secs(2))
            .expect("stop_sync must never deadlock on poisoned slot exit_guards");
    }

    #[test]
    fn extract_rpc_error_ignores_null_error_field() {
        assert!(extract_rpc_error(&json!({ "id": 1, "result": {}, "error": null })).is_none());
        assert!(extract_rpc_error(&json!({ "id": 1, "result": {} })).is_none());
        let err = extract_rpc_error(&json!({
            "id": 1,
            "error": { "code": -32000, "message": "Authentication required" }
        }))
        .expect("real error must parse");
        assert_eq!(err.code, -32000);
        assert_eq!(err.message, "Authentication required");
    }

    #[test]
    fn clear_exit_guard_if_epoch_preserves_newer_epoch_entries() {
        // On non-Windows ProcessTree is a unit struct; on Windows attach_pid on a live child
        // or test epoch fencing via clear_exit_guard_if_epoch on None/Some.
        let guard: std::sync::Mutex<Option<(u64, ProcessTree)>> = std::sync::Mutex::new(None);
        clear_exit_guard_if_epoch(&guard, 1);
        assert!(guard.lock().unwrap().is_none());

        #[cfg(windows)]
        {
            let mut child = std::process::Command::new("cmd")
                .args(["/c", "ping", "-n", "15", "127.0.0.1"])
                .stdout(std::process::Stdio::null())
                .stderr(std::process::Stdio::null())
                .spawn()
                .expect("spawn dummy child");
            if let Some(tree) = process_tree::attach_pid(child.id()) {
                *guard.lock().unwrap() = Some((2, tree));
                // Stale epoch 1 must NOT clear epoch 2's ProcessTree.
                clear_exit_guard_if_epoch(&guard, 1);
                assert!(guard.lock().unwrap().is_some());
                // Matching epoch 2 clears and terminates the tree.
                clear_exit_guard_if_epoch(&guard, 2);
                assert!(guard.lock().unwrap().is_none());
            }
            let _ = child.kill();
            let _ = child.wait();
        }
    }

    #[test]
    fn merge_loopback_no_proxy_includes_all_loopbacks_without_duplicates() {
        assert_eq!(merge_loopback_no_proxy(None), "127.0.0.1,localhost,::1");
        assert_eq!(
            merge_loopback_no_proxy(Some(" , , ")),
            "127.0.0.1,localhost,::1"
        );
        assert_eq!(
            merge_loopback_no_proxy(Some("example.com, LOCALHOST, 127.0.0.1, example.com")),
            "example.com,LOCALHOST,127.0.0.1,::1"
        );
        let merged = merge_loopback_no_proxy(Some("127.0.0.1,localhost,::1,.internal"));
        let parts: Vec<&str> = merged.split(',').collect();
        assert_eq!(parts, vec!["127.0.0.1", "localhost", "::1", ".internal"]);
    }

    #[test]
    fn resolve_spawn_cwd_fails_closed_for_empty_relative_or_non_dir() {
        let workspace = ensure_cli_workspace_dir().expect("cli workspace dir");
        assert_eq!(resolve_spawn_cwd(None).unwrap(), workspace);
        assert_eq!(resolve_spawn_cwd(Some("")).unwrap(), workspace);
        assert_eq!(resolve_spawn_cwd(Some("   ")).unwrap(), workspace);
        assert!(resolve_spawn_cwd(Some("relative/path")).is_err());

        let temp_dir =
            std::env::temp_dir().join(format!("niko-acp-cwd-test-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&temp_dir).unwrap();
        let file_path = temp_dir.join("not-a-dir.txt");
        std::fs::write(&file_path, b"hi").unwrap();

        assert_eq!(
            resolve_spawn_cwd(Some(&temp_dir.to_string_lossy())).unwrap(),
            temp_dir
        );
        assert!(resolve_spawn_cwd(Some(&file_path.to_string_lossy())).is_err());
        assert!(resolve_spawn_cwd(Some(&temp_dir.join("missing").to_string_lossy())).is_err());

        let _ = std::fs::remove_dir_all(&temp_dir);
    }

    #[test]
    fn redact_bearer_tokens_handles_case_json_and_idempotency() {
        assert_eq!(
            redact_bearer_tokens("Authorization: Bearer secret_abc123.xyz"),
            "Authorization: Bearer [REDACTED]"
        );
        assert_eq!(
            redact_bearer_tokens(r#"{"value":"bearer tok-1","alt":"BEARER   tok_2"}"#),
            r#"{"value":"Bearer [REDACTED]","alt":"Bearer [REDACTED]"}"#
        );
        // Word boundary: should not alter unrelated words ending in "bearer".
        assert_eq!(
            redact_bearer_tokens("torchbearer token123"),
            "torchbearer token123"
        );
        // Idempotent when called repeatedly.
        let once = redact_bearer_tokens("Header: Bearer super-secret");
        assert_eq!(redact_bearer_tokens(&once), once);
        // Multi-byte UTF-8 safe.
        assert_eq!(
            redact_bearer_tokens("认证失败 Bearer 秘钥_abc 结束"),
            "认证失败 Bearer [REDACTED] 结束"
        );
        // 零分配快速路径：普通正文不应分配新 String。
        assert!(matches!(
            redact_sensitive_text_cow("第一章 晨雾散去，普通对话正文不含任何凭据或 URL。"),
            std::borrow::Cow::Borrowed(_)
        ));
    }

    #[tokio::test]
    async fn read_bounded_line_caps_memory_drains_overflow_and_continues() {
        let input = format!("first\r\n{}\nthird", "x".repeat(50));
        let mut reader = BufReader::with_capacity(8, input.as_bytes());

        let l1 = read_bounded_line(&mut reader, 16).await.unwrap();
        assert_eq!(l1.as_deref(), Some("first"));

        let l2 = read_bounded_line(&mut reader, 16).await.unwrap();
        assert_eq!(
            l2.as_deref(),
            Some(format!("{} ...[truncated]", "x".repeat(16)).as_str())
        );

        let l3 = read_bounded_line(&mut reader, 16).await.unwrap();
        assert_eq!(l3.as_deref(), Some("third"));

        let l4 = read_bounded_line(&mut reader, 16).await.unwrap();
        assert_eq!(l4, None);
    }

    #[tokio::test]
    async fn append_stderr_tail_appends_redacted_recent_lines() {
        let ring: StderrRing = Arc::new(Mutex::new(VecDeque::new()));
        assert_eq!(
            append_stderr_tail("[ACP -32098] closed".to_string(), &ring).await,
            "[ACP -32098] closed"
        );

        {
            let mut guard = ring.lock().await;
            for i in 0..12 {
                guard.push_back(redact_bearer_tokens(&format!("line {i} Bearer secret_{i}")));
            }
        }
        let enriched = append_stderr_tail("[ACP -32098] closed".to_string(), &ring).await;
        assert!(enriched.contains("[agy stderr]:"));
        assert!(!enriched.contains("secret_"));
        assert!(enriched.contains("line 11 Bearer [REDACTED]"));
        assert!(enriched.contains("line 4 Bearer [REDACTED]"));
        assert!(!enriched.contains("line 3 "));
    }

    #[test]
    fn extract_rpc_error_uses_non_auth_default_code_when_missing() {
        let missing_code = extract_rpc_error(&json!({
            "id": 2,
            "error": { "message": "Malformed error without code" }
        }))
        .expect("error without code must parse");
        assert_eq!(missing_code.code, -32096);
        assert_ne!(
            missing_code.code, -32000,
            "missing error code must never masquerade as ACP -32000 auth-required"
        );
        assert_eq!(missing_code.message, "Malformed error without code");
    }

    #[test]
    fn parse_permission_request_extracts_tool_kind_locations_and_redacted_summary() {
        let mut many_locations = Vec::new();
        many_locations.push(json!("wiki/chapters/ch-01.md"));
        many_locations.push(json!({ "path": "wiki/chapters/ch-02.md", "line": 42 }));
        many_locations.push(json!({ "path": "wiki/chapters/ch-03.md" }));
        for i in 0..40 {
            many_locations.push(json!({ "path": format!("file-{i}.md"), "line": i + 1 }));
        }
        let long_raw_input = json!({
            "command": format!("curl -H 'Authorization: Bearer secret_token_123' {}", "中".repeat(700))
        });
        let params = json!({
            "sessionId": "sess-9",
            "toolCall": {
                "title": "Run shell command",
                "kind": "execute",
                "locations": many_locations,
                "rawInput": long_raw_input
            },
            "options": [
                { "optionId": "allow_once", "name": "Allow once", "kind": "allow_once" }
            ]
        });

        let parsed = parse_permission_request("99".to_string(), &params);
        assert_eq!(parsed.title, "Run shell command");
        assert_eq!(parsed.tool_kind.as_deref(), Some("execute"));
        assert_eq!(parsed.locations.len(), MAX_PERMISSION_LOCATIONS);
        assert_eq!(parsed.locations[0], "wiki/chapters/ch-01.md");
        assert_eq!(parsed.locations[1], "wiki/chapters/ch-02.md:42");
        assert_eq!(parsed.locations[2], "wiki/chapters/ch-03.md");

        let summary = parsed.raw_input_summary.as_deref().expect("summary");
        assert!(!summary.contains("secret_token_123"));
        assert!(summary.contains("Bearer [REDACTED]"));
        assert!(summary.chars().count() <= MAX_RAW_INPUT_SUMMARY_CHARS);
        assert!(summary.ends_with("..."));

        // Fallback to top-level `params.locations` when `toolCall.locations` is absent.
        let fallback_params = json!({
            "sessionId": "sess-10",
            "locations": ["README.md", { "path": "Cargo.toml", "line": 7 }]
        });
        let fallback = parse_permission_request("100".to_string(), &fallback_params);
        assert_eq!(fallback.locations, vec!["README.md", "Cargo.toml:7"]);

        // CamelCase wire serialization & full Bearer/mcpServers redaction check.
        let serialized = serde_json::to_value(&parsed).expect("serialize permission");
        assert_eq!(serialized["toolKind"], "execute");
        assert!(serialized["rawInputSummary"].is_string());
        assert!(
            !serialized.to_string().contains("secret_token_123"),
            "serialized permission payload must never leak Bearer tokens to WebView"
        );

        let with_mcp = json!({
            "sessionId": "sess-11",
            "title": "Invoke tool with Authorization: Bearer leaked_title_token",
            "mcpServers": [{ "name": "niko-buddy", "headers": [{ "name": "Authorization", "value": "Bearer secret_mcp_tok" }] }],
            "toolCall": { "rawInput": { "auth": "Bearer leaked_raw_token" } }
        });
        let sanitized_perm = parse_permission_request("101".to_string(), &with_mcp);
        let sanitized_json = serde_json::to_value(&sanitized_perm).expect("serialize");
        let sanitized_str = sanitized_json.to_string();
        assert!(!sanitized_str.contains("leaked_title_token"));
        assert!(!sanitized_str.contains("secret_mcp_tok"));
        assert!(!sanitized_str.contains("leaked_raw_token"));
        assert!(sanitized_json["rawParams"].get("mcpServers").is_none());
    }

    #[test]
    fn extract_rpc_error_redacts_bearer_tokens_from_message() {
        let err = extract_rpc_error(&json!({
            "id": 2,
            "error": {
                "code": -32001,
                "message": "MCP HTTP failed: Authorization: Bearer super_secret_mcp_tok"
            }
        }))
        .expect("rpc error");
        assert_eq!(err.code, -32001);
        assert!(!err.message.contains("super_secret_mcp_tok"));
        assert!(err.message.contains("Bearer [REDACTED]"));
    }

    #[test]
    fn in_flight_prompt_guard_rejects_overlap_and_resets_on_drop() {
        let flag = Arc::new(AtomicBool::new(false));
        let guard = InFlightPromptGuard::try_acquire(Arc::clone(&flag)).expect("first acquire");
        assert!(flag.load(Ordering::Acquire));

        let overlap = InFlightPromptGuard::try_acquire(Arc::clone(&flag));
        assert!(overlap.is_err(), "overlapping prompt must be rejected");
        assert!(
            flag.load(Ordering::Acquire),
            "rejected overlap must not clear active flag"
        );

        drop(guard);
        assert!(!flag.load(Ordering::Acquire), "Drop must reset flag");

        let next = InFlightPromptGuard::try_acquire(Arc::clone(&flag));
        assert!(next.is_ok(), "next prompt must succeed after drop");
    }

    #[test]
    fn plan_local_mcp_attachment_covers_all_branches() {
        use crate::mcp_server::session::SessionScope;

        let make_binding = |port: u16, scope: SessionScope, fp: &str, gen: u64| LocalMcpBinding {
            port,
            scope,
            token_fingerprint: fp.to_string(),
            generation: gen,
        };

        // 1) attach != Some(true) -> skip_reason MUST be None, profile MUST be None
        for opt in [None, Some(false)] {
            let plan =
                plan_local_mcp_attachment(opt, false, Some(true), None, ToolProfile::WriterSub);
            assert!(!plan.attached_local_mcp);
            assert!(plan.mcp_servers.is_empty());
            assert_eq!(plan.local_mcp_scope, None);
            assert_eq!(plan.local_mcp_profile, None);
            assert_eq!(plan.local_mcp_skip_reason, None);
            assert_eq!(plan.attached_mcp_binding, None);
        }

        // 2) attach == Some(true), http_mcp_enabled == false
        let disabled = plan_local_mcp_attachment(
            Some(true),
            false,
            Some(true),
            Some((
                45871,
                "tok".into(),
                make_binding(45871, SessionScope::Read, "fp1", 1),
            )),
            ToolProfile::WriterSub,
        );
        assert!(!disabled.attached_local_mcp);
        assert_eq!(disabled.local_mcp_scope, None);
        assert_eq!(disabled.local_mcp_profile, None);
        assert_eq!(
            disabled.local_mcp_skip_reason.as_deref(),
            Some("http_mcp_disabled")
        );
        assert_eq!(disabled.attached_mcp_binding, None);

        // 3) attach == Some(true), http_mcp_enabled == true, supports_http_mcp == Some(false)
        let unsupported = plan_local_mcp_attachment(
            Some(true),
            true,
            Some(false),
            Some((
                45871,
                "tok".into(),
                make_binding(45871, SessionScope::Read, "fp1", 1),
            )),
            ToolProfile::WriterSub,
        );
        assert!(!unsupported.attached_local_mcp);
        assert!(unsupported.mcp_servers.is_empty());
        assert_eq!(unsupported.local_mcp_scope, None);
        assert_eq!(unsupported.local_mcp_profile, None);
        assert_eq!(
            unsupported.local_mcp_skip_reason.as_deref(),
            Some("agent_unsupported")
        );
        assert_eq!(unsupported.attached_mcp_binding, None);

        // 4) attach == Some(true), http_mcp_enabled == true, MCP server not running
        let not_running =
            plan_local_mcp_attachment(Some(true), true, Some(true), None, ToolProfile::WriterSub);
        assert!(!not_running.attached_local_mcp);
        assert_eq!(not_running.local_mcp_scope, None);
        assert_eq!(not_running.local_mcp_profile, None);
        assert_eq!(
            not_running.local_mcp_skip_reason.as_deref(),
            Some("mcp_server_not_running")
        );
        assert_eq!(not_running.attached_mcp_binding, None);

        // 5) attach == Some(true), http_mcp_enabled == true, supports_http_mcp == Some(true) or None (legacy), running
        for caps in [Some(true), None] {
            for profile in ToolProfile::ALL {
                let binding = make_binding(45871, SessionScope::Project, "fp_proj", 7);
                let attached = plan_local_mcp_attachment(
                    Some(true),
                    true,
                    caps,
                    Some((45871, "secret_tok".into(), binding.clone())),
                    profile,
                );
                assert!(attached.attached_local_mcp);
                assert_eq!(attached.local_mcp_scope.as_deref(), Some("project"));
                assert_eq!(
                    attached.local_mcp_profile.as_deref(),
                    Some(profile.as_str())
                );
                assert_eq!(attached.local_mcp_skip_reason, None);
                assert_eq!(attached.attached_mcp_binding, Some(binding));
                assert_eq!(attached.mcp_servers.len(), 1);
                assert_eq!(
                    attached.mcp_servers[0]["url"],
                    format!("http://127.0.0.1:45871/mcp?profile={}", profile.as_str())
                );
                assert_eq!(
                    attached.mcp_servers[0]["headers"],
                    json!([
                        { "name": "Authorization", "value": "Bearer secret_tok" },
                        { "name": "X-Niko-Profile", "value": profile.as_str() }
                    ])
                );
            }
        }
    }

    #[test]
    fn sanitize_session_raw_result_strips_mcp_servers_and_redacts_bearer_recursively() {
        let raw = json!({
            "sessionId": "sess-1",
            "mcpServers": [
                { "name": "niko-buddy", "headers": [{ "name": "Authorization", "value": "Bearer leak_1" }] }
            ],
            "nested": {
                "mcp_servers": [{ "token": "Bearer leak_2" }],
                "debug": "sent Authorization: Bearer leak_3",
                "items": ["ok", "bearer leak_4"]
            },
            "configOptions": [{ "id": "model", "value": "gemini" }]
        });
        let clean = sanitize_session_raw_result(raw);
        assert!(clean.get("mcpServers").is_none());
        assert!(clean["nested"].get("mcp_servers").is_none());
        assert_eq!(
            clean["nested"]["debug"],
            "sent Authorization: Bearer [REDACTED]"
        );
        assert_eq!(clean["nested"]["items"][1], "Bearer [REDACTED]");
        assert_eq!(clean["sessionId"], "sess-1");
        let serialized = clean.to_string();
        assert!(!serialized.contains("leak_"));
    }

    #[test]
    fn parse_prompt_result_and_contract_structs_serialize_camel_case() {
        let r1 = parse_prompt_result(json!({
            "stopReason": "end_turn",
            "usage": { "inputTokens": 120, "outputTokens": 45 }
        }));
        assert_eq!(r1.stop_reason.as_deref(), Some("end_turn"));
        assert_eq!(
            r1.usage,
            Some(json!({ "inputTokens": 120, "outputTokens": 45 }))
        );
        let v1 = serde_json::to_value(&r1).unwrap();
        assert_eq!(v1["stopReason"], "end_turn");
        assert_eq!(v1["usage"]["outputTokens"], 45);
        assert!(v1["rawResult"].is_object());

        let r2 = parse_prompt_result(json!({ "stop_reason": "cancelled", "usage": null }));
        assert_eq!(r2.stop_reason.as_deref(), Some("cancelled"));
        assert_eq!(r2.usage, None);

        let snap = serde_json::to_value(AcpStatusSnapshot::default()).unwrap();
        assert_eq!(snap["attachedLocalMcp"], false);
        assert_eq!(snap["localMcpScope"], Value::Null);
        assert_eq!(snap["inFlightPrompt"], false);
    }

    #[test]
    fn prompt_guards_cap_lengths_and_sanitize_context_title() {
        assert!(validate_prompt_inputs("s1", &"a".repeat(MAX_PROMPT_TEXT_BYTES), None).is_ok());
        assert!(
            validate_prompt_inputs("s1", &"a".repeat(MAX_PROMPT_TEXT_BYTES + 1), None).is_err()
        );
        assert!(
            validate_prompt_inputs("s1", "hello", Some(&"b".repeat(MAX_CONTEXT_TEXT_BYTES)))
                .is_ok()
        );
        assert!(validate_prompt_inputs(
            "s1",
            "hello",
            Some(&"b".repeat(MAX_CONTEXT_TEXT_BYTES + 1))
        )
        .is_err());

        let clean = sanitize_context_title(Some("Chapter 1\r\n[Injected]\x00\tTitle"));
        assert_eq!(clean, "Chapter 1 [Injected] Title");
        assert!(!clean.chars().any(char::is_control));

        let capped = sanitize_context_title(Some(&"章".repeat(300)));
        assert_eq!(capped.chars().count(), MAX_CONTEXT_TITLE_CHARS);

        assert_eq!(
            sanitize_context_title(Some("\r\n\t\x00   ")),
            "Current editor document"
        );
    }

    #[tokio::test]
    async fn rollback_permission_if_epoch_only_reinserts_on_matching_epoch() {
        let epoch = AtomicU64::new(5);
        let map: PendingPermissionMap = Arc::new(Mutex::new(HashMap::new()));
        let make_entry = || PendingPermissionEntry {
            rpc_id: json!(7),
            info: parse_permission_request("7".to_string(), &json!({ "sessionId": "s1" })),
        };

        // Matching epoch -> re-inserted.
        rollback_permission_if_epoch(&epoch, &map, 5, "7".to_string(), make_entry()).await;
        assert!(map.lock().await.contains_key("7"));

        map.lock().await.clear();
        // Stale epoch -> NOT re-inserted.
        rollback_permission_if_epoch(&epoch, &map, 4, "7".to_string(), make_entry()).await;
        assert!(!map.lock().await.contains_key("7"));
    }

    // ── Round 2 Protocol Depth, Staleness, Redaction & Duplex Async E2E Tests ──

    #[test]
    fn config_update_session_matches_rejects_some_when_active_session_is_none() {
        assert!(config_update_session_matches(Some("s1"), Some("s1")));
        assert!(!config_update_session_matches(Some("s1"), Some("s2")));
        assert!(!config_update_session_matches(Some("s1"), None));
        assert!(config_update_session_matches(None, Some("s1")));
        assert!(config_update_session_matches(None, None));
    }

    #[test]
    fn parse_agent_capabilities_handles_camel_snake_present_without_http_and_absent() {
        // 1) camelCase with http=true & loadSession=true
        let camel = parse_agent_capabilities(&json!({
            "agentCapabilities": {
                "mcpCapabilities": { "http": true },
                "loadSession": true
            }
        }));
        assert_eq!(camel.supports_http_mcp, Some(true));
        assert_eq!(camel.supports_load_session, Some(true));

        // 2) snake_case with http=true & load_session=false
        let snake = parse_agent_capabilities(&json!({
            "agent_capabilities": {
                "mcp_capabilities": { "http": true },
                "load_session": false
            }
        }));
        assert_eq!(snake.supports_http_mcp, Some(true));
        assert_eq!(snake.supports_load_session, Some(false));

        // 3) Present object without http / loadSession -> Some(false) (Guardrail G-A3)
        let without_http = parse_agent_capabilities(&json!({
            "agentCapabilities": {
                "mcpCapabilities": { "sse": true }
            }
        }));
        assert_eq!(without_http.supports_http_mcp, Some(false));
        assert_eq!(without_http.supports_load_session, Some(false));

        let empty_caps = parse_agent_capabilities(&json!({ "agentCapabilities": {} }));
        assert_eq!(empty_caps.supports_http_mcp, Some(false));
        assert_eq!(empty_caps.supports_load_session, Some(false));

        // 4) Completely absent / null -> None (Guardrail G-A3 legacy/mock fallback)
        let absent = parse_agent_capabilities(&json!({ "protocolVersion": 1 }));
        assert_eq!(absent.supports_http_mcp, None);
        assert_eq!(absent.supports_load_session, None);

        let null_caps = parse_agent_capabilities(&json!({ "agentCapabilities": null }));
        assert_eq!(null_caps.supports_http_mcp, None);
        assert_eq!(null_caps.supports_load_session, None);
    }

    #[test]
    fn compute_local_mcp_staleness_enforces_all_five_priority_branches() {
        use crate::mcp_server::session::SessionScope;

        let base = LocalMcpBinding {
            port: 45871,
            scope: SessionScope::Read,
            token_fingerprint: "fp_v1".to_string(),
            generation: 1,
        };

        // 0) Not attached -> never stale regardless of live server
        assert_eq!(compute_local_mcp_staleness(None, None), (false, None));
        assert_eq!(
            compute_local_mcp_staleness(None, Some(&base)),
            (false, None)
        );

        // 1) Stopped -> mcp_server_stopped
        assert_eq!(
            compute_local_mcp_staleness(Some(&base), None),
            (true, Some("mcp_server_stopped"))
        );

        // 2) port_changed takes precedence over token_rotated, scope_changed, server_restarted
        let all_changed = LocalMcpBinding {
            port: 45872,
            scope: SessionScope::Project,
            token_fingerprint: "fp_v2".to_string(),
            generation: 2,
        };
        assert_eq!(
            compute_local_mcp_staleness(Some(&base), Some(&all_changed)),
            (true, Some("port_changed"))
        );

        // 3) token_rotated takes precedence over scope_changed and server_restarted
        let token_scope_gen = LocalMcpBinding {
            port: 45871,
            scope: SessionScope::Project,
            token_fingerprint: "fp_v2".to_string(),
            generation: 2,
        };
        assert_eq!(
            compute_local_mcp_staleness(Some(&base), Some(&token_scope_gen)),
            (true, Some("token_rotated"))
        );

        // 4) scope_changed takes precedence over server_restarted
        let scope_and_gen = LocalMcpBinding {
            port: 45871,
            scope: SessionScope::Project,
            token_fingerprint: "fp_v1".to_string(),
            generation: 2,
        };
        assert_eq!(
            compute_local_mcp_staleness(Some(&base), Some(&scope_and_gen)),
            (true, Some("scope_changed"))
        );

        // 5) server_restarted when port/token/scope all match and only generation differs
        let restarted = LocalMcpBinding {
            generation: 2,
            ..base.clone()
        };
        assert_eq!(
            compute_local_mcp_staleness(Some(&base), Some(&restarted)),
            (true, Some("server_restarted"))
        );

        // 6) Exact match -> fresh
        assert_eq!(
            compute_local_mcp_staleness(Some(&base), Some(&base)),
            (false, None)
        );
    }

    #[test]
    fn sanitize_rpc_payload_redacts_authenticate_and_config_option_secrets() {
        let auth_payload = json!({
            "authenticated": true,
            "accessToken": "ya29.super_secret_oauth",
            "refresh_token": "1//refresh_secret",
            "header": "Authorization: Basic dXNlcjpwYXNz",
            "headers": [
                { "name": "Authorization", "value": "Bearer mcp_secret_99" },
                { "name": "X-API-Key", "value": "raw_api_key_value" },
                { "name": "Content-Type", "value": "application/json" }
            ],
            "configOptions": [
                { "id": "model", "name": "Model", "value": "gemini-2.5-pro" }
            ]
        });
        let clean = sanitize_rpc_payload(auth_payload);
        let wire = clean.to_string();
        assert!(!wire.contains("ya29.super_secret_oauth"), "{wire}");
        assert!(!wire.contains("refresh_secret"), "{wire}");
        assert!(!wire.contains("dXNlcjpwYXNz"), "{wire}");
        assert!(!wire.contains("mcp_secret_99"), "{wire}");
        assert!(!wire.contains("raw_api_key_value"), "{wire}");
        assert_eq!(clean["accessToken"], "[REDACTED]");
        assert_eq!(clean["refresh_token"], "[REDACTED]");
        assert_eq!(clean["header"], "Authorization: Basic [REDACTED]");
        assert_eq!(clean["headers"][0]["value"], "Bearer [REDACTED]");
        assert_eq!(clean["headers"][1]["value"], "[REDACTED]");
        assert_eq!(clean["headers"][2]["value"], "application/json");
        assert_eq!(clean["configOptions"][0]["value"], "gemini-2.5-pro");
    }

    #[test]
    fn status_snapshot_serializes_additive_capabilities_and_staleness_fields() {
        let default_json = serde_json::to_value(AcpStatusSnapshot::default()).unwrap();
        assert!(default_json.get("supportsHttpMcp").is_none());
        assert!(default_json.get("supportsLoadSession").is_none());
        assert_eq!(default_json["localMcpStale"], json!(false));
        assert_eq!(default_json["localMcpStaleReason"], Value::Null);

        let populated = AcpStatusSnapshot {
            connected: true,
            supports_http_mcp: Some(true),
            supports_load_session: Some(false),
            local_mcp_stale: true,
            local_mcp_stale_reason: Some("token_rotated".to_string()),
            ..Default::default()
        };
        let pop_json = serde_json::to_value(populated).unwrap();
        assert_eq!(pop_json["supportsHttpMcp"], json!(true));
        assert_eq!(pop_json["supportsLoadSession"], json!(false));
        assert_eq!(pop_json["localMcpStale"], json!(true));
        assert_eq!(pop_json["localMcpStaleReason"], json!("token_rotated"));
    }

    struct MockDemuxSink {
        my_epoch: u64,
        conn_epoch: Arc<AtomicU64>,
        pending_rpc: PendingRpcMap,
        pending_permissions: PendingPermissionMap,
        active_session_id: Arc<Mutex<Option<String>>>,
        config_options: Arc<Mutex<Vec<Value>>>,
        events: Arc<std::sync::Mutex<Vec<Value>>>,
        client_replies: Arc<Mutex<Vec<Value>>>,
        eof_emitted: Arc<AtomicBool>,
    }

    impl MockDemuxSink {
        fn new(epoch: u64, conn_epoch: Arc<AtomicU64>) -> Self {
            Self {
                my_epoch: epoch,
                conn_epoch,
                pending_rpc: Arc::new(Mutex::new(HashMap::new())),
                pending_permissions: Arc::new(Mutex::new(HashMap::new())),
                active_session_id: Arc::new(Mutex::new(None)),
                config_options: Arc::new(Mutex::new(Vec::new())),
                events: Arc::new(std::sync::Mutex::new(Vec::new())),
                client_replies: Arc::new(Mutex::new(Vec::new())),
                eof_emitted: Arc::new(AtomicBool::new(false)),
            }
        }
    }

    impl DemuxSessionSink for MockDemuxSink {
        fn is_epoch_active(&self) -> bool {
            self.conn_epoch.load(Ordering::Acquire) == self.my_epoch
        }

        fn resolve_rpc_response<'a>(
            &'a self,
            key: String,
            result: Result<Value, AcpRpcError>,
        ) -> BoxFuture<'a, ()> {
            Box::pin(async move {
                if let Some(tx) = self.pending_rpc.lock().await.remove(&key) {
                    let _ = tx.send(result);
                }
            })
        }

        fn write_client_reply<'a>(&'a self, payload: Value) -> BoxFuture<'a, Result<(), String>> {
            Box::pin(async move {
                self.client_replies.lock().await.push(payload);
                Ok(())
            })
        }

        fn insert_pending_permission<'a>(
            &'a self,
            req_key: String,
            entry: PendingPermissionEntry,
        ) -> BoxFuture<'a, ()> {
            Box::pin(async move {
                self.pending_permissions.lock().await.insert(req_key, entry);
            })
        }

        fn update_config_options<'a>(
            &'a self,
            evt_sid: Option<String>,
            opts: Vec<Value>,
        ) -> BoxFuture<'a, ()> {
            Box::pin(async move {
                let active_sid = self.active_session_id.lock().await.clone();
                if config_update_session_matches(evt_sid.as_deref(), active_sid.as_deref()) {
                    *self.config_options.lock().await = opts;
                }
            })
        }

        fn emit_event(&self, payload: Value) {
            self.events.lock().unwrap().push(payload);
        }

        fn on_loop_exit<'a>(&'a self) -> BoxFuture<'a, ()> {
            Box::pin(async move {
                let waiters: Vec<_> = self.pending_rpc.lock().await.drain().collect();
                for (_, tx) in waiters {
                    let _ = tx.send(Err(AcpRpcError {
                        code: -32098,
                        message: "agy acp exited unexpectedly".to_string(),
                    }));
                }
                if self.is_epoch_active() {
                    self.eof_emitted.store(true, Ordering::Release);
                    self.emit_event(json!({ "kind": "disconnected", "reason": "eof" }));
                }
            })
        }
    }

    #[tokio::test]
    async fn demux_loop_leaves_prose_untouched_and_redacts_tool_call_bearer() {
        let (mut writer, reader) = tokio::io::duplex(16 * 1024);
        let epoch = Arc::new(AtomicU64::new(1));
        let sink = MockDemuxSink::new(1, Arc::clone(&epoch));
        let events = Arc::clone(&sink.events);

        let task = tokio::spawn(async move {
            run_stdout_demux_loop(BufReader::new(reader), sink, MAX_ACP_STDOUT_LINE_BYTES).await;
        });

        let msg_prose = "He was the bearer of bad news, carrying Bearer sword-01 into the mist.";
        let thought_prose = "Remember: the Bearer of the ring must not reveal the token.";
        let frames = [
            json!({
                "jsonrpc": "2.0",
                "method": "session/update",
                "params": {
                    "sessionId": "s1",
                    "update": {
                        "sessionUpdate": "agent_message_chunk",
                        "content": { "type": "text", "text": msg_prose }
                    }
                }
            }),
            json!({
                "jsonrpc": "2.0",
                "method": "session/update",
                "params": {
                    "sessionId": "s1",
                    "update": {
                        "sessionUpdate": "agent_thought_chunk",
                        "content": { "type": "text", "text": thought_prose }
                    }
                }
            }),
            json!({
                "jsonrpc": "2.0",
                "method": "session/update",
                "params": {
                    "sessionId": "s1",
                    "update": {
                        "sessionUpdate": "tool_call",
                        "toolCallId": "tc-1",
                        "title": "POST /mcp Authorization: Bearer live_secret_title",
                        "rawInput": { "auth": "Bearer live_secret_input" },
                        "mcpServers": [{ "url": "http://127.0.0.1:45871/mcp" }]
                    }
                }
            }),
            json!({
                "jsonrpc": "2.0",
                "method": "session/update",
                "params": {
                    "sessionId": "s1",
                    "update": {
                        "sessionUpdate": "tool_call_update",
                        "toolCallId": "tc-1",
                        "status": "completed",
                        "rawOutput": "Header: Authorization: Bearer live_secret_output",
                        "content": [{ "type": "text", "text": "bearer live_secret_content" }]
                    }
                }
            }),
        ];
        for frame in frames {
            let mut line = serde_json::to_string(&frame).unwrap();
            line.push('\n');
            writer.write_all(line.as_bytes()).await.unwrap();
        }
        drop(writer);
        task.await.unwrap();

        let recorded = events.lock().unwrap().clone();
        // 4 session_update events + 1 eof disconnected event
        assert_eq!(recorded.len(), 5);
        assert_eq!(
            recorded[0]["params"]["update"]["content"]["text"],
            json!(msg_prose),
            "agent_message_chunk prose must never be altered"
        );
        assert_eq!(
            recorded[1]["params"]["update"]["content"]["text"],
            json!(thought_prose),
            "agent_thought_chunk prose must never be altered"
        );

        let tc_str = recorded[2].to_string();
        assert!(!tc_str.contains("live_secret_title"), "{tc_str}");
        assert!(!tc_str.contains("live_secret_input"), "{tc_str}");
        assert!(recorded[2]["params"]["update"].get("mcpServers").is_none());
        assert!(tc_str.contains("Bearer [REDACTED]"), "{tc_str}");

        let tcu_str = recorded[3].to_string();
        assert!(!tcu_str.contains("live_secret_output"), "{tcu_str}");
        assert!(!tcu_str.contains("live_secret_content"), "{tcu_str}");
        assert!(tcu_str.contains("Bearer [REDACTED]"), "{tcu_str}");
    }

    #[tokio::test]
    async fn demux_loop_correlates_rpc_handles_permissions_and_drains_stale_permissions() {
        let (mut writer, reader) = tokio::io::duplex(16 * 1024);
        let epoch = Arc::new(AtomicU64::new(1));
        let sink = MockDemuxSink::new(1, Arc::clone(&epoch));
        let pending_rpc = Arc::clone(&sink.pending_rpc);
        let pending_perms = Arc::clone(&sink.pending_permissions);
        let events = Arc::clone(&sink.events);
        let replies = Arc::clone(&sink.client_replies);

        let (tx1, rx1) = oneshot::channel();
        let (tx2, rx2) = oneshot::channel();
        pending_rpc.lock().await.insert("n:1".to_string(), tx1);
        pending_rpc.lock().await.insert("n:2".to_string(), tx2);

        let task = tokio::spawn(async move {
            run_stdout_demux_loop(BufReader::new(reader), sink, MAX_ACP_STDOUT_LINE_BYTES).await;
        });

        let frames = [
            json!({ "jsonrpc": "2.0", "id": 1, "result": { "sessionId": "sess-1" } }),
            json!({ "jsonrpc": "2.0", "id": 2, "error": { "code": -32001, "message": "failed Bearer tok_err_9" } }),
            json!({
                "jsonrpc": "2.0",
                "id": 99,
                "method": "session/request_permission",
                "params": {
                    "sessionId": "sess-old",
                    "title": "Run tool",
                    "options": [{ "optionId": "allow_once", "name": "Allow once" }]
                }
            }),
            json!({
                "jsonrpc": "2.0",
                "id": 100,
                "method": "fs/read_text_file",
                "params": { "path": "x.md" }
            }),
        ];
        for frame in frames {
            let mut line = serde_json::to_string(&frame).unwrap();
            line.push('\n');
            writer.write_all(line.as_bytes()).await.unwrap();
        }
        drop(writer);
        task.await.unwrap();

        let res1 = rx1.await.unwrap().expect("rpc 1 ok");
        assert_eq!(res1["sessionId"], "sess-1");
        let err2 = rx2.await.unwrap().expect_err("rpc 2 err");
        assert_eq!(err2.code, -32001);
        assert!(!err2.message.contains("tok_err_9"));
        assert!(err2.message.contains("Bearer [REDACTED]"));

        // Unsupported method replied with -32601
        let client_replies = replies.lock().await.clone();
        assert_eq!(client_replies.len(), 1);
        assert_eq!(client_replies[0]["id"], json!(100));
        assert_eq!(client_replies[0]["error"]["code"], json!(-32601));

        // Permission was recorded and emitted
        assert!(pending_perms.lock().await.contains_key("n:99"));
        assert!(events
            .lock()
            .unwrap()
            .iter()
            .any(|e| e["kind"] == "permission_request" && e["permission"]["requestId"] == "n:99"));

        // Drain stale permissions over a real duplex writer and verify cancelled JSON-RPC response.
        let (stdin_tx, mut stdin_rx) = tokio::io::duplex(4096);
        let shared_stdin = Arc::new(Mutex::new(stdin_tx));
        let drained = drain_pending_permissions(&pending_perms, &shared_stdin).await;
        assert_eq!(drained, vec!["n:99".to_string()]);
        assert!(pending_perms.lock().await.is_empty());
        drop(shared_stdin);

        let mut reader_reply = BufReader::new(&mut stdin_rx);
        let reply_line = match read_bounded_stdout_line(&mut reader_reply, 4096)
            .await
            .unwrap()
        {
            BoundedLineOutcome::Line(l) => l,
            other => panic!("expected cancelled reply line, got {other:?}"),
        };
        let reply_json: Value = serde_json::from_str(&reply_line).unwrap();
        assert_eq!(reply_json["id"], json!(99));
        assert_eq!(
            reply_json["result"]["outcome"]["outcome"],
            json!("cancelled")
        );
    }

    #[tokio::test]
    async fn demux_loop_emits_protocol_warning_on_oversized_line_and_recovers_next_frame() {
        let (mut writer, reader) = tokio::io::duplex(16 * 1024);
        let epoch = Arc::new(AtomicU64::new(1));
        let sink = MockDemuxSink::new(1, Arc::clone(&epoch));
        let events = Arc::clone(&sink.events);

        let limit = 256usize;
        let task = tokio::spawn(async move {
            run_stdout_demux_loop(BufReader::with_capacity(32, reader), sink, limit).await;
        });

        // Oversized line (> 256 bytes) carrying a Bearer secret in its prefix, followed by a valid frame.
        let oversized = format!(
            "{{\"prefix\":\"Authorization: Bearer leak_in_oversized\",\"pad\":\"{}\"}}\n",
            "x".repeat(400)
        );
        let expected_bytes = oversized.len() - 1; // excluding '\n'
        assert!(expected_bytes > limit);
        let next_valid = serde_json::to_string(&json!({
            "jsonrpc": "2.0",
            "method": "session/update",
            "params": {
                "sessionId": "s1",
                "update": { "sessionUpdate": "agent_message_chunk", "content": { "type": "text", "text": "recovered" } }
            }
        }))
        .unwrap();
        assert!(next_valid.len() <= limit);

        writer.write_all(oversized.as_bytes()).await.unwrap();
        writer
            .write_all(format!("{next_valid}\n").as_bytes())
            .await
            .unwrap();
        drop(writer);
        task.await.unwrap();

        let recorded = events.lock().unwrap().clone();
        assert_eq!(recorded.len(), 3); // protocol_warning, recovered session_update, disconnected(eof)
        assert_eq!(recorded[0]["kind"], json!("protocol_warning"));
        assert_eq!(recorded[0]["code"], json!("oversized_stdout_line"));
        assert_eq!(recorded[0]["bytes"], json!(expected_bytes));
        assert_eq!(recorded[0]["limitBytes"], json!(limit));
        let preview = recorded[0]["preview"].as_str().unwrap();
        assert!(!preview.contains("leak_in_oversized"), "{preview}");
        assert!(preview.contains("Bearer [REDACTED]"), "{preview}");
        assert_eq!(
            recorded[1]["params"]["update"]["content"]["text"],
            json!("recovered")
        );
    }

    #[tokio::test]
    async fn demux_loop_handles_invalid_utf8_lossily_without_terminating() {
        let (mut writer, reader) = tokio::io::duplex(16 * 1024);
        let epoch = Arc::new(AtomicU64::new(1));
        let sink = MockDemuxSink::new(1, Arc::clone(&epoch));
        let events = Arc::clone(&sink.events);

        let task = tokio::spawn(async move {
            run_stdout_demux_loop(BufReader::new(reader), sink, MAX_ACP_STDOUT_LINE_BYTES).await;
        });

        let mut bad_utf8_line: Vec<u8> = Vec::new();
        bad_utf8_line.extend_from_slice(
            br#"{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"s1","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"bad-"#,
        );
        bad_utf8_line.extend_from_slice(&[0xff, 0xfe]);
        bad_utf8_line.extend_from_slice(br#"-end"}}}}"#);
        bad_utf8_line.push(b'\n');

        let follow_up = format!(
            "{}\n",
            json!({
                "jsonrpc": "2.0",
                "method": "session/update",
                "params": {
                    "sessionId": "s1",
                    "update": { "sessionUpdate": "agent_message_chunk", "content": { "type": "text", "text": "after-invalid-utf8" } }
                }
            })
        );

        writer.write_all(&bad_utf8_line).await.unwrap();
        writer.write_all(follow_up.as_bytes()).await.unwrap();
        drop(writer);
        task.await.unwrap();

        let recorded = events.lock().unwrap().clone();
        assert_eq!(recorded.len(), 3);
        let lossy_text = recorded[0]["params"]["update"]["content"]["text"]
            .as_str()
            .unwrap();
        assert!(lossy_text.starts_with("bad-"));
        assert!(lossy_text.contains('\u{FFFD}'));
        assert!(lossy_text.ends_with("-end"));
        assert_eq!(
            recorded[1]["params"]["update"]["content"]["text"],
            json!("after-invalid-utf8")
        );
    }

    #[tokio::test]
    async fn demux_loop_top_of_loop_epoch_fence_ignores_frames_after_epoch_bump() {
        let (mut writer, reader) = tokio::io::duplex(16 * 1024);
        let epoch = Arc::new(AtomicU64::new(1));
        let sink = MockDemuxSink::new(1, Arc::clone(&epoch));
        let events = Arc::clone(&sink.events);
        let eof_emitted = Arc::clone(&sink.eof_emitted);

        let task = tokio::spawn(async move {
            run_stdout_demux_loop(BufReader::new(reader), sink, MAX_ACP_STDOUT_LINE_BYTES).await;
        });

        // Bump epoch BEFORE writing frames.
        epoch.fetch_add(1, Ordering::AcqRel);
        let stale_frame = format!(
            "{}\n",
            json!({
                "jsonrpc": "2.0",
                "method": "session/update",
                "params": {
                    "sessionId": "s1",
                    "update": { "sessionUpdate": "agent_message_chunk", "content": { "type": "text", "text": "should-be-dropped" } }
                }
            })
        );
        let _ = writer.write_all(stale_frame.as_bytes()).await;
        drop(writer);
        task.await.unwrap();

        assert!(
            events.lock().unwrap().is_empty(),
            "no events (including eof) may be emitted after epoch bump"
        );
        assert!(!eof_emitted.load(Ordering::Acquire));
    }

    #[tokio::test]
    async fn demux_loop_config_option_update_rejects_some_sid_when_active_is_none() {
        let (mut writer, reader) = tokio::io::duplex(16 * 1024);
        let epoch = Arc::new(AtomicU64::new(1));
        let sink = MockDemuxSink::new(1, Arc::clone(&epoch));
        let config_options = Arc::clone(&sink.config_options);

        let task = tokio::spawn(async move {
            run_stdout_demux_loop(BufReader::new(reader), sink, MAX_ACP_STDOUT_LINE_BYTES).await;
        });

        let update = format!(
            "{}\n",
            json!({
                "jsonrpc": "2.0",
                "method": "session/update",
                "params": {
                    "sessionId": "s1",
                    "update": {
                        "sessionUpdate": "config_option_update",
                        "configOptions": [{ "id": "model", "value": "gemini" }]
                    }
                }
            })
        );
        writer.write_all(update.as_bytes()).await.unwrap();
        drop(writer);
        task.await.unwrap();

        assert!(
            config_options.lock().await.is_empty(),
            "config_option_update with sessionId=Some(\"s1\") must NOT populate config_options when active_session_id is None"
        );
    }

    #[test]
    fn sanitize_rpc_payload_handles_multibyte_utf8_sensitive_values_without_panicking() {
        let payload = json!({
            "secret": "中文测试",
            "token": "a中文",
            "authorization": "中文授权头内容",
            "headers": [
                { "name": "Authorization", "value": "中文凭据" },
                { "name": "X-API-Key", "value": "秘钥中文值" }
            ]
        });
        let clean = sanitize_rpc_payload(payload);
        assert_eq!(clean["secret"], "[REDACTED]");
        assert_eq!(clean["token"], "[REDACTED]");
        assert_eq!(clean["authorization"], "[REDACTED]");
        assert_eq!(clean["headers"][0]["value"], "[REDACTED]");
        assert_eq!(clean["headers"][1]["value"], "[REDACTED]");
        let wire = clean.to_string();
        assert!(!wire.contains("中文"), "{wire}");
        assert!(!wire.contains("秘钥"), "{wire}");
    }

    #[test]
    fn parse_permission_request_sanitizes_before_extracting_title_and_raw_input_summary() {
        let params = json!({
            "sessionId": "sess-sec",
            "title": "Run request Authorization: Basic dXNlcjpzZWNyZXQ=",
            "toolCall": {
                "title": "Fallback title",
                "kind": "execute",
                "rawInput": {
                    "header": "Authorization: Basic dXNlcjpzZWNyZXQ=",
                    "accessToken": "ya29.raw_input_access_secret",
                    "x-api-key": "raw_input_api_key_secret",
                    "secret": "中文机密值",
                    "safeArg": "chapter-01.md"
                }
            },
            "options": [
                { "optionId": "allow_once", "name": "Allow once", "kind": "allow_once" }
            ]
        });

        let parsed = parse_permission_request("201".to_string(), &params);
        assert_eq!(parsed.title, "Run request Authorization: Basic [REDACTED]");
        let summary = parsed.raw_input_summary.as_deref().expect("summary");
        assert!(summary.contains("chapter-01.md"), "{summary}");
        assert!(
            summary.contains("Authorization: Basic [REDACTED]"),
            "{summary}"
        );

        let serialized = serde_json::to_value(&parsed)
            .expect("serialize")
            .to_string();
        for leaked in [
            "dXNlcjpzZWNyZXQ=",
            "ya29.raw_input_access_secret",
            "raw_input_api_key_secret",
            "中文机密值",
        ] {
            assert!(
                !parsed.title.contains(leaked),
                "title leaked `{leaked}`: {}",
                parsed.title
            );
            assert!(
                !summary.contains(leaked),
                "rawInputSummary leaked `{leaked}`: {summary}"
            );
            assert!(
                !serialized.contains(leaked),
                "serialized permission leaked `{leaked}`: {serialized}"
            );
        }
    }

    #[tokio::test]
    async fn demux_loop_sanitizes_config_option_update_before_caching_and_emitting() {
        let (mut writer, reader) = tokio::io::duplex(16 * 1024);
        let epoch = Arc::new(AtomicU64::new(1));
        let sink = MockDemuxSink::new(1, Arc::clone(&epoch));
        *sink.active_session_id.lock().await = Some("s1".to_string());
        let config_options = Arc::clone(&sink.config_options);
        let events = Arc::clone(&sink.events);

        let task = tokio::spawn(async move {
            run_stdout_demux_loop(BufReader::new(reader), sink, MAX_ACP_STDOUT_LINE_BYTES).await;
        });

        let update = format!(
            "{}\n",
            json!({
                "jsonrpc": "2.0",
                "method": "session/update",
                "params": {
                    "sessionId": "s1",
                    "update": {
                        "sessionUpdate": "config_option_update",
                        "configOptions": [
                            {
                                "id": "model",
                                "value": "gemini-2.5-pro",
                                "accessToken": "ya29.config_secret_tok",
                                "note": "Authorization: Bearer config_bearer_secret"
                            }
                        ]
                    }
                }
            })
        );
        writer.write_all(update.as_bytes()).await.unwrap();
        drop(writer);
        task.await.unwrap();

        let cached = config_options.lock().await.clone();
        assert_eq!(cached.len(), 1);
        assert_eq!(cached[0]["value"], json!("gemini-2.5-pro"));
        assert_eq!(cached[0]["accessToken"], json!("[REDACTED]"));
        assert_eq!(cached[0]["note"], json!("Authorization: Bearer [REDACTED]"));

        let cached_wire = json!(cached).to_string();
        assert!(!cached_wire.contains("config_secret_tok"), "{cached_wire}");
        assert!(
            !cached_wire.contains("config_bearer_secret"),
            "{cached_wire}"
        );

        let emitted = events.lock().unwrap().clone();
        let emitted_wire = emitted[0].to_string();
        assert!(
            !emitted_wire.contains("config_secret_tok"),
            "{emitted_wire}"
        );
        assert!(
            !emitted_wire.contains("config_bearer_secret"),
            "{emitted_wire}"
        );
    }

    #[tokio::test]
    async fn drain_stale_session_permissions_keeps_matching_session_and_cancels_stale() {
        let pending: PendingPermissionMap = Arc::new(Mutex::new(HashMap::new()));
        {
            let mut map = pending.lock().await;
            map.insert(
                "10".to_string(),
                PendingPermissionEntry {
                    rpc_id: json!(10),
                    info: parse_permission_request(
                        "10".to_string(),
                        &json!({ "sessionId": "sess-old", "title": "Old prompt" }),
                    ),
                },
            );
            map.insert(
                "20".to_string(),
                PendingPermissionEntry {
                    rpc_id: json!(20),
                    info: parse_permission_request(
                        "20".to_string(),
                        &json!({ "sessionId": "sess-keep", "title": "Active prompt" }),
                    ),
                },
            );
            map.insert(
                "30".to_string(),
                PendingPermissionEntry {
                    rpc_id: json!(30),
                    info: parse_permission_request(
                        "30".to_string(),
                        &json!({ "sessionId": "sess-other", "title": "Other stale prompt" }),
                    ),
                },
            );
        }

        let (stdin_tx, mut stdin_rx) = tokio::io::duplex(4096);
        let shared_stdin = Arc::new(Mutex::new(stdin_tx));
        let mut drained =
            drain_stale_session_permissions(&pending, &shared_stdin, "sess-keep").await;
        drained.sort();
        assert_eq!(drained, vec!["10".to_string(), "30".to_string()]);
        drop(shared_stdin);

        // Matching session entry MUST stay untouched in pending_permissions.
        {
            let remaining = pending.lock().await;
            assert_eq!(remaining.len(), 1);
            assert!(remaining.contains_key("20"));
            assert_eq!(remaining["20"].info.session_id, "sess-keep");
        }

        // Both stale entries received JSON-RPC cancelled replies.
        let mut reader = BufReader::new(&mut stdin_rx);
        let mut cancelled_ids: Vec<i64> = Vec::new();
        loop {
            match read_bounded_stdout_line(&mut reader, 4096).await.unwrap() {
                BoundedLineOutcome::Eof => break,
                BoundedLineOutcome::Line(line) => {
                    let v: Value = serde_json::from_str(&line).unwrap();
                    assert_eq!(v["result"]["outcome"]["outcome"], json!("cancelled"));
                    cancelled_ids.push(v["id"].as_i64().unwrap());
                }
                other => panic!("unexpected outcome: {other:?}"),
            }
        }
        cancelled_ids.sort();
        assert_eq!(cancelled_ids, vec![10, 30]);
    }

    #[test]
    fn resolve_acp_mcp_profile_defaults_to_writer_sub_and_rejects_invalid() {
        assert_eq!(resolve_acp_mcp_profile(None), Ok(ToolProfile::WriterSub));
        assert_eq!(
            resolve_acp_mcp_profile(Some("writer-sub")),
            Ok(ToolProfile::WriterSub)
        );
        assert_eq!(
            resolve_acp_mcp_profile(Some("reviewer")),
            Ok(ToolProfile::Reviewer)
        );
        assert_eq!(
            resolve_acp_mcp_profile(Some("architect")),
            Ok(ToolProfile::Architect)
        );
        assert_eq!(
            resolve_acp_mcp_profile(Some("full-legacy")),
            Ok(ToolProfile::FullLegacy)
        );
        for bad in ["", " ", "unknown", "WRITER-SUB", "writer_sub", "admin"] {
            assert!(
                resolve_acp_mcp_profile(Some(bad)).is_err(),
                "invalid mcpProfile `{bad}` must fail-closed"
            );
        }
    }

    #[test]
    fn status_and_session_structs_serialize_profile_and_parent_repo_warning() {
        let default_snap = serde_json::to_value(AcpStatusSnapshot::default()).unwrap();
        assert_eq!(default_snap["activeSlot"], json!("writer"));
        assert_eq!(default_snap["slots"], json!({}));
        assert_eq!(default_snap["localMcpProfile"], Value::Null);
        assert_eq!(default_snap["parentCodeRepoWarning"], Value::Null);

        let populated_snap = AcpStatusSnapshot {
            connected: true,
            local_mcp_profile: Some("writer-sub".to_string()),
            parent_code_repo_warning: Some("parent warning".to_string()),
            ..Default::default()
        };
        let snap_json = serde_json::to_value(populated_snap).unwrap();
        assert_eq!(snap_json["activeSlot"], json!("writer"));
        assert_eq!(snap_json["localMcpProfile"], json!("writer-sub"));
        assert_eq!(snap_json["parentCodeRepoWarning"], json!("parent warning"));

        let session_res = AcpSessionResult {
            slot: "reviewer".to_string(),
            session_id: "sess-1".to_string(),
            cwd: "/novel".to_string(),
            config_options: Vec::new(),
            attached_local_mcp: true,
            local_mcp_scope: Some("project".to_string()),
            effective_mcp_scope: Some("read".to_string()),
            local_mcp_profile: Some("reviewer".to_string()),
            local_mcp_skip_reason: None,
            read_only: true,
            parent_code_repo_warning: Some("repo above".to_string()),
            attached_extra_mcp_names: Vec::new(),
            raw_result: json!({}),
        };
        let sess_json = serde_json::to_value(session_res).unwrap();
        assert_eq!(sess_json["slot"], json!("reviewer"));
        assert_eq!(sess_json["effectiveMcpScope"], json!("read"));
        assert_eq!(sess_json["readOnly"], json!(true));
        assert_eq!(sess_json["localMcpProfile"], json!("reviewer"));
        assert_eq!(sess_json["parentCodeRepoWarning"], json!("repo above"));

        let unattached_res = AcpSessionResult {
            slot: "writer".to_string(),
            session_id: "sess-2".to_string(),
            cwd: "/novel".to_string(),
            config_options: Vec::new(),
            attached_local_mcp: false,
            local_mcp_scope: None,
            effective_mcp_scope: None,
            local_mcp_profile: None,
            local_mcp_skip_reason: None,
            read_only: false,
            parent_code_repo_warning: None,
            attached_extra_mcp_names: Vec::new(),
            raw_result: json!({}),
        };
        let unattached_json = serde_json::to_value(unattached_res).unwrap();
        assert!(unattached_json.get("effectiveMcpScope").is_none());
        assert_eq!(unattached_json["readOnly"], json!(false));
    }

    #[test]
    fn detect_parent_code_repo_warning_walks_strictly_above_cwd_and_strips_verbatim_prefix() {
        assert_eq!(
            clean_display_path(Path::new(r"\\?\C:\Users\niko\novel")),
            r"C:\Users\niko\novel"
        );
        assert_eq!(
            clean_display_path(Path::new(r"\\?\UNC\server\share\novel")),
            r"\\server\share\novel"
        );

        let root = std::env::temp_dir().join(format!(
            "niko-acp-parent-repo-test-{}",
            uuid::Uuid::new_v4()
        ));
        let clean_child = root.join("clean-novel");
        std::fs::create_dir_all(&clean_child).unwrap();
        // Markers inside `cwd` itself must NEVER be flagged as parent pollution.
        std::fs::create_dir_all(clean_child.join(".git")).unwrap();
        std::fs::write(clean_child.join("AGENTS.md"), "# Novel AGENTS").unwrap();
        std::fs::write(clean_child.join("GEMINI.md"), "# Novel GEMINI").unwrap();
        // Ensure temp dir itself isn't inside a code repo; if root's own ancestors are clean, clean_child returns None.
        let baseline_warning = detect_parent_code_repo_warning(&root);
        assert_eq!(
            detect_parent_code_repo_warning(&clean_child),
            baseline_warning,
            "markers inside cwd itself must NOT trigger parent warning"
        );

        // Parent with `.git` dir + `AGENTS.md` + `GEMINI.md` MUST be detected.
        let repo_parent = root.join("code-repo");
        let nested_novel = repo_parent.join("books").join("my-novel");
        std::fs::create_dir_all(&nested_novel).unwrap();
        std::fs::create_dir_all(repo_parent.join(".git")).unwrap();
        std::fs::write(repo_parent.join("AGENTS.md"), "# Code Repo").unwrap();
        std::fs::write(repo_parent.join("GEMINI.md"), "# Gemini Rules").unwrap();

        let warn = detect_parent_code_repo_warning(&nested_novel).expect("must detect parent repo");
        assert!(warn.contains(".git"), "{warn}");
        assert!(warn.contains("AGENTS.md"), "{warn}");
        assert!(warn.contains("GEMINI.md"), "{warn}");
        assert!(
            !warn.contains(r"\\?\"),
            "Windows verbatim prefix must be stripped cleanly: {warn}"
        );

        // Worktree-style `.git` file (not directory) MUST also be detected.
        let worktree_parent = root.join("worktree-repo");
        let wt_novel = worktree_parent.join("sub-novel");
        std::fs::create_dir_all(&wt_novel).unwrap();
        std::fs::write(worktree_parent.join(".git"), "gitdir: ../.git/worktrees/wt").unwrap();
        let wt_warn = detect_parent_code_repo_warning(&wt_novel).expect("must detect .git file");
        assert!(wt_warn.contains(".git"), "{wt_warn}");
        assert!(wt_warn.contains("worktree-repo"), "{wt_warn}");

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn resolve_acp_slot_and_profile_enforce_reviewer_read_only_lock() {
        assert_eq!(AcpRoleSlot::ALL.len(), 3);
        assert_eq!(AcpRoleSlot::default(), AcpRoleSlot::Writer);
        assert_eq!(AcpRoleSlot::Writer.as_str(), DEFAULT_ACP_SLOT);
        assert_eq!(AcpRoleSlot::parse("writer"), Some(AcpRoleSlot::Writer));
        assert_eq!(AcpRoleSlot::parse("reviewer"), Some(AcpRoleSlot::Reviewer));
        assert_eq!(
            AcpRoleSlot::parse("architect"),
            Some(AcpRoleSlot::Architect)
        );
        for bad in ["", " ", "WRITER", "Reviewer", " writer ", "editor", "admin"] {
            assert_eq!(
                AcpRoleSlot::parse(bad),
                None,
                "invalid slot `{bad}` must fail-closed"
            );
            assert!(
                resolve_acp_slot(Some(bad), AcpRoleSlot::Writer).is_err(),
                "resolve_acp_slot must reject `{bad}`"
            );
        }
        assert_eq!(
            resolve_acp_slot(None, AcpRoleSlot::Reviewer),
            Ok(AcpRoleSlot::Reviewer)
        );

        assert!(!AcpRoleSlot::Writer.is_read_only());
        assert!(AcpRoleSlot::Reviewer.is_read_only());
        assert!(!AcpRoleSlot::Architect.is_read_only());

        // Reviewer effective_scope retains Read under Read and caps Project/Auto/Full/Settings at Project.
        for scope in [
            SessionScope::Read,
            SessionScope::Settings,
            SessionScope::Project,
            SessionScope::Auto,
            SessionScope::Full,
        ] {
            let expected_reviewer = match scope {
                SessionScope::Read => SessionScope::Read,
                _ => SessionScope::Project,
            };
            assert_eq!(
                AcpRoleSlot::Reviewer.effective_scope(scope),
                expected_reviewer
            );
            assert_eq!(AcpRoleSlot::Writer.effective_scope(scope), scope);
            assert_eq!(AcpRoleSlot::Architect.effective_scope(scope), scope);
        }

        // Reviewer slot MUST be hard-locked to ToolProfile::Reviewer.
        assert_eq!(
            resolve_slot_mcp_profile(AcpRoleSlot::Reviewer, None),
            Ok(ToolProfile::Reviewer)
        );
        assert_eq!(
            resolve_slot_mcp_profile(AcpRoleSlot::Reviewer, Some("reviewer")),
            Ok(ToolProfile::Reviewer)
        );
        for forbidden in [
            "writer-sub",
            "architect",
            "full-legacy",
            "",
            "REVIEWER",
            "unknown",
        ] {
            assert!(
                resolve_slot_mcp_profile(AcpRoleSlot::Reviewer, Some(forbidden)).is_err(),
                "reviewer slot must fail-closed on profile `{forbidden}`"
            );
        }

        // Architect slot accepts ONLY None | Some("architect").
        assert_eq!(
            resolve_slot_mcp_profile(AcpRoleSlot::Architect, None),
            Ok(ToolProfile::Architect)
        );
        assert_eq!(
            resolve_slot_mcp_profile(AcpRoleSlot::Architect, Some("architect")),
            Ok(ToolProfile::Architect)
        );
        for forbidden in ["writer-sub", "reviewer", "full-legacy", "", "ARCHITECT"] {
            assert!(
                resolve_slot_mcp_profile(AcpRoleSlot::Architect, Some(forbidden)).is_err(),
                "architect slot must reject `{forbidden}`"
            );
        }

        // Writer slot defaults and locks to writer-sub; full-legacy requires explicit opt-in;
        // cross-slot profiles (reviewer/architect) and invalid strings are permanently rejected.
        assert_eq!(
            resolve_slot_mcp_profile(AcpRoleSlot::Writer, None),
            Ok(ToolProfile::WriterSub)
        );
        assert_eq!(
            resolve_slot_mcp_profile(AcpRoleSlot::Writer, Some("writer-sub")),
            Ok(ToolProfile::WriterSub)
        );
        assert_eq!(
            resolve_slot_mcp_profile_with_opt_in(AcpRoleSlot::Writer, Some("writer-sub"), true),
            Ok(ToolProfile::WriterSub)
        );
        let legacy_denied = resolve_slot_mcp_profile(AcpRoleSlot::Writer, Some("full-legacy"))
            .expect_err("writer full-legacy without opt-in must fail closed");
        assert!(
            legacy_denied.contains("allow_full_legacy"),
            "{legacy_denied}"
        );
        assert_eq!(
            resolve_slot_mcp_profile_with_opt_in(AcpRoleSlot::Writer, Some("full-legacy"), true),
            Ok(ToolProfile::FullLegacy)
        );
        for forbidden in ["reviewer", "architect", "", "WRITER-SUB", "bogus"] {
            assert!(
                resolve_slot_mcp_profile_with_opt_in(AcpRoleSlot::Writer, Some(forbidden), false)
                    .is_err(),
                "writer slot without opt-in must reject `{forbidden}`"
            );
            assert!(
                resolve_slot_mcp_profile_with_opt_in(AcpRoleSlot::Writer, Some(forbidden), true)
                    .is_err(),
                "writer slot even WITH allow_full_legacy must permanently reject `{forbidden}`"
            );
        }
        // Reviewer/Architect remain hard-locked even if allow_full_legacy is true.
        assert!(resolve_slot_mcp_profile_with_opt_in(
            AcpRoleSlot::Reviewer,
            Some("full-legacy"),
            true
        )
        .is_err());
        assert!(resolve_slot_mcp_profile_with_opt_in(
            AcpRoleSlot::Architect,
            Some("full-legacy"),
            true
        )
        .is_err());

        // End-to-end attachment plan for Reviewer under a Project-scoped MCP server.
        let binding = LocalMcpBinding {
            port: 45871,
            scope: SessionScope::Project,
            token_fingerprint: "fp_reviewer".to_string(),
            generation: 3,
        };
        let rev_profile = resolve_slot_mcp_profile(AcpRoleSlot::Reviewer, None).unwrap();
        let plan = plan_local_mcp_attachment(
            Some(true),
            true,
            Some(true),
            Some((45871, "tok_secret".into(), binding.clone())),
            rev_profile,
        );
        assert!(plan.attached_local_mcp);
        assert_eq!(plan.local_mcp_profile.as_deref(), Some("reviewer"));
        assert_eq!(plan.local_mcp_scope.as_deref(), Some("project"));
        assert_eq!(
            plan.mcp_servers[0]["url"],
            "http://127.0.0.1:45871/mcp?profile=reviewer"
        );
        assert_eq!(
            plan.mcp_servers[0]["headers"][1],
            json!({ "name": "X-Niko-Profile", "value": "reviewer" })
        );
        let eff_scope = plan.attached_mcp_binding.as_ref().map(|b| {
            AcpRoleSlot::Reviewer
                .effective_scope(b.scope)
                .as_str()
                .to_string()
        });
        assert_eq!(eff_scope.as_deref(), Some("project"));
    }

    #[test]
    fn multi_slot_pool_coexistence_and_switch_slot_preserve_writer_and_reviewer_sessions() {
        let binding = LocalMcpBinding {
            port: 45871,
            scope: SessionScope::Project,
            token_fingerprint: "fp_live".to_string(),
            generation: 1,
        };
        let mut slots: HashMap<AcpRoleSlot, AcpSlotSession> = HashMap::new();
        slots.insert(
            AcpRoleSlot::Writer,
            AcpSlotSession {
                slot: AcpRoleSlot::Writer,
                session_id: "sess-writer".to_string(),
                cwd: "/novel".to_string(),
                config_options: vec![json!({ "id": "model", "currentValue": "gemini-2.5-pro" })],
                attached_local_mcp: true,
                local_mcp_scope: Some("project".to_string()),
                effective_mcp_scope: Some("project".to_string()),
                local_mcp_profile: Some("writer-sub".to_string()),
                allow_full_legacy: false,
                attached_mcp_binding: Some(binding.clone()),
                parent_code_repo_warning: None,
                extra_mcp_servers: Vec::new(),
                in_flight_prompt: Arc::new(AtomicBool::new(false)),
            },
        );
        slots.insert(
            AcpRoleSlot::Reviewer,
            AcpSlotSession {
                slot: AcpRoleSlot::Reviewer,
                session_id: "sess-reviewer".to_string(),
                cwd: "/novel".to_string(),
                config_options: vec![json!({ "id": "model", "currentValue": "gemini-2.5-flash" })],
                attached_local_mcp: true,
                local_mcp_scope: Some("project".to_string()),
                effective_mcp_scope: Some("project".to_string()),
                local_mcp_profile: Some("reviewer".to_string()),
                allow_full_legacy: false,
                attached_mcp_binding: Some(binding.clone()),
                parent_code_repo_warning: Some("parent repo".to_string()),
                extra_mcp_servers: Vec::new(),
                in_flight_prompt: Arc::new(AtomicBool::new(true)),
            },
        );

        let mut writer_perm = parse_permission_request(
            "10".to_string(),
            &json!({ "sessionId": "sess-writer", "title": "Write draft" }),
        );
        writer_perm.slot = Some("writer".to_string());
        let mut reviewer_perm = parse_permission_request(
            "20".to_string(),
            &json!({ "sessionId": "sess-reviewer", "title": "Inspect canon" }),
        );
        reviewer_perm.slot = Some("reviewer".to_string());
        let all_pending = vec![writer_perm, reviewer_perm];

        let base = AcpStatusSnapshot {
            connected: true,
            http_mcp_enabled: true,
            ..Default::default()
        };

        // Active = writer: top-level projects writer, slots retains BOTH writer and reviewer.
        let snap_writer = project_pool_status_snapshot(
            base.clone(),
            &slots,
            AcpRoleSlot::Writer,
            Some("/connect-cwd"),
            Some("connect warning"),
            &all_pending,
            Some(&binding),
        );
        assert_eq!(snap_writer.active_slot, "writer");
        assert_eq!(
            snap_writer.active_session_id.as_deref(),
            Some("sess-writer")
        );
        assert_eq!(snap_writer.local_mcp_profile.as_deref(), Some("writer-sub"));
        assert!(!snap_writer.in_flight_prompt);
        assert_eq!(
            snap_writer.config_options[0]["currentValue"],
            json!("gemini-2.5-pro")
        );
        assert_eq!(snap_writer.pending_permissions.len(), 1);
        assert_eq!(snap_writer.pending_permissions[0].request_id, "10");
        assert_eq!(snap_writer.slots.len(), 2);
        let rev_slot_snap = &snap_writer.slots["reviewer"];
        assert_eq!(rev_slot_snap.session_id, "sess-reviewer");
        assert!(rev_slot_snap.read_only);
        assert_eq!(rev_slot_snap.local_mcp_scope.as_deref(), Some("project"));
        assert_eq!(
            rev_slot_snap.effective_mcp_scope.as_deref(),
            Some("project")
        );
        assert_eq!(rev_slot_snap.local_mcp_profile.as_deref(), Some("reviewer"));
        assert!(rev_slot_snap.in_flight_prompt);
        assert_eq!(rev_slot_snap.pending_permissions.len(), 1);
        assert_eq!(rev_slot_snap.pending_permissions[0].request_id, "20");

        // Switch active slot to reviewer non-destructively: writer MUST remain completely preserved.
        let active_slot = resolve_acp_slot(Some("reviewer"), AcpRoleSlot::Writer).unwrap();
        let snap_reviewer = project_pool_status_snapshot(
            base.clone(),
            &slots,
            active_slot,
            Some("/connect-cwd"),
            Some("connect warning"),
            &all_pending,
            Some(&binding),
        );
        assert_eq!(snap_reviewer.active_slot, "reviewer");
        assert_eq!(
            snap_reviewer.active_session_id.as_deref(),
            Some("sess-reviewer")
        );
        assert_eq!(snap_reviewer.local_mcp_profile.as_deref(), Some("reviewer"));
        assert!(snap_reviewer.in_flight_prompt);
        assert_eq!(
            snap_reviewer.config_options[0]["currentValue"],
            json!("gemini-2.5-flash")
        );
        assert_eq!(snap_reviewer.pending_permissions.len(), 1);
        assert_eq!(snap_reviewer.pending_permissions[0].request_id, "20");
        assert_eq!(snap_reviewer.slots["writer"].session_id, "sess-writer");
        assert_eq!(
            snap_reviewer.slots["writer"].config_options[0]["currentValue"],
            json!("gemini-2.5-pro")
        );
        assert_eq!(snap_reviewer.slots["writer"].pending_permissions.len(), 1);

        // Switching to uninitialized architect slot falls back cwd & parent warning to connect defaults
        // without losing writer or reviewer sessions.
        let snap_arch = project_pool_status_snapshot(
            base,
            &slots,
            AcpRoleSlot::Architect,
            Some("/connect-cwd"),
            Some("connect warning"),
            &all_pending,
            Some(&binding),
        );
        assert_eq!(snap_arch.active_slot, "architect");
        assert_eq!(snap_arch.active_session_id, None);
        assert_eq!(snap_arch.cwd.as_deref(), Some("/connect-cwd"));
        assert_eq!(
            snap_arch.parent_code_repo_warning.as_deref(),
            Some("connect warning")
        );
        assert!(snap_arch.pending_permissions.is_empty());
        assert_eq!(snap_arch.slots.len(), 2);

        // Strict command slot resolution prevents cross-slot session mismatch.
        assert_eq!(
            resolve_live_slot_for_command(
                &slots,
                AcpRoleSlot::Writer,
                "sess-reviewer",
                Some("reviewer")
            )
            .unwrap()
            .slot,
            AcpRoleSlot::Reviewer
        );
        assert!(resolve_live_slot_for_command(
            &slots,
            AcpRoleSlot::Writer,
            "sess-writer",
            Some("reviewer")
        )
        .is_err());
        assert!(resolve_live_slot_for_command(
            &slots,
            AcpRoleSlot::Writer,
            "sess-writer",
            Some("architect")
        )
        .is_err());
        assert_eq!(
            resolve_live_slot_for_command(&slots, AcpRoleSlot::Writer, "sess-reviewer", None)
                .unwrap()
                .slot,
            AcpRoleSlot::Reviewer
        );
        assert!(
            resolve_live_slot_for_command(&slots, AcpRoleSlot::Writer, "sess-unknown", None)
                .is_err()
        );
    }

    #[tokio::test]
    async fn resetting_reviewer_slot_drains_only_reviewer_permissions_keeping_writer_intact() {
        let pending: PendingPermissionMap = Arc::new(Mutex::new(HashMap::new()));
        let make_entry = |id: i64, sid: &str, slot: &str, title: &str| {
            let mut info = parse_permission_request(
                id.to_string(),
                &json!({ "sessionId": sid, "title": title }),
            );
            info.slot = Some(slot.to_string());
            PendingPermissionEntry {
                rpc_id: json!(id),
                info,
            }
        };
        {
            let mut map = pending.lock().await;
            map.insert(
                "10".to_string(),
                make_entry(10, "sess-writer", "writer", "Writer draft"),
            );
            map.insert(
                "20".to_string(),
                make_entry(20, "sess-reviewer-1", "reviewer", "Reviewer read 1"),
            );
            map.insert(
                "21".to_string(),
                make_entry(21, "sess-reviewer-1", "reviewer", "Reviewer read 2"),
            );
            map.insert(
                "30".to_string(),
                make_entry(30, "sess-arch-old", "architect", "Stale architect"),
            );
        }

        // Writer has an active in-flight prompt guard that MUST remain unaffected.
        let writer_in_flight = Arc::new(AtomicBool::new(false));
        let _writer_guard = InFlightPromptGuard::try_acquire(Arc::clone(&writer_in_flight))
            .expect("writer guard must acquire");

        // Pre-RPC drain of old reviewer session cancels ONLY reviewer-1 permissions.
        let (stdin_tx, mut stdin_rx) = tokio::io::duplex(4096);
        let shared_stdin = Arc::new(Mutex::new(stdin_tx));
        let mut drained =
            drain_session_permissions(&pending, &shared_stdin, "sess-reviewer-1").await;
        drained.sort_by(|a, b| a.request_id.cmp(&b.request_id));
        assert_eq!(
            drained,
            vec![
                DrainedPermission {
                    request_id: "20".to_string(),
                    session_id: "sess-reviewer-1".to_string(),
                    slot: Some("reviewer".to_string()),
                },
                DrainedPermission {
                    request_id: "21".to_string(),
                    session_id: "sess-reviewer-1".to_string(),
                    slot: Some("reviewer".to_string()),
                },
            ]
        );
        drop(shared_stdin);

        let mut reader = BufReader::new(&mut stdin_rx);
        let mut cancelled_ids = Vec::new();
        loop {
            match read_bounded_stdout_line(&mut reader, 4096).await.unwrap() {
                BoundedLineOutcome::Eof => break,
                BoundedLineOutcome::Line(line) => {
                    let v: Value = serde_json::from_str(&line).unwrap();
                    assert_eq!(v["result"]["outcome"]["outcome"], json!("cancelled"));
                    cancelled_ids.push(v["id"].as_i64().unwrap());
                }
                other => panic!("unexpected outcome: {other:?}"),
            }
        }
        cancelled_ids.sort();
        assert_eq!(cancelled_ids, vec![20, 21]);

        // Writer's permission and in-flight guard remain completely intact.
        assert!(writer_in_flight.load(Ordering::Acquire));
        {
            let remaining = pending.lock().await;
            assert!(remaining.contains_key("10"));
            assert!(remaining.contains_key("30"));
            assert!(!remaining.contains_key("20"));
            assert!(!remaining.contains_key("21"));
        }

        // Post-RPC unmapped drain keeps all live slots (writer + new reviewer-2) and cancels late/unmapped ones.
        {
            let mut map = pending.lock().await;
            map.insert(
                "22".to_string(),
                make_entry(22, "sess-reviewer-1", "reviewer", "Late reviewer-1"),
            );
            map.insert(
                "23".to_string(),
                make_entry(23, "sess-reviewer-2", "reviewer", "Live reviewer-2"),
            );
        }
        let live_ids: HashSet<String> = ["sess-writer".to_string(), "sess-reviewer-2".to_string()]
            .into_iter()
            .collect();
        let (stdin_tx2, mut stdin_rx2) = tokio::io::duplex(4096);
        let shared_stdin2 = Arc::new(Mutex::new(stdin_tx2));
        let mut unmapped =
            drain_unmapped_session_permissions(&pending, &shared_stdin2, &live_ids).await;
        unmapped.sort_by(|a, b| a.request_id.cmp(&b.request_id));
        assert_eq!(
            unmapped
                .iter()
                .map(|d| (
                    d.request_id.as_str(),
                    d.session_id.as_str(),
                    d.slot.as_deref()
                ))
                .collect::<Vec<_>>(),
            vec![
                ("22", "sess-reviewer-1", Some("reviewer")),
                ("30", "sess-arch-old", Some("architect")),
            ]
        );
        drop(shared_stdin2);

        let mut reader2 = BufReader::new(&mut stdin_rx2);
        let mut unmapped_ids = Vec::new();
        loop {
            match read_bounded_stdout_line(&mut reader2, 4096).await.unwrap() {
                BoundedLineOutcome::Eof => break,
                BoundedLineOutcome::Line(line) => {
                    let v: Value = serde_json::from_str(&line).unwrap();
                    assert_eq!(v["result"]["outcome"]["outcome"], json!("cancelled"));
                    unmapped_ids.push(v["id"].as_i64().unwrap());
                }
                other => panic!("unexpected outcome: {other:?}"),
            }
        }
        unmapped_ids.sort();
        assert_eq!(unmapped_ids, vec![22, 30]);

        // Verify permission_resolved helper emits additive sessionId and slot.
        let resolved_evt = build_permission_resolved_event(
            &unmapped[0].request_id,
            None,
            Some(&unmapped[0].session_id),
            unmapped[0].slot.as_deref(),
        );
        assert_eq!(resolved_evt["kind"], json!("permission_resolved"));
        assert_eq!(resolved_evt["requestId"], json!("22"));
        assert_eq!(resolved_evt["optionId"], Value::Null);
        assert_eq!(resolved_evt["sessionId"], json!("sess-reviewer-1"));
        assert_eq!(resolved_evt["slot"], json!("reviewer"));

        // Full disconnect_inner path (`drain_pending_permissions`) still drains ALL remaining slots.
        let (stdin_tx3, mut stdin_rx3) = tokio::io::duplex(4096);
        let shared_stdin3 = Arc::new(Mutex::new(stdin_tx3));
        let mut all_drained = drain_pending_permissions(&pending, &shared_stdin3).await;
        all_drained.sort();
        assert_eq!(all_drained, vec!["10".to_string(), "23".to_string()]);
        assert!(pending.lock().await.is_empty());
        drop(shared_stdin3);

        let mut reader3 = BufReader::new(&mut stdin_rx3);
        let mut disconnect_ids = Vec::new();
        loop {
            match read_bounded_stdout_line(&mut reader3, 4096).await.unwrap() {
                BoundedLineOutcome::Eof => break,
                BoundedLineOutcome::Line(line) => {
                    let v: Value = serde_json::from_str(&line).unwrap();
                    assert_eq!(v["result"]["outcome"]["outcome"], json!("cancelled"));
                    disconnect_ids.push(v["id"].as_i64().unwrap());
                }
                other => panic!("unexpected outcome: {other:?}"),
            }
        }
        disconnect_ids.sort();
        assert_eq!(disconnect_ids, vec![10, 23]);
    }

    #[test]
    fn in_flight_prompt_guards_are_isolated_per_slot() {
        let writer_flag = Arc::new(AtomicBool::new(false));
        let reviewer_flag = Arc::new(AtomicBool::new(false));

        let writer_guard = InFlightPromptGuard::try_acquire(Arc::clone(&writer_flag))
            .expect("writer prompt must acquire");
        assert!(
            InFlightPromptGuard::try_acquire(Arc::clone(&writer_flag)).is_err(),
            "same slot must reject overlapping prompt"
        );

        // Reviewer slot acquires independently while writer is in flight.
        let reviewer_guard = InFlightPromptGuard::try_acquire(Arc::clone(&reviewer_flag))
            .expect("reviewer prompt must not contend with writer slot");
        assert!(
            InFlightPromptGuard::try_acquire(Arc::clone(&reviewer_flag)).is_err(),
            "reviewer slot must reject its own overlap"
        );
        assert!(writer_flag.load(Ordering::Acquire));
        assert!(reviewer_flag.load(Ordering::Acquire));

        // Dropping reviewer guard frees ONLY reviewer; writer remains locked.
        drop(reviewer_guard);
        assert!(!reviewer_flag.load(Ordering::Acquire));
        assert!(writer_flag.load(Ordering::Acquire));
        let reviewer_guard_2 = InFlightPromptGuard::try_acquire(Arc::clone(&reviewer_flag))
            .expect("reviewer must re-acquire immediately after drop");
        drop(reviewer_guard_2);

        // Dropping writer guard frees writer.
        drop(writer_guard);
        assert!(!writer_flag.load(Ordering::Acquire));
        assert!(InFlightPromptGuard::try_acquire(Arc::clone(&writer_flag)).is_ok());
    }

    #[tokio::test]
    async fn demux_loop_routes_config_updates_and_events_with_slot_and_enforces_epoch_and_strict_session_match(
    ) {
        struct MultiSlotMockDemuxSink {
            my_epoch: u64,
            conn_epoch: Arc<AtomicU64>,
            slots: Arc<Mutex<HashMap<AcpRoleSlot, AcpSlotSession>>>,
            active_slot: Arc<Mutex<AcpRoleSlot>>,
            pending_permissions: PendingPermissionMap,
            events: Arc<std::sync::Mutex<Vec<Value>>>,
            client_replies: Arc<Mutex<Vec<Value>>>,
        }

        impl DemuxSessionSink for MultiSlotMockDemuxSink {
            fn is_epoch_active(&self) -> bool {
                self.conn_epoch.load(Ordering::Acquire) == self.my_epoch
            }

            fn resolve_rpc_response<'a>(
                &'a self,
                _key: String,
                _result: Result<Value, AcpRpcError>,
            ) -> BoxFuture<'a, ()> {
                Box::pin(async {})
            }

            fn write_client_reply<'a>(
                &'a self,
                payload: Value,
            ) -> BoxFuture<'a, Result<(), String>> {
                Box::pin(async move {
                    self.client_replies.lock().await.push(payload);
                    Ok(())
                })
            }

            fn insert_pending_permission<'a>(
                &'a self,
                req_key: String,
                entry: PendingPermissionEntry,
            ) -> BoxFuture<'a, ()> {
                Box::pin(async move {
                    self.pending_permissions.lock().await.insert(req_key, entry);
                })
            }

            fn update_config_options<'a>(
                &'a self,
                evt_sid: Option<String>,
                opts: Vec<Value>,
            ) -> BoxFuture<'a, ()> {
                Box::pin(async move {
                    let active_slot = *self.active_slot.lock().await;
                    let mut slots = self.slots.lock().await;
                    apply_config_options_update_to_slots(
                        &mut slots,
                        active_slot,
                        evt_sid.as_deref(),
                        opts,
                    );
                })
            }

            fn resolve_slot_for_session<'a>(
                &'a self,
                session_id: Option<&'a str>,
            ) -> BoxFuture<'a, Option<String>> {
                Box::pin(async move {
                    let active_slot = *self.active_slot.lock().await;
                    let slots = self.slots.lock().await;
                    resolve_slot_for_session_in_pool(&slots, active_slot, session_id)
                        .map(|s| s.as_str().to_string())
                })
            }

            fn emit_event(&self, payload: Value) {
                self.events.lock().unwrap().push(payload);
            }

            fn on_loop_exit<'a>(&'a self) -> BoxFuture<'a, ()> {
                Box::pin(async move {
                    if self.is_epoch_active() {
                        self.emit_event(json!({ "kind": "disconnected", "reason": "eof" }));
                    }
                })
            }
        }

        let make_slot = |slot: AcpRoleSlot, sid: &str| AcpSlotSession {
            slot,
            session_id: sid.to_string(),
            cwd: "/novel".to_string(),
            config_options: Vec::new(),
            attached_local_mcp: false,
            local_mcp_scope: None,
            effective_mcp_scope: None,
            local_mcp_profile: None,
            allow_full_legacy: false,
            attached_mcp_binding: None,
            parent_code_repo_warning: None,
            extra_mcp_servers: Vec::new(),
            in_flight_prompt: Arc::new(AtomicBool::new(false)),
        };

        // 1) Empty slots pool MUST reject `(Some(_), None)` config updates without leaking.
        let mut empty_slots = HashMap::new();
        assert!(!apply_config_options_update_to_slots(
            &mut empty_slots,
            AcpRoleSlot::Writer,
            Some("sess-ghost"),
            vec![json!({ "id": "model", "value": "gemini" })],
        ));
        assert!(empty_slots.is_empty());

        // 2) Active multi-slot routing over real duplex demux loop.
        let epoch = Arc::new(AtomicU64::new(1));
        let slots = Arc::new(Mutex::new(HashMap::from([
            (
                AcpRoleSlot::Writer,
                make_slot(AcpRoleSlot::Writer, "sess-writer"),
            ),
            (
                AcpRoleSlot::Reviewer,
                make_slot(AcpRoleSlot::Reviewer, "sess-reviewer"),
            ),
        ])));
        let active_slot = Arc::new(Mutex::new(AcpRoleSlot::Writer));
        let pending_perms: PendingPermissionMap = Arc::new(Mutex::new(HashMap::new()));
        let events = Arc::new(std::sync::Mutex::new(Vec::new()));
        let replies = Arc::new(Mutex::new(Vec::new()));

        let sink = MultiSlotMockDemuxSink {
            my_epoch: 1,
            conn_epoch: Arc::clone(&epoch),
            slots: Arc::clone(&slots),
            active_slot: Arc::clone(&active_slot),
            pending_permissions: Arc::clone(&pending_perms),
            events: Arc::clone(&events),
            client_replies: Arc::clone(&replies),
        };
        let (mut writer, reader) = tokio::io::duplex(16 * 1024);
        let task = tokio::spawn(async move {
            run_stdout_demux_loop(BufReader::new(reader), sink, MAX_ACP_STDOUT_LINE_BYTES).await;
        });

        let frames = [
            // Reviewer config update routes ONLY to reviewer slot.
            json!({
                "jsonrpc": "2.0",
                "method": "session/update",
                "params": {
                    "sessionId": "sess-reviewer",
                    "update": {
                        "sessionUpdate": "config_option_update",
                        "configOptions": [{ "id": "model", "currentValue": "gemini-flash" }]
                    }
                }
            }),
            // Unmapped sessionId MUST NOT leak into writer or reviewer.
            json!({
                "jsonrpc": "2.0",
                "method": "session/update",
                "params": {
                    "sessionId": "sess-unknown",
                    "update": {
                        "sessionUpdate": "config_option_update",
                        "configOptions": [{ "id": "model", "currentValue": "leaked-model" }]
                    }
                }
            }),
            // Session-less config update routes to active_slot (writer).
            json!({
                "jsonrpc": "2.0",
                "method": "session/update",
                "params": {
                    "update": {
                        "sessionUpdate": "config_option_update",
                        "configOptions": [{ "id": "model", "currentValue": "gemini-pro" }]
                    }
                }
            }),
            // Permission request for reviewer carries slot == "reviewer".
            json!({
                "jsonrpc": "2.0",
                "id": 77,
                "method": "session/request_permission",
                "params": {
                    "sessionId": "sess-reviewer",
                    "title": "Read canon",
                    "options": [{ "optionId": "allow_once", "name": "Allow once" }]
                }
            }),
        ];
        for frame in frames {
            let mut line = serde_json::to_string(&frame).unwrap();
            line.push('\n');
            writer.write_all(line.as_bytes()).await.unwrap();
        }
        drop(writer);
        task.await.unwrap();

        {
            let guard = slots.lock().await;
            assert_eq!(
                guard[&AcpRoleSlot::Reviewer].config_options,
                vec![json!({ "id": "model", "currentValue": "gemini-flash" })]
            );
            assert_eq!(
                guard[&AcpRoleSlot::Writer].config_options,
                vec![json!({ "id": "model", "currentValue": "gemini-pro" })]
            );
        }
        {
            let perms = pending_perms.lock().await;
            assert_eq!(perms["n:77"].info.slot.as_deref(), Some("reviewer"));
        }
        {
            let evts = events.lock().unwrap();
            let rev_update = evts
                .iter()
                .find(|e| {
                    e["kind"] == "session_update"
                        && e["params"]["sessionId"] == json!("sess-reviewer")
                })
                .expect("reviewer session_update emitted");
            assert_eq!(rev_update["slot"], json!("reviewer"));

            let unknown_update = evts
                .iter()
                .find(|e| {
                    e["kind"] == "session_update"
                        && e["params"]["sessionId"] == json!("sess-unknown")
                })
                .expect("unknown session_update emitted");
            assert!(
                unknown_update.get("slot").is_none(),
                "unmapped session must not receive a guessed slot"
            );

            let perm_evt = evts
                .iter()
                .find(|e| e["kind"] == "permission_request")
                .expect("permission_request emitted");
            assert_eq!(perm_evt["slot"], json!("reviewer"));
            assert_eq!(perm_evt["permission"]["slot"], json!("reviewer"));
        }

        // 3) Stale epoch MUST drop frames & suppress all events/mutations.
        epoch.fetch_add(1, Ordering::AcqRel);
        let stale_events = Arc::new(std::sync::Mutex::new(Vec::new()));
        let stale_sink = MultiSlotMockDemuxSink {
            my_epoch: 1,
            conn_epoch: Arc::clone(&epoch),
            slots: Arc::clone(&slots),
            active_slot: Arc::clone(&active_slot),
            pending_permissions: Arc::clone(&pending_perms),
            events: Arc::clone(&stale_events),
            client_replies: Arc::clone(&replies),
        };
        let (mut stale_writer, stale_reader) = tokio::io::duplex(4096);
        let stale_task = tokio::spawn(async move {
            run_stdout_demux_loop(
                BufReader::new(stale_reader),
                stale_sink,
                MAX_ACP_STDOUT_LINE_BYTES,
            )
            .await;
        });
        let stale_frame = format!(
            "{}\n",
            json!({
                "jsonrpc": "2.0",
                "method": "session/update",
                "params": {
                    "sessionId": "sess-writer",
                    "update": {
                        "sessionUpdate": "config_option_update",
                        "configOptions": [{ "id": "model", "currentValue": "stale-overwrite" }]
                    }
                }
            })
        );
        let _ = stale_writer.write_all(stale_frame.as_bytes()).await;
        drop(stale_writer);
        stale_task.await.unwrap();

        assert!(stale_events.lock().unwrap().is_empty());
        assert_eq!(
            slots.lock().await[&AcpRoleSlot::Writer].config_options,
            vec![json!({ "id": "model", "currentValue": "gemini-pro" })]
        );
    }

    #[test]
    fn poison_safe_exit_guard_recovers_from_poisoned_mutex_and_respects_epoch() {
        let guard: Arc<std::sync::Mutex<Option<(u64, ProcessTree)>>> =
            Arc::new(std::sync::Mutex::new(None));

        #[cfg(windows)]
        let mut maybe_child = {
            let child = std::process::Command::new("cmd")
                .args(["/c", "ping", "-n", "15", "127.0.0.1"])
                .stdout(std::process::Stdio::null())
                .stderr(std::process::Stdio::null())
                .spawn()
                .expect("spawn dummy child");
            if let Some(tree) = process_tree::attach_pid(child.id()) {
                *guard.lock().unwrap() = Some((2, tree));
            }
            Some(child)
        };

        // Intentionally poison the mutex while it holds epoch 2's entry.
        let poison_clone = Arc::clone(&guard);
        let _ = std::thread::spawn(move || {
            let _held = poison_clone.lock().unwrap();
            panic!("intentional poison to test epoch-fenced recovery");
        })
        .join();
        assert!(guard.is_poisoned());

        // Stale epoch 1 MUST recover without panicking/deadlocking and MUST NOT clear epoch 2.
        clear_exit_guard_if_epoch(&guard, 1);
        #[cfg(windows)]
        {
            let inner = match guard.lock() {
                Ok(g) => g,
                Err(p) => p.into_inner(),
            };
            assert!(
                inner.as_ref().is_some_and(|(ep, _)| *ep == 2),
                "stale epoch must preserve newer epoch entry even when mutex is poisoned"
            );
        }

        // Matching epoch 2 MUST recover from poisoned mutex and clear the entry.
        clear_exit_guard_if_epoch(&guard, 2);
        {
            let inner = match guard.lock() {
                Ok(g) => g,
                Err(p) => p.into_inner(),
            };
            assert!(
                inner.is_none(),
                "matching epoch must clear exit_guard even when mutex is poisoned"
            );
        }

        #[cfg(windows)]
        if let Some(ref mut child) = maybe_child {
            let _ = child.kill();
            let _ = child.wait();
        }

        // `stop_sync` also recovers from poisoned `exit_guard`s and bumps `conn_epoch` on EVERY slot.
        let state = AntigravityAcpState::default();
        let before_epochs: Vec<(AcpRoleSlot, u64)> = AcpRoleSlot::ALL
            .into_iter()
            .map(|slot| (slot, state.slot_container(slot).current_epoch()))
            .collect();
        for slot in AcpRoleSlot::ALL {
            let state_guard = Arc::clone(&state.slot_container(slot).exit_guard);
            let _ = std::thread::spawn(move || {
                let _g = state_guard.lock().unwrap();
                panic!("poison slot exit_guard");
            })
            .join();
            assert!(state.slot_container(slot).exit_guard.is_poisoned());
        }
        state.stop_sync();
        for (slot, before_ep) in before_epochs {
            assert_eq!(
                state.slot_container(slot).current_epoch(),
                before_ep + 1,
                "stop_sync must bump epoch for slot {}",
                slot.as_str()
            );
        }
    }

    #[test]
    fn slot_reset_guard_blocks_same_slot_allows_parallel_slot_and_recovers_from_poison() {
        let resetting: ResettingSlotsSet = Arc::new(std::sync::Mutex::new(HashSet::new()));

        assert!(!SlotResetGuard::is_resetting(
            &resetting,
            AcpRoleSlot::Writer
        ));
        assert!(!SlotResetGuard::is_resetting(
            &resetting,
            AcpRoleSlot::Reviewer
        ));

        // Acquire on Writer marks Writer resetting and blocks concurrent acquire on Writer.
        let writer_guard = SlotResetGuard::try_acquire(Arc::clone(&resetting), AcpRoleSlot::Writer)
            .expect("initial writer acquire must succeed");
        assert!(SlotResetGuard::is_resetting(
            &resetting,
            AcpRoleSlot::Writer
        ));

        let dup_err = SlotResetGuard::try_acquire(Arc::clone(&resetting), AcpRoleSlot::Writer)
            .err()
            .expect("concurrent acquire on same slot must be rejected");
        assert!(
            dup_err.contains("writer") && dup_err.contains("resetting"),
            "unexpected error: {dup_err}"
        );

        // Parallel acquire on another slot (Reviewer) MUST succeed independently.
        let reviewer_guard =
            SlotResetGuard::try_acquire(Arc::clone(&resetting), AcpRoleSlot::Reviewer)
                .expect("parallel acquire on another slot must succeed");
        assert!(SlotResetGuard::is_resetting(
            &resetting,
            AcpRoleSlot::Reviewer
        ));

        // Dropping Writer releases only Writer while Reviewer remains resetting.
        drop(writer_guard);
        assert!(!SlotResetGuard::is_resetting(
            &resetting,
            AcpRoleSlot::Writer
        ));
        assert!(SlotResetGuard::is_resetting(
            &resetting,
            AcpRoleSlot::Reviewer
        ));

        // Intentionally poison the mutex while Reviewer is still held; drop & re-acquire MUST recover.
        let poison_clone = Arc::clone(&resetting);
        let _ = std::thread::spawn(move || {
            let _held = poison_clone.lock().unwrap();
            panic!("intentional poison to test poison-safe SlotResetGuard");
        })
        .join();
        assert!(resetting.is_poisoned());
        assert!(SlotResetGuard::is_resetting(
            &resetting,
            AcpRoleSlot::Reviewer
        ));

        drop(reviewer_guard);
        assert!(!SlotResetGuard::is_resetting(
            &resetting,
            AcpRoleSlot::Reviewer
        ));

        // Re-acquiring Reviewer after poisoned drop MUST succeed and release cleanly on drop.
        let reacquired = SlotResetGuard::try_acquire(Arc::clone(&resetting), AcpRoleSlot::Reviewer)
            .expect("re-acquire after poison-safe drop must succeed");
        assert!(SlotResetGuard::is_resetting(
            &resetting,
            AcpRoleSlot::Reviewer
        ));
        drop(reacquired);
        assert!(!SlotResetGuard::is_resetting(
            &resetting,
            AcpRoleSlot::Reviewer
        ));
    }

    struct MockMcpAttachmentSource {
        state: std::sync::Mutex<Option<(u16, String, LocalMcpBinding)>>,
        profile_tokens: std::sync::Mutex<Option<crate::mcp_server::ProfileTokens>>,
        on_query_fingerprint: Option<Box<dyn Fn() + Send + Sync>>,
    }

    impl MockMcpAttachmentSource {
        fn with_running(port: u16, token: &str, binding: LocalMcpBinding) -> Self {
            Self {
                state: std::sync::Mutex::new(Some((port, token.to_string(), binding))),
                profile_tokens: std::sync::Mutex::new(None),
                on_query_fingerprint: None,
            }
        }

        fn with_profile_tokens(
            port: u16,
            tokens: crate::mcp_server::ProfileTokens,
            scope: SessionScope,
            generation: u64,
        ) -> Self {
            let binding = LocalMcpBinding {
                port,
                scope,
                token_fingerprint: tokens.combined_fingerprint(),
                generation,
            };
            Self {
                state: std::sync::Mutex::new(Some((port, String::new(), binding))),
                profile_tokens: std::sync::Mutex::new(Some(tokens)),
                on_query_fingerprint: None,
            }
        }

        fn set(&self, next: Option<(u16, String, LocalMcpBinding)>) {
            *self.state.lock().unwrap() = next;
        }
    }

    impl McpAttachmentSource for MockMcpAttachmentSource {
        fn running_binding_fingerprint<'a>(
            &'a self,
        ) -> Pin<Box<dyn Future<Output = Option<LocalMcpBinding>> + Send + 'a>> {
            Box::pin(async move {
                if let Some(cb) = &self.on_query_fingerprint {
                    cb();
                }
                self.state
                    .lock()
                    .unwrap()
                    .as_ref()
                    .map(|(_, _, b)| b.clone())
            })
        }

        fn running_connection_info_with_binding(
            &self,
            profile: ToolProfile,
        ) -> RunningConnectionFuture<'_> {
            Box::pin(async move {
                let scoped = self
                    .profile_tokens
                    .lock()
                    .unwrap()
                    .as_ref()
                    .map(|tokens| tokens.token_for(profile).to_string());
                self.state
                    .lock()
                    .unwrap()
                    .clone()
                    .map(|(port, fallback_token, binding)| {
                        (port, scoped.unwrap_or(fallback_token), binding)
                    })
            })
        }
    }

    async fn install_test_slot_connection(
        state: &AntigravityAcpState,
        slot: AcpRoleSlot,
        session_id: &str,
        cwd: &str,
        supports_load_session: Option<bool>,
        attached_binding: Option<LocalMcpBinding>,
        events: Arc<std::sync::Mutex<Vec<Value>>>,
    ) -> (
        tokio::io::DuplexStream,
        tokio::io::DuplexStream,
        tokio::task::JoinHandle<()>,
    ) {
        let container = state.slot_container(slot);
        let my_epoch = container.bump_epoch();
        let (stdin_tx, stdin_rx) = tokio::io::duplex(8192);
        let (stdout_tx, stdout_rx) = tokio::io::duplex(8192);
        let stdin_writer: AcpStdinWriter = Arc::new(Mutex::new(Box::new(stdin_tx)));
        let pending_rpc: PendingRpcMap = Arc::new(Mutex::new(HashMap::new()));
        let pending_permissions: PendingPermissionMap = Arc::new(Mutex::new(HashMap::new()));

        let mut slots = HashMap::new();
        slots.insert(
            slot,
            AcpSlotSession {
                slot,
                session_id: session_id.to_string(),
                cwd: cwd.to_string(),
                config_options: Vec::new(),
                attached_local_mcp: attached_binding.is_some(),
                local_mcp_scope: attached_binding
                    .as_ref()
                    .map(|b| b.scope.as_str().to_string()),
                effective_mcp_scope: attached_binding
                    .as_ref()
                    .map(|b| slot.effective_scope(b.scope).as_str().to_string()),
                local_mcp_profile: Some(slot.default_profile().as_str().to_string()),
                allow_full_legacy: false,
                attached_mcp_binding: attached_binding,
                parent_code_repo_warning: None,
                extra_mcp_servers: Vec::new(),
                in_flight_prompt: Arc::new(AtomicBool::new(false)),
            },
        );

        let conn = ActiveAcpConnection {
            epoch: my_epoch,
            child: None,
            stdin: Arc::clone(&stdin_writer),
            next_id: AtomicU64::new(10),
            pending_rpc: Arc::clone(&pending_rpc),
            pending_permissions: Arc::clone(&pending_permissions),
            binary_path: "agy".to_string(),
            agent_name: Some("Antigravity ACP".to_string()),
            agent_version: Some("1.6.0".to_string()),
            protocol_version: Some(1),
            auth_methods: Vec::new(),
            slots,
            active_slot: slot,
            resetting_slots: Arc::new(std::sync::Mutex::new(HashSet::new())),
            connect_cwd: Some(cwd.to_string()),
            connect_parent_code_repo_warning: None,
            http_mcp_enabled: true,
            supports_http_mcp: Some(true),
            supports_load_session,
            stderr_ring: Arc::new(Mutex::new(VecDeque::new())),
        };
        *container.conn.lock().await = Some(conn);

        let sink = ProductionDemuxSink {
            my_slot: slot,
            my_epoch,
            conn_epoch: Arc::clone(&container.conn_epoch),
            pending_rpc,
            pending_permissions,
            stdin: stdin_writer,
            conn: Arc::clone(&container.conn),
            exit_guard: Arc::clone(&container.exit_guard),
            runtime: Arc::clone(&container.runtime),
            event_target: AcpEventTarget::TestSink(events),
        };
        let task = tokio::spawn(async move {
            run_stdout_demux_loop(BufReader::new(stdout_rx), sink, MAX_ACP_STDOUT_LINE_BYTES).await;
        });
        (stdin_rx, stdout_tx, task)
    }

    #[tokio::test]
    async fn architect_crash_has_zero_cascade_on_writer_and_reviewer_slots() {
        let state = AntigravityAcpState::default();
        let events = Arc::new(std::sync::Mutex::new(Vec::new()));

        let (writer_in, _writer_out, writer_task) = install_test_slot_connection(
            &state,
            AcpRoleSlot::Writer,
            "sess-writer-1",
            "/novel",
            Some(true),
            None,
            Arc::clone(&events),
        )
        .await;
        let (arch_in, arch_out, arch_task) = install_test_slot_connection(
            &state,
            AcpRoleSlot::Architect,
            "sess-arch-1",
            "/novel",
            Some(true),
            None,
            Arc::clone(&events),
        )
        .await;
        let (rev_in, _rev_out, rev_task) = install_test_slot_connection(
            &state,
            AcpRoleSlot::Reviewer,
            "sess-rev-1",
            "/novel",
            Some(true),
            None,
            Arc::clone(&events),
        )
        .await;

        let writer_ep = state.slot_container(AcpRoleSlot::Writer).current_epoch();
        let rev_ep = state.slot_container(AcpRoleSlot::Reviewer).current_epoch();

        // Install an in-flight RPC waiter and pending permission on ALL THREE slots.
        let (tx_w, mut rx_w) = oneshot::channel();
        let (tx_a, rx_a) = oneshot::channel();
        let (tx_r, mut rx_r) = oneshot::channel();
        {
            let wc = state.slot_container(AcpRoleSlot::Writer).conn.lock().await;
            let conn = wc.as_ref().unwrap();
            conn.pending_rpc.lock().await.insert("1".to_string(), tx_w);
            conn.pending_permissions.lock().await.insert(
                "perm-w".to_string(),
                PendingPermissionEntry {
                    rpc_id: json!(11),
                    info: parse_permission_request(
                        "perm-w".to_string(),
                        &json!({ "sessionId": "sess-writer-1", "title": "Write" }),
                    ),
                },
            );
        }
        {
            let ac = state
                .slot_container(AcpRoleSlot::Architect)
                .conn
                .lock()
                .await;
            let conn = ac.as_ref().unwrap();
            conn.pending_rpc.lock().await.insert("2".to_string(), tx_a);
            conn.pending_permissions.lock().await.insert(
                "perm-a".to_string(),
                PendingPermissionEntry {
                    rpc_id: json!(22),
                    info: parse_permission_request(
                        "perm-a".to_string(),
                        &json!({ "sessionId": "sess-arch-1", "title": "Architect" }),
                    ),
                },
            );
        }
        {
            let rc = state
                .slot_container(AcpRoleSlot::Reviewer)
                .conn
                .lock()
                .await;
            let conn = rc.as_ref().unwrap();
            conn.pending_rpc.lock().await.insert("3".to_string(), tx_r);
            conn.pending_permissions.lock().await.insert(
                "perm-r".to_string(),
                PendingPermissionEntry {
                    rpc_id: json!(33),
                    info: parse_permission_request(
                        "perm-r".to_string(),
                        &json!({ "sessionId": "sess-rev-1", "title": "Review" }),
                    ),
                },
            );
        }

        // Crash ONLY Architect by closing its stdout stream!
        drop(arch_out);
        arch_task.await.unwrap();

        // Architect's RPC failed, Architect's conn is cleared, resumable metadata preserved, event emitted.
        let arch_rpc_res = rx_a.await.unwrap();
        assert_eq!(arch_rpc_res.unwrap_err().code, -32098);
        assert!(state
            .slot_container(AcpRoleSlot::Architect)
            .conn
            .lock()
            .await
            .is_none());
        let resumable = state
            .slot_container(AcpRoleSlot::Architect)
            .runtime
            .get_resumable()
            .expect("architect crash must preserve resumable metadata");
        assert_eq!(resumable.session_id, "sess-arch-1");
        assert_eq!(resumable.slot, "architect");

        let emitted = events.lock().unwrap().clone();
        assert_eq!(emitted.len(), 1);
        assert_eq!(emitted[0]["kind"], json!("disconnected"));
        assert_eq!(emitted[0]["slot"], json!("architect"));
        assert_eq!(emitted[0]["reason"], json!("eof"));
        assert_eq!(emitted[0]["resumableSessionId"], json!("sess-arch-1"));

        // Writer and Reviewer remain 100% live and unperturbed!
        assert_eq!(
            state.slot_container(AcpRoleSlot::Writer).current_epoch(),
            writer_ep
        );
        assert_eq!(
            state.slot_container(AcpRoleSlot::Reviewer).current_epoch(),
            rev_ep
        );
        assert!(
            rx_w.try_recv().is_err(),
            "writer RPC waiter must stay pending"
        );
        assert!(
            rx_r.try_recv().is_err(),
            "reviewer RPC waiter must stay pending"
        );
        {
            let wc = state.slot_container(AcpRoleSlot::Writer).conn.lock().await;
            let w_conn = wc.as_ref().expect("writer must stay connected");
            assert!(w_conn
                .pending_permissions
                .lock()
                .await
                .contains_key("perm-w"));
        }
        {
            let rc = state
                .slot_container(AcpRoleSlot::Reviewer)
                .conn
                .lock()
                .await;
            let r_conn = rc.as_ref().expect("reviewer must stay connected");
            assert!(r_conn
                .pending_permissions
                .lock()
                .await
                .contains_key("perm-r"));
        }

        let snap = status_snapshot_from_state(&state, None).await;
        assert!(snap.connected);
        assert!(snap.slots.contains_key("writer"));
        assert!(snap.slots.contains_key("reviewer"));
        assert!(!snap.slots.contains_key("architect"));
        assert_eq!(snap.resumable_slots["architect"].session_id, "sess-arch-1");

        // Clean shutdown
        drop(arch_in);
        state.stop_sync();
        drop(writer_in);
        drop(rev_in);
        writer_task.abort();
        rev_task.abort();
    }

    #[tokio::test]
    async fn stale_epoch_demux_exit_never_evicts_newer_slot_connection() {
        let state = AntigravityAcpState::default();
        let events = Arc::new(std::sync::Mutex::new(Vec::new()));
        let container = state.slot_container(AcpRoleSlot::Writer);

        let (_rx1, tx1, task1) = install_test_slot_connection(
            &state,
            AcpRoleSlot::Writer,
            "sess-old",
            "/novel",
            Some(true),
            None,
            Arc::clone(&events),
        )
        .await;
        // Reconnect Writer immediately -> bumps epoch to 2 and replaces container.conn!
        let (rx2, _tx2, task2) = install_test_slot_connection(
            &state,
            AcpRoleSlot::Writer,
            "sess-new",
            "/novel",
            Some(true),
            None,
            Arc::clone(&events),
        )
        .await;
        let new_epoch = container.current_epoch();

        // Stale epoch-1 stdout hits EOF.
        drop(tx1);
        task1.await.unwrap();

        // Epoch-2 connection and runtime MUST NOT be evicted, and NO disconnected event emitted.
        assert_eq!(container.current_epoch(), new_epoch);
        let guard = container.conn.lock().await;
        assert_eq!(
            guard
                .as_ref()
                .map(|c| c.slots[&AcpRoleSlot::Writer].session_id.as_str()),
            Some("sess-new")
        );
        assert!(events.lock().unwrap().is_empty());

        drop(guard);
        state.stop_sync();
        drop(rx2);
        task2.abort();
    }

    #[tokio::test]
    async fn explicit_slot_disconnect_leaves_other_slots_connected() {
        let state = AntigravityAcpState::default();
        let events = Arc::new(std::sync::Mutex::new(Vec::new()));

        let (_in_w, _out_w, task_w) = install_test_slot_connection(
            &state,
            AcpRoleSlot::Writer,
            "sess-w",
            "/novel",
            Some(true),
            None,
            Arc::clone(&events),
        )
        .await;
        let (_in_r, _out_r, task_r) = install_test_slot_connection(
            &state,
            AcpRoleSlot::Reviewer,
            "sess-r",
            "/novel",
            Some(true),
            None,
            Arc::clone(&events),
        )
        .await;

        let target = AcpEventTarget::TestSink(Arc::clone(&events));
        disconnect_inner(&state, Some(AcpRoleSlot::Reviewer), Some(&target)).await;

        assert!(state
            .slot_container(AcpRoleSlot::Reviewer)
            .conn
            .lock()
            .await
            .is_none());
        assert!(state
            .slot_container(AcpRoleSlot::Writer)
            .conn
            .lock()
            .await
            .is_some());
        let emitted = events.lock().unwrap().clone();
        assert_eq!(emitted.len(), 1);
        assert_eq!(emitted[0]["kind"], json!("disconnected"));
        assert_eq!(emitted[0]["slot"], json!("reviewer"));
        assert_eq!(emitted[0]["reason"], json!("closed"));

        state.stop_sync();
        task_w.abort();
        task_r.abort();
    }

    #[tokio::test]
    async fn load_session_requires_capability_enforces_profile_lock_and_sends_session_load_rpc() {
        let state = AntigravityAcpState::default();
        let events = Arc::new(std::sync::Mutex::new(Vec::new()));
        let event_target = AcpEventTarget::TestSink(Arc::clone(&events));

        let temp_dir = std::env::temp_dir().join(format!(
            "qmai-acp-load-test-{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&temp_dir).unwrap();
        let cwd_str = temp_dir.to_string_lossy().to_string();

        let binding = LocalMcpBinding {
            port: 7400,
            scope: SessionScope::Project,
            token_fingerprint: "fp-1".to_string(),
            generation: 1,
        };
        let mcp = MockMcpAttachmentSource::with_running(7400, "secret-token-1", binding);

        // 1. Unsupported capability must fail closed cleanly before sending RPC.
        let (mut in_r, _out_r, task_r) = install_test_slot_connection(
            &state,
            AcpRoleSlot::Reviewer,
            "sess-old-r",
            &cwd_str,
            Some(false),
            None,
            Arc::clone(&events),
        )
        .await;
        let unsupported_err = load_session_on_container(
            &state,
            state.slot_container(AcpRoleSlot::Reviewer),
            &mcp,
            &event_target,
            "sess-resume-1".to_string(),
            cwd_str.clone(),
            Some(true),
            Some("reviewer".to_string()),
            false,
        )
        .await
        .expect_err("unsupported loadSession must fail closed");
        assert!(unsupported_err.contains("loadSession"));
        assert!(
            tokio::time::timeout(
                Duration::from_millis(20),
                tokio::io::AsyncReadExt::read(&mut in_r, &mut [0u8; 8])
            )
            .await
            .is_err(),
            "no RPC may be written when loadSession capability is absent"
        );
        task_r.abort();

        // 2. Hard-locked Reviewer profile rejects writer-sub before sending RPC.
        let (_in_r2, _out_r2, task_r2) = install_test_slot_connection(
            &state,
            AcpRoleSlot::Reviewer,
            "sess-old-r2",
            &cwd_str,
            Some(true),
            None,
            Arc::clone(&events),
        )
        .await;
        let lock_err = load_session_on_container(
            &state,
            state.slot_container(AcpRoleSlot::Reviewer),
            &mcp,
            &event_target,
            "sess-resume-2".to_string(),
            cwd_str.clone(),
            Some(true),
            Some("writer-sub".to_string()),
            false,
        )
        .await
        .expect_err("reviewer profile lock must fail closed");
        assert!(lock_err.contains("hard-locked"));
        task_r2.abort();

        // 3. Valid Architect resume sends exact `session/load` JSON-RPC frame and updates state.
        state
            .slot_container(AcpRoleSlot::Architect)
            .runtime
            .set_resumable(ResumableSlotMetadata {
                slot: "architect".to_string(),
                session_id: "sess-arch-resume".to_string(),
                cwd: cwd_str.clone(),
                attach_local_mcp: true,
                mcp_profile: Some("architect".to_string()),
            });
        let (in_a, mut out_a, task_a) = install_test_slot_connection(
            &state,
            AcpRoleSlot::Architect,
            "sess-arch-prev",
            &cwd_str,
            Some(true),
            None,
            Arc::clone(&events),
        )
        .await;
        let responder = tokio::spawn(async move {
            let mut reader = BufReader::new(in_a);
            let mut line = String::new();
            let mut handled = false;
            while reader.read_line(&mut line).await.unwrap_or(0) > 0 {
                let req: Value = serde_json::from_str(&line).unwrap();
                assert_eq!(req["method"], json!("session/load"));
                assert_eq!(req["params"]["sessionId"], json!("sess-arch-resume"));
                assert_eq!(req["params"]["cwd"], json!(cwd_str));
                let mcp_url = req["params"]["mcpServers"][0]["url"].as_str().unwrap();
                assert!(mcp_url.contains("profile=architect"));
                let resp = format!(
                    "{}\n",
                    json!({
                        "jsonrpc": "2.0",
                        "id": req["id"],
                        "result": {
                            "configOptions": [{ "id": "model", "currentValue": "gemini-3-pro", "options": [] }]
                        }
                    })
                );
                out_a.write_all(resp.as_bytes()).await.unwrap();
                out_a.flush().await.unwrap();
                handled = true;
                line.clear();
            }
            assert!(
                handled,
                "responder must observe session/load RPC before shutdown"
            );
        });

        let res = load_session_on_container(
            &state,
            state.slot_container(AcpRoleSlot::Architect),
            &mcp,
            &event_target,
            "sess-arch-resume".to_string(),
            temp_dir.to_string_lossy().to_string(),
            Some(true),
            Some("architect".to_string()),
            false,
        )
        .await
        .expect("session/load must succeed");

        assert_eq!(res.slot, "architect");
        assert_eq!(res.session_id, "sess-arch-resume");
        assert!(res.attached_local_mcp);
        assert!(state
            .slot_container(AcpRoleSlot::Architect)
            .runtime
            .get_resumable()
            .is_none());

        state.stop_sync();
        task_a.abort();
        let _ = task_a.await;
        responder.await.unwrap();
        let _ = std::fs::remove_dir_all(&temp_dir);
    }

    #[tokio::test]
    async fn prompt_preflight_refreshes_stale_mcp_once_enforces_cooldown_and_fails_closed() {
        let state = AntigravityAcpState::default();
        let events = Arc::new(std::sync::Mutex::new(Vec::new()));
        let event_target = AcpEventTarget::TestSink(Arc::clone(&events));

        let binding_v1 = LocalMcpBinding {
            port: 7401,
            scope: SessionScope::Project,
            token_fingerprint: "fp-v1".to_string(),
            generation: 1,
        };
        let binding_v2 = LocalMcpBinding {
            port: 7401,
            scope: SessionScope::Project,
            token_fingerprint: "fp-v2".to_string(),
            generation: 2,
        };
        let binding_v3 = LocalMcpBinding {
            port: 7401,
            scope: SessionScope::Project,
            token_fingerprint: "fp-v3".to_string(),
            generation: 3,
        };
        let mcp = Arc::new(MockMcpAttachmentSource::with_running(
            7401,
            "token-v2",
            binding_v2.clone(),
        ));

        let (in_w, mut out_w, task_w) = install_test_slot_connection(
            &state,
            AcpRoleSlot::Writer,
            "sess-preflight",
            "/novel",
            Some(true),
            Some(binding_v1),
            Arc::clone(&events),
        )
        .await;

        let seen_methods = Arc::new(std::sync::Mutex::new(Vec::<String>::new()));
        let seen_methods_task = Arc::clone(&seen_methods);
        let responder = tokio::spawn(async move {
            let mut reader = BufReader::new(in_w);
            let mut line = String::new();
            while reader.read_line(&mut line).await.unwrap_or(0) > 0 {
                let req: Value = serde_json::from_str(&line).unwrap();
                let method = req["method"].as_str().unwrap().to_string();
                seen_methods_task.lock().unwrap().push(method.clone());
                let result = if method == "session/load" {
                    assert!(req["params"]["mcpServers"][0]["headers"][0]["value"]
                        .as_str()
                        .unwrap()
                        .contains("token-v2"));
                    json!({})
                } else if method == "session/prompt" {
                    json!({ "stopReason": "end_turn" })
                } else {
                    json!({})
                };
                let resp = format!(
                    "{}\n",
                    json!({
                        "jsonrpc": "2.0",
                        "id": req["id"],
                        "result": result,
                    })
                );
                out_w.write_all(resp.as_bytes()).await.unwrap();
                out_w.flush().await.unwrap();
                line.clear();
            }
        });

        // Default `slot: None` locates Writer cleanly, detects staleness (v1 != v2), calls `session/load`, re-verifies, then calls `session/prompt`.
        let (resolved_slot, container) =
            find_container_for_session_or_slot(&state, "sess-preflight", None)
                .await
                .unwrap();
        assert_eq!(resolved_slot, AcpRoleSlot::Writer);

        let ok_res = prompt_on_container(
            &state,
            container,
            mcp.as_ref(),
            &event_target,
            "sess-preflight".to_string(),
            "Continue ch04".to_string(),
            None,
            None,
        )
        .await
        .expect("preflight refresh must allow subsequent prompt");
        assert_eq!(ok_res.stop_reason.as_deref(), Some("end_turn"));
        assert_eq!(
            *seen_methods.lock().unwrap(),
            vec!["session/load".to_string(), "session/prompt".to_string()]
        );

        // Rotate binding again immediately (within 10s RefreshCooldown) -> MUST fail closed with ZERO new RPCs!
        mcp.set(Some((7401, "token-v3".to_string(), binding_v3)));
        let cd_err = prompt_on_container(
            &state,
            container,
            mcp.as_ref(),
            &event_target,
            "sess-preflight".to_string(),
            "Retry immediately".to_string(),
            None,
            None,
        )
        .await
        .expect_err("cooldown must block immediate repeat refresh");
        assert!(cd_err.contains("cooldown"));
        assert_eq!(
            *seen_methods.lock().unwrap(),
            vec!["session/load".to_string(), "session/prompt".to_string()],
            "no RPC may be sent when RefreshCooldown blocks"
        );

        // Clear cooldown, stop MCP server -> MUST fail closed with ZERO RPCs!
        state.pool.refresh_cooldown.clear(AcpRoleSlot::Writer);
        mcp.set(None);
        let stopped_err = prompt_on_container(
            &state,
            container,
            mcp.as_ref(),
            &event_target,
            "sess-preflight".to_string(),
            "After MCP stopped".to_string(),
            None,
            None,
        )
        .await
        .expect_err("stopped MCP server must fail closed");
        assert!(stopped_err.contains("stopped"));
        assert_eq!(
            *seen_methods.lock().unwrap(),
            vec!["session/load".to_string(), "session/prompt".to_string()]
        );

        let emitted = events.lock().unwrap().clone();
        assert_eq!(emitted.len(), 2);
        assert_eq!(emitted[0]["kind"], json!("local_mcp_stale"));
        assert_eq!(emitted[0]["slot"], json!("writer"));
        assert_eq!(emitted[1]["kind"], json!("local_mcp_stale"));
        assert_eq!(emitted[1]["reason"], json!("mcp_server_stopped"));

        state.stop_sync();
        task_w.abort();
        responder.abort();
    }

    #[tokio::test]
    async fn prompt_preflight_aborts_if_binding_rotates_again_during_session_load() {
        struct RotatingRecheckMcp {
            calls: std::sync::atomic::AtomicUsize,
        }
        impl McpAttachmentSource for RotatingRecheckMcp {
            fn running_binding_fingerprint<'a>(
                &'a self,
            ) -> Pin<Box<dyn Future<Output = Option<LocalMcpBinding>> + Send + 'a>> {
                Box::pin(async move {
                    let n = self.calls.fetch_add(1, Ordering::AcqRel);
                    let gen_num = if n == 0 { 2 } else { 3 };
                    Some(LocalMcpBinding {
                        port: 7402,
                        scope: SessionScope::Project,
                        token_fingerprint: format!("fp-v{gen_num}"),
                        generation: gen_num,
                    })
                })
            }

            fn running_connection_info_with_binding(
                &self,
                _profile: ToolProfile,
            ) -> RunningConnectionFuture<'_> {
                Box::pin(async move {
                    Some((
                        7402,
                        "token-v2".to_string(),
                        LocalMcpBinding {
                            port: 7402,
                            scope: SessionScope::Project,
                            token_fingerprint: "fp-v2".to_string(),
                            generation: 2,
                        },
                    ))
                })
            }
        }

        let state = AntigravityAcpState::default();
        let events = Arc::new(std::sync::Mutex::new(Vec::new()));
        let event_target = AcpEventTarget::TestSink(Arc::clone(&events));
        let mcp = RotatingRecheckMcp {
            calls: std::sync::atomic::AtomicUsize::new(0),
        };
        let binding_v1 = LocalMcpBinding {
            port: 7402,
            scope: SessionScope::Project,
            token_fingerprint: "fp-v1".to_string(),
            generation: 1,
        };
        let (in_w, mut out_w, task_w) = install_test_slot_connection(
            &state,
            AcpRoleSlot::Writer,
            "sess-recheck",
            "/novel",
            Some(true),
            Some(binding_v1),
            Arc::clone(&events),
        )
        .await;

        let seen_methods = Arc::new(std::sync::Mutex::new(Vec::<String>::new()));
        let seen_methods_task = Arc::clone(&seen_methods);
        let responder = tokio::spawn(async move {
            let mut reader = BufReader::new(in_w);
            let mut line = String::new();
            while reader.read_line(&mut line).await.unwrap_or(0) > 0 {
                let req: Value = serde_json::from_str(&line).unwrap();
                seen_methods_task
                    .lock()
                    .unwrap()
                    .push(req["method"].as_str().unwrap().to_string());
                let resp = format!(
                    "{}\n",
                    json!({ "jsonrpc": "2.0", "id": req["id"], "result": {} })
                );
                out_w.write_all(resp.as_bytes()).await.unwrap();
                out_w.flush().await.unwrap();
                line.clear();
            }
        });

        let err = prompt_on_container(
            &state,
            state.slot_container(AcpRoleSlot::Writer),
            &mcp,
            &event_target,
            "sess-recheck".to_string(),
            "Send despite drift".to_string(),
            None,
            None,
        )
        .await
        .expect_err("recheck drift after session/load must abort before session/prompt");
        assert!(err.contains("remained stale"));
        assert_eq!(
            *seen_methods.lock().unwrap(),
            vec!["session/load".to_string()]
        );
        let emitted = events.lock().unwrap().clone();
        assert_eq!(emitted.len(), 1);
        assert_eq!(emitted[0]["kind"], json!("local_mcp_stale"));

        state.stop_sync();
        task_w.abort();
        responder.abort();
    }

    #[test]
    fn all_acp_tauri_commands_wrap_run_guarded_async_and_app_lock() {
        let src = include_str!("antigravity_acp.rs");
        let prod_section = src.split("\nmod tests {").next().unwrap_or(src);
        let lines: Vec<&str> = prod_section.lines().collect();
        let attr_indices: Vec<usize> = lines
            .iter()
            .enumerate()
            .filter_map(|(idx, line)| (line.trim() == "#[tauri::command]").then_some(idx))
            .collect();
        assert_eq!(
            attr_indices.len(),
            11,
            "expected 11 #[tauri::command] entries in antigravity_acp.rs"
        );
        for (pos, &start) in attr_indices.iter().enumerate() {
            let end = attr_indices.get(pos + 1).copied().unwrap_or(lines.len());
            let block = lines[start..end].join("\n");
            assert!(
                block.contains("crate::panic_guard::run_guarded_async"),
                "missing run_guarded_async in ACP block: {block}"
            );
            assert!(
                block.contains("crate::app_lock::require_unlocked_async"),
                "missing require_unlocked_async in ACP block: {block}"
            );
        }
    }

    #[tokio::test]
    async fn disc_005_take_pending_permission_entry_routes_typed_keys_and_rejects_ambiguous_raw_id()
    {
        let pending: PendingPermissionMap = Arc::new(Mutex::new(HashMap::new()));
        {
            let mut map = pending.lock().await;
            map.insert(
                "n:1".to_string(),
                PendingPermissionEntry {
                    rpc_id: json!(1),
                    info: parse_permission_request(
                        "n:1".to_string(),
                        &json!({ "sessionId": "s1", "title": "Number 1" }),
                    ),
                },
            );
            map.insert(
                "s:1".to_string(),
                PendingPermissionEntry {
                    rpc_id: json!("1"),
                    info: parse_permission_request(
                        "s:1".to_string(),
                        &json!({ "sessionId": "s1", "title": "String 1" }),
                    ),
                },
            );
            map.insert(
                "s: 1 ".to_string(),
                PendingPermissionEntry {
                    rpc_id: json!(" 1 "),
                    info: parse_permission_request(
                        "s: 1 ".to_string(),
                        &json!({ "sessionId": "s1", "title": "Padded 1" }),
                    ),
                },
            );
            map.insert(
                "n:99".to_string(),
                PendingPermissionEntry {
                    rpc_id: json!(99),
                    info: parse_permission_request(
                        "n:99".to_string(),
                        &json!({ "sessionId": "s1", "title": "Number 99" }),
                    ),
                },
            );
        }

        // 冲突态下未加前缀的原始 "1" 必须 fail-closed，不得误删任一条目。
        assert!(take_pending_permission_entry(&pending, "1").await.is_none());
        assert_eq!(pending.lock().await.len(), 4);

        // 带空白的精确字符串键保留原样匹配。
        let (k_pad, e_pad) = take_pending_permission_entry(&pending, "s: 1 ")
            .await
            .expect("exact padded string key");
        assert_eq!(k_pad, "s: 1 ");
        assert_eq!(e_pad.rpc_id, json!(" 1 "));

        // 类型化键 "n:1" 与 "s:1" 互不干扰。
        let (k_num, e_num) = take_pending_permission_entry(&pending, "n:1")
            .await
            .expect("typed numeric key");
        assert_eq!(k_num, "n:1");
        assert_eq!(e_num.rpc_id, json!(1));
        assert!(pending.lock().await.contains_key("s:1"));

        let (k_str, e_str) = take_pending_permission_entry(&pending, "s:1")
            .await
            .expect("typed string key");
        assert_eq!(k_str, "s:1");
        assert_eq!(e_str.rpc_id, json!("1"));

        // 无歧义时兼容未加前缀的外部原始 ID "99"。
        let (k_raw, e_raw) = take_pending_permission_entry(&pending, "99")
            .await
            .expect("unambiguous legacy raw id");
        assert_eq!(k_raw, "n:99");
        assert_eq!(e_raw.rpc_id, json!(99));
        assert!(pending.lock().await.is_empty());
    }

    #[tokio::test]
    async fn per_profile_acp_slots_receive_isolated_tokens_and_shared_four_token_binding_without_false_staleness(
    ) {
        use crate::mcp_server::ProfileTokens;

        let tokens = ProfileTokens {
            writer_sub: "acp-tok-writer-sub-001".to_string(),
            reviewer: "acp-tok-reviewer-002".to_string(),
            architect: "acp-tok-architect-003".to_string(),
            full_legacy: "acp-tok-full-legacy-004".to_string(),
        };
        let mcp = MockMcpAttachmentSource::with_profile_tokens(
            7405,
            tokens.clone(),
            SessionScope::Project,
            1,
        );

        let fp_binding = mcp
            .running_binding_fingerprint()
            .await
            .expect("canonical 4-token binding fingerprint");
        assert_eq!(fp_binding.token_fingerprint, tokens.combined_fingerprint());
        for profile in ToolProfile::ALL {
            let (port, tok, binding) = mcp
                .running_connection_info_with_binding(profile)
                .await
                .expect("profile connection info");
            assert_eq!(port, 7405);
            assert_eq!(tok, tokens.token_for(profile));
            assert_eq!(binding, fp_binding);
            assert_eq!(
                compute_local_mcp_staleness(Some(&binding), Some(&fp_binding)),
                (false, None),
                "running_binding_fingerprint must match running_connection_info_with_binding({profile:?}).2"
            );
        }

        let state = AntigravityAcpState::default();
        let events = Arc::new(std::sync::Mutex::new(Vec::new()));
        let event_target = AcpEventTarget::TestSink(Arc::clone(&events));

        let slot_cases = [
            (AcpRoleSlot::Writer, ToolProfile::WriterSub, "sess-slot-w"),
            (AcpRoleSlot::Reviewer, ToolProfile::Reviewer, "sess-slot-r"),
            (
                AcpRoleSlot::Architect,
                ToolProfile::Architect,
                "sess-slot-a",
            ),
        ];

        let mut demux_tasks = Vec::new();
        let mut responders = Vec::new();

        for (slot, expected_profile, expected_sid) in slot_cases {
            let (in_rx, mut out_tx, demux_task) = install_test_slot_connection(
                &state,
                slot,
                "sess-initial",
                "/novel",
                Some(true),
                None,
                Arc::clone(&events),
            )
            .await;
            let tokens_clone = tokens.clone();
            let sid_owned = expected_sid.to_string();
            let responder = tokio::spawn(async move {
                let mut reader = BufReader::new(in_rx);
                let mut line = String::new();
                let mut handled = false;
                while reader.read_line(&mut line).await.unwrap_or(0) > 0 {
                    let req: Value = serde_json::from_str(&line).unwrap();
                    assert_eq!(req["method"], json!("session/new"));
                    let server = &req["params"]["mcpServers"][0];
                    assert_eq!(
                        server["url"],
                        format!(
                            "http://127.0.0.1:7405/mcp?profile={}",
                            expected_profile.as_str()
                        )
                    );
                    let auth = server["headers"][0]["value"]
                        .as_str()
                        .expect("Authorization header");
                    assert_eq!(
                        auth,
                        format!("Bearer {}", tokens_clone.token_for(expected_profile))
                    );
                    for (other_profile, other_tok) in tokens_clone.entries() {
                        if other_profile != expected_profile {
                            assert!(
                                !auth.contains(other_tok),
                                "slot `{}` must not receive `{}` token",
                                slot.as_str(),
                                other_profile.as_str()
                            );
                        }
                    }
                    assert_eq!(
                        server["headers"][1],
                        json!({ "name": "X-Niko-Profile", "value": expected_profile.as_str() })
                    );
                    let resp = format!(
                        "{}\n",
                        json!({
                            "jsonrpc": "2.0",
                            "id": req["id"],
                            "result": { "sessionId": sid_owned }
                        })
                    );
                    out_tx.write_all(resp.as_bytes()).await.unwrap();
                    out_tx.flush().await.unwrap();
                    handled = true;
                    line.clear();
                }
                assert!(handled, "responder must observe session/new RPC");
            });

            let resolved_profile =
                resolve_slot_mcp_profile(slot, None).expect("default slot profile");
            assert_eq!(resolved_profile, expected_profile);
            let res = new_session_on_container(
                &state,
                state.slot_container(slot),
                &mcp,
                &event_target,
                "/novel".to_string(),
                Some(true),
                resolved_profile,
                false,
                None,
            )
            .await
            .expect("new_session_on_container must succeed");
            assert_eq!(res.session_id, expected_sid);
            assert!(res.attached_local_mcp);
            assert_eq!(
                res.local_mcp_profile.as_deref(),
                Some(expected_profile.as_str())
            );

            demux_tasks.push(demux_task);
            responders.push(responder);
        }

        // All 3 slots share the canonical 4-token binding fingerprint -> ZERO false-positive staleness.
        let snap = status_snapshot_from_state(&state, Some(&fp_binding)).await;
        assert!(!snap.local_mcp_stale);
        assert_eq!(snap.local_mcp_stale_reason, None);
        for slot_key in ["writer", "reviewer", "architect"] {
            let slot_snap = snap
                .slots
                .get(slot_key)
                .expect("slot present in status snapshot");
            assert!(
                !slot_snap.local_mcp_stale,
                "slot {slot_key} must not be stale"
            );
            assert_eq!(slot_snap.local_mcp_stale_reason, None);
        }

        state.stop_sync();
        for task in demux_tasks {
            task.abort();
            let _ = task.await;
        }
        for responder in responders {
            responder.await.unwrap();
        }
    }
}
