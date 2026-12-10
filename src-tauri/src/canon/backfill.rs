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
use crate::canon::store::CanonStore;
use crate::canon::store_state::{edges_batch, entities_batch_many, episodes_batch, sql_str};
use crate::canon::types::{
    CanonEdge, CanonEntity, CanonEpisode, CANON_TABLE_EDGES, CANON_TABLE_ENTITIES,
    CANON_TABLE_EPISODES,
};
use crate::commands::vectorstore_ann::{
    detect_vector_column_spec, ensure_ivf_pq_index, get_or_connect_db, l2_normalize,
};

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
    RecordBatch::try_new(Arc::new(target_schema.clone()), cols)
        .map_err(|e| format!("Align batch error: {e}"))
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

async fn backfill_table_kind(
    db: &Connection,
    existing_tables: &[String],
    kind: CanonTableKind,
) -> Result<(usize, usize), String> {
    let table_name = kind.table_name();
    if !existing_tables.iter().any(|t| t == table_name) {
        return Ok((0, 0));
    }

    let table = db
        .open_table(table_name)
        .execute()
        .await
        .map_err(|e| format!("Open {table_name} error: {e}"))?;
    let target_schema = table
        .schema()
        .await
        .map_err(|e| format!("Schema {table_name} error: {e}"))?;
    if target_schema.field_with_name("fts_text").is_err() {
        return Ok((0, 0));
    }

    let batches: Vec<RecordBatch> = table
        .query()
        .only_if("fts_text IS NULL")
        .execute()
        .await
        .map_err(|e| format!("Query NULL fts_text on {table_name}: {e}"))?
        .try_collect()
        .await
        .map_err(|e| format!("Collect NULL fts_text on {table_name}: {e}"))?;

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

    let mut backfilled = 0usize;
    for chunk in parsed_rows.chunks(BACKFILL_CHUNK_SIZE) {
        let rows_only: Vec<ParsedCanonRow> = chunk
            .iter()
            .map(|(_, parsed)| match parsed {
                ParsedCanonRow::Entity(e) => ParsedCanonRow::Entity(e.clone()),
                ParsedCanonRow::Edge(e) => ParsedCanonRow::Edge(e.clone()),
                ParsedCanonRow::Episode(e) => ParsedCanonRow::Episode(e.clone()),
            })
            .collect();
        let aligned = build_chunk_batches(kind, &rows_only, target_schema.as_ref())?;
        if aligned.is_empty() {
            continue;
        }
        let id_list = chunk
            .iter()
            .map(|(id, _)| sql_str(id))
            .collect::<Vec<_>>()
            .join(", ");
        table
            .delete(&format!("id IN ({id_list})"))
            .await
            .map_err(|e| format!("Delete backfill chunk on {table_name}: {e}"))?;
        table
            .add(aligned)
            .execute()
            .await
            .map_err(|e| format!("Add backfill chunk on {table_name}: {e}"))?;
        backfilled += chunk.len();
    }

    Ok((backfilled, skipped))
}

/// 扫描并回填 `canon_entities` / `canon_edges` / `canon_episodes` 中所有 `fts_text IS NULL` 行。
pub async fn backfill_null_fts_text(project_path: &str) -> Result<CanonBackfillReport, String> {
    let db = get_or_connect_db(project_path).await?;
    let tables = db
        .table_names()
        .execute()
        .await
        .map_err(|e| format!("List tables for canon backfill: {e}"))?;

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

/// 为三张非空 Canon 表的 `fts_text` 列构建或刷新 Tantivy FTS 索引（`.replace(true)` 覆盖旧索引）。
pub async fn ensure_all_canon_fts_indices(project_path: &str) -> Result<usize, String> {
    let db = get_or_connect_db(project_path).await?;
    let tables = db
        .table_names()
        .execute()
        .await
        .map_err(|e| format!("List tables for canon FTS index: {e}"))?;

    let mut built = 0usize;
    for kind in CanonTableKind::ALL {
        let table_name = kind.table_name();
        if !tables.iter().any(|t| t == table_name) {
            continue;
        }
        let table = db
            .open_table(table_name)
            .execute()
            .await
            .map_err(|e| format!("Open {table_name} for FTS index: {e}"))?;
        let schema = table
            .schema()
            .await
            .map_err(|e| format!("Schema {table_name} for FTS index: {e}"))?;
        if schema.field_with_name("fts_text").is_err() {
            continue;
        }
        let rows = table
            .count_rows(None)
            .await
            .map_err(|e| format!("Count rows on {table_name} for FTS index: {e}"))?;
        if rows == 0 {
            continue;
        }
        table
            .create_index(&["fts_text"], Index::FTS(FtsIndexBuilder::default()))
            .replace(true)
            .execute()
            .await
            .map_err(|e| format!("Create FTS index on {table_name}: {e}"))?;
        built += 1;
    }
    Ok(built)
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
        let norm = l2_normalize(&row.vector)
            .map_err(|e| format!("Canon vector '{}' is invalid: {e}", row.entity_id))?;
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
    .map_err(|e| format!("Canon vectors batch error: {e}"))
}

async fn create_canon_vectors_table(
    db: &Connection,
    batches: Vec<RecordBatch>,
) -> Result<Table, String> {
    db.create_table(CANON_TABLE_VECTORS, batches)
        .execute()
        .await
        .map_err(|e| format!("Create {CANON_TABLE_VECTORS}: {e}"))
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
    let tables = db
        .table_names()
        .execute()
        .await
        .map_err(|e| format!("List tables for {CANON_TABLE_VECTORS}: {e}"))?;
    if !tables.iter().any(|t| t == CANON_TABLE_VECTORS) {
        return Ok(0);
    }

    let table = db
        .open_table(CANON_TABLE_VECTORS)
        .execute()
        .await
        .map_err(|e| format!("Open {CANON_TABLE_VECTORS}: {e}"))?;
    let before = table
        .count_rows(None)
        .await
        .map_err(|e| format!("Count {CANON_TABLE_VECTORS} before delete: {e}"))?;
    if before == 0 {
        return Ok(0);
    }

    for chunk in unique_ids.chunks(BACKFILL_CHUNK_SIZE) {
        let id_list = chunk
            .iter()
            .map(|id| sql_str(id))
            .collect::<Vec<_>>()
            .join(", ");
        table
            .delete(&format!("entity_id IN ({id_list})"))
            .await
            .map_err(|e| format!("Delete {CANON_TABLE_VECTORS}: {e}"))?;
    }

    let after = table
        .count_rows(None)
        .await
        .map_err(|e| format!("Count {CANON_TABLE_VECTORS} after delete: {e}"))?;
    Ok(before.saturating_sub(after))
}

async fn collect_archived_entity_ids(
    db: &Connection,
    tables: &[String],
) -> Result<Vec<String>, String> {
    if !tables.iter().any(|t| t == CANON_TABLE_ENTITIES) {
        return Ok(Vec::new());
    }
    let ent_table = db
        .open_table(CANON_TABLE_ENTITIES)
        .execute()
        .await
        .map_err(|e| format!("Open {CANON_TABLE_ENTITIES} for archived purge: {e}"))?;
    let ent_schema = ent_table
        .schema()
        .await
        .map_err(|e| format!("Schema {CANON_TABLE_ENTITIES} for archived purge: {e}"))?;
    if ent_schema.field_with_name("archived").is_err() {
        return Ok(Vec::new());
    }
    let batches: Vec<RecordBatch> = ent_table
        .query()
        .only_if("archived = true")
        .execute()
        .await
        .map_err(|e| format!("Query archived {CANON_TABLE_ENTITIES}: {e}"))?
        .try_collect()
        .await
        .map_err(|e| format!("Collect archived {CANON_TABLE_ENTITIES}: {e}"))?;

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
    let tables = db
        .table_names()
        .execute()
        .await
        .map_err(|e| format!("List tables for {CANON_TABLE_VECTORS}: {e}"))?;
    if !tables.iter().any(|t| t == CANON_TABLE_VECTORS) {
        return Ok(0);
    }

    let vec_table = db
        .open_table(CANON_TABLE_VECTORS)
        .execute()
        .await
        .map_err(|e| format!("Open {CANON_TABLE_VECTORS}: {e}"))?;
    let before = vec_table
        .count_rows(None)
        .await
        .map_err(|e| format!("Count {CANON_TABLE_VECTORS} before purge: {e}"))?;
    if before == 0 {
        return Ok(0);
    }

    let vec_schema = vec_table
        .schema()
        .await
        .map_err(|e| format!("Schema {CANON_TABLE_VECTORS} for purge: {e}"))?;
    if vec_schema.field_with_name("archived").is_ok() {
        vec_table
            .delete("archived = true")
            .await
            .map_err(|e| format!("Delete archived rows in {CANON_TABLE_VECTORS}: {e}"))?;
    }

    let archived_entity_ids = collect_archived_entity_ids(&db, &tables).await?;
    for chunk in archived_entity_ids.chunks(BACKFILL_CHUNK_SIZE) {
        let id_list = chunk
            .iter()
            .map(|id| sql_str(id))
            .collect::<Vec<_>>()
            .join(", ");
        vec_table
            .delete(&format!("entity_id IN ({id_list})"))
            .await
            .map_err(|e| format!("Delete archived entity vectors in {CANON_TABLE_VECTORS}: {e}"))?;
    }

    let after = vec_table
        .count_rows(None)
        .await
        .map_err(|e| format!("Count {CANON_TABLE_VECTORS} after purge: {e}"))?;
    Ok(before.saturating_sub(after))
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
    let tables = db
        .table_names()
        .execute()
        .await
        .map_err(|e| format!("List tables for {CANON_TABLE_VECTORS}: {e}"))?;
    let exists = tables.iter().any(|t| t == CANON_TABLE_VECTORS);

    let table = if exists {
        let tbl = db
            .open_table(CANON_TABLE_VECTORS)
            .execute()
            .await
            .map_err(|e| format!("Open {CANON_TABLE_VECTORS}: {e}"))?;
        let spec = detect_vector_column_spec(&tbl).await?;
        if spec == Some((DataType::Float16, dim)) {
            for chunk in rows.chunks(BACKFILL_CHUNK_SIZE) {
                let id_list = chunk
                    .iter()
                    .map(|r| sql_str(&r.entity_id))
                    .collect::<Vec<_>>()
                    .join(", ");
                tbl.delete(&format!("entity_id IN ({id_list})"))
                    .await
                    .map_err(|e| format!("Delete existing {CANON_TABLE_VECTORS}: {e}"))?;
            }
            tbl.add(batches)
                .execute()
                .await
                .map_err(|e| format!("Add {CANON_TABLE_VECTORS}: {e}"))?;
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
    let tables = db
        .table_names()
        .execute()
        .await
        .map_err(|e| format!("List tables for {CANON_TABLE_VECTORS}: {e}"))?;
    if !tables.iter().any(|t| t == CANON_TABLE_VECTORS) {
        return Ok(Vec::new());
    }

    let table = db
        .open_table(CANON_TABLE_VECTORS)
        .execute()
        .await
        .map_err(|e| format!("Open {CANON_TABLE_VECTORS}: {e}"))?;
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
        .map_err(|e| format!("Canon vector search init: {e}"))?
        .distance_type(DistanceType::Cosine)
        .only_if(filter_sql)
        .limit(fetch_limit)
        .execute()
        .await
        .map_err(|e| format!("Canon vector search exec: {e}"))?
        .try_collect()
        .await
        .map_err(|e| format!("Canon vector search collect: {e}"))?;

    let mut out = Vec::new();
    for batch in &batches {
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
mod tests {
    use super::*;
    use crate::canon::commands::CanonCommandState;
    use crate::canon::commands_core::canon_search_impl;
    use crate::canon::search::{CanonFtsTable, CanonSearch};
    use crate::canon::store_state::{edge_fts_text, entity_fts_text, episode_fts_text};
    use crate::canon::types::{EdgeKind, CURRENT_SCHEMA_VERSION};
    use crate::commands::vectorstore_ann::invalidate_db_conn;
    use arrow_schema::DataType;
    use lancedb::index::IndexType;
    use std::path::PathBuf;

    fn tmp_canon_project() -> PathBuf {
        use std::sync::atomic::{AtomicU64, Ordering};
        static COUNTER: AtomicU64 = AtomicU64::new(0);
        let ts = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let id = COUNTER.fetch_add(1, Ordering::SeqCst);
        let p = std::env::temp_dir().join(format!("niko-canon-backfill-{ts}-{id}"));
        std::fs::create_dir_all(&p).unwrap();
        p
    }

    fn schema_with_fts_last(base: SchemaRef) -> SchemaRef {
        let mut fields: Vec<Field> = base
            .fields()
            .iter()
            .filter(|f| f.name() != "fts_text")
            .map(|f| f.as_ref().clone())
            .collect();
        fields.push(Field::new("fts_text", DataType::Utf8, true));
        Arc::new(Schema::new(fields))
    }

    fn batches_with_null_fts_last(
        batch: RecordBatch,
        corrupt_extra_id: Option<&str>,
    ) -> (SchemaRef, Vec<RecordBatch>) {
        let target_schema = schema_with_fts_last(batch.schema());
        let src_schema = batch.schema();
        let num_rows = batch.num_rows();
        let cols: Vec<ArrayRef> = target_schema
            .fields()
            .iter()
            .map(|f| {
                if f.name() == "fts_text" {
                    let nulls: Vec<Option<&str>> = vec![None; num_rows];
                    Arc::new(StringArray::from(nulls)) as ArrayRef
                } else {
                    let idx = src_schema.index_of(f.name()).unwrap();
                    batch.column(idx).clone()
                }
            })
            .collect();
        let base_batch = RecordBatch::try_new(target_schema.clone(), cols).unwrap();
        let Some(bad_id) = corrupt_extra_id else {
            return (target_schema, vec![base_batch]);
        };
        // 追加一行坏 JSON 行验证逐行异常隔离。
        let bad_cols: Vec<ArrayRef> = target_schema
            .fields()
            .iter()
            .map(|f| match f.name().as_str() {
                "id" => Arc::new(StringArray::from(vec![Some(bad_id)])) as ArrayRef,
                "data" => Arc::new(StringArray::from(vec![Some("{corrupt json")])) as ArrayRef,
                "fts_text" => Arc::new(StringArray::from(vec![Option::<&str>::None])) as ArrayRef,
                "first_seen_chapter" | "chapter_number" => {
                    Arc::new(Int32Array::from(vec![Some(1)])) as ArrayRef
                }
                _ => match f.data_type() {
                    DataType::Utf8 => Arc::new(StringArray::from(vec![Some("bad")])) as ArrayRef,
                    DataType::Int32 => Arc::new(Int32Array::from(vec![None::<i32>])) as ArrayRef,
                    DataType::Int64 => {
                        Arc::new(arrow_array::Int64Array::from(vec![None::<i64>])) as ArrayRef
                    }
                    DataType::Float32 => {
                        Arc::new(Float32Array::from(vec![None::<f32>])) as ArrayRef
                    }
                    DataType::Boolean => {
                        Arc::new(BooleanArray::from(vec![Some(false)])) as ArrayRef
                    }
                    other => panic!("unexpected dtype {other:?}"),
                },
            })
            .collect();
        let bad_batch = RecordBatch::try_new(target_schema.clone(), bad_cols).unwrap();
        (target_schema, vec![base_batch, bad_batch])
    }

    #[tokio::test]
    async fn backfill_migrated_null_fts_text_and_prebuild_tantivy() {
        let dir = tmp_canon_project();
        let pp = dir.to_string_lossy().to_string();

        // 构造「fts_text 位于末列 + 为 NULL」的迁移后三表，先建立空库与 schema_meta v5。
        let store = CanonStore::open(&pp).await.unwrap();
        assert_eq!(store.manifest().version, CURRENT_SCHEMA_VERSION);
        drop(store);

        let db = get_or_connect_db(&pp).await.unwrap();
        for t in [
            CANON_TABLE_ENTITIES,
            CANON_TABLE_EDGES,
            CANON_TABLE_EPISODES,
        ] {
            db.drop_table(t, &[]).await.unwrap();
        }
        invalidate_db_conn(&pp).await;
        let db = get_or_connect_db(&pp).await.unwrap();

        let mut ent = CanonEntity::new("ent-mig", "character", "沈青霜", 2);
        ent.wish = vec!["寻回太古剑匣".into()];
        let ent_expected = entity_fts_text(&ent);
        let (_, ent_batches) =
            batches_with_null_fts_last(entities_batch_many(&[ent]).unwrap(), Some("ent-corrupt"));
        db.create_table(CANON_TABLE_ENTITIES, ent_batches)
            .execute()
            .await
            .unwrap();

        let mut edge = CanonEdge::new(
            "edge-mig",
            "ent-mig",
            "青霜古宗",
            "guards",
            EdgeKind::WorldFact,
        );
        edge.valid_at = Some(2);
        edge.reference_time = Some(2);
        edge.known_by = vec!["secret_pov_watcher".into()];
        edge.digest = "secret_edge_digest_no_leak".into();
        edge.beat_label = Some("伏笔".into());
        let edge_expected = edge_fts_text(&edge);
        let (_, edge_batches) = batches_with_null_fts_last(edges_batch(&edge).unwrap(), None);
        db.create_table(CANON_TABLE_EDGES, edge_batches)
            .execute()
            .await
            .unwrap();

        let mut ep = CanonEpisode::new("ep-mig", 4, "ent-mig", "ep_secret_digest");
        ep.summary = "古剑宗山门封印松动".into();
        let ep_expected = episode_fts_text(&ep);
        let (_, ep_batches) = batches_with_null_fts_last(episodes_batch(&ep).unwrap(), None);
        db.create_table(CANON_TABLE_EPISODES, ep_batches)
            .execute()
            .await
            .unwrap();

        assert!(!ent_expected.is_empty() && !edge_expected.is_empty() && !ep_expected.is_empty());

        let report = maintain_canon_health(&pp).await.unwrap();
        assert_eq!(report.entities_backfilled, 1);
        assert_eq!(report.edges_backfilled, 1);
        assert_eq!(report.episodes_backfilled, 1);
        assert_eq!(
            report.skipped_rows, 1,
            "corrupt row must be isolated and skipped"
        );
        assert_eq!(report.fts_indices_built, 3);
        assert!(report.compacted);

        // 有效行 NULL 必须清零；三张表都拥有 IndexType::FTS("fts_text")。
        for (tbl_name, allowed_nulls) in [
            (CANON_TABLE_ENTITIES, 1usize),
            (CANON_TABLE_EDGES, 0usize),
            (CANON_TABLE_EPISODES, 0usize),
        ] {
            let tbl = db.open_table(tbl_name).execute().await.unwrap();
            let null_count = tbl
                .count_rows(Some("fts_text IS NULL".into()))
                .await
                .unwrap();
            assert_eq!(null_count, allowed_nulls, "{tbl_name} null count mismatch");
            let indices = tbl.list_indices().await.unwrap();
            assert!(
                indices
                    .iter()
                    .any(|idx| idx.index_type == IndexType::FTS && idx.columns == vec!["fts_text"]),
                "{tbl_name} missing FTS index on fts_text: {indices:?}"
            );
        }

        // FTS 召回安全字段并继续遵循 F-13 隔离。
        let search = CanonSearch::open(&pp).await.unwrap();
        let ent_hits = search
            .fts_query(CanonFtsTable::Entities, "太古剑匣", 5)
            .await
            .unwrap();
        assert!(ent_hits.iter().any(|h| h.id == "ent-mig"));
        let leak_hits = search
            .fts_query(CanonFtsTable::Edges, "secret_pov_watcher", 5)
            .await
            .unwrap();
        assert!(
            leak_hits.is_empty(),
            "F-13 known_by must never enter fts_text"
        );
        let leak_digest = search
            .fts_query(CanonFtsTable::Edges, "secret_edge_digest_no_leak", 5)
            .await
            .unwrap();
        assert!(
            leak_digest.is_empty(),
            "F-13 digest must never enter fts_text"
        );
    }

    #[tokio::test]
    async fn canon_vector_recall_fuses_with_canon_search_impl() {
        let dir = tmp_canon_project();
        let pp = dir.to_string_lossy().to_string();
        let state = CanonCommandState::default();

        let store = CanonStore::open(&pp).await.unwrap();
        let mut ent = CanonEntity::new("ent-vec-only", "character", "顾清河", 3);
        ent.wish = vec!["隐居南山药谷".into()];
        store.upsert_entity(ent).await.unwrap();

        let mut v = vec![0.0_f32; 32];
        v[5] = 4.0;
        let inserted = upsert_canon_vectors(
            &pp,
            &[CanonVectorRow {
                entity_id: "ent-vec-only".into(),
                entity_type: "character".into(),
                canonical_name: "顾清河".into(),
                first_seen_chapter: 3,
                valid_at: Some(3),
                invalid_at: None,
                archived: false,
                vector: v.clone(),
            }],
        )
        .await
        .unwrap();
        assert_eq!(inserted, 1);

        // 无向量时，无关词仅走 FTS 返回空。
        let fts_only = canon_search_impl(
            &state,
            pp.clone(),
            "完全无关词组".into(),
            None,
            None,
            Some(10),
            Some(5),
            None,
        )
        .await
        .unwrap();
        assert!(fts_only.hits.is_empty());

        // 传入匹配的 query_embedding 时，相同查询串+chapter 必须命中向量召回且不误串缓存。
        let hybrid = canon_search_impl(
            &state,
            pp,
            "完全无关词组".into(),
            None,
            None,
            Some(10),
            Some(5),
            Some(v),
        )
        .await
        .unwrap();
        assert!(!hybrid.cache_hit);
        assert_eq!(hybrid.hits.len(), 1);
        assert_eq!(hybrid.hits[0].id, "ent-vec-only");
        assert_eq!(hybrid.hits[0].kind, "entity");
    }
}

#[cfg(test)]
#[path = "backfill_tests.rs"]
mod backfill_tests;
