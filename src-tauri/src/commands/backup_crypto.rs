// SPDX-License-Identifier: MIT
//! Optional Argon2id + AES-256-GCM authenticated encryption envelope for backup archives.
//! Backported one-way (MIT -> GPL-3.0-only) from niko-buddy-clean (Option C KPI-C2B-02).
//!
//! Envelope layout:
//! - Magic: `NBENC001` (8 bytes)
//! - Header length: `u32` big-endian (4 bytes, max 16 KiB)
//! - Header JSON (`BackupEncryptionHeader`, UTF-8): authenticated as AES-256-GCM AAD together
//!   with magic + length prefix so any header/KDF/salt/nonce/credentials_included tampering fails closed.
//! - Ciphertext + 16-byte GCM authentication tag.
//!
//! Security invariant: `credentials_included` is ALWAYS `false` on export and fail-closed rejected
//! if ever set to `true` on import.

use std::fs::{self, File, OpenOptions};
use std::io::{BufReader, BufWriter, Read, Write};
use std::path::{Path, PathBuf};

use aes_gcm::aead::{Aead, KeyInit, Payload};
use aes_gcm::{Aes256Gcm, Key, Nonce};
use argon2::{Algorithm, Argon2, Params, Version};
use base64::engine::general_purpose::STANDARD as BASE64;
use base64::Engine;
use rand::rngs::OsRng;
use rand::RngCore;
use serde::{Deserialize, Serialize};
use zeroize::Zeroizing;

pub const BACKUP_ENC_MAGIC: &[u8; 8] = b"NBENC001";
const BACKUP_ENC_FORMAT: &str = "niko-backup-enc/1";
const BACKUP_ENC_KDF: &str = "argon2id";
const BACKUP_ENC_CIPHER: &str = "aes-256-gcm";
const MAX_HEADER_BYTES: usize = 16 * 1024;
const MAX_ENCRYPTED_ARCHIVE_BYTES: u64 = 2 * 1024 * 1024 * 1024;
const SALT_LEN: usize = 16;
const NONCE_LEN: usize = 12;
const KEY_LEN: usize = 32;
const GCM_TAG_LEN: usize = 16;
/// #137.4d: 流式分块加密默认块大小（1 MiB），避免 2 GiB 备份整包 `fs::read` 引发 4 GiB 峰值内存。
const STREAM_CHUNK_SIZE: u32 = 1024 * 1024;
const MIN_STREAM_CHUNK_SIZE: u32 = 4 * 1024;
const MAX_STREAM_CHUNK_SIZE: u32 = 16 * 1024 * 1024;

const MIN_ARGON2_M_KIB: u32 = 8_192;
const MAX_ARGON2_M_KIB: u32 = 524_288;
const MIN_ARGON2_T_COST: u32 = 1;
const MAX_ARGON2_T_COST: u32 = 20;
const MIN_ARGON2_P_COST: u32 = 1;
const MAX_ARGON2_P_COST: u32 = 16;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BackupEncryptionHeader {
    pub format: String,
    pub kdf: String,
    pub cipher: String,
    pub credentials_included: bool,
    pub argon2_m_kib: u32,
    pub argon2_t_cost: u32,
    pub argon2_p_cost: u32,
    pub salt_b64: String,
    pub nonce_b64: String,
    /// #137.4d: 存在时表示流式分块加密格式（每块 `[len:u32_be][ct+tag]`）；缺省为旧版整包格式。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub chunk_size: Option<u32>,
}

fn derive_chunk_nonce(
    base_nonce: &[u8; NONCE_LEN],
    chunk_index: u32,
    is_final: bool,
) -> [u8; NONCE_LEN] {
    let mut out = *base_nonce;
    let idx_bytes = chunk_index.to_be_bytes();
    for i in 0..4 {
        out[8 + i] ^= idx_bytes[i];
    }
    if is_final {
        out[7] ^= 0x80;
    }
    out
}

fn build_chunk_aad(header_aad: &[u8], chunk_index: u32, is_final: bool) -> Vec<u8> {
    let mut aad = Vec::with_capacity(header_aad.len() + 5);
    aad.extend_from_slice(header_aad);
    aad.extend_from_slice(&chunk_index.to_be_bytes());
    aad.push(u8::from(is_final));
    aad
}

fn default_argon2_params() -> (u32, u32, u32) {
    // Release builds use OWASP 64 MiB / 3 iterations; debug builds use 16 MiB / 2 iterations
    // so unoptimized test harnesses stay fast while still exercising real memory-hard Argon2id.
    #[cfg(not(debug_assertions))]
    {
        (65_536, 3, 1)
    }
    #[cfg(debug_assertions)]
    {
        (16_384, 2, 1)
    }
}

fn derive_key_argon2id(
    passphrase: &str,
    salt: &[u8],
    m_kib: u32,
    t_cost: u32,
    p_cost: u32,
) -> Result<Zeroizing<[u8; KEY_LEN]>, String> {
    if !(MIN_ARGON2_M_KIB..=MAX_ARGON2_M_KIB).contains(&m_kib)
        || !(MIN_ARGON2_T_COST..=MAX_ARGON2_T_COST).contains(&t_cost)
        || !(MIN_ARGON2_P_COST..=MAX_ARGON2_P_COST).contains(&p_cost)
    {
        return Err(format!(
            "BACKUP_CRYPTO_INVALID_KDF_PARAMS: m={m_kib} t={t_cost} p={p_cost}"
        ));
    }
    let params = Params::new(m_kib, t_cost, p_cost, Some(KEY_LEN))
        .map_err(|e| format!("BACKUP_CRYPTO_KDF_PARAMS_ERROR: {e}"))?;
    let argon2 = Argon2::new(Algorithm::Argon2id, Version::V0x13, params);
    let mut key = Zeroizing::new([0u8; KEY_LEN]);
    argon2
        .hash_password_into(passphrase.as_bytes(), salt, key.as_mut())
        .map_err(|e| format!("BACKUP_CRYPTO_KDF_ERROR: {e}"))?;
    Ok(key)
}

/// Inspect file magic bytes to detect whether a backup file is Argon2id/AES-256-GCM encrypted.
pub fn is_encrypted_backup_file(path: &Path) -> Result<bool, String> {
    let mut file = File::open(path).map_err(|e| {
        format!(
            "打开备份文件失败 (BACKUP_OPEN_ERROR): '{}': {e}",
            path.display()
        )
    })?;
    let mut magic = [0u8; 8];
    let n = file
        .read(&mut magic)
        .map_err(|e| format!("BACKUP_READ_ERROR: '{}': {e}", path.display()))?;
    Ok(n == 8 && &magic == BACKUP_ENC_MAGIC)
}

/// Encrypt a finalized plaintext ZIP backup into an authenticated streaming Argon2id + AES-256-GCM file.
pub fn encrypt_archive_file(
    plain_zip_path: &Path,
    encrypted_out_path: &Path,
    passphrase: &str,
) -> Result<(), String> {
    encrypt_archive_file_with_chunk_size(
        plain_zip_path,
        encrypted_out_path,
        passphrase,
        STREAM_CHUNK_SIZE,
    )
}

fn encrypt_archive_file_with_chunk_size(
    plain_zip_path: &Path,
    encrypted_out_path: &Path,
    passphrase: &str,
    chunk_size: u32,
) -> Result<(), String> {
    if passphrase.trim().is_empty() {
        return Err("BACKUP_CRYPTO_EMPTY_PASSPHRASE: passphrase must not be empty".to_string());
    }
    if !(MIN_STREAM_CHUNK_SIZE..=MAX_STREAM_CHUNK_SIZE).contains(&chunk_size) {
        return Err(format!("BACKUP_CRYPTO_INVALID_CHUNK_SIZE: {chunk_size}"));
    }
    let plain_meta = fs::metadata(plain_zip_path).map_err(|e| {
        format!(
            "BACKUP_CRYPTO_READ_PLAIN_ERROR '{}': {e}",
            plain_zip_path.display()
        )
    })?;
    if plain_meta.len() > MAX_ENCRYPTED_ARCHIVE_BYTES {
        return Err("BACKUP_TOTAL_LIMIT_EXCEEDED: plaintext archive exceeds 2 GiB".to_string());
    }
    let plain_file = File::open(plain_zip_path).map_err(|e| {
        format!(
            "BACKUP_CRYPTO_READ_PLAIN_ERROR '{}': {e}",
            plain_zip_path.display()
        )
    })?;
    let (m_kib, t_cost, p_cost) = default_argon2_params();

    let mut salt = [0u8; SALT_LEN];
    let mut nonce_bytes = [0u8; NONCE_LEN];
    OsRng.fill_bytes(&mut salt);
    OsRng.fill_bytes(&mut nonce_bytes);

    let key = derive_key_argon2id(passphrase, &salt, m_kib, t_cost, p_cost)?;

    let header = BackupEncryptionHeader {
        format: BACKUP_ENC_FORMAT.to_string(),
        kdf: BACKUP_ENC_KDF.to_string(),
        cipher: BACKUP_ENC_CIPHER.to_string(),
        credentials_included: false,
        argon2_m_kib: m_kib,
        argon2_t_cost: t_cost,
        argon2_p_cost: p_cost,
        salt_b64: BASE64.encode(salt),
        nonce_b64: BASE64.encode(nonce_bytes),
        chunk_size: Some(chunk_size),
    };
    let header_bytes = serde_json::to_vec(&header)
        .map_err(|e| format!("BACKUP_CRYPTO_HEADER_SERIALIZE_ERROR: {e}"))?;
    if header_bytes.len() > MAX_HEADER_BYTES {
        return Err("BACKUP_CRYPTO_HEADER_TOO_LARGE".to_string());
    }

    let mut header_aad = Vec::with_capacity(8 + 4 + header_bytes.len());
    header_aad.extend_from_slice(BACKUP_ENC_MAGIC);
    header_aad.extend_from_slice(&(header_bytes.len() as u32).to_be_bytes());
    header_aad.extend_from_slice(&header_bytes);

    let cipher = Aes256Gcm::new(Key::<Aes256Gcm>::from_slice(&*key));
    let out_file = File::create(encrypted_out_path).map_err(|e| {
        format!(
            "BACKUP_CRYPTO_CREATE_ERROR '{}': {e}",
            encrypted_out_path.display()
        )
    })?;
    let mut reader = BufReader::new(plain_file);
    let mut writer = BufWriter::new(out_file);
    writer.write_all(&header_aad).map_err(|e| {
        format!(
            "BACKUP_CRYPTO_WRITE_ERROR '{}': {e}",
            encrypted_out_path.display()
        )
    })?;

    let mut remaining = plain_meta.len();
    let mut buf = Zeroizing::new(vec![0u8; chunk_size as usize]);
    let mut chunk_index: u32 = 0;
    loop {
        let to_read = remaining.min(chunk_size as u64) as usize;
        if to_read > 0 {
            reader.read_exact(&mut buf[..to_read]).map_err(|e| {
                format!(
                    "BACKUP_CRYPTO_READ_PLAIN_ERROR '{}': {e}",
                    plain_zip_path.display()
                )
            })?;
            remaining -= to_read as u64;
        }
        let is_final = remaining == 0;
        let c_nonce = derive_chunk_nonce(&nonce_bytes, chunk_index, is_final);
        let c_aad = build_chunk_aad(&header_aad, chunk_index, is_final);
        let ct = cipher
            .encrypt(
                Nonce::from_slice(&c_nonce),
                Payload {
                    msg: &buf[..to_read],
                    aad: &c_aad,
                },
            )
            .map_err(|_| {
                "BACKUP_CRYPTO_ENCRYPT_ERROR: AES-256-GCM encryption failed".to_string()
            })?;
        let ct_len = u32::try_from(ct.len())
            .map_err(|_| "BACKUP_CRYPTO_ENCRYPT_ERROR: chunk length overflow".to_string())?;
        writer
            .write_all(&ct_len.to_be_bytes())
            .and_then(|()| writer.write_all(&ct))
            .map_err(|e| {
                format!(
                    "BACKUP_CRYPTO_WRITE_ERROR '{}': {e}",
                    encrypted_out_path.display()
                )
            })?;
        if is_final {
            break;
        }
        chunk_index = chunk_index
            .checked_add(1)
            .ok_or_else(|| "BACKUP_CRYPTO_ENCRYPT_ERROR: chunk count overflow".to_string())?;
    }
    let out_inner = writer.into_inner().map_err(|e| {
        format!(
            "BACKUP_CRYPTO_WRITE_ERROR '{}': {}",
            encrypted_out_path.display(),
            e.error()
        )
    })?;
    out_inner.sync_all().map_err(|e| {
        format!(
            "BACKUP_CRYPTO_WRITE_ERROR '{}': {e}",
            encrypted_out_path.display()
        )
    })?;
    Ok(())
}

/// Decrypt and authenticate an Argon2id + AES-256-GCM backup into a caller-cleaned temp ZIP file.
pub fn decrypt_archive_file_to_temp(
    encrypted_path: &Path,
    passphrase: Option<&str>,
) -> Result<PathBuf, String> {
    let pw = passphrase.filter(|s| !s.trim().is_empty()).ok_or_else(|| {
        "BACKUP_CRYPTO_PASSPHRASE_REQUIRED: encrypted backup requires passphrase".to_string()
    })?;

    let meta = fs::metadata(encrypted_path).map_err(|e| {
        format!(
            "BACKUP_CRYPTO_STAT_ERROR '{}': {e}",
            encrypted_path.display()
        )
    })?;
    let total_len = meta.len();
    if total_len > MAX_ENCRYPTED_ARCHIVE_BYTES {
        return Err("BACKUP_TOTAL_LIMIT_EXCEEDED: encrypted archive exceeds 2 GiB".to_string());
    }
    let file = File::open(encrypted_path).map_err(|e| {
        format!(
            "BACKUP_CRYPTO_READ_ERROR '{}': {e}",
            encrypted_path.display()
        )
    })?;
    let mut reader = BufReader::new(file);
    let mut prefix = [0u8; 12];
    if total_len < 12 || reader.read_exact(&mut prefix).is_err() || &prefix[..8] != BACKUP_ENC_MAGIC
    {
        return Err("BACKUP_CRYPTO_INVALID_MAGIC: missing NBENC001 magic header".to_string());
    }

    let header_len = u32::from_be_bytes([prefix[8], prefix[9], prefix[10], prefix[11]]) as usize;
    let min_body = 12u64 + header_len as u64 + GCM_TAG_LEN as u64;
    if header_len == 0 || header_len > MAX_HEADER_BYTES || total_len < min_body {
        return Err("BACKUP_CRYPTO_INVALID_HEADER_LEN: malformed encrypted header".to_string());
    }

    let mut header_bytes = vec![0u8; header_len];
    reader.read_exact(&mut header_bytes).map_err(|e| {
        format!(
            "BACKUP_CRYPTO_READ_ERROR '{}': {e}",
            encrypted_path.display()
        )
    })?;
    let mut header_aad = Vec::with_capacity(12 + header_len);
    header_aad.extend_from_slice(&prefix);
    header_aad.extend_from_slice(&header_bytes);

    let header: BackupEncryptionHeader = serde_json::from_slice(&header_bytes)
        .map_err(|e| format!("BACKUP_CRYPTO_HEADER_PARSE_ERROR: {e}"))?;
    if header.format != BACKUP_ENC_FORMAT
        || header.kdf != BACKUP_ENC_KDF
        || header.cipher != BACKUP_ENC_CIPHER
    {
        return Err(format!(
            "BACKUP_CRYPTO_UNSUPPORTED_SUITE: format={} kdf={} cipher={}",
            header.format, header.kdf, header.cipher
        ));
    }
    if header.credentials_included {
        return Err(
            "BACKUP_CREDENTIALS_FORBIDDEN: encrypted backup header declares credentials_included=true"
                .to_string(),
        );
    }

    let salt = BASE64
        .decode(&header.salt_b64)
        .map_err(|_| "BACKUP_CRYPTO_INVALID_SALT".to_string())?;
    let nonce_vec = BASE64
        .decode(&header.nonce_b64)
        .map_err(|_| "BACKUP_CRYPTO_INVALID_NONCE".to_string())?;
    if salt.len() != SALT_LEN || nonce_vec.len() != NONCE_LEN {
        return Err("BACKUP_CRYPTO_INVALID_SALT_OR_NONCE_LEN".to_string());
    }
    let mut base_nonce = [0u8; NONCE_LEN];
    base_nonce.copy_from_slice(&nonce_vec);

    let key = derive_key_argon2id(
        pw,
        &salt,
        header.argon2_m_kib,
        header.argon2_t_cost,
        header.argon2_p_cost,
    )?;
    let cipher = Aes256Gcm::new(Key::<Aes256Gcm>::from_slice(&*key));

    let tmp_zip = std::env::temp_dir().join(format!(
        ".nb-dec-{}-{}.zip.tmp",
        std::process::id(),
        uuid::Uuid::new_v4().simple()
    ));

    let body_bytes_remaining = total_len - 12 - header_len as u64;
    if let Some(chunk_size) = header.chunk_size {
        if !(MIN_STREAM_CHUNK_SIZE..=MAX_STREAM_CHUNK_SIZE).contains(&chunk_size) {
            return Err(format!("BACKUP_CRYPTO_INVALID_CHUNK_SIZE: {chunk_size}"));
        }
        decrypt_streaming_chunks_to_restricted_temp(
            &mut reader,
            body_bytes_remaining,
            chunk_size,
            &cipher,
            &base_nonce,
            &header_aad,
            &tmp_zip,
        )?;
        return Ok(tmp_zip);
    }

    // 旧版整包格式向后兼容路径（chunk_size == None）
    let mut ciphertext = Vec::with_capacity(body_bytes_remaining as usize);
    reader.read_to_end(&mut ciphertext).map_err(|e| {
        format!(
            "BACKUP_CRYPTO_READ_ERROR '{}': {e}",
            encrypted_path.display()
        )
    })?;
    let plaintext = Zeroizing::new(
        cipher
            .decrypt(
                Nonce::from_slice(&base_nonce),
                Payload {
                    msg: &ciphertext,
                    aad: &header_aad,
                },
            )
            .map_err(|_| {
                "BACKUP_CRYPTO_AUTH_FAILED: invalid passphrase or tampered encrypted backup"
                    .to_string()
            })?,
    );
    write_new_restricted_temp_zip(&tmp_zip, &plaintext)?;
    Ok(tmp_zip)
}

fn decrypt_streaming_chunks_to_restricted_temp<R: Read>(
    reader: &mut R,
    mut remaining: u64,
    chunk_size: u32,
    cipher: &Aes256Gcm,
    base_nonce: &[u8; NONCE_LEN],
    header_aad: &[u8],
    tmp_zip: &Path,
) -> Result<(), String> {
    let f = open_new_restricted_temp_file(tmp_zip)
        .map_err(|e| format!("BACKUP_CRYPTO_TEMP_ERROR '{}': {e}", tmp_zip.display()))?;
    if let Err(e) = crate::mcp_server::acl::restrict_file_to_current_user(tmp_zip) {
        drop(f);
        let _ = fs::remove_file(tmp_zip);
        return Err(format!("BACKUP_CRYPTO_TEMP_ACL_ERROR: {e}"));
    }
    let mut rollback = TempDecryptedGuard(Some(tmp_zip.to_path_buf()));
    let max_ct_len = chunk_size as usize + GCM_TAG_LEN;
    let mut writer = BufWriter::new(f);
    let mut chunk_index: u32 = 0;
    let mut ct_buf = Vec::new();
    let mut saw_final = false;
    while remaining > 0 {
        if remaining < 4 {
            return Err("BACKUP_CRYPTO_AUTH_FAILED: truncated encrypted chunk length".to_string());
        }
        let mut len_bytes = [0u8; 4];
        reader
            .read_exact(&mut len_bytes)
            .map_err(|_| "BACKUP_CRYPTO_AUTH_FAILED: truncated encrypted chunk".to_string())?;
        remaining -= 4;
        let ct_len = u32::from_be_bytes(len_bytes) as usize;
        if ct_len < GCM_TAG_LEN || ct_len > max_ct_len || (ct_len as u64) > remaining {
            return Err("BACKUP_CRYPTO_AUTH_FAILED: invalid encrypted chunk length".to_string());
        }
        ct_buf.resize(ct_len, 0);
        reader
            .read_exact(&mut ct_buf)
            .map_err(|_| "BACKUP_CRYPTO_AUTH_FAILED: truncated encrypted chunk body".to_string())?;
        remaining -= ct_len as u64;
        let is_final = remaining == 0;
        let c_nonce = derive_chunk_nonce(base_nonce, chunk_index, is_final);
        let c_aad = build_chunk_aad(header_aad, chunk_index, is_final);
        let pt = Zeroizing::new(
            cipher
                .decrypt(
                    Nonce::from_slice(&c_nonce),
                    Payload {
                        msg: &ct_buf,
                        aad: &c_aad,
                    },
                )
                .map_err(|_| {
                    "BACKUP_CRYPTO_AUTH_FAILED: invalid passphrase or tampered encrypted backup"
                        .to_string()
                })?,
        );
        writer
            .write_all(&pt)
            .map_err(|e| format!("BACKUP_CRYPTO_TEMP_WRITE_ERROR: {e}"))?;
        if is_final {
            saw_final = true;
            break;
        }
        chunk_index = chunk_index
            .checked_add(1)
            .ok_or_else(|| "BACKUP_CRYPTO_AUTH_FAILED: chunk count overflow".to_string())?;
    }
    if !saw_final {
        return Err("BACKUP_CRYPTO_AUTH_FAILED: missing final encrypted chunk".to_string());
    }
    let inner = writer
        .into_inner()
        .map_err(|e| format!("BACKUP_CRYPTO_TEMP_WRITE_ERROR: {}", e.error()))?;
    inner
        .sync_all()
        .map_err(|e| format!("BACKUP_CRYPTO_TEMP_WRITE_ERROR: {e}"))?;
    rollback.0 = None;
    Ok(())
}

fn open_new_restricted_temp_file(path: &Path) -> std::io::Result<File> {
    let mut opts = OpenOptions::new();
    opts.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }
    opts.open(path)
}

/// 以 `create_new(true)` 独占创建临时解密文件，写入明文前即施加仅当前用户可读写 ACL（Unix `0o600` / Windows 受保护 DACL）。
fn write_new_restricted_temp_zip(tmp_zip: &Path, plaintext: &[u8]) -> Result<(), String> {
    let mut f = open_new_restricted_temp_file(tmp_zip)
        .map_err(|e| format!("BACKUP_CRYPTO_TEMP_ERROR '{}': {e}", tmp_zip.display()))?;
    if let Err(e) = crate::mcp_server::acl::restrict_file_to_current_user(tmp_zip) {
        drop(f);
        let _ = fs::remove_file(tmp_zip);
        return Err(format!("BACKUP_CRYPTO_TEMP_ACL_ERROR: {e}"));
    }
    if let Err(e) = f.write_all(plaintext).and_then(|()| f.sync_all()) {
        drop(f);
        zero_overwrite_and_remove_file(tmp_zip);
        return Err(format!("BACKUP_CRYPTO_TEMP_WRITE_ERROR: {e}"));
    }
    Ok(())
}

/// Best-effort 全零覆写普通临时文件（拒绝跟随符号链接/重解析点）。
fn zero_overwrite_file_best_effort(path: &Path) {
    let Ok(meta) = fs::symlink_metadata(path) else {
        return;
    };
    if crate::agent_gate_policy::metadata_is_symlink_or_reparse_point(&meta) || !meta.is_file() {
        return;
    }
    let mut remaining = meta.len();
    if remaining == 0 {
        return;
    }
    let Ok(mut f) = OpenOptions::new().write(true).open(path) else {
        return;
    };
    let zeros = [0u8; 64 * 1024];
    while remaining > 0 {
        let chunk = remaining.min(zeros.len() as u64) as usize;
        if f.write_all(&zeros[..chunk]).is_err() {
            break;
        }
        remaining -= chunk as u64;
    }
    let _ = f.sync_all();
}

fn zero_overwrite_and_remove_file(path: &Path) {
    zero_overwrite_file_best_effort(path);
    let _ = fs::remove_file(path);
}

/// RAII guard zero-overwriting (best-effort) and removing a temporary decrypted backup archive when dropped.
pub(crate) struct TempDecryptedGuard(pub(crate) Option<PathBuf>);

impl Drop for TempDecryptedGuard {
    fn drop(&mut self) {
        if let Some(p) = self.0.take() {
            zero_overwrite_and_remove_file(&p);
        }
    }
}

/// Returns a temporary decrypted ZIP path when `zip_path` carries `NBENC001` magic.
pub(crate) fn prepare_optional_decrypted_path(
    zip_path: &Path,
    passphrase: Option<&str>,
) -> Result<TempDecryptedGuard, String> {
    if is_encrypted_backup_file(zip_path)? {
        Ok(TempDecryptedGuard(Some(decrypt_archive_file_to_temp(
            zip_path, passphrase,
        )?)))
    } else {
        Ok(TempDecryptedGuard(None))
    }
}

/// Atomically commits a finalized plaintext backup or encrypts it with Argon2id + AES-256-GCM.
pub(crate) fn finalize_optional_encrypted_export(
    save_path: &Path,
    mut staged: crate::commands::fs_atomic_batch::StagedBytes,
    total_size: u64,
    passphrase: Option<&str>,
) -> Result<u64, String> {
    use crate::err_ctx::ResultCtxExt;
    let Some(pw) = passphrase.filter(|s| !s.trim().is_empty()) else {
        staged
            .commit(save_path, |from, to| fs::rename(from, to))
            .ctx("写入备份文件失败")?;
        return Ok(total_size);
    };
    let staged_plain = staged.path.clone();
    let (enc_file, mut enc_staged) =
        crate::commands::fs_atomic_batch::StagedBytes::create_staged_file(save_path, None)
            .ctx("无法创建加密备份暂存文件")?;
    drop(enc_file);
    let enc_tmp_path = enc_staged.path.clone();
    encrypt_archive_file(&staged_plain, &enc_tmp_path, pw)?;
    let enc_size = fs::metadata(&enc_tmp_path).map(|m| m.len()).unwrap_or(0);
    enc_staged
        .commit(save_path, |from, to| fs::rename(from, to))
        .ctx("写入加密备份文件失败")?;
    drop(staged);
    Ok(enc_size)
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::TempDir;

    #[test]
    fn roundtrips_argon2id_aes256gcm_and_rejects_wrong_passphrase_or_tamper() {
        let tmp = TempDir::new().unwrap();
        let plain = tmp.path().join("plain.zip");
        let enc = tmp.path().join("backup.nbenc");
        fs::write(&plain, b"PK\x03\x04dummy-zip-payload-1234567890").unwrap();

        encrypt_archive_file(&plain, &enc, "correct-horse-battery").expect("encrypt");
        assert!(is_encrypted_backup_file(&enc).unwrap());
        assert!(!is_encrypted_backup_file(&plain).unwrap());

        // Correct passphrase decrypts identically
        let dec =
            decrypt_archive_file_to_temp(&enc, Some("correct-horse-battery")).expect("decrypt");
        assert_eq!(fs::read(&dec).unwrap(), fs::read(&plain).unwrap());
        let _ = fs::remove_file(&dec);

        // Missing passphrase fails closed
        assert!(decrypt_archive_file_to_temp(&enc, None)
            .unwrap_err()
            .contains("BACKUP_CRYPTO_PASSPHRASE_REQUIRED"));

        // Wrong passphrase fails closed
        assert!(decrypt_archive_file_to_temp(&enc, Some("wrong-pass"))
            .unwrap_err()
            .contains("BACKUP_CRYPTO_AUTH_FAILED"));

        // Single-bit ciphertext flip fails closed
        let mut flipped = fs::read(&enc).unwrap();
        let last = flipped.len() - 1;
        flipped[last] ^= 0x01;
        let enc_tampered = tmp.path().join("tampered.nbenc");
        fs::write(&enc_tampered, &flipped).unwrap();
        assert!(
            decrypt_archive_file_to_temp(&enc_tampered, Some("correct-horse-battery"))
                .unwrap_err()
                .contains("BACKUP_CRYPTO_AUTH_FAILED")
        );

        // Tampered header AAD (credentials_included flipped to true) fails closed
        let raw_enc = fs::read(&enc).unwrap();
        let hlen = u32::from_be_bytes([raw_enc[8], raw_enc[9], raw_enc[10], raw_enc[11]]) as usize;
        let mut hdr: BackupEncryptionHeader =
            serde_json::from_slice(&raw_enc[12..12 + hlen]).unwrap();
        hdr.credentials_included = true;
        let forged_hdr = serde_json::to_vec(&hdr).unwrap();
        let mut forged_file = Vec::new();
        forged_file.extend_from_slice(BACKUP_ENC_MAGIC);
        forged_file.extend_from_slice(&(forged_hdr.len() as u32).to_be_bytes());
        forged_file.extend_from_slice(&forged_hdr);
        forged_file.extend_from_slice(&raw_enc[12 + hlen..]);
        let enc_forged = tmp.path().join("forged_hdr.nbenc");
        fs::write(&enc_forged, &forged_file).unwrap();
        assert!(
            decrypt_archive_file_to_temp(&enc_forged, Some("correct-horse-battery"))
                .unwrap_err()
                .contains("BACKUP_CREDENTIALS_FORBIDDEN")
        );
    }

    #[test]
    fn backup_crypto_rejects_malformed_envelopes_suites_salts_and_argon2_bounds() {
        let tmp = TempDir::new().unwrap();
        let src = tmp.path().join("src.zip");
        fs::write(&src, b"zip-data").unwrap();
        let dst = tmp.path().join("dst.nbenc");

        assert!(encrypt_archive_file(&src, &dst, "  ").is_err());
        assert!(encrypt_archive_file(&tmp.path().join("missing.zip"), &dst, "pw").is_err());
        assert!(is_encrypted_backup_file(&tmp.path().join("missing.zip")).is_err());

        let tiny = tmp.path().join("tiny.bin");
        fs::write(&tiny, b"123").unwrap();
        assert!(!is_encrypted_backup_file(&tiny).unwrap());
        assert!(decrypt_archive_file_to_temp(&tiny, Some("pw"))
            .unwrap_err()
            .contains("INVALID_MAGIC"));

        let bad_len = tmp.path().join("bad_len.nbenc");
        let mut raw = BACKUP_ENC_MAGIC.to_vec();
        raw.extend_from_slice(&0u32.to_be_bytes());
        fs::write(&bad_len, &raw).unwrap();
        assert!(decrypt_archive_file_to_temp(&bad_len, Some("pw"))
            .unwrap_err()
            .contains("INVALID_HEADER_LEN"));

        let write_env = |name: &str, hdr: &[u8]| {
            let p = tmp.path().join(name);
            let mut b = BACKUP_ENC_MAGIC.to_vec();
            b.extend_from_slice(&(hdr.len() as u32).to_be_bytes());
            b.extend_from_slice(hdr);
            b.extend_from_slice(&[0u8; 24]);
            fs::write(&p, &b).unwrap();
            p
        };

        let p_json = write_env("bad_json.nbenc", b"{broken");
        assert!(decrypt_archive_file_to_temp(&p_json, Some("pw"))
            .unwrap_err()
            .contains("HEADER_PARSE_ERROR"));

        let p_suite = write_env(
            "bad_suite.nbenc",
            br#"{"format":"niko-backup-enc/1","kdf":"pbkdf2","cipher":"aes-256-gcm","credentialsIncluded":false,"argon2MKib":16384,"argon2TCost":2,"argon2PCost":1,"saltB64":"AAAAAAAAAAAAAAAAAAAAAA==","nonceB64":"AAAAAAAAAAAAAAAA"}"#,
        );
        assert!(decrypt_archive_file_to_temp(&p_suite, Some("pw"))
            .unwrap_err()
            .contains("UNSUPPORTED_SUITE"));

        let p_b64 = write_env(
            "bad_b64.nbenc",
            br#"{"format":"niko-backup-enc/1","kdf":"argon2id","cipher":"aes-256-gcm","credentialsIncluded":false,"argon2MKib":16384,"argon2TCost":2,"argon2PCost":1,"saltB64":"!!!","nonceB64":"AAAAAAAAAAAAAAAA"}"#,
        );
        assert!(decrypt_archive_file_to_temp(&p_b64, Some("pw"))
            .unwrap_err()
            .contains("INVALID_SALT"));

        let p_slen = write_env(
            "bad_slen.nbenc",
            br#"{"format":"niko-backup-enc/1","kdf":"argon2id","cipher":"aes-256-gcm","credentialsIncluded":false,"argon2MKib":16384,"argon2TCost":2,"argon2PCost":1,"saltB64":"AAAA","nonceB64":"AAAA"}"#,
        );
        assert!(decrypt_archive_file_to_temp(&p_slen, Some("pw"))
            .unwrap_err()
            .contains("INVALID_SALT_OR_NONCE_LEN"));

        assert!(derive_key_argon2id("pw", &[0u8; 16], 1024, 2, 1).is_err());
        assert!(derive_key_argon2id("pw", &[0u8; 16], 16384, 0, 1).is_err());
        assert!(derive_key_argon2id("pw", &[0u8; 16], 16384, 2, 0).is_err());
    }

    #[test]
    fn issue_182_temp_decrypted_guard_uses_create_new_restricts_acl_and_zero_overwrites_on_drop() {
        let tmp = TempDir::new().unwrap();

        // 1) create_new(true) 拒绝覆盖已存在文件（防碰撞/符号链接覆盖）
        let existing = tmp.path().join("existing.tmp");
        fs::write(&existing, b"keep-me").unwrap();
        let err = write_new_restricted_temp_zip(&existing, b"overwrite-attempt")
            .expect_err("create_new must reject existing path");
        assert!(err.contains("BACKUP_CRYPTO_TEMP_ERROR"), "{err}");
        assert_eq!(fs::read(&existing).unwrap(), b"keep-me");

        // 2) 新建临时文件成功写入并应用权限收紧
        let fresh = tmp.path().join("fresh.zip.tmp");
        write_new_restricted_temp_zip(&fresh, b"sensitive-zip-payload").expect("write temp zip");
        assert_eq!(fs::read(&fresh).unwrap(), b"sensitive-zip-payload");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = fs::metadata(&fresh).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode, 0o600, "temp decrypted zip must be 0o600");
        }

        // 3) zero_overwrite_file_best_effort 将磁盘明文字节全零覆写
        zero_overwrite_file_best_effort(&fresh);
        let wiped = fs::read(&fresh).unwrap();
        assert_eq!(wiped.len(), b"sensitive-zip-payload".len());
        assert!(wiped.iter().all(|&b| b == 0), "all bytes must be zeroed");

        // 4) TempDecryptedGuard Drop 清理临时文件
        {
            let _guard = TempDecryptedGuard(Some(fresh.clone()));
            assert!(fresh.exists());
        }
        assert!(
            !fresh.exists(),
            "TempDecryptedGuard drop must remove temp decrypted file"
        );
    }

    #[test]
    fn issue_137_4d_streaming_multichunk_roundtrip_and_truncation_tamper_rejected() {
        let tmp = TempDir::new().unwrap();
        let plain = tmp.path().join("multi.zip");
        let enc = tmp.path().join("multi.nbenc");
        let payload: Vec<u8> = (0..(10 * 1024 + 137)).map(|i| (i % 251) as u8).collect();
        fs::write(&plain, &payload).unwrap();

        encrypt_archive_file_with_chunk_size(&plain, &enc, "stream-secret", 4096)
            .expect("streaming encrypt");
        let dec = decrypt_archive_file_to_temp(&enc, Some("stream-secret")).expect("decrypt");
        assert_eq!(fs::read(&dec).unwrap(), payload);
        let _ = fs::remove_file(&dec);

        // 截断最后一个 chunk（即使前两块本身完整有效），必须因 is_final 域分离与 AAD 认证失败而拒绝。
        let raw = fs::read(&enc).unwrap();
        let hlen = u32::from_be_bytes([raw[8], raw[9], raw[10], raw[11]]) as usize;
        let first_chunk_len = u32::from_be_bytes([
            raw[12 + hlen],
            raw[12 + hlen + 1],
            raw[12 + hlen + 2],
            raw[12 + hlen + 3],
        ]) as usize;
        let truncated = &raw[..12 + hlen + 4 + first_chunk_len];
        let trunc_path = tmp.path().join("trunc.nbenc");
        fs::write(&trunc_path, truncated).unwrap();
        let err = decrypt_archive_file_to_temp(&trunc_path, Some("stream-secret"))
            .expect_err("truncated streaming archive must fail authentication");
        assert!(err.contains("BACKUP_CRYPTO_AUTH_FAILED"), "{err}");
    }
}
