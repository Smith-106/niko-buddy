// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

//! agent-gate 目标策略纯层——M9-2 自 `agent_gate.rs` 增量剥离（S4 单轮收敛，file_sync_watch 模式）。
//!
//! 收容：时间戳 [`now_ms`]、目标归一 [`normalize_target`]、保护区判定
//! （[`protected_prefix`] / [`prefix_match`] / [`relative_to_root`] /
//! [`is_protected_target`]）、破坏性判定 [`is_destructive_op`]、可重建分类
//! [`classify_rebuild_class`]、判据清单 [`hit_criteria`]、指纹 [`fingerprint`]、
//! 熔断标记路径 [`halt_path`]、审计落盘 [`append_audit`]、结果构造 [`outcome`]
//! 与决策表 [`effective_decision`]——全部无进程单例依赖。
//! `agent_gate.rs` 经 `pub` / `pub(crate) use` 回引，外部 import 面零变化
//! （外部引用与 4 个 Tauri 命令留守原文件）。

use std::collections::HashMap;
use std::path::{Component, Path, PathBuf};
#[cfg(test)]
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{self, SyncSender, TrySendError};
use std::sync::{Arc, OnceLock};
use std::time::{SystemTime, UNIX_EPOCH};

use crate::agent_gate::{
    Decision, GateActor, GateAuditRecord, GateOutcome, RebuildClass, DESTRUCTIVE_OPS,
    GATE_AUDIT_DIR, GATE_AUDIT_FILE, GATE_HALT_FILE, PROTECTED_PREFIXES,
};

/// 判断路径单段是否命中 Windows 保留设备名（大小写不敏感，含扩展名前主干，如 `CON.txt`、`nul.zip`、`COM1`、`LPT9.md`）。
pub(crate) fn is_windows_reserved_device_name(seg: &str) -> bool {
    let trimmed = seg.trim_end_matches(['.', ' ']);
    let stem = trimmed.split('.').next().unwrap_or_default();
    if stem.eq_ignore_ascii_case("CON")
        || stem.eq_ignore_ascii_case("PRN")
        || stem.eq_ignore_ascii_case("AUX")
        || stem.eq_ignore_ascii_case("NUL")
    {
        return true;
    }
    let bytes = stem.as_bytes();
    bytes.len() == 4
        && (bytes[..3].eq_ignore_ascii_case(b"COM") || bytes[..3].eq_ignore_ascii_case(b"LPT"))
        && matches!(bytes[3], b'1'..=b'9')
}

/// 统一单段路径名守卫：确保输入只能作为单个安全目录/文件名段，不可穿越或触碰保留设备名。
pub(crate) fn validate_safe_single_segment<'a>(
    raw: &'a str,
    field_name: &str,
) -> Result<&'a str, String> {
    if raw.is_empty() || raw.trim().is_empty() {
        return Err(format!("{field_name} must not be empty"));
    }
    if raw != raw.trim() {
        return Err(format!(
            "{field_name} must not have leading or trailing whitespace: '{raw}'"
        ));
    }
    if raw == "." || raw == ".." {
        return Err(format!("{field_name} must not be '.' or '..': '{raw}'"));
    }
    if raw.contains('/') || raw.contains('\\') {
        return Err(format!(
            "{field_name} must be a single path segment without separators: '{raw}'"
        ));
    }
    if raw.chars().any(|c| c == '\0' || c.is_control()) {
        return Err(format!(
            "{field_name} must not contain control or NUL characters"
        ));
    }
    if raw.contains(['<', '>', ':', '"', '|', '?', '*']) {
        return Err(format!(
            "{field_name} contains Windows-illegal filename characters: '{raw}'"
        ));
    }
    if raw.ends_with('.') {
        return Err(format!(
            "{field_name} must not end with a trailing dot: '{raw}'"
        ));
    }
    if is_windows_reserved_device_name(raw) {
        return Err(format!(
            "{field_name} uses a Windows reserved device name: '{raw}'"
        ));
    }
    Ok(raw)
}

/// 从已读取的 `symlink_metadata` 判定目标是否为符号链接或 Windows 名称代理重解析点（含目录联接 Junction / WSL symlink）。
///
/// Rust 标准库在 Windows 上按 Win32 `IsReparseTagNameSurrogate`（`(tag & 0x2000_0000) != 0`）实现
/// `FileType::is_symlink()`：拒绝 symlink、Directory Junction（`IO_REPARSE_TAG_MOUNT_POINT`）与 WSL symlink，
/// 同时放行非名称代理重解析点（如 OneDrive 云占位文件 `0x9000_*`、WOF `0x8000_0017`、Dedup `0x8000_0013`），
/// 避免对 `FILE_ATTRIBUTE_REPARSE_POINT` 一刀切误伤 OneDrive 等目录。
pub(crate) fn metadata_is_symlink_or_reparse_point(meta: &std::fs::Metadata) -> bool {
    meta.file_type().is_symlink()
}

/// 剥离路径尾部分隔符与末尾 `.` 组件，防止 `std::fs::symlink_metadata` 对 `dir/` 或 `dir/.` 穿透符号链接/Windows Junction。
pub(crate) fn strip_trailing_entry_traversal(path: &Path) -> PathBuf {
    let normalized: PathBuf = path.components().collect();
    if normalized.as_os_str().is_empty() {
        path.to_path_buf()
    } else {
        normalized
    }
}

/// 严格（fail-closed）判断路径本身是否为符号链接或 Windows 名称代理重解析点。
/// 仅当路径明确不存在（`ErrorKind::NotFound`）时返回 `Ok(false)`；
/// 其余元数据读取错误（如 `PermissionDenied` / `EBUSY` / `EIO`）一律上抛 `Err`，绝不静默放行。
pub(crate) fn check_symlink_or_reparse_point(path: &Path) -> Result<bool, String> {
    let normalized = strip_trailing_entry_traversal(path);
    match std::fs::symlink_metadata(&normalized) {
        Ok(meta) => Ok(metadata_is_symlink_or_reparse_point(&meta)),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(false),
        Err(e) => Err(format!(
            "failed to inspect path '{}': {e}",
            normalized.display()
        )),
    }
}

/// 判断路径本身是否为符号链接或 Windows 重解析点（不存在时返回 `false`；安全敏感调用方应优先使用 [`check_symlink_or_reparse_point`]）。
pub(crate) fn is_symlink_or_reparse_point(path: &Path) -> bool {
    let normalized = strip_trailing_entry_traversal(path);
    let Ok(meta) = std::fs::symlink_metadata(&normalized) else {
        return false;
    };
    metadata_is_symlink_or_reparse_point(&meta)
}

/// 零 syscall 前缀剥离：依次尝试原始 `strip_prefix`、剥离 `\\?\` 后的 `strip_prefix` 与 Windows 大小写不敏感前缀匹配。
fn strip_path_under_root_no_canon(root: &Path, target: &Path) -> Option<PathBuf> {
    if let Ok(rel) = target.strip_prefix(root) {
        return Some(rel.to_path_buf());
    }
    let root_clean = crate::mcp_server::trusted_workspaces::strip_verbatim_prefix(root);
    let target_clean = crate::mcp_server::trusted_workspaces::strip_verbatim_prefix(target);
    if let Ok(rel) = target_clean.strip_prefix(&root_clean) {
        return Some(rel.to_path_buf());
    }
    #[cfg(windows)]
    {
        let target_lossy = target_clean.to_string_lossy();
        if let Some(rel) = strip_windows_root_prefix(&root_clean, &target_lossy) {
            return Some(PathBuf::from(rel));
        }
    }
    None
}

/// 判断 `target` 是否位于 `root`（或其规范化路径）之下；命中时返回相对 `root` 的子路径。
pub(crate) fn strip_path_under_root(root: &Path, target: &Path) -> Option<PathBuf> {
    if let Some(rel) = strip_path_under_root_no_canon(root, target) {
        return Some(rel);
    }
    let canon_root = std::fs::canonicalize(root).ok()?;
    strip_path_under_root_no_canon(&canon_root, target)
}

/// 判断（非项目/非临时目录）独立路径上某段目录在当前平台上是否属于可安全跨越的 OS 系统根符号链接。
pub(crate) fn is_os_canonical_system_symlink(path: &Path) -> bool {
    cfg!(target_os = "macos") && matches!(path.to_str(), Some("/tmp" | "/var" | "/etc"))
}

/// 从路径起始组件逐段检查所有已存在前缀，禁止经任何符号链接或 Windows 名称代理重解析点穿透。
fn assert_no_symlink_chain(target: &Path) -> Result<(), String> {
    let mut cur = PathBuf::new();
    let mut ancestor_missing = false;
    let mut prev_was_non_dir = false;
    for comp in target.components() {
        match comp {
            Component::Prefix(p) => cur.push(p.as_os_str()),
            Component::RootDir => cur.push(comp.as_os_str()),
            Component::CurDir => continue,
            Component::ParentDir => {
                return Err(format!(
                    "forbidden path traversal component in '{}'",
                    target.display()
                ));
            }
            Component::Normal(part) => {
                cur.push(part);
                if ancestor_missing {
                    continue;
                }
                match std::fs::symlink_metadata(&cur) {
                    Ok(meta) => {
                        if metadata_is_symlink_or_reparse_point(&meta)
                            && !is_os_canonical_system_symlink(&cur)
                        {
                            return Err(format!(
                                "symlink or reparse point rejected: {}",
                                cur.display()
                            ));
                        }
                        prev_was_non_dir = !metadata_is_symlink_or_reparse_point(&meta)
                            && !meta.file_type().is_dir();
                    }
                    Err(e)
                        if e.kind() == std::io::ErrorKind::NotFound
                            || (prev_was_non_dir
                                && e.kind() == std::io::ErrorKind::NotADirectory) =>
                    {
                        ancestor_missing = true;
                    }
                    Err(e) => {
                        return Err(format!("failed to inspect path '{}': {e}", cur.display()));
                    }
                }
            }
        }
    }
    Ok(())
}

/// 校验 `root` 及 `root -> target` 链路中所有已存在祖先与目标本体均不含符号链接/重解析点，
/// 且不允许 `..` 等逃逸组件。
pub(crate) fn assert_no_symlink_in_ancestors(root: &Path, target: &Path) -> Result<(), String> {
    let normalized_root = strip_trailing_entry_traversal(root);
    let root_ref = normalized_root.as_path();
    let mut prev_was_non_dir = false;
    match std::fs::symlink_metadata(root_ref) {
        Ok(meta) if metadata_is_symlink_or_reparse_point(&meta) => {
            return Err(format!(
                "symlink or reparse point rejected at root: {}",
                root_ref.display()
            ));
        }
        Ok(meta) => {
            prev_was_non_dir = !meta.file_type().is_dir();
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
        Err(e) => {
            return Err(format!(
                "failed to inspect root '{}': {e}",
                root_ref.display()
            ));
        }
    }

    let rel_buf: PathBuf = if !target.is_absolute() {
        target.to_path_buf()
    } else if let Some(rel) = strip_path_under_root(root_ref, target) {
        rel
    } else {
        return Err(format!(
            "target '{}' is outside root '{}'",
            target.display(),
            root_ref.display()
        ));
    };

    let mut current = normalized_root;
    let mut ancestor_missing = false;
    for comp in rel_buf.components() {
        match comp {
            Component::CurDir => continue,
            Component::ParentDir | Component::RootDir | Component::Prefix(_) => {
                return Err(format!(
                    "forbidden path traversal component in '{}'",
                    target.display()
                ));
            }
            Component::Normal(part) => {
                current.push(part);
                if ancestor_missing {
                    continue;
                }
                match std::fs::symlink_metadata(&current) {
                    Ok(meta) => {
                        if metadata_is_symlink_or_reparse_point(&meta) {
                            return Err(format!(
                                "symlink or reparse point rejected: {}",
                                current.display()
                            ));
                        }
                        prev_was_non_dir = !meta.file_type().is_dir();
                    }
                    Err(e)
                        if e.kind() == std::io::ErrorKind::NotFound
                            || (prev_was_non_dir
                                && e.kind() == std::io::ErrorKind::NotADirectory) =>
                    {
                        ancestor_missing = true;
                    }
                    Err(e) => {
                        return Err(format!(
                            "failed to inspect path '{}': {e}",
                            current.display()
                        ));
                    }
                }
            }
        }
    }
    Ok(())
}

/// 使用已缓存的 `ActiveRootCache` 执行作用域内符号链接检查，避免热路径对活动项目根重复 `canonicalize`。
pub(crate) fn assert_no_symlink_or_reparse_in_scope_cached(
    target: &Path,
    active_project_root: Option<&crate::agent_gate::ActiveRootCache>,
) -> Result<(), String> {
    if target.as_os_str().is_empty() {
        return Err("path must not be empty".to_string());
    }
    if target
        .components()
        .any(|c| matches!(c, Component::ParentDir))
    {
        return Err(format!(
            "forbidden path traversal component in '{}'",
            target.display()
        ));
    }

    if let Some(cache) = active_project_root {
        let normalized_raw_root = strip_trailing_entry_traversal(&cache.raw);
        let matched = strip_path_under_root_no_canon(&normalized_raw_root, target)
            .or_else(|| strip_path_under_root_no_canon(&cache.stripped_canon, target));
        if let Some(rel) = matched {
            if check_symlink_or_reparse_point(&normalized_raw_root)? {
                return Err(format!(
                    "symlink or reparse point rejected at project root: {}",
                    normalized_raw_root.display()
                ));
            }
            let boundary = if cache.canon_resolved {
                cache.stripped_canon.as_path()
            } else {
                normalized_raw_root.as_path()
            };
            return assert_no_symlink_in_ancestors(boundary, &boundary.join(&rel));
        }
        if !cache.canon_resolved {
            if let Ok(canon) = std::fs::canonicalize(&normalized_raw_root) {
                if let Some(rel) = strip_path_under_root_no_canon(&canon, target) {
                    if check_symlink_or_reparse_point(&normalized_raw_root)? {
                        return Err(format!(
                            "symlink or reparse point rejected at project root: {}",
                            normalized_raw_root.display()
                        ));
                    }
                    return assert_no_symlink_in_ancestors(&canon, &canon.join(&rel));
                }
            }
        }
    }

    assert_no_symlink_in_temp_or_chain(target)
}

fn assert_no_symlink_in_temp_or_chain(target: &Path) -> Result<(), String> {
    let raw_temp = std::env::temp_dir();
    if let Some(rel) = strip_path_under_root_no_canon(&raw_temp, target) {
        return assert_no_symlink_in_ancestors(&raw_temp, &raw_temp.join(&rel));
    }
    if let Ok(canon_temp) = std::fs::canonicalize(&raw_temp) {
        if let Some(rel) = strip_path_under_root_no_canon(&canon_temp, target) {
            return assert_no_symlink_in_ancestors(&canon_temp, &canon_temp.join(&rel));
        }
    }

    assert_no_symlink_chain(target)
}

/// 基于作用域根边界（活动项目根 / 系统临时目录 / 独立路径逐段祖先）检查路径是否包含符号链接或重解析点。
///
/// 1. 若目标位于活动 `active_project_root` 内：拒绝符号链接/重解析点项目根，并以规范化项目根作为检查起点。
/// 2. 若目标位于 `std::env::temp_dir()` 内：以规范化临时目录作为检查起点（兼容 macOS `/var -> /private/var` 与 Windows 8.3 短路径）。
/// 3. 其他独立路径：逐段检查所有已存在组件（macOS 上仅放行 `/tmp`、`/var`、`/etc`）。
pub(crate) fn assert_no_symlink_or_reparse_in_scope(
    target: &Path,
    active_project_root: Option<&Path>,
) -> Result<(), String> {
    if target.as_os_str().is_empty() {
        return Err("path must not be empty".to_string());
    }
    if target
        .components()
        .any(|c| matches!(c, Component::ParentDir))
    {
        return Err(format!(
            "forbidden path traversal component in '{}'",
            target.display()
        ));
    }

    if let Some(raw_root) = active_project_root {
        let normalized_raw_root = strip_trailing_entry_traversal(raw_root);
        if let Some(rel) = strip_path_under_root_no_canon(&normalized_raw_root, target) {
            if check_symlink_or_reparse_point(&normalized_raw_root)? {
                return Err(format!(
                    "symlink or reparse point rejected at project root: {}",
                    normalized_raw_root.display()
                ));
            }
            return assert_no_symlink_in_ancestors(
                &normalized_raw_root,
                &normalized_raw_root.join(&rel),
            );
        }
        if let Ok(canon) = std::fs::canonicalize(&normalized_raw_root) {
            if let Some(rel) = strip_path_under_root_no_canon(&canon, target) {
                if check_symlink_or_reparse_point(&normalized_raw_root)? {
                    return Err(format!(
                        "symlink or reparse point rejected at project root: {}",
                        normalized_raw_root.display()
                    ));
                }
                return assert_no_symlink_in_ancestors(&canon, &canon.join(&rel));
            }
        }
    }

    assert_no_symlink_in_temp_or_chain(target)
}

pub fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

pub(crate) fn normalize_target(target: &str) -> String {
    let t = target.replace('\\', "/");
    let t = t.trim_start_matches("./").to_string();
    // 折叠重复分隔符，避免 "QM//x" 绕过前缀判定。
    let mut out = String::with_capacity(t.len());
    let mut prev_slash = false;
    for ch in t.chars() {
        if ch == '/' {
            if prev_slash {
                continue;
            }
            prev_slash = true;
        } else {
            prev_slash = false;
        }
        out.push(ch);
    }
    out
}

fn is_windows_drive_segment(seg: &str) -> bool {
    let bytes = seg.as_bytes();
    bytes.len() == 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':'
}

/// 路径段归一化（小写 + 分隔符统一 + Windows 尾部点/空格与 NTFS ADS 剥离）。
///
/// 返回 `(raw_segments, folded_segments)`：
/// - `raw_segments` 保留 `".."` 段，防止先触达真源面再借 `".."` 折出；
/// - `folded_segments` 折叠 `".."` 段，防止借 `".."` 折入真源面（如 `.novel/drafts/../status.json`）。
pub(crate) fn normalized_lower_segments(target: &str) -> (Vec<String>, Vec<String>) {
    let replaced = target.replace('\\', "/");
    let mut raw = Vec::new();
    for part in replaced.split('/') {
        if part.is_empty() || part == "." {
            continue;
        }
        if part == ".." {
            raw.push("..".to_string());
            continue;
        }
        let lower = part.to_ascii_lowercase();
        if is_windows_drive_segment(&lower) {
            raw.push(lower);
            continue;
        }
        let remainder = if raw.is_empty()
            && lower.len() > 2
            && lower.as_bytes()[0].is_ascii_alphabetic()
            && lower.as_bytes()[1] == b':'
        {
            raw.push(lower[..2].to_string());
            &lower[2..]
        } else {
            lower.as_str()
        };
        let without_ads = remainder.split(':').next().unwrap_or(remainder);
        if without_ads.trim_end_matches(' ') == ".." {
            raw.push("..".to_string());
            continue;
        }
        let cleaned = without_ads.trim_end_matches(['.', ' ']);
        if cleaned.is_empty() {
            continue;
        }
        raw.push(cleaned.to_string());
    }

    let mut folded: Vec<String> = Vec::with_capacity(raw.len());
    for seg in &raw {
        if seg == ".." {
            if folded
                .last()
                .is_some_and(|last| !is_windows_drive_segment(last))
            {
                folded.pop();
            }
        } else {
            folded.push(seg.clone());
        }
    }

    (raw, folded)
}

/// 判断归一化后的小写路径段是否命中真源面（与 `write_authority.rs` 口径对齐）。
pub(crate) fn segments_hit_protected(segs: &[String]) -> bool {
    for (idx, seg) in segs.iter().enumerate() {
        if seg == "qm" || seg == "canon" {
            return true;
        }
        if seg == ".novel"
            && matches!(
                segs.get(idx + 1).map(String::as_str),
                Some("status.json" | "schema.md")
            )
        {
            return true;
        }
    }
    false
}

pub(crate) fn prefix_match(t: &str) -> bool {
    let lower = normalize_target(t).to_ascii_lowercase();
    PROTECTED_PREFIXES.iter().any(|p| {
        let stem = p.trim_end_matches('/').to_ascii_lowercase();
        lower == stem
            || lower
                .strip_prefix(stem.as_str())
                .is_some_and(|rest| rest.starts_with('/'))
    })
}

#[cfg(windows)]
fn strip_windows_root_prefix(root: &Path, target: &str) -> Option<String> {
    fn strip_verbatim(s: &str) -> &str {
        s.strip_prefix("/?/").unwrap_or(s)
    }
    let root_norm = normalize_target(&root.to_string_lossy());
    let root_clean = strip_verbatim(&root_norm).trim_end_matches('/');
    if root_clean.is_empty() {
        return None;
    }
    let target_norm = normalize_target(target);
    let target_clean = strip_verbatim(&target_norm);
    if target_clean.len() < root_clean.len() || !target_clean.is_char_boundary(root_clean.len()) {
        return None;
    }
    let (prefix, rest) = target_clean.split_at(root_clean.len());
    if !prefix.eq_ignore_ascii_case(root_clean) {
        return None;
    }
    if rest.is_empty() {
        return Some(String::new());
    }
    rest.strip_prefix('/').map(normalize_target)
}

/// 项目相对归一：绝对路径先剥离项目根，避免绝对路径绕过前缀判定。
pub(crate) fn relative_to_root(root: Option<&Path>, target: &str) -> String {
    let p = Path::new(target);
    if p.is_absolute() {
        if let Some(root) = root {
            if let Ok(rel) = p.strip_prefix(root) {
                return normalize_target(&rel.to_string_lossy());
            }
            #[cfg(windows)]
            if let Some(rel) = strip_windows_root_prefix(root, target) {
                return rel;
            }
        }
    }
    normalize_target(target)
}

/// 受保护区判定：项目相对前缀，或路径任意位置的不可混淆真源面。
pub(crate) fn protected_prefix(target: &str) -> bool {
    let t = normalize_target(target);
    if prefix_match(&t) {
        return true;
    }
    let (raw, folded) = normalized_lower_segments(&t);
    segments_hit_protected(&raw) || segments_hit_protected(&folded)
}

pub fn is_protected_target(target: &str) -> bool {
    protected_prefix(&relative_to_root(None, target))
}

pub fn is_destructive_op(op: &str) -> bool {
    DESTRUCTIVE_OPS.iter().any(|d| d.eq_ignore_ascii_case(op))
}

/// 既有可重建投影目录根（与 TS 侧 `DERIVED_ROOTS` 镜像逐字对齐）。
const DERIVED_ROOTS: [&str; 3] = [".niko-buddy/", ".novel/", "backups/"];

fn segments_hit_pair(segs: &[String], first: &str, second: &str) -> bool {
    segs.windows(2)
        .any(|pair| pair[0] == first && pair[1] == second)
}

/// 审计日志与熔断标记面（`.novel/audit`）：禁止非人类主体以破坏性操作清除审计或解除熔断。
pub(crate) fn is_audit_surface(target: &str) -> bool {
    let t = normalize_target(target);
    let (raw, folded) = normalized_lower_segments(&t);
    segments_hit_pair(&raw, ".novel", "audit") || segments_hit_pair(&folded, ".novel", "audit")
}

/// 目标可重建性：审计与快照面一律不可重建，其余仅认既有可重建投影目录根。
pub fn classify_rebuild_class(target: &str) -> RebuildClass {
    let t = normalize_target(target);
    if protected_prefix(&t) {
        return RebuildClass::Irreversible;
    }
    let (raw, folded) = normalized_lower_segments(&t);
    if raw.iter().any(|seg| seg == "..") {
        return RebuildClass::Irreversible;
    }
    // R2-S07：先于 DERIVED_ROOTS 判定——审计面与快照面属取证/回滚安全面，一律归为不可重建。
    if segments_hit_pair(&raw, ".novel", "audit")
        || segments_hit_pair(&folded, ".novel", "audit")
        || segments_hit_pair(&raw, ".novel", "snapshots")
        || segments_hit_pair(&folded, ".novel", "snapshots")
    {
        return RebuildClass::Irreversible;
    }
    // 只认既有目录约定；不发明新的“可重建根”。目录本体（长度 < 2）不视为可重建。
    if folded.len() >= 2
        && DERIVED_ROOTS
            .iter()
            .any(|root| folded[0] == root.trim_end_matches('/'))
    {
        return RebuildClass::DerivedRebuildable;
    }
    RebuildClass::Irreversible
}

/// 四判据命中清单（写进审计与确认对话框）。
pub fn hit_criteria(op: &str, target: &str, actor: GateActor) -> Vec<String> {
    let mut hits = Vec::new();
    if protected_prefix(target) {
        hits.push("protected_prefix".to_string());
    }
    if is_destructive_op(op) {
        hits.push("destructive_op".to_string());
    }
    let class = classify_rebuild_class(target);
    if matches!(
        class,
        RebuildClass::Rebuildable | RebuildClass::DerivedRebuildable
    ) {
        hits.push("rebuildable".to_string());
    }
    if op.eq_ignore_ascii_case("runCommand") || actor == GateActor::Cli {
        hits.push("external_side_effect".to_string());
    }
    hits
}

pub(crate) fn fingerprint(op: &str, target: &str) -> String {
    let op_norm = op.to_ascii_lowercase();
    let (_, folded) = normalized_lower_segments(target);
    let target_key = if folded.is_empty() {
        normalize_target(target).to_ascii_lowercase()
    } else {
        folded.join("/")
    };
    format!("{}|{}", op_norm, target_key)
}

/// 逐段拼接相对路径，避免 Windows `\\?\` 规范化根路径因混入 `/` 而被 Win32 API 拒绝。
fn join_rel(root: &Path, rel: &str) -> PathBuf {
    let mut out = root.to_path_buf();
    for seg in rel.split('/') {
        if !seg.is_empty() {
            out.push(seg);
        }
    }
    out
}

pub(crate) fn audit_dir_path(root: &Path) -> PathBuf {
    join_rel(root, GATE_AUDIT_DIR)
}

pub(crate) fn halt_path(root: &Path) -> PathBuf {
    join_rel(root, GATE_HALT_FILE)
}

/// 普通 `Allowed` 审计异步队列容量上限；背压满时回落同步直写，确保审计零丢失。
const AUDIT_WRITER_QUEUE_CAPACITY: usize = 256;
/// 后台审计线程单批次合并上限，防止持续高吞吐下延迟落盘。
const AUDIT_WRITER_MAX_BATCH: usize = 64;

enum AuditWriterCmd {
    Append { root: PathBuf, payload: String },
    Flush(SyncSender<()>),
}

#[cfg(test)]
static TEST_AUTO_FLUSH_ALLOWED_AUDIT: AtomicBool = AtomicBool::new(true);

#[cfg(test)]
pub(crate) fn set_test_auto_flush_allowed_audit(enabled: bool) {
    TEST_AUTO_FLUSH_ALLOWED_AUDIT.store(enabled, Ordering::SeqCst);
}

fn write_audit_payload_sync(root: &Path, payload: &str) {
    if payload.is_empty() {
        return;
    }
    let dir = audit_dir_path(root);
    if let Err(e) = std::fs::create_dir_all(&dir) {
        log::error!(
            "[agent_gate] failed to create audit dir {}: {e}",
            dir.display()
        );
        return;
    }
    use std::io::Write;
    let audit_file = join_rel(root, GATE_AUDIT_FILE);
    let mut f = match std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(&audit_file)
    {
        Ok(f) => f,
        Err(e) => {
            log::error!(
                "[agent_gate] failed to open audit file {}: {e}",
                audit_file.display()
            );
            return;
        }
    };
    if let Err(e) = f.write_all(payload.as_bytes()) {
        log::error!(
            "[agent_gate] failed to write audit file {}: {e}",
            audit_file.display()
        );
    }
}

fn drain_and_write_audit_batch(
    rx: &mpsc::Receiver<AuditWriterCmd>,
    first_root: PathBuf,
    first_payload: String,
) -> Vec<SyncSender<()>> {
    let mut by_root: HashMap<PathBuf, String> = HashMap::new();
    by_root.insert(first_root, first_payload);
    let mut flush_waiters: Vec<SyncSender<()>> = Vec::new();
    let mut count = 1usize;

    while count < AUDIT_WRITER_MAX_BATCH {
        match rx.try_recv() {
            Ok(AuditWriterCmd::Append { root, payload }) => {
                by_root.entry(root).or_default().push_str(&payload);
                count += 1;
            }
            Ok(AuditWriterCmd::Flush(ack)) => {
                flush_waiters.push(ack);
                break;
            }
            Err(_) => break,
        }
    }

    for (root, payload) in by_root {
        write_audit_payload_sync(&root, &payload);
    }
    flush_waiters
}

fn audit_writer_tx() -> Option<&'static SyncSender<AuditWriterCmd>> {
    static WRITER: OnceLock<Option<SyncSender<AuditWriterCmd>>> = OnceLock::new();
    WRITER
        .get_or_init(|| {
            let (tx, rx) = mpsc::sync_channel::<AuditWriterCmd>(AUDIT_WRITER_QUEUE_CAPACITY);
            let spawned = std::thread::Builder::new()
                .name("agent-gate-audit-writer".to_string())
                .spawn(move || {
                    while let Ok(cmd) = rx.recv() {
                        match cmd {
                            AuditWriterCmd::Append { root, payload } => {
                                let waiters = drain_and_write_audit_batch(&rx, root, payload);
                                for ack in waiters {
                                    let _ = ack.send(());
                                }
                            }
                            AuditWriterCmd::Flush(ack) => {
                                let _ = ack.send(());
                            }
                        }
                    }
                });
            match spawned {
                Ok(_) => Some(tx),
                Err(e) => {
                    log::warn!(
                        "[agent_gate] failed to spawn audit writer thread, falling back to sync writes: {e}"
                    );
                    None
                }
            }
        })
        .as_ref()
}

/// 阻塞等待后台审计写线程把所有已入队的普通 `Allowed` 审计记录刷入磁盘（用于关闭流程与测试）。
pub(crate) fn flush_audit_writer() {
    let Some(tx) = audit_writer_tx() else {
        return;
    };
    let (ack_tx, ack_rx) = mpsc::sync_channel(1);
    if tx.send(AuditWriterCmd::Flush(ack_tx)).is_ok() {
        let _ = ack_rx.recv();
    }
}

pub(crate) fn append_audit(root: Option<&Path>, rec: &GateAuditRecord) {
    append_audit_batch(root, std::slice::from_ref(rec));
}

fn should_use_async_audit_writer(recs: &[GateAuditRecord]) -> bool {
    recs.iter().all(|rec| {
        rec.decision == Decision::Allowed
            && !is_destructive_op(&rec.op)
            && !rec.op.eq_ignore_ascii_case("rollbackDeleteFile")
    })
}

pub(crate) fn append_audit_batch(root: Option<&Path>, recs: &[GateAuditRecord]) {
    #[cfg(test)]
    let auto_flush = TEST_AUTO_FLUSH_ALLOWED_AUDIT.load(Ordering::SeqCst);
    #[cfg(not(test))]
    let auto_flush = false;
    append_audit_batch_with_auto_flush(root, recs, auto_flush);
}

fn append_audit_batch_with_auto_flush(
    root: Option<&Path>,
    recs: &[GateAuditRecord],
    #[cfg_attr(not(test), allow(unused_variables))] auto_flush_async: bool,
) {
    if recs.is_empty() {
        return;
    }
    let Some(root) = root else { return };
    let mut payload = String::new();
    for rec in recs {
        if let Ok(line) = serde_json::to_string(rec) {
            payload.push_str(&line);
            payload.push('\n');
        }
    }
    if payload.is_empty() {
        return;
    }

    // 仅非破坏性 Allowed 走有界后台批量写线程；破坏性 Allowed（含 rollbackDeleteFile）与 Denied / RequireConfirm / ResumeAfterHalt 必须同步直写。
    if should_use_async_audit_writer(recs) {
        if let Some(tx) = audit_writer_tx() {
            match tx.try_send(AuditWriterCmd::Append {
                root: root.to_path_buf(),
                payload,
            }) {
                Ok(()) => {
                    #[cfg(test)]
                    if auto_flush_async {
                        flush_audit_writer();
                    }
                    return;
                }
                Err(TrySendError::Full(AuditWriterCmd::Append { payload, .. }))
                | Err(TrySendError::Disconnected(AuditWriterCmd::Append { payload, .. })) => {
                    write_audit_payload_sync(root, &payload);
                    return;
                }
                Err(_) => return,
            }
        }
    }

    write_audit_payload_sync(root, &payload);
}

/// 活动项目根路径缓存（原始路径 + 去 `\\?\` 规范化路径），与 `GATE` 锁分离，消除高频读路径争抢。
#[derive(Debug, Clone)]
pub(crate) struct ActiveRootCache {
    pub(crate) raw: Arc<PathBuf>,
    pub(crate) stripped_canon: Arc<PathBuf>,
    pub(crate) canon_resolved: bool,
}

pub(crate) fn build_active_root_cache(dir: &Path) -> ActiveRootCache {
    let raw = Arc::new(dir.to_path_buf());
    let normalized = strip_trailing_entry_traversal(dir);
    let (canon, canon_resolved) = match std::fs::canonicalize(&normalized) {
        Ok(path) => (path, true),
        Err(_) => (normalized, false),
    };
    let stripped = crate::mcp_server::trusted_workspaces::strip_verbatim_prefix(&canon);
    let stripped_canon = Arc::new(strip_trailing_entry_traversal(&stripped));
    ActiveRootCache {
        raw,
        stripped_canon,
        canon_resolved,
    }
}

pub(crate) fn same_canonical_root(a: &Path, b: &Path) -> bool {
    #[cfg(windows)]
    {
        a.to_string_lossy()
            .eq_ignore_ascii_case(&b.to_string_lossy())
    }
    #[cfg(not(windows))]
    {
        a == b
    }
}

pub(crate) fn outcome(
    decision: Decision,
    class: RebuildClass,
    hits: Vec<String>,
    request_id: Option<String>,
    reason: &str,
) -> GateOutcome {
    GateOutcome {
        decision,
        class,
        hit_criteria: hits,
        request_id,
        reason: reason.to_string(),
    }
}

pub(crate) fn effective_decision(
    op: &str,
    target: &str,
    class: RebuildClass,
    actor: GateActor,
) -> (Decision, &'static str) {
    if protected_prefix(target) {
        if is_destructive_op(op) {
            // 受保护区对破坏性操作硬拒绝，任何 actor 都不能绕过。
            return (
                Decision::Denied,
                "target is a protected truth surface; not bypassable",
            );
        }
        if actor != GateActor::User {
            // 真源面的非破坏性写入：Agent/CLI/External 必须经人工确认，不得静默落地。
            return (
                Decision::RequireConfirm,
                "protected truth surface requires human confirmation",
            );
        }
        return (
            Decision::Allowed,
            "human actor may write a protected truth surface",
        );
    }
    if is_audit_surface(target) && actor != GateActor::User {
        return (
            Decision::Denied,
            "audit surface cannot be modified by non-human actors",
        );
    }
    if !is_destructive_op(op) {
        // 非破坏性操作不进入门的裁决面，门只拦真实副作用。
        return (Decision::Allowed, "op is not destructive; gate not engaged");
    }
    if actor == GateActor::Cli {
        // 外部进程的逐次写入不在本进程可见范围内，可强制的人工边界是“不得指向保护区”。
        return (
            Decision::Allowed,
            "external process target is outside protected prefixes; audited",
        );
    }
    match class {
        RebuildClass::Rebuildable | RebuildClass::DerivedRebuildable => (
            Decision::Allowed,
            "target is rebuildable from snapshots or projections",
        ),
        RebuildClass::Irreversible => (Decision::RequireConfirm, "target is irreversible"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(windows)]
    #[test]
    fn windows_directory_junction_is_rejected_while_normal_entries_pass() {
        struct JunctionCleanup {
            junction: PathBuf,
            base: PathBuf,
        }
        impl Drop for JunctionCleanup {
            fn drop(&mut self) {
                let _ = std::fs::remove_dir(&self.junction);
                let _ = std::fs::remove_dir_all(&self.base);
            }
        }

        let base =
            std::env::temp_dir().join(format!("niko-agent-gate-junction-{}", uuid::Uuid::new_v4()));
        let root = base.join("project");
        let real_dir = root.join("real_dir");
        let real_file = real_dir.join("note.md");
        let outside_dir = base.join("outside");
        let outside_file = outside_dir.join("secret.txt");
        let junction_dir = root.join("linked_dir");

        std::fs::create_dir_all(&real_dir).unwrap();
        std::fs::write(&real_file, "ok").unwrap();
        std::fs::create_dir_all(&outside_dir).unwrap();
        std::fs::write(&outside_file, "secret").unwrap();

        let _cleanup = JunctionCleanup {
            junction: junction_dir.clone(),
            base: base.clone(),
        };

        let status = std::process::Command::new("cmd")
            .args(["/C", "mklink", "/J"])
            .arg(&junction_dir)
            .arg(&outside_dir)
            .status()
            .expect("spawn cmd mklink /J");
        assert!(status.success(), "mklink /J failed with status: {status}");

        let meta = std::fs::symlink_metadata(&junction_dir).expect("junction symlink_metadata");
        assert!(
            meta.file_type().is_symlink(),
            "Rust stdlib FileType::is_symlink() must report true for Windows directory junctions"
        );
        assert!(is_symlink_or_reparse_point(&junction_dir));
        assert!(!is_symlink_or_reparse_point(&root));
        assert!(!is_symlink_or_reparse_point(&real_dir));
        assert!(!is_symlink_or_reparse_point(&real_file));

        assert!(
            assert_no_symlink_in_ancestors(&root, &junction_dir).is_err(),
            "junction target itself must be rejected"
        );
        assert!(
            assert_no_symlink_in_ancestors(&root, &junction_dir.join("secret.txt")).is_err(),
            "file beneath a junction ancestor must be rejected"
        );
        assert!(
            assert_no_symlink_in_ancestors(&junction_dir, &junction_dir.join("secret.txt"))
                .is_err(),
            "junction root itself must be rejected"
        );
        assert!(
            assert_no_symlink_in_ancestors(&root, &real_file).is_ok(),
            "normal file inside normal dir must be allowed"
        );
        assert!(
            assert_no_symlink_in_ancestors(&root, &real_dir.join("future.md")).is_ok(),
            "non-existent child under normal dir must be allowed"
        );
    }

    #[cfg(windows)]
    #[test]
    fn scoped_symlink_check_enforces_project_root_temp_dir_and_standalone_ancestors() {
        struct ScopedCleanup {
            junctions: Vec<PathBuf>,
            base: PathBuf,
        }
        impl Drop for ScopedCleanup {
            fn drop(&mut self) {
                for j in &self.junctions {
                    let _ = std::fs::remove_dir(j);
                }
                let _ = std::fs::remove_dir_all(&self.base);
            }
        }

        let base =
            std::env::temp_dir().join(format!("niko-scoped-symlink-{}", uuid::Uuid::new_v4()));
        let project = base.join("project");
        let real_sub = project.join("chapters");
        let real_file = real_sub.join("ch1.md");
        let outside = base.join("outside");
        let outside_sub = outside.join("nested");
        let project_link = project.join("linked_out");
        let link_root = base.join("junction_root");
        let outer_link = base.join("outer_junction");
        let temp_normal = base.join("temp_normal").join("doc.md");

        std::fs::create_dir_all(&real_sub).unwrap();
        std::fs::write(&real_file, "ok").unwrap();
        std::fs::create_dir_all(&outside_sub).unwrap();
        std::fs::write(outside_sub.join("secret.md"), "secret").unwrap();
        std::fs::create_dir_all(temp_normal.parent().unwrap()).unwrap();
        std::fs::write(&temp_normal, "temp ok").unwrap();

        let _cleanup = ScopedCleanup {
            junctions: vec![project_link.clone(), link_root.clone(), outer_link.clone()],
            base: base.clone(),
        };

        for (link, target) in [
            (&project_link, &outside),
            (&link_root, &project),
            (&outer_link, &outside),
        ] {
            let status = std::process::Command::new("cmd")
                .args(["/C", "mklink", "/J"])
                .arg(link)
                .arg(target)
                .status()
                .expect("spawn mklink /J");
            assert!(status.success(), "mklink /J failed for {}", link.display());
        }

        // Branch 1: active project root
        assert!(assert_no_symlink_or_reparse_in_scope(&real_file, Some(&project)).is_ok());
        assert!(
            assert_no_symlink_or_reparse_in_scope(
                &project_link.join("nested").join("secret.md"),
                Some(&project),
            )
            .is_err(),
            "junction inside active project must be rejected"
        );
        assert!(
            assert_no_symlink_or_reparse_in_scope(
                &link_root.join("chapters").join("ch1.md"),
                Some(&link_root),
            )
            .is_err(),
            "symlinked project root must be rejected"
        );

        // Trailing separator / `/.` bypass resistance on root junctions & targets
        for suffix in ["/", "\\", "/.", "\\."] {
            let link_root_suffixed = PathBuf::from(format!("{}{suffix}", link_root.display()));
            let project_link_suffixed =
                PathBuf::from(format!("{}{suffix}", project_link.display()));
            assert!(
                is_symlink_or_reparse_point(&link_root_suffixed),
                "trailing suffix '{suffix}' must not bypass is_symlink_or_reparse_point"
            );
            assert!(
                assert_no_symlink_in_ancestors(&link_root_suffixed, &link_root_suffixed.join("chapters"))
                    .is_err(),
                "trailing suffix '{suffix}' must not bypass assert_no_symlink_in_ancestors root check"
            );
            assert!(
                assert_no_symlink_or_reparse_in_scope(
                    &link_root_suffixed.join("chapters").join("ch1.md"),
                    Some(&link_root_suffixed),
                )
                .is_err(),
                "trailing suffix '{suffix}' must not bypass active project root junction check"
            );
            assert!(
                assert_no_symlink_or_reparse_in_scope(&project_link_suffixed, Some(&project))
                    .is_err(),
                "trailing suffix '{suffix}' must not bypass project child junction check"
            );
        }

        // Branch 2: temp_dir scope (target outside active project root)
        assert!(assert_no_symlink_or_reparse_in_scope(&temp_normal, Some(&project)).is_ok());
        assert!(
            assert_no_symlink_or_reparse_in_scope(
                &outer_link.join("nested").join("secret.md"),
                Some(&project),
            )
            .is_err(),
            "junction under temp_dir outside project must be rejected"
        );

        // Branch 3: multi-level ancestor chain helper for standalone paths
        assert!(assert_no_symlink_chain(&outer_link.join("nested").join("secret.md")).is_err());
        assert!(assert_no_symlink_chain(&real_file).is_ok());

        // Traversal & empty rejected
        assert!(assert_no_symlink_or_reparse_in_scope(
            &project.join("..").join("x"),
            Some(&project)
        )
        .is_err());
        assert!(assert_no_symlink_or_reparse_in_scope(Path::new(""), None).is_err());
    }

    #[test]
    fn def_w2_009_check_symlink_or_reparse_point_fails_closed() {
        let base =
            std::env::temp_dir().join(format!("niko-def-w2-009-agp-{}", uuid::Uuid::new_v4()));
        let real_file = base.join("real.txt");
        let missing = base.join("does-not-exist.txt");
        std::fs::create_dir_all(&base).unwrap();
        std::fs::write(&real_file, "ok").unwrap();

        assert_eq!(check_symlink_or_reparse_point(&real_file).unwrap(), false);
        assert_eq!(check_symlink_or_reparse_point(&missing).unwrap(), false);
        // NUL 字符触发 OS InvalidInput 错误，必须 fail-closed 返回 Err 而非 Ok(false)。
        assert!(
            check_symlink_or_reparse_point(Path::new("bad\0path")).is_err(),
            "non-NotFound OS error must fail closed"
        );

        #[cfg(windows)]
        {
            let target_dir = base.join("target");
            let junction = base.join("junc");
            std::fs::create_dir_all(&target_dir).unwrap();
            let status = std::process::Command::new("cmd")
                .args(["/C", "mklink", "/J"])
                .arg(&junction)
                .arg(&target_dir)
                .status()
                .expect("spawn mklink /J");
            assert!(status.success());
            assert_eq!(check_symlink_or_reparse_point(&junction).unwrap(), true);
            let _ = std::fs::remove_dir(&junction);
        }

        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn destructive_allowed_audit_writes_synchronously_without_flush() {
        let make_rec = |op: &str, decision: Decision| GateAuditRecord {
            ts: now_ms(),
            op: op.to_string(),
            target: ".novel/cache/tmp.md".to_string(),
            class: RebuildClass::DerivedRebuildable,
            hit_criteria: vec![],
            decision,
            actor: GateActor::Agent,
        };

        let non_destructive = make_rec("writeFile", Decision::Allowed);
        let destructive_delete = make_rec("deleteFile", Decision::Allowed);
        let rollback_delete = make_rec("rollbackDeleteFile", Decision::Allowed);
        let denied = make_rec("writeFile", Decision::Denied);

        assert!(should_use_async_audit_writer(std::slice::from_ref(
            &non_destructive
        )));
        assert!(!should_use_async_audit_writer(std::slice::from_ref(
            &destructive_delete
        )));
        assert!(!should_use_async_audit_writer(std::slice::from_ref(
            &rollback_delete
        )));
        assert!(!should_use_async_audit_writer(&[
            non_destructive.clone(),
            destructive_delete.clone(),
        ]));
        assert!(!should_use_async_audit_writer(std::slice::from_ref(
            &denied
        )));

        let base =
            std::env::temp_dir().join(format!("niko-rev021-sync-audit-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&base).unwrap();

        // 关闭后台自动刷盘且不调用 flush_audit_writer：破坏性 Allowed 与 rollbackDeleteFile 必须已同步落盘。
        append_audit_batch_with_auto_flush(
            Some(&base),
            &[destructive_delete, rollback_delete],
            false,
        );

        let audit_path = join_rel(&base, GATE_AUDIT_FILE);
        let raw = std::fs::read_to_string(&audit_path)
            .expect("destructive Allowed records must be written synchronously without flush");
        let lines: Vec<&str> = raw.lines().collect();
        assert_eq!(lines.len(), 2);
        assert!(lines[0].contains("\"op\":\"deleteFile\""));
        assert!(lines[1].contains("\"op\":\"rollbackDeleteFile\""));

        // 不可写根路径（普通文件充当 root）下 write_audit_payload_sync 应记录错误而非 panic。
        let file_as_root = base.join("not_a_dir");
        std::fs::write(&file_as_root, "blocker").unwrap();
        write_audit_payload_sync(&file_as_root, "{\"test\":true}\n");

        let _ = std::fs::remove_dir_all(&base);
    }
}
