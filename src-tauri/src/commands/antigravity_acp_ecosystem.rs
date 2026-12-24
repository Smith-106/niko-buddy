// Copyright (c) 2026 Niko Buddy Contributors. MIT License.
// SPDX-License-Identifier: MIT

//! Read-only inspection of the user's native Google Antigravity (`agy`) CLI ecosystem
//! (installed native MCP servers, plugins, custom agents) and ACP `session/list` parser.
//!
//! Security & privacy invariants:
//! - Spawns ONLY the unmodified official `agy` binary with read-only inspection subcommands
//!   (`--version`, `mcp list`, `plugin list`, `agent`).
//! - NEVER exposes raw `COMMAND/URL`, args, environment variables, or credentials from
//!   `agy mcp list` — only server `name`, `transport`, and `enabled` status cross the IPC boundary.
//! - Redacts any sensitive token patterns in plugin summaries or session titles.

use std::collections::{HashMap, HashSet};
use std::path::Path;
use std::sync::Arc;
use std::time::Duration;

use serde::Serialize;
use serde_json::{json, Value};

use super::antigravity_acp_attachments::{extract_initial_mode, validate_agent_name};
use super::antigravity_acp_demux::{
    project_pool_status_snapshot, send_rpc_request, McpAttachmentSource,
};
use super::antigravity_acp_protocol::{
    build_validated_extra_mcp_servers_with_vault_tokens, suppress_windows_console,
};
use super::antigravity_acp_resilience::{ResumableSlotMetadata, SlotConnectionContainer};
use super::antigravity_acp_sanitize::{
    redact_sensitive_text, sanitize_session_raw_result, truncate_chars,
};
use super::antigravity_acp_session::{
    commit_slot_session_and_drain, prepare_slot_session_reset_inner,
    resolve_extra_mcp_vault_tokens, resolve_session_mcp_plan,
};
use super::antigravity_acp_types::{
    AcpAuthMethod, AcpEventTarget, AcpExtraMcpServerSpec, AcpPendingPermission, AcpRoleSlot,
    AcpSessionResult, AcpSlotSession, AcpStatusSnapshot, ActiveAcpConnection, AntigravityAcpState,
    SESSION_OP_TIMEOUT_SECS,
};
use super::antigravity_cli::find_agy_command;
use super::cli_resolver::{build_safe_cli_command, child_path_env};
use super::local_cli_config::apply_local_cli_environment;
use crate::err_ctx::OptionCtxExt;
use crate::mcp_server::LocalMcpBinding;

const ECOSYSTEM_PROBE_TIMEOUT_SECS: u64 = 5;
const MAX_PLUGIN_SUMMARY_CHARS: usize = 200;
const MAX_REMOTE_SESSIONS: usize = 100;

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AcpNativeMcpServer {
    pub name: String,
    pub transport: String,
    pub enabled: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AcpNativePlugin {
    pub name: String,
    pub enabled: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub version: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub summary: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct AcpNativeEcosystemInfo {
    pub available: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cli_version: Option<String>,
    pub mcp_servers: Vec<AcpNativeMcpServer>,
    pub plugins: Vec<AcpNativePlugin>,
    pub agents: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AcpRemoteSessionSummary {
    pub session_id: String,
    pub cwd: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub updated_at: Option<String>,
}

/// Strip ANSI CSI escape sequences so CLI table/list parsers work across colorized terminals.
pub(crate) fn strip_ansi_escapes(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut chars = input.chars().peekable();
    while let Some(ch) = chars.next() {
        if ch == '\x1b' {
            if chars.peek() == Some(&'[') {
                let _ = chars.next();
                for c in chars.by_ref() {
                    if ('@'..='~').contains(&c) {
                        break;
                    }
                }
                continue;
            }
            continue;
        }
        out.push(ch);
    }
    out
}

/// Parse `agy mcp list` tabular output (`NAME TYPE STATUS COMMAND/URL`).
/// Deliberately drops everything after column 3 (`COMMAND/URL`) so URLs, headers,
/// command lines, or secrets never leave Rust.
pub(crate) fn parse_agy_mcp_list_output(raw: &str) -> Vec<AcpNativeMcpServer> {
    let clean = strip_ansi_escapes(raw);
    let mut out: Vec<AcpNativeMcpServer> = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();

    for line in clean.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty()
            || trimmed.starts_with("---")
            || trimmed.starts_with("===")
            || trimmed.to_ascii_lowercase().starts_with("no mcp ")
        {
            continue;
        }
        let mut parts = trimmed.split_whitespace();
        let Some(name) = parts.next() else {
            continue;
        };
        let Some(transport_raw) = parts.next() else {
            continue;
        };
        let Some(status_raw) = parts.next() else {
            continue;
        };
        if name.eq_ignore_ascii_case("NAME") && transport_raw.eq_ignore_ascii_case("TYPE") {
            continue;
        }
        let transport = transport_raw.to_ascii_lowercase();
        if !matches!(
            transport.as_str(),
            "stdio" | "http" | "sse" | "streamable-http" | "websocket"
        ) {
            continue;
        }
        let status_lower = status_raw.to_ascii_lowercase();
        let enabled = match status_lower.as_str() {
            "enabled" | "active" | "connected" | "on" | "true" => true,
            "disabled" | "inactive" | "off" | "false" => false,
            _ => continue,
        };
        if seen.insert(name.to_ascii_lowercase()) {
            out.push(AcpNativeMcpServer {
                name: name.to_string(),
                transport,
                enabled,
            });
        }
    }

    out
}

/// Parse `agy plugin list` output:
/// `- <name> (<enabled|disabled>[, <version>])`
/// optional indented `Components: ...` line attached as redacted summary.
pub(crate) fn parse_agy_plugin_list_output(raw: &str) -> Vec<AcpNativePlugin> {
    let clean = strip_ansi_escapes(raw);
    let mut plugins: Vec<AcpNativePlugin> = Vec::new();

    for line in clean.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        if let Some(rest) = trimmed
            .strip_prefix("- ")
            .or_else(|| trimmed.strip_prefix("* "))
            .or_else(|| trimmed.strip_prefix("• "))
        {
            let rest = rest.trim();
            if rest.is_empty() {
                continue;
            }
            let (name_part, meta_part) = match rest.find('(') {
                Some(open_idx) => {
                    let close_idx = rest[open_idx..].rfind(')').map(|rel| open_idx + rel);
                    let meta = close_idx.map(|c| &rest[open_idx + 1..c]);
                    (rest[..open_idx].trim(), meta)
                }
                None => (rest, None),
            };
            if name_part.is_empty() {
                continue;
            }
            let mut enabled = true;
            let mut version: Option<String> = None;
            if let Some(meta) = meta_part {
                for token in meta.split(',').map(str::trim).filter(|s| !s.is_empty()) {
                    let lower = token.to_ascii_lowercase();
                    if lower == "enabled" || lower == "active" {
                        enabled = true;
                    } else if lower == "disabled" || lower == "inactive" {
                        enabled = false;
                    } else if version.is_none() {
                        version = Some(token.to_string());
                    }
                }
            }
            plugins.push(AcpNativePlugin {
                name: name_part.to_string(),
                enabled,
                version,
                summary: None,
            });
            continue;
        }

        if let Some(last) = plugins.last_mut() {
            if trimmed.to_ascii_lowercase().starts_with("components:")
                || trimmed.to_ascii_lowercase().starts_with("description:")
            {
                let redacted = redact_sensitive_text(trimmed);
                last.summary = Some(truncate_chars(&redacted, MAX_PLUGIN_SUMMARY_CHARS));
            }
        }
    }

    plugins
}

/// Parse `agy agent` (or `agy agent list`) output into validated custom agent names.
pub(crate) fn parse_agy_agent_list_output(raw: &str) -> Vec<String> {
    let clean = strip_ansi_escapes(raw);
    let mut agents: Vec<String> = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();

    for line in clean.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty()
            || trimmed.starts_with("---")
            || trimmed.starts_with("===")
            || trimmed.to_ascii_lowercase().starts_with("no ")
            || trimmed.to_ascii_lowercase().starts_with("available ")
            || trimmed.to_ascii_lowercase().starts_with("usage:")
        {
            continue;
        }
        let body = trimmed
            .strip_prefix("- ")
            .or_else(|| trimmed.strip_prefix("* "))
            .or_else(|| trimmed.strip_prefix("• "))
            .unwrap_or(trimmed)
            .trim();
        let Some(first_tok) = body.split_whitespace().next() else {
            continue;
        };
        if first_tok.eq_ignore_ascii_case("NAME") || first_tok.eq_ignore_ascii_case("AGENT") {
            continue;
        }
        let candidate = first_tok.trim_end_matches(':');
        if let Ok(Some(valid_name)) = validate_agent_name(Some(candidate)) {
            if seen.insert(valid_name.to_ascii_lowercase()) {
                agents.push(valid_name);
            }
        }
    }

    agents
}

/// Parse ACP `session/list` JSON-RPC result into sanitized `AcpRemoteSessionSummary` records.
pub(crate) fn parse_session_list_result(raw: &Value) -> Vec<AcpRemoteSessionSummary> {
    let entries = raw
        .get("sessions")
        .and_then(Value::as_array)
        .or_else(|| raw.as_array());
    let Some(list) = entries else {
        return Vec::new();
    };

    let mut out = Vec::with_capacity(list.len().min(MAX_REMOTE_SESSIONS));
    let mut seen: HashSet<String> = HashSet::new();

    for item in list {
        if out.len() >= MAX_REMOTE_SESSIONS {
            break;
        }
        let Some(sid) = item
            .get("sessionId")
            .or_else(|| item.get("session_id"))
            .or_else(|| item.get("id"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
        else {
            continue;
        };
        if !seen.insert(sid.to_string()) {
            continue;
        }
        let cwd = item
            .get("cwd")
            .and_then(Value::as_str)
            .map(str::trim)
            .unwrap_or_default()
            .to_string();
        let title = item
            .get("title")
            .or_else(|| item.get("name"))
            .or_else(|| item.get("summary"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(|s| truncate_chars(&redact_sensitive_text(s), 160));
        let updated_at = item
            .get("updatedAt")
            .or_else(|| item.get("updated_at"))
            .or_else(|| item.get("lastUpdatedAt"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(String::from);

        out.push(AcpRemoteSessionSummary {
            session_id: sid.to_string(),
            cwd,
            title,
            updated_at,
        });
    }

    out
}

async fn run_agy_readonly_probe(
    bin: &Path,
    args: &[&str],
    path_env: Option<&str>,
) -> Option<String> {
    let owned_args: Vec<String> = args.iter().map(|s| (*s).to_string()).collect();
    let mut cmd = build_safe_cli_command(bin, &owned_args, None).ok()?;
    suppress_windows_console(&mut cmd);
    apply_local_cli_environment(&mut cmd);
    if let Some(p) = path_env {
        cmd.env("PATH", p);
    }
    cmd.stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .kill_on_drop(true);

    let output = tokio::time::timeout(
        Duration::from_secs(ECOSYSTEM_PROBE_TIMEOUT_SECS),
        cmd.output(),
    )
    .await
    .ok()?
    .ok()?;
    if !output.status.success() {
        return None;
    }
    let stdout = String::from_utf8_lossy(&output.stdout).to_string();
    if stdout.trim().is_empty() {
        let stderr = String::from_utf8_lossy(&output.stderr).to_string();
        return (!stderr.trim().is_empty()).then_some(stderr);
    }
    Some(stdout)
}

/// Concurrently inspect the user's native `agy` CLI ecosystem (read-only, zero LLM calls).
pub(crate) async fn inspect_native_agy_ecosystem() -> AcpNativeEcosystemInfo {
    let Ok(bin) = find_agy_command().await else {
        return AcpNativeEcosystemInfo::default();
    };
    let path_env = child_path_env().await;
    let path_ref = path_env.as_deref();

    let (ver_out, mcp_out, plugin_out, agent_out) = tokio::join!(
        run_agy_readonly_probe(&bin, &["--version"], path_ref),
        run_agy_readonly_probe(&bin, &["mcp", "list"], path_ref),
        run_agy_readonly_probe(&bin, &["plugin", "list"], path_ref),
        run_agy_readonly_probe(&bin, &["agent"], path_ref),
    );

    let cli_version = ver_out.and_then(|raw| {
        strip_ansi_escapes(&raw)
            .lines()
            .map(str::trim)
            .find(|l| !l.is_empty())
            .map(String::from)
    });
    let mcp_servers = mcp_out
        .as_deref()
        .map(parse_agy_mcp_list_output)
        .unwrap_or_default();
    let plugins = plugin_out
        .as_deref()
        .map(parse_agy_plugin_list_output)
        .unwrap_or_default();
    let agents = agent_out
        .as_deref()
        .map(parse_agy_agent_list_output)
        .unwrap_or_default();

    AcpNativeEcosystemInfo {
        available: true,
        cli_version,
        mcp_servers,
        plugins,
        agents,
    }
}

/// Fork an existing ACP session (`session/fork`) into `container.slot` while keeping the source
/// session open (never calling `session/close` on the parent session ID).
#[allow(clippy::too_many_arguments)]
pub(crate) async fn fork_session_on_container(
    state: &AntigravityAcpState,
    container: &Arc<SlotConnectionContainer<ActiveAcpConnection>>,
    mcp_source: &dyn McpAttachmentSource,
    event_target: &AcpEventTarget,
    source_session_id: String,
    trimmed_cwd: String,
    attach_local_mcp: Option<bool>,
    resolved_profile: crate::mcp_server::ToolProfile,
    allow_full_legacy: bool,
    parent_code_repo_warning: Option<String>,
    extra_mcp_servers: Option<Vec<AcpExtraMcpServerSpec>>,
    explicit_additional_dirs: Vec<String>,
) -> Result<AcpSessionResult, String> {
    let target_slot = container.slot;
    let prepared = prepare_slot_session_reset_inner(
        container,
        target_slot,
        event_target,
        false,
        "fork ACP slot",
        Some(source_session_id.as_str()),
    )
    .await?;

    if prepared.supports_fork_session == Some(false) {
        return Err("Antigravity ACP agent does not advertise session/fork capability".to_string());
    }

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
        )?;
    drop(vault_tokens);
    plan.mcp_servers.extend(extra_values);

    let effective_additional_dirs = if !explicit_additional_dirs.is_empty() {
        explicit_additional_dirs
    } else {
        prepared.conn_additional_dirs.clone()
    };
    let mut rpc_params = json!({
        "sessionId": source_session_id,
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
        "session/fork",
        rpc_params,
        Duration::from_secs(SESSION_OP_TIMEOUT_SECS),
    )
    .await
    .map_err(|e| redact_sensitive_text(&e.into_string()))?;

    let sanitized_raw_result = sanitize_session_raw_result(raw_result);
    let forked_session_id = sanitized_raw_result
        .get("sessionId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_msg("ACP session/fork response missing sessionId")?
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
        forked_session_id,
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
        "ACP connection superseded or closed during session/fork",
    )
    .await
}

struct SlotConnMeta {
    binary_path: String,
    agent_name: Option<String>,
    agent_version: Option<String>,
    protocol_version: Option<u64>,
    auth_methods: Vec<AcpAuthMethod>,
    http_mcp_enabled: bool,
    supports_http_mcp: Option<bool>,
    supports_load_session: Option<bool>,
    supports_image_prompt: Option<bool>,
    supports_list_sessions: Option<bool>,
    supports_fork_session: Option<bool>,
    supports_additional_directories: Option<bool>,
    additional_dirs: Vec<String>,
    selected_agent: Option<String>,
    sandbox: bool,
    connect_cwd: Option<String>,
    connect_parent_code_repo_warning: Option<String>,
}

async fn collect_slot_conn_meta(
    container: &Arc<SlotConnectionContainer<ActiveAcpConnection>>,
) -> (
    Option<SlotConnMeta>,
    Vec<(AcpRoleSlot, AcpSlotSession)>,
    Vec<AcpPendingPermission>,
) {
    let guard = container.conn.lock().await;
    let Some(c) = guard.as_ref() else {
        return (None, Vec::new(), Vec::new());
    };
    let pending: Vec<AcpPendingPermission> = c
        .pending_permissions
        .lock()
        .await
        .values()
        .map(|entry| entry.info.clone())
        .collect();
    let meta = SlotConnMeta {
        binary_path: c.binary_path.clone(),
        agent_name: c.agent_name.clone(),
        agent_version: c.agent_version.clone(),
        protocol_version: c.protocol_version,
        auth_methods: c.auth_methods.clone(),
        http_mcp_enabled: c.http_mcp_enabled,
        supports_http_mcp: c.supports_http_mcp,
        supports_load_session: c.supports_load_session,
        supports_image_prompt: c.supports_image_prompt,
        supports_list_sessions: c.supports_list_sessions,
        supports_fork_session: c.supports_fork_session,
        supports_additional_directories: c.supports_additional_directories,
        additional_dirs: c.additional_dirs.clone(),
        selected_agent: c.selected_agent.clone(),
        sandbox: c.sandbox,
        connect_cwd: c.connect_cwd.clone(),
        connect_parent_code_repo_warning: c.connect_parent_code_repo_warning.clone(),
    };
    let sessions: Vec<(AcpRoleSlot, AcpSlotSession)> =
        c.slots.iter().map(|(k, v)| (*k, v.clone())).collect();
    (Some(meta), sessions, pending)
}

pub(crate) async fn status_snapshot_from_state(
    state: &AntigravityAcpState,
    current_mcp_binding: Option<&LocalMcpBinding>,
) -> AcpStatusSnapshot {
    let active_slot = state.active_slot();
    let logical = state.pool.logical_connect_config();

    let mut conn_metas: HashMap<AcpRoleSlot, SlotConnMeta> = HashMap::new();
    let mut all_slots: HashMap<AcpRoleSlot, AcpSlotSession> = HashMap::new();
    let mut all_pending: Vec<AcpPendingPermission> = Vec::new();
    let mut resumable_slots: HashMap<String, ResumableSlotMetadata> = HashMap::new();

    for slot in AcpRoleSlot::ALL {
        let container = state.slot_container(slot);
        let resumable = container.runtime.get_resumable();
        let (meta_opt, slot_sessions, slot_pending) = collect_slot_conn_meta(container).await;
        if let Some(meta) = meta_opt {
            conn_metas.insert(slot, meta);
        }
        for (s_key, s_val) in slot_sessions {
            all_slots.insert(s_key, s_val);
        }
        all_pending.extend(slot_pending);
        if let Some(res_meta) = resumable {
            if !all_slots.contains_key(&slot) {
                resumable_slots.insert(slot.as_str().to_string(), res_meta);
            }
        }
    }

    let Some(primary) = conn_metas
        .get(&active_slot)
        .or_else(|| AcpRoleSlot::ALL.iter().find_map(|s| conn_metas.get(s)))
    else {
        return AcpStatusSnapshot {
            active_slot: active_slot.as_str().to_string(),
            resumable_slots,
            ..Default::default()
        };
    };

    let connect_cwd = primary
        .connect_cwd
        .clone()
        .or_else(|| logical.as_ref().and_then(|cfg| cfg.connect_cwd.clone()));
    let connect_warn = primary
        .connect_parent_code_repo_warning
        .clone()
        .or_else(|| {
            logical
                .as_ref()
                .and_then(|cfg| cfg.connect_parent_code_repo_warning.clone())
        });

    let base = AcpStatusSnapshot {
        connected: true,
        binary_path: Some(primary.binary_path.clone()),
        agent_name: primary.agent_name.clone(),
        agent_version: primary.agent_version.clone(),
        protocol_version: primary.protocol_version,
        auth_methods: primary.auth_methods.clone(),
        http_mcp_enabled: primary.http_mcp_enabled,
        supports_http_mcp: primary.supports_http_mcp,
        supports_load_session: primary.supports_load_session,
        supports_image_prompt: primary.supports_image_prompt,
        supports_list_sessions: primary.supports_list_sessions,
        supports_fork_session: primary.supports_fork_session,
        supports_additional_directories: primary.supports_additional_directories,
        additional_dirs: if !primary.additional_dirs.is_empty() {
            primary.additional_dirs.clone()
        } else {
            logical
                .as_ref()
                .map(|cfg| cfg.additional_dirs.clone())
                .unwrap_or_default()
        },
        selected_agent: primary
            .selected_agent
            .clone()
            .or_else(|| logical.as_ref().and_then(|cfg| cfg.selected_agent.clone())),
        sandbox: primary.sandbox || logical.as_ref().is_some_and(|cfg| cfg.sandbox),
        ..Default::default()
    };

    let mut snap = project_pool_status_snapshot(
        base,
        &all_slots,
        active_slot,
        connect_cwd.as_deref(),
        connect_warn.as_deref(),
        &all_pending,
        current_mcp_binding,
    );
    snap.resumable_slots = resumable_slots;
    snap
}

#[cfg(test)]
mod tests {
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
}
