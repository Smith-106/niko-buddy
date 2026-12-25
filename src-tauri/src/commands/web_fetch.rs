// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

//! Strict public-internet web fetcher for agent `read_web_page` tool (SEC-PATH-SSRF).
//!
//! Security properties:
//! - Rejects non-HTTP(S) protocols and URLs embedding userinfo credentials.
//! - Rejects localhost, `.localhost`, `.local`, `.internal`, and all private / loopback /
//!   link-local / metadata / CGNAT / unspecified / reserved / IPv6 ULA / IPv6 link-local /
//!   IPv4-mapped IPv6 addresses.
//! - Pre-resolves DNS and validates *every* returned IP before connecting, then pins the
//!   validated `SocketAddr` list via `reqwest::ClientBuilder::resolve_to_addrs` to defeat
//!   DNS rebinding.
//! - Disables HTTP proxy inheritance (`no_proxy`) and automatic redirects
//!   (`Policy::none`), manually re-validating every `3xx` `Location` target up to a bounded
//!   hop limit.

use std::future::Future;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};
use std::time::Duration;

use crate::err_ctx::{OptionCtxExt, ResultCtxExt};

const DEFAULT_MAX_REDIRECTS: usize = 5;
const HARD_MAX_REDIRECTS: usize = 5;
const MAX_RESPONSE_BODY_BYTES: usize = 2 * 1024 * 1024;
const CONNECT_TIMEOUT: Duration = Duration::from_secs(10);
const REQUEST_TIMEOUT: Duration = Duration::from_secs(20);

#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SafeWebPageResponse {
    pub status: u16,
    pub final_url: String,
    pub content_type: String,
    pub body: String,
}

fn is_blocked_v4(v4: Ipv4Addr) -> bool {
    let octets = v4.octets();
    v4.is_private()
        || v4.is_loopback()
        || v4.is_link_local()
        || v4.is_broadcast()
        || v4.is_documentation()
        || v4.is_unspecified()
        || v4.is_multicast()
        // 0.0.0.0/8 ("this network")
        || octets[0] == 0
        // 100.64.0.0/10 Shared Address Space (CGNAT / carrier-grade NAT)
        || (octets[0] == 100 && (octets[1] & 0b1100_0000) == 64)
        // 192.0.0.0/24 IETF Protocol Assignments
        || (octets[0] == 192 && octets[1] == 0 && octets[2] == 0)
        // 198.18.0.0/15 Benchmarking
        || (octets[0] == 198 && (octets[1] == 18 || octets[1] == 19))
        // 240.0.0.0/4 Reserved for future use
        || octets[0] >= 240
}

fn is_blocked_v6(v6: Ipv6Addr) -> bool {
    // Unconditionally block all IPv4-mapped IPv6 (`::ffff:0:0/96`) and deprecated
    // IPv4-compatible addresses so dotted/hex IPv4 encodings cannot bypass IPv4 rules.
    if v6.to_ipv4_mapped().is_some() || v6.to_ipv4().is_some() {
        return true;
    }
    let segments = v6.segments();
    let seg0 = segments[0];
    v6.is_loopback()
        || v6.is_unspecified()
        || v6.is_multicast()
        // fc00::/7 Unique Local Addresses (ULA)
        || (seg0 & 0xfe00) == 0xfc00
        // fe80::/10 Link-Local Unicast
        || (seg0 & 0xffc0) == 0xfe80
        // fec0::/10 Deprecated Site-Local
        || (seg0 & 0xffc0) == 0xfec0
        // 2001:db8::/32 Documentation
        || (seg0 == 0x2001 && segments[1] == 0x0db8)
        // 64:ff9b::/96 NAT64 well-known prefix (RFC 6052)
        || (seg0 == 0x0064
            && segments[1] == 0xff9b
            && segments[2] == 0
            && segments[3] == 0
            && segments[4] == 0
            && segments[5] == 0)
        // 64:ff9b:1::/48 NAT64 local-use prefix (RFC 8215)
        || (seg0 == 0x0064 && segments[1] == 0xff9b && segments[2] == 0x0001)
        // 2002::/16 6to4 (RFC 3056)
        || seg0 == 0x2002
        // 2001:0000::/32 Teredo (RFC 4380)
        || (seg0 == 0x2001 && segments[1] == 0x0000)
        // ::ffff:0:0:0/96 IPv4-translated / SIIT (RFC 2765)
        || (seg0 == 0
            && segments[1] == 0
            && segments[2] == 0
            && segments[3] == 0
            && segments[4] == 0xffff
            && segments[5] == 0)
        // 100::/64 Discard-only prefix (RFC 6666)
        || (seg0 == 0x0100 && segments[1] == 0 && segments[2] == 0 && segments[3] == 0)
}

/// Returns `true` when `ip` belongs to a loopback, private, link-local, metadata,
/// CGNAT, ULA, unspecified, IPv4-mapped IPv6, multicast, or reserved range.
pub fn is_blocked_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => is_blocked_v4(v4),
        IpAddr::V6(v6) => is_blocked_v6(v6),
    }
}

fn is_public_ip(ip: IpAddr) -> bool {
    !is_blocked_ip(ip)
}

enum ParsedHost {
    Ip(IpAddr),
    Domain(String),
}

fn parse_host_str(raw_host: &str) -> Result<ParsedHost, String> {
    let trimmed = raw_host.trim_end_matches('.');
    if trimmed.is_empty() {
        return Err("URL 主机名无效".into());
    }
    if let Ok(v4) = trimmed.parse::<Ipv4Addr>() {
        return Ok(ParsedHost::Ip(IpAddr::V4(v4)));
    }
    if let Some(inner) = trimmed.strip_prefix('[').and_then(|s| s.strip_suffix(']')) {
        let without_zone = inner.split('%').next().unwrap_or(inner);
        let v6 = without_zone
            .parse::<Ipv6Addr>()
            .map_err(|_| format!("无效 IPv6 主机名: {raw_host}"))?;
        return Ok(ParsedHost::Ip(IpAddr::V6(v6)));
    }
    if let Ok(v6) = trimmed.parse::<Ipv6Addr>() {
        return Ok(ParsedHost::Ip(IpAddr::V6(v6)));
    }
    Ok(ParsedHost::Domain(trimmed.to_ascii_lowercase()))
}

fn parse_url_host(url: &reqwest::Url) -> Result<ParsedHost, String> {
    let raw_host = url
        .host_str()
        .map(str::trim)
        .filter(|h| !h.is_empty())
        .ok_or_msg("URL 缺少主机名")?;
    parse_host_str(raw_host)
}

fn is_blocked_hostname(domain: &str) -> bool {
    let host = domain.trim().trim_end_matches('.').to_ascii_lowercase();
    host == "localhost"
        || host.ends_with(".localhost")
        || host.ends_with(".local")
        || host.ends_with(".internal")
}

/// Validates that `raw` is a public `http://` or `https://` URL with no embedded credentials
/// and no private/loopback/reserved/local hostname or IP literal.
pub fn validate_public_web_url(raw: &str) -> Result<reqwest::Url, String> {
    let url = reqwest::Url::parse(raw.trim())
        .map_err(|e| format!("网页地址无效，只支持 http 或 https URL: {e}"))?;
    if !matches!(url.scheme(), "http" | "https") {
        return Err(format!(
            "网页地址无效，只支持 http 或 https URL（当前协议：{}）",
            url.scheme()
        ));
    }
    if !url.username().is_empty() || url.password().is_some() {
        return Err("禁止在网页 URL 中携带用户名或密码（SSRF 拦截）".into());
    }
    match parse_url_host(&url)? {
        ParsedHost::Ip(ip) => {
            if is_blocked_ip(ip) {
                return Err(format!("禁止访问内网或保留 IP 地址 {ip}（SSRF 拦截）"));
            }
        }
        ParsedHost::Domain(domain) => {
            if is_blocked_hostname(&domain) {
                return Err(format!("禁止访问本机或内网保留域名 {domain}（SSRF 拦截）"));
            }
        }
    }
    Ok(url)
}

fn validate_redirect_location_with(
    current: &reqwest::Url,
    location: &str,
    validate_url: fn(&str) -> Result<reqwest::Url, String>,
) -> Result<reqwest::Url, String> {
    let trimmed = location.trim();
    if trimmed.is_empty() {
        return Err("重定向 Location 响应头为空（SSRF fail-closed 拦截）".into());
    }
    let next = current
        .join(trimmed)
        .map_err(|e| format!("无法解析重定向目标 '{trimmed}': {e}"))?;
    validate_url(next.as_str())
}

/// Resolves `location` against `current` and validates the redirect target against SSRF rules.
pub fn validate_redirect_location(
    current: &reqwest::Url,
    location: &str,
) -> Result<reqwest::Url, String> {
    validate_redirect_location_with(current, location, validate_public_web_url)
}

type ResolveFuture<'a> =
    std::pin::Pin<Box<dyn Future<Output = Result<Vec<SocketAddr>, String>> + Send + 'a>>;
type ResolveFn<'a> = Box<dyn FnMut(String, u16) -> ResolveFuture<'a> + Send + 'a>;

async fn fetch_web_page_with_policy(
    raw_url: &str,
    max_redirects: usize,
    validate_url: fn(&str) -> Result<reqwest::Url, String>,
    is_ip_allowed: fn(IpAddr) -> bool,
    mut resolver: ResolveFn<'_>,
) -> Result<SafeWebPageResponse, String> {
    if crate::commands::safe_http::is_air_gap_mode_enabled() {
        let parsed_entry =
            reqwest::Url::parse(raw_url.trim()).map_err(|e| format!("无效的 URL: {e}"))?;
        crate::commands::safe_http::enforce_air_gap_url(&parsed_entry)?;
    }
    let hop_limit = max_redirects.min(HARD_MAX_REDIRECTS);
    let mut current_url = validate_url(raw_url)?;

    for hop in 0..=hop_limit {
        let validated = validate_url(current_url.as_str())?;
        crate::commands::safe_http::enforce_air_gap_url(&validated)?;
        let port = validated
            .port_or_known_default()
            .ok_or_msg("无法确定目标端口")?;

        let mut builder = reqwest::Client::builder()
            .no_proxy()
            .connect_timeout(CONNECT_TIMEOUT)
            .timeout(REQUEST_TIMEOUT)
            .redirect(reqwest::redirect::Policy::none());

        if let ParsedHost::Domain(domain) = parse_url_host(&validated)? {
            let addrs = resolver(domain.clone(), port).await?;
            if addrs.is_empty() {
                return Err(format!("域名 {domain} DNS 解析结果为空，拒绝请求"));
            }
            for addr in &addrs {
                if crate::commands::safe_http::is_air_gap_mode_enabled() && !addr.ip().is_loopback()
                {
                    return Err(format!(
                        "[SEC-AIRGAP] Air-gap/offline mode is enabled: domain {domain} resolved to non-loopback address {}.",
                        addr.ip()
                    ));
                }
                if !is_ip_allowed(addr.ip()) {
                    return Err(format!(
                        "域名 {domain} 解析到受限地址 {}（防 DNS 重绑定 SSRF 拦截）",
                        addr.ip()
                    ));
                }
            }
            let pinned: Vec<SocketAddr> = addrs
                .into_iter()
                .map(|addr| {
                    if addr.port() == 0 {
                        SocketAddr::new(addr.ip(), port)
                    } else {
                        addr
                    }
                })
                .collect();
            let raw_host = validated.host_str().unwrap_or(&domain).to_ascii_lowercase();
            builder = builder.resolve_to_addrs(&domain, &pinned);
            if raw_host != domain {
                builder = builder.resolve_to_addrs(&raw_host, &pinned);
            }
        }

        let client = builder.build().ctx("构建 HTTP 客户端失败")?;

        let mut response = client
            .get(validated.as_str())
            .header(
                reqwest::header::ACCEPT,
                "text/html,text/plain;q=0.9,*/*;q=0.8",
            )
            .send()
            .await
            .map_err(|e| format!("网页请求失败: {}", e.without_url()))?;

        let status = response.status();
        if status.is_redirection() {
            if hop >= hop_limit {
                return Err(format!("重定向次数超过上限（{hop_limit}），已中止"));
            }
            let location = response
                .headers()
                .get(reqwest::header::LOCATION)
                .ok_or_msg("收到 3xx 重定向但缺少 Location 响应头（SSRF 拦截）")?
                .to_str()
                .map_err(|_| "重定向 Location 响应头非有效 UTF-8（SSRF 拦截）".to_string())?;
            current_url = validate_redirect_location_with(&validated, location, validate_url)?;
            continue;
        }

        let content_type = response
            .headers()
            .get(reqwest::header::CONTENT_TYPE)
            .and_then(|v| v.to_str().ok())
            .unwrap_or("")
            .to_string();

        if let Some(declared_len) = response.content_length() {
            if declared_len > MAX_RESPONSE_BODY_BYTES as u64 {
                return Err(format!(
                    "网页响应体过大（{declared_len} 字节，上限 {MAX_RESPONSE_BODY_BYTES} 字节）"
                ));
            }
        }

        let initial_cap = response
            .content_length()
            .map(|n| (n as usize).min(MAX_RESPONSE_BODY_BYTES).min(64 * 1024))
            .unwrap_or(0);
        let mut buf = Vec::with_capacity(initial_cap);
        while let Some(chunk) = response
            .chunk()
            .await
            .map_err(|e| format!("读取网页响应失败: {}", e.without_url()))?
        {
            if buf.len().saturating_add(chunk.len()) > MAX_RESPONSE_BODY_BYTES {
                return Err(format!(
                    "网页响应体超过上限（{MAX_RESPONSE_BODY_BYTES} 字节）"
                ));
            }
            buf.extend_from_slice(&chunk);
        }

        let body = String::from_utf8_lossy(&buf).into_owned();
        return Ok(SafeWebPageResponse {
            status: status.as_u16(),
            final_url: validated.to_string(),
            content_type,
            body,
        });
    }

    Err(format!("重定向次数超过上限（{hop_limit}），已中止"))
}

async fn system_dns_lookup(domain: String, port: u16) -> Result<Vec<SocketAddr>, String> {
    match tokio::net::lookup_host((domain.as_str(), port)).await {
        Ok(iter) => Ok(iter.collect::<Vec<_>>()),
        Err(e) => Err(format!("DNS 解析失败 ({domain}): {e}")),
    }
}

/// Fetches a public web page using `resolver` for DNS lookups, validating every resolved IP
/// and every redirect hop without following redirects automatically.
pub async fn fetch_public_web_page_with_resolver<F, Fut>(
    raw_url: &str,
    max_redirects: usize,
    mut resolver: F,
) -> Result<SafeWebPageResponse, String>
where
    F: FnMut(String, u16) -> Fut + Send,
    Fut: Future<Output = Result<Vec<SocketAddr>, String>> + Send,
{
    fetch_web_page_with_policy(
        raw_url,
        max_redirects,
        validate_public_web_url,
        is_public_ip,
        Box::new(move |domain, port| Box::pin(resolver(domain, port))),
    )
    .await
}

/// Public Tauri command used by `read_web_page` in desktop runtime to block SSRF,
/// DNS rebinding, and unsafe HTTP redirects.
#[tauri::command]
pub async fn safe_fetch_web_page(
    url: String,
    max_redirects: Option<usize>,
) -> Result<SafeWebPageResponse, String> {
    crate::panic_guard::run_guarded_async("safe_fetch_web_page", async move {
        crate::app_lock::require_unlocked_async().await?;
        let hops = max_redirects.unwrap_or(DEFAULT_MAX_REDIRECTS);
        fetch_web_page_with_policy(
            &url,
            hops,
            validate_public_web_url,
            is_public_ip,
            Box::new(|domain, port| Box::pin(system_dns_lookup(domain, port))),
        )
        .await
    })
    .await
}

#[cfg(test)]
#[path = "web_fetch_tests.rs"]
mod tests;

#[cfg(test)]
#[path = "web_fetch_w3c5_tests.rs"]
mod w3c5_tests;
