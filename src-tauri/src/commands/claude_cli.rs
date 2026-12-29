// SPDX-License-Identifier: GPL-3.0-only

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
    atomic::{AtomicBool, AtomicU64, Ordering},
    Arc,
};
use std::time::Duration;

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, State};
use tokio::io::{AsyncWriteExt, BufReader};
use tokio::process::{Child, Command};

use super::process_tree::{self, ProcessTree};
use tokio::sync::Mutex;

use super::cli_emit::{
    next_bounded_line_with_flush, read_bounded_line, BoundedNextLine, EmitBatcher,
};
use super::cli_resolver::find_cli_command;
use super::local_cli_config::{apply_local_cli_environment, cli_gate_target, LocalCliConfigInfo};
use crate::err_ctx::{OptionCtxExt, ResultCtxExt};

// M7-2: launch纯层已剥离至 `claude_cli_launch.rs`—file_sync_watch 模式：新文件 + 原文件回引，外部 import 面零变化。
pub(crate) use super::claude_cli_launch::{
    append_capped_line, append_launch_debug_context, cap_output_text, claude_content_blocks,
    claude_content_text_only, enforce_ipc_claude_isolation, format_launch_debug_context,
    format_startup_io_failure_message, prefer_direct_claude_exe, prepare_claude_cli_launch,
    read_current_claude_local_config, resolve_claude_cli_working_dir,
    resolve_startup_output_timeout_secs, select_claude_cli_input_mode, suppress_windows_console,
    ClaudeCliInputMode, ClaudeContent, TempFileGuard, CLAUDE_STDERR_LIMIT_BYTES,
    CLAUDE_STDOUT_LIMIT_BYTES,
};
// M7-2: 仅单测命名的 launch 符号放 cfg(test) 导入，保非 test 构建零 unused-imports 警告。
#[cfg(test)]
use super::claude_cli_launch::{
    build_claude_cli_args, CLAUDE_CLI_TEXT_STDIN_MAX_BYTES, EMPTY_MCP_CONFIG_JSON,
};

fn format_startup_io_failure_wait_result(
    phase: &str,
    error: &std::io::Error,
    fallback: &str,
    debug_context: &str,
    result: Result<Result<std::process::Output, std::io::Error>, tokio::time::error::Elapsed>,
) -> String {
    match result {
        Ok(Ok(output)) => {
            let stderr = cap_output_text(&output.stderr, CLAUDE_STDERR_LIMIT_BYTES);
            let stdout = cap_output_text(&output.stdout, CLAUDE_STDERR_LIMIT_BYTES);
            append_launch_debug_context(
                format_startup_io_failure_message(
                    phase,
                    error,
                    output.status.code(),
                    &stderr,
                    &stdout,
                ),
                debug_context,
            )
        }
        Ok(Err(wait_error)) => append_launch_debug_context(
            format!(
                "{fallback}\n\nAdditionally failed while collecting Claude CLI early-exit output: {wait_error}"
            ),
            debug_context,
        ),
        Err(_) => append_launch_debug_context(
            format!(
                "{fallback}\n\nClaude CLI exited before accepting stdin, but no stdout/stderr was collected within 2 seconds."
            ),
            debug_context,
        ),
    }
}

async fn collect_startup_io_failure(
    child: Child,
    phase: &str,
    error: std::io::Error,
    debug_context: &str,
) -> String {
    let fallback = format!("Failed to {phase}: {error}");
    let wait_res = tokio::time::timeout(Duration::from_secs(2), child.wait_with_output()).await;
    format_startup_io_failure_wait_result(phase, &error, &fallback, debug_context, wait_res)
}

// ── Event emitter abstraction ─────────────────────────────────────
// Allows both Tauri (app.emit) and the standalone server (broadcast
// channel) to share the same spawn logic.

/// Abstraction over "emit a data line" and "emit a done signal".
pub trait CliEmitter: Clone + Send + Sync + 'static {
    fn emit_data(&self, stream_id: &str, data: String);
    fn emit_done(&self, stream_id: &str, code: Option<i32>, stderr: String);
}

trait CliEmitterDyn: Send + Sync + 'static {
    fn emit_data_dyn(&self, stream_id: &str, data: String);
    fn emit_done_dyn(&self, stream_id: &str, code: Option<i32>, stderr: String);
}

impl<T: CliEmitter> CliEmitterDyn for T {
    fn emit_data_dyn(&self, stream_id: &str, data: String) {
        CliEmitter::emit_data(self, stream_id, data);
    }
    fn emit_done_dyn(&self, stream_id: &str, code: Option<i32>, stderr: String) {
        CliEmitter::emit_done(self, stream_id, code, stderr);
    }
}

#[derive(Debug)]
struct RunningClaudeCli {
    child: Child,
    _temp_files: Vec<TempFileGuard>,
}

/// Tauri-based emitter that forwards to `app.emit()`.
pub struct TauriCliEmitter<R: tauri::Runtime = tauri::Wry> {
    app: AppHandle<R>,
}

impl<R: tauri::Runtime> Clone for TauriCliEmitter<R> {
    fn clone(&self) -> Self {
        Self {
            app: self.app.clone(),
        }
    }
}

impl<R: tauri::Runtime> TauriCliEmitter<R> {
    pub fn new(app: AppHandle<R>) -> Self {
        Self { app }
    }
}

impl<R: tauri::Runtime> CliEmitter for TauriCliEmitter<R> {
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

static NEXT_CLAUDE_STREAM_GEN: AtomicU64 = AtomicU64::new(1);
const CLAUDE_MAX_STDERR_LINE_BYTES: usize = 64 * 1024;

/// Shared state holding running `claude` child processes keyed by the
/// frontend-generated stream id. Registered via .manage() in lib.rs.
#[derive(Default)]
pub struct ClaudeCliState {
    children: Arc<Mutex<HashMap<String, RunningClaudeCli>>>,
    /// R5：每个 stream 的进程树守卫（Windows JobObject）；drop 即连带销毁后代。
    jobs: Arc<Mutex<HashMap<String, ProcessTree>>>,
    /// #138.3: 代际令牌（同 stream_id 重入时防旧收尾/超时误杀新子进程）。
    generations: Arc<Mutex<HashMap<String, u64>>>,
    /// #138.3: 启动超时后台任务句柄（子进程退出或被 kill 时立即 abort 防泄漏）。
    timeout_tasks: Arc<Mutex<HashMap<String, tokio::task::AbortHandle>>>,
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
    let path = find_cli_command("claude", &["claude.exe", "claude.cmd"]).await?;
    Ok(prefer_direct_claude_exe(path))
}

type BuildCliCommandFn = fn(&Path, &[String], Option<&Path>) -> Result<Command, String>;

async fn do_claude_cli_detect_from(
    local_config: LocalCliConfigInfo,
    find_res: Result<PathBuf, String>,
    timeout: Duration,
) -> DetectResult {
    do_claude_cli_detect_from_with_builder(
        local_config,
        find_res,
        timeout,
        super::cli_resolver::build_safe_cli_command,
    )
    .await
}

async fn do_claude_cli_detect_from_with_builder(
    local_config: LocalCliConfigInfo,
    find_res: Result<PathBuf, String>,
    timeout: Duration,
    build_cmd: BuildCliCommandFn,
) -> DetectResult {
    let path = match find_res {
        Ok(p) => p,
        Err(error) => {
            return DetectResult {
                installed: false,
                version: None,
                path: None,
                model: local_config.model,
                error: Some(error),
            };
        }
    };

    let path_str = path.to_string_lossy().to_string();

    let mut cmd = match build_cmd(&path, &["--version".to_string()], None) {
        Ok(cmd) => cmd,
        Err(error) => {
            return DetectResult {
                installed: false,
                version: None,
                path: Some(path_str),
                model: local_config.model,
                error: Some(error),
            };
        }
    };
    suppress_windows_console(&mut cmd);
    apply_local_cli_environment(&mut cmd);
    cmd.kill_on_drop(true);
    let output = tokio::time::timeout(timeout, cmd.output()).await;

    match output {
        Ok(Ok(out)) if out.status.success() => {
            let version = String::from_utf8_lossy(&out.stdout).trim().to_string();
            DetectResult {
                installed: true,
                version: Some(version),
                path: Some(path_str),
                model: local_config.model,
                error: None,
            }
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
            DetectResult {
                installed: false,
                version: None,
                path: Some(path_str),
                model: local_config.model,
                error,
            }
        }
        Ok(Err(e)) => DetectResult {
            installed: false,
            version: None,
            path: Some(path_str),
            model: local_config.model,
            error: Some(format!("Failed to spawn `claude`: {e}")),
        },
        Err(_) => DetectResult {
            installed: false,
            version: None,
            path: Some(path_str),
            model: local_config.model,
            error: Some("`claude --version` timed out after 3s".to_string()),
        },
    }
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
    let find_res = find_claude_command().await;
    Ok(do_claude_cli_detect_from(local_config, find_res, Duration::from_secs(3)).await)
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

/// Parameters for [`do_claude_cli_spawn_dyn`].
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

#[path = "claude_cli_io.rs"]
mod claude_io;

async fn do_claude_cli_spawn_with_binary_dyn(
    state: &ClaudeCliState,
    emitter: Arc<dyn CliEmitterDyn>,
    params: ClaudeCliSpawnParams,
    turns: Vec<ClaudeCliTurn>,
    input_mode: ClaudeCliInputMode,
    claude: PathBuf,
) -> Result<(), String> {
    let ClaudeCliSpawnParams {
        stream_id,
        model,
        messages,
        isolate_local_config,
        json_schema,
        retry_attempt,
    } = params;

    // F-001：CLI 是外部进程，其逐次写入不在本进程可见范围内；可强制的人工边界是
    // 不得被指向受保护区，且重复执行触发循环熔断。
    // 将工作目录创建、gate 授权、临时 MCP/schema 文件写入与 shim 解析合并为单次 spawn_blocking。
    let claude_for_blocking = claude.clone();
    let (working_dir, launch_config, mut cmd, input_mode) =
        crate::panic_guard::run_guarded_blocking("claude_cli_prepare_launch", move || {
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
        .await?;

    let debug_spec = ClaudeLaunchDebugSpec {
        claude: claude.as_path(),
        args: &launch_config.args,
        input_mode: &input_mode,
        isolate_local_config,
        working_dir: working_dir.as_path(),
    };

    let stdin_payload = encode_claude_cli_stdin_payload(&input_mode, &turns)?;

    let mut child = match cmd.spawn() {
        Ok(child) => child,
        Err(e) => {
            let launch_debug = debug_spec.build_lazy().await;
            return Err(append_launch_debug_context(
                format!("Failed to spawn claude: {e}"),
                &launch_debug,
            ));
        }
    };

    let mut stdin = child.stdin.take().ok_or_msg("Missing stdin handle")?;
    let stdout = child.stdout.take().ok_or_msg("Missing stdout handle")?;
    let stderr = child.stderr.take().ok_or_msg("Missing stderr handle")?;

    let stream_gen = NEXT_CLAUDE_STREAM_GEN.fetch_add(1, Ordering::Relaxed);
    {
        let mut gens = state.generations.lock().await;
        gens.insert(stream_id.clone(), stream_gen);
    }
    if let Some(prev_abort) = state.timeout_tasks.lock().await.remove(&stream_id) {
        prev_abort.abort();
    }
    if let Some(tree) = child.id().and_then(process_tree::attach_pid) {
        state.jobs.lock().await.insert(stream_id.clone(), tree);
    }
    state.children.lock().await.insert(
        stream_id.clone(),
        RunningClaudeCli {
            child,
            _temp_files: launch_config.temp_files,
        },
    );

    let saw_startup_output = Arc::new(AtomicBool::new(false));
    let startup_timed_out = Arc::new(AtomicBool::new(false));
    let suppress_done = Arc::new(AtomicBool::new(false));
    spawn_claude_startup_timeout_task_for_gen(
        state,
        &stream_id,
        Some(stream_gen),
        &saw_startup_output,
        &startup_timed_out,
        Duration::from_secs(resolve_startup_output_timeout_secs()),
    );
    spawn_claude_output_task_with_limit_and_gen_dyn(
        state,
        emitter,
        stream_id.clone(),
        Some(stream_gen),
        Box::new(stdout),
        Box::new(stderr),
        saw_startup_output,
        startup_timed_out,
        Arc::clone(&suppress_done),
        CLAUDE_STDOUT_LIMIT_BYTES,
    );

    let stdin_res = write_claude_stdin_bounded(&mut stdin, &stdin_payload).await;
    drop(stdin);
    if let Err((phase, io_err)) = stdin_res {
        return Err(claude_io::cleanup_claude_stdin_failure(
            state,
            &stream_id,
            stream_gen,
            &suppress_done,
            &debug_spec,
            phase,
            io_err,
        )
        .await);
    }

    Ok(())
}

async fn do_claude_cli_spawn_dyn(
    state: &ClaudeCliState,
    emitter: Arc<dyn CliEmitterDyn>,
    params: ClaudeCliSpawnParams,
) -> Result<(), String> {
    crate::commands::safe_http::require_air_gap_disabled("claude-cli")?;
    // Build the turn list first (pure CPU): fast-fails empty/system-only requests before
    // binary lookup or blocking filesystem work, and folds system prompts into the first
    // user turn for compatibility across claude CLI versions.
    let (turns, input_mode) = build_claude_cli_turns(&params.messages)?;
    let claude = find_claude_command().await?;
    do_claude_cli_spawn_with_binary_dyn(state, emitter, params, turns, input_mode, claude).await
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

const CLAUDE_STDIN_WRITE_TIMEOUT: Duration = Duration::from_secs(30);
const CLAUDE_EXIT_GRACE_TIMEOUT: Duration = Duration::from_secs(3);
const CLAUDE_MAX_SINGLE_LINE_BYTES: usize = 16 * 1024 * 1024;

fn encode_claude_cli_stdin_payload(
    input_mode: &ClaudeCliInputMode,
    turns: &[(String, Vec<serde_json::Value>)],
) -> Result<Vec<u8>, String> {
    match input_mode {
        ClaudeCliInputMode::StreamJson => {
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
                    .ctx("Failed to serialize claude stream-json turn")?;
                payload.push(b'\n');
            }
            Ok(payload)
        }
        ClaudeCliInputMode::TextStdin(prompt) => Ok(prompt.as_bytes().to_vec()),
    }
}

async fn write_claude_stdin_bounded(
    stdin: &mut (dyn tokio::io::AsyncWrite + Unpin + Send),
    payload: &[u8],
) -> Result<(), (&'static str, std::io::Error)> {
    match tokio::time::timeout(CLAUDE_STDIN_WRITE_TIMEOUT, stdin.write_all(payload)).await {
        Ok(Ok(())) => {}
        Ok(Err(err)) => return Err(("write to claude stdin", err)),
        Err(_) => {
            return Err((
                "write to claude stdin",
                std::io::Error::new(std::io::ErrorKind::TimedOut, "stdin write timed out"),
            ));
        }
    }
    match tokio::time::timeout(CLAUDE_STDIN_WRITE_TIMEOUT, stdin.flush()).await {
        Ok(Ok(())) => Ok(()),
        Ok(Err(err)) => Err(("flush claude stdin", err)),
        Err(_) => Err((
            "flush claude stdin",
            std::io::Error::new(std::io::ErrorKind::TimedOut, "stdin flush timed out"),
        )),
    }
}

fn spawn_claude_startup_timeout_task_for_gen(
    state: &ClaudeCliState,
    stream_id: &str,
    expected_gen: Option<u64>,
    saw_startup_output: &Arc<AtomicBool>,
    startup_timed_out: &Arc<AtomicBool>,
    timeout: Duration,
) {
    let timeout_children = Arc::clone(&state.children);
    let timeout_jobs = Arc::clone(&state.jobs);
    let timeout_gens = Arc::clone(&state.generations);
    let timeout_tasks = Arc::clone(&state.timeout_tasks);
    let timeout_stream_id = stream_id.to_string();
    let saw_output_for_timeout = Arc::clone(saw_startup_output);
    let timeout_flag = Arc::clone(startup_timed_out);

    let handle = tokio::spawn(async move {
        tokio::time::sleep(timeout).await;
        if saw_output_for_timeout.load(Ordering::SeqCst) {
            return;
        }
        if let Some(want_gen) = expected_gen {
            let mut gens = timeout_gens.lock().await;
            if gens.get(&timeout_stream_id).copied() != Some(want_gen) {
                return;
            }
            gens.remove(&timeout_stream_id);
        }
        let _ = timeout_tasks.lock().await.remove(&timeout_stream_id);
        if let Some(mut running) = timeout_children.lock().await.remove(&timeout_stream_id) {
            timeout_flag.store(true, Ordering::SeqCst);
            let tree = { timeout_jobs.lock().await.remove(&timeout_stream_id) };
            if let Some(tree) = tree {
                tree.terminate_async().await;
            }
            let _ = running.child.start_kill();
        }
    });
    let abort_handle = handle.abort_handle();
    if let Ok(mut map) = state.timeout_tasks.try_lock() {
        if let Some(prev) = map.insert(stream_id.to_string(), abort_handle) {
            prev.abort();
        }
    } else {
        let tasks_ref = Arc::clone(&state.timeout_tasks);
        let sid = stream_id.to_string();
        tokio::spawn(async move {
            let mut map = tasks_ref.lock().await;
            if let Some(prev) = map.insert(sid, abort_handle) {
                prev.abort();
            }
        });
    }
}

#[cfg(test)]
fn spawn_claude_startup_timeout_task_with_duration(
    state: &ClaudeCliState,
    stream_id: &str,
    saw_startup_output: &Arc<AtomicBool>,
    startup_timed_out: &Arc<AtomicBool>,
    timeout: Duration,
) {
    spawn_claude_startup_timeout_task_for_gen(
        state,
        stream_id,
        None,
        saw_startup_output,
        startup_timed_out,
        timeout,
    );
}

#[cfg(test)]
fn spawn_claude_startup_timeout_task(
    state: &ClaudeCliState,
    stream_id: &str,
    saw_startup_output: &Arc<AtomicBool>,
    startup_timed_out: &Arc<AtomicBool>,
) {
    let startup_timeout_secs = resolve_startup_output_timeout_secs();
    spawn_claude_startup_timeout_task_with_duration(
        state,
        stream_id,
        saw_startup_output,
        startup_timed_out,
        Duration::from_secs(startup_timeout_secs),
    );
}

fn emit_claude_cli_done_dyn(
    emitter_task: &dyn CliEmitterDyn,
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
        let timeout_secs = resolve_startup_output_timeout_secs();
        stderr_text.push_str(&format!(
            "Claude Code CLI produced no output within {timeout_secs} seconds (process stuck before first byte; MCP is disabled by Niko Buddy so this is not an MCP-bootstrap hang). The transport will retry with backoff; if this persists, switch provider in Settings (e.g. to Codex), or set QMAI_CLAUDE_STARTUP_TIMEOUT_SECS for slow/portable/cold-start environments, or run `claude -p ... --verbose` in a terminal to inspect the environment."
        ));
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
    emitter_task.emit_done_dyn(stream_id_task, code, safe_stderr);
}

fn combine_io_errors(
    stdout_read_error: Option<String>,
    wait_error: Option<String>,
) -> Option<String> {
    match (stdout_read_error, wait_error) {
        (Some(a), Some(b)) => Some(format!("{a}; {b}")),
        (Some(a), None) => Some(a),
        (None, Some(b)) => Some(b),
        (None, None) => None,
    }
}

#[cfg(test)]
#[allow(clippy::too_many_arguments)]
fn spawn_claude_output_task_with_limit_dyn(
    state: &ClaudeCliState,
    emitter_task: Arc<dyn CliEmitterDyn>,
    stream_id_task: String,
    stdout: Box<dyn tokio::io::AsyncRead + Unpin + Send>,
    stderr: Box<dyn tokio::io::AsyncRead + Unpin + Send>,
    saw_startup_output: Arc<AtomicBool>,
    startup_timed_out: Arc<AtomicBool>,
    suppress_done: Arc<AtomicBool>,
    stdout_limit_bytes: usize,
) {
    spawn_claude_output_task_with_limit_and_gen_dyn(
        state,
        emitter_task,
        stream_id_task,
        None,
        stdout,
        stderr,
        saw_startup_output,
        startup_timed_out,
        suppress_done,
        stdout_limit_bytes,
    );
}

#[allow(clippy::too_many_arguments)]
fn spawn_claude_output_task_with_limit_and_gen_dyn(
    state: &ClaudeCliState,
    emitter_task: Arc<dyn CliEmitterDyn>,
    stream_id_task: String,
    expected_gen: Option<u64>,
    stdout: Box<dyn tokio::io::AsyncRead + Unpin + Send>,
    stderr: Box<dyn tokio::io::AsyncRead + Unpin + Send>,
    saw_startup_output: Arc<AtomicBool>,
    startup_timed_out: Arc<AtomicBool>,
    suppress_done: Arc<AtomicBool>,
    stdout_limit_bytes: usize,
) {
    let children = Arc::clone(&state.children);
    let jobs = Arc::clone(&state.jobs);
    let generations = Arc::clone(&state.generations);
    let timeout_tasks = Arc::clone(&state.timeout_tasks);

    tokio::spawn(async move {
        let mut reader = BufReader::new(stdout);
        let stderr_task = claude_io::spawn_claude_stderr_reader_task(
            stderr,
            Arc::clone(&saw_startup_output),
            stream_id_task.clone(),
            Arc::clone(&emitter_task),
        );

        let mut stdout_bytes: usize = 0;
        let mut stdout_overflowed = false;
        let max_line_bytes = stdout_limit_bytes.clamp(1024, CLAUDE_MAX_SINGLE_LINE_BYTES);
        // P1-10：24ms/8KB 聚合刷（控制标记行仍即时 emit，不经 batcher）。
        let mut batcher = EmitBatcher::new();

        let mut stdout_read_error: Option<String> = None;
        loop {
            let next_res = next_bounded_line_with_flush(
                &mut reader,
                max_line_bytes,
                &mut batcher,
                |flushed| {
                    emitter_task.emit_data_dyn(&stream_id_task, flushed);
                },
            )
            .await;
            match next_res {
                Ok(BoundedNextLine::Line(line)) => {
                    saw_startup_output.store(true, Ordering::SeqCst);
                    stdout_bytes = stdout_bytes.saturating_add(line.len() + 1);
                    if stdout_bytes >= stdout_limit_bytes {
                        stdout_overflowed = true;
                        let tail = batcher.take();
                        if !tail.is_empty() {
                            emitter_task.emit_data_dyn(&stream_id_task, tail);
                        }
                        emitter_task.emit_data_dyn(
                            &stream_id_task,
                            "{\"type\":\"stdout-buffer-overflow\"}".to_string(),
                        );
                        break;
                    }
                    batcher.push(&line);
                    if batcher.should_flush() {
                        emitter_task.emit_data_dyn(&stream_id_task, batcher.take());
                    }
                }
                Ok(BoundedNextLine::Oversized) => {
                    saw_startup_output.store(true, Ordering::SeqCst);
                    stdout_overflowed = true;
                    let tail = batcher.take();
                    if !tail.is_empty() {
                        emitter_task.emit_data_dyn(&stream_id_task, tail);
                    }
                    emitter_task.emit_data_dyn(
                        &stream_id_task,
                        "{\"type\":\"stdout-buffer-overflow\"}".to_string(),
                    );
                    break;
                }
                Ok(BoundedNextLine::Eof) => break,
                Err(e) => {
                    log::error!("[claude-cli stdout] read error: {e}");
                    stdout_read_error = Some(format!("stdout-read-error: {e}"));
                    break;
                }
            }
        }
        // 尾刷：EOF/出错时把窗口残余一次发出，done 事件前不丢行。
        let tail = batcher.take();
        if !tail.is_empty() && !suppress_done.load(Ordering::SeqCst) {
            emitter_task.emit_data_dyn(&stream_id_task, tail);
        }

        let force_terminate = stdout_overflowed || startup_timed_out.load(Ordering::SeqCst);
        let should_reap = match expected_gen {
            Some(want_gen) => {
                let mut gens = generations.lock().await;
                if gens.get(&stream_id_task).copied() == Some(want_gen) {
                    gens.remove(&stream_id_task);
                    true
                } else {
                    false
                }
            }
            None => true,
        };
        let (exit_code, wait_error) = if should_reap {
            if let Some(abort) = timeout_tasks.lock().await.remove(&stream_id_task) {
                abort.abort();
            }
            reap_claude_child_and_tree(&jobs, &children, &stream_id_task, force_terminate).await
        } else {
            (None, None)
        };

        let io_error = combine_io_errors(stdout_read_error, wait_error);

        let stderr_text = stderr_task.await.unwrap_or_default();
        if suppress_done.load(Ordering::SeqCst) {
            return;
        }
        emit_claude_cli_done_dyn(
            &*emitter_task,
            &stream_id_task,
            stderr_text,
            &startup_timed_out,
            stdout_overflowed,
            exit_code,
            io_error.as_deref(),
        );
    });
}

fn finish_claude_wait_result(
    res: std::io::Result<std::process::ExitStatus>,
    log_label: &str,
) -> (Option<i32>, Option<String>) {
    match res {
        Ok(status) => (status.code(), None),
        Err(e) => {
            log::error!("[claude-cli wait] {log_label}: {e}");
            (None, Some(format!("process-wait-error: {e}")))
        }
    }
}

async fn terminate_and_wait_claude_child(
    tree: Option<ProcessTree>,
    child: &mut Child,
    log_label: &str,
) -> (Option<i32>, Option<String>) {
    if let Some(tree) = tree {
        tree.terminate_async().await;
    }
    let _ = child.start_kill();
    finish_claude_wait_result(child.wait().await, log_label)
}

async fn reap_claude_child_and_tree_with_grace(
    jobs: &Arc<Mutex<HashMap<String, ProcessTree>>>,
    children: &Arc<Mutex<HashMap<String, RunningClaudeCli>>>,
    stream_id: &str,
    force_terminate: bool,
    grace_timeout: Duration,
) -> (Option<i32>, Option<String>) {
    let tree = { jobs.lock().await.remove(stream_id) };
    let child_opt = children.lock().await.remove(stream_id);
    let Some(mut running) = child_opt else {
        if let Some(tree) = tree {
            tree.terminate_async().await;
        }
        return (None, None);
    };
    if force_terminate {
        if let Ok(Some(status)) = running.child.try_wait() {
            if let Some(tree) = tree {
                tree.terminate_async().await;
            }
            return (status.code(), None);
        }
        return terminate_and_wait_claude_child(tree, &mut running.child, "error").await;
    }
    match tokio::time::timeout(grace_timeout, running.child.wait()).await {
        Ok(res) => {
            if let Some(tree) = tree {
                tree.terminate_async().await;
            }
            finish_claude_wait_result(res, "error")
        }
        Err(_) => {
            terminate_and_wait_claude_child(tree, &mut running.child, "error after grace kill")
                .await
        }
    }
}

async fn reap_claude_child_and_tree(
    jobs: &Arc<Mutex<HashMap<String, ProcessTree>>>,
    children: &Arc<Mutex<HashMap<String, RunningClaudeCli>>>,
    stream_id: &str,
    force_terminate: bool,
) -> (Option<i32>, Option<String>) {
    reap_claude_child_and_tree_with_grace(
        jobs,
        children,
        stream_id,
        force_terminate,
        CLAUDE_EXIT_GRACE_TIMEOUT,
    )
    .await
}

#[allow(clippy::too_many_arguments)]
async fn claude_cli_spawn_inner(
    state: &ClaudeCliState,
    emitter: Arc<dyn CliEmitterDyn>,
    stream_id: String,
    model: String,
    messages: Vec<ClaudeMessage>,
    isolate_local_config: bool,
    json_schema: Option<serde_json::Value>,
    retry_attempt: Option<u32>,
) -> Result<(), String> {
    crate::app_lock::require_unlocked_async().await?;
    let enforced_isolate = enforce_ipc_claude_isolation(isolate_local_config);
    do_claude_cli_spawn_dyn(
        state,
        emitter,
        ClaudeCliSpawnParams {
            stream_id,
            model,
            messages,
            isolate_local_config: enforced_isolate,
            json_schema,
            retry_attempt: retry_attempt.unwrap_or(0),
        },
    )
    .await
}

// Tauri IPC commands require flat argument signatures matching frontend invoke payloads.
#[allow(clippy::too_many_arguments)]
#[tauri::command]
pub async fn claude_cli_spawn<R: tauri::Runtime>(
    app: AppHandle<R>,
    state: State<'_, ClaudeCliState>,
    stream_id: String,
    model: String,
    messages: Vec<ClaudeMessage>,
    isolate_local_config: bool,
    json_schema: Option<serde_json::Value>,
    retry_attempt: Option<u32>,
) -> Result<(), String> {
    crate::panic_guard::run_guarded_async("claude_cli_spawn", async move {
        let emitter: Arc<dyn CliEmitterDyn> = Arc::new(TauriCliEmitter::new(app));
        claude_cli_spawn_inner(
            &state,
            emitter,
            stream_id,
            model,
            messages,
            isolate_local_config,
            json_schema,
            retry_attempt,
        )
        .await
    })
    .await
}

impl ClaudeCliState {
    /// 应用退出时的同步急停：非阻塞 `try_lock` 终止整棵进程树、取消超时任务并强杀子进程。
    pub fn stop_sync(&self) {
        if let Ok(mut tasks) = self.timeout_tasks.try_lock() {
            for (_, abort) in tasks.drain() {
                abort.abort();
            }
        }
        if let Ok(mut gens) = self.generations.try_lock() {
            gens.clear();
        }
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
    let _ = state.generations.lock().await.remove(stream_id);
    if let Some(abort) = state.timeout_tasks.lock().await.remove(stream_id) {
        abort.abort();
    }
    let tree = { state.jobs.lock().await.remove(stream_id) };
    if let Some(tree) = tree {
        tree.terminate_async().await;
    }
    if let Some(mut running) = state.children.lock().await.remove(stream_id) {
        let _ = running.child.start_kill();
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

/// Graceful terminate of a running child (Unix SIGTERM with PID-recycling guard; Windows defers to kill).
pub async fn do_claude_cli_terminate(
    state: &ClaudeCliState,
    stream_id: &str,
) -> Result<(), String> {
    #[cfg(unix)]
    const SIGTERM: i32 = 15;
    let mut guard = state.children.lock().await;
    if let Some(running) = guard.get_mut(stream_id) {
        #[cfg(unix)]
        {
            extern "C" {
                fn kill(pid: i32, sig: i32) -> i32;
            }
            let already_exited = running
                .child
                .try_wait()
                .map(|s| s.is_some())
                .unwrap_or(false);
            if !already_exited {
                if let Some(pid) = running.child.id() {
                    let _ = unsafe { kill(pid as i32, SIGTERM) };
                }
            }
        }
        #[cfg(not(unix))]
        {
            let _ = running;
        }
    }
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
#[path = "claude_cli_tests.rs"]
mod tests;

#[cfg(test)]
use tests::{
    do_claude_cli_spawn, do_claude_cli_spawn_with_binary, spawn_claude_output_task_with_limit,
    write_claude_cli_stdin_with,
};

#[cfg(all(test, unix))]
use tests::write_claude_cli_stdin;

#[cfg(test)]
#[path = "claude_cli_w3c2_tests.rs"]
mod w3c2_tests;

#[cfg(test)]
#[path = "claude_cli_w3c3_tests.rs"]
mod w3c3_tests;

#[cfg(test)]
#[path = "claude_cli_w3c5_tests.rs"]
mod w3c5_tests;
