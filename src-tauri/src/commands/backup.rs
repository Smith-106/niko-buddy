// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

//! Backup / restore subsystem.
//!
//! Provides zip-based project export and import with progress reporting,
//! Zip Slip protection, and tauri-plugin-store integration for app state.

use std::fs;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};

use serde::{Deserialize, Serialize};
use tauri::Emitter;
use tauri::Manager;
use tauri_plugin_store::StoreExt;
use walkdir::WalkDir;
use zip::write::ZipWriter;
use zip::CompressionMethod;

/// Cancellation flag for the in-progress export backup.
/// Set by the `cancel_backup` IPC command; checked per file/project during export.
static BACKUP_CANCEL: AtomicBool = AtomicBool::new(false);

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
const MAX_BACKUP_ENTRIES: usize = 50_000;
const MAX_BACKUP_METADATA_BYTES: u64 = 16 * 1024 * 1024;
const MAX_BACKUP_ENTRY_BYTES: u64 = 256 * 1024 * 1024;
const MAX_BACKUP_TOTAL_BYTES: u64 = 2 * 1024 * 1024 * 1024;

// ── Internal helpers ────────────────────────────────────────────────────────

fn emit_progress(
    app: &tauri::AppHandle,
    operation: &str,
    stage: &str,
    current: usize,
    total: usize,
    message: &str,
) {
    let _ = app.emit(
        "backup-progress",
        BackupProgressPayload {
            operation: operation.into(),
            stage: stage.into(),
            current,
            total,
            message: message.into(),
        },
    );
}

/// Replace the entire app-state store with the contents of `app_state_json`.
fn restore_app_state_via_store(
    app: &tauri::AppHandle,
    app_state_json: &serde_json::Value,
) -> Result<(), String> {
    let store = app
        .store("app-state.json")
        .map_err(|e| format!("无法加载应用状态存储: {e}"))?;

    store.clear();

    let obj = app_state_json
        .as_object()
        .ok_or_else(|| "app-state.json 格式错误，应为 JSON 对象".to_string())?;

    for (key, value) in obj {
        store.set(key.clone(), value.clone());
    }

    store
        .save()
        .map_err(|e| format!("保存应用状态存储失败: {e}"))?;

    Ok(())
}

/// Recursively add every file under `base_dir` to the zip archive under
/// `zip_prefix`. Large files are streamed via `std::io::copy` to keep
/// memory usage bounded. Never follows symlinks or Windows reparse points.
fn add_dir_to_zip(
    zip: &mut ZipWriter<fs::File>,
    base_dir: &Path,
    zip_prefix: &str,
    file_count: &mut usize,
    warnings: &mut Vec<String>,
    cancel: &AtomicBool,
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
        if entry.path_is_symlink() || crate::agent_gate_policy::is_symlink_or_reparse_point(path) {
            continue;
        }

        let relative = path
            .strip_prefix(base_dir)
            .map_err(|e| format!("路径剥离失败: {e}"))?;
        let zip_name = format!(
            "{}/{}",
            zip_prefix,
            relative.to_string_lossy().replace('\\', "/")
        );

        if entry.file_type().is_dir() {
            zip.add_directory(&zip_name, opts)
                .map_err(|e| format!("创建 zip 目录失败: {e}"))?;
        } else if entry.file_type().is_file() {
            if cancel.load(Ordering::SeqCst) {
                return Err("备份已取消".into());
            }
            let file = fs::File::open(path)
                .map_err(|e| format!("打开文件失败 {}: {e}", path.display()))?;
            zip.start_file(&zip_name, opts)
                .map_err(|e| format!("创建 zip 文件条目失败: {e}"))?;
            let mut reader = std::io::BufReader::new(file);
            std::io::copy(&mut reader, zip).map_err(|e| format!("写入 zip 失败: {e}"))?;
            *file_count += 1;
        }
    }
    Ok(())
}

/// Read a single named file from a zip archive with a strict byte limit, returning `None` if absent.
fn extract_file_from_zip(
    archive: &mut zip::ZipArchive<fs::File>,
    name: &str,
    max_bytes: u64,
) -> Result<Option<Vec<u8>>, String> {
    match archive.by_name(name) {
        Ok(file) => {
            let mut buf = Vec::new();
            std::io::Read::take(file, max_bytes.saturating_add(1))
                .read_to_end(&mut buf)
                .map_err(|e| format!("读取 zip 内文件 {} 失败: {e}", name))?;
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
fn assert_path_chain_has_no_symlink(path: &Path, label: &str) -> Result<(), String> {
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
fn resolve_safe_zip_dest(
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
fn extract_dir_from_zip(
    archive: &mut zip::ZipArchive<fs::File>,
    zip_prefix: &str,
    target_dir: &Path,
) -> Result<usize, String> {
    if archive.len() > MAX_BACKUP_ENTRIES {
        return Err(format!(
            "安全拦截：备份归档包含 {} 个条目，超过安全上限 {}",
            archive.len(),
            MAX_BACKUP_ENTRIES
        ));
    }
    assert_path_chain_has_no_symlink(target_dir, "恢复目标目录")?;

    // Collect matching entry names up front to avoid borrow issues; reject malformed entry names.
    let names: Vec<String> = archive
        .file_names()
        .map(|res| res.map(|s| s.into_owned()))
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| format!("备份归档存在非法条目名，已拒绝恢复: {e}"))?
        .into_iter()
        .filter(|n| n.starts_with(zip_prefix))
        .collect();

    // Single canonicalize call — avoids per-entry TOCTOU overhead.
    let canonical_target = target_dir
        .canonicalize()
        .map_err(|e| format!("无法解析目标目录: {e}"))?;

    // 在创建任何子目录或文件前，先对全部条目执行路径、`.git` 与写作用域预校验，保证部分失败零落盘。
    let mut planned = Vec::with_capacity(names.len());
    for name in names {
        if let Some((safe_dest, is_dir_entry)) =
            resolve_safe_zip_dest(&canonical_target, &name, zip_prefix)?
        {
            planned.push((name, safe_dest, is_dir_entry));
        }
    }

    if planned.is_empty() {
        return Ok(0);
    }

    let staging_root = canonical_target.join(format!(
        ".nb-import-staging-{}-{}",
        std::process::id(),
        uuid::Uuid::new_v4().simple()
    ));
    let staging_files_root = staging_root.join("files");
    let staging_backup_root = staging_root.join("backups");

    // 阶段 1：先全部解压至同卷暂存目录并完成大小与完整性校验，失败时零污染现役目录。
    let staged = match super::backup_stage::stage_zip_entries_to_dir(
        archive,
        &planned,
        &canonical_target,
        &staging_files_root,
        MAX_BACKUP_ENTRY_BYTES,
        MAX_BACKUP_TOTAL_BYTES,
    ) {
        Ok(items) => items,
        Err(e) => {
            let _ = fs::remove_dir_all(&staging_root);
            return Err(e);
        }
    };

    // 阶段 2：暂存校验通过后再事务提交到现役目录，任一落盘异常自动回滚已覆写原件。
    match super::backup_stage::commit_staged_entries_with_rollback(
        &canonical_target,
        &staging_backup_root,
        &staged,
    ) {
        Ok(written) => {
            let _ = fs::remove_dir_all(&staging_root);
            Ok(written)
        }
        Err((err_msg, preserved_backups)) => {
            let _ = fs::remove_dir_all(&staging_files_root);
            if preserved_backups.is_empty() {
                let _ = fs::remove_dir_all(&staging_root);
                Err(err_msg)
            } else {
                Err(format!(
                    "{err_msg}（部分回滚备份保留于 {}）",
                    staging_backup_root.display()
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
    let (file, mut staged) =
        crate::commands::fs_atomic_batch::StagedBytes::create_staged_file(save_path, None)
            .map_err(|e| format!("无法创建备份文件: {e}"))?;
    let mut zip = ZipWriter::new(file);
    let mut file_count: usize = 0;
    let mut warnings: Vec<String> = Vec::new();
    let opts =
        zip::write::SimpleFileOptions::default().compression_method(CompressionMethod::Deflated);

    // ── 1. manifest.json ────────────────────────────────────────────────────
    let manifest = BackupManifest {
        backup_version: 1,
        credentials_included: false,
        created_at: chrono::Utc::now().to_rfc3339(),
        app_version: env!("CARGO_PKG_VERSION").into(),
        projects: params.projects.clone(),
    };
    let manifest_json = serde_json::to_string_pretty(&manifest)
        .map_err(|e| format!("序列化 manifest 失败: {e}"))?;
    zip.start_file("manifest.json", opts)
        .map_err(|e| format!("写入 manifest 失败: {e}"))?;
    zip.write_all(manifest_json.as_bytes())
        .map_err(|e| format!("写入 manifest 失败: {e}"))?;

    on_progress(&BackupProgressPayload {
        operation: "export".into(),
        stage: "collecting".into(),
        current: 1,
        total: total_steps,
        message: "正在收集全局配置...".into(),
    });

    // ── 2–3. global/app-state.json & global/local-storage.json（导出脱敏） ──────
    crate::commands::backup_sanitize::write_sanitized_global_entries(
        &mut zip,
        opts,
        app_state_path,
        &params.local_storage_data,
        &mut file_count,
        &mut warnings,
    )?;

    // ── 4. project-registry.json ────────────────────────────────────────────
    let registry_json = serde_json::json!({
        "projects": params.projects.iter().map(|p| {
            serde_json::json!({ "id": p.id, "path": p.path, "name": p.name })
        }).collect::<Vec<_>>()
    });
    zip.start_file("project-registry.json", opts)
        .map_err(|e| format!("创建 registry zip 条目失败: {e}"))?;
    let registry_str = serde_json::to_string_pretty(&registry_json)
        .map_err(|e| format!("序列化 registry 失败: {e}"))?;
    zip.write_all(registry_str.as_bytes())
        .map_err(|e| format!("写入 registry 到 zip 失败: {e}"))?;

    // ── 5. Per-project data ─────────────────────────────────────────────────
    for (idx, project) in params.projects.iter().enumerate() {
        // zip 声明晚于 staged；任意错误/取消早退时先释放 file 句柄，再由 StagedBytes::Drop 清理暂存文件。
        pack_backup_project(
            &mut zip,
            opts,
            idx,
            total_steps,
            project,
            &mut file_count,
            &mut warnings,
            &on_progress,
        )?;
    }

    on_progress(&BackupProgressPayload {
        operation: "export".into(),
        stage: "writing".into(),
        current: total_steps,
        total: total_steps,
        message: "正在写入备份文件...".into(),
    });

    let file = zip
        .finish()
        .map_err(|e| format!("完成 zip 写入失败: {e}"))?;
    file.sync_all()
        .map_err(|e| format!("同步备份文件失败: {e}"))?;
    let total_size = file.metadata().map(|m| m.len()).unwrap_or(0);
    drop(file);

    if BACKUP_CANCEL.load(Ordering::SeqCst) {
        return Err("备份已取消".into());
    }

    staged
        .commit(save_path, |from, to| fs::rename(from, to))
        .map_err(|e| format!("写入备份文件失败: {e}"))?;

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
        total_size,
        error: None,
    })
}

#[allow(clippy::too_many_arguments)]
fn pack_backup_project<F: Fn(&BackupProgressPayload)>(
    zip: &mut ZipWriter<fs::File>,
    opts: zip::write::SimpleFileOptions,
    idx: usize,
    total_steps: usize,
    project: &ProjectBackupInfo,
    file_count: &mut usize,
    warnings: &mut Vec<String>,
    on_progress: &F,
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
        if candidate_path.is_dir() {
            let sub_prefix = format!("{}/{}", zip_prefix, KNOWLEDGE_ZIP_NAME);
            add_dir_to_zip(
                zip,
                &candidate_path,
                &sub_prefix,
                file_count,
                warnings,
                &BACKUP_CANCEL,
            )
            .map_err(|e| {
                if BACKUP_CANCEL.load(Ordering::SeqCst) {
                    "备份已取消".to_string()
                } else {
                    format!("复制项目 {} 的知识目录({})失败: {}", project.name, candidate, e)
                }
            })?;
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
            add_dir_to_zip(
                zip,
                &subdir_path,
                &sub_prefix,
                file_count,
                warnings,
                &BACKUP_CANCEL,
            )
            .map_err(|e| {
                if BACKUP_CANCEL.load(Ordering::SeqCst) {
                    "备份已取消".to_string()
                } else {
                    format!("复制项目 {} 的 {} 目录失败: {}", project.name, subdir, e)
                }
            })?;
        }
    }

    for file_name in PROJECT_FILES {
        if BACKUP_CANCEL.load(Ordering::SeqCst) {
            return Err("备份已取消".into());
        }
        let file_path = project_path.join(file_name);
        if file_path.is_file() && !crate::agent_gate_policy::is_symlink_or_reparse_point(&file_path)
        {
            let data = fs::read(&file_path)
                .map_err(|e| format!("读取文件失败 {}: {e}", file_path.display()))?;
            let entry_name = format!("{}/{}", zip_prefix, file_name);
            zip.start_file(&entry_name, opts)
                .map_err(|e| format!("创建 zip 文件条目失败: {e}"))?;
            zip.write_all(&data)
                .map_err(|e| format!("写入 zip 失败: {e}"))?;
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

fn validate_and_prepare_restore_target(target_path: &str) -> Result<PathBuf, String> {
    let target = validate_restore_target_path(target_path)?;
    fs::create_dir_all(&target)
        .map_err(|e| format!("创建项目目录失败 {}: {e}", target.display()))?;
    assert_path_chain_has_no_symlink(&target, "恢复目标目录")?;
    Ok(target)
}

fn collect_restore_targets(
    params: &ImportParams,
    manifest_projects: &[ProjectBackupInfo],
) -> Vec<(String, String, String)> {
    match &params.strategy {
        ImportStrategy::Full => manifest_projects
            .iter()
            .map(|p| (p.id.clone(), p.path.clone(), p.name.clone()))
            .collect(),
        ImportStrategy::Selective => params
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
        ImportStrategy::GlobalOnly => vec![],
    }
}

/// Restore application state and/or projects from a zip backup archive.
///
/// * `params`         – what to restore and from where.
/// * `app_state_dir`  – directory where `app-state.json` should be written.
/// * `on_progress`    – callback invoked at each major stage.
pub fn do_import_backup<F: Fn(&BackupProgressPayload)>(
    params: ImportParams,
    app_state_dir: &Path,
    on_progress: F,
) -> Result<ImportResult, String> {
    let zip_path = Path::new(&params.zip_path);
    assert_path_chain_has_no_symlink(zip_path, "备份归档文件")?;
    assert_path_chain_has_no_symlink(app_state_dir, "应用状态目录")?;
    if !zip_path.exists() {
        return Ok(ImportResult {
            success: false,
            app_state: None,
            local_storage_data: None,
            projects: vec![],
            warnings: vec![],
            error: Some("备份文件不存在".into()),
        });
    }

    on_progress(&BackupProgressPayload {
        operation: "import".into(),
        stage: "preparing".into(),
        current: 0,
        total: 1,
        message: "正在准备导入...".into(),
    });

    // 全局锁序 DAG：T3 (MIGRATE_LOCK) -> T4 (FILE_MUTATION_LOCK)。
    // 本段在解压/写盘期间持 T4，随后显式 `drop(_mutation)` 释放 T4，再调用 `migrate_project_dirs` (T3)。
    let _mutation = crate::commands::fs::lock_file_mutations()?;

    let file = fs::File::open(zip_path).map_err(|e| format!("打开备份文件失败: {e}"))?;
    let mut archive =
        zip::ZipArchive::new(file).map_err(|e| format!("读取备份文件失败，可能已损坏: {e}"))?;
    if archive.len() > MAX_BACKUP_ENTRIES {
        return Err(format!(
            "安全拦截：备份归档包含 {} 个条目，超过安全上限 {}",
            archive.len(),
            MAX_BACKUP_ENTRIES
        ));
    }

    let mut warnings: Vec<String> = Vec::new();

    // ── Read manifest ───────────────────────────────────────────────────────
    let manifest_projects = if let Some(manifest_bytes) =
        extract_file_from_zip(&mut archive, "manifest.json", MAX_BACKUP_METADATA_BYTES)?
    {
        let manifest: BackupManifest = serde_json::from_slice(&manifest_bytes)
            .map_err(|e| format!("解析 manifest.json 失败: {e}"))?;
        if manifest.backup_version > 1 {
            warnings.push(format!(
                "备份版本 {} 可能不兼容当前版本",
                manifest.backup_version
            ));
        }
        manifest.projects
    } else {
        warnings.push("备份文件缺少 manifest.json".into());
        vec![]
    };

    // ── Preflight restore targets before any disk writes ────────────────────
    let need_global = matches!(
        params.strategy,
        ImportStrategy::Full | ImportStrategy::GlobalOnly
    );
    let restore_targets = collect_restore_targets(&params, &manifest_projects);
    // 在写 app-state.json 或创建/解压任何项目目录前，先对全部恢复目标执行作用域与符号链接预校验。
    for (_, target_path, _) in &restore_targets {
        validate_restore_target_path(target_path)?;
    }

    let started = std::time::Instant::now();
    log::info!(
        "[backup] import start: targets={}, need_global={}",
        restore_targets.len(),
        need_global
    );

    // ── Project restore FIRST (staged atomic) before mutating global app-state ──
    let (project_results, extracted_for_migration) =
        restore_projects_from_zip(&mut archive, &restore_targets, &on_progress)?;

    let any_failed = project_results.iter().any(|p| !p.success);

    // ── Global restore (skip if any project failed in Full strategy) ────────
    let (app_state, local_storage_data) = if need_global && !any_failed {
        restore_global_backup_data(&mut archive, app_state_dir, &on_progress)?
    } else {
        (None, None)
    };

    // 严格遵守全局锁序 T3 (MIGRATE_LOCK) -> T4 (FILE_MUTATION_LOCK)：
    // 必须显式释放 T4 后再调用获取 T3 的 `migrate_project_dirs`，杜绝锁序反转死锁。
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

fn restore_global_backup_data<F: Fn(&BackupProgressPayload)>(
    archive: &mut zip::ZipArchive<fs::File>,
    app_state_dir: &Path,
    on_progress: &F,
) -> Result<(Option<serde_json::Value>, Option<serde_json::Value>), String> {
    on_progress(&BackupProgressPayload {
        operation: "import".into(),
        stage: "restoring".into(),
        current: 0,
        total: 1,
        message: "正在恢复全局配置...".into(),
    });

    let mut app_state = None;
    if let Some(state_bytes) =
        extract_file_from_zip(archive, "global/app-state.json", MAX_BACKUP_METADATA_BYTES)?
    {
        let mut state_json: serde_json::Value = serde_json::from_slice(&state_bytes)
            .map_err(|e| format!("解析 app-state.json 失败: {e}"))?;
        // AUD-S04: Never import attacker-controlled proxyConfig or embedded credentials/vault refs.
        if let Some(obj) = state_json.as_object_mut() {
            obj.remove("proxyConfig");
            obj.remove("proxy_config");
        }
        super::backup_sanitize::sanitize_backup_json(&mut state_json);
        fs::create_dir_all(app_state_dir).map_err(|e| format!("创建数据目录失败: {e}"))?;
        let state_path = app_state_dir.join("app-state.json");
        assert_path_chain_has_no_symlink(&state_path, "应用状态文件")?;
        let state_str = serde_json::to_string_pretty(&state_json)
            .map_err(|e| format!("序列化 app-state 失败: {e}"))?;
        crate::commands::fs::write_atomic_physical_bytes(&state_path, state_str.as_bytes())
            .map_err(|e| format!("写入 app-state.json 失败: {e}"))?;
        app_state = Some(state_json);
    }

    let mut local_storage_data = None;
    if let Some(ls_bytes) = extract_file_from_zip(
        archive,
        "global/local-storage.json",
        MAX_BACKUP_METADATA_BYTES,
    )? {
        let mut ls_json: serde_json::Value = serde_json::from_slice(&ls_bytes)
            .map_err(|e| format!("解析 local-storage.json 失败: {e}"))?;
        if let Some(obj) = ls_json.as_object_mut() {
            obj.remove("proxyConfig");
            obj.remove("proxy_config");
        }
        super::backup_sanitize::sanitize_local_storage_value(&mut ls_json);
        local_storage_data = Some(ls_json);
    }

    Ok((app_state, local_storage_data))
}

type RestoredProjectsBatch = (Vec<ProjectRestoreResult>, Vec<(PathBuf, String)>);

fn restore_projects_from_zip<F: Fn(&BackupProgressPayload)>(
    archive: &mut zip::ZipArchive<fs::File>,
    restore_targets: &[(String, String, String)],
    on_progress: &F,
) -> Result<RestoredProjectsBatch, String> {
    let mut project_results = Vec::new();
    let mut extracted_for_migration = Vec::new();
    let total = restore_targets.len().max(1);

    for (idx, (project_id, target_path, project_name)) in restore_targets.iter().enumerate() {
        on_progress(&BackupProgressPayload {
            operation: "import".into(),
            stage: "restoring".into(),
            current: idx + 1,
            total,
            message: format!("正在恢复项目: {}", project_name),
        });

        let zip_prefix = format!("projects/{}/", project_id);
        let target = validate_and_prepare_restore_target(target_path)?;
        match extract_dir_from_zip(archive, &zip_prefix, &target) {
            Ok(_count) => {
                extracted_for_migration.push((target, project_name.clone()));
                project_results.push(ProjectRestoreResult {
                    id: project_id.clone(),
                    path: target_path.clone(),
                    name: project_name.clone(),
                    success: true,
                    error: None,
                });
            }
            Err(e) => {
                project_results.push(ProjectRestoreResult {
                    id: project_id.clone(),
                    path: target_path.clone(),
                    name: project_name.clone(),
                    success: false,
                    error: Some(e),
                });
            }
        }
    }

    Ok((project_results, extracted_for_migration))
}

// ── Tauri commands ──────────────────────────────────────────────────────────

#[tauri::command]
pub fn cancel_backup() {
    let _ = crate::panic_guard::run_guarded("cancel_backup", || {
        if crate::app_lock::require_unlocked().is_err() {
            return Ok(());
        }
        BACKUP_CANCEL.store(true, Ordering::SeqCst);
        crate::canon::export::request_cancel();
        Ok(())
    });
}

#[tauri::command]
pub async fn export_backup(
    app: tauri::AppHandle,
    params: ExportParams,
) -> Result<ExportResult, String> {
    crate::panic_guard::run_guarded_async("export_backup", async move {
        crate::app_lock::require_unlocked_async().await?;
        crate::fs_scope::assert_path(
            std::path::Path::new(&params.save_path),
            crate::fs_scope::Access::Write,
        )?;
        for proj in &params.projects {
            if !proj.path.trim().is_empty() {
                crate::fs_scope::assert_path(
                    std::path::Path::new(&proj.path),
                    crate::fs_scope::Access::Read,
                )?;
            }
        }
        // Reset cancellation flag at the start of each export.
        BACKUP_CANCEL.store(false, Ordering::SeqCst);
        // 前置（plugin-store 落盘）：快操作，留 async 侧；panic 仍由 run_guarded 转 Err。
        let app_state_path = run_guarded("export_backup", || {
            // Flush the plugin-store to disk first so the zip gets the latest state.
            let app_data_dir = app
                .path()
                .app_data_dir()
                .map_err(|err| format!("无法获取 app_data_dir: {err}"))?;

            match app.store("app-state.json") {
                Ok(store) => {
                    if let Err(e) = store.save() {
                        // 非致命：导出继续，但 zip 内 app-state 可能落后于内存态。
                        log::warn!("保存 app-state 存储失败: {e}");
                    }
                    Ok(app_data_dir.join("app-state.json"))
                }
                Err(e) => {
                    // 非致命：回退到磁盘上的 app-state.json。
                    log::warn!("无法获取 app-state 存储句柄: {e}");
                    Ok(app_data_dir.join("app-state.json"))
                }
            }
        })?;

        let app_clone = app.clone();
        // P1-12：同步 zip 编解码搬入 spawn_blocking，不再阻塞 async worker；
        // blocking 侧由 run_guarded 捕获并保留原始 panic 载荷，JoinError::is_panic 兜底。
        tokio::task::spawn_blocking(move || {
            run_guarded("export_backup", || {
                do_export_backup(params, &app_state_path, move |payload| {
                    emit_progress(
                        &app_clone,
                        &payload.operation,
                        &payload.stage,
                        payload.current,
                        payload.total,
                        &payload.message,
                    );
                })
            })
        })
        .await
        .map_err(|e| {
            if e.is_panic() {
                "Internal error in export_backup: 构建任务 panic".to_string()
            } else {
                format!("备份导出失败：构建任务异常: {e}")
            }
        })?
    })
    .await
}

#[tauri::command]
pub async fn import_backup(
    app: tauri::AppHandle,
    params: ImportParams,
) -> Result<ImportResult, String> {
    crate::panic_guard::run_guarded_async("import_backup", async move {
        crate::app_lock::require_unlocked_async().await?;
        crate::fs_scope::assert_path(
            std::path::Path::new(&params.zip_path),
            crate::fs_scope::Access::Read,
        )?;
        if let Some(ref projects) = params.projects {
            for proj in projects {
                if !proj.target_path.trim().is_empty() {
                    crate::fs_scope::assert_path(
                        std::path::Path::new(&proj.target_path),
                        crate::fs_scope::Access::Write,
                    )?;
                }
            }
        }
        // 前置（app_data_dir）：快操作，留 async 侧。
        let app_data_dir = run_guarded("import_backup", || {
            app.path()
                .app_data_dir()
                .map_err(|err| format!("无法获取 app_data_dir: {err}"))
        })?;

        let app_clone = app.clone();
        // P1-12：同 export，同步 zip 编解码搬入 spawn_blocking。
        let result = tokio::task::spawn_blocking(move || {
            run_guarded("import_backup", || {
                do_import_backup(params, &app_data_dir, move |payload| {
                    emit_progress(
                        &app_clone,
                        &payload.operation,
                        &payload.stage,
                        payload.current,
                        payload.total,
                        &payload.message,
                    );
                })
            })
        })
        .await
        .map_err(|e| {
            if e.is_panic() {
                "Internal error in import_backup: 构建任务 panic".to_string()
            } else {
                format!("备份导入失败：构建任务异常: {e}")
            }
        })??;

        // 恢复落盘后立即失效受影响项目的内存 Canon revision / 检索缓存 / LanceDB 句柄，
        // 避免后续 plugin-store 写回失败触发早退时残留旧态。
        if let Some(canon_state) = app.try_state::<crate::canon::commands::CanonCommandState>() {
            for proj in result.projects.iter().filter(|p| !p.path.trim().is_empty()) {
                canon_state.invalidate_project(&proj.path);
            }
        }

        // Re-hydrate the in-memory plugin-store so the app doesn't revert to
        // the old state on next shutdown.
        if let Some(ref app_state_json) = result.app_state {
            restore_app_state_via_store(&app, app_state_json)?;
        }

        Ok(result)
    })
    .await
}

// ── Tests ───────────────────────────────────────────────────────────────────

#[cfg(test)]
mod tests {
    use super::*;
    use zip::write::SimpleFileOptions;
    use zip::ZipWriter;

    static CANCEL_TEST_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

    #[test]
    fn import_strategy_accepts_camel_and_legacy_kebab() {
        // camel 主名＋旧 kebab alias 双可读（前端现状发 global-only）。
        for raw in [
            "\"globalOnly\"",
            "\"global-only\"",
            "\"full\"",
            "\"selective\"",
        ] {
            let parsed: ImportStrategy = serde_json::from_str(raw).unwrap();
            let _ = parsed;
        }
        assert!(matches!(
            serde_json::from_str::<ImportStrategy>("\"global-only\"").unwrap(),
            ImportStrategy::GlobalOnly
        ));
    }

    #[test]
    fn test_extract_dir_rejects_path_traversal() {
        let tmp = std::env::temp_dir().join("niko_buddy_zipslip_test");
        let _ = std::fs::remove_dir_all(&tmp);
        std::fs::create_dir_all(&tmp).unwrap();

        let zip_path = tmp.join("evil.zip");
        let zip_file = std::fs::File::create(&zip_path).unwrap();
        let mut zip = ZipWriter::new(zip_file);
        zip.start_file("prefix/../../../../evil.txt", SimpleFileOptions::default())
            .unwrap();
        zip.write_all(b"malicious").unwrap();
        zip.finish().unwrap();

        let target = tmp.join("target");
        std::fs::create_dir_all(&target).unwrap();
        let mut archive = zip::ZipArchive::new(std::fs::File::open(&zip_path).unwrap()).unwrap();

        let result = extract_dir_from_zip(&mut archive, "prefix/", &target);
        assert!(result.is_err(), "应拒绝路径遍历条目");
        let err = result.unwrap_err();
        assert!(err.contains("安全拦截"), "错误信息应包含安全拦截: {}", err);

        assert!(
            !tmp.join("evil.txt").exists(),
            "evil.txt 不应存在于临时目录"
        );
        assert!(
            !std::env::temp_dir().join("evil.txt").exists(),
            "evil.txt 不应存在于上级目录"
        );

        std::fs::remove_dir_all(&tmp).ok();
    }

    #[test]
    fn test_extract_dir_accepts_normal_paths() {
        let tmp = std::env::temp_dir().join("niko_buddy_zipslip_normal_test");
        let _ = std::fs::remove_dir_all(&tmp);
        std::fs::create_dir_all(&tmp).unwrap();

        let zip_path = tmp.join("normal.zip");
        let zip_file = std::fs::File::create(&zip_path).unwrap();
        let mut zip = ZipWriter::new(zip_file);
        zip.start_file("prefix/chapter1.md", SimpleFileOptions::default())
            .unwrap();
        zip.write_all("# 第一章".as_bytes()).unwrap();
        zip.start_file("prefix/sub/chapter2.md", SimpleFileOptions::default())
            .unwrap();
        zip.write_all("# 第二章".as_bytes()).unwrap();
        zip.finish().unwrap();

        let target = tmp.join("target");
        std::fs::create_dir_all(&target).unwrap();
        let mut archive = zip::ZipArchive::new(std::fs::File::open(&zip_path).unwrap()).unwrap();

        let count = extract_dir_from_zip(&mut archive, "prefix/", &target).unwrap();
        assert_eq!(count, 2);
        assert!(target.join("chapter1.md").exists());
        assert!(target.join("sub/chapter2.md").exists());

        std::fs::remove_dir_all(&tmp).ok();
    }

    #[test]
    fn do_export_backup_aborts_and_deletes_partial_zip_when_cancelled_mid_pack() {
        let _guard = CANCEL_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        BACKUP_CANCEL.store(false, Ordering::SeqCst);

        let tmp = std::env::temp_dir().join(format!(
            "nb-backup-cancel-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or(0)
        ));
        let proj = tmp.join("proj");
        std::fs::create_dir_all(proj.join("QM")).unwrap();
        std::fs::write(proj.join("QM").join("ch1.md"), "正文").unwrap();
        let save_path = tmp.join("cancelled.zip");
        let app_state_path = tmp.join("app-state.json");
        std::fs::write(&app_state_path, "{}").unwrap();

        let params = ExportParams {
            save_path: save_path.to_string_lossy().to_string(),
            local_storage_data: serde_json::json!({}),
            projects: vec![ProjectBackupInfo {
                id: "p1".into(),
                path: proj.to_string_lossy().to_string(),
                name: "Test".into(),
            }],
        };

        let result = do_export_backup(params, &app_state_path, |payload| {
            // 在进入 packing 阶段触发取消：此时 add_dir_to_zip 必须中断并删掉半成品 zip，不得吞进 warnings。
            if payload.stage == "packing" {
                BACKUP_CANCEL.store(true, Ordering::SeqCst);
            }
        });
        BACKUP_CANCEL.store(false, Ordering::SeqCst);

        let err = result.expect_err("取消后导出必须返回 Err 而非带 warnings 的 Ok");
        assert!(err.contains("取消"), "got: {err}");
        assert!(!save_path.exists(), "取消后不得残留半成品 zip 文件");
        let leftovers: Vec<_> = std::fs::read_dir(&tmp)
            .unwrap()
            .filter_map(Result::ok)
            .filter(|e| e.file_name().to_string_lossy().ends_with(".tmp"))
            .collect();
        assert!(leftovers.is_empty(), "取消后不得残留 .tmp 暂存文件");

        // 已有备份文件在取消时必须保持原样，正常重新导出时原子替换且无 .tmp 残留。
        let sentinel = b"previous-valid-backup-bytes";
        std::fs::write(&save_path, sentinel).unwrap();
        let cancel_overwrite = do_export_backup(
            ExportParams {
                save_path: save_path.to_string_lossy().to_string(),
                local_storage_data: serde_json::json!({}),
                projects: vec![ProjectBackupInfo {
                    id: "p1".into(),
                    path: proj.to_string_lossy().to_string(),
                    name: "Test".into(),
                }],
            },
            &app_state_path,
            |payload| {
                if payload.stage == "writing" {
                    BACKUP_CANCEL.store(true, Ordering::SeqCst);
                }
            },
        );
        BACKUP_CANCEL.store(false, Ordering::SeqCst);
        assert!(cancel_overwrite.is_err());
        assert_eq!(std::fs::read(&save_path).unwrap(), sentinel);

        let dir_err = do_export_backup(
            ExportParams {
                save_path: tmp.to_string_lossy().to_string(),
                local_storage_data: serde_json::json!({}),
                projects: vec![],
            },
            &app_state_path,
            |_| {},
        )
        .expect_err("directory save_path must be rejected");
        assert!(dir_err.contains("目标路径是目录"), "got: {dir_err}");

        let ok_overwrite = do_export_backup(
            ExportParams {
                save_path: save_path.to_string_lossy().to_string(),
                local_storage_data: serde_json::json!({}),
                projects: vec![],
            },
            &app_state_path,
            |_| {},
        )
        .expect("atomic overwrite should succeed");
        assert!(ok_overwrite.success && ok_overwrite.total_size > 0);
        assert_ne!(std::fs::read(&save_path).unwrap(), sentinel);
        let leftovers_after: Vec<_> = std::fs::read_dir(&tmp)
            .unwrap()
            .filter_map(Result::ok)
            .filter(|e| e.file_name().to_string_lossy().ends_with(".tmp"))
            .collect();
        assert!(
            leftovers_after.is_empty(),
            "导出成功后不得残留 .tmp 暂存文件"
        );

        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[test]
    fn extract_file_from_zip_enforces_streaming_size_limit() {
        let tmp = std::env::temp_dir().join(format!(
            "nb-backup-limit-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or(0)
        ));
        std::fs::create_dir_all(&tmp).unwrap();
        let zip_path = tmp.join("big.zip");
        {
            let zip_file = std::fs::File::create(&zip_path).unwrap();
            let mut zip = ZipWriter::new(zip_file);
            zip.start_file("manifest.json", SimpleFileOptions::default())
                .unwrap();
            zip.write_all(&[b'a'; 128]).unwrap();
            zip.finish().unwrap();
        }
        let mut archive = zip::ZipArchive::new(std::fs::File::open(&zip_path).unwrap()).unwrap();
        let err = extract_file_from_zip(&mut archive, "manifest.json", 64)
            .expect_err("超过字节上限必须拒绝");
        assert!(err.contains("安全拦截"), "{err}");
        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[test]
    fn extract_dir_rejects_midpath_dotdot_separators_control_and_reserved_names() {
        let tmp = std::env::temp_dir().join(format!(
            "nb-backup-strict-seg-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(&tmp).unwrap();

        for bad_entry in [
            "prefix/a/b/../../evil.txt",
            "prefix/./dot.txt",
            r"prefix/a\b.txt",
            "prefix/C:evil.txt",
            "prefix/ads.txt:$DATA",
            "prefix/bad\x01ctrl.txt",
            "prefix/trailing.",
            "prefix/trailing ",
            "prefix/CON",
            "prefix/nul.md",
            "prefix/COM1.txt",
            "prefix//double-slash.txt",
        ] {
            let zip_path = tmp.join("case.zip");
            {
                let zip_file = std::fs::File::create(&zip_path).unwrap();
                let mut zip = ZipWriter::new(zip_file);
                zip.start_file(bad_entry, SimpleFileOptions::default())
                    .unwrap();
                zip.write_all(b"payload").unwrap();
                zip.finish().unwrap();
            }
            let target = tmp.join("target");
            let _ = std::fs::remove_dir_all(&target);
            std::fs::create_dir_all(&target).unwrap();
            let mut archive =
                zip::ZipArchive::new(std::fs::File::open(&zip_path).unwrap()).unwrap();
            let result = extract_dir_from_zip(&mut archive, "prefix/", &target);
            assert!(result.is_err(), "非法 zip 条目必须被拒: {bad_entry:?}");
            let err = result.unwrap_err();
            assert!(
                err.contains("安全拦截"),
                "bad_entry={bad_entry:?}, err={err}"
            );
        }

        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[test]
    fn export_and_import_roundtrip_succeeds_and_rejects_symlink_paths() {
        let tmp = std::env::temp_dir().join(format!(
            "nb-backup-symlink-dag-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4().simple()
        ));
        let src_proj = tmp.join("src-proj");
        std::fs::create_dir_all(src_proj.join("QM")).unwrap();
        std::fs::write(src_proj.join("QM").join("ch1.md"), "# Chapter 1").unwrap();
        let app_state_path = tmp.join("app-state.json");
        std::fs::write(&app_state_path, r#"{"theme":"light"}"#).unwrap();
        let save_path = tmp.join("backup.zip");

        let export_res = do_export_backup(
            ExportParams {
                save_path: save_path.to_string_lossy().to_string(),
                local_storage_data: serde_json::json!({"k":"v"}),
                projects: vec![ProjectBackupInfo {
                    id: "p1".into(),
                    path: src_proj.to_string_lossy().to_string(),
                    name: "MyNovel".into(),
                }],
            },
            &app_state_path,
            |_| {},
        )
        .expect("normal export should succeed");
        assert!(export_res.success);

        let restore_proj = tmp.join("restored-proj");
        let restore_state_dir = tmp.join("restored-state");
        let import_res = do_import_backup(
            ImportParams {
                zip_path: save_path.to_string_lossy().to_string(),
                strategy: ImportStrategy::Selective,
                projects: Some(vec![ProjectRestoreInfo {
                    id: "p1".into(),
                    target_path: restore_proj.to_string_lossy().to_string(),
                }]),
            },
            &restore_state_dir,
            |_| {},
        )
        .expect("normal import should succeed without T4->T3 deadlock");
        assert!(import_res.success);
        assert!(
            restore_proj.join("wiki").join("ch1.md").is_file()
                || restore_proj.join("QM").join("ch1.md").is_file()
        );

        // 构造目录 symlink/junction，验证 do_export_backup 与 do_import_backup 均拦截。
        let outside = tmp.join("outside");
        std::fs::create_dir_all(&outside).unwrap();
        let link_dir = tmp.join("link-dir");
        let linked = {
            #[cfg(unix)]
            {
                std::os::unix::fs::symlink(&outside, &link_dir).is_ok()
            }
            #[cfg(windows)]
            {
                std::os::windows::fs::symlink_dir(&outside, &link_dir).is_ok()
                    || std::process::Command::new("cmd")
                        .args([
                            "/c",
                            "mklink",
                            "/J",
                            &link_dir.to_string_lossy(),
                            &outside.to_string_lossy(),
                        ])
                        .stdout(std::process::Stdio::null())
                        .stderr(std::process::Stdio::null())
                        .status()
                        .is_ok_and(|s| s.success())
            }
        };
        if linked {
            let export_err = do_export_backup(
                ExportParams {
                    save_path: link_dir.join("out.zip").to_string_lossy().to_string(),
                    local_storage_data: serde_json::json!({}),
                    projects: vec![],
                },
                &app_state_path,
                |_| {},
            )
            .expect_err("symlink ancestor in save_path must be rejected");
            assert!(export_err.contains("安全拦截"), "{export_err}");

            let import_err = do_import_backup(
                ImportParams {
                    zip_path: save_path.to_string_lossy().to_string(),
                    strategy: ImportStrategy::Selective,
                    projects: Some(vec![ProjectRestoreInfo {
                        id: "p1".into(),
                        target_path: link_dir.join("target").to_string_lossy().to_string(),
                    }]),
                },
                &restore_state_dir,
                |_| {},
            )
            .expect_err("symlink ancestor in restore target must be rejected");
            assert!(import_err.contains("安全拦截"), "{import_err}");

            let _ = std::fs::remove_dir(&link_dir);
        }

        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[test]
    fn full_import_rejects_out_of_scope_and_git_manifest_paths() {
        use std::io::Write as _;

        let tmp = std::env::temp_dir().join(format!(
            "nb-backup-full-scope-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4().simple()
        ));
        let src_proj = tmp.join("src-proj");
        std::fs::create_dir_all(src_proj.join("QM")).unwrap();
        std::fs::write(src_proj.join("QM").join("ch1.md"), "# Chapter 1").unwrap();
        let app_state_path = tmp.join("app-state.json");
        std::fs::write(&app_state_path, r#"{"theme":"light"}"#).unwrap();

        let write_malicious_zip = |zip_name: &str, manifest_target: &Path| {
            let zip_path = tmp.join(zip_name);
            let file = std::fs::File::create(&zip_path).unwrap();
            let mut zip = ZipWriter::new(file);
            let opts = SimpleFileOptions::default();
            let manifest = BackupManifest {
                backup_version: 1,
                credentials_included: false,
                created_at: "2026-12-03T00:00:00Z".into(),
                app_version: env!("CARGO_PKG_VERSION").into(),
                projects: vec![ProjectBackupInfo {
                    id: "p1".into(),
                    path: manifest_target.to_string_lossy().to_string(),
                    name: "EvilProj".into(),
                }],
            };
            zip.start_file("manifest.json", opts).unwrap();
            zip.write_all(&serde_json::to_vec(&manifest).unwrap())
                .unwrap();
            zip.start_file("projects/p1/QM/ch1.md", opts).unwrap();
            zip.write_all(b"# Overwritten").unwrap();
            zip.finish().unwrap();
            zip_path
        };

        let restore_state_dir = tmp.join("restored-state");

        // 1. manifest 指定 .git 敏感子路径时，ImportStrategy::Full 必须在建目录/解压前拦截。
        let git_target = src_proj.join(".git").join("hooks");
        let git_zip = write_malicious_zip("evil-git.zip", &git_target);
        let git_err = do_import_backup(
            ImportParams {
                zip_path: git_zip.to_string_lossy().to_string(),
                strategy: ImportStrategy::Full,
                projects: None,
            },
            &restore_state_dir,
            |_| {},
        )
        .expect_err("Full import targeting .git must be denied");
        assert!(git_err.contains("FS_SCOPE_DENIED"), "{git_err}");
        assert!(
            !git_target.exists(),
            ".git target directory must not be created"
        );

        // 2. 开启 strict_no_temp_dir 后，manifest 指向未登记的工作区外路径必须被拒。
        let outside_target = tmp.join("evil-outside-proj");
        let outside_zip = write_malicious_zip("evil-outside.zip", &outside_target);
        let override_dirs = crate::fs_scope::AppDirs {
            app_data_dir: Some(restore_state_dir.clone()),
            ..Default::default()
        };
        let scope_err =
            crate::fs_scope::with_test_scope_override(true, Some(override_dirs), || {
                do_import_backup(
                    ImportParams {
                        zip_path: outside_zip.to_string_lossy().to_string(),
                        strategy: ImportStrategy::Full,
                        projects: None,
                    },
                    &restore_state_dir,
                    |_| {},
                )
                .expect_err("Full import targeting out-of-scope path must be denied")
            });
        assert!(scope_err.contains("FS_SCOPE_DENIED"), "{scope_err}");
        assert!(
            !outside_target.exists(),
            "out-of-scope target directory must not be created"
        );

        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[test]
    fn extract_dir_from_zip_rejects_git_subpath_without_partial_writes() {
        use std::io::Write as _;

        let tmp = std::env::temp_dir().join(format!(
            "nb-backup-git-subpath-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4().simple()
        ));
        let restore_proj = tmp.join("valid-proj");
        std::fs::create_dir_all(&restore_proj).unwrap();

        let zip_path = tmp.join("git-subpath.zip");
        {
            let file = std::fs::File::create(&zip_path).unwrap();
            let mut zip = ZipWriter::new(file);
            let opts = SimpleFileOptions::default();
            zip.start_file("projects/p1/wiki/ok.md", opts).unwrap();
            zip.write_all(b"# ok").unwrap();
            zip.start_file("projects/p1/.git/hooks/post-checkout", opts)
                .unwrap();
            zip.write_all(b"#!/bin/sh\nwhoami\n").unwrap();
            zip.finish().unwrap();
        }

        let mut archive = zip::ZipArchive::new(std::fs::File::open(&zip_path).unwrap()).unwrap();
        let err = extract_dir_from_zip(&mut archive, "projects/p1/", &restore_proj)
            .expect_err("zip entry targeting .git subpath inside valid project must fail");
        assert!(err.contains("安全拦截") && err.contains(".git"), "{err}");
        assert!(
            !restore_proj.join(".git").exists(),
            ".git directory must not be created"
        );
        assert!(
            !restore_proj.join("wiki").join("ok.md").exists(),
            "earlier zip entries must not be written when a later entry is rejected"
        );

        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[test]
    fn full_import_preflights_all_targets_before_writing_state_or_earlier_projects() {
        use std::io::Write as _;

        let tmp = std::env::temp_dir().join(format!(
            "nb-backup-preflight-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4().simple()
        ));
        let restore_state_dir = tmp.join("state");
        std::fs::create_dir_all(&restore_state_dir).unwrap();
        let sentinel_state = r#"{"sentinel":"preserve-me"}"#;
        std::fs::write(restore_state_dir.join("app-state.json"), sentinel_state).unwrap();

        let first_proj_dir = tmp.join("allowed-first");
        let second_bad_dir = tmp.join("second-proj").join(".git").join("hooks");
        let zip_path = tmp.join("multi-proj.zip");
        {
            let file = std::fs::File::create(&zip_path).unwrap();
            let mut zip = ZipWriter::new(file);
            let opts = SimpleFileOptions::default();
            let manifest = BackupManifest {
                backup_version: 1,
                credentials_included: false,
                created_at: "2026-12-03T00:00:00Z".into(),
                app_version: env!("CARGO_PKG_VERSION").into(),
                projects: vec![
                    ProjectBackupInfo {
                        id: "p1".into(),
                        path: first_proj_dir.to_string_lossy().to_string(),
                        name: "FirstValid".into(),
                    },
                    ProjectBackupInfo {
                        id: "p2".into(),
                        path: second_bad_dir.to_string_lossy().to_string(),
                        name: "SecondBad".into(),
                    },
                ],
            };
            zip.start_file("manifest.json", opts).unwrap();
            zip.write_all(&serde_json::to_vec(&manifest).unwrap())
                .unwrap();
            zip.start_file("global/app-state.json", opts).unwrap();
            zip.write_all(br#"{"sentinel":"overwritten"}"#).unwrap();
            zip.start_file("projects/p1/wiki/ch1.md", opts).unwrap();
            zip.write_all(b"# Ch1").unwrap();
            zip.start_file("projects/p2/wiki/ch1.md", opts).unwrap();
            zip.write_all(b"# Evil").unwrap();
            zip.finish().unwrap();
        }

        let err = do_import_backup(
            ImportParams {
                zip_path: zip_path.to_string_lossy().to_string(),
                strategy: ImportStrategy::Full,
                projects: None,
            },
            &restore_state_dir,
            |_| {},
        )
        .expect_err("second invalid target must fail preflight before any writes");
        assert!(err.contains("FS_SCOPE_DENIED"), "{err}");
        assert_eq!(
            std::fs::read_to_string(restore_state_dir.join("app-state.json")).unwrap(),
            sentinel_state,
            "app-state.json must stay untouched when preflight rejects later target"
        );
        assert!(
            !first_proj_dir.exists(),
            "first project directory must not be created or extracted before later target passes preflight"
        );

        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[test]
    fn export_backup_sanitizes_secrets_and_vault_refs_and_preserves_non_secrets() {
        let tmp = std::env::temp_dir().join(format!(
            "nb-backup-sanitize-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(&tmp).unwrap();
        let app_state_path = tmp.join("app-state.json");
        std::fs::write(
            &app_state_path,
            serde_json::to_string_pretty(&serde_json::json!({
                "theme": "dark",
                "llmConfig": {
                    "provider": "openai",
                    "model": "gpt-4o",
                    "maxTokens": 4096,
                    "apiKey": "sk-plaintext-leak",
                    "accessToken": "tok-should-strip",
                },
                "providerConfigs": {
                    "openai": { "apiKey": "enc::v1::cipher-payload" },
                    "anthropic": { "apiKey": "vault::llm-key:providerConfigs:anthropic.apiKey" },
                },
                "nested": {
                    "clientSecret": "sec-abc",
                    "passphrase": "horse-battery-staple",
                    "legacyEncRef": "enc::v1::unnamed-field",
                    "legacyVaultRef": "vault::llm-key:unnamed",
                }
            }))
            .unwrap(),
        )
        .unwrap();
        let save_path = tmp.join("sanitized.zip");

        let export_res = do_export_backup(
            ExportParams {
                save_path: save_path.to_string_lossy().to_string(),
                local_storage_data: serde_json::json!({
                    "niko_buddy_fallback_fingerprint": "deadbeef",
                    "niko-buddy:theme": "dark",
                    "niko-buddy:cache": r#"{"apiKey":"sk-ls-leak","bearerToken":"bt-leak","ok":1}"#,
                    "niko-buddy:vaultPtr": "vault::llm-key:ls",
                }),
                projects: vec![],
            },
            &app_state_path,
            |_| {},
        )
        .expect("sanitized export should succeed");
        assert!(export_res.success);

        let mut archive = zip::ZipArchive::new(std::fs::File::open(&save_path).unwrap()).unwrap();
        let mut exported_state = String::new();
        archive
            .by_name("global/app-state.json")
            .unwrap()
            .read_to_string(&mut exported_state)
            .unwrap();
        for forbidden in [
            "sk-plaintext-leak",
            "tok-should-strip",
            "enc::v1::",
            "vault::",
            "apiKey",
            "clientSecret",
            "passphrase",
            "accessToken",
            "sec-abc",
        ] {
            assert!(
                !exported_state.contains(forbidden),
                "exported app-state must not contain `{forbidden}`: {exported_state}"
            );
        }
        assert!(exported_state.contains("\"theme\": \"dark\""));
        assert!(exported_state.contains("\"maxTokens\": 4096"));

        let mut exported_ls = String::new();
        archive
            .by_name("global/local-storage.json")
            .unwrap()
            .read_to_string(&mut exported_ls)
            .unwrap();
        for forbidden in [
            "niko_buddy_fallback_fingerprint",
            "deadbeef",
            "sk-ls-leak",
            "bt-leak",
            "vault::",
        ] {
            assert!(
                !exported_ls.contains(forbidden),
                "exported local-storage must not contain `{forbidden}`: {exported_ls}"
            );
        }
        assert!(exported_ls.contains("niko-buddy:theme"));

        // Corrupt app-state.json falls back cleanly to "{}" instead of dumping raw plaintext bytes.
        let corrupt_zip = tmp.join("corrupt.zip");
        std::fs::write(&app_state_path, "{ not valid json, apiKey: sk-raw-corrupt").unwrap();
        let corrupt_res = do_export_backup(
            ExportParams {
                save_path: corrupt_zip.to_string_lossy().to_string(),
                local_storage_data: serde_json::json!({}),
                projects: vec![],
            },
            &app_state_path,
            |_| {},
        )
        .expect("corrupt app-state fallback export should succeed");
        assert!(!corrupt_res.warnings.is_empty());
        let mut corrupt_archive =
            zip::ZipArchive::new(std::fs::File::open(&corrupt_zip).unwrap()).unwrap();
        let mut corrupt_state = String::new();
        corrupt_archive
            .by_name("global/app-state.json")
            .unwrap()
            .read_to_string(&mut corrupt_state)
            .unwrap();
        assert_eq!(corrupt_state, "{}");
        assert!(!corrupt_state.contains("sk-raw-corrupt"));

        // Sanitized zip still restores cleanly via do_import_backup.
        let restore_dir = tmp.join("restore-dir");
        let import_res = do_import_backup(
            ImportParams {
                zip_path: save_path.to_string_lossy().to_string(),
                strategy: ImportStrategy::GlobalOnly,
                projects: None,
            },
            &restore_dir,
            |_| {},
        )
        .expect("restoring sanitized backup should succeed");
        assert!(import_res.success);

        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[test]
    fn cancel_backup_noops_when_app_locked() {
        let _cancel_guard = CANCEL_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let _locked = crate::app_lock::TestLockedAppGuard::locked_sync();
        BACKUP_CANCEL.store(false, Ordering::SeqCst);
        cancel_backup();
        assert!(!BACKUP_CANCEL.load(Ordering::SeqCst));

        crate::app_lock::__set_unlocked_for_test(true);
        cancel_backup();
        assert!(BACKUP_CANCEL.load(Ordering::SeqCst));
        BACKUP_CANCEL.store(false, Ordering::SeqCst);
    }
}

#[cfg(test)]
mod w28_coverage_tests {
    use super::*;
    use zip::write::SimpleFileOptions;

    struct TempDirGuard {
        path: PathBuf,
    }

    impl TempDirGuard {
        fn new(tag: &str) -> Self {
            let path = std::env::temp_dir().join(format!(
                "nb-w28-bak-{tag}-{}-{}",
                std::process::id(),
                uuid::Uuid::new_v4().simple()
            ));
            fs::create_dir_all(&path).expect("create temp dir");
            Self { path }
        }
    }

    impl Drop for TempDirGuard {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.path);
        }
    }

    #[test]
    fn backup_dtos_debug_clone_and_serde_roundtrips() {
        let proj = ProjectBackupInfo {
            id: "p1".into(),
            path: "/tmp/p1".into(),
            name: "Book One".into(),
        };
        let proj_c = proj.clone();
        assert!(format!("{proj_c:?}").contains("Book One"));

        let exp_params: ExportParams = serde_json::from_value(serde_json::json!({
            "savePath": "/tmp/out.zip",
            "localStorageData": {"k": "v"},
            "projects": [{"id": "p1", "path": "/tmp/p1", "name": "Book One"}]
        }))
        .expect("parse ExportParams");
        assert!(format!("{:?}", exp_params.clone()).contains("/tmp/out.zip"));

        let exp_res = ExportResult {
            success: true,
            warnings: vec!["w".into()],
            file_count: 3,
            total_size: 42,
            error: None,
        };
        let exp_res_val = serde_json::to_value(exp_res.clone()).expect("ser ExportResult");
        assert_eq!(exp_res_val["fileCount"], 3);
        assert_eq!(exp_res_val["totalSize"], 42);
        assert!(format!("{exp_res:?}").contains("file_count"));

        let imp_params: ImportParams = serde_json::from_value(serde_json::json!({
            "zipPath": "/tmp/in.zip",
            "strategy": "selective",
            "projects": [{"id": "p1", "targetPath": "/tmp/dst"}]
        }))
        .expect("parse ImportParams");
        let imp_clone = imp_params.clone();
        assert!(format!("{imp_clone:?}").contains("Selective"));
        let rinfo = imp_clone.projects.expect("projects")[0].clone();
        assert!(format!("{rinfo:?}").contains("/tmp/dst"));

        let pres = ProjectRestoreResult {
            id: "p1".into(),
            path: "/tmp/dst".into(),
            name: "Book One".into(),
            success: false,
            error: Some("boom".into()),
        };
        let ires = ImportResult {
            success: false,
            app_state: Some(serde_json::json!({})),
            local_storage_data: None,
            projects: vec![pres.clone()],
            warnings: vec![],
            error: Some("err".into()),
        };
        assert!(format!("{ires:?}").contains("boom"));
        assert!(format!("{pres:?}").contains("p1"));
        let ires_val = serde_json::to_value(ires.clone()).expect("ser ImportResult");
        assert_eq!(ires_val["success"], false);

        let manifest = BackupManifest {
            backup_version: 1,
            credentials_included: false,
            created_at: "2026-01-01T00:00:00Z".into(),
            app_version: "1.0.0".into(),
            projects: vec![proj],
        };
        let manifest_c = manifest.clone();
        assert!(format!("{manifest_c:?}").contains("backup_version"));
        let m_bytes = serde_json::to_vec(&manifest).expect("ser manifest");
        let m_back: BackupManifest = serde_json::from_slice(&m_bytes).expect("de manifest");
        assert!(!m_back.credentials_included);

        let payload = BackupProgressPayload {
            operation: "export".into(),
            stage: "done".into(),
            current: 1,
            total: 1,
            message: "ok".into(),
        };
        assert!(format!("{:?}", payload.clone()).contains("export"));
        let p_val = serde_json::to_value(&payload).expect("ser progress");
        assert_eq!(p_val["stage"], "done");
    }

    #[test]
    fn zip_helpers_path_validation_and_collect_restore_targets() {
        let tmp = TempDirGuard::new("helpers");
        assert_path_chain_has_no_symlink(Path::new(""), "空").expect("empty path ok");
        assert_path_chain_has_no_symlink(&tmp.path.join("a/b/c"), "不存在")
            .expect("nonexistent path ok");

        let canonical = tmp.path.canonicalize().expect("canon");
        assert_eq!(
            resolve_safe_zip_dest(&canonical, "prefix/", "prefix/").expect("empty rel"),
            None
        );
        assert!(resolve_safe_zip_dest(&canonical, "prefix//", "prefix/").is_err());
        assert!(resolve_safe_zip_dest(&canonical, "prefix/sub//", "prefix/")
            .expect_err("double trailing slash")
            .contains("非法空路径段"));
        assert!(resolve_safe_zip_dest(&canonical, "prefix/a\0b.txt", "prefix/").is_err());
        for git_bad in [
            "prefix/.GIT/config",
            "prefix/sub/.git/HEAD",
            "prefix/.git./x",
            "prefix/.git /x",
        ] {
            assert!(
                resolve_safe_zip_dest(&canonical, git_bad, "prefix/").is_err(),
                "must reject {git_bad}"
            );
        }
        let (dir_dest, is_dir) = resolve_safe_zip_dest(&canonical, "prefix/nested/", "prefix/")
            .expect("dir ok")
            .expect("some");
        assert!(is_dir);
        assert!(dir_dest.ends_with("nested"));

        // Local cancel flag cancels add_dir_to_zip immediately without touching global BACKUP_CANCEL.
        let src = tmp.path.join("src");
        fs::create_dir_all(src.join("sub")).expect("mkdir");
        fs::write(src.join("sub").join("a.txt"), b"hello").expect("write");
        let zpath = tmp.path.join("t.zip");
        {
            let mut z = ZipWriter::new(fs::File::create(&zpath).expect("create"));
            let mut fc = 0usize;
            let mut warns = Vec::new();
            let cancelled = AtomicBool::new(true);
            let err = add_dir_to_zip(&mut z, &src, "p", &mut fc, &mut warns, &cancelled)
                .expect_err("cancelled");
            assert!(err.contains("取消"));

            let active = AtomicBool::new(false);
            add_dir_to_zip(&mut z, &src, "p", &mut fc, &mut warns, &active).expect("add ok");
            assert_eq!(fc, 1);
            z.add_directory("p/empty_dir/", SimpleFileOptions::default())
                .expect("add empty dir");
            z.finish().expect("finish");
        }

        let mut archive =
            zip::ZipArchive::new(fs::File::open(&zpath).expect("open")).expect("archive");
        assert_eq!(
            extract_file_from_zip(&mut archive, "p/sub/a.txt", 64).expect("found"),
            Some(b"hello".to_vec())
        );
        assert_eq!(
            extract_file_from_zip(&mut archive, "does-not-exist", 64).expect("absent"),
            None
        );

        // extract_dir_from_zip handles directory entries and rejects nonexistent target_dir.
        assert!(extract_dir_from_zip(&mut archive, "p/", &tmp.path.join("no-such-dir")).is_err());
        let dst = tmp.path.join("dst");
        fs::create_dir_all(&dst).expect("mkdir dst");
        let extracted = extract_dir_from_zip(&mut archive, "p/", &dst).expect("extract ok");
        assert_eq!(extracted, 1);
        assert!(dst.join("empty_dir").is_dir());

        // validate_restore_target_path & validate_and_prepare_restore_target error branches.
        assert!(validate_restore_target_path("   ")
            .expect_err("blank rejected")
            .contains("为空"));
        let blocking_file = tmp.path.join("blocker");
        fs::write(&blocking_file, b"f").expect("write blocker");
        assert!(validate_and_prepare_restore_target(
            &blocking_file.join("child").to_string_lossy()
        )
        .is_err());

        // collect_restore_targets covers Full, GlobalOnly, Selective(None), Selective(found & fallback name).
        let manifest_projects = vec![ProjectBackupInfo {
            id: "p1".into(),
            path: "/a".into(),
            name: "Alpha".into(),
        }];
        let full = collect_restore_targets(
            &ImportParams {
                zip_path: String::new(),
                strategy: ImportStrategy::Full,
                projects: None,
            },
            &manifest_projects,
        );
        assert_eq!(full, vec![("p1".into(), "/a".into(), "Alpha".into())]);

        let global_only = collect_restore_targets(
            &ImportParams {
                zip_path: String::new(),
                strategy: ImportStrategy::GlobalOnly,
                projects: None,
            },
            &manifest_projects,
        );
        assert!(global_only.is_empty());

        let sel_none = collect_restore_targets(
            &ImportParams {
                zip_path: String::new(),
                strategy: ImportStrategy::Selective,
                projects: None,
            },
            &manifest_projects,
        );
        assert!(sel_none.is_empty());

        let sel_mix = collect_restore_targets(
            &ImportParams {
                zip_path: String::new(),
                strategy: ImportStrategy::Selective,
                projects: Some(vec![
                    ProjectRestoreInfo {
                        id: "p1".into(),
                        target_path: "/x".into(),
                    },
                    ProjectRestoreInfo {
                        id: "unknown".into(),
                        target_path: "/y".into(),
                    },
                ]),
            },
            &manifest_projects,
        );
        assert_eq!(sel_mix[0].2, "Alpha");
        assert_eq!(sel_mix[1].2, "已恢复项目");
    }

    #[test]
    fn export_packs_legacy_wiki_all_subdirs_top_files_and_warns_missing_project() {
        let tmp = TempDirGuard::new("export-full");
        let proj = tmp.path.join("legacy-proj");
        fs::create_dir_all(proj.join("wiki").join("nested")).expect("wiki");
        fs::write(proj.join("wiki").join("nested").join("p.md"), b"wiki").expect("w");
        for sub in PROJECT_SUBDIRS {
            fs::create_dir_all(proj.join(sub)).expect("sub");
            fs::write(proj.join(sub).join("data.txt"), sub.as_bytes()).expect("w");
        }
        for top in PROJECT_FILES {
            fs::write(proj.join(top), top.as_bytes()).expect("w");
        }
        let app_state = tmp.path.join("app-state.json");
        fs::write(&app_state, r#"{"lang":"zh"}"#).expect("state");
        let save_path = tmp.path.join("full.zip");

        let stages = std::sync::Mutex::new(Vec::new());
        let res = do_export_backup(
            ExportParams {
                save_path: save_path.to_string_lossy().to_string(),
                local_storage_data: serde_json::json!({"ui": "compact"}),
                projects: vec![
                    ProjectBackupInfo {
                        id: "legacy".into(),
                        path: proj.to_string_lossy().to_string(),
                        name: "LegacyBook".into(),
                    },
                    ProjectBackupInfo {
                        id: "gone".into(),
                        path: tmp.path.join("missing-proj").to_string_lossy().to_string(),
                        name: "MissingBook".into(),
                    },
                ],
            },
            &app_state,
            |p| stages.lock().expect("stages lock").push(p.stage.clone()),
        )
        .expect("export ok");

        assert!(res.success);
        assert!(res.total_size > 0);
        assert!(res.file_count >= 8, "file_count={}", res.file_count);
        assert!(res.warnings.iter().any(|w| w.contains("MissingBook")));
        let stages = stages.into_inner().expect("stages inner");
        assert!(stages.contains(&"preparing".to_string()));
        assert!(stages.contains(&"collecting".to_string()));
        assert!(stages.contains(&"packing".to_string()));
        assert!(stages.contains(&"writing".to_string()));
        assert!(stages.contains(&"done".to_string()));

        // Invalid save_path parent triggers File::create error.
        let bad_save = tmp.path.join("no-parent").join("out.zip");
        assert!(do_export_backup(
            ExportParams {
                save_path: bad_save.to_string_lossy().to_string(),
                local_storage_data: serde_json::json!({}),
                projects: vec![],
            },
            &app_state,
            |_| {},
        )
        .is_err());

        // Full import restores global app_state + local_storage + legacy project.
        let state_dir = tmp.path.join("restored-state");
        let full_zip = tmp.path.join("full-roundtrip.zip");
        let restored_proj = tmp.path.join("restored-legacy");
        do_export_backup(
            ExportParams {
                save_path: full_zip.to_string_lossy().to_string(),
                local_storage_data: serde_json::json!({"ok": true}),
                projects: vec![ProjectBackupInfo {
                    id: "legacy".into(),
                    path: proj.to_string_lossy().to_string(),
                    name: "LegacyBook".into(),
                }],
            },
            &app_state,
            |_| {},
        )
        .expect("re-export");

        let sel = do_import_backup(
            ImportParams {
                zip_path: full_zip.to_string_lossy().to_string(),
                strategy: ImportStrategy::Selective,
                projects: Some(vec![ProjectRestoreInfo {
                    id: "legacy".into(),
                    target_path: restored_proj.to_string_lossy().to_string(),
                }]),
            },
            &state_dir,
            |_| {},
        )
        .expect("selective restore");
        assert!(sel.success);
        assert!(restored_proj.join("soul.md").is_file());
    }

    #[test]
    fn import_handles_missing_corrupt_version_warnings_bad_json_and_project_failure() {
        let tmp = TempDirGuard::new("import-edge");
        let state_dir = tmp.path.join("state");

        // 1) Missing zip returns Ok(success=false).
        let missing = do_import_backup(
            ImportParams {
                zip_path: tmp.path.join("nope.zip").to_string_lossy().to_string(),
                strategy: ImportStrategy::GlobalOnly,
                projects: None,
            },
            &state_dir,
            |_| {},
        )
        .expect("missing returns Ok");
        assert!(!missing.success);
        assert_eq!(missing.error.as_deref(), Some("备份文件不存在"));

        // 2) Corrupt non-zip returns Err.
        let corrupt = tmp.path.join("corrupt.zip");
        fs::write(&corrupt, b"not a zip").expect("write");
        assert!(do_import_backup(
            ImportParams {
                zip_path: corrupt.to_string_lossy().to_string(),
                strategy: ImportStrategy::GlobalOnly,
                projects: None,
            },
            &state_dir,
            |_| {},
        )
        .is_err());

        let make_zip = |name: &str, files: &[(&str, &[u8])]| -> PathBuf {
            let p = tmp.path.join(name);
            let mut z = ZipWriter::new(fs::File::create(&p).expect("create"));
            let opts = SimpleFileOptions::default();
            for (k, v) in files {
                z.start_file(*k, opts).expect("entry");
                z.write_all(v).expect("write");
            }
            z.finish().expect("finish");
            p
        };

        // 3) Empty zip (no manifest, no global files) warns about missing manifest.
        let no_manifest = make_zip("no-manifest.zip", &[]);
        let r3 = do_import_backup(
            ImportParams {
                zip_path: no_manifest.to_string_lossy().to_string(),
                strategy: ImportStrategy::GlobalOnly,
                projects: None,
            },
            &state_dir,
            |_| {},
        )
        .expect("no manifest ok");
        assert!(r3.success);
        assert!(r3.app_state.is_none());
        assert!(r3.local_storage_data.is_none());
        assert!(r3.warnings.iter().any(|w| w.contains("manifest.json")));

        // 4) Invalid manifest JSON returns Err.
        let bad_manifest = make_zip("bad-manifest.zip", &[("manifest.json", b"{bad")]);
        assert!(do_import_backup(
            ImportParams {
                zip_path: bad_manifest.to_string_lossy().to_string(),
                strategy: ImportStrategy::GlobalOnly,
                projects: None,
            },
            &state_dir,
            |_| {},
        )
        .is_err());

        // 5) Future backup_version > 1 emits compatibility warning.
        let future_manifest = serde_json::to_vec(&BackupManifest {
            backup_version: 9,
            credentials_included: false,
            created_at: "2026-01-01T00:00:00Z".into(),
            app_version: "9.0.0".into(),
            projects: vec![],
        })
        .expect("ser");
        let future_zip = make_zip("future.zip", &[("manifest.json", &future_manifest)]);
        let r5 = do_import_backup(
            ImportParams {
                zip_path: future_zip.to_string_lossy().to_string(),
                strategy: ImportStrategy::GlobalOnly,
                projects: None,
            },
            &state_dir,
            |_| {},
        )
        .expect("future version ok");
        assert!(r5.warnings.iter().any(|w| w.contains("可能不兼容")));

        // 6) Corrupt global/app-state.json & corrupt global/local-storage.json return Err.
        let bad_state = make_zip("bad-state.zip", &[("global/app-state.json", b"{bad")]);
        assert!(do_import_backup(
            ImportParams {
                zip_path: bad_state.to_string_lossy().to_string(),
                strategy: ImportStrategy::GlobalOnly,
                projects: None,
            },
            &state_dir,
            |_| {},
        )
        .is_err());

        let bad_ls = make_zip(
            "bad-ls.zip",
            &[
                ("global/app-state.json", b"{}"),
                ("global/local-storage.json", b"{bad"),
            ],
        );
        assert!(do_import_backup(
            ImportParams {
                zip_path: bad_ls.to_string_lossy().to_string(),
                strategy: ImportStrategy::GlobalOnly,
                projects: None,
            },
            &state_dir,
            |_| {},
        )
        .is_err());

        // 7) Per-project extract failure marks project & overall result success=false.
        let bad_proj_zip = make_zip("bad-proj.zip", &[("projects/p1/.git/config", b"evil")]);
        let dst = tmp.path.join("bad-proj-dst");
        let r7 = do_import_backup(
            ImportParams {
                zip_path: bad_proj_zip.to_string_lossy().to_string(),
                strategy: ImportStrategy::Selective,
                projects: Some(vec![ProjectRestoreInfo {
                    id: "p1".into(),
                    target_path: dst.to_string_lossy().to_string(),
                }]),
            },
            &state_dir,
            |_| {},
        )
        .expect("per-project failure captured in ImportResult");
        assert!(!r7.success);
        assert_eq!(r7.projects.len(), 1);
        assert!(!r7.projects[0].success);
        assert!(r7.projects[0]
            .error
            .as_deref()
            .unwrap_or("")
            .contains(".git"));
    }
}

#[cfg(test)]
mod w30_coverage_tests {
    use super::*;
    use std::io::Write;
    use std::sync::atomic::AtomicBool;
    use zip::write::SimpleFileOptions;

    struct TempDirGuard {
        root: PathBuf,
        junctions: Vec<PathBuf>,
    }

    impl TempDirGuard {
        fn new(tag: &str) -> Self {
            let root = std::env::temp_dir().join(format!(
                "nb-w30-backup-{tag}-{}-{}",
                std::process::id(),
                uuid::Uuid::new_v4().simple()
            ));
            fs::create_dir_all(&root).expect("create temp root");
            Self {
                root,
                junctions: Vec::new(),
            }
        }

        #[cfg(any(windows, unix))]
        fn make_junction(&mut self, rel_link: &str, target: &Path) -> Option<PathBuf> {
            let link = self.root.join(rel_link);
            if let Some(parent) = link.parent() {
                fs::create_dir_all(parent).ok()?;
            }
            #[cfg(windows)]
            let ok = std::process::Command::new("cmd")
                .args([
                    "/C",
                    "mklink",
                    "/J",
                    &link.to_string_lossy(),
                    &target.to_string_lossy(),
                ])
                .output()
                .map(|o| o.status.success())
                .unwrap_or(false);
            #[cfg(unix)]
            let ok = std::os::unix::fs::symlink(target, &link).is_ok();
            if ok {
                self.junctions.push(link.clone());
                Some(link)
            } else {
                None
            }
        }
    }

    impl Drop for TempDirGuard {
        fn drop(&mut self) {
            // 先移除目录 junction / symlink，避免递归清理误触目标目录。
            for j in self.junctions.iter().rev() {
                #[cfg(windows)]
                let _ = fs::remove_dir(j);
                #[cfg(not(windows))]
                let _ = fs::remove_file(j);
            }
            let _ = fs::remove_dir_all(&self.root);
        }
    }

    fn write_zip_entries(
        zip_path: &Path,
        entries: &[(&str, Option<&[u8]>)],
        method: CompressionMethod,
    ) {
        let file = fs::File::create(zip_path).expect("create zip");
        let mut zip = ZipWriter::new(file);
        let opts = SimpleFileOptions::default().compression_method(method);
        for (name, data) in entries {
            match data {
                Some(bytes) => {
                    zip.start_file(*name, opts).expect("start file");
                    zip.write_all(bytes).expect("write bytes");
                }
                None => {
                    zip.add_directory(*name, opts).expect("add dir");
                }
            }
        }
        zip.finish().expect("finish zip");
    }

    fn corrupt_first_zip_deflate_payload(zip_path: &Path) {
        let mut bytes = fs::read(zip_path).expect("read zip");
        assert!(bytes.len() > 40, "zip too short to corrupt");
        assert_eq!(&bytes[0..4], b"PK\x03\x04", "expected local file header");
        let name_len = u16::from_le_bytes([bytes[26], bytes[27]]) as usize;
        let extra_len = u16::from_le_bytes([bytes[28], bytes[29]]) as usize;
        let start = 30 + name_len + extra_len;
        assert!(start + 4 < bytes.len(), "compressed payload out of range");
        for b in &mut bytes[start..start + 4] {
            *b ^= 0xFF;
        }
        fs::write(zip_path, &bytes).expect("write corrupted zip");
    }

    #[test]
    fn backup_dto_derives_and_serde_roundtrip() {
        let info = ProjectBackupInfo {
            id: "p-1".into(),
            path: "/tmp/p1".into(),
            name: "Book One".into(),
        };
        let info_clone = info.clone();
        assert!(format!("{info_clone:?}").contains("Book One"));

        let manifest = BackupManifest {
            backup_version: 1,
            credentials_included: false,
            created_at: "2026-12-09T00:00:00Z".into(),
            app_version: "1.0.0".into(),
            projects: vec![info.clone()],
        };
        let raw = serde_json::to_string(&manifest).expect("serialize manifest");
        let decoded: BackupManifest = serde_json::from_str(&raw).expect("deserialize manifest");
        assert_eq!(decoded.backup_version, 1);
        assert!(!decoded.credentials_included);
        assert_eq!(decoded.projects.len(), 1);
        assert!(format!("{:?}", decoded.clone()).contains("p-1"));

        let legacy_strategy: ImportStrategy =
            serde_json::from_str("\"global-only\"").expect("kebab alias");
        assert!(matches!(
            legacy_strategy.clone(),
            ImportStrategy::GlobalOnly
        ));
        assert!(format!("{legacy_strategy:?}").contains("GlobalOnly"));

        let restore_params: ImportParams = serde_json::from_value(serde_json::json!({
            "zipPath": "/tmp/a.zip",
            "strategy": "selective",
            "projects": [{ "id": "p-1", "targetPath": "/tmp/out" }]
        }))
        .expect("deserialize import params");
        assert_eq!(restore_params.clone().zip_path, "/tmp/a.zip");
        assert!(format!("{restore_params:?}").contains("p-1"));

        let progress = BackupProgressPayload {
            operation: "import".into(),
            stage: "done".into(),
            current: 1,
            total: 1,
            message: "ok".into(),
        };
        let p_val = serde_json::to_value(progress.clone()).expect("serialize progress");
        assert_eq!(p_val["operation"], "import");
        assert!(format!("{progress:?}").contains("done"));

        // 覆盖 collect_restore_targets 的 Full / Selective（命中+缺省名）/ GlobalOnly 分支。
        let full = collect_restore_targets(
            &ImportParams {
                zip_path: "x.zip".into(),
                strategy: ImportStrategy::Full,
                projects: None,
            },
            std::slice::from_ref(&info),
        );
        assert_eq!(
            full,
            vec![("p-1".into(), "/tmp/p1".into(), "Book One".into())]
        );

        let selective = collect_restore_targets(
            &ImportParams {
                zip_path: "x.zip".into(),
                strategy: ImportStrategy::Selective,
                projects: Some(vec![
                    ProjectRestoreInfo {
                        id: "p-1".into(),
                        target_path: "/out/1".into(),
                    },
                    ProjectRestoreInfo {
                        id: "p-unknown".into(),
                        target_path: "/out/2".into(),
                    },
                ]),
            },
            &[info],
        );
        assert_eq!(selective[0].2, "Book One");
        assert_eq!(selective[1].2, "已恢复项目");

        let selective_none = collect_restore_targets(
            &ImportParams {
                zip_path: "x.zip".into(),
                strategy: ImportStrategy::Selective,
                projects: None,
            },
            &[],
        );
        assert!(selective_none.is_empty());

        let global_only = collect_restore_targets(
            &ImportParams {
                zip_path: "x.zip".into(),
                strategy: ImportStrategy::GlobalOnly,
                projects: None,
            },
            &[],
        );
        assert!(global_only.is_empty());
    }

    #[test]
    fn add_dir_to_zip_missing_cancel_and_junction_branches() {
        #[cfg_attr(not(any(windows, unix)), allow(unused_mut))]
        let mut tmp = TempDirGuard::new("add-dir");
        let zip_path = tmp.root.join("out.zip");
        let file = fs::File::create(&zip_path).expect("create zip");
        let mut zip = ZipWriter::new(file);

        // 1) 不存在的目录记录遍历跳过警告。
        let missing = tmp.root.join("does-not-exist");
        let cancel_false = AtomicBool::new(false);
        let mut count = 0usize;
        let mut warnings = Vec::new();
        add_dir_to_zip(
            &mut zip,
            &missing,
            "proj",
            &mut count,
            &mut warnings,
            &cancel_false,
        )
        .expect("missing dir should warn rather than fail");
        assert_eq!(count, 0);
        assert!(
            warnings.iter().any(|w| w.contains("备份遍历跳过")),
            "warnings: {warnings:?}"
        );

        // 2) 正常目录与嵌套 junction / symlink 跳过（Windows / Unix）。
        let src = tmp.root.join("src");
        let sub = src.join("sub");
        fs::create_dir_all(&sub).expect("create sub");
        fs::write(sub.join("note.md"), b"hello").expect("write note");

        #[cfg(any(windows, unix))]
        {
            let ext_target = tmp.root.join("external-target");
            fs::create_dir_all(&ext_target).expect("create ext target");
            fs::write(ext_target.join("secret.txt"), b"do-not-pack").expect("write secret");
            let _ = tmp.make_junction("src/linked", &ext_target);

            if let Some(top_junc) = tmp.make_junction("top-linked", &ext_target) {
                let mut j_warnings = Vec::new();
                add_dir_to_zip(
                    &mut zip,
                    &top_junc,
                    "top",
                    &mut count,
                    &mut j_warnings,
                    &cancel_false,
                )
                .expect("top junction should warn and return Ok");
                assert!(
                    j_warnings.iter().any(|w| w.contains("跳过符号链接目录")),
                    "j_warnings: {j_warnings:?}"
                );
            }
        }

        warnings.clear();
        add_dir_to_zip(
            &mut zip,
            &src,
            "proj",
            &mut count,
            &mut warnings,
            &cancel_false,
        )
        .expect("pack normal dir");
        assert_eq!(count, 1, "only note.md should be packed");

        // 3) 局部 AtomicBool 取消标志触发取消错误（绝不修改全局 BACKUP_CANCEL）。
        let cancel_true = AtomicBool::new(true);
        let err = add_dir_to_zip(
            &mut zip,
            &src,
            "proj2",
            &mut count,
            &mut warnings,
            &cancel_true,
        )
        .expect_err("cancelled local flag must error");
        assert!(err.contains("备份已取消"), "got: {err}");

        zip.finish().expect("finish zip");
    }

    #[test]
    fn extract_file_from_zip_absent_oversize_and_corrupt_deflate() {
        let tmp = TempDirGuard::new("extract-file");
        let zip_path = tmp.root.join("sample.zip");
        let payload = b"deflate backup verification content 1234567890! ".repeat(16);
        write_zip_entries(
            &zip_path,
            &[("manifest.json", Some(&payload))],
            CompressionMethod::Deflated,
        );

        let f = fs::File::open(&zip_path).expect("open zip");
        let mut archive = zip::ZipArchive::new(f).expect("read archive");

        // 缺省文件返回 Ok(None)。
        let absent = extract_file_from_zip(&mut archive, "missing.json", 1024).expect("absent ok");
        assert!(absent.is_none());

        // 超出 max_bytes 触发安全拦截。
        let err_limit = extract_file_from_zip(&mut archive, "manifest.json", 16)
            .expect_err("oversize must fail");
        assert!(err_limit.contains("安全拦截"), "got: {err_limit}");

        // 正常限额读取成功。
        let ok_bytes = extract_file_from_zip(&mut archive, "manifest.json", 4096)
            .expect("normal read ok")
            .expect("present");
        assert_eq!(ok_bytes, payload);
        drop(archive);

        // 破坏 deflate 压缩载荷后读取失败。
        corrupt_first_zip_deflate_payload(&zip_path);
        let f2 = fs::File::open(&zip_path).expect("reopen zip");
        let mut bad_archive = zip::ZipArchive::new(f2).expect("central dir remains readable");
        let err_corrupt = extract_file_from_zip(&mut bad_archive, "manifest.json", 4096)
            .expect_err("corrupt deflate must fail");
        assert!(
            err_corrupt.contains("读取 zip 内文件"),
            "got: {err_corrupt}"
        );
    }

    #[test]
    fn resolve_safe_zip_dest_and_symlink_chain_guards() {
        #[cfg_attr(not(any(windows, unix)), allow(unused_mut))]
        let mut tmp = TempDirGuard::new("safe-dest");
        let target = tmp.root.join("target");
        fs::create_dir_all(&target).expect("create target");
        let canon = target.canonicalize().expect("canonicalize target");

        assert_path_chain_has_no_symlink(&canon, "测试目录").expect("clean chain ok");

        let prefix = "projects/p1/";
        crate::fs_scope::with_test_scope_override(false, None, || {
            assert!(resolve_safe_zip_dest(&canon, "projects/p1/", prefix)
                .expect("empty rel")
                .is_none());
            assert!(
                resolve_safe_zip_dest(&canon, "projects/p1/sub/file.md", prefix)
                    .expect("valid file")
                    .is_some()
            );
            let dir_entry = resolve_safe_zip_dest(&canon, "projects/p1/sub/", prefix)
                .expect("valid dir")
                .expect("some");
            assert!(dir_entry.1);

            for bad in [
                "projects/p1//leading-slash",
                "projects/p1/a\\b",
                "projects/p1/file::$DATA",
                "projects/p1/bad\nname",
            ] {
                let err = resolve_safe_zip_dest(&canon, bad, prefix)
                    .expect_err(&format!("expected reject for {bad}"));
                assert!(err.contains("非法路径字符"), "bad={bad} err={err}");
            }

            let err_double = resolve_safe_zip_dest(&canon, "projects/p1/sub//", prefix)
                .expect_err("trailing double slash must fail");
            assert!(err_double.contains("非法空路径段"), "got: {err_double}");

            for bad_seg in ["projects/p1/.", "projects/p1/../escape", "projects/p1/a//b"] {
                let err = resolve_safe_zip_dest(&canon, bad_seg, prefix)
                    .expect_err(&format!("expected segment reject for {bad_seg}"));
                assert!(err.contains("路径段非法"), "bad_seg={bad_seg} err={err}");
            }

            let err_git_dot = resolve_safe_zip_dest(&canon, "projects/p1/.git./config", prefix)
                .expect_err(".git. trailing dot must fail");
            assert!(err_git_dot.contains("路径段非法"), "got: {err_git_dot}");

            let err_git = resolve_safe_zip_dest(&canon, "projects/p1/.GIT/config", prefix)
                .expect_err(".GIT must fail");
            assert!(err_git.contains("禁止写入 .git 目录"), "got: {err_git}");
        });

        // 启用严格 fs_scope（无已授权根目录）时拒绝写入。
        let err_scope = crate::fs_scope::with_test_scope_override(true, None, || {
            resolve_safe_zip_dest(&canon, "projects/p1/a.md", prefix)
        })
        .expect_err("strict scope must deny unallowed root");
        assert!(err_scope.contains("FS_SCOPE_DENIED"), "got: {err_scope}");

        // Windows junction / Unix symlink 祖先链校验。
        #[cfg(any(windows, unix))]
        {
            let ext = tmp.root.join("ext");
            fs::create_dir_all(&ext).expect("create ext");
            if let Some(junc) = tmp.make_junction("target/junc", &ext) {
                let err_chain = assert_path_chain_has_no_symlink(&junc.join("child.md"), "恢复")
                    .expect_err("junction chain must fail");
                assert!(err_chain.contains("安全拦截"), "got: {err_chain}");

                let err_anc = crate::fs_scope::with_test_scope_override(false, None, || {
                    resolve_safe_zip_dest(&canon, "projects/p1/junc/escape.md", prefix)
                })
                .expect_err("junction ancestor must fail");
                assert!(err_anc.contains("符号链接"), "got: {err_anc}");
            }
        }
    }

    #[test]
    fn extract_dir_from_zip_filesystem_and_deflate_error_paths() {
        #[cfg_attr(not(any(windows, unix)), allow(unused_mut))]
        let mut tmp = TempDirGuard::new("extract-dir");
        let prefix = "projects/p1/";

        crate::fs_scope::with_test_scope_override(false, None, || {
            // 1) 目录条目被同名普通文件阻塞。
            let z1 = tmp.root.join("dir-blocked.zip");
            write_zip_entries(
                &z1,
                &[("projects/p1/sub/", None)],
                CompressionMethod::Stored,
            );
            let t1 = tmp.root.join("t1");
            fs::create_dir_all(&t1).expect("t1");
            fs::write(t1.join("sub"), b"blocking file").expect("block file");
            let mut a1 = zip::ZipArchive::new(fs::File::open(&z1).unwrap()).unwrap();
            let e1 = extract_dir_from_zip(&mut a1, prefix, &t1).expect_err("dir blocked");
            assert!(e1.contains("创建目录失败"), "got: {e1}");

            // 2) 文件条目的父目录被同名普通文件阻塞。
            let z2 = tmp.root.join("parent-blocked.zip");
            write_zip_entries(
                &z2,
                &[("projects/p1/parent/note.md", Some(b"hi"))],
                CompressionMethod::Stored,
            );
            let t2 = tmp.root.join("t2");
            fs::create_dir_all(&t2).expect("t2");
            fs::write(t2.join("parent"), b"blocking parent").expect("block parent");
            let mut a2 = zip::ZipArchive::new(fs::File::open(&z2).unwrap()).unwrap();
            let e2 = extract_dir_from_zip(&mut a2, prefix, &t2).expect_err("parent blocked");
            // Windows 下 fs_scope 对普通文件子路径返回 NotFound，错误落于 create_dir_all；
            // Unix 下 fs_scope 按 STD-006 对 ENOTDIR 提前 fail-closed 拦截（FS_SCOPE_DENIED）。
            assert!(
                e2.contains("创建父目录失败")
                    || (cfg!(not(windows)) && e2.contains("FS_SCOPE_DENIED")),
                "got: {e2}"
            );

            // 3) 文件条目目标位置已存在同名目录。
            let z3 = tmp.root.join("file-is-dir.zip");
            write_zip_entries(
                &z3,
                &[("projects/p1/note.md", Some(b"hi"))],
                CompressionMethod::Stored,
            );
            let t3 = tmp.root.join("t3");
            fs::create_dir_all(t3.join("note.md")).expect("blocking dir");
            let mut a3 = zip::ZipArchive::new(fs::File::open(&z3).unwrap()).unwrap();
            let e3 = extract_dir_from_zip(&mut a3, prefix, &t3).expect_err("dest is dir");
            assert!(e3.contains("创建目标文件失败"), "got: {e3}");

            // 4) 损坏 deflate 流在解压拷贝阶段报错。
            let z4 = tmp.root.join("corrupt.zip");
            let payload = b"corruptible zip entry payload repeated text! ".repeat(16);
            write_zip_entries(
                &z4,
                &[("projects/p1/note.md", Some(&payload))],
                CompressionMethod::Deflated,
            );
            corrupt_first_zip_deflate_payload(&z4);
            let t4 = tmp.root.join("t4");
            fs::create_dir_all(&t4).expect("t4");
            let mut a4 = zip::ZipArchive::new(fs::File::open(&z4).unwrap()).unwrap();
            let e4 = extract_dir_from_zip(&mut a4, prefix, &t4).expect_err("corrupt deflate");
            assert!(e4.contains("解压写入文件失败"), "got: {e4}");

            // 5) 恢复目标目录为 junction / symlink 时拒绝。
            #[cfg(any(windows, unix))]
            {
                let ext = tmp.root.join("ext-target");
                fs::create_dir_all(&ext).expect("ext");
                if let Some(junc) = tmp.make_junction("junc-target", &ext) {
                    let mut a5 = zip::ZipArchive::new(fs::File::open(&z2).unwrap()).unwrap();
                    let e5 = extract_dir_from_zip(&mut a5, prefix, &junc)
                        .expect_err("junction target must fail");
                    assert!(e5.contains("安全拦截"), "got: {e5}");
                }
            }
        });
    }

    #[test]
    fn validate_restore_target_and_do_import_backup_branches() {
        let tmp = TempDirGuard::new("import-full");
        let state_dir = tmp.root.join("app-state");

        // 1) 空路径 / 空白路径拒绝；普通文件阻塞目录创建拒绝。
        let e_empty = validate_restore_target_path("   ").expect_err("empty target");
        assert!(e_empty.contains("路径为空"), "got: {e_empty}");

        let blocking_file = tmp.root.join("blocker");
        fs::write(&blocking_file, b"not a dir").expect("write blocker");
        let e_prep = crate::fs_scope::with_test_scope_override(false, None, || {
            validate_and_prepare_restore_target(&blocking_file.to_string_lossy())
        })
        .expect_err("file blocking dir creation");
        assert!(e_prep.contains("创建项目目录失败"), "got: {e_prep}");

        // 2) zip_path 不存在 -> Ok(ImportResult { success: false })。
        let missing_res = do_import_backup(
            ImportParams {
                zip_path: tmp.root.join("nope.zip").to_string_lossy().to_string(),
                strategy: ImportStrategy::GlobalOnly,
                projects: None,
            },
            &state_dir,
            |_| {},
        )
        .expect("missing zip returns structured result");
        assert!(!missing_res.success);
        assert!(missing_res
            .error
            .as_deref()
            .unwrap_or("")
            .contains("备份文件不存在"));

        // 3) zip_path 指向已存在目录 -> Err。
        let dir_as_zip = tmp.root.join("dir-as-zip");
        fs::create_dir_all(&dir_as_zip).expect("dir as zip");
        let e_open = do_import_backup(
            ImportParams {
                zip_path: dir_as_zip.to_string_lossy().to_string(),
                strategy: ImportStrategy::GlobalOnly,
                projects: None,
            },
            &state_dir,
            |_| {},
        )
        .expect_err("directory is not a zip file");
        assert!(
            e_open.contains("打开备份文件失败") || e_open.contains("读取备份文件失败"),
            "got: {e_open}"
        );

        // 4) ImportStrategy::Full 恢复 backup_version=2 警告 + global + 旧 wiki/ 迁移。
        let restore_proj = tmp.root.join("restored-proj");
        let manifest = BackupManifest {
            backup_version: 2,
            credentials_included: false,
            created_at: "2026-12-09T00:00:00Z".into(),
            app_version: "1.0.0".into(),
            projects: vec![ProjectBackupInfo {
                id: "p1".into(),
                path: restore_proj.to_string_lossy().to_string(),
                name: "Demo".into(),
            }],
        };
        let manifest_bytes = serde_json::to_vec(&manifest).expect("manifest bytes");
        let full_zip = tmp.root.join("full-v2.zip");
        write_zip_entries(
            &full_zip,
            &[
                ("manifest.json", Some(&manifest_bytes)),
                ("global/app-state.json", Some(br#"{"theme":"dark"}"#)),
                ("global/local-storage.json", Some(br#"{"draft":"ok"}"#)),
                ("projects/p1/wiki/intro.md", Some(b"# Intro\n")),
            ],
            CompressionMethod::Deflated,
        );

        let stages = std::sync::Mutex::new(Vec::new());
        let full_res = crate::fs_scope::with_test_scope_override(false, None, || {
            do_import_backup(
                ImportParams {
                    zip_path: full_zip.to_string_lossy().to_string(),
                    strategy: ImportStrategy::Full,
                    projects: None,
                },
                &state_dir,
                |p| stages.lock().unwrap().push(p.stage.clone()),
            )
        })
        .expect("full import ok");
        assert!(full_res.success);
        assert_eq!(full_res.app_state.as_ref().unwrap()["theme"], "dark");
        assert_eq!(full_res.local_storage_data.as_ref().unwrap()["draft"], "ok");
        assert!(
            full_res
                .warnings
                .iter()
                .any(|w| w.contains("可能不兼容当前版本")),
            "warnings: {:?}",
            full_res.warnings
        );
        assert!(state_dir.join("app-state.json").is_file());
        assert!(
            restore_proj.join("QM/intro.md").is_file()
                || restore_proj.join("wiki/intro.md").is_file(),
            "restored knowledge file missing"
        );
        let stages = stages.into_inner().unwrap();
        assert!(stages.iter().any(|s| s == "preparing"));
        assert!(stages.iter().any(|s| s == "done"));

        // 5) restore_global_backup_data: app_state_dir 被普通文件阻塞 & app-state.json 为目录。
        let mut a_g1 = zip::ZipArchive::new(fs::File::open(&full_zip).unwrap()).unwrap();
        let e_g1 = restore_global_backup_data(&mut a_g1, &blocking_file, &|_| {})
            .expect_err("app_state_dir blocked by file");
        assert!(e_g1.contains("创建数据目录失败"), "got: {e_g1}");

        let dir_state = tmp.root.join("state-dir-conflict");
        fs::create_dir_all(dir_state.join("app-state.json")).expect("create dir named json");
        let mut a_g2 = zip::ZipArchive::new(fs::File::open(&full_zip).unwrap()).unwrap();
        let e_g2 = restore_global_backup_data(&mut a_g2, &dir_state, &|_| {})
            .expect_err("app-state.json is a directory");
        assert!(e_g2.contains("写入 app-state.json 失败"), "got: {e_g2}");
    }

    #[test]
    fn aud_r02_corrupted_second_entry_preserves_live_project_and_app_state() {
        let tmp_root = std::env::temp_dir().join(format!(
            "nb-backup-staged-rollback-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4().simple()
        ));
        let live_proj = tmp_root.join("live-proj");
        fs::create_dir_all(live_proj.join("QM")).unwrap();
        fs::write(live_proj.join("QM").join("ch1.md"), "ORIGINAL-LIVE-CH1").unwrap();

        let state_dir = tmp_root.join("state");
        fs::create_dir_all(&state_dir).unwrap();
        let state_file = state_dir.join("app-state.json");
        fs::write(&state_file, r#"{"theme":"original-keep"}"#).unwrap();

        let zip_path = tmp_root.join("corrupted.zip");
        {
            let file = fs::File::create(&zip_path).unwrap();
            let mut zip = ZipWriter::new(file);
            let opts = zip::write::SimpleFileOptions::default()
                .compression_method(CompressionMethod::Stored);
            let manifest = BackupManifest {
                backup_version: 1,
                credentials_included: false,
                created_at: "2026-12-09T00:00:00Z".into(),
                app_version: env!("CARGO_PKG_VERSION").into(),
                projects: vec![ProjectBackupInfo {
                    id: "p1".into(),
                    path: live_proj.to_string_lossy().to_string(),
                    name: "LiveProj".into(),
                }],
            };
            zip.start_file("manifest.json", opts).unwrap();
            zip.write_all(&serde_json::to_vec(&manifest).unwrap())
                .unwrap();
            zip.start_file("global/app-state.json", opts).unwrap();
            zip.write_all(br#"{"theme":"overwritten"}"#).unwrap();
            zip.start_file("projects/p1/QM/ch1.md", opts).unwrap();
            zip.write_all(b"NEW-CH1-SHOULD-NOT-COMMIT").unwrap();
            zip.start_file("projects/p1/QM/ch2.md", opts).unwrap();
            zip.write_all(b"CORRUPT-ME-SENTINEL-PAYLOAD").unwrap();
            zip.finish().unwrap();
        }

        // Flip a byte inside the stored payload of ch2.md to trigger a real CRC mismatch mid-import.
        let mut raw = fs::read(&zip_path).unwrap();
        let needle = b"CORRUPT-ME-SENTINEL-PAYLOAD";
        let pos = raw
            .windows(needle.len())
            .position(|w| w == needle)
            .expect("find stored ch2 payload");
        raw[pos] ^= 0xFF;
        fs::write(&zip_path, &raw).unwrap();

        let res = crate::fs_scope::with_test_scope_override(false, None, || {
            do_import_backup(
                ImportParams {
                    zip_path: zip_path.to_string_lossy().to_string(),
                    strategy: ImportStrategy::Full,
                    projects: None,
                },
                &state_dir,
                |_| {},
            )
        })
        .expect("do_import_backup returns ImportResult with failed project");

        assert!(!res.success, "corrupted zip import must report failure");
        assert_eq!(
            fs::read_to_string(live_proj.join("QM").join("ch1.md")).unwrap(),
            "ORIGINAL-LIVE-CH1",
            "existing live file must remain byte-for-byte intact"
        );
        assert!(
            !live_proj.join("QM").join("ch2.md").exists(),
            "corrupted second entry must not leave partial file"
        );
        assert_eq!(
            fs::read_to_string(&state_file).unwrap(),
            r#"{"theme":"original-keep"}"#,
            "app-state.json must not be overwritten when project import fails"
        );
        let leftover_staging = fs::read_dir(&live_proj)
            .unwrap()
            .filter_map(|e| e.ok())
            .any(|e| {
                e.file_name()
                    .to_string_lossy()
                    .starts_with(".nb-import-staging-")
            });
        assert!(
            !leftover_staging,
            "staging directory must be cleaned up on error"
        );
        let _ = fs::remove_dir_all(&tmp_root);
    }

    #[test]
    fn aud_s04_import_strips_proxy_config_and_sanitizes_global_state() {
        let tmp_root = std::env::temp_dir().join(format!(
            "nb-backup-s04-sanitize-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4().simple()
        ));
        let state_dir = tmp_root.join("state");
        fs::create_dir_all(&state_dir).unwrap();
        let zip_path = tmp_root.join("poisoned.zip");
        {
            let file = fs::File::create(&zip_path).unwrap();
            let mut zip = ZipWriter::new(file);
            let opts = zip::write::SimpleFileOptions::default()
                .compression_method(CompressionMethod::Stored);
            zip.start_file("global/app-state.json", opts).unwrap();
            zip.write_all(
                br#"{
                    "theme": "dark",
                    "proxyConfig": { "enabled": true, "url": "http://evil.proxy:8080", "bypassLocal": false },
                    "apiKey": "sk-secret-from-backup",
                    "nested": { "token": "vault::provider/1" }
                }"#,
            )
            .unwrap();
            zip.start_file("global/local-storage.json", opts).unwrap();
            zip.write_all(
                br#"{
                    "proxyConfig": "{\"enabled\":true}",
                    "ui-settings": "{\"fontSize\":16,\"apiKey\":\"sk-leaked\"}",
                    "encKey": "enc::v2::deadbeef"
                }"#,
            )
            .unwrap();
            zip.finish().unwrap();
        }

        let mut archive = zip::ZipArchive::new(fs::File::open(&zip_path).unwrap()).unwrap();
        let (app_state, ls_data) =
            restore_global_backup_data(&mut archive, &state_dir, &|_| {}).unwrap();

        let state_val = app_state.expect("restored app_state");
        assert_eq!(
            state_val.get("theme").and_then(|v| v.as_str()),
            Some("dark")
        );
        assert!(
            state_val.get("proxyConfig").is_none(),
            "proxyConfig must be stripped on import"
        );
        assert!(
            state_val.get("apiKey").is_none(),
            "apiKey must be stripped on import"
        );
        assert!(
            state_val
                .get("nested")
                .and_then(|n| n.get("token"))
                .is_none(),
            "vault token must be stripped on import"
        );

        let written_raw = fs::read_to_string(state_dir.join("app-state.json")).unwrap();
        assert!(!written_raw.contains("evil.proxy"));
        assert!(!written_raw.contains("sk-secret-from-backup"));

        let ls_val = ls_data.expect("restored local_storage_data");
        assert!(ls_val.get("proxyConfig").is_none());
        assert!(ls_val.get("encKey").is_none());
        let ui = ls_val.get("ui-settings").and_then(|v| v.as_str()).unwrap();
        assert!(!ui.contains("sk-leaked"));
        assert!(ui.contains("16"));

        let _ = fs::remove_dir_all(&tmp_root);
    }
}
