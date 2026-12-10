// Copyright (c) 2024 Niko-hub contributors. MIT License.
// SPDX-License-Identifier: MIT

//! Claude Code CLI subprocess transport.
//!
//! Users with a Claude Code subscription already have OAuth credentials
//! in ~/.claude/ and the `claude` binary on PATH. This module lets LLM
//! Wiki reuse that subscription instead of requiring a separate API key.
//! We treat `claude` purely as a text-completion engine — its agent
//! tools, MCPs, file-edit abilities, and --resume session state are all
//! out of scope. Multi-turn history is reconstructed from `messages`
//! on every call, symmetric with every other provider.
//!
//! Why tokio::process directly (not tauri-plugin-shell): the plugin's
//! scope model is designed for sidecars or fixed absolute paths; scoping
//! a user-installed PATH binary cleanly is awkward. A hardcoded Rust
//! command that always and only spawns `claude` provides the same
//! security property (the webview can't call this command to execute
//! anything else) without pulling in another plugin or editing
//! capabilities JSON.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc,
};
use std::time::Duration;

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, State};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, Command};

use super::process_tree::{self, ProcessTree};
use tokio::sync::Mutex;

use super::cli_emit::{next_line_with_flush, EmitBatcher};
use super::cli_resolver::find_cli_command;
#[cfg(test)]
use super::local_cli_config::LocalCliConfigInfo;
use super::local_cli_config::{apply_local_cli_environment, cli_gate_target};

// M7-2: launch纯层已剥离至 `claude_cli_launch.rs`—file_sync_watch 模式：新文件 + 原文件回引，外部 import 面零变化。
pub(crate) use super::claude_cli_launch::{
    append_capped_line, append_launch_debug_context, cap_output_text, claude_content_blocks,
    claude_content_text_only, format_launch_debug_context, format_startup_io_failure_message,
    prefer_direct_claude_exe, prepare_claude_cli_launch, read_current_claude_local_config,
    resolve_claude_cli_working_dir, resolve_startup_output_timeout_secs,
    select_claude_cli_input_mode, suppress_windows_console, ClaudeCliInputMode, ClaudeContent,
    TempFileGuard, CLAUDE_STDERR_LIMIT_BYTES, CLAUDE_STDOUT_LIMIT_BYTES,
};
// M7-2: 仅单测命名的 launch 符号放 cfg(test) 导入，保非 test 构建零 unused-imports 警告。
#[cfg(test)]
use super::claude_cli_launch::{
    build_claude_cli_args, CLAUDE_CLI_TEXT_STDIN_MAX_BYTES, EMPTY_MCP_CONFIG_JSON,
};

async fn collect_startup_io_failure(
    child: Child,
    phase: &str,
    error: std::io::Error,
    debug_context: &str,
) -> String {
    let fallback = format!("Failed to {phase}: {error}");
    match tokio::time::timeout(Duration::from_secs(2), child.wait_with_output()).await {
        Ok(Ok(output)) => {
            let stderr = cap_output_text(&output.stderr, CLAUDE_STDERR_LIMIT_BYTES);
            let stdout = cap_output_text(&output.stdout, CLAUDE_STDERR_LIMIT_BYTES);
            append_launch_debug_context(
                format_startup_io_failure_message(
                    phase,
                    &error,
                    output.status.code(),
                    &stderr,
                    &stdout,
                ),
                debug_context,
            )
        }
        Ok(Err(wait_error)) => {
            append_launch_debug_context(
                format!(
                    "{fallback}\n\nAdditionally failed while collecting Claude CLI early-exit output: {wait_error}"
                ),
                debug_context,
            )
        }
        Err(_) => {
            append_launch_debug_context(
                format!(
                    "{fallback}\n\nClaude CLI exited before accepting stdin, but no stdout/stderr was collected within 2 seconds."
                ),
                debug_context,
            )
        }
    }
}

// ── Event emitter abstraction ─────────────────────────────────────
// Allows both Tauri (app.emit) and the standalone server (broadcast
// channel) to share the same spawn logic.

/// Abstraction over "emit a data line" and "emit a done signal".
pub trait CliEmitter: Clone + Send + Sync + 'static {
    fn emit_data(&self, stream_id: &str, data: String);
    fn emit_done(&self, stream_id: &str, code: Option<i32>, stderr: String);
}

#[derive(Debug)]
struct RunningClaudeCli {
    child: Child,
    _temp_files: Vec<TempFileGuard>,
}

/// Tauri-based emitter that forwards to `app.emit()`.
#[derive(Clone)]
pub struct TauriCliEmitter {
    app: AppHandle,
}

impl TauriCliEmitter {
    pub fn new(app: AppHandle) -> Self {
        Self { app }
    }
}

impl CliEmitter for TauriCliEmitter {
    fn emit_data(&self, stream_id: &str, data: String) {
        let topic = format!("claude-cli:{stream_id}");
        let _ = self.app.emit(&topic, data);
    }

    fn emit_done(&self, stream_id: &str, code: Option<i32>, stderr: String) {
        let done_topic = format!("claude-cli:{stream_id}:done");
        let _ = self.app.emit(
            &done_topic,
            serde_json::json!({
                "code": code,
                "stderr": stderr,
            }),
        );
    }
}

/// Shared state holding running `claude` child processes keyed by the
/// frontend-generated stream id. Registered via .manage() in lib.rs.
#[derive(Default)]
pub struct ClaudeCliState {
    children: Arc<Mutex<HashMap<String, RunningClaudeCli>>>,
    /// R5：每个 stream 的进程树守卫（Windows JobObject）；drop 即连带销毁后代。
    jobs: Arc<Mutex<HashMap<String, ProcessTree>>>,
}

#[derive(Serialize)]
pub struct DetectResult {
    installed: bool,
    version: Option<String>,
    path: Option<String>,
    model: Option<String>,
    /// When !installed, a short human-readable reason (missing from PATH,
    /// quarantined on macOS, spawn failed, etc). The frontend shows this
    /// verbatim in the status pill.
    error: Option<String>,
}

#[derive(Deserialize)]
pub struct ClaudeMessage {
    /// "system" | "user" | "assistant"
    role: String,
    content: ClaudeContent,
}

async fn find_claude_command() -> Result<PathBuf, String> {
    let path = find_cli_command("claude", &["claude.exe", "claude.cmd", "claude.ps1"]).await?;
    Ok(prefer_direct_claude_exe(path))
}

/// Locate `claude` on PATH and confirm it's runnable by calling
/// `claude --version` with a short timeout. Cheap — safe to call on
/// mount of the settings panel.
///
/// Shared implementation used by both the Tauri command and the server handler.
pub async fn do_claude_cli_detect() -> Result<DetectResult, String> {
    let local_config = tokio::task::spawn_blocking(read_current_claude_local_config)
        .await
        .unwrap_or_default();
    let path = match find_claude_command().await {
        Ok(p) => p,
        Err(error) => {
            return Ok(DetectResult {
                installed: false,
                version: None,
                path: None,
                model: local_config.model,
                error: Some(error),
            });
        }
    };

    let path_str = path.to_string_lossy().to_string();

    let mut cmd = match super::cli_resolver::build_safe_cli_command(
        &path,
        &["--version".to_string()],
        None,
    ) {
        Ok(cmd) => cmd,
        Err(error) => {
            return Ok(DetectResult {
                installed: false,
                version: None,
                path: Some(path_str),
                model: local_config.model,
                error: Some(error),
            });
        }
    };
    suppress_windows_console(&mut cmd);
    apply_local_cli_environment(&mut cmd);
    cmd.kill_on_drop(true);
    let output = tokio::time::timeout(Duration::from_secs(3), cmd.output()).await;

    match output {
        Ok(Ok(out)) if out.status.success() => {
            let version = String::from_utf8_lossy(&out.stdout).trim().to_string();
            Ok(DetectResult {
                installed: true,
                version: Some(version),
                path: Some(path_str),
                model: local_config.model,
                error: None,
            })
        }
        Ok(Ok(out)) => {
            let stderr = super::antigravity_acp::redact_sensitive_text(
                String::from_utf8_lossy(&out.stderr).trim(),
            );
            // macOS Gatekeeper quarantines produce a predictable error. If
            // we detect it, surface the remediation hint directly; the UI
            // renders this string into an actionable message.
            let error = if stderr.contains("quarantine") || stderr.contains("damaged") {
                Some(format!(
                    "Binary quarantined — try: xattr -d com.apple.quarantine {path_str}"
                ))
            } else if stderr.is_empty() {
                Some(format!("`claude --version` exited with {}", out.status))
            } else {
                Some(stderr)
            };
            Ok(DetectResult {
                installed: false,
                version: None,
                path: Some(path_str),
                model: local_config.model,
                error,
            })
        }
        Ok(Err(e)) => Ok(DetectResult {
            installed: false,
            version: None,
            path: Some(path_str),
            model: local_config.model,
            error: Some(format!("Failed to spawn `claude`: {e}")),
        }),
        Err(_) => Ok(DetectResult {
            installed: false,
            version: None,
            path: Some(path_str),
            model: local_config.model,
            error: Some("`claude --version` timed out after 3s".to_string()),
        }),
    }
}

#[tauri::command]
pub async fn claude_cli_detect() -> Result<DetectResult, String> {
    crate::panic_guard::run_guarded_async("claude_cli_detect", async move {
        crate::app_lock::require_unlocked_async().await?;
        do_claude_cli_detect().await
    })
    .await
}

/// Highest transport retry index that gets its own gate key. Mirrors
/// `CLAUDE_CLI_RETRY_DELAYS_MS.length` in `src/lib/claude-cli-transport.ts`.
const CLAUDE_GATE_MAX_RETRY_ATTEMPT: u32 = 3;

/// Gate target for one Claude spawn (see [`cli_gate_target`]): digests every
/// message (role + content blocks, images included), the isolation flag, the
/// JSON schema and the transport retry index, so only an identical request
/// counts toward the loop breaker.
///
/// The frontend transport retries a fast-failing request (e.g. 429) after 5s and
/// 15s with the same payload; without the retry index those automatic retries
/// alone tripped the 3-in-60s breaker. The index is clamped, so a caller that
/// keeps sending a high index still collapses to one key and still halts.
fn claude_gate_target(
    model: &str,
    messages: &[ClaudeMessage],
    isolate_local_config: bool,
    json_schema: Option<&serde_json::Value>,
    retry_attempt: u32,
) -> String {
    let mut parts: Vec<String> = Vec::with_capacity(messages.len() * 2 + 2);
    for msg in messages {
        parts.push(msg.role.clone());
        parts.push(serde_json::to_string(&claude_content_blocks(&msg.content)).unwrap_or_default());
    }
    parts.push(format!("isolate={isolate_local_config}"));
    parts.push(json_schema.map(|s| s.to_string()).unwrap_or_default());
    parts.push(format!(
        "retry={}",
        retry_attempt.min(CLAUDE_GATE_MAX_RETRY_ATTEMPT)
    ));
    let refs: Vec<&[u8]> = parts.iter().map(|s| s.as_bytes()).collect();
    cli_gate_target("claude", model, &refs)
}

/// Parameters for [`do_claude_cli_spawn`].
pub struct ClaudeCliSpawnParams {
    pub stream_id: String,
    pub model: String,
    pub messages: Vec<ClaudeMessage>,
    pub isolate_local_config: bool,
    pub json_schema: Option<serde_json::Value>,
    pub retry_attempt: u32,
}

fn configure_piped_isolated_cmd(cmd: &mut Command) {
    cmd.stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    process_tree::configure_isolated_process_group(cmd.as_std_mut());
}

struct ClaudeLaunchDebugSpec<'a> {
    claude: &'a Path,
    args: &'a [String],
    input_mode: &'a ClaudeCliInputMode,
    isolate_local_config: bool,
    working_dir: &'a Path,
}

impl ClaudeLaunchDebugSpec<'_> {
    /// 仅在启动或 stdin 写入失败时才延迟读取本地 Claude 配置文件，避免健康请求付出磁盘与线程池开销。
    async fn build_lazy(&self) -> String {
        let local_config = tokio::task::spawn_blocking(read_current_claude_local_config)
            .await
            .unwrap_or_default();
        format_launch_debug_context(
            self.claude,
            self.args,
            self.input_mode,
            self.isolate_local_config,
            Some(self.working_dir),
            &local_config,
        )
    }
}

/// Spawn `claude -p --output-format stream-json --verbose --model <model>`
/// and pipe either `text` or `stream-json` input via stdin, depending on the
/// conversation shape. Emits a final done event with `{ code }` when the
/// child exits.
///
/// Shared implementation used by both the Tauri command and the server handler.
pub async fn do_claude_cli_spawn<E: CliEmitter>(
    state: &ClaudeCliState,
    emitter: E,
    params: ClaudeCliSpawnParams,
) -> Result<(), String> {
    let ClaudeCliSpawnParams {
        stream_id,
        model,
        messages,
        isolate_local_config,
        json_schema,
        retry_attempt,
    } = params;
    // Build the turn list first (pure CPU): fast-fails empty/system-only requests before
    // binary lookup or blocking filesystem work, and folds system prompts into the first
    // user turn for compatibility across claude CLI versions.
    let (turns, input_mode) = build_claude_cli_turns(&messages)?;
    let claude = find_claude_command().await?;

    // F-001：CLI 是外部进程，其逐次写入不在本进程可见范围内；可强制的人工边界是
    // 不得被指向受保护区，且重复执行触发循环熔断。
    // 将工作目录创建、gate 授权、临时 MCP/schema 文件写入与 shim 解析合并为单次 spawn_blocking。
    let claude_for_blocking = claude.clone();
    let (working_dir, launch_config, mut cmd, input_mode) =
        tokio::task::spawn_blocking(move || {
            let working_dir = resolve_claude_cli_working_dir()?;
            let cli_target = claude_gate_target(
                &model,
                &messages,
                isolate_local_config,
                json_schema.as_ref(),
                retry_attempt,
            );
            let gate = crate::agent_gate::gate_authorize(
                "runCommand",
                &cli_target,
                crate::agent_gate::GateActor::Cli,
            );
            if !gate.may_proceed() {
                return Err(crate::agent_gate::gate_error(&gate));
            }
            let launch_config = prepare_claude_cli_launch(
                &model,
                isolate_local_config,
                json_schema.as_ref(),
                &input_mode,
            )?;
            let mut cmd = super::cli_resolver::build_safe_cli_command(
                &claude_for_blocking,
                &launch_config.args,
                Some(working_dir.as_path()),
            )?;
            suppress_windows_console(&mut cmd);
            apply_local_cli_environment(&mut cmd);
            cmd.current_dir(&working_dir);
            configure_piped_isolated_cmd(&mut cmd);
            Ok::<_, String>((working_dir, launch_config, cmd, input_mode))
        })
        .await
        .map_err(|e| format!("Failed to prepare claude CLI launch: {e}"))??;

    let debug_spec = ClaudeLaunchDebugSpec {
        claude: claude.as_path(),
        args: &launch_config.args,
        input_mode: &input_mode,
        isolate_local_config,
        working_dir: working_dir.as_path(),
    };

    let child = match cmd.spawn() {
        Ok(child) => child,
        Err(e) => {
            let launch_debug = debug_spec.build_lazy().await;
            return Err(append_launch_debug_context(
                format!("Failed to spawn claude: {e}"),
                &launch_debug,
            ));
        }
    };

    let mut child = write_claude_cli_stdin(child, &input_mode, &turns, &debug_spec).await?;

    let stdout = child
        .stdout
        .take()
        .ok_or_else(|| "Missing stdout handle".to_string())?;
    let stderr = child
        .stderr
        .take()
        .ok_or_else(|| "Missing stderr handle".to_string())?;

    // R5：挂进程树守卫（fail-open：挂载失败仍按原语义只杀直接子进程）。
    if let Some(tree) = child.id().and_then(process_tree::attach_pid) {
        state.jobs.lock().await.insert(stream_id.clone(), tree);
    }
    // Register the child so `claude_cli_kill` can reach it.
    state.children.lock().await.insert(
        stream_id.clone(),
        RunningClaudeCli {
            child,
            _temp_files: launch_config.temp_files,
        },
    );

    let saw_startup_output = Arc::new(AtomicBool::new(false));
    let startup_timed_out = Arc::new(AtomicBool::new(false));
    spawn_claude_startup_timeout_task(state, &stream_id, &saw_startup_output, &startup_timed_out);
    spawn_claude_output_task(
        state,
        emitter,
        stream_id,
        stdout,
        stderr,
        saw_startup_output,
        startup_timed_out,
    );

    Ok(())
}

type ClaudeCliTurn = (String, Vec<serde_json::Value>);

fn build_claude_cli_turns(
    messages: &[ClaudeMessage],
) -> Result<(Vec<ClaudeCliTurn>, ClaudeCliInputMode), String> {
    let system_preamble: String = messages
        .iter()
        .filter(|m| m.role == "system")
        .map(|m| claude_content_text_only(&m.content))
        .collect::<Vec<_>>()
        .join("\n\n");

    let conversation: Vec<&ClaudeMessage> = messages
        .iter()
        .filter(|m| m.role == "user" || m.role == "assistant")
        .collect();

    if conversation.is_empty() {
        return Err("No user/assistant messages to send to claude CLI".to_string());
    }

    // Synthesize turns with the preamble merged into the first user turn.
    let mut first_user_seen = false;
    let turns: Vec<(String, Vec<serde_json::Value>)> = conversation
        .iter()
        .map(|m| {
            let role = m.role.clone();
            let mut content = claude_content_blocks(&m.content);
            if !first_user_seen && role == "user" && !system_preamble.is_empty() {
                content.insert(
                    0,
                    serde_json::json!({ "type": "text", "text": format!("{system_preamble}\n\n") }),
                );
                first_user_seen = true;
            }
            (role, content)
        })
        .collect();
    let input_mode = select_claude_cli_input_mode(&turns);
    Ok((turns, input_mode))
}

async fn write_claude_cli_stdin(
    mut child: Child,
    input_mode: &ClaudeCliInputMode,
    turns: &[(String, Vec<serde_json::Value>)],
    debug_spec: &ClaudeLaunchDebugSpec<'_>,
) -> Result<Child, String> {
    let mut stdin = child
        .stdin
        .take()
        .ok_or_else(|| "Missing stdin handle".to_string())?;
    match input_mode {
        ClaudeCliInputMode::StreamJson => {
            // Serialize all turns into one contiguous buffer so stdin takes a single write_all
            // syscall instead of N unbuffered pipe writes.
            //
            // `content` MUST be an array of blocks, not a plain string. The CLI
            // iterates content blocks looking for `tool_use_id` and crashes with
            // `W is not an Object. (evaluating '"tool_use_id"in W')` if it
            // encounters a raw string. User turns silently tolerated a string
            // in light testing, but assistant turns reject it immediately, so
            // we normalize both roles to the block-array form.
            let mut payload = Vec::with_capacity(turns.len().saturating_mul(256));
            for (role, content) in turns {
                let event = serde_json::json!({
                    "type": role,
                    "message": {
                        "role": role,
                        "content": content,
                    }
                });
                serde_json::to_writer(&mut payload, &event)
                    .map_err(|e| format!("Failed to serialize claude stream-json turn: {e}"))?;
                payload.push(b'\n');
            }
            if let Err(error) = stdin.write_all(&payload).await {
                let launch_debug = debug_spec.build_lazy().await;
                return Err(collect_startup_io_failure(
                    child,
                    "write to claude stdin",
                    error,
                    &launch_debug,
                )
                .await);
            }
        }
        ClaudeCliInputMode::TextStdin(prompt) => {
            if let Err(error) = stdin.write_all(prompt.as_bytes()).await {
                let launch_debug = debug_spec.build_lazy().await;
                return Err(collect_startup_io_failure(
                    child,
                    "write to claude stdin",
                    error,
                    &launch_debug,
                )
                .await);
            }
        }
    }
    if let Err(error) = stdin.flush().await {
        let launch_debug = debug_spec.build_lazy().await;
        return Err(
            collect_startup_io_failure(child, "flush claude stdin", error, &launch_debug).await,
        );
    }
    drop(stdin);
    Ok(child)
}

fn spawn_claude_startup_timeout_task(
    state: &ClaudeCliState,
    stream_id: &str,
    saw_startup_output: &Arc<AtomicBool>,
    startup_timed_out: &Arc<AtomicBool>,
) {
    let timeout_children = Arc::clone(&state.children);
    let timeout_jobs = Arc::clone(&state.jobs);
    let timeout_stream_id = stream_id.to_string();
    let saw_output_for_timeout = Arc::clone(saw_startup_output);
    let timeout_flag = Arc::clone(startup_timed_out);
    let startup_timeout_secs = resolve_startup_output_timeout_secs();

    tokio::spawn(async move {
        tokio::time::sleep(Duration::from_secs(startup_timeout_secs)).await;
        if saw_output_for_timeout.load(Ordering::SeqCst) {
            return;
        }
        if let Some(mut running) = timeout_children.lock().await.remove(&timeout_stream_id) {
            timeout_flag.store(true, Ordering::SeqCst);
            // R5：先释放异步锁再异步销毁整棵进程树（避免持锁/阻塞 worker），再杀直接子进程。
            let tree = { timeout_jobs.lock().await.remove(&timeout_stream_id) };
            if let Some(tree) = tree {
                tree.terminate_async().await;
            }
            let _ = running.child.start_kill();
        }
    });
}

fn emit_claude_cli_done<E: CliEmitter>(
    emitter_task: &E,
    stream_id_task: &str,
    mut stderr_text: String,
    timeout_hit: &AtomicBool,
    stdout_overflowed: bool,
    exit_code: Option<i32>,
    io_error: Option<&str>,
) {
    if timeout_hit.load(Ordering::SeqCst) {
        if !stderr_text.is_empty() {
            stderr_text.push('\n');
        }
        stderr_text.push_str(
            "Claude Code CLI produced no output within 30 seconds (process stuck before first byte; MCP is disabled by Niko Buddy so this is not an MCP-bootstrap hang). The transport will retry with backoff; if this persists, switch provider in Settings (e.g. to Codex), or set QMAI_CLAUDE_STARTUP_TIMEOUT_SECS for slow/portable/cold-start environments, or run `claude -p ... --verbose` in a terminal to inspect the environment.",
        );
    } else if stderr_text.len() >= CLAUDE_STDERR_LIMIT_BYTES {
        stderr_text.push_str("\n[stderr truncated]");
    }

    // F-001 (ANL-010 C1): surface the stdout-buffer-overflow in the final
    // done event so the TS transport can detect it (the stream was
    // truncated because stdout exceeded CLAUDE_STDOUT_LIMIT_BYTES — a
    // pipe-buffer-deadlock symptom) and trigger SessionTransportFallback.
    if stdout_overflowed {
        if !stderr_text.is_empty() {
            stderr_text.push('\n');
        }
        stderr_text.push_str("stdout-buffer-overflow: stdout exceeded CLAUDE_STDOUT_LIMIT_BYTES, stream truncated. The CLI transport will retry with backoff; if this persists, switch provider in Settings.");
    }

    // DEF-046: 显式上报 stdout 读取失败或 child.wait() 异常，并确保非零退出码，
    // 禁止前端把截断流误判为正常完成。
    if let Some(err_msg) = io_error {
        if !stderr_text.is_empty() {
            stderr_text.push('\n');
        }
        stderr_text.push_str(err_msg);
    }

    let code = if timeout_hit.load(Ordering::SeqCst) {
        Some(-1)
    } else if io_error.is_some() {
        match exit_code {
            Some(c) if c != 0 => Some(c),
            _ => Some(-1),
        }
    } else {
        exit_code
    };

    let safe_stderr = super::antigravity_acp::redact_sensitive_text(&stderr_text);
    emitter_task.emit_done(stream_id_task, code, safe_stderr);
}

fn spawn_claude_output_task<E, R1, R2>(
    state: &ClaudeCliState,
    emitter_task: E,
    stream_id_task: String,
    stdout: R1,
    stderr: R2,
    saw_startup_output: Arc<AtomicBool>,
    startup_timed_out: Arc<AtomicBool>,
) where
    E: CliEmitter,
    R1: tokio::io::AsyncRead + Unpin + Send + 'static,
    R2: tokio::io::AsyncRead + Unpin + Send + 'static,
{
    let children = Arc::clone(&state.children);
    let jobs = Arc::clone(&state.jobs);

    // Drain stdout line-by-line in a background task, emitting each
    // line as an event. Completes when stdout closes (child exited).
    tokio::spawn(async move {
        let mut reader = BufReader::new(stdout).lines();
        let mut stderr_reader = BufReader::new(stderr).lines();
        let saw_output_for_stderr = Arc::clone(&saw_startup_output);
        let stderr_stream_id = stream_id_task.clone();
        let stderr_emitter = emitter_task.clone();

        let stderr_task = tokio::spawn(async move {
            let mut collected = String::new();
            while let Ok(Some(line)) = stderr_reader.next_line().await {
                log::debug!("[claude-cli stderr] {line}");
                saw_output_for_stderr.store(true, Ordering::SeqCst);
                stderr_emitter.emit_data(
                    &stderr_stream_id,
                    serde_json::json!({
                        "type": "stderr",
                        "text": line,
                    })
                    .to_string(),
                );
                append_capped_line(&mut collected, &line, CLAUDE_STDERR_LIMIT_BYTES);
            }
            collected
        });

        let mut stdout_bytes: usize = 0;
        let mut stdout_overflowed = false;
        // P1-10：24ms/8KB 聚合刷（控制标记行仍即时 emit，不经 batcher）。
        let mut batcher = EmitBatcher::new();

        let mut stdout_read_error: Option<String> = None;
        loop {
            let next_res = next_line_with_flush(&mut reader, &mut batcher, |flushed| {
                emitter_task.emit_data(&stream_id_task, flushed);
            })
            .await;
            match next_res {
                Ok(Some(line)) => {
                    saw_startup_output.store(true, Ordering::SeqCst);
                    if !stdout_overflowed {
                        stdout_bytes = stdout_bytes.saturating_add(line.len() + 1);
                        if stdout_bytes >= CLAUDE_STDOUT_LIMIT_BYTES {
                            stdout_overflowed = true;
                            emitter_task.emit_data(
                                &stream_id_task,
                                "{\"type\":\"stdout-buffer-overflow\"}".to_string(),
                            );
                        }
                    }
                    batcher.push(&line);
                    if batcher.should_flush() {
                        emitter_task.emit_data(&stream_id_task, batcher.take());
                    }
                }
                Ok(None) => break,
                Err(e) => {
                    log::error!("[claude-cli stdout] read error: {e}");
                    stdout_read_error = Some(format!("stdout-read-error: {e}"));
                    break;
                }
            }
        }
        // 尾刷：EOF/出错时把窗口残余一次发出，done 事件前不丢行。
        let tail = batcher.take();
        if !tail.is_empty() {
            emitter_task.emit_data(&stream_id_task, tail);
        }

        // Wait for the child to fully exit so we can report its code.
        // Don't hold the map lock across .wait() — kill could race.
        // R5: 先释放异步锁再异步回收 job 句柄，避免在持锁期间阻塞 Tokio worker。
        let tree = { jobs.lock().await.remove(&stream_id_task) };
        if let Some(tree) = tree {
            tree.terminate_async().await;
        }
        let child_opt = children.lock().await.remove(&stream_id_task);
        let mut wait_error: Option<String> = None;
        let exit_code = if let Some(mut running) = child_opt {
            match running.child.wait().await {
                Ok(status) => status.code(),
                Err(e) => {
                    log::error!("[claude-cli wait] error: {e}");
                    wait_error = Some(format!("process-wait-error: {e}"));
                    None
                }
            }
        } else {
            // Already removed by claude_cli_kill — leave code as None.
            None
        };

        let io_error = match (stdout_read_error, wait_error) {
            (Some(a), Some(b)) => Some(format!("{a}; {b}")),
            (Some(a), None) => Some(a),
            (None, Some(b)) => Some(b),
            (None, None) => None,
        };

        let stderr_text = stderr_task.await.unwrap_or_default();
        emit_claude_cli_done(
            &emitter_task,
            &stream_id_task,
            stderr_text,
            &startup_timed_out,
            stdout_overflowed,
            exit_code,
            io_error.as_deref(),
        );
    });
}

// Tauri IPC commands require flat argument signatures matching frontend invoke payloads.
#[allow(clippy::too_many_arguments)]
#[tauri::command]
pub async fn claude_cli_spawn(
    app: AppHandle,
    state: State<'_, ClaudeCliState>,
    stream_id: String,
    model: String,
    messages: Vec<ClaudeMessage>,
    isolate_local_config: bool,
    json_schema: Option<serde_json::Value>,
    retry_attempt: Option<u32>,
) -> Result<(), String> {
    crate::panic_guard::run_guarded_async("claude_cli_spawn", async move {
        crate::app_lock::require_unlocked_async().await?;
        let emitter = TauriCliEmitter::new(app);
        do_claude_cli_spawn(
            &state,
            emitter,
            ClaudeCliSpawnParams {
                stream_id,
                model,
                messages,
                isolate_local_config,
                json_schema,
                retry_attempt: retry_attempt.unwrap_or(0),
            },
        )
        .await
    })
    .await
}

/// Kill a running child registered under `stream_id`. Called on
/// AbortSignal in the frontend. No-op if the id is unknown (e.g. the
/// process already exited).
///
/// Shared implementation used by both the Tauri command and the server handler.
impl ClaudeCliState {
    /// 应用退出时的同步急停：非阻塞 `try_lock` 终止整棵进程树并触发子进程强杀（绝不 `.blocking_lock()` 以免 Tokio 线程死锁/panic）。
    pub fn stop_sync(&self) {
        if let Ok(mut jobs) = self.jobs.try_lock() {
            for (_, mut tree) in jobs.drain() {
                tree.terminate();
            }
        }
        if let Ok(mut children) = self.children.try_lock() {
            for (_, mut running) in children.drain() {
                let _ = running.child.start_kill();
            }
        }
    }
}

pub async fn do_claude_cli_kill(state: &ClaudeCliState, stream_id: &str) -> Result<(), String> {
    // R5：先释放 jobs 异步锁再异步销毁整棵进程树，再杀直接子进程（覆盖 node/.cmd 启动器派生的孙进程）。
    let tree = { state.jobs.lock().await.remove(stream_id) };
    if let Some(tree) = tree {
        tree.terminate_async().await;
    }
    if let Some(mut running) = state.children.lock().await.remove(stream_id) {
        let _ = running.child.start_kill();
        // Don't wait() here — the stdout-drain task already holds a
        // wait future elsewhere when it can. Dropping the handle is
        // enough; kill_on_drop ensures the SIGKILL is sent.
    }
    Ok(())
}

#[tauri::command]
pub async fn claude_cli_kill(
    state: State<'_, ClaudeCliState>,
    stream_id: String,
) -> Result<(), String> {
    crate::panic_guard::run_guarded_async("claude_cli_kill", async move {
        crate::app_lock::require_unlocked_async().await?;
        do_claude_cli_kill(&state, &stream_id).await
    })
    .await
}

/// F-001 (ANL-010): graceful terminate of a running child. This is the
/// Rust-side counterpart to the TS `gracefulAbortStream` helper: the TS
/// transport calls `claude_cli_terminate` first, waits the configured
/// `sigtermGraceMs` window for the child to self-exit, then escalates to
/// `claude_cli_kill` (SIGKILL) if it's still alive. The grace period is
/// enforced in TS (per the S3 boundary: NO Rust spawn-lifecycle rewrite),
/// so this command only emits the best-effort soft signal and leaves the
/// child registered so the subsequent kill (or natural exit) still works.
///
/// On Unix we send SIGTERM via libc::kill (no new direct dependency — the
/// symbol is resolved by the platform libc). On Windows there is no
/// portable SIGTERM equivalent for a child console process, so we fall
/// back to start_kill (TerminateProcess); the TS grace window still gives
/// the stdout-drain task time to flush buffered output before the hard
/// kill path runs.
pub async fn do_claude_cli_terminate(
    state: &ClaudeCliState,
    stream_id: &str,
) -> Result<(), String> {
    // BP-001 (from quality-review): named constant, not a magic number.
    // SIGTERM = 15 on every Unix target we ship (Linux, macOS).
    #[cfg(unix)]
    const SIGTERM: i32 = 15;
    let mut guard = state.children.lock().await;
    if let Some(running) = guard.get_mut(stream_id) {
        #[cfg(unix)]
        {
            // extern C shim — avoids adding libc as a direct dependency.
            extern "C" {
                fn kill(pid: i32, sig: i32) -> i32;
            }
            // SEC-001 (from quality-review): TOCTOU / pid-recycling guard.
            // If the child has already exited, the OS may have recycled its
            // pid to an unrelated process, and a bare kill(pid, SIGTERM) would
            // signal that process. try_wait() returns Ok(Some(status)) only
            // for a child that has definitively exited; Ok(None) means still
            // running. We skip the signal when the child is already dead (the
            // drain task will remove it on done). A residual race remains
            // between try_wait and kill (the child can exit in that window),
            // but this narrows the window from "anytime since spawn" to
            // "microseconds between try_wait and kill" — acceptable under the
            // S3 boundary (NO spawn-lifecycle rewrite; a race-free path needs
            // pidfd_send_signal which is Linux-only and a new dependency).
            // We hold the registry mutex, so no concurrent Rust code can drop
            // this ChildHandle while we inspect it.
            let already_exited = running
                .child
                .try_wait()
                .map(|s| s.is_some())
                .unwrap_or(false);
            if !already_exited {
                if let Some(pid) = running.child.id() {
                    // Child::id() 返回 u32；libc::kill 形参为 pid_t(i32)。
                    // PID 空间远小于 i32::MAX，转换无损。
                    let _ = unsafe { kill(pid as i32, SIGTERM) };
                }
            }
        }
        #[cfg(not(unix))]
        {
            // Windows: no portable graceful signal; best-effort hard kill
            // is deferred to the TS-driven kill escalation after grace.
            // We intentionally do NOT start_kill here so the TS grace
            // window can elapse first (the done-listener fires if the
            // child exits naturally during the window).
            let _ = running;
        }
    }
    // NOTE: do NOT remove the child from the registry here — the TS layer
    // escalates to claude_cli_kill (which removes it) or the child exits
    // naturally (the drain task removes it on done). Removing here would
    // race the kill path.
    Ok(())
}

#[tauri::command]
pub async fn claude_cli_terminate(
    state: State<'_, ClaudeCliState>,
    stream_id: String,
) -> Result<(), String> {
    crate::panic_guard::run_guarded_async("claude_cli_terminate", async move {
        crate::app_lock::require_unlocked_async().await?;
        do_claude_cli_terminate(&state, &stream_id).await
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn claude_content_blocks_maps_frontend_image_blocks_to_anthropic_shape() {
        let content: ClaudeContent = serde_json::from_value(serde_json::json!([
            { "type": "text", "text": "describe this" },
            { "type": "image", "mediaType": "image/png", "dataBase64": "abc123" }
        ]))
        .expect("content block payload should deserialize");

        let blocks = claude_content_blocks(&content);

        assert_eq!(
            blocks,
            vec![
                serde_json::json!({ "type": "text", "text": "describe this" }),
                serde_json::json!({
                    "type": "image",
                    "source": {
                        "type": "base64",
                        "media_type": "image/png",
                        "data": "abc123",
                    },
                }),
            ]
        );
    }

    #[test]
    fn system_text_drops_images_before_inlining_preamble() {
        let content: ClaudeContent = serde_json::from_value(serde_json::json!([
            { "type": "text", "text": "system rule" },
            { "type": "image", "mediaType": "image/png", "dataBase64": "abc123" }
        ]))
        .expect("content block payload should deserialize");

        assert_eq!(claude_content_text_only(&content), "system rule");
    }

    #[test]
    fn claude_args_do_not_isolate_local_config_by_default() {
        let args =
            build_claude_cli_args("sonnet", false, None, None, &ClaudeCliInputMode::StreamJson)
                .expect("valid cli args");

        assert!(args.contains(&"--model".to_string()));
        assert!(args.contains(&"sonnet".to_string()));
        assert!(args
            .windows(2)
            .any(|pair| pair[0] == "--input-format" && pair[1] == "stream-json"));
        assert!(!args.contains(&"--setting-sources".to_string()));
        assert!(!args.contains(&"--strict-mcp-config".to_string()));
        assert!(!args.contains(&"--disable-slash-commands".to_string()));
    }

    #[test]
    fn claude_args_include_partial_messages_so_long_generations_stream_tokens() {
        // Without --include-partial-messages the CLI only emits the complete
        // AssistantMessage after the model finishes thinking + generating, so a
        // long-form draft with heavy reasoning produces no stream-json lines
        // for longer than the transport's first-meaningful-output timeout and
        // gets killed mid-generation. Partial streaming must be on in both
        // isolated and non-isolated modes.
        let isolated = build_claude_cli_args(
            "sonnet",
            true,
            None,
            Some(std::path::Path::new("ignored")),
            &ClaudeCliInputMode::StreamJson,
        )
        .expect("valid isolated cli args");
        let plain =
            build_claude_cli_args("sonnet", false, None, None, &ClaudeCliInputMode::StreamJson)
                .expect("valid plain cli args");
        let text_stdin = build_claude_cli_args(
            "sonnet",
            false,
            None,
            None,
            &ClaudeCliInputMode::TextStdin("hi".to_string()),
        )
        .expect("valid text-stdin cli args");
        for (label, args) in [
            ("isolated", &isolated),
            ("plain", &plain),
            ("text-stdin", &text_stdin),
        ] {
            assert!(
                args.contains(&"--include-partial-messages".to_string()),
                "{label} args must include --include-partial-messages, got {args:?}"
            );
        }
    }

    #[test]
    fn claude_args_can_isolate_user_config_tools_and_mcp() {
        let temp = TempFileGuard::write_json("niko-buddy-claude-cli-test", EMPTY_MCP_CONFIG_JSON)
            .expect("temporary mcp config");
        let expected_path = temp.path().to_string_lossy().to_string();
        let args = build_claude_cli_args(
            "sonnet",
            true,
            None,
            Some(temp.path()),
            &ClaudeCliInputMode::StreamJson,
        )
        .expect("valid isolated cli args");

        assert!(!args.contains(&"--setting-sources".to_string()));
        assert!(args.contains(&"--strict-mcp-config".to_string()));
        assert!(args
            .windows(2)
            .any(|pair| pair[0] == "--mcp-config" && pair[1] == expected_path));
        assert!(args.contains(&"--disable-slash-commands".to_string()));
        assert!(args
            .windows(2)
            .any(|pair| pair[0] == "--tools" && pair[1].is_empty()));
        assert!(args.contains(&"--no-session-persistence".to_string()));
        assert!(args
            .windows(2)
            .any(|pair| pair[0] == "--prompt-suggestions" && pair[1] == "false"));
    }

    #[test]
    fn claude_args_skip_model_flag_when_model_is_empty() {
        let args = build_claude_cli_args("", false, None, None, &ClaudeCliInputMode::StreamJson)
            .expect("valid empty-model cli args");
        assert!(!args.contains(&"--model".to_string()));
    }

    #[test]
    fn claude_args_include_json_schema_when_provided() {
        let schema =
            serde_json::json!({ "type": "object", "properties": { "ok": { "type": "boolean" } } });
        let args = build_claude_cli_args(
            "sonnet",
            false,
            Some(&schema),
            None,
            &ClaudeCliInputMode::StreamJson,
        )
        .expect("valid schema cli args");

        assert!(args
            .windows(2)
            .any(|pair| pair[0] == "--json-schema" && pair[1].contains("\"type\":\"object\"")));
    }

    #[test]
    fn claude_args_text_stdin_uses_text_input_format() {
        let args = build_claude_cli_args(
            "sonnet",
            false,
            None,
            None,
            &ClaudeCliInputMode::TextStdin("Reply with OK only.".to_string()),
        )
        .expect("valid text-stdin cli args");

        assert!(args.len() >= 5);
        assert_eq!(args[0], "-p");
        assert!(args
            .windows(2)
            .any(|pair| pair[0] == "--input-format" && pair[1] == "text"));
        assert!(args.contains(&"--output-format".to_string()));
        assert!(args.contains(&"stream-json".to_string()));
    }

    #[test]
    fn prepare_claude_cli_launch_writes_temp_mcp_config_for_isolation() {
        let launch =
            prepare_claude_cli_launch("sonnet", true, None, &ClaudeCliInputMode::StreamJson)
                .expect("isolated launch config");

        assert_eq!(launch.temp_files.len(), 1);
        let path = launch.temp_files[0].path();
        assert!(path.exists());
        assert_eq!(
            std::fs::read(path).expect("temp mcp config readable"),
            EMPTY_MCP_CONFIG_JSON
        );
        assert!(launch
            .args
            .windows(2)
            .any(|pair| pair[0] == "--mcp-config" && pair[1] == path.to_string_lossy()));
    }

    #[test]
    fn select_claude_cli_input_mode_prefers_single_text_only_user_turn() {
        let mode = select_claude_cli_input_mode(&[(
            "user".to_string(),
            vec![
                serde_json::json!({ "type": "text", "text": "prefix " }),
                serde_json::json!({ "type": "text", "text": "suffix" }),
            ],
        )]);

        if cfg!(windows) {
            assert_eq!(mode, ClaudeCliInputMode::StreamJson);
        } else {
            assert_eq!(
                mode,
                ClaudeCliInputMode::TextStdin("prefix suffix".to_string())
            );
        }
    }

    #[test]
    fn select_claude_cli_input_mode_keeps_stream_json_for_multi_turn_or_non_text_content() {
        let multi_turn = select_claude_cli_input_mode(&[
            (
                "user".to_string(),
                vec![serde_json::json!({ "type": "text", "text": "hi" })],
            ),
            (
                "assistant".to_string(),
                vec![serde_json::json!({ "type": "text", "text": "hello" })],
            ),
        ]);
        let image_turn = select_claude_cli_input_mode(&[(
            "user".to_string(),
            vec![serde_json::json!({
                "type": "image",
                "source": { "type": "base64", "media_type": "image/png", "data": "abc123" }
            })],
        )]);

        assert_eq!(multi_turn, ClaudeCliInputMode::StreamJson);
        assert_eq!(image_turn, ClaudeCliInputMode::StreamJson);
    }

    #[test]
    fn select_claude_cli_input_mode_keeps_stream_json_for_long_single_turn_prompts() {
        let long_prompt = "写".repeat(CLAUDE_CLI_TEXT_STDIN_MAX_BYTES + 1);
        let mode = select_claude_cli_input_mode(&[(
            "user".to_string(),
            vec![serde_json::json!({ "type": "text", "text": long_prompt })],
        )]);

        assert_eq!(mode, ClaudeCliInputMode::StreamJson);
    }

    #[cfg(windows)]
    #[test]
    fn select_claude_cli_input_mode_forces_stream_json_on_windows_even_for_short_text() {
        let mode = select_claude_cli_input_mode(&[(
            "user".to_string(),
            vec![serde_json::json!({ "type": "text", "text": "short prompt" })],
        )]);

        assert_eq!(mode, ClaudeCliInputMode::StreamJson);
    }

    #[test]
    fn temp_file_guard_removes_file_on_drop() {
        let path = {
            let guard = TempFileGuard::write_json("niko-buddy-temp-guard-test", b"{}")
                .expect("temporary file");
            let path = guard.path().to_path_buf();
            assert!(path.exists());
            path
        };

        assert!(!path.exists());
    }

    #[cfg(windows)]
    #[test]
    fn prefers_direct_claude_exe_over_npm_cmd_shim() {
        let dir = tempdir_for_test();
        let shim_dir = dir.join("npm");
        let target_dir = shim_dir
            .join("node_modules")
            .join("@anthropic-ai")
            .join("claude-code")
            .join("bin");
        std::fs::create_dir_all(&target_dir).unwrap();
        let shim = shim_dir.join("claude.cmd");
        let target = target_dir.join("claude.exe");
        std::fs::write(&shim, "@echo off").unwrap();
        std::fs::write(&target, "").unwrap();

        assert_eq!(prefer_direct_claude_exe(shim), target);
    }

    #[cfg(windows)]
    #[test]
    fn keeps_original_claude_path_when_no_direct_exe_exists() {
        let dir = tempdir_for_test();
        let shim_dir = dir.join("npm");
        std::fs::create_dir_all(&shim_dir).unwrap();
        let shim = shim_dir.join("claude.cmd");
        std::fs::write(&shim, "@echo off").unwrap();

        assert_eq!(prefer_direct_claude_exe(shim.clone()), shim);
    }

    #[test]
    fn cap_output_text_preserves_utf8_and_respects_limit() {
        let capped = cap_output_text("第一行\n第二行\n第三行".as_bytes(), 9);

        assert_eq!(capped, "第一行");
    }

    #[test]
    fn format_startup_io_failure_message_prefers_stderr() {
        let error = std::io::Error::new(std::io::ErrorKind::BrokenPipe, "pipe closed");
        let message = format_startup_io_failure_message(
            "flush claude stdin",
            &error,
            Some(1),
            "Unknown model 'claude-opus-4-8'",
            "{\"type\":\"error\"}",
        );

        assert!(message.contains("Failed to flush claude stdin: pipe closed"));
        assert!(message.contains("claude CLI exited early with code 1."));
        assert!(message.contains("Claude CLI stderr:\nUnknown model 'claude-opus-4-8'"));
        assert!(!message.contains("Claude CLI stdout"));
    }

    #[test]
    fn format_launch_debug_context_records_cwd_mode_and_model() {
        let claude = PathBuf::from("C:/Tools/claude.exe");
        let working_dir = PathBuf::from("C:/Users/niko");
        let context = format_launch_debug_context(
            &claude,
            &[
                "-p".to_string(),
                "--input-format".to_string(),
                "text".to_string(),
            ],
            &ClaudeCliInputMode::TextStdin("hi".to_string()),
            true,
            Some(&working_dir),
            &LocalCliConfigInfo {
                model: Some("claude-opus-4-8".to_string()),
            },
        );

        assert!(context.contains("path: C:/Tools/claude.exe"));
        assert!(context.contains("cwd: C:/Users/niko"));
        assert!(context.contains("input_mode: text"));
        assert!(context.contains("isolate_local_config: true"));
        assert!(context.contains("local_config.model: claude-opus-4-8"));
        assert!(context.contains("args: -p --input-format text"));
    }

    #[test]
    fn append_launch_debug_context_adds_context_block() {
        let message = append_launch_debug_context(
            "Failed to flush claude stdin: pipe closed".to_string(),
            "Claude CLI launch context:\npath: C:/Tools/claude.exe",
        );

        assert!(message.contains("Failed to flush claude stdin: pipe closed"));
        assert!(message.contains("Claude CLI launch context:"));
        assert!(message.contains("path: C:/Tools/claude.exe"));
    }

    #[cfg(windows)]
    fn tempdir_for_test() -> std::path::PathBuf {
        let stamp = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("niko-buddy-claude-cli-test-{stamp}"));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn claude_gate_target_covers_messages_isolation_and_schema() {
        // ISS-20261029-005：调用点摘要必须覆盖整个请求，否则不同请求会撞同一熔断键。
        let msgs = |v: serde_json::Value| -> Vec<ClaudeMessage> {
            serde_json::from_value(v).expect("messages")
        };
        let img = |data: &str| {
            msgs(serde_json::json!([{ "role": "user", "content": [
                { "type": "text", "text": "describe" },
                { "type": "image", "mediaType": "image/png", "dataBase64": data }
            ] }]))
        };
        let plain = msgs(serde_json::json!([{ "role": "user", "content": "hi" }]));
        let base = claude_gate_target("m", &plain, false, None, 0);
        assert!(base.contains("#req="), "{base}");

        // 纯字符串与等价的单 text 块是同一请求。
        let as_block = msgs(serde_json::json!([
            { "role": "user", "content": [{ "type": "text", "text": "hi" }] }
        ]));
        assert_eq!(claude_gate_target("m", &as_block, false, None, 0), base);
        assert_eq!(
            claude_gate_target("m", &img("abc"), false, None, 0),
            claude_gate_target("m", &img("abc"), false, None, 0)
        );

        let schema = serde_json::json!({ "type": "object" });
        for other in [
            claude_gate_target("m2", &plain, false, None, 0),
            claude_gate_target("m", &plain, true, None, 0),
            claude_gate_target("m", &plain, false, Some(&schema), 0),
            claude_gate_target(
                "m",
                &msgs(serde_json::json!([{ "role": "user", "content": "hi!" }])),
                false,
                None,
                0,
            ),
            claude_gate_target(
                "m",
                &msgs(serde_json::json!([{ "role": "system", "content": "hi" }])),
                false,
                None,
                0,
            ),
            claude_gate_target(
                "m",
                &msgs(serde_json::json!([
                    { "role": "user", "content": "hi" },
                    { "role": "assistant", "content": "ok" }
                ])),
                false,
                None,
                0,
            ),
        ] {
            assert_ne!(other, base);
        }
        assert_ne!(
            claude_gate_target("m", &img("abc"), false, None, 0),
            claude_gate_target("m", &img("abd"), false, None, 0),
            "image bytes must be part of the digest"
        );

        // 传输层自动重试各占一个键；超过上限的索引收敛到同一个键。
        let retry1 = claude_gate_target("m", &plain, false, None, 1);
        assert_ne!(retry1, base);
        assert_ne!(retry1, claude_gate_target("m", &plain, false, None, 2));
        assert_eq!(
            claude_gate_target("m", &plain, false, None, CLAUDE_GATE_MAX_RETRY_ATTEMPT),
            claude_gate_target("m", &plain, false, None, u32::MAX)
        );
    }

    #[test]
    fn claude_cli_stop_sync_is_non_blocking_on_empty_state() {
        let state = ClaudeCliState::default();
        state.stop_sync();
    }
}

#[cfg(test)]
mod w28_coverage_tests {
    use super::*;
    use tokio::sync::Notify;

    type DoneRecord = (String, Option<i32>, String);

    #[derive(Clone, Default)]
    struct MockCliEmitter {
        data: Arc<std::sync::Mutex<Vec<(String, String)>>>,
        done: Arc<std::sync::Mutex<Vec<DoneRecord>>>,
        notify: Arc<Notify>,
    }

    impl CliEmitter for MockCliEmitter {
        fn emit_data(&self, stream_id: &str, data: String) {
            self.data
                .lock()
                .expect("data lock")
                .push((stream_id.to_string(), data));
        }

        fn emit_done(&self, stream_id: &str, code: Option<i32>, stderr: String) {
            self.done
                .lock()
                .expect("done lock")
                .push((stream_id.to_string(), code, stderr));
            self.notify.notify_waiters();
        }
    }

    fn parse_msgs(v: serde_json::Value) -> Vec<ClaudeMessage> {
        serde_json::from_value(v).expect("deserialize ClaudeMessage list")
    }

    #[test]
    fn detect_result_serialize_cmd_setup_and_build_turns() {
        let det = DetectResult {
            installed: true,
            version: Some("2.0.0".into()),
            path: Some("/usr/local/bin/claude".into()),
            model: Some("sonnet".into()),
            error: None,
        };
        let json = serde_json::to_value(&det).expect("serialize DetectResult");
        assert_eq!(json["installed"], true);
        assert_eq!(json["version"], "2.0.0");

        let mut cmd = Command::new("claude");
        suppress_windows_console(&mut cmd);
        configure_piped_isolated_cmd(&mut cmd);

        // Empty and system-only conversations fail closed.
        assert!(build_claude_cli_turns(&[])
            .expect_err("empty rejected")
            .contains("No user/assistant messages"));
        let sys_only = parse_msgs(serde_json::json!([
            { "role": "system", "content": "be concise" },
            { "role": "tool", "content": "ignored role" }
        ]));
        assert!(build_claude_cli_turns(&sys_only).is_err());

        // Multiple system messages merge into ONLY the first user turn (after assistant).
        let mixed = parse_msgs(serde_json::json!([
            { "role": "system", "content": "rule one" },
            { "role": "system", "content": [
                { "type": "text", "text": "rule two" },
                { "type": "image", "mediaType": "image/png", "dataBase64": "ignored" }
            ]},
            { "role": "assistant", "content": "earlier reply" },
            { "role": "user", "content": [
                { "type": "text", "text": "first question" },
                { "type": "image", "mediaType": "image/png", "dataBase64": "kept" }
            ]},
            { "role": "user", "content": "second question" }
        ]));
        let (turns, mode) = build_claude_cli_turns(&mixed).expect("valid turns");
        assert_eq!(mode, ClaudeCliInputMode::StreamJson);
        assert_eq!(turns.len(), 3);
        assert_eq!(turns[0].0, "assistant");
        assert_eq!(turns[0].1.len(), 1);
        assert_eq!(turns[1].0, "user");
        assert_eq!(turns[1].1.len(), 3);
        assert_eq!(turns[1].1[0]["text"], "rule one\n\nrule two\n\n");
        assert_eq!(turns[2].0, "user");
        assert_eq!(turns[2].1.len(), 1);

        // User message without system preamble keeps content blocks unmodified.
        let no_sys = parse_msgs(serde_json::json!([
            { "role": "user", "content": "hello" }
        ]));
        let (turns_plain, _) = build_claude_cli_turns(&no_sys).expect("plain turn");
        assert_eq!(turns_plain.len(), 1);
        assert_eq!(turns_plain[0].1.len(), 1);
    }

    #[test]
    fn emit_claude_cli_done_covers_timeout_truncation_and_overflow_branches() {
        let em = MockCliEmitter::default();

        // 1) Normal clean exit.
        emit_claude_cli_done(
            &em,
            "s-ok",
            String::new(),
            &AtomicBool::new(false),
            false,
            Some(0),
            None,
        );
        // 2) Timeout with empty stderr -> code -1, no leading newline.
        emit_claude_cli_done(
            &em,
            "s-to-empty",
            String::new(),
            &AtomicBool::new(true),
            false,
            Some(0),
            None,
        );
        // 3) Timeout with existing stderr + stdout overflow -> both notices separated by newline.
        emit_claude_cli_done(
            &em,
            "s-to-ovf",
            "existing err".to_string(),
            &AtomicBool::new(true),
            true,
            Some(0),
            None,
        );
        // 4) Non-timeout stderr at limit -> [stderr truncated].
        let full_stderr = "e".repeat(CLAUDE_STDERR_LIMIT_BYTES);
        emit_claude_cli_done(
            &em,
            "s-trunc",
            full_stderr,
            &AtomicBool::new(false),
            false,
            Some(2),
            None,
        );
        // 5) Stdout overflow with empty stderr.
        emit_claude_cli_done(
            &em,
            "s-ovf-empty",
            String::new(),
            &AtomicBool::new(false),
            true,
            None,
            None,
        );
        // 6) DEF-046: stdout read error overrides exit_code=Some(0) to Some(-1) with stderr notice.
        emit_claude_cli_done(
            &em,
            "s-io-err",
            String::new(),
            &AtomicBool::new(false),
            false,
            Some(0),
            Some("stdout-read-error: broken pipe"),
        );

        let done = em.done.lock().expect("done lock").clone();
        assert_eq!(done.len(), 6);
        assert_eq!(done[0], ("s-ok".into(), Some(0), String::new()));
        assert_eq!(done[1].1, Some(-1));
        assert!(!done[1].2.starts_with('\n'));
        assert!(done[1].2.contains("produced no output"));
        assert_eq!(done[2].1, Some(-1));
        assert!(done[2].2.starts_with("existing err\n"));
        assert!(done[2].2.contains("stdout-buffer-overflow"));
        assert_eq!(done[3].1, Some(2));
        assert!(done[3].2.ends_with("\n[stderr truncated]"));
        assert_eq!(done[4].1, None);
        assert!(done[4].2.starts_with("stdout-buffer-overflow"));
        assert_eq!(done[5].1, Some(-1));
        assert!(done[5].2.contains("stdout-read-error: broken pipe"));
    }

    #[tokio::test]
    async fn output_task_streams_stdout_batches_stderr_events_and_invalid_utf8() {
        let state = ClaudeCliState::default();
        let em = MockCliEmitter::default();
        let (mut out_w, out_r) = tokio::io::duplex(65_536);
        let (mut err_w, err_r) = tokio::io::duplex(4_096);
        let saw_output = Arc::new(AtomicBool::new(false));
        let timed_out = Arc::new(AtomicBool::new(false));

        let big = "z".repeat(9_000);
        let writer = tokio::spawn(async move {
            out_w
                .write_all(format!("{big}\ntail\n").as_bytes())
                .await
                .expect("write out");
            drop(out_w);
            err_w.write_all(b"warn line\n").await.expect("write err");
            drop(err_w);
        });

        let notified = em.notify.notified();
        spawn_claude_output_task(
            &state,
            em.clone(),
            "c-stream".to_string(),
            out_r,
            err_r,
            Arc::clone(&saw_output),
            timed_out,
        );
        writer.await.expect("writer join");
        tokio::time::timeout(Duration::from_secs(5), notified)
            .await
            .expect("done");

        assert!(saw_output.load(Ordering::SeqCst));
        let data = em.data.lock().expect("data").clone();
        assert!(data
            .iter()
            .any(|(_, d)| d.contains("\"type\":\"stderr\"") && d.contains("warn line")));
        assert!(data.iter().any(|(_, d)| d.contains("tail")));
        let done = em.done.lock().expect("done").clone();
        assert_eq!(done.len(), 1);
        assert_eq!(done[0].1, None);
        assert_eq!(done[0].2, "warn line\n");

        // Invalid UTF-8 on stdout triggers read-error break cleanly; timed_out yields code -1.
        let em2 = MockCliEmitter::default();
        let (mut out_w2, out_r2) = tokio::io::duplex(64);
        let (err_w2, err_r2) = tokio::io::duplex(64);
        out_w2.write_all(&[0xff, 0xfe, b'\n']).await.expect("bad");
        drop(out_w2);
        drop(err_w2);
        let n2 = em2.notify.notified();
        spawn_claude_output_task(
            &state,
            em2.clone(),
            "c-bad-utf8".to_string(),
            out_r2,
            err_r2,
            Arc::new(AtomicBool::new(false)),
            Arc::new(AtomicBool::new(true)),
        );
        tokio::time::timeout(Duration::from_secs(5), n2)
            .await
            .expect("done 2");
        let done2 = em2.done.lock().expect("done2").clone();
        assert_eq!(done2[0].1, Some(-1));
        assert!(done2[0].2.contains("produced no output"));
    }

    #[tokio::test]
    async fn kill_terminate_empty_spawn_timeout_task_stop_sync_and_locked_detect() {
        let state = ClaudeCliState::default();
        do_claude_cli_kill(&state, "absent").await.expect("kill ok");
        do_claude_cli_terminate(&state, "absent")
            .await
            .expect("terminate ok");

        // Spawn startup watchdog task and yield once (cancelled on runtime teardown).
        let saw = Arc::new(AtomicBool::new(true));
        let hit = Arc::new(AtomicBool::new(false));
        spawn_claude_startup_timeout_task(&state, "absent", &saw, &hit);
        tokio::task::yield_now().await;

        // System-only spawn fails at build_claude_cli_turns before find_claude_command.
        let unique_model = format!("w28-c-{}", uuid::Uuid::new_v4().simple());
        let err = do_claude_cli_spawn(
            &state,
            MockCliEmitter::default(),
            ClaudeCliSpawnParams {
                stream_id: "s-sys-only".to_string(),
                model: unique_model,
                messages: parse_msgs(
                    serde_json::json!([{ "role": "system", "content": "only sys" }]),
                ),
                isolate_local_config: false,
                json_schema: None,
                retry_attempt: 0,
            },
        )
        .await
        .expect_err("system-only spawn rejected");
        assert!(err.contains("No user/assistant messages"), "{err}");

        // Holding mutex locks covers non-blocking try_lock Err branches in stop_sync.
        let _j = state.jobs.lock().await;
        let _c = state.children.lock().await;
        state.stop_sync();
        drop(_c);
        drop(_j);

        let _locked = crate::app_lock::TestLockedAppGuard::locked_async().await;
        let locked_err = claude_cli_detect().await.err().expect("locked denies");
        assert!(!locked_err.is_empty());
    }

    #[test]
    fn aud_s05_claude_args_reject_option_and_shell_injection_models() {
        for bad in [
            "--dangerously-skip-permissions",
            "-p",
            "sonnet & calc.exe",
            "sonnet\n--tools=bash",
        ] {
            let err =
                build_claude_cli_args(bad, false, None, None, &ClaudeCliInputMode::StreamJson)
                    .expect_err("unsafe model must be rejected");
            assert!(err.contains("Invalid CLI model name"), "{err}");
        }
    }
}
