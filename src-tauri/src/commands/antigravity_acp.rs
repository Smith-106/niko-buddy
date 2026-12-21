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
    any_slot_connected, disconnect_inner_with_emitter, send_rpc_request, status_snapshot_from_state,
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
use crate::err_ctx::OptionCtxExt;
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

async fn resolve_validated_connect_cwd(cwd: Option<String>) -> Result<PathBuf, String> {
    #[cfg(test)]
    {
        if let Some(trimmed_cwd) = cwd.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            crate::fs_scope::assert_path(Path::new(trimmed_cwd), crate::fs_scope::Access::Read)?;
        }
        resolve_spawn_cwd(cwd.as_deref())
    }
    #[cfg(not(test))]
    {
        let cwd_owned = cwd;
        crate::panic_guard::run_guarded_blocking(
            "antigravity_acp_validate_connect_cwd",
            move || -> Result<PathBuf, String> {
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
            },
        )
        .await
    }
}

fn record_connected_slot_state(
    state: &AntigravityAcpState,
    target_slot: AcpRoleSlot,
    effective_cwd_str: String,
    parent_code_repo_warning: Option<String>,
    http_mcp: bool,
) {
    state.set_active_slot(target_slot);
    state
        .pool
        .set_logical_connect_config(Some(LogicalConnectConfig {
            connect_cwd: Some(effective_cwd_str),
            connect_parent_code_repo_warning: parent_code_repo_warning,
            http_mcp_enabled: http_mcp,
        }));
}

#[tauri::command]
pub async fn antigravity_acp_connect<R: tauri::Runtime>(
    app: AppHandle<R>,
    state: State<'_, AntigravityAcpState>,
    cwd: Option<String>,
    enable_http_mcp: Option<bool>,
    slot: Option<String>,
) -> Result<AcpStatusSnapshot, String> {
    crate::panic_guard::run_guarded_async("antigravity_acp_connect", async move {
        crate::app_lock::require_unlocked_async().await?;
        let target_slot = resolve_acp_slot(slot.as_deref(), AcpRoleSlot::Writer)?;
        let http_mcp = enable_http_mcp.unwrap_or(false);
        let effective_cwd = resolve_validated_connect_cwd(cwd).await?;
        let event_target = AcpEventTarget::from_app_handle(app);

        let (effective_cwd_str, parent_code_repo_warning) = spawn_and_initialize_slot_connection(
            &event_target,
            &state,
            target_slot,
            &effective_cwd,
            http_mcp,
        )
        .await?;

        record_connected_slot_state(
            &state,
            target_slot,
            effective_cwd_str,
            parent_code_repo_warning,
            http_mcp,
        );

        Ok(status_snapshot_from_state(&state, None).await)
    })
    .await
}

#[tauri::command]
pub async fn antigravity_acp_disconnect<R: tauri::Runtime>(
    app: AppHandle<R>,
    state: State<'_, AntigravityAcpState>,
    slot: Option<String>,
) -> Result<(), String> {
    crate::panic_guard::run_guarded_async("antigravity_acp_disconnect", async move {
        crate::app_lock::require_unlocked_async().await?;
        let target_slot = match slot.as_deref() {
            Some(raw) => Some(resolve_acp_slot(Some(raw), AcpRoleSlot::Writer)?),
            None => None,
        };
        let emit_fn = |payload: Value| emit_acp_event(&app, payload);
        disconnect_inner_with_emitter(&state, target_slot, Some(&emit_fn)).await;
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
            rpc_target.ok_or_msg("Antigravity ACP is not connected")?;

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

async fn prepare_new_session_request(
    state: &AntigravityAcpState,
    cwd: String,
    mcp_profile: Option<&str>,
    slot: Option<&str>,
    allow_full_legacy: Option<bool>,
) -> Result<
    (
        AcpRoleSlot,
        crate::mcp_server::ToolProfile,
        bool,
        String,
        Option<String>,
    ),
    String,
> {
    // Validate explicit slot & profile strictly BEFORE spawning processes, locking connection, or issuing RPC.
    let target_slot = resolve_explicit_writer_slot(slot)?.unwrap_or_else(|| state.active_slot());
    let allow_full_legacy = allow_full_legacy.unwrap_or(false);
    let resolved_profile =
        resolve_slot_mcp_profile_with_opt_in(target_slot, mcp_profile, allow_full_legacy)?;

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
            let cwd_owned = cwd;
            crate::panic_guard::run_guarded_blocking(
                "antigravity_acp_validate_session_workspace",
                move || -> Result<(String, Option<String>), String> {
                    let trimmed_cwd = validate_session_workspace_cwd(&cwd_owned)?;
                    let warning = proto_detect_parent_code_repo_warning(Path::new(&trimmed_cwd));
                    Ok((trimmed_cwd, warning))
                },
            )
            .await?
        }
    };

    Ok((
        target_slot,
        resolved_profile,
        allow_full_legacy,
        trimmed_cwd,
        parent_code_repo_warning,
    ))
}

async fn prepare_load_session_request(
    state: &AntigravityAcpState,
    session_id: String,
    cwd: String,
    mcp_profile: Option<&str>,
    slot: Option<&str>,
    allow_full_legacy: Option<bool>,
) -> Result<(AcpRoleSlot, bool, String, String), String> {
    let target_slot = resolve_explicit_writer_slot(slot)?.unwrap_or_else(|| state.active_slot());
    let allow_full_legacy = allow_full_legacy.unwrap_or(false);
    let _ = resolve_slot_mcp_profile_with_opt_in(target_slot, mcp_profile, allow_full_legacy)?;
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
            let cwd_owned = cwd;
            crate::panic_guard::run_guarded_blocking(
                "antigravity_acp_validate_load_session_workspace",
                move || validate_session_workspace_cwd(&cwd_owned),
            )
            .await?
        }
    };

    Ok((target_slot, allow_full_legacy, trimmed_sid, trimmed_cwd))
}

#[allow(clippy::too_many_arguments)]
async fn prompt_cmd_inner(
    state: &AntigravityAcpState,
    mcp_handle: &McpServerHandle,
    event_target: &AcpEventTarget,
    session_id: String,
    text: String,
    context_title: Option<String>,
    context_text: Option<String>,
    slot: Option<String>,
) -> Result<AcpPromptResult, String> {
    if let Some(raw) = slot.as_deref() {
        let _ = resolve_acp_slot(Some(raw), AcpRoleSlot::Writer)?;
    }
    let (sid, prompt_text) = validate_prompt_inputs(&session_id, &text, context_text.as_deref())?;
    let (_, container) = find_container_for_session_or_slot(state, &sid, slot.as_deref()).await?;

    prompt_on_container(
        state,
        container,
        mcp_handle,
        event_target,
        sid,
        prompt_text,
        context_title,
        context_text,
    )
    .await
}

#[allow(clippy::too_many_arguments)]
#[tauri::command]
pub async fn antigravity_acp_new_session<R: tauri::Runtime>(
    app: AppHandle<R>,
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
        let (
            target_slot,
            resolved_profile,
            allow_full_legacy,
            trimmed_cwd,
            parent_code_repo_warning,
        ) = prepare_new_session_request(
            &state,
            cwd,
            mcp_profile.as_deref(),
            slot.as_deref(),
            allow_full_legacy,
        )
        .await?;

        let event_target = AcpEventTarget::from_app_handle(app);
        ensure_slot_connected_for_session(&event_target, &state, target_slot, &trimmed_cwd).await?;
        let container = state.slot_container(target_slot);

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
pub async fn antigravity_acp_load_session<R: tauri::Runtime>(
    app: AppHandle<R>,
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
        let (target_slot, allow_full_legacy, trimmed_sid, trimmed_cwd) =
            prepare_load_session_request(
                &state,
                session_id,
                cwd,
                mcp_profile.as_deref(),
                slot.as_deref(),
                allow_full_legacy,
            )
            .await?;

        let event_target = AcpEventTarget::from_app_handle(app);
        ensure_slot_connected_for_session(&event_target, &state, target_slot, &trimmed_cwd).await?;
        let container = state.slot_container(target_slot);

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
pub async fn antigravity_acp_prompt<R: tauri::Runtime>(
    app: AppHandle<R>,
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
        let event_target = AcpEventTarget::from_app_handle(app);
        prompt_cmd_inner(
            &state,
            &mcp_handle,
            &event_target,
            session_id,
            text,
            context_title,
            context_text,
            slot,
        )
        .await
    })
    .await
}

#[tauri::command]
pub async fn antigravity_acp_cancel<R: tauri::Runtime>(
    app: AppHandle<R>,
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
                .ok_or_msg("Antigravity ACP is not connected")?;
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
pub async fn antigravity_acp_respond_permission<R: tauri::Runtime>(
    app: AppHandle<R>,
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
#[path = "antigravity_acp_tests.rs"]
mod tests;

#[cfg(test)]
#[path = "antigravity_acp_w3c_tests.rs"]
mod w3c_tests;

#[cfg(test)]
#[path = "antigravity_acp_w3c2_tests.rs"]
mod w3c2_tests;

#[cfg(test)]
#[path = "antigravity_acp_w3c3_tests.rs"]
mod w3c3_tests;

#[cfg(test)]
#[path = "antigravity_acp_w3c5_tests.rs"]
mod w3c5_tests;
