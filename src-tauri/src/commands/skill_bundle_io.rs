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

/// 原始 ZIP Central Directory 重名扫描（在 `ZipArchive::new` 静默去重前 fail-closed 拦截完全重名或大小写碰撞条目）。
fn assert_no_raw_duplicate_zip_entries(bundle_path: &Path) -> Result<(), String> {
    use std::io::{Seek, SeekFrom};
    let mut file = fs::File::open(bundle_path)
        .map_err(|e| format!("[skill_bundle] open {} failed: {e}", bundle_path.display()))?;
    let file_len = file
        .metadata()
        .map_err(|e| format!("[skill_bundle] stat {} failed: {e}", bundle_path.display()))?
        .len();
    if file_len < 22 {
        return Ok(());
    }
    let tail_len = file_len.min(65_557) as usize;
    let tail_start = file_len - tail_len as u64;
    file.seek(SeekFrom::Start(tail_start))
        .map_err(|e| format!("[skill_bundle] seek zip EOCD failed: {e}"))?;
    let mut tail = vec![0u8; tail_len];
    file.read_exact(&mut tail)
        .map_err(|e| format!("[skill_bundle] read zip EOCD failed: {e}"))?;
    let Some(eocd_rel) = (0..=tail_len - 22)
        .rev()
        .find(|&i| tail[i..i + 4] == [0x50, 0x4b, 0x05, 0x06])
    else {
        return Ok(());
    };
    let entry_count = u16::from_le_bytes([tail[eocd_rel + 10], tail[eocd_rel + 11]]) as usize;
    let cd_size = u32::from_le_bytes([
        tail[eocd_rel + 12],
        tail[eocd_rel + 13],
        tail[eocd_rel + 14],
        tail[eocd_rel + 15],
    ]) as usize;
    let cd_offset = u32::from_le_bytes([
        tail[eocd_rel + 16],
        tail[eocd_rel + 17],
        tail[eocd_rel + 18],
        tail[eocd_rel + 19],
    ]) as u64;
    if entry_count == 0xffff || cd_size == 0xffff_ffff || cd_offset == 0xffff_ffff {
        return Ok(());
    }
    if entry_count > MAX_ENTRIES as usize {
        return Err(format!(
            "[skill_bundle] archive has {entry_count} entries, exceeds MAX_ENTRIES={MAX_ENTRIES}"
        ));
    }
    if cd_offset.saturating_add(cd_size as u64) > file_len || cd_size > 16 * 1024 * 1024 {
        return Ok(());
    }
    file.seek(SeekFrom::Start(cd_offset))
        .map_err(|e| format!("[skill_bundle] seek zip central directory failed: {e}"))?;
    let mut cd = vec![0u8; cd_size];
    file.read_exact(&mut cd)
        .map_err(|e| format!("[skill_bundle] read zip central directory failed: {e}"))?;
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
    let file = fs::File::open(bundle_path)
        .map_err(|e| format!("[skill_bundle] open {} failed: {e}", bundle_path.display()))?;
    let mut zip = zip::ZipArchive::new(file)
        .map_err(|e| format!("[skill_bundle] not a readable zip archive: {e}"))?;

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
        let entry = zip
            .by_index(index)
            .map_err(|e| format!("[skill_bundle] read entry #{index} failed: {e}"))?;
        if entry.is_dir() {
            continue;
        }
        let compressed_size = entry.compressed_size();
        let raw_name = entry
            .name()
            .map_err(|e| format!("[skill_bundle] invalid entry name #{index}: {e}"))?
            .into_owned();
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
        entry
            .take(remaining.saturating_add(1))
            .read_to_end(&mut buffer)
            .map_err(|e| format!("[skill_bundle] read entry {raw_name} failed: {e}"))?;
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
    fs::create_dir_all(staging)
        .map_err(|e| format!("[skill_bundle] create staging failed: {e}"))?;
    let mut written: Vec<String> = Vec::new();
    for (name, bytes) in entries {
        let destination = staging.join(name);
        if let Some(parent) = destination.parent() {
            fs::create_dir_all(parent)
                .map_err(|e| format!("[skill_bundle] create {} failed: {e}", parent.display()))?;
        }
        fs::write(&destination, bytes)
            .map_err(|e| format!("[skill_bundle] write {} failed: {e}", destination.display()))?;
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
        let raw = fs::read(&registry_path).map_err(|e| {
            format!(
                "[skill_bundle] failed to read trusted-publishers registry '{}': {e}",
                registry_path.display()
            )
        })?;
        let mut parsed = serde_json::from_slice::<Vec<TrustedPublisherKey>>(&raw).map_err(|e| {
            format!(
                "[skill_bundle] trusted-publishers registry parse failed '{}': {e}",
                registry_path.display()
            )
        })?;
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
        .map_err(|e| format!("[skill_bundle] invalid base64 public_key: {e}"))?;
    if pk_bytes.len() != 32 {
        return Err(format!(
            "[skill_bundle] invalid Ed25519 public key length {} (expected 32 bytes)",
            pk_bytes.len()
        ));
    }
    let _mutation =
        crate::commands::fs::lock_file_mutations().map_err(|e| format!("[skill_bundle] {e}"))?;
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
    fs::create_dir_all(trust_root)
        .map_err(|e| format!("[skill_bundle] create trust root failed: {e}"))?;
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
        .map_err(|e| format!("[skill_bundle] serialize trusted publishers failed: {e}"))?;
    encoded.push(b'\n');
    crate::commands::fs::write_atomic_physical_bytes(&registry_path, &encoded)
        .map_err(|e| format!("[skill_bundle] write trusted publishers failed: {e}"))?;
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
    let _mutation =
        crate::commands::fs::lock_file_mutations().map_err(|e| format!("[skill_bundle] {e}"))?;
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
                .map_err(|e| format!("[skill_bundle] serialize trusted publishers failed: {e}"))?;
            encoded.push(b'\n');
            crate::commands::fs::write_atomic_physical_bytes(&registry_path, &encoded)
                .map_err(|e| format!("[skill_bundle] write trusted publishers failed: {e}"))?;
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
        let entry = entry.map_err(|e| format!("[skill_bundle] walk failed: {e}"))?;
        if !entry.file_type().is_file() {
            continue;
        }
        let relative = entry
            .path()
            .strip_prefix(root)
            .map_err(|e| format!("[skill_bundle] strip_prefix failed: {e}"))?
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
        .map_err(|e| format!("[skill_bundle] invalid skill id: {e}"))?;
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
        let entry = entry.map_err(|e| format!("[skill_bundle] walk failed: {e}"))?;
        if !entry.file_type().is_file() {
            continue;
        }
        let relative = entry
            .path()
            .strip_prefix(&skill_dir)
            .map_err(|e| format!("[skill_bundle] strip_prefix failed: {e}"))?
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
        let bytes = fs::read(skill_dir.join(&relative))
            .map_err(|e| format!("[skill_bundle] read {relative} failed: {e}"))?;
        *total_bytes += bytes.len() as u64;
        if *total_bytes > MAX_BYTES {
            return Err(format!(
                "[skill_bundle] bundle size exceeds MAX_BYTES={MAX_BYTES}"
            ));
        }
        let destination = staging.join(&bundle_path);
        if let Some(parent) = destination.parent() {
            fs::create_dir_all(parent)
                .map_err(|e| format!("[skill_bundle] create staging dir failed: {e}"))?;
        }
        fs::write(&destination, &bytes)
            .map_err(|e| format!("[skill_bundle] stage {bundle_path} failed: {e}"))?;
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
        fs::create_dir_all(parent)
            .map_err(|e| format!("[skill_bundle] create destination dir failed: {e}"))?;
    }
    let (sink, mut staged_zip) =
        crate::commands::fs_atomic_batch::StagedBytes::create_staged_file(dest_path, None)
            .map_err(|e| {
                format!(
                    "[skill_bundle] create temp for {} failed: {e}",
                    dest_path.display()
                )
            })?;
    let mut writer = zip::ZipWriter::new(sink);
    let options = zip::write::SimpleFileOptions::default()
        .compression_method(zip::CompressionMethod::Deflated);

    let mut names: Vec<String> = entries_on_disk(staging)?;
    names.sort();
    for name in names {
        let bytes = fs::read(staging.join(&name))
            .map_err(|e| format!("[skill_bundle] read staged {name} failed: {e}"))?;
        writer
            .start_file(name.clone(), options)
            .map_err(|e| format!("[skill_bundle] zip start_file {name} failed: {e}"))?;
        writer
            .write_all(&bytes)
            .map_err(|e| format!("[skill_bundle] zip write {name} failed: {e}"))?;
    }
    let file = writer
        .finish()
        .map_err(|e| format!("[skill_bundle] zip finish failed: {e}"))?;
    file.sync_all()
        .map_err(|e| format!("[skill_bundle] zip sync failed: {e}"))?;
    drop(file);

    staged_zip
        .commit(dest_path, |from, to| fs::rename(from, to))
        .map_err(|e| format!("[skill_bundle] commit {} failed: {e}", dest_path.display()))?;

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

    let _mutation =
        crate::commands::fs::lock_file_mutations().map_err(|e| format!("[skill_bundle] {e}"))?;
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

        let encoded = serde_json::to_vec_pretty(&manifest)
            .map_err(|e| format!("[skill_bundle] serialize manifest failed: {e}"))?;
        fs::write(staging.join(SKILL_BUNDLE_MANIFEST_FILE), &encoded)
            .map_err(|e| format!("[skill_bundle] write manifest failed: {e}"))?;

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

    let raw_manifest = manifest_bytes(&entries).ok_or_else(|| {
        format!("[skill_bundle] {SKILL_BUNDLE_MANIFEST_FILE} missing from bundle")
    })?;
    let manifest: SkillBundleManifest = serde_json::from_slice(raw_manifest)
        .map_err(|e| format!("[skill_bundle] manifest parse failed: {e}"))?;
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
            let bytes = fs::read(&on_disk)
                .map_err(|e| format!("[skill_bundle] read {} failed: {e}", file.path))?;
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
        .map_err(|e| format!("[skill_bundle] symlink rejected: {e}"))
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
        let bytes = fs::read(&on_disk)
            .map_err(|e| format!("[skill_bundle] read {} failed: {e}", file.path))?;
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

    let raw_manifest = manifest_bytes(&entries).ok_or_else(|| {
        format!("[skill_bundle] {SKILL_BUNDLE_MANIFEST_FILE} missing from bundle")
    })?;
    let manifest: SkillBundleManifest = serde_json::from_slice(raw_manifest)
        .map_err(|e| format!("[skill_bundle] manifest parse failed: {e}"))?;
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
    let _mutation =
        crate::commands::fs::lock_file_mutations().map_err(|e| format!("[skill_bundle] {e}"))?;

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
            fs::create_dir_all(parent)
                .map_err(|e| format!("[skill_bundle] create install parent failed: {e}"))?;
        }
        fs::rename(&staging, &install_dir).map_err(|e| {
            format!(
                "[skill_bundle] atomic promote {} -> {} failed: {e}",
                staging.display(),
                install_dir.display()
            )
        })?;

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
mod w30_coverage_tests {
    use super::*;
    use std::path::PathBuf;

    struct TempDirGuard {
        path: PathBuf,
        junctions: Vec<PathBuf>,
    }

    impl TempDirGuard {
        fn new(tag: &str) -> Self {
            let path = std::env::temp_dir().join(format!(
                "nb-w30-sbio-{tag}-{}-{}",
                std::process::id(),
                uuid::Uuid::new_v4().simple()
            ));
            fs::create_dir_all(&path).expect("create temp dir");
            Self {
                path,
                junctions: Vec::new(),
            }
        }

        #[cfg(any(windows, unix))]
        fn register_junction(&mut self, link: PathBuf) {
            self.junctions.push(link);
        }
    }

    impl Drop for TempDirGuard {
        fn drop(&mut self) {
            for link in self.junctions.drain(..).rev() {
                #[cfg(windows)]
                let _ = fs::remove_dir(&link);
                #[cfg(not(windows))]
                let _ = fs::remove_file(&link);
            }
            let _ = fs::remove_dir_all(&self.path);
        }
    }

    #[cfg(any(windows, unix))]
    fn create_dir_junction(target: &Path, link: &Path) -> bool {
        if let Some(parent) = link.parent() {
            let _ = fs::create_dir_all(parent);
        }
        #[cfg(windows)]
        {
            std::process::Command::new("cmd")
                .args([
                    "/C",
                    "mklink",
                    "/J",
                    &link.to_string_lossy(),
                    &target.to_string_lossy(),
                ])
                .output()
                .map(|o| o.status.success())
                .unwrap_or(false)
        }
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(target, link).is_ok()
        }
    }

    fn write_zip_entries(
        dest: &Path,
        entries: &[(&str, &[u8])],
        dirs: &[&str],
        method: zip::CompressionMethod,
    ) {
        let file = fs::File::create(dest).expect("create zip");
        let mut writer = zip::ZipWriter::new(file);
        let opts = zip::write::SimpleFileOptions::default().compression_method(method);
        for dir in dirs {
            writer.add_directory(*dir, opts).expect("add dir");
        }
        for (name, bytes) in entries {
            writer.start_file(*name, opts).expect("start file");
            writer.write_all(bytes).expect("write bytes");
        }
        writer.finish().expect("finish zip");
    }

    fn sample_manifest(
        id: &str,
        version: &str,
        content_hash: String,
        files: Vec<BundleFileRef>,
        trust_level: &str,
        min_nb_version: &str,
    ) -> SkillBundleManifest {
        SkillBundleManifest {
            schema: SKILL_BUNDLE_SCHEMA.to_string(),
            schema_version: SKILL_BUNDLE_SCHEMA_VERSION,
            id: id.to_string(),
            name: format!("Skill {id}"),
            version: version.to_string(),
            content_hash,
            source: "unit-test".to_string(),
            trust_level: trust_level.to_string(),
            min_nb_version: min_nb_version.to_string(),
            deps: Vec::new(),
            allowlist: SkillBundleAllowlist {
                readable_state: vec!["outline".to_string()],
                writable_artifacts: vec!["drafts/out.md".to_string()],
            },
            files,
        }
    }

    #[test]
    fn read_bundle_entries_rejects_invalid_and_corrupt_archives() {
        let tmp = TempDirGuard::new("read-err");

        let missing_err = read_bundle_entries(&tmp.path.join("missing.zip")).unwrap_err();
        assert!(missing_err.contains("open"));

        let not_zip = tmp.path.join("not.zip");
        fs::write(&not_zip, b"plain text not a zip").unwrap();
        let bad_zip_err = read_bundle_entries(&not_zip).unwrap_err();
        assert!(bad_zip_err.contains("not a readable zip archive"));

        // 超过 MAX_ENTRIES (512)
        let too_many = tmp.path.join("many.zip");
        {
            let file = fs::File::create(&too_many).unwrap();
            let mut writer = zip::ZipWriter::new(file);
            let opts = zip::write::SimpleFileOptions::default()
                .compression_method(zip::CompressionMethod::Stored);
            for i in 0..=(MAX_ENTRIES as usize) {
                writer
                    .start_file(format!("skills/demo/f{i}.md"), opts)
                    .unwrap();
            }
            writer.finish().unwrap();
        }
        let count_err = read_bundle_entries(&too_many).unwrap_err();
        assert!(count_err.contains("MAX_ENTRIES"));

        // 跳过目录条目并正常读取允许扩展名
        let ok_zip = tmp.path.join("with-dir.zip");
        write_zip_entries(
            &ok_zip,
            &[("skills/demo/note.md", b"# hi")],
            &["skills/", "skills/demo/"],
            zip::CompressionMethod::Stored,
        );
        let (entries, total) = read_bundle_entries(&ok_zip).unwrap();
        assert_eq!(entries.len(), 1);
        assert_eq!(total, 4);
        assert!(manifest_bytes(&entries).is_none());

        // 路径穿越条目
        let trav = tmp.path.join("trav.zip");
        write_zip_entries(
            &trav,
            &[("../evil.md", b"x")],
            &[],
            zip::CompressionMethod::Stored,
        );
        assert!(read_bundle_entries(&trav).is_err());

        // 伪造复核收据（大小写不敏感）
        let receipt = tmp.path.join("receipt.zip");
        write_zip_entries(
            &receipt,
            &[("skills/demo/.NB-REVIEW-RECEIPT.JSON", b"{}")],
            &[],
            zip::CompressionMethod::Stored,
        );
        let receipt_err = read_bundle_entries(&receipt).unwrap_err();
        assert!(receipt_err.contains("forged review receipt"));

        // 可执行扩展名
        let exec = tmp.path.join("exec.zip");
        write_zip_entries(
            &exec,
            &[("skills/demo/run.ps1", b"echo hi")],
            &[],
            zip::CompressionMethod::Stored,
        );
        let exec_err = read_bundle_entries(&exec).unwrap_err();
        assert!(exec_err.contains("executable entry rejected"));

        // 白名单外非可执行扩展名
        let disallow = tmp.path.join("disallow.zip");
        write_zip_entries(
            &disallow,
            &[("skills/demo/blob.dat", b"123")],
            &[],
            zip::CompressionMethod::Stored,
        );
        let disallow_err = read_bundle_entries(&disallow).unwrap_err();
        assert!(disallow_err.contains("extension allowlist"));

        // 重复中央目录条目名（当前 zip crate 的 IndexMap 解析会折叠重复项，仅保留后者；若未来不再折叠则由 duplicate zip entry 拦截）
        let dup = tmp.path.join("dup.zip");
        write_zip_entries(
            &dup,
            &[("skills/demo/a.md", b"1"), ("skills/demo/b.md", b"2")],
            &[],
            zip::CompressionMethod::Stored,
        );
        let mut dup_raw = fs::read(&dup).unwrap();
        let needle = b"skills/demo/b.md";
        let repl = b"skills/demo/a.md";
        let mut patched = 0usize;
        let mut idx = 0usize;
        while idx + needle.len() <= dup_raw.len() {
            if &dup_raw[idx..idx + needle.len()] == needle {
                dup_raw[idx..idx + needle.len()].copy_from_slice(repl);
                patched += 1;
                idx += needle.len();
            } else {
                idx += 1;
            }
        }
        assert_eq!(patched, 2, "expected local header + central dir match");
        fs::write(&dup, &dup_raw).unwrap();
        match read_bundle_entries(&dup) {
            Err(dup_err) => assert!(dup_err.contains("duplicate zip entry"), "got: {dup_err}"),
            Ok((entries, total)) => {
                assert_eq!(entries.len(), 1);
                assert_eq!(entries[0].0, "skills/demo/a.md");
                assert_eq!(entries[0].1, b"2");
                assert_eq!(total, 1);
            }
        }

        // 损坏的 deflate 压缩载荷触发 read_to_end 错误
        let corrupt = tmp.path.join("corrupt.zip");
        let payload = "alpha beta gamma delta 0123456789\n".repeat(16);
        write_zip_entries(
            &corrupt,
            &[("skills/demo/big.md", payload.as_bytes())],
            &[],
            zip::CompressionMethod::Deflated,
        );
        let mut raw = fs::read(&corrupt).unwrap();
        assert_eq!(&raw[0..4], b"PK\x03\x04");
        let comp_size = u32::from_le_bytes([raw[18], raw[19], raw[20], raw[21]]) as usize;
        let name_len = u16::from_le_bytes([raw[26], raw[27]]) as usize;
        let extra_len = u16::from_le_bytes([raw[28], raw[29]]) as usize;
        let data_start = 30 + name_len + extra_len;
        assert!(comp_size >= 4);
        for b in &mut raw[data_start..data_start + 4] {
            *b ^= 0xFF;
        }
        fs::write(&corrupt, &raw).unwrap();
        let corrupt_err = read_bundle_entries(&corrupt).unwrap_err();
        assert!(corrupt_err.contains("read entry skills/demo/big.md failed"));
    }

    #[test]
    fn write_entries_and_misc_helpers_cover_success_and_error_paths() {
        let tmp = TempDirGuard::new("helpers");

        // unique_suffix 连续调用唯一
        let s1 = unique_suffix();
        let s2 = unique_suffix();
        assert_ne!(s1, s2);

        // remove_quietly 兼容存在与不存在目录
        let removable = tmp.path.join("to-remove");
        fs::create_dir_all(&removable).unwrap();
        fs::write(removable.join("a.txt"), b"ok").unwrap();
        remove_quietly(&removable);
        assert!(!removable.exists());
        remove_quietly(&removable);

        // write_entries_to: staging 被普通文件阻挡
        let blocker = tmp.path.join("blocker");
        fs::write(&blocker, b"file").unwrap();
        let err1 = write_entries_to(&[], &blocker).unwrap_err();
        assert!(err1.contains("create staging failed"));

        // write_entries_to: 条目父路径被普通文件阻挡
        let st1 = tmp.path.join("st1");
        fs::create_dir_all(&st1).unwrap();
        fs::write(st1.join("skills"), b"not-dir").unwrap();
        let err2 =
            write_entries_to(&[("skills/a.md".to_string(), b"x".to_vec())], &st1).unwrap_err();
        assert!(err2.contains("create"));

        // write_entries_to: 目标路径是已有目录
        let st2 = tmp.path.join("st2");
        fs::create_dir_all(st2.join("skills/a.md")).unwrap();
        let err3 =
            write_entries_to(&[("skills/a.md".to_string(), b"x".to_vec())], &st2).unwrap_err();
        assert!(err3.contains("write"));

        // write_entries_to: 正常写入并按字典序返回
        let st3 = tmp.path.join("st3");
        let entries = vec![
            ("skills/demo/z.md".to_string(), b"z".to_vec()),
            (SKILL_BUNDLE_MANIFEST_FILE.to_string(), b"{}".to_vec()),
            ("skills/demo/a.md".to_string(), b"a".to_vec()),
        ];
        assert_eq!(manifest_bytes(&entries), Some(&b"{}".to_vec()));
        let written = write_entries_to(&entries, &st3).unwrap();
        assert_eq!(
            written,
            vec!["manifest.json", "skills/demo/a.md", "skills/demo/z.md"]
        );

        // entries_on_disk 正常与不存在目录错误
        let mut listed = entries_on_disk(&st3).unwrap();
        listed.sort();
        assert_eq!(listed, written);
        let walk_err = entries_on_disk(&tmp.path.join("nonexistent")).unwrap_err();
        assert!(walk_err.contains("walk failed"));
    }

    #[test]
    fn stage_skill_directory_and_zip_writer_cover_validation_and_limits() {
        #[cfg_attr(not(any(windows, unix)), allow(unused_mut))]
        let mut tmp = TempDirGuard::new("stage");
        let src = tmp.path.join("src");
        let staging = tmp.path.join("staging");
        fs::create_dir_all(&src).unwrap();

        let mut files = Vec::new();
        let mut total = 0u64;

        let bad_id =
            stage_skill_directory("../bad", &src, &staging, &mut files, &mut total).unwrap_err();
        assert!(bad_id.contains("invalid skill id"));

        let missing =
            stage_skill_directory("absent", &src, &staging, &mut files, &mut total).unwrap_err();
        assert!(missing.contains("skill not found"));

        // 可执行文件拒绝
        let exec_dir = src.join("has-exec");
        fs::create_dir_all(&exec_dir).unwrap();
        fs::write(exec_dir.join("run.sh"), b"#!/bin/sh").unwrap();
        let exec_err =
            stage_skill_directory("has-exec", &src, &staging, &mut files, &mut total).unwrap_err();
        assert!(exec_err.contains("executable entry cannot be exported"));

        // 白名单外非可执行扩展名拒绝
        let bad_ext_dir = src.join("bad-ext");
        fs::create_dir_all(&bad_ext_dir).unwrap();
        fs::write(bad_ext_dir.join("data.dat"), b"00").unwrap();
        let ext_err =
            stage_skill_directory("bad-ext", &src, &staging, &mut files, &mut total).unwrap_err();
        assert!(ext_err.contains("extension allowlist"));

        // MAX_BYTES 溢出（不分配大内存）
        let ok_dir = src.join("demo");
        fs::create_dir_all(&ok_dir).unwrap();
        fs::write(ok_dir.join("SKILL.md"), b"# demo").unwrap();
        let mut saturated = MAX_BYTES;
        let max_err =
            stage_skill_directory("demo", &src, &staging, &mut files, &mut saturated).unwrap_err();
        assert!(max_err.contains("MAX_BYTES"));

        // staging 被普通文件阻挡
        let file_staging = tmp.path.join("file-staging");
        fs::write(&file_staging, b"nope").unwrap();
        let st_err =
            stage_skill_directory("demo", &src, &file_staging, &mut files, &mut total).unwrap_err();
        assert!(st_err.contains("create staging dir failed"));

        // Windows junction / Unix symlink：顶层拒绝 + 嵌套跳过
        #[cfg(any(windows, unix))]
        {
            let target = tmp.path.join("ext-target");
            fs::create_dir_all(&target).unwrap();
            fs::write(target.join("secret.md"), b"secret").unwrap();
            let top_link = src.join("linked-skill");
            if create_dir_junction(&target, &top_link) {
                tmp.register_junction(top_link);
                let link_err =
                    stage_skill_directory("linked-skill", &src, &staging, &mut files, &mut total)
                        .unwrap_err();
                assert!(link_err.contains("symlink skill directory rejected"));
            }
            let nested_link = ok_dir.join("sub-link");
            if create_dir_junction(&target, &nested_link) {
                tmp.register_junction(nested_link);
                let mut nested_files = Vec::new();
                let mut nested_total = 0u64;
                stage_skill_directory("demo", &src, &staging, &mut nested_files, &mut nested_total)
                    .unwrap();
                assert_eq!(nested_files.len(), 1);
                assert_eq!(nested_files[0].path, "skills/demo/SKILL.md");
            }
        }

        // write_bundle_zip_and_sidecar 错误分支
        let zip_staging = tmp.path.join("zstage");
        fs::create_dir_all(&zip_staging).unwrap();
        fs::write(zip_staging.join("manifest.json"), b"{}").unwrap();
        let parent_file = tmp.path.join("pfile");
        fs::write(&parent_file, b"x").unwrap();
        let p_err = write_bundle_zip_and_sidecar(&zip_staging, &parent_file.join("out.zip"), b"{}")
            .unwrap_err();
        assert!(
            p_err.contains("create destination dir failed")
                || p_err.contains("failed to inspect destination bundle"),
            "unexpected error when parent path is file: {p_err}"
        );

        let dest_is_dir = tmp.path.join("dest-dir");
        fs::create_dir_all(&dest_is_dir).unwrap();
        let c_err = write_bundle_zip_and_sidecar(&zip_staging, &dest_is_dir, b"{}").unwrap_err();
        assert!(
            c_err.contains("commit") || c_err.contains("create"),
            "unexpected error when destination is directory: {c_err}"
        );
    }

    #[test]
    fn export_verify_and_import_cover_error_and_success_paths() {
        let tmp = TempDirGuard::new("flow");
        crate::fs_scope::with_test_scope_override(false, None, || {
            // export_impl 错误分支
            let not_a_dir = tmp.path.join("single.txt");
            fs::write(&not_a_dir, b"x").unwrap();
            let err_dir = export_impl(&["demo".to_string()], &not_a_dir, &tmp.path.join("out.zip"))
                .unwrap_err();
            assert!(err_dir.contains("not a directory"));

            let src = tmp.path.join("skills-src");
            fs::create_dir_all(src.join("demo")).unwrap();
            fs::write(src.join("demo/SKILL.md"), b"# Demo Skill\n").unwrap();
            let err_empty = export_impl(
                &["  ".to_string(), "".to_string()],
                &src,
                &tmp.path.join("out.zip"),
            )
            .unwrap_err();
            assert!(err_empty.contains("must not be empty"));

            // 去重与空白裁剪导出
            let exported_zip = tmp.path.join("exported.zip");
            let exp = export_impl(
                &[" demo ".to_string(), "demo".to_string()],
                &src,
                &exported_zip,
            )
            .unwrap();
            assert_eq!(exp.id, "demo");
            assert_eq!(exp.file_count, 1);

            // verify_impl: 缺少 manifest
            let no_manifest = tmp.path.join("no-manifest.zip");
            write_zip_entries(
                &no_manifest,
                &[("skills/demo/a.md", b"hi")],
                &[],
                zip::CompressionMethod::Stored,
            );
            assert!(verify_impl(&no_manifest).unwrap_err().contains("missing"));
            assert!(import_impl(&no_manifest, &tmp.path.join("inst"), true)
                .unwrap_err()
                .contains("missing"));

            // verify_impl / import_impl: 非法 JSON manifest
            let bad_json = tmp.path.join("bad-json.zip");
            write_zip_entries(
                &bad_json,
                &[(SKILL_BUNDLE_MANIFEST_FILE, b"{broken")],
                &[],
                zip::CompressionMethod::Stored,
            );
            assert!(verify_impl(&bad_json)
                .unwrap_err()
                .contains("manifest parse failed"));
            assert!(import_impl(&bad_json, &tmp.path.join("inst"), true)
                .unwrap_err()
                .contains("manifest parse failed"));

            // verify_impl: 综合 rejected（无效 schema + 过高版本 + 未声明条目 + 缺少 skills/ + 缺少文件 + 缺少 sidecar）
            let mut invalid_m = sample_manifest(
                "demo",
                "1.0.0",
                "a".repeat(64),
                vec![BundleFileRef {
                    path: "skills/demo/missing.md".to_string(),
                    hash: "b".repeat(64),
                    size: 5,
                }],
                SKILL_BUNDLE_TRUST_UNTRUSTED,
                "99.99.99",
            );
            invalid_m.schema = "bad/0".to_string();
            let invalid_bytes = serde_json::to_vec(&invalid_m).unwrap();
            let combo_zip = tmp.path.join("combo.zip");
            write_zip_entries(
                &combo_zip,
                &[
                    (SKILL_BUNDLE_MANIFEST_FILE, &invalid_bytes),
                    ("extra.md", b"undeclared"),
                ],
                &[],
                zip::CompressionMethod::Stored,
            );
            let combo_res = verify_impl(&combo_zip).unwrap();
            assert!(!combo_res.ok);
            assert!(combo_res
                .rejected
                .iter()
                .any(|r| r.contains("unsupported schema")));
            assert!(combo_res.rejected.iter().any(|r| r.contains("99.99.99")));
            assert!(combo_res.rejected.iter().any(|r| r.contains("undeclared")));
            assert!(combo_res
                .rejected
                .iter()
                .any(|r| r.contains("skills/ missing")));
            assert!(combo_res
                .rejected
                .iter()
                .any(|r| r.contains("sidecar missing")));
            assert!(combo_res.mismatched.iter().any(|m| m.contains("(missing)")));

            // 构造真实 skills_root 以算出 verify_impl 期望的 content_hash
            let content_bytes = b"# Real Skill Content\n";
            let hash_stage = tmp.path.join("hash-stage");
            fs::create_dir_all(hash_stage.join("demo")).unwrap();
            fs::write(hash_stage.join("demo/SKILL.md"), content_bytes).unwrap();
            let real_digest = archive::build_manifest(&hash_stage).unwrap().content_digest;
            let file_hash = archive::block_hash(content_bytes);

            // verify_impl: content_hash 错配 + 文件 size 错配 + sidecar 错配
            let mismatch_m = sample_manifest(
                "demo",
                "1.0.0",
                "0".repeat(64),
                vec![BundleFileRef {
                    path: "skills/demo/SKILL.md".to_string(),
                    hash: file_hash.clone(),
                    size: content_bytes.len() as u64 + 9,
                }],
                SKILL_BUNDLE_TRUST_UNTRUSTED,
                "0.0.1",
            );
            let mismatch_bytes = serde_json::to_vec(&mismatch_m).unwrap();
            let mismatch_zip = tmp.path.join("mismatch.zip");
            write_zip_entries(
                &mismatch_zip,
                &[
                    (SKILL_BUNDLE_MANIFEST_FILE, &mismatch_bytes),
                    ("skills/demo/SKILL.md", content_bytes),
                ],
                &[],
                zip::CompressionMethod::Stored,
            );
            write_checksum_sidecar(&mismatch_zip, &"f".repeat(64)).unwrap();
            let mm_res = verify_impl(&mismatch_zip).unwrap();
            assert!(!mm_res.ok);
            assert!(mm_res.mismatched.iter().any(|m| m.contains("content_hash")));
            assert!(mm_res
                .mismatched
                .iter()
                .any(|m| m == "skills/demo/SKILL.md"));
            assert!(mm_res
                .rejected
                .iter()
                .any(|r| r.contains("sidecar mismatch")));

            // authorize_import_destination: QM 拒绝 + RequireGate 未确认拒绝 + 确认放行
            let dest_root = tmp.path.join("user-assets");
            fs::create_dir_all(&dest_root).unwrap();
            let qm_err =
                authorize_import_destination(&dest_root, &dest_root.join("QM/chapters"), true)
                    .unwrap_err();
            assert!(qm_err.contains("write denied"));
            let valid_install = dest_root.join("skill_bundle/demo/1.0.0");
            let gate_err =
                authorize_import_destination(&dest_root, &valid_install, false).unwrap_err();
            assert!(gate_err.contains("user confirmation required"));
            authorize_import_destination(&dest_root, &valid_install, true).unwrap();

            // verify_staged_bundle_and_sidecar 全分支
            let st = tmp.path.join("staged-check");
            fs::create_dir_all(&st).unwrap();
            let dummy_bundle = tmp.path.join("dummy.zip");
            fs::write(&dummy_bundle, b"x").unwrap();
            let base_m = sample_manifest(
                "demo",
                "1.0.0",
                real_digest.clone(),
                vec![BundleFileRef {
                    path: "skills/demo/SKILL.md".to_string(),
                    hash: file_hash.clone(),
                    size: content_bytes.len() as u64,
                }],
                "trusted",
                "0.0.1",
            );
            let base_raw = serde_json::to_vec(&base_m).unwrap();
            assert!(
                verify_staged_bundle_and_sidecar(&dummy_bundle, &st, &base_m, &base_raw)
                    .unwrap_err()
                    .contains("skills/ missing")
            );
            fs::create_dir_all(st.join("skills/demo")).unwrap();
            fs::write(st.join("skills/demo/SKILL.md"), b"tampered").unwrap();
            assert!(
                verify_staged_bundle_and_sidecar(&dummy_bundle, &st, &base_m, &base_raw)
                    .unwrap_err()
                    .contains("content_hash mismatch")
            );
            fs::write(st.join("skills/demo/SKILL.md"), content_bytes).unwrap();
            let mut missing_file_m = base_m.clone();
            missing_file_m.files.push(BundleFileRef {
                path: "skills/demo/ghost.md".to_string(),
                hash: file_hash.clone(),
                size: 1,
            });
            assert!(verify_staged_bundle_and_sidecar(
                &dummy_bundle,
                &st,
                &missing_file_m,
                &base_raw
            )
            .unwrap_err()
            .contains("manifest file missing on disk"));
            let mut wrong_size_m = base_m.clone();
            wrong_size_m.files[0].size += 1;
            assert!(
                verify_staged_bundle_and_sidecar(&dummy_bundle, &st, &wrong_size_m, &base_raw)
                    .unwrap_err()
                    .contains("per-file hash mismatch")
            );
            assert!(
                verify_staged_bundle_and_sidecar(&dummy_bundle, &st, &base_m, &base_raw)
                    .unwrap_err()
                    .contains("sidecar missing")
            );
            write_checksum_sidecar(&dummy_bundle, &"0".repeat(64)).unwrap();
            assert!(
                verify_staged_bundle_and_sidecar(&dummy_bundle, &st, &base_m, &base_raw)
                    .unwrap_err()
                    .contains("sidecar mismatch")
            );
            let good_sha = manifest_sha256_of(&base_raw);
            write_checksum_sidecar(&dummy_bundle, &good_sha).unwrap();
            assert_eq!(
                verify_staged_bundle_and_sidecar(&dummy_bundle, &st, &base_m, &base_raw).unwrap(),
                good_sha
            );

            // import_impl: 版本过高 / 未声明条目 / staging 失败回滚 / 声明 trusted 降级盖章 / 重复安装拒绝
            let mut high_ver = base_m.clone();
            high_ver.min_nb_version = "99.0.0".to_string();
            let hv_bytes = serde_json::to_vec(&high_ver).unwrap();
            let hv_zip = tmp.path.join("hv.zip");
            write_zip_entries(
                &hv_zip,
                &[
                    (SKILL_BUNDLE_MANIFEST_FILE, &hv_bytes),
                    ("skills/demo/SKILL.md", content_bytes),
                ],
                &[],
                zip::CompressionMethod::Stored,
            );
            assert!(import_impl(&hv_zip, &dest_root, true)
                .unwrap_err()
                .contains("99.0.0"));

            let undecl_zip = tmp.path.join("undecl.zip");
            write_zip_entries(
                &undecl_zip,
                &[
                    (SKILL_BUNDLE_MANIFEST_FILE, &base_raw),
                    ("skills/demo/SKILL.md", content_bytes),
                    ("skills/demo/extra.md", b"x"),
                ],
                &[],
                zip::CompressionMethod::Stored,
            );
            assert!(import_impl(&undecl_zip, &dest_root, true)
                .unwrap_err()
                .contains("undeclared archive entry"));

            let valid_zip = tmp.path.join("valid.zip");
            write_zip_entries(
                &valid_zip,
                &[
                    (SKILL_BUNDLE_MANIFEST_FILE, &base_raw),
                    ("skills/demo/SKILL.md", content_bytes),
                ],
                &[],
                zip::CompressionMethod::Stored,
            );
            // 无 sidecar 触发 staging 失败并清理 .staging-*
            assert!(import_impl(&valid_zip, &dest_root, true)
                .unwrap_err()
                .contains("sidecar missing"));
            let leftover_staging = fs::read_dir(&dest_root)
                .unwrap()
                .filter_map(|e| e.ok())
                .any(|e| e.file_name().to_string_lossy().starts_with(".staging-"));
            assert!(!leftover_staging);

            // 补齐 sidecar 后校验通过 & 成功导入并盖章为 untrusted
            write_checksum_sidecar(&valid_zip, &good_sha).unwrap();
            let ok_verify = verify_impl(&valid_zip).unwrap();
            assert!(ok_verify.ok);
            assert_eq!(ok_verify.trust_level, SKILL_BUNDLE_TRUST_UNTRUSTED);

            let imported = import_impl(&valid_zip, &dest_root, true).unwrap();
            assert!(imported.ok);
            assert_eq!(imported.trust_level, SKILL_BUNDLE_TRUST_UNTRUSTED);
            assert!(imported
                .warnings
                .iter()
                .any(|w| w.contains("bundle claimed trust_level=trusted")));

            // 重复导入被拒
            let dup_install = import_impl(&valid_zip, &dest_root, true).unwrap_err();
            assert!(dup_install.contains("already installed"));
        });
    }

    #[test]
    fn def_w2_024_verify_and_import_reject_malformed_min_nb_version() {
        let tmp = TempDirGuard::new("def-w2-024");
        let dest_root = tmp.path.join("assets");
        fs::create_dir_all(&dest_root).unwrap();

        let src_dir = tmp.path.join("src");
        fs::create_dir_all(src_dir.join("skills/demo")).unwrap();
        let content_bytes = b"# demo\n";
        fs::write(src_dir.join("skills/demo/SKILL.md"), content_bytes).unwrap();
        let actual = archive::build_manifest(&src_dir.join("skills")).unwrap();

        crate::fs_scope::with_test_scope_override(false, None, || {
            for malformed in [
                "v9.0.0",
                ">=9.0.0",
                " 9.0.0",
                "99999999999999999999999999.0.0",
            ] {
                let manifest = sample_manifest(
                    "demo-bad-ver",
                    "1.0.0",
                    actual.content_digest.clone(),
                    vec![BundleFileRef {
                        path: "skills/demo/SKILL.md".into(),
                        hash: manifest_sha256_of(content_bytes),
                        size: content_bytes.len() as u64,
                    }],
                    SKILL_BUNDLE_TRUST_UNTRUSTED,
                    malformed,
                );
                let manifest_raw = serde_json::to_vec(&manifest).unwrap();
                let bundle = tmp
                    .path
                    .join(format!("bad-{}.nbskill.zip", unique_suffix()));
                write_zip_entries(
                    &bundle,
                    &[
                        (SKILL_BUNDLE_MANIFEST_FILE, &manifest_raw),
                        ("skills/demo/SKILL.md", content_bytes),
                    ],
                    &[],
                    zip::CompressionMethod::Stored,
                );
                write_checksum_sidecar(&bundle, &manifest_sha256_of(&manifest_raw)).unwrap();

                let verify = verify_impl(&bundle).expect("verify returns structured result");
                assert!(
                    !verify.ok,
                    "malformed min_nb_version '{malformed}' must not verify as ok"
                );
                assert!(
                    verify.rejected.iter().any(|r| r.contains("semver")),
                    "expected semver rejection for '{malformed}', got: {:?}",
                    verify.rejected
                );
                let import_err = import_impl(&bundle, &dest_root, true)
                    .expect_err("malformed min_nb_version must be rejected on import");
                assert!(
                    import_err.contains("semver"),
                    "expected semver error for '{malformed}', got: {import_err}"
                );
            }
        });
    }

    #[test]
    fn d9_2_signed_bundle_ignores_bundle_dir_trust_spoof_and_passes_installed_listing() {
        use base64::Engine as _;
        use ring::signature::{Ed25519KeyPair, KeyPair};

        let tmp = TempDirGuard::new("d9-2-signed-bundle");
        let download_dir = tmp.path.join("downloads");
        let dest_root = tmp.path.join("user-assets");
        let src_dir = tmp.path.join("src");
        fs::create_dir_all(&download_dir).unwrap();
        fs::create_dir_all(&dest_root).unwrap();
        fs::create_dir_all(src_dir.join("skills/signed-demo")).unwrap();

        let content_bytes = b"# Signed Demo Skill\n";
        fs::write(src_dir.join("skills/signed-demo/SKILL.md"), content_bytes).unwrap();
        let actual = archive::build_manifest(&src_dir.join("skills")).unwrap();
        let manifest = sample_manifest(
            "signed-demo",
            "1.0.0",
            actual.content_digest.clone(),
            vec![BundleFileRef {
                path: "skills/signed-demo/SKILL.md".into(),
                hash: manifest_sha256_of(content_bytes),
                size: content_bytes.len() as u64,
            }],
            SKILL_BUNDLE_TRUST_UNTRUSTED,
            "1.0.0",
        );
        let manifest_raw = serde_json::to_vec_pretty(&manifest).unwrap();
        let manifest_sha = manifest_sha256_of(&manifest_raw);

        let rng = ring::rand::SystemRandom::new();
        let pkcs8 = Ed25519KeyPair::generate_pkcs8(&rng).unwrap();
        let key_pair = Ed25519KeyPair::from_pkcs8(pkcs8.as_ref()).unwrap();
        let pub_b64 =
            base64::engine::general_purpose::STANDARD.encode(key_pair.public_key().as_ref());
        let payload = super::super::skill_bundle_manifest::build_publisher_signing_message(
            &manifest,
            &manifest_sha,
        );
        let sig_b64 =
            base64::engine::general_purpose::STANDARD.encode(key_pair.sign(&payload).as_ref());
        let sig_json = serde_json::json!({
            "schema": super::super::skill_bundle_manifest::SKILL_BUNDLE_SIGNATURE_SCHEMA,
            "algorithm": "ed25519",
            "publisher_id": "pub-demo",
            "key_id": "k1",
            "public_key_base64": pub_b64,
            "signature_base64": sig_b64,
            "manifest_sha256": manifest_sha,
            "signed_at": "2026-12-18T00:00:00Z",
        });
        let sig_raw = serde_json::to_vec_pretty(&sig_json).unwrap();

        let bundle = download_dir.join("signed-demo.nbskill.zip");
        write_zip_entries(
            &bundle,
            &[
                (SKILL_BUNDLE_MANIFEST_FILE, &manifest_raw),
                (SKILL_BUNDLE_SIGNATURE_FILE, &sig_raw),
                ("skills/signed-demo/SKILL.md", content_bytes),
            ],
            &[],
            zip::CompressionMethod::Stored,
        );
        write_checksum_sidecar(&bundle, &manifest_sha).unwrap();

        // Attacker drops a forged trusted-publishers.json next to the downloaded zip.
        let forged_trust = serde_json::json!([{
            "publisher_id": "pub-demo",
            "key_id": "k1",
            "public_key_base64": pub_b64,
        }]);
        fs::write(
            download_dir.join(SKILL_BUNDLE_TRUSTED_PUBLISHERS_FILE),
            serde_json::to_vec_pretty(&forged_trust).unwrap(),
        )
        .unwrap();

        crate::fs_scope::with_test_scope_override(false, None, || {
            // 1. Verify must NOT trust the forged registry in download_dir.
            let verified = verify_impl(&bundle).unwrap();
            assert!(verified.ok);
            assert!(!verified.publisher_verified);
            assert_eq!(verified.signature_status, "verified_untrusted_key");

            // 2. Import without dest_root trust store must NOT trust download_dir registry.
            let imported_untrusted = import_impl(&bundle, &dest_root, true).unwrap();
            assert!(imported_untrusted.ok);
            assert!(!imported_untrusted.publisher_verified);
            assert_eq!(
                imported_untrusted.signature_status,
                "verified_untrusted_key"
            );
            assert_eq!(imported_untrusted.trust_level, SKILL_BUNDLE_TRUST_UNTRUSTED);

            // 3. Installed listing must accept signature.json cleanly (integrity_ok = true).
            let listed = super::super::skill_bundle_installed::list_installed_impl(
                dest_root.to_str().unwrap(),
            )
            .unwrap();
            assert_eq!(listed.len(), 1);
            assert!(
                listed[0].integrity_ok,
                "signed installed bundle must pass integrity check: {:?}",
                listed[0]
            );

            // 4. Host-controlled dest_root trust store DOES mark publisher_verified = true.
            let dest_root_trusted = tmp.path.join("trusted-host").join("user-assets");
            fs::create_dir_all(&dest_root_trusted).unwrap();
            fs::write(
                dest_root_trusted.join(SKILL_BUNDLE_TRUSTED_PUBLISHERS_FILE),
                serde_json::to_vec_pretty(&forged_trust).unwrap(),
            )
            .unwrap();
            let imported_trusted = import_impl(&bundle, &dest_root_trusted, true).unwrap();
            assert!(imported_trusted.ok);
            assert!(imported_trusted.publisher_verified);
            assert_eq!(imported_trusted.signature_status, "verified_trusted");
            assert_eq!(imported_trusted.trust_level, SKILL_BUNDLE_TRUST_UNTRUSTED);

            // 5. When host-only extra_trusted_dirs is provided (production Tauri path),
            //    a rogue dest_root/trusted-publishers.json MUST be completely ignored.
            let host_only_trust = tmp.path.join("host-only-empty-trust");
            fs::create_dir_all(&host_only_trust).unwrap();
            let rogue_dest = tmp.path.join("rogue-dest").join("user-assets");
            fs::create_dir_all(&rogue_dest).unwrap();
            fs::write(
                rogue_dest.join(SKILL_BUNDLE_TRUSTED_PUBLISHERS_FILE),
                serde_json::to_vec_pretty(&forged_trust).unwrap(),
            )
            .unwrap();
            let imported_isolated = import_impl_with_trusted_dirs(
                &bundle,
                &rogue_dest,
                true,
                &[host_only_trust.as_path()],
            )
            .unwrap();
            assert!(!imported_isolated.publisher_verified);
            assert_eq!(imported_isolated.signature_status, "verified_untrusted_key");
            let listed_isolated =
                super::super::skill_bundle_installed::list_installed_impl_with_trusted_dirs(
                    rogue_dest.to_str().unwrap(),
                    &[host_only_trust.as_path()],
                )
                .unwrap();
            assert_eq!(listed_isolated.len(), 1);
            assert!(!listed_isolated[0].publisher_verified);
            assert_eq!(
                listed_isolated[0].signature_status,
                "verified_untrusted_key"
            );
        });
    }

    #[test]
    fn d92_corrupt_trusted_publishers_registry_fails_closed_and_revoke_marks_all_duplicates() {
        let tmp = TempDirGuard::new("d92-trust-fail-closed");
        let reg_path = tmp.path.join(SKILL_BUNDLE_TRUSTED_PUBLISHERS_FILE);

        // 1) Corrupt JSON on disk MUST fail closed instead of silently returning empty Vec
        fs::write(&reg_path, b"{not-valid-json").unwrap();
        let err = load_trusted_publisher_keys(&[tmp.path.as_path()])
            .expect_err("corrupt trusted-publishers.json must fail closed");
        assert!(err.contains("parse failed"), "got: {err}");

        // 2) revoke_trusted_publisher_impl must mark ALL matching duplicate entries revoked
        let dup_entries = vec![
            TrustedPublisherKey {
                publisher_id: "pub-dup".into(),
                key_id: "k1".into(),
                public_key_base64: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=".into(),
                revoked: false,
            },
            TrustedPublisherKey {
                publisher_id: " pub-dup ".into(),
                key_id: " k1 ".into(),
                public_key_base64: "BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB=".into(),
                revoked: false,
            },
        ];
        fs::write(&reg_path, serde_json::to_vec_pretty(&dup_entries).unwrap()).unwrap();
        let updated = revoke_trusted_publisher_impl(&tmp.path, "pub-dup", "k1", true)
            .expect("revoke duplicate entries");
        assert_eq!(updated.len(), 1);
        assert!(
            updated.iter().all(|k| k.revoked),
            "merged view for pub-dup:k1 must be revoked: {:?}",
            updated
        );
        let raw_on_disk: Vec<TrustedPublisherKey> =
            serde_json::from_slice(&fs::read(&reg_path).unwrap()).unwrap();
        assert_eq!(raw_on_disk.len(), 2);
        assert!(
            raw_on_disk.iter().all(|k| k.revoked),
            "every on-disk duplicate entry for pub-dup:k1 must be marked revoked: {:?}",
            raw_on_disk
        );
    }

    #[test]
    fn d92_import_destination_requires_user_assets_and_zip_bomb_ratio_rejected() {
        let tmp = TempDirGuard::new("d92-dest-and-zipbomb");

        // 1) Non-user-assets paths (including .novel/drafts) MUST be denied by authorize_import_destination
        let novel_drafts = tmp.path.join(".novel").join("drafts");
        let novel_install = novel_drafts.join("skill_bundle").join("demo").join("1.0.0");
        let err = authorize_import_destination(&novel_drafts, &novel_install, true)
            .expect_err(".novel/drafts must be denied for skill import");
        assert!(err.contains("write denied"), "got: {err}");

        let ua_with_novel = tmp.path.join(".novel").join("user-assets");
        let ua_novel_install = ua_with_novel
            .join("skill_bundle")
            .join("demo")
            .join("1.0.0");
        let err2 = authorize_import_destination(&ua_with_novel, &ua_novel_install, true)
            .expect_err(".novel/user-assets must be denied");
        assert!(err2.contains("write denied"), "got: {err2}");

        // 2) Highly compressible 256 KiB payload (> 100x ratio) MUST be rejected as zip bomb
        let bomb_zip = tmp.path.join("bomb.nbskill.zip");
        {
            let f = fs::File::create(&bomb_zip).unwrap();
            let mut zw = zip::ZipWriter::new(f);
            let opts = zip::write::SimpleFileOptions::default()
                .compression_method(zip::CompressionMethod::Deflated);
            zw.start_file("skills/demo/skill.md", opts).unwrap();
            zw.write_all(&vec![b'A'; 256 * 1024]).unwrap();
            zw.finish().unwrap();
        }
        let bomb_err = read_bundle_entries(&bomb_zip)
            .expect_err("256 KiB highly-compressible entry (>100x) must be rejected as zip bomb");
        assert!(
            bomb_err.contains("compression ratio exceeded"),
            "got: {bomb_err}"
        );
    }
}
