// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

//! 本地只读 SQLite FTS5 参考包检索命令（Phase 1A / G1）。
//!
//! 从离线导出的 `weknora-wiki-v1.sqlite` 或 `corpus-165k-bm25.sqlite` 读取只读参考条目：
//! - 严格经 `crate::fs_scope::assert_path(..., Access::Read)` 校验作用域
//! - 拒绝 `.git` 路径段、符号链接、目录及非 `.sqlite`/`.sqlite3`/`.db` 文件
//! - 以只读连接 + `PRAGMA query_only = ON` + `PRAGMA mmap_size = 0` 打开，限制连接缓存容量
//! - FTS5 查询词复用 `canon::store_state::tokenize_fts_query` 切分为 CJK bigram/ASCII 词元并严格双引号转义，防止 FTS5 语法注入
//! - 严格遵守 K-11：禁止查询或返回 `collection = "tech"` / `"blocked"`

use crate::err_ctx::{lock_recover, ResultCtxExt};
use rusqlite::{params_from_iter, types::Value, Connection, OpenFlags};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashSet, VecDeque};
use std::path::{Component, Path, PathBuf};
use std::sync::{LazyLock, Mutex};
use std::time::{Instant, UNIX_EPOCH};

const MAX_CACHED_CONNS: usize = 4;
const MAX_QUERY_TOKENS: usize = 16;
const DEFAULT_SEARCH_LIMIT: usize = 12;
const MAX_SEARCH_LIMIT: usize = 50;
const SNIPPET_MAX_CHARS: usize = 240;
const ALLOWED_EXTENSIONS: &[&str] = &["sqlite", "sqlite3", "db"];
const FAST_FTS_CANDIDATE_MULTIPLIER: usize = 8;
const FAST_FTS_CANDIDATE_MIN: usize = 80;
const FAST_FTS_CANDIDATE_MAX: usize = 1000;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReferencePackInspectResult {
    pub pack_path: String,
    pub pack_id: String,
    pub schema_version: String,
    pub total_pages: u64,
    pub size_bytes: u64,
    pub collection_counts: BTreeMap<String, u64>,
    pub built_at: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReferencePackHit {
    pub id: String,
    pub collection: String,
    pub title: String,
    pub slug: String,
    pub wiki_path: String,
    pub page_type: String,
    pub status: String,
    pub summary: String,
    pub snippet: String,
    pub score: f64,
    pub trust: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReferencePackSearchResult {
    pub pack_path: String,
    pub query: String,
    pub match_mode: String,
    pub elapsed_ms: f64,
    pub hits: Vec<ReferencePackHit>,
}

#[derive(Clone, PartialEq, Eq)]
struct PackCacheKey {
    canonical_path: PathBuf,
    size_bytes: u64,
    modified_ns: u128,
}

struct CachedPackHandle {
    key: PackCacheKey,
    conn: Connection,
}

static PACK_CACHE: LazyLock<Mutex<VecDeque<CachedPackHandle>>> =
    LazyLock::new(|| Mutex::new(VecDeque::with_capacity(MAX_CACHED_CONNS)));

fn has_blocked_git_component(path: &Path) -> bool {
    path.components().any(|comp| match comp {
        Component::Normal(seg) => seg
            .to_string_lossy()
            .trim_end_matches(['.', ' '])
            .eq_ignore_ascii_case(".git"),
        _ => false,
    })
}

fn has_allowed_sqlite_extension(path: &Path) -> bool {
    let Some(ext) = path.extension().and_then(|e| e.to_str()) else {
        return false;
    };
    let lower = ext.to_ascii_lowercase();
    ALLOWED_EXTENSIONS.iter().any(|allowed| *allowed == lower)
}

fn validate_pack_file(raw_path: &str) -> Result<PackCacheKey, String> {
    let trimmed = raw_path.trim();
    if trimmed.is_empty() {
        return Err("REFERENCE_PACK_INVALID_PATH: pack_path must not be empty".into());
    }
    let candidate = Path::new(trimmed);
    if has_blocked_git_component(candidate) {
        return Err(format!(
            "REFERENCE_PACK_DENIED: .git segment is forbidden in '{}'",
            candidate.display()
        ));
    }
    crate::fs_scope::assert_path(candidate, crate::fs_scope::Access::Read)?;
    crate::commands::fs::assert_safe_fs_path(candidate)?;
    if !has_allowed_sqlite_extension(candidate) {
        return Err(format!(
            "REFERENCE_PACK_INVALID_EXTENSION: expected .sqlite/.sqlite3/.db for '{}'",
            candidate.display()
        ));
    }

    let meta = std::fs::symlink_metadata(candidate)
        .ctx_quoted_path("REFERENCE_PACK_NOT_FOUND:", candidate)?;
    if crate::agent_gate_policy::metadata_is_symlink_or_reparse_point(&meta) {
        return Err(format!(
            "REFERENCE_PACK_SYMLINK_DENIED: symlink pack path rejected '{}'",
            candidate.display()
        ));
    }
    if !meta.is_file() {
        return Err(format!(
            "REFERENCE_PACK_NOT_A_FILE: '{}'",
            candidate.display()
        ));
    }

    let canonical_path = std::fs::canonicalize(candidate)
        .ctx_quoted_path("REFERENCE_PACK_CANONICALIZE_FAILED:", candidate)?;
    if has_blocked_git_component(&canonical_path) {
        return Err(format!(
            "REFERENCE_PACK_DENIED: .git canonical path is forbidden in '{}'",
            canonical_path.display()
        ));
    }
    // 复用上方 symlink_metadata 已验证的非符号链接普通文件元数据，避免重复 assert_path 与二次 stat。
    let modified_ns = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map_or(0, |d| d.as_nanos());

    Ok(PackCacheKey {
        canonical_path,
        size_bytes: meta.len(),
        modified_ns,
    })
}

fn open_readonly_pack(path: &Path) -> Result<Connection, String> {
    let flags = OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX;
    let conn = Connection::open_with_flags(path, flags)
        .ctx_quoted_path("REFERENCE_PACK_OPEN_FAILED:", path)?;
    conn.execute_batch(
        "PRAGMA busy_timeout = 5000;
         PRAGMA query_only = ON;
         PRAGMA trusted_schema = OFF;
         PRAGMA mmap_size = 0;
         PRAGMA cache_size = -16384;
         PRAGMA temp_store = MEMORY;",
    )
    .ctx("REFERENCE_PACK_PRAGMA_FAILED")?;
    verify_pack_schema(&conn)?;
    Ok(conn)
}

fn verify_pack_schema(conn: &Connection) -> Result<(), String> {
    let count: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name IN ('wiki_pages', 'wiki_pages_fts')",
            [],
            |row| row.get(0),
        )
        .ctx("REFERENCE_PACK_SCHEMA_CHECK_FAILED")?;
    if count < 2 {
        return Err(
            "REFERENCE_PACK_INVALID_SCHEMA: expected tables 'wiki_pages' and 'wiki_pages_fts'"
                .into(),
        );
    }
    Ok(())
}

fn acquire_cached_pack(raw_path: &str) -> Result<(PackCacheKey, Connection), String> {
    let key = validate_pack_file(raw_path)?;
    let popped = {
        let mut cache = lock_recover(&PACK_CACHE);
        cache
            .iter()
            .position(|entry| entry.key == key)
            .and_then(|idx| cache.remove(idx))
    };

    let conn = match popped {
        Some(handle) => handle.conn,
        None => open_readonly_pack(&key.canonical_path)?,
    };
    Ok((key, conn))
}

fn release_cached_pack(key: PackCacheKey, conn: Connection) {
    let mut cache = lock_recover(&PACK_CACHE);
    while cache.len() >= MAX_CACHED_CONNS {
        cache.pop_front();
    }
    cache.push_back(CachedPackHandle { key, conn });
}

fn truncate_chars(raw: &str, max_chars: usize) -> String {
    let normalized = raw.split_whitespace().collect::<Vec<_>>().join(" ");
    let mut iter = normalized.chars();
    let collected: String = iter.by_ref().take(max_chars).collect();
    if iter.next().is_some() {
        format!("{collected}...")
    } else {
        collected
    }
}

fn build_fts_match_expressions(raw_query: &str) -> Option<(String, Option<String>)> {
    let tokenized = crate::canon::store_state::tokenize_fts_query(raw_query);
    let quoted: Vec<String> = tokenized
        .split_whitespace()
        .filter(|tok| !tok.is_empty())
        .take(MAX_QUERY_TOKENS)
        .map(|tok| format!("\"{}\"", tok.replace('"', "\"\"")))
        .collect();
    if quoted.is_empty() {
        return None;
    }
    let and_expr = quoted.join(" AND ");
    let or_expr = if quoted.len() > 1 {
        Some(quoted.join(" OR "))
    } else {
        None
    };
    Some((and_expr, or_expr))
}

fn normalize_requested_collections(
    collections: Option<Vec<String>>,
) -> Result<Option<Vec<String>>, String> {
    let Some(raw) = collections else {
        return Ok(None);
    };
    let mut cleaned = Vec::new();
    let mut saw_blocked = false;
    for col in raw {
        let trimmed = col.trim().to_ascii_lowercase();
        if trimmed.is_empty() {
            continue;
        }
        if trimmed == "tech" || trimmed == "blocked" {
            saw_blocked = true;
            continue;
        }
        if !cleaned.contains(&trimmed) {
            cleaned.push(trimmed);
        }
    }
    if saw_blocked {
        return Err(
            "REFERENCE_PACK_BLOCKED_COLLECTION: collection 'tech'/'blocked' is forbidden by K-11"
                .into(),
        );
    }
    if cleaned.is_empty() {
        Ok(None)
    } else {
        Ok(Some(cleaned))
    }
}

fn append_page_filters(
    sql: &mut String,
    bind_values: &mut Vec<Value>,
    collections: Option<&[String]>,
    include_drafts: bool,
) {
    if !include_drafts {
        sql.push_str(" AND LOWER(wp.status) != 'draft'");
    }
    if let Some(cols) = collections {
        let placeholders = std::iter::repeat_n("?", cols.len())
            .collect::<Vec<_>>()
            .join(", ");
        sql.push_str(&format!(" AND LOWER(wp.collection) IN ({placeholders})"));
        for col in cols {
            bind_values.push(Value::Text(col.clone()));
        }
    }
}

fn decode_fts_hit_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<ReferencePackHit> {
    let summary: String = row.get(7)?;
    let excerpt: String = row.get(8)?;
    let raw_rank: f64 = row.get(9)?;
    let snippet_source = if summary.trim().is_empty() {
        excerpt.as_str()
    } else {
        summary.as_str()
    };
    let score = if raw_rank < 0.0 {
        -raw_rank
    } else {
        1.0 / (1.0 + raw_rank.abs())
    };
    Ok(ReferencePackHit {
        id: row.get(0)?,
        collection: row.get(1)?,
        title: row.get(2)?,
        slug: row.get(3)?,
        wiki_path: row.get(4)?,
        page_type: row.get(5)?,
        status: row.get(6)?,
        summary: truncate_chars(&summary, SNIPPET_MAX_CHARS),
        snippet: truncate_chars(snippet_source, SNIPPET_MAX_CHARS),
        score,
        trust: "reference_only".to_string(),
    })
}

fn execute_fts_hit_query(
    conn: &Connection,
    sql: &str,
    bind_values: &[Value],
) -> Result<Vec<ReferencePackHit>, String> {
    let mut stmt = conn
        .prepare_cached(sql)
        .ctx("REFERENCE_PACK_PREPARE_FAILED")?;
    let rows = stmt
        .query_map(params_from_iter(bind_values.iter()), decode_fts_hit_row)
        .ctx("REFERENCE_PACK_QUERY_FAILED")?;

    let mut hits = Vec::new();
    for item in rows {
        hits.push(item.ctx("REFERENCE_PACK_ROW_DECODE_FAILED")?);
    }
    Ok(hits)
}

fn execute_fast_fts_hit_query(
    conn: &Connection,
    sql: &str,
    bind_values: &[Value],
) -> Result<(Vec<ReferencePackHit>, usize), String> {
    let mut stmt = conn
        .prepare_cached(sql)
        .ctx("REFERENCE_PACK_PREPARE_FAILED")?;
    let rows = stmt
        .query_map(params_from_iter(bind_values.iter()), |row| {
            let hit = decode_fts_hit_row(row)?;
            let raw_candidate_count: i64 = row.get(10)?;
            Ok((hit, raw_candidate_count.max(0) as usize))
        })
        .ctx("REFERENCE_PACK_QUERY_FAILED")?;

    let mut hits = Vec::new();
    let mut raw_candidate_count = 0usize;
    for item in rows {
        let (hit, cnt) = item.ctx("REFERENCE_PACK_ROW_DECODE_FAILED")?;
        raw_candidate_count = cnt;
        hits.push(hit);
    }
    Ok((hits, raw_candidate_count))
}

fn query_fts_rows(
    conn: &Connection,
    match_expr: &str,
    collections: Option<&[String]>,
    include_drafts: bool,
    limit: usize,
) -> Result<Vec<ReferencePackHit>, String> {
    // 先物化 FTS5 Top-K 候选行再回表过滤，避免大命中集合触发全量 B-tree 随机 IO 与 temp B-tree 排序；
    // 若稀疏命中且 top_fts 未触及 candidate_limit 上限（说明全库匹配已穷尽），则直接返回避免冗余 exact_sql 全表 JOIN；
    // 仅当过滤后 0 命中，或 top_fts 被截断且不足 limit 条时回退 exact_sql 保证无损召回。
    let candidate_limit = limit
        .saturating_mul(FAST_FTS_CANDIDATE_MULTIPLIER)
        .clamp(FAST_FTS_CANDIDATE_MIN, FAST_FTS_CANDIDATE_MAX);
    let mut fast_sql = String::from(
        "WITH top_fts AS MATERIALIZED (
             SELECT rowid, bm25(wiki_pages_fts, 4.0, 2.0, 1.0) AS rank
             FROM wiki_pages_fts
             WHERE wiki_pages_fts MATCH ?
             ORDER BY rank ASC
             LIMIT ?
         )
         SELECT wp.id, wp.collection, wp.title, wp.slug, wp.wiki_path, wp.page_type, wp.status,
                wp.summary, SUBSTR(wp.content, 1, 600) AS excerpt,
                top_fts.rank AS rank,
                (SELECT COUNT(*) FROM top_fts) AS raw_candidate_count
         FROM top_fts
         JOIN wiki_pages wp ON wp.rowid_id = top_fts.rowid
         WHERE LOWER(wp.collection) NOT IN ('tech', 'blocked')",
    );
    let mut fast_binds: Vec<Value> = vec![
        Value::Text(match_expr.to_string()),
        Value::Integer(candidate_limit as i64),
    ];
    append_page_filters(&mut fast_sql, &mut fast_binds, collections, include_drafts);
    fast_sql.push_str(" ORDER BY top_fts.rank ASC LIMIT ?");
    fast_binds.push(Value::Integer(limit as i64));

    let (fast_hits, raw_candidate_count) =
        execute_fast_fts_hit_query(conn, &fast_sql, &fast_binds)?;
    if fast_hits.len() >= limit || (!fast_hits.is_empty() && raw_candidate_count < candidate_limit)
    {
        return Ok(fast_hits);
    }

    let mut exact_sql = String::from(
        "SELECT wp.id, wp.collection, wp.title, wp.slug, wp.wiki_path, wp.page_type, wp.status,
                wp.summary, SUBSTR(wp.content, 1, 600) AS excerpt,
                bm25(wiki_pages_fts, 4.0, 2.0, 1.0) AS rank
         FROM wiki_pages_fts
         JOIN wiki_pages wp ON wp.rowid_id = wiki_pages_fts.rowid
         WHERE wiki_pages_fts MATCH ?
           AND LOWER(wp.collection) NOT IN ('tech', 'blocked')",
    );
    let mut exact_binds: Vec<Value> = vec![Value::Text(match_expr.to_string())];
    append_page_filters(
        &mut exact_sql,
        &mut exact_binds,
        collections,
        include_drafts,
    );
    exact_sql.push_str(" ORDER BY rank ASC LIMIT ?");
    exact_binds.push(Value::Integer(limit as i64));

    execute_fts_hit_query(conn, &exact_sql, &exact_binds)
}

pub(crate) fn inspect_pack_sync(pack_path: &str) -> Result<ReferencePackInspectResult, String> {
    let (key, conn) = acquire_cached_pack(pack_path)?;
    let outcome = (|| -> Result<ReferencePackInspectResult, String> {
        let mut meta = BTreeMap::<String, String>::new();
        if let Ok(mut stmt) = conn.prepare_cached("SELECT key, value FROM pack_meta") {
            if let Ok(rows) =
                stmt.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))
            {
                for row in rows.flatten() {
                    meta.insert(row.0, row.1);
                }
            }
        }

        let mut collection_counts = BTreeMap::new();
        let mut total_pages: u64 = 0;
        let mut stmt = conn
            .prepare_cached(
                "SELECT collection, COUNT(*) FROM wiki_pages GROUP BY collection ORDER BY collection ASC",
            )
            .ctx("REFERENCE_PACK_COUNT_FAILED")?;
        let rows = stmt
            .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?)))
            .ctx("REFERENCE_PACK_COUNT_QUERY_FAILED")?;
        for row in rows {
            let (col, cnt) = row.ctx("REFERENCE_PACK_COUNT_ROW_FAILED")?;
            if col.eq_ignore_ascii_case("tech") || col.eq_ignore_ascii_case("blocked") {
                continue;
            }
            let ucnt = u64::try_from(cnt.max(0)).unwrap_or(0);
            total_pages = total_pages.saturating_add(ucnt);
            collection_counts.insert(col, ucnt);
        }

        Ok(ReferencePackInspectResult {
            pack_path: key.canonical_path.to_string_lossy().into_owned(),
            pack_id: meta
                .get("pack_id")
                .map(String::as_str)
                .unwrap_or("unknown")
                .to_string(),
            schema_version: meta
                .get("schema_version")
                .map(String::as_str)
                .unwrap_or("reference-pack/1.0")
                .to_string(),
            total_pages,
            size_bytes: key.size_bytes,
            collection_counts,
            built_at: meta.get("built_at").cloned(),
        })
    })();
    if outcome.is_ok() {
        release_cached_pack(key, conn);
    }
    outcome
}

pub(crate) fn search_pack_sync(
    pack_path: &str,
    query: &str,
    collections: Option<Vec<String>>,
    limit: Option<usize>,
    include_drafts: Option<bool>,
) -> Result<ReferencePackSearchResult, String> {
    let t0 = Instant::now();
    let effective_limit = limit
        .unwrap_or(DEFAULT_SEARCH_LIMIT)
        .clamp(1, MAX_SEARCH_LIMIT);
    let allowed_collections = normalize_requested_collections(collections)?;
    let include_drafts_flag = include_drafts.unwrap_or(false);

    let Some((and_expr, or_expr)) = build_fts_match_expressions(query) else {
        // 即使空查询也校验作用域和文件有效性与否，防止盲探路径存在性。
        let (key, conn) = acquire_cached_pack(pack_path)?;
        let canonical = key.canonical_path.to_string_lossy().into_owned();
        release_cached_pack(key, conn);
        return Ok(ReferencePackSearchResult {
            pack_path: canonical,
            query: query.to_string(),
            match_mode: "empty".to_string(),
            elapsed_ms: t0.elapsed().as_secs_f64() * 1000.0,
            hits: Vec::new(),
        });
    };

    let (key, conn) = acquire_cached_pack(pack_path)?;
    let outcome = (|| -> Result<ReferencePackSearchResult, String> {
        let mut hits = query_fts_rows(
            &conn,
            &and_expr,
            allowed_collections.as_deref(),
            include_drafts_flag,
            effective_limit,
        )?;
        let mut match_mode = "and";

        if hits.len() < effective_limit.min(3) {
            if let Some(or_q) = or_expr.as_deref() {
                let mut seen: HashSet<String> = hits.iter().map(|h| h.id.clone()).collect();
                let fallback = query_fts_rows(
                    &conn,
                    or_q,
                    allowed_collections.as_deref(),
                    include_drafts_flag,
                    effective_limit,
                )?;
                if !fallback.is_empty() {
                    match_mode = if hits.is_empty() { "or" } else { "and+or" };
                    for item in fallback {
                        if seen.insert(item.id.clone()) {
                            hits.push(item);
                            if hits.len() >= effective_limit {
                                break;
                            }
                        }
                    }
                }
            }
        }

        Ok(ReferencePackSearchResult {
            pack_path: key.canonical_path.to_string_lossy().into_owned(),
            query: query.to_string(),
            match_mode: match_mode.to_string(),
            elapsed_ms: t0.elapsed().as_secs_f64() * 1000.0,
            hits,
        })
    })();
    if outcome.is_ok() {
        release_cached_pack(key, conn);
    }
    outcome
}

/// Inspect metadata and collection distribution of a local read-only SQLite reference pack.
#[tauri::command]
pub async fn reference_pack_inspect(
    pack_path: String,
) -> Result<ReferencePackInspectResult, String> {
    crate::panic_guard::run_guarded_async("reference_pack_inspect", async move {
        crate::app_lock::require_unlocked_async().await?;
        crate::panic_guard::run_guarded_blocking("reference_pack_inspect", move || {
            inspect_pack_sync(&pack_path)
        })
        .await
    })
    .await
}

/// Search a local read-only SQLite FTS5 reference pack using CJK bigram + ASCII BM25 matching.
#[tauri::command]
pub async fn reference_pack_search(
    pack_path: String,
    query: String,
    collections: Option<Vec<String>>,
    limit: Option<usize>,
    include_drafts: Option<bool>,
) -> Result<ReferencePackSearchResult, String> {
    crate::panic_guard::run_guarded_async("reference_pack_search", async move {
        crate::app_lock::require_unlocked_async().await?;
        crate::panic_guard::run_guarded_blocking("reference_pack_search", move || {
            search_pack_sync(&pack_path, &query, collections, limit, include_drafts)
        })
        .await
    })
    .await
}

#[cfg(test)]
#[path = "reference_pack_tests.rs"]
mod tests;

#[cfg(test)]
#[path = "reference_pack_w3c6_tests.rs"]
mod w3c6_tests;
