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
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, Command};

use super::process_tree::{self, ProcessTree};
use tokio::sync::Mutex;

use super::cli_emit::{next_line_with_flush, EmitBatcher};
use super::cli_resolver::{child_path_env, find_cli_command};
use super::local_cli_config::{
    apply_local_cli_environment, cli_gate_target, ensure_cli_workspace_dir,
    read_codex_local_config, resolve_home_dir, LocalCliConfigInfo,
};

// ── Event emitter abstraction ─────────────────────────────────────
// Allows both Tauri (app.emit) and the standalone server (broadcast
// channel) to share the same spawn logic.

/// Abstraction over "emit a data line" and "emit a done signal" for codex CLI.
pub trait CodexEmitter: Clone + Send + Sync + 'static {
    fn emit_data(&self, stream_id: &str, data: String);
    fn emit_done(&self, stream_id: &str, code: Option<i32>, stderr: String, stdout: String);
}

/// Tauri-based emitter that forwards to `app.emit()`.
#[derive(Clone)]
pub struct TauriCodexEmitter {
    app: AppHandle,
}

impl TauriCodexEmitter {
    pub fn new(app: AppHandle) -> Self {
        Self { app }
    }
}

impl CodexEmitter for TauriCodexEmitter {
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

#[derive(Default)]
pub struct CodexCliState {
    children: Arc<Mutex<HashMap<String, Child>>>,
    /// R5：每个 stream 的进程树守卫（Windows JobObject）；drop 即连带销毁后代。
    jobs: Arc<Mutex<HashMap<String, ProcessTree>>>,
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
        #[allow(unused_imports)]
        use std::os::windows::process::CommandExt;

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

/// Detect whether `codex` is installed on PATH.
///
/// Shared implementation used by both the Tauri command and the server handler.
pub async fn do_codex_cli_detect() -> Result<DetectResult, String> {
    let local_config = tokio::task::spawn_blocking(read_current_codex_local_config)
        .await
        .unwrap_or_default();
    let path = match find_codex_command().await {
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
    if let Some(path_env) = child_path_env().await {
        cmd.env("PATH", path_env);
    }
    cmd.kill_on_drop(true);
    let output = tokio::time::timeout(Duration::from_secs(3), cmd.output()).await;

    match output {
        Ok(Ok(out)) if out.status.success() => {
            let stdout = String::from_utf8_lossy(&out.stdout).trim().to_string();
            Ok(DetectResult {
                installed: true,
                version: Some(stdout),
                path: Some(path_str),
                model: local_config.model,
                error: None,
            })
        }
        Ok(Ok(out)) => {
            let stderr = super::antigravity_acp::redact_sensitive_text(
                String::from_utf8_lossy(&out.stderr).trim(),
            );
            Ok(DetectResult {
                installed: false,
                version: None,
                path: Some(path_str),
                model: local_config.model,
                error: Some(if stderr.is_empty() {
                    format!("`codex --version` exited with {}", out.status)
                } else {
                    stderr
                }),
            })
        }
        Ok(Err(e)) => Ok(DetectResult {
            installed: false,
            version: None,
            path: Some(path_str),
            model: local_config.model,
            error: Some(format!("Failed to spawn `codex`: {e}")),
        }),
        Err(_) => Ok(DetectResult {
            installed: false,
            version: None,
            path: Some(path_str),
            model: local_config.model,
            error: Some("`codex --version` timed out after 3s".to_string()),
        }),
    }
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

/// Spawn `codex exec --json` and pipe stdout back via the given emitter.
/// Closes stdin after writing the prompt so codex starts processing.
/// Emits a final done event with `{ code, stderr, stdout }` when the
/// child exits.
///
/// Shared implementation used by both the Tauri command and the server handler.
pub async fn do_codex_cli_spawn<E: CodexEmitter>(
    state: &CodexCliState,
    emitter: E,
    stream_id: String,
    model: String,
    prompt: String,
    isolate_local_config: bool,
    timeout_minutes: Option<u64>,
) -> Result<(), String> {
    if prompt.trim().is_empty() {
        return Err("No prompt to send to codex CLI".to_string());
    }

    let codex = find_codex_command().await?;
    let path_env = child_path_env().await;

    // F-001：与 claude CLI 同一条外部进程边界。
    // 将工作目录创建、gate 授权、参数构造与 shim 解析合并进单次 spawn_blocking，避免阻塞 Tokio Worker。
    let (mut cmd, prompt) = tokio::task::spawn_blocking(move || {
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
    .await
    .map_err(|e| format!("Failed to prepare codex CLI launch: {e}"))??;

    let mut child = cmd
        .spawn()
        .map_err(|e| format!("Failed to spawn codex: {e}"))?;

    let mut stdin = child
        .stdin
        .take()
        .ok_or_else(|| "Missing stdin handle".to_string())?;
    let stdout = child
        .stdout
        .take()
        .ok_or_else(|| "Missing stdout handle".to_string())?;
    let stderr = child
        .stderr
        .take()
        .ok_or_else(|| "Missing stderr handle".to_string())?;

    stdin
        .write_all(prompt.as_bytes())
        .await
        .map_err(|e| format!("Failed to write to codex stdin: {e}"))?;
    stdin
        .flush()
        .await
        .map_err(|e| format!("Failed to flush codex stdin: {e}"))?;
    drop(stdin);

    // R5：挂进程树守卫（fail-open：挂载失败仍按原语义只杀直接子进程）。
    if let Some(tree) = child.id().and_then(process_tree::attach_pid) {
        state.jobs.lock().await.insert(stream_id.clone(), tree);
    }
    state.children.lock().await.insert(stream_id.clone(), child);

    let timed_out = Arc::new(AtomicBool::new(false));
    let timeout_minutes = codex_spawn_timeout_minutes(timeout_minutes);
    spawn_codex_timeout_task(state, &stream_id, timeout_minutes, &timed_out);
    spawn_codex_output_task(
        state,
        emitter,
        stream_id,
        stdout,
        stderr,
        timed_out,
        timeout_minutes,
    );

    Ok(())
}

fn spawn_codex_timeout_task(
    state: &CodexCliState,
    stream_id: &str,
    timeout_minutes: u64,
    timed_out: &Arc<AtomicBool>,
) {
    let timeout_children = Arc::clone(&state.children);
    let timeout_jobs = Arc::clone(&state.jobs);
    let timeout_flag = Arc::clone(timed_out);
    let timeout_stream_id = stream_id.to_string();
    let timeout_duration = Duration::from_secs(timeout_minutes * 60);

    tokio::spawn(async move {
        tokio::time::sleep(timeout_duration).await;
        if let Some(mut child) = timeout_children.lock().await.remove(&timeout_stream_id) {
            timeout_flag.store(true, Ordering::SeqCst);
            // R5：先释放异步锁再异步销毁整棵进程树，再杀直接子进程。
            let tree = { timeout_jobs.lock().await.remove(&timeout_stream_id) };
            if let Some(tree) = tree {
                tree.terminate_async().await;
            }
            let _ = child.start_kill();
        }
    });
}

fn spawn_codex_output_task<E, R1, R2>(
    state: &CodexCliState,
    emitter_task: E,
    stream_id_task: String,
    stdout: R1,
    stderr: R2,
    timed_out: Arc<AtomicBool>,
    timeout_minutes: u64,
) where
    E: CodexEmitter,
    R1: tokio::io::AsyncRead + Unpin + Send + 'static,
    R2: tokio::io::AsyncRead + Unpin + Send + 'static,
{
    let children = Arc::clone(&state.children);
    let jobs = Arc::clone(&state.jobs);
    tokio::spawn(async move {
        let mut reader = BufReader::new(stdout).lines();
        let mut stderr_reader = BufReader::new(stderr).lines();

        let stderr_task = tokio::spawn(async move {
            let mut collected = String::new();
            while let Ok(Some(line)) = stderr_reader.next_line().await {
                log::debug!("[codex-cli stderr] {line}");
                append_capped_line(&mut collected, &line, STDERR_LIMIT_BYTES);
            }
            collected
        });

        let mut stdout_text = String::new();
        // P1-10：24ms/8KB 聚合刷，多行并一次 emit（前端按行拆分）。
        let mut batcher = EmitBatcher::new();
        let mut stdout_read_error: Option<String> = None;
        loop {
            let next_res = next_line_with_flush(&mut reader, &mut batcher, |flushed| {
                emitter_task.emit_data(&stream_id_task, flushed);
            })
            .await;
            match next_res {
                Ok(Some(line)) => {
                    append_capped_line(&mut stdout_text, &line, STDOUT_LIMIT_BYTES);
                    batcher.push(&line);
                    if batcher.should_flush() {
                        emitter_task.emit_data(&stream_id_task, batcher.take());
                    }
                }
                Ok(None) => break,
                Err(e) => {
                    log::error!("[codex-cli stdout] read error: {e}");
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

        // R5：子进程正常退出后先释放异步锁再异步回收 job 句柄。
        let tree = { jobs.lock().await.remove(&stream_id_task) };
        if let Some(tree) = tree {
            tree.terminate_async().await;
        }
        let child_opt = children.lock().await.remove(&stream_id_task);
        let mut wait_error: Option<String> = None;
        let exit_code = if let Some(mut child) = child_opt {
            match child.wait().await {
                Ok(status) => status.code(),
                Err(e) => {
                    log::error!("[codex-cli wait] error: {e}");
                    wait_error = Some(format!("process-wait-error: {e}"));
                    None
                }
            }
        } else {
            None
        };

        let mut stderr_text = stderr_task.await.unwrap_or_default();
        if timed_out.load(Ordering::SeqCst) {
            if !stderr_text.is_empty() {
                stderr_text.push('\n');
            }
            stderr_text.push_str(&format!(
                "Codex CLI timed out after {timeout_minutes} minutes."
            ));
        } else if stderr_text.len() >= STDERR_LIMIT_BYTES {
            stderr_text.push_str("\n[stderr truncated]");
        }
        if stdout_text.len() >= STDOUT_LIMIT_BYTES {
            stdout_text.push_str("\n[stdout truncated]");
        }

        // DEF-046: 显式上报 stdout 读取失败或 wait() 失败，避免前端把截断输出当成正常完成。
        let io_error = match (stdout_read_error, wait_error) {
            (Some(a), Some(b)) => Some(format!("{a}; {b}")),
            (Some(a), None) => Some(a),
            (None, Some(b)) => Some(b),
            (None, None) => None,
        };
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
        emitter_task.emit_done(&stream_id_task, code, safe_stderr, stdout_text);
    });
}

#[tauri::command]
pub async fn codex_cli_spawn(
    app: AppHandle,
    state: State<'_, CodexCliState>,
    stream_id: String,
    model: String,
    prompt: String,
    isolate_local_config: bool,
    timeout_minutes: Option<u64>,
) -> Result<(), String> {
    crate::panic_guard::run_guarded_async("codex_cli_spawn", async move {
        crate::app_lock::require_unlocked_async().await?;
        let emitter = TauriCodexEmitter::new(app);
        do_codex_cli_spawn(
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
    /// 应用退出时的同步急停：非阻塞 `try_lock` 终止整棵进程树并触发子进程强杀（绝不 `.blocking_lock()` 以免 Tokio 线程死锁/panic）。
    pub fn stop_sync(&self) {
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn append_capped_line_appends_newline_when_space_remains() {
        let mut out = String::new();
        append_capped_line(&mut out, "hello", 16);
        assert_eq!(out, "hello\n");
    }

    #[test]
    fn append_capped_line_never_exceeds_limit() {
        let mut out = String::new();
        append_capped_line(&mut out, "abcdef", 4);
        assert_eq!(out, "abcd");
        assert_eq!(out.len(), 4);
        append_capped_line(&mut out, "ignored", 4);
        assert_eq!(out, "abcd");
    }

    #[test]
    fn append_capped_line_preserves_utf8_boundaries() {
        let mut out = String::new();
        append_capped_line(&mut out, "é水x", 5);
        assert_eq!(out, "é水");
        assert_eq!(out.len(), 5);
        assert!(std::str::from_utf8(out.as_bytes()).is_ok());
    }

    #[test]
    fn codex_spawn_timeout_minutes_defaults_and_clamps() {
        assert_eq!(
            codex_spawn_timeout_minutes(None),
            DEFAULT_CODEX_SPAWN_TIMEOUT_MINUTES
        );
        assert_eq!(
            codex_spawn_timeout_minutes(Some(0)),
            MIN_CODEX_SPAWN_TIMEOUT_MINUTES
        );
        assert_eq!(codex_spawn_timeout_minutes(Some(42)), 42);
        assert_eq!(
            codex_spawn_timeout_minutes(Some(999)),
            MAX_CODEX_SPAWN_TIMEOUT_MINUTES
        );
    }

    #[test]
    fn codex_args_do_not_isolate_local_config_by_default() {
        let args = build_codex_cli_args("gpt-5", false).unwrap();

        assert!(args
            .windows(3)
            .any(|pair| pair[0] == "-a" && pair[1] == "never" && pair[2] == "exec"));
        assert!(args.contains(&"--model".to_string()));
        assert!(args.contains(&"gpt-5".to_string()));
        assert!(!args.contains(&"--ignore-user-config".to_string()));
        assert!(!args.contains(&"--ignore-rules".to_string()));
    }

    #[test]
    fn codex_args_can_isolate_user_config_and_rules() {
        let args = build_codex_cli_args("gpt-5", true).unwrap();
        let exec_pos = args.iter().position(|arg| arg == "exec").expect("exec arg");
        let ignore_config_pos = args
            .iter()
            .position(|arg| arg == "--ignore-user-config")
            .expect("ignore-user-config arg");
        let ignore_rules_pos = args
            .iter()
            .position(|arg| arg == "--ignore-rules")
            .expect("ignore-rules arg");

        assert!(ignore_config_pos > exec_pos);
        assert!(ignore_rules_pos > exec_pos);
    }

    #[test]
    fn codex_args_do_not_isolate_user_api_key_by_default() {
        let args = build_codex_cli_args("gpt-5", false).unwrap();

        assert!(!args.contains(&"--ignore-user-config".to_string()));
        assert!(!args.contains(&"--ignore-rules".to_string()));
    }

    #[test]
    fn codex_args_skip_model_flag_when_model_is_empty() {
        let args = build_codex_cli_args("", false).unwrap();
        assert!(!args.contains(&"--model".to_string()));
        assert_eq!(args.last().map(String::as_str), Some("-"));
    }

    #[test]
    fn aud_s05_codex_args_reject_option_and_shell_injection_models() {
        for bad in ["--sandbox", "-a", "gpt-5&calc", "gpt-5 | whoami"] {
            let err = build_codex_cli_args(bad, true).expect_err("unsafe model must be rejected");
            assert!(err.contains("Invalid CLI model name"), "{err}");
        }
    }

    #[test]
    fn codex_gate_target_covers_prompt_model_and_isolation() {
        // ISS-20261029-005
        let base = codex_gate_target("m", "p", false);
        assert!(base.contains("#req="), "{base}");
        assert_eq!(codex_gate_target("m", "p", false), base);
        for other in [
            codex_gate_target("m", "p2", false),
            codex_gate_target("m2", "p", false),
            codex_gate_target("m", "p", true),
        ] {
            assert_ne!(other, base);
        }
    }

    #[test]
    fn codex_cli_stop_sync_is_non_blocking_on_empty_state() {
        let state = CodexCliState::default();
        state.stop_sync();
    }
}

#[cfg(test)]
mod w28_coverage_tests {
    use super::*;
    use tokio::sync::Notify;

    type DoneRecord = (String, Option<i32>, String, String);

    #[derive(Clone, Default)]
    struct MockCodexEmitter {
        data: Arc<std::sync::Mutex<Vec<(String, String)>>>,
        done: Arc<std::sync::Mutex<Vec<DoneRecord>>>,
        notify: Arc<Notify>,
    }

    impl CodexEmitter for MockCodexEmitter {
        fn emit_data(&self, stream_id: &str, data: String) {
            self.data
                .lock()
                .expect("data lock")
                .push((stream_id.to_string(), data));
        }

        fn emit_done(&self, stream_id: &str, code: Option<i32>, stderr: String, stdout: String) {
            self.done.lock().expect("done lock").push((
                stream_id.to_string(),
                code,
                stderr,
                stdout,
            ));
            self.notify.notify_waiters();
        }
    }

    #[test]
    fn detect_result_serializes_and_cmd_helpers_configure_isolation() {
        let res = DetectResult {
            installed: true,
            version: Some("1.2.3".into()),
            path: Some("/bin/codex".into()),
            model: Some("gpt-5".into()),
            error: None,
        };
        let val = serde_json::to_value(&res).expect("serialize DetectResult");
        assert_eq!(val["installed"], true);
        assert_eq!(val["version"], "1.2.3");
        assert_eq!(val["model"], "gpt-5");

        let mut cmd = Command::new("codex");
        suppress_windows_console(&mut cmd);
        isolate_llm_api_key_env(&mut cmd);
        configure_piped_isolated_cmd(&mut cmd);

        let removed: Vec<String> = cmd
            .as_std()
            .get_envs()
            .filter(|(_, v)| v.is_none())
            .map(|(k, _)| k.to_string_lossy().into_owned())
            .collect();
        for key in [
            "OPENAI_API_KEY",
            "ANTHROPIC_API_KEY",
            "OPENAI_BASE_URL",
            "OPENAI_API_BASE",
            "ANTHROPIC_BASE_URL",
        ] {
            assert!(removed.contains(&key.to_string()), "missing removal {key}");
        }

        let args = build_codex_cli_args("   ", true).unwrap();
        assert!(!args.contains(&"--model".to_string()));
        assert!(args.contains(&"--ignore-user-config".to_string()));

        // Read-only local config lookup must not panic.
        let _cfg = read_current_codex_local_config();
    }

    #[tokio::test]
    async fn output_task_streams_flushes_batches_and_handles_tail() {
        let state = CodexCliState::default();
        let emitter = MockCodexEmitter::default();
        let (mut out_w, out_r) = tokio::io::duplex(65_536);
        let (mut err_w, err_r) = tokio::io::duplex(4_096);
        let timed_out = Arc::new(AtomicBool::new(false));

        let big_line = "a".repeat(9_000);
        let writer = tokio::spawn(async move {
            out_w
                .write_all(format!("{big_line}\ntail-line\n").as_bytes())
                .await
                .expect("write stdout");
            drop(out_w);
            err_w.write_all(b"diag-line\n").await.expect("write stderr");
            drop(err_w);
        });

        let notified = emitter.notify.notified();
        spawn_codex_output_task(
            &state,
            emitter.clone(),
            "s-batch".to_string(),
            out_r,
            err_r,
            timed_out,
            10,
        );
        writer.await.expect("writer join");
        tokio::time::timeout(Duration::from_secs(5), notified)
            .await
            .expect("done emitted");

        let data = emitter.data.lock().expect("data").clone();
        assert!(!data.is_empty());
        let combined: String = data
            .iter()
            .map(|(_, s)| s.as_str())
            .collect::<Vec<_>>()
            .join("\n");
        assert!(combined.contains("tail-line"));

        let done = emitter.done.lock().expect("done").clone();
        assert_eq!(done.len(), 1);
        assert_eq!(done[0].0, "s-batch");
        assert_eq!(done[0].1, None);
        assert_eq!(done[0].2, "diag-line\n");
        assert!(done[0].3.contains("tail-line\n"));
    }

    #[tokio::test]
    async fn output_task_handles_timeout_invalid_utf8_and_stderr_truncation() {
        let state = CodexCliState::default();

        // 1) Timed out with empty stderr -> timeout message without leading newline, code -1.
        let em1 = MockCodexEmitter::default();
        let (out_w1, out_r1) = tokio::io::duplex(64);
        let (err_w1, err_r1) = tokio::io::duplex(64);
        drop(out_w1);
        drop(err_w1);
        let n1 = em1.notify.notified();
        spawn_codex_output_task(
            &state,
            em1.clone(),
            "s-to-empty".to_string(),
            out_r1,
            err_r1,
            Arc::new(AtomicBool::new(true)),
            7,
        );
        tokio::time::timeout(Duration::from_secs(5), n1)
            .await
            .expect("done 1");
        let d1 = em1.done.lock().expect("d1").clone();
        assert_eq!(d1[0].1, Some(-1));
        assert_eq!(d1[0].2, "Codex CLI timed out after 7 minutes.");
        assert!(em1.data.lock().expect("data1").is_empty());

        // 2) Timed out with non-empty stderr + invalid UTF-8 on stdout.
        let em2 = MockCodexEmitter::default();
        let (mut out_w2, out_r2) = tokio::io::duplex(64);
        let (mut err_w2, err_r2) = tokio::io::duplex(64);
        out_w2
            .write_all(&[0xff, 0xfe, b'\n'])
            .await
            .expect("bad utf8");
        drop(out_w2);
        err_w2.write_all(b"partial err\n").await.expect("err line");
        drop(err_w2);
        let n2 = em2.notify.notified();
        spawn_codex_output_task(
            &state,
            em2.clone(),
            "s-to-err".to_string(),
            out_r2,
            err_r2,
            Arc::new(AtomicBool::new(true)),
            3,
        );
        tokio::time::timeout(Duration::from_secs(5), n2)
            .await
            .expect("done 2");
        let d2 = em2.done.lock().expect("d2").clone();
        assert_eq!(d2[0].1, Some(-1));
        assert!(d2[0].2.contains("partial err"));
        assert!(d2[0].2.contains("timed out after 3 minutes."));

        // 3) Stderr exceeding STDERR_LIMIT_BYTES gets truncated marker.
        let em3 = MockCodexEmitter::default();
        let (out_w3, out_r3) = tokio::io::duplex(64);
        let (mut err_w3, err_r3) = tokio::io::duplex(65_536);
        drop(out_w3);
        let err_writer = tokio::spawn(async move {
            let chunk = format!("{}\n", "x".repeat(1024));
            for _ in 0..1030 {
                if err_w3.write_all(chunk.as_bytes()).await.is_err() {
                    break;
                }
            }
            drop(err_w3);
        });
        let n3 = em3.notify.notified();
        spawn_codex_output_task(
            &state,
            em3.clone(),
            "s-trunc".to_string(),
            out_r3,
            err_r3,
            Arc::new(AtomicBool::new(false)),
            1,
        );
        err_writer.await.expect("err writer");
        tokio::time::timeout(Duration::from_secs(5), n3)
            .await
            .expect("done 3");
        let d3 = em3.done.lock().expect("d3").clone();
        assert!(d3[0].2.ends_with("\n[stderr truncated]"));
    }

    #[tokio::test]
    async fn kill_timeout_empty_prompt_locked_detect_and_busy_stop_sync() {
        let state = CodexCliState::default();
        do_codex_cli_kill(&state, "nonexistent-stream")
            .await
            .expect("kill unknown is ok");

        // Zero-minute timeout task resolves immediately against empty map.
        let timed_out = Arc::new(AtomicBool::new(false));
        spawn_codex_timeout_task(&state, "absent", 0, &timed_out);
        tokio::task::yield_now().await;
        assert!(!timed_out.load(Ordering::SeqCst));

        // Blank prompt fails before binary lookup or process spawn.
        let unique_model = format!("w28-m-{}", uuid::Uuid::new_v4().simple());
        let err = do_codex_cli_spawn(
            &state,
            MockCodexEmitter::default(),
            "s-empty".to_string(),
            unique_model,
            "   \t\n ".to_string(),
            false,
            None,
        )
        .await
        .expect_err("empty prompt must fail");
        assert!(err.contains("No prompt"), "{err}");

        // Holding mutex locks tests non-blocking try_lock Err branch in stop_sync.
        let _j = state.jobs.lock().await;
        let _c = state.children.lock().await;
        state.stop_sync();
        drop(_c);
        drop(_j);

        // Locked app guard fails closed inside codex_cli_detect without spawning CLI.
        let _locked = crate::app_lock::TestLockedAppGuard::locked_async().await;
        let locked_err = codex_cli_detect().await.err().expect("locked app denies");
        assert!(!locked_err.is_empty());
    }
}
