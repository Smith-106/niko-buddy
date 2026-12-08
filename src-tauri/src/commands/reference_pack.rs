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
    crate::fs_scope::assert_path(&canonical_path, crate::fs_scope::Access::Read)?;
    let canonical_meta = std::fs::metadata(&canonical_path)
        .map_err(|e| format!("REFERENCE_PACK_STAT_FAILED: {e}"))?;
    let modified_ns = canonical_meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map_or(0, |d| d.as_nanos());

    Ok(PackCacheKey {
        canonical_path,
        size_bytes: canonical_meta.len(),
        modified_ns,
    })
}

fn open_readonly_pack(path: &Path) -> Result<Connection, String> {
    let flags = OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX;
    let conn = Connection::open_with_flags(path, flags)
        .map_err(|e| format!("REFERENCE_PACK_OPEN_FAILED: '{}': {e}", path.display()))?;
    conn.execute_batch(
        "PRAGMA query_only = ON;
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

fn execute_fts_hit_query(
    conn: &Connection,
    sql: &str,
    bind_values: &[Value],
) -> Result<Vec<ReferencePackHit>, String> {
    let mut stmt = conn
        .prepare(sql)
        .map_err(|e| format!("REFERENCE_PACK_PREPARE_FAILED: {e}"))?;
    let rows = stmt
        .query_map(params_from_iter(bind_values.iter()), |row| {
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
        })
        .map_err(|e| format!("REFERENCE_PACK_QUERY_FAILED: {e}"))?;

    let mut hits = Vec::new();
    for item in rows {
        hits.push(item.map_err(|e| format!("REFERENCE_PACK_ROW_DECODE_FAILED: {e}"))?);
    }
    Ok(hits)
}

fn query_fts_rows(
    conn: &Connection,
    match_expr: &str,
    collections: Option<&[String]>,
    include_drafts: bool,
    limit: usize,
) -> Result<Vec<ReferencePackHit>, String> {
    // 先物化 FTS5 Top-K 候选行再回表过滤，避免大命中集合触发全量 B-tree 随机 IO 与 temp B-tree 排序；
    // 若稀疏 collection / draft 过滤后不足 limit 条，回退精确全量 JOIN 保证无损召回。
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
                top_fts.rank AS rank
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

    let fast_hits = execute_fts_hit_query(conn, &fast_sql, &fast_binds)?;
    if fast_hits.len() >= limit {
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
        if let Ok(mut stmt) = conn.prepare("SELECT key, value FROM pack_meta") {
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
            .prepare("SELECT collection, COUNT(*) FROM wiki_pages GROUP BY collection ORDER BY collection ASC")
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
