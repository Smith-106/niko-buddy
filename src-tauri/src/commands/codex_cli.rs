//! Codex CLI subprocess transport.
//!
//! This mirrors the Claude Code CLI transport, but treats `codex` as a
//! local completion engine via `codex exec --json`. The webview can only
//! spawn this fixed command; it cannot execute arbitrary shell commands.

use std::collections::HashMap;
use std::process::Stdio;
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc,
};
use std::time::Duration;

use serde::Serialize;
use tauri::{AppHandle, Emitter, State};
use tokio::io::{AsyncWriteExt, BufReader};
use tokio::process::{Child, Command};

use super::process_tree::{self, ProcessTree};
use tokio::sync::Mutex;

use super::cli_emit::{next_bounded_line_with_flush, BoundedNextLine, EmitBatcher};
use super::cli_resolver::{child_path_env, find_cli_command};
use super::local_cli_config::{
    apply_local_cli_environment, cli_gate_target, ensure_cli_workspace_dir,
    read_codex_local_config, resolve_home_dir, LocalCliConfigInfo,
};
use crate::err_ctx::{OptionCtxExt, ResultCtxExt};

// ── Event emitter abstraction ─────────────────────────────────────
// Allows both Tauri (app.emit) and the standalone server (broadcast
// channel) to share the same spawn logic.

/// Abstraction over "emit a data line" and "emit a done signal" for codex CLI.
pub trait CodexEmitter: Clone + Send + Sync + 'static {
    fn emit_data(&self, stream_id: &str, data: String);
    fn emit_done(&self, stream_id: &str, code: Option<i32>, stderr: String, stdout: String);
}

/// Object-safe internal emitter trait so spawn/output tasks are non-generic
/// (avoids monomorphizing large async state machines per emitter type).
trait CodexEmitterDyn: Send + Sync + 'static {
    fn emit_data_dyn(&self, stream_id: &str, data: String);
    fn emit_done_dyn(&self, stream_id: &str, code: Option<i32>, stderr: String, stdout: String);
}

impl<T: CodexEmitter> CodexEmitterDyn for T {
    fn emit_data_dyn(&self, stream_id: &str, data: String) {
        self.emit_data(stream_id, data);
    }

    fn emit_done_dyn(&self, stream_id: &str, code: Option<i32>, stderr: String, stdout: String) {
        self.emit_done(stream_id, code, stderr, stdout);
    }
}

type BoxedAsyncRead = Box<dyn tokio::io::AsyncRead + Unpin + Send>;

/// Tauri-based emitter that forwards to `app.emit()`.
pub struct TauriCodexEmitter<R: tauri::Runtime = tauri::Wry> {
    app: AppHandle<R>,
}

impl<R: tauri::Runtime> Clone for TauriCodexEmitter<R> {
    fn clone(&self) -> Self {
        Self {
            app: self.app.clone(),
        }
    }
}

impl<R: tauri::Runtime> TauriCodexEmitter<R> {
    pub fn new(app: AppHandle<R>) -> Self {
        Self { app }
    }
}

impl<R: tauri::Runtime> CodexEmitter for TauriCodexEmitter<R> {
    fn emit_data(&self, stream_id: &str, data: String) {
        let topic = format!("codex-cli:{stream_id}");
        let _ = self.app.emit(&topic, data);
    }

    fn emit_done(&self, stream_id: &str, code: Option<i32>, stderr: String, stdout: String) {
        let done_topic = format!("codex-cli:{stream_id}:done");
        let _ = self.app.emit(
            &done_topic,
            serde_json::json!({
                "code": code,
                "stderr": stderr,
                "stdout": stdout,
            }),
        );
    }
}

static NEXT_CODEX_STREAM_GEN: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);
const CODEX_MAX_STDERR_LINE_BYTES: usize = 64 * 1024;

#[derive(Default)]
pub struct CodexCliState {
    children: Arc<Mutex<HashMap<String, Child>>>,
    /// R5：每个 stream 的进程树守卫（Windows JobObject）；drop 即连带销毁后代。
    jobs: Arc<Mutex<HashMap<String, ProcessTree>>>,
    /// #138.3: 代际令牌，防止同 stream_id 重入时旧超时/收尾误杀新进程。
    generations: Arc<Mutex<HashMap<String, u64>>>,
    /// #138.3: 后台超时任务句柄，子进程正常退出或被 kill 时立刻 abort。
    timeout_tasks: Arc<Mutex<HashMap<String, tokio::task::AbortHandle>>>,
}

#[derive(Serialize)]
pub struct DetectResult {
    installed: bool,
    version: Option<String>,
    path: Option<String>,
    model: Option<String>,
    error: Option<String>,
}

const DEFAULT_CODEX_SPAWN_TIMEOUT_MINUTES: u64 = 10;
const MIN_CODEX_SPAWN_TIMEOUT_MINUTES: u64 = 1;
const MAX_CODEX_SPAWN_TIMEOUT_MINUTES: u64 = 240;
const STDERR_LIMIT_BYTES: usize = 1024 * 1024;
// F-001 (ANL-010): raised from 1MB to 64MB to match the Claude Code CLI
// bounded-buffer cap (claude_cli.rs CLAUDE_STDOUT_LIMIT_BYTES). The prior 1MB
// cap was a pipe-buffer-deadlock risk for long-form Codex responses: once the
// accumulated stdout crosses the cap the transport stops forwarding and the
// caller sees a truncated/empty response (the S2 Chapter-12 stall root cause
// for the Claude path, which the same fix addresses). stderr stays at 1MB
// (diagnostic-only, never the response channel).
const STDOUT_LIMIT_BYTES: usize = 64 * 1024 * 1024;

fn append_capped_line(collected: &mut String, line: &str, limit_bytes: usize) {
    if collected.len() >= limit_bytes {
        return;
    }
    for ch in line.chars() {
        if collected.len() + ch.len_utf8() > limit_bytes {
            break;
        }
        collected.push(ch);
    }
    if collected.len() < limit_bytes {
        collected.push('\n');
    }
}

async fn find_codex_command() -> Result<std::path::PathBuf, String> {
    find_cli_command("codex", &["codex.exe", "codex.cmd"]).await
}

fn suppress_windows_console(_cmd: &mut Command) {
    #[cfg(windows)]
    {
        const CREATE_NO_WINDOW: u32 = 0x08000000;
        _cmd.creation_flags(CREATE_NO_WINDOW);
    }
}

fn isolate_llm_api_key_env(cmd: &mut Command) {
    for key in [
        "OPENAI_API_KEY",
        "ANTHROPIC_API_KEY",
        "OPENAI_BASE_URL",
        "OPENAI_API_BASE",
        "ANTHROPIC_BASE_URL",
    ] {
        cmd.env_remove(key);
    }
}

type BuildCodexCommandFn =
    fn(&std::path::Path, &[String], Option<&std::path::Path>) -> Result<Command, String>;

async fn probe_codex_version_with_timeout(
    path: &std::path::Path,
    model: Option<String>,
    timeout: Duration,
) -> DetectResult {
    probe_codex_version_with_builder(
        path,
        model,
        timeout,
        None,
        super::cli_resolver::build_safe_cli_command,
    )
    .await
}

async fn probe_codex_version_with_builder(
    path: &std::path::Path,
    model: Option<String>,
    timeout: Duration,
    path_env_override: Option<String>,
    build_cmd: BuildCodexCommandFn,
) -> DetectResult {
    let path_str = path.to_string_lossy().to_string();
    let mut cmd = match build_cmd(path, &["--version".to_string()], None) {
        Ok(cmd) => cmd,
        Err(error) => {
            return DetectResult {
                installed: false,
                version: None,
                path: Some(path_str),
                model,
                error: Some(error),
            };
        }
    };
    suppress_windows_console(&mut cmd);
    apply_local_cli_environment(&mut cmd);
    if let Some(path_env) = path_env_override {
        cmd.env("PATH", path_env);
    } else if let Some(path_env) = child_path_env().await {
        cmd.env("PATH", path_env);
    }
    cmd.kill_on_drop(true);
    let output = tokio::time::timeout(timeout, cmd.output()).await;

    match output {
        Ok(Ok(out)) if out.status.success() => {
            let stdout = String::from_utf8_lossy(&out.stdout).trim().to_string();
            DetectResult {
                installed: true,
                version: Some(stdout),
                path: Some(path_str),
                model,
                error: None,
            }
        }
        Ok(Ok(out)) => {
            let stderr = super::antigravity_acp::redact_sensitive_text(
                String::from_utf8_lossy(&out.stderr).trim(),
            );
            DetectResult {
                installed: false,
                version: None,
                path: Some(path_str),
                model,
                error: Some(if stderr.is_empty() {
                    format!("`codex --version` exited with {}", out.status)
                } else {
                    stderr
                }),
            }
        }
        Ok(Err(e)) => DetectResult {
            installed: false,
            version: None,
            path: Some(path_str),
            model,
            error: Some(format!("Failed to spawn `codex`: {e}")),
        },
        Err(_) => DetectResult {
            installed: false,
            version: None,
            path: Some(path_str),
            model,
            error: Some(format!(
                "`codex --version` timed out after {}s",
                timeout.as_secs()
            )),
        },
    }
}

async fn do_codex_cli_detect_from(
    local_config: LocalCliConfigInfo,
    find_res: Result<std::path::PathBuf, String>,
    timeout: Duration,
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
    probe_codex_version_with_timeout(&path, local_config.model, timeout).await
}

/// Detect whether `codex` is installed on PATH.
///
/// Shared implementation used by both the Tauri command and the server handler.
pub async fn do_codex_cli_detect() -> Result<DetectResult, String> {
    let local_config = tokio::task::spawn_blocking(read_current_codex_local_config)
        .await
        .unwrap_or_default();
    let find_res = find_codex_command().await;
    Ok(do_codex_cli_detect_from(local_config, find_res, Duration::from_secs(3)).await)
}

#[tauri::command]
pub async fn codex_cli_detect() -> Result<DetectResult, String> {
    crate::panic_guard::run_guarded_async("codex_cli_detect", async move {
        crate::app_lock::require_unlocked_async().await?;
        do_codex_cli_detect().await
    })
    .await
}

fn configure_piped_isolated_cmd(cmd: &mut Command) {
    cmd.stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    process_tree::configure_isolated_process_group(cmd.as_std_mut());
}

async fn do_codex_cli_spawn_dyn(
    state: &CodexCliState,
    emitter: Arc<dyn CodexEmitterDyn>,
    stream_id: String,
    model: String,
    prompt: String,
    isolate_local_config: bool,
    timeout_minutes: Option<u64>,
) -> Result<(), String> {
    crate::commands::safe_http::require_air_gap_disabled("codex-cli")?;
    if prompt.trim().is_empty() {
        return Err("No prompt to send to codex CLI".to_string());
    }

    let codex = find_codex_command().await?;
    do_codex_cli_spawn_with_bin(
        state,
        emitter,
        stream_id,
        model,
        prompt,
        isolate_local_config,
        timeout_minutes,
        codex,
    )
    .await
}

fn take_codex_child_pipes(
    child: &mut tokio::process::Child,
) -> Result<
    (
        tokio::process::ChildStdin,
        tokio::process::ChildStdout,
        tokio::process::ChildStderr,
    ),
    String,
> {
    let stdin = child.stdin.take().ok_or_msg("Missing stdin handle")?;
    let stdout = child.stdout.take().ok_or_msg("Missing stdout handle")?;
    let stderr = child.stderr.take().ok_or_msg("Missing stderr handle")?;
    Ok((stdin, stdout, stderr))
}

async fn write_codex_cli_stdin_to(
    stdin: &mut (dyn tokio::io::AsyncWrite + Unpin + Send),
    prompt: &str,
) -> Result<(), String> {
    stdin
        .write_all(prompt.as_bytes())
        .await
        .ctx("Failed to write to codex stdin")?;
    stdin.flush().await.ctx("Failed to flush codex stdin")
}

async fn write_codex_cli_stdin(
    stdin: &mut tokio::process::ChildStdin,
    prompt: &str,
) -> Result<(), String> {
    write_codex_cli_stdin_to(stdin, prompt).await
}

#[allow(clippy::too_many_arguments)]
async fn do_codex_cli_spawn_with_bin(
    state: &CodexCliState,
    emitter: Arc<dyn CodexEmitterDyn>,
    stream_id: String,
    model: String,
    prompt: String,
    isolate_local_config: bool,
    timeout_minutes: Option<u64>,
    codex: std::path::PathBuf,
) -> Result<(), String> {
    if prompt.trim().is_empty() {
        return Err("No prompt to send to codex CLI".to_string());
    }
    let path_env = child_path_env().await;

    // F-001：与 claude CLI 同一条外部进程边界。
    // 将工作目录创建、gate 授权、参数构造与 shim 解析合并进单次 spawn_blocking，避免阻塞 Tokio Worker。
    let (mut cmd, prompt) =
        crate::panic_guard::run_guarded_blocking("codex_cli_prepare_launch", move || {
            let working_dir = ensure_cli_workspace_dir()?;
            let cli_target = codex_gate_target(&model, &prompt, isolate_local_config);
            let gate = crate::agent_gate::gate_authorize(
                "runCommand",
                &cli_target,
                crate::agent_gate::GateActor::Cli,
            );
            if !gate.may_proceed() {
                return Err(crate::agent_gate::gate_error(&gate));
            }
            let codex_args = build_codex_cli_args(&model, isolate_local_config)?;
            let mut cmd = super::cli_resolver::build_safe_cli_command(
                &codex,
                &codex_args,
                Some(working_dir.as_path()),
            )?;
            suppress_windows_console(&mut cmd);
            apply_local_cli_environment(&mut cmd);
            // Dedicated app-owned cwd instead of the app's inherited one (install dir, `/`,
            // or the repo in dev), which the CLI would otherwise treat as its workspace.
            cmd.current_dir(&working_dir);
            if let Some(path_env) = path_env {
                cmd.env("PATH", path_env);
            }
            if isolate_local_config {
                isolate_llm_api_key_env(&mut cmd);
            }
            configure_piped_isolated_cmd(&mut cmd);
            Ok::<_, String>((cmd, prompt))
        })
        .await?;

    let mut child = cmd.spawn().ctx("Failed to spawn codex")?;

    let (mut stdin, stdout, stderr) = take_codex_child_pipes(&mut child)?;

    // RS-02: 先挂进程树、注册代际与 child 与启动 stdout/stderr 消费者，再写 stdin。
    let stream_gen = NEXT_CODEX_STREAM_GEN.fetch_add(1, Ordering::Relaxed);
    {
        state
            .generations
            .lock()
            .await
            .insert(stream_id.clone(), stream_gen);
    }
    if let Some(prev_abort) = state.timeout_tasks.lock().await.remove(&stream_id) {
        prev_abort.abort();
    }
    if let Some(tree) = child.id().and_then(process_tree::attach_pid) {
        state.jobs.lock().await.insert(stream_id.clone(), tree);
    }
    state.children.lock().await.insert(stream_id.clone(), child);

    let timed_out = Arc::new(AtomicBool::new(false));
    let suppress_done = Arc::new(AtomicBool::new(false));
    let timeout_minutes = codex_spawn_timeout_minutes(timeout_minutes);
    spawn_codex_timeout_task_for_gen(
        state,
        &stream_id,
        Some(stream_gen),
        timeout_minutes,
        &timed_out,
    );
    spawn_codex_output_task_with_limits_and_gen(
        state,
        emitter,
        stream_id.clone(),
        Some(stream_gen),
        Box::new(stdout),
        Box::new(stderr),
        timed_out,
        Arc::clone(&suppress_done),
        timeout_minutes,
        STDOUT_LIMIT_BYTES,
        STDERR_LIMIT_BYTES,
    );

    let write_res = tokio::time::timeout(
        Duration::from_secs(30),
        write_codex_cli_stdin(&mut stdin, &prompt),
    )
    .await;
    drop(stdin);
    match write_res {
        Ok(Ok(())) => Ok(()),
        Ok(Err(err)) => {
            suppress_done.store(true, Ordering::SeqCst);
            cleanup_codex_spawn_failure_for_gen(state, &stream_id, stream_gen).await;
            Err(err)
        }
        Err(_) => {
            suppress_done.store(true, Ordering::SeqCst);
            cleanup_codex_spawn_failure_for_gen(state, &stream_id, stream_gen).await;
            Err("Failed to write to codex stdin: timed out".to_string())
        }
    }
}

#[cfg(test)]
async fn cleanup_codex_spawn_failure(state: &CodexCliState, stream_id: &str) {
    let _ = state.generations.lock().await.remove(stream_id);
    if let Some(abort) = state.timeout_tasks.lock().await.remove(stream_id) {
        abort.abort();
    }
    let tree = { state.jobs.lock().await.remove(stream_id) };
    if let Some(tree) = tree {
        tree.terminate_async().await;
    }
    if let Some(mut child) = state.children.lock().await.remove(stream_id) {
        let _ = child.start_kill();
        let _ = child.wait().await;
    }
}

async fn cleanup_codex_spawn_failure_for_gen(
    state: &CodexCliState,
    stream_id: &str,
    expected_gen: u64,
) {
    let matches = {
        let mut gens = state.generations.lock().await;
        if gens.get(stream_id).copied() == Some(expected_gen) {
            gens.remove(stream_id);
            true
        } else {
            false
        }
    };
    if !matches {
        return;
    }
    if let Some(abort) = state.timeout_tasks.lock().await.remove(stream_id) {
        abort.abort();
    }
    let tree = { state.jobs.lock().await.remove(stream_id) };
    if let Some(tree) = tree {
        tree.terminate_async().await;
    }
    if let Some(mut child) = state.children.lock().await.remove(stream_id) {
        let _ = child.start_kill();
        let _ = child.wait().await;
    }
}

fn spawn_codex_timeout_task_for_gen(
    state: &CodexCliState,
    stream_id: &str,
    expected_gen: Option<u64>,
    timeout_minutes: u64,
    timed_out: &Arc<AtomicBool>,
) {
    let timeout_children = Arc::clone(&state.children);
    let timeout_jobs = Arc::clone(&state.jobs);
    let timeout_gens = Arc::clone(&state.generations);
    let timeout_tasks = Arc::clone(&state.timeout_tasks);
    let timeout_flag = Arc::clone(timed_out);
    let timeout_stream_id = stream_id.to_string();
    let timeout_duration = Duration::from_secs(timeout_minutes * 60);

    let handle = tokio::spawn(async move {
        tokio::time::sleep(timeout_duration).await;
        if let Some(want_gen) = expected_gen {
            let mut gens = timeout_gens.lock().await;
            if gens.get(&timeout_stream_id).copied() != Some(want_gen) {
                return;
            }
            gens.remove(&timeout_stream_id);
        }
        let _ = timeout_tasks.lock().await.remove(&timeout_stream_id);
        if let Some(mut child) = timeout_children.lock().await.remove(&timeout_stream_id) {
            timeout_flag.store(true, Ordering::SeqCst);
            let tree = { timeout_jobs.lock().await.remove(&timeout_stream_id) };
            if let Some(tree) = tree {
                tree.terminate_async().await;
            }
            let _ = child.start_kill();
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
fn spawn_codex_timeout_task(
    state: &CodexCliState,
    stream_id: &str,
    timeout_minutes: u64,
    timed_out: &Arc<AtomicBool>,
) {
    spawn_codex_timeout_task_for_gen(state, stream_id, None, timeout_minutes, timed_out);
}

const CODEX_EXIT_GRACE_TIMEOUT: Duration = Duration::from_secs(3);

fn finish_codex_wait_result(
    res: std::io::Result<std::process::ExitStatus>,
    log_label: &str,
) -> (Option<i32>, Option<String>) {
    match res {
        Ok(status) => (status.code(), None),
        Err(e) => {
            log::error!("[codex-cli wait] {log_label}: {e}");
            (None, Some(format!("process-wait-error: {e}")))
        }
    }
}

async fn terminate_and_wait_codex_child(
    tree: Option<ProcessTree>,
    child: &mut Child,
    log_label: &str,
) -> (Option<i32>, Option<String>) {
    if let Some(tree) = tree {
        tree.terminate_async().await;
    }
    let _ = child.start_kill();
    finish_codex_wait_result(child.wait().await, log_label)
}

async fn reap_codex_child_and_tree_with_grace(
    jobs: &Arc<Mutex<HashMap<String, ProcessTree>>>,
    children: &Arc<Mutex<HashMap<String, Child>>>,
    stream_id: &str,
    force_terminate: bool,
    grace_timeout: Duration,
) -> (Option<i32>, Option<String>) {
    let tree = { jobs.lock().await.remove(stream_id) };
    let child_opt = children.lock().await.remove(stream_id);
    let Some(mut child) = child_opt else {
        if let Some(tree) = tree {
            tree.terminate_async().await;
        }
        return (None, None);
    };
    if force_terminate {
        return terminate_and_wait_codex_child(tree, &mut child, "error").await;
    }
    match tokio::time::timeout(grace_timeout, child.wait()).await {
        Ok(res) => {
            if let Some(tree) = tree {
                tree.terminate_async().await;
            }
            finish_codex_wait_result(res, "error")
        }
        Err(_) => terminate_and_wait_codex_child(tree, &mut child, "error after grace kill").await,
    }
}

async fn reap_codex_child_and_tree(
    jobs: &Arc<Mutex<HashMap<String, ProcessTree>>>,
    children: &Arc<Mutex<HashMap<String, Child>>>,
    stream_id: &str,
    force_terminate: bool,
) -> (Option<i32>, Option<String>) {
    reap_codex_child_and_tree_with_grace(
        jobs,
        children,
        stream_id,
        force_terminate,
        CODEX_EXIT_GRACE_TIMEOUT,
    )
    .await
}

const CODEX_MAX_SINGLE_LINE_BYTES: usize = 4 * 1024 * 1024;

#[cfg(test)]
#[allow(clippy::too_many_arguments)]
fn spawn_codex_output_task_with_limits_and_suppress(
    state: &CodexCliState,
    emitter_task: Arc<dyn CodexEmitterDyn>,
    stream_id_task: String,
    stdout: BoxedAsyncRead,
    stderr: BoxedAsyncRead,
    timed_out: Arc<AtomicBool>,
    suppress_done: Arc<AtomicBool>,
    timeout_minutes: u64,
    stdout_limit_bytes: usize,
    stderr_limit_bytes: usize,
) {
    spawn_codex_output_task_with_limits_and_gen(
        state,
        emitter_task,
        stream_id_task,
        None,
        stdout,
        stderr,
        timed_out,
        suppress_done,
        timeout_minutes,
        stdout_limit_bytes,
        stderr_limit_bytes,
    );
}

fn spawn_codex_stderr_reader_task(
    stderr: BoxedAsyncRead,
    stderr_limit_bytes: usize,
) -> tokio::task::JoinHandle<String> {
    tokio::spawn(async move {
        let mut stderr_reader = BufReader::new(stderr);
        let mut collected = String::new();
        loop {
            match super::cli_emit::read_bounded_line(
                &mut stderr_reader,
                CODEX_MAX_STDERR_LINE_BYTES,
            )
            .await
            {
                Ok(BoundedNextLine::Line(line)) => {
                    let safe_line = super::antigravity_acp::redact_sensitive_text(&line);
                    log::debug!("[codex-cli stderr] {safe_line}");
                    append_capped_line(&mut collected, &safe_line, stderr_limit_bytes);
                }
                Ok(BoundedNextLine::Oversized) => {
                    append_capped_line(
                        &mut collected,
                        "[stderr line truncated]",
                        stderr_limit_bytes,
                    );
                }
                Ok(BoundedNextLine::Eof) | Err(_) => break,
            }
        }
        collected
    })
}

#[allow(clippy::too_many_arguments)]
fn spawn_codex_output_task_with_limits_and_gen(
    state: &CodexCliState,
    emitter_task: Arc<dyn CodexEmitterDyn>,
    stream_id_task: String,
    expected_gen: Option<u64>,
    stdout: BoxedAsyncRead,
    stderr: BoxedAsyncRead,
    timed_out: Arc<AtomicBool>,
    suppress_done: Arc<AtomicBool>,
    timeout_minutes: u64,
    stdout_limit_bytes: usize,
    stderr_limit_bytes: usize,
) {
    let children = Arc::clone(&state.children);
    let jobs = Arc::clone(&state.jobs);
    let generations = Arc::clone(&state.generations);
    let timeout_tasks = Arc::clone(&state.timeout_tasks);
    tokio::spawn(async move {
        let mut reader = BufReader::new(stdout);
        let stderr_task = spawn_codex_stderr_reader_task(stderr, stderr_limit_bytes);

        let mut stdout_text = String::new();
        let max_line_bytes = stdout_limit_bytes.clamp(1024, CODEX_MAX_SINGLE_LINE_BYTES);
        let mut stdout_overflowed = false;
        // P1-10：24ms/8KB 聚合刷，多行并一次 emit（前端按行拆分）。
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
                    append_capped_line(&mut stdout_text, &line, stdout_limit_bytes);
                    batcher.push(&line);
                    if batcher.should_flush() {
                        emitter_task.emit_data_dyn(&stream_id_task, batcher.take());
                    }
                }
                Ok(BoundedNextLine::Oversized) => {
                    stdout_overflowed = true;
                    stdout_read_error = Some("stdout-line-too-long".to_string());
                    break;
                }
                Ok(BoundedNextLine::Eof) => break,
                Err(e) => {
                    log::error!("[codex-cli stdout] read error: {e}");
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

        // RS-01：正常 EOF 或读错时先优雅等待最多 3s 获取真实 exit code，仅显式超时或单行超限后立刻强杀进程树。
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
            reap_codex_child_and_tree(
                &jobs,
                &children,
                &stream_id_task,
                timed_out.load(Ordering::SeqCst) || stdout_overflowed,
            )
            .await
        } else {
            (None, None)
        };

        let mut stderr_text = stderr_task.await.unwrap_or_default();
        if suppress_done.load(Ordering::SeqCst) {
            return;
        }
        if timed_out.load(Ordering::SeqCst) {
            if !stderr_text.is_empty() {
                stderr_text.push('\n');
            }
            stderr_text.push_str(&format!(
                "Codex CLI timed out after {timeout_minutes} minutes."
            ));
        } else if stderr_text.len() >= stderr_limit_bytes {
            stderr_text.push_str("\n[stderr truncated]");
        }
        if stdout_overflowed || stdout_text.len() >= stdout_limit_bytes {
            stdout_text.push_str("\n[stdout truncated]");
        }

        // DEF-046: 显式上报 stdout 读取失败或 wait() 失败，避免前端把截断输出当成正常完成。
        let io_error = combine_io_errors(stdout_read_error, wait_error);
        if let Some(ref err_msg) = io_error {
            if !stderr_text.is_empty() {
                stderr_text.push('\n');
            }
            stderr_text.push_str(err_msg);
        }

        let code = if timed_out.load(Ordering::SeqCst) {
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
        emitter_task.emit_done_dyn(&stream_id_task, code, safe_stderr, stdout_text);
    });
}

async fn codex_cli_spawn_inner(
    state: &CodexCliState,
    emitter: Arc<dyn CodexEmitterDyn>,
    stream_id: String,
    model: String,
    prompt: String,
    isolate_local_config: bool,
    timeout_minutes: Option<u64>,
) -> Result<(), String> {
    crate::app_lock::require_unlocked_async().await?;
    // #138.3: 对齐 `claude_cli_launch::enforce_ipc_claude_isolation`，IPC 强制锁定 `isolate_local_config = true`。
    if !isolate_local_config {
        log::warn!("[codex-cli] IPC requested isolate_local_config=false; enforcing true");
    }
    do_codex_cli_spawn_dyn(
        state,
        emitter,
        stream_id,
        model,
        prompt,
        true,
        timeout_minutes,
    )
    .await
}

#[tauri::command]
pub async fn codex_cli_spawn<R: tauri::Runtime>(
    app: AppHandle<R>,
    state: State<'_, CodexCliState>,
    stream_id: String,
    model: String,
    prompt: String,
    isolate_local_config: bool,
    timeout_minutes: Option<u64>,
) -> Result<(), String> {
    crate::panic_guard::run_guarded_async("codex_cli_spawn", async move {
        let emitter: Arc<dyn CodexEmitterDyn> = Arc::new(TauriCodexEmitter::new(app));
        codex_cli_spawn_inner(
            &state,
            emitter,
            stream_id,
            model,
            prompt,
            isolate_local_config,
            timeout_minutes,
        )
        .await
    })
    .await
}

/// Gate target for one Codex spawn (see [`cli_gate_target`]): prompt + isolation flag.
fn codex_gate_target(model: &str, prompt: &str, isolate_local_config: bool) -> String {
    let isolate = format!("isolate={isolate_local_config}");
    cli_gate_target("codex", model, &[prompt.as_bytes(), isolate.as_bytes()])
}

fn codex_spawn_timeout_minutes(value: Option<u64>) -> u64 {
    value.unwrap_or(DEFAULT_CODEX_SPAWN_TIMEOUT_MINUTES).clamp(
        MIN_CODEX_SPAWN_TIMEOUT_MINUTES,
        MAX_CODEX_SPAWN_TIMEOUT_MINUTES,
    )
}

fn build_codex_cli_args(model: &str, isolate_local_config: bool) -> Result<Vec<String>, String> {
    let mut args = vec!["-a".to_string(), "never".to_string(), "exec".to_string()];

    if isolate_local_config {
        args.extend([
            "--ignore-user-config".to_string(),
            "--ignore-rules".to_string(),
        ]);
    }

    args.extend([
        "--json".to_string(),
        "--skip-git-repo-check".to_string(),
        "--sandbox".to_string(),
        "read-only".to_string(),
        "--ephemeral".to_string(),
    ]);
    if let Some(validated_model) = crate::commands::cli_resolver::validate_cli_model_name(model)? {
        args.extend(["--model".to_string(), validated_model]);
    }
    args.push("-".to_string());
    Ok(args)
}

fn read_current_codex_local_config() -> LocalCliConfigInfo {
    let home = resolve_home_dir();
    read_codex_local_config(home.as_deref())
}

/// Kill a running codex child registered under `stream_id`.
/// No-op if the id is unknown (e.g. the process already exited).
///
/// Shared implementation used by both the Tauri command and the server handler.
impl CodexCliState {
    /// 应用退出时的同步急停：非阻塞 `try_lock` 终止整棵进程树、取消超时任务并触发子进程强杀。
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
            for (_, mut child) in children.drain() {
                let _ = child.start_kill();
            }
        }
    }
}

pub async fn do_codex_cli_kill(state: &CodexCliState, stream_id: &str) -> Result<(), String> {
    let _ = state.generations.lock().await.remove(stream_id);
    if let Some(abort) = state.timeout_tasks.lock().await.remove(stream_id) {
        abort.abort();
    }
    // R5：先释放 jobs 异步锁再异步销毁整棵进程树，再杀直接子进程（覆盖 node/.cmd 启动器派生的孙进程）。
    let tree = { state.jobs.lock().await.remove(stream_id) };
    if let Some(tree) = tree {
        tree.terminate_async().await;
    }
    if let Some(mut child) = state.children.lock().await.remove(stream_id) {
        let _ = child.start_kill();
    }
    Ok(())
}

#[tauri::command]
pub async fn codex_cli_kill(
    state: State<'_, CodexCliState>,
    stream_id: String,
) -> Result<(), String> {
    crate::panic_guard::run_guarded_async("codex_cli_kill", async move {
        crate::app_lock::require_unlocked_async().await?;
        do_codex_cli_kill(&state, &stream_id).await
    })
    .await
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
#[path = "codex_cli_tests.rs"]
mod tests;

#[cfg(test)]
use tests::do_codex_cli_spawn;

#[cfg(all(test, unix))]
use tests::spawn_codex_output_task_with_limits;

#[cfg(test)]
#[path = "codex_cli_w3c2_tests.rs"]
mod w3c2_tests;

#[cfg(test)]
#[path = "codex_cli_w3c5_tests.rs"]
mod w3c5_tests;
