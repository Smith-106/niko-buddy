// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

//! MCP HTTP 安全守卫、滑动窗口限流与 Profile 解析——自 `mcp_server/mod.rs` 剥离（M9 收敛拆分）。

use std::collections::{HashMap, VecDeque};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use axum::http::{HeaderMap, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use serde_json::json;

use super::auth_diagnostics::{
    now_rfc3339, McpAuthDiagnosticEvent, McpAuthDiagnosticsSnapshot, McpClearBackoffResult,
    MAX_AUTH_DIAGNOSTIC_EVENTS,
};
use super::protocol::JsonRpcRequest;
use super::{auth, session, ServerState};

/// 未鉴权请求滑动窗口限流时长（秒）与窗口内最大请求数（仅约束非法/缺失令牌流量；已通过 Bearer 鉴权的本地客户端不限流）。
pub const RATE_LIMIT_WINDOW_SECS: u64 = 60;
pub const RATE_LIMIT_MAX_REQUESTS: usize = 300;

/// 鉴权连续失败触发退避的阈值与退避时长区间（秒）。
pub const AUTH_FAIL_BACKOFF_THRESHOLD: u32 = 5;
pub const AUTH_FAIL_BASE_BACKOFF_SECS: u64 = 2;
pub const AUTH_FAIL_MAX_BACKOFF_SECS: u64 = 60;

/// 用户触发 Token 轮换后的平滑过渡宽限窗时长（秒）：仅在运行中轮换生效，停服/吊销立即清空。
pub const TOKEN_ROTATION_GRACE_SECS: u64 = 60;

/// 分通道鉴权退避与限流桶常量：
/// - `chan:acp-embedded`：经进程内随机密钥认证的嵌入式 ACP 通道独占隔离桶；
/// - `chan:clipper`：Web Clipper 端点独立桶；
/// - `ext:global`：其余所有外部 MCP 客户端统一归口，阻断 UA 轮换绕过与伪造通道 DoS。
pub(super) const ACP_EMBEDDED_BUCKET: &str = "chan:acp-embedded";
pub(super) const CLIPPER_AUTH_BUCKET: &str = "chan:clipper";
pub(super) const EXTERNAL_GLOBAL_BUCKET: &str = "ext:global";
const MAX_AUTH_FAILURE_BUCKETS: usize = 64;

#[derive(Debug, Clone)]
struct AuthFailureBucket {
    consecutive_failures: u32,
    blocked_until: Option<Instant>,
    last_seen: Instant,
}

struct RateLimiterInner {
    window: Duration,
    max_requests: usize,
    unauth_timestamps: VecDeque<Instant>,
    auth_buckets: HashMap<String, AuthFailureBucket>,
    recent_events: VecDeque<McpAuthDiagnosticEvent>,
}

/// T5 叶子限流器：未鉴权路径滑动窗口限流 + 分桶指数退避（锁绝不跨 `.await` 持有）。
///
/// 关键可靠性与安全不变量：
/// - **已通过常时间 244-bit Bearer 鉴权的本地回环客户端零限流**：无论多进程 `agy.exe` 并发成对拉起多少
///   `niko-buddy-writer` / `niko-buddy-reviewer` 或嵌入式 ACP 请求，均直接放行、永不返回 429；
/// - 滑动窗口与鉴权失败指数退避（`blocked_until`）仅约束**未认证/非法令牌流量（`unauth`）**，
///   防止本地异常进程暴力枚举 Bearer Token，且绝不连坐合法客户端；
/// - 合法 Bearer 鉴权放行后立即清空当前通道桶与 `ext:global` 的活跃失败退避桶（Issue #89 / #113），
///   避免启动竞态或历史过期令牌的 401 突发残留退避持续阻塞正常客户端；
/// - 外部进程伪造 `X-Niko-Client-Channel: acp-embedded` 或轮换 `User-Agent` 仍统一归口 `ext:global`，
///   无法 DoS B2 或绕过 5 次失败 429 锁定；
/// - 通过 `has_auth_failures` 原子标记，健康稳态下的退避检查与成功清理均为 O(1) 无锁快路径。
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
                unauth_timestamps: VecDeque::new(),
                auth_buckets: HashMap::new(),
                recent_events: VecDeque::with_capacity(MAX_AUTH_DIAGNOSTIC_EVENTS),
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

    fn check_sliding_window(
        queue: &mut VecDeque<Instant>,
        window: Duration,
        max_requests: usize,
        now: Instant,
    ) -> Result<(), u64> {
        while let Some(&front) = queue.front() {
            if now.saturating_duration_since(front) >= window {
                queue.pop_front();
            } else {
                break;
            }
        }
        if queue.len() >= max_requests {
            let retry = queue
                .front()
                .map(|oldest| {
                    window
                        .saturating_sub(now.saturating_duration_since(*oldest))
                        .as_secs()
                        .max(1)
                })
                .unwrap_or(1);
            return Err(retry);
        }
        queue.push_back(now);
        Ok(())
    }

    /// 未鉴权/非法令牌请求的滑动窗口限流（仅作用于鉴权失败流量，阻断暴力试探洪泛）。
    pub(super) fn check_unauthenticated_request(&self, now: Instant) -> Result<(), u64> {
        let mut inner = crate::err_ctx::lock_recover(&self.inner);
        let window = inner.window;
        let max_requests = inner.max_requests;
        Self::check_sliding_window(&mut inner.unauth_timestamps, window, max_requests, now)
    }

    /// 检查指定分桶当前是否处于鉴权失败指数退避冷却窗内（仅对非法/缺失令牌调用）。
    pub(super) fn check_auth_backoff_for_bucket(
        &self,
        bucket_key: &str,
        now: Instant,
    ) -> Result<(), u64> {
        if !self.has_auth_failures.load(Ordering::Acquire) {
            return Ok(());
        }
        let mut inner = crate::err_ctx::lock_recover(&self.inner);
        if let Some(bucket) = inner.auth_buckets.get_mut(bucket_key) {
            if let Some(until) = bucket.blocked_until {
                if now < until {
                    return Err(until.saturating_duration_since(now).as_secs().max(1));
                }
                bucket.blocked_until = None;
            }
        }
        Ok(())
    }

    pub(super) fn record_auth_failure_for_bucket(
        &self,
        bucket_key: &str,
        now: Instant,
    ) -> Option<u64> {
        let mut inner = crate::err_ctx::lock_recover(&self.inner);
        let stale_cutoff = Duration::from_secs(AUTH_FAIL_MAX_BACKOFF_SECS * 2);
        if !inner.auth_buckets.contains_key(bucket_key)
            && inner.auth_buckets.len() >= MAX_AUTH_FAILURE_BUCKETS
        {
            // 先清理已过期的旧桶；若仍满则淘汰最久未见的桶。
            inner.auth_buckets.retain(|_, b| {
                b.blocked_until.is_some_and(|u| now < u)
                    || now.saturating_duration_since(b.last_seen) < stale_cutoff
            });
            if inner.auth_buckets.len() >= MAX_AUTH_FAILURE_BUCKETS {
                if let Some(oldest_key) = inner
                    .auth_buckets
                    .iter()
                    .min_by_key(|(_, b)| b.last_seen)
                    .map(|(k, _)| k.clone())
                {
                    inner.auth_buckets.remove(&oldest_key);
                }
            }
        }
        let bucket = inner
            .auth_buckets
            .entry(bucket_key.to_string())
            .or_insert_with(|| AuthFailureBucket {
                consecutive_failures: 0,
                blocked_until: None,
                last_seen: now,
            });
        // 超过静默衰变窗（2×最大退避 = 120s）且冷却已结束后自然归零，避免历史偶发失败永久停留 60s。
        if bucket.blocked_until.is_none_or(|u| now >= u)
            && now.saturating_duration_since(bucket.last_seen) >= stale_cutoff
        {
            bucket.consecutive_failures = 0;
            bucket.blocked_until = None;
        }
        bucket.last_seen = now;
        bucket.consecutive_failures = bucket.consecutive_failures.saturating_add(1);
        self.has_auth_failures.store(true, Ordering::Release);
        if bucket.consecutive_failures >= AUTH_FAIL_BACKOFF_THRESHOLD {
            let shift = (bucket.consecutive_failures - AUTH_FAIL_BACKOFF_THRESHOLD).min(5);
            let backoff_secs =
                (AUTH_FAIL_BASE_BACKOFF_SECS << shift).min(AUTH_FAIL_MAX_BACKOFF_SECS);
            bucket.blocked_until = Some(now + Duration::from_secs(backoff_secs));
            return Some(backoff_secs);
        }
        None
    }

    pub(super) fn record_auth_success_for_bucket(&self, bucket_key: &str) {
        if !self.has_auth_failures.load(Ordering::Acquire) {
            return;
        }
        let mut inner = crate::err_ctx::lock_recover(&self.inner);
        inner.auth_buckets.remove(bucket_key);
        if inner.auth_buckets.is_empty() {
            self.has_auth_failures.store(false, Ordering::Release);
        }
    }

    /// 记录一条已脱敏的 401/403/429 诊断事件（严格截断至最近 20 条，绝不存储明文 Token）。
    pub(super) fn record_auth_event(
        &self,
        status: u16,
        outcome: &str,
        bucket: &str,
        token_fp: &str,
        ua: &str,
        retry_after_secs: u64,
    ) {
        let mut inner = crate::err_ctx::lock_recover(&self.inner);
        if inner.recent_events.len() >= MAX_AUTH_DIAGNOSTIC_EVENTS {
            inner.recent_events.pop_front();
        }
        inner.recent_events.push_back(McpAuthDiagnosticEvent {
            timestamp: now_rfc3339(),
            status,
            outcome: outcome.to_string(),
            bucket: bucket.to_string(),
            token_fingerprint: token_fp.to_string(),
            user_agent: ua.to_string(),
            retry_after_secs,
        });
    }

    /// 构造供 UI 展示的拒登/退避诊断快照（最新记录在前）。
    pub(super) fn diagnostics_snapshot(&self, now: Instant) -> McpAuthDiagnosticsSnapshot {
        let inner = crate::err_ctx::lock_recover(&self.inner);
        let mut active_buckets = 0usize;
        let mut max_retry = 0u64;
        for bucket in inner.auth_buckets.values() {
            if let Some(until) = bucket.blocked_until {
                if now < until {
                    active_buckets += 1;
                    max_retry =
                        max_retry.max(until.saturating_duration_since(now).as_secs().max(1));
                }
            }
        }
        let events: Vec<McpAuthDiagnosticEvent> =
            inner.recent_events.iter().rev().cloned().collect();
        let last_rejected_reason = events
            .first()
            .map(|ev| format!("{} {}", ev.status, ev.outcome));
        McpAuthDiagnosticsSnapshot {
            active_backoff_buckets: active_buckets,
            max_retry_after_secs: max_retry,
            active_session_count: 0,
            last_rejected_reason,
            events,
        }
    }

    /// 清空全部退避桶、未鉴权窗口与诊断历史，供用户在修复客户端 Token 后立即恢复连接。
    pub(super) fn clear_auth_backoffs(&self) -> McpClearBackoffResult {
        let mut inner = crate::err_ctx::lock_recover(&self.inner);
        let cleared_buckets = inner.auth_buckets.len();
        let cleared_events = inner.recent_events.len();
        inner.auth_buckets.clear();
        inner.unauth_timestamps.clear();
        inner.recent_events.clear();
        self.has_auth_failures.store(false, Ordering::Release);
        McpClearBackoffResult {
            cleared_buckets,
            cleared_events,
        }
    }
}

/// 为当前 HTTP 请求派生经进程内随机密钥认证的限流隔离桶键：
/// - 仅当 `X-Niko-Client-Channel: acp-embedded` 且 `X-Niko-Channel-Secret` 与进程内随机密钥经定长 SHA-256 常量时间一致时，
///   才归入独占的 `chan:acp-embedded`（含独立 300 req/60s 窗口与独立退避状态）；
/// - 其余所有外部客户端（含伪造通道头或轮换 `User-Agent` 的客户端）一律归入统一 `ext:global` 桶，
///   同时消除「外部伪造头 DoS B2」与「UA 轮换绕过 5 次失败锁定」两类红队风险。
pub(super) fn resolve_auth_bucket_key_with_secret(
    headers: &HeaderMap,
    expected_secret: &str,
) -> String {
    if !expected_secret.is_empty() {
        let is_acp_channel = headers
            .get("x-niko-client-channel")
            .and_then(|v| v.to_str().ok())
            .is_some_and(|v| v.trim() == "acp-embedded");
        if is_acp_channel {
            if let Some(provided) = headers
                .get("x-niko-channel-secret")
                .and_then(|v| v.to_str().ok())
                .map(str::trim)
            {
                if auth::tokens_match(provided, expected_secret) {
                    return ACP_EMBEDDED_BUCKET.to_string();
                }
            }
        }
    }
    EXTERNAL_GLOBAL_BUCKET.to_string()
}

/// 兼容旧签名的默认测试辅助（无进程密钥时一律归入 `ext:global`，fail-closed 不信任未认证头）。
#[cfg(test)]
pub(super) fn resolve_auth_bucket_key(headers: &HeaderMap) -> String {
    resolve_auth_bucket_key_with_secret(headers, "")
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

const MAX_AUDIT_TOKEN_CHARS: usize = 128;
const MAX_AUDIT_UA_CHARS: usize = 48;

pub(super) fn sanitize_audit_token(raw: &str) -> String {
    let mut out = String::new();
    for ch in raw.chars().take(MAX_AUDIT_TOKEN_CHARS) {
        if ch.is_control() || ch.is_whitespace() {
            out.push('_');
        } else {
            out.push(ch);
        }
    }
    if out.is_empty() {
        "-".to_string()
    } else {
        out
    }
}

/// 计算被拒 Bearer Token 的 8 位 SHA-256 指纹前缀（用于日志排查过期客户端配置，绝不记录明文）。
pub(super) fn rejected_bearer_fingerprint(auth_header: Option<&str>) -> String {
    let Some(raw_token) = auth::parse_bearer(auth_header) else {
        return "-".to_string();
    };
    super::writes::sha256_hex(raw_token.as_bytes())
        .chars()
        .take(8)
        .collect()
}

/// 清洗并截断 HTTP `User-Agent` 供鉴权失败审计日志识别异常来源客户端。
pub(super) fn audit_user_agent(headers: &HeaderMap) -> String {
    let Some(raw) = headers
        .get(axum::http::header::USER_AGENT)
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .filter(|s| !s.is_empty())
    else {
        return "-".to_string();
    };
    raw.chars()
        .take(MAX_AUDIT_UA_CHARS)
        .map(|ch| {
            if ch.is_control() || ch.is_whitespace() {
                '_'
            } else {
                ch
            }
        })
        .collect()
}

pub(super) fn format_mcp_audit_line(
    req_id: u64,
    method: &str,
    tool: Option<&str>,
    session_id: Option<&str>,
    outcome: &str,
    duration_ms: u128,
) -> String {
    let method_tag = sanitize_audit_token(method);
    let tool_tag = tool
        .filter(|t| !t.is_empty())
        .map(sanitize_audit_token)
        .unwrap_or_else(|| "-".to_string());
    let sid_tag = mask_session_id_prefix(session_id);
    format!(
        "[mcp_server] req_id={req_id} method={method_tag} tool={tool_tag} session={sid_tag} outcome={outcome} duration_ms={duration_ms}"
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

/// 已通过 HTTP 安全与鉴权闸门的身份与轮换宽限信息。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) struct VerifiedAuth {
    pub token_profile: session::ToolProfile,
    pub used_grace_token: bool,
    pub grace_remaining_secs: Option<u64>,
}

/// 构造带结构化诊断码与脱敏 8 位服务端指纹前缀的 401 JSON 响应（Issue #89；保留既有 `error` 文案向后兼容，绝不泄露明文 Token）。
fn unauthorized_bearer_response(
    state: &ServerState,
    raw_query: Option<&str>,
    headers: &HeaderMap,
    code: &str,
) -> Response {
    let target_profile = resolve_requested_profile(raw_query, headers).ok().flatten();
    let server_fp_prefix = state.server_token_fingerprint_prefix(target_profile);
    (
        StatusCode::UNAUTHORIZED,
        axum::Json(json!({
            "error": "missing or invalid bearer token",
            "code": code,
            "serverTokenFingerprintPrefix": server_fp_prefix,
        })),
    )
        .into_response()
}

/// 共享 HTTP 安全与鉴权闸门（`POST /mcp` 与 `DELETE /mcp` 同源复用，零绕过）：
/// 依次校验 Host（DNS Rebinding）、Origin（CSRF）、分通道限流/退避与 4 档 per-profile Bearer Token
/// （含运行中轮换 60s 平滑宽限窗）。
/// 通过时返回 [`VerifiedAuth`]；
/// AUD-O04：所有拒绝与鉴权失败均写入结构化 `log::warn!`，绝不记录 Bearer Token 原文。
#[cfg(test)]
pub(super) fn verify_mcp_http_guards_traced(
    state: &ServerState,
    headers: &HeaderMap,
    req_id: u64,
) -> Result<VerifiedAuth, Box<Response>> {
    verify_mcp_http_guards_traced_with_query(state, None, headers, req_id)
}

pub(super) fn verify_mcp_http_guards_traced_with_query(
    state: &ServerState,
    raw_query: Option<&str>,
    headers: &HeaderMap,
    req_id: u64,
) -> Result<VerifiedAuth, Box<Response>> {
    if !is_allowed_host(headers, state.port) {
        state.rate_limiter.record_auth_event(
            403,
            "reject_host",
            EXTERNAL_GLOBAL_BUCKET,
            "-",
            &audit_user_agent(headers),
            0,
        );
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
        state.rate_limiter.record_auth_event(
            403,
            "reject_origin",
            EXTERNAL_GLOBAL_BUCKET,
            "-",
            &audit_user_agent(headers),
            0,
        );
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
    let bucket_key = resolve_auth_bucket_key_with_secret(headers, &state.embedded_channel_secret);

    if state.revoked.load(std::sync::atomic::Ordering::Acquire) {
        let ah = headers
            .get(axum::http::header::AUTHORIZATION)
            .and_then(|v| v.to_str().ok());
        state.rate_limiter.record_auth_event(
            401,
            "auth_revoked",
            &bucket_key,
            &rejected_bearer_fingerprint(ah),
            &audit_user_agent(headers),
            0,
        );
        log::warn!("[mcp_server] req_id={req_id} outcome=auth_revoked status=401");
        return Err(Box::new(unauthorized_bearer_response(
            state,
            raw_query,
            headers,
            "TOKEN_REVOKED",
        )));
    }

    let auth_header = headers
        .get(axum::http::header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok());

    // 先做常时间 Bearer 鉴权：已持有合法 244-bit 令牌的本地回环客户端直接无限制放行，
    // 并立即清除当前通道桶与 `ext:global` 的活跃失败退避桶（Issue #89 / #113），
    // 确保历史过期令牌 401 突发不会残留退避状态继续阻塞后续正常客户端。
    if let Some(verified) = state.authenticate_bearer(auth_header, now) {
        state
            .rate_limiter
            .record_auth_success_for_bucket(&bucket_key);
        if bucket_key != EXTERNAL_GLOBAL_BUCKET {
            state
                .rate_limiter
                .record_auth_success_for_bucket(EXTERNAL_GLOBAL_BUCKET);
        }
        if verified.used_grace_token {
            log::info!(
                "[mcp_server] req_id={req_id} outcome=auth_grace_token remaining_secs={}",
                verified.grace_remaining_secs.unwrap_or(1)
            );
        }
        return Ok(verified);
    }

    Err(handle_unauthenticated_mcp_request(
        state,
        raw_query,
        headers,
        auth_header,
        &bucket_key,
        now,
        req_id,
    ))
}

fn handle_unauthenticated_mcp_request(
    state: &ServerState,
    raw_query: Option<&str>,
    headers: &HeaderMap,
    auth_header: Option<&str>,
    bucket_key: &str,
    now: Instant,
    req_id: u64,
) -> Box<Response> {
    let token_fp = rejected_bearer_fingerprint(auth_header);
    let ua = audit_user_agent(headers);
    if let Err(retry_after) = state.rate_limiter.check_unauthenticated_request(now) {
        state.rate_limiter.record_auth_event(
            429,
            "rate_limited",
            bucket_key,
            &token_fp,
            &ua,
            retry_after,
        );
        log::warn!(
            "[mcp_server] req_id={req_id} outcome=rate_limited status=429 scope=unauth retry_after={retry_after} token_fp={token_fp} ua={ua}"
        );
        return Box::new(rate_limited_response("rate limit exceeded", retry_after));
    }
    if let Err(retry_after) = state
        .rate_limiter
        .check_auth_backoff_for_bucket(bucket_key, now)
    {
        state.rate_limiter.record_auth_event(
            429,
            "auth_backoff",
            bucket_key,
            &token_fp,
            &ua,
            retry_after,
        );
        log::warn!(
            "[mcp_server] req_id={req_id} outcome=auth_backoff status=429 active=true retry_after={retry_after} token_fp={token_fp} ua={ua}"
        );
        return Box::new(rate_limited_response(
            "too many authentication failures",
            retry_after,
        ));
    }
    if let Some(retry_after) = state
        .rate_limiter
        .record_auth_failure_for_bucket(bucket_key, now)
    {
        state.rate_limiter.record_auth_event(
            429,
            "auth_backoff",
            bucket_key,
            &token_fp,
            &ua,
            retry_after,
        );
        log::warn!(
            "[mcp_server] req_id={req_id} outcome=auth_backoff status=429 active=false retry_after={retry_after} token_fp={token_fp} ua={ua}"
        );
        return Box::new(rate_limited_response(
            "too many authentication failures",
            retry_after,
        ));
    }
    let code = if auth_header.is_none_or(|raw| raw.trim().is_empty()) {
        "AUTH_HEADER_MISSING"
    } else if state.matches_revoked_token(auth_header) {
        "TOKEN_REVOKED"
    } else {
        "TOKEN_MISMATCH"
    };
    state
        .rate_limiter
        .record_auth_event(401, "auth_failed", bucket_key, &token_fp, &ua, 0);
    log::warn!(
        "[mcp_server] req_id={req_id} outcome=auth_failed status=401 code={code} auth_header_present={} token_fp={token_fp} ua={ua}",
        auth_header.is_some()
    );
    Box::new(unauthorized_bearer_response(
        state, raw_query, headers, code,
    ))
}

pub(super) const MAX_CLIENT_INFO_NAME_CHARS: usize = 128;
pub(super) const MAX_CLIENT_INFO_VERSION_CHARS: usize = 64;

pub(super) use super::http_negotiation::{
    detect_tool_naming_style, resolve_requested_exposure_mode, resolve_requested_profile,
    resolve_requested_tool_naming, sanitize_client_info_field,
};

pub(super) enum McpSessionOutcome {
    Ready {
        issued_session_id: Option<String>,
        active_session_id: Option<String>,
        caller_scope: session::SessionScope,
        caller_profile: session::ToolProfile,
        caller_tool_naming: session::ToolNamingStyle,
        caller_exposure_mode: session::ToolExposureMode,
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
) -> Result<(VerifiedAuth, Option<session::ToolProfile>), Box<Response>> {
    let verified_auth =
        verify_mcp_http_guards_traced_with_query(state, raw_query, headers, req_id)?;
    let caller_token_profile = verified_auth.token_profile;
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
        let ah = headers
            .get(axum::http::header::AUTHORIZATION)
            .and_then(|v| v.to_str().ok());
        state.rate_limiter.record_auth_event(
            403,
            "profile_escalation_forbidden",
            EXTERNAL_GLOBAL_BUCKET,
            &rejected_bearer_fingerprint(ah),
            &audit_user_agent(headers),
            0,
        );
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
    Ok((verified_auth, requested_profile))
}

#[cfg(test)]
pub(super) use super::session_persistence::resolve_mcp_session_context;
pub(super) use super::session_persistence::{
    handle_unknown_or_expired_session, is_strict_session_requested,
};

/// 解析 MCP 请求的会话上下文（支持本地回环重启后携带有效当前 Bearer Token 的透明会话重水，Issue #54）。
#[allow(clippy::too_many_arguments)]
pub(super) fn resolve_mcp_session_context_with_options(
    state: &ServerState,
    headers: &HeaderMap,
    req: &JsonRpcRequest,
    caller_token_profile: session::ToolProfile,
    requested_profile: Option<session::ToolProfile>,
    requested_tool_naming: Option<session::ToolNamingStyle>,
    requested_exposure_mode: Option<session::ToolExposureMode>,
    used_grace_token: bool,
    strict_session: bool,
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
        let frozen_exposure_mode =
            requested_exposure_mode.unwrap_or(session::ToolExposureMode::Full);
        let active_scope = state.current_granted_scope();
        let new_session_id = state
            .sessions
            .create_with_client_profile_token_naming_and_mode(
                active_scope,
                client_name,
                client_version,
                frozen_profile,
                caller_token_profile,
                frozen_tool_naming,
                frozen_exposure_mode,
            );
        McpSessionOutcome::Ready {
            issued_session_id: Some(new_session_id.clone()),
            active_session_id: Some(new_session_id),
            caller_scope: active_scope,
            caller_profile: frozen_profile,
            caller_tool_naming: frozen_tool_naming,
            caller_exposure_mode: frozen_exposure_mode,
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
                exposure_mode,
            } => McpSessionOutcome::Ready {
                issued_session_id: None,
                active_session_id: Some(id.to_string()),
                caller_scope: scope,
                caller_profile: profile,
                caller_tool_naming: requested_tool_naming.unwrap_or(tool_naming),
                caller_exposure_mode: requested_exposure_mode.unwrap_or(exposure_mode),
            },
            session::ValidateSessionOutcome::UnknownOrExpired => handle_unknown_or_expired_session(
                state,
                headers,
                id,
                effective_profile,
                caller_token_profile,
                requested_tool_naming,
                requested_exposure_mode,
                used_grace_token,
                strict_session,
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

        let now = Instant::now();
        // 无鉴权失败时，即使持锁调用 check_auth_backoff / record_auth_success 也不阻塞（走原子快路径，不碰 Mutex）。
        {
            let _held = limiter.inner.lock().unwrap();
            assert!(limiter
                .check_auth_backoff_for_bucket(ACP_EMBEDDED_BUCKET, now)
                .is_ok());
            limiter.record_auth_success_for_bucket(ACP_EMBEDDED_BUCKET);
        }
        assert!(!limiter.has_auth_failures.load(Ordering::Acquire));

        for _ in 0..(AUTH_FAIL_BACKOFF_THRESHOLD - 1) {
            assert_eq!(
                limiter.record_auth_failure_for_bucket(ACP_EMBEDDED_BUCKET, now),
                None
            );
            assert!(limiter.has_auth_failures.load(Ordering::Acquire));
        }
        assert_eq!(
            limiter.record_auth_failure_for_bucket(ACP_EMBEDDED_BUCKET, now),
            Some(AUTH_FAIL_BASE_BACKOFF_SECS)
        );
        assert!(limiter
            .check_auth_backoff_for_bucket(ACP_EMBEDDED_BUCKET, now)
            .is_err());

        limiter.record_auth_success_for_bucket(ACP_EMBEDDED_BUCKET);
        assert!(!limiter.has_auth_failures.load(Ordering::Acquire));
        assert!(limiter
            .check_auth_backoff_for_bucket(ACP_EMBEDDED_BUCKET, now)
            .is_ok());
    }

    #[test]
    fn audit_helpers_fingerprint_bearer_without_leaking_secret_and_sanitize_ua() {
        assert_eq!(rejected_bearer_fingerprint(None), "-");
        assert_eq!(rejected_bearer_fingerprint(Some("Basic abc")), "-");
        let raw_secret = "super-secret-stale-token-9999";
        let fp = rejected_bearer_fingerprint(Some(&format!("Bearer {raw_secret}")));
        assert_eq!(fp.len(), 8);
        assert!(fp.chars().all(|c| c.is_ascii_hexdigit()));
        assert!(!fp.contains("secret"));

        let mut headers = HeaderMap::new();
        assert_eq!(audit_user_agent(&headers), "-");
        headers.insert(
            axum::http::header::USER_AGENT,
            HeaderValue::from_static("  antigravity-client/1.6.1 extra\tinfo  "),
        );
        assert_eq!(
            audit_user_agent(&headers),
            "antigravity-client/1.6.1_extra_info"
        );
    }

    #[test]
    fn valid_bearer_auth_clears_caller_and_external_global_backoff_buckets() {
        use std::sync::Arc;

        let state = ServerState {
            tokens: auth::ProfileTokens {
                writer_sub: "valid-writer-token-issue113".to_string(),
                reviewer: "valid-reviewer-token-issue113".to_string(),
                architect: "valid-architect-token-issue113".to_string(),
                full_legacy: "valid-legacy-token-issue113".to_string(),
            },
            port: 45871,
            registry: Arc::new(crate::mcp_server::tools::build_registry()),
            ctx: Arc::new(crate::mcp_server::tools::ToolContext::for_test()),
            sessions: Arc::new(session::SessionRegistry::new()),
            trusted_workspaces: Arc::new(
                crate::mcp_server::trusted_workspaces::TrustedWorkspacesStore::in_memory(),
            ),
            granted_scope: session::SessionScope::Project,
            previous_tokens: None,
            live_tokens: std::sync::RwLock::new(None),
            embedded_channel_secret: "acp-secret-113".to_string(),
            revoked: AtomicBool::new(false),
            rate_limiter: RateLimiter::default_policy(),
        };

        let now = Instant::now();
        // 同时让 ACP 桶与 ext:global 桶进入退避冷却
        for _ in 0..AUTH_FAIL_BACKOFF_THRESHOLD {
            let _ = state
                .rate_limiter
                .record_auth_failure_for_bucket(ACP_EMBEDDED_BUCKET, now);
            let _ = state
                .rate_limiter
                .record_auth_failure_for_bucket(EXTERNAL_GLOBAL_BUCKET, now);
        }
        assert!(state
            .rate_limiter
            .check_auth_backoff_for_bucket(ACP_EMBEDDED_BUCKET, now)
            .is_err());
        assert!(state
            .rate_limiter
            .check_auth_backoff_for_bucket(EXTERNAL_GLOBAL_BUCKET, now)
            .is_err());

        // 1) 通过嵌入式 ACP 通道合法 Bearer 鉴权后，自身桶与 ext:global 均应立即清空
        let mut acp_headers = HeaderMap::new();
        acp_headers.insert(
            axum::http::header::HOST,
            HeaderValue::from_static("127.0.0.1:45871"),
        );
        acp_headers.insert(
            axum::http::header::AUTHORIZATION,
            HeaderValue::from_static("Bearer valid-writer-token-issue113"),
        );
        acp_headers.insert(
            "x-niko-client-channel",
            HeaderValue::from_static("acp-embedded"),
        );
        acp_headers.insert(
            "x-niko-channel-secret",
            HeaderValue::from_static("acp-secret-113"),
        );
        assert!(verify_mcp_http_guards_traced(&state, &acp_headers, 1).is_ok());
        assert!(state
            .rate_limiter
            .check_auth_backoff_for_bucket(ACP_EMBEDDED_BUCKET, now)
            .is_ok());
        assert!(state
            .rate_limiter
            .check_auth_backoff_for_bucket(EXTERNAL_GLOBAL_BUCKET, now)
            .is_ok());
        assert_eq!(
            state
                .rate_limiter
                .diagnostics_snapshot(now)
                .active_backoff_buckets,
            0
        );

        // 2) 再次触发 ext:global 退避后，普通外部客户端合法 Bearer 鉴权也必须清空 ext:global
        for _ in 0..AUTH_FAIL_BACKOFF_THRESHOLD {
            let _ = state
                .rate_limiter
                .record_auth_failure_for_bucket(EXTERNAL_GLOBAL_BUCKET, now);
        }
        assert!(state
            .rate_limiter
            .check_auth_backoff_for_bucket(EXTERNAL_GLOBAL_BUCKET, now)
            .is_err());
        let mut ext_headers = HeaderMap::new();
        ext_headers.insert(
            axum::http::header::HOST,
            HeaderValue::from_static("127.0.0.1:45871"),
        );
        ext_headers.insert(
            axum::http::header::AUTHORIZATION,
            HeaderValue::from_static("Bearer valid-reviewer-token-issue113"),
        );
        assert!(verify_mcp_http_guards_traced(&state, &ext_headers, 2).is_ok());
        assert!(state
            .rate_limiter
            .check_auth_backoff_for_bucket(EXTERNAL_GLOBAL_BUCKET, now)
            .is_ok());
        assert_eq!(
            state
                .rate_limiter
                .diagnostics_snapshot(now)
                .active_backoff_buckets,
            0
        );
    }
}

#[cfg(test)]
#[path = "http_guards_w3b_tests.rs"]
mod w3b_tests;
