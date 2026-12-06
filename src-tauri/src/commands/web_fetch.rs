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

enum ParsedHost {
    Ip(IpAddr),
    Domain(String),
}

fn parse_url_host(url: &reqwest::Url) -> Result<ParsedHost, String> {
    let raw_host = url
        .host_str()
        .map(str::trim)
        .filter(|h| !h.is_empty())
        .ok_or_else(|| "URL 缺少主机名".to_string())?;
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

/// Resolves `location` against `current` and validates the redirect target against SSRF rules.
pub fn validate_redirect_location(
    current: &reqwest::Url,
    location: &str,
) -> Result<reqwest::Url, String> {
    let trimmed = location.trim();
    if trimmed.is_empty() {
        return Err("重定向 Location 响应头为空（SSRF fail-closed 拦截）".into());
    }
    let next = current
        .join(trimmed)
        .map_err(|e| format!("无法解析重定向目标 '{trimmed}': {e}"))?;
    validate_public_web_url(next.as_str())
}

/// Fetches a public web page using `resolver` for DNS lookups, validating every resolved IP
/// and every redirect hop without following redirects automatically.
pub async fn fetch_public_web_page_with_resolver<F, Fut>(
    raw_url: &str,
    max_redirects: usize,
    mut resolver: F,
) -> Result<SafeWebPageResponse, String>
where
    F: FnMut(String, u16) -> Fut,
    Fut: Future<Output = Result<Vec<SocketAddr>, String>>,
{
    let hop_limit = max_redirects.min(HARD_MAX_REDIRECTS);
    let mut current_url = validate_public_web_url(raw_url)?;

    for hop in 0..=hop_limit {
        let validated = validate_public_web_url(current_url.as_str())?;
        let port = validated
            .port_or_known_default()
            .ok_or_else(|| "无法确定目标端口".to_string())?;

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
                if is_blocked_ip(addr.ip()) {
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

        let client = builder
            .build()
            .map_err(|e| format!("构建 HTTP 客户端失败: {e}"))?;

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
                .ok_or_else(|| "收到 3xx 重定向但缺少 Location 响应头（SSRF 拦截）".to_string())?
                .to_str()
                .map_err(|_| "重定向 Location 响应头非有效 UTF-8（SSRF 拦截）".to_string())?;
            current_url = validate_redirect_location(&validated, location)?;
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
        fetch_public_web_page_with_resolver(&url, hops, |domain, port| async move {
            tokio::net::lookup_host((domain.as_str(), port))
                .await
                .map(|iter| iter.collect::<Vec<_>>())
                .map_err(|e| format!("DNS 解析失败 ({domain}): {e}"))
        })
        .await
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::Arc;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    #[test]
    fn is_blocked_ip_covers_all_required_private_and_reserved_cidrs() {
        let blocked = [
            "10.0.0.1",
            "10.255.255.254",
            "172.16.0.1",
            "172.31.255.254",
            "192.168.0.1",
            "192.168.1.254",
            "127.0.0.1",
            "127.255.255.1",
            "169.254.169.254",
            "169.254.0.1",
            "100.64.0.1",
            "100.127.255.254",
            "0.0.0.0",
            "0.1.2.3",
            "::1",
            "::",
            "fc00::1",
            "fd12:3456::1",
            "fe80::1",
            "febf::1",
            "::ffff:127.0.0.1",
            "::ffff:169.254.169.254",
            "::ffff:8.8.8.8",
            "64:ff9b::127.0.0.1",
            "64:ff9b::8.8.8.8",
            "64:ff9b:1::1",
            "2002:7f00:1::1",
            "2001:0:4136:e378:8000:63bf:3fff:fdd2",
            "::ffff:0:127.0.0.1",
            "100::1",
        ];
        for raw in blocked {
            let ip: IpAddr = raw.parse().unwrap();
            assert!(is_blocked_ip(ip), "expected blocked IP: {raw}");
        }

        let allowed = [
            "1.1.1.1",
            "8.8.8.8",
            "93.184.216.34",
            "100.63.255.1",
            "100.128.0.1",
            "2606:4700:4700::1111",
        ];
        for raw in allowed {
            let ip: IpAddr = raw.parse().unwrap();
            assert!(!is_blocked_ip(ip), "expected public IP: {raw}");
        }
    }

    #[test]
    fn validate_public_web_url_blocks_obfuscated_loopback_private_and_userinfo() {
        let bad = [
            "file:///etc/passwd",
            "ftp://example.com/a",
            "http://user:pass@example.com/",
            "http://localhost/admin",
            "https://sub.localhost./",
            "https://ollama.local/v1",
            "https://metadata.internal/latest",
            "http://127.0.0.1/",
            "http://169.254.169.254/latest/meta-data",
            "http://2130706433/",
            "http://0x7f000001/",
            "http://0177.0.0.1/",
            "http://127.1/",
            "https://[::1]/",
            "https://[::ffff:127.0.0.1]/",
            "https://[fe80::1]/",
            "https://[fd00::1]/",
            "https://[64:ff9b::127.0.0.1]/",
            "https://[64:ff9b:1::1]/",
            "https://[2002:7f00:1::1]/",
            "https://[2001::1]/",
            "https://[::ffff:0:127.0.0.1]/",
            "https://[100::1]/",
        ];
        for raw in bad {
            assert!(
                validate_public_web_url(raw).is_err(),
                "expected URL rejection: {raw}"
            );
        }
        assert!(validate_public_web_url("https://example.com/article?id=1").is_ok());
        assert!(validate_public_web_url("http://93.184.216.34/page").is_ok());
    }

    #[tokio::test]
    async fn dns_rebinding_mixed_or_private_resolution_fails_closed_before_connect() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let hits = Arc::new(AtomicUsize::new(0));
        let hits_bg = Arc::clone(&hits);
        let server = tokio::spawn(async move {
            while let Ok((mut sock, _)) = listener.accept().await {
                hits_bg.fetch_add(1, Ordering::SeqCst);
                let _ = sock
                    .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok")
                    .await;
            }
        });

        let public_ip: IpAddr = "93.184.216.34".parse().unwrap();
        let private_ip: IpAddr = "127.0.0.1".parse().unwrap();
        let url = format!("http://rebind-test.example:{port}/secret");
        let err = fetch_public_web_page_with_resolver(&url, 3, move |_domain, p| async move {
            Ok(vec![
                SocketAddr::new(public_ip, p),
                SocketAddr::new(private_ip, p),
            ])
        })
        .await
        .unwrap_err();
        assert!(err.contains("SSRF"), "{err}");
        assert_eq!(hits.load(Ordering::SeqCst), 0);

        server.abort();
    }

    #[tokio::test]
    async fn redirect_location_to_loopback_and_metadata_is_blocked() {
        let base = reqwest::Url::parse("https://public.example/start").unwrap();
        assert!(validate_redirect_location(&base, "http://127.0.0.1:8080/internal").is_err());
        assert!(
            validate_redirect_location(&base, "http://169.254.169.254/latest/meta-data").is_err()
        );
        assert!(validate_redirect_location(&base, "https://[::ffff:10.0.0.1]/secret").is_err());
        assert!(validate_redirect_location(&base, "file:///etc/passwd").is_err());
        assert!(validate_redirect_location(&base, "/relative/safe").is_ok());
    }

    #[tokio::test]
    async fn live_redirect_hop_validation_blocks_302_without_contacting_target_or_following() {
        // Simulates a single hop response from a bound socket by reading raw request and returning 302.
        let secret_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let secret_port = secret_listener.local_addr().unwrap().port();
        let secret_hits = Arc::new(AtomicUsize::new(0));
        let secret_hits_bg = Arc::clone(&secret_hits);
        let secret_task = tokio::spawn(async move {
            while let Ok((mut sock, _)) = secret_listener.accept().await {
                secret_hits_bg.fetch_add(1, Ordering::SeqCst);
                let _ = sock
                    .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 6\r\n\r\nsecret")
                    .await;
            }
        });

        let redirect_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let redirect_port = redirect_listener.local_addr().unwrap().port();
        let redirect_task = tokio::spawn(async move {
            if let Ok((mut sock, _)) = redirect_listener.accept().await {
                let mut buf = [0u8; 1024];
                let _ = sock.read(&mut buf).await;
                let resp = format!(
                    "HTTP/1.1 302 Found\r\nLocation: http://127.0.0.1:{secret_port}/secret\r\nContent-Length: 0\r\n\r\n"
                );
                let _ = sock.write_all(resp.as_bytes()).await;
            }
        });

        // Build direct client with Policy::none against our local redirector to assert no auto-follow,
        // then feed Location to validate_redirect_location (real HTTP response 302 path).
        let client = reqwest::Client::builder()
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .unwrap();
        let resp = client
            .get(format!("http://127.0.0.1:{redirect_port}/go"))
            .send()
            .await
            .unwrap();
        assert_eq!(resp.status().as_u16(), 302);
        let loc = resp
            .headers()
            .get(reqwest::header::LOCATION)
            .unwrap()
            .to_str()
            .unwrap();
        let base = reqwest::Url::parse("https://public.example/go").unwrap();
        let err = validate_redirect_location(&base, loc).unwrap_err();
        assert!(err.contains("SSRF"), "{err}");
        assert_eq!(secret_hits.load(Ordering::SeqCst), 0);

        secret_task.abort();
        redirect_task.abort();
    }
}
