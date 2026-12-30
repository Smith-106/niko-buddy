// SPDX-License-Identifier: MIT
// Clean-Room Team B implementation of process-wide cold-start fail-closed AIR_GAP_MODE.
// Backported one-way (MIT -> GPL-3.0-only) from niko-buddy-clean (Option C KPI-C2B-02).

//! Process-wide physical Air-Gap guard (`AIR_GAP_MODE`).
//!
//! Guarantees:
//! - Cold-start initialization reads `NIKO_BUDDY_AIR_GAP` env var, persisted `<app_data_dir>/air-gap.json`,
//!   and legacy `<app_data_dir>/air-gap-mode.json` / `app-state.json::offlineMode` fallback.
//! - Fail-closed: if `NIKO_BUDDY_AIR_GAP` has an unrecognized non-empty value OR config JSON exists
//!   and is corrupt/unreadable, `AIR_GAP_MODE` defaults to **enabled (`true`)**.
//! - When enabled, ALL non-loopback network egress (HTTP proxy, web fetch, remote MCP, cloud sync,
//!   cloud CLIs, updater, telemetry) is strictly rejected before socket creation, and in-flight
//!   safe_http / remote MCP SSE streams are immediately aborted.
//! - Only explicit loopback origins (`127.0.0.1`, `localhost`, `[::1]`) remain reachable for local
//!   Ollama/LM Studio/local MCP/local clipper workflows.

use std::fs;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};
use std::path::{Path, PathBuf};
use std::sync::{OnceLock, RwLock};

use serde::{Deserialize, Serialize};
use url::Url;

pub const AIR_GAP_ENV_VAR: &str = "NIKO_BUDDY_AIR_GAP";
pub const AIR_GAP_CONFIG_FILENAME: &str = "air-gap.json";
const LEGACY_AIR_GAP_CONFIG_FILENAME: &str = "air-gap-mode.json";

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct AirGapDiskConfig {
    enabled: bool,
    #[serde(default)]
    updated_at_ms: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AirGapStatus {
    pub enabled: bool,
    pub locked_by_env: bool,
    pub corrupt_config_fail_closed: bool,
    pub source: String,
}

#[derive(Debug, Clone)]
struct AirGapState {
    enabled: bool,
    locked_by_env: bool,
    corrupt_config_fail_closed: bool,
    source: String,
    config_path: Option<PathBuf>,
}

static AIR_GAP_STATE: OnceLock<RwLock<AirGapState>> = OnceLock::new();

#[cfg(test)]
thread_local! {
    /// 测试线程私有 `AirGapState` 隔离槽：当测试进入 `ScopedAirGapGuard` 或 `AirGapTestGuard` 时，
    /// 所有 `air_gap::*` 读写与持久化逻辑均在当前线程槽内运行，绝不污染并行执行其它测试的线程。
    static TEST_LOCAL_AIR_GAP_STATE: std::cell::RefCell<Option<AirGapState>> =
        const { std::cell::RefCell::new(None) };
}

#[cfg(test)]
fn enter_test_thread_isolation(enabled: bool) -> Option<AirGapState> {
    TEST_LOCAL_AIR_GAP_STATE.with(|cell| {
        let mut slot = cell.borrow_mut();
        let prev = slot.clone();
        *slot = Some(AirGapState {
            enabled,
            locked_by_env: false,
            corrupt_config_fail_closed: false,
            source: if enabled {
                "scoped:enabled".to_string()
            } else {
                "scoped:disabled".to_string()
            },
            config_path: None,
        });
        prev
    })
}

#[cfg(test)]
fn restore_test_thread_isolation(prev: Option<AirGapState>) {
    TEST_LOCAL_AIR_GAP_STATE.with(|cell| {
        *cell.borrow_mut() = prev;
    });
}

fn with_air_gap_state_read<R>(f: impl FnOnce(&AirGapState) -> R) -> R {
    #[cfg(test)]
    {
        let mut f_opt = Some(f);
        let local_res = TEST_LOCAL_AIR_GAP_STATE.with(|cell| {
            let borrow = cell.borrow();
            borrow
                .as_ref()
                .map(|st| f_opt.take().expect("closure once")(st))
        });
        if let Some(val) = local_res {
            return val;
        }
        let f_rem = f_opt.take().expect("closure once");
        return f_rem(&state_lock().read().unwrap_or_else(|e| e.into_inner()));
    }
    #[cfg(not(test))]
    {
        f(&state_lock().read().unwrap_or_else(|e| e.into_inner()))
    }
}

fn with_air_gap_state_write<R>(f: impl FnOnce(&mut AirGapState) -> R) -> R {
    #[cfg(test)]
    {
        let mut f_opt = Some(f);
        let local_res = TEST_LOCAL_AIR_GAP_STATE.with(|cell| {
            let mut borrow = cell.borrow_mut();
            borrow
                .as_mut()
                .map(|st| f_opt.take().expect("closure once")(st))
        });
        if let Some(val) = local_res {
            return val;
        }
        let f_rem = f_opt.take().expect("closure once");
        return f_rem(&mut state_lock().write().unwrap_or_else(|e| e.into_inner()));
    }
    #[cfg(not(test))]
    {
        f(&mut state_lock().write().unwrap_or_else(|e| e.into_inner()))
    }
}

fn parse_env_air_gap() -> Option<(bool, &'static str)> {
    let raw = std::env::var(AIR_GAP_ENV_VAR).ok()?;
    let trimmed = raw.trim().to_ascii_lowercase();
    if trimmed.is_empty() {
        return None;
    }
    match trimmed.as_str() {
        "1" | "true" | "yes" | "on" | "strict" => Some((true, "env:enabled")),
        "0" | "false" | "no" | "off" => Some((false, "env:disabled")),
        // Fail-closed: any unrecognized non-empty value enforces air-gap.
        _ => Some((true, "env:invalid-fail-closed")),
    }
}

fn initial_cold_start_state() -> AirGapState {
    if let Some((enabled, source)) = parse_env_air_gap() {
        return AirGapState {
            enabled,
            locked_by_env: enabled,
            corrupt_config_fail_closed: false,
            source: source.to_string(),
            config_path: None,
        };
    }
    AirGapState {
        enabled: false,
        locked_by_env: false,
        corrupt_config_fail_closed: false,
        source: "default".to_string(),
        config_path: None,
    }
}

fn state_lock() -> &'static RwLock<AirGapState> {
    AIR_GAP_STATE.get_or_init(|| RwLock::new(initial_cold_start_state()))
}

fn read_offline_mode_fallback(app_data_dir: &Path) -> Option<bool> {
    let app_state_path = app_data_dir.join("app-state.json");
    let raw = fs::read_to_string(&app_state_path).ok()?;
    let val: serde_json::Value = serde_json::from_str(&raw).ok()?;
    val.get("offlineMode").and_then(|v| v.as_bool())
}

fn read_air_gap_json_fail_closed(path: &Path) -> Option<(bool, bool)> {
    match fs::read_to_string(path) {
        Ok(raw) => match serde_json::from_str::<AirGapDiskConfig>(&raw) {
            Ok(cfg) => Some((cfg.enabled, false)),
            Err(_) => Some((true, true)),
        },
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => None,
        Err(_) => Some((true, true)),
    }
}

/// Reads `<app_data_dir>/air-gap.json` (falling back to legacy `air-gap-mode.json` and
/// `app-state.json::offlineMode`) plus env override without mutating global state.
/// If any config file exists and is corrupt/unreadable, fails closed (`enabled = true`).
pub fn load_air_gap_config_fail_closed(app_data_dir: &Path) -> AirGapStatus {
    let cfg_path = app_data_dir.join(AIR_GAP_CONFIG_FILENAME);
    let legacy_path = app_data_dir.join(LEGACY_AIR_GAP_CONFIG_FILENAME);
    let env_override = parse_env_air_gap();

    let (disk_enabled, corrupt) = if let Some(primary) = read_air_gap_json_fail_closed(&cfg_path) {
        primary
    } else if let Some(legacy) = read_air_gap_json_fail_closed(&legacy_path) {
        legacy
    } else {
        (
            read_offline_mode_fallback(app_data_dir).unwrap_or(false),
            false,
        )
    };

    let (enabled, locked_by_env, source) = match env_override {
        Some((true, src)) => (true, true, src.to_string()),
        Some((false, src)) if !corrupt => (disk_enabled, false, format!("{src}+disk")),
        _ if corrupt => (true, false, "disk:corrupt-fail-closed".to_string()),
        _ if disk_enabled => (true, false, "disk:enabled".to_string()),
        _ => (false, false, "default".to_string()),
    };

    AirGapStatus {
        enabled,
        locked_by_env,
        corrupt_config_fail_closed: corrupt,
        source,
    }
}

/// Initializes cold-start `AIR_GAP_MODE` from `<app_data_dir>/air-gap.json` (and legacy fallbacks).
/// If config exists but cannot be read or parsed, fails closed (`enabled = true`).
pub fn init_from_app_data_dir(app_data_dir: &Path) -> AirGapStatus {
    let cfg_path = app_data_dir.join(AIR_GAP_CONFIG_FILENAME);
    let resolved = load_air_gap_config_fail_closed(app_data_dir);

    with_air_gap_state_write(|guard| {
        guard.enabled = resolved.enabled;
        guard.locked_by_env = resolved.locked_by_env;
        guard.corrupt_config_fail_closed = resolved.corrupt_config_fail_closed;
        guard.source = resolved.source.clone();
        guard.config_path = Some(cfg_path);
        if resolved.enabled {
            sync_runtime_proxy_for_air_gap(true, Some(app_data_dir));
        }
    });

    if resolved.enabled {
        abort_active_egress_transports();
    }
    resolved
}

/// Returns current process-wide Air-Gap status snapshot.
pub fn current_status() -> AirGapStatus {
    with_air_gap_state_read(|guard| AirGapStatus {
        enabled: guard.enabled,
        locked_by_env: guard.locked_by_env,
        corrupt_config_fail_closed: guard.corrupt_config_fail_closed,
        source: guard.source.clone(),
    })
}

/// Fast-path boolean probe used by every Rust egress guard.
pub fn is_air_gap_enabled() -> bool {
    with_air_gap_state_read(|guard| guard.enabled)
}

fn abort_active_egress_transports() {
    crate::commands::safe_http::abort_all_active_requests();
    crate::mcp_remote_sse::close_all_legacy_sse_streams("[SEC-AIRGAP] Air-Gap mode enabled");
    crate::mcp_remote_http::clear_remote_credential_cache();
}

/// Synchronizes the process-internal `RuntimeProxyState` with Air-Gap transitions:
/// - When Air-Gap is enabled, clears `RuntimeProxyState` (without mutating OS env vars)
///   so outbound HTTP builders cannot route traffic through any external proxy.
/// - When Air-Gap is disabled, reloads the persisted `proxyConfig` from
///   `<app_data_dir>/app-state.json` so user proxy settings are restored automatically.
fn sync_runtime_proxy_for_air_gap(enabled: bool, app_data_dir: Option<&Path>) {
    if enabled {
        crate::proxy::apply_proxy_env(&crate::proxy::ProxyConfig::default());
        return;
    }
    let resolved_dir = app_data_dir
        .map(Path::to_path_buf)
        .or_else(|| crate::fs_scope::get_app_dirs().and_then(|d| d.app_data_dir));
    if let Some(dir) = resolved_dir {
        let store_path = dir.join("app-state.json");
        match crate::proxy::apply_proxy_env_from_store(&store_path) {
            Ok(summary) => {
                log::info!(
                    "[air_gap] restored runtime proxy from {}: {summary}",
                    store_path.display()
                );
            }
            Err(err) => {
                log::warn!(
                    "[air_gap] failed to restore runtime proxy from {}: {err}",
                    store_path.display()
                );
            }
        }
    }
}

/// Test-only helper to clear the configured `air-gap.json` path between isolated tests.
#[cfg(test)]
pub(crate) fn reset_config_path_for_test() {
    with_air_gap_state_write(|guard| {
        guard.config_path = None;
    });
}

/// Updates Air-Gap mode and persists atomically to `<app_data_dir>/air-gap.json` when configured.
/// Refuses to disable when locked on by `NIKO_BUDDY_AIR_GAP`.
pub fn set_air_gap_mode(enabled: bool) -> Result<AirGapStatus, String> {
    let status = with_air_gap_state_write(|guard| -> Result<AirGapStatus, String> {
        if !enabled && guard.locked_by_env {
            return Err(
                "AIR_GAP_LOCKED_BY_ENV: cannot disable AIR_GAP_MODE while NIKO_BUDDY_AIR_GAP is active"
                    .to_string(),
            );
        }
        if let Some(ref cfg_path) = guard.config_path {
            if let Some(parent) = cfg_path.parent() {
                fs::create_dir_all(parent)
                    .map_err(|e| format!("AIR_GAP_PERSIST_ERROR: create dir failed: {e}"))?;
            }
            let disk = AirGapDiskConfig {
                enabled,
                updated_at_ms: chrono::Utc::now().timestamp_millis(),
            };
            let payload = serde_json::to_string_pretty(&disk)
                .map_err(|e| format!("AIR_GAP_SERIALIZE_ERROR: {e}"))?;
            let tmp_path = cfg_path.with_extension("json.tmp");
            {
                use std::io::Write as _;
                let mut f = fs::File::create(&tmp_path)
                    .map_err(|e| format!("AIR_GAP_PERSIST_ERROR: create tmp failed: {e}"))?;
                f.write_all(payload.as_bytes())
                    .map_err(|e| format!("AIR_GAP_PERSIST_ERROR: write tmp failed: {e}"))?;
                f.sync_all()
                    .map_err(|e| format!("AIR_GAP_PERSIST_ERROR: sync tmp failed: {e}"))?;
            }
            let _ = crate::mcp_server::acl::restrict_file_to_current_user(&tmp_path);
            fs::rename(&tmp_path, cfg_path)
                .map_err(|e| format!("AIR_GAP_PERSIST_ERROR: atomic rename failed: {e}"))?;
        }
        guard.enabled = enabled;
        guard.corrupt_config_fail_closed = false;
        guard.source = if enabled {
            "runtime:enabled".to_string()
        } else {
            "runtime:disabled".to_string()
        };
        let app_data_dir = guard
            .config_path
            .as_deref()
            .and_then(Path::parent)
            .map(Path::to_path_buf);
        // STD-B-001: 在 AIR_GAP_STATE 写锁保护内原子同步 RuntimeProxyState，消除并发切换时的状态漂移。
        // proxy::apply_proxy_env* 与 fs_scope::get_app_dirs 均不访问 AIR_GAP_STATE，无递归死锁风险。
        sync_runtime_proxy_for_air_gap(guard.enabled, app_data_dir.as_deref());
        Ok(AirGapStatus {
            enabled: guard.enabled,
            locked_by_env: guard.locked_by_env,
            corrupt_config_fail_closed: false,
            source: guard.source.clone(),
        })
    })?;

    if status.enabled {
        abort_active_egress_transports();
    }
    Ok(status)
}

/// Returns `true` ONLY for explicit local loopback HTTP/HTTPS/WS URLs (`127.0.0.1`, `localhost`, `[::1]`).
pub fn is_loopback_url(raw_url: &str) -> bool {
    let Ok(parsed) = Url::parse(raw_url.trim()) else {
        return false;
    };
    if !matches!(parsed.scheme(), "http" | "https" | "ws" | "wss") {
        return false;
    }
    let Some(raw_host) = parsed.host_str() else {
        return false;
    };
    let host = raw_host.trim().trim_end_matches('.').to_ascii_lowercase();
    if host == "localhost" {
        return true;
    }
    if let Ok(v4) = host.parse::<Ipv4Addr>() {
        return v4.is_loopback();
    }
    let stripped = host
        .strip_prefix('[')
        .and_then(|s| s.strip_suffix(']'))
        .unwrap_or(&host);
    if let Ok(v6) = stripped.parse::<Ipv6Addr>() {
        return v6.is_loopback();
    }
    false
}

/// Returns `true` only when `ip` is strictly loopback (`127.0.0.0/8` or `::1`).
pub fn is_loopback_ip(ip: IpAddr) -> bool {
    ip.is_loopback()
}

/// Enforces Air-Gap egress policy for any outbound URL across HTTP, web fetch, remote MCP, sync, etc.
pub fn assert_egress_allowed(raw_url: &str, surface: &str) -> Result<(), String> {
    if !crate::commands::safe_http::is_air_gap_mode_enabled() {
        return Ok(());
    }
    if is_loopback_url(raw_url) {
        return Ok(());
    }
    let safe = crate::proxy::redact_url(raw_url);
    Err(format!(
        "[SEC-AIRGAP] AIR_GAP_EGRESS_BLOCKED: outbound {surface} request to non-loopback target '{safe}' is blocked in AIR_GAP_MODE"
    ))
}

/// Enforces Air-Gap policy for resolved socket addresses (prevents DNS rebinding out of loopback).
pub fn assert_resolved_addrs_allowed(
    addrs: &[std::net::SocketAddr],
    surface: &str,
) -> Result<(), String> {
    if !crate::commands::safe_http::is_air_gap_mode_enabled() {
        return Ok(());
    }
    if addrs.is_empty() || addrs.iter().any(|a| !is_loopback_ip(a.ip())) {
        return Err(format!(
            "[SEC-AIRGAP] AIR_GAP_EGRESS_BLOCKED: resolved address for {surface} leaves loopback boundary in AIR_GAP_MODE"
        ));
    }
    Ok(())
}

/// Enforces Air-Gap policy for cloud-backed external CLI agents (Claude/Codex/Cursor/Antigravity).
pub fn assert_cloud_cli_allowed(cli_name: &str) -> Result<(), String> {
    if !crate::commands::safe_http::is_air_gap_mode_enabled() {
        return Ok(());
    }
    Err(format!(
        "[SEC-AIRGAP] AIR_GAP_CLOUD_CLI_BLOCKED: cloud CLI '{cli_name}' is disabled in physical AIR_GAP_MODE"
    ))
}

/// Enforces Air-Gap policy for OTA updater checks and downloads.
pub fn assert_updater_allowed() -> Result<(), String> {
    if !crate::commands::safe_http::is_air_gap_mode_enabled() {
        return Ok(());
    }
    Err(
        "[SEC-AIRGAP] AIR_GAP_UPDATER_BLOCKED: updater egress is disabled in physical AIR_GAP_MODE"
            .to_string(),
    )
}

/// Test-only helper to deterministically toggle Air-Gap mode without mutating disk.
#[cfg(any(test, feature = "mcp-test"))]
pub fn set_air_gap_for_tests(enabled: bool) {
    with_air_gap_state_write(|guard| {
        guard.enabled = enabled;
        guard.locked_by_env = false;
        guard.corrupt_config_fail_closed = false;
        guard.source = if enabled {
            "test:enabled".to_string()
        } else {
            "test:disabled".to_string()
        };
    });
}

/// RAII guard that restores prior Air-Gap state on drop.
pub struct ScopedAirGapGuard {
    #[cfg(test)]
    previous_local: Option<AirGapState>,
    #[cfg(not(test))]
    previous: AirGapState,
}

impl ScopedAirGapGuard {
    pub fn enter(enabled: bool) -> Self {
        #[cfg(test)]
        {
            Self {
                previous_local: enter_test_thread_isolation(enabled),
            }
        }
        #[cfg(not(test))]
        {
            let mut guard = state_lock().write().unwrap_or_else(|e| e.into_inner());
            let previous = guard.clone();
            guard.enabled = enabled;
            guard.locked_by_env = false;
            guard.corrupt_config_fail_closed = false;
            guard.source = if enabled {
                "scoped:enabled".to_string()
            } else {
                "scoped:disabled".to_string()
            };
            Self { previous }
        }
    }
}

impl Drop for ScopedAirGapGuard {
    fn drop(&mut self) {
        #[cfg(test)]
        {
            restore_test_thread_isolation(self.previous_local.take());
        }
        #[cfg(not(test))]
        {
            let mut guard = state_lock().write().unwrap_or_else(|e| e.into_inner());
            *guard = self.previous.clone();
        }
    }
}

#[tauri::command]
pub async fn air_gap_get_status() -> Result<AirGapStatus, String> {
    crate::panic_guard::run_guarded_async("air_gap_get_status", async move { Ok(current_status()) })
        .await
}

/// Shared IPC entry helper for toggling Air-Gap mode (app-lock check, persisted state update,
/// active egress abort, and `RuntimeProxyState` clear/restore).
pub(crate) async fn apply_air_gap_mode_ipc(enabled: bool) -> Result<AirGapStatus, String> {
    crate::app_lock::require_unlocked_async().await?;
    set_air_gap_mode(enabled)
}

#[tauri::command]
pub async fn air_gap_set_mode(enabled: bool) -> Result<AirGapStatus, String> {
    crate::panic_guard::run_guarded_async("air_gap_set_mode", async move {
        apply_air_gap_mode_ipc(enabled).await
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::TempDir;

    #[test]
    fn corrupt_air_gap_config_fails_closed_and_loopback_only_allowed() {
        let _lock = crate::tauri_test_harness::global_test_serial();
        let _restore = ScopedAirGapGuard::enter(false);

        let tmp = TempDir::new().expect("tempdir");
        fs::write(tmp.path().join(AIR_GAP_CONFIG_FILENAME), "{corrupt-json").unwrap();
        let status = init_from_app_data_dir(tmp.path());
        assert!(status.enabled, "corrupt air-gap.json must fail closed");
        assert!(status.corrupt_config_fail_closed);

        // Non-loopback URLs blocked
        assert!(
            assert_egress_allowed("https://api.openai.com/v1/chat/completions", "http").is_err()
        );
        assert!(assert_egress_allowed("http://192.168.1.50:11434/api/chat", "http").is_err());
        assert!(assert_egress_allowed("https://169.254.169.254/latest/meta-data", "http").is_err());
        assert!(assert_cloud_cli_allowed("claude").is_err());
        assert!(assert_updater_allowed().is_err());

        // Strict loopback allowed for local Ollama / LM Studio / local MCP
        assert!(assert_egress_allowed("http://127.0.0.1:11434/api/chat", "http").is_ok());
        assert!(assert_egress_allowed("http://localhost:1234/v1/models", "http").is_ok());
        assert!(assert_egress_allowed("http://[::1]:11434/api/tags", "http").is_ok());

        // Toggle off persists cleanly and reloads as disabled
        let off = set_air_gap_mode(false).expect("disable air-gap");
        assert!(!off.enabled);
        let reloaded = init_from_app_data_dir(tmp.path());
        assert!(!reloaded.enabled);
        assert!(!reloaded.corrupt_config_fail_closed);

        // Legacy air-gap-mode.json fallback also respected & corrupt fails closed
        let tmp_legacy = TempDir::new().unwrap();
        fs::write(
            tmp_legacy.path().join(LEGACY_AIR_GAP_CONFIG_FILENAME),
            r#"{"enabled":true}"#,
        )
        .unwrap();
        assert!(load_air_gap_config_fail_closed(tmp_legacy.path()).enabled);
        fs::write(
            tmp_legacy.path().join(LEGACY_AIR_GAP_CONFIG_FILENAME),
            "{broken",
        )
        .unwrap();
        assert!(load_air_gap_config_fail_closed(tmp_legacy.path()).corrupt_config_fail_closed);
    }

    #[tokio::test]
    async fn air_gap_env_override_resolved_addrs_and_ipc_commands_fail_closed() {
        let _lock = crate::tauri_test_harness::global_test_serial_async().await;
        crate::app_lock::__set_unlocked_for_test(true);
        let _restore = ScopedAirGapGuard::enter(false);

        let prev = std::env::var(AIR_GAP_ENV_VAR).ok();
        std::env::set_var(AIR_GAP_ENV_VAR, "strict");
        assert_eq!(parse_env_air_gap(), Some((true, "env:enabled")));
        let tmp = TempDir::new().unwrap();
        let env_st = init_from_app_data_dir(tmp.path());
        assert!(env_st.enabled && env_st.locked_by_env);
        assert!(set_air_gap_mode(false).is_err());
        // Regression #136.1: safe_http::set_air_gap_mode_with_handle must NOT bypass NIKO_BUDDY_AIR_GAP lock
        let safe_http_err = crate::commands::safe_http::set_air_gap_mode_with_handle(
            None::<&tauri::AppHandle>,
            false,
        )
        .await
        .expect_err("safe_http set_air_gap_mode must respect locked_by_env");
        assert!(
            safe_http_err.contains("AIR_GAP_LOCKED_BY_ENV"),
            "unexpected err: {safe_http_err}"
        );
        assert!(is_air_gap_enabled());

        std::env::set_var(AIR_GAP_ENV_VAR, "off");
        assert_eq!(parse_env_air_gap(), Some((false, "env:disabled")));
        std::env::set_var(AIR_GAP_ENV_VAR, "unexpected-token");
        assert_eq!(parse_env_air_gap(), Some((true, "env:invalid-fail-closed")));
        if let Some(v) = prev {
            std::env::set_var(AIR_GAP_ENV_VAR, v);
        } else {
            std::env::remove_var(AIR_GAP_ENV_VAR);
        }

        // Test assert_resolved_addrs_allowed + IPC wrappers
        let _active = ScopedAirGapGuard::enter(true);
        let pub_addr: std::net::SocketAddr = "8.8.8.8:443".parse().unwrap();
        let lo_addr: std::net::SocketAddr = "127.0.0.1:11434".parse().unwrap();
        assert!(assert_resolved_addrs_allowed(&[pub_addr], "unit").is_err());
        assert!(assert_resolved_addrs_allowed(&[lo_addr], "unit").is_ok());

        let ipc_st = air_gap_get_status().await.unwrap();
        assert!(ipc_st.enabled);
        let ipc_off = air_gap_set_mode(false).await.unwrap();
        assert!(!ipc_off.enabled);
        crate::app_lock::__set_unlocked_for_test(false);
    }

    #[tokio::test]
    async fn std001_air_gap_toggle_clears_and_restores_persisted_proxy_config() {
        struct ProxyStateResetGuard;
        impl Drop for ProxyStateResetGuard {
            fn drop(&mut self) {
                crate::proxy::reset_runtime_proxy_state_for_tests();
                crate::app_lock::__set_unlocked_for_test(false);
            }
        }

        let _lock = crate::tauri_test_harness::global_test_serial_async().await;
        let _proxy_reset = ProxyStateResetGuard;
        crate::app_lock::__set_unlocked_for_test(true);
        let _restore = ScopedAirGapGuard::enter(false);

        let tmp = TempDir::new().expect("tempdir");
        let store_path = tmp.path().join("app-state.json");
        fs::write(
            &store_path,
            r#"{"proxyConfig":{"enabled":true,"url":"http://127.0.0.1:7890","bypassLocal":true}}"#,
        )
        .expect("write app-state.json");

        // Startup: load persisted proxy config and initialize Air-Gap from same app_data_dir.
        let init_summary =
            crate::proxy::apply_proxy_env_from_store(&store_path).expect("load proxy store");
        assert!(init_summary.starts_with("enabled"), "got: {init_summary}");
        let init_st = init_from_app_data_dir(tmp.path());
        assert!(!init_st.enabled);
        assert_eq!(
            crate::proxy::effective_proxy_for_scheme("https").as_deref(),
            Some("http://127.0.0.1:7890")
        );

        // Round-trip 1 via air_gap_set_mode: enabling clears RuntimeProxyState; disabling restores it.
        let on = air_gap_set_mode(true).await.expect("enable air-gap");
        assert!(on.enabled);
        assert_eq!(crate::proxy::effective_proxy_for_scheme("https"), None);
        assert_eq!(crate::proxy::effective_proxy_for_scheme("http"), None);

        let off = air_gap_set_mode(false).await.expect("disable air-gap");
        assert!(!off.enabled);
        assert_eq!(
            crate::proxy::effective_proxy_for_scheme("https").as_deref(),
            Some("http://127.0.0.1:7890")
        );
        assert_eq!(
            crate::proxy::effective_proxy_for_scheme("http").as_deref(),
            Some("http://127.0.0.1:7890")
        );

        // Round-trip 2 via safe_http::set_air_gap_mode_with_handle uses the same unified helper.
        assert!(
            crate::commands::safe_http::set_air_gap_mode_with_handle(
                None::<&tauri::AppHandle>,
                true,
            )
            .await
            .expect("enable via safe_http")
        );
        assert_eq!(crate::proxy::effective_proxy_for_scheme("https"), None);

        assert!(
            !crate::commands::safe_http::set_air_gap_mode_with_handle(
                None::<&tauri::AppHandle>,
                false,
            )
            .await
            .expect("disable via safe_http")
        );
        assert_eq!(
            crate::proxy::effective_proxy_for_scheme("https").as_deref(),
            Some("http://127.0.0.1:7890")
        );
    }

    #[test]
    fn std_b_001_concurrent_set_air_gap_mode_keeps_proxy_state_consistent_without_deadlock() {
        struct GlobalStateGuard {
            prev: AirGapState,
        }
        impl Drop for GlobalStateGuard {
            fn drop(&mut self) {
                let mut guard = state_lock().write().unwrap_or_else(|e| e.into_inner());
                *guard = self.prev.clone();
                drop(guard);
                crate::proxy::reset_runtime_proxy_state_for_tests();
            }
        }

        let _lock = crate::tauri_test_harness::global_test_serial();
        let prev = state_lock().read().unwrap_or_else(|e| e.into_inner()).clone();
        let _restore = GlobalStateGuard { prev };

        let tmp = TempDir::new().expect("tempdir");
        let store_path = tmp.path().join("app-state.json");
        fs::write(
            &store_path,
            r#"{"proxyConfig":{"enabled":true,"url":"http://127.0.0.1:7890","bypassLocal":true}}"#,
        )
        .expect("write app-state.json");
        let _ = crate::proxy::apply_proxy_env_from_store(&store_path).expect("seed proxy");
        let _ = init_from_app_data_dir(tmp.path());

        let barrier = std::sync::Arc::new(std::sync::Barrier::new(4));
        let handles: Vec<_> = (0..4)
            .map(|tid| {
                let b = std::sync::Arc::clone(&barrier);
                std::thread::spawn(move || {
                    b.wait();
                    for iter in 0..16 {
                        let enable = (tid + iter) % 2 == 0;
                        let st = set_air_gap_mode(enable).expect("set_air_gap_mode must succeed");
                        assert_eq!(st.enabled, enable);
                    }
                })
            })
            .collect();
        for h in handles {
            h.join().expect("worker thread must not panic or deadlock");
        }

        let final_enabled = is_air_gap_enabled();
        let final_proxy = crate::proxy::effective_proxy_for_scheme("https");
        if final_enabled {
            assert_eq!(
                final_proxy, None,
                "air-gap enabled must never retain a runtime proxy"
            );
        } else {
            assert_eq!(
                final_proxy.as_deref(),
                Some("http://127.0.0.1:7890"),
                "air-gap disabled must always restore persisted runtime proxy"
            );
        }
    }
}
