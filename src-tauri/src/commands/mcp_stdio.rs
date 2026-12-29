use std::collections::HashMap;
use std::path::Path;
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;
use std::time::Duration;

use serde::{Deserialize, Serialize};
use tauri::{Emitter, State};
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};
use tokio::io::{AsyncWriteExt, BufReader};
use tokio::process::{Child, ChildStdin, ChildStdout, Command};
use tokio::sync::{mpsc, oneshot, Mutex, Notify};

use super::mcp_stdio_registry::{
    canonical_sorted_env, collect_safe_inherited_env_from, compute_mcp_tuple_sha256,
    compute_resolved_launch_tuple_sha256, format_register_dialog_message, is_tuple_registered,
    mcp_stdio_list_registered_inner, mcp_stdio_register_inner, mcp_stdio_registry_path_from,
    mcp_stdio_unregister_inner, normalize_optional_cwd, resolve_launch_spec,
};
#[cfg(test)]
use super::mcp_stdio_registry::{
    list_registered_mcp_stdio, register_mcp_stdio_with_confirm, unregister_mcp_stdio_in_registry,
};
use super::mcp_stdio_stderr::{
    format_mcp_error_with_stderr, read_line_bounded, spawn_stderr_capture, McpStderrCapture,
};
#[cfg(not(windows))]
pub(super) use super::mcp_stdio_validate::resolve_unix_executable;
pub(super) use super::mcp_stdio_validate::{
    build_mcp_gate_target, check_resolved_program_gate, validate_spawn_env, validate_spawn_inputs,
};
use super::process_tree::{self, ProcessTree};
use crate::err_ctx::{lock_recover, OptionCtxExt, ResultCtxExt};
use crate::panic_guard::run_guarded_blocking;

const MAX_MCP_STDIO_LINE_BYTES: usize = 16 * 1024 * 1024;
const MAX_MCP_STDIO_CHILDREN: usize = 16;
pub(crate) const DEFAULT_MCP_STDIO_TIMEOUT_MS: u64 = 90_000;
pub(crate) const MAX_MCP_STDIO_TIMEOUT_MS: u64 = 300_000;
const MAX_MCP_STDIO_WRITE_BYTES: usize = 4 * 1024 * 1024;
const MCP_STDIO_LEGACY_CHANNEL_CAPACITY: usize = 1024;
const MCP_STDIO_NOTIFY_WINDOW: Duration = Duration::from_millis(100);
const MCP_STDIO_NOTIFY_BURST_CAP: usize = 64;
pub const MCP_STDIO_NOTIFICATION_EVENT: &str = "mcp:stdio-notification";

#[path = "mcp_stdio_rpc.rs"]
mod rpc;
use rpc::{MinimalStdioId, StdioJsonRpcId, StdioWaiterError};
#[cfg(test)]
use rpc::{StdioIdKey, StdioIdValue};

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct McpStdioNotificationPayload {
    pub pid: u32,
    pub line: String,
}

static NEXT_STDIO_REQUEST_TOKEN: AtomicU64 = AtomicU64::new(1);

type PendingResponseTx = oneshot::Sender<Result<String, StdioWaiterError>>;
type StdioEventEmitter = Arc<dyn Fn(&str, serde_json::Value) + Send + Sync>;

#[derive(Default)]
struct PendingStdioState {
    waiters: HashMap<String, (u64, PendingResponseTx)>,
    closed_error: Option<String>,
}

#[derive(Default)]
pub struct McpStdioState {
    /// 进程表锁仅用于查找/插入/摘除句柄，绝不跨 IO `.await` 持有。
    children: Arc<Mutex<HashMap<u32, Arc<McpChildHandle>>>>,
    /// #138.5: 非 await 轻量同步进程树表，确保 `stop_sync()` 绝不因 `try_lock` 竞争跳过清理。
    trees: Arc<std::sync::Mutex<HashMap<u32, ProcessTree>>>,
}

struct McpChildHandle {
    stdin: Mutex<ChildStdin>,
    pending: Arc<std::sync::Mutex<PendingStdioState>>,
    legacy_rx: Arc<Mutex<mpsc::Receiver<Result<String, String>>>>,
    stderr: Arc<McpStderrCapture>,
    process: Mutex<McpChildProcess>,
    cancel_read: Arc<Notify>,
    killed: Arc<AtomicBool>,
    reader_abort: tokio::task::AbortHandle,
}

impl Drop for McpChildHandle {
    fn drop(&mut self) {
        self.reader_abort.abort();
    }
}

struct McpChildProcess {
    child: Child,
    tree: Option<ProcessTree>,
}

fn extract_stdio_jsonrpc_id(line: &str) -> Option<String> {
    let trimmed = line.trim_start();
    if !trimmed.starts_with('{') || !trimmed.contains("\"id\"") {
        return None;
    }
    serde_json::from_str::<MinimalStdioId>(trimmed)
        .ok()
        .and_then(MinimalStdioId::response_key)
}

fn extract_stdio_outgoing_jsonrpc_id(data: &str) -> Option<StdioJsonRpcId> {
    let trimmed = data.trim();
    if !trimmed.starts_with('{') || !trimmed.contains("\"id\"") {
        return None;
    }
    serde_json::from_str::<MinimalStdioId>(trimmed)
        .ok()
        .and_then(|parsed| parsed.id)
}

fn fail_all_pending_with(
    pending: &Arc<std::sync::Mutex<PendingStdioState>>,
    err: StdioWaiterError,
) {
    let err_msg = err.clone().into_message();
    let (final_err, waiters) = {
        let mut guard = lock_recover(pending);
        if guard.closed_error.is_none() {
            guard.closed_error = Some(err_msg.clone());
        }
        let reason = guard.closed_error.clone().unwrap_or(err_msg);
        let final_err = match err {
            StdioWaiterError::ProcessExited(_) => StdioWaiterError::ProcessExited(reason),
            StdioWaiterError::Io(_) => StdioWaiterError::Io(reason),
        };
        let drained: Vec<PendingResponseTx> =
            guard.waiters.drain().map(|(_, (_, tx))| tx).collect();
        (final_err, drained)
    };
    for tx in waiters {
        let _ = tx.send(Err(final_err.clone()));
    }
}

fn fail_all_pending(pending: &Arc<std::sync::Mutex<PendingStdioState>>, err_msg: String) {
    fail_all_pending_with(pending, StdioWaiterError::Io(err_msg));
}

fn spawn_stdout_reader_pump(
    pid: u32,
    stdout: ChildStdout,
    pending: Arc<std::sync::Mutex<PendingStdioState>>,
    legacy_tx: mpsc::Sender<Result<String, String>>,
    stderr: Arc<McpStderrCapture>,
    app: Option<StdioEventEmitter>,
    notification_sink: Option<mpsc::UnboundedSender<String>>,
) -> tokio::task::AbortHandle {
    let join = tokio::spawn(async move {
        let mut reader = BufReader::new(stdout);
        let mut partial = Vec::new();
        let mut discarding_overflow = false;
        let mut notify_window_start = std::time::Instant::now();
        let mut notify_window_count: usize = 0;
        let mut notify_dropped: usize = 0;
        loop {
            match read_line_bounded(
                &mut reader,
                &mut partial,
                &mut discarding_overflow,
                MAX_MCP_STDIO_LINE_BYTES,
            )
            .await
            {
                Ok(Some(line)) => {
                    let matched_waiter = extract_stdio_jsonrpc_id(&line).and_then(|id_key| {
                        let mut guard = lock_recover(&pending);
                        guard.waiters.remove(&id_key).map(|(_, tx)| tx)
                    });
                    if let Some(tx) = matched_waiter {
                        let _ = tx.send(Ok(line));
                    } else {
                        if notify_window_start.elapsed() >= MCP_STDIO_NOTIFY_WINDOW {
                            if notify_dropped > 0 {
                                log::warn!(
                                    "[mcp-stdio pid={pid}] throttled {notify_dropped} notification(s)"
                                );
                                notify_dropped = 0;
                            }
                            notify_window_start = std::time::Instant::now();
                            notify_window_count = 0;
                        }
                        if notify_window_count < MCP_STDIO_NOTIFY_BURST_CAP {
                            notify_window_count += 1;
                            if let Some(ref emit_fn) = app {
                                if let Ok(payload) =
                                    serde_json::to_value(McpStdioNotificationPayload {
                                        pid,
                                        line: line.clone(),
                                    })
                                {
                                    emit_fn(MCP_STDIO_NOTIFICATION_EVENT, payload);
                                }
                            }
                        } else {
                            notify_dropped = notify_dropped.saturating_add(1);
                        }
                        if let Some(ref sink) = notification_sink {
                            let _ = sink.send(line.clone());
                        }
                        let _ = legacy_tx.try_send(Ok(line));
                    }
                }
                Ok(None) => {
                    let stderr_tail = stderr.tail().await;
                    let err_msg = format_mcp_error_with_stderr(
                        "MCP_STDIO_PROCESS_EXITED: MCP 读取失败：进程已结束",
                        stderr_tail.as_deref(),
                    );
                    fail_all_pending_with(&pending, StdioWaiterError::ProcessExited(err_msg));
                    break;
                }
                Err(e) => {
                    let stderr_tail = stderr.tail_snapshot(false).await;
                    let err_msg = format_mcp_error_with_stderr(&e, stderr_tail.as_deref());
                    fail_all_pending(&pending, err_msg.clone());
                    let _ = legacy_tx.try_send(Err(err_msg));
                    break;
                }
            }
        }
    });
    join.abort_handle()
}

struct McpChildSpawnParts {
    pid: u32,
    stdin: ChildStdin,
    stdout: ChildStdout,
    stderr: McpStderrCapture,
    child: Child,
    tree: Option<ProcessTree>,
    app: Option<StdioEventEmitter>,
    notification_sink: Option<mpsc::UnboundedSender<String>>,
}

impl McpChildHandle {
    fn new(parts: McpChildSpawnParts) -> Arc<Self> {
        let McpChildSpawnParts {
            pid,
            stdin,
            stdout,
            stderr,
            child,
            tree,
            app,
            notification_sink,
        } = parts;
        let pending = Arc::new(std::sync::Mutex::new(PendingStdioState::default()));
        let (legacy_tx, legacy_rx) = mpsc::channel(MCP_STDIO_LEGACY_CHANNEL_CAPACITY);
        let stderr = Arc::new(stderr);
        let reader_abort = spawn_stdout_reader_pump(
            pid,
            stdout,
            Arc::clone(&pending),
            legacy_tx,
            Arc::clone(&stderr),
            app,
            notification_sink,
        );
        Arc::new(Self {
            stdin: Mutex::new(stdin),
            pending,
            legacy_rx: Arc::new(Mutex::new(legacy_rx)),
            stderr,
            process: Mutex::new(McpChildProcess { child, tree }),
            cancel_read: Arc::new(Notify::new()),
            killed: Arc::new(AtomicBool::new(false)),
            reader_abort,
        })
    }
}

#[derive(Debug, Clone, Deserialize)]
pub struct McpStdioSpawnOptions {
    pub(super) command: String,
    pub(super) args: Option<Vec<String>>,
    pub(super) cwd: Option<String>,
    pub(super) env: Option<HashMap<String, String>>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct McpStdioRegisteredEntry {
    #[serde(alias = "tupleSha256")]
    pub tuple_sha256: String,
    pub command: String,
    pub program: String,
    pub args: Vec<String>,
    pub cwd: Option<String>,
    #[serde(alias = "envKeys")]
    pub env_keys: Vec<String>,
    #[serde(alias = "registeredAt")]
    pub registered_at: String,
}

fn suppress_windows_console(_cmd: &mut Command) {
    #[cfg(windows)]
    {
        const CREATE_NO_WINDOW: u32 = 0x08000000;
        _cmd.creation_flags(CREATE_NO_WINDOW);
    }
}

fn clamp_mcp_read_timeout_ms(timeout_ms: Option<u64>) -> u64 {
    timeout_ms
        .unwrap_or(DEFAULT_MCP_STDIO_TIMEOUT_MS)
        .clamp(1, MAX_MCP_STDIO_TIMEOUT_MS)
}

fn ensure_child_capacity(active_count: usize) -> Result<(), String> {
    if active_count >= MAX_MCP_STDIO_CHILDREN {
        return Err(format!(
            "MCP 启动失败：活跃子进程数量已达上限（{MAX_MCP_STDIO_CHILDREN}）"
        ));
    }
    Ok(())
}

async fn reap_exited_children(state: &McpStdioState) -> usize {
    let snapshot: Vec<(u32, Arc<McpChildHandle>)> = {
        let children = state.children.lock().await;
        children
            .iter()
            .map(|(&pid, h)| (pid, Arc::clone(h)))
            .collect()
    };
    let mut dead = Vec::new();
    for (pid, handle) in snapshot {
        let mut proc_guard = handle.process.lock().await;
        if matches!(proc_guard.child.try_wait(), Ok(Some(_))) {
            dead.push((pid, Arc::clone(&handle)));
        }
    }
    let mut children = state.children.lock().await;
    for (pid, handle) in dead {
        if children
            .get(&pid)
            .is_some_and(|existing| Arc::ptr_eq(existing, &handle))
        {
            children.remove(&pid);
        }
    }
    children.len()
}

async fn terminate_child_process(handle: &Arc<McpChildHandle>) -> Result<(), String> {
    handle.killed.store(true, Ordering::SeqCst);
    handle.cancel_read.notify_waiters();
    handle.reader_abort.abort();
    fail_all_pending(&handle.pending, "MCP 读取失败：进程已终止".to_string());
    let tree = {
        let mut proc_guard = handle.process.lock().await;
        proc_guard.tree.take()
    };
    let terminated_tree = if let Some(tree) = tree {
        tree.terminate_async().await;
        true
    } else {
        false
    };
    let mut proc_guard = handle.process.lock().await;
    match proc_guard.child.try_wait() {
        Ok(Some(_)) => Ok(()),
        Ok(None) | Err(_) => match proc_guard.child.kill().await {
            Ok(()) => Ok(()),
            Err(e) => {
                if terminated_tree
                    && tokio::time::timeout(Duration::from_secs(2), proc_guard.child.wait())
                        .await
                        .is_ok_and(|res| res.is_ok())
                {
                    Ok(())
                } else {
                    Err(format!("MCP 关闭失败：{e}"))
                }
            }
        },
    }
}

async fn cleanup_dead_handle(state: &McpStdioState, pid: u32, handle: &Arc<McpChildHandle>) {
    let removed = {
        let mut children = state.children.lock().await;
        if children
            .get(&pid)
            .is_some_and(|existing| Arc::ptr_eq(existing, handle))
        {
            children.remove(&pid)
        } else {
            None
        }
    };
    if let Some(dead) = removed {
        let sync_tree = lock_recover(&state.trees).remove(&pid);
        if let Some(tree) = sync_tree {
            tree.terminate_async().await;
        }
        let _ = terminate_child_process(&dead).await;
    }
}

async fn spawn_mcp_stdio_process_with_registry_and_emitter(
    state: &McpStdioState,
    registry_path: &Path,
    options: McpStdioSpawnOptions,
    app: Option<StdioEventEmitter>,
    notification_sink: Option<mpsc::UnboundedSender<String>>,
) -> Result<u32, String> {
    let registry_path_owned = registry_path.to_path_buf();
    let (launch_spec, normalized_cwd, options_env) =
        run_guarded_blocking("mcp_stdio_spawn_validate", move || {
        let args = options.args.unwrap_or_default();
        let (command, raw_cwd) =
            validate_spawn_inputs(&options.command, &args, options.cwd.as_deref())?;
        if let Some(env) = options.env.as_ref() {
            validate_spawn_env(env)?;
        }

        let normalized_cwd = normalize_optional_cwd(raw_cwd);
        let cwd = normalized_cwd.as_deref();

        check_resolved_program_gate(Path::new(command))?;
        if let Some(dir) = raw_cwd {
            check_resolved_program_gate(Path::new(dir))?;
        }
        if let Some(canon_dir) = cwd.and_then(|dir| std::fs::canonicalize(dir).ok()) {
            check_resolved_program_gate(&canon_dir)?;
        }

        let resolved_launch = resolve_launch_spec(command, &args, cwd);
        let sorted_env = canonical_sorted_env(options.env.as_ref());
        let tuple_sha256 = match &resolved_launch {
            Ok(spec) => {
                check_resolved_program_gate(&spec.program)?;
                if let Some(shim_path) = spec.shim.as_deref() {
                    check_resolved_program_gate(shim_path)?;
                }
                compute_resolved_launch_tuple_sha256(command, spec, cwd, &sorted_env).1
            }
            Err(_) => compute_mcp_tuple_sha256(command, command, None, &args, cwd, &sorted_env),
        };

        if !is_tuple_registered(&registry_path_owned, &tuple_sha256)? {
            return Err(format!(
                "MCP_STDIO_NOT_REGISTERED: command `{command}` (tuple {tuple_sha256}) has not been registered by the user"
            ));
        }

        // 仅在白名单校验通过后执行 agent_gate 速率/熔断守卫，避免首次未登记报错耗尽 LOOP_THRESHOLD 预算。
        let gate_target = build_mcp_gate_target(command, &args, cwd);
        let gate = crate::agent_gate::gate_authorize(
            "runCommand",
            &gate_target,
            crate::agent_gate::GateActor::Cli,
        );
        if !gate.may_proceed() {
            return Err(crate::agent_gate::gate_error(&gate));
        }

        let launch_spec = resolved_launch?;
        Ok::<_, String>((launch_spec, normalized_cwd, options.env))
    })
    .await?;
    let cwd = normalized_cwd.as_deref();

    let active_children = reap_exited_children(state).await;
    ensure_child_capacity(active_children)?;

    let mut cmd = Command::new(&launch_spec.program);
    cmd.args(&launch_spec.args);

    suppress_windows_console(&mut cmd);
    cmd.kill_on_drop(true);
    cmd.stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    cmd.env_clear();
    for (key, value) in collect_safe_inherited_env_from(std::env::vars()) {
        cmd.env(key, value);
    }

    if let Some(dir) = cwd {
        cmd.current_dir(dir);
    }
    if let Some(env) = options_env {
        for (key, value) in env {
            let trimmed = key.trim();
            if !trimmed.is_empty() {
                cmd.env(trimmed, value);
            }
        }
    }

    process_tree::configure_isolated_process_group(cmd.as_std_mut());
    let mut child = cmd.spawn().ctx_sep("MCP 启动失败", "：")?;
    let pid = child.id().ok_or_msg("MCP 启动失败：无法获取进程 ID")?;
    let mut tree = process_tree::attach_pid(pid);
    let stdin = child
        .stdin
        .take()
        .ok_or_msg("MCP 启动失败：无法打开 stdin")?;
    let stdout = child
        .stdout
        .take()
        .ok_or_msg("MCP 启动失败：无法打开 stdout")?;
    let stderr = spawn_stderr_capture(
        child
            .stderr
            .take()
            .ok_or_msg("MCP 启动失败：无法打开 stderr")?,
    );

    let handle = McpChildHandle::new(McpChildSpawnParts {
        pid,
        stdin,
        stdout,
        stderr,
        child,
        tree: None,
        app,
        notification_sink,
    });

    let inserted = {
        let mut children = state.children.lock().await;
        if children.len() >= MAX_MCP_STDIO_CHILDREN {
            false
        } else {
            if let Some(t) = tree.take() {
                lock_recover(&state.trees).insert(pid, t);
            }
            children.insert(pid, Arc::clone(&handle));
            true
        }
    };
    if !inserted {
        if let Some(t) = tree.take() {
            t.terminate_async().await;
        }
        let _ = terminate_child_process(&handle).await;
        return Err(format!(
            "MCP 启动失败：活跃子进程数量已达上限（{MAX_MCP_STDIO_CHILDREN}）"
        ));
    }
    Ok(pid)
}

async fn write_handle_stdin(handle: &Arc<McpChildHandle>, data: &str) -> Result<(), String> {
    let write_res: std::io::Result<()> = async {
        let mut stdin = handle.stdin.lock().await;
        if data.ends_with('\n') {
            stdin.write_all(data.as_bytes()).await?;
        } else {
            let mut buf = Vec::with_capacity(data.len() + 1);
            buf.extend_from_slice(data.as_bytes());
            buf.push(b'\n');
            stdin.write_all(&buf).await?;
        }
        stdin.flush().await
    }
    .await;
    if let Err(e) = write_res {
        let stderr_tail = handle.stderr.tail_snapshot(false).await;
        return Err(format_mcp_error_with_stderr(
            &format!("MCP 写入失败：{e}"),
            stderr_tail.as_deref(),
        ));
    }
    Ok(())
}

async fn write_mcp_stdio_payload(
    state: &McpStdioState,
    pid: u32,
    data: &str,
) -> Result<(), String> {
    if data.len() > MAX_MCP_STDIO_WRITE_BYTES {
        return Err(format!(
            "MCP 写入失败：载荷体积超过上限（{MAX_MCP_STDIO_WRITE_BYTES} 字节）"
        ));
    }
    let handle = {
        let children = state.children.lock().await;
        children
            .get(&pid)
            .cloned()
            .ok_or_fmt(format_args!("MCP 写入失败：未找到进程 {pid}"))?
    };
    write_handle_stdin(&handle, data).await
}

struct PendingStdioWaiterGuard {
    pending: Arc<std::sync::Mutex<PendingStdioState>>,
    request_id: Option<String>,
    token: u64,
}

impl PendingStdioWaiterGuard {
    fn disarm(&mut self) {
        self.request_id = None;
    }
}

impl Drop for PendingStdioWaiterGuard {
    fn drop(&mut self) {
        if let Some(ref key) = self.request_id {
            let mut guard = lock_recover(&self.pending);
            if guard
                .waiters
                .get(key)
                .is_some_and(|(tok, _)| *tok == self.token)
            {
                guard.waiters.remove(key);
            }
        }
    }
}

async fn request_mcp_stdio_payload(
    state: &McpStdioState,
    pid: u32,
    request_id: &str,
    data: &str,
    timeout_ms: Option<u64>,
) -> Result<String, String> {
    if request_id.is_empty() {
        return Err("MCP 请求失败：request_id 不能为空".to_string());
    }
    if data.len() > MAX_MCP_STDIO_WRITE_BYTES {
        return Err(format!(
            "MCP 写入失败：载荷体积超过上限（{MAX_MCP_STDIO_WRITE_BYTES} 字节）"
        ));
    }
    let payload_id = extract_stdio_outgoing_jsonrpc_id(data)
        .ok_or_msg("MCP 请求失败：请求载荷缺少有效的 JSON-RPC id")?;
    if !payload_id.matches_request_id(request_id) {
        return Err(format!(
            "MCP 请求失败：request_id（{request_id}）与载荷 JSON-RPC id（{}）不一致",
            payload_id.typed_key()
        ));
    }
    let waiter_key = payload_id.typed_key();
    let effective_timeout_ms = clamp_mcp_read_timeout_ms(timeout_ms);
    let timeout = Duration::from_millis(effective_timeout_ms);
    let handle = {
        let children = state.children.lock().await;
        children
            .get(&pid)
            .cloned()
            .ok_or_fmt(format_args!("MCP 请求失败：未找到进程 {pid}"))?
    };
    if handle.killed.load(Ordering::SeqCst) {
        return Err("MCP 请求失败：进程已终止".to_string());
    }

    // 先在 pending 表中注册 oneshot 再写 stdin，杜绝极快响应导致的唤醒丢失竞态；同 key 重复在途一律 fail-closed。
    let (rx, token) = {
        let mut guard = lock_recover(&handle.pending);
        if let Some(ref closed_err) = guard.closed_error {
            return Err(closed_err.clone());
        }
        if guard.waiters.contains_key(&waiter_key) {
            return Err(format!(
                "MCP 请求失败：存在重复的在途 request_id（{waiter_key}）"
            ));
        }
        let (tx, rx) = oneshot::channel();
        let token = NEXT_STDIO_REQUEST_TOKEN.fetch_add(1, Ordering::Relaxed);
        guard.waiters.insert(waiter_key.clone(), (token, tx));
        (rx, token)
    };
    let mut waiter_guard = PendingStdioWaiterGuard {
        pending: Arc::clone(&handle.pending),
        request_id: Some(waiter_key.clone()),
        token,
    };

    write_handle_stdin(&handle, data).await?;

    match tokio::time::timeout(timeout, rx).await {
        Ok(Ok(Ok(line))) => {
            waiter_guard.disarm();
            Ok(line)
        }
        Ok(Ok(Err(err))) => {
            waiter_guard.disarm();
            if err.is_process_exited() {
                cleanup_dead_handle(state, pid, &handle).await;
            }
            Err(err.into_message())
        }
        Ok(Err(_)) => {
            waiter_guard.disarm();
            let closed_err = {
                let guard = lock_recover(&handle.pending);
                guard.closed_error.clone()
            };
            Err(closed_err.unwrap_or_else(|| format!("MCP 请求已取消（id={waiter_key}）")))
        }
        Err(_) => Err(format!(
            "MCP 请求超时（id={waiter_key}，{effective_timeout_ms}ms）"
        )),
    }
}

async fn cancel_mcp_stdio_request(
    state: &McpStdioState,
    pid: u32,
    request_id: &str,
) -> Result<bool, String> {
    if request_id.is_empty() {
        return Ok(false);
    }
    let handle = {
        let children = state.children.lock().await;
        children.get(&pid).cloned()
    };
    let Some(handle) = handle else {
        return Ok(false);
    };
    let removed = {
        let mut guard = lock_recover(&handle.pending);
        if let Some(waiter) = guard.waiters.remove(request_id) {
            Some(waiter)
        } else if request_id.starts_with("n:") || request_id.starts_with("s:") {
            guard.waiters.remove(&format!("s:{request_id}"))
        } else {
            let num_key = format!("n:{request_id}");
            let str_key = format!("s:{request_id}");
            let has_num = guard.waiters.contains_key(&num_key);
            let has_str = guard.waiters.contains_key(&str_key);
            if has_num && has_str {
                return Err(format!(
                    "MCP 取消请求歧义：存在同面值的数值与字符串在途请求（id={request_id}），请使用 n:/s: 前缀"
                ));
            } else if has_num {
                guard.waiters.remove(&num_key)
            } else {
                guard.waiters.remove(&str_key)
            }
        }
    };
    Ok(removed.is_some())
}

async fn mcp_stdio_spawn_inner(
    app_config_dir: tauri::Result<std::path::PathBuf>,
    state: &McpStdioState,
    options: McpStdioSpawnOptions,
    emitter: StdioEventEmitter,
) -> Result<u32, String> {
    crate::app_lock::require_unlocked_async().await?;
    let registry_path = mcp_stdio_registry_path_from(app_config_dir)?;
    spawn_mcp_stdio_process_with_registry_and_emitter(
        state,
        &registry_path,
        options,
        Some(emitter),
        None,
    )
    .await
}

fn build_register_confirm_dialog<R: tauri::Runtime>(
    app: &tauri::AppHandle<R>,
    message: String,
) -> tauri_plugin_dialog::MessageDialogBuilder<R> {
    app.dialog()
        .message(message)
        .title("Authorize Local MCP Subprocess (MCP_STDIO_REGISTER_CONFIRM)")
        .kind(MessageDialogKind::Warning)
        .buttons(MessageDialogButtons::OkCancel)
}

#[tauri::command]
pub async fn mcp_stdio_register<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    options: McpStdioSpawnOptions,
) -> Result<McpStdioRegisteredEntry, String> {
    use tauri::Manager;
    crate::panic_guard::run_guarded_async("mcp_stdio_register", async move {
        let app_config_dir = app.path().app_config_dir();
        mcp_stdio_register_inner(app_config_dir, options, &mut |prepared| {
            let message = format_register_dialog_message(prepared);
            let app_handle = app.clone();
            Box::pin(async move {
                let (tx, rx) = tokio::sync::oneshot::channel::<bool>();
                build_register_confirm_dialog(&app_handle, message).show(move |confirmed| {
                    let _ = tx.send(confirmed);
                });
                rx.await.unwrap_or(false)
            })
        })
        .await
    })
    .await
}

#[tauri::command]
pub async fn mcp_stdio_unregister<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    tuple_sha256: Option<String>,
    options: Option<McpStdioSpawnOptions>,
) -> Result<bool, String> {
    use tauri::Manager;
    crate::panic_guard::run_guarded_async("mcp_stdio_unregister", async move {
        mcp_stdio_unregister_inner(app.path().app_config_dir(), tuple_sha256, options).await
    })
    .await
}

#[tauri::command]
pub async fn mcp_stdio_list_registered<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
) -> Result<Vec<McpStdioRegisteredEntry>, String> {
    use tauri::Manager;
    crate::panic_guard::run_guarded_async("mcp_stdio_list_registered", async move {
        mcp_stdio_list_registered_inner(app.path().app_config_dir()).await
    })
    .await
}

#[tauri::command]
pub async fn mcp_stdio_spawn<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    state: State<'_, McpStdioState>,
    options: McpStdioSpawnOptions,
) -> Result<u32, String> {
    use tauri::Manager;
    crate::panic_guard::run_guarded_async("mcp_stdio_spawn", async move {
        let app_config_dir = app.path().app_config_dir();
        let emitter_app = app.clone();
        let emitter: StdioEventEmitter = Arc::new(move |event, payload| {
            let _ = emitter_app.emit(event, payload);
        });
        mcp_stdio_spawn_inner(app_config_dir, &state, options, emitter).await
    })
    .await
}

#[tauri::command]
pub async fn mcp_stdio_write(
    state: State<'_, McpStdioState>,
    pid: u32,
    data: String,
) -> Result<(), String> {
    crate::panic_guard::run_guarded_async("mcp_stdio_write", async move {
        crate::app_lock::require_unlocked_async().await?;
        write_mcp_stdio_payload(&state, pid, &data).await
    })
    .await
}

#[tauri::command]
pub async fn mcp_stdio_request(
    state: State<'_, McpStdioState>,
    pid: u32,
    request_id: String,
    data: String,
    timeout_ms: Option<u64>,
) -> Result<String, String> {
    crate::panic_guard::run_guarded_async("mcp_stdio_request", async move {
        crate::app_lock::require_unlocked_async().await?;
        request_mcp_stdio_payload(&state, pid, &request_id, &data, timeout_ms).await
    })
    .await
}

#[tauri::command]
pub async fn mcp_stdio_cancel_request(
    state: State<'_, McpStdioState>,
    pid: u32,
    request_id: String,
) -> Result<bool, String> {
    crate::panic_guard::run_guarded_async("mcp_stdio_cancel_request", async move {
        crate::app_lock::require_unlocked_async().await?;
        cancel_mcp_stdio_request(&state, pid, &request_id).await
    })
    .await
}

#[tauri::command]
pub async fn mcp_stdio_read(
    state: State<'_, McpStdioState>,
    pid: u32,
    timeout_ms: Option<u64>,
) -> Result<Option<String>, String> {
    crate::panic_guard::run_guarded_async("mcp_stdio_read", async move {
        crate::app_lock::require_unlocked_async().await?;
        let timeout = Duration::from_millis(clamp_mcp_read_timeout_ms(timeout_ms));
        let handle = {
            let children = state.children.lock().await;
            children
                .get(&pid)
                .cloned()
                .ok_or_fmt(format_args!("MCP 读取失败：未找到进程 {pid}"))?
        };

        let cancel_fut = handle.cancel_read.notified();
        tokio::pin!(cancel_fut);
        cancel_fut.as_mut().enable();
        if handle.killed.load(Ordering::SeqCst) {
            return Ok(None);
        }

        let read_result = tokio::select! {
            biased;
            _ = &mut cancel_fut => return Ok(None),
            res = async {
                let mut rx = handle.legacy_rx.lock().await;
                tokio::time::timeout(timeout, rx.recv()).await
            } => res,
        };

        match read_result {
            Ok(Some(Ok(line))) => Ok(Some(line)),
            Ok(Some(Err(err))) => Err(err),
            Ok(None) => {
                if handle.killed.load(Ordering::SeqCst) {
                    return Ok(None);
                }
                cleanup_dead_handle(&state, pid, &handle).await;
                let closed_err = {
                    let guard = lock_recover(&handle.pending);
                    guard.closed_error.clone()
                };
                match closed_err {
                    Some(msg) => Err(msg),
                    None => {
                        let stderr_tail = handle.stderr.tail().await;
                        Err(format_mcp_error_with_stderr(
                            "MCP 读取失败：进程已结束",
                            stderr_tail.as_deref(),
                        ))
                    }
                }
            }
            Err(_) => Ok(None),
        }
    })
    .await
}

#[tauri::command]
pub async fn mcp_stdio_cancel_read(
    state: State<'_, McpStdioState>,
    pid: u32,
) -> Result<bool, String> {
    crate::panic_guard::run_guarded_async("mcp_stdio_cancel_read", async move {
        crate::app_lock::require_unlocked_async().await?;
        let handle = {
            let children = state.children.lock().await;
            children.get(&pid).cloned()
        };
        if let Some(handle) = handle {
            handle.cancel_read.notify_waiters();
            Ok(true)
        } else {
            Ok(false)
        }
    })
    .await
}

impl McpStdioState {
    /// #138.5: 应用退出时的同步急停：始终锁定独立非 await `StdMutex<HashMap<u32, ProcessTree>>`
    /// 终止全部 MCP 子进程树，绝不因异步锁 `try_lock` 竞争而跳过清理产生孤儿进程。
    pub fn stop_sync(&self) {
        let drained_trees: Vec<ProcessTree> = {
            let mut trees = lock_recover(&self.trees);
            trees.drain().map(|(_, t)| t).collect()
        };
        for mut tree in drained_trees {
            tree.terminate();
        }
        if let Ok(mut children) = self.children.try_lock() {
            for (_, handle) in children.drain() {
                handle.killed.store(true, Ordering::SeqCst);
                handle.cancel_read.notify_waiters();
                handle.reader_abort.abort();
                if let Ok(mut pending) = handle.pending.try_lock() {
                    if pending.closed_error.is_none() {
                        pending.closed_error = Some(
                            "MCP_STDIO_PROCESS_TERMINATED: MCP 读取失败：进程已终止".to_string(),
                        );
                    }
                    let reason = pending
                        .closed_error
                        .as_deref()
                        .unwrap_or("MCP_STDIO_PROCESS_TERMINATED: MCP 读取失败：进程已终止")
                        .to_string();
                    for (_, (_, tx)) in pending.waiters.drain() {
                        let _ = tx.send(Err(StdioWaiterError::ProcessExited(reason.clone())));
                    }
                }
                if let Ok(mut proc_guard) = handle.process.try_lock() {
                    if let Some(mut tree) = proc_guard.tree.take() {
                        tree.terminate();
                    }
                    let _ = proc_guard.child.start_kill();
                }
            }
        }
    }
}

#[tauri::command]
pub async fn mcp_stdio_kill(state: State<'_, McpStdioState>, pid: u32) -> Result<(), String> {
    crate::panic_guard::run_guarded_async("mcp_stdio_kill", async move {
        crate::app_lock::require_unlocked_async().await?;
        let sync_tree = lock_recover(&state.trees).remove(&pid);
        let handle = {
            let mut children = state.children.lock().await;
            children.remove(&pid)
        };
        if let Some(tree) = sync_tree {
            tree.terminate_async().await;
        }
        let Some(handle) = handle else {
            return Ok(());
        };
        handle.killed.store(true, Ordering::SeqCst);
        handle.cancel_read.notify_waiters();
        terminate_child_process(&handle).await
    })
    .await
}

#[cfg(test)]
#[path = "mcp_stdio_tests.rs"]
mod tests;

#[cfg(test)]
use tests::spawn_mcp_stdio_process_with_registry;

#[cfg(all(test, unix))]
#[path = "mcp_stdio_unix_tests.rs"]
mod unix_tests;

#[cfg(all(test, windows))]
#[path = "mcp_stdio_windows_tests.rs"]
mod windows_tests;

#[cfg(test)]
#[path = "mcp_stdio_w30_coverage_tests.rs"]
mod w30_coverage_tests;

#[cfg(test)]
#[path = "mcp_stdio_w3c2_tests.rs"]
mod w3c2_tests;

#[cfg(test)]
#[path = "mcp_stdio_w3c3_tests.rs"]
mod w3c3_tests;
