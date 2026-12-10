// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

//! Canon 命令核心逻辑层——M9-3 自 `commands.rs` 增量剥离（S4 单轮收敛，fs_archive 模式）。
//!
//! 收容：响应 DTO（6 structs）+ 可直测 `*_impl`（7 个）+ divergence `*_impl`（2 个）。
//! `commands.rs` 经 `pub(crate) use` 回引，外部 import 面零变化
//! （存活引用由留守的 `CanonCommandState` + 9 个 `#[tauri::command]` 薄包装持有：
//! `canon_query` → `canon_query_impl`、`canon_query_batch` →
//! `canon_query_batch_impl`、`canon_facts_known_by` → `canon_facts_known_by_impl`、
//! `canon_ingest_episode` → `canon_ingest_episode_impl`、`canon_supersede_edges` →
//! `canon_supersede_edges_impl`、`canon_query_episodes` → `canon_query_episodes_impl`、
//! `canon_get_revision` → `canon_get_revision_impl`、
//! `canon_save_divergence_trace` → `canon_save_divergence_trace_impl`、
//! `canon_load_divergence_trace` → `canon_load_divergence_trace_impl`）。
//!
//! - `CANON_SUPERSEDE_HARD_CAP` 提为 `pub(crate)`（§B 写放大 guard；命令入口早拒）。
//! - 本文件无死代码豁免属性（M1-M9 纪律：剥离即被引用，无死代码）。

use std::collections::{HashMap, HashSet};

use futures::TryStreamExt;
use lancedb::query::{ExecutableQuery, QueryBase};

use crate::canon::backfill::{
    delete_canon_vectors, partition_canon_vector_updates, upsert_canon_vectors,
};
use crate::canon::bitemporal::{is_txn_retracted, BitemporalFilter};
use crate::canon::search::{
    CacheKey, CanonFtsTable, CanonGraph, CanonSearch, CanonSearchEngine, DEFAULT_GRAPH_BUDGET_MS,
    DEFAULT_GRAPH_MAX_NODES,
};
use crate::canon::search_scoring::{FusedResult, RecallItem};
use crate::canon::store::CanonStore;
use crate::canon::store_state::{read_data_column, sql_str};
use crate::canon::types::{
    CanonEdge, CanonEdgeFilter, CanonEntity, CanonEpisode, CanonEvent, SupersedeRequest,
    CANON_TABLE_EDGES, CANON_TABLE_ENTITIES, CANON_TABLE_EPISODES,
};

use super::commands::CanonCommandState;
pub use super::commands_types::{
    CanonFactsKnownByResponse, CanonQueryBatchResponse, CanonQueryEpisodesResponse,
    CanonQueryResponse, CanonSearchHit, CanonSearchResponse, CanonSupersedeResponse,
    CanonUpsertEntitiesResponse, CanonWriteResponse,
};

// ──────────────────────────────────────────────────────────────────────────
// 核心逻辑（与 `#[tauri::command]` 分离，便于 `cargo test` 直测）
// ──────────────────────────────────────────────────────────────────────────

/// 按 filter 查询边（时态 + 认知轴过滤，T11 结构化路径）。
///
/// DEBT-20260820-13 偿还：首次访问时从持久化存储延迟加载 revision。
pub async fn canon_query_impl(
    state: &CanonCommandState,
    project_id: String,
    filter: CanonEdgeFilter,
) -> Result<CanonQueryResponse, String> {
    let store = CanonStore::open(&project_id).await?;
    if !state.is_loaded(&project_id) {
        state.lazy_load_revision(&project_id, &store).await?;
    }
    // v2.8 P1-2 路由：filter.offset = Some → paged 读（切片 + 全量 total）；
    // None → 旧行为（全量/limit 截断），total = 返回条数。
    let (edges, total) = if filter.offset.is_some() {
        store.query_edges_paged(&filter).await?
    } else {
        let edges = store.query_edges(&filter).await?;
        let total = edges.len();
        (edges, total)
    };
    Ok(CanonQueryResponse {
        edges,
        total,
        max_revision: state.current_revision(&project_id),
    })
}

/// 多查询单次 invoke：批量 filter → 批量结果。
///
/// DEBT-20260820-13 偿还：首次访问时从持久化存储延迟加载 revision。
pub async fn canon_query_batch_impl(
    state: &CanonCommandState,
    project_id: String,
    filters: Vec<CanonEdgeFilter>,
) -> Result<CanonQueryBatchResponse, String> {
    let store = CanonStore::open(&project_id).await?;
    if !state.is_loaded(&project_id) {
        state.lazy_load_revision(&project_id, &store).await?;
    }
    let mut results = Vec::with_capacity(filters.len());
    let mut totals = Vec::with_capacity(filters.len());
    for f in &filters {
        // v2.8 P1-2 路由（与 canon_query_impl 同一规则）：offset = Some → paged。
        let (edges, total) = if f.offset.is_some() {
            store.query_edges_paged(f).await?
        } else {
            let edges = store.query_edges(f).await?;
            let total = edges.len();
            (edges, total)
        };
        results.push(edges);
        totals.push(total);
    }
    Ok(CanonQueryBatchResponse {
        results,
        totals,
        max_revision: state.current_revision(&project_id),
    })
}

/// POV 认知轴便利封装：固定 `known_by` + 可选 `valid_at_chapter`。
///
/// DEBT-20260820-13 偿还：首次访问时从持久化存储延迟加载 revision。
pub async fn canon_facts_known_by_impl(
    state: &CanonCommandState,
    project_id: String,
    pov: String,
    at_chapter: Option<i32>,
    include_invalidated: Option<bool>,
    offset: Option<usize>,
    limit: Option<usize>,
) -> Result<CanonFactsKnownByResponse, String> {
    let store = CanonStore::open(&project_id).await?;
    if !state.is_loaded(&project_id) {
        state.lazy_load_revision(&project_id, &store).await?;
    }
    let filter = CanonEdgeFilter {
        known_by: Some(pov),
        valid_at_chapter: at_chapter,
        include_invalidated,
        include_txn_retracted: Some(false),
        offset,
        limit,
        ..Default::default()
    };
    let (edges, total) = store.query_edges_paged(&filter).await?;
    Ok(CanonFactsKnownByResponse {
        edges,
        total,
        max_revision: state.current_revision(&project_id),
    })
}

/// 幂等摄取 episode（写路径：串行化 + revision 自增）。
///
/// DEBT-20260820-13 偿还：写后 revision 持久化到 store meta 表。
pub async fn canon_ingest_episode_impl(
    state: &CanonCommandState,
    project_id: String,
    episode: CanonEpisode,
) -> Result<CanonWriteResponse, String> {
    let lock = state.write_lock(&project_id);
    let _guard = lock.lock().await;
    let store = CanonStore::open(&project_id).await?;
    // M2-01：重启后首次写前先懒加载磁盘 revision，防止从 0 自增回退覆盖持久化 revision。
    if !state.is_loaded(&project_id) {
        state.lazy_load_revision(&project_id, &store).await?;
    }
    let next_revision = state.current_revision(&project_id) + 1;
    let inserted = match store.ingest_episode(episode).await {
        Ok(v) => v,
        Err(err) => {
            state.invalidate_project(&project_id);
            return Err(err);
        }
    };
    if let Err(err) = store.save_revision(next_revision).await {
        state.invalidate_project(&project_id);
        return Err(err);
    }
    state.set_revision(&project_id, next_revision);
    if inserted && state.record_writes_and_should_compact(&project_id, 1) {
        if let Err(err) = store.compact_tables().await {
            log::warn!("[canon] auto-compaction failed after ingest_episode: {err}");
        }
    }
    Ok(CanonWriteResponse {
        inserted,
        max_revision: next_revision,
    })
}

/// 批量 supersede（写路径：串行化 + revision 自增）。
///
/// DEBT-20260820-13 偿还：写后 revision 持久化到 store meta 表。
/// §B 写放大 guard 硬上限：单次 supersede 触达的旧边 + 新边总边数。
/// 早于 write_lock 早拒（零锁开销），防止超大批量 supersede 触发海量
/// 边变更 + 审计事件写入的写放大（P2 护栏，防爆半径）。
pub(crate) const CANON_SUPERSEDE_HARD_CAP: usize = 4096;

pub async fn canon_supersede_edges_impl(
    state: &CanonCommandState,
    project_id: String,
    request: SupersedeRequest,
) -> Result<CanonSupersedeResponse, String> {
    // §B 写放大 guard：命令入口早拒（早于 write_lock，零锁开销）
    if request.old_edge_ids.len() + request.new_edges.len() > CANON_SUPERSEDE_HARD_CAP {
        return Err(format!(
            "supersede too large: {} edges (old {} + new {}) exceeds hard cap {}",
            request.old_edge_ids.len() + request.new_edges.len(),
            request.old_edge_ids.len(),
            request.new_edges.len(),
            CANON_SUPERSEDE_HARD_CAP
        ));
    }
    let lock = state.write_lock(&project_id);
    let _guard = lock.lock().await;
    let store = CanonStore::open(&project_id).await?;
    // M2-01：重启后首次写前先懒加载磁盘 revision，确保 next_revision 与 recorded_revision 严格单调递增。
    if !state.is_loaded(&project_id) {
        state.lazy_load_revision(&project_id, &store).await?;
    }
    // 入口早检新边时态不变量，避免在非法请求上追加无效审计事件。
    for e in &request.new_edges {
        crate::canon::types::validate_edge_temporal(e)
            .map_err(|err| format!("invalid new edge temporal bounds: {err}"))?;
    }
    // 先算 next_revision，待审计事件、边变更与持久化 revision 全落盘成功后再更新内存 revision；
    // 中途任一步失败则 invalidate_project 返回 Err，杜绝内存 revision 超前于磁盘。
    let next_revision = state.current_revision(&project_id) + 1;
    // 对 new_edges 逐个戳 recorded_revision = Some(next_revision)；old_edge_ids 走
    // invalidate_edge（不动 recorded_revision），封顶边原戳自动保留（A3 自动满足）。
    let mut request = request;
    for e in &mut request.new_edges {
        e.recorded_revision = Some(next_revision);
    }
    // §B：先落审计日志，再改状态（done-when #3：日志失败即中止变更，零边变更）；
    // 同时记录写前表版本，后续 supersede_edges / save_revision 任一步失败均回滚
    // canon_events 与 edges 表，避免审计日志与边表状态分裂。
    let pre_events_version = store
        .table_version(crate::canon::types::CANON_TABLE_EVENTS)
        .await?;
    let pre_edges_version = store
        .table_version(crate::canon::types::CANON_TABLE_EDGES)
        .await?;
    let mut ev = CanonEvent::new_supersede(next_revision, &request);
    if let Err(err) = store.append_canon_event(&mut ev).await {
        state.invalidate_project(&project_id);
        return Err(err);
    }
    let result = match store.supersede_edges(request).await {
        Ok(r) => r,
        Err(err) => {
            store
                .rollback_table_version(
                    crate::canon::types::CANON_TABLE_EVENTS,
                    pre_events_version,
                    "canon_supersede_edges_impl/supersede_err",
                )
                .await;
            state.invalidate_project(&project_id);
            return Err(err);
        }
    };
    if let Err(err) = store.save_revision(next_revision).await {
        store
            .rollback_table_version(
                crate::canon::types::CANON_TABLE_EDGES,
                pre_edges_version,
                "canon_supersede_edges_impl/save_rev_err",
            )
            .await;
        store
            .rollback_table_version(
                crate::canon::types::CANON_TABLE_EVENTS,
                pre_events_version,
                "canon_supersede_edges_impl/save_rev_err",
            )
            .await;
        state.invalidate_project(&project_id);
        return Err(err);
    }
    state.set_revision(&project_id, next_revision);
    let write_delta = (result.capped + result.inserted) as u64;
    if write_delta > 0 && state.record_writes_and_should_compact(&project_id, write_delta) {
        if let Err(err) = store.compact_tables().await {
            log::warn!("[canon] auto-compaction failed after supersede_edges: {err}");
        }
    }
    Ok(CanonSupersedeResponse {
        result,
        max_revision: next_revision,
    })
}

/// 按章节号查询 episodes（读路径，DEBT-20260621-30b supersede 分歧检测）。
///
/// 返回该章全部 episode 行（含 ingest_log 去重语义；复用在 store 中
/// 纯读操作，不触发 revision 自增）。
pub async fn canon_query_episodes_impl(
    state: &CanonCommandState,
    project_id: String,
    chapter_number: i32,
    offset: Option<usize>,
    limit: Option<usize>,
) -> Result<CanonQueryEpisodesResponse, String> {
    let store = CanonStore::open(&project_id).await?;
    if !state.is_loaded(&project_id) {
        state.lazy_load_revision(&project_id, &store).await?;
    }
    let (episodes, total) = store
        .query_episodes_by_chapter(chapter_number, offset, limit)
        .await?;
    Ok(CanonQueryEpisodesResponse {
        episodes,
        total,
        max_revision: state.current_revision(&project_id),
    })
}

/// 获取当前项目 canon revision（TS 侧缓存预热 / 读路径专用，无副作用）。
///
/// DEBT-20260820-13 偿还：首次访问时从持久化存储延迟加载 revision。
pub async fn canon_get_revision_impl(
    state: &CanonCommandState,
    project_id: String,
) -> Result<CanonQueryResponse, String> {
    let store = CanonStore::open(&project_id).await?;
    if !state.is_loaded(&project_id) {
        state.lazy_load_revision(&project_id, &store).await?;
    }
    Ok(CanonQueryResponse {
        edges: Vec::new(),
        // 纯 revision 探针（无 UI 入口，程序化消费）：无可分页数据，total 恒 0。
        total: 0,
        max_revision: state.current_revision(&project_id),
    })
}

// ── DEBT-20260820-15b：divergence trace 持久化 ──

/// 将 divergence trace JSON 持久化写入 store meta 表。
/// DEBT-20260820-15b 偿还：twoPhaseReconcile 告警后调用，
/// 将差异留痕写入 store，供后续审计/诊断查询。
pub async fn canon_save_divergence_trace_impl(
    state: &CanonCommandState,
    project_id: String,
    trace_json: String,
) -> Result<(), String> {
    let lock = state.write_lock(&project_id);
    let _guard = lock.lock().await;
    let store = CanonStore::open(&project_id).await?;
    store.save_divergence_trace(&trace_json).await
}

/// 55 号设计 W2-2 (54⑤ 收尾): 读取 divergence trace JSON (读路径)。
/// 不存在或不可读时返回空字符串 (与 save 对称的审计读接口)。
pub async fn canon_load_divergence_trace_impl(project_id: String) -> Result<String, String> {
    let store = CanonStore::open(&project_id).await?;
    store.load_divergence_trace().await
}

/// 批量 upsert 实体（写路径，同步更新 `fts_text`、可选 `canon_vectors` 并自增 revision）。
pub async fn canon_upsert_entities_impl(
    state: &CanonCommandState,
    project_id: String,
    mut entities: Vec<CanonEntity>,
) -> Result<CanonUpsertEntitiesResponse, String> {
    for ent in &entities {
        if ent.id.trim().is_empty() || ent.canonical_name.trim().is_empty() {
            return Err(format!(
                "invalid canon entity: id and canonical_name must be non-empty (got id={:?}, canonical_name={:?})",
                ent.id, ent.canonical_name
            ));
        }
    }

    if entities.is_empty() {
        let store = CanonStore::open(&project_id).await?;
        if !state.is_loaded(&project_id) {
            state.lazy_load_revision(&project_id, &store).await?;
        }
        return Ok(CanonUpsertEntitiesResponse {
            upserted: 0,
            max_revision: state.current_revision(&project_id),
        });
    }

    let (vector_rows, archived_ids) = partition_canon_vector_updates(&mut entities);

    let lock = state.write_lock(&project_id);
    let _guard = lock.lock().await;

    let store = CanonStore::open(&project_id).await?;
    if !state.is_loaded(&project_id) {
        state.lazy_load_revision(&project_id, &store).await?;
    }
    let next_revision = state.current_revision(&project_id).saturating_add(1);
    let upserted = match store.upsert_entities(&entities).await {
        Ok(n) => n,
        Err(err) => {
            state.invalidate_project(&project_id);
            return Err(err);
        }
    };
    if let Err(err) = store.save_revision(next_revision).await {
        state.invalidate_project(&project_id);
        return Err(err);
    }
    if !vector_rows.is_empty() {
        if let Err(err) = upsert_canon_vectors(&project_id, &vector_rows).await {
            log::warn!("[canon] upsert_canon_vectors failed after upsert_entities: {err}");
        }
    }
    if !archived_ids.is_empty() {
        if let Err(err) = delete_canon_vectors(&project_id, &archived_ids).await {
            log::warn!("[canon] delete_canon_vectors failed after upsert_entities: {err}");
        }
    }
    state.set_revision(&project_id, next_revision);
    if upserted > 0 && state.record_writes_and_should_compact(&project_id, upserted as u64) {
        if let Err(err) = store.compact_tables().await {
            log::warn!("[canon] auto-compaction failed after upsert_entities: {err}");
        }
    }
    Ok(CanonUpsertEntitiesResponse {
        upserted,
        max_revision: next_revision,
    })
}

fn namespaced_recall_id(kind: &str, raw_id: &str) -> String {
    format!("{kind}::{raw_id}")
}

fn build_entity_hit(ent: CanonEntity, score: f64) -> Option<CanonSearchHit> {
    if ent.archived {
        return None;
    }
    let mut parts = vec![format!("{} ({})", ent.canonical_name, ent.entity_type)];
    for detail in ent
        .wish
        .iter()
        .chain(ent.motive.iter())
        .chain(ent.significant_details.iter())
    {
        let trimmed = detail.trim();
        if !trimmed.is_empty() {
            parts.push(trimmed.to_string());
            if parts.len() >= 3 {
                break;
            }
        }
    }
    Some(CanonSearchHit {
        id: ent.id,
        kind: "entity".to_string(),
        entity_type: ent.entity_type,
        title: ent.canonical_name,
        snippet: parts.join("；"),
        reference_chapter: Some(ent.first_seen_chapter),
        score,
    })
}

fn build_episode_hit(ep: CanonEpisode, score: f64) -> Option<CanonSearchHit> {
    if ep.archived {
        return None;
    }
    let title = if ep.entity_id.trim().is_empty() {
        format!("第{}章叙事快照", ep.chapter_number)
    } else {
        format!("第{}章 · {}", ep.chapter_number, ep.entity_id)
    };
    let snippet = if ep.summary.trim().is_empty() {
        format!("{} ({})", ep.narrative_stage, ep.entity_id)
    } else {
        ep.summary
    };
    Some(CanonSearchHit {
        id: ep.id,
        kind: "episode".to_string(),
        entity_type: "episode".to_string(),
        title,
        snippet,
        reference_chapter: Some(ep.chapter_number),
        score,
    })
}

fn build_edge_hit(edge: CanonEdge, score: f64) -> Option<CanonSearchHit> {
    if edge.archived {
        return None;
    }
    let title = format!("{} {} {}", edge.source_id, edge.predicate, edge.target_id);
    let mut snippet = format!(
        "{} -> {} ({})",
        edge.source_id, edge.target_id, edge.predicate
    );
    if let Some(label) = edge.beat_label.as_deref().map(str::trim) {
        if !label.is_empty() {
            snippet.push_str(&format!(" [{label}]"));
        }
    }
    let entity_type = edge.edge_kind.as_str().to_string();
    let reference_chapter = edge
        .source_chapter
        .or(edge.reference_time)
        .or(edge.valid_at);
    Some(CanonSearchHit {
        id: edge.id,
        kind: "edge".to_string(),
        entity_type,
        title,
        snippet,
        reference_chapter,
        score,
    })
}

async fn load_raw_rows_by_ids(
    search: &CanonSearch,
    table_name: &str,
    ids: &HashSet<String>,
) -> Result<(Vec<String>, bool), String> {
    if ids.is_empty() {
        return Ok((Vec::new(), false));
    }
    let db_table = match search.connection().open_table(table_name).execute().await {
        Ok(t) => t,
        Err(err) => {
            log::warn!(
                "[canon] load_raw_rows_by_ids open_table {table_name} failed (degraded): {err}"
            );
            return Ok((Vec::new(), true));
        }
    };
    let id_list = ids
        .iter()
        .map(|id| sql_str(id))
        .collect::<Vec<_>>()
        .join(", ");
    let filter = format!("id IN ({id_list})");
    let batches = match db_table.query().only_if(filter).execute().await {
        Ok(stream) => stream
            .try_collect::<Vec<_>>()
            .await
            .map_err(|e| format!("canon_search collect {table_name}: {e}"))?,
        Err(err) => {
            log::warn!("[canon] load_raw_rows_by_ids query {table_name} failed (degraded): {err}");
            return Ok((Vec::new(), true));
        }
    };
    let mut out = Vec::new();
    for batch in &batches {
        for json in read_data_column(batch)? {
            if !json.is_empty() {
                out.push(json);
            }
        }
    }
    Ok((out, false))
}

fn is_missing_fts_index_error(err: &str) -> bool {
    let lower = err.to_lowercase();
    lower.contains("fts") || lower.contains("index") || lower.contains("not found")
}

async fn recall_table_fts_or_like(
    search: &CanonSearch,
    table: CanonFtsTable,
    kind: &str,
    query: &str,
    recall_limit: usize,
) -> (Vec<RecallItem>, bool) {
    let (items, degraded) = match search.fts_query(table, query, recall_limit).await {
        Ok(v) if !v.is_empty() => (v, false),
        Ok(_) => match search.fts_query_like(table, query, recall_limit).await {
            Ok(v) => (v, false),
            Err(err) => {
                log::warn!("[canon] fts_query_like failed on {kind} (degraded): {err}");
                (Vec::new(), true)
            }
        },
        Err(fts_err) => {
            let fts_unexpected = !is_missing_fts_index_error(&fts_err);
            match search.fts_query_like(table, query, recall_limit).await {
                Ok(v) => {
                    if fts_unexpected {
                        log::warn!(
                            "[canon] fts_query failed on {kind}, fell back to LIKE (degraded): {fts_err}"
                        );
                    }
                    (v, fts_unexpected)
                }
                Err(like_err) => {
                    log::warn!(
                        "[canon] both fts_query ({fts_err}) and fts_query_like ({like_err}) failed on {kind} (degraded)"
                    );
                    (Vec::new(), true)
                }
            }
        }
    };
    let namespaced = items
        .into_iter()
        .map(|mut item| {
            item.id = namespaced_recall_id(kind, &item.id);
            item
        })
        .collect();
    (namespaced, degraded)
}

fn embedding_cache_hash(embedding: Option<&[f32]>) -> Option<String> {
    let vec = embedding.filter(|v| !v.is_empty())?;
    let mut hash: u64 = 0xcbf29ce484222325;
    hash ^= vec.len() as u64;
    hash = hash.wrapping_mul(0x100000001b3);
    for &x in vec {
        hash ^= x.to_bits() as u64;
        hash = hash.wrapping_mul(0x100000001b3);
    }
    Some(format!("{:016x}", hash))
}

struct LoadedSearchMaps {
    entities: HashMap<String, CanonEntity>,
    episodes: HashMap<String, CanonEpisode>,
    edges: HashMap<String, CanonEdge>,
    degraded: bool,
}

struct GraphExpansionOutcome {
    neighbor_ids: Vec<String>,
    truncated: bool,
    reason: Option<String>,
}

async fn load_search_maps(
    search: &CanonSearch,
    fused: &[FusedResult],
) -> Result<LoadedSearchMaps, String> {
    let mut entity_ids = HashSet::new();
    let mut episode_ids = HashSet::new();
    let mut edge_ids = HashSet::new();
    for item in fused {
        if let Some((kind, raw_id)) = item.id.split_once("::") {
            match kind {
                "entity" => {
                    entity_ids.insert(raw_id.to_string());
                }
                "episode" => {
                    episode_ids.insert(raw_id.to_string());
                }
                "edge" => {
                    edge_ids.insert(raw_id.to_string());
                }
                _ => {}
            }
        }
    }

    let ((entity_rows, ent_deg), (episode_rows, ep_deg), (edge_rows, edge_deg)) = tokio::try_join!(
        load_raw_rows_by_ids(search, CANON_TABLE_ENTITIES, &entity_ids),
        load_raw_rows_by_ids(search, CANON_TABLE_EPISODES, &episode_ids),
        load_raw_rows_by_ids(search, CANON_TABLE_EDGES, &edge_ids),
    )?;
    let mut degraded = ent_deg || ep_deg || edge_deg;

    let mut entities = HashMap::new();
    for json in entity_rows {
        match serde_json::from_str::<CanonEntity>(&json) {
            Ok(ent) => {
                entities.insert(namespaced_recall_id("entity", &ent.id), ent);
            }
            Err(err) => {
                log::warn!("[canon] failed to hydrate CanonEntity row (degraded): {err}");
                degraded = true;
            }
        }
    }
    let mut episodes = HashMap::new();
    for json in episode_rows {
        match serde_json::from_str::<CanonEpisode>(&json) {
            Ok(ep) => {
                episodes.insert(namespaced_recall_id("episode", &ep.id), ep);
            }
            Err(err) => {
                log::warn!("[canon] failed to hydrate CanonEpisode row (degraded): {err}");
                degraded = true;
            }
        }
    }
    let mut edges = HashMap::new();
    for json in edge_rows {
        match serde_json::from_str::<CanonEdge>(&json) {
            Ok(edge) => {
                edges.insert(namespaced_recall_id("edge", &edge.id), edge);
            }
            Err(err) => {
                log::warn!("[canon] failed to hydrate CanonEdge row (degraded): {err}");
                degraded = true;
            }
        }
    }

    Ok(LoadedSearchMaps {
        entities,
        episodes,
        edges,
        degraded,
    })
}

fn hit_matches_filters(
    hit: &CanonSearchHit,
    chapter_min: Option<i32>,
    chapter_max: Option<i32>,
    entity_type_norm: Option<&str>,
) -> bool {
    if let Some(min) = chapter_min {
        if hit.reference_chapter.is_some_and(|ch| ch < min) {
            return false;
        }
    }
    if let Some(max) = chapter_max {
        if hit.reference_chapter.is_some_and(|ch| ch > max) {
            return false;
        }
    }
    if let Some(et) = entity_type_norm {
        if !hit.kind.eq_ignore_ascii_case(et) && !hit.entity_type.eq_ignore_ascii_case(et) {
            return false;
        }
    }
    true
}

/// POV 认知过滤（与 `canon_facts_known_by` 及 `canon-scope-policy.ts` 对齐）：
/// 无 POV、边 `known_by` 为空或含通配符 `"*"` 时可见；否则仅当精确包含 `pov` 时可见。
/// 严守 F-13：`known_by` 仅在服务端内存过滤，绝不进入 `fts_text` 或序列化命中结果。
pub(crate) fn edge_visible_to_pov(edge: &CanonEdge, pov: Option<&str>) -> bool {
    let Some(pov) = pov else {
        return true;
    };
    if edge.known_by.is_empty() || edge.known_by.iter().any(|k| k == "*") {
        return true;
    }
    edge.is_known_by(pov)
}

async fn expand_graph_neighborhood_within_budget(
    store: &CanonStore,
    seed_entity_ids: &[String],
    chapter_max: Option<i32>,
    budget_ms: Option<u64>,
    pov_norm: Option<&str>,
) -> GraphExpansionOutcome {
    let effective_budget_ms = budget_ms.unwrap_or(DEFAULT_GRAPH_BUDGET_MS);
    if effective_budget_ms == 0 {
        return GraphExpansionOutcome {
            neighbor_ids: Vec::new(),
            truncated: true,
            reason: Some("graph neighborhood search exceeded 0ms budget".to_string()),
        };
    }
    if seed_entity_ids.is_empty() {
        return GraphExpansionOutcome {
            neighbor_ids: Vec::new(),
            truncated: false,
            reason: None,
        };
    }

    let started = std::time::Instant::now();
    let budget = std::time::Duration::from_millis(effective_budget_ms);
    let mut edges = match store
        .query_edges_bitemporal(
            &CanonEdgeFilter {
                valid_at_chapter: chapter_max,
                ..Default::default()
            },
            &BitemporalFilter {
                at_chapter: chapter_max,
                ..Default::default()
            },
        )
        .await
    {
        Ok(list) => list,
        Err(err) => {
            return GraphExpansionOutcome {
                neighbor_ids: Vec::new(),
                truncated: true,
                reason: Some(format!("graph neighborhood store fallback: {err}")),
            };
        }
    };
    // POV 过滤：禁止经由当前视角不可见的受限边扩展图邻域实体。
    if pov_norm.is_some() {
        edges.retain(|e| edge_visible_to_pov(e, pov_norm));
    }

    if started.elapsed() >= budget {
        return GraphExpansionOutcome {
            neighbor_ids: Vec::new(),
            truncated: true,
            reason: Some(format!(
                "graph neighborhood load exceeded {}ms budget",
                effective_budget_ms
            )),
        };
    }
    if edges.is_empty() {
        return GraphExpansionOutcome {
            neighbor_ids: Vec::new(),
            truncated: false,
            reason: None,
        };
    }

    let graph = CanonGraph::from_edges(&edges);
    let seed_set: HashSet<&str> = seed_entity_ids.iter().map(|s| s.as_str()).collect();
    let mut neighbor_set: HashSet<String> = HashSet::new();
    let mut neighbor_ids = Vec::new();
    let mut truncated = false;
    let mut reason = None;

    for seed in seed_entity_ids {
        let elapsed = started.elapsed();
        if elapsed >= budget {
            truncated = true;
            reason = Some(format!(
                "graph neighborhood search exceeded {}ms budget",
                effective_budget_ms
            ));
            break;
        }
        let remaining_ms = budget
            .saturating_sub(elapsed)
            .as_millis()
            .max(1)
            .min(u64::MAX as u128) as u64;
        let res =
            graph.bfs_depth_with_budget(seed, 2, Some(remaining_ms), Some(DEFAULT_GRAPH_MAX_NODES));
        for node in res.nodes {
            if !seed_set.contains(node.as_str()) && neighbor_set.insert(node.clone()) {
                neighbor_ids.push(node);
            }
        }
        if res.truncated {
            truncated = true;
            reason = res.truncation_reason;
            break;
        }
    }

    GraphExpansionOutcome {
        neighbor_ids,
        truncated,
        reason,
    }
}

/// 混合全文召回 + 实体向量召回 + 时间衰减 + per-(project, revision) 内存缓存查询入口（默认 500ms 图检索预算）。
#[allow(clippy::too_many_arguments)]
pub async fn canon_search_impl(
    state: &CanonCommandState,
    project_id: String,
    query: String,
    entity_type: Option<String>,
    chapter_min: Option<i32>,
    chapter_max: Option<i32>,
    limit: Option<usize>,
    query_embedding: Option<Vec<f32>>,
) -> Result<CanonSearchResponse, String> {
    canon_search_with_budget_and_embedding_impl(
        state,
        project_id,
        query,
        entity_type,
        chapter_min,
        chapter_max,
        limit,
        None,
        query_embedding,
    )
    .await
}

struct SeedHitsBundle {
    hits: Vec<CanonSearchHit>,
    fused_kept: Vec<FusedResult>,
    seed_entity_ids: Vec<String>,
}

fn build_seed_search_hits(
    fused: Vec<FusedResult>,
    maps: &mut LoadedSearchMaps,
    chapter_min: Option<i32>,
    chapter_max: Option<i32>,
    entity_type_norm: Option<&str>,
    pov_norm: Option<&str>,
    top_k: usize,
) -> SeedHitsBundle {
    let mut hits = Vec::with_capacity(top_k);
    let mut fused_kept = Vec::with_capacity(top_k);
    let mut seed_entity_ids = Vec::new();
    for item in fused {
        let hit_opt = if let Some(ent) = maps.entities.remove(&item.id) {
            let ent_id = ent.id.clone();
            let built = build_entity_hit(ent, item.decayed_score);
            if built.is_some() {
                seed_entity_ids.push(ent_id);
            }
            built
        } else if let Some(ep) = maps.episodes.remove(&item.id) {
            build_episode_hit(ep, item.decayed_score)
        } else if let Some(edge) = maps.edges.remove(&item.id) {
            if is_txn_retracted(&edge, None) || !edge_visible_to_pov(&edge, pov_norm) {
                None
            } else {
                build_edge_hit(edge, item.decayed_score)
            }
        } else {
            None
        };
        let Some(hit) = hit_opt else {
            continue;
        };
        if !hit_matches_filters(&hit, chapter_min, chapter_max, entity_type_norm) {
            continue;
        }
        hits.push(hit);
        fused_kept.push(item);
        if hits.len() >= top_k {
            break;
        }
    }
    SeedHitsBundle {
        hits,
        fused_kept,
        seed_entity_ids,
    }
}

async fn append_graph_neighbor_hits(
    search: &CanonSearch,
    neighbor_ids: &[String],
    hits: &mut Vec<CanonSearchHit>,
    chapter_min: Option<i32>,
    chapter_max: Option<i32>,
    entity_type_norm: Option<&str>,
    top_k: usize,
) -> Result<bool, String> {
    if hits.len() >= top_k || neighbor_ids.is_empty() {
        return Ok(false);
    }
    let neighbor_set: HashSet<String> = neighbor_ids.iter().cloned().collect();
    let existing_ids: HashSet<String> = hits.iter().map(|h| h.id.clone()).collect();
    let base_score = hits.last().map(|h| h.score * 0.5).unwrap_or(0.25);
    let (rows, mut degraded) =
        load_raw_rows_by_ids(search, CANON_TABLE_ENTITIES, &neighbor_set).await?;
    for json in rows {
        if hits.len() >= top_k {
            break;
        }
        let ent = match serde_json::from_str::<CanonEntity>(&json) {
            Ok(ent) => ent,
            Err(err) => {
                log::warn!("[canon] failed to hydrate neighbor CanonEntity row (degraded): {err}");
                degraded = true;
                continue;
            }
        };
        if existing_ids.contains(&ent.id) {
            continue;
        }
        let Some(hit) = build_entity_hit(ent, base_score) else {
            continue;
        };
        if hit_matches_filters(&hit, chapter_min, chapter_max, entity_type_norm) {
            hits.push(hit);
        }
    }
    Ok(degraded)
}

async fn recall_fts_all_tables(
    search: &CanonSearch,
    trimmed: &str,
    entity_type_norm: Option<&str>,
    recall_limit: usize,
) -> (Vec<RecallItem>, bool) {
    if trimmed.is_empty() {
        return (Vec::new(), false);
    }
    let recall = |tbl, kind| recall_table_fts_or_like(search, tbl, kind, trimmed, recall_limit);
    match entity_type_norm {
        Some("episode") => recall(CanonFtsTable::Episodes, "episode").await,
        Some("edge") => recall(CanonFtsTable::Edges, "edge").await,
        _ => {
            let ((mut entities, d1), (episodes, d2), (edges, d3)) = tokio::join!(
                recall(CanonFtsTable::Entities, "entity"),
                recall(CanonFtsTable::Episodes, "episode"),
                recall(CanonFtsTable::Edges, "edge"),
            );
            entities.extend(episodes);
            entities.extend(edges);
            (entities, d1 || d2 || d3)
        }
    }
}

/// 带显式 `budget_ms` 图邻域硬预算的混合检索入口（MOD-06-rust；不含外部向量，向后兼容）。
#[allow(clippy::too_many_arguments)]
pub async fn canon_search_with_budget_impl(
    state: &CanonCommandState,
    project_id: String,
    query: String,
    entity_type: Option<String>,
    chapter_min: Option<i32>,
    chapter_max: Option<i32>,
    limit: Option<usize>,
    budget_ms: Option<u64>,
) -> Result<CanonSearchResponse, String> {
    canon_search_with_budget_and_embedding_impl(
        state,
        project_id,
        query,
        entity_type,
        chapter_min,
        chapter_max,
        limit,
        budget_ms,
        None,
    )
    .await
}

#[allow(clippy::too_many_arguments)]
fn build_search_cache_key(
    trimmed: &str,
    entity_type_norm: Option<&str>,
    chapter_min: Option<i32>,
    chapter_max: Option<i32>,
    top_k: usize,
    vec_hash: Option<String>,
    pov_norm: Option<&str>,
    rev: u64,
) -> CacheKey {
    CacheKey {
        filter_canonical: serde_json::json!({
            "q": trimmed.to_lowercase(),
            "entity_type": entity_type_norm,
            "chapter_min": chapter_min,
            "chapter_max": chapter_max,
            "limit": top_k,
            "vec_hash": vec_hash,
            "pov": pov_norm,
        })
        .to_string(),
        at_chapter: chapter_max,
        canon_revision: rev,
    }
}

/// 统一混合检索入口（向后兼容签名，不含 POV 过滤）。
#[allow(clippy::too_many_arguments)]
pub async fn canon_search_with_budget_and_embedding_impl(
    state: &CanonCommandState,
    project_id: String,
    query: String,
    entity_type: Option<String>,
    chapter_min: Option<i32>,
    chapter_max: Option<i32>,
    limit: Option<usize>,
    budget_ms: Option<u64>,
    query_embedding: Option<Vec<f32>>,
) -> Result<CanonSearchResponse, String> {
    canon_search_with_pov_impl(
        state,
        project_id,
        query,
        entity_type,
        chapter_min,
        chapter_max,
        limit,
        budget_ms,
        query_embedding,
        None,
    )
    .await
}

/// 统一混合检索核心：FTS 全表 + 实体向量 RRF 融合 + 服务端 `known_by` POV 过滤 + 图邻域硬预算扩展 + revision 缓存。
#[allow(clippy::too_many_arguments)]
pub async fn canon_search_with_pov_impl(
    state: &CanonCommandState,
    project_id: String,
    query: String,
    entity_type: Option<String>,
    chapter_min: Option<i32>,
    chapter_max: Option<i32>,
    limit: Option<usize>,
    budget_ms: Option<u64>,
    query_embedding: Option<Vec<f32>>,
    pov_character: Option<String>,
) -> Result<CanonSearchResponse, String> {
    let trimmed = query.trim();
    let top_k = limit.unwrap_or(10).clamp(1, 50);

    let store = CanonStore::open(&project_id).await?;
    if !state.is_loaded(&project_id) {
        state.lazy_load_revision(&project_id, &store).await?;
    }
    let rev = state.current_revision(&project_id);

    let has_embedding = query_embedding.as_ref().is_some_and(|v| !v.is_empty());
    if trimmed.is_empty() && !has_embedding {
        return Ok(CanonSearchResponse {
            hits: Vec::new(),
            cache_hit: false,
            max_revision: rev,
            graph_truncated: false,
            truncation_reason: None,
            degraded: false,
        });
    }

    let entity_type_norm = entity_type
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_lowercase);
    let pov_norm = pov_character
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let vec_hash = embedding_cache_hash(query_embedding.as_deref());
    let cache_key = build_search_cache_key(
        trimmed,
        entity_type_norm.as_deref(),
        chapter_min,
        chapter_max,
        top_k,
        vec_hash,
        pov_norm,
        rev,
    );

    if budget_ms != Some(0) {
        if let Some(hits) = state.get_cached_search(&project_id, &cache_key) {
            return Ok(CanonSearchResponse {
                hits,
                cache_hit: true,
                max_revision: rev,
                graph_truncated: false,
                truncation_reason: None,
                degraded: false,
            });
        }
    }

    let search = CanonSearch::from_connection(&project_id, store.db.clone());
    let recall_limit = (top_k * 4).clamp(20, 200);
    let ((all_fts, fts_degraded), (vec_hits, vec_degraded)) = tokio::join!(
        recall_fts_all_tables(&search, trimmed, entity_type_norm.as_deref(), recall_limit),
        async {
            if let Some(emb) = query_embedding.as_deref().filter(|v| !v.is_empty()) {
                match crate::canon::backfill::recall_canon_vectors(
                    &project_id,
                    emb,
                    entity_type_norm.as_deref(),
                    chapter_max,
                    recall_limit,
                )
                .await
                {
                    Ok(hits) => (hits, false),
                    Err(e) => {
                        log::warn!(
                            "[canon] recall_canon_vectors failed for '{project_id}' (degraded, skipping cache): {e}"
                        );
                        (Vec::new(), true)
                    }
                }
            } else {
                (Vec::new(), false)
            }
        }
    );

    let fused = CanonSearchEngine::default().search(&all_fts, &vec_hits, chapter_max, recall_limit);
    let mut maps = load_search_maps(&search, &fused).await?;
    let maps_degraded = maps.degraded;
    let mut bundle = build_seed_search_hits(
        fused,
        &mut maps,
        chapter_min,
        chapter_max,
        entity_type_norm.as_deref(),
        pov_norm,
        top_k,
    );

    let allow_entity_graph = !matches!(entity_type_norm.as_deref(), Some("episode") | Some("edge"));
    let graph_outcome = if allow_entity_graph {
        expand_graph_neighborhood_within_budget(
            &store,
            &bundle.seed_entity_ids,
            chapter_max,
            budget_ms,
            pov_norm,
        )
        .await
    } else {
        GraphExpansionOutcome {
            neighbor_ids: Vec::new(),
            truncated: false,
            reason: None,
        }
    };

    let neighbor_degraded = append_graph_neighbor_hits(
        &search,
        &graph_outcome.neighbor_ids,
        &mut bundle.hits,
        chapter_min,
        chapter_max,
        entity_type_norm.as_deref(),
        top_k,
    )
    .await?;

    // DEF-044: 任一检索/水合阶段发生错误降级时禁止将不完整/空结果写入 revision 缓存，防止永久投毒。
    let degraded = fts_degraded || vec_degraded || maps_degraded || neighbor_degraded;
    if !graph_outcome.truncated && !degraded {
        state.put_cached_search(
            &project_id,
            cache_key,
            bundle.fused_kept,
            bundle.hits.clone(),
        );
    }

    Ok(CanonSearchResponse {
        hits: bundle.hits,
        cache_hit: false,
        max_revision: rev,
        graph_truncated: graph_outcome.truncated,
        truncation_reason: graph_outcome.reason,
        degraded,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::canon::backfill::CANON_TABLE_VECTORS;
    use crate::commands::vectorstore_ann::get_or_connect_db;
    use std::path::PathBuf;

    fn tmp_canon_core_project() -> PathBuf {
        use std::sync::atomic::{AtomicU64, Ordering};
        static COUNTER: AtomicU64 = AtomicU64::new(0);
        let ts = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let id = COUNTER.fetch_add(1, Ordering::SeqCst);
        let p =
            std::env::temp_dir().join(format!("niko-canon-core-{}-{ts}-{id}", std::process::id()));
        std::fs::create_dir_all(&p).unwrap();
        p
    }

    #[test]
    fn canon_entity_embedding_serde_is_backwards_compatible() {
        let legacy_json = serde_json::json!({
            "id": "ent-legacy",
            "type": "character",
            "canonical_name": "林渊",
            "first_seen_chapter": 1
        });
        let decoded: CanonEntity = serde_json::from_value(legacy_json).expect("legacy entity json");
        assert!(decoded.embedding.is_none());

        let encoded = serde_json::to_value(&decoded).expect("serialize without embedding");
        assert!(encoded.get("embedding").is_none());

        let mut with_vec = decoded;
        with_vec.embedding = Some(vec![0.25, -0.75]);
        let with_vec_json = serde_json::to_string(&with_vec).expect("serialize with embedding");
        let roundtrip: CanonEntity = serde_json::from_str(&with_vec_json).expect("roundtrip");
        assert_eq!(roundtrip.embedding, Some(vec![0.25, -0.75]));
    }

    #[tokio::test]
    async fn canon_upsert_entities_persists_canon_vectors_and_recalls_via_hybrid_search() {
        let dir = tmp_canon_core_project();
        let pp = dir.to_string_lossy().to_string();
        let state = CanonCommandState::default();

        let mut vec_ent = CanonEntity::new("ent-vec-upsert", "character", "顾清河", 3);
        vec_ent.wish = vec!["隐居南山药谷".into()];
        let mut emb = vec![0.0_f32; 32];
        emb[7] = 3.5;
        vec_ent.embedding = Some(emb.clone());

        let mut zero_norm_ent = CanonEntity::new("ent-zero-vec", "location", "青石镇", 2);
        zero_norm_ent.embedding = Some(vec![0.0_f32; 32]);

        let no_vec_ent = CanonEntity::new("ent-no-vec", "item", "古铜铃", 1);

        let write = canon_upsert_entities_impl(
            &state,
            pp.clone(),
            vec![vec_ent, zero_norm_ent, no_vec_ent],
        )
        .await
        .expect("upsert entities with optional embeddings");
        assert_eq!(write.upserted, 3);
        assert_eq!(write.max_revision, 1);

        // 验证 canon_vectors 已落盘且仅写入有效非零向量行。
        let db = get_or_connect_db(&pp).await.expect("connect lancedb");
        let vec_tbl = db
            .open_table(CANON_TABLE_VECTORS)
            .execute()
            .await
            .expect("canon_vectors table created");
        assert_eq!(vec_tbl.count_rows(None).await.expect("count rows"), 1);

        // 无 query_embedding 时，无关关键词 FTS 返回空；传入 query_embedding 时召回实体与向量分。
        let fts_only = canon_search_with_budget_and_embedding_impl(
            &state,
            pp.clone(),
            "完全无关语义探针".into(),
            None,
            None,
            None,
            Some(10),
            Some(500),
            None,
        )
        .await
        .expect("fts only search");
        assert!(fts_only.hits.is_empty());

        let hybrid = canon_search_with_budget_and_embedding_impl(
            &state,
            pp.clone(),
            "完全无关语义探针".into(),
            None,
            None,
            None,
            Some(10),
            Some(500),
            Some(emb),
        )
        .await
        .expect("hybrid vector search");
        assert!(!hybrid.cache_hit);
        assert_eq!(hybrid.hits.len(), 1);
        assert_eq!(hybrid.hits[0].id, "ent-vec-upsert");
        assert_eq!(hybrid.hits[0].kind, "entity");
        assert!(hybrid.hits[0].score > 0.0);

        let _ = std::fs::remove_dir_all(&dir);
    }
}
