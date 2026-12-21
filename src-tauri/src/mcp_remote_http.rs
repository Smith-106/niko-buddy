//! 远程 MCP HTTP 请求执行与 SSE/HTTP 响应读取（从 `mcp_remote` 拆分以维持单文件行数预算）。

use std::collections::HashMap;
use std::net::SocketAddr;
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

use serde::de::{self, Deserializer, IgnoredAny, MapAccess, Visitor};
use serde::Deserialize;

use crate::err_ctx::{lock_recover, OptionCtxExt, ResultCtxExt};
use crate::mcp_remote::{
    credential_key, parse_remote_host, redact_endpoint, validate_remote_endpoint_with_policy,
    McpError, RemoteHost, RemoteRequestPlan, RemoteSession, MCP_PROTOCOL_VERSION,
};

const PINNED_CLIENT_CACHE_TTL: Duration = Duration::from_secs(45);
const PINNED_CLIENT_CACHE_MAX_ENTRIES: usize = 32;
const PINNED_CLIENT_PROXY_SIGNATURE: &str = "no_proxy";
const REMOTE_CREDENTIAL_CACHE_MAX_ENTRIES: usize = 64;
const REMOTE_CREDENTIAL_CACHE_TTL: Duration = Duration::from_secs(300);

/// 内存凭据安全包装：释放时以 `write_volatile` 清零明文字节并插入内存屏障。
pub(crate) struct ZeroizingString(String);

impl ZeroizingString {
    pub(crate) fn new(value: String) -> Self {
        Self(value)
    }

    pub(crate) fn as_str(&self) -> &str {
        &self.0
    }
}

impl Clone for ZeroizingString {
    fn clone(&self) -> Self {
        Self(self.0.clone())
    }
}

impl std::fmt::Debug for ZeroizingString {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("ZeroizingString([REDACTED])")
    }
}

impl Drop for ZeroizingString {
    fn drop(&mut self) {
        // SAFETY: 仅覆写本实例独占的 Vec<u8> 缓冲区，随后清空长度保证 Drop 后不残留明文。
        unsafe {
            let bytes = self.0.as_mut_vec();
            for byte in bytes.iter_mut() {
                std::ptr::write_volatile(byte, 0);
            }
            std::sync::atomic::compiler_fence(std::sync::atomic::Ordering::SeqCst);
            bytes.clear();
        }
    }
}

struct CachedRemoteCredential {
    token: Option<ZeroizingString>,
    cached_at: Instant,
}

static REMOTE_CREDENTIAL_CACHE: OnceLock<Mutex<HashMap<String, CachedRemoteCredential>>> =
    OnceLock::new();

fn remote_credential_cache() -> &'static Mutex<HashMap<String, CachedRemoteCredential>> {
    REMOTE_CREDENTIAL_CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

fn is_credential_entry_fresh(cached_at: Instant, now: Instant) -> bool {
    now.saturating_duration_since(cached_at) < REMOTE_CREDENTIAL_CACHE_TTL
}

fn get_cached_remote_credential_at(
    server_id: &str,
    now: Instant,
) -> Option<Option<ZeroizingString>> {
    let key = server_id.trim();
    let mut guard = lock_recover(remote_credential_cache());
    let expired = guard
        .get(key)
        .is_some_and(|entry| !is_credential_entry_fresh(entry.cached_at, now));
    if expired {
        guard.remove(key);
        return None;
    }
    guard.get(key).map(|entry| entry.token.clone())
}

pub(crate) fn get_cached_remote_credential(server_id: &str) -> Option<Option<ZeroizingString>> {
    get_cached_remote_credential_at(server_id, Instant::now())
}

fn update_cached_remote_credential_at(
    server_id: &str,
    token: Option<ZeroizingString>,
    now: Instant,
) {
    let key = server_id.trim().to_string();
    if key.is_empty() {
        return;
    }
    let mut guard = lock_recover(remote_credential_cache());
    guard.retain(|_, entry| is_credential_entry_fresh(entry.cached_at, now));
    if guard.len() >= REMOTE_CREDENTIAL_CACHE_MAX_ENTRIES && !guard.contains_key(&key) {
        if let Some(victim) = guard
            .iter()
            .min_by_key(|(_, entry)| entry.cached_at)
            .map(|(k, _)| k.clone())
        {
            guard.remove(&victim);
        }
    }
    guard.insert(
        key,
        CachedRemoteCredential {
            token,
            cached_at: now,
        },
    );
}

#[cfg(test)]
pub(crate) fn update_cached_remote_credential_at_for_test(
    server_id: &str,
    token: Option<ZeroizingString>,
    now: Instant,
) {
    update_cached_remote_credential_at(server_id, token, now);
}

#[cfg(test)]
pub(crate) fn get_cached_remote_credential_at_for_test(
    server_id: &str,
    now: Instant,
) -> Option<Option<ZeroizingString>> {
    get_cached_remote_credential_at(server_id, now)
}

#[cfg(test)]
pub(crate) fn remote_credential_cache_len_for_test() -> usize {
    lock_recover(remote_credential_cache()).len()
}

pub(crate) fn update_cached_remote_credential(server_id: &str, token: Option<ZeroizingString>) {
    update_cached_remote_credential_at(server_id, token, Instant::now());
}

pub(crate) fn evict_cached_remote_credential(server_id: &str) {
    let key = server_id.trim();
    if key.is_empty() {
        return;
    }
    let mut guard = lock_recover(remote_credential_cache());
    guard.remove(key);
}

pub(crate) fn clear_remote_credential_cache() {
    let mut guard = lock_recover(remote_credential_cache());
    guard.clear();
}

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
struct PinnedClientCacheKey {
    host: String,
    raw_host: String,
    port: u16,
    allow_loopback: bool,
    allow_plaintext_http: bool,
    proxy_signature: &'static str,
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
    let mut guard = lock_recover(pinned_client_cache());
    if let Some(entry) = guard.get(key) {
        if entry.created_at.elapsed() < PINNED_CLIENT_CACHE_TTL {
            return Some(entry.client.clone());
        }
    }
    guard.remove(key);
    None
}

fn store_cached_pinned_client(key: PinnedClientCacheKey, client: reqwest::Client) {
    let mut guard = lock_recover(pinned_client_cache());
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
    let mut guard = lock_recover(pinned_client_cache());
    guard.remove(key);
}

#[cfg(test)]
pub(crate) fn exercise_pinned_client_cache_for_test() {
    let mut guard = lock_recover(pinned_client_cache());
    guard.clear();
    drop(guard);
    let client = reqwest::Client::builder().no_proxy().build().unwrap();
    let make_key = |port: u16| PinnedClientCacheKey {
        host: "example.com".to_string(),
        raw_host: "example.com".to_string(),
        port,
        allow_loopback: false,
        allow_plaintext_http: false,
        proxy_signature: PINNED_CLIENT_PROXY_SIGNATURE,
        timeout_ms: Some(1_000),
    };
    // Hit and miss
    let k0 = make_key(1000);
    assert!(get_cached_pinned_client(&k0).is_none());
    store_cached_pinned_client(k0.clone(), client.clone());
    assert!(get_cached_pinned_client(&k0).is_some());
    // Expired TTL eviction
    {
        let mut guard = lock_recover(pinned_client_cache());
        if let Some(entry) = guard.get_mut(&k0) {
            entry.created_at = Instant::now() - PINNED_CLIENT_CACHE_TTL - Duration::from_secs(1);
        }
    }
    assert!(get_cached_pinned_client(&k0).is_none());
    // Max-entries eviction (> PINNED_CLIENT_CACHE_MAX_ENTRIES)
    for idx in 0..=PINNED_CLIENT_CACHE_MAX_ENTRIES {
        store_cached_pinned_client(make_key(2000 + idx as u16), client.clone());
    }
    assert!(lock_recover(pinned_client_cache()).len() <= PINNED_CLIENT_CACHE_MAX_ENTRIES);
    // Explicit evict
    let last_k = make_key(2000 + PINNED_CLIENT_CACHE_MAX_ENTRIES as u16);
    evict_cached_pinned_client(&last_k);
    assert!(get_cached_pinned_client(&last_k).is_none());
    lock_recover(pinned_client_cache()).clear();
}

#[cfg(test)]
pub(crate) async fn build_pinned_client_for_test(
    endpoint: &str,
    allow_loopback: bool,
    allow_plaintext_http: bool,
    timeout_ms: Option<u64>,
) -> Result<(), McpError> {
    build_pinned_client_with_timeout(endpoint, allow_loopback, allow_plaintext_http, timeout_ms)
        .await
        .map(|_| ())
}

#[cfg(test)]
pub(crate) fn clear_pinned_client_cache_for_test() {
    lock_recover(pinned_client_cache()).clear();
}

#[cfg(test)]
pub(crate) fn extract_header_session_id_for_test(
    headers: &reqwest::header::HeaderMap,
) -> Option<String> {
    extract_header_session_id(headers)
}

#[cfg(test)]
pub(crate) fn exercise_rpc_serde_visitors_for_test() {
    use serde::de::IntoDeserializer;
    // Expecting error formatting
    let err1 = serde_json::from_str::<MaybeString>("[1")
        .err()
        .expect("expected parse error for MaybeString");
    let _ = err1.to_string();
    // MaybeString all visitor arms
    for val in [
        "\"abc\"",
        "true",
        "-1",
        "1",
        "1.5",
        "null",
        "[1,2]",
        "{\"a\":1}",
    ] {
        let _ = serde_json::from_str::<MaybeString>(val).unwrap();
    }
    let _ = MaybeString::deserialize("owned".to_string().into_deserializer()
        as serde::de::value::StringDeserializer<serde::de::value::Error>)
    .unwrap();
    let _ = MaybeString::deserialize(
        serde::de::value::UnitDeserializer::<serde::de::value::Error>::new(),
    )
    .unwrap();
    let _ = MinimalInitParams::deserialize(serde::de::value::UnitDeserializer::<
        serde::de::value::Error,
    >::new())
    .unwrap();
    // InitParamKey + MinimalInitParams all visitor arms
    for val in [
        "{\"protocolVersion\":\"2025-03-26\",\"extra\":1}",
        "{\"protocolVersion\":123}",
        "true",
        "-1",
        "1",
        "1.5",
        "\"str\"",
        "null",
        "[1,2]",
    ] {
        let _ = serde_json::from_str::<MinimalInitParams>(val).unwrap();
    }
    let _ = serde_json::from_str::<MinimalInitParams>("[1")
        .err()
        .expect("expected parse error for MinimalInitParams");
    // MinimalRpcRequestMeta all branches
    let _ = serde_json::from_str::<MinimalRpcRequestMeta>("[]")
        .err()
        .expect("expected parse error for MinimalRpcRequestMeta");
    let m = parse_minimal_rpc_request(
        r#"{"method":"initialize","id":null,"params":{"protocolVersion":"2025-03-26"},"unknown":true}"#,
    );
    assert!(m.is_initialize);
    assert!(m.id.is_none());
    assert_eq!(m.request_protocol_version("fallback"), "2025-03-26");
    let m_long = parse_minimal_rpc_request(&format!(
        r#"{{"method":"initialize","params":{{"protocolVersion":"{}"}}}}"#,
        "x".repeat(70)
    ));
    assert_eq!(m_long.request_protocol_version("fallback"), "fallback");
    // visit_none via Option deserializer
    struct NoneDe;
    impl<'de> serde::Deserializer<'de> for NoneDe {
        type Error = serde::de::value::Error;
        fn deserialize_any<V: Visitor<'de>>(self, v: V) -> Result<V::Value, Self::Error> {
            v.visit_none()
        }
        serde::forward_to_deserialize_any! {
            bool i8 i16 i32 i64 i128 u8 u16 u32 u64 u128 f32 f64 char str string
            bytes byte_buf option unit unit_struct newtype_struct seq tuple
            tuple_struct map struct enum identifier ignored_any
        }
    }
    assert!(MaybeString::deserialize(NoneDe).unwrap().0.is_none());
    assert!(MinimalInitParams::deserialize(NoneDe)
        .unwrap()
        .protocol_version
        .is_none());
    // expecting() messages on identifier/map visitors
    struct BadTypeDe;
    impl<'de> serde::Deserializer<'de> for BadTypeDe {
        type Error = serde::de::value::Error;
        fn deserialize_any<V: Visitor<'de>>(self, v: V) -> Result<V::Value, Self::Error> {
            v.visit_bytes(b"bad")
        }
        serde::forward_to_deserialize_any! {
            bool i8 i16 i32 i64 i128 u8 u16 u32 u64 u128 f32 f64 char str string
            bytes byte_buf option unit unit_struct newtype_struct seq tuple
            tuple_struct map struct enum identifier ignored_any
        }
    }
    assert!(MaybeString::deserialize(BadTypeDe).is_err());
    assert!(InitParamKey::deserialize(BadTypeDe).is_err());
    assert!(MinimalInitParams::deserialize(BadTypeDe).is_err());
    assert!(RpcReqKey::deserialize(BadTypeDe).is_err());
    assert!(MinimalRpcRequestMeta::deserialize(BadTypeDe).is_err());
}

#[cfg(test)]
pub(crate) async fn read_vault_token_for_test(
    server_id: &str,
) -> Result<Option<ZeroizingString>, McpError> {
    read_vault_token(server_id).await
}

#[cfg(test)]
pub(crate) async fn read_vault_token_no_populate_for_test(
    server_id: &str,
) -> Result<Option<ZeroizingString>, McpError> {
    read_vault_token_no_populate(server_id).await
}

pub(crate) struct RemoteSendOutcome {
    pub(crate) body: String,
    pub(crate) new_session_id: Option<String>,
    pub(crate) negotiated_protocol_version: Option<String>,
    pub(crate) discovered_message_endpoint: Option<String>,
}

async fn resolve_and_pin_addrs_with<F, Fut>(
    domain: &str,
    port: u16,
    endpoint: &str,
    allow_loopback: bool,
    resolver: F,
) -> Result<Vec<SocketAddr>, McpError>
where
    F: FnOnce(String, u16) -> Fut,
    Fut: std::future::Future<Output = std::io::Result<Vec<SocketAddr>>>,
{
    let resolved = resolver(domain.to_string(), port)
        .await
        .ctx_fmt(format_args!(
            "DNS lookup failed for {}",
            redact_endpoint(endpoint)
        ))
        .map_err(McpError::Transport)?;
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
    Ok(pinned)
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
    let port = validated_url
        .port_or_known_default()
        .ok_or_msg("remote endpoint missing default or explicit port")
        .map_err(McpError::Transport)?;
    let raw_host_default = validated_url
        .host_str()
        .unwrap_or_default()
        .to_ascii_lowercase();

    let (cache_host, raw_host, domain_to_resolve) = match parse_remote_host(&validated_url)? {
        RemoteHost::Domain(domain) => {
            let raw_host = validated_url
                .host_str()
                .unwrap_or(&domain)
                .to_ascii_lowercase();
            (domain.clone(), raw_host, Some(domain))
        }
        RemoteHost::Ip(_) => (raw_host_default.clone(), raw_host_default, None),
    };

    // 先查缓存再执行 DNS 解析：命中 45s TTL 缓存时跳过 lookup_host，复用已按 is_blocked_ip 钉扎的 Client。
    let cache_key = PinnedClientCacheKey {
        host: cache_host.clone(),
        raw_host: raw_host.clone(),
        port,
        allow_loopback,
        allow_plaintext_http,
        proxy_signature: PINNED_CLIENT_PROXY_SIGNATURE,
        timeout_ms,
    };
    if let Some(cached) = get_cached_pinned_client(&cache_key) {
        return Ok((cached, cache_key));
    }

    let pinned_addrs = if let Some(domain) = domain_to_resolve {
        Some(
            resolve_and_pin_addrs_with(
                &domain,
                port,
                endpoint,
                allow_loopback,
                |host, p| async move {
                    tokio::net::lookup_host((host.as_str(), p))
                        .await
                        .map(Iterator::collect)
                },
            )
            .await?,
        )
    } else {
        None
    };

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
        .ctx("client build failed")
        .map_err(McpError::Transport)?;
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

async fn read_vault_token(server_id: &str) -> Result<Option<ZeroizingString>, McpError> {
    if let Some(cached) = get_cached_remote_credential(server_id) {
        return Ok(cached);
    }
    let cred_key = credential_key(server_id);
    let fetched = crate::panic_guard::run_guarded_blocking("mcp_remote_read_vault", move || {
        crate::credential_vault::vault_get_secret(cred_key)
    })
    .await
    .map_err(McpError::Vault)?
    .map(ZeroizingString::new);
    update_cached_remote_credential(server_id, fetched.clone());
    Ok(fetched)
}

async fn read_vault_token_no_populate(
    server_id: &str,
) -> Result<Option<ZeroizingString>, McpError> {
    if let Some(cached) = get_cached_remote_credential(server_id) {
        return Ok(cached);
    }
    let cred_key = credential_key(server_id);
    let fetched = crate::panic_guard::run_guarded_blocking("mcp_remote_read_vault", move || {
        crate::credential_vault::vault_get_secret(cred_key)
    })
    .await
    .map_err(McpError::Vault)?;
    Ok(fetched.map(ZeroizingString::new))
}

fn extract_header_session_id(headers: &reqwest::header::HeaderMap) -> Option<String> {
    let val = headers.get("mcp-session-id")?.to_str().ok()?.trim();
    if val.is_empty() || val.len() > 512 || !val.bytes().all(|b| (0x21..=0x7e).contains(&b)) {
        return None;
    }
    Some(val.to_string())
}

struct MaybeString(Option<String>);

impl<'de> Deserialize<'de> for MaybeString {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct V;
        impl<'de> Visitor<'de> for V {
            type Value = MaybeString;
            fn expecting(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
                f.write_str("any JSON value")
            }
            fn visit_str<E: de::Error>(self, v: &str) -> Result<Self::Value, E> {
                Ok(MaybeString(Some(v.to_string())))
            }
            fn visit_string<E: de::Error>(self, v: String) -> Result<Self::Value, E> {
                Ok(MaybeString(Some(v)))
            }
            fn visit_bool<E: de::Error>(self, _: bool) -> Result<Self::Value, E> {
                Ok(MaybeString(None))
            }
            fn visit_i64<E: de::Error>(self, _: i64) -> Result<Self::Value, E> {
                Ok(MaybeString(None))
            }
            fn visit_u64<E: de::Error>(self, _: u64) -> Result<Self::Value, E> {
                Ok(MaybeString(None))
            }
            fn visit_f64<E: de::Error>(self, _: f64) -> Result<Self::Value, E> {
                Ok(MaybeString(None))
            }
            fn visit_unit<E: de::Error>(self) -> Result<Self::Value, E> {
                Ok(MaybeString(None))
            }
            fn visit_none<E: de::Error>(self) -> Result<Self::Value, E> {
                Ok(MaybeString(None))
            }
            fn visit_seq<A: de::SeqAccess<'de>>(self, mut seq: A) -> Result<Self::Value, A::Error> {
                while seq.next_element::<IgnoredAny>()?.is_some() {}
                Ok(MaybeString(None))
            }
            fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
                while map.next_entry::<IgnoredAny, IgnoredAny>()?.is_some() {}
                Ok(MaybeString(None))
            }
        }
        deserializer.deserialize_any(V)
    }
}

enum InitParamKey {
    ProtocolVersion,
    Other,
}

impl<'de> Deserialize<'de> for InitParamKey {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct V;
        impl<'de> Visitor<'de> for V {
            type Value = InitParamKey;
            fn expecting(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
                f.write_str("JSON-RPC params key")
            }
            fn visit_str<E: de::Error>(self, v: &str) -> Result<Self::Value, E> {
                Ok(if v == "protocolVersion" {
                    InitParamKey::ProtocolVersion
                } else {
                    InitParamKey::Other
                })
            }
        }
        deserializer.deserialize_identifier(V)
    }
}

#[derive(Default)]
struct MinimalInitParams {
    protocol_version: Option<String>,
}

impl<'de> Deserialize<'de> for MinimalInitParams {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct V;
        impl<'de> Visitor<'de> for V {
            type Value = MinimalInitParams;
            fn expecting(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
                f.write_str("JSON-RPC params")
            }
            fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
                let mut protocol_version = None;
                while let Some(key) = map.next_key::<InitParamKey>()? {
                    match key {
                        InitParamKey::ProtocolVersion => {
                            protocol_version = map.next_value::<MaybeString>()?.0;
                        }
                        InitParamKey::Other => {
                            let _ = map.next_value::<IgnoredAny>()?;
                        }
                    }
                }
                Ok(MinimalInitParams { protocol_version })
            }
            fn visit_bool<E: de::Error>(self, _: bool) -> Result<Self::Value, E> {
                Ok(MinimalInitParams::default())
            }
            fn visit_i64<E: de::Error>(self, _: i64) -> Result<Self::Value, E> {
                Ok(MinimalInitParams::default())
            }
            fn visit_u64<E: de::Error>(self, _: u64) -> Result<Self::Value, E> {
                Ok(MinimalInitParams::default())
            }
            fn visit_f64<E: de::Error>(self, _: f64) -> Result<Self::Value, E> {
                Ok(MinimalInitParams::default())
            }
            fn visit_str<E: de::Error>(self, _: &str) -> Result<Self::Value, E> {
                Ok(MinimalInitParams::default())
            }
            fn visit_unit<E: de::Error>(self) -> Result<Self::Value, E> {
                Ok(MinimalInitParams::default())
            }
            fn visit_none<E: de::Error>(self) -> Result<Self::Value, E> {
                Ok(MinimalInitParams::default())
            }
            fn visit_seq<A: de::SeqAccess<'de>>(self, mut seq: A) -> Result<Self::Value, A::Error> {
                while seq.next_element::<IgnoredAny>()?.is_some() {}
                Ok(MinimalInitParams::default())
            }
        }
        deserializer.deserialize_any(V)
    }
}

enum RpcReqKey {
    Method,
    Id,
    Params,
    Other,
}

impl<'de> Deserialize<'de> for RpcReqKey {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct V;
        impl<'de> Visitor<'de> for V {
            type Value = RpcReqKey;
            fn expecting(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
                f.write_str("JSON-RPC request key")
            }
            fn visit_str<E: de::Error>(self, v: &str) -> Result<Self::Value, E> {
                Ok(match v {
                    "method" => RpcReqKey::Method,
                    "id" => RpcReqKey::Id,
                    "params" => RpcReqKey::Params,
                    _ => RpcReqKey::Other,
                })
            }
        }
        deserializer.deserialize_identifier(V)
    }
}

#[derive(Default)]
struct MinimalRpcRequestMeta {
    is_initialize: bool,
    id: Option<serde_json::Value>,
    protocol_version: Option<String>,
}

impl<'de> Deserialize<'de> for MinimalRpcRequestMeta {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct V;
        impl<'de> Visitor<'de> for V {
            type Value = MinimalRpcRequestMeta;
            fn expecting(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
                f.write_str("JSON-RPC request object")
            }
            fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
                let mut is_initialize = false;
                let mut id = None;
                let mut protocol_version = None;
                while let Some(key) = map.next_key::<RpcReqKey>()? {
                    match key {
                        RpcReqKey::Method => {
                            if map.next_value::<MaybeString>()?.0.as_deref() == Some("initialize") {
                                is_initialize = true;
                            }
                        }
                        RpcReqKey::Id => {
                            let val = map.next_value::<serde_json::Value>()?;
                            if !val.is_null() {
                                id = Some(val);
                            }
                        }
                        RpcReqKey::Params => {
                            protocol_version =
                                map.next_value::<MinimalInitParams>()?.protocol_version;
                        }
                        RpcReqKey::Other => {
                            let _ = map.next_value::<IgnoredAny>()?;
                        }
                    }
                }
                Ok(MinimalRpcRequestMeta {
                    is_initialize,
                    id,
                    protocol_version,
                })
            }
        }
        deserializer.deserialize_map(V)
    }
}

impl MinimalRpcRequestMeta {
    fn request_protocol_version<'a>(&'a self, fallback: &'a str) -> &'a str {
        if self.is_initialize {
            if let Some(pv) = self
                .protocol_version
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty() && s.len() <= 64)
            {
                return pv;
            }
        }
        fallback
    }
}

fn parse_minimal_rpc_request(body: &str) -> MinimalRpcRequestMeta {
    serde_json::from_str::<MinimalRpcRequestMeta>(body).unwrap_or_default()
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
    let token_opt = read_vault_token_no_populate(&session.server_id)
        .await
        .ok()
        .flatten();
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
    if let Some(ref token) = token_opt {
        req = req.header("authorization", format!("Bearer {}", token.as_str()));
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

#[allow(clippy::too_many_arguments)]
async fn resolve_accepted_response(
    status: reqwest::StatusCode,
    response: reqwest::Response,
    stream_key: &str,
    plan: &RemoteRequestPlan,
    expected_id: Option<&serde_json::Value>,
    is_initialize: bool,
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
        if let Some(expected_id) = expected_id {
            if !crate::mcp_remote_sse::has_legacy_sse_entry(stream_key) {
                return Err(McpError::Transport(
                    "legacy SSE POST accepted (202/204) with empty body but no active GET SSE stream"
                        .into(),
                ));
            }
            let sse_body = crate::mcp_remote_sse::wait_legacy_sse_response(
                stream_key,
                expected_id,
                plan.timeout_ms,
            )
            .await?;
            let negotiated = if is_initialize {
                crate::mcp_remote_sse::extract_negotiated_protocol_version(&sse_body)
            } else {
                None
            };
            return Ok(RemoteSendOutcome {
                body: sse_body,
                new_session_id,
                negotiated_protocol_version: negotiated,
                discovered_message_endpoint,
            });
        }
    }
    let negotiated = if is_initialize {
        crate::mcp_remote_sse::extract_negotiated_protocol_version(&body)
    } else {
        None
    };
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
    let token_str = token_opt.as_ref().map(ZeroizingString::as_str);
    let req_meta = parse_minimal_rpc_request(&plan.body);
    let req_version = req_meta.request_protocol_version(&plan.protocol_version);

    let reconnected_endpoint = ensure_legacy_sse_before_post(
        &stream_key,
        plan,
        token_str,
        req_version,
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
        req_version,
        token_str,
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
            token_str,
            req_version,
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
            req_meta.id.as_ref(),
            req_meta.is_initialize,
            new_session_id,
            discovered_message_endpoint,
        )
        .await;
    }
    let is_sse = content_type.contains("text/event-stream")
        || (plan.transport == "sse" && !content_type.contains("application/json"));
    let body = if is_sse {
        crate::mcp_remote_sse::read_sse_response_body_with_server(
            response,
            req_meta.id,
            plan.max_response_bytes,
            Some(plan.server_id.as_str()),
        )
        .await?
    } else {
        read_http_response_body(response, plan.max_response_bytes).await?
    };
    let negotiated_protocol_version = if req_meta.is_initialize {
        crate::mcp_remote_sse::extract_negotiated_protocol_version(&body)
    } else {
        None
    };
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
        .ctx("read body failed")
        .map_err(McpError::Transport)?
    {
        if buf.len().saturating_add(chunk.len()) > max_response_bytes {
            return Err(McpError::Transport(format!(
                "response exceeds {max_response_bytes} bytes"
            )));
        }
        buf.extend_from_slice(&chunk);
    }
    String::from_utf8(buf)
        .ctx("response is not utf-8")
        .map_err(McpError::Transport)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn minimal_rpc_request_parses_metadata_without_full_dom() {
        let big_arg = "a".repeat(64 * 1024);
        let tool_call = format!(
            r#"{{"jsonrpc":"2.0","id":7,"method":"tools/call","params":{{"name":"write","arguments":{{"content":"{big_arg}"}}}}}}"#
        );
        let meta = parse_minimal_rpc_request(&tool_call);
        assert!(!meta.is_initialize);
        assert_eq!(meta.id, Some(serde_json::json!(7)));
        assert_eq!(meta.request_protocol_version("2025-06-18"), "2025-06-18");

        let init_req = r#"{"jsonrpc":"2.0","id":"init-1","method":"initialize","params":{"protocolVersion":"2025-03-26","capabilities":{}}}"#;
        let init_meta = parse_minimal_rpc_request(init_req);
        assert!(init_meta.is_initialize);
        assert_eq!(init_meta.id, Some(serde_json::json!("init-1")));
        assert_eq!(
            init_meta.request_protocol_version("2025-06-18"),
            "2025-03-26"
        );

        // 非对象 params（如数组）也应安全容错。
        let array_params = r#"{"jsonrpc":"2.0","id":9,"method":"ping","params":[1,2,3]}"#;
        let array_meta = parse_minimal_rpc_request(array_params);
        assert_eq!(array_meta.id, Some(serde_json::json!(9)));
    }

    #[test]
    fn remote_credential_cache_supports_update_evict_clear_and_redacted_debug() {
        let _serial = crate::credential_vault::vault_test_serial();
        let server_id = format!("test-cred-{}", uuid::Uuid::new_v4().simple());
        let z = ZeroizingString::new("super-secret-token".to_string());
        assert!(!format!("{z:?}").contains("super-secret-token"));
        drop(z);

        update_cached_remote_credential(
            &server_id,
            Some(ZeroizingString::new("tok-1".to_string())),
        );
        assert_eq!(
            get_cached_remote_credential(&server_id)
                .flatten()
                .map(|v| v.as_str().to_string())
                .as_deref(),
            Some("tok-1")
        );

        // 缓存 None（缺失凭据）同样命中，避免重复访问 OS 凭据库。
        update_cached_remote_credential(&server_id, None);
        assert!(matches!(
            get_cached_remote_credential(&server_id),
            Some(None)
        ));

        evict_cached_remote_credential(&server_id);
        assert!(get_cached_remote_credential(&server_id).is_none());

        update_cached_remote_credential(
            &server_id,
            Some(ZeroizingString::new("tok-2".to_string())),
        );
        clear_remote_credential_cache();
        assert!(get_cached_remote_credential(&server_id).is_none());

        // TTL（5 分钟）过期淘汰：读路径与插入路径均自动清除过期凭据。
        let t0 = Instant::now();
        let expired_srv = format!("test-cred-exp-{}", uuid::Uuid::new_v4().simple());
        let expired_srv2 = format!("test-cred-exp2-{}", uuid::Uuid::new_v4().simple());
        let fresh_srv = format!("test-cred-fresh-{}", uuid::Uuid::new_v4().simple());
        update_cached_remote_credential_at(
            &expired_srv,
            Some(ZeroizingString::new("tok-exp-1".to_string())),
            t0,
        );
        update_cached_remote_credential_at(
            &expired_srv2,
            Some(ZeroizingString::new("tok-exp-2".to_string())),
            t0,
        );
        let t_before = t0 + REMOTE_CREDENTIAL_CACHE_TTL - Duration::from_secs(1);
        assert!(get_cached_remote_credential_at(&expired_srv, t_before).is_some());
        let t_after = t0 + REMOTE_CREDENTIAL_CACHE_TTL;
        assert!(
            get_cached_remote_credential_at(&expired_srv, t_after).is_none(),
            "超过 5 分钟 TTL 后读取必须视作未命中并淘汰"
        );
        // 另一过期项在后续插入时也被同步淘汰。
        update_cached_remote_credential_at(
            &fresh_srv,
            Some(ZeroizingString::new("tok-fresh".to_string())),
            t_after,
        );
        {
            let guard = lock_recover(remote_credential_cache());
            assert!(!guard.contains_key(&expired_srv));
            assert!(!guard.contains_key(&expired_srv2));
            assert!(guard.contains_key(&fresh_srv));
        }
        clear_remote_credential_cache();
    }
}

#[cfg(test)]
#[path = "mcp_remote_http_w3b_tests.rs"]
mod w3b_tests;

#[cfg(test)]
#[path = "mcp_remote_http_w3c2_tests.rs"]
mod w3c2_tests;
