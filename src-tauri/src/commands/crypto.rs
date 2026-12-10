// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

//! Cryptographic utility commands exposed via Tauri IPC.
//!
//! The primary purpose of this module is to provide a stable, device-bound
//! fingerprint that the frontend can use to derive AES-256 keys for
//! encrypting sensitive data (e.g. stored API keys).
//!
//! The same fingerprint also backs the device binding of `commands::secret_store`
//! (C-011 credential landing zone): the OS keyring account is namespaced by the
//! fingerprint prefix so an entry written on one machine is invisible on another.
//!
//! ## Security Contract & Read-Only Legacy Boundary
//! - [`get_device_fingerprint`] is strictly a **legacy decryption compatibility / Web fallback
//!   machine-binding identifier** retained so existing `enc::v1::` records remain readable during
//!   migration or when the OS credential vault is unavailable (e.g., Web build).
//! - Its derivation formula (`qmai::{hostname}::{username}::{os_id}::device-key-v1`)
//!   is low-entropy by design and **must not** be used for primary desktop secret storage
//!   or standalone password/passphrase hashing.
//! - Primary desktop credential storage MUST use the OS keyring (`credential_vault`), and
//!   app-lock passphrase verification must use the salted PBKDF2-HMAC-SHA256 v2 scheme in `app_lock`.

use sha2::{Digest, Sha256};
use std::fs::OpenOptions;
use std::io::{ErrorKind, Write};
use std::path::Path;
use std::sync::OnceLock;
use tauri::Manager;
use uuid::Uuid;

const INSTALL_SALT_FILE_NAME: &str = ".device-salt-v2";

fn generate_install_salt_hex() -> String {
    let mut raw = [0u8; 32];
    raw[..16].copy_from_slice(Uuid::new_v4().as_bytes());
    raw[16..].copy_from_slice(Uuid::new_v4().as_bytes());
    raw.iter().map(|b| format!("{b:02x}")).collect()
}

fn validate_salt_hex(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.len() < 64 || !trimmed.chars().all(|c| c.is_ascii_hexdigit()) {
        return Err("安装密钥盐值格式损坏（至少需要 64 个十六进制字符）".to_string());
    }
    Ok(trimmed.to_ascii_lowercase())
}

fn load_or_create_install_salt(app_data_dir: &Path) -> Result<String, String> {
    std::fs::create_dir_all(app_data_dir).map_err(|e| format!("创建应用数据目录失败: {e}"))?;
    let salt_path = app_data_dir.join(INSTALL_SALT_FILE_NAME);
    match std::fs::read_to_string(&salt_path) {
        Ok(existing) => return validate_salt_hex(&existing),
        Err(err) if err.kind() == ErrorKind::NotFound => {}
        Err(err) => return Err(format!("读取安装密钥盐值失败: {err}")),
    }

    let generated = generate_install_salt_hex();
    let mut opts = OpenOptions::new();
    opts.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }
    match opts.open(&salt_path) {
        Ok(mut file) => {
            file.write_all(generated.as_bytes())
                .map_err(|e| format!("写入安装密钥盐值失败: {e}"))?;
            file.sync_all()
                .map_err(|e| format!("落盘安装密钥盐值失败: {e}"))?;
            drop(file);
            crate::mcp_server::acl::restrict_file_to_current_user(&salt_path)?;
            Ok(generated)
        }
        Err(err) if err.kind() == ErrorKind::AlreadyExists => {
            let existing = std::fs::read_to_string(&salt_path)
                .map_err(|e| format!("读取并发创建的安装密钥盐值失败: {e}"))?;
            validate_salt_hex(&existing)
        }
        Err(err) => Err(format!("创建安装密钥盐值文件失败: {err}")),
    }
}

/// Derive 64-hex-char v2 key material from legacy device fingerprint + per-install 256-bit salt.
pub(crate) fn get_device_key_material_v2_in_dir(app_data_dir: &Path) -> Result<String, String> {
    let salt_hex = load_or_create_install_salt(app_data_dir)?;
    let fp = get_device_fingerprint();
    let raw = format!("qmai::v2::{fp}::{salt_hex}");
    let digest = Sha256::digest(raw.as_bytes());
    Ok(digest.iter().map(|b| format!("{b:02x}")).collect())
}

// ── Internal helpers ───────────────────────────────────────────────────────

fn non_empty_trimmed(raw: Option<String>) -> Option<String> {
    raw.and_then(|value| {
        let trimmed = value.trim();
        if trimmed.is_empty() {
            None
        } else {
            Some(trimmed.to_string())
        }
    })
}

fn run_quiet_command_stdout(program: &str, args: &[&str]) -> Option<String> {
    let mut cmd = std::process::Command::new(program);
    cmd.args(args)
        .stdin(std::process::Stdio::null())
        .stderr(std::process::Stdio::null());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    let output = cmd.output().ok()?;
    if !output.status.success() {
        return None;
    }
    let stdout = String::from_utf8(output.stdout).ok()?;
    let first_line = stdout.lines().next()?.trim();
    if first_line.is_empty() {
        None
    } else {
        Some(first_line.to_string())
    }
}

#[cfg(unix)]
fn read_first_non_comment_line(path: &Path) -> Option<String> {
    let raw = std::fs::read_to_string(path).ok()?;
    raw.lines()
        .map(str::trim)
        .find(|line| !line.is_empty() && !line.starts_with('#'))
        .map(ToString::to_string)
}

fn normalize_os_username(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    let account = trimmed.rsplit('\\').next().unwrap_or(trimmed).trim();
    if account.is_empty() {
        None
    } else {
        Some(account.to_string())
    }
}

fn username_from_home_dir(home: &str) -> Option<String> {
    let trimmed = home.trim().trim_end_matches(['/', '\\']);
    if trimmed.is_empty() {
        return None;
    }
    let segment = trimmed
        .rsplit(['/', '\\'])
        .next()
        .map(str::trim)
        .unwrap_or_default();
    if segment.is_empty()
        || segment == "."
        || segment == ".."
        || segment.ends_with(':')
        || segment.eq_ignore_ascii_case("users")
        || segment.eq_ignore_ascii_case("home")
    {
        return None;
    }
    Some(segment.to_string())
}

fn probe_os_hostname_once() -> Option<String> {
    static OS_HOSTNAME: OnceLock<Option<String>> = OnceLock::new();
    OS_HOSTNAME
        .get_or_init(|| {
            #[cfg(unix)]
            {
                for path in ["/proc/sys/kernel/hostname", "/etc/hostname"] {
                    if let Some(host) = read_first_non_comment_line(Path::new(path)) {
                        return Some(host);
                    }
                }
            }
            if let Some(host) = run_quiet_command_stdout("hostname", &[]) {
                return Some(host);
            }
            #[cfg(windows)]
            {
                if let Some(domain) = non_empty_trimmed(std::env::var("USERDOMAIN").ok()) {
                    return Some(domain);
                }
            }
            None
        })
        .clone()
}

fn probe_os_username_once() -> Option<String> {
    static OS_USERNAME: OnceLock<Option<String>> = OnceLock::new();
    OS_USERNAME
        .get_or_init(|| {
            #[cfg(unix)]
            {
                if let Some(user) = run_quiet_command_stdout("id", &["-un"]) {
                    return normalize_os_username(&user);
                }
            }
            #[cfg(windows)]
            {
                if let Some(user) = run_quiet_command_stdout("whoami", &[]) {
                    return normalize_os_username(&user);
                }
            }
            None
        })
        .clone()
}

fn resolve_hostname_with<E, F>(env_get: E, os_fallback: F) -> String
where
    E: Fn(&str) -> Option<String>,
    F: FnOnce() -> Option<String>,
{
    non_empty_trimmed(env_get("COMPUTERNAME"))
        .or_else(|| non_empty_trimmed(env_get("HOSTNAME")))
        .or_else(|| non_empty_trimmed(os_fallback()))
        .unwrap_or_else(|| "unknown-host".to_string())
}

fn resolve_username_with<E, F>(env_get: E, os_fallback: F) -> String
where
    E: Fn(&str) -> Option<String>,
    F: FnOnce() -> Option<String>,
{
    non_empty_trimmed(env_get("USERNAME"))
        .or_else(|| non_empty_trimmed(env_get("USER")))
        .or_else(|| non_empty_trimmed(env_get("LOGNAME")))
        .or_else(|| {
            non_empty_trimmed(env_get("HOME"))
                .or_else(|| non_empty_trimmed(env_get("USERPROFILE")))
                .and_then(|home| username_from_home_dir(&home))
        })
        .or_else(|| non_empty_trimmed(os_fallback()))
        .unwrap_or_else(|| "unknown-user".to_string())
}

fn resolve_device_hostname() -> String {
    resolve_hostname_with(|key| std::env::var(key).ok(), probe_os_hostname_once)
}

fn resolve_device_username() -> String {
    resolve_username_with(|key| std::env::var(key).ok(), probe_os_username_once)
}

pub(crate) fn device_fingerprint_from_parts(hostname: &str, username: &str, os_id: &str) -> String {
    // Domain-separated format: namespace::host::user::os::version-tag
    let raw = format!("qmai::{hostname}::{username}::{os_id}::device-key-v1");

    let mut hasher = Sha256::new();
    hasher.update(raw.as_bytes());
    let digest = hasher.finalize();

    digest.iter().map(|b| format!("{b:02x}")).collect()
}

/// Legacy env-only fingerprint formula retained solely so `secret_store` can transparently
/// read/delete keyring entries created before DEF-W2-055 under GUI sessions lacking `HOSTNAME`/`USER`.
pub(crate) fn legacy_env_device_fingerprint() -> String {
    let hostname = std::env::var("COMPUTERNAME")
        .or_else(|_| std::env::var("HOSTNAME"))
        .unwrap_or_else(|_| "unknown-host".to_string());
    let username = std::env::var("USERNAME")
        .or_else(|_| std::env::var("USER"))
        .unwrap_or_else(|_| "unknown-user".to_string());
    device_fingerprint_from_parts(&hostname, &username, std::env::consts::OS)
}

/// Build a deterministic, device-bound fingerprint string.
///
/// The fingerprint is derived from:
/// * Host name (`COMPUTERNAME` / `HOSTNAME`, falling back to OS hostname probes in GUI sessions)
/// * Current user name (`USERNAME` / `USER`, falling back to `LOGNAME` / `HOME` / OS user probes)
/// * Operating system identifier (`std::env::consts::OS`)
///
/// The raw material is hashed with SHA-256 to produce a 32-byte (64-hex-char)
/// value suitable for use as AES-256 key material.
///
/// Shared with `commands::secret_store` for keyring account device binding.
pub(crate) fn get_device_fingerprint() -> String {
    let hostname = resolve_device_hostname();
    let username = resolve_device_username();
    device_fingerprint_from_parts(&hostname, &username, std::env::consts::OS)
}

// ── Tauri commands ─────────────────────────────────────────────────────────

/// Return the 64-character hex-encoded legacy device fingerprint.
///
/// Read-only legacy decryption compatibility / Web fallback boundary only: desktop primary API
/// key storage uses `credential_vault`, and app-lock uses `app_lock` v2 PBKDF2-HMAC-SHA256.
#[tauri::command]
pub async fn get_device_fingerprint_cmd() -> Result<String, String> {
    crate::panic_guard::run_guarded_async("get_device_fingerprint_cmd", async move {
        crate::app_lock::require_unlocked_async().await?;
        tokio::task::spawn_blocking(move || {
            crate::panic_guard::run_guarded("get_device_fingerprint_cmd", || {
                Ok(get_device_fingerprint())
            })
        })
        .await
        .map_err(|e| format!("获取设备指纹任务失败: {e}"))?
    })
    .await
}

/// Return 64-hex-char device + per-install 256-bit CSPRNG salt key material (`enc::v2::`).
#[tauri::command]
pub async fn get_device_key_material_v2_cmd(app: tauri::AppHandle) -> Result<String, String> {
    crate::panic_guard::run_guarded_async("get_device_key_material_v2_cmd", async move {
        crate::app_lock::require_unlocked_async().await?;
        let app_data_dir = app
            .path()
            .app_data_dir()
            .map_err(|e| format!("无法获取 app_data_dir: {e}"))?;
        tokio::task::spawn_blocking(move || {
            crate::panic_guard::run_guarded("get_device_key_material_v2_cmd", || {
                get_device_key_material_v2_in_dir(&app_data_dir)
            })
        })
        .await
        .map_err(|e| format!("派生 v2 设备密钥材料任务失败: {e}"))?
    })
    .await
}

// ── Tests ──────────────────────────────────────────────────────────────────

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn fingerprint_is_consistent() {
        let fp1 = get_device_fingerprint();
        let fp2 = get_device_fingerprint();
        assert_eq!(fp1, fp2, "Device fingerprint must be stable across calls");
        assert_eq!(fp1.len(), 64, "Fingerprint must be 64 hex chars (32 bytes)");
    }

    #[test]
    fn fingerprint_is_hex() {
        let fp = get_device_fingerprint();
        assert!(
            fp.chars().all(|c| c.is_ascii_hexdigit()),
            "Fingerprint must contain only ASCII hex digits"
        );
    }

    #[tokio::test]
    async fn cmd_returns_64_hex_and_preserves_legacy_formula() {
        let fp = get_device_fingerprint_cmd()
            .await
            .expect("get_device_fingerprint_cmd should succeed");
        assert_eq!(fp.len(), 64);
        assert!(fp.chars().all(|c| c.is_ascii_hexdigit()));

        let hostname = resolve_device_hostname();
        let username = resolve_device_username();
        let expected = device_fingerprint_from_parts(&hostname, &username, std::env::consts::OS);
        assert_eq!(fp, expected);
    }

    #[test]
    fn def_w2_055_gui_missing_hostname_and_user_matches_terminal_via_os_fallback() {
        let terminal_host = resolve_hostname_with(
            |key| match key {
                "HOSTNAME" => Some("macbook-studio.local".to_string()),
                _ => None,
            },
            || Some("macbook-studio.local".to_string()),
        );
        let terminal_user = resolve_username_with(
            |key| match key {
                "USER" => Some("alice".to_string()),
                _ => None,
            },
            || Some("alice".to_string()),
        );

        let gui_host = resolve_hostname_with(|_| None, || Some("macbook-studio.local".to_string()));
        let gui_user = resolve_username_with(
            |key| match key {
                "HOME" => Some("/Users/alice/".to_string()),
                _ => None,
            },
            || None,
        );

        assert_eq!(gui_host, terminal_host);
        assert_eq!(gui_user, terminal_user);
        assert_ne!(gui_host, "unknown-host");
        assert_ne!(gui_user, "unknown-user");

        let fp_terminal = device_fingerprint_from_parts(&terminal_host, &terminal_user, "macos");
        let fp_gui = device_fingerprint_from_parts(&gui_host, &gui_user, "macos");
        let fp_drifted = device_fingerprint_from_parts("unknown-host", "unknown-user", "macos");
        assert_eq!(fp_gui, fp_terminal);
        assert_ne!(fp_gui, fp_drifted);
    }

    #[test]
    fn def_w2_055_empty_env_and_domain_prefixed_whoami_resolve_cleanly() {
        let host = resolve_hostname_with(
            |key| match key {
                "COMPUTERNAME" => Some("   ".to_string()),
                "HOSTNAME" => Some("".to_string()),
                _ => None,
            },
            || Some("linux-workstation".to_string()),
        );
        assert_eq!(host, "linux-workstation");

        let user_from_logname = resolve_username_with(
            |key| match key {
                "USER" => Some(" ".to_string()),
                "LOGNAME" => Some("bob".to_string()),
                _ => None,
            },
            || None,
        );
        assert_eq!(user_from_logname, "bob");

        assert_eq!(
            normalize_os_username("CORP\\alice\r\n").as_deref(),
            Some("alice")
        );
        assert_eq!(
            username_from_home_dir("/home/carol/").as_deref(),
            Some("carol")
        );
        assert_eq!(username_from_home_dir("/"), None);
        assert_eq!(username_from_home_dir("C:\\Users"), None);
    }

    #[test]
    fn v2_key_material_is_idempotent_and_isolated_per_install() {
        let base = std::env::temp_dir().join(format!("qmai-crypto-v2-{}", Uuid::new_v4()));
        let dir_a = base.join("install-a");
        let dir_b = base.join("install-b");

        let km_a1 = get_device_key_material_v2_in_dir(&dir_a).expect("dir_a first call");
        let km_a2 = get_device_key_material_v2_in_dir(&dir_a).expect("dir_a second call");
        let km_b = get_device_key_material_v2_in_dir(&dir_b).expect("dir_b first call");

        assert_eq!(
            km_a1, km_a2,
            "same install dir must yield identical v2 key material"
        );
        assert_ne!(
            km_a1, km_b,
            "different install dirs must isolate v2 keys via per-install salt"
        );
        assert_ne!(
            km_a1,
            get_device_fingerprint(),
            "v2 key must differ from v1 fingerprint"
        );
        assert_eq!(km_a1.len(), 64);
        assert!(km_a1.chars().all(|c| c.is_ascii_hexdigit()));

        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn v2_key_material_rejects_corrupted_salt_file() {
        let base = std::env::temp_dir().join(format!("qmai-crypto-bad-{}", Uuid::new_v4()));
        std::fs::create_dir_all(&base).unwrap();
        std::fs::write(base.join(INSTALL_SALT_FILE_NAME), "not-valid-hex").unwrap();

        let err = get_device_key_material_v2_in_dir(&base)
            .expect_err("corrupted salt file must fail closed");
        assert!(err.contains("盐值"), "got: {err}");

        let _ = std::fs::remove_dir_all(&base);
    }
}
