// SPDX-License-Identifier: GPL-3.0-only

use super::fs_archive::extract_html_file;
pub use super::fs_atomic_batch::do_write_files_atomic;
use super::fs_atomic_batch::physical_rollback_key;
pub(crate) use super::fs_atomic_batch::write_atomic_physical_bytes;
use super::fs_dialog::{
    open_dialog_launcher, run_fs_pick_open, run_fs_pick_save, save_dialog_launcher,
};
pub use super::fs_dialog::{FsPickFilter, FsPickOpenOptions, FsPickOpenResult, FsPickSaveOptions};
use super::fs_office::{extract_epub_text, extract_office_text};
use super::fs_transfer::check_target_not_symlink_or_reparse;
pub(crate) use super::fs_transfer::remove_regular_file_if_unchanged;
pub use super::fs_transfer::{
    do_archive_and_remove_entity_page, do_copy_directory, do_copy_file, do_delete_file,
    do_delete_file_if_unchanged,
};
pub use super::fs_wiki_related::do_find_related_wiki_pages;
use crate::err_ctx::{OptionCtxExt, ResultCtxExt};
use crate::panic_guard::run_guarded;
use crate::types::wiki::FileNode;
use std::fs;
use std::io::{ErrorKind, Read};
use std::path::{Path, PathBuf};

// PDF 域（PDFium 绑定 / 动态库解析 / PDF 文本提取）已 verbatim 下沉至
// `fs_pdf.rs`（S5 拆分）。此处重导出保持既有调用路径不变。
#[cfg(test)]
pub use super::fs_pdf::pdfium_dynamic_library_present;
pub use super::fs_pdf::set_resource_dir_hint;
pub(crate) use super::fs_pdf::{extract_pdf_text, lock_pdfium, pdfium, RESOURCE_DIR_HINT};

/// Known binary formats that need special extraction
const OFFICE_EXTS: &[&str] = &["docx", "pptx", "odt", "odp"];
const IMAGE_EXTS: &[&str] = &[
    "png", "jpg", "jpeg", "gif", "webp", "bmp", "ico", "tiff", "tif", "avif", "heic", "heif", "svg",
];
const MEDIA_EXTS: &[&str] = &[
    "mp4", "webm", "mov", "avi", "mkv", "flv", "wmv", "m4v", "mp3", "wav", "ogg", "flac", "aac",
    "m4a", "wma",
];
const LEGACY_DOC_EXTS: &[&str] = &[
    "doc", "xls", "xlsx", "ods", "ppt", "pages", "numbers", "key",
];

/// Bumped whenever the cached extraction output for any format might
/// change semantics (parser version, extraction rules, …). The value is
/// baked into the cache key (`{name}.v{N}.txt` in `cache_path_for`), so a
/// bump makes every pre-existing cache entry naturally miss and forces
/// re-extraction — no manual cache invalidation needed.
const EXTRACTOR_VERSION: u32 = 2;

use super::fs_storage_path::reject_unsafe_storage_path;
pub(crate) use super::fs_storage_path::{resolve_project_storage_path, KNOWLEDGE_DIR};
#[cfg(test)]
use super::fs_storage_path::{
    resolve_project_storage_path_with_exists, resolve_project_storage_path_with_root_and_exists,
    strip_project_root_prefix, virtualize_project_storage_path_with_root,
};
pub(super) use super::fs_storage_path::{virtualize_project_storage_path, LEGACY_KNOWLEDGE_DIR};

type TextExtractorFn = fn(&str) -> Result<String, String>;

/// B3 提取器注册表: ext→统一签名提取器。读/预处理两处分派共用同一张表,
/// 新增文本格式只需在此登记, 不再双处同步 match。office 多扩展名集合、
/// image/media 占位与兑底语义不同, 保留在各自分派处。
const TEXT_EXTRACTORS: &[(&str, TextExtractorFn)] = &[
    ("pdf", extract_pdf_text),
    ("epub", extract_epub_text),
    ("html", extract_html_file),
    ("htm", extract_html_file),
];

fn lookup_text_extractor(ext: &str) -> Option<TextExtractorFn> {
    TEXT_EXTRACTORS
        .iter()
        .find(|(e, _)| *e == ext)
        .map(|(_, f)| *f)
}

/// SEC-PATH-SSRF：校验目标路径及作用域内祖先链不包含符号链接或 Windows 名称代理重解析点。
pub(crate) fn assert_safe_fs_path(path: &Path) -> Result<(), String> {
    let active_root = crate::agent_gate::active_gate_project_root_cached();
    crate::agent_gate_policy::assert_no_symlink_or_reparse_in_scope_cached(
        path,
        active_root.as_ref(),
    )
}

/// 对已解析路径执行作用域与符号链接/重解析点守卫（保持严格检查顺序）。
pub(super) fn guard_fs_path(path: &Path, access: crate::fs_scope::Access) -> Result<(), String> {
    crate::fs_scope::assert_path(path, access)?;
    assert_safe_fs_path(path)
}

/// 解析存储别名并完成作用域与符号链接/重解析点守卫。
pub(super) fn resolve_and_guard_fs_path(
    raw: &str,
    access: crate::fs_scope::Access,
) -> Result<PathBuf, String> {
    let resolved = resolve_project_storage_path(raw)?;
    let p = Path::new(&resolved);
    guard_fs_path(p, access)?;
    Ok(PathBuf::from(resolved))
}

/// 仅供集成测试在无 `#[cfg(test)]` 编译条件下显式注册测试项目根，严禁暴露为 Tauri IPC 命令。
#[doc(hidden)]
pub fn register_fs_scope_project_root_for_test(root: &Path) -> Result<(), String> {
    crate::fs_scope::init_app_dirs(crate::fs_scope::AppDirs::default());
    crate::fs_scope::register_project_root(root)
}

/// 仅供集成测试在无 `#[cfg(test)]` 编译条件下显式授权临时目录子树，严禁暴露为 Tauri IPC 命令。
#[doc(hidden)]
pub fn grant_fs_scope_dir_for_test(dir: &Path) -> Result<(), String> {
    crate::fs_scope::init_app_dirs(crate::fs_scope::AppDirs::default());
    crate::fs_scope::grant_dir_subtree(dir)
}

/// Core logic for `read_file`, callable from both Tauri commands and Axum handlers.
pub fn do_read_file(path: &str) -> Result<String, String> {
    run_guarded("read_file", || {
        let p = resolve_and_guard_fs_path(path, crate::fs_scope::Access::Read)?;
        let path = p.to_string_lossy();
        let ext = p
            .extension()
            .and_then(|e| e.to_str())
            .unwrap_or("")
            .to_lowercase();

        let may_have_cache = lookup_text_extractor(&ext).is_some()
            || OFFICE_EXTS.contains(&ext.as_str())
            || is_plain_text_ext(&ext);
        if may_have_cache {
            if let Some(cached) = read_cache(&p) {
                return Ok(cached);
            }
        }

        // B3: 注册表命中的格式先走统一提取器 (原 pdf/epub/html/doc 分支等价迁移)
        if let Some(extract) = lookup_text_extractor(&ext) {
            return extract(&path);
        }

        match ext.as_str() {
            e if OFFICE_EXTS.contains(&e) => extract_office_text(&path, e),
            e if IMAGE_EXTS.contains(&e) => {
                let size = fs::metadata(&p)
                    .ctx_quoted("Failed to stat image file", &path)?
                    .len();
                Ok(format!(
                    "[Image: {} ({:.1} KB)]",
                    p.file_name().unwrap_or_default().to_string_lossy(),
                    size as f64 / 1024.0
                ))
            }
            e if MEDIA_EXTS.contains(&e) => {
                let size = fs::metadata(&p)
                    .ctx_quoted("Failed to stat media file", &path)?
                    .len();
                Ok(format!(
                    "[Media: {} ({:.1} MB)]",
                    p.file_name().unwrap_or_default().to_string_lossy(),
                    size as f64 / 1048576.0
                ))
            }
            e if LEGACY_DOC_EXTS.contains(&e) => Ok(format!(
                "[Document: {} \u{2014} text extraction not supported for .{} format]",
                p.file_name().unwrap_or_default().to_string_lossy(),
                e
            )),
            e if is_plain_text_ext(e) => read_plain_text_file(&path),
            _ => match fs::read_to_string(&p) {
                Ok(content) => Ok(content),
                Err(e) if e.kind() == ErrorKind::NotFound => {
                    Err(format!("File does not exist: '{}'", path))
                }
                Err(e) if e.kind() == ErrorKind::InvalidData => {
                    Err(format!("INVALID_UTF8: '{}'", path))
                }
                Err(e) => Err(format!(
                    "Failed to read file '{}' as text: {} (likely binary, locked, or non-UTF-8)",
                    path, e,
                )),
            },
        }
    })
}

#[tauri::command]
pub async fn read_file(path: String, exact_utf8: Option<bool>) -> Result<String, String> {
    crate::panic_guard::run_guarded_async("read_file", async move {
        crate::app_lock::require_unlocked_async().await?;
        crate::panic_guard::run_guarded_blocking("read_file", move || {
            if exact_utf8.unwrap_or(false) {
                let p = resolve_and_guard_fs_path(&path, crate::fs_scope::Access::Read)?;
                let path = p.to_string_lossy();
                fs::read_to_string(&p).map_err(|err| match err.kind() {
                    ErrorKind::NotFound => format!("ENOENT: '{path}'"),
                    ErrorKind::InvalidData => format!("INVALID_UTF8: '{path}'"),
                    _ => format!("Failed to read exact UTF-8 from '{path}': {err}"),
                })
            } else {
                do_read_file(&path)
            }
        })
        .await
    })
    .await
}

/// Core logic for `preprocess_file`, callable from both Tauri commands and Axum handlers.
pub fn do_preprocess_file(path: &str) -> Result<String, String> {
    run_guarded("preprocess_file", || {
        let p = resolve_and_guard_fs_path(path, crate::fs_scope::Access::Read)?;
        let path = p.to_string_lossy();
        let ext = p
            .extension()
            .and_then(|e| e.to_str())
            .unwrap_or("")
            .to_lowercase();

        let text = match lookup_text_extractor(&ext) {
            // B3: 注册表统一提取 (原 pdf/epub/html/doc 分支等价迁移)
            Some(extract) => extract(&path)?,
            None => match ext.as_str() {
                e if OFFICE_EXTS.contains(&e) => extract_office_text(&path, e)?,
                e if is_plain_text_ext(e) => read_plain_text_file(&path)?,
                _ => return Ok("no preprocessing needed".to_string()),
            },
        };

        write_cache(&p, &text)?;
        Ok(text)
    })
}

/// Pre-process a file and cache the extracted text.
#[tauri::command]
pub async fn preprocess_file(path: String) -> Result<String, String> {
    crate::panic_guard::run_guarded_async("preprocess_file", async move {
        crate::app_lock::require_unlocked_async().await?;
        crate::panic_guard::run_guarded_blocking("preprocess_file", move || {
            do_preprocess_file(&path)
        })
        .await
    })
    .await
}

fn is_plain_text_ext(ext: &str) -> bool {
    matches!(ext, "txt" | "md" | "mdx")
}

fn read_plain_text_file(path: &str) -> Result<String, String> {
    let bytes = fs::read(path).ctx_quoted("Failed to read text file", path)?;
    Ok(decode_plain_text_bytes(bytes))
}

fn decode_plain_text_bytes(bytes: Vec<u8>) -> String {
    super::fs_archive::decode_plain_text_bytes(bytes)
}

/// Compute the cache file path for an original file. The key embeds
/// `EXTRACTOR_VERSION`, so a code change that alters extraction output
/// (new parser, new rules) invalidates *every* old cache simply by
/// changing the filename from `{name}.v{N}.txt` — the old files stay on
/// disk untouched but are never looked up again.
fn cache_path_for(original: &Path) -> std::path::PathBuf {
    let parent = original
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or(Path::new("."));
    let cache_dir = parent.join(".cache");
    let file_name = original.file_name().unwrap_or_default().to_string_lossy();
    let cache_key = format!("{}.v{}.txt", file_name, EXTRACTOR_VERSION);
    cache_dir.join(cache_key)
}

fn read_cache(original: &Path) -> Option<String> {
    let cache_path = cache_path_for(original);
    // Fast-path: single non-following symlink_metadata avoids ancestor walks & fs_scope checks
    // when no `.cache` entry exists (the common case for raw .md/.txt reads).
    let cache_meta = fs::symlink_metadata(&cache_path).ok()?;
    if crate::agent_gate_policy::metadata_is_symlink_or_reparse_point(&cache_meta)
        || !cache_meta.is_file()
    {
        return None;
    }
    // 安全不变量（STD-001）：读取缓存前必须校验读作用域与符号链接安全，且绝不创建目录或溢写到 temp_dir。
    guard_fs_path(&cache_path, crate::fs_scope::Access::Read).ok()?;
    let original_modified = fs::symlink_metadata(original).ok()?.modified().ok()?;
    let cache_modified = cache_meta.modified().ok()?;
    if cache_modified >= original_modified {
        fs::read_to_string(&cache_path).ok()
    } else {
        None
    }
}

fn write_cache(original: &Path, text: &str) -> Result<(), String> {
    let cache_path = cache_path_for(original);
    // 安全不变量（STD-001）：先检查路径与父链符号链接/重解析点（fail-closed），防止通过 .cache 链接逃逸。
    assert_safe_fs_path(&cache_path)?;
    // 若仅具备源文件只读权限（如 Grant::OpenFile 或 readonly_roots），干净跳过磁盘缓存写入，绝不建目录或回退 temp_dir。
    if crate::fs_scope::assert_path(&cache_path, crate::fs_scope::Access::Write).is_err() {
        return Ok(());
    }
    if let Some(parent) = cache_path.parent().filter(|p| !p.as_os_str().is_empty()) {
        let _ = check_target_not_symlink_or_reparse(parent, "cache dir")?;
        fs::create_dir_all(parent).ctx_quoted_path("Failed to create cache dir", parent)?;
        let _ = check_target_not_symlink_or_reparse(parent, "cache dir")?;
    }
    let _ = check_target_not_symlink_or_reparse(&cache_path, "cache file")?;
    crate::commands::file_sync::mark_app_write_path(&cache_path);
    fs::write(&cache_path, text).ctx("Failed to write cache")
}

#[path = "fs_mutation_lock.rs"]
mod fs_mutation_lock;
#[cfg(test)]
use fs_mutation_lock::FILE_MUTATION_LOCK;
pub(crate) use fs_mutation_lock::{
    lock_file_mutation_path, lock_file_mutation_paths, lock_file_mutations, FileMutationGuard,
    PathMutationGuard,
};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum WriteMode {
    Plain,
    Atomic,
}

pub(super) fn guard_write(p: &Path, raw_path: &str, mode: WriteMode) -> Result<(), String> {
    guard_fs_path(p, crate::fs_scope::Access::Write)?;
    // 守卫：正面写权威接线（草稿 accept / 用户回写权威审计）；仅在明确 Deny 时硬拒，
    // 不误拦 user-assets 的 RequireGate。
    if crate::canon::write_authority::may_write(
        crate::canon::write_authority::WriteSource::UserEdit,
        p,
    ) == crate::canon::write_authority::WriteDecision::Deny
    {
        return Err(format!("Write authority denied for '{}'", raw_path));
    }
    if matches!(mode, WriteMode::Plain)
        && crate::canon::write_authority::classify_target(p)
            == crate::canon::write_authority::WriteTarget::StatusJson
    {
        return Err(format!(
            "STATUS_JSON_REQUIRES_ATOMIC: '{}' must use write_file_atomic",
            raw_path
        ));
    }
    Ok(())
}

/// #202.3: 关键项目真源（`.novel/*.json`、`.niko-buddy/*.json` 与正式 `.md` 文档）
/// 即使经由 `WriteMode::Plain`（`write_file`）写入也强制走 `write_atomic_physical_bytes`
/// （temp + `sync_all` + rename），避免崩溃/掉电导致 0 字节或半截损坏。
fn requires_atomic_plain_write(p: &Path) -> bool {
    let norm = p.to_string_lossy().replace('\\', "/").to_ascii_lowercase();
    if norm.contains("/.cache/") || norm.starts_with(".cache/") {
        return false;
    }
    if norm.ends_with(".md") {
        return true;
    }
    if norm.ends_with(".json")
        && (norm.contains("/.novel/")
            || norm.starts_with(".novel/")
            || norm.contains("/.niko-buddy/")
            || norm.starts_with(".niko-buddy/"))
    {
        return true;
    }
    false
}

pub fn do_write_file(path: &str, contents: &str) -> Result<(), String> {
    do_write_file_with_origin(
        path,
        contents,
        super::file_sync_store::WriteOrigin::UiEditor,
    )
}

pub fn do_write_file_with_origin(
    path: &str,
    contents: &str,
    origin: super::file_sync_store::WriteOrigin,
) -> Result<(), String> {
    run_guarded("write_file", || {
        let path = resolve_project_storage_path(path)?;
        let p = Path::new(&path);
        let _mutation = lock_file_mutation_path(p)?;
        guard_write(p, &path, WriteMode::Plain)?;
        if let Some(parent) = p.parent() {
            fs::create_dir_all(parent).ctx_quoted("Failed to create parent dirs for", &path)?;
        }
        super::file_sync_store::mark_app_write_path_with_origin(p, origin);
        if requires_atomic_plain_write(p) {
            super::fs_atomic_batch::write_atomic_physical_bytes_with_origin(
                p,
                contents.as_bytes(),
                origin,
            )
            .ctx_quoted("Failed to atomically write file", &path)?;
        } else {
            fs::write(&path, contents).ctx_quoted("Failed to write file", &path)?;
        }
        super::file_sync_store::mark_app_write_path_with_origin(p, origin);
        crate::agent_gate::invalidate_rollback_ticket(&physical_rollback_key(p));
        Ok(())
    })
}

#[tauri::command]
pub async fn write_file(path: String, contents: String) -> Result<(), String> {
    crate::panic_guard::run_guarded_async("write_file", async move {
        crate::app_lock::require_unlocked_async().await?;
        crate::panic_guard::run_guarded_blocking("write_file", move || {
            do_write_file(&path, &contents)
        })
        .await
    })
    .await
}

/// Core logic for `append_file` — O(k) 增量追加文本（供 JSONL 指标与审计日志避免整文件重写）。
/// 沿用 `WriteMode::Plain` 守卫，严格拒绝 `.novel/status.json`（必须走 `write_file_atomic`）。
pub fn do_append_file(path: &str, contents: &str) -> Result<(), String> {
    run_guarded("append_file", || {
        super::fs_atomic_batch::do_append_file_inner(path, contents)
    })
}

#[tauri::command]
pub async fn append_file(path: String, contents: String) -> Result<(), String> {
    crate::panic_guard::run_guarded_async("append_file", async move {
        crate::app_lock::require_unlocked_async().await?;
        crate::panic_guard::run_guarded_blocking("append_file", move || {
            do_append_file(&path, &contents)
        })
        .await
    })
    .await
}

/// Core logic for `write_file_atomic`, callable from both Tauri commands and Axum handlers.
pub fn do_write_file_atomic(path: &str, contents: &str) -> Result<(), String> {
    run_guarded("write_file_atomic", || {
        let path = resolve_project_storage_path(path)?;
        let p = Path::new(&path);
        let _mutation = lock_file_mutation_path(p)?;
        guard_write(p, &path, WriteMode::Atomic)?;
        if p.file_name().is_none() {
            return Err(format!("Atomic write target has no file name: '{path}'"));
        }
        if let Some(parent) = p.parent().filter(|parent| !parent.as_os_str().is_empty()) {
            fs::create_dir_all(parent).ctx_quoted("Failed to create parent dirs for", &path)?;
        }

        write_atomic_physical_bytes(p, contents.as_bytes())?;
        crate::agent_gate::invalidate_rollback_ticket(&physical_rollback_key(p));
        Ok(())
    })
}

#[tauri::command]
pub async fn write_file_atomic(path: String, contents: String) -> Result<(), String> {
    crate::panic_guard::run_guarded_async("write_file_atomic", async move {
        crate::app_lock::require_unlocked_async().await?;
        crate::panic_guard::run_guarded_blocking("write_file_atomic", move || {
            do_write_file_atomic(&path, &contents)
        })
        .await
    })
    .await
}

/// 文件集写入：全部暂存就绪后逐个提交，失败时执行有条件的补偿。
#[tauri::command]
pub async fn write_files_atomic(
    files: Vec<(String, String)>,
    expected_contents: Option<Vec<Option<String>>>,
) -> Result<(), String> {
    crate::panic_guard::run_guarded_async("write_files_atomic", async move {
        crate::app_lock::require_unlocked_async().await?;
        crate::panic_guard::run_guarded_blocking("write_files_atomic", move || {
            do_write_files_atomic(&files, expected_contents.as_deref())
        })
        .await
    })
    .await
}

const MAX_TREE_NODES: usize = 20_000;

/// Core logic for `list_directory`, callable from both Tauri commands and Axum handlers.
pub fn do_list_directory(path: &str) -> Result<Vec<FileNode>, String> {
    do_list_directory_with_depth(path, None)
}

/// Core logic for `list_directory` with an optional traversal depth cap (`1..=30`, default `30`).
pub fn do_list_directory_with_depth(
    path: &str,
    max_depth: Option<usize>,
) -> Result<Vec<FileNode>, String> {
    run_guarded("list_directory", || {
        let p = resolve_and_guard_fs_path(path, crate::fs_scope::Access::Read)?;
        let path = p.to_string_lossy();
        let meta = match fs::symlink_metadata(&p) {
            Ok(meta) => meta,
            Err(e) if e.kind() == ErrorKind::NotFound => {
                return Err(format!("Path does not exist: '{}'", path));
            }
            Err(e) => {
                return Err(format!("Failed to stat directory '{}': {}", path, e));
            }
        };
        if crate::agent_gate_policy::metadata_is_symlink_or_reparse_point(&meta) {
            return Err(format!(
                "Refusing symlink or reparse point directory: '{}'",
                path
            ));
        }
        if !meta.is_dir() {
            return Err(format!("Path is not a directory: '{}'", path));
        }
        let nodes = build_tree_with_limit(&path, &p, max_depth, MAX_TREE_NODES)?;
        Ok(nodes)
    })
}

fn build_tree_with_limit(
    path: &str,
    p: &Path,
    max_depth: Option<usize>,
    max_nodes: usize,
) -> Result<Vec<FileNode>, String> {
    let depth_limit = max_depth.unwrap_or(30).clamp(1, 30);
    let mut remaining = max_nodes;
    let mut truncated = false;
    let nodes = build_tree(p, 0, depth_limit, &mut remaining, &mut truncated)?;
    if truncated {
        log::warn!(
            "[fs::list_directory] directory listing truncated at MAX_TREE_NODES ({max_nodes}) under '{}'",
            path
        );
    }
    Ok(nodes)
}

#[tauri::command]
pub async fn list_directory(
    path: String,
    max_depth: Option<usize>,
) -> Result<Vec<FileNode>, String> {
    crate::panic_guard::run_guarded_async("list_directory", async move {
        crate::app_lock::require_unlocked_async().await?;
        crate::panic_guard::run_guarded_blocking("list_directory", move || match max_depth {
            None => do_list_directory(&path),
            Some(depth) => do_list_directory_with_depth(&path, Some(depth)),
        })
        .await
    })
    .await
}

fn inspect_tree_entry(
    entry_res: std::io::Result<fs::DirEntry>,
    parent_dir: &Path,
) -> Result<Option<(fs::DirEntry, bool, Option<u64>)>, String> {
    inspect_tree_entry_with(
        entry_res,
        parent_dir,
        &mut |entry| entry.file_type().map(|ft| (ft.is_symlink(), ft.is_dir())),
        &mut |entry| {
            entry.metadata().map(|meta| {
                let is_link = crate::agent_gate_policy::metadata_is_symlink_or_reparse_point(&meta);
                let is_dir = meta.is_dir();
                let mtime_ms = (!is_dir)
                    .then(|| {
                        meta.modified()
                            .ok()?
                            .duration_since(std::time::UNIX_EPOCH)
                            .ok()
                    })
                    .flatten()
                    .map(|d| d.as_millis() as u64);
                (is_link, is_dir, mtime_ms)
            })
        },
    )
}

type TreeFtReader<'a> = &'a mut dyn FnMut(&fs::DirEntry) -> std::io::Result<(bool, bool)>;
type TreeMetaReader<'a> =
    &'a mut dyn FnMut(&fs::DirEntry) -> std::io::Result<(bool, bool, Option<u64>)>;

/// #204.5: `list_directory` 剪枝重型非隐藏目录，避免遍历海量依赖/产物/备份树拖慢 UI 文件树。
fn is_pruned_heavy_tree_dir(name: &str) -> bool {
    matches!(
        name.to_ascii_lowercase().as_str(),
        "node_modules" | "target" | "dist" | "__pycache__" | "backups"
    )
}

fn inspect_tree_entry_with(
    entry_res: std::io::Result<fs::DirEntry>,
    parent_dir: &Path,
    read_ft: TreeFtReader<'_>,
    read_meta: TreeMetaReader<'_>,
) -> Result<Option<(fs::DirEntry, bool, Option<u64>)>, String> {
    let entry = match entry_res {
        Ok(entry) => entry,
        Err(e) if e.kind() == ErrorKind::NotFound => {
            log::warn!(
                "[fs::list_directory] skipped vanished entry while reading '{}': {}",
                parent_dir.display(),
                e
            );
            return Ok(None);
        }
        Err(e) => {
            log::warn!(
                "[fs::list_directory] failed to read directory entry under '{}': {}",
                parent_dir.display(),
                e
            );
            return Err(format!(
                "Failed to read directory entry under '{}': {}",
                parent_dir.display(),
                e
            ));
        }
    };
    let file_name = entry.file_name();
    let file_name_lossy = file_name.to_string_lossy();
    if file_name_lossy.starts_with('.') {
        return Ok(None);
    }
    let (ft_symlink, ft_dir) = match read_ft(&entry) {
        Ok(flags) => flags,
        Err(e) if e.kind() == ErrorKind::NotFound => {
            log::warn!(
                "[fs::list_directory] skipped vanished path '{}': {}",
                entry.path().display(),
                e
            );
            return Ok(None);
        }
        Err(e) => {
            log::warn!(
                "[fs::list_directory] failed to stat entry '{}': {}",
                entry.path().display(),
                e
            );
            return Err(format!(
                "Failed to stat directory entry '{}': {}",
                entry.path().display(),
                e
            ));
        }
    };
    if ft_symlink {
        log::warn!(
            "[fs::list_directory] skipped symlink/reparse point entry '{}'",
            entry.path().display()
        );
        return Ok(None);
    }
    if ft_dir {
        if is_pruned_heavy_tree_dir(&file_name_lossy) {
            return Ok(None);
        }
        return Ok(Some((entry, true, None)));
    }
    let (is_link, is_dir, mtime_ms) = match read_meta(&entry) {
        Ok(info) => info,
        Err(e) if e.kind() == ErrorKind::NotFound => {
            log::warn!(
                "[fs::list_directory] skipped vanished path '{}': {}",
                entry.path().display(),
                e
            );
            return Ok(None);
        }
        Err(e) => {
            log::warn!(
                "[fs::list_directory] failed to stat entry '{}': {}",
                entry.path().display(),
                e
            );
            return Err(format!(
                "Failed to stat directory entry '{}': {}",
                entry.path().display(),
                e
            ));
        }
    };
    if is_link {
        log::warn!(
            "[fs::list_directory] skipped symlink/reparse point entry '{}'",
            entry.path().display()
        );
        return Ok(None);
    }
    Ok(Some((entry, is_dir, if is_dir { None } else { mtime_ms })))
}

fn build_tree(
    dir: &Path,
    depth: usize,
    max_depth: usize,
    remaining: &mut usize,
    truncated: &mut bool,
) -> Result<Vec<FileNode>, String> {
    if depth >= max_depth {
        return Ok(vec![]);
    }
    if *remaining == 0 {
        *truncated = true;
        return Ok(vec![]);
    }

    let read_dir = fs::read_dir(dir).ctx_quoted_path("Failed to read directory", dir)?;
    let mut entries: Vec<(fs::DirEntry, bool, Option<u64>)> = Vec::new();
    for entry_res in read_dir {
        if let Some(item) = inspect_tree_entry(entry_res, dir)? {
            entries.push(item);
        }
    }

    // Sort: directories first, then alphabetical within each group (without following symlinks)
    entries.sort_by(
        |(a, a_is_dir, _), (b, b_is_dir, _)| match (a_is_dir, b_is_dir) {
            (true, false) => std::cmp::Ordering::Less,
            (false, true) => std::cmp::Ordering::Greater,
            _ => a.file_name().cmp(&b.file_name()),
        },
    );

    let mut nodes = Vec::new();
    for (entry, is_dir, mtime_ms) in entries {
        if *remaining == 0 {
            *truncated = true;
            break;
        }
        *remaining -= 1;

        let entry_path = entry.path();
        let name = entry.file_name().to_string_lossy().to_string();
        // Always return forward-slash paths so the TS layer can compare
        // and compose paths consistently across Windows and Unix. Windows
        // APIs accept forward slashes, so normalizing here is safe and
        // prevents a whole class of bugs where TS-constructed `/` paths
        // fail to match Rust-returned `\` paths.
        let path_str = virtualize_project_storage_path(&entry_path);

        let children = if is_dir {
            let kids = build_tree(&entry_path, depth + 1, max_depth, remaining, truncated)?;
            if kids.is_empty() {
                None
            } else {
                Some(kids)
            }
        } else {
            None
        };

        nodes.push(FileNode {
            name,
            path: path_str,
            is_dir,
            mtime_ms,
            children,
        });
    }

    Ok(nodes)
}

#[tauri::command]
pub async fn copy_file(
    source: String,
    destination: String,
    exclusive: Option<bool>,
) -> Result<(), String> {
    crate::panic_guard::run_guarded_async("copy_file", async move {
        crate::app_lock::require_unlocked_async().await?;
        let ex = exclusive.unwrap_or(false);
        crate::panic_guard::run_guarded_blocking("copy_file", move || {
            do_copy_file(&source, &destination, ex)
        })
        .await
    })
    .await
}

#[tauri::command]
pub async fn copy_directory(source: String, destination: String) -> Result<Vec<String>, String> {
    crate::panic_guard::run_guarded_async("copy_directory", async move {
        crate::app_lock::require_unlocked_async().await?;
        crate::panic_guard::run_guarded_blocking("copy_directory", move || {
            do_copy_directory(&source, &destination)
        })
        .await
    })
    .await
}

#[tauri::command]
pub async fn delete_file(path: String, expected_content: Option<String>) -> Result<(), String> {
    crate::panic_guard::run_guarded_async("delete_file", async move {
        crate::app_lock::require_unlocked_async().await?;
        crate::panic_guard::run_guarded_blocking("delete_file", move || match expected_content {
            None => do_delete_file(&path),
            Some(expected) => do_delete_file_if_unchanged(&path, &expected),
        })
        .await
    })
    .await
}

#[tauri::command]
pub async fn archive_and_remove_entity_page(
    source_path: String,
    archive_path: String,
    reason: String,
) -> Result<(), String> {
    crate::panic_guard::run_guarded_async("archive_and_remove_entity_page", async move {
        crate::app_lock::require_unlocked_async().await?;
        crate::panic_guard::run_guarded_blocking("archive_and_remove_entity_page", move || {
            do_archive_and_remove_entity_page(&source_path, &archive_path, &reason)
        })
        .await
    })
    .await
}

/// Find wiki pages that reference a given source file name.
/// Scans all .md files under wiki/ for the source filename in frontmatter or content.
#[tauri::command]
pub async fn find_related_wiki_pages(
    project_path: String,
    source_name: String,
) -> Result<Vec<String>, String> {
    crate::panic_guard::run_guarded_async("find_related_wiki_pages", async move {
        crate::app_lock::require_unlocked_async().await?;
        crate::panic_guard::run_guarded_blocking("find_related_wiki_pages", move || {
            do_find_related_wiki_pages(&project_path, &source_name)
        })
        .await
    })
    .await
}

/// Core logic for `create_directory`, callable from both Tauri commands and Axum handlers.
pub fn do_create_directory(path: &str) -> Result<(), String> {
    run_guarded("create_directory", || {
        let _mutation = lock_file_mutations()?;
        let p = resolve_and_guard_fs_path(path, crate::fs_scope::Access::Write)?;
        let path = p.to_string_lossy();
        fs::create_dir_all(&p).ctx_quoted("Failed to create directory", &path)
    })
}

#[tauri::command]
pub async fn create_directory(path: String) -> Result<(), String> {
    crate::panic_guard::run_guarded_async("create_directory", async move {
        crate::app_lock::require_unlocked_async().await?;
        crate::panic_guard::run_guarded_blocking("create_directory", move || {
            do_create_directory(&path)
        })
        .await
    })
    .await
}

/// Read any file as base64 + a guessed mime type. Used by image/caption
/// helpers to slurp extracted image bytes off disk
/// without round-tripping them through the JS string-as-UTF8 path
/// (`read_file` would corrupt PNG bytes — they aren't valid UTF-8).
///
/// Mime detection is by extension only — the caption helper doesn't
/// care about exact accuracy (vision models accept any common
/// raster format), and the alternative (sniffing magic bytes via
/// `infer` or similar) adds a dependency for marginal benefit.
/// Unknown extensions fall back to `application/octet-stream`,
/// which all major vision endpoints accept (Anthropic / OpenAI both
/// also support that as a generic fallback).
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileBase64 {
    pub base64: String,
    pub mime_type: String,
}

/// Hard cap for `read_file_as_base64` (aligned with `MAX_OFFICE_FILE_BYTES`, 128 MiB)
/// so oversized binaries cannot OOM the Rust/IPC/WebView pipeline.
const MAX_BASE64_FILE_BYTES: u64 = 128 * 1024 * 1024;

fn read_file_bytes_capped(path: &Path, max_bytes: u64) -> Result<Vec<u8>, String> {
    let meta = fs::metadata(path).ctx_quoted_path("Failed to stat", path)?;
    read_file_bytes_capped_with_len(path, meta.len(), max_bytes)
}

fn read_file_bytes_capped_with_len(
    path: &Path,
    reported_len: u64,
    max_bytes: u64,
) -> Result<Vec<u8>, String> {
    if reported_len > max_bytes {
        return Err(format!(
            "File '{}' is too large for base64 read ({} bytes exceeds limit of {} bytes)",
            path.display(),
            reported_len,
            max_bytes
        ));
    }
    let file = fs::File::open(path).ctx_quoted_path("Failed to read", path)?;
    let mut bytes = Vec::with_capacity((reported_len.min(max_bytes)) as usize);
    file.take(max_bytes.saturating_add(1))
        .read_to_end(&mut bytes)
        .ctx_quoted_path("Failed to read", path)?;
    if (bytes.len() as u64) > max_bytes {
        return Err(format!(
            "File '{}' is too large for base64 read (exceeded limit of {} bytes during read)",
            path.display(),
            max_bytes
        ));
    }
    Ok(bytes)
}

/// Core logic for `read_file_as_base64`, callable from both Tauri commands and Axum handlers.
pub fn do_read_file_as_base64(path: &str) -> Result<FileBase64, String> {
    use base64::{engine::general_purpose::STANDARD as B64, Engine as _};
    run_guarded("read_file_as_base64", || {
        let p = resolve_and_guard_fs_path(path, crate::fs_scope::Access::Read)?;
        let bytes = read_file_bytes_capped(&p, MAX_BASE64_FILE_BYTES)?;
        let ext = p
            .extension()
            .and_then(|e| e.to_str())
            .unwrap_or("")
            .to_ascii_lowercase();
        let mime_type = match ext.as_str() {
            "png" => "image/png",
            "jpg" | "jpeg" => "image/jpeg",
            "gif" => "image/gif",
            "webp" => "image/webp",
            "bmp" => "image/bmp",
            "tiff" | "tif" => "image/tiff",
            "svg" => "image/svg+xml",
            _ => "application/octet-stream",
        }
        .to_string();
        Ok(FileBase64 {
            base64: B64.encode(&bytes),
            mime_type,
        })
    })
}

#[tauri::command]
pub async fn read_file_as_base64(path: String) -> Result<FileBase64, String> {
    crate::panic_guard::run_guarded_async("read_file_as_base64", async move {
        crate::app_lock::require_unlocked_async().await?;
        crate::panic_guard::run_guarded_blocking("read_file_as_base64", move || {
            do_read_file_as_base64(&path)
        })
        .await
    })
    .await
}

/// Core logic for `file_exists`, callable from both Tauri commands and Axum handlers.
/// Cheap existence check without reading or classifying the file.
/// Returns true iff `path` refers to something on disk right now.
pub fn do_file_exists(path: &str) -> Result<bool, String> {
    run_guarded("file_exists", || {
        let p = resolve_and_guard_fs_path(path, crate::fs_scope::Access::Read)?;
        let path = p.to_string_lossy();
        p.try_exists()
            .ctx_quoted("Failed to check existence of", &path)
    })
}

#[tauri::command]
pub async fn file_exists(path: String) -> Result<bool, String> {
    crate::panic_guard::run_guarded_async("file_exists", async move {
        crate::app_lock::require_unlocked_async().await?;
        crate::panic_guard::run_guarded_blocking("file_exists", move || do_file_exists(&path)).await
    })
    .await
}

/// Core logic for `path_is_directory`, callable from both Tauri commands and Axum handlers.
///
/// 数据完整性关键（DI-1）：目录判定必须走 `metadata.file_type().is_dir()`。
/// **禁止**用 `get_file_size` / `metadata.len()` 推断 —— Windows 上目录的
/// `metadata(dir).len()` 返回 `Ok(0)`，会被 TS 侧误判为普通文件，导致
/// `copy_file` 对目录必然失败（错误被吞）后源目录仍被递归删除。
/// 缺失路径视为「不是目录」（`Ok(false)`），其余 I/O 错误如实上抛。
pub fn do_path_is_directory(path: &str) -> Result<bool, String> {
    run_guarded("path_is_directory", || {
        let p = resolve_and_guard_fs_path(path, crate::fs_scope::Access::Read)?;
        match fs::metadata(&p) {
            // 已先经过 `assert_safe_fs_path` 拒斥作用域内符号链接/重解析点。
            Ok(metadata) => Ok(metadata.file_type().is_dir()),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(false),
            Err(e) => Err(format!("Failed to stat '{}': {}", p.display(), e)),
        }
    })
}

/// 原始磁盘目录探测（Issue #90）：跳过 `resolve_project_storage_path` 的透明 `wiki <-> QM` 映射，
/// 仍严格执行 `reject_unsafe_storage_path` 与 `guard_fs_path`（作用域与符号链接/重解析点守卫）。
pub fn do_path_is_directory_raw(path: &str) -> Result<bool, String> {
    run_guarded("path_is_directory", || {
        let normalized = path.replace('\\', "/");
        reject_unsafe_storage_path(&normalized)?;
        let p = Path::new(&normalized);
        guard_fs_path(p, crate::fs_scope::Access::Read)?;
        match fs::metadata(p) {
            Ok(metadata) => Ok(metadata.file_type().is_dir()),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(false),
            Err(e) => Err(format!("Failed to stat '{}': {}", p.display(), e)),
        }
    })
}

#[tauri::command]
pub async fn path_is_directory(path: String, raw: Option<bool>) -> Result<bool, String> {
    crate::panic_guard::run_guarded_async("path_is_directory", async move {
        crate::app_lock::require_unlocked_async().await?;
        crate::panic_guard::run_guarded_blocking("path_is_directory", move || {
            if raw.unwrap_or(false) {
                do_path_is_directory_raw(&path)
            } else {
                do_path_is_directory(&path)
            }
        })
        .await
    })
    .await
}

/// Core logic for `get_file_modified_time`, callable from both Tauri commands and Axum handlers.
/// Get the last modified timestamp of a file in milliseconds since Unix epoch.
pub fn do_get_file_modified_time(path: &str) -> Result<u64, String> {
    run_guarded("get_file_modified_time", || {
        let p = resolve_and_guard_fs_path(path, crate::fs_scope::Access::Read)?;
        let path = p.to_string_lossy();
        let metadata = fs::metadata(&p).ctx_quoted("Failed to get metadata for", &path)?;
        let modified = metadata
            .modified()
            .ctx_quoted("Failed to get modified time for", &path)?;
        let duration = modified
            .duration_since(std::time::UNIX_EPOCH)
            .ctx_quoted("Time error for", &path)?;
        Ok(duration.as_millis() as u64)
    })
}

#[tauri::command]
pub async fn get_file_modified_time(path: String) -> Result<u64, String> {
    crate::panic_guard::run_guarded_async("get_file_modified_time", async move {
        crate::app_lock::require_unlocked_async().await?;
        crate::panic_guard::run_guarded_blocking("get_file_modified_time", move || {
            do_get_file_modified_time(&path)
        })
        .await
    })
    .await
}

/// Core logic for `get_file_size`, callable from both Tauri commands and Axum handlers.
pub fn do_get_file_size(path: &str) -> Result<u64, String> {
    run_guarded("get_file_size", || {
        let p = resolve_and_guard_fs_path(path, crate::fs_scope::Access::Read)?;
        let path = p.to_string_lossy();
        let metadata = fs::metadata(&p).ctx_quoted("Failed to get metadata for", &path)?;
        Ok(metadata.len())
    })
}

#[tauri::command]
pub async fn get_file_size(path: String) -> Result<u64, String> {
    crate::panic_guard::run_guarded_async("get_file_size", async move {
        crate::app_lock::require_unlocked_async().await?;
        crate::panic_guard::run_guarded_blocking("get_file_size", move || do_get_file_size(&path))
            .await
    })
    .await
}

/// Core logic for `get_file_md5`, callable from both Tauri commands and Axum handlers.
/// Compute content hash (SHA-256 hex digest) of a file while preserving the `get_file_md5` IPC contract.
pub fn do_get_file_md5(path: &str) -> Result<String, String> {
    use sha2::{Digest, Sha256};
    run_guarded("get_file_md5", || {
        let p = resolve_and_guard_fs_path(path, crate::fs_scope::Access::Read)?;
        let path = p.to_string_lossy();
        let mut file = fs::File::open(&p).ctx_quoted("Failed to open file", &path)?;
        let mut hasher = Sha256::new();
        let mut buffer = [0u8; 64 * 1024];
        loop {
            let read = file
                .read(&mut buffer)
                .ctx_quoted("Failed to read file", &path)?;
            if read == 0 {
                break;
            }
            hasher.update(&buffer[..read]);
        }
        let result = hasher.finalize();
        Ok(format!("{:x}", result))
    })
}

#[tauri::command]
pub async fn get_file_md5(path: String) -> Result<String, String> {
    crate::panic_guard::run_guarded_async("get_file_md5", async move {
        crate::app_lock::require_unlocked_async().await?;
        crate::panic_guard::run_guarded_blocking("get_file_md5", move || do_get_file_md5(&path))
            .await
    })
    .await
}

/// 打开系统原生文件/目录选择对话框，并在返回前授予精确 `FsScope` 权限（文件只读、目录子树读写）。
#[tauri::command]
pub async fn fs_pick_open<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    options: Option<FsPickOpenOptions>,
) -> Result<Option<FsPickOpenResult>, String> {
    crate::panic_guard::run_guarded_async("fs_pick_open", async move {
        crate::app_lock::require_unlocked_async().await?;
        let (launcher, is_dir, is_multiple) = open_dialog_launcher(&app, options);
        run_fs_pick_open(launcher, is_dir, is_multiple).await
    })
    .await
}

/// 打开系统原生保存文件对话框，并在返回前仅授予选定目标文件精确的读写权限（绝不放行父目录）。
#[tauri::command]
pub async fn fs_pick_save<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    options: Option<FsPickSaveOptions>,
) -> Result<Option<String>, String> {
    crate::panic_guard::run_guarded_async("fs_pick_save", async move {
        crate::app_lock::require_unlocked_async().await?;
        let launcher = save_dialog_launcher(&app, options);
        run_fs_pick_save(launcher).await
    })
    .await
}

#[cfg(test)]
#[path = "fs_tests.rs"]
mod tests;
#[cfg(test)]
#[path = "fs_w3c2_tests.rs"]
mod w3c2_tests;
#[cfg(test)]
#[path = "fs_w3c3_tests.rs"]
mod w3c3_tests;
#[cfg(test)]
#[path = "fs_w3c5_tests.rs"]
mod w3c5_tests;

/// Core logic for `get_executable_dir`, callable from both Tauri commands and Axum handlers.
pub fn do_get_executable_dir() -> Result<String, String> {
    run_guarded("get_executable_dir", || {
        let exe = std::env::current_exe().ctx("Failed to get executable path")?;
        Ok(exe
            .parent()
            .ok_or_msg("Failed to get executable directory")?
            .to_string_lossy()
            .into_owned())
    })
}

#[tauri::command]
pub async fn get_executable_dir() -> Result<String, String> {
    crate::panic_guard::run_guarded_async("get_executable_dir", async move {
        crate::app_lock::require_unlocked_async().await?;
        do_get_executable_dir()
    })
    .await
}

/// Core logic for `get_resource_dir`, callable from both Tauri commands and Axum handlers.
pub fn do_get_resource_dir() -> Result<String, String> {
    run_guarded("get_resource_dir", || {
        if let Some(dir) = RESOURCE_DIR_HINT.get() {
            Ok(dir.to_string_lossy().into_owned())
        } else {
            Err("Resource directory not set".to_string())
        }
    })
}

#[tauri::command]
pub async fn get_resource_dir() -> Result<String, String> {
    crate::panic_guard::run_guarded_async("get_resource_dir", async move {
        crate::app_lock::require_unlocked_async().await?;
        do_get_resource_dir()
    })
    .await
}
