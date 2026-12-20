// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

//! Canon 备份包解包校验与两阶段原子替换回滚逻辑（从 `canon/export.rs` 拆分）。

use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};

use tauri::AppHandle;
use zip::ZipArchive;

use super::export::{
    emit_canon_progress, parse_sidecar_checksum_strict, FORMAT_VERSION, MANIFEST_ENTRY,
    MANIFEST_KIND,
};
use super::export_fs::{
    assert_no_symlink_in_ancestors, check_symlink_or_reparse_point,
    compute_content_digest_from_disk, enumerate_entries, err_ctx, read_entry_bytes,
    safe_staging_target, staged_roots, stream_file_sha256, DRAFTS_PREFIX, DRAFTS_REL,
    LANCEDB_PREFIX, LANCEDB_REL, LEGACY_WIKI_REL, MAX_ARCHIVE_ENTRIES,
    MAX_ENTRY_UNCOMPRESSED_BYTES, MAX_MANIFEST_ENTRY_BYTES, MAX_TOTAL_UNCOMPRESSED_BYTES,
    QM_DRAFTS_PREFIX, QM_DRAFTS_REL, QM_REL, ROOT_DOCS_PREFIX, ROOT_DOC_WHITELIST,
    SNAPSHOTS_PREFIX, SNAPSHOTS_REL, STATUS_PREFIX, STATUS_REL, WIKI_PREFIX,
};
use super::export_types::{CanonBackupComponentCounts, ManifestComponents, ProjectBackupManifest};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum CanonSanitizeKind {
    StrictJson,
    LenientJson,
    Jsonl,
}

pub(super) fn canon_entry_sanitize_kind(entry_name: &str) -> Option<CanonSanitizeKind> {
    let lower = entry_name.to_ascii_lowercase();
    if lower.starts_with(STATUS_PREFIX) {
        if lower.ends_with(".json") {
            return Some(CanonSanitizeKind::StrictJson);
        }
        if lower.ends_with(".jsonl") {
            return Some(CanonSanitizeKind::Jsonl);
        }
    }
    if lower.starts_with(DRAFTS_PREFIX) || lower.starts_with(SNAPSHOTS_PREFIX) {
        if lower.ends_with(".json") {
            return Some(CanonSanitizeKind::LenientJson);
        }
        if lower.ends_with(".jsonl") {
            return Some(CanonSanitizeKind::Jsonl);
        }
    }
    None
}

pub(super) fn read_and_sanitize_canon_entry(
    entry_name: &str,
    path: &Path,
) -> Result<Vec<u8>, String> {
    let Some(kind) = canon_entry_sanitize_kind(entry_name) else {
        return fs::read(path)
            .map_err(|e| err_ctx(format!("读取 {} 失败", path.display()).as_str(), e));
    };
    let cap = crate::commands::backup::MAX_SANITIZED_PROJECT_JSON_BYTES;
    let file = fs::File::open(path)
        .map_err(|e| err_ctx(format!("打开 {} 失败", path.display()).as_str(), e))?;
    let mut raw = Vec::new();
    std::io::Read::take(std::io::BufReader::new(file), cap.saturating_add(1))
        .read_to_end(&mut raw)
        .map_err(|e| err_ctx(format!("读取 {} 失败", path.display()).as_str(), e))?;
    match kind {
        CanonSanitizeKind::StrictJson => {
            crate::commands::backup_sanitize::sanitize_backup_json_bytes_preserving_clean(
                &raw, entry_name, true,
            )
        }
        CanonSanitizeKind::LenientJson => {
            crate::commands::backup_sanitize::sanitize_backup_json_bytes_preserving_clean(
                &raw, entry_name, false,
            )
        }
        CanonSanitizeKind::Jsonl => {
            crate::commands::backup_sanitize::sanitize_backup_jsonl_bytes(&raw, entry_name)
        }
    }
}

/// 恢复提交前二次脱敏暂存目录中的 `status/`、`drafts/`、`snapshots/` JSON/JSONL，防止外部构造包携带凭据落盘（D4.2）。
pub(super) fn sanitize_staged_canon_files(staging_root: &Path) -> Result<(), String> {
    let roots = staged_roots(staging_root)?;
    let entries = enumerate_entries(&roots)?;
    for (entry_name, path) in entries {
        if canon_entry_sanitize_kind(&entry_name).is_none() {
            continue;
        }
        let sanitized = read_and_sanitize_canon_entry(&entry_name, &path)?;
        fs::write(&path, sanitized).map_err(|e| {
            err_ctx(
                format!("写入脱敏暂存文件 {} 失败", path.display()).as_str(),
                e,
            )
        })?;
    }
    Ok(())
}

/// 统计条目中 7 个组件各自包含的文件数。
pub(super) fn count_entries_by_component(
    entries: &[(String, PathBuf)],
) -> CanonBackupComponentCounts {
    let mut counts = CanonBackupComponentCounts::default();
    for (name, _) in entries {
        if name.starts_with(STATUS_PREFIX) {
            counts.status += 1;
        } else if name.starts_with(DRAFTS_PREFIX) {
            counts.drafts += 1;
        } else if name.starts_with(QM_DRAFTS_PREFIX) {
            counts.qm_drafts += 1;
        } else if name.starts_with(LANCEDB_PREFIX) {
            counts.canon_lancedb += 1;
        } else if name.starts_with(WIKI_PREFIX) {
            counts.wiki += 1;
        } else if name.starts_with(SNAPSHOTS_PREFIX) {
            counts.snapshots += 1;
        } else if name.starts_with(ROOT_DOCS_PREFIX) {
            counts.root_docs += 1;
        }
    }
    counts
}

/// 容器层校验：有期望值用期望值，否则严格读取 sidecar（仅 NotFound 降级返回 None；损坏/空/非 64 位 hex/读失败硬中止）。
pub(super) fn compare_container_checksum(
    zip_path: &Path,
    expected: Option<&str>,
) -> Result<(Option<bool>, String), String> {
    let actual = stream_file_sha256(zip_path)?;
    let expected_norm = match expected.map(str::trim).filter(|s| !s.is_empty()) {
        Some(exp) => Some(exp.to_lowercase()),
        None => parse_sidecar_checksum_strict(zip_path)?,
    };
    Ok((
        expected_norm.map(|exp| exp == actual.to_lowercase()),
        actual,
    ))
}

/// 校验后的 staging 结果。
pub(super) struct StagedArchive {
    pub(super) manifest: ProjectBackupManifest,
    pub(super) staged_files: u64,
    pub(super) component_counts: CanonBackupComponentCounts,
    /// 容器层 SHA-256 校验和比对结果（None = 无期望值且无 sidecar，如实透传）。
    pub(super) container_checksum_verified: Option<bool>,
}

#[derive(Clone, Copy)]
pub(super) struct StageArchiveParams<'a> {
    pub(super) app: Option<&'a AppHandle>,
    pub(super) operation: &'a str,
    pub(super) zip_path: &'a Path,
    pub(super) staging_root: &'a Path,
    pub(super) expected_checksum: Option<&'a str>,
    pub(super) passphrase: Option<&'a str>,
    pub(super) allow_unverified_container: bool,
}

fn read_and_validate_manifest(
    archive: &mut ZipArchive<fs::File>,
    passphrase: Option<&str>,
    total_uncompressed: &mut u64,
) -> Result<(Vec<String>, ProjectBackupManifest), String> {
    if archive.len() > MAX_ARCHIVE_ENTRIES {
        return Err(format!(
            "安全拦截：zip 条目总数 {} 超过上限 {MAX_ARCHIVE_ENTRIES}",
            archive.len()
        ));
    }

    let names: Vec<String> = archive
        .file_names()
        .map(|res| res.map(|s| s.into_owned()))
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| err_ctx("备份归档存在非法条目名，已拒绝恢复", e))?;
    let manifest_index = names
        .iter()
        .position(|n| n == MANIFEST_ENTRY)
        .ok_or_else(|| {
            "缺少 manifest.json：不是有效的项目备份包（注意：全局备份请走设置页数据管理）"
                .to_string()
        })?;

    let manifest_bytes = read_entry_bytes(
        archive,
        manifest_index,
        passphrase,
        MAX_MANIFEST_ENTRY_BYTES,
        total_uncompressed,
        MAX_TOTAL_UNCOMPRESSED_BYTES,
    )?;
    let manifest: ProjectBackupManifest = serde_json::from_slice(&manifest_bytes)
        .map_err(|e| err_ctx("解析 manifest.json 失败", e))?;
    if manifest.kind != MANIFEST_KIND {
        return Err(format!(
            "备份类型不符：期望 \"{MANIFEST_KIND}\"，实际 \"{}\"",
            manifest.kind
        ));
    }
    if manifest.format_version == 0 {
        return Err("备份格式版本无效（0）".to_string());
    }
    if manifest.format_version > FORMAT_VERSION {
        return Err(format!(
            "备份格式版本 {} 高于当前支持版本 {FORMAT_VERSION}，请升级应用后再恢复",
            manifest.format_version
        ));
    }
    Ok((names, manifest))
}

fn extract_entries_to_staging(
    archive: &mut ZipArchive<fs::File>,
    names: &[String],
    params: &StageArchiveParams<'_>,
    warnings: &mut Vec<String>,
    total_uncompressed: &mut u64,
) -> Result<u64, String> {
    fs::create_dir_all(params.staging_root).map_err(|e| err_ctx("创建暂存目录失败", e))?;
    let staging_canonical = params
        .staging_root
        .canonicalize()
        .map_err(|e| err_ctx("解析暂存目录失败", e))?;

    let mut staged_files: u64 = 0;
    for (index, name) in names.iter().enumerate() {
        if name == MANIFEST_ENTRY || name.ends_with('/') {
            continue;
        }
        let target = match safe_staging_target(&staging_canonical, name)? {
            Some(t) => t,
            None => {
                warnings.push(format!("跳过未知条目: {name}"));
                continue;
            }
        };
        if let Some(parent) = target.parent() {
            fs::create_dir_all(parent)
                .map_err(|e| err_ctx(format!("创建目录 {} 失败", parent.display()).as_str(), e))?;
        }
        let data = read_entry_bytes(
            archive,
            index,
            params.passphrase,
            MAX_ENTRY_UNCOMPRESSED_BYTES,
            total_uncompressed,
            MAX_TOTAL_UNCOMPRESSED_BYTES,
        )?;
        fs::write(&target, &data).map_err(|e| {
            err_ctx(
                format!("写入暂存文件 {} 失败", target.display()).as_str(),
                e,
            )
        })?;
        staged_files += 1;
        // ③-3：解压进度（current=已解压文件数, total=包内条目数, message=条目名）。
        emit_canon_progress(
            params.app,
            params.operation,
            "extract",
            staged_files as usize,
            names.len(),
            name,
        );
    }
    Ok(staged_files)
}

/// 公共前置流程：开 zip → 容器校验和 → 条目数与解压体积护栏 → 读 manifest →
/// 全量解压到 staging → 内容层摘要复核。任何一层不过即 Err（restore / verify 共用）。
pub(super) fn stage_verified_archive(
    params: &StageArchiveParams<'_>,
    warnings: &mut Vec<String>,
    container_verified_out: &mut Option<bool>,
) -> Result<StagedArchive, String> {
    match fs::metadata(params.zip_path) {
        Ok(meta) if meta.is_file() => {}
        Ok(_) => {
            return Err(format!(
                "备份路径不是普通文件: {}",
                params.zip_path.display()
            ))
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            return Err(format!("备份文件不存在: {}", params.zip_path.display()));
        }
        Err(e) => {
            return Err(err_ctx(
                format!("检查备份文件 {} 失败", params.zip_path.display()).as_str(),
                e,
            ));
        }
    }

    // ── 容器层校验和 ──
    let (container_match, _computed_hex) =
        compare_container_checksum(params.zip_path, params.expected_checksum)?;
    *container_verified_out = container_match;
    match container_match {
        Some(true) => {}
        Some(false) => {
            return Err("SHA-256 校验和不匹配：备份文件可能已被篡改或损坏，已中止恢复".to_string())
        }
        None if params.allow_unverified_container => warnings.push(
            "无法找到 .sha256 校验和文件且未提供期望值，已在显式允许未校验容器模式下继续，仅依赖包内内容摘要校验"
                .to_string(),
        ),
        None => {
            return Err(
                "安全拦截：缺少 .sha256 容器校验和文件且未提供 expectedChecksum，默认拒绝恢复未校验备份（如需强制恢复请显式开启 allowUnverifiedContainer）"
                    .to_string(),
            )
        }
    }

    // ── 开包 + 条目数上限 + manifest ──
    let file = fs::File::open(params.zip_path).map_err(|e| err_ctx("打开备份文件失败", e))?;
    let mut archive =
        ZipArchive::new(file).map_err(|e| err_ctx("读取备份文件失败，可能已损坏", e))?;
    let mut total_uncompressed: u64 = 0;
    let (names, manifest) =
        read_and_validate_manifest(&mut archive, params.passphrase, &mut total_uncompressed)?;

    // ── 全量解压到 staging（Zip-Slip + zip 炸弹防护；未知前缀跳过并警告）──
    let staged_files = extract_entries_to_staging(
        &mut archive,
        &names,
        params,
        warnings,
        &mut total_uncompressed,
    )?;

    // ── 内容层摘要复核（从磁盘重算）──
    let roots = staged_roots(params.staging_root)?;
    let entries = enumerate_entries(&roots)?;
    let component_counts = count_entries_by_component(&entries);
    let actual_digest = compute_content_digest_from_disk(&entries)?;
    if actual_digest != manifest.content_sha256.to_lowercase() {
        return Err(
            "内容摘要校验失败：解压后的文件与 manifest 记录不一致（包损坏或口令/版本异常），已中止"
                .to_string(),
        );
    }

    Ok(StagedArchive {
        manifest,
        staged_files,
        component_counts,
        container_checksum_verified: container_match,
    })
}

// ──────────────────────────────────────────────────────────────────────────
// 两阶段原子替换与逆序回滚（M2-04 + P0-03 7 组件全覆盖）
// ──────────────────────────────────────────────────────────────────────────

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum RestoreComponentKind {
    Status,
    Drafts,
    CanonLanceDb,
    Wiki,
    Snapshots,
    QmDrafts,
    RootDoc(&'static str),
}

impl RestoreComponentKind {
    pub(super) fn label(self) -> &'static str {
        match self {
            Self::Status => "status.json",
            Self::Drafts => "drafts",
            Self::CanonLanceDb => "canon-lancedb",
            Self::Wiki => "wiki",
            Self::Snapshots => "snapshots",
            Self::QmDrafts => "qm-drafts",
            Self::RootDoc(name) => name,
        }
    }

    pub(super) fn is_dir(self) -> bool {
        matches!(
            self,
            Self::Drafts | Self::CanonLanceDb | Self::Wiki | Self::Snapshots | Self::QmDrafts
        )
    }
}

pub(super) struct SwappedComponent {
    pub(super) kind: RestoreComponentKind,
    pub(super) staged: PathBuf,
    pub(super) current: PathBuf,
    pub(super) aside: PathBuf,
    pub(super) existed_before: bool,
}

#[derive(Debug, Clone, Default)]
pub(super) struct ReplaceOutcome {
    pub(super) restored_status: bool,
    pub(super) restored_drafts: bool,
    pub(super) restored_canon_lancedb: bool,
    pub(super) restored_wiki: bool,
    pub(super) restored_snapshots: bool,
    pub(super) restored_qm_drafts: bool,
    pub(super) restored_root_docs: bool,
    pub(super) error: Option<String>,
}

/// BLOCKING-1 铁律：v2 恢复 `wiki/` 时优先替换现存 `{project}/QM`，
/// 否则若 `{project}/wiki` 存在则替换 `wiki/`，两者皆无（仅 `ErrorKind::NotFound`）默认写 `{project}/QM`；
/// 任意非 `NotFound` 元数据错误一律 fail-closed 中止恢复。
pub(super) fn resolve_wiki_restore_target(project: &Path) -> Result<PathBuf, String> {
    let qm = project.join(QM_REL);
    match fs::symlink_metadata(&qm) {
        Ok(meta) => {
            if crate::agent_gate_policy::metadata_is_symlink_or_reparse_point(&meta) {
                return Err(format!(
                    "安全拦截：恢复目标 {} 为符号链接或重解析点，已中止恢复",
                    qm.display()
                ));
            }
            if !meta.is_dir() {
                return Err(format!(
                    "安全拦截：恢复目标 {} 已存在但不是目录，已中止恢复",
                    qm.display()
                ));
            }
            return Ok(qm);
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
        Err(e) => {
            return Err(format!(
                "检查恢复目标 {} 失败，已中止恢复: {e}",
                qm.display()
            ));
        }
    }
    let legacy = project.join(LEGACY_WIKI_REL);
    match fs::symlink_metadata(&legacy) {
        Ok(meta) => {
            if crate::agent_gate_policy::metadata_is_symlink_or_reparse_point(&meta) {
                return Err(format!(
                    "安全拦截：恢复目标 {} 为符号链接或重解析点，已中止恢复",
                    legacy.display()
                ));
            }
            if !meta.is_dir() {
                return Err(format!(
                    "安全拦截：恢复目标 {} 已存在但不是目录，已中止恢复",
                    legacy.display()
                ));
            }
            return Ok(legacy);
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
        Err(e) => {
            return Err(format!(
                "检查恢复目标 {} 失败，已中止恢复: {e}",
                legacy.display()
            ));
        }
    }
    Ok(qm)
}

type PlannedSwap = (RestoreComponentKind, PathBuf, PathBuf, PathBuf);

fn build_replace_plan(
    components: &ManifestComponents,
    staging: &Path,
    project: &Path,
    backups_root: &Path,
    stamp: &str,
) -> Result<Vec<PlannedSwap>, ReplaceOutcome> {
    // BLOCKING-R2-02：在构建计划或创建目录前，先确认项目根与 backups_root 及其祖先链不含符号链接/重解析点。
    match check_symlink_or_reparse_point(project) {
        Ok(false) => {}
        Ok(true) => {
            return Err(ReplaceOutcome {
                error: Some(format!(
                    "安全拦截：项目根目录 {} 为符号链接或重解析点，已中止替换",
                    project.display()
                )),
                ..Default::default()
            });
        }
        Err(e) => {
            return Err(ReplaceOutcome {
                error: Some(format!(
                    "检查项目根目录 {} 失败，已中止替换: {e}",
                    project.display()
                )),
                ..Default::default()
            });
        }
    }
    match check_symlink_or_reparse_point(backups_root) {
        Ok(false) => {}
        Ok(true) => {
            return Err(ReplaceOutcome {
                error: Some(format!(
                    "安全拦截：备份暂存根目录 {} 或其祖先链含符号链接或重解析点，已中止替换",
                    backups_root.display()
                )),
                ..Default::default()
            });
        }
        Err(e) => {
            return Err(ReplaceOutcome {
                error: Some(format!(
                    "检查备份暂存根目录 {} 失败，已中止替换: {e}",
                    backups_root.display()
                )),
                ..Default::default()
            });
        }
    }
    if let Err(e) = assert_no_symlink_in_ancestors(project, backups_root) {
        return Err(ReplaceOutcome {
            error: Some(format!(
                "安全拦截：备份暂存根目录 {} 或其祖先链含符号链接或重解析点，已中止替换 ({e})",
                backups_root.display()
            )),
            ..Default::default()
        });
    }

    let mut plan: Vec<PlannedSwap> = Vec::new();
    if components.status {
        plan.push((
            RestoreComponentKind::Status,
            staging.join("status").join("status.json"),
            project.join(STATUS_REL),
            backups_root.join(format!(".t34c-old-status-{stamp}.json")),
        ));
    }
    if components.drafts {
        plan.push((
            RestoreComponentKind::Drafts,
            staging.join("drafts"),
            project.join(DRAFTS_REL),
            backups_root.join(format!(".t34c-old-drafts-{stamp}")),
        ));
    }
    if components.canon_lancedb {
        plan.push((
            RestoreComponentKind::CanonLanceDb,
            staging.join("canon-lancedb"),
            project.join(LANCEDB_REL),
            backups_root.join(format!(".t34c-old-lancedb-{stamp}")),
        ));
    }
    if components.wiki {
        match resolve_wiki_restore_target(project) {
            Ok(wiki_target) => plan.push((
                RestoreComponentKind::Wiki,
                staging.join("wiki"),
                wiki_target,
                backups_root.join(format!(".t34c-old-wiki-{stamp}")),
            )),
            Err(e) => {
                return Err(ReplaceOutcome {
                    error: Some(e),
                    ..Default::default()
                });
            }
        }
    }
    if components.snapshots {
        plan.push((
            RestoreComponentKind::Snapshots,
            staging.join("snapshots"),
            project.join(SNAPSHOTS_REL),
            backups_root.join(format!(".t34c-old-snapshots-{stamp}")),
        ));
    }
    if components.qm_drafts {
        plan.push((
            RestoreComponentKind::QmDrafts,
            staging.join("qm-drafts"),
            project.join(QM_DRAFTS_REL),
            backups_root.join(format!(".t34c-old-qm-drafts-{stamp}")),
        ));
    }
    if components.root_docs {
        let mut sorted_whitelist = ROOT_DOC_WHITELIST;
        sorted_whitelist.sort();
        let mut found_any_root_doc = false;
        for name in sorted_whitelist {
            let staged_doc = staging.join("root-docs").join(name);
            if staged_doc.is_file() {
                found_any_root_doc = true;
                plan.push((
                    RestoreComponentKind::RootDoc(name),
                    staged_doc,
                    project.join(name),
                    backups_root.join(format!(".t34c-old-rootdoc-{name}-{stamp}")),
                ));
            }
        }
        if !found_any_root_doc {
            return Err(ReplaceOutcome {
                error: Some(format!(
                    "暂存目录缺少组件 root-docs 白名单文件 ({})，已中止替换",
                    staging.join("root-docs").display()
                )),
                ..Default::default()
            });
        }
    }
    Ok(plan)
}

fn validate_and_materialize_replace_plan(
    project: &Path,
    backups_root: &Path,
    plan: &[PlannedSwap],
) -> Result<(), ReplaceOutcome> {
    // ── 预检与空目录物化（动真身前完成，校验整条祖先链无 symlink/junction，避免 ENOENT 或半程换位）──
    for (kind, staged, current, aside) in plan {
        if let Err(e) = assert_no_symlink_in_ancestors(project, current) {
            return Err(ReplaceOutcome {
                error: Some(format!(
                    "安全拦截：目标 {} ({}) 或其祖先链含符号链接或重解析点，已中止替换 ({e})",
                    kind.label(),
                    current.display()
                )),
                ..Default::default()
            });
        }
        if let Err(e) = assert_no_symlink_in_ancestors(project, aside) {
            return Err(ReplaceOutcome {
                error: Some(format!(
                    "安全拦截：备份回退路径 {} ({}) 或其祖先链含符号链接或重解析点，已中止替换 ({e})",
                    kind.label(),
                    aside.display()
                )),
                ..Default::default()
            });
        }
        if kind.is_dir() {
            match fs::symlink_metadata(staged) {
                Ok(_) => {}
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                    if let Err(ce) = fs::create_dir_all(staged) {
                        return Err(ReplaceOutcome {
                            error: Some(err_ctx(
                                format!(
                                    "为空目录组件 {} 创建暂存目录 {} 失败",
                                    kind.label(),
                                    staged.display()
                                )
                                .as_str(),
                                ce,
                            )),
                            ..Default::default()
                        });
                    }
                }
                Err(e) => {
                    return Err(ReplaceOutcome {
                        error: Some(err_ctx(
                            format!(
                                "检查暂存目录 {} ({}) 失败，已中止替换",
                                kind.label(),
                                staged.display()
                            )
                            .as_str(),
                            e,
                        )),
                        ..Default::default()
                    });
                }
            }
        } else {
            match fs::symlink_metadata(staged) {
                Ok(meta) if meta.is_file() => {}
                Ok(_) => {
                    return Err(ReplaceOutcome {
                        error: Some(format!(
                            "暂存目录组件 {} 不是普通文件 ({})，已中止替换",
                            kind.label(),
                            staged.display()
                        )),
                        ..Default::default()
                    });
                }
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                    return Err(ReplaceOutcome {
                        error: Some(format!(
                            "暂存目录缺少组件 {} 文件 ({})，已中止替换",
                            kind.label(),
                            staged.display()
                        )),
                        ..Default::default()
                    });
                }
                Err(e) => {
                    return Err(ReplaceOutcome {
                        error: Some(err_ctx(
                            format!(
                                "检查暂存文件 {} ({}) 失败，已中止替换",
                                kind.label(),
                                staged.display()
                            )
                            .as_str(),
                            e,
                        )),
                        ..Default::default()
                    });
                }
            }
        }
    }

    if let Err(e) = fs::create_dir_all(backups_root) {
        return Err(ReplaceOutcome {
            error: Some(err_ctx("创建备份暂存根目录失败", e)),
            ..Default::default()
        });
    }
    Ok(())
}

fn probe_live_target(path: &Path) -> Result<bool, String> {
    match fs::symlink_metadata(path) {
        Ok(meta) => {
            if crate::agent_gate_policy::metadata_is_symlink_or_reparse_point(&meta) {
                Err(format!(
                    "安全拦截：目标 {} 为符号链接或重解析点，已中止替换",
                    path.display()
                ))
            } else {
                Ok(true)
            }
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(false),
        Err(e) => Err(err_ctx(
            format!("检查现有目标 {} 状态失败，已中止替换", path.display()).as_str(),
            e,
        )),
    }
}

pub(super) fn execute_phase1_swaps_with_probe<F, P>(
    plan: Vec<PlannedSwap>,
    warnings: &mut Vec<String>,
    rename_fn: &mut F,
    probe_fn: &mut P,
) -> (Vec<SwappedComponent>, Option<String>, Vec<String>)
where
    F: FnMut(&Path, &Path) -> std::io::Result<()>,
    P: FnMut(&Path) -> Result<bool, String>,
{
    let mut swapped: Vec<SwappedComponent> = Vec::new();
    let mut phase1_err: Option<String> = None;
    let mut rollback_failures: Vec<String> = Vec::new();

    for (kind, staged, current, aside) in plan {
        if let Some(parent) = current.parent() {
            if let Err(e) = fs::create_dir_all(parent) {
                phase1_err = Some(err_ctx(
                    format!("创建目标父目录 {} 失败", parent.display()).as_str(),
                    e,
                ));
                break;
            }
        }
        // DEF-W2-001：仅 ErrorKind::NotFound 视为 existed_before = false；
        // 其余元数据错误（EACCES/EBUSY/EIO 等）立即 fail-closed 中止，绝不覆写未备份的现存文件或误判回滚。
        let existed_before = match probe_fn(&current) {
            Ok(existed) => existed,
            Err(e) => {
                phase1_err = Some(e);
                break;
            }
        };
        if existed_before {
            if let Err(e) = rename_fn(&current, &aside) {
                phase1_err = Some(err_ctx(
                    format!(
                        "移开现有 {} ({}) 失败（可能被其他进程占用）",
                        kind.label(),
                        current.display()
                    )
                    .as_str(),
                    e,
                ));
                break;
            }
        }
        if let Err(e) = rename_fn(&staged, &current) {
            if existed_before {
                if let Err(rb_err) = rename_fn(&aside, &current) {
                    let msg = format!(
                        "恢复 {} 原副本失败（旧副本保留在 {}）: {rb_err}",
                        kind.label(),
                        aside.display()
                    );
                    warnings.push(msg.clone());
                    rollback_failures.push(msg);
                }
            }
            phase1_err = Some(err_ctx(
                format!("就位新 {} ({}) 失败", kind.label(), current.display()).as_str(),
                e,
            ));
            break;
        }
        swapped.push(SwappedComponent {
            kind,
            staged,
            current,
            aside,
            existed_before,
        });
    }

    (swapped, phase1_err, rollback_failures)
}

fn execute_phase1_swaps<F>(
    plan: Vec<PlannedSwap>,
    warnings: &mut Vec<String>,
    rename_fn: &mut F,
) -> (Vec<SwappedComponent>, Option<String>, Vec<String>)
where
    F: FnMut(&Path, &Path) -> std::io::Result<()>,
{
    execute_phase1_swaps_with_probe(plan, warnings, rename_fn, &mut probe_live_target)
}

fn finalize_phase2a_cleanup(
    swapped: &[SwappedComponent],
    warnings: &mut Vec<String>,
) -> ReplaceOutcome {
    let mut outcome = ReplaceOutcome::default();
    for sc in swapped {
        match sc.kind {
            RestoreComponentKind::Status => outcome.restored_status = true,
            RestoreComponentKind::Drafts => outcome.restored_drafts = true,
            RestoreComponentKind::CanonLanceDb => outcome.restored_canon_lancedb = true,
            RestoreComponentKind::Wiki => outcome.restored_wiki = true,
            RestoreComponentKind::Snapshots => outcome.restored_snapshots = true,
            RestoreComponentKind::QmDrafts => outcome.restored_qm_drafts = true,
            RestoreComponentKind::RootDoc(_) => outcome.restored_root_docs = true,
        }
        if sc.existed_before {
            let rm_res = if sc.kind.is_dir() {
                fs::remove_dir_all(&sc.aside)
            } else {
                fs::remove_file(&sc.aside)
            };
            if let Err(e) = rm_res {
                if e.kind() != std::io::ErrorKind::NotFound {
                    warnings.push(format!(
                        "清理旧副本 {} 失败（不影响恢复结果）: {e}",
                        sc.aside.display()
                    ));
                }
            }
        }
    }
    outcome
}

fn rollback_phase2b_swaps<F>(
    swapped: Vec<SwappedComponent>,
    phase1_err: Option<String>,
    mut rollback_failures: Vec<String>,
    warnings: &mut Vec<String>,
    rename_fn: &mut F,
) -> ReplaceOutcome
where
    F: FnMut(&Path, &Path) -> std::io::Result<()>,
{
    let mut restored_status = swapped
        .iter()
        .any(|s| s.kind == RestoreComponentKind::Status);
    let mut restored_drafts = swapped
        .iter()
        .any(|s| s.kind == RestoreComponentKind::Drafts);
    let mut restored_canon_lancedb = swapped
        .iter()
        .any(|s| s.kind == RestoreComponentKind::CanonLanceDb);
    let mut restored_wiki = swapped.iter().any(|s| s.kind == RestoreComponentKind::Wiki);
    let mut restored_snapshots = swapped
        .iter()
        .any(|s| s.kind == RestoreComponentKind::Snapshots);
    let mut restored_qm_drafts = swapped
        .iter()
        .any(|s| s.kind == RestoreComponentKind::QmDrafts);
    let mut remaining_root_docs = swapped
        .iter()
        .filter(|s| matches!(s.kind, RestoreComponentKind::RootDoc(_)))
        .count();

    let had_swapped = !swapped.is_empty();
    for sc in swapped.into_iter().rev() {
        let rolled_back_cleanly = match rename_fn(&sc.current, &sc.staged) {
            Ok(()) => {
                if sc.existed_before {
                    match rename_fn(&sc.aside, &sc.current) {
                        Ok(()) => true,
                        Err(e) => {
                            let msg = format!(
                                "回滚 {} 失败（无法还原旧副本，旧副本保留在 {}）: {e}",
                                sc.kind.label(),
                                sc.aside.display()
                            );
                            warnings.push(msg.clone());
                            rollback_failures.push(msg);
                            false
                        }
                    }
                } else {
                    true
                }
            }
            Err(e) => {
                let msg = format!(
                    "回滚 {} 失败（无法移出新版本，旧副本保留在 {}）: {e}",
                    sc.kind.label(),
                    sc.aside.display()
                );
                warnings.push(msg.clone());
                rollback_failures.push(msg);
                false
            }
        };

        if rolled_back_cleanly {
            match sc.kind {
                RestoreComponentKind::Status => restored_status = false,
                RestoreComponentKind::Drafts => restored_drafts = false,
                RestoreComponentKind::CanonLanceDb => restored_canon_lancedb = false,
                RestoreComponentKind::Wiki => restored_wiki = false,
                RestoreComponentKind::Snapshots => restored_snapshots = false,
                RestoreComponentKind::QmDrafts => restored_qm_drafts = false,
                RestoreComponentKind::RootDoc(_) => {
                    remaining_root_docs = remaining_root_docs.saturating_sub(1);
                }
            }
        }
    }

    let primary_err = phase1_err.unwrap_or_else(|| "替换组件失败".to_string());
    let final_err = if !rollback_failures.is_empty() {
        format!(
            "{primary_err}；部分组件回滚失败: {}",
            rollback_failures.join("；")
        )
    } else if had_swapped {
        format!("{primary_err}（已逆序回滚先前的组件变更）")
    } else {
        primary_err
    };

    ReplaceOutcome {
        restored_status,
        restored_drafts,
        restored_canon_lancedb,
        restored_wiki,
        restored_snapshots,
        restored_qm_drafts,
        restored_root_docs: remaining_root_docs > 0,
        error: Some(final_err),
    }
}

/// 两阶段组件换位（可注入 `rename_fn` 测试半程失败与二次回滚失败）：
/// - v1 兼容：仅对 `manifest.components.* == true` 的组件加入换位计划，绝不触碰为 `false` 的既有目录/文件；
/// - 阶段 1：按 `status → drafts → canon-lancedb → wiki → snapshots → qm-drafts → root-docs(逐文件)`
///   顺序移开旧目标至 `.t34c-old-*` 并就位新目标（暂不删除旧副本）；
/// - 阶段 2A（全部成功）：清理 `.t34c-old-*` 旧副本；
/// - 阶段 2B（任一步失败）：对已换位组件（含逐个 `root-docs` 文件）按逆序回滚并如实回报 `restored_*`。
pub(super) fn replace_staged_components_with_rename<F>(
    components: &ManifestComponents,
    staging: &Path,
    project: &Path,
    backups_root: &Path,
    stamp: &str,
    warnings: &mut Vec<String>,
    mut rename_fn: F,
) -> ReplaceOutcome
where
    F: FnMut(&Path, &Path) -> std::io::Result<()>,
{
    let plan = match build_replace_plan(components, staging, project, backups_root, stamp) {
        Ok(plan) => plan,
        Err(outcome) => return outcome,
    };
    if plan.is_empty() {
        return ReplaceOutcome::default();
    }
    if let Err(outcome) = validate_and_materialize_replace_plan(project, backups_root, &plan) {
        return outcome;
    }

    let (swapped, phase1_err, rollback_failures) =
        execute_phase1_swaps(plan, warnings, &mut rename_fn);
    if phase1_err.is_none() {
        return finalize_phase2a_cleanup(&swapped, warnings);
    }

    rollback_phase2b_swaps(
        swapped,
        phase1_err,
        rollback_failures,
        warnings,
        &mut rename_fn,
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_restore_dir(tag: &str) -> PathBuf {
        let dir =
            std::env::temp_dir().join(format!("niko-def-w2-001-{tag}-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn def_w2_001_phase1_swap_probe_error_aborts_before_touching_live_files() {
        let base = temp_restore_dir("first-err");
        let project = base.join("proj");
        let staging = base.join("staging");
        let backups = base.join("backups");
        fs::create_dir_all(project.join(".novel")).unwrap();
        fs::create_dir_all(staging.join("status")).unwrap();
        fs::create_dir_all(&backups).unwrap();
        let current = project.join(".novel/status.json");
        let staged = staging.join("status/status.json");
        let aside = backups.join("old-status.json");
        fs::write(&current, "LIVE-UNTOUCHED").unwrap();
        fs::write(&staged, "STAGED-NEW").unwrap();

        let plan = vec![(
            RestoreComponentKind::Status,
            staged.clone(),
            current.clone(),
            aside,
        )];
        let mut warnings = Vec::new();
        let mut rename_calls = 0usize;
        let (swapped, phase1_err, rollback_failures) = execute_phase1_swaps_with_probe(
            plan,
            &mut warnings,
            &mut |from, to| {
                rename_calls += 1;
                fs::rename(from, to)
            },
            &mut |_| Err("simulated EACCES probing live status.json".to_string()),
        );
        assert!(phase1_err.is_some());
        assert!(swapped.is_empty());
        assert!(rollback_failures.is_empty());
        assert_eq!(rename_calls, 0, "probe error must abort before any rename");
        assert_eq!(fs::read_to_string(&current).unwrap(), "LIVE-UNTOUCHED");
        assert_eq!(fs::read_to_string(&staged).unwrap(), "STAGED-NEW");
        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn def_w2_001_phase1_second_component_probe_error_rolls_back_first_only() {
        let base = temp_restore_dir("second-err");
        let project = base.join("proj");
        let staging = base.join("staging");
        let backups = base.join("backups");
        fs::create_dir_all(project.join(".novel/drafts")).unwrap();
        fs::create_dir_all(staging.join("status")).unwrap();
        fs::create_dir_all(staging.join("drafts")).unwrap();
        fs::create_dir_all(&backups).unwrap();

        let status_cur = project.join(".novel/status.json");
        let status_stg = staging.join("status/status.json");
        let status_aside = backups.join("old-status.json");
        fs::write(&status_cur, "LIVE-STATUS").unwrap();
        fs::write(&status_stg, "NEW-STATUS").unwrap();

        let drafts_cur = project.join(".novel/drafts");
        let drafts_stg = staging.join("drafts");
        let drafts_aside = backups.join("old-drafts");
        fs::write(drafts_cur.join("d1.md"), "LIVE-DRAFT").unwrap();
        fs::write(drafts_stg.join("d1.md"), "NEW-DRAFT").unwrap();

        let plan = vec![
            (
                RestoreComponentKind::Status,
                status_stg,
                status_cur.clone(),
                status_aside,
            ),
            (
                RestoreComponentKind::Drafts,
                drafts_stg,
                drafts_cur.clone(),
                drafts_aside,
            ),
        ];
        let mut warnings = Vec::new();
        let (swapped, phase1_err, rollback_failures) = execute_phase1_swaps_with_probe(
            plan,
            &mut warnings,
            &mut |from, to| fs::rename(from, to),
            &mut |p| {
                if p == drafts_cur.as_path() {
                    Err("simulated EBUSY on drafts".to_string())
                } else {
                    probe_live_target(p)
                }
            },
        );
        assert!(phase1_err.is_some());
        assert_eq!(swapped.len(), 1);
        let outcome = rollback_phase2b_swaps(
            swapped,
            phase1_err,
            rollback_failures,
            &mut warnings,
            &mut |from, to| fs::rename(from, to),
        );
        assert!(outcome.error.is_some());
        assert!(!outcome.restored_status);
        assert_eq!(fs::read_to_string(&status_cur).unwrap(), "LIVE-STATUS");
        assert_eq!(
            fs::read_to_string(drafts_cur.join("d1.md")).unwrap(),
            "LIVE-DRAFT"
        );
        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn def_w2_001_resolve_wiki_restore_target_fails_closed_on_non_dir_qm() {
        let base = temp_restore_dir("wiki-target");
        // Missing both -> defaults to QM
        assert_eq!(resolve_wiki_restore_target(&base).unwrap(), base.join("QM"));
        // Only legacy wiki dir -> targets legacy wiki
        fs::create_dir_all(base.join("wiki")).unwrap();
        assert_eq!(
            resolve_wiki_restore_target(&base).unwrap(),
            base.join("wiki")
        );
        // Regular file at QM must fail closed rather than silently choosing wiki
        fs::write(base.join("QM"), "not a dir").unwrap();
        assert!(resolve_wiki_restore_target(&base).is_err());
        let _ = fs::remove_dir_all(&base);
    }
}
