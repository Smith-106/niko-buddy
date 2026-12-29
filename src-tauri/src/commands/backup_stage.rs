// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

//! Staged atomic zip extraction with transactional rollback for backup imports.
//!
//! Ensures mid-archive failures (corrupted CRC, truncated stream, oversized entry,
//! Windows file locks) leave the live project directory completely untouched.

use std::collections::{BTreeMap, HashSet};
use std::fs;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};

use sha2::{Digest, Sha256};

use crate::err_ctx::{DynWriteSeek, OptionCtxExt, ResultCtxExt};

pub(crate) struct Sha256WriteTap<'a> {
    inner: &'a mut dyn Write,
    hasher: Sha256,
}

impl<'a> Sha256WriteTap<'a> {
    pub(crate) fn new(inner: &'a mut dyn Write) -> Self {
        Self {
            inner,
            hasher: Sha256::new(),
        }
    }

    pub(crate) fn finish_hex(self) -> String {
        format!("{:x}", self.hasher.finalize())
    }
}

impl Write for Sha256WriteTap<'_> {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        let written = self.inner.write(buf)?;
        self.hasher.update(&buf[..written]);
        Ok(written)
    }

    fn flush(&mut self) -> std::io::Result<()> {
        self.inner.flush()
    }
}

pub(crate) fn sha256_hex(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}

pub(crate) fn verify_entry_sha256(
    expected_hashes: Option<&BTreeMap<String, String>>,
    entry_name: &str,
    actual_hex: &str,
) -> Result<(), String> {
    let Some(map) = expected_hashes else {
        return Ok(());
    };
    let Some(expected) = map.get(entry_name) else {
        return Err(format!(
            "安全拦截：备份条目 \"{entry_name}\" 未在 manifest.entry_sha256 中声明"
        ));
    };
    if !expected.eq_ignore_ascii_case(actual_hex) {
        return Err(format!(
            "安全拦截：备份条目 \"{entry_name}\" SHA-256 完整性校验失败（期望 {expected}，实际 {actual_hex}）"
        ));
    }
    Ok(())
}

pub(crate) fn stream_file_to_zip_bounded(
    zip: &mut zip::ZipWriter<DynWriteSeek<'_>>,
    opts: zip::write::SimpleFileOptions,
    src_path: &Path,
    zip_name: &str,
    total_bytes: &mut u64,
    entry_hashes: &mut BTreeMap<String, String>,
) -> Result<(), String> {
    stream_file_to_zip_bounded_with_limit(
        zip,
        opts,
        src_path,
        zip_name,
        total_bytes,
        entry_hashes,
        super::backup::MAX_BACKUP_ENTRY_BYTES,
    )
}

pub(super) fn stream_file_to_zip_bounded_with_limit(
    zip: &mut zip::ZipWriter<DynWriteSeek<'_>>,
    opts: zip::write::SimpleFileOptions,
    src_path: &Path,
    zip_name: &str,
    total_bytes: &mut u64,
    entry_hashes: &mut BTreeMap<String, String>,
    max_entry_bytes: u64,
) -> Result<(), String> {
    let file = fs::File::open(src_path).ctx_path("打开文件失败", src_path)?;
    let mut reader = std::io::Read::take(
        std::io::BufReader::new(file),
        max_entry_bytes.saturating_add(1),
    );
    zip.start_file(zip_name, opts)
        .ctx("创建 zip 文件条目失败")?;
    let mut tap = Sha256WriteTap::new(zip);
    let copied = std::io::copy(&mut reader, &mut tap).ctx("写入 zip 失败")?;
    if copied > max_entry_bytes {
        return Err(format!(
            "安全拦截：导出文件 \"{}\" 超过单文件大小上限 {} 字节",
            zip_name, max_entry_bytes
        ));
    }
    *total_bytes = total_bytes.saturating_add(copied);
    if *total_bytes > super::backup::MAX_BACKUP_TOTAL_BYTES {
        return Err(format!(
            "安全拦截：备份导出总大小超过安全上限 {} 字节",
            super::backup::MAX_BACKUP_TOTAL_BYTES
        ));
    }
    entry_hashes.insert(zip_name.to_string(), tap.finish_hex());
    Ok(())
}

fn collect_explicit_import_target_paths(params: &super::backup::ImportParams) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    if let Some(ref projects) = params.projects {
        for p in projects {
            let trimmed = p.target_path.trim();
            if !trimmed.is_empty() && !out.iter().any(|x| x == trimmed) {
                out.push(trimmed.to_string());
            }
        }
    }
    out
}

fn peek_import_target_paths_from_zip(
    params: &super::backup::ImportParams,
    effective_zip_path: &Path,
) -> Vec<String> {
    let mut out = collect_explicit_import_target_paths(params);
    if !matches!(params.strategy, super::backup::ImportStrategy::Full) {
        return out;
    }
    let Ok(file) = fs::File::open(effective_zip_path) else {
        return out;
    };
    let Ok(mut archive) = zip::ZipArchive::new(file) else {
        return out;
    };
    let Ok(Some(bytes)) = super::backup::extract_file_from_zip(
        &mut archive,
        "manifest.json",
        super::backup::MAX_BACKUP_METADATA_BYTES,
    ) else {
        return out;
    };
    let Ok(manifest) = serde_json::from_slice::<super::backup::BackupManifest>(&bytes) else {
        return out;
    };
    for p in manifest.projects {
        let trimmed = p.path.trim();
        if !trimmed.is_empty() && !out.iter().any(|x| x == trimmed) {
            out.push(trimmed.to_string());
        }
    }
    out
}

/// Issue #182.3a：读取导入目标项目路径（对 `NBENC001` 加密归档先解密并可选返回可复用 guard）。
pub(crate) fn peek_import_target_paths_with_guard(
    params: &super::backup::ImportParams,
) -> (
    Option<super::backup_crypto::TempDecryptedGuard>,
    Vec<String>,
) {
    let explicit = collect_explicit_import_target_paths(params);
    if !matches!(params.strategy, super::backup::ImportStrategy::Full) {
        return (None, explicit);
    }
    let zip_path = Path::new(&params.zip_path);
    if super::backup::assert_path_chain_has_no_symlink(zip_path, "备份归档文件").is_err() {
        return (None, explicit);
    }
    let Ok(guard) = super::backup_crypto::prepare_optional_decrypted_path(
        zip_path,
        params.passphrase.as_deref(),
    ) else {
        return (None, explicit);
    };
    let effective = guard.0.as_deref().unwrap_or(zip_path);
    let targets = peek_import_target_paths_from_zip(params, effective);
    (guard.0.is_some().then_some(guard), targets)
}

#[cfg(test)]
pub(crate) fn peek_import_target_paths(params: &super::backup::ImportParams) -> Vec<String> {
    peek_import_target_paths_with_guard(params).1
}

pub(crate) fn collect_restore_targets(
    params: &super::backup::ImportParams,
    manifest_projects: &[super::backup::ProjectBackupInfo],
) -> Vec<(String, String, String)> {
    match &params.strategy {
        super::backup::ImportStrategy::Full => manifest_projects
            .iter()
            .map(|p| (p.id.clone(), p.path.clone(), p.name.clone()))
            .collect(),
        super::backup::ImportStrategy::Selective => params
            .projects
            .as_ref()
            .map(|ps| {
                ps.iter()
                    .map(|p| {
                        let name = manifest_projects
                            .iter()
                            .find(|m| m.id == p.id)
                            .map(|m| m.name.clone())
                            .unwrap_or_else(|| "已恢复项目".to_string());
                        (p.id.clone(), p.target_path.clone(), name)
                    })
                    .collect()
            })
            .unwrap_or_default(),
        super::backup::ImportStrategy::GlobalOnly => vec![],
    }
}

pub(crate) fn parse_import_manifest(
    manifest_bytes: Option<Vec<u8>>,
    warnings: &mut Vec<String>,
) -> Result<super::backup::BackupManifest, String> {
    let bytes = manifest_bytes.ok_or_msg("安全拦截：备份文件缺少 manifest.json，拒绝导入")?;
    let manifest: super::backup::BackupManifest =
        serde_json::from_slice(&bytes).ctx("解析 manifest.json 失败")?;
    if manifest.backup_version > 1 {
        warnings.push(format!(
            "备份版本 {} 可能不兼容当前版本",
            manifest.backup_version
        ));
    }
    Ok(manifest)
}

/// Stage all planned zip entries into `staging_files_root` before touching the live target.
#[cfg(test)]
pub(crate) fn stage_zip_entries_to_dir(
    archive: &mut zip::ZipArchive<fs::File>,
    planned: &[(String, PathBuf, bool)],
    canonical_target: &Path,
    staging_files_root: &Path,
    max_entry_bytes: u64,
    max_total_bytes: u64,
) -> Result<Vec<(PathBuf, PathBuf, bool)>, String> {
    stage_zip_entries_to_dir_with_integrity(
        archive,
        planned,
        canonical_target,
        staging_files_root,
        max_entry_bytes,
        max_total_bytes,
        None,
    )
}

type PathGuardFn<'a> = &'a dyn Fn(&Path, &Path) -> Result<(), String>;
type SymlinkCheckFn<'a> = &'a dyn Fn(&Path) -> bool;
type WriteBytesFn<'a> = &'a dyn Fn(&Path, &[u8]) -> std::io::Result<()>;
type LiveMetaFn<'a> = &'a dyn Fn(&Path) -> std::io::Result<fs::Metadata>;

struct StageEntryOps<'a> {
    check_parent_ancestors: PathGuardFn<'a>,
    is_live_symlink: SymlinkCheckFn<'a>,
    write_sanitized: WriteBytesFn<'a>,
}

struct StageLimits<'a> {
    max_entry_bytes: u64,
    max_total_bytes: u64,
    expected_hashes: Option<&'a BTreeMap<String, String>>,
}

struct CommitEntryOps<'a> {
    check_parent_ancestors: PathGuardFn<'a>,
    is_live_symlink: SymlinkCheckFn<'a>,
    symlink_metadata: LiveMetaFn<'a>,
}

/// Stage all planned zip entries into `staging_files_root`, enforcing optional manifest SHA-256
/// integrity checks on raw archive bytes and import-time credential sanitization for
/// `.niko-buddy/*.json` / `.novel/*.json` before touching the live target.
#[allow(clippy::too_many_arguments)]
pub(crate) fn stage_zip_entries_to_dir_with_integrity(
    archive: &mut zip::ZipArchive<fs::File>,
    planned: &[(String, PathBuf, bool)],
    canonical_target: &Path,
    staging_files_root: &Path,
    max_entry_bytes: u64,
    max_total_bytes: u64,
    expected_hashes: Option<&BTreeMap<String, String>>,
) -> Result<Vec<(PathBuf, PathBuf, bool)>, String> {
    stage_zip_entries_to_dir_with_ops(
        archive,
        planned,
        canonical_target,
        staging_files_root,
        StageLimits {
            max_entry_bytes,
            max_total_bytes,
            expected_hashes,
        },
        &StageEntryOps {
            check_parent_ancestors: &crate::agent_gate_policy::assert_no_symlink_in_ancestors,
            is_live_symlink: &crate::agent_gate_policy::is_symlink_or_reparse_point,
            write_sanitized: &|p, bytes| fs::write(p, bytes),
        },
    )
}

fn sanitize_staged_config_entry(
    staged_path: &Path,
    live_dest: &Path,
    name: &str,
    copied: u64,
    write_sanitized: WriteBytesFn<'_>,
) -> Result<(), String> {
    // 导入侧脱敏（D4.2）：对 `.niko-buddy/*.json(l)` / `.novel/*.json(l)` 强制 fail-closed 脱敏，
    // 超限或 JSON/JSONL 损坏一律拒绝写入，杜绝凭据/proxyConfig 绕过脱敏落盘。
    let is_project_json = super::backup::should_sanitize_project_config_json(name);
    let is_project_jsonl = super::backup::should_sanitize_project_jsonl(name);
    if !is_project_json && !is_project_jsonl {
        return Ok(());
    }
    if copied > super::backup::MAX_SANITIZED_PROJECT_JSON_BYTES {
        let _ = fs::remove_file(staged_path);
        return Err(format!(
            "安全拦截：导入配置文件 \"{}\" 超过脱敏体积上限 ({} > {} 字节)，拒绝未脱敏写入",
            name,
            copied,
            super::backup::MAX_SANITIZED_PROJECT_JSON_BYTES
        ));
    }
    let raw = fs::read(staged_path).map_err(|e| {
        let _ = fs::remove_file(staged_path);
        format!("读取导入暂存配置失败 {}: {e}", live_dest.display())
    })?;
    let sanitized = if is_project_jsonl {
        super::backup_sanitize::sanitize_backup_jsonl_bytes(&raw, name)
    } else {
        super::backup_sanitize::sanitize_backup_json_bytes_preserving_clean(&raw, name, true)
    }
    .inspect_err(|_| {
        let _ = fs::remove_file(staged_path);
    })?;
    write_sanitized(staged_path, &sanitized).map_err(|e| {
        let _ = fs::remove_file(staged_path);
        format!("写入导入脱敏暂存文件失败 {}: {e}", staged_path.display())
    })?;
    Ok(())
}

fn stage_zip_entries_to_dir_with_ops(
    archive: &mut zip::ZipArchive<fs::File>,
    planned: &[(String, PathBuf, bool)],
    canonical_target: &Path,
    staging_files_root: &Path,
    limits: StageLimits<'_>,
    ops: &StageEntryOps<'_>,
) -> Result<Vec<(PathBuf, PathBuf, bool)>, String> {
    fs::create_dir_all(staging_files_root).ctx_path("创建导入暂存目录失败", staging_files_root)?;

    let mut total_bytes: u64 = 0;
    let mut staged = Vec::with_capacity(planned.len());
    let mut seen_file_dests: HashSet<String> = HashSet::new();

    for (name, live_dest, is_dir_entry) in planned {
        crate::agent_gate_policy::assert_no_symlink_in_ancestors(canonical_target, live_dest)
            .map_err(|e| format!("安全拦截：目标路径包含符号链接或重解析点 ({e})"))?;

        let rel = live_dest
            .strip_prefix(canonical_target)
            .map_err(|e| format!("安全拦截：无法计算目标相对路径 ({e})"))?;
        let staged_path = staging_files_root.join(rel);

        if *is_dir_entry {
            fs::create_dir_all(&staged_path).ctx_path("创建暂存目录失败", &staged_path)?;
            staged.push((staged_path, live_dest.clone(), true));
            continue;
        }

        let norm_dest = rel
            .to_string_lossy()
            .replace('\\', "/")
            .to_ascii_lowercase();
        if !seen_file_dests.insert(norm_dest) {
            return Err(format!(
                "安全拦截：备份包含重复或大小写冲突的目标文件条目 \"{}\"",
                name
            ));
        }

        if let Some(parent) = live_dest.parent() {
            if parent.exists() {
                (ops.check_parent_ancestors)(canonical_target, parent)
                    .map_err(|e| format!("安全拦截：目标父目录包含符号链接或重解析点 ({e})"))?;
            }
        }
        if (ops.is_live_symlink)(live_dest) {
            return Err(format!(
                "安全拦截：目标文件不允许为符号链接或重解析点 {}",
                live_dest.display()
            ));
        }

        if let Some(parent) = staged_path.parent() {
            fs::create_dir_all(parent).ctx_path("创建暂存父目录失败", parent)?;
        }

        let remaining = limits.max_total_bytes.saturating_sub(total_bytes);
        let limit = limits.max_entry_bytes.min(remaining);
        let zip_file = archive
            .by_name(name)
            .ctx_fmt(format_args!("打开 zip 内文件 {} 失败", name))?;
        let mut out_file =
            fs::File::create(&staged_path).ctx_path("创建暂存文件失败", &staged_path)?;
        let mut limited = zip_file.take(limit.saturating_add(1));
        let mut tap = Sha256WriteTap::new(&mut out_file);
        let copy_res = std::io::copy(&mut limited, &mut tap);
        let actual_sha256 = tap.finish_hex();
        drop(out_file);
        let copied = match copy_res {
            Ok(n) => n,
            Err(e) => {
                let _ = fs::remove_file(&staged_path);
                return Err(format!("解压写入文件失败 {}: {e}", live_dest.display()));
            }
        };
        if copied > limit {
            let _ = fs::remove_file(&staged_path);
            return Err(format!(
                "安全拦截：zip 条目 \"{}\" 解压体积超过安全上限",
                name
            ));
        }
        if let Err(err) = verify_entry_sha256(limits.expected_hashes, name, &actual_sha256) {
            let _ = fs::remove_file(&staged_path);
            return Err(err);
        }
        sanitize_staged_config_entry(&staged_path, live_dest, name, copied, ops.write_sanitized)?;
        total_bytes = total_bytes.saturating_add(copied);
        staged.push((staged_path, live_dest.clone(), false));
    }

    Ok(staged)
}

/// Rollback journal for a single committed project, enabling cross-project atomic rollback
/// during multi-project `ImportStrategy::Full` commits.
pub(crate) struct CommittedProjectJournal {
    pub(crate) staging_root: PathBuf,
    backups: Vec<(PathBuf, PathBuf)>,
    created_files: Vec<PathBuf>,
}

impl CommittedProjectJournal {
    pub(crate) fn rollback_and_cleanup(&self) -> Result<(), Vec<PathBuf>> {
        let mut preserved: Vec<PathBuf> = Vec::new();
        let mut preserved_set = HashSet::new();
        for path in self.created_files.iter().rev() {
            crate::commands::file_sync::mark_app_write_path(path);
            if let Err(e) = fs::remove_file(path) {
                if e.kind() != std::io::ErrorKind::NotFound {
                    log::error!(
                        "[backup] multi-project rollback remove created file failed ({}): {e}",
                        path.display()
                    );
                    preserved.push(path.clone());
                    preserved_set.insert(path.clone());
                }
            }
            crate::commands::file_sync::mark_app_write_path(path);
        }
        for (live_dest, bak) in self.backups.iter().rev() {
            crate::commands::file_sync::mark_app_write_path(live_dest);
            if let Err(e) = fs::rename(bak, live_dest) {
                log::error!(
                    "[backup] multi-project rollback restore failed ({} -> {}): {e}",
                    bak.display(),
                    live_dest.display()
                );
                preserved.push(bak.clone());
                preserved_set.insert(bak.clone());
            }
            crate::commands::file_sync::mark_app_write_path(live_dest);
        }
        if preserved_set.is_empty() {
            let _ = fs::remove_dir_all(&self.staging_root);
            Ok(())
        } else {
            Err(preserved)
        }
    }

    pub(crate) fn finalize_cleanup(&self) {
        let _ = fs::remove_dir_all(&self.staging_root);
    }
}

pub(crate) struct PreparedGlobalBackup {
    app_state: Option<serde_json::Value>,
    app_state_serialized: Option<String>,
    local_storage_data: Option<serde_json::Value>,
}

pub(crate) fn stage_global_backup_data_with_integrity(
    archive: &mut zip::ZipArchive<fs::File>,
    expected_hashes: Option<&BTreeMap<String, String>>,
) -> Result<PreparedGlobalBackup, String> {
    let mut app_state = None;
    let mut app_state_serialized = None;
    if let Some(state_bytes) = super::backup::extract_file_from_zip(
        archive,
        "global/app-state.json",
        super::backup::MAX_BACKUP_METADATA_BYTES,
    )? {
        verify_entry_sha256(
            expected_hashes,
            "global/app-state.json",
            &sha256_hex(&state_bytes),
        )?;
        let mut state_json: serde_json::Value =
            serde_json::from_slice(&state_bytes).ctx("解析 app-state.json 失败")?;
        let obj = state_json
            .as_object_mut()
            .ok_or_msg("app-state.json 格式错误，应为 JSON 对象")?;
        obj.remove("proxyConfig");
        obj.remove("proxy_config");
        super::backup_sanitize::sanitize_backup_json(&mut state_json);
        let state_str = serde_json::to_string_pretty(&state_json).ctx("序列化 app-state 失败")?;
        app_state = Some(state_json);
        app_state_serialized = Some(state_str);
    }

    let mut local_storage_data = None;
    if let Some(ls_bytes) = super::backup::extract_file_from_zip(
        archive,
        "global/local-storage.json",
        super::backup::MAX_BACKUP_METADATA_BYTES,
    )? {
        verify_entry_sha256(
            expected_hashes,
            "global/local-storage.json",
            &sha256_hex(&ls_bytes),
        )?;
        let mut ls_json: serde_json::Value =
            serde_json::from_slice(&ls_bytes).ctx("解析 local-storage.json 失败")?;
        if let Some(obj) = ls_json.as_object_mut() {
            obj.remove("proxyConfig");
            obj.remove("proxy_config");
        }
        super::backup_sanitize::sanitize_local_storage_value(&mut ls_json);
        local_storage_data = Some(ls_json);
    }

    Ok(PreparedGlobalBackup {
        app_state,
        app_state_serialized,
        local_storage_data,
    })
}

pub(crate) fn commit_global_backup_data(
    prepared: PreparedGlobalBackup,
    app_state_dir: &Path,
    on_progress: &dyn Fn(&super::backup::BackupProgressPayload),
) -> Result<(Option<serde_json::Value>, Option<serde_json::Value>), String> {
    on_progress(&super::backup::BackupProgressPayload {
        operation: "import".into(),
        stage: "restoring".into(),
        current: 0,
        total: 1,
        message: "正在恢复全局配置...".into(),
    });
    if let Some(state_str) = prepared.app_state_serialized {
        fs::create_dir_all(app_state_dir).ctx("创建数据目录失败")?;
        let state_path = app_state_dir.join("app-state.json");
        super::backup::assert_path_chain_has_no_symlink(&state_path, "应用状态文件")?;
        crate::mcp_server::acl::write_restricted_file_atomic(&state_path, state_str.as_bytes())
            .ctx("写入 app-state.json 失败")?;
    }
    Ok((prepared.app_state, prepared.local_storage_data))
}

pub(crate) struct PreparedProjectStaging {
    pub(crate) canonical_target: PathBuf,
    pub(crate) staging_root: PathBuf,
    pub(crate) staging_backup_root: PathBuf,
    pub(crate) staged: Vec<(PathBuf, PathBuf, bool)>,
}

fn target_has_real_qm_dir(canonical_target: &Path) -> Result<bool, String> {
    let qm_dir = canonical_target.join("QM");
    match fs::symlink_metadata(&qm_dir) {
        Ok(meta) => {
            if crate::agent_gate_policy::metadata_is_symlink_or_reparse_point(&meta) {
                return Err(format!(
                    "安全拦截：恢复目标知识目录 {} 为符号链接或重解析点",
                    qm_dir.display()
                ));
            }
            Ok(meta.is_dir())
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(false),
        Err(e) => Err(format!(
            "检查恢复目标知识目录 {} 失败: {e}",
            qm_dir.display()
        )),
    }
}

/// Issue #182.2：当目标目录已存在现役 `QM/` 且归档仅以规范名 `wiki/` 打包知识库时，
/// 将 `wiki/...` 条目直接映射到 `QM/...`，避免与现役 `QM/` 共存后被 G4 `migrate_project_dirs`
/// 迁入 `legacy-conflicts/wiki/` 引发静默脑裂（同时保留原 zip 条目名以维持 SHA-256 校验一致）。
fn remap_wiki_dest_to_qm(canonical_target: &Path, safe_dest: PathBuf) -> Result<PathBuf, String> {
    let rel = safe_dest
        .strip_prefix(canonical_target)
        .map_err(|e| format!("安全拦截：无法计算知识目录相对路径 ({e})"))?;
    let mut comps = rel.components();
    let Some(std::path::Component::Normal(first)) = comps.next() else {
        return Ok(safe_dest);
    };
    if !first.to_string_lossy().eq_ignore_ascii_case("wiki") {
        return Ok(safe_dest);
    }
    let mut remapped = canonical_target.join("QM");
    for comp in comps {
        remapped.push(comp.as_os_str());
    }
    if !remapped.starts_with(canonical_target) {
        return Err(format!(
            "安全拦截：知识目录重映射目标越出项目根目录 {}",
            remapped.display()
        ));
    }
    crate::agent_gate_policy::assert_no_symlink_in_ancestors(canonical_target, &remapped)
        .map_err(|e| format!("安全拦截：目标路径包含符号链接或重解析点 ({e})"))?;
    crate::fs_scope::assert_path(&remapped, crate::fs_scope::Access::Write)?;
    Ok(remapped)
}

pub(crate) fn prepare_project_staging_from_zip(
    archive: &mut zip::ZipArchive<fs::File>,
    zip_prefix: &str,
    target_dir: &Path,
    expected_hashes: Option<&BTreeMap<String, String>>,
) -> Result<Option<PreparedProjectStaging>, String> {
    if archive.len() > super::backup::MAX_BACKUP_ENTRIES {
        return Err(format!(
            "安全拦截：备份归档包含 {} 个条目，超过安全上限 {}",
            archive.len(),
            super::backup::MAX_BACKUP_ENTRIES
        ));
    }
    super::backup::assert_path_chain_has_no_symlink(target_dir, "恢复目标目录")?;

    let names: Vec<String> = archive
        .file_names()
        .map(|res| res.map(|s| s.into_owned()))
        .collect::<Result<Vec<_>, _>>()
        .ctx("备份归档存在非法条目名，已拒绝恢复")?
        .into_iter()
        .filter(|n| n.starts_with(zip_prefix))
        .collect();

    let canonical_target = target_dir.canonicalize().ctx("无法解析目标目录")?;
    let target_has_qm = target_has_real_qm_dir(&canonical_target)?;
    let archive_has_wiki = names.iter().any(|n| {
        n[zip_prefix.len()..]
            .split('/')
            .next()
            .is_some_and(|seg| seg.eq_ignore_ascii_case("wiki"))
    });
    let archive_has_qm = names.iter().any(|n| {
        n[zip_prefix.len()..]
            .split('/')
            .next()
            .is_some_and(|seg| seg.eq_ignore_ascii_case("qm"))
    });
    let remap_wiki_to_qm = target_has_qm && archive_has_wiki && !archive_has_qm;

    let mut planned = Vec::with_capacity(names.len());
    for name in names {
        if let Some((safe_dest, is_dir_entry)) =
            super::backup::resolve_safe_zip_dest(&canonical_target, &name, zip_prefix)?
        {
            let final_dest = if remap_wiki_to_qm {
                remap_wiki_dest_to_qm(&canonical_target, safe_dest)?
            } else {
                safe_dest
            };
            planned.push((name, final_dest, is_dir_entry));
        }
    }

    if planned.is_empty() {
        return Ok(None);
    }

    let staging_root = canonical_target.join(format!(
        ".nb-import-staging-{}-{}",
        std::process::id(),
        uuid::Uuid::new_v4().simple()
    ));
    let staging_files_root = staging_root.join("files");
    let staging_backup_root = staging_root.join("backups");

    // 阶段 1：先全部解压至同卷暂存目录并完成大小、SHA-256 完整性与凭据脱敏校验，失败时零污染现役目录。
    let staged = match stage_zip_entries_to_dir_with_integrity(
        archive,
        &planned,
        &canonical_target,
        &staging_files_root,
        super::backup::MAX_BACKUP_ENTRY_BYTES,
        super::backup::MAX_BACKUP_TOTAL_BYTES,
        expected_hashes,
    ) {
        Ok(items) => items,
        Err(e) => {
            let _ = fs::remove_dir_all(&staging_root);
            return Err(e);
        }
    };

    Ok(Some(PreparedProjectStaging {
        canonical_target,
        staging_root,
        staging_backup_root,
        staged,
    }))
}

pub(crate) type RestoredProjectsBatch = (
    Vec<super::backup::ProjectRestoreResult>,
    Vec<(PathBuf, String)>,
    Vec<CommittedProjectJournal>,
);

pub(crate) fn restore_projects_from_zip(
    archive: &mut zip::ZipArchive<fs::File>,
    restore_targets: &[(String, String, String)],
    expected_hashes: Option<&BTreeMap<String, String>>,
    atomic_all_or_nothing: bool,
    on_progress: &dyn Fn(&super::backup::BackupProgressPayload),
) -> Result<RestoredProjectsBatch, String> {
    if atomic_all_or_nothing && !restore_targets.is_empty() {
        return restore_projects_two_phase_atomic(
            archive,
            restore_targets,
            expected_hashes,
            on_progress,
        );
    }

    let mut project_results = Vec::new();
    let mut extracted_for_migration = Vec::new();
    let total = restore_targets.len().max(1);

    for (idx, (project_id, target_path, project_name)) in restore_targets.iter().enumerate() {
        on_progress(&super::backup::BackupProgressPayload {
            operation: "import".into(),
            stage: "restoring".into(),
            current: idx + 1,
            total,
            message: format!("正在恢复项目: {}", project_name),
        });

        let zip_prefix = format!("projects/{}/", project_id);
        let target = super::backup::validate_and_prepare_restore_target(target_path)?;
        match super::backup::extract_dir_from_zip_with_integrity(
            archive,
            &zip_prefix,
            &target,
            expected_hashes,
        ) {
            Ok(_count) => {
                extracted_for_migration.push((target, project_name.clone()));
                project_results.push(super::backup::ProjectRestoreResult {
                    id: project_id.clone(),
                    path: target_path.clone(),
                    name: project_name.clone(),
                    success: true,
                    error: None,
                });
            }
            Err(e) => {
                project_results.push(super::backup::ProjectRestoreResult {
                    id: project_id.clone(),
                    path: target_path.clone(),
                    name: project_name.clone(),
                    success: false,
                    error: Some(e),
                });
            }
        }
    }

    Ok((project_results, extracted_for_migration, Vec::new()))
}

fn cleanup_staged_batch(staged_batch: &[(usize, PathBuf, Option<PreparedProjectStaging>)]) {
    for (_, _, prep) in staged_batch {
        if let Some(p) = prep {
            let _ = fs::remove_dir_all(&p.staging_root);
        }
    }
}

/// D4.2 多项目 `ImportStrategy::Full` 两阶段原子提交：
/// Phase 1 将全部项目解压至各自暂存目录并完成路径/SHA-256/脱敏校验，任一失败即清理全部暂存、零污染现役目录；
/// Phase 2 逐项提交并保留回滚日志，任一失败自动回滚此前已提交项目；成功时将日志交由调用方在全局配置落盘后再清理。
fn restore_projects_two_phase_atomic(
    archive: &mut zip::ZipArchive<fs::File>,
    restore_targets: &[(String, String, String)],
    expected_hashes: Option<&BTreeMap<String, String>>,
    on_progress: &dyn Fn(&super::backup::BackupProgressPayload),
) -> Result<RestoredProjectsBatch, String> {
    let total = restore_targets.len().max(1);
    let mut staged_batch: Vec<(usize, PathBuf, Option<PreparedProjectStaging>)> = Vec::new();
    let mut failed_stage: Option<(usize, String)> = None;

    for (idx, (project_id, target_path, project_name)) in restore_targets.iter().enumerate() {
        on_progress(&super::backup::BackupProgressPayload {
            operation: "import".into(),
            stage: "restoring".into(),
            current: idx + 1,
            total,
            message: format!("正在暂存校验项目: {}", project_name),
        });
        let zip_prefix = format!("projects/{}/", project_id);
        let target = match super::backup::validate_and_prepare_restore_target(target_path) {
            Ok(t) => t,
            Err(e) => {
                cleanup_staged_batch(&staged_batch);
                return Err(e);
            }
        };
        match prepare_project_staging_from_zip(archive, &zip_prefix, &target, expected_hashes) {
            Ok(prep) => staged_batch.push((idx, target, prep)),
            Err(e) => {
                failed_stage = Some((idx, e));
                break;
            }
        }
    }

    if let Some((fail_idx, fail_err)) = failed_stage {
        cleanup_staged_batch(&staged_batch);
        let results = restore_targets
            .iter()
            .enumerate()
            .map(
                |(idx, (id, path, name))| super::backup::ProjectRestoreResult {
                    id: id.clone(),
                    path: path.clone(),
                    name: name.clone(),
                    success: false,
                    error: Some(if idx == fail_idx {
                        fail_err.clone()
                    } else {
                        "因多项目批量恢复校验失败已整体中止，未改动现役目录".to_string()
                    }),
                },
            )
            .collect();
        return Ok((results, Vec::new(), Vec::new()));
    }

    let mut committed_journals: Vec<CommittedProjectJournal> = Vec::new();
    let mut extracted_for_migration = Vec::new();
    let mut failed_commit: Option<(usize, String, Vec<PathBuf>)> = None;

    for (idx, target, prep_opt) in &staged_batch {
        if let Some(prep) = prep_opt {
            match commit_staged_entries_with_journal(
                &prep.canonical_target,
                &prep.staging_root,
                &prep.staging_backup_root,
                &prep.staged,
            ) {
                Ok((_written, journal)) => {
                    committed_journals.push(journal);
                    extracted_for_migration.push((target.clone(), restore_targets[*idx].2.clone()));
                }
                Err((err_msg, preserved)) => {
                    failed_commit = Some((*idx, err_msg, preserved));
                    break;
                }
            }
        } else {
            extracted_for_migration.push((target.clone(), restore_targets[*idx].2.clone()));
        }
    }

    if let Some((fail_idx, fail_err, failed_preserved)) = failed_commit {
        let results = rollback_failed_commit_batch(
            restore_targets,
            &staged_batch,
            &committed_journals,
            fail_idx,
            fail_err,
            &failed_preserved,
        );
        return Ok((results, Vec::new(), Vec::new()));
    }

    let results = restore_targets
        .iter()
        .map(|(id, path, name)| super::backup::ProjectRestoreResult {
            id: id.clone(),
            path: path.clone(),
            name: name.clone(),
            success: true,
            error: None,
        })
        .collect();
    Ok((results, extracted_for_migration, committed_journals))
}

/// Phase 2 失败时逆序回滚已提交项目、清理未提交暂存并构造批量失败结果。
fn rollback_failed_commit_batch(
    restore_targets: &[(String, String, String)],
    staged_batch: &[(usize, PathBuf, Option<PreparedProjectStaging>)],
    committed_journals: &[CommittedProjectJournal],
    fail_idx: usize,
    fail_err: String,
    failed_preserved: &[PathBuf],
) -> Vec<super::backup::ProjectRestoreResult> {
    let mut rollback_preserved: Vec<String> = failed_preserved
        .iter()
        .map(|p| p.display().to_string())
        .collect();
    for journal in committed_journals.iter().rev() {
        if let Err(preserved) = journal.rollback_and_cleanup() {
            rollback_preserved.extend(preserved.into_iter().map(|p| p.display().to_string()));
        }
    }
    for (idx, _, prep_opt) in staged_batch {
        if let Some(prep) = prep_opt {
            if *idx > fail_idx {
                let _ = fs::remove_dir_all(&prep.staging_root);
            } else if *idx == fail_idx {
                let _ = fs::remove_dir_all(prep.staging_root.join("files"));
                if failed_preserved.is_empty() {
                    let _ = fs::remove_dir_all(&prep.staging_root);
                }
            }
        }
    }
    let fail_err_with_preserved = if failed_preserved.is_empty() {
        fail_err
    } else {
        let paths: Vec<String> = failed_preserved
            .iter()
            .map(|p| p.display().to_string())
            .collect();
        format!("{fail_err}（保留备份路径：{}）", paths.join(", "))
    };
    let rollback_note = if rollback_preserved.is_empty() {
        "因后续项目提交失败已事务回滚".to_string()
    } else {
        format!(
            "因后续项目提交失败已尝试回滚，但部分备份保留于：{}",
            rollback_preserved.join(", ")
        )
    };
    restore_targets
        .iter()
        .enumerate()
        .map(
            |(idx, (id, path, name))| super::backup::ProjectRestoreResult {
                id: id.clone(),
                path: path.clone(),
                name: name.clone(),
                success: false,
                error: Some(if idx == fail_idx {
                    fail_err_with_preserved.clone()
                } else {
                    rollback_note.clone()
                }),
            },
        )
        .collect()
}

/// Commit verified staged entries into `canonical_target`, rolling back backups on failure.
/// Returns `Ok(written_file_count)` on success or `Err((message, preserved_backup_paths))` on error.
pub(crate) fn commit_staged_entries_with_rollback(
    canonical_target: &Path,
    backup_root: &Path,
    staged: &[(PathBuf, PathBuf, bool)],
) -> Result<usize, (String, Vec<PathBuf>)> {
    let staging_root = backup_root
        .parent()
        .map(Path::to_path_buf)
        .unwrap_or_else(|| backup_root.to_path_buf());
    commit_staged_entries_with_journal(canonical_target, &staging_root, backup_root, staged)
        .map(|(written, _journal)| written)
}

fn rollback_commit_ops(
    created_files: &[PathBuf],
    backups: &[(PathBuf, PathBuf)],
    rename_fn: &mut dyn FnMut(&Path, &Path) -> std::io::Result<()>,
    remove_fn: &mut dyn FnMut(&Path) -> std::io::Result<()>,
) -> Vec<PathBuf> {
    let mut preserved = Vec::new();
    let mut preserved_set = HashSet::new();
    for path in created_files.iter().rev() {
        crate::commands::file_sync::mark_app_write_path(path);
        if let Err(e) = remove_fn(path) {
            if e.kind() != std::io::ErrorKind::NotFound {
                log::error!(
                    "[backup] rollback remove created file failed ({}): {e}",
                    path.display()
                );
            }
        }
        crate::commands::file_sync::mark_app_write_path(path);
    }
    for (live_dest, bak) in backups.iter().rev() {
        crate::commands::file_sync::mark_app_write_path(live_dest);
        if let Err(e) = rename_fn(bak, live_dest) {
            log::error!(
                "[backup] rollback restore failed ({} -> {}): {e}; preserving backup",
                bak.display(),
                live_dest.display()
            );
            preserved.push(bak.clone());
            preserved_set.insert(bak.clone());
        }
        crate::commands::file_sync::mark_app_write_path(live_dest);
    }
    for (_, bak) in backups {
        if !preserved_set.contains(bak) {
            let _ = remove_fn(bak);
        }
    }
    preserved
}

/// Commit verified staged entries and return a [`CommittedProjectJournal`] so multi-project
/// `Full` imports can roll back earlier committed projects if a later project fails.
pub(crate) fn commit_staged_entries_with_journal(
    canonical_target: &Path,
    staging_root: &Path,
    backup_root: &Path,
    staged: &[(PathBuf, PathBuf, bool)],
) -> Result<(usize, CommittedProjectJournal), (String, Vec<PathBuf>)> {
    commit_staged_entries_with_journal_ops(
        canonical_target,
        staging_root,
        backup_root,
        staged,
        &mut |from, to| fs::rename(from, to),
        &mut |path| fs::remove_file(path),
    )
}

pub(crate) fn commit_staged_entries_with_journal_ops(
    canonical_target: &Path,
    staging_root: &Path,
    backup_root: &Path,
    staged: &[(PathBuf, PathBuf, bool)],
    rename_fn: &mut dyn FnMut(&Path, &Path) -> std::io::Result<()>,
    remove_fn: &mut dyn FnMut(&Path) -> std::io::Result<()>,
) -> Result<(usize, CommittedProjectJournal), (String, Vec<PathBuf>)> {
    commit_staged_entries_with_journal_ops_ex(
        canonical_target,
        staging_root,
        backup_root,
        staged,
        rename_fn,
        remove_fn,
        &CommitEntryOps {
            check_parent_ancestors: &crate::agent_gate_policy::assert_no_symlink_in_ancestors,
            is_live_symlink: &crate::agent_gate_policy::is_symlink_or_reparse_point,
            symlink_metadata: &|p| fs::symlink_metadata(p),
        },
    )
}

fn inspect_commit_dest(
    canonical_target: &Path,
    live_dest: &Path,
    ops: &CommitEntryOps<'_>,
) -> Result<bool, String> {
    if let Some(parent) = live_dest.parent() {
        fs::create_dir_all(parent).ctx_path("创建父目录失败", parent)?;
        (ops.check_parent_ancestors)(canonical_target, parent)
            .map_err(|e| format!("安全拦截：目标父目录包含符号链接或重解析点 ({e})"))?;
    }
    if (ops.is_live_symlink)(live_dest) {
        return Err(format!(
            "安全拦截：目标文件不允许为符号链接或重解析点 {}",
            live_dest.display()
        ));
    }
    match (ops.symlink_metadata)(live_dest) {
        Ok(meta) => {
            if crate::agent_gate_policy::metadata_is_symlink_or_reparse_point(&meta) {
                return Err(format!(
                    "安全拦截：目标文件不允许为符号链接或重解析点 {}",
                    live_dest.display()
                ));
            }
            Ok(meta.is_file())
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(false),
        Err(e) => Err(format!("检查目标文件失败 {}: {e}", live_dest.display())),
    }
}

fn commit_staged_entries_with_journal_ops_ex(
    canonical_target: &Path,
    staging_root: &Path,
    backup_root: &Path,
    staged: &[(PathBuf, PathBuf, bool)],
    rename_fn: &mut dyn FnMut(&Path, &Path) -> std::io::Result<()>,
    remove_fn: &mut dyn FnMut(&Path) -> std::io::Result<()>,
    ops: &CommitEntryOps<'_>,
) -> Result<(usize, CommittedProjectJournal), (String, Vec<PathBuf>)> {
    let mut seen_file_dests: HashSet<String> = HashSet::new();
    for (_, live_dest, is_dir_entry) in staged {
        if !*is_dir_entry {
            let norm = live_dest
                .to_string_lossy()
                .replace('\\', "/")
                .to_ascii_lowercase();
            if !seen_file_dests.insert(norm) {
                return Err((
                    format!(
                        "安全拦截：提交列表包含重复或大小写冲突的目标文件 {}",
                        live_dest.display()
                    ),
                    vec![],
                ));
            }
        }
    }
    if let Err(e) = fs::create_dir_all(backup_root) {
        return Err((
            format!("创建回滚备份目录失败 {}: {e}", backup_root.display()),
            vec![],
        ));
    }

    let mut backups: Vec<(PathBuf, PathBuf)> = Vec::new();
    let mut created_files: Vec<PathBuf> = Vec::new();
    let mut written = 0usize;

    let apply_res: Result<(), String> = (|| {
        for (idx, (staged_path, live_dest, is_dir_entry)) in staged.iter().enumerate() {
            crate::agent_gate_policy::assert_no_symlink_in_ancestors(canonical_target, live_dest)
                .map_err(|e| format!("安全拦截：目标路径包含符号链接或重解析点 ({e})"))?;

            if *is_dir_entry {
                fs::create_dir_all(live_dest).ctx_path("创建目录失败", live_dest)?;
                continue;
            }

            let existed = inspect_commit_dest(canonical_target, live_dest, ops)?;

            if existed {
                let bak = backup_root.join(format!("orig-{idx}.bak"));
                crate::commands::file_sync::mark_app_write_path(live_dest);
                rename_fn(live_dest, &bak).ctx_path("备份现有文件失败", live_dest)?;
                backups.push((live_dest.clone(), bak));
            }

            crate::commands::file_sync::mark_app_write_path(live_dest);
            rename_fn(staged_path, live_dest).ctx_path("创建目标文件失败", live_dest)?;
            crate::commands::file_sync::mark_app_write_path(live_dest);
            if !existed {
                created_files.push(live_dest.clone());
            }
            written += 1;
        }
        Ok(())
    })();

    if let Err(err_msg) = apply_res {
        let preserved = rollback_commit_ops(&created_files, &backups, rename_fn, remove_fn);
        return Err((err_msg, preserved));
    }

    Ok((
        written,
        CommittedProjectJournal {
            staging_root: staging_root.to_path_buf(),
            backups,
            created_files,
        },
    ))
}

#[cfg(test)]
#[path = "backup_stage_tests.rs"]
mod backup_stage_coverage_tests;

#[cfg(test)]
#[path = "backup_stage_w3c2_tests.rs"]
mod w3c2_tests;

#[cfg(test)]
#[path = "backup_stage_w3c3_tests.rs"]
mod w3c3_tests;

#[cfg(test)]
#[path = "backup_stage_w3c5_tests.rs"]
mod w3c5_tests;
