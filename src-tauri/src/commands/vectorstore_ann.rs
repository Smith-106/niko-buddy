// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

//! LanceDB v2 Float16 / Cosine / IVF-PQ ANN helpers & connection cache (Phase 1C).
//!
//! Extracted from `vectorstore.rs` to keep the baseline file under the size
//! ratchet while adding:
//! - Cached per-project LanceDB connections (`get_or_connect_db`)
//! - L2 normalization + compact `Float16` chunk vector storage (with legacy
//!   `Float32` read/write compatibility for un-migrated tables)
//! - Explicit `DistanceType::Cosine` search + `IvfPq` ANN index builder

use std::collections::HashMap;
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, LazyLock};

use arrow_array::{
    ArrayRef, FixedSizeListArray, Float16Array, Float32Array, RecordBatch, StringArray, UInt32Array,
};
use arrow_schema::{DataType, Field, Schema};
use futures::TryStreamExt;
use half::f16;
use lancedb::database::CreateTableMode;
use lancedb::index::vector::IvfPqIndexBuilder;
use lancedb::index::Index;
use lancedb::query::{ExecutableQuery, QueryBase};
use lancedb::{connect, Connection, DistanceType, Table};
use tokio::sync::RwLock;

use super::vectorstore::ChunkUpsertInput;

/// Minimum rows required before training an 8-bit IVF-PQ vector index.
pub const IVF_PQ_MIN_ROWS: usize = 256;

/// Maximum cached per-project LanceDB connections retained before LRU eviction.
pub const MAX_DB_CONN_CACHE_ENTRIES: usize = 32;

static DB_CONN_CACHE_SEQ: AtomicU64 = AtomicU64::new(0);
static DB_CONN_CACHE_EPOCH: AtomicU64 = AtomicU64::new(0);

const MAX_DB_CONN_INVALIDATION_EPOCHS: usize = 256;

#[derive(Clone)]
pub(crate) struct CachedTableV2 {
    pub(crate) table: Table,
    pub(crate) vector_spec: Option<(DataType, i32)>,
}

struct CachedConnection {
    conn: Connection,
    last_used: AtomicU64,
    /// 旁路缓存 `wiki_chunks_v2` 表句柄及向量列 `(DataType, dim)`，在 `invalidate_db_conn` 或建表/删表时清理更新。
    table_v2: Option<CachedTableV2>,
}

#[derive(Default)]
struct DbConnCacheState {
    entries: HashMap<String, CachedConnection>,
    /// 记录每个规范化项目键最近一次失效时的单调 epoch，用于屏蔽跨 `.await` 的过期回填。
    invalidated_epochs: HashMap<String, u64>,
    /// 当 `invalidated_epochs` 达到上限淘汰最旧键时的保守高水位，保证绝不放行过期写入。
    min_untracked_epoch: u64,
}

impl DbConnCacheState {
    fn record_invalidation(&mut self, key: String, epoch: u64) {
        if !self.invalidated_epochs.contains_key(&key)
            && self.invalidated_epochs.len() >= MAX_DB_CONN_INVALIDATION_EPOCHS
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
        self.invalidated_epochs.insert(key, epoch);
    }

    fn was_invalidated_since(&self, key: &str, epoch_before: u64) -> bool {
        if DB_CONN_CACHE_EPOCH.load(Ordering::Acquire) == epoch_before {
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

static DB_CONN_CACHE: LazyLock<RwLock<DbConnCacheState>> =
    LazyLock::new(|| RwLock::new(DbConnCacheState::default()));

/// 读取当前连接缓存单调失效 epoch，供跨 `.await` 写入方在回填缓存前做过期校验。
pub(crate) fn db_conn_cache_epoch() -> u64 {
    DB_CONN_CACHE_EPOCH.load(Ordering::Acquire)
}

fn evict_lru_if_full<V>(
    map: &mut HashMap<String, V>,
    max_entries: usize,
    incoming_key: &str,
    seq_of: impl Fn(&V) -> u64,
) -> Option<String> {
    if map.contains_key(incoming_key) || map.len() < max_entries {
        return None;
    }
    let victim = map
        .iter()
        .min_by(|(ka, va), (kb, vb)| seq_of(va).cmp(&seq_of(vb)).then_with(|| ka.cmp(kb)))
        .map(|(k, _)| k.clone())?;
    map.remove(&victim);
    Some(victim)
}

fn strip_verbatim_prefix(raw: &str) -> String {
    if let Some(rest) = raw
        .strip_prefix(r"\\?\UNC\")
        .or_else(|| raw.strip_prefix("//?/UNC/"))
    {
        return format!("//{}", rest.replace('\\', "/"));
    }
    if let Some(rest) = raw
        .strip_prefix(r"\\?\")
        .or_else(|| raw.strip_prefix("//?/"))
    {
        return rest.to_string();
    }
    raw.to_string()
}

fn lexical_normalize_path(path: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for comp in path.components() {
        match comp {
            Component::Prefix(prefix) => out.push(prefix.as_os_str()),
            Component::RootDir => out.push(Component::RootDir.as_os_str()),
            Component::CurDir => {}
            Component::ParentDir => {
                if matches!(out.components().next_back(), Some(Component::Normal(_))) {
                    out.pop();
                } else if !out.has_root()
                    && !matches!(out.components().next(), Some(Component::Prefix(_)))
                {
                    out.push(Component::ParentDir.as_os_str());
                }
            }
            Component::Normal(part) => out.push(part),
        }
    }
    out
}

fn join_lancedb_subpath(project_root: &Path) -> String {
    project_root
        .join(".niko-buddy")
        .join("lancedb")
        .to_string_lossy()
        .replace('\\', "/")
}

pub(crate) fn normalized_db_path(project_path: &str) -> String {
    let cleaned = strip_verbatim_prefix(project_path.trim());
    let normalized = lexical_normalize_path(Path::new(&cleaned));
    let base = if normalized.as_os_str().is_empty() {
        PathBuf::from(cleaned)
    } else {
        normalized
    };
    join_lancedb_subpath(&base)
}

fn format_cache_key(resolved: &Path) -> String {
    let key = join_lancedb_subpath(resolved);
    #[cfg(windows)]
    {
        key.to_lowercase()
    }
    #[cfg(not(windows))]
    {
        key
    }
}

fn canonical_cache_key_lexical(project_path: &str) -> String {
    let stripped_input = strip_verbatim_prefix(project_path.trim());
    let lexical = lexical_normalize_path(Path::new(&stripped_input));
    format_cache_key(&lexical)
}

pub(crate) fn canonical_cache_key(project_path: &str) -> String {
    let trimmed = project_path.trim();
    let stripped_input = strip_verbatim_prefix(trimmed);
    let lexical = lexical_normalize_path(Path::new(&stripped_input));
    let resolved = std::fs::canonicalize(trimmed)
        .or_else(|_| std::fs::canonicalize(&lexical))
        .map(|canon| {
            let stripped = strip_verbatim_prefix(&canon.to_string_lossy());
            lexical_normalize_path(Path::new(&stripped))
        })
        .unwrap_or(lexical);
    format_cache_key(&resolved)
}

/// 在阻塞线程池中解析规范化缓存键，避免 `std::fs::canonicalize` 阻塞 Tokio 运行时。
pub(crate) async fn canonical_cache_key_async(project_path: &str) -> String {
    let owned = project_path.to_string();
    match tokio::task::spawn_blocking(move || canonical_cache_key(&owned)).await {
        Ok(key) => key,
        Err(err) => {
            log::warn!("[vectorstore_ann] canonical_cache_key spawn_blocking failed: {err}");
            canonical_cache_key_lexical(project_path)
        }
    }
}

/// Validate that `project_path` is a non-empty absolute path before opening or caching DB handles.
pub(crate) fn validate_absolute_project_path(
    caller: &str,
    project_path: &str,
) -> Result<(), String> {
    let trimmed = project_path.trim();
    if trimmed.is_empty() || !std::path::Path::new(trimmed).is_absolute() {
        return Err(format!(
            "{caller} requires an absolute project_path (got: {project_path})"
        ));
    }
    Ok(())
}

/// 在阻塞线程池中执行 `fs_scope::assert_path`，避免同步规范化阻塞 Tokio worker。
pub(crate) async fn assert_vectorstore_scope(
    project_path: &str,
    access: crate::fs_scope::Access,
) -> Result<(), String> {
    #[cfg(not(test))]
    {
        let owned = project_path.to_string();
        tokio::task::spawn_blocking(move || crate::fs_scope::assert_path(Path::new(&owned), access))
            .await
            .map_err(|e| format!("assert_vectorstore_scope task join error: {e}"))?
    }
    #[cfg(test)]
    {
        // 单测中 `fs_scope::with_test_scope_override` 基于 thread_local!，须在当前线程执行。
        crate::fs_scope::assert_path(Path::new(project_path), access)
    }
}

async fn commit_cached_db_conn_if_epoch(
    cache_key: String,
    conn: Connection,
    epoch_before: u64,
) -> Connection {
    let mut guard = DB_CONN_CACHE.write().await;
    if guard.was_invalidated_since(&cache_key, epoch_before) {
        return conn;
    }
    let next_seq = DB_CONN_CACHE_SEQ.fetch_add(1, Ordering::Relaxed);
    if !guard.entries.contains_key(&cache_key) && guard.entries.len() >= MAX_DB_CONN_CACHE_ENTRIES {
        evict_lru_if_full(
            &mut guard.entries,
            MAX_DB_CONN_CACHE_ENTRIES,
            &cache_key,
            |e| e.last_used.load(Ordering::Relaxed),
        );
    }
    match guard.entries.entry(cache_key) {
        std::collections::hash_map::Entry::Occupied(entry) => {
            let existing = entry.get();
            existing.last_used.store(next_seq, Ordering::Relaxed);
            existing.conn.clone()
        }
        std::collections::hash_map::Entry::Vacant(entry) => {
            entry.insert(CachedConnection {
                conn: conn.clone(),
                last_used: AtomicU64::new(next_seq),
                table_v2: None,
            });
            conn
        }
    }
}

async fn commit_cached_table_v2_if_epoch(
    cache_key: &str,
    cached: &CachedTableV2,
    epoch_before: u64,
) -> bool {
    let mut guard = DB_CONN_CACHE.write().await;
    if guard.was_invalidated_since(cache_key, epoch_before) {
        return false;
    }
    if let Some(entry) = guard.entries.get_mut(cache_key) {
        let next_seq = DB_CONN_CACHE_SEQ.fetch_add(1, Ordering::Relaxed);
        entry.last_used.store(next_seq, Ordering::Relaxed);
        entry.table_v2 = Some(cached.clone());
        true
    } else {
        false
    }
}

/// Return a cached `lancedb::Connection` for `project_path`, connecting on miss.
pub async fn get_or_connect_db(project_path: &str) -> Result<Connection, String> {
    validate_absolute_project_path("VectorStore", project_path)?;
    let cache_key = canonical_cache_key_async(project_path).await;
    let epoch_before = {
        let guard = DB_CONN_CACHE.read().await;
        if let Some(entry) = guard.entries.get(&cache_key) {
            let next_seq = DB_CONN_CACHE_SEQ.fetch_add(1, Ordering::Relaxed);
            entry.last_used.store(next_seq, Ordering::Relaxed);
            return Ok(entry.conn.clone());
        }
        DB_CONN_CACHE_EPOCH.load(Ordering::Acquire)
    };
    let uri = normalized_db_path(project_path);
    // 开启强一致读（Duration::ZERO）：缓存的 Table 句柄在外部写入后自动感知最新 manifest，同时避免重复 open_table 与 schema 读取。
    let conn = connect(&uri)
        .read_consistency_interval(std::time::Duration::ZERO)
        .execute()
        .await
        .map_err(|e| format!("DB connect error: {e}"))?;
    Ok(commit_cached_db_conn_if_epoch(cache_key, conn, epoch_before).await)
}

/// 返回连接与旁路缓存的 `wiki_chunks_v2` 表句柄及 `(DataType, dim)`（未命中时仅探测一次并回填缓存）。
pub(crate) async fn get_cached_table_v2_with_db(
    project_path: &str,
) -> Result<(Connection, Option<CachedTableV2>), String> {
    validate_absolute_project_path("VectorStore", project_path)?;
    let cache_key = canonical_cache_key_async(project_path).await;
    let epoch_before = {
        let guard = DB_CONN_CACHE.read().await;
        if let Some(entry) = guard.entries.get(&cache_key) {
            if let Some(ref cached_table) = entry.table_v2 {
                let next_seq = DB_CONN_CACHE_SEQ.fetch_add(1, Ordering::Relaxed);
                entry.last_used.store(next_seq, Ordering::Relaxed);
                return Ok((entry.conn.clone(), Some(cached_table.clone())));
            }
        }
        DB_CONN_CACHE_EPOCH.load(Ordering::Acquire)
    };
    let db = get_or_connect_db(project_path).await?;
    let tables = db
        .table_names()
        .execute()
        .await
        .map_err(|e| format!("List tables error: {e}"))?;
    if !tables.contains(&super::vectorstore::TABLE_V2.to_string()) {
        return Ok((db, None));
    }
    let table = db
        .open_table(super::vectorstore::TABLE_V2)
        .execute()
        .await
        .map_err(|e| format!("Open table error: {e}"))?;
    let vector_spec = detect_vector_column_spec(&table).await?;
    let cached = CachedTableV2 { table, vector_spec };
    commit_cached_table_v2_if_epoch(&cache_key, &cached, epoch_before).await;
    Ok((db, Some(cached)))
}

/// 仅获取旁路缓存的 `wiki_chunks_v2` 表句柄及 `(DataType, dim)`。
pub(crate) async fn get_cached_table_v2(
    project_path: &str,
) -> Result<Option<CachedTableV2>, String> {
    let (_, table_v2) = get_cached_table_v2_with_db(project_path).await?;
    Ok(table_v2)
}

/// 首次建表成功后将新创建的 Float16 `wiki_chunks_v2` 表句柄与维度写入旁路缓存（受失效 epoch 保护）。
pub(crate) async fn put_cached_table_v2_f16(
    project_path: &str,
    table: Table,
    dim: i32,
    epoch_before: u64,
) {
    let cache_key = canonical_cache_key_async(project_path).await;
    let cached = CachedTableV2 {
        table,
        vector_spec: Some((DataType::Float16, dim)),
    };
    commit_cached_table_v2_if_epoch(&cache_key, &cached, epoch_before).await;
}

/// Drop a cached connection when a table is recreated or dropped.
pub(crate) async fn invalidate_db_conn(project_path: &str) {
    let cache_key = canonical_cache_key_async(project_path).await;
    {
        let mut guard = DB_CONN_CACHE.write().await;
        let next_epoch = DB_CONN_CACHE_EPOCH.fetch_add(1, Ordering::AcqRel) + 1;
        guard.entries.remove(&cache_key);
        guard.record_invalidation(cache_key, next_epoch);
    }
    crate::canon::store::invalidate_canon_store_cache(project_path);
}

/// L2-normalize an embedding slice; rejects empty, non-finite (`NaN`/`Inf`),
/// and zero-norm vectors fail-closed so cosine search cannot emit `NaN` distances.
pub(crate) fn l2_normalize(v: &[f32]) -> Result<Vec<f32>, String> {
    if v.is_empty() {
        return Err("Embedding vector must not be empty".to_string());
    }
    if !v.iter().all(|x| x.is_finite()) {
        return Err("Embedding vector contains non-finite (NaN/Inf) value".to_string());
    }
    let norm_sq: f64 = v.iter().map(|&x| (x as f64) * (x as f64)).sum();
    if !norm_sq.is_finite() || norm_sq <= 0.0 {
        return Err("Embedding vector has zero or non-finite L2 norm".to_string());
    }
    let norm = norm_sq.sqrt();
    if !norm.is_finite() || norm <= 0.0 {
        return Err("Embedding vector has invalid L2 norm".to_string());
    }
    let inv = 1.0 / norm;
    let mut out = Vec::with_capacity(v.len());
    for &x in v {
        let scaled = (x as f64 * inv) as f32;
        if !scaled.is_finite() {
            return Err("Normalized embedding contains non-finite value".to_string());
        }
        out.push(scaled);
    }
    Ok(out)
}

fn make_schema_v2_with_type(dim: i32, elem_type: DataType) -> Arc<Schema> {
    Arc::new(Schema::new(vec![
        Field::new("chunk_id", DataType::Utf8, false),
        Field::new("page_id", DataType::Utf8, false),
        Field::new("chunk_index", DataType::UInt32, false),
        Field::new("chunk_text", DataType::Utf8, false),
        Field::new("heading_path", DataType::Utf8, false),
        Field::new(
            "vector",
            DataType::FixedSizeList(Arc::new(Field::new("item", elem_type, true)), dim),
            false,
        ),
    ]))
}

/// Build the v2 chunk schema using compact `Float16` vectors.
pub(crate) fn make_schema_v2_f16(dim: i32) -> Arc<Schema> {
    make_schema_v2_with_type(dim, DataType::Float16)
}

/// Build the legacy `Float32` v2 chunk schema for backwards-compatible writes.
pub(crate) fn make_schema_v2_f32(dim: i32) -> Arc<Schema> {
    make_schema_v2_with_type(dim, DataType::Float32)
}

fn build_batch_columns_rows(
    rows: &[(&str, &ChunkUpsertInput)],
    dim: i32,
) -> Result<(Vec<ArrayRef>, Vec<f32>), String> {
    let mut chunk_ids: Vec<String> = Vec::with_capacity(rows.len());
    let mut page_ids: Vec<String> = Vec::with_capacity(rows.len());
    let mut indexes: Vec<u32> = Vec::with_capacity(rows.len());
    let mut texts: Vec<String> = Vec::with_capacity(rows.len());
    let mut heading_paths: Vec<String> = Vec::with_capacity(rows.len());
    let mut flat_vectors: Vec<f32> = Vec::with_capacity(rows.len() * dim as usize);

    for &(page_id, c) in rows {
        if c.embedding.len() as i32 != dim {
            return Err(format!(
                "Chunk #{} on page '{}' has embedding dim {} but batch dim is {}",
                c.chunk_index,
                page_id,
                c.embedding.len(),
                dim
            ));
        }
        chunk_ids.push(format!("{}#{}", page_id, c.chunk_index));
        page_ids.push(page_id.to_string());
        indexes.push(c.chunk_index);
        texts.push(c.chunk_text.clone());
        heading_paths.push(c.heading_path.clone());
        let normalized = l2_normalize(&c.embedding).map_err(|e| {
            format!(
                "Chunk #{} on page '{}' has invalid embedding: {e}",
                c.chunk_index, page_id
            )
        })?;
        flat_vectors.extend_from_slice(&normalized);
    }

    let cols: Vec<ArrayRef> = vec![
        Arc::new(StringArray::from(chunk_ids)),
        Arc::new(StringArray::from(page_ids)),
        Arc::new(UInt32Array::from(indexes)),
        Arc::new(StringArray::from(texts)),
        Arc::new(StringArray::from(heading_paths)),
    ];
    Ok((cols, flat_vectors))
}

fn finish_batch_v2_f16(
    schema: Arc<Schema>,
    mut cols: Vec<ArrayRef>,
    flat_f32: Vec<f32>,
    dim: i32,
) -> Result<RecordBatch, String> {
    let values = Float16Array::from(flat_f32.into_iter().map(f16::from_f32).collect::<Vec<_>>());
    let vector_arr: ArrayRef = Arc::new(FixedSizeListArray::new(
        Arc::new(Field::new("item", DataType::Float16, true)),
        dim,
        Arc::new(values),
        None,
    ));
    cols.push(vector_arr);
    RecordBatch::try_new(schema, cols).map_err(|e| format!("Batch error: {e}"))
}

/// Build an L2-normalized `Float16` chunk `RecordBatch`.
pub(crate) fn make_batch_v2_f16(
    schema: Arc<Schema>,
    page_id: &str,
    chunks: &[ChunkUpsertInput],
    dim: i32,
) -> Result<RecordBatch, String> {
    let rows: Vec<(&str, &ChunkUpsertInput)> = chunks.iter().map(|c| (page_id, c)).collect();
    let (cols, flat_f32) = build_batch_columns_rows(&rows, dim)?;
    finish_batch_v2_f16(schema, cols, flat_f32, dim)
}

/// Build an L2-normalized legacy `Float32` chunk `RecordBatch`.
pub(crate) fn make_batch_v2_f32(
    schema: Arc<Schema>,
    page_id: &str,
    chunks: &[ChunkUpsertInput],
    dim: i32,
) -> Result<RecordBatch, String> {
    let rows: Vec<(&str, &ChunkUpsertInput)> = chunks.iter().map(|c| (page_id, c)).collect();
    let (mut cols, flat_f32) = build_batch_columns_rows(&rows, dim)?;
    let values = Float32Array::from(flat_f32);
    let vector_arr: ArrayRef = Arc::new(FixedSizeListArray::new(
        Arc::new(Field::new("item", DataType::Float32, true)),
        dim,
        Arc::new(values),
        None,
    ));
    cols.push(vector_arr);
    RecordBatch::try_new(schema, cols).map_err(|e| format!("Batch error: {e}"))
}

/// Inspect a Lance table's `"vector"` column element type and fixed dimension.
pub async fn detect_vector_column_spec(table: &Table) -> Result<Option<(DataType, i32)>, String> {
    let schema = table
        .schema()
        .await
        .map_err(|e| format!("Schema error: {e}"))?;
    let Ok(field) = schema.field_with_name("vector") else {
        return Ok(None);
    };
    if let DataType::FixedSizeList(inner, dim) = field.data_type() {
        return Ok(Some((inner.data_type().clone(), *dim)));
    }
    Ok(None)
}

/// Build a v2 batch from a pre-detected `(DataType, dim)` spec without extra `table.schema()` IO.
pub(crate) fn build_batch_v2_for_spec(
    vector_spec: Option<&(DataType, i32)>,
    page_id: &str,
    chunks: &[ChunkUpsertInput],
    fallback_dim: i32,
) -> Result<RecordBatch, String> {
    match vector_spec {
        Some((DataType::Float16, table_dim)) => {
            if fallback_dim != *table_dim {
                return Err(format!(
                    "Embedding dim {fallback_dim} does not match existing Float16 table dim {table_dim}"
                ));
            }
            make_batch_v2_f16(make_schema_v2_f16(*table_dim), page_id, chunks, *table_dim)
        }
        Some((DataType::Float32, table_dim)) => {
            if fallback_dim != *table_dim {
                return Err(format!(
                    "Embedding dim {fallback_dim} does not match existing Float32 table dim {table_dim}"
                ));
            }
            make_batch_v2_f32(make_schema_v2_f32(*table_dim), page_id, chunks, *table_dim)
        }
        Some((other, table_dim)) => Err(format!(
            "Unsupported vector column type {other:?} (dim={table_dim})"
        )),
        None => make_batch_v2_f16(
            make_schema_v2_f16(fallback_dim),
            page_id,
            chunks,
            fallback_dim,
        ),
    }
}

/// Build a v2 batch matching an existing table's vector element type and dim.
#[cfg(test)]
pub(crate) async fn build_matching_batch_v2(
    table: &Table,
    page_id: &str,
    chunks: &[ChunkUpsertInput],
    fallback_dim: i32,
) -> Result<RecordBatch, String> {
    let spec = detect_vector_column_spec(table).await?;
    build_batch_v2_for_spec(spec.as_ref(), page_id, chunks, fallback_dim)
}

/// Execute an L2-normalized Cosine vector search using a cached `(DataType, dim)` spec.
pub(crate) async fn execute_cosine_vector_search_with_spec(
    table: &Table,
    vector_spec: Option<&(DataType, i32)>,
    query_embedding: Vec<f32>,
    top_k: usize,
) -> Result<Vec<RecordBatch>, String> {
    if query_embedding.is_empty() || top_k == 0 {
        return Ok(Vec::new());
    }
    if let Some((_, table_dim)) = vector_spec {
        if query_embedding.len() as i32 != *table_dim {
            return Err(format!(
                "Query embedding dim {} does not match table dim {}",
                query_embedding.len(),
                table_dim
            ));
        }
    }
    let normalized = l2_normalize(&query_embedding)?;
    let stream = table
        .vector_search(normalized)
        .map_err(|e| format!("Search error: {e}"))?
        .distance_type(DistanceType::Cosine)
        .limit(top_k)
        .execute()
        .await
        .map_err(|e| format!("Execute search error: {e}"))?;
    stream
        .try_collect()
        .await
        .map_err(|e| format!("Collect error: {e}"))
}

/// Execute an L2-normalized Cosine vector search over `table`.
#[cfg(test)]
pub(crate) async fn execute_cosine_vector_search(
    table: &Table,
    query_embedding: Vec<f32>,
    top_k: usize,
) -> Result<Vec<RecordBatch>, String> {
    if query_embedding.is_empty() || top_k == 0 {
        return Ok(Vec::new());
    }
    let spec = detect_vector_column_spec(table).await?;
    execute_cosine_vector_search_with_spec(table, spec.as_ref(), query_embedding, top_k).await
}

/// Deterministic IVF-PQ parameter calculation `(num_partitions, num_sub_vectors)`.
pub(crate) fn compute_ivf_pq_params(row_count: usize, dim: i32) -> (u32, u32) {
    let max_partitions = ((row_count / 4).max(1)) as u32;
    let raw_partitions = (row_count as f64).sqrt().round() as u32;
    let num_partitions = raw_partitions.clamp(4, 128).min(max_partitions.max(1));
    let num_sub_vectors = if dim >= 1024 && dim % 16 == 0 {
        (dim / 16) as u32
    } else if dim >= 64 && dim % 8 == 0 {
        (dim / 8) as u32
    } else if dim >= 4 && dim % 4 == 0 {
        (dim / 4) as u32
    } else {
        1
    };
    (num_partitions, num_sub_vectors)
}

/// Build or refresh a Cosine `IvfPq` ANN index on `"vector"` when row count >= 256.
pub async fn ensure_ivf_pq_index(table: &Table) -> Result<bool, String> {
    let row_count = table
        .count_rows(None)
        .await
        .map_err(|e| format!("Count rows for ANN index: {e}"))?;
    if row_count < IVF_PQ_MIN_ROWS {
        return Ok(false);
    }
    let Some((_, dim)) = detect_vector_column_spec(table).await? else {
        return Ok(false);
    };
    if dim <= 0 {
        return Ok(false);
    }
    let (num_partitions, num_sub_vectors) = compute_ivf_pq_params(row_count, dim);
    table
        .create_index(
            &["vector"],
            Index::IvfPq(
                IvfPqIndexBuilder::default()
                    .distance_type(DistanceType::Cosine)
                    .num_partitions(num_partitions)
                    .num_sub_vectors(num_sub_vectors),
            ),
        )
        .replace(true)
        .execute()
        .await
        .map_err(|e| format!("Build IvfPq index error: {e}"))?;
    Ok(true)
}

/// Rebuild `wiki_chunks_v2` cleanly from staged page chunks in `Float16` + Cosine `IvfPq`.
pub async fn rebuild_chunks_table_f16(
    project_path: &str,
    pages: &[(String, Vec<ChunkUpsertInput>)],
) -> Result<usize, String> {
    assert_vectorstore_scope(project_path, crate::fs_scope::Access::Write).await?;
    let mut flat_rows: Vec<(&str, &ChunkUpsertInput)> = Vec::new();
    for (page_id, chunks) in pages {
        for c in chunks {
            flat_rows.push((page_id.as_str(), c));
        }
    }
    if flat_rows.is_empty() {
        return Ok(0);
    }
    let dim = flat_rows[0].1.embedding.len() as i32;
    if dim <= 0 {
        return Err("First staged chunk has empty embedding".to_string());
    }

    let schema = make_schema_v2_f16(dim);
    let mut batches = Vec::new();
    for group in flat_rows.chunks(500) {
        let (cols, flat_f32) = build_batch_columns_rows(group, dim)?;
        batches.push(finish_batch_v2_f16(schema.clone(), cols, flat_f32, dim)?);
    }

    // 使用 LanceDB 原生 `CreateTableMode::Overwrite`（先写新数据分片再原子提交新 manifest），
    // 消除先 `drop_table` 再 `create_table` 的破坏性非原子窗口；若写入失败，旧表版本保持完整。
    let db = get_or_connect_db(project_path).await?;
    db.create_table("wiki_chunks_v2", batches)
        .mode(CreateTableMode::Overwrite)
        .execute()
        .await
        .map_err(|e| format!("Overwrite Float16 wiki_chunks_v2 (old table preserved): {e}"))?;
    invalidate_db_conn(project_path).await;
    let _ = super::vectorstore_lancedb::compact_chunks(project_path).await?;
    Ok(flat_rows.len())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::commands::vectorstore_lancedb::{
        compact_chunks, do_vector_search_chunks, do_vector_upsert_chunks, ChunkUpsertInput,
    };
    use arrow_schema::DataType;
    use lancedb::index::IndexType;
    use std::path::PathBuf;

    pub(super) fn tmp_ann_project() -> PathBuf {
        use std::sync::atomic::{AtomicU64, Ordering};
        static COUNTER: AtomicU64 = AtomicU64::new(0);
        let ts = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let id = COUNTER.fetch_add(1, Ordering::SeqCst);
        let p = std::env::temp_dir().join(format!("niko-ann-test-{ts}-{id}"));
        std::fs::create_dir_all(&p).unwrap();
        p
    }

    pub(super) fn basis_vec(dim: usize, hot_idx: usize, scale: f32) -> Vec<f32> {
        let mut v = vec![0.0_f32; dim];
        v[hot_idx % dim] = scale;
        v
    }

    #[tokio::test]
    async fn f16_upsert_and_cosine_search_roundtrip() {
        let p = tmp_ann_project();
        let pp = p.to_string_lossy().to_string();

        // Unnormalized input magnitudes must still rank by cosine angle (`hot_idx`),
        // and the stored vector column must be Float16.
        let chunks = vec![
            ChunkUpsertInput {
                chunk_index: 0,
                chunk_text: "alpha target".into(),
                heading_path: "## A".into(),
                embedding: basis_vec(64, 3, 50.0),
            },
            ChunkUpsertInput {
                chunk_index: 1,
                chunk_text: "beta other".into(),
                heading_path: "## B".into(),
                embedding: basis_vec(64, 7, 0.25),
            },
        ];
        do_vector_upsert_chunks(pp.clone(), "page-f16".into(), chunks)
            .await
            .unwrap();

        let db = get_or_connect_db(&pp).await.unwrap();
        let table = db.open_table("wiki_chunks_v2").execute().await.unwrap();
        let spec = detect_vector_column_spec(&table).await.unwrap();
        assert_eq!(spec, Some((DataType::Float16, 64)));

        let hits = do_vector_search_chunks(pp.clone(), basis_vec(64, 3, 0.01), 2)
            .await
            .unwrap();
        assert_eq!(hits.len(), 2);
        assert_eq!(hits[0].chunk_id, "page-f16#0");
        assert!(hits[0].score > 0.99, "cosine top-1 score={}", hits[0].score);
        assert_eq!(hits[0].embedding.as_ref().map(Vec::len), Some(64));
        assert!(hits[0].embedding.as_ref().unwrap()[3] > 0.9);
    }

    #[tokio::test]
    async fn ivf_pq_index_built_above_threshold() {
        let p = tmp_ann_project();
        let pp = p.to_string_lossy().to_string();
        let dim = 64usize;

        for page_idx in 0..10u32 {
            let batch: Vec<ChunkUpsertInput> = (0..30u32)
                .map(|j| {
                    let mut v = vec![0.02_f32; dim];
                    let idx = ((page_idx * 30 + j) as usize) % dim;
                    v[idx] = 2.5 + (j as f32) * 0.05;
                    ChunkUpsertInput {
                        chunk_index: j,
                        chunk_text: format!("p{page_idx} chunk {j}"),
                        heading_path: "## Sec".into(),
                        embedding: v,
                    }
                })
                .collect();
            do_vector_upsert_chunks(pp.clone(), format!("page-{page_idx}"), batch)
                .await
                .unwrap();
        }

        let _report = compact_chunks(&pp).await.unwrap();
        let db = get_or_connect_db(&pp).await.unwrap();
        let table = db.open_table("wiki_chunks_v2").execute().await.unwrap();
        let indices = table.list_indices().await.unwrap();
        assert!(
            indices
                .iter()
                .any(|idx| idx.index_type == IndexType::IvfPq && idx.columns == vec!["vector"]),
            "expected IvfPq index on vector, got: {indices:?}"
        );

        let hits = do_vector_search_chunks(pp, basis_vec(dim, 0, 1.0), 5)
            .await
            .unwrap();
        assert!(!hits.is_empty());
    }

    #[tokio::test]
    async fn legacy_f32_table_upsert_and_search_compat() {
        let p = tmp_ann_project();
        let pp = p.to_string_lossy().to_string();
        let db = get_or_connect_db(&pp).await.unwrap();
        let schema = make_schema_v2_f32(16);
        let init_batch = make_batch_v2_f32(
            schema,
            "legacy-p1",
            &[ChunkUpsertInput {
                chunk_index: 0,
                chunk_text: "legacy row".into(),
                heading_path: "".into(),
                embedding: basis_vec(16, 2, 1.0),
            }],
            16,
        )
        .unwrap();
        db.create_table("wiki_chunks_v2", vec![init_batch])
            .execute()
            .await
            .unwrap();

        do_vector_upsert_chunks(
            pp.clone(),
            "legacy-p2".into(),
            vec![ChunkUpsertInput {
                chunk_index: 0,
                chunk_text: "second row".into(),
                heading_path: "".into(),
                embedding: basis_vec(16, 5, 1.0),
            }],
        )
        .await
        .unwrap();

        let hits = do_vector_search_chunks(pp, basis_vec(16, 2, 1.0), 2)
            .await
            .unwrap();
        assert_eq!(hits[0].page_id, "legacy-p1");
        assert!(hits[0].score > 0.99);
    }

    #[tokio::test]
    async fn vectorstore_get_or_connect_db_rejects_relative_or_uuid_project_path() {
        let uuid_err = get_or_connect_db("508dafa6-8006-4f6a-9219-10a58fb5e14c")
            .await
            .err()
            .expect("bare UUID must be rejected as non-absolute project_path");
        assert!(uuid_err.contains("absolute"), "{uuid_err}");

        let rel_err = get_or_connect_db("relative/project/path")
            .await
            .err()
            .expect("relative path must be rejected before creating DB");
        assert!(rel_err.contains("absolute"), "{rel_err}");

        let blank_err = get_or_connect_db("   ")
            .await
            .err()
            .expect("blank path must be rejected");
        assert!(blank_err.contains("absolute"), "{blank_err}");
        assert!(
            !std::path::Path::new("508dafa6-8006-4f6a-9219-10a58fb5e14c").exists(),
            "must fail before creating any directory for UUID"
        );
    }

    #[test]
    fn normalized_db_path_and_cache_key_handle_roots_verbatim_and_lexical_dots() {
        assert_eq!(normalized_db_path("/"), "/.niko-buddy/lancedb");
        assert_eq!(
            normalized_db_path("  /proj///  "),
            "/proj/.niko-buddy/lancedb"
        );
        assert_eq!(strip_verbatim_prefix(r"\\?\C:\Novel"), r"C:\Novel");
        assert_eq!(
            strip_verbatim_prefix(r"\\?\UNC\fileserver\share\Novel"),
            "//fileserver/share/Novel"
        );
        assert_eq!(
            normalized_db_path("/proj/book/draft/.."),
            "/proj/book/.niko-buddy/lancedb"
        );

        #[cfg(windows)]
        {
            assert_eq!(
                normalized_db_path(r"\\?\UNC\fileserver\share\Novel\sub\.."),
                "//fileserver/share/Novel/.niko-buddy/lancedb"
            );
            assert_eq!(normalized_db_path(r"C:\"), "C:/.niko-buddy/lancedb");
            assert_eq!(normalized_db_path("C:/"), "C:/.niko-buddy/lancedb");
            assert_eq!(
                normalized_db_path(r"\\?\C:\Novel\Book\."),
                "C:/Novel/Book/.niko-buddy/lancedb"
            );
            assert_eq!(
                normalized_db_path(r"C:\Novel\Book\draft\.."),
                "C:/Novel/Book/.niko-buddy/lancedb"
            );
            assert_eq!(
                canonical_cache_key(r"c:\NonExistent\Novel\sub\../"),
                canonical_cache_key(r"\\?\C:\nonexistent\novel")
            );
        }

        #[cfg(not(windows))]
        {
            assert_eq!(
                normalized_db_path("/tmp/nonexistent/novel/./sub/.."),
                "/tmp/nonexistent/novel/.niko-buddy/lancedb"
            );
            assert_eq!(
                canonical_cache_key("/tmp/nonexistent/novel/sub/..///"),
                canonical_cache_key("/tmp/nonexistent/novel")
            );
        }
    }

    #[tokio::test]
    async fn vectorstore_cache_key_shares_and_invalidates_across_path_variants() {
        let p = tmp_ann_project();
        let base_str = p.to_string_lossy().to_string();
        let slash_variant = format!("{}/", base_str.replace('\\', "/"));
        let dot_variant = format!(
            "{}{}sub{}..",
            base_str,
            std::path::MAIN_SEPARATOR,
            std::path::MAIN_SEPARATOR
        );

        #[cfg(windows)]
        let alt_variant = format!(r"\\?\{}", base_str.to_uppercase());
        #[cfg(not(windows))]
        let alt_variant = format!("{base_str}/./");

        let expected_key = canonical_cache_key(&base_str);
        assert_eq!(canonical_cache_key(&slash_variant), expected_key);
        assert_eq!(canonical_cache_key(&dot_variant), expected_key);
        assert_eq!(canonical_cache_key(&alt_variant), expected_key);

        let _c1 = get_or_connect_db(&base_str).await.unwrap();
        let _c2 = get_or_connect_db(&slash_variant).await.unwrap();
        let _c3 = get_or_connect_db(&alt_variant).await.unwrap();
        {
            let guard = DB_CONN_CACHE.read().await;
            assert!(guard.entries.contains_key(&expected_key));
        }

        invalidate_db_conn(&slash_variant).await;
        {
            let guard = DB_CONN_CACHE.read().await;
            assert!(
                !guard.entries.contains_key(&expected_key),
                "invalidate via trailing-slash variant must clear canonical cache entry"
            );
        }

        let _ = std::fs::remove_dir_all(&p);
    }

    #[test]
    fn evict_lru_if_full_bounds_capacity_and_preserves_existing_keys() {
        assert_eq!(MAX_DB_CONN_CACHE_ENTRIES, 32);

        let mut map: HashMap<String, u64> = HashMap::new();
        let max_entries = 3usize;
        map.insert("a".to_string(), 10);
        map.insert("b".to_string(), 20);

        // Below capacity: no eviction.
        assert_eq!(evict_lru_if_full(&mut map, max_entries, "c", |&s| s), None);
        map.insert("c".to_string(), 30);
        assert_eq!(map.len(), 3);

        // Existing key at capacity: no eviction.
        assert_eq!(evict_lru_if_full(&mut map, max_entries, "b", |&s| s), None);
        map.insert("b".to_string(), 40);
        assert_eq!(map.len(), 3);

        // New key at capacity: evicts lowest sequence ("a", seq=10).
        let evicted = evict_lru_if_full(&mut map, max_entries, "d", |&s| s);
        assert_eq!(evicted.as_deref(), Some("a"));
        assert!(!map.contains_key("a"));
        map.insert("d".to_string(), 50);
        assert!(map.len() <= max_entries);

        // Subsequent new key at capacity: evicts next lowest sequence ("c", seq=30).
        let evicted_next = evict_lru_if_full(&mut map, max_entries, "e", |&s| s);
        assert_eq!(evicted_next.as_deref(), Some("c"));
        map.insert("e".to_string(), 60);
        assert!(map.len() <= max_entries);
        assert!(map.contains_key("b"));
        assert!(map.contains_key("d"));
        assert!(map.contains_key("e"));
    }
}

#[cfg(test)]
mod w28_coverage_tests {
    use super::tests::{basis_vec, tmp_ann_project};
    use super::*;
    use crate::commands::vectorstore::do_vector_search_chunks;
    use arrow_array::Int32Array;

    struct TempDirGuard {
        path: PathBuf,
    }

    impl TempDirGuard {
        fn new(tag: &str) -> Self {
            let path = std::env::temp_dir().join(format!(
                "nb-w28-vec-{tag}-{}-{}",
                std::process::id(),
                uuid::Uuid::new_v4().simple()
            ));
            std::fs::create_dir_all(&path).expect("create temp dir");
            Self { path }
        }
    }

    impl Drop for TempDirGuard {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.path);
        }
    }

    #[test]
    fn evict_lru_tie_breaks_lexically_and_handles_zero_and_full_capacity() {
        let mut empty: HashMap<String, u64> = HashMap::new();
        assert_eq!(evict_lru_if_full(&mut empty, 0, "k", |&v| v), None);

        // Equal sequence numbers break ties by ascending lexical key.
        let mut tied: HashMap<String, u64> = HashMap::new();
        tied.insert("zeta".into(), 7);
        tied.insert("alpha".into(), 7);
        tied.insert("beta".into(), 7);
        assert_eq!(
            evict_lru_if_full(&mut tied, 3, "gamma", |&v| v).as_deref(),
            Some("alpha")
        );
        assert!(!tied.contains_key("alpha"));

        // Capacity equal to MAX_DB_CONN_CACHE_ENTRIES (32).
        let mut full: HashMap<String, u64> = HashMap::new();
        for i in 0..MAX_DB_CONN_CACHE_ENTRIES {
            full.insert(format!("proj-{i:02}"), (i as u64) + 100);
        }
        assert_eq!(
            evict_lru_if_full(&mut full, MAX_DB_CONN_CACHE_ENTRIES, "proj-05", |&v| v),
            None
        );
        assert_eq!(
            evict_lru_if_full(&mut full, MAX_DB_CONN_CACHE_ENTRIES, "proj-new", |&v| v).as_deref(),
            Some("proj-00")
        );
        assert_eq!(full.len(), MAX_DB_CONN_CACHE_ENTRIES - 1);
    }

    #[test]
    fn path_normalization_l2_normalize_and_ivf_pq_params_all_branches() {
        assert_eq!(
            strip_verbatim_prefix("//?/UNC/host/share/book"),
            "//host/share/book"
        );
        assert_eq!(strip_verbatim_prefix("//?/C:/book"), "C:/book");
        assert_eq!(strip_verbatim_prefix("/plain/path"), "/plain/path");

        // Relative leading `..` preserved when no root/prefix; rooted `..` clamped at root.
        assert_eq!(
            lexical_normalize_path(Path::new("../a/b/../c")),
            PathBuf::from("../a/c")
        );
        assert_eq!(
            lexical_normalize_path(Path::new("/../../a")),
            PathBuf::from("/a")
        );
        // "." normalizes to empty PathBuf, exercising the fallback base branch.
        assert_eq!(normalized_db_path("."), "./.niko-buddy/lancedb");

        assert!(l2_normalize(&[]).is_err());
        assert!(l2_normalize(&[0.0, 0.0, 0.0]).is_err());
        assert!(l2_normalize(&[f32::NAN, 1.0]).is_err());
        assert!(l2_normalize(&[f32::INFINITY, 0.0]).is_err());
        let unit = l2_normalize(&[3.0, 4.0]).expect("valid vector must normalize");
        assert!((unit[0] - 0.6).abs() < 1e-5);
        assert!((unit[1] - 0.8).abs() < 1e-5);

        // compute_ivf_pq_params covers all 4 num_sub_vectors arms and partition clamping.
        assert_eq!(compute_ivf_pq_params(1024, 1536), (32, 96));
        assert_eq!(compute_ivf_pq_params(256, 128), (16, 16));
        assert_eq!(compute_ivf_pq_params(256, 1032), (16, 129));
        assert_eq!(compute_ivf_pq_params(256, 16), (16, 4));
        assert_eq!(compute_ivf_pq_params(256, 68), (16, 17));
        assert_eq!(compute_ivf_pq_params(256, 65), (16, 1));
        assert_eq!(compute_ivf_pq_params(256, 3), (16, 1));
        assert_eq!(compute_ivf_pq_params(0, 0), (1, 1));
        assert_eq!(compute_ivf_pq_params(1_000_000, 1024), (128, 64));

        // Dim mismatch error + empty batch success.
        let bad_chunk = ChunkUpsertInput {
            chunk_index: 2,
            chunk_text: "bad".into(),
            heading_path: "".into(),
            embedding: vec![1.0, 2.0],
        };
        let err = make_batch_v2_f16(make_schema_v2_f16(4), "p1", &[bad_chunk], 4)
            .expect_err("dim mismatch");
        assert!(err.contains("embedding dim 2"), "{err}");

        let empty_f16 = make_batch_v2_f16(make_schema_v2_f16(4), "p1", &[], 4).expect("empty f16");
        assert_eq!(empty_f16.num_rows(), 0);
        let empty_f32 = make_batch_v2_f32(make_schema_v2_f32(4), "p1", &[], 4).expect("empty f32");
        assert_eq!(empty_f32.num_rows(), 0);
    }

    #[tokio::test]
    async fn table_spec_matching_search_guards_index_and_rebuild_roundtrip() {
        let tmp = TempDirGuard::new("tables");
        let pp = tmp.path.to_string_lossy().to_string();
        let db = get_or_connect_db(&pp).await.expect("connect");

        let make_chunk = || ChunkUpsertInput {
            chunk_index: 0,
            chunk_text: "hello".into(),
            heading_path: "# H".into(),
            embedding: vec![1.0, 0.0, 0.0, 0.0],
        };

        // 1) Scalar-only table with >= IVF_PQ_MIN_ROWS rows -> no vector column.
        let scalar_schema = Arc::new(Schema::new(vec![Field::new("id", DataType::Utf8, false)]));
        let ids: Vec<String> = (0..(IVF_PQ_MIN_ROWS + 4))
            .map(|i| format!("r{i}"))
            .collect();
        let scalar_batch = RecordBatch::try_new(
            scalar_schema,
            vec![Arc::new(StringArray::from(ids)) as ArrayRef],
        )
        .expect("scalar batch");
        let scalar_table = db
            .create_table("scalar_only", vec![scalar_batch])
            .execute()
            .await
            .expect("create scalar");
        assert_eq!(
            detect_vector_column_spec(&scalar_table)
                .await
                .expect("spec"),
            None
        );
        assert!(!ensure_ivf_pq_index(&scalar_table).await.expect("no index"));
        let fallback_batch = build_matching_batch_v2(&scalar_table, "p1", &[make_chunk()], 4)
            .await
            .expect("fallback f16");
        assert_eq!(fallback_batch.num_rows(), 1);

        // 2) Table where "vector" is Utf8 (not FixedSizeList) -> Ok(None).
        let utf8_vec_schema = Arc::new(Schema::new(vec![Field::new(
            "vector",
            DataType::Utf8,
            false,
        )]));
        let utf8_batch = RecordBatch::try_new(
            utf8_vec_schema,
            vec![Arc::new(StringArray::from(vec!["not-a-vec"])) as ArrayRef],
        )
        .expect("utf8 batch");
        let utf8_table = db
            .create_table("utf8_vec", vec![utf8_batch])
            .execute()
            .await
            .expect("create utf8");
        assert_eq!(
            detect_vector_column_spec(&utf8_table).await.expect("spec"),
            None
        );
        assert!(!ensure_ivf_pq_index(&utf8_table)
            .await
            .expect("below threshold"));

        // 3) Table where "vector" is FixedSizeList(Int32, 4) -> unsupported element type error.
        let i32_item = Arc::new(Field::new("item", DataType::Int32, true));
        let i32_schema = Arc::new(Schema::new(vec![Field::new(
            "vector",
            DataType::FixedSizeList(Arc::clone(&i32_item), 4),
            false,
        )]));
        let i32_list = FixedSizeListArray::new(
            i32_item,
            4,
            Arc::new(Int32Array::from(vec![1, 2, 3, 4])),
            None,
        );
        let i32_batch =
            RecordBatch::try_new(i32_schema, vec![Arc::new(i32_list) as ArrayRef]).expect("i32");
        let i32_table = db
            .create_table("i32_vec", vec![i32_batch])
            .execute()
            .await
            .expect("create i32");
        let unsup = build_matching_batch_v2(&i32_table, "p1", &[make_chunk()], 4)
            .await
            .expect_err("unsupported int32");
        assert!(unsup.contains("Unsupported vector column type"), "{unsup}");

        // 4) Float16 & Float32 dim mismatches + execute_cosine_vector_search guards.
        let f16_batch =
            make_batch_v2_f16(make_schema_v2_f16(4), "p1", &[make_chunk()], 4).expect("b");
        let f16_table = db
            .create_table("f16_tbl", vec![f16_batch])
            .execute()
            .await
            .expect("f16");
        assert!(
            build_matching_batch_v2(&f16_table, "p1", &[make_chunk()], 8)
                .await
                .expect_err("f16 dim mismatch")
                .contains("Float16 table dim 4")
        );
        assert!(execute_cosine_vector_search(&f16_table, vec![], 5)
            .await
            .expect("empty query")
            .is_empty());
        assert!(
            execute_cosine_vector_search(&f16_table, vec![1.0, 0.0, 0.0, 0.0], 0)
                .await
                .expect("zero top_k")
                .is_empty()
        );
        assert!(execute_cosine_vector_search(&f16_table, vec![1.0, 0.0], 2)
            .await
            .expect_err("query dim mismatch")
            .contains("does not match table dim 4"));

        let f32_batch =
            make_batch_v2_f32(make_schema_v2_f32(4), "p1", &[make_chunk()], 4).expect("b");
        let f32_table = db
            .create_table("f32_tbl", vec![f32_batch])
            .execute()
            .await
            .expect("f32");
        assert!(
            build_matching_batch_v2(&f32_table, "p1", &[make_chunk()], 8)
                .await
                .expect_err("f32 dim mismatch")
                .contains("Float32 table dim 4")
        );

        // 5) rebuild_chunks_table_f16 guards and create + replace cycle.
        #[cfg(windows)]
        let outside = r"C:\Windows\System32\nb-w28-vec-deny";
        #[cfg(not(windows))]
        let outside = "/etc/nb-w28-vec-deny";
        assert!(rebuild_chunks_table_f16(outside, &[])
            .await
            .expect_err("out of scope")
            .contains("FS_SCOPE_DENIED"));

        assert_eq!(rebuild_chunks_table_f16(&pp, &[]).await.expect("empty"), 0);
        assert_eq!(
            rebuild_chunks_table_f16(&pp, &[("p1".into(), vec![])])
                .await
                .expect("empty chunks"),
            0
        );
        let empty_emb = ChunkUpsertInput {
            chunk_index: 0,
            chunk_text: "bad".into(),
            heading_path: "".into(),
            embedding: vec![],
        };
        assert!(
            rebuild_chunks_table_f16(&pp, &[("p1".into(), vec![empty_emb])])
                .await
                .expect_err("empty embedding")
                .contains("empty embedding")
        );

        let inserted = rebuild_chunks_table_f16(&pp, &[("p1".into(), vec![make_chunk()])])
            .await
            .expect("rebuild create");
        assert_eq!(inserted, 1);

        let replaced = rebuild_chunks_table_f16(&pp, &[("p2".into(), vec![make_chunk()])])
            .await
            .expect("rebuild replace");
        assert_eq!(replaced, 1);

        invalidate_db_conn(&pp).await;
    }

    #[tokio::test]
    async fn db_conn_cache_evicts_lru_above_max_entries() {
        let root = TempDirGuard::new("lru33");
        let mut paths = Vec::with_capacity(MAX_DB_CONN_CACHE_ENTRIES + 2);
        for i in 0..(MAX_DB_CONN_CACHE_ENTRIES + 2) {
            let sub = root.path.join(format!("p{i:02}"));
            std::fs::create_dir_all(&sub).expect("mkdir");
            let s = sub.to_string_lossy().to_string();
            let _ = get_or_connect_db(&s).await.expect("connect");
            paths.push(s);
        }
        {
            let guard = DB_CONN_CACHE.read().await;
            assert!(
                guard.entries.len() <= MAX_DB_CONN_CACHE_ENTRIES,
                "cache size {} exceeded max {}",
                guard.entries.len(),
                MAX_DB_CONN_CACHE_ENTRIES
            );
        }
        for s in &paths {
            invalidate_db_conn(s).await;
        }
    }

    #[tokio::test]
    async fn rebuild_chunks_table_f16_overwrites_f32_without_drop_and_preserves_on_error() {
        let p = tmp_ann_project();
        let pp = p.to_string_lossy().to_string();

        // 先写入旧版 Float32(dim=16) 表
        let db = get_or_connect_db(&pp).await.expect("connect");
        let f32_schema = make_schema_v2_f32(16);
        let init_batch = make_batch_v2_f32(
            f32_schema,
            "legacy-keep",
            &[ChunkUpsertInput {
                chunk_index: 0,
                chunk_text: "legacy f32 row".into(),
                heading_path: "## Legacy".into(),
                embedding: basis_vec(16, 1, 1.0),
            }],
            16,
        )
        .expect("f32 batch");
        db.create_table("wiki_chunks_v2", vec![init_batch])
            .execute()
            .await
            .expect("create f32 table");

        // 维度不一致的重建必须在触碰旧表前失败并保留原数据
        let bad_pages = vec![(
            "bad-page".to_string(),
            vec![
                ChunkUpsertInput {
                    chunk_index: 0,
                    chunk_text: "ok".into(),
                    heading_path: "".into(),
                    embedding: basis_vec(32, 0, 1.0),
                },
                ChunkUpsertInput {
                    chunk_index: 1,
                    chunk_text: "mismatch".into(),
                    heading_path: "".into(),
                    embedding: basis_vec(8, 0, 1.0),
                },
            ],
        )];
        assert!(rebuild_chunks_table_f16(&pp, &bad_pages).await.is_err());
        let preserved = do_vector_search_chunks(pp.clone(), basis_vec(16, 1, 1.0), 1)
            .await
            .expect("legacy table preserved");
        assert_eq!(preserved[0].page_id, "legacy-keep");

        // 合法 Float16(dim=32) 重建以 Overwrite 原子替换 schema 与数据，并保留历史 manifest 版本
        let migrated = rebuild_chunks_table_f16(
            &pp,
            &[(
                "new-f16".to_string(),
                vec![ChunkUpsertInput {
                    chunk_index: 0,
                    chunk_text: "migrated f16 row".into(),
                    heading_path: "## New".into(),
                    embedding: basis_vec(32, 4, 2.0),
                }],
            )],
        )
        .await
        .expect("overwrite f32 -> f16");
        assert_eq!(migrated, 1);

        let db2 = get_or_connect_db(&pp).await.expect("reconnect");
        let tbl = db2
            .open_table("wiki_chunks_v2")
            .execute()
            .await
            .expect("open overwritten table");
        assert_eq!(
            detect_vector_column_spec(&tbl).await.expect("spec"),
            Some((DataType::Float16, 32))
        );
        assert!(
            tbl.list_versions().await.expect("versions").len() >= 2,
            "Overwrite 应通过新 manifest 版本提交而非 drop 后重建"
        );
        let hits = do_vector_search_chunks(pp.clone(), basis_vec(32, 4, 1.0), 1)
            .await
            .expect("search f16");
        assert_eq!(hits[0].page_id, "new-f16");

        invalidate_db_conn(&pp).await;
        let _ = std::fs::remove_dir_all(&p);
    }

    #[tokio::test]
    async fn def_w2_049_vectorstore_ann_rejects_nan_inf_and_zero_norm_on_ingest_and_query() {
        let p = tmp_ann_project();
        let pp = p.to_string_lossy().to_string();

        // Ingest rejection: zero-norm, NaN, Inf chunks all rejected by make_batch_v2_f16
        for bad_emb in [
            vec![0.0_f32; 8],
            vec![f32::NAN, 1.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0],
            vec![f32::INFINITY, 1.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0],
            vec![f32::NEG_INFINITY, 1.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0],
        ] {
            let res = make_batch_v2_f16(
                make_schema_v2_f16(8),
                "bad-page",
                &[ChunkUpsertInput {
                    chunk_index: 0,
                    chunk_text: "bad".into(),
                    heading_path: "".into(),
                    embedding: bad_emb,
                }],
                8,
            );
            assert!(res.is_err(), "invalid embedding must fail closed on ingest");
        }

        // Seed a valid chunk table, then confirm invalid query embeddings fail closed
        crate::commands::vectorstore::do_vector_upsert_chunks(
            pp.clone(),
            "ok-page".into(),
            vec![ChunkUpsertInput {
                chunk_index: 0,
                chunk_text: "valid".into(),
                heading_path: "".into(),
                embedding: basis_vec(8, 0, 1.0),
            }],
        )
        .await
        .expect("valid upsert");

        let db = get_or_connect_db(&pp).await.expect("connect");
        let tbl = db.open_table("wiki_chunks_v2").execute().await.unwrap();
        for bad_query in [
            vec![0.0_f32; 8],
            vec![f32::NAN, 1.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0],
            vec![f32::INFINITY, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0],
        ] {
            assert!(
                execute_cosine_vector_search(&tbl, bad_query, 3)
                    .await
                    .is_err(),
                "invalid query embedding must fail closed"
            );
        }

        invalidate_db_conn(&pp).await;
        let _ = std::fs::remove_dir_all(&p);
    }

    #[tokio::test]
    async fn disc_001_stale_epoch_cannot_overwrite_db_conn_or_table_v2_after_invalidation() {
        let p = tmp_ann_project();
        let pp = p.to_string_lossy().to_string();
        let cache_key = canonical_cache_key(&pp);

        // 1) 初始化旧版 Float32(dim=16) 表并模拟在途连接/表探测捕获 epoch_before。
        let stale_db = get_or_connect_db(&pp).await.expect("initial connect");
        let f32_schema = make_schema_v2_f32(16);
        let init_batch = make_batch_v2_f32(
            f32_schema,
            "old-page",
            &[ChunkUpsertInput {
                chunk_index: 0,
                chunk_text: "old f32 row".into(),
                heading_path: "".into(),
                embedding: basis_vec(16, 0, 1.0),
            }],
            16,
        )
        .expect("f32 batch");
        let stale_table = stale_db
            .create_table("wiki_chunks_v2", vec![init_batch])
            .execute()
            .await
            .expect("create f32 table");
        let stale_cached_table = CachedTableV2 {
            table: stale_table,
            vector_spec: Some((DataType::Float32, 16)),
        };

        let epoch_before = db_conn_cache_epoch();

        // 2) 并发重建为 Float16(dim=32) 并触发 invalidate_db_conn -> 单调递增 epoch 并清空缓存。
        let rebuilt = rebuild_chunks_table_f16(
            &pp,
            &[(
                "new-page".to_string(),
                vec![ChunkUpsertInput {
                    chunk_index: 0,
                    chunk_text: "new f16 row".into(),
                    heading_path: "".into(),
                    embedding: basis_vec(32, 1, 1.0),
                }],
            )],
        )
        .await
        .expect("rebuild f16");
        assert_eq!(rebuilt, 1);
        invalidate_db_conn(&pp).await;
        let epoch_after_invalidation = db_conn_cache_epoch();
        assert!(
            epoch_after_invalidation > epoch_before,
            "invalidate_db_conn must monotonically advance DB_CONN_CACHE_EPOCH"
        );

        // 3) 过期 epoch 的在途连接回填不得把已清空的缓存重新填回。
        let _returned =
            commit_cached_db_conn_if_epoch(cache_key.clone(), stale_db.clone(), epoch_before).await;
        {
            let guard = DB_CONN_CACHE.read().await;
            assert!(
                !guard.entries.contains_key(&cache_key),
                "stale-epoch connect must not re-populate invalidated DB_CONN_CACHE entry"
            );
        }

        // 4) 新 epoch 正常打开并缓存 Float16(dim=32) 表句柄。
        let (_fresh_db, fresh_tbl) = get_cached_table_v2_with_db(&pp)
            .await
            .expect("fresh table open");
        assert_eq!(
            fresh_tbl.as_ref().and_then(|t| t.vector_spec.clone()),
            Some((DataType::Float16, 32))
        );

        // 5) 过期 epoch 的在途 table_v2 回填绝不可覆盖新 epoch 的 Float16(dim=32) 条目。
        assert!(
            !commit_cached_table_v2_if_epoch(&cache_key, &stale_cached_table, epoch_before).await,
            "stale-epoch table_v2 write must be rejected"
        );
        {
            let guard = DB_CONN_CACHE.read().await;
            let entry = guard
                .entries
                .get(&cache_key)
                .expect("fresh epoch entry remains cached");
            assert_eq!(
                entry.table_v2.as_ref().and_then(|t| t.vector_spec.clone()),
                Some((DataType::Float16, 32)),
                "newer epoch table_v2 metadata must remain intact"
            );
        }

        // 6) 无关项目的 invalidate 不得误伤当前项目的缓存回填。
        let other = tmp_ann_project();
        let other_pp = other.to_string_lossy().to_string();
        let fresh_epoch = db_conn_cache_epoch();
        invalidate_db_conn(&other_pp).await;
        let fresh_cached_table = fresh_tbl.expect("fresh cached table");
        assert!(
            commit_cached_table_v2_if_epoch(&cache_key, &fresh_cached_table, fresh_epoch).await,
            "unrelated project invalidation must not reject current project's valid epoch"
        );

        invalidate_db_conn(&pp).await;
        let _ = std::fs::remove_dir_all(&p);
        let _ = std::fs::remove_dir_all(&other);
    }
}
