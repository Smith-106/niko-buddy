// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

//! MCP HTTP 安全守卫、滑动窗口限流与 Profile 解析——自 `mcp_server/mod.rs` 剥离（M9 收敛拆分）。

use std::collections::VecDeque;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use axum::http::{HeaderMap, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use serde_json::json;

use super::protocol::JsonRpcRequest;
use super::{auth, session, ServerState};

/// 滑动窗口限流时长（秒）与窗口内最大请求数。
pub const RATE_LIMIT_WINDOW_SECS: u64 = 60;
pub const RATE_LIMIT_MAX_REQUESTS: usize = 300;

/// 鉴权连续失败触发退避的阈值与退避时长区间（秒）。
pub const AUTH_FAIL_BACKOFF_THRESHOLD: u32 = 5;
pub const AUTH_FAIL_BASE_BACKOFF_SECS: u64 = 2;
pub const AUTH_FAIL_MAX_BACKOFF_SECS: u64 = 60;

struct RateLimiterInner {
    window: Duration,
    max_requests: usize,
    timestamps: VecDeque<Instant>,
    consecutive_auth_failures: u32,
    auth_blocked_until: Option<Instant>,
}

/// T5 叶子限流器：滑动窗口限流 + 鉴权失败指数退避（锁绝不跨 `.await` 持有）。
///
/// 通过 `has_auth_failures` 原子标记，无连续鉴权失败的正常请求在 `record_auth_success`
/// 上直接 O(1) 返回，无需二次加锁。
pub(super) struct RateLimiter {
    inner: Mutex<RateLimiterInner>,
    has_auth_failures: AtomicBool,
}

impl RateLimiter {
    pub(super) fn new(window: Duration, max_requests: usize) -> Self {
        Self {
            inner: Mutex::new(RateLimiterInner {
                window,
                max_requests,
                timestamps: VecDeque::new(),
                consecutive_auth_failures: 0,
                auth_blocked_until: None,
            }),
            has_auth_failures: AtomicBool::new(false),
        }
    }

    pub(super) fn default_policy() -> Self {
        Self::new(
            Duration::from_secs(RATE_LIMIT_WINDOW_SECS),
            RATE_LIMIT_MAX_REQUESTS,
        )
    }

    pub(super) fn check_and_record_request(&self, now: Instant) -> Result<(), u64> {
        let mut inner = crate::err_ctx::lock_recover(&self.inner);
        if let Some(until) = inner.auth_blocked_until {
            if now < until {
                return Err(until.saturating_duration_since(now).as_secs().max(1));
            }
            inner.auth_blocked_until = None;
        }
        while let Some(&front) = inner.timestamps.front() {
            if now.saturating_duration_since(front) >= inner.window {
                inner.timestamps.pop_front();
            } else {
                break;
            }
        }
        if inner.timestamps.len() >= inner.max_requests {
            let retry = inner
                .timestamps
                .front()
                .map(|oldest| {
                    inner
                        .window
                        .saturating_sub(now.saturating_duration_since(*oldest))
                        .as_secs()
                        .max(1)
                })
                .unwrap_or(1);
            return Err(retry);
        }
        inner.timestamps.push_back(now);
        Ok(())
    }

    pub(super) fn record_auth_failure(&self, now: Instant) -> Option<u64> {
        let mut inner = crate::err_ctx::lock_recover(&self.inner);
        inner.consecutive_auth_failures = inner.consecutive_auth_failures.saturating_add(1);
        self.has_auth_failures.store(true, Ordering::Release);
        if inner.consecutive_auth_failures >= AUTH_FAIL_BACKOFF_THRESHOLD {
            let shift = (inner.consecutive_auth_failures - AUTH_FAIL_BACKOFF_THRESHOLD).min(5);
            let backoff_secs =
                (AUTH_FAIL_BASE_BACKOFF_SECS << shift).min(AUTH_FAIL_MAX_BACKOFF_SECS);
            inner.auth_blocked_until = Some(now + Duration::from_secs(backoff_secs));
            return Some(backoff_secs);
        }
        None
    }

    pub(super) fn record_auth_success(&self) {
        if !self.has_auth_failures.load(Ordering::Acquire) {
            return;
        }
        let mut inner = crate::err_ctx::lock_recover(&self.inner);
        inner.consecutive_auth_failures = 0;
        inner.auth_blocked_until = None;
        self.has_auth_failures.store(false, Ordering::Release);
    }
}

fn parse_strict_port(port_str: &str) -> Option<u16> {
    if port_str.is_empty()
        || port_str.starts_with('0')
        || !port_str.bytes().all(|b| b.is_ascii_digit())
    {
        return None;
    }
    port_str.parse::<u16>().ok().filter(|&p| p > 0)
}

/// 解析回环 authority（`127.0.0.1` / `localhost` / `[::1]`，可选 `:port`）。
fn parse_loopback_authority(raw: &str) -> Option<Option<u16>> {
    if raw.is_empty() || raw.chars().any(|c| c.is_control() || c.is_whitespace()) {
        return None;
    }
    if raw.starts_with('[') {
        let end = raw.find(']')?;
        if &raw[..=end] != "[::1]" {
            return None;
        }
        let rest = &raw[end + 1..];
        if rest.is_empty() {
            return Some(None);
        }
        let port_str = rest.strip_prefix(':')?;
        return Some(Some(parse_strict_port(port_str)?));
    }
    let (host, port) = match raw.split_once(':') {
        Some((h, p)) => (h, Some(parse_strict_port(p)?)),
        None => (raw, None),
    };
    if host == "127.0.0.1" || host.eq_ignore_ascii_case("localhost") {
        Some(port)
    } else {
        None
    }
}

/// 校验 `Host` 头防 DNS Rebinding：须为回环地址且端口匹配（`expected_port == 0` 许任意合法 `u16`）。
pub(super) fn is_allowed_host(headers: &HeaderMap, expected_port: u16) -> bool {
    let mut all = headers.get_all(axum::http::header::HOST).iter();
    let Some(first) = all.next() else {
        return false;
    };
    if all.next().is_some() {
        return false;
    }
    let Ok(host) = first.to_str() else {
        return false;
    };
    let Some(port_opt) = parse_loopback_authority(host) else {
        return false;
    };
    match port_opt {
        None => true,
        Some(port) => expected_port == 0 || port == expected_port,
    }
}

/// 校验 `Origin` 头防跨站 CSRF：缺失放行（非浏览器客户端），存在时仅允许回环与 Tauri WebView 源。
pub(super) fn is_allowed_origin(headers: &HeaderMap) -> bool {
    let mut all = headers.get_all(axum::http::header::ORIGIN).iter();
    let Some(first) = all.next() else {
        return true;
    };
    if all.next().is_some() {
        return false;
    }
    let Ok(origin) = first.to_str() else {
        return false;
    };
    let Some((scheme, authority)) = origin.split_once("://") else {
        return false;
    };
    if authority.is_empty()
        || authority
            .chars()
            .any(|c| matches!(c, '/' | '?' | '#' | '@') || c.is_control() || c.is_whitespace())
    {
        return false;
    }
    if scheme.eq_ignore_ascii_case("tauri") {
        return authority.eq_ignore_ascii_case("localhost");
    }
    if scheme.eq_ignore_ascii_case("http") || scheme.eq_ignore_ascii_case("https") {
        if authority.eq_ignore_ascii_case("tauri.localhost") {
            return true;
        }
        return parse_loopback_authority(authority).is_some();
    }
    false
}

pub(super) fn rate_limited_response(error: &str, retry_after_secs: u64) -> Response {
    let mut resp = (
        StatusCode::TOO_MANY_REQUESTS,
        axum::Json(json!({
            "error": error,
            "retryAfterSeconds": retry_after_secs,
        })),
    )
        .into_response();
    if let Ok(val) = HeaderValue::from_str(&retry_after_secs.to_string()) {
        resp.headers_mut()
            .insert(axum::http::header::RETRY_AFTER, val);
    }
    resp
}

static MCP_REQUEST_SEQ: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);

pub(super) fn next_mcp_request_id() -> u64 {
    MCP_REQUEST_SEQ.fetch_add(1, std::sync::atomic::Ordering::Relaxed)
}

pub(super) fn mask_session_id_prefix(session_id: Option<&str>) -> String {
    match session_id {
        Some(sid) if !sid.is_empty() => sid.chars().take(8).collect(),
        _ => "-".to_string(),
    }
}

pub(super) fn format_mcp_audit_line(
    req_id: u64,
    method: &str,
    tool: Option<&str>,
    session_id: Option<&str>,
    outcome: &str,
    duration_ms: u128,
) -> String {
    let tool_tag = tool.filter(|t| !t.is_empty()).unwrap_or("-");
    let sid_tag = mask_session_id_prefix(session_id);
    format!(
        "[mcp_server] req_id={req_id} method={method} tool={tool_tag} session={sid_tag} outcome={outcome} duration_ms={duration_ms}"
    )
}

pub(super) fn log_mcp_dispatch_audit(
    req_id: u64,
    method: &str,
    tool: Option<&str>,
    session_id: Option<&str>,
    outcome: &str,
    duration_ms: u128,
    is_warn: bool,
) {
    let line = format_mcp_audit_line(req_id, method, tool, session_id, outcome, duration_ms);
    if is_warn {
        log::warn!("{line}");
    } else {
        log::info!("{line}");
    }
}

/// 共享 HTTP 安全与鉴权闸门（`POST /mcp` 与 `DELETE /mcp` 同源复用，零绕过）：
/// 依次校验 Host（DNS Rebinding）、Origin（CSRF）、限流/退避与 4 档 per-profile Bearer Token。
/// 通过时返回已鉴权 Token 归属的 [`session::ToolProfile`]；
/// AUD-O04：所有拒绝与鉴权失败均写入结构化 `log::warn!`，绝不记录 Bearer Token 原文。
pub(super) fn verify_mcp_http_guards_traced(
    state: &ServerState,
    headers: &HeaderMap,
    req_id: u64,
) -> Result<session::ToolProfile, Box<Response>> {
    if !is_allowed_host(headers, state.port) {
        log::warn!("[mcp_server] req_id={req_id} outcome=reject_host status=403");
        return Err(Box::new(
            (
                StatusCode::FORBIDDEN,
                axum::Json(json!({ "error": "forbidden host header" })),
            )
                .into_response(),
        ));
    }
    if !is_allowed_origin(headers) {
        log::warn!("[mcp_server] req_id={req_id} outcome=reject_origin status=403");
        return Err(Box::new(
            (
                StatusCode::FORBIDDEN,
                axum::Json(json!({ "error": "forbidden origin header" })),
            )
                .into_response(),
        ));
    }

    let now = Instant::now();
    if let Err(retry_after) = state.rate_limiter.check_and_record_request(now) {
        log::warn!(
            "[mcp_server] req_id={req_id} outcome=rate_limited status=429 retry_after={retry_after}"
        );
        return Err(Box::new(rate_limited_response(
            "rate limit exceeded",
            retry_after,
        )));
    }

    let auth_header = headers
        .get(axum::http::header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok());
    if state.revoked.load(std::sync::atomic::Ordering::Acquire) {
        log::warn!("[mcp_server] req_id={req_id} outcome=auth_revoked status=401");
        return Err(Box::new(
            (
                StatusCode::UNAUTHORIZED,
                axum::Json(json!({ "error": "missing or invalid bearer token" })),
            )
                .into_response(),
        ));
    }
    let Some(token_profile) = auth::authenticate_authorization(auth_header, &state.tokens) else {
        let backoff = state.rate_limiter.record_auth_failure(now);
        if let Some(retry_after) = backoff {
            log::warn!(
                "[mcp_server] req_id={req_id} outcome=auth_backoff status=429 retry_after={retry_after}"
            );
            return Err(Box::new(rate_limited_response(
                "too many authentication failures",
                retry_after,
            )));
        }
        log::warn!(
            "[mcp_server] req_id={req_id} outcome=auth_failed status=401 auth_header_present={}",
            auth_header.is_some()
        );
        return Err(Box::new(
            (
                StatusCode::UNAUTHORIZED,
                axum::Json(json!({ "error": "missing or invalid bearer token" })),
            )
                .into_response(),
        ));
    };
    state.rate_limiter.record_auth_success();
    Ok(token_profile)
}

pub(super) const MAX_CLIENT_INFO_NAME_CHARS: usize = 128;
pub(super) const MAX_CLIENT_INFO_VERSION_CHARS: usize = 64;

/// 清洗 `initialize` 的 `params.clientInfo.{name, version}`：剥离控制字符并按字符数截断（UTF-8 安全）。
pub(super) fn sanitize_client_info_field(raw: Option<&str>, max_chars: usize) -> Option<String> {
    let value = raw?;
    let cleaned: String = value
        .chars()
        .filter(|c| !c.is_control())
        .skip_while(|c| c.is_whitespace())
        .take(max_chars)
        .collect();
    let trimmed = cleaned.trim_end();
    if trimmed.is_empty() {
        None
    } else {
        Some(trimmed.to_string())
    }
}

/// 解析并严格校验请求携带的 MCP `ToolProfile`（来自 `?profile=` 查询参数与 `X-Niko-Profile` 头）。
///
/// 全部异常场景均 fail-closed 返回 `Err`（由 `handle_mcp` 映射为 HTTP `400 Bad Request`）：
/// - 空值或未知 profile（如 `?profile`、`?profile=`、`?profile=admin`、`X-Niko-Profile: invalid`）；
/// - 重复 `?profile` 查询参数或重复 `X-Niko-Profile` 请求头；
/// - `X-Niko-Profile` 含非 ASCII/无效编码；
/// - query 与 header 同时存在但值冲突。
pub(super) fn resolve_requested_profile(
    raw_query: Option<&str>,
    headers: &HeaderMap,
) -> Result<Option<session::ToolProfile>, String> {
    let mut query_profile: Option<session::ToolProfile> = None;
    if let Some(query) = raw_query {
        for segment in query.split('&') {
            if segment.is_empty() {
                continue;
            }
            let (key, val_opt) = match segment.split_once('=') {
                Some((k, v)) => (k, Some(v)),
                None => (segment, None),
            };
            if key == "profile" {
                if query_profile.is_some() {
                    return Err("duplicate `profile` query parameter".to_string());
                }
                let raw_val = val_opt.unwrap_or("");
                let parsed = session::ToolProfile::parse(raw_val).ok_or_else(|| {
                    format!(
                        "invalid MCP tool profile in query: `{raw_val}` (expected writer-sub | reviewer | architect | full-legacy)"
                    )
                })?;
                query_profile = Some(parsed);
            }
        }
    }

    let mut header_values = headers.get_all("x-niko-profile").iter();
    let header_profile = match header_values.next() {
        None => None,
        Some(first) => {
            if header_values.next().is_some() {
                return Err("duplicate `X-Niko-Profile` header".to_string());
            }
            let raw_val = match first.to_str() {
                Ok(v) => v,
                Err(_) => return Err("invalid `X-Niko-Profile` header encoding".to_string()),
            };
            let parsed = session::ToolProfile::parse(raw_val).ok_or_else(|| {
                format!(
                    "invalid MCP tool profile in `X-Niko-Profile` header: `{raw_val}` (expected writer-sub | reviewer | architect | full-legacy)"
                )
            })?;
            Some(parsed)
        }
    };

    match (query_profile, header_profile) {
        (Some(q), Some(h)) if q != h => Err(format!(
            "conflicting MCP tool profile: query `{}` vs header `{}`",
            q.as_str(),
            h.as_str()
        )),
        (Some(q), _) => Ok(Some(q)),
        (None, Some(h)) => Ok(Some(h)),
        (None, None) => Ok(None),
    }
}

/// 解析并严格校验可选的 MCP 工具命名风格（`?tool_names=underscore|dot` 与 `X-Niko-Tool-Names` 头）。
///
/// 全部异常场景均 fail-closed 返回 `Err`（映射为 HTTP `400 Bad Request`）：
/// 未知值、重复参数/头、非 UTF-8 头或 query/header 值冲突。
pub(super) fn resolve_requested_tool_naming(
    raw_query: Option<&str>,
    headers: &HeaderMap,
) -> Result<Option<session::ToolNamingStyle>, String> {
    let mut query_style: Option<session::ToolNamingStyle> = None;
    if let Some(query) = raw_query {
        for segment in query.split('&') {
            if segment.is_empty() {
                continue;
            }
            let (key, val_opt) = match segment.split_once('=') {
                Some((k, v)) => (k, Some(v)),
                None => (segment, None),
            };
            if key == "tool_names" {
                if query_style.is_some() {
                    return Err("duplicate `tool_names` query parameter".to_string());
                }
                let raw_val = val_opt.unwrap_or("");
                let parsed = session::ToolNamingStyle::parse(raw_val).ok_or_else(|| {
                    format!(
                        "invalid MCP tool_names in query: `{raw_val}` (expected dot | underscore)"
                    )
                })?;
                query_style = Some(parsed);
            }
        }
    }

    let mut header_values = headers.get_all("x-niko-tool-names").iter();
    let header_style = match header_values.next() {
        None => None,
        Some(first) => {
            if header_values.next().is_some() {
                return Err("duplicate `X-Niko-Tool-Names` header".to_string());
            }
            let raw_val = match first.to_str() {
                Ok(v) => v,
                Err(_) => return Err("invalid `X-Niko-Tool-Names` header encoding".to_string()),
            };
            let parsed = session::ToolNamingStyle::parse(raw_val).ok_or_else(|| {
                format!(
                    "invalid MCP tool naming style in `X-Niko-Tool-Names` header: `{raw_val}` (expected dot | underscore)"
                )
            })?;
            Some(parsed)
        }
    };

    match (query_style, header_style) {
        (Some(q), Some(h)) if q != h => Err(format!(
            "conflicting MCP tool naming style: query `{}` vs header `{}`",
            q.as_str(),
            h.as_str()
        )),
        (Some(q), _) => Ok(Some(q)),
        (None, Some(h)) => Ok(Some(h)),
        (None, None) => Ok(None),
    }
}

/// 根据显式请求覆盖、`initialize` 的 `clientInfo.name` 与 HTTP `User-Agent` 自动判定工具命名风格。
///
/// Antigravity CLI 1.6.0+（`User-Agent: antigravity-client/1.6.1` / `clientInfo.name: antigravity-client`）
/// 会静默丢弃含 `.` 的 MCP 工具名，因此自动协商为 `ToolNamingStyle::Underscore`；
/// 其余客户端默认保持传统 `ToolNamingStyle::Dot` 以 100% 兼容既有调用方。
pub(super) fn detect_tool_naming_style(
    requested: Option<session::ToolNamingStyle>,
    client_name: Option<&str>,
    headers: &HeaderMap,
) -> session::ToolNamingStyle {
    if let Some(explicit) = requested {
        return explicit;
    }
    if let Some(name) = client_name {
        let lower = name.trim().to_ascii_lowercase();
        if lower.starts_with("antigravity") {
            return session::ToolNamingStyle::Underscore;
        }
    }
    if let Some(ua) = headers
        .get(axum::http::header::USER_AGENT)
        .and_then(|v| v.to_str().ok())
    {
        let lower = ua.trim().to_ascii_lowercase();
        if lower.starts_with("antigravity-client/") || lower.starts_with("antigravity/") {
            return session::ToolNamingStyle::Underscore;
        }
    }
    session::ToolNamingStyle::Dot
}

pub(super) enum McpSessionOutcome {
    Ready {
        issued_session_id: Option<String>,
        active_session_id: Option<String>,
        caller_scope: session::SessionScope,
        caller_profile: session::ToolProfile,
        caller_tool_naming: session::ToolNamingStyle,
    },
    Reject(Response),
}

pub(super) fn profile_escalation_forbidden_response(
    token_profile: session::ToolProfile,
    requested_profile: session::ToolProfile,
) -> Response {
    (
        StatusCode::FORBIDDEN,
        axum::Json(json!({
            "code": "MCP_PROFILE_ESCALATION_FORBIDDEN",
            "error": format!(
                "MCP_PROFILE_ESCALATION_FORBIDDEN: token profile `{}` is not permitted to request profile `{}`",
                token_profile.as_str(),
                requested_profile.as_str()
            ),
            "tokenProfile": token_profile.as_str(),
            "requestedProfile": requested_profile.as_str(),
        })),
    )
        .into_response()
}

/// 联合校验 HTTP 守卫、Profile 语法与 D1 跨档提权上限（`POST /mcp` 与 `DELETE /mcp` 共享）。
pub(super) fn verify_mcp_guards_and_profile(
    state: &ServerState,
    raw_query: Option<&str>,
    headers: &HeaderMap,
    req_id: u64,
) -> Result<(session::ToolProfile, Option<session::ToolProfile>), Box<Response>> {
    let caller_token_profile = verify_mcp_http_guards_traced(state, headers, req_id)?;
    let requested_profile = match resolve_requested_profile(raw_query, headers) {
        Ok(p) => p,
        Err(msg) => {
            log::warn!("[mcp_server] req_id={req_id} outcome=invalid_profile status=400");
            return Err(Box::new(
                (StatusCode::BAD_REQUEST, axum::Json(json!({ "error": msg }))).into_response(),
            ));
        }
    };
    if let Err(forbidden) = caller_token_profile.permits_requested_profile(requested_profile) {
        log::warn!(
            "[mcp_server] req_id={req_id} outcome=profile_escalation_forbidden status=403 token_profile={} requested_profile={}",
            caller_token_profile.as_str(),
            forbidden.as_str()
        );
        return Err(Box::new(profile_escalation_forbidden_response(
            caller_token_profile,
            forbidden,
        )));
    }
    Ok((caller_token_profile, requested_profile))
}

/// 解析 MCP 请求的会话上下文（`initialize` 校验 D1 profile 上限后新建并冻结 profile 与 token 归属；
/// 其余请求按 `Mcp-Session-Id` + `caller_token_profile` 校验，跨 Token 统一返回 404 防存在性预言机）。
pub(super) fn resolve_mcp_session_context(
    state: &ServerState,
    headers: &HeaderMap,
    req: &JsonRpcRequest,
    caller_token_profile: session::ToolProfile,
    requested_profile: Option<session::ToolProfile>,
    requested_tool_naming: Option<session::ToolNamingStyle>,
) -> McpSessionOutcome {
    let effective_profile = match caller_token_profile.permits_requested_profile(requested_profile)
    {
        Ok(profile) => profile,
        Err(forbidden) => {
            return McpSessionOutcome::Reject(profile_escalation_forbidden_response(
                caller_token_profile,
                forbidden,
            ));
        }
    };

    if req.method == "initialize" {
        let client_info = req.params.as_ref().and_then(|p| p.get("clientInfo"));
        let client_name = sanitize_client_info_field(
            client_info
                .and_then(|ci| ci.get("name"))
                .and_then(|v| v.as_str()),
            MAX_CLIENT_INFO_NAME_CHARS,
        );
        let client_version = sanitize_client_info_field(
            client_info
                .and_then(|ci| ci.get("version"))
                .and_then(|v| v.as_str()),
            MAX_CLIENT_INFO_VERSION_CHARS,
        );
        let frozen_profile = effective_profile;
        let frozen_tool_naming =
            detect_tool_naming_style(requested_tool_naming, client_name.as_deref(), headers);
        let new_session_id = state.sessions.create_with_client_profile_token_and_naming(
            state.granted_scope,
            client_name,
            client_version,
            frozen_profile,
            caller_token_profile,
            frozen_tool_naming,
        );
        McpSessionOutcome::Ready {
            issued_session_id: Some(new_session_id.clone()),
            active_session_id: Some(new_session_id),
            caller_scope: state.granted_scope,
            caller_profile: frozen_profile,
            caller_tool_naming: frozen_tool_naming,
        }
    } else {
        let raw_sid = headers.get("mcp-session-id").and_then(|v| v.to_str().ok());
        let id = match raw_sid.map(str::trim).filter(|s| !s.is_empty()) {
            Some(id) => id,
            None => {
                return McpSessionOutcome::Reject(
                    (
                        StatusCode::UNAUTHORIZED,
                        axum::Json(json!({
                            "error": "missing Mcp-Session-Id header; call initialize first"
                        })),
                    )
                        .into_response(),
                );
            }
        };
        // 单次加锁完成过期检查、Token 归属校验（D2）、冻结 profile 校验、活跃刷新与有效 scope 读取；
        // 跨 Token 或 profile 失配时绝不刷新活跃时间。
        match state
            .sessions
            .validate_and_touch(id, caller_token_profile, requested_profile)
        {
            session::ValidateSessionOutcome::Valid {
                scope,
                profile,
                tool_naming,
            } => McpSessionOutcome::Ready {
                issued_session_id: None,
                active_session_id: Some(id.to_string()),
                caller_scope: scope,
                caller_profile: profile,
                caller_tool_naming: requested_tool_naming.unwrap_or(tool_naming),
            },
            session::ValidateSessionOutcome::UnknownOrExpired => McpSessionOutcome::Reject(
                (
                    StatusCode::NOT_FOUND,
                    axum::Json(json!({
                        "error": "unknown or expired Mcp-Session-Id; call initialize again"
                    })),
                )
                    .into_response(),
            ),
            session::ValidateSessionOutcome::ProfileMismatch { frozen } => {
                let requested_str = requested_profile
                    .map(session::ToolProfile::as_str)
                    .unwrap_or("unknown");
                McpSessionOutcome::Reject(
                    (
                        StatusCode::BAD_REQUEST,
                        axum::Json(json!({
                            "error": format!(
                                "MCP tool profile is frozen for this session: requested `{}` does not match session profile `{}`",
                                requested_str,
                                frozen.as_str()
                            )
                        })),
                    )
                        .into_response(),
                )
            }
        }
    }
}

#[cfg(test)]
mod audit_tests {
    use super::*;

    #[test]
    fn aud_o04_audit_line_formats_structured_fields_and_truncates_session_id() {
        let line = format_mcp_audit_line(
            42,
            "tools/call",
            Some("project.list"),
            Some("abcdef0123456789-full-secret-session"),
            "ok",
            17,
        );
        assert!(line.contains("req_id=42"), "{line}");
        assert!(line.contains("method=tools/call"), "{line}");
        assert!(line.contains("tool=project.list"), "{line}");
        assert!(line.contains("session=abcdef01 "), "{line}");
        assert!(!line.contains("full-secret-session"), "{line}");
        assert!(line.contains("outcome=ok"), "{line}");
        assert!(line.contains("duration_ms=17"), "{line}");

        let no_tool = format_mcp_audit_line(43, "initialize", None, None, "ok", 2);
        assert!(no_tool.contains("tool=- session=-"), "{no_tool}");
    }

    #[test]
    fn rate_limiter_auth_success_uses_atomic_fast_path_and_resets_after_failures() {
        let limiter = RateLimiter::default_policy();
        assert!(!limiter.has_auth_failures.load(Ordering::Acquire));

        // 无鉴权失败时，即使持锁调用 record_auth_success 也不阻塞（走原子快路径，不碰 Mutex）。
        {
            let _held = limiter.inner.lock().unwrap();
            limiter.record_auth_success();
        }
        assert!(!limiter.has_auth_failures.load(Ordering::Acquire));

        let now = Instant::now();
        for _ in 0..(AUTH_FAIL_BACKOFF_THRESHOLD - 1) {
            assert_eq!(limiter.record_auth_failure(now), None);
            assert!(limiter.has_auth_failures.load(Ordering::Acquire));
        }
        assert_eq!(
            limiter.record_auth_failure(now),
            Some(AUTH_FAIL_BASE_BACKOFF_SECS)
        );
        assert!(limiter.check_and_record_request(now).is_err());

        limiter.record_auth_success();
        assert!(!limiter.has_auth_failures.load(Ordering::Acquire));
        assert!(limiter.check_and_record_request(now).is_ok());
    }
}

#[cfg(test)]
#[path = "http_guards_w3b_tests.rs"]
mod w3b_tests;
