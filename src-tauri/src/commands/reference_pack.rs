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
        .map_err(|e| format!("REFERENCE_PACK_NOT_FOUND: '{}': {e}", candidate.display()))?;
    if meta.file_type().is_symlink() {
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

    let canonical_path = std::fs::canonicalize(candidate).map_err(|e| {
        format!(
            "REFERENCE_PACK_CANONICALIZE_FAILED: '{}': {e}",
            candidate.display()
        )
    })?;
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
        .map_err(|e| format!("REFERENCE_PACK_OPEN_FAILED: '{}': {e}", path.display()))?;
    conn.execute_batch(
        "PRAGMA busy_timeout = 5000;
         PRAGMA query_only = ON;
         PRAGMA trusted_schema = OFF;
         PRAGMA mmap_size = 0;
         PRAGMA cache_size = -16384;
         PRAGMA temp_store = MEMORY;",
    )
    .map_err(|e| format!("REFERENCE_PACK_PRAGMA_FAILED: {e}"))?;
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
        .map_err(|e| format!("REFERENCE_PACK_SCHEMA_CHECK_FAILED: {e}"))?;
    if count < 2 {
        return Err(
            "REFERENCE_PACK_INVALID_SCHEMA: expected tables 'wiki_pages' and 'wiki_pages_fts'"
                .into(),
        );
    }
    Ok(())
}

fn with_cached_pack<R>(
    raw_path: &str,
    f: impl FnOnce(&Connection, &PackCacheKey) -> Result<R, String>,
) -> Result<R, String> {
    let key = validate_pack_file(raw_path)?;
    let popped = {
        let mut cache = PACK_CACHE
            .lock()
            .map_err(|_| "REFERENCE_PACK_CACHE_POISONED".to_string())?;
        cache
            .iter()
            .position(|entry| entry.key == key)
            .and_then(|idx| cache.remove(idx))
    };

    let conn = match popped {
        Some(handle) => handle.conn,
        None => open_readonly_pack(&key.canonical_path)?,
    };

    let outcome = f(&conn, &key);
    if outcome.is_ok() {
        if let Ok(mut cache) = PACK_CACHE.lock() {
            while cache.len() >= MAX_CACHED_CONNS {
                cache.pop_front();
            }
            cache.push_back(CachedPackHandle { key, conn });
        }
    }
    outcome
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
        .map_err(|e| format!("REFERENCE_PACK_PREPARE_FAILED: {e}"))?;
    let rows = stmt
        .query_map(params_from_iter(bind_values.iter()), decode_fts_hit_row)
        .map_err(|e| format!("REFERENCE_PACK_QUERY_FAILED: {e}"))?;

    let mut hits = Vec::new();
    for item in rows {
        hits.push(item.map_err(|e| format!("REFERENCE_PACK_ROW_DECODE_FAILED: {e}"))?);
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
        .map_err(|e| format!("REFERENCE_PACK_PREPARE_FAILED: {e}"))?;
    let rows = stmt
        .query_map(params_from_iter(bind_values.iter()), |row| {
            let hit = decode_fts_hit_row(row)?;
            let raw_candidate_count: i64 = row.get(10)?;
            Ok((hit, raw_candidate_count.max(0) as usize))
        })
        .map_err(|e| format!("REFERENCE_PACK_QUERY_FAILED: {e}"))?;

    let mut hits = Vec::new();
    let mut raw_candidate_count = 0usize;
    for item in rows {
        let (hit, cnt) = item.map_err(|e| format!("REFERENCE_PACK_ROW_DECODE_FAILED: {e}"))?;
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
    with_cached_pack(pack_path, |conn, key| {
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
            .prepare_cached("SELECT collection, COUNT(*) FROM wiki_pages GROUP BY collection ORDER BY collection ASC")
            .map_err(|e| format!("REFERENCE_PACK_COUNT_FAILED: {e}"))?;
        let rows = stmt
            .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?)))
            .map_err(|e| format!("REFERENCE_PACK_COUNT_QUERY_FAILED: {e}"))?;
        for row in rows {
            let (col, cnt) = row.map_err(|e| format!("REFERENCE_PACK_COUNT_ROW_FAILED: {e}"))?;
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
                .cloned()
                .unwrap_or_else(|| "unknown".to_string()),
            schema_version: meta
                .get("schema_version")
                .cloned()
                .unwrap_or_else(|| "reference-pack/1.0".to_string()),
            total_pages,
            size_bytes: key.size_bytes,
            collection_counts,
            built_at: meta.get("built_at").cloned(),
        })
    })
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
        let canonical = with_cached_pack(pack_path, |_conn, key| {
            Ok(key.canonical_path.to_string_lossy().into_owned())
        })?;
        return Ok(ReferencePackSearchResult {
            pack_path: canonical,
            query: query.to_string(),
            match_mode: "empty".to_string(),
            elapsed_ms: t0.elapsed().as_secs_f64() * 1000.0,
            hits: Vec::new(),
        });
    };

    with_cached_pack(pack_path, |conn, key| {
        let mut hits = query_fts_rows(
            conn,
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
                    conn,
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
    })
}

/// Inspect metadata and collection distribution of a local read-only SQLite reference pack.
#[tauri::command]
pub async fn reference_pack_inspect(
    pack_path: String,
) -> Result<ReferencePackInspectResult, String> {
    crate::panic_guard::run_guarded_async("reference_pack_inspect", async move {
        crate::app_lock::require_unlocked_async().await?;
        tokio::task::spawn_blocking(move || {
            crate::panic_guard::run_guarded("reference_pack_inspect", || {
                inspect_pack_sync(&pack_path)
            })
        })
        .await
        .map_err(|e| format!("REFERENCE_PACK_TASK_JOIN_ERROR: {e}"))?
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
        tokio::task::spawn_blocking(move || {
            crate::panic_guard::run_guarded("reference_pack_search", || {
                search_pack_sync(&pack_path, &query, collections, limit, include_drafts)
            })
        })
        .await
        .map_err(|e| format!("REFERENCE_PACK_TASK_JOIN_ERROR: {e}"))?
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicU64, Ordering};

    static NEXT_TEST_ID: AtomicU64 = AtomicU64::new(1);

    fn temp_pack_path(label: &str, ext: &str) -> PathBuf {
        let id = NEXT_TEST_ID.fetch_add(1, Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!(
            "nb_refpack_test_{}_{}_{}",
            std::process::id(),
            id,
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        dir.join(format!("{label}.{ext}"))
    }

    fn seed_test_pack(path: &Path) {
        let conn = Connection::open(path).unwrap();
        conn.execute_batch(
            "CREATE TABLE pack_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
             CREATE TABLE wiki_pages (
               rowid_id INTEGER PRIMARY KEY AUTOINCREMENT,
               id TEXT NOT NULL UNIQUE,
               collection TEXT NOT NULL,
               kb_id TEXT NOT NULL,
               kb_name TEXT NOT NULL,
               slug TEXT NOT NULL,
               title TEXT NOT NULL,
               page_type TEXT NOT NULL,
               status TEXT NOT NULL,
               wiki_path TEXT NOT NULL,
               category_path TEXT NOT NULL,
               summary TEXT NOT NULL,
               content TEXT NOT NULL,
               aliases TEXT NOT NULL,
               updated_at TEXT NOT NULL
             );
             CREATE VIRTUAL TABLE wiki_pages_fts USING fts5(
               title_tokens, summary_tokens, content_tokens, content='', detail='column'
             );
             INSERT INTO pack_meta(key, value) VALUES
               ('pack_id', 'weknora-wiki-v1'),
               ('schema_version', 'reference-pack/1.0'),
               ('built_at', '2026-12-03T05:00:00Z');",
        )
        .unwrap();

        let rows = [
            (
                "p1",
                "craft",
                "冲突与悬念",
                "章节开头三行内必须抛出核心冲突与信息差悬念。",
                "长篇网文黄金三章冲突节奏控制与微悬念钩子设计。",
                "published",
            ),
            (
                "p2",
                "world_ref",
                "唐朝官制",
                "三省六部制与科举取士流程梳理。",
                "中书门下尚书三省分工与吏户礼兵刑工六部职掌。",
                "published",
            ),
            (
                "p3",
                "stem_ref",
                "量子力学基础",
                "薛定谔方程与波函数概率诠释。",
                "量子力学中的态叠加原理与测量坍缩。",
                "published",
            ),
            (
                "p4",
                "tech",
                "内部架构文档",
                "Rust内部IPC签名与私钥管理",
                "tech collection contraband must never leak",
                "published",
            ),
            (
                "p5",
                "craft",
                "草稿悬念模板",
                "未发布草稿冲突",
                "draft conflict sample",
                "draft",
            ),
        ];

        for (id, col, title, summary, content, status) in rows {
            conn.execute(
                "INSERT INTO wiki_pages (
                   id, collection, kb_id, kb_name, slug, title, page_type, status,
                   wiki_path, category_path, summary, content, aliases, updated_at
                 ) VALUES (?, ?, 'kb1', 'KB', ?, ?, 'concept', ?, ?, '[]', ?, ?, '[]', '')",
                rusqlite::params![
                    id,
                    col,
                    id,
                    title,
                    status,
                    format!("concept/{id}"),
                    summary,
                    content
                ],
            )
            .unwrap();
            let rowid = conn.last_insert_rowid();
            let t_tok = crate::canon::store_state::tokenize_fts_cjk(title);
            let s_tok = crate::canon::store_state::tokenize_fts_cjk(summary);
            let c_tok = crate::canon::store_state::tokenize_fts_cjk(content);
            conn.execute(
                "INSERT INTO wiki_pages_fts(rowid, title_tokens, summary_tokens, content_tokens) VALUES (?, ?, ?, ?)",
                rusqlite::params![rowid, t_tok, s_tok, c_tok],
            )
            .unwrap();
        }
    }

    #[test]
    fn reference_pack_inspect_excludes_tech_and_reads_meta() {
        let path = temp_pack_path("inspect", "sqlite");
        seed_test_pack(&path);
        let res = inspect_pack_sync(path.to_str().unwrap()).unwrap();
        assert_eq!(res.pack_id, "weknora-wiki-v1");
        assert!(!res.collection_counts.contains_key("tech"));
        assert_eq!(res.collection_counts.get("craft"), Some(&2));
        assert_eq!(res.collection_counts.get("world_ref"), Some(&1));
        assert_eq!(res.collection_counts.get("stem_ref"), Some(&1));
        assert_eq!(res.total_pages, 4);
    }

    #[test]
    fn reference_pack_search_supports_cjk_bigrams_collection_filter_and_k11() {
        let path = temp_pack_path("search", "sqlite");
        seed_test_pack(&path);

        let craft_hits = search_pack_sync(
            path.to_str().unwrap(),
            "核心冲突 悬念",
            Some(vec!["craft".to_string()]),
            Some(5),
            Some(false),
        )
        .unwrap();
        assert_eq!(craft_hits.hits.len(), 1);
        assert_eq!(craft_hits.hits[0].id, "p1");
        assert_eq!(craft_hits.hits[0].trust, "reference_only");

        let stem_hits = search_pack_sync(
            path.to_str().unwrap(),
            "薛定谔方程",
            Some(vec!["stem_ref".to_string()]),
            Some(5),
            Some(false),
        )
        .unwrap();
        assert_eq!(stem_hits.hits.len(), 1);
        assert_eq!(stem_hits.hits[0].id, "p3");

        let blocked_err = search_pack_sync(
            path.to_str().unwrap(),
            "内部架构",
            Some(vec!["tech".to_string()]),
            Some(5),
            Some(false),
        )
        .unwrap_err();
        assert!(blocked_err.contains("REFERENCE_PACK_BLOCKED_COLLECTION"));

        // Even unfiltered searches must never emit tech hits
        let unfiltered = search_pack_sync(
            path.to_str().unwrap(),
            "contraband Rust",
            None,
            Some(10),
            Some(true),
        )
        .unwrap();
        assert!(unfiltered.hits.iter().all(|h| h.collection != "tech"));
    }

    #[test]
    fn reference_pack_search_handles_and_to_or_fallback_and_fts_operators_safely() {
        let path = temp_pack_path("fallback", "sqlite");
        seed_test_pack(&path);

        let res = search_pack_sync(
            path.to_str().unwrap(),
            "官制 NEAR NOT \"()*^ 不存在词汇",
            None,
            Some(5),
            Some(false),
        )
        .unwrap();
        assert!(!res.hits.is_empty());
        assert_eq!(res.hits[0].id, "p2");
        assert_eq!(res.match_mode, "or");
    }

    #[test]
    fn reference_pack_enforces_fs_scope_and_extension_guards() {
        let path = temp_pack_path("scoped", "sqlite");
        seed_test_pack(&path);

        crate::fs_scope::with_test_scope_override(true, None, || {
            let err = inspect_pack_sync(path.to_str().unwrap()).unwrap_err();
            assert!(err.contains("FS_SCOPE_DENIED"));

            crate::fs_scope::grant_open_file(&path).unwrap();
            let ok = inspect_pack_sync(path.to_str().unwrap()).unwrap();
            assert_eq!(ok.pack_id, "weknora-wiki-v1");
        });

        let bad_ext = temp_pack_path("wrong", "txt");
        std::fs::write(&bad_ext, "not sqlite").unwrap();
        let ext_err = inspect_pack_sync(bad_ext.to_str().unwrap()).unwrap_err();
        assert!(ext_err.contains("REFERENCE_PACK_INVALID_EXTENSION"));

        // Mixed K-11 collection requests like ["craft", "tech"] must reject identically to TS
        let mixed_err = search_pack_sync(
            path.to_str().unwrap(),
            "悬念",
            Some(vec!["craft".to_string(), "tech".to_string()]),
            Some(5),
            Some(false),
        )
        .unwrap_err();
        assert!(mixed_err.contains("REFERENCE_PACK_BLOCKED_COLLECTION"));

        // Trailing-dot .git segment on Windows must be rejected
        assert!(has_blocked_git_component(Path::new(
            "C:/proj/.git./pack.sqlite"
        )));
        let git_err = inspect_pack_sync("C:/proj/.git./pack.sqlite").unwrap_err();
        assert!(git_err.contains("REFERENCE_PACK_DENIED"));

        // Spoofed VIEWs masquerading as wiki_pages must fail verify_pack_schema
        let spoof = temp_pack_path("spoof_view", "sqlite");
        {
            let sconn = Connection::open(&spoof).unwrap();
            sconn
                .execute_batch(
                    "CREATE TABLE dummy(x INT);
                     CREATE VIEW wiki_pages AS SELECT x FROM dummy;
                     CREATE VIEW wiki_pages_fts AS SELECT x FROM dummy;",
                )
                .unwrap();
        }
        let view_err = inspect_pack_sync(spoof.to_str().unwrap()).unwrap_err();
        assert!(view_err.contains("REFERENCE_PACK_INVALID_SCHEMA"));
    }

    #[test]
    fn test_sparse_collection_triggers_exact_fallback_without_recall_loss() {
        let path = temp_pack_path("sparse_fallback", "sqlite");
        seed_test_pack(&path);
        let conn = Connection::open(&path).unwrap();
        let insert_doc = |id: &str, col: &str, title: &str, summary: &str, content: &str| {
            conn.execute(
                "INSERT INTO wiki_pages (
                   id, collection, kb_id, kb_name, slug, title, page_type, status,
                   wiki_path, category_path, summary, content, aliases, updated_at
                 ) VALUES (?, ?, 'kb1', 'KB', ?, ?, 'concept', 'published', ?, '[]', ?, ?, '[]', '')",
                rusqlite::params![
                    id,
                    col,
                    id,
                    title,
                    format!("{col}/{id}"),
                    summary,
                    content
                ],
            )
            .unwrap();
            let rowid = conn.last_insert_rowid();
            let t_tok = crate::canon::store_state::tokenize_fts_cjk(title);
            let s_tok = crate::canon::store_state::tokenize_fts_cjk(summary);
            let c_tok = crate::canon::store_state::tokenize_fts_cjk(content);
            conn.execute(
                "INSERT INTO wiki_pages_fts(rowid, title_tokens, summary_tokens, content_tokens) VALUES (?, ?, ?, ?)",
                rusqlite::params![rowid, t_tok, s_tok, c_tok],
            )
            .unwrap();
        };

        // 95 篇在 title+summary+content 高频命中“稀疏词汇”的 corpus 文档占满 Top-80
        for idx in 0..95 {
            let id = format!("c_{idx}");
            insert_doc(
                &id,
                "corpus",
                "稀疏词汇 高频词条",
                "稀疏词汇 高频摘要",
                "稀疏词汇 稀疏词汇 语料正文",
            );
        }
        // 仅 2 篇 lexicon 文档在 content 低权命中“稀疏词汇”，必落于全局 Top-80 之外
        insert_doc(
            "lex_1",
            "lexicon",
            "无关联标题一",
            "普通辞书条目",
            "正文末尾附注：稀疏词汇 补充词条，其余为大量无关衬字用于稀释长度。",
        );
        insert_doc(
            "lex_2",
            "lexicon",
            "无关联标题二",
            "另一条辞书",
            "同样只在正文出现的 稀疏词汇 记录。",
        );
        drop(conn);

        let res = search_pack_sync(
            path.to_str().unwrap(),
            "稀疏词汇",
            Some(vec!["lexicon".to_string()]),
            Some(5),
            Some(false),
        )
        .unwrap();
        let ids: Vec<&str> = res.hits.iter().map(|h| h.id.as_str()).collect();
        assert_eq!(ids.len(), 2);
        assert!(ids.contains(&"lex_1"));
        assert!(ids.contains(&"lex_2"));
    }

    #[test]
    #[ignore = "Requires live D:\\writing\\_reference-packs\\corpus-165k-bm25.sqlite built by Phase 2B"]
    fn bench_real_corpus_165k_bm25_pack_via_reference_pack_search() {
        let pack_path = "D:/writing/_reference-packs/corpus-165k-bm25.sqlite";
        let path_obj = Path::new(pack_path);
        assert!(
            path_obj.exists(),
            "missing Phase 2B SQLite pack at {pack_path}"
        );

        crate::fs_scope::with_test_scope_override(true, None, || {
            crate::fs_scope::grant_open_file(path_obj).unwrap();

            let inspected = inspect_pack_sync(pack_path).unwrap();
            assert_eq!(inspected.pack_id, "corpus-165k-bm25");
            assert!(
                inspected.total_pages >= 100_000,
                "expected >= 100k docs, got {}",
                inspected.total_pages
            );
            assert!(
                inspected.size_bytes <= 6_227_702_579,
                "expected <= 5.8 GiB, got {} bytes",
                inspected.size_bytes
            );
            assert!(!inspected.collection_counts.contains_key("tech"));
            assert!(!inspected.collection_counts.contains_key("blocked"));

            let cases: [(&str, &str); 4] = [
                ("宗廟 祭祀", "corpus"),
                ("长安 明月", "corpus"),
                ("同义词 成语", "lexicon"),
                ("克苏鲁 神话", "world_ref"),
            ];

            // Warmup read cache before timed iterations
            let _ = search_pack_sync(pack_path, cases[0].0, None, Some(10), Some(false)).unwrap();

            for (query, col) in cases {
                let cols = Some(vec![col.to_string()]);
                let mut timings = Vec::with_capacity(10);
                let mut last_hits = 0usize;
                let mut top_title = String::new();
                for _ in 0..10 {
                    let t0 = Instant::now();
                    let res =
                        search_pack_sync(pack_path, query, cols.clone(), Some(10), Some(false))
                            .unwrap();
                    timings.push(t0.elapsed().as_secs_f64() * 1000.0);
                    assert!(res
                        .hits
                        .iter()
                        .all(|h| h.collection != "tech" && h.collection != "blocked"));
                    last_hits = res.hits.len();
                    top_title = res
                        .hits
                        .first()
                        .map(|h| h.title.clone())
                        .unwrap_or_default();
                }
                timings.sort_by(|a, b| a.total_cmp(b));
                let median_ms = timings[timings.len() / 2];
                println!(
                    "[rust-bench] query=\"{query}\" col={col} hits={last_hits} median_ms={median_ms:.2} top=\"{top_title}\""
                );
                assert!(last_hits > 0, "expected hits > 0 for query {query}");
                assert!(
                    median_ms < 25.0,
                    "expected median_ms < 25ms for {query}, got {median_ms:.2}ms"
                );
            }
            println!(
                "[rust-bench] total_pages={} size_bytes={} size_gib={:.3} counts={:?}",
                inspected.total_pages,
                inspected.size_bytes,
                inspected.size_bytes as f64 / 1_073_741_824.0,
                inspected.collection_counts
            );
        });
    }
}

#[cfg(test)]
mod w30_coverage_tests {
    use super::*;

    struct TempDirGuard {
        path: PathBuf,
    }

    impl TempDirGuard {
        fn new(tag: &str) -> Self {
            let path = std::env::temp_dir().join(format!(
                "nb-w30-refpack-{tag}-{}-{}",
                std::process::id(),
                uuid::Uuid::new_v4().simple()
            ));
            std::fs::create_dir_all(&path).expect("create temp dir");
            Self { path }
        }
    }

    impl Drop for TempDirGuard {
        fn drop(&mut self) {
            if let Ok(mut cache) = PACK_CACHE.lock() {
                if let Ok(canon) = std::fs::canonicalize(&self.path) {
                    cache.retain(|h| !h.key.canonical_path.starts_with(&canon));
                }
            }
            let _ = std::fs::remove_dir_all(&self.path);
        }
    }

    fn create_pack(path: &Path, with_meta: bool, docs: &[(&str, &str, &str, &str, &str, &str)]) {
        let conn = Connection::open(path).unwrap();
        if with_meta {
            conn.execute_batch(
                "CREATE TABLE pack_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
                 INSERT INTO pack_meta(key, value) VALUES
                   ('pack_id', 'w30-pack'),
                   ('schema_version', 'reference-pack/2.0'),
                   ('built_at', '2026-12-09T00:00:00Z');",
            )
            .unwrap();
        }
        conn.execute_batch(
            "CREATE TABLE wiki_pages (
               rowid_id INTEGER PRIMARY KEY AUTOINCREMENT,
               id TEXT NOT NULL UNIQUE,
               collection TEXT NOT NULL,
               kb_id TEXT NOT NULL,
               kb_name TEXT NOT NULL,
               slug TEXT NOT NULL,
               title TEXT NOT NULL,
               page_type TEXT NOT NULL,
               status TEXT NOT NULL,
               wiki_path TEXT NOT NULL,
               category_path TEXT NOT NULL,
               summary TEXT NOT NULL,
               content TEXT NOT NULL,
               aliases TEXT NOT NULL,
               updated_at TEXT NOT NULL
             );
             CREATE VIRTUAL TABLE wiki_pages_fts USING fts5(
               title_tokens, summary_tokens, content_tokens, content='', detail='column'
             );",
        )
        .unwrap();
        for (id, col, title, summary, content, status) in docs {
            conn.execute(
                "INSERT INTO wiki_pages (
                   id, collection, kb_id, kb_name, slug, title, page_type, status,
                   wiki_path, category_path, summary, content, aliases, updated_at
                 ) VALUES (?, ?, 'kb', 'KB', ?, ?, 'concept', ?, ?, '[]', ?, ?, '[]', '')",
                rusqlite::params![
                    id,
                    col,
                    id,
                    title,
                    status,
                    format!("{col}/{id}"),
                    summary,
                    content
                ],
            )
            .unwrap();
            let rowid = conn.last_insert_rowid();
            let t_tok = crate::canon::store_state::tokenize_fts_cjk(title);
            let s_tok = crate::canon::store_state::tokenize_fts_cjk(summary);
            let c_tok = crate::canon::store_state::tokenize_fts_cjk(content);
            conn.execute(
                "INSERT INTO wiki_pages_fts(rowid, title_tokens, summary_tokens, content_tokens) VALUES (?, ?, ?, ?)",
                rusqlite::params![rowid, t_tok, s_tok, c_tok],
            )
            .unwrap();
        }
    }

    #[test]
    fn dto_roundtrips_and_pure_helpers_cover_edges() {
        let mut counts = BTreeMap::new();
        counts.insert("craft".to_string(), 3);
        let inspect = ReferencePackInspectResult {
            pack_path: "/tmp/p.sqlite".to_string(),
            pack_id: "id".to_string(),
            schema_version: "1.0".to_string(),
            total_pages: 3,
            size_bytes: 128,
            collection_counts: counts,
            built_at: Some("2026-12-09T00:00:00Z".to_string()),
        };
        let inspect_rt: ReferencePackInspectResult =
            serde_json::from_str(&serde_json::to_string(&inspect).unwrap()).unwrap();
        assert_eq!(inspect_rt.pack_id, inspect.clone().pack_id);
        assert!(format!("{inspect:?}").contains("pack_id"));

        let hit = ReferencePackHit {
            id: "h1".to_string(),
            collection: "craft".to_string(),
            title: "T".to_string(),
            slug: "s".to_string(),
            wiki_path: "craft/h1".to_string(),
            page_type: "concept".to_string(),
            status: "published".to_string(),
            summary: "sum".to_string(),
            snippet: "snip".to_string(),
            score: 0.75,
            trust: "reference_only".to_string(),
        };
        let hit_rt: ReferencePackHit =
            serde_json::from_str(&serde_json::to_string(&hit).unwrap()).unwrap();
        assert_eq!(hit_rt.id, hit.clone().id);
        assert!(format!("{hit:?}").contains("reference_only"));

        let search = ReferencePackSearchResult {
            pack_path: "/tmp/p.sqlite".to_string(),
            query: "q".to_string(),
            match_mode: "and+or".to_string(),
            elapsed_ms: 1.2,
            hits: vec![hit],
        };
        let search_rt: ReferencePackSearchResult =
            serde_json::from_str(&serde_json::to_string(&search).unwrap()).unwrap();
        assert_eq!(search_rt.match_mode, search.clone().match_mode);
        assert!(format!("{search:?}").contains("and+or"));

        let k1 = PackCacheKey {
            canonical_path: PathBuf::from("/a.sqlite"),
            size_bytes: 10,
            modified_ns: 20,
        };
        let k2 = k1.clone();
        assert!(k1 == k2);

        // 扩展名与 .git 检测
        assert!(has_allowed_sqlite_extension(Path::new("a.sqlite")));
        assert!(has_allowed_sqlite_extension(Path::new("a.SQLITE3")));
        assert!(has_allowed_sqlite_extension(Path::new("a.db")));
        assert!(!has_allowed_sqlite_extension(Path::new("a.txt")));
        assert!(!has_allowed_sqlite_extension(Path::new("noext")));
        assert!(has_blocked_git_component(Path::new("C:/p/.GIT /x.sqlite")));
        assert!(!has_blocked_git_component(Path::new(
            "C:/p/github/x.sqlite"
        )));

        // truncate_chars
        assert_eq!(
            truncate_chars("  alpha \t beta \n gamma  ", 40),
            "alpha beta gamma"
        );
        assert_eq!(truncate_chars("hello world", 5), "hello...");

        // build_fts_match_expressions
        assert!(build_fts_match_expressions("   \t\n ").is_none());
        let (punct_and, punct_or) = build_fts_match_expressions("!@#$%").unwrap();
        assert_eq!(punct_and, "\"!@#$%\"");
        assert!(punct_or.is_none());
        let (esc_and, esc_or) = build_fts_match_expressions("a\"b").unwrap();
        assert_eq!(esc_and, "\"a\" AND \"b\"");
        assert_eq!(esc_or.as_deref(), Some("\"a\" OR \"b\""));
        let (s_and, s_or) = build_fts_match_expressions("alpha").unwrap();
        assert_eq!(s_and, "\"alpha\"");
        assert!(s_or.is_none());
        let many = (0..22)
            .map(|i| format!("word{i}"))
            .collect::<Vec<_>>()
            .join(" ");
        let (m_and, m_or) = build_fts_match_expressions(&many).unwrap();
        assert_eq!(m_and.matches(" AND ").count(), MAX_QUERY_TOKENS - 1);
        assert!(m_or.is_some());

        // normalize_requested_collections
        assert_eq!(normalize_requested_collections(None).unwrap(), None);
        assert_eq!(
            normalize_requested_collections(Some(vec!["  ".into(), "".into()])).unwrap(),
            None
        );
        assert_eq!(
            normalize_requested_collections(Some(vec![
                "Craft".into(),
                "craft".into(),
                "WORLD_REF".into()
            ]))
            .unwrap(),
            Some(vec!["craft".to_string(), "world_ref".to_string()])
        );
        assert!(
            normalize_requested_collections(Some(vec!["blocked".into()]))
                .unwrap_err()
                .contains("REFERENCE_PACK_BLOCKED_COLLECTION")
        );
    }

    #[test]
    fn validation_cache_eviction_and_query_error_paths() {
        let tmp = TempDirGuard::new("val-cache");
        crate::fs_scope::with_test_scope_override(false, None, || {
            assert!(validate_pack_file("   ")
                .err()
                .unwrap()
                .contains("REFERENCE_PACK_INVALID_PATH"));
            assert!(
                validate_pack_file(&tmp.path.join("missing.sqlite").to_string_lossy())
                    .err()
                    .unwrap()
                    .contains("REFERENCE_PACK_NOT_FOUND")
            );
            let dir_pack = tmp.path.join("folder.sqlite");
            std::fs::create_dir_all(&dir_pack).unwrap();
            assert!(validate_pack_file(&dir_pack.to_string_lossy())
                .err()
                .unwrap()
                .contains("REFERENCE_PACK_NOT_A_FILE"));

            // open_readonly_pack: 缺失 / 损坏 / 单表不完整
            assert!(open_readonly_pack(&tmp.path.join("nope.sqlite"))
                .err()
                .unwrap()
                .contains("REFERENCE_PACK_OPEN_FAILED"));
            let corrupt = tmp.path.join("corrupt.sqlite");
            std::fs::write(&corrupt, b"not a valid sqlite file at all").unwrap();
            let corrupt_err = open_readonly_pack(&corrupt).err().unwrap();
            assert!(
                corrupt_err.contains("REFERENCE_PACK_PRAGMA_FAILED")
                    || corrupt_err.contains("REFERENCE_PACK_SCHEMA_CHECK_FAILED")
            );

            let partial = tmp.path.join("partial.sqlite");
            {
                let c = Connection::open(&partial).unwrap();
                c.execute("CREATE TABLE wiki_pages(id TEXT)", []).unwrap();
            }
            assert!(open_readonly_pack(&partial)
                .err()
                .unwrap()
                .contains("REFERENCE_PACK_INVALID_SCHEMA"));

            // with_cached_pack: 命中 + LRU 淘汰 (打开 5 个 > MAX_CACHED_CONNS=4) + Err 不回填
            let mut packs = Vec::new();
            for i in 0..=MAX_CACHED_CONNS {
                let p = tmp.path.join(format!("lru_{i}.sqlite"));
                create_pack(&p, false, &[]);
                packs.push(p);
            }
            for p in &packs {
                let sz = with_cached_pack(p.to_str().unwrap(), |_c, k| Ok(k.size_bytes)).unwrap();
                assert!(sz > 0);
            }
            // 二次命中最近缓存项
            let hit_sz = with_cached_pack(packs[MAX_CACHED_CONNS].to_str().unwrap(), |_c, k| {
                Ok(k.size_bytes)
            })
            .unwrap();
            assert!(hit_sz > 0);
            let err_res: Result<(), String> =
                with_cached_pack(packs[0].to_str().unwrap(), |_c, _k| Err("fail-once".into()));
            assert_eq!(err_res.unwrap_err(), "fail-once");

            // execute_fts_hit_query: 空 summary 回退 excerpt / 非负 raw_rank 计分 / 三类 SQL 错误
            let mem = Connection::open_in_memory().unwrap();
            let synthetic = execute_fts_hit_query(
                &mem,
                "SELECT 'id1','craft','Title','slug','craft/id1','concept','published','   ','fallback excerpt', 3.0",
                &[],
            )
            .unwrap();
            assert_eq!(synthetic.len(), 1);
            assert_eq!(synthetic[0].snippet, "fallback excerpt");
            assert!((synthetic[0].score - 0.25).abs() < 1e-9);

            assert!(execute_fts_hit_query(&mem, "SELECT FROM broken", &[])
                .unwrap_err()
                .contains("REFERENCE_PACK_PREPARE_FAILED"));
            assert!(execute_fts_hit_query(
                &mem,
                "SELECT 'id1','craft','T','s','w','c','p', X'deadbeef', 'e', -1.0",
                &[]
            )
            .unwrap_err()
            .contains("REFERENCE_PACK_ROW_DECODE_FAILED"));
            assert!(execute_fts_hit_query(
                &mem,
                "SELECT '1','c','t','s','w','p','st','sm','ex', -1.0 WHERE 1 = ?1",
                &[],
            )
            .unwrap_err()
            .contains("REFERENCE_PACK_QUERY_FAILED"));
            mem.execute_batch("CREATE VIRTUAL TABLE t_fts USING fts5(body);")
                .unwrap();
            assert!(
                execute_fts_hit_query(
                    &mem,
                    "SELECT '1','c','t','s','w','p','st','sm','ex', -1.0 FROM t_fts WHERE t_fts MATCH ?1",
                    &[Value::Text("\"unclosed".into())],
                )
                .unwrap_err()
                .contains("REFERENCE_PACK_ROW_DECODE_FAILED")
            );

            // inspect_pack_sync: 无 pack_meta 默认值 + 过滤 blocked + 缺列报错
            let no_meta = tmp.path.join("no_meta.sqlite");
            create_pack(
                &no_meta,
                false,
                &[
                    (
                        "d1",
                        "craft",
                        "T1",
                        "S1",
                        "AlphaToken BetaToken",
                        "published",
                    ),
                    ("d2", "craft", "T2", "S2", "AlphaToken only", "published"),
                    ("d3", "craft", "T3", "S3", "BetaToken only", "published"),
                    ("d4", "blocked", "B", "B", "secret", "published"),
                    ("d5", "craft", "Draft", "", "AlphaToken draft", "draft"),
                ],
            );
            let ins = inspect_pack_sync(no_meta.to_str().unwrap()).unwrap();
            assert_eq!(ins.pack_id, "unknown");
            assert_eq!(ins.schema_version, "reference-pack/1.0");
            assert!(ins.built_at.is_none());
            assert!(!ins.collection_counts.contains_key("blocked"));
            assert_eq!(ins.total_pages, 4);

            // query_fts_rows 快速路径早退 (limit=1, 多条命中)
            let fast =
                search_pack_sync(no_meta.to_str().unwrap(), "AlphaToken", None, Some(1), None)
                    .unwrap();
            assert_eq!(fast.hits.len(), 1);
            assert_eq!(fast.match_mode, "and");

            // 空白查询 -> match_mode == "empty"；纯标点查询 -> match_mode == "and" 且零命中
            let empty_q =
                search_pack_sync(no_meta.to_str().unwrap(), "   \t ", None, None, None).unwrap();
            assert_eq!(empty_q.match_mode, "empty");
            assert!(empty_q.hits.is_empty());
            let punct_q =
                search_pack_sync(no_meta.to_str().unwrap(), "!!!", None, None, None).unwrap();
            assert_eq!(punct_q.match_mode, "and");
            assert!(punct_q.hits.is_empty());

            // and+or 合并去重并在达到 effective_limit=2 时截断
            let merged = search_pack_sync(
                no_meta.to_str().unwrap(),
                "AlphaToken BetaToken",
                None,
                Some(2),
                Some(false),
            )
            .unwrap();
            assert_eq!(merged.match_mode, "and+or");
            assert_eq!(merged.hits.len(), 2);
            assert_eq!(merged.hits[0].id, "d1");

            // include_drafts=true 包含 d5 且空 summary 使用 content 片段
            let with_draft = search_pack_sync(
                no_meta.to_str().unwrap(),
                "AlphaToken",
                None,
                None,
                Some(true),
            )
            .unwrap();
            let draft_hit = with_draft.hits.iter().find(|h| h.id == "d5").unwrap();
            assert!(draft_hit.snippet.contains("AlphaToken draft"));

            // wiki_pages 缺 collection 列 -> COUNT_FAILED
            let bad_cols = tmp.path.join("bad_cols.sqlite");
            {
                let c = Connection::open(&bad_cols).unwrap();
                c.execute_batch(
                    "CREATE TABLE wiki_pages(id TEXT);
                     CREATE VIRTUAL TABLE wiki_pages_fts USING fts5(body);",
                )
                .unwrap();
            }
            assert!(inspect_pack_sync(bad_cols.to_str().unwrap())
                .unwrap_err()
                .contains("REFERENCE_PACK_COUNT_FAILED"));

            // 异步 Tauri 命令 unlocked 正常路径
            let p_str = no_meta.to_string_lossy().to_string();
            let async_ins =
                tauri::async_runtime::block_on(reference_pack_inspect(p_str.clone())).unwrap();
            assert_eq!(async_ins.total_pages, 4);
            let async_search = tauri::async_runtime::block_on(reference_pack_search(
                p_str,
                "AlphaToken".to_string(),
                Some(vec!["craft".to_string()]),
                Some(5),
                Some(false),
            ))
            .unwrap();
            assert_eq!(async_search.hits.len(), 2);
        });
    }

    #[tokio::test]
    async fn async_commands_reject_when_app_is_locked() {
        let _locked = crate::app_lock::TestLockedAppGuard::locked_async().await;
        assert!(reference_pack_inspect("C:/tmp/none.sqlite".into())
            .await
            .is_err());
        assert!(
            reference_pack_search("C:/tmp/none.sqlite".into(), "q".into(), None, None, None)
                .await
                .is_err()
        );
    }
}
