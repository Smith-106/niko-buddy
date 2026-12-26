// SPDX-License-Identifier: GPL-3.0-only

//! Backup / restore subsystem (zip export/import, Zip Slip protection, plugin-store sync).

use std::collections::BTreeMap;
use std::fs;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};

use serde::{Deserialize, Serialize};
use tauri::{Emitter, Manager};
use tauri_plugin_store::StoreExt;
use walkdir::WalkDir;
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
const MAX_BACKUP_WALK_DEPTH: usize = 64;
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
    collect_restore_targets, parse_import_manifest, prepare_project_staging_from_zip,
    restore_projects_from_zip, sha256_hex,
};

/// Recursively add every file under `base_dir` to the zip archive under
/// `zip_prefix`. Large files are streamed with bounded entry/total limits. Never follows symlinks or Windows reparse points.
#[allow(clippy::too_many_arguments)]
fn add_dir_to_zip_with_hashes(
    zip: &mut ZipWriter<DynWriteSeek<'_>>,
    base_dir: &Path,
    zip_prefix: &str,
    file_count: &mut usize,
    total_bytes: &mut u64,
    warnings: &mut Vec<String>,
    cancel: &AtomicBool,
    entry_hashes: &mut BTreeMap<String, String>,
) -> Result<(), String> {
    if crate::agent_gate_policy::is_symlink_or_reparse_point(base_dir) {
        warnings.push(format!("跳过符号链接目录: {}", base_dir.display()));
        return Ok(());
    }
    let opts =
        zip::write::SimpleFileOptions::default().compression_method(CompressionMethod::Deflated);

    let walker = WalkDir::new(base_dir)
        .follow_links(false)
        .max_depth(MAX_BACKUP_WALK_DEPTH)
        .into_iter()
        .filter_entry(|e| {
            e.depth() == 0
                || (!e.path_is_symlink()
                    && !crate::agent_gate_policy::is_symlink_or_reparse_point(e.path()))
        });

    for walk_entry in walker {
        if cancel.load(Ordering::SeqCst) {
            return Err("备份已取消".into());
        }
        let entry = match walk_entry {
            Ok(e) => e,
            Err(e) => {
                if e.depth() == 0
                    && e.io_error()
                        .is_some_and(|io| io.kind() == std::io::ErrorKind::NotFound)
                {
                    warnings.push(format!("备份遍历跳过: {}", e));
                    continue;
                }
                return Err(format!("备份遍历失败: {}", e));
            }
        };

        let path = entry.path();
        if path == base_dir {
            continue;
        }

        let relative = path.strip_prefix(base_dir).ctx("路径剥离失败")?;
        let zip_name = format!(
            "{}/{}",
            zip_prefix,
            relative.to_string_lossy().replace('\\', "/")
        );

        if entry.file_type().is_dir() {
            zip.add_directory(&zip_name, opts)
                .ctx("创建 zip 目录失败")?;
        } else if entry.file_type().is_file() {
            if cancel.load(Ordering::SeqCst) {
                return Err("备份已取消".into());
            }
            if *file_count >= MAX_BACKUP_ENTRIES {
                return Err(format!(
                    "安全拦截：备份导出文件数超过安全上限 {}",
                    MAX_BACKUP_ENTRIES
                ));
            }
            if should_sanitize_project_config_json(&zip_name)
                || should_sanitize_project_jsonl(&zip_name)
            {
                super::backup_sanitize::write_sanitized_project_entry_to_zip(
                    zip,
                    opts,
                    path,
                    &zip_name,
                    should_sanitize_project_jsonl(&zip_name),
                    total_bytes,
                    entry_hashes,
                )?;
            } else {
                super::backup_stage::stream_file_to_zip_bounded(
                    zip,
                    opts,
                    path,
                    &zip_name,
                    total_bytes,
                    entry_hashes,
                )?;
            }
            *file_count += 1;
        }
    }
    Ok(())
}

pub(crate) const MAX_SANITIZED_PROJECT_JSON_BYTES: u64 = 4 * 1024 * 1024;

pub(crate) fn should_sanitize_project_config_json(zip_name: &str) -> bool {
    let lower = zip_name.to_ascii_lowercase();
    lower.ends_with(".json") && (lower.contains("/.niko-buddy/") || lower.contains("/.novel/"))
}

pub(crate) fn should_sanitize_project_jsonl(zip_name: &str) -> bool {
    let lower = zip_name.to_ascii_lowercase();
    lower.ends_with(".jsonl") && (lower.contains("/.niko-buddy/") || lower.contains("/.novel/"))
}

/// Read a single named file from a zip archive into memory.
pub(crate) fn extract_file_from_zip(
    archive: &mut zip::ZipArchive<fs::File>,
    name: &str,
    max_bytes: u64,
) -> Result<Option<Vec<u8>>, String> {
    match archive.by_name(name) {
        Ok(file) => {
            let mut buf = Vec::new();
            std::io::Read::take(file, max_bytes.saturating_add(1))
                .read_to_end(&mut buf)
                .ctx_sep_fmt(format_args!("读取 zip 内文件 {} 失败", name), ": ")?;
            if (buf.len() as u64) > max_bytes {
                return Err(format!(
                    "安全拦截：zip 内文件 \"{}\" 解压超过大小上限 {} 字节",
                    name, max_bytes
                ));
            }
            Ok(Some(buf))
        }
        Err(zip::result::ZipError::FileNotFound) => Ok(None),
        Err(e) => Err(format!("访问 zip 内文件 {} 失败: {e}", name)),
    }
}

/// 校验 `path` 自身及所有已存在祖先链不含符号链接或 Windows 名称代理重解析点。
pub(crate) fn assert_path_chain_has_no_symlink(path: &Path, label: &str) -> Result<(), String> {
    let mut current = Some(path);
    while let Some(candidate) = current {
        if candidate.as_os_str().is_empty() {
            break;
        }
        #[cfg(target_os = "macos")]
        if candidate == Path::new("/var")
            || candidate == Path::new("/tmp")
            || candidate == Path::new("/etc")
        {
            current = candidate.parent();
            continue;
        }
        match fs::symlink_metadata(candidate) {
            Ok(meta) => {
                if crate::agent_gate_policy::metadata_is_symlink_or_reparse_point(&meta) {
                    return Err(format!(
                        "安全拦截：{label}路径包含符号链接或重解析点 {}",
                        candidate.display()
                    ));
                }
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            Err(e) => {
                return Err(format!("无法检查{label}路径 {}: {e}", candidate.display()));
            }
        }
        current = candidate.parent();
    }
    Ok(())
}

/// 对单个 zip 条目执行路径遍历、`.git` 敏感段、符号链接与 fs_scope 写权限预校验（不触碰磁盘）。
pub(crate) fn resolve_safe_zip_dest(
    canonical_target: &Path,
    name: &str,
    zip_prefix: &str,
) -> Result<Option<(PathBuf, bool)>, String> {
    let raw_relative = &name[zip_prefix.len()..];
    if raw_relative.is_empty() {
        return Ok(None);
    }
    // 拒绝前导斜杠、反斜杠、冒号（盘符 / NTFS ADS）、NUL 与控制字符，彻底禁止任何 `..` 静默回退。
    if raw_relative.starts_with('/')
        || raw_relative.contains('\\')
        || raw_relative.contains(':')
        || raw_relative.chars().any(|c| c == '\0' || c.is_control())
    {
        return Err(format!(
            "安全拦截：zip 条目 \"{}\" 包含非法路径字符或根路径前缀",
            name
        ));
    }
    let is_dir_entry = raw_relative.ends_with('/');
    if raw_relative.ends_with("//") {
        return Err(format!("安全拦截：zip 条目 \"{}\" 包含非法空路径段", name));
    }
    let trimmed_rel = raw_relative.trim_end_matches('/');
    if trimmed_rel.is_empty() {
        return Ok(None);
    }

    let mut safe_dest = canonical_target.to_path_buf();
    for seg in trimmed_rel.split('/') {
        crate::agent_gate_policy::validate_safe_single_segment(seg, "zip entry segment")
            .map_err(|e| format!("安全拦截：zip 条目 \"{}\" 路径段非法 ({e})", name))?;
        if seg
            .trim_end_matches(['.', ' '])
            .eq_ignore_ascii_case(".git")
        {
            return Err(format!(
                "安全拦截：zip 条目 \"{}\" 禁止写入 .git 目录 ({seg})",
                name
            ));
        }
        safe_dest.push(seg);
    }

    if !safe_dest.starts_with(canonical_target) {
        return Err(format!(
            "安全拦截：zip 条目 \"{}\" 试图写入目标目录之外的位置 {}",
            name,
            safe_dest.display()
        ));
    }

    crate::agent_gate_policy::assert_no_symlink_in_ancestors(canonical_target, &safe_dest)
        .map_err(|e| format!("安全拦截：目标路径包含符号链接或重解析点 ({e})"))?;
    crate::fs_scope::assert_path(&safe_dest, crate::fs_scope::Access::Write)?;

    Ok(Some((safe_dest, is_dir_entry)))
}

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

pub(crate) fn extract_dir_from_zip_with_integrity(
    archive: &mut zip::ZipArchive<fs::File>,
    zip_prefix: &str,
    target_dir: &Path,
    expected_hashes: Option<&BTreeMap<String, String>>,
) -> Result<usize, String> {
    let Some(prepared) =
        prepare_project_staging_from_zip(archive, zip_prefix, target_dir, expected_hashes)?
    else {
        return Ok(0);
    };

    // 阶段 2：暂存校验通过后再事务提交到现役目录，任一落盘异常自动回滚已覆写原件。
    match super::backup_stage::commit_staged_entries_with_rollback(
        &prepared.canonical_target,
        &prepared.staging_backup_root,
        &prepared.staged,
    ) {
        Ok(written) => {
            let _ = fs::remove_dir_all(&prepared.staging_root);
            Ok(written)
        }
        Err((err_msg, preserved_backups)) => {
            let _ = fs::remove_dir_all(prepared.staging_root.join("files"));
            if preserved_backups.is_empty() {
                let _ = fs::remove_dir_all(&prepared.staging_root);
                Err(err_msg)
            } else {
                Err(format!(
                    "{err_msg}（部分回滚备份保留于 {}）",
                    prepared.staging_backup_root.display()
                ))
            }
        }
    }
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

    #[allow(clippy::too_many_arguments)]
    fn pack_project_dir_to_zip(
        zip: &mut ZipWriter<DynWriteSeek<'_>>,
        dir_path: &Path,
        sub_prefix: &str,
        file_count: &mut usize,
        total_bytes: &mut u64,
        warnings: &mut Vec<String>,
        entry_hashes: &mut BTreeMap<String, String>,
        err_label: &str,
    ) -> Result<(), String> {
        add_dir_to_zip_with_hashes(
            zip,
            dir_path,
            sub_prefix,
            file_count,
            total_bytes,
            warnings,
            &BACKUP_CANCEL,
            entry_hashes,
        )
        .map_err(|e| {
            if BACKUP_CANCEL.load(Ordering::SeqCst) {
                "备份已取消".to_string()
            } else {
                format!("{err_label}: {e}")
            }
        })
    }

    let zip_prefix = format!("projects/{}", project.id);

    for candidate in KNOWLEDGE_DIR_CANDIDATES {
        let candidate_path = project_path.join(candidate);
        if candidate_path.is_dir() {
            let sub_prefix = format!("{}/{}", zip_prefix, KNOWLEDGE_ZIP_NAME);
            pack_project_dir_to_zip(
                zip,
                &candidate_path,
                &sub_prefix,
                file_count,
                total_bytes,
                warnings,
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
        if subdir_path.is_dir() {
            let sub_prefix = format!("{}/{}", zip_prefix, subdir);
            pack_project_dir_to_zip(
                zip,
                &subdir_path,
                &sub_prefix,
                file_count,
                total_bytes,
                warnings,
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
        if file_path.is_file() && !crate::agent_gate_policy::is_symlink_or_reparse_point(&file_path)
        {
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

fn commit_global_or_rollback_projects(
    staged_global: Option<super::backup_stage::PreparedGlobalBackup>,
    any_failed: bool,
    committed_journals: &[super::backup_stage::CommittedProjectJournal],
    app_state_dir: &Path,
    on_progress: &dyn Fn(&BackupProgressPayload),
) -> Result<(Option<serde_json::Value>, Option<serde_json::Value>), String> {
    if let (Some(prepared), false) = (staged_global, any_failed) {
        match super::backup_stage::commit_global_backup_data(prepared, app_state_dir, on_progress) {
            Ok(data) => {
                for journal in committed_journals {
                    journal.finalize_cleanup();
                }
                Ok(data)
            }
            Err(global_err) => {
                let mut rollback_preserved: Vec<String> = Vec::new();
                for journal in committed_journals.iter().rev() {
                    if let Err(preserved) = journal.rollback_and_cleanup() {
                        rollback_preserved
                            .extend(preserved.into_iter().map(|p| p.display().to_string()));
                    }
                }
                if rollback_preserved.is_empty() {
                    Err(global_err)
                } else {
                    Err(format!(
                        "{global_err}（项目回滚部分失败，保留备份路径：{}）",
                        rollback_preserved.join(", ")
                    ))
                }
            }
        }
    } else {
        for journal in committed_journals {
            journal.finalize_cleanup();
        }
        Ok((None, None))
    }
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

pub fn do_import_backup<F: Fn(&BackupProgressPayload)>(
    params: ImportParams,
    app_state_dir: &Path,
    on_progress: F,
) -> Result<ImportResult, String> {
    do_import_backup_inner(params, app_state_dir, &on_progress)
}

fn do_import_backup_inner(
    params: ImportParams,
    app_state_dir: &Path,
    on_progress: &dyn Fn(&BackupProgressPayload),
) -> Result<ImportResult, String> {
    let zip_path = Path::new(&params.zip_path);
    assert_path_chain_has_no_symlink(zip_path, "备份归档文件")?;
    assert_path_chain_has_no_symlink(app_state_dir, "应用状态目录")?;
    if let Some(missing) = check_import_zip_present(zip_path)? {
        return Ok(missing);
    }

    on_progress(&BackupProgressPayload {
        operation: "import".into(),
        stage: "preparing".into(),
        current: 0,
        total: 1,
        message: "正在准备导入...".into(),
    });

    // 全局锁序 DAG：T3 (PROJECT_MIGRATE_LOCK) -> T4 (FILE_MUTATION_LOCK)。
    // 本段在解压/写盘期间持 T4，随后显式 `drop(_mutation)` 释放 T4，再调用 `migrate_project_dirs` (T3 -> T4)。
    let _mutation = crate::commands::fs::lock_file_mutations()?;
    let decrypted_guard = super::backup_crypto::prepare_optional_decrypted_path(
        zip_path,
        params.passphrase.as_deref(),
    )?;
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
    let atomic_projects = matches!(params.strategy, ImportStrategy::Full);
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
    let staged_global = if need_global {
        Some(
            super::backup_stage::stage_global_backup_data_with_integrity(
                &mut archive,
                expected_hashes,
            )?,
        )
    } else {
        None
    };

    // ── Phase 1b & 2: Project restore (keep rollback journals alive until global commit succeeds) ──
    let (project_results, extracted_for_migration, committed_journals) = restore_projects_from_zip(
        &mut archive,
        &restore_targets,
        expected_hashes,
        atomic_projects,
        on_progress,
    )?;

    let any_failed = project_results.iter().any(|p| !p.success);

    // ── Phase 3: Commit global app-state; rollback all committed projects if global write fails ──
    let (app_state, local_storage_data) = commit_global_or_rollback_projects(
        staged_global,
        any_failed,
        &committed_journals,
        app_state_dir,
        on_progress,
    )?;

    // 严格遵守全局锁序 T3 (PROJECT_MIGRATE_LOCK) -> T4 (FILE_MUTATION_LOCK)：
    // 必须显式释放 T4 后再调用获取 T3 -> T4 的 `migrate_project_dirs`，杜绝锁序反转死锁。
    drop(_mutation);

    for (target, project_name) in extracted_for_migration {
        // Auto-migrate legacy directory names after extraction.
        if let Err(e) = crate::commands::project::migrate_project_dirs(&target) {
            warnings.push(format!("项目 {} 目录迁移失败: {}", project_name, e));
        }
    }

    on_progress(&BackupProgressPayload {
        operation: "import".into(),
        stage: "done".into(),
        current: 1,
        total: 1,
        message: "导入完成".into(),
    });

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

    Ok(ImportResult {
        success: !any_failed,
        app_state,
        local_storage_data,
        projects: project_results,
        warnings,
        error: None,
    })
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
        let mut invalidate_targets = super::backup_stage::peek_import_target_paths(&params);
        invalidate_backup_project_caches(&app, &invalidate_targets).await;
        let app_clone = app.clone();
        let app_state_path = app_data_dir.join("app-state.json");
        let import_outcome = crate::panic_guard::run_guarded_blocking("import_backup", move || {
            do_import_backup(params, &app_data_dir, move |payload| {
                emit_progress_payload(&app_clone, payload)
            })
        })
        .await;
        if let Ok(ref res) = import_outcome {
            for proj in res.projects.iter().filter(|p| !p.path.trim().is_empty()) {
                if !invalidate_targets.iter().any(|t| t == &proj.path) {
                    invalidate_targets.push(proj.path.clone());
                }
            }
        }
        invalidate_backup_project_caches(&app, &invalidate_targets).await;
        let result = import_outcome?;
        if let Some(ref app_state_json) = result.app_state {
            restore_app_state_via_store(&app, app_state_json, &app_state_path)?;
        }
        Ok(result)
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
