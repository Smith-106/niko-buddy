// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Niko Buddy Contributors

//! SQLite FTS5 查询构建与中文窗口摘要定位纯函数辅助模块（自 `wiki_fts.rs` 拆分）。

use std::collections::HashSet;
use std::fs;
use std::path::{Path, PathBuf};

use rusqlite::{params, Connection};

use crate::canon::store_state::{tokenize_fts_cjk, tokenize_fts_query};
use crate::commands::wiki_paths::{
    is_draft_markdown_name, normalize_to_virtual_wiki_path, ResolvedWikiRoot,
};
use crate::err_ctx::ResultCtxExt;

use super::WikiFtsHit;

pub(super) const MAX_SNIPPET_CHARS: usize = 300;
pub(super) const MAX_QUERY_TOKENS: usize = 24;

/// 常见中文高停用二元组，仅在查询超过 `MAX_QUERY_TOKENS` 时降低优先级（不丢弃短查询）。
fn is_low_idf_cjk_stop_bigram(tok: &str) -> bool {
    matches!(
        tok,
        "的是"
            | "是在"
            | "一个"
            | "这个"
            | "那个"
            | "我们"
            | "他们"
            | "自己"
            | "什么"
            | "怎么"
            | "为什么"
            | "没有"
            | "已经"
            | "可以"
            | "因为"
            | "所以"
            | "但是"
            | "如果"
            | "就是"
            | "然后"
            | "时候"
            | "里面"
            | "之间"
    )
}

/// 从超长查询词元列表中按显著性 + 首中尾覆盖策略选出最多 `MAX_QUERY_TOKENS` 个词元，
/// 避免 >25 字中文查询在 24-token 处静默丢弃后半段关键词。
fn select_salient_tokens(all_tokens: Vec<String>) -> Vec<String> {
    if all_tokens.len() <= MAX_QUERY_TOKENS {
        return all_tokens;
    }

    let mut ranked: Vec<(usize, u8, String)> = all_tokens
        .into_iter()
        .enumerate()
        .map(|(idx, tok)| {
            let priority = if tok.is_ascii() && tok.len() >= 2 {
                3u8
            } else if !is_low_idf_cjk_stop_bigram(&tok) && tok.chars().count() >= 2 {
                2u8
            } else {
                1u8
            };
            (idx, priority, tok)
        })
        .collect();

    // 先按显著性分组；若高显著性词元仍超过 MAX_QUERY_TOKENS，则在原序列中均匀采样覆盖首中尾。
    let high_count = ranked.iter().filter(|(_, p, _)| *p >= 2).count();
    let pool: Vec<(usize, String)> = if high_count >= MAX_QUERY_TOKENS {
        ranked
            .into_iter()
            .filter(|(_, p, _)| *p >= 2)
            .map(|(i, _, t)| (i, t))
            .collect()
    } else {
        ranked.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| a.0.cmp(&b.0)));
        ranked.truncate(MAX_QUERY_TOKENS);
        ranked.sort_by_key(|(i, _, _)| *i);
        return ranked.into_iter().map(|(_, _, t)| t).collect();
    };

    let n = pool.len();
    let mut selected_indices = HashSet::with_capacity(MAX_QUERY_TOKENS);
    let mut out = Vec::with_capacity(MAX_QUERY_TOKENS);
    for slot in 0..MAX_QUERY_TOKENS {
        let pick = (slot * (n - 1)) / (MAX_QUERY_TOKENS - 1);
        if selected_indices.insert(pick) {
            out.push(pool[pick].1.clone());
        }
    }
    if out.len() < MAX_QUERY_TOKENS {
        for (idx, (_, tok)) in pool.into_iter().enumerate() {
            if out.len() >= MAX_QUERY_TOKENS {
                break;
            }
            if selected_indices.insert(idx) {
                out.push(tok);
            }
        }
    }
    out
}

pub(super) struct FtsQueryPlan {
    pub(super) and_expr: String,
    pub(super) near_expr: Option<String>,
    pub(super) or_expr: Option<String>,
}

pub(super) fn build_fts_query_plan(raw_query: &str) -> FtsQueryPlan {
    let tokenized = tokenize_fts_query(raw_query);
    let mut seen = HashSet::new();
    let mut raw_terms = Vec::new();
    for tok in tokenized.split_whitespace() {
        if tok.is_empty() {
            continue;
        }
        if seen.insert(tok.to_string()) {
            raw_terms.push(tok.to_string());
        }
    }
    let selected = select_salient_tokens(raw_terms);
    let terms: Vec<String> = selected
        .into_iter()
        .map(|tok| format!("\"{}\"", tok.replace('"', "\"\"")))
        .collect();
    if terms.is_empty() {
        return FtsQueryPlan {
            and_expr: String::new(),
            near_expr: None,
            or_expr: None,
        };
    }
    let and_expr = terms.join(" ");
    let near_expr = if terms.len() >= 2 {
        let anchor_count = terms.len().min(6);
        Some(format!("NEAR({}, 16)", terms[..anchor_count].join(" ")))
    } else {
        None
    };
    let or_expr = if terms.len() > 1 {
        Some(terms.join(" OR "))
    } else {
        None
    };
    FtsQueryPlan {
        and_expr,
        near_expr,
        or_expr,
    }
}

#[cfg(test)]
pub(super) fn build_quoted_fts_queries(raw_query: &str) -> (String, Option<String>) {
    let plan = build_fts_query_plan(raw_query);
    (plan.and_expr, plan.or_expr)
}

/// 为中文/双语摘要定位提取最多 3 个候选 needle（优先精准短语，其次显著中文二元组/ASCII 词元），
/// 解决无空格中文长查询无法精确命中正文导致摘要退化为文首 300 字的问题。
pub(super) fn extract_snippet_needles(raw_query: &str) -> [String; 3] {
    let mut needles: Vec<String> = Vec::with_capacity(3);
    let mut seen: HashSet<String> = HashSet::new();
    let mut push_unique = |cand: String| {
        let lower = cand.trim().to_lowercase();
        if !lower.is_empty() && needles.len() < 3 && seen.insert(lower.clone()) {
            needles.push(lower);
        }
    };

    // 1) 短精确词（<= 12 字符）优先命中原串
    if let Some(first_word) = raw_query.split_whitespace().find(|w| {
        let c = w.chars().count();
        (2..=12).contains(&c)
    }) {
        push_unique(first_word.to_string());
    }

    // 2) 从显著词元（CJK bigram / ASCII 词）补充定位 needle，确保长句无空格中文可按命中 bigram 定位
    let tokenized = tokenize_fts_query(raw_query);
    let mut unique_toks: Vec<String> = Vec::new();
    let mut tok_seen = HashSet::new();
    for tok in tokenized.split_whitespace() {
        if !tok.is_empty() && tok_seen.insert(tok.to_string()) {
            unique_toks.push(tok.to_string());
        }
    }
    let salient = select_salient_tokens(unique_toks);
    // 优先非停用词多字 token（从头、尾、中采样提高命中率）
    let mut ordered: Vec<&String> = salient
        .iter()
        .filter(|t| t.chars().count() >= 2 && !is_low_idf_cjk_stop_bigram(t))
        .collect();
    if ordered.len() >= 3 {
        let last = ordered[ordered.len() - 1];
        let mid = ordered[ordered.len() / 2];
        push_unique(ordered[0].clone());
        push_unique(last.clone());
        push_unique(mid.clone());
    } else {
        for tok in ordered.drain(..) {
            push_unique(tok.clone());
        }
    }
    for tok in &salient {
        push_unique(tok.clone());
    }
    drop(push_unique);
    if needles.is_empty() {
        let lower = raw_query.trim().to_lowercase();
        if !lower.is_empty() {
            needles.push(lower);
        }
    }

    let n0 = needles.first().cloned().unwrap_or_default();
    let n1 = needles.get(1).cloned().unwrap_or_default();
    let n2 = needles.get(2).cloned().unwrap_or_default();
    [n0, n1, n2]
}

pub(super) fn format_windowed_snippet(
    excerpt: &str,
    start_pos: usize,
    total_chars: usize,
) -> String {
    let cleaned = excerpt.replace('\r', "");
    let trimmed = cleaned.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    let has_leading = start_pos > 1;
    let window_chars = excerpt.chars().count();
    let end_pos = start_pos.saturating_sub(1).saturating_add(window_chars);
    let has_trailing = end_pos < total_chars;

    let mut out = String::with_capacity(trimmed.len() + 6);
    if has_leading {
        out.push('…');
    }
    out.push_str(trimmed);
    if has_trailing {
        out.push('…');
    }
    out
}

#[cfg(test)]
pub(super) fn make_snippet(content: &str, raw_query: &str) -> String {
    let trimmed = content.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    if trimmed.len() <= MAX_SNIPPET_CHARS || trimmed.chars().nth(MAX_SNIPPET_CHARS).is_none() {
        return trimmed.replace('\r', "");
    }
    let needles = extract_snippet_needles(raw_query);

    let find_start_byte = |needle: &str| -> Option<usize> {
        if needle.is_empty() {
            return None;
        }
        if needle.is_ascii() {
            let nb = needle.as_bytes();
            trimmed
                .as_bytes()
                .windows(nb.len())
                .position(|w| w.eq_ignore_ascii_case(nb))
                .map(|match_byte| {
                    trimmed[..match_byte]
                        .char_indices()
                        .rev()
                        .nth(59)
                        .map(|(idx, _)| idx)
                        .unwrap_or(0)
                })
        } else if let Some(match_byte) = trimmed.find(needle) {
            Some(
                trimmed[..match_byte]
                    .char_indices()
                    .rev()
                    .nth(59)
                    .map(|(idx, _)| idx)
                    .unwrap_or(0),
            )
        } else {
            let lowered = trimmed.to_lowercase();
            lowered.find(needle).map(|lower_byte| {
                let char_offset = lowered[..lower_byte].chars().count();
                let start_char = char_offset.saturating_sub(60);
                trimmed
                    .char_indices()
                    .nth(start_char)
                    .map(|(idx, _)| idx)
                    .unwrap_or(0)
            })
        }
    };

    let start_byte = needles.iter().find_map(|n| find_start_byte(n)).unwrap_or(0);

    let (slice, has_trailing) = match trimmed[start_byte..].char_indices().nth(MAX_SNIPPET_CHARS) {
        Some((rel_end, _)) => (&trimmed[start_byte..start_byte + rel_end], true),
        None => (&trimmed[start_byte..], false),
    };
    let cleaned = slice.replace('\r', "");
    let body = cleaned.trim();
    let mut out = String::with_capacity(body.len() + 6);
    if start_byte > 0 {
        out.push('…');
    }
    out.push_str(body);
    if has_trailing {
        out.push('…');
    }
    out
}

pub(super) struct CollectedWikiFiles {
    pub(super) files: Vec<(String, PathBuf)>,
    pub(super) skipped_drafts: usize,
    pub(super) errors: Vec<String>,
}

pub(super) type DirEntryItem = (PathBuf, String, std::io::Result<fs::FileType>);
pub(super) type DirEntryResult = std::io::Result<DirEntryItem>;
pub(super) type DirReader<'a> = dyn Fn(&Path) -> std::io::Result<Vec<DirEntryResult>> + 'a;

pub(super) fn collect_wiki_markdown_files(wiki_root: &Path) -> CollectedWikiFiles {
    collect_wiki_markdown_files_with(wiki_root, &|dir| {
        fs::read_dir(dir).map(|it| {
            it.map(|r| {
                r.map(|e| {
                    (
                        e.path(),
                        e.file_name().to_string_lossy().into_owned(),
                        e.file_type(),
                    )
                })
            })
            .collect()
        })
    })
}

pub(super) fn collect_wiki_markdown_files_with(
    wiki_root: &Path,
    read_dir: &DirReader<'_>,
) -> CollectedWikiFiles {
    let mut files = Vec::new();
    let mut skipped_drafts = 0usize;
    let mut errors = Vec::new();
    match fs::metadata(wiki_root) {
        Ok(_) => {}
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            return CollectedWikiFiles {
                files,
                skipped_drafts,
                errors,
            };
        }
        Err(e) => {
            errors.push(format!("访问目录失败 {}: {e}", wiki_root.display()));
            return CollectedWikiFiles {
                files,
                skipped_drafts,
                errors,
            };
        }
    }

    let mut stack: Vec<(PathBuf, String)> = vec![(wiki_root.to_path_buf(), String::new())];
    while let Some((dir, rel_prefix)) = stack.pop() {
        let entries = match read_dir(&dir) {
            Ok(it) => it,
            Err(e) => {
                errors.push(format!("读取目录失败 {}: {e}", dir.display()));
                continue;
            }
        };
        for entry_res in entries {
            let (path, name, file_type_res) = match entry_res {
                Ok(ent) => ent,
                Err(e) => {
                    errors.push(format!("遍历目录项失败: {e}"));
                    continue;
                }
            };
            if name.starts_with('.') {
                continue;
            }
            let file_type = match file_type_res {
                Ok(ft) => ft,
                Err(e) => {
                    errors.push(format!("读取元数据失败 {}: {e}", path.display()));
                    continue;
                }
            };
            if file_type.is_symlink()
                || fs::symlink_metadata(&path).is_ok_and(|m| {
                    crate::agent_gate_policy::metadata_is_symlink_or_reparse_point(&m)
                })
            {
                continue;
            }
            let rel = if rel_prefix.is_empty() {
                name.clone()
            } else {
                format!("{rel_prefix}/{name}")
            };
            if file_type.is_dir() {
                stack.push((path, rel));
            } else if file_type.is_file() {
                if is_draft_markdown_name(&rel) {
                    skipped_drafts += 1;
                    continue;
                }
                if name.to_ascii_lowercase().ends_with(".md") {
                    files.push((rel, path));
                }
            }
        }
    }
    files.sort_by(|a, b| a.0.cmp(&b.0));
    CollectedWikiFiles {
        files,
        skipped_drafts,
        errors,
    }
}

pub(super) fn extract_markdown_title(rel_path: &str, content: &str) -> String {
    for line in content.lines().take(24) {
        let trimmed = line.trim();
        if let Some(heading) = trimmed.strip_prefix("# ") {
            let clean = heading.trim();
            if !clean.is_empty() {
                return clean.to_string();
            }
        }
    }
    Path::new(rel_path)
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or(rel_path)
        .to_string()
}

pub(super) struct PreparedWikiDoc {
    pub(super) rel_path: String,
    pub(super) virtual_path: String,
    pub(super) title: String,
    pub(super) content: String,
    pub(super) title_tokens: String,
    pub(super) content_tokens: String,
}

pub(super) struct PreparedWikiDocRef<'a> {
    pub(super) rel_path: &'a str,
    pub(super) virtual_path: &'a str,
    pub(super) title: &'a str,
    pub(super) content: &'a str,
    pub(super) title_tokens: &'a str,
    pub(super) content_tokens: &'a str,
}

impl PreparedWikiDoc {
    pub(super) fn as_ref(&self) -> PreparedWikiDocRef<'_> {
        PreparedWikiDocRef {
            rel_path: &self.rel_path,
            virtual_path: &self.virtual_path,
            title: &self.title,
            content: &self.content,
            title_tokens: &self.title_tokens,
            content_tokens: &self.content_tokens,
        }
    }
}

pub(super) fn prepare_wiki_docs_outside_tx(
    root: &ResolvedWikiRoot,
    files: &[(String, PathBuf)],
    errors: &mut Vec<String>,
) -> Vec<PreparedWikiDoc> {
    let mut prepared = Vec::with_capacity(files.len());
    for (rel_path, phys_path) in files {
        match fs::read_to_string(phys_path) {
            Ok(content) => {
                let title = extract_markdown_title(rel_path, &content);
                let virtual_path = normalize_to_virtual_wiki_path(
                    &root.normalized_project,
                    root.wiki_dir_name,
                    rel_path,
                );
                let title_tokens = tokenize_fts_cjk(&title);
                let content_tokens = tokenize_fts_cjk(&content);
                prepared.push(PreparedWikiDoc {
                    rel_path: rel_path.clone(),
                    virtual_path,
                    title,
                    content,
                    title_tokens,
                    content_tokens,
                });
            }
            Err(e) => errors.push(format!("读取失败 {}: {e}", phys_path.display())),
        }
    }
    prepared
}

pub(super) fn run_fts_query(
    conn: &Connection,
    fts_expr: &str,
    limit: usize,
    raw_query: &str,
    normalized_project: &str,
    wiki_dir_name: &str,
) -> Result<Vec<WikiFtsHit>, String> {
    let [needle1, needle2, needle3] = extract_snippet_needles(raw_query);
    // 先物化 FTS5 Top-K rowid，并在 `located` CTE 中对每行仅计算一次 `match_pos`（依次尝试 3 个候选 bigram/短语 needle），
    // 避免原先每行重复 4 次 `instr(lower(d.content), ...)` 且解决无空格中文长句摘要退化为文首的问题。
    let sql = "WITH top_fts AS MATERIALIZED (
                   SELECT rowid, bm25(wiki_docs_fts, 3.0, 1.0) AS rank_score
                   FROM wiki_docs_fts
                   WHERE wiki_docs_fts MATCH ?1
                   ORDER BY rank_score ASC
                   LIMIT ?2
               ),
               located AS (
                   SELECT d.rel_path,
                          d.title,
                          d.content,
                          length(d.content) AS total_chars,
                          top_fts.rank_score,
                          CASE
                            WHEN length(d.content) <= ?6 THEN 1
                            ELSE COALESCE(
                              NULLIF(CASE WHEN ?3 != '' THEN instr(lower(d.content), ?3) ELSE 0 END, 0),
                              NULLIF(CASE WHEN ?4 != '' THEN instr(lower(d.content), ?4) ELSE 0 END, 0),
                              NULLIF(CASE WHEN ?5 != '' THEN instr(lower(d.content), ?5) ELSE 0 END, 0),
                              0
                            )
                          END AS match_pos
                   FROM top_fts
                   JOIN wiki_docs d ON d.id = top_fts.rowid
               )
               SELECT rel_path,
                      title,
                      CASE
                        WHEN total_chars > ?6 AND match_pos > 0 THEN
                          substr(content, max(1, match_pos - 60), ?6)
                        ELSE
                          substr(content, 1, ?6)
                      END AS excerpt,
                      total_chars,
                      CASE
                        WHEN total_chars > ?6 AND match_pos > 0 THEN
                          max(1, match_pos - 60)
                        ELSE 1
                      END AS start_pos,
                      rank_score
               FROM located
               ORDER BY rank_score ASC";
    let mut stmt = conn
        .prepare_cached(sql)
        .ctx("准备 wiki-fts 检索 SQL 失败")?;
    let rows = stmt
        .query_map(
            params![
                fts_expr,
                limit as i64,
                needle1,
                needle2,
                needle3,
                MAX_SNIPPET_CHARS as i64
            ],
            |row| {
                let rel_path: String = row.get(0)?;
                let title: String = row.get(1)?;
                let excerpt: String = row.get(2)?;
                let total_chars: i64 = row.get(3)?;
                let start_pos: i64 = row.get(4)?;
                let bm25_val: f64 = row.get(5)?;
                Ok((rel_path, title, excerpt, total_chars, start_pos, bm25_val))
            },
        )
        .ctx("执行 wiki-fts 检索失败")?;

    let mut hits = Vec::new();
    for item in rows {
        let (rel_path, title, excerpt, total_chars, start_pos, bm25_val) =
            item.ctx("读取 wiki-fts 命中行失败")?;
        let virtual_path =
            normalize_to_virtual_wiki_path(normalized_project, wiki_dir_name, &rel_path);
        hits.push(WikiFtsHit {
            path: virtual_path,
            rel_path,
            title,
            snippet: format_windowed_snippet(
                &excerpt,
                start_pos.max(1) as usize,
                total_chars.max(0) as usize,
            ),
            score: (-bm25_val).max(0.01),
        });
    }
    Ok(hits)
}
