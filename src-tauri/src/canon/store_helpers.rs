// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

//! CanonStore cache LRU、schema manifest/pre-migrate 持久化与 edge SQL 扫描辅助。

use std::collections::{HashMap, VecDeque};
use std::sync::OnceLock;

use arrow_array::{Array, RecordBatch, StringArray};
use arrow_schema::SchemaRef;
use futures::TryStreamExt;
use lancedb::query::{ExecutableQuery, QueryBase, Select};

use super::store::CanonStore;
use super::store_state::{meta_batch, sql_str};
use crate::canon::types::{CanonEdgeFilter, SchemaManifest, CANON_TABLE_META};
use crate::err_ctx::ResultCtxExt;

const META_KEY_SCHEMA: &str = "schema_version";
const META_KEY_LANCE_PRE: &str = "lance_pre_migrate";

/// A-17：进程级 per-project `CanonStore` 缓存上限；A8 独立 T5 叶锁（短持有、不跨 `.await`）。
pub(super) const CANON_STORE_CACHE_CAPACITY: usize = 32;
const MAX_CANON_STORE_INVALIDATION_EPOCHS: usize = 256;

#[derive(Clone)]
pub(super) struct CachedCanonEntry {
    pub(super) db: lancedb::Connection,
    pub(super) manifest: SchemaManifest,
}

pub(super) struct CanonStoreCache {
    pub(super) entries: HashMap<String, CachedCanonEntry>,
    order: VecDeque<String>,
    /// 记录各规范化项目键最近一次失效时的单调 epoch，阻止在途 `CanonStore::open` 回填过期连接。
    invalidated_epochs: HashMap<String, u64>,
    /// 超出上限淘汰最旧失效记录时的保守高水位。
    min_untracked_epoch: u64,
}

impl CanonStoreCache {
    pub(super) fn new() -> Self {
        Self {
            entries: HashMap::new(),
            order: VecDeque::new(),
            invalidated_epochs: HashMap::new(),
            min_untracked_epoch: 0,
        }
    }

    pub(super) fn get(&mut self, key: &str) -> Option<CachedCanonEntry> {
        let entry = self.entries.get(key)?.clone();
        self.order.retain(|existing| existing != key);
        self.order.push_back(key.to_string());
        Some(entry)
    }

    pub(super) fn insert(&mut self, key: String, entry: CachedCanonEntry) {
        if !self.entries.contains_key(&key) && self.entries.len() >= CANON_STORE_CACHE_CAPACITY {
            if let Some(evicted) = self.order.pop_front() {
                self.entries.remove(&evicted);
            }
        } else {
            self.order.retain(|existing| existing != &key);
        }
        self.order.push_back(key.clone());
        self.entries.insert(key, entry);
    }

    pub(super) fn invalidate(&mut self, key: &str, epoch: u64) {
        self.order.retain(|existing| existing != key);
        self.entries.remove(key);
        if !self.invalidated_epochs.contains_key(key)
            && self.invalidated_epochs.len() >= MAX_CANON_STORE_INVALIDATION_EPOCHS
        {
            if let Some((evict_key, evict_epoch)) = self
                .invalidated_epochs
                .iter()
                .min_by_key(|(_, &ep)| ep)
                .map(|(k, &ep)| (k.clone(), ep))
            {
                self.min_untracked_epoch = self.min_untracked_epoch.max(evict_epoch);
                self.invalidated_epochs.remove(&evict_key);
            }
        }
        self.invalidated_epochs.insert(key.to_string(), epoch);
    }

    pub(super) fn was_invalidated_since(
        &self,
        key: &str,
        epoch_before: u64,
        current_epoch: u64,
    ) -> bool {
        if current_epoch == epoch_before {
            return false;
        }
        let invalidated_at = self
            .invalidated_epochs
            .get(key)
            .copied()
            .unwrap_or(0)
            .max(self.min_untracked_epoch);
        invalidated_at > epoch_before
    }
}

/// A8 独立 T5 叶锁：严禁跨 `.await` 持有，严禁与 `CanonCommandState` 任意锁嵌套。
static CANON_STORE_CACHE: OnceLock<std::sync::Mutex<CanonStoreCache>> = OnceLock::new();

pub(super) fn canon_store_cache() -> &'static std::sync::Mutex<CanonStoreCache> {
    CANON_STORE_CACHE.get_or_init(|| std::sync::Mutex::new(CanonStoreCache::new()))
}

impl CanonStore {
    // ── manifest 持久化 ──

    pub(super) async fn load_manifest(
        db: &lancedb::Connection,
    ) -> Result<Option<SchemaManifest>, String> {
        let table = db
            .open_table(CANON_TABLE_META)
            .execute()
            .await
            .ctx("open meta")?;
        let batches = table
            .query()
            .only_if(format!("key = {}", sql_str(META_KEY_SCHEMA)))
            .execute()
            .await
            .ctx("query meta")?
            .try_collect::<Vec<_>>()
            .await
            .ctx("collect meta")?;
        for b in &batches {
            let val = b
                .column_by_name("value")
                .and_then(|c| c.as_any().downcast_ref::<StringArray>());
            if let Some(arr) = val {
                for i in 0..arr.len() {
                    if arr.is_null(i) {
                        continue;
                    }
                    let m: SchemaManifest =
                        serde_json::from_str(arr.value(i)).ctx("deserialize manifest")?;
                    return Ok(Some(m));
                }
            }
        }
        Ok(None)
    }

    pub(super) async fn replace_meta_key_transactional(
        db: &lancedb::Connection,
        key: &str,
        value: &str,
        context: &str,
    ) -> Result<(), String> {
        let batch = meta_batch(key, value)?;
        let table = db
            .open_table(CANON_TABLE_META)
            .execute()
            .await
            .ctx("open meta")?;
        let pre_version = table
            .version()
            .await
            .ctx_fmt(format_args!("meta version ({context})"))?;
        table
            .delete(&format!("key = {}", sql_str(key)))
            .await
            .ctx_fmt(format_args!("meta delete ({context})"))?;
        if let Err(e) = table.add(vec![batch]).execute().await {
            let rb = super::store::rollback_table_to_version(&table, pre_version, context).await;
            return Err(match rb {
                Ok(()) => format!("meta add ({context}): {e}"),
                Err(rb_err) => format!("meta add ({context}): {e}; {rb_err}"),
            });
        }
        Ok(())
    }

    pub(super) async fn save_manifest(
        db: &lancedb::Connection,
        m: &SchemaManifest,
    ) -> Result<(), String> {
        let json = serde_json::to_string(m).ctx("serde manifest")?;
        Self::replace_meta_key_transactional(db, META_KEY_SCHEMA, &json, "save_manifest").await
    }

    pub(super) async fn load_lance_pre_migrate(
        db: &lancedb::Connection,
    ) -> Result<HashMap<String, u64>, String> {
        let table = db
            .open_table(CANON_TABLE_META)
            .execute()
            .await
            .ctx("open meta")?;
        let batches = table
            .query()
            .only_if(format!("key = {}", sql_str(META_KEY_LANCE_PRE)))
            .execute()
            .await
            .ctx("query pre-migrate")?
            .try_collect::<Vec<_>>()
            .await
            .ctx("collect pre-migrate")?;
        for b in &batches {
            if let Some(arr) = b
                .column_by_name("value")
                .and_then(|c| c.as_any().downcast_ref::<StringArray>())
            {
                for i in 0..arr.len() {
                    if arr.is_null(i) {
                        continue;
                    }
                    let map: HashMap<String, u64> =
                        serde_json::from_str(arr.value(i)).ctx("deserialize pre-migrate")?;
                    return Ok(map);
                }
            }
        }
        Ok(HashMap::new())
    }

    pub(super) async fn save_lance_pre_migrate(
        db: &lancedb::Connection,
        map: &HashMap<String, u64>,
    ) -> Result<(), String> {
        let json = serde_json::to_string(map).ctx("serde pre-migrate")?;
        Self::replace_meta_key_transactional(
            db,
            META_KEY_LANCE_PRE,
            &json,
            "save_lance_pre_migrate",
        )
        .await
    }
}

pub(super) async fn scan_edge_json_stream<F>(
    table: &lancedb::Table,
    sql: String,
    mut on_json: F,
) -> Result<(), String>
where
    F: FnMut(&str) -> Result<bool, String> + Send,
{
    scan_edge_json_stream_dyn(table, sql, &mut on_json).await
}

async fn scan_edge_json_stream_dyn(
    table: &lancedb::Table,
    sql: String,
    on_json: &mut (dyn FnMut(&str) -> Result<bool, String> + Send),
) -> Result<(), String> {
    let mut stream = table
        .query()
        .only_if(sql)
        .select(Select::columns(&["data"]))
        .execute()
        .await
        .ctx("query edges")?;
    while let Some(batch) = stream.try_next().await.ctx("collect edges")? {
        let col = batch.column_by_name("data").ok_or("missing data column")?;
        let arr = col
            .as_any()
            .downcast_ref::<StringArray>()
            .ok_or("data column not Utf8")?;
        for i in 0..arr.len() {
            if arr.is_null(i) {
                continue;
            }
            let json = arr.value(i);
            if json.is_empty() {
                continue;
            }
            if !on_json(json)? {
                return Ok(());
            }
        }
    }
    Ok(())
}

pub(super) fn has_empty_edge_filter(filter: &CanonEdgeFilter) -> bool {
    // 与 CanonEdgeFilter::matches 一致：digest 空列表语义为不过滤。
    filter.edge_kinds.as_ref().is_some_and(Vec::is_empty)
        || filter.predicates.as_ref().is_some_and(Vec::is_empty)
        || filter.entity_ids.as_ref().is_some_and(Vec::is_empty)
        || filter.modalities.as_ref().is_some_and(Vec::is_empty)
}

pub(super) fn has_rust_only_edge_filters(filter: &CanonEdgeFilter) -> bool {
    filter.known_by.is_some()
        || filter.modalities.is_some()
        || filter.max_recorded_revision.is_some()
}

pub(super) async fn edges_table_has_txn_cols(table: &lancedb::Table) -> Result<bool, String> {
    let schema = table.schema().await.ctx("schema edges")?;
    Ok(
        schema.field_with_name("created_at").is_ok()
            && schema.field_with_name("expired_at").is_ok(),
    )
}

pub(super) fn build_edge_sql_filter(filter: &CanonEdgeFilter, has_txn_cols: bool) -> String {
    let mut clauses: Vec<String> = Vec::new();
    let want_archived = filter.archived.unwrap_or(false);
    if want_archived {
        clauses.push("archived = true".to_string());
    } else {
        clauses.push("(archived = false OR archived IS NULL)".to_string());
    }
    if let Some(ref kinds) = filter.edge_kinds {
        if !kinds.is_empty() {
            let in_list: Vec<String> = kinds.iter().map(|k| sql_str(k.as_str())).collect();
            clauses.push(format!("edge_kind IN ({})", in_list.join(", ")));
        }
    }
    if let Some(ref preds) = filter.predicates {
        if !preds.is_empty() {
            let in_list: Vec<String> = preds.iter().map(|p| sql_str(p)).collect();
            clauses.push(format!("predicate IN ({})", in_list.join(", ")));
        }
    }
    if let Some(ref ids) = filter.entity_ids {
        if !ids.is_empty() {
            let in_list: Vec<String> = ids.iter().map(|id| sql_str(id)).collect();
            let joined = in_list.join(", ");
            clauses.push(format!(
                "(source_id IN ({joined}) OR target_id IN ({joined}))"
            ));
        }
    }
    if let Some(ch) = filter.valid_at_chapter {
        if filter.include_invalidated == Some(true) {
            clauses.push(format!("(valid_at IS NULL OR valid_at <= {ch})"));
        } else {
            clauses.push(format!(
                "(valid_at IS NULL OR valid_at <= {ch}) AND (invalid_at IS NULL OR invalid_at > {ch})"
            ));
        }
    }
    if let Some(ref digests) = filter.digest {
        if !digests.is_empty() {
            let in_list: Vec<String> = digests.iter().map(|d| sql_str(d)).collect();
            clauses.push(format!("digest IN ({})", in_list.join(", ")));
        }
    }
    if has_txn_cols {
        if let Some(t) = filter.as_of_txn_time {
            clauses.push(format!("(created_at IS NULL OR created_at <= {t})"));
        }
        if filter.include_txn_retracted != Some(true) {
            match filter.as_of_txn_time {
                None => clauses.push("expired_at IS NULL".to_string()),
                Some(t) => clauses.push(format!("(expired_at IS NULL OR expired_at > {t})")),
            }
        }
    }
    clauses.join(" AND ")
}

pub(super) async fn ensure_table(
    db: &lancedb::Connection,
    name: &str,
    schema: SchemaRef,
    existing: &[String],
) -> Result<(), String> {
    if existing.contains(&name.to_string()) {
        return Ok(());
    }
    let batch = RecordBatch::new_empty(schema);
    db.create_table(name, vec![batch])
        .execute()
        .await
        .ctx_fmt(format_args!("create {name}"))?;
    Ok(())
}

#[cfg(test)]
#[path = "store_helpers_tests.rs"]
mod tests;

#[cfg(test)]
#[path = "store_helpers_w3c6_tests.rs"]
mod w3c6_tests;
