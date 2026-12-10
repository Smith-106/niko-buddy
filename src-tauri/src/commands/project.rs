// SPDX-License-Identifier: MIT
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
use crate::panic_guard::{run_guarded, run_guarded_async};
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
pub async fn create_project(
    app: AppHandle,
    name: String,
    path: String,
) -> Result<WikiProject, String> {
    run_guarded_async("create_project", async move {
        crate::app_lock::require_unlocked_async().await?;
        tauri::async_runtime::spawn_blocking(move || {
            run_guarded("create_project", || {
                create_project_with_optional_app(Some(&app), name, path)
            })
        })
        .await
        .map_err(|e| format!("create_project blocking task join error: {e}"))?
    })
    .await
}

#[tauri::command]
pub async fn open_project(app: AppHandle, path: String) -> Result<WikiProject, String> {
    run_guarded_async("open_project", async move {
        crate::app_lock::require_unlocked_async().await?;
        tauri::async_runtime::spawn_blocking(move || {
            run_guarded("open_project", || open_project_impl(&app, &path))
        })
        .await
        .map_err(|e| format!("open_project blocking task join error: {e}"))?
    })
    .await
}

#[tauri::command]
pub async fn open_project_folder(app: AppHandle, path: String) -> Result<(), String> {
    run_guarded_async("open_project_folder", async move {
        crate::app_lock::require_unlocked_async().await?;
        tauri::async_runtime::spawn_blocking(move || {
            run_guarded("open_project_folder", || {
                open_project_folder_impl(&app, &path)
            })
        })
        .await
        .map_err(|e| format!("open_project_folder blocking task join error: {e}"))?
    })
    .await
}

#[tauri::command]
pub async fn open_file_location(app: AppHandle, path: String) -> Result<(), String> {
    run_guarded_async("open_file_location", async move {
        crate::app_lock::require_unlocked_async().await?;
        tauri::async_runtime::spawn_blocking(move || {
            run_guarded("open_file_location", || {
                open_file_location_impl(&app, &path)
            })
        })
        .await
        .map_err(|e| format!("open_file_location blocking task join error: {e}"))?
    })
    .await
}

/// 将确认门与文件作用域绑定到真实项目根目录；若 `canonicalize` 或 `fs_scope` 注册失败则 fail-closed 返回错误。
fn bind_gate_project_root(root: &Path) -> Result<(), String> {
    let resolved = fs::canonicalize(root).map_err(|e| {
        format!(
            "FS_SCOPE_DENIED: 无法规范化项目根目录 '{}': {e}",
            root.display()
        )
    })?;
    crate::fs_scope::register_project_root(&resolved)?;
    crate::agent_gate::set_gate_project_root(resolved);
    Ok(())
}

/// 将已打开/创建的项目根加入 WebView `assetProtocol` 动态目录白名单（R-4v2）。
/// 仅追加允许目录，严禁调用 `forbid_directory`（否则切回已访问项目会被永久禁止）。
fn allow_project_asset_scope(app: &AppHandle, root: &Path) {
    use tauri::Manager;
    let scope = app.asset_protocol_scope();
    match fs::canonicalize(root) {
        Ok(canonical) => {
            if let Err(e) = scope.allow_directory(&canonical, true) {
                log::warn!(
                    "[asset-scope] failed to allow canonical directory '{}': {e}",
                    canonical.display()
                );
            }
            // Windows 上 `fs::canonicalize` 返回 `\\?\` 逐字路径；同时注册去除前缀的常规形态，
            // 确保前端 `convertFileSrc` 与底层作用域比对在双模式下均可命中。
            #[cfg(windows)]
            {
                let canonical_str = canonical.to_string_lossy();
                let plain = if let Some(unc) = canonical_str.strip_prefix(r"\\?\UNC\") {
                    Some(PathBuf::from(format!(r"\\{unc}")))
                } else {
                    canonical_str.strip_prefix(r"\\?\").map(PathBuf::from)
                };
                if let Some(plain) = plain.filter(|p| p != &canonical) {
                    if let Err(e) = scope.allow_directory(&plain, true) {
                        log::warn!(
                            "[asset-scope] failed to allow normalized directory '{}': {e}",
                            plain.display()
                        );
                    }
                }
            }
        }
        Err(e) => {
            log::warn!(
                "[asset-scope] canonicalize failed for '{}', falling back to raw root: {e}",
                root.display()
            );
            if let Err(allow_err) = scope.allow_directory(root, true) {
                log::warn!(
                    "[asset-scope] failed to allow fallback directory '{}': {allow_err}",
                    root.display()
                );
            }
        }
    }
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
            .map_err(|e| format!("创建目录 '{}' 失败：{}", subdir, e))?;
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

/// 应用打开/创建项目后的 Tauri 运行时副作用（资产协议作用域白名单与 `status.json` 监听）。
pub(crate) fn apply_project_runtime_hooks(app: &AppHandle, project_path: &str) {
    allow_project_asset_scope(app, Path::new(project_path));

    // 架构-1：启动（或切换）status.json 独立监听。失败不阻断项目打开
    // （仅日志降级）——事件监听是增强能力，不是打开项目的硬依赖。
    if let Err(e) = crate::status_watcher::start_status_watcher(app, project_path) {
        log::warn!("[status-watcher] start failed for '{}': {e}", project_path);
    }
}

pub(crate) fn open_project_with_optional_app(
    app: Option<&AppHandle>,
    path: &str,
) -> Result<WikiProject, String> {
    let project = prepare_project_open(path)?;
    if let Some(app_handle) = app {
        apply_project_runtime_hooks(app_handle, &project.path);
    }
    Ok(project)
}

pub(crate) fn create_project_with_optional_app(
    app: Option<&AppHandle>,
    name: String,
    path: String,
) -> Result<WikiProject, String> {
    let project = create_project_impl(name, path)?;
    if let Some(app_handle) = app {
        apply_project_runtime_hooks(app_handle, &project.path);
    }
    Ok(project)
}

fn open_project_impl(app: &AppHandle, path: &str) -> Result<WikiProject, String> {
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
        .map_err(|e| format!("Failed to resolve project path '{}': {}", path, e))
}

fn open_project_folder_impl(app: &AppHandle, path: &str) -> Result<(), String> {
    let canonical = validate_open_project_folder_target(path)?;
    let canonical_str = canonical.to_string_lossy().to_string();

    // Prefer opening the folder directly; fall back to "reveal in explorer".
    match app.opener().open_path(canonical_str.clone(), None::<&str>) {
        Ok(()) => Ok(()),
        Err(open_err) => app
            .opener()
            .reveal_item_in_dir(canonical_str)
            .map_err(|reveal_err| {
                format!(
                    "Failed to open project folder: {}; reveal fallback also failed: {}",
                    open_err, reveal_err
                )
            }),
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
        .map_err(|e| format!("Failed to resolve file path '{}': {}", resolved, e))
}

fn open_file_location_impl(app: &AppHandle, path: &str) -> Result<(), String> {
    let canonical = validate_open_file_location_target(path)?;
    let canonical_str = canonical.to_string_lossy().to_string();
    app.opener()
        .reveal_item_in_dir(canonical_str)
        .map_err(|e| format!("Failed to reveal file in directory: {}", e))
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

    if !has_schema && !has_wiki && !has_novel && !has_md_files {
        return Err(format!(
            "不是有效的项目文件夹（未找到 schema.md、wiki 目录或 Markdown 文件）：'{}'",
            root.display()
        ));
    }

    // Auto-create schema.md if it does not exist yet.
    if !has_schema {
        write_project_file(root.join("schema.md"), schema_stub_content())
            .map_err(|e| format!("自动创建 schema.md 失败：{}", e))?;
    }

    // Ensure the knowledge directory exists (new name).
    if !has_wiki {
        reject_if_symlink_or_reparse(&root.join(KNOWLEDGE_DIR), "wiki 目录")?;
        fs::create_dir_all(root.join(KNOWLEDGE_DIR))
            .map_err(|e| format!("自动创建 wiki 目录失败：{}", e))?;
    }

    Ok(())
}

// ── File-writing helper ─────────────────────────────────────────────────────

/// Write `contents` to `path` atomically, rejecting symlinks/reparse points on target or parent.
fn write_project_file(path: std::path::PathBuf, contents: &str) -> Result<(), String> {
    reject_if_symlink_or_reparse(&path, "项目文件")?;
    if let Some(parent) = path.parent() {
        reject_if_symlink_or_reparse(parent, "父目录")?;
        fs::create_dir_all(parent).map_err(|e| {
            format!(
                "Failed to create parent dirs for '{}': {}",
                path.display(),
                e
            )
        })?;
    }
    crate::commands::fs::write_atomic_physical_bytes(&path, contents.as_bytes())
        .map_err(|e| format!("Failed to write file '{}': {}", path.display(), e))
}

// ── Bootstrap helpers (Obsidian compatibility) ──────────────────────────────

fn bootstrap_obsidian_config(root: &Path) -> Result<(), String> {
    fs::create_dir_all(root.join(".obsidian"))
        .map_err(|e| format!("Failed to create .obsidian: {}", e))?;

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
        "canon_migration": "dual"
    });
    let serialized = serde_json::to_string_pretty(&status)
        .map_err(|e| format!("Failed to serialize initial .novel/status.json: {e}"))?;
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
mod migration_tests {
    use super::*;
    use std::fs;
    use std::path::PathBuf;

    /// 每次测试独占的临时项目根（OS tmpdir 不自动清理，测试内自清）。
    struct TempRoot(PathBuf);

    impl TempRoot {
        fn new(tag: &str) -> Self {
            let nanos = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos();
            let dir = std::env::temp_dir().join(format!("niko-migrate-{tag}-{nanos}"));
            fs::create_dir_all(&dir).unwrap();
            Self(dir)
        }

        fn path(&self) -> &Path {
            &self.0
        }

        /// 建目录并放一个标记文件，便于断言「搬的是同一份内容」。
        fn seed(&self, name: &str, marker: &str) {
            let dir = self.0.join(name);
            fs::create_dir_all(&dir).unwrap();
            fs::write(dir.join("marker.txt"), marker).unwrap();
        }

        fn has(&self, name: &str) -> bool {
            self.0.join(name).exists()
        }

        fn marker(&self, name: &str) -> String {
            fs::read_to_string(self.0.join(name).join("marker.txt")).unwrap()
        }
    }

    impl Drop for TempRoot {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn migrates_all_three_legacy_dirs() {
        let root = TempRoot::new("all");
        root.seed(LEGACY_META_DIR, "meta");
        root.seed(LEGACY_KNOWLEDGE_DIR, "knowledge");

        migrate_project_dirs(root.path()).unwrap();

        assert!(root.has(META_DIR), "旧元数据目录应迁移为 .niko-buddy");
        assert!(!root.has(LEGACY_META_DIR), "旧元数据目录不应残留");
        assert!(root.has(KNOWLEDGE_DIR), "wiki 应迁移为 QM");
        assert!(!root.has(LEGACY_KNOWLEDGE_DIR), "wiki 不应残留");
        assert_eq!(root.marker(META_DIR), "meta", "迁移应保留内容");
        assert_eq!(root.marker(KNOWLEDGE_DIR), "knowledge", "迁移应保留内容");
    }

    #[test]
    fn noop_when_nothing_to_migrate() {
        let root = TempRoot::new("empty");
        // 空根：三步全部跳过，仍返回 Ok（幂等基线）。
        migrate_project_dirs(root.path()).unwrap();
        assert!(!root.has(META_DIR));
        assert!(!root.has(KNOWLEDGE_DIR));
    }

    #[test]
    fn never_overwrites_existing_target() {
        let root = TempRoot::new("conflict");
        root.seed(META_DIR, "current");
        root.seed(LEGACY_META_DIR, "legacy");
        root.seed(KNOWLEDGE_DIR, "current-knowledge");
        root.seed(LEGACY_KNOWLEDGE_DIR, "legacy-knowledge");

        migrate_project_dirs(root.path()).unwrap();

        // G4（以新目录为准）：新目录版本原样保留，旧侧同名冲突文件不删除、
        // 而是备份到 legacy-conflicts/<旧目录名>/ 下。
        assert_eq!(root.marker(META_DIR), "current", "不得覆盖既有新目录");
        assert_eq!(root.marker(KNOWLEDGE_DIR), "current-knowledge");
        assert_eq!(
            fs::read_to_string(
                root.path()
                    .join(LEGACY_CONFLICTS_DIR)
                    .join(LEGACY_META_DIR)
                    .join("marker.txt")
            )
            .unwrap(),
            "legacy",
            "同名冲突的旧副本应备份到 legacy-conflicts，不丢数据"
        );
        assert_eq!(
            fs::read_to_string(
                root.path()
                    .join(LEGACY_CONFLICTS_DIR)
                    .join(LEGACY_KNOWLEDGE_DIR)
                    .join("marker.txt")
            )
            .unwrap(),
            "legacy-knowledge"
        );
        assert!(!root.has(LEGACY_META_DIR), "合并后旧目录空壳应被清掉");
        assert!(!root.has(LEGACY_KNOWLEDGE_DIR));
    }

    #[test]
    fn is_idempotent_across_repeated_runs() {
        let root = TempRoot::new("idem");
        root.seed(LEGACY_META_DIR, "meta");
        root.seed(LEGACY_KNOWLEDGE_DIR, "knowledge");

        migrate_project_dirs(root.path()).unwrap();
        // 第二次：源已不存在，全部跳过，仍 Ok。
        migrate_project_dirs(root.path()).unwrap();
        migrate_project_dirs(root.path()).unwrap();

        assert_eq!(root.marker(META_DIR), "meta");
        assert_eq!(root.marker(KNOWLEDGE_DIR), "knowledge");
    }

    #[test]
    fn first_legacy_meta_name_wins_when_both_present() {
        let root = TempRoot::new("twogen");
        root.seed(LEGACY_META_DIR, "llm-wiki");
        root.seed(LEGACY_QMAI_DIR, "qmai");

        migrate_project_dirs(root.path()).unwrap();

        // 顺序即优先级：.llm-wiki 先迁到 .niko-buddy；.qmai 随后与之并存，
        // 按 G4「以新目录为准」合并——同名冲突的 .qmai 副本进备份，新目录不被覆盖。
        assert_eq!(root.marker(META_DIR), "llm-wiki", "先到先得");
        assert!(!root.has(LEGACY_QMAI_DIR), "合并后旧目录空壳应被清掉");
        assert_eq!(
            fs::read_to_string(
                root.path()
                    .join(LEGACY_CONFLICTS_DIR)
                    .join(LEGACY_QMAI_DIR)
                    .join("marker.txt")
            )
            .unwrap(),
            "qmai",
            "后到旧目录的冲突文件应备份而非丢弃"
        );
    }

    #[test]
    fn qmai_dir_migrates_when_llm_wiki_absent() {
        let root = TempRoot::new("qmai");
        root.seed(LEGACY_QMAI_DIR, "qmai");

        migrate_project_dirs(root.path()).unwrap();

        assert_eq!(root.marker(META_DIR), "qmai");
        assert!(!root.has(LEGACY_QMAI_DIR));
    }

    /// 目标路径被同名文件占用时走跳过分支（exists() 为真），不报错、不覆盖。
    ///
    /// 未覆盖分支：fs::rename 真正失败时的中文错误串。构造该失败需要跨盘/独占句柄
    /// 等环境相关条件，跨平台不稳定，故不伪造；错误串格式由 rename_dir_if_safe
    /// 的 map_err 单点保证。
    #[test]
    fn skips_when_target_path_is_occupied_by_a_file() {
        let root = TempRoot::new("occupied");
        root.seed(LEGACY_KNOWLEDGE_DIR, "k");
        // 目标位置放一个同名文件：exists() 为真 → 走跳过分支，不报错。
        fs::write(root.path().join(KNOWLEDGE_DIR), b"blocker").unwrap();
        migrate_project_dirs(root.path()).unwrap();
        assert!(root.has(LEGACY_KNOWLEDGE_DIR), "目标被占用时应跳过而非报错");
    }

    // ── G2 迁移报告 ────────────────────────────────────────────────────

    #[test]
    fn report_lists_migrated_and_skipped_steps() {
        let root = TempRoot::new("report");
        root.seed(LEGACY_META_DIR, "meta");
        root.seed(LEGACY_KNOWLEDGE_DIR, "knowledge");

        let report = migrate_project_dirs(root.path()).unwrap();

        // 三步顺序固定：.llm-wiki→.niko-buddy / .qmai→.niko-buddy / wiki→QM。
        assert_eq!(report.steps.len(), 3);
        assert_eq!(report.steps[0].action, MigrationAction::Migrated);
        // .qmai 不存在 → 源缺失跳过。
        assert_eq!(
            report.steps[1].action,
            MigrationAction::SkippedSourceMissing
        );
        assert_eq!(report.steps[2].action, MigrationAction::Migrated);
        assert_eq!(report.migrated().len(), 2);
        assert_eq!(report.skipped().len(), 1);
        assert!(!report.is_noop());
    }

    #[test]
    fn report_marks_coexisting_dirs_as_merged() {
        let root = TempRoot::new("report-conflict");
        root.seed(META_DIR, "current");
        root.seed(LEGACY_META_DIR, "legacy");

        let report = migrate_project_dirs(root.path()).unwrap();

        // G4：两侧目录并存 → 逐文件合并（不是跳过）。
        assert_eq!(report.steps[0].action, MigrationAction::Merged);
        assert_eq!(report.merged().len(), 1);
        assert_eq!(report.migrated().len(), 0);
        assert!(!report.is_noop(), "发生合并就不算空跑");
        assert_eq!(root.marker(META_DIR), "current", "新目录版本不被覆盖");
    }

    #[test]
    fn dry_run_predicts_without_touching_fs() {
        let root = TempRoot::new("dryrun");
        root.seed(LEGACY_QMAI_DIR, "qmai");

        let predicted = migrate_project_dirs_dry_run(root.path());
        // dry-run 不搬任何东西。
        assert!(root.has(LEGACY_QMAI_DIR), "dry-run 不得改动文件系统");
        assert!(!root.has(META_DIR));
        // 预测：.llm-wiki 缺失跳过，.qmai 将迁移，wiki 缺失跳过。
        assert_eq!(
            predicted.steps[0].action,
            MigrationAction::SkippedSourceMissing
        );
        assert_eq!(predicted.steps[1].action, MigrationAction::Migrated);
        assert_eq!(
            predicted.steps[2].action,
            MigrationAction::SkippedSourceMissing
        );
        // 实跑结论应与预测一致。
        let actual = migrate_project_dirs(root.path()).unwrap();
        assert_eq!(actual, predicted);
    }

    // ── G3 回滚（可逆）───────────────────────────────────────────────

    #[test]
    fn rollback_restores_completed_renames_in_reverse_order() {
        let root = TempRoot::new("rollback");
        // 模拟「前两步已迁移完成」：旧名消失、新名就位。
        root.seed(META_DIR, "meta-moved");
        root.seed(KNOWLEDGE_DIR, "knowledge-moved");
        let completed: Vec<(&'static str, &'static str)> = vec![
            (LEGACY_META_DIR, META_DIR),
            (LEGACY_KNOWLEDGE_DIR, KNOWLEDGE_DIR),
        ];

        let (rolled_back, failed) = rollback_renames(root.path(), &completed);

        assert_eq!(rolled_back, 2, "两步均应撤回");
        assert!(failed.is_empty(), "正常回滚不应有失败项");
        assert!(root.has(LEGACY_META_DIR), "旧 meta 目录应恢复");
        assert!(root.has(LEGACY_KNOWLEDGE_DIR), "旧 knowledge 目录应恢复");
        assert!(!root.has(META_DIR), "新 meta 目录应消失");
        assert!(!root.has(KNOWLEDGE_DIR), "新 knowledge 目录应消失");
        // 内容随目录一起回滚（搬的是同一份）。
        assert_eq!(root.marker(LEGACY_META_DIR), "meta-moved");
        assert_eq!(root.marker(LEGACY_KNOWLEDGE_DIR), "knowledge-moved");
    }

    #[test]
    fn rollback_never_overwrites_a_recreated_legacy_dir() {
        let root = TempRoot::new("rollback-conflict");
        // 回滚期间外部又建了同名旧目录 → 不得覆盖，该步计为未撤回。
        root.seed(META_DIR, "moved");
        root.seed(LEGACY_META_DIR, "recreated");
        let completed: Vec<(&'static str, &'static str)> = vec![(LEGACY_META_DIR, META_DIR)];

        let (rolled_back, failed) = rollback_renames(root.path(), &completed);

        assert_eq!(rolled_back, 0, "目标旧名已存在时不得覆盖");
        assert_eq!(failed.len(), 1, "未撤回项应显式上报失败列表");
        assert_eq!(
            root.marker(LEGACY_META_DIR),
            "recreated",
            "外部新建内容应保留"
        );
        assert_eq!(root.marker(META_DIR), "moved", "已迁移目录应原地不动");
    }

    #[test]
    fn rollback_is_noop_when_nothing_completed() {
        let root = TempRoot::new("rollback-empty");
        assert_eq!(rollback_renames(root.path(), &[]), (0, Vec::new()));
    }

    // ── F1 老书 fixture：真实旧版目录布局端到端演练 ────────────────────

    /// 旧版老书真实布局：`.llm-wiki/`（元数据）+ `wiki/`（知识库）+ 正文与素材。
    /// 迁移后应变成 `.niko-buddy/` + `QM/`，且正文/素材原封不动。
    #[test]
    fn legacy_book_fixture_migrates_to_current_layout() {
        let root = TempRoot::new("legacy-book");
        root.seed(LEGACY_META_DIR, "legacy-meta");
        root.seed(LEGACY_KNOWLEDGE_DIR, "legacy-knowledge");
        // 老书正文与素材：迁移不得触碰。
        root.seed("raw/sources", "source");
        root.seed("exports", "export");
        fs::write(root.path().join("complete-novel.md"), "# 老书正文\n").unwrap();

        let report = migrate_project_dirs(root.path()).unwrap();

        // 结构：旧名消失、新名就位。
        assert!(!root.has(LEGACY_META_DIR), "旧 meta 目录应已迁走");
        assert!(!root.has(LEGACY_KNOWLEDGE_DIR), "旧 knowledge 目录应已迁走");
        assert!(root.has(META_DIR), "应出现 .niko-buddy");
        assert!(root.has(KNOWLEDGE_DIR), "应出现 QM");
        // 内容：搬的是同一份。
        assert_eq!(root.marker(META_DIR), "legacy-meta");
        assert_eq!(root.marker(KNOWLEDGE_DIR), "legacy-knowledge");
        // 正文与素材原封不动。
        assert_eq!(root.marker("raw/sources"), "source");
        assert_eq!(root.marker("exports"), "export");
        assert_eq!(
            fs::read_to_string(root.path().join("complete-novel.md")).unwrap(),
            "# 老书正文\n"
        );
        // 报告：两步实际迁移。
        assert_eq!(report.migrated().len(), 2);
        assert!(!report.is_noop());
    }

    /// 老书演练可重复：迁移完再跑一次应零动作（幂等，不会把 QM 再搬一次）。
    #[test]
    fn legacy_book_fixture_migration_is_repeatable() {
        let root = TempRoot::new("legacy-book-repeat");
        root.seed(LEGACY_META_DIR, "m");
        root.seed(LEGACY_KNOWLEDGE_DIR, "k");

        migrate_project_dirs(root.path()).unwrap();
        let second = migrate_project_dirs(root.path()).unwrap();

        assert!(second.is_noop(), "第二次应零动作");
        assert_eq!(root.marker(META_DIR), "m");
        assert_eq!(root.marker(KNOWLEDGE_DIR), "k");
    }

    /// G4：新旧目录并存时只读产出逐文件冲突报告（仅旧侧 / 同名一致 / 同名冲突），不改动任何文件。
    #[test]
    fn conflicts_report_classifies_files_without_touching_fs() {
        let root = TempRoot::new("g4-classify");
        // 新旧元数据目录并存：marker.txt 内容不同 → 冲突。
        root.seed(META_DIR, "current");
        root.seed(LEGACY_META_DIR, "legacy");
        let legacy = root.path().join(LEGACY_META_DIR);
        let current = root.path().join(META_DIR);
        // 同名且字节一致 → identical。
        fs::write(legacy.join("same.json"), "{}").unwrap();
        fs::write(current.join("same.json"), "{}").unwrap();
        // 仅旧侧存在（含嵌套子目录）→ only_in_legacy，相对路径用 / 分隔。
        fs::create_dir_all(legacy.join("sub")).unwrap();
        fs::write(legacy.join("sub").join("old.md"), "old").unwrap();
        // 仅新侧存在的文件不应出现在报告中。
        fs::write(current.join("new-only.md"), "new").unwrap();

        let reports = migrate_project_dirs_conflicts(root.path()).unwrap();
        let meta = reports
            .iter()
            .find(|r| r.from == LEGACY_META_DIR)
            .expect("新旧元数据目录并存时应产出冲突报告");

        assert_eq!(meta.to, META_DIR);
        assert_eq!(meta.only_in_legacy, vec!["sub/old.md".to_string()]);
        assert_eq!(meta.identical, vec!["same.json".to_string()]);
        assert_eq!(meta.conflicting, vec!["marker.txt".to_string()]);
        assert!(meta.has_conflicts());

        // 只读：两侧内容原样保留，旧目录不被搬走或删除。
        assert_eq!(root.marker(META_DIR), "current");
        assert_eq!(root.marker(LEGACY_META_DIR), "legacy");
        assert!(legacy.join("sub").join("old.md").exists());
        assert!(!current.join("sub").exists(), "报告阶段不得搬入任何文件");
    }

    /// G4：无并存目录（空根或可直接 rename）时不产出冲突条目。
    #[test]
    fn conflicts_report_empty_when_no_coexisting_dirs() {
        let empty = TempRoot::new("g4-empty");
        assert!(migrate_project_dirs_conflicts(empty.path())
            .unwrap()
            .is_empty());

        let renamable = TempRoot::new("g4-renamable");
        renamable.seed(LEGACY_KNOWLEDGE_DIR, "k");
        assert!(migrate_project_dirs_conflicts(renamable.path())
            .unwrap()
            .is_empty());
        assert!(
            renamable.has(LEGACY_KNOWLEDGE_DIR),
            "报告阶段不得执行 rename"
        );
    }

    /// G4：全部同名文件一致时无需规则裁决（has_conflicts=false）。
    #[test]
    fn conflicts_report_identical_only_has_no_conflicts() {
        let root = TempRoot::new("g4-identical");
        root.seed(KNOWLEDGE_DIR, "same");
        root.seed(LEGACY_KNOWLEDGE_DIR, "same");

        let reports = migrate_project_dirs_conflicts(root.path()).unwrap();
        let knowledge = reports
            .iter()
            .find(|r| r.from == LEGACY_KNOWLEDGE_DIR)
            .expect("新旧知识目录并存时应产出报告");
        assert_eq!(knowledge.identical, vec!["marker.txt".to_string()]);
        assert!(knowledge.only_in_legacy.is_empty());
        assert!(!knowledge.has_conflicts());
    }

    /// G4：目标位置被同名文件占位时整对记为冲突（"."），不报错。
    #[test]
    fn conflicts_report_marks_file_placeholder_as_whole_conflict() {
        let root = TempRoot::new("g4-placeholder");
        root.seed(LEGACY_KNOWLEDGE_DIR, "k");
        fs::write(root.path().join(KNOWLEDGE_DIR), "placeholder").unwrap();

        let reports = migrate_project_dirs_conflicts(root.path()).unwrap();
        let knowledge = reports
            .iter()
            .find(|r| r.from == LEGACY_KNOWLEDGE_DIR)
            .expect("占位文件场景应产出报告");
        assert_eq!(knowledge.conflicting, vec![".".to_string()]);
        assert!(knowledge.has_conflicts());
    }

    // ── G4 合并实跑（产品决策：以新目录为准）───────────────────────────

    /// G4 三条逐文件规则同时生效：仅旧侧搬入、同名一致丢旧副本、同名冲突备份。
    #[test]
    fn merge_moves_unique_files_drops_identical_and_backs_up_conflicts() {
        let root = TempRoot::new("g4-merge");
        root.seed(META_DIR, "current");
        root.seed(LEGACY_META_DIR, "legacy");
        let legacy = root.path().join(LEGACY_META_DIR);
        let current = root.path().join(META_DIR);
        // 仅旧侧（含嵌套）→ 搬入。
        fs::create_dir_all(legacy.join("sub")).unwrap();
        fs::write(legacy.join("sub").join("old.md"), "old").unwrap();
        // 同名一致 → 丢旧副本。
        fs::write(legacy.join("same.json"), "{}").unwrap();
        fs::write(current.join("same.json"), "{}").unwrap();
        // 同名冲突 → 备份。
        fs::write(legacy.join("diff.json"), "legacy-version").unwrap();
        fs::write(current.join("diff.json"), "current-version").unwrap();

        let report = migrate_project_dirs(root.path()).unwrap();

        assert_eq!(report.steps[0].action, MigrationAction::Merged);
        // 仅旧侧文件已搬入新目录（父目录自动建）。
        assert_eq!(
            fs::read_to_string(current.join("sub").join("old.md")).unwrap(),
            "old"
        );
        // 同名冲突：新目录版本胜出，旧版本备份在 legacy-conflicts/<旧目录名>/ 下。
        assert_eq!(
            fs::read_to_string(current.join("diff.json")).unwrap(),
            "current-version"
        );
        assert_eq!(
            fs::read_to_string(
                root.path()
                    .join(LEGACY_CONFLICTS_DIR)
                    .join(LEGACY_META_DIR)
                    .join("diff.json")
            )
            .unwrap(),
            "legacy-version"
        );
        // 同名一致：旧副本已丢弃（内容仍在新目录）。
        assert!(!legacy.join("same.json").exists());
        assert_eq!(fs::read_to_string(current.join("same.json")).unwrap(), "{}");
        // 合并后旧目录空壳被清掉。
        assert!(!root.has(LEGACY_META_DIR));
    }

    /// G4：新侧独有的文件不得被碰，且合并可重跑（第二次已无旧目录 → 零动作）。
    #[test]
    fn merge_keeps_target_only_files_and_is_idempotent() {
        let root = TempRoot::new("g4-idem");
        root.seed(META_DIR, "current");
        root.seed(LEGACY_META_DIR, "legacy");
        let current = root.path().join(META_DIR);
        fs::write(current.join("new-only.md"), "new").unwrap();

        migrate_project_dirs(root.path()).unwrap();
        let second = migrate_project_dirs(root.path()).unwrap();

        assert_eq!(
            fs::read_to_string(current.join("new-only.md")).unwrap(),
            "new"
        );
        assert!(second.is_noop(), "第二次应零动作");
        assert_eq!(root.marker(META_DIR), "current");
    }

    /// G4 回滚：合并失败时搬入/备份的文件逆序撤回旧目录。
    #[test]
    fn rollback_merges_restores_moved_in_and_backed_up_files() {
        let root = TempRoot::new("g4-rollback");
        root.seed(META_DIR, "current");
        root.seed(LEGACY_META_DIR, "legacy");
        let legacy = root.path().join(LEGACY_META_DIR);
        let current = root.path().join(META_DIR);
        fs::create_dir_all(legacy.join("sub")).unwrap();
        fs::write(legacy.join("sub").join("old.md"), "old").unwrap();
        fs::write(legacy.join("diff.json"), "legacy-version").unwrap();
        fs::write(current.join("diff.json"), "current-version").unwrap();

        let mut record = MergeRecord::default();
        merge_legacy_into_target(root.path(), LEGACY_META_DIR, META_DIR, &mut record).unwrap();
        assert!(
            !legacy.join("sub").join("old.md").exists(),
            "合并后旧侧文件应已搬走"
        );

        let (rolled_back, failed) = rollback_merges(root.path(), &[record]);

        // 搬入 1 个（sub/old.md）+ 备份 2 个（marker.txt、diff.json）均应撤回。
        assert_eq!(rolled_back, 3);
        assert!(failed.is_empty(), "正常合并回滚不应有失败项");
        assert_eq!(
            fs::read_to_string(legacy.join("sub").join("old.md")).unwrap(),
            "old"
        );
        assert_eq!(
            fs::read_to_string(legacy.join("diff.json")).unwrap(),
            "legacy-version"
        );
        assert_eq!(root.marker(LEGACY_META_DIR), "legacy");
        assert!(
            !current.join("sub").join("old.md").exists(),
            "回滚后新目录不得残留搬入文件"
        );
        assert_eq!(
            fs::read_to_string(current.join("diff.json")).unwrap(),
            "current-version",
            "新目录版本不受影响"
        );
    }

    // ── R-4v2：Capabilities 精简与 assetProtocol 作用域契约 ───────────────

    #[test]
    fn capabilities_default_excludes_unused_window_creation_permissions() {
        let cap_path = Path::new(env!("CARGO_MANIFEST_DIR")).join("capabilities/default.json");
        let raw = fs::read_to_string(&cap_path).expect("read capabilities/default.json");
        let parsed: serde_json::Value =
            serde_json::from_str(&raw).expect("parse capabilities/default.json");
        let permissions = parsed
            .get("permissions")
            .and_then(|v| v.as_array())
            .expect("permissions array");
        for forbidden in [
            "core:window:allow-create",
            "core:webview:allow-create-webview-window",
        ] {
            assert!(
                !permissions.iter().any(|p| p.as_str() == Some(forbidden)),
                "capabilities/default.json 不得包含未使用的高危窗口创建权限: {forbidden}"
            );
        }
    }

    #[test]
    fn capabilities_default_http_scope_denies_ssrf_targets_and_preserves_local_ollama_http() {
        let cap_path = Path::new(env!("CARGO_MANIFEST_DIR")).join("capabilities/default.json");
        let raw = fs::read_to_string(&cap_path).expect("read capabilities/default.json");
        let parsed: serde_json::Value =
            serde_json::from_str(&raw).expect("parse capabilities/default.json");
        let permissions = parsed
            .get("permissions")
            .and_then(|v| v.as_array())
            .expect("permissions array");
        let http_entry = permissions
            .iter()
            .find(|p| p.get("identifier").and_then(|id| id.as_str()) == Some("http:default"))
            .expect("http:default scoped permission");

        let allow_urls: Vec<&str> = http_entry
            .get("allow")
            .and_then(|v| v.as_array())
            .expect("http:default allow array")
            .iter()
            .filter_map(|e| e.get("url").and_then(|u| u.as_str()))
            .collect();
        let deny_urls: Vec<&str> = http_entry
            .get("deny")
            .and_then(|v| v.as_array())
            .expect("http:default deny array")
            .iter()
            .filter_map(|e| e.get("url").and_then(|u| u.as_str()))
            .collect();

        assert!(
            !allow_urls.contains(&"https://**"),
            "http:default allow 不得包含非标准 URLPattern 通配 https://**"
        );
        for required_allow in [
            "http://localhost:*",
            "http://(127\\.\\d{1,3}\\.\\d{1,3}\\.\\d{1,3}):*",
            "http://(10\\.\\d{1,3}\\.\\d{1,3}\\.\\d{1,3}):*",
            "http://(172\\.(?:1[6-9]|2\\d|3[01])\\.\\d{1,3}\\.\\d{1,3}):*",
            "http://(192\\.168\\.\\d{1,3}\\.\\d{1,3}):*",
            "http://(\\[::1\\]):*",
            "http://*.local:*",
        ] {
            assert!(
                allow_urls.contains(&required_allow),
                "http:default allow 必须保留本地 Ollama/LAN 白名单: {required_allow}"
            );
        }

        for required_deny in [
            "https://localhost",
            "https://localhost:*",
            "https://*.local",
            "https://*.internal",
            "https://(127\\.\\d{1,3}\\.\\d{1,3}\\.\\d{1,3})",
            "https://(10\\.\\d{1,3}\\.\\d{1,3}\\.\\d{1,3})",
            "https://(172\\.(?:1[6-9]|2\\d|3[01])\\.\\d{1,3}\\.\\d{1,3})",
            "https://(192\\.168\\.\\d{1,3}\\.\\d{1,3})",
            "https://(169\\.254\\.\\d{1,3}\\.\\d{1,3})",
            "https://(100\\.(?:6[4-9]|[7-9]\\d|1[01]\\d|12[0-7])\\.\\d{1,3}\\.\\d{1,3})",
            "https://(\\[::1\\])",
            "http://(169\\.254\\.\\d{1,3}\\.\\d{1,3})",
            "http://(100\\.(?:6[4-9]|[7-9]\\d|1[01]\\d|12[0-7])\\.\\d{1,3}\\.\\d{1,3})",
            "http://(0\\.\\d{1,3}\\.\\d{1,3}\\.\\d{1,3})",
            "http://*.internal",
            "https://(2(?:2[4-9]|[34]\\d|5[0-5])\\.\\d{1,3}\\.\\d{1,3}\\.\\d{1,3})",
            "http://(2(?:2[4-9]|[34]\\d|5[0-5])\\.\\d{1,3}\\.\\d{1,3}\\.\\d{1,3})",
            "https://(\\[[fF]{2}[0-9a-fA-F:]*\\])",
            "https://(\\[2002:[^\\]]*\\])",
            "https://(\\[0*:0*:0*:0*:0*:[fF]{4}:[^\\]]+\\])",
        ] {
            assert!(
                deny_urls.contains(&required_deny),
                "http:default deny 必须封堵 SSRF 内网/回环/元数据网段: {required_deny}"
            );
        }
    }

    #[test]
    fn tauri_conf_asset_protocol_scope_excludes_wildcard_all() {
        let conf_path = Path::new(env!("CARGO_MANIFEST_DIR")).join("tauri.conf.json");
        let raw = fs::read_to_string(&conf_path).expect("read tauri.conf.json");
        let parsed: serde_json::Value = serde_json::from_str(&raw).expect("parse tauri.conf.json");
        let asset_protocol = parsed
            .pointer("/app/security/assetProtocol")
            .expect("app.security.assetProtocol");
        assert_eq!(
            asset_protocol.get("enable").and_then(|v| v.as_bool()),
            Some(true),
            "assetProtocol.enable 须保持启用以便按项目动态放行"
        );
        let scope = asset_protocol
            .get("scope")
            .and_then(|v| v.as_array())
            .expect("assetProtocol.scope array");
        assert!(
            !scope.iter().any(|entry| entry.as_str() == Some("**")),
            "assetProtocol.scope 不得包含全盘通配 \"**\""
        );
        assert!(
            scope.is_empty(),
            "assetProtocol.scope 静态白名单应为空，由项目打开/创建时动态放行: {scope:?}"
        );
        let csp = parsed
            .pointer("/app/security/csp")
            .and_then(|v| v.as_str())
            .expect("app.security.csp");
        assert!(
            !csp.contains("worker-src 'self' blob: data:") && !csp.contains(" data:;"),
            "AUD-S07: CSP worker-src 不得放行 data: URI: {csp}"
        );
    }

    #[test]
    fn create_project_impl_rejects_traversal_reserved_names_and_bad_parent_paths() {
        let _serial = crate::agent_gate::gate_test_serial();
        let parent = TempRoot::new("r2-s13-proj");
        let parent_str = parent.path().to_string_lossy().to_string();

        for bad_name in [
            "",
            "   ",
            " lead",
            "trail ",
            ".",
            "..",
            "../escape",
            "a/b",
            r"a\b",
            "CON",
            "nul.md",
            "COM1",
            "bad.",
            "a:b",
            "a\0b",
        ] {
            assert!(
                create_project_impl(bad_name.to_string(), parent_str.clone()).is_err(),
                "非法项目名必须拒绝: {bad_name:?}"
            );
        }

        for bad_parent in [
            "".to_string(),
            "   ".to_string(),
            format!("{parent_str}\0tail"),
            format!("{parent_str}/../escape"),
        ] {
            assert!(
                create_project_impl("valid-book".to_string(), bad_parent.clone()).is_err(),
                "非法父路径必须拒绝: {bad_parent:?}"
            );
        }

        // 若首个已存在祖先是普通文件或符号链接/Junction，即使父路径下含多层尚未创建的子目录也必须拒绝。
        let blocker_file = parent.path().join("not-a-dir");
        fs::write(&blocker_file, "x").unwrap();
        let under_file = blocker_file.join("nested").join("sub");
        assert!(create_project_impl(
            "valid-book".to_string(),
            under_file.to_string_lossy().into()
        )
        .is_err());

        let outside = TempRoot::new("r2-s13-outside");
        let link_ancestor = parent.path().join("linked-ancestor");
        #[cfg(unix)]
        let linked = std::os::unix::fs::symlink(outside.path(), &link_ancestor).is_ok();
        #[cfg(windows)]
        let linked = std::os::windows::fs::symlink_dir(outside.path(), &link_ancestor).is_ok()
            || std::process::Command::new("cmd")
                .args([
                    "/c",
                    "mklink",
                    "/J",
                    &link_ancestor.to_string_lossy(),
                    &outside.path().to_string_lossy(),
                ])
                .stdout(std::process::Stdio::null())
                .stderr(std::process::Stdio::null())
                .status()
                .is_ok_and(|s| s.success());
        if linked {
            let nested_under_link = link_ancestor.join("uncreated").join("deep");
            assert!(
                create_project_impl(
                    "valid-book".to_string(),
                    nested_under_link.to_string_lossy().into(),
                )
                .is_err(),
                "经由符号链接/Junction 祖先建目录必须拒绝"
            );
            assert!(!outside.path().join("uncreated").exists());
            #[cfg(windows)]
            let _ = fs::remove_dir(&link_ancestor);
        }
    }

    #[test]
    fn create_project_impl_rejects_higher_ancestor_symlink_through_existing_subdir() {
        let _serial = crate::agent_gate::gate_test_serial();
        let parent = TempRoot::new("r3-proj-high-link");
        let outside = TempRoot::new("r3-proj-high-outside");
        let existing_sub = outside.path().join("existing-real-dir");
        fs::create_dir_all(&existing_sub).unwrap();

        let link_ancestor = parent.path().join("linked-high-ancestor");
        #[cfg(unix)]
        let linked = std::os::unix::fs::symlink(outside.path(), &link_ancestor).is_ok();
        #[cfg(windows)]
        let linked = std::os::windows::fs::symlink_dir(outside.path(), &link_ancestor).is_ok()
            || std::process::Command::new("cmd")
                .args([
                    "/c",
                    "mklink",
                    "/J",
                    &link_ancestor.to_string_lossy(),
                    &outside.path().to_string_lossy(),
                ])
                .stdout(std::process::Stdio::null())
                .stderr(std::process::Stdio::null())
                .status()
                .is_ok_and(|s| s.success());

        if linked {
            // 首个已存在祖先 existing-real-dir 是普通目录，但更高层祖先 linked-high-ancestor 是软链/Junction；
            // 必须沿完整祖先链继续向上回溯并拦截，绝不可在首个已存在目录处短路放行。
            let nested_under_existing = link_ancestor
                .join("existing-real-dir")
                .join("uncreated")
                .join("deep");
            let err = create_project_impl(
                "escape-book".to_string(),
                nested_under_existing.to_string_lossy().into(),
            )
            .expect_err("高层祖先为符号链接/Junction 时必须拒绝建项目");
            assert!(err.contains("符号链接或重解析点"), "{err}");
            assert!(!existing_sub.join("uncreated").exists());
            #[cfg(windows)]
            let _ = fs::remove_dir(&link_ancestor);
        }
    }

    #[test]
    fn create_project_impl_bootstraps_schema_valid_novel_status_json() {
        let _serial = crate::agent_gate::gate_test_serial();
        let parent = TempRoot::new("proj-status-bootstrap");
        let target = parent.path().join("fresh-novel");

        let project =
            create_project_impl("fresh-novel".to_string(), target.to_string_lossy().into())
                .expect("create_project_impl should succeed");

        let status_path = PathBuf::from(&project.path)
            .join(".novel")
            .join("status.json");
        assert!(status_path.is_file(), ".novel/status.json must be created");
        let raw = fs::read_to_string(&status_path).expect("read status.json");
        let parsed: serde_json::Value = serde_json::from_str(&raw).expect("valid JSON");

        assert_eq!(parsed["schema_version"], "1");
        assert_eq!(parsed["source"], "deep_chapter_generation");
        assert_eq!(parsed["status"], "completed");
        assert!(parsed["active_step_index"].is_null());
        assert_eq!(parsed["current_task"]["task_id"], "tsk-project-bootstrap");
        assert_eq!(parsed["current_task"]["status"], "completed");
        assert_eq!(parsed["draft"]["draft_status"], "pending");
        assert_eq!(parsed["canon_migration"], "dual");
        assert!(
            parsed.get("project_path").is_none(),
            "status.json 严禁包含多余 project_path 字段"
        );
    }

    #[cfg(windows)]
    #[test]
    fn project_open_and_reveal_guards_reject_windows_junction() {
        struct Cleanup {
            junction: PathBuf,
        }
        impl Drop for Cleanup {
            fn drop(&mut self) {
                let _ = std::fs::remove_dir(&self.junction);
            }
        }

        let root = TempRoot::new("proj-junction-guard");
        let outside = root.path().join("outside");
        let linked_proj = root.path().join("linked_proj");
        let safe_proj = root.path().join("safe_proj");
        let reveal_junction = safe_proj.join("linked_sub");
        fs::create_dir_all(&outside).unwrap();
        fs::create_dir_all(&safe_proj).unwrap();
        fs::write(outside.join("schema.md"), "# outside").unwrap();
        fs::write(outside.join("note.md"), "secret").unwrap();

        let _c1 = Cleanup {
            junction: linked_proj.clone(),
        };
        let _c2 = Cleanup {
            junction: reveal_junction.clone(),
        };

        let st1 = std::process::Command::new("cmd")
            .args(["/C", "mklink", "/J"])
            .arg(&linked_proj)
            .arg(&outside)
            .status()
            .expect("mklink linked_proj");
        assert!(st1.success());

        let st2 = std::process::Command::new("cmd")
            .args(["/C", "mklink", "/J"])
            .arg(&reveal_junction)
            .arg(&outside)
            .status()
            .expect("mklink reveal_junction");
        assert!(st2.success());

        assert!(
            assert_project_open_path_safe(&linked_proj).is_err(),
            "project open guard must reject junction project root"
        );
        assert!(
            assert_file_reveal_path_safe(&reveal_junction.join("note.md")).is_err(),
            "file reveal guard must reject junction path segment"
        );
        assert!(
            assert_project_open_path_safe(&safe_proj).is_ok(),
            "clean project root must be allowed"
        );
    }

    #[test]
    fn create_and_open_reject_fs_scope_credential_root_before_mutations() {
        let _serial = crate::agent_gate::gate_test_serial();
        let parent = TempRoot::new("proj-fs-scope-cred");

        let cred_parent = parent.path().join(".ssh");
        let create_err =
            create_project_impl("book".to_string(), cred_parent.to_string_lossy().into())
                .expect_err("credential dir parent must be rejected before mkdir");
        assert!(create_err.contains("FS_SCOPE_DENIED"), "{create_err}");
        assert!(
            !cred_parent.exists(),
            "create_project_impl must not create directories when fs_scope rejects root"
        );

        let existing_cred_proj = parent.path().join("wrapped").join(".ssh");
        fs::create_dir_all(&existing_cred_proj).unwrap();
        fs::write(existing_cred_proj.join("schema.md"), "# trap").unwrap();
        let open_err = prepare_project_open(&existing_cred_proj.to_string_lossy())
            .expect_err("prepare_project_open must reject credential project root");
        assert!(open_err.contains("FS_SCOPE_DENIED"), "{open_err}");
        assert!(
            !existing_cred_proj.join(KNOWLEDGE_DIR).exists(),
            "prepare_project_open must not auto-create QM dir when fs_scope rejects root"
        );
    }

    #[test]
    fn open_project_folder_and_open_file_location_enforce_fs_scope_and_fail_closed_bind() {
        let _serial = crate::agent_gate::gate_test_serial();
        let root = TempRoot::new("std002-009-guards");

        let unregistered_md_dir = root.path().join("unregistered_notes");
        fs::create_dir_all(&unregistered_md_dir).unwrap();
        let unregistered_file = unregistered_md_dir.join("note.md");
        fs::write(&unregistered_file, "# standalone markdown").unwrap();
        let unregistered_missing = unregistered_md_dir.join("missing.md");

        let denied_dir = root.path().join("app_data_denied");
        fs::create_dir_all(&denied_dir).unwrap();
        fs::write(denied_dir.join("schema.md"), "# denied").unwrap();
        fs::create_dir_all(denied_dir.join(KNOWLEDGE_DIR)).unwrap();

        let registered_proj = root.path().join("registered_book");
        fs::create_dir_all(&registered_proj).unwrap();
        fs::write(registered_proj.join("schema.md"), "# ok").unwrap();
        fs::create_dir_all(registered_proj.join(KNOWLEDGE_DIR)).unwrap();
        let registered_file = registered_proj.join(KNOWLEDGE_DIR).join("ch1.md");
        fs::write(&registered_file, "chapter 1").unwrap();

        // 1) 未注册目录即使含 .md 文件，也必须被拒绝，且绝不可自动生成 schema.md 或 QM/。
        crate::fs_scope::with_test_scope_override(true, None, || {
            let err_folder =
                validate_open_project_folder_target(&unregistered_md_dir.to_string_lossy())
                    .expect_err("unregistered folder with .md must be denied");
            assert!(err_folder.contains("FS_SCOPE_DENIED"), "{err_folder}");
            assert!(
                !unregistered_md_dir.join("schema.md").exists(),
                "unregistered folder must not get auto-created schema.md"
            );
            assert!(
                !unregistered_md_dir.join(KNOWLEDGE_DIR).exists(),
                "unregistered folder must not get auto-created QM/"
            );

            // 2) open_file_location 对未授权的已存在与不存在文件必须一致返回 FS_SCOPE_DENIED，禁止存在性探测。
            let err_existing =
                validate_open_file_location_target(&unregistered_file.to_string_lossy())
                    .expect_err("unregistered existing file must be denied");
            assert!(err_existing.contains("FS_SCOPE_DENIED"), "{err_existing}");
            let err_missing =
                validate_open_file_location_target(&unregistered_missing.to_string_lossy())
                    .expect_err("unregistered missing file must be denied before exists()");
            assert!(err_missing.contains("FS_SCOPE_DENIED"), "{err_missing}");
        });

        // 3) deny_roots（如 app_data_dir）命中时即使目录含 schema.md 与 QM/ 也必须拒绝，且 bind_gate_project_root 失败返回 Err。
        let override_dirs = crate::fs_scope::AppDirs {
            app_data_dir: Some(denied_dir.clone()),
            ..Default::default()
        };
        crate::fs_scope::with_test_scope_override(true, Some(override_dirs), || {
            let err_denied_folder =
                validate_open_project_folder_target(&denied_dir.to_string_lossy())
                    .expect_err("app_data_dir deny root must be denied");
            assert!(
                err_denied_folder.contains("FS_SCOPE_DENIED"),
                "{err_denied_folder}"
            );

            // 先准备一个合法已打开项目根并校验放行。
            prepare_project_open(&registered_proj.to_string_lossy())
                .expect("valid project root should register and open");
            let prev_gate_root = crate::agent_gate::active_gate_project_root();

            // bind_gate_project_root 遇到拒收根或不存在路径时必须 fail-closed 返回 Err 且不污染 active_gate_project_root。
            let bind_err = bind_gate_project_root(&denied_dir)
                .expect_err("bind_gate_project_root must fail closed on denied root");
            assert!(bind_err.contains("FS_SCOPE_DENIED"), "{bind_err}");
            assert_eq!(
                crate::agent_gate::active_gate_project_root(),
                prev_gate_root
            );

            let missing_root = root.path().join("does_not_exist");
            assert!(bind_gate_project_root(&missing_root).is_err());
            assert_eq!(
                crate::agent_gate::active_gate_project_root(),
                prev_gate_root
            );

            // 已注册项目根可正常通过 open_project_folder 与 open_file_location 目标校验。
            let ok_folder = validate_open_project_folder_target(&registered_proj.to_string_lossy())
                .expect("registered project root should pass open_project_folder guard");
            assert_eq!(ok_folder, fs::canonicalize(&registered_proj).unwrap());

            let ok_file = validate_open_file_location_target(&registered_file.to_string_lossy())
                .expect("registered project file should pass open_file_location guard");
            assert_eq!(ok_file, fs::canonicalize(&registered_file).unwrap());
        });
    }

    #[test]
    fn aud_s03_validate_and_migrate_reject_symlink_and_reparse_escapes() {
        let outside = TempRoot::new("aud-s03-outside");
        let outside_missing = outside.path().join("never-create-here");

        // 1) Dangling symlink/reparse point at schema.md must be rejected without writing outside.
        let proj_schema = TempRoot::new("aud-s03-schema");
        fs::create_dir_all(proj_schema.path().join(KNOWLEDGE_DIR)).unwrap();
        let schema_link = proj_schema.path().join("schema.md");
        #[cfg(unix)]
        let linked_schema = std::os::unix::fs::symlink(&outside_missing, &schema_link).is_ok();
        #[cfg(windows)]
        let linked_schema = std::os::windows::fs::symlink_file(&outside_missing, &schema_link)
            .is_ok()
            || std::process::Command::new("cmd")
                .args([
                    "/c",
                    "mklink",
                    "/J",
                    &schema_link.to_string_lossy(),
                    &outside_missing.to_string_lossy(),
                ])
                .stdout(std::process::Stdio::null())
                .stderr(std::process::Stdio::null())
                .status()
                .is_ok_and(|s| s.success());
        if linked_schema {
            let err = validate_wiki_project_root(proj_schema.path())
                .expect_err("dangling schema.md symlink/reparse must be rejected");
            assert!(err.contains("符号链接或重解析点"), "{err}");
            assert!(
                !outside_missing.exists(),
                "must never write through dangling schema.md symlink"
            );
            #[cfg(windows)]
            let _ = fs::remove_dir(&schema_link).or_else(|_| fs::remove_file(&schema_link));
        }

        // 2) Migration merge must reject symlink/junction subdir inside target QM/ before moving files.
        let proj_mig = TempRoot::new("aud-s03-migrate");
        let legacy_sub = proj_mig.path().join(LEGACY_KNOWLEDGE_DIR).join("escape");
        fs::create_dir_all(&legacy_sub).unwrap();
        fs::write(legacy_sub.join("secret.md"), "payload").unwrap();
        let target_qm = proj_mig.path().join(KNOWLEDGE_DIR);
        fs::create_dir_all(&target_qm).unwrap();
        let target_escape = target_qm.join("escape");
        #[cfg(unix)]
        let linked_dir = std::os::unix::fs::symlink(outside.path(), &target_escape).is_ok();
        #[cfg(windows)]
        let linked_dir = std::os::windows::fs::symlink_dir(outside.path(), &target_escape).is_ok()
            || std::process::Command::new("cmd")
                .args([
                    "/c",
                    "mklink",
                    "/J",
                    &target_escape.to_string_lossy(),
                    &outside.path().to_string_lossy(),
                ])
                .stdout(std::process::Stdio::null())
                .stderr(std::process::Stdio::null())
                .status()
                .is_ok_and(|s| s.success());
        if linked_dir {
            let err = migrate_project_dirs(proj_mig.path())
                .expect_err("migration merge into symlink/junction subdir must fail");
            assert!(err.contains("符号链接或重解析点"), "{err}");
            assert!(
                !outside.path().join("secret.md").exists(),
                "migration must not move files outside project via symlink/junction"
            );
            #[cfg(windows)]
            let _ = fs::remove_dir(&target_escape);
        }
    }
}
