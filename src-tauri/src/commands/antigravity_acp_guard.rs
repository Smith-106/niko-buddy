// Copyright (c) 2026 Niko Buddy Contributors. MIT License.
// SPDX-License-Identifier: MIT

//! Rust-side Draft-first hard guard for ACP `session/request_permission` responses.
//!
//! Mirrors and enforces the frontend `assessPermissionWriteRisk` boundary at the
//! privileged Tauri command boundary (`antigravity_acp_respond_permission`) so that:
//! 1. High-risk writes targeting `.novel/status.json`, `.niko-buddy/`, or formal
//!    manuscript/canon/chapter directories can NEVER be approved with `allow_always`.
//! 2. One-shot approval (`allow_once` or any non-reject option) of a high-risk write
//!    requires an explicit `confirm_high_risk_override = Some(true)` opt-in from the
//!    two-step break-glass confirmation in the UI; otherwise Rust fails closed and
//!    keeps the pending permission intact for safe rejection or cancellation.

use std::collections::HashSet;

use serde_json::Value;

use super::antigravity_acp_types::AcpPendingPermission;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub(crate) enum PermissionHighRiskCategory {
    StatusJson,
    FormalManuscript,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct PermissionWriteRiskAssessment {
    pub is_high_risk: bool,
    pub categories: Vec<PermissionHighRiskCategory>,
    pub matched_paths: Vec<String>,
    pub is_read_only_tool: bool,
    pub destructive_shell_code: Option<&'static str>,
}

const MAX_WALK_DEPTH: usize = 6;
const MAX_CANDIDATE_STRINGS: usize = 64;
const MAX_UNKNOWN_KEY_CANDIDATES: usize = 24;
const MAX_MATCHED_PATHS: usize = 8;

const READ_ONLY_TOOL_KINDS: &[&str] = &["read", "search", "fetch", "think", "list", "glob", "grep"];

const PATH_KEYS: &[&str] = &[
    "path",
    "file",
    "filepath",
    "file_path",
    "target",
    "targetfile",
    "target_file",
    "targetpath",
    "target_path",
    "absolutepath",
    "absolute_path",
    "filename",
    "dest",
    "destination",
    "to",
    "output",
    "outputpath",
    "output_path",
    "new_path",
    "old_path",
    "newpath",
    "oldpath",
    "source",
    "src",
    "uri",
    "files",
    "paths",
    "locations",
];

const COMMAND_KEYS: &[&str] = &[
    "command",
    "commandline",
    "command_line",
    "cmd",
    "script",
    "script_body",
    "shell",
    "args",
    "argv",
    "input",
    "code",
];

const WRITE_VERBS_ASCII: &[&str] = &[
    "write",
    "edit",
    "patch",
    "overwrite",
    "save",
    "create",
    "delete",
    "remove",
    "unlink",
    "mv",
    "move",
    "rename",
    "truncate",
    "append",
    "modify",
    "replace",
    "update",
    "rm",
    "chmod",
    "tee",
];

const WRITE_VERBS_CJK: &[&str] = &["写入", "修改", "编辑", "覆盖", "删除", "重命名", "篡改"];

const SHELL_WRITE_KEYWORDS: &[&str] = &[
    "tee",
    "mv",
    "rm",
    "del",
    "erase",
    "ren",
    "rename",
    "truncate",
    "dd",
    "cp",
    "copy",
    "move",
    "set-content",
    "add-content",
    "out-file",
    "remove-item",
    "move-item",
    "copy-item",
    "new-item",
    "clear-content",
    "sc",
    "ac",
    "ni",
    "clc",
];

fn trim_edge_punctuation(raw: &str) -> &str {
    raw.trim_matches(|c: char| {
        c.is_whitespace()
            || matches!(
                c,
                '"' | '\'' | '`' | '(' | ')' | '<' | '>' | '[' | ']' | ',' | ';'
            )
    })
}

fn contains_ascii_word(haystack_lower: &str, word: &str) -> bool {
    let h = haystack_lower.as_bytes();
    let w = word.as_bytes();
    if w.is_empty() || h.len() < w.len() {
        return false;
    }
    let mut start = 0usize;
    while let Some(pos) = haystack_lower[start..].find(word) {
        let abs = start + pos;
        let end = abs + w.len();
        let left_ok = abs == 0 || !(h[abs - 1].is_ascii_alphanumeric() || h[abs - 1] == b'_');
        let right_ok = end == h.len() || !(h[end].is_ascii_alphanumeric() || h[end] == b'_');
        if left_ok && right_ok {
            return true;
        }
        start = abs + 1;
    }
    false
}

fn has_write_verb_in_title(title: &str) -> bool {
    if WRITE_VERBS_CJK.iter().any(|k| title.contains(k)) {
        return true;
    }
    let lower = title.to_ascii_lowercase();
    WRITE_VERBS_ASCII
        .iter()
        .any(|verb| contains_ascii_word(&lower, verb))
}

fn has_sed_in_place_signal(raw: &str) -> bool {
    super::antigravity_acp_shell_lex::has_sed_in_place_signal_structured(raw)
}

fn has_shell_write_signal(text: &str) -> bool {
    if text.contains('>') {
        return true;
    }
    if super::antigravity_acp_shell_lex::detect_destructive_shell_pattern(text).is_some() {
        return true;
    }
    let lower = text.to_ascii_lowercase();
    if lower.contains("writefile")
        || lower.contains("write_file")
        || lower.contains("writefilesync")
        || lower.contains("appendfilesync")
        || lower.contains("writealltext")
        || lower.contains("write_text")
        || lower.contains("write_bytes")
    {
        return true;
    }
    if has_sed_in_place_signal(text) {
        return true;
    }
    let mut search_from = 0usize;
    while let Some(rel_idx) = lower[search_from..].find("open(") {
        let open_idx = search_from + rel_idx;
        let rest = &lower[open_idx..];
        let close_slice = rest.split(')').next().unwrap_or(rest);
        if close_slice.contains("'w")
            || close_slice.contains("\"w")
            || close_slice.contains("'a")
            || close_slice.contains("\"a")
            || close_slice.contains("'+")
            || close_slice.contains("\"+")
        {
            return true;
        }
        search_from = open_idx + 5;
    }
    SHELL_WRITE_KEYWORDS
        .iter()
        .any(|kw| contains_ascii_word(&lower, kw))
}

fn decode_hex_nibble(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

fn percent_decode_once(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut raw_buf: Vec<u8> = Vec::with_capacity(bytes.len());
    let mut i = 0usize;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let (Some(hi), Some(lo)) = (
                decode_hex_nibble(bytes[i + 1]),
                decode_hex_nibble(bytes[i + 2]),
            ) {
                raw_buf.push((hi << 4) | lo);
                i += 3;
                continue;
            }
        }
        raw_buf.push(bytes[i]);
        i += 1;
    }
    match String::from_utf8(raw_buf) {
        Ok(decoded) => decoded,
        Err(err) => String::from_utf8_lossy(err.as_bytes()).into_owned(),
    }
}

fn decode_percent_path_escapes(input: &str) -> String {
    let pass1 = percent_decode_once(input);
    let pass2 = if pass1.contains('%') {
        percent_decode_once(&pass1)
    } else {
        pass1
    };
    pass2.replace('\\', "/")
}

fn floor_utf8_boundary(s: &str, max_bytes: usize) -> usize {
    let mut idx = max_bytes.min(s.len());
    while idx > 0 && !s.is_char_boundary(idx) {
        idx -= 1;
    }
    idx
}

fn ceil_utf8_boundary(s: &str, min_bytes: usize) -> usize {
    let mut idx = min_bytes.min(s.len());
    while idx < s.len() && !s.is_char_boundary(idx) {
        idx += 1;
    }
    idx
}

fn strip_windows_ads_and_drive(input: &str) -> String {
    let mut s = input;
    if s.as_bytes()
        .get(..7)
        .is_some_and(|p| p.eq_ignore_ascii_case(b"file://"))
    {
        s = &s[7..];
        if let Some(rest) = s.strip_prefix('/') {
            // Preserve Unix absolute leading slash unless followed by Windows drive `C:`.
            if rest.len() >= 2
                && rest.as_bytes()[0].is_ascii_alphabetic()
                && rest.as_bytes()[1] == b':'
            {
                s = rest;
            }
        }
    }
    if s.len() >= 2 && s.as_bytes()[0].is_ascii_alphabetic() && s.as_bytes()[1] == b':' {
        let drive = &s[..2];
        let rest = &s[2..];
        let stripped = rest.split(':').next().unwrap_or(rest);
        return format!("{drive}{stripped}");
    }
    // Strip trailing `:line` or `:stream` on the final path segment.
    if let Some(last_slash) = s.rfind('/') {
        let (dir, leaf) = s.split_at(last_slash + 1);
        let clean_leaf = leaf.split(':').next().unwrap_or(leaf);
        format!("{dir}{clean_leaf}")
    } else {
        s.split(':').next().unwrap_or(s).to_string()
    }
}

/// Normalize a candidate file path for Draft-first boundary classification:
/// decodes `%2e`/`%2f`/`%5c`, normalizes slashes, strips `file://` and NTFS ADS/line suffixes,
/// folds `.` and `..` segments, and lowercases ASCII.
pub(crate) fn normalize_candidate_path(raw: &str) -> String {
    let cleaned = trim_edge_punctuation(raw);
    if cleaned.is_empty() {
        return String::new();
    }
    let decoded = decode_percent_path_escapes(cleaned);
    let stripped = strip_windows_ads_and_drive(&decoded);

    let mut folded: Vec<&str> = Vec::new();
    for seg in stripped.split('/') {
        if seg.is_empty() || seg == "." {
            continue;
        }
        if seg == ".." {
            let can_pop = folded.last().is_some_and(|last| {
                *last != ".."
                    && !(last.len() == 2
                        && last.as_bytes()[0].is_ascii_alphabetic()
                        && last.as_bytes()[1] == b':')
            });
            if can_pop {
                folded.pop();
            } else {
                folded.push("..");
            }
        } else {
            folded.push(seg);
        }
    }
    folded.join("/").to_lowercase()
}

fn has_segment_prefix(normalized: &str, prefix: &str) -> bool {
    if normalized.starts_with(prefix) {
        return true;
    }
    let needle = format!("/{prefix}");
    normalized.contains(&needle)
}

fn is_cjk_or_ascii_chapter_num_char(c: char) -> bool {
    c.is_ascii_digit()
        || matches!(
            c,
            '一' | '二'
                | '三'
                | '四'
                | '五'
                | '六'
                | '七'
                | '八'
                | '九'
                | '十'
                | '百'
                | '千'
                | '零'
                | '〇'
                | '两'
        )
}

fn is_formal_chapter_filename(filename: &str) -> bool {
    if !filename.ends_with(".md") {
        return false;
    }
    if let Some(after_di) = filename.strip_prefix('第') {
        let trimmed = after_di.trim_start();
        let mut chars = trimmed.chars();
        let mut count = 0usize;
        while let Some(c) = chars.next() {
            if is_cjk_or_ascii_chapter_num_char(c) {
                count += 1;
                continue;
            }
            if count > 0 {
                let rem = if c.is_whitespace() {
                    chars.as_str().trim_start()
                } else {
                    let prefix_len = trimmed.len() - chars.as_str().len() - c.len_utf8();
                    &trimmed[prefix_len..]
                };
                if rem.starts_with('章')
                    || rem.starts_with('回')
                    || rem.starts_with('节')
                    || rem.starts_with('卷')
                {
                    return true;
                }
            }
            break;
        }
    }
    for prefix in ["chapter", "ch"] {
        if let Some(rest) = filename.strip_prefix(prefix) {
            let after_sep = rest
                .strip_prefix('-')
                .or_else(|| rest.strip_prefix('_'))
                .or_else(|| rest.strip_prefix(' '))
                .unwrap_or(rest);
            if after_sep.chars().next().is_some_and(|c| c.is_ascii_digit()) {
                return true;
            }
        }
    }
    false
}

pub(crate) fn classify_high_risk_target_path(raw_path: &str) -> Option<PermissionHighRiskCategory> {
    let normalized = normalize_candidate_path(raw_path);
    if normalized.is_empty() {
        return None;
    }

    // 1. Runtime single source of truth: `.novel/status.json*` or `.novel/schema.md`
    if normalized == ".novel/status.json"
        || normalized == ".novel/schema.md"
        || normalized.ends_with("/.novel/status.json")
        || normalized.ends_with("/.novel/schema.md")
        || normalized.starts_with(".novel/status.json.")
        || normalized.contains("/.novel/status.json.")
    {
        return Some(PermissionHighRiskCategory::StatusJson);
    }

    // 2. Safe draft zones (after `..` folding!)
    if has_segment_prefix(&normalized, ".qm-drafts/")
        || has_segment_prefix(&normalized, ".novel/drafts/")
        || has_segment_prefix(&normalized, "wiki/drafts/")
    {
        return None;
    }

    // 2b. All remaining `.novel/` files (snapshots, ledgers, canon, book rules, memory) are protected truth surfaces.
    if has_segment_prefix(&normalized, ".novel/") {
        return Some(PermissionHighRiskCategory::FormalManuscript);
    }

    // 3. Formal manuscript / canon / database / wiki directories
    let formal_dirs = [
        "canon/",
        "chapters/",
        "manuscript/",
        "manuscripts/",
        "wiki/chapters/",
        ".niko-buddy/",
        "正典/",
        "正文/",
        "章节/",
        "定稿/",
    ];
    if formal_dirs
        .iter()
        .any(|dir| has_segment_prefix(&normalized, dir))
    {
        return Some(PermissionHighRiskCategory::FormalManuscript);
    }

    // `qm/` except `qm/raw/`
    if has_segment_prefix(&normalized, "qm/") && !has_segment_prefix(&normalized, "qm/raw/") {
        return Some(PermissionHighRiskCategory::FormalManuscript);
    }

    // `wiki/*.md` (drafts already excluded above)
    if has_segment_prefix(&normalized, "wiki/") && normalized.ends_with(".md") {
        return Some(PermissionHighRiskCategory::FormalManuscript);
    }

    // Bare formal chapter filenames (`第12章.md`, `chapter-03.md`, `ch_4.md`)
    let filename = normalized.rsplit('/').next().unwrap_or(&normalized);
    if is_formal_chapter_filename(filename) {
        return Some(PermissionHighRiskCategory::FormalManuscript);
    }

    None
}

fn extract_paths_from_text_with_cap(text: &str, out: &mut Vec<String>, cap: usize) {
    if text.trim().is_empty() || out.len() >= cap {
        return;
    }
    // 1. Quoted segments (preserves spaces & CJK paths)
    for quote in ['"', '\'', '`'] {
        let mut rem = text;
        while let Some(start) = rem.find(quote) {
            let after = &rem[start + 1..];
            let Some(end) = after.find(quote) else {
                break;
            };
            let inner = after[..end].trim();
            if inner.len() >= 3
                && inner.len() <= 300
                && !inner.contains('\n')
                && !inner.contains('\r')
                && (inner.contains('/') || inner.contains('\\') || inner.contains('.'))
            {
                out.push(inner.to_string());
                if out.len() >= cap {
                    return;
                }
            }
            rem = &after[end + 1..];
        }
    }
    // 2. Whitespace/delimiter separated tokens containing path separators or target suffixes
    for token in text.split(|c: char| {
        c.is_whitespace()
            || matches!(
                c,
                '"' | '\''
                    | '`'
                    | '<'
                    | '>'
                    | '|'
                    | ';'
                    | '&'
                    | '('
                    | ')'
                    | '{'
                    | '}'
                    | '['
                    | ']'
                    | ','
            )
    }) {
        let tok = token.trim();
        if tok.len() < 3 {
            continue;
        }
        let lower = tok.to_ascii_lowercase();
        if tok.contains('/')
            || tok.contains('\\')
            || lower.contains("status.json")
            || lower.ends_with(".md")
            || lower.contains(".md:")
        {
            out.push(tok.to_string());
            if out.len() >= cap {
                return;
            }
        }
    }
}

/// #134.3: 未知键字符串全量有界扫描上限（64 KiB），消除 1 KB 中间盲区；超长则 fail-closed 判高危。
const MAX_UNKNOWN_FULL_SCAN_BYTES: usize = 65_536;
const OVERSIZED_UNKNOWN_TAIL_SCAN_BYTES: usize = 4_096;

#[cfg(test)]
fn scan_unknown_string_candidate(
    s: &str,
    unknown_candidates: &mut Vec<String>,
    command_texts: &mut Vec<String>,
) {
    let mut oversized = false;
    scan_unknown_string_candidate_checked(s, unknown_candidates, command_texts, &mut oversized);
}

fn scan_unknown_string_candidate_checked(
    s: &str,
    unknown_candidates: &mut Vec<String>,
    command_texts: &mut Vec<String>,
    oversized_unknown_unscanned: &mut bool,
) {
    // Fail-closed scan of unknown string keys in a dedicated bounded bucket so
    // noisy keys (e.g., CodeContent/Description) can never starve PATH_KEYS/COMMAND_KEYS.
    if s.len() <= MAX_UNKNOWN_FULL_SCAN_BYTES {
        extract_paths_from_text_with_cap(s, unknown_candidates, MAX_UNKNOWN_KEY_CANDIDATES);
        if has_shell_write_signal(s)
            || super::antigravity_acp_shell_lex::detect_destructive_shell_pattern(s).is_some()
        {
            command_texts.push(s.to_string());
        }
    } else {
        *oversized_unknown_unscanned = true;
        let head_end = floor_utf8_boundary(s, MAX_UNKNOWN_FULL_SCAN_BYTES);
        let tail_start =
            ceil_utf8_boundary(s, s.len().saturating_sub(OVERSIZED_UNKNOWN_TAIL_SCAN_BYTES));
        let head = &s[..head_end];
        let tail = &s[tail_start..];
        extract_paths_from_text_with_cap(head, unknown_candidates, MAX_UNKNOWN_KEY_CANDIDATES);
        extract_paths_from_text_with_cap(tail, unknown_candidates, MAX_UNKNOWN_KEY_CANDIDATES);
        if has_shell_write_signal(head)
            || super::antigravity_acp_shell_lex::detect_destructive_shell_pattern(head).is_some()
        {
            command_texts.push(head.to_string());
        }
        if has_shell_write_signal(tail)
            || super::antigravity_acp_shell_lex::detect_destructive_shell_pattern(tail).is_some()
        {
            command_texts.push(tail.to_string());
        }
    }
}

#[cfg(test)]
fn collect_raw_param_candidates(
    value: &Value,
    priority_candidates: &mut Vec<String>,
    unknown_candidates: &mut Vec<String>,
    command_texts: &mut Vec<String>,
    depth: usize,
    in_priority_context: bool,
) {
    let mut oversized = false;
    collect_raw_param_candidates_checked(
        value,
        priority_candidates,
        unknown_candidates,
        command_texts,
        &mut oversized,
        depth,
        in_priority_context,
    );
}

fn collect_raw_param_candidates_checked(
    value: &Value,
    priority_candidates: &mut Vec<String>,
    unknown_candidates: &mut Vec<String>,
    command_texts: &mut Vec<String>,
    oversized_unknown_unscanned: &mut bool,
    depth: usize,
    in_priority_context: bool,
) {
    if depth > MAX_WALK_DEPTH {
        return;
    }
    match value {
        Value::String(s) => {
            if in_priority_context {
                if priority_candidates.len() < MAX_CANDIDATE_STRINGS {
                    priority_candidates.push(s.clone());
                }
                extract_paths_from_text_with_cap(s, priority_candidates, MAX_CANDIDATE_STRINGS);
            } else {
                extract_paths_from_text_with_cap(s, unknown_candidates, MAX_UNKNOWN_KEY_CANDIDATES);
            }
        }
        Value::Array(arr) => {
            for item in arr.iter().take(MAX_CANDIDATE_STRINGS) {
                if in_priority_context && priority_candidates.len() >= MAX_CANDIDATE_STRINGS {
                    break;
                }
                if let Value::String(s) = item {
                    if in_priority_context {
                        if priority_candidates.len() < MAX_CANDIDATE_STRINGS {
                            priority_candidates.push(s.clone());
                        }
                        extract_paths_from_text_with_cap(
                            s,
                            priority_candidates,
                            MAX_CANDIDATE_STRINGS,
                        );
                    } else {
                        scan_unknown_string_candidate_checked(
                            s,
                            unknown_candidates,
                            command_texts,
                            oversized_unknown_unscanned,
                        );
                    }
                } else {
                    collect_raw_param_candidates_checked(
                        item,
                        priority_candidates,
                        unknown_candidates,
                        command_texts,
                        oversized_unknown_unscanned,
                        depth + 1,
                        in_priority_context,
                    );
                }
            }
        }
        Value::Object(map) => {
            for (k, v) in map {
                let kl = k.to_ascii_lowercase();
                if PATH_KEYS.iter().any(|pk| *pk == kl) {
                    if let Value::String(s) = v {
                        if priority_candidates.len() < MAX_CANDIDATE_STRINGS {
                            priority_candidates.push(s.clone());
                        }
                        extract_paths_from_text_with_cap(
                            s,
                            priority_candidates,
                            MAX_CANDIDATE_STRINGS,
                        );
                    } else {
                        collect_raw_param_candidates_checked(
                            v,
                            priority_candidates,
                            unknown_candidates,
                            command_texts,
                            oversized_unknown_unscanned,
                            depth + 1,
                            true,
                        );
                    }
                } else if COMMAND_KEYS.iter().any(|ck| *ck == kl) {
                    match v {
                        Value::String(s) => {
                            command_texts.push(s.clone());
                            extract_paths_from_text_with_cap(
                                s,
                                priority_candidates,
                                MAX_CANDIDATE_STRINGS,
                            );
                        }
                        Value::Array(arr) => {
                            let joined: String = arr
                                .iter()
                                .filter_map(Value::as_str)
                                .collect::<Vec<_>>()
                                .join(" ");
                            if !joined.is_empty() {
                                extract_paths_from_text_with_cap(
                                    &joined,
                                    priority_candidates,
                                    MAX_CANDIDATE_STRINGS,
                                );
                                command_texts.push(joined);
                            }
                        }
                        other => {
                            collect_raw_param_candidates_checked(
                                other,
                                priority_candidates,
                                unknown_candidates,
                                command_texts,
                                oversized_unknown_unscanned,
                                depth + 1,
                                true,
                            );
                        }
                    }
                } else if let Value::String(s) = v {
                    scan_unknown_string_candidate_checked(
                        s,
                        unknown_candidates,
                        command_texts,
                        oversized_unknown_unscanned,
                    );
                } else if v.is_object() || v.is_array() {
                    collect_raw_param_candidates_checked(
                        v,
                        priority_candidates,
                        unknown_candidates,
                        command_texts,
                        oversized_unknown_unscanned,
                        depth + 1,
                        false,
                    );
                }
            }
        }
        _ => {}
    }
}

pub(crate) fn assess_permission_write_risk(
    perm: &AcpPendingPermission,
) -> PermissionWriteRiskAssessment {
    let normalized_kind = perm
        .tool_kind
        .as_deref()
        .map(str::trim)
        .unwrap_or_default()
        .to_ascii_lowercase();
    let mut guaranteed_candidates: Vec<String> = Vec::new();
    let mut summary_candidates: Vec<String> = Vec::new();
    let mut priority_candidates: Vec<String> = Vec::new();
    let mut unknown_candidates: Vec<String> = Vec::new();
    let mut command_texts: Vec<String> = Vec::new();
    let mut oversized_unknown_unscanned = false;

    for loc in &perm.locations {
        let trimmed = loc.trim();
        if !trimmed.is_empty() {
            guaranteed_candidates.push(trimmed.to_string());
        }
    }
    extract_paths_from_text_with_cap(
        &perm.title,
        &mut guaranteed_candidates,
        MAX_CANDIDATE_STRINGS,
    );
    if let Some(summary) = perm.raw_input_summary.as_deref() {
        command_texts.push(summary.to_string());
        extract_paths_from_text_with_cap(summary, &mut summary_candidates, MAX_CANDIDATE_STRINGS);
    }
    collect_raw_param_candidates_checked(
        &perm.raw_params,
        &mut priority_candidates,
        &mut unknown_candidates,
        &mut command_texts,
        &mut oversized_unknown_unscanned,
        0,
        false,
    );

    let destructive_shell_code =
        super::antigravity_acp_shell_lex::detect_destructive_shell_pattern(&perm.title).or_else(
            || {
                command_texts.iter().find_map(|t| {
                    super::antigravity_acp_shell_lex::detect_destructive_shell_pattern(t)
                })
            },
        );
    let shell_write = destructive_shell_code.is_some()
        || has_shell_write_signal(&perm.title)
        || command_texts.iter().any(|t| has_shell_write_signal(t));

    let is_strictly_read_only = !normalized_kind.is_empty()
        && READ_ONLY_TOOL_KINDS.contains(&normalized_kind.as_str())
        && !has_write_verb_in_title(&perm.title)
        && !shell_write
        && !oversized_unknown_unscanned;

    if is_strictly_read_only {
        return PermissionWriteRiskAssessment {
            is_high_risk: false,
            categories: Vec::new(),
            matched_paths: Vec::new(),
            is_read_only_tool: true,
            destructive_shell_code: None,
        };
    }

    let mut has_status_json = false;
    let mut has_formal_manuscript = false;
    let mut matched_paths = Vec::new();
    let mut seen_normalized: HashSet<String> = HashSet::new();

    for raw in guaranteed_candidates
        .iter()
        .chain(summary_candidates.iter())
        .chain(priority_candidates.iter())
        .chain(unknown_candidates.iter())
    {
        let Some(cat) = classify_high_risk_target_path(raw) else {
            continue;
        };
        match cat {
            PermissionHighRiskCategory::StatusJson => has_status_json = true,
            PermissionHighRiskCategory::FormalManuscript => has_formal_manuscript = true,
        }
        let norm = normalize_candidate_path(raw);
        if seen_normalized.insert(norm) && matched_paths.len() < MAX_MATCHED_PATHS {
            matched_paths.push(trim_edge_punctuation(raw).to_string());
        }
    }

    let mut categories = Vec::new();
    if has_status_json {
        categories.push(PermissionHighRiskCategory::StatusJson);
    }
    if has_formal_manuscript {
        categories.push(PermissionHighRiskCategory::FormalManuscript);
    }

    let final_destructive_code = destructive_shell_code
        .or_else(|| oversized_unknown_unscanned.then_some("OVERSIZED_UNKNOWN_PAYLOAD"));

    PermissionWriteRiskAssessment {
        is_high_risk: !categories.is_empty() || final_destructive_code.is_some(),
        categories,
        matched_paths,
        is_read_only_tool: false,
        destructive_shell_code: final_destructive_code,
    }
}

fn is_reject_option(perm: &AcpPendingPermission, option_id: &str) -> bool {
    let lower_id = option_id.trim().to_ascii_lowercase();
    if lower_id.contains("reject") || lower_id.contains("deny") || lower_id.contains("cancel") {
        return true;
    }
    perm.options.iter().any(|opt| {
        opt.option_id == option_id
            && opt
                .kind
                .as_deref()
                .map(str::to_ascii_lowercase)
                .is_some_and(|k| k.contains("reject") || k.contains("deny"))
    })
}

fn is_allow_always_option(perm: &AcpPendingPermission, option_id: &str) -> bool {
    let lower_id = option_id.trim().to_ascii_lowercase();
    if lower_id == "allow_always" {
        return true;
    }
    perm.options.iter().any(|opt| {
        opt.option_id == option_id
            && opt
                .kind
                .as_deref()
                .map(str::to_ascii_lowercase)
                .is_some_and(|k| k == "allow_always")
    })
}

/// Enforce the Rust-side Draft-first hard guard before forwarding a permission decision to `agy acp`.
pub(crate) fn validate_permission_decision_against_draft_first(
    perm: &AcpPendingPermission,
    option_id: Option<&str>,
    confirm_high_risk_override: bool,
) -> Result<(), String> {
    let Some(opt_id) = option_id.map(str::trim).filter(|s| !s.is_empty()) else {
        // Explicit cancellation is always safe.
        return Ok(());
    };
    if is_reject_option(perm, opt_id) {
        return Ok(());
    }

    let assessment = assess_permission_write_risk(perm);
    if !assessment.is_high_risk {
        return Ok(());
    }

    let paths_summary = if assessment.matched_paths.is_empty() {
        perm.title.as_str().to_string()
    } else {
        assessment.matched_paths.join(", ")
    };

    if let Some(code) = assessment.destructive_shell_code {
        return Err(format!(
            "ACP_CRITICAL_ACTION_BLOCKED: Refusing destructive/obfuscated shell command [{code}] on request `{}` even with override confirmation.",
            perm.request_id
        ));
    }

    if is_allow_always_option(perm, opt_id) {
        return Err(format!(
            "DRAFT_FIRST_GUARD_ALLOW_ALWAYS_FORBIDDEN: Refusing permanent allow_always on protected novel path(s) [{paths_summary}]. Reject and use MCP chapter.write / draft.patch instead."
        ));
    }

    if !confirm_high_risk_override {
        return Err(format!(
            "DRAFT_FIRST_GUARD_CONFIRM_REQUIRED: Direct write to protected novel path(s) [{paths_summary}] is blocked by the Draft-first hard guard. Reject (recommended) or explicitly confirm one-shot override."
        ));
    }

    log::warn!(
        "[antigravity-acp] Draft-first break-glass one-shot override approved by user for request `{}` on path(s): {}",
        perm.request_id,
        paths_summary
    );
    Ok(())
}

#[cfg(test)]
#[path = "antigravity_acp_guard_tests.rs"]
mod tests;

#[cfg(test)]
mod issue164_utf8_tests {
    use super::*;

    #[test]
    fn strip_windows_ads_and_drive_handles_chinese_paths_without_utf8_panic() {
        // 3+ CJK characters put byte index 7 inside the 3rd character (boundaries 0, 3, 6, 9) (#164.1)
        assert_eq!(
            strip_windows_ads_and_drive("第一章/正文.md"),
            "第一章/正文.md"
        );
        assert_eq!(strip_windows_ads_and_drive("角色设定.md"), "角色设定.md");
        assert_eq!(
            strip_windows_ads_and_drive("file:///C:/书稿/第一章.md:12"),
            "C:/书稿/第一章.md"
        );
        assert_eq!(
            strip_windows_ads_and_drive("FILE://C:/书稿/正文.md:Zone.Identifier"),
            "C:/书稿/正文.md"
        );
        assert_eq!(
            classify_high_risk_target_path("正文/第一章.md"),
            Some(PermissionHighRiskCategory::FormalManuscript)
        );
        assert_eq!(
            classify_high_risk_target_path("第1章.md"),
            Some(PermissionHighRiskCategory::FormalManuscript)
        );
    }
}
