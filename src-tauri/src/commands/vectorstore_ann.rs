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
use std::time::Duration;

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

use crate::err_ctx::ResultCtxExt;

use super::vectorstore::ChunkUpsertInput;

/// Minimum rows required before training an 8-bit IVF-PQ vector index.
pub const IVF_PQ_MIN_ROWS: usize = 256;

/// Maximum cached per-project LanceDB connections retained before LRU eviction.
pub const MAX_DB_CONN_CACHE_ENTRIES: usize = 32;

static DB_CONN_CACHE_SEQ: AtomicU64 = AtomicU64::new(0);
static DB_CONN_CACHE_EPOCH: AtomicU64 = AtomicU64::new(0);
static PROJECT_WRITE_LOCKS: LazyLock<
    std::sync::Mutex<HashMap<String, Arc<tokio::sync::Mutex<()>>>>,
> = LazyLock::new(|| std::sync::Mutex::new(HashMap::new()));

/// 每项目向量库串行写锁（RS-03 / Issue #192.2）：保护 `do_vector_upsert_chunks`、
/// `do_vector_delete_page`、`rebuild_chunks_table_f16` 与压实路径
/// `compact_chunks_unchecked` 免受并发 delete+add / Overwrite / Prune 竞争；
/// 锁键经 `canonical_cache_key` 规范化，统一消除大小写与符号链接分裂。
pub(crate) fn project_write_lock(project_path: &str) -> Arc<tokio::sync::Mutex<()>> {
    let key = canonical_cache_key(project_path);
    let mut map = crate::err_ctx::lock_recover(&PROJECT_WRITE_LOCKS);
    if map.len() >= 128 && !map.contains_key(&key) {
        map.retain(|_, lock| Arc::strong_count(lock) > 1);
    }
    Arc::clone(
        map.entry(key)
            .or_insert_with(|| Arc::new(tokio::sync::Mutex::new(()))),
    )
}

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

fn select_lru_victim(items: &[(&str, u64)]) -> Option<String> {
    items
        .iter()
        .min_by(|(ka, sa), (kb, sb)| sa.cmp(sb).then_with(|| ka.cmp(kb)))
        .map(|(k, _)| (*k).to_string())
}

fn evict_lru_if_full(
    map: &mut HashMap<String, CachedConnection>,
    max_entries: usize,
    incoming_key: &str,
) -> Option<String> {
    if map.contains_key(incoming_key) || map.len() < max_entries {
        return None;
    }
    let snapshot: Vec<(&str, u64)> = map
        .iter()
        .map(|(k, v)| (k.as_str(), v.last_used.load(Ordering::Relaxed)))
        .collect();
    let victim = select_lru_victim(&snapshot)?;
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
    crate::local_index_store::resolve_lancedb_dir(project_root)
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

fn canonicalize_path_with_fallback(raw: &str) -> PathBuf {
    let trimmed = raw.trim();
    let stripped_input = strip_verbatim_prefix(trimmed);
    let lexical = lexical_normalize_path(Path::new(&stripped_input));
    if let Ok(canon) = std::fs::canonicalize(trimmed).or_else(|_| std::fs::canonicalize(&lexical)) {
        let stripped = strip_verbatim_prefix(&canon.to_string_lossy());
        return lexical_normalize_path(Path::new(&stripped));
    }
    // 目标路径尚不存在时，沿祖先向上寻找最深存在目录并规范化（消除 symlink / Windows 大小写差异），
    // 再拼回尚未创建的相对后缀。
    let mut tail: Vec<std::ffi::OsString> = Vec::new();
    let mut cursor = lexical.as_path();
    while let Some(name) = cursor.file_name() {
        let Some(parent) = cursor.parent() else {
            break;
        };
        tail.push(name.to_os_string());
        cursor = parent;
        if cursor.as_os_str().is_empty() {
            break;
        }
        if let Ok(canon_parent) = std::fs::canonicalize(cursor) {
            let stripped = strip_verbatim_prefix(&canon_parent.to_string_lossy());
            let mut merged = lexical_normalize_path(Path::new(&stripped));
            for seg in tail.into_iter().rev() {
                merged.push(seg);
            }
            return lexical_normalize_path(&merged);
        }
    }
    lexical
}

pub(crate) fn canonical_cache_key(project_path: &str) -> String {
    let resolved = canonicalize_path_with_fallback(project_path);
    format_cache_key(&resolved)
}

/// 将任意目录路径（如已解析的 `lancedb_dir`）规范化为统一的锁/防重入键：
/// 优先 `std::fs::canonicalize`（含祖先回退），剥离 `\\?\` 前缀、统一 `/`、Windows 小写化。
pub(crate) fn canonical_dir_key(dir: &Path) -> String {
    let resolved = canonicalize_path_with_fallback(&dir.to_string_lossy());
    let key = resolved.to_string_lossy().replace('\\', "/");
    #[cfg(windows)]
    {
        key.to_lowercase()
    }
    #[cfg(not(windows))]
    {
        key
    }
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
        crate::panic_guard::run_guarded_blocking("assert_vectorstore_scope", move || {
            crate::fs_scope::assert_path(Path::new(&owned), access)
        })
        .await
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
    evict_lru_if_full(&mut guard.entries, MAX_DB_CONN_CACHE_ENTRIES, &cache_key);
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
        .ctx("DB connect error")?;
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
    let tables = db.table_names().execute().await.ctx("List tables error")?;
    if !tables.contains(&super::vectorstore::TABLE_V2.to_string()) {
        return Ok((db, None));
    }
    let table = db
        .open_table(super::vectorstore::TABLE_V2)
        .execute()
        .await
        .ctx("Open table error")?;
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
        let normalized = l2_normalize(&c.embedding).ctx_fmt(format_args!(
            "Chunk #{} on page '{}' has invalid embedding",
            c.chunk_index, page_id
        ))?;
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
    RecordBatch::try_new(schema, cols).ctx("Batch error")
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
    RecordBatch::try_new(schema, cols).ctx("Batch error")
}

/// Inspect a Lance table's `"vector"` column element type and fixed dimension.
pub async fn detect_vector_column_spec(table: &Table) -> Result<Option<(DataType, i32)>, String> {
    let schema = table.schema().await.ctx("Schema error")?;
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
        .ctx("Search error")?
        .distance_type(DistanceType::Cosine)
        .limit(top_k)
        .execute()
        .await
        .ctx("Execute search error")?;
    stream.try_collect().await.ctx("Collect error")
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
        .ctx("Count rows for ANN index")?;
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
        .ctx("Build IvfPq index error")?;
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

    // RS-03 / Issue #192.2: 先等待进行中的后台压实释放标志，再获取项目写锁，
    // 避免与 `compact_chunks_unchecked`（持标志后等写锁）形成锁序互等死锁。
    let _ = super::vectorstore_lancedb::wait_for_chunk_compaction_idle(
        project_path,
        Duration::from_secs(5),
    )
    .await;
    let write_lock = project_write_lock(project_path);
    let write_guard = write_lock.lock().await;

    // 使用 LanceDB 原生 `CreateTableMode::Overwrite`（先写新数据分片再原子提交新 manifest），
    // 消除先 `drop_table` 再 `create_table` 的破坏性非原子窗口；若写入失败，旧表版本保持完整。
    let db = get_or_connect_db(project_path).await?;
    db.create_table("wiki_chunks_v2", batches)
        .mode(CreateTableMode::Overwrite)
        .execute()
        .await
        .ctx("Overwrite Float16 wiki_chunks_v2 (old table preserved)")?;
    invalidate_db_conn(project_path).await;
    drop(write_guard);
    let _ = super::vectorstore_lancedb::compact_chunks(project_path).await?;
    Ok(flat_rows.len())
}

#[cfg(test)]
#[path = "vectorstore_ann_tests.rs"]
mod tests;

#[cfg(test)]
#[path = "vectorstore_ann_w3c6_tests.rs"]
mod w3c6_tests;
