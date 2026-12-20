// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

//! F-002 已安装技能包查询、目录完整性校验与人工复核收据状态管理（自 `skill_bundle.rs` 拆分）。

use std::collections::HashSet;
use std::fs;
use std::io::ErrorKind;
use std::path::{Component, Path, PathBuf};

use walkdir::WalkDir;

use crate::canon::archive;
use crate::canon::write_authority::{
    classify_target, may_write, WriteDecision, WriteSource, WriteTarget,
};

use super::skill_bundle_io::load_trusted_publisher_keys;
use super::skill_bundle_manifest::{
    is_forbidden_declarative_entry, manifest_sha256_of, validate_entry_name, validate_manifest,
    validate_review_receipt, verify_publisher_signature_bytes, PublisherSignatureOutcome,
    SkillBundleInstalledEntry, SkillBundleManifest, SkillBundleReviewReceipt,
    SkillBundleReviewResult, MAX_REVIEWER_NOTE_CHARS, SKILL_BUNDLE_MANIFEST_FILE,
    SKILL_BUNDLE_REVIEW_RECEIPT_FILE, SKILL_BUNDLE_REVIEW_SCHEMA,
    SKILL_BUNDLE_REVIEW_SCHEMA_VERSION, SKILL_BUNDLE_SIGNATURE_FILE, SKILL_BUNDLE_SKILLS_DIR,
    SKILL_BUNDLE_TRUST_REVIEWED, SKILL_BUNDLE_TRUST_UNTRUSTED,
};

/// 单份人工复核收据文件体积上限（64 KiB），防超大伪造文件占用内存。
const MAX_REVIEW_RECEIPT_BYTES: u64 = 64 * 1024;

/// 严格校验绝对路径并剥离尾部 `/` 与 `\`（保留盘符根如 `C:\` 与 `/`），
/// 防止 Windows/POSIX 尾部路径分隔符导致 `symlink_metadata` 穿透符号链接/目录联接。
pub(crate) fn validate_clean_abs_path(raw: &str, label: &str) -> Result<PathBuf, String> {
    if raw.chars().any(|c| c == '\0' || c.is_control()) {
        return Err(format!(
            "[skill_bundle] {label} must not contain NUL or control characters"
        ));
    }
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(format!("[skill_bundle] {label} must not be empty"));
    }
    let slash_norm = trimmed.replace('\\', "/");
    if slash_norm.split('/').any(|seg| seg == "..") {
        return Err(format!(
            "[skill_bundle] {label} must not contain '..' traversal segments"
        ));
    }
    let path = Path::new(trimmed);
    if !path.is_absolute() {
        return Err(format!(
            "[skill_bundle] {label} must be an absolute path: {trimmed}"
        ));
    }
    if path.components().any(|c| matches!(c, Component::ParentDir)) {
        return Err(format!(
            "[skill_bundle] {label} must not contain parent traversal components"
        ));
    }
    // `components().collect()` 剥离任意尾部 `/`、`\`、`.`，同时完整保留盘符根 `C:\` 与 `/`。
    let normalized: PathBuf = path.components().collect();
    Ok(normalized)
}

#[cfg(target_os = "macos")]
fn is_macos_system_root_symlink(path: &Path) -> bool {
    matches!(path.to_str(), Some("/var" | "/tmp" | "/etc"))
}

#[cfg(not(target_os = "macos"))]
fn is_macos_system_root_symlink(_path: &Path) -> bool {
    false
}

/// 检查 `normalized`（已剥离尾部路径分隔符）本体及其所有已存在祖先是否包含符号链接/重解析点。
/// 当 `normalized` 尚未创建时，向上遍历至最深已存在祖先及全部上层祖先，确保父级联接无法逃逸。
pub(crate) fn assert_no_symlink_in_path_ancestors(normalized: &Path) -> Result<(), String> {
    let mut deepest_existing_checked = false;
    for ancestor in normalized.ancestors() {
        if ancestor.parent().is_none() || is_macos_system_root_symlink(ancestor) {
            continue;
        }
        match fs::symlink_metadata(ancestor) {
            Ok(meta) => {
                if crate::agent_gate_policy::metadata_is_symlink_or_reparse_point(&meta) {
                    return Err(format!(
                        "[skill_bundle] symlink or reparse point rejected: {}",
                        ancestor.display()
                    ));
                }
                if !deepest_existing_checked {
                    deepest_existing_checked = true;
                    if !meta.is_dir() {
                        return Err(format!(
                            "[skill_bundle] path or existing ancestor is not a directory: {}",
                            ancestor.display()
                        ));
                    }
                }
            }
            Err(e) if e.kind() == ErrorKind::NotFound => continue,
            Err(e) => {
                return Err(format!(
                    "[skill_bundle] failed to inspect path '{}': {e}",
                    ancestor.display()
                ));
            }
        }
    }
    Ok(())
}

/// 构造路径的规范化小写段序列（对最深已存在前缀做 `canonicalize` 后拼接尾部段），用于跨平台父子重叠判定。
fn canonical_lower_segments(path: &Path) -> Vec<String> {
    let mut tail: Vec<std::ffi::OsString> = Vec::new();
    let mut probe = path.to_path_buf();
    let resolved = loop {
        if let Ok(canon) = fs::canonicalize(&probe) {
            let mut full = canon;
            for part in tail.into_iter().rev() {
                full.push(part);
            }
            break full;
        }
        match (probe.file_name(), probe.parent()) {
            (Some(name), Some(parent)) => {
                tail.push(name.to_os_string());
                probe = parent.to_path_buf();
            }
            _ => break path.to_path_buf(),
        }
    };
    let raw_str = resolved.to_string_lossy();
    let stripped = raw_str
        .strip_prefix(r"\\?\")
        .or_else(|| raw_str.strip_prefix("//?/"))
        .unwrap_or(&raw_str);
    crate::agent_gate_policy::normalized_lower_segments(stripped).1
}

/// 判断两路径是否存在相同或父/子包含关系（防导出覆盖/嵌套进安装包目录）。
pub(crate) fn paths_overlap(lhs: &Path, rhs: &Path) -> bool {
    let a = canonical_lower_segments(lhs);
    let b = canonical_lower_segments(rhs);
    if a.is_empty() || b.is_empty() {
        return lhs.is_absolute() && rhs.is_absolute();
    }
    let min_len = a.len().min(b.len());
    a[..min_len] == b[..min_len]
}

pub(crate) fn display_posix(path: &Path) -> String {
    path.to_string_lossy().replace('\\', "/")
}

pub(crate) struct VerifiedInstalledBundle {
    pub(crate) manifest: SkillBundleManifest,
    pub(crate) manifest_sha256: String,
    pub(crate) content_hash: String,
    pub(crate) skill_ids: Vec<String>,
}

fn extract_skill_ids_from_manifest(manifest: &SkillBundleManifest) -> Vec<String> {
    let prefix = format!("{SKILL_BUNDLE_SKILLS_DIR}/");
    let mut ids: Vec<String> = manifest
        .files
        .iter()
        .filter_map(|f| {
            let rest = f.path.strip_prefix(&prefix)?;
            let first = rest.split('/').next()?;
            if first.is_empty() {
                None
            } else {
                Some(first.to_string())
            }
        })
        .collect();
    ids.sort();
    ids.dedup();
    ids
}

fn collect_non_symlink_bundle_files(installed_dir: &Path) -> Result<Vec<String>, String> {
    let root_meta = fs::symlink_metadata(installed_dir).map_err(|e| {
        format!(
            "[skill_bundle] installed bundle directory not accessible '{}': {e}",
            installed_dir.display()
        )
    })?;
    if crate::agent_gate_policy::metadata_is_symlink_or_reparse_point(&root_meta) {
        return Err(format!(
            "[skill_bundle] symlink installed bundle directory rejected: {}",
            installed_dir.display()
        ));
    }
    if !root_meta.is_dir() {
        return Err(format!(
            "[skill_bundle] installed_dir is not a directory: {}",
            installed_dir.display()
        ));
    }

    let mut disk_files: Vec<String> = Vec::new();
    for entry in WalkDir::new(installed_dir).follow_links(false) {
        let entry =
            entry.map_err(|e| format!("[skill_bundle] walk installed bundle failed: {e}"))?;
        if entry.depth() == 0 {
            continue;
        }
        if entry.path_is_symlink()
            || crate::agent_gate_policy::is_symlink_or_reparse_point(entry.path())
        {
            return Err(format!(
                "[skill_bundle] symlink or reparse point rejected inside installed bundle: {}",
                entry.path().display()
            ));
        }
        if entry.file_type().is_file() {
            let rel = entry
                .path()
                .strip_prefix(installed_dir)
                .map_err(|e| format!("[skill_bundle] strip_prefix failed: {e}"))?
                .to_string_lossy()
                .replace('\\', "/");
            disk_files.push(rel);
        }
    }
    disk_files.sort();
    Ok(disk_files)
}

fn verify_declared_bundle_files(
    installed_dir: &Path,
    skills_dir: &Path,
    manifest: &SkillBundleManifest,
    disk_files: &[String],
) -> Result<String, String> {
    let declared_paths: HashSet<&str> = manifest.files.iter().map(|f| f.path.as_str()).collect();
    for rel in disk_files {
        if rel == SKILL_BUNDLE_MANIFEST_FILE
            || rel == SKILL_BUNDLE_REVIEW_RECEIPT_FILE
            || rel == SKILL_BUNDLE_SIGNATURE_FILE
        {
            continue;
        }
        validate_entry_name(rel)?;
        if is_forbidden_declarative_entry(rel) {
            return Err(format!(
                "[skill_bundle] forbidden executable or hooks entry in installed bundle: {rel}"
            ));
        }
        if !declared_paths.contains(rel.as_str()) {
            return Err(format!(
                "[skill_bundle] undeclared file rejected in installed bundle: {rel}"
            ));
        }
    }

    for file in &manifest.files {
        if is_forbidden_declarative_entry(&file.path) {
            return Err(format!(
                "[skill_bundle] forbidden executable or hooks entry declared in manifest: {}",
                file.path
            ));
        }
        let mut on_disk = installed_dir.to_path_buf();
        for seg in file.path.split('/') {
            on_disk.push(seg);
        }
        let meta = fs::symlink_metadata(&on_disk).map_err(|e| {
            format!(
                "[skill_bundle] declared file missing on disk '{}': {e}",
                file.path
            )
        })?;
        if crate::agent_gate_policy::metadata_is_symlink_or_reparse_point(&meta) || !meta.is_file()
        {
            return Err(format!(
                "[skill_bundle] declared file must be a regular non-symlink file: {}",
                file.path
            ));
        }
        let bytes = fs::read(&on_disk)
            .map_err(|e| format!("[skill_bundle] read '{}' failed: {e}", file.path))?;
        if archive::block_hash(&bytes) != file.hash || bytes.len() as u64 != file.size {
            return Err(format!(
                "[skill_bundle] per-file hash or size mismatch in installed bundle: {}",
                file.path
            ));
        }
    }

    let actual = archive::build_manifest(skills_dir)?;
    if actual.content_digest != manifest.content_hash {
        return Err(format!(
            "[skill_bundle] content_hash mismatch in installed bundle (expected {} got {})",
            manifest.content_hash, actual.content_digest
        ));
    }
    Ok(actual.content_digest)
}

/// 对已安装技能包目录执行全量完整性与安全校验（零信任磁盘状态）：
/// - 拒绝目录树任意层级的符号链接/重解析点；
/// - 读取并校验 `manifest.json` 结构与 `manifest_sha256`；
/// - 拒绝未声明文件（仅放行顶层 `.nb-review-receipt.json`）；
/// - 拒绝全部可执行文件、扩展脚本及 `hooks.json`；
/// - 逐文件重算 `archive::block_hash` 与字节长度，并重算 `skills/` 整体 `content_digest == manifest.content_hash`。
pub(crate) fn verify_installed_bundle_dir(
    installed_dir: &Path,
) -> Result<VerifiedInstalledBundle, String> {
    let disk_files = collect_non_symlink_bundle_files(installed_dir)?;

    let manifest_path = installed_dir.join(SKILL_BUNDLE_MANIFEST_FILE);
    let manifest_meta = fs::symlink_metadata(&manifest_path).map_err(|e| {
        format!(
            "[skill_bundle] {SKILL_BUNDLE_MANIFEST_FILE} missing or unreadable in '{}': {e}",
            installed_dir.display()
        )
    })?;
    if crate::agent_gate_policy::metadata_is_symlink_or_reparse_point(&manifest_meta)
        || !manifest_meta.is_file()
    {
        return Err(format!(
            "[skill_bundle] {SKILL_BUNDLE_MANIFEST_FILE} must be a regular non-symlink file"
        ));
    }
    let raw_manifest = fs::read(&manifest_path)
        .map_err(|e| format!("[skill_bundle] read {SKILL_BUNDLE_MANIFEST_FILE} failed: {e}"))?;
    let manifest_sha256 = manifest_sha256_of(&raw_manifest);
    let manifest: SkillBundleManifest = serde_json::from_slice(&raw_manifest)
        .map_err(|e| format!("[skill_bundle] manifest parse failed: {e}"))?;
    validate_manifest(&manifest)?;

    let skills_dir = installed_dir.join(SKILL_BUNDLE_SKILLS_DIR);
    let skills_meta = fs::symlink_metadata(&skills_dir).map_err(|e| {
        format!(
            "[skill_bundle] {SKILL_BUNDLE_SKILLS_DIR}/ missing in '{}': {e}",
            installed_dir.display()
        )
    })?;
    if crate::agent_gate_policy::metadata_is_symlink_or_reparse_point(&skills_meta)
        || !skills_meta.is_dir()
    {
        return Err(format!(
            "[skill_bundle] {SKILL_BUNDLE_SKILLS_DIR}/ must be a regular non-symlink directory"
        ));
    }

    let content_hash =
        verify_declared_bundle_files(installed_dir, &skills_dir, &manifest, &disk_files)?;
    let skill_ids = extract_skill_ids_from_manifest(&manifest);
    Ok(VerifiedInstalledBundle {
        content_hash,
        manifest,
        manifest_sha256,
        skill_ids,
    })
}

/// 读取并密码学校验 `<installed_dir>/.nb-review-receipt.json`。
/// 缺失返回 `Ok(None)`；符号链接、损坏 JSON 或任何指纹/元数据不匹配均 fail-closed 返回 `Err`。
pub(crate) fn read_verified_review_receipt(
    installed_dir: &Path,
    expected_id: &str,
    expected_version: &str,
    expected_content_hash: &str,
    expected_manifest_sha256: &str,
) -> Result<Option<SkillBundleReviewReceipt>, String> {
    let receipt_path = installed_dir.join(SKILL_BUNDLE_REVIEW_RECEIPT_FILE);
    let meta = match fs::symlink_metadata(&receipt_path) {
        Ok(m) => m,
        Err(e) if e.kind() == ErrorKind::NotFound => return Ok(None),
        Err(e) => {
            return Err(format!(
                "[skill_bundle] failed to inspect review receipt '{}': {e}",
                receipt_path.display()
            ));
        }
    };
    if crate::agent_gate_policy::metadata_is_symlink_or_reparse_point(&meta) {
        return Err(format!(
            "[skill_bundle] symlink review receipt rejected: {}",
            receipt_path.display()
        ));
    }
    if !meta.is_file() {
        return Err(format!(
            "[skill_bundle] review receipt must be a regular file: {}",
            receipt_path.display()
        ));
    }
    if meta.len() > MAX_REVIEW_RECEIPT_BYTES {
        return Err(format!(
            "[skill_bundle] review receipt exceeds max size ({MAX_REVIEW_RECEIPT_BYTES} bytes)"
        ));
    }
    let bytes = fs::read(&receipt_path)
        .map_err(|e| format!("[skill_bundle] read review receipt failed: {e}"))?;
    let receipt: SkillBundleReviewReceipt = serde_json::from_slice(&bytes)
        .map_err(|e| format!("[skill_bundle] review receipt JSON parse failed: {e}"))?;
    validate_review_receipt(
        &receipt,
        expected_id,
        expected_version,
        expected_content_hash,
        expected_manifest_sha256,
    )?;
    Ok(Some(receipt))
}

fn read_fallback_manifest_metadata(
    installed_dir: &Path,
    dir_id: &str,
    dir_version: &str,
) -> (String, String, String, String, String, usize, Vec<String>) {
    let manifest_path = installed_dir.join(SKILL_BUNDLE_MANIFEST_FILE);
    if let Ok(meta) = fs::symlink_metadata(&manifest_path) {
        if !crate::agent_gate_policy::metadata_is_symlink_or_reparse_point(&meta) && meta.is_file()
        {
            if let Ok(raw) = fs::read(&manifest_path) {
                let sha = manifest_sha256_of(&raw);
                if let Ok(m) = serde_json::from_slice::<SkillBundleManifest>(&raw) {
                    let skill_ids = extract_skill_ids_from_manifest(&m);
                    return (
                        m.id,
                        m.name,
                        m.version,
                        m.content_hash,
                        sha,
                        m.files.len(),
                        skill_ids,
                    );
                }
                return (
                    dir_id.to_string(),
                    dir_id.to_string(),
                    dir_version.to_string(),
                    String::new(),
                    sha,
                    0,
                    Vec::new(),
                );
            }
        }
    }
    (
        dir_id.to_string(),
        dir_id.to_string(),
        dir_version.to_string(),
        String::new(),
        String::new(),
        0,
        Vec::new(),
    )
}

fn evaluate_installed_signature(
    installed_dir: &Path,
    manifest: &SkillBundleManifest,
    manifest_sha256: &str,
    trusted_dirs: &[&Path],
) -> PublisherSignatureOutcome {
    let sig_path = installed_dir.join(SKILL_BUNDLE_SIGNATURE_FILE);
    let Ok(meta) = fs::symlink_metadata(&sig_path) else {
        return PublisherSignatureOutcome {
            publisher_verified: false,
            publisher_id: None,
            signature_status: "unsigned".to_string(),
        };
    };
    if crate::agent_gate_policy::metadata_is_symlink_or_reparse_point(&meta) || !meta.is_file() {
        return PublisherSignatureOutcome {
            publisher_verified: false,
            publisher_id: None,
            signature_status: "invalid".to_string(),
        };
    }
    let Ok(raw_sig) = fs::read(&sig_path) else {
        return PublisherSignatureOutcome {
            publisher_verified: false,
            publisher_id: None,
            signature_status: "invalid".to_string(),
        };
    };
    let Ok(trusted) = load_trusted_publisher_keys(trusted_dirs) else {
        return PublisherSignatureOutcome {
            publisher_verified: false,
            publisher_id: None,
            signature_status: "invalid".to_string(),
        };
    };
    match verify_publisher_signature_bytes(&raw_sig, manifest, manifest_sha256, &trusted) {
        Ok(outcome) => outcome,
        Err(reason) => PublisherSignatureOutcome {
            publisher_verified: false,
            publisher_id: None,
            signature_status: if reason.contains("has been revoked") {
                "revoked".to_string()
            } else {
                "invalid".to_string()
            },
        },
    }
}

#[cfg(test)]
pub(crate) fn list_installed_impl(
    dest_root: &str,
) -> Result<Vec<SkillBundleInstalledEntry>, String> {
    list_installed_impl_with_trusted_dirs(dest_root, &[])
}

pub(crate) fn list_installed_impl_with_trusted_dirs(
    dest_root: &str,
    extra_trusted_dirs: &[&Path],
) -> Result<Vec<SkillBundleInstalledEntry>, String> {
    let root = validate_clean_abs_path(dest_root, "dest_root")?;
    crate::fs_scope::assert_path(&root, crate::fs_scope::Access::Read)?;
    assert_no_symlink_in_path_ancestors(&root)?;

    let bundles_root = root.join("skill_bundle");
    let bundles_meta = match fs::symlink_metadata(&bundles_root) {
        Ok(m) => m,
        Err(e) if e.kind() == ErrorKind::NotFound => return Ok(Vec::new()),
        Err(e) => {
            return Err(format!(
                "[skill_bundle] failed to inspect '{}': {e}",
                bundles_root.display()
            ));
        }
    };
    if crate::agent_gate_policy::metadata_is_symlink_or_reparse_point(&bundles_meta) {
        return Err(format!(
            "[skill_bundle] symlink rejected at {}",
            bundles_root.display()
        ));
    }
    if !bundles_meta.is_dir() {
        return Err(format!(
            "[skill_bundle] '{}' is not a directory",
            bundles_root.display()
        ));
    }

    let mut entries = Vec::new();
    let id_iter = fs::read_dir(&bundles_root).map_err(|e| {
        format!(
            "[skill_bundle] read_dir '{}' failed: {e}",
            bundles_root.display()
        )
    })?;
    for id_entry in id_iter {
        let id_entry = match id_entry {
            Ok(e) => e,
            Err(_) => continue,
        };
        let id_path = id_entry.path();
        let Ok(id_meta) = fs::symlink_metadata(&id_path) else {
            continue;
        };
        if crate::agent_gate_policy::metadata_is_symlink_or_reparse_point(&id_meta)
            || !id_meta.is_dir()
        {
            continue;
        }
        let dir_id = id_entry.file_name().to_string_lossy().to_string();

        let Ok(ver_iter) = fs::read_dir(&id_path) else {
            continue;
        };
        for ver_entry in ver_iter {
            let ver_entry = match ver_entry {
                Ok(e) => e,
                Err(_) => continue,
            };
            let installed_dir = ver_entry.path();
            let Ok(ver_meta) = fs::symlink_metadata(&installed_dir) else {
                continue;
            };
            if crate::agent_gate_policy::metadata_is_symlink_or_reparse_point(&ver_meta)
                || !ver_meta.is_dir()
            {
                continue;
            }
            let dir_version = ver_entry.file_name().to_string_lossy().to_string();
            let installed_dir_display = display_posix(&installed_dir);

            match verify_installed_bundle_dir(&installed_dir) {
                Ok(verified) => {
                    let (trust_level, reviewed_at, reviewer_note) =
                        match read_verified_review_receipt(
                            &installed_dir,
                            &verified.manifest.id,
                            &verified.manifest.version,
                            &verified.content_hash,
                            &verified.manifest_sha256,
                        ) {
                            Ok(Some(receipt)) => (
                                SKILL_BUNDLE_TRUST_REVIEWED.to_string(),
                                Some(receipt.reviewed_at),
                                receipt.reviewer_note,
                            ),
                            Ok(None) | Err(_) => {
                                (SKILL_BUNDLE_TRUST_UNTRUSTED.to_string(), None, None)
                            }
                        };
                    let mut trust_dirs: Vec<&Path> = extra_trusted_dirs.to_vec();
                    if trust_dirs.is_empty() {
                        trust_dirs.push(root.as_path());
                    }
                    let sig_outcome = evaluate_installed_signature(
                        &installed_dir,
                        &verified.manifest,
                        &verified.manifest_sha256,
                        &trust_dirs,
                    );
                    entries.push(SkillBundleInstalledEntry {
                        id: verified.manifest.id,
                        name: verified.manifest.name,
                        version: verified.manifest.version,
                        installed_dir: installed_dir_display,
                        trust_level,
                        content_hash: verified.content_hash,
                        manifest_sha256: verified.manifest_sha256,
                        file_count: verified.manifest.files.len(),
                        reviewed_at,
                        reviewer_note,
                        skill_ids: verified.skill_ids,
                        integrity_ok: true,
                        publisher_verified: sig_outcome.publisher_verified,
                        publisher_id: sig_outcome.publisher_id,
                        signature_status: sig_outcome.signature_status,
                    });
                }
                Err(_) => {
                    let (id, name, version, content_hash, manifest_sha256, file_count, skill_ids) =
                        read_fallback_manifest_metadata(&installed_dir, &dir_id, &dir_version);
                    entries.push(SkillBundleInstalledEntry {
                        id,
                        name,
                        version,
                        installed_dir: installed_dir_display,
                        trust_level: SKILL_BUNDLE_TRUST_UNTRUSTED.to_string(),
                        content_hash,
                        manifest_sha256,
                        file_count,
                        reviewed_at: None,
                        reviewer_note: None,
                        skill_ids,
                        integrity_ok: false,
                        publisher_verified: false,
                        publisher_id: None,
                        signature_status: "invalid".to_string(),
                    });
                }
            }
        }
    }

    entries.sort_by(|a, b| a.id.cmp(&b.id).then_with(|| a.version.cmp(&b.version)));
    Ok(entries)
}

fn authorize_review_receipt_path(receipt_path: &Path) -> Result<(), String> {
    let (raw_segs, folded_segs) =
        crate::agent_gate_policy::normalized_lower_segments(&receipt_path.to_string_lossy());
    let has_novel_seg = raw_segs
        .iter()
        .chain(folded_segs.iter())
        .any(|seg| seg == ".novel");
    let target = classify_target(receipt_path);
    let decision = may_write(WriteSource::SkillImport, receipt_path);
    let effective_decision = if target == WriteTarget::UserAssetBody && !has_novel_seg {
        decision
    } else {
        WriteDecision::Deny
    };
    log::info!(
        "{}",
        crate::canon::write_authority::audit_line(&crate::canon::write_authority::audit_record(
            WriteSource::SkillImport,
            receipt_path,
            effective_decision,
        ))
    );
    if !effective_decision.is_permitted() {
        return Err(format!(
            "[skill_bundle] write denied by write_authority for {} (review receipts may only be stored inside user-assets, never QM/, canon/, .novel/, or arbitrary paths)",
            receipt_path.display()
        ));
    }
    Ok(())
}

fn sanitize_reviewer_note(reviewer_note: Option<&str>) -> Result<Option<String>, String> {
    match reviewer_note {
        None => Ok(None),
        Some(raw) => {
            if raw.chars().any(char::is_control) {
                return Err(
                    "[skill_bundle] reviewer_note must not contain control characters".to_string(),
                );
            }
            let trimmed = raw.trim();
            if trimmed.is_empty() {
                Ok(None)
            } else if trimmed.chars().count() > MAX_REVIEWER_NOTE_CHARS {
                Err(format!(
                    "[skill_bundle] reviewer_note exceeds max length ({MAX_REVIEWER_NOTE_CHARS} chars)"
                ))
            } else {
                Ok(Some(trimmed.to_string()))
            }
        }
    }
}

fn write_review_receipt(
    dir: &Path,
    receipt_path: &Path,
    receipt_path_display: String,
    reviewer_note: Option<&str>,
) -> Result<SkillBundleReviewResult, String> {
    let clean_note = sanitize_reviewer_note(reviewer_note)?;
    let verified = verify_installed_bundle_dir(dir)?;
    let reviewed_at = chrono::Utc::now().to_rfc3339();
    let receipt = SkillBundleReviewReceipt {
        schema: SKILL_BUNDLE_REVIEW_SCHEMA.to_string(),
        schema_version: SKILL_BUNDLE_REVIEW_SCHEMA_VERSION,
        bundle_id: verified.manifest.id.clone(),
        bundle_version: verified.manifest.version.clone(),
        trust_level: SKILL_BUNDLE_TRUST_REVIEWED.to_string(),
        content_hash: verified.content_hash.clone(),
        manifest_sha256: verified.manifest_sha256.clone(),
        reviewed_at: reviewed_at.clone(),
        reviewer_note: clean_note,
    };
    let mut encoded = serde_json::to_vec_pretty(&receipt)
        .map_err(|e| format!("[skill_bundle] serialize review receipt failed: {e}"))?;
    encoded.push(b'\n');
    crate::commands::fs::write_atomic_physical_bytes(receipt_path, &encoded)
        .map_err(|e| format!("[skill_bundle] write review receipt failed: {e}"))?;

    Ok(SkillBundleReviewResult {
        ok: true,
        bundle_id: verified.manifest.id,
        bundle_version: verified.manifest.version,
        trust_level: SKILL_BUNDLE_TRUST_REVIEWED.to_string(),
        content_hash: verified.content_hash,
        manifest_sha256: verified.manifest_sha256,
        receipt_path: receipt_path_display,
        reviewed_at: Some(reviewed_at),
    })
}

fn revoke_review_receipt(
    dir: &Path,
    receipt_path: &Path,
    receipt_path_display: String,
) -> Result<SkillBundleReviewResult, String> {
    let manifest_path = dir.join(SKILL_BUNDLE_MANIFEST_FILE);
    let manifest_meta = fs::symlink_metadata(&manifest_path).map_err(|e| {
        format!(
            "[skill_bundle] {SKILL_BUNDLE_MANIFEST_FILE} missing or unreadable in '{}': {e}",
            dir.display()
        )
    })?;
    if crate::agent_gate_policy::metadata_is_symlink_or_reparse_point(&manifest_meta)
        || !manifest_meta.is_file()
    {
        return Err(format!(
            "[skill_bundle] {SKILL_BUNDLE_MANIFEST_FILE} must be a regular non-symlink file"
        ));
    }
    let raw_manifest = fs::read(&manifest_path)
        .map_err(|e| format!("[skill_bundle] read {SKILL_BUNDLE_MANIFEST_FILE} failed: {e}"))?;
    let manifest_sha256 = manifest_sha256_of(&raw_manifest);
    let manifest: SkillBundleManifest = serde_json::from_slice(&raw_manifest)
        .map_err(|e| format!("[skill_bundle] manifest parse failed: {e}"))?;
    validate_manifest(&manifest)?;

    match fs::remove_file(receipt_path) {
        Ok(()) => {}
        Err(e) if e.kind() == ErrorKind::NotFound => {}
        Err(e) => {
            return Err(format!(
                "[skill_bundle] remove review receipt '{}' failed: {e}",
                receipt_path.display()
            ));
        }
    }

    Ok(SkillBundleReviewResult {
        ok: true,
        bundle_id: manifest.id,
        bundle_version: manifest.version,
        trust_level: SKILL_BUNDLE_TRUST_UNTRUSTED.to_string(),
        content_hash: manifest.content_hash,
        manifest_sha256,
        receipt_path: receipt_path_display,
        reviewed_at: None,
    })
}

pub(crate) fn mark_reviewed_impl(
    installed_dir: &str,
    reviewed: bool,
    confirmed: bool,
    reviewer_note: Option<&str>,
) -> Result<SkillBundleReviewResult, String> {
    let dir = validate_clean_abs_path(installed_dir, "installed_dir")?;
    crate::fs_scope::assert_path(&dir, crate::fs_scope::Access::Write)?;
    if !confirmed {
        return Err(
            "[skill_bundle] human confirmation (confirmed=true) is required to update bundle review status"
                .to_string(),
        );
    }

    assert_no_symlink_in_path_ancestors(&dir)?;

    let dir_meta = fs::symlink_metadata(&dir).map_err(|e| {
        format!(
            "[skill_bundle] installed_dir does not exist or cannot be inspected '{}': {e}",
            dir.display()
        )
    })?;
    if crate::agent_gate_policy::metadata_is_symlink_or_reparse_point(&dir_meta)
        || !dir_meta.is_dir()
    {
        return Err(format!(
            "[skill_bundle] installed_dir must be an existing non-symlink directory: {}",
            dir.display()
        ));
    }

    let receipt_path = dir.join(SKILL_BUNDLE_REVIEW_RECEIPT_FILE);
    authorize_review_receipt_path(&receipt_path)?;

    let _mutation =
        crate::commands::fs::lock_file_mutations().map_err(|e| format!("[skill_bundle] {e}"))?;

    if let Ok(meta) = fs::symlink_metadata(&receipt_path) {
        if crate::agent_gate_policy::metadata_is_symlink_or_reparse_point(&meta) {
            return Err(format!(
                "[skill_bundle] symlink review receipt path rejected: {}",
                receipt_path.display()
            ));
        }
        if !meta.is_file() {
            return Err(format!(
                "[skill_bundle] review receipt path exists and is not a regular file: {}",
                receipt_path.display()
            ));
        }
    }

    let receipt_path_display = display_posix(&receipt_path);
    if reviewed {
        write_review_receipt(&dir, &receipt_path, receipt_path_display, reviewer_note)
    } else {
        revoke_review_receipt(&dir, &receipt_path, receipt_path_display)
    }
}

#[cfg(test)]
#[path = "skill_bundle_installed_tests.rs"]
mod skill_bundle_installed_coverage_tests;
