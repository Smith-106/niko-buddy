use std::collections::{HashMap, HashSet, VecDeque};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use rusqlite::{params, Connection, OpenFlags, OptionalExtension, TransactionBehavior};
use serde::Serialize;

use crate::canon::store_state::{tokenize_fts_cjk, tokenize_fts_query};
use crate::commands::wiki_paths::{
    is_draft_markdown_name, normalize_to_virtual_wiki_path, resolve_wiki_file_and_db_path,
    resolve_wiki_root, wiki_fts_db_path_from_root,
};
use crate::fs_scope::Access;

const SCHEMA_VERSION: &str = "1";
const MAX_SNIPPET_CHARS: usize = 300;
const MAX_QUERY_TOKENS: usize = 24;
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

fn wiki_fts_lock_key(db_path: &Path) -> String {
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

fn wiki_fts_write_lock(db_path: &Path) -> Arc<Mutex<()>> {
    let key = wiki_fts_lock_key(db_path);
    let map = WIKI_FTS_WRITE_LOCKS.get_or_init(|| Mutex::new(HashMap::new()));
    let mut guard = map.lock().unwrap_or_else(|p| p.into_inner());
    guard
        .entry(key)
        .or_insert_with(|| Arc::new(Mutex::new(())))
        .clone()
}

fn wiki_fts_write_gen(key: &str) -> Arc<AtomicU64> {
    let map = WIKI_FTS_WRITE_GENS.get_or_init(|| Mutex::new(HashMap::new()));
    let mut guard = map.lock().unwrap_or_else(|p| p.into_inner());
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

fn bump_write_gen_and_evict(key: &str) {
    let gen_counter = wiki_fts_write_gen(key);
    let pool = WIKI_FTS_RO_POOL.get_or_init(|| Mutex::new(VecDeque::new()));
    let mut guard = pool.lock().unwrap_or_else(|p| p.into_inner());
    gen_counter.fetch_add(1, Ordering::AcqRel);
    guard.retain(|entry| entry.key != key);
}

/// 立即驱逐指定项目下全部只读 FTS 连接并递增该项目的已有写代次，
/// 确保 Windows 在项目切换或关闭时即刻释放 SQLite 文件句柄且在途读不会回填旧句柄。
pub(crate) fn evict_wiki_fts_ro_pool_for_project(project_path: &str) {
    let prefix = wiki_fts_project_prefix(project_path);
    if prefix.is_empty() {
        return;
    }
    let prefix_slash = format!("{prefix}/");
    let pool = WIKI_FTS_RO_POOL.get_or_init(|| Mutex::new(VecDeque::new()));
    let mut pool_guard = pool.lock().unwrap_or_else(|p| p.into_inner());
    if let Some(gens_map) = WIKI_FTS_WRITE_GENS.get() {
        let gens_guard = gens_map.lock().unwrap_or_else(|p| p.into_inner());
        for (key, counter) in gens_guard.iter() {
            if key == &prefix || key.starts_with(&prefix_slash) {
                counter.fetch_add(1, Ordering::AcqRel);
            }
        }
    }
    pool_guard.retain(|entry| entry.key != prefix && !entry.key.starts_with(&prefix_slash));
}

/// 从只读连接池借出匹配当前写代次且已完成 schema 检查的连接；
/// 若底层库尚无期望表则返回 `Ok(None)` 且不入池。
fn with_read_only_conn<T, F>(db_path: &Path, f: F) -> Result<Option<T>, String>
where
    F: FnOnce(&Connection) -> Result<T, String>,
{
    let key = wiki_fts_lock_key(db_path);
    let gen_counter = wiki_fts_write_gen(&key);
    let current_gen = gen_counter.load(Ordering::Acquire);

    let cached_conn = {
        let pool = WIKI_FTS_RO_POOL.get_or_init(|| Mutex::new(VecDeque::new()));
        let mut guard = pool.lock().unwrap_or_else(|p| p.into_inner());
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
                return Ok(None);
            }
            conn
        }
    };

    let result = f(&conn);
    if result.is_ok() {
        let pool = WIKI_FTS_RO_POOL.get_or_init(|| Mutex::new(VecDeque::new()));
        let mut guard = pool.lock().unwrap_or_else(|p| p.into_inner());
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
    result.map(Some)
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
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WikiFtsDeleteResult {
    pub deleted: bool,
    pub rel_path: String,
}

fn unix_timestamp_secs() -> i64 {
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

fn init_write_connection(db_path: &Path) -> Result<Connection, String> {
    if let Some(parent) = db_path.parent() {
        fs::create_dir_all(parent)
            .map_err(|e| format!("创建 wiki-fts 目录失败 {}: {e}", parent.display()))?;
    }
    let conn = Connection::open(db_path)
        .map_err(|e| format!("打开 wiki-fts 数据库失败 {}: {e}", db_path.display()))?;
    conn.execute_batch(
        "PRAGMA busy_timeout = 5000;
         PRAGMA journal_mode = WAL;
         PRAGMA synchronous = NORMAL;
         PRAGMA temp_store = MEMORY;",
    )
    .map_err(|e| format!("配置 SQLite PRAGMA 失败: {e}"))?;
    Ok(conn)
}

fn ensure_schema(conn: &Connection) -> Result<(), String> {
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
         );",
    )
    .map_err(|e| format!("初始化 wiki-fts schema 失败: {e}"))
}

fn open_read_only(db_path: &Path) -> Result<Connection, String> {
    let flags = OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX;
    let conn = Connection::open_with_flags(db_path, flags)
        .map_err(|e| format!("只读打开 wiki-fts 失败 {}: {e}", db_path.display()))?;
    conn.execute_batch(
        "PRAGMA busy_timeout = 5000;
         PRAGMA query_only = ON;
         PRAGMA trusted_schema = OFF;
         PRAGMA mmap_size = 0;",
    )
    .map_err(|e| format!("设置只读 SQLite 安全 PRAGMA 失败: {e}"))?;
    Ok(conn)
}

fn has_expected_tables(conn: &Connection) -> bool {
    conn.prepare_cached(
        "SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name IN ('wiki_docs', 'wiki_docs_fts')",
    )
    .and_then(|mut stmt| stmt.query_row([], |r| r.get::<_, i64>(0)))
    .map(|cnt| cnt == 2)
    .unwrap_or(false)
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
            .map_err(|e| format!("查询待删除文档失败: {e}"))?;
        stmt.query_row(params![rel_path], |row| {
            Ok((row.get(0)?, row.get(1)?, row.get(2)?))
        })
        .optional()
        .map_err(|e| format!("查询待删除文档失败: {e}"))?
    };

    let Some((doc_id, title_tok, content_tok)) = existing else {
        return Ok(false);
    };
    if let (Some(tt), Some(ct)) = (title_tok, content_tok) {
        let mut stmt = conn
            .prepare_cached(
                "INSERT INTO wiki_docs_fts(wiki_docs_fts, rowid, title_tokens, content_tokens)
                 VALUES('delete', ?1, ?2, ?3)",
            )
            .map_err(|e| format!("FTS5 删除旧索引项失败: {e}"))?;
        stmt.execute(params![doc_id, tt, ct])
            .map_err(|e| format!("FTS5 删除旧索引项失败: {e}"))?;
    }
    {
        let mut stmt = conn
            .prepare_cached("DELETE FROM wiki_docs_tokens WHERE rowid_id = ?1")
            .map_err(|e| format!("删除分词表记录失败: {e}"))?;
        stmt.execute(params![doc_id])
            .map_err(|e| format!("删除分词表记录失败: {e}"))?;
    }
    {
        let mut stmt = conn
            .prepare_cached("DELETE FROM wiki_docs WHERE id = ?1")
            .map_err(|e| format!("删除文档记录失败: {e}"))?;
        stmt.execute(params![doc_id])
            .map_err(|e| format!("删除文档记录失败: {e}"))?;
    }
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

    {
        let mut stmt = conn
            .prepare_cached(
                "INSERT INTO wiki_docs(rel_path, virtual_path, title, content, updated_at)
                 VALUES(?1, ?2, ?3, ?4, ?5)",
            )
            .map_err(|e| format!("写入 wiki_docs 失败: {e}"))?;
        stmt.execute(params![rel_path, virtual_path, title, content, updated_at])
            .map_err(|e| format!("写入 wiki_docs 失败: {e}"))?;
    }
    let doc_id = conn.last_insert_rowid();

    {
        let mut stmt = conn
            .prepare_cached(
                "INSERT INTO wiki_docs_tokens(rowid_id, title_tokens, content_tokens)
                 VALUES(?1, ?2, ?3)",
            )
            .map_err(|e| format!("写入 wiki_docs_tokens 失败: {e}"))?;
        stmt.execute(params![doc_id, title_tok, content_tok])
            .map_err(|e| format!("写入 wiki_docs_tokens 失败: {e}"))?;
    }
    {
        let mut stmt = conn
            .prepare_cached(
                "INSERT INTO wiki_docs_fts(rowid, title_tokens, content_tokens)
                 VALUES(?1, ?2, ?3)",
            )
            .map_err(|e| format!("写入 wiki_docs_fts 失败: {e}"))?;
        stmt.execute(params![doc_id, title_tok, content_tok])
            .map_err(|e| format!("写入 wiki_docs_fts 失败: {e}"))?;
    }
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

struct CollectedWikiFiles {
    files: Vec<(String, PathBuf)>,
    skipped_drafts: usize,
    errors: Vec<String>,
}

fn collect_wiki_markdown_files(wiki_root: &Path) -> CollectedWikiFiles {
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
        let entries = match fs::read_dir(&dir) {
            Ok(it) => it,
            Err(e) => {
                errors.push(format!("读取目录失败 {}: {e}", dir.display()));
                continue;
            }
        };
        for entry_res in entries {
            let entry = match entry_res {
                Ok(ent) => ent,
                Err(e) => {
                    errors.push(format!("遍历目录项失败: {e}"));
                    continue;
                }
            };
            let path = entry.path();
            let name = entry.file_name().to_string_lossy().to_string();
            if name.starts_with('.') {
                continue;
            }
            let file_type = match entry.file_type() {
                Ok(ft) => ft,
                Err(e) => {
                    errors.push(format!("读取元数据失败 {}: {e}", path.display()));
                    continue;
                }
            };
            if file_type.is_symlink() {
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

fn build_quoted_fts_queries(raw_query: &str) -> (String, Option<String>) {
    let tokenized = tokenize_fts_query(raw_query);
    let mut seen = HashSet::new();
    let mut terms = Vec::new();
    for tok in tokenized.split_whitespace() {
        if tok.is_empty() {
            continue;
        }
        let clean = format!("\"{}\"", tok.replace('"', "\"\""));
        if seen.insert(clean.clone()) {
            terms.push(clean);
            if terms.len() >= MAX_QUERY_TOKENS {
                break;
            }
        }
    }
    if terms.is_empty() {
        return (String::new(), None);
    }
    let and_expr = terms.join(" ");
    let or_expr = if terms.len() > 1 {
        Some(terms.join(" OR "))
    } else {
        None
    };
    (and_expr, or_expr)
}

fn extract_snippet_needle(raw_query: &str) -> String {
    raw_query
        .split_whitespace()
        .find(|w| w.chars().count() >= 2)
        .unwrap_or(raw_query)
        .trim()
        .to_lowercase()
}

fn format_windowed_snippet(excerpt: &str, start_pos: usize, total_chars: usize) -> String {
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

#[cfg_attr(not(test), allow(dead_code))]
fn make_snippet(content: &str, raw_query: &str) -> String {
    let trimmed = content.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    if trimmed.len() <= MAX_SNIPPET_CHARS || trimmed.chars().nth(MAX_SNIPPET_CHARS).is_none() {
        return trimmed.replace('\r', "");
    }
    let needle = extract_snippet_needle(raw_query);

    let start_byte = if needle.is_empty() {
        0
    } else if needle.is_ascii() {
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
            .unwrap_or(0)
    } else if let Some(match_byte) = trimmed.find(&needle) {
        trimmed[..match_byte]
            .char_indices()
            .rev()
            .nth(59)
            .map(|(idx, _)| idx)
            .unwrap_or(0)
    } else {
        let lowered = trimmed.to_lowercase();
        lowered
            .find(&needle)
            .map(|lower_byte| {
                let char_offset = lowered[..lower_byte].chars().count();
                let start_char = char_offset.saturating_sub(60);
                trimmed
                    .char_indices()
                    .nth(start_char)
                    .map(|(idx, _)| idx)
                    .unwrap_or(0)
            })
            .unwrap_or(0)
    };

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

fn run_fts_query(
    conn: &Connection,
    fts_expr: &str,
    limit: usize,
    raw_query: &str,
    normalized_project: &str,
    wiki_dir_name: &str,
) -> Result<Vec<WikiFtsHit>, String> {
    let needle = extract_snippet_needle(raw_query);
    // 先物化 FTS5 Top-K rowid，再仅对命中行在 SQLite 侧做有界 UTF-8 安全窗口切片，
    // 避免整章 Markdown 正文跨 FFI 拷入 Rust 再做全文 lowercase + Vec<char>。
    let sql = "WITH top_fts AS MATERIALIZED (
                   SELECT rowid, bm25(wiki_docs_fts, 3.0, 1.0) AS rank_score
                   FROM wiki_docs_fts
                   WHERE wiki_docs_fts MATCH ?1
                   ORDER BY rank_score ASC
                   LIMIT ?2
               )
               SELECT d.rel_path,
                      d.title,
                      CASE
                        WHEN length(d.content) > ?4 AND ?3 != '' AND instr(lower(d.content), ?3) > 0 THEN
                          substr(d.content, max(1, instr(lower(d.content), ?3) - 60), ?4)
                        ELSE
                          substr(d.content, 1, ?4)
                      END AS excerpt,
                      length(d.content) AS total_chars,
                      CASE
                        WHEN length(d.content) > ?4 AND ?3 != '' AND instr(lower(d.content), ?3) > 0 THEN
                          max(1, instr(lower(d.content), ?3) - 60)
                        ELSE 1
                      END AS start_pos,
                      top_fts.rank_score
               FROM top_fts
               JOIN wiki_docs d ON d.id = top_fts.rowid
               ORDER BY top_fts.rank_score ASC";
    let mut stmt = conn
        .prepare_cached(sql)
        .map_err(|e| format!("准备 wiki-fts 检索 SQL 失败: {e}"))?;
    let rows = stmt
        .query_map(
            params![fts_expr, limit as i64, needle, MAX_SNIPPET_CHARS as i64],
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
        .map_err(|e| format!("执行 wiki-fts 检索失败: {e}"))?;

    let mut hits = Vec::new();
    for item in rows {
        let (rel_path, title, excerpt, total_chars, start_pos, bm25_val) =
            item.map_err(|e| format!("读取 wiki-fts 命中行失败: {e}"))?;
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

fn wiki_fts_rebuild_sync(project_path: &str) -> Result<WikiFtsRebuildResult, String> {
    let started = Instant::now();
    let root = resolve_wiki_root(project_path)?;
    let db_path = wiki_fts_db_path_from_root(&root.project_root, Access::Write)?;
    let CollectedWikiFiles {
        files,
        skipped_drafts,
        mut errors,
    } = collect_wiki_markdown_files(&root.wiki_root);

    // 流式读取首篇可用文档以在 DROP 旧索引前验证至少存在可读文档，同时避免全量章节正文驻留内存。
    let mut files_iter = files.into_iter();
    let mut first_doc: Option<(String, String, String, String)> = None;
    for (rel_path, phys_path) in files_iter.by_ref() {
        match fs::read_to_string(&phys_path) {
            Ok(content) => {
                let title = extract_markdown_title(&rel_path, &content);
                let vpath = normalize_to_virtual_wiki_path(
                    &root.normalized_project,
                    root.wiki_dir_name,
                    &rel_path,
                );
                first_doc = Some((rel_path, vpath, title, content));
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

    let lock_key = wiki_fts_lock_key(&db_path);
    let write_lock = wiki_fts_write_lock(&db_path);
    let _write_guard = write_lock.lock().unwrap_or_else(|p| p.into_inner());
    bump_write_gen_and_evict(&lock_key);
    let mut conn = init_write_connection(&db_path)?;
    let tx = conn
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(|e| format!("开启 wiki-fts 重建事务失败: {e}"))?;
    tx.execute_batch(
        "DROP TABLE IF EXISTS wiki_docs_fts;
         DROP TABLE IF EXISTS wiki_docs_tokens;
         DROP TABLE IF EXISTS wiki_docs;
         DROP TABLE IF EXISTS meta;",
    )
    .map_err(|e| format!("清理旧 wiki-fts 表失败: {e}"))?;
    ensure_schema(&tx)?;

    let now = unix_timestamp_secs();
    let mut indexed = 0usize;
    if let Some((rel_path, vpath, title, content)) = first_doc {
        insert_doc_fresh_in_tx(&tx, &rel_path, &vpath, &title, &content, now)?;
        indexed += 1;
    }
    for (rel_path, phys_path) in files_iter {
        match fs::read_to_string(&phys_path) {
            Ok(content) => {
                let title = extract_markdown_title(&rel_path, &content);
                let vpath = normalize_to_virtual_wiki_path(
                    &root.normalized_project,
                    root.wiki_dir_name,
                    &rel_path,
                );
                insert_doc_fresh_in_tx(&tx, &rel_path, &vpath, &title, &content, now)?;
                indexed += 1;
            }
            Err(e) => errors.push(format!("读取失败 {}: {e}", phys_path.display())),
        }
    }

    tx.execute(
        "INSERT OR REPLACE INTO meta(key, value) VALUES('schema_version', ?1), ('wiki_dir', ?2), ('updated_at', ?3)",
        params![SCHEMA_VERSION, root.wiki_dir_name, now.to_string()],
    )
    .map_err(|e| format!("写入 wiki-fts 元数据失败: {e}"))?;
    tx.commit()
        .map_err(|e| format!("提交 wiki-fts 重建事务失败: {e}"))?;
    bump_write_gen_and_evict(&lock_key);

    Ok(WikiFtsRebuildResult {
        indexed,
        skipped_drafts,
        errors,
        elapsed_ms: started.elapsed().as_secs_f64() * 1000.0,
        db_path: db_path.to_string_lossy().to_string(),
    })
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
        });
    }

    let content = fs::read_to_string(&resolved.physical_path).map_err(|e| {
        format!(
            "读取 Markdown 失败 {}: {e}",
            resolved.physical_path.display()
        )
    })?;
    let title = extract_markdown_title(&resolved.rel_path, &content);
    let now = unix_timestamp_secs();

    let lock_key = wiki_fts_lock_key(&db_path);
    let write_lock = wiki_fts_write_lock(&db_path);
    let _write_guard = write_lock.lock().unwrap_or_else(|p| p.into_inner());
    let mut conn = init_write_connection(&db_path)?;
    let tx = conn
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(|e| format!("开启 wiki-fts 增量更新事务失败: {e}"))?;
    ensure_schema(&tx)?;
    upsert_doc_in_tx(
        &tx,
        &resolved.rel_path,
        &resolved.virtual_path,
        &title,
        &content,
        now,
    )?;
    tx.execute(
        "INSERT OR REPLACE INTO meta(key, value) VALUES('schema_version', ?1), ('updated_at', ?2)",
        params![SCHEMA_VERSION, now.to_string()],
    )
    .map_err(|e| format!("更新 wiki-fts 时间戳失败: {e}"))?;
    tx.commit()
        .map_err(|e| format!("提交 wiki-fts 增量更新失败: {e}"))?;
    bump_write_gen_and_evict(&lock_key);

    Ok(WikiFtsUpsertResult {
        updated: true,
        skipped_draft: false,
        rel_path: resolved.rel_path,
        virtual_path: resolved.virtual_path,
    })
}

fn wiki_fts_delete_sync(
    project_path: &str,
    file_path: &str,
) -> Result<WikiFtsDeleteResult, String> {
    let (resolved, db_path) =
        resolve_wiki_file_and_db_path(project_path, file_path, Access::Read, Access::Write)?;
    let lock_key = wiki_fts_lock_key(&db_path);
    let write_lock = wiki_fts_write_lock(&db_path);
    let _write_guard = write_lock.lock().unwrap_or_else(|p| p.into_inner());
    if !db_path.is_file() {
        return Ok(WikiFtsDeleteResult {
            deleted: false,
            rel_path: resolved.rel_path,
        });
    }

    let mut conn = init_write_connection(&db_path)?;
    if !has_expected_tables(&conn) {
        return Ok(WikiFtsDeleteResult {
            deleted: false,
            rel_path: resolved.rel_path,
        });
    }
    let tx = conn
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(|e| format!("开启 wiki-fts 删除事务失败: {e}"))?;
    let deleted = delete_doc_in_tx(&tx, &resolved.rel_path)?;
    tx.commit()
        .map_err(|e| format!("提交 wiki-fts 删除事务失败: {e}"))?;
    if deleted {
        bump_write_gen_and_evict(&lock_key);
    }

    Ok(WikiFtsDeleteResult {
        deleted,
        rel_path: resolved.rel_path,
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
    let (and_expr, or_expr) = build_quoted_fts_queries(trimmed_query);
    if and_expr.is_empty() {
        return Ok(Vec::new());
    }

    let maybe_hits = with_read_only_conn(&db_path, |conn| {
        let mut hits = run_fts_query(
            conn,
            &and_expr,
            capped_limit,
            trimmed_query,
            &root.normalized_project,
            root.wiki_dir_name,
        )?;
        if hits.is_empty() {
            if let Some(fallback_or) = or_expr.as_deref() {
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
    })?;
    Ok(maybe_hits.unwrap_or_default())
}

fn wiki_fts_stats_sync(project_path: &str) -> Result<WikiFtsStats, String> {
    let root = resolve_wiki_root(project_path)?;
    let db_path = wiki_fts_db_path_from_root(&root.project_root, Access::Read)?;
    let db_path_str = db_path.to_string_lossy().to_string();
    if !db_path.is_file() {
        return Ok(WikiFtsStats {
            ready: false,
            doc_count: 0,
            wiki_dir: root.wiki_dir_name.to_string(),
            db_path: db_path_str,
            updated_at: 0,
        });
    }

    let stats_opt = with_read_only_conn(&db_path, |conn| {
        let doc_count: i64 = conn
            .prepare_cached("SELECT COUNT(*) FROM wiki_docs")
            .and_then(|mut stmt| stmt.query_row([], |r| r.get(0)))
            .map_err(|e| format!("统计 wiki_docs 失败: {e}"))?;
        let updated_at: i64 = conn
            .prepare_cached("SELECT value FROM meta WHERE key = 'updated_at'")
            .and_then(|mut stmt| stmt.query_row([], |r| r.get::<_, String>(0)))
            .ok()
            .and_then(|s| s.parse::<i64>().ok())
            .unwrap_or(0);
        Ok((doc_count, updated_at))
    })?;

    let Some((doc_count, updated_at)) = stats_opt else {
        return Ok(WikiFtsStats {
            ready: false,
            doc_count: 0,
            wiki_dir: root.wiki_dir_name.to_string(),
            db_path: db_path_str,
            updated_at: 0,
        });
    };

    Ok(WikiFtsStats {
        ready: true,
        doc_count: doc_count.max(0) as usize,
        wiki_dir: root.wiki_dir_name.to_string(),
        db_path: db_path_str,
        updated_at,
    })
}

#[tauri::command]
pub async fn wiki_fts_rebuild(project_path: String) -> Result<WikiFtsRebuildResult, String> {
    crate::panic_guard::run_guarded_async("wiki_fts_rebuild", async move {
        crate::app_lock::require_unlocked_async().await?;
        tauri::async_runtime::spawn_blocking(move || {
            crate::panic_guard::run_guarded("wiki_fts_rebuild", || {
                wiki_fts_rebuild_sync(&project_path)
            })
        })
        .await
        .map_err(|e| format!("wiki-fts 后台任务异常: {e}"))?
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
        tauri::async_runtime::spawn_blocking(move || {
            crate::panic_guard::run_guarded("wiki_fts_upsert", || {
                wiki_fts_upsert_sync(&project_path, &file_path)
            })
        })
        .await
        .map_err(|e| format!("wiki-fts 后台任务异常: {e}"))?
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
        tauri::async_runtime::spawn_blocking(move || {
            crate::panic_guard::run_guarded("wiki_fts_delete", || {
                wiki_fts_delete_sync(&project_path, &file_path)
            })
        })
        .await
        .map_err(|e| format!("wiki-fts 后台任务异常: {e}"))?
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
        tauri::async_runtime::spawn_blocking(move || {
            crate::panic_guard::run_guarded("wiki_fts_search", || {
                wiki_fts_search_sync(&project_path, &query, limit)
            })
        })
        .await
        .map_err(|e| format!("wiki-fts 后台任务异常: {e}"))?
    })
    .await
}

#[tauri::command]
pub async fn wiki_fts_stats(project_path: String) -> Result<WikiFtsStats, String> {
    crate::panic_guard::run_guarded_async("wiki_fts_stats", async move {
        crate::app_lock::require_unlocked_async().await?;
        tauri::async_runtime::spawn_blocking(move || {
            crate::panic_guard::run_guarded("wiki_fts_stats", || wiki_fts_stats_sync(&project_path))
        })
        .await
        .map_err(|e| format!("wiki-fts 后台任务异常: {e}"))?
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::fs_scope::with_test_scope_override;

    fn make_temp_wiki_project(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "qmai_wiki_fts_{tag}_{}_{}",
            std::process::id(),
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or(0)
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(dir.join("QM/entities")).expect("mkdir QM/entities");
        fs::create_dir_all(dir.join("QM/chapters")).expect("mkdir QM/chapters");
        fs::create_dir_all(dir.join("QM/outlines")).expect("mkdir QM/outlines");
        dir
    }

    #[test]
    fn rebuild_excludes_drafts_searches_cjk_under_25ms_and_supports_upsert_delete() {
        let dir = make_temp_wiki_project("full_cycle");
        fs::write(
            dir.join("QM/entities/林晚秋.md"),
            "# 林晚秋\n\n太虚剑宗外门弟子，手持青霜剑。",
        )
        .expect("write entity");
        fs::write(
            dir.join("QM/chapters/ch-001.md"),
            "# 第一章 破晓\n\n林晚秋在青云山巅迎战黑煞长老，触发 AlphaProtocol。",
        )
        .expect("write ch1");
        fs::write(
            dir.join("QM/chapters/ch-001-去AI味稿.md"),
            "# 草稿\n\nSecretDraftMarkerShouldBeExcluded",
        )
        .expect("write draft1");
        fs::write(
            dir.join("QM/outlines/arc.draft.md"),
            "# 大纲草稿\n\nAnotherDraftExcluded",
        )
        .expect("write draft2");

        let proj = dir.to_string_lossy().to_string();
        with_test_scope_override(false, None, || {
            let rebuilt =
                tauri::async_runtime::block_on(wiki_fts_rebuild(proj.clone())).expect("rebuild ok");
            assert_eq!(rebuilt.indexed, 2);
            assert_eq!(rebuilt.skipped_drafts, 2);
            assert!(rebuilt.errors.is_empty());

            // 预热 RO 连接池与 NTFS 页缓存，避免共享 Windows CI 并发单测时首查冷打开触发抖动；
            // 随后的热查仍严格断言 CJK FTS5 查询耗时 < 25ms。
            let _warmup = tauri::async_runtime::block_on(wiki_fts_search(
                proj.clone(),
                "林晚秋 青霜剑".to_string(),
                Some(10),
            ))
            .expect("warmup search cjk");

            let started = Instant::now();
            let hits = tauri::async_runtime::block_on(wiki_fts_search(
                proj.clone(),
                "林晚秋 青霜剑".to_string(),
                Some(10),
            ))
            .expect("search cjk");
            assert!(
                started.elapsed().as_millis() < 25,
                "CJK FTS5 search took too long: {:?}",
                started.elapsed()
            );
            assert!(!hits.is_empty());
            assert!(hits[0].path.contains("/QM/entities/林晚秋.md"));
            assert!(hits[0].score > 0.0);

            let en_hits = tauri::async_runtime::block_on(wiki_fts_search(
                proj.clone(),
                "AlphaProtocol".to_string(),
                Some(5),
            ))
            .expect("search english");
            assert_eq!(en_hits.len(), 1);

            let draft_hits = tauri::async_runtime::block_on(wiki_fts_search(
                proj.clone(),
                "SecretDraftMarkerShouldBeExcluded".to_string(),
                Some(5),
            ))
            .expect("search draft");
            assert!(draft_hits.is_empty());

            fs::write(
                dir.join("QM/outlines/main-arc.md"),
                "# 主线大纲\n\n天机阁密谋重启封魔阵。",
            )
            .expect("write outline");
            let upserted = tauri::async_runtime::block_on(wiki_fts_upsert(
                proj.clone(),
                "wiki/outlines/main-arc.md".to_string(),
            ))
            .expect("upsert via /wiki virtual path");
            assert!(upserted.updated);
            assert_eq!(upserted.rel_path, "outlines/main-arc.md");

            let outline_hits = tauri::async_runtime::block_on(wiki_fts_search(
                proj.clone(),
                "封魔阵".to_string(),
                Some(5),
            ))
            .expect("search upserted outline");
            assert_eq!(outline_hits.len(), 1);

            let stats =
                tauri::async_runtime::block_on(wiki_fts_stats(proj.clone())).expect("stats ok");
            assert!(stats.ready);
            assert_eq!(stats.doc_count, 3);
            assert_eq!(stats.wiki_dir, "QM");

            let quoted_hits = tauri::async_runtime::block_on(wiki_fts_search(
                proj.clone(),
                "\"林晚秋\" OR NOT * : ()".to_string(),
                Some(5),
            ))
            .expect("search with fts operators/punctuation must escape cleanly");
            assert!(!quoted_hits.is_empty());

            fs::remove_file(dir.join("QM/outlines/main-arc.md"))
                .expect("unlink file before delete");
            let deleted = tauri::async_runtime::block_on(wiki_fts_delete(
                proj.clone(),
                "QM/outlines/main-arc.md".to_string(),
            ))
            .expect("delete ok even after unlink");
            assert!(deleted.deleted);

            let after_del = tauri::async_runtime::block_on(wiki_fts_search(
                proj.clone(),
                "封魔阵".to_string(),
                Some(5),
            ))
            .expect("search after delete");
            assert!(after_del.is_empty());
        });

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn ro_pool_caches_connection_and_invalidates_on_upsert_delete_and_rebuild() {
        let dir = make_temp_wiki_project("ro_pool_inv");
        let long_body = format!(
            "# 长章\n\n{}青云秘境核心线索{}",
            "甲".repeat(400),
            "乙".repeat(400)
        );
        fs::write(dir.join("QM/chapters/ch-long.md"), &long_body).expect("write long chapter");
        let proj = dir.to_string_lossy().to_string();

        with_test_scope_override(false, None, || {
            let rebuilt = wiki_fts_rebuild_sync(&proj).expect("rebuild ok");
            let db_path = PathBuf::from(&rebuilt.db_path);
            let key = wiki_fts_lock_key(&db_path);
            let gen0 = wiki_fts_write_gen(&key).load(Ordering::Acquire);

            // 首次检索后连接入池，且长章摘要被裁剪在有界窗口内
            let hits1 = wiki_fts_search_sync(&proj, "青云秘境", Some(5)).expect("search1");
            assert_eq!(hits1.len(), 1);
            assert!(hits1[0].snippet.contains("青云秘境"));
            assert!(hits1[0].snippet.chars().count() <= MAX_SNIPPET_CHARS + 2);
            {
                let pool = WIKI_FTS_RO_POOL.get_or_init(|| Mutex::new(VecDeque::new()));
                let guard = pool.lock().unwrap_or_else(|p| p.into_inner());
                assert!(guard.iter().any(|e| e.key == key && e.generation == gen0));
            }

            // 二次检索命中连接池且代次不变
            let hits2 = wiki_fts_search_sync(&proj, "青云秘境", Some(5)).expect("search2");
            assert_eq!(hits2.len(), 1);
            assert_eq!(wiki_fts_write_gen(&key).load(Ordering::Acquire), gen0);

            // upsert 递增代次并驱逐旧连接，后续检索立刻可见新文档
            fs::write(
                dir.join("QM/entities/新角色.md"),
                "# 新角色\n\n掌握星陨剑法。",
            )
            .expect("write new doc");
            wiki_fts_upsert_sync(&proj, "QM/entities/新角色.md").expect("upsert");
            let gen1 = wiki_fts_write_gen(&key).load(Ordering::Acquire);
            assert!(gen1 > gen0);
            let hits3 = wiki_fts_search_sync(&proj, "星陨剑法", Some(5)).expect("search3");
            assert_eq!(hits3.len(), 1);

            // delete 递增代次并驱逐旧连接
            wiki_fts_delete_sync(&proj, "QM/entities/新角色.md").expect("delete");
            let gen2 = wiki_fts_write_gen(&key).load(Ordering::Acquire);
            assert!(gen2 > gen1);
            assert!(wiki_fts_search_sync(&proj, "星陨剑法", Some(5))
                .expect("search after delete")
                .is_empty());

            // rebuild 递增代次（重建开始 + 提交后两次）并驱逐旧连接
            wiki_fts_rebuild_sync(&proj).expect("rebuild2");
            let gen3 = wiki_fts_write_gen(&key).load(Ordering::Acquire);
            assert!(gen3 >= gen2 + 2);
            let hits4 = wiki_fts_search_sync(&proj, "青云秘境", Some(5)).expect("search4");
            assert_eq!(hits4.len(), 1);
        });

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn ro_pool_enforces_idle_ttl_and_project_scoped_eviction() {
        let dir_a = make_temp_wiki_project("ro_pool_ttl_a");
        let dir_b = make_temp_wiki_project("ro_pool_ttl_b");
        fs::write(dir_a.join("QM/a.md"), "# 甲\n\n苍穹剑意。").expect("write a");
        fs::write(dir_b.join("QM/b.md"), "# 乙\n\n寒月刀法。").expect("write b");
        let proj_a = dir_a.to_string_lossy().to_string();
        let proj_b = dir_b.to_string_lossy().to_string();

        with_test_scope_override(false, None, || {
            let reb_a = wiki_fts_rebuild_sync(&proj_a).expect("rebuild a");
            let reb_b = wiki_fts_rebuild_sync(&proj_b).expect("rebuild b");
            let key_a = wiki_fts_lock_key(Path::new(&reb_a.db_path));
            let key_b = wiki_fts_lock_key(Path::new(&reb_b.db_path));

            assert_eq!(
                wiki_fts_search_sync(&proj_a, "苍穹剑意", Some(5))
                    .expect("search a")
                    .len(),
                1
            );
            assert_eq!(
                wiki_fts_search_sync(&proj_b, "寒月刀法", Some(5))
                    .expect("search b")
                    .len(),
                1
            );

            // 1. 按项目路径驱逐（含尾部斜杠/大小写变体）仅移除项目 A 且递增其写代次，不影响项目 B。
            let gen_a_before = wiki_fts_write_gen(&key_a).load(Ordering::Acquire);
            #[cfg(windows)]
            let variant_a = format!("{}/", proj_a.replace('\\', "/").to_uppercase());
            #[cfg(not(windows))]
            let variant_a = format!("{proj_a}/");
            evict_wiki_fts_ro_pool_for_project(&variant_a);
            assert!(
                wiki_fts_write_gen(&key_a).load(Ordering::Acquire) > gen_a_before,
                "项目驱逐必须递增写代次以阻止在途查询回填旧连接"
            );
            {
                let pool = WIKI_FTS_RO_POOL.get_or_init(|| Mutex::new(VecDeque::new()));
                let guard = pool.lock().unwrap_or_else(|p| p.into_inner());
                assert!(!guard.iter().any(|e| e.key == key_a));
                assert!(guard.iter().any(|e| e.key == key_b));
            }

            // 2. 空闲 TTL 驱逐逻辑：超过 WIKI_FTS_RO_POOL_IDLE_TTL 的连接被清理，未过期连接保留。
            let base = Instant::now();
            let mut deque = VecDeque::new();
            deque.push_back(CachedRoConn {
                key: "expired".to_string(),
                generation: 1,
                last_used: base,
                conn: Connection::open_in_memory().expect("mem conn 1"),
            });
            deque.push_back(CachedRoConn {
                key: "fresh".to_string(),
                generation: 1,
                last_used: base + Duration::from_secs(60),
                conn: Connection::open_in_memory().expect("mem conn 2"),
            });
            evict_expired_ro_pool_locked(&mut deque, base + WIKI_FTS_RO_POOL_IDLE_TTL);
            assert_eq!(deque.len(), 1);
            assert_eq!(deque[0].key, "fresh");

            evict_wiki_fts_ro_pool_for_project(&proj_b);
        });

        let _ = fs::remove_dir_all(&dir_a);
        let _ = fs::remove_dir_all(&dir_b);
    }
}

#[cfg(test)]
mod w30_coverage_tests {
    use super::*;
    use crate::commands::wiki_paths::wiki_fts_db_path;
    use crate::fs_scope::with_test_scope_override;

    struct TempDirGuard {
        path: PathBuf,
        junctions: Vec<PathBuf>,
    }

    impl TempDirGuard {
        fn new(tag: &str) -> Self {
            let path = std::env::temp_dir().join(format!(
                "nb-w30-wikifts-{tag}-{}-{}",
                std::process::id(),
                uuid::Uuid::new_v4().simple()
            ));
            fs::create_dir_all(&path).expect("create temp dir");
            Self {
                path,
                junctions: Vec::new(),
            }
        }

        #[cfg(any(windows, unix))]
        fn register_junction(&mut self, link: PathBuf) {
            self.junctions.push(link);
        }
    }

    impl Drop for TempDirGuard {
        fn drop(&mut self) {
            for link in self.junctions.drain(..).rev() {
                #[cfg(windows)]
                let _ = fs::remove_dir(&link);
                #[cfg(not(windows))]
                let _ = fs::remove_file(&link);
            }
            let _ = fs::remove_dir_all(&self.path);
        }
    }

    #[test]
    fn dto_derives_and_text_helpers_cover_edge_cases() {
        let rebuild = WikiFtsRebuildResult {
            indexed: 2,
            skipped_drafts: 1,
            errors: vec!["err".to_string()],
            elapsed_ms: 1.5,
            db_path: "a.db".to_string(),
        };
        assert!(format!("{:?}", rebuild.clone()).contains("indexed"));
        assert_eq!(serde_json::to_value(&rebuild).unwrap()["skippedDrafts"], 1);

        let hit = WikiFtsHit {
            path: "/p/QM/a.md".to_string(),
            rel_path: "a.md".to_string(),
            title: "T".to_string(),
            snippet: "S".to_string(),
            score: 1.2,
        };
        assert!(format!("{:?}", hit.clone()).contains("rel_path"));
        assert_eq!(serde_json::to_value(&hit).unwrap()["relPath"], "a.md");

        let stats = WikiFtsStats {
            ready: true,
            doc_count: 3,
            wiki_dir: "QM".to_string(),
            db_path: "b.db".to_string(),
            updated_at: 100,
        };
        assert!(format!("{:?}", stats.clone()).contains("doc_count"));
        assert_eq!(serde_json::to_value(&stats).unwrap()["docCount"], 3);

        let upsert = WikiFtsUpsertResult {
            updated: true,
            skipped_draft: false,
            rel_path: "a.md".to_string(),
            virtual_path: "/p/QM/a.md".to_string(),
        };
        assert!(format!("{:?}", upsert.clone()).contains("virtual_path"));
        assert_eq!(
            serde_json::to_value(&upsert).unwrap()["virtualPath"],
            "/p/QM/a.md"
        );

        let del = WikiFtsDeleteResult {
            deleted: false,
            rel_path: "a.md".to_string(),
        };
        assert!(format!("{:?}", del.clone()).contains("deleted"));
        assert_eq!(serde_json::to_value(&del).unwrap()["relPath"], "a.md");

        // extract_markdown_title
        assert_eq!(
            extract_markdown_title("dir/fallback.md", "#   \n# 真实标题\n正文"),
            "真实标题"
        );
        let late_heading = format!("{}# 太晚了", "\n".repeat(25));
        assert_eq!(
            extract_markdown_title("dir/fallback.md", &late_heading),
            "fallback"
        );
        assert_eq!(
            extract_markdown_title("dir/plain.md", "无标题正文"),
            "plain"
        );

        // build_quoted_fts_queries
        assert_eq!(build_quoted_fts_queries(""), (String::new(), None));
        assert_eq!(build_quoted_fts_queries("  \t\n "), (String::new(), None));
        assert_eq!(
            build_quoted_fts_queries("!@#$%^&*()"),
            ("\"!@#$%^&*()\"".to_string(), None)
        );
        assert_eq!(
            build_quoted_fts_queries("a\"b"),
            (
                "\"a\" \"b\"".to_string(),
                Some("\"a\" OR \"b\"".to_string())
            )
        );
        let (single_and, single_or) = build_quoted_fts_queries("alpha");
        assert_eq!(single_and, "\"alpha\"");
        assert!(single_or.is_none());
        let (multi_and, multi_or) = build_quoted_fts_queries("alpha beta alpha");
        assert_eq!(multi_and, "\"alpha\" \"beta\"");
        assert_eq!(multi_or.as_deref(), Some("\"alpha\" OR \"beta\""));
        let many_words = (0..30)
            .map(|i| format!("tok{i}"))
            .collect::<Vec<_>>()
            .join(" ");
        let (capped_and, capped_or) = build_quoted_fts_queries(&many_words);
        assert_eq!(capped_and.split_whitespace().count(), MAX_QUERY_TOKENS);
        assert!(capped_or.is_some());

        // make_snippet
        assert_eq!(make_snippet("   \r\n  ", "alpha"), "");
        assert_eq!(make_snippet("line1\r\nline2", "line1"), "line1\nline2");
        let head = "a".repeat(200);
        let tail = "b".repeat(250);
        let long_mid = format!("{head}NEEDLE{tail}");
        let mid_snip = make_snippet(&long_mid, "needle");
        assert!(mid_snip.starts_with('…') && mid_snip.ends_with('…'));
        assert!(mid_snip.contains("NEEDLE"));

        let long_start = format!("NEEDLE{}", "c".repeat(400));
        let start_snip = make_snippet(&long_start, "needle");
        assert!(!start_snip.starts_with('…') && start_snip.ends_with('…'));

        let long_end = format!("{}NEEDLE", "d".repeat(400));
        let end_snip = make_snippet(&long_end, "needle");
        assert!(end_snip.starts_with('…') && !end_snip.ends_with('…'));

        let nomatch_snip = make_snippet(&long_end, "absent");
        assert!(!nomatch_snip.starts_with('…') && nomatch_snip.ends_with('…'));
        let single_char_snip = make_snippet(&long_mid, "x");
        assert!(!single_char_snip.is_empty());
        let empty_q_snip = make_snippet(&long_mid, "   ");
        assert!(empty_q_snip.ends_with('…'));
    }

    #[test]
    fn sqlite_helpers_cover_error_and_edge_branches() {
        let tmp = TempDirGuard::new("sql");

        // init_write_connection 错误分支
        let blocker = tmp.path.join("blocker");
        fs::write(&blocker, b"x").unwrap();
        assert!(init_write_connection(&blocker.join("wiki.db"))
            .unwrap_err()
            .contains("创建 wiki-fts 目录失败"));
        let dir_as_db = tmp.path.join("dir-db");
        fs::create_dir_all(&dir_as_db).unwrap();
        assert!(init_write_connection(&dir_as_db)
            .unwrap_err()
            .contains("打开 wiki-fts 数据库失败"));

        // open_read_only 缺失文件
        assert!(open_read_only(&tmp.path.join("missing.db"))
            .unwrap_err()
            .contains("只读打开 wiki-fts 失败"));

        // has_expected_tables 与 ensure_schema 只读报错
        let db_file = tmp.path.join("ro.db");
        {
            let conn = init_write_connection(&db_file).unwrap();
            assert!(!has_expected_tables(&conn));
            conn.execute("CREATE TABLE wiki_docs (id INTEGER PRIMARY KEY)", [])
                .unwrap();
            assert!(!has_expected_tables(&conn));
        }
        let ro_conn = open_read_only(&db_file).unwrap();
        assert!(ensure_schema(&ro_conn)
            .unwrap_err()
            .contains("初始化 wiki-fts schema 失败"));
        drop(ro_conn);

        // delete_doc_in_tx / upsert_doc_in_tx 正常与错误路径
        let conn = Connection::open_in_memory().unwrap();
        ensure_schema(&conn).unwrap();
        assert!(has_expected_tables(&conn));
        assert!(!delete_doc_in_tx(&conn, "nope.md").unwrap());

        // 仅有 wiki_docs 无 tokens 行（LEFT JOIN None 分支）
        conn.execute(
            "INSERT INTO wiki_docs(rel_path, virtual_path, title, content, updated_at)
             VALUES('orphan.md', '/p/QM/orphan.md', 'Orphan', 'Body', 1)",
            [],
        )
        .unwrap();
        assert!(delete_doc_in_tx(&conn, "orphan.md").unwrap());

        // 正常 upsert 与覆盖更新
        upsert_doc_in_tx(&conn, "a.md", "/p/QM/a.md", "T1", "alpha", 1).unwrap();
        upsert_doc_in_tx(&conn, "a.md", "/p/QM/a.md", "T2", "beta", 2).unwrap();

        // 触发器覆盖 delete_doc_in_tx 两条 DELETE 错误路径
        conn.execute_batch(
            "CREATE TRIGGER block_del_docs BEFORE DELETE ON wiki_docs
             BEGIN SELECT RAISE(ABORT, 'del-doc'); END;",
        )
        .unwrap();
        assert!(delete_doc_in_tx(&conn, "a.md")
            .unwrap_err()
            .contains("删除文档记录失败"));
        conn.execute_batch("DROP TRIGGER block_del_docs;").unwrap();

        upsert_doc_in_tx(&conn, "b.md", "/p/QM/b.md", "T", "gamma", 3).unwrap();
        conn.execute_batch(
            "CREATE TRIGGER block_del_tok BEFORE DELETE ON wiki_docs_tokens
             BEGIN SELECT RAISE(ABORT, 'del-tok'); END;",
        )
        .unwrap();
        assert!(delete_doc_in_tx(&conn, "b.md")
            .unwrap_err()
            .contains("删除分词表记录失败"));
        conn.execute_batch("DROP TRIGGER block_del_tok;").unwrap();

        // 触发器覆盖 upsert_doc_in_tx 写入错误路径
        conn.execute_batch(
            "CREATE TRIGGER block_ins_tok BEFORE INSERT ON wiki_docs_tokens
             BEGIN SELECT RAISE(ABORT, 'ins-tok'); END;",
        )
        .unwrap();
        assert!(
            upsert_doc_in_tx(&conn, "c.md", "/p/QM/c.md", "T", "delta", 4)
                .unwrap_err()
                .contains("写入 wiki_docs_tokens 失败")
        );
        conn.execute_batch("DROP TRIGGER block_ins_tok;").unwrap();

        conn.execute_batch(
            "CREATE TRIGGER block_ins_doc BEFORE INSERT ON wiki_docs
             BEGIN SELECT RAISE(ABORT, 'ins-doc'); END;",
        )
        .unwrap();
        assert!(upsert_doc_in_tx(&conn, "d.md", "/p/QM/d.md", "T", "eps", 5)
            .unwrap_err()
            .contains("写入 wiki_docs 失败"));
        conn.execute_batch("DROP TRIGGER block_ins_doc;").unwrap();

        // 删除 FTS 表触发 FTS delete 与 FTS insert 错误
        upsert_doc_in_tx(&conn, "e.md", "/p/QM/e.md", "T", "zeta", 6).unwrap();
        conn.execute_batch("DROP TABLE wiki_docs_fts;").unwrap();
        assert!(delete_doc_in_tx(&conn, "e.md")
            .unwrap_err()
            .contains("FTS5 删除旧索引项失败"));
        assert!(upsert_doc_in_tx(&conn, "f.md", "/p/QM/f.md", "T", "eta", 7)
            .unwrap_err()
            .contains("写入 wiki_docs_fts 失败"));

        // run_fts_query: prepare 错误 / query_map 语法错误 / row decode 错误
        let empty_conn = Connection::open_in_memory().unwrap();
        assert!(
            run_fts_query(&empty_conn, "\"alpha\"", 5, "alpha", "/p", "QM")
                .unwrap_err()
                .contains("准备 wiki-fts 检索 SQL 失败")
        );
        let q_conn = Connection::open_in_memory().unwrap();
        ensure_schema(&q_conn).unwrap();
        assert!(
            run_fts_query(&q_conn, "\"unclosed", 5, "unclosed", "/p", "QM")
                .unwrap_err()
                .contains("读取 wiki-fts 命中行失败")
        );

        let bad_row_conn = Connection::open_in_memory().unwrap();
        bad_row_conn
            .execute_batch(
                "CREATE TABLE wiki_docs (id INTEGER PRIMARY KEY, rel_path TEXT, title BLOB, content TEXT);
                 CREATE VIRTUAL TABLE wiki_docs_fts USING fts5(title_tokens, content_tokens);
                 INSERT INTO wiki_docs(id, rel_path, title, content) VALUES(1, 'x.md', X'deadbeef', 'hello');
                 INSERT INTO wiki_docs_fts(rowid, title_tokens, content_tokens) VALUES(1, 'alpha', 'alpha');",
            )
            .unwrap();
        assert!(
            run_fts_query(&bad_row_conn, "\"alpha\"", 5, "alpha", "/p", "QM")
                .unwrap_err()
                .contains("读取 wiki-fts 命中行失败")
        );
    }

    #[test]
    fn collect_and_sync_commands_cover_missing_empty_and_fallback_branches() {
        #[cfg_attr(not(any(windows, unix)), allow(unused_mut))]
        let mut tmp = TempDirGuard::new("sync");

        // collect_wiki_markdown_files: 缺失目录 / 普通文件 / 隐藏文件 / 非 md / 草稿 / junction
        let absent = collect_wiki_markdown_files(&tmp.path.join("absent"));
        assert!(absent.files.is_empty() && absent.errors.is_empty());

        let as_file = tmp.path.join("not-dir.md");
        fs::write(&as_file, b"hi").unwrap();
        let file_res = collect_wiki_markdown_files(&as_file);
        assert_eq!(file_res.errors.len(), 1);

        let wiki_dir = tmp.path.join("scan-root");
        fs::create_dir_all(wiki_dir.join("sub")).unwrap();
        fs::write(wiki_dir.join(".hidden.md"), "# hidden").unwrap();
        fs::write(wiki_dir.join("note.txt"), "skip").unwrap();
        fs::write(wiki_dir.join("sub/doc.md"), "# doc").unwrap();
        fs::write(wiki_dir.join("sub/doc.draft.md"), "# draft").unwrap();
        #[cfg(any(windows, unix))]
        {
            let ext = tmp.path.join("ext-wiki");
            fs::create_dir_all(&ext).unwrap();
            fs::write(ext.join("linked.md"), "# linked").unwrap();
            let link = wiki_dir.join("linked");
            #[cfg(windows)]
            let linked = std::process::Command::new("cmd")
                .args([
                    "/C",
                    "mklink",
                    "/J",
                    &link.to_string_lossy(),
                    &ext.to_string_lossy(),
                ])
                .output()
                .map(|o| o.status.success())
                .unwrap_or(false);
            #[cfg(unix)]
            let linked = std::os::unix::fs::symlink(&ext, &link).is_ok();
            if linked {
                tmp.register_junction(link);
            }
        }
        let scanned = collect_wiki_markdown_files(&wiki_dir);
        assert_eq!(scanned.files.len(), 1);
        assert_eq!(scanned.files[0].0, "sub/doc.md");
        assert_eq!(scanned.skipped_drafts, 1);

        // sync 入口边界
        let proj_dir = tmp.path.join("proj");
        fs::create_dir_all(&proj_dir).unwrap();
        let proj = proj_dir.to_string_lossy().to_string();

        with_test_scope_override(false, None, || {
            // 无 DB 时 stats / search / delete
            let st0 = wiki_fts_stats_sync(&proj).unwrap();
            assert!(!st0.ready && st0.doc_count == 0);
            assert!(wiki_fts_search_sync(&proj, "   ", None).unwrap().is_empty());
            assert!(wiki_fts_search_sync(&proj, "alpha", None)
                .unwrap()
                .is_empty());
            let d0 = wiki_fts_delete_sync(&proj, "QM/a.md").unwrap();
            assert!(!d0.deleted);

            // 空 DB（无期望表）时 stats / search / delete
            let db_path = wiki_fts_db_path(&proj, Access::Write).unwrap();
            {
                let _c = init_write_connection(&db_path).unwrap();
            }
            assert!(!wiki_fts_stats_sync(&proj).unwrap().ready);
            assert!(wiki_fts_search_sync(&proj, "alpha", None)
                .unwrap()
                .is_empty());
            assert!(!wiki_fts_delete_sync(&proj, "QM/a.md").unwrap().deleted);

            // 缺失 QM 目录 rebuild -> 0 篇
            let r0 = wiki_fts_rebuild_sync(&proj).unwrap();
            assert_eq!(r0.indexed, 0);

            // 无效 UTF-8 文件进入 errors，正常文件可走 OR 回退与 limit 钳制
            fs::create_dir_all(proj_dir.join("QM")).unwrap();
            fs::write(proj_dir.join("QM/bad.md"), [0xFFu8, 0xFE, 0x80]).unwrap();
            fs::write(proj_dir.join("QM/good.md"), "# 正常\n\nAlphaToken only").unwrap();
            fs::write(proj_dir.join("QM/two.md"), "# 第二\n\nAlphaToken second").unwrap();
            let r1 = wiki_fts_rebuild_sync(&proj).unwrap();
            assert_eq!(r1.indexed, 2);
            assert_eq!(r1.errors.len(), 1);

            assert!(wiki_fts_search_sync(&proj, "!!!", None).unwrap().is_empty());
            let or_hits =
                wiki_fts_search_sync(&proj, "AlphaToken MissingTermXYZ", Some(0)).unwrap();
            assert_eq!(or_hits.len(), 1);
            let max_hits = wiki_fts_search_sync(&proj, "AlphaToken", Some(999)).unwrap();
            assert_eq!(max_hits.len(), 2);

            // upsert 跳过草稿 / 非 md / 缺失文件报错
            let skip_draft = wiki_fts_upsert_sync(&proj, "QM/ch.draft.md").unwrap();
            assert!(skip_draft.skipped_draft && !skip_draft.updated);
            let skip_txt = wiki_fts_upsert_sync(&proj, "QM/note.txt").unwrap();
            assert!(skip_txt.skipped_draft && !skip_txt.updated);
            assert!(wiki_fts_upsert_sync(&proj, "QM/not-here.md")
                .unwrap_err()
                .contains("读取 Markdown 失败"));

            // 删除不存在文档
            assert!(!wiki_fts_delete_sync(&proj, "QM/absent.md").unwrap().deleted);
        });
    }

    #[test]
    fn concurrent_rebuild_upsert_delete_do_not_hit_sqlite_busy() {
        let tmp = TempDirGuard::new("concurrent");
        let proj_dir = tmp.path.join("proj");
        let qm_dir = proj_dir.join("QM");
        fs::create_dir_all(&qm_dir).unwrap();
        for idx in 0..8 {
            fs::write(
                qm_dir.join(format!("doc-{idx}.md")),
                format!("# 文档 {idx}\n\n并发检索关键词 Token{idx}"),
            )
            .unwrap();
        }
        let proj = proj_dir.to_string_lossy().to_string();

        let barrier = Arc::new(std::sync::Barrier::new(4));
        let mut handles = Vec::new();
        for worker in 0..4 {
            let proj_clone = proj.clone();
            let barrier_clone = Arc::clone(&barrier);
            handles.push(std::thread::spawn(move || {
                with_test_scope_override(false, None, || {
                    barrier_clone.wait();
                    for round in 0..4 {
                        match (worker + round) % 3 {
                            0 => {
                                wiki_fts_rebuild_sync(&proj_clone)
                                    .expect("concurrent rebuild should not hit SQLITE_BUSY");
                            }
                            1 => {
                                wiki_fts_upsert_sync(&proj_clone, "QM/doc-0.md")
                                    .expect("concurrent upsert should not hit SQLITE_BUSY");
                            }
                            _ => {
                                wiki_fts_delete_sync(&proj_clone, "QM/doc-7.md")
                                    .expect("concurrent delete should not hit SQLITE_BUSY");
                            }
                        }
                    }
                });
            }));
        }
        for h in handles {
            h.join().unwrap();
        }

        with_test_scope_override(false, None, || {
            let rebuilt = wiki_fts_rebuild_sync(&proj).unwrap();
            assert_eq!(rebuilt.indexed, 8);
            let hits = wiki_fts_search_sync(&proj, "Token0", None).unwrap();
            assert_eq!(hits.len(), 1);
        });
    }

    #[tokio::test]
    async fn async_commands_reject_when_app_is_locked() {
        let _locked = crate::app_lock::TestLockedAppGuard::locked_async().await;
        let p = "C:/nonexistent/proj".to_string();
        assert!(wiki_fts_rebuild(p.clone()).await.is_err());
        assert!(wiki_fts_upsert(p.clone(), "QM/a.md".to_string())
            .await
            .is_err());
        assert!(wiki_fts_delete(p.clone(), "QM/a.md".to_string())
            .await
            .is_err());
        assert!(wiki_fts_search(p.clone(), "q".to_string(), None)
            .await
            .is_err());
        assert!(wiki_fts_stats(p).await.is_err());
    }
}
