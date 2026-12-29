use std::collections::{HashMap, VecDeque};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use rusqlite::{params, Connection, OpenFlags, OptionalExtension, TransactionBehavior};
use serde::Serialize;

use crate::canon::store_state::tokenize_fts_cjk;
use crate::commands::wiki_paths::{
    is_draft_markdown_name, normalize_to_virtual_wiki_path, resolve_wiki_file_and_db_path,
    resolve_wiki_root, wiki_fts_db_path_from_root, ResolvedWikiRoot,
};
use crate::err_ctx::{lock_recover, ResultCtxExt};
use crate::fs_scope::Access;

#[path = "wiki_fts_query.rs"]
mod wiki_fts_query;
#[cfg(test)]
use wiki_fts_query::{
    build_quoted_fts_queries, collect_wiki_markdown_files_with, make_snippet, MAX_QUERY_TOKENS,
};
use wiki_fts_query::{
    build_fts_query_plan, collect_wiki_markdown_files, extract_snippet_needles,
    format_windowed_snippet, CollectedWikiFiles, MAX_SNIPPET_CHARS,
};

#[path = "wiki_fts_repair.rs"]
mod wiki_fts_repair;
pub(crate) use wiki_fts_repair::run_with_self_heal_detailed;
#[cfg(test)]
use wiki_fts_repair::{
    is_sqlite_corruption_error, open_write_connection_with_self_heal,
    quarantine_corrupt_wiki_fts_files, quarantine_corrupt_wiki_fts_files_with, run_with_self_heal,
    verify_sqlite_quick_check, SQLITE_CORRUPT_QUICK_CHECK_MARKER,
};

const SCHEMA_VERSION: &str = "1";
const MAX_SEARCH_LIMIT: usize = 100;
const MAX_RO_POOL_CONNS: usize = 4;
const WIKI_FTS_RO_POOL_IDLE_TTL: Duration = Duration::from_secs(120);

struct CachedRoConn {
    key: String,
    generation: u64,
    last_used: Instant,
    conn: Connection,
}

static WIKI_FTS_WRITE_LOCKS: OnceLock<Mutex<HashMap<String, Arc<Mutex<()>>>>> = OnceLock::new();
static WIKI_FTS_WRITE_GENS: OnceLock<Mutex<HashMap<String, Arc<AtomicU64>>>> = OnceLock::new();
static WIKI_FTS_RO_POOL: OnceLock<Mutex<VecDeque<CachedRoConn>>> = OnceLock::new();

fn ro_pool() -> &'static Mutex<VecDeque<CachedRoConn>> {
    WIKI_FTS_RO_POOL.get_or_init(|| Mutex::new(VecDeque::new()))
}

pub(crate) fn wiki_fts_lock_key(db_path: &Path) -> String {
    let normalized = db_path.to_string_lossy().replace('\\', "/");
    #[cfg(target_os = "windows")]
    {
        normalized.trim_start_matches("//?/").to_ascii_lowercase()
    }
    #[cfg(not(target_os = "windows"))]
    {
        normalized
    }
}

pub(crate) fn wiki_fts_write_lock(db_path: &Path) -> Arc<Mutex<()>> {
    let key = wiki_fts_lock_key(db_path);
    let map = WIKI_FTS_WRITE_LOCKS.get_or_init(|| Mutex::new(HashMap::new()));
    let mut guard = lock_recover(map);
    guard
        .entry(key)
        .or_insert_with(|| Arc::new(Mutex::new(())))
        .clone()
}

fn wiki_fts_write_gen(key: &str) -> Arc<AtomicU64> {
    let map = WIKI_FTS_WRITE_GENS.get_or_init(|| Mutex::new(HashMap::new()));
    let mut guard = lock_recover(map);
    guard
        .entry(key.to_string())
        .or_insert_with(|| Arc::new(AtomicU64::new(0)))
        .clone()
}

fn wiki_fts_project_prefix(project_path: &str) -> String {
    let normalized = project_path.trim().replace('\\', "/");
    #[cfg(target_os = "windows")]
    let normalized = normalized.trim_start_matches("//?/").to_ascii_lowercase();
    normalized.trim_end_matches('/').to_string()
}

pub(crate) fn same_wiki_fts_project(a: &str, b: &str) -> bool {
    wiki_fts_project_prefix(a) == wiki_fts_project_prefix(b)
}

fn evict_expired_ro_pool_locked(guard: &mut VecDeque<CachedRoConn>, now: Instant) {
    guard
        .retain(|entry| now.saturating_duration_since(entry.last_used) < WIKI_FTS_RO_POOL_IDLE_TTL);
}

pub(crate) fn bump_write_gen_and_evict(key: &str) {
    let gen_counter = wiki_fts_write_gen(key);
    let mut guard = lock_recover(ro_pool());
    gen_counter.fetch_add(1, Ordering::AcqRel);
    guard.retain(|entry| entry.key != key);
}

/// 立即驱逐指定项目下全部只读 FTS 连接并递增该项目的已有写代次，
/// 确保 Windows 在项目切换或关闭时即刻释放 SQLite 文件句柄且在途读不会回填旧句柄。
/// 同步覆盖已迁移至本机 `app_local_data_dir` 的登记路径。
pub(crate) fn evict_wiki_fts_ro_pool_for_project(project_path: &str) {
    let prefix = wiki_fts_project_prefix(project_path);
    if prefix.is_empty() {
        return;
    }
    let prefix_slash = format!("{prefix}/");
    let registered_key =
        crate::local_index_store::lookup_registered_project_fts_db_path(project_path)
            .map(|p| wiki_fts_lock_key(&p));
    let matches_key = |key: &str| {
        key == prefix || key.starts_with(&prefix_slash) || registered_key.as_deref() == Some(key)
    };
    let mut pool_guard = lock_recover(ro_pool());
    if let Some(gens_map) = WIKI_FTS_WRITE_GENS.get() {
        let gens_guard = lock_recover(gens_map);
        for (key, counter) in gens_guard.iter() {
            if matches_key(key) {
                counter.fetch_add(1, Ordering::AcqRel);
            }
        }
    }
    pool_guard.retain(|entry| !matches_key(&entry.key));
}

fn with_read_only_conn_dyn(
    db_path: &Path,
    f: &mut dyn FnMut(&Connection) -> Result<(), String>,
) -> Result<bool, String> {
    let key = wiki_fts_lock_key(db_path);
    let gen_counter = wiki_fts_write_gen(&key);
    let current_gen = gen_counter.load(Ordering::Acquire);

    let cached_conn = {
        let mut guard = lock_recover(ro_pool());
        evict_expired_ro_pool_locked(&mut guard, Instant::now());
        let mut found = None;
        let mut idx = guard.len();
        while idx > 0 {
            idx -= 1;
            if guard[idx].key == key {
                let entry = guard.remove(idx).expect("index checked");
                if entry.generation == current_gen {
                    found = Some(entry.conn);
                    break;
                }
            }
        }
        found
    };

    let conn = match cached_conn {
        Some(conn) => conn,
        None => {
            let conn = open_read_only(db_path)?;
            if !has_expected_tables(&conn) {
                return Ok(false);
            }
            conn
        }
    };

    let result = f(&conn);
    if result.is_ok() {
        let mut guard = lock_recover(ro_pool());
        let now = Instant::now();
        evict_expired_ro_pool_locked(&mut guard, now);
        if gen_counter.load(Ordering::Acquire) == current_gen {
            while guard.len() >= MAX_RO_POOL_CONNS {
                guard.pop_front();
            }
            guard.push_back(CachedRoConn {
                key,
                generation: current_gen,
                last_used: now,
                conn,
            });
        }
    }
    result.map(|()| true)
}

/// 从只读连接池借出匹配当前写代次且已完成 schema 检查的连接；
/// 若底层库尚无期望表则返回 `Ok(None)` 且不入池。
pub(crate) fn with_read_only_conn<T, F>(db_path: &Path, f: F) -> Result<Option<T>, String>
where
    F: FnOnce(&Connection) -> Result<T, String>,
{
    let mut f = Some(f);
    let mut out = None;
    let found = with_read_only_conn_dyn(db_path, &mut |conn| {
        let func = f.take().expect("closure invoked once");
        out = Some(func(conn)?);
        Ok(())
    })?;
    Ok(if found { out } else { None })
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WikiFtsRebuildResult {
    pub indexed: usize,
    pub skipped_drafts: usize,
    pub errors: Vec<String>,
    pub elapsed_ms: f64,
    pub db_path: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WikiFtsHit {
    pub path: String,
    pub rel_path: String,
    pub title: String,
    pub snippet: String,
    pub score: f64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WikiFtsStats {
    pub ready: bool,
    pub doc_count: usize,
    pub wiki_dir: String,
    pub db_path: String,
    pub updated_at: i64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WikiFtsUpsertResult {
    pub updated: bool,
    pub skipped_draft: bool,
    pub rel_path: String,
    pub virtual_path: String,
    pub healed: bool,
    pub lineage_lost: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WikiFtsDeleteResult {
    pub deleted: bool,
    pub rel_path: String,
    pub healed: bool,
    pub lineage_lost: bool,
}

pub(crate) fn unix_timestamp_secs() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

fn extract_markdown_title(rel_path: &str, content: &str) -> String {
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

pub(crate) fn init_write_connection(db_path: &Path) -> Result<Connection, String> {
    if let Some(parent) = db_path.parent() {
        fs::create_dir_all(parent).ctx_path("创建 wiki-fts 目录失败", parent)?;
    }
    let conn = Connection::open(db_path).ctx_path("打开 wiki-fts 数据库失败", db_path)?;
    conn.execute_batch(
        "PRAGMA busy_timeout = 5000;
         PRAGMA journal_mode = WAL;
         PRAGMA synchronous = NORMAL;
         PRAGMA temp_store = MEMORY;",
    )
    .ctx("配置 SQLite PRAGMA 失败")?;
    Ok(conn)
}

pub(crate) fn ensure_schema(conn: &Connection) -> Result<(), String> {
    conn.execute_batch(
        "CREATE TABLE IF NOT EXISTS meta (
            key TEXT PRIMARY KEY,
            value TEXT NOT NULL
         );
         CREATE TABLE IF NOT EXISTS wiki_docs (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            rel_path TEXT NOT NULL UNIQUE,
            virtual_path TEXT NOT NULL,
            title TEXT NOT NULL,
            content TEXT NOT NULL,
            updated_at INTEGER NOT NULL
         );
         CREATE TABLE IF NOT EXISTS wiki_docs_tokens (
            rowid_id INTEGER PRIMARY KEY,
            title_tokens TEXT NOT NULL,
            content_tokens TEXT NOT NULL
         );
         CREATE VIRTUAL TABLE IF NOT EXISTS wiki_docs_fts USING fts5(
            title_tokens,
            content_tokens,
            content='wiki_docs_tokens',
            content_rowid='rowid_id',
            tokenize='unicode61 remove_diacritics 2'
         );
         CREATE TABLE IF NOT EXISTS chunk_kg_refs (
            chunk_id TEXT NOT NULL,
            doc_rel_path TEXT NOT NULL,
            chapter_num INTEGER,
            entity_id TEXT,
            edge_id TEXT,
            updated_at INTEGER NOT NULL
         );
         CREATE INDEX IF NOT EXISTS idx_chunk_kg_refs_doc ON chunk_kg_refs(doc_rel_path, chapter_num);
         CREATE INDEX IF NOT EXISTS idx_chunk_kg_refs_entity_edge ON chunk_kg_refs(entity_id, edge_id);
         CREATE INDEX IF NOT EXISTS idx_chunk_kg_refs_chapter ON chunk_kg_refs(chapter_num);
         CREATE INDEX IF NOT EXISTS idx_chunk_kg_refs_edge ON chunk_kg_refs(edge_id);
         DELETE FROM chunk_kg_refs
         WHERE rowid NOT IN (
             SELECT MAX(rowid)
             FROM chunk_kg_refs
             GROUP BY chunk_id, doc_rel_path, COALESCE(entity_id, ''), COALESCE(edge_id, '')
         );
         CREATE UNIQUE INDEX IF NOT EXISTS uq_chunk_kg_refs_identity
             ON chunk_kg_refs(chunk_id, doc_rel_path, COALESCE(entity_id, ''), COALESCE(edge_id, ''));",
    )
    .ctx("初始化 wiki-fts schema 失败")
}

fn open_read_only(db_path: &Path) -> Result<Connection, String> {
    let flags = OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX;
    let conn =
        Connection::open_with_flags(db_path, flags).ctx_path("只读打开 wiki-fts 失败", db_path)?;
    conn.execute_batch(
        "PRAGMA busy_timeout = 5000;
         PRAGMA query_only = ON;
         PRAGMA trusted_schema = OFF;
         PRAGMA mmap_size = 0;",
    )
    .ctx("设置只读 SQLite 安全 PRAGMA 失败")?;
    Ok(conn)
}

pub(crate) fn has_chunk_kg_refs_table(conn: &Connection) -> bool {
    conn.prepare_cached(
        "SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name='chunk_kg_refs'",
    )
    .and_then(|mut stmt| stmt.query_row([], |r| r.get::<_, i64>(0)))
    .map(|cnt| cnt > 0)
    .unwrap_or(false)
}

fn has_expected_tables(conn: &Connection) -> bool {
    conn.prepare_cached(
        "SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name IN ('wiki_docs', 'wiki_docs_fts')",
    )
    .and_then(|mut stmt| stmt.query_row([], |r| r.get::<_, i64>(0)))
    .map(|cnt| cnt == 2)
    .unwrap_or(false)
}

fn exec_cached_sql<P: rusqlite::Params>(
    conn: &Connection,
    sql: &str,
    params: P,
    ctx_label: &str,
) -> Result<(), String> {
    let mut stmt = conn.prepare_cached(sql).ctx(ctx_label)?;
    stmt.execute(params).ctx(ctx_label)?;
    Ok(())
}

fn delete_doc_in_tx(conn: &Connection, rel_path: &str) -> Result<bool, String> {
    let existing: Option<(i64, Option<String>, Option<String>)> = {
        let mut stmt = conn
            .prepare_cached(
                "SELECT d.id, t.title_tokens, t.content_tokens
                 FROM wiki_docs d
                 LEFT JOIN wiki_docs_tokens t ON t.rowid_id = d.id
                 WHERE d.rel_path = ?1",
            )
            .ctx("查询待删除文档失败")?;
        stmt.query_row(params![rel_path], |row| {
            Ok((row.get(0)?, row.get(1)?, row.get(2)?))
        })
        .optional()
        .ctx("查询待删除文档失败")?
    };

    let Some((doc_id, title_tok, content_tok)) = existing else {
        return Ok(false);
    };
    if let (Some(tt), Some(ct)) = (title_tok, content_tok) {
        exec_cached_sql(
            conn,
            "INSERT INTO wiki_docs_fts(wiki_docs_fts, rowid, title_tokens, content_tokens)
             VALUES('delete', ?1, ?2, ?3)",
            params![doc_id, tt, ct],
            "FTS5 删除旧索引项失败",
        )?;
    }
    exec_cached_sql(
        conn,
        "DELETE FROM wiki_docs_tokens WHERE rowid_id = ?1",
        params![doc_id],
        "删除分词表记录失败",
    )?;
    exec_cached_sql(
        conn,
        "DELETE FROM wiki_docs WHERE id = ?1",
        params![doc_id],
        "删除文档记录失败",
    )?;
    Ok(true)
}

fn insert_doc_fresh_in_tx(
    conn: &Connection,
    rel_path: &str,
    virtual_path: &str,
    title: &str,
    content: &str,
    updated_at: i64,
) -> Result<(), String> {
    let title_tok = tokenize_fts_cjk(title);
    let content_tok = tokenize_fts_cjk(content);

    exec_cached_sql(
        conn,
        "INSERT INTO wiki_docs(rel_path, virtual_path, title, content, updated_at)
         VALUES(?1, ?2, ?3, ?4, ?5)",
        params![rel_path, virtual_path, title, content, updated_at],
        "写入 wiki_docs 失败",
    )?;
    let doc_id = conn.last_insert_rowid();

    exec_cached_sql(
        conn,
        "INSERT INTO wiki_docs_tokens(rowid_id, title_tokens, content_tokens)
         VALUES(?1, ?2, ?3)",
        params![doc_id, title_tok, content_tok],
        "写入 wiki_docs_tokens 失败",
    )?;
    exec_cached_sql(
        conn,
        "INSERT INTO wiki_docs_fts(rowid, title_tokens, content_tokens)
         VALUES(?1, ?2, ?3)",
        params![doc_id, title_tok, content_tok],
        "写入 wiki_docs_fts 失败",
    )?;
    Ok(())
}

fn upsert_doc_in_tx(
    conn: &Connection,
    rel_path: &str,
    virtual_path: &str,
    title: &str,
    content: &str,
    updated_at: i64,
) -> Result<(), String> {
    let _ = delete_doc_in_tx(conn, rel_path)?;
    insert_doc_fresh_in_tx(conn, rel_path, virtual_path, title, content, updated_at)
}

type PostSchemaHook<'a> = dyn Fn(&rusqlite::Transaction<'_>) -> Result<(), String> + 'a;

fn run_fts_query(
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

/// 首开书库 FTS 健康检查与自动建库入口（#121.2）：
/// 若本机 FTS 数据库不存在或缺少核心表，则幂等触发一次全量建库；已就绪则返回 `Ok(false)`。
pub(crate) fn ensure_wiki_fts_initialized(project_path: &str) -> Result<bool, String> {
    let root = resolve_wiki_root(project_path)?;
    if !root.wiki_root.is_dir() {
        return Ok(false);
    }
    let db_path = wiki_fts_db_path_from_root(&root.project_root, Access::Read)?;
    let ready = db_path.is_file()
        && !wiki_fts_repair::has_corrupt_sqlite_header(&db_path)
        && with_read_only_conn(&db_path, |_| Ok(())).ok().flatten().is_some();
    if ready {
        return Ok(false);
    }
    let _ = wiki_fts_rebuild_sync(project_path)?;
    Ok(true)
}

fn wiki_fts_rebuild_sync(project_path: &str) -> Result<WikiFtsRebuildResult, String> {
    wiki_fts_rebuild_sync_with(project_path, &|_| Ok(()))
}

fn execute_wiki_fts_rebuild_tx(
    conn: &mut Connection,
    root: &ResolvedWikiRoot,
    first_doc: Option<&(String, String, String, String)>,
    remaining_files: &[(String, PathBuf)],
    post_schema: &PostSchemaHook<'_>,
) -> Result<(usize, Vec<String>), String> {
    let tx = conn
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .ctx("开启 wiki-fts 重建事务失败")?;
    tx.execute_batch(
        "DROP TABLE IF EXISTS wiki_docs_fts;
         DROP TABLE IF EXISTS wiki_docs_tokens;
         DROP TABLE IF EXISTS wiki_docs;
         DROP TABLE IF EXISTS meta;",
    )
    .ctx("清理旧 wiki-fts 表失败")?;
    ensure_schema(&tx)?;
    post_schema(&tx)?;

    let now = unix_timestamp_secs();
    let mut indexed = 0usize;
    let mut tx_errors = Vec::new();
    if let Some((rel_path, vpath, title, content)) = first_doc {
        insert_doc_fresh_in_tx(&tx, rel_path, vpath, title, content, now)?;
        indexed += 1;
    }
    for (rel_path, phys_path) in remaining_files {
        match fs::read_to_string(phys_path) {
            Ok(content) => {
                let title = extract_markdown_title(rel_path, &content);
                let vpath = normalize_to_virtual_wiki_path(
                    &root.normalized_project,
                    root.wiki_dir_name,
                    rel_path,
                );
                insert_doc_fresh_in_tx(&tx, rel_path, &vpath, &title, &content, now)?;
                indexed += 1;
            }
            Err(e) => tx_errors.push(format!("读取失败 {}: {e}", phys_path.display())),
        }
    }

    tx.execute(
        "INSERT OR REPLACE INTO meta(key, value) VALUES('schema_version', ?1), ('wiki_dir', ?2), ('updated_at', ?3)",
        params![SCHEMA_VERSION, root.wiki_dir_name, now.to_string()],
    )
    .ctx("写入 wiki-fts 元数据失败")?;
    tx.commit().ctx("提交 wiki-fts 重建事务失败")?;
    Ok((indexed, tx_errors))
}

fn wiki_fts_rebuild_locked(
    project_path: &str,
    db_path: &Path,
    lock_key: &str,
    post_schema: &PostSchemaHook<'_>,
) -> Result<WikiFtsRebuildResult, String> {
    let started = Instant::now();
    let root = resolve_wiki_root(project_path)?;
    let CollectedWikiFiles {
        files,
        skipped_drafts,
        mut errors,
    } = collect_wiki_markdown_files(&root.wiki_root);

    // 流式读取首篇可用文档以在 DROP 旧索引前验证至少存在可读文档，同时避免全量章节正文驻留内存。
    let mut first_doc: Option<(String, String, String, String)> = None;
    let mut next_idx = 0usize;
    for (idx, (rel_path, phys_path)) in files.iter().enumerate() {
        next_idx = idx + 1;
        match fs::read_to_string(phys_path) {
            Ok(content) => {
                let title = extract_markdown_title(rel_path, &content);
                let vpath = normalize_to_virtual_wiki_path(
                    &root.normalized_project,
                    root.wiki_dir_name,
                    rel_path,
                );
                first_doc = Some((rel_path.clone(), vpath, title, content));
                break;
            }
            Err(e) => errors.push(format!("读取失败 {}: {e}", phys_path.display())),
        }
    }

    if first_doc.is_none() && !errors.is_empty() {
        return Err(format!(
            "wiki-fts 重建中止（未清理既有索引）：未能读取任何有效文档，共 {} 项错误（首条：{}）",
            errors.len(),
            errors[0]
        ));
    }

    let remaining_files = files.get(next_idx..).unwrap_or(&[]);
    bump_write_gen_and_evict(lock_key);
    let ((indexed, tx_errors), _heal) =
        run_with_self_heal_detailed(db_path, "rebuild", |conn| {
            execute_wiki_fts_rebuild_tx(
                conn,
                &root,
                first_doc.as_ref(),
                remaining_files,
                post_schema,
            )
        })?;
    errors.extend(tx_errors);
    bump_write_gen_and_evict(lock_key);

    Ok(WikiFtsRebuildResult {
        indexed,
        skipped_drafts,
        errors,
        elapsed_ms: started.elapsed().as_secs_f64() * 1000.0,
        db_path: db_path.to_string_lossy().to_string(),
    })
}

pub(crate) fn wiki_fts_rebuild_locked_default(
    project_path: &str,
    db_path: &Path,
    lock_key: &str,
) -> Result<WikiFtsRebuildResult, String> {
    wiki_fts_rebuild_locked(project_path, db_path, lock_key, &|_| Ok(()))
}

fn wiki_fts_rebuild_sync_with(
    project_path: &str,
    post_schema: &PostSchemaHook<'_>,
) -> Result<WikiFtsRebuildResult, String> {
    let root = resolve_wiki_root(project_path)?;
    let db_path = wiki_fts_db_path_from_root(&root.project_root, Access::Write)?;
    let lock_key = wiki_fts_lock_key(&db_path);
    let write_lock = wiki_fts_write_lock(&db_path);
    let _write_guard = lock_recover(&write_lock);
    wiki_fts_rebuild_locked(project_path, &db_path, &lock_key, post_schema)
}

fn execute_wiki_fts_upsert_tx(
    conn: &mut Connection,
    rel_path: &str,
    virtual_path: &str,
    title: &str,
    content: &str,
    now: i64,
) -> Result<(), String> {
    let tx = conn
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .ctx("开启 wiki-fts 增量更新事务失败")?;
    ensure_schema(&tx)?;
    upsert_doc_in_tx(&tx, rel_path, virtual_path, title, content, now)?;
    tx.execute(
        "INSERT OR REPLACE INTO meta(key, value) VALUES('schema_version', ?1), ('updated_at', ?2)",
        params![SCHEMA_VERSION, now.to_string()],
    )
    .ctx("更新 wiki-fts 时间戳失败")?;
    tx.commit().ctx("提交 wiki-fts 增量更新失败")?;
    Ok(())
}

fn wiki_fts_upsert_sync(
    project_path: &str,
    file_path: &str,
) -> Result<WikiFtsUpsertResult, String> {
    let (resolved, db_path) =
        resolve_wiki_file_and_db_path(project_path, file_path, Access::Read, Access::Write)?;
    if is_draft_markdown_name(&resolved.rel_path)
        || !resolved.rel_path.to_ascii_lowercase().ends_with(".md")
    {
        return Ok(WikiFtsUpsertResult {
            updated: false,
            skipped_draft: true,
            rel_path: resolved.rel_path,
            virtual_path: resolved.virtual_path,
            healed: false,
            lineage_lost: false,
        });
    }

    let content = fs::read_to_string(&resolved.physical_path)
        .ctx_path("读取 Markdown 失败", &resolved.physical_path)?;
    let title = extract_markdown_title(&resolved.rel_path, &content);
    let now = unix_timestamp_secs();

    let lock_key = wiki_fts_lock_key(&db_path);
    let write_lock = wiki_fts_write_lock(&db_path);
    let _write_guard = lock_recover(&write_lock);
    let ((), heal_outcome) = run_with_self_heal_detailed(&db_path, "upsert", |conn| {
        execute_wiki_fts_upsert_tx(
            conn,
            &resolved.rel_path,
            &resolved.virtual_path,
            &title,
            &content,
            now,
        )
    })?;
    bump_write_gen_and_evict(&lock_key);
    if heal_outcome.healed {
        log::warn!(
            "[wiki-fts] upsert quarantined corrupt DB (salvaged_kg_refs={}, lineage_lost={}); triggering full rebuild under write lock to restore sibling docs",
            heal_outcome.salvaged_kg_refs,
            heal_outcome.lineage_lost
        );
        wiki_fts_rebuild_locked(project_path, &db_path, &lock_key, &|_| Ok(()))?;
    }
    drop(_write_guard);

    Ok(WikiFtsUpsertResult {
        updated: true,
        skipped_draft: false,
        rel_path: resolved.rel_path,
        virtual_path: resolved.virtual_path,
        healed: heal_outcome.healed,
        lineage_lost: heal_outcome.lineage_lost,
    })
}

fn execute_wiki_fts_delete_tx(conn: &mut Connection, rel_path: &str) -> Result<bool, String> {
    let tx = conn
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .ctx("开启 wiki-fts 删除事务失败")?;
    let deleted = delete_doc_in_tx(&tx, rel_path)?;
    // 仅在显式删除文档事务中清理孤儿 chunk_kg_refs（upsert_doc_in_tx 复用的 delete_doc_in_tx 不得误删血缘）
    if has_chunk_kg_refs_table(&tx) {
        exec_cached_sql(
            &tx,
            "DELETE FROM chunk_kg_refs WHERE doc_rel_path = ?1",
            params![rel_path],
            "清理已删文档 chunk_kg_refs 失败",
        )?;
    }
    tx.commit().ctx("提交 wiki-fts 删除事务失败")?;
    Ok(deleted)
}

fn wiki_fts_delete_sync(
    project_path: &str,
    file_path: &str,
) -> Result<WikiFtsDeleteResult, String> {
    let (resolved, db_path) =
        resolve_wiki_file_and_db_path(project_path, file_path, Access::Read, Access::Write)?;
    let lock_key = wiki_fts_lock_key(&db_path);
    let write_lock = wiki_fts_write_lock(&db_path);
    let _write_guard = lock_recover(&write_lock);
    if !db_path.is_file() {
        return Ok(WikiFtsDeleteResult {
            deleted: false,
            rel_path: resolved.rel_path,
            healed: false,
            lineage_lost: false,
        });
    }

    let (deleted, heal_outcome) = run_with_self_heal_detailed(&db_path, "delete", |conn| {
        if !has_expected_tables(conn) {
            return Ok(false);
        }
        execute_wiki_fts_delete_tx(conn, &resolved.rel_path)
    })?;
    if deleted || heal_outcome.healed {
        bump_write_gen_and_evict(&lock_key);
    }
    if heal_outcome.healed {
        log::warn!(
            "[wiki-fts] delete quarantined corrupt DB (salvaged_kg_refs={}, lineage_lost={}); triggering full rebuild under write lock to restore sibling docs",
            heal_outcome.salvaged_kg_refs,
            heal_outcome.lineage_lost
        );
        wiki_fts_rebuild_locked(project_path, &db_path, &lock_key, &|_| Ok(()))?;
        if resolved.physical_path.exists() {
            let mut conn = init_write_connection(&db_path)?;
            let _ = execute_wiki_fts_delete_tx(&mut conn, &resolved.rel_path)?;
            bump_write_gen_and_evict(&lock_key);
        }
    }
    drop(_write_guard);

    Ok(WikiFtsDeleteResult {
        deleted,
        rel_path: resolved.rel_path,
        healed: heal_outcome.healed,
        lineage_lost: heal_outcome.lineage_lost,
    })
}

fn wiki_fts_search_sync(
    project_path: &str,
    query: &str,
    limit: Option<usize>,
) -> Result<Vec<WikiFtsHit>, String> {
    let trimmed_query = query.trim();
    if trimmed_query.is_empty() {
        return Ok(Vec::new());
    }
    let root = resolve_wiki_root(project_path)?;
    let db_path = wiki_fts_db_path_from_root(&root.project_root, Access::Read)?;
    if !db_path.is_file() {
        return Ok(Vec::new());
    }

    let capped_limit = limit.unwrap_or(20).clamp(1, MAX_SEARCH_LIMIT);
    let plan = build_fts_query_plan(trimmed_query);
    if plan.and_expr.is_empty() {
        return Ok(Vec::new());
    }

    if wiki_fts_repair::has_corrupt_sqlite_header(&db_path) {
        log::warn!(
            "[wiki-fts] search detected corrupt SQLite header; triggering self-heal rebuild"
        );
        let _ = wiki_fts_rebuild_sync(project_path)?;
    }
    let query_once = |path: &Path| {
        with_read_only_conn(path, |conn| {
            let mut hits = run_fts_query(
                conn,
                &plan.and_expr,
                capped_limit,
                trimmed_query,
                &root.normalized_project,
                root.wiki_dir_name,
            )?;
            if hits.is_empty() {
                if let Some(fallback_near) = plan.near_expr.as_deref() {
                    hits = run_fts_query(
                        conn,
                        fallback_near,
                        capped_limit,
                        trimmed_query,
                        &root.normalized_project,
                        root.wiki_dir_name,
                    )?;
                }
            }
            if hits.is_empty() {
                if let Some(fallback_or) = plan.or_expr.as_deref() {
                    hits = run_fts_query(
                        conn,
                        fallback_or,
                        capped_limit,
                        trimmed_query,
                        &root.normalized_project,
                        root.wiki_dir_name,
                    )?;
                }
            }
            Ok(hits)
        })
    };
    let maybe_hits = match query_once(&db_path) {
        Ok(hits) => hits,
        Err(err) if wiki_fts_repair::is_sqlite_corruption_error(&err) => {
            log::warn!(
                "[wiki-fts] search hit SQLite corruption ({err}); triggering self-heal rebuild"
            );
            let _ = wiki_fts_rebuild_sync(project_path)?;
            query_once(&db_path)?
        }
        Err(err) => return Err(err),
    };
    Ok(maybe_hits.unwrap_or_default())
}

fn wiki_fts_stats_sync(project_path: &str) -> Result<WikiFtsStats, String> {
    let root = resolve_wiki_root(project_path)?;
    let db_path = wiki_fts_db_path_from_root(&root.project_root, Access::Read)?;
    let db_path_str = db_path.to_string_lossy().to_string();
    let unready = |db_path: String| WikiFtsStats {
        ready: false,
        doc_count: 0,
        wiki_dir: root.wiki_dir_name.to_string(),
        db_path,
        updated_at: 0,
    };
    if !db_path.is_file() {
        return Ok(unready(db_path_str));
    }

    let stats_opt = with_read_only_conn(&db_path, |conn| {
        let doc_count: i64 = conn
            .prepare_cached("SELECT COUNT(*) FROM wiki_docs")
            .and_then(|mut stmt| stmt.query_row([], |r| r.get(0)))
            .ctx("统计 wiki_docs 失败")?;
        let updated_at: i64 = conn
            .prepare_cached("SELECT value FROM meta WHERE key = 'updated_at'")
            .and_then(|mut stmt| stmt.query_row([], |r| r.get::<_, String>(0)))
            .ok()
            .and_then(|s| s.parse::<i64>().ok())
            .unwrap_or(0);
        Ok((doc_count, updated_at))
    })?;

    let Some((doc_count, updated_at)) = stats_opt else {
        return Ok(unready(db_path_str));
    };

    Ok(WikiFtsStats {
        ready: true,
        doc_count: doc_count.max(0) as usize,
        wiki_dir: root.wiki_dir_name.to_string(),
        db_path: db_path_str,
        updated_at,
    })
}

#[cfg(test)]
pub(crate) fn wiki_fts_upsert_for_wal(
    project_path: &str,
    file_path: &str,
) -> Result<WikiFtsUpsertResult, String> {
    wiki_fts_upsert_sync(project_path, file_path)
}

#[cfg(test)]
pub(crate) fn wiki_fts_delete_for_wal(
    project_path: &str,
    file_path: &str,
) -> Result<WikiFtsDeleteResult, String> {
    wiki_fts_delete_sync(project_path, file_path)
}

#[tauri::command]
pub async fn wiki_fts_rebuild(project_path: String) -> Result<WikiFtsRebuildResult, String> {
    crate::panic_guard::run_guarded_async("wiki_fts_rebuild", async move {
        crate::app_lock::require_unlocked_async().await?;
        crate::panic_guard::run_guarded_blocking("wiki_fts_rebuild", move || {
            wiki_fts_rebuild_sync(&project_path)
        })
        .await
    })
    .await
}

#[tauri::command]
pub async fn wiki_fts_upsert(
    project_path: String,
    file_path: String,
) -> Result<WikiFtsUpsertResult, String> {
    crate::panic_guard::run_guarded_async("wiki_fts_upsert", async move {
        crate::app_lock::require_unlocked_async().await?;
        crate::panic_guard::run_guarded_blocking("wiki_fts_upsert", move || {
            wiki_fts_upsert_sync(&project_path, &file_path)
        })
        .await
    })
    .await
}

#[tauri::command]
pub async fn wiki_fts_delete(
    project_path: String,
    file_path: String,
) -> Result<WikiFtsDeleteResult, String> {
    crate::panic_guard::run_guarded_async("wiki_fts_delete", async move {
        crate::app_lock::require_unlocked_async().await?;
        crate::panic_guard::run_guarded_blocking("wiki_fts_delete", move || {
            wiki_fts_delete_sync(&project_path, &file_path)
        })
        .await
    })
    .await
}

#[tauri::command]
pub async fn wiki_fts_search(
    project_path: String,
    query: String,
    limit: Option<usize>,
) -> Result<Vec<WikiFtsHit>, String> {
    crate::panic_guard::run_guarded_async("wiki_fts_search", async move {
        crate::app_lock::require_unlocked_async().await?;
        crate::panic_guard::run_guarded_blocking("wiki_fts_search", move || {
            wiki_fts_search_sync(&project_path, &query, limit)
        })
        .await
    })
    .await
}

#[tauri::command]
pub async fn wiki_fts_stats(project_path: String) -> Result<WikiFtsStats, String> {
    crate::panic_guard::run_guarded_async("wiki_fts_stats", async move {
        crate::app_lock::require_unlocked_async().await?;
        crate::panic_guard::run_guarded_blocking("wiki_fts_stats", move || {
            wiki_fts_stats_sync(&project_path)
        })
        .await
    })
    .await
}

#[cfg(test)]
#[path = "wiki_fts_tests.rs"]
mod wiki_fts_tests;

#[cfg(test)]
#[path = "wiki_fts_w3c2_tests.rs"]
mod w3c2_tests;

#[cfg(test)]
#[path = "wiki_fts_w3c3_tests.rs"]
mod w3c3_tests;

#[cfg(test)]
#[path = "wiki_fts_w3c6_tests.rs"]
mod w3c6_tests;

#[cfg(test)]
#[path = "wiki_fts_w3c7_tests.rs"]
mod w3c7_tests;
