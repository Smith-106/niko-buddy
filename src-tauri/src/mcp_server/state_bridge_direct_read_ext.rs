// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

//! WebView2 休眠/节流时的扩展原生直读降级实现（Issue #99 / #103 / #114）：
//! - `draft-list` / `draft_list`
//! - `draft-read` / `draft_read`
//! - `outline-read` / `outline_read`（同时兼容 `volume` 与 `volumeNumber`）
//! - `knowledge-list` / `knowledge_list`
//! - `knowledge-read` / `knowledge_read`（`QM/` 优先、透明兼容 `wiki/`）

use std::fs;
use std::path::{Path, PathBuf};
use std::time::UNIX_EPOCH;

use serde_json::{json, Value};
use sha2::{Digest, Sha256};

use crate::mcp_server::state_bridge::StateQuery;

use super::{
    collect_md_files, inspect_contained, read_contained_utf8, VerifiedRoot, DEFAULT_CHAPTER_LIMIT,
    MAX_CHAPTER_LIMIT, MAX_DIRECT_READ_BYTES, MAX_KB_SCAN_FILES,
};

const MAX_DRAFT_ID_LEN: usize = 128;
const DEFAULT_KB_LIST_LIMIT: usize = 80;
const MAX_KB_LIST_LIMIT: usize = 200;
const DEFAULT_KB_READ_CHARS: usize = 8_000;
const MIN_KB_READ_CHARS: usize = 200;
const MAX_KB_READ_CHARS: usize = 30_000;
const MAX_INDEX_SUMMARY_CHARS: usize = 4_000;
const DEFAULT_OUTLINE_LIMIT: usize = 20;
const MAX_OUTLINE_LIMIT: usize = 200;

struct ParsedDraftFile {
    id: String,
    chapter_name: String,
    status: String,
    created_at: u64,
    partial: bool,
    adoption_gate: Option<String>,
    source_conversation_id: Option<String>,
    source_message_id: Option<String>,
    parent_draft_id: Option<String>,
    revision_round: u64,
    body: String,
}

fn is_valid_draft_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= MAX_DRAFT_ID_LEN
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

fn unquote_yaml_scalar(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.len() >= 2
        && ((trimmed.starts_with('"') && trimmed.ends_with('"'))
            || (trimmed.starts_with('\'') && trimmed.ends_with('\'')))
    {
        if trimmed.starts_with('"') {
            if let Ok(s) = serde_json::from_str::<String>(trimmed) {
                return s;
            }
        }
        return trimmed[1..trimmed.len() - 1].to_string();
    }
    trimmed.to_string()
}

fn split_frontmatter(raw: &str) -> (Vec<(String, String)>, String) {
    let normalized = raw.replace("\r\n", "\n");
    let Some(rest) = normalized.strip_prefix("---\n") else {
        return (Vec::new(), raw.to_string());
    };
    let Some(end_idx) = rest.find("\n---") else {
        return (Vec::new(), raw.to_string());
    };
    let fm_block = &rest[..end_idx];
    let after = &rest[end_idx + 4..];
    let body = after
        .strip_prefix("\n\n")
        .or_else(|| after.strip_prefix('\n'))
        .unwrap_or(after)
        .to_string();
    let mut pairs = Vec::new();
    for line in fm_block.lines() {
        if let Some((k, v)) = line.split_once(':') {
            let key = k.trim().to_string();
            let val = unquote_yaml_scalar(v);
            if !key.is_empty() {
                pairs.push((key, val));
            }
        }
    }
    (pairs, body)
}

fn parse_first_u64(text: &str) -> Option<u64> {
    let start = text.bytes().position(|b| b.is_ascii_digit())?;
    let len = text.as_bytes()[start..]
        .iter()
        .take_while(|b| b.is_ascii_digit())
        .count();
    text[start..start + len].parse::<u64>().ok()
}

fn parse_draft_file(stem: &str, raw: &str, mtime_ms: u64) -> ParsedDraftFile {
    let (fm, body) = split_frontmatter(raw);
    let get = |key: &str| -> Option<String> {
        fm.iter()
            .find(|(k, _)| k == key)
            .map(|(_, v)| v.clone())
            .filter(|v| !v.is_empty())
    };
    let id = get("draft_id").unwrap_or_else(|| stem.to_string());
    let chapter_name = get("chapter_name").unwrap_or_else(|| id.clone());
    let status = get("status").unwrap_or_else(|| "draft".to_string());
    let created_at = get("created_at")
        .and_then(|v| v.parse::<u64>().ok())
        .unwrap_or(mtime_ms);
    let partial = get("partial").is_some_and(|v| v.eq_ignore_ascii_case("true"));
    let adoption_gate = get("adoption_gate");
    let revision_round = get("revision_round")
        .and_then(|v| v.parse::<u64>().ok())
        .unwrap_or(0);
    ParsedDraftFile {
        id,
        chapter_name,
        status,
        created_at,
        partial,
        adoption_gate,
        source_conversation_id: get("source_conversation_id"),
        source_message_id: get("source_message_id"),
        parent_draft_id: get("parent_draft_id"),
        revision_round,
        body,
    }
}

fn summarize_draft_meta(root: &VerifiedRoot, d: &ParsedDraftFile) -> Value {
    let gate_status = if d.partial {
        "partial"
    } else {
        d.adoption_gate.as_deref().unwrap_or("unassessed")
    };
    let needs_gate_review = gate_status != "passed";
    json!({
        "draftId": d.id,
        "chapterName": d.chapter_name,
        "chapterNumber": parse_first_u64(&d.chapter_name),
        "status": d.status,
        "createdAt": d.created_at,
        "chars": d.body.chars().count(),
        "partial": d.partial,
        "adoptionGated": true,
        "gateStatus": gate_status,
        "needsGateReview": needs_gate_review,
        "sourceConversationId": d.source_conversation_id,
        "sourceMessageId": d.source_message_id,
        "parentDraftId": d.parent_draft_id,
        "revisionRound": d.revision_round,
        "path": format!("{}/.qm-drafts/{}.md", root.normalized_path, d.id),
    })
}

fn load_all_drafts(root: &VerifiedRoot) -> Result<Vec<ParsedDraftFile>, String> {
    let dir = root.canon_root.join(".qm-drafts");
    let Some((meta, canon_dir)) = inspect_contained(root, &dir, true, true)? else {
        return Ok(Vec::new());
    };
    if !meta.is_dir() {
        return Ok(Vec::new());
    }
    let rd = fs::read_dir(&canon_dir)
        .map_err(|e| format!("读取草稿目录失败 '{}': {e}", canon_dir.display()))?;
    let mut drafts = Vec::new();
    for entry in rd.flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        if name.starts_with('.') || !name.to_ascii_lowercase().ends_with(".md") {
            continue;
        }
        let stem = name.strip_suffix(".md").unwrap_or(&name);
        if !is_valid_draft_id(stem) {
            continue;
        }
        let Some((fmeta, canon_file)) = inspect_contained(root, &entry.path(), false, false)?
        else {
            continue;
        };
        if !fmeta.is_file() {
            continue;
        }
        let Ok(Some(raw)) = read_contained_utf8(root, &canon_file, MAX_DIRECT_READ_BYTES) else {
            continue;
        };
        let mtime_ms = fmeta
            .modified()
            .ok()
            .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
            .map(|d| d.as_millis() as u64)
            .unwrap_or(0);
        drafts.push(parse_draft_file(stem, &raw, mtime_ms));
    }
    drafts.sort_by(|a, b| {
        b.created_at
            .cmp(&a.created_at)
            .then_with(|| b.id.cmp(&a.id))
    });
    Ok(drafts)
}

pub(super) fn direct_draft_list(root: &VerifiedRoot) -> Result<Value, String> {
    let drafts = load_all_drafts(root)?;
    let items: Vec<Value> = drafts
        .iter()
        .map(|d| summarize_draft_meta(root, d))
        .collect();
    Ok(json!({
        "fallback": "rust_native_direct_read",
        "projectPath": root.normalized_path,
        "total": items.len(),
        "drafts": items,
    }))
}

pub(super) fn direct_draft_read(root: &VerifiedRoot, query: &StateQuery) -> Result<Value, String> {
    let params = query.params.as_ref().and_then(Value::as_object);
    let raw_id = params
        .and_then(|p| p.get("draftId"))
        .and_then(Value::as_str)
        .or(query.path.as_deref())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "draft-read 需要 params.draftId".to_string())?;
    if !is_valid_draft_id(raw_id) {
        return Err(format!(
            "非法 draftId（仅允许 1-128 位字母、数字、下划线或连字符）：{raw_id}"
        ));
    }
    let offset = params
        .and_then(|p| p.get("offset"))
        .and_then(Value::as_u64)
        .or(query.offset)
        .unwrap_or(0);
    let limit = params
        .and_then(|p| p.get("limit"))
        .and_then(Value::as_u64)
        .or(query.limit)
        .unwrap_or(DEFAULT_CHAPTER_LIMIT)
        .clamp(1, MAX_CHAPTER_LIMIT);

    let drafts = load_all_drafts(root)?;
    let matched = drafts
        .iter()
        .find(|d| d.id == raw_id)
        .ok_or_else(|| format!("找不到草稿：{raw_id}"))?;

    let mut hasher = Sha256::new();
    hasher.update(matched.body.as_bytes());
    let body_sha256 = format!("{:x}", hasher.finalize());

    let lines: Vec<&str> = matched
        .body
        .split('\n')
        .map(|l| l.strip_suffix('\r').unwrap_or(l))
        .collect();
    let total_lines = lines.len();
    let start = usize::try_from(offset)
        .unwrap_or(usize::MAX)
        .min(total_lines);
    let end = total_lines.min(start.saturating_add(usize::try_from(limit).unwrap_or(usize::MAX)));

    let mut out = summarize_draft_meta(root, matched);
    if let Some(obj) = out.as_object_mut() {
        obj.insert("fallback".into(), json!("rust_native_direct_read"));
        obj.insert("projectPath".into(), json!(root.normalized_path));
        obj.insert("bodySha256".into(), json!(body_sha256));
        obj.insert("offset".into(), json!(offset));
        obj.insert("limit".into(), json!(limit));
        obj.insert("totalLines".into(), json!(total_lines));
        obj.insert("truncated".into(), json!(end < total_lines));
        obj.insert("content".into(), json!(lines[start..end].join("\n")));
    }
    Ok(out)
}

// ── outline-read ─────────────────────────────────────────────────────────────

fn find_outlines_dir(root: &VerifiedRoot) -> Result<Option<(PathBuf, String)>, String> {
    for rel in ["QM/outlines", "wiki/outlines"] {
        let dir = root.canon_root.join(rel);
        if let Some((meta, canon)) = inspect_contained(root, &dir, true, true)? {
            if meta.is_dir() {
                return Ok(Some((canon, rel.to_string())));
            }
        }
    }
    Ok(None)
}

fn slice_chars(text: &str, offset: usize, limit: usize) -> (String, usize, bool) {
    let chars: Vec<char> = text.chars().collect();
    let total = chars.len();
    let start = offset.min(total);
    let end = total.min(start.saturating_add(limit));
    (chars[start..end].iter().collect(), total, end < total)
}

fn direct_outline_read_file(
    root: &VerifiedRoot,
    outlines_dir: &Path,
    rel_dir: &str,
    fname: &str,
    params: Option<&serde_json::Map<String, Value>>,
    offset: usize,
) -> Result<Value, String> {
    if fname.contains(['/', '\\', ':'])
        || fname.contains("..")
        || !fname.to_ascii_lowercase().ends_with(".md")
        || fname.chars().any(char::is_control)
    {
        return Err(format!("outline-read 的 filename 非法：{fname}"));
    }
    let target = outlines_dir.join(fname);
    let content = read_contained_utf8(root, &target, MAX_DIRECT_READ_BYTES)?
        .ok_or_else(|| format!("找不到大纲文件：{rel_dir}/{fname}"))?;
    let char_limit = params
        .and_then(|p| p.get("limit"))
        .and_then(Value::as_u64)
        .map(|n| (n as usize).clamp(MIN_KB_READ_CHARS, MAX_KB_READ_CHARS))
        .unwrap_or(DEFAULT_KB_READ_CHARS);
    let (sliced, total_chars, truncated) = slice_chars(&content, offset, char_limit);
    Ok(json!({
        "fallback": "rust_native_direct_read",
        "projectPath": root.normalized_path,
        "mode": "file",
        "filename": fname,
        "path": format!("{}/{rel_dir}/{fname}", root.normalized_path),
        "offset": offset,
        "limit": char_limit,
        "totalChars": total_chars,
        "truncated": truncated,
        "content": sliced,
    }))
}

fn outline_matches_filters(
    name: &str,
    text: &str,
    volume_num: Option<u64>,
    chapter_num: Option<u64>,
    window: u64,
) -> bool {
    if let Some(vol) = volume_num {
        let vol_zh = format!("第{vol}卷");
        let vol_en = format!("vol-{vol}");
        let vol_en2 = format!("volume-{vol}");
        let lower_name = name.to_ascii_lowercase();
        if !name.contains(&vol_zh)
            && !lower_name.contains(&vol_en)
            && !lower_name.contains(&vol_en2)
            && !text.contains(&vol_zh)
        {
            return false;
        }
    }
    if let Some(ch) = chapter_num {
        let lo = ch.saturating_sub(window);
        let hi = ch.saturating_add(window);
        let name_ch_num = name
            .split(|c: char| !c.is_ascii_digit())
            .filter(|s| !s.is_empty())
            .filter_map(|s| s.parse::<u64>().ok())
            .find(|n| *n >= 1);
        let hits_window = (lo..=hi).any(|n| {
            text.contains(&format!("第{n}章"))
                || text.contains(&format!("chapter-{n}"))
                || name_ch_num == Some(n)
        });
        if !hits_window {
            return false;
        }
    }
    true
}

fn collect_matching_outlines(
    root: &VerifiedRoot,
    outlines_dir: &Path,
    rel_dir: &str,
    volume_num: Option<u64>,
    chapter_num: Option<u64>,
    window: u64,
    summary_only: bool,
) -> Vec<Value> {
    let mut files = Vec::new();
    let mut remaining = MAX_KB_SCAN_FILES;
    collect_md_files(root, outlines_dir, rel_dir, 0, &mut remaining, &mut files);

    let mut matched_entries = Vec::new();
    for (rel_path, disk_path) in files {
        let name = Path::new(&rel_path)
            .file_name()
            .map(|s| s.to_string_lossy().into_owned())
            .unwrap_or_default();
        if name.to_ascii_lowercase().ends_with(".bak.md") {
            continue;
        }
        let Ok(Some(text)) = read_contained_utf8(root, &disk_path, MAX_DIRECT_READ_BYTES) else {
            continue;
        };
        if !outline_matches_filters(&name, &text, volume_num, chapter_num, window) {
            continue;
        }
        let preview: String = text
            .chars()
            .take(if summary_only { 240 } else { 2_000 })
            .collect();
        matched_entries.push(json!({
            "filename": name,
            "relativePath": rel_path,
            "chars": text.chars().count(),
            "content": if summary_only { Value::Null } else { json!(preview) },
            "summary": text.chars().take(240).collect::<String>(),
        }));
    }
    matched_entries
}

pub(super) fn direct_outline_read(
    root: &VerifiedRoot,
    query: &StateQuery,
) -> Result<Value, String> {
    let params = query.params.as_ref().and_then(Value::as_object);
    let filename = params
        .and_then(|p| p.get("filename"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let chapter_num = params
        .and_then(|p| p.get("chapterNumber").or_else(|| p.get("chapter")))
        .and_then(Value::as_u64);
    let volume_num = params
        .and_then(|p| p.get("volume").or_else(|| p.get("volumeNumber")))
        .and_then(Value::as_u64);
    let window = params
        .and_then(|p| p.get("window"))
        .and_then(Value::as_u64)
        .unwrap_or(0);
    let summary_only = params
        .and_then(|p| p.get("includeSummaryOnly"))
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let offset = params
        .and_then(|p| p.get("offset"))
        .and_then(Value::as_u64)
        .or(query.offset)
        .unwrap_or(0) as usize;

    let Some((outlines_dir, rel_dir)) = find_outlines_dir(root)? else {
        return Ok(json!({
            "fallback": "rust_native_direct_read",
            "projectPath": root.normalized_path,
            "mode": if filename.is_some() { "file" } else { "overview" },
            "total": 0,
            "outlines": [],
        }));
    };

    if let Some(fname) = filename {
        return direct_outline_read_file(root, &outlines_dir, &rel_dir, fname, params, offset);
    }

    let matched_entries = collect_matching_outlines(
        root,
        &outlines_dir,
        &rel_dir,
        volume_num,
        chapter_num,
        window,
        summary_only,
    );

    let entry_limit = params
        .and_then(|p| p.get("limit"))
        .and_then(Value::as_u64)
        .map(|n| (n as usize).clamp(1, MAX_OUTLINE_LIMIT))
        .unwrap_or(DEFAULT_OUTLINE_LIMIT);
    let total = matched_entries.len();
    let start = offset.min(total);
    let end = total.min(start.saturating_add(entry_limit));
    let sliced: Vec<Value> = matched_entries
        .into_iter()
        .skip(start)
        .take(end - start)
        .collect();

    Ok(json!({
        "fallback": "rust_native_direct_read",
        "projectPath": root.normalized_path,
        "mode": if volume_num.is_some() { "volume" } else if chapter_num.is_some() { "chapter_window" } else { "overview" },
        "volume": volume_num,
        "chapterNumber": chapter_num,
        "offset": start,
        "limit": entry_limit,
        "total": total,
        "truncated": end < total,
        "outlines": sliced,
    }))
}

// ── knowledge-list & knowledge-read ──────────────────────────────────────────

fn validate_kb_relative_path(raw: &str, allow_dir_prefix: bool) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.chars().any(char::is_control) {
        return Err("知识库路径不能为空或含控制字符".to_string());
    }
    if trimmed.starts_with('/') || trimmed.starts_with('\\') {
        return Err(format!("禁止绝对路径：{trimmed}"));
    }
    let normalized = trimmed
        .replace('\\', "/")
        .trim_start_matches("./")
        .to_string();
    let normalized = if allow_dir_prefix {
        normalized.trim_end_matches('/').to_string()
    } else {
        normalized
    };
    let bytes = normalized.as_bytes();
    if bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' {
        return Err(format!("禁止盘符路径：{trimmed}"));
    }
    for seg in normalized.split('/') {
        if seg.is_empty()
            || seg == "."
            || seg == ".."
            || seg
                .trim_end_matches(['.', ' '])
                .eq_ignore_ascii_case(".git")
        {
            return Err(format!("包含非法路径段：{seg}"));
        }
    }
    let allowed = if allow_dir_prefix {
        normalized == "QM"
            || normalized.starts_with("QM/")
            || normalized == "wiki"
            || normalized.starts_with("wiki/")
            || normalized == "sources"
            || normalized.starts_with("sources/")
            || normalized == "purpose.md"
    } else {
        normalized.starts_with("QM/")
            || normalized.starts_with("wiki/")
            || normalized.starts_with("sources/")
            || normalized == "purpose.md"
    };
    if !allowed {
        return Err(format!(
            "仅允许访问 QM/、wiki/、sources/ 或 purpose.md：{normalized}"
        ));
    }
    Ok(normalized)
}

fn infer_kb_section(rel_path: &str) -> String {
    if rel_path == "purpose.md" {
        return "purpose".to_string();
    }
    let mut parts = rel_path.split('/');
    let first = parts.next().unwrap_or("");
    let second = parts.next().unwrap_or("");
    if (first == "QM" || first == "wiki") && !second.is_empty() && !second.ends_with(".md") {
        return second.to_string();
    }
    first.to_string()
}

pub(super) fn direct_knowledge_list(
    root: &VerifiedRoot,
    query: &StateQuery,
) -> Result<Value, String> {
    let params = query.params.as_ref().and_then(Value::as_object);
    let prefix = match params
        .and_then(|p| p.get("pathPrefix"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        Some(raw) => Some(validate_kb_relative_path(raw, true)?),
        None => None,
    };
    let include_index = params
        .and_then(|p| p.get("includeIndexSummary"))
        .and_then(Value::as_bool)
        .unwrap_or(true);
    let limit = params
        .and_then(|p| p.get("limit"))
        .and_then(Value::as_u64)
        .map(|n| (n as usize).clamp(1, MAX_KB_LIST_LIMIT))
        .unwrap_or(DEFAULT_KB_LIST_LIMIT);

    let mut files: Vec<(String, PathBuf)> = Vec::new();
    let mut remaining = MAX_KB_SCAN_FILES;
    let mut kb_root_used: Option<&str> = None;
    for candidate in ["QM", "wiki"] {
        let dir = root.canon_root.join(candidate);
        if let Ok(Some((meta, canon))) = inspect_contained(root, &dir, true, true) {
            if meta.is_dir() {
                collect_md_files(root, &canon, candidate, 0, &mut remaining, &mut files);
                kb_root_used = Some(candidate);
                break;
            }
        }
    }
    let sources_dir = root.canon_root.join("sources");
    if let Ok(Some((meta, canon))) = inspect_contained(root, &sources_dir, true, true) {
        if meta.is_dir() {
            collect_md_files(root, &canon, "sources", 0, &mut remaining, &mut files);
        }
    }
    let purpose = root.canon_root.join("purpose.md");
    if let Ok(Some((meta, canon))) = inspect_contained(root, &purpose, true, true) {
        if meta.is_file() {
            files.push(("purpose.md".to_string(), canon));
        }
    }

    let normalized_prefix = prefix.as_deref().map(|p| match kb_root_used {
        Some("QM") if p == "wiki" => "QM".to_string(),
        Some("QM") if p.starts_with("wiki/") => format!("QM/{}", &p["wiki/".len()..]),
        Some("wiki") if p == "QM" => "wiki".to_string(),
        Some("wiki") if p.starts_with("QM/") => format!("wiki/{}", &p["QM/".len()..]),
        _ => p.to_string(),
    });

    let filtered: Vec<(String, PathBuf)> = files
        .into_iter()
        .filter(|(rel, _)| match normalized_prefix.as_deref() {
            None => true,
            Some(p) => rel == p || rel.starts_with(&format!("{p}/")),
        })
        .collect();
    let total_files = filtered.len();
    let items: Vec<Value> = filtered
        .into_iter()
        .take(limit)
        .map(|(rel, disk)| {
            let name = Path::new(&rel)
                .file_name()
                .map(|s| s.to_string_lossy().into_owned())
                .unwrap_or_else(|| rel.clone());
            let mtime_ms = fs::metadata(&disk)
                .ok()
                .and_then(|m| m.modified().ok())
                .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                .map(|d| d.as_millis() as u64)
                .unwrap_or(0);
            json!({
                "relativePath": rel,
                "section": infer_kb_section(&rel),
                "name": name,
                "mtimeMs": mtime_ms,
            })
        })
        .collect();

    let mut index_summary: Option<String> = None;
    if include_index {
        let candidates = match kb_root_used {
            Some("wiki") => ["wiki/index.md", "QM/index.md"],
            _ => ["QM/index.md", "wiki/index.md"],
        };
        for rel in candidates {
            if let Ok(Some(text)) =
                read_contained_utf8(root, &root.canon_root.join(rel), MAX_DIRECT_READ_BYTES)
            {
                index_summary = Some(text.chars().take(MAX_INDEX_SUMMARY_CHARS).collect());
                break;
            }
        }
    }

    let mut out = json!({
        "fallback": "rust_native_direct_read",
        "projectPath": root.normalized_path,
        "totalFiles": total_files,
        "returned": items.len(),
        "truncated": total_files > items.len(),
        "items": items,
    });
    if let Some(summary) = index_summary {
        out["indexSummary"] = json!(summary);
    }
    Ok(out)
}

pub(super) fn direct_knowledge_read(
    root: &VerifiedRoot,
    query: &StateQuery,
) -> Result<Value, String> {
    let params = query.params.as_ref().and_then(Value::as_object);
    let raw_rel = params
        .and_then(|p| p.get("relativePath"))
        .and_then(Value::as_str)
        .or(query.path.as_deref())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "knowledge-read 缺少 relativePath".to_string())?;
    let rel = validate_kb_relative_path(raw_rel, false)?;
    let offset = params
        .and_then(|p| p.get("offset"))
        .and_then(Value::as_u64)
        .or(query.offset)
        .unwrap_or(0) as usize;
    let max_chars = params
        .and_then(|p| p.get("maxChars"))
        .and_then(Value::as_u64)
        .map(|n| (n as usize).clamp(MIN_KB_READ_CHARS, MAX_KB_READ_CHARS))
        .unwrap_or(DEFAULT_KB_READ_CHARS);

    // 优先读请求路径，若为 QM/ ↔ wiki/ 布局差异则透明回退。
    let mut candidates = vec![rel.clone()];
    if let Some(tail) = rel.strip_prefix("wiki/") {
        candidates.push(format!("QM/{tail}"));
    } else if let Some(tail) = rel.strip_prefix("QM/") {
        candidates.push(format!("wiki/{tail}"));
    }

    let mut resolved: Option<(String, String)> = None;
    for cand in candidates {
        let disk = root.canon_root.join(&cand);
        if let Some(content) = read_contained_utf8(root, &disk, MAX_DIRECT_READ_BYTES)? {
            resolved = Some((cand, content));
            break;
        }
    }
    let (actual_rel, content) = resolved.ok_or_else(|| format!("找不到知识库文件：{rel}"))?;
    let (sliced, total_chars, truncated) = slice_chars(&content, offset, max_chars);
    let returned_chars = sliced.chars().count();

    Ok(json!({
        "fallback": "rust_native_direct_read",
        "projectPath": root.normalized_path,
        "relativePath": actual_rel,
        "totalChars": total_chars,
        "offset": offset,
        "returnedChars": returned_chars,
        "truncated": truncated,
        "hasMore": truncated,
        "content": sliced,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::mcp_server::state_bridge_direct_read::VerifiedRoot;

    fn make_root(dir: &Path) -> VerifiedRoot {
        let canon = fs::canonicalize(dir).expect("canonicalize tempdir");
        VerifiedRoot {
            normalized_path: canon.to_string_lossy().replace('\\', "/"),
            canon_root: canon,
            enforce_fs_scope: false,
        }
    }

    #[test]
    fn validate_kb_relative_path_rejects_traversal_and_unsafe_paths() {
        for bad in [
            "",
            "QM/a\0b.md",
            "/etc/passwd",
            "\\windows\\system32",
            "C:/secret.md",
            "QM/../.novel/status.json",
            "QM/.git/config",
            "notes/outside.md",
        ] {
            assert!(
                validate_kb_relative_path(bad, false).is_err(),
                "expected reject for {bad:?}"
            );
        }
        assert_eq!(
            validate_kb_relative_path("QM\\characters\\lin.md", false).unwrap(),
            "QM/characters/lin.md"
        );
        assert_eq!(validate_kb_relative_path("wiki/", true).unwrap(), "wiki");
        assert!(validate_kb_relative_path("wiki", false).is_err());
        assert_eq!(
            validate_kb_relative_path("purpose.md", false).unwrap(),
            "purpose.md"
        );
    }

    #[test]
    fn direct_draft_outline_and_knowledge_reads_work_on_tempdir() {
        let tmp = tempfile::tempdir().expect("tempdir");
        fs::create_dir_all(tmp.path().join(".qm-drafts")).unwrap();
        fs::write(
            tmp.path().join(".qm-drafts/draft_01.md"),
            "---\ndraft_id: draft_01\nchapter_name: 第1章 雨夜\nstatus: ready\nadoption_gate: passed\ncreated_at: 1000\n---\n\n雨落在屋檐上。",
        )
        .unwrap();
        fs::create_dir_all(tmp.path().join("QM/outlines")).unwrap();
        fs::write(
            tmp.path().join("QM/outlines/vol1.md"),
            "# 第1卷\n第1章：初见与伏笔。",
        )
        .unwrap();
        fs::create_dir_all(tmp.path().join("QM/characters")).unwrap();
        fs::write(tmp.path().join("QM/index.md"), "# 索引\n林舟").unwrap();
        fs::write(tmp.path().join("QM/characters/lin.md"), "林舟是调查员。").unwrap();

        let root = make_root(tmp.path());

        let drafts = direct_draft_list(&root).expect("draft list");
        assert_eq!(drafts["total"], 1);
        assert_eq!(drafts["drafts"][0]["draftId"], "draft_01");
        assert_eq!(drafts["drafts"][0]["needsGateReview"], false);

        let mut dr_q = StateQuery::new("draft-read");
        dr_q.params = Some(json!({ "draftId": "draft_01" }));
        let draft_doc = direct_draft_read(&root, &dr_q).expect("draft read");
        assert!(draft_doc["content"]
            .as_str()
            .unwrap()
            .contains("雨落在屋檐上"));

        let mut bad_dr_q = StateQuery::new("draft-read");
        bad_dr_q.params = Some(json!({ "draftId": "../evil" }));
        assert!(direct_draft_read(&root, &bad_dr_q).is_err());

        let mut ol_q = StateQuery::new("outline-read");
        ol_q.params = Some(json!({ "chapterNumber": 1 }));
        let outlines = direct_outline_read(&root, &ol_q).expect("outline read");
        assert_eq!(outlines["total"], 1);

        let mut kb_list_q = StateQuery::new("knowledge-list");
        kb_list_q.params = Some(json!({ "pathPrefix": "wiki/characters" }));
        let kb_list = direct_knowledge_list(&root, &kb_list_q).expect("kb list");
        assert_eq!(kb_list["totalFiles"], 1);
        assert!(kb_list["indexSummary"].as_str().unwrap().contains("林舟"));

        // QM/ <-> wiki/ 透明回退验证。
        let mut kb_read_q = StateQuery::new("knowledge-read");
        kb_read_q.params = Some(json!({ "relativePath": "wiki/characters/lin.md" }));
        let kb_doc = direct_knowledge_read(&root, &kb_read_q).expect("kb read fallback");
        assert_eq!(kb_doc["relativePath"], "QM/characters/lin.md");
        assert!(kb_doc["content"].as_str().unwrap().contains("调查员"));
    }
}
