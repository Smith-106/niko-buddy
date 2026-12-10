//! 远程 MCP HTTP 请求执行与 SSE/HTTP 响应读取（从 `mcp_remote` 拆分以维持单文件行数预算）。

use std::collections::HashMap;
use std::net::SocketAddr;
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

use crate::mcp_remote::{
    credential_key, parse_remote_host, redact_endpoint, validate_remote_endpoint_with_policy,
    McpError, RemoteHost, RemoteRequestPlan, RemoteSession, MCP_PROTOCOL_VERSION,
};

const PINNED_CLIENT_CACHE_TTL: Duration = Duration::from_secs(45);
const PINNED_CLIENT_CACHE_MAX_ENTRIES: usize = 32;
const PINNED_CLIENT_PROXY_SIGNATURE: &str = "no_proxy";

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
struct PinnedClientCacheKey {
    host: String,
    raw_host: String,
    port: u16,
    proxy_signature: &'static str,
    resolved_addrs: Vec<SocketAddr>,
    timeout_ms: Option<u64>,
}

struct CachedPinnedClient {
    client: reqwest::Client,
    created_at: Instant,
}

static PINNED_CLIENT_CACHE: OnceLock<Mutex<HashMap<PinnedClientCacheKey, CachedPinnedClient>>> =
    OnceLock::new();

fn pinned_client_cache() -> &'static Mutex<HashMap<PinnedClientCacheKey, CachedPinnedClient>> {
    PINNED_CLIENT_CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

fn get_cached_pinned_client(key: &PinnedClientCacheKey) -> Option<reqwest::Client> {
    let mut guard = pinned_client_cache()
        .lock()
        .unwrap_or_else(|p| p.into_inner());
    if let Some(entry) = guard.get(key) {
        if entry.created_at.elapsed() < PINNED_CLIENT_CACHE_TTL {
            return Some(entry.client.clone());
        }
    }
    guard.remove(key);
    None
}

fn store_cached_pinned_client(key: PinnedClientCacheKey, client: reqwest::Client) {
    let mut guard = pinned_client_cache()
        .lock()
        .unwrap_or_else(|p| p.into_inner());
    guard.retain(|_, v| v.created_at.elapsed() < PINNED_CLIENT_CACHE_TTL);
    if guard.len() >= PINNED_CLIENT_CACHE_MAX_ENTRIES && !guard.contains_key(&key) {
        if let Some(oldest_key) = guard
            .iter()
            .min_by_key(|(_, v)| v.created_at)
            .map(|(k, _)| k.clone())
        {
            guard.remove(&oldest_key);
        }
    }
    guard.insert(
        key,
        CachedPinnedClient {
            client,
            created_at: Instant::now(),
        },
    );
}

fn evict_cached_pinned_client(key: &PinnedClientCacheKey) {
    let mut guard = pinned_client_cache()
        .lock()
        .unwrap_or_else(|p| p.into_inner());
    guard.remove(key);
}

pub(crate) struct RemoteSendOutcome {
    pub(crate) body: String,
    pub(crate) new_session_id: Option<String>,
    pub(crate) negotiated_protocol_version: Option<String>,
    pub(crate) discovered_message_endpoint: Option<String>,
}

async fn build_pinned_client_with_timeout(
    endpoint: &str,
    allow_loopback: bool,
    allow_plaintext_http: bool,
    timeout_ms: Option<u64>,
) -> Result<(reqwest::Client, PinnedClientCacheKey), McpError> {
    validate_remote_endpoint_with_policy(endpoint, allow_loopback, allow_plaintext_http)?;
    let validated_url = reqwest::Url::parse(endpoint.trim()).map_err(|_| {
        McpError::Transport(format!(
            "remote endpoint is not a valid URL: {}",
            redact_endpoint(endpoint)
        ))
    })?;
    let port = validated_url.port_or_known_default().ok_or_else(|| {
        McpError::Transport("remote endpoint missing default or explicit port".to_string())
    })?;
    let raw_host_default = validated_url
        .host_str()
        .unwrap_or_default()
        .to_ascii_lowercase();

    let (cache_host, raw_host, pinned_addrs) = match parse_remote_host(&validated_url)? {
        RemoteHost::Domain(domain) => {
            let resolved: Vec<SocketAddr> = tokio::net::lookup_host((domain.as_str(), port))
                .await
                .map_err(|e| {
                    McpError::Transport(format!(
                        "DNS lookup failed for {}: {e}",
                        redact_endpoint(endpoint)
                    ))
                })?
                .collect();
            if resolved.is_empty() {
                return Err(McpError::Transport(format!(
                    "DNS lookup returned empty addresses for {}",
                    redact_endpoint(endpoint)
                )));
            }
            for addr in &resolved {
                if crate::commands::web_fetch::is_blocked_ip(addr.ip())
                    && !(allow_loopback && addr.ip().is_loopback())
                {
                    return Err(McpError::Transport(format!(
                        "DNS resolved {} to blocked IP {} (SSRF prevention)",
                        redact_endpoint(endpoint),
                        addr.ip()
                    )));
                }
            }
            let mut pinned: Vec<SocketAddr> = resolved
                .into_iter()
                .map(|addr| {
                    if addr.port() == 0 {
                        SocketAddr::new(addr.ip(), port)
                    } else {
                        addr
                    }
                })
                .collect();
            pinned.sort_unstable();
            pinned.dedup();
            let raw_host = validated_url
                .host_str()
                .unwrap_or(&domain)
                .to_ascii_lowercase();
            (domain, raw_host, Some(pinned))
        }
        RemoteHost::Ip(_) => (raw_host_default.clone(), raw_host_default, None),
    };

    let cache_key = PinnedClientCacheKey {
        host: cache_host.clone(),
        raw_host: raw_host.clone(),
        port,
        proxy_signature: PINNED_CLIENT_PROXY_SIGNATURE,
        resolved_addrs: pinned_addrs.clone().unwrap_or_default(),
        timeout_ms,
    };
    if let Some(cached) = get_cached_pinned_client(&cache_key) {
        return Ok((cached, cache_key));
    }

    let mut builder = reqwest::Client::builder()
        .no_proxy()
        .connect_timeout(Duration::from_secs(10))
        .redirect(reqwest::redirect::Policy::none());
    if let Some(ms) = timeout_ms {
        builder = builder.timeout(Duration::from_millis(ms));
    }
    if let Some(ref pinned) = pinned_addrs {
        builder = builder.resolve_to_addrs(&cache_host, pinned);
        if raw_host != cache_host {
            builder = builder.resolve_to_addrs(&raw_host, pinned);
        }
    }
    let client = builder
        .build()
        .map_err(|e| McpError::Transport(format!("client build failed: {e}")))?;
    store_cached_pinned_client(cache_key.clone(), client.clone());
    Ok((client, cache_key))
}

async fn build_pinned_client(
    endpoint: &str,
    allow_loopback: bool,
    allow_plaintext_http: bool,
    timeout_ms: u64,
) -> Result<(reqwest::Client, PinnedClientCacheKey), McpError> {
    build_pinned_client_with_timeout(
        endpoint,
        allow_loopback,
        allow_plaintext_http,
        Some(timeout_ms),
    )
    .await
}

async fn build_pinned_sse_client(
    endpoint: &str,
    allow_loopback: bool,
    allow_plaintext_http: bool,
) -> Result<(reqwest::Client, PinnedClientCacheKey), McpError> {
    build_pinned_client_with_timeout(endpoint, allow_loopback, allow_plaintext_http, None).await
}

async fn read_vault_token(server_id: &str) -> Result<Option<String>, McpError> {
    let cred_key = credential_key(server_id);
    tokio::task::spawn_blocking(move || crate::credential_vault::vault_get_secret(cred_key))
        .await
        .map_err(|e| McpError::Vault(format!("vault read task join error: {e}")))?
        .map_err(McpError::Vault)
}

fn extract_header_session_id(headers: &reqwest::header::HeaderMap) -> Option<String> {
    let val = headers.get("mcp-session-id")?.to_str().ok()?.trim();
    if val.is_empty() || val.len() > 512 || !val.bytes().all(|b| (0x21..=0x7e).contains(&b)) {
        return None;
    }
    Some(val.to_string())
}

fn extract_request_protocol_version(body: &str, fallback: &str) -> String {
    if let Ok(val) = serde_json::from_str::<serde_json::Value>(body) {
        if val.get("method").and_then(|m| m.as_str()) == Some("initialize") {
            if let Some(pv) = val
                .get("params")
                .and_then(|p| p.get("protocolVersion"))
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty() && s.len() <= 64)
            {
                return pv.to_string();
            }
        }
    }
    fallback.to_string()
}

pub(crate) async fn send_session_delete(session: &RemoteSession, session_id: &str) {
    let target = session
        .message_endpoint
        .as_deref()
        .unwrap_or(&session.endpoint);
    let Ok((client, cache_key)) = build_pinned_client(
        target,
        session.allow_loopback,
        session.allow_plaintext_http,
        3_000,
    )
    .await
    else {
        return;
    };
    let token_opt = read_vault_token(&session.server_id).await.ok().flatten();
    let mut req = client
        .delete(target)
        .header("mcp-session-id", session_id)
        .header(
            "mcp-protocol-version",
            session
                .protocol_version
                .as_deref()
                .unwrap_or(MCP_PROTOCOL_VERSION),
        );
    if let Some(token) = token_opt {
        req = req.header("authorization", format!("Bearer {token}"));
    }
    if req.send().await.is_err() {
        evict_cached_pinned_client(&cache_key);
    }
}

async fn send_post_request(
    client: &reqwest::Client,
    cache_key: &PinnedClientCacheKey,
    target_url: &str,
    plan: &RemoteRequestPlan,
    req_version: &str,
    token_opt: Option<&str>,
) -> Result<reqwest::Response, McpError> {
    let mut request = client
        .post(target_url)
        .header("content-type", "application/json")
        .header("accept", "application/json, text/event-stream")
        .header("mcp-protocol-version", req_version);
    if let Some(ref sid) = plan.session_id {
        request = request.header("mcp-session-id", sid);
    }
    if let Some(token) = token_opt {
        request = request.header("authorization", format!("Bearer {token}"));
    }
    request.body(plan.body.clone()).send().await.map_err(|e| {
        evict_cached_pinned_client(cache_key);
        McpError::Transport(format!(
            "request to {} failed: {}",
            redact_endpoint(target_url),
            e.without_url()
        ))
    })
}

async fn ensure_legacy_sse_before_post(
    stream_key: &str,
    plan: &RemoteRequestPlan,
    token_opt: Option<&str>,
    req_version: &str,
    allow_loopback: bool,
    allow_plaintext_http: bool,
) -> Result<Option<String>, McpError> {
    if plan.transport != "sse"
        || plan.message_endpoint.is_none()
        || plan.session_id.is_some()
        || !crate::mcp_remote_sse::should_reconnect_legacy_sse_stream(stream_key)
    {
        return Ok(None);
    }
    let (sse_client, sse_cache_key) =
        build_pinned_sse_client(&plan.endpoint, allow_loopback, allow_plaintext_http).await?;
    let discovered = match crate::mcp_remote_sse::open_legacy_sse_session(
        stream_key,
        &sse_client,
        &plan.endpoint,
        token_opt,
        Some(req_version),
        allow_loopback,
        allow_plaintext_http,
        plan.max_response_bytes,
    )
    .await
    {
        Ok(ep) => ep,
        Err(err) => {
            evict_cached_pinned_client(&sse_cache_key);
            return Err(err);
        }
    };
    Ok(Some(discovered))
}

#[allow(clippy::too_many_arguments)]
async fn discover_and_retry_legacy_sse(
    stream_key: &str,
    plan: &RemoteRequestPlan,
    token_opt: Option<&str>,
    req_version: &str,
    allow_loopback: bool,
    allow_plaintext_http: bool,
) -> Result<(reqwest::Response, String), McpError> {
    let (sse_client, sse_cache_key) =
        build_pinned_sse_client(&plan.endpoint, allow_loopback, allow_plaintext_http).await?;
    let discovered = match crate::mcp_remote_sse::open_legacy_sse_session(
        stream_key,
        &sse_client,
        &plan.endpoint,
        token_opt,
        Some(req_version),
        allow_loopback,
        allow_plaintext_http,
        plan.max_response_bytes,
    )
    .await
    {
        Ok(ep) => ep,
        Err(err) => {
            evict_cached_pinned_client(&sse_cache_key);
            return Err(err);
        }
    };
    let (retry_client, retry_cache_key) = build_pinned_client(
        &discovered,
        allow_loopback,
        allow_plaintext_http,
        plan.timeout_ms,
    )
    .await?;
    let retry_resp = send_post_request(
        &retry_client,
        &retry_cache_key,
        &discovered,
        plan,
        req_version,
        token_opt,
    )
    .await?;
    Ok((retry_resp, discovered))
}

async fn resolve_accepted_response(
    status: reqwest::StatusCode,
    response: reqwest::Response,
    stream_key: &str,
    plan: &RemoteRequestPlan,
    new_session_id: Option<String>,
    discovered_message_endpoint: Option<String>,
) -> Result<RemoteSendOutcome, McpError> {
    let body = if status == reqwest::StatusCode::NO_CONTENT || response.content_length() == Some(0)
    {
        String::new()
    } else {
        read_http_response_body(response, plan.max_response_bytes).await?
    };
    if body.trim().is_empty() && plan.transport == "sse" {
        if let Some(expected_id) = crate::mcp_remote_sse::extract_jsonrpc_id(&plan.body) {
            if !crate::mcp_remote_sse::has_legacy_sse_entry(stream_key) {
                return Err(McpError::Transport(
                    "legacy SSE POST accepted (202/204) with empty body but no active GET SSE stream"
                        .into(),
                ));
            }
            let sse_body = crate::mcp_remote_sse::wait_legacy_sse_response(
                stream_key,
                &expected_id,
                plan.timeout_ms,
            )
            .await?;
            let negotiated = crate::mcp_remote_sse::extract_negotiated_protocol_version(&sse_body);
            return Ok(RemoteSendOutcome {
                body: sse_body,
                new_session_id,
                negotiated_protocol_version: negotiated,
                discovered_message_endpoint,
            });
        }
    }
    let negotiated = crate::mcp_remote_sse::extract_negotiated_protocol_version(&body);
    Ok(RemoteSendOutcome {
        body,
        new_session_id,
        negotiated_protocol_version: negotiated,
        discovered_message_endpoint,
    })
}

/// 按计划发送一次请求（强制 SSRF 校验、DNS 钉扎、`no_proxy`、禁重定向、超时、Vault Bearer、限长）。
pub(crate) async fn send_plan_outcome(
    plan: &RemoteRequestPlan,
    override_loopback: bool,
    override_plaintext_http: bool,
) -> Result<RemoteSendOutcome, McpError> {
    let allow_loopback = plan.allow_loopback || override_loopback;
    let allow_plaintext_http = plan.allow_plaintext_http || override_plaintext_http;
    // 纵深防御：先执行 SSRF / 端点策略校验，禁止在未校验目标前读取 OS 凭据库令牌。
    validate_remote_endpoint_with_policy(&plan.endpoint, allow_loopback, allow_plaintext_http)?;
    if let Some(ref msg_ep) = plan.message_endpoint {
        validate_remote_endpoint_with_policy(msg_ep, allow_loopback, allow_plaintext_http)?;
    }
    let stream_key = crate::mcp_remote_sse::legacy_stream_key(plan);
    let token_opt = read_vault_token(&plan.server_id).await?;
    let req_version = extract_request_protocol_version(&plan.body, &plan.protocol_version);

    let reconnected_endpoint = ensure_legacy_sse_before_post(
        &stream_key,
        plan,
        token_opt.as_deref(),
        &req_version,
        allow_loopback,
        allow_plaintext_http,
    )
    .await?;
    let primary_target = reconnected_endpoint
        .as_deref()
        .or(plan.message_endpoint.as_deref())
        .unwrap_or(&plan.endpoint);
    let (client, client_cache_key) = build_pinned_client(
        primary_target,
        allow_loopback,
        allow_plaintext_http,
        plan.timeout_ms,
    )
    .await?;

    let mut response = send_post_request(
        &client,
        &client_cache_key,
        primary_target,
        plan,
        &req_version,
        token_opt.as_deref(),
    )
    .await?;
    let mut discovered_message_endpoint: Option<String> = reconnected_endpoint;

    if matches!(
        response.status(),
        reqwest::StatusCode::METHOD_NOT_ALLOWED | reqwest::StatusCode::NOT_FOUND
    ) && plan.transport == "sse"
        && plan.message_endpoint.is_none()
        && plan.session_id.is_none()
    {
        let (retry_resp, discovered) = discover_and_retry_legacy_sse(
            &stream_key,
            plan,
            token_opt.as_deref(),
            &req_version,
            allow_loopback,
            allow_plaintext_http,
        )
        .await?;
        response = retry_resp;
        discovered_message_endpoint = Some(discovered);
    }

    let status = response.status();
    if status == reqwest::StatusCode::NOT_FOUND && plan.session_id.is_some() {
        return Err(McpError::NotConnected(
            "remote MCP session expired (HTTP 404); reconnect required".into(),
        ));
    }
    if !status.is_success() {
        return Err(McpError::Transport(format!(
            "remote returned status {status}"
        )));
    }
    let new_session_id = extract_header_session_id(response.headers());
    if let Some(declared_len) = response.content_length() {
        if declared_len > plan.max_response_bytes as u64 {
            return Err(McpError::Transport(format!(
                "response exceeds {} bytes",
                plan.max_response_bytes
            )));
        }
    }
    let content_type = response
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_ascii_lowercase();
    if matches!(
        status,
        reqwest::StatusCode::ACCEPTED | reqwest::StatusCode::NO_CONTENT
    ) {
        return resolve_accepted_response(
            status,
            response,
            &stream_key,
            plan,
            new_session_id,
            discovered_message_endpoint,
        )
        .await;
    }
    let is_sse = content_type.contains("text/event-stream")
        || (plan.transport == "sse" && !content_type.contains("application/json"));
    let body = if is_sse {
        let expected_id = crate::mcp_remote_sse::extract_jsonrpc_id(&plan.body);
        crate::mcp_remote_sse::read_sse_response_body(
            response,
            expected_id,
            plan.max_response_bytes,
        )
        .await?
    } else {
        read_http_response_body(response, plan.max_response_bytes).await?
    };
    let negotiated_protocol_version =
        crate::mcp_remote_sse::extract_negotiated_protocol_version(&body);
    Ok(RemoteSendOutcome {
        body,
        new_session_id,
        negotiated_protocol_version,
        discovered_message_endpoint,
    })
}

async fn read_http_response_body(
    mut response: reqwest::Response,
    max_response_bytes: usize,
) -> Result<String, McpError> {
    let initial_cap = response
        .content_length()
        .map(|n| (n as usize).min(max_response_bytes).min(64 * 1024))
        .unwrap_or(0);
    let mut buf = Vec::with_capacity(initial_cap);
    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(|e| McpError::Transport(format!("read body failed: {e}")))?
    {
        if buf.len().saturating_add(chunk.len()) > max_response_bytes {
            return Err(McpError::Transport(format!(
                "response exceeds {max_response_bytes} bytes"
            )));
        }
        buf.extend_from_slice(&chunk);
    }
    String::from_utf8(buf).map_err(|e| McpError::Transport(format!("response is not utf-8: {e}")))
}
