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

/// Build a deterministic, device-bound fingerprint string.
///
/// The fingerprint is derived from:
/// * Host name (`COMPUTERNAME` on Windows, `HOSTNAME` on Unix)
/// * Current user name (`USERNAME` on Windows, `USER` on Unix)
/// * Operating system identifier (`std::env::consts::OS`)
///
/// The raw material is hashed with SHA-256 to produce a 32-byte (64-hex-char)
/// value suitable for use as AES-256 key material.
///
/// Shared with `commands::secret_store` for keyring account device binding.
pub(crate) fn get_device_fingerprint() -> String {
    let hostname = std::env::var("COMPUTERNAME")
        .or_else(|_| std::env::var("HOSTNAME"))
        .unwrap_or_else(|_| "unknown-host".to_string());

    let username = std::env::var("USERNAME")
        .or_else(|_| std::env::var("USER"))
        .unwrap_or_else(|_| "unknown-user".to_string());

    let os_id = std::env::consts::OS;

    // Domain-separated format: namespace::host::user::os::version-tag
    let raw = format!("qmai::{hostname}::{username}::{os_id}::device-key-v1");

    let mut hasher = Sha256::new();
    hasher.update(raw.as_bytes());
    let digest = hasher.finalize();

    digest.iter().map(|b| format!("{b:02x}")).collect()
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
        Ok(get_device_fingerprint())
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

        let hostname = std::env::var("COMPUTERNAME")
            .or_else(|_| std::env::var("HOSTNAME"))
            .unwrap_or_else(|_| "unknown-host".to_string());
        let username = std::env::var("USERNAME")
            .or_else(|_| std::env::var("USER"))
            .unwrap_or_else(|_| "unknown-user".to_string());
        let raw = format!(
            "qmai::{hostname}::{username}::{}::device-key-v1",
            std::env::consts::OS
        );
        let expected: String = Sha256::digest(raw.as_bytes())
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect();
        assert_eq!(fp, expected);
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
