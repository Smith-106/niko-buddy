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
//!   4. Always enforces `--sandbox` (fail-closed rejection if `sandbox: Some(false)`).
//!   5. Enforces fail-closed workspace path validation, Windows JobObject `ProcessTree` cleanup,
//!      `kill_on_drop(true)`, bounded stdout/stderr draining, and credential redaction.

use std::collections::HashMap;
use std::path::Path;
use std::pin::Pin;
use std::process::Stdio;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use tauri::State;
use tokio::io::{AsyncRead, AsyncReadExt};
use tokio::process::Command;
use tokio::sync::{watch, Semaphore};

use crate::agent_gate::active_gate_project_root;
use crate::err_ctx::{lock_recover, OptionCtxExt, ResultCtxExt};
#[cfg(test)]
use crate::mcp_server::trusted_workspaces::strip_verbatim_prefix;
use crate::mcp_server::trusted_workspaces::TrustedWorkspacesStore;

use super::antigravity_acp::{merge_loopback_no_proxy, redact_sensitive_text};
use super::antigravity_cli::{find_agy_command, suppress_windows_console};
pub(crate) use super::antigravity_subagent_path::resolve_subagent_cwd;
use super::cli_resolver::{build_safe_cli_command, child_path_env};
use super::local_cli_config::apply_local_cli_environment;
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
pub(crate) const MAX_CONCURRENT_SUBAGENTS: usize = 3;
pub(crate) const SUBAGENT_DEPTH_ENV_VAR: &str = "NIKO_BUDDY_SUBAGENT_DEPTH";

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

async fn read_bounded_stream<R: AsyncRead + Unpin + Send>(
    mut reader: R,
    max_bytes: usize,
) -> std::io::Result<(Vec<u8>, bool)> {
    read_bounded_stream_dyn(&mut reader, max_bytes).await
}

async fn read_bounded_stream_dyn(
    reader: &mut (dyn AsyncRead + Unpin + Send),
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

/// 运行中 Antigravity 子智能体注册表（按 `run_id` 追踪取消信号、预取消墓碑、并发信号量与进程树句柄）。
pub struct AntigravitySubagentState {
    inner: Mutex<SubagentRegistryInner>,
    concurrency: Arc<Semaphore>,
}

impl Default for AntigravitySubagentState {
    fn default() -> Self {
        Self {
            inner: Mutex::new(SubagentRegistryInner::default()),
            concurrency: Arc::new(Semaphore::new(MAX_CONCURRENT_SUBAGENTS)),
        }
    }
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
            let mut guard = lock_recover(&self.state.inner);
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
        let mut guard = lock_recover(&self.inner);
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
            let mut guard = lock_recover(&self.inner);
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
            let mut guard = lock_recover(&self.inner);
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
    let taken = lock_recover(tree_arc).take();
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
    F: std::future::Future<Output = T> + Send,
{
    run_cancellable_dyn(Box::pin(fut), registration).await
}

async fn run_cancellable_dyn<T>(
    fut: Pin<Box<dyn std::future::Future<Output = T> + Send + '_>>,
    registration: Option<&mut SubagentRunRegistration<'_>>,
) -> Result<T, String> {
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

const MAX_INLINE_ARGV_PROMPT_BYTES: usize = 8_192;

fn should_pass_subagent_prompt_via_stdin(bin: &Path, prompt: &str) -> bool {
    if prompt.len() > MAX_INLINE_ARGV_PROMPT_BYTES {
        return true;
    }
    #[cfg(windows)]
    {
        let is_batch = bin
            .extension()
            .and_then(|e| e.to_str())
            .is_some_and(|e| e.eq_ignore_ascii_case("cmd") || e.eq_ignore_ascii_case("bat"));
        // 保留 `build_safe_cli_command` 对非 npm `.cmd`/`.bat` 换行与元字符的拒绝语义；
        // 对直连可执行文件含 shell 元字符的长/复杂 prompt 走 stdin 管道避免命令行泄密与转义错误。
        !is_batch
            && prompt
                .chars()
                .any(|c| matches!(c, '&' | '|' | '<' | '>' | '^' | '%' | '!'))
    }
    #[cfg(not(windows))]
    {
        let _ = bin;
        false
    }
}

async fn clear_shared_process_tree_async(
    slot: &Arc<Mutex<Option<process_tree::ProcessTree>>>,
) {
    let tree = lock_recover(slot).take();
    if let Some(tree) = tree {
        tree.terminate_async().await;
    }
}

#[cfg(test)]
async fn execute_monitored_child(
    cmd: Command,
    effective_timeout_secs: u64,
    hard_timeout: Duration,
    registration: Option<&mut SubagentRunRegistration<'_>>,
) -> Result<MonitoredChildOutput, String> {
    execute_monitored_child_with_stdin(cmd, None, effective_timeout_secs, hard_timeout, registration)
        .await
}

async fn execute_monitored_child_with_stdin(
    mut cmd: Command,
    stdin_payload: Option<&[u8]>,
    effective_timeout_secs: u64,
    hard_timeout: Duration,
    registration: Option<&mut SubagentRunRegistration<'_>>,
) -> Result<MonitoredChildOutput, String> {
    if let Some(reg) = registration.as_deref() {
        if reg.is_cancelled() {
            return Err(cancelled_error(Some(&reg.run_id)));
        }
    }

    if stdin_payload.is_some() {
        cmd.stdin(Stdio::piped());
    } else {
        cmd.stdin(Stdio::null());
    }
    cmd.stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    process_tree::configure_isolated_process_group(cmd.as_std_mut());

    let mut child = cmd
        .spawn()
        .ctx("Failed to spawn unmodified official `agy` subagent")?;

    let shared_tree = registration
        .as_deref()
        .map(|reg| Arc::clone(&reg.process_tree))
        .unwrap_or_else(|| Arc::new(Mutex::new(None)));

    if let Some(tree) = child.id().and_then(process_tree::attach_pid) {
        *lock_recover(&shared_tree) = Some(tree);
    }

    if let Some(reg) = registration.as_deref() {
        if reg.is_cancelled() {
            clear_shared_process_tree_async(&shared_tree).await;
            let _ = child.kill().await;
            return Err(cancelled_error(Some(&reg.run_id)));
        }
    }

    if let Some(payload) = stdin_payload {
        if let Some(mut stdin) = child.stdin.take() {
            use tokio::io::AsyncWriteExt;
            let _ = tokio::time::timeout(
                Duration::from_secs(15),
                async {
                    stdin.write_all(payload).await?;
                    stdin.shutdown().await
                },
            )
            .await;
        }
    }

    let stdout = child
        .stdout
        .take()
        .ok_or_msg("Missing stdout handle on `agy` subagent")?;
    let stderr = child
        .stderr
        .take()
        .ok_or_msg("Missing stderr handle on `agy` subagent")?;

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

    clear_shared_process_tree_async(&shared_tree).await;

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

    let status = wait_res.ctx("Failed while waiting on `agy` subagent")?;
    let (stdout_bytes, stdout_truncated) =
        stdout_res.ctx("Failed reading `agy` subagent stdout")?;
    let (stderr_bytes, stderr_truncated) =
        stderr_res.ctx("Failed reading `agy` subagent stderr")?;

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
    pub trusted_workspaces: Option<Arc<TrustedWorkspacesStore>>,
    pub active_project_root: Option<&'a Path>,
}

pub async fn do_antigravity_subagent_run(
    input: AntigravitySubagentRunInput<'_>,
) -> Result<AntigravitySubagentResult, String> {
    crate::commands::safe_http::require_air_gap_disabled("antigravity-subagent")?;
    do_antigravity_subagent_run_inner(input, None).await
}

async fn do_antigravity_subagent_run_inner(
    input: AntigravitySubagentRunInput<'_>,
    bin_override: Option<&Path>,
) -> Result<AntigravitySubagentResult, String> {
    if std::env::var(SUBAGENT_DEPTH_ENV_VAR)
        .ok()
        .and_then(|v| v.trim().parse::<u32>().ok())
        .is_some_and(|depth| depth >= 1)
    {
        return Err(
            "[antigravity_subagent] nested subagent recursion is blocked (NIKO_BUDDY_SUBAGENT_DEPTH >= 1)"
                .to_string(),
        );
    }
    let canonical_role = normalize_subagent_role(input.role.as_deref())?;
    let (clean_task, clean_context) =
        validate_task_and_context(&input.task, input.context_excerpt.as_deref())?;
    let clean_model = normalize_subagent_model(input.model.as_deref())?;
    let clean_effort = normalize_subagent_effort(input.effort.as_deref())?;
    let clean_run_id = normalize_run_id(input.run_id.as_deref())?;
    if input.sandbox == Some(false) {
        return Err("[antigravity_subagent] sandbox cannot be disabled".to_string());
    }
    let use_sandbox = true;
    let effective_timeout_secs = clamp_timeout_secs(input.timeout_secs);
    let _concurrency_permit = input
        .state
        .concurrency
        .clone()
        .try_acquire_owned()
        .map_err(|_| {
            format!(
                "[antigravity_subagent] too many concurrent subagent runs (limit: {MAX_CONCURRENT_SUBAGENTS}); wait for an active delegation to finish"
            )
        })?;
    let mut registration = clean_run_id
        .map(|id| input.state.register(id))
        .transpose()?;

    let ws_path_owned = input.workspace_path.clone();
    let tw_arc = input.trusted_workspaces.clone();
    let active_root_owned = input.active_project_root.map(Path::to_path_buf);
    let effective_cwd = run_cancellable(
        crate::panic_guard::run_guarded_blocking("resolve_subagent_cwd", move || {
            resolve_subagent_cwd(
                ws_path_owned.as_deref(),
                tw_arc.as_deref(),
                active_root_owned.as_deref(),
            )
        }),
        registration.as_mut(),
    )
    .await??;
    if let Some(reg) = registration.as_ref().filter(|r| r.is_cancelled()) {
        return Err(cancelled_error(Some(&reg.run_id)));
    }

    let bin = match bin_override {
        Some(path) => path.to_path_buf(),
        None => run_cancellable(find_agy_command(), registration.as_mut()).await??,
    };
    let binary_path = bin.to_string_lossy().to_string();
    let workspace_str = effective_cwd.to_string_lossy().to_string();

    let delegated_prompt =
        build_delegated_subagent_prompt(canonical_role, clean_task, clean_context);
    // #138.2: 长 prompt 或 Windows 含 `.cmd` 元字符时经 stdin 传递，避免 32,767 字符 `CreateProcessW` 崩溃与命令行泄密。
    let use_stdin = should_pass_subagent_prompt_via_stdin(&bin, &delegated_prompt);
    let argv_prompt = if use_stdin {
        "Read and follow the complete delegated task and context provided on stdin."
    } else {
        &delegated_prompt
    };
    let args = build_subagent_args(
        argv_prompt,
        effective_timeout_secs,
        use_sandbox,
        clean_model.as_deref(),
        clean_effort,
    );

    let mut cmd = build_safe_cli_command(&bin, &args, Some(&effective_cwd))?;
    // #138.1: 显式绑定工作区目录，避免子进程继承主程序安装目录破坏工作区隔离。
    cmd.current_dir(&effective_cwd);
    suppress_windows_console(&mut cmd);
    let env_info = apply_local_cli_environment(&mut cmd);
    // MUST run AFTER `apply_local_cli_environment`, which otherwise overwrites or clears NO_PROXY.
    let merged_no_proxy = merge_loopback_no_proxy(env_info.no_proxy.as_deref());
    cmd.env("NO_PROXY", &merged_no_proxy);
    cmd.env("no_proxy", &merged_no_proxy);
    cmd.env(SUBAGENT_DEPTH_ENV_VAR, "1");
    if let Some(path_env) = run_cancellable(child_path_env(), registration.as_mut()).await? {
        cmd.env("PATH", path_env);
    }

    let hard_timeout = Duration::from_secs(effective_timeout_secs + HARD_KILL_GRACE_SECS);
    let output = execute_monitored_child_with_stdin(
        cmd,
        use_stdin.then_some(delegated_prompt.as_bytes()),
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

fn assert_subagent_workspace_fs_scope(
    workspace_path: Option<&str>,
    trusted_workspaces: &TrustedWorkspacesStore,
) -> Result<(), String> {
    if let Some(trimmed) = workspace_path.map(str::trim).filter(|s| !s.is_empty()) {
        let candidate = Path::new(trimmed);
        if !trusted_workspaces
            .is_path_trusted_or_child(candidate)
            .unwrap_or(false)
        {
            crate::fs_scope::assert_path(candidate, crate::fs_scope::Access::Read)?;
        }
    }
    Ok(())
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
        crate::commands::safe_http::require_air_gap_disabled("antigravity-subagent")?;
        let ws_for_scope = workspace_path.clone();
        let tw_for_scope = Arc::clone(trusted_workspaces.inner());
        crate::panic_guard::run_guarded_blocking("assert_subagent_workspace_fs_scope", move || {
            assert_subagent_workspace_fs_scope(ws_for_scope.as_deref(), tw_for_scope.as_ref())
        })
        .await?;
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
            trusted_workspaces: Some(Arc::clone(trusted_workspaces.inner())),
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
#[path = "antigravity_subagent_tests.rs"]
mod tests;

#[cfg(test)]
#[path = "antigravity_subagent_w3c2_tests.rs"]
mod w3c2_tests;

#[cfg(test)]
#[path = "antigravity_subagent_w3c3_tests.rs"]
mod w3c3_tests;

#[cfg(test)]
#[path = "antigravity_subagent_w3c5_tests.rs"]
mod w3c5_tests;
