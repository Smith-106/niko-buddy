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

use std::path::{Component, Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;

use serde::{Deserialize, Serialize};
use tokio::io::{AsyncRead, AsyncReadExt};
use tokio::process::Command;

use super::antigravity_acp::{merge_loopback_no_proxy, redact_sensitive_text};
use super::antigravity_cli::{find_agy_command, suppress_windows_console};
use super::cli_resolver::child_path_env;
use super::local_cli_config::{apply_local_cli_environment, ensure_cli_workspace_dir};
use super::process_tree;

pub(crate) const ALLOWED_SUBAGENT_ROLES: [&str; 4] =
    ["reviewer", "researcher", "architect", "brainstorm"];
pub(crate) const ALLOWED_SUBAGENT_EFFORTS: [&str; 5] =
    ["low", "medium", "high", "xhigh", "max"];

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

/// Fail-closed workspace resolver for subagent delegation:
/// - `None` or blank falls back to the dedicated app-owned CLI workspace directory.
/// - Non-empty paths must contain no control chars, no `..` traversal segments, must be
///   an existing directory, must be absolute, and must not be a filesystem root (`parent().is_some()`).
pub(crate) fn resolve_subagent_cwd(workspace_path: Option<&str>) -> Result<PathBuf, String> {
    let Some(raw) = workspace_path else {
        return ensure_cli_workspace_dir();
    };
    if raw.chars().any(|c| c.is_control()) {
        return Err("Invalid workspace_path: control characters are not allowed".to_string());
    }
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return ensure_cli_workspace_dir();
    }
    let path = Path::new(trimmed);
    if !path.is_absolute() {
        return Err(format!(
            "Invalid workspace_path `{trimmed}`: must be an absolute directory path"
        ));
    }
    if path
        .components()
        .any(|component| matches!(component, Component::ParentDir))
    {
        return Err(format!(
            "Invalid workspace_path `{trimmed}`: parent directory traversal (`..`) is not allowed"
        ));
    }
    if path.parent().is_none() {
        return Err(format!(
            "Invalid workspace_path `{trimmed}`: filesystem root is not allowed"
        ));
    }
    if !path.is_dir() {
        return Err(format!(
            "Invalid workspace_path `{trimmed}`: directory does not exist"
        ));
    }
    Ok(path.to_path_buf())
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
    let mut prompt = String::new();
    prompt.push_str(
        "[Controlled Antigravity Subagent Delegation]\n\
         You are invoked as an official unmodified Antigravity (`agy`) subagent by Niko Buddy's Main Control Agent.\n",
    );
    prompt.push_str(role_instruction(role));
    prompt.push('\n');
    prompt.push_str(
        "Boundaries (Draft-first & Non-Destructive):\n\
         - Stay strictly scoped to the delegated sub-task below.\n\
         - Treat formal chapters, canon stores, and memory files as read-only; never silently overwrite formal project files or mark drafts accepted.\n\
         - Return concise, structured, evidence-backed findings or recommendations.\n\n",
    );
    prompt.push_str("## Delegated Task\n");
    prompt.push_str(task.trim());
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

pub(crate) fn parse_headless_json_envelope(
    role: &str,
    sandbox: bool,
    workspace_path: String,
    binary_path: String,
    exit_success: bool,
    exit_code: Option<i32>,
    stdout_bytes: &[u8],
    stdout_truncated: bool,
    stderr_bytes: &[u8],
    stderr_truncated: bool,
) -> AntigravitySubagentResult {
    let raw_stdout = String::from_utf8_lossy(stdout_bytes);
    let raw_stderr = String::from_utf8_lossy(stderr_bytes);

    let mut redacted_stderr = redact_sensitive_text(raw_stderr.trim());
    if stderr_truncated && !redacted_stderr.is_empty() {
        redacted_stderr.push_str("\n[stderr truncated]");
    }
    let stderr_summary = if redacted_stderr.is_empty() {
        None
    } else {
        Some(truncate_chars(&redacted_stderr, MAX_STDERR_SUMMARY_CHARS))
    };

    if stdout_truncated {
        return AntigravitySubagentResult {
            ok: false,
            role: role.to_string(),
            sandbox,
            workspace_path,
            binary_path,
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
            exit_code,
        };
    }

    if let Some(envelope) = try_parse_envelope(&raw_stdout) {
        let status = envelope
            .status
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(if exit_success { "SUCCESS" } else { "ERROR" })
            .to_string();
        let response = redact_sensitive_text(envelope.response.as_deref().unwrap_or(""));
        let envelope_error = envelope
            .error
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(redact_sensitive_text);
        let ok = exit_success && status.eq_ignore_ascii_case("SUCCESS") && envelope_error.is_none();
        let error = if ok {
            None
        } else {
            envelope_error.or_else(|| stderr_summary.clone()).or_else(|| {
                Some(format!(
                    "`agy -p` exited with status `{status}` (exit_code={:?})",
                    exit_code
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
            role: role.to_string(),
            sandbox,
            workspace_path,
            binary_path,
            status,
            conversation_id,
            response,
            error,
            stderr_summary,
            duration_seconds: envelope.duration_seconds,
            num_turns: envelope.num_turns,
            usage,
            exit_code,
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
            exit_code
        )
    };
    AntigravitySubagentResult {
        ok: false,
        role: role.to_string(),
        sandbox,
        workspace_path,
        binary_path,
        status: "ERROR".to_string(),
        conversation_id: None,
        response: String::new(),
        error: Some(if exit_success {
            format!("Expected JSON envelope from `agy -p --output-format json`, got: {fallback_detail}")
        } else {
            fallback_detail
        }),
        stderr_summary,
        duration_seconds: None,
        num_turns: None,
        usage: None,
        exit_code,
    }
}

#[allow(clippy::too_many_arguments)]
pub async fn do_antigravity_subagent_run(
    task: String,
    role: Option<String>,
    workspace_path: Option<String>,
    context_excerpt: Option<String>,
    model: Option<String>,
    effort: Option<String>,
    sandbox: Option<bool>,
    timeout_secs: Option<u64>,
) -> Result<AntigravitySubagentResult, String> {
    let canonical_role = normalize_subagent_role(role.as_deref())?;
    let (clean_task, clean_context) =
        validate_task_and_context(&task, context_excerpt.as_deref())?;
    let clean_model = normalize_subagent_model(model.as_deref())?;
    let clean_effort = normalize_subagent_effort(effort.as_deref())?;
    let use_sandbox = sandbox.unwrap_or(true);
    let effective_timeout_secs = clamp_timeout_secs(timeout_secs);
    let effective_cwd = resolve_subagent_cwd(workspace_path.as_deref())?;

    let bin = find_agy_command().await?;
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
    if let Some(path_env) = child_path_env().await {
        cmd.env("PATH", path_env);
    }
    cmd.current_dir(&effective_cwd)
        .args(&args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);

    let mut child = cmd
        .spawn()
        .map_err(|e| format!("Failed to spawn unmodified official `agy` subagent: {e}"))?;
    let mut process_tree = child.id().and_then(process_tree::attach_pid);

    let stdout = child
        .stdout
        .take()
        .ok_or_else(|| "Missing stdout handle on `agy` subagent".to_string())?;
    let stderr = child
        .stderr
        .take()
        .ok_or_else(|| "Missing stderr handle on `agy` subagent".to_string())?;

    let hard_timeout = Duration::from_secs(effective_timeout_secs + HARD_KILL_GRACE_SECS);
    let outcome = tokio::time::timeout(hard_timeout, async {
        tokio::join!(
            read_bounded_stream(stdout, MAX_STDOUT_BYTES),
            read_bounded_stream(stderr, MAX_STDERR_BYTES),
            child.wait()
        )
    })
    .await;

    let (stdout_res, stderr_res, wait_res) = match outcome {
        Ok(triple) => triple,
        Err(_) => {
            if let Some(tree) = process_tree.as_mut() {
                tree.terminate();
            }
            let _ = child.kill().await;
            return Err(format!(
                "Controlled `agy` subagent timed out after {effective_timeout_secs}s (hard guard {}s)",
                effective_timeout_secs + HARD_KILL_GRACE_SECS
            ));
        }
    };

    drop(process_tree);

    let status = wait_res.map_err(|e| format!("Failed while waiting on `agy` subagent: {e}"))?;
    let (stdout_bytes, stdout_truncated) =
        stdout_res.map_err(|e| format!("Failed reading `agy` subagent stdout: {e}"))?;
    let (stderr_bytes, stderr_truncated) =
        stderr_res.map_err(|e| format!("Failed reading `agy` subagent stderr: {e}"))?;

    Ok(parse_headless_json_envelope(
        canonical_role,
        use_sandbox,
        workspace_str,
        binary_path,
        status.success(),
        status.code(),
        &stdout_bytes,
        stdout_truncated,
        &stderr_bytes,
        stderr_truncated,
    ))
}

#[allow(clippy::too_many_arguments)]
#[tauri::command]
pub async fn antigravity_subagent_run(
    task: String,
    role: Option<String>,
    workspace_path: Option<String>,
    context_excerpt: Option<String>,
    model: Option<String>,
    effort: Option<String>,
    sandbox: Option<bool>,
    timeout_secs: Option<u64>,
) -> Result<AntigravitySubagentResult, String> {
    do_antigravity_subagent_run(
        task,
        role,
        workspace_path,
        context_excerpt,
        model,
        effort,
        sandbox,
        timeout_secs,
    )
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
        assert!(validate_task_and_context(
            "ok",
            Some(&"y".repeat(MAX_CONTEXT_EXCERPT_CHARS + 1))
        )
        .is_err());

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

    #[test]
    fn resolve_subagent_cwd_fails_closed_for_unsafe_paths() {
        let fallback = resolve_subagent_cwd(None).expect("fallback cli workspace");
        assert!(fallback.is_absolute());

        assert!(resolve_subagent_cwd(Some("relative/path")).is_err());
        assert!(resolve_subagent_cwd(Some("/nonexistent/niko-subagent-xyz")).is_err());
        assert!(resolve_subagent_cwd(Some("C:\\bad\0path")).is_err());
        assert!(resolve_subagent_cwd(Some("/")).is_err());
        #[cfg(windows)]
        {
            assert!(resolve_subagent_cwd(Some("C:\\")).is_err());
        }

        let valid = std::env::temp_dir().join(format!("niko-subagent-cwd-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&valid).unwrap();
        let resolved = resolve_subagent_cwd(Some(&valid.to_string_lossy())).unwrap();
        assert_eq!(resolved, valid);
        let traversal = format!("{}\\..\\other", valid.to_string_lossy());
        assert!(resolve_subagent_cwd(Some(&traversal)).is_err());
        let _ = std::fs::remove_dir_all(&valid);
    }

    #[test]
    fn parse_headless_json_envelope_handles_success_error_noise_and_redaction() {
        let success_json = r#"{"conversation_id":"conv-1","status":"SUCCESS","response":"Bearer ya29.secret-tok clean review","duration_seconds":2.5,"num_turns":1,"usage":{"input_tokens":100,"output_tokens":20,"thinking_tokens":5,"cache_read_tokens":40,"total_tokens":125}}"#;
        let ok_res = parse_headless_json_envelope(
            "reviewer",
            true,
            "/proj".to_string(),
            "/usr/bin/agy".to_string(),
            true,
            Some(0),
            success_json.as_bytes(),
            false,
            b"Authorization: Basic dXNlcjpwYXNz",
            false,
        );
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
        let err_res = parse_headless_json_envelope(
            "researcher",
            true,
            "/proj".to_string(),
            "/usr/bin/agy".to_string(),
            false,
            Some(1),
            err_json.as_bytes(),
            false,
            b"",
            false,
        );
        assert!(!err_res.ok);
        assert_eq!(err_res.status, "ERROR");
        assert_eq!(
            err_res.error.as_deref(),
            Some("authentication required Bearer [REDACTED]")
        );

        let non_json = parse_headless_json_envelope(
            "reviewer",
            true,
            "/proj".to_string(),
            "/usr/bin/agy".to_string(),
            false,
            Some(2),
            b"not json",
            false,
            b"",
            false,
        );
        assert!(!non_json.ok);
        assert!(non_json.error.as_deref().unwrap().contains("not json"));
    }
}
