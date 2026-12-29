// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

//! Canon v5 NULL `fts_text` 历史回填、Tantivy FTS 预建与 `canon_vectors` 实体语义召回（Phase 1C）。
//!
//! 职责：
//! 1. **迁移后/运维回填**：扫描 `canon_entities` / `canon_edges` / `canon_episodes` 中的
//!    `fts_text IS NULL` 行，按 F-13 安全投影重算 `fts_text`（绝不索引 `known_by` / `digest`），
//!    单行损坏隔离跳过（`skipped_rows`），并在写入前按目标表物理列序重排 `RecordBatch`
//!    （兼容历史 v4→v5 迁移表将 `fts_text` 追加在 `data` 末尾的列序）。
//! 2. **Tantivy FTS 预建索引**：为三张 Canon 表的 `fts_text` 列构建/刷新 `.replace(true)` FTS 索引，
//!    避免首次查询或无索引时的全表 `LIKE` 扫描退化。
//! 3. **`canon_vectors` 实体向量存储与召回**：以 L2 归一化 `Float16` + Cosine `IvfPq` 存取实体向量，
//!    并产出命名空间对齐（`entity::{id}`）的 [`RecallItem`] 供 `canon_search_impl` RRF 融合。

use std::collections::{HashMap, HashSet};
use std::sync::Arc;

use arrow_array::{
    Array, ArrayRef, BooleanArray, FixedSizeListArray, Float16Array, Float32Array, Int32Array,
    RecordBatch, StringArray,
};
use arrow_schema::{DataType, Field, Schema, SchemaRef};
use futures::TryStreamExt;
use half::f16;
use lancedb::index::scalar::FtsIndexBuilder;
use lancedb::index::Index;
use lancedb::query::{ExecutableQuery, QueryBase};
use lancedb::{Connection, DistanceType, Table};
use serde::{Deserialize, Serialize};

use crate::canon::search_scoring::{RecallItem, RecallSource};
use crate::canon::store::{rollback_table_to_version, CanonStore};
use crate::canon::store_state::{
    edges_batch, entities_batch_many, episodes_batch, shared_lancedb_dir, sql_str,
};
use crate::canon::types::{
    CanonEdge, CanonEntity, CanonEpisode, CANON_TABLE_EDGES, CANON_TABLE_ENTITIES,
    CANON_TABLE_EPISODES,
};
use crate::commands::vectorstore_ann::{
    detect_vector_column_spec, ensure_ivf_pq_index, get_or_connect_db, l2_normalize,
};
use crate::commands::vectorstore_lancedb::compact::maybe_auto_compact_table_non_fatal;
use crate::err_ctx::ResultCtxExt;

fn fmt_table_err(op: &str, table: &str, suffix: &str, err: &dyn std::fmt::Display) -> String {
    format!("{op} {table}{suffix}: {err}")
}

#[inline]
fn err_table<T, E: std::fmt::Display>(
    res: Result<T, E>,
    op: &str,
    table: &str,
    suffix: &str,
) -> Result<T, String> {
    res.map_err(|e| fmt_table_err(op, table, suffix, &e))
}

fn fmt_entity_err(entity_id: &str, suffix: &str, err: &dyn std::fmt::Display) -> String {
    format!("Canon vector '{entity_id}'{suffix}: {err}")
}

#[inline]
fn err_entity<T, E: std::fmt::Display>(
    res: Result<T, E>,
    entity_id: &str,
    suffix: &str,
) -> Result<T, String> {
    res.map_err(|e| fmt_entity_err(entity_id, suffix, &e))
}

/// Canon 实体向量表名（Float16 + Cosine + IvfPq）。
pub const CANON_TABLE_VECTORS: &str = "canon_vectors";

const BACKFILL_CHUNK_SIZE: usize = 200;

/// Canon 健康维护/回填结果报告。
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct CanonBackfillReport {
    pub entities_backfilled: usize,
    pub edges_backfilled: usize,
    pub episodes_backfilled: usize,
    pub skipped_rows: usize,
    pub fts_indices_built: usize,
    pub compacted: bool,
}

/// 待写入 `canon_vectors` 的实体向量行。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct CanonVectorRow {
    pub entity_id: String,
    pub entity_type: String,
    pub canonical_name: String,
    pub first_seen_chapter: i32,
    pub valid_at: Option<i32>,
    pub invalid_at: Option<i32>,
    pub archived: bool,
    pub vector: Vec<f32>,
}

#[derive(Debug, Clone, Copy)]
enum CanonTableKind {
    Entities,
    Edges,
    Episodes,
}

impl CanonTableKind {
    const ALL: [Self; 3] = [Self::Entities, Self::Edges, Self::Episodes];

    fn table_name(self) -> &'static str {
        match self {
            Self::Entities => CANON_TABLE_ENTITIES,
            Self::Edges => CANON_TABLE_EDGES,
            Self::Episodes => CANON_TABLE_EPISODES,
        }
    }
}

/// 将 `batch` 列按字段名重排以精确匹配 LanceDB 目标表的物理列序。
///
/// 历史 v4→v5 `add_columns` 迁移表会把 `fts_text` 放在 `data` 之后，而新建表
/// （`store_state.rs`）将 `fts_text` 放在 `data` 之前；直接 `table.add` 会因位置
/// 列序错位失败，必须先对齐到 `target_schema`。
pub(crate) fn align_batch_to_schema(
    batch: RecordBatch,
    target_schema: &Schema,
) -> Result<RecordBatch, String> {
    let src_schema = batch.schema();
    let mut cols = Vec::with_capacity(target_schema.fields().len());
    for field in target_schema.fields() {
        let idx = src_schema.index_of(field.name()).map_err(|_| {
            format!(
                "Cannot align batch: target column '{}' missing from generated batch",
                field.name()
            )
        })?;
        cols.push(batch.column(idx).clone());
    }
    RecordBatch::try_new(Arc::new(target_schema.clone()), cols).ctx("Align batch error")
}

fn read_id_and_data_rows(batches: &[RecordBatch]) -> Result<Vec<(String, String)>, String> {
    let mut out = Vec::new();
    let mut seen = HashSet::new();
    for b in batches {
        let id_arr = b
            .column_by_name("id")
            .and_then(|c| c.as_any().downcast_ref::<StringArray>())
            .ok_or("Missing or invalid 'id' column")?;
        let data_arr = b
            .column_by_name("data")
            .and_then(|c| c.as_any().downcast_ref::<StringArray>())
            .ok_or("Missing or invalid 'data' column")?;
        for i in 0..b.num_rows() {
            if id_arr.is_null(i) || data_arr.is_null(i) {
                continue;
            }
            let id = id_arr.value(i).to_string();
            let data = data_arr.value(i).to_string();
            if id.is_empty() || !seen.insert(id.clone()) {
                continue;
            }
            out.push((id, data));
        }
    }
    Ok(out)
}

#[derive(Clone)]
enum ParsedCanonRow {
    Entity(CanonEntity),
    Edge(CanonEdge),
    Episode(CanonEpisode),
}

impl ParsedCanonRow {
    fn parse(kind: CanonTableKind, json: &str) -> Result<Self, ()> {
        if json.trim().is_empty() {
            return Err(());
        }
        match kind {
            CanonTableKind::Entities => serde_json::from_str::<CanonEntity>(json)
                .map(Self::Entity)
                .map_err(|_| ()),
            CanonTableKind::Edges => serde_json::from_str::<CanonEdge>(json)
                .map(Self::Edge)
                .map_err(|_| ()),
            CanonTableKind::Episodes => serde_json::from_str::<CanonEpisode>(json)
                .map(Self::Episode)
                .map_err(|_| ()),
        }
    }

    fn id(&self) -> &str {
        match self {
            Self::Entity(e) => &e.id,
            Self::Edge(e) => &e.id,
            Self::Episode(e) => &e.id,
        }
    }
}

fn build_chunk_batches(
    kind: CanonTableKind,
    chunk: &[ParsedCanonRow],
    target_schema: &Schema,
) -> Result<Vec<RecordBatch>, String> {
    match kind {
        CanonTableKind::Entities => {
            let items: Vec<CanonEntity> = chunk
                .iter()
                .filter_map(|r| match r {
                    ParsedCanonRow::Entity(e) => Some(e.clone()),
                    _ => None,
                })
                .collect();
            let batch = entities_batch_many(&items)?;
            Ok(vec![align_batch_to_schema(batch, target_schema)?])
        }
        CanonTableKind::Edges => {
            let mut out = Vec::with_capacity(chunk.len());
            for row in chunk {
                if let ParsedCanonRow::Edge(e) = row {
                    out.push(align_batch_to_schema(edges_batch(e)?, target_schema)?);
                }
            }
            Ok(out)
        }
        CanonTableKind::Episodes => {
            let mut out = Vec::with_capacity(chunk.len());
            for row in chunk {
                if let ParsedCanonRow::Episode(e) = row {
                    out.push(align_batch_to_schema(episodes_batch(e)?, target_schema)?);
                }
            }
            Ok(out)
        }
    }
}

type BoxFut<'a, T> = std::pin::Pin<Box<dyn std::future::Future<Output = T> + Send + 'a>>;

trait CanonTableOps: Sync {
    fn schema(&self) -> BoxFut<'_, lancedb::Result<SchemaRef>>;
    fn version(&self) -> BoxFut<'_, lancedb::Result<u64>>;
    fn rollback_to_version<'a>(
        &'a self,
        version: u64,
        context: &'a str,
    ) -> BoxFut<'a, Result<(), String>>;
    fn query_null_fts(
        &self,
    ) -> BoxFut<'_, lancedb::Result<lancedb::arrow::SendableRecordBatchStream>>;
    fn delete_where<'a>(
        &'a self,
        predicate: &'a str,
    ) -> BoxFut<'a, lancedb::Result<lancedb::table::DeleteResult>>;
    fn add_batches(
        &self,
        batches: Vec<RecordBatch>,
    ) -> BoxFut<'_, lancedb::Result<lancedb::table::AddResult>>;
    fn count_all(&self) -> BoxFut<'_, lancedb::Result<usize>>;
    fn create_fts_index(&self) -> BoxFut<'_, lancedb::Result<()>>;
}

impl CanonTableOps for Table {
    fn schema(&self) -> BoxFut<'_, lancedb::Result<SchemaRef>> {
        Box::pin(self.schema())
    }

    fn version(&self) -> BoxFut<'_, lancedb::Result<u64>> {
        Box::pin(self.version())
    }

    fn rollback_to_version<'a>(
        &'a self,
        version: u64,
        context: &'a str,
    ) -> BoxFut<'a, Result<(), String>> {
        Box::pin(rollback_table_to_version(self, version, context))
    }

    fn query_null_fts(
        &self,
    ) -> BoxFut<'_, lancedb::Result<lancedb::arrow::SendableRecordBatchStream>> {
        let table = self.clone();
        Box::pin(async move { table.query().only_if("fts_text IS NULL").execute().await })
    }

    fn delete_where<'a>(
        &'a self,
        predicate: &'a str,
    ) -> BoxFut<'a, lancedb::Result<lancedb::table::DeleteResult>> {
        Box::pin(self.delete(predicate))
    }

    fn add_batches(
        &self,
        batches: Vec<RecordBatch>,
    ) -> BoxFut<'_, lancedb::Result<lancedb::table::AddResult>> {
        Box::pin(self.add(batches).execute())
    }

    fn count_all(&self) -> BoxFut<'_, lancedb::Result<usize>> {
        Box::pin(self.count_rows(None))
    }

    fn create_fts_index(&self) -> BoxFut<'_, lancedb::Result<()>> {
        Box::pin(
            self.create_index(&["fts_text"], Index::FTS(FtsIndexBuilder::default()))
                .replace(true)
                .execute(),
        )
    }
}

async fn with_table_rollback<T: CanonTableOps, Out, F>(
    table: &T,
    pre_version: u64,
    context: &str,
    op: F,
) -> Result<Out, String>
where
    F: std::future::Future<Output = Result<Out, String>>,
{
    match op.await {
        Ok(val) => Ok(val),
        Err(err) => match table.rollback_to_version(pre_version, context).await {
            Ok(()) => Err(err),
            Err(rb_err) => Err(format!("{err}; {rb_err}")),
        },
    }
}

async fn backfill_table_kind_with<T: CanonTableOps>(
    table_name: &str,
    table: &T,
    kind: CanonTableKind,
) -> Result<(usize, usize), String> {
    let target_schema = err_table(table.schema().await, "Schema", table_name, " error")?;
    if target_schema.field_with_name("fts_text").is_err() {
        return Ok((0, 0));
    }

    let batches: Vec<RecordBatch> = err_table(
        err_table(
            table.query_null_fts().await,
            "Query NULL fts_text on",
            table_name,
            "",
        )?
        .try_collect()
        .await,
        "Collect NULL fts_text on",
        table_name,
        "",
    )?;

    let raw_rows = read_id_and_data_rows(&batches)?;
    if raw_rows.is_empty() {
        return Ok((0, 0));
    }

    let mut parsed_rows = Vec::with_capacity(raw_rows.len());
    let mut skipped = 0usize;
    for (row_id, json) in raw_rows {
        match ParsedCanonRow::parse(kind, &json) {
            Ok(parsed) if parsed.id() == row_id => parsed_rows.push((row_id, parsed)),
            _ => skipped += 1,
        }
    }
    if parsed_rows.is_empty() {
        return Ok((0, skipped));
    }

    let mut prepared_chunks: Vec<(String, Vec<RecordBatch>, usize)> = Vec::new();
    for chunk in parsed_rows.chunks(BACKFILL_CHUNK_SIZE) {
        let rows_only: Vec<ParsedCanonRow> = chunk.iter().map(|(_, p)| p.clone()).collect();
        let aligned = build_chunk_batches(kind, &rows_only, target_schema.as_ref())?;
        if aligned.is_empty() {
            continue;
        }
        let id_list = chunk
            .iter()
            .map(|(id, _)| sql_str(id))
            .collect::<Vec<_>>()
            .join(", ");
        prepared_chunks.push((id_list, aligned, chunk.len()));
    }
    if prepared_chunks.is_empty() {
        return Ok((0, skipped));
    }

    let pre_version = err_table(
        table.version().await,
        "Version",
        table_name,
        " before backfill",
    )?;
    let backfilled = with_table_rollback(table, pre_version, "backfill_table_kind", async {
        let mut done = 0usize;
        for (id_list, aligned, chunk_len) in prepared_chunks {
            err_table(
                table.delete_where(&format!("id IN ({id_list})")).await,
                "Delete backfill chunk on",
                table_name,
                "",
            )?;
            err_table(
                table.add_batches(aligned).await,
                "Add backfill chunk on",
                table_name,
                "",
            )?;
            done += chunk_len;
        }
        Ok(done)
    })
    .await?;

    Ok((backfilled, skipped))
}

async fn backfill_table_kind(
    db: &Connection,
    existing_tables: &[String],
    kind: CanonTableKind,
) -> Result<(usize, usize), String> {
    let table_name = kind.table_name();
    if !existing_tables.iter().any(|t| t == table_name) {
        return Ok((0, 0));
    }
    let table = err_table(
        db.open_table(table_name).execute().await,
        "Open",
        table_name,
        " error",
    )?;
    backfill_table_kind_with(table_name, &table, kind).await
}

/// 扫描并回填 `canon_entities` / `canon_edges` / `canon_episodes` 中所有 `fts_text IS NULL` 行。
pub async fn backfill_null_fts_text(project_path: &str) -> Result<CanonBackfillReport, String> {
    let db = get_or_connect_db(project_path).await?;
    let tables = db
        .table_names()
        .execute()
        .await
        .ctx("List tables for canon backfill")?;

    let mut report = CanonBackfillReport::default();
    for kind in CanonTableKind::ALL {
        let (done, skipped) = backfill_table_kind(&db, &tables, kind).await?;
        match kind {
            CanonTableKind::Entities => report.entities_backfilled = done,
            CanonTableKind::Edges => report.edges_backfilled = done,
            CanonTableKind::Episodes => report.episodes_backfilled = done,
        }
        report.skipped_rows += skipped;
    }
    Ok(report)
}

async fn ensure_all_canon_fts_indices_with<'a, T, F>(
    existing_tables: &[String],
    mut open_table: F,
) -> Result<usize, String>
where
    T: CanonTableOps,
    F: FnMut(&'static str) -> BoxFut<'a, Result<T, String>>,
{
    let mut built = 0usize;
    for kind in CanonTableKind::ALL {
        let table_name = kind.table_name();
        if !existing_tables.iter().any(|t| t == table_name) {
            continue;
        }
        let table = open_table(table_name).await?;
        let schema = err_table(table.schema().await, "Schema", table_name, " for FTS index")?;
        if schema.field_with_name("fts_text").is_err() {
            continue;
        }
        let rows = err_table(
            table.count_all().await,
            "Count rows on",
            table_name,
            " for FTS index",
        )?;
        if rows == 0 {
            continue;
        }
        err_table(
            table.create_fts_index().await,
            "Create FTS index on",
            table_name,
            "",
        )?;
        built += 1;
    }
    Ok(built)
}

/// 为三张非空 Canon 表的 `fts_text` 列构建或刷新 Tantivy FTS 索引（`.replace(true)` 覆盖旧索引）。
pub async fn ensure_all_canon_fts_indices(project_path: &str) -> Result<usize, String> {
    let db = get_or_connect_db(project_path).await?;
    let tables = db
        .table_names()
        .execute()
        .await
        .ctx("List tables for canon FTS index")?;
    ensure_all_canon_fts_indices_with(&tables, |table_name| {
        let db = db.clone();
        Box::pin(async move {
            err_table(
                db.open_table(table_name).execute().await,
                "Open",
                table_name,
                " for FTS index",
            )
        })
    })
    .await
}

/// 在 `CanonStore::open` 执行迁移 lock 内调用，不重入 `CanonStore::open`，避免自锁。
pub(crate) async fn backfill_and_index_post_migrate(
    project_path: &str,
) -> Result<CanonBackfillReport, String> {
    let mut report = backfill_null_fts_text(project_path).await?;
    report.fts_indices_built = ensure_all_canon_fts_indices(project_path).await?;
    let _ = purge_archived_canon_vectors(project_path).await?;
    Ok(report)
}

/// Canon 全量健康维护：确保迁移 -> NULL `fts_text` 回填 -> 压缩裁剪版本 -> 重建 3 个 Tantivy FTS 索引 -> 清理归档向量。
pub async fn maintain_canon_health(project_path: &str) -> Result<CanonBackfillReport, String> {
    let store = CanonStore::open(project_path).await?;
    let mut report = backfill_null_fts_text(project_path).await?;
    store.compact_tables().await?;
    report.compacted = true;
    report.fts_indices_built = ensure_all_canon_fts_indices(project_path).await?;
    let _ = purge_archived_canon_vectors(project_path).await?;
    Ok(report)
}

fn canon_vectors_schema(dim: i32) -> SchemaRef {
    Arc::new(Schema::new(vec![
        Field::new("entity_id", DataType::Utf8, false),
        Field::new("entity_type", DataType::Utf8, false),
        Field::new("canonical_name", DataType::Utf8, false),
        Field::new("first_seen_chapter", DataType::Int32, false),
        Field::new("valid_at", DataType::Int32, true),
        Field::new("invalid_at", DataType::Int32, true),
        Field::new("archived", DataType::Boolean, true),
        Field::new(
            "vector",
            DataType::FixedSizeList(Arc::new(Field::new("item", DataType::Float16, true)), dim),
            false,
        ),
    ]))
}

fn canon_vectors_batch(rows: &[CanonVectorRow], dim: i32) -> Result<RecordBatch, String> {
    let mut ids = Vec::with_capacity(rows.len());
    let mut types = Vec::with_capacity(rows.len());
    let mut names = Vec::with_capacity(rows.len());
    let mut first_seen = Vec::with_capacity(rows.len());
    let mut valid_at = Vec::with_capacity(rows.len());
    let mut invalid_at = Vec::with_capacity(rows.len());
    let mut archived = Vec::with_capacity(rows.len());
    let mut flat_f16: Vec<f16> = Vec::with_capacity(rows.len() * dim as usize);

    for row in rows {
        if row.vector.len() as i32 != dim {
            return Err(format!(
                "Canon vector '{}' dim {} does not match batch dim {}",
                row.entity_id,
                row.vector.len(),
                dim
            ));
        }
        ids.push(row.entity_id.as_str());
        types.push(row.entity_type.as_str());
        names.push(row.canonical_name.as_str());
        first_seen.push(row.first_seen_chapter);
        valid_at.push(row.valid_at);
        invalid_at.push(row.invalid_at);
        archived.push(Some(row.archived));
        let norm = err_entity(l2_normalize(&row.vector), &row.entity_id, " is invalid")?;
        flat_f16.extend(norm.into_iter().map(f16::from_f32));
    }

    let values = Float16Array::from(flat_f16);
    let vector_arr: ArrayRef = Arc::new(FixedSizeListArray::new(
        Arc::new(Field::new("item", DataType::Float16, true)),
        dim,
        Arc::new(values),
        None,
    ));

    RecordBatch::try_new(
        canon_vectors_schema(dim),
        vec![
            Arc::new(StringArray::from(ids)),
            Arc::new(StringArray::from(types)),
            Arc::new(StringArray::from(names)),
            Arc::new(Int32Array::from(first_seen)),
            Arc::new(Int32Array::from(valid_at)),
            Arc::new(Int32Array::from(invalid_at)),
            Arc::new(BooleanArray::from(archived)),
            vector_arr,
        ],
    )
    .ctx("Canon vectors batch error")
}

async fn create_canon_vectors_table(
    db: &Connection,
    batches: Vec<RecordBatch>,
) -> Result<Table, String> {
    err_table(
        db.create_table(CANON_TABLE_VECTORS, batches)
            .execute()
            .await,
        "Create",
        CANON_TABLE_VECTORS,
        "",
    )
}

fn canon_distance_to_score(raw_dist: f32) -> Option<f64> {
    if !raw_dist.is_finite() {
        return None;
    }
    let score = 1.0 / (1.0 + (raw_dist.max(0.0) as f64));
    score.is_finite().then_some(score)
}

pub(crate) fn is_valid_canon_embedding(vec: &[f32]) -> bool {
    if vec.is_empty() || !vec.iter().all(|x| x.is_finite()) {
        return false;
    }
    let norm_sq: f64 = vec.iter().map(|&x| (x as f64) * (x as f64)).sum();
    norm_sq.is_finite() && norm_sq > 0.0
}

#[derive(Clone)]
enum PartitionVectorOp {
    Upsert(CanonVectorRow),
    Delete,
    NoOp,
}

/// 按 `entity.id` 分流向量更新与归档删除（严格 last-write-wins + 首遇稳定序）：
/// - `archived = true` → 撤销同 ID 先前写入并进入待删列表；
/// - `archived = false` 且带有效 embedding → 覆盖/取消先前待删记录并生成写入行；
/// - `archived = false` 且无有效 embedding → 取消先前待删记录（NoOp），保留同批已有有效向量。
pub(crate) fn partition_canon_vector_updates(
    entities: &mut [CanonEntity],
) -> (Vec<CanonVectorRow>, Vec<String>) {
    let mut order: Vec<String> = Vec::new();
    let mut by_id: HashMap<String, PartitionVectorOp> = HashMap::new();

    for ent in entities.iter_mut() {
        let maybe_vec = ent.embedding.take();
        if !by_id.contains_key(&ent.id) {
            order.push(ent.id.clone());
        }
        if ent.archived {
            by_id.insert(ent.id.clone(), PartitionVectorOp::Delete);
            continue;
        }
        match maybe_vec {
            Some(vec) if is_valid_canon_embedding(&vec) => {
                by_id.insert(
                    ent.id.clone(),
                    PartitionVectorOp::Upsert(CanonVectorRow {
                        entity_id: ent.id.clone(),
                        entity_type: ent.entity_type.clone(),
                        canonical_name: ent.canonical_name.clone(),
                        first_seen_chapter: ent.first_seen_chapter,
                        valid_at: ent.valid_at,
                        invalid_at: ent.invalid_at,
                        archived: false,
                        vector: vec,
                    }),
                );
            }
            Some(_) => {
                log::warn!(
                    "[canon] skipping empty/non-finite/zero-norm embedding for entity '{}'",
                    ent.id
                );
                if !matches!(by_id.get(&ent.id), Some(PartitionVectorOp::Upsert(_))) {
                    by_id.insert(ent.id.clone(), PartitionVectorOp::NoOp);
                }
            }
            None => {
                if !matches!(by_id.get(&ent.id), Some(PartitionVectorOp::Upsert(_))) {
                    by_id.insert(ent.id.clone(), PartitionVectorOp::NoOp);
                }
            }
        }
    }

    let mut rows = Vec::new();
    let mut delete_ids = Vec::new();
    for id in order {
        match by_id.remove(&id) {
            Some(PartitionVectorOp::Upsert(row)) => rows.push(row),
            Some(PartitionVectorOp::Delete) => delete_ids.push(id),
            Some(PartitionVectorOp::NoOp) | None => {}
        }
    }
    (rows, delete_ids)
}

/// 按 `entity_ids` 从 `canon_vectors` 分批物理删除向量行（仅走 `get_or_connect_db`，严禁 `CanonStore::open`）。
pub async fn delete_canon_vectors(
    project_path: &str,
    entity_ids: &[String],
) -> Result<usize, String> {
    let mut seen = HashSet::new();
    let mut unique_ids = Vec::new();
    for id in entity_ids {
        if !id.trim().is_empty() && seen.insert(id.clone()) {
            unique_ids.push(id.clone());
        }
    }
    if unique_ids.is_empty() {
        return Ok(0);
    }

    let db = get_or_connect_db(project_path).await?;
    let tables = err_table(
        db.table_names().execute().await,
        "List tables for",
        CANON_TABLE_VECTORS,
        "",
    )?;
    if !tables.iter().any(|t| t == CANON_TABLE_VECTORS) {
        return Ok(0);
    }

    let table = err_table(
        db.open_table(CANON_TABLE_VECTORS).execute().await,
        "Open",
        CANON_TABLE_VECTORS,
        "",
    )?;
    let before = err_table(
        table.count_rows(None).await,
        "Count",
        CANON_TABLE_VECTORS,
        " before delete",
    )?;
    if before == 0 {
        return Ok(0);
    }

    for chunk in unique_ids.chunks(BACKFILL_CHUNK_SIZE) {
        let id_list = chunk
            .iter()
            .map(|id| sql_str(id))
            .collect::<Vec<_>>()
            .join(", ");
        err_table(
            table.delete(&format!("entity_id IN ({id_list})")).await,
            "Delete",
            CANON_TABLE_VECTORS,
            "",
        )?;
    }

    let after = err_table(
        table.count_rows(None).await,
        "Count",
        CANON_TABLE_VECTORS,
        " after delete",
    )?;
    let _ = maybe_auto_compact_table_non_fatal(
        &shared_lancedb_dir(std::path::Path::new(project_path)),
        CANON_TABLE_VECTORS,
        &table,
    )
    .await;
    Ok(before.saturating_sub(after))
}

async fn collect_archived_entity_ids(
    db: &Connection,
    tables: &[String],
) -> Result<Vec<String>, String> {
    if !tables.iter().any(|t| t == CANON_TABLE_ENTITIES) {
        return Ok(Vec::new());
    }
    let ent_table = err_table(
        db.open_table(CANON_TABLE_ENTITIES).execute().await,
        "Open",
        CANON_TABLE_ENTITIES,
        " for archived purge",
    )?;
    let ent_schema = err_table(
        ent_table.schema().await,
        "Schema",
        CANON_TABLE_ENTITIES,
        " for archived purge",
    )?;
    if ent_schema.field_with_name("archived").is_err() {
        return Ok(Vec::new());
    }
    let batches: Vec<RecordBatch> = err_table(
        err_table(
            ent_table.query().only_if("archived = true").execute().await,
            "Query archived",
            CANON_TABLE_ENTITIES,
            "",
        )?
        .try_collect()
        .await,
        "Collect archived",
        CANON_TABLE_ENTITIES,
        "",
    )?;

    let mut seen = HashSet::new();
    let mut ids = Vec::new();
    for batch in &batches {
        let Some(id_arr) = batch
            .column_by_name("id")
            .and_then(|c| c.as_any().downcast_ref::<StringArray>())
        else {
            continue;
        };
        for i in 0..batch.num_rows() {
            if id_arr.is_null(i) {
                continue;
            }
            let id = id_arr.value(i);
            if !id.trim().is_empty() && seen.insert(id.to_string()) {
                ids.push(id.to_string());
            }
        }
    }
    Ok(ids)
}

/// 物理清理所有归档实体的残留向量（双表清理：`canon_vectors.archived = true` 及 `canon_entities.archived = true` 匹配行）。
/// 仅通过 `get_or_connect_db` 连接（严禁 `CanonStore::open`），表不存在或为空时返回 `Ok(0)`。
pub async fn purge_archived_canon_vectors(project_path: &str) -> Result<usize, String> {
    let db = get_or_connect_db(project_path).await?;
    let tables = err_table(
        db.table_names().execute().await,
        "List tables for",
        CANON_TABLE_VECTORS,
        "",
    )?;
    if !tables.iter().any(|t| t == CANON_TABLE_VECTORS) {
        return Ok(0);
    }

    let vec_table = err_table(
        db.open_table(CANON_TABLE_VECTORS).execute().await,
        "Open",
        CANON_TABLE_VECTORS,
        "",
    )?;
    let before = err_table(
        vec_table.count_rows(None).await,
        "Count",
        CANON_TABLE_VECTORS,
        " before purge",
    )?;
    if before == 0 {
        return Ok(0);
    }

    let vec_schema = err_table(
        vec_table.schema().await,
        "Schema",
        CANON_TABLE_VECTORS,
        " for purge",
    )?;
    if vec_schema.field_with_name("archived").is_ok() {
        err_table(
            vec_table.delete("archived = true").await,
            "Delete archived rows in",
            CANON_TABLE_VECTORS,
            "",
        )?;
    }

    let archived_entity_ids = collect_archived_entity_ids(&db, &tables).await?;
    for chunk in archived_entity_ids.chunks(BACKFILL_CHUNK_SIZE) {
        let id_list = chunk
            .iter()
            .map(|id| sql_str(id))
            .collect::<Vec<_>>()
            .join(", ");
        err_table(
            vec_table.delete(&format!("entity_id IN ({id_list})")).await,
            "Delete archived entity vectors in",
            CANON_TABLE_VECTORS,
            "",
        )?;
    }

    let after = err_table(
        vec_table.count_rows(None).await,
        "Count",
        CANON_TABLE_VECTORS,
        " after purge",
    )?;
    let _ = maybe_auto_compact_table_non_fatal(
        &shared_lancedb_dir(std::path::Path::new(project_path)),
        CANON_TABLE_VECTORS,
        &vec_table,
    )
    .await;
    Ok(before.saturating_sub(after))
}

async fn upsert_existing_canon_vectors_with_rollback(
    tbl: &Table,
    rows: &[CanonVectorRow],
    batches: Vec<RecordBatch>,
) -> Result<(), String> {
    let pre_version = err_table(
        tbl.version().await,
        "Version",
        CANON_TABLE_VECTORS,
        " before upsert",
    )?;
    with_table_rollback(tbl, pre_version, "upsert_canon_vectors", async {
        for chunk in rows.chunks(BACKFILL_CHUNK_SIZE) {
            let id_list = chunk
                .iter()
                .map(|r| sql_str(&r.entity_id))
                .collect::<Vec<_>>()
                .join(", ");
            err_table(
                tbl.delete(&format!("entity_id IN ({id_list})")).await,
                "Delete existing",
                CANON_TABLE_VECTORS,
                "",
            )?;
        }
        err_table(
            tbl.add(batches).execute().await,
            "Add",
            CANON_TABLE_VECTORS,
            "",
        )?;
        Ok(())
    })
    .await
}

/// 批量写入/更新实体向量（`Float16` + L2 归一化；达到 256 行时构建 Cosine `IvfPq` 索引）。
pub async fn upsert_canon_vectors(
    project_path: &str,
    rows: &[CanonVectorRow],
) -> Result<usize, String> {
    if rows.is_empty() {
        return Ok(0);
    }
    let dim = rows[0].vector.len() as i32;
    if dim <= 0 {
        return Err("Canon vector row #0 has empty vector".to_string());
    }

    let mut batches = Vec::new();
    for chunk in rows.chunks(BACKFILL_CHUNK_SIZE) {
        batches.push(canon_vectors_batch(chunk, dim)?);
    }
    let db = get_or_connect_db(project_path).await?;
    let tables = err_table(
        db.table_names().execute().await,
        "List tables for",
        CANON_TABLE_VECTORS,
        "",
    )?;
    let exists = tables.iter().any(|t| t == CANON_TABLE_VECTORS);

    let table = if exists {
        let tbl = err_table(
            db.open_table(CANON_TABLE_VECTORS).execute().await,
            "Open",
            CANON_TABLE_VECTORS,
            "",
        )?;
        let spec = detect_vector_column_spec(&tbl).await?;
        if spec == Some((DataType::Float16, dim)) {
            upsert_existing_canon_vectors_with_rollback(&tbl, rows, batches).await?;
            tbl
        } else {
            return Err(format!(
                "Canon vector table '{CANON_TABLE_VECTORS}' schema mismatch (existing: {spec:?}, incoming: Float16[{dim}]); refusing destructive drop during incremental upsert — run a full vector rebuild"
            ));
        }
    } else {
        create_canon_vectors_table(&db, batches).await?
    };

    let _ = ensure_ivf_pq_index(&table).await?;
    // 延迟至全部回滚保护写操作与索引维护完成后再执行非致命自动压实，防止提前裁剪 pre_version。
    let _ = maybe_auto_compact_table_non_fatal(
        &shared_lancedb_dir(std::path::Path::new(project_path)),
        CANON_TABLE_VECTORS,
        &table,
    )
    .await;
    Ok(rows.len())
}

/// 从 `canon_vectors` 召回实体语义候选（表缺失时返回空列表；维度不匹配或损坏向量列时 fail-closed 返回 Err 以触发降级并阻止缓存投毒）。
pub(crate) async fn recall_canon_vectors(
    project_path: &str,
    query_embedding: &[f32],
    entity_type_filter: Option<&str>,
    chapter_max: Option<i32>,
    limit: usize,
) -> Result<Vec<RecallItem>, String> {
    if query_embedding.is_empty() || limit == 0 {
        return Ok(Vec::new());
    }
    if let Some(et) = entity_type_filter {
        if et.eq_ignore_ascii_case("episode") || et.eq_ignore_ascii_case("edge") {
            return Ok(Vec::new());
        }
    }
    let normalized = l2_normalize(query_embedding)?;

    let db = get_or_connect_db(project_path).await?;
    let tables = err_table(
        db.table_names().execute().await,
        "List tables for",
        CANON_TABLE_VECTORS,
        "",
    )?;
    if !tables.iter().any(|t| t == CANON_TABLE_VECTORS) {
        return Ok(Vec::new());
    }

    let table = err_table(
        db.open_table(CANON_TABLE_VECTORS).execute().await,
        "Open",
        CANON_TABLE_VECTORS,
        "",
    )?;
    match detect_vector_column_spec(&table).await? {
        Some((_, table_dim)) if table_dim == query_embedding.len() as i32 => {}
        Some((dtype, table_dim)) => {
            return Err(format!(
                "Canon query embedding dim {} does not match {CANON_TABLE_VECTORS} schema ({dtype:?}[{table_dim}])",
                query_embedding.len()
            ));
        }
        None => {
            return Err(format!(
                "{CANON_TABLE_VECTORS} is missing a valid FixedSizeList vector column"
            ));
        }
    }

    let mut clauses = vec!["(archived = false OR archived IS NULL)".to_string()];
    if let Some(ch_max) = chapter_max {
        clauses.push(format!("first_seen_chapter <= {ch_max}"));
    }
    let filter_sql = clauses.join(" AND ");
    let specific_type = entity_type_filter.filter(|et| !et.eq_ignore_ascii_case("entity"));
    let fetch_limit = if specific_type.is_some() {
        limit.saturating_mul(3).max(limit)
    } else {
        limit
    };

    let batches: Vec<RecordBatch> = table
        .vector_search(normalized)
        .ctx("Canon vector search init")?
        .distance_type(DistanceType::Cosine)
        .only_if(filter_sql)
        .limit(fetch_limit)
        .execute()
        .await
        .ctx("Canon vector search exec")?
        .try_collect()
        .await
        .ctx("Canon vector search collect")?;

    extract_recall_items(&batches, specific_type, limit)
}

fn extract_recall_items(
    batches: &[RecordBatch],
    specific_type: Option<&str>,
    limit: usize,
) -> Result<Vec<RecallItem>, String> {
    let mut out = Vec::new();
    for batch in batches {
        let entity_ids = batch
            .column_by_name("entity_id")
            .and_then(|c| c.as_any().downcast_ref::<StringArray>())
            .ok_or("Missing canon_vectors.entity_id")?;
        let entity_types = batch
            .column_by_name("entity_type")
            .and_then(|c| c.as_any().downcast_ref::<StringArray>())
            .ok_or("Missing canon_vectors.entity_type")?;
        let first_seen = batch
            .column_by_name("first_seen_chapter")
            .and_then(|c| c.as_any().downcast_ref::<Int32Array>())
            .ok_or("Missing canon_vectors.first_seen_chapter")?;
        let valid_at = batch
            .column_by_name("valid_at")
            .and_then(|c| c.as_any().downcast_ref::<Int32Array>());
        let distances = batch
            .column_by_name("_distance")
            .and_then(|c| c.as_any().downcast_ref::<Float32Array>())
            .ok_or("Missing canon_vectors._distance")?;

        for i in 0..batch.num_rows() {
            if let Some(et) = specific_type {
                if !entity_types.value(i).eq_ignore_ascii_case(et) {
                    continue;
                }
            }
            if distances.is_null(i) {
                log::warn!(
                    "[canon_vectors] skipping entity '{}' with NULL _distance",
                    entity_ids.value(i)
                );
                continue;
            }
            let raw_dist = distances.value(i);
            let Some(raw_score) = canon_distance_to_score(raw_dist) else {
                log::warn!(
                    "[canon_vectors] skipping entity '{}' with non-finite _distance ({})",
                    entity_ids.value(i),
                    raw_dist
                );
                continue;
            };
            let ref_chapter = valid_at
                .filter(|col| !col.is_null(i))
                .map(|col| col.value(i))
                .unwrap_or_else(|| first_seen.value(i));
            let rank = out.len();
            out.push(RecallItem::new(
                format!("entity::{}", entity_ids.value(i)),
                RecallSource::Vector,
                rank,
                raw_score,
                Some(ref_chapter),
            ));
            if out.len() >= limit {
                return Ok(out);
            }
        }
    }
    Ok(out)
}

#[cfg(test)]
#[path = "backfill_tests.rs"]
mod backfill_tests;

#[cfg(test)]
#[path = "backfill_w3c2_tests.rs"]
mod w3c2_tests;

#[cfg(test)]
#[path = "backfill_w3c3_tests.rs"]
mod w3c3_tests;

#[cfg(test)]
#[path = "backfill_w3c6_tests.rs"]
mod w3c6_tests;

#[cfg(test)]
#[path = "backfill_w3c7_tests.rs"]
mod w3c7_tests;
