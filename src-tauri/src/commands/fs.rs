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
#[cfg(test)]
pub use super::fs_pdf::pdfium_dynamic_library_present;
#[allow(unused_imports)]
pub use super::fs_pdf::set_resource_dir_hint;
pub(crate) use super::fs_pdf::{extract_pdf_text, lock_pdfium, pdfium, RESOURCE_DIR_HINT};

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

/// Core logic for `append_file` — O(k) 增量追加文本（供 JSONL 指标与审计日志避免整文件重写）。
/// 沿用 `WriteMode::Plain` 守卫，严格拒绝 `.novel/status.json`（必须走 `write_file_atomic`）。
pub fn do_append_file(path: &str, contents: &str) -> Result<(), String> {
    run_guarded("append_file", || {
        super::fs_atomic_batch::do_append_file_inner(path, contents)
    })
}

#[tauri::command]
pub async fn append_file(path: String, contents: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || do_append_file(&path, &contents))
        .await
        .map_err(|e| format!("append_file blocking task join error: {e}"))?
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
#[path = "fs_tests.rs"]
mod tests;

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
