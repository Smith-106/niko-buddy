// Copyright (c) 2026 Niko Buddy Contributors. MIT License.
// SPDX-License-Identifier: MIT

//! ACP protocol builders, slot/MCP policy resolvers, permission parser/drainers,
//! and JSON-RPC line writers (extracted from `antigravity_acp.rs` in Wave 4 Phase B).

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;

use serde_json::{json, Value};
use tokio::io::{AsyncWrite, AsyncWriteExt};
use tokio::process::Command;
use tokio::sync::Mutex;

use super::antigravity_acp_sanitize::{
    redact_sensitive_text, sanitize_session_raw_result, truncate_chars,
};
use super::antigravity_acp_types::{
    AcpExtraMcpServerSpec, AcpPendingPermission, AcpPermissionOption, AcpPromptResult, AcpRoleSlot,
    AcpSlotSession, AcpStdinWriter, PendingPermissionEntry, PendingPermissionMap,
    MAX_CONTEXT_TEXT_BYTES, MAX_PERMISSION_LOCATIONS, MAX_PROMPT_TEXT_BYTES,
    MAX_RAW_INPUT_SUMMARY_CHARS,
};
use super::local_cli_config::ensure_cli_workspace_dir;
use crate::err_ctx::{OptionCtxExt, ResultCtxExt};
use crate::mcp_server::{LocalMcpBinding, ToolProfile};

pub(crate) fn suppress_windows_console(_cmd: &mut Command) {
    #[cfg(windows)]
    {
        const CREATE_NO_WINDOW: u32 = 0x08000000;
        _cmd.creation_flags(CREATE_NO_WINDOW);
    }
}

#[cfg(test)]
pub(crate) use super::antigravity_acp_attachments::build_acp_args;
pub(crate) use super::antigravity_acp_attachments::{
    build_acp_args_with_options, parse_agent_capabilities,
};

/// Build the official ACP v1 `initialize` request payload with honest `clientInfo`.
pub(crate) fn build_initialize_params() -> Value {
    json!({
        "protocolVersion": 1,
        "clientInfo": {
            "name": "niko-buddy",
            "version": env!("CARGO_PKG_VERSION"),
        },
        "clientCapabilities": {}
    })
}

/// Build the ACP v1 `session/request_permission` client response payload.
pub(crate) fn build_permission_response_result(option_id: Option<&str>) -> Value {
    match option_id.map(str::trim).filter(|s| !s.is_empty()) {
        Some(id) => json!({
            "outcome": {
                "outcome": "selected",
                "optionId": id,
            }
        }),
        None => json!({
            "outcome": {
                "outcome": "cancelled",
            }
        }),
    }
}

/// Ensure `127.0.0.1`, `localhost`, and `::1` are all present in `NO_PROXY` / `no_proxy`
/// without duplicates so loopback MCP requests never get hijacked by a system HTTP proxy.
pub(crate) fn merge_loopback_no_proxy(existing: Option<&str>) -> String {
    let mut entries: Vec<String> = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();

    if let Some(raw) = existing {
        for part in raw.split(',') {
            let trimmed = part.trim();
            if trimmed.is_empty() {
                continue;
            }
            let key = trimmed.to_ascii_lowercase();
            if seen.insert(key) {
                entries.push(trimmed.to_string());
            }
        }
    }

    for required in ["127.0.0.1", "localhost", "::1"] {
        if seen.insert(required.to_string()) {
            entries.push(required.to_string());
        }
    }

    entries.join(",")
}

/// Fail-closed spawn CWD resolver:
/// - When `cwd` is `None` or whitespace-only, uses the dedicated app-owned CLI workspace dir.
/// - When `cwd` is explicitly provided (non-empty), strictly requires an existing absolute
///   directory verified via `fs::symlink_metadata` and `fs::metadata`, returning `Err` on
///   relative paths, missing paths, non-directories, or any I/O error (e.g. `EACCES`),
///   never silently falling back to the global CLI workspace directory.
pub(crate) fn resolve_spawn_cwd(cwd: Option<&str>) -> Result<PathBuf, String> {
    let Some(trimmed) = cwd.map(str::trim).filter(|s| !s.is_empty()) else {
        return ensure_cli_workspace_dir();
    };
    let path = Path::new(trimmed);
    if !path.is_absolute() {
        return Err(format!(
            "Invalid ACP spawn working directory (must be an absolute path): {trimmed}"
        ));
    }
    std::fs::symlink_metadata(path).ctx_fmt(format_args!(
        "Failed to inspect ACP spawn working directory `{trimmed}`"
    ))?;
    let meta = std::fs::metadata(path).ctx_fmt(format_args!(
        "Failed to access ACP spawn working directory `{trimmed}`"
    ))?;
    if !meta.is_dir() {
        return Err(format!(
            "Invalid ACP spawn working directory (path is not a directory): {trimmed}"
        ));
    }
    Ok(path.to_path_buf())
}

/// Check whether an incoming `config_option_update` session id matches the active session.
/// An update carrying an explicit `sessionId` MUST NOT match when active session is `None`.
pub(crate) fn config_update_session_matches(
    event_session_id: Option<&str>,
    active_session_id: Option<&str>,
) -> bool {
    match (event_session_id, active_session_id) {
        (Some(es), Some(asid)) => es == asid,
        (Some(_), None) => false,
        (None, _) => true,
    }
}

/// Pure staleness detector comparing the MCP server binding attached at `session/new` time
/// against the currently running MCP server binding.
///
/// Guardrail G-A3 exact priority order:
/// 1. `attached == None` -> `(false, None)`
/// 2. `current == None` -> `(true, Some("mcp_server_stopped"))`
/// 3. `c.port != a.port` -> `(true, Some("port_changed"))`
/// 4. `c.token_fingerprint != a.token_fingerprint` -> `(true, Some("token_rotated"))`
/// 5. `c.scope != a.scope` -> `(true, Some("scope_changed"))`
/// 6. `c.generation != a.generation` -> `(true, Some("server_restarted"))`
/// 7. otherwise -> `(false, None)`
pub(crate) fn compute_local_mcp_staleness(
    attached: Option<&LocalMcpBinding>,
    current: Option<&LocalMcpBinding>,
) -> (bool, Option<&'static str>) {
    let Some(a) = attached else {
        return (false, None);
    };
    let Some(c) = current else {
        return (true, Some("mcp_server_stopped"));
    };
    if c.port != a.port {
        return (true, Some("port_changed"));
    }
    if c.token_fingerprint != a.token_fingerprint {
        return (true, Some("token_rotated"));
    }
    if c.scope != a.scope {
        return (true, Some("scope_changed"));
    }
    if c.generation != a.generation {
        return (true, Some("server_restarted"));
    }
    (false, None)
}

pub(crate) fn parse_prompt_result(raw_result: Value) -> AcpPromptResult {
    let sanitized = sanitize_session_raw_result(raw_result);
    let stop_reason = sanitized
        .get("stopReason")
        .or_else(|| sanitized.get("stop_reason"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from);
    let usage = sanitized.get("usage").filter(|v| !v.is_null()).cloned();
    AcpPromptResult {
        stop_reason,
        usage,
        raw_result: sanitized,
    }
}

/// Strip Windows verbatim prefix (`\\?\` / `\\?\UNC\`) for clean user-facing path display.
pub(crate) fn clean_display_path(path: &Path) -> String {
    let raw = path.to_string_lossy();
    if let Some(unc) = raw.strip_prefix(r"\\?\UNC\") {
        return format!(r"\\{unc}");
    }
    if let Some(stripped) = raw.strip_prefix(r"\\?\") {
        return stripped.to_string();
    }
    raw.into_owned()
}

const MAX_PARENT_CODE_REPO_DEPTH: usize = 16;

/// Walk strictly ABOVE `cwd` (never flagging `cwd` itself) up to 16 ancestor directories
/// to detect code-repository pollution markers (`.git` dir/file, `AGENTS.md`, `GEMINI.md`).
///
/// Computed and cached at `connect` / `new_session` time so `antigravity_acp_status` stays O(1).
pub(crate) fn detect_parent_code_repo_warning(cwd: &Path) -> Option<String> {
    let resolved = std::fs::canonicalize(cwd).unwrap_or_else(|_| cwd.to_path_buf());
    let mut hits: Vec<String> = Vec::new();
    let mut current = resolved.parent();

    for _ in 0..MAX_PARENT_CODE_REPO_DEPTH {
        let Some(dir) = current else {
            break;
        };
        let mut markers: Vec<&'static str> = Vec::new();
        if std::fs::symlink_metadata(dir.join(".git"))
            .is_ok_and(|meta| meta.is_dir() || meta.is_file())
        {
            markers.push(".git");
        }
        if std::fs::symlink_metadata(dir.join("AGENTS.md")).is_ok_and(|meta| meta.is_file()) {
            markers.push("AGENTS.md");
        }
        if std::fs::symlink_metadata(dir.join("GEMINI.md")).is_ok_and(|meta| meta.is_file()) {
            markers.push("GEMINI.md");
        }
        if !markers.is_empty() {
            hits.push(format!(
                "{} ({})",
                clean_display_path(dir),
                markers.join(", ")
            ));
        }
        current = dir.parent();
    }

    if hits.is_empty() {
        None
    } else {
        Some(format!(
            "Detected parent code-repository marker(s) above the novel workspace: {}. Antigravity may inherit ancestor code rules or Git context; consider moving the novel folder outside code repositories.",
            hits.join("; ")
        ))
    }
}

/// Validate optional ACP `mcp_profile` argument (`None => WriterSub`; empty/unknown => `Err`).
#[cfg(test)]
pub(crate) fn resolve_acp_mcp_profile(raw: Option<&str>) -> Result<ToolProfile, String> {
    match raw {
        None => Ok(ToolProfile::WriterSub),
        Some(value) => ToolProfile::parse(value).ok_or_fmt(format_args!(
            "Invalid ACP mcpProfile `{value}` (expected writer-sub, reviewer, architect, or full-legacy)"
        )),
    }
}

/// Strictly resolve optional ACP `slot` argument (`None => fallback`; invalid => fail-closed `Err`).
pub(crate) fn resolve_acp_slot(
    raw: Option<&str>,
    fallback: AcpRoleSlot,
) -> Result<AcpRoleSlot, String> {
    match raw {
        None => Ok(fallback),
        Some(value) => AcpRoleSlot::parse(value).ok_or_fmt(format_args!(
            "Invalid ACP slot `{value}` (expected writer, reviewer, or architect)"
        )),
    }
}

/// Strictly resolve the MCP `ToolProfile` allowed for a given `AcpRoleSlot`,
/// with explicit `allow_full_legacy` opt-in support for `AcpRoleSlot::Writer`.
/// - `Reviewer` is hard-locked to `ToolProfile::Reviewer` (fail-closed on any write/unknown profile).
/// - `Architect` accepts ONLY `None | Some("architect")` returning `ToolProfile::Architect`.
/// - `Writer` defaults and locks to `ToolProfile::WriterSub`; `Some("full-legacy")` is only
///   permitted when `allow_full_legacy` is explicitly `true`, and cross-slot profiles
///   (`reviewer`, `architect`) or unknown values are permanently rejected.
pub(crate) fn resolve_slot_mcp_profile_with_opt_in(
    slot: AcpRoleSlot,
    requested_profile: Option<&str>,
    allow_full_legacy: bool,
) -> Result<ToolProfile, String> {
    match slot {
        AcpRoleSlot::Reviewer => match requested_profile {
            None | Some("reviewer") => Ok(slot.default_profile()),
            Some(other) => Err(format!(
                "ACP slot `reviewer` is read-only and hard-locked to `reviewer` profile (rejected `{other}`)"
            )),
        },
        AcpRoleSlot::Architect => match requested_profile {
            None | Some("architect") => Ok(slot.default_profile()),
            Some(other) => Err(format!(
                "ACP slot `architect` only allows `architect` profile (rejected `{other}`)"
            )),
        },
        AcpRoleSlot::Writer => match requested_profile {
            None | Some("writer-sub") => Ok(ToolProfile::WriterSub),
            Some("full-legacy") if allow_full_legacy => Ok(ToolProfile::FullLegacy),
            Some("full-legacy") => Err(
                "Writer 槽位默认锁定 writer-sub 工具集，如需使用 full-legacy 请显式启用 allow_full_legacy 授权"
                    .to_string(),
            ),
            Some(other) => Err(format!(
                "ACP slot `writer` only allows `writer-sub` (or opted-in `full-legacy`) profile (rejected `{other}`)"
            )),
        },
    }
}

/// Strictly resolve the MCP `ToolProfile` allowed for a given `AcpRoleSlot`
/// under safe defaults (`allow_full_legacy = false`).
#[cfg(test)]
pub(crate) fn resolve_slot_mcp_profile(
    slot: AcpRoleSlot,
    requested_profile: Option<&str>,
) -> Result<ToolProfile, String> {
    resolve_slot_mcp_profile_with_opt_in(slot, requested_profile, false)
}

pub(crate) fn resolve_slot_for_session_in_pool(
    slots: &HashMap<AcpRoleSlot, AcpSlotSession>,
    active_slot: AcpRoleSlot,
    session_id: Option<&str>,
) -> Option<AcpRoleSlot> {
    match session_id.map(str::trim).filter(|s| !s.is_empty()) {
        Some(sid) => slots.values().find(|s| s.session_id == sid).map(|s| s.slot),
        None => slots.get(&active_slot).map(|s| s.slot),
    }
}

pub(crate) fn apply_config_options_update_to_slots(
    slots: &mut HashMap<AcpRoleSlot, AcpSlotSession>,
    active_slot: AcpRoleSlot,
    evt_sid: Option<&str>,
    opts: Vec<Value>,
) -> bool {
    match evt_sid.map(str::trim).filter(|s| !s.is_empty()) {
        Some(sid) => {
            if let Some(slot_sess) = slots
                .values_mut()
                .find(|s| config_update_session_matches(Some(sid), Some(s.session_id.as_str())))
            {
                slot_sess.config_options = opts;
                true
            } else {
                // Strict `(Some(_), None) => false`: unmapped sessionId must never leak into another slot.
                config_update_session_matches(Some(sid), None)
            }
        }
        None => {
            if let Some(active_sess) = slots.get_mut(&active_slot) {
                if config_update_session_matches(None, Some(active_sess.session_id.as_str())) {
                    active_sess.config_options = opts;
                    return true;
                }
            }
            false
        }
    }
}

pub(crate) fn apply_current_mode_update_to_slots(
    slots: &mut HashMap<AcpRoleSlot, AcpSlotSession>,
    active_slot: AcpRoleSlot,
    evt_sid: Option<&str>,
    mode_id: String,
) -> bool {
    match evt_sid.map(str::trim).filter(|s| !s.is_empty()) {
        Some(sid) => {
            if let Some(target_sess) = slots.values_mut().find(|s| s.session_id == sid) {
                target_sess.current_mode = Some(mode_id);
                true
            } else {
                config_update_session_matches(Some(sid), None)
            }
        }
        None => {
            if let Some(active_sess) = slots.get_mut(&active_slot) {
                if config_update_session_matches(None, Some(active_sess.session_id.as_str())) {
                    active_sess.current_mode = Some(mode_id);
                    return true;
                }
            }
            false
        }
    }
}

pub(crate) fn resolve_live_slot_for_command<'a>(
    slots: &'a HashMap<AcpRoleSlot, AcpSlotSession>,
    active_slot: AcpRoleSlot,
    sid: &str,
    requested_slot: Option<&str>,
) -> Result<&'a AcpSlotSession, String> {
    if let Some(raw_slot) = requested_slot {
        let target_slot = resolve_acp_slot(Some(raw_slot), active_slot)?;
        let slot_sess = slots.get(&target_slot).ok_or_fmt(format_args!(
            "ACP slot `{}` has no active session",
            target_slot.as_str()
        ))?;
        if slot_sess.session_id != sid {
            return Err(format!(
                "ACP session `{sid}` does not match slot `{}` active session `{}`",
                target_slot.as_str(),
                slot_sess.session_id
            ));
        }
        Ok(slot_sess)
    } else if let Some(active_sess) = slots.get(&active_slot).filter(|s| s.session_id == sid) {
        Ok(active_sess)
    } else if let Some(found) = slots.values().find(|s| s.session_id == sid) {
        Ok(found)
    } else {
        Err(format!("ACP session `{sid}` is not an active slot session"))
    }
}

pub(crate) struct LocalMcpAttachmentPlan {
    pub mcp_servers: Vec<Value>,
    pub attached_local_mcp: bool,
    pub local_mcp_scope: Option<String>,
    pub local_mcp_profile: Option<String>,
    pub local_mcp_skip_reason: Option<String>,
    pub attached_mcp_binding: Option<LocalMcpBinding>,
}

/// Build the ACP `mcpServers` attachment plan for a slot's resolved `ToolProfile`.
///
/// Per-profile token isolation contract (D1/D3):
/// - `running_info` MUST come from `McpAttachmentSource::running_connection_info_with_binding(mcp_profile)`
///   so `token` is strictly the Bearer token issued for `mcp_profile` (never mixed across
///   `writer-sub`, `reviewer`, `architect`, or `full-legacy` slots).
/// - `binding` carries the canonical 4-token `LocalMcpBinding.token_fingerprint` shared across
///   all slots so staleness checks match `running_binding_fingerprint()` identically with zero
///   false-positive `token_rotated` events while still detecting rotation of any profile token.
#[cfg(test)]
pub(crate) fn plan_local_mcp_attachment(
    attach_local_mcp: Option<bool>,
    http_mcp_enabled: bool,
    supports_http_mcp: Option<bool>,
    running_info: Option<(u16, String, LocalMcpBinding)>,
    mcp_profile: ToolProfile,
) -> LocalMcpAttachmentPlan {
    plan_local_mcp_attachment_with_channel_secret(
        attach_local_mcp,
        http_mcp_enabled,
        supports_http_mcp,
        running_info,
        mcp_profile,
        None,
    )
}

pub(crate) fn plan_local_mcp_attachment_with_channel_secret(
    attach_local_mcp: Option<bool>,
    http_mcp_enabled: bool,
    supports_http_mcp: Option<bool>,
    running_info: Option<(u16, String, LocalMcpBinding)>,
    mcp_profile: ToolProfile,
    channel_secret: Option<&str>,
) -> LocalMcpAttachmentPlan {
    if attach_local_mcp != Some(true) {
        return LocalMcpAttachmentPlan {
            mcp_servers: Vec::new(),
            attached_local_mcp: false,
            local_mcp_scope: None,
            local_mcp_profile: None,
            local_mcp_skip_reason: None,
            attached_mcp_binding: None,
        };
    }
    if !http_mcp_enabled {
        return LocalMcpAttachmentPlan {
            mcp_servers: Vec::new(),
            attached_local_mcp: false,
            local_mcp_scope: None,
            local_mcp_profile: None,
            local_mcp_skip_reason: Some("http_mcp_disabled".to_string()),
            attached_mcp_binding: None,
        };
    }
    if supports_http_mcp == Some(false) {
        return LocalMcpAttachmentPlan {
            mcp_servers: Vec::new(),
            attached_local_mcp: false,
            local_mcp_scope: None,
            local_mcp_profile: None,
            local_mcp_skip_reason: Some("agent_unsupported".to_string()),
            attached_mcp_binding: None,
        };
    }
    match running_info {
        Some((port, token, binding)) => {
            let scope = binding.scope;
            let profile_id = mcp_profile.as_str();
            let mut headers = vec![
                json!({ "name": "Authorization", "value": format!("Bearer {token}") }),
                json!({ "name": "X-Niko-Profile", "value": profile_id }),
                json!({ "name": "X-Niko-Compact", "value": "1" }),
                json!({ "name": "X-Niko-Client-Channel", "value": "acp-embedded" }),
            ];
            if let Some(secret) = channel_secret.map(str::trim).filter(|s| !s.is_empty()) {
                headers.push(json!({ "name": "X-Niko-Channel-Secret", "value": secret }));
            }
            LocalMcpAttachmentPlan {
                mcp_servers: vec![json!({
                    "type": "http",
                    "name": "niko-buddy",
                    "url": format!("http://127.0.0.1:{port}/mcp?profile={profile_id}"),
                    "headers": headers,
                })],
                attached_local_mcp: true,
                local_mcp_scope: Some(scope.as_str().to_string()),
                local_mcp_profile: Some(profile_id.to_string()),
                local_mcp_skip_reason: None,
                attached_mcp_binding: Some(binding),
            }
        }
        None => LocalMcpAttachmentPlan {
            mcp_servers: Vec::new(),
            attached_local_mcp: false,
            local_mcp_scope: None,
            local_mcp_profile: None,
            local_mcp_skip_reason: Some("mcp_server_not_running".to_string()),
            attached_mcp_binding: None,
        },
    }
}

const MAX_EXTRA_MCP_SERVERS: usize = 8;
const MAX_EXTRA_MCP_ARGS: usize = 32;
const MAX_EXTRA_MCP_ENV: usize = 32;
fn is_reserved_local_mcp_name(lower_name: &str) -> bool {
    lower_name == "niko-buddy"
        || lower_name.starts_with("niko-buddy-")
        || lower_name.starts_with("niko-buddy_")
}

fn has_sensitive_url_query_param(url: &str) -> bool {
    let Some((_, query_part)) = url.split_once('?') else {
        return false;
    };
    let query = query_part.split('#').next().unwrap_or(query_part);
    const SENSITIVE_KEYS: &[&str] = &[
        "token",
        "access_token",
        "api_key",
        "apikey",
        "key",
        "secret",
        "auth",
        "password",
        "passwd",
        "bearer",
    ];
    query.split('&').any(|pair| {
        let key = pair
            .split('=')
            .next()
            .unwrap_or("")
            .trim()
            .to_ascii_lowercase();
        SENSITIVE_KEYS.contains(&key.as_str())
    })
}

fn is_valid_extra_mcp_name(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 64
        && name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.'))
}

fn contains_shell_metachar_or_control(text: &str) -> bool {
    text.chars()
        .any(|c| c.is_control() || matches!(c, '&' | '|' | ';' | '<' | '>' | '`' | '$'))
}

fn validate_extra_mcp_http_url(url: &str) -> Result<String, String> {
    let trimmed = url.trim();
    let lower = trimmed.to_ascii_lowercase();
    if !(lower.starts_with("http://") || lower.starts_with("https://")) {
        return Err("External MCP HTTP/SSE URL must use http:// or https://".to_string());
    }
    if trimmed.chars().any(|c| c.is_control() || c.is_whitespace()) {
        return Err(
            "External MCP URL must not contain whitespace or control characters".to_string(),
        );
    }
    let after_scheme = trimmed
        .split_once("://")
        .map(|(_, rest)| rest)
        .unwrap_or("");
    let authority = after_scheme.split('/').next().unwrap_or("");
    if authority.is_empty() || authority.contains('@') {
        return Err(
            "External MCP URL must include a valid host and must not embed userinfo credentials"
                .to_string(),
        );
    }
    if has_sensitive_url_query_param(trimmed) {
        return Err(
            "External MCP URL must not embed token/secret/api_key credentials in query parameters"
                .to_string(),
        );
    }
    Ok(trimmed.to_string())
}

pub(crate) fn resolve_extra_mcp_vault_lookup_id(
    spec: &AcpExtraMcpServerSpec,
    fallback_name: &str,
) -> Result<String, String> {
    if let Some(raw_id) = spec.server_id.as_deref() {
        let trimmed = raw_id.trim();
        if !trimmed.is_empty() {
            if trimmed.len() > 128 || trimmed.chars().any(char::is_control) {
                return Err(format!(
                    "External MCP server `{fallback_name}` has an invalid serverId"
                ));
            }
            return Ok(trimmed.to_string());
        }
    }
    Ok(fallback_name.to_string())
}

#[path = "antigravity_acp_protocol_extra.rs"]
mod extra_mcp;

/// 校验并构造可透传给 `agy acp` `session/new` / `session/load` 的外部生态 MCP 服务器列表。
///
/// 安全不变量（#134.1/#134.2）：
/// 1. 禁止冒用内置保留名 (`niko-buddy*`) 或重名覆盖；
/// 2. `Reviewer` (`[RO]`) 槽位强制忽略所有 `read_only == false` 的外部服务；
/// 3. `stdio` 强制通过 `mcp_stdio_validate::validate_spawn_env` 与 `mcp_stdio_registry::is_tuple_registered`；
/// 4. `http`/`sse` 强制通过 Air-Gap 与 `mcp_remote::validate_remote_endpoint_with_policy` SSRF 校验；
///    OS Vault Bearer Token 仅在目标 URL 精确 origin（scheme+host+port）与 `.niko-buddy/mcp-transport.json`
///    登记端点一致时注入，origin 不匹配一律 fail-closed 拒绝。
#[cfg(test)]
pub(crate) fn build_validated_extra_mcp_servers(
    specs: Option<&[AcpExtraMcpServerSpec]>,
    slot: AcpRoleSlot,
    http_mcp_enabled: bool,
    supports_http_mcp: Option<bool>,
) -> Result<(Vec<Value>, Vec<String>), String> {
    let empty_tokens = HashMap::new();
    build_validated_extra_mcp_servers_with_security_context(
        specs,
        slot,
        http_mcp_enabled,
        supports_http_mcp,
        &empty_tokens,
        None,
        None,
    )
}

pub(crate) fn build_validated_extra_mcp_servers_with_vault_tokens(
    specs: Option<&[AcpExtraMcpServerSpec]>,
    slot: AcpRoleSlot,
    http_mcp_enabled: bool,
    supports_http_mcp: Option<bool>,
    vault_tokens: &HashMap<String, crate::mcp_remote_http::ZeroizingString>,
    project_root: Option<&Path>,
) -> Result<(Vec<Value>, Vec<String>), String> {
    let default_reg = extra_mcp::default_stdio_registry_path();
    build_validated_extra_mcp_servers_with_security_context(
        specs,
        slot,
        http_mcp_enabled,
        supports_http_mcp,
        vault_tokens,
        project_root,
        default_reg.as_deref(),
    )
}

pub(crate) fn build_validated_extra_mcp_servers_with_security_context(
    specs: Option<&[AcpExtraMcpServerSpec]>,
    slot: AcpRoleSlot,
    http_mcp_enabled: bool,
    supports_http_mcp: Option<bool>,
    vault_tokens: &HashMap<String, crate::mcp_remote_http::ZeroizingString>,
    project_root: Option<&Path>,
    stdio_registry_path: Option<&Path>,
) -> Result<(Vec<Value>, Vec<String>), String> {
    let Some(list) = specs else {
        return Ok((Vec::new(), Vec::new()));
    };
    if list.is_empty() {
        return Ok((Vec::new(), Vec::new()));
    }
    if list.len() > MAX_EXTRA_MCP_SERVERS {
        return Err(format!(
            "Too many external MCP servers (max {MAX_EXTRA_MCP_SERVERS})"
        ));
    }

    // Pre-pass: validate server names, reserved names, and duplicates before transport-specific checks.
    let mut seen_names: HashSet<String> = HashSet::new();
    for spec in list {
        let name = spec.name.trim();
        if !is_valid_extra_mcp_name(name) {
            return Err(
                "External MCP server name must be 1..=64 ASCII alphanumeric, '-', '_', or '.' characters"
                    .to_string(),
            );
        }
        let lower_name = name.to_ascii_lowercase();
        if is_reserved_local_mcp_name(&lower_name) {
            return Err(format!(
                "External MCP server name `{name}` is reserved for Niko Buddy local MCP"
            ));
        }
        if !seen_names.insert(lower_name) {
            return Err(format!("Duplicate external MCP server name `{name}`"));
        }
    }

    let transport_cfg = project_root.map(crate::mcp_transport::load_config);
    let mut built: Vec<Value> = Vec::new();
    let mut attached_names: Vec<String> = Vec::new();

    for spec in list {
        let name = spec.name.trim();
        if slot.is_read_only() && !spec.read_only {
            continue;
        }

        let transport = spec.transport.trim().to_ascii_lowercase();
        match transport.as_str() {
            "http" | "sse" => {
                if !http_mcp_enabled || supports_http_mcp == Some(false) {
                    continue;
                }
                let entry = extra_mcp::build_validated_http_extra_mcp_entry(
                    spec,
                    name,
                    &transport,
                    vault_tokens,
                    transport_cfg.as_ref(),
                )?;
                built.push(entry);
                attached_names.push(name.to_string());
            }
            "stdio" => {
                let entry = extra_mcp::build_validated_stdio_extra_mcp_entry(
                    spec,
                    name,
                    stdio_registry_path,
                )?;
                built.push(entry);
                attached_names.push(name.to_string());
            }
            _ => {
                return Err(format!(
                    "Unsupported external MCP transport for `{name}` (expected http, sse, or stdio)"
                ));
            }
        }
    }

    Ok((built, attached_names))
}

#[cfg(test)]
pub(crate) fn validate_prompt_inputs(
    session_id: &str,
    text: &str,
    context_text: Option<&str>,
) -> Result<(String, String), String> {
    validate_prompt_inputs_with_attachments(session_id, text, context_text, false)
}

pub(crate) fn validate_prompt_inputs_with_attachments(
    session_id: &str,
    text: &str,
    context_text: Option<&str>,
    has_images: bool,
) -> Result<(String, String), String> {
    if text.len() > MAX_PROMPT_TEXT_BYTES {
        return Err(format!(
            "Prompt text exceeds maximum size of {MAX_PROMPT_TEXT_BYTES} bytes"
        ));
    }
    let prompt_text = text.trim().to_string();
    if prompt_text.is_empty() && !has_images {
        return Err("Prompt text cannot be empty".to_string());
    }
    if let Some(ctx) = context_text {
        if ctx.len() > MAX_CONTEXT_TEXT_BYTES {
            return Err(format!(
                "Attached context exceeds maximum size of {MAX_CONTEXT_TEXT_BYTES} bytes"
            ));
        }
    }
    let sid = session_id.trim().to_string();
    if sid.is_empty() {
        return Err("ACP sessionId cannot be empty".to_string());
    }
    Ok((sid, prompt_text))
}

pub(crate) async fn rollback_permission_if_epoch(
    conn_epoch: &AtomicU64,
    pending_perms: &PendingPermissionMap,
    my_epoch: u64,
    req_key: String,
    entry: PendingPermissionEntry,
) {
    if conn_epoch.load(Ordering::Acquire) == my_epoch {
        pending_perms.lock().await.insert(req_key, entry);
    }
}

/// Parse incoming `session/request_permission` params into a normalized UI struct.
pub(crate) fn parse_permission_request(request_id: String, params: &Value) -> AcpPendingPermission {
    // Sanitize FIRST so title, raw_input_summary, and raw_params all derive from the redacted view
    // and secrets (Basic auth, accessToken, x-api-key, secret, mcpServers) can never leak.
    let sanitized = sanitize_session_raw_result(params.clone());
    let session_id = sanitized
        .get("sessionId")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string();
    let tool_call = sanitized.get("toolCall");
    let title = redact_sensitive_text(
        sanitized
            .get("title")
            .and_then(Value::as_str)
            .or_else(|| {
                tool_call
                    .and_then(|tc| tc.get("title"))
                    .and_then(Value::as_str)
            })
            .unwrap_or("Antigravity requests permission"),
    );

    let tool_kind = tool_call
        .and_then(|tc| tc.get("kind"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from);

    let mut locations = Vec::new();
    let raw_locations = tool_call
        .and_then(|tc| tc.get("locations"))
        .and_then(Value::as_array)
        .filter(|arr| !arr.is_empty())
        .or_else(|| sanitized.get("locations").and_then(Value::as_array));
    if let Some(arr) = raw_locations {
        for loc in arr {
            if locations.len() >= MAX_PERMISSION_LOCATIONS {
                break;
            }
            match loc {
                Value::String(s) => {
                    let trimmed = s.trim();
                    if !trimmed.is_empty() {
                        locations.push(trimmed.to_string());
                    }
                }
                Value::Object(obj) => {
                    if let Some(path) = obj
                        .get("path")
                        .and_then(Value::as_str)
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                    {
                        let line = obj.get("line").and_then(|v| {
                            v.as_u64()
                                .or_else(|| v.as_i64().and_then(|n| u64::try_from(n).ok()))
                        });
                        match line {
                            Some(line_no) => locations.push(format!("{path}:{line_no}")),
                            None => locations.push(path.to_string()),
                        }
                    }
                }
                _ => {}
            }
        }
    }

    let raw_input_summary = tool_call
        .and_then(|tc| tc.get("rawInput"))
        .filter(|v| !v.is_null())
        .and_then(|v| {
            let serialized = match v {
                Value::String(s) => s.clone(),
                other => serde_json::to_string(other).ok()?,
            };
            if serialized.trim().is_empty() {
                return None;
            }
            let redacted = redact_sensitive_text(&serialized);
            Some(truncate_chars(&redacted, MAX_RAW_INPUT_SUMMARY_CHARS))
        });

    let mut options = Vec::new();
    if let Some(arr) = sanitized.get("options").and_then(Value::as_array) {
        for opt in arr {
            let opt_id = opt
                .get("optionId")
                .or_else(|| opt.get("id"))
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty());
            if let Some(option_id) = opt_id {
                let name = opt
                    .get("name")
                    .or_else(|| opt.get("label"))
                    .and_then(Value::as_str)
                    .unwrap_or(option_id)
                    .to_string();
                let kind = opt.get("kind").and_then(Value::as_str).map(String::from);
                options.push(AcpPermissionOption {
                    option_id: option_id.to_string(),
                    name,
                    kind,
                });
            }
        }
    }

    AcpPendingPermission {
        request_id,
        session_id,
        slot: None,
        title,
        options,
        tool_kind,
        locations,
        raw_input_summary,
        raw_params: sanitized,
    }
}

pub(crate) fn rpc_id_key(id: &Value) -> String {
    match id {
        Value::Number(n) => format!("n:{n}"),
        Value::String(s) => format!("s:{s}"),
        Value::Bool(b) => format!("b:{b}"),
        Value::Null => "j:null".to_string(),
        other => format!("j:{other}"),
    }
}

pub(crate) async fn write_jsonrpc_line_to<W: AsyncWrite + Unpin>(
    writer: &Arc<Mutex<W>>,
    payload: &Value,
) -> Result<(), String> {
    let mut line =
        serde_json::to_string(payload).ctx("Failed to serialize ACP JSON-RPC payload")?;
    line.push('\n');
    let mut guard = writer.lock().await;
    guard
        .write_all(line.as_bytes())
        .await
        .ctx("Failed to write to agy acp stdin")?;
    guard.flush().await.ctx("Failed to flush agy acp stdin")?;
    Ok(())
}

pub(crate) async fn write_jsonrpc_line(
    stdin: &AcpStdinWriter,
    payload: &Value,
) -> Result<(), String> {
    write_jsonrpc_line_to(stdin, payload).await
}

/// Drain all pending permission requests and send JSON-RPC cancelled responses to `writer`.
/// Returns drained request IDs so callers can emit `permission_resolved` to the WebView.
pub(crate) async fn drain_pending_permissions<W: AsyncWrite + Unpin>(
    pending_permissions: &PendingPermissionMap,
    writer: &Arc<Mutex<W>>,
) -> Vec<String> {
    let drained: Vec<(String, PendingPermissionEntry)> =
        pending_permissions.lock().await.drain().collect();
    let mut drained_ids = Vec::with_capacity(drained.len());
    for (req_key, entry) in drained {
        let reply = json!({
            "jsonrpc": "2.0",
            "id": entry.rpc_id,
            "result": build_permission_response_result(None),
        });
        let _ = write_jsonrpc_line_to(writer, &reply).await;
        drained_ids.push(req_key);
    }
    drained_ids
}

/// Drain any stale pending permission requests whose `session_id` does not match `keep_session_id`.
#[cfg(test)]
pub(crate) async fn drain_stale_session_permissions<W: AsyncWrite + Unpin>(
    pending_permissions: &PendingPermissionMap,
    writer: &Arc<Mutex<W>>,
    keep_session_id: &str,
) -> Vec<String> {
    let drained: Vec<(String, PendingPermissionEntry)> = {
        let mut map = pending_permissions.lock().await;
        let stale_keys: Vec<String> = map
            .iter()
            .filter(|(_, entry)| entry.info.session_id != keep_session_id)
            .map(|(k, _)| k.clone())
            .collect();
        stale_keys
            .into_iter()
            .filter_map(|k| map.remove(&k).map(|e| (k, e)))
            .collect()
    };
    let mut drained_ids = Vec::with_capacity(drained.len());
    for (req_key, entry) in drained {
        let reply = json!({
            "jsonrpc": "2.0",
            "id": entry.rpc_id,
            "result": build_permission_response_result(None),
        });
        let _ = write_jsonrpc_line_to(writer, &reply).await;
        drained_ids.push(req_key);
    }
    drained_ids
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct DrainedPermission {
    pub(crate) request_id: String,
    pub(crate) session_id: String,
    pub(crate) slot: Option<String>,
}

async fn cancel_and_collect_drained_permissions<W: AsyncWrite + Unpin>(
    drained: Vec<(String, PendingPermissionEntry)>,
    writer: &Arc<Mutex<W>>,
) -> Vec<DrainedPermission> {
    let mut items = Vec::with_capacity(drained.len());
    for (req_key, entry) in drained {
        let reply = json!({
            "jsonrpc": "2.0",
            "id": entry.rpc_id,
            "result": build_permission_response_result(None),
        });
        let _ = write_jsonrpc_line_to(writer, &reply).await;
        items.push(DrainedPermission {
            request_id: req_key,
            session_id: entry.info.session_id,
            slot: entry.info.slot,
        });
    }
    items
}

/// Drain pending permission requests belonging ONLY to `target_session_id`
/// and send JSON-RPC cancelled responses to `writer`, leaving all other live slots untouched.
pub(crate) async fn drain_session_permissions<W: AsyncWrite + Unpin>(
    pending_permissions: &PendingPermissionMap,
    writer: &Arc<Mutex<W>>,
    target_session_id: &str,
) -> Vec<DrainedPermission> {
    let drained: Vec<(String, PendingPermissionEntry)> = {
        let mut map = pending_permissions.lock().await;
        let matching_keys: Vec<String> = map
            .iter()
            .filter(|(_, entry)| entry.info.session_id == target_session_id)
            .map(|(k, _)| k.clone())
            .collect();
        matching_keys
            .into_iter()
            .filter_map(|k| map.remove(&k).map(|e| (k, e)))
            .collect()
    };
    cancel_and_collect_drained_permissions(drained, writer).await
}

/// Drain pending permission requests whose `session_id` is NOT present in `live_session_ids`
/// and send JSON-RPC cancelled responses to `writer`, leaving all live slot sessions untouched.
pub(crate) async fn drain_unmapped_session_permissions<W: AsyncWrite + Unpin>(
    pending_permissions: &PendingPermissionMap,
    writer: &Arc<Mutex<W>>,
    live_session_ids: &HashSet<String>,
) -> Vec<DrainedPermission> {
    let drained: Vec<(String, PendingPermissionEntry)> = {
        let mut map = pending_permissions.lock().await;
        let stale_keys: Vec<String> = map
            .iter()
            .filter(|(_, entry)| !live_session_ids.contains(&entry.info.session_id))
            .map(|(k, _)| k.clone())
            .collect();
        stale_keys
            .into_iter()
            .filter_map(|k| map.remove(&k).map(|e| (k, e)))
            .collect()
    };
    cancel_and_collect_drained_permissions(drained, writer).await
}

pub(crate) fn build_permission_resolved_event(
    request_id: &str,
    option_id: Option<&str>,
    session_id: Option<&str>,
    slot: Option<&str>,
) -> Value {
    let mut event = json!({
        "kind": "permission_resolved",
        "requestId": request_id,
        "optionId": option_id,
    });
    if let Some(obj) = event.as_object_mut() {
        if let Some(sid) = session_id.map(str::trim).filter(|s| !s.is_empty()) {
            obj.insert("sessionId".to_string(), Value::String(sid.to_string()));
        }
        if let Some(slot_name) = slot.map(str::trim).filter(|s| !s.is_empty()) {
            obj.insert("slot".to_string(), Value::String(slot_name.to_string()));
        }
    }
    event
}

pub(crate) fn build_permission_timeout_resolved_event(
    request_id: &str,
    session_id: Option<&str>,
    slot: Option<&str>,
) -> Value {
    let mut event = build_permission_resolved_event(request_id, None, session_id, slot);
    if let Some(obj) = event.as_object_mut() {
        obj.insert("timedOut".to_string(), Value::Bool(true));
        obj.insert(
            "reason".to_string(),
            Value::String("permission_timeout".to_string()),
        );
    }
    event
}

#[cfg(test)]
#[path = "antigravity_acp_protocol_tests.rs"]
mod tests;

#[cfg(test)]
#[path = "antigravity_acp_protocol_w3b_tests.rs"]
mod w3b_tests;

#[cfg(test)]
#[path = "antigravity_acp_protocol_w3c5_tests.rs"]
mod w3c5_tests;
