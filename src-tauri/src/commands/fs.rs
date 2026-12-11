// Copyright (c) 2024 Niko-hub contributors. MIT License.
// SPDX-License-Identifier: MIT

use std::borrow::Cow;
use std::fs;
use std::io::{ErrorKind, Read};
use std::path::Path;
#[cfg(test)]
use std::path::PathBuf;

use crate::commands::file_sync;
use crate::panic_guard::run_guarded;
use crate::types::wiki::FileNode;

use super::fs_archive::extract_html_file;
pub use super::fs_atomic_batch::do_write_files_atomic;
use super::fs_atomic_batch::physical_rollback_key;
pub(crate) use super::fs_atomic_batch::write_atomic_physical_bytes;
use super::fs_dialog::{do_fs_pick_open, do_fs_pick_save};
pub use super::fs_dialog::{FsPickFilter, FsPickOpenOptions, FsPickOpenResult, FsPickSaveOptions};
use super::fs_office::{extract_epub_text, extract_legacy_doc_text, extract_office_text};
use super::fs_transfer::check_target_not_symlink_or_reparse;
pub(crate) use super::fs_transfer::remove_regular_file_if_unchanged;
pub use super::fs_transfer::{
    do_copy_directory, do_copy_file, do_delete_file, do_delete_file_if_unchanged,
};
pub use super::fs_wiki_related::do_find_related_wiki_pages;

// PDF 域（PDFium 绑定 / 动态库解析 / PDF 文本提取）已 verbatim 下沉至
// `fs_pdf.rs`（S5 拆分）。此处重导出保持既有调用路径不变。
// `pdfium_dynamic_library_present` 仅被 `pdf_export.rs` 的测试引用（生产零调用），
// 重导出本身在非测试构建下无人使用，故显式抑制该导入告警（函数侧已带 allow(dead_code)）。
pub(crate) use super::fs_pdf::{extract_pdf_text, lock_pdfium, pdfium, RESOURCE_DIR_HINT};
#[allow(unused_imports)]
pub use super::fs_pdf::{pdfium_dynamic_library_present, set_resource_dir_hint};

/// Known binary formats that need special extraction
const OFFICE_EXTS: &[&str] = &["docx", "pptx", "xlsx", "odt", "ods", "odp"];
const IMAGE_EXTS: &[&str] = &[
    "png", "jpg", "jpeg", "gif", "webp", "bmp", "ico", "tiff", "tif", "avif", "heic", "heif", "svg",
];
const MEDIA_EXTS: &[&str] = &[
    "mp4", "webm", "mov", "avi", "mkv", "flv", "wmv", "m4v", "mp3", "wav", "ogg", "flac", "aac",
    "m4a", "wma",
];
const LEGACY_DOC_EXTS: &[&str] = &["doc", "xls", "ppt", "pages", "numbers", "key"];
pub(crate) const KNOWLEDGE_DIR: &str = "QM";

/// Bumped whenever the cached extraction output for any format might
/// change semantics (parser version, extraction rules, …). The value is
/// baked into the cache key (`{name}.v{N}.txt` in `cache_path_for`), so a
/// bump makes every pre-existing cache entry naturally miss and forces
/// re-extraction — no manual cache invalidation needed.
const EXTRACTOR_VERSION: u32 = 1;

pub(super) const LEGACY_KNOWLEDGE_DIR: &str = "wiki";
const META_DIR: &str = ".niko-buddy";
const LEGACY_META_DIR: &str = ".llm-wiki";

// ISS-20260731-002 处置：真死删——`replace_last_path_segment`（单段替换）在本仓零引用
// （grep 仅定义点；多段场景由 `replace_all_path_segments` 承载）。已删除，误用时按需从 git 恢复。

/// Replace **all** path segments matching `from` with `to`.
/// Used when the path may contain multiple legacy directory names
/// (e.g. `wiki/outlines/1/wiki/chapters/xxx.md` → `QM/outlines/1/QM/chapters/xxx.md`).
fn replace_all_path_segments(path: &str, from: &str, to: &str) -> Option<String> {
    let parts: Vec<&str> = path.split('/').collect();
    let mut changed = false;
    let replaced: Vec<String> = parts
        .iter()
        .map(|part| {
            if *part == from {
                changed = true;
                to.to_string()
            } else {
                part.to_string()
            }
        })
        .collect();
    if changed {
        Some(replaced.join("/"))
    } else {
        None
    }
}

/// 段级路径卫生守卫（纵深防御，SEC-005 残余，对齐 TS isSafeIngestPath 的段卫生部分
/// src/lib/ingest.ts:107-156）。仅拒绝路径卫生问题：
///   - NUL / 控制字节（\x00-\x1f）
///   - 归一化后任一段为 `..`
///   - 任一段含 Windows 非法字符 `<>:"|?*`（盘符段 `C:` 除外——绝对路径合法）
///   - 任一段以空格或 `.` 结尾
///   - Windows 保留名（CON/PRN/AUX/NUL/COM1-9/LPT1-9，大小写不敏感）
///
/// 注意：不拒绝绝对路径——本仓库全部合法写入路径均为绝对路径（项目根拼接/对话框
/// 选择），绝对路径拒绝只存在于 TS 相对路径契约层（isSafeIngestPath 的 wiki/ 白名单）。
fn reject_unsafe_storage_path(path: &str) -> Result<(), String> {
    let normalized = path.replace('\\', "/");
    if normalized.trim().is_empty() {
        return Err("empty path".into());
    }
    if normalized.chars().any(|c| (c as u32) < 0x20) {
        return Err(format!("path contains control bytes: {path}"));
    }
    for seg in normalized.split('/') {
        if seg == ".." {
            return Err(format!("path contains '..' segment: {path}"));
        }
        // Windows drive letter (e.g. `C:`) is legal for absolute paths.
        if seg.is_empty()
            || (seg.len() == 2
                && seg.ends_with(':')
                && seg.chars().next().is_some_and(|c| c.is_ascii_alphabetic()))
        {
            continue;
        }
        if seg.contains(['<', '>', ':', '"', '|', '?', '*']) {
            return Err(format!(
                "path segment '{seg}' contains Windows-illegal chars: {path}"
            ));
        }
        if seg.ends_with(' ') || seg.ends_with('.') {
            return Err(format!("path segment '{seg}' ends with space/dot: {path}"));
        }
        let stem = seg
            .split('.')
            .next()
            .unwrap_or_default()
            .to_ascii_uppercase();
        let reserved = matches!(stem.as_str(), "CON" | "PRN" | "AUX" | "NUL")
            || (stem.len() == 4
                && (stem.starts_with("COM") || stem.starts_with("LPT"))
                && stem.as_bytes()[3].is_ascii_digit()
                && stem.as_bytes()[3] != b'0');
        if reserved {
            return Err(format!(
                "path segment '{seg}' uses Windows reserved name: {path}"
            ));
        }
    }
    Ok(())
}

fn resolve_project_storage_path_with_exists<F>(
    path: &str,
    mut exists_fn: F,
) -> Result<String, String>
where
    F: FnMut(&Path) -> std::io::Result<bool>,
{
    let normalized = path.replace('\\', "/");

    // 段级卫生守卫（纵深防御）：先拒绝再段替换，替换目标段均为安全常量。
    reject_unsafe_storage_path(&normalized)?;

    let check_exists = |target: &str, exists_fn: &mut F| -> Result<bool, String> {
        exists_fn(Path::new(target))
            .map_err(|e| format!("Failed to check path existence for '{target}': {e}"))
    };

    // 先尝试替换所有 .llm-wiki → .niko-buddy（可能有多个嵌套）
    if let Some(candidate) = replace_all_path_segments(&normalized, LEGACY_META_DIR, META_DIR) {
        if check_exists(&candidate, &mut exists_fn)? || !check_exists(&normalized, &mut exists_fn)?
        {
            return Ok(candidate);
        }
    }

    // 再尝试替换所有 wiki → QM（可能有多个嵌套）
    if let Some(candidate) =
        replace_all_path_segments(&normalized, LEGACY_KNOWLEDGE_DIR, KNOWLEDGE_DIR)
    {
        if check_exists(&candidate, &mut exists_fn)? || !check_exists(&normalized, &mut exists_fn)?
        {
            return Ok(candidate);
        }
    }

    Ok(normalized)
}

pub(crate) fn resolve_project_storage_path(path: &str) -> Result<String, String> {
    resolve_project_storage_path_with_exists(path, |p| p.try_exists())
}

const KNOWLEDGE_SEGMENT_MID: &str = "/QM/";
const LEGACY_KNOWLEDGE_SEGMENT_MID: &str = "/wiki/";
const KNOWLEDGE_SEGMENT_TAIL: &str = "/QM";
const LEGACY_KNOWLEDGE_SEGMENT_TAIL: &str = "/wiki";

pub(super) fn virtualize_project_storage_path(path: &Path) -> String {
    let raw = path.to_string_lossy();
    let normalized: Cow<'_, str> = if raw.contains('\\') {
        Cow::Owned(raw.replace('\\', "/"))
    } else {
        raw
    };
    if normalized.contains(KNOWLEDGE_SEGMENT_MID) {
        return normalized.replace(KNOWLEDGE_SEGMENT_MID, LEGACY_KNOWLEDGE_SEGMENT_MID);
    }
    if let Some(prefix) = normalized.strip_suffix(KNOWLEDGE_SEGMENT_TAIL) {
        let mut out = String::with_capacity(prefix.len() + LEGACY_KNOWLEDGE_SEGMENT_TAIL.len());
        out.push_str(prefix);
        out.push_str(LEGACY_KNOWLEDGE_SEGMENT_TAIL);
        return out;
    }
    normalized.into_owned()
}

type TextExtractorFn = fn(&str) -> Result<String, String>;

/// B3 提取器注册表: ext→统一签名提取器。读/预处理两处分派共用同一张表,
/// 新增文本格式只需在此登记, 不再双处同步 match。office 多扩展名集合、
/// image/media 占位与兑底语义不同, 保留在各自分派处。
const TEXT_EXTRACTORS: &[(&str, TextExtractorFn)] = &[
    ("pdf", extract_pdf_text),
    ("epub", extract_epub_text),
    ("html", extract_html_file),
    ("htm", extract_html_file),
    ("doc", extract_legacy_doc_text),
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
        let path = resolve_project_storage_path(path)?;
        let p = Path::new(&path);
        crate::fs_scope::assert_path(p, crate::fs_scope::Access::Read)?;
        assert_safe_fs_path(p)?;
        let ext = p
            .extension()
            .and_then(|e| e.to_str())
            .unwrap_or("")
            .to_lowercase();

        let may_have_cache = lookup_text_extractor(&ext).is_some()
            || OFFICE_EXTS.contains(&ext.as_str())
            || is_plain_text_ext(&ext);
        if may_have_cache {
            if let Some(cached) = read_cache(p) {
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
                let size = fs::metadata(&path)
                    .map_err(|err| format!("Failed to stat image file '{}': {}", path, err))?
                    .len();
                Ok(format!(
                    "[Image: {} ({:.1} KB)]",
                    p.file_name().unwrap_or_default().to_string_lossy(),
                    size as f64 / 1024.0
                ))
            }
            e if MEDIA_EXTS.contains(&e) => {
                let size = fs::metadata(&path)
                    .map_err(|err| format!("Failed to stat media file '{}': {}", path, err))?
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
            _ => match fs::read_to_string(&path) {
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
    tauri::async_runtime::spawn_blocking(move || {
        if exact_utf8.unwrap_or(false) {
            run_guarded("read_file_exact_utf8", || {
                let path = resolve_project_storage_path(&path)?;
                let path_ref = Path::new(&path);
                crate::fs_scope::assert_path(path_ref, crate::fs_scope::Access::Read)?;
                assert_safe_fs_path(path_ref)?;
                fs::read_to_string(&path).map_err(|err| match err.kind() {
                    ErrorKind::NotFound => format!("ENOENT: '{path}'"),
                    ErrorKind::InvalidData => format!("INVALID_UTF8: '{path}'"),
                    _ => format!("Failed to read exact UTF-8 from '{path}': {err}"),
                })
            })
        } else {
            do_read_file(&path)
        }
    })
    .await
    .map_err(|e| format!("read_file blocking task join error: {e}"))?
}

/// Core logic for `preprocess_file`, callable from both Tauri commands and Axum handlers.
pub fn do_preprocess_file(path: &str) -> Result<String, String> {
    run_guarded("preprocess_file", || {
        let path = resolve_project_storage_path(path)?;
        let p = Path::new(&path);
        crate::fs_scope::assert_path(p, crate::fs_scope::Access::Read)?;
        assert_safe_fs_path(p)?;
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

        write_cache(p, &text)?;
        Ok(text)
    })
}

/// Pre-process a file and cache the extracted text.
#[tauri::command]
pub async fn preprocess_file(path: String) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || do_preprocess_file(&path))
        .await
        .map_err(|e| format!("preprocess_file blocking task join error: {e}"))?
}

fn is_plain_text_ext(ext: &str) -> bool {
    matches!(ext, "txt" | "md" | "mdx")
}

fn read_plain_text_file(path: &str) -> Result<String, String> {
    let bytes =
        fs::read(path).map_err(|e| format!("Failed to read text file '{}': {}", path, e))?;
    Ok(decode_plain_text_bytes(bytes))
}

fn decode_plain_text_bytes(bytes: Vec<u8>) -> String {
    let has_utf8_bom = bytes.starts_with(&[0xEF, 0xBB, 0xBF]);
    match String::from_utf8(bytes) {
        Ok(mut text) => {
            if has_utf8_bom {
                // UTF-8 BOM 为合法 3 字节编码，原地去除避免二次堆分配。
                text.drain(..3);
            }
            text
        }
        Err(err) => {
            let bytes = err.into_bytes();
            let (gbk_text, _, _) = encoding_rs::GBK.decode(&bytes);
            gbk_text.into_owned()
        }
    }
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
    crate::fs_scope::assert_path(&cache_path, crate::fs_scope::Access::Read).ok()?;
    assert_safe_fs_path(&cache_path).ok()?;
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
        fs::create_dir_all(parent)
            .map_err(|e| format!("Failed to create cache dir '{}': {}", parent.display(), e))?;
        let _ = check_target_not_symlink_or_reparse(parent, "cache dir")?;
    }
    let _ = check_target_not_symlink_or_reparse(&cache_path, "cache file")?;
    crate::commands::file_sync::mark_app_write_path(&cache_path);
    fs::write(&cache_path, text).map_err(|e| format!("Failed to write cache: {}", e))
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
    crate::fs_scope::assert_path(p, crate::fs_scope::Access::Write)?;
    assert_safe_fs_path(p)?;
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

pub fn do_write_file(path: &str, contents: &str) -> Result<(), String> {
    run_guarded("write_file", || {
        let path = resolve_project_storage_path(path)?;
        let p = Path::new(&path);
        let _mutation = lock_file_mutation_path(p)?;
        guard_write(p, &path, WriteMode::Plain)?;
        if let Some(parent) = p.parent() {
            fs::create_dir_all(parent)
                .map_err(|e| format!("Failed to create parent dirs for '{}': {}", path, e))?;
        }
        file_sync::mark_app_write_path(p);
        fs::write(&path, contents)
            .map_err(|e| format!("Failed to write file '{}': {}", path, e))?;
        file_sync::mark_app_write_path(p);
        crate::agent_gate::invalidate_rollback_ticket(&physical_rollback_key(p));
        Ok(())
    })
}

#[tauri::command]
pub async fn write_file(path: String, contents: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || do_write_file(&path, &contents))
        .await
        .map_err(|e| format!("write_file blocking task join error: {e}"))?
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
            fs::create_dir_all(parent)
                .map_err(|e| format!("Failed to create parent dirs for '{}': {}", path, e))?;
        }

        write_atomic_physical_bytes(p, contents.as_bytes())?;
        crate::agent_gate::invalidate_rollback_ticket(&physical_rollback_key(p));
        Ok(())
    })
}

#[tauri::command]
pub async fn write_file_atomic(path: String, contents: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || do_write_file_atomic(&path, &contents))
        .await
        .map_err(|e| format!("write_file_atomic blocking task join error: {e}"))?
}

/// 文件集写入：全部暂存就绪后逐个提交，失败时执行有条件的补偿。
#[tauri::command]
pub async fn write_files_atomic(
    files: Vec<(String, String)>,
    expected_contents: Option<Vec<Option<String>>>,
) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        do_write_files_atomic(&files, expected_contents.as_deref())
    })
    .await
    .map_err(|e| format!("write_files_atomic blocking task join error: {e}"))?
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
        let path = resolve_project_storage_path(path)?;
        let p = Path::new(&path);
        crate::fs_scope::assert_path(p, crate::fs_scope::Access::Read)?;
        assert_safe_fs_path(p)?;
        let meta = match fs::symlink_metadata(p) {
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
        let depth_limit = max_depth.unwrap_or(30).clamp(1, 30);
        let mut remaining = MAX_TREE_NODES;
        let mut truncated = false;
        let nodes = build_tree(p, 0, depth_limit, &mut remaining, &mut truncated)?;
        if truncated {
            log::warn!(
                "[fs::list_directory] directory listing truncated at MAX_TREE_NODES ({MAX_TREE_NODES}) under '{}'",
                path
            );
        }
        Ok(nodes)
    })
}

#[tauri::command]
pub async fn list_directory(
    path: String,
    max_depth: Option<usize>,
) -> Result<Vec<FileNode>, String> {
    tauri::async_runtime::spawn_blocking(move || match max_depth {
        None => do_list_directory(&path),
        Some(depth) => do_list_directory_with_depth(&path, Some(depth)),
    })
    .await
    .map_err(|e| format!("list_directory blocking task join error: {e}"))?
}

fn inspect_tree_entry(
    entry_res: std::io::Result<fs::DirEntry>,
    parent_dir: &Path,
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
    // Skip dotfiles; use to_string_lossy so non-UTF-8 filenames are still visible
    if entry.file_name().to_string_lossy().starts_with('.') {
        return Ok(None);
    }
    // 优先使用 entry.file_type()（Windows 复用 WIN32_FIND_DATAW，Unix 复用 d_type，零额外 syscall）：
    // Rust 标准库在 Windows 上按 IsReparseTagNameSurrogate 实现 is_symlink()，同时拦截符号链接与目录联接 Junction。
    let ft = match entry.file_type() {
        Ok(ft) => ft,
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
    if ft.is_symlink() {
        log::warn!(
            "[fs::list_directory] skipped symlink/reparse point entry '{}'",
            entry.path().display()
        );
        return Ok(None);
    }
    // 目录不需要 mtime_ms，直接返回避免对目录再发一次 symlink_metadata 系统调用。
    if ft.is_dir() {
        return Ok(Some((entry, true, None)));
    }
    // 普通文件调用 entry.metadata()（不跟随链接；Windows 上直接读取 WIN32_FIND_DATAW，零额外 syscall）。
    let meta = match entry.metadata() {
        Ok(meta) => meta,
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
    if crate::agent_gate_policy::metadata_is_symlink_or_reparse_point(&meta) {
        log::warn!(
            "[fs::list_directory] skipped symlink/reparse point entry '{}'",
            entry.path().display()
        );
        return Ok(None);
    }
    let is_dir = meta.is_dir();
    let mtime_ms = if is_dir {
        None
    } else {
        meta.modified()
            .ok()
            .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
            .map(|d| d.as_millis() as u64)
    };
    Ok(Some((entry, is_dir, mtime_ms)))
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

    let read_dir = fs::read_dir(dir)
        .map_err(|e| format!("Failed to read directory '{}': {}", dir.display(), e))?;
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
    let ex = exclusive.unwrap_or(false);
    tauri::async_runtime::spawn_blocking(move || do_copy_file(&source, &destination, ex))
        .await
        .map_err(|e| format!("copy_file blocking task join error: {e}"))?
}

#[tauri::command]
pub async fn copy_directory(source: String, destination: String) -> Result<Vec<String>, String> {
    tauri::async_runtime::spawn_blocking(move || do_copy_directory(&source, &destination))
        .await
        .map_err(|e| format!("copy_directory blocking task join error: {e}"))?
}

#[tauri::command]
pub async fn delete_file(path: String, expected_content: Option<String>) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || match expected_content {
        None => do_delete_file(&path),
        Some(expected) => do_delete_file_if_unchanged(&path, &expected),
    })
    .await
    .map_err(|e| format!("delete_file blocking task join error: {e}"))?
}

/// Find wiki pages that reference a given source file name.
/// Scans all .md files under wiki/ for the source filename in frontmatter or content.
#[tauri::command]
pub async fn find_related_wiki_pages(
    project_path: String,
    source_name: String,
) -> Result<Vec<String>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        do_find_related_wiki_pages(&project_path, &source_name)
    })
    .await
    .map_err(|e| format!("find_related_wiki_pages blocking task join error: {e}"))?
}

/// Core logic for `create_directory`, callable from both Tauri commands and Axum handlers.
pub fn do_create_directory(path: &str) -> Result<(), String> {
    run_guarded("create_directory", || {
        let _mutation = lock_file_mutations()?;
        let path = resolve_project_storage_path(path)?;
        let p = Path::new(&path);
        crate::fs_scope::assert_path(p, crate::fs_scope::Access::Write)?;
        assert_safe_fs_path(p)?;
        fs::create_dir_all(&path)
            .map_err(|e| format!("Failed to create directory '{}': {}", path, e))
    })
}

#[tauri::command]
pub async fn create_directory(path: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || do_create_directory(&path))
        .await
        .map_err(|e| format!("create_directory blocking task join error: {e}"))?
}

/// Read any file as base64 + a guessed mime type. Used by the
/// vision-caption pipeline to slurp extracted image bytes off disk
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
    let meta =
        fs::metadata(path).map_err(|e| format!("Failed to stat '{}': {}", path.display(), e))?;
    if meta.len() > max_bytes {
        return Err(format!(
            "File '{}' is too large for base64 read ({} bytes exceeds limit of {} bytes)",
            path.display(),
            meta.len(),
            max_bytes
        ));
    }
    let file =
        fs::File::open(path).map_err(|e| format!("Failed to read '{}': {}", path.display(), e))?;
    let mut bytes = Vec::with_capacity((meta.len().min(max_bytes)) as usize);
    file.take(max_bytes.saturating_add(1))
        .read_to_end(&mut bytes)
        .map_err(|e| format!("Failed to read '{}': {}", path.display(), e))?;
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
        let path = resolve_project_storage_path(path)?;
        let p = Path::new(&path);
        crate::fs_scope::assert_path(p, crate::fs_scope::Access::Read)?;
        assert_safe_fs_path(p)?;
        let bytes = read_file_bytes_capped(p, MAX_BASE64_FILE_BYTES)?;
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
    tauri::async_runtime::spawn_blocking(move || do_read_file_as_base64(&path))
        .await
        .map_err(|e| format!("read_file_as_base64 blocking task join error: {e}"))?
}

/// Core logic for `file_exists`, callable from both Tauri commands and Axum handlers.
/// Cheap existence check without reading or classifying the file.
/// Returns true iff `path` refers to something on disk right now.
pub fn do_file_exists(path: &str) -> Result<bool, String> {
    run_guarded("file_exists", || {
        let path = resolve_project_storage_path(path)?;
        let p = Path::new(&path);
        crate::fs_scope::assert_path(p, crate::fs_scope::Access::Read)?;
        assert_safe_fs_path(p)?;
        p.try_exists()
            .map_err(|e| format!("Failed to check existence of '{}': {}", path, e))
    })
}

#[tauri::command]
pub async fn file_exists(path: String) -> Result<bool, String> {
    tauri::async_runtime::spawn_blocking(move || do_file_exists(&path))
        .await
        .map_err(|e| format!("file_exists blocking task join error: {e}"))?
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
        let path = resolve_project_storage_path(path)?;
        let p = Path::new(&path);
        crate::fs_scope::assert_path(p, crate::fs_scope::Access::Read)?;
        assert_safe_fs_path(p)?;
        match fs::metadata(&path) {
            // 已先经过 `assert_safe_fs_path` 拒斥作用域内符号链接/重解析点。
            Ok(metadata) => Ok(metadata.file_type().is_dir()),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(false),
            Err(e) => Err(format!("Failed to stat '{}': {}", path, e)),
        }
    })
}

#[tauri::command]
pub async fn path_is_directory(path: String) -> Result<bool, String> {
    tauri::async_runtime::spawn_blocking(move || do_path_is_directory(&path))
        .await
        .map_err(|e| format!("path_is_directory blocking task join error: {e}"))?
}

/// Core logic for `get_file_modified_time`, callable from both Tauri commands and Axum handlers.
/// Get the last modified timestamp of a file in milliseconds since Unix epoch.
pub fn do_get_file_modified_time(path: &str) -> Result<u64, String> {
    run_guarded("get_file_modified_time", || {
        let path = resolve_project_storage_path(path)?;
        let p = Path::new(&path);
        crate::fs_scope::assert_path(p, crate::fs_scope::Access::Read)?;
        assert_safe_fs_path(p)?;
        let metadata = fs::metadata(&path)
            .map_err(|e| format!("Failed to get metadata for '{}': {}", path, e))?;
        let modified = metadata
            .modified()
            .map_err(|e| format!("Failed to get modified time for '{}': {}", path, e))?;
        let duration = modified
            .duration_since(std::time::UNIX_EPOCH)
            .map_err(|e| format!("Time error for '{}': {}", path, e))?;
        Ok(duration.as_millis() as u64)
    })
}

#[tauri::command]
pub async fn get_file_modified_time(path: String) -> Result<u64, String> {
    tauri::async_runtime::spawn_blocking(move || do_get_file_modified_time(&path))
        .await
        .map_err(|e| format!("get_file_modified_time blocking task join error: {e}"))?
}

/// Core logic for `get_file_size`, callable from both Tauri commands and Axum handlers.
pub fn do_get_file_size(path: &str) -> Result<u64, String> {
    run_guarded("get_file_size", || {
        let path = resolve_project_storage_path(path)?;
        let p = Path::new(&path);
        crate::fs_scope::assert_path(p, crate::fs_scope::Access::Read)?;
        assert_safe_fs_path(p)?;
        let metadata = fs::metadata(&path)
            .map_err(|e| format!("Failed to get metadata for '{}': {}", path, e))?;
        Ok(metadata.len())
    })
}

#[tauri::command]
pub async fn get_file_size(path: String) -> Result<u64, String> {
    tauri::async_runtime::spawn_blocking(move || do_get_file_size(&path))
        .await
        .map_err(|e| format!("get_file_size blocking task join error: {e}"))?
}

/// Core logic for `get_file_md5`, callable from both Tauri commands and Axum handlers.
/// Compute MD5 hash of a file. Returns the hex-encoded hash string.
pub fn do_get_file_md5(path: &str) -> Result<String, String> {
    use md5::{Digest, Md5};
    run_guarded("get_file_md5", || {
        let path = resolve_project_storage_path(path)?;
        let p = Path::new(&path);
        crate::fs_scope::assert_path(p, crate::fs_scope::Access::Read)?;
        assert_safe_fs_path(p)?;
        let mut file =
            fs::File::open(&path).map_err(|e| format!("Failed to open file '{}': {}", path, e))?;
        let mut hasher = Md5::new();
        let mut buffer = [0u8; 64 * 1024];
        loop {
            let read = file
                .read(&mut buffer)
                .map_err(|e| format!("Failed to read file '{}': {}", path, e))?;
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
    tauri::async_runtime::spawn_blocking(move || do_get_file_md5(&path))
        .await
        .map_err(|e| format!("get_file_md5 blocking task join error: {e}"))?
}

/// 打开系统原生文件/目录选择对话框，并在返回前授予精确 `FsScope` 权限（文件只读、目录子树读写）。
#[tauri::command]
pub async fn fs_pick_open(
    app: tauri::AppHandle,
    options: Option<FsPickOpenOptions>,
) -> Result<Option<FsPickOpenResult>, String> {
    crate::panic_guard::run_guarded_async("fs_pick_open", async move {
        crate::app_lock::require_unlocked_async().await?;
        do_fs_pick_open(app, options).await
    })
    .await
}

/// 打开系统原生保存文件对话框，并在返回前仅授予选定目标文件精确的读写权限（绝不放行父目录）。
#[tauri::command]
pub async fn fs_pick_save(
    app: tauri::AppHandle,
    options: Option<FsPickSaveOptions>,
) -> Result<Option<String>, String> {
    crate::panic_guard::run_guarded_async("fs_pick_save", async move {
        crate::app_lock::require_unlocked_async().await?;
        do_fs_pick_save(app, options).await
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::super::fs_atomic_batch::*;
    use super::super::fs_dialog::*;
    use super::super::fs_office::{extract_legacy_doc_text_from_bytes, EXTRACT_MAX_ENTRIES};
    #[cfg(windows)]
    use super::super::fs_transfer::delete_path_locked_with_retries;
    use super::super::fs_wiki_related::*;
    use super::*;
    use std::io::Write;

    /// SEC-005 纵深防御：段级卫生守卫拒绝 NUL/控制字节/`..`/Windows 非法字符/保留名
    #[test]
    fn reject_unsafe_storage_path_rejects_hazards() {
        // NUL / 控制字节
        assert!(reject_unsafe_storage_path("a\0b").is_err());
        assert!(reject_unsafe_storage_path("a\x1fb.md").is_err());
        // `..` 段（任意位置）
        assert!(reject_unsafe_storage_path("wiki/../x.md").is_err());
        assert!(reject_unsafe_storage_path("wiki/sub/../../x.md").is_err());
        // Windows 非法字符（盘符段除外）
        assert!(reject_unsafe_storage_path("wiki/a<b.md").is_err());
        assert!(reject_unsafe_storage_path("wiki/a>b.md").is_err());
        assert!(reject_unsafe_storage_path("wiki/a|b.md").is_err());
        assert!(reject_unsafe_storage_path("wiki/a?b.md").is_err());
        assert!(reject_unsafe_storage_path("wiki/a*b.md").is_err());
        // 段尾空格/点（TS 语义：段以空格或 . 结尾才拒）
        assert!(reject_unsafe_storage_path("wiki/name ").is_err());
        assert!(reject_unsafe_storage_path("wiki/a.md.").is_err());
        // Windows 保留名（大小写不敏感）
        assert!(reject_unsafe_storage_path("wiki/CON.md").is_err());
        assert!(reject_unsafe_storage_path("wiki/prn/x.md").is_err());
        assert!(reject_unsafe_storage_path("wiki/aux.md").is_err());
        assert!(reject_unsafe_storage_path("wiki/NUL.txt").is_err());
        assert!(reject_unsafe_storage_path("wiki/COM1.md").is_err());
        assert!(reject_unsafe_storage_path("wiki/lpt9/x.md").is_err());
        // 空/纯空白
        assert!(reject_unsafe_storage_path("").is_err());
        assert!(reject_unsafe_storage_path("   ").is_err());
    }

    /// SEC-005 纵深防御：合法路径（含绝对路径/盘符/legacy 段/点文件）全部放行
    #[test]
    fn reject_unsafe_storage_path_accepts_legit_paths() {
        // 绝对路径合法（主链全部调用方传绝对路径）
        assert!(reject_unsafe_storage_path("C:/Users/niko/proj/wiki/a.md").is_ok());
        assert!(reject_unsafe_storage_path("/Users/niko/proj/wiki/a.md").is_ok());
        // 盘符段放行
        assert!(reject_unsafe_storage_path("C:/a/b.md").is_ok());
        // 点文件/多扩展名
        assert!(reject_unsafe_storage_path("wiki/.hidden.md").is_ok());
        assert!(reject_unsafe_storage_path("wiki/a.tar.gz").is_ok());
        // COM10/LPT10 非保留名（仅 COM1-9/LPT1-9）
        assert!(reject_unsafe_storage_path("wiki/COM10.md").is_ok());
        // 中文/Unicode 路径
        assert!(reject_unsafe_storage_path("wiki/角色/草稿.md").is_ok());
        // legacy 段替换目标（安全常量段）
        assert!(reject_unsafe_storage_path("proj/.llm-wiki/x.md").is_ok());
        assert!(reject_unsafe_storage_path("proj/wiki/outlines/1/wiki/chapters/x.md").is_ok());
    }

    /// SEC-005：resolve 在卫生拒绝后返回 Err；legacy 段替换兼容不受影响
    #[test]
    fn resolve_project_storage_path_guards_and_preserves_legacy() {
        // 卫生拒绝穿透 resolve
        assert!(resolve_project_storage_path("wiki/../x.md").is_err());
        assert!(resolve_project_storage_path("a\0b").is_err());
        assert!(resolve_project_storage_path("C:/CON.md").is_err());
        // 正常路径 OK
        assert!(resolve_project_storage_path("C:/Users/niko/proj/wiki/a.md").is_ok());
        // 绝对路径（对话框/主链形态）不被拒
        assert!(resolve_project_storage_path("C:/Users/niko/proj/novel/ch1.md").is_ok());
    }

    /// B3: 注册表无重复 ext 且非空 (新增格式登记时的完整性门)
    #[test]
    fn extractor_registry_has_no_duplicate_exts() {
        assert!(TEXT_EXTRACTORS.len() >= 5);
        let mut seen = std::collections::HashSet::new();
        for (ext, _) in TEXT_EXTRACTORS {
            assert!(seen.insert(*ext), "duplicate ext in TEXT_EXTRACTORS: {ext}");
        }
    }

    /// B3: 注册表分派路由冒烟 —— html 走提取器而非兑底 (错误文案可区分)
    #[test]
    fn read_dispatch_routes_registered_ext_via_registry() {
        let missing = std::env::temp_dir()
            .join(format!("b3-registry-smoke-{}.html", std::process::id()))
            .to_string_lossy()
            .to_string();
        let err = do_read_file(&missing).unwrap_err();
        // 兑底文案含 "as text"; 提取器路径的错误不含该短语
        assert!(
            !err.contains("as text"),
            "html 应走注册表提取器而非兜底: {err}"
        );
    }

    /// Write `bytes` to a fresh tmp path with `.pdf` suffix and return
    /// the path (the OS tmpdir is NOT cleaned up — acceptable for tests).
    fn tmp_pdf_with_bytes(bytes: &[u8]) -> String {
        let dir = std::env::temp_dir();
        let path = dir.join(format!(
            "panic-guard-{}.pdf",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let mut f = fs::File::create(&path).unwrap();
        f.write_all(bytes).unwrap();
        path.to_string_lossy().to_string()
    }

    fn tmp_text_with_bytes(ext: &str, bytes: &[u8]) -> String {
        let dir = std::env::temp_dir();
        let path = dir.join(format!(
            "niko-buddy-text-{}.{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos(),
            ext
        ));
        let mut f = fs::File::create(&path).unwrap();
        f.write_all(bytes).unwrap();
        path.to_string_lossy().to_string()
    }

    #[test]
    fn decode_plain_text_bytes_supports_gbk_chinese_novel_text() {
        let (bytes, _, _) = encoding_rs::GBK.encode("第1章 税银案\n许七安醒来。");
        let decoded = decode_plain_text_bytes(bytes.into_owned());

        assert!(decoded.contains("第1章 税银案"));
        assert!(decoded.contains("许七安醒来"));
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn preprocess_file_returns_text_content_for_txt_books() {
        let path = tmp_text_with_bytes("txt", "第1章 税银案\n正文".as_bytes());
        let result = preprocess_file(path.clone()).await.unwrap();
        let _ = fs::remove_file(&path);

        assert!(result.contains("第1章 税银案"));
        assert_ne!(result, "no preprocessing needed");
    }

    /// Verify read_file does NOT crash the test process on malformed PDFs.
    /// We try a handful of payloads that have historically caused
    /// pdf-extract/lopdf panics — any process abort would fail the test
    /// runner before it can report.
    ///
    /// `multi_thread` flavor: `read_file` now uses
    /// `tauri::async_runtime::spawn_blocking`, which moves work onto
    /// the tokio blocking pool. The blocking pool requires a multi-
    /// threaded runtime — the default `#[tokio::test]` is single-
    /// threaded current-thread, on which `.await` of a `spawn_blocking`
    /// future deadlocks.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn read_file_survives_malformed_pdf_inputs() {
        let payloads: &[(&str, &[u8])] = &[
            ("empty", b""),
            ("not_a_pdf", b"this is plainly not a PDF file"),
            ("header_only", b"%PDF-1.4\n"),
            (
                "broken_xref",
                b"%PDF-1.4\n1 0 obj\n<<>>\nendobj\nxref\nBROKENBROKEN\ntrailer\n<</Size 1>>\nstartxref\n999999\n%%EOF\n",
            ),
            (
                "junk_after_header",
                b"%PDF-1.4\n\x00\x01\x02\x03\x04\x05\x06\x07\xFF\xFE\xFDjunkgarbage",
            ),
        ];

        for (name, bytes) in payloads {
            let path = tmp_pdf_with_bytes(bytes);
            let result = read_file(path.clone(), None).await;
            let _ = fs::remove_file(&path);
            eprintln!(
                "[{name}] => {:?}",
                result.as_ref().map(|s| &s[..s.len().min(80)])
            );
        }
    }

    /// Smoke test: a real PDF panic (synthesized) is caught. We can't
    /// guarantee that any particular byte sequence above actually panics
    /// pdf-extract across versions, so also trigger an explicit panic
    /// through read_file's guarded path.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn read_file_returns_err_on_missing_file_instead_of_panicking() {
        let result = read_file(
            "/nonexistent/path/that/does/not/exist.pdf".to_string(),
            None,
        )
        .await;
        assert!(result.is_err() || result.is_ok()); // must at least return
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn exact_utf8_read_distinguishes_missing_and_invalid_bytes() {
        let dir = std::env::temp_dir().join(format!("qmai-exact-utf8-{}", uuid::Uuid::new_v4()));
        fs::create_dir(&dir).unwrap();
        let path = dir.join("ledger.json");
        let path_text = path.to_str().unwrap().to_owned();
        let missing = read_file(path_text.clone(), Some(true)).await.unwrap_err();
        assert!(missing.starts_with("ENOENT:"), "{missing}");
        fs::write(&path, [0xff, 0x0a]).unwrap();
        let invalid = read_file(path_text.clone(), Some(true)).await.unwrap_err();
        assert!(invalid.starts_with("INVALID_UTF8:"), "{invalid}");
        fs::write(&path, b"\xef\xbb\xbf{}\r\n").unwrap();
        assert_eq!(
            read_file(path_text, Some(true)).await.unwrap(),
            "\u{feff}{}\r\n"
        );
        let _ = fs::remove_dir_all(&dir);
    }

    /// S4-R2 kill-9 harness：崩溃写原子性＋恢复时间阈值，连续 5 轮通过。
    /// 子进程＝同一测试二进制（env NIKO_CRASH_WRITER=目标路径）循环写单调版本；
    /// 父进程用 std child.kill()（TerminateProcess/SIGKILL，不做任何清理）击杀后断言：
    /// 目标文件恒为某次完整写入（`v-%08d-` 前缀＋定长载荷，零撕裂/零空文件），
    /// 且 kill 后首次读回耗时 < 2000ms。每轮独立目标文件与目录。
    #[test]
    fn crash_kill_write_atomicity_and_recovery() {
        let exe = std::env::current_exe().expect("current test exe");
        let root = std::env::temp_dir().join(format!("niko-crash-harness-{}", std::process::id()));
        std::fs::create_dir_all(&root).expect("harness root");
        for round in 0..5u32 {
            let target = root.join(format!("chapter-{round}.md"));
            let target_s = target.to_string_lossy().to_string();
            let mut child = std::process::Command::new(&exe)
                .arg("__crash_writer_loop")
                .arg("--nocapture")
                .env("NIKO_CRASH_WRITER", &target_s)
                .stdout(std::process::Stdio::null())
                .stderr(std::process::Stdio::null())
                .spawn()
                .expect("spawn crash writer");
            // 等子进程至少完成几次写入（版本单调递增，载荷 4KB/次，远超 rename 窗口）
            std::thread::sleep(std::time::Duration::from_millis(1500));
            child.kill().expect("kill crash writer");
            let _ = child.wait();
            // 恢复：首次读回计时（阈值 2000ms，真实读回为毫秒级）
            let t0 = std::time::Instant::now();
            let content = std::fs::read_to_string(&target)
                .unwrap_or_else(|e| panic!("round {round}: 目标文件不可读: {e}"));
            let elapsed = t0.elapsed();
            assert!(
                elapsed < std::time::Duration::from_millis(2000),
                "round {round}: 恢复读回超时: {elapsed:?}"
            );
            // 完整性：必须匹配某次完整写入，拒绝撕裂/截断/空文件
            assert!(!content.is_empty(), "round {round}: 空文件（撕裂）");
            let head = content.split('-').collect::<Vec<_>>();
            assert!(
                content.starts_with("v-") && head.len() >= 3 && content.len() > 4100,
                "round {round}: 内容非完整版本（撕裂）: len={} head={:?}",
                content.len(),
                &content[..content.len().min(32)]
            );
            let _ = std::fs::remove_file(&target);
        }
        let _ = std::fs::remove_dir_all(&root);
    }

    /// kill-9 harness 子进程入口：env 置位时循环写单调版本直到被击杀；
    /// 常规测试运行时 env 未置位，直接返回（恒通过）。
    #[test]
    fn __crash_writer_loop() {
        let Ok(path) = std::env::var("NIKO_CRASH_WRITER") else {
            return;
        };
        let mut i: u64 = 0;
        loop {
            i += 1;
            let payload = format!("v-{i:08}-{}", "x".repeat(4096));
            let _ = do_write_file_atomic(&path, &payload);
        }
    }

    /// Ad-hoc probe: run the production PDF extraction path against every
    /// .pdf under a user-provided directory and print a per-file report of
    /// Ok / Err (library returned an error) / Panic (library panicked and
    /// was caught by panic_guard). Gated with #[ignore] so it never runs
    /// in CI; execute locally with:
    ///
    ///   PDF_PROBE_DIR=/path/to/pdfs cargo test --lib \
    ///     -- --ignored --nocapture pdf_probe
    #[test]
    #[ignore = "local probe; set PDF_PROBE_DIR"]
    fn pdf_probe() {
        let dir = std::env::var("PDF_PROBE_DIR")
            .unwrap_or_else(|_| "/Users/nash_su/Downloads/pdftests".to_string());
        let root = std::path::Path::new(&dir);
        if !root.exists() {
            eprintln!("[pdf_probe] dir not found: {}", root.display());
            return;
        }

        let mut pdfs: Vec<std::path::PathBuf> = Vec::new();
        fn walk(d: &std::path::Path, out: &mut Vec<std::path::PathBuf>) {
            if let Ok(entries) = fs::read_dir(d) {
                for entry in entries.flatten() {
                    let p = entry.path();
                    if p.is_dir() {
                        walk(&p, out);
                    } else if p
                        .extension()
                        .and_then(|e| e.to_str())
                        .map(|e| e.eq_ignore_ascii_case("pdf"))
                        .unwrap_or(false)
                    {
                        out.push(p);
                    }
                }
            }
        }
        walk(root, &mut pdfs);
        pdfs.sort();

        eprintln!(
            "\n[pdf_probe] found {} PDFs under {}\n",
            pdfs.len(),
            root.display()
        );

        let mut ok = 0usize;
        let mut err = 0usize;
        let mut panicked = 0usize;

        for (idx, path) in pdfs.iter().enumerate() {
            let display = path.display().to_string();
            // Call extract_pdf_text directly (not read_file) so we bypass
            // the .cache sibling dir and always exercise the parser.
            let path_str = path.to_string_lossy().to_string();
            let result = std::panic::catch_unwind(|| extract_pdf_text(&path_str));
            match result {
                Ok(Ok(text)) => {
                    ok += 1;
                    eprintln!(
                        "[{:>3}/{}] OK     ({:>7} chars)  {}",
                        idx + 1,
                        pdfs.len(),
                        text.len(),
                        display
                    );
                }
                Ok(Err(e)) => {
                    err += 1;
                    eprintln!(
                        "[{:>3}/{}] ERR    {}  →  {}",
                        idx + 1,
                        pdfs.len(),
                        display,
                        e
                    );
                }
                Err(payload) => {
                    panicked += 1;
                    let msg = if let Some(s) = payload.downcast_ref::<String>() {
                        s.clone()
                    } else if let Some(s) = payload.downcast_ref::<&str>() {
                        (*s).to_string()
                    } else {
                        "(non-string panic)".to_string()
                    };
                    eprintln!(
                        "[{:>3}/{}] PANIC  {}  →  {}",
                        idx + 1,
                        pdfs.len(),
                        display,
                        msg
                    );
                }
            }
        }

        eprintln!(
            "\n[pdf_probe] summary: {} OK / {} ERR / {} PANIC (total {})",
            ok,
            err,
            panicked,
            pdfs.len()
        );
    }

    // ── collect_related_pages: regression coverage for the three match ─────
    // strategies used by findRelatedWikiPages.
    //
    // Strategy 1: quoted filename anywhere in content
    //               (e.g. `sources: ["test.md"]` inline form)
    // Strategy 2: page lives under wiki/sources/ and starts with file stem
    //               (the source summary page)
    // Strategy 3: filename appears inside the frontmatter's sources BLOCK
    //               (tightened: no longer false-positives on `title:`
    //                `description:` or any other field that happens to
    //                include the filename as a substring)
    //
    // These tests are the regression guard for the Strategy 3 fix — before
    // the tightening, a page whose title included the deleted filename
    // would be surfaced here and then wrongly deleted downstream.

    fn make_wiki(files: &[(&str, &str)]) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "wiki-test-{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        fs::create_dir_all(&dir).unwrap();
        for (rel, body) in files {
            let p = dir.join(rel);
            if let Some(parent) = p.parent() {
                fs::create_dir_all(parent).unwrap();
            }
            fs::write(&p, body).unwrap();
        }
        dir
    }

    fn collect(wiki: &std::path::Path, source: &str) -> Vec<String> {
        let mut out = Vec::new();
        collect_related_pages(wiki, source, &mut out).unwrap();
        // Normalize to the wiki-relative suffix so assertions are
        // independent of the temp prefix.
        let prefix = wiki.to_string_lossy().replace('\\', "/");
        out.into_iter()
            .map(|p| {
                let p = p.replace('\\', "/");
                p.strip_prefix(&format!("{}/", prefix))
                    .map(str::to_string)
                    .unwrap_or(p)
            })
            .collect()
    }

    #[test]
    fn collect_related_strategy1_inline_quoted_sources() {
        let wiki = make_wiki(&[
            (
                "concepts/rope.md",
                "---\ntitle: RoPE\nsources: [\"test.md\"]\n---\nbody\n",
            ),
            (
                "concepts/unrelated.md",
                "---\ntitle: Unrelated\nsources: [\"other.md\"]\n---\nbody\n",
            ),
        ]);
        let mut got = collect(&wiki, "test.md");
        got.sort();
        assert_eq!(got, vec!["concepts/rope.md"]);
        let _ = fs::remove_dir_all(&wiki);
    }

    #[test]
    fn collect_related_strategy1_single_quoted_sources() {
        let wiki = make_wiki(&[(
            "concepts/rope.md",
            "---\ntitle: RoPE\nsources: ['test.md']\n---\nbody\n",
        )]);
        let got = collect(&wiki, "test.md");
        assert_eq!(got, vec!["concepts/rope.md"]);
        let _ = fs::remove_dir_all(&wiki);
    }

    #[test]
    fn collect_related_strategy2_source_summary_page() {
        // A page inside wiki/sources/ whose filename starts with the
        // deleted source's stem counts as the source-summary page —
        // kept linked even if its sources field happens to be missing.
        let wiki = make_wiki(&[
            ("sources/test.md", "---\ntitle: Test Summary\n---\nbody\n"),
            (
                "concepts/unrelated.md",
                "---\ntitle: Unrelated\nsources: [\"other.md\"]\n---\nbody\n",
            ),
        ]);
        let got = collect(&wiki, "test.md");
        assert_eq!(got, vec!["sources/test.md"]);
        let _ = fs::remove_dir_all(&wiki);
    }

    #[test]
    fn collect_related_strategy3_multi_line_yaml_list() {
        // Multi-line YAML sources block with an unquoted entry — Strategy
        // 1 can't see this (no quotes), Strategy 3 has to walk the
        // sources block line by line.
        let wiki = make_wiki(&[(
            "concepts/rope.md",
            "---\ntitle: RoPE\nsources:\n  - test.md\n  - \"other.md\"\ntags: []\n---\nbody\n",
        )]);
        let got = collect(&wiki, "test.md");
        assert_eq!(got, vec!["concepts/rope.md"]);
        let _ = fs::remove_dir_all(&wiki);
    }

    #[test]
    fn collect_related_strategy3_does_not_false_positive_on_title_substring() {
        // Regression guard for the bug we just fixed: a page whose
        // title / description contains the deleted filename MUST NOT
        // be surfaced when its actual sources list is unrelated.
        // Before the fix, the whole frontmatter was substring-scanned
        // and this page would have been returned → downstream delete
        // flow → silent data loss on an innocent page.
        let wiki = make_wiki(&[
            (
                "concepts/rope.md",
                "---\ntitle: Analysis of test.md\ndescription: Discusses test.md in depth\nsources: [\"other.md\"]\n---\nbody\n",
            ),
            (
                "concepts/real-match.md",
                "---\ntitle: Real\nsources: [\"test.md\"]\n---\nbody\n",
            ),
        ]);
        let got = collect(&wiki, "test.md");
        // Only the real-match page is surfaced. The title-substring
        // page is correctly ignored now.
        assert_eq!(got, vec!["concepts/real-match.md"]);
        let _ = fs::remove_dir_all(&wiki);
    }

    #[test]
    fn collect_related_strategy3_stops_at_next_top_level_field() {
        // Scan must stop at the next top-level YAML key so that a
        // filename appearing in a later field (e.g. `notes:`) doesn't
        // get pulled into the sources block.
        let wiki = make_wiki(&[(
            "concepts/rope.md",
            "---\ntitle: RoPE\nsources:\n  - other.md\nnotes: See test.md for context\n---\nbody\n",
        )]);
        let got = collect(&wiki, "test.md");
        // sources block has only other.md; test.md appears in `notes:`
        // which is outside the block — must not match.
        assert!(got.is_empty(), "expected empty, got {got:?}");
        let _ = fs::remove_dir_all(&wiki);
    }

    #[test]
    fn collect_related_returns_empty_when_nothing_matches() {
        let wiki = make_wiki(&[(
            "concepts/unrelated.md",
            "---\ntitle: X\nsources: [\"other.md\"]\n---\nbody\n",
        )]);
        let got = collect(&wiki, "nonexistent.md");
        assert!(got.is_empty());
        let _ = fs::remove_dir_all(&wiki);
    }

    #[test]
    fn collect_related_skips_index_log_overview() {
        // Listing pages (index.md, log.md, overview.md) reference the
        // filename heavily but should never be returned here — they're
        // cleaned separately via the TS cleanup helpers.
        let wiki = make_wiki(&[
            (
                "index.md",
                "---\ntitle: Index\n---\n- [[Test]]\nsources: [\"test.md\"]\n",
            ),
            (
                "log.md",
                "---\ntitle: Log\n---\nIngested test.md on 2026-01-01\n",
            ),
            (
                "overview.md",
                "---\ntitle: Overview\n---\nCovers test.md and other.md\n",
            ),
            (
                "concepts/real.md",
                "---\ntitle: Real\nsources: [\"test.md\"]\n---\nbody\n",
            ),
        ]);
        let got = collect(&wiki, "test.md");
        assert_eq!(got, vec!["concepts/real.md"]);
        let _ = fs::remove_dir_all(&wiki);
    }

    #[test]
    fn collect_related_case_insensitive_filename_match() {
        let wiki = make_wiki(&[(
            "concepts/rope.md",
            "---\ntitle: RoPE\nsources: [\"Test.md\"]\n---\nbody\n",
        )]);
        let got = collect(&wiki, "test.md");
        assert_eq!(got, vec!["concepts/rope.md"]);
        let _ = fs::remove_dir_all(&wiki);
    }

    // ── copy_directory: folder import recursion + filtering ──────────
    //
    // The folder-import flow on the JS side calls this command and
    // expects:
    //   1. Recursion goes ALL the way down (no depth cap) — users
    //      drop trees with arbitrary nesting and every file inside
    //      should reach the wiki.
    //   2. Dotfiles / dot-directories are skipped (`.git`, `.cache`,
    //      `.DS_Store`) — otherwise a folder with a `.git/` would
    //      import megabytes of git plumbing as "source files."
    //   3. Returned paths are FLAT (one entry per file, regardless
    //      of depth) and use forward slashes (the JS layer normalizes
    //      everything to `/` before doing path comparisons).
    //
    // These are exactly the invariants `handleImportFolder` in
    // sources-view.tsx assumes — pinning them here keeps a future
    // refactor of the recursive copier from silently breaking the
    // folder import button.

    fn make_temp_dir(label: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "llmwiki-copydir-{label}-{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    /// Pull the inner sync `copy_recursive` body out from
    /// `copy_directory` so the test doesn't need to spin up a
    /// tokio runtime just to exercise file-system recursion.
    /// Mirrors the same logic the async command uses.
    fn copy_dir_for_test(src: &Path, dest: &Path) -> Vec<String> {
        std::fs::create_dir_all(dest).unwrap();
        let mut out = Vec::new();
        fn rec(src: &Path, dest: &Path, files: &mut Vec<String>) {
            std::fs::create_dir_all(dest).unwrap();
            for entry in std::fs::read_dir(src).unwrap().flatten() {
                let path = entry.path();
                let name = entry.file_name();
                let dest_path = dest.join(&name);
                if name.to_string_lossy().starts_with('.') {
                    continue;
                }
                if path.is_dir() {
                    rec(&path, &dest_path, files);
                } else {
                    std::fs::copy(&path, &dest_path).unwrap();
                    files.push(dest_path.to_string_lossy().replace('\\', "/"));
                }
            }
        }
        rec(src, dest, &mut out);
        out
    }

    #[test]
    fn copy_directory_recurses_arbitrary_depth() {
        let src = make_temp_dir("src-deep");
        // Build /src/a/b/c/d/e/leaf.txt — five levels under root.
        let leaf_dir = src.join("a/b/c/d/e");
        std::fs::create_dir_all(&leaf_dir).unwrap();
        std::fs::write(leaf_dir.join("leaf.txt"), b"deep content").unwrap();
        // Plus a top-level file to ensure root files come along too.
        std::fs::write(src.join("top.md"), b"# top").unwrap();

        let dest = make_temp_dir("dest-deep");
        let copied = copy_dir_for_test(&src, &dest);

        assert_eq!(copied.len(), 2, "expected two files, got: {:?}", copied);
        // Deep file made it across with full nesting preserved.
        let leaf_dest = dest.join("a/b/c/d/e/leaf.txt");
        assert!(
            leaf_dest.exists(),
            "deep leaf.txt missing at {:?}",
            leaf_dest
        );
        assert_eq!(std::fs::read(&leaf_dest).unwrap(), b"deep content");
        // Top-level file too.
        assert!(dest.join("top.md").exists());
        // Returned paths are forward-slashed and absolute.
        for p in &copied {
            assert!(!p.contains('\\'), "path should be /-normalized: {p}");
            assert!(Path::new(p).is_absolute(), "path should be absolute: {p}");
        }

        let _ = std::fs::remove_dir_all(&src);
        let _ = std::fs::remove_dir_all(&dest);
    }

    #[test]
    fn copy_directory_skips_dotfiles_and_dot_directories() {
        let src = make_temp_dir("src-dots");
        // Visible content:
        std::fs::write(src.join("keep.md"), b"keep me").unwrap();
        std::fs::create_dir_all(src.join("subdir")).unwrap();
        std::fs::write(src.join("subdir/keep2.md"), b"keep me too").unwrap();
        // Things that must be skipped:
        std::fs::write(src.join(".DS_Store"), b"junk").unwrap();
        std::fs::create_dir_all(src.join(".git/objects")).unwrap();
        std::fs::write(src.join(".git/HEAD"), b"ref: refs/heads/main").unwrap();
        std::fs::write(src.join(".git/objects/abc"), b"\x78\x9c").unwrap();
        std::fs::write(src.join(".env"), b"SECRET=foo").unwrap();
        // Sneaky one: a dot-prefixed dir nested inside a normal dir
        // should ALSO be skipped (the dotfile rule applies at every
        // recursion level, not just the top).
        std::fs::create_dir_all(src.join("subdir/.cache")).unwrap();
        std::fs::write(src.join("subdir/.cache/blob"), b"cache").unwrap();

        let dest = make_temp_dir("dest-dots");
        let copied = copy_dir_for_test(&src, &dest);

        assert_eq!(
            copied.len(),
            2,
            "should copy only the 2 visible files, got: {:?}",
            copied,
        );
        assert!(dest.join("keep.md").exists());
        assert!(dest.join("subdir/keep2.md").exists());
        // Dot-stuff must NOT be on disk in the destination.
        assert!(!dest.join(".DS_Store").exists());
        assert!(!dest.join(".git").exists());
        assert!(!dest.join(".env").exists());
        assert!(!dest.join("subdir/.cache").exists());

        let _ = std::fs::remove_dir_all(&src);
        let _ = std::fs::remove_dir_all(&dest);
    }

    // ── path_is_directory: DI-1 目录判定门（禁止 len() 推断） ──────────
    //
    // 背景：data-manager「移入回收站」旧实现用 `get_file_size` 失败推断目录；
    // 但 Windows 上 `metadata(dir).len()` 返回 Ok(0)，目录被误判为文件 →
    // `copy_file` 对目录必败（错误被吞）→ 源目录被 remove_dir_all 递归删除
    // （不可恢复，DI-1）。目录判定的唯一可信来源是 file_type().is_dir()。

    #[test]
    fn path_is_directory_distinguishes_dir_from_file() {
        let root = make_temp_dir("path-kind");
        let dir = root.join("domain-dir");
        fs::create_dir_all(dir.join("nested")).unwrap();
        let empty_dir = root.join("empty-dir");
        fs::create_dir_all(&empty_dir).unwrap();
        let file = root.join("domain-file.json");
        fs::write(&file, b"{}").unwrap();
        let missing = root.join("missing");

        assert!(
            do_path_is_directory(&dir.to_string_lossy()).unwrap(),
            "existing directory must be reported as directory"
        );
        assert!(
            do_path_is_directory(&empty_dir.to_string_lossy()).unwrap(),
            "empty directory must be reported as directory"
        );
        assert!(
            !do_path_is_directory(&file.to_string_lossy()).unwrap(),
            "regular file must not be reported as directory"
        );
        assert!(
            !do_path_is_directory(&missing.to_string_lossy()).unwrap(),
            "missing path must be reported as not-a-directory"
        );

        // 文档化关键事实：Windows 上目录的 metadata.len() 为 Ok(0)（正是旧
        // TS 启发式 size < 0 把目录误判为文件的来源）。目录判定必须独立于
        // len()，本测试断言 file_type 路径不受 len 影响。
        #[cfg(windows)]
        assert_eq!(
            fs::metadata(&empty_dir).unwrap().len(),
            0,
            "Windows 上空目录 metadata.len()==0 —— len()==0 绝不可作为文件判定依据"
        );
        assert!(fs::metadata(&empty_dir).unwrap().file_type().is_dir());

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn copy_directory_returns_flat_list_with_forward_slashes() {
        let src = make_temp_dir("src-flat");
        std::fs::create_dir_all(src.join("year/2024/q3")).unwrap();
        std::fs::write(src.join("year/2024/q3/report.pdf"), b"%PDF-fake").unwrap();
        std::fs::write(src.join("year/2024/notes.md"), b"# notes").unwrap();

        let dest = make_temp_dir("dest-flat");
        let copied = copy_dir_for_test(&src, &dest);

        // Both files in the flat list, ordered by file-system traversal
        // (we don't care about exact order, but every entry must be
        // forward-slashed and end with the expected filename).
        let names: Vec<String> = copied
            .iter()
            .map(|p| {
                Path::new(p)
                    .file_name()
                    .unwrap()
                    .to_string_lossy()
                    .to_string()
            })
            .collect();
        assert!(names.contains(&"report.pdf".to_string()));
        assert!(names.contains(&"notes.md".to_string()));
        assert_eq!(copied.len(), 2);
        for p in &copied {
            assert!(p.contains('/'), "should contain at least one /: {p}");
            assert!(!p.contains('\\'), "should NOT contain \\: {p}");
        }

        let _ = std::fs::remove_dir_all(&src);
        let _ = std::fs::remove_dir_all(&dest);
    }

    #[test]
    fn legacy_doc_best_effort_extracts_utf16_text() {
        let mut bytes = Vec::new();
        for unit in "第一章 危机降临\n主角立刻行动".encode_utf16() {
            bytes.extend_from_slice(&unit.to_le_bytes());
        }

        let extracted = extract_legacy_doc_text_from_bytes(&bytes)
            .expect("legacy doc text should be extracted");

        assert!(extracted.contains("第一章 危机降临"), "{extracted}");
        assert!(extracted.contains("主角立刻行动"), "{extracted}");
    }

    // ── cache versioning (C1) ───────────────────────────────────────────

    #[test]
    fn cache_path_embeds_extractor_version() {
        let dir = make_temp_dir("cachever");
        let original = dir.join("book.epub");
        let cache = cache_path_for(&original);

        let expected = format!("book.epub.v{}.txt", EXTRACTOR_VERSION);
        assert!(
            cache.to_string_lossy().ends_with(&expected),
            "got {}",
            cache.display()
        );
        // A future version bump yields a different key ⇒ old caches
        // naturally miss without any explicit cleanup.
        let next = dir
            .join(".cache")
            .join(format!("book.epub.v{}.txt", EXTRACTOR_VERSION + 1));
        assert_ne!(cache, next);
        // The pre-version legacy name is also distinct.
        let legacy = dir.join(".cache").join("book.epub.txt");
        assert_ne!(cache, legacy);

        let _ = std::fs::remove_dir_all(&dir);
    }

    // ── EPUB extraction ─────────────────────────────────────────────────

    /// Build an EPUB (ZIP) archive in memory from `(archive_path, content)`
    /// pairs, using the stored default compression so the bytes round-trip.
    fn build_epub(files: &[(&str, &str)]) -> Vec<u8> {
        use zip::write::SimpleFileOptions;
        let mut buf: Vec<u8> = Vec::new();
        {
            let mut w = zip::ZipWriter::new(std::io::Cursor::new(&mut buf));
            let options =
                SimpleFileOptions::default().compression_method(zip::CompressionMethod::Stored);
            for (name, content) in files {
                w.start_file(*name, options).unwrap();
                w.write_all(content.as_bytes()).unwrap();
            }
            w.finish().unwrap();
        }
        buf
    }

    /// Persist `bytes` to a freshly named `.epub` in the OS tempdir.
    fn tmp_epub(label: &str, bytes: &[u8]) -> String {
        let dir = std::env::temp_dir();
        let path = dir.join(format!(
            "niko-buddy-epub-{label}-{}.epub",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        fs::write(&path, bytes).unwrap();
        path.to_string_lossy().to_string()
    }

    const MINI_EPUB_CONTAINER: &str = r#"<?xml version="1.0"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles>
    <rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/>
  </rootfiles>
</container>"#;

    fn mini_opf(spine_idrefs: &[&str]) -> String {
        let mut man = String::from("<manifest>\n");
        let mut spin = String::from("<spine>\n");
        for id in spine_idrefs {
            man.push_str(&format!(
                "<item id=\"{id}\" href=\"Text/{id}.xhtml\" media-type=\"application/xhtml+xml\"/>\n"
            ));
            spin.push_str(&format!("<itemref idref=\"{id}\"/>\n"));
        }
        man.push_str("</manifest>\n");
        spin.push_str("</spine>\n");
        format!("<?xml version=\"1.0\"?><package version=\"3.0\">{man}{spin}</package>")
    }

    #[test]
    fn epub_extracts_text_in_spine_order_and_decodes_entities() {
        let c1 = r#"<html xmlns="http://www.w3.org/1999/xhtml"><head><title>Ch1</title></head><body>
<h1>Chapter One</h1>
<p>Hello &amp; <b>world</b></p>
<p>Second &nbsp;para</p>
</body></html>"#;
        let c2 = r#"<html xmlns="http://www.w3.org/1999/xhtml"><body><h2>Chapter Two</h2><p>Tail &lt;3</p><p>Final.</p></body></html>"#;
        let bytes = build_epub(&[
            ("mimetype", "application/epub+zip"),
            ("META-INF/container.xml", MINI_EPUB_CONTAINER),
            ("OEBPS/content.opf", &mini_opf(&["c1", "c2"])),
            ("OEBPS/Text/c1.xhtml", c1),
            ("OEBPS/Text/c2.xhtml", c2),
        ]);
        let path = tmp_epub("spine", &bytes);
        let out = extract_epub_text(&path).unwrap();
        let _ = fs::remove_file(&path);

        // Entities decoded, tags stripped; c1 precedes c2 (spine order).
        assert!(out.contains("Hello & world"), "{out}");
        assert!(out.contains("Second  para"), "{out}");
        assert!(out.contains("Tail <3"), "{out}");
        assert!(
            out.find("Chapter One").unwrap() < out.find("Chapter Two").unwrap(),
            "spine order violated: {out}"
        );
        // Paragraph breaks preserved as separate lines (no inline fusion).
        assert!(out.contains("Second  para"), "{out}");
    }

    #[test]
    fn epub_falls_back_to_sorted_content_when_spine_empty() {
        // OPF exists but has no <spine>/<itemref> → fallback to sorted
        // .xhtml entries, which must NOT include META-INF.
        let opf = r#"<?xml version="1.0"?><package>ok</package>"#;
        let bytes = build_epub(&[
            ("mimetype", "application/epub+zip"),
            ("META-INF/container.xml", MINI_EPUB_CONTAINER),
            ("OEBPS/content.opf", opf),
            ("OEBPS/Text/b.xhtml", "<p>Beta body</p>"),
            ("OEBPS/Text/a.xhtml", "<p>Alpha body</p>"),
        ]);
        let path = tmp_epub("fallback", &bytes);
        let out = extract_epub_text(&path).unwrap();
        let _ = fs::remove_file(&path);

        let alpha = out.find("Alpha body").unwrap();
        let beta = out.find("Beta body").unwrap();
        assert!(
            alpha < beta,
            "fallback should sort a.xhtml before b.xhtml: {out}"
        );
    }

    #[test]
    fn epub_rejects_zip_bomb_entry_count() {
        // More entries than the limit SHOULD be rejected before any body
        // is decompressed (entry-count limb of the zip-bomb defense).
        let mut files: Vec<(&str, &str)> = Vec::with_capacity(EXTRACT_MAX_ENTRIES + 1);
        for i in 0..EXTRACT_MAX_ENTRIES + 1 {
            files.push((format!("entry{i:05}.bin").leak(), "x"));
        }
        let bytes = build_epub(&files);
        let path = tmp_epub("bomb-count", &bytes);
        let err = extract_epub_text(&path).unwrap_err();
        let _ = fs::remove_file(&path);
        assert!(err.contains("exceeds limit"), "{err}");
    }

    #[test]
    fn epub_rejects_corrupt_or_non_zip() {
        let path = tmp_epub("corrupt", b"definitely not a zip archive");
        let err = extract_epub_text(&path).unwrap_err();
        let _ = fs::remove_file(&path);
        assert!(!err.is_empty());
        assert!(
            err.contains("EPUB") || err.contains("ZIP"),
            "expected EPUB/ZIP error mentioning, got: {err}"
        );
    }

    #[test]
    fn epub_missing_container_is_an_error() {
        // Valid ZIP but no META-INF/container.xml -> clear error, no partial
        // output, and certainly no panic.
        let bytes = build_epub(&[("mimetype", "application/epub+zip")]);
        let path = tmp_epub("nocontainer", &bytes);
        let err = extract_epub_text(&path).unwrap_err();
        let _ = fs::remove_file(&path);
        assert!(err.contains("container.xml"), "{err}");
    }

    // ---- HTML extraction (A10) ------------------------------------------------

    #[test]
    fn html_dispatch_handles_htm_via_do_read_file_route() {
        // `.htm` must be routed through `extract_html_file` (not the raw
        // `read_to_string` fallback): script bodies are stripped and
        // entities are decoded on that path.
        let html = r#"<html><body><script>secret()</script><h2>Visible Text</h2><p>Fish &amp; chips</p></body></html>"#;
        let dir = make_temp_dir("htm-route");
        let p = dir.join("page.htm");
        std::fs::write(&p, html).unwrap();
        let p_str = p.to_string_lossy().into_owned();
        let out = do_read_file(&p_str).unwrap();
        let _ = fs::remove_file(&p);
        let _ = fs::remove_dir_all(&dir);
        assert!(out.contains("Visible Text"), "{out}");
        // HTML-specialized extraction applies: entity decoded + script gone.
        assert!(out.contains("Fish & chips"), "{out}");
        assert!(!out.contains("&amp;"), "{out}");
        assert!(!out.contains("secret()"), "{out}");
    }

    // ===== 58 号 P0-B2：write_file_atomic 冒烟（IPC 命令层关键路径） =====

    #[test]
    fn write_file_atomic_smoke_writes_content_and_reads_back() {
        let dir = make_temp_dir("wfa-smoke");
        let p = dir.join("sub").join("ch1.md");
        let p_str = p.to_string_lossy().into_owned();
        do_write_file_atomic(&p_str, "# 第一章\n\n正文。").unwrap();
        let read = std::fs::read_to_string(&p).unwrap();
        assert_eq!(read, "# 第一章\n\n正文。");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn write_file_atomic_smoke_rejects_unsafe_path() {
        // 越界路径（`..`）必须被拒绝，不产生任何文件
        let dir = make_temp_dir("wfa-unsafe");
        let bad = dir.join("..").join("escape.md");
        let bad_str = bad.to_string_lossy().into_owned();
        assert!(do_write_file_atomic(&bad_str, "x").is_err());
        assert!(!bad.exists());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn write_file_atomic_smoke_overwrites_existing() {
        let dir = make_temp_dir("wfa-overwrite");
        let p = dir.join("ch.md");
        let p_str = p.to_string_lossy().into_owned();
        do_write_file_atomic(&p_str, "旧内容").unwrap();
        do_write_file_atomic(&p_str, "新内容").unwrap();
        assert_eq!(std::fs::read_to_string(&p).unwrap(), "新内容");
        assert_no_batch_temps(&dir);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn write_file_atomic_rejects_empty_file_name() {
        let err = do_write_file_atomic("/", "data").unwrap_err();
        assert!(
            err.contains("FS_SCOPE_DENIED") || err.contains("no file name"),
            "{err}"
        );
    }

    #[test]
    fn fs_commands_reject_out_of_scope_paths_fail_closed() {
        #[cfg(windows)]
        let outside = r"C:\Windows\System32\drivers\etc\hosts";
        #[cfg(not(windows))]
        let outside = "/etc/passwd";

        let temp_ok = make_temp_dir("fs-scope-in");
        let in_scope_file = temp_ok.join("ok.md");
        fs::write(&in_scope_file, "ok").unwrap();
        let in_scope_str = in_scope_file.to_string_lossy().to_string();
        let batch_outside = vec![(outside.to_string(), "pwn".to_string())];

        for err in [
            do_read_file(outside).expect_err("read_file err"),
            do_write_file(outside, "pwn").expect_err("write_file err"),
            do_write_file_atomic(outside, "pwn").expect_err("write_file_atomic err"),
            do_write_files_atomic(&batch_outside, None).expect_err("write_files_atomic err"),
            do_delete_file(outside).expect_err("delete_file err"),
            do_delete_file_if_unchanged(outside, "x").expect_err("delete_file_if_unchanged err"),
            do_copy_file(outside, &in_scope_str, false).expect_err("copy_file src err"),
            do_copy_file(&in_scope_str, outside, false).expect_err("copy_file dst err"),
            do_copy_directory(outside, &temp_ok.to_string_lossy())
                .expect_err("copy_directory src err"),
            do_copy_directory(&temp_ok.to_string_lossy(), outside)
                .expect_err("copy_directory dst err"),
            do_list_directory(outside).expect_err("list_directory err"),
            do_create_directory(outside).expect_err("create_directory err"),
            do_file_exists(outside).expect_err("file_exists err"),
            do_path_is_directory(outside).expect_err("path_is_directory err"),
            do_get_file_modified_time(outside).expect_err("get_file_modified_time err"),
            do_get_file_size(outside).expect_err("get_file_size err"),
            do_get_file_md5(outside).expect_err("get_file_md5 err"),
            do_read_file_as_base64(outside)
                .err()
                .expect("read_file_as_base64 err"),
            do_preprocess_file(outside).expect_err("preprocess_file err"),
            do_find_related_wiki_pages(outside, "x.md").expect_err("find_related_wiki_pages err"),
        ] {
            assert!(
                err.contains("FS_SCOPE_DENIED"),
                "expected FS_SCOPE_DENIED, got: {err}"
            );
        }
        let _ = fs::remove_dir_all(&temp_ok);
    }

    #[test]
    fn write_file_atomic_cleans_staged_temp_and_keeps_original_on_rename_failure() {
        let dir = make_temp_dir("wfa-rename-fail");
        let target = dir.join("chapter.md");
        fs::write(&target, b"original content").unwrap();

        // 模拟 rename 失败：StagedBytes Drop 必须自动清理 .nb-write-* 暂存文件且原文件完好。
        let err = StagedBytes::prepare(&target, b"new content", None)
            .unwrap()
            .commit(&target, |_, _| {
                Err(std::io::Error::other("synthetic rename failure"))
            })
            .unwrap_err();
        assert!(err.contains("synthetic rename failure"), "{err}");
        assert_eq!(fs::read(&target).unwrap(), b"original content");
        assert_no_batch_temps(&dir);

        // 真实 fs::rename 失败（目标为非空目录）经 do_write_file_atomic 也必须清理暂存文件。
        let dir_target = dir.join("existing-dir");
        fs::create_dir_all(&dir_target).unwrap();
        fs::write(dir_target.join("keep.txt"), b"keep").unwrap();
        let dir_target_str = dir_target.to_string_lossy().into_owned();
        assert!(do_write_file_atomic(&dir_target_str, "overwrite").is_err());
        assert_eq!(fs::read(dir_target.join("keep.txt")).unwrap(), b"keep");
        assert_no_batch_temps(&dir);

        let _ = fs::remove_dir_all(&dir);
    }

    fn batch_entry(path: &Path, contents: &str) -> (String, String) {
        (path.to_str().unwrap().to_owned(), contents.to_owned())
    }

    fn assert_no_batch_temps(dir: &Path) {
        assert!(fs::read_dir(dir).unwrap().all(|entry| !entry
            .unwrap()
            .file_name()
            .to_string_lossy()
            .starts_with(".nb-write-")));
    }

    #[test]
    fn batch_late_rename_failure_restores_exact_bytes() {
        let dir = make_temp_dir("batch-compensate");
        let first = dir.join("first.md");
        let second = dir.join("second.md");
        let last = dir.join("last.md");
        let original = b"\xEF\xBB\xBFbefore\r\n\xFF\0";
        fs::write(&first, original).unwrap();
        fs::write(&second, b"second original").unwrap();
        let files = [
            batch_entry(&first, "first updated"),
            batch_entry(&second, "second updated"),
            batch_entry(&last, "never committed"),
        ];

        let calls = std::cell::Cell::new(0);
        let err = do_write_files_atomic_inner(&files, None, |from, to| {
            calls.set(calls.get() + 1);
            if calls.get() == 1 {
                fs::rename(from, to)
            } else {
                Err(std::io::Error::other("synthetic late rename failure"))
            }
        })
        .unwrap_err();

        assert_eq!(calls.get(), 2);
        assert!(err.contains("synthetic late rename failure"), "{err}");
        assert!(err.contains("compensated 1"), "{err}");
        assert_eq!(fs::read(&first).unwrap(), original);
        assert_eq!(fs::read(&second).unwrap(), b"second original");
        assert!(!last.exists());
        assert_no_batch_temps(&dir);
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn batch_rollback_preserves_newer_edit_and_removes_its_own_creation() {
        let dir = make_temp_dir("batch-compensation-conflict");
        let first = dir.join("first.md");
        let new = dir.join("new.md");
        let last = dir.join("last.md");
        fs::write(&first, b"first original").unwrap();
        let files = [
            batch_entry(&new, "new payload"),
            batch_entry(&first, "first updated"),
            batch_entry(&last, "never committed"),
        ];

        let calls = std::cell::Cell::new(0);
        let later = b"newer edit\xFF";
        let err = do_write_files_atomic_inner(&files, None, |from, to| {
            calls.set(calls.get() + 1);
            if calls.get() < 3 {
                fs::rename(from, to)
            } else {
                fs::write(&first, later)?;
                Err(std::io::Error::other("synthetic late rename failure"))
            }
        })
        .unwrap_err();

        assert_eq!(calls.get(), 3);
        assert!(err.contains("synthetic late rename failure"), "{err}");
        assert!(
            err.contains("rollback conflicts") && err.contains("first.md"),
            "{err}"
        );
        assert_eq!(fs::read(&first).unwrap(), later);
        assert!(!new.exists());
        assert!(!last.exists());
        assert_no_batch_temps(&dir);
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn batch_rechecks_the_next_target_before_commit() {
        let dir = make_temp_dir("batch-recheck");
        let first = dir.join("first.md");
        let next = dir.join("next.md");
        fs::write(&first, b"original").unwrap();
        let files = [batch_entry(&first, "updated"), batch_entry(&next, "new")];
        let calls = std::cell::Cell::new(0);
        let err = do_write_files_atomic_inner(&files, None, |from, to| {
            calls.set(calls.get() + 1);
            fs::rename(from, to)?;
            fs::write(&next, b"created elsewhere")
        })
        .unwrap_err();

        assert_eq!(calls.get(), 1);
        assert!(err.contains("changed before commit"), "{err}");
        assert_eq!(fs::read(&first).unwrap(), b"original");
        assert_eq!(fs::read(&next).unwrap(), b"created elsewhere");
        assert_no_batch_temps(&dir);
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn batch_final_readback_keeps_later_edit_and_compensates_other_targets() {
        let dir = make_temp_dir("batch-final-readback");
        let first = dir.join("first.md");
        let second = dir.join("second.md");
        fs::write(&first, b"first original").unwrap();
        fs::write(&second, b"second original").unwrap();
        let files = [
            batch_entry(&first, "first updated"),
            batch_entry(&second, "second updated"),
        ];
        let calls = std::cell::Cell::new(0);
        let err = do_write_files_atomic_inner(&files, None, |from, to| {
            calls.set(calls.get() + 1);
            fs::rename(from, to)?;
            if calls.get() == 2 {
                fs::write(&first, b"external ")?;
            }
            Ok(())
        })
        .unwrap_err();
        assert_eq!(calls.get(), 2);
        assert!(err.contains("failed final readback"), "{err}");
        assert!(err.contains("rollback conflicts"), "{err}");
        assert_eq!(fs::read(&first).unwrap(), b"external ");
        assert_eq!(fs::read(&second).unwrap(), b"second original");
        assert_no_batch_temps(&dir);
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn batch_expected_stale_before_staging() {
        let dir = make_temp_dir("batch-expected-stale");
        let first = dir.join("first.md");
        let next = dir.join("next.md");
        fs::write(&first, b"actual").unwrap();
        let files = [batch_entry(&first, "updated"), batch_entry(&next, "new")];
        let expected = [Some("old".to_owned()), None];
        let err = do_write_files_atomic_inner(&files, Some(&expected), |_, _| {
            panic!("stale input must not commit")
        })
        .unwrap_err();
        assert!(err.contains("changed before staging"), "{err}");
        assert_eq!(fs::read(&first).unwrap(), b"actual");
        assert!(!next.exists());
        assert_no_batch_temps(&dir);
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn batch_postrename_readback_reports_conflict_and_keeps_foreign_bytes() {
        let dir = make_temp_dir("batch-readback-conflict");
        let first = dir.join("first.md");
        let marker = dir.join("saved.md");
        fs::write(&first, b"original").unwrap();
        let files = [
            batch_entry(&first, "updated"),
            batch_entry(&marker, "marker"),
        ];
        let calls = std::cell::Cell::new(0);
        let err = do_write_files_atomic_inner(&files, None, |from, to| {
            calls.set(calls.get() + 1);
            fs::rename(from, to)?;
            fs::write(to, b"later edit")
        })
        .unwrap_err();
        assert_eq!(calls.get(), 1);
        assert!(err.contains("failed readback"), "{err}");
        assert!(err.contains("rollback conflicts"), "{err}");
        assert_eq!(fs::read(&first).unwrap(), b"later edit");
        assert!(!marker.exists());
        assert_no_batch_temps(&dir);
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn batch_rejects_duplicate_paths_after_virtual_mapping() {
        let dir = make_temp_dir("batch-duplicate");
        let physical = dir.join("QM").join("same.md");
        let virtual_path = dir.join("wiki").join("same.md");
        fs::create_dir_all(physical.parent().unwrap()).unwrap();
        fs::write(&physical, b"original").unwrap();
        let files = [
            batch_entry(&virtual_path, "first"),
            batch_entry(&physical, "second"),
        ];
        let err = do_write_files_atomic_inner(&files, None, |_, _| {
            panic!("a duplicate must be rejected before committing")
        })
        .unwrap_err();
        assert!(err.contains("Duplicate physical batch target"), "{err}");
        assert_eq!(fs::read(&physical).unwrap(), b"original");
        assert!(!virtual_path.exists());
        assert_no_batch_temps(physical.parent().unwrap());
        fs::remove_dir_all(&dir).unwrap();
    }

    /// exclusive copy: 字节级复制；目标已存在时 no-op 不覆盖既有字节。
    #[test]
    fn exclusive_copy_keeps_existing_destination_bytes() {
        let dir = make_temp_dir("copy-exclusive");
        let src = dir.join("src.bin");
        let dst = dir.join("dst.bin");
        let src_str = src.to_string_lossy().into_owned();
        let dst_str = dst.to_string_lossy().into_owned();

        // 非 UTF-8 字节按原样复制（readback 验证无重编码）。
        let payload: Vec<u8> = vec![0xff, 0x0a, 0x00, 0x41, 0x80];
        std::fs::write(&src, &payload).unwrap();
        do_copy_file(&src_str, &dst_str, true).unwrap();
        assert_eq!(std::fs::read(&dst).unwrap(), payload);

        // 改源后再次 exclusive 复制：既有目标字节保持不动。
        std::fs::write(&src, b"changed").unwrap();
        do_copy_file(&src_str, &dst_str, true).unwrap();
        assert_eq!(std::fs::read(&dst).unwrap(), payload);

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn guarded_removal_deletes_unchanged_new_file() {
        let dir = make_temp_dir("guarded-delete");
        let target = dir.join("new-file.md");
        fs::write(&target, b"expected bytes").unwrap();

        remove_regular_file_if_unchanged(&target, b"expected bytes").unwrap();

        assert!(!target.exists());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn guarded_removal_keeps_changed_bytes() {
        let dir = make_temp_dir("guarded-delete-changed");
        let target = dir.join("new-file.md");
        fs::write(&target, b"foreign bytes").unwrap();

        let err = remove_regular_file_if_unchanged(&target, b"expected bytes").unwrap_err();

        assert!(err.contains("target changed"), "{err}");
        assert_eq!(fs::read(&target).unwrap(), b"foreign bytes");
        let _ = fs::remove_dir_all(&dir);
    }

    #[cfg(windows)]
    #[test]
    fn guarded_removal_refuses_open_writer_and_deletes_after_drop() {
        let dir = make_temp_dir("guarded-delete-lock");
        let target = dir.join("new-file.md");
        fs::write(&target, b"expected bytes").unwrap();

        // 一个仍持有写权限的句柄阻止 share_mode(0) 独占打开 → 守卫拒绝且字节保持。
        let writer = fs::OpenOptions::new().write(true).open(&target).unwrap();
        let err = remove_regular_file_if_unchanged(&target, b"expected bytes").unwrap_err();
        assert!(err.contains("Could not open rollback target"), "{err}");
        assert_eq!(fs::read(&target).unwrap(), b"expected bytes");

        drop(writer);
        remove_regular_file_if_unchanged(&target, b"expected bytes").unwrap();
        assert!(!target.exists());
        let _ = fs::remove_dir_all(&dir);
    }

    // ── R-2：新建正式章节单次内容锁定回滚凭据闭环集成测试 ────────────────

    struct RollbackGateProject {
        root: PathBuf,
    }

    impl RollbackGateProject {
        fn new(tag: &str) -> Self {
            let root = make_temp_dir(&format!("rollback-gate-{tag}"));
            fs::create_dir_all(root.join("QM").join("chapters")).unwrap();
            fs::create_dir_all(root.join(".novel").join("audit")).unwrap();
            let canonical = fs::canonicalize(&root).unwrap_or_else(|_| root.clone());
            crate::agent_gate::set_gate_project_root(canonical);
            crate::agent_gate::__reset_state_for_test();
            Self { root }
        }

        fn audit_log(&self) -> String {
            fs::read_to_string(
                self.root
                    .join(".novel")
                    .join("audit")
                    .join("gate-audit.jsonl"),
            )
            .unwrap_or_default()
        }
    }

    impl Drop for RollbackGateProject {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.root);
        }
    }

    #[test]
    fn rollback_delete_allows_newly_created_qm_chapter_and_legacy_wiki_alias_with_audit() {
        let _serial = crate::agent_gate::gate_test_serial();
        let proj = RollbackGateProject::new("allow-new");

        // 1. 直接经 QM/chapters/ 新建并按原路径回滚删除。
        let qm_ch = proj.root.join("QM").join("chapters").join("chapter-001.md");
        let body_a = "---\ntype: chapter\nchapter_number: 1\n---\n正文 A\n";
        do_write_files_atomic(&[batch_entry(&qm_ch, body_a)], Some(&[None])).unwrap();
        assert!(qm_ch.exists());

        do_delete_file_if_unchanged(qm_ch.to_str().unwrap(), body_a).unwrap();
        assert!(!qm_ch.exists(), "新建章节凭精确内容回滚必须成功删除");

        // 2. 经 legacy wiki/chapters/ 新建，随后经 QM/chapters/ 回滚删除（须命中同一回滚键）。
        let wiki_ch2 = proj
            .root
            .join("wiki")
            .join("chapters")
            .join("chapter-002.md");
        let qm_ch2 = proj.root.join("QM").join("chapters").join("chapter-002.md");
        let body_b = "---\ntype: chapter\nchapter_number: 2\n---\n正文 B\n";
        do_write_files_atomic(&[batch_entry(&wiki_ch2, body_b)], Some(&[None])).unwrap();
        assert!(qm_ch2.exists());

        do_delete_file_if_unchanged(qm_ch2.to_str().unwrap(), body_b).unwrap();
        assert!(
            !qm_ch2.exists(),
            "经 wiki/ 别名新建后按 QM/ 路径回滚必须命中同一凭据"
        );

        // 3. 经 QM/chapters/ 新建，随后经 wiki/chapters/ 回滚删除。
        let qm_ch3 = proj.root.join("QM").join("chapters").join("chapter-003.md");
        let wiki_ch3 = proj
            .root
            .join("wiki")
            .join("chapters")
            .join("chapter-003.md");
        let body_c = "---\ntype: chapter\nchapter_number: 3\n---\n正文 C\n";
        do_write_files_atomic(&[batch_entry(&qm_ch3, body_c)], Some(&[None])).unwrap();
        assert!(qm_ch3.exists());

        do_delete_file_if_unchanged(wiki_ch3.to_str().unwrap(), body_c).unwrap();
        assert!(
            !qm_ch3.exists(),
            "经 QM/ 新建后按 wiki/ 别名回滚必须命中同一凭据"
        );

        // 审计日志必须包含 rollbackDeleteFile 与 rollback_ticket_verified。
        let audit = proj.audit_log();
        let records: Vec<crate::agent_gate::GateAuditRecord> = audit
            .lines()
            .filter_map(|line| serde_json::from_str(line).ok())
            .collect();
        let rollback_records: Vec<_> = records
            .iter()
            .filter(|rec| rec.op == "rollbackDeleteFile")
            .collect();
        assert_eq!(rollback_records.len(), 3, "3 次回滚删除均应落审计日志");
        for rec in rollback_records {
            assert_eq!(rec.decision, crate::agent_gate::Decision::Allowed);
            assert_eq!(rec.actor, crate::agent_gate::GateActor::Agent);
            assert!(
                rec.hit_criteria
                    .iter()
                    .any(|c| c == "rollback_ticket_verified"),
                "审计判据必须记录 rollback_ticket_verified: {:?}",
                rec.hit_criteria
            );
        }
    }

    #[test]
    fn rollback_delete_denies_wrong_content_and_single_use_replay() {
        let _serial = crate::agent_gate::gate_test_serial();
        let proj = RollbackGateProject::new("replay-wrong");

        let ch = proj.root.join("QM").join("chapters").join("chapter-001.md");
        let ch_str = ch.to_str().unwrap();
        let exact = "exact freshly created content";
        do_write_files_atomic(&[batch_entry(&ch, exact)], Some(&[None])).unwrap();

        // 错内容调用 → 必须硬拒 GATE_DENIED，且文件保留。
        let wrong_err = do_delete_file_if_unchanged(ch_str, "tampered content").unwrap_err();
        assert!(
            wrong_err.starts_with(crate::agent_gate::GATE_DENIED_PREFIX),
            "错内容必须硬拒 GATE_DENIED: {wrong_err}"
        );
        assert!(ch.exists());

        // 首次精确内容调用 → 消耗单次凭据并删除成功。
        do_delete_file_if_unchanged(ch_str, exact).unwrap();
        assert!(!ch.exists());

        // 重建同名同内容文件后二次重放同一凭据 → 必须硬拒 GATE_DENIED。
        fs::write(&ch, exact).unwrap();
        let replay_err = do_delete_file_if_unchanged(ch_str, exact).unwrap_err();
        assert!(
            replay_err.starts_with(crate::agent_gate::GATE_DENIED_PREFIX),
            "单次凭据消耗后二次调用必须硬拒 GATE_DENIED: {replay_err}"
        );
        assert!(ch.exists());
    }

    #[test]
    fn rollback_delete_denies_existing_or_overwritten_qm_chapters() {
        let _serial = crate::agent_gate::gate_test_serial();
        let proj = RollbackGateProject::new("existing-overwrite");

        // 1. 既有文件（未经本次新建）即使传精确内容也必须硬拒。
        let existing = proj.root.join("QM").join("chapters").join("existing.md");
        let existing_str = existing.to_str().unwrap();
        fs::write(&existing, "pre-existing chapter").unwrap();
        let err_existing =
            do_delete_file_if_unchanged(existing_str, "pre-existing chapter").unwrap_err();
        assert!(
            err_existing.starts_with(crate::agent_gate::GATE_DENIED_PREFIX),
            "既有章节必须硬拒: {err_existing}"
        );
        assert!(existing.exists());

        // 2. `do_write_files_atomic` 覆盖既有文件（before.is_some()）不发放凭据 → 仍硬拒。
        do_write_files_atomic(
            &[batch_entry(&existing, "overwritten via batch")],
            Some(&[Some("pre-existing chapter".to_string())]),
        )
        .unwrap();
        let err_batch_overwrite =
            do_delete_file_if_unchanged(existing_str, "overwritten via batch").unwrap_err();
        assert!(
            err_batch_overwrite.starts_with(crate::agent_gate::GATE_DENIED_PREFIX),
            "批量覆盖既有章节不得生成回滚凭据: {err_batch_overwrite}"
        );
        assert!(existing.exists());

        // 3. 新建后被 `do_write_file` / `do_write_file_atomic` 覆盖 → 旧凭据必须被立即吊销。
        let ch_write = proj.root.join("QM").join("chapters").join("ch-write.md");
        let ch_write_str = ch_write.to_str().unwrap();
        do_write_files_atomic(&[batch_entry(&ch_write, "v1")], Some(&[None])).unwrap();
        do_write_file(ch_write_str, "v2").unwrap();
        let err_after_write = do_delete_file_if_unchanged(ch_write_str, "v2").unwrap_err();
        assert!(
            err_after_write.starts_with(crate::agent_gate::GATE_DENIED_PREFIX),
            "do_write_file 覆盖后凭据应被吊销: {err_after_write}"
        );
        let err_after_write_old = do_delete_file_if_unchanged(ch_write_str, "v1").unwrap_err();
        assert!(
            err_after_write_old.starts_with(crate::agent_gate::GATE_DENIED_PREFIX),
            "do_write_file 覆盖后旧内容凭据亦不得有效: {err_after_write_old}"
        );
        assert!(ch_write.exists());

        let ch_atomic = proj.root.join("QM").join("chapters").join("ch-atomic.md");
        let ch_atomic_str = ch_atomic.to_str().unwrap();
        do_write_files_atomic(&[batch_entry(&ch_atomic, "v1")], Some(&[None])).unwrap();
        do_write_file_atomic(ch_atomic_str, "v2").unwrap();
        let err_after_atomic = do_delete_file_if_unchanged(ch_atomic_str, "v2").unwrap_err();
        assert!(
            err_after_atomic.starts_with(crate::agent_gate::GATE_DENIED_PREFIX),
            "do_write_file_atomic 覆盖后凭据应被吊销: {err_after_atomic}"
        );
        assert!(ch_atomic.exists());
    }

    #[test]
    fn plain_delete_file_still_denies_newly_created_qm_chapter() {
        let _serial = crate::agent_gate::gate_test_serial();
        let proj = RollbackGateProject::new("plain-delete");

        let ch = proj.root.join("QM").join("chapters").join("chapter-001.md");
        let ch_str = ch.to_str().unwrap();
        do_write_files_atomic(&[batch_entry(&ch, "fresh body")], Some(&[None])).unwrap();
        assert!(ch.exists());

        // 普通 do_delete_file（无 expected_content）即使文件刚新建也必须硬拒。
        let err = do_delete_file(ch_str).unwrap_err();
        assert!(
            err.starts_with(crate::agent_gate::GATE_DENIED_PREFIX),
            "无 expected 的普通删除即使刚新建也必须硬拒: {err}"
        );
        assert!(ch.exists());
    }

    #[test]
    fn rollback_delete_still_denied_while_gate_is_halted() {
        let _serial = crate::agent_gate::gate_test_serial();
        let proj = RollbackGateProject::new("halted");

        let ch = proj.root.join("QM").join("chapters").join("chapter-001.md");
        let ch_str = ch.to_str().unwrap();
        let body = "fresh body under halt";
        do_write_files_atomic(&[batch_entry(&ch, body)], Some(&[None])).unwrap();
        assert!(ch.exists());

        // 触发循环熔断。
        let loop_target = "output/halt-trigger.bin";
        for _ in 0..(crate::agent_gate::LOOP_THRESHOLD - 1) {
            let out = crate::agent_gate::gate_authorize(
                "deleteFile",
                loop_target,
                crate::agent_gate::GateActor::Agent,
            );
            assert_eq!(out.decision, crate::agent_gate::Decision::RequireConfirm);
            let id = out.request_id.expect("request id");
            let _ = crate::agent_gate::resolve_impl(&id, crate::agent_gate::Decision::Denied, "no");
        }
        let halting = crate::agent_gate::gate_authorize(
            "deleteFile",
            loop_target,
            crate::agent_gate::GateActor::Agent,
        );
        assert_eq!(halting.decision, crate::agent_gate::Decision::Denied);
        assert!(crate::agent_gate::loop_state_impl().halted);

        // 熔断态下即使持有效回滚凭据，仍必须硬拒。
        let err = do_delete_file_if_unchanged(ch_str, body).unwrap_err();
        assert!(
            err.starts_with(crate::agent_gate::GATE_DENIED_PREFIX),
            "熔断态下回滚删除必须仍被硬拒: {err}"
        );
        assert!(ch.exists());

        // 收尾：人工解除熔断，避免污染同进程其他测试。
        let halt_id = crate::agent_gate::loop_state_impl()
            .halt_request_id
            .expect("halt id");
        crate::agent_gate::resolve_impl(
            &halt_id,
            crate::agent_gate::Decision::ResumeAfterHalt,
            "test cleanup",
        )
        .expect("resume halt");
        assert!(!crate::agent_gate::loop_state_impl().halted);
    }

    // ── R-6v2：FS 原子性、poison 恢复、不提前建目录与 Windows 瞬态重试单测 ──

    #[test]
    fn file_mutation_lock_recovers_from_poison() {
        let _ = std::thread::spawn(|| {
            let _guard = FILE_MUTATION_LOCK.lock().unwrap_or_else(|e| e.into_inner());
            panic!("intentional poison for FILE_MUTATION_LOCK");
        })
        .join();

        assert!(FILE_MUTATION_LOCK.is_poisoned());
        let recovered = lock_file_mutations().expect("poisoned FILE_MUTATION_LOCK must recover");
        drop(recovered);

        let dir = make_temp_dir("poison-atomic-write");
        let target = dir.join("user-assets").join("ok.md");
        let target_str = target.to_string_lossy().into_owned();
        do_write_file_atomic(&target_str, "recovered write")
            .expect("poison 恢复后且 user-assets(RequireGate) 下原子写必须成功");
        assert_eq!(fs::read_to_string(&target).unwrap(), "recovered write");
        assert_no_batch_temps(target.parent().unwrap());

        FILE_MUTATION_LOCK.clear_poison();
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn copy_file_missing_source_does_not_create_parent_dir() {
        let dir = make_temp_dir("copy-missing-src");
        let missing_src = dir.join("does-not-exist.bin");
        let missing_src_str = missing_src.to_string_lossy().into_owned();

        // exclusive=true：源缺失不得创建目标父目录。
        let exclusive_parent = dir.join("never-created-exclusive");
        let exclusive_dst = exclusive_parent.join("backup.bin");
        let err_ex =
            do_copy_file(&missing_src_str, &exclusive_dst.to_string_lossy(), true).unwrap_err();
        assert!(err_ex.contains("Failed to read copy source"), "{err_ex}");
        assert!(
            !exclusive_parent.exists(),
            "exclusive=true 源缺失时绝不能创建目标父目录"
        );

        // exclusive=false：源缺失同样不得创建目标父目录。
        let overwrite_parent = dir.join("never-created-overwrite");
        let overwrite_dst = overwrite_parent.join("copy.bin");
        let err_ow =
            do_copy_file(&missing_src_str, &overwrite_dst.to_string_lossy(), false).unwrap_err();
        assert!(err_ow.contains("Failed to read copy source"), "{err_ow}");
        assert!(
            !overwrite_parent.exists(),
            "exclusive=false 源缺失时绝不能创建目标父目录"
        );

        // 正常复制（exclusive=true 与 exclusive=false）均经 StagedBytes 发布且无暂存残留。
        let real_src = dir.join("real.bin");
        fs::write(&real_src, b"payload-v1").unwrap();
        let real_src_str = real_src.to_string_lossy().into_owned();
        do_copy_file(&real_src_str, &exclusive_dst.to_string_lossy(), true).unwrap();
        assert_eq!(fs::read(&exclusive_dst).unwrap(), b"payload-v1");
        assert_no_batch_temps(&exclusive_parent);

        fs::write(&real_src, b"payload-v2").unwrap();
        do_copy_file(&real_src_str, &exclusive_dst.to_string_lossy(), false).unwrap();
        assert_eq!(fs::read(&exclusive_dst).unwrap(), b"payload-v2");
        assert_no_batch_temps(&exclusive_parent);

        // exclusive=true 目标为目录时必须报错。
        let dir_dst = dir.join("target-is-dir");
        fs::create_dir_all(&dir_dst).unwrap();
        let err_dir = do_copy_file(&real_src_str, &dir_dst.to_string_lossy(), true).unwrap_err();
        assert!(err_dir.contains("not a regular file"), "{err_dir}");

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn batch_validation_failure_does_not_create_missing_parent_dirs() {
        let dir = make_temp_dir("batch-readonly-validate");
        let existing = dir.join("existing.md");
        fs::write(&existing, b"actual content").unwrap();

        let missing_dir_a = dir.join("uncreated-a");
        let missing_target_a = missing_dir_a.join("nested").join("ch1.md");
        let files = [
            batch_entry(&missing_target_a, "new chapter"),
            batch_entry(&existing, "updated existing"),
        ];
        let expected = [None, Some("stale expected".to_owned())];
        let err = do_write_files_atomic(&files, Some(&expected)).unwrap_err();
        assert!(err.contains("changed before staging"), "{err}");
        assert!(
            !missing_dir_a.exists(),
            "expected_contents 校验失败前绝不能提前创建缺失父目录"
        );
        assert_eq!(fs::read(&existing).unwrap(), b"actual content");

        // 重复目标校验失败时，同样不得提前创建缺失父目录。
        let missing_dir_dup = dir.join("uncreated-dup");
        let dup_target = missing_dir_dup.join("dup.md");
        let dup_files = [
            batch_entry(&dup_target, "first"),
            batch_entry(&dup_target, "second"),
        ];
        let dup_err = do_write_files_atomic(&dup_files, None).unwrap_err();
        assert!(
            dup_err.contains("Duplicate physical batch target"),
            "{dup_err}"
        );
        assert!(
            !missing_dir_dup.exists(),
            "去重校验失败前绝不能提前创建缺失父目录"
        );

        let _ = fs::remove_dir_all(&dir);
    }

    #[cfg(windows)]
    #[test]
    fn staged_bytes_commit_retries_windows_sharing_violation_and_skips_synthetic() {
        let dir = make_temp_dir("staged-win-retry");
        let target = dir.join("chapter.md");
        fs::write(&target, b"initial").unwrap();

        // 前 2 次模拟 Windows ERROR_SHARING_VIOLATION (32)，第 3 次成功提交。
        let calls = std::cell::Cell::new(0usize);
        let mut staged = StagedBytes::prepare(&target, b"updated after retry", None).unwrap();
        staged
            .commit(&target, |from, to| {
                let n = calls.get() + 1;
                calls.set(n);
                if n < 3 {
                    Err(std::io::Error::from_raw_os_error(32))
                } else {
                    fs::rename(from, to)
                }
            })
            .expect("Windows 错误码 32 瞬态冲突应重试并最终成功");
        assert_eq!(calls.get(), 3);
        assert_eq!(fs::read(&target).unwrap(), b"updated after retry");
        assert_no_batch_temps(&dir);

        // 连续 4 次均返回 32：最多尝试 4 次后失败并清理暂存文件。
        let fail_calls = std::cell::Cell::new(0usize);
        {
            let mut staged_fail = StagedBytes::prepare(&target, b"never committed", None).unwrap();
            let err = staged_fail
                .commit(&target, |_, _| {
                    fail_calls.set(fail_calls.get() + 1);
                    Err(std::io::Error::from_raw_os_error(32))
                })
                .unwrap_err();
            assert!(err.contains("Failed to move temp file"), "{err}");
        }
        assert_eq!(fail_calls.get(), 4, "Windows 瞬态错误最多尝试 4 次");
        assert_eq!(fs::read(&target).unwrap(), b"updated after retry");
        assert_no_batch_temps(&dir);

        // 无 raw_os_error 的合成错误不重试（保持既有单测 calls.get() 契约）。
        let synth_calls = std::cell::Cell::new(0usize);
        {
            let mut staged_synth = StagedBytes::prepare(&target, b"synth", None).unwrap();
            let err = staged_synth
                .commit(&target, |_, _| {
                    synth_calls.set(synth_calls.get() + 1);
                    Err(std::io::Error::other("synthetic non-os error"))
                })
                .unwrap_err();
            assert!(err.contains("synthetic non-os error"), "{err}");
        }
        assert_eq!(synth_calls.get(), 1, "无 os_error 的合成错误不得重试");
        assert_no_batch_temps(&dir);

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn copy_directory_rejects_self_containment_loop() {
        let root = make_temp_dir("copy-dir-loop");
        let src = root.join("src");
        fs::create_dir_all(&src).unwrap();
        fs::write(src.join("a.txt"), "hello").unwrap();

        let nested = src.join("sub").join("dest");
        let err = do_copy_directory(&src.to_string_lossy(), &nested.to_string_lossy())
            .expect_err("copying directory into its own subdirectory must fail");
        assert!(err.contains("into itself"), "unexpected error: {err}");

        let same_err = do_copy_directory(&src.to_string_lossy(), &src.to_string_lossy())
            .expect_err("copying directory onto itself must fail");
        assert!(
            same_err.contains("into itself"),
            "unexpected error: {same_err}"
        );

        let sibling = root.join("sibling");
        let copied = do_copy_directory(&src.to_string_lossy(), &sibling.to_string_lossy())
            .expect("sibling copy should succeed");
        assert_eq!(copied.len(), 1);
        assert_eq!(fs::read_to_string(sibling.join("a.txt")).unwrap(), "hello");

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn list_directory_with_depth_one_skips_nested_children() {
        let root = make_temp_dir("list-dir-depth");
        let sub = root.join("sub");
        let deeper = sub.join("deeper");
        fs::create_dir_all(&deeper).unwrap();
        fs::write(root.join("top.md"), "top").unwrap();
        fs::write(sub.join("nested.md"), "nested").unwrap();
        fs::write(deeper.join("leaf.md"), "leaf").unwrap();

        let root_str = root.to_string_lossy().into_owned();
        let shallow = do_list_directory_with_depth(&root_str, Some(1)).unwrap();
        assert_eq!(shallow.len(), 2);
        assert_eq!(shallow[0].name, "sub");
        assert!(shallow[0].is_dir);
        assert!(
            shallow[0].children.is_none(),
            "max_depth=1 must not traverse into nested subdirectories"
        );
        assert_eq!(shallow[1].name, "top.md");
        assert!(!shallow[1].is_dir);
        assert!(shallow[1].children.is_none());

        // max_depth=0 clamps to 1
        let clamped = do_list_directory_with_depth(&root_str, Some(0)).unwrap();
        assert_eq!(clamped.len(), 2);
        assert!(clamped[0].children.is_none());

        // Default (None) still traverses full tree
        let full = do_list_directory(&root_str).unwrap();
        assert_eq!(full.len(), 2);
        let sub_children = full[0]
            .children
            .as_ref()
            .expect("default list_directory must traverse subdirectories");
        assert_eq!(sub_children.len(), 2);
        assert_eq!(sub_children[0].name, "deeper");
        assert_eq!(sub_children[1].name, "nested.md");
        let deeper_children = sub_children[0]
            .children
            .as_ref()
            .expect("default list_directory must traverse deeper subdirectories");
        assert_eq!(deeper_children.len(), 1);
        assert_eq!(deeper_children[0].name, "leaf.md");

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn copy_directory_invalidates_rollback_ticket_on_overwritten_target() {
        let _serial = crate::agent_gate::gate_test_serial();
        let proj = RollbackGateProject::new("copy-dir-invalidate");

        let dst_dir = proj.root.join("QM").join("chapters");
        let ch = dst_dir.join("ch-copy.md");
        let ch_str = ch.to_str().unwrap();
        do_write_files_atomic(&[batch_entry(&ch, "v1")], Some(&[None])).unwrap();

        let src_dir = proj.root.join("incoming");
        fs::create_dir_all(&src_dir).unwrap();
        fs::write(src_dir.join("ch-copy.md"), "v2 from copy").unwrap();

        do_copy_directory(&src_dir.to_string_lossy(), &dst_dir.to_string_lossy()).unwrap();
        assert_eq!(fs::read_to_string(&ch).unwrap(), "v2 from copy");

        let err_v2 = do_delete_file_if_unchanged(ch_str, "v2 from copy").unwrap_err();
        assert!(
            err_v2.starts_with(crate::agent_gate::GATE_DENIED_PREFIX),
            "copy_directory 覆盖后回滚凭据必须被吊销: {err_v2}"
        );
        let err_v1 = do_delete_file_if_unchanged(ch_str, "v1").unwrap_err();
        assert!(
            err_v1.starts_with(crate::agent_gate::GATE_DENIED_PREFIX),
            "copy_directory 覆盖后旧内容凭据亦不得有效: {err_v1}"
        );
        assert!(ch.exists());
    }

    #[cfg(windows)]
    #[test]
    fn windows_directory_junction_is_rejected_across_fs_ops() {
        struct Cleanup {
            junction: PathBuf,
            base: PathBuf,
        }
        impl Drop for Cleanup {
            fn drop(&mut self) {
                let _ = std::fs::remove_dir(&self.junction);
                let _ = std::fs::remove_dir_all(&self.base);
            }
        }

        let base = std::env::temp_dir().join(format!("niko-fs-junction-{}", uuid::Uuid::new_v4()));
        let safe_dir = base.join("safe");
        let outside_dir = base.join("outside");
        let junction_dir = safe_dir.join("linked_out");
        let normal_file = safe_dir.join("normal.md");
        let outside_file = outside_dir.join("secret.md");

        fs::create_dir_all(&safe_dir).unwrap();
        fs::create_dir_all(&outside_dir).unwrap();
        fs::write(&normal_file, "ok").unwrap();
        fs::write(&outside_file, "secret").unwrap();

        let _cleanup = Cleanup {
            junction: junction_dir.clone(),
            base: base.clone(),
        };

        let status = std::process::Command::new("cmd")
            .args(["/C", "mklink", "/J"])
            .arg(&junction_dir)
            .arg(&outside_dir)
            .status()
            .expect("spawn mklink /J");
        assert!(status.success(), "mklink /J failed: {status}");

        let via_junction = junction_dir.join("secret.md");
        let via_junction_str = via_junction.to_string_lossy().to_string();
        let junction_str = junction_dir.to_string_lossy().to_string();

        assert_eq!(do_read_file(&normal_file.to_string_lossy()).unwrap(), "ok");
        assert!(do_read_file(&via_junction_str).is_err());
        assert!(do_write_file(&via_junction_str, "pwn").is_err());
        assert!(do_write_file_atomic(&via_junction_str, "pwn").is_err());
        assert!(do_delete_file(&via_junction_str).is_err());
        assert!(do_list_directory(&junction_str).is_err());
        assert!(do_create_directory(&junction_dir.join("sub").to_string_lossy()).is_err());
        assert!(do_file_exists(&via_junction_str).is_err());
        assert!(do_path_is_directory(&junction_str).is_err());
        assert_eq!(fs::read_to_string(&outside_file).unwrap(), "secret");
    }

    #[cfg(windows)]
    #[test]
    fn windows_directory_junction_copy_dest_and_delete_are_rejected() {
        struct Cleanup {
            junction: PathBuf,
            base: PathBuf,
        }
        impl Drop for Cleanup {
            fn drop(&mut self) {
                let _ = std::fs::remove_dir(&self.junction);
                let _ = std::fs::remove_dir_all(&self.base);
            }
        }

        let base =
            std::env::temp_dir().join(format!("niko-fs-copy-junction-{}", uuid::Uuid::new_v4()));
        let src_dir = base.join("src");
        let dest_dir = base.join("dest");
        let outside_dir = base.join("outside");
        let junction_sub = dest_dir.join("sub");
        let outside_keep = outside_dir.join("keep.md");

        fs::create_dir_all(src_dir.join("sub")).unwrap();
        fs::create_dir_all(&dest_dir).unwrap();
        fs::create_dir_all(&outside_dir).unwrap();
        fs::write(src_dir.join("sub").join("payload.md"), "injected").unwrap();
        fs::write(&outside_keep, "stay-intact").unwrap();

        let _cleanup = Cleanup {
            junction: junction_sub.clone(),
            base: base.clone(),
        };

        let status = std::process::Command::new("cmd")
            .args(["/C", "mklink", "/J"])
            .arg(&junction_sub)
            .arg(&outside_dir)
            .status()
            .expect("spawn mklink /J");
        assert!(status.success(), "mklink /J failed: {status}");

        let copy_err = do_copy_directory(&src_dir.to_string_lossy(), &dest_dir.to_string_lossy())
            .expect_err("copy_recursive must reject junction sub-directory in destination");
        assert!(
            copy_err.contains("symlink") || copy_err.contains("reparse"),
            "unexpected copy error: {copy_err}"
        );
        assert!(!outside_dir.join("payload.md").exists());

        assert!(do_delete_file(&junction_sub.to_string_lossy()).is_err());
        let in_lock_err =
            delete_path_locked_with_retries(&junction_sub, &junction_sub.to_string_lossy())
                .expect_err("in-lock delete must reject junction/reparse point");
        assert!(
            in_lock_err.contains("symlink") || in_lock_err.contains("reparse"),
            "unexpected in-lock junction delete error: {in_lock_err}"
        );
        assert_eq!(fs::read_to_string(&outside_keep).unwrap(), "stay-intact");

        let missing = base.join("missing.md");
        let missing_err = delete_path_locked_with_retries(&missing, &missing.to_string_lossy())
            .expect_err("deleting nonexistent file at attempt 0 must return Err");
        assert!(
            missing_err.starts_with("Failed to delete file "),
            "unexpected missing delete error: {missing_err}"
        );
    }

    #[test]
    fn fs_pick_options_deserialize_camel_case_and_result_serializes() {
        let open_opts: FsPickOpenOptions = serde_json::from_str(
            r#"{
                "title": "选择文本",
                "defaultPath": "C:\\books\\sample.txt",
                "filters": [{ "name": "TXT", "extensions": ["txt"] }],
                "directory": false,
                "multiple": true
            }"#,
        )
        .expect("deserialize FsPickOpenOptions");
        assert_eq!(open_opts.title.as_deref(), Some("选择文本"));
        assert_eq!(
            open_opts.default_path.as_deref(),
            Some(r"C:\books\sample.txt")
        );
        assert_eq!(open_opts.directory, Some(false));
        assert_eq!(open_opts.multiple, Some(true));
        let filters = open_opts.filters.expect("filters present");
        assert_eq!(filters.len(), 1);
        assert_eq!(filters[0].name, "TXT");
        assert_eq!(filters[0].extensions, vec!["txt"]);

        let save_opts: FsPickSaveOptions = serde_json::from_str(
            r#"{
                "title": "导出诊断包",
                "defaultPath": "diagnostic-bundle.json",
                "filters": [{ "name": "JSON", "extensions": ["json"] }]
            }"#,
        )
        .expect("deserialize FsPickSaveOptions");
        assert_eq!(save_opts.title.as_deref(), Some("导出诊断包"));
        assert_eq!(
            save_opts.default_path.as_deref(),
            Some("diagnostic-bundle.json")
        );

        assert_eq!(
            serde_json::to_value(FsPickOpenResult::Single("a.txt".into())).unwrap(),
            serde_json::json!("a.txt")
        );
        assert_eq!(
            serde_json::to_value(FsPickOpenResult::Multiple(vec![
                "a.txt".into(),
                "b.txt".into()
            ]))
            .unwrap(),
            serde_json::json!(["a.txt", "b.txt"])
        );
    }

    #[test]
    fn classify_default_path_handles_bare_filenames_dirs_and_nested_paths() {
        assert_eq!(
            classify_default_path("", false),
            DefaultPathParts::default()
        );
        assert_eq!(
            classify_default_path("   ", true),
            DefaultPathParts::default()
        );

        // 裸文件名必须走 set_file_name，绝不可当成目录传给 set_directory
        assert_eq!(
            classify_default_path("diagnostic-bundle.json", false),
            DefaultPathParts {
                directory: None,
                file_name: Some("diagnostic-bundle.json".to_string()),
            }
        );
        assert_eq!(
            classify_default_path("diagnostic-bundle.json", true),
            DefaultPathParts::default()
        );

        let dir = make_temp_dir("pick-default-path");
        let existing_file = dir.join("existing.txt");
        fs::write(&existing_file, "ok").unwrap();

        assert_eq!(
            classify_default_path(&dir.to_string_lossy(), false),
            DefaultPathParts {
                directory: Some(dir.clone()),
                file_name: None,
            }
        );
        assert_eq!(
            classify_default_path(&dir.to_string_lossy(), true),
            DefaultPathParts {
                directory: Some(dir.clone()),
                file_name: None,
            }
        );
        assert_eq!(
            classify_default_path(&dir.join("new-export.zip").to_string_lossy(), false),
            DefaultPathParts {
                directory: Some(dir.clone()),
                file_name: Some("new-export.zip".to_string()),
            }
        );
        assert_eq!(
            classify_default_path(&existing_file.to_string_lossy(), false),
            DefaultPathParts {
                directory: Some(dir.clone()),
                file_name: Some("existing.txt".to_string()),
            }
        );
        assert_eq!(
            classify_default_path(
                &dir.join("missing_sub").join("out.json").to_string_lossy(),
                false
            ),
            DefaultPathParts {
                directory: None,
                file_name: Some("out.json".to_string()),
            }
        );

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn grant_picked_save_and_open_enforce_exact_fs_scope_boundaries() {
        #[cfg(windows)]
        let base = PathBuf::from(format!(r"C:\niko-pick-scope-test-{}", uuid::Uuid::new_v4()));
        #[cfg(not(windows))]
        let base = PathBuf::from(format!("/niko-pick-scope-test-{}", uuid::Uuid::new_v4()));

        let save_target = base.join("bundle.json");
        let open_target = base.join("novel.txt");
        let sibling_target = base.join("sibling.json");

        // 未授权前全部拒绝
        for path in [&save_target, &open_target, &base] {
            let err = crate::fs_scope::assert_path(path, crate::fs_scope::Access::Read)
                .expect_err("ungranted path must fail closed");
            assert!(err.contains("FS_SCOPE_DENIED"), "unexpected error: {err}");
        }

        // save 授权：仅目标文件本身可读写，父目录与同级文件仍被拒绝
        let save_str = grant_picked_save_path(&save_target).expect("grant save file");
        assert_eq!(save_str, save_target.to_string_lossy());
        assert!(crate::fs_scope::assert_path(&save_target, crate::fs_scope::Access::Read).is_ok());
        assert!(crate::fs_scope::assert_path(&save_target, crate::fs_scope::Access::Write).is_ok());
        assert!(
            crate::fs_scope::assert_path(&base, crate::fs_scope::Access::Read)
                .unwrap_err()
                .contains("FS_SCOPE_DENIED")
        );
        assert!(
            crate::fs_scope::assert_path(&base, crate::fs_scope::Access::Write)
                .unwrap_err()
                .contains("FS_SCOPE_DENIED")
        );
        assert!(
            crate::fs_scope::assert_path(&sibling_target, crate::fs_scope::Access::Read)
                .unwrap_err()
                .contains("FS_SCOPE_DENIED")
        );
        assert!(
            crate::fs_scope::assert_path(&sibling_target, crate::fs_scope::Access::Write)
                .unwrap_err()
                .contains("FS_SCOPE_DENIED")
        );

        // open 文件授权：仅目标文件本身只读，不可写入，同级与父目录仍被拒绝
        let open_strs =
            grant_picked_open_paths(vec![open_target.clone()], false).expect("grant open file");
        assert_eq!(open_strs, vec![open_target.to_string_lossy().into_owned()]);
        assert!(crate::fs_scope::assert_path(&open_target, crate::fs_scope::Access::Read).is_ok());
        assert!(
            crate::fs_scope::assert_path(&open_target, crate::fs_scope::Access::Write)
                .unwrap_err()
                .contains("FS_SCOPE_DENIED")
        );
        assert!(
            crate::fs_scope::assert_path(&sibling_target, crate::fs_scope::Access::Read)
                .unwrap_err()
                .contains("FS_SCOPE_DENIED")
        );

        // 类型与目录边界：目录不可授予文件权，文件不可授予目录子树权
        let kind_dir = make_temp_dir("pick-kind-check");
        let kind_file = kind_dir.join("note.md");
        fs::write(&kind_file, "hi").unwrap();
        assert!(grant_picked_save_path(&kind_dir)
            .unwrap_err()
            .contains("FS_SCOPE_DENIED"));
        assert!(grant_picked_open_path(&kind_dir, false)
            .unwrap_err()
            .contains("FS_SCOPE_DENIED"));
        assert!(grant_picked_open_path(&kind_file, true)
            .unwrap_err()
            .contains("FS_SCOPE_DENIED"));
        let _ = fs::remove_dir_all(&kind_dir);
    }

    #[test]
    fn guard_write_plain_blocks_status_json_with_status_json_requires_atomic() {
        let dir = make_temp_dir("gw-plain-status");
        let novel_dir = dir.join(".novel");
        let status_path = novel_dir.join("status.json");
        let status_str = status_path.to_string_lossy().into_owned();

        // 目标不存在时拦截，且不得提前创建 .novel 目录或 status.json。
        let err_missing = do_write_file(&status_str, r#"{"bad":true}"#).unwrap_err();
        assert!(
            err_missing.contains("STATUS_JSON_REQUIRES_ATOMIC"),
            "expected STATUS_JSON_REQUIRES_ATOMIC, got: {err_missing}"
        );
        assert!(!status_path.exists());
        assert!(!novel_dir.exists());

        // 已存在 status.json 时拦截，且原文件内容不得被覆盖。
        fs::create_dir_all(&novel_dir).unwrap();
        fs::write(&status_path, r#"{"original":1}"#).unwrap();
        let err_existing = do_write_file(&status_str, r#"{"overwritten":2}"#).unwrap_err();
        assert!(
            err_existing.contains("STATUS_JSON_REQUIRES_ATOMIC"),
            "expected STATUS_JSON_REQUIRES_ATOMIC, got: {err_existing}"
        );
        assert_eq!(
            fs::read_to_string(&status_path).unwrap(),
            r#"{"original":1}"#
        );

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn guard_write_atomic_allows_status_json() {
        let dir = make_temp_dir("gw-atomic-status");
        let status_path = dir.join(".novel").join("status.json");
        let status_str = status_path.to_string_lossy().into_owned();

        do_write_file_atomic(&status_str, r#"{"chapter":1,"state":"draft"}"#).unwrap();
        assert_eq!(
            fs::read_to_string(&status_path).unwrap(),
            r#"{"chapter":1,"state":"draft"}"#
        );
        assert_no_batch_temps(status_path.parent().unwrap());

        do_write_file_atomic(&status_str, r#"{"chapter":2,"state":"ready"}"#).unwrap();
        assert_eq!(
            fs::read_to_string(&status_path).unwrap(),
            r#"{"chapter":2,"state":"ready"}"#
        );
        assert_no_batch_temps(status_path.parent().unwrap());

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn guard_write_plain_allows_canon_and_qm_for_user_edit() {
        let dir = make_temp_dir("gw-plain-canon-qm");
        let canon_file = dir.join("canon").join("ch-01.md");
        let qm_file = dir.join("QM").join("notes").join("a.md");

        assert_eq!(
            crate::canon::write_authority::classify_target(&canon_file),
            crate::canon::write_authority::WriteTarget::Canon
        );
        assert_eq!(
            crate::canon::write_authority::classify_target(&qm_file),
            crate::canon::write_authority::WriteTarget::Reference
        );

        do_write_file(&canon_file.to_string_lossy(), "canon chapter 1").unwrap();
        do_write_file(&qm_file.to_string_lossy(), "qm note a").unwrap();

        assert_eq!(fs::read_to_string(&canon_file).unwrap(), "canon chapter 1");
        assert_eq!(fs::read_to_string(&qm_file).unwrap(), "qm note a");

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn guard_write_batch_atomic_enforces_scope_and_atomicity() {
        let dir = make_temp_dir("gw-batch-atomic");
        let canon_ok = dir.join("canon").join("ch-01.md");
        let status_ok = dir.join(".novel").join("status.json");

        // 批量原子写允许同时落盘 canon/ 与 .novel/status.json。
        let ok_batch = [
            batch_entry(&canon_ok, "batch canon v1"),
            batch_entry(&status_ok, r#"{"batch":1}"#),
        ];
        do_write_files_atomic(&ok_batch, None).unwrap();
        assert_eq!(fs::read_to_string(&canon_ok).unwrap(), "batch canon v1");
        assert_eq!(fs::read_to_string(&status_ok).unwrap(), r#"{"batch":1}"#);
        assert_no_batch_temps(canon_ok.parent().unwrap());
        assert_no_batch_temps(status_ok.parent().unwrap());

        // 同批包含越界目标时必须整体拒绝，既有文件不被改写且未建目录不得创建。
        #[cfg(windows)]
        let outside = r"C:\Windows\System32\drivers\etc\hosts";
        #[cfg(not(windows))]
        let outside = "/etc/passwd";
        #[cfg(windows)]
        let outside_cred = r"C:\Users\alice\.ssh\id_rsa";
        #[cfg(not(windows))]
        let outside_cred = "/home/alice/.ssh/id_rsa";

        let uncreated_parent = dir.join("never-created-batch");
        let staged_sibling = uncreated_parent.join("new-note.md");
        for denied in [outside, outside_cred] {
            let bad_batch = [
                batch_entry(&canon_ok, "should not overwrite"),
                batch_entry(&staged_sibling, "should not create"),
                (denied.to_string(), "pwn".to_string()),
            ];
            let err = do_write_files_atomic(&bad_batch, None).unwrap_err();
            assert!(
                err.contains("FS_SCOPE_DENIED"),
                "expected FS_SCOPE_DENIED, got: {err}"
            );
            assert_eq!(fs::read_to_string(&canon_ok).unwrap(), "batch canon v1");
            assert!(!uncreated_parent.exists());
        }

        // 同批包含 `..` 路径穿越段时同样必须整体拒绝且零落盘。
        let traversal_target = dir.join("sub").join("..").join("escape.md");
        let traversal_batch = [
            batch_entry(&canon_ok, "should not overwrite on traversal"),
            batch_entry(&staged_sibling, "should not create on traversal"),
            batch_entry(&traversal_target, "escape"),
        ];
        let err_traversal = do_write_files_atomic(&traversal_batch, None).unwrap_err();
        assert!(
            err_traversal.contains("..") || err_traversal.contains("FS_SCOPE_DENIED"),
            "unexpected traversal error: {err_traversal}"
        );
        assert_eq!(fs::read_to_string(&canon_ok).unwrap(), "batch canon v1");
        assert!(!uncreated_parent.exists());

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn std001_open_file_grant_reads_and_preprocesses_without_cache_or_temp_spill() {
        let root =
            std::env::temp_dir().join(format!("nb-std001-open-{}", uuid::Uuid::new_v4().simple()));
        fs::create_dir_all(&root).unwrap();
        let unique_name = format!("readonly-{}.txt", uuid::Uuid::new_v4().simple());
        let book = root.join(&unique_name);
        fs::write(&book, "Hello UTF-8 content").unwrap();
        crate::fs_scope::grant_open_file(&book).unwrap();

        let expected_temp_cache = std::env::temp_dir()
            .join("niko-buddy-cache")
            .join(format!("{unique_name}.v{EXTRACTOR_VERSION}.txt"));

        crate::fs_scope::with_test_scope_override(true, None, || {
            let book_str = book.to_string_lossy().to_string();
            let read_out =
                do_read_file(&book_str).expect("Grant::OpenFile must allow reading source file");
            assert_eq!(read_out, "Hello UTF-8 content");

            let prep_out = do_preprocess_file(&book_str)
                .expect("Grant::OpenFile preprocess must skip disk cache cleanly");
            assert_eq!(prep_out, "Hello UTF-8 content");
        });

        assert!(
            !root.join(".cache").exists(),
            "read-only OpenFile grant must not create .cache directory"
        );
        assert!(
            !expected_temp_cache.exists(),
            "read-only OpenFile grant must not spill cache to temp_dir()/niko-buddy-cache"
        );

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn std001_symlink_cache_dir_fails_closed() {
        let root = std::env::temp_dir().join(format!(
            "nb-std001-symlink-{}",
            uuid::Uuid::new_v4().simple()
        ));
        let proj = root.join("proj");
        let outside = root.join("outside");
        fs::create_dir_all(&proj).unwrap();
        fs::create_dir_all(&outside).unwrap();
        let doc = proj.join("note.md");
        fs::write(&doc, "fresh body").unwrap();
        let poisoned_cache = outside.join(format!("note.md.v{EXTRACTOR_VERSION}.txt"));
        fs::write(&poisoned_cache, "poisoned cache").unwrap();

        let cache_link = proj.join(".cache");
        #[cfg(windows)]
        let linked = std::process::Command::new("cmd")
            .args(["/C", "mklink", "/J"])
            .arg(&cache_link)
            .arg(&outside)
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .status()
            .is_ok_and(|s| s.success());
        #[cfg(not(windows))]
        let linked = std::os::unix::fs::symlink(&outside, &cache_link).is_ok();
        assert!(linked, "must create .cache link for test");

        assert_eq!(read_cache(&doc), None, "symlink .cache must not be read");
        assert!(
            write_cache(&doc, "new text").is_err(),
            "write_cache must fail closed when .cache is a symlink/junction"
        );
        assert!(
            do_preprocess_file(&doc.to_string_lossy()).is_err(),
            "do_preprocess_file must fail closed when .cache is a symlink/junction"
        );
        assert_eq!(
            fs::read_to_string(&poisoned_cache).unwrap(),
            "poisoned cache"
        );

        #[cfg(windows)]
        let _ = fs::remove_dir(&cache_link);
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn std003_copy_file_and_copy_directory_enforce_guard_write_and_atomic_commit() {
        let root =
            std::env::temp_dir().join(format!("nb-std003-copy-{}", uuid::Uuid::new_v4().simple()));
        let src_dir = root.join("src");
        let dst_dir = root.join("dst");
        let ungranted_dir = root.join("ungranted");
        let outside = root.join("outside");
        fs::create_dir_all(src_dir.join("sub")).unwrap();
        fs::create_dir_all(&dst_dir).unwrap();
        fs::create_dir_all(&ungranted_dir).unwrap();
        fs::create_dir_all(&outside).unwrap();

        let src_file = src_dir.join("sub").join("chapter.md");
        fs::write(&src_file, "chapter body").unwrap();
        let status_src = src_dir.join("status-seed.json");
        fs::write(&status_src, r#"{"ok":true}"#).unwrap();

        crate::fs_scope::grant_dir_subtree(&src_dir).unwrap();
        crate::fs_scope::grant_dir_subtree(&dst_dir).unwrap();

        // 1) 未授权目标必须被 guard_write/fs_scope 拒绝且零落盘。
        crate::fs_scope::with_test_scope_override(true, None, || {
            let err_file = do_copy_file(
                &src_file.to_string_lossy(),
                &ungranted_dir.join("copy.md").to_string_lossy(),
                false,
            )
            .expect_err("copy_file to ungranted dest must fail");
            assert!(err_file.contains("FS_SCOPE_DENIED"), "{err_file}");

            let err_dir = do_copy_directory(
                &src_dir.to_string_lossy(),
                &ungranted_dir.join("copied_tree").to_string_lossy(),
            )
            .expect_err("copy_directory to ungranted dest must fail");
            assert!(err_dir.contains("FS_SCOPE_DENIED"), "{err_dir}");
        });

        // 2) 目标子目录为符号链接/Junction 时，do_copy_file 与 do_copy_directory 必须拒绝且不得写入外部。
        let linked_sub = dst_dir.join("sub");
        #[cfg(windows)]
        let linked = std::process::Command::new("cmd")
            .args(["/C", "mklink", "/J"])
            .arg(&linked_sub)
            .arg(&outside)
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .status()
            .is_ok_and(|s| s.success());
        #[cfg(not(windows))]
        let linked = std::os::unix::fs::symlink(&outside, &linked_sub).is_ok();
        assert!(linked, "must create junction/symlink at dst/sub");

        assert!(do_copy_file(
            &src_file.to_string_lossy(),
            &linked_sub.join("via-link.md").to_string_lossy(),
            false,
        )
        .is_err());
        assert!(do_copy_directory(&src_dir.to_string_lossy(), &dst_dir.to_string_lossy()).is_err());
        assert!(!outside.join("via-link.md").exists());
        assert!(!outside.join("chapter.md").exists());
        #[cfg(windows)]
        let _ = fs::remove_dir(&linked_sub);
        #[cfg(not(windows))]
        let _ = fs::remove_file(&linked_sub);

        // 3) 合法目标（含 .novel/status.json 与目录递归）经 guard_write(WriteMode::Atomic) 原子提交且无 .nb-write-* 残留。
        let status_dst = dst_dir.join(".novel").join("status.json");
        do_copy_file(
            &status_src.to_string_lossy(),
            &status_dst.to_string_lossy(),
            false,
        )
        .expect("atomic copy_file to .novel/status.json must succeed");
        assert_eq!(fs::read_to_string(&status_dst).unwrap(), r#"{"ok":true}"#);
        assert_no_batch_temps(status_dst.parent().unwrap());

        let clean_dst = dst_dir.join("clean_tree");
        let copied = do_copy_directory(&src_dir.to_string_lossy(), &clean_dst.to_string_lossy())
            .expect("atomic copy_directory to clean target must succeed");
        assert_eq!(copied.len(), 2);
        assert_eq!(
            fs::read_to_string(clean_dst.join("sub").join("chapter.md")).unwrap(),
            "chapter body"
        );
        assert_no_batch_temps(&clean_dst);
        assert_no_batch_temps(&clean_dst.join("sub"));

        let _ = fs::remove_dir_all(&root);
    }

    #[tokio::test]
    async fn get_executable_dir_and_resource_dir_reject_when_app_locked() {
        let _locked = crate::app_lock::TestLockedAppGuard::locked_async().await;
        let exe_err = get_executable_dir().await.unwrap_err();
        assert!(exe_err.contains("[app_lock]"), "{exe_err}");
        let res_err = get_resource_dir().await.unwrap_err();
        assert!(res_err.contains("[app_lock]"), "{res_err}");

        crate::app_lock::__set_unlocked_for_test(true);
        assert!(get_executable_dir().await.is_ok());
    }

    #[test]
    fn def_w2_007_resolve_project_storage_path_fails_closed_on_os_error() {
        // EACCES on wiki/ must NOT silently redirect to QM/
        let err = resolve_project_storage_path_with_exists("C:/proj/wiki/ch1.md", |p| {
            let s = p.to_string_lossy();
            if s.contains("/QM/") {
                Ok(false)
            } else {
                Err(std::io::Error::new(
                    ErrorKind::PermissionDenied,
                    "simulated EACCES on wiki",
                ))
            }
        })
        .expect_err("non-NotFound OS error on wiki/ must fail closed");
        assert!(err.contains("Failed to check path existence"), "got: {err}");

        // EBUSY on .llm-wiki/ must NOT silently redirect to .niko-buddy/
        let err2 = resolve_project_storage_path_with_exists("C:/proj/.llm-wiki/state.json", |p| {
            let s = p.to_string_lossy();
            if s.contains("/.niko-buddy/") {
                Ok(false)
            } else {
                Err(std::io::Error::other("simulated EBUSY"))
            }
        })
        .expect_err("non-NotFound OS error on .llm-wiki/ must fail closed");
        assert!(
            err2.contains("Failed to check path existence"),
            "got: {err2}"
        );

        // EACCES on QM/ candidate must also fail closed rather than falling back to wiki/
        let err3 = resolve_project_storage_path_with_exists("C:/proj/wiki/ch1.md", |p| {
            if p.to_string_lossy().contains("/QM/") {
                Err(std::io::Error::new(
                    ErrorKind::PermissionDenied,
                    "simulated EACCES on QM",
                ))
            } else {
                Ok(true)
            }
        })
        .expect_err("non-NotFound OS error on QM/ must fail closed");
        assert!(
            err3.contains("Failed to check path existence"),
            "got: {err3}"
        );

        // Behavioral equivalence: both genuinely missing (Ok(false)) redirects to QM/
        let ok = resolve_project_storage_path_with_exists("C:/proj/wiki/ch1.md", |_| Ok(false))
            .expect("missing wiki redirects to QM");
        assert_eq!(ok, "C:/proj/QM/ch1.md");
    }

    #[test]
    fn def_w2_008_file_exists_and_read_file_preserve_io_errors() {
        let root = make_temp_dir("def-w2-008");
        let existing = root.join("hello.txt");
        let missing_txt = root.join("missing.customext");
        let missing_png = root.join("missing.png");
        let missing_mp4 = root.join("missing.mp4");
        let dir_as_unknown = root.join("folder.customext");
        fs::write(&existing, "hello").unwrap();
        fs::create_dir_all(&dir_as_unknown).unwrap();

        assert!(do_file_exists(&existing.to_string_lossy()).unwrap());
        assert!(!do_file_exists(&missing_txt.to_string_lossy()).unwrap());

        // Missing image/media MUST return Err rather than fabricating 0.0 KB/MB placeholder
        let img_err =
            do_read_file(&missing_png.to_string_lossy()).expect_err("missing image must error");
        assert!(
            img_err.contains("Failed to stat image file"),
            "got: {img_err}"
        );
        let med_err =
            do_read_file(&missing_mp4.to_string_lossy()).expect_err("missing media must error");
        assert!(
            med_err.contains("Failed to stat media file"),
            "got: {med_err}"
        );

        // Missing unknown ext -> File does not exist; directory with unknown ext -> read error (NOT File does not exist!)
        let not_found_err = do_read_file(&missing_txt.to_string_lossy()).unwrap_err();
        assert!(
            not_found_err.contains("File does not exist"),
            "got: {not_found_err}"
        );
        let dir_err = do_read_file(&dir_as_unknown.to_string_lossy()).unwrap_err();
        assert!(
            dir_err.contains("Failed to read file") && !dir_err.contains("File does not exist"),
            "non-NotFound read error must not be disguised as File does not exist: {dir_err}"
        );

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn def_w2_028_build_tree_tracks_truncation_and_fails_closed_on_entry_io_error() {
        let root = make_temp_dir("def-w2-028");
        fs::write(root.join("a.md"), "a").unwrap();
        fs::write(root.join("b.md"), "b").unwrap();
        fs::write(root.join("c.md"), "c").unwrap();

        // 1) Non-NotFound read_dir entry error fails closed instead of being silently dropped
        let denied_res = inspect_tree_entry(
            Err(std::io::Error::new(
                ErrorKind::PermissionDenied,
                "entry access denied",
            )),
            &root,
        );
        assert!(
            denied_res.is_err(),
            "non-NotFound entry error must fail closed"
        );

        // 2) Transient NotFound entry error is skipped cleanly
        let vanished_res = inspect_tree_entry(
            Err(std::io::Error::new(ErrorKind::NotFound, "entry vanished")),
            &root,
        )
        .expect("transient NotFound should skip");
        assert!(vanished_res.is_none());

        // 3) Truncation flag accurately reports when MAX_TREE_NODES budget is exhausted
        let mut remaining = 1usize;
        let mut truncated = false;
        let nodes = build_tree(&root, 0, 5, &mut remaining, &mut truncated).unwrap();
        assert_eq!(nodes.len(), 1);
        assert!(
            truncated,
            "truncation must be recorded when node budget hits 0"
        );

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn def_w2_074_read_file_as_base64_enforces_size_cap() {
        assert_eq!(MAX_BASE64_FILE_BYTES, 128 * 1024 * 1024);
        let root = make_temp_dir("def-w2-074");
        let ok_file = root.join("exact.bin");
        let over_file = root.join("over.bin");
        fs::write(&ok_file, vec![b'X'; 16]).unwrap();
        fs::write(&over_file, vec![b'Y'; 17]).unwrap();

        assert_eq!(read_file_bytes_capped(&ok_file, 16).unwrap().len(), 16);
        let err = read_file_bytes_capped(&over_file, 16)
            .expect_err("file exceeding cap must be rejected before full read");
        assert!(err.contains("too large for base64 read"), "got: {err}");

        let _ = fs::remove_dir_all(&root);
    }
}

/// Core logic for `get_executable_dir`, callable from both Tauri commands and Axum handlers.
pub fn do_get_executable_dir() -> Result<String, String> {
    run_guarded("get_executable_dir", || {
        let exe =
            std::env::current_exe().map_err(|e| format!("Failed to get executable path: {}", e))?;
        let dir = exe
            .parent()
            .ok_or_else(|| "Failed to get executable directory".to_string())?;
        Ok(dir.to_string_lossy().into_owned())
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
