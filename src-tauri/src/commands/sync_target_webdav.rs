// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

//! WebDAV 传输目标与共享 Sync HTTP / Base64 基础设施（自 `sync_target.rs` 剥离）。

use std::collections::HashMap;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

use super::sync_target::sync_target_retry::{
    is_retryable_http_status, is_retryable_reqwest_error, retry_async_with_backoff, RetryPolicy,
    RetryStep,
};
use super::sync_target::{assert_remote_key_allowed, SyncTarget, REMOTE_MANIFEST_FILE};
use super::sync_target_decision::redact_sync_url;
use super::sync_target_decision_config::validate_webdav_endpoint_url;
use crate::commands::secret_store::{read_secret_sync, require_webdav_credential_ref};
use crate::commands::web_fetch::is_blocked_ip;
use crate::err_ctx::{lock_recover, OptionCtxExt, ResultCtxExt};

const SYNC_HTTP_CONNECT_TIMEOUT: Duration = Duration::from_secs(10);
const SYNC_HTTP_REQUEST_TIMEOUT: Duration = Duration::from_secs(60);
const WEBDAV_PINNED_CLIENT_TTL: Duration = Duration::from_secs(45);
const WEBDAV_PINNED_CLIENT_MAX_ENTRIES: usize = 32;
const WEBDAV_PROXY_SIGNATURE: &str = "no_proxy";
const WEBDAV_LAN_PROXY_SIGNATURE: &str = "no_proxy_lan";
const WEBDAV_ALLOW_LAN_ENV: &str = "NIKO_WEBDAV_ALLOW_LAN";
pub(crate) const SYNC_MAX_METADATA_BYTES: usize = 4 * 1024 * 1024;
pub(crate) const SYNC_MAX_BLOB_BYTES: usize = 64 * 1024 * 1024;
pub(crate) const SYNC_MAX_GITHUB_B64_JSON_BYTES: usize = 90 * 1024 * 1024;

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
struct WebDavPinnedClientKey {
    host: String,
    port: u16,
    proxy_signature: &'static str,
    resolved_addrs: Vec<SocketAddr>,
}

struct CachedWebDavClient {
    client: reqwest::Client,
    created_at: Instant,
}

static WEBDAV_PINNED_CLIENT_CACHE: OnceLock<
    Mutex<HashMap<WebDavPinnedClientKey, CachedWebDavClient>>,
> = OnceLock::new();

fn webdav_client_cache() -> &'static Mutex<HashMap<WebDavPinnedClientKey, CachedWebDavClient>> {
    WEBDAV_PINNED_CLIENT_CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

fn get_cached_webdav_client(key: &WebDavPinnedClientKey) -> Option<reqwest::Client> {
    let mut guard = lock_recover(webdav_client_cache());
    if let Some(entry) = guard.get(key) {
        if entry.created_at.elapsed() < WEBDAV_PINNED_CLIENT_TTL {
            return Some(entry.client.clone());
        }
    }
    guard.remove(key);
    None
}

fn store_cached_webdav_client(key: WebDavPinnedClientKey, client: reqwest::Client) {
    let mut guard = lock_recover(webdav_client_cache());
    guard.retain(|_, v| v.created_at.elapsed() < WEBDAV_PINNED_CLIENT_TTL);
    if guard.len() >= WEBDAV_PINNED_CLIENT_MAX_ENTRIES && !guard.contains_key(&key) {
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
        CachedWebDavClient {
            client,
            created_at: Instant::now(),
        },
    );
}

fn evict_cached_webdav_client(key: &Option<WebDavPinnedClientKey>) {
    if let Some(k) = key {
        let mut guard = lock_recover(webdav_client_cache());
        guard.remove(k);
    }
}

/// 共享同步 HTTP 客户端：统一连接超时（10s）、请求超时（60s）与禁用一切 HTTP 重定向；
/// 显式传入 `proxy_url` 时仅使用经校验的代理，为 `None` 时强制 `.no_proxy()` 直连。
pub(crate) fn build_sync_http_client_with_proxy(
    user_agent: Option<&str>,
    proxy_url: Option<&str>,
) -> Result<reqwest::Client, String> {
    let mut builder = reqwest::Client::builder()
        .connect_timeout(SYNC_HTTP_CONNECT_TIMEOUT)
        .timeout(SYNC_HTTP_REQUEST_TIMEOUT)
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none());
    if let Some(proxy_raw) = proxy_url {
        let proxy = reqwest::Proxy::all(proxy_raw)
            .ctx("[sync_target] invalid proxy url for sync http client")?;
        builder = builder.proxy(proxy);
    }
    if let Some(ua) = user_agent {
        builder = builder.user_agent(ua);
    }
    builder
        .build()
        .ctx("[sync_target] build http client failed")
}

/// 共享同步直连 DNS-Pinned HTTP 客户端：强制 `.no_proxy()`、禁用重定向并钉扎已校验解析地址。
pub(crate) fn build_sync_http_client_pinned(
    user_agent: Option<&str>,
    host: &str,
    resolved: &[SocketAddr],
) -> Result<reqwest::Client, String> {
    let mut builder = reqwest::Client::builder()
        .connect_timeout(SYNC_HTTP_CONNECT_TIMEOUT)
        .timeout(SYNC_HTTP_REQUEST_TIMEOUT)
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .resolve_to_addrs(host, resolved);
    if let Some(ua) = user_agent {
        builder = builder.user_agent(ua);
    }
    builder
        .build()
        .ctx("[sync_target] build pinned http client failed")
}

/// 测试用直连同步客户端辅助函数（强制 `.no_proxy()`）。
#[cfg(test)]
pub(crate) fn build_sync_http_client(user_agent: Option<&str>) -> Result<reqwest::Client, String> {
    build_sync_http_client_with_proxy(user_agent, None)
}

/// 流式有界响应读取：先按 `Content-Length` 快拒，再逐 chunk 累加校验，超限立即中止。
pub(crate) async fn read_response_bounded(
    mut resp: reqwest::Response,
    max_bytes: usize,
    label: &str,
) -> Result<Vec<u8>, String> {
    if let Some(declared_len) = resp.content_length() {
        if declared_len > max_bytes as u64 {
            return Err(format!(
                "[sync_target] {label} response exceeds {max_bytes} bytes (Content-Length={declared_len})"
            ));
        }
    }
    let initial_cap = resp
        .content_length()
        .map(|n| (n as usize).min(max_bytes).min(64 * 1024))
        .unwrap_or(0);
    let mut buf = Vec::with_capacity(initial_cap);
    while let Some(chunk) = resp.chunk().await.map_err(|e| {
        format!(
            "[sync_target] read {label} body failed: {}",
            e.without_url()
        )
    })? {
        if buf.len().saturating_add(chunk.len()) > max_bytes {
            return Err(format!(
                "[sync_target] {label} response exceeds {max_bytes} bytes"
            ));
        }
        buf.extend_from_slice(&chunk);
    }
    Ok(buf)
}

fn env_allows_webdav_private_lan() -> bool {
    std::env::var(WEBDAV_ALLOW_LAN_ENV).ok().is_some_and(|v| {
        let trimmed = v.trim();
        trimmed == "1" || trimmed.eq_ignore_ascii_case("true")
    })
}

fn is_allowed_webdav_ip(ip: IpAddr, allow_private_lan: bool) -> bool {
    if !is_blocked_ip(ip) {
        return true;
    }
    allow_private_lan && crate::commands::safe_http::is_private_lan_ip(ip)
}

fn parse_webdav_host_ip(host_trimmed: &str) -> Option<IpAddr> {
    if let Ok(v4) = host_trimmed.parse::<Ipv4Addr>() {
        return Some(IpAddr::V4(v4));
    }
    if let Some(v6) = host_trimmed
        .strip_prefix('[')
        .and_then(|s| s.strip_suffix(']'))
        .and_then(|inner| inner.parse::<Ipv6Addr>().ok())
    {
        return Some(IpAddr::V6(v6));
    }
    host_trimmed.parse::<Ipv6Addr>().ok().map(IpAddr::V6)
}

/// 校验 WebDAV 端点 URL，并返回 `(parsed_url, is_lan_direct_target)`。
/// 默认（`allow_private_lan == false`）与既有的公网 `https://` 严格策略完全一致；
/// 显式开启 `allow_private_lan` 时允许局域网 NAS（RFC1918 / 非元数据 ULA / `.local`）直连，
/// 同时仍无条件拦截云元数据、链路本地、`0.0.0.0/8`、回环、`.internal` 与内嵌 userinfo。
fn validate_webdav_endpoint_url_with_policy(
    endpoint: &str,
    allow_private_lan: bool,
) -> Result<(reqwest::Url, bool), String> {
    if !allow_private_lan {
        return validate_webdav_endpoint_url(endpoint).map(|u| (u, false));
    }
    if endpoint.is_empty() {
        return Err("[sync_target] endpoint must not be empty".to_string());
    }
    if endpoint
        .chars()
        .any(|c| c.is_control() || c.is_whitespace())
    {
        return Err(format!(
            "[sync_target] endpoint must not contain whitespace or control characters: {}",
            redact_sync_url(endpoint)
        ));
    }
    let Some((scheme, after_scheme)) = endpoint.split_once("://") else {
        return Err(format!(
            "[sync_target] endpoint must use https:// (or http:// for opted-in LAN NAS): {}",
            redact_sync_url(endpoint)
        ));
    };
    let authority = after_scheme
        .split(['/', '?', '#'])
        .next()
        .unwrap_or_default();
    if authority.contains('@') {
        return Err(format!(
            "[sync_target] endpoint must not embed userinfo credentials: {}",
            redact_sync_url(endpoint)
        ));
    }
    let is_https = scheme.eq_ignore_ascii_case("https");
    let is_http = scheme.eq_ignore_ascii_case("http");
    if !(is_https || is_http) {
        return Err(format!(
            "[sync_target] endpoint must use https:// (or http:// for opted-in LAN NAS): {}",
            redact_sync_url(endpoint)
        ));
    }
    let parsed = reqwest::Url::parse(endpoint).map_err(|_| {
        format!(
            "[sync_target] endpoint is not a valid URL: {}",
            redact_sync_url(endpoint)
        )
    })?;
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err(format!(
            "[sync_target] endpoint must not embed userinfo credentials: {}",
            redact_sync_url(endpoint)
        ));
    }
    let raw_host = parsed
        .host_str()
        .map(str::trim)
        .filter(|h| !h.is_empty())
        .ok_or_else(|| {
            format!(
                "[sync_target] endpoint must have a non-empty host: {}",
                redact_sync_url(endpoint)
            )
        })?;
    let host_trimmed = raw_host.trim_end_matches('.');
    let normalized = host_trimmed.to_ascii_lowercase();
    if normalized.is_empty()
        || crate::commands::safe_http::is_cloud_metadata_host(host_trimmed)
        || normalized == "localhost"
        || normalized.ends_with(".localhost")
        || normalized.ends_with(".internal")
    {
        return Err(format!(
            "[sync_target] endpoint host is blocked (loopback/metadata/internal not permitted): {}",
            redact_sync_url(endpoint)
        ));
    }
    if let Some(ip) = parse_webdav_host_ip(host_trimmed) {
        if crate::commands::safe_http::is_private_lan_ip(ip) {
            return Ok((parsed, true));
        }
        if !is_blocked_ip(ip) {
            if !is_https {
                return Err(format!(
                    "[sync_target] public WebDAV endpoint must use https://: {}",
                    redact_sync_url(endpoint)
                ));
            }
            return Ok((parsed, false));
        }
        return Err(format!(
            "[sync_target] endpoint IP is blocked (loopback/link-local/metadata/reserved not permitted): {}",
            redact_sync_url(endpoint)
        ));
    }
    if let Some(prefix) = normalized.strip_suffix(".local") {
        if prefix.is_empty()
            || prefix.starts_with('.')
            || prefix.ends_with('.')
            || prefix == "metadata"
            || prefix.ends_with(".metadata")
        {
            return Err(format!(
                "[sync_target] endpoint host is blocked: {}",
                redact_sync_url(endpoint)
            ));
        }
        return Ok((parsed, true));
    }
    if !is_https {
        return Err(format!(
            "[sync_target] endpoint must use https://: {}",
            redact_sync_url(endpoint)
        ));
    }
    Ok((parsed, false))
}

/// WebDAV 传输目标。
pub struct WebDavTarget {
    endpoint: String,
    root: String,
    credential_ref: String,
    /// 单次同步周期内的瞬态内存凭据缓存（随 WebDavTarget 实例生命周期销毁，避免周期内百次重复 Keyring RPC）。
    cached_auth: tokio::sync::OnceCell<String>,
    retry_policy: RetryPolicy,
    /// 显式允许局域网 NAS（RFC1918 / 非元数据 ULA / `.local`）直连（默认 false，经 `NIKO_WEBDAV_ALLOW_LAN=1|true` 开启）。
    allow_private_lan: bool,
    #[cfg(test)]
    allow_loopback_for_test: bool,
    #[cfg(test)]
    auth_override_for_test: Option<String>,
}

impl WebDavTarget {
    /// 由配置构造（不做 I/O；凭据惰性读取并在单次同步周期内复用，每次请求动态校验并 DNS 钉扎客户端）。
    pub fn new(endpoint: &str, root: &str, credential_ref: &str) -> Self {
        WebDavTarget {
            endpoint: endpoint.trim_end_matches('/').to_string(),
            root: root.trim_matches('/').to_string(),
            credential_ref: credential_ref.to_string(),
            cached_auth: tokio::sync::OnceCell::new(),
            retry_policy: RetryPolicy::default(),
            allow_private_lan: env_allows_webdav_private_lan(),
            #[cfg(test)]
            allow_loopback_for_test: false,
            #[cfg(test)]
            auth_override_for_test: None,
        }
    }

    #[cfg(test)]
    pub(crate) fn with_allow_private_lan(mut self, allow: bool) -> Self {
        self.allow_private_lan = allow;
        self
    }

    #[cfg(test)]
    pub(crate) fn with_retry_policy(mut self, policy: RetryPolicy) -> Self {
        self.retry_policy = policy;
        self
    }

    #[cfg(test)]
    pub(crate) fn allow_loopback_for_test(mut self) -> Self {
        self.allow_loopback_for_test = true;
        self
    }

    #[cfg(test)]
    pub(crate) fn with_test_auth(mut self, auth: impl Into<String>) -> Self {
        self.auth_override_for_test = Some(auth.into());
        self
    }

    /// 换算远端对象 URL。
    fn url_for(&self, path: &str) -> String {
        let suffix = path.trim_start_matches('/');
        if self.root.is_empty() {
            format!("{}/{}", self.endpoint, suffix)
        } else {
            format!("{}/{}/{}", self.endpoint, self.root, suffix)
        }
    }

    /// 惰性取凭据并在当前同步周期内复用（不可用即失败，**不降级为匿名**；强制 `nb:webdav:` 域隔离；经 `spawn_blocking` 避免阻塞异步 worker）。
    async fn authorization(&self) -> Result<String, String> {
        #[cfg(test)]
        if let Some(auth) = &self.auth_override_for_test {
            return Ok(auth.clone());
        }
        self.cached_auth
            .get_or_try_init(|| async {
                require_webdav_credential_ref(&self.credential_ref)
                    .ctx("[sync_target] invalid credential_ref")?;
                let credential_ref = self.credential_ref.clone();
                let raw = crate::panic_guard::run_guarded_blocking(
                    "sync_webdav_read_credential",
                    move || read_secret_sync("", &credential_ref),
                )
                .await?;
                encode_authorization(&raw)
            })
            .await
            .cloned()
    }

    /// 每次请求前做公网 URL 复核 + DNS 预解析 + 非法内网/回环 IP 拦截 + `resolve_to_addrs` 固定（防 DNS rebinding），
    /// 并按 `(host, port, proxy_signature, resolved_addrs)` 复用 45s 短 TTL 已钉扎客户端连接池。
    async fn pinned_http_client(
        &self,
    ) -> Result<(reqwest::Client, Option<WebDavPinnedClientKey>), String> {
        if crate::commands::safe_http::is_air_gap_mode_enabled() {
            let parsed = reqwest::Url::parse(self.endpoint.trim()).map_err(|_| {
                format!(
                    "[SEC-AIRGAP] Air-gap/offline mode is enabled: blocked WebDAV request to invalid endpoint {}",
                    redact_sync_url(&self.endpoint)
                )
            })?;
            crate::commands::safe_http::enforce_air_gap_url(&parsed)?;
        }
        #[cfg(test)]
        if self.allow_loopback_for_test {
            return Ok((build_sync_http_client(None)?, None));
        }
        let (parsed, is_lan_host) =
            validate_webdav_endpoint_url_with_policy(&self.endpoint, self.allow_private_lan)?;
        if !is_lan_host {
            if let Some(proxy_url) =
                crate::commands::safe_http::resolve_configured_proxy_for_url(&parsed)?
            {
                return Ok((
                    build_sync_http_client_with_proxy(None, Some(&proxy_url))?,
                    None,
                ));
            }
        }
        let host = parsed
            .host_str()
            .ok_or_msg("[sync_target] endpoint missing host")?;
        let port = parsed.port_or_known_default().unwrap_or(443);
        let resolved: Vec<SocketAddr> = tokio::net::lookup_host((host, port))
            .await
            .ctx_fmt(format_args!(
                "[sync_target] DNS resolution failed for {}",
                redact_sync_url(&self.endpoint)
            ))?
            .collect();
        let require_private_lan_only = !parsed.scheme().eq_ignore_ascii_case("https");
        pinned_http_client_with_addrs_policy(
            host,
            port,
            &self.endpoint,
            resolved,
            self.allow_private_lan,
            require_private_lan_only,
        )
    }
}

#[cfg(test)]
fn pinned_http_client_with_addrs(
    host: &str,
    port: u16,
    endpoint: &str,
    resolved: Vec<SocketAddr>,
) -> Result<(reqwest::Client, Option<WebDavPinnedClientKey>), String> {
    pinned_http_client_with_addrs_policy(host, port, endpoint, resolved, false, false)
}

fn pinned_http_client_with_addrs_policy(
    host: &str,
    port: u16,
    endpoint: &str,
    mut resolved: Vec<SocketAddr>,
    allow_private_lan: bool,
    require_private_lan_only: bool,
) -> Result<(reqwest::Client, Option<WebDavPinnedClientKey>), String> {
    if resolved.is_empty() {
        return Err(format!(
            "[sync_target] DNS resolution returned no addresses for {}",
            redact_sync_url(endpoint)
        ));
    }
    for addr in &resolved {
        if crate::commands::safe_http::is_air_gap_mode_enabled() && !addr.ip().is_loopback() {
            return Err(format!(
                "[SEC-AIRGAP] Air-gap/offline mode is enabled: blocked WebDAV connection to non-loopback IP ({}): {}",
                addr.ip(),
                redact_sync_url(endpoint)
            ));
        }
        if require_private_lan_only {
            if !(allow_private_lan && crate::commands::safe_http::is_private_lan_ip(addr.ip())) {
                return Err(format!(
                    "[sync_target] plaintext http:// WebDAV endpoint resolved to non-LAN IP ({}): {}",
                    addr.ip(),
                    redact_sync_url(endpoint)
                ));
            }
        } else if !is_allowed_webdav_ip(addr.ip(), allow_private_lan) {
            return Err(format!(
                "[sync_target] endpoint resolved to blocked private/loopback/metadata IP ({}): {}",
                addr.ip(),
                redact_sync_url(endpoint)
            ));
        }
    }
    resolved.sort_unstable();
    resolved.dedup();
    let cache_key = WebDavPinnedClientKey {
        host: host.to_ascii_lowercase(),
        port,
        proxy_signature: if allow_private_lan {
            WEBDAV_LAN_PROXY_SIGNATURE
        } else {
            WEBDAV_PROXY_SIGNATURE
        },
        resolved_addrs: resolved.clone(),
    };
    if let Some(cached) = get_cached_webdav_client(&cache_key) {
        return Ok((cached, Some(cache_key)));
    }
    let client = build_sync_http_client_pinned(None, host, &resolved)?;
    store_cached_webdav_client(cache_key.clone(), client.clone());
    Ok((client, Some(cache_key)))
}

/// 凭据编码：`<user>:<password>` → Basic；已含空格的 `<Scheme> <value>` 原样传递。
///
/// 无冒号且无 Scheme 的值**报错**而非静默透传：凭据通道的配置错误必须暴露，
/// 不能把一个格式非法的字符串当 Authorization 头发出去。
pub fn encode_authorization(raw: &str) -> Result<String, String> {
    if let Some((user, password)) = raw.split_once(':') {
        let token = base64_encode(format!("{user}:{password}").as_bytes());
        return Ok(format!("Basic {token}"));
    }
    match raw.split_once(' ') {
        Some((scheme, value))
            if scheme.eq_ignore_ascii_case("basic") || scheme.eq_ignore_ascii_case("bearer") =>
        {
            if value.trim().is_empty() {
                return Err(
                    "[sync_target] credential has an empty token after the scheme".to_string(),
                );
            }
            Ok(raw.to_string())
        }
        _ => Err(
            "[sync_target] credential must be '<user>:<password>' or an already-encoded '<Scheme> <value>' Authorization header"
                .to_string(),
        ),
    }
}

/// 最小 base64 编码（只为 Authorization 头；不引入额外依赖）。
pub(crate) fn base64_encode(bytes: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(bytes.len().div_ceil(3) * 4);
    for chunk in bytes.chunks(3) {
        let b0 = chunk[0] as u32;
        let b1 = *chunk.get(1).unwrap_or(&0) as u32;
        let b2 = *chunk.get(2).unwrap_or(&0) as u32;
        let triple = (b0 << 16) | (b1 << 8) | b2;
        out.push(TABLE[((triple >> 18) & 0x3f) as usize] as char);
        out.push(TABLE[((triple >> 12) & 0x3f) as usize] as char);
        out.push(if chunk.len() > 1 {
            TABLE[((triple >> 6) & 0x3f) as usize] as char
        } else {
            '='
        });
        out.push(if chunk.len() > 2 {
            TABLE[(triple & 0x3f) as usize] as char
        } else {
            '='
        });
    }
    out
}

/// 校验 PROPFIND 响应状态与 `Content-Type`（DEF-W2-030）：
/// 严格要求 `207 Multi-Status` 且为 XML 媒体类型，拒绝把 HTTP 200 HTML 登录/代理拦截页误当合法远端列表。
pub(crate) fn validate_propfind_response(
    status: reqwest::StatusCode,
    content_type: Option<&str>,
    redacted_url: &str,
) -> Result<(), String> {
    if status.as_u16() != 207 {
        return Err(format!(
            "[sync_target] PROPFIND {redacted_url} returned {status} (expected 207 Multi-Status)"
        ));
    }
    let raw_ct = content_type.unwrap_or("").trim();
    let media_type = raw_ct
        .split(';')
        .next()
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();
    let is_xml = (media_type == "application/xml"
        || media_type == "text/xml"
        || media_type.ends_with("+xml"))
        && !media_type.contains("html");
    if !is_xml {
        return Err(format!(
            "[sync_target] PROPFIND {redacted_url} returned non-XML Content-Type '{raw_ct}' (expected application/xml or text/xml)"
        ));
    }
    Ok(())
}

/// 解析 XML 标签头得到 `(is_closing, is_self_closing, local_name_lowercase)`，兼容任意合法命名空间前缀。
fn parse_xml_tag_local_name(tag_inner: &str) -> Option<(bool, bool, String)> {
    let trimmed = tag_inner.trim();
    if trimmed.is_empty() || trimmed.starts_with('?') || trimmed.starts_with('!') {
        return None;
    }
    let (is_closing, rest) = if let Some(stripped) = trimmed.strip_prefix('/') {
        (true, stripped.trim_start())
    } else {
        (false, trimmed)
    };
    let is_self_closing = !is_closing && trimmed.ends_with('/');
    let raw_name = rest
        .split(|c: char| c.is_ascii_whitespace() || c == '/')
        .next()
        .unwrap_or("");
    if raw_name.is_empty() {
        return None;
    }
    let local = match raw_name.rsplit_once(':') {
        Some((prefix, local))
            if !prefix.is_empty()
                && !local.is_empty()
                && prefix
                    .chars()
                    .all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '-' | '.')) =>
        {
            local
        }
        Some(_) => return None,
        None => raw_name,
    };
    if !local
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '-'))
    {
        return None;
    }
    Some((is_closing, is_self_closing, local.to_ascii_lowercase()))
}

fn is_safe_webdav_href(raw: &str) -> bool {
    let trimmed = raw.trim();
    if trimmed.is_empty()
        || trimmed.contains('\\')
        || trimmed.chars().any(|c| c == '\0' || c.is_control())
    {
        return false;
    }
    let lowered = trimmed.to_ascii_lowercase();
    if lowered.starts_with("//") {
        return false;
    }
    if let Some((scheme, _)) = lowered.split_once(':') {
        // 仅允许 http/https 绝对 URL 或不含 scheme 的路径（拒绝 javascript:/file:/data: 等）。
        if !scheme.contains('/') && scheme != "http" && scheme != "https" {
            return false;
        }
    }
    let path_part = trimmed.split(['?', '#']).next().unwrap_or(trimmed);
    for seg in path_part.split('/') {
        let seg_lower = seg.to_ascii_lowercase();
        if seg_lower == ".." || seg_lower == "%2e%2e" || seg_lower == ".%2e" || seg_lower == "%2e."
        {
            return false;
        }
    }
    true
}

fn verify_href_origin_matches_endpoint(href: &str, endpoint: &str) -> Result<(), String> {
    let lowered = href.to_ascii_lowercase();
    if !(lowered.starts_with("http://") || lowered.starts_with("https://")) {
        return Ok(());
    }
    let href_url = reqwest::Url::parse(href)
        .map_err(|_| "[sync_target] PROPFIND returned malformed absolute href URL".to_string())?;
    let endpoint_url = reqwest::Url::parse(endpoint)
        .map_err(|_| "[sync_target] invalid WebDAV endpoint URL".to_string())?;
    let same_scheme = href_url
        .scheme()
        .eq_ignore_ascii_case(endpoint_url.scheme());
    let same_host = href_url
        .host_str()
        .zip(endpoint_url.host_str())
        .is_some_and(|(a, b)| a.eq_ignore_ascii_case(b));
    let same_port = href_url.port_or_known_default() == endpoint_url.port_or_known_default();
    if !(same_scheme && same_host && same_port) {
        return Err(
            "[sync_target] PROPFIND returned cross-origin href outside configured endpoint"
                .to_string(),
        );
    }
    Ok(())
}

/// 从 WebDAV multistatus 响应中按本地标签名抽取 `<*:response>` 内的 `<*:href>` 值（DEF-W2-030）。
///
/// 兼容任意 XML 命名空间前缀（如 `d:` / `D:` / `ns0:` / `dav:` / `lp1:` / 默认命名空间）且大小写无关，
/// 同时过滤路径穿越（`..` / `%2e%2e`）、控制字符与非法 scheme。
#[cfg(test)]
pub fn extract_hrefs(xml: &str) -> Vec<String> {
    let (_, hrefs) = scan_webdav_multistatus(xml);
    hrefs
        .into_iter()
        .filter(|href| is_safe_webdav_href(href))
        .collect()
}

fn scan_webdav_multistatus(xml: &str) -> (bool, Vec<String>) {
    let mut has_multistatus = false;
    let mut response_depth: usize = 0;
    let mut found: Vec<String> = Vec::new();
    let mut cursor = 0usize;

    while let Some(open_rel) = xml[cursor..].find('<') {
        let open = cursor + open_rel;
        if xml[open..].starts_with("<!--") {
            let Some(comment_end) = xml[open + 4..].find("-->") else {
                break;
            };
            cursor = open + 4 + comment_end + 3;
            continue;
        }
        let Some(close_rel) = xml[open..].find('>') else {
            break;
        };
        let close = open + close_rel;
        let tag_inner = &xml[open + 1..close];
        let Some((is_closing, is_self_closing, local)) = parse_xml_tag_local_name(tag_inner) else {
            cursor = close + 1;
            continue;
        };
        if local == "multistatus" && !is_closing {
            has_multistatus = true;
            cursor = close + 1;
            continue;
        }
        if local == "response" {
            if is_closing {
                response_depth = response_depth.saturating_sub(1);
            } else if !is_self_closing {
                response_depth += 1;
            }
            cursor = close + 1;
            continue;
        }
        if local == "href" && !is_closing && !is_self_closing && response_depth > 0 {
            let content_start = close + 1;
            let mut search = content_start;
            let mut matched_end: Option<(usize, usize)> = None;
            while let Some(end_rel) = xml[search..].find("</") {
                let end_open = search + end_rel;
                let Some(end_close_rel) = xml[end_open..].find('>') else {
                    break;
                };
                let end_close = end_open + end_close_rel;
                if let Some((true, _, close_local)) =
                    parse_xml_tag_local_name(&xml[end_open + 1..end_close])
                {
                    if close_local == "href" {
                        matched_end = Some((end_open, end_close + 1));
                        break;
                    }
                }
                search = end_close + 1;
            }
            let Some((end_open, next_cursor)) = matched_end else {
                break;
            };
            let value = xml[content_start..end_open].trim().to_string();
            if !value.is_empty() {
                found.push(value);
            }
            cursor = next_cursor;
            continue;
        }
        cursor = close + 1;
    }

    (has_multistatus, found)
}

pub(crate) fn parse_propfind_hrefs(xml: &str, endpoint: &str) -> Result<Vec<String>, String> {
    let (has_multistatus, raw_hrefs) = scan_webdav_multistatus(xml);
    if !has_multistatus {
        return Err(
            "[sync_target] PROPFIND XML body is missing WebDAV <multistatus> root element"
                .to_string(),
        );
    }
    let mut validated = Vec::with_capacity(raw_hrefs.len());
    for href in raw_hrefs {
        if !is_safe_webdav_href(&href) {
            return Err(format!(
                "[sync_target] PROPFIND returned unsafe href path: {}",
                redact_sync_url(&href)
            ));
        }
        verify_href_origin_matches_endpoint(&href, endpoint)?;
        validated.push(href);
    }
    Ok(validated)
}

enum WebDavSendOutcome {
    Response(reqwest::Response),
    Retry(String),
    FailFast(String),
}

fn webdav_status_is_retryable(
    method_label: &str,
    status: reqwest::StatusCode,
    attempt: usize,
    msg: &str,
) -> bool {
    if is_retryable_http_status(status.as_u16()) {
        log::warn!(
            "[sync_target] retryable WebDAV {method_label} status {} (attempt {attempt}): {msg}",
            status.as_u16()
        );
        true
    } else {
        false
    }
}

impl WebDavTarget {
    #[allow(clippy::too_many_arguments)]
    async fn execute_webdav_attempt(
        &self,
        method: reqwest::Method,
        method_label: &str,
        url_ref: &str,
        redacted_ref: &str,
        auth_ref: &str,
        depth: Option<&str>,
        body: Option<Vec<u8>>,
        attempt: usize,
    ) -> WebDavSendOutcome {
        let (client, cache_key) = match self.pinned_http_client().await {
            Ok(pair) => pair,
            Err(err) => return WebDavSendOutcome::FailFast(err),
        };
        let mut req = client
            .request(method, url_ref)
            .header("Authorization", auth_ref);
        if let Some(d) = depth {
            req = req.header("Depth", d);
        }
        if let Some(payload) = body {
            req = req
                .header("Content-Type", "application/octet-stream")
                .body(payload);
        }
        match req.send().await {
            Ok(resp) => WebDavSendOutcome::Response(resp),
            Err(e) => {
                evict_cached_webdav_client(&cache_key);
                let retryable = is_retryable_reqwest_error(&e);
                let msg = format!(
                    "[sync_target] {method_label} {redacted_ref} failed: {}",
                    e.without_url()
                );
                if retryable {
                    log::warn!(
                        "[sync_target] transient WebDAV {method_label} error (attempt {attempt}): {msg}"
                    );
                    WebDavSendOutcome::Retry(msg)
                } else {
                    WebDavSendOutcome::FailFast(msg)
                }
            }
        }
    }
}

impl SyncTarget for WebDavTarget {
    async fn list(&self, path: &str) -> Result<Vec<String>, String> {
        // 先校验端点与 DNS/SSRF，再读取凭据，防止 SSRF 端点触发凭据库访问。
        let _ = self.pinned_http_client().await?;
        let method =
            reqwest::Method::from_bytes(b"PROPFIND").ctx("[sync_target] PROPFIND method failed")?;
        let method_ref = &method;
        let url = self.url_for(path);
        let url_ref = url.as_str();
        let redacted = redact_sync_url(&url);
        let redacted_ref = redacted.as_str();
        let auth = self.authorization().await?;
        let auth_ref = auth.as_str();
        let endpoint_ref = self.endpoint.as_str();
        retry_async_with_backoff(
            self.retry_policy.max_attempts,
            self.retry_policy.base_delay_ms,
            move |attempt| async move {
                let response = match self
                    .execute_webdav_attempt(
                        method_ref.clone(),
                        "PROPFIND",
                        url_ref,
                        redacted_ref,
                        auth_ref,
                        Some("1"),
                        None,
                        attempt,
                    )
                    .await
                {
                    WebDavSendOutcome::Response(resp) => resp,
                    WebDavSendOutcome::Retry(msg) => return RetryStep::Retry(msg),
                    WebDavSendOutcome::FailFast(msg) => return RetryStep::FailFast(msg),
                };
                let status = response.status();
                let content_type = response
                    .headers()
                    .get(reqwest::header::CONTENT_TYPE)
                    .and_then(|v| v.to_str().ok())
                    .map(|s| s.to_string());
                if let Err(err) =
                    validate_propfind_response(status, content_type.as_deref(), redacted_ref)
                {
                    return if webdav_status_is_retryable("PROPFIND", status, attempt, &err) {
                        RetryStep::Retry(err)
                    } else {
                        RetryStep::FailFast(err)
                    };
                }
                let bytes = match read_response_bounded(
                    response,
                    SYNC_MAX_METADATA_BYTES,
                    "PROPFIND",
                )
                .await
                {
                    Ok(bytes) => bytes,
                    Err(err) => return RetryStep::FailFast(err),
                };
                let body = match String::from_utf8(bytes)
                    .ctx("[sync_target] PROPFIND body is not UTF-8")
                {
                    Ok(body) => body,
                    Err(err) => return RetryStep::FailFast(err),
                };
                match parse_propfind_hrefs(&body, endpoint_ref) {
                    Ok(hrefs) => RetryStep::Done(hrefs),
                    Err(err) => RetryStep::FailFast(err),
                }
            },
        )
        .await
    }

    async fn get(&self, path: &str) -> Result<Vec<u8>, String> {
        let _ = self.pinned_http_client().await?;
        let url = self.url_for(path);
        let url_ref = url.as_str();
        let redacted = redact_sync_url(&url);
        let redacted_ref = redacted.as_str();
        let auth = self.authorization().await?;
        let auth_ref = auth.as_str();
        let max_bytes = if path.ends_with(REMOTE_MANIFEST_FILE) {
            SYNC_MAX_METADATA_BYTES
        } else {
            SYNC_MAX_BLOB_BYTES
        };
        retry_async_with_backoff(
            self.retry_policy.max_attempts,
            self.retry_policy.base_delay_ms,
            move |attempt| async move {
                let response = match self
                    .execute_webdav_attempt(
                        reqwest::Method::GET,
                        "GET",
                        url_ref,
                        redacted_ref,
                        auth_ref,
                        None,
                        None,
                        attempt,
                    )
                    .await
                {
                    WebDavSendOutcome::Response(resp) => resp,
                    WebDavSendOutcome::Retry(msg) => return RetryStep::Retry(msg),
                    WebDavSendOutcome::FailFast(msg) => return RetryStep::FailFast(msg),
                };
                let status = response.status();
                if !status.is_success() {
                    let msg = format!("[sync_target] GET {redacted_ref} returned {status}");
                    return if webdav_status_is_retryable("GET", status, attempt, &msg) {
                        RetryStep::Retry(msg)
                    } else {
                        RetryStep::FailFast(msg)
                    };
                }
                match read_response_bounded(response, max_bytes, "GET").await {
                    Ok(bytes) => RetryStep::Done(bytes),
                    Err(err) => RetryStep::FailFast(err),
                }
            },
        )
        .await
    }

    async fn put(&self, path: &str, bytes: &[u8]) -> Result<(), String> {
        assert_remote_key_allowed(path)?;
        let _ = self.pinned_http_client().await?;
        let url = self.url_for(path);
        let url_ref = url.as_str();
        let redacted = redact_sync_url(&url);
        let redacted_ref = redacted.as_str();
        let auth = self.authorization().await?;
        let auth_ref = auth.as_str();
        retry_async_with_backoff(
            self.retry_policy.max_attempts,
            self.retry_policy.base_delay_ms,
            move |attempt| async move {
                let response = match self
                    .execute_webdav_attempt(
                        reqwest::Method::PUT,
                        "PUT",
                        url_ref,
                        redacted_ref,
                        auth_ref,
                        None,
                        Some(bytes.to_vec()),
                        attempt,
                    )
                    .await
                {
                    WebDavSendOutcome::Response(resp) => resp,
                    WebDavSendOutcome::Retry(msg) => return RetryStep::Retry(msg),
                    WebDavSendOutcome::FailFast(msg) => return RetryStep::FailFast(msg),
                };
                let status = response.status();
                if !status.is_success() {
                    let msg = format!("[sync_target] PUT {redacted_ref} returned {status}");
                    return if webdav_status_is_retryable("PUT", status, attempt, &msg) {
                        RetryStep::Retry(msg)
                    } else {
                        RetryStep::FailFast(msg)
                    };
                }
                RetryStep::Done(())
            },
        )
        .await
    }

    async fn exists(&self, path: &str) -> Result<bool, String> {
        assert_remote_key_allowed(path)?;
        let _ = self.pinned_http_client().await?;
        let url = self.url_for(path);
        let url_ref = url.as_str();
        let redacted = redact_sync_url(&url);
        let redacted_ref = redacted.as_str();
        let auth = self.authorization().await?;
        let auth_ref = auth.as_str();
        retry_async_with_backoff(
            self.retry_policy.max_attempts,
            self.retry_policy.base_delay_ms,
            move |attempt| async move {
                let response = match self
                    .execute_webdav_attempt(
                        reqwest::Method::HEAD,
                        "HEAD",
                        url_ref,
                        redacted_ref,
                        auth_ref,
                        None,
                        None,
                        attempt,
                    )
                    .await
                {
                    WebDavSendOutcome::Response(resp) => resp,
                    WebDavSendOutcome::Retry(msg) => return RetryStep::Retry(msg),
                    WebDavSendOutcome::FailFast(msg) => return RetryStep::FailFast(msg),
                };
                let status = response.status();
                if status.is_success() {
                    return RetryStep::Done(true);
                }
                if matches!(status.as_u16(), 404 | 405 | 501) {
                    return RetryStep::Done(false);
                }
                let msg = format!("[sync_target] HEAD {redacted_ref} returned {status}");
                if webdav_status_is_retryable("HEAD", status, attempt, &msg) {
                    RetryStep::Retry(msg)
                } else {
                    RetryStep::FailFast(msg)
                }
            },
        )
        .await
    }
}

#[cfg(test)]
#[path = "sync_target_webdav_s02_tests.rs"]
mod s02_security_tests;

#[cfg(test)]
#[path = "sync_target_webdav_tests.rs"]
mod sync_target_webdav_coverage_tests;

#[cfg(test)]
#[path = "sync_target_webdav_w3c2_tests.rs"]
mod w3c2_tests;

#[cfg(test)]
#[path = "sync_target_webdav_w3c3_tests.rs"]
mod w3c3_tests;

#[cfg(test)]
#[path = "sync_target_webdav_w3c5_tests.rs"]
mod w3c5_tests;

#[cfg(test)]
mod w2d_proxy_lan_tests {
    use super::*;
    use crate::tauri_test_harness::global_test_serial_async;

    pub(super) struct EnvRestore(Vec<(&'static str, Option<String>)>);

    impl EnvRestore {
        pub(super) fn clear(keys: &[&'static str]) -> Self {
            let mut saved = Vec::with_capacity(keys.len());
            for &key in keys {
                saved.push((key, std::env::var(key).ok()));
                std::env::remove_var(key);
            }
            Self(saved)
        }
    }

    impl Drop for EnvRestore {
        fn drop(&mut self) {
            for (k, v) in self.0.drain(..) {
                if let Some(val) = v {
                    std::env::set_var(k, val);
                } else {
                    std::env::remove_var(k);
                }
            }
        }
    }

    #[test]
    fn w2d_webdav_lan_opt_in_allows_rfc1918_and_ula_while_blocking_metadata_and_loopback() {
        // 默认策略（未开启 LAN opt-in）仍拒绝全部私网 IP 与 .local
        assert!(
            validate_webdav_endpoint_url_with_policy("https://192.168.1.10/dav", false).is_err()
        );
        assert!(
            validate_webdav_endpoint_url_with_policy("http://192.168.1.10:5005/dav", false)
                .is_err()
        );

        // 开启 LAN opt-in 后允许 RFC1918 / ULA / .local，并标记为局域网直连目标
        for ok_lan in [
            "https://192.168.1.10:5006/dav",
            "http://192.168.1.10:5005/dav",
            "https://10.0.0.8/dav",
            "http://172.16.5.2:8080/dav",
            "http://[fd12:3456::10]:5005/dav",
            "https://nas.local/dav",
            "http://nas.local:5005/dav",
        ] {
            let (_, is_lan) = validate_webdav_endpoint_url_with_policy(ok_lan, true)
                .unwrap_or_else(|e| panic!("expected opted-in LAN URL allowed ({ok_lan}): {e}"));
            assert!(is_lan, "expected is_lan=true for {ok_lan}");
        }

        // 即使开启 LAN opt-in，云元数据 / 链路本地 / 0.0.0.0 / 回环 / CGNAT / 公网明文 HTTP 仍无条件拦截
        for blocked in [
            "https://169.254.169.254/latest/meta-data",
            "http://169.254.169.254/latest/meta-data",
            "https://[fe80::1]/dav",
            "http://[fd00:ec2::254]/dav",
            "http://0.0.0.0/dav",
            "http://127.0.0.1:5005/dav",
            "https://[::1]/dav",
            "https://localhost/dav",
            "https://metadata.google.internal/dav",
            "http://100.64.0.1/dav",
            "http://dav.example.com/dav",
        ] {
            assert!(
                validate_webdav_endpoint_url_with_policy(blocked, true).is_err(),
                "must remain blocked even with LAN opt-in: {blocked}"
            );
        }

        // DNS 钉扎层：allow_private_lan=true 放行 RFC1918/ULA，继续拦截元数据/回环/链路本地/0.0.0.0；
        // 且明文 http://（require_private_lan_only=true）若 DNS 劫持解析到公网 IP 必须拦截
        let lan_addr = SocketAddr::new(IpAddr::V4(Ipv4Addr::new(192, 168, 1, 50)), 5005);
        let (_client, key) = pinned_http_client_with_addrs_policy(
            "nas.local",
            5005,
            "http://nas.local:5005/dav",
            vec![lan_addr],
            true,
            true,
        )
        .expect("opted-in LAN pinned client must succeed");
        assert_eq!(
            key.as_ref().map(|k| k.proxy_signature),
            Some(WEBDAV_LAN_PROXY_SIGNATURE)
        );
        evict_cached_webdav_client(&key);

        for forbidden_ip in [
            IpAddr::V4(Ipv4Addr::new(169, 254, 169, 254)),
            IpAddr::V4(Ipv4Addr::new(0, 0, 0, 0)),
            IpAddr::V4(Ipv4Addr::LOCALHOST),
            IpAddr::V6("fe80::1".parse().unwrap()),
            IpAddr::V6("fd00:ec2::254".parse().unwrap()),
            // F-B01: 明文 http://.local 解析到公网 IP 必须拒绝，防止凭据明文外泄
            IpAddr::V4(Ipv4Addr::new(93, 184, 216, 34)),
            IpAddr::V6("2001:4860:4860::8888".parse().unwrap()),
        ] {
            assert!(
                pinned_http_client_with_addrs_policy(
                    "nas.local",
                    5005,
                    "http://nas.local:5005/dav",
                    vec![SocketAddr::new(forbidden_ip, 5005)],
                    true,
                    true,
                )
                .is_err(),
                "forbidden IP {forbidden_ip} must be rejected for plaintext http:// LAN WebDAV"
            );
        }
    }

    #[tokio::test]
    async fn w2d_webdav_respects_https_proxy_for_public_targets_and_env_lan_flag() {
        let _serial = global_test_serial_async().await;
        let _env = EnvRestore::clear(&[
            "HTTPS_PROXY",
            "https_proxy",
            "HTTP_PROXY",
            "http_proxy",
            "ALL_PROXY",
            "all_proxy",
            "NO_PROXY",
            "no_proxy",
            WEBDAV_ALLOW_LAN_ENV,
        ]);

        // 1) 公网 WebDAV 在配置 HTTPS_PROXY 且未命中 NO_PROXY 时返回非缓存代理客户端（无需先直连 DNS）
        std::env::set_var("HTTPS_PROXY", "http://127.0.0.1:8756");
        let pub_target = WebDavTarget::new(
            "https://nonexistent-webdav-proxy-test.invalid/dav",
            "root",
            "nb:webdav:test",
        );
        let (_client, cache_key) = pub_target
            .pinned_http_client()
            .await
            .expect("public WebDAV should honor configured HTTPS_PROXY");
        assert!(cache_key.is_none());

        // 2) 通过环境变量显式开启 LAN NAS 支持，且即使配置了 HTTP_PROXY/HTTPS_PROXY 仍直连 LAN
        std::env::set_var(WEBDAV_ALLOW_LAN_ENV, "1");
        let lan_target = WebDavTarget::new("http://192.168.1.99:5005/dav", "root", "nb:webdav:nas");
        assert!(lan_target.allow_private_lan);
        let (_lan_client, lan_key) = lan_target
            .pinned_http_client()
            .await
            .expect("opted-in LAN WebDAV must bypass proxy and pin directly");
        assert_eq!(
            lan_key.as_ref().map(|k| k.proxy_signature),
            Some(WEBDAV_LAN_PROXY_SIGNATURE)
        );
        evict_cached_webdav_client(&lan_key);

        // 3) 显式 with_allow_private_lan(false) 即使环境变量开启也保持拒绝
        let denied = WebDavTarget::new("http://192.168.1.99:5005/dav", "root", "nb:webdav:nas")
            .with_allow_private_lan(false);
        assert!(denied.pinned_http_client().await.is_err());
    }
}
