// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

//! WebDAV 传输目标与共享 Sync HTTP / Base64 基础设施（自 `sync_target.rs` 剥离）。

use std::net::SocketAddr;
use std::time::Duration;

use super::sync_target::{assert_remote_key_allowed, SyncTarget, REMOTE_MANIFEST_FILE};
use super::sync_target_decision::redact_sync_url;
use super::sync_target_decision_config::validate_webdav_endpoint_url;
use crate::commands::secret_store::{read_secret_sync, require_webdav_credential_ref};
use crate::commands::web_fetch::is_blocked_ip;

const SYNC_HTTP_CONNECT_TIMEOUT: Duration = Duration::from_secs(10);
const SYNC_HTTP_REQUEST_TIMEOUT: Duration = Duration::from_secs(60);
pub(crate) const SYNC_MAX_METADATA_BYTES: usize = 4 * 1024 * 1024;
pub(crate) const SYNC_MAX_BLOB_BYTES: usize = 64 * 1024 * 1024;
pub(crate) const SYNC_MAX_GITHUB_B64_JSON_BYTES: usize = 90 * 1024 * 1024;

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
        .map_err(|e| format!("[sync_target] build http client failed: {e}"))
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
    client: Result<reqwest::Client, String>,
    #[cfg(test)]
    allow_loopback_for_test: bool,
}

impl WebDavTarget {
    /// 由配置构造（不做 I/O；凭据惰性读取，HTTP 客户端在实例生命周期内复用）。
    pub fn new(endpoint: &str, root: &str, credential_ref: &str) -> Self {
        WebDavTarget {
            endpoint: endpoint.trim_end_matches('/').to_string(),
            root: root.trim_matches('/').to_string(),
            credential_ref: credential_ref.to_string(),
            client: build_sync_http_client(None),
            #[cfg(test)]
            allow_loopback_for_test: false,
        }
    }

    #[cfg(test)]
    pub(crate) fn allow_loopback_for_test(mut self) -> Self {
        self.allow_loopback_for_test = true;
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

    /// 惰性取凭据（不可用即失败，**不降级为匿名**；强制 `nb:webdav:` 域隔离；经 `spawn_blocking` 避免阻塞异步 worker）。
    async fn authorization(&self) -> Result<String, String> {
        require_webdav_credential_ref(&self.credential_ref)
            .map_err(|e| format!("[sync_target] invalid credential_ref: {e}"))?;
        let credential_ref = self.credential_ref.clone();
        let raw = tokio::task::spawn_blocking(move || read_secret_sync("", &credential_ref))
            .await
            .map_err(|e| format!("[sync_target] credential read task join error: {e}"))??;
        encode_authorization(&raw)
    }

    /// 每次请求前做公网 URL 复核 + DNS 预解析 + 非法内网/回环 IP 拦截 + `resolve_to_addrs` 固定（防 DNS rebinding）。
    async fn pinned_http_client(&self) -> Result<reqwest::Client, String> {
        #[cfg(test)]
        if self.allow_loopback_for_test {
            return self.client.clone();
        }
        let parsed = validate_webdav_endpoint_url(&self.endpoint)?;
        let host = parsed
            .host_str()
            .ok_or_else(|| "[sync_target] endpoint missing host".to_string())?;
        let port = parsed.port_or_known_default().unwrap_or(443);
        let resolved: Vec<SocketAddr> = tokio::net::lookup_host((host, port))
            .await
            .map_err(|e| {
                format!(
                    "[sync_target] DNS resolution failed for {}: {e}",
                    redact_sync_url(&self.endpoint)
                )
            })?
            .collect();
        if resolved.is_empty() {
            return Err(format!(
                "[sync_target] DNS resolution returned no addresses for {}",
                redact_sync_url(&self.endpoint)
            ));
        }
        for addr in &resolved {
            if is_blocked_ip(addr.ip()) {
                return Err(format!(
                    "[sync_target] endpoint resolved to blocked private/loopback/metadata IP ({}): {}",
                    addr.ip(),
                    redact_sync_url(&self.endpoint)
                ));
            }
        }
        reqwest::Client::builder()
            .connect_timeout(SYNC_HTTP_CONNECT_TIMEOUT)
            .timeout(SYNC_HTTP_REQUEST_TIMEOUT)
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .resolve_to_addrs(host, &resolved)
            .build()
            .map_err(|e| format!("[sync_target] build pinned http client failed: {e}"))
    }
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

/// 从 WebDAV multistatus 响应中抽取 `<href>` 值。
///
/// 刻意不引入 XML 解析依赖：只需对象键清单，而标签名大小写与命名空间前缀均不可靠，
/// 故按标签名做大小写无关扫描。
pub fn extract_hrefs(xml: &str) -> Vec<String> {
    let lowered = xml.to_ascii_lowercase();
    let mut found: Vec<String> = Vec::new();
    let mut cursor = 0usize;
    while let Some(open_rel) = lowered[cursor..].find('<') {
        let open = cursor + open_rel;
        let Some(close_rel) = lowered[open..].find('>') else {
            break;
        };
        let close = open + close_rel;
        let tag = &lowered[open + 1..close];
        if !tag.starts_with("d:href") && !tag.starts_with("href") {
            cursor = close + 1;
            continue;
        }
        let Some(end_rel) = lowered[close + 1..].find("</") else {
            break;
        };
        let end = close + 1 + end_rel;
        let value = xml[close + 1..end].trim().to_string();
        if !value.is_empty() {
            found.push(value);
        }
        cursor = end;
    }
    found
}

impl SyncTarget for WebDavTarget {
    async fn list(&self, path: &str) -> Result<Vec<String>, String> {
        let method = reqwest::Method::from_bytes(b"PROPFIND")
            .map_err(|e| format!("[sync_target] PROPFIND method failed: {e}"))?;
        let url = self.url_for(path);
        let redacted = redact_sync_url(&url);
        let client = self.pinned_http_client().await?;
        let auth = self.authorization().await?;
        let response = client
            .request(method, &url)
            .header("Authorization", auth)
            .header("Depth", "1")
            .send()
            .await
            .map_err(|e| {
                format!(
                    "[sync_target] PROPFIND {redacted} failed: {}",
                    e.without_url()
                )
            })?;
        let status = response.status();
        if !status.is_success() && status.as_u16() != 207 {
            return Err(format!(
                "[sync_target] PROPFIND {redacted} returned {status}"
            ));
        }
        let bytes = read_response_bounded(response, SYNC_MAX_METADATA_BYTES, "PROPFIND").await?;
        let body = String::from_utf8(bytes)
            .map_err(|e| format!("[sync_target] PROPFIND body is not UTF-8: {e}"))?;
        Ok(extract_hrefs(&body))
    }

    async fn get(&self, path: &str) -> Result<Vec<u8>, String> {
        let url = self.url_for(path);
        let redacted = redact_sync_url(&url);
        let client = self.pinned_http_client().await?;
        let auth = self.authorization().await?;
        let response = client
            .get(&url)
            .header("Authorization", auth)
            .send()
            .await
            .map_err(|e| format!("[sync_target] GET {redacted} failed: {}", e.without_url()))?;
        if !response.status().is_success() {
            return Err(format!(
                "[sync_target] GET {redacted} returned {}",
                response.status()
            ));
        }
        let max_bytes = if path.ends_with(REMOTE_MANIFEST_FILE) {
            SYNC_MAX_METADATA_BYTES
        } else {
            SYNC_MAX_BLOB_BYTES
        };
        read_response_bounded(response, max_bytes, "GET").await
    }

    async fn put(&self, path: &str, bytes: &[u8]) -> Result<(), String> {
        assert_remote_key_allowed(path)?;
        let url = self.url_for(path);
        let redacted = redact_sync_url(&url);
        let client = self.pinned_http_client().await?;
        let auth = self.authorization().await?;
        let response = client
            .put(&url)
            .header("Authorization", auth)
            .header("Content-Type", "application/octet-stream")
            .body(bytes.to_vec())
            .send()
            .await
            .map_err(|e| format!("[sync_target] PUT {redacted} failed: {}", e.without_url()))?;
        if !response.status().is_success() {
            return Err(format!(
                "[sync_target] PUT {redacted} returned {}",
                response.status()
            ));
        }
        Ok(())
    }
}

#[cfg(test)]
mod s02_security_tests {
    use super::*;

    #[tokio::test]
    async fn webdav_target_rejects_ssrf_and_cross_domain_credentials_at_runtime() {
        let ssrf = WebDavTarget::new("https://169.254.169.254", "root", "nb:webdav:proj1");
        let err = ssrf.get("manifest.json").await.unwrap_err();
        assert!(err.contains("blocked"), "{err}");

        let loopback = WebDavTarget::new("http://127.0.0.1:9999", "root", "nb:webdav:proj1");
        let err = loopback.list("manifest").await.unwrap_err();
        assert!(err.contains("https://"), "{err}");

        let cross = WebDavTarget::new("https://dav.example.com", "root", "nb:github:acct1");
        let err = cross.authorization().await.unwrap_err();
        assert!(err.contains("nb:webdav:"), "{err}");
    }
}
