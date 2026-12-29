// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

//! F-002 技能包离线 zip 容器读写、导出、校验与安全导入执行层（自 `skill_bundle.rs` 拆分）。

use std::collections::HashSet;
use std::fs;
use std::io::{Read, Write};
use std::path::Path;

use walkdir::WalkDir;

use crate::canon::archive;
use crate::canon::export::{parse_sidecar_checksum, write_checksum_sidecar};
use crate::canon::write_authority::{may_write, WriteDecision, WriteSource};
use crate::err_ctx::{OptionCtxExt, ResultCtxExt};

use super::skill_bundle_manifest::{
    is_allowed_name, is_executable_name, manifest_sha256_of, validate_entry_name,
    validate_manifest, verify_publisher_signature_bytes, version_at_least, BundleFileRef,
    PublisherSignatureOutcome, SkillBundleAllowlist, SkillBundleExportResult,
    SkillBundleImportResult, SkillBundleManifest, SkillBundleVerifyResult, TrustedPublisherKey,
    MAX_BYTES, MAX_ENTRIES, SKILL_BUNDLE_MANIFEST_FILE, SKILL_BUNDLE_REVIEW_RECEIPT_FILE,
    SKILL_BUNDLE_SCHEMA, SKILL_BUNDLE_SCHEMA_VERSION, SKILL_BUNDLE_SIGNATURE_FILE,
    SKILL_BUNDLE_SKILLS_DIR, SKILL_BUNDLE_TRUSTED_PUBLISHERS_FILE, SKILL_BUNDLE_TRUST_UNTRUSTED,
};

pub(crate) type BundleEntries = Vec<(String, Vec<u8>)>;

#[inline]
fn ctx_path_failed<T, E: std::fmt::Display>(
    res: Result<T, E>,
    action: &str,
    path: &Path,
) -> Result<T, String> {
    match res {
        Ok(v) => Ok(v),
        Err(e) => Err(format!(
            "[skill_bundle] {action} {} failed: {e}",
            path.display()
        )),
    }
}

/// 原始 ZIP Central Directory 重名扫描（在 `ZipArchive::new` 静默去重前 fail-closed 拦截完全重名或大小写碰撞条目）。
fn assert_no_raw_duplicate_zip_entries(bundle_path: &Path) -> Result<(), String> {
    use std::io::{Seek, SeekFrom};
    let mut file = ctx_path_failed(fs::File::open(bundle_path), "open", bundle_path)?;
    let file_len = ctx_path_failed(file.metadata(), "stat", bundle_path)?.len();
    if file_len < 22 {
        return Ok(());
    }
    let tail_len = file_len.min(65_557) as usize;
    let tail_start = file_len - tail_len as u64;
    file.seek(SeekFrom::Start(tail_start))
        .ctx("[skill_bundle] seek zip EOCD failed")?;
    let mut tail = vec![0u8; tail_len];
    file.read_exact(&mut tail)
        .ctx("[skill_bundle] read zip EOCD failed")?;
    let Some(eocd_rel) = (0..=tail_len - 22)
        .rev()
        .find(|&i| tail[i..i + 4] == [0x50, 0x4b, 0x05, 0x06])
    else {
        return Ok(());
    };
    let mut entry_count = u16::from_le_bytes([tail[eocd_rel + 10], tail[eocd_rel + 11]]) as u64;
    let mut cd_size = u32::from_le_bytes([
        tail[eocd_rel + 12],
        tail[eocd_rel + 13],
        tail[eocd_rel + 14],
        tail[eocd_rel + 15],
    ]) as u64;
    let mut cd_offset = u32::from_le_bytes([
        tail[eocd_rel + 16],
        tail[eocd_rel + 17],
        tail[eocd_rel + 18],
        tail[eocd_rel + 19],
    ]) as u64;
    // #138.P2d: 支持 ZIP64 EOCD Locator / Record 解析，真实 ZIP64 归档不再跳过重名条目预扫；
    // 若缺失/损坏 ZIP64 结构则交由后续 ZipArchive::new 严格拒绝（保持损坏矩阵行为一致）。
    if entry_count == 0xffff || cd_size == 0xffff_ffff || cd_offset == 0xffff_ffff {
        if eocd_rel < 20 || tail[eocd_rel - 20..eocd_rel - 16] != [0x50, 0x4b, 0x06, 0x07] {
            return Ok(());
        }
        let zip64_eocd_offset = u64::from_le_bytes([
            tail[eocd_rel - 12],
            tail[eocd_rel - 11],
            tail[eocd_rel - 10],
            tail[eocd_rel - 9],
            tail[eocd_rel - 8],
            tail[eocd_rel - 7],
            tail[eocd_rel - 6],
            tail[eocd_rel - 5],
        ]);
        if zip64_eocd_offset.saturating_add(56) > file_len {
            return Ok(());
        }
        file.seek(SeekFrom::Start(zip64_eocd_offset))
            .ctx("[skill_bundle] seek ZIP64 EOCD failed")?;
        let mut z64 = [0u8; 56];
        file.read_exact(&mut z64)
            .ctx("[skill_bundle] read ZIP64 EOCD failed")?;
        if z64[0..4] != [0x50, 0x4b, 0x06, 0x06] {
            return Ok(());
        }
        entry_count = u64::from_le_bytes(z64[32..40].try_into().unwrap_or([0; 8]));
        cd_size = u64::from_le_bytes(z64[40..48].try_into().unwrap_or([0; 8]));
        cd_offset = u64::from_le_bytes(z64[48..56].try_into().unwrap_or([0; 8]));
    }
    if entry_count > MAX_ENTRIES as u64 {
        return Err(format!(
            "[skill_bundle] archive has {entry_count} entries, exceeds MAX_ENTRIES={MAX_ENTRIES}"
        ));
    }
    if cd_offset.saturating_add(cd_size) > file_len || cd_size > 16 * 1024 * 1024 {
        return Ok(());
    }
    file.seek(SeekFrom::Start(cd_offset))
        .ctx("[skill_bundle] seek zip central directory failed")?;
    let mut cd = vec![0u8; cd_size as usize];
    file.read_exact(&mut cd)
        .ctx("[skill_bundle] read zip central directory failed")?;
    let mut seen: HashSet<String> = HashSet::new();
    let mut cursor = 0usize;
    for _ in 0..entry_count {
        if cursor + 46 > cd.len() || cd[cursor..cursor + 4] != [0x50, 0x4b, 0x01, 0x02] {
            break;
        }
        let name_len = u16::from_le_bytes([cd[cursor + 28], cd[cursor + 29]]) as usize;
        let extra_len = u16::from_le_bytes([cd[cursor + 30], cd[cursor + 31]]) as usize;
        let comment_len = u16::from_le_bytes([cd[cursor + 32], cd[cursor + 33]]) as usize;
        if cursor + 46 + name_len > cd.len() {
            break;
        }
        let raw_name = String::from_utf8_lossy(&cd[cursor + 46..cursor + 46 + name_len]);
        if !raw_name.ends_with('/') && !seen.insert(raw_name.to_ascii_lowercase()) {
            return Err(format!(
                "[skill_bundle] duplicate zip entry (exact or case-colliding) rejected: {raw_name}"
            ));
        }
        cursor += 46 + name_len + extra_len + comment_len;
    }
    Ok(())
}

/// 读取包内全部文件条目，逐条施加安全守卫。
///
/// 用 `by_index` 而非 `by_name`：要看到**每一个**条目（含可疑名），才谈得上拒绝它们。
pub(crate) fn read_bundle_entries(bundle_path: &Path) -> Result<(BundleEntries, u64), String> {
    reject_symlink_or_reparse_fail_closed(bundle_path, "bundle archive")?;
    assert_no_raw_duplicate_zip_entries(bundle_path)?;
    let file = ctx_path_failed(fs::File::open(bundle_path), "open", bundle_path)?;
    let mut zip = zip::ZipArchive::new(file).ctx("[skill_bundle] not a readable zip archive")?;

    let count = zip.len();
    if count > MAX_ENTRIES as usize {
        return Err(format!(
            "[skill_bundle] archive has {count} entries, exceeds MAX_ENTRIES={MAX_ENTRIES}"
        ));
    }

    const MAX_COMPRESSION_RATIO: u64 = 100;
    const ENTRY_RATIO_MIN_UNCOMPRESSED: u64 = 64 * 1024;
    const TOTAL_RATIO_MIN_UNCOMPRESSED: u64 = 1024 * 1024;
    let mut entries: Vec<(String, Vec<u8>)> = Vec::new();
    let mut seen_names: HashSet<String> = HashSet::new();
    let mut total: u64 = 0;
    let mut total_compressed: u64 = 0;
    for index in 0..count {
        let entry = match zip.by_index(index) {
            Ok(entry) => entry,
            Err(e) => return Err(format!("[skill_bundle] read entry #{index} failed: {e}")),
        };
        if entry.is_dir() {
            continue;
        }
        let compressed_size = entry.compressed_size();
        let raw_name = match entry.name() {
            Ok(name) => name.into_owned(),
            Err(e) => return Err(format!("[skill_bundle] invalid entry name #{index}: {e}")),
        };
        validate_entry_name(&raw_name)?;
        let basename = raw_name.rsplit('/').next().unwrap_or(&raw_name);
        if basename.eq_ignore_ascii_case(SKILL_BUNDLE_REVIEW_RECEIPT_FILE) {
            return Err(format!(
                "[skill_bundle] forged review receipt entry rejected inside archive: {raw_name}"
            ));
        }
        if is_executable_name(&raw_name) {
            return Err(format!(
                "[skill_bundle] executable entry rejected: {raw_name} (script channel is denied by C-007)"
            ));
        }
        if raw_name != SKILL_BUNDLE_MANIFEST_FILE && !is_allowed_name(&raw_name) {
            return Err(format!(
                "[skill_bundle] entry outside extension allowlist: {raw_name}"
            ));
        }
        if !seen_names.insert(raw_name.to_ascii_lowercase()) {
            return Err(format!(
                "[skill_bundle] duplicate zip entry (exact or case-colliding) rejected: {raw_name}"
            ));
        }
        let remaining = MAX_BYTES.saturating_sub(total);
        let mut buffer: Vec<u8> = Vec::new();
        if let Err(e) = entry
            .take(remaining.saturating_add(1))
            .read_to_end(&mut buffer)
        {
            return Err(format!("[skill_bundle] read entry {raw_name} failed: {e}"));
        }
        let unpacked_len = buffer.len() as u64;
        if unpacked_len > remaining {
            return Err(format!(
                "[skill_bundle] unpacked size exceeds MAX_BYTES={MAX_BYTES}"
            ));
        }
        if unpacked_len >= ENTRY_RATIO_MIN_UNCOMPRESSED
            && unpacked_len > compressed_size.max(1).saturating_mul(MAX_COMPRESSION_RATIO)
        {
            return Err(format!(
                "[skill_bundle] zip bomb compression ratio exceeded for entry {raw_name} ({unpacked_len} bytes / {} compressed > {MAX_COMPRESSION_RATIO}x)",
                compressed_size.max(1)
            ));
        }
        total = total.saturating_add(unpacked_len);
        total_compressed = total_compressed.saturating_add(compressed_size);
        if total >= TOTAL_RATIO_MIN_UNCOMPRESSED
            && total
                > total_compressed
                    .max(1)
                    .saturating_mul(MAX_COMPRESSION_RATIO)
        {
            return Err(format!(
                "[skill_bundle] archive total zip bomb compression ratio exceeded ({total} bytes / {} compressed > {MAX_COMPRESSION_RATIO}x)",
                total_compressed.max(1)
            ));
        }
        entries.push((raw_name, buffer));
    }
    Ok((entries, total))
}

/// 把条目写盘到 `staging`（条目名已过 [`validate_entry_name`]）。
pub(crate) fn write_entries_to(
    entries: &[(String, Vec<u8>)],
    staging: &Path,
) -> Result<Vec<String>, String> {
    fs::create_dir_all(staging).ctx("[skill_bundle] create staging failed")?;
    let mut written: Vec<String> = Vec::new();
    for (name, bytes) in entries {
        let destination = staging.join(name);
        if let Some(parent) = destination.parent() {
            ctx_path_failed(fs::create_dir_all(parent), "create", parent)?;
        }
        ctx_path_failed(fs::write(&destination, bytes), "write", &destination)?;
        written.push(name.clone());
    }
    written.sort();
    Ok(written)
}

pub(crate) fn manifest_bytes(entries: &[(String, Vec<u8>)]) -> Option<&Vec<u8>> {
    entries
        .iter()
        .find(|(name, _)| name == SKILL_BUNDLE_MANIFEST_FILE)
        .map(|(_, bytes)| bytes)
}

fn signature_bytes(entries: &[(String, Vec<u8>)]) -> Option<&Vec<u8>> {
    entries
        .iter()
        .find(|(name, _)| name == SKILL_BUNDLE_SIGNATURE_FILE)
        .map(|(_, bytes)| bytes)
}

pub(crate) fn load_trusted_publisher_keys(
    search_dirs: &[&Path],
) -> Result<Vec<TrustedPublisherKey>, String> {
    let mut keys = Vec::new();
    for dir in search_dirs {
        let registry_path = dir.join(SKILL_BUNDLE_TRUSTED_PUBLISHERS_FILE);
        let meta = match fs::symlink_metadata(&registry_path) {
            Ok(m) => m,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => continue,
            Err(e) => {
                return Err(format!(
                    "[skill_bundle] failed to inspect trusted-publishers registry '{}': {e}",
                    registry_path.display()
                ));
            }
        };
        if crate::agent_gate_policy::metadata_is_symlink_or_reparse_point(&meta) {
            return Err(format!(
                "[skill_bundle] symlink trusted-publishers registry rejected: {}",
                registry_path.display()
            ));
        }
        if !meta.is_file() {
            return Err(format!(
                "[skill_bundle] trusted-publishers registry is not a regular file: {}",
                registry_path.display()
            ));
        }
        let raw = match fs::read(&registry_path) {
            Ok(raw) => raw,
            Err(e) => {
                return Err(format!(
                    "[skill_bundle] failed to read trusted-publishers registry '{}': {e}",
                    registry_path.display()
                ));
            }
        };
        let mut parsed = match serde_json::from_slice::<Vec<TrustedPublisherKey>>(&raw) {
            Ok(parsed) => parsed,
            Err(e) => {
                return Err(format!(
                    "[skill_bundle] trusted-publishers registry parse failed '{}': {e}",
                    registry_path.display()
                ));
            }
        };
        keys.append(&mut parsed);
    }
    Ok(keys)
}

fn reject_symlink_or_reparse_fail_closed(path: &Path, label: &str) -> Result<(), String> {
    let mut cursor = std::path::PathBuf::new();
    for component in path.components() {
        cursor.push(component);
        if matches!(
            component,
            std::path::Component::Prefix(_) | std::path::Component::RootDir
        ) {
            continue;
        }
        match fs::symlink_metadata(&cursor) {
            Ok(meta)
                if crate::agent_gate_policy::metadata_is_symlink_or_reparse_point(&meta)
                    && !crate::agent_gate_policy::is_os_canonical_system_symlink(&cursor) =>
            {
                return Err(format!(
                    "[skill_bundle] symlink {label} rejected: {}",
                    cursor.display()
                ));
            }
            Ok(_) => {}
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => break,
            Err(e) => {
                return Err(format!(
                    "[skill_bundle] failed to inspect {label} '{}': {e}",
                    cursor.display()
                ));
            }
        }
    }
    Ok(())
}

fn merge_trusted_publisher_lists(all_keys: Vec<TrustedPublisherKey>) -> Vec<TrustedPublisherKey> {
    let mut merged: Vec<TrustedPublisherKey> = Vec::new();
    for key in all_keys {
        let pid = key.publisher_id.trim().to_string();
        let kid = key.key_id.trim().to_string();
        let pk = key.public_key_base64.trim().to_string();
        if let Some(existing) = merged
            .iter_mut()
            .find(|k| k.publisher_id == pid && k.key_id == kid)
        {
            existing.revoked |= key.revoked;
        } else {
            merged.push(TrustedPublisherKey {
                publisher_id: pid,
                key_id: kid,
                public_key_base64: pk,
                revoked: key.revoked,
            });
        }
    }
    merged.sort_by(|a, b| {
        a.publisher_id
            .cmp(&b.publisher_id)
            .then_with(|| a.key_id.cmp(&b.key_id))
    });
    merged
}

pub(crate) fn list_trusted_publishers_merged(
    search_dirs: &[&Path],
) -> Result<Vec<TrustedPublisherKey>, String> {
    for dir in search_dirs {
        reject_symlink_or_reparse_fail_closed(dir, "trust root")?;
    }
    let raw = load_trusted_publisher_keys(search_dirs)?;
    Ok(merge_trusted_publisher_lists(raw))
}

#[cfg(test)]
pub(crate) fn list_trusted_publishers_impl(
    trust_root: &Path,
) -> Result<Vec<TrustedPublisherKey>, String> {
    list_trusted_publishers_merged(&[trust_root])
}

#[cfg(test)]
pub(crate) fn add_trusted_publisher_impl(
    trust_root: &Path,
    entry: TrustedPublisherKey,
    confirmed: bool,
) -> Result<Vec<TrustedPublisherKey>, String> {
    add_trusted_publisher_impl_with_dirs(trust_root, &[trust_root], entry, confirmed)
}

pub(crate) fn add_trusted_publisher_impl_with_dirs(
    trust_root: &Path,
    all_trust_dirs: &[&Path],
    entry: TrustedPublisherKey,
    confirmed: bool,
) -> Result<Vec<TrustedPublisherKey>, String> {
    use base64::{engine::general_purpose::STANDARD as BASE64_STANDARD, Engine as _};
    if !confirmed {
        return Err(
            "[skill_bundle] human confirmation (confirmed=true) is required to trust a publisher key"
                .to_string(),
        );
    }
    reject_symlink_or_reparse_fail_closed(trust_root, "trust root")?;
    for dir in all_trust_dirs {
        reject_symlink_or_reparse_fail_closed(dir, "trust root")?;
    }
    let publisher_id = entry.publisher_id.trim().to_string();
    let key_id = entry.key_id.trim().to_string();
    let public_key_base64 = entry.public_key_base64.trim().to_string();
    if publisher_id.is_empty()
        || key_id.is_empty()
        || publisher_id
            .chars()
            .chain(key_id.chars())
            .any(char::is_control)
    {
        return Err(
            "[skill_bundle] publisher_id and key_id must be non-empty without control chars".into(),
        );
    }
    let pk_bytes = BASE64_STANDARD
        .decode(&public_key_base64)
        .ctx("[skill_bundle] invalid base64 public_key")?;
    if pk_bytes.len() != 32 {
        return Err(format!(
            "[skill_bundle] invalid Ed25519 public key length {} (expected 32 bytes)",
            pk_bytes.len()
        ));
    }
    let _mutation = crate::commands::fs::lock_file_mutations().ctx_sep("[skill_bundle] ", "")?;
    let mut scan_dirs: Vec<&Path> = all_trust_dirs.to_vec();
    if !scan_dirs.contains(&trust_root) {
        scan_dirs.push(trust_root);
    }
    let global_keys = load_trusted_publisher_keys(&scan_dirs)?;
    if global_keys.iter().any(|k| {
        k.revoked
            && ((k.publisher_id.trim() == publisher_id && k.key_id.trim() == key_id)
                || k.public_key_base64.trim() == public_key_base64)
    }) {
        return Err(format!(
            "[skill_bundle] cannot re-add revoked publisher key '{publisher_id}:{key_id}'; rotate to a new key_id and keypair"
        ));
    }
    if global_keys.iter().any(|k| {
        !k.revoked
            && k.publisher_id.trim() == publisher_id
            && k.key_id.trim() == key_id
            && k.public_key_base64.trim() != public_key_base64
    }) {
        return Err(format!(
            "[skill_bundle] refusing to overwrite existing active key '{publisher_id}:{key_id}' with a different public key; revoke first or use a new key_id"
        ));
    }
    fs::create_dir_all(trust_root).ctx("[skill_bundle] create trust root failed")?;
    let registry_path = trust_root.join(SKILL_BUNDLE_TRUSTED_PUBLISHERS_FILE);
    reject_symlink_or_reparse_fail_closed(&registry_path, "trusted-publishers registry")?;
    let mut keys = load_trusted_publisher_keys(&[trust_root])?;
    let normalized = TrustedPublisherKey {
        publisher_id: publisher_id.clone(),
        key_id: key_id.clone(),
        public_key_base64,
        revoked: false,
    };
    if let Some(existing) = keys
        .iter_mut()
        .find(|k| k.publisher_id.trim() == publisher_id && k.key_id.trim() == key_id)
    {
        *existing = normalized;
    } else {
        keys.push(normalized);
    }
    keys.sort_by(|a, b| {
        a.publisher_id
            .cmp(&b.publisher_id)
            .then_with(|| a.key_id.cmp(&b.key_id))
    });
    let mut encoded = serde_json::to_vec_pretty(&keys)
        .ctx("[skill_bundle] serialize trusted publishers failed")?;
    encoded.push(b'\n');
    crate::commands::fs::write_atomic_physical_bytes(&registry_path, &encoded)
        .ctx("[skill_bundle] write trusted publishers failed")?;
    list_trusted_publishers_merged(&scan_dirs)
}

#[cfg(test)]
pub(crate) fn revoke_trusted_publisher_impl(
    trust_root: &Path,
    publisher_id: &str,
    key_id: &str,
    confirmed: bool,
) -> Result<Vec<TrustedPublisherKey>, String> {
    revoke_trusted_publisher_impl_with_dirs(&[trust_root], publisher_id, key_id, confirmed)
}

pub(crate) fn revoke_trusted_publisher_impl_with_dirs(
    all_trust_dirs: &[&Path],
    publisher_id: &str,
    key_id: &str,
    confirmed: bool,
) -> Result<Vec<TrustedPublisherKey>, String> {
    if !confirmed {
        return Err(
            "[skill_bundle] human confirmation (confirmed=true) is required to revoke a publisher key"
                .to_string(),
        );
    }
    let pid = publisher_id.trim();
    let kid = key_id.trim();
    if pid.is_empty() || kid.is_empty() {
        return Err("[skill_bundle] publisher_id and key_id must not be empty".into());
    }
    for dir in all_trust_dirs {
        reject_symlink_or_reparse_fail_closed(dir, "trust root")?;
    }
    let _mutation = crate::commands::fs::lock_file_mutations().ctx_sep("[skill_bundle] ", "")?;
    let mut revoked_total = 0usize;
    for dir in all_trust_dirs {
        let registry_path = dir.join(SKILL_BUNDLE_TRUSTED_PUBLISHERS_FILE);
        reject_symlink_or_reparse_fail_closed(&registry_path, "trusted-publishers registry")?;
        let mut keys = load_trusted_publisher_keys(&[dir])?;
        let mut modified = false;
        for entry in keys.iter_mut() {
            if entry.publisher_id.trim() == pid && entry.key_id.trim() == kid {
                entry.revoked = true;
                revoked_total += 1;
                modified = true;
            }
        }
        if modified {
            let mut encoded = serde_json::to_vec_pretty(&keys)
                .ctx("[skill_bundle] serialize trusted publishers failed")?;
            encoded.push(b'\n');
            crate::commands::fs::write_atomic_physical_bytes(&registry_path, &encoded)
                .ctx("[skill_bundle] write trusted publishers failed")?;
        }
    }
    if revoked_total == 0 {
        return Err(format!(
            "[skill_bundle] trusted publisher key '{pid}:{kid}' not found"
        ));
    }
    list_trusted_publishers_merged(all_trust_dirs)
}

fn evaluate_publisher_signature(
    entries: &[(String, Vec<u8>)],
    manifest: &SkillBundleManifest,
    manifest_sha256: &str,
    search_dirs: &[&Path],
) -> Result<PublisherSignatureOutcome, String> {
    let Some(raw_sig) = signature_bytes(entries) else {
        return Ok(PublisherSignatureOutcome {
            publisher_verified: false,
            publisher_id: None,
            signature_status: "unsigned".to_string(),
        });
    };
    let trusted = load_trusted_publisher_keys(search_dirs)?;
    verify_publisher_signature_bytes(raw_sig, manifest, manifest_sha256, &trusted)
}

pub(crate) fn remove_quietly(path: &Path) {
    let _ = fs::remove_dir_all(path);
}

pub(crate) fn unique_suffix() -> String {
    use std::sync::atomic::{AtomicU64, Ordering};
    static SEQ: AtomicU64 = AtomicU64::new(0);
    let seq = SEQ.fetch_add(1, Ordering::Relaxed);
    format!(
        "{}-{}-{seq}",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0)
    )
}

/// 列出 staging 下的全部文件（相对路径，POSIX）。
fn entries_on_disk(root: &Path) -> Result<Vec<String>, String> {
    let mut names: Vec<String> = Vec::new();
    for entry in WalkDir::new(root).follow_links(false) {
        let entry = entry.ctx("[skill_bundle] walk failed")?;
        if !entry.file_type().is_file() {
            continue;
        }
        let relative = entry
            .path()
            .strip_prefix(root)
            .ctx("[skill_bundle] strip_prefix failed")?
            .to_string_lossy()
            .replace('\\', "/");
        names.push(relative);
    }
    Ok(names)
}

fn stage_skill_directory(
    id: &str,
    source_root: &Path,
    staging: &Path,
    files: &mut Vec<BundleFileRef>,
    total_bytes: &mut u64,
) -> Result<(), String> {
    crate::agent_gate_policy::validate_safe_single_segment(id, "skill_id")
        .ctx("[skill_bundle] invalid skill id")?;
    let skill_dir = source_root.join(id);
    reject_symlink_or_reparse_fail_closed(&skill_dir, "skill directory")?;
    if !skill_dir.is_dir() {
        return Err(format!("[skill_bundle] skill not found: {id}"));
    }
    let mut relative_paths: Vec<String> = Vec::new();
    for entry in WalkDir::new(&skill_dir)
        .follow_links(false)
        .into_iter()
        .filter_entry(|e| {
            e.depth() == 0
                || (!e.path_is_symlink()
                    && !crate::agent_gate_policy::is_symlink_or_reparse_point(e.path()))
        })
    {
        let entry = entry.ctx("[skill_bundle] walk failed")?;
        if !entry.file_type().is_file() {
            continue;
        }
        let relative = entry
            .path()
            .strip_prefix(&skill_dir)
            .ctx("[skill_bundle] strip_prefix failed")?
            .to_string_lossy()
            .replace('\\', "/");
        relative_paths.push(relative);
    }
    relative_paths.sort();

    for relative in relative_paths {
        let bundle_path = format!("{SKILL_BUNDLE_SKILLS_DIR}/{id}/{relative}");
        validate_entry_name(&bundle_path)?;
        if is_executable_name(&bundle_path) {
            return Err(format!(
                "[skill_bundle] executable entry cannot be exported: {bundle_path}"
            ));
        }
        if !is_allowed_name(&bundle_path) {
            return Err(format!(
                "[skill_bundle] entry outside extension allowlist: {bundle_path}"
            ));
        }
        let bytes = match fs::read(skill_dir.join(&relative)) {
            Ok(bytes) => bytes,
            Err(e) => return Err(format!("[skill_bundle] read {relative} failed: {e}")),
        };
        *total_bytes += bytes.len() as u64;
        if *total_bytes > MAX_BYTES {
            return Err(format!(
                "[skill_bundle] bundle size exceeds MAX_BYTES={MAX_BYTES}"
            ));
        }
        let destination = staging.join(&bundle_path);
        if let Some(parent) = destination.parent() {
            fs::create_dir_all(parent).ctx("[skill_bundle] create staging dir failed")?;
        }
        if let Err(e) = fs::write(&destination, &bytes) {
            return Err(format!("[skill_bundle] stage {bundle_path} failed: {e}"));
        }
        files.push(BundleFileRef {
            path: bundle_path,
            hash: archive::block_hash(&bytes),
            size: bytes.len() as u64,
        });
    }
    Ok(())
}

fn write_bundle_zip_and_sidecar(
    staging: &Path,
    dest_path: &Path,
    encoded_manifest: &[u8],
) -> Result<String, String> {
    reject_symlink_or_reparse_fail_closed(dest_path, "destination bundle")?;
    let sidecar_path = std::path::PathBuf::from(format!("{}.sha256", dest_path.display()));
    reject_symlink_or_reparse_fail_closed(&sidecar_path, "destination sidecar")?;
    if let Some(parent) = dest_path.parent() {
        fs::create_dir_all(parent).ctx("[skill_bundle] create destination dir failed")?;
    }
    let (sink, mut staged_zip) =
        match crate::commands::fs_atomic_batch::StagedBytes::create_staged_file(dest_path, None) {
            Ok(pair) => pair,
            Err(e) => {
                return Err(format!(
                    "[skill_bundle] create temp for {} failed: {e}",
                    dest_path.display()
                ));
            }
        };
    let mut writer = zip::ZipWriter::new(sink);
    let options = zip::write::SimpleFileOptions::default()
        .compression_method(zip::CompressionMethod::Deflated);

    let mut names: Vec<String> = entries_on_disk(staging)?;
    names.sort();
    for name in names {
        let bytes = match fs::read(staging.join(&name)) {
            Ok(bytes) => bytes,
            Err(e) => return Err(format!("[skill_bundle] read staged {name} failed: {e}")),
        };
        if let Err(e) = writer.start_file(name.clone(), options) {
            return Err(format!("[skill_bundle] zip start_file {name} failed: {e}"));
        }
        if let Err(e) = writer.write_all(&bytes) {
            return Err(format!("[skill_bundle] zip write {name} failed: {e}"));
        }
    }
    let file = writer.finish().ctx("[skill_bundle] zip finish failed")?;
    file.sync_all().ctx("[skill_bundle] zip sync failed")?;
    drop(file);

    ctx_path_failed(
        staged_zip.commit(dest_path, |from, to| fs::rename(from, to)),
        "commit",
        dest_path,
    )?;

    let manifest_sha256 = manifest_sha256_of(encoded_manifest);
    write_checksum_sidecar(dest_path, &manifest_sha256)?;
    Ok(manifest_sha256)
}

pub(crate) fn export_impl(
    skill_ids: &[String],
    source_root: &Path,
    dest_path: &Path,
) -> Result<SkillBundleExportResult, String> {
    crate::fs_scope::assert_path(source_root, crate::fs_scope::Access::Read)?;
    crate::fs_scope::assert_path(dest_path, crate::fs_scope::Access::Write)?;

    if !source_root.is_dir() {
        return Err(format!(
            "[skill_bundle] source root is not a directory: {}",
            source_root.display()
        ));
    }

    let mut ids: Vec<String> = skill_ids.iter().map(|id| id.trim().to_string()).collect();
    ids.retain(|id| !id.is_empty());
    ids.sort();
    ids.dedup();
    if ids.is_empty() {
        return Err("[skill_bundle] skill_ids must not be empty".to_string());
    }

    let _mutation = crate::commands::fs::lock_file_mutations().ctx_sep("[skill_bundle] ", "")?;
    let staging = std::env::temp_dir().join(format!("nbskill-export-{}", unique_suffix()));
    remove_quietly(&staging);

    let outcome = (|| -> Result<SkillBundleExportResult, String> {
        let mut files: Vec<BundleFileRef> = Vec::new();
        let mut total_bytes: u64 = 0;

        for id in &ids {
            stage_skill_directory(id, source_root, &staging, &mut files, &mut total_bytes)?;
        }

        files.sort_by(|a, b| a.path.cmp(&b.path));

        // 内容指纹复用 TASK-004 的块寻址原语（staging 此刻只含 skills/，故 digest 覆盖技能内容）。
        let content_hash = archive::build_manifest(&staging)?.content_digest;

        let primary = ids.first().cloned().unwrap_or_default();
        let manifest = SkillBundleManifest {
            schema: SKILL_BUNDLE_SCHEMA.to_string(),
            schema_version: SKILL_BUNDLE_SCHEMA_VERSION,
            id: primary.clone(),
            name: primary.clone(),
            version: env!("CARGO_PKG_VERSION").to_string(),
            content_hash: content_hash.clone(),
            source: "niko-buddy-local".to_string(),
            // 导出侧同样如实标注：本地产物不等于可信内容。
            trust_level: SKILL_BUNDLE_TRUST_UNTRUSTED.to_string(),
            min_nb_version: env!("CARGO_PKG_VERSION").to_string(),
            deps: Vec::new(),
            allowlist: SkillBundleAllowlist {
                readable_state: Vec::new(),
                writable_artifacts: Vec::new(),
            },
            files: files.clone(),
        };
        validate_manifest(&manifest)?;

        let encoded =
            serde_json::to_vec_pretty(&manifest).ctx("[skill_bundle] serialize manifest failed")?;
        fs::write(staging.join(SKILL_BUNDLE_MANIFEST_FILE), &encoded)
            .ctx("[skill_bundle] write manifest failed")?;

        let manifest_sha256 = write_bundle_zip_and_sidecar(&staging, dest_path, &encoded)?;

        Ok(SkillBundleExportResult {
            bundle_path: dest_path.to_string_lossy().replace('\\', "/"),
            id: manifest.id.clone(),
            version: manifest.version.clone(),
            content_hash,
            manifest_sha256,
            file_count: files.len(),
            total_bytes,
        })
    })();

    remove_quietly(&staging);
    outcome
}

#[cfg(test)]
pub(crate) fn verify_impl(bundle_path: &Path) -> Result<SkillBundleVerifyResult, String> {
    verify_impl_with_trusted_dirs(bundle_path, &[])
}

pub(crate) fn verify_impl_with_trusted_dirs(
    bundle_path: &Path,
    trusted_dirs: &[&Path],
) -> Result<SkillBundleVerifyResult, String> {
    crate::fs_scope::assert_path(bundle_path, crate::fs_scope::Access::Read)?;
    let (entries, total_bytes) = read_bundle_entries(bundle_path)?;
    let mut rejected: Vec<String> = Vec::new();
    let mut mismatched: Vec<String> = Vec::new();

    let raw_manifest =
        manifest_bytes(&entries).ok_or_msg("[skill_bundle] manifest.json missing from bundle")?;
    let manifest: SkillBundleManifest =
        serde_json::from_slice(raw_manifest).ctx("[skill_bundle] manifest parse failed")?;
    if let Err(reason) = validate_manifest(&manifest) {
        rejected.push(reason);
    }
    match version_at_least(env!("CARGO_PKG_VERSION"), &manifest.min_nb_version) {
        Ok(true) => {}
        Ok(false) => {
            rejected.push(format!(
                "[skill_bundle] requires Niko Buddy >= {}, current {}",
                manifest.min_nb_version,
                env!("CARGO_PKG_VERSION")
            ));
        }
        Err(reason) => {
            if !rejected.iter().any(|existing| existing == &reason) {
                rejected.push(reason);
            }
        }
    }

    let declared_paths: HashSet<&str> = manifest.files.iter().map(|f| f.path.as_str()).collect();
    for (entry_name, _) in &entries {
        if entry_name != SKILL_BUNDLE_MANIFEST_FILE
            && entry_name != SKILL_BUNDLE_SIGNATURE_FILE
            && !declared_paths.contains(entry_name.as_str())
        {
            rejected.push(format!(
                "[skill_bundle] undeclared archive entry rejected: {entry_name}"
            ));
        }
    }

    let staging = std::env::temp_dir().join(format!("nbskill-verify-{}", unique_suffix()));
    let result = (|| -> Result<SkillBundleVerifyResult, String> {
        write_entries_to(&entries, &staging)?;

        let skills_root = staging.join(SKILL_BUNDLE_SKILLS_DIR);
        if skills_root.is_dir() {
            let actual = archive::build_manifest(&skills_root)?;
            if actual.content_digest != manifest.content_hash {
                mismatched.push(format!(
                    "{SKILL_BUNDLE_SKILLS_DIR}/ (content_hash expected {} got {})",
                    manifest.content_hash, actual.content_digest
                ));
            }
        } else {
            rejected.push(format!(
                "[skill_bundle] {SKILL_BUNDLE_SKILLS_DIR}/ missing from bundle"
            ));
        }

        for file in &manifest.files {
            let on_disk = staging.join(&file.path);
            if !on_disk.is_file() {
                mismatched.push(format!("{} (missing)", file.path));
                continue;
            }
            let bytes = match fs::read(&on_disk) {
                Ok(bytes) => bytes,
                Err(e) => return Err(format!("[skill_bundle] read {} failed: {e}", file.path)),
            };
            if archive::block_hash(&bytes) != file.hash || bytes.len() as u64 != file.size {
                mismatched.push(file.path.clone());
            }
        }

        let manifest_sha256 = manifest_sha256_of(raw_manifest);
        match parse_sidecar_checksum(bundle_path) {
            Some(expected) if expected == manifest_sha256 => {}
            Some(expected) => rejected.push(format!(
                "[skill_bundle] manifest sha256 sidecar mismatch (expected {expected}, got {manifest_sha256})"
            )),
            None => rejected.push(
                "[skill_bundle] manifest sha256 sidecar missing — cannot confirm manifest integrity"
                    .to_string(),
            ),
        }

        // 安全边界（D9.2）：仅从宿主受控目录（app_data_dir/skill_bundle 与显式 dest_root）加载 trusted-publishers.json，
        // 绝不读取外部不受信任的 bundle_dir。
        let sig_outcome =
            match evaluate_publisher_signature(&entries, &manifest, &manifest_sha256, trusted_dirs)
            {
                Ok(outcome) => outcome,
                Err(reason) => {
                    let status = if reason.contains("has been revoked") {
                        "revoked"
                    } else {
                        "invalid"
                    };
                    rejected.push(reason);
                    PublisherSignatureOutcome {
                        publisher_verified: false,
                        publisher_id: None,
                        signature_status: status.to_string(),
                    }
                }
            };

        Ok(SkillBundleVerifyResult {
            ok: mismatched.is_empty() && rejected.is_empty(),
            schema_version: manifest.schema_version,
            trust_level: SKILL_BUNDLE_TRUST_UNTRUSTED.to_string(),
            manifest_sha256,
            content_hash: manifest.content_hash.clone(),
            mismatched,
            rejected,
            entry_count: entries.len() as u32,
            total_bytes,
            publisher_verified: sig_outcome.publisher_verified,
            publisher_id: sig_outcome.publisher_id,
            signature_status: sig_outcome.signature_status,
            manifest: Some(manifest.clone()),
        })
    })();

    remove_quietly(&staging);
    result
}

fn authorize_import_destination(
    dest_root: &Path,
    install_dir: &Path,
    confirmed: bool,
) -> Result<(), String> {
    let (raw_segs, folded_segs) =
        crate::agent_gate_policy::normalized_lower_segments(&install_dir.to_string_lossy());
    let has_novel_seg = raw_segs
        .iter()
        .chain(folded_segs.iter())
        .any(|seg| seg == ".novel");
    let target = crate::canon::write_authority::classify_target(install_dir);
    let decision = may_write(WriteSource::SkillImport, install_dir);
    let effective_decision =
        if target == crate::canon::write_authority::WriteTarget::UserAssetBody && !has_novel_seg {
            decision
        } else {
            WriteDecision::Deny
        };
    // 审计流（TASK-002 契约）：记录 (source, target, decision, path) 四元组。
    log::info!(
        "{}",
        crate::canon::write_authority::audit_line(&crate::canon::write_authority::audit_record(
            WriteSource::SkillImport,
            install_dir,
            effective_decision,
        ))
    );
    if !effective_decision.is_permitted() {
        return Err(format!(
            "[skill_bundle] write denied by write_authority for {} (skill import may only target user-assets, never QM/, canon/, .novel/, or arbitrary paths)",
            install_dir.display()
        ));
    }
    if effective_decision == WriteDecision::RequireGate && !confirmed {
        return Err(
            "[skill_bundle] user confirmation required before importing an untrusted bundle"
                .to_string(),
        );
    }

    crate::agent_gate_policy::assert_no_symlink_in_ancestors(dest_root, install_dir)
        .ctx("[skill_bundle] symlink rejected")
}

fn verify_staged_bundle_and_sidecar(
    bundle_path: &Path,
    staging: &Path,
    manifest: &SkillBundleManifest,
    raw_manifest: &[u8],
) -> Result<String, String> {
    let skills_root = staging.join(SKILL_BUNDLE_SKILLS_DIR);
    if !skills_root.is_dir() {
        return Err(format!(
            "[skill_bundle] {SKILL_BUNDLE_SKILLS_DIR}/ missing from bundle"
        ));
    }
    let actual = archive::build_manifest(&skills_root)?;
    if actual.content_digest != manifest.content_hash {
        return Err(format!(
            "[skill_bundle] content_hash mismatch (expected {} got {}) — import rolled back",
            manifest.content_hash, actual.content_digest
        ));
    }
    for file in &manifest.files {
        let on_disk = staging.join(&file.path);
        if !on_disk.is_file() {
            return Err(format!(
                "[skill_bundle] manifest file missing on disk: {} — import rolled back",
                file.path
            ));
        }
        let bytes = match fs::read(&on_disk) {
            Ok(bytes) => bytes,
            Err(e) => return Err(format!("[skill_bundle] read {} failed: {e}", file.path)),
        };
        if archive::block_hash(&bytes) != file.hash || bytes.len() as u64 != file.size {
            return Err(format!(
                "[skill_bundle] per-file hash mismatch: {} — import rolled back",
                file.path
            ));
        }
    }

    // 条目与内容哈希校验全部通过后再强制校对 sidecar（缺失或错配均拒绝并回滚 staging）。
    let manifest_sha256 = manifest_sha256_of(raw_manifest);
    match parse_sidecar_checksum(bundle_path) {
        Some(expected) if expected == manifest_sha256 => Ok(manifest_sha256),
        Some(expected) => Err(format!(
            "[skill_bundle] manifest sha256 sidecar mismatch (expected {expected}, got {manifest_sha256}) — import rolled back"
        )),
        None => Err(
            "[skill_bundle] manifest sha256 sidecar missing — refusing unverified import"
                .to_string(),
        ),
    }
}

#[cfg(test)]
pub(crate) fn import_impl(
    bundle_path: &Path,
    dest_root: &Path,
    confirmed: bool,
) -> Result<SkillBundleImportResult, String> {
    import_impl_with_trusted_dirs(bundle_path, dest_root, confirmed, &[])
}

pub(crate) fn import_impl_with_trusted_dirs(
    bundle_path: &Path,
    dest_root: &Path,
    confirmed: bool,
    extra_trusted_dirs: &[&Path],
) -> Result<SkillBundleImportResult, String> {
    crate::fs_scope::assert_path(bundle_path, crate::fs_scope::Access::Read)?;
    crate::fs_scope::assert_path(dest_root, crate::fs_scope::Access::Write)?;
    let (entries, total_bytes) = read_bundle_entries(bundle_path)?;

    let raw_manifest =
        manifest_bytes(&entries).ok_or_msg("[skill_bundle] manifest.json missing from bundle")?;
    let manifest: SkillBundleManifest =
        serde_json::from_slice(raw_manifest).ctx("[skill_bundle] manifest parse failed")?;
    validate_manifest(&manifest)?;

    if !version_at_least(env!("CARGO_PKG_VERSION"), &manifest.min_nb_version)? {
        return Err(format!(
            "[skill_bundle] requires Niko Buddy >= {}, current {}",
            manifest.min_nb_version,
            env!("CARGO_PKG_VERSION")
        ));
    }

    // 严禁未在 manifest.files[] 声明的额外条目进入 staging 或安装目录。
    let declared_paths: HashSet<&str> = manifest.files.iter().map(|f| f.path.as_str()).collect();
    for (entry_name, _) in &entries {
        if entry_name == SKILL_BUNDLE_MANIFEST_FILE || entry_name == SKILL_BUNDLE_SIGNATURE_FILE {
            continue;
        }
        if !declared_paths.contains(entry_name.as_str()) {
            return Err(format!(
                "[skill_bundle] undeclared archive entry rejected: {entry_name}"
            ));
        }
    }

    // 写入权威（TASK-002）：最终落点在用户资产域，但先经 fail-closed 判定。
    let install_dir = dest_root
        .join("skill_bundle")
        .join(&manifest.id)
        .join(&manifest.version);
    authorize_import_destination(dest_root, &install_dir, confirmed)?;

    // 写阶段持有进程级 FILE_MUTATION_LOCK（T4），防止并发导入同一技能目录竞态。
    let _mutation = crate::commands::fs::lock_file_mutations().ctx_sep("[skill_bundle] ", "")?;
    // #138.P2d: 在持锁状态下清扫崩溃残留的 `.staging-*` 目录（不触碰符号链接）。
    if let Ok(entries_iter) = fs::read_dir(dest_root) {
        for p in entries_iter
            .flatten()
            .filter(|e| e.file_name().to_str().is_some_and(|s| s.starts_with(".staging-")))
            .map(|e| e.path())
        {
            if fs::symlink_metadata(&p).is_ok_and(|m| {
                !crate::agent_gate_policy::metadata_is_symlink_or_reparse_point(&m) && m.is_dir()
            }) {
                let _ = fs::remove_dir_all(&p);
            }
        }
    }

    if install_dir.exists() || fs::symlink_metadata(&install_dir).is_ok() {
        return Err(format!(
            "[skill_bundle] target already installed: {}",
            install_dir.display()
        ));
    }

    let staging = dest_root.join(format!(".staging-{}", unique_suffix()));
    // staging 与 install_dir 同卷（同在 dest_root 下），故 promote 的 rename 是原子的。
    let outcome = (|| -> Result<SkillBundleImportResult, String> {
        write_entries_to(&entries, &staging)?;
        let manifest_sha256 =
            verify_staged_bundle_and_sidecar(bundle_path, &staging, &manifest, raw_manifest)?;
        // 安全边界（D9.2）：生产调用必传宿主受控 `extra_trusted_dirs`（位于 `app_data_dir/skill_bundle`），
        // 此时绝不回退扫描用户可写的 `dest_root` 或外部 `bundle_dir`；仅无宿主目录的单测回退 `dest_root`。
        let mut search_dirs: Vec<&Path> = extra_trusted_dirs.to_vec();
        if search_dirs.is_empty() {
            search_dirs.push(dest_root);
        }
        let sig_outcome =
            evaluate_publisher_signature(&entries, &manifest, &manifest_sha256, &search_dirs)?;

        // 导入器盖章：不采信包内自述的 trust_level（即使通过发布者签名验签仍保持 untrusted，等待人工复核）。
        let mut warnings: Vec<String> = Vec::new();
        if manifest.trust_level != SKILL_BUNDLE_TRUST_UNTRUSTED {
            warnings.push(format!(
                "[skill_bundle] bundle claimed trust_level={} but the importer stamps every bundle as {}",
                manifest.trust_level, SKILL_BUNDLE_TRUST_UNTRUSTED
            ));
        }
        if sig_outcome.signature_status == "verified_untrusted_key" {
            warnings.push(format!(
                "[skill_bundle] bundle carries a valid Ed25519 signature from '{}' whose public key is not in local trusted-publishers.json",
                sig_outcome.publisher_id.as_deref().unwrap_or("unknown")
            ));
        }
        warnings.push(
            "[skill_bundle] skills are untrusted prompt material: they must not override the gate order Consistency(P0) > Anti-AI(P1) > Quality(P2)"
                .to_string(),
        );

        if let Some(parent) = install_dir.parent() {
            fs::create_dir_all(parent).ctx("[skill_bundle] create install parent failed")?;
        }
        if let Err(e) = fs::rename(&staging, &install_dir) {
            return Err(format!(
                "[skill_bundle] atomic promote {} -> {} failed: {e}",
                staging.display(),
                install_dir.display()
            ));
        }

        Ok(SkillBundleImportResult {
            ok: true,
            id: manifest.id.clone(),
            name: manifest.name.clone(),
            version: manifest.version.clone(),
            trust_level: SKILL_BUNDLE_TRUST_UNTRUSTED.to_string(),
            installed_dir: install_dir.to_string_lossy().replace('\\', "/"),
            content_hash: manifest.content_hash.clone(),
            manifest_sha256,
            file_count: manifest.files.len(),
            total_bytes,
            readable_state: manifest.allowlist.readable_state.clone(),
            writable_artifacts: manifest.allowlist.writable_artifacts.clone(),
            publisher_verified: sig_outcome.publisher_verified,
            publisher_id: sig_outcome.publisher_id,
            signature_status: sig_outcome.signature_status,
            warnings,
        })
    })();

    if outcome.is_err() {
        remove_quietly(&staging);
    }
    outcome
}

#[cfg(test)]
#[path = "skill_bundle_io_tests.rs"]
mod w30_coverage_tests;

#[cfg(test)]
#[path = "skill_bundle_io_w3b_tests.rs"]
mod w3b_tests;

#[cfg(test)]
#[path = "skill_bundle_io_w3c2_tests.rs"]
mod w3c2_tests;

#[cfg(test)]
#[path = "skill_bundle_io_w3c3_tests.rs"]
mod w3c3_tests;

#[cfg(test)]
#[path = "skill_bundle_io_w3c5_tests.rs"]
mod w3c5_tests;
