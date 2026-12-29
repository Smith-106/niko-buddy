// Copyright (c) 2026 Niko Buddy Contributors. MIT License.
// SPDX-License-Identifier: MIT

//! ACP `session/prompt` execution and preflight stale-MCP refresh logic
//! (split from `antigravity_acp_session.rs` to stay under the maintainability size budget).

use std::sync::atomic::Ordering;
use std::sync::Arc;
use std::time::Duration;

use serde_json::{json, Value};

use super::antigravity_acp_attachments::{
    build_prompt_blocks_full, AcpPromptFileContext, AcpPromptImageAttachment,
};
use super::antigravity_acp_demux::{send_rpc_request, McpAttachmentSource};
use super::antigravity_acp_protocol::{
    build_permission_resolved_event, build_validated_extra_mcp_servers_with_vault_tokens,
    compute_local_mcp_staleness, drain_session_permissions, parse_prompt_result,
    plan_local_mcp_attachment_with_channel_secret, resolve_live_slot_for_command,
    resolve_slot_mcp_profile_with_opt_in, write_jsonrpc_line, LocalMcpAttachmentPlan,
};
use super::antigravity_acp_resilience::SlotConnectionContainer;
use super::antigravity_acp_sanitize::redact_sensitive_text;
use super::antigravity_acp_session::{perform_session_load_rpc, resolve_extra_mcp_vault_tokens};
use super::antigravity_acp_types::{
    AcpEventTarget, AcpExtraMcpServerSpec, AcpPromptResult, AcpRoleSlot, AcpStdinWriter,
    ActiveAcpConnection, AntigravityAcpState, InFlightPromptGuard, PendingPermissionMap,
    PendingRpcMap, SlotResetGuard, PROMPT_TIMEOUT_SECS,
};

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

pub(crate) struct PromptExecutionContext {
    my_epoch: u64,
    stdin: AcpStdinWriter,
    pending_rpc: PendingRpcMap,
    pending_permissions: PendingPermissionMap,
    attached_binding: Option<crate::mcp_server::LocalMcpBinding>,
    supports_load_session: Option<bool>,
    http_mcp_enabled: bool,
    supports_http_mcp: Option<bool>,
    slot_cwd: String,
    slot_profile: Option<String>,
    slot_allow_full_legacy: bool,
    slot_extra_mcp_servers: Vec<AcpExtraMcpServerSpec>,
    slot_additional_dirs: Vec<String>,
    _in_flight_guard: InFlightPromptGuard,
}

pub(crate) async fn acquire_prompt_context(
    container: &Arc<SlotConnectionContainer<ActiveAcpConnection>>,
    target_slot: AcpRoleSlot,
    sid: &str,
    permission_timeout_secs: Option<u64>,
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
    let prompt_guard = InFlightPromptGuard::try_acquire(Arc::clone(&slot_sess.in_flight_prompt))?
        .with_permission_timeout(Arc::clone(&container.runtime), permission_timeout_secs);
    Ok(PromptExecutionContext {
        my_epoch: conn.epoch,
        stdin: Arc::clone(&conn.stdin),
        pending_rpc: Arc::clone(&conn.pending_rpc),
        pending_permissions: Arc::clone(&conn.pending_permissions),
        attached_binding: slot_sess.attached_mcp_binding.clone(),
        supports_load_session: conn.supports_load_session,
        http_mcp_enabled: conn.http_mcp_enabled,
        supports_http_mcp: conn.supports_http_mcp,
        slot_cwd: slot_sess.cwd.clone(),
        slot_profile: slot_sess.local_mcp_profile.clone(),
        slot_allow_full_legacy: slot_sess.allow_full_legacy,
        slot_extra_mcp_servers: slot_sess.extra_mcp_servers.clone(),
        slot_additional_dirs: slot_sess.additional_dirs.clone(),
        _in_flight_guard: prompt_guard,
    })
}

async fn run_stale_mcp_session_load(
    container: &Arc<SlotConnectionContainer<ActiveAcpConnection>>,
    ctx: &PromptExecutionContext,
    refresh_rpc_id: u64,
    sid: &str,
    refresh_servers: Vec<Value>,
) -> Result<Vec<Value>, String> {
    let _replay_guard = container.runtime.enter_session_load_replay();
    let (_loaded_sid, refreshed_opts, _) = perform_session_load_rpc(
        &ctx.stdin,
        &ctx.pending_rpc,
        refresh_rpc_id,
        sid,
        &ctx.slot_cwd,
        refresh_servers,
        &ctx.slot_additional_dirs,
    )
    .await?;
    Ok(refreshed_opts)
}

async fn commit_refreshed_mcp_slot_binding(
    container: &Arc<SlotConnectionContainer<ActiveAcpConnection>>,
    target_slot: AcpRoleSlot,
    my_epoch: u64,
    sid: &str,
    plan: &LocalMcpAttachmentPlan,
    refreshed_opts: Vec<Value>,
) {
    let effective_mcp_scope = plan
        .attached_mcp_binding
        .as_ref()
        .map(|b| target_slot.effective_scope(b.scope).as_str().to_string());
    let mut guard = container.conn.lock().await;
    if let Some(active) = guard.as_mut().filter(|c| c.epoch == my_epoch) {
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

pub(crate) async fn refresh_stale_mcp_binding_if_needed(
    state: &AntigravityAcpState,
    container: &Arc<SlotConnectionContainer<ActiveAcpConnection>>,
    mcp_source: &dyn McpAttachmentSource,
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
    let channel_secret = mcp_source.embedded_channel_secret();
    let mut plan = plan_local_mcp_attachment_with_channel_secret(
        Some(true),
        ctx.http_mcp_enabled,
        ctx.supports_http_mcp,
        running_info,
        resolved_profile,
        channel_secret.as_deref(),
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

    let mut refresh_servers = std::mem::take(&mut plan.mcp_servers);
    if !ctx.slot_extra_mcp_servers.is_empty() {
        let vault_tokens = resolve_extra_mcp_vault_tokens(
            &ctx.slot_extra_mcp_servers,
            target_slot,
            ctx.http_mcp_enabled,
            ctx.supports_http_mcp,
        )
        .await;
        match build_validated_extra_mcp_servers_with_vault_tokens(
            Some(&ctx.slot_extra_mcp_servers),
            target_slot,
            ctx.http_mcp_enabled,
            ctx.supports_http_mcp,
            &vault_tokens,
            Some(std::path::Path::new(&ctx.slot_cwd)),
        ) {
            Ok((extra_values, _)) => refresh_servers.extend(extra_values),
            Err(err) => {
                log::warn!(
                    "[antigravity-acp] skipping invalid extra MCP servers during stale-MCP refresh for `{}`: {err}",
                    target_slot.as_str()
                );
            }
        }
        drop(vault_tokens);
    }

    let refreshed_opts = match run_stale_mcp_session_load(
        container,
        ctx,
        refresh_rpc_id,
        sid,
        refresh_servers,
    )
    .await
    {
        Ok(opts) => opts,
        Err(err) => {
            let msg = format!("Automatic ACP session/load refresh failed ({reason}): {err}");
            emit_local_mcp_stale_event(event_target, target_slot, sid, reason, &msg);
            return Err(msg);
        }
    };

    commit_refreshed_mcp_slot_binding(
        container,
        target_slot,
        ctx.my_epoch,
        sid,
        &plan,
        refreshed_opts,
    )
    .await;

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

#[cfg(test)]
pub(crate) fn build_prompt_blocks(
    context_title: Option<String>,
    context_text: Option<String>,
    prompt_text: String,
) -> Vec<Value> {
    build_prompt_blocks_full(context_title, context_text, &[], &[], prompt_text)
}

#[cfg(test)]
#[allow(clippy::too_many_arguments)]
pub(crate) async fn prompt_on_container(
    state: &AntigravityAcpState,
    container: &Arc<SlotConnectionContainer<ActiveAcpConnection>>,
    mcp_source: &dyn McpAttachmentSource,
    event_target: &AcpEventTarget,
    sid: String,
    prompt_text: String,
    context_title: Option<String>,
    context_text: Option<String>,
) -> Result<AcpPromptResult, String> {
    prompt_on_container_with_attachments(
        state,
        container,
        mcp_source,
        event_target,
        sid,
        prompt_text,
        context_title,
        context_text,
        Vec::new(),
        Vec::new(),
        None,
    )
    .await
}

#[allow(clippy::too_many_arguments)]
pub(crate) async fn prompt_on_container_with_attachments(
    state: &AntigravityAcpState,
    container: &Arc<SlotConnectionContainer<ActiveAcpConnection>>,
    mcp_source: &dyn McpAttachmentSource,
    event_target: &AcpEventTarget,
    sid: String,
    prompt_text: String,
    context_title: Option<String>,
    context_text: Option<String>,
    extra_contexts: Vec<AcpPromptFileContext>,
    images: Vec<AcpPromptImageAttachment>,
    permission_timeout_secs: Option<u64>,
) -> Result<AcpPromptResult, String> {
    let ctx =
        acquire_prompt_context(container, container.slot, &sid, permission_timeout_secs).await?;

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

    let prompt_blocks = build_prompt_blocks_full(
        context_title,
        context_text,
        &extra_contexts,
        &images,
        prompt_text,
    );
    let raw_result = match send_rpc_request(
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
    {
        Ok(val) => val,
        Err(err) => {
            if err.code == -32097 {
                let drained =
                    drain_session_permissions(&ctx.pending_permissions, &ctx.stdin, &sid).await;
                let slot_name = container.slot.as_str();
                for item in drained {
                    event_target.emit(build_permission_resolved_event(
                        &item.request_id,
                        None,
                        Some(item.session_id.as_str()),
                        item.slot.as_deref().or(Some(slot_name)),
                    ));
                }
                let cancel_notif = json!({
                    "jsonrpc": "2.0",
                    "method": "session/cancel",
                    "params": { "sessionId": sid },
                });
                let _ = write_jsonrpc_line(&ctx.stdin, &cancel_notif).await;
            }
            return Err(redact_sensitive_text(&err.into_string()));
        }
    };

    Ok(parse_prompt_result(raw_result))
}

#[cfg(test)]
#[path = "antigravity_acp_prompt_w3b_tests.rs"]
mod w3b_tests;

#[cfg(test)]
#[path = "antigravity_acp_prompt_w3c3_tests.rs"]
mod w3c3_tests;
