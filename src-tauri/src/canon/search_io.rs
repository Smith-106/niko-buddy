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
/// 当 `version` 为 `None`（表版本读取失败）时彻底绕过元数据缓存，绝不读写 `version = 0` 伪条目。
/// 返回 `Ok(true)` 表示本次新建了索引，`Ok(false)` 表示命中缓存或索引已存在。
pub(crate) async fn ensure_fts_index_on_table(
    db_key: &str,
    db_table: &lancedb::Table,
    table_name: &str,
    column: &str,
    version: Option<u64>,
) -> Result<bool, String> {
    let cache_key = (db_key.to_string(), table_name.to_string());
    if let Some(ver) = version {
        let guard = table_meta_cache().lock().unwrap_or_else(|e| e.into_inner());
        if let Some(meta) = guard.get(&cache_key) {
            if meta.table_version == ver && meta.fts_indexed_column.as_deref() == Some(column) {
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
        match db_table.version().await {
            Ok(v) => Some(v),
            Err(e) => {
                log::warn!(
                    "[canon_search] failed to read version after creating FTS index on {table_name}: {e}; bypassing table meta cache"
                );
                table_meta_cache()
                    .lock()
                    .unwrap_or_else(|err| err.into_inner())
                    .remove(&cache_key);
                None
            }
        }
    } else {
        version
    };
    if let Some(ver) = next_version {
        let mut guard = table_meta_cache().lock().unwrap_or_else(|e| e.into_inner());
        if guard.len() >= MAX_CACHED_TABLE_META && !guard.contains_key(&cache_key) {
            guard.clear();
        }
        let entry = guard.entry(cache_key).or_default();
        if entry.table_version != ver {
            entry.table_version = ver;
            entry.has_legacy_null_fts_text = None;
        }
        entry.fts_indexed_column = Some(column.to_string());
    }
    Ok(created)
}

/// 探测并按 `(db_key, table_name, table_version)` 缓存是否存在 `fts_text IS NULL` 的 v4 遗留行。
/// 查询或流读取出错时返回 `Err` 且绝不污染元数据缓存；`version` 为 `None` 时绕过缓存直查。
pub(crate) async fn table_has_legacy_null_fts_text(
    db_key: &str,
    db_table: &lancedb::Table,
    table_name: &str,
    version: Option<u64>,
) -> Result<bool, String> {
    let cache_key = (db_key.to_string(), table_name.to_string());
    if let Some(ver) = version {
        let guard = table_meta_cache().lock().unwrap_or_else(|e| e.into_inner());
        if let Some(meta) = guard.get(&cache_key) {
            if meta.table_version == ver {
                if let Some(flag) = meta.has_legacy_null_fts_text {
                    return Ok(flag);
                }
            }
        }
    }
    let mut stream = db_table
        .query()
        .only_if("fts_text IS NULL")
        .limit(1)
        .execute()
        .await
        .map_err(|e| format!("legacy null fts_text probe exec on {table_name}: {e}"))?;
    let mut has_null = false;
    while let Some(batch) = stream
        .try_next()
        .await
        .map_err(|e| format!("legacy null fts_text probe stream on {table_name}: {e}"))?
    {
        if batch.num_rows() > 0 {
            has_null = true;
            break;
        }
    }
    if let Some(ver) = version {
        let mut guard = table_meta_cache().lock().unwrap_or_else(|e| e.into_inner());
        if guard.len() >= MAX_CACHED_TABLE_META && !guard.contains_key(&cache_key) {
            guard.clear();
        }
        let entry = guard.entry(cache_key).or_default();
        if entry.table_version != ver {
            entry.table_version = ver;
            entry.fts_indexed_column = None;
        }
        entry.has_legacy_null_fts_text = Some(has_null);
    }
    Ok(has_null)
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
            let Some((id, ref_ch, archived)) = extract_id_chapter_archived(table, json) else {
                continue;
            };
            if archived {
                continue;
            }
            let raw = match scores {
                Some(s) if !s.is_null(i) && s.value(i).is_finite() => s.value(i) as f64,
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
) -> Result<(), String> {
    let mut seen_ids: HashSet<String> = out.iter().map(|item| item.id.clone()).collect();
    let like = sql_like(term);
    let legacy_filter = if has_archived_col {
        format!(
            "(archived = false OR archived IS NULL) AND fts_text IS NULL AND LOWER(data) LIKE LOWER({like})"
        )
    } else {
        format!("fts_text IS NULL AND LOWER(data) LIKE LOWER({like})")
    };
    let mut stream = db_table
        .query()
        .only_if(legacy_filter)
        .execute()
        .await
        .map_err(|e| format!("legacy null fts match exec on {}: {e}", table.table_name()))?;
    'legacy: while let Some(b) = stream.try_next().await.map_err(|e| {
        format!(
            "legacy null fts match stream on {}: {e}",
            table.table_name()
        )
    })? {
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
            let Some((id, ref_ch, archived)) = extract_id_chapter_archived(table, json) else {
                continue;
            };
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
    Ok(())
}

/// 安全读取 LanceDB 表版本号；失败时记录告警、标记降级并返回 `None` 以绕过元数据缓存。
pub(crate) async fn read_table_version_opt(
    db_table: &lancedb::Table,
    table_name: &str,
    context: &str,
    degraded: &mut bool,
) -> Option<u64> {
    match db_table.version().await {
        Ok(v) => Some(v),
        Err(e) => {
            log::warn!(
                "[canon_search] failed to read version for {table_name} ({context}, degraded, bypassing meta cache): {e}"
            );
            *degraded = true;
            None
        }
    }
}

/// 探测并按需补充 `fts_text IS NULL` 遗留匹配；探测或补充任一失败返回 `true`（降级）。
#[allow(clippy::too_many_arguments)]
pub(crate) async fn maybe_append_legacy_null_fts_matches(
    db_key: &str,
    db_table: &lancedb::Table,
    table: CanonFtsTable,
    version: Option<u64>,
    term: &str,
    has_archived_col: bool,
    limit: usize,
    out: &mut Vec<RecallItem>,
) -> bool {
    let table_name = table.table_name();
    let mut degraded = false;
    let probe = table_has_legacy_null_fts_text(db_key, db_table, table_name, version).await;
    let should_scan_legacy = match probe {
        Ok(has_null) => has_null,
        Err(e) => {
            log::warn!(
                "[canon_search] legacy null fts_text probe failed on {table_name} (degraded): {e}"
            );
            degraded = true;
            true
        }
    };
    if should_scan_legacy {
        if let Err(e) =
            append_legacy_null_fts_matches(db_table, table, term, has_archived_col, limit, out)
                .await
        {
            log::warn!(
                "[canon_search] append_legacy_null_fts_matches failed on {table_name} (degraded): {e}"
            );
            degraded = true;
        }
    }
    degraded
}

#[cfg(test)]
pub(crate) fn cached_meta_entry_for_test(
    db_key: &str,
    table_name: &str,
) -> Option<(u64, Option<String>, Option<bool>)> {
    table_meta_cache()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .get(&(db_key.to_string(), table_name.to_string()))
        .map(|m| {
            (
                m.table_version,
                m.fts_indexed_column.clone(),
                m.has_legacy_null_fts_text,
            )
        })
}

#[cfg(test)]
pub(crate) fn clear_meta_cache_for_test(db_key: &str, table_name: &str) {
    table_meta_cache()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .remove(&(db_key.to_string(), table_name.to_string()));
}
