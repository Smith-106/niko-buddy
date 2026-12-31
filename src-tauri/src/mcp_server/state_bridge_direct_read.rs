// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

//! WebView2 休眠/节流或桥接不可用时的 Rust 原生直读降级通道（Issue #99 / #103 / #114）。
//!
//! 覆盖 8 类高频零 LLM 纯只读操作：
//! - `chapter_read` / `chapter-read`：直读 `<project>/QM/chapters`、`wiki/chapters` 或 `chapters`；
//! - `knowledge_search` / `knowledge-search`：跨 `QM/` 或 `wiki/`（及 `sources/`）Markdown 大小写不敏感子串检索；
//! - `project_state` / `project-state` / `steward-ops-read(inspect_status_dashboard)`：
//!   读取 `.novel/status.json` 并统计正式章、快照与草稿数量，返回带 `"fallback": "rust_native_direct_read"` 的降级摘要；
//! - `draft-list` / `draft_list` & `draft-read` / `draft_read`：直读 `.qm-drafts/*.md` 元信息、正文切片与 `bodySha256`；
//! - `outline-read` / `outline_read`：直读 `QM/outlines`（兼容 `wiki/outlines`），兼容 `volume` / `volumeNumber`；
//! - `knowledge-list` / `knowledge_list` & `knowledge-read` / `knowledge_read`：直读知识库目录、摘要与分页正文。
//!
//! 安全边界：严格校验项目根合法性、防 `..` 路径遍历、拒绝符号链接/重解析点与越界逃逸，并在运行时尊重 `fs_scope`。

#[path = "state_bridge_direct_read_ext.rs"]
mod ext;

use std::cmp::Ordering;
use std::fs;
use std::io::{ErrorKind, Read};
use std::path::{Path, PathBuf};

use serde_json::{json, Value};

use crate::agent_gate_policy::{
    assert_no_symlink_in_ancestors, metadata_is_symlink_or_reparse_point, strip_path_under_root,
};
use crate::fs_scope;
use crate::mcp_server::state_bridge::{
    StateQuery, PROJECT_DRIFT_ERROR_PREFIX, STATE_BRIDGE_RELOAD_ERROR_PREFIX,
};
use crate::mcp_server::trusted_workspaces::{clean_existing_dir_forward, TrustedWorkspacesStore};

pub(super) const DEFAULT_CHAPTER_LIMIT: u64 = 200;
pub(super) const MAX_CHAPTER_LIMIT: u64 = 2_000;
pub(super) const MAX_DIRECT_READ_BYTES: u64 = 16 * 1024 * 1024;
pub(super) const MAX_CHAPTER_SCAN_DEPTH: usize = 3;
pub(super) const MAX_CHAPTER_SCAN_FILES: usize = 10_000;
const MAX_KB_FILE_BYTES: u64 = 4 * 1024 * 1024;
pub(super) const MAX_KB_SCAN_FILES: usize = 2_000;
const MAX_KB_SCAN_DEPTH: usize = 12;
const DEFAULT_KB_TOP_K: usize = 10;
const MAX_KB_TOP_K: usize = 50;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum DirectReadOp {
    ChapterRead,
    KnowledgeSearch,
    StatusSummary,
    DraftList,
    DraftRead,
    OutlineRead,
    KnowledgeList,
    KnowledgeRead,
}

fn classify_direct_read_op(query: &StateQuery) -> Option<DirectReadOp> {
    match query.op.as_str() {
        "chapter_read" | "chapter-read" => Some(DirectReadOp::ChapterRead),
        "knowledge_search" | "knowledge-search" => Some(DirectReadOp::KnowledgeSearch),
        "draft_list" | "draft-list" => Some(DirectReadOp::DraftList),
        "draft_read" | "draft-read" => Some(DirectReadOp::DraftRead),
        "outline_read" | "outline-read" => Some(DirectReadOp::OutlineRead),
        "knowledge_list" | "knowledge-list" => Some(DirectReadOp::KnowledgeList),
        "knowledge_read" | "knowledge-read" => Some(DirectReadOp::KnowledgeRead),
        "project_state" | "project-state" => Some(DirectReadOp::StatusSummary),
        "steward-ops-read"
            if query
                .params
                .as_ref()
                .and_then(|p| p.get("action"))
                .and_then(Value::as_str)
                == Some("inspect_status_dashboard") =>
        {
            Some(DirectReadOp::StatusSummary)
        }
        _ => None,
    }
}

/// 判定查询是否属于原生直读降级支持的纯只读操作。
pub fn supports_native_direct_read(query: &StateQuery) -> bool {
    classify_direct_read_op(query).is_some()
}

/// 判定状态桥失败是否属于 WebView2 超时/休眠/重载/不可用类故障（严禁在项目漂移或业务错误上降级）。
pub fn is_bridge_fallback_error(err: &str) -> bool {
    if let Some(code) = crate::mcp_server::state_bridge::BridgeErrorCode::classify(err) {
        return code.is_fallback_eligible();
    }
    if err.starts_with(PROJECT_DRIFT_ERROR_PREFIX) || err.contains("SESSION_PROJECT_MISMATCH") {
        return false;
    }
    err.starts_with(STATE_BRIDGE_RELOAD_ERROR_PREFIX)
        || err.contains("状态桥不可用")
        || err.contains("状态桥事件发送失败")
        || err.contains("状态桥请求被丢弃")
        || err.contains("状态桥超时")
        || err.contains("超时")
        || err.contains("应用句柄未就绪")
        || err.to_ascii_lowercase().contains("timeout")
}

/// 尝试对支持的只读操作执行零 WebView2 的 Rust 原生直读降级。
///
/// 返回 `None` 表示该 op 不支持降级或当前无法解析任何有效项目根目录（调用方保留原始错误）。
pub fn try_native_direct_read(
    project_root: Option<&str>,
    query: &StateQuery,
) -> Option<Result<Value, String>> {
    try_native_direct_read_with_trusted(project_root, query, None)
}

/// 带受信任工作区白名单校验的原生直读降级入口（供 MCP `fallback_ctx` 强制验权）。
pub(crate) fn try_native_direct_read_with_trusted(
    project_root: Option<&str>,
    query: &StateQuery,
    trusted_workspaces: Option<&TrustedWorkspacesStore>,
) -> Option<Result<Value, String>> {
    let op = classify_direct_read_op(query)?;
    let resolved_root = resolve_candidate_root(project_root, query)?;
    Some(execute_direct_read(
        &resolved_root,
        op,
        query,
        trusted_workspaces,
    ))
}

/// `ToolContext::bridge_query` 统一只读降级入口：优先走 `native_read_offload`，未覆盖时回退至本模块直读通道。
pub(crate) async fn fallback_ctx(
    ctx: &crate::mcp_server::tools::ToolContext,
    query: &StateQuery,
    original_err: crate::mcp_server::registry::ToolError,
    check_bridge_error: bool,
) -> Result<Value, crate::mcp_server::registry::ToolError> {
    let err = match crate::mcp_server::native_read_offload::fallback_ctx(
        ctx,
        query,
        original_err,
        check_bridge_error,
    )
    .await
    {
        Ok(val) => return Ok(val),
        Err(e) => e,
    };
    if check_bridge_error
        && (err.code != crate::mcp_server::protocol::INTERNAL_ERROR
            || !is_bridge_fallback_error(&err.message))
    {
        return Err(err);
    }
    if !supports_native_direct_read(query) {
        return Err(err);
    }
    let bound = ctx
        .session_id
        .as_deref()
        .zip(ctx.sessions.as_deref())
        .and_then(|(sid, s)| s.bound_project_of(sid));
    let q_clone = query.clone();
    let trusted = ctx.trusted_workspaces.clone();
    let fallback = tokio::task::spawn_blocking(move || {
        try_native_direct_read_with_trusted(bound.as_deref(), &q_clone, trusted.as_deref())
    })
    .await
    .ok()
    .flatten();
    match fallback {
        Some(Ok(val)) => Ok(val),
        Some(Err(msg)) if msg.contains("受信任工作区") || msg.contains("工作区白名单") => {
            Err(crate::mcp_server::registry::ToolError::internal(msg))
        }
        _ => Err(err),
    }
}

fn resolve_candidate_root(explicit: Option<&str>, query: &StateQuery) -> Option<String> {
    if let Some(p) = explicit.map(str::trim).filter(|s| !s.is_empty()) {
        return Some(p.to_string());
    }
    if let Some(p) = query
        .expected_project_path
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        return Some(p.to_string());
    }
    crate::agent_gate::active_gate_project_root_cached()
        .map(|cached| cached.stripped_canon.to_string_lossy().into_owned())
        .filter(|s| !s.trim().is_empty())
}

pub(super) struct VerifiedRoot {
    pub(super) canon_root: PathBuf,
    pub(super) normalized_path: String,
    enforce_fs_scope: bool,
}

fn verify_project_root(
    raw_root: &str,
    trusted_workspaces: Option<&TrustedWorkspacesStore>,
) -> Result<VerifiedRoot, String> {
    let normalized = clean_existing_dir_forward(raw_root)?;
    if let Some(store) = trusted_workspaces {
        if !store.is_path_trusted_or_child(raw_root)? {
            return Err(format!(
                "项目路径不在受信任工作区白名单内，拒绝本地原生读取：'{normalized}'"
            ));
        }
    }
    let raw_path = Path::new(&normalized);
    if fs_scope::get_app_dirs().is_some() {
        fs_scope::validate_project_root(raw_path)?;
    }
    let canon_root = fs::canonicalize(raw_path)
        .map_err(|e| format!("无法规范化项目目录 '{normalized}': {e}"))?;
    let enforce_fs_scope = fs_scope::get_app_dirs().is_some();
    Ok(VerifiedRoot {
        canon_root,
        normalized_path: normalized.trim_end_matches('/').to_string(),
        enforce_fs_scope,
    })
}

pub(super) fn inspect_contained(
    root: &VerifiedRoot,
    target: &Path,
    check_ancestors: bool,
    reject_symlink: bool,
) -> Result<Option<(fs::Metadata, PathBuf)>, String> {
    if check_ancestors {
        assert_no_symlink_in_ancestors(&root.canon_root, target)?;
    }
    let meta = match fs::symlink_metadata(target) {
        Ok(m) => m,
        Err(e) if e.kind() == ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(format!("无法检查路径 '{}': {e}", target.display())),
    };
    if metadata_is_symlink_or_reparse_point(&meta) {
        if reject_symlink {
            return Err(format!("拒绝符号链接或重解析点：'{}'", target.display()));
        }
        return Ok(None);
    }
    let canon = fs::canonicalize(target)
        .map_err(|e| format!("无法规范化路径 '{}': {e}", target.display()))?;
    if strip_path_under_root(&root.canon_root, &canon).is_none() {
        return Err(format!("路径越出项目根边界：'{}'", target.display()));
    }
    if root.enforce_fs_scope {
        fs_scope::assert_path(&canon, fs_scope::Access::Read)?;
    }
    Ok(Some((meta, canon)))
}

pub(super) fn read_contained_utf8(
    root: &VerifiedRoot,
    target: &Path,
    max_bytes: u64,
) -> Result<Option<String>, String> {
    let Some((meta, canon)) = inspect_contained(root, target, true, true)? else {
        return Ok(None);
    };
    if !meta.is_file() {
        return Err(format!("目标路径不是常规文件：'{}'", target.display()));
    }
    if meta.len() > max_bytes {
        return Err(format!("文件超过原生直读上限：'{}'", target.display()));
    }
    let file =
        fs::File::open(&canon).map_err(|e| format!("打开文件失败 '{}': {e}", target.display()))?;
    let mut buf = Vec::new();
    file.take(max_bytes + 1)
        .read_to_end(&mut buf)
        .map_err(|e| format!("读取文件失败 '{}': {e}", target.display()))?;
    if buf.len() as u64 > max_bytes {
        return Err(format!("文件超过原生直读上限：'{}'", target.display()));
    }
    String::from_utf8(buf)
        .map(Some)
        .map_err(|_| format!("文件不是合法 UTF-8 文本：'{}'", target.display()))
}

fn execute_direct_read(
    raw_root: &str,
    op: DirectReadOp,
    query: &StateQuery,
    trusted_workspaces: Option<&TrustedWorkspacesStore>,
) -> Result<Value, String> {
    let root = verify_project_root(raw_root, trusted_workspaces)?;
    match op {
        DirectReadOp::ChapterRead => direct_chapter_read(&root, query),
        DirectReadOp::KnowledgeSearch => direct_knowledge_search(&root, query),
        DirectReadOp::StatusSummary => direct_status_summary(&root),
        DirectReadOp::DraftList => ext::direct_draft_list(&root, query),
        DirectReadOp::DraftRead => ext::direct_draft_read(&root, query),
        DirectReadOp::OutlineRead => ext::direct_outline_read(&root, query),
        DirectReadOp::KnowledgeList => ext::direct_knowledge_list(&root, query),
        DirectReadOp::KnowledgeRead => ext::direct_knowledge_read(&root, query),
    }
}

// ── 1. chapter_read ──────────────────────────────────────────────────────────

struct ChapterItem {
    name: String,
    rel_under_chapters: String,
    rel_path: String,
    disk_path: PathBuf,
}

fn is_non_formal_chapter_name(name: &str) -> bool {
    let lower = name.to_lowercase();
    name.starts_with('.')
        || !lower.ends_with(".md")
        || lower == "draft.md"
        || lower.ends_with("-draft.md")
        || lower.ends_with("-去ai味稿.md")
        || lower.ends_with(".draft.md")
        || lower.ends_with(".tmp")
}

fn chinese_digit_value(ch: char) -> Option<u128> {
    match ch {
        '零' | '〇' => Some(0),
        '一' => Some(1),
        '二' | '两' | '兩' => Some(2),
        '三' => Some(3),
        '四' => Some(4),
        '五' => Some(5),
        '六' => Some(6),
        '七' => Some(7),
        '八' => Some(8),
        '九' => Some(9),
        _ => None,
    }
}

fn chinese_unit_value(ch: char) -> Option<u128> {
    match ch {
        '十' => Some(10),
        '百' => Some(100),
        '千' => Some(1_000),
        '万' | '萬' => Some(10_000),
        _ => None,
    }
}

fn is_chinese_numeral_char(ch: char) -> bool {
    chinese_digit_value(ch).is_some() || chinese_unit_value(ch).is_some()
}

fn is_chinese_chapter_suffix(ch: char) -> bool {
    matches!(ch, '章' | '回' | '节' | '節' | '话' | '話' | '幕')
}

/// 将中文数字（含 `零/〇/一..九/两/十/百/千/万`）或阿拉伯数字解析为 `u128`。
fn parse_chinese_or_ascii_numeral(raw: &str) -> Option<u128> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    if trimmed.bytes().all(|b| b.is_ascii_digit()) {
        return trimmed.parse::<u128>().ok();
    }
    if !trimmed.chars().all(is_chinese_numeral_char) {
        return None;
    }
    // 无单位纯汉字数码（如 `一零八`、`零`）按十进制位值解析
    if !trimmed.chars().any(|c| chinese_unit_value(c).is_some()) {
        let mut acc: u128 = 0;
        for ch in trimmed.chars() {
            let d = chinese_digit_value(ch)?;
            acc = acc.checked_mul(10)?.checked_add(d)?;
        }
        return Some(acc);
    }
    let mut total: u128 = 0;
    let mut section: u128 = 0;
    let mut current: Option<u128> = None;
    for ch in trimmed.chars() {
        if let Some(d) = chinese_digit_value(ch) {
            if d == 0 {
                if let Some(prev) = current.take() {
                    section = section.checked_add(prev)?;
                }
            } else {
                current = Some(match current {
                    Some(prev) => prev.checked_mul(10)?.checked_add(d)?,
                    None => d,
                });
            }
        } else {
            let unit = chinese_unit_value(ch)?;
            if unit == 10_000 {
                if let Some(d) = current.take() {
                    section = section.checked_add(d)?;
                }
                let factor = if section == 0 { 1 } else { section };
                total = total.checked_add(factor.checked_mul(unit)?)?;
                section = 0;
            } else {
                let factor = current.take().unwrap_or(1);
                section = section.checked_add(factor.checked_mul(unit)?)?;
            }
        }
    }
    if let Some(d) = current {
        section = section.checked_add(d)?;
    }
    total.checked_add(section)
}

fn extract_chinese_chapter_marker(filename: &str) -> Option<Option<u128>> {
    for (idx, ch) in filename.char_indices() {
        if ch != '第' {
            continue;
        }
        let after_di = &filename[idx + ch.len_utf8()..];
        let trimmed = after_di.trim_start();
        let num_end = trimmed
            .char_indices()
            .take_while(|&(_, c)| c.is_ascii_digit() || is_chinese_numeral_char(c))
            .last()
            .map(|(i, c)| i + c.len_utf8())
            .unwrap_or(0);
        if num_end == 0 {
            continue;
        }
        let num_token = &trimmed[..num_end];
        let rest = trimmed[num_end..].trim_start();
        if rest.chars().next().is_some_and(is_chinese_chapter_suffix) {
            return Some(parse_chinese_or_ascii_numeral(num_token));
        }
    }
    None
}

fn extract_english_chapter_marker(filename: &str) -> Option<Option<u128>> {
    let lower = filename.to_ascii_lowercase();
    let bytes = lower.as_bytes();
    let mut i = 0usize;
    while i < bytes.len() {
        let matched_len = if bytes[i..].starts_with(b"chapter") {
            7
        } else if bytes[i..].starts_with(b"ch") {
            2
        } else {
            i += 1;
            continue;
        };
        if i > 0 && bytes[i - 1].is_ascii_alphabetic() {
            i += 1;
            continue;
        }
        let mut pos = i + matched_len;
        while pos < bytes.len() && matches!(bytes[pos], b'-' | b'_' | b' ' | b'.' | b'\t') {
            pos += 1;
        }
        let digit_start = pos;
        while pos < bytes.len() && bytes[pos].is_ascii_digit() {
            pos += 1;
        }
        if pos > digit_start {
            return Some(
                std::str::from_utf8(&bytes[digit_start..pos])
                    .ok()
                    .and_then(|s| s.parse::<u128>().ok()),
            );
        }
        i += matched_len;
    }
    None
}

pub(super) fn extract_chapter_number(filename: &str) -> Option<u128> {
    if let Some(parsed) = extract_chinese_chapter_marker(filename) {
        return parsed;
    }
    if let Some(parsed) = extract_english_chapter_marker(filename) {
        return parsed;
    }
    let start = filename.bytes().position(|b| b.is_ascii_digit())?;
    let len = filename.as_bytes()[start..]
        .iter()
        .take_while(|b| b.is_ascii_digit())
        .count();
    filename[start..start + len].parse::<u128>().ok()
}

/// 统一章节排序键：优先识别中文 `第X[章回节话幕]` 与英文 `ch/chapter` 标记（避免 `vol2-ch001.md` 误取卷号），
/// 再回退至首个 ASCII 数字段；返回 `(chapter_num, lowercase_tie_breaker)` 供直读模块与原生卸载模块共享。
pub(super) fn chapter_sort_key(filename: &str) -> (u128, String) {
    (
        extract_chapter_number(filename).unwrap_or(u128::MAX),
        filename.to_lowercase(),
    )
}

/// 大小写不敏感的自然序比较（供 `state_bridge_direct_read` 与 `native_read_offload` 共享）。
pub(super) fn compare_natural_ci(a: &str, b: &str) -> Ordering {
    let (a_low, b_low) = (a.to_lowercase(), b.to_lowercase());
    let (mut a_rest, mut b_rest) = (a_low.as_str(), b_low.as_str());
    while !a_rest.is_empty() && !b_rest.is_empty() {
        if a_rest.as_bytes()[0].is_ascii_digit() && b_rest.as_bytes()[0].is_ascii_digit() {
            let a_len = a_rest.bytes().take_while(u8::is_ascii_digit).count();
            let b_len = b_rest.bytes().take_while(u8::is_ascii_digit).count();
            let a_trim = a_rest[..a_len].trim_start_matches('0');
            let b_trim = b_rest[..b_len].trim_start_matches('0');
            let ord = a_trim
                .len()
                .cmp(&b_trim.len())
                .then_with(|| a_trim.cmp(b_trim));
            if ord != Ordering::Equal {
                return ord;
            }
            a_rest = &a_rest[a_len..];
            b_rest = &b_rest[b_len..];
        } else {
            let (mut ac, mut bc) = (a_rest.chars(), b_rest.chars());
            let ord = ac.next().cmp(&bc.next());
            if ord != Ordering::Equal {
                return ord;
            }
            a_rest = ac.as_str();
            b_rest = bc.as_str();
        }
    }
    a_rest.len().cmp(&b_rest.len()).then_with(|| a.cmp(b))
}

fn find_chapters_dir(root: &VerifiedRoot) -> Result<Option<(PathBuf, String)>, String> {
    for rel in ["QM/chapters", "wiki/chapters", "chapters"] {
        let dir = root.canon_root.join(rel);
        if let Some((meta, canon)) = inspect_contained(root, &dir, true, true)? {
            if meta.is_dir() {
                return Ok(Some((canon, rel.to_string())));
            }
        }
    }
    Ok(None)
}

fn walk_formal_chapters_dir(
    root: &VerifiedRoot,
    rel_dir: &str,
    dir: &Path,
    rel_sub: &str,
    depth: usize,
    items: &mut Vec<ChapterItem>,
) -> Result<(), String> {
    let rd = match fs::read_dir(dir) {
        Ok(rd) => rd,
        Err(e) if depth == 0 => {
            return Err(format!("读取章节目录失败 '{}': {e}", dir.display()));
        }
        Err(_) => return Ok(()),
    };
    for entry in rd.flatten() {
        if items.len() >= MAX_CHAPTER_SCAN_FILES {
            break;
        }
        let name = entry.file_name().to_string_lossy().into_owned();
        if name.starts_with('.') {
            continue;
        }
        let Some((meta, canon)) = inspect_contained(root, &entry.path(), false, false)? else {
            continue;
        };
        let rel_under_chapters = if rel_sub.is_empty() {
            name.clone()
        } else {
            format!("{rel_sub}/{name}")
        };
        if meta.is_dir() {
            if depth < MAX_CHAPTER_SCAN_DEPTH {
                walk_formal_chapters_dir(
                    root,
                    rel_dir,
                    &canon,
                    &rel_under_chapters,
                    depth + 1,
                    items,
                )?;
            }
        } else if meta.is_file() && !is_non_formal_chapter_name(&name) {
            items.push(ChapterItem {
                rel_path: format!("{}/{rel_dir}/{rel_under_chapters}", root.normalized_path),
                name,
                rel_under_chapters,
                disk_path: canon,
            });
        }
    }
    Ok(())
}

fn list_formal_chapters(
    root: &VerifiedRoot,
) -> Result<(Option<PathBuf>, Vec<ChapterItem>), String> {
    let Some((dir, rel_dir)) = find_chapters_dir(root)? else {
        return Ok((None, Vec::new()));
    };
    let mut items = Vec::new();
    walk_formal_chapters_dir(root, &rel_dir, &dir, "", 0, &mut items)?;
    items.sort_by(|a, b| {
        let (a_num, _) = chapter_sort_key(&a.name);
        let (b_num, _) = chapter_sort_key(&b.name);
        a_num
            .cmp(&b_num)
            .then_with(|| compare_natural_ci(&a.rel_under_chapters, &b.rel_under_chapters))
    });
    Ok((Some(dir), items))
}

fn extract_chapter_selector(query: &StateQuery) -> Result<String, String> {
    if let Some(p) = query
        .path
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        return Ok(p.to_string());
    }
    if let Some(params) = query.params.as_ref().and_then(Value::as_object) {
        if let Some(p) = params
            .get("path")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            return Ok(p.to_string());
        }
        for key in ["chapterNumber", "chapter"] {
            if let Some(v) = params.get(key) {
                if let Some(n) = v.as_u64() {
                    return Ok(n.to_string());
                }
                if let Some(s) = v.as_str().map(str::trim).filter(|s| !s.is_empty()) {
                    return Ok(s.to_string());
                }
            }
        }
    }
    Err("chapter_read 缺少章节序号或文件名（path / chapterNumber）".to_string())
}

fn direct_chapter_read(root: &VerifiedRoot, query: &StateQuery) -> Result<Value, String> {
    let selector = extract_chapter_selector(query)?;
    if selector.contains(['/', '\\'])
        || selector.contains("..")
        || selector.chars().any(char::is_control)
    {
        return Err(format!("非法章节选择器：{selector}"));
    }
    let (dir_opt, chapters) = list_formal_chapters(root)?;
    if let Some(dir) = dir_opt.as_deref() {
        let direct = dir.join(&selector);
        if fs::symlink_metadata(&direct).is_ok_and(|m| metadata_is_symlink_or_reparse_point(&m)) {
            return Err(format!("拒绝符号链接或重解析点：'{}'", direct.display()));
        }
    }
    if chapters.is_empty() {
        return Err(format!("项目下没有正式章节文件：{}", root.normalized_path));
    }
    let chosen = if selector.bytes().all(|b| b.is_ascii_digit()) {
        let num = selector
            .parse::<usize>()
            .map_err(|_| format!("章节序号越界：{selector}"))?;
        chapters
            .iter()
            .find(|c| chapter_sort_key(&c.name).0 == num as u128)
            .or_else(|| {
                (1..=chapters.len())
                    .contains(&num)
                    .then(|| &chapters[num - 1])
            })
            .ok_or_else(|| format!("章节序号越界：{num}（当前共 {} 章）", chapters.len()))?
    } else {
        chapters
            .iter()
            .find(|c| c.name == selector || c.name.strip_suffix(".md") == Some(selector.as_str()))
            .ok_or_else(|| format!("找不到章节文件：{selector}"))?
    };

    let content = read_contained_utf8(root, &chosen.disk_path, MAX_DIRECT_READ_BYTES)?
        .ok_or_else(|| format!("找不到章节文件：{}", chosen.name))?;
    let offset = query.offset.unwrap_or(0);
    let limit = query
        .limit
        .unwrap_or(DEFAULT_CHAPTER_LIMIT)
        .clamp(1, MAX_CHAPTER_LIMIT);
    let lines: Vec<&str> = content
        .split('\n')
        .map(|l| l.strip_suffix('\r').unwrap_or(l))
        .collect();
    let total_lines = lines.len();
    let start = usize::try_from(offset)
        .unwrap_or(usize::MAX)
        .min(total_lines);
    let end = total_lines.min(start.saturating_add(usize::try_from(limit).unwrap_or(usize::MAX)));
    Ok(json!({
        "fallback": "rust_native_direct_read",
        "projectPath": root.normalized_path,
        "name": chosen.name,
        "path": chosen.rel_path,
        "offset": offset,
        "limit": limit,
        "totalLines": total_lines,
        "truncated": end < total_lines,
        "content": lines[start..end].join("\n"),
    }))
}

// ── 2. knowledge_search ──────────────────────────────────────────────────────

struct KbHit {
    rel_path: String,
    matches: usize,
    snippet: String,
}

fn extract_snippet(text: &str, query_lower: &str) -> String {
    let lower = text.to_lowercase();
    let Some(byte_pos) = lower.find(query_lower) else {
        return text.chars().take(160).collect();
    };
    let char_pos = lower[..byte_pos].chars().count();
    let start_char = char_pos.saturating_sub(40);
    text.chars()
        .skip(start_char)
        .take(180)
        .collect::<String>()
        .replace(['\r', '\n'], " ")
        .trim()
        .to_string()
}

pub(super) fn collect_md_files(
    root: &VerifiedRoot,
    dir: &Path,
    rel_dir: &str,
    depth: usize,
    remaining: &mut usize,
    out: &mut Vec<(String, PathBuf)>,
) {
    if depth > MAX_KB_SCAN_DEPTH || *remaining == 0 {
        return;
    }
    let Ok(rd) = fs::read_dir(dir) else {
        return;
    };
    let mut entries: Vec<(bool, String, PathBuf)> = Vec::new();
    for entry in rd.flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        if name.starts_with('.') {
            continue;
        }
        if let Ok(Some((meta, canon))) = inspect_contained(root, &entry.path(), false, false) {
            entries.push((meta.is_dir(), name, canon));
        }
    }
    entries.sort_by(|a, b| a.1.cmp(&b.1));
    for (is_dir, name, canon) in entries {
        if *remaining == 0 {
            break;
        }
        let child_rel = format!("{rel_dir}/{name}");
        if is_dir {
            collect_md_files(root, &canon, &child_rel, depth + 1, remaining, out);
        } else if name.to_ascii_lowercase().ends_with(".md") {
            *remaining -= 1;
            out.push((child_rel, canon));
        }
    }
}

fn direct_knowledge_search(root: &VerifiedRoot, query: &StateQuery) -> Result<Value, String> {
    let params = query
        .params
        .as_ref()
        .and_then(Value::as_object)
        .ok_or_else(|| "knowledge_search 缺少 params".to_string())?;
    let raw_query = params
        .get("query")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "knowledge_search 缺少非空 `query`".to_string())?;
    let top_k = params
        .get("topK")
        .or_else(|| params.get("limit"))
        .and_then(Value::as_u64)
        .map(|n| (n as usize).clamp(1, MAX_KB_TOP_K))
        .unwrap_or(DEFAULT_KB_TOP_K);
    let path_prefix = params
        .get("pathPrefix")
        .and_then(Value::as_str)
        .map(|s| s.trim().replace('\\', "/").trim_matches('/').to_string())
        .filter(|s| !s.is_empty());
    if let Some(ref p) = path_prefix {
        if p.contains("..") || p.starts_with('/') || p.chars().any(char::is_control) {
            return Err(format!("knowledge_search 的 `pathPrefix` 非法：{p}"));
        }
    }

    let mut files = Vec::new();
    let mut remaining = MAX_KB_SCAN_FILES;
    for dir_name in ["QM", "wiki", "sources"] {
        let dir = root.canon_root.join(dir_name);
        if let Ok(Some((meta, canon))) = inspect_contained(root, &dir, true, true) {
            if meta.is_dir() {
                collect_md_files(root, &canon, dir_name, 0, &mut remaining, &mut files);
                if dir_name == "QM" {
                    // 优先使用真实磁盘内容根，若 QM 已存在且 wiki 不存在自然跳过 wiki。
                }
            }
        }
    }

    let needle = raw_query.to_lowercase();
    let mut hits: Vec<KbHit> = Vec::new();
    for (rel_path, disk_path) in files {
        if let Some(ref prefix) = path_prefix {
            if rel_path != *prefix && !rel_path.starts_with(&format!("{prefix}/")) {
                continue;
            }
        }
        let Ok(Some(text)) = read_contained_utf8(root, &disk_path, MAX_KB_FILE_BYTES) else {
            continue;
        };
        let lower = text.to_lowercase();
        let count = lower.matches(&needle).count();
        if count > 0 {
            hits.push(KbHit {
                rel_path,
                matches: count,
                snippet: extract_snippet(&text, &needle),
            });
        }
    }
    hits.sort_by(|a, b| match b.matches.cmp(&a.matches) {
        Ordering::Equal => a.rel_path.cmp(&b.rel_path),
        other => other,
    });
    let total_matches = hits.len();
    let results: Vec<Value> = hits
        .into_iter()
        .take(top_k)
        .map(|h| {
            json!({
                "path": h.rel_path,
                "relativePath": h.rel_path,
                "matches": h.matches,
                "snippet": h.snippet,
            })
        })
        .collect();
    Ok(json!({
        "fallback": "rust_native_direct_read",
        "projectPath": root.normalized_path,
        "query": raw_query,
        "totalMatches": total_matches,
        "results": results,
    }))
}

// ── 3. project_state / status summary ────────────────────────────────────────

fn count_dir_files_with_ext(root: &VerifiedRoot, rel_dir: &str, exts: &[&str]) -> usize {
    let dir = root.canon_root.join(rel_dir);
    let Ok(Some((meta, canon))) = inspect_contained(root, &dir, true, false) else {
        return 0;
    };
    if !meta.is_dir() {
        return 0;
    }
    let Ok(rd) = fs::read_dir(&canon) else {
        return 0;
    };
    rd.flatten()
        .filter(|entry| {
            let name = entry.file_name().to_string_lossy().to_lowercase();
            !name.starts_with('.')
                && exts.iter().any(|ext| name.ends_with(ext))
                && entry.file_type().is_ok_and(|ft| ft.is_file())
        })
        .count()
}

fn direct_status_summary(root: &VerifiedRoot) -> Result<Value, String> {
    let status_path = root.canon_root.join(".novel").join("status.json");
    let (status_val, status_error) =
        match read_contained_utf8(root, &status_path, MAX_DIRECT_READ_BYTES)? {
            None => (Value::Null, None),
            Some(raw) => {
                let stripped = raw.trim_start_matches('\u{FEFF}').trim();
                if stripped.is_empty() {
                    (Value::Null, None)
                } else {
                    match serde_json::from_str::<Value>(stripped) {
                        Ok(v) if v.is_object() => (v, None),
                        Ok(_) => (
                            Value::Null,
                            Some("status.json 根节点不是 JSON 对象".to_string()),
                        ),
                        Err(e) => (Value::Null, Some(format!("解析 status.json 失败: {e}"))),
                    }
                }
            }
        };
    let (_, chapters) = list_formal_chapters(root)?;
    let snapshot_count = count_dir_files_with_ext(root, ".novel/snapshots", &[".json"]);
    let staged_snapshot_count =
        count_dir_files_with_ext(root, ".novel/staging/snapshots", &[".json"]);
    let draft_count = count_dir_files_with_ext(root, ".qm-drafts", &[".json", ".md"]);

    let mut out = json!({
        "fallback": "rust_native_direct_read",
        "degraded": true,
        "projectPath": root.normalized_path,
        "status": status_val,
        "formalChapterCount": chapters.len(),
        "snapshotCount": snapshot_count,
        "stagedSnapshotCount": staged_snapshot_count,
        "draftCount": draft_count,
    });
    if let Some(err) = status_error {
        out["statusError"] = json!(err);
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::mcp_server::state_bridge::{request_with_emitter, BridgeEmitter, StateBridgeState};
    use std::sync::Arc;
    use std::time::Duration;

    struct TempBook(PathBuf);

    impl TempBook {
        fn new(tag: &str) -> Self {
            let dir = std::env::temp_dir().join(format!(
                "nb_direct_read_{tag}_{}_{}",
                std::process::id(),
                uuid::Uuid::new_v4().simple()
            ));
            fs::create_dir_all(dir.join("QM").join("chapters")).unwrap();
            fs::create_dir_all(dir.join("QM").join("entities")).unwrap();
            fs::create_dir_all(dir.join(".novel").join("snapshots")).unwrap();
            fs::create_dir_all(dir.join(".novel").join("staging").join("snapshots")).unwrap();
            fs::create_dir_all(dir.join(".qm-drafts")).unwrap();
            fs::write(
                dir.join("QM").join("chapters").join("chapter-001.md"),
                "# 第一章\n青铜算盘落子。\n风起云涌。",
            )
            .unwrap();
            fs::write(
                dir.join("QM").join("chapters").join("chapter-002.md"),
                "# 第二章\n白玉律尺。\n暗潮涌动。",
            )
            .unwrap();
            fs::write(
                dir.join("QM").join("entities").join("tea-pot.md"),
                "# 裂纹老陶茶壶\n藏于后院青石之下，内含Ancient Seal。",
            )
            .unwrap();
            fs::write(
                dir.join(".novel").join("status.json"),
                r#"{"schema_version":"1","status":"completed"}"#,
            )
            .unwrap();
            fs::write(dir.join(".novel").join("snapshots").join("ch-1.json"), "{}").unwrap();
            fs::write(
                dir.join(".novel")
                    .join("staging")
                    .join("snapshots")
                    .join("ch-2.json"),
                "{}",
            )
            .unwrap();
            fs::write(dir.join(".qm-drafts").join("draft-ch3.json"), "{}").unwrap();
            Self(dir)
        }

        fn path_str(&self) -> String {
            self.0.to_string_lossy().replace('\\', "/")
        }
    }

    impl Drop for TempBook {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn direct_read_handles_chapter_read_knowledge_search_and_status_dashboard_without_webview() {
        let book = TempBook::new("basic");
        let root = book.path_str();

        // 1. chapter_read by chapterNumber
        let ch_q = StateQuery::new("chapter_read").with_params(json!({ "chapterNumber": 2 }));
        let ch_val = try_native_direct_read(Some(&root), &ch_q)
            .expect("supported")
            .expect("ok");
        assert_eq!(ch_val["fallback"], "rust_native_direct_read");
        assert_eq!(ch_val["name"], "chapter-002.md");
        assert!(ch_val["content"].as_str().unwrap().contains("白玉律尺"));

        // 2. knowledge_search case-insensitive
        let kb_q = StateQuery::new("knowledge_search")
            .with_params(json!({ "query": "ancient seal", "topK": 5 }));
        let kb_val = try_native_direct_read(Some(&root), &kb_q)
            .expect("supported")
            .expect("ok");
        assert_eq!(kb_val["fallback"], "rust_native_direct_read");
        assert_eq!(kb_val["totalMatches"], 1);
        assert_eq!(kb_val["results"][0]["path"], "QM/entities/tea-pot.md");

        // 3. project_state & steward-ops-read(inspect_status_dashboard); deleted ops_status_dashboard returns None
        for removed in ["ops_status_dashboard", "ops-status-dashboard"] {
            assert!(
                try_native_direct_read(Some(&root), &StateQuery::new(removed)).is_none(),
                "已删除的 {removed} 不得再命中原生直读分支"
            );
        }
        for q in [
            StateQuery::new("project_state"),
            StateQuery::new("steward-ops-read")
                .with_params(json!({ "action": "inspect_status_dashboard" })),
        ] {
            let st_val = try_native_direct_read(Some(&root), &q)
                .expect("supported")
                .expect("ok");
            assert_eq!(st_val["fallback"], "rust_native_direct_read");
            assert_eq!(st_val["degraded"], true);
            assert_eq!(st_val["formalChapterCount"], 2);
            assert_eq!(st_val["snapshotCount"], 1);
            assert_eq!(st_val["stagedSnapshotCount"], 1);
            assert_eq!(st_val["draftCount"], 1);
            assert_eq!(st_val["status"]["status"], "completed");
        }

        // 4. Rejects path traversal
        let bad_q = StateQuery::with_path("chapter_read", "../secret.md");
        assert!(try_native_direct_read(Some(&root), &bad_q)
            .expect("handled")
            .is_err());

        // 5. Unsupported write op returns None
        let write_q = StateQuery::new("draft-write");
        assert!(try_native_direct_read(Some(&root), &write_q).is_none());
    }

    #[tokio::test]
    async fn state_bridge_timeout_automatically_falls_back_to_native_direct_read() {
        let book = TempBook::new("timeout_fallback");
        let root = book.path_str();
        let bridge = StateBridgeState::with_timeout(Duration::from_millis(30));
        // 永不回复的 emitter 模拟 WebView2 休眠/节流超时
        let silent_emitter: BridgeEmitter = Arc::new(|_ev, _payload| Ok(()));

        let q = StateQuery::new("knowledge-search")
            .with_params(json!({ "query": "青铜算盘" }))
            .with_expected_project_path(root.clone());
        let val = request_with_emitter(Arc::clone(&silent_emitter), &bridge, q)
            .await
            .expect("timeout should fall back to native direct read");
        assert_eq!(val["fallback"], "rust_native_direct_read");
        assert_eq!(val["totalMatches"], 1);
        assert_eq!(val["results"][0]["path"], "QM/chapters/chapter-001.md");

        let dash_q = StateQuery::new("steward-ops-read")
            .with_params(json!({ "action": "inspect_status_dashboard" }))
            .with_expected_project_path(root);
        let dash = request_with_emitter(silent_emitter, &bridge, dash_q)
            .await
            .expect("dashboard timeout should fall back to native direct read");
        assert_eq!(dash["fallback"], "rust_native_direct_read");
        assert_eq!(dash["formalChapterCount"], 2);
    }

    #[test]
    fn direct_read_supports_draft_outline_and_knowledge_list_read() {
        let book = TempBook::new("ext_ops");
        let root = book.path_str();
        fs::create_dir_all(book.0.join("QM").join("outlines")).unwrap();
        fs::write(
            book.0.join("QM").join("index.md"),
            "# 知识库总索引\n包含角色与地点。",
        )
        .unwrap();
        fs::write(
            book.0.join("QM").join("outlines").join("vol-2.md"),
            "# 第2卷\n第10章：青铜算盘现世。",
        )
        .unwrap();
        fs::write(
            book.0.join(".qm-drafts").join("draft_ch3_1.md"),
            "---\ndraft_id: draft_ch3_1\nchapter_name: \"第3章 风雨\"\nstatus: draft\ncreated_at: 1700000100000\nrevision_round: 2\n---\n\n第一行正文\n第二行正文\n第三行正文",
        )
        .unwrap();

        // 1. draft-list
        let dl = try_native_direct_read(Some(&root), &StateQuery::new("draft-list"))
            .expect("handled")
            .expect("ok");
        assert_eq!(dl["fallback"], "rust_native_direct_read");
        assert_eq!(dl["total"], 1);
        assert_eq!(dl["drafts"][0]["draftId"], "draft_ch3_1");
        assert_eq!(dl["drafts"][0]["revisionRound"], 2);
        assert!(dl["drafts"][0].get("content").is_none());

        // 2. draft-read with offset/limit + bodySha256
        let dr = try_native_direct_read(
            Some(&root),
            &StateQuery::new("draft-read")
                .with_params(json!({ "draftId": "draft_ch3_1", "offset": 1, "limit": 1 })),
        )
        .expect("handled")
        .expect("ok");
        assert_eq!(dr["fallback"], "rust_native_direct_read");
        assert_eq!(dr["content"], "第二行正文");
        assert_eq!(dr["totalLines"], 3);
        assert_eq!(dr["truncated"], true);
        assert_eq!(dr["bodySha256"].as_str().unwrap().len(), 64);

        // 3. outline-read with volumeNumber alias + filename mode
        let ol_vol = try_native_direct_read(
            Some(&root),
            &StateQuery::new("outline-read").with_params(json!({ "volumeNumber": 2 })),
        )
        .expect("handled")
        .expect("ok");
        assert_eq!(ol_vol["total"], 1);
        assert_eq!(ol_vol["outlines"][0]["filename"], "vol-2.md");

        let ol_file = try_native_direct_read(
            Some(&root),
            &StateQuery::new("outline-read").with_params(json!({ "filename": "vol-2.md" })),
        )
        .expect("handled")
        .expect("ok");
        assert!(ol_file["content"]
            .as_str()
            .unwrap()
            .contains("青铜算盘现世"));

        // 4. knowledge-list
        let kl = try_native_direct_read(
            Some(&root),
            &StateQuery::new("knowledge-list").with_params(json!({})),
        )
        .expect("handled")
        .expect("ok");
        assert_eq!(kl["fallback"], "rust_native_direct_read");
        assert!(kl["indexSummary"]
            .as_str()
            .unwrap()
            .contains("知识库总索引"));
        assert!(kl["totalFiles"].as_u64().unwrap() >= 3);

        // 5. knowledge-read with transparent wiki/ -> QM/ fallback
        let kr = try_native_direct_read(
            Some(&root),
            &StateQuery::new("knowledge-read")
                .with_params(json!({ "relativePath": "wiki/entities/tea-pot.md" })),
        )
        .expect("handled")
        .expect("ok");
        assert_eq!(kr["relativePath"], "QM/entities/tea-pot.md");
        assert!(kr["content"].as_str().unwrap().contains("裂纹老陶茶壶"));

        // 6. Traversal rejection on new direct-read ops
        assert!(try_native_direct_read(
            Some(&root),
            &StateQuery::new("draft-read").with_params(json!({ "draftId": "../evil" })),
        )
        .expect("handled")
        .is_err());
        assert!(try_native_direct_read(
            Some(&root),
            &StateQuery::new("knowledge-read")
                .with_params(json!({ "relativePath": "QM/../.novel/status.json" })),
        )
        .expect("handled")
        .is_err());
    }

    #[test]
    fn w2d_chapter_sort_key_handles_chinese_numerals_and_volume_prefixes() {
        assert_eq!(chapter_sort_key("第一章.md").0, 1);
        assert_eq!(chapter_sort_key("第二章.md").0, 2);
        assert_eq!(chapter_sort_key("第三章.md").0, 3);
        assert_eq!(chapter_sort_key("第十章.md").0, 10);
        assert_eq!(chapter_sort_key("第十一章.md").0, 11);
        assert_eq!(chapter_sort_key("第100章.md").0, 100);
        assert_eq!(chapter_sort_key("第一百二十三章.md").0, 123);
        assert_eq!(chapter_sort_key("第一卷 第三章 风起.md").0, 3);
        assert_eq!(chapter_sort_key("卷一_ch001.md").0, 1);
        assert_eq!(chapter_sort_key("序章.md").0, u128::MAX);
        assert_eq!(chapter_sort_key("vol2-ch001.md").0, 1);
        assert_eq!(chapter_sort_key("vol1-ch001.md").0, 1);
        assert_eq!(chapter_sort_key("vol1-chapter_012.md").0, 12);
        assert_eq!(chapter_sort_key("prologue.md").0, u128::MAX);
        assert_eq!(
            chapter_sort_key(&format!("ch{}.md", "9".repeat(45))).0,
            u128::MAX
        );

        let mut names = vec![
            "第100章.md",
            "第十章.md",
            "第三章.md",
            "第一章.md",
            "第二章.md",
            "第一百二十三章.md",
            "第十一章.md",
        ];
        names.sort_by(|a, b| {
            chapter_sort_key(a)
                .0
                .cmp(&chapter_sort_key(b).0)
                .then_with(|| compare_natural_ci(a, b))
        });
        assert_eq!(
            names,
            vec![
                "第一章.md",
                "第二章.md",
                "第三章.md",
                "第十章.md",
                "第十一章.md",
                "第100章.md",
                "第一百二十三章.md",
            ]
        );
    }

    #[test]
    fn w2d_direct_read_scans_volume_subdirs_bounded_and_enforces_trusted_workspaces() {
        let book = TempBook::new("vol_trusted");
        let root = book.path_str();
        // 清空默认平坦章节，改为分卷子目录与纯中文命名
        let chapters_dir = book.0.join("QM").join("chapters");
        fs::remove_dir_all(&chapters_dir).unwrap();
        fs::create_dir_all(chapters_dir.join("vol1")).unwrap();
        fs::create_dir_all(chapters_dir.join("vol2")).unwrap();
        fs::create_dir_all(chapters_dir.join(".hidden")).unwrap();
        fs::create_dir_all(chapters_dir.join("d1/d2/d3/d4")).unwrap();
        fs::write(chapters_dir.join("vol1/第三章.md"), "卷一第三章正文").unwrap();
        fs::write(chapters_dir.join("vol1/第一章.md"), "卷一第一章正文").unwrap();
        fs::write(chapters_dir.join("vol2/vol2-ch002.md"), "卷二第二章正文").unwrap();
        fs::write(chapters_dir.join(".hidden/第九章.md"), "隐藏目录应跳过").unwrap();
        fs::write(
            chapters_dir.join("d1/d2/d3/d4/ch-999.md"),
            "超过深度3应跳过",
        )
        .unwrap();

        // 1) 状态摘要统计分卷目录内的 3 个正式章（排除隐藏目录与深度 > 3）
        let st = try_native_direct_read(Some(&root), &StateQuery::new("project-state"))
            .expect("handled")
            .expect("ok");
        assert_eq!(st["formalChapterCount"], 3);

        // 2) 按章节号直读纯中文与分卷章节（序号 1 -> 第一章，2 -> vol2-ch002，3 -> 第三章）
        let ch1 = try_native_direct_read(
            Some(&root),
            &StateQuery::new("chapter-read").with_params(json!({ "chapterNumber": 1 })),
        )
        .expect("handled")
        .expect("ch1 ok");
        assert_eq!(ch1["name"], "第一章.md");
        assert!(ch1["content"].as_str().unwrap().contains("卷一第一章正文"));

        let ch2 = try_native_direct_read(
            Some(&root),
            &StateQuery::new("chapter-read").with_params(json!({ "chapterNumber": 2 })),
        )
        .expect("handled")
        .expect("ch2 ok");
        assert_eq!(ch2["name"], "vol2-ch002.md");
        assert!(ch2["path"]
            .as_str()
            .unwrap()
            .ends_with("QM/chapters/vol2/vol2-ch002.md"));

        // 3) TrustedWorkspacesStore 白名单强制校验：未登记拒绝、登记后放行
        let store = TrustedWorkspacesStore::in_memory_with_protected_dirs(Vec::new());
        let rejected = try_native_direct_read_with_trusted(
            Some(&root),
            &StateQuery::new("project-state"),
            Some(&store),
        )
        .expect("handled")
        .expect_err("untrusted workspace must be rejected");
        assert!(
            rejected.contains("受信任工作区"),
            "unexpected err: {rejected}"
        );

        store.add_root(&root).expect("trust temp workspace");
        let allowed = try_native_direct_read_with_trusted(
            Some(&root),
            &StateQuery::new("project-state"),
            Some(&store),
        )
        .expect("handled")
        .expect("trusted workspace must succeed");
        assert_eq!(allowed["formalChapterCount"], 3);
    }
}
