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
use std::pin::Pin;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;

use base64::Engine as _;
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager, State};

use crate::commands::web_fetch::is_blocked_ip;
use crate::err_ctx::{lock_recover, OptionCtxExt, ResultCtxExt};

#[path = "safe_http_vault.rs"]
mod vault_auth;
use vault_auth::*;

const MAX_REDIRECT_HOPS: usize = 5;
const DEFAULT_CONNECT_TIMEOUT_SECS: u64 = 15;
const DEFAULT_CONNECT_TIMEOUT_MS: u64 = DEFAULT_CONNECT_TIMEOUT_SECS * 1000;
const MIN_CONNECT_TIMEOUT_MS: u64 = 50;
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

#[cfg(test)]
thread_local! {
    /// 测试线程私有 Air-Gap 覆盖槽：防止 Air-Gap 单元测试修改全局原子开关时
    /// 污染其它并发执行 HTTP / GitHub / WebDAV / MCP 测试的线程。
    static TEST_THREAD_AIR_GAP_OVERRIDE: std::cell::Cell<Option<bool>> = const { std::cell::Cell::new(None) };
}
type ActiveSafeHttpMap = Arc<Mutex<HashMap<String, (u64, tokio::task::AbortHandle)>>>;
static ACTIVE_SAFE_HTTP_REGISTRY: Mutex<Option<ActiveSafeHttpMap>> = Mutex::new(None);

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
struct SafeHttpClientPoolKey {
    proxy_url: Option<String>,
    pinned_domain: Option<String>,
    pinned_raw_host: Option<String>,
    pinned_addrs: Vec<SocketAddr>,
    connect_timeout_ms: u64,
}

const MAX_POOLED_HTTP_CLIENTS: usize = 64;
static SAFE_HTTP_CLIENT_POOL: OnceLock<Mutex<HashMap<SafeHttpClientPoolKey, reqwest::Client>>> =
    OnceLock::new();

fn client_pool() -> &'static Mutex<HashMap<SafeHttpClientPoolKey, reqwest::Client>> {
    SAFE_HTTP_CLIENT_POOL.get_or_init(|| Mutex::new(HashMap::new()))
}

/// Registers the process-wide `SafeHttpState` request map so enabling Air-Gap
/// immediately aborts all in-flight outbound HTTP transfers.
pub fn register_active_state(state: &SafeHttpState) {
    let mut guard = lock_recover(&ACTIVE_SAFE_HTTP_REGISTRY);
    *guard = Some(Arc::clone(&state.active));
}

pub(crate) fn abort_all_active_requests() {
    let map = { lock_recover(&ACTIVE_SAFE_HTTP_REGISTRY).clone() };
    if let Some(active) = map {
        let mut guard = lock_recover(&active);
        for (_, (_, handle)) in guard.drain() {
            handle.abort();
        }
    }
}

/// Cold-start Air-Gap restoration delegated to `crate::air_gap` (single source of truth:
/// `<app_data_dir>/air-gap.json`, with legacy `air-gap-mode.json` and `app-state.json::offlineMode` fallback).
pub fn init_air_gap_from_app_data_dir(app_data_dir: &std::path::Path) {
    let status = crate::air_gap::init_from_app_data_dir(app_data_dir);
    #[cfg(test)]
    TEST_THREAD_AIR_GAP_OVERRIDE.with(|cell| {
        if cell.get().is_some() {
            cell.set(Some(status.enabled));
        }
    });
    let _ = status;
}

/// Returns whether Rust transport-layer physical Air-Gap / offline blocking is enabled.
pub fn is_air_gap_mode_enabled() -> bool {
    #[cfg(test)]
    if let Some(local) = TEST_THREAD_AIR_GAP_OVERRIDE.with(|cell| cell.get()) {
        return local;
    }
    crate::air_gap::is_air_gap_enabled()
}

/// Fail-closed guard for non-HTTP external channels (cloud CLI subprocesses / proxies).
pub fn require_air_gap_disabled(channel: &str) -> Result<(), String> {
    if is_air_gap_mode_enabled() {
        return Err(format!(
            "[SEC-AIRGAP] 物理断网 / 离线模式（Air-Gap）已启用，已阻止外部通道 `{channel}` 建立网络或云端 CLI 连接。"
        ));
    }
    Ok(())
}

/// Sets Rust transport-layer physical Air-Gap / offline blocking (test helper; production callers
/// use `set_air_gap_mode_with_handle` / `crate::air_gap::set_air_gap_mode` to surface env-lock errors).
#[cfg(test)]
pub fn set_air_gap_mode_enabled(enabled: bool) {
    #[cfg(test)]
    {
        let handled_locally = TEST_THREAD_AIR_GAP_OVERRIDE.with(|cell| {
            if cell.get().is_some() {
                cell.set(Some(enabled));
                true
            } else {
                false
            }
        });
        if handled_locally {
            if enabled {
                abort_all_active_requests();
                crate::mcp_remote_sse::close_all_legacy_sse_streams(
                    "[SEC-AIRGAP] Air-Gap mode enabled",
                );
                crate::mcp_remote_http::clear_remote_credential_cache();
            }
            return;
        }
    }
    if let Err(err) = crate::air_gap::set_air_gap_mode(enabled) {
        log::warn!("[safe_http] air-gap mode update rejected: {err}");
    }
}

#[derive(Default)]
pub struct SafeHttpState {
    active: Arc<Mutex<HashMap<String, (u64, tokio::task::AbortHandle)>>>,
    next_seq: AtomicU64,
}

impl SafeHttpState {
    pub fn stop_sync(&self) {
        let mut guard = lock_recover(&self.active);
        for (_, (_, handle)) in guard.drain() {
            handle.abort();
        }
    }

    fn insert(&self, request_id: String, handle: tokio::task::AbortHandle) -> u64 {
        let seq = self.next_seq.fetch_add(1, Ordering::Relaxed);
        let mut guard = lock_recover(&self.active);
        if let Some((_, prev)) = guard.insert(request_id, (seq, handle)) {
            prev.abort();
        }
        seq
    }

    fn remove(&self, request_id: &str, seq: u64) {
        let mut guard = lock_recover(&self.active);
        if guard.get(request_id).is_some_and(|(s, _)| *s == seq) {
            guard.remove(request_id);
        }
    }

    fn cancel(&self, request_id: &str) -> bool {
        let mut guard = lock_recover(&self.active);
        if let Some((_, handle)) = guard.remove(request_id) {
            handle.abort();
            true
        } else {
            false
        }
    }
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SafeHttpVaultAuth {
    pub vault_key: String,
    pub header_name: String,
    pub value_prefix: Option<String>,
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
    #[serde(default)]
    pub connect_timeout_ms: Option<u64>,
    #[serde(default)]
    pub vault_auth: Option<SafeHttpVaultAuth>,
    #[serde(default)]
    pub redirect: Option<String>,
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

/// 判断主机名或 IP 字面量是否为云元数据服务或 IPv6 链路本地地址（无论直连或代理模式均无条件拦截）。
pub(crate) fn is_cloud_metadata_host(host: &str) -> bool {
    let trimmed = host.trim().trim_end_matches('.').to_ascii_lowercase();
    if matches!(
        trimmed.as_str(),
        "metadata.google.internal"
            | "metadata.goog"
            | "metadata.azure.internal"
            | "metadata"
            | "instance-data"
            | "instance-data.ec2.internal"
    ) || trimmed.ends_with(".metadata.google.internal")
        || trimmed.ends_with(".metadata.goog")
    {
        return true;
    }
    if let Some(ip) = parse_host_ip(&trimmed) {
        return match ip {
            IpAddr::V4(v4) => {
                let [o0, o1, o2, o3] = v4.octets();
                v4.is_link_local()
                    || (o0 == 100 && o1 == 100 && o2 == 100 && o3 == 200)
                    || (o0 == 192 && o1 == 0 && o2 == 0 && o3 == 192)
            }
            IpAddr::V6(v6) => {
                if let Some(mapped) = v6.to_ipv4_mapped().or_else(|| v6.to_ipv4()) {
                    let [o0, o1, o2, o3] = mapped.octets();
                    return mapped.is_link_local()
                        || (o0 == 100 && o1 == 100 && o2 == 100 && o3 == 200)
                        || (o0 == 192 && o1 == 0 && o2 == 0 && o3 == 192);
                }
                let segs = v6.segments();
                (segs[0] & 0xffc0) == 0xfe80 || segs == [0xfd00, 0x0ec2, 0, 0, 0, 0, 0, 0x0254]
            }
        };
    }
    false
}

/// 判断主机名或 IP 字面量是否为严格本地回环地址（`localhost` / `127.0.0.0/8` / `[::1]`）。
pub(crate) fn is_loopback_http_hostname(host: &str) -> bool {
    let trimmed = host.trim().trim_end_matches('.').to_ascii_lowercase();
    if trimmed == "localhost" || trimmed == "[::1]" || trimmed == "::1" {
        return true;
    }
    if let Some(ip) = parse_host_ip(&trimmed) {
        return ip.is_loopback();
    }
    false
}

/// 判断 IP 是否为严格局域网私网地址：RFC1918 IPv4（`10/8`、`172.16/12`、`192.168/16`）
/// 或非云元数据 IPv6 ULA（`fc00::/7`，显式排除 AWS IMDSv2 `fd00:ec2::254`）。
/// 回环、链路本地、云元数据、`0.0.0.0/8` 与 CGNAT 均返回 `false`。
pub(crate) fn is_private_lan_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => {
            let [o0, o1, _, _] = v4.octets();
            o0 == 10 || (o0 == 172 && (16..=31).contains(&o1)) || (o0 == 192 && o1 == 168)
        }
        IpAddr::V6(v6) => {
            let segs = v6.segments();
            (segs[0] & 0xfe00) == 0xfc00 && segs != [0xfd00, 0x0ec2, 0, 0, 0, 0, 0, 0x0254]
        }
    }
}

fn is_local_http_hostname(host: &str) -> bool {
    let trimmed = host.trim().trim_end_matches('.').to_ascii_lowercase();
    if trimmed.is_empty() || is_cloud_metadata_host(&trimmed) {
        return false;
    }
    if is_loopback_http_hostname(&trimmed) {
        return true;
    }
    if let Some(prefix) = trimmed.strip_suffix(".local") {
        return !prefix.is_empty()
            && !prefix.starts_with('.')
            && !prefix.ends_with('.')
            && prefix != "metadata"
            && !prefix.ends_with(".metadata");
    }
    if let Some(ip) = parse_host_ip(&trimmed) {
        return is_private_lan_ip(ip);
    }
    false
}

pub(crate) fn is_tun_fake_ip_v4(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => {
            let [o0, o1, _, _] = v4.octets();
            o0 == 198 && (o1 == 18 || o1 == 19)
        }
        IpAddr::V6(_) => false,
    }
}

fn is_allowed_local_http_ip(ip: IpAddr) -> bool {
    ip.is_loopback() || is_private_lan_ip(ip)
}

fn is_reserved_https_hostname(host: &str) -> bool {
    let trimmed = host.trim().trim_end_matches('.').to_ascii_lowercase();
    trimmed.is_empty()
        || is_cloud_metadata_host(&trimmed)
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
    let Ok(url) = reqwest::Url::parse(raw.trim()) else {
        return Err(format!(
            "[SEC-02] Invalid URL: {}",
            raw.chars().take(120).collect::<String>()
        ));
    };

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
        .ok_or_msg("[SEC-02] URL missing hostname.")?;
    let port = url
        .port_or_known_default()
        .ok_or_msg("[SEC-02] Unable to determine target port.")?;

    if is_cloud_metadata_host(raw_host) {
        return Err(format!(
            "[SEC-02] Blocked request to cloud metadata/link-local address: {raw_host}. SSRF prevention."
        ));
    }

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

/// 代理模式下的 SSRF 边界校验：绝不放任云元数据主机/IP 或非回环 RFC1918 / `.local` 内网目标借道代理绕过。
pub(crate) fn validate_proxy_hop_policy(validated: &ValidatedOutboundUrl) -> Result<(), String> {
    let raw_host = validated
        .url
        .host_str()
        .map(str::trim)
        .filter(|h| !h.is_empty())
        .ok_or_msg("[SEC-02] URL missing hostname.")?;
    if is_cloud_metadata_host(raw_host) {
        return Err(format!(
            "[SEC-02] Blocked proxied request to cloud metadata/link-local address: {raw_host}. SSRF prevention."
        ));
    }
    if validated.is_local_http && !is_loopback_http_hostname(raw_host) {
        return Err(format!(
            "[SEC-02] Blocked proxied request to non-loopback private/LAN address: {raw_host}. SSRF prevention."
        ));
    }
    if let Some(ip) = parse_host_ip(raw_host) {
        if is_blocked_ip(ip) && !is_loopback_http_hostname(raw_host) {
            return Err(format!(
                "[SEC-02] Blocked proxied request to private/reserved address: {raw_host}. SSRF prevention."
            ));
        }
    }
    Ok(())
}

fn split_no_proxy_entry_host_port(entry: &str) -> Option<(&str, Option<u16>)> {
    let trimmed = entry.trim();
    if trimmed.is_empty() {
        return None;
    }
    if let Some(rest) = trimmed.strip_prefix('[') {
        let close = rest.find(']')?;
        let (host, after) = (&rest[..close], &rest[close + 1..]);
        if host.is_empty() {
            return None;
        }
        return if after.is_empty() {
            Some((host, None))
        } else {
            Some((host, Some(after.strip_prefix(':')?.parse::<u16>().ok()?)))
        };
    }
    if let Some(slash_idx) = trimmed.find('/') {
        let suffix = &trimmed[slash_idx + 1..];
        return match suffix.split_once(':') {
            Some((p, port)) => Some((
                &trimmed[..slash_idx + 1 + p.len()],
                Some(port.parse().ok()?),
            )),
            None => Some((trimmed, None)),
        };
    }
    if trimmed.matches(':').count() >= 2 {
        return Some((trimmed, None));
    }
    match trimmed.split_once(':') {
        Some((host, port)) if !host.is_empty() => Some((host, Some(port.parse().ok()?))),
        Some(_) => None,
        None => Some((trimmed, None)),
    }
}

fn ip_in_cidr(cidr: &str, target_ip: IpAddr) -> bool {
    let Some((ip_str, prefix_str)) = cidr.split_once('/') else {
        return false;
    };
    let (Ok(prefix), Some(net_ip)) = (prefix_str.trim().parse::<u8>(), parse_host_ip(ip_str))
    else {
        return false;
    };
    match (net_ip, target_ip) {
        (IpAddr::V4(net), IpAddr::V4(tgt)) if prefix <= 32 => {
            let mask = if prefix == 0 {
                0u32
            } else {
                !0u32 << (32 - prefix)
            };
            (u32::from(net) & mask) == (u32::from(tgt) & mask)
        }
        (IpAddr::V6(net), IpAddr::V6(tgt)) if prefix <= 128 => {
            let mask = if prefix == 0 {
                0u128
            } else {
                !0u128 << (128 - prefix)
            };
            (u128::from(net) & mask) == (u128::from(tgt) & mask)
        }
        _ => false,
    }
}

fn domain_suffix_matches(norm_host: &str, suffix: &str, allow_exact: bool) -> bool {
    !suffix.is_empty()
        && ((allow_exact && norm_host == suffix)
            || (norm_host.len() > suffix.len()
                && norm_host.ends_with(suffix)
                && norm_host.as_bytes()[norm_host.len() - suffix.len() - 1] == b'.'))
}

/// 按标准 `NO_PROXY` / `no_proxy` 规则匹配目标主机与端口（支持 `*`、域后缀、IP/CIDR 及 `:port`）。
pub(crate) fn matches_no_proxy_list(no_proxy_raw: &str, host: &str, port: u16) -> bool {
    let norm_host = host
        .trim()
        .trim_start_matches('[')
        .trim_end_matches(']')
        .trim_end_matches('.')
        .to_ascii_lowercase();
    if norm_host.is_empty() {
        return false;
    }
    let target_ip = parse_host_ip(host);
    for raw_entry in no_proxy_raw.split(',') {
        let Some((entry_host, entry_port)) = split_no_proxy_entry_host_port(raw_entry) else {
            continue;
        };
        if entry_port.is_some_and(|p| p != port) {
            continue;
        }
        if entry_host == "*"
            || (entry_host.contains('/') && target_ip.is_some_and(|ip| ip_in_cidr(entry_host, ip)))
            || parse_host_ip(entry_host).is_some_and(|eip| target_ip == Some(eip))
        {
            return true;
        }
        let norm_entry = entry_host.trim().trim_end_matches('.').to_ascii_lowercase();
        let matched = match norm_entry.strip_prefix("*.") {
            Some(ws) => domain_suffix_matches(&norm_host, ws, false),
            None => domain_suffix_matches(
                &norm_host,
                norm_entry.strip_prefix('.').unwrap_or(&norm_entry),
                true,
            ),
        };
        if matched {
            return true;
        }
    }
    false
}

fn read_no_proxy_env() -> Option<String> {
    crate::proxy::effective_no_proxy()
}

pub(crate) fn is_host_bypassed_by_no_proxy(host: &str, port: u16) -> bool {
    read_no_proxy_env().is_some_and(|raw| matches_no_proxy_list(&raw, host, port))
}

fn read_configured_proxy_for_scheme(scheme: &str) -> Option<String> {
    crate::proxy::effective_proxy_for_scheme(scheme)
}

fn has_configured_proxy_for_scheme(scheme: &str) -> bool {
    read_configured_proxy_for_scheme(scheme).is_some()
}

/// 为目标 URL 解析已配置且通过安全校验的系统/环境代理地址；
/// 回环主机与命中 `NO_PROXY`/`no_proxy` 的目标返回 `Ok(None)`（直连），
/// 非法代理 URL 或指向云元数据地址的代理配置按 fail-closed 返回 `Err`。
pub(crate) fn resolve_configured_proxy_for_url(
    url: &reqwest::Url,
) -> Result<Option<String>, String> {
    let Some(host) = url.host_str().map(str::trim).filter(|h| !h.is_empty()) else {
        return Ok(None);
    };
    if is_loopback_http_hostname(host) {
        return Ok(None);
    }
    let port = url.port_or_known_default().unwrap_or(443);
    if is_host_bypassed_by_no_proxy(host, port) {
        return Ok(None);
    }
    let Some(proxy_raw) = read_configured_proxy_for_scheme(url.scheme()) else {
        return Ok(None);
    };
    if proxy_raw
        .chars()
        .any(|c| c.is_control() || c.is_whitespace())
    {
        return Err(
            "[SEC-02] Configured proxy URL contains whitespace or control characters.".to_string(),
        );
    }
    let parsed = reqwest::Url::parse(&proxy_raw)
        .map_err(|_| "[SEC-02] Configured proxy URL is invalid.".to_string())?;
    if !matches!(parsed.scheme(), "http" | "https") {
        return Err(format!(
            "[SEC-02] Unsupported proxy URL scheme '{}'; only http:// and https:// are allowed.",
            parsed.scheme()
        ));
    }
    let proxy_host = parsed
        .host_str()
        .map(str::trim)
        .filter(|h| !h.is_empty())
        .ok_or_msg("[SEC-02] Configured proxy URL missing hostname.")?;
    if parsed.port_or_known_default().unwrap_or(0) == 0 {
        return Err("[SEC-02] Configured proxy URL has invalid port 0.".to_string());
    }
    if is_cloud_metadata_host(proxy_host) {
        return Err(format!(
            "[SEC-02] Blocked proxy URL pointing to cloud metadata/link-local address: {proxy_host}."
        ));
    }
    Ok(Some(proxy_raw))
}

/// 回环主机（`localhost` / `127.0.0.0/8` / `[::1]`）以及命中 `NO_PROXY`/`no_proxy` 的目标
/// 始终走直连/DNS Pinning 分支，避免全局代理开启时把内网/LAN 目标死锁在代理拦截门禁里。
fn should_use_proxy_for_url(validated: &ValidatedOutboundUrl) -> bool {
    let Some(host) = validated.url.host_str() else {
        return false;
    };
    if is_loopback_http_hostname(host) {
        return false;
    }
    if is_host_bypassed_by_no_proxy(host, validated.port) {
        return false;
    }
    has_configured_proxy_for_scheme(validated.url.scheme())
}

type BoxedDnsFuture = Pin<Box<dyn Future<Output = Result<Vec<SocketAddr>, String>> + Send>>;

/// Resolves DNS and validates every returned IP against SSRF policy before pinning `SocketAddr`s.
#[cfg(test)]
pub(crate) async fn resolve_and_validate_addrs<F, Fut>(
    validated: &ValidatedOutboundUrl,
    mut resolver: F,
) -> Result<Option<Vec<SocketAddr>>, String>
where
    F: FnMut(String, u16) -> Fut + Send,
    Fut: Future<Output = Result<Vec<SocketAddr>, String>> + Send + 'static,
{
    let mut boxed =
        |domain: String, port: u16| -> BoxedDnsFuture { Box::pin(resolver(domain, port)) };
    resolve_and_validate_addrs_dyn(validated, &mut boxed).await
}

async fn resolve_and_validate_addrs_dyn(
    validated: &ValidatedOutboundUrl,
    resolver: &mut (dyn FnMut(String, u16) -> BoxedDnsFuture + Send),
) -> Result<Option<Vec<SocketAddr>>, String> {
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
        if is_air_gap_mode_enabled() && !ip.is_loopback() {
            return Err(format!(
                "[SEC-AIRGAP] Air-gap/offline mode is enabled: blocked outbound request to {domain}."
            ));
        }
        if validated.is_local_http {
            if !is_allowed_local_http_ip(ip) {
                return Err(format!(
                    "[SEC-02] Local HTTP host {domain} resolved to disallowed IP {ip} (SSRF prevention)."
                ));
            }
        } else if is_blocked_ip(ip) && !is_tun_fake_ip_v4(ip) {
            return Err(format!(
                "[SEC-02] DNS resolved {domain} to private/reserved IP {ip} (DNS rebinding SSRF prevention)."
            ));
        }
    }

    let mut pinned: Vec<SocketAddr> = Vec::with_capacity(resolved.len());
    for addr in resolved {
        if addr.port() == 0 {
            pinned.push(SocketAddr::new(addr.ip(), validated.port));
        } else {
            pinned.push(addr);
        }
    }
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

fn resolve_connect_timeout_ms(connect_timeout_ms: Option<u64>) -> u64 {
    match connect_timeout_ms {
        Some(ms) if ms > 0 => ms.clamp(MIN_CONNECT_TIMEOUT_MS, MAX_REQUEST_TIMEOUT_MS),
        _ => DEFAULT_CONNECT_TIMEOUT_MS,
    }
}

fn build_hop_client(
    validated: &ValidatedOutboundUrl,
    pinned_addrs: Option<&[SocketAddr]>,
    connect_timeout_ms: Option<u64>,
) -> Result<reqwest::Client, String> {
    let use_proxy = should_use_proxy_for_url(validated);
    let proxy_url = if use_proxy {
        resolve_configured_proxy_for_url(&validated.url)?
    } else {
        None
    };

    let (pinned_domain, pinned_raw_host, pinned_vec) = if proxy_url.is_none() {
        if let (Some(domain), Some(pinned)) = (validated.domain.as_ref(), pinned_addrs) {
            let raw_host = validated
                .url
                .host_str()
                .map(|h| h.to_ascii_lowercase())
                .filter(|raw| raw != domain);
            (Some(domain.clone()), raw_host, pinned.to_vec())
        } else {
            (None, None, Vec::new())
        }
    } else {
        (None, None, Vec::new())
    };

    let effective_connect_timeout_ms = resolve_connect_timeout_ms(connect_timeout_ms);
    let pool_key = SafeHttpClientPoolKey {
        proxy_url: proxy_url.clone(),
        pinned_domain: pinned_domain.clone(),
        pinned_raw_host: pinned_raw_host.clone(),
        pinned_addrs: pinned_vec.clone(),
        connect_timeout_ms: effective_connect_timeout_ms,
    };

    if let Some(existing) = lock_recover(client_pool()).get(&pool_key).cloned() {
        return Ok(existing);
    }

    let mut builder = reqwest::Client::builder()
        .connect_timeout(Duration::from_millis(effective_connect_timeout_ms))
        .redirect(reqwest::redirect::Policy::none());

    if let Some(ref p_url) = proxy_url {
        let proxy = reqwest::Proxy::all(p_url).ctx("Failed to configure safe HTTP proxy")?;
        builder = builder.no_proxy().proxy(proxy);
    } else {
        builder = builder.no_proxy();
        if let Some(ref domain) = pinned_domain {
            builder = builder.resolve_to_addrs(domain, &pinned_vec);
            if let Some(ref raw_lower) = pinned_raw_host {
                builder = builder.resolve_to_addrs(raw_lower, &pinned_vec);
            }
        }
    }

    let client = builder.build().ctx("Failed to build safe HTTP client")?;
    let mut pool = lock_recover(client_pool());
    if pool.len() >= MAX_POOLED_HTTP_CLIENTS {
        pool.clear();
    }
    pool.insert(pool_key, client.clone());
    Ok(client)
}

fn validate_redirect_hop(
    current_validated: &ValidatedOutboundUrl,
    next_url: &reqwest::Url,
) -> Result<ValidatedOutboundUrl, String> {
    let next_validated = validate_outbound_url_policy(next_url.as_str())?;
    if !current_validated.is_local_http && next_validated.is_local_http {
        return Err(format!(
            "[SEC-02] Blocked redirect from public origin to local/private address: {}. SSRF prevention.",
            next_validated.url.host_str().unwrap_or_default()
        ));
    }
    Ok(next_validated)
}

async fn system_dns_lookup(domain: String, port: u16) -> Result<Vec<SocketAddr>, String> {
    match tokio::net::lookup_host((domain.as_str(), port)).await {
        Ok(iter) => Ok(iter.collect::<Vec<_>>()),
        Err(e) => Err(format!(
            "network error: DNS lookup failed for {domain}: {e}"
        )),
    }
}

#[cfg(test)]
async fn execute_safe_http_request<F, Fut>(
    req: SafeHttpRequest,
    mut resolver: F,
    mut emit: impl FnMut(SafeHttpStreamEvent) -> Result<(), String> + Send,
) -> Result<(), String>
where
    F: FnMut(String, u16) -> Fut + Send,
    Fut: Future<Output = Result<Vec<SocketAddr>, String>> + Send + 'static,
{
    let mut boxed =
        |domain: String, port: u16| -> BoxedDnsFuture { Box::pin(resolver(domain, port)) };
    execute_safe_http_request_dyn(req, &mut boxed, &mut emit).await
}

/// Enforces physical Air-Gap / offline transport blocking for a parsed URL.
///
/// When Air-Gap mode is active, only strict loopback hosts (`localhost`, `127.0.0.0/8`, `[::1]`)
/// are permitted; every public HTTPS host and non-loopback LAN/RFC1918/mDNS host is rejected.
pub(crate) fn enforce_air_gap_url(url: &reqwest::Url) -> Result<(), String> {
    if !is_air_gap_mode_enabled() {
        return Ok(());
    }
    let raw_host = url
        .host_str()
        .map(str::trim)
        .filter(|h| !h.is_empty())
        .ok_or_msg("[SEC-AIRGAP] Air-gap/offline mode is enabled: URL missing hostname.")?;
    if !is_loopback_http_hostname(raw_host) {
        return Err(format!(
            "[SEC-AIRGAP] Air-gap/offline mode is enabled: blocked outbound request to {raw_host}."
        ));
    }
    Ok(())
}

/// Enforces physical Air-Gap / offline transport blocking for a request hop.
fn enforce_air_gap_policy(validated: &ValidatedOutboundUrl) -> Result<(), String> {
    enforce_air_gap_url(&validated.url)
}

fn build_hop_request(
    client: &reqwest::Client,
    current_method: &str,
    url: &str,
    headers: &[(String, String)],
    body: Option<&[u8]>,
    timeout_ms: Option<u64>,
) -> Result<reqwest::RequestBuilder, String> {
    let method = reqwest::Method::from_bytes(current_method.as_bytes())
        .ctx_fmt(format_args!("Invalid HTTP method '{current_method}'"))?;
    let mut request_builder = client.request(method, url);
    if let Some(ms) = timeout_ms.filter(|ms| *ms > 0) {
        request_builder =
            request_builder.timeout(Duration::from_millis(ms.min(MAX_REQUEST_TIMEOUT_MS)));
    }
    for (name, value) in headers {
        let trimmed_name = name.trim();
        if trimmed_name.is_empty() {
            continue;
        }
        let header_name = reqwest::header::HeaderName::from_bytes(trimmed_name.as_bytes())
            .ctx_fmt(format_args!("Invalid header name '{trimmed_name}'"))?;
        let header_val = reqwest::header::HeaderValue::from_str(value)
            .ctx_fmt(format_args!("Invalid header value for '{trimmed_name}'"))?;
        request_builder = request_builder.header(header_name, header_val);
    }
    if let Some(body_bytes) = body {
        request_builder = request_builder.body(body_bytes.to_vec());
    }
    Ok(request_builder)
}

async fn stream_http_response(
    mut response: reqwest::Response,
    final_url: String,
    emit: &mut (dyn FnMut(SafeHttpStreamEvent) -> Result<(), String> + Send),
) -> Result<(), String> {
    let status = response.status();
    let status_code = status.as_u16();
    let mut resp_headers: Vec<(String, String)> = Vec::new();
    for (k, v) in response.headers().iter() {
        if let Ok(s) = v.to_str() {
            resp_headers.push((k.as_str().to_string(), s.to_string()));
        }
    }
    emit(SafeHttpStreamEvent::Headers {
        status: status_code,
        status_text: status.canonical_reason().unwrap_or("").to_string(),
        final_url,
        headers: resp_headers,
    })?;

    loop {
        let chunk = match response.chunk().await {
            Ok(Some(c)) => c,
            Ok(None) => break,
            Err(e) => {
                return Err(format!(
                    "network error reading response body: {}",
                    e.without_url()
                ));
            }
        };
        if !chunk.is_empty() {
            let encoded = base64::engine::general_purpose::STANDARD.encode(&chunk);
            emit(SafeHttpStreamEvent::Chunk {
                data_base64: encoded,
            })?;
        }
    }
    emit(SafeHttpStreamEvent::End)
}

async fn execute_safe_http_request_dyn(
    req: SafeHttpRequest,
    resolver: &mut (dyn FnMut(String, u16) -> BoxedDnsFuture + Send),
    emit: &mut (dyn FnMut(SafeHttpStreamEvent) -> Result<(), String> + Send),
) -> Result<(), String> {
    let mut current_validated = validate_outbound_url_policy(&req.url)?;
    enforce_air_gap_policy(&current_validated)?;

    let mut current_method = req
        .method
        .as_deref()
        .unwrap_or("GET")
        .trim()
        .to_ascii_uppercase();
    let mut current_headers = req.headers.unwrap_or_default();
    let prepared_vault = prepare_request_vault_auth(
        req.vault_auth,
        &mut current_validated.url,
        &mut current_headers,
    )
    .await?;
    let vault_auth_plaintext_loopback = prepared_vault.plaintext_loopback;
    let injected_url_secrets = prepared_vault.injected_url_secrets;
    let injected_query_param_names = prepared_vault.injected_query_param_names;
    let mut current_body = match req.body_base64 {
        Some(b64) if !b64.is_empty() => Some(
            base64::engine::general_purpose::STANDARD
                .decode(b64.as_bytes())
                .ctx("Invalid base64 request body")?,
        ),
        _ => None,
    };

    for hop in 0..=MAX_REDIRECT_HOPS {
        enforce_air_gap_policy(&current_validated)?;
        let use_proxy = should_use_proxy_for_url(&current_validated);
        let pinned = if use_proxy {
            validate_proxy_hop_policy(&current_validated)?;
            let _ = resolve_configured_proxy_for_url(&current_validated.url)?;
            // Regression #136.3: always enforce DNS resolution + is_blocked_ip SSRF validation
            // even when HTTP_PROXY/HTTPS_PROXY/ALL_PROXY is configured.
            let _ = resolve_and_validate_addrs_dyn(&current_validated, resolver).await?;
            None
        } else {
            let addrs = resolve_and_validate_addrs_dyn(&current_validated, resolver).await?;
            if hop == 0
                && vault_auth_plaintext_loopback
                && addrs
                    .as_deref()
                    .is_some_and(|list| list.iter().any(|addr| !addr.ip().is_loopback()))
            {
                return Err(
                    "[SEC-VAULT-AUTH] Refusing to send vault credentials over plaintext HTTP when DNS resolves to a non-loopback IP."
                        .to_string(),
                );
            }
            addrs
        };
        let client = build_hop_client(
            &current_validated,
            pinned.as_deref(),
            req.connect_timeout_ms,
        )?;
        let request_builder = build_hop_request(
            &client,
            &current_method,
            current_validated.url.as_str(),
            &current_headers,
            current_body.as_deref(),
            req.timeout_ms,
        )?;

        let response = match request_builder.send().await {
            Ok(resp) => resp,
            Err(e) => {
                return Err(format!(
                    "error sending request for url: {}",
                    e.without_url()
                ));
            }
        };

        let status_code = response.status().as_u16();
        let redirect_error_mode = req
            .redirect
            .as_deref()
            .is_some_and(|mode| mode.trim().eq_ignore_ascii_case("error"));
        if redirect_error_mode && matches!(status_code, 300 | 301 | 302 | 303 | 307 | 308) {
            return Err(format!(
                "[SEC-02] Redirect blocked by redirect='error' policy (HTTP {status_code})."
            ));
        }
        let is_redirect = matches!(status_code, 301 | 302 | 303 | 307 | 308);
        if is_redirect {
            if let Some(location_val) = response.headers().get(reqwest::header::LOCATION) {
                let Ok(location_str) = location_val.to_str() else {
                    return Err("[SEC-02] Invalid non-UTF8 redirect Location header.".to_string());
                };
                if hop >= MAX_REDIRECT_HOPS {
                    return Err(format!(
                        "[SEC-02] Too many redirects (max {MAX_REDIRECT_HOPS})."
                    ));
                }
                let Ok(next_url) = current_validated.url.join(location_str.trim()) else {
                    return Err(format!(
                        "[SEC-02] Invalid redirect Location: {}",
                        location_str.chars().take(120).collect::<String>()
                    ));
                };
                let mut next_validated = validate_redirect_hop(&current_validated, &next_url)?;
                let cross_origin = is_cross_origin(&current_validated.url, &next_validated.url);
                if cross_origin {
                    strip_credential_query_params_on_cross_origin_redirect(
                        &mut next_validated.url,
                        &injected_url_secrets,
                        &injected_query_param_names,
                    );
                }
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

        let safe_final_url = redact_query_secrets_from_url_with_params(
            current_validated.url.as_str(),
            &injected_url_secrets,
            &injected_query_param_names,
        );
        return stream_http_response(response, safe_final_url, emit).await;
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
            let mut dns = |domain: String, port: u16| -> BoxedDnsFuture {
                Box::pin(system_dns_lookup(domain, port))
            };
            let mut emit = |evt| channel.send(evt).ctx("IPC channel closed");
            let result = execute_safe_http_request_dyn(req, &mut dns, &mut emit).await;
            if let Err(ref msg) = result {
                let _ = channel.send(SafeHttpStreamEvent::Error {
                    message: msg.clone(),
                });
            }
            result
        });
        let seq = state.insert(request_id.clone(), join.abort_handle());
        let outcome = join.await;
        state.remove(&request_id, seq);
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

fn stop_active_cloud_transports_for_air_gap<R: tauri::Runtime>(app: &AppHandle<R>) {
    if let Some(safe_http) = app.try_state::<SafeHttpState>() {
        safe_http.stop_sync();
    }
    if let Some(acp) = app.try_state::<crate::commands::antigravity_acp::AntigravityAcpState>() {
        acp.stop_sync();
    }
    if let Some(subagent) =
        app.try_state::<crate::commands::antigravity_subagent::AntigravitySubagentState>()
    {
        subagent.stop_sync();
    }
    if let Some(claude) = app.try_state::<crate::commands::claude_cli::ClaudeCliState>() {
        claude.stop_sync();
    }
    if let Some(codex) = app.try_state::<crate::commands::codex_cli::CodexCliState>() {
        codex.stop_sync();
    }
    if let Some(cursor) = app.try_state::<crate::commands::cursor_cli::CursorProxyState>() {
        cursor.stop_sync();
    }
}

pub(crate) async fn set_air_gap_mode_with_handle<R: tauri::Runtime>(
    app: Option<&AppHandle<R>>,
    enabled: bool,
) -> Result<bool, String> {
    let status = crate::air_gap::apply_air_gap_mode_ipc(enabled).await?;
    #[cfg(test)]
    TEST_THREAD_AIR_GAP_OVERRIDE.with(|cell| {
        if cell.get().is_some() {
            cell.set(Some(status.enabled));
        }
    });
    if status.enabled {
        if let Some(app_handle) = app {
            stop_active_cloud_transports_for_air_gap(app_handle);
        }
    }
    Ok(status.enabled)
}

/// Updates the Rust transport-layer physical Air-Gap gate.
#[tauri::command]
pub async fn set_air_gap_mode<R: tauri::Runtime>(
    app: AppHandle<R>,
    enabled: bool,
) -> Result<bool, String> {
    crate::panic_guard::run_guarded_async("set_air_gap_mode", async move {
        set_air_gap_mode_with_handle(Some(&app), enabled).await
    })
    .await
}

/// Returns whether the Rust transport-layer physical Air-Gap gate is currently active.
#[tauri::command]
pub async fn get_air_gap_mode() -> Result<bool, String> {
    crate::panic_guard::run_guarded_async("get_air_gap_mode", async move {
        Ok(is_air_gap_mode_enabled())
    })
    .await
}

#[cfg(test)]
static SHARED_AIR_GAP_TEST_LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

#[cfg(test)]
pub(crate) struct AirGapTestGuard {
    _lock: tokio::sync::MutexGuard<'static, ()>,
    _scoped: crate::air_gap::ScopedAirGapGuard,
}

#[cfg(test)]
impl AirGapTestGuard {
    pub(crate) async fn enabled_async() -> Self {
        let lock = SHARED_AIR_GAP_TEST_LOCK.lock().await;
        let scoped = crate::air_gap::ScopedAirGapGuard::enter(true);
        TEST_THREAD_AIR_GAP_OVERRIDE.with(|cell| cell.set(Some(true)));
        Self {
            _lock: lock,
            _scoped: scoped,
        }
    }

    pub(crate) fn enabled_sync() -> Self {
        let lock = SHARED_AIR_GAP_TEST_LOCK.blocking_lock();
        let scoped = crate::air_gap::ScopedAirGapGuard::enter(true);
        TEST_THREAD_AIR_GAP_OVERRIDE.with(|cell| cell.set(Some(true)));
        Self {
            _lock: lock,
            _scoped: scoped,
        }
    }

    pub(crate) async fn lock_async() -> Self {
        let lock = SHARED_AIR_GAP_TEST_LOCK.lock().await;
        let scoped = crate::air_gap::ScopedAirGapGuard::enter(false);
        TEST_THREAD_AIR_GAP_OVERRIDE.with(|cell| cell.set(Some(false)));
        Self {
            _lock: lock,
            _scoped: scoped,
        }
    }
}

#[cfg(test)]
impl Drop for AirGapTestGuard {
    fn drop(&mut self) {
        crate::air_gap::reset_config_path_for_test();
        *lock_recover(&ACTIVE_SAFE_HTTP_REGISTRY) = None;
        TEST_THREAD_AIR_GAP_OVERRIDE.with(|cell| cell.set(None));
    }
}

#[cfg(test)]
#[path = "safe_http_tests.rs"]
mod tests;

#[cfg(test)]
mod legacy_test_compat {
    use super::*;

    pub(super) struct SafeHttpRequest {
        pub request_id: String,
        pub url: String,
        pub method: Option<String>,
        pub headers: Option<Vec<(String, String)>>,
        pub body_base64: Option<String>,
        pub timeout_ms: Option<u64>,
        pub vault_auth: Option<SafeHttpVaultAuth>,
    }

    impl From<SafeHttpRequest> for super::SafeHttpRequest {
        fn from(r: SafeHttpRequest) -> Self {
            Self {
                request_id: r.request_id,
                url: r.url,
                method: r.method,
                headers: r.headers,
                body_base64: r.body_base64,
                timeout_ms: r.timeout_ms,
                connect_timeout_ms: None,
                vault_auth: r.vault_auth,
                redirect: None,
            }
        }
    }

    pub(super) async fn execute_safe_http_request<F, Fut>(
        req: SafeHttpRequest,
        resolver: F,
        emit: impl FnMut(SafeHttpStreamEvent) -> Result<(), String> + Send,
    ) -> Result<(), String>
    where
        F: FnMut(String, u16) -> Fut + Send,
        Fut: Future<Output = Result<Vec<SocketAddr>, String>> + Send + 'static,
    {
        super::execute_safe_http_request(req.into(), resolver, emit).await
    }

    pub(super) async fn safe_http_fetch(
        state: State<'_, SafeHttpState>,
        req: SafeHttpRequest,
        on_event: tauri::ipc::Channel<SafeHttpStreamEvent>,
    ) -> Result<(), String> {
        super::safe_http_fetch(state, req.into(), on_event).await
    }

    #[path = "../../safe_http_w3c2_tests.rs"]
    mod w3c2_tests;

    #[path = "../../safe_http_w3c3_tests.rs"]
    mod w3c3_tests;
}
