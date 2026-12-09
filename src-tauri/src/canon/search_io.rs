// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

//! Canon 混合检索 IO 缓存与 FTS 批次归集辅助（由 `canon/search.rs` 委托调用）。

use std::collections::{HashMap, HashSet};
use std::sync::{Mutex, OnceLock};

use arrow_array::{Array, Float32Array, StringArray};
use futures::TryStreamExt;
use lancedb::connect;
use lancedb::index::scalar::FtsIndexBuilder;
use lancedb::index::{Index, IndexType};
use lancedb::query::{ExecutableQuery, QueryBase};

use super::search::{extract_id_chapter_archived, row_matches_safe_fts, sql_like, CanonFtsTable};
use super::search_scoring::{RecallItem, RecallSource};

const MAX_CACHED_CONNECTIONS: usize = 16;
const MAX_CACHED_TABLE_META: usize = 64;

#[derive(Debug, Clone, Default)]
struct CachedTableSearchMeta {
    table_version: u64,
    fts_indexed_column: Option<String>,
    has_legacy_null_fts_text: Option<bool>,
}

static CANON_SEARCH_CONN_CACHE: OnceLock<Mutex<HashMap<String, lancedb::Connection>>> =
    OnceLock::new();
static CANON_SEARCH_TABLE_META_CACHE: OnceLock<
    Mutex<HashMap<(String, String), CachedTableSearchMeta>>,
> = OnceLock::new();

fn search_conn_cache() -> &'static Mutex<HashMap<String, lancedb::Connection>> {
    CANON_SEARCH_CONN_CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

fn table_meta_cache() -> &'static Mutex<HashMap<(String, String), CachedTableSearchMeta>> {
    CANON_SEARCH_TABLE_META_CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

pub(crate) async fn get_or_open_connection(path: &str) -> Result<lancedb::Connection, String> {
    if let Some(cached) = search_conn_cache()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .get(path)
        .cloned()
    {
        return Ok(cached);
    }
    let db = connect(path)
        .execute()
        .await
        .map_err(|e| format!("canon_search DB connect: {e}"))?;
    {
        let mut guard = search_conn_cache()
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        if guard.len() >= MAX_CACHED_CONNECTIONS && !guard.contains_key(path) {
            guard.clear();
        }
        guard.insert(path.to_string(), db.clone());
    }
    Ok(db)
}

/// 确保已打开表上的指定列存在 FTS 索引；按 `(db_key, table_name, table_version)` 缓存结果。
/// 返回 `Ok(true)` 表示本次新建了索引，`Ok(false)` 表示命中缓存或索引已存在。
pub(crate) async fn ensure_fts_index_on_table(
    db_key: &str,
    db_table: &lancedb::Table,
    table_name: &str,
    column: &str,
    version: u64,
) -> Result<bool, String> {
    let cache_key = (db_key.to_string(), table_name.to_string());
    {
        let guard = table_meta_cache().lock().unwrap_or_else(|e| e.into_inner());
        if let Some(meta) = guard.get(&cache_key) {
            if meta.table_version == version && meta.fts_indexed_column.as_deref() == Some(column) {
                return Ok(false);
            }
        }
    }
    let indices = db_table
        .list_indices()
        .await
        .map_err(|e| format!("list indices {table_name}: {e}"))?;
    let has_fts = indices
        .iter()
        .any(|i| i.index_type == IndexType::FTS && i.columns.iter().any(|c| c == column));
    let created = if has_fts {
        false
    } else {
        db_table
            .create_index(&[column], Index::FTS(FtsIndexBuilder::default()))
            .execute()
            .await
            .map_err(|e| format!("create fts index on {table_name}.{column}: {e}"))?;
        true
    };
    let next_version = if created {
        db_table.version().await.unwrap_or(version)
    } else {
        version
    };
    {
        let mut guard = table_meta_cache().lock().unwrap_or_else(|e| e.into_inner());
        if guard.len() >= MAX_CACHED_TABLE_META && !guard.contains_key(&cache_key) {
            guard.clear();
        }
        let entry = guard.entry(cache_key).or_default();
        if entry.table_version != next_version {
            entry.table_version = next_version;
            entry.has_legacy_null_fts_text = None;
        }
        entry.fts_indexed_column = Some(column.to_string());
    }
    Ok(created)
}

/// 探测并按 `(db_key, table_name, table_version)` 缓存是否存在 `fts_text IS NULL` 的 v4 遗留行。
pub(crate) async fn table_has_legacy_null_fts_text(
    db_key: &str,
    db_table: &lancedb::Table,
    table_name: &str,
    version: u64,
) -> bool {
    let cache_key = (db_key.to_string(), table_name.to_string());
    {
        let guard = table_meta_cache().lock().unwrap_or_else(|e| e.into_inner());
        if let Some(meta) = guard.get(&cache_key) {
            if meta.table_version == version {
                if let Some(flag) = meta.has_legacy_null_fts_text {
                    return flag;
                }
            }
        }
    }
    let has_null = match db_table
        .query()
        .only_if("fts_text IS NULL")
        .limit(1)
        .execute()
        .await
    {
        Ok(mut stream) => {
            let mut found = false;
            while let Ok(Some(batch)) = stream.try_next().await {
                if batch.num_rows() > 0 {
                    found = true;
                    break;
                }
            }
            found
        }
        Err(_) => true,
    };
    {
        let mut guard = table_meta_cache().lock().unwrap_or_else(|e| e.into_inner());
        if guard.len() >= MAX_CACHED_TABLE_META && !guard.contains_key(&cache_key) {
            guard.clear();
        }
        let entry = guard.entry(cache_key).or_default();
        if entry.table_version != version {
            entry.table_version = version;
            entry.fts_indexed_column = None;
        }
        entry.has_legacy_null_fts_text = Some(has_null);
    }
    has_null
}

pub(crate) fn collect_fts_recall_items(
    table: CanonFtsTable,
    batches: &[arrow_array::RecordBatch],
    limit: usize,
) -> Vec<RecallItem> {
    let mut out = Vec::new();
    'fts: for b in batches {
        let Some(arr) = b
            .column_by_name("data")
            .and_then(|c| c.as_any().downcast_ref::<StringArray>())
        else {
            continue;
        };
        let scores = b
            .column_by_name("_score")
            .and_then(|c| c.as_any().downcast_ref::<Float32Array>());
        for i in 0..arr.len() {
            if arr.is_null(i) {
                continue;
            }
            let json = arr.value(i);
            let (id, ref_ch, archived) = extract_id_chapter_archived(table, json);
            if archived {
                continue;
            }
            let raw = match scores {
                Some(s) if !s.is_null(i) => s.value(i) as f64,
                _ => 1.0,
            };
            out.push(RecallItem::new(
                id,
                RecallSource::Fts,
                out.len(),
                raw,
                ref_ch,
            ));
            if out.len() >= limit {
                break 'fts;
            }
        }
    }
    out
}

pub(crate) async fn append_legacy_null_fts_matches(
    db_table: &lancedb::Table,
    table: CanonFtsTable,
    term: &str,
    has_archived_col: bool,
    limit: usize,
    out: &mut Vec<RecallItem>,
) {
    let mut seen_ids: HashSet<String> = out.iter().map(|item| item.id.clone()).collect();
    let like = sql_like(term);
    let legacy_filter = if has_archived_col {
        format!(
            "(archived = false OR archived IS NULL) AND fts_text IS NULL AND LOWER(data) LIKE LOWER({like})"
        )
    } else {
        format!("fts_text IS NULL AND LOWER(data) LIKE LOWER({like})")
    };
    if let Ok(mut stream) = db_table.query().only_if(legacy_filter).execute().await {
        'legacy: while let Ok(Some(b)) = stream.try_next().await {
            let Some(arr) = b
                .column_by_name("data")
                .and_then(|c| c.as_any().downcast_ref::<StringArray>())
            else {
                continue;
            };
            for i in 0..arr.len() {
                if arr.is_null(i) {
                    continue;
                }
                let json = arr.value(i);
                let (id, ref_ch, archived) = extract_id_chapter_archived(table, json);
                if archived || seen_ids.contains(&id) {
                    continue;
                }
                if !row_matches_safe_fts(table, json, term) {
                    continue;
                }
                seen_ids.insert(id.clone());
                out.push(RecallItem::new(
                    id,
                    RecallSource::Fts,
                    out.len(),
                    1.0,
                    ref_ch,
                ));
                if out.len() >= limit {
                    break 'legacy;
                }
            }
        }
    }
}
