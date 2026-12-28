// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

//! 项目存储路径安全卫士与 `wiki` ↔ `QM` / `.llm-wiki` ↔ `.niko-buddy` 兼容映射——自 `commands/fs.rs` 拆分。

use std::borrow::Cow;
use std::path::Path;

use crate::err_ctx::ResultCtxExt;

pub(crate) const KNOWLEDGE_DIR: &str = "QM";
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
pub(super) fn reject_unsafe_storage_path(path: &str) -> Result<(), String> {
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

/// 若 `normalized_path` 位于 `project_root` 之内，返回 `(匹配到的根前缀切片, 相对路径)`；
/// 严格要求路径段边界（不会将 `D:/wiki/book2` 误匹配为 `D:/wiki/book`）。
pub(super) fn strip_project_root_prefix<'a>(
    normalized_path: &'a str,
    project_root: &Path,
) -> Option<(&'a str, &'a str)> {
    let root_raw = project_root.to_string_lossy();
    let root_no_verbatim = root_raw.strip_prefix(r"\\?\").unwrap_or(&root_raw);
    let root_norm = root_no_verbatim.replace('\\', "/");
    let root_trimmed = root_norm.trim_end_matches('/');
    if root_trimmed.is_empty()
        || normalized_path.len() < root_trimmed.len()
        || !normalized_path.is_char_boundary(root_trimmed.len())
    {
        return None;
    }
    let head = &normalized_path[..root_trimmed.len()];
    #[cfg(windows)]
    let prefix_matches = head.eq_ignore_ascii_case(root_trimmed);
    #[cfg(not(windows))]
    let prefix_matches = head == root_trimmed;
    if !prefix_matches {
        return None;
    }
    let rest = &normalized_path[root_trimmed.len()..];
    if rest.is_empty() {
        Some((head, ""))
    } else {
        rest.strip_prefix('/').map(|rel| (head, rel))
    }
}

/// 仅重写项目根相对路径的第 1 段（避免污染祖先目录或深层嵌套同名子目录，Issue #90）。
fn replace_first_relative_segment(prefix: &str, rel: &str, from: &str, to: &str) -> Option<String> {
    if rel.is_empty() {
        return None;
    }
    match rel.split_once('/') {
        Some((first, tail)) if first == from => Some(format!("{prefix}/{to}/{tail}")),
        None if rel == from => Some(format!("{prefix}/{to}")),
        _ => None,
    }
}

pub(super) fn resolve_project_storage_path_with_root_and_exists(
    path: &str,
    active_root: Option<&Path>,
    exists_fn: &mut dyn FnMut(&Path) -> std::io::Result<bool>,
) -> Result<String, String> {
    let normalized = path.replace('\\', "/");

    // 段级卫生守卫（纵深防御）：先拒绝再段替换，替换目标段均为安全常量。
    reject_unsafe_storage_path(&normalized)?;

    // Issue #90：若已知活跃项目根且路径落在该项目内，仅重写相对路径第 1 段，
    // 绝不污染祖先目录（如 D:/wiki/book/）或深层嵌套目录（如 QM/sources/wiki/）。
    if let Some((prefix, rel)) =
        active_root.and_then(|root| strip_project_root_prefix(&normalized, root))
    {
        if let Some(candidate) =
            replace_first_relative_segment(prefix, rel, LEGACY_META_DIR, META_DIR)
        {
            if exists_fn(Path::new(&candidate))
                .ctx_quoted("Failed to check path existence for", &candidate)?
                || !exists_fn(Path::new(&normalized))
                    .ctx_quoted("Failed to check path existence for", &normalized)?
            {
                return Ok(candidate);
            }
        }
        if let Some(candidate) =
            replace_first_relative_segment(prefix, rel, LEGACY_KNOWLEDGE_DIR, KNOWLEDGE_DIR)
        {
            if exists_fn(Path::new(&candidate))
                .ctx_quoted("Failed to check path existence for", &candidate)?
                || !exists_fn(Path::new(&normalized))
                    .ctx_quoted("Failed to check path existence for", &normalized)?
            {
                return Ok(candidate);
            }
        }
        return Ok(normalized);
    }

    // 纯回退路径（未设置项目根或路径在活跃项目根之外）：保留既有全段兼容映射语义。
    // 先尝试替换所有 .llm-wiki → .niko-buddy（可能有多个嵌套）
    if let Some(candidate) = replace_all_path_segments(&normalized, LEGACY_META_DIR, META_DIR) {
        if exists_fn(Path::new(&candidate))
            .ctx_quoted("Failed to check path existence for", &candidate)?
            || !exists_fn(Path::new(&normalized))
                .ctx_quoted("Failed to check path existence for", &normalized)?
        {
            return Ok(candidate);
        }
    }

    // 再尝试替换所有 wiki → QM（可能有多个嵌套）
    if let Some(candidate) =
        replace_all_path_segments(&normalized, LEGACY_KNOWLEDGE_DIR, KNOWLEDGE_DIR)
    {
        if exists_fn(Path::new(&candidate))
            .ctx_quoted("Failed to check path existence for", &candidate)?
            || !exists_fn(Path::new(&normalized))
                .ctx_quoted("Failed to check path existence for", &normalized)?
        {
            return Ok(candidate);
        }
    }

    Ok(normalized)
}

#[cfg(test)]
pub(super) fn resolve_project_storage_path_with_exists(
    path: &str,
    exists_fn: &mut dyn FnMut(&Path) -> std::io::Result<bool>,
) -> Result<String, String> {
    resolve_project_storage_path_with_root_and_exists(path, None, exists_fn)
}

pub(crate) fn resolve_project_storage_path(path: &str) -> Result<String, String> {
    let active_root = crate::agent_gate::active_gate_project_root_cached();
    let root_path = active_root.as_ref().map(|cache| {
        let normalized = path.replace('\\', "/");
        if strip_project_root_prefix(&normalized, cache.raw.as_path()).is_some() {
            cache.raw.as_path()
        } else {
            cache.stripped_canon.as_path()
        }
    });
    resolve_project_storage_path_with_root_and_exists(path, root_path, &mut |p| p.try_exists())
}

const KNOWLEDGE_SEGMENT_MID: &str = "/QM/";
const LEGACY_KNOWLEDGE_SEGMENT_MID: &str = "/wiki/";
const KNOWLEDGE_SEGMENT_TAIL: &str = "/QM";
const LEGACY_KNOWLEDGE_SEGMENT_TAIL: &str = "/wiki";

pub(super) fn virtualize_project_storage_path_with_root(
    path: &Path,
    active_root: Option<&Path>,
) -> String {
    let raw = path.to_string_lossy();
    let normalized: Cow<'_, str> = if raw.contains('\\') {
        Cow::Owned(raw.replace('\\', "/"))
    } else {
        raw
    };
    if let Some((prefix, rel)) =
        active_root.and_then(|root| strip_project_root_prefix(&normalized, root))
    {
        if let Some(mapped) =
            replace_first_relative_segment(prefix, rel, KNOWLEDGE_DIR, LEGACY_KNOWLEDGE_DIR)
        {
            return mapped;
        }
        return normalized.into_owned();
    }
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

pub(super) fn virtualize_project_storage_path(path: &Path) -> String {
    let active_root = crate::agent_gate::active_gate_project_root_cached();
    let root_path = active_root.as_ref().map(|cache| {
        let normalized = path.to_string_lossy().replace('\\', "/");
        if strip_project_root_prefix(&normalized, cache.raw.as_path()).is_some() {
            cache.raw.as_path()
        } else {
            cache.stripped_canon.as_path()
        }
    });
    virtualize_project_storage_path_with_root(path, root_path)
}
