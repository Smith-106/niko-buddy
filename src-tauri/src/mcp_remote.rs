//! 远程 MCP 传输（F-005）：显式 opt-in + 鉴权 + **先审后入库**。
//!
//! 分工（诚实边界）：
//! * 本模块负责：传输模式门禁、会话建立计划、远程请求计划、审计门（`AuditBlocked`）。
//! * 真正发起 HTTP 的部分在 `api` 子模块（`reqwest`），只做「按计划发送」这一件事。
//! * 审计器是前端模块（`prompt-injection-auditor` / `rag-trust-audit`）。因此
//!   Rust 侧只强制执行**结论**：`ingest_remote_payload` 在没有 `Allow` 结论时
//!   一律 `AuditBlocked` 且不写任何字节（C6）。
//!
//! 鉴权：仅 `Authorization: Bearer <token>`；token 从 OS 凭据库读取
//! （`credential_vault`，键 `mcp:<server_id>`），**禁止**落盘到项目数据区。
//! OAuth 授权码流程列为后续分期，本模块不实现。

use std::collections::HashMap;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};
use std::path::Path;
#[cfg(test)]
use std::path::PathBuf;
use std::sync::Mutex;

use serde::{Deserialize, Serialize};

use crate::credential_vault::vault_get_secret;
use crate::mcp_transport::{self, EffectiveTransportPolicy, TransportConfig};

/// MCP Streamable HTTP 协议版本头默认值（MCP 2025-06-18）。
pub const MCP_PROTOCOL_VERSION: &str = "2025-06-18";
/// 远程请求默认超时（毫秒，与 TS `DEFAULT_JSON_RPC_TIMEOUT_MS` / Rust stdio 统一为 90_000；DEF-053/054）。
pub const REMOTE_TIMEOUT_MS: u64 = 90_000;
/// 远程请求最大超时（毫秒，与 Rust stdio 与 TS `MAX_MCP_TIMEOUT_MS` 统一为 300_000；DEF-053）。
pub const MAX_REMOTE_TIMEOUT_MS: u64 = 300_000;
/// 单次远程响应体上限（字节）——超过即拒绝，避免把巨量内容当上下文。
pub const MAX_RESPONSE_BYTES: usize = 4 * 1024 * 1024;

pub fn clamp_remote_timeout_ms(timeout_ms: Option<u64>) -> u64 {
    timeout_ms
        .unwrap_or(REMOTE_TIMEOUT_MS)
        .clamp(1, MAX_REMOTE_TIMEOUT_MS)
}

fn default_protocol_version() -> String {
    MCP_PROTOCOL_VERSION.to_string()
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub enum McpError {
    /// 传输模式不支持（例如 sse 在本期实现范围内的限制）。
    TransportUnsupported(String),
    /// 未 opt-in 或会话不存在。
    NotConnected(String),
    /// 审计未放行 → 拒绝入库（C6）。
    AuditBlocked(String),
    /// 传输层失败。
    Transport(String),
    /// 凭据读取失败。
    Vault(String),
}

impl std::fmt::Display for McpError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            McpError::TransportUnsupported(m) => write!(f, "MCP_TRANSPORT_UNSUPPORTED: {m}"),
            McpError::NotConnected(m) => write!(f, "MCP_NOT_CONNECTED: {m}"),
            McpError::AuditBlocked(m) => write!(f, "MCP_AUDIT_BLOCKED: {m}"),
            McpError::Transport(m) => write!(f, "MCP_TRANSPORT: {m}"),
            McpError::Vault(m) => write!(f, "MCP_VAULT: {m}"),
        }
    }
}

impl std::error::Error for McpError {}

/// 传输模式设置（薄转发到注册表；命令层与注册表共用同一入口）。
pub fn mcp_transport_set_mode(
    project_root: &Path,
    transport: &str,
    allow_http: bool,
) -> Result<TransportConfig, McpError> {
    mcp_transport::set_mode(project_root, transport, allow_http).map_err(McpError::Transport)
}

pub fn mcp_transport_set_mode_with_policy(
    project_root: &Path,
    transport: &str,
    allow_http: bool,
    allow_loopback: bool,
    allow_plaintext_http: bool,
) -> Result<TransportConfig, McpError> {
    mcp_transport::set_mode_with_policy(
        project_root,
        transport,
        allow_http,
        allow_loopback,
        allow_plaintext_http,
    )
    .map_err(McpError::Transport)
}

/// 写入或清除单服务传输覆写；若包含非空 `endpoint`，按有效策略预先执行 SSRF/安全门校验。
pub fn mcp_transport_set_server_override_checked(
    project_root: &Path,
    server_id: &str,
    override_cfg: Option<mcp_transport::ServerTransportOverride>,
) -> Result<TransportConfig, McpError> {
    if let Some(ref ov) = override_cfg {
        if let Some(raw_ep) = ov
            .endpoint
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            let current = mcp_transport::load_config(project_root);
            let allow_loopback = ov.allow_loopback.unwrap_or(current.allow_loopback);
            let allow_plaintext_http = ov
                .allow_plaintext_http
                .unwrap_or(current.allow_plaintext_http);
            validate_remote_endpoint_with_policy(raw_ep, allow_loopback, allow_plaintext_http)?;
        }
    }
    mcp_transport::set_server_override(project_root, server_id, override_cfg)
        .map_err(McpError::Transport)
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RemoteSession {
    pub server_id: String,
    pub transport: String,
    pub endpoint: String,
    /// 是否持有 bearer 凭据（**不返回凭据本身**）。
    pub credential_present: bool,
    /// 会话建立时是否已完成 opt-in。
    pub opt_in: bool,
    #[serde(default)]
    pub allow_loopback: bool,
    #[serde(default)]
    pub allow_plaintext_http: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub protocol_version: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub message_endpoint: Option<String>,
}

/// 远程请求计划：把「能否发」与「怎么发」分开，前者可同步单测。
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RemoteRequestPlan {
    pub server_id: String,
    pub transport: String,
    pub endpoint: String,
    pub timeout_ms: u64,
    pub max_response_bytes: usize,
    pub body: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project_key: Option<String>,
    #[serde(default)]
    pub allow_loopback: bool,
    #[serde(default)]
    pub allow_plaintext_http: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
    #[serde(default = "default_protocol_version")]
    pub protocol_version: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub message_endpoint: Option<String>,
}

impl Default for RemoteRequestPlan {
    fn default() -> Self {
        Self {
            server_id: String::new(),
            transport: "http".to_string(),
            endpoint: String::new(),
            timeout_ms: REMOTE_TIMEOUT_MS,
            max_response_bytes: MAX_RESPONSE_BYTES,
            body: String::new(),
            project_key: None,
            allow_loopback: false,
            allow_plaintext_http: false,
            session_id: None,
            protocol_version: default_protocol_version(),
            message_endpoint: None,
        }
    }
}

/// 远程取回的载荷。**必须**先过审计才允许入库。
// 四-6：读侧加法兼容 camel（serverId/auditPending），主名 snake 不变——
// 当前线协议为 Rust→TS 单向（remote-transport.ts 以 snake 镜像），零写变更。
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RemotePayload {
    #[serde(alias = "serverId")]
    pub server_id: String,
    pub transport: String,
    pub body: String,
    /// 恒为 true：提示调用方「未经审计不得入库」。
    #[serde(alias = "auditPending")]
    pub audit_pending: bool,
    /// 审计放行后由调用方置为 false 的来源标记。
    pub origin: String,
}

/// 审计结论（由前端审计器给出）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AuditVerdict {
    Allow,
    Block,
    Review,
}

impl AuditVerdict {
    pub fn parse(value: &str) -> Result<AuditVerdict, McpError> {
        match value.trim().to_ascii_lowercase().as_str() {
            "allow" => Ok(AuditVerdict::Allow),
            "block" => Ok(AuditVerdict::Block),
            "review" => Ok(AuditVerdict::Review),
            other => Err(McpError::AuditBlocked(format!(
                "unknown audit verdict '{other}'"
            ))),
        }
    }
}

#[derive(Debug, Clone)]
struct StoredRemoteSession {
    session: RemoteSession,
}

static SESSIONS: Mutex<Option<HashMap<String, StoredRemoteSession>>> = Mutex::new(None);

fn sessions() -> std::sync::MutexGuard<'static, Option<HashMap<String, StoredRemoteSession>>> {
    SESSIONS.lock().unwrap_or_else(|e| e.into_inner())
}

pub(crate) fn canonical_project_key(project_root: &Path) -> String {
    let base = std::fs::canonicalize(project_root).unwrap_or_else(|_| project_root.to_path_buf());
    let clean = crate::mcp_server::trusted_workspaces::strip_verbatim_prefix(&base);
    let raw = clean.to_string_lossy();
    #[cfg(windows)]
    {
        raw.to_ascii_lowercase()
    }
    #[cfg(not(windows))]
    {
        raw.into_owned()
    }
}

pub(crate) fn session_key(project_key: &str, server_id: &str) -> String {
    format!("{project_key}\0{}", server_id.trim())
}

/// 凭据库里的键名（`mcp:<server_id>`）。凭据**只**在 OS 凭据库，不落数据区。
pub fn credential_key(server_id: &str) -> String {
    format!("mcp:{}", server_id.trim())
}

/// 脱敏远程端点 URL：隐藏 userinfo 凭据（复用 `proxy::redact_url`）、剥离 query/fragment，
/// 并将控制字符替换为空格，避免在报错中回显敏感信息。
pub(crate) fn redact_endpoint(raw: &str) -> String {
    let without_query = raw.split(['?', '#']).next().unwrap_or(raw);
    let redacted = crate::proxy::redact_url(without_query);
    let sanitized: String = redacted
        .chars()
        .map(|c| if c.is_control() { ' ' } else { c })
        .collect();
    if without_query.len() < raw.len() {
        format!("{sanitized}?***")
    } else {
        sanitized
    }
}

pub(crate) enum RemoteHost {
    Ip(IpAddr),
    Domain(String),
}

pub(crate) fn parse_remote_host(url: &reqwest::Url) -> Result<RemoteHost, McpError> {
    let raw_host = url
        .host_str()
        .map(str::trim)
        .filter(|h| !h.is_empty())
        .ok_or_else(|| {
            McpError::Transport("remote endpoint must have a non-empty host".to_string())
        })?;
    let trimmed = raw_host.trim_end_matches('.');
    if trimmed.is_empty() {
        return Err(McpError::Transport(
            "remote endpoint has invalid empty hostname".to_string(),
        ));
    }
    if let Ok(v4) = trimmed.parse::<Ipv4Addr>() {
        return Ok(RemoteHost::Ip(IpAddr::V4(v4)));
    }
    if let Some(inner) = trimmed.strip_prefix('[').and_then(|s| s.strip_suffix(']')) {
        let without_zone = inner.split('%').next().unwrap_or(inner);
        let v6 = without_zone.parse::<Ipv6Addr>().map_err(|_| {
            McpError::Transport(format!(
                "remote endpoint has malformed IPv6 host: {raw_host}"
            ))
        })?;
        return Ok(RemoteHost::Ip(IpAddr::V6(v6)));
    }
    if let Ok(v6) = trimmed.parse::<Ipv6Addr>() {
        return Ok(RemoteHost::Ip(IpAddr::V6(v6)));
    }
    Ok(RemoteHost::Domain(trimmed.to_ascii_lowercase()))
}

fn is_blocked_remote_domain(domain: &str, allow_loopback: bool) -> bool {
    let host = domain.trim().trim_end_matches('.').to_ascii_lowercase();
    if host == "localhost" {
        return !allow_loopback;
    }
    host.ends_with(".localhost") || host.ends_with(".local") || host.ends_with(".internal")
}

/// 校验远程 MCP 端点 URL：仅允许 `http://` 或 `https://`，拒绝空 host、userinfo (`@`)、
/// 任意空白与控制字符，且默认拦截私有/回环/元数据/本地域名以防范 SSRF；
/// 所有报错 URL 均经 [`crate::proxy::redact_url`] 脱敏。
#[cfg(test)]
fn validate_remote_endpoint(raw: &str) -> Result<String, McpError> {
    validate_remote_endpoint_with_policy(raw, false, false)
}

pub(crate) fn validate_remote_endpoint_with_policy(
    raw: &str,
    allow_loopback: bool,
    allow_plaintext_http: bool,
) -> Result<String, McpError> {
    if raw.is_empty() {
        return Err(McpError::NotConnected(
            "no remote endpoint configured for this server (set NB_MCP_ENDPOINT)".to_string(),
        ));
    }
    if raw.chars().any(|c| c.is_control() || c.is_whitespace()) {
        return Err(McpError::Transport(format!(
            "invalid remote endpoint (contains whitespace or control characters): {}",
            redact_endpoint(raw)
        )));
    }
    let Some((scheme, after_scheme)) = raw.split_once("://") else {
        return Err(McpError::Transport(format!(
            "remote endpoint must use http:// or https:// scheme: {}",
            redact_endpoint(raw)
        )));
    };
    if !scheme.eq_ignore_ascii_case("http") && !scheme.eq_ignore_ascii_case("https") {
        return Err(McpError::Transport(format!(
            "remote endpoint must use http:// or https:// scheme: {}",
            redact_endpoint(raw)
        )));
    }
    let authority = after_scheme
        .split(['/', '?', '#'])
        .next()
        .unwrap_or_default();
    if authority.contains('@') {
        return Err(McpError::Transport(format!(
            "remote endpoint must not embed userinfo credentials: {}",
            redact_endpoint(raw)
        )));
    }
    let host = if let Some(rest) = authority.strip_prefix('[') {
        let Some((ipv6_host, after_bracket)) = rest.split_once(']') else {
            return Err(McpError::Transport(format!(
                "remote endpoint has malformed IPv6 host: {}",
                redact_endpoint(raw)
            )));
        };
        if !after_bracket.is_empty() {
            let Some(port_str) = after_bracket.strip_prefix(':') else {
                return Err(McpError::Transport(format!(
                    "remote endpoint has malformed authority: {}",
                    redact_endpoint(raw)
                )));
            };
            if port_str.is_empty() || port_str.parse::<u16>().is_err() {
                return Err(McpError::Transport(format!(
                    "remote endpoint has invalid port: {}",
                    redact_endpoint(raw)
                )));
            }
        }
        ipv6_host
    } else if let Some((h, port_str)) = authority.rsplit_once(':') {
        if port_str.is_empty() || port_str.parse::<u16>().is_err() {
            return Err(McpError::Transport(format!(
                "remote endpoint has invalid port: {}",
                redact_endpoint(raw)
            )));
        }
        h
    } else {
        authority
    };
    if host.is_empty() {
        return Err(McpError::Transport(format!(
            "remote endpoint must have a non-empty host: {}",
            redact_endpoint(raw)
        )));
    }

    let url = reqwest::Url::parse(raw.trim()).map_err(|_| {
        McpError::Transport(format!(
            "remote endpoint is not a valid URL: {}",
            redact_endpoint(raw)
        ))
    })?;
    if !url.username().is_empty() || url.password().is_some() {
        return Err(McpError::Transport(format!(
            "remote endpoint must not embed userinfo credentials: {}",
            redact_endpoint(raw)
        )));
    }
    match parse_remote_host(&url)? {
        RemoteHost::Ip(ip) => {
            if crate::commands::web_fetch::is_blocked_ip(ip)
                && !(allow_loopback && ip.is_loopback())
            {
                return Err(McpError::Transport(format!(
                    "remote endpoint host {ip} is blocked (SSRF prevention): {}",
                    redact_endpoint(raw)
                )));
            }
        }
        RemoteHost::Domain(domain) => {
            if is_blocked_remote_domain(&domain, allow_loopback) {
                return Err(McpError::Transport(format!(
                    "remote endpoint domain '{domain}' is blocked (SSRF prevention): {}",
                    redact_endpoint(raw)
                )));
            }
        }
    }
    if scheme.eq_ignore_ascii_case("http") && !allow_plaintext_http {
        return Err(McpError::Transport(format!(
            "plaintext http:// remote endpoint requires allow_plaintext_http = true: {}",
            redact_endpoint(raw)
        )));
    }
    Ok(raw.to_string())
}

fn endpoint_of(
    server_id: &str,
    allow_loopback: bool,
    allow_plaintext_http: bool,
) -> Result<String, McpError> {
    let value = std::env::var(format!(
        "NB_MCP_ENDPOINT_{}",
        server_id.to_ascii_uppercase().replace('-', "_")
    ))
    .ok()
    .or_else(|| std::env::var("NB_MCP_ENDPOINT").ok());
    match value {
        Some(v) if !v.is_empty() => {
            validate_remote_endpoint_with_policy(&v, allow_loopback, allow_plaintext_http)
        }
        _ => Err(McpError::NotConnected(
            "no remote endpoint configured for this server (configure endpoint or set NB_MCP_ENDPOINT)"
                .to_string(),
        )),
    }
}

fn resolve_remote_transport(
    configured: &str,
    transport_override: Option<&str>,
) -> Result<String, McpError> {
    if let Some(raw) = transport_override.map(str::trim).filter(|s| !s.is_empty()) {
        let normalized =
            mcp_transport::normalize_transport(raw).map_err(McpError::TransportUnsupported)?;
        if !mcp_transport::is_remote_transport(&normalized) {
            return Err(McpError::TransportUnsupported(format!(
                "remote connect requires http or sse transport, got '{normalized}'"
            )));
        }
        return Ok(normalized);
    }
    Ok(configured.to_string())
}

fn resolve_endpoint(
    server_id: &str,
    endpoint_override: Option<&str>,
    configured_endpoint: Option<&str>,
    allow_loopback: bool,
    allow_plaintext_http: bool,
) -> Result<String, McpError> {
    if let Some(raw) = endpoint_override.map(str::trim).filter(|s| !s.is_empty()) {
        return validate_remote_endpoint_with_policy(raw, allow_loopback, allow_plaintext_http);
    }
    if let Some(raw) = configured_endpoint.map(str::trim).filter(|s| !s.is_empty()) {
        return validate_remote_endpoint_with_policy(raw, allow_loopback, allow_plaintext_http);
    }
    endpoint_of(server_id, allow_loopback, allow_plaintext_http)
}

/// 建立远程会话：先过 opt-in 门，再按服务端点/环境变量与凭据库建立会话。
pub fn mcp_remote_connect(project_root: &Path, server_id: &str) -> Result<RemoteSession, McpError> {
    mcp_remote_connect_with_overrides(project_root, server_id, None, None)
}

fn validate_policy_for_connect(policy: &EffectiveTransportPolicy) -> Result<(), McpError> {
    if !policy.is_remote() {
        return Err(McpError::NotConnected(format!(
            "transport is '{}'; remote connect requires http or sse (enable remote opt-in in MCP Transport Settings first)",
            policy.transport
        )));
    }
    if !policy.may_connect_remote() {
        return Err(McpError::NotConnected(format!(
            "remote transport '{}' requires allow_http = true",
            policy.transport
        )));
    }
    Ok(())
}

/// 建立远程会话（允许显式覆盖单服务的 `transport` 与 `endpoint`，但仍严格受项目 opt-in 与 SSRF 门禁约束）。
pub fn mcp_remote_connect_with_overrides(
    project_root: &Path,
    server_id: &str,
    transport_override: Option<&str>,
    endpoint_override: Option<&str>,
) -> Result<RemoteSession, McpError> {
    let server = server_id.trim();
    if server.is_empty() {
        return Err(McpError::NotConnected("server_id must not be empty".into()));
    }
    let proj_key = canonical_project_key(project_root);
    let config = mcp_transport::load_config_with_key(project_root, Some(&proj_key));
    let mut policy = config
        .resolve_for_server(server)
        .map_err(McpError::TransportUnsupported)?;
    if config.is_server_explicit_stdio(server) {
        return Err(McpError::NotConnected(format!(
            "transport is '{}' (pinned for server '{}'); remote connect requires http or sse (enable remote opt-in in MCP Transport Settings first)",
            policy.transport, server
        )));
    }
    let has_transport_override = transport_override
        .map(str::trim)
        .is_some_and(|s| !s.is_empty());
    if has_transport_override && policy.allow_http {
        policy.transport = resolve_remote_transport(&policy.transport, transport_override)?;
    }
    validate_policy_for_connect(&policy)?;

    let transport = resolve_remote_transport(&policy.transport, transport_override)?;
    let endpoint = resolve_endpoint(
        server,
        endpoint_override,
        policy.endpoint.as_deref(),
        policy.allow_loopback,
        policy.allow_plaintext_http,
    )?;
    let token_opt = vault_get_secret(credential_key(server))
        .map_err(McpError::Vault)?
        .map(crate::mcp_remote_http::ZeroizingString::new);
    let credential_present = token_opt.is_some();
    crate::mcp_remote_http::update_cached_remote_credential(server, token_opt);

    let map_key = session_key(&proj_key, server);
    crate::mcp_remote_sse::close_legacy_sse_stream(&map_key);
    let session = RemoteSession {
        server_id: server.to_string(),
        transport,
        endpoint,
        credential_present,
        opt_in: true,
        allow_loopback: policy.allow_loopback,
        allow_plaintext_http: policy.allow_plaintext_http,
        session_id: None,
        protocol_version: Some(default_protocol_version()),
        message_endpoint: None,
    };
    sessions().get_or_insert_with(HashMap::new).insert(
        map_key,
        StoredRemoteSession {
            session: session.clone(),
        },
    );
    Ok(session)
}

/// 生成远程请求计划（同步、无网络）：把门禁与会话校验做成可单测的一步。
pub fn mcp_remote_request(
    project_root: &Path,
    server_id: &str,
    payload: &str,
) -> Result<RemoteRequestPlan, McpError> {
    mcp_remote_request_with_timeout(project_root, server_id, payload, None)
}

/// 生成远程请求计划（支持调用方透传配置好的 `timeout_ms`，经 `[1, MAX_REMOTE_TIMEOUT_MS]` 统一约束；DEF-053）。
pub fn mcp_remote_request_with_timeout(
    project_root: &Path,
    server_id: &str,
    payload: &str,
    timeout_ms: Option<u64>,
) -> Result<RemoteRequestPlan, McpError> {
    let server = server_id.trim();
    let proj_key = canonical_project_key(project_root);
    let map_key = session_key(&proj_key, server);
    let session = {
        let guard = sessions();
        guard
            .as_ref()
            .and_then(|map| map.get(&map_key).map(|s| s.session.clone()))
    }
    .ok_or_else(|| McpError::NotConnected(format!("no open session for '{server}'")))?;

    let config = mcp_transport::load_config_with_key(project_root, Some(&proj_key));
    let policy = config
        .resolve_for_server(server)
        .map_err(McpError::TransportUnsupported)?;
    if !policy.may_connect_remote() {
        return Err(McpError::NotConnected(
            "opt-in was revoked; reopen with allow_http = true".into(),
        ));
    }
    if config.is_server_explicit_stdio(server) || (!policy.is_remote() && !policy.allow_http) {
        return Err(McpError::TransportUnsupported(format!(
            "session transport '{}' no longer matches configured '{}'",
            session.transport, policy.transport
        )));
    }
    if !mcp_transport::is_remote_transport(&session.transport) {
        return Err(McpError::TransportUnsupported(format!(
            "session transport '{}' is not a remote transport",
            session.transport
        )));
    }
    validate_remote_endpoint_with_policy(
        &session.endpoint,
        policy.allow_loopback,
        policy.allow_plaintext_http,
    )?;
    if let Some(ref msg_ep) = session.message_endpoint {
        validate_remote_endpoint_with_policy(
            msg_ep,
            policy.allow_loopback,
            policy.allow_plaintext_http,
        )?;
    }
    if payload.len() > MAX_RESPONSE_BYTES {
        return Err(McpError::Transport(format!(
            "payload exceeds {MAX_RESPONSE_BYTES} bytes"
        )));
    }
    if matches!(session.transport.as_str(), "http" | "sse") && session.endpoint.trim().is_empty() {
        return Err(McpError::NotConnected("session has no endpoint".into()));
    }

    Ok(RemoteRequestPlan {
        server_id: session.server_id.clone(),
        transport: session.transport.clone(),
        endpoint: session.endpoint.clone(),
        timeout_ms: clamp_remote_timeout_ms(timeout_ms),
        max_response_bytes: MAX_RESPONSE_BYTES,
        body: payload.to_string(),
        project_key: Some(proj_key),
        allow_loopback: policy.allow_loopback,
        allow_plaintext_http: policy.allow_plaintext_http,
        session_id: session.session_id.clone(),
        protocol_version: session
            .protocol_version
            .clone()
            .unwrap_or_else(default_protocol_version),
        message_endpoint: session.message_endpoint.clone(),
    })
}

/// 关闭指定项目下的单个远程会话并返回被移除的会话详情（供异步 DELETE 清理）。
pub fn mcp_remote_close_in_project(
    project_root: &Path,
    server_id: &str,
) -> Result<Option<RemoteSession>, McpError> {
    let server = server_id.trim();
    if server.is_empty() {
        return Err(McpError::NotConnected("server_id must not be empty".into()));
    }
    let map_key = session_key(&canonical_project_key(project_root), server);
    crate::mcp_remote_sse::close_legacy_sse_stream(&map_key);
    crate::mcp_remote_http::evict_cached_remote_credential(server);
    Ok(sessions()
        .get_or_insert_with(HashMap::new)
        .remove(&map_key)
        .map(|s| s.session))
}

fn close_matching_sessions(server_id: &str) -> Result<Vec<RemoteSession>, McpError> {
    let server = server_id.trim();
    if server.is_empty() {
        return Err(McpError::NotConnected("server_id must not be empty".into()));
    }
    crate::mcp_remote_sse::close_legacy_sse_streams_for_server(server);
    crate::mcp_remote_http::evict_cached_remote_credential(server);
    let mut guard = sessions();
    let map = guard.get_or_insert_with(HashMap::new);
    let keys: Vec<String> = map
        .iter()
        .filter(|(_, entry)| entry.session.server_id == server)
        .map(|(k, _)| k.clone())
        .collect();
    let mut removed = Vec::with_capacity(keys.len());
    for k in keys {
        if let Some(entry) = map.remove(&k) {
            removed.push(entry.session);
        }
    }
    Ok(removed)
}

/// 关闭会话（按 `server_id` 关闭所有关联项目的同名会话）。
pub fn mcp_remote_close(server_id: &str) -> Result<bool, McpError> {
    Ok(!close_matching_sessions(server_id)?.is_empty())
}

/// 已开启的会话数（面板用）。
pub fn open_session_count() -> usize {
    sessions().as_ref().map(|m| m.len()).unwrap_or(0)
}

/// 指定项目下已开启的会话数。
pub fn open_session_count_for_project(project_root: &Path) -> usize {
    let prefix = format!("{}\0", canonical_project_key(project_root));
    sessions()
        .as_ref()
        .map(|m| m.keys().filter(|k| k.starts_with(&prefix)).count())
        .unwrap_or(0)
}

/// 远程载荷入库门（C6）：先审后入库。
///
/// * 刻意保留为 Rust 内部库门控，**不**直接注册为 Tauri IPC 命令（对外 IPC 仅暴露 `api::*` 审计会话与配置接口）；
/// * `verdict != Allow` → `Err(McpError::AuditBlocked)`，**不写任何字节**；
/// * 非远程来源（`audit_pending == false` 或 origin 缺失）→ 返回 `Err(McpError::AuditBlocked)`，
///   防止把本地内容伪装成「已审计的远程内容」绕过审计；
/// * 目标路径经由 `target_rel` 与 `project_root` 双重约束，违例返回路径越界错误，成功返回写入后的规范相对路径。
pub fn ingest_remote_payload(
    project_root: &Path,
    target_rel: &str,
    payload: &RemotePayload,
    verdict: AuditVerdict,
) -> Result<String, McpError> {
    if verdict != AuditVerdict::Allow {
        return Err(McpError::AuditBlocked(format!(
            "payload from '{}' not allowed by audit ({:?})",
            payload.server_id, verdict
        )));
    }
    if !payload.audit_pending {
        return Err(McpError::AuditBlocked(
            "payload is not marked as pending audit; refusing to ingest".into(),
        ));
    }
    if payload.origin.trim().is_empty() {
        return Err(McpError::AuditBlocked(
            "payload has no provenance origin".into(),
        ));
    }

    // TASK-001 门的包容性自证：writeFile 不在 DESTRUCTIVE_OPS，gate 对非受保护路径
    // 不会介入（直接 Allowed），因此「目标必须在项目根内」必须由本模块自行强制。
    // 拒绝空路径、控制字符、冒号（ADS）、绝对路径与 `..` 组件（目录逃逸）。
    let trimmed_rel = target_rel.trim();
    if trimmed_rel.is_empty()
        || trimmed_rel
            .chars()
            .any(|c| c == '\0' || c.is_control() || c == ':')
    {
        return Err(McpError::AuditBlocked(format!(
            "target path contains invalid characters: {target_rel}"
        )));
    }
    let rel_path = Path::new(trimmed_rel);
    if rel_path.is_absolute() {
        return Err(McpError::AuditBlocked(format!(
            "target must be relative to project root, got: {target_rel}"
        )));
    }
    let mut has_normal_segment = false;
    for component in rel_path.components() {
        match component {
            std::path::Component::ParentDir
            | std::path::Component::Prefix(_)
            | std::path::Component::RootDir => {
                return Err(McpError::AuditBlocked(format!(
                    "target must stay inside the project root; forbidden path component in: {target_rel}"
                )));
            }
            std::path::Component::Normal(seg) => {
                has_normal_segment = true;
                let seg_str = seg.to_string_lossy();
                if crate::agent_gate_policy::is_windows_reserved_device_name(&seg_str) {
                    return Err(McpError::AuditBlocked(format!(
                        "target path uses reserved device name: {target_rel}"
                    )));
                }
            }
            std::path::Component::CurDir => {}
        }
    }
    if !has_normal_segment {
        return Err(McpError::AuditBlocked(format!(
            "target path has no file name: {target_rel}"
        )));
    }

    // 全局锁序 T4 (FILE_MUTATION_LOCK) -> T5 (GATE / file_sync)。
    let _mutation = crate::commands::fs::lock_file_mutations().map_err(McpError::Transport)?;

    let target = project_root.join(trimmed_rel.replace('/', std::path::MAIN_SEPARATOR_STR));
    let gate = crate::agent_gate::gate_authorize(
        "writeFile",
        &target.to_string_lossy(),
        crate::agent_gate::GateActor::External,
    );
    if !gate.may_proceed() {
        return Err(McpError::AuditBlocked(crate::agent_gate::gate_error(&gate)));
    }
    crate::agent_gate_policy::assert_no_symlink_in_ancestors(project_root, &target)
        .map_err(McpError::AuditBlocked)?;

    if let Some(parent) = target.parent() {
        std::fs::create_dir_all(parent)
            .map_err(|e| McpError::Transport(format!("create dir failed: {e}")))?;
        crate::agent_gate_policy::assert_no_symlink_in_ancestors(project_root, &target)
            .map_err(McpError::AuditBlocked)?;
        // 双保险：磁盘规范化后仍须在项目根内（防项目内 symlink 指向外部）。
        let parent_canon = parent
            .canonicalize()
            .map_err(|e| McpError::Transport(format!("resolve parent failed: {e}")))?;
        let root_canon = project_root
            .canonicalize()
            .map_err(|e| McpError::Transport(format!("resolve root failed: {e}")))?;
        if !parent_canon.starts_with(&root_canon) {
            return Err(McpError::AuditBlocked(format!(
                "target escapes project root after canonicalization: {}",
                parent_canon.display()
            )));
        }
    }
    match std::fs::symlink_metadata(&target) {
        Ok(meta) => {
            if crate::agent_gate_policy::metadata_is_symlink_or_reparse_point(&meta) {
                return Err(McpError::AuditBlocked(format!(
                    "target is a symlink or reparse point: {}",
                    target.display()
                )));
            }
            if !meta.is_file() {
                return Err(McpError::AuditBlocked(format!(
                    "target is not a regular file: {}",
                    target.display()
                )));
            }
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
        Err(e) => {
            return Err(McpError::Transport(format!("inspect target failed: {e}")));
        }
    }
    crate::commands::fs::write_atomic_physical_bytes(&target, payload.body.as_bytes())
        .map_err(|e| McpError::Transport(format!("write failed: {e}")))?;
    Ok(target.to_string_lossy().to_string())
}

// ── Tauri 命令 ──────────────────────────────────────────────────────────────

pub mod api {
    use super::*;
    use crate::mcp_remote_http::{send_plan_outcome, send_session_delete, RemoteSendOutcome};

    fn update_session_credential_presence(server_id: &str, present: bool) {
        let target = server_id.trim();
        let mut guard = super::sessions();
        if let Some(map) = guard.as_mut() {
            for entry in map.values_mut() {
                if entry.session.server_id == target {
                    entry.session.credential_present = present;
                }
            }
        }
    }

    fn apply_session_outcome(plan: &RemoteRequestPlan, outcome: &RemoteSendOutcome) {
        let Some(ref proj_key) = plan.project_key else {
            return;
        };
        let map_key = super::session_key(proj_key, &plan.server_id);
        let mut guard = super::sessions();
        let Some(entry) = guard.as_mut().and_then(|m| m.get_mut(&map_key)) else {
            return;
        };
        if let Some(ref sid) = outcome.new_session_id {
            entry.session.session_id = Some(sid.clone());
        }
        if let Some(ref ver) = outcome.negotiated_protocol_version {
            entry.session.protocol_version = Some(ver.clone());
        }
        if let Some(ref msg_ep) = outcome.discovered_message_endpoint {
            entry.session.message_endpoint = Some(msg_ep.clone());
        }
    }

    fn evict_session(plan: &RemoteRequestPlan) {
        let Some(ref proj_key) = plan.project_key else {
            return;
        };
        let map_key = super::session_key(proj_key, &plan.server_id);
        crate::mcp_remote_sse::close_legacy_sse_stream(&map_key);
        let mut guard = super::sessions();
        if let Some(map) = guard.as_mut() {
            map.remove(&map_key);
        }
    }

    #[tauri::command]
    pub async fn mcp_transport_get_mode(project_path: String) -> Result<TransportConfig, String> {
        crate::panic_guard::run_guarded_async("mcp_transport_get_mode", async move {
            crate::app_lock::require_unlocked_async().await?;
            crate::fs_scope::assert_path(Path::new(&project_path), crate::fs_scope::Access::Read)?;
            tauri::async_runtime::spawn_blocking(move || {
                crate::panic_guard::run_guarded("mcp_transport_get_mode", || {
                    Ok(mcp_transport::load_config(Path::new(&project_path)))
                })
            })
            .await
            .map_err(|e| format!("mcp_transport_get_mode blocking task join error: {e}"))?
        })
        .await
    }

    #[tauri::command]
    pub async fn mcp_transport_set_mode(
        project_path: String,
        transport: String,
        allow_http: bool,
        allow_loopback: Option<bool>,
        allow_plaintext_http: Option<bool>,
    ) -> Result<TransportConfig, String> {
        crate::panic_guard::run_guarded_async("mcp_transport_set_mode", async move {
            crate::app_lock::require_unlocked_async().await?;
            crate::fs_scope::assert_path(Path::new(&project_path), crate::fs_scope::Access::Write)?;
            tauri::async_runtime::spawn_blocking(move || {
                crate::panic_guard::run_guarded("mcp_transport_set_mode", || {
                    super::mcp_transport_set_mode_with_policy(
                        Path::new(&project_path),
                        &transport,
                        allow_http,
                        allow_loopback.unwrap_or(false),
                        allow_plaintext_http.unwrap_or(false),
                    )
                    .map_err(|e| e.to_string())
                })
            })
            .await
            .map_err(|e| format!("mcp_transport_set_mode blocking task join error: {e}"))?
        })
        .await
    }

    #[tauri::command]
    pub async fn mcp_transport_set_server_override(
        project_path: String,
        server_id: String,
        override_cfg: Option<crate::mcp_transport::ServerTransportOverride>,
    ) -> Result<TransportConfig, String> {
        crate::panic_guard::run_guarded_async("mcp_transport_set_server_override", async move {
            crate::app_lock::require_unlocked_async().await?;
            crate::fs_scope::assert_path(Path::new(&project_path), crate::fs_scope::Access::Write)?;
            tauri::async_runtime::spawn_blocking(move || {
                crate::panic_guard::run_guarded("mcp_transport_set_server_override", || {
                    super::mcp_transport_set_server_override_checked(
                        Path::new(&project_path),
                        &server_id,
                        override_cfg,
                    )
                    .map_err(|e| e.to_string())
                })
            })
            .await
            .map_err(|e| {
                format!("mcp_transport_set_server_override blocking task join error: {e}")
            })?
        })
        .await
    }

    #[tauri::command]
    pub async fn mcp_remote_connect(
        project_path: String,
        server_id: String,
        transport: Option<String>,
        endpoint: Option<String>,
    ) -> Result<RemoteSession, String> {
        crate::panic_guard::run_guarded_async("mcp_remote_connect", async move {
            crate::app_lock::require_unlocked_async().await?;
            crate::fs_scope::assert_path(Path::new(&project_path), crate::fs_scope::Access::Read)?;
            tauri::async_runtime::spawn_blocking(move || {
                crate::panic_guard::run_guarded("mcp_remote_connect", || {
                    super::mcp_remote_connect_with_overrides(
                        Path::new(&project_path),
                        &server_id,
                        transport.as_deref(),
                        endpoint.as_deref(),
                    )
                    .map_err(|e| e.to_string())
                })
            })
            .await
            .map_err(|e| format!("mcp_remote_connect blocking task join error: {e}"))?
        })
        .await
    }

    #[tauri::command]
    pub async fn mcp_remote_request(
        project_path: String,
        server_id: String,
        payload: String,
        timeout_ms: Option<u64>,
    ) -> Result<RemotePayload, String> {
        crate::panic_guard::run_guarded_async("mcp_remote_request", async move {
            crate::app_lock::require_unlocked_async().await?;
            // 单测中 `fs_scope::with_test_scope_override` 基于 thread_local!，须在当前线程执行。
            #[cfg(test)]
            crate::fs_scope::assert_path(Path::new(&project_path), crate::fs_scope::Access::Read)?;
            let plan = tauri::async_runtime::spawn_blocking(move || {
                crate::panic_guard::run_guarded("mcp_remote_request", || {
                    #[cfg(not(test))]
                    crate::fs_scope::assert_path(
                        Path::new(&project_path),
                        crate::fs_scope::Access::Read,
                    )?;
                    super::mcp_remote_request_with_timeout(
                        Path::new(&project_path),
                        &server_id,
                        &payload,
                        timeout_ms,
                    )
                    .map_err(|e| e.to_string())
                })
            })
            .await
            .map_err(|e| format!("mcp_remote_request blocking task join error: {e}"))??;
            let outcome = match send_plan_outcome(&plan, false, false).await {
                Ok(out) => out,
                Err(McpError::NotConnected(msg)) if plan.session_id.is_some() => {
                    evict_session(&plan);
                    return Err(McpError::NotConnected(msg).to_string());
                }
                Err(err) => return Err(err.to_string()),
            };
            apply_session_outcome(&plan, &outcome);
            Ok(RemotePayload {
                server_id: plan.server_id,
                transport: plan.transport,
                body: outcome.body,
                audit_pending: true,
                origin: outcome.discovered_message_endpoint.unwrap_or(plan.endpoint),
            })
        })
        .await
    }

    #[tauri::command]
    pub async fn mcp_remote_close(
        project_path: Option<String>,
        server_id: String,
    ) -> Result<bool, String> {
        crate::panic_guard::run_guarded_async("mcp_remote_close", async move {
            crate::app_lock::require_unlocked_async().await?;
            if let Some(ref path) = project_path {
                crate::fs_scope::assert_path(Path::new(path), crate::fs_scope::Access::Read)?;
            }
            let removed = tauri::async_runtime::spawn_blocking(move || {
                crate::panic_guard::run_guarded("mcp_remote_close", || match project_path {
                    Some(ref path) => {
                        super::mcp_remote_close_in_project(Path::new(path), &server_id)
                            .map(|opt| opt.into_iter().collect::<Vec<_>>())
                            .map_err(|e| e.to_string())
                    }
                    None => super::close_matching_sessions(&server_id).map_err(|e| e.to_string()),
                })
            })
            .await
            .map_err(|e| format!("mcp_remote_close blocking task join error: {e}"))??;

            for session in &removed {
                if let Some(ref sid) = session.session_id {
                    send_session_delete(session, sid).await;
                }
            }
            for session in &removed {
                crate::mcp_remote_http::evict_cached_remote_credential(&session.server_id);
            }
            Ok(!removed.is_empty())
        })
        .await
    }

    #[tauri::command]
    pub async fn mcp_remote_set_credential(
        server_id: String,
        token: String,
    ) -> Result<bool, String> {
        crate::panic_guard::run_guarded_async("mcp_remote_set_credential", async move {
            crate::app_lock::require_unlocked_async().await?;
            let trimmed_server = server_id.trim().to_string();
            if trimmed_server.is_empty() || trimmed_server.chars().any(|c| c.is_control()) {
                return Err("MCP_VAULT: server_id is invalid or empty".to_string());
            }
            let token = crate::mcp_remote_http::ZeroizingString::new(token);
            let trimmed_token = token.as_str().trim().to_string();
            if trimmed_token.is_empty()
                || trimmed_token
                    .chars()
                    .any(|c| matches!(c, '\0' | '\r' | '\n') || c.is_control())
            {
                return Err(
                    "MCP_VAULT: bearer token must be non-empty without control characters"
                        .to_string(),
                );
            }
            tauri::async_runtime::spawn_blocking(move || {
                crate::panic_guard::run_guarded("mcp_remote_set_credential", || {
                    let key = super::credential_key(&trimmed_server);
                    crate::credential_vault::vault_put_secret(key, trimmed_token)?;
                    crate::mcp_remote_http::evict_cached_remote_credential(&trimmed_server);
                    update_session_credential_presence(&trimmed_server, true);
                    Ok(true)
                })
            })
            .await
            .map_err(|e| format!("mcp_remote_set_credential blocking task join error: {e}"))?
        })
        .await
    }

    #[tauri::command]
    pub async fn mcp_remote_has_credential(server_id: String) -> Result<bool, String> {
        crate::panic_guard::run_guarded_async("mcp_remote_has_credential", async move {
            crate::app_lock::require_unlocked_async().await?;
            let trimmed_server = server_id.trim().to_string();
            if trimmed_server.is_empty() {
                return Err("MCP_VAULT: server_id must not be empty".to_string());
            }
            tauri::async_runtime::spawn_blocking(move || {
                crate::panic_guard::run_guarded("mcp_remote_has_credential", || {
                    let key = super::credential_key(&trimmed_server);
                    let secret = crate::credential_vault::vault_get_secret(key)?
                        .map(crate::mcp_remote_http::ZeroizingString::new);
                    let present = secret.is_some();
                    drop(secret);
                    update_session_credential_presence(&trimmed_server, present);
                    Ok(present)
                })
            })
            .await
            .map_err(|e| format!("mcp_remote_has_credential blocking task join error: {e}"))?
        })
        .await
    }

    #[tauri::command]
    pub async fn mcp_remote_delete_credential(server_id: String) -> Result<bool, String> {
        crate::panic_guard::run_guarded_async("mcp_remote_delete_credential", async move {
            crate::app_lock::require_unlocked_async().await?;
            let trimmed_server = server_id.trim().to_string();
            if trimmed_server.is_empty() {
                return Err("MCP_VAULT: server_id must not be empty".to_string());
            }
            tauri::async_runtime::spawn_blocking(move || {
                crate::panic_guard::run_guarded("mcp_remote_delete_credential", || {
                    let key = super::credential_key(&trimmed_server);
                    let deleted = crate::credential_vault::vault_delete_secret(key)?;
                    crate::mcp_remote_http::evict_cached_remote_credential(&trimmed_server);
                    update_session_credential_presence(&trimmed_server, false);
                    Ok(deleted)
                })
            })
            .await
            .map_err(|e| format!("mcp_remote_delete_credential blocking task join error: {e}"))?
        })
        .await
    }

    /// 按计划发送一次请求（强制 SSRF 校验、DNS 钉扎、`no_proxy`、禁重定向、超时、Vault Bearer、限长）。
    #[cfg(test)]
    pub(super) async fn send_plan(plan: &RemoteRequestPlan) -> Result<String, McpError> {
        send_plan_outcome(plan, false, false).await.map(|o| o.body)
    }

    #[cfg(test)]
    pub(super) async fn send_plan_allow_loopback_for_test(
        plan: &RemoteRequestPlan,
    ) -> Result<String, McpError> {
        send_plan_outcome(plan, true, true).await.map(|o| o.body)
    }
}

#[cfg(test)]
#[path = "mcp_remote_tests.rs"]
mod mcp;
