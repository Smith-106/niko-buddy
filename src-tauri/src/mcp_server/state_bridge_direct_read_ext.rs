// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

//! WebView2 休眠/节流时的扩展原生直读降级实现（Issue #99 / #103 / #114）：
//! - `draft-list` / `draft_list`
//! - `draft-read` / `draft_read`
//! - `outline-read` / `outline_read`（同时兼容 `volume` 与 `volumeNumber`）
//! - `knowledge-list` / `knowledge_list`
//! - `knowledge-read` / `knowledge_read`（`QM/` 优先、透明兼容 `wiki/`）

use std::fs;
use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::time::UNIX_EPOCH;

use serde_json::{json, Value};
use sha2::{Digest, Sha256};

use crate::mcp_server::state_bridge::StateQuery;

use super::{
    collect_md_files, extract_chapter_number, inspect_contained, read_contained_utf8, VerifiedRoot,
    DEFAULT_CHAPTER_LIMIT, MAX_CHAPTER_LIMIT, MAX_DIRECT_READ_BYTES, MAX_KB_SCAN_FILES,
};

const MAX_DRAFT_ID_LEN: usize = 128;
const MAX_FRONTMATTER_BYTES: usize = 64 * 1024;
const DRAFT_LIST_ALLOWED_STATUSES: &[&str] = &["draft", "confirming", "saving", "saved", "failed"];
const DRAFT_LIST_MAX_LIMIT: usize = 200;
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
    canon_file: Option<PathBuf>,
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

fn is_frontmatter_delimiter_line(line: &str) -> bool {
    let without_cr = line.strip_suffix('\r').unwrap_or(line);
    without_cr.trim_end_matches([' ', '\t']) == "---"
}

fn parse_frontmatter_pairs(fm_block: &str) -> Vec<(String, String)> {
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
    pairs
}

fn split_frontmatter(raw: &str) -> (Vec<(String, String)>, String) {
    let stripped = raw.strip_prefix('\u{FEFF}').unwrap_or(raw);
    let normalized = stripped.replace("\r\n", "\n");
    let Some(first_nl) = normalized.find('\n') else {
        return (Vec::new(), stripped.to_string());
    };
    let first_line = &normalized[..first_nl];
    if !is_frontmatter_delimiter_line(first_line) {
        return (Vec::new(), stripped.to_string());
    }
    let rest = &normalized[first_nl + 1..];
    let mut offset = 0usize;
    let mut closing_span: Option<(usize, usize)> = None;
    for segment in rest.split_inclusive('\n') {
        let line = segment.strip_suffix('\n').unwrap_or(segment);
        if is_frontmatter_delimiter_line(line) {
            closing_span = Some((offset, offset + segment.len()));
            break;
        }
        offset += segment.len();
    }
    let Some((fm_end, after_idx)) = closing_span else {
        return (Vec::new(), stripped.to_string());
    };
    let fm_block = &rest[..fm_end];
    let after = &rest[after_idx..];
    let body = after.strip_prefix('\n').unwrap_or(after).to_string();
    (parse_frontmatter_pairs(fm_block), body)
}

fn read_frontmatter_pairs_only(canon_file: &Path) -> Result<Vec<(String, String)>, String> {
    let file = fs::File::open(canon_file)
        .map_err(|e| format!("打开草稿文件失败 '{}': {e}", canon_file.display()))?;
    let mut reader = BufReader::new(file);
    let mut first_line = String::new();
    let n = reader
        .read_line(&mut first_line)
        .map_err(|e| format!("读取草稿头失败 '{}': {e}", canon_file.display()))?;
    if n == 0 {
        return Ok(Vec::new());
    }
    let clean_first = first_line
        .strip_prefix('\u{FEFF}')
        .unwrap_or(&first_line)
        .strip_suffix('\n')
        .unwrap_or(&first_line);
    if !is_frontmatter_delimiter_line(clean_first) {
        return Ok(Vec::new());
    }
    let mut fm_block = String::new();
    let mut total_bytes = n;
    let mut line_buf = String::new();
    loop {
        line_buf.clear();
        let read_bytes = reader
            .read_line(&mut line_buf)
            .map_err(|e| format!("读取草稿头失败 '{}': {e}", canon_file.display()))?;
        if read_bytes == 0 {
            return Ok(Vec::new());
        }
        total_bytes = total_bytes.saturating_add(read_bytes);
        if total_bytes > MAX_FRONTMATTER_BYTES {
            return Ok(Vec::new());
        }
        let trimmed_nl = line_buf.strip_suffix('\n').unwrap_or(&line_buf);
        if is_frontmatter_delimiter_line(trimmed_nl) {
            return Ok(parse_frontmatter_pairs(&fm_block));
        }
        fm_block.push_str(&line_buf);
    }
}

fn build_draft_from_frontmatter(
    stem: &str,
    fm: &[(String, String)],
    body: String,
    mtime_ms: u64,
    canon_file: Option<PathBuf>,
) -> ParsedDraftFile {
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
        canon_file,
    }
}

fn parse_draft_file(
    stem: &str,
    raw: &str,
    mtime_ms: u64,
    canon_file: Option<PathBuf>,
) -> ParsedDraftFile {
    let (fm, body) = split_frontmatter(raw);
    build_draft_from_frontmatter(stem, &fm, body, mtime_ms, canon_file)
}

fn extract_draft_chapter_number(chapter_name: &str) -> Option<u64> {
    extract_chapter_number(chapter_name).and_then(|n| u64::try_from(n).ok())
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
        "chapterNumber": extract_draft_chapter_number(&d.chapter_name),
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

fn load_draft_metas(root: &VerifiedRoot) -> Result<Vec<ParsedDraftFile>, String> {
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
        if !fmeta.is_file() || fmeta.len() > MAX_DIRECT_READ_BYTES {
            continue;
        }
        let Ok(fm) = read_frontmatter_pairs_only(&canon_file) else {
            continue;
        };
        let mtime_ms = fmeta
            .modified()
            .ok()
            .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
            .map(|d| d.as_millis() as u64)
            .unwrap_or(0);
        drafts.push(build_draft_from_frontmatter(
            stem,
            &fm,
            String::new(),
            mtime_ms,
            Some(canon_file),
        ));
    }
    drafts.sort_by(|a, b| {
        b.created_at
            .cmp(&a.created_at)
            .then_with(|| b.id.cmp(&a.id))
    });
    Ok(drafts)
}

struct DraftListQueryParams {
    status: Option<String>,
    chapter_number: Option<u64>,
    limit: Option<usize>,
    offset: usize,
    include_body: bool,
}

fn parse_draft_list_query_params(query: &StateQuery) -> Result<DraftListQueryParams, String> {
    let params = query.params.as_ref().and_then(Value::as_object);
    let status = match params.and_then(|p| p.get("status")) {
        None => None,
        Some(v) => {
            let s = v.as_str().ok_or_else(|| {
                "draft-list 的 status 只接受 draft | confirming | saving | saved | failed"
                    .to_string()
            })?;
            if !DRAFT_LIST_ALLOWED_STATUSES.contains(&s) {
                return Err(
                    "draft-list 的 status 只接受 draft | confirming | saving | saved | failed"
                        .to_string(),
                );
            }
            Some(s.to_string())
        }
    };
    let chapter_number = match params.and_then(|p| p.get("chapterNumber")) {
        None => None,
        Some(v) => {
            let n = v
                .as_u64()
                .filter(|&n| n >= 1)
                .ok_or_else(|| "draft-list 的 chapterNumber 必须是 >= 1 的整数".to_string())?;
            Some(n)
        }
    };
    let limit = match params.and_then(|p| p.get("limit")) {
        Some(v) => {
            let n = v
                .as_u64()
                .filter(|&n| (1..=DRAFT_LIST_MAX_LIMIT as u64).contains(&n))
                .ok_or_else(|| "draft-list 的 limit 必须是 1..=200 的整数".to_string())?;
            Some(n as usize)
        }
        None => query
            .limit
            .map(|n| (n as usize).clamp(1, DRAFT_LIST_MAX_LIMIT)),
    };
    let offset = match params.and_then(|p| p.get("offset")) {
        Some(v) => {
            let n = v
                .as_u64()
                .ok_or_else(|| "draft-list 的 offset 必须是 >= 0 的整数".to_string())?;
            usize::try_from(n).unwrap_or(usize::MAX)
        }
        None => usize::try_from(query.offset.unwrap_or(0)).unwrap_or(usize::MAX),
    };
    let include_body = match params.and_then(|p| p.get("includeBody")) {
        None => false,
        Some(v) => v
            .as_bool()
            .ok_or_else(|| "draft-list 的 includeBody 必须是布尔值".to_string())?,
    };
    Ok(DraftListQueryParams {
        status,
        chapter_number,
        limit,
        offset,
        include_body,
    })
}

pub(super) fn direct_draft_list(root: &VerifiedRoot, query: &StateQuery) -> Result<Value, String> {
    let parsed = parse_draft_list_query_params(query)?;
    let metas = load_draft_metas(root)?;
    let filtered: Vec<ParsedDraftFile> = metas
        .into_iter()
        .filter(|d| {
            if let Some(ref st) = parsed.status {
                if d.status != *st {
                    return false;
                }
            }
            if let Some(ch) = parsed.chapter_number {
                if extract_draft_chapter_number(&d.chapter_name) != Some(ch) {
                    return false;
                }
            }
            true
        })
        .collect();

    let total = filtered.len();
    let start = parsed.offset.min(total);
    let end = match parsed.limit {
        Some(lim) => total.min(start.saturating_add(lim)),
        None => total,
    };
    let has_more = end < total;
    let has_pagination = parsed.offset > 0 || parsed.limit.is_some();

    let mut items = Vec::with_capacity(end.saturating_sub(start));
    for mut draft in filtered.into_iter().skip(start).take(end - start) {
        if parsed.include_body {
            if let Some(ref canon_file) = draft.canon_file {
                if let Ok(Some(raw)) = read_contained_utf8(root, canon_file, MAX_DIRECT_READ_BYTES)
                {
                    let (_, body) = split_frontmatter(&raw);
                    draft.body = body;
                }
            }
        }
        let mut meta_val = summarize_draft_meta(root, &draft);
        if parsed.include_body {
            if let Some(obj) = meta_val.as_object_mut() {
                obj.insert("content".into(), json!(draft.body));
            }
        }
        items.push(meta_val);
    }

    let mut out = json!({
        "fallback": "rust_native_direct_read",
        "projectPath": root.normalized_path,
        "total": total,
        "includeBody": parsed.include_body,
        "drafts": items,
    });
    if has_pagination {
        if let Some(obj) = out.as_object_mut() {
            obj.insert("offset".into(), json!(parsed.offset));
            if let Some(lim) = parsed.limit {
                obj.insert("limit".into(), json!(lim));
            }
            obj.insert("hasMore".into(), json!(has_more));
        }
    }
    Ok(out)
}

fn load_single_draft_by_id(
    root: &VerifiedRoot,
    raw_id: &str,
) -> Result<Option<ParsedDraftFile>, String> {
    let direct_path = root
        .canon_root
        .join(".qm-drafts")
        .join(format!("{raw_id}.md"));
    if let Some((fmeta, canon_file)) = inspect_contained(root, &direct_path, true, true)? {
        if fmeta.is_file() {
            if let Some(raw) = read_contained_utf8(root, &canon_file, MAX_DIRECT_READ_BYTES)? {
                let mtime_ms = fmeta
                    .modified()
                    .ok()
                    .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                    .map(|d| d.as_millis() as u64)
                    .unwrap_or(0);
                let parsed = parse_draft_file(raw_id, &raw, mtime_ms, Some(canon_file));
                if parsed.id == raw_id {
                    return Ok(Some(parsed));
                }
            }
        }
    }
    // 兜底：若文件名 stem 与 frontmatter draft_id 不同，仅读 frontmatter 定位匹配项后再读正文。
    let metas = load_draft_metas(root)?;
    let Some(matched_meta) = metas.into_iter().find(|d| d.id == raw_id) else {
        return Ok(None);
    };
    let Some(canon_file) = matched_meta.canon_file else {
        return Ok(Some(matched_meta));
    };
    let Some(raw) = read_contained_utf8(root, &canon_file, MAX_DIRECT_READ_BYTES)? else {
        return Ok(None);
    };
    let stem = canon_file
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or(raw_id)
        .to_string();
    Ok(Some(parse_draft_file(
        &stem,
        &raw,
        matched_meta.created_at,
        Some(canon_file),
    )))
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

    let matched =
        load_single_draft_by_id(root, raw_id)?.ok_or_else(|| format!("找不到草稿：{raw_id}"))?;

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

    let mut out = summarize_draft_meta(root, &matched);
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

        let drafts = direct_draft_list(&root, &StateQuery::new("draft-list")).expect("draft list");
        assert_eq!(drafts["total"], 1);
        assert_eq!(drafts["includeBody"], false);
        assert_eq!(drafts["drafts"][0]["draftId"], "draft_01");
        assert_eq!(drafts["drafts"][0]["needsGateReview"], false);
        assert!(drafts["drafts"][0].get("content").is_none());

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

    #[test]
    fn split_frontmatter_handles_bom_crlf_and_ignores_indented_dashes_in_body() {
        let raw = "\u{FEFF}---\r\ndraft_id: d_bom\r\nchapter_name: 第12章\r\nstatus: draft\r\n---\r\n正文第一行\r\n  ---\r\n---not-delimiter\r\n正文尾行";
        let (pairs, body) = split_frontmatter(raw);
        assert_eq!(
            pairs
                .iter()
                .find(|(k, _)| k == "draft_id")
                .map(|(_, v)| v.as_str()),
            Some("d_bom")
        );
        assert_eq!(
            pairs
                .iter()
                .find(|(k, _)| k == "chapter_name")
                .map(|(_, v)| v.as_str()),
            Some("第12章")
        );
        assert!(body.contains("正文第一行"));
        assert!(body.contains("  ---"));
        assert!(body.contains("---not-delimiter"));

        // 未闭合 frontmatter（正文仅含缩进 `  ---`）不误切，整体视作正文
        let unclosed = "---\ndraft_id: d_open\n  ---\n仍不是结束分隔符";
        let (pairs2, body2) = split_frontmatter(unclosed);
        assert!(pairs2.is_empty());
        assert!(body2.contains("仍不是结束分隔符"));
    }

    #[test]
    fn direct_draft_list_supports_filters_pagination_and_include_body_parity() {
        let tmp = tempfile::tempdir().expect("tempdir");
        let drafts_dir = tmp.path().join(".qm-drafts");
        fs::create_dir_all(&drafts_dir).unwrap();
        fs::write(
            drafts_dir.join("d1.md"),
            "\u{FEFF}---\r\ndraft_id: d1\r\nchapter_name: 第十二章 风起\r\nstatus: draft\r\ncreated_at: 3000\r\n---\r\n正文一",
        )
        .unwrap();
        fs::write(
            drafts_dir.join("d2.md"),
            "---\ndraft_id: d2\nchapter_name: 第12章 续写\nstatus: saved\ncreated_at: 2000\n---\n正文二",
        )
        .unwrap();
        fs::write(
            drafts_dir.join("d3.md"),
            "---\ndraft_id: d3\nchapter_name: 第13章 尾声\nstatus: draft\ncreated_at: 1000\n---\n正文三",
        )
        .unwrap();

        let root = make_root(tmp.path());

        // 默认 includeBody=false：不附 content 且 chars=0，无分页字段
        let all = direct_draft_list(&root, &StateQuery::new("draft-list")).expect("default list");
        assert_eq!(all["total"], 3);
        assert_eq!(all["includeBody"], false);
        assert!(all.get("offset").is_none());
        assert!(all.get("hasMore").is_none());
        assert_eq!(all["drafts"][0]["draftId"], "d1");
        assert_eq!(all["drafts"][0]["chars"], 0);
        assert!(all["drafts"][0].get("content").is_none());

        // status + chapterNumber（兼容中文数字“第十二章”）过滤
        let mut filtered_q = StateQuery::new("draft-list");
        filtered_q.params = Some(json!({ "status": "draft", "chapterNumber": 12 }));
        let filtered = direct_draft_list(&root, &filtered_q).expect("filtered list");
        assert_eq!(filtered["total"], 1);
        assert_eq!(filtered["drafts"][0]["draftId"], "d1");

        // 分页 + includeBody=true：仅返回当前页并附真实正文与 chars
        let mut paged_q = StateQuery::new("draft-list");
        paged_q.params = Some(json!({ "offset": 1, "limit": 1, "includeBody": true }));
        let paged = direct_draft_list(&root, &paged_q).expect("paged list");
        assert_eq!(paged["total"], 3);
        assert_eq!(paged["offset"], 1);
        assert_eq!(paged["limit"], 1);
        assert_eq!(paged["hasMore"], true);
        assert_eq!(paged["includeBody"], true);
        assert_eq!(paged["drafts"].as_array().unwrap().len(), 1);
        assert_eq!(paged["drafts"][0]["draftId"], "d2");
        assert_eq!(paged["drafts"][0]["content"], "正文二");
        assert_eq!(paged["drafts"][0]["chars"], 3);

        // 非法参数 fail-closed
        for bad in [
            json!({ "status": "invalid" }),
            json!({ "chapterNumber": 0 }),
            json!({ "limit": 201 }),
            json!({ "offset": -1 }),
            json!({ "includeBody": "yes" }),
        ] {
            let mut q = StateQuery::new("draft-list");
            q.params = Some(bad);
            assert!(direct_draft_list(&root, &q).is_err());
        }
    }
}
