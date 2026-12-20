// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

//! DNS-pinned, SSRF-hardened outbound HTTP client exposed via Tauri IPC (P1-3).
//!
//! Replaces unpinned WebView / plugin-http outbound fetches in desktop runtime so that:
//! 1. WebView CSP can strictly drop `connect-src https: http:` (`connect-src 'self' ipc: http://ipc.localhost https://ipc.localhost`).
//! 2. Every outbound hop (initial request + up to 5 manual 3xx redirects) validates URL policy
//!    (HTTPS-only for public hosts; plain HTTP restricted to explicit LL-1 local endpoints)
//!    AND pre-resolves DNS via `tokio::net::lookup_host`, rejecting any blocked IP
//!    (private / loopback / link-local / metadata / CGNAT / ULA / IPv4-mapped IPv6 / reserved)
//!    before pinning the exact validated `SocketAddr` list via `reqwest::ClientBuilder::resolve_to_addrs`.
//! 3. Cross-origin 3xx redirects strip `Authorization`, `Proxy-Authorization`, and `Cookie`
//!    and forbid public-origin -> local/private redirects.
//! 4. Response bodies stream incrementally over `tauri::ipc::Channel<SafeHttpStreamEvent>` so
//!    SSE LLM streaming keeps low latency without buffering the full response in RAM.

use std::collections::HashMap;
use std::future::Future;
use std::net::{IpAddr, SocketAddr};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use base64::Engine as _;
use serde::{Deserialize, Serialize};
use tauri::State;

use crate::commands::web_fetch::is_blocked_ip;

const MAX_REDIRECT_HOPS: usize = 5;
const DEFAULT_CONNECT_TIMEOUT_SECS: u64 = 15;
const MAX_REQUEST_TIMEOUT_MS: u64 = 15 * 60 * 1000;
const CROSS_ORIGIN_STRIPPED_HEADERS: &[&str] = &[
    "authorization",
    "proxy-authorization",
    "cookie",
    "x-api-key",
    "api-key",
    "x-goog-api-key",
    "x-auth-token",
];

#[derive(Default)]
pub struct SafeHttpState {
    active: Arc<Mutex<HashMap<String, tokio::task::AbortHandle>>>,
}

impl SafeHttpState {
    pub fn stop_sync(&self) {
        let mut guard = self.active.lock().unwrap_or_else(|e| e.into_inner());
        for (_, handle) in guard.drain() {
            handle.abort();
        }
    }

    fn insert(&self, request_id: String, handle: tokio::task::AbortHandle) {
        let mut guard = self.active.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(prev) = guard.insert(request_id, handle) {
            prev.abort();
        }
    }

    fn remove(&self, request_id: &str) {
        let mut guard = self.active.lock().unwrap_or_else(|e| e.into_inner());
        guard.remove(request_id);
    }

    fn cancel(&self, request_id: &str) -> bool {
        let mut guard = self.active.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(handle) = guard.remove(request_id) {
            handle.abort();
            true
        } else {
            false
        }
    }
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SafeHttpRequest {
    pub request_id: String,
    pub url: String,
    pub method: Option<String>,
    pub headers: Option<Vec<(String, String)>>,
    pub body_base64: Option<String>,
    pub timeout_ms: Option<u64>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(tag = "event", rename_all = "camelCase")]
pub enum SafeHttpStreamEvent {
    Headers {
        status: u16,
        #[serde(rename = "statusText")]
        status_text: String,
        #[serde(rename = "finalUrl")]
        final_url: String,
        headers: Vec<(String, String)>,
    },
    Chunk {
        #[serde(rename = "dataBase64")]
        data_base64: String,
    },
    End,
    Error {
        message: String,
    },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct ValidatedOutboundUrl {
    pub url: reqwest::Url,
    pub is_local_http: bool,
    pub domain: Option<String>,
    pub port: u16,
}

fn is_local_http_hostname(host: &str) -> bool {
    let trimmed = host.trim().trim_end_matches('.').to_ascii_lowercase();
    if trimmed == "localhost"
        || trimmed == "[::1]"
        || trimmed == "::1"
        || trimmed.ends_with(".local")
    {
        return true;
    }
    if let Ok(v4) = trimmed.parse::<std::net::Ipv4Addr>() {
        let [o0, o1, _, _] = v4.octets();
        return o0 == 127
            || o0 == 10
            || (o0 == 172 && (16..=31).contains(&o1))
            || (o0 == 192 && o1 == 168);
    }
    false
}

fn is_allowed_local_http_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => {
            let [o0, o1, _, _] = v4.octets();
            o0 == 127
                || o0 == 10
                || (o0 == 172 && (16..=31).contains(&o1))
                || (o0 == 192 && o1 == 168)
        }
        IpAddr::V6(v6) => v6.is_loopback(),
    }
}

fn is_reserved_https_hostname(host: &str) -> bool {
    let trimmed = host.trim().trim_end_matches('.').to_ascii_lowercase();
    trimmed.is_empty()
        || trimmed == "localhost"
        || trimmed.ends_with(".localhost")
        || trimmed.ends_with(".local")
        || trimmed.ends_with(".localdomain")
        || trimmed.ends_with(".internal")
}

fn parse_host_ip(raw_host: &str) -> Option<IpAddr> {
    let trimmed = raw_host.trim().trim_end_matches('.');
    if let Some(inner) = trimmed.strip_prefix('[').and_then(|s| s.strip_suffix(']')) {
        let without_zone = inner.split('%').next().unwrap_or(inner);
        return without_zone
            .parse::<std::net::Ipv6Addr>()
            .ok()
            .map(IpAddr::V6);
    }
    trimmed.parse::<IpAddr>().ok()
}

/// Validates outbound URL policy matching SEC-02 + LL-1.
pub(crate) fn validate_outbound_url_policy(raw: &str) -> Result<ValidatedOutboundUrl, String> {
    let url = reqwest::Url::parse(raw.trim()).map_err(|_| {
        format!(
            "[SEC-02] Invalid URL: {}",
            raw.chars().take(120).collect::<String>()
        )
    })?;

    if !url.username().is_empty() || url.password().is_some() {
        return Err(format!(
            "[SEC-02] Blocked URL with embedded credentials (userinfo): {}://{}.",
            url.scheme(),
            url.host_str().unwrap_or_default()
        ));
    }

    let raw_host = url
        .host_str()
        .map(str::trim)
        .filter(|h| !h.is_empty())
        .ok_or_else(|| "[SEC-02] URL missing hostname.".to_string())?;
    let port = url
        .port_or_known_default()
        .ok_or_else(|| "[SEC-02] Unable to determine target port.".to_string())?;

    let is_local_http = url.scheme() == "http" && is_local_http_hostname(raw_host);
    if is_local_http {
        let domain = if parse_host_ip(raw_host).is_some() {
            None
        } else {
            Some(raw_host.trim_end_matches('.').to_ascii_lowercase())
        };
        return Ok(ValidatedOutboundUrl {
            url,
            is_local_http: true,
            domain,
            port,
        });
    }

    if url.scheme() != "https" {
        return Err(format!(
            "[SEC-02] Blocked non-HTTPS request to {}://{}. Only https: is allowed (http: is permitted only for loopback/private-network endpoints).",
            url.scheme(),
            raw_host
        ));
    }

    if let Some(ip) = parse_host_ip(raw_host) {
        if is_blocked_ip(ip) {
            return Err(format!(
                "[SEC-02] Blocked request to private/reserved address: {raw_host}. SSRF prevention."
            ));
        }
        return Ok(ValidatedOutboundUrl {
            url,
            is_local_http: false,
            domain: None,
            port,
        });
    }

    if is_reserved_https_hostname(raw_host) {
        return Err(format!(
            "[SEC-02] Blocked request to private/reserved address: {raw_host}. SSRF prevention."
        ));
    }

    let domain = Some(raw_host.trim_end_matches('.').to_ascii_lowercase());
    Ok(ValidatedOutboundUrl {
        url,
        is_local_http: false,
        domain,
        port,
    })
}

fn has_configured_proxy_for_scheme(scheme: &str) -> bool {
    let vars: &[&str] = if scheme == "https" {
        &["HTTPS_PROXY", "https_proxy", "ALL_PROXY", "all_proxy"]
    } else {
        &["HTTP_PROXY", "http_proxy", "ALL_PROXY", "all_proxy"]
    };
    vars.iter()
        .any(|k| std::env::var(k).ok().is_some_and(|v| !v.trim().is_empty()))
}

/// Resolves DNS and validates every returned IP against SSRF policy before pinning `SocketAddr`s.
pub(crate) async fn resolve_and_validate_addrs<F, Fut>(
    validated: &ValidatedOutboundUrl,
    mut resolver: F,
) -> Result<Option<Vec<SocketAddr>>, String>
where
    F: FnMut(String, u16) -> Fut,
    Fut: Future<Output = Result<Vec<SocketAddr>, String>>,
{
    let Some(domain) = validated.domain.as_ref() else {
        return Ok(None);
    };

    let resolved = resolver(domain.clone(), validated.port).await?;
    if resolved.is_empty() {
        return Err(format!(
            "[SEC-02] DNS lookup returned empty addresses for {domain}. SSRF prevention."
        ));
    }

    for addr in &resolved {
        let ip = addr.ip();
        if validated.is_local_http {
            if !is_allowed_local_http_ip(ip) {
                return Err(format!(
                    "[SEC-02] Local HTTP host {domain} resolved to disallowed IP {ip} (SSRF prevention)."
                ));
            }
        } else if is_blocked_ip(ip) {
            return Err(format!(
                "[SEC-02] DNS resolved {domain} to private/reserved IP {ip} (DNS rebinding SSRF prevention)."
            ));
        }
    }

    let mut pinned: Vec<SocketAddr> = resolved
        .into_iter()
        .map(|addr| {
            if addr.port() == 0 {
                SocketAddr::new(addr.ip(), validated.port)
            } else {
                addr
            }
        })
        .collect();
    pinned.sort_unstable();
    pinned.dedup();
    Ok(Some(pinned))
}

fn is_cross_origin(a: &reqwest::Url, b: &reqwest::Url) -> bool {
    a.scheme() != b.scheme()
        || a.host_str().map(|h| h.to_ascii_lowercase())
            != b.host_str().map(|h| h.to_ascii_lowercase())
        || a.port_or_known_default() != b.port_or_known_default()
}

fn prepare_redirect_headers(
    headers: &[(String, String)],
    cross_origin: bool,
    downgrade_to_get: bool,
) -> Vec<(String, String)> {
    headers
        .iter()
        .filter(|(name, _)| {
            let lower = name.trim().to_ascii_lowercase();
            if cross_origin && CROSS_ORIGIN_STRIPPED_HEADERS.contains(&lower.as_str()) {
                return false;
            }
            if downgrade_to_get && matches!(lower.as_str(), "content-type" | "content-length") {
                return false;
            }
            true
        })
        .cloned()
        .collect()
}

fn build_hop_client(
    validated: &ValidatedOutboundUrl,
    pinned_addrs: Option<&[SocketAddr]>,
    timeout_ms: Option<u64>,
) -> Result<reqwest::Client, String> {
    let mut builder = reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(DEFAULT_CONNECT_TIMEOUT_SECS))
        .redirect(reqwest::redirect::Policy::none());

    if let Some(ms) = timeout_ms.filter(|ms| *ms > 0) {
        builder = builder.timeout(Duration::from_millis(ms.min(MAX_REQUEST_TIMEOUT_MS)));
    }

    // Pin validated DNS addresses when direct-connecting so reqwest never re-resolves a rebinding record.
    if !has_configured_proxy_for_scheme(validated.url.scheme()) {
        builder = builder.no_proxy();
        if let (Some(domain), Some(pinned)) = (validated.domain.as_ref(), pinned_addrs) {
            builder = builder.resolve_to_addrs(domain, pinned);
            if let Some(raw_host) = validated.url.host_str() {
                let raw_lower = raw_host.to_ascii_lowercase();
                if raw_lower != *domain {
                    builder = builder.resolve_to_addrs(&raw_lower, pinned);
                }
            }
        }
    }

    builder
        .build()
        .map_err(|e| format!("Failed to build safe HTTP client: {e}"))
}

async fn execute_safe_http_request<F, Fut>(
    req: SafeHttpRequest,
    mut resolver: F,
    mut emit: impl FnMut(SafeHttpStreamEvent) -> Result<(), String>,
) -> Result<(), String>
where
    F: FnMut(String, u16) -> Fut,
    Fut: Future<Output = Result<Vec<SocketAddr>, String>>,
{
    let mut current_validated = validate_outbound_url_policy(&req.url)?;
    let mut current_method = req
        .method
        .as_deref()
        .unwrap_or("GET")
        .trim()
        .to_ascii_uppercase();
    let mut current_headers = req.headers.unwrap_or_default();
    let mut current_body = match req.body_base64 {
        Some(b64) if !b64.is_empty() => Some(
            base64::engine::general_purpose::STANDARD
                .decode(b64.as_bytes())
                .map_err(|e| format!("Invalid base64 request body: {e}"))?,
        ),
        _ => None,
    };

    for hop in 0..=MAX_REDIRECT_HOPS {
        let use_proxy = has_configured_proxy_for_scheme(current_validated.url.scheme());
        let pinned = if use_proxy {
            None
        } else {
            resolve_and_validate_addrs(&current_validated, &mut resolver).await?
        };
        let client = build_hop_client(&current_validated, pinned.as_deref(), req.timeout_ms)?;

        let method = reqwest::Method::from_bytes(current_method.as_bytes())
            .map_err(|e| format!("Invalid HTTP method '{current_method}': {e}"))?;
        let mut request_builder = client.request(method, current_validated.url.as_str());
        for (name, value) in &current_headers {
            let trimmed_name = name.trim();
            if trimmed_name.is_empty() {
                continue;
            }
            let header_name = reqwest::header::HeaderName::from_bytes(trimmed_name.as_bytes())
                .map_err(|e| format!("Invalid header name '{trimmed_name}': {e}"))?;
            let header_val = reqwest::header::HeaderValue::from_str(value)
                .map_err(|e| format!("Invalid header value for '{trimmed_name}': {e}"))?;
            request_builder = request_builder.header(header_name, header_val);
        }
        if let Some(body_bytes) = current_body.as_ref() {
            request_builder = request_builder.body(body_bytes.clone());
        }

        let mut response = request_builder
            .send()
            .await
            .map_err(|e| format!("error sending request for url: {}", e.without_url()))?;

        let status = response.status();
        let status_code = status.as_u16();
        let is_redirect = matches!(status_code, 301 | 302 | 303 | 307 | 308);
        if is_redirect {
            if let Some(location_val) = response.headers().get(reqwest::header::LOCATION) {
                let location_str = location_val.to_str().map_err(|_| {
                    "[SEC-02] Invalid non-UTF8 redirect Location header.".to_string()
                })?;
                if hop >= MAX_REDIRECT_HOPS {
                    return Err(format!(
                        "[SEC-02] Too many redirects (max {MAX_REDIRECT_HOPS})."
                    ));
                }
                let next_url = current_validated
                    .url
                    .join(location_str.trim())
                    .map_err(|_| {
                        format!(
                            "[SEC-02] Invalid redirect Location: {}",
                            location_str.chars().take(120).collect::<String>()
                        )
                    })?;
                let next_validated = validate_outbound_url_policy(next_url.as_str())?;
                if !current_validated.is_local_http && next_validated.is_local_http {
                    return Err(format!(
                        "[SEC-02] Blocked redirect from public origin to local/private address: {}. SSRF prevention.",
                        next_validated.url.host_str().unwrap_or_default()
                    ));
                }
                let cross_origin = is_cross_origin(&current_validated.url, &next_validated.url);
                let downgrade_to_get = status_code == 303
                    || ((status_code == 301 || status_code == 302) && current_method == "POST");
                current_headers =
                    prepare_redirect_headers(&current_headers, cross_origin, downgrade_to_get);
                if downgrade_to_get {
                    current_method = "GET".to_string();
                    current_body = None;
                }
                current_validated = next_validated;
                continue;
            }
        }

        let resp_headers: Vec<(String, String)> = response
            .headers()
            .iter()
            .filter_map(|(k, v)| {
                v.to_str()
                    .ok()
                    .map(|s| (k.as_str().to_string(), s.to_string()))
            })
            .collect();
        emit(SafeHttpStreamEvent::Headers {
            status: status_code,
            status_text: status.canonical_reason().unwrap_or("").to_string(),
            final_url: current_validated.url.to_string(),
            headers: resp_headers,
        })?;

        while let Some(chunk) = response
            .chunk()
            .await
            .map_err(|e| format!("network error reading response body: {}", e.without_url()))?
        {
            if !chunk.is_empty() {
                let encoded = base64::engine::general_purpose::STANDARD.encode(&chunk);
                emit(SafeHttpStreamEvent::Chunk {
                    data_base64: encoded,
                })?;
            }
        }
        emit(SafeHttpStreamEvent::End)?;
        return Ok(());
    }

    Err(format!(
        "[SEC-02] Too many redirects (max {MAX_REDIRECT_HOPS})."
    ))
}

/// Executes a DNS-pinned, SSRF-hardened streaming HTTP request over a Tauri IPC Channel.
#[tauri::command]
pub async fn safe_http_fetch(
    state: State<'_, SafeHttpState>,
    req: SafeHttpRequest,
    on_event: tauri::ipc::Channel<SafeHttpStreamEvent>,
) -> Result<(), String> {
    crate::panic_guard::run_guarded_async("safe_http_fetch", async move {
        crate::app_lock::require_unlocked_async().await?;
        let request_id = req.request_id.clone();
        let channel = on_event.clone();
        let join = tokio::spawn(async move {
            let result = execute_safe_http_request(
                req,
                |domain, port| async move {
                    tokio::net::lookup_host((domain.as_str(), port))
                        .await
                        .map(|iter| iter.collect::<Vec<_>>())
                        .map_err(|e| format!("network error: DNS lookup failed for {domain}: {e}"))
                },
                |evt| {
                    channel
                        .send(evt)
                        .map_err(|e| format!("IPC channel closed: {e}"))
                },
            )
            .await;
            if let Err(ref msg) = result {
                let _ = channel.send(SafeHttpStreamEvent::Error {
                    message: msg.clone(),
                });
            }
            result
        });
        state.insert(request_id.clone(), join.abort_handle());
        let outcome = join.await;
        state.remove(&request_id);
        match outcome {
            Ok(inner) => inner,
            Err(join_err) if join_err.is_cancelled() => Err("AbortError: request cancelled".into()),
            Err(join_err) => Err(format!("safe_http_fetch task error: {join_err}")),
        }
    })
    .await
}

/// Cancels an in-flight `safe_http_fetch` request by its `request_id`.
#[tauri::command]
pub async fn safe_http_cancel(
    state: State<'_, SafeHttpState>,
    request_id: String,
) -> Result<bool, String> {
    crate::panic_guard::run_guarded_async("safe_http_cancel", async move {
        Ok(state.cancel(&request_id))
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::{Ipv4Addr, Ipv6Addr};
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    #[test]
    fn policy_blocks_private_https_and_allows_ll1_local_http() {
        assert!(validate_outbound_url_policy("https://api.openai.com/v1/chat").is_ok());
        assert!(validate_outbound_url_policy("http://127.0.0.1:11434/api/chat").is_ok());
        assert!(validate_outbound_url_policy("http://localhost:11434/v1/models").is_ok());
        assert!(validate_outbound_url_policy("http://192.168.1.20:8080/v1").is_ok());

        for bad in [
            "http://example.com/v1",
            "http://169.254.169.254/latest/meta-data",
            "https://127.0.0.1/admin",
            "https://10.0.0.1/secret",
            "https://metadata.google.internal/",
            "https://user:pass@api.example.com/",
            "file:///etc/passwd",
        ] {
            assert!(
                validate_outbound_url_policy(bad).is_err(),
                "expected blocked URL: {bad}"
            );
        }
    }

    #[tokio::test]
    async fn dns_rebinding_to_private_or_metadata_ip_is_blocked() {
        let validated =
            validate_outbound_url_policy("https://rebind.attacker.example/v1/chat").unwrap();
        for bad_ip in [
            IpAddr::V4(Ipv4Addr::new(127, 0, 0, 1)),
            IpAddr::V4(Ipv4Addr::new(169, 254, 169, 254)),
            IpAddr::V4(Ipv4Addr::new(10, 0, 0, 5)),
            IpAddr::V4(Ipv4Addr::new(100, 64, 0, 1)),
            IpAddr::V6(Ipv6Addr::LOCALHOST),
        ] {
            let err = resolve_and_validate_addrs(&validated, |_, port| async move {
                Ok(vec![SocketAddr::new(bad_ip, port)])
            })
            .await
            .expect_err("must reject private resolved IP");
            assert!(err.contains("DNS rebinding SSRF prevention"), "got: {err}");
        }
    }

    #[tokio::test]
    async fn local_http_domain_cannot_resolve_to_metadata_or_public_ip() {
        let validated = validate_outbound_url_policy("http://ollama.local:11434/api/tags").unwrap();
        assert!(validated.is_local_http);
        let err = resolve_and_validate_addrs(&validated, |_, port| async move {
            Ok(vec![SocketAddr::new(
                IpAddr::V4(Ipv4Addr::new(169, 254, 169, 254)),
                port,
            )])
        })
        .await
        .expect_err("must reject metadata IP for .local");
        assert!(err.contains("disallowed IP"), "got: {err}");

        let ok = resolve_and_validate_addrs(&validated, |_, port| async move {
            Ok(vec![SocketAddr::new(
                IpAddr::V4(Ipv4Addr::new(192, 168, 1, 55)),
                port,
            )])
        })
        .await
        .expect("RFC 1918 IP allowed for .local HTTP");
        assert_eq!(ok.unwrap().len(), 1);
    }

    #[test]
    fn cross_origin_redirect_strips_auth_and_cookie_headers() {
        let headers = vec![
            ("Authorization".into(), "Bearer secret".into()),
            ("Proxy-Authorization".into(), "Basic xyz".into()),
            ("Cookie".into(), "sid=1".into()),
            ("Content-Type".into(), "application/json".into()),
            ("X-Trace".into(), "keep".into()),
        ];
        let stripped = prepare_redirect_headers(&headers, true, true);
        assert_eq!(stripped, vec![("X-Trace".into(), "keep".into())]);

        let same_origin = prepare_redirect_headers(&headers, false, false);
        assert_eq!(same_origin.len(), 5);
    }

    #[tokio::test]
    async fn streams_chunks_over_local_loopback_http() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let (mut sock, _) = listener.accept().await.unwrap();
            let mut req_buf = [0u8; 1024];
            let _ = sock.read(&mut req_buf).await;
            let resp = "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nContent-Length: 11\r\nConnection: close\r\n\r\ndata: hello";
            sock.write_all(resp.as_bytes()).await.unwrap();
        });

        let mut events = Vec::new();
        execute_safe_http_request(
            SafeHttpRequest {
                request_id: "req-1".into(),
                url: format!("http://127.0.0.1:{}/stream", addr.port()),
                method: Some("GET".into()),
                headers: None,
                body_base64: None,
                timeout_ms: Some(5_000),
            },
            |_, _| async { Ok(vec![]) },
            |ev| {
                events.push(ev);
                Ok(())
            },
        )
        .await
        .expect("loopback stream should succeed");

        server.await.unwrap();
        assert!(matches!(
            events.first(),
            Some(SafeHttpStreamEvent::Headers { status: 200, .. })
        ));
        assert!(matches!(events.last(), Some(SafeHttpStreamEvent::End)));
        let combined: Vec<u8> = events
            .iter()
            .filter_map(|e| match e {
                SafeHttpStreamEvent::Chunk { data_base64 } => {
                    base64::engine::general_purpose::STANDARD
                        .decode(data_base64)
                        .ok()
                }
                _ => None,
            })
            .flatten()
            .collect();
        assert_eq!(String::from_utf8(combined).unwrap(), "data: hello");
    }
}
