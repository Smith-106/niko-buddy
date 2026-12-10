//! MCP 传输注册表（F-005）。
//!
//! 默认传输**恒为 stdio**（既有 `commands/mcp_stdio.rs` 保持不变）；切到远程传输
//! （`http` / `sse`）必须显式 `allow_http = true`——这就是 opt-in 的机械门。
//! 配置持久化到既有项目配置目录（`.niko-buddy`）下的 `mcp-transport.json`。

use std::collections::{BTreeMap, HashMap};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use std::time::SystemTime;

use serde::{Deserialize, Serialize};

const TRANSPORT_CONFIG_CACHE_MAX_ENTRIES: usize = 64;

#[derive(Clone)]
struct CachedTransportConfig {
    mtime: Option<SystemTime>,
    len: u64,
    config: TransportConfig,
}

static TRANSPORT_CONFIG_CACHE: OnceLock<Mutex<HashMap<String, CachedTransportConfig>>> =
    OnceLock::new();

fn transport_config_cache() -> &'static Mutex<HashMap<String, CachedTransportConfig>> {
    TRANSPORT_CONFIG_CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

fn evict_cached_transport_config(cache_key: &str) {
    let mut guard = transport_config_cache()
        .lock()
        .unwrap_or_else(|p| p.into_inner());
    guard.remove(cache_key);
}

fn store_cached_transport_config(
    cache_key: String,
    mtime: Option<SystemTime>,
    len: u64,
    config: TransportConfig,
) {
    let mut guard = transport_config_cache()
        .lock()
        .unwrap_or_else(|p| p.into_inner());
    if guard.len() >= TRANSPORT_CONFIG_CACHE_MAX_ENTRIES && !guard.contains_key(&cache_key) {
        if let Some(victim) = guard.keys().next().cloned() {
            guard.remove(&victim);
        }
    }
    guard.insert(cache_key, CachedTransportConfig { mtime, len, config });
}

/// 传输配置文件名（相对项目根的 `.niko-buddy` 目录）。
pub const TRANSPORT_CONFIG_FILE: &str = ".niko-buddy/mcp-transport.json";
/// 默认传输：本地 stdio。
pub const DEFAULT_TRANSPORT: &str = "stdio";
/// 传输模式清单。
pub const TRANSPORTS: [&str; 3] = ["stdio", "http", "sse"];
/// opt-in 字段名（错误信息与配置里都用同一个词）。
pub const ALLOW_HTTP_FLAG: &str = "allow_http";
pub const ALLOW_LOOPBACK_FLAG: &str = "allow_loopback";
pub const ALLOW_PLAINTEXT_HTTP_FLAG: &str = "allow_plaintext_http";

#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct ServerTransportOverride {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub transport: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub allow_http: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub allow_loopback: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub allow_plaintext_http: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub endpoint: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct EffectiveTransportPolicy {
    pub transport: String,
    pub allow_http: bool,
    pub allow_loopback: bool,
    pub allow_plaintext_http: bool,
    pub endpoint: Option<String>,
}

impl EffectiveTransportPolicy {
    pub fn is_remote(&self) -> bool {
        is_remote_transport(&self.transport)
    }

    pub fn may_connect_remote(&self) -> bool {
        !self.is_remote() || self.allow_http
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct TransportConfig {
    pub transport: String,
    pub allow_http: bool,
    #[serde(default)]
    pub allow_loopback: bool,
    #[serde(default)]
    pub allow_plaintext_http: bool,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub servers: BTreeMap<String, ServerTransportOverride>,
}

impl Default for TransportConfig {
    fn default() -> Self {
        TransportConfig {
            transport: DEFAULT_TRANSPORT.to_string(),
            allow_http: false,
            allow_loopback: false,
            allow_plaintext_http: false,
            servers: BTreeMap::new(),
        }
    }
}

impl TransportConfig {
    /// 是否远程传输（需要 opt-in）。
    pub fn is_remote(&self) -> bool {
        is_remote_transport(&self.transport)
    }

    /// 当前配置是否允许真正建连。
    pub fn may_connect_remote(&self) -> bool {
        !self.is_remote() || self.allow_http
    }

    /// 判断指定 server_id 是否被单服务覆写明确锁定为 `stdio`。
    pub fn is_server_explicit_stdio(&self, server_id: &str) -> bool {
        self.servers
            .get(server_id.trim())
            .and_then(|ov| ov.transport.as_deref())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .and_then(|t| normalize_transport(t).ok())
            .is_some_and(|t| t == "stdio")
    }

    /// 按 server_id 解析生效策略：单服务覆写与项目全局策略叠加（显式 opt-in 仍为硬门）。
    pub fn resolve_for_server(&self, server_id: &str) -> Result<EffectiveTransportPolicy, String> {
        let base_transport = normalize_transport(&self.transport)?;
        let Some(ov) = self.servers.get(server_id.trim()) else {
            return Ok(EffectiveTransportPolicy {
                transport: base_transport,
                allow_http: self.allow_http,
                allow_loopback: self.allow_loopback,
                allow_plaintext_http: self.allow_plaintext_http,
                endpoint: None,
            });
        };
        let transport = match ov
            .transport
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            Some(t) => normalize_transport(t)?,
            None => base_transport,
        };
        let allow_http = ov.allow_http.unwrap_or(self.allow_http);
        let allow_loopback = ov.allow_loopback.unwrap_or(self.allow_loopback);
        let allow_plaintext_http = ov.allow_plaintext_http.unwrap_or(self.allow_plaintext_http);
        let endpoint = ov
            .endpoint
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string);
        Ok(EffectiveTransportPolicy {
            transport,
            allow_http,
            allow_loopback,
            allow_plaintext_http,
            endpoint,
        })
    }
}

/// 归一传输名；未知值拒绝，不回退默认。
pub fn normalize_transport(value: &str) -> Result<String, String> {
    let lowered = value.trim().to_ascii_lowercase();
    if TRANSPORTS.contains(&lowered.as_str()) {
        Ok(lowered)
    } else {
        Err(format!(
            "unknown transport '{}'; expected one of {}",
            value,
            TRANSPORTS.join("|")
        ))
    }
}

pub fn is_remote_transport(value: &str) -> bool {
    value == "http" || value == "sse"
}

pub fn transport_config_path(project_root: &Path) -> PathBuf {
    project_root.join(TRANSPORT_CONFIG_FILE.replace('/', std::path::MAIN_SEPARATOR_STR))
}

/// 严格读取配置（可复用调用方已计算的规范项目键，避免重复 `canonicalize`；命中 `(mtime, len)` 缓存时跳过磁盘读与 JSON 解析）。
pub fn load_config_strict_with_key(
    project_root: &Path,
    canonical_project_key: Option<&str>,
) -> Result<TransportConfig, String> {
    let path = transport_config_path(project_root);
    let cache_key = canonical_project_key
        .map(str::to_string)
        .unwrap_or_else(|| crate::mcp_remote::canonical_project_key(project_root));
    let meta = match std::fs::metadata(&path) {
        Ok(m) => m,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            evict_cached_transport_config(&cache_key);
            return Ok(TransportConfig::default());
        }
        Err(e) => {
            evict_cached_transport_config(&cache_key);
            return Err(format!(
                "[mcp_transport] read config '{}' failed: {e}",
                path.display()
            ));
        }
    };
    let mtime = meta.modified().ok();
    let len = meta.len();
    if mtime.is_some() {
        let guard = transport_config_cache()
            .lock()
            .unwrap_or_else(|p| p.into_inner());
        if let Some(entry) = guard.get(&cache_key) {
            if entry.mtime == mtime && entry.len == len {
                return Ok(entry.config.clone());
            }
        }
    }
    let raw = match std::fs::read_to_string(&path) {
        Ok(raw) => raw,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            evict_cached_transport_config(&cache_key);
            return Ok(TransportConfig::default());
        }
        Err(e) => {
            evict_cached_transport_config(&cache_key);
            return Err(format!(
                "[mcp_transport] read config '{}' failed: {e}",
                path.display()
            ));
        }
    };
    let cfg = serde_json::from_str::<TransportConfig>(&raw).map_err(|e| {
        evict_cached_transport_config(&cache_key);
        format!(
            "[mcp_transport] parse config '{}' failed: {e}",
            path.display()
        )
    })?;
    store_cached_transport_config(cache_key, mtime, len, cfg.clone());
    Ok(cfg)
}

/// 严格读取配置：仅文件确认不存在（NotFound）时返回默认，其余 I/O 或 JSON 损坏均 fail-closed 报错。
pub fn load_config_strict(project_root: &Path) -> Result<TransportConfig, String> {
    load_config_strict_with_key(project_root, None)
}

/// 读取配置（只读容错视图，可复用已计算的规范项目键）。
pub fn load_config_with_key(
    project_root: &Path,
    canonical_project_key: Option<&str>,
) -> TransportConfig {
    match load_config_strict_with_key(project_root, canonical_project_key) {
        Ok(cfg) => cfg,
        Err(err) => {
            log::warn!("{err}; falling back to default transport config");
            TransportConfig::default()
        }
    }
}

/// 读取配置（只读容错视图）；不存在或损坏时回落到默认（stdio + 未 opt-in），并在出错时记录警告。
pub fn load_config(project_root: &Path) -> TransportConfig {
    load_config_with_key(project_root, None)
}

pub fn save_config(project_root: &Path, config: &TransportConfig) -> Result<(), String> {
    let path = transport_config_path(project_root);
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)
            .map_err(|e| format!("[mcp_transport] create config dir failed: {}", e))?;
    }
    let body = serde_json::to_string_pretty(config)
        .map_err(|e| format!("[mcp_transport] serialize config failed: {}", e))?;
    let payload = format!("{body}\n");
    crate::commands::fs::write_atomic_physical_bytes(&path, payload.as_bytes())
        .map_err(|e| format!("[mcp_transport] write config failed: {}", e))?;
    let cache_key = crate::mcp_remote::canonical_project_key(project_root);
    match std::fs::metadata(&path) {
        Ok(meta) => {
            store_cached_transport_config(
                cache_key,
                meta.modified().ok(),
                meta.len(),
                config.clone(),
            );
        }
        Err(_) => {
            evict_cached_transport_config(&cache_key);
        }
    }
    Ok(())
}

/// 设置传输模式。切到 http/sse 必须显式 `allow_http = true`。
pub fn set_mode(
    project_root: &Path,
    transport: &str,
    allow_http: bool,
) -> Result<TransportConfig, String> {
    set_mode_with_policy(project_root, transport, allow_http, false, false)
}

/// 设置传输模式及本机回环 / 明文 HTTP 细粒度策略（切到 stdio 时强制收回所有远程/放行开关）。
pub fn set_mode_with_policy(
    project_root: &Path,
    transport: &str,
    allow_http: bool,
    allow_loopback: bool,
    allow_plaintext_http: bool,
) -> Result<TransportConfig, String> {
    let normalized = normalize_transport(transport)?;
    if is_remote_transport(&normalized) && !allow_http {
        return Err(format!(
            "[mcp_transport] remote transport '{}' requires {} = true (explicit opt-in)",
            normalized, ALLOW_HTTP_FLAG
        ));
    }
    let existing = load_config_strict(project_root)?;
    let remote = is_remote_transport(&normalized);
    let config = TransportConfig {
        transport: normalized,
        allow_http,
        allow_loopback: remote && allow_loopback,
        allow_plaintext_http: remote && allow_plaintext_http,
        servers: existing.servers,
    };
    save_config(project_root, &config)?;
    Ok(config)
}

/// 写入或清除单服务传输覆写；保留项目级配置其余字段。
pub fn set_server_override(
    project_root: &Path,
    server_id: &str,
    override_cfg: Option<ServerTransportOverride>,
) -> Result<TransportConfig, String> {
    let key = server_id.trim();
    if key.is_empty() {
        return Err("[mcp_transport] server_id must not be empty".to_string());
    }
    let mut config = load_config_strict(project_root)?;
    match override_cfg {
        Some(mut ov) => {
            ov.transport = ov
                .transport
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string);
            ov.endpoint = ov
                .endpoint
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string);
            if let Some(ref tr) = ov.transport {
                let norm = normalize_transport(tr)?;
                if is_remote_transport(&norm) && !ov.allow_http.unwrap_or(config.allow_http) {
                    return Err(format!(
                        "[mcp_transport] server '{}' remote transport '{}' requires {} = true",
                        key, norm, ALLOW_HTTP_FLAG
                    ));
                }
                ov.transport = Some(norm);
            }
            config.servers.insert(key.to_string(), ov);
        }
        None => {
            config.servers.remove(key);
        }
    }
    save_config(project_root, &config)?;
    Ok(config)
}

#[cfg(test)]
mod mcp {
    use super::*;

    fn temp_root(tag: &str) -> PathBuf {
        let root = std::env::temp_dir().join(format!(
            "nb-mcp-transport-{}-{}-{}",
            tag,
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or(0)
        ));
        std::fs::create_dir_all(&root).expect("mkdir");
        root
    }

    #[test]
    fn default_transport_is_stdio() {
        let root = temp_root("default");
        let config = load_config(&root);
        assert_eq!(config.transport, DEFAULT_TRANSPORT);
        assert_eq!(config.transport, "stdio");
        assert!(!config.allow_http);
        assert!(!config.is_remote());
        assert!(config.may_connect_remote(), "stdio 不需要 opt-in");
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn http_requires_optin() {
        let root = temp_root("http");
        let denied = set_mode(&root, "http", false).expect_err("http 必须 opt-in");
        assert!(denied.contains("allow_http"), "unexpected: {}", denied);
        assert!(
            !transport_config_path(&root).exists(),
            "被拒的设置不得留下配置"
        );

        let allowed = set_mode(&root, "http", true).expect("opt-in 后应通过");
        assert_eq!(allowed.transport, "http");
        assert!(allowed.allow_http);
        assert!(allowed.may_connect_remote());

        let reloaded = load_config(&root);
        assert_eq!(reloaded, allowed, "配置必须可持久化回读");
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn sse_also_requires_optin() {
        let root = temp_root("sse");
        assert!(set_mode(&root, "sse", false).is_err());
        assert_eq!(
            set_mode(&root, "sse", true).expect("opt-in").transport,
            "sse"
        );
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn unknown_transport_is_rejected_without_fallback() {
        let root = temp_root("unknown");
        let err = set_mode(&root, "carrier-pigeon", true).expect_err("未知传输必须拒绝");
        assert!(err.contains("unknown transport"), "unexpected: {}", err);
        assert_eq!(
            load_config(&root).transport,
            "stdio",
            "不得静默回退到其它模式"
        );
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn opting_out_back_to_stdio_clears_remote() {
        let root = temp_root("optout");
        set_mode_with_policy(&root, "http", true, true, true).expect("opt-in");
        let back = set_mode(&root, "stdio", false).expect("回退 stdio");
        assert_eq!(back.transport, "stdio");
        assert!(!back.allow_http);
        assert!(!back.allow_loopback);
        assert!(!back.allow_plaintext_http);
        assert!(!back.is_remote());
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn legacy_two_field_json_deserializes_and_server_override_resolves() {
        let root = temp_root("legacy-override");
        let cfg_path = transport_config_path(&root);
        std::fs::create_dir_all(cfg_path.parent().unwrap()).unwrap();
        std::fs::write(&cfg_path, r#"{"transport":"http","allow_http":true}"#).unwrap();

        let loaded = load_config(&root);
        assert_eq!(loaded.transport, "http");
        assert!(loaded.allow_http);
        assert!(!loaded.allow_loopback);
        assert!(!loaded.allow_plaintext_http);
        assert!(loaded.servers.is_empty());

        let updated = set_server_override(
            &root,
            "local-dev",
            Some(ServerTransportOverride {
                transport: Some("sse".to_string()),
                allow_http: Some(true),
                allow_loopback: Some(true),
                allow_plaintext_http: Some(true),
                endpoint: Some("http://127.0.0.1:8787/sse".to_string()),
            }),
        )
        .expect("override saved");

        let policy_dev = updated.resolve_for_server("local-dev").unwrap();
        assert_eq!(policy_dev.transport, "sse");
        assert!(policy_dev.allow_loopback);
        assert!(policy_dev.allow_plaintext_http);
        assert_eq!(
            policy_dev.endpoint.as_deref(),
            Some("http://127.0.0.1:8787/sse")
        );

        let policy_other = updated.resolve_for_server("other").unwrap();
        assert_eq!(policy_other.transport, "http");
        assert!(!policy_other.allow_loopback);
        assert!(!policy_other.allow_plaintext_http);
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn server_override_trims_fields_and_explicit_stdio_pin_is_detectable() {
        let root = temp_root("override-trim-pin");
        set_mode_with_policy(&root, "http", true, false, false).expect("opt-in");

        let cfg = set_server_override(
            &root,
            "pinned-local",
            Some(ServerTransportOverride {
                transport: Some("  Stdio  ".to_string()),
                allow_http: None,
                allow_loopback: None,
                allow_plaintext_http: None,
                endpoint: Some("   ".to_string()),
            }),
        )
        .expect("trimmed override saved");
        assert!(cfg.is_server_explicit_stdio("pinned-local"));
        assert!(!cfg.is_server_explicit_stdio("other"));
        let stored = cfg.servers.get("pinned-local").expect("entry exists");
        assert_eq!(stored.transport.as_deref(), Some("stdio"));
        assert_eq!(stored.endpoint, None);

        let cleared = set_server_override(&root, "pinned-local", None).expect("clear override");
        assert!(!cleared.is_server_explicit_stdio("pinned-local"));
        assert!(!cleared.servers.contains_key("pinned-local"));
        let _ = std::fs::remove_dir_all(&root);
    }
}
