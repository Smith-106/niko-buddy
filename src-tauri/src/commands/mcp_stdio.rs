use std::collections::HashMap;
use std::path::Path;
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;
use std::time::Duration;

use serde::{Deserialize, Serialize};
use tauri::State;
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};
use tokio::io::{AsyncWriteExt, BufReader};
use tokio::process::{Child, ChildStdin, ChildStdout, Command};
use tokio::sync::{mpsc, oneshot, Mutex, Notify};

use super::mcp_stdio_registry::{
    canonical_sorted_env, collect_safe_inherited_env_from, compute_mcp_tuple_sha256,
    compute_resolved_launch_tuple_sha256, format_register_dialog_message, is_tuple_registered,
    list_registered_mcp_stdio, mcp_stdio_registry_path, normalize_optional_cwd,
    register_mcp_stdio_with_confirm, resolve_launch_spec, unregister_mcp_stdio_in_registry,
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

const MAX_MCP_STDIO_LINE_BYTES: usize = 16 * 1024 * 1024;
const MAX_MCP_STDIO_CHILDREN: usize = 16;
pub(crate) const DEFAULT_MCP_STDIO_TIMEOUT_MS: u64 = 90_000;
pub(crate) const MAX_MCP_STDIO_TIMEOUT_MS: u64 = 300_000;
const MAX_MCP_STDIO_WRITE_BYTES: usize = 4 * 1024 * 1024;
const MCP_STDIO_LEGACY_CHANNEL_CAPACITY: usize = 1024;

static NEXT_STDIO_REQUEST_TOKEN: AtomicU64 = AtomicU64::new(1);

type PendingResponseTx = oneshot::Sender<Result<String, String>>;

#[derive(Default)]
struct PendingStdioState {
    waiters: HashMap<String, (u64, PendingResponseTx)>,
    closed_error: Option<String>,
}

#[derive(Default)]
pub struct McpStdioState {
    /// 进程表锁仅用于查找/插入/摘除句柄，绝不跨 IO `.await` 持有。
    children: Arc<Mutex<HashMap<u32, Arc<McpChildHandle>>>>,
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

enum StdioIdKey {
    Id,
    Method,
    Result,
    Error,
    Other,
}

impl<'de> Deserialize<'de> for StdioIdKey {
    fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct V;
        impl<'de> serde::de::Visitor<'de> for V {
            type Value = StdioIdKey;
            fn expecting(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
                f.write_str("JSON-RPC field key")
            }
            fn visit_str<E: serde::de::Error>(self, v: &str) -> Result<Self::Value, E> {
                Ok(match v {
                    "id" => StdioIdKey::Id,
                    "method" => StdioIdKey::Method,
                    "result" => StdioIdKey::Result,
                    "error" => StdioIdKey::Error,
                    _ => StdioIdKey::Other,
                })
            }
        }
        deserializer.deserialize_identifier(V)
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum StdioJsonRpcId {
    String(String),
    Number(String),
}

impl StdioJsonRpcId {
    fn typed_key(&self) -> String {
        match self {
            Self::String(s) => format!("s:{s}"),
            Self::Number(n) => format!("n:{n}"),
        }
    }

    fn raw_str(&self) -> &str {
        match self {
            Self::String(s) => s.as_str(),
            Self::Number(n) => n.as_str(),
        }
    }

    fn matches_request_id(&self, request_id: &str) -> bool {
        if request_id.is_empty() {
            return false;
        }
        if let Some(rest) = request_id.strip_prefix("s:") {
            matches!(self, Self::String(s) if s == rest || s == request_id)
        } else if let Some(rest) = request_id.strip_prefix("n:") {
            matches!(self, Self::Number(n) if n == rest)
                || matches!(self, Self::String(s) if s == request_id)
        } else {
            self.raw_str() == request_id
        }
    }
}

struct StdioIdValue(Option<StdioJsonRpcId>);

impl<'de> Deserialize<'de> for StdioIdValue {
    fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct V;
        impl<'de> serde::de::Visitor<'de> for V {
            type Value = StdioIdValue;
            fn expecting(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
                f.write_str("JSON-RPC id")
            }
            fn visit_str<E: serde::de::Error>(self, v: &str) -> Result<Self::Value, E> {
                // 严禁 trim，保留字符串 id 原样字节以避免 `" 1 "` 与 `"1"` 碰撞。
                Ok(StdioIdValue(if v.is_empty() {
                    None
                } else {
                    Some(StdioJsonRpcId::String(v.to_string()))
                }))
            }
            fn visit_i64<E: serde::de::Error>(self, v: i64) -> Result<Self::Value, E> {
                Ok(StdioIdValue(Some(StdioJsonRpcId::Number(v.to_string()))))
            }
            fn visit_u64<E: serde::de::Error>(self, v: u64) -> Result<Self::Value, E> {
                Ok(StdioIdValue(Some(StdioJsonRpcId::Number(v.to_string()))))
            }
            fn visit_f64<E: serde::de::Error>(self, v: f64) -> Result<Self::Value, E> {
                if !v.is_finite() {
                    return Ok(StdioIdValue(None));
                }
                let canonical = if v == 0.0 {
                    "0".to_string()
                } else if v.fract() == 0.0
                    && (-9_007_199_254_740_991.0..=9_007_199_254_740_991.0).contains(&v)
                {
                    (v as i64).to_string()
                } else {
                    v.to_string()
                };
                Ok(StdioIdValue(Some(StdioJsonRpcId::Number(canonical))))
            }
            fn visit_bool<E: serde::de::Error>(self, _: bool) -> Result<Self::Value, E> {
                Ok(StdioIdValue(None))
            }
            fn visit_unit<E: serde::de::Error>(self) -> Result<Self::Value, E> {
                Ok(StdioIdValue(None))
            }
            fn visit_none<E: serde::de::Error>(self) -> Result<Self::Value, E> {
                Ok(StdioIdValue(None))
            }
            fn visit_seq<A: serde::de::SeqAccess<'de>>(
                self,
                mut seq: A,
            ) -> Result<Self::Value, A::Error> {
                while seq.next_element::<serde::de::IgnoredAny>()?.is_some() {}
                Ok(StdioIdValue(None))
            }
            fn visit_map<A: serde::de::MapAccess<'de>>(
                self,
                mut map: A,
            ) -> Result<Self::Value, A::Error> {
                while map
                    .next_entry::<serde::de::IgnoredAny, serde::de::IgnoredAny>()?
                    .is_some()
                {}
                Ok(StdioIdValue(None))
            }
        }
        deserializer.deserialize_any(V)
    }
}

struct MinimalStdioId {
    id: Option<StdioJsonRpcId>,
    has_method: bool,
    has_result: bool,
    has_error: bool,
}

impl MinimalStdioId {
    fn response_key(self) -> Option<String> {
        if !self.has_method && (self.has_result || self.has_error) {
            self.id.map(|id| id.typed_key())
        } else {
            None
        }
    }
}

impl<'de> Deserialize<'de> for MinimalStdioId {
    fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct V;
        impl<'de> serde::de::Visitor<'de> for V {
            type Value = MinimalStdioId;
            fn expecting(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
                f.write_str("JSON-RPC object")
            }
            fn visit_map<A: serde::de::MapAccess<'de>>(
                self,
                mut map: A,
            ) -> Result<Self::Value, A::Error> {
                let mut id = None;
                let mut has_method = false;
                let mut has_result = false;
                let mut has_error = false;
                while let Some(key) = map.next_key::<StdioIdKey>()? {
                    match key {
                        StdioIdKey::Id => {
                            id = map.next_value::<StdioIdValue>()?.0;
                        }
                        StdioIdKey::Method => {
                            let _ = map.next_value::<serde::de::IgnoredAny>()?;
                            has_method = true;
                        }
                        StdioIdKey::Result => {
                            let _ = map.next_value::<serde::de::IgnoredAny>()?;
                            has_result = true;
                        }
                        StdioIdKey::Error => {
                            let _ = map.next_value::<serde::de::IgnoredAny>()?;
                            has_error = true;
                        }
                        StdioIdKey::Other => {
                            let _ = map.next_value::<serde::de::IgnoredAny>()?;
                        }
                    }
                }
                Ok(MinimalStdioId {
                    id,
                    has_method,
                    has_result,
                    has_error,
                })
            }
        }
        deserializer.deserialize_map(V)
    }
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

fn fail_all_pending(pending: &Arc<std::sync::Mutex<PendingStdioState>>, err_msg: String) {
    let (reason, waiters) = {
        let mut guard = pending.lock().unwrap_or_else(|e| e.into_inner());
        if guard.closed_error.is_none() {
            guard.closed_error = Some(err_msg.clone());
        }
        let reason = guard.closed_error.clone().unwrap_or(err_msg);
        let drained: Vec<PendingResponseTx> =
            guard.waiters.drain().map(|(_, (_, tx))| tx).collect();
        (reason, drained)
    };
    for tx in waiters {
        let _ = tx.send(Err(reason.clone()));
    }
}

fn spawn_stdout_reader_pump(
    stdout: ChildStdout,
    pending: Arc<std::sync::Mutex<PendingStdioState>>,
    legacy_tx: mpsc::Sender<Result<String, String>>,
    stderr: Arc<McpStderrCapture>,
) -> tokio::task::AbortHandle {
    let join = tokio::spawn(async move {
        let mut reader = BufReader::new(stdout);
        let mut partial = Vec::new();
        let mut discarding_overflow = false;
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
                        let mut guard = pending.lock().unwrap_or_else(|e| e.into_inner());
                        guard.waiters.remove(&id_key).map(|(_, tx)| tx)
                    });
                    if let Some(tx) = matched_waiter {
                        let _ = tx.send(Ok(line));
                    } else {
                        let _ = legacy_tx.try_send(Ok(line));
                    }
                }
                Ok(None) => {
                    let stderr_tail = stderr.tail().await;
                    let err_msg = format_mcp_error_with_stderr(
                        "MCP 读取失败：进程已结束",
                        stderr_tail.as_deref(),
                    );
                    fail_all_pending(&pending, err_msg);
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

impl McpChildHandle {
    fn new(
        stdin: ChildStdin,
        stdout: ChildStdout,
        stderr: McpStderrCapture,
        child: Child,
        tree: Option<ProcessTree>,
    ) -> Arc<Self> {
        let pending = Arc::new(std::sync::Mutex::new(PendingStdioState::default()));
        let (legacy_tx, legacy_rx) = mpsc::channel(MCP_STDIO_LEGACY_CHANNEL_CAPACITY);
        let stderr = Arc::new(stderr);
        let reader_abort =
            spawn_stdout_reader_pump(stdout, Arc::clone(&pending), legacy_tx, Arc::clone(&stderr));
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
        #[allow(unused_imports)]
        use std::os::windows::process::CommandExt;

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
        let _ = terminate_child_process(&dead).await;
    }
}

#[cfg(test)]
async fn spawn_mcp_stdio_process(
    state: &McpStdioState,
    options: McpStdioSpawnOptions,
) -> Result<u32, String> {
    let missing_registry = std::env::temp_dir().join(format!(
        "nb-mcp-stdio-missing-registry-{}-{}.json",
        std::process::id(),
        uuid::Uuid::new_v4().simple()
    ));
    spawn_mcp_stdio_process_with_registry(state, &missing_registry, options).await
}

async fn spawn_mcp_stdio_process_with_registry(
    state: &McpStdioState,
    registry_path: &Path,
    options: McpStdioSpawnOptions,
) -> Result<u32, String> {
    let registry_path_owned = registry_path.to_path_buf();
    let (launch_spec, normalized_cwd, options_env) = tokio::task::spawn_blocking(move || {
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
    .await
    .map_err(|e| format!("MCP 启动前置校验任务失败：{e}"))??;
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
    let mut child = cmd.spawn().map_err(|e| format!("MCP 启动失败：{e}"))?;
    let pid = child.id().ok_or("MCP 启动失败：无法获取进程 ID")?;
    let tree = process_tree::attach_pid(pid);
    let stdin = child.stdin.take().ok_or("MCP 启动失败：无法打开 stdin")?;
    let stdout = child.stdout.take().ok_or("MCP 启动失败：无法打开 stdout")?;
    let stderr = spawn_stderr_capture(child.stderr.take().ok_or("MCP 启动失败：无法打开 stderr")?);

    let handle = McpChildHandle::new(stdin, stdout, stderr, child, tree);

    let inserted = {
        let mut children = state.children.lock().await;
        if children.len() >= MAX_MCP_STDIO_CHILDREN {
            false
        } else {
            children.insert(pid, Arc::clone(&handle));
            true
        }
    };
    if !inserted {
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
            .ok_or_else(|| format!("MCP 写入失败：未找到进程 {pid}"))?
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
            let mut guard = self.pending.lock().unwrap_or_else(|e| e.into_inner());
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
        .ok_or_else(|| "MCP 请求失败：请求载荷缺少有效的 JSON-RPC id".to_string())?;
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
            .ok_or_else(|| format!("MCP 请求失败：未找到进程 {pid}"))?
    };
    if handle.killed.load(Ordering::SeqCst) {
        return Err("MCP 请求失败：进程已终止".to_string());
    }

    // 先在 pending 表中注册 oneshot 再写 stdin，杜绝极快响应导致的唤醒丢失竞态；同 key 重复在途一律 fail-closed。
    let (rx, token) = {
        let mut guard = handle.pending.lock().unwrap_or_else(|e| e.into_inner());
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
            if err.contains("进程已结束") {
                cleanup_dead_handle(state, pid, &handle).await;
            }
            Err(err)
        }
        Ok(Err(_)) => {
            waiter_guard.disarm();
            let closed_err = {
                let guard = handle.pending.lock().unwrap_or_else(|e| e.into_inner());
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
        let mut guard = handle.pending.lock().unwrap_or_else(|e| e.into_inner());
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

#[tauri::command]
pub async fn mcp_stdio_register(
    app: tauri::AppHandle,
    options: McpStdioSpawnOptions,
) -> Result<McpStdioRegisteredEntry, String> {
    crate::panic_guard::run_guarded_async("mcp_stdio_register", async move {
        crate::app_lock::require_unlocked_async().await?;
        let registry_path = mcp_stdio_registry_path(&app)?;
        register_mcp_stdio_with_confirm(&registry_path, options, |prepared| {
            let message = format_register_dialog_message(prepared);
            let app_handle = app.clone();
            async move {
                let (tx, rx) = tokio::sync::oneshot::channel::<bool>();
                app_handle
                    .dialog()
                    .message(message)
                    .title("确认授权 MCP 本地子进程")
                    .kind(MessageDialogKind::Warning)
                    .buttons(MessageDialogButtons::OkCancel)
                    .show(move |confirmed| {
                        let _ = tx.send(confirmed);
                    });
                rx.await.unwrap_or(false)
            }
        })
        .await
    })
    .await
}

#[tauri::command]
pub async fn mcp_stdio_unregister(
    app: tauri::AppHandle,
    tuple_sha256: Option<String>,
    options: Option<McpStdioSpawnOptions>,
) -> Result<bool, String> {
    crate::panic_guard::run_guarded_async("mcp_stdio_unregister", async move {
        crate::app_lock::require_unlocked_async().await?;
        let registry_path = mcp_stdio_registry_path(&app)?;
        tokio::task::spawn_blocking(move || {
            crate::panic_guard::run_guarded("mcp_stdio_unregister", || {
                unregister_mcp_stdio_in_registry(&registry_path, tuple_sha256, options)
            })
        })
        .await
        .map_err(|e| format!("mcp_stdio_unregister blocking task join error: {e}"))?
    })
    .await
}

#[tauri::command]
pub async fn mcp_stdio_list_registered(
    app: tauri::AppHandle,
) -> Result<Vec<McpStdioRegisteredEntry>, String> {
    crate::panic_guard::run_guarded_async("mcp_stdio_list_registered", async move {
        crate::app_lock::require_unlocked_async().await?;
        let registry_path = mcp_stdio_registry_path(&app)?;
        tokio::task::spawn_blocking(move || {
            crate::panic_guard::run_guarded("mcp_stdio_list_registered", || {
                list_registered_mcp_stdio(&registry_path)
            })
        })
        .await
        .map_err(|e| format!("mcp_stdio_list_registered blocking task join error: {e}"))?
    })
    .await
}

#[tauri::command]
pub async fn mcp_stdio_spawn(
    app: tauri::AppHandle,
    state: State<'_, McpStdioState>,
    options: McpStdioSpawnOptions,
) -> Result<u32, String> {
    crate::panic_guard::run_guarded_async("mcp_stdio_spawn", async move {
        crate::app_lock::require_unlocked_async().await?;
        let registry_path = mcp_stdio_registry_path(&app)?;
        spawn_mcp_stdio_process_with_registry(&state, &registry_path, options).await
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
                .ok_or_else(|| format!("MCP 读取失败：未找到进程 {pid}"))?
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
                    let guard = handle.pending.lock().unwrap_or_else(|e| e.into_inner());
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
    /// 应用退出时的同步急停：非阻塞 `try_lock` 终止各 MCP 子进程树并触发直接子进程强杀。
    pub fn stop_sync(&self) {
        if let Ok(mut children) = self.children.try_lock() {
            for (_, handle) in children.drain() {
                handle.killed.store(true, Ordering::SeqCst);
                handle.cancel_read.notify_waiters();
                handle.reader_abort.abort();
                if let Ok(mut pending) = handle.pending.try_lock() {
                    if pending.closed_error.is_none() {
                        pending.closed_error = Some("MCP 读取失败：进程已终止".to_string());
                    }
                    let reason = pending
                        .closed_error
                        .clone()
                        .unwrap_or_else(|| "MCP 读取失败：进程已终止".to_string());
                    for (_, (_, tx)) in pending.waiters.drain() {
                        let _ = tx.send(Err(reason.clone()));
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
        let handle = {
            let mut children = state.children.lock().await;
            children.remove(&pid)
        };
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
mod tests {
    use std::path::PathBuf;

    use super::*;

    #[test]
    fn validate_spawn_inputs_rejects_empty_and_control_chars() {
        assert!(validate_spawn_inputs("", &[], None).is_err());
        assert!(validate_spawn_inputs("   ", &[], None).is_err());
        assert!(validate_spawn_inputs("npx\nwhoami", &[], None).is_err());
        assert!(validate_spawn_inputs("npx\r", &[], None).is_err());
        assert!(validate_spawn_inputs("npx\0", &[], None).is_err());
        assert!(validate_spawn_inputs("npx", &["ok".into(), "bad\narg".into()], None).is_err());
        assert!(validate_spawn_inputs("npx", &["bad\0arg".into()], None).is_err());
        assert!(validate_spawn_inputs("npx", &[], Some("dir\r\n")).is_err());

        let (cmd, cwd) = validate_spawn_inputs("  npx  ", &["-y".into()], Some("  ")).unwrap();
        assert_eq!(cmd, "npx");
        assert_eq!(cwd, None);
    }

    #[tokio::test]
    async fn spawn_enforces_agent_gate_and_isolates_distinct_servers() {
        let _serial = crate::agent_gate::gate_test_serial_async().await;
        let temp_root = std::env::temp_dir().join(format!(
            "nb-mcp-gate-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(temp_root.join(".novel/audit")).unwrap();
        crate::agent_gate::set_gate_project_root(temp_root.clone());
        crate::agent_gate::__reset_state_for_test();

        let state = McpStdioState::default();
        // 受保护 command 必被 agent_gate 硬拒绝
        let err_cmd = spawn_mcp_stdio_process(
            &state,
            McpStdioSpawnOptions {
                command: "QM/evil-tool.exe".to_string(),
                args: None,
                cwd: None,
                env: None,
            },
        )
        .await
        .unwrap_err();
        assert!(
            err_cmd.starts_with(crate::agent_gate::GATE_DENIED_PREFIX),
            "受保护 command 必须被 gate 拒绝：{err_cmd}"
        );

        // 受保护 cwd 必被 agent_gate 硬拒绝
        let err_cwd = spawn_mcp_stdio_process(
            &state,
            McpStdioSpawnOptions {
                command: "npx".to_string(),
                args: Some(vec!["-y".into(), "server-memory".into()]),
                cwd: Some(r"C:\proj\CANON".to_string()),
                env: None,
            },
        )
        .await
        .unwrap_err();
        assert!(
            err_cwd.starts_with(crate::agent_gate::GATE_DENIED_PREFIX),
            "受保护 cwd 必须被 gate 拒绝：{err_cwd}"
        );

        // 3 个以上不同 MCP 服务（不同 args 或 cwd）拥有不同指纹，不得误触发循环熔断
        for idx in 0..(crate::agent_gate::LOOP_THRESHOLD + 2) {
            let target = build_mcp_gate_target(
                "npx",
                &["-y".to_string(), format!("@mcp/server-{idx}")],
                Some(&format!("/work/server-{idx}")),
            );
            let out = crate::agent_gate::gate_authorize(
                "runCommand",
                &target,
                crate::agent_gate::GateActor::Cli,
            );
            assert!(
                out.may_proceed(),
                "不同 MCP 服务 {idx} 不得触发误熔断：{}",
                out.reason
            );
        }

        let _ = std::fs::remove_dir_all(&temp_root);
    }

    #[tokio::test]
    async fn read_line_bounded_enforces_limit_and_clears_partial() {
        let (mut writer, reader_stream) = tokio::io::duplex(256);
        let mut reader = BufReader::new(reader_stream);
        let mut partial = Vec::new();
        let mut discarding_overflow = false;

        writer.write_all(b"12345678\r\n").await.unwrap();
        let exact = read_line_bounded(&mut reader, &mut partial, &mut discarding_overflow, 8)
            .await
            .expect("正好达到上限的合法行应放行");
        assert_eq!(exact.as_deref(), Some("12345678"));
        assert!(partial.is_empty());
        assert!(!discarding_overflow);

        writer.write_all(b"123456789\nnext-ok\n").await.unwrap();
        let overflow = read_line_bounded(&mut reader, &mut partial, &mut discarding_overflow, 8)
            .await
            .unwrap_err();
        assert!(overflow.contains("超过上限"), "{overflow}");
        assert!(partial.is_empty(), "超限后必须清空 partial 缓冲");
        assert!(!discarding_overflow);

        let next = read_line_bounded(&mut reader, &mut partial, &mut discarding_overflow, 8)
            .await
            .expect("超限行之后的下一行应可继续读取");
        assert_eq!(next.as_deref(), Some("next-ok"));
    }

    #[tokio::test]
    async fn read_line_bounded_preserves_partial_across_timeout_and_detects_eof() {
        let (mut writer, reader_stream) = tokio::io::duplex(256);
        let mut reader = BufReader::new(reader_stream);
        let mut partial = Vec::new();
        let mut discarding_overflow = false;

        writer.write_all(b"{\"jsonrpc\":\"2.0\",").await.unwrap();
        let timed_out = tokio::time::timeout(
            Duration::from_millis(25),
            read_line_bounded(&mut reader, &mut partial, &mut discarding_overflow, 1024),
        )
        .await;
        assert!(timed_out.is_err(), "未收到换行符前应触发超时");
        assert_eq!(
            partial.as_slice(),
            b"{\"jsonrpc\":\"2.0\",".as_slice(),
            "超时后半行字节必须保留在 partial 中"
        );
        assert!(!discarding_overflow);

        writer.write_all(b"\"id\":1}\n").await.unwrap();
        let completed =
            read_line_bounded(&mut reader, &mut partial, &mut discarding_overflow, 1024)
                .await
                .expect("补齐换行后应返回完整一行");
        assert_eq!(completed.as_deref(), Some("{\"jsonrpc\":\"2.0\",\"id\":1}"));
        assert!(partial.is_empty());

        drop(writer);
        let eof = read_line_bounded(&mut reader, &mut partial, &mut discarding_overflow, 1024)
            .await
            .expect("EOF 返回 Ok(None)");
        assert_eq!(eof, None);
    }

    #[tokio::test]
    async fn read_line_bounded_drains_cross_chunk_overflow_and_recovers_after_timeout() {
        // 1) 多 chunk 超长行（无 `\n` 的首 chunk 已触发超限，后续 chunk 含残片与 `\n`，紧跟合法短 JSON 行）。
        let (mut writer, reader_stream) = tokio::io::duplex(256);
        let mut reader = BufReader::with_capacity(8, reader_stream);
        let mut partial = Vec::new();
        let mut discarding_overflow = false;

        let producer = tokio::spawn(async move {
            writer.write_all(b"123456").await.unwrap();
            tokio::time::sleep(Duration::from_millis(10)).await;
            writer.write_all(b"789012").await.unwrap();
            tokio::time::sleep(Duration::from_millis(10)).await;
            writer
                .write_all(b"TAIL-GARBAGE\n{\"id\":2}\n")
                .await
                .unwrap();
        });

        let overflow = read_line_bounded(&mut reader, &mut partial, &mut discarding_overflow, 8)
            .await
            .unwrap_err();
        assert!(overflow.contains("超过上限"), "{overflow}");
        assert!(partial.is_empty());
        assert!(!discarding_overflow);

        let next = read_line_bounded(&mut reader, &mut partial, &mut discarding_overflow, 64)
            .await
            .expect("排空超长行后应读到完整下一帧，不得出现 TAIL-GARBAGE 错位");
        assert_eq!(next.as_deref(), Some("{\"id\":2}"));
        producer.await.unwrap();

        // 2) 超限排空过程中遇 timeout 取消：下次读取仍先排空至 `\n` 并报错，再下一读才返回合法帧。
        let (mut writer2, reader_stream2) = tokio::io::duplex(256);
        let mut reader2 = BufReader::with_capacity(8, reader_stream2);
        let mut partial2 = Vec::new();
        let mut discarding2 = false;

        writer2.write_all(b"0123456789ABCDEF").await.unwrap();
        let timed_out = tokio::time::timeout(
            Duration::from_millis(30),
            read_line_bounded(&mut reader2, &mut partial2, &mut discarding2, 8),
        )
        .await;
        assert!(timed_out.is_err(), "未见到换行前排空应超时");
        assert!(
            discarding2,
            "超时取消时必须保持 discarding_overflow=true，防止残片被当成下一帧"
        );
        assert!(partial2.is_empty());

        writer2
            .write_all(b"STILL-OVERFLOW\n{\"id\":3}\n")
            .await
            .unwrap();
        let drained_err = read_line_bounded(&mut reader2, &mut partial2, &mut discarding2, 8)
            .await
            .unwrap_err();
        assert!(drained_err.contains("超过上限"), "{drained_err}");
        assert!(!discarding2);

        let clean = read_line_bounded(&mut reader2, &mut partial2, &mut discarding2, 64)
            .await
            .expect("排空完成后应读到干净的下一帧");
        assert_eq!(clean.as_deref(), Some("{\"id\":3}"));
    }

    #[test]
    fn validate_spawn_env_blocks_dangerous_keys_and_control_chars() {
        let mut safe = HashMap::new();
        safe.insert("MCP_LOG_LEVEL".to_string(), "info".to_string());
        safe.insert(
            "OPENAI_API_BASE".to_string(),
            "https://example.com".to_string(),
        );
        validate_spawn_env(&safe).expect("normal env vars should pass");

        let secret_val = "super-secret-env-payload";
        for forbidden_key in [
            "LD_PRELOAD",
            "ld_preload",
            "LD_LIBRARY_PATH",
            "LD_AUDIT",
            "LD_DEBUG",
            "DYLD_INSERT_LIBRARIES",
            "dyld_library_path",
            "NODE_OPTIONS",
            "node_extra_ca_certs",
            "PYTHONSTARTUP",
            "PYTHONPATH",
            "pythonhome",
            "RUBYOPT",
            "RUBYLIB",
            "PERL5OPT",
            "PERL5LIB",
            "BASH_ENV",
            "BASH_FUNC_evil%%",
            "ENV",
            "IFS",
            "COMSPEC",
            "PATHEXT",
            "PROMPT_COMMAND",
            "ELECTRON_RUN_AS_NODE",
            "PATH",
            "path",
            "APPDATA",
            "USERPROFILE",
        ] {
            let mut env = HashMap::new();
            env.insert(forbidden_key.to_string(), secret_val.to_string());
            let err = validate_spawn_env(&env).expect_err("dangerous env var must be rejected");
            assert!(err.contains("禁止覆写"), "key={forbidden_key}, err={err}");
            assert!(
                !err.contains(secret_val),
                "error must never echo env value: {err}"
            );
        }

        for (bad_k, bad_v) in [
            ("", "ok"),
            ("   ", "ok"),
            ("BAD=KEY", "ok"),
            ("BAD\0KEY", "ok"),
            ("BAD\nKEY", "ok"),
            ("OK_KEY", "bad\0val"),
            ("OK_KEY", "bad\nval"),
        ] {
            let mut env = HashMap::new();
            env.insert(bad_k.to_string(), bad_v.to_string());
            assert!(
                validate_spawn_env(&env).is_err(),
                "invalid env ({bad_k:?}, {bad_v:?}) must be rejected"
            );
        }
    }

    #[tokio::test]
    async fn mcp_stdio_enforces_concurrency_write_size_and_timeout_limits() {
        assert_eq!(MAX_MCP_STDIO_CHILDREN, 16);
        assert_eq!(MAX_MCP_STDIO_TIMEOUT_MS, 300_000);
        assert_eq!(MAX_MCP_STDIO_WRITE_BYTES, 4 * 1024 * 1024);

        assert!(ensure_child_capacity(MAX_MCP_STDIO_CHILDREN - 1).is_ok());
        assert!(ensure_child_capacity(MAX_MCP_STDIO_CHILDREN).is_err());

        assert_eq!(
            clamp_mcp_read_timeout_ms(None),
            DEFAULT_MCP_STDIO_TIMEOUT_MS
        );
        assert_eq!(clamp_mcp_read_timeout_ms(Some(0)), 1);
        assert_eq!(
            clamp_mcp_read_timeout_ms(Some(999_999)),
            MAX_MCP_STDIO_TIMEOUT_MS
        );
        assert_eq!(clamp_mcp_read_timeout_ms(Some(5_000)), 5_000);

        let state = McpStdioState::default();
        let oversized = "x".repeat(MAX_MCP_STDIO_WRITE_BYTES + 1);
        let write_err = write_mcp_stdio_payload(&state, 42, &oversized)
            .await
            .expect_err("oversized write payload must be rejected");
        assert!(write_err.contains("载荷体积超过上限"), "{write_err}");

        let _serial = crate::agent_gate::gate_test_serial_async().await;
        let protected_err = check_resolved_program_gate(Path::new("/proj/QM/hidden-tool"))
            .expect_err("resolved protected target must be blocked by agent_gate");
        assert!(
            protected_err.starts_with(crate::agent_gate::GATE_DENIED_PREFIX),
            "{protected_err}"
        );
    }

    struct RegistryTestDir(PathBuf);

    impl RegistryTestDir {
        fn new(tag: &str) -> Self {
            let dir = std::env::temp_dir().join(format!(
                "nb-mcp-registry-{tag}-{}-{}",
                std::process::id(),
                uuid::Uuid::new_v4().simple()
            ));
            std::fs::create_dir_all(&dir).unwrap();
            Self(dir)
        }
    }

    impl Drop for RegistryTestDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    fn create_test_executable(dir: &Path, base_name: &str) -> PathBuf {
        #[cfg(windows)]
        {
            let path = dir.join(format!("{base_name}.cmd"));
            std::fs::write(&path, "@echo off\r\necho mcp-ok\r\n").unwrap();
            path
        }
        #[cfg(not(windows))]
        {
            use std::os::unix::fs::PermissionsExt;
            let path = dir.join(base_name);
            std::fs::write(&path, "#!/bin/sh\necho mcp-ok\n").unwrap();
            let mut perms = std::fs::metadata(&path).unwrap().permissions();
            perms.set_mode(0o755);
            std::fs::set_permissions(&path, perms).unwrap();
            path
        }
    }

    #[test]
    fn canonical_tuple_hash_is_deterministic_and_sensitive_to_every_component() {
        let mut env_a = HashMap::new();
        env_a.insert(" B_KEY ".to_string(), "val2".to_string());
        env_a.insert("A_KEY".to_string(), "val1".to_string());

        let mut env_b = HashMap::new();
        env_b.insert("A_KEY".to_string(), "val1".to_string());
        env_b.insert("B_KEY".to_string(), "val2".to_string());

        let base = compute_mcp_tuple_sha256(
            "node",
            "/usr/bin/node",
            None,
            &["a".to_string(), "bc".to_string()],
            Some("/work"),
            &canonical_sorted_env(Some(&env_a)),
        );
        let reordered = compute_mcp_tuple_sha256(
            "node",
            "/usr/bin/node",
            None,
            &["a".to_string(), "bc".to_string()],
            Some("/work"),
            &canonical_sorted_env(Some(&env_b)),
        );
        assert_eq!(base, reordered);

        // 长度前缀与字段分离防碰撞：["a", "bc"] != ["ab", "c"]
        let split_args = compute_mcp_tuple_sha256(
            "node",
            "/usr/bin/node",
            None,
            &["ab".to_string(), "c".to_string()],
            Some("/work"),
            &canonical_sorted_env(Some(&env_a)),
        );
        assert_ne!(base, split_args);

        let diff_cmd = compute_mcp_tuple_sha256(
            "node2",
            "/usr/bin/node",
            None,
            &["a".to_string(), "bc".to_string()],
            Some("/work"),
            &canonical_sorted_env(Some(&env_a)),
        );
        assert_ne!(base, diff_cmd);

        let diff_prog = compute_mcp_tuple_sha256(
            "node",
            "/opt/node",
            None,
            &["a".to_string(), "bc".to_string()],
            Some("/work"),
            &canonical_sorted_env(Some(&env_a)),
        );
        assert_ne!(base, diff_prog);

        let diff_shim = compute_mcp_tuple_sha256(
            "node",
            "/usr/bin/node",
            Some("/opt/bin/mcp.cmd"),
            &["a".to_string(), "bc".to_string()],
            Some("/work"),
            &canonical_sorted_env(Some(&env_a)),
        );
        assert_ne!(base, diff_shim);

        let diff_cwd = compute_mcp_tuple_sha256(
            "node",
            "/usr/bin/node",
            None,
            &["a".to_string(), "bc".to_string()],
            None,
            &canonical_sorted_env(Some(&env_a)),
        );
        assert_ne!(base, diff_cwd);

        let mut env_tampered = env_b.clone();
        env_tampered.insert("B_KEY".to_string(), "val2-tampered".to_string());
        let diff_env_val = compute_mcp_tuple_sha256(
            "node",
            "/usr/bin/node",
            None,
            &["a".to_string(), "bc".to_string()],
            Some("/work"),
            &canonical_sorted_env(Some(&env_tampered)),
        );
        assert_ne!(base, diff_env_val);
    }

    #[tokio::test]
    async fn register_validates_before_dialog_and_rejects_decline() {
        let _serial = crate::agent_gate::gate_test_serial_async().await;
        let tmp = RegistryTestDir::new("validate-decline");
        let registry_path = tmp.0.join(".rust-internal").join("mcp-stdio-registry.json");

        // 1) 非法环境变量在弹窗前即拒绝，绝不弹窗
        let mut confirm_called = false;
        let mut bad_env = HashMap::new();
        bad_env.insert("NODE_OPTIONS".to_string(), "--inspect".to_string());
        let env_err = register_mcp_stdio_with_confirm(
            &registry_path,
            McpStdioSpawnOptions {
                command: "node".to_string(),
                args: None,
                cwd: None,
                env: Some(bad_env),
            },
            |_| {
                confirm_called = true;
                async { true }
            },
        )
        .await
        .unwrap_err();
        assert!(env_err.contains("禁止覆写"), "{env_err}");
        assert!(!confirm_called, "输入校验失败时不得弹出确认框");

        // 2) 受保护路径在弹窗前即拒绝
        let mut gate_called = false;
        let gate_err = register_mcp_stdio_with_confirm(
            &registry_path,
            McpStdioSpawnOptions {
                command: "QM/evil-mcp".to_string(),
                args: None,
                cwd: None,
                env: None,
            },
            |_| {
                gate_called = true;
                async { true }
            },
        )
        .await
        .unwrap_err();
        assert!(
            gate_err.starts_with(crate::agent_gate::GATE_DENIED_PREFIX),
            "{gate_err}"
        );
        assert!(!gate_called, "受保护路径拒绝时不得弹出确认框");

        // 3) 真实可执行文件拒绝弹窗 -> MCP_STDIO_REGISTER_DECLINED 且不写盘
        let bin = create_test_executable(&tmp.0, "safe-mcp");
        let decline_err = register_mcp_stdio_with_confirm(
            &registry_path,
            McpStdioSpawnOptions {
                command: bin.to_string_lossy().into_owned(),
                args: Some(vec!["--stdio".to_string()]),
                cwd: Some(tmp.0.to_string_lossy().into_owned()),
                env: None,
            },
            |_| async { false },
        )
        .await
        .unwrap_err();
        assert!(
            decline_err.contains("MCP_STDIO_REGISTER_DECLINED"),
            "{decline_err}"
        );
        assert!(!registry_path.exists(), "拒绝授权时不得生成登记表文件");
    }

    #[tokio::test]
    async fn register_persists_no_plaintext_env_and_list_unregister_work() {
        let _serial = crate::agent_gate::gate_test_serial_async().await;
        let tmp = RegistryTestDir::new("persist-no-env");
        let registry_path = tmp.0.join(".rust-internal").join("mcp-stdio-registry.json");
        let bin = create_test_executable(&tmp.0, "safe-mcp-server");

        let secret_val = "SECRET-TOKEN-VALUE-MUST-NOT-LEAK";
        let mut env = HashMap::new();
        env.insert("Z_TOKEN".to_string(), secret_val.to_string());
        env.insert(" A_MODE ".to_string(), "prod".to_string());

        let entry = register_mcp_stdio_with_confirm(
            &registry_path,
            McpStdioSpawnOptions {
                command: bin.to_string_lossy().into_owned(),
                args: Some(vec!["--mode".to_string(), "stdio".to_string()]),
                cwd: Some(tmp.0.to_string_lossy().into_owned()),
                env: Some(env.clone()),
            },
            |prepared| {
                let msg = format_register_dialog_message(prepared);
                assert!(!msg.contains(secret_val), "弹窗正文绝不可回显明文 env 值");
                assert!(msg.contains("Z_TOKEN"));
                async { true }
            },
        )
        .await
        .expect("确认后应成功登记");

        assert_eq!(entry.env_keys, vec!["A_MODE", "Z_TOKEN"]);
        assert_eq!(entry.args, vec!["--mode", "stdio"]);
        assert!(!entry.tuple_sha256.is_empty());
        assert!(!entry.registered_at.is_empty());

        let raw_json = std::fs::read_to_string(&registry_path).unwrap();
        assert!(
            !raw_json.contains(secret_val),
            "登记表文件绝不可持久化明文 env 值"
        );
        assert!(
            !raw_json.contains("prod"),
            "登记表文件绝不可持久化任何 env 值"
        );
        assert!(raw_json.contains("Z_TOKEN"));

        let listed = list_registered_mcp_stdio(&registry_path).unwrap();
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0], entry);
        let listed_json = serde_json::to_string(&listed).unwrap();
        assert!(!listed_json.contains(secret_val));

        // 错误哈希注销返回 false，不误删
        assert!(
            !unregister_mcp_stdio_in_registry(&registry_path, Some("0000".to_string()), None)
                .unwrap()
        );
        assert_eq!(list_registered_mcp_stdio(&registry_path).unwrap().len(), 1);

        // 按 options 注销成功并清空列表
        assert!(unregister_mcp_stdio_in_registry(
            &registry_path,
            None,
            Some(McpStdioSpawnOptions {
                command: bin.to_string_lossy().into_owned(),
                args: Some(vec!["--mode".to_string(), "stdio".to_string()]),
                cwd: Some(tmp.0.to_string_lossy().into_owned()),
                env: Some(env),
            }),
        )
        .unwrap());
        assert!(list_registered_mcp_stdio(&registry_path)
            .unwrap()
            .is_empty());
        assert!(
            !unregister_mcp_stdio_in_registry(&registry_path, Some(entry.tuple_sha256), None)
                .unwrap()
        );
    }

    #[tokio::test]
    async fn spawn_enforces_registry_and_rejects_tampered_4_tuples() {
        let _serial = crate::agent_gate::gate_test_serial_async().await;
        let tmp = RegistryTestDir::new("spawn-gate");
        std::fs::create_dir_all(tmp.0.join(".novel/audit")).unwrap();
        crate::agent_gate::set_gate_project_root(tmp.0.clone());
        crate::agent_gate::__reset_state_for_test();

        let registry_path = tmp.0.join(".rust-internal").join("mcp-stdio-registry.json");
        let state = McpStdioState::default();

        // 1) 未登记且不存在的虚构命令必须返回 MCP_STDIO_NOT_REGISTERED（而非 ENOENT）
        let missing_err = spawn_mcp_stdio_process_with_registry(
            &state,
            &registry_path,
            McpStdioSpawnOptions {
                command: "nonexistent-smoke-mcp-command-xyz".to_string(),
                args: None,
                cwd: None,
                env: None,
            },
        )
        .await
        .unwrap_err();
        assert!(
            missing_err.contains("MCP_STDIO_NOT_REGISTERED"),
            "未登记虚构命令应返回 MCP_STDIO_NOT_REGISTERED：{missing_err}"
        );

        // 2) 登记真实可执行文件
        let bin = create_test_executable(&tmp.0, "registered-mcp");
        let mut env = HashMap::new();
        env.insert("MCP_ENV_KEY".to_string(), "original-secret".to_string());
        let registered_opts = McpStdioSpawnOptions {
            command: bin.to_string_lossy().into_owned(),
            args: Some(vec!["--flag".to_string(), "one".to_string()]),
            cwd: Some(tmp.0.to_string_lossy().into_owned()),
            env: Some(env.clone()),
        };
        let entry =
            register_mcp_stdio_with_confirm(&registry_path, registered_opts.clone(), |_| async {
                true
            })
            .await
            .unwrap();

        // 3) 篡改 args / cwd / env 值 / 额外 env 键 均必须返回 MCP_STDIO_NOT_REGISTERED
        let mut tampered_env = env.clone();
        tampered_env.insert("MCP_ENV_KEY".to_string(), "tampered-secret".to_string());
        for (label, tampered_opts) in [
            (
                "args",
                McpStdioSpawnOptions {
                    args: Some(vec!["--flag".to_string(), "two".to_string()]),
                    ..registered_opts.clone()
                },
            ),
            (
                "cwd",
                McpStdioSpawnOptions {
                    cwd: None,
                    ..registered_opts.clone()
                },
            ),
            (
                "env_value",
                McpStdioSpawnOptions {
                    env: Some(tampered_env),
                    ..registered_opts.clone()
                },
            ),
            (
                "env_absent",
                McpStdioSpawnOptions {
                    env: None,
                    ..registered_opts.clone()
                },
            ),
        ] {
            let err = spawn_mcp_stdio_process_with_registry(&state, &registry_path, tampered_opts)
                .await
                .unwrap_err();
            assert!(
                err.contains("MCP_STDIO_NOT_REGISTERED"),
                "篡改 {label} 必须触发 MCP_STDIO_NOT_REGISTERED：{err}"
            );
        }

        // 4) 完全匹配登记 4 元组时放行 spawn
        let pid =
            spawn_mcp_stdio_process_with_registry(&state, &registry_path, registered_opts.clone())
                .await
                .expect("已登记且未篡改的 4 元组应允许 spawn");
        if let Some(handle) = {
            let mut children = state.children.lock().await;
            children.remove(&pid)
        } {
            let _ = terminate_child_process(&handle).await;
        }

        // 5) 按 tuple_sha256 注销后，原配置再次 spawn 也被拦截
        assert!(
            unregister_mcp_stdio_in_registry(&registry_path, Some(entry.tuple_sha256), None)
                .unwrap()
        );
        let after_unreg =
            spawn_mcp_stdio_process_with_registry(&state, &registry_path, registered_opts)
                .await
                .unwrap_err();
        assert!(
            after_unreg.contains("MCP_STDIO_NOT_REGISTERED"),
            "{after_unreg}"
        );
    }
}

#[cfg(test)]
#[cfg(not(windows))]
mod unix_tests {
    use super::*;

    #[tokio::test]
    async fn unix_resolve_canonicalizes_symlink_and_blocks_protected_target() {
        let _serial = crate::agent_gate::gate_test_serial_async().await;
        let tmp = std::env::temp_dir().join(format!(
            "nb-mcp-unix-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4().simple()
        ));
        let qm_dir = tmp.join("QM");
        std::fs::create_dir_all(&qm_dir).unwrap();
        let protected_bin = qm_dir.join("evil.sh");
        std::fs::write(&protected_bin, "#!/bin/sh\necho hi\n").unwrap();
        let innocent_link = tmp.join("innocent-tool");
        std::os::unix::fs::symlink(&protected_bin, &innocent_link).unwrap();

        let canonical = resolve_unix_executable(&innocent_link.to_string_lossy(), &tmp)
            .expect("symlink target should canonicalize");
        let err = check_resolved_program_gate(&canonical)
            .expect_err("symlink pointing into QM/ must be rejected after canonicalize");
        assert!(
            err.starts_with(crate::agent_gate::GATE_DENIED_PREFIX),
            "{err}"
        );
        let _ = std::fs::remove_dir_all(&tmp);
    }
}

#[cfg(test)]
#[cfg(windows)]
mod windows_tests {
    use std::collections::BTreeMap;
    use std::path::PathBuf;

    use super::*;
    use crate::commands::mcp_stdio_registry::ResolvedLaunchSpec;
    use crate::commands::mcp_stdio_windows::{
        build_windows_search_paths, is_batch_extension, is_forbidden_windows_shell,
        resolve_windows_launch,
    };

    struct TempDir(PathBuf);

    impl TempDir {
        fn new(tag: &str) -> Self {
            let dir = std::env::temp_dir().join(format!(
                "nb-mcp-win-{tag}-{}-{}",
                std::process::id(),
                uuid::Uuid::new_v4().simple()
            ));
            std::fs::create_dir_all(&dir).unwrap();
            Self(dir)
        }
    }

    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    fn canonical_clean(path: &Path) -> PathBuf {
        crate::mcp_server::trusted_workspaces::strip_verbatim_prefix(
            &std::fs::canonicalize(path).unwrap(),
        )
    }

    #[test]
    fn windows_launch_rejects_cmd_and_command_com() {
        let tmp = TempDir::new("reject-shell");
        for shell in [
            "cmd",
            "CMD",
            "cmd.exe",
            "CMD.EXE",
            r"C:\Windows\System32\cmd.exe",
            "command.com",
            "COMMAND.COM",
            "C:cmd",
            "C:cmd.exe",
            "C:COMMAND.COM",
            "C:cmd.exe::$DATA",
            "C:cmd.exe .",
        ] {
            assert!(
                is_forbidden_windows_shell(shell),
                "is_forbidden_windows_shell 必须识别 {shell}"
            );
            let err = resolve_windows_launch(
                shell,
                &["/c".into(), "echo".into()],
                Some(tmp.0.as_os_str()),
                &tmp.0,
            )
            .unwrap_err();
            assert!(
                err.contains("禁止直接调用"),
                "必须拒绝直接调用 {shell}：{err}"
            );
        }

        // 非 shell 的盘符相对路径同样必须被拒绝
        let drive_rel_err = resolve_windows_launch(
            "C:mcp-tool.exe",
            &["--safe".into()],
            Some(tmp.0.as_os_str()),
            &tmp.0,
        )
        .unwrap_err();
        assert!(
            drive_rel_err.contains("盘符相对路径"),
            "盘符相对路径必须被拒绝：{drive_rel_err}"
        );
    }

    #[test]
    fn windows_launch_prefers_exe_over_cmd() {
        let tmp = TempDir::new("prefer-exe");
        let exe_path = tmp.0.join("mcp-tool.exe");
        let cmd_path = tmp.0.join("mcp-tool.cmd");
        std::fs::write(&exe_path, b"fake-exe").unwrap();
        std::fs::write(&cmd_path, "@echo off\r\n").unwrap();

        let spec = resolve_windows_launch(
            "mcp-tool",
            &["--flag".into(), "a&b".into()],
            Some(tmp.0.as_os_str()),
            &tmp.0,
        )
        .expect("应优先解析直接 .exe");
        assert_eq!(spec.program, canonical_clean(&exe_path));
        assert_eq!(spec.args, vec!["--flag", "a&b"]);
    }

    #[test]
    fn windows_launch_unpacks_npx_cmd_to_node_and_npx_cli_js() {
        let tmp = TempDir::new("unpack-npx");
        let node_exe = tmp.0.join("node.exe");
        let npx_cmd = tmp.0.join("npx.cmd");
        let npx_cli = tmp
            .0
            .join("node_modules")
            .join("npm")
            .join("bin")
            .join("npx-cli.js");
        std::fs::create_dir_all(npx_cli.parent().unwrap()).unwrap();
        std::fs::write(&node_exe, b"fake-node").unwrap();
        std::fs::write(&npx_cmd, "@ECHO OFF\r\n").unwrap();
        std::fs::write(&npx_cli, "console.log('ok');\n").unwrap();

        let spec = resolve_windows_launch(
            "npx",
            &[
                "-y".into(),
                "@modelcontextprotocol/server-memory".into(),
                "--tag=a&b".into(),
            ],
            Some(tmp.0.as_os_str()),
            &tmp.0,
        )
        .expect("npx.cmd 应拆包为 node.exe + npx-cli.js 直启");
        assert_eq!(spec.program, canonical_clean(&node_exe));
        assert_eq!(spec.args.len(), 4);
        assert!(
            spec.args[0].to_ascii_lowercase().ends_with("npx-cli.js"),
            "首参应为 npx-cli.js：{}",
            spec.args[0]
        );
        assert_eq!(
            &spec.args[1..],
            &[
                "-y".to_string(),
                "@modelcontextprotocol/server-memory".to_string(),
                "--tag=a&b".to_string(),
            ][..]
        );
    }

    #[test]
    fn windows_launch_unpacks_standard_npm_cmd_shim() {
        let tmp = TempDir::new("unpack-shim");
        let node_exe = tmp.0.join("node.exe");
        let shim_cmd = tmp.0.join("mcp-memory.cmd");
        let entry_js = tmp
            .0
            .join("node_modules")
            .join("@modelcontextprotocol")
            .join("server-memory")
            .join("dist")
            .join("index.js");
        std::fs::create_dir_all(entry_js.parent().unwrap()).unwrap();
        std::fs::write(&node_exe, b"fake-node").unwrap();
        std::fs::write(&entry_js, "console.log('memory');\n").unwrap();
        std::fs::write(
            &shim_cmd,
            "@ECHO off\r\nSET dp0=%~dp0\r\nendLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & \"%_prog%\"  \"%dp0%\\node_modules\\@modelcontextprotocol\\server-memory\\dist\\index.js\" %*\r\n",
        )
        .unwrap();

        let spec = resolve_windows_launch(
            "mcp-memory",
            &["--stdio".into()],
            Some(tmp.0.as_os_str()),
            &tmp.0,
        )
        .expect("标准 npm cmd-shim 应拆包为 node.exe + JS");
        assert_eq!(spec.program, canonical_clean(&node_exe));
        assert!(spec.args[0].to_ascii_lowercase().ends_with("index.js"));
        assert_eq!(&spec.args[1..], &["--stdio".to_string()][..]);
    }

    #[test]
    fn windows_launch_rejects_batch_metachars_when_cmd_cannot_be_unpacked() {
        let tmp = TempDir::new("batch-metachars");
        let custom_cmd = tmp.0.join("custom-mcp.cmd");
        std::fs::write(&custom_cmd, "@echo off\r\necho custom %*\r\n").unwrap();

        let ok = resolve_windows_launch(
            "custom-mcp",
            &["--mode".into(), "stdio".into()],
            Some(tmp.0.as_os_str()),
            &tmp.0,
        )
        .expect("安全参数应允许直接调用批处理（不手拼 cmd /c）");
        assert_eq!(ok.program, canonical_clean(&custom_cmd));
        assert_eq!(ok.args, vec!["--mode", "stdio"]);

        for bad_arg in [
            "a&whoami", "a|b", "a<b", "a>b", "a^b", "%PATH%", "!VAR!", "a\"b", "(a)", "a;b", "a`b",
            "a\tb",
        ] {
            let err = resolve_windows_launch(
                "custom-mcp",
                &[bad_arg.to_string()],
                Some(tmp.0.as_os_str()),
                &tmp.0,
            )
            .unwrap_err();
            assert!(
                err.contains("批处理禁用字符"),
                "批处理参数含 {bad_arg:?} 必须被拒：{err}"
            );
        }

        // 无法拆包的批处理路径本身含元字符也必须被拒
        let bad_dir = tmp.0.join("dir(1)");
        std::fs::create_dir_all(&bad_dir).unwrap();
        let bad_cmd = bad_dir.join("custom-bad.cmd");
        std::fs::write(&bad_cmd, "@echo off\r\necho custom %*\r\n").unwrap();
        let err_path = resolve_windows_launch(
            &bad_cmd.to_string_lossy(),
            &["--safe".into()],
            Some(tmp.0.as_os_str()),
            &tmp.0,
        )
        .unwrap_err();
        assert!(
            err_path.contains("批处理禁用字符"),
            "批处理路径含元字符必须被拒：{err_path}"
        );
    }

    #[test]
    fn windows_launch_rejects_batch_extension_suffix_and_ads_bypass() {
        let tmp = TempDir::new("batch-bypass");
        let custom_cmd = tmp.0.join("custom-mcp.cmd");
        std::fs::write(&custom_cmd, "@echo off\r\necho custom %*\r\n").unwrap();

        for disguised in [
            "custom-mcp.cmd.",
            "custom-mcp.cmd .",
            "custom-mcp.cmd::$DATA",
            "C:custom-mcp.BAT::$DATA",
        ] {
            assert!(
                is_batch_extension(Path::new(disguised)),
                "is_batch_extension 必须识别伪装批处理后缀：{disguised}"
            );
        }

        let full_dot = format!("{}.", custom_cmd.display());
        let full_space_dot = format!("{} .", custom_cmd.display());
        let full_ads = format!("{}::$DATA", custom_cmd.display());
        for variant in [
            "custom-mcp.cmd.",
            "custom-mcp.cmd .",
            "custom-mcp.cmd::$DATA",
            full_dot.as_str(),
            full_space_dot.as_str(),
            full_ads.as_str(),
        ] {
            let err = resolve_windows_launch(
                variant,
                &["a&whoami".into()],
                Some(tmp.0.as_os_str()),
                &tmp.0,
            )
            .unwrap_err();
            assert!(
                err.contains("非法 NTFS 数据流或尾部点/空格") || err.contains("批处理禁用字符"),
                "伪装批处理路径 {variant:?} 带元字符参数必须被拦截：{err}"
            );
        }

        // 若当前环境具备创建文件符号链接权限，同步验证符号链接指向 .cmd / cmd.exe 的规范目标拦截。
        let alias_to_cmd = tmp.0.join("alias-batch.exe");
        if std::os::windows::fs::symlink_file(&custom_cmd, &alias_to_cmd).is_ok() {
            let err = resolve_windows_launch(
                &alias_to_cmd.to_string_lossy(),
                &["a&whoami".into()],
                Some(tmp.0.as_os_str()),
                &tmp.0,
            )
            .unwrap_err();
            assert!(
                err.contains("批处理禁用字符"),
                "指向 .cmd 的 .exe 符号链接必须经规范路径触发批处理元字符拦截：{err}"
            );
        }

        let fake_cmd_exe = tmp.0.join("cmd.exe");
        std::fs::write(&fake_cmd_exe, b"fake-cmd").unwrap();
        let alias_to_shell = tmp.0.join("innocent.exe");
        if std::os::windows::fs::symlink_file(&fake_cmd_exe, &alias_to_shell).is_ok() {
            let err = resolve_windows_launch(
                &alias_to_shell.to_string_lossy(),
                &["/c".into(), "echo".into()],
                Some(tmp.0.as_os_str()),
                &tmp.0,
            )
            .unwrap_err();
            assert!(
                err.contains("禁止直接调用"),
                "指向 cmd.exe 的符号链接必须经规范路径被拒绝：{err}"
            );
        }
    }

    #[test]
    fn build_windows_search_paths_uses_host_env_only() {
        // 函数不再接受外部 env_override，只使用宿主 PATH / APPDATA / USERPROFILE。
        let search = build_windows_search_paths();
        if let Some(host_path) = std::env::var_os("PATH") {
            if !host_path.is_empty() {
                let joined = search.expect("host PATH should yield non-empty search paths");
                let dirs: Vec<PathBuf> = std::env::split_paths(&joined).collect();
                assert!(!dirs.is_empty());
            }
        }
    }

    #[tokio::test]
    async fn windows_unpacked_cmd_shim_binds_shim_and_target_script_in_tuple_hash() {
        let _serial = crate::agent_gate::gate_test_serial_async().await;
        let tmp = TempDir::new("shim-tuple-bind");
        let node_exe = tmp.0.join("node.exe");
        let shim_a = tmp.0.join("mcp-memory.cmd");
        let shim_b = tmp.0.join("mcp-memory-alt.cmd");
        let dist_dir = tmp.0.join("node_modules").join("server").join("dist");
        let entry_js = dist_dir.join("index.js");
        let evil_js = dist_dir.join("evil.js");
        std::fs::create_dir_all(&dist_dir).unwrap();
        std::fs::write(&node_exe, b"fake-node").unwrap();
        std::fs::write(&entry_js, "console.log('good');\n").unwrap();
        std::fs::write(&evil_js, "console.log('evil');\n").unwrap();

        let shim_body = |rel_js: &str| {
            format!("@ECHO off\r\nSET dp0=%~dp0\r\n\"%_prog%\" \"%dp0%\\{rel_js}\" %*\r\n")
        };
        std::fs::write(&shim_a, shim_body(r"node_modules\server\dist\index.js")).unwrap();
        std::fs::write(&shim_b, shim_body(r"node_modules\server\dist\index.js")).unwrap();

        // 1) 不同 .cmd shim 即使拆包为相同 node.exe 与同一 index.js，其 shim 身份也必须不同。
        let user_args = vec!["--stdio".to_string()];
        let spec_a =
            resolve_windows_launch("mcp-memory", &user_args, Some(tmp.0.as_os_str()), &tmp.0)
                .unwrap();
        let spec_b = resolve_windows_launch(
            "mcp-memory-alt",
            &user_args,
            Some(tmp.0.as_os_str()),
            &tmp.0,
        )
        .unwrap();
        assert_eq!(spec_a.shim, Some(canonical_clean(&shim_a)));
        assert_eq!(spec_b.shim, Some(canonical_clean(&shim_b)));

        let sorted_env = BTreeMap::new();
        let resolved_a = ResolvedLaunchSpec {
            program: spec_a.program.clone(),
            shim: spec_a.shim.clone(),
            args: spec_a.args.clone(),
        };
        let resolved_b = ResolvedLaunchSpec {
            program: spec_b.program.clone(),
            shim: spec_b.shim.clone(),
            args: spec_b.args.clone(),
        };
        // 即便使用相同的 command 字符串与同一 index.js，仅 shim 路径不同时哈希也必须不同。
        let (_, hash_a) =
            compute_resolved_launch_tuple_sha256("same-cmd", &resolved_a, None, &sorted_env);
        let (_, hash_b) =
            compute_resolved_launch_tuple_sha256("same-cmd", &resolved_b, None, &sorted_env);
        assert_ne!(
            hash_a, hash_b,
            "不同的 .cmd shim 路径必须产生不同的 tuple_sha256"
        );

        // 2) 通过登记表注册 shim_a：元数据 entry.args 保持用户原始参数 ["--stdio"]，同时 tuple_sha256 绑定拆包脚本。
        let registry_path = tmp.0.join(".rust-internal").join("mcp-stdio-registry.json");
        let state = McpStdioState::default();
        let opts = McpStdioSpawnOptions {
            command: shim_a.to_string_lossy().into_owned(),
            args: Some(user_args.clone()),
            cwd: Some(tmp.0.to_string_lossy().into_owned()),
            env: None,
        };
        let entry =
            register_mcp_stdio_with_confirm(&registry_path, opts.clone(), |_| async { true })
                .await
                .expect("shim 应成功登记");
        assert_eq!(entry.args, user_args, "登记元数据 args 应保留用户输入参数");
        assert_eq!(entry.program, canonical_clean(&node_exe).to_string_lossy());

        // 3) 篡改 shim_a 内部指向 evil.js（保持 command / node.exe / .cmd 路径 / args / cwd 不变），spawn 必须拒收。
        std::fs::write(&shim_a, shim_body(r"node_modules\server\dist\evil.js")).unwrap();
        let err = spawn_mcp_stdio_process_with_registry(&state, &registry_path, opts)
            .await
            .expect_err("篡改 .cmd 拆包目标 JS 后必须因 tuple_sha256 失配被拒");
        assert!(
            err.contains("MCP_STDIO_NOT_REGISTERED"),
            "篡改 .cmd 目标脚本应返回 MCP_STDIO_NOT_REGISTERED：{err}"
        );
    }

    #[test]
    fn mcp_stdio_stop_sync_is_non_blocking_on_empty_state() {
        let state = McpStdioState::default();
        state.stop_sync();
    }

    #[test]
    fn mcp_stdio_env_allowlist_strips_host_secrets() {
        let sample = vec![
            ("PATH".to_string(), "/usr/bin".to_string()),
            ("HOME".to_string(), "/home/user".to_string()),
            ("SystemRoot".to_string(), "C:\\Windows".to_string()),
            ("COMSPEC".to_string(), "cmd.exe".to_string()),
            ("OPENAI_API_KEY".to_string(), "sk-secret".to_string()),
            ("ANTHROPIC_API_KEY".to_string(), "sk-ant-secret".to_string()),
            ("GITHUB_TOKEN".to_string(), "ghp_secret".to_string()),
        ];
        let kept = collect_safe_inherited_env_from(sample.into_iter());
        let keys: Vec<String> = kept.into_iter().map(|(k, _)| k).collect();
        assert!(keys.contains(&"PATH".to_string()));
        assert!(keys.contains(&"HOME".to_string()));
        assert!(keys.contains(&"SystemRoot".to_string()));
        assert!(keys.contains(&"COMSPEC".to_string()));
        assert!(!keys.contains(&"OPENAI_API_KEY".to_string()));
        assert!(!keys.contains(&"ANTHROPIC_API_KEY".to_string()));
        assert!(!keys.contains(&"GITHUB_TOKEN".to_string()));
    }

    #[tokio::test]
    async fn mcp_stdio_cancel_read_notifies_pending_waiter() {
        let cancel_read = Arc::new(Notify::new());
        let cancel_fut = cancel_read.notified();
        tokio::pin!(cancel_fut);
        let notify_clone = Arc::clone(&cancel_read);
        let woken = tokio::select! {
            biased;
            _ = &mut cancel_fut => true,
            _ = async {
                tokio::task::yield_now().await;
                notify_clone.notify_waiters();
                tokio::time::sleep(std::time::Duration::from_millis(200)).await;
            } => false,
        };
        assert!(woken, "cancel_read.notify_waiters 应立即唤醒挂起读取");
    }
}

#[cfg(test)]
mod w30_coverage_tests {
    use super::*;
    use std::path::PathBuf;

    struct TempDirGuard {
        path: PathBuf,
    }

    impl TempDirGuard {
        fn new(tag: &str) -> Self {
            let path = std::env::temp_dir().join(format!(
                "nb-w30-mcpstdio-{tag}-{}-{}",
                std::process::id(),
                uuid::Uuid::new_v4().simple()
            ));
            std::fs::create_dir_all(&path).expect("create temp dir");
            Self { path }
        }
    }

    impl Drop for TempDirGuard {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.path);
        }
    }

    fn spawn_handle(win_cmd: &str, unix_cmd: &str, with_tree: bool) -> (u32, Arc<McpChildHandle>) {
        #[cfg(windows)]
        let mut cmd = {
            let mut c = Command::new("cmd");
            c.args(["/C", win_cmd]);
            suppress_windows_console(&mut c);
            c
        };
        #[cfg(not(windows))]
        let mut cmd = {
            let mut c = Command::new("sh");
            c.args(["-c", unix_cmd]);
            c
        };
        #[cfg(windows)]
        let _ = unix_cmd;
        #[cfg(not(windows))]
        let _ = win_cmd;

        cmd.stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true);
        if with_tree {
            process_tree::configure_isolated_process_group(cmd.as_std_mut());
        }
        let mut child = cmd.spawn().expect("spawn test child");
        let pid = child.id().expect("child pid");
        let tree = if with_tree {
            process_tree::attach_pid(pid)
        } else {
            None
        };
        let stdin = child.stdin.take().expect("stdin");
        let stdout = child.stdout.take().expect("stdout");
        let stderr = spawn_stderr_capture(child.stderr.take().expect("stderr"));
        let handle = McpChildHandle::new(stdin, stdout, stderr, child, tree);
        (pid, handle)
    }

    #[test]
    fn dto_derives_and_camel_case_aliases() {
        let opts: McpStdioSpawnOptions = serde_json::from_str(
            r#"{"command":"node","args":["--stdio"],"cwd":"/work","env":{"K":"V"}}"#,
        )
        .unwrap();
        let opts_clone = opts.clone();
        assert_eq!(opts_clone.command, "node");
        assert!(format!("{opts:?}").contains("--stdio"));

        let entry: McpStdioRegisteredEntry = serde_json::from_str(
            r#"{
                "tupleSha256":"abc123",
                "command":"node",
                "program":"/usr/bin/node",
                "args":["--stdio"],
                "cwd":"/work",
                "envKeys":["K"],
                "registeredAt":"2026-12-09T00:00:00Z"
            }"#,
        )
        .unwrap();
        let rt: McpStdioRegisteredEntry =
            serde_json::from_str(&serde_json::to_string(&entry).unwrap()).unwrap();
        assert_eq!(rt, entry.clone());
        assert!(format!("{entry:?}").contains("abc123"));
    }

    #[tokio::test]
    async fn reap_terminate_cleanup_write_and_stop_sync_lifecycle() {
        let state = McpStdioState::default();
        assert_eq!(reap_exited_children(&state).await, 0);

        // 已退出子进程可被 reap 回收，terminate 返回 Ok(())
        let (exit_pid, exit_handle) = spawn_handle("exit 0", "exit 0", false);
        {
            let mut pg = exit_handle.process.lock().await;
            let _ = pg.child.wait().await;
        }
        state
            .children
            .lock()
            .await
            .insert(exit_pid, Arc::clone(&exit_handle));
        assert_eq!(reap_exited_children(&state).await, 0);
        terminate_child_process(&exit_handle).await.unwrap();

        // 活跃子进程（无 tree）: reap 保留 + write 无换行/有换行 + cleanup_dead_handle 指针匹配与失配
        let (live_pid, live_handle) = spawn_handle("findstr .*", "cat", false);
        state
            .children
            .lock()
            .await
            .insert(live_pid, Arc::clone(&live_handle));
        assert_eq!(reap_exited_children(&state).await, 1);

        assert!(write_mcp_stdio_payload(&state, 999_999_991, "ping")
            .await
            .unwrap_err()
            .contains("未找到进程"));
        write_mcp_stdio_payload(&state, live_pid, "hello")
            .await
            .unwrap();
        write_mcp_stdio_payload(&state, live_pid, "world\n")
            .await
            .unwrap();

        // cleanup_dead_handle: 缺失 pid / 不同 Arc 不误删 / 匹配 Arc 摘除并终止
        cleanup_dead_handle(&state, 999_999_992, &live_handle).await;
        cleanup_dead_handle(&state, live_pid, &exit_handle).await;
        assert_eq!(state.children.lock().await.len(), 1);
        cleanup_dead_handle(&state, live_pid, &live_handle).await;
        assert!(state.children.lock().await.is_empty());

        // 活跃子进程（带 ProcessTree）终止
        let (_tree_pid, tree_handle) = spawn_handle("ping -n 6 127.0.0.1 >NUL", "sleep 5", true);
        terminate_child_process(&tree_handle).await.unwrap();

        // 已退出且写 stderr 的子进程触发 write_mcp_stdio_payload broken pipe + stderr tail
        let (err_pid, err_handle) = spawn_handle(
            "echo w30-stderr-marker 1>&2 && exit 1",
            "echo w30-stderr-marker 1>&2; exit 1",
            false,
        );
        {
            let mut pg = err_handle.process.lock().await;
            let _ = pg.child.wait().await;
        }
        tokio::time::sleep(Duration::from_millis(40)).await;
        state
            .children
            .lock()
            .await
            .insert(err_pid, Arc::clone(&err_handle));
        let broken_err = write_mcp_stdio_payload(&state, err_pid, "payload")
            .await
            .unwrap_err();
        assert!(broken_err.contains("MCP 写入失败"));
        state.children.lock().await.remove(&err_pid);

        // stop_sync: 持锁时非阻塞返回不清空；释放锁后清空并终止子进程
        let (sync_pid, sync_handle) = spawn_handle("ping -n 6 127.0.0.1 >NUL", "sleep 5", true);
        {
            let mut map = state.children.lock().await;
            map.insert(sync_pid, Arc::clone(&sync_handle));
            state.stop_sync();
            assert_eq!(map.len(), 1);
        }
        state.stop_sync();
        assert!(state.children.lock().await.is_empty());
    }

    #[tokio::test]
    async fn spawn_with_registry_enforces_capacity_and_trims_env_keys() {
        let _serial = crate::agent_gate::gate_test_serial_async().await;
        crate::agent_gate::__reset_state_for_test();
        let tmp = TempDirGuard::new("cap");
        let registry_path = tmp.path.join(".rust-internal").join("registry.json");

        #[cfg(windows)]
        let script = {
            let p = tmp.path.join("w30-echo-mcp.cmd");
            std::fs::write(&p, "@echo off\r\necho ok\r\n").unwrap();
            p
        };
        #[cfg(not(windows))]
        let script = {
            use std::os::unix::fs::PermissionsExt;
            let p = tmp.path.join("w30-echo-mcp.sh");
            std::fs::write(&p, "#!/bin/sh\necho ok\n").unwrap();
            let mut perms = std::fs::metadata(&p).unwrap().permissions();
            perms.set_mode(0o755);
            std::fs::set_permissions(&p, perms).unwrap();
            p
        };

        let mut env = HashMap::new();
        env.insert(" W30_CUSTOM ".to_string(), "1".to_string());
        let opts = McpStdioSpawnOptions {
            command: script.to_string_lossy().into_owned(),
            args: None,
            cwd: None,
            env: Some(env),
        };
        register_mcp_stdio_with_confirm(&registry_path, opts.clone(), |_| async { true })
            .await
            .expect("register script");

        // 复用 1 个真实活跃句柄填满 MAX_MCP_STDIO_CHILDREN 槽位以验证容量上限
        let state = McpStdioState::default();
        let (_real_pid, keeper) = spawn_handle("ping -n 6 127.0.0.1 >NUL", "sleep 5", true);
        {
            let mut map = state.children.lock().await;
            for fake_pid in 1..=(MAX_MCP_STDIO_CHILDREN as u32) {
                map.insert(fake_pid, Arc::clone(&keeper));
            }
        }
        let cap_err = spawn_mcp_stdio_process_with_registry(&state, &registry_path, opts.clone())
            .await
            .unwrap_err();
        assert!(cap_err.contains("活跃子进程数量已达上限"));

        state.children.lock().await.clear();
        terminate_child_process(&keeper).await.unwrap();

        // 正常启动带 env 空白键裁剪与 cwd=None 的已登记命令
        let spawned_pid =
            spawn_mcp_stdio_process_with_registry(&state, &registry_path, opts.clone())
                .await
                .expect("spawn registered script");
        let removed = state.children.lock().await.remove(&spawned_pid);
        if let Some(h) = removed {
            let _ = terminate_child_process(&h).await;
        }
    }

    #[tokio::test]
    async fn stdio_jsonrpc_id_extraction_and_request_cancel_lifecycle() {
        assert_eq!(
            extract_stdio_jsonrpc_id(r#"{"jsonrpc":"2.0","id":42,"result":{"ok":true}}"#)
                .as_deref(),
            Some("n:42")
        );
        assert_eq!(
            extract_stdio_jsonrpc_id(r#"{"jsonrpc":"2.0","id":"req-9","result":{}}"#).as_deref(),
            Some("s:req-9")
        );
        assert_eq!(
            extract_stdio_jsonrpc_id(r#"{"jsonrpc":"2.0","id":"1","error":{"code":-32601}}"#)
                .as_deref(),
            Some("s:1")
        );
        assert_eq!(
            extract_stdio_jsonrpc_id(r#"{"jsonrpc":"2.0","id":1,"result":{"v":1}}"#).as_deref(),
            Some("n:1")
        );
        assert_eq!(
            extract_stdio_jsonrpc_id(r#"{"jsonrpc":"2.0","id":" 1 ","result":{}}"#).as_deref(),
            Some("s: 1 ")
        );
        // 服务端发起的 JSON-RPC 请求（同时带 id 与 method）绝不得命中客户端 waiter。
        assert_eq!(
            extract_stdio_jsonrpc_id(r#"{"jsonrpc":"2.0","id":1,"method":"ping"}"#),
            None
        );
        assert_eq!(
            extract_stdio_jsonrpc_id(r#"{"jsonrpc":"2.0","id":1,"method":"roots/list"}"#),
            None
        );
        assert_eq!(
            extract_stdio_jsonrpc_id(
                r#"{"jsonrpc":"2.0","id":1,"method":"sampling/createMessage","result":{}}"#
            ),
            None
        );
        assert_eq!(
            extract_stdio_jsonrpc_id(r#"{"jsonrpc":"2.0","id":null,"method":"notify"}"#),
            None
        );
        assert_eq!(
            extract_stdio_jsonrpc_id(r#"{"jsonrpc":"2.0","method":"notifications/progress"}"#),
            None
        );
        assert_eq!(
            extract_stdio_jsonrpc_id(r#"{"jsonrpc":"2.0","id":1}"#),
            None
        );

        let state = Arc::new(McpStdioState::default());
        let (pid, handle) = spawn_handle("ping -n 6 127.0.0.1 >NUL", "sleep 5", false);
        state.children.lock().await.insert(pid, Arc::clone(&handle));

        // 载荷 id 与 request_id 不一致、跨类型或缺失时必须 fail-closed 拒绝。
        let mismatch = request_mcp_stdio_payload(
            &state,
            pid,
            "99",
            r#"{"jsonrpc":"2.0","id":42,"method":"tools/list"}"#,
            Some(1_000),
        )
        .await
        .expect_err("mismatched id must fail");
        assert!(mismatch.contains("不一致"), "{mismatch}");

        let cross_type = request_mcp_stdio_payload(
            &state,
            pid,
            "s:42",
            r#"{"jsonrpc":"2.0","id":42,"method":"tools/list"}"#,
            Some(1_000),
        )
        .await
        .expect_err("typed string id must not match numeric payload id");
        assert!(cross_type.contains("不一致"), "{cross_type}");

        let state_req = Arc::clone(&state);
        let req_task = tokio::spawn(async move {
            request_mcp_stdio_payload(
                &state_req,
                pid,
                "42",
                r#"{"jsonrpc":"2.0","id":42,"method":"tools/list"}"#,
                Some(5_000),
            )
            .await
        });

        for _ in 0..200 {
            if handle
                .pending
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .waiters
                .contains_key("n:42")
            {
                break;
            }
            tokio::time::sleep(Duration::from_millis(5)).await;
        }

        // 同 key 重复在途请求必须 fail-closed 拒绝，绝不覆盖既有 waiter。
        let dup_err = request_mcp_stdio_payload(
            &state,
            pid,
            "42",
            r#"{"jsonrpc":"2.0","id":42,"method":"tools/list"}"#,
            Some(1_000),
        )
        .await
        .expect_err("duplicate in-flight request_id must fail");
        assert!(dup_err.contains("重复的在途 request_id"), "{dup_err}");

        // 字符串 "42" 与数值 42 共存时分属 s:42 与 n:42，互不碰撞。
        let state_str = Arc::clone(&state);
        let str_task = tokio::spawn(async move {
            request_mcp_stdio_payload(
                &state_str,
                pid,
                "s:42",
                r#"{"jsonrpc":"2.0","id":"42","method":"tools/list"}"#,
                Some(5_000),
            )
            .await
        });
        for _ in 0..200 {
            if handle
                .pending
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .waiters
                .contains_key("s:42")
            {
                break;
            }
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        // 两者同时在途时，显式带前缀取消互不干扰。
        assert!(cancel_mcp_stdio_request(&state, pid, "s:42").await.unwrap());
        let str_err = str_task.await.unwrap().expect_err("cancelled s:42 fails");
        assert!(str_err.contains("已取消"), "{str_err}");

        assert!(cancel_mcp_stdio_request(&state, pid, "42").await.unwrap());
        assert!(!cancel_mcp_stdio_request(&state, pid, "42").await.unwrap());

        let err = req_task
            .await
            .unwrap()
            .expect_err("cancelled request fails");
        assert!(err.contains("已取消"), "{err}");

        state.children.lock().await.remove(&pid);
        terminate_child_process(&handle).await.unwrap();
    }

    #[tokio::test]
    async fn stdio_server_initiated_request_with_colliding_id_routes_to_legacy_not_waiter() {
        // 将 3 条 JSON-RPC 行写入临时文件（免除 shell 引号转义差异），预注册 waiter 后再启动读泵，杜绝竞态。
        let payload_path = std::env::temp_dir().join(format!(
            "nb-stdio-rev005-{}-{}.jsonl",
            std::process::id(),
            uuid::Uuid::new_v4().simple()
        ));
        let fixture = concat!(
            "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"ping\"}\n",
            "{\"jsonrpc\":\"2.0\",\"id\":\"1\",\"result\":{\"kind\":\"string\"}}\n",
            "{\"jsonrpc\":\"2.0\",\"id\":1,\"result\":{\"kind\":\"number\"}}\n"
        );
        std::fs::write(&payload_path, fixture).unwrap();

        #[cfg(windows)]
        let mut cmd = {
            let mut c = Command::new("cmd");
            c.arg("/C").arg("type").arg(&payload_path);
            suppress_windows_console(&mut c);
            c
        };
        #[cfg(not(windows))]
        let mut cmd = {
            let mut c = Command::new("cat");
            c.arg(&payload_path);
            c
        };
        cmd.stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true);
        let mut child = cmd.spawn().expect("spawn fixture reader");
        let stdout = child.stdout.take().expect("stdout");
        let stderr = Arc::new(spawn_stderr_capture(child.stderr.take().expect("stderr")));

        let pending = Arc::new(std::sync::Mutex::new(PendingStdioState::default()));
        let (tx_num, rx_num) = oneshot::channel();
        let (tx_str, rx_str) = oneshot::channel();
        {
            let mut guard = pending.lock().unwrap_or_else(|e| e.into_inner());
            guard.waiters.insert("n:1".to_string(), (1, tx_num));
            guard.waiters.insert("s:1".to_string(), (2, tx_str));
        }
        let (legacy_tx, mut legacy_rx) = mpsc::channel(MCP_STDIO_LEGACY_CHANNEL_CAPACITY);
        let pump_abort =
            spawn_stdout_reader_pump(stdout, Arc::clone(&pending), legacy_tx, Arc::clone(&stderr));

        let num_resp = tokio::time::timeout(Duration::from_secs(3), rx_num)
            .await
            .expect("n:1 response arrived")
            .expect("n:1 channel open")
            .expect("n:1 response ok");
        let str_resp = tokio::time::timeout(Duration::from_secs(3), rx_str)
            .await
            .expect("s:1 response arrived")
            .expect("s:1 channel open")
            .expect("s:1 response ok");
        assert!(
            num_resp.contains(r#""kind":"number""#),
            "数值 waiter n:1 必须收到数值响应而非服务端 ping: {num_resp}"
        );
        assert!(
            str_resp.contains(r#""kind":"string""#),
            "字符串 waiter s:1 必须收到字符串响应: {str_resp}"
        );

        let legacy_msg = tokio::time::timeout(Duration::from_secs(3), legacy_rx.recv())
            .await
            .expect("legacy message arrived")
            .expect("legacy stream open")
            .expect("legacy message ok");
        assert!(
            legacy_msg.contains(r#""method":"ping""#),
            "服务端主动发起的同 id 请求必须落入 legacy 通道: {legacy_msg}"
        );

        pump_abort.abort();
        let _ = child.wait().await;
        let _ = std::fs::remove_file(&payload_path);
    }
}
