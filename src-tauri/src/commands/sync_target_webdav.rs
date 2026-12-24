// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

//! WebDAV 传输目标与共享 Sync HTTP / Base64 基础设施（自 `sync_target.rs` 剥离）。

use std::collections::HashMap;
use std::net::SocketAddr;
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

/// 共享同步 HTTP 客户端：统一连接超时（10s）、请求超时（60s）、禁用环境代理与一切 HTTP 重定向，
/// 防止跨源 3xx 重定向或代理劫持导致 Authorization 凭据泄露或 SSRF。
pub(crate) fn build_sync_http_client(user_agent: Option<&str>) -> Result<reqwest::Client, String> {
    let mut builder = reqwest::Client::builder()
        .connect_timeout(SYNC_HTTP_CONNECT_TIMEOUT)
        .timeout(SYNC_HTTP_REQUEST_TIMEOUT)
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none());
    if let Some(ua) = user_agent {
        builder = builder.user_agent(ua);
    }
    builder
        .build()
        .ctx("[sync_target] build http client failed")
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

/// WebDAV 传输目标。
pub struct WebDavTarget {
    endpoint: String,
    root: String,
    credential_ref: String,
    /// 单次同步周期内的瞬态内存凭据缓存（随 WebDavTarget 实例生命周期销毁，避免周期内百次重复 Keyring RPC）。
    cached_auth: tokio::sync::OnceCell<String>,
    retry_policy: RetryPolicy,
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
            #[cfg(test)]
            allow_loopback_for_test: false,
            #[cfg(test)]
            auth_override_for_test: None,
        }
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
        let parsed = validate_webdav_endpoint_url(&self.endpoint)?;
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
        pinned_http_client_with_addrs(host, port, &self.endpoint, resolved)
    }
}

fn pinned_http_client_with_addrs(
    host: &str,
    port: u16,
    endpoint: &str,
    mut resolved: Vec<SocketAddr>,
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
        if is_blocked_ip(addr.ip()) {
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
        proxy_signature: WEBDAV_PROXY_SIGNATURE,
        resolved_addrs: resolved.clone(),
    };
    if let Some(cached) = get_cached_webdav_client(&cache_key) {
        return Ok((cached, Some(cache_key)));
    }
    let client = reqwest::Client::builder()
        .connect_timeout(SYNC_HTTP_CONNECT_TIMEOUT)
        .timeout(SYNC_HTTP_REQUEST_TIMEOUT)
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .resolve_to_addrs(host, &resolved)
        .build()
        .ctx("[sync_target] build pinned http client failed")?;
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
                let (client, cache_key) = match self.pinned_http_client().await {
                    Ok(pair) => pair,
                    Err(err) => return RetryStep::FailFast(err),
                };
                let response = match client
                    .request(method_ref.clone(), url_ref)
                    .header("Authorization", auth_ref)
                    .header("Depth", "1")
                    .send()
                    .await
                {
                    Ok(resp) => resp,
                    Err(e) => {
                        evict_cached_webdav_client(&cache_key);
                        let retryable = is_retryable_reqwest_error(&e);
                        let msg = format!(
                            "[sync_target] PROPFIND {redacted_ref} failed: {}",
                            e.without_url()
                        );
                        return if retryable {
                            log::warn!(
                                "[sync_target] transient WebDAV PROPFIND error (attempt {attempt}): {msg}"
                            );
                            RetryStep::Retry(msg)
                        } else {
                            RetryStep::FailFast(msg)
                        };
                    }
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
                    return if is_retryable_http_status(status.as_u16()) {
                        log::warn!(
                            "[sync_target] retryable WebDAV PROPFIND status {} (attempt {attempt}): {err}",
                            status.as_u16()
                        );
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
                let (client, cache_key) = match self.pinned_http_client().await {
                    Ok(pair) => pair,
                    Err(err) => return RetryStep::FailFast(err),
                };
                let response = match client
                    .get(url_ref)
                    .header("Authorization", auth_ref)
                    .send()
                    .await
                {
                    Ok(resp) => resp,
                    Err(e) => {
                        evict_cached_webdav_client(&cache_key);
                        let retryable = is_retryable_reqwest_error(&e);
                        let msg = format!(
                            "[sync_target] GET {redacted_ref} failed: {}",
                            e.without_url()
                        );
                        return if retryable {
                            log::warn!(
                                "[sync_target] transient WebDAV GET error (attempt {attempt}): {msg}"
                            );
                            RetryStep::Retry(msg)
                        } else {
                            RetryStep::FailFast(msg)
                        };
                    }
                };
                let status = response.status();
                if !status.is_success() {
                    let msg = format!("[sync_target] GET {redacted_ref} returned {status}");
                    return if is_retryable_http_status(status.as_u16()) {
                        log::warn!(
                            "[sync_target] retryable WebDAV GET status {} (attempt {attempt}): {msg}",
                            status.as_u16()
                        );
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
                let (client, cache_key) = match self.pinned_http_client().await {
                    Ok(pair) => pair,
                    Err(err) => return RetryStep::FailFast(err),
                };
                let response = match client
                    .put(url_ref)
                    .header("Authorization", auth_ref)
                    .header("Content-Type", "application/octet-stream")
                    .body(bytes.to_vec())
                    .send()
                    .await
                {
                    Ok(resp) => resp,
                    Err(e) => {
                        evict_cached_webdav_client(&cache_key);
                        let retryable = is_retryable_reqwest_error(&e);
                        let msg = format!(
                            "[sync_target] PUT {redacted_ref} failed: {}",
                            e.without_url()
                        );
                        return if retryable {
                            log::warn!(
                                "[sync_target] transient WebDAV PUT error (attempt {attempt}): {msg}"
                            );
                            RetryStep::Retry(msg)
                        } else {
                            RetryStep::FailFast(msg)
                        };
                    }
                };
                let status = response.status();
                if !status.is_success() {
                    let msg = format!("[sync_target] PUT {redacted_ref} returned {status}");
                    return if is_retryable_http_status(status.as_u16()) {
                        log::warn!(
                            "[sync_target] retryable WebDAV PUT status {} (attempt {attempt}): {msg}",
                            status.as_u16()
                        );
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
                let (client, cache_key) = match self.pinned_http_client().await {
                    Ok(pair) => pair,
                    Err(err) => return RetryStep::FailFast(err),
                };
                let response = match client
                    .head(url_ref)
                    .header("Authorization", auth_ref)
                    .send()
                    .await
                {
                    Ok(resp) => resp,
                    Err(e) => {
                        evict_cached_webdav_client(&cache_key);
                        let retryable = is_retryable_reqwest_error(&e);
                        let msg = format!(
                            "[sync_target] HEAD {redacted_ref} failed: {}",
                            e.without_url()
                        );
                        return if retryable {
                            log::warn!(
                                "[sync_target] transient WebDAV HEAD error (attempt {attempt}): {msg}"
                            );
                            RetryStep::Retry(msg)
                        } else {
                            RetryStep::FailFast(msg)
                        };
                    }
                };
                let status = response.status();
                if status.is_success() {
                    return RetryStep::Done(true);
                }
                if matches!(status.as_u16(), 404 | 405 | 501) {
                    return RetryStep::Done(false);
                }
                let msg = format!("[sync_target] HEAD {redacted_ref} returned {status}");
                if is_retryable_http_status(status.as_u16()) {
                    log::warn!(
                        "[sync_target] retryable WebDAV HEAD status {} (attempt {attempt}): {msg}",
                        status.as_u16()
                    );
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
