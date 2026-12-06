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
    validate_manifest, version_at_least, BundleFileRef, SkillBundleAllowlist,
    SkillBundleExportResult, SkillBundleImportResult, SkillBundleManifest, SkillBundleVerifyResult,
    MAX_BYTES, MAX_ENTRIES, SKILL_BUNDLE_MANIFEST_FILE, SKILL_BUNDLE_REVIEW_RECEIPT_FILE,
    SKILL_BUNDLE_SCHEMA, SKILL_BUNDLE_SCHEMA_VERSION, SKILL_BUNDLE_SKILLS_DIR,
    SKILL_BUNDLE_TRUST_UNTRUSTED,
};

pub(crate) type BundleEntries = Vec<(String, Vec<u8>)>;

/// 读取包内全部文件条目，逐条施加安全守卫。
///
/// 用 `by_index` 而非 `by_name`：要看到**每一个**条目（含可疑名），才谈得上拒绝它们。
pub(crate) fn read_bundle_entries(bundle_path: &Path) -> Result<(BundleEntries, u64), String> {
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

    let mut entries: Vec<(String, Vec<u8>)> = Vec::new();
    let mut seen_names: HashSet<String> = HashSet::new();
    let mut total: u64 = 0;
    for index in 0..count {
        let entry = zip
            .by_index(index)
            .map_err(|e| format!("[skill_bundle] read entry #{index} failed: {e}"))?;
        if entry.is_dir() {
            continue;
        }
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
        if !seen_names.insert(raw_name.clone()) {
            return Err(format!(
                "[skill_bundle] duplicate zip entry rejected: {raw_name}"
            ));
        }
        let remaining = MAX_BYTES.saturating_sub(total);
        let mut buffer: Vec<u8> = Vec::new();
        entry
            .take(remaining.saturating_add(1))
            .read_to_end(&mut buffer)
            .map_err(|e| format!("[skill_bundle] read entry {raw_name} failed: {e}"))?;
        if (buffer.len() as u64) > remaining {
            return Err(format!(
                "[skill_bundle] unpacked size exceeds MAX_BYTES={MAX_BYTES}"
            ));
        }
        total = total.saturating_add(buffer.len() as u64);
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
    if crate::agent_gate_policy::is_symlink_or_reparse_point(&skill_dir) {
        return Err(format!(
            "[skill_bundle] symlink skill directory rejected: {id}"
        ));
    }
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
    if let Some(parent) = dest_path.parent() {
        fs::create_dir_all(parent)
            .map_err(|e| format!("[skill_bundle] create destination dir failed: {e}"))?;
    }
    let sink = fs::File::create(dest_path)
        .map_err(|e| format!("[skill_bundle] create {} failed: {e}", dest_path.display()))?;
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
    writer
        .finish()
        .map_err(|e| format!("[skill_bundle] zip finish failed: {e}"))?;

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

pub(crate) fn verify_impl(bundle_path: &Path) -> Result<SkillBundleVerifyResult, String> {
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
    if !version_at_least(env!("CARGO_PKG_VERSION"), &manifest.min_nb_version) {
        rejected.push(format!(
            "[skill_bundle] requires Niko Buddy >= {}, current {}",
            manifest.min_nb_version,
            env!("CARGO_PKG_VERSION")
        ));
    }

    let declared_paths: HashSet<&str> = manifest.files.iter().map(|f| f.path.as_str()).collect();
    for (entry_name, _) in &entries {
        if entry_name != SKILL_BUNDLE_MANIFEST_FILE && !declared_paths.contains(entry_name.as_str())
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
    let decision = may_write(WriteSource::SkillImport, install_dir);
    // 审计流（TASK-002 契约）：记录 (source, target, decision, path) 四元组。
    log::info!(
        "{}",
        crate::canon::write_authority::audit_line(&crate::canon::write_authority::audit_record(
            WriteSource::SkillImport,
            install_dir,
            decision,
        ))
    );
    if !decision.is_permitted() {
        return Err(format!(
            "[skill_bundle] write denied by write_authority for {} (skill import may never target QM/, canon or status.json)",
            install_dir.display()
        ));
    }
    if decision == WriteDecision::RequireGate && !confirmed {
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

pub(crate) fn import_impl(
    bundle_path: &Path,
    dest_root: &Path,
    confirmed: bool,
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

    if !version_at_least(env!("CARGO_PKG_VERSION"), &manifest.min_nb_version) {
        return Err(format!(
            "[skill_bundle] requires Niko Buddy >= {}, current {}",
            manifest.min_nb_version,
            env!("CARGO_PKG_VERSION")
        ));
    }

    // 严禁未在 manifest.files[] 声明的额外条目进入 staging 或安装目录。
    let declared_paths: HashSet<&str> = manifest.files.iter().map(|f| f.path.as_str()).collect();
    for (entry_name, _) in &entries {
        if entry_name == SKILL_BUNDLE_MANIFEST_FILE {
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

        // 导入器盖章：不采信包内自述的 trust_level。
        let mut warnings: Vec<String> = Vec::new();
        if manifest.trust_level != SKILL_BUNDLE_TRUST_UNTRUSTED {
            warnings.push(format!(
                "[skill_bundle] bundle claimed trust_level={} but the importer stamps every bundle as {}",
                manifest.trust_level, SKILL_BUNDLE_TRUST_UNTRUSTED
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
            warnings,
        })
    })();

    if outcome.is_err() {
        remove_quietly(&staging);
    }
    outcome
}
