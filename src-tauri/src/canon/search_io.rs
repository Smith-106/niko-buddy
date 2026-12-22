// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

//! Canon 混合检索 IO 缓存与 FTS 批次归集辅助（由 `canon/search.rs` 委托调用）。

use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Mutex, OnceLock};

use arrow_array::{Array, Float32Array, StringArray};
use futures::TryStreamExt;
use lancedb::connect;
use lancedb::index::scalar::FtsIndexBuilder;
use lancedb::index::{Index, IndexType};
use lancedb::query::{ExecutableQuery, QueryBase};

use super::search::{extract_id_chapter_archived, row_matches_safe_fts, sql_like, CanonFtsTable};
use super::search_scoring::{RecallItem, RecallSource};
use crate::err_ctx::{lock_recover, ResultCtxExt};

const MAX_CACHED_CONNECTIONS: usize = 16;
const MAX_CACHED_TABLE_META: usize = 64;
const MAX_SEARCH_INVALIDATION_EPOCHS: usize = 256;

#[derive(Debug, Clone, Default)]
struct CachedTableSearchMeta {
    table_version: u64,
    fts_indexed_column: Option<String>,
    has_legacy_null_fts_text: Option<bool>,
}

/// 单调递增的检索缓存失效 epoch，阻止跨 `.await` 的在途连接或表元数据探测回填陈旧数据。
static CANON_SEARCH_CACHE_EPOCH: AtomicU64 = AtomicU64::new(0);

#[derive(Default)]
struct InvalidationEpochTracker {
    per_key: HashMap<String, u64>,
    min_untracked_epoch: u64,
}

impl InvalidationEpochTracker {
    fn record_key(&mut self, key: String, epoch: u64) {
        if !self.per_key.contains_key(&key) && self.per_key.len() >= MAX_SEARCH_INVALIDATION_EPOCHS
        {
            if let Some((evict_key, evict_epoch)) = self
                .per_key
                .iter()
                .min_by_key(|(_, &ep)| ep)
                .map(|(k, &ep)| (k.clone(), ep))
            {
                self.min_untracked_epoch = self.min_untracked_epoch.max(evict_epoch);
                self.per_key.remove(&evict_key);
            }
        }
        self.per_key.insert(key, epoch);
    }

    fn record_all(&mut self, epoch: u64) {
        self.per_key.clear();
        self.min_untracked_epoch = self.min_untracked_epoch.max(epoch);
    }

    fn was_invalidated_since(&self, key: &str, epoch_before: u64, current_epoch: u64) -> bool {
        if current_epoch == epoch_before {
            return false;
        }
        let invalidated_at = self
            .per_key
            .get(key)
            .copied()
            .unwrap_or(0)
            .max(self.min_untracked_epoch);
        invalidated_at > epoch_before
    }
}

#[derive(Default)]
struct SearchConnCacheState {
    entries: HashMap<String, (u64, lancedb::Connection)>,
    next_seq: u64,
    epochs: InvalidationEpochTracker,
}

#[derive(Default)]
struct TableMetaCacheState {
    entries: HashMap<(String, String), (u64, CachedTableSearchMeta)>,
    next_seq: u64,
    epochs: InvalidationEpochTracker,
}

static CANON_SEARCH_CONN_CACHE: OnceLock<Mutex<SearchConnCacheState>> = OnceLock::new();
static CANON_SEARCH_TABLE_META_CACHE: OnceLock<Mutex<TableMetaCacheState>> = OnceLock::new();

fn search_conn_cache() -> &'static Mutex<SearchConnCacheState> {
    CANON_SEARCH_CONN_CACHE.get_or_init(|| Mutex::new(SearchConnCacheState::default()))
}

fn table_meta_cache() -> &'static Mutex<TableMetaCacheState> {
    CANON_SEARCH_TABLE_META_CACHE.get_or_init(|| Mutex::new(TableMetaCacheState::default()))
}

/// 使 `CANON_SEARCH_CONN_CACHE` 与 `CANON_SEARCH_TABLE_META_CACHE` 失效并递增单调 epoch。
/// 传入 `Some(project_path)` 仅失效该规范化项目，传入 `None` 则全量清空并失效全部旧 epoch。
#[cfg(test)]
pub(crate) fn invalidate_canon_search_caches(project_path: Option<&str>) {
    let key = project_path.map(crate::commands::vectorstore_ann::canonical_cache_key);
    invalidate_canon_search_caches_by_key(key.as_deref());
}

/// 按已规范化 `cache_key`（或 `None` 全量）顺序清理两张检索叶锁缓存，绝不嵌套持锁。
pub(crate) fn invalidate_canon_search_caches_by_key(cache_key: Option<&str>) {
    {
        let mut guard = lock_recover(search_conn_cache());
        let conn_epoch = CANON_SEARCH_CACHE_EPOCH.fetch_add(1, Ordering::AcqRel) + 1;
        match cache_key {
            Some(key) => {
                guard.entries.remove(key);
                guard.epochs.record_key(key.to_string(), conn_epoch);
            }
            None => {
                guard.entries.clear();
                guard.epochs.record_all(conn_epoch);
            }
        }
    }
    {
        let mut guard = lock_recover(table_meta_cache());
        let meta_epoch = CANON_SEARCH_CACHE_EPOCH.fetch_add(1, Ordering::AcqRel) + 1;
        match cache_key {
            Some(key) => {
                guard.entries.retain(|(k, _), _| k != key);
                guard.epochs.record_key(key.to_string(), meta_epoch);
            }
            None => {
                guard.entries.clear();
                guard.epochs.record_all(meta_epoch);
            }
        }
    }
}

pub(crate) fn commit_search_conn_if_epoch(
    cache_key: &str,
    db: &lancedb::Connection,
    epoch_before: u64,
) -> bool {
    let mut guard = lock_recover(search_conn_cache());
    let current_epoch = CANON_SEARCH_CACHE_EPOCH.load(Ordering::Acquire);
    if guard
        .epochs
        .was_invalidated_since(cache_key, epoch_before, current_epoch)
    {
        return false;
    }
    if guard.entries.len() >= MAX_CACHED_CONNECTIONS && !guard.entries.contains_key(cache_key) {
        if let Some(evict_key) = guard
            .entries
            .iter()
            .min_by_key(|(_, (seq, _))| *seq)
            .map(|(k, _)| k.clone())
        {
            guard.entries.remove(&evict_key);
        }
    }
    let seq = guard.next_seq;
    guard.next_seq = guard.next_seq.wrapping_add(1);
    guard
        .entries
        .insert(cache_key.to_string(), (seq, db.clone()));
    true
}

fn with_table_meta_slot(
    db_key: &str,
    table_name: &str,
    epoch_before: u64,
    update: impl FnOnce(&mut CachedTableSearchMeta),
) -> bool {
    let cache_key = (db_key.to_string(), table_name.to_string());
    let mut guard = lock_recover(table_meta_cache());
    let current_epoch = CANON_SEARCH_CACHE_EPOCH.load(Ordering::Acquire);
    if guard
        .epochs
        .was_invalidated_since(db_key, epoch_before, current_epoch)
    {
        return false;
    }
    if guard.entries.len() >= MAX_CACHED_TABLE_META && !guard.entries.contains_key(&cache_key) {
        if let Some(evict_key) = guard
            .entries
            .iter()
            .min_by_key(|(_, (seq, _))| *seq)
            .map(|(k, _)| k.clone())
        {
            guard.entries.remove(&evict_key);
        }
    }
    let seq = guard.next_seq;
    guard.next_seq = guard.next_seq.wrapping_add(1);
    let entry = guard
        .entries
        .entry(cache_key)
        .or_insert_with(|| (seq, CachedTableSearchMeta::default()));
    entry.0 = seq;
    update(&mut entry.1);
    true
}

pub(crate) fn commit_table_meta_fts_if_epoch(
    db_key: &str,
    table_name: &str,
    ver: u64,
    column: &str,
    epoch_before: u64,
) -> bool {
    with_table_meta_slot(db_key, table_name, epoch_before, |entry| {
        if entry.table_version != ver {
            entry.table_version = ver;
            entry.has_legacy_null_fts_text = None;
        }
        entry.fts_indexed_column = Some(column.to_string());
    })
}

pub(crate) fn commit_table_meta_legacy_null_if_epoch(
    db_key: &str,
    table_name: &str,
    ver: u64,
    has_null: bool,
    epoch_before: u64,
) -> bool {
    with_table_meta_slot(db_key, table_name, epoch_before, |entry| {
        if entry.table_version != ver {
            entry.table_version = ver;
            entry.fts_indexed_column = None;
        }
        entry.has_legacy_null_fts_text = Some(has_null);
    })
}

pub(crate) async fn get_or_open_connection(
    cache_key: &str,
    db_uri: &str,
) -> Result<lancedb::Connection, String> {
    let epoch_before = {
        let guard = lock_recover(search_conn_cache());
        if let Some((_, cached)) = guard.entries.get(cache_key) {
            return Ok(cached.clone());
        }
        CANON_SEARCH_CACHE_EPOCH.load(Ordering::Acquire)
    };
    let db = connect(db_uri)
        .execute()
        .await
        .ctx("canon_search DB connect")?;
    commit_search_conn_if_epoch(cache_key, &db, epoch_before);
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
    let epoch_before = {
        let guard = lock_recover(table_meta_cache());
        if let Some(ver) = version {
            if let Some((_, meta)) = guard.entries.get(&cache_key) {
                if meta.table_version == ver && meta.fts_indexed_column.as_deref() == Some(column) {
                    return Ok(false);
                }
            }
        }
        CANON_SEARCH_CACHE_EPOCH.load(Ordering::Acquire)
    };
    let indices = db_table
        .list_indices()
        .await
        .ctx_fmt(format_args!("list indices {table_name}"))?;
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
            .ctx_fmt(format_args!("create fts index on {table_name}.{column}"))?;
        true
    };
    let next_version = if created {
        resolve_post_fts_version(
            db_key,
            &cache_key,
            table_name,
            epoch_before,
            db_table.version().await,
        )
    } else {
        version
    };
    if let Some(ver) = next_version {
        commit_table_meta_fts_if_epoch(db_key, table_name, ver, column, epoch_before);
    }
    Ok(created)
}

fn resolve_post_fts_version<E: std::fmt::Display>(
    db_key: &str,
    cache_key: &(String, String),
    table_name: &str,
    epoch_before: u64,
    res: Result<u64, E>,
) -> Option<u64> {
    match res {
        Ok(v) => Some(v),
        Err(e) => {
            log::warn!(
                "[canon_search] failed to read version after creating FTS index on {table_name}: {e}; bypassing table meta cache"
            );
            let mut guard = lock_recover(table_meta_cache());
            let current_epoch = CANON_SEARCH_CACHE_EPOCH.load(Ordering::Acquire);
            if !guard
                .epochs
                .was_invalidated_since(db_key, epoch_before, current_epoch)
            {
                guard.entries.remove(cache_key);
            }
            None
        }
    }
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
    let epoch_before = {
        let guard = lock_recover(table_meta_cache());
        if let Some(ver) = version {
            if let Some((_, meta)) = guard.entries.get(&cache_key) {
                if meta.table_version == ver {
                    if let Some(flag) = meta.has_legacy_null_fts_text {
                        return Ok(flag);
                    }
                }
            }
        }
        CANON_SEARCH_CACHE_EPOCH.load(Ordering::Acquire)
    };
    let mut stream = db_table
        .query()
        .only_if("fts_text IS NULL")
        .limit(1)
        .execute()
        .await
        .ctx_fmt(format_args!(
            "legacy null fts_text probe exec on {table_name}"
        ))?;
    let mut has_null = false;
    while let Some(batch) = stream.try_next().await.ctx_fmt(format_args!(
        "legacy null fts_text probe stream on {table_name}"
    ))? {
        if batch.num_rows() > 0 {
            has_null = true;
            break;
        }
    }
    if let Some(ver) = version {
        commit_table_meta_legacy_null_if_epoch(db_key, table_name, ver, has_null, epoch_before);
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
        .ctx_fmt(format_args!(
            "legacy null fts match exec on {}",
            table.table_name()
        ))?;
    'legacy: while let Some(b) = stream.try_next().await.ctx_fmt(format_args!(
        "legacy null fts match stream on {}",
        table.table_name()
    ))? {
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

fn handle_table_version_result<E: std::fmt::Display>(
    res: Result<u64, E>,
    table_name: &str,
    context: &str,
    degraded: &mut bool,
) -> Option<u64> {
    match res {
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

/// 安全读取 LanceDB 表版本号；失败时记录告警、标记降级并返回 `None` 以绕过元数据缓存。
pub(crate) async fn read_table_version_opt(
    db_table: &lancedb::Table,
    table_name: &str,
    context: &str,
    degraded: &mut bool,
) -> Option<u64> {
    handle_table_version_result(db_table.version().await, table_name, context, degraded)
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
    lock_recover(table_meta_cache())
        .entries
        .get(&(db_key.to_string(), table_name.to_string()))
        .map(|(_, m)| {
            (
                m.table_version,
                m.fts_indexed_column.clone(),
                m.has_legacy_null_fts_text,
            )
        })
}

#[cfg(test)]
pub(crate) fn clear_meta_cache_for_test(db_key: &str, table_name: &str) {
    lock_recover(table_meta_cache())
        .entries
        .remove(&(db_key.to_string(), table_name.to_string()));
}

#[cfg(test)]
pub(crate) fn has_cached_search_conn_for_test(project_path: &str) -> bool {
    let key = crate::commands::vectorstore_ann::canonical_cache_key(project_path);
    lock_recover(search_conn_cache()).entries.contains_key(&key)
}

#[cfg(test)]
pub(crate) fn search_cache_epoch_for_test() -> u64 {
    CANON_SEARCH_CACHE_EPOCH.load(Ordering::Acquire)
}

#[cfg(test)]
#[path = "search_io_tests.rs"]
mod tests;

#[cfg(test)]
#[path = "search_io_w3c6_tests.rs"]
mod w3c6_tests;
