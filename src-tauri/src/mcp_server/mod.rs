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
pub mod auth_diagnostics;
pub mod autostart_prefs;
pub(crate) mod clipboard;
pub mod clipper;
pub mod clipper_auth;
mod handle;
mod http_guards;
pub(crate) mod native_outline_diagnostics;
pub(crate) mod native_read_offload;
pub mod project_lifecycle_tools;
pub mod project_mcp_config;
pub mod protocol;
pub mod registry;
mod registry_guidance;
pub mod session;
pub(crate) mod session_persistence;
pub mod startup_config;
pub mod state_bridge;
pub mod tools;
pub mod trusted_workspaces;
pub mod writes;

pub use antigravity_config::{
    inspect_antigravity_mcp_config_at_path, sync_existing_mcp_config_token,
    write_antigravity_mcp_config_to_path, write_antigravity_mcp_config_to_path_with_options,
    write_dual_profile_antigravity_mcp_config_to_path,
    write_dual_profile_antigravity_mcp_config_to_path_with_options,
    AntigravityMcpConfigInspection,
};
pub use auth::ProfileTokens;
pub use commands::autostart_from_startup_config;
#[cfg(test)]
use handle::write_antigravity_config_with_handle;
pub use handle::{
    build_profile_token_statuses, build_profile_tokens_status, build_token_status,
    clipper_token_status_sync, read_persisted_port, read_persisted_port_opt, token_status_sync,
    validate_configurable_port, write_persisted_port, AntigravityMcpConfigWriteResult,
    McpServerHandle, McpServerStatus, McpTokenStatus, MAX_CONFIGURABLE_PORT,
    MCP_SERVER_PORT_FILENAME, MIN_CONFIGURABLE_PORT,
};
#[cfg(test)]
use http_guards::{
    is_allowed_host, resolve_requested_profile, MAX_CLIENT_INFO_NAME_CHARS,
    MAX_CLIENT_INFO_VERSION_CHARS,
};
use http_guards::{
    is_strict_session_requested, log_mcp_dispatch_audit, next_mcp_request_id,
    resolve_mcp_session_context_with_options, resolve_requested_exposure_mode,
    resolve_requested_tool_naming, verify_mcp_guards_and_profile, McpSessionOutcome, RateLimiter,
    VerifiedAuth, TOKEN_ROTATION_GRACE_SECS,
};
pub use http_guards::{
    AUTH_FAIL_BACKOFF_THRESHOLD, AUTH_FAIL_BASE_BACKOFF_SECS, AUTH_FAIL_MAX_BACKOFF_SECS,
    RATE_LIMIT_MAX_REQUESTS, RATE_LIMIT_WINDOW_SECS,
};
pub use session::{ToolExposureMode, ToolProfile};
pub use startup_config::{
    McpPortSource, McpStartupConfig, CLI_FLAG_MCP_AUTOSTART, CLI_FLAG_MCP_PORT, CLI_FLAG_MCP_SCOPE,
    ENV_MCP_AUTOSTART, ENV_MCP_PORT, ENV_MCP_SCOPE,
};
pub(crate) use tools::{ToolOptionCtxExt, ToolResultCtxExt};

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

use crate::err_ctx::ResultCtxExt;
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

/// 运行中原地 Token 热切换覆盖层（受 `RwLock` 守护，避免轮换时重启服务端与清空活跃会话表），
/// 并承载 Web Clipper 专属最小权限令牌与浏览器扩展白名单（G-23）。
pub(super) struct LiveTokenOverlay {
    pub(super) current: Option<auth::ProfileTokens>,
    pub(super) previous: Option<(auth::ProfileTokens, std::time::Instant)>,
    pub(super) clipper: Option<clipper_auth::ClipperLiveAuth>,
    pub(super) granted_scope_override: Option<session::SessionScope>,
}

/// 生成进程内 256-bit 随机通道鉴权密钥（仅驻留 Rust 内存，绝不落盘、绝不透传 WebView）。
pub(super) fn generate_embedded_channel_secret() -> String {
    format!(
        "{}{}",
        uuid::Uuid::new_v4().simple(),
        uuid::Uuid::new_v4().simple()
    )
}

/// 服务端运行态。
pub struct ServerState {
    /// 启动时初始 4 档 per-profile Bearer token（若运行中发生原地热切换，以 `live_tokens` 为准）。
    pub tokens: auth::ProfileTokens,
    /// 可选的初始上一代 Token 与宽限期截止时刻（单测注入用；运行中原地轮换优先走 `live_tokens`）。
    pub previous_tokens: Option<(auth::ProfileTokens, std::time::Instant)>,
    /// 运行中原地 Token 热切换状态（避免停服重启清空 `SessionRegistry` 与造成 TCP 断流）。
    pub(super) live_tokens: std::sync::RwLock<Option<LiveTokenOverlay>>,
    /// 同进程嵌入式 ACP 专属 256-bit 随机通道密钥（用于常量时间验证 `X-Niko-Client-Channel: acp-embedded`）。
    pub(super) embedded_channel_secret: String,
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

impl ServerState {
    /// 读取当前生效的 4 档 per-profile Bearer Token（原地热切换后立即反映新值）。
    pub(super) fn current_tokens(&self) -> auth::ProfileTokens {
        let guard = self.live_tokens.read().unwrap_or_else(|e| e.into_inner());
        if let Some(ref overlay) = *guard {
            if let Some(ref current) = overlay.current {
                return current.clone();
            }
        }
        self.tokens.clone()
    }

    /// 校验 `/mcp` 请求的 Authorization Bearer 头（仅接受 4 档 MCP profile 令牌与未过期宽限令牌；
    /// 绝不接受 Web Clipper 专属令牌）。
    pub(in crate::mcp_server) fn authenticate_bearer(
        &self,
        auth_header: Option<&str>,
        now: std::time::Instant,
    ) -> Option<VerifiedAuth> {
        let guard = self.live_tokens.read().unwrap_or_else(|e| e.into_inner());
        let (current, previous) = match *guard {
            Some(ref overlay) => (
                overlay.current.as_ref().unwrap_or(&self.tokens),
                overlay.previous.as_ref().or(self.previous_tokens.as_ref()),
            ),
            None => (&self.tokens, self.previous_tokens.as_ref()),
        };
        if let Some(token_profile) = auth::authenticate_authorization(auth_header, current) {
            return Some(VerifiedAuth {
                token_profile,
                used_grace_token: false,
                grace_remaining_secs: None,
            });
        }
        if let Some((prev_tokens, expires_at)) = previous {
            if now < *expires_at {
                if let Some(token_profile) =
                    auth::authenticate_authorization(auth_header, prev_tokens)
                {
                    let remaining = expires_at.saturating_duration_since(now).as_secs().max(1);
                    return Some(VerifiedAuth {
                        token_profile,
                        used_grace_token: true,
                        grace_remaining_secs: Some(remaining),
                    });
                }
            }
        }
        None
    }

    /// 读取当前生效的服务端权限域（原地热切换后立即反映新值）。
    pub(crate) fn current_granted_scope(&self) -> session::SessionScope {
        let guard = self.live_tokens.read().unwrap_or_else(|e| e.into_inner());
        if let Some(ref overlay) = *guard {
            if let Some(scope) = overlay.granted_scope_override {
                return scope;
            }
        }
        self.granted_scope
    }

    /// 运行中原地热切换服务端权限域（零停服、零断连，保留现有 Token 与 Clipper 覆盖状态）。
    pub(super) fn set_granted_scope_in_place(&self, next: session::SessionScope) {
        let mut guard = self.live_tokens.write().unwrap_or_else(|e| e.into_inner());
        match *guard {
            Some(ref mut overlay) => overlay.granted_scope_override = Some(next),
            None => {
                *guard = Some(LiveTokenOverlay {
                    current: None,
                    previous: None,
                    clipper: None,
                    granted_scope_override: Some(next),
                });
            }
        }
    }

    /// 运行中原地热切换 MCP 4 档 Token 并开启平滑宽限窗（保留 Clipper 专属鉴权状态与权限域热覆写）。
    pub(super) fn rotate_tokens_in_place(&self, new_tokens: auth::ProfileTokens, grace_secs: u64) {
        self.sessions.update_token_fingerprints(&new_tokens);
        let mut guard = self.live_tokens.write().unwrap_or_else(|e| e.into_inner());
        let prev = match *guard {
            Some(ref overlay) => overlay
                .current
                .clone()
                .unwrap_or_else(|| self.tokens.clone()),
            None => self.tokens.clone(),
        };
        let existing_clipper = guard.as_mut().and_then(|overlay| overlay.clipper.take());
        let existing_scope_override = guard
            .as_ref()
            .and_then(|overlay| overlay.granted_scope_override);
        let previous = (grace_secs > 0).then(|| {
            (
                prev,
                std::time::Instant::now() + std::time::Duration::from_secs(grace_secs),
            )
        });
        *guard = Some(LiveTokenOverlay {
            current: Some(new_tokens),
            previous,
            clipper: existing_clipper,
            granted_scope_override: existing_scope_override,
        });
    }

    /// 停服/急停时立即清除宽限窗 Token（含 MCP 与 Clipper 宽限令牌）。
    pub(super) fn clear_grace_tokens(&self) {
        let mut guard = self.live_tokens.write().unwrap_or_else(|e| e.into_inner());
        if let Some(ref mut overlay) = *guard {
            overlay.previous = None;
            if let Some(ref mut clipper) = overlay.clipper {
                clipper.clear_grace();
            }
        }
    }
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
        self.state.clear_grace_tokens();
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
            scope: self.state.current_granted_scope(),
            token_fingerprint: self.state.current_tokens().combined_fingerprint(),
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
    dispatch_as_with_session_and_naming(
        state,
        req,
        caller,
        profile,
        session_id,
        session::ToolNamingStyle::Dot,
    )
    .await
}

/// 按调用方 `(SessionScope, ToolProfile, session_id, ToolNamingStyle)` 分发请求（默认 `ToolExposureMode::Full`）。
pub async fn dispatch_as_with_session_and_naming(
    state: &ServerState,
    req: &JsonRpcRequest,
    caller: session::SessionScope,
    profile: session::ToolProfile,
    session_id: Option<&str>,
    tool_naming: session::ToolNamingStyle,
) -> Option<Value> {
    dispatch_as_with_session_naming_and_mode(
        state,
        req,
        caller,
        profile,
        session_id,
        tool_naming,
        session::ToolExposureMode::Full,
    )
    .await
}

/// 按调用方 `(SessionScope, ToolProfile, session_id, ToolNamingStyle, ToolExposureMode)` 分发请求。
pub async fn dispatch_as_with_session_naming_and_mode(
    state: &ServerState,
    req: &JsonRpcRequest,
    caller: session::SessionScope,
    profile: session::ToolProfile,
    session_id: Option<&str>,
    tool_naming: session::ToolNamingStyle,
    exposure_mode: session::ToolExposureMode,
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
        "tools/list" => Some(ok_response(
            id,
            state
                .registry
                .list_for_style_and_mode(caller, profile, tool_naming, exposure_mode),
        )),
        "tools/call" => Some(
            handle_tools_call(
                state,
                id,
                req.params.as_ref(),
                caller,
                profile,
                session_id,
                tool_naming,
            )
            .await,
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
fn format_tool_names_in_text(
    text: &str,
    registry: &registry::ToolRegistry,
    tool_naming: session::ToolNamingStyle,
) -> String {
    if tool_naming == session::ToolNamingStyle::Dot || !text.contains('.') {
        return text.to_string();
    }
    let bytes = text.as_bytes();
    let len = bytes.len();
    let mut out = String::with_capacity(len);
    let mut i = 0;
    while i < len {
        let b = bytes[i];
        if b.is_ascii_lowercase() {
            let start = i;
            let mut has_dot = false;
            while i < len
                && (bytes[i].is_ascii_lowercase()
                    || bytes[i].is_ascii_digit()
                    || bytes[i] == b'_'
                    || bytes[i] == b'.')
            {
                if bytes[i] == b'.' {
                    has_dot = true;
                }
                i += 1;
            }
            let raw_tok = &text[start..i];
            let trimmed_tok = raw_tok.trim_end_matches('.');
            let trailing_dots = raw_tok.len() - trimmed_tok.len();
            if has_dot
                && !trimmed_tok.is_empty()
                && registry.resolve_canonical_name(trimmed_tok) == Some(trimmed_tok)
            {
                out.push_str(&tool_naming.format_tool_name(trimmed_tok));
                for _ in 0..trailing_dots {
                    out.push('.');
                }
            } else {
                out.push_str(raw_tok);
            }
        } else {
            let ch = text[i..].chars().next().unwrap_or('\0');
            out.push(ch);
            i += ch.len_utf8();
        }
    }
    out
}

fn rewrite_tool_result_names(
    value: &mut Value,
    registry: &registry::ToolRegistry,
    tool_naming: session::ToolNamingStyle,
) {
    if tool_naming == session::ToolNamingStyle::Dot {
        return;
    }
    match value {
        Value::Object(map) => {
            for (k, v) in map.iter_mut() {
                if k == "recommendedTools" || k == "replacementTools" {
                    if let Value::Array(arr) = v {
                        for item in arr.iter_mut() {
                            if let Some(s) = item.as_str() {
                                if registry.resolve_canonical_name(s) == Some(s) {
                                    *item = Value::String(tool_naming.format_tool_name(s));
                                }
                            }
                        }
                    }
                } else if matches!(
                    k.as_str(),
                    "workflowHint" | "nextStep" | "hint" | "note" | "message"
                ) {
                    if let Some(s) = v.as_str() {
                        *v = Value::String(format_tool_names_in_text(s, registry, tool_naming));
                    }
                } else if v.is_object() || v.is_array() {
                    rewrite_tool_result_names(v, registry, tool_naming);
                }
            }
        }
        Value::Array(arr) => {
            for item in arr.iter_mut() {
                if item.is_object() || item.is_array() {
                    rewrite_tool_result_names(item, registry, tool_naming);
                }
            }
        }
        _ => {}
    }
}

async fn handle_tools_call(
    state: &ServerState,
    id: Value,
    params: Option<&Value>,
    caller: session::SessionScope,
    profile: session::ToolProfile,
    session_id: Option<&str>,
    tool_naming: session::ToolNamingStyle,
) -> Value {
    let Some(params) = params else {
        return error_response(Some(id), INVALID_REQUEST, "tools/call requires params");
    };
    let Some(raw_name) = params.get("name").and_then(|v| v.as_str()) else {
        return error_response(Some(id), INVALID_REQUEST, "tools/call requires params.name");
    };
    let empty = json!({});
    let args = params.get("arguments").unwrap_or(&empty);

    // 1. 未知工具优先报标准 JSON-RPC -32601（同时兼容规范点号名与 agy 1.6.1+ 下划线线名）。
    let Some(tool) = state.registry.resolve_tool(raw_name) else {
        return error_response(
            Some(id),
            METHOD_NOT_FOUND,
            &format!("unknown tool: {raw_name}"),
        );
    };
    let canonical_name = tool.name();
    let required = tool.required_scope();

    // 2. Profile 门控优先于 scope 门控：订阅写作模式下隐藏工具应直接给出零 LLM 替代方案。
    if !profile.allows(canonical_name) {
        let (replacements, message) = profile.blocked_guidance(canonical_name);
        let formatted_replacements: Vec<String> = replacements
            .iter()
            .map(|r| tool_naming.format_tool_name(r))
            .collect();
        let display_name = tool_naming.format_tool_name(canonical_name);
        let formatted_message = format_tool_names_in_text(message, &state.registry, tool_naming);
        let payload = json!({
            "code": "TOOL_HIDDEN_BY_PROFILE",
            "tool": display_name,
            "activeProfile": profile.as_str(),
            "replacementTools": formatted_replacements,
            "message": formatted_message,
        });
        let text = serde_json::to_string(&payload).unwrap_or_else(|_| payload.to_string());
        return ok_response(id, tool_error(&text));
    }

    // 3. 权限闸门放在请求管线里而不是工具实现里：授权是请求上下文的事，
    //    让每个工具自己判断会被漏掉一个。工具声明所需 scope，这里统一比对。
    if !caller.satisfies(required) {
        let display_name = tool_naming.format_tool_name(canonical_name);
        return ok_response(
            id,
            tool_error(&format!(
                "权限不足：{display_name} 需要 scope=\"{}\"，当前会话是 scope=\"{}\"。请在设置页「外部控制」里打开写入授权并重新连接客户端。",
                required.as_str(),
                caller.as_str()
            )),
        );
    }

    // 单个调用走请求局部上下文：把这一次的 caller + profile + 会话 id 与工作区白名单带进工具，
    // 共享 `state.ctx` 本身不被改写（它会被后续请求复用，写进去等于把授权或会话绑定串给别的会话）。
    let ctx = state
        .ctx
        .for_caller_with_request_context(
            caller,
            profile,
            session_id.map(str::to_string),
            Some(Arc::clone(&state.sessions)),
            Some(Arc::clone(&state.trusted_workspaces)),
        )
        .with_tool_naming(tool_naming);
    match tool.call(&ctx, args).await {
        Ok(mut value) => {
            rewrite_tool_result_names(&mut value, &state.registry, tool_naming);
            ok_response(id, tool_result(&value))
        }
        Err(ToolError { code, message }) => {
            let formatted_msg = format_tool_names_in_text(&message, &state.registry, tool_naming);
            // 参数类错误走 JSON-RPC error；其余按业务失败处理（200 + isError）。
            if code == protocol::INVALID_PARAMS {
                error_response(Some(id), code, &formatted_msg)
            } else {
                ok_response(id, tool_error(&formatted_msg))
            }
        }
    }
}

fn parse_mcp_jsonrpc_request(body: &Bytes, req_id: u64) -> Result<JsonRpcRequest, Box<Response>> {
    let req: JsonRpcRequest = match serde_json::from_slice(body) {
        Ok(r) => r,
        Err(e) => {
            log::warn!("[mcp_server] req_id={req_id} outcome=parse_error");
            return Err(Box::new(
                (
                    StatusCode::OK,
                    axum::Json(error_response(
                        None,
                        PARSE_ERROR,
                        &format!("invalid JSON: {e}"),
                    )),
                )
                    .into_response(),
            ));
        }
    };
    // jsonrpc 字段必须是 "2.0"，否则按无效请求处理（不做宽松兼容）。
    if req.jsonrpc != "2.0" {
        log::warn!(
            "[mcp_server] req_id={req_id} method={} outcome=invalid_jsonrpc",
            req.method
        );
        return Err(Box::new(
            (
                StatusCode::OK,
                axum::Json(error_response(
                    req.id.clone(),
                    INVALID_REQUEST,
                    "jsonrpc must be \"2.0\"",
                )),
            )
                .into_response(),
        ));
    }
    Ok(req)
}

fn resolve_mcp_negotiation_headers(
    raw_query: Option<&str>,
    headers: &HeaderMap,
    req_id: u64,
) -> Result<
    (
        Option<session::ToolNamingStyle>,
        Option<session::ToolExposureMode>,
    ),
    Box<Response>,
> {
    let tool_naming = resolve_requested_tool_naming(raw_query, headers).map_err(|msg| {
        log::warn!("[mcp_server] req_id={req_id} outcome=invalid_tool_naming status=400");
        Box::new((StatusCode::BAD_REQUEST, axum::Json(json!({ "error": msg }))).into_response())
    })?;
    let exposure_mode = resolve_requested_exposure_mode(raw_query, headers).map_err(|msg| {
        log::warn!("[mcp_server] req_id={req_id} outcome=invalid_exposure_mode status=400");
        Box::new((StatusCode::BAD_REQUEST, axum::Json(json!({ "error": msg }))).into_response())
    })?;
    Ok((tool_naming, exposure_mode))
}

/// 提取 HTTP 审计日志中的工具标签：对 `tools.invoke` / `tools_invoke` 附加实际委派目标名，保证审计可追溯。
fn resolve_audit_tool_label(req: &JsonRpcRequest) -> Option<String> {
    if req.method != "tools/call" {
        return None;
    }
    let tool_name = req.params.as_ref()?.get("name")?.as_str()?;
    if matches!(tool_name, "tools.invoke" | "tools_invoke") {
        if let Some(inner) = req
            .params
            .as_ref()
            .and_then(|p| p.get("arguments"))
            .and_then(|a| a.get("name"))
            .and_then(|v| v.as_str())
        {
            return Some(format!("tools.invoke->{inner}"));
        }
    }
    Some(tool_name.to_string())
}

/// 应用锁定期间拒绝本地 HTTP `/mcp` 与 `/clipper/*` 请求的统一错误文案。
pub(super) const APP_LOCKED_HTTP_ERROR: &str = "APP_LOCKED: application is locked";

fn reject_if_app_locked(req_id: u64) -> Option<Response> {
    if crate::app_lock::is_currently_locked() {
        log::warn!("[mcp_server] req_id={req_id} outcome=app_locked status=423");
        return Some(
            (
                StatusCode::LOCKED,
                axum::Json(json!({ "ok": false, "error": APP_LOCKED_HTTP_ERROR })),
            )
                .into_response(),
        );
    }
    None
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
    let (verified_auth, requested_profile) =
        match verify_mcp_guards_and_profile(&state, raw_query.as_deref(), &headers, req_id) {
            Ok(pair) => pair,
            Err(resp) => return *resp,
        };
    if let Some(resp) = reject_if_app_locked(req_id) {
        return resp;
    }
    let caller_token_profile = verified_auth.token_profile;
    let (requested_tool_naming, requested_exposure_mode) =
        match resolve_mcp_negotiation_headers(raw_query.as_deref(), &headers, req_id) {
            Ok(pair) => pair,
            Err(resp) => return *resp,
        };
    let req = match parse_mcp_jsonrpc_request(&body, req_id) {
        Ok(r) => r,
        Err(resp) => return *resp,
    };

    // 会话：`initialize` 新建（并用 Mcp-Session-Id 头下发，同时冻结 ToolProfile、曝光密度与签发 Token 档位），
    // 其余请求必须携带有效 `Mcp-Session-Id` 头（SEC-1 fail-closed + D2 反预言机）：
    // - 缺失 / 空白 / 非 UTF-8 一律 401 Unauthorized；
    // - 未知 / 已过期 / 已吊销 / 跨 Token 均返回同一 404 Not Found（严禁降级到 Read 或隐式建会话）。
    let strict_session = is_strict_session_requested(raw_query.as_deref(), &headers);
    let (
        issued_session_id,
        active_session_id,
        caller_scope,
        caller_profile,
        caller_tool_naming,
        caller_exposure_mode,
    ) = match resolve_mcp_session_context_with_options(
        &state,
        &headers,
        &req,
        caller_token_profile,
        requested_profile,
        requested_tool_naming,
        requested_exposure_mode,
        verified_auth.used_grace_token,
        strict_session,
    ) {
        McpSessionOutcome::Ready {
            issued_session_id,
            active_session_id,
            caller_scope,
            caller_profile,
            caller_tool_naming,
            caller_exposure_mode,
        } => (
            issued_session_id,
            active_session_id,
            caller_scope,
            caller_profile,
            caller_tool_naming,
            caller_exposure_mode,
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

    let audit_tool_owned = resolve_audit_tool_label(&req);
    let dispatch_result = dispatch_as_with_session_naming_and_mode(
        &state,
        &req,
        caller_scope,
        caller_profile,
        active_session_id.as_deref(),
        caller_tool_naming,
        caller_exposure_mode,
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
        audit_tool_owned.as_deref(),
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
    if verified_auth.used_grace_token {
        resp.headers_mut().insert(
            axum::http::HeaderName::from_static("x-niko-token-rotated"),
            axum::http::HeaderValue::from_static("true"),
        );
        if let Some(secs) = verified_auth.grace_remaining_secs {
            if let Ok(val) = axum::http::HeaderValue::from_str(&secs.to_string()) {
                resp.headers_mut().insert(
                    axum::http::HeaderName::from_static("x-niko-token-grace-remaining-secs"),
                    val,
                );
            }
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
    let (verified_auth, _requested_profile) =
        match verify_mcp_guards_and_profile(&state, raw_query.as_deref(), &headers, req_id) {
            Ok(pair) => pair,
            Err(resp) => return *resp,
        };
    if let Some(resp) = reject_if_app_locked(req_id) {
        return resp;
    }
    let caller_token_profile = verified_auth.token_profile;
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
        .merge(clipper::routes())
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
    let listener = match listener {
        Some(l) => l,
        None => {
            let detail = match last_err {
                Some(e) => e.to_string(),
                None => "unknown".to_string(),
            };
            return Err(format!(
                "[mcp_server] bind 127.0.0.1:{port} failed after retries: {detail}"
            ));
        }
    };
    let bound = listener
        .local_addr()
        .ctx("[mcp_server] local_addr failed")?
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

/// 生产入口：带 `AppHandle<R>` 启动（泛化支持 `Wry` 与 `MockRuntime`；工具经状态桥读 WebView）。
pub async fn start<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    bridge: state_bridge::StateBridgeState,
    trusted_workspaces: Arc<trusted_workspaces::TrustedWorkspacesStore>,
    port: u16,
    tokens: auth::ProfileTokens,
    granted_scope: session::SessionScope,
) -> Result<RunningServer, String> {
    start_with_previous_tokens(
        app,
        bridge,
        trusted_workspaces,
        port,
        tokens,
        None,
        granted_scope,
    )
    .await
}

/// 生产入口（支持轮换平滑宽限窗）：可选携带上一代 `previous_tokens`（仅 60s 宽限期，停服立即清空）。
#[allow(clippy::too_many_arguments)]
pub async fn start_with_previous_tokens<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    bridge: state_bridge::StateBridgeState,
    trusted_workspaces: Arc<trusted_workspaces::TrustedWorkspacesStore>,
    port: u16,
    tokens: auth::ProfileTokens,
    previous_tokens: Option<(auth::ProfileTokens, std::time::Instant)>,
    granted_scope: session::SessionScope,
) -> Result<RunningServer, String> {
    start_with_clipper_auth(
        app,
        bridge,
        trusted_workspaces,
        port,
        tokens,
        previous_tokens,
        None,
        granted_scope,
    )
    .await
}

/// 生产内部启动入口：支持同时注入 Web Clipper 专属最小权限令牌并从应用数据目录加载扩展 ID 白名单。
#[allow(clippy::too_many_arguments)]
pub(super) async fn start_with_clipper_auth<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    bridge: state_bridge::StateBridgeState,
    trusted_workspaces: Arc<trusted_workspaces::TrustedWorkspacesStore>,
    port: u16,
    tokens: auth::ProfileTokens,
    previous_tokens: Option<(auth::ProfileTokens, std::time::Instant)>,
    clipper_token: Option<String>,
    granted_scope: session::SessionScope,
) -> Result<RunningServer, String> {
    let wry_app = (&app as &dyn std::any::Any)
        .downcast_ref::<tauri::AppHandle>()
        .cloned();
    use tauri::Manager;
    let canon_state = app
        .try_state::<crate::canon::commands::CanonCommandState>()
        .map(|s| s.inner().clone());
    let app_data_dir_opt = app.path().app_data_dir().ok();
    let clipper_allowlist = match app_data_dir_opt.as_ref() {
        Some(dir) => match app.try_state::<McpServerHandle>() {
            Some(handle) => handle.shared_clipper_allowlist(dir),
            None => Arc::new(clipper_auth::ClipperExtensionAllowlist::load_from_app_data_dir(dir)),
        },
        None => Arc::new(clipper_auth::ClipperExtensionAllowlist::in_memory()),
    };
    let initial_overlay = clipper_token.map(|tok| LiveTokenOverlay {
        current: None,
        previous: None,
        clipper: Some(clipper_auth::ClipperLiveAuth::new(tok, clipper_allowlist)),
        granted_scope_override: None,
    });
    let emit_event = state_bridge::emitter_from_app(app.clone());
    let mcp_control: Arc<dyn tools::McpControlBackend> =
        Arc::new(commands::AppHandleMcpControlBackend::new(app.clone()));
    let sessions = Arc::new(match app_data_dir_opt {
        Some(dir) => session::SessionRegistry::with_persistence(dir, &tokens, granted_scope),
        None => session::SessionRegistry::new(),
    });
    let registry = Arc::new(tools::build_registry());
    let state = ServerState {
        tokens,
        previous_tokens,
        live_tokens: std::sync::RwLock::new(initial_overlay),
        embedded_channel_secret: generate_embedded_channel_secret(),
        port,
        registry: Arc::clone(&registry),
        ctx: Arc::new(ToolContext {
            app: wry_app,
            bridge,
            port,
            // 共享上下文的基线是「无调用方」= 最小权限 + WriterSub。每次请求由
            // `handle_tools_call` 用 `for_caller_with_request_context` 派生局部副本。
            caller_scope: session::SessionScope::Read,
            caller_profile: session::ToolProfile::WriterSub,
            caller_tool_naming: session::ToolNamingStyle::Dot,
            session_id: None,
            sessions: Some(Arc::clone(&sessions)),
            trusted_workspaces: Some(Arc::clone(&trusted_workspaces)),
            emit_event: Some(emit_event),
            canon_state,
            registry: Some(registry),
            mcp_control: Some(mcp_control),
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
    let registry = Arc::new(tools::build_registry());
    let state = ServerState {
        tokens,
        previous_tokens: None,
        live_tokens: std::sync::RwLock::new(None),
        embedded_channel_secret: generate_embedded_channel_secret(),
        port: 0,
        registry: Arc::clone(&registry),
        ctx: Arc::new(ToolContext {
            app: None,
            bridge: state_bridge::StateBridgeState::new(),
            port: 0,
            caller_scope: session::SessionScope::Read,
            caller_profile: session::ToolProfile::WriterSub,
            caller_tool_naming: session::ToolNamingStyle::Dot,
            session_id: None,
            sessions: Some(Arc::clone(&sessions)),
            trusted_workspaces: Some(Arc::clone(&trusted_workspaces)),
            emit_event: None,
            canon_state: None,
            registry: Some(registry),
            mcp_control: None,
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

mod commands;
pub use commands::*;
mod commands_wave_b;
pub use commands_wave_b::*;

#[cfg(test)]
#[path = "commands_tests.rs"]
mod commands_tests;
#[cfg(test)]
mod compact_and_resilience_tests;
#[cfg(test)]
mod tests;
