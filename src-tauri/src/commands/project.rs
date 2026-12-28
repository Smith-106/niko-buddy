// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Niko Buddy Contributors

//! Project management IPC commands.
//!
//! Handles project creation, opening, folder navigation, and legacy directory
//! migration for the Niko Buddy / Niko Buddy desktop application.

use std::fs;
use std::path::{Path, PathBuf};

use chrono::{Local, SecondsFormat, Utc};
use tauri::AppHandle;
use tauri_plugin_opener::OpenerExt;

use crate::commands::fs::resolve_project_storage_path;
use crate::err_ctx::ResultCtxExt;
use crate::panic_guard::{run_guarded_async, run_guarded_blocking};
use crate::types::wiki::WikiProject;

// ── Directory name constants ────────────────────────────────────────────────

pub use super::project_migrate::migrate_project_dirs;
#[cfg(test)]
use super::project_migrate::{
    merge_legacy_into_target, migrate_project_dirs_conflicts, migrate_project_dirs_dry_run,
    rollback_merges, rollback_renames, MergeRecord, MigrationAction, LEGACY_CONFLICTS_DIR,
    LEGACY_META_DIR, LEGACY_QMAI_DIR, META_DIR,
};
use super::project_migrate::{reject_if_symlink_or_reparse, KNOWLEDGE_DIR, LEGACY_KNOWLEDGE_DIR};

// ── Tauri commands ──────────────────────────────────────────────────────────

#[tauri::command]
pub async fn create_project<R: tauri::Runtime>(
    app: AppHandle<R>,
    name: String,
    path: String,
) -> Result<WikiProject, String> {
    run_guarded_async("create_project", async move {
        crate::app_lock::require_unlocked_async().await?;
        run_guarded_blocking("create_project", move || {
            create_project_with_optional_app(Some(&app), name, path)
        })
        .await
    })
    .await
}

#[tauri::command]
pub async fn open_project<R: tauri::Runtime>(
    app: AppHandle<R>,
    path: String,
) -> Result<WikiProject, String> {
    run_guarded_async("open_project", async move {
        crate::app_lock::require_unlocked_async().await?;
        run_guarded_blocking("open_project", move || open_project_impl(&app, &path)).await
    })
    .await
}

#[tauri::command]
pub async fn open_project_folder<R: tauri::Runtime>(
    app: AppHandle<R>,
    path: String,
) -> Result<(), String> {
    run_guarded_async("open_project_folder", async move {
        crate::app_lock::require_unlocked_async().await?;
        run_guarded_blocking("open_project_folder", move || {
            open_project_folder_impl(&app, &path)
        })
        .await
    })
    .await
}

#[tauri::command]
pub async fn open_file_location<R: tauri::Runtime>(
    app: AppHandle<R>,
    path: String,
) -> Result<(), String> {
    run_guarded_async("open_file_location", async move {
        crate::app_lock::require_unlocked_async().await?;
        run_guarded_blocking("open_file_location", move || {
            open_file_location_impl(&app, &path)
        })
        .await
    })
    .await
}

/// 将确认门与文件作用域绑定到真实项目根目录；若 `canonicalize` 或 `fs_scope` 注册失败则 fail-closed 返回错误。
fn bind_gate_project_root(root: &Path) -> Result<(), String> {
    let resolved =
        fs::canonicalize(root).ctx_quoted_path("FS_SCOPE_DENIED: 无法规范化项目根目录", root)?;
    crate::fs_scope::register_project_root(&resolved)?;
    crate::agent_gate::set_gate_project_root(resolved);
    Ok(())
}

#[cfg(any(windows, test))]
fn strip_windows_verbatim_path(canonical: &Path) -> Option<PathBuf> {
    let canonical_str = canonical.to_string_lossy();
    let plain = if let Some(unc) = canonical_str.strip_prefix(r"\\?\UNC\") {
        Some(PathBuf::from(format!(r"\\{unc}")))
    } else {
        canonical_str.strip_prefix(r"\\?\").map(PathBuf::from)
    };
    plain.filter(|p| p != canonical)
}

fn allow_project_asset_scope_with(
    root: &Path,
    allow_dir: &mut dyn FnMut(&Path, bool) -> Result<(), String>,
) {
    match fs::canonicalize(root) {
        Ok(canonical) => {
            if let Err(e) = allow_dir(&canonical, true) {
                log::warn!(
                    "[asset-scope] failed to allow canonical directory '{}': {e}",
                    canonical.display()
                );
            }
            // Windows 上 `fs::canonicalize` 返回 `\\?\` 逐字路径；同时注册去除前缀的常规形态，
            // 确保前端 `convertFileSrc` 与底层作用域比对在双模式下均可命中。
            #[cfg(windows)]
            if let Some(plain) = strip_windows_verbatim_path(&canonical) {
                if let Err(e) = allow_dir(&plain, true) {
                    log::warn!(
                        "[asset-scope] failed to allow normalized directory '{}': {e}",
                        plain.display()
                    );
                }
            }
        }
        Err(e) => {
            log::warn!(
                "[asset-scope] canonicalize failed for '{}', falling back to raw root: {e}",
                root.display()
            );
            if let Err(allow_err) = allow_dir(root, true) {
                log::warn!(
                    "[asset-scope] failed to allow fallback directory '{}': {allow_err}",
                    root.display()
                );
            }
        }
    }
}

/// 将已打开/创建的项目根加入 WebView `assetProtocol` 动态目录白名单（R-4v2）。
/// 仅追加允许目录，严禁调用 `forbid_directory`（否则切回已访问项目会被永久禁止）。
fn allow_project_asset_scope<R: tauri::Runtime>(app: &AppHandle<R>, root: &Path) {
    use tauri::Manager;
    let scope = app.asset_protocol_scope();
    allow_project_asset_scope_with(root, &mut |dir, recursive| {
        scope.allow_directory(dir, recursive).ctx_str()
    });
}

// ── Implementation: create_project ──────────────────────────────────────────

pub fn create_project_impl(name: String, path: String) -> Result<WikiProject, String> {
    let safe_name =
        crate::agent_gate_policy::validate_safe_single_segment(&name, "project name")?.to_string();

    if path.trim().is_empty() {
        return Err("项目父目录路径不能为空".to_string());
    }
    if path.chars().any(|c| c == '\0' || c.is_control()) {
        return Err("项目父目录路径不允许包含控制字符或 NUL".to_string());
    }
    let parent_path = Path::new(&path);
    if path.replace('\\', "/").split('/').any(|seg| seg == "..")
        || parent_path
            .components()
            .any(|c| matches!(c, std::path::Component::ParentDir))
    {
        return Err(format!("项目父目录路径不允许包含 '..'：'{path}'"));
    }
    // 沿完整祖先链向上回溯直至根目录，拒绝路径中任意已存在祖先为符号链接或 Windows Junction，
    // 并验证最深已存在祖先必须是普通目录（移除命中首个已存在祖先即 break 的短路漏洞）。
    let mut existing_ancestor: Option<&Path> = Some(parent_path);
    let mut checked_deepest_existing = false;
    while let Some(candidate) = existing_ancestor {
        #[cfg(target_os = "macos")]
        if matches!(candidate.to_str(), Some("/var" | "/tmp" | "/etc")) {
            existing_ancestor = candidate.parent().filter(|p| !p.as_os_str().is_empty());
            continue;
        }
        match fs::symlink_metadata(candidate) {
            Ok(meta) => {
                if crate::agent_gate_policy::metadata_is_symlink_or_reparse_point(&meta) {
                    return Err(format!(
                        "项目父目录不允许为符号链接或重解析点：'{}'",
                        candidate.display()
                    ));
                }
                if !checked_deepest_existing {
                    if !meta.is_dir() {
                        return Err(format!("项目父路径不是目录：'{}'", candidate.display()));
                    }
                    checked_deepest_existing = true;
                }
                existing_ancestor = candidate.parent().filter(|p| !p.as_os_str().is_empty());
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                existing_ancestor = candidate.parent().filter(|p| !p.as_os_str().is_empty());
            }
            Err(e) => {
                return Err(format!(
                    "检查项目父目录 '{}' 失败：{}",
                    candidate.display(),
                    e
                ));
            }
        }
    }

    let root = parent_path.join(&safe_name);

    match fs::symlink_metadata(&root) {
        Ok(meta) => {
            if crate::agent_gate_policy::metadata_is_symlink_or_reparse_point(&meta) {
                return Err(format!(
                    "目标项目路径不允许为符号链接或重解析点：'{}'",
                    root.display()
                ));
            }
            return Err(format!("目录已存在：'{}'", root.display()));
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
        Err(e) => {
            return Err(format!("检查项目目标路径 '{}' 失败：{}", root.display(), e));
        }
    }

    // G1 / WARN-001：在祖先与目标符号链接检查之后、任何 create_dir_all 之前校验项目根策略。
    crate::fs_scope::validate_project_root(&root)?;

    // Bootstrap the standard directory layout.
    let subdirs: &[&str] = &[
        "raw/sources",
        "raw/assets",
        "QM/entities",
        "QM/concepts",
        "QM/sources",
        "QM/queries",
        "QM/comparisons",
        "QM/synthesis",
        "QM/chapters",
        "QM/outlines",
        ".niko-buddy",
        ".novel/snapshots",
    ];
    for subdir in subdirs {
        fs::create_dir_all(root.join(subdir))
            .ctx_sep_fmt(format_args!("创建目录 '{}' 失败", subdir), "：")?;
    }

    let today = Local::now().format("%Y-%m-%d").to_string();

    // schema.md — project page-type reference and frontmatter contract
    write_project_file(root.join("schema.md"), schema_markdown_content())?;

    // purpose.md — editable template for the author's goals
    write_project_file(root.join("purpose.md"), purpose_markdown_content())?;

    // QM/index.md — section index stub
    write_project_file(root.join("QM/index.md"), index_markdown_content())?;

    // QM/log.md — creation-day log entry
    write_project_file(
        root.join("QM/log.md"),
        &format!("# 创作日志\n\n## {today}\n\n- 项目创建\n"),
    )?;

    // QM/overview.md — high-level project overview stub
    write_project_file(root.join("QM/overview.md"), overview_markdown_content())?;

    // .obsidian — compatibility layer for Obsidian users
    bootstrap_obsidian_config(&root)?;

    // .novel/status.json — runtime single truth-source initialized on project creation
    bootstrap_novel_status(&root)?;

    bind_gate_project_root(&root)?;

    Ok(WikiProject {
        name,
        // Normalise to forward slashes so the TS layer gets a consistent path.
        path: root.to_string_lossy().replace('\\', "/"),
    })
}

// ── Implementation: open_project ────────────────────────────────────────────

pub(crate) fn assert_project_open_path_safe(root: &Path) -> Result<(), String> {
    crate::agent_gate_policy::assert_no_symlink_or_reparse_in_scope(root, None)
}

fn assert_file_reveal_path_safe(file_path: &Path) -> Result<(), String> {
    let active_root = crate::agent_gate::active_gate_project_root();
    crate::agent_gate_policy::assert_no_symlink_or_reparse_in_scope(
        file_path,
        active_root.as_deref(),
    )
}

/// 无 `AppHandle` 依赖的项目打开前置校验、目录迁移与确认门绑定，供 Tauri 命令与 MCP Server 共享。
pub(crate) fn prepare_project_open(path: &str) -> Result<WikiProject, String> {
    if path.trim().is_empty() {
        return Err("项目路径不能为空".to_string());
    }
    if path.chars().any(|c| c == '\0' || c.is_control()) {
        return Err("项目路径不允许包含控制字符或 NUL".to_string());
    }
    let root = Path::new(path);

    assert_project_open_path_safe(root)?;
    crate::fs_scope::validate_project_root(root)?;
    validate_wiki_project_root(root)?;
    migrate_project_dirs(root)?;
    bind_gate_project_root(root)?;

    let name = root
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("Unknown")
        .to_string();

    Ok(WikiProject {
        name,
        path: path.replace('\\', "/"),
    })
}

fn apply_project_runtime_hooks_with(
    project_path: &str,
    allow_scope: &mut dyn FnMut(&Path),
    start_watcher: &mut dyn FnMut(&str) -> Result<(), String>,
) {
    allow_scope(Path::new(project_path));

    // 架构-1：启动（或切换）status.json 独立监听。失败不阻断项目打开
    // （仅日志降级）——事件监听是增强能力，不是打开项目的硬依赖。
    if let Err(e) = start_watcher(project_path) {
        log::warn!("[status-watcher] start failed for '{}': {e}", project_path);
    }
}

/// 应用打开/创建项目后的 Tauri 运行时副作用（资产协议作用域白名单与 `status.json` 监听）。
pub(crate) fn apply_project_runtime_hooks<R: tauri::Runtime>(
    app: &AppHandle<R>,
    project_path: &str,
) {
    apply_project_runtime_hooks_with(
        project_path,
        &mut |root| allow_project_asset_scope(app, root),
        &mut |p| crate::status_watcher::start_status_watcher(app, p),
    );
}

fn open_project_core(
    path: &str,
    on_ready: Option<&mut dyn FnMut(&str)>,
) -> Result<WikiProject, String> {
    let project = prepare_project_open(path)?;
    match super::fs_atomic_batch::recover_interrupted_batch_journals(Path::new(&project.path)) {
        Ok(report) if report.journals_processed > 0 => {
            log::info!(
                "[project] recovered {} interrupted batch journal(s) (restored={}, removed={}) in '{}'",
                report.journals_processed,
                report.files_restored,
                report.files_removed,
                project.path
            );
        }
        Ok(_) => {}
        Err(e) => {
            log::warn!(
                "[project] batch recovery scan warning for '{}': {e}",
                project.path
            );
        }
    }
    let wal_report =
        crate::storage_wal_recovery::recover_project_wal_on_open(Path::new(&project.path));
    if wal_report.scanned > 0 || !wal_report.errors.is_empty() {
        log::info!(
            "[project] Intent WAL recovery in '{}': scanned={}, rolled_back={}, forward={}, skipped_live={}, quarantined={}, errors={}",
            project.path,
            wal_report.scanned,
            wal_report.recovered_rolled_back,
            wal_report.recovered_forward,
            wal_report.skipped_live_owner,
            wal_report.quarantined_corrupt,
            wal_report.errors.len()
        );
    }
    if let Some(hook) = on_ready {
        hook(&project.path);
    }
    Ok(project)
}

pub(crate) fn open_project_with_optional_app<R: tauri::Runtime>(
    app: Option<&AppHandle<R>>,
    path: &str,
) -> Result<WikiProject, String> {
    let mut hook = app.map(|app_handle| {
        move |project_path: &str| apply_project_runtime_hooks(app_handle, project_path)
    });
    open_project_core(path, hook.as_mut().map(|f| f as &mut dyn FnMut(&str)))
}

fn create_project_core(
    name: String,
    path: String,
    on_ready: Option<&mut dyn FnMut(&str)>,
) -> Result<WikiProject, String> {
    let project = create_project_impl(name, path)?;
    if let Some(hook) = on_ready {
        hook(&project.path);
    }
    Ok(project)
}

pub(crate) fn create_project_with_optional_app<R: tauri::Runtime>(
    app: Option<&AppHandle<R>>,
    name: String,
    path: String,
) -> Result<WikiProject, String> {
    let mut hook = app.map(|app_handle| {
        move |project_path: &str| apply_project_runtime_hooks(app_handle, project_path)
    });
    create_project_core(name, path, hook.as_mut().map(|f| f as &mut dyn FnMut(&str)))
}

fn open_project_impl<R: tauri::Runtime>(
    app: &AppHandle<R>,
    path: &str,
) -> Result<WikiProject, String> {
    open_project_with_optional_app(Some(app), path)
}

// ── Implementation: open_project_folder ─────────────────────────────────────

/// 校验 `open_project_folder` 目标路径：必须先通过符号链接、项目根合法性与读作用域守卫，
/// 防止未授权目录触发 `validate_wiki_project_root` 自动创建 `schema.md` 或 `QM/` 目录。
fn validate_open_project_folder_target(path: &str) -> Result<PathBuf, String> {
    if path.trim().is_empty() {
        return Err("项目路径不能为空".to_string());
    }
    if path.chars().any(|c| c == '\0' || c.is_control()) {
        return Err("项目路径不允许包含控制字符或 NUL".to_string());
    }
    let root = Path::new(path);
    assert_project_open_path_safe(root)?;
    crate::fs_scope::validate_project_root(root)?;
    crate::fs_scope::assert_path(root, crate::fs_scope::Access::Read)?;
    validate_wiki_project_root(root)?;

    root.canonicalize()
        .ctx_quoted("Failed to resolve project path", path)
}

fn open_project_folder_impl<R: tauri::Runtime>(
    app: &AppHandle<R>,
    path: &str,
) -> Result<(), String> {
    let canonical = validate_open_project_folder_target(path)?;
    let canonical_str = canonical.to_string_lossy().to_string();

    // Prefer opening the folder directly; fall back to "reveal in explorer".
    match app.opener().open_path(canonical_str.clone(), None::<&str>) {
        Ok(()) => Ok(()),
        Err(open_err) => app
            .opener()
            .reveal_item_in_dir(canonical_str)
            .ctx_fmt(format_args!(
                "Failed to open project folder: {open_err}; reveal fallback also failed"
            )),
    }
}

// ── Implementation: open_file_location ──────────────────────────────────────

/// 校验 `open_file_location` 目标路径：必须在任何存在性探测（`exists()`）前通过作用域读守卫与符号链接校验。
fn validate_open_file_location_target(path: &str) -> Result<PathBuf, String> {
    let resolved = resolve_project_storage_path(path)?;
    let file_path = Path::new(&resolved);
    assert_file_reveal_path_safe(file_path)?;
    crate::fs_scope::assert_path(file_path, crate::fs_scope::Access::Read)?;
    if !file_path.exists() {
        return Err(format!("文件不存在：'{}'", resolved));
    }
    file_path
        .canonicalize()
        .ctx_quoted("Failed to resolve file path", &resolved)
}

fn open_file_location_impl<R: tauri::Runtime>(
    app: &AppHandle<R>,
    path: &str,
) -> Result<(), String> {
    let canonical = validate_open_file_location_target(path)?;
    let canonical_str = canonical.to_string_lossy().to_string();
    app.opener()
        .reveal_item_in_dir(canonical_str)
        .ctx("Failed to reveal file in directory")
}

// ── Validation ──────────────────────────────────────────────────────────────

/// Confirm that `root` looks like a valid Niko Buddy project directory.
/// If lightweight markers are missing they are auto-created for convenience.
pub fn validate_wiki_project_root(root: &Path) -> Result<(), String> {
    let root_meta = match fs::symlink_metadata(root) {
        Ok(meta) => meta,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
            return Err(format!("路径不存在：'{}'", root.display()));
        }
        Err(err) => {
            return Err(format!("读取项目根目录 '{}' 失败：{}", root.display(), err));
        }
    };
    if crate::agent_gate_policy::metadata_is_symlink_or_reparse_point(&root_meta) {
        return Err(format!(
            "安全拒绝：项目根目录不允许为符号链接或重解析点：'{}'",
            root.display()
        ));
    }
    if !root_meta.is_dir() {
        return Err(format!("路径不是文件夹：'{}'", root.display()));
    }

    let inspect_marker = |name: &str| -> Result<Option<fs::Metadata>, String> {
        let candidate = root.join(name);
        match fs::symlink_metadata(&candidate) {
            Ok(meta) => {
                if crate::agent_gate_policy::metadata_is_symlink_or_reparse_point(&meta) {
                    return Err(format!(
                        "安全拒绝：项目标记 '{}' 不允许为符号链接或重解析点：'{}'",
                        name,
                        candidate.display()
                    ));
                }
                Ok(Some(meta))
            }
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(None),
            Err(err) => Err(format!(
                "读取项目标记 '{}' 元数据失败：{}",
                candidate.display(),
                err
            )),
        }
    };

    let schema_meta = inspect_marker("schema.md")?;
    let qm_meta = inspect_marker(KNOWLEDGE_DIR)?;
    let legacy_wiki_meta = inspect_marker(LEGACY_KNOWLEDGE_DIR)?;
    let novel_meta = inspect_marker(".novel")?;

    let has_schema = schema_meta.is_some();
    let has_wiki = qm_meta.as_ref().is_some_and(fs::Metadata::is_dir)
        || legacy_wiki_meta.as_ref().is_some_and(fs::Metadata::is_dir);
    let has_novel = novel_meta.as_ref().is_some_and(fs::Metadata::is_dir);
    let has_project_marker = has_schema || has_wiki || has_novel;
    if !has_project_marker {
        // P1-1 安全门禁：缺乏明确项目标识（schema.md / QM / wiki / .novel）的普通目录
        // 必须先校验显式授权再探测目录内容（消除存在性预言机），绝不允许在未经过原生目录选择器授权
        // 或受信任工作区登记的情况下静默探测/初始化并扩权至 fs_scope。
        if !crate::fs_scope::is_directory_explicitly_authorized(root) {
            return Err(format!(
                "FS_SCOPE_DENIED: 目录 '{}' 缺少项目标识（schema.md、QM/ 或 .novel/），请先通过系统目录选择器显式授权后再作为项目打开",
                root.display()
            ));
        }

        let has_md_files = fs::read_dir(root)
            .map(|mut entries| {
                entries.any(|entry| {
                    entry
                        .ok()
                        .and_then(|e| {
                            let path = e.path();
                            let meta = fs::symlink_metadata(&path).ok()?;
                            if crate::agent_gate_policy::metadata_is_symlink_or_reparse_point(&meta)
                                || !meta.is_file()
                            {
                                return None;
                            }
                            Some(path.extension().is_some_and(|ext| ext == "md"))
                        })
                        .unwrap_or(false)
                })
            })
            .unwrap_or(false);

        if !has_md_files {
            return Err(format!(
                "不是有效的项目文件夹（未找到 schema.md、wiki 目录或 Markdown 文件）：'{}'",
                root.display()
            ));
        }
    }

    // Auto-create schema.md if it does not exist yet.
    if !has_schema {
        write_project_file(root.join("schema.md"), schema_stub_content())
            .ctx_sep("自动创建 schema.md 失败", "：")?;
    }

    // Ensure the knowledge directory exists (new name).
    if !has_wiki {
        reject_if_symlink_or_reparse(&root.join(KNOWLEDGE_DIR), "wiki 目录")?;
        fs::create_dir_all(root.join(KNOWLEDGE_DIR)).ctx_sep("自动创建 wiki 目录失败", "：")?;
    }

    Ok(())
}

// ── File-writing helper ─────────────────────────────────────────────────────

/// Write `contents` to `path` atomically, rejecting symlinks/reparse points on target or parent.
fn write_project_file(path: std::path::PathBuf, contents: &str) -> Result<(), String> {
    reject_if_symlink_or_reparse(&path, "项目文件")?;
    if let Some(parent) = path.parent() {
        reject_if_symlink_or_reparse(parent, "父目录")?;
        fs::create_dir_all(parent).ctx_quoted_path("Failed to create parent dirs for", &path)?;
    }
    crate::commands::fs::write_atomic_physical_bytes(&path, contents.as_bytes())
        .ctx_quoted_path("Failed to write file", &path)
}

// ── Bootstrap helpers (Obsidian compatibility) ──────────────────────────────

fn bootstrap_obsidian_config(root: &Path) -> Result<(), String> {
    fs::create_dir_all(root.join(".obsidian")).ctx("Failed to create .obsidian")?;

    let app_json = r#"{
  "attachmentFolderPath": "raw/assets",
  "userIgnoreFilters": [
    ".cache",
    ".niko-buddy",
    ".superpowers"
  ],
  "useMarkdownLinks": false,
  "newLinkFormat": "shortest",
  "showUnsupportedFiles": false
}"#;
    write_project_file(root.join(".obsidian/app.json"), app_json)?;

    let appearance_json = r#"{
  "baseFontSize": 16,
  "theme": "obsidian"
}"#;
    write_project_file(root.join(".obsidian/appearance.json"), appearance_json)?;

    let core_plugins_json = r#"{
  "file-explorer": true,
  "global-search": true,
  "graph": true,
  "backlink": true,
  "tag-pane": true,
  "page-preview": true,
  "outgoing-link": true,
  "starred": true
}"#;
    write_project_file(root.join(".obsidian/core-plugins.json"), core_plugins_json)?;

    Ok(())
}

fn bootstrap_pending_gate() -> serde_json::Value {
    serde_json::json!({
        "status": "pending",
        "verdict": "pending",
        "findings": [],
        "repair_suggestions": [],
        "retry_count": 0
    })
}

fn bootstrap_novel_status(root: &Path) -> Result<(), String> {
    let status_path = root.join(".novel").join("status.json");
    if status_path.exists() {
        return Ok(());
    }
    let now_dt = Utc::now();
    let now_iso = now_dt.to_rfc3339_opts(SecondsFormat::Millis, true);
    let session_id = format!("ns-{}-bootstrap", now_dt.timestamp_millis());
    let status = serde_json::json!({
        "schema_version": "1",
        "session_id": session_id,
        "source": "deep_chapter_generation",
        "created_at": now_iso,
        "updated_at": now_iso,
        "status": "completed",
        "active_step_index": serde_json::Value::Null,
        "current_task": {
            "task_id": "tsk-project-bootstrap",
            "conversation_id": "project-bootstrap",
            "user_request": "project initialization",
            "checkpoint_stage": "completed",
            "status": "completed"
        },
        "draft": {
            "draft_id": "",
            "file_path": "",
            "draft_status": "pending",
            "content": "",
            "review_results": [],
            "created_at": now_iso,
            "updated_at": now_iso
        },
        "decision_gates": {
            "consistency": bootstrap_pending_gate(),
            "anti_ai": bootstrap_pending_gate(),
            "quality": bootstrap_pending_gate(),
            "overall": "pending"
        },
        "evidence_refs": [],
        // 保留：前端 composition-root.ts / canon-backfill.ts 消费该字段以跳过新项目的冗余启动回填
        "canon_migration": "dual"
    });
    let serialized = serde_json::to_string_pretty(&status)
        .ctx("Failed to serialize initial .novel/status.json")?;
    write_project_file(status_path, &serialized)
}

// ── Markdown content generators ─────────────────────────────────────────────

fn schema_markdown_content() -> &'static str {
    r#"# 小说项目 Schema

## 页面类型

| 类型 | 目录 | 用途 |
|------|------|------|
| chapter | QM/chapters/ | 章节正文 |
| outline | QM/outlines/ | 大纲（总纲/分卷/章节） |
| entity | QM/entities/ | 人物、地点、组织、物品 |
| concept | QM/concepts/ | 设定、能力体系、世界观规则 |
| source | QM/sources/ | 参考资料 |
| query | QM/queries/ | 待解决的创作问题 |
| comparison | QM/comparisons/ | 对比分析 |
| synthesis | QM/synthesis/ | 综合总结 |
| overview | QM/ | 项目概述 |

## 命名规范

- 文件名：`kebab-case.md`
- 人物：使用角色名（如 `林烬.md`）
- 地点：使用地名（如 `皇城.md`）
- 章节：`第N章-标题.md`（如 `第1章-暗夜.md`）
- 大纲：`总纲.md`、`第N卷大纲.md`

## Frontmatter

所有页面必须包含 YAML frontmatter：

```yaml
---
type: chapter | outline | entity | concept | source | query | comparison | synthesis | overview
title: 标题
tags: []
related: []
created: YYYY-MM-DD
updated: YYYY-MM-DD
---
```

章节页面额外包含：
```yaml
chapter_number: 1
chapter_status: draft | writing | review | done
```

大纲页面额外包含：
```yaml
outline_type: master-outline | volume-outline | chapter-outline
```

## 交叉引用规则

- 使用 `[[页面名]]` 语法链接页面
- 人物页面应出现在 `QM/index.md` 中
- 章节页面引用出场人物和地点
- 大纲页面引用相关章节

## 矛盾处理

当设定出现矛盾时：
1. 在相关页面标注矛盾
2. 创建或更新查询页面追踪问题
3. 解决后在综合页面中记录"#
}

fn purpose_markdown_content() -> &'static str {
    r#"# 小说项目目标

## 核心设定

<!-- 小说核心世界观和主题 -->

## 主要人物

<!-- 列出主要角色及其核心特征 -->

1.
2.
3.

## 故事范围

<!-- 故事涵盖的内容范围 -->

**包含：**
-

**不包含：**
-

## 当前进度

<!-- 更新写作进度 -->

> 待开始
"#
}

fn index_markdown_content() -> &'static str {
    r#"# 索引

## 人物

## 设定

## 参考资料

## 待解决问题

## 对比分析

## 综合总结

## 章节

## 大纲
"#
}

fn overview_markdown_content() -> &'static str {
    r#"---
type: overview
title: 项目概述
tags: []
related: []
---

# 概述

<!-- 提供小说项目的高层摘要，包括核心设定、主要人物和当前进度。定期更新。 -->
"#
}

fn schema_stub_content() -> &'static str {
    r#"# 小说项目 Schema

## 页面类型

| 类型 | 目录 | 用途 |
|------|------|------|
| chapter | QM/chapters/ | 章节正文 |
| outline | QM/outlines/ | 大纲（总纲/分卷/章节） |
| entity | QM/entities/ | 人物、地点、组织、物品 |
| concept | QM/concepts/ | 设定、能力体系、世界观规则 |
| source | QM/sources/ | 参考资料 |
| overview | QM/ | 概述页面 |

## Frontmatter

所有页面必须包含 YAML frontmatter：

```yaml
---
type: chapter | outline | entity | concept | source | overview
title: 标题
tags: []
related: []
created: YYYY-MM-DD
updated: YYYY-MM-DD
---
```

章节页面额外包含：
```yaml
chapter_number: 1
chapter_status: draft | writing | review | done
outline_type: master-outline | volume-outline | chapter-outline
```
"#
}

#[cfg(test)]
#[path = "project_tests.rs"]
mod project_tests;

#[cfg(test)]
#[path = "project_w3c2_tests.rs"]
mod w3c2_tests;

#[cfg(test)]
#[path = "project_w3c3_tests.rs"]
mod w3c3_tests;

#[cfg(test)]
#[path = "project_w3c5_tests.rs"]
mod w3c5_tests;
