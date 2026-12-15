//! 对外 MCP 控制面（方案 `d23eb1df`，P0）。
//!
//! 应用内起一个**仅监听 `127.0.0.1`** 的 MCP 服务端，供 Claude Code / PI 等外部
//! Agent 以 MCP 客户端身份接入。P0 阶段**只读**：注册表里不得出现任何写工具
//! （`architecture-constraints-400`：控制台=只读投影锁定）。
//!
//! ## 边界
//!
//! * 只绑回环。没有 `0.0.0.0` 分支，没有端口转发支持——外部 Agent 必须与本应用同机。
//! * 鉴权是唯一一道门：无 token / 错 token 一律 401，且 token 为空时 fail-closed。
//! * 端口被占**明确报错**，不静默换端口（换端口会让已配好的客户端连到别的进程）。
//! * 启动失败不影响应用启动：调用方拿到 `Err` 后把「外部控制」标记为不可用即可。
//!
//! ## 为什么不用已有的 `mcp-test` feature
//!
//! 仓库里已有 `tauri-plugin-mcp-bridge`（feature `mcp-test`，WebSocket 9223），但那是
//! **dev-only 的 webview 调试控制面**——它驱动真实 webview 做 IPC 验真，且 release
//! 物理剥离。本模块是**产品能力**：类型化领域工具、随 release 发布、权限分层。
//! 两者用途不同，不能互相替代，也不共用端口。

pub mod acl;
pub mod antigravity_config;
pub mod auth;
mod handle;
mod http_guards;
pub mod project_lifecycle_tools;
pub mod protocol;
pub mod registry;
pub mod session;
pub mod state_bridge;
pub mod tools;
pub mod trusted_workspaces;
pub mod writes;

pub use antigravity_config::{
    sync_existing_mcp_config_token, write_antigravity_mcp_config_to_path,
    write_dual_profile_antigravity_mcp_config_to_path,
};
pub use auth::ProfileTokens;
use handle::write_antigravity_config_with_handle;
pub use handle::{
    build_profile_token_statuses, build_profile_tokens_status, build_token_status,
    token_status_sync, AntigravityMcpConfigWriteResult, McpServerHandle, McpServerStatus,
    McpTokenStatus,
};
#[cfg(test)]
use http_guards::{
    is_allowed_host, resolve_requested_profile, MAX_CLIENT_INFO_NAME_CHARS,
    MAX_CLIENT_INFO_VERSION_CHARS,
};
use http_guards::{
    log_mcp_dispatch_audit, next_mcp_request_id, resolve_mcp_session_context,
    verify_mcp_guards_and_profile, McpSessionOutcome, RateLimiter,
};
pub use http_guards::{
    AUTH_FAIL_BACKOFF_THRESHOLD, AUTH_FAIL_BASE_BACKOFF_SECS, AUTH_FAIL_MAX_BACKOFF_SECS,
    RATE_LIMIT_MAX_REQUESTS, RATE_LIMIT_WINDOW_SECS,
};
pub use session::ToolProfile;

use std::sync::Arc;
#[cfg(test)]
use std::time::Duration;

use axum::body::Bytes;
use axum::extract::{DefaultBodyLimit, RawQuery, State};
#[cfg(test)]
use axum::http::HeaderValue;
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::post;
use axum::Router;
use serde_json::{json, Value};

use protocol::{
    error_response, initialize_result, ok_response, tool_error, tool_result, JsonRpcRequest,
    INTERNAL_ERROR, INVALID_REQUEST, METHOD_NOT_FOUND, PARSE_ERROR,
};
use registry::{ToolError, ToolRegistry};
use tools::ToolContext;

/// 默认监听端口。选 45871 是因为它不在既有占用表里（9223 是 mcp-bridge，
/// 2420 是 Vite dev，1420/1421 是 Tauri 默认 dev）。
pub const DEFAULT_PORT: u16 = 45871;

/// 单次 HTTP 请求体硬上限（4 MiB）。
pub const MAX_BODY_BYTES: usize = 4 * 1024 * 1024;

/// 服务端运行态。
pub struct ServerState {
    /// 当前有效的 4 档 per-profile Bearer token。轮换后由上层替换整个 `ServerState`，不做原地变更。
    pub tokens: auth::ProfileTokens,
    pub port: u16,
    pub registry: Arc<ToolRegistry>,
    /// 工具执行上下文（状态桥句柄 + 可选 AppHandle）。
    pub ctx: Arc<ToolContext>,
    /// 活跃会话表（设置页的「已连接会话」与可掐断依据）。
    pub sessions: Arc<session::SessionRegistry>,
    /// 受信任工作区根目录白名单存储（持久化于应用数据目录，供 MCP project 工具鉴界）。
    pub trusted_workspaces: Arc<trusted_workspaces::TrustedWorkspacesStore>,
    /// 服务端授予的权限域。新会话在 `initialize` 时继承它，之后不随服务端变化。
    pub granted_scope: session::SessionScope,
    revoked: std::sync::atomic::AtomicBool,
    rate_limiter: RateLimiter,
}

/// 本地回环 MCP 服务的运行期绑定指纹（供同进程 ACP 会话活体检测漂移/停机）。
///
/// 安全不变量：
/// - 刻意不派生 `Serialize`，绝不直接透传给 WebView；
/// - 仅保存 Bearer token 的 SHA-256 十六进制摘要，绝不存明文 token；
/// - 手动实现 `Debug` 并对 `token_fingerprint` 脱敏，防止日志泄露凭据或摘要。
#[derive(Clone, PartialEq, Eq)]
pub struct LocalMcpBinding {
    pub port: u16,
    pub scope: session::SessionScope,
    pub token_fingerprint: String,
    pub generation: u64,
}

impl std::fmt::Debug for LocalMcpBinding {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("LocalMcpBinding")
            .field("port", &self.port)
            .field("scope", &self.scope)
            .field("token_fingerprint", &"<redacted>")
            .field("generation", &self.generation)
            .finish()
    }
}

/// 一次运行中的服务端句柄。
///
/// `stop()` 会 abort 监听任务——listener 随任务一起被 drop，端口真正释放。
/// 只把标志位置 false 不叫停止监听。
pub struct RunningServer {
    pub port: u16,
    abort: tokio::task::AbortHandle,
    /// 保留状态句柄，让 `mcp_server_status` 能读到会话表。
    state: Arc<ServerState>,
    /// 单调递增实例代数（每次启动/重启/token 轮换递增），供 `LocalMcpBinding` 区分重启实例。
    generation: u64,
}

impl RunningServer {
    pub fn stop(&self) {
        self.state
            .revoked
            .store(true, std::sync::atomic::Ordering::Release);
        self.abort.abort();
        // 监听一停，已握手会话就不该继续显示为「连着」。
        self.state.sessions.clear();
    }

    /// 当前会话快照（先清理空闲超时会话）。
    pub fn sessions(&self) -> Vec<session::SessionInfo> {
        self.state.sessions.evict_expired();
        self.state.sessions.list()
    }

    /// 构造当前运行实例的脱敏绑定指纹（全部 4 档 token 的规范联合 SHA-256 摘要，不含明文 token）。
    fn binding(&self) -> LocalMcpBinding {
        LocalMcpBinding {
            port: self.port,
            scope: self.state.granted_scope,
            token_fingerprint: self.state.tokens.combined_fingerprint(),
            generation: self.generation,
        }
    }
}

/// 分发一条 JSON-RPC 请求。
///
/// 返回 `None` 表示这是通知（无 `id`），按 MCP 规范不得回响应体。
pub async fn dispatch(state: &ServerState, req: &JsonRpcRequest) -> Option<Value> {
    // 默认按**最小权限** + `WriterSub` 分发：调用方没声明身份时不得获得写权限。
    dispatch_as(state, req, session::SessionScope::Read).await
}

/// 按调用方权限域分发（默认 `ToolProfile::WriterSub`，仅显式声明 `?profile=full-legacy` 才开启全量兼容）。
pub async fn dispatch_as(
    state: &ServerState,
    req: &JsonRpcRequest,
    caller: session::SessionScope,
) -> Option<Value> {
    dispatch_as_with_profile(state, req, caller, session::ToolProfile::WriterSub).await
}

/// 按调用方 `(SessionScope, ToolProfile)` 分发（保留测试兼容签名的无会话重载）。
pub async fn dispatch_as_with_profile(
    state: &ServerState,
    req: &JsonRpcRequest,
    caller: session::SessionScope,
    profile: session::ToolProfile,
) -> Option<Value> {
    dispatch_as_with_session(state, req, caller, profile, None).await
}

/// 按调用方 `(SessionScope, ToolProfile, session_id)` 分发请求并把请求级会话/白名单上下文透传给工具。
pub async fn dispatch_as_with_session(
    state: &ServerState,
    req: &JsonRpcRequest,
    caller: session::SessionScope,
    profile: session::ToolProfile,
    session_id: Option<&str>,
) -> Option<Value> {
    if req.is_notification() {
        // 通知一律不回响应；`notifications/initialized` 就是唯一会来的那种。
        return None;
    }
    let id = req.id.clone().unwrap_or(Value::Null);

    match req.method.as_str() {
        "initialize" => {
            let requested = req
                .params
                .as_ref()
                .and_then(|p| p.get("protocolVersion"))
                .and_then(|v| v.as_str());
            Some(ok_response(id, initialize_result(requested)))
        }
        "ping" => Some(ok_response(id, json!({}))),
        "tools/list" => Some(ok_response(id, state.registry.list_for(caller, profile))),
        "tools/call" => Some(
            handle_tools_call(state, id, req.params.as_ref(), caller, profile, session_id).await,
        ),
        other => Some(error_response(
            Some(id),
            METHOD_NOT_FOUND,
            &format!("method not found: {other}"),
        )),
    }
}

/// `tools/call` 分支。
///
/// 区分两类失败，这个区分是 MCP 规范要求的、也是客户端重试逻辑的依据：
/// * **协议层**失败（参数缺失/工具不存在）→ JSON-RPC `error`
/// * **业务层**失败（工具被 Profile 隐藏 / scope 不足 / 工具执行失败）→ HTTP 200 + `isError: true`
async fn handle_tools_call(
    state: &ServerState,
    id: Value,
    params: Option<&Value>,
    caller: session::SessionScope,
    profile: session::ToolProfile,
    session_id: Option<&str>,
) -> Value {
    let Some(params) = params else {
        return error_response(Some(id), INVALID_REQUEST, "tools/call requires params");
    };
    let Some(name) = params.get("name").and_then(|v| v.as_str()) else {
        return error_response(Some(id), INVALID_REQUEST, "tools/call requires params.name");
    };
    let empty = json!({});
    let args = params.get("arguments").unwrap_or(&empty);

    // 1. 未知工具优先报标准 JSON-RPC -32601（不得被误归类为 Profile 隐藏）。
    let Some(required) = state.registry.required_scope(name) else {
        return error_response(Some(id), METHOD_NOT_FOUND, &format!("unknown tool: {name}"));
    };

    // 2. Profile 门控优先于 scope 门控：订阅写作模式下隐藏工具应直接给出零 LLM 替代方案。
    if !profile.allows(name) {
        let (replacements, message) = profile.blocked_guidance(name);
        let payload = json!({
            "code": "TOOL_HIDDEN_BY_PROFILE",
            "tool": name,
            "activeProfile": profile.as_str(),
            "replacementTools": replacements,
            "message": message,
        });
        let text = serde_json::to_string(&payload).unwrap_or_else(|_| payload.to_string());
        return ok_response(id, tool_error(&text));
    }

    // 3. 权限闸门放在请求管线里而不是工具实现里：授权是请求上下文的事，
    //    让每个工具自己判断会被漏掉一个。工具声明所需 scope，这里统一比对。
    if !caller.satisfies(required) {
        return ok_response(
            id,
            tool_error(&format!(
                "权限不足：{name} 需要 scope=\"{}\"，当前会话是 scope=\"{}\"。请在设置页「外部控制」里打开写入授权并重新连接客户端。",
                required.as_str(),
                caller.as_str()
            )),
        );
    }

    // 单个调用走请求局部上下文：把这一次的 caller + profile + 会话 id 与工作区白名单带进工具，
    // 共享 `state.ctx` 本身不被改写（它会被后续请求复用，写进去等于把授权或会话绑定串给别的会话）。
    let ctx = state.ctx.for_caller_with_request_context(
        caller,
        profile,
        session_id.map(str::to_string),
        Some(Arc::clone(&state.sessions)),
        Some(Arc::clone(&state.trusted_workspaces)),
    );
    match state.registry.call(&ctx, name, args).await {
        None => error_response(Some(id), METHOD_NOT_FOUND, &format!("unknown tool: {name}")),
        Some(Ok(value)) => ok_response(id, tool_result(&value)),
        Some(Err(ToolError { code, message })) => {
            // 参数类错误走 JSON-RPC error；其余按业务失败处理（200 + isError）。
            if code == protocol::INVALID_PARAMS {
                error_response(Some(id), code, &message)
            } else {
                ok_response(id, tool_error(&message))
            }
        }
    }
}

/// HTTP 入口（MCP Streamable HTTP `POST /mcp`）。
async fn handle_mcp(
    State(state): State<Arc<ServerState>>,
    RawQuery(raw_query): RawQuery,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    let req_id = next_mcp_request_id();
    let started = std::time::Instant::now();
    if body.len() > MAX_BODY_BYTES {
        log::warn!(
            "[mcp_server] req_id={req_id} outcome=payload_too_large status=413 bytes={}",
            body.len()
        );
        return (
            StatusCode::PAYLOAD_TOO_LARGE,
            axum::Json(json!({ "error": "request body exceeds limit" })),
        )
            .into_response();
    }
    let (caller_token_profile, requested_profile) =
        match verify_mcp_guards_and_profile(&state, raw_query.as_deref(), &headers, req_id) {
            Ok(pair) => pair,
            Err(resp) => return *resp,
        };

    let req: JsonRpcRequest = match serde_json::from_slice(&body) {
        Ok(r) => r,
        Err(e) => {
            log::warn!("[mcp_server] req_id={req_id} outcome=parse_error");
            return (
                StatusCode::OK,
                axum::Json(error_response(
                    None,
                    PARSE_ERROR,
                    &format!("invalid JSON: {e}"),
                )),
            )
                .into_response();
        }
    };

    // jsonrpc 字段必须是 "2.0"，否则按无效请求处理（不做宽松兼容）。
    if req.jsonrpc != "2.0" {
        log::warn!(
            "[mcp_server] req_id={req_id} method={} outcome=invalid_jsonrpc",
            req.method
        );
        return (
            StatusCode::OK,
            axum::Json(error_response(
                req.id.clone(),
                INVALID_REQUEST,
                "jsonrpc must be \"2.0\"",
            )),
        )
            .into_response();
    }

    // 会话：`initialize` 新建（并用 Mcp-Session-Id 头下发，同时冻结 ToolProfile 与签发 Token 档位），
    // 其余请求必须携带有效 `Mcp-Session-Id` 头（SEC-1 fail-closed + D2 反预言机）：
    // - 缺失 / 空白 / 非 UTF-8 一律 401 Unauthorized；
    // - 未知 / 已过期 / 已吊销 / 跨 Token 均返回同一 404 Not Found（严禁降级到 Read 或隐式建会话）。
    let (issued_session_id, active_session_id, caller_scope, caller_profile) =
        match resolve_mcp_session_context(
            &state,
            &headers,
            &req,
            caller_token_profile,
            requested_profile,
        ) {
            McpSessionOutcome::Ready {
                issued_session_id,
                active_session_id,
                caller_scope,
                caller_profile,
            } => (
                issued_session_id,
                active_session_id,
                caller_scope,
                caller_profile,
            ),
            McpSessionOutcome::Reject(resp) => {
                log_mcp_dispatch_audit(
                    req_id,
                    &req.method,
                    None,
                    headers.get("mcp-session-id").and_then(|v| v.to_str().ok()),
                    "session_rejected",
                    started.elapsed().as_millis(),
                    true,
                );
                return resp;
            }
        };

    let tool_name = if req.method == "tools/call" {
        req.params
            .as_ref()
            .and_then(|p| p.get("name"))
            .and_then(|v| v.as_str())
    } else {
        None
    };
    let dispatch_result = dispatch_as_with_session(
        &state,
        &req,
        caller_scope,
        caller_profile,
        active_session_id.as_deref(),
    )
    .await;
    let sid_for_log = active_session_id
        .as_deref()
        .or(issued_session_id.as_deref());
    let (outcome, is_warn) = match &dispatch_result {
        None => ("accepted", false),
        Some(val) if val.get("error").is_some() => ("rpc_error", true),
        Some(_) => ("ok", false),
    };
    log_mcp_dispatch_audit(
        req_id,
        &req.method,
        tool_name,
        sid_for_log,
        outcome,
        started.elapsed().as_millis(),
        is_warn,
    );

    let mut resp = match dispatch_result {
        None => StatusCode::ACCEPTED.into_response(),
        Some(value) => (StatusCode::OK, axum::Json(value)).into_response(),
    };
    if let Some(sid) = issued_session_id {
        if let Ok(value) = axum::http::HeaderValue::from_str(&sid) {
            resp.headers_mut()
                .insert(axum::http::HeaderName::from_static("mcp-session-id"), value);
        }
    }
    resp
}

/// MCP Streamable HTTP 会话终止入口（`DELETE /mcp`）：校验同一套安全/鉴权与 D1 Profile 上限闸门后，
/// 仅在 `session.token_profile == caller_token_profile` 时移除对应 `Mcp-Session-Id`（D2 跨 Token 静默返回 204，不终止他人会话）。
async fn handle_mcp_delete(
    State(state): State<Arc<ServerState>>,
    RawQuery(raw_query): RawQuery,
    headers: HeaderMap,
) -> Response {
    let req_id = next_mcp_request_id();
    let started = std::time::Instant::now();
    let (caller_token_profile, _requested_profile) =
        match verify_mcp_guards_and_profile(&state, raw_query.as_deref(), &headers, req_id) {
            Ok(pair) => pair,
            Err(resp) => return *resp,
        };
    let sid = headers
        .get("mcp-session-id")
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .filter(|s| !s.is_empty());
    if let Some(sid) = sid {
        state.sessions.remove_for_token(sid, caller_token_profile);
    }
    log_mcp_dispatch_audit(
        req_id,
        "DELETE",
        None,
        sid,
        "session_deleted",
        started.elapsed().as_millis(),
        false,
    );
    StatusCode::NO_CONTENT.into_response()
}

/// 构造 router。单独抽出来便于在测试里直接驱动。
/// 支持 `POST /mcp`（请求/通知）与 `DELETE /mcp`（会话终止）；`GET /mcp` 按 MCP Streamable HTTP 规范返回 `405 Method Not Allowed`。
pub fn router(state: Arc<ServerState>) -> Router {
    Router::new()
        .route("/mcp", post(handle_mcp).delete(handle_mcp_delete))
        .layer(DefaultBodyLimit::max(MAX_BODY_BYTES))
        .with_state(state)
}

/// 绑定端口并启动监听（不持有 AppHandle，供测试与生产共用）。
async fn serve(state: ServerState, port: u16) -> Result<RunningServer, String> {
    state.tokens.validate()?;
    // 换 scope / 轮换 token 都是「先停旧监听再起新监听」。旧监听是 `abort` 掉的，
    // 内核释放端口比 abort 返回稍晚，紧接着重绑会撞 `10048 端口占用`。
    // 这里做有界重试：端口最终一定会释放，但第一次 bind 常常抢不过内核。
    // 重试是兜底而不是延迟预算——正常情况下第一次就成功。
    let mut listener = None;
    let mut last_err = None;
    for attempt in 0..20u32 {
        match tokio::net::TcpListener::bind(("127.0.0.1", port)).await {
            Ok(l) => {
                listener = Some(l);
                break;
            }
            Err(e) => {
                last_err = Some(e);
                if attempt == 0 {
                    // 只在第一次留痕，避免正常重启刷出 20 行日志。
                    log::debug!("[mcp_server] bind 127.0.0.1:{port} 暂不可用，重试中");
                }
                tokio::time::sleep(std::time::Duration::from_millis(100)).await;
            }
        }
    }
    let listener = listener.ok_or_else(|| {
        format!(
            "[mcp_server] bind 127.0.0.1:{port} failed after retries: {}",
            last_err
                .map(|e| e.to_string())
                .unwrap_or_else(|| "unknown".to_string())
        )
    })?;
    let bound = listener
        .local_addr()
        .map_err(|e| format!("[mcp_server] local_addr failed: {e}"))?
        .port();

    let state = Arc::new(ServerState {
        port: bound,
        ..state
    });
    let app = router(Arc::clone(&state));

    let handle = tokio::spawn(async move {
        if let Err(e) = axum::serve(listener, app).await {
            log::error!("[mcp_server] serve stopped: {e}");
        }
    });

    Ok(RunningServer {
        port: bound,
        abort: handle.abort_handle(),
        state,
        generation: 0,
    })
}

/// 生产入口：带 AppHandle 启动（工具需要经状态桥读 WebView）。
pub async fn start(
    app: tauri::AppHandle,
    bridge: state_bridge::StateBridgeState,
    trusted_workspaces: Arc<trusted_workspaces::TrustedWorkspacesStore>,
    port: u16,
    tokens: auth::ProfileTokens,
    granted_scope: session::SessionScope,
) -> Result<RunningServer, String> {
    let sessions = Arc::new(session::SessionRegistry::new());
    let state = ServerState {
        tokens,
        port,
        registry: Arc::new(tools::build_registry()),
        ctx: Arc::new(ToolContext {
            app: Some(app),
            bridge,
            port,
            // 共享上下文的基线是「无调用方」= 最小权限 + WriterSub。每次请求由
            // `handle_tools_call` 用 `for_caller_with_request_context` 派生局部副本。
            caller_scope: session::SessionScope::Read,
            caller_profile: session::ToolProfile::WriterSub,
            session_id: None,
            sessions: Some(Arc::clone(&sessions)),
            trusted_workspaces: Some(Arc::clone(&trusted_workspaces)),
        }),
        sessions,
        trusted_workspaces,
        granted_scope,
        revoked: std::sync::atomic::AtomicBool::new(false),
        rate_limiter: RateLimiter::default_policy(),
    };
    serve(state, port).await
}

/// 仅供集成测试的无头回环启动入口（不暴露任何明文 token IPC）。
#[doc(hidden)]
pub async fn start_headless_for_test(
    tokens: auth::ProfileTokens,
    granted_scope: session::SessionScope,
) -> Result<RunningServer, String> {
    let sessions = Arc::new(session::SessionRegistry::new());
    let trusted_workspaces = Arc::new(trusted_workspaces::TrustedWorkspacesStore::in_memory());
    let state = ServerState {
        tokens,
        port: 0,
        registry: Arc::new(tools::build_registry()),
        ctx: Arc::new(ToolContext {
            app: None,
            bridge: state_bridge::StateBridgeState::new(),
            port: 0,
            caller_scope: session::SessionScope::Read,
            caller_profile: session::ToolProfile::WriterSub,
            session_id: None,
            sessions: Some(Arc::clone(&sessions)),
            trusted_workspaces: Some(Arc::clone(&trusted_workspaces)),
        }),
        sessions,
        trusted_workspaces,
        granted_scope,
        revoked: std::sync::atomic::AtomicBool::new(false),
        rate_limiter: RateLimiter::default_policy(),
    };
    serve(state, 0).await
}

/// 注册表里是否有**名字像写**的工具（安全断言用）。
///
/// 判据是**名字前缀/动词**，不是 schema 分析——故意做得保守：宁可误报也不要漏报。
/// P1 起 `settings.set` 是唯一允许的例外（它也确实需要 `Settings` scope，
/// 见 [`ToolRegistry::write_scope_tools`]）；两者要一起看：
/// * 名字像写但 `required_scope() == Read` → 危险（名字在撒谎，权限没拦住）
/// * 需要写 scope 但名字不像写 → 可疑（客户端难以从名字判断副作用）
pub fn contains_write_like_tool(registry: &ToolRegistry) -> Vec<&'static str> {
    const WRITE_HINTS: [&str; 12] = [
        "set", "write", "update", "delete", "remove", "create", "save", "accept", "patch",
        "record", "upsert", "commit",
    ];
    registry
        .names()
        .into_iter()
        .filter(|name| {
            let tail = name.rsplit('.').next().unwrap_or(name);
            WRITE_HINTS.iter().any(|h| tail.starts_with(h))
        })
        .collect()
}

/// 构造内部错误（供工具实现使用）。
pub fn internal_error(message: impl Into<String>) -> ToolError {
    ToolError {
        code: INTERNAL_ERROR,
        message: message.into(),
    }
}

// ── 生命周期托管与 Tauri 命令 ───────────────────────────────────────────────

/// 启动对外控制面。已在运行时幂等返回当前端口。
#[tauri::command]
pub async fn mcp_server_start(
    app: tauri::AppHandle,
    handle: tauri::State<'_, McpServerHandle>,
    bridge: tauri::State<'_, state_bridge::StateBridgeState>,
    trusted_workspaces: tauri::State<'_, Arc<trusted_workspaces::TrustedWorkspacesStore>>,
    scope: Option<String>,
) -> Result<u16, String> {
    crate::panic_guard::run_guarded_async("mcp_server_start", async move {
        crate::app_lock::require_unlocked_async().await?;
        // 缺省 = 只读：不传 scope 的老调用方（含测试）不会因为这次改动凭空拿到写权限。
        let granted = match scope.as_deref() {
            None => session::SessionScope::Read,
            Some(raw) => session::SessionScope::parse(raw)
                .ok_or_else(|| format!("未知 scope: {raw}（只接受 read / settings / project）"))?,
        };
        // `full` 与 `auto` 不能在启动时授予：客户端带着 token 重新 initialize 就能拿到，
        // 而用户根本不知道发过。它们只能逐会话授权（见 `mcp_session_grant_full` /
        // `mcp_session_grant_auto`）。
        if granted == session::SessionScope::Full {
            return Err(
                "full 不能在启动时授予。请先用 read / settings / project 启动，再到设置页「外部控制」里对具体会话点「授予完整写入」。".to_string(),
            );
        }
        if granted == session::SessionScope::Auto {
            return Err(
                "auto 不能在启动时授予。请先用 read / settings / project 启动，再到设置页「外部控制」里对具体会话点「授予自动编排」。".to_string(),
            );
        }

        let _lifecycle = handle.lifecycle.lock().await;
        if let Some(port) = handle.port() {
            // 已在运行：scope 未变则幂等返回；变了就按新 scope 重启。
            // 静默忽略 scope 变化会让界面上的开关看起来生效了、实际没生效。
            if handle.scope() == Some(granted) {
                return Ok(port);
            }
            handle.replace(None);
            log::info!("[mcp_server] scope changed to {granted:?}, restarting");
        }

        let (tokens, migrated_from_legacy) =
            tokio::task::spawn_blocking(auth::ensure_profile_tokens)
                .await
                .map_err(|e| format!("mcp_server_start ensure_profile_tokens task join error: {e}"))??;
        let tokens_for_sync = migrated_from_legacy.then(|| tokens.clone());
        // `StateBridgeState` 与 `TrustedWorkspacesStore` 均持共享引用，克隆即共享同一实例。
        let server = start(
            app,
            bridge.inner().clone(),
            trusted_workspaces.inner().clone(),
            DEFAULT_PORT,
            tokens,
            granted,
        )
        .await?;
        let port = server.port;
        handle.replace(Some(server));
        if let Some(sync_tokens) = tokens_for_sync {
            match antigravity_config::sync_default_antigravity_mcp_config_after_rotation(
                port,
                sync_tokens,
            )
            .await
            {
                Ok(true) => {
                    log::info!(
                        "[mcp_server] retired legacy bearer token and synced Antigravity mcp_config.json with per-profile tokens"
                    );
                }
                Ok(false) => {
                    log::info!(
                        "[mcp_server] retired legacy bearer token to per-profile tokens (no existing Antigravity mcp_config.json entries to sync)"
                    );
                }
                Err(err) => {
                    log::warn!(
                        "[mcp_server] retired legacy bearer token, but best-effort Antigravity mcp_config.json sync failed: {err}"
                    );
                }
            }
        }
        log::info!("[mcp_server] listening on 127.0.0.1:{port} (scope={granted:?})");
        Ok(port)
    })
    .await
}

/// 对**具体会话**授予完整写入（`full`）。
///
/// ## 为什么不给「整个服务端」开一个 full 档
///
/// 服务端级 full 等于「从现在起连上来的任何人都能直写正文」。用户点这一下时心里
/// 想的是「让屏幕上这个客户端能写」，不是「给未来所有客户端开门」。所以授权落在
/// 会话上：用户看到的是哪个会话，授权的就是哪个。
#[tauri::command]
pub async fn mcp_session_grant_full(
    handle: tauri::State<'_, McpServerHandle>,
    session_id: String,
) -> Result<(), String> {
    crate::panic_guard::run_guarded_async("mcp_session_grant_full", async move {
        crate::app_lock::require_unlocked_async().await?;
        let granted = handle
            .with_state(|state| {
                state.sessions.evict_expired();
                state.sessions.grant_full(&session_id)
            })
            .ok_or_else(|| "服务未运行，没有可授权的会话".to_string())?;
        if granted {
            log::info!("[mcp_server] full write granted to session {session_id}");
            Ok(())
        } else {
            Err(format!(
                "没有这个会话：{session_id}（可能已断开，请刷新会话列表）"
            ))
        }
    })
    .await
}

/// 吊销某会话的完整写入。不影响它原有的 scope。
#[tauri::command]
pub async fn mcp_session_revoke_full(
    handle: tauri::State<'_, McpServerHandle>,
    session_id: String,
) -> Result<(), String> {
    crate::panic_guard::run_guarded_async("mcp_session_revoke_full", async move {
        crate::app_lock::require_unlocked_async().await?;
        let revoked = handle
            .with_state(|state| state.sessions.revoke_full(&session_id))
            .ok_or_else(|| "服务未运行，没有可吊销的会话".to_string())?;
        if revoked {
            log::info!("[mcp_server] full write revoked for session {session_id}");
            Ok(())
        } else {
            Err(format!(
                "没有这个会话：{session_id}（可能已断开，请刷新会话列表）"
            ))
        }
    })
    .await
}

/// 对**具体会话**授予自动编排（`auto` = settings + project，不含直写正文）。
///
/// 与 `full` 同理落在会话上而不是服务端：「让屏幕上这个客户端能跑全流程」不等于
/// 「给未来所有客户端开门」。它与 `full` 分开的只是「能不能不经草稿改正文」。
#[tauri::command]
pub async fn mcp_session_grant_auto(
    handle: tauri::State<'_, McpServerHandle>,
    session_id: String,
) -> Result<(), String> {
    crate::panic_guard::run_guarded_async("mcp_session_grant_auto", async move {
        crate::app_lock::require_unlocked_async().await?;
        let granted = handle
            .with_state(|state| {
                state.sessions.evict_expired();
                state.sessions.grant_auto(&session_id)
            })
            .ok_or_else(|| "服务未运行，没有可授权的会话".to_string())?;
        if granted {
            log::info!("[mcp_server] auto orchestration granted to session {session_id}");
            Ok(())
        } else {
            Err(format!(
                "没有这个会话：{session_id}（可能已断开，请刷新会话列表）"
            ))
        }
    })
    .await
}

/// 吊销某会话的自动编排。不影响它原有的 scope 与 `full` 授权。
#[tauri::command]
pub async fn mcp_session_revoke_auto(
    handle: tauri::State<'_, McpServerHandle>,
    session_id: String,
) -> Result<(), String> {
    crate::panic_guard::run_guarded_async("mcp_session_revoke_auto", async move {
        crate::app_lock::require_unlocked_async().await?;
        let revoked = handle
            .with_state(|state| state.sessions.revoke_auto(&session_id))
            .ok_or_else(|| "服务未运行，没有可吊销的会话".to_string())?;
        if revoked {
            log::info!("[mcp_server] auto orchestration revoked for session {session_id}");
            Ok(())
        } else {
            Err(format!(
                "没有这个会话：{session_id}（可能已断开，请刷新会话列表）"
            ))
        }
    })
    .await
}

/// 停止对外控制面；端口真正释放。未运行时为空操作。
#[tauri::command]
pub async fn mcp_server_stop(handle: tauri::State<'_, McpServerHandle>) -> Result<(), String> {
    crate::panic_guard::run_guarded_async("mcp_server_stop", async move {
        crate::app_lock::require_unlocked_async().await?;
        let _lifecycle = handle.lifecycle.lock().await;
        handle.replace(None);
        Ok(())
    })
    .await
}

/// 查询服务端状态。
#[tauri::command]
pub async fn mcp_server_status(
    handle: tauri::State<'_, McpServerHandle>,
) -> Result<McpServerStatus, String> {
    crate::panic_guard::run_guarded_async("mcp_server_status", async move {
        crate::app_lock::require_unlocked_async().await?;
        let port = handle.port();
        let tool_names = tools::cached_tool_names();
        Ok(McpServerStatus {
            running: port.is_some(),
            port,
            tool_count: tool_names.len(),
            tools: tool_names.to_vec(),
            scope: handle.scope().unwrap_or(session::SessionScope::Read),
            sessions: handle.sessions(),
            endpoint: format!("http://127.0.0.1:{}/mcp", port.unwrap_or(DEFAULT_PORT)),
        })
    })
    .await
}

/// 查询当前 Bearer Token 脱敏状态（仅返回配置态、前缀/掩码与短指纹，绝不返回明文）。
#[tauri::command]
pub async fn mcp_server_token_status() -> Result<McpTokenStatus, String> {
    crate::panic_guard::run_guarded_async("mcp_server_token_status", async move {
        crate::app_lock::require_unlocked_async().await?;
        tauri::async_runtime::spawn_blocking(|| {
            crate::panic_guard::run_guarded("mcp_server_token_status", token_status_sync)
        })
        .await
        .map_err(|e| format!("mcp_server_token_status blocking task join error: {e}"))?
    })
    .await
}

/// 由后端从凭据库读取 Bearer Token 并直接写入 `~/.gemini/config/mcp_config.json`（不经 WebView）。
#[tauri::command]
pub async fn mcp_server_write_antigravity_config(
    handle: tauri::State<'_, McpServerHandle>,
    profile: Option<String>,
    dual_profile: Option<bool>,
) -> Result<AntigravityMcpConfigWriteResult, String> {
    let write_dual = dual_profile.unwrap_or(false);
    crate::panic_guard::run_guarded_async("mcp_server_write_antigravity_config", async move {
        crate::app_lock::require_unlocked_async().await?;
        write_antigravity_config_with_handle(&handle, profile, move |port, parsed_profile| {
            crate::panic_guard::run_guarded("mcp_server_write_antigravity_config", || {
                let home = crate::commands::local_cli_config::resolve_home_dir()
                    .ok_or_else(|| "Unable to resolve user home directory".to_string())?;
                let config_path = home.join(".gemini").join("config").join("mcp_config.json");
                let (tokens, _migrated) = auth::ensure_profile_tokens()?;
                if write_dual {
                    write_dual_profile_antigravity_mcp_config_to_path(
                        &home,
                        &config_path,
                        port,
                        &tokens,
                    )
                } else {
                    write_antigravity_mcp_config_to_path(
                        &home,
                        &config_path,
                        port,
                        parsed_profile,
                        &tokens,
                    )
                }
            })
        })
        .await
    })
    .await
}

/// Token 轮换结果：通过 `#[serde(flatten)]` 完整保留 `McpTokenStatus` 全部既有字段（向后兼容前端），
/// 并向上透传 Antigravity `mcp_config.json` 同步状态与告警，避免静默吞错（DEF-W2-076）。
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct McpTokenRotateResult {
    #[serde(flatten)]
    pub token_status: McpTokenStatus,
    pub ide_config_synced: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ide_sync_warning: Option<String>,
}

fn build_rotate_token_result(
    token_status: McpTokenStatus,
    sync_result: Result<bool, String>,
) -> McpTokenRotateResult {
    match sync_result {
        Ok(synced) => McpTokenRotateResult {
            token_status,
            ide_config_synced: synced,
            ide_sync_warning: None,
        },
        Err(err) => McpTokenRotateResult {
            token_status,
            ide_config_synced: false,
            ide_sync_warning: Some(format!(
                "Token rotated, but syncing Antigravity mcp_config.json failed (IDE may still hold the previous token; please re-write config manually): {err}"
            )),
        },
    }
}

/// 轮换 bearer token；若服务端在运行，则用新 token 重启，旧 token 立即失效（仅返回脱敏状态，不返回明文）。
#[tauri::command]
pub async fn mcp_server_rotate_token(
    app: tauri::AppHandle,
    handle: tauri::State<'_, McpServerHandle>,
    bridge: tauri::State<'_, state_bridge::StateBridgeState>,
    trusted_workspaces: tauri::State<'_, Arc<trusted_workspaces::TrustedWorkspacesStore>>,
) -> Result<McpTokenRotateResult, String> {
    crate::panic_guard::run_guarded_async("mcp_server_rotate_token", async move {
        crate::app_lock::require_unlocked_async().await?;
        let _lifecycle = handle.lifecycle.lock().await;
        let port = handle.port().unwrap_or(DEFAULT_PORT);
        let previous_scope = handle.scope();
        handle.replace(None);
        let tokens = tokio::task::spawn_blocking(auth::rotate_profile_tokens)
            .await
            .map_err(|e| format!("mcp_server_rotate_token task join error: {e}"))??;
        let status = build_profile_tokens_status(&tokens);
        let tokens_for_sync = tokens.clone();
        if let Some(granted) = previous_scope {
            let server = start(
                app,
                bridge.inner().clone(),
                trusted_workspaces.inner().clone(),
                DEFAULT_PORT,
                tokens,
                granted,
            )
            .await?;
            handle.replace(Some(server));
        }
        let sync_result = antigravity_config::sync_default_antigravity_mcp_config_after_rotation(
            port,
            tokens_for_sync,
        )
        .await;
        Ok(build_rotate_token_result(status, sync_result))
    })
    .await
}

/// 查询已注册的受信任工作区根目录列表（MCP `project.{create,open,switch}` 白名单）。
#[tauri::command]
pub async fn trusted_workspace_roots_get(
    store: tauri::State<'_, Arc<trusted_workspaces::TrustedWorkspacesStore>>,
) -> Result<Vec<String>, String> {
    crate::panic_guard::run_guarded_async("trusted_workspace_roots_get", async move {
        crate::app_lock::require_unlocked_async().await?;
        let store = Arc::clone(store.inner());
        tauri::async_runtime::spawn_blocking(move || {
            crate::panic_guard::run_guarded("trusted_workspace_roots_get", || Ok(store.get_roots()))
        })
        .await
        .map_err(|e| format!("trusted_workspace_roots_get blocking task join error: {e}"))?
    })
    .await
}

/// 校验、规范化并新增受信任工作区根目录（拒绝盘符根、相对路径、`..` 与符号链接/重解析点）。
#[tauri::command]
pub async fn trusted_workspace_roots_add(
    store: tauri::State<'_, Arc<trusted_workspaces::TrustedWorkspacesStore>>,
    path: String,
) -> Result<Vec<String>, String> {
    crate::panic_guard::run_guarded_async("trusted_workspace_roots_add", async move {
        crate::app_lock::require_unlocked_async().await?;
        let store = Arc::clone(store.inner());
        tauri::async_runtime::spawn_blocking(move || {
            crate::panic_guard::run_guarded("trusted_workspace_roots_add", || {
                // 故意跳过 fs_scope::assert_path（该命令在打开项目前注册新根）；
                // 改为校验排除系统目录、凭据目录、受保护应用目录与 `.git`。
                crate::fs_scope::assert_safe_workspace_root_candidate(std::path::Path::new(&path))?;
                store.add_root(&path)
            })
        })
        .await
        .map_err(|e| format!("trusted_workspace_roots_add blocking task join error: {e}"))?
    })
    .await
}

/// 按规范化路径移除受信任工作区根目录并持久化更新后的白名单（仅从 JSON 白名单删减记录，无任意文件读写）。
#[tauri::command]
pub async fn trusted_workspace_roots_remove(
    store: tauri::State<'_, Arc<trusted_workspaces::TrustedWorkspacesStore>>,
    path: String,
) -> Result<Vec<String>, String> {
    crate::panic_guard::run_guarded_async("trusted_workspace_roots_remove", async move {
        crate::app_lock::require_unlocked_async().await?;
        let store = Arc::clone(store.inner());
        tauri::async_runtime::spawn_blocking(move || {
            crate::panic_guard::run_guarded("trusted_workspace_roots_remove", || {
                store.remove_root(&path)
            })
        })
        .await
        .map_err(|e| format!("trusted_workspace_roots_remove blocking task join error: {e}"))?
    })
    .await
}

fn trusted_workspace_is_trusted_inner(
    store: &trusted_workspaces::TrustedWorkspacesStore,
    path: &str,
) -> Result<bool, String> {
    if path.trim().is_empty() {
        return Ok(false);
    }
    Ok(matches!(store.is_path_trusted_or_child(path), Ok(true)))
}

/// 校验目标路径是否位于受信任工作区根目录内或为其安全子目录（fail-closed：空路径或异常路径返回 `false`）。
#[tauri::command]
pub async fn trusted_workspace_is_trusted(
    store: tauri::State<'_, Arc<trusted_workspaces::TrustedWorkspacesStore>>,
    path: String,
) -> Result<bool, String> {
    crate::panic_guard::run_guarded_async("trusted_workspace_is_trusted", async move {
        crate::app_lock::require_unlocked_async().await?;
        let store = Arc::clone(store.inner());
        tauri::async_runtime::spawn_blocking(move || {
            crate::panic_guard::run_guarded("trusted_workspace_is_trusted", || {
                trusted_workspace_is_trusted_inner(&store, &path)
            })
        })
        .await
        .map_err(|e| format!("trusted_workspace_is_trusted blocking task join error: {e}"))?
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;

    fn test_tokens_with_writer(writer: &str) -> auth::ProfileTokens {
        auth::ProfileTokens {
            writer_sub: writer.to_string(),
            reviewer: format!("{writer}-reviewer"),
            architect: format!("{writer}-architect"),
            full_legacy: format!("{writer}-full-legacy"),
        }
    }

    fn test_tokens() -> auth::ProfileTokens {
        test_tokens_with_writer("secret-token")
    }

    fn state(token: &str) -> Arc<ServerState> {
        Arc::new(ServerState {
            tokens: test_tokens_with_writer(token),
            port: 0,
            registry: Arc::new(tools::build_registry()),
            ctx: Arc::new(ToolContext::for_test()),
            sessions: Arc::new(session::SessionRegistry::new()),
            trusted_workspaces: Arc::new(trusted_workspaces::TrustedWorkspacesStore::in_memory()),
            granted_scope: session::SessionScope::Read,
            revoked: std::sync::atomic::AtomicBool::new(false),
            rate_limiter: RateLimiter::default_policy(),
        })
    }

    fn req(method: &str, params: Option<Value>) -> JsonRpcRequest {
        JsonRpcRequest {
            jsonrpc: "2.0".into(),
            id: Some(json!(1)),
            method: method.into(),
            params,
        }
    }

    /// `tools/call` 返回的 content 文本里是紧凑单行 JSON（`serde_json::to_string`）的工具结果。
    fn tool_payload(out: &Value) -> Value {
        let text = out["result"]["content"][0]["text"]
            .as_str()
            .expect("tool result text");
        serde_json::from_str(text).expect("app.status payload 必须是 JSON")
    }

    #[tokio::test]
    async fn initialize_returns_server_info() {
        let out = dispatch(&state("t"), &req("initialize", None))
            .await
            .expect("has response");
        assert_eq!(out["result"]["serverInfo"]["name"], protocol::SERVER_NAME);
        assert!(out["result"]["capabilities"]["tools"].is_object());
    }

    #[tokio::test]
    async fn tools_list_contains_read_only_tools() {
        let out = dispatch(&state("t"), &req("tools/list", None))
            .await
            .expect("has response");
        let names: Vec<&str> = out["result"]["tools"]
            .as_array()
            .expect("array")
            .iter()
            .map(|t| t["name"].as_str().unwrap_or(""))
            .collect();
        assert!(names.contains(&"app.ping"));
        assert!(names.contains(&"chapter.read"));
        assert!(!names.contains(&"settings.get"));

        let legacy_out = dispatch_as_with_profile(
            &state("t"),
            &req("tools/list", None),
            session::SessionScope::Read,
            session::ToolProfile::FullLegacy,
        )
        .await
        .expect("has response");
        let legacy_names: Vec<&str> = legacy_out["result"]["tools"]
            .as_array()
            .expect("array")
            .iter()
            .map(|t| t["name"].as_str().unwrap_or(""))
            .collect();
        assert!(legacy_names.contains(&"settings.get"));
    }

    #[tokio::test]
    async fn tools_call_unknown_tool_is_jsonrpc_error() {
        let out = dispatch(
            &state("t"),
            &req(
                "tools/call",
                Some(json!({"name": "nope.nope", "arguments": {}})),
            ),
        )
        .await
        .expect("has response");
        assert_eq!(out["error"]["code"], METHOD_NOT_FOUND);
        assert!(out["result"].is_null());
    }

    #[tokio::test]
    async fn tools_call_ping_returns_content_block() {
        let out = dispatch(
            &state("t"),
            &req(
                "tools/call",
                Some(json!({"name": "app.ping", "arguments": {}})),
            ),
        )
        .await
        .expect("has response");
        assert_eq!(out["result"]["isError"], false);
        assert_eq!(out["result"]["content"][0]["type"], "text");
    }

    #[tokio::test]
    async fn tools_call_app_status_reports_read_only() {
        let out = dispatch(
            &state("t"),
            &req(
                "tools/call",
                Some(json!({"name": "app.status", "arguments": {}})),
            ),
        )
        .await
        .expect("has response");
        assert_eq!(out["result"]["isError"], false);
        let text = out["result"]["content"][0]["text"].as_str().expect("text");
        assert!(!text.contains('\n'), "compact JSON 必须是单行: {text}");
        let parsed: Value = serde_json::from_str(text).expect("valid JSON");
        assert_eq!(parsed["readOnly"], json!(true), "{text}");
        // 默认 dispatch 没有声明调用方 → 最小权限 + writer-sub profile。
        assert_eq!(parsed["scope"], json!("read"), "{text}");
        assert_eq!(parsed["profile"], json!("writer-sub"), "{text}");
    }

    /// 五档 scope 各自正确，且请求局部 scope 不污染共享上下文。
    #[tokio::test]
    async fn app_status_reports_the_request_local_caller_scope() {
        let state = state("t");
        let cases = [
            (session::SessionScope::Read, true, "read"),
            (session::SessionScope::Settings, false, "settings"),
            (session::SessionScope::Project, false, "project"),
            (session::SessionScope::Auto, false, "auto"),
            (session::SessionScope::Full, false, "full"),
        ];
        for (caller, read_only, scope) in cases {
            let out = dispatch_as(
                &state,
                &req(
                    "tools/call",
                    Some(json!({"name": "app.status", "arguments": {}})),
                ),
                caller,
            )
            .await
            .expect("has response");
            let payload = tool_payload(&out);
            assert_eq!(
                payload["readOnly"],
                json!(read_only),
                "{caller:?}: {payload}"
            );
            assert_eq!(payload["scope"], json!(scope), "{caller:?}: {payload}");
            // 共享 ctx 是全局资源：任何一次请求都不能把自己的 scope 写回去。
            assert_eq!(
                state.ctx.caller_scope,
                session::SessionScope::Read,
                "{caller:?} 的请求 scope 污染了共享上下文"
            );
        }
        // 紧接着的默认（Read）请求仍然只读。
        let out = dispatch(
            &state,
            &req(
                "tools/call",
                Some(json!({"name": "app.status", "arguments": {}})),
            ),
        )
        .await
        .expect("has response");
        assert_eq!(tool_payload(&out)["readOnly"], json!(true));
    }

    #[tokio::test]
    async fn tools_call_without_name_is_invalid_request() {
        let out = dispatch(&state("t"), &req("tools/call", Some(json!({}))))
            .await
            .expect("has response");
        assert_eq!(out["error"]["code"], INVALID_REQUEST);
    }

    #[tokio::test]
    async fn settings_get_without_key_is_invalid_params() {
        // 参数缺失属协议层错误 → JSON-RPC error（不是 200 + isError）。
        let out = dispatch_as_with_profile(
            &state("t"),
            &req(
                "tools/call",
                Some(json!({"name": "settings.get", "arguments": {}})),
            ),
            session::SessionScope::Read,
            session::ToolProfile::FullLegacy,
        )
        .await
        .expect("has response");
        assert_eq!(out["error"]["code"], protocol::INVALID_PARAMS);
    }

    #[tokio::test]
    async fn settings_list_without_app_is_business_error() {
        // 测试上下文无 AppHandle：工具应报内部错误并走 200 + isError，
        // 而不是 panic 或静默返回空值。
        let out = dispatch_as_with_profile(
            &state("t"),
            &req(
                "tools/call",
                Some(json!({"name": "settings.list", "arguments": {}})),
            ),
            session::SessionScope::Read,
            session::ToolProfile::FullLegacy,
        )
        .await
        .expect("has response");
        assert_eq!(out["result"]["isError"], true);
    }

    #[tokio::test]
    async fn unknown_method_is_method_not_found() {
        let out = dispatch(&state("t"), &req("nope/method", None))
            .await
            .expect("has response");
        assert_eq!(out["error"]["code"], METHOD_NOT_FOUND);
    }

    #[tokio::test]
    async fn notification_gets_no_response() {
        let n = JsonRpcRequest {
            jsonrpc: "2.0".into(),
            id: None,
            method: "notifications/initialized".into(),
            params: None,
        };
        assert!(dispatch(&state("t"), &n).await.is_none());
    }

    #[test]
    fn only_settings_set_carries_write_scope() {
        // P0 只读态由 scope 闸门保证，而不是靠"注册表里没有写工具"：
        // 唯一的写类工具必须声明 Settings scope，其余一律 Read。
        let reg = tools::build_registry();
        let write_like = contains_write_like_tool(&reg);
        assert!(write_like.contains(&"settings.set"), "实际: {write_like:?}");
        assert!(
            write_like.contains(&"chapter.write"),
            "实际: {write_like:?}"
        );
        assert!(
            write_like.contains(&"outline.write"),
            "实际: {write_like:?}"
        );
        assert!(write_like.contains(&"memory.write"), "实际: {write_like:?}");
        assert!(write_like.contains(&"draft.patch"), "实际: {write_like:?}");
        assert!(
            write_like.contains(&"draft.record_review"),
            "实际: {write_like:?}"
        );
        for new_write in [
            "character.upsert",
            "director.upsert_world",
            "director.commit_phase",
            "rules.upsert_book_rules",
            "compass.update",
            "foreshadowing.upsert",
            "subplot.upsert",
            "workflow.settle_arc",
        ] {
            assert!(
                write_like.contains(&new_write),
                "WRITE_HINTS 必须命中 {new_write}，实际: {write_like:?}"
            );
        }
        for new_read in [
            "skills.list",
            "skills.get",
            "canon.facts_known_by",
            "canon.episodes",
            "deduction.list",
            "deduction.read",
        ] {
            assert!(
                !write_like.contains(&new_read),
                "WRITE_HINTS 不得误报只读工具 {new_read}，实际: {write_like:?}"
            );
            assert_eq!(
                reg.required_scope(new_read),
                Some(session::SessionScope::Read),
                "{new_read} 必须严格声明 Read scope"
            );
        }
        assert!(
            write_like.contains(&"project.create"),
            "WRITE_HINTS 必须命中 project.create，实际: {write_like:?}"
        );
        for open_or_switch in ["project.open", "project.switch"] {
            assert!(
                !write_like.contains(&open_or_switch),
                "WRITE_HINTS 不得误把 {open_or_switch} 归为 write_like"
            );
        }
        let privileged = reg.privileged_tools();
        for name in &write_like {
            assert!(privileged.contains(name), "{name} 名字像写却没声明权限");
        }
        for project_lifecycle in ["project.create", "project.open", "project.switch"] {
            assert_eq!(
                reg.required_scope(project_lifecycle),
                Some(session::SessionScope::Project),
                "{project_lifecycle} 必须严格声明 Project scope"
            );
            assert!(
                privileged.contains(&project_lifecycle),
                "{project_lifecycle} 必须列入 privileged_tools"
            );
        }
    }

    #[tokio::test]
    async fn settings_set_is_rejected_for_read_scope_sessions() {
        // 最小权限：Read + FullLegacy 调写工具必须被拒，且错误要说清怎么开权限。
        let out = dispatch_as_with_profile(
            &state("t"),
            &req(
                "tools/call",
                Some(
                    json!({"name": "settings.set", "arguments": {"key": "theme", "value": "dark"}}),
                ),
            ),
            session::SessionScope::Read,
            session::ToolProfile::FullLegacy,
        )
        .await
        .expect("has response");
        let result = &out["result"];
        assert_eq!(result["isError"], json!(true));
        let text = result["content"][0]["text"].as_str().unwrap_or_default();
        assert!(text.contains("权限不足"), "实际: {text}");
        assert!(text.contains("settings"), "实际: {text}");
    }

    #[tokio::test]
    async fn settings_set_passes_the_gate_with_settings_scope() {
        // 有权限时不再被闸门拦，而是走到工具实现（此处无 AppHandle → 桥不可用）。
        let out = dispatch_as_with_profile(
            &state("t"),
            &req(
                "tools/call",
                Some(
                    json!({"name": "settings.set", "arguments": {"key": "theme", "value": "dark"}}),
                ),
            ),
            session::SessionScope::Settings,
            session::ToolProfile::FullLegacy,
        )
        .await
        .expect("has response");
        let text = out["result"]["content"][0]["text"]
            .as_str()
            .unwrap_or_default();
        assert!(!text.contains("权限不足"), "不应被权限闸门拦截: {text}");
        assert!(text.contains("状态桥"), "应因缺少 AppHandle 失败: {text}");
    }

    /// P2：五个项目动作工具在 Read / Settings 下必须全部被拒。
    #[tokio::test]
    async fn project_tools_are_rejected_below_project_scope() {
        let project_tools: [(&str, Value); 7] = [
            ("pipeline.run_chapter", json!({"userRequest": "写一章"})),
            ("pipeline.status", json!({"taskId": "ptask_x"})),
            ("gate.run", json!({"taskId": "ptask_x"})),
            (
                "chapter.write",
                json!({"chapterName": "第一章", "content": "正文"}),
            ),
            (
                "project.create",
                json!({"name": "book1", "parentDir": "C:/mock-ws"}),
            ),
            ("project.open", json!({"path": "C:/mock-ws/book1"})),
            ("project.switch", json!({"path": "C:/mock-ws/book2"})),
        ];
        for caller in [session::SessionScope::Read, session::SessionScope::Settings] {
            for (name, args) in project_tools.clone() {
                let out = dispatch_as_with_profile(
                    &state("t"),
                    &req("tools/call", Some(json!({"name": name, "arguments": args}))),
                    caller,
                    session::ToolProfile::FullLegacy,
                )
                .await
                .expect("has response");
                let text = out["result"]["content"][0]["text"]
                    .as_str()
                    .unwrap_or_default();
                assert!(
                    text.contains("权限不足"),
                    "{name} 在 {caller:?} 下应被拒，实际: {text}"
                );
                assert!(
                    text.contains("project"),
                    "{name} 的拒绝信息应点出需要的 scope，实际: {text}"
                );
            }
        }
    }

    /// 只读会话不得因为新增项目工具而顺带拿到设置写权限，反之亦然。
    #[tokio::test]
    async fn settings_set_still_works_under_settings_scope_with_project_tools_present() {
        let out = dispatch_as_with_profile(
            &state("t"),
            &req(
                "tools/call",
                Some(
                    json!({"name": "settings.set", "arguments": {"key": "theme", "value": "dark"}}),
                ),
            ),
            session::SessionScope::Settings,
            session::ToolProfile::FullLegacy,
        )
        .await
        .expect("has response");
        let text = out["result"]["content"][0]["text"]
            .as_str()
            .unwrap_or_default();
        assert!(
            !text.contains("权限不足"),
            "Settings 应能调 settings.set: {text}"
        );
        // 而 Project scope 不得顺带拿到设置写权限
        let out2 = dispatch_as_with_profile(
            &state("t"),
            &req(
                "tools/call",
                Some(
                    json!({"name": "settings.set", "arguments": {"key": "theme", "value": "dark"}}),
                ),
            ),
            session::SessionScope::Project,
            session::ToolProfile::FullLegacy,
        )
        .await
        .expect("has response");
        let text2 = out2["result"]["content"][0]["text"]
            .as_str()
            .unwrap_or_default();
        assert!(
            text2.contains("权限不足"),
            "Project 不应顺带写设置: {text2}"
        );
    }

    /// 非法参数必须在**起任务之前**被拒：留一个注定失败的任务会误导调用方。
    #[tokio::test]
    async fn pipeline_run_chapter_rejects_invalid_arguments_before_starting() {
        let cases = [
            (json!({}), "userRequest"),
            (json!({"userRequest": ""}), "userRequest"),
            (json!({"userRequest": "x", "chapterNumber": 0}), "正整数"),
            (json!({"userRequest": "x", "chapterNumber": -3}), "正整数"),
            (
                json!({"userRequest": "x", "workflowMode": "turbo"}),
                "fast / standard / strict",
            ),
        ];
        for (args, needle) in cases {
            let out = dispatch_as_with_profile(
                &state("t"),
                &req(
                    "tools/call",
                    Some(json!({"name": "pipeline.run_chapter", "arguments": args})),
                ),
                session::SessionScope::Project,
                session::ToolProfile::FullLegacy,
            )
            .await
            .expect("has response");
            // 参数缺失/非法是**协议层**错误：走 JSON-RPC error，不是 200+isError。
            let text = out["error"]["message"].as_str().unwrap_or_default();
            assert!(text.contains(needle), "期望错误含 {needle}，实际: {text}");
        }
    }

    #[tokio::test]
    async fn pipeline_status_and_gate_run_require_task_id() {
        for name in ["pipeline.status", "gate.run"] {
            let out = dispatch_as_with_profile(
                &state("t"),
                &req("tools/call", Some(json!({"name": name, "arguments": {}}))),
                session::SessionScope::Project,
                session::ToolProfile::FullLegacy,
            )
            .await
            .expect("has response");
            let text = out["error"]["message"].as_str().unwrap_or_default();
            assert!(
                text.contains("taskId"),
                "{name} 应要求 taskId，实际: {text}"
            );
        }
    }

    #[tokio::test]
    async fn draft_write_tools_require_both_fields() {
        let cases: [(&str, Value, session::SessionScope); 4] = [
            (
                "chapter.write",
                json!({"content": "正文"}),
                session::SessionScope::Project,
            ),
            (
                "chapter.write",
                json!({"chapterName": "第一章"}),
                session::SessionScope::Project,
            ),
            (
                "memory.write",
                json!({"name": "设定"}),
                session::SessionScope::Full,
            ),
            (
                "chapter.write_direct",
                json!({"chapterName": "第一章"}),
                session::SessionScope::Full,
            ),
        ];
        for (name, args, caller) in cases {
            let out = dispatch_as_with_profile(
                &state("t"),
                &req("tools/call", Some(json!({"name": name, "arguments": args}))),
                caller,
                session::ToolProfile::FullLegacy,
            )
            .await
            .expect("has response");
            let text = out["error"]["message"].as_str().unwrap_or_default();
            assert!(
                text.contains("缺少") || text.contains("不能为空"),
                "{name} 缺参数应报错，实际: {text}"
            );
        }
    }

    /// P3：直写与回滚工具在 full 以下必须全部被拒，且错误点出需要 full。
    #[tokio::test]
    async fn full_write_tools_are_rejected_below_full_scope() {
        let full_tools: [(&str, Value); 3] = [
            (
                "chapter.write_direct",
                json!({"chapterName": "第一章", "content": "正文"}),
            ),
            ("memory.write", json!({"name": "设定", "content": "内容"})),
            ("undo_last", json!({"n": 1})),
        ];
        for caller in [
            session::SessionScope::Read,
            session::SessionScope::Settings,
            session::SessionScope::Project,
        ] {
            for (name, args) in full_tools.clone() {
                let out = dispatch_as_with_profile(
                    &state("t"),
                    &req("tools/call", Some(json!({"name": name, "arguments": args}))),
                    caller,
                    session::ToolProfile::FullLegacy,
                )
                .await
                .expect("has response");
                let text = out["result"]["content"][0]["text"]
                    .as_str()
                    .unwrap_or_default();
                assert!(
                    text.contains("权限不足"),
                    "{name} 在 {caller:?} 下应被拒，实际: {text}"
                );
                assert!(
                    text.contains("full"),
                    "{name} 的拒绝信息应点出需要 full，实际: {text}"
                );
            }
        }
    }

    /// P3：full 会话不被闸门拦（会因缺少 AppHandle 在桥这一层失败，说明已过闸门）。
    #[tokio::test]
    async fn full_scope_passes_the_gate() {
        let out = dispatch_as_with_profile(
            &state("t"),
            &req(
                "tools/call",
                Some(json!({"name": "undo_last", "arguments": {"n": 1}})),
            ),
            session::SessionScope::Full,
            session::ToolProfile::FullLegacy,
        )
        .await
        .expect("has response");
        let text = out["result"]["content"][0]["text"]
            .as_str()
            .unwrap_or_default();
        assert!(!text.contains("权限不足"), "不应被权限闸门拦截: {text}");
        assert!(text.contains("状态桥"), "应因缺少 AppHandle 失败: {text}");
    }

    #[tokio::test]
    async fn read_tools_are_not_gated_by_scope() {
        // `tools/list` 按 (scope, profile) 过滤：
        // - Read + FullLegacy 包含 settings.get、排除 settings.set；
        // - Settings + FullLegacy 同时包含 settings.get 与 settings.set。
        let srv = state("t");
        let read_out = dispatch_as_with_profile(
            &srv,
            &req("tools/list", None),
            session::SessionScope::Read,
            session::ToolProfile::FullLegacy,
        )
        .await
        .expect("has response");
        let read_names: Vec<&str> = read_out["result"]["tools"]
            .as_array()
            .expect("array")
            .iter()
            .filter_map(|t| t["name"].as_str())
            .collect();
        assert!(read_names.contains(&"settings.get"));
        assert!(!read_names.contains(&"settings.set"));

        let settings_out = dispatch_as_with_profile(
            &srv,
            &req("tools/list", None),
            session::SessionScope::Settings,
            session::ToolProfile::FullLegacy,
        )
        .await
        .expect("has response");
        let settings_names: Vec<&str> = settings_out["result"]["tools"]
            .as_array()
            .expect("array")
            .iter()
            .filter_map(|t| t["name"].as_str())
            .collect();
        assert!(settings_names.contains(&"settings.get"));
        assert!(settings_names.contains(&"settings.set"));
    }

    // ── 端到端：真起监听、真发 HTTP ────────────────────────────────────────

    async fn start_test_server() -> RunningServer {
        let state = ServerState {
            tokens: test_tokens(),
            port: 0,
            registry: Arc::new(tools::build_registry()),
            ctx: Arc::new(ToolContext::for_test()),
            sessions: Arc::new(session::SessionRegistry::new()),
            trusted_workspaces: Arc::new(trusted_workspaces::TrustedWorkspacesStore::in_memory()),
            granted_scope: session::SessionScope::Read,
            revoked: std::sync::atomic::AtomicBool::new(false),
            rate_limiter: RateLimiter::default_policy(),
        };
        serve(state, 0).await.expect("start")
    }

    /// 经真实 HTTP 入口握一次手，拿到服务端下发的会话 id。
    async fn http_initialize(server: &RunningServer) -> String {
        let url = format!("http://127.0.0.1:{}/mcp", server.port);
        let resp = reqwest::Client::new()
            .post(&url)
            .bearer_auth("secret-token")
            .body(r#"{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}"#)
            .send()
            .await
            .expect("initialize");
        assert_eq!(resp.status(), 200);
        resp.headers()
            .get("mcp-session-id")
            .and_then(|v| v.to_str().ok())
            .expect("initialize 必须下发 Mcp-Session-Id")
            .to_string()
    }

    /// 经真实 HTTP 入口调 `app.status`（`sid` 即请求头 `Mcp-Session-Id`）。
    async fn http_app_status(server: &RunningServer, sid: Option<&str>) -> Value {
        let url = format!("http://127.0.0.1:{}/mcp", server.port);
        let mut request = reqwest::Client::new()
            .post(&url)
            .bearer_auth("secret-token")
            .body(
                json!({
                    "jsonrpc": "2.0",
                    "id": 2,
                    "method": "tools/call",
                    "params": { "name": "app.status", "arguments": {} }
                })
                .to_string(),
            );
        if let Some(sid) = sid {
            request = request.header("mcp-session-id", sid);
        }
        let resp = request.send().await.expect("tools/call");
        assert_eq!(resp.status(), 200);
        let body: Value = resp.json().await.expect("json");
        tool_payload(&body)
    }

    /// HTTP 入口读的是注册表里的**有效** scope：逐会话 grant / revoke 必须
    /// 真的让 `app.status` 变档，而另一个会话不得被连带升级。
    #[tokio::test]
    async fn http_app_status_tracks_per_session_grants() {
        let server = start_test_server().await;
        let sid_a = http_initialize(&server).await;
        let sid_b = http_initialize(&server).await;

        let payload = http_app_status(&server, Some(&sid_a)).await;
        assert_eq!(
            payload["readOnly"],
            json!(true),
            "新会话继承的仍是 Read: {payload}"
        );
        assert_eq!(payload["scope"], json!("read"), "{payload}");

        // 逐会话授予 auto：只有被授予的那个会话看到 readOnly=false。
        assert!(
            server.state.sessions.grant_auto(&sid_a),
            "会话表里应有刚握手的会话"
        );
        let payload = http_app_status(&server, Some(&sid_a)).await;
        assert_eq!(payload["readOnly"], json!(false), "{payload}");
        assert_eq!(payload["scope"], json!("auto"), "{payload}");

        let other = http_app_status(&server, Some(&sid_b)).await;
        assert_eq!(
            other["readOnly"],
            json!(true),
            "第二会话不得被连带升级: {other}"
        );
        assert_eq!(other["scope"], json!("read"), "{other}");

        // 叠加 full 以 full 为准；吊销 full 回落 auto；再吊销 auto 回只读。
        assert!(server.state.sessions.grant_full(&sid_a));
        let payload = http_app_status(&server, Some(&sid_a)).await;
        assert_eq!(payload["readOnly"], json!(false), "{payload}");
        assert_eq!(payload["scope"], json!("full"), "{payload}");

        assert!(server.state.sessions.revoke_full(&sid_a));
        let payload = http_app_status(&server, Some(&sid_a)).await;
        assert_eq!(
            payload["scope"],
            json!("auto"),
            "吊销 full 应回落 auto: {payload}"
        );

        assert!(server.state.sessions.revoke_auto(&sid_a));
        let payload = http_app_status(&server, Some(&sid_a)).await;
        assert_eq!(payload["readOnly"], json!(true), "{payload}");
        assert_eq!(payload["scope"], json!("read"), "{payload}");

        server.stop();
    }

    /// 缺失 / 空白 / 未知 / 已删除 session id 一律 fail-closed（401/404，不隐式创建、不降级放行）。
    #[tokio::test]
    async fn http_non_initialize_missing_or_unknown_session_fails_closed() {
        let server = start_test_server().await;
        let url = format!("http://127.0.0.1:{}/mcp", server.port);
        let client = reqwest::Client::new();

        let body = json!({
            "jsonrpc": "2.0",
            "id": 2,
            "method": "tools/call",
            "params": { "name": "app.status", "arguments": {} }
        })
        .to_string();

        let missing = client
            .post(&url)
            .bearer_auth("secret-token")
            .body(body.clone())
            .send()
            .await
            .expect("missing sid");
        assert_eq!(
            missing.status(),
            401,
            "missing Mcp-Session-Id must fail closed with 401"
        );

        let blank = client
            .post(&url)
            .bearer_auth("secret-token")
            .header("mcp-session-id", "   ")
            .body(body.clone())
            .send()
            .await
            .expect("blank sid");
        assert_eq!(
            blank.status(),
            401,
            "blank Mcp-Session-Id must fail closed with 401"
        );

        let unknown = client
            .post(&url)
            .bearer_auth("secret-token")
            .header("mcp-session-id", "no-such-session")
            .body(body)
            .send()
            .await
            .expect("unknown sid");
        assert_eq!(
            unknown.status(),
            404,
            "unknown Mcp-Session-Id must fail closed with 404"
        );
        assert_eq!(
            server.state.sessions.len(),
            0,
            "未知 session id 不得被隐式创建"
        );

        let sid = http_initialize(&server).await;
        let del = client
            .delete(&url)
            .bearer_auth("secret-token")
            .header("mcp-session-id", &sid)
            .send()
            .await
            .expect("delete sid");
        assert_eq!(del.status(), 204);

        let reused = client
            .post(&url)
            .bearer_auth("secret-token")
            .header("mcp-session-id", &sid)
            .body(r#"{"jsonrpc":"2.0","id":3,"method":"ping"}"#)
            .send()
            .await
            .expect("reused deleted sid");
        assert_eq!(
            reused.status(),
            404,
            "deleted Mcp-Session-Id must return 404"
        );
        assert_eq!(server.state.sessions.len(), 0);

        server.stop();
    }

    #[tokio::test]
    async fn server_rejects_missing_token() {
        let server = start_test_server().await;
        let url = format!("http://127.0.0.1:{}/mcp", server.port);
        let resp = reqwest::Client::new()
            .post(&url)
            .body(r#"{"jsonrpc":"2.0","id":1,"method":"ping"}"#)
            .send()
            .await
            .expect("request");
        assert_eq!(resp.status(), 401);
        server.stop();
    }

    #[tokio::test]
    async fn server_rejects_wrong_token() {
        let server = start_test_server().await;
        let url = format!("http://127.0.0.1:{}/mcp", server.port);
        let resp = reqwest::Client::new()
            .post(&url)
            .bearer_auth("wrong")
            .body(r#"{"jsonrpc":"2.0","id":1,"method":"ping"}"#)
            .send()
            .await
            .expect("request");
        assert_eq!(resp.status(), 401);
        server.stop();
    }

    #[tokio::test]
    async fn server_serves_tools_list_with_valid_token() {
        let server = start_test_server().await;
        let sid = http_initialize(&server).await;
        let url = format!("http://127.0.0.1:{}/mcp", server.port);
        let resp = reqwest::Client::new()
            .post(&url)
            .bearer_auth("secret-token")
            .header("mcp-session-id", &sid)
            .body(r#"{"jsonrpc":"2.0","id":1,"method":"tools/list"}"#)
            .send()
            .await
            .expect("request");
        assert_eq!(resp.status(), 200);
        let body: Value = resp.json().await.expect("json");
        assert_eq!(body["result"]["tools"][0]["name"], "app.ping");
        server.stop();
    }

    #[tokio::test]
    async fn server_returns_202_for_notification() {
        let server = start_test_server().await;
        let url = format!("http://127.0.0.1:{}/mcp", server.port);
        let client = reqwest::Client::new();

        let missing = client
            .post(&url)
            .bearer_auth("secret-token")
            .body(r#"{"jsonrpc":"2.0","method":"notifications/initialized"}"#)
            .send()
            .await
            .expect("notification without session");
        assert_eq!(missing.status(), 401);

        let sid = http_initialize(&server).await;
        let resp = client
            .post(&url)
            .bearer_auth("secret-token")
            .header("mcp-session-id", &sid)
            .body(r#"{"jsonrpc":"2.0","method":"notifications/initialized"}"#)
            .send()
            .await
            .expect("request");
        assert_eq!(resp.status(), 202);
        server.stop();
    }

    #[tokio::test]
    async fn initialize_issues_session_header_and_registers_session() {
        let server = start_test_server().await;
        let url = format!("http://127.0.0.1:{}/mcp", server.port);
        let resp = reqwest::Client::new()
            .post(&url)
            .bearer_auth("secret-token")
            .body(r#"{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}"#)
            .send()
            .await
            .expect("request");
        assert_eq!(resp.status(), 200);
        let sid = resp
            .headers()
            .get("mcp-session-id")
            .and_then(|v| v.to_str().ok())
            .expect("initialize 必须下发 Mcp-Session-Id")
            .to_string();
        let sessions = server.sessions();
        assert_eq!(sessions.len(), 1);
        assert_eq!(sessions[0].id, sid);
        assert_eq!(sessions[0].scope, session::SessionScope::Read);
        assert_eq!(sessions[0].profile, session::ToolProfile::WriterSub);
        server.stop();
    }

    #[tokio::test]
    async fn stop_clears_sessions() {
        let server = start_test_server().await;
        let url = format!("http://127.0.0.1:{}/mcp", server.port);
        reqwest::Client::new()
            .post(&url)
            .bearer_auth("secret-token")
            .body(r#"{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}"#)
            .send()
            .await
            .expect("request");
        assert_eq!(server.sessions().len(), 1);
        server.stop();
        // 监听一停，已握手会话就不该继续显示为「连着」。
        assert_eq!(server.sessions().len(), 0);
    }

    #[tokio::test]
    async fn stop_releases_the_port() {
        let server = start_test_server().await;
        let port = server.port;
        server.stop();
        tokio::time::sleep(std::time::Duration::from_millis(150)).await;
        let rebound = tokio::net::TcpListener::bind(("127.0.0.1", port)).await;
        assert!(rebound.is_ok(), "stop() 必须真正释放端口");
    }

    #[tokio::test]
    async fn server_rejects_disallowed_host_and_origin_before_auth_with_403() {
        let server = start_test_server().await;
        let url = format!("http://127.0.0.1:{}/mcp", server.port);
        let wrong_port = if server.port == u16::MAX {
            server.port - 1
        } else {
            server.port + 1
        };
        let client = reqwest::Client::new();

        // 非法 Host（即使不带 token，也必须在鉴权之前返回 403 而非 401）。
        for bad_host in [
            "evil.com".to_string(),
            format!("evil.com:{}", server.port),
            format!("127.0.0.1.evil.com:{}", server.port),
            format!("127.0.0.1:{wrong_port}"),
            format!("localhost:{wrong_port}"),
            format!("[::1]:{wrong_port}"),
            "127.0.0.1:99999".to_string(),
        ] {
            let resp = client
                .post(&url)
                .header(reqwest::header::HOST, &bad_host)
                .body(r#"{"jsonrpc":"2.0","id":1,"method":"ping"}"#)
                .send()
                .await
                .expect("request");
            assert_eq!(
                resp.status(),
                403,
                "非法 Host `{bad_host}` 必须在鉴权前返回 403"
            );
        }

        // 非法 Origin（即使不带 token，也必须在鉴权之前返回 403 而非 401）。
        for bad_origin in [
            "https://evil.com",
            "http://evil.com:45871",
            "http://localhost.evil.com",
            "http://127.0.0.1@evil.com",
            "http://tauri.localhost.evil.com",
            "null",
            "file:///tmp/index.html",
        ] {
            let resp = client
                .post(&url)
                .header(reqwest::header::ORIGIN, bad_origin)
                .body(r#"{"jsonrpc":"2.0","id":1,"method":"ping"}"#)
                .send()
                .await
                .expect("request");
            assert_eq!(
                resp.status(),
                403,
                "非法 Origin `{bad_origin}` 必须在鉴权前返回 403"
            );
        }

        // 合法 Host 变体（含无端口与匹配端口的回环地址）与已握手会话带合法 token 必须放行 200。
        let sid = http_initialize(&server).await;
        for ok_host in [
            format!("127.0.0.1:{}", server.port),
            format!("localhost:{}", server.port),
            format!("LOCALHOST:{}", server.port),
            format!("[::1]:{}", server.port),
            "127.0.0.1".to_string(),
            "localhost".to_string(),
            "[::1]".to_string(),
        ] {
            let resp = client
                .post(&url)
                .header(reqwest::header::HOST, &ok_host)
                .header("mcp-session-id", &sid)
                .bearer_auth("secret-token")
                .body(r#"{"jsonrpc":"2.0","id":1,"method":"ping"}"#)
                .send()
                .await
                .expect("request");
            assert_eq!(resp.status(), 200, "合法 Host `{ok_host}` 应放行");
        }

        // 合法 Origin（回环与 Tauri WebView 源）与已握手会话带合法 token 必须放行 200。
        for ok_origin in [
            "http://127.0.0.1:1420",
            "http://localhost:2420",
            "https://[::1]:8443",
            "tauri://localhost",
            "http://tauri.localhost",
            "https://tauri.localhost",
        ] {
            let resp = client
                .post(&url)
                .header(reqwest::header::ORIGIN, ok_origin)
                .header("mcp-session-id", &sid)
                .bearer_auth("secret-token")
                .body(r#"{"jsonrpc":"2.0","id":1,"method":"ping"}"#)
                .send()
                .await
                .expect("request");
            assert_eq!(resp.status(), 200, "合法 Origin `{ok_origin}` 应放行");
        }

        // state.port == 0 时允许任意合法 u16 端口，仍拒绝非回环与越界端口。
        let mut headers = HeaderMap::new();
        headers.insert(axum::http::header::HOST, "localhost:12345".parse().unwrap());
        assert!(is_allowed_host(&headers, 0));
        headers.insert(axum::http::header::HOST, "localhost:99999".parse().unwrap());
        assert!(!is_allowed_host(&headers, 0));
        headers.remove(axum::http::header::HOST);
        assert!(!is_allowed_host(&headers, 0));

        server.stop();
    }

    #[tokio::test]
    async fn handle_stop_stops_running_server() {
        let server = start_test_server().await;
        let port = server.port;
        let handle = McpServerHandle::default();
        handle.replace(Some(server));
        assert_eq!(handle.port(), Some(port));

        handle.stop();
        assert_eq!(handle.port(), None);
        tokio::time::sleep(std::time::Duration::from_millis(150)).await;
        let rebound = tokio::net::TcpListener::bind(("127.0.0.1", port)).await;
        assert!(rebound.is_ok(), "McpServerHandle::stop() 必须释放端口");
    }

    #[tokio::test]
    async fn server_rejects_body_exceeding_4_mib_with_413() {
        let server = start_test_server().await;
        let url = format!("http://127.0.0.1:{}/mcp", server.port);
        let oversized = vec![b'a'; MAX_BODY_BYTES + 128];
        let resp = reqwest::Client::new()
            .post(&url)
            .bearer_auth("secret-token")
            .body(oversized)
            .send()
            .await
            .expect("request");
        assert_eq!(resp.status(), 413, "超过 4 MiB 的请求体必须返回 413");
        server.stop();
    }

    #[tokio::test]
    async fn server_rate_limits_auth_failures_and_sliding_window_with_429() {
        // 1) 连续鉴权失败触发指数退避 429 + Retry-After
        let server = start_test_server().await;
        let url = format!("http://127.0.0.1:{}/mcp", server.port);
        let client = reqwest::Client::new();
        for i in 1..AUTH_FAIL_BACKOFF_THRESHOLD {
            let resp = client
                .post(&url)
                .bearer_auth("wrong-token")
                .body(r#"{"jsonrpc":"2.0","id":1,"method":"ping"}"#)
                .send()
                .await
                .expect("request");
            assert_eq!(resp.status(), 401, "第 {i} 次失败应返回 401");
        }
        let resp_backoff = client
            .post(&url)
            .bearer_auth("wrong-token")
            .body(r#"{"jsonrpc":"2.0","id":1,"method":"ping"}"#)
            .send()
            .await
            .expect("request");
        assert_eq!(resp_backoff.status(), 429, "达到阈值后必须返回 429");
        assert!(resp_backoff.headers().get("retry-after").is_some());

        // 冷却期内即使换回正确 token 也必须被 429 挡住。
        let resp_during_cooldown = client
            .post(&url)
            .bearer_auth("secret-token")
            .body(r#"{"jsonrpc":"2.0","id":1,"method":"ping"}"#)
            .send()
            .await
            .expect("request");
        assert_eq!(resp_during_cooldown.status(), 429);
        server.stop();

        // 2) 滑动窗口限流触发 429 + Retry-After
        let tight_state = ServerState {
            tokens: test_tokens(),
            port: 0,
            registry: Arc::new(tools::build_registry()),
            ctx: Arc::new(ToolContext::for_test()),
            sessions: Arc::new(session::SessionRegistry::new()),
            trusted_workspaces: Arc::new(trusted_workspaces::TrustedWorkspacesStore::in_memory()),
            granted_scope: session::SessionScope::Read,
            revoked: std::sync::atomic::AtomicBool::new(false),
            rate_limiter: RateLimiter::new(Duration::from_secs(60), 3),
        };
        let tight_server = serve(tight_state, 0).await.expect("start tight server");
        let tight_sid = tight_server
            .state
            .sessions
            .create(session::SessionScope::Read);
        let tight_url = format!("http://127.0.0.1:{}/mcp", tight_server.port);
        for _ in 0..3 {
            let resp = client
                .post(&tight_url)
                .bearer_auth("secret-token")
                .header("mcp-session-id", &tight_sid)
                .body(r#"{"jsonrpc":"2.0","id":1,"method":"ping"}"#)
                .send()
                .await
                .expect("request");
            assert_eq!(resp.status(), 200);
        }
        let limited = client
            .post(&tight_url)
            .bearer_auth("secret-token")
            .header("mcp-session-id", &tight_sid)
            .body(r#"{"jsonrpc":"2.0","id":1,"method":"ping"}"#)
            .send()
            .await
            .expect("request");
        assert_eq!(limited.status(), 429, "超过滑动窗口上限必须返回 429");
        assert!(limited.headers().get("retry-after").is_some());
        tight_server.stop();
    }

    #[tokio::test]
    async fn handle_port_and_scope_recover_from_poisoned_mutex() {
        let server = start_test_server().await;
        let expected_port = server.port;
        let expected_scope = server.state.granted_scope;
        let handle = Arc::new(McpServerHandle::default());
        handle.replace(Some(server));

        let poisoned = Arc::clone(&handle);
        let _ = std::thread::spawn(move || {
            let _guard = poisoned.inner.lock().unwrap();
            panic!("intentional poison for McpServerHandle::inner");
        })
        .join();

        assert!(handle.inner.is_poisoned());
        assert_eq!(handle.port(), Some(expected_port));
        assert_eq!(handle.scope(), Some(expected_scope));
        handle.stop();
    }

    #[tokio::test]
    async fn streamable_http_post_delete_and_get_405_for_antigravity_mcp() {
        let server = start_test_server().await;
        let url = format!("http://127.0.0.1:{}/mcp", server.port);
        let client = reqwest::Client::new();

        // 1) Antigravity Streamable HTTP 客户端握手（Accept 同时声明 json 与 event-stream）
        let init_resp = client
            .post(&url)
            .bearer_auth("secret-token")
            .header("accept", "application/json, text/event-stream")
            .header("content-type", "application/json")
            .body(r#"{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18"}}"#)
            .send()
            .await
            .expect("init post");
        assert_eq!(init_resp.status(), 200);
        let sid = init_resp
            .headers()
            .get("mcp-session-id")
            .and_then(|v| v.to_str().ok())
            .expect("mcp-session-id header")
            .to_string();
        assert_eq!(server.sessions().len(), 1);

        // 2) GET /mcp 无独立 SSE 流时返回标准 405 Method Not Allowed
        let get_resp = client
            .get(&url)
            .bearer_auth("secret-token")
            .header("accept", "text/event-stream")
            .send()
            .await
            .expect("get probe");
        assert_eq!(get_resp.status(), 405);

        // 3) DELETE /mcp 无鉴权必须被 401 拒绝且保留会话
        let unauth_del = client
            .delete(&url)
            .header("mcp-session-id", &sid)
            .send()
            .await
            .expect("unauth delete");
        assert_eq!(unauth_del.status(), 401);
        assert_eq!(server.sessions().len(), 1);

        // 4) DELETE /mcp 携带正确 Bearer + Mcp-Session-Id 返回 204 并清理会话
        let del_resp = client
            .delete(&url)
            .bearer_auth("secret-token")
            .header("mcp-session-id", &sid)
            .send()
            .await
            .expect("auth delete");
        assert_eq!(del_resp.status(), 204);
        assert!(server.sessions().is_empty());

        server.stop();
    }

    #[tokio::test]
    async fn initialize_captures_and_sanitizes_client_info() {
        let server = start_test_server().await;
        let url = format!("http://127.0.0.1:{}/mcp", server.port);
        let client = reqwest::Client::new();

        // 含控制字符、超长名字与超长版本（含多字节 UTF-8），必须安全剥离并截断至 128 / 64 字符。
        let long_name = format!("  \r\n\t{}\x00\x1f  ", "甲".repeat(140));
        let long_version = format!("\n\x07{}\r\n", "v".repeat(80));
        let body = json!({
            "jsonrpc": "2.0",
            "id": 1,
            "method": "initialize",
            "params": {
                "protocolVersion": "2025-06-18",
                "clientInfo": {
                    "name": long_name,
                    "version": long_version
                }
            }
        });
        let resp = client
            .post(&url)
            .bearer_auth("secret-token")
            .body(body.to_string())
            .send()
            .await
            .expect("init with clientInfo");
        assert_eq!(resp.status(), 200);
        let sid = resp
            .headers()
            .get("mcp-session-id")
            .and_then(|v| v.to_str().ok())
            .expect("mcp-session-id")
            .to_string();

        // 仅含控制字符与空白时应归一化为 None。
        let blank_body = json!({
            "jsonrpc": "2.0",
            "id": 2,
            "method": "initialize",
            "params": {
                "clientInfo": {
                    "name": "\x00\r\n   ",
                    "version": "\t\x1b"
                }
            }
        });
        let blank_resp = client
            .post(&url)
            .bearer_auth("secret-token")
            .body(blank_body.to_string())
            .send()
            .await
            .expect("init blank clientInfo");
        assert_eq!(blank_resp.status(), 200);
        let blank_sid = blank_resp
            .headers()
            .get("mcp-session-id")
            .and_then(|v| v.to_str().ok())
            .expect("blank mcp-session-id")
            .to_string();

        let sessions = server.sessions();
        let first = sessions
            .iter()
            .find(|s| s.id == sid)
            .expect("first session");
        assert_eq!(
            first.client_name.as_deref(),
            Some("甲".repeat(MAX_CLIENT_INFO_NAME_CHARS).as_str())
        );
        assert_eq!(
            first.client_version.as_deref(),
            Some("v".repeat(MAX_CLIENT_INFO_VERSION_CHARS).as_str())
        );
        assert!(first
            .client_name
            .as_deref()
            .unwrap()
            .chars()
            .all(|c| !c.is_control()));
        assert!(first
            .client_version
            .as_deref()
            .unwrap()
            .chars()
            .all(|c| !c.is_control()));

        let second = sessions
            .iter()
            .find(|s| s.id == blank_sid)
            .expect("second session");
        assert_eq!(second.client_name, None);
        assert_eq!(second.client_version, None);

        server.stop();
    }

    #[tokio::test]
    async fn running_connection_info_with_scope_delegates_and_recovers_from_poison() {
        let handle = Arc::new(McpServerHandle::default());
        assert_eq!(handle.running_connection_info_with_scope(), None);
        assert_eq!(handle.running_connection_info(), None);

        let project_state = ServerState {
            tokens: test_tokens_with_writer("scoped-secret"),
            port: 0,
            registry: Arc::new(tools::build_registry()),
            ctx: Arc::new(ToolContext::for_test()),
            sessions: Arc::new(session::SessionRegistry::new()),
            trusted_workspaces: Arc::new(trusted_workspaces::TrustedWorkspacesStore::in_memory()),
            granted_scope: session::SessionScope::Project,
            revoked: std::sync::atomic::AtomicBool::new(false),
            rate_limiter: RateLimiter::default_policy(),
        };
        let server = serve(project_state, 0).await.expect("start scoped server");
        let port = server.port;
        handle.replace(Some(server));

        assert_eq!(
            handle.running_connection_info_with_scope(),
            Some((
                port,
                "scoped-secret".to_string(),
                session::SessionScope::Project
            ))
        );
        assert_eq!(
            handle.running_connection_info(),
            Some((port, "scoped-secret".to_string()))
        );

        let poisoned = Arc::clone(&handle);
        let _ = std::thread::spawn(move || {
            let _guard = poisoned.inner.lock().unwrap();
            panic!("intentional poison for running_connection_info_with_scope");
        })
        .join();
        assert!(handle.inner.is_poisoned());
        assert_eq!(
            handle.running_connection_info_with_scope(),
            Some((
                port,
                "scoped-secret".to_string(),
                session::SessionScope::Project
            ))
        );
        assert_eq!(
            handle.running_connection_info(),
            Some((port, "scoped-secret".to_string()))
        );

        handle.stop();
        assert_eq!(handle.running_connection_info_with_scope(), None);
    }

    #[tokio::test]
    async fn local_mcp_binding_tracks_generation_redacts_debug_and_recovers_from_poison() {
        let handle = Arc::new(McpServerHandle::default());
        assert_eq!(handle.running_binding_fingerprint().await, None);
        assert_eq!(handle.running_connection_info_with_binding().await, None);

        let tokens_1 = test_tokens_with_writer("super-secret-bearer-token-v1");
        let state_1 = ServerState {
            tokens: tokens_1.clone(),
            port: 0,
            registry: Arc::new(tools::build_registry()),
            ctx: Arc::new(ToolContext::for_test()),
            sessions: Arc::new(session::SessionRegistry::new()),
            trusted_workspaces: Arc::new(trusted_workspaces::TrustedWorkspacesStore::in_memory()),
            granted_scope: session::SessionScope::Read,
            revoked: std::sync::atomic::AtomicBool::new(false),
            rate_limiter: RateLimiter::default_policy(),
        };
        let server_1 = serve(state_1, 0).await.expect("start server 1");
        let port_1 = server_1.port;
        handle.replace(Some(server_1));

        let binding_1 = handle
            .running_binding_fingerprint()
            .await
            .expect("binding 1");
        assert_eq!(binding_1.port, port_1);
        assert_eq!(binding_1.scope, session::SessionScope::Read);
        assert_eq!(binding_1.generation, 1);
        assert_eq!(
            binding_1.token_fingerprint,
            tokens_1.combined_fingerprint()
        );
        assert_eq!(binding_1.token_fingerprint.len(), 64);
        for (_, raw_tok) in tokens_1.entries() {
            assert_ne!(binding_1.token_fingerprint, raw_tok);
        }

        // Debug 输出必须脱敏：严禁泄露任何明文 token 或完整 SHA-256 指纹。
        let debug_str = format!("{binding_1:?}");
        assert!(debug_str.contains("<redacted>"), "{debug_str}");
        for (_, raw_tok) in tokens_1.entries() {
            assert!(!debug_str.contains(raw_tok), "{debug_str}");
        }
        assert!(
            !debug_str.contains(&binding_1.token_fingerprint),
            "{debug_str}"
        );

        let conn_1 = handle
            .running_connection_info_with_binding()
            .await
            .expect("conn info 1");
        assert_eq!(
            conn_1,
            (port_1, tokens_1.writer_sub.clone(), binding_1.clone())
        );
        for profile in ToolProfile::ALL {
            let scoped_conn = handle
                .running_connection_info_with_binding_for_profile(profile)
                .await
                .expect("scoped conn info");
            assert_eq!(
                scoped_conn,
                (
                    port_1,
                    tokens_1.token_for(profile).to_string(),
                    binding_1.clone()
                )
            );
        }

        // 重启（即使 token 与 scope 相同）必须单调递增 generation。
        let state_2 = ServerState {
            tokens: tokens_1.clone(),
            port: 0,
            registry: Arc::new(tools::build_registry()),
            ctx: Arc::new(ToolContext::for_test()),
            sessions: Arc::new(session::SessionRegistry::new()),
            trusted_workspaces: Arc::new(trusted_workspaces::TrustedWorkspacesStore::in_memory()),
            granted_scope: session::SessionScope::Read,
            revoked: std::sync::atomic::AtomicBool::new(false),
            rate_limiter: RateLimiter::default_policy(),
        };
        let server_2 = serve(state_2, 0).await.expect("start server 2");
        handle.replace(Some(server_2));
        let binding_2 = handle
            .running_binding_fingerprint()
            .await
            .expect("binding 2");
        assert_eq!(binding_2.generation, 2);
        assert_ne!(binding_1, binding_2);

        // 停服后返回 None；再次启动继续单调递增至 3，且仅变更单个 profile token 也会改变 combined token_fingerprint。
        handle.stop();
        assert_eq!(handle.running_binding_fingerprint().await, None);

        let mut tokens_3 = tokens_1.clone();
        tokens_3.reviewer = "rotated-reviewer-bearer-token-v3".to_string();
        let state_3 = ServerState {
            tokens: tokens_3,
            port: 0,
            registry: Arc::new(tools::build_registry()),
            ctx: Arc::new(ToolContext::for_test()),
            sessions: Arc::new(session::SessionRegistry::new()),
            trusted_workspaces: Arc::new(trusted_workspaces::TrustedWorkspacesStore::in_memory()),
            granted_scope: session::SessionScope::Project,
            revoked: std::sync::atomic::AtomicBool::new(false),
            rate_limiter: RateLimiter::default_policy(),
        };
        let server_3 = serve(state_3, 0).await.expect("start server 3");
        handle.replace(Some(server_3));
        let binding_3 = handle
            .running_binding_fingerprint()
            .await
            .expect("binding 3");
        assert_eq!(binding_3.generation, 3);
        assert_eq!(binding_3.scope, session::SessionScope::Project);
        assert_ne!(binding_3.token_fingerprint, binding_1.token_fingerprint);

        // Mutex 投毒后仍能安全恢复，不 panic。
        let poisoned = Arc::clone(&handle);
        let _ = std::thread::spawn(move || {
            let _guard = poisoned.inner.lock().unwrap();
            panic!("intentional poison for LocalMcpBinding");
        })
        .join();
        assert!(handle.inner.is_poisoned());
        assert_eq!(
            handle.running_binding_fingerprint().await,
            Some(binding_3.clone())
        );

        handle.stop();
    }

    /// 注册表驱动的 P2/P3 全量权限矩阵测试：
    /// - 遍历注册表中所有工具 × 全部 5 档 scope，验证拒绝边界与放行边界零漂移；
    /// - 显式验证 `Auto` 被所有 `Full` 专属工具拒绝；
    /// - 显式验证 `outline.write` 需 `Project` 且拒 `Read`/`Settings`；
    /// - 显式验证 `context.prepare_write` 与 `director.check` 在 `Read` 下过闸门；
    /// - 显式验证 `draft.accept` 永不注册。
    #[tokio::test]
    async fn registry_driven_scope_rejection_matrix_enforces_all_tiers_and_auto_isolation() {
        let srv_state = state("t");
        let reg = &srv_state.registry;
        let all_names = reg.names();
        assert!(!all_names.contains(&"draft.accept"));
        assert!(all_names.contains(&"context.prepare_write"));
        assert!(all_names.contains(&"director.check"));
        assert!(all_names.contains(&"outline.write"));

        let all_scopes = [
            session::SessionScope::Read,
            session::SessionScope::Settings,
            session::SessionScope::Project,
            session::SessionScope::Auto,
            session::SessionScope::Full,
        ];

        for name in &all_names {
            let required = reg.required_scope(name).expect("registered scope");
            for caller in all_scopes {
                let out = dispatch_as_with_profile(
                    &srv_state,
                    &req("tools/call", Some(json!({ "name": name, "arguments": {} }))),
                    caller,
                    session::ToolProfile::FullLegacy,
                )
                .await
                .expect("response");
                if !caller.satisfies(required) {
                    assert_eq!(
                        out["result"]["isError"],
                        json!(true),
                        "{name} (required={required:?}) 在 {caller:?} 下必须返回权限拒绝"
                    );
                    let text = out["result"]["content"][0]["text"]
                        .as_str()
                        .unwrap_or_default();
                    assert!(
                        text.contains("权限不足") && text.contains(required.as_str()),
                        "{name} 在 {caller:?} 下拒绝文案异常: {text}"
                    );
                } else if let Some(text) = out["result"]["content"][0]["text"].as_str() {
                    assert!(
                        !text.contains("权限不足"),
                        "{name} (required={required:?}) 在 {caller:?} 下不应被权限闸门拦截: {text}"
                    );
                }
            }
        }

        // 显式核对 Auto 被所有 Full 专属工具拒绝（即使携带合法参数）。
        let full_only_tools: Vec<&str> = all_names
            .iter()
            .copied()
            .filter(|n| reg.required_scope(n) == Some(session::SessionScope::Full))
            .collect();
        assert!(full_only_tools.contains(&"chapter.write_direct"));
        assert!(full_only_tools.contains(&"memory.write"));
        assert!(full_only_tools.contains(&"undo_last"));
        for full_tool in full_only_tools {
            let out = dispatch_as_with_profile(
                &srv_state,
                &req(
                    "tools/call",
                    Some(json!({ "name": full_tool, "arguments": {} })),
                ),
                session::SessionScope::Auto,
                session::ToolProfile::FullLegacy,
            )
            .await
            .expect("response");
            let text = out["result"]["content"][0]["text"]
                .as_str()
                .unwrap_or_default();
            assert!(
                text.contains("权限不足") && text.contains("full"),
                "Auto 绝不能调用 Full 工具 {full_tool}: {text}"
            );
        }

        // 显式核对 Round 2 三个新工具与 Phase 2 八个新工具的权限档位。
        assert_eq!(
            reg.required_scope("context.prepare_write"),
            Some(session::SessionScope::Read)
        );
        assert_eq!(
            reg.required_scope("director.check"),
            Some(session::SessionScope::Read)
        );
        assert_eq!(
            reg.required_scope("outline.write"),
            Some(session::SessionScope::Project)
        );
        for phase2_read in [
            "workflow.next",
            "foreshadowing.list",
            "character.read",
            "outline.read",
            "style.exemplars",
            "chapter.search",
            "draft.diff",
            "audit.longform_health",
        ] {
            assert!(all_names.contains(&phase2_read));
            assert_eq!(
                reg.required_scope(phase2_read),
                Some(session::SessionScope::Read),
                "{phase2_read} 必须为 Read scope"
            );
        }
        for phase2_project in [
            "draft.patch",
            "draft.record_review",
            "director.upsert_world",
            "director.commit_phase",
            "rules.upsert_book_rules",
            "compass.update",
            "foreshadowing.upsert",
            "subplot.upsert",
            "workflow.settle_arc",
        ] {
            assert!(all_names.contains(&phase2_project));
            assert_eq!(
                reg.required_scope(phase2_project),
                Some(session::SessionScope::Project),
                "{phase2_project} 必须为 Project scope"
            );
        }
    }

    async fn http_call_tool_with_token(
        client: &reqwest::Client,
        url: &str,
        token: &str,
        sid: &str,
        name: &str,
        arguments: Value,
    ) -> Value {
        let resp = client
            .post(url)
            .bearer_auth(token)
            .header("mcp-session-id", sid)
            .body(
                json!({
                    "jsonrpc": "2.0",
                    "id": 10,
                    "method": "tools/call",
                    "params": { "name": name, "arguments": arguments }
                })
                .to_string(),
            )
            .send()
            .await
            .expect("http tools/call");
        assert_eq!(resp.status(), 200);
        resp.json().await.expect("json response")
    }

    async fn http_call_tool(
        client: &reqwest::Client,
        url: &str,
        sid: &str,
        name: &str,
        arguments: Value,
    ) -> Value {
        http_call_tool_with_token(client, url, "secret-token", sid, name, arguments).await
    }

    /// 真实 HTTP `POST /mcp` 集成测试：覆盖全部 6 个零 LLM 只读工具与 `outline.write`
    /// （含权限闸门、路径穿越、Windows 保留设备名、非 `.md`、超大正文及 `director.check` 非空参数拒绝）。
    #[tokio::test]
    async fn http_post_mcp_covers_six_zero_llm_read_tools_and_outline_write() {
        let client = reqwest::Client::new();

        // 1) Read 会话：6 个零 LLM 只读工具均过鉴权+权限+校验到达桥层；`outline.write` 被权限闸门拦截。
        let read_server = start_test_server().await;
        let read_url = format!("http://127.0.0.1:{}/mcp", read_server.port);
        let read_sid = http_initialize(&read_server).await;

        let valid_six_read_calls: [(&str, Value); 6] = [
            ("draft.list", json!({})),
            ("draft.read", json!({ "draftId": "draft_01-ok" })),
            ("rules.get", json!({ "sections": ["antiAi", "bookRules"] })),
            (
                "gate.check_mechanical",
                json!({ "text": "这是一段用于机械门控检查的正文。" }),
            ),
            (
                "context.prepare_write",
                json!({ "targetChapter": 3, "includePlanningView": true }),
            ),
            ("director.check", json!({})),
        ];
        for (name, args) in valid_six_read_calls {
            let body = http_call_tool(&client, &read_url, &read_sid, name, args).await;
            assert!(
                body["error"].is_null(),
                "{name} 合法参数不应触发协议层 error: {body}"
            );
            assert_eq!(body["result"]["isError"], json!(true), "{name}: {body}");
            let text = body["result"]["content"][0]["text"]
                .as_str()
                .unwrap_or_default();
            assert!(!text.contains("权限不足"), "{name} 不应被权限拦截: {text}");
            assert!(
                text.contains("状态桥"),
                "{name} 应通过鉴权/权限/参数校验到达状态桥: {text}"
            );
        }

        // `director.check` 拒绝任何非空参数（协议层 INVALID_PARAMS）。
        let bad_dir = http_call_tool(
            &client,
            &read_url,
            &read_sid,
            "director.check",
            json!({ "unexpected": true }),
        )
        .await;
        assert_eq!(
            bad_dir["error"]["code"],
            json!(protocol::INVALID_PARAMS),
            "{bad_dir}"
        );

        // `context.prepare_write` 拒绝非法参数（协议层 INVALID_PARAMS）。
        let bad_prep = http_call_tool(
            &client,
            &read_url,
            &read_sid,
            "context.prepare_write",
            json!({ "targetChapter": 0 }),
        )
        .await;
        assert_eq!(
            bad_prep["error"]["code"],
            json!(protocol::INVALID_PARAMS),
            "{bad_prep}"
        );

        // Read 会话下调用 `outline.write` 必须被权限闸门拦截。
        let denied_outline = http_call_tool(
            &client,
            &read_url,
            &read_sid,
            "outline.write",
            json!({ "filename": "main.md", "content": "# 大纲" }),
        )
        .await;
        let denied_text = denied_outline["result"]["content"][0]["text"]
            .as_str()
            .unwrap_or_default();
        assert_eq!(denied_outline["result"]["isError"], json!(true));
        assert!(
            denied_text.contains("权限不足") && denied_text.contains("project"),
            "Read 调 outline.write 应被拒绝: {denied_text}"
        );
        read_server.stop();

        // 2) Project 会话：`outline.write` 在 HTTP 层严格拦截所有危险文件名/超大正文，合法入参到达状态桥。
        let project_state = ServerState {
            tokens: test_tokens(),
            port: 0,
            registry: Arc::new(tools::build_registry()),
            ctx: Arc::new(ToolContext::for_test()),
            sessions: Arc::new(session::SessionRegistry::new()),
            trusted_workspaces: Arc::new(trusted_workspaces::TrustedWorkspacesStore::in_memory()),
            granted_scope: session::SessionScope::Project,
            revoked: std::sync::atomic::AtomicBool::new(false),
            rate_limiter: RateLimiter::default_policy(),
        };
        let project_server = serve(project_state, 0).await.expect("start project server");
        let project_url = format!("http://127.0.0.1:{}/mcp", project_server.port);
        let project_sid = http_initialize(&project_server).await;

        let bad_outline_cases = [
            json!({ "filename": "../escape.md", "content": "# 穿越" }),
            json!({ "filename": "dir/sub.md", "content": "# 路径" }),
            json!({ "filename": r"dir\sub.md", "content": "# 反斜杠" }),
            json!({ "filename": "CON.md", "content": "# 保留名" }),
            json!({ "filename": "CON .md", "content": "# 保留名尾空格" }),
            json!({ "filename": "nul.md", "content": "# 保留名" }),
            json!({ "filename": "NUL .md", "content": "# 保留名尾空格" }),
            json!({ "filename": "COM1.md", "content": "# 保留名" }),
            json!({ "filename": "lpt9.md", "content": "# 保留名" }),
            json!({ "filename": "outline.txt", "content": "# 非 md" }),
            json!({ "filename": ".md", "content": "# 空主干" }),
            json!({ "filename": ".hidden.md", "content": "# 点开头隐藏文件" }),
            json!({ "filename": "bad:ads.md", "content": "# ADS" }),
            json!({ "filename": "ok.md", "content": "   " }),
            json!({ "filename": "ok.md", "content": "字".repeat(200_001) }),
        ];
        for bad_args in bad_outline_cases {
            let body = http_call_tool(
                &client,
                &project_url,
                &project_sid,
                "outline.write",
                bad_args.clone(),
            )
            .await;
            assert_eq!(
                body["error"]["code"],
                json!(protocol::INVALID_PARAMS),
                "outline.write 非法参数必须返回 INVALID_PARAMS: args={bad_args}, body={body}"
            );
        }

        let valid_outline = http_call_tool(
            &client,
            &project_url,
            &project_sid,
            "outline.write",
            json!({ "filename": "第一卷-总纲.md", "content": "# 第一卷\n大纲内容", "syncModel": true }),
        )
        .await;
        assert!(valid_outline["error"].is_null(), "{valid_outline}");
        let valid_text = valid_outline["result"]["content"][0]["text"]
            .as_str()
            .unwrap_or_default();
        assert!(!valid_text.contains("权限不足"), "{valid_text}");
        assert!(
            valid_text.contains("状态桥"),
            "合法 outline.write 应通过权限与校验到达桥层: {valid_text}"
        );

        project_server.stop();
    }

    #[test]
    fn resolve_requested_profile_fails_closed_on_invalid_duplicate_or_conflicting_inputs() {
        let empty_headers = HeaderMap::new();
        assert_eq!(resolve_requested_profile(None, &empty_headers), Ok(None));
        assert_eq!(
            resolve_requested_profile(Some(""), &empty_headers),
            Ok(None)
        );
        assert_eq!(
            resolve_requested_profile(Some("foo=bar"), &empty_headers),
            Ok(None)
        );
        assert_eq!(
            resolve_requested_profile(Some("profile=writer-sub"), &empty_headers),
            Ok(Some(ToolProfile::WriterSub))
        );
        assert_eq!(
            resolve_requested_profile(Some("foo=1&profile=reviewer&bar=2"), &empty_headers),
            Ok(Some(ToolProfile::Reviewer))
        );

        let mut hdr = HeaderMap::new();
        hdr.insert("x-niko-profile", HeaderValue::from_static("architect"));
        assert_eq!(
            resolve_requested_profile(None, &hdr),
            Ok(Some(ToolProfile::Architect))
        );
        assert_eq!(
            resolve_requested_profile(Some("profile=architect"), &hdr),
            Ok(Some(ToolProfile::Architect))
        );
        // 冲突（query vs header）必须拒绝。
        assert!(resolve_requested_profile(Some("profile=reviewer"), &hdr).is_err());

        // 空值、未知值、重复 query、重复 header 全部 fail-closed。
        for bad_q in [
            "profile",
            "profile=",
            "profile=unknown",
            "profile=WRITER-SUB",
            "profile=writer-sub&profile=writer-sub",
            "profile=writer-sub&profile=reviewer",
        ] {
            assert!(
                resolve_requested_profile(Some(bad_q), &empty_headers).is_err(),
                "bad query `{bad_q}` 必须报错"
            );
        }

        let mut dup_hdr = HeaderMap::new();
        dup_hdr.append("x-niko-profile", HeaderValue::from_static("writer-sub"));
        dup_hdr.append("x-niko-profile", HeaderValue::from_static("writer-sub"));
        assert!(resolve_requested_profile(None, &dup_hdr).is_err());

        let mut bad_hdr = HeaderMap::new();
        bad_hdr.insert("x-niko-profile", HeaderValue::from_static("invalid"));
        assert!(resolve_requested_profile(None, &bad_hdr).is_err());

        let mut empty_hdr = HeaderMap::new();
        empty_hdr.insert("x-niko-profile", HeaderValue::from_static(""));
        assert!(resolve_requested_profile(None, &empty_hdr).is_err());
    }

    #[tokio::test]
    async fn http_mcp_profile_freezing_filtering_guidance_and_anti_escalation() {
        let tokens = test_tokens();
        let project_state = ServerState {
            tokens: tokens.clone(),
            port: 0,
            registry: Arc::new(tools::build_registry()),
            ctx: Arc::new(ToolContext::for_test()),
            sessions: Arc::new(session::SessionRegistry::new()),
            trusted_workspaces: Arc::new(trusted_workspaces::TrustedWorkspacesStore::in_memory()),
            granted_scope: session::SessionScope::Project,
            revoked: std::sync::atomic::AtomicBool::new(false),
            rate_limiter: RateLimiter::default_policy(),
        };
        let server = serve(project_state, 0).await.expect("start project server");
        let base_url = format!("http://127.0.0.1:{}/mcp", server.port);
        let client = reqwest::Client::new();

        // 1) 非法/冲突/重复 profile 均返回 HTTP 400（鉴权之后）。
        for (suffix, header) in [
            ("?profile=bogus", None),
            ("?profile=", None),
            ("?profile", None),
            ("?profile=writer-sub&profile=writer-sub", None),
            ("", Some("unknown")),
            ("?profile=reviewer", Some("writer-sub")),
        ] {
            let mut req_builder = client
                .post(format!("{base_url}{suffix}"))
                .bearer_auth("secret-token")
                .body(r#"{"jsonrpc":"2.0","id":1,"method":"ping"}"#);
            if let Some(h) = header {
                req_builder = req_builder.header("X-Niko-Profile", h);
            }
            let resp = req_builder.send().await.expect("send bad profile");
            assert_eq!(
                resp.status(),
                400,
                "suffix={suffix:?} header={header:?} 必须返回 HTTP 400"
            );
        }

        // 2) 以 `?profile=writer-sub` + 匹配 `X-Niko-Profile: writer-sub` 握手并冻结。
        let init_resp = client
            .post(format!("{base_url}?profile=writer-sub"))
            .bearer_auth("secret-token")
            .header("X-Niko-Profile", "writer-sub")
            .body(r#"{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"clientInfo":{"name":"niko-buddy","version":"2.30.0"}}}"#)
            .send()
            .await
            .expect("init writer-sub");
        assert_eq!(init_resp.status(), 200);
        let sid = init_resp
            .headers()
            .get("mcp-session-id")
            .and_then(|v| v.to_str().ok())
            .expect("sid")
            .to_string();
        assert_eq!(
            server.state.sessions.profile_of(&sid),
            Some(ToolProfile::WriterSub)
        );

        // 3) 后续请求不带 profile 时沿用冻结的 `writer-sub`：`tools/list` 返回 41 工具（隐藏 `draft.record_review`）。
        let list_resp = client
            .post(&base_url)
            .bearer_auth("secret-token")
            .header("mcp-session-id", &sid)
            .body(r#"{"jsonrpc":"2.0","id":2,"method":"tools/list"}"#)
            .send()
            .await
            .expect("tools/list");
        assert_eq!(list_resp.status(), 200);
        let list_json: Value = list_resp.json().await.expect("json");
        let list_names: Vec<&str> = list_json["result"]["tools"]
            .as_array()
            .expect("tools")
            .iter()
            .filter_map(|t| t["name"].as_str())
            .collect();
        assert_eq!(list_names.len(), 41);
        assert!(list_names.contains(&"chapter.write"));
        assert!(list_names.contains(&"workflow.next"));
        assert!(list_names.contains(&"draft.patch"));
        assert!(!list_names.contains(&"draft.record_review"));
        assert!(list_names.contains(&"draft.diff"));
        assert!(list_names.contains(&"audit.longform_health"));
        assert!(list_names.contains(&"project.create"));
        assert!(list_names.contains(&"project.open"));
        assert!(list_names.contains(&"project.switch"));
        for new_read in [
            "skills.list",
            "skills.get",
            "canon.facts_known_by",
            "canon.episodes",
            "deduction.list",
            "deduction.read",
        ] {
            assert!(list_names.contains(&new_read));
        }
        for planning_tool in [
            "director.upsert_world",
            "director.commit_phase",
            "rules.upsert_book_rules",
            "compass.update",
            "foreshadowing.upsert",
            "subplot.upsert",
            "workflow.settle_arc",
        ] {
            assert!(list_names.contains(&planning_tool));
        }
        assert!(!list_names.contains(&"pipeline.run_chapter"));
        assert!(!list_names.contains(&"settings.get"));

        // `app.status` 回报冻结的 `profile: "writer-sub"`。
        let status_body = http_call_tool(&client, &base_url, &sid, "app.status", json!({})).await;
        let status_payload = tool_payload(&status_body);
        assert_eq!(status_payload["profile"], json!("writer-sub"));
        assert_eq!(status_payload["scope"], json!("project"));

        // 4) WriterSub Token 尝试带不同 profile 提权必须触发 D1 强隔离返回 HTTP 403 MCP_PROFILE_ESCALATION_FORBIDDEN，
        //    且不得刷新会话 calls 计数；FullLegacy Token 携带已冻结为 writer-sub 的会话尝试切换 profile 返回 HTTP 400。
        let calls_before_escalation = server
            .sessions()
            .into_iter()
            .find(|s| s.id == sid)
            .expect("active session")
            .calls;
        let escalate_q = client
            .post(format!("{base_url}?profile=full-legacy"))
            .bearer_auth(&tokens.writer_sub)
            .header("mcp-session-id", &sid)
            .body(r#"{"jsonrpc":"2.0","id":3,"method":"tools/list"}"#)
            .send()
            .await
            .expect("escalate query");
        assert_eq!(escalate_q.status(), 403);
        let escalate_q_body: Value = escalate_q.json().await.expect("403 json");
        assert_eq!(
            escalate_q_body["code"],
            json!("MCP_PROFILE_ESCALATION_FORBIDDEN")
        );

        let escalate_h = client
            .post(&base_url)
            .bearer_auth(&tokens.writer_sub)
            .header("mcp-session-id", &sid)
            .header("X-Niko-Profile", "architect")
            .body(r#"{"jsonrpc":"2.0","id":4,"method":"tools/list"}"#)
            .send()
            .await
            .expect("escalate header");
        assert_eq!(escalate_h.status(), 403);
        let escalate_h_body: Value = escalate_h.json().await.expect("403 json");
        assert_eq!(
            escalate_h_body["code"],
            json!("MCP_PROFILE_ESCALATION_FORBIDDEN")
        );

        let calls_after_escalation = server
            .sessions()
            .into_iter()
            .find(|s| s.id == sid)
            .expect("active session")
            .calls;
        assert_eq!(
            calls_after_escalation, calls_before_escalation,
            "被 403 拒绝的 profile 提权请求不得增加会话 calls 计数"
        );

        // FullLegacy Token 建一个冻结为 writer-sub 的会话，再尝试用同一 Token 切换为 full-legacy/architect -> HTTP 400（冻结不变量）。
        let legacy_w_init = client
            .post(format!("{base_url}?profile=writer-sub"))
            .bearer_auth(&tokens.full_legacy)
            .body(r#"{"jsonrpc":"2.0","id":40,"method":"initialize","params":{}}"#)
            .send()
            .await
            .expect("init legacy writer-sub");
        assert_eq!(legacy_w_init.status(), 200);
        let legacy_w_sid = legacy_w_init
            .headers()
            .get("mcp-session-id")
            .and_then(|v| v.to_str().ok())
            .expect("legacy writer sid")
            .to_string();
        let legacy_freeze_q = client
            .post(format!("{base_url}?profile=full-legacy"))
            .bearer_auth(&tokens.full_legacy)
            .header("mcp-session-id", &legacy_w_sid)
            .body(r#"{"jsonrpc":"2.0","id":41,"method":"tools/list"}"#)
            .send()
            .await
            .expect("legacy freeze query");
        assert_eq!(legacy_freeze_q.status(), 400);
        let legacy_freeze_h = client
            .post(&base_url)
            .bearer_auth(&tokens.full_legacy)
            .header("mcp-session-id", &legacy_w_sid)
            .header("X-Niko-Profile", "architect")
            .body(r#"{"jsonrpc":"2.0","id":42,"method":"tools/list"}"#)
            .send()
            .await
            .expect("legacy freeze header");
        assert_eq!(legacy_freeze_h.status(), 400);
        assert_eq!(
            server
                .sessions()
                .into_iter()
                .find(|s| s.id == legacy_w_sid)
                .expect("legacy writer session")
                .calls,
            0
        );

        // 带匹配的 profile 仍放行 200 并正常计数。
        let matching = client
            .post(format!("{base_url}?profile=writer-sub"))
            .bearer_auth("secret-token")
            .header("mcp-session-id", &sid)
            .header("X-Niko-Profile", "writer-sub")
            .body(r#"{"jsonrpc":"2.0","id":5,"method":"ping"}"#)
            .send()
            .await
            .expect("matching profile");
        assert_eq!(matching.status(), 200);
        let calls_after_matching = server
            .sessions()
            .into_iter()
            .find(|s| s.id == sid)
            .expect("active session")
            .calls;
        assert_eq!(calls_after_matching, calls_before_escalation + 1);

        // 5) 调用被 Profile 隐藏的工具返回 HTTP 200 + isError:true + 紧凑单行 TOOL_HIDDEN_BY_PROFILE JSON；
        //    调用未知工具仍返回 JSON-RPC -32601。
        let hidden = http_call_tool(
            &client,
            &base_url,
            &sid,
            "pipeline.run_chapter",
            json!({ "userRequest": "写一章" }),
        )
        .await;
        assert!(hidden["error"].is_null(), "{hidden}");
        assert_eq!(hidden["result"]["isError"], json!(true));
        let hidden_text = hidden["result"]["content"][0]["text"]
            .as_str()
            .expect("hidden text");
        assert!(
            !hidden_text.contains('\n'),
            "必须紧凑单行 JSON: {hidden_text}"
        );
        let hidden_json: Value = serde_json::from_str(hidden_text).expect("valid JSON");
        assert_eq!(hidden_json["code"], json!("TOOL_HIDDEN_BY_PROFILE"));
        assert_eq!(hidden_json["tool"], json!("pipeline.run_chapter"));
        assert_eq!(hidden_json["activeProfile"], json!("writer-sub"));
        assert_eq!(
            hidden_json["replacementTools"],
            json!([
                "context.prepare_write",
                "rules.get",
                "gate.check_mechanical",
                "chapter.write"
            ])
        );

        let writer_hidden_review =
            http_call_tool(&client, &base_url, &sid, "draft.record_review", json!({})).await;
        assert!(
            writer_hidden_review["error"].is_null(),
            "{writer_hidden_review}"
        );
        assert_eq!(writer_hidden_review["result"]["isError"], json!(true));
        let writer_hidden_review_json: Value = serde_json::from_str(
            writer_hidden_review["result"]["content"][0]["text"]
                .as_str()
                .expect("writer hidden review text"),
        )
        .expect("valid JSON");
        assert_eq!(
            writer_hidden_review_json["code"],
            json!("TOOL_HIDDEN_BY_PROFILE")
        );
        assert_eq!(
            writer_hidden_review_json["tool"],
            json!("draft.record_review")
        );
        assert_eq!(
            writer_hidden_review_json["activeProfile"],
            json!("writer-sub")
        );
        assert_eq!(
            writer_hidden_review_json["replacementTools"],
            json!(["gate.check_mechanical", "draft.read", "draft.list"])
        );
        for repl in writer_hidden_review_json["replacementTools"]
            .as_array()
            .expect("replacementTools array")
        {
            let name = repl.as_str().expect("replacement tool name");
            assert!(
                list_names.contains(&name),
                "writer-sub replacement tool `{name}` must remain visible in writer-sub"
            );
        }

        let unknown = http_call_tool(&client, &base_url, &sid, "nope.unknown", json!({})).await;
        assert_eq!(unknown["error"]["code"], json!(METHOD_NOT_FOUND));

        // 6) `reviewer` 会话在 Project 服务端下可见 28 个工具（27 只读 + draft.record_review），且调其余写工具报 TOOL_HIDDEN_BY_PROFILE。
        let rev_init = client
            .post(format!("{base_url}?profile=reviewer"))
            .bearer_auth(&tokens.reviewer)
            .body(r#"{"jsonrpc":"2.0","id":6,"method":"initialize","params":{}}"#)
            .send()
            .await
            .expect("init reviewer");
        assert_eq!(rev_init.status(), 200);
        let rev_sid = rev_init
            .headers()
            .get("mcp-session-id")
            .and_then(|v| v.to_str().ok())
            .expect("rev sid")
            .to_string();
        let rev_list: Value = client
            .post(&base_url)
            .bearer_auth(&tokens.reviewer)
            .header("mcp-session-id", &rev_sid)
            .body(r#"{"jsonrpc":"2.0","id":7,"method":"tools/list"}"#)
            .send()
            .await
            .expect("rev list")
            .json()
            .await
            .expect("json");
        let rev_names: Vec<&str> = rev_list["result"]["tools"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|t| t["name"].as_str())
            .collect();
        assert_eq!(rev_names.len(), 28);
        assert!(rev_names.contains(&"workflow.next"));
        assert!(rev_names.contains(&"style.exemplars"));
        assert!(rev_names.contains(&"draft.diff"));
        assert!(rev_names.contains(&"audit.longform_health"));
        for new_read in [
            "skills.list",
            "skills.get",
            "canon.facts_known_by",
            "canon.episodes",
            "deduction.list",
            "deduction.read",
        ] {
            assert!(rev_names.contains(&new_read));
        }
        assert!(!rev_names.contains(&"draft.patch"));
        assert!(rev_names.contains(&"draft.record_review"));

        for hidden_in_reviewer in [
            "chapter.write",
            "draft.patch",
            "director.upsert_world",
            "director.commit_phase",
            "rules.upsert_book_rules",
            "compass.update",
            "foreshadowing.upsert",
            "subplot.upsert",
            "workflow.settle_arc",
            "project.create",
            "project.open",
            "project.switch",
        ] {
            assert!(!rev_names.contains(&hidden_in_reviewer));
            let rev_hidden = http_call_tool_with_token(
                &client,
                &base_url,
                &tokens.reviewer,
                &rev_sid,
                hidden_in_reviewer,
                json!({}),
            )
            .await;
            let rev_hidden_json: Value = serde_json::from_str(
                rev_hidden["result"]["content"][0]["text"]
                    .as_str()
                    .expect("text"),
            )
            .expect("json");
            assert_eq!(rev_hidden_json["code"], json!("TOOL_HIDDEN_BY_PROFILE"));
            assert_eq!(rev_hidden_json["tool"], json!(hidden_in_reviewer));
            assert_eq!(rev_hidden_json["activeProfile"], json!("reviewer"));
        }

        // 7) `architect` 会话可见 34 个工具，放行 audit.longform_health、6 项新只读工具、workflow.settle_arc 与 3 项项目生命周期工具，隐藏 draft.patch / draft.record_review / style.exemplars / draft.diff。
        let arch_init = client
            .post(format!("{base_url}?profile=architect"))
            .bearer_auth(&tokens.architect)
            .body(r#"{"jsonrpc":"2.0","id":8,"method":"initialize","params":{}}"#)
            .send()
            .await
            .expect("init architect");
        assert_eq!(arch_init.status(), 200);
        let arch_sid = arch_init
            .headers()
            .get("mcp-session-id")
            .and_then(|v| v.to_str().ok())
            .expect("arch sid")
            .to_string();
        let arch_list: Value = client
            .post(&base_url)
            .bearer_auth(&tokens.architect)
            .header("mcp-session-id", &arch_sid)
            .body(r#"{"jsonrpc":"2.0","id":9,"method":"tools/list"}"#)
            .send()
            .await
            .expect("arch list")
            .json()
            .await
            .expect("json");
        let arch_names: Vec<&str> = arch_list["result"]["tools"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|t| t["name"].as_str())
            .collect();
        assert_eq!(arch_names.len(), 34);
        assert!(arch_names.contains(&"workflow.next"));
        assert!(arch_names.contains(&"outline.read"));
        assert!(arch_names.contains(&"character.read"));
        assert!(arch_names.contains(&"audit.longform_health"));
        assert!(arch_names.contains(&"project.create"));
        assert!(arch_names.contains(&"project.open"));
        assert!(arch_names.contains(&"project.switch"));
        for new_read in [
            "skills.list",
            "skills.get",
            "canon.facts_known_by",
            "canon.episodes",
            "deduction.list",
            "deduction.read",
        ] {
            assert!(arch_names.contains(&new_read));
        }
        for planning_tool in [
            "director.upsert_world",
            "director.commit_phase",
            "rules.upsert_book_rules",
            "compass.update",
            "foreshadowing.upsert",
            "subplot.upsert",
            "workflow.settle_arc",
        ] {
            assert!(arch_names.contains(&planning_tool));
        }
        assert!(!arch_names.contains(&"draft.patch"));
        assert!(!arch_names.contains(&"draft.record_review"));
        assert!(!arch_names.contains(&"style.exemplars"));
        assert!(!arch_names.contains(&"draft.diff"));

        for hidden_in_architect in [
            "draft.patch",
            "draft.record_review",
            "style.exemplars",
            "draft.diff",
        ] {
            let arch_hidden = http_call_tool_with_token(
                &client,
                &base_url,
                &tokens.architect,
                &arch_sid,
                hidden_in_architect,
                json!({}),
            )
            .await;
            let arch_hidden_json: Value = serde_json::from_str(
                arch_hidden["result"]["content"][0]["text"]
                    .as_str()
                    .expect("text"),
            )
            .expect("json");
            assert_eq!(arch_hidden_json["code"], json!("TOOL_HIDDEN_BY_PROFILE"));
            assert_eq!(arch_hidden_json["tool"], json!(hidden_in_architect));
            assert_eq!(arch_hidden_json["activeProfile"], json!("architect"));
            if hidden_in_architect == "draft.diff" {
                assert_eq!(
                    arch_hidden_json["replacementTools"],
                    json!([
                        "audit.longform_health",
                        "draft.list",
                        "chapter.read",
                        "context.prepare_write"
                    ])
                );
            }
        }

        // 8) 核对 Full scope 下：裸端点 initialize 默认收敛为 WriterSub (41 工具)，显式 ?profile=full-legacy 才返回全量 56 工具。
        let full_state = ServerState {
            tokens: tokens.clone(),
            port: 0,
            registry: Arc::new(tools::build_registry()),
            ctx: Arc::new(ToolContext::for_test()),
            sessions: Arc::new(session::SessionRegistry::new()),
            trusted_workspaces: Arc::new(trusted_workspaces::TrustedWorkspacesStore::in_memory()),
            granted_scope: session::SessionScope::Full,
            revoked: std::sync::atomic::AtomicBool::new(false),
            rate_limiter: RateLimiter::default_policy(),
        };
        let full_server = serve(full_state, 0).await.expect("start full server");
        let bare_full_url = format!("http://127.0.0.1:{}/mcp", full_server.port);
        let bare_sid = http_initialize(&full_server).await;
        assert_eq!(
            full_server.state.sessions.profile_of(&bare_sid),
            Some(ToolProfile::WriterSub)
        );
        let bare_list: Value = client
            .post(&bare_full_url)
            .bearer_auth(&tokens.writer_sub)
            .header("mcp-session-id", &bare_sid)
            .body(r#"{"jsonrpc":"2.0","id":10,"method":"tools/list"}"#)
            .send()
            .await
            .expect("bare list")
            .json()
            .await
            .expect("json");
        let bare_names: Vec<&str> = bare_list["result"]["tools"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|t| t["name"].as_str())
            .collect();
        assert_eq!(
            bare_names.len(),
            41,
            "bare initialize under Full scope must default to WriterSub (41 tools)"
        );
        assert!(!bare_names.contains(&"chapter.write_direct"));
        assert!(!bare_names.contains(&"settings.get"));
        let bare_status = tool_payload(
            &http_call_tool(&client, &bare_full_url, &bare_sid, "app.status", json!({})).await,
        );
        assert_eq!(bare_status["profile"], json!("writer-sub"));

        let full_url = format!(
            "http://127.0.0.1:{}/mcp?profile=full-legacy",
            full_server.port
        );
        let full_init = client
            .post(&full_url)
            .bearer_auth(&tokens.full_legacy)
            .body(r#"{"jsonrpc":"2.0","id":10,"method":"initialize","params":{}}"#)
            .send()
            .await
            .expect("init full");
        assert_eq!(full_init.status(), 200);
        let full_sid = full_init
            .headers()
            .get("mcp-session-id")
            .and_then(|v| v.to_str().ok())
            .expect("full sid")
            .to_string();
        assert_eq!(
            full_server.state.sessions.profile_of(&full_sid),
            Some(ToolProfile::FullLegacy)
        );
        let full_list: Value = client
            .post(&bare_full_url)
            .bearer_auth(&tokens.full_legacy)
            .header("mcp-session-id", &full_sid)
            .body(r#"{"jsonrpc":"2.0","id":11,"method":"tools/list"}"#)
            .send()
            .await
            .expect("full list")
            .json()
            .await
            .expect("json");
        let full_names: Vec<&str> = full_list["result"]["tools"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|t| t["name"].as_str())
            .collect();
        assert_eq!(full_names.len(), 56);
        assert!(full_names.contains(&"workflow.settle_arc"));
        assert!(full_names.contains(&"project.create"));
        assert!(full_names.contains(&"project.open"));
        assert!(full_names.contains(&"project.switch"));
        for new_read in [
            "skills.list",
            "skills.get",
            "canon.facts_known_by",
            "canon.episodes",
            "deduction.list",
            "deduction.read",
        ] {
            assert!(full_names.contains(&new_read));
        }

        // 验证 deduction.read 在 HTTP 路由下直接于协议层拦截 SEC-4 越狱，而合法 deduction.list 可进入桥接调用
        let bad_deduction_read = http_call_tool_with_token(
            &client,
            &base_url,
            &tokens.reviewer,
            &rev_sid,
            "deduction.read",
            json!({ "relativePath": "../secret.json" }),
        )
        .await;
        assert_eq!(
            bad_deduction_read["error"]["code"],
            json!(crate::mcp_server::protocol::INVALID_PARAMS)
        );
        let ok_deduction_list = http_call_tool_with_token(
            &client,
            &base_url,
            &tokens.reviewer,
            &rev_sid,
            "deduction.list",
            json!({ "category": "frameworks" }),
        )
        .await;
        assert_ne!(
            ok_deduction_list["error"]["code"],
            json!(crate::mcp_server::protocol::INVALID_PARAMS)
        );
        assert_ne!(
            ok_deduction_list["error"]["code"],
            json!(crate::mcp_server::protocol::METHOD_NOT_FOUND)
        );

        full_server.stop();

        server.stop();
    }

    /// Phase 2 端到端 HTTP `POST /mcp` 测试：覆盖 8 个新零 LLM 工具与 `context.prepare_write`
    /// 的 `prepareId` + `page`（含 Read vs Project 权限闸门、INVALID_PARAMS 拦截与桥层可达性）。
    #[tokio::test]
    async fn http_post_mcp_covers_phase2_eight_tools_and_prepare_id() {
        let client = reqwest::Client::new();
        let valid_sha = "a".repeat(64);

        // 1) Read 会话：6 个 Phase 2 只读工具 + prepareId/page 过闸到达状态桥；
        //    draft.patch 与 draft.record_review 在 Read 下被权限闸门拦截。
        let tokens = test_tokens();
        let read_server = start_test_server().await;
        let read_url = format!("http://127.0.0.1:{}/mcp", read_server.port);
        let read_init = client
            .post(format!("{read_url}?profile=full-legacy"))
            .bearer_auth(&tokens.full_legacy)
            .body(r#"{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}"#)
            .send()
            .await
            .expect("init read full-legacy");
        assert_eq!(read_init.status(), 200);
        let read_sid = read_init
            .headers()
            .get("mcp-session-id")
            .and_then(|v| v.to_str().ok())
            .expect("read sid")
            .to_string();

        let valid_read_calls: [(&str, Value); 7] = [
            (
                "context.prepare_write",
                json!({ "prepareId": "prep_01", "page": 2, "limit": 8000 }),
            ),
            ("workflow.next", json!({ "targetChapter": 5 })),
            (
                "foreshadowing.list",
                json!({ "status": "overdue", "includeDebt": true }),
            ),
            (
                "character.read",
                json!({ "name": "林清", "includeState": true }),
            ),
            ("outline.read", json!({ "chapterNumber": 5, "window": 2 })),
            (
                "style.exemplars",
                json!({ "markTypes": ["style", "voice"], "topK": 5 }),
            ),
            (
                "chapter.search",
                json!({ "query": "黑铁剑", "scope": "chapters", "chapterStart": 1, "chapterEnd": 10 }),
            ),
        ];
        for (name, args) in valid_read_calls {
            let body = http_call_tool_with_token(
                &client,
                &read_url,
                &tokens.full_legacy,
                &read_sid,
                name,
                args,
            )
            .await;
            assert!(
                body["error"].is_null(),
                "{name} 合法参数不应触发协议层 error: {body}"
            );
            assert_eq!(body["result"]["isError"], json!(true), "{name}: {body}");
            let text = body["result"]["content"][0]["text"]
                .as_str()
                .unwrap_or_default();
            assert!(!text.contains("权限不足"), "{name} 不应被权限拦截: {text}");
            assert!(
                text.contains("状态桥"),
                "{name} 应通过鉴权/权限/校验到达状态桥: {text}"
            );
        }

        // Read 工具的非法参数在桥前返回协议层 INVALID_PARAMS。
        for (name, bad_args) in [
            ("context.prepare_write", json!({ "offset": 0, "page": 1 })),
            (
                "outline.read",
                json!({ "filename": "main.md", "volume": 1 }),
            ),
            (
                "chapter.search",
                json!({ "query": "剑", "chapterStart": 8, "chapterEnd": 3 }),
            ),
            ("foreshadowing.list", json!({ "status": "invalid_status" })),
        ] {
            let body = http_call_tool_with_token(
                &client,
                &read_url,
                &tokens.full_legacy,
                &read_sid,
                name,
                bad_args,
            )
            .await;
            assert_eq!(
                body["error"]["code"],
                json!(protocol::INVALID_PARAMS),
                "{name} 非法参数必须返回 INVALID_PARAMS: {body}"
            );
        }

        // Read 会话下调用 draft.patch / draft.record_review 必须被权限闸门拦截。
        for (name, args) in [
            (
                "draft.patch",
                json!({
                    "draftId": "d1",
                    "expectedSha256": valid_sha,
                    "edits": [{ "find": "a", "replace": "b" }]
                }),
            ),
            (
                "draft.record_review",
                json!({
                    "draftId": "d1",
                    "expectedSha256": valid_sha,
                    "gates": { "consistency": "pass", "anti_ai": "pass" }
                }),
            ),
        ] {
            let denied = http_call_tool_with_token(
                &client,
                &read_url,
                &tokens.full_legacy,
                &read_sid,
                name,
                args,
            )
            .await;
            assert_eq!(denied["result"]["isError"], json!(true));
            let text = denied["result"]["content"][0]["text"]
                .as_str()
                .unwrap_or_default();
            assert!(
                text.contains("权限不足") && text.contains("project"),
                "Read 调 {name} 必须被拒绝: {text}"
            );
        }
        read_server.stop();

        // 2) Project 会话：draft.patch 与 draft.record_review 非法参数报 INVALID_PARAMS，合法入参到达状态桥。
        let project_state = ServerState {
            tokens: tokens.clone(),
            port: 0,
            registry: Arc::new(tools::build_registry()),
            ctx: Arc::new(ToolContext::for_test()),
            sessions: Arc::new(session::SessionRegistry::new()),
            trusted_workspaces: Arc::new(trusted_workspaces::TrustedWorkspacesStore::in_memory()),
            granted_scope: session::SessionScope::Project,
            revoked: std::sync::atomic::AtomicBool::new(false),
            rate_limiter: RateLimiter::default_policy(),
        };
        let project_server = serve(project_state, 0).await.expect("start project server");
        let project_url = format!("http://127.0.0.1:{}/mcp", project_server.port);
        let project_init = client
            .post(format!("{project_url}?profile=full-legacy"))
            .bearer_auth(&tokens.full_legacy)
            .body(r#"{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}"#)
            .send()
            .await
            .expect("init project full-legacy");
        assert_eq!(project_init.status(), 200);
        let project_sid = project_init
            .headers()
            .get("mcp-session-id")
            .and_then(|v| v.to_str().ok())
            .expect("project sid")
            .to_string();

        for (name, bad_args) in [
            (
                "draft.patch",
                json!({
                    "draftId": "d1",
                    "expectedSha256": "not-a-sha",
                    "edits": [{ "find": "a", "replace": "b" }]
                }),
            ),
            (
                "draft.patch",
                json!({
                    "draftId": "d1",
                    "expectedSha256": valid_sha,
                    "edits": [{ "find": "a", "replace": "b", "startLine": 1 }]
                }),
            ),
            (
                "draft.record_review",
                json!({
                    "draftId": "d1",
                    "expectedSha256": valid_sha,
                    "gates": { "consistency": "warning", "anti_ai": "pass" }
                }),
            ),
        ] {
            let body = http_call_tool_with_token(
                &client,
                &project_url,
                &tokens.full_legacy,
                &project_sid,
                name,
                bad_args,
            )
            .await;
            assert_eq!(
                body["error"]["code"],
                json!(protocol::INVALID_PARAMS),
                "{name} 非法参数必须返回 INVALID_PARAMS: {body}"
            );
        }

        for (name, valid_args) in [
            (
                "draft.patch",
                json!({
                    "draftId": "d1",
                    "expectedSha256": valid_sha,
                    "edits": [{ "startLine": 1, "endLine": 2, "replacement": "修订段落" }],
                    "note": "修复 P0 连续性"
                }),
            ),
            (
                "draft.record_review",
                json!({
                    "draftId": "d1",
                    "expectedSha256": valid_sha,
                    "gates": { "consistency": "pass", "anti_ai": "pass", "quality": "pass" },
                    "overallScore": 9.1,
                    "reviewerRole": "canon-auditor"
                }),
            ),
        ] {
            let body = http_call_tool_with_token(
                &client,
                &project_url,
                &tokens.full_legacy,
                &project_sid,
                name,
                valid_args,
            )
            .await;
            assert!(
                body["error"].is_null(),
                "{name} 合法参数不应报协议错误: {body}"
            );
            let text = body["result"]["content"][0]["text"]
                .as_str()
                .unwrap_or_default();
            assert!(!text.contains("权限不足"), "{name} 不应被权限拦截: {text}");
            assert!(
                text.contains("状态桥"),
                "{name} 合法入参应到达状态桥: {text}"
            );
        }

        project_server.stop();
    }

    /// Phase 3 端到端 HTTP `POST /mcp` 测试：覆盖 `draft.diff` 与 `audit.longform_health`
    /// （合法参数直达状态桥、非法参数协议层 `INVALID_PARAMS`、以及 `architect` 放行 `audit.longform_health` 且隐藏 `draft.diff`）。
    #[tokio::test]
    async fn http_post_mcp_covers_phase3_draft_diff_and_audit_longform_health() {
        let client = reqwest::Client::new();
        let read_server = start_test_server().await;
        let read_url = format!("http://127.0.0.1:{}/mcp", read_server.port);
        let read_sid = http_initialize(&read_server).await;

        // 1) Read 会话下合法调用全部到达状态桥。
        for (name, args) in [
            (
                "draft.diff",
                json!({ "baseDraftId": "draft_a", "targetDraftId": "draft_b", "contextLines": 2 }),
            ),
            (
                "draft.diff",
                json!({ "draftId": "draft_a", "chapterNumber": 4, "maxHunks": 20, "maxChars": 8000 }),
            ),
            ("audit.longform_health", json!({})),
            (
                "audit.longform_health",
                json!({
                    "currentChapter": 25,
                    "chapterStart": 1,
                    "chapterEnd": 25,
                    "sections": ["foreshadowing", "chaseDebt", "emotion", "drafts", "canonRisk"],
                    "topK": 10,
                    "includeDetails": true,
                    "emotionBreakerThreshold": -0.6
                }),
            ),
        ] {
            let body = http_call_tool(&client, &read_url, &read_sid, name, args).await;
            assert!(
                body["error"].is_null(),
                "{name} 合法参数不应触发协议层 error: {body}"
            );
            assert_eq!(body["result"]["isError"], json!(true), "{name}: {body}");
            let text = body["result"]["content"][0]["text"]
                .as_str()
                .unwrap_or_default();
            assert!(!text.contains("权限不足"), "{name} 不应被权限拦截: {text}");
            assert!(
                text.contains("状态桥"),
                "{name} 合法入参应到达状态桥: {text}"
            );
        }

        // 2) 非法参数在桥前被拒绝为协议层 INVALID_PARAMS。
        for (name, bad_args) in [
            ("draft.diff", json!({})),
            (
                "draft.diff",
                json!({ "baseDraftId": "d1", "targetDraftId": "d2", "draftId": "d3" }),
            ),
            (
                "draft.diff",
                json!({ "draftId": "d1", "compareToFormal": false }),
            ),
            (
                "audit.longform_health",
                json!({ "volume": 1, "chapterStart": 1 }),
            ),
            (
                "audit.longform_health",
                json!({ "chapterStart": 10, "chapterEnd": 5 }),
            ),
            ("audit.longform_health", json!({ "sections": [] })),
            (
                "audit.longform_health",
                json!({ "emotionBreakerThreshold": 0.5 }),
            ),
        ] {
            let body = http_call_tool(&client, &read_url, &read_sid, name, bad_args).await;
            assert_eq!(
                body["error"]["code"],
                json!(protocol::INVALID_PARAMS),
                "{name} 非法参数必须返回 INVALID_PARAMS: {body}"
            );
        }

        // 3) `architect` Profile 会话：放行 `audit.longform_health` 至状态桥，隐藏 `draft.diff` 并返回 Architect 允许的替代工具。
        let tokens = test_tokens();
        let arch_init = client
            .post(format!("{read_url}?profile=architect"))
            .bearer_auth(&tokens.architect)
            .body(r#"{"jsonrpc":"2.0","id":101,"method":"initialize","params":{}}"#)
            .send()
            .await
            .expect("init architect");
        assert_eq!(arch_init.status(), 200);
        let arch_sid = arch_init
            .headers()
            .get("mcp-session-id")
            .and_then(|v| v.to_str().ok())
            .expect("arch sid")
            .to_string();

        let arch_health = http_call_tool_with_token(
            &client,
            &read_url,
            &tokens.architect,
            &arch_sid,
            "audit.longform_health",
            json!({ "volume": 1, "sections": ["foreshadowing", "canonRisk"] }),
        )
        .await;
        assert!(arch_health["error"].is_null(), "{arch_health}");
        let arch_health_text = arch_health["result"]["content"][0]["text"]
            .as_str()
            .unwrap_or_default();
        assert!(
            arch_health_text.contains("状态桥"),
            "architect 调用 audit.longform_health 应放行至状态桥: {arch_health_text}"
        );

        let arch_diff = http_call_tool_with_token(
            &client,
            &read_url,
            &tokens.architect,
            &arch_sid,
            "draft.diff",
            json!({ "draftId": "d1" }),
        )
        .await;
        assert!(arch_diff["error"].is_null(), "{arch_diff}");
        assert_eq!(arch_diff["result"]["isError"], json!(true));
        let arch_diff_json: Value = serde_json::from_str(
            arch_diff["result"]["content"][0]["text"]
                .as_str()
                .expect("hidden text"),
        )
        .expect("hidden json");
        assert_eq!(arch_diff_json["code"], json!("TOOL_HIDDEN_BY_PROFILE"));
        assert_eq!(arch_diff_json["tool"], json!("draft.diff"));
        assert_eq!(arch_diff_json["activeProfile"], json!("architect"));
        assert_eq!(
            arch_diff_json["replacementTools"],
            json!([
                "audit.longform_health",
                "draft.list",
                "chapter.read",
                "context.prepare_write"
            ])
        );

        read_server.stop();
    }

    #[test]
    fn token_status_and_antigravity_config_writer_never_expose_plaintext() {
        let absent = build_token_status(None);
        assert!(!absent.configured);
        assert_eq!(absent.length, 0);
        assert_eq!(absent.masked_preview, "");

        let short = build_token_status(Some("abc123"));
        assert!(short.configured);
        assert_eq!(short.prefix, "");
        assert_eq!(short.masked_preview, "••••••••");
        assert_eq!(short.length, 6);

        let tokens = auth::ProfileTokens {
            writer_sub: "9f8e7d6c5b4a32109f8e7d6c5b4a32109f8e7d6c5b4a32109f8e7d6c5b4a3210".into(),
            reviewer: "1a2b3c4d5e6f70811a2b3c4d5e6f70811a2b3c4d5e6f70811a2b3c4d5e6f7081".into(),
            architect: "2b3c4d5e6f7081922b3c4d5e6f7081922b3c4d5e6f7081922b3c4d5e6f708192".into(),
            full_legacy: "3c4d5e6f708192a33c4d5e6f708192a33c4d5e6f708192a33c4d5e6f708192a3".into(),
        };
        let status = build_profile_tokens_status(&tokens);
        assert!(status.configured);
        assert_eq!(status.prefix, "9f8e");
        assert_eq!(status.masked_preview, "9f8e••••••••");
        assert_eq!(status.fingerprint.len(), 8);
        assert_eq!(status.length, 64);
        let profiles_map = status.profiles.as_ref().expect("profiles map");
        assert_eq!(profiles_map.len(), 4);
        for profile in ToolProfile::ALL {
            let entry = profiles_map
                .get(profile.as_str())
                .expect("profile status entry");
            assert!(entry.configured);
            assert!(entry.profiles.is_none());
            assert_eq!(entry.length, 64);
        }
        let status_json = serde_json::to_string(&status).unwrap();
        for (_, tok) in tokens.entries() {
            assert!(!status_json.contains(tok));
        }

        let temp_home = std::env::temp_dir().join(format!(
            "nb-mcp-agy-cfg-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(&temp_home).unwrap();
        let cfg_path = temp_home
            .join(".gemini")
            .join("config")
            .join("mcp_config.json");
        std::fs::create_dir_all(cfg_path.parent().unwrap()).unwrap();
        std::fs::write(
            &cfg_path,
            r#"{"theme":"dark","mcpServers":{"other":{"command":"npx"}}}"#,
        )
        .unwrap();

        let written = write_antigravity_mcp_config_to_path(
            &temp_home,
            &cfg_path,
            45871,
            session::ToolProfile::WriterSub,
            &tokens,
        )
        .expect("write config");
        assert_eq!(written.server_name, "niko-buddy");
        assert_eq!(
            written.endpoint,
            "http://127.0.0.1:45871/mcp?profile=writer-sub"
        );
        assert_eq!(written.profile, "writer-sub");
        let written_json = serde_json::to_string(&written).unwrap();
        for (_, tok) in tokens.entries() {
            assert!(!written_json.contains(tok));
        }

        let disk_json: Value =
            serde_json::from_str(&std::fs::read_to_string(&cfg_path).unwrap()).unwrap();
        assert_eq!(disk_json["theme"], "dark");
        assert_eq!(disk_json["mcpServers"]["other"]["command"], "npx");
        assert_eq!(
            disk_json["mcpServers"]["niko-buddy"]["headers"]["Authorization"],
            format!("Bearer {}", tokens.writer_sub)
        );

        let legacy_written = write_antigravity_mcp_config_to_path(
            &temp_home,
            &cfg_path,
            45871,
            session::ToolProfile::FullLegacy,
            &tokens,
        )
        .expect("write full-legacy config");
        assert_eq!(
            legacy_written.endpoint,
            "http://127.0.0.1:45871/mcp?profile=full-legacy"
        );
        assert_eq!(legacy_written.profile, "full-legacy");
        let legacy_disk_json: Value =
            serde_json::from_str(&std::fs::read_to_string(&cfg_path).unwrap()).unwrap();
        assert_eq!(
            legacy_disk_json["mcpServers"]["niko-buddy"]["serverUrl"],
            "http://127.0.0.1:45871/mcp?profile=full-legacy"
        );
        assert_eq!(
            legacy_disk_json["mcpServers"]["niko-buddy"]["headers"]["Authorization"],
            format!("Bearer {}", tokens.full_legacy)
        );

        let _ = std::fs::remove_dir_all(&temp_home);
    }

    #[tokio::test]
    async fn lifecycle_mutex_serializes_config_writer_with_token_rotation() {
        let handle = Arc::new(McpServerHandle::default());
        let events = Arc::new(std::sync::Mutex::new(Vec::<&'static str>::new()));
        let entered = Arc::new(tokio::sync::Notify::new());
        let release = Arc::new(std::sync::Condvar::new());
        let gate_state = Arc::new(std::sync::Mutex::new(false));
        let temp_home = std::env::temp_dir().join(format!(
            "nb-mcp-agy-lock-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(temp_home.join(".gemini").join("config")).unwrap();

        let h1 = Arc::clone(&handle);
        let e1 = Arc::clone(&events);
        let entered_w = Arc::clone(&entered);
        let release_w = Arc::clone(&release);
        let gate_w = Arc::clone(&gate_state);
        let home_w = temp_home.clone();
        let writer = tokio::spawn(async move {
            write_antigravity_config_with_handle(&h1, None, move |port, profile| {
                e1.lock().unwrap().push("writer-start");
                entered_w.notify_one();
                let mut ready = gate_w.lock().unwrap();
                while !*ready {
                    ready = release_w.wait(ready).unwrap();
                }
                let cfg = home_w
                    .join(".gemini")
                    .join("config")
                    .join("mcp_config.json");
                let lock_tokens = auth::ProfileTokens {
                    writer_sub:
                        "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef".into(),
                    reviewer:
                        "1123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef".into(),
                    architect:
                        "2123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef".into(),
                    full_legacy:
                        "3123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef".into(),
                };
                let res = write_antigravity_mcp_config_to_path(
                    &home_w,
                    &cfg,
                    port,
                    profile,
                    &lock_tokens,
                );
                e1.lock().unwrap().push("writer-end");
                res
            })
            .await
            .expect("config write succeeds")
        });

        entered.notified().await;

        let h2 = Arc::clone(&handle);
        let e2 = Arc::clone(&events);
        let rotator_entered = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let rot_flag = Arc::clone(&rotator_entered);
        let rotator = tokio::spawn(async move {
            let _guard = h2.lifecycle.lock().await;
            rot_flag.store(true, std::sync::atomic::Ordering::SeqCst);
            e2.lock().unwrap().push("rotator-start");
            e2.lock().unwrap().push("rotator-end");
        });

        tokio::task::yield_now().await;
        assert!(
            !rotator_entered.load(std::sync::atomic::Ordering::SeqCst),
            "rotator must remain blocked while config writer holds handle.lifecycle"
        );

        {
            let mut ready = gate_state.lock().unwrap();
            *ready = true;
            release.notify_one();
        }

        let (writer_res, rot_res) = tokio::join!(writer, rotator);
        rot_res.unwrap();
        assert_eq!(writer_res.unwrap().profile, "writer-sub");
        let recorded = events.lock().unwrap().clone();
        assert_eq!(
            recorded,
            vec!["writer-start", "writer-end", "rotator-start", "rotator-end"],
            "handle.lifecycle must strictly serialize config writes and rotation"
        );
        let _ = std::fs::remove_dir_all(&temp_home);
    }

    struct SessionContextProbeTool;

    impl registry::McpTool for SessionContextProbeTool {
        fn name(&self) -> &'static str {
            "app.status"
        }

        fn description(&self) -> &'static str {
            "Probe request-local ToolContext fields and Arc identity"
        }

        fn input_schema(&self) -> Value {
            json!({ "type": "object", "properties": {}, "additionalProperties": false })
        }

        fn call<'a>(
            &'a self,
            ctx: &'a ToolContext,
            _args: &'a Value,
        ) -> tools::ToolFuture<'a, Result<Value, ToolError>> {
            Box::pin(async move {
                let sid = ctx.session_id.clone();
                let binding = sid.as_deref().and_then(|id| {
                    ctx.sessions
                        .as_ref()
                        .and_then(|reg| reg.project_binding_of(id))
                });
                let roots = ctx
                    .trusted_workspaces
                    .as_ref()
                    .map(|store| store.get_roots())
                    .unwrap_or_default();
                Ok(json!({
                    "session_id": sid,
                    "has_sessions": ctx.sessions.is_some(),
                    "has_trusted_workspaces": ctx.trusted_workspaces.is_some(),
                    "trusted_roots": roots,
                    "bound_project_path": binding.as_ref().and_then(|(p, _)| p.clone()),
                    "project_generation": binding.map(|(_, g)| g).unwrap_or(0),
                }))
            })
        }
    }

    #[tokio::test]
    async fn handle_mcp_threads_session_id_registry_and_trusted_workspaces_per_session() {
        let temp_root =
            std::env::temp_dir().join(format!("qmai_mcp_session_probe_{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&temp_root).expect("create temp workspace");

        let trusted = Arc::new(trusted_workspaces::TrustedWorkspacesStore::in_memory());
        let expected_roots = trusted
            .add_root(&temp_root.to_string_lossy())
            .expect("register temp workspace");

        let mut probe_registry = ToolRegistry::new();
        probe_registry.register(Arc::new(SessionContextProbeTool));
        let sessions = Arc::new(session::SessionRegistry::new());
        let state = ServerState {
            tokens: test_tokens(),
            port: 0,
            registry: Arc::new(probe_registry),
            ctx: Arc::new(ToolContext::for_test()),
            sessions: Arc::clone(&sessions),
            trusted_workspaces: Arc::clone(&trusted),
            granted_scope: session::SessionScope::Read,
            revoked: std::sync::atomic::AtomicBool::new(false),
            rate_limiter: RateLimiter::default_policy(),
        };

        // 验证 `dispatch_as_with_session` 也直接共享 ServerState 的 Arc 句柄。
        let sessions_arc_matches = Arc::ptr_eq(
            state
                .ctx
                .for_caller_with_request_context(
                    session::SessionScope::Read,
                    session::ToolProfile::FullLegacy,
                    Some("probe-sid".into()),
                    Some(Arc::clone(&state.sessions)),
                    Some(Arc::clone(&state.trusted_workspaces)),
                )
                .sessions
                .as_ref()
                .expect("sessions arc"),
            &sessions,
        );
        assert!(sessions_arc_matches);

        let server = serve(state, 0).await.expect("start probe server");
        let url = format!("http://127.0.0.1:{}/mcp", server.port);
        let client = reqwest::Client::new();

        let sid1 = http_initialize(&server).await;
        let sid2 = http_initialize(&server).await;
        assert_ne!(sid1, sid2);

        // 只绑定会话 1，确认会话 2 保持独立未绑定状态。
        let gen1 = sessions
            .bind_project(&sid1, expected_roots[0].clone())
            .expect("bind session 1");
        assert_eq!(gen1, 1);

        let call_probe = |sid: &str| {
            let client = &client;
            let url = &url;
            let sid = sid.to_string();
            async move {
                let resp = client
                    .post(url)
                    .bearer_auth("secret-token")
                    .header("mcp-session-id", &sid)
                    .json(&json!({
                        "jsonrpc": "2.0",
                        "id": 10,
                        "method": "tools/call",
                        "params": { "name": "app.status", "arguments": {} }
                    }))
                    .send()
                    .await
                    .expect("tools/call");
                assert_eq!(resp.status(), 200);
                let rpc: Value = resp.json().await.expect("json rpc response");
                let text = rpc["result"]["content"][0]["text"]
                    .as_str()
                    .expect("tool result text");
                serde_json::from_str::<Value>(text).expect("probe json payload")
            }
        };

        let out1 = call_probe(&sid1).await;
        assert_eq!(out1["session_id"], sid1);
        assert_eq!(out1["has_sessions"], true);
        assert_eq!(out1["has_trusted_workspaces"], true);
        assert_eq!(out1["trusted_roots"], json!(expected_roots));
        assert_eq!(out1["bound_project_path"], expected_roots[0]);
        assert_eq!(out1["project_generation"], 1);

        let out2 = call_probe(&sid2).await;
        assert_eq!(out2["session_id"], sid2);
        assert_eq!(out2["has_sessions"], true);
        assert_eq!(out2["has_trusted_workspaces"], true);
        assert_eq!(out2["trusted_roots"], json!(expected_roots));
        assert_eq!(out2["bound_project_path"], Value::Null);
        assert_eq!(out2["project_generation"], 0);

        server.abort.abort();
        let _ = std::fs::remove_dir_all(&temp_root);
    }

    #[test]
    fn trusted_workspace_is_trusted_inner_enforces_fail_closed_trust() {
        let base = std::env::temp_dir().join(format!(
            "qmai-trust-ipc-{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or(0)
        ));
        let trusted_root = base.join("trusted_root");
        let trusted_child = trusted_root.join("book_a");
        let untrusted_dir = base.join("untrusted_dir");
        std::fs::create_dir_all(&trusted_child).expect("create trusted child");
        std::fs::create_dir_all(&untrusted_dir).expect("create untrusted dir");

        let store = trusted_workspaces::TrustedWorkspacesStore::in_memory();
        store
            .add_root(trusted_root.to_str().expect("utf8 path"))
            .expect("add trusted root");

        assert!(
            trusted_workspace_is_trusted_inner(&store, trusted_root.to_str().unwrap()).unwrap()
        );
        assert!(
            trusted_workspace_is_trusted_inner(&store, trusted_child.to_str().unwrap()).unwrap()
        );
        assert!(
            !trusted_workspace_is_trusted_inner(&store, untrusted_dir.to_str().unwrap()).unwrap()
        );
        assert!(!trusted_workspace_is_trusted_inner(&store, "").unwrap());
        assert!(!trusted_workspace_is_trusted_inner(
            &store,
            base.join("non_existent_dir").to_str().unwrap()
        )
        .unwrap());

        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn def_w2_076_rotate_token_result_surfaces_ide_sync_warning_and_preserves_token_status() {
        let status = build_token_status(Some("nb_rotated_token_secret_1234"));
        let ok_res = build_rotate_token_result(status.clone(), Ok(true));
        let ok_json = serde_json::to_value(&ok_res).expect("serialize ok rotate result");
        assert_eq!(ok_json["configured"], true);
        assert_eq!(ok_json["prefix"], "nb_r");
        assert_eq!(ok_json["ideConfigSynced"], true);
        assert!(ok_json.get("ideSyncWarning").is_none());

        let warn_res =
            build_rotate_token_result(status, Err("permission denied on mcp_config.json".into()));
        let warn_json = serde_json::to_value(&warn_res).expect("serialize warning rotate result");
        assert_eq!(warn_json["configured"], true);
        assert_eq!(warn_json["length"], 28);
        assert_eq!(warn_json["ideConfigSynced"], false);
        let warning = warn_json["ideSyncWarning"]
            .as_str()
            .expect("ideSyncWarning must be present on sync failure");
        assert!(warning.contains("permission denied on mcp_config.json"));
        assert!(!warning.contains("nb_rotated_token_secret_1234"));
    }

    #[tokio::test]
    async fn d1_d2_http_strict_profile_cap_and_anti_oracle_session_isolation() {
        let tokens = test_tokens();
        let state = ServerState {
            tokens: tokens.clone(),
            port: 0,
            registry: Arc::new(tools::build_registry()),
            ctx: Arc::new(ToolContext::for_test()),
            sessions: Arc::new(session::SessionRegistry::new()),
            trusted_workspaces: Arc::new(trusted_workspaces::TrustedWorkspacesStore::in_memory()),
            granted_scope: session::SessionScope::Full,
            revoked: std::sync::atomic::AtomicBool::new(false),
            rate_limiter: RateLimiter::default_policy(),
        };
        let server = serve(state, 0).await.expect("start server");
        assert_eq!(
            server.binding().token_fingerprint,
            tokens.combined_fingerprint(),
            "RunningServer::binding must expose combined_fingerprint across all 4 tokens"
        );
        let base_url = format!("http://127.0.0.1:{}/mcp", server.port);
        let client = reqwest::Client::new();

        // D1：所有受限档位跨档 initialize 均在建会话前返回 HTTP 403 MCP_PROFILE_ESCALATION_FORBIDDEN 且 0 会话创建。
        for (caller_profile, forbidden_targets) in [
            (
                ToolProfile::Reviewer,
                [
                    ToolProfile::WriterSub,
                    ToolProfile::Architect,
                    ToolProfile::FullLegacy,
                ],
            ),
            (
                ToolProfile::WriterSub,
                [
                    ToolProfile::Reviewer,
                    ToolProfile::Architect,
                    ToolProfile::FullLegacy,
                ],
            ),
            (
                ToolProfile::Architect,
                [
                    ToolProfile::WriterSub,
                    ToolProfile::Reviewer,
                    ToolProfile::FullLegacy,
                ],
            ),
        ] {
            let caller_tok = tokens.token_for(caller_profile);
            for target in forbidden_targets {
                let resp = client
                    .post(format!("{base_url}?profile={}", target.as_str()))
                    .bearer_auth(caller_tok)
                    .body(r#"{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}"#)
                    .send()
                    .await
                    .expect("escalate init");
                assert_eq!(
                    resp.status(),
                    403,
                    "{caller_profile:?} -> {target:?} must 403"
                );
                let body: Value = resp.json().await.expect("403 body");
                assert_eq!(body["code"], json!("MCP_PROFILE_ESCALATION_FORBIDDEN"));
                assert_eq!(body["tokenProfile"], json!(caller_profile.as_str()));
                assert_eq!(body["requestedProfile"], json!(target.as_str()));

                let del_resp = client
                    .delete(format!("{base_url}?profile={}", target.as_str()))
                    .bearer_auth(caller_tok)
                    .send()
                    .await
                    .expect("escalate delete");
                assert_eq!(del_resp.status(), 403);
                let del_body: Value = del_resp.json().await.expect("403 delete body");
                assert_eq!(del_body["code"], json!("MCP_PROFILE_ESCALATION_FORBIDDEN"));
            }
        }
        assert!(
            server.sessions().is_empty(),
            "rejected cross-profile initialize calls must create 0 sessions"
        );

        // FullLegacy 缺省 profile 回落 WriterSub（41 工具），且支持显式初始化全部 4 档。
        let legacy_bare_init = client
            .post(&base_url)
            .bearer_auth(&tokens.full_legacy)
            .body(r#"{"jsonrpc":"2.0","id":2,"method":"initialize","params":{}}"#)
            .send()
            .await
            .expect("legacy bare init");
        assert_eq!(legacy_bare_init.status(), 200);
        let legacy_bare_sid = legacy_bare_init
            .headers()
            .get("mcp-session-id")
            .and_then(|v| v.to_str().ok())
            .expect("legacy bare sid")
            .to_string();
        assert_eq!(
            server.state.sessions.profile_of(&legacy_bare_sid),
            Some(ToolProfile::WriterSub)
        );
        assert_eq!(
            server.state.sessions.token_profile_of(&legacy_bare_sid),
            Some(ToolProfile::FullLegacy)
        );

        // WriterSub Token 创建合法会话，然后验证 D2 跨 Token 反存在性预言机隔离（404 POST / 204 静默 DELETE）。
        let writer_init = client
            .post(&base_url)
            .bearer_auth(&tokens.writer_sub)
            .body(r#"{"jsonrpc":"2.0","id":3,"method":"initialize","params":{}}"#)
            .send()
            .await
            .expect("writer init");
        assert_eq!(writer_init.status(), 200);
        let writer_sid = writer_init
            .headers()
            .get("mcp-session-id")
            .and_then(|v| v.to_str().ok())
            .expect("writer sid")
            .to_string();

        let unknown_post = client
            .post(&base_url)
            .bearer_auth(&tokens.reviewer)
            .header("mcp-session-id", "totally-non-existent-session")
            .body(r#"{"jsonrpc":"2.0","id":4,"method":"ping"}"#)
            .send()
            .await
            .expect("unknown sid post");
        assert_eq!(unknown_post.status(), 404);
        let unknown_body = unknown_post.text().await.expect("unknown body");

        let cross_post = client
            .post(&base_url)
            .bearer_auth(&tokens.reviewer)
            .header("mcp-session-id", &writer_sid)
            .body(r#"{"jsonrpc":"2.0","id":5,"method":"ping"}"#)
            .send()
            .await
            .expect("cross-token post");
        assert_eq!(cross_post.status(), 404);
        let cross_body = cross_post.text().await.expect("cross body");
        assert_eq!(
            cross_body, unknown_body,
            "cross-token POST 404 payload must be byte-for-byte identical to unknown session"
        );

        // 跨 Token DELETE 返回静默 204，但受害者会话仍存活且可继续使用。
        let cross_del = client
            .delete(&base_url)
            .bearer_auth(&tokens.reviewer)
            .header("mcp-session-id", &writer_sid)
            .send()
            .await
            .expect("cross-token delete");
        assert_eq!(cross_del.status(), 204);

        let owner_ping = client
            .post(&base_url)
            .bearer_auth(&tokens.writer_sub)
            .header("mcp-session-id", &writer_sid)
            .body(r#"{"jsonrpc":"2.0","id":6,"method":"ping"}"#)
            .send()
            .await
            .expect("owner ping");
        assert_eq!(
            owner_ping.status(),
            200,
            "victim session must remain usable after cross-token DELETE"
        );

        // 归属 Token DELETE 才真正删除会话。
        let owner_del = client
            .delete(&base_url)
            .bearer_auth(&tokens.writer_sub)
            .header("mcp-session-id", &writer_sid)
            .send()
            .await
            .expect("owner delete");
        assert_eq!(owner_del.status(), 204);

        let owner_after_del = client
            .post(&base_url)
            .bearer_auth(&tokens.writer_sub)
            .header("mcp-session-id", &writer_sid)
            .body(r#"{"jsonrpc":"2.0","id":7,"method":"ping"}"#)
            .send()
            .await
            .expect("owner ping after delete");
        assert_eq!(owner_after_del.status(), 404);

        server.stop();
    }
}
