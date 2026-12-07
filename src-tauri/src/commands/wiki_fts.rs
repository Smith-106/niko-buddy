use std::collections::HashSet;
use std::fs;
use std::path::{Path, PathBuf};
use std::time::{Instant, SystemTime, UNIX_EPOCH};

use rusqlite::{params, Connection, OpenFlags};
use serde::Serialize;

use crate::agent_gate_policy::metadata_is_symlink_or_reparse_point;
use crate::canon::store_state::{tokenize_fts_cjk, tokenize_fts_query};
use crate::commands::wiki_paths::{
    is_draft_markdown_name, normalize_to_virtual_wiki_path, resolve_wiki_file_path,
    resolve_wiki_root, wiki_fts_db_path,
};
use crate::fs_scope::Access;

const SCHEMA_VERSION: &str = "1";
const MAX_SNIPPET_CHARS: usize = 300;
const MAX_QUERY_TOKENS: usize = 24;
const MAX_SEARCH_LIMIT: usize = 100;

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
    let conn = Connection::open_with_flags(db_path, OpenFlags::SQLITE_OPEN_READ_ONLY)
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
    let docs_ok: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name='wiki_docs'",
            [],
            |r| r.get(0),
        )
        .unwrap_or(0);
    let fts_ok: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name='wiki_docs_fts'",
            [],
            |r| r.get(0),
        )
        .unwrap_or(0);
    docs_ok > 0 && fts_ok > 0
}

fn delete_doc_in_tx(conn: &Connection, rel_path: &str) -> Result<bool, String> {
    let existing: Option<(i64, Option<String>, Option<String>)> = conn
        .query_row(
            "SELECT d.id, t.title_tokens, t.content_tokens
             FROM wiki_docs d
             LEFT JOIN wiki_docs_tokens t ON t.rowid_id = d.id
             WHERE d.rel_path = ?1",
            params![rel_path],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )
        .ok();

    let Some((doc_id, title_tok, content_tok)) = existing else {
        return Ok(false);
    };
    if let (Some(tt), Some(ct)) = (title_tok, content_tok) {
        conn.execute(
            "INSERT INTO wiki_docs_fts(wiki_docs_fts, rowid, title_tokens, content_tokens)
             VALUES('delete', ?1, ?2, ?3)",
            params![doc_id, tt, ct],
        )
        .map_err(|e| format!("FTS5 删除旧索引项失败: {e}"))?;
    }
    conn.execute(
        "DELETE FROM wiki_docs_tokens WHERE rowid_id = ?1",
        params![doc_id],
    )
    .map_err(|e| format!("删除分词表记录失败: {e}"))?;
    conn.execute("DELETE FROM wiki_docs WHERE id = ?1", params![doc_id])
        .map_err(|e| format!("删除文档记录失败: {e}"))?;
    Ok(true)
}

fn upsert_doc_in_tx(
    conn: &Connection,
    rel_path: &str,
    virtual_path: &str,
    title: &str,
    content: &str,
    updated_at: i64,
) -> Result<(), String> {
    let title_tok = tokenize_fts_cjk(title);
    let content_tok = tokenize_fts_cjk(content);
    let _ = delete_doc_in_tx(conn, rel_path)?;

    conn.execute(
        "INSERT INTO wiki_docs(rel_path, virtual_path, title, content, updated_at)
         VALUES(?1, ?2, ?3, ?4, ?5)",
        params![rel_path, virtual_path, title, content, updated_at],
    )
    .map_err(|e| format!("写入 wiki_docs 失败: {e}"))?;
    let doc_id = conn.last_insert_rowid();

    conn.execute(
        "INSERT INTO wiki_docs_tokens(rowid_id, title_tokens, content_tokens)
         VALUES(?1, ?2, ?3)",
        params![doc_id, title_tok, content_tok],
    )
    .map_err(|e| format!("写入 wiki_docs_tokens 失败: {e}"))?;
    conn.execute(
        "INSERT INTO wiki_docs_fts(rowid, title_tokens, content_tokens)
         VALUES(?1, ?2, ?3)",
        params![doc_id, title_tok, content_tok],
    )
    .map_err(|e| format!("写入 wiki_docs_fts 失败: {e}"))?;
    Ok(())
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
    if !wiki_root.exists() {
        return CollectedWikiFiles {
            files,
            skipped_drafts,
            errors,
        };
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
            let Ok(meta) = fs::symlink_metadata(&path) else {
                continue;
            };
            if metadata_is_symlink_or_reparse_point(&meta) {
                continue;
            }
            let rel = if rel_prefix.is_empty() {
                name.clone()
            } else {
                format!("{rel_prefix}/{name}")
            };
            if meta.is_dir() {
                stack.push((path, rel));
            } else if meta.is_file() {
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

fn make_snippet(content: &str, raw_query: &str) -> String {
    let trimmed = content.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    let chars: Vec<char> = trimmed.chars().collect();
    if chars.len() <= MAX_SNIPPET_CHARS {
        return trimmed.replace('\r', "");
    }
    let lowered_content = trimmed.to_lowercase();
    let needle = raw_query
        .split_whitespace()
        .find(|w| w.chars().count() >= 2)
        .unwrap_or(raw_query)
        .trim()
        .to_lowercase();

    let char_offset = if !needle.is_empty() {
        lowered_content
            .find(&needle)
            .map(|byte_idx| lowered_content[..byte_idx].chars().count().min(chars.len()))
            .unwrap_or(0)
    } else {
        0
    };

    let start = char_offset.saturating_sub(60);
    let end = (start + MAX_SNIPPET_CHARS).min(chars.len());
    let mut snippet: String = chars[start..end].iter().collect();
    snippet = snippet.replace('\r', "").trim().to_string();
    if start > 0 {
        snippet = format!("…{snippet}");
    }
    if end < chars.len() {
        snippet.push('…');
    }
    snippet
}

fn run_fts_query(
    conn: &Connection,
    fts_expr: &str,
    limit: usize,
    raw_query: &str,
    normalized_project: &str,
    wiki_dir_name: &str,
) -> Result<Vec<WikiFtsHit>, String> {
    let sql = "SELECT d.rel_path, d.title, d.content, bm25(wiki_docs_fts, 3.0, 1.0) AS rank_score
               FROM wiki_docs_fts
               JOIN wiki_docs d ON d.id = wiki_docs_fts.rowid
               WHERE wiki_docs_fts MATCH ?1
               ORDER BY rank_score ASC
               LIMIT ?2";
    let mut stmt = conn
        .prepare(sql)
        .map_err(|e| format!("准备 wiki-fts 检索 SQL 失败: {e}"))?;
    let rows = stmt
        .query_map(params![fts_expr, limit as i64], |row| {
            let rel_path: String = row.get(0)?;
            let title: String = row.get(1)?;
            let content: String = row.get(2)?;
            let bm25_val: f64 = row.get(3)?;
            Ok((rel_path, title, content, bm25_val))
        })
        .map_err(|e| format!("执行 wiki-fts 检索失败: {e}"))?;

    let mut hits = Vec::new();
    for item in rows {
        let (rel_path, title, content, bm25_val) =
            item.map_err(|e| format!("读取 wiki-fts 命中行失败: {e}"))?;
        let virtual_path =
            normalize_to_virtual_wiki_path(normalized_project, wiki_dir_name, &rel_path);
        hits.push(WikiFtsHit {
            path: virtual_path,
            rel_path,
            title,
            snippet: make_snippet(&content, raw_query),
            score: (-bm25_val).max(0.01),
        });
    }
    Ok(hits)
}

fn wiki_fts_rebuild_sync(project_path: &str) -> Result<WikiFtsRebuildResult, String> {
    let started = Instant::now();
    let root = resolve_wiki_root(project_path)?;
    let db_path = wiki_fts_db_path(project_path, Access::Write)?;
    let CollectedWikiFiles {
        files,
        skipped_drafts,
        mut errors,
    } = collect_wiki_markdown_files(&root.wiki_root);

    let mut conn = init_write_connection(&db_path)?;
    let tx = conn
        .transaction()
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
    for (rel_path, phys_path) in files {
        match fs::read_to_string(&phys_path) {
            Ok(content) => {
                let title = extract_markdown_title(&rel_path, &content);
                let vpath = normalize_to_virtual_wiki_path(
                    &root.normalized_project,
                    root.wiki_dir_name,
                    &rel_path,
                );
                upsert_doc_in_tx(&tx, &rel_path, &vpath, &title, &content, now)?;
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
    let resolved = resolve_wiki_file_path(project_path, file_path, Access::Read)?;
    let db_path = wiki_fts_db_path(project_path, Access::Write)?;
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

    let mut conn = init_write_connection(&db_path)?;
    let tx = conn
        .transaction()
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
    let resolved = resolve_wiki_file_path(project_path, file_path, Access::Read)?;
    let db_path = wiki_fts_db_path(project_path, Access::Write)?;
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
        .transaction()
        .map_err(|e| format!("开启 wiki-fts 删除事务失败: {e}"))?;
    let deleted = delete_doc_in_tx(&tx, &resolved.rel_path)?;
    tx.commit()
        .map_err(|e| format!("提交 wiki-fts 删除事务失败: {e}"))?;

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
    let db_path = wiki_fts_db_path(project_path, Access::Read)?;
    if !db_path.is_file() {
        return Ok(Vec::new());
    }

    let conn = open_read_only(&db_path)?;
    if !has_expected_tables(&conn) {
        return Ok(Vec::new());
    }
    let capped_limit = limit.unwrap_or(20).clamp(1, MAX_SEARCH_LIMIT);
    let (and_expr, or_expr) = build_quoted_fts_queries(trimmed_query);
    if and_expr.is_empty() {
        return Ok(Vec::new());
    }

    let mut hits = run_fts_query(
        &conn,
        &and_expr,
        capped_limit,
        trimmed_query,
        &root.normalized_project,
        root.wiki_dir_name,
    )?;
    if hits.is_empty() {
        if let Some(fallback_or) = or_expr {
            hits = run_fts_query(
                &conn,
                &fallback_or,
                capped_limit,
                trimmed_query,
                &root.normalized_project,
                root.wiki_dir_name,
            )?;
        }
    }
    Ok(hits)
}

fn wiki_fts_stats_sync(project_path: &str) -> Result<WikiFtsStats, String> {
    let root = resolve_wiki_root(project_path)?;
    let db_path = wiki_fts_db_path(project_path, Access::Read)?;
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

    let conn = open_read_only(&db_path)?;
    if !has_expected_tables(&conn) {
        return Ok(WikiFtsStats {
            ready: false,
            doc_count: 0,
            wiki_dir: root.wiki_dir_name.to_string(),
            db_path: db_path_str,
            updated_at: 0,
        });
    }

    let doc_count: i64 = conn
        .query_row("SELECT COUNT(*) FROM wiki_docs", [], |r| r.get(0))
        .unwrap_or(0);
    let updated_at: i64 = conn
        .query_row("SELECT value FROM meta WHERE key = 'updated_at'", [], |r| {
            r.get::<_, String>(0)
        })
        .ok()
        .and_then(|s| s.parse::<i64>().ok())
        .unwrap_or(0);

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
}
