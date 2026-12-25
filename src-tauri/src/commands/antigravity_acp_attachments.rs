// Copyright (c) 2026 Niko Buddy Contributors. MIT License.
// SPDX-License-Identifier: MIT

//! Multimodal prompt attachments, multi-file context budgeting, additional
//! directory (`--add-dir` / `additionalDirectories`) validation, custom agent
//! (`--agent`) validation, and fail-closed slot mode guards for `antigravity_acp`.

use std::collections::HashSet;
use std::path::Path;

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use super::antigravity_acp_sanitize::sanitize_context_title;
use super::antigravity_acp_types::{AcpRoleSlot, MAX_CONTEXT_TEXT_BYTES};
use crate::err_ctx::ResultCtxExt;

pub(crate) const MAX_PROMPT_IMAGES: usize = 4;
pub(crate) const MAX_PROMPT_IMAGE_BASE64_BYTES: usize = 6 * 1024 * 1024;
pub(crate) const MAX_EXTRA_CONTEXT_FILES: usize = 8;
pub(crate) const MAX_TOTAL_EXTRA_CONTEXT_BYTES: usize = 300_000;
pub(crate) const MAX_ADDITIONAL_DIRS: usize = 8;
pub(crate) const MAX_AGENT_NAME_CHARS: usize = 64;
pub(crate) const MAX_MODE_ID_CHARS: usize = 64;

const ALLOWED_IMAGE_MIME_TYPES: &[&str] = &["image/png", "image/jpeg", "image/webp", "image/gif"];

/// Read-only safe modes allowed on the `[RO]` `Reviewer` slot.
/// Fail-closed: any write-escalating or unknown mode (`accept-edits`, `auto`,
/// `yolo`, `bypass`, etc.) is rejected on `Reviewer`.
const REVIEWER_ALLOWED_MODES: &[&str] = &[
    "default",
    "plan",
    "read-only",
    "readonly",
    "review",
    "ask",
    "inspect",
];

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AcpPromptImageAttachment {
    pub mime_type: String,
    pub data_base64: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AcpPromptFileContext {
    pub title: String,
    pub text: String,
}

fn is_valid_base64_byte(b: u8) -> bool {
    b.is_ascii_alphanumeric() || matches!(b, b'+' | b'/' | b'=')
}

/// Strictly validate optional multimodal image attachments before building ACP `image` blocks.
pub(crate) fn validate_prompt_images(
    images: Option<&[AcpPromptImageAttachment]>,
) -> Result<Vec<AcpPromptImageAttachment>, String> {
    let Some(list) = images else {
        return Ok(Vec::new());
    };
    if list.is_empty() {
        return Ok(Vec::new());
    }
    if list.len() > MAX_PROMPT_IMAGES {
        return Err(format!(
            "Too many image attachments (max {MAX_PROMPT_IMAGES} per prompt)"
        ));
    }

    let mut validated = Vec::with_capacity(list.len());
    for (idx, item) in list.iter().enumerate() {
        let mime = item.mime_type.trim().to_ascii_lowercase();
        if !ALLOWED_IMAGE_MIME_TYPES.contains(&mime.as_str()) {
            return Err(format!(
                "Unsupported image attachment #{} MIME type `{}` (allowed: image/png, image/jpeg, image/webp, image/gif)",
                idx + 1,
                mime
            ));
        }

        let cleaned: String = item
            .data_base64
            .chars()
            .filter(|c| !c.is_ascii_whitespace())
            .collect();
        if cleaned.is_empty() {
            return Err(format!(
                "Image attachment #{} data cannot be empty",
                idx + 1
            ));
        }
        if cleaned.len() > MAX_PROMPT_IMAGE_BASE64_BYTES {
            return Err(format!(
                "Image attachment #{} exceeds maximum encoded size ({} MiB)",
                idx + 1,
                MAX_PROMPT_IMAGE_BASE64_BYTES / (1024 * 1024)
            ));
        }
        if !cleaned.bytes().all(is_valid_base64_byte) {
            return Err(format!(
                "Image attachment #{} contains invalid base64 characters",
                idx + 1
            ));
        }

        let safe_name = item
            .name
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(|s| sanitize_context_title(Some(s)));

        validated.push(AcpPromptImageAttachment {
            mime_type: mime,
            data_base64: cleaned,
            name: safe_name,
        });
    }

    Ok(validated)
}

/// Strictly validate additional `@file` context blocks with per-file and cumulative byte budgets.
pub(crate) fn validate_extra_contexts(
    extra: Option<&[AcpPromptFileContext]>,
) -> Result<Vec<AcpPromptFileContext>, String> {
    let Some(list) = extra else {
        return Ok(Vec::new());
    };
    if list.is_empty() {
        return Ok(Vec::new());
    }
    if list.len() > MAX_EXTRA_CONTEXT_FILES {
        return Err(format!(
            "Too many extra file contexts (max {MAX_EXTRA_CONTEXT_FILES} per prompt)"
        ));
    }

    let mut total_bytes: usize = 0;
    let mut validated = Vec::with_capacity(list.len());
    for (idx, item) in list.iter().enumerate() {
        let trimmed_text = item.text.trim();
        if trimmed_text.is_empty() {
            continue;
        }
        if trimmed_text.len() > MAX_CONTEXT_TEXT_BYTES {
            return Err(format!(
                "Extra file context #{} exceeds maximum size ({MAX_CONTEXT_TEXT_BYTES} bytes)",
                idx + 1
            ));
        }
        total_bytes = total_bytes.saturating_add(trimmed_text.len());
        if total_bytes > MAX_TOTAL_EXTRA_CONTEXT_BYTES {
            return Err(format!(
                "Total extra file context exceeds maximum size ({MAX_TOTAL_EXTRA_CONTEXT_BYTES} bytes)"
            ));
        }
        let title = sanitize_context_title(Some(item.title.as_str()));
        validated.push(AcpPromptFileContext {
            title,
            text: trimmed_text.to_string(),
        });
    }

    Ok(validated)
}

/// Build ACP v1 `session/prompt` content blocks supporting primary context,
/// multi-file `@` context attachments, multimodal `image` blocks, and user prompt text.
pub(crate) fn build_prompt_blocks_full(
    context_title: Option<String>,
    context_text: Option<String>,
    extra_contexts: &[AcpPromptFileContext],
    images: &[AcpPromptImageAttachment],
    prompt_text: String,
) -> Vec<Value> {
    let mut blocks: Vec<Value> = Vec::new();
    if let Some(ctx) = context_text
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        let label = sanitize_context_title(context_title.as_deref());
        blocks.push(json!({
            "type": "text",
            "text": format!("[Attached context: {label}]\n{ctx}"),
        }));
    }

    for extra in extra_contexts {
        let trimmed = extra.text.trim();
        if trimmed.is_empty() {
            continue;
        }
        let label = sanitize_context_title(Some(extra.title.as_str()));
        blocks.push(json!({
            "type": "text",
            "text": format!("[Attached context: {label}]\n{trimmed}"),
        }));
    }

    for img in images {
        blocks.push(json!({
            "type": "image",
            "mimeType": img.mime_type,
            "data": img.data_base64,
        }));
    }

    if !prompt_text.trim().is_empty() || blocks.is_empty() {
        blocks.push(json!({
            "type": "text",
            "text": prompt_text,
        }));
    }

    blocks
}

/// Strictly validate additional workspace directories (`--add-dir` / `additionalDirectories`):
/// absolute paths only, verified against `fs_scope::assert_path(..., Access::Read)`,
/// verified existing directories, deduplicated, capped at `MAX_ADDITIONAL_DIRS`.
pub(crate) fn validate_additional_dirs(dirs: Option<&[String]>) -> Result<Vec<String>, String> {
    let Some(raw_list) = dirs else {
        return Ok(Vec::new());
    };
    if raw_list.is_empty() {
        return Ok(Vec::new());
    }

    let mut seen: HashSet<String> = HashSet::new();
    let mut validated: Vec<String> = Vec::new();
    for raw in raw_list {
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            continue;
        }
        if trimmed.chars().any(char::is_control) {
            return Err(
                "Additional workspace directory must not contain control characters".into(),
            );
        }
        if validated.len() >= MAX_ADDITIONAL_DIRS {
            return Err(format!(
                "Too many additional workspace directories (max {MAX_ADDITIONAL_DIRS})"
            ));
        }
        let path = Path::new(trimmed);
        if !path.is_absolute() {
            return Err(format!(
                "Invalid additional workspace directory (must be an absolute path): {trimmed}"
            ));
        }
        crate::fs_scope::assert_path(path, crate::fs_scope::Access::Read)?;
        let meta = std::fs::metadata(path).ctx_fmt(format_args!(
            "Invalid additional workspace directory (cannot access `{trimmed}`)"
        ))?;
        if !meta.is_dir() {
            return Err(format!(
                "Invalid additional workspace directory (path is not a directory): {trimmed}"
            ));
        }
        let dedup_key = if cfg!(windows) {
            trimmed.to_ascii_lowercase()
        } else {
            trimmed.to_string()
        };
        if seen.insert(dedup_key) {
            validated.push(trimmed.to_string());
        }
    }

    Ok(validated)
}

/// Strictly validate optional custom `agy --agent <name>` identifier.
/// Rejects flag injection (leading `-`), control characters, whitespace, and invalid symbols.
pub(crate) fn validate_agent_name(agent: Option<&str>) -> Result<Option<String>, String> {
    let Some(trimmed) = agent.map(str::trim).filter(|s| !s.is_empty()) else {
        return Ok(None);
    };
    if trimmed.len() > MAX_AGENT_NAME_CHARS {
        return Err(format!(
            "Invalid ACP custom agent name (max {MAX_AGENT_NAME_CHARS} chars)"
        ));
    }
    if trimmed.starts_with('-') {
        return Err("Invalid ACP custom agent name: must not start with `-`".to_string());
    }
    if !trimmed
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b':'))
    {
        return Err(
            "Invalid ACP custom agent name: allowed characters are ASCII letters, digits, `-`, `_`, `.`, and `:`"
                .to_string(),
        );
    }
    Ok(Some(trimmed.to_string()))
}

/// Fail-closed mode validator enforcing `[RO]` `Reviewer` slot isolation.
/// `Reviewer` may only use explicit read-only / planning modes (`default`, `plan`, etc.)
/// and is strictly blocked from write-escalating modes (`accept-edits`, `auto`, `yolo`, `bypass`).
pub(crate) fn validate_slot_mode_change(
    slot: AcpRoleSlot,
    mode_id: &str,
) -> Result<String, String> {
    let trimmed = mode_id.trim();
    if trimmed.is_empty() {
        return Err("ACP modeId cannot be empty".to_string());
    }
    if trimmed.len() > MAX_MODE_ID_CHARS || trimmed.chars().any(char::is_control) {
        return Err("ACP modeId is invalid".to_string());
    }
    if slot.is_read_only() {
        let lower = trimmed.to_ascii_lowercase();
        if !REVIEWER_ALLOWED_MODES.contains(&lower.as_str()) {
            return Err(format!(
                "Reviewer [RO] slot cannot switch to write-escalating mode `{trimmed}`; only read-only or plan modes (default, plan) are permitted"
            ));
        }
    }
    Ok(trimmed.to_string())
}

/// Extract initial active mode ID from an ACP `session/new`, `session/load`, or `session/fork` response.
pub(crate) fn extract_initial_mode(raw: &Value) -> Option<String> {
    if let Some(mode_id) = raw
        .get("modes")
        .and_then(|m| m.get("currentModeId").or_else(|| m.get("current_mode_id")))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        return Some(mode_id.to_string());
    }

    raw.get("configOptions")
        .and_then(Value::as_array)
        .and_then(|arr| {
            arr.iter().find_map(|item| {
                let id = item.get("id").and_then(Value::as_str).unwrap_or_default();
                let category = item
                    .get("category")
                    .and_then(Value::as_str)
                    .unwrap_or_default();
                if id.eq_ignore_ascii_case("mode") || category.eq_ignore_ascii_case("mode") {
                    item.get("currentValue")
                        .and_then(Value::as_str)
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .map(String::from)
                } else {
                    None
                }
            })
        })
}

/// Build arguments for official `agy acp`.
/// Strictly omits `--dangerously-skip-permissions` and `--override_user_agent_name`.
#[cfg(test)]
pub(crate) fn build_acp_args(enable_http_mcp: bool) -> Vec<String> {
    build_acp_args_with_options(enable_http_mcp, &[], None, false)
}

/// Build arguments for official `agy acp` with optional multi-directory (`--add-dir`),
/// custom agent (`--agent`), and sandbox (`--sandbox`) flags.
/// Strictly omits `--dangerously-skip-permissions`, `--override_user_agent_name`, and `--yolo`.
pub(crate) fn build_acp_args_with_options(
    enable_http_mcp: bool,
    additional_dirs: &[String],
    selected_agent: Option<&str>,
    sandbox: bool,
) -> Vec<String> {
    let mut args = vec!["acp".to_string()];
    if enable_http_mcp {
        // Per https://antigravity.google/docs/ide/extensions/acp#flags:
        // `--process-per-session` is required when the editor configures HTTP MCP servers.
        args.push("--process-per-session".to_string());
    }
    for dir in additional_dirs {
        let trimmed = dir.trim();
        if !trimmed.is_empty() {
            args.push("--add-dir".to_string());
            args.push(trimmed.to_string());
        }
    }
    if let Some(agent) = selected_agent.map(str::trim).filter(|s| !s.is_empty()) {
        args.push("--agent".to_string());
        args.push(agent.to_string());
    }
    if sandbox {
        args.push("--sandbox".to_string());
    }
    args
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub(crate) struct ParsedAgentCapabilities {
    pub supports_http_mcp: Option<bool>,
    pub supports_load_session: Option<bool>,
    pub supports_close_session: Option<bool>,
    pub supports_image_prompt: Option<bool>,
    pub supports_list_sessions: Option<bool>,
    pub supports_fork_session: Option<bool>,
    pub supports_additional_directories: Option<bool>,
}

/// Parse `agentCapabilities` / `agent_capabilities` from ACP `initialize` result.
///
/// Guardrail G-A3:
/// - When `agentCapabilities` / `agent_capabilities` object is present, return
///   explicit `Some(bool)` capability flags for HTTP MCP, session load/close/list/fork/
///   additionalDirectories, and multimodal `promptCapabilities.image`.
/// - Supports both legacy top-level `loadSession` and ACP v1 / `agy 1.6.1+`
///   `sessionCapabilities.{load, close, list, fork, additionalDirectories}` objects.
/// - When `agentCapabilities` is completely absent (minimal legacy/mock fixture), leave all `None`.
pub(crate) fn parse_agent_capabilities(init_res: &Value) -> ParsedAgentCapabilities {
    let Some(caps) = init_res
        .get("agentCapabilities")
        .or_else(|| init_res.get("agent_capabilities"))
        .and_then(Value::as_object)
    else {
        return ParsedAgentCapabilities::default();
    };

    let http = caps
        .get("mcpCapabilities")
        .or_else(|| caps.get("mcp_capabilities"))
        .and_then(Value::as_object)
        .and_then(|mcp| mcp.get("http"))
        .and_then(Value::as_bool);
    let prompt_caps = caps
        .get("promptCapabilities")
        .or_else(|| caps.get("prompt_capabilities"))
        .and_then(Value::as_object);
    let image_prompt = prompt_caps
        .and_then(|pc| pc.get("image"))
        .and_then(Value::as_bool);
    let session_caps = caps
        .get("sessionCapabilities")
        .or_else(|| caps.get("session_capabilities"))
        .and_then(Value::as_object);
    let cap_enabled = |key: &str, snake_key: &str| {
        session_caps
            .and_then(|sc| sc.get(key).or_else(|| sc.get(snake_key)))
            .map(|v| v.is_object() || v.as_bool() == Some(true))
    };
    let top_load = caps
        .get("loadSession")
        .or_else(|| caps.get("load_session"))
        .and_then(Value::as_bool);
    let load_session = match top_load {
        Some(v) => Some(v),
        None => cap_enabled("load", "load"),
    };
    let close_session = cap_enabled("close", "close");
    let list_sessions = cap_enabled("list", "list");
    let fork_session = cap_enabled("fork", "fork");
    let additional_directories = cap_enabled("additionalDirectories", "additional_directories");

    ParsedAgentCapabilities {
        supports_http_mcp: Some(http == Some(true)),
        supports_load_session: Some(load_session == Some(true)),
        supports_close_session: Some(close_session == Some(true)),
        supports_image_prompt: Some(image_prompt == Some(true)),
        supports_list_sessions: Some(list_sessions == Some(true)),
        supports_fork_session: Some(fork_session == Some(true)),
        supports_additional_directories: Some(additional_directories == Some(true)),
    }
}

#[cfg(test)]
#[path = "antigravity_acp_attachments_tests.rs"]
mod tests;
