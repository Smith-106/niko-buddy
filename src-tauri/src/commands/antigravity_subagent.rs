// Copyright (c) 2026 Niko Buddy Contributors. MIT License.
// SPDX-License-Identifier: MIT

//! Controlled unmodified official `agy` subagent / headless tool delegation.
//!
//! Compliance boundary (Google Antigravity Additional Terms §6, updated 2026-11-30):
//! - Explicitly permitted: invoking the unmodified official Antigravity CLI harness (`agy -p`)
//!   as a controlled tool or subagent from another harness.
//! - Explicitly prohibited (§6(b)): repurposing `agy` as a raw model proxy / generic
//!   chat-completion inference backend for an external agent loop, modifying the runtime,
//!   extracting OAuth credentials, or pooling entitlements across users.
//! - Accordingly, this module:
//!   1. Never accepts raw `messages[]` arrays or custom system-prompt overrides; it builds
//!      a bounded role-scoped subagent delegation prompt with Draft-first boundaries.
//!   2. Launches only the unmodified official `agy` binary via `find_agy_command()`.
//!   3. Never passes `--dangerously-skip-permissions`, `--override_user_agent_name`, or `--yolo`.
//!   4. Enables `--sandbox` by default unless explicitly opted out by the confirmed user call.
//!   5. Enforces fail-closed workspace path validation, Windows JobObject `ProcessTree` cleanup,
//!      `kill_on_drop(true)`, bounded stdout/stderr draining, and credential redaction.

use std::collections::HashMap;
use std::path::{Component, Path, PathBuf, Prefix};
use std::process::Stdio;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use tauri::State;
use tokio::io::{AsyncRead, AsyncReadExt};
use tokio::process::Command;
use tokio::sync::watch;

use crate::agent_gate::active_gate_project_root;
use crate::agent_gate_policy::{
    assert_no_symlink_or_reparse_in_scope, metadata_is_symlink_or_reparse_point,
};
use crate::mcp_server::trusted_workspaces::{
    strip_verbatim_prefix, validate_basic_absolute_dir_syntax, TrustedWorkspacesStore,
};

use super::antigravity_acp::{merge_loopback_no_proxy, redact_sensitive_text};
use super::antigravity_cli::{find_agy_command, suppress_windows_console};
use super::cli_resolver::child_path_env;
use super::local_cli_config::{apply_local_cli_environment, ensure_cli_workspace_dir};
use super::process_tree;

pub(crate) const ALLOWED_SUBAGENT_ROLES: [&str; 4] =
    ["reviewer", "researcher", "architect", "brainstorm"];
pub(crate) const ALLOWED_SUBAGENT_EFFORTS: [&str; 5] = ["low", "medium", "high", "xhigh", "max"];

const DEFAULT_SUBAGENT_ROLE: &str = "reviewer";
const DEFAULT_TIMEOUT_SECS: u64 = 120;
const MIN_TIMEOUT_SECS: u64 = 15;
const MAX_TIMEOUT_SECS: u64 = 300;
const HARD_KILL_GRACE_SECS: u64 = 15;
const MAX_TASK_CHARS: usize = 16_000;
const MAX_CONTEXT_EXCERPT_CHARS: usize = 32_000;
const MAX_MODEL_SLUG_CHARS: usize = 80;
const MAX_STDOUT_BYTES: usize = 4 * 1024 * 1024;
const MAX_STDERR_BYTES: usize = 64 * 1024;
const MAX_STDERR_SUMMARY_CHARS: usize = 2_000;
const MAX_FALLBACK_TEXT_CHARS: usize = 4_000;
const PRE_CANCEL_TTL: Duration = Duration::from_secs(60);
const MAX_PRE_CANCEL_ENTRIES: usize = 256;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "camelCase")]
pub struct AntigravitySubagentUsage {
    pub input_tokens: Option<u64>,
    pub output_tokens: Option<u64>,
    pub thinking_tokens: Option<u64>,
    pub cache_read_tokens: Option<u64>,
    pub total_tokens: Option<u64>,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AntigravitySubagentResult {
    pub ok: bool,
    pub role: String,
    pub sandbox: bool,
    pub workspace_path: String,
    pub binary_path: String,
    pub status: String,
    pub conversation_id: Option<String>,
    pub response: String,
    pub error: Option<String>,
    pub stderr_summary: Option<String>,
    pub duration_seconds: Option<f64>,
    pub num_turns: Option<u32>,
    pub usage: Option<AntigravitySubagentUsage>,
    pub exit_code: Option<i32>,
}

#[derive(Debug, Deserialize)]
struct RawHeadlessUsage {
    input_tokens: Option<u64>,
    output_tokens: Option<u64>,
    thinking_tokens: Option<u64>,
    cache_read_tokens: Option<u64>,
    total_tokens: Option<u64>,
}

#[derive(Debug, Deserialize)]
struct RawHeadlessEnvelope {
    conversation_id: Option<String>,
    status: Option<String>,
    response: Option<String>,
    error: Option<String>,
    duration_seconds: Option<f64>,
    num_turns: Option<u32>,
    usage: Option<RawHeadlessUsage>,
}

fn truncate_chars(s: &str, max_chars: usize) -> String {
    if s.chars().count() <= max_chars {
        return s.to_string();
    }
    if max_chars <= 3 {
        return s.chars().take(max_chars).collect();
    }
    let mut out: String = s.chars().take(max_chars - 3).collect();
    out.push_str("...");
    out
}

pub(crate) fn normalize_subagent_role(role: Option<&str>) -> Result<&'static str, String> {
    let raw = match role.map(str::trim).filter(|s| !s.is_empty()) {
        Some(v) => v,
        None => return Ok(DEFAULT_SUBAGENT_ROLE),
    };
    let lower = raw.to_ascii_lowercase();
    for allowed in ALLOWED_SUBAGENT_ROLES {
        if lower == allowed {
            return Ok(allowed);
        }
    }
    Err(format!(
        "Invalid subagent role `{raw}`; expected one of: {}",
        ALLOWED_SUBAGENT_ROLES.join(", ")
    ))
}

pub(crate) fn normalize_subagent_effort(
    effort: Option<&str>,
) -> Result<Option<&'static str>, String> {
    let raw = match effort.map(str::trim).filter(|s| !s.is_empty()) {
        Some(v) => v,
        None => return Ok(None),
    };
    let lower = raw.to_ascii_lowercase();
    for allowed in ALLOWED_SUBAGENT_EFFORTS {
        if lower == allowed {
            return Ok(Some(allowed));
        }
    }
    Err(format!(
        "Invalid subagent effort `{raw}`; expected one of: {}",
        ALLOWED_SUBAGENT_EFFORTS.join(", ")
    ))
}

pub(crate) fn normalize_subagent_model(model: Option<&str>) -> Result<Option<String>, String> {
    let trimmed = match model.map(str::trim).filter(|s| !s.is_empty()) {
        Some(v) => v,
        None => return Ok(None),
    };
    if trimmed.starts_with('-') {
        return Err("Invalid model slug: must not start with `-`".to_string());
    }
    if trimmed.chars().count() > MAX_MODEL_SLUG_CHARS {
        return Err(format!(
            "Invalid model slug: exceeds maximum length of {MAX_MODEL_SLUG_CHARS} characters"
        ));
    }
    let mut chars = trimmed.chars();
    let Some(first) = chars.next() else {
        return Ok(None);
    };
    if !first.is_ascii_alphanumeric()
        || !trimmed
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | ':' | '-'))
    {
        return Err(
            "Invalid model slug: only `[A-Za-z0-9._:-]` characters are permitted".to_string(),
        );
    }
    Ok(Some(trimmed.to_string()))
}

pub(crate) fn validate_task_and_context<'a>(
    task: &'a str,
    context_excerpt: Option<&'a str>,
) -> Result<(&'a str, Option<&'a str>), String> {
    if task.contains('\0') {
        return Err("Subagent task must not contain NUL bytes".to_string());
    }
    let trimmed_task = task.trim();
    if trimmed_task.is_empty() {
        return Err("Subagent task must not be empty".to_string());
    }
    if trimmed_task.chars().count() > MAX_TASK_CHARS {
        return Err(format!(
            "Subagent task exceeds maximum length of {MAX_TASK_CHARS} characters"
        ));
    }
    let clean_context = match context_excerpt {
        Some(raw) => {
            if raw.contains('\0') {
                return Err("Subagent context_excerpt must not contain NUL bytes".to_string());
            }
            let trimmed = raw.trim();
            if trimmed.is_empty() {
                None
            } else if trimmed.chars().count() > MAX_CONTEXT_EXCERPT_CHARS {
                return Err(format!(
                    "Subagent context_excerpt exceeds maximum length of {MAX_CONTEXT_EXCERPT_CHARS} characters"
                ));
            } else {
                Some(trimmed)
            }
        }
        None => None,
    };
    Ok((trimmed_task, clean_context))
}

pub(crate) fn clamp_timeout_secs(timeout_secs: Option<u64>) -> u64 {
    timeout_secs
        .unwrap_or(DEFAULT_TIMEOUT_SECS)
        .clamp(MIN_TIMEOUT_SECS, MAX_TIMEOUT_SECS)
}

const MAX_RUN_ID_CHARS: usize = 256;

#[derive(Debug, Clone, PartialEq, Eq)]
enum PathSegKey {
    Prefix(String),
    Root,
    Normal(String),
}

fn reject_unc_verbatim_or_device_prefix(raw: &str, path: &Path) -> Result<(), String> {
    if raw.starts_with(r"\\") || raw.starts_with("//") {
        return Err(format!(
            "Invalid workspace_path `{raw}`: UNC, verbatim, and device path prefixes are not allowed"
        ));
    }
    for component in path.components() {
        if let Component::Prefix(prefix) = component {
            if matches!(
                prefix.kind(),
                Prefix::UNC(..)
                    | Prefix::VerbatimUNC(..)
                    | Prefix::Verbatim(..)
                    | Prefix::VerbatimDisk(..)
                    | Prefix::DeviceNS(..)
            ) {
                return Err(format!(
                    "Invalid workspace_path `{raw}`: UNC, verbatim, and device path prefixes are not allowed"
                ));
            }
        }
    }
    Ok(())
}

fn path_segment_keys(path: &Path) -> Option<Vec<PathSegKey>> {
    let mut keys = Vec::new();
    for component in path.components() {
        match component {
            Component::Prefix(prefix) => {
                let raw = prefix.as_os_str().to_string_lossy().replace('\\', "/");
                let normalized = if cfg!(windows) {
                    raw.to_lowercase()
                } else {
                    raw
                };
                keys.push(PathSegKey::Prefix(normalized));
            }
            Component::RootDir => keys.push(PathSegKey::Root),
            Component::CurDir => continue,
            Component::ParentDir => return None,
            Component::Normal(seg) => {
                let raw = seg.to_string_lossy();
                let normalized = if cfg!(windows) {
                    raw.to_lowercase()
                } else {
                    raw.into_owned()
                };
                keys.push(PathSegKey::Normal(normalized));
            }
        }
    }
    if !keys
        .iter()
        .any(|k| matches!(k, PathSegKey::Normal(seg) if !seg.is_empty()))
    {
        return None;
    }
    Some(keys)
}

fn is_component_prefix_match(root: &Path, candidate: &Path) -> bool {
    let Some(root_keys) = path_segment_keys(root) else {
        return false;
    };
    let Some(cand_keys) = path_segment_keys(candidate) else {
        return false;
    };
    cand_keys.len() >= root_keys.len() && cand_keys[..root_keys.len()] == root_keys[..]
}

fn is_under_verified_active_project_root(
    stripped_candidate: &Path,
    canon_candidate: &Path,
    active_project_root: Option<&Path>,
) -> bool {
    let Some(raw_root) = active_project_root else {
        return false;
    };
    let clean_root = strip_verbatim_prefix(raw_root);
    let Some(root_str) = clean_root.to_str() else {
        return false;
    };
    let root_trimmed = root_str.trim();
    if reject_unc_verbatim_or_device_prefix(root_trimmed, Path::new(root_trimmed)).is_err() {
        return false;
    }
    let Ok(stripped_root) = validate_basic_absolute_dir_syntax(root_trimmed) else {
        return false;
    };
    if assert_no_symlink_or_reparse_in_scope(&stripped_root, None).is_err() {
        return false;
    }
    let Ok(root_meta) = std::fs::symlink_metadata(&stripped_root) else {
        return false;
    };
    if metadata_is_symlink_or_reparse_point(&root_meta) || !root_meta.is_dir() {
        return false;
    }
    let Ok(root_canon_raw) = std::fs::canonicalize(&stripped_root) else {
        return false;
    };
    let root_canon = strip_verbatim_prefix(&root_canon_raw);
    let Some(root_canon_str) = root_canon.to_str() else {
        return false;
    };
    if reject_unc_verbatim_or_device_prefix(root_canon_str, &root_canon).is_err() {
        return false;
    }
    if validate_basic_absolute_dir_syntax(root_canon_str).is_err() {
        return false;
    }
    if !is_component_prefix_match(&root_canon, canon_candidate) {
        return false;
    }
    assert_no_symlink_or_reparse_in_scope(stripped_candidate, Some(&root_canon)).is_ok()
}

/// Fail-closed 6-step workspace resolver (Option A: Unified Trusted Root + Active Project Root):
/// (a) `None` or blank falls back to the dedicated app-owned CLI workspace directory.
/// (b) Rejects UNC, verbatim (`\\?\`), and device (`\\.\`) prefixes before syntax checks.
/// (c) Enforces `validate_basic_absolute_dir_syntax` (absolute, no `..`, no root, no sensitive dirs).
/// (d) Enforces `assert_no_symlink_or_reparse_in_scope` + `symlink_metadata` directory check.
/// (e) Canonicalizes, strips verbatim prefix, and re-validates syntax against canonical form.
/// (f) Allows only paths within `TrustedWorkspacesStore` or a verified `active_gate_project_root`.
pub(crate) fn resolve_subagent_cwd(
    workspace_path: Option<&str>,
    trusted_workspaces: Option<&TrustedWorkspacesStore>,
    active_project_root: Option<&Path>,
) -> Result<PathBuf, String> {
    let Some(raw) = workspace_path else {
        return ensure_cli_workspace_dir();
    };
    if raw.chars().any(|c| c == '\0' || c.is_control()) {
        return Err("Invalid workspace_path: control characters are not allowed".to_string());
    }
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return ensure_cli_workspace_dir();
    }

    reject_unc_verbatim_or_device_prefix(trimmed, Path::new(trimmed))?;
    let stripped = validate_basic_absolute_dir_syntax(trimmed)?;

    assert_no_symlink_or_reparse_in_scope(&stripped, None)?;
    let meta = std::fs::symlink_metadata(&stripped).map_err(|e| {
        format!(
            "Invalid workspace_path `{}`: failed to inspect directory ({e})",
            stripped.display()
        )
    })?;
    if metadata_is_symlink_or_reparse_point(&meta) {
        return Err(format!(
            "Invalid workspace_path `{}`: symlink or reparse point is not allowed",
            stripped.display()
        ));
    }
    if !meta.is_dir() {
        return Err(format!(
            "Invalid workspace_path `{}`: path must be an existing directory",
            stripped.display()
        ));
    }

    let canon_raw = std::fs::canonicalize(&stripped).map_err(|e| {
        format!(
            "Invalid workspace_path `{}`: failed to canonicalize directory ({e})",
            stripped.display()
        )
    })?;
    let canon = strip_verbatim_prefix(&canon_raw);
    let canon_lossy = canon.to_string_lossy();
    reject_unc_verbatim_or_device_prefix(&canon_lossy, &canon)?;
    validate_basic_absolute_dir_syntax(&canon_lossy)?;

    if trusted_workspaces
        .is_some_and(|store| matches!(store.is_path_trusted_or_child(&canon), Ok(true)))
    {
        return Ok(canon);
    }
    if is_under_verified_active_project_root(&stripped, &canon, active_project_root) {
        return Ok(canon);
    }

    Err(format!(
        "WORKSPACE_UNTRUSTED: workspace `{}` is outside trusted workspaces and the active project root",
        canon.display()
    ))
}

fn role_instruction(role: &str) -> &'static str {
    match role {
        "reviewer" => {
            "Role: reviewer. Perform rigorous continuity, logic, characterization, pacing, and anti-AI-prose critique."
        }
        "researcher" => {
            "Role: researcher. Gather verifiable background details, consistency facts, or structured references relevant to the workspace."
        }
        "architect" => {
            "Role: architect. Evaluate story structure, chapter beat arcs, foreshadowing payoff, and structural tradeoffs."
        }
        "brainstorm" => {
            "Role: brainstorm. Propose distinct, grounded creative options, twists, or scene alternatives respecting established canon."
        }
        _ => "Role: subagent. Execute the bounded analysis task accurately.",
    }
}

pub(crate) fn build_delegated_subagent_prompt(
    role: &str,
    task: &str,
    context_excerpt: Option<&str>,
) -> String {
    let role_line = role_instruction(role);
    let mut prompt = format!(
        "[Controlled Antigravity Subagent Delegation]\n\
         You are invoked as an official unmodified Antigravity (`agy`) subagent by Niko Buddy's Main Control Agent.\n\
         {role_line}\n\
         Boundaries (Draft-first & Non-Destructive):\n\
         - Stay strictly scoped to the delegated sub-task below.\n\
         - Treat formal chapters, canon stores, and memory files as read-only; never silently overwrite formal project files or mark drafts accepted.\n\
         - Return concise, structured, evidence-backed findings or recommendations.\n\n\
         ## Delegated Task\n{}",
        task.trim()
    );
    if let Some(excerpt) = context_excerpt.map(str::trim).filter(|s| !s.is_empty()) {
        prompt.push_str("\n\n## Context Excerpt\n");
        prompt.push_str(excerpt);
    }
    prompt
}

pub(crate) fn build_subagent_args(
    delegated_prompt: &str,
    timeout_secs: u64,
    sandbox: bool,
    model: Option<&str>,
    effort: Option<&str>,
) -> Vec<String> {
    let mut args = vec![
        "-p".to_string(),
        delegated_prompt.to_string(),
        "--output-format".to_string(),
        "json".to_string(),
        "--print-timeout".to_string(),
        format!("{timeout_secs}s"),
    ];
    if sandbox {
        args.push("--sandbox".to_string());
    }
    if let Some(m) = model {
        args.push("--model".to_string());
        args.push(m.to_string());
    }
    if let Some(e) = effort {
        args.push("--effort".to_string());
        args.push(e.to_string());
    }
    args
}

async fn read_bounded_stream<R: AsyncRead + Unpin>(
    mut reader: R,
    max_bytes: usize,
) -> std::io::Result<(Vec<u8>, bool)> {
    let mut kept = Vec::new();
    let mut truncated = false;
    let mut chunk = [0u8; 8192];
    loop {
        let n = reader.read(&mut chunk).await?;
        if n == 0 {
            break;
        }
        if kept.len() < max_bytes {
            let remaining = max_bytes - kept.len();
            let take = remaining.min(n);
            kept.extend_from_slice(&chunk[..take]);
            if take < n {
                truncated = true;
            }
        } else {
            truncated = true;
        }
    }
    Ok((kept, truncated))
}

fn try_parse_envelope(stdout_str: &str) -> Option<RawHeadlessEnvelope> {
    let trimmed = stdout_str.trim();
    if trimmed.is_empty() {
        return None;
    }
    if let Ok(parsed) = serde_json::from_str::<RawHeadlessEnvelope>(trimmed) {
        return Some(parsed);
    }
    trimmed
        .lines()
        .rev()
        .map(str::trim)
        .filter(|line| line.starts_with('{'))
        .find_map(|line| serde_json::from_str::<RawHeadlessEnvelope>(line).ok())
}

/// 聚合 `parse_headless_json_envelope` 所需的受控 `agy -p` 输出与运行上下文。
#[derive(Debug)]
pub(crate) struct HeadlessEnvelopeInput<'a> {
    pub role: &'a str,
    pub sandbox: bool,
    pub workspace_path: String,
    pub binary_path: String,
    pub exit_success: bool,
    pub exit_code: Option<i32>,
    pub stdout_bytes: &'a [u8],
    pub stdout_truncated: bool,
    pub stderr_bytes: &'a [u8],
    pub stderr_truncated: bool,
}

pub(crate) fn parse_headless_json_envelope(
    input: HeadlessEnvelopeInput<'_>,
) -> AntigravitySubagentResult {
    let raw_stdout = String::from_utf8_lossy(input.stdout_bytes);
    let raw_stderr = String::from_utf8_lossy(input.stderr_bytes);

    let mut redacted_stderr = redact_sensitive_text(raw_stderr.trim());
    if input.stderr_truncated && !redacted_stderr.is_empty() {
        redacted_stderr.push_str("\n[stderr truncated]");
    }
    let stderr_summary = if redacted_stderr.is_empty() {
        None
    } else {
        Some(truncate_chars(&redacted_stderr, MAX_STDERR_SUMMARY_CHARS))
    };

    if input.stdout_truncated {
        return AntigravitySubagentResult {
            ok: false,
            role: input.role.to_string(),
            sandbox: input.sandbox,
            workspace_path: input.workspace_path,
            binary_path: input.binary_path,
            status: "ERROR".to_string(),
            conversation_id: None,
            response: String::new(),
            error: Some(format!(
                "Subagent stdout exceeded {MAX_STDOUT_BYTES} byte cap and JSON envelope was truncated"
            )),
            stderr_summary,
            duration_seconds: None,
            num_turns: None,
            usage: None,
            exit_code: input.exit_code,
        };
    }

    if let Some(envelope) = try_parse_envelope(&raw_stdout) {
        let status = envelope
            .status
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(if input.exit_success {
                "SUCCESS"
            } else {
                "ERROR"
            })
            .to_string();
        let response = redact_sensitive_text(envelope.response.as_deref().unwrap_or(""));
        let envelope_error = envelope
            .error
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(redact_sensitive_text);
        let ok = input.exit_success
            && status.eq_ignore_ascii_case("SUCCESS")
            && envelope_error.is_none();
        let error = if ok {
            None
        } else {
            envelope_error
                .or_else(|| stderr_summary.clone())
                .or_else(|| {
                    Some(format!(
                        "`agy -p` exited with status `{status}` (exit_code={:?})",
                        input.exit_code
                    ))
                })
        };
        let conversation_id = envelope
            .conversation_id
            .map(|id| id.trim().to_string())
            .filter(|id| !id.is_empty());
        let usage = envelope.usage.map(|u| AntigravitySubagentUsage {
            input_tokens: u.input_tokens,
            output_tokens: u.output_tokens,
            thinking_tokens: u.thinking_tokens,
            cache_read_tokens: u.cache_read_tokens,
            total_tokens: u.total_tokens,
        });
        return AntigravitySubagentResult {
            ok,
            role: input.role.to_string(),
            sandbox: input.sandbox,
            workspace_path: input.workspace_path,
            binary_path: input.binary_path,
            status,
            conversation_id,
            response,
            error,
            stderr_summary,
            duration_seconds: envelope.duration_seconds,
            num_turns: envelope.num_turns,
            usage,
            exit_code: input.exit_code,
        };
    }

    // Fallback when stdout was not a valid JSON envelope.
    let clean_stdout = redact_sensitive_text(raw_stdout.trim());
    let fallback_detail = if !clean_stdout.is_empty() {
        truncate_chars(&clean_stdout, MAX_FALLBACK_TEXT_CHARS)
    } else if let Some(ref err) = stderr_summary {
        err.clone()
    } else {
        format!(
            "`agy -p` produced non-JSON/empty output (exit_code={:?})",
            input.exit_code
        )
    };
    AntigravitySubagentResult {
        ok: false,
        role: input.role.to_string(),
        sandbox: input.sandbox,
        workspace_path: input.workspace_path,
        binary_path: input.binary_path,
        status: "ERROR".to_string(),
        conversation_id: None,
        response: String::new(),
        error: Some(if input.exit_success {
            format!(
                "Expected JSON envelope from `agy -p --output-format json`, got: {fallback_detail}"
            )
        } else {
            fallback_detail
        }),
        stderr_summary,
        duration_seconds: None,
        num_turns: None,
        usage: None,
        exit_code: input.exit_code,
    }
}

struct ActiveSubagentRun {
    cancel_tx: watch::Sender<bool>,
    process_tree: Arc<Mutex<Option<process_tree::ProcessTree>>>,
}

#[derive(Default)]
struct SubagentRegistryInner {
    runs: HashMap<String, ActiveSubagentRun>,
    pre_cancelled: HashMap<String, Instant>,
}

/// 运行中 Antigravity 子智能体注册表（按 `run_id` 追踪取消信号、预取消墓碑与进程树句柄）。
#[derive(Default)]
pub struct AntigravitySubagentState {
    inner: Mutex<SubagentRegistryInner>,
}

impl std::fmt::Debug for AntigravitySubagentState {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        let (active_count, pre_cancelled_count) = self
            .inner
            .lock()
            .map(|g| (g.runs.len(), g.pre_cancelled.len()))
            .unwrap_or((0, 0));
        f.debug_struct("AntigravitySubagentState")
            .field("active_runs", &active_count)
            .field("pre_cancelled_runs", &pre_cancelled_count)
            .finish()
    }
}

struct SubagentRunRegistration<'a> {
    state: &'a AntigravitySubagentState,
    run_id: String,
    cancel_rx: watch::Receiver<bool>,
    process_tree: Arc<Mutex<Option<process_tree::ProcessTree>>>,
}

impl SubagentRunRegistration<'_> {
    fn is_cancelled(&self) -> bool {
        *self.cancel_rx.borrow()
    }
}

impl Drop for SubagentRunRegistration<'_> {
    fn drop(&mut self) {
        {
            let mut guard = self.state.inner.lock().unwrap_or_else(|e| e.into_inner());
            guard.runs.remove(&self.run_id);
        }
        clear_shared_process_tree(&self.process_tree);
    }
}

fn prune_pre_cancelled(pre_cancelled: &mut HashMap<String, Instant>, now: Instant) {
    pre_cancelled
        .retain(|_, recorded_at| now.saturating_duration_since(*recorded_at) < PRE_CANCEL_TTL);
    while pre_cancelled.len() >= MAX_PRE_CANCEL_ENTRIES {
        let oldest_key = pre_cancelled
            .iter()
            .min_by_key(|(_, recorded_at)| *recorded_at)
            .map(|(k, _)| k.clone());
        let Some(key) = oldest_key else {
            break;
        };
        pre_cancelled.remove(&key);
    }
}

impl AntigravitySubagentState {
    fn register(&self, run_id: &str) -> Result<SubagentRunRegistration<'_>, String> {
        let now = Instant::now();
        let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        prune_pre_cancelled(&mut guard.pre_cancelled, now);
        if guard.pre_cancelled.remove(run_id).is_some() {
            return Err(format!(
                "Controlled `agy` subagent run `{run_id}` was cancelled before start"
            ));
        }
        if guard.runs.contains_key(run_id) {
            return Err(format!(
                "Antigravity subagent run `{run_id}` is already active"
            ));
        }
        let (cancel_tx, cancel_rx) = watch::channel(false);
        let process_tree = Arc::new(Mutex::new(None));
        guard.runs.insert(
            run_id.to_string(),
            ActiveSubagentRun {
                cancel_tx,
                process_tree: Arc::clone(&process_tree),
            },
        );
        Ok(SubagentRunRegistration {
            state: self,
            run_id: run_id.to_string(),
            cancel_rx,
            process_tree,
        })
    }

    /// 触发指定 `run_id` 的取消信号并立即销毁关联进程树；
    /// 若尚未注册则记录有界预取消墓碑以消除 cancel-before-register 竞态（仍返回 false）。
    pub(crate) fn cancel(&self, run_id: &str) -> bool {
        let trimmed = run_id.trim();
        if trimmed.is_empty()
            || trimmed.chars().count() > MAX_RUN_ID_CHARS
            || trimmed.chars().any(|c| c == '\0' || c.is_control())
        {
            return false;
        }
        let now = Instant::now();
        let (was_cancelled, tree_arc) = {
            let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(entry) = guard.runs.get(trimmed) {
                let prev = entry.cancel_tx.send_replace(true);
                let tree = Arc::clone(&entry.process_tree);
                guard.pre_cancelled.remove(trimmed);
                (prev, tree)
            } else {
                guard.pre_cancelled.remove(trimmed);
                prune_pre_cancelled(&mut guard.pre_cancelled, now);
                guard.pre_cancelled.insert(trimmed.to_string(), now);
                return false;
            }
        };
        clear_shared_process_tree(&tree_arc);
        !was_cancelled
    }

    /// 应用退出时的同步急停：向全部活动运行广播取消信号并释放共享进程树（poison-safe，不持锁调 terminate）。
    pub fn stop_sync(&self) {
        let trees: Vec<Arc<Mutex<Option<process_tree::ProcessTree>>>> = {
            let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            guard
                .runs
                .drain()
                .map(|(_, entry)| {
                    entry.cancel_tx.send_replace(true);
                    entry.process_tree
                })
                .collect()
        };
        for tree_arc in trees {
            clear_shared_process_tree(&tree_arc);
        }
    }
}

fn clear_shared_process_tree(tree_arc: &Mutex<Option<process_tree::ProcessTree>>) {
    let taken = tree_arc.lock().unwrap_or_else(|e| e.into_inner()).take();
    if let Some(mut tree) = taken {
        tree.terminate();
    }
}

fn normalize_run_id(run_id: Option<&str>) -> Result<Option<&str>, String> {
    let Some(raw) = run_id else {
        return Ok(None);
    };
    if raw.chars().any(|c| c == '\0' || c.is_control()) {
        return Err("Invalid run_id: control characters are not allowed".to_string());
    }
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Ok(None);
    }
    if trimmed.chars().count() > MAX_RUN_ID_CHARS {
        return Err(format!(
            "Invalid run_id: exceeds maximum length of {MAX_RUN_ID_CHARS} characters"
        ));
    }
    Ok(Some(trimmed))
}

fn cancelled_error(run_id: Option<&str>) -> String {
    match run_id {
        Some(id) => format!("Controlled `agy` subagent run `{id}` was cancelled"),
        None => "Controlled `agy` subagent run was cancelled".to_string(),
    }
}

async fn wait_for_cancel(cancel_rx: Option<&mut watch::Receiver<bool>>) {
    let Some(rx) = cancel_rx else {
        std::future::pending::<()>().await;
        return;
    };
    if *rx.borrow_and_update() {
        return;
    }
    while rx.changed().await.is_ok() {
        if *rx.borrow_and_update() {
            return;
        }
    }
    std::future::pending::<()>().await;
}

async fn run_cancellable<F, T>(
    fut: F,
    registration: Option<&mut SubagentRunRegistration<'_>>,
) -> Result<T, String>
where
    F: std::future::Future<Output = T>,
{
    let Some(reg) = registration else {
        return Ok(fut.await);
    };
    if reg.is_cancelled() {
        return Err(cancelled_error(Some(&reg.run_id)));
    }
    let run_id = reg.run_id.clone();
    tokio::select! {
        biased;
        _ = wait_for_cancel(Some(&mut reg.cancel_rx)) => Err(cancelled_error(Some(&run_id))),
        out = fut => Ok(out),
    }
}

struct MonitoredChildOutput {
    exit_success: bool,
    exit_code: Option<i32>,
    stdout_bytes: Vec<u8>,
    stdout_truncated: bool,
    stderr_bytes: Vec<u8>,
    stderr_truncated: bool,
}

enum WaitOutcome {
    Cancelled,
    TimedOut,
    Completed(
        std::io::Result<(Vec<u8>, bool)>,
        std::io::Result<(Vec<u8>, bool)>,
        std::io::Result<std::process::ExitStatus>,
    ),
}

async fn execute_monitored_child(
    mut cmd: Command,
    effective_timeout_secs: u64,
    hard_timeout: Duration,
    registration: Option<&mut SubagentRunRegistration<'_>>,
) -> Result<MonitoredChildOutput, String> {
    if let Some(reg) = registration.as_deref() {
        if reg.is_cancelled() {
            return Err(cancelled_error(Some(&reg.run_id)));
        }
    }

    cmd.stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    process_tree::configure_isolated_process_group(cmd.as_std_mut());

    let mut child = cmd
        .spawn()
        .map_err(|e| format!("Failed to spawn unmodified official `agy` subagent: {e}"))?;

    let shared_tree = registration
        .as_deref()
        .map(|reg| Arc::clone(&reg.process_tree))
        .unwrap_or_else(|| Arc::new(Mutex::new(None)));

    if let Some(tree) = child.id().and_then(process_tree::attach_pid) {
        *shared_tree.lock().unwrap_or_else(|e| e.into_inner()) = Some(tree);
    }

    if let Some(reg) = registration.as_deref() {
        if reg.is_cancelled() {
            clear_shared_process_tree(&shared_tree);
            let _ = child.kill().await;
            return Err(cancelled_error(Some(&reg.run_id)));
        }
    }

    let stdout = child
        .stdout
        .take()
        .ok_or_else(|| "Missing stdout handle on `agy` subagent".to_string())?;
    let stderr = child
        .stderr
        .take()
        .ok_or_else(|| "Missing stderr handle on `agy` subagent".to_string())?;

    let run_id_label = registration.as_deref().map(|reg| reg.run_id.clone());
    let cancel_rx = registration.map(|reg| &mut reg.cancel_rx);

    let wait_outcome = tokio::select! {
        biased;
        _ = wait_for_cancel(cancel_rx) => WaitOutcome::Cancelled,
        outcome = tokio::time::timeout(hard_timeout, async {
            tokio::join!(
                read_bounded_stream(stdout, MAX_STDOUT_BYTES),
                read_bounded_stream(stderr, MAX_STDERR_BYTES),
                child.wait()
            )
        }) => match outcome {
            Ok((stdout_res, stderr_res, wait_res)) => {
                WaitOutcome::Completed(stdout_res, stderr_res, wait_res)
            }
            Err(_) => WaitOutcome::TimedOut,
        },
    };

    clear_shared_process_tree(&shared_tree);

    let (stdout_res, stderr_res, wait_res) = match wait_outcome {
        WaitOutcome::Cancelled => {
            let _ = child.kill().await;
            return Err(cancelled_error(run_id_label.as_deref()));
        }
        WaitOutcome::TimedOut => {
            let _ = child.kill().await;
            return Err(format!(
                "Controlled `agy` subagent timed out after {effective_timeout_secs}s (hard guard {}s)",
                hard_timeout.as_secs()
            ));
        }
        WaitOutcome::Completed(stdout_res, stderr_res, wait_res) => {
            (stdout_res, stderr_res, wait_res)
        }
    };

    let status = wait_res.map_err(|e| format!("Failed while waiting on `agy` subagent: {e}"))?;
    let (stdout_bytes, stdout_truncated) =
        stdout_res.map_err(|e| format!("Failed reading `agy` subagent stdout: {e}"))?;
    let (stderr_bytes, stderr_truncated) =
        stderr_res.map_err(|e| format!("Failed reading `agy` subagent stderr: {e}"))?;

    Ok(MonitoredChildOutput {
        exit_success: status.success(),
        exit_code: status.code(),
        stdout_bytes,
        stdout_truncated,
        stderr_bytes,
        stderr_truncated,
    })
}

/// 聚合 `do_antigravity_subagent_run` 的结构化运行参数与安全上下文。
#[derive(Debug)]
pub struct AntigravitySubagentRunInput<'a> {
    pub task: String,
    pub role: Option<String>,
    pub workspace_path: Option<String>,
    pub context_excerpt: Option<String>,
    pub model: Option<String>,
    pub effort: Option<String>,
    pub sandbox: Option<bool>,
    pub timeout_secs: Option<u64>,
    pub run_id: Option<String>,
    pub state: &'a AntigravitySubagentState,
    pub trusted_workspaces: Option<&'a TrustedWorkspacesStore>,
    pub active_project_root: Option<&'a Path>,
}

pub async fn do_antigravity_subagent_run(
    input: AntigravitySubagentRunInput<'_>,
) -> Result<AntigravitySubagentResult, String> {
    let canonical_role = normalize_subagent_role(input.role.as_deref())?;
    let (clean_task, clean_context) =
        validate_task_and_context(&input.task, input.context_excerpt.as_deref())?;
    let clean_model = normalize_subagent_model(input.model.as_deref())?;
    let clean_effort = normalize_subagent_effort(input.effort.as_deref())?;
    let clean_run_id = normalize_run_id(input.run_id.as_deref())?;
    let use_sandbox = input.sandbox.unwrap_or(true);
    let effective_timeout_secs = clamp_timeout_secs(input.timeout_secs);
    let mut registration = clean_run_id
        .map(|id| input.state.register(id))
        .transpose()?;

    let effective_cwd = resolve_subagent_cwd(
        input.workspace_path.as_deref(),
        input.trusted_workspaces,
        input.active_project_root,
    )?;
    if let Some(reg) = registration.as_ref().filter(|r| r.is_cancelled()) {
        return Err(cancelled_error(Some(&reg.run_id)));
    }

    let bin = run_cancellable(find_agy_command(), registration.as_mut()).await??;
    let binary_path = bin.to_string_lossy().to_string();
    let workspace_str = effective_cwd.to_string_lossy().to_string();

    let delegated_prompt =
        build_delegated_subagent_prompt(canonical_role, clean_task, clean_context);
    let args = build_subagent_args(
        &delegated_prompt,
        effective_timeout_secs,
        use_sandbox,
        clean_model.as_deref(),
        clean_effort,
    );

    let mut cmd = Command::new(&bin);
    suppress_windows_console(&mut cmd);
    let env_info = apply_local_cli_environment(&mut cmd);
    // MUST run AFTER `apply_local_cli_environment`, which otherwise overwrites or clears NO_PROXY.
    let merged_no_proxy = merge_loopback_no_proxy(env_info.no_proxy.as_deref());
    cmd.env("NO_PROXY", &merged_no_proxy);
    cmd.env("no_proxy", &merged_no_proxy);
    if let Some(path_env) = run_cancellable(child_path_env(), registration.as_mut()).await? {
        cmd.env("PATH", path_env);
    }
    cmd.current_dir(&effective_cwd).args(&args);

    let hard_timeout = Duration::from_secs(effective_timeout_secs + HARD_KILL_GRACE_SECS);
    let output = execute_monitored_child(
        cmd,
        effective_timeout_secs,
        hard_timeout,
        registration.as_mut(),
    )
    .await?;
    drop(registration);

    Ok(parse_headless_json_envelope(HeadlessEnvelopeInput {
        role: canonical_role,
        sandbox: use_sandbox,
        workspace_path: workspace_str,
        binary_path,
        exit_success: output.exit_success,
        exit_code: output.exit_code,
        stdout_bytes: &output.stdout_bytes,
        stdout_truncated: output.stdout_truncated,
        stderr_bytes: &output.stderr_bytes,
        stderr_truncated: output.stderr_truncated,
    }))
}

#[allow(clippy::too_many_arguments)]
#[tauri::command]
pub async fn antigravity_subagent_run(
    state: State<'_, AntigravitySubagentState>,
    trusted_workspaces: State<'_, Arc<TrustedWorkspacesStore>>,
    task: String,
    role: Option<String>,
    workspace_path: Option<String>,
    context_excerpt: Option<String>,
    model: Option<String>,
    effort: Option<String>,
    sandbox: Option<bool>,
    timeout_secs: Option<u64>,
    run_id: Option<String>,
) -> Result<AntigravitySubagentResult, String> {
    crate::panic_guard::run_guarded_async("antigravity_subagent_run", async move {
        crate::app_lock::require_unlocked_async().await?;
        if let Some(trimmed) = workspace_path
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            let candidate = Path::new(trimmed);
            let tw = trusted_workspaces.inner();
            if !tw.is_path_trusted_or_child(candidate).unwrap_or(false) {
                crate::fs_scope::assert_path(candidate, crate::fs_scope::Access::Read)?;
            }
        }
        let active_root = active_gate_project_root();
        do_antigravity_subagent_run(AntigravitySubagentRunInput {
            task,
            role,
            workspace_path,
            context_excerpt,
            model,
            effort,
            sandbox,
            timeout_secs,
            run_id,
            state: state.inner(),
            trusted_workspaces: Some(trusted_workspaces.inner().as_ref()),
            active_project_root: active_root.as_deref(),
        })
        .await
    })
    .await
}

pub async fn do_antigravity_subagent_cancel(
    state: &AntigravitySubagentState,
    run_id: &str,
) -> Result<bool, String> {
    Ok(state.cancel(run_id))
}

#[tauri::command]
pub async fn antigravity_subagent_cancel(
    state: State<'_, AntigravitySubagentState>,
    run_id: String,
) -> Result<bool, String> {
    crate::panic_guard::run_guarded_async("antigravity_subagent_cancel", async move {
        crate::app_lock::require_unlocked_async().await?;
        do_antigravity_subagent_cancel(&state, &run_id).await
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn role_and_effort_and_model_validation_blocks_flag_injection() {
        assert_eq!(normalize_subagent_role(None).unwrap(), "reviewer");
        assert_eq!(
            normalize_subagent_role(Some(" Architect ")).unwrap(),
            "architect"
        );
        assert!(normalize_subagent_role(Some("admin")).is_err());

        assert_eq!(normalize_subagent_effort(None).unwrap(), None);
        assert_eq!(
            normalize_subagent_effort(Some("HIGH")).unwrap(),
            Some("high")
        );
        assert!(normalize_subagent_effort(Some("extreme")).is_err());

        assert_eq!(
            normalize_subagent_model(Some(" gemini-3.8-flash-high "))
                .unwrap()
                .as_deref(),
            Some("gemini-3.8-flash-high")
        );
        assert!(normalize_subagent_model(Some("--dangerously-skip-permissions")).is_err());
        assert!(normalize_subagent_model(Some("-p")).is_err());
        assert!(normalize_subagent_model(Some("model with spaces")).is_err());
        assert!(normalize_subagent_model(Some("a".repeat(81).as_str())).is_err());
    }

    #[test]
    fn task_and_context_validation_enforces_bounds_and_nul() {
        assert!(validate_task_and_context("   ", None).is_err());
        assert!(validate_task_and_context("bad\0task", None).is_err());
        assert!(validate_task_and_context(&"x".repeat(MAX_TASK_CHARS + 1), None).is_err());
        assert!(validate_task_and_context("ok", Some("bad\0ctx")).is_err());
        assert!(
            validate_task_and_context("ok", Some(&"y".repeat(MAX_CONTEXT_EXCERPT_CHARS + 1)))
                .is_err()
        );

        let (task, ctx) = validate_task_and_context("  Audit Ch 12  ", Some("   ")).unwrap();
        assert_eq!(task, "Audit Ch 12");
        assert_eq!(ctx, None);
    }

    #[test]
    fn timeout_clamping_bounds_range() {
        assert_eq!(clamp_timeout_secs(None), 120);
        assert_eq!(clamp_timeout_secs(Some(1)), 15);
        assert_eq!(clamp_timeout_secs(Some(90)), 90);
        assert_eq!(clamp_timeout_secs(Some(999)), 300);
    }

    #[test]
    fn build_subagent_args_never_passes_dangerous_or_override_flags() {
        let prompt = build_delegated_subagent_prompt("reviewer", "Check continuity", Some("Ch 5"));
        assert!(prompt.contains("Draft-first"));
        assert!(prompt.contains("read-only"));
        assert!(prompt.contains("Role: reviewer"));
        assert!(prompt.contains("Check continuity"));
        assert!(prompt.contains("Ch 5"));

        let args = build_subagent_args(
            &prompt,
            120,
            true,
            Some("gemini-3.8-flash-medium"),
            Some("medium"),
        );
        assert_eq!(args[0], "-p");
        assert_eq!(args[1], prompt);
        assert!(args.windows(2).any(|w| w == ["--output-format", "json"]));
        assert!(args.windows(2).any(|w| w == ["--print-timeout", "120s"]));
        assert!(args.contains(&"--sandbox".to_string()));
        assert!(args
            .windows(2)
            .any(|w| w == ["--model", "gemini-3.8-flash-medium"]));
        assert!(args.windows(2).any(|w| w == ["--effort", "medium"]));

        for forbidden in [
            "--dangerously-skip-permissions",
            "--override_user_agent_name",
            "--yolo",
        ] {
            assert!(!args.iter().any(|a| a == forbidden));
        }

        let no_sandbox_args = build_subagent_args(&prompt, 60, false, None, None);
        assert!(!no_sandbox_args.contains(&"--sandbox".to_string()));
    }

    struct TempTestDir {
        path: PathBuf,
    }

    impl TempTestDir {
        fn new(prefix: &str) -> Self {
            let path = std::env::temp_dir().join(format!(
                "niko-subagent-{prefix}-{}-{}",
                std::process::id(),
                uuid::Uuid::new_v4().simple()
            ));
            std::fs::create_dir_all(&path).expect("create temp test dir");
            Self { path }
        }

        fn path(&self) -> &Path {
            &self.path
        }

        fn canon(&self) -> PathBuf {
            strip_verbatim_prefix(
                &std::fs::canonicalize(&self.path).expect("canonicalize temp dir"),
            )
        }
    }

    impl Drop for TempTestDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.path);
        }
    }

    #[cfg(windows)]
    fn create_dir_junction(link: &Path, target: &Path) -> bool {
        std::process::Command::new("cmd")
            .args([
                "/C",
                "mklink",
                "/J",
                &link.to_string_lossy(),
                &target.to_string_lossy(),
            ])
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .status()
            .is_ok_and(|s| s.success())
    }

    #[test]
    fn resolve_subagent_cwd_fails_closed_for_unsafe_paths() {
        let fallback = resolve_subagent_cwd(None, None, None).expect("fallback cli workspace");
        assert!(fallback.is_absolute());
        let blank_fallback =
            resolve_subagent_cwd(Some("   "), None, None).expect("blank fallback cli workspace");
        assert_eq!(blank_fallback, fallback);

        assert!(resolve_subagent_cwd(Some("relative/path"), None, None).is_err());
        assert!(resolve_subagent_cwd(Some("/nonexistent/niko-subagent-xyz"), None, None).is_err());
        assert!(resolve_subagent_cwd(Some("C:\\bad\0path"), None, None).is_err());
        assert!(resolve_subagent_cwd(Some("C:\\bad\npath"), None, None).is_err());
        assert!(resolve_subagent_cwd(Some("/"), None, None).is_err());

        // UNC / verbatim / device prefixes must always fail closed even if a store/root exists.
        let tmp = TempTestDir::new("unsafe");
        let store = TrustedWorkspacesStore::in_memory();
        store.add_root(&tmp.path().to_string_lossy()).unwrap();

        for bad_prefix in [
            r"\\server\share\proj",
            "//server/share/proj",
            r"\\?\C:\temp",
            r"\\?\UNC\server\share\proj",
            r"\\.\C:\temp",
            "//?/C:/temp",
            "//./C:/temp",
        ] {
            assert!(
                resolve_subagent_cwd(Some(bad_prefix), Some(&store), Some(tmp.path())).is_err(),
                "must reject prefix `{bad_prefix}`"
            );
        }

        #[cfg(windows)]
        {
            assert!(resolve_subagent_cwd(Some(r"C:\"), Some(&store), Some(tmp.path())).is_err());
            assert!(resolve_subagent_cwd(Some("C:/"), Some(&store), Some(tmp.path())).is_err());
            assert!(
                resolve_subagent_cwd(Some(r"C:\Windows"), Some(&store), Some(tmp.path())).is_err()
            );
            assert!(resolve_subagent_cwd(
                Some(r"C:\Windows\System32"),
                Some(&store),
                Some(tmp.path())
            )
            .is_err());
            let verbatim_valid = format!(r"\\?\{}", tmp.canon().display());
            assert!(
                resolve_subagent_cwd(Some(&verbatim_valid), Some(&store), Some(tmp.path()))
                    .is_err()
            );
        }

        #[cfg(not(windows))]
        {
            assert!(resolve_subagent_cwd(Some("/etc"), Some(&store), Some(tmp.path())).is_err());
            assert!(resolve_subagent_cwd(Some("/usr"), Some(&store), Some(tmp.path())).is_err());
        }

        // Sensitive credential directories must be rejected even under a trusted/active root.
        for cred_rel in [".ssh", ".gnupg", ".aws", ".kube", ".gemini"] {
            let cred_dir = tmp.path().join(cred_rel);
            std::fs::create_dir_all(&cred_dir).unwrap();
            assert!(
                resolve_subagent_cwd(
                    Some(&cred_dir.to_string_lossy()),
                    Some(&store),
                    Some(tmp.path())
                )
                .is_err(),
                "must reject credential dir `{cred_rel}`"
            );
        }
        let gh_dir = tmp.path().join(".config").join("gh");
        std::fs::create_dir_all(&gh_dir).unwrap();
        assert!(resolve_subagent_cwd(
            Some(&gh_dir.to_string_lossy()),
            Some(&store),
            Some(tmp.path())
        )
        .is_err());

        // Regular files and traversal segments must be rejected.
        let regular_file = tmp.path().join("note.md");
        std::fs::write(&regular_file, "hello").unwrap();
        assert!(resolve_subagent_cwd(
            Some(&regular_file.to_string_lossy()),
            Some(&store),
            Some(tmp.path())
        )
        .is_err());

        let traversal = format!("{}\\..\\other", tmp.path().to_string_lossy());
        assert!(resolve_subagent_cwd(Some(&traversal), Some(&store), Some(tmp.path())).is_err());

        // Existing safe directory outside trusted_workspaces and active_project_root must fail closed.
        let untrusted = TempTestDir::new("untrusted");
        let untrusted_err = resolve_subagent_cwd(
            Some(&untrusted.path().to_string_lossy()),
            Some(&store),
            None,
        )
        .expect_err("untrusted dir must fail closed");
        assert!(
            untrusted_err.starts_with("WORKSPACE_UNTRUSTED:"),
            "unexpected error: {untrusted_err}"
        );
        let no_ctx_err =
            resolve_subagent_cwd(Some(&untrusted.path().to_string_lossy()), None, None)
                .expect_err("dir without store or active root must fail closed");
        assert!(
            no_ctx_err.starts_with("WORKSPACE_UNTRUSTED:"),
            "unexpected error: {no_ctx_err}"
        );
    }

    #[test]
    fn resolve_subagent_cwd_allows_trusted_workspace_and_active_project_root() {
        let root_a = TempTestDir::new("trusted-a");
        let child_a = root_a.path().join("chapters");
        std::fs::create_dir_all(&child_a).unwrap();

        let root_b = TempTestDir::new("active-b");
        let child_b = root_b.path().join("drafts");
        std::fs::create_dir_all(&child_b).unwrap();

        let sibling_prefix = TempTestDir::new("active-b-sibling");
        let sibling_dir = sibling_prefix.path().join("active-b2");
        let root_b_parent_proj = sibling_prefix.path().join("active-b");
        let root_b_parent_proj2 = sibling_dir.join("sub");
        std::fs::create_dir_all(&root_b_parent_proj).unwrap();
        std::fs::create_dir_all(&root_b_parent_proj2).unwrap();

        let store = TrustedWorkspacesStore::in_memory();
        store.add_root(&root_a.path().to_string_lossy()).unwrap();

        let resolved_a =
            resolve_subagent_cwd(Some(&child_a.to_string_lossy()), Some(&store), None).unwrap();
        assert_eq!(
            resolved_a,
            strip_verbatim_prefix(&std::fs::canonicalize(&child_a).unwrap())
        );

        // Active project root fallback works when store is absent/empty.
        let empty_store = TrustedWorkspacesStore::in_memory();
        let resolved_b = resolve_subagent_cwd(
            Some(&child_b.to_string_lossy()),
            Some(&empty_store),
            Some(root_b.path()),
        )
        .unwrap();
        assert_eq!(
            resolved_b,
            strip_verbatim_prefix(&std::fs::canonicalize(&child_b).unwrap())
        );

        // Sibling prefix spoofing (proj vs proj2) must be rejected.
        let spoof_err = resolve_subagent_cwd(
            Some(&root_b_parent_proj2.to_string_lossy()),
            Some(&empty_store),
            Some(&root_b_parent_proj),
        )
        .expect_err("sibling prefix spoof must be rejected");
        assert!(spoof_err.starts_with("WORKSPACE_UNTRUSTED:"));

        // Unsafe active_project_root (e.g. relative or UNC or missing) must never authorize a path.
        assert!(resolve_subagent_cwd(
            Some(&child_b.to_string_lossy()),
            None,
            Some(Path::new("relative/proj"))
        )
        .unwrap_err()
        .starts_with("WORKSPACE_UNTRUSTED:"));
        assert!(resolve_subagent_cwd(
            Some(&child_b.to_string_lossy()),
            None,
            Some(Path::new(r"\\server\share\proj"))
        )
        .unwrap_err()
        .starts_with("WORKSPACE_UNTRUSTED:"));

        #[cfg(windows)]
        {
            // `active_gate_project_root()` on Windows stores `fs::canonicalize()` output (`\\?\C:\...`).
            let verbatim_active_root = std::fs::canonicalize(root_b.path()).unwrap();
            let resolved_verbatim_root = resolve_subagent_cwd(
                Some(&child_b.to_string_lossy()),
                None,
                Some(&verbatim_active_root),
            )
            .unwrap();
            assert_eq!(resolved_verbatim_root, resolved_b);

            // Windows component matching must be case-insensitive.
            let mixed_case = child_b.to_string_lossy().to_uppercase();
            assert!(resolve_subagent_cwd(Some(&mixed_case), None, Some(root_b.path())).is_ok());
        }
    }

    #[test]
    fn resolve_subagent_cwd_rejects_symlinks_and_windows_junctions() {
        let base = TempTestDir::new("symlink");
        let project = base.path().join("project");
        let real_target = base.path().join("outside-target");
        let inside_sub = real_target.join("nested");
        std::fs::create_dir_all(&project).unwrap();
        std::fs::create_dir_all(&inside_sub).unwrap();

        let store = TrustedWorkspacesStore::in_memory();
        store.add_root(&project.to_string_lossy()).unwrap();

        #[cfg(windows)]
        {
            let junction = project.join("linked-out");
            assert!(
                create_dir_junction(&junction, &real_target),
                "test requires Windows directory junction creation"
            );
            assert!(
                resolve_subagent_cwd(
                    Some(&junction.to_string_lossy()),
                    Some(&store),
                    Some(&project)
                )
                .is_err(),
                "directory junction itself must be rejected"
            );
            assert!(
                resolve_subagent_cwd(
                    Some(&junction.join("nested").to_string_lossy()),
                    Some(&store),
                    Some(&project)
                )
                .is_err(),
                "child path under directory junction must be rejected"
            );
            assert!(
                resolve_subagent_cwd(Some(&inside_sub.to_string_lossy()), None, Some(&junction))
                    .is_err(),
                "junction as active_project_root must not authorize"
            );
            let _ = std::fs::remove_dir(&junction);
        }

        #[cfg(unix)]
        {
            let link = project.join("linked-out");
            std::os::unix::fs::symlink(&real_target, &link).unwrap();
            assert!(resolve_subagent_cwd(
                Some(&link.to_string_lossy()),
                Some(&store),
                Some(&project)
            )
            .is_err());
            assert!(resolve_subagent_cwd(
                Some(&link.join("nested").to_string_lossy()),
                Some(&store),
                Some(&project)
            )
            .is_err());
        }
    }

    #[tokio::test]
    async fn antigravity_subagent_cancel_terminates_active_child_and_cleans_registry() {
        let state = AntigravitySubagentState::default();

        // Unknown / blank run_id cancels return false.
        assert!(!do_antigravity_subagent_cancel(&state, "").await.unwrap());
        assert!(!do_antigravity_subagent_cancel(&state, "   ").await.unwrap());
        assert!(!do_antigravity_subagent_cancel(&state, "missing-run-id")
            .await
            .unwrap());

        // Active run cancellation terminates child + process tree and removes registration.
        let mut reg = state.register("run-cancel-1").unwrap();
        assert!(
            state.register("run-cancel-1").is_err(),
            "duplicate active run_id must be rejected"
        );

        #[cfg(windows)]
        let cmd = {
            let mut c = Command::new("cmd");
            c.args(["/C", "ping", "-n", "30", "127.0.0.1"]);
            c
        };
        #[cfg(not(windows))]
        let cmd = {
            let mut c = Command::new("sh");
            c.args(["-c", "sleep 30"]);
            c
        };

        let child_fut = execute_monitored_child(cmd, 30, Duration::from_secs(35), Some(&mut reg));
        let cancel_fut = async {
            tokio::time::sleep(Duration::from_millis(120)).await;
            let first = do_antigravity_subagent_cancel(&state, "run-cancel-1")
                .await
                .unwrap();
            let second = do_antigravity_subagent_cancel(&state, "run-cancel-1")
                .await
                .unwrap();
            (first, second)
        };

        let started = std::time::Instant::now();
        let (child_res, (first_cancel, second_cancel)) = tokio::join!(child_fut, cancel_fut);
        let elapsed = started.elapsed();

        assert!(first_cancel, "first cancel on active run must return true");
        assert!(
            !second_cancel,
            "duplicate cancel on already-cancelled run must return false"
        );
        let err = child_res.err().expect("cancelled child must return Err");
        assert!(err.contains("cancelled"), "unexpected error message: {err}");
        assert!(
            elapsed < Duration::from_secs(10),
            "cancellation should terminate promptly, took {elapsed:?}"
        );

        drop(reg);
        assert!(
            !do_antigravity_subagent_cancel(&state, "run-cancel-1")
                .await
                .unwrap(),
            "run_id must be removed after registration drop"
        );

        // Normal completion cleans up registration as well.
        let mut ok_reg = state.register("run-ok-1").unwrap();
        #[cfg(windows)]
        let ok_cmd = {
            let mut c = Command::new("cmd");
            c.args(["/C", "echo", "subagent-ok"]);
            c
        };
        #[cfg(not(windows))]
        let ok_cmd = {
            let mut c = Command::new("sh");
            c.args(["-c", "echo subagent-ok"]);
            c
        };
        let ok_out =
            execute_monitored_child(ok_cmd, 15, Duration::from_secs(20), Some(&mut ok_reg))
                .await
                .expect("normal command completes");
        assert!(ok_out.exit_success);
        assert!(String::from_utf8_lossy(&ok_out.stdout_bytes).contains("subagent-ok"));
        drop(ok_reg);
        assert!(!do_antigravity_subagent_cancel(&state, "run-ok-1")
            .await
            .unwrap());
    }

    #[tokio::test]
    async fn do_antigravity_subagent_run_rejects_untrusted_workspace_before_spawn() {
        let state = AntigravitySubagentState::default();
        let store = TrustedWorkspacesStore::in_memory();
        let untrusted = TempTestDir::new("run-untrusted");

        let err = do_antigravity_subagent_run(AntigravitySubagentRunInput {
            task: "Audit continuity".to_string(),
            role: Some("reviewer".to_string()),
            workspace_path: Some(untrusted.path().to_string_lossy().into_owned()),
            context_excerpt: None,
            model: None,
            effort: None,
            sandbox: Some(true),
            timeout_secs: Some(30),
            run_id: Some("run-untrusted-1".to_string()),
            state: &state,
            trusted_workspaces: Some(&store),
            active_project_root: None,
        })
        .await
        .expect_err("untrusted workspace must fail closed before spawning agy");

        assert!(err.starts_with("WORKSPACE_UNTRUSTED:"), "{err}");
        assert!(!do_antigravity_subagent_cancel(&state, "run-untrusted-1")
            .await
            .unwrap());
    }

    #[test]
    fn parse_headless_json_envelope_handles_success_error_noise_and_redaction() {
        let success_json = r#"{"conversation_id":"conv-1","status":"SUCCESS","response":"Bearer ya29.secret-tok clean review","duration_seconds":2.5,"num_turns":1,"usage":{"input_tokens":100,"output_tokens":20,"thinking_tokens":5,"cache_read_tokens":40,"total_tokens":125}}"#;
        let ok_res = parse_headless_json_envelope(HeadlessEnvelopeInput {
            role: "reviewer",
            sandbox: true,
            workspace_path: "/proj".to_string(),
            binary_path: "/usr/bin/agy".to_string(),
            exit_success: true,
            exit_code: Some(0),
            stdout_bytes: success_json.as_bytes(),
            stdout_truncated: false,
            stderr_bytes: b"Authorization: Basic dXNlcjpwYXNz",
            stderr_truncated: false,
        });
        assert!(ok_res.ok);
        assert_eq!(ok_res.status, "SUCCESS");
        assert_eq!(ok_res.conversation_id.as_deref(), Some("conv-1"));
        assert_eq!(ok_res.response, "Bearer [REDACTED] clean review");
        assert!(ok_res
            .stderr_summary
            .as_deref()
            .unwrap()
            .contains("[REDACTED]"));
        assert_eq!(ok_res.usage.as_ref().unwrap().total_tokens, Some(125));

        let err_json =
            "noisy prelude\n{\"conversation_id\":\"\",\"status\":\"ERROR\",\"response\":\"\",\"error\":\"authentication required Bearer tok123\",\"duration_seconds\":0.1,\"num_turns\":0}";
        let err_res = parse_headless_json_envelope(HeadlessEnvelopeInput {
            role: "researcher",
            sandbox: true,
            workspace_path: "/proj".to_string(),
            binary_path: "/usr/bin/agy".to_string(),
            exit_success: false,
            exit_code: Some(1),
            stdout_bytes: err_json.as_bytes(),
            stdout_truncated: false,
            stderr_bytes: b"",
            stderr_truncated: false,
        });
        assert!(!err_res.ok);
        assert_eq!(err_res.status, "ERROR");
        assert_eq!(
            err_res.error.as_deref(),
            Some("authentication required Bearer [REDACTED]")
        );

        let non_json = parse_headless_json_envelope(HeadlessEnvelopeInput {
            role: "reviewer",
            sandbox: true,
            workspace_path: "/proj".to_string(),
            binary_path: "/usr/bin/agy".to_string(),
            exit_success: false,
            exit_code: Some(2),
            stdout_bytes: b"not json",
            stdout_truncated: false,
            stderr_bytes: b"",
            stderr_truncated: false,
        });
        assert!(!non_json.ok);
        assert!(non_json.error.as_deref().unwrap().contains("not json"));
    }

    #[tokio::test]
    async fn antigravity_subagent_cancel_before_register_prevents_spawn_and_consumes_tombstone() {
        let state = AntigravitySubagentState::default();
        let store = TrustedWorkspacesStore::in_memory();
        let trusted_dir = TempTestDir::new("early-cancel");
        store
            .add_root(&trusted_dir.path().to_string_lossy())
            .expect("trust dir");

        // Cancelling before registration still returns false, but plants a pre-cancel tombstone.
        assert!(!do_antigravity_subagent_cancel(&state, "run-early-cancel")
            .await
            .unwrap());

        let err = do_antigravity_subagent_run(AntigravitySubagentRunInput {
            task: "Audit continuity".to_string(),
            role: Some("reviewer".to_string()),
            workspace_path: Some(trusted_dir.path().to_string_lossy().into_owned()),
            context_excerpt: None,
            model: None,
            effort: None,
            sandbox: Some(true),
            timeout_secs: Some(30),
            run_id: Some("run-early-cancel".to_string()),
            state: &state,
            trusted_workspaces: Some(&store),
            active_project_root: Some(trusted_dir.path()),
        })
        .await
        .expect_err("early cancel tombstone must block subagent start");
        assert!(err.contains("cancelled"), "unexpected err: {err}");

        // Tombstone is one-shot; reusing run_id after rejection succeeds cleanly.
        let reg = state
            .register("run-early-cancel")
            .expect("consumed tombstone must allow subsequent run_id reuse");
        drop(reg);
    }

    #[tokio::test]
    async fn antigravity_subagent_pre_cancel_is_bounded_by_max_entries() {
        let state = AntigravitySubagentState::default();
        for idx in 0..(MAX_PRE_CANCEL_ENTRIES + 16) {
            let run_id = format!("early-bound-{idx}");
            assert!(!do_antigravity_subagent_cancel(&state, &run_id)
                .await
                .unwrap());
        }
        let guard = state.inner.lock().unwrap();
        assert!(guard.pre_cancelled.len() <= MAX_PRE_CANCEL_ENTRIES);
    }

    #[test]
    fn antigravity_subagent_stop_sync_cancels_active_runs_even_when_poisoned() {
        let state = AntigravitySubagentState::default();
        let (tx, mut rx) = watch::channel(false);
        {
            let mut guard = state.inner.lock().unwrap();
            guard.runs.insert(
                "exit-run-1".to_string(),
                ActiveSubagentRun {
                    cancel_tx: tx,
                    process_tree: Arc::new(Mutex::new(None)),
                },
            );
        }
        state.stop_sync();
        assert!(*rx.borrow_and_update());
        assert!(state.inner.lock().unwrap().runs.is_empty());

        let state = Arc::new(AntigravitySubagentState::default());
        let cloned = Arc::clone(&state);
        let _ = std::thread::spawn(move || {
            let _guard = cloned.inner.lock().unwrap();
            panic!("poison inner");
        })
        .join();
        state.stop_sync();
    }
}
