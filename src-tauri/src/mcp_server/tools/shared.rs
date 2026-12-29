use std::future::Future;
use std::pin::Pin;
use std::sync::Arc;

use serde_json::{json, Value};
use tauri::AppHandle;

use crate::mcp_server::native_read_offload;
use crate::mcp_server::registry::ToolError;
use crate::mcp_server::session::{SessionRegistry, SessionScope, ToolNamingStyle, ToolProfile};
use crate::mcp_server::state_bridge::{self, StateBridgeState, StateQuery};
use crate::mcp_server::trusted_workspaces::TrustedWorkspacesStore;

/// boxed future 别名（避免引入 async_trait）。
pub type ToolFuture<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;

/// 工具执行上下文：需要运行时资源才能实现的工具从这里取。
///
/// `app` 是 `Option` 而不是必填：单元测试里没有真实 `AppHandle`，而纯计算类工具
/// （`app.ping` / `app.status`）本来就不需要它。需要 app 的工具在缺失时返回明确
/// 内部错误——这正好也是应用早期阶段的真实失败模式，不需要另造一套。
pub struct ToolContext {
    pub app: Option<AppHandle>,
    pub bridge: StateBridgeState,
    /// 服务端当前监听端口（`app.status` 回报）。
    pub port: u16,
    /// **本次请求**调用方的有效权限域（`app.status` 如实回报它）。
    ///
    /// 由 `handle_tools_call` 逐请求带入（见 [`ToolContext::for_caller`]），不在
    /// `ServerState` 上原地改：`ctx` 是全局共享资源，把某个会话的 scope 写进去会
    /// 让之后任何请求都读到别人的授权。共享实例上的值只是安全基线（`Read`）。
    pub caller_scope: SessionScope,
    /// **本次请求**调用方冻结的工具曝光 Profile（`app.status` 如实回报它）。
    pub caller_profile: ToolProfile,
    /// **本次请求**协商的工具命名风格（供 `tools.describe` / `tools.invoke` 返回匹配客户端的线名）。
    pub caller_tool_naming: ToolNamingStyle,
    /// **本次请求**经校验的 MCP 会话 id（供会话级项目绑定一致性与切换使用）。
    pub session_id: Option<String>,
    /// MCP 会话注册表共享句柄（与请求局部 `session_id` 配合读取/刷新会话绑定）。
    pub sessions: Option<Arc<SessionRegistry>>,
    /// 受信任工作区根目录白名单存储（供 `project.{create,open,switch}` 校验路径边界）。
    pub trusted_workspaces: Option<Arc<TrustedWorkspacesStore>>,
    /// 运行时无关的事件发射钩子（供 `bridge_query` / `project_path` 在 `Wry` 与 `MockRuntime` 下共用）。
    pub emit_event: Option<state_bridge::BridgeEmitter>,
    /// 运行时无关的 `CanonCommandState` 共享句柄（供 `canon.*` 工具在 `Wry` 与 `MockRuntime` 下共用）。
    pub canon_state: Option<crate::canon::commands::CanonCommandState>,
    /// 共享只读工具注册表句柄（供 `tools.describe` 零 LLM 懒加载发现使用）。
    pub registry: Option<Arc<crate::mcp_server::registry::ToolRegistry>>,
    /// 运行时无关的 MCP 服务端控制后端（供 `mcp.set_port`、`mcp.sync_client_config` 与 `app.status` 使用）。
    pub(in crate::mcp_server) mcp_control:
        Option<Arc<dyn crate::mcp_server::tools::McpControlBackend>>,
}

impl ToolContext {
    /// 仅供测试：无 AppHandle 的上下文。
    #[cfg(test)]
    pub fn for_test() -> Self {
        Self {
            app: None,
            bridge: StateBridgeState::new(),
            port: 0,
            caller_scope: SessionScope::Read,
            caller_profile: ToolProfile::FullLegacy,
            caller_tool_naming: ToolNamingStyle::Dot,
            session_id: None,
            sessions: None,
            trusted_workspaces: None,
            emit_event: None,
            canon_state: None,
            registry: None,
            mcp_control: None,
        }
    }

    /// 派生一个**请求局部**的上下文：共享同一批运行时资源，只替换调用方 scope（沿用当前 profile 与会话上下文）。
    ///
    /// `AppHandle` 与 `StateBridgeState` 的克隆不复制状态（桥内部是 `Arc`，克隆
    /// 共享同一张待决表），因此这里只把「谁在调」这一条**请求事实**带进工具，
    /// 不新增任何持久状态、也不把 scope 写回共享句柄。
    pub fn for_caller(&self, caller: SessionScope) -> Self {
        self.for_caller_with_profile(caller, self.caller_profile)
    }

    /// 派生一个带指定 `SessionScope` 与 `ToolProfile` 的请求局部上下文（保留既有会话与工作区上下文）。
    pub fn for_caller_with_profile(&self, caller: SessionScope, profile: ToolProfile) -> Self {
        self.for_caller_with_session(
            caller,
            profile,
            self.session_id.clone(),
            self.sessions.clone(),
        )
    }

    /// 派生一个带指定 `SessionScope`、`ToolProfile` 与请求级会话上下文的局部上下文。
    pub fn for_caller_with_session(
        &self,
        caller: SessionScope,
        profile: ToolProfile,
        session_id: Option<String>,
        sessions: Option<Arc<SessionRegistry>>,
    ) -> Self {
        self.for_caller_with_request_context(
            caller,
            profile,
            session_id,
            sessions,
            self.trusted_workspaces.clone(),
        )
    }

    /// 派生完整请求级局部上下文（含 `session_id`、`sessions` 与 `trusted_workspaces`）。
    pub fn for_caller_with_request_context(
        &self,
        caller: SessionScope,
        profile: ToolProfile,
        session_id: Option<String>,
        sessions: Option<Arc<SessionRegistry>>,
        trusted_workspaces: Option<Arc<TrustedWorkspacesStore>>,
    ) -> Self {
        Self {
            app: self.app.clone(),
            bridge: self.bridge.clone(),
            port: self.port,
            caller_scope: caller,
            caller_profile: profile,
            caller_tool_naming: self.caller_tool_naming,
            session_id,
            sessions,
            trusted_workspaces,
            emit_event: self.emit_event.clone(),
            canon_state: self.canon_state.clone(),
            registry: self.registry.clone(),
            mcp_control: self.mcp_control.clone(),
        }
    }

    /// 绑定本次请求协商的工具命名风格（点号或下划线）。
    pub fn with_tool_naming(mut self, naming: ToolNamingStyle) -> Self {
        self.caller_tool_naming = naming;
        self
    }

    pub(super) fn app(&self) -> Result<&AppHandle, ToolError> {
        self.app
            .as_ref()
            .ok_or_internal("STATE_BRIDGE_UNAVAILABLE: 状态桥不可用：应用句柄未就绪")
    }

    pub(super) fn canon_state(
        &self,
    ) -> Result<&crate::canon::commands::CanonCommandState, ToolError> {
        self.canon_state
            .as_ref()
            .ok_or_internal("STATE_BRIDGE_UNAVAILABLE: 状态桥不可用：应用句柄未就绪")
    }

    pub(in crate::mcp_server) fn ensure_app_ready(&self) -> Result<(), ToolError> {
        self.event_emitter().map(|_| ())
    }

    pub(in crate::mcp_server) fn clone_app(&self) -> Option<AppHandle> {
        self.app.clone()
    }

    pub(in crate::mcp_server) fn session_id(&self) -> Option<&str> {
        self.session_id.as_deref()
    }

    pub(in crate::mcp_server) fn sessions(&self) -> Option<&Arc<SessionRegistry>> {
        self.sessions.as_ref()
    }

    pub(in crate::mcp_server) fn trusted_workspaces(&self) -> Option<&Arc<TrustedWorkspacesStore>> {
        self.trusted_workspaces.as_ref()
    }

    pub(super) fn mcp_control(
        &self,
    ) -> Result<&Arc<dyn crate::mcp_server::tools::McpControlBackend>, ToolError> {
        self.mcp_control
            .as_ref()
            .ok_or_internal("MCP 控制后端不可用：应用运行时句柄未就绪")
    }

    pub(super) fn port_source(&self) -> crate::mcp_server::startup_config::McpPortSource {
        self.mcp_control
            .as_ref()
            .map(|b| b.port_source())
            .unwrap_or_default()
    }

    #[cfg(test)]
    pub(super) async fn ensure_bound_session_not_drifted_with<'a, F, Fut>(
        &self,
        fetch_project: F,
    ) -> Result<(), ToolError>
    where
        F: FnOnce() -> Fut + Send,
        Fut: Future<Output = Result<Value, ToolError>> + Send + 'a,
    {
        let mut fetch_opt = Some(fetch_project);
        let mut fetch_dyn = || -> ToolFuture<'a, Result<Value, ToolError>> {
            let f = fetch_opt
                .take()
                .expect("ensure_bound_session_not_drifted_with called once");
            Box::pin(f())
        };
        self.ensure_bound_session_not_drifted_with_dyn(&mut fetch_dyn)
            .await
    }

    #[cfg(test)]
    async fn ensure_bound_session_not_drifted_with_dyn<'a>(
        &self,
        fetch_project: &mut (dyn FnMut() -> ToolFuture<'a, Result<Value, ToolError>> + Send),
    ) -> Result<(), ToolError> {
        let (Some(sid), Some(sessions)) = (&self.session_id, &self.sessions) else {
            return Ok(());
        };
        if sessions.bound_project_of(sid).is_some() {
            let _ = self.project_path_with_dyn(fetch_project()).await?;
        }
        Ok(())
    }

    fn event_emitter(&self) -> Result<state_bridge::BridgeEmitter, ToolError> {
        if let Some(emitter) = &self.emit_event {
            return Ok(Arc::clone(emitter));
        }
        Ok(state_bridge::emitter_from_app(self.app()?.clone()))
    }

    /// 经状态桥读 WebView 侧状态（对已绑定会话的非豁免 op，通过 `expectedProjectPath` 在单次往返内校验未漂移）。
    pub(in crate::mcp_server) async fn bridge_query(
        &self,
        query: StateQuery,
    ) -> Result<Value, ToolError> {
        let emitter = match self.event_emitter() {
            Ok(e) => e,
            Err(e) => {
                return crate::mcp_server::state_bridge_direct_read::fallback_ctx(
                    self, &query, e, false,
                )
                .await
            }
        };
        let fallback_query = if native_read_offload::supports_native_read_offload(&query.op)
            || crate::mcp_server::state_bridge_direct_read::supports_native_direct_read(&query)
        {
            Some(query.clone())
        } else {
            None
        };
        let bridge = self.bridge.clone();
        let mut send_dyn = |q: StateQuery| -> ToolFuture<'static, Result<Value, String>> {
            let emitter = Arc::clone(&emitter);
            let bridge = bridge.clone();
            Box::pin(async move { state_bridge::request_with_emitter(emitter, &bridge, q).await })
        };
        match self.bridge_query_with_dyn(query, &mut send_dyn).await {
            Ok(val) => Ok(val),
            Err(e) => match fallback_query {
                Some(q) => {
                    crate::mcp_server::state_bridge_direct_read::fallback_ctx(self, &q, e, true)
                        .await
                }
                None => Err(e),
            },
        }
    }

    #[cfg(test)]
    pub(super) async fn bridge_query_with<'a, F, Fut>(
        &self,
        query: StateQuery,
        mut send: F,
    ) -> Result<Value, ToolError>
    where
        F: FnMut(StateQuery) -> Fut + Send,
        Fut: Future<Output = Result<Value, String>> + Send + 'a,
    {
        let mut send_dyn =
            |q: StateQuery| -> ToolFuture<'a, Result<Value, String>> { Box::pin(send(q)) };
        self.bridge_query_with_dyn(query, &mut send_dyn).await
    }

    async fn bridge_query_with_dyn<'a>(
        &self,
        mut query: StateQuery,
        send: &mut (dyn FnMut(StateQuery) -> ToolFuture<'a, Result<Value, String>> + Send),
    ) -> Result<Value, ToolError> {
        let bound_opt = if is_project_drift_exempt_op(query.op.as_str()) {
            None
        } else {
            match (&self.session_id, &self.sessions) {
                (Some(sid), Some(sessions)) => sessions.bound_project_and_alias_of(sid),
                _ => None,
            }
        };

        let Some((bound, cached_alias)) = bound_opt else {
            return send(query).await.map_err(ToolError::internal);
        };

        let mut first_query = query.clone();
        first_query.expected_project_path = Some(cached_alias.unwrap_or_else(|| bound.clone()));
        match send(first_query).await {
            Ok(val) => Ok(val),
            Err(err_msg) => {
                let Some(active_path) =
                    err_msg.strip_prefix(state_bridge::PROJECT_DRIFT_ERROR_PREFIX)
                else {
                    return Err(ToolError::internal(err_msg));
                };
                let bound_for_check = bound.clone();
                let active_for_check = active_path.to_string();
                let same_project = tokio::task::spawn_blocking(move || {
                    crate::mcp_server::trusted_workspaces::paths_refer_to_same_project(
                        &bound_for_check,
                        &active_for_check,
                    )
                })
                .await
                .tool_internal("项目路径漂移校验后台任务异常")?;

                if !same_project {
                    return Err(session_project_mismatch_error(&bound, active_path));
                }

                // 别名/斜杠/大小写指向同一规范目录：缓存前端激活路径别名供后续 O(1) 单往返命中，再重试一次。
                if let (Some(sid), Some(sessions)) = (&self.session_id, &self.sessions) {
                    sessions.cache_frontend_project_alias(sid, &bound, active_path);
                }
                query.expected_project_path = Some(active_path.to_string());
                match send(query).await {
                    Ok(val) => Ok(val),
                    Err(retry_err) => {
                        if let Some(new_active) =
                            retry_err.strip_prefix(state_bridge::PROJECT_DRIFT_ERROR_PREFIX)
                        {
                            Err(session_project_mismatch_error(&bound, new_active))
                        } else {
                            Err(ToolError::internal(retry_err))
                        }
                    }
                }
            }
        }
    }

    /// 取当前项目路径（状态桥 `project` op），并校验或初始化会话级项目绑定以阻断跨会话漂移。
    pub(super) async fn project_path(&self) -> Result<String, ToolError> {
        let emitter = self.event_emitter()?;
        let bridge = self.bridge.clone();
        self.project_path_with_dyn(Box::pin(async move {
            state_bridge::request_with_emitter(emitter, &bridge, StateQuery::new("project"))
                .await
                .map_err(ToolError::internal)
        }))
        .await
    }

    #[cfg(test)]
    pub(super) async fn project_path_with<'a, F, Fut>(
        &self,
        fetch_project: F,
    ) -> Result<String, ToolError>
    where
        F: FnOnce() -> Fut + Send,
        Fut: Future<Output = Result<Value, ToolError>> + Send + 'a,
    {
        self.project_path_with_dyn(Box::pin(fetch_project())).await
    }

    async fn project_path_with_dyn(
        &self,
        fetch_project: ToolFuture<'_, Result<Value, ToolError>>,
    ) -> Result<String, ToolError> {
        let value = fetch_project.await?;
        let active_path = value
            .get("projectPath")
            .and_then(|v| v.as_str())
            .map(|s| s.to_string())
            .ok_or_internal("状态桥未返回 projectPath")?;

        if active_path.trim().is_empty() {
            return Err(ToolError::internal("当前未打开项目"));
        }

        if let (Some(sid), Some(sessions)) = (&self.session_id, &self.sessions) {
            if let Some((bound, generation)) = sessions.bind_project_if_unbound(sid, &active_path) {
                let fast_match = bound == active_path
                    && (sessions.is_verified_bound_project(sid, generation, &active_path)
                        || active_gate_root_matches_bound(&bound));
                if !fast_match {
                    let bound_for_check = bound.clone();
                    let active_for_check = active_path.clone();
                    let same_project = tokio::task::spawn_blocking(move || {
                        crate::mcp_server::trusted_workspaces::paths_refer_to_same_project(
                            &bound_for_check,
                            &active_for_check,
                        )
                    })
                    .await
                    .tool_internal("项目路径一致性校验后台任务异常")?;
                    if !same_project {
                        return Err(session_project_mismatch_error(&bound, &active_path));
                    }
                    if bound == active_path {
                        sessions.cache_verified_bound_project(sid, generation, &bound);
                    } else {
                        sessions.cache_frontend_project_alias(sid, &bound, &active_path);
                    }
                }
            }
        }

        Ok(active_path)
    }
}

pub(crate) fn is_project_drift_exempt_op(op: &str) -> bool {
    matches!(
        op,
        "schema"
            | "list"
            | "get"
            | "set"
            | "project"
            | "project-activate"
            | "web-search"
            | "web-read-page"
    )
}

fn session_project_mismatch_error(bound: &str, active_path: &str) -> ToolError {
    ToolError::permission(format!(
        "会话项目绑定漂移（SESSION_PROJECT_MISMATCH）：当前会话已绑定项目 '{}'，但应用当前激活项目为 '{}'。请调用 project.switch 显式切换项目，或使用绑定对应项目的新会话。",
        bound, active_path
    ))
}

fn active_gate_root_matches_bound(bound: &str) -> bool {
    if bound.contains("..") {
        return false;
    }
    let Some(cached) = crate::agent_gate::active_gate_project_root_cached() else {
        return false;
    };
    if !cached.canon_resolved {
        return false;
    }
    let canon = cached.stripped_canon.to_string_lossy();
    let exact_match = canon.as_ref() == bound || cached.raw.to_string_lossy().as_ref() == bound;
    #[cfg(windows)]
    {
        if exact_match {
            return true;
        }
        let bound_fwd = bound.replace('\\', "/");
        canon.replace('\\', "/").eq_ignore_ascii_case(&bound_fwd)
    }
    #[cfg(not(windows))]
    {
        exact_match
    }
}

/// 取可选布尔参数。给了就必须是 boolean——把字符串 "true" 当真的话，调用方
/// 会以为自己开了网络授权，实际没开（或反之）。
pub(super) fn optional_bool(
    args: &Value,
    tool: &str,
    field: &str,
) -> Result<Option<bool>, ToolError> {
    match args.get(field) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::Bool(b)) => Ok(Some(*b)),
        Some(other) => Err(ToolError::invalid_params(format!(
            "{tool}: `{field}` 必须是 boolean，收到 {other}"
        ))),
    }
}

/// 取可选的 [min, max] 整数参数。负数/小数/字符串一律报错，不静默钳制。
pub(super) fn optional_int_in_range(
    args: &Value,
    tool: &str,
    field: &str,
    min: u64,
    max: u64,
) -> Result<Option<u64>, ToolError> {
    match args.get(field) {
        None | Some(Value::Null) => Ok(None),
        Some(v) => match v.as_u64() {
            Some(n) if n >= min && n <= max => Ok(Some(n)),
            _ => Err(ToolError::invalid_params(format!(
                "{tool}: `{field}` 必须是 {min}..={max} 的整数，收到 {v}"
            ))),
        },
    }
}

pub(super) use super::param_validators::{
    forward_lease_fields, normalize_strict_lease_object_args, optional_enum, optional_string_array,
    optional_string_max, require_non_empty_string_max, with_lease_schema_properties,
};

pub(super) const CONTEXT_INSPECT_POLL_INTERVAL: std::time::Duration =
    std::time::Duration::from_millis(250);
pub(super) const CONTEXT_INSPECT_MAX_WAIT: std::time::Duration =
    std::time::Duration::from_secs(180);
const ASYNC_BRIDGE_POLL_BACKOFF_MS: [u64; 4] = [20, 50, 100, 250];

fn async_bridge_poll_delay(
    attempt: usize,
    max_interval: std::time::Duration,
) -> std::time::Duration {
    let step_ms = ASYNC_BRIDGE_POLL_BACKOFF_MS[attempt.min(ASYNC_BRIDGE_POLL_BACKOFF_MS.len() - 1)];
    std::time::Duration::from_millis(step_ms).min(max_interval)
}

/// 通用异步桥任务轮询执行器（由 `context.inspect` 与 `context.prepare_write` 共享）。
///
/// 先发 `start_op`：若前端同步完成则直接返回；若进入后台异步任务，则按自适应退避
/// （`20ms -> 50ms -> 100ms -> 250ms`，受 `poll_interval` 上限约束）轮询 `poll_op` 直至 `done` / `failed` 或超过 `max_wait`。
pub(super) async fn run_async_bridge_job<'a, F, Fut>(
    tool_name: &str,
    start_op: &str,
    poll_op: &str,
    params: Value,
    poll_interval: std::time::Duration,
    max_wait: std::time::Duration,
    mut query_bridge: F,
) -> Result<Value, ToolError>
where
    F: FnMut(StateQuery) -> Fut + Send,
    Fut: Future<Output = Result<Value, ToolError>> + Send + 'a,
{
    let mut query_dyn =
        |q: StateQuery| -> ToolFuture<'a, Result<Value, ToolError>> { Box::pin(query_bridge(q)) };
    run_async_bridge_job_dyn(
        tool_name,
        start_op,
        poll_op,
        params,
        poll_interval,
        max_wait,
        &mut query_dyn,
    )
    .await
}

async fn run_async_bridge_job_dyn<'a>(
    tool_name: &str,
    start_op: &str,
    poll_op: &str,
    params: Value,
    poll_interval: std::time::Duration,
    max_wait: std::time::Duration,
    query_bridge: &mut (dyn FnMut(StateQuery) -> ToolFuture<'a, Result<Value, ToolError>> + Send),
) -> Result<Value, ToolError> {
    let started = query_bridge(StateQuery::new(start_op).with_params(params)).await?;
    match started.get("status").and_then(|v| v.as_str()) {
        Some("done") => return Ok(started.get("value").cloned().unwrap_or(Value::Null)),
        Some("failed") => {
            let msg = started
                .get("error")
                .and_then(|v| v.as_str())
                .map(ToString::to_string)
                .unwrap_or_else(|| format!("{tool_name} 失败"));
            return Err(ToolError::internal(msg));
        }
        Some("running") => {}
        other => {
            return Err(ToolError::internal(format!(
                "{start_op} 返回未知状态：{other:?}"
            )))
        }
    }
    let job_id = started
        .get("jobId")
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
        .ok_or_else(|| ToolError::internal(format!("{start_op} 缺少 jobId")))?
        .to_string();

    let deadline = std::time::Instant::now() + max_wait;
    let mut poll_attempt = 0usize;
    loop {
        let now = std::time::Instant::now();
        if now >= deadline {
            return Err(ToolError::internal(format!(
                "{tool_name} 任务超时（>{}s，jobId={job_id}）",
                max_wait.as_secs()
            )));
        }
        let remaining = deadline.saturating_duration_since(now);
        let delay = async_bridge_poll_delay(poll_attempt, poll_interval).min(remaining);
        poll_attempt = poll_attempt.saturating_add(1);
        tokio::time::sleep(delay).await;
        let polled =
            query_bridge(StateQuery::new(poll_op).with_params(json!({ "jobId": job_id }))).await?;
        match polled.get("status").and_then(|v| v.as_str()) {
            Some("running") => continue,
            Some("done") => return Ok(polled.get("value").cloned().unwrap_or(Value::Null)),
            Some("failed") => {
                let msg = polled
                    .get("error")
                    .and_then(|v| v.as_str())
                    .map(ToString::to_string)
                    .unwrap_or_else(|| format!("{tool_name} 失败"));
                return Err(ToolError::internal(msg));
            }
            other => {
                return Err(ToolError::internal(format!(
                    "{poll_op} 返回未知状态：{other:?}"
                )))
            }
        }
    }
}

#[cfg(test)]
pub(super) async fn run_context_inspect_async<'a, F, Fut>(
    params: Value,
    poll_interval: std::time::Duration,
    max_wait: std::time::Duration,
    query_bridge: F,
) -> Result<Value, ToolError>
where
    F: FnMut(StateQuery) -> Fut + Send,
    Fut: Future<Output = Result<Value, ToolError>> + Send + 'a,
{
    run_async_bridge_job(
        "context.inspect",
        "context-inspect-start",
        "context-inspect-poll",
        params,
        poll_interval,
        max_wait,
        query_bridge,
    )
    .await
}

// ── Zero-LLM 只读创作辅助工具（draft.* / rules.get / gate.check_mechanical）───

pub(super) const DRAFT_ID_MAX_LEN: usize = 128;
pub(super) const DRAFT_READ_DEFAULT_LIMIT: u64 = 200;
pub(super) const DRAFT_READ_MAX_LIMIT: u64 = 2000;
pub(super) const RULES_GET_MAX_SECTIONS: usize = 16;
pub(super) const RULES_GET_ALLOWED_SECTIONS: [&str; 4] =
    ["writingStyle", "antiAi", "bookRules", "planning"];
pub(super) const MECHANICAL_GATE_MAX_CHAPTER_CHARS: usize = 256;
pub(super) const MECHANICAL_GATE_MAX_TEXT_CHARS: usize = 100_000;

/// 严格校验并归一化工具入参：
/// - 必须是 JSON object；
/// - 拒绝未知键（即使值为 `null`）；
/// - 拒绝必填字段设为显式 `null`；
/// - 剥离可选字段上的显式 `null`（便于容错某些 JSON Schema 客户端为可选字段发送 `null`）。
pub(super) fn normalize_strict_object_args(
    args: &Value,
    tool: &str,
    allowed_fields: &[&str],
    required_fields: &[&str],
) -> Result<serde_json::Map<String, Value>, ToolError> {
    let object = args
        .as_object()
        .ok_or_else(|| ToolError::invalid_params(format!("{tool}: 参数必须是 object")))?;
    let mut normalized = serde_json::Map::with_capacity(object.len());
    for (field, value) in object {
        if !allowed_fields.contains(&field.as_str()) {
            return Err(ToolError::invalid_params(format!(
                "{tool}: 未知参数 `{field}`"
            )));
        }
        if value.is_null() {
            if required_fields.contains(&field.as_str()) {
                return Err(ToolError::invalid_params(format!(
                    "{tool}: 必填参数 `{field}` 不接受 null"
                )));
            }
            continue;
        }
        normalized.insert(field.clone(), value.clone());
    }
    Ok(normalized)
}

/// 严格校验 ASCII 标识符（如 `draftId` / `prepareId`）：1..=128 个 ASCII `[a-zA-Z0-9_-]` 字符。
pub(super) fn validate_ascii_id<'a>(
    raw: &'a str,
    tool: &str,
    field: &str,
) -> Result<&'a str, ToolError> {
    if raw.is_empty()
        || raw.len() > DRAFT_ID_MAX_LEN
        || !raw
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
    {
        return Err(ToolError::invalid_params(format!(
            "{tool}: `{field}` 必须是 1..={DRAFT_ID_MAX_LEN} 个 ASCII [a-zA-Z0-9_-] 字符"
        )));
    }
    Ok(raw)
}

/// 严格校验 `draftId`：1..=128 个 ASCII `[a-zA-Z0-9_-]` 字符。
pub(super) fn validate_draft_id<'a>(raw: &'a str, tool: &str) -> Result<&'a str, ToolError> {
    validate_ascii_id(raw, tool, "draftId")
}

/// 严格校验 64 位 ASCII 十六进制 SHA-256 摘要，并归一化为小写。
pub(super) fn validate_sha256_hex(raw: &str, tool: &str, field: &str) -> Result<String, ToolError> {
    if raw.len() != 64 || !raw.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err(ToolError::invalid_params(format!(
            "{tool}: `{field}` 必须是 64 位 ASCII 十六进制 SHA-256 字符串"
        )));
    }
    Ok(raw.to_ascii_lowercase())
}

/// 严格校验单行非空字符串（长度在 `min_chars..=max_chars`，trim 后非空，禁止任何控制字符）。
pub(super) fn validate_single_line_str<'a>(
    raw: &'a str,
    tool: &str,
    field: &str,
    min_chars: usize,
    max_chars: usize,
) -> Result<&'a str, ToolError> {
    let char_len = raw.chars().count();
    if char_len < min_chars
        || char_len > max_chars
        || raw.trim().is_empty()
        || raw.chars().any(char::is_control)
    {
        return Err(ToolError::invalid_params(format!(
            "{tool}: `{field}` 必须是 {min_chars}..={max_chars} 字符的非空单行字符串，且不得包含控制字符"
        )));
    }
    Ok(raw)
}

/// 严格校验允许换行但禁止 `\0` NUL 字节的非空字符串。
pub(super) fn validate_multiline_no_nul<'a>(
    raw: &'a str,
    tool: &str,
    field: &str,
    min_chars: usize,
    max_chars: usize,
) -> Result<&'a str, ToolError> {
    let char_len = raw.chars().count();
    if char_len < min_chars
        || char_len > max_chars
        || (min_chars > 0 && raw.trim().is_empty())
        || raw.contains('\0')
    {
        return Err(ToolError::invalid_params(format!(
            "{tool}: `{field}` 必须是 {min_chars}..={max_chars} 字符的有效字符串，且不得包含 NUL 字节"
        )));
    }
    Ok(raw)
}

/// 取可选枚举字符串参数。
pub(super) fn optional_enum_str(
    args: &Value,
    tool: &str,
    field: &str,
    allowed: &[&'static str],
) -> Result<Option<&'static str>, ToolError> {
    match args.get(field) {
        None | Some(Value::Null) => Ok(None),
        Some(v) => {
            let raw = v.as_str().ok_or_else(|| {
                ToolError::invalid_params(format!(
                    "{tool}: `{field}` 只接受 {}，收到 {v}",
                    allowed.join(" / ")
                ))
            })?;
            let matched = allowed.iter().copied().find(|a| *a == raw).ok_or_else(|| {
                ToolError::invalid_params(format!(
                    "{tool}: `{field}` 只接受 {}，收到 {raw}",
                    allowed.join(" / ")
                ))
            })?;
            Ok(Some(matched))
        }
    }
}

/// 取可选有限浮点参数（落在 `min..=max` 闭区间）。
pub(super) fn optional_finite_f64_in_range(
    args: &Value,
    tool: &str,
    field: &str,
    min: f64,
    max: f64,
) -> Result<Option<f64>, ToolError> {
    match args.get(field) {
        None | Some(Value::Null) => Ok(None),
        Some(v) => match v.as_f64() {
            Some(n) if n.is_finite() && (min..=max).contains(&n) => Ok(Some(n)),
            _ => Err(ToolError::invalid_params(format!(
                "{tool}: `{field}` 必须是 {min}..={max} 的有限数字，收到 {v}"
            ))),
        },
    }
}

/// 严格校验机械门控的 `chapter` 选择器：1..=256 字符、非空白、无控制字符、无 `..`、无路径分隔符。
pub(super) fn validate_mechanical_chapter<'a>(
    raw: &'a str,
    tool: &str,
) -> Result<&'a str, ToolError> {
    let char_len = raw.chars().count();
    if char_len == 0
        || char_len > MECHANICAL_GATE_MAX_CHAPTER_CHARS
        || raw.trim().is_empty()
        || raw.chars().any(char::is_control)
        || raw.contains("..")
        || raw.contains('/')
        || raw.contains('\\')
    {
        return Err(ToolError::invalid_params(format!(
            "{tool}: `chapter` 必须是 1..={MECHANICAL_GATE_MAX_CHAPTER_CHARS} 字符的非空章节编号或文件名，且不得包含控制字符、`..`、`/` 或 `\\`"
        )));
    }
    Ok(raw)
}

pub(super) const CONTEXT_PREPARE_MAX_TASK_CHARS: usize = 4_000;
pub(super) const CONTEXT_PREPARE_MAX_DIMENSION_CHARS: usize = 64;
pub(super) const CONTEXT_PREPARE_DEFAULT_LIMIT: u64 = 16_000;
pub(super) const CONTEXT_PREPARE_LIMIT_MAX: u64 = 50_000;
pub(super) const CONTEXT_PREPARE_PAGE_MAX: u64 = 10_000;
/// JS `Number.MAX_SAFE_INTEGER`（2^53 - 1），避免透传到 WebView JSON 时发生双精度截断。
pub(super) const JS_MAX_SAFE_INTEGER: u64 = 9_007_199_254_740_991;

// ── Phase 2 Zero-LLM 只读工具（workflow.next / foreshadowing.list / character.read / outline.read / style.exemplars / chapter.search）──

pub(super) const FORESHADOWING_STATUS_ENUM: [&str; 7] = [
    "all",
    "active",
    "planted",
    "advanced",
    "resolved",
    "abandoned",
    "overdue",
];
pub(super) const FORESHADOWING_DEBT_LEVEL_ENUM: [&str; 3] = ["critical", "warning", "normal"];
pub(super) const ATOMIC_READ_MAX_CHAPTER: u64 = 100_000;
pub(super) const ATOMIC_READ_MAX_OFFSET: u64 = 100_000;
pub(super) const OUTLINE_READ_MAX_OFFSET: u64 = 10_000_000;
pub(super) const FORESHADOWING_LIST_MAX_LIMIT: u64 = 200;
pub(super) const CHARACTER_READ_MAX_LIMIT: u64 = 200;
pub(super) const CHARACTER_READ_MAX_QUERY_CHARS: usize = 200;
pub(super) const OUTLINE_READ_MAX_WINDOW: u64 = 10;
pub(super) const OUTLINE_READ_MAX_VOLUME: u64 = 10_000;
pub(super) const OUTLINE_READ_FILE_MAX_LIMIT: u64 = 50_000;
pub(super) const OUTLINE_READ_CHAPTER_MAX_LIMIT: u64 = 200;
pub(super) const STYLE_EXEMPLARS_MARK_TYPES: [&str; 6] =
    ["style", "voice", "pacing", "thrill", "pull", "consistency"];
pub(super) const STYLE_EXEMPLARS_MAX_TOP_K: u64 = 100;
pub(super) const STYLE_EXEMPLARS_MIN_CHARS_PER_ITEM: u64 = 50;
pub(super) const STYLE_EXEMPLARS_MAX_CHARS_PER_ITEM: u64 = 10_000;
pub(super) const STYLE_EXEMPLARS_MAX_LIMIT: u64 = 200;
pub(super) const CHAPTER_SEARCH_SCOPE_ENUM: [&str; 6] = [
    "chapters", "all", "entities", "outlines", "memory", "drafts",
];
pub(super) const CHAPTER_SEARCH_MAX_QUERY_CHARS: usize = 500;
pub(super) const CHAPTER_SEARCH_MAX_LIMIT: u64 = 100;
pub(super) const CHAPTER_SEARCH_MIN_CONTEXT_CHARS: u64 = 20;
pub(super) const CHAPTER_SEARCH_MAX_CONTEXT_CHARS: u64 = 1_000;
/// 权威六维评分键（与 `src/lib/mcp/mcp-contracts.json` 及前端 `SIX_REVIEW_DIMENSION_ORDER` 对齐；DEF-057）。
pub(super) const DRAFT_REVIEW_DIMENSION_KEYS: [&str; 6] = [
    "thrill",
    "consistency",
    "pacing",
    "character",
    "continuity",
    "pull",
];
pub(super) const DRAFT_DIFF_MAX_CONTEXT_LINES: u64 = 10;
pub(super) const DRAFT_DIFF_MAX_HUNKS: u64 = 200;
pub(super) const DRAFT_DIFF_MIN_MAX_CHARS: u64 = 500;
pub(super) const DRAFT_DIFF_MAX_MAX_CHARS: u64 = 50_000;
pub(super) const AUDIT_LONGFORM_HEALTH_SECTIONS: [&str; 5] = [
    "foreshadowing",
    "chaseDebt",
    "emotion",
    "drafts",
    "canonRisk",
];
pub(super) const AUDIT_LONGFORM_HEALTH_MAX_TOP_K: u64 = 50;
pub(super) const AUDIT_LONGFORM_HEALTH_MIN_BREAKER: f64 = -10.0;
pub(super) const AUDIT_LONGFORM_HEALTH_MAX_BREAKER: f64 = 0.0;

// 构造 P0 只读注册表。
// ── P2：项目动作（全部转发既有管线/命令，不新造写路径）─────────────────────

/// 取必填字符串参数。缺失/类型不符一律 `INVALID_PARAMS`（协议层错误）。
pub(super) fn require_str<'a>(
    args: &'a Value,
    tool: &str,
    field: &str,
) -> Result<&'a str, ToolError> {
    match args.get(field).and_then(|v| v.as_str()) {
        Some(v) if !v.trim().is_empty() => Ok(v),
        Some(_) => Err(ToolError::invalid_params(format!(
            "{tool}: `{field}` 不能为空"
        ))),
        None => Err(ToolError::invalid_params(format!(
            "{tool}: 缺少字符串参数 `{field}`"
        ))),
    }
}

/// 取可选正整数参数。给了就必须是正整数——静默忽略非法值会让调用方以为生效了。
#[cfg(test)]
pub(super) fn optional_positive_int(
    args: &Value,
    tool: &str,
    field: &str,
) -> Result<Option<u64>, ToolError> {
    match args.get(field) {
        None | Some(Value::Null) => Ok(None),
        Some(v) => match v.as_u64() {
            Some(n) if n > 0 => Ok(Some(n)),
            _ => Err(ToolError::invalid_params(format!(
                "{tool}: `{field}` 必须是正整数，收到 {v}"
            ))),
        },
    }
}

pub(super) const OUTLINE_WRITE_MAX_FILENAME_CHARS: usize = 128;
pub(super) const OUTLINE_WRITE_MAX_CONTENT_CHARS: usize = 200_000;

/// 严格校验 `outline.write` 的文件名：1..=128 字符、单段安全文件名、禁止点开头/路径穿越/ADS/控制字符/Windows 保留设备名、强制 `.md` 后缀（大小写不敏感）。
pub(super) fn validate_outline_filename<'a>(
    raw: &'a str,
    tool: &str,
) -> Result<&'a str, ToolError> {
    let char_len = raw.chars().count();
    if char_len == 0 || char_len > OUTLINE_WRITE_MAX_FILENAME_CHARS {
        return Err(ToolError::invalid_params(format!(
            "{tool}: `filename` 长度必须在 1..={OUTLINE_WRITE_MAX_FILENAME_CHARS} 字符之间，收到 {char_len}"
        )));
    }
    if raw.starts_with('.') {
        return Err(ToolError::invalid_params(format!(
            "{tool}: `filename` 不允许以 `.` 开头：{raw}"
        )));
    }
    if raw.contains("..") {
        return Err(ToolError::invalid_params(format!(
            "{tool}: `filename` 不允许包含 `..`：{raw}"
        )));
    }
    crate::agent_gate_policy::validate_safe_single_segment(raw, "filename").tool_invalid(tool)?;
    // 补充防御：`CON .md` / `NUL .md` 等在首段与 `.md` 间夹尾随空格的 Windows 保留设备名变体。
    let first_segment = raw
        .split('.')
        .next()
        .unwrap_or_default()
        .trim_end_matches(' ');
    if crate::agent_gate_policy::is_windows_reserved_device_name(first_segment) {
        return Err(ToolError::invalid_params(format!(
            "{tool}: `filename` 不允许使用 Windows 保留设备名：{raw}"
        )));
    }
    if !raw.to_ascii_lowercase().ends_with(".md") {
        return Err(ToolError::invalid_params(format!(
            "{tool}: `filename` 必须使用 `.md` 后缀：{raw}"
        )));
    }
    let stem = &raw[..raw.len() - 3];
    if stem.trim().is_empty() || stem.ends_with('.') {
        return Err(ToolError::invalid_params(format!(
            "{tool}: `filename` 主干不能为空且不能以 `.` 结尾：{raw}"
        )));
    }
    Ok(raw)
}

// ── TASK-002：6 个零 LLM 规划/治理写工具（SessionScope::Project）──────────────

pub(super) const PLANNING_WORLD_LAYERS: [&str; 13] = [
    "axioms",
    "background",
    "geography",
    "cultures",
    "races",
    "magicSystem",
    "politics",
    "technology",
    "economy",
    "religions",
    "history",
    "conflicts",
    "factions",
];
pub(super) const PLANNING_DIRECTOR_PHASES: [&str; 5] =
    ["idea", "world", "character", "outline", "chapters"];
pub(super) const PLANNING_FANFIC_MODES: [&str; 4] = ["canon", "au", "ooc", "cp"];
pub(super) const PLANNING_FORESHADOWING_STATUSES: [&str; 4] =
    ["planted", "advanced", "resolved", "abandoned"];
pub(super) const PLANNING_SUBPLOT_STATUSES: [&str; 4] =
    ["proposed", "active", "paused", "resolved"];
pub(super) const PLANNING_MAX_CHAPTER_NUM: u64 = 100_000;
pub(super) const PLANNING_MAX_VOLUME_NUM: u64 = 1_000;

pub(super) fn validate_planning_string_array(
    value: &Value,
    tool: &str,
    field: &str,
    max_items: usize,
    max_item_chars: usize,
    single_line: bool,
) -> Result<Vec<String>, ToolError> {
    let arr = value
        .as_array()
        .ok_or_else(|| ToolError::invalid_params(format!("{tool}: `{field}` 必须是字符串数组")))?;
    if arr.len() > max_items {
        return Err(ToolError::invalid_params(format!(
            "{tool}: `{field}` 最多 {max_items} 项（收到 {}）",
            arr.len()
        )));
    }
    let mut seen = std::collections::HashSet::with_capacity(arr.len());
    let mut out = Vec::with_capacity(arr.len());
    for (idx, item) in arr.iter().enumerate() {
        let raw = item.as_str().ok_or_else(|| {
            ToolError::invalid_params(format!("{tool}: `{field}[{idx}]` 必须是字符串"))
        })?;
        let item_field = format!("{field}[{idx}]");
        if single_line {
            validate_single_line_str(raw, tool, &item_field, 1, max_item_chars)?;
        } else {
            validate_multiline_no_nul(raw, tool, &item_field, 1, max_item_chars)?;
        }
        let trimmed = raw.trim().to_string();
        if seen.insert(trimmed.clone()) {
            out.push(trimmed);
        }
    }
    Ok(out)
}

pub(super) fn validate_optional_text_allow_empty(
    args: &Value,
    tool: &str,
    field: &str,
    max_chars: usize,
    single_line: bool,
) -> Result<Option<String>, ToolError> {
    match args.get(field) {
        None | Some(Value::Null) => Ok(None),
        Some(v) => {
            let raw = v.as_str().ok_or_else(|| {
                ToolError::invalid_params(format!("{tool}: `{field}` 必须是字符串"))
            })?;
            let char_len = raw.chars().count();
            if char_len > max_chars || raw.contains('\0') {
                return Err(ToolError::invalid_params(format!(
                    "{tool}: `{field}` 长度不能超过 {max_chars} 且不得包含 NUL 字节"
                )));
            }
            if single_line && raw.chars().any(char::is_control) {
                return Err(ToolError::invalid_params(format!(
                    "{tool}: `{field}` 不得包含控制字符"
                )));
            }
            Ok(Some(raw.trim().to_string()))
        }
    }
}

pub(super) fn validate_positive_u64_array(
    value: &Value,
    tool: &str,
    field: &str,
    max_items: usize,
    max_val: u64,
) -> Result<Vec<u64>, ToolError> {
    let arr = value
        .as_array()
        .ok_or_else(|| ToolError::invalid_params(format!("{tool}: `{field}` 必须是整数数组")))?;
    if arr.len() > max_items {
        return Err(ToolError::invalid_params(format!(
            "{tool}: `{field}` 最多 {max_items} 项（收到 {}）",
            arr.len()
        )));
    }
    let mut set = std::collections::BTreeSet::new();
    for (idx, item) in arr.iter().enumerate() {
        match item.as_u64() {
            Some(n) if (1..=max_val).contains(&n) => {
                set.insert(n);
            }
            _ => {
                return Err(ToolError::invalid_params(format!(
                    "{tool}: `{field}[{idx}]` 必须是 1..={max_val} 的整数，收到 {item}"
                )));
            }
        }
    }
    Ok(set.into_iter().collect())
}

pub(super) fn validate_optional_non_empty_text(
    args: &Value,
    tool: &str,
    field: &str,
    max_chars: usize,
    single_line: bool,
) -> Result<Option<String>, ToolError> {
    match validate_optional_text_allow_empty(args, tool, field, max_chars, single_line)? {
        None => Ok(None),
        Some(text) => {
            if text.is_empty() {
                return Err(ToolError::invalid_params(format!(
                    "{tool}: `{field}` 不能为空白字符串"
                )));
            }
            Ok(Some(text))
        }
    }
}

/// 零闭包 `ToolError` 上下文适配 trait，消除重复的 `.map_err(|e| ToolError::...(format!(...)))` 闭包区域。
pub(crate) trait ToolResultCtxExt<T> {
    fn tool_internal(self, prefix: &str) -> Result<T, ToolError>;
    fn tool_internal_fmt(self, args: std::fmt::Arguments<'_>) -> Result<T, ToolError>;
    fn tool_invalid(self, prefix: &str) -> Result<T, ToolError>;
}

impl<T, E: std::fmt::Display> ToolResultCtxExt<T> for Result<T, E> {
    #[inline]
    fn tool_internal(self, prefix: &str) -> Result<T, ToolError> {
        match self {
            Ok(v) => Ok(v),
            Err(e) => Err(ToolError::internal(format!("{prefix}: {e}"))),
        }
    }

    #[inline]
    fn tool_internal_fmt(self, args: std::fmt::Arguments<'_>) -> Result<T, ToolError> {
        match self {
            Ok(v) => Ok(v),
            Err(e) => Err(ToolError::internal(format!("{args}: {e}"))),
        }
    }

    #[inline]
    fn tool_invalid(self, prefix: &str) -> Result<T, ToolError> {
        match self {
            Ok(v) => Ok(v),
            Err(e) => Err(ToolError::invalid_params(format!("{prefix}: {e}"))),
        }
    }
}

/// 零闭包 `Option -> Result<T, ToolError>` 上下文适配 trait，消除重复的 `.ok_or_else(|| ToolError::...(...))` 闭包区域。
pub(crate) trait ToolOptionCtxExt<T> {
    #[cfg(test)]
    fn ok_or_invalid(self, msg: &str) -> Result<T, ToolError>;
    fn ok_or_invalid_fmt(self, args: std::fmt::Arguments<'_>) -> Result<T, ToolError>;
    fn ok_or_internal(self, msg: &str) -> Result<T, ToolError>;
}

impl<T> ToolOptionCtxExt<T> for Option<T> {
    #[cfg(test)]
    #[inline]
    fn ok_or_invalid(self, msg: &str) -> Result<T, ToolError> {
        match self {
            Some(v) => Ok(v),
            None => Err(ToolError::invalid_params(msg)),
        }
    }

    #[inline]
    fn ok_or_invalid_fmt(self, args: std::fmt::Arguments<'_>) -> Result<T, ToolError> {
        match self {
            Some(v) => Ok(v),
            None => Err(ToolError::invalid_params(format!("{args}"))),
        }
    }

    #[inline]
    fn ok_or_internal(self, msg: &str) -> Result<T, ToolError> {
        match self {
            Some(v) => Ok(v),
            None => Err(ToolError::internal(msg)),
        }
    }
}

#[cfg(test)]
#[path = "shared_tests.rs"]
mod tests;

#[cfg(test)]
#[path = "shared_w3b_tests.rs"]
mod w3b_tests;

#[cfg(test)]
#[path = "shared_w3c2_tests.rs"]
mod w3c2_tests;

#[cfg(test)]
#[path = "shared_w3c3_tests.rs"]
mod w3c3_tests;

#[cfg(test)]
#[path = "shared_w3c5_tests.rs"]
mod w3c5_tests;
