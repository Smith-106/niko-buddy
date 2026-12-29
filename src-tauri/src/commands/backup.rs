// SPDX-License-Identifier: GPL-3.0-only

//! Backup / restore subsystem (zip export/import, Zip Slip protection, plugin-store sync).

use std::collections::BTreeMap;
use std::fs;
#[cfg(test)]
use std::io::Read;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};

use serde::{Deserialize, Serialize};
use tauri::{Emitter, Manager};
use tauri_plugin_store::StoreExt;
use zip::{write::ZipWriter, CompressionMethod};

/// Cancellation flag set by `cancel_backup` and checked per file/project during export.
static BACKUP_CANCEL: AtomicBool = AtomicBool::new(false);

use crate::err_ctx::{DynWriteSeek, OptionCtxExt, ResultCtxExt};
use crate::panic_guard::run_guarded;

// ── Public types ────────────────────────────────────────────────────────────

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ProjectBackupInfo {
    pub id: String,
    pub path: String,
    pub name: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportParams {
    pub save_path: String,
    pub local_storage_data: serde_json::Value,
    pub projects: Vec<ProjectBackupInfo>,
    /// Optional passphrase to encrypt the finalized ZIP archive via Argon2id + AES-256-GCM.
    /// When omitted or empty, writes the legacy plaintext ZIP with `entry_sha256` manifest.
    #[serde(default)]
    pub passphrase: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportResult {
    pub success: bool,
    pub warnings: Vec<String>,
    pub file_count: usize,
    pub total_size: u64,
    pub error: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ImportStrategy {
    Full,
    // 四-2：主名统一 camel（globalOnly），旧 kebab（global-only，前端现状在发）经 alias 加法兼容。
    #[serde(alias = "global-only")]
    GlobalOnly,
    Selective,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectRestoreInfo {
    pub id: String,
    pub target_path: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportParams {
    pub zip_path: String,
    pub strategy: ImportStrategy,
    pub projects: Option<Vec<ProjectRestoreInfo>>,
    /// 仅当显式传入 `true` 时允许恢复缺少 `manifest.entry_sha256` 的旧版归档（并输出安全告警）；
    /// 默认 `false`（fail-closed，阻断剥离/伪造校验和的归档）。
    #[serde(default)]
    pub allow_legacy_unverified: bool,
    /// Optional passphrase used when importing an Argon2id + AES-256-GCM encrypted backup (`NBENC001`).
    #[serde(default)]
    pub passphrase: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportResult {
    pub success: bool,
    pub app_state: Option<serde_json::Value>,
    pub local_storage_data: Option<serde_json::Value>,
    pub projects: Vec<ProjectRestoreResult>,
    pub warnings: Vec<String>,
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectRestoreResult {
    pub id: String,
    pub path: String,
    pub name: String,
    pub success: bool,
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BackupManifest {
    pub backup_version: u32,
    /// 备份**从不**包含凭据：凭据只存 OS 凭据库（`credential_vault`），
    /// 不落 `.niko-buddy` 项目数据区任何文件。此字段恒为 false，用于恢复时的明示。
    pub credentials_included: bool,
    pub created_at: String,
    pub app_version: String,
    pub projects: Vec<ProjectBackupInfo>,
    /// 每个导出文件条目的 SHA-256 十六进制摘要（导入时按条目 fail-closed 验真，阻断归档篡改）。
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub entry_sha256: BTreeMap<String, String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BackupProgressPayload {
    pub operation: String,
    pub stage: String,
    pub current: usize,
    pub total: usize,
    pub message: String,
}

// ── Constants ───────────────────────────────────────────────────────────────

/// Subdirectories inside each project that should be included in a backup.
const PROJECT_SUBDIRS: &[&str] = &[".niko-buddy", ".novel", "book-analysis", "raw"];

/// Top-level project files to include in a backup.
const PROJECT_FILES: &[&str] = &["soul.md", "schema.md", "purpose.md"];

/// Possible on-disk names for the knowledge directory (new vs. legacy).
const KNOWLEDGE_DIR_CANDIDATES: &[&str] = &["QM", "wiki"];

/// Canonical name used inside the zip archive for the knowledge directory.
const KNOWLEDGE_ZIP_NAME: &str = "wiki";

/// 备份归档安全上限（防目录环路与 zip bomb 解压耗尽磁盘/内存）。
pub(crate) const MAX_BACKUP_ENTRIES: usize = 50_000;
pub(crate) const MAX_BACKUP_METADATA_BYTES: u64 = 16 * 1024 * 1024;
pub(crate) const MAX_BACKUP_ENTRY_BYTES: u64 = 256 * 1024 * 1024;
pub(crate) const MAX_BACKUP_TOTAL_BYTES: u64 = 2 * 1024 * 1024 * 1024;

// ── Internal helpers ────────────────────────────────────────────────────────

fn emit_progress_payload<R: tauri::Runtime>(
    app: &tauri::AppHandle<R>,
    payload: &BackupProgressPayload,
) {
    let _ = app.emit("backup-progress", payload.clone());
}

/// Replace the entire app-state store with the contents of `app_state_json`.
fn restore_app_state_via_store<R: tauri::Runtime>(
    app: &tauri::AppHandle<R>,
    app_state_json: &serde_json::Value,
    app_state_path: &Path,
) -> Result<(), String> {
    let obj = app_state_json
        .as_object()
        .ok_or_msg("app-state.json 格式错误，应为 JSON 对象")?;
    let store = app.store("app-state.json").ctx("无法加载应用状态存储")?;
    store.clear();
    for (key, value) in obj {
        store.set(key.clone(), value.clone());
    }
    store.save().ctx("保存应用状态存储失败")?;
    crate::mcp_server::acl::restrict_file_to_current_user(app_state_path)?;
    Ok(())
}

async fn invalidate_backup_project_caches<R: tauri::Runtime>(
    app: &tauri::AppHandle<R>,
    targets: &[String],
) {
    let canon_state = app.try_state::<crate::canon::commands::CanonCommandState>();
    for target in targets {
        if let Some(ref cs) = canon_state {
            cs.invalidate_project(target);
        }
        super::vectorstore_backend::default_vector_store_backend()
            .invalidate_project(target.clone())
            .await;
        super::wiki_fts::evict_wiki_fts_ro_pool_for_project(target);
    }
}

use super::backup_stage::{
    collect_restore_targets, parse_import_manifest, restore_projects_from_zip, sha256_hex,
};
#[cfg(test)]
use super::backup_zip::add_dir_to_zip_with_hashes;
pub(crate) use super::backup_zip::{
    assert_path_chain_has_no_symlink, extract_dir_from_zip_with_integrity, extract_file_from_zip,
    resolve_safe_zip_dest, should_sanitize_project_config_json, should_sanitize_project_jsonl,
    MAX_SANITIZED_PROJECT_JSON_BYTES,
};
use super::backup_zip::{
    is_real_dir_rejecting_symlink, is_real_file_rejecting_symlink, pack_project_dir_to_zip,
};

/// Extract all entries under `zip_prefix` into `target_dir`, with
/// Zip Slip protection, symlink/reparse rejection, and bounded streaming decompression.
#[cfg(test)]
fn extract_dir_from_zip(
    archive: &mut zip::ZipArchive<fs::File>,
    zip_prefix: &str,
    target_dir: &Path,
) -> Result<usize, String> {
    extract_dir_from_zip_with_integrity(archive, zip_prefix, target_dir, None)
}

// ── Core export logic (Tauri-agnostic) ──────────────────────────────────────

/// Build a zip archive containing the full application backup.
///
/// * `params`          – what to export and where to write the zip.
/// * `app_state_path`  – on-disk location of `app-state.json`.
/// * `on_progress`     – callback invoked at each major stage.
pub fn do_export_backup<F: Fn(&BackupProgressPayload)>(
    params: ExportParams,
    app_state_path: &Path,
    on_progress: F,
) -> Result<ExportResult, String> {
    do_export_backup_inner(params, app_state_path, &on_progress)
}

fn do_export_backup_inner(
    params: ExportParams,
    app_state_path: &Path,
    on_progress: &dyn Fn(&BackupProgressPayload),
) -> Result<ExportResult, String> {
    // 持 T4 FILE_MUTATION_LOCK（同步执行，绝不跨 .await）保护备份读写一致性。
    let _mutation = crate::commands::fs::lock_file_mutations()?;
    let save_path = Path::new(&params.save_path);
    assert_path_chain_has_no_symlink(save_path, "备份输出文件")?;
    assert_path_chain_has_no_symlink(app_state_path, "应用状态文件")?;
    for project in &params.projects {
        assert_path_chain_has_no_symlink(Path::new(&project.path), "导出项目目录")?;
    }
    let total_steps = params.projects.len() + 2; // manifest + global + projects

    on_progress(&BackupProgressPayload {
        operation: "export".into(),
        stage: "preparing".into(),
        current: 0,
        total: total_steps,
        message: "正在准备导出...".into(),
    });

    if save_path.is_dir() {
        return Err(format!(
            "无法创建备份文件: 目标路径是目录 {}",
            save_path.display()
        ));
    }
    let (file, staged) =
        crate::commands::fs_atomic_batch::StagedBytes::create_staged_file(save_path, None)
            .ctx("无法创建备份文件")?;
    let mut buf_writer = std::io::BufWriter::with_capacity(256 * 1024, file);
    let mut zip = ZipWriter::new(DynWriteSeek(&mut buf_writer));
    let mut file_count: usize = 0;
    let mut export_total_bytes: u64 = 0;
    let mut warnings: Vec<String> = Vec::new();
    let mut entry_hashes: BTreeMap<String, String> = BTreeMap::new();
    let opts =
        zip::write::SimpleFileOptions::default().compression_method(CompressionMethod::Deflated);

    on_progress(&BackupProgressPayload {
        operation: "export".into(),
        stage: "collecting".into(),
        current: 1,
        total: total_steps,
        message: "正在收集全局配置...".into(),
    });

    // ── 1–2. global/app-state.json & global/local-storage.json（导出脱敏并计算 SHA-256） ──
    crate::commands::backup_sanitize::write_sanitized_global_entries_with_hashes(
        &mut zip,
        opts,
        app_state_path,
        &params.local_storage_data,
        &mut file_count,
        &mut warnings,
        &mut entry_hashes,
    )?;

    // ── 3. project-registry.json ────────────────────────────────────────────
    write_backup_registry_entry(&mut zip, opts, &params.projects, &mut entry_hashes)?;

    // ── 4. Per-project data ─────────────────────────────────────────────────
    for (idx, project) in params.projects.iter().enumerate() {
        // zip 声明晚于 staged；任意错误/取消早退时先释放 file 句柄，再由 StagedBytes::Drop 清理暂存文件。
        pack_backup_project(
            &mut zip,
            opts,
            idx,
            total_steps,
            project,
            &mut file_count,
            &mut export_total_bytes,
            &mut warnings,
            &mut entry_hashes,
            on_progress,
        )?;
    }

    // ── 5. manifest.json（汇总全部已写入条目的 SHA-256 摘要，最后落盘） ─────────
    write_backup_manifest_entry(&mut zip, opts, &params.projects, entry_hashes)?;

    on_progress(&BackupProgressPayload {
        operation: "export".into(),
        stage: "writing".into(),
        current: total_steps,
        total: total_steps,
        message: "正在写入备份文件...".into(),
    });

    let _ = zip.finish().ctx("完成 zip 写入失败")?;
    let file = buf_writer
        .into_inner()
        .map_err(|e| format!("刷新备份缓冲区失败: {}", e.error()))?;
    file.sync_all().ctx("同步备份文件失败")?;
    let total_size = file.metadata().map(|m| m.len()).unwrap_or(0);
    drop(file);

    if BACKUP_CANCEL.load(Ordering::SeqCst) {
        return Err("备份已取消".into());
    }

    let final_size = super::backup_crypto::finalize_optional_encrypted_export(
        save_path,
        staged,
        total_size,
        params.passphrase.as_deref(),
    )?;

    on_progress(&BackupProgressPayload {
        operation: "export".into(),
        stage: "done".into(),
        current: total_steps,
        total: total_steps,
        message: "导出完成".into(),
    });

    Ok(ExportResult {
        success: true,
        warnings,
        file_count,
        total_size: final_size,
        error: None,
    })
}

fn write_backup_registry_entry(
    zip: &mut ZipWriter<DynWriteSeek<'_>>,
    opts: zip::write::SimpleFileOptions,
    projects: &[ProjectBackupInfo],
    entry_hashes: &mut BTreeMap<String, String>,
) -> Result<(), String> {
    let registry_json = serde_json::json!({
        "projects": projects.iter().map(|p| {
            serde_json::json!({ "id": p.id, "path": p.path, "name": p.name })
        }).collect::<Vec<_>>()
    });
    zip.start_file("project-registry.json", opts)
        .ctx("创建 registry zip 条目失败")?;
    let registry_str = serde_json::to_string_pretty(&registry_json).ctx("序列化 registry 失败")?;
    zip.write_all(registry_str.as_bytes())
        .ctx("写入 registry 到 zip 失败")?;
    entry_hashes.insert(
        "project-registry.json".to_string(),
        sha256_hex(registry_str.as_bytes()),
    );
    Ok(())
}

fn write_backup_manifest_entry(
    zip: &mut ZipWriter<DynWriteSeek<'_>>,
    opts: zip::write::SimpleFileOptions,
    projects: &[ProjectBackupInfo],
    entry_hashes: BTreeMap<String, String>,
) -> Result<(), String> {
    let manifest = BackupManifest {
        backup_version: 1,
        credentials_included: false,
        created_at: chrono::Utc::now().to_rfc3339(),
        app_version: env!("CARGO_PKG_VERSION").into(),
        projects: projects.to_vec(),
        entry_sha256: entry_hashes,
    };
    let manifest_json = serde_json::to_string_pretty(&manifest).ctx("序列化 manifest 失败")?;
    zip.start_file("manifest.json", opts)
        .ctx("写入 manifest 失败")?;
    zip.write_all(manifest_json.as_bytes())
        .ctx("写入 manifest 失败")?;
    Ok(())
}

#[allow(clippy::too_many_arguments)]
fn pack_backup_project(
    zip: &mut ZipWriter<DynWriteSeek<'_>>,
    opts: zip::write::SimpleFileOptions,
    idx: usize,
    total_steps: usize,
    project: &ProjectBackupInfo,
    file_count: &mut usize,
    total_bytes: &mut u64,
    warnings: &mut Vec<String>,
    entry_hashes: &mut BTreeMap<String, String>,
    on_progress: &dyn Fn(&BackupProgressPayload),
) -> Result<(), String> {
    if BACKUP_CANCEL.load(Ordering::SeqCst) {
        return Err("备份已取消".into());
    }
    let project_path = Path::new(&project.path);
    match fs::metadata(project_path) {
        Ok(meta) if meta.is_dir() => {}
        Ok(_) => {
            return Err(format!(
                "项目路径不是有效目录，已中止备份: {} ({})",
                project.name, project.path
            ));
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            warnings.push(format!(
                "项目路径不存在，已跳过: {} ({})",
                project.name, project.path
            ));
            return Ok(());
        }
        Err(e) => {
            return Err(format!(
                "无法访问项目目录 {} ({}): {}",
                project.name, project.path, e
            ));
        }
    }

    on_progress(&BackupProgressPayload {
        operation: "export".into(),
        stage: "packing".into(),
        current: idx + 2,
        total: total_steps,
        message: format!("正在打包项目: {}", project.name),
    });

    let zip_prefix = format!("projects/{}", project.id);

    for candidate in KNOWLEDGE_DIR_CANDIDATES {
        let candidate_path = project_path.join(candidate);
        if is_real_dir_rejecting_symlink(&candidate_path, warnings)? {
            let sub_prefix = format!("{}/{}", zip_prefix, KNOWLEDGE_ZIP_NAME);
            pack_project_dir_to_zip(
                zip,
                &candidate_path,
                &sub_prefix,
                file_count,
                total_bytes,
                warnings,
                &BACKUP_CANCEL,
                entry_hashes,
                &format!("复制项目 {} 的知识目录({})失败", project.name, candidate),
            )?;
            break;
        }
    }

    for subdir in PROJECT_SUBDIRS {
        if BACKUP_CANCEL.load(Ordering::SeqCst) {
            return Err("备份已取消".into());
        }
        let subdir_path = project_path.join(subdir);
        if is_real_dir_rejecting_symlink(&subdir_path, warnings)? {
            let sub_prefix = format!("{}/{}", zip_prefix, subdir);
            pack_project_dir_to_zip(
                zip,
                &subdir_path,
                &sub_prefix,
                file_count,
                total_bytes,
                warnings,
                &BACKUP_CANCEL,
                entry_hashes,
                &format!("复制项目 {} 的 {} 目录失败", project.name, subdir),
            )?;
        }
    }

    for file_name in PROJECT_FILES {
        if BACKUP_CANCEL.load(Ordering::SeqCst) {
            return Err("备份已取消".into());
        }
        let file_path = project_path.join(file_name);
        if is_real_file_rejecting_symlink(&file_path)? {
            if *file_count >= MAX_BACKUP_ENTRIES {
                return Err(format!(
                    "安全拦截：备份导出文件数超过安全上限 {}",
                    MAX_BACKUP_ENTRIES
                ));
            }
            let entry_name = format!("{}/{}", zip_prefix, file_name);
            super::backup_stage::stream_file_to_zip_bounded(
                zip,
                opts,
                &file_path,
                &entry_name,
                total_bytes,
                entry_hashes,
            )?;
            *file_count += 1;
        }
    }

    Ok(())
}

// ── Core import logic (Tauri-agnostic) ──────────────────────────────────────

fn validate_restore_target_path(target_path: &str) -> Result<PathBuf, String> {
    if target_path.trim().is_empty() {
        return Err("安全拦截：恢复目标目录路径为空".to_string());
    }
    let target = Path::new(target_path);
    crate::fs_scope::assert_path(target, crate::fs_scope::Access::Write)?;
    assert_path_chain_has_no_symlink(target, "恢复目标目录")?;
    Ok(target.to_path_buf())
}

pub(crate) fn validate_and_prepare_restore_target(target_path: &str) -> Result<PathBuf, String> {
    let target = validate_restore_target_path(target_path)?;
    fs::create_dir_all(&target).ctx_path("创建项目目录失败", &target)?;
    assert_path_chain_has_no_symlink(&target, "恢复目标目录")?;
    Ok(target)
}

/// D4.2 Fail-closed 完整性门禁：含正文/全局载荷但缺少 entry_sha256 时默认拒绝导入，
/// 防止攻击者剥离 entry_sha256 字段绕过 SHA-256 篡改校验。
fn resolve_import_expected_hashes<'a>(
    manifest_hashes: &'a BTreeMap<String, String>,
    has_payload_entries: bool,
    allow_legacy_unverified: bool,
    warnings: &mut Vec<String>,
) -> Result<Option<&'a BTreeMap<String, String>>, String> {
    if !manifest_hashes.is_empty() {
        Ok(Some(manifest_hashes))
    } else if !has_payload_entries {
        Ok(None)
    } else if allow_legacy_unverified {
        warnings.push(
            "安全警告：备份 manifest.json 缺少 entry_sha256 完整性摘要，已在显式允许旧版未校验模式下继续导入".into(),
        );
        Ok(None)
    } else {
        Err("安全拦截：备份 manifest.json 缺少 entry_sha256 完整性摘要，拒绝导入未校验归档".into())
    }
}

fn open_validated_backup_archive(zip_path: &Path) -> Result<zip::ZipArchive<fs::File>, String> {
    let file = fs::File::open(zip_path).ctx("打开备份文件失败")?;
    let archive = zip::ZipArchive::new(file).ctx("读取备份文件失败，可能已损坏")?;
    if archive.len() > MAX_BACKUP_ENTRIES {
        return Err(format!(
            "安全拦截：备份归档包含 {} 个条目，超过安全上限 {}",
            archive.len(),
            MAX_BACKUP_ENTRIES
        ));
    }
    Ok(archive)
}

fn rollback_committed_journals(
    committed_journals: &[super::backup_stage::CommittedProjectJournal],
    primary_err: String,
) -> String {
    let mut rollback_preserved: Vec<String> = Vec::new();
    for journal in committed_journals.iter().rev() {
        if let Err(preserved) = journal.rollback_and_cleanup() {
            rollback_preserved.extend(preserved.into_iter().map(|p| p.display().to_string()));
        }
    }
    if rollback_preserved.is_empty() {
        primary_err
    } else {
        format!(
            "{primary_err}（项目回滚部分失败，保留备份路径：{}）",
            rollback_preserved.join(", ")
        )
    }
}

fn commit_global_keeping_journals_or_rollback_projects(
    staged_global: Option<super::backup_stage::PreparedGlobalBackup>,
    any_failed: bool,
    committed_journals: &[super::backup_stage::CommittedProjectJournal],
    app_state_dir: &Path,
    on_progress: &dyn Fn(&BackupProgressPayload),
) -> Result<(Option<serde_json::Value>, Option<serde_json::Value>), String> {
    if let (Some(prepared), false) = (staged_global, any_failed) {
        match super::backup_stage::commit_global_backup_data(prepared, app_state_dir, on_progress) {
            Ok(data) => Ok(data),
            Err(global_err) => Err(rollback_committed_journals(committed_journals, global_err)),
        }
    } else {
        Ok((None, None))
    }
}

#[cfg(test)]
fn commit_global_or_rollback_projects(
    staged_global: Option<super::backup_stage::PreparedGlobalBackup>,
    any_failed: bool,
    committed_journals: &[super::backup_stage::CommittedProjectJournal],
    app_state_dir: &Path,
    on_progress: &dyn Fn(&BackupProgressPayload),
) -> Result<(Option<serde_json::Value>, Option<serde_json::Value>), String> {
    let data = commit_global_keeping_journals_or_rollback_projects(
        staged_global,
        any_failed,
        committed_journals,
        app_state_dir,
        on_progress,
    )?;
    for journal in committed_journals {
        journal.finalize_cleanup();
    }
    Ok(data)
}

/// 全局备份不包含外部 `%LOCALAPPDATA%/project-indexes/` 下的派生索引（LanceDB / FTS）。
/// 全局恢复提交成功后清理可能与恢复后正文/status.json 分歧的外部派生索引，促使下次打开时重建。
fn invalidate_restored_external_local_indexes(project_root: &Path, warnings: &mut Vec<String>) {
    let project_str = project_root.to_string_lossy().into_owned();
    super::wiki_fts::evict_wiki_fts_ro_pool_for_project(&project_str);
    crate::canon::store::invalidate_canon_store_cache(&project_str);

    let Some(local_base) =
        crate::local_index_store::resolve_local_index_base_for_project(project_root)
    else {
        return;
    };

    let mut candidate_dirs: Vec<PathBuf> = Vec::new();
    if let Ok(Some(primary_dir)) =
        crate::local_index_store::resolve_project_local_index_dir(project_root, false)
    {
        candidate_dirs.push(primary_dir);
    }
    let fallback_id = crate::local_index_store::deterministic_project_fallback_id(project_root);
    let fallback_dir = local_base.join("project-indexes").join(fallback_id);
    if !candidate_dirs.iter().any(|d| d == &fallback_dir) {
        candidate_dirs.push(fallback_dir);
    }
    let readonly_lance = crate::local_index_store::resolve_lancedb_dir_readonly(project_root);
    if let Some(parent) = readonly_lance.parent() {
        if !parent.starts_with(project_root) && !candidate_dirs.iter().any(|d| d == parent) {
            candidate_dirs.push(parent.to_path_buf());
        }
    }

    for index_dir in candidate_dirs {
        if index_dir.starts_with(project_root) {
            continue;
        }
        if crate::local_index_store::validate_managed_local_index_path(&local_base, &index_dir)
            .is_err()
        {
            continue;
        }

        let lancedb_dir = index_dir.join("lancedb");
        if crate::local_index_store::validate_managed_local_index_path(&local_base, &lancedb_dir)
            .is_ok()
        {
            match fs::symlink_metadata(&lancedb_dir) {
                Ok(meta)
                    if !crate::agent_gate_policy::metadata_is_symlink_or_reparse_point(&meta)
                        && meta.is_dir() =>
                {
                    if let Err(e) = fs::remove_dir_all(&lancedb_dir) {
                        warnings.push(format!(
                            "清理外部过期向量索引 {} 失败（请重启后重建索引）: {e}",
                            lancedb_dir.display()
                        ));
                    }
                }
                Ok(_) => {}
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
                Err(e) => {
                    warnings.push(format!(
                        "检查外部向量索引 {} 失败: {e}",
                        lancedb_dir.display()
                    ));
                }
            }
        }

        for fts_name in [
            "wiki-fts.sqlite",
            "wiki-fts.sqlite-wal",
            "wiki-fts.sqlite-shm",
        ] {
            let fts_path = index_dir.join(fts_name);
            if crate::local_index_store::validate_managed_local_index_path(&local_base, &fts_path)
                .is_err()
            {
                continue;
            }
            match fs::symlink_metadata(&fts_path) {
                Ok(meta)
                    if !crate::agent_gate_policy::metadata_is_symlink_or_reparse_point(&meta)
                        && meta.is_file() =>
                {
                    match fs::remove_file(&fts_path) {
                        Ok(()) => {}
                        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
                        Err(e) => warnings.push(format!(
                            "清理外部过期全文索引 {} 失败: {e}",
                            fts_path.display()
                        )),
                    }
                }
                _ => {}
            }
        }
    }
}

struct PendingImportCommit {
    started: std::time::Instant,
    any_failed: bool,
    app_state: Option<serde_json::Value>,
    local_storage_data: Option<serde_json::Value>,
    project_results: Vec<ProjectRestoreResult>,
    warnings: Vec<String>,
    extracted_for_migration: Vec<(PathBuf, String)>,
    committed_journals: Vec<super::backup_stage::CommittedProjectJournal>,
    app_state_path: PathBuf,
    previous_app_state: Option<Vec<u8>>,
    wrote_app_state: bool,
}

enum PreparedImportOutcome {
    EarlyReturn(ImportResult),
    Pending(PendingImportCommit),
}

fn snapshot_existing_app_state(app_state_path: &Path) -> Option<Vec<u8>> {
    match fs::symlink_metadata(app_state_path) {
        Ok(meta)
            if !crate::agent_gate_policy::metadata_is_symlink_or_reparse_point(&meta)
                && meta.is_file() =>
        {
            fs::read(app_state_path).ok()
        }
        _ => None,
    }
}

fn restore_previous_app_state_best_effort(
    app_state_path: &Path,
    previous_app_state: Option<&[u8]>,
    wrote_app_state: bool,
) {
    if !wrote_app_state {
        return;
    }
    if let Some(prev_bytes) = previous_app_state {
        if let Err(e) =
            crate::mcp_server::acl::write_restricted_file_atomic(app_state_path, prev_bytes)
        {
            log::error!(
                "[backup] rollback restore previous app-state.json failed ({}): {e}",
                app_state_path.display()
            );
        }
    } else {
        match fs::remove_file(app_state_path) {
            Ok(()) => {}
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            Err(e) => {
                log::error!(
                    "[backup] rollback remove newly created app-state.json failed ({}): {e}",
                    app_state_path.display()
                );
            }
        }
    }
}

fn finalize_or_rollback_import_commit(
    mut pending: PendingImportCommit,
    commit_app_state_store: impl FnOnce(&serde_json::Value, &Path) -> Result<(), String>,
    on_progress: &dyn Fn(&BackupProgressPayload),
) -> Result<ImportResult, String> {
    if let (false, Some(app_state_json)) = (pending.any_failed, pending.app_state.as_ref()) {
        if let Err(store_err) = commit_app_state_store(app_state_json, &pending.app_state_path) {
            let err = rollback_committed_journals(&pending.committed_journals, store_err);
            restore_previous_app_state_best_effort(
                &pending.app_state_path,
                pending.previous_app_state.as_deref(),
                pending.wrote_app_state,
            );
            return Err(err);
        }
    }

    // 仅当项目落盘、全局配置写盘与 Tauri store 同步全部成功后，才删除回滚暂存日志。
    for journal in &pending.committed_journals {
        journal.finalize_cleanup();
    }

    // 严格遵守全局锁序 T3 (PROJECT_MIGRATE_LOCK) -> T4 (FILE_MUTATION_LOCK)：
    // 进入本函数前已释放 T4，可安全调用获取 T3 -> T4 的 `migrate_project_dirs`。
    for (target, project_name) in pending.extracted_for_migration {
        // Auto-migrate legacy directory names after extraction.
        if let Err(e) = crate::commands::project::migrate_project_dirs(&target) {
            pending
                .warnings
                .push(format!("项目 {} 目录迁移失败: {}", project_name, e));
        }
        invalidate_restored_external_local_indexes(&target, &mut pending.warnings);
    }

    on_progress(&BackupProgressPayload {
        operation: "import".into(),
        stage: "done".into(),
        current: 1,
        total: 1,
        message: "导入完成".into(),
    });

    log_import_completion(
        pending.started,
        &pending.project_results,
        &pending.warnings,
        pending.any_failed,
    );

    Ok(ImportResult {
        success: !pending.any_failed,
        app_state: pending.app_state,
        local_storage_data: pending.local_storage_data,
        projects: pending.project_results,
        warnings: pending.warnings,
        error: None,
    })
}

/// Restore application state and/or projects from a zip backup archive.
///
/// * `params`         – what to restore and from where.
/// * `app_state_dir`  – directory where `app-state.json` should be written.
/// * `on_progress`    – callback invoked at each major stage.
fn check_import_zip_present(zip_path: &Path) -> Result<Option<ImportResult>, String> {
    match fs::symlink_metadata(zip_path) {
        Ok(_) => Ok(None),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(Some(ImportResult {
            success: false,
            app_state: None,
            local_storage_data: None,
            projects: vec![],
            warnings: vec![],
            error: Some("备份文件不存在".into()),
        })),
        Err(e) => Err(format!("无法访问备份文件: {e}")),
    }
}

#[cfg(test)]
pub fn do_import_backup<F: Fn(&BackupProgressPayload)>(
    params: ImportParams,
    app_state_dir: &Path,
    on_progress: F,
) -> Result<ImportResult, String> {
    do_import_backup_inner(params, app_state_dir, &on_progress)
}

#[cfg(test)]
fn do_import_backup_inner(
    params: ImportParams,
    app_state_dir: &Path,
    on_progress: &dyn Fn(&BackupProgressPayload),
) -> Result<ImportResult, String> {
    match prepare_import_backup_commit(params, app_state_dir, None, on_progress)? {
        PreparedImportOutcome::EarlyReturn(res) => Ok(res),
        PreparedImportOutcome::Pending(pending) => {
            finalize_or_rollback_import_commit(pending, |_, _| Ok(()), on_progress)
        }
    }
}

fn prepare_import_backup_commit(
    params: ImportParams,
    app_state_dir: &Path,
    pre_decrypted: Option<super::backup_crypto::TempDecryptedGuard>,
    on_progress: &dyn Fn(&BackupProgressPayload),
) -> Result<PreparedImportOutcome, String> {
    let zip_path = Path::new(&params.zip_path);
    assert_path_chain_has_no_symlink(zip_path, "备份归档文件")?;
    assert_path_chain_has_no_symlink(app_state_dir, "应用状态目录")?;
    if let Some(missing) = check_import_zip_present(zip_path)? {
        return Ok(PreparedImportOutcome::EarlyReturn(missing));
    }

    on_progress(&BackupProgressPayload {
        operation: "import".into(),
        stage: "preparing".into(),
        current: 0,
        total: 1,
        message: "正在准备导入...".into(),
    });

    // 全局锁序 DAG：T3 (PROJECT_MIGRATE_LOCK) -> T4 (FILE_MUTATION_LOCK)。
    // 本段在解压/写盘期间持 T4，返回前释放 T4，由 `finalize_or_rollback_import_commit` 再调用 `migrate_project_dirs` (T3 -> T4)。
    let _mutation = crate::commands::fs::lock_file_mutations()?;
    let decrypted_guard = match pre_decrypted {
        Some(guard) => guard,
        None => super::backup_crypto::prepare_optional_decrypted_path(
            zip_path,
            params.passphrase.as_deref(),
        )?,
    };
    let effective_zip_path = decrypted_guard.0.as_deref().unwrap_or(zip_path);
    let mut archive = open_validated_backup_archive(effective_zip_path)?;
    let mut warnings: Vec<String> = Vec::new();

    // ── Read manifest (fail-closed if missing) ──────────────────────────────
    let manifest_bytes =
        extract_file_from_zip(&mut archive, "manifest.json", MAX_BACKUP_METADATA_BYTES)?;
    let manifest = parse_import_manifest(manifest_bytes, &mut warnings)?;
    let has_payload_entries = archive
        .file_names()
        .any(|res| res.is_ok_and(|n| n != "manifest.json" && !n.ends_with('/')));
    let manifest_projects = manifest.projects;

    // ── Preflight restore targets before any disk writes ────────────────────
    let need_global = matches!(
        params.strategy,
        ImportStrategy::Full | ImportStrategy::GlobalOnly
    );
    // #201.7: Selective 与 Full 统一走两阶段暂存 + 事务回滚，避免 Selective 中途失败污染现役目录。
    let atomic_projects = matches!(
        params.strategy,
        ImportStrategy::Full | ImportStrategy::Selective
    );
    let restore_targets = collect_restore_targets(&params, &manifest_projects);
    // 在写 app-state.json 或创建/解压任何项目目录前，先对全部恢复目标执行作用域与符号链接预校验。
    for (_, target_path, _) in &restore_targets {
        validate_restore_target_path(target_path)?;
    }
    let expected_hashes = resolve_import_expected_hashes(
        &manifest.entry_sha256,
        has_payload_entries,
        params.allow_legacy_unverified,
        &mut warnings,
    )?;

    let started = std::time::Instant::now();
    log::info!(
        "[backup] import start: targets={}, need_global={}, atomic_projects={}",
        restore_targets.len(),
        need_global,
        atomic_projects
    );

    // ── Phase 1a: Pre-stage & verify global backup data BEFORE touching live project dirs ──
    let mut staged_global = if need_global {
        Some(
            super::backup_stage::stage_global_backup_data_with_integrity(
                &mut archive,
                expected_hashes,
            )?,
        )
    } else {
        None
    };
    if let Some(ref mut global_data) = staged_global {
        super::backup_stage::apply_project_path_remaps_to_global(
            global_data,
            &manifest_projects,
            &restore_targets,
        );
    }

    // ── Phase 1b & 2: Project restore (keep rollback journals alive until store sync succeeds) ──
    let (project_results, extracted_for_migration, committed_journals) = restore_projects_from_zip(
        &mut archive,
        &restore_targets,
        expected_hashes,
        atomic_projects,
        on_progress,
    )?;

    let any_failed = project_results.iter().any(|p| !p.success);

    let app_state_path = app_state_dir.join("app-state.json");
    let previous_app_state = if staged_global.is_some() && !any_failed {
        snapshot_existing_app_state(&app_state_path)
    } else {
        None
    };

    // ── Phase 3: Commit global app-state to disk; keep journals alive for store commit rollback ──
    let (app_state, local_storage_data) = commit_global_keeping_journals_or_rollback_projects(
        staged_global,
        any_failed,
        &committed_journals,
        app_state_dir,
        on_progress,
    )?;
    let wrote_app_state = !any_failed && app_state.is_some();

    drop(archive);
    drop(decrypted_guard);
    drop(_mutation);

    Ok(PreparedImportOutcome::Pending(PendingImportCommit {
        started,
        any_failed,
        app_state,
        local_storage_data,
        project_results,
        warnings,
        extracted_for_migration,
        committed_journals,
        app_state_path,
        previous_app_state,
        wrote_app_state,
    }))
}

fn log_import_completion(
    started: std::time::Instant,
    project_results: &[ProjectRestoreResult],
    warnings: &[String],
    any_failed: bool,
) {
    if any_failed {
        log::error!(
            "[backup] import finished with project failure(s) in {}ms: total_projects={}, failed={}",
            started.elapsed().as_millis(),
            project_results.len(),
            project_results.iter().filter(|p| !p.success).count()
        );
    } else {
        log::info!(
            "[backup] import complete in {}ms: projects={}, warnings={}",
            started.elapsed().as_millis(),
            project_results.len(),
            warnings.len()
        );
    }
}

#[cfg(test)]
fn restore_global_backup_data(
    archive: &mut zip::ZipArchive<fs::File>,
    app_state_dir: &Path,
    on_progress: &dyn Fn(&BackupProgressPayload),
) -> Result<(Option<serde_json::Value>, Option<serde_json::Value>), String> {
    let prepared = super::backup_stage::stage_global_backup_data_with_integrity(archive, None)?;
    super::backup_stage::commit_global_backup_data(prepared, app_state_dir, on_progress)
}

// ── Tauri commands ──────────────────────────────────────────────────────────

#[tauri::command]
pub async fn cancel_backup() {
    let _: Result<(), String> = crate::panic_guard::run_guarded_async("cancel_backup", async {
        if crate::app_lock::require_unlocked_async().await.is_err() {
            return Ok(());
        }
        BACKUP_CANCEL.store(true, Ordering::SeqCst);
        crate::canon::export::request_cancel();
        Ok(())
    })
    .await;
}

fn assert_non_empty_paths(
    paths: &mut dyn Iterator<Item = &str>,
    access: crate::fs_scope::Access,
) -> Result<(), String> {
    for raw in paths {
        if !raw.trim().is_empty() {
            crate::fs_scope::assert_path(std::path::Path::new(raw), access)?;
        }
    }
    Ok(())
}

#[tauri::command]
pub async fn export_backup<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    params: ExportParams,
) -> Result<ExportResult, String> {
    crate::panic_guard::run_guarded_async("export_backup", async move {
        crate::app_lock::require_unlocked_async().await?;
        crate::fs_scope::assert_path(Path::new(&params.save_path), crate::fs_scope::Access::Write)?;
        assert_non_empty_paths(
            &mut params.projects.iter().map(|p| p.path.as_str()),
            crate::fs_scope::Access::Read,
        )?;
        BACKUP_CANCEL.store(false, Ordering::SeqCst);
        let app_state_path = run_guarded("export_backup", || {
            let app_data_dir = app.path().app_data_dir().ctx("无法获取 app_data_dir")?;
            match app.store("app-state.json") {
                Ok(store) => {
                    if let Err(e) = store.save() {
                        log::warn!("保存 app-state 存储失败: {e}");
                    }
                }
                Err(e) => log::warn!("无法获取 app-state 存储句柄: {e}"),
            }
            Ok(app_data_dir.join("app-state.json"))
        })?;
        let app_clone = app.clone();
        crate::panic_guard::run_guarded_blocking("export_backup", move || {
            do_export_backup(params, &app_state_path, move |payload| {
                emit_progress_payload(&app_clone, payload)
            })
        })
        .await
    })
    .await
}

#[tauri::command]
pub async fn import_backup<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    params: ImportParams,
) -> Result<ImportResult, String> {
    crate::panic_guard::run_guarded_async("import_backup", async move {
        crate::app_lock::require_unlocked_async().await?;
        crate::fs_scope::assert_path(Path::new(&params.zip_path), crate::fs_scope::Access::Read)?;
        if let Some(ref projects) = params.projects {
            assert_non_empty_paths(
                &mut projects.iter().map(|p| p.target_path.as_str()),
                crate::fs_scope::Access::Write,
            )?;
        }
        let app_data_dir = run_guarded("import_backup", || {
            app.path().app_data_dir().ctx("无法获取 app_data_dir")
        })?;

        // Issue #182.3a：对 NBENC001 加密备份解密一次并复用 TempDecryptedGuard，
        // 确保导入前能读取 manifest 项目路径并完成内存缓存失效。
        let peek_params = params.clone();
        let (pre_decrypted, mut invalidate_targets) =
            crate::panic_guard::run_guarded_blocking("import_backup", move || {
                Ok(super::backup_stage::peek_import_target_paths_with_guard(
                    &peek_params,
                ))
            })
            .await?;

        invalidate_backup_project_caches(&app, &invalidate_targets).await;

        let app_clone = app.clone();
        let prepared = crate::panic_guard::run_guarded_blocking("import_backup", move || {
            prepare_import_backup_commit(params, &app_data_dir, pre_decrypted, &move |payload| {
                emit_progress_payload(&app_clone, payload)
            })
        })
        .await;

        let pending = match prepared {
            Ok(PreparedImportOutcome::EarlyReturn(res)) => {
                invalidate_backup_project_caches(&app, &invalidate_targets).await;
                return Ok(res);
            }
            Ok(PreparedImportOutcome::Pending(pending)) => pending,
            Err(err) => {
                invalidate_backup_project_caches(&app, &invalidate_targets).await;
                return Err(err);
            }
        };

        for proj in pending
            .project_results
            .iter()
            .filter(|p| !p.path.trim().is_empty())
        {
            if !invalidate_targets.iter().any(|t| t == &proj.path) {
                invalidate_targets.push(proj.path.clone());
            }
        }
        invalidate_backup_project_caches(&app, &invalidate_targets).await;

        // Issue #182.3b：在清理回滚日志前先完成 Tauri store 同步；失败时逆序回滚全部项目日志并还原 app-state.json。
        let app_finalize = app.clone();
        let final_res = crate::panic_guard::run_guarded_blocking("import_backup", move || {
            finalize_or_rollback_import_commit(
                pending,
                |app_state_json, app_state_path| {
                    restore_app_state_via_store(&app_finalize, app_state_json, app_state_path)
                },
                &|payload| emit_progress_payload(&app_finalize, payload),
            )
        })
        .await;

        invalidate_backup_project_caches(&app, &invalidate_targets).await;
        final_res
    })
    .await
}

// ── Tests ───────────────────────────────────────────────────────────────────

#[cfg(test)]
pub(crate) fn reset_backup_cancel_for_test() {
    BACKUP_CANCEL.store(false, Ordering::SeqCst);
}

#[cfg(test)]
#[path = "backup_tests.rs"]
mod tests;

#[cfg(test)]
#[path = "backup_w28_coverage_tests.rs"]
mod w28_coverage_tests;

#[cfg(test)]
#[path = "backup_w30_coverage_tests.rs"]
mod w30_coverage_tests;

#[cfg(test)]
#[path = "backup_w3c2_tests.rs"]
mod w3c2_tests;

#[cfg(test)]
#[path = "backup_w3c3_tests.rs"]
mod w3c3_tests;

#[cfg(test)]
#[path = "backup_w3c5_tests.rs"]
mod w3c5_tests;
