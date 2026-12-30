// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Niko Buddy Contributors
//! Global outbound HTTP proxy plumbing.
//!
//! Reads user-configured proxy settings from the on-disk `app-state.json`
//! (`proxyConfig`) and stores them in the process-internal `RwLock<RuntimeProxyState>`
//! consulted by outbound HTTP client builders (without mutating OS environment variables).

use std::path::Path;
use std::sync::{OnceLock, RwLock};

use serde::{Deserialize, Serialize};

/// Mandatory loopback addresses ALWAYS excluded from proxying so local
/// MCP server and IPC traffic is never routed through an external proxy.
const MANDATORY_LOOPBACK_NO_PROXY: &str = "localhost,127.0.0.1,[::1],127.0.0.0/8";

/// Private-network CIDRs and loopback addresses excluded from proxying
/// when `bypass_local` is enabled.
const DEFAULT_BYPASS_LIST: &str =
    "localhost,127.0.0.1,[::1],127.0.0.0/8,10.0.0.0/8,172.16.0.0/12,192.168.0.0/16,*.local";

/// Proxy configuration mirroring the frontend's `proxyConfig` object
/// serialised into `app-state.json`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ProxyConfig {
    #[serde(default)]
    pub enabled: bool,
    #[serde(default)]
    pub url: String,
    #[serde(default = "default_true", alias = "bypassLocal")]
    pub bypass_local: bool,
}

/// Process-internal effective proxy settings stored in a thread-safe `RwLock`
/// (eliminating runtime `std::env::set_var`/`remove_var` data-race UB on Tokio threads).
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct EffectiveProxySettings {
    pub http_proxy: Option<String>,
    pub https_proxy: Option<String>,
    pub all_proxy: Option<String>,
    pub no_proxy: Option<String>,
}

#[cfg(test)]
const RUNTIME_ENV_KEYS: [&str; 8] = [
    "HTTP_PROXY",
    "HTTPS_PROXY",
    "ALL_PROXY",
    "NO_PROXY",
    "http_proxy",
    "https_proxy",
    "all_proxy",
    "no_proxy",
];

#[derive(Debug, Clone, Default)]
struct RuntimeProxyState {
    override_active: bool,
    settings: EffectiveProxySettings,
    #[cfg(test)]
    env_at_override: Vec<(String, Option<String>)>,
}

static RUNTIME_PROXY_STATE: OnceLock<RwLock<RuntimeProxyState>> = OnceLock::new();

fn runtime_proxy_lock() -> &'static RwLock<RuntimeProxyState> {
    RUNTIME_PROXY_STATE.get_or_init(|| RwLock::new(RuntimeProxyState::default()))
}

fn read_env_first_nonempty(keys: &[&str]) -> Option<String> {
    keys.iter().find_map(|key| {
        std::env::var(key)
            .ok()
            .map(|v| v.trim().to_string())
            .filter(|v| !v.is_empty())
    })
}

fn read_env_proxy_settings() -> EffectiveProxySettings {
    EffectiveProxySettings {
        http_proxy: read_env_first_nonempty(&["HTTP_PROXY", "http_proxy"]),
        https_proxy: read_env_first_nonempty(&["HTTPS_PROXY", "https_proxy"]),
        all_proxy: read_env_first_nonempty(&["ALL_PROXY", "all_proxy"]),
        no_proxy: read_env_first_nonempty(&["NO_PROXY", "no_proxy"]),
    }
}

#[cfg(test)]
fn snapshot_proxy_env_vars() -> Vec<(String, Option<String>)> {
    RUNTIME_ENV_KEYS
        .iter()
        .map(|k| ((*k).to_string(), std::env::var(k).ok()))
        .collect()
}

/// Returns the active effective proxy settings for outbound HTTP builders.
///
/// Once `apply_proxy_env` has been called, the process-internal `RwLock` is
/// authoritative (zero runtime `std::env::set_var` / `remove_var` mutations).
/// Before first initialization, falls back to reading inherited OS env vars.
pub fn effective_proxy_settings() -> EffectiveProxySettings {
    let guard = runtime_proxy_lock()
        .read()
        .unwrap_or_else(|e| e.into_inner());
    if guard.override_active {
        #[cfg(test)]
        {
            let current_env = snapshot_proxy_env_vars();
            if current_env != guard.env_at_override {
                drop(guard);
                return read_env_proxy_settings();
            }
        }
        return guard.settings.clone();
    }
    drop(guard);
    read_env_proxy_settings()
}

/// Returns the effective proxy URL for the given scheme (`http` or `https`),
/// consulting the in-process `RwLock` state (or inherited env before init).
pub fn effective_proxy_for_scheme(scheme: &str) -> Option<String> {
    let settings = effective_proxy_settings();
    if scheme.eq_ignore_ascii_case("https") {
        settings.https_proxy.or(settings.all_proxy)
    } else {
        settings.http_proxy.or(settings.all_proxy)
    }
}

/// Returns the effective `NO_PROXY` list from the in-process `RwLock` state.
pub fn effective_no_proxy() -> Option<String> {
    effective_proxy_settings().no_proxy
}

#[cfg(test)]
pub(crate) fn reset_runtime_proxy_state_for_tests() {
    let mut guard = runtime_proxy_lock()
        .write()
        .unwrap_or_else(|e| e.into_inner());
    *guard = RuntimeProxyState::default();
}

/// Hand-written `Default` so `bypass_local` agrees with the serde
/// `default = "default_true"` attribute. `derive(Default)` would yield
/// `false`, which silently contradicts the "missing-key means bypass on"
/// contract documented in the serde attribute.
impl Default for ProxyConfig {
    fn default() -> Self {
        Self {
            enabled: false,
            url: String::new(),
            bypass_local: true,
        }
    }
}

fn default_true() -> bool {
    true
}

/// 仅提取顶层 JSON Object 中的 `proxyConfig` 字段，流式跳过其余无关键值，
/// 避免冷启动时为多 MB 的 `app-state.json` 构建完整 `serde_json::Value` DOM 树；
/// 仅实现 `visit_map`，对非 Object 根（数组/标量/null）或损坏 JSON 严格 fail-closed。
struct ProxyStoreEnvelope {
    proxy_config: Option<ProxyConfig>,
}

impl<'de> Deserialize<'de> for ProxyStoreEnvelope {
    fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
    where
        D: serde::Deserializer<'de>,
    {
        enum StoreField {
            ProxyConfig,
            Ignore,
        }

        struct StoreFieldVisitor;

        impl<'de> serde::de::Visitor<'de> for StoreFieldVisitor {
            type Value = StoreField;

            fn expecting(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
                formatter.write_str("a JSON object key")
            }

            fn visit_str<E>(self, value: &str) -> Result<Self::Value, E>
            where
                E: serde::de::Error,
            {
                if value == "proxyConfig" {
                    Ok(StoreField::ProxyConfig)
                } else {
                    Ok(StoreField::Ignore)
                }
            }
        }

        impl<'de> Deserialize<'de> for StoreField {
            fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
            where
                D: serde::Deserializer<'de>,
            {
                deserializer.deserialize_str(StoreFieldVisitor)
            }
        }

        struct EnvelopeVisitor;

        impl<'de> serde::de::Visitor<'de> for EnvelopeVisitor {
            type Value = ProxyStoreEnvelope;

            fn expecting(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
                formatter.write_str("a JSON object")
            }

            fn visit_map<A>(self, mut map: A) -> Result<Self::Value, A::Error>
            where
                A: serde::de::MapAccess<'de>,
            {
                let mut proxy_config: Option<ProxyConfig> = None;
                while let Some(field) = map.next_key::<StoreField>()? {
                    match field {
                        StoreField::ProxyConfig => {
                            proxy_config = map.next_value::<Option<ProxyConfig>>()?;
                        }
                        StoreField::Ignore => {
                            let _ = map.next_value::<serde::de::IgnoredAny>()?;
                        }
                    }
                }
                Ok(ProxyStoreEnvelope { proxy_config })
            }
        }

        deserializer.deserialize_map(EnvelopeVisitor)
    }
}

/// Deserialises the `proxyConfig` key from the given JSON store file.
/// Returns `Ok(None)` ONLY when the file does not exist (`NotFound`) or lacks
/// a non-null `proxyConfig` section. Non-`NotFound` IO errors, corrupt JSON,
/// or malformed `proxyConfig` payloads return `Err` (fail-closed, DEF-W2-027).
pub fn read_proxy_config_from_store(store_path: &Path) -> Result<Option<ProxyConfig>, String> {
    let file = match std::fs::File::open(store_path) {
        Ok(file) => file,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(err) => {
            return Err(format!(
                "failed to read proxy store '{}': {err}",
                store_path.display()
            ));
        }
    };
    let reader = std::io::BufReader::with_capacity(64 * 1024, file);
    let envelope: ProxyStoreEnvelope = serde_json::from_reader(reader).map_err(|err| {
        if err.is_io() {
            format!(
                "failed to read proxy store '{}': {err}",
                store_path.display()
            )
        } else {
            format!(
                "failed to parse proxy store '{}': {err}",
                store_path.display()
            )
        }
    })?;
    Ok(envelope.proxy_config)
}

/// Entry point called at app launch: reads the on-disk store and applies
/// whatever proxy configuration it contains.
///
/// - When the store file is absent or lacks `proxyConfig`, applies the default
///   disabled configuration (clearing inherited shell proxy vars).
/// - When reading or parsing the store fails, returns `Err` WITHOUT clearing
///   existing `HTTP_PROXY` / `HTTPS_PROXY` / `ALL_PROXY` / `NO_PROXY` env vars.
pub fn apply_proxy_env_from_store(store_path: &Path) -> Result<String, String> {
    let config = read_proxy_config_from_store(store_path)?.unwrap_or_default();
    Ok(apply_proxy_env(&config))
}

/// 判断代理目标主机是否为云元数据服务或 IPv6 链路本地地址（禁止将代理指向元数据端点）。
fn is_forbidden_proxy_host(raw_host: &str) -> bool {
    let trimmed = raw_host.trim().trim_end_matches('.').to_ascii_lowercase();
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
    let ip_candidate = trimmed
        .strip_prefix('[')
        .and_then(|s| s.strip_suffix(']'))
        .map(|s| s.split('%').next().unwrap_or(s))
        .unwrap_or(trimmed.as_str());
    if let Ok(ip) = ip_candidate.parse::<std::net::IpAddr>() {
        return match ip {
            std::net::IpAddr::V4(v4) => {
                let [o0, o1, o2, o3] = v4.octets();
                v4.is_link_local()
                    || (o0 == 100 && o1 == 100 && o2 == 100 && o3 == 200)
                    || (o0 == 192 && o1 == 0 && o2 == 0 && o3 == 192)
            }
            std::net::IpAddr::V6(v6) => {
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

/// Validates a proxy URL strictly: requires `http://` or `https://`,
/// rejects control/whitespace characters, percent-encoded CRLF/NUL,
/// ambiguous `@` credential injection, path/query/fragment smuggling,
/// port 0, cloud metadata endpoints, and verifies parseability via `reqwest::Url::parse`.
fn validate_proxy_url(raw: &str) -> Result<(), &'static str> {
    if raw.is_empty() {
        return Err("empty url");
    }
    if raw.chars().any(|c| c.is_control() || c.is_whitespace()) {
        return Err("invalid characters in url");
    }
    let lower = raw.to_ascii_lowercase();
    if lower.contains("%00") || lower.contains("%0a") || lower.contains("%0d") {
        return Err("encoded control characters in url");
    }
    let Some((scheme, after_scheme)) = raw.split_once("://") else {
        return Err("unsupported scheme");
    };
    if !scheme.eq_ignore_ascii_case("http") && !scheme.eq_ignore_ascii_case("https") {
        return Err("unsupported scheme");
    }
    let authority = after_scheme
        .split(['/', '?', '#'])
        .next()
        .unwrap_or_default();
    if authority.is_empty() {
        return Err("missing host");
    }
    if authority.matches('@').count() > 1 {
        return Err("invalid credentials in url");
    }
    let parsed = reqwest::Url::parse(raw).map_err(|_| "malformed url")?;
    if !matches!(parsed.scheme(), "http" | "https") {
        return Err("unsupported scheme");
    }
    if (!parsed.path().is_empty() && parsed.path() != "/")
        || parsed.query().is_some()
        || parsed.fragment().is_some()
    {
        return Err("unexpected path or query in proxy url");
    }
    if parsed.port() == Some(0) {
        return Err("invalid port");
    }
    let host = parsed
        .host_str()
        .map(str::trim)
        .filter(|h| !h.is_empty())
        .ok_or("missing host")?;
    if is_forbidden_proxy_host(host) {
        return Err("forbidden metadata host");
    }
    Ok(())
}

/// Applies a `ProxyConfig` by updating the process-internal `RwLock<RuntimeProxyState>`
/// read by outbound HTTP builders (zero runtime `std::env::set_var` / `remove_var` calls).
///
/// Returns a short human-readable summary suitable for debug logging.
/// URL validation is strict: only `http://` and `https://` schemes are
/// accepted — anything else (SOCKS5, malformed, missing scheme) is
/// treated as disabled to avoid silent half-working proxies.
pub fn apply_proxy_env(config: &ProxyConfig) -> String {
    let trimmed_url = config.url.trim();

    // Every "disabled" path MUST clear the active runtime proxy state — toggling
    // the proxy off after it was on must stop routing through the
    // (now-removed) proxy immediately.
    if !config.enabled {
        clear_runtime_proxy_state();
        return "disabled".to_string();
    }
    if let Err(reason) = validate_proxy_url(trimmed_url) {
        clear_runtime_proxy_state();
        return if reason == "empty url" {
            "disabled (empty url)".to_string()
        } else {
            // Redact before logging: a malformed URL might still
            // contain a password the user mistyped.
            format!("disabled ({reason}: {})", redact_url(trimmed_url))
        };
    }

    let no_proxy = if config.bypass_local {
        DEFAULT_BYPASS_LIST.to_string()
    } else {
        // AUD-S04: Bypass disabled clears private LAN CIDRs and stale values,
        // but ALWAYS keeps mandatory loopback exclusions so local MCP / IPC
        // requests can never be hijacked by an external proxy.
        MANDATORY_LOOPBACK_NO_PROXY.to_string()
    };

    let mut guard = runtime_proxy_lock()
        .write()
        .unwrap_or_else(|e| e.into_inner());
    guard.override_active = true;
    guard.settings = EffectiveProxySettings {
        http_proxy: Some(trimmed_url.to_string()),
        https_proxy: Some(trimmed_url.to_string()),
        all_proxy: Some(trimmed_url.to_string()),
        no_proxy: Some(no_proxy),
    };
    #[cfg(test)]
    {
        guard.env_at_override = snapshot_proxy_env_vars();
    }
    drop(guard);

    format!(
        "enabled ({}, bypass_local={})",
        redact_url(trimmed_url),
        config.bypass_local
    )
}

/// Strips basic-auth credentials embedded in a URL before it is
/// written to logs. `http://user:pass@host:port` becomes
/// `http://***@host:port`. URLs without a userinfo component pass
/// through unchanged. This prevents proxy passwords from persisting
/// in stderr, Console.app, or journalctl output.
pub(crate) fn redact_url(url: &str) -> String {
    let scheme_end = match url.find("://") {
        Some(pos) => pos + 3,
        None => return url.to_string(),
    };
    let after_scheme = &url[scheme_end..];

    // The userinfo segment, if present, ends at the LAST `@` inside the
    // authority component (before `/`, `?`, or `#`). Using `rfind('@')`
    // ensures passwords containing `@` do not leak trailing credential chars.
    let authority_end = after_scheme
        .find(['/', '?', '#'])
        .unwrap_or(after_scheme.len());
    let userinfo_end = match after_scheme[..authority_end].rfind('@') {
        Some(pos) => pos,
        None => return url.to_string(), // no credentials present
    };

    let mut redacted = String::with_capacity(url.len());
    redacted.push_str(&url[..scheme_end]);
    redacted.push_str("***");
    redacted.push_str(&after_scheme[userinfo_end..]);
    redacted
}

/// Clears the process-internal runtime proxy state so subsequent outbound
/// requests connect directly without mutating process environment variables.
fn clear_runtime_proxy_state() {
    let mut guard = runtime_proxy_lock()
        .write()
        .unwrap_or_else(|e| e.into_inner());
    guard.override_active = true;
    guard.settings = EffectiveProxySettings::default();
    #[cfg(test)]
    {
        guard.env_at_override = snapshot_proxy_env_vars();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Shared mutex to serialise tests that mutate process-wide env vars.
    /// Cargo runs tests in parallel by default; without this mutex one
    /// test's `set_var` would contaminate another test's assertions.
    static ENV_MUTEX: std::sync::Mutex<()> = std::sync::Mutex::new(());

    /// All env var names touched by proxy logic (both casings).
    const PROXY_ENV_NAMES: &[&str] = &[
        "HTTP_PROXY",
        "HTTPS_PROXY",
        "ALL_PROXY",
        "NO_PROXY",
        "http_proxy",
        "https_proxy",
        "all_proxy",
        "no_proxy",
    ];

    /// Runs `f` in an isolated environment: snapshots the current
    /// proxy env vars, clears them, executes `f`, then restores
    /// the originals — preventing test cross-contamination.
    fn with_isolated_env<F: FnOnce()>(f: F) {
        let _guard = crate::err_ctx::lock_recover(&ENV_MUTEX);
        let snapshot: Vec<Option<String>> = PROXY_ENV_NAMES
            .iter()
            .map(|name| std::env::var(name).ok())
            .collect();

        for name in PROXY_ENV_NAMES {
            std::env::remove_var(name);
        }
        reset_runtime_proxy_state_for_tests();

        f();

        reset_runtime_proxy_state_for_tests();
        for (name, prev) in PROXY_ENV_NAMES.iter().zip(snapshot) {
            match prev {
                Some(val) => std::env::set_var(name, val),
                None => std::env::remove_var(name),
            }
        }
    }

    #[test]
    fn disabled_sets_no_env() {
        with_isolated_env(|| {
            let summary = apply_proxy_env(&ProxyConfig {
                enabled: false,
                url: "http://x:1".into(),
                bypass_local: true,
            });
            assert!(summary.contains("disabled"));
            let eff = effective_proxy_settings();
            assert!(eff.http_proxy.is_none());
            assert!(eff.https_proxy.is_none());
            assert!(eff.all_proxy.is_none());
            assert!(eff.no_proxy.is_none());
        });
    }

    #[test]
    fn enabled_sets_both_proxy_envs() {
        with_isolated_env(|| {
            apply_proxy_env(&ProxyConfig {
                enabled: true,
                url: "http://127.0.0.1:7890".into(),
                bypass_local: true,
            });
            let eff = effective_proxy_settings();
            assert_eq!(eff.http_proxy.as_deref(), Some("http://127.0.0.1:7890"));
            assert_eq!(eff.https_proxy.as_deref(), Some("http://127.0.0.1:7890"));
            assert_eq!(eff.all_proxy.as_deref(), Some("http://127.0.0.1:7890"));
            let no_proxy = eff.no_proxy.unwrap();
            assert!(no_proxy.contains("localhost"));
            assert!(no_proxy.contains("127.0.0.0/8"));
            assert!(no_proxy.contains("192.168.0.0/16"));
            // Must NOT mutate OS environment variables at runtime (#136.5c)
            assert!(std::env::var("HTTP_PROXY").is_err());
        });
    }

    #[test]
    fn bypass_local_off_clears_lan_and_stale_no_proxy_while_preserving_loopback() {
        with_isolated_env(|| {
            std::env::set_var("NO_PROXY", "stale-value");
            apply_proxy_env(&ProxyConfig {
                enabled: true,
                url: "http://x:1".into(),
                bypass_local: false,
            });
            let no_proxy = effective_no_proxy().unwrap();
            assert!(!no_proxy.contains("stale-value"));
            assert!(!no_proxy.contains("192.168.0.0/16"));
            assert!(!no_proxy.contains("10.0.0.0/8"));
            assert!(no_proxy.contains("localhost"));
            assert!(no_proxy.contains("127.0.0.1"));
            assert!(no_proxy.contains("[::1]"));
            assert!(no_proxy.contains("127.0.0.0/8"));
        });
    }

    #[test]
    fn rejects_control_chars_whitespace_and_missing_host_in_proxy_url() {
        with_isolated_env(|| {
            for bad in [
                "http://proxy:8080\r\nX-Inject: 1",
                "http://proxy host:8080",
                "http:///missing-host",
                "https://:8080/path",
                "http://proxy:notaport",
            ] {
                let summary = apply_proxy_env(&ProxyConfig {
                    enabled: true,
                    url: bad.into(),
                    bypass_local: true,
                });
                assert!(
                    summary.starts_with("disabled"),
                    "bad proxy URL must be rejected: {bad} -> {summary}"
                );
                assert!(
                    effective_proxy_for_scheme("http").is_none(),
                    "effective HTTP proxy must stay unset for {bad}"
                );
            }
        });
    }

    #[test]
    fn rejects_unsupported_schemes() {
        with_isolated_env(|| {
            apply_proxy_env(&ProxyConfig {
                enabled: true,
                url: "socks5://x:1".into(),
                bypass_local: true,
            });
            assert!(effective_proxy_for_scheme("http").is_none());
        });
    }

    #[test]
    fn rejects_empty_url() {
        with_isolated_env(|| {
            apply_proxy_env(&ProxyConfig {
                enabled: true,
                url: "   ".into(),
                bypass_local: true,
            });
            assert!(effective_proxy_for_scheme("http").is_none());
        });
    }

    #[test]
    fn disable_after_enable_clears_previously_set_env_vars() {
        with_isolated_env(|| {
            apply_proxy_env(&ProxyConfig {
                enabled: true,
                url: "http://127.0.0.1:7890".into(),
                bypass_local: true,
            });
            assert_eq!(
                effective_proxy_for_scheme("http").as_deref(),
                Some("http://127.0.0.1:7890"),
            );

            apply_proxy_env(&ProxyConfig {
                enabled: false,
                url: "http://127.0.0.1:7890".into(),
                bypass_local: true,
            });
            let eff = effective_proxy_settings();
            assert!(eff.http_proxy.is_none());
            assert!(eff.https_proxy.is_none());
            assert!(eff.all_proxy.is_none());
            assert!(eff.no_proxy.is_none());
        });
    }

    #[test]
    fn unsupported_scheme_after_enable_clears_env() {
        with_isolated_env(|| {
            apply_proxy_env(&ProxyConfig {
                enabled: true,
                url: "http://127.0.0.1:7890".into(),
                bypass_local: true,
            });
            apply_proxy_env(&ProxyConfig {
                enabled: true,
                url: "socks5://x:1".into(),
                bypass_local: true,
            });
            assert!(effective_proxy_for_scheme("http").is_none());
        });
    }

    #[test]
    fn https_proxy_url_is_supported() {
        with_isolated_env(|| {
            apply_proxy_env(&ProxyConfig {
                enabled: true,
                url: "https://proxy.corp:443".into(),
                bypass_local: false,
            });
            assert_eq!(
                effective_proxy_for_scheme("https").as_deref(),
                Some("https://proxy.corp:443")
            );
        });
    }

    #[test]
    fn redacts_basic_auth_credentials_in_url() {
        assert_eq!(
            redact_url("http://user:pass@proxy.corp:8080"),
            "http://***@proxy.corp:8080",
        );
        // URL with path after host: '@' in path must not be matched
        assert_eq!(
            redact_url("http://user:pass@proxy.corp:8080/some@path"),
            "http://***@proxy.corp:8080/some@path",
        );
        // Username only (no password)
        assert_eq!(
            redact_url("http://user@proxy.corp:8080"),
            "http://***@proxy.corp:8080",
        );
        // No credentials — pass through
        assert_eq!(
            redact_url("http://proxy.corp:8080"),
            "http://proxy.corp:8080",
        );
        // No scheme at all (defensive — invalid URL shouldn't crash)
        assert_eq!(redact_url("garbage"), "garbage");
    }

    #[test]
    fn apply_proxy_env_summary_does_not_leak_password() {
        with_isolated_env(|| {
            let summary = apply_proxy_env(&ProxyConfig {
                enabled: true,
                url: "http://secretuser:secretpass@proxy.corp:8080".into(),
                bypass_local: true,
            });
            assert!(!summary.contains("secretpass"));
            assert!(!summary.contains("secretuser"));
            assert!(summary.contains("***"));
            assert!(summary.contains("proxy.corp:8080"));
        });
    }

    #[test]
    fn default_trait_matches_serde_missing_field_semantics() {
        let via_trait = ProxyConfig::default();
        let via_serde: ProxyConfig = serde_json::from_str("{}").unwrap();
        assert_eq!(via_trait.enabled, via_serde.enabled);
        assert_eq!(via_trait.url, via_serde.url);
        assert_eq!(
            via_trait.bypass_local, via_serde.bypass_local,
            "Default trait and serde-default must agree on bypass_local",
        );
        assert!(!via_trait.enabled);
        assert!(via_trait.bypass_local);
    }

    #[test]
    fn parses_both_bypass_local_spellings() {
        // 前端写 camel（既有 app-state.json）；snake 为新增主名。双向可读，加法兼容。
        for json in [
            r#"{"enabled": true, "url": "http://x:1", "bypassLocal": false}"#,
            r#"{"enabled": true, "url": "http://x:1", "bypass_local": false}"#,
        ] {
            let cfg: ProxyConfig = serde_json::from_str(json).unwrap();
            assert!(cfg.enabled);
            assert_eq!(cfg.url, "http://x:1");
            assert!(!cfg.bypass_local);
        }
    }

    #[test]
    fn missing_proxy_config_returns_none() {
        let dir = tempdir_for_test();
        let path = dir.join("missing.json");
        assert!(read_proxy_config_from_store(&path)
            .expect("missing store is Ok(None)")
            .is_none());
    }

    #[test]
    fn missing_store_config_clears_inherited_proxy_env() {
        with_isolated_env(|| {
            let dir = tempdir_for_test();
            let path = dir.join("missing.json");
            // Simulate inherited proxy values from a parent shell.
            for name in PROXY_ENV_NAMES {
                std::env::set_var(name, "http://inherited:8080");
            }

            let summary = apply_proxy_env_from_store(&path).expect("missing store applies default");

            assert!(summary.contains("disabled"));
            let eff = effective_proxy_settings();
            assert!(eff.http_proxy.is_none());
            assert!(eff.https_proxy.is_none());
            assert!(eff.all_proxy.is_none());
            assert!(eff.no_proxy.is_none());
        });
    }

    #[test]
    fn parses_proxy_config_from_store_file() {
        let dir = tempdir_for_test();
        let path = dir.join("app-state.json");
        std::fs::write(
            &path,
            r#"{"proxyConfig": {"enabled": true, "url": "http://x:1", "bypassLocal": true}}"#,
        )
        .unwrap();
        let cfg = read_proxy_config_from_store(&path)
            .expect("valid json must succeed")
            .expect("proxyConfig must be present");
        assert!(cfg.enabled);
        assert_eq!(cfg.url, "http://x:1");
    }

    #[test]
    fn ignores_store_file_with_no_proxy_section() {
        let dir = tempdir_for_test();
        let path = dir.join("app-state.json");
        std::fs::write(&path, r#"{"otherKey": "value"}"#).unwrap();
        assert!(read_proxy_config_from_store(&path)
            .expect("missing proxyConfig key is Ok(None)")
            .is_none());
    }

    #[test]
    fn def_w2_027_corrupt_or_unreadable_store_returns_err_and_preserves_proxy_env() {
        with_isolated_env(|| {
            let dir = tempdir_for_test();
            let corrupt_path = dir.join("corrupt-app-state.json");
            std::fs::write(&corrupt_path, "{ not valid json").unwrap();

            for name in PROXY_ENV_NAMES {
                std::env::set_var(name, "http://existing-proxy:8080");
            }

            let corrupt_err = apply_proxy_env_from_store(&corrupt_path)
                .expect_err("corrupt JSON store must return Err");
            assert!(corrupt_err.contains("parse"), "got: {corrupt_err}");

            for name in PROXY_ENV_NAMES {
                assert_eq!(
                    std::env::var(name).as_deref(),
                    Ok("http://existing-proxy:8080"),
                    "{name} must not be wiped on store read/parse error"
                );
            }

            // Directory path triggers a non-NotFound IO read error.
            let io_err = apply_proxy_env_from_store(&dir)
                .expect_err("unreadable store directory must return Err");
            assert!(io_err.contains("read proxy store"), "got: {io_err}");
            for name in PROXY_ENV_NAMES {
                assert_eq!(
                    std::env::var(name).as_deref(),
                    Ok("http://existing-proxy:8080"),
                    "{name} must remain preserved on IO error"
                );
            }
        });
    }

    #[test]
    fn def_w2_027_redact_url_fully_masks_passwords_containing_at_signs() {
        assert_eq!(
            redact_url("http://user:p@ss@word@proxy.corp:8080"),
            "http://***@proxy.corp:8080",
        );
        assert_eq!(
            redact_url("https://u@corp:p@ss@word@proxy.corp:8080/a@b?q=x@y#f@z"),
            "https://***@proxy.corp:8080/a@b?q=x@y#f@z",
        );
        assert_eq!(
            redact_url("http://user:p@ss@proxy.corp:8080?email=test@example.com"),
            "http://***@proxy.corp:8080?email=test@example.com",
        );
        assert_eq!(
            redact_url("http://proxy.corp:8080?email=test@example.com"),
            "http://proxy.corp:8080?email=test@example.com",
        );
    }

    #[test]
    fn rejects_non_object_root_and_malformed_proxy_config_while_allowing_null() {
        let dir = tempdir_for_test();

        for (name, payload) in [
            ("array.json", r#"[{"enabled": true}]"#),
            ("empty-array.json", "[]"),
            ("null-root.json", "null"),
            ("scalar-root.json", "123"),
            ("bad-proxy.json", r#"{"proxyConfig": "not-an-object"}"#),
        ] {
            let path = dir.join(name);
            std::fs::write(&path, payload).unwrap();
            let err =
                read_proxy_config_from_store(&path).expect_err(&format!("{name} must fail closed"));
            assert!(err.contains("parse"), "unexpected error for {name}: {err}");
        }

        let null_field_path = dir.join("null-proxy.json");
        std::fs::write(
            &null_field_path,
            r#"{"bigIgnored":[1,2,3],"proxyConfig":null}"#,
        )
        .unwrap();
        assert!(read_proxy_config_from_store(&null_field_path)
            .expect("null proxyConfig is Ok(None)")
            .is_none());
    }

    #[test]
    fn p1_3_validate_proxy_url_rejects_dangerous_and_malformed_urls() {
        with_isolated_env(|| {
            for bad in [
                "http://127.0.0.1:7890/path",
                "http://127.0.0.1:7890?k=v",
                "http://127.0.0.1:7890#frag",
                "http://127.0.0.1:0",
                "http://user%0d%0aX-Injected:1@127.0.0.1:7890",
                "http://user%00@127.0.0.1:7890",
                "http://a@evil.com@127.0.0.1:7890",
                "http://169.254.169.254:80",
                "http://metadata.google.internal:80",
                "http://metadata.goog:80",
                "http://100.100.100.200:80",
                "http://[fe80::1]:8080",
                "http://[fd00:ec2::254]:80",
                "http://[::ffff:169.254.169.254]:80",
                "http://[::ffff:100.100.100.200]:80",
                "http://[::ffff:192.0.0.192]:80",
                "http://[::169.254.169.254]:80",
                "http://[::100.100.100.200]:80",
                "http://[::192.0.0.192]:80",
                "http://192.0.0.192:80",
                "http://sub.metadata.google.internal:80",
                "http://sub.metadata.goog:80",
                "http://:7890",
                "socks5h://127.0.0.1:1080",
            ] {
                let summary = apply_proxy_env(&ProxyConfig {
                    enabled: true,
                    url: bad.into(),
                    bypass_local: true,
                });
                assert!(
                    summary.starts_with("disabled"),
                    "dangerous/malformed proxy URL must be rejected: {bad} -> {summary}"
                );
                assert!(
                    effective_proxy_for_scheme("http").is_none(),
                    "effective proxy must stay unset for {bad}"
                );
            }
        });
    }

    /// Creates a unique temporary directory for test file I/O.
    fn tempdir_for_test() -> std::path::PathBuf {
        let stamp = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("llm-wiki-proxy-test-{stamp}"));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }
}

#[cfg(test)]
#[path = "proxy_w3c5_tests.rs"]
mod w3c5_tests;
