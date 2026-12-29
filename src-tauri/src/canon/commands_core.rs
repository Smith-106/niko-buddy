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
use std::sync::Arc;

use futures::{StreamExt, TryStreamExt};

use crate::canon::backend::CanonStorageBackend;
use crate::canon::backfill::partition_canon_vector_updates;
use crate::canon::bitemporal::{classify_bitemporal, BitemporalValidity, TemporalIndexStatus};
use crate::canon::search_scoring::{
    filter_and_rank_arm, stage2_pure_rrf_candidates, FusedResult, SearchConfig,
};
use crate::canon::types::{
    CanonEdge, CanonEdgeFilter, CanonEntity, CanonEpisode, CanonEvent, SupersedeRequest,
    CANON_TABLE_EDGES, CANON_TABLE_ENTITIES, CANON_TABLE_EPISODES,
};
use crate::err_ctx::ResultCtxExt;

#[path = "commands_core_helpers.rs"]
mod core_helpers;
use core_helpers::{
    expand_graph_neighborhood_within_budget, score_stage4_bitemporal_channel_separated,
    spawn_background_compaction,
};

use super::commands::CanonCommandState;
pub(crate) use super::commands_types::edge_visible_to_pov;
use super::commands_types::{
    build_search_cache_key, embedding_cache_hash, hit_matches_filters, GraphExpansionOutcome,
};
pub use super::commands_types::{
    CanonFactsKnownByResponse, CanonQueryBatchResponse, CanonQueryEpisodesResponse,
    CanonQueryResponse, CanonSearchHit, CanonSearchResponse, CanonSupersedeResponse,
    CanonUpsertEntitiesResponse, CanonWriteResponse,
};

// ──────────────────────────────────────────────────────────────────────────
// 核心逻辑（与 `#[tauri::command]` 分离，便于 `cargo test` 直测）
// ──────────────────────────────────────────────────────────────────────────

/// 按 filter 查询边（时态 + 认知轴过滤，经由 [`CanonStorageBackend`] 多态执行）。
pub(crate) async fn canon_query_with_backend(
    state: &CanonCommandState,
    project_id: String,
    filter: CanonEdgeFilter,
    backend: Arc<dyn CanonStorageBackend>,
) -> Result<CanonQueryResponse, String> {
    if !state.is_loaded(&project_id) {
        state
            .lazy_load_revision(&project_id, backend.as_ref())
            .await?;
    }
    let (edges, total) = if filter.offset.is_some() {
        backend.query_edges_paged(&filter).await?
    } else {
        let edges = backend.query_edges(&filter).await?;
        let total = edges.len();
        (edges, total)
    };
    Ok(CanonQueryResponse {
        edges,
        total,
        max_revision: state.current_revision(&project_id),
    })
}

/// 按 filter 查询边（时态 + 认知轴过滤，T11 结构化路径）。
///
/// DEBT-20260820-13 偿还：首次访问时从持久化存储延迟加载 revision。
pub async fn canon_query_impl(
    state: &CanonCommandState,
    project_id: String,
    filter: CanonEdgeFilter,
) -> Result<CanonQueryResponse, String> {
    let backend = state.open_backend(&project_id).await?;
    canon_query_with_backend(state, project_id, filter, backend).await
}

async fn query_single_edge_filter(
    backend: &dyn CanonStorageBackend,
    filter: &CanonEdgeFilter,
) -> Result<(Vec<CanonEdge>, usize), String> {
    // v2.8 P1-2 路由（与 canon_query_impl 同一规则）：offset = Some → paged。
    if filter.offset.is_some() {
        backend.query_edges_paged(filter).await
    } else {
        let edges = backend.query_edges(filter).await?;
        let total = edges.len();
        Ok((edges, total))
    }
}

/// 多查询单次 invoke：批量 filter → 批量结果（复用已打开的后端并有界并发执行，严格保序）。
///
/// DEBT-20260820-13 偿还：首次访问时从持久化存储延迟加载 revision。
pub async fn canon_query_batch_impl(
    state: &CanonCommandState,
    project_id: String,
    filters: Vec<CanonEdgeFilter>,
) -> Result<CanonQueryBatchResponse, String> {
    let backend = state.open_backend(&project_id).await?;
    if !state.is_loaded(&project_id) {
        state
            .lazy_load_revision(&project_id, backend.as_ref())
            .await?;
    }
    let pairs: Vec<(Vec<CanonEdge>, usize)> = if filters.len() <= 1 {
        let mut out = Vec::with_capacity(filters.len());
        for f in &filters {
            out.push(query_single_edge_filter(backend.as_ref(), f).await?);
        }
        out
    } else {
        let backend_ref = backend.as_ref();
        let futs = filters
            .into_iter()
            .map(|f| async move { query_single_edge_filter(backend_ref, &f).await });
        futures::stream::iter(futs)
            .buffered(8)
            .try_collect()
            .await?
    };
    let mut results = Vec::with_capacity(pairs.len());
    let mut totals = Vec::with_capacity(pairs.len());
    for (edges, total) in pairs {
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
    let backend = state.open_backend(&project_id).await?;
    if !state.is_loaded(&project_id) {
        state
            .lazy_load_revision(&project_id, backend.as_ref())
            .await?;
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
    let (edges, total) = backend.query_edges_paged(&filter).await?;
    Ok(CanonFactsKnownByResponse {
        edges,
        total,
        max_revision: state.current_revision(&project_id),
    })
}

/// 幂等摄取 episode（写路径：串行化 + revision 自增，经由 [`CanonStorageBackend`] 多态执行）。
pub(crate) async fn canon_ingest_episode_with_backend(
    state: &CanonCommandState,
    project_id: String,
    episode: CanonEpisode,
    backend: Arc<dyn CanonStorageBackend>,
) -> Result<CanonWriteResponse, String> {
    let lock = state.write_lock(&project_id);
    let _guard = lock.lock().await;
    // M2-01：重启后首次写前先懒加载磁盘 revision，防止从 0 自增回退覆盖持久化 revision。
    if !state.is_loaded(&project_id) {
        state
            .lazy_load_revision(&project_id, backend.as_ref())
            .await?;
    }
    let next_revision = state.current_revision(&project_id) + 1;
    let pre_episodes_version = backend
        .table_version(crate::canon::types::CANON_TABLE_EPISODES)
        .await?;
    let inserted = match backend.ingest_episode(episode).await {
        Ok(v) => v,
        Err(err) => {
            state.invalidate_project(&project_id);
            return Err(err);
        }
    };
    if let Err(err) = backend.save_revision(next_revision).await {
        let rb = backend
            .rollback_table_version(
                crate::canon::types::CANON_TABLE_EPISODES,
                pre_episodes_version,
                "canon_ingest_episode_with_backend/save_rev_err",
            )
            .await;
        state.invalidate_project(&project_id);
        return Err(match rb {
            Ok(()) => err,
            Err(rb_err) => format!("{err}; {rb_err}"),
        });
    }
    state.set_revision(&project_id, next_revision);
    let should_compact = inserted && state.record_writes_and_should_compact(&project_id, 1);
    drop(_guard);
    if should_compact {
        spawn_background_compaction(state, &project_id, backend, "ingest_episode");
    }
    Ok(CanonWriteResponse {
        inserted,
        max_revision: next_revision,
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
    let backend = state.open_backend(&project_id).await?;
    canon_ingest_episode_with_backend(state, project_id, episode, backend).await
}

/// 批量 supersede（写路径：串行化 + revision 自增）。
///
/// DEBT-20260820-13 偿还：写后 revision 持久化到 store meta 表。
/// §B 写放大 guard 硬上限：单次 supersede 触达的旧边 + 新边总边数。
/// 早于 write_lock 早拒（零锁开销），防止超大批量 supersede 触发海量
/// 边变更 + 审计事件写入的写放大（P2 护栏，防爆半径）。
pub(crate) const CANON_SUPERSEDE_HARD_CAP: usize = 4096;

fn check_supersede_hard_cap(request: &SupersedeRequest) -> Result<(), String> {
    let total = request.old_edge_ids.len() + request.new_edges.len();
    if total > CANON_SUPERSEDE_HARD_CAP {
        return Err(format!(
            "supersede too large: {total} edges (old {} + new {}) exceeds hard cap {CANON_SUPERSEDE_HARD_CAP}",
            request.old_edge_ids.len(),
            request.new_edges.len(),
        ));
    }
    Ok(())
}

pub(crate) async fn canon_supersede_edges_with_backend(
    state: &CanonCommandState,
    project_id: String,
    request: SupersedeRequest,
    backend: Arc<dyn CanonStorageBackend>,
) -> Result<CanonSupersedeResponse, String> {
    // §B 写放大 guard：命令入口早拒（早于 write_lock，零锁开销）
    check_supersede_hard_cap(&request)?;
    let lock = state.write_lock(&project_id);
    let _guard = lock.lock().await;
    // M2-01：重启后首次写前先懒加载磁盘 revision，确保 next_revision 与 recorded_revision 严格单调递增。
    if !state.is_loaded(&project_id) {
        state
            .lazy_load_revision(&project_id, backend.as_ref())
            .await?;
    }
    // 入口早检新边时态不变量，避免在非法请求上追加无效审计事件。
    for e in &request.new_edges {
        crate::canon::types::validate_edge_temporal(e).ctx("invalid new edge temporal bounds")?;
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
    let pre_events_version = backend
        .table_version(crate::canon::types::CANON_TABLE_EVENTS)
        .await?;
    let pre_edges_version = backend
        .table_version(crate::canon::types::CANON_TABLE_EDGES)
        .await?;
    let mut ev = CanonEvent::new_supersede(next_revision, &request);
    if let Err(err) = backend.append_canon_event(&mut ev).await {
        state.invalidate_project(&project_id);
        return Err(err);
    }
    let result = match backend.supersede_edges(request).await {
        Ok(r) => r,
        Err(err) => {
            let rb = backend
                .rollback_table_version(
                    crate::canon::types::CANON_TABLE_EVENTS,
                    pre_events_version,
                    "canon_supersede_edges_impl/supersede_err",
                )
                .await;
            state.invalidate_project(&project_id);
            return Err(match rb {
                Ok(()) => err,
                Err(rb_err) => format!("{err}; {rb_err}"),
            });
        }
    };
    if let Err(err) = backend.save_revision(next_revision).await {
        let mut rb_errs = Vec::new();
        if let Err(e) = backend
            .rollback_table_version(
                crate::canon::types::CANON_TABLE_EDGES,
                pre_edges_version,
                "canon_supersede_edges_impl/save_rev_err",
            )
            .await
        {
            rb_errs.push(e);
        }
        if let Err(e) = backend
            .rollback_table_version(
                crate::canon::types::CANON_TABLE_EVENTS,
                pre_events_version,
                "canon_supersede_edges_impl/save_rev_err",
            )
            .await
        {
            rb_errs.push(e);
        }
        state.invalidate_project(&project_id);
        return Err(if rb_errs.is_empty() {
            err
        } else {
            format!("{err}; {}", rb_errs.join("; "))
        });
    }
    state.set_revision(&project_id, next_revision);
    let write_delta = (result.capped + result.inserted) as u64;
    let should_compact =
        write_delta > 0 && state.record_writes_and_should_compact(&project_id, write_delta);
    drop(_guard);
    if should_compact {
        spawn_background_compaction(state, &project_id, backend, "supersede_edges");
    }
    Ok(CanonSupersedeResponse {
        result,
        max_revision: next_revision,
    })
}

pub async fn canon_supersede_edges_impl(
    state: &CanonCommandState,
    project_id: String,
    request: SupersedeRequest,
) -> Result<CanonSupersedeResponse, String> {
    check_supersede_hard_cap(&request)?;
    let backend = state.open_backend(&project_id).await?;
    canon_supersede_edges_with_backend(state, project_id, request, backend).await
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
    let backend = state.open_backend(&project_id).await?;
    if !state.is_loaded(&project_id) {
        state
            .lazy_load_revision(&project_id, backend.as_ref())
            .await?;
    }
    let (episodes, total) = backend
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
    let backend = state.open_backend(&project_id).await?;
    if !state.is_loaded(&project_id) {
        state
            .lazy_load_revision(&project_id, backend.as_ref())
            .await?;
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
    let backend = state.open_backend(&project_id).await?;
    backend.save_divergence_trace(&trace_json).await
}

/// 55 号设计 W2-2 (54⑤ 收尾): 读取 divergence trace JSON (读路径)。
/// 不存在或不可读时返回空字符串 (与 save 对称的审计读接口)。
pub async fn canon_load_divergence_trace_impl(
    state: &CanonCommandState,
    project_id: String,
) -> Result<String, String> {
    let backend = state.open_backend(&project_id).await?;
    backend.load_divergence_trace().await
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
        let backend = state.open_backend(&project_id).await?;
        if !state.is_loaded(&project_id) {
            state
                .lazy_load_revision(&project_id, backend.as_ref())
                .await?;
        }
        return Ok(CanonUpsertEntitiesResponse {
            upserted: 0,
            max_revision: state.current_revision(&project_id),
            vector_sync_warning: None,
            vector_reindex_pending: false,
        });
    }

    let (vector_rows, archived_ids) = partition_canon_vector_updates(&mut entities);

    let lock = state.write_lock(&project_id);
    let _guard = lock.lock().await;

    let backend = state.open_backend(&project_id).await?;
    if !state.is_loaded(&project_id) {
        state
            .lazy_load_revision(&project_id, backend.as_ref())
            .await?;
    }
    let next_revision = state.current_revision(&project_id).saturating_add(1);
    let pre_entities_version = backend
        .table_version(crate::canon::types::CANON_TABLE_ENTITIES)
        .await?;
    let upserted = match backend.upsert_entities(&entities).await {
        Ok(n) => n,
        Err(err) => {
            state.invalidate_project(&project_id);
            return Err(err);
        }
    };
    if let Err(err) = backend.save_revision(next_revision).await {
        let rb = backend
            .rollback_table_version(
                crate::canon::types::CANON_TABLE_ENTITIES,
                pre_entities_version,
                "canon_upsert_entities_impl/save_rev_err",
            )
            .await;
        state.invalidate_project(&project_id);
        return Err(match rb {
            Ok(()) => err,
            Err(rb_err) => format!("{err}; {rb_err}"),
        });
    }
    let (vector_sync_warning, vector_reindex_pending) =
        if !vector_rows.is_empty() || !archived_ids.is_empty() {
            let sync_res = backend
                .sync_entity_vectors(&vector_rows, &archived_ids)
                .await;
            let affected_ids = vector_rows
                .iter()
                .map(|r| r.entity_id.clone())
                .collect::<Vec<_>>();
            crate::canon::store::handle_vector_sync_outcome(
                &project_id,
                next_revision,
                affected_ids,
                &archived_ids,
                sync_res,
            )
            .await
        } else {
            (None, false)
        };
    state.set_revision(&project_id, next_revision);
    let should_compact =
        upserted > 0 && state.record_writes_and_should_compact(&project_id, upserted as u64);
    drop(_guard);
    if should_compact {
        spawn_background_compaction(state, &project_id, backend, "upsert_entities");
    }
    Ok(CanonUpsertEntitiesResponse {
        upserted,
        max_revision: next_revision,
        vector_sync_warning,
        vector_reindex_pending,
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
        temporal_status: None,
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
        temporal_status: None,
    })
}

fn build_edge_hit(
    edge: CanonEdge,
    score: f64,
    temporal_status: BitemporalValidity,
) -> Option<CanonSearchHit> {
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
        temporal_status: Some(temporal_status.as_str().to_string()),
    })
}

struct LoadedSearchMaps {
    entities: HashMap<String, CanonEntity>,
    episodes: HashMap<String, CanonEpisode>,
    edges: HashMap<String, CanonEdge>,
    degraded: bool,
    edges_degraded: bool,
}

async fn load_search_maps(
    backend: &dyn CanonStorageBackend,
    candidate_ids: &[String],
) -> Result<LoadedSearchMaps, String> {
    let mut entity_ids = HashSet::new();
    let mut episode_ids = HashSet::new();
    let mut edge_ids = HashSet::new();
    for id in candidate_ids {
        if let Some((kind, raw_id)) = id.split_once("::") {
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
        backend.load_raw_rows_by_ids(CANON_TABLE_ENTITIES, &entity_ids),
        backend.load_raw_rows_by_ids(CANON_TABLE_EPISODES, &episode_ids),
        backend.load_raw_rows_by_ids(CANON_TABLE_EDGES, &edge_ids),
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
    let mut edges_degraded = edge_deg;
    for json in edge_rows {
        match serde_json::from_str::<CanonEdge>(&json) {
            Ok(edge) => {
                edges.insert(namespaced_recall_id("edge", &edge.id), edge);
            }
            Err(err) => {
                log::warn!("[canon] failed to hydrate CanonEdge row (degraded): {err}");
                degraded = true;
                edges_degraded = true;
            }
        }
    }

    Ok(LoadedSearchMaps {
        entities,
        episodes,
        edges,
        degraded,
        edges_degraded,
    })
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

#[allow(clippy::too_many_arguments)]
fn build_seed_search_hits(
    fused: Vec<FusedResult>,
    maps: &mut LoadedSearchMaps,
    chapter_min: Option<i32>,
    chapter_max: Option<i32>,
    entity_type_norm: Option<&str>,
    pov_norm: Option<&str>,
    include_story_invalidated: bool,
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
            let validity = classify_bitemporal(&edge, chapter_max, None);
            let allowed = match validity {
                BitemporalValidity::Active => true,
                BitemporalValidity::StoryInvalidated => include_story_invalidated,
                BitemporalValidity::TransactionRetracted | BitemporalValidity::NotYetValid => false,
            };
            if !allowed || !edge_visible_to_pov(&edge, pov_norm) {
                None
            } else {
                build_edge_hit(edge, item.decayed_score, validity)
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
    backend: &dyn CanonStorageBackend,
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
    let (rows, mut degraded) = backend
        .load_raw_rows_by_ids(CANON_TABLE_ENTITIES, &neighbor_set)
        .await?;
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

/// 统一混合检索核心（向后兼容签名，默认关闭 `include_story_invalidated` 与 `strict_bitemporal`）。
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
    canon_search_with_bitemporal_impl(
        state,
        project_id,
        query,
        entity_type,
        chapter_min,
        chapter_max,
        limit,
        budget_ms,
        query_embedding,
        pov_character,
        None,
        None,
    )
    .await
}

struct FinalizeGraphSearchParams<'a> {
    state: &'a CanonCommandState,
    backend: &'a dyn CanonStorageBackend,
    project_id: &'a str,
    cache_key: crate::canon::search::CacheKey,
    rev: u64,
    entity_type_norm: Option<&'a str>,
    chapter_min: Option<i32>,
    chapter_max: Option<i32>,
    pov_norm: Option<&'a str>,
    include_invalidated: bool,
    strict_mode: bool,
    budget_ms: Option<u64>,
    top_k: usize,
    base_degraded: bool,
    edges_degraded: bool,
}

async fn finalize_canon_search_with_graph(
    params: FinalizeGraphSearchParams<'_>,
    mut bundle: SeedHitsBundle,
) -> Result<CanonSearchResponse, String> {
    let allow_entity_graph = !matches!(params.entity_type_norm, Some("episode") | Some("edge"));
    // 当基础检索已填满 top_k（或无种子实体且未指定 0ms 截断探针）时跳过全图加载与 BFS 构建；
    // 显式 budget_ms == Some(0) 仍保留截断语义（内部在访问 DB 前立即返回）。
    let need_graph_expansion = allow_entity_graph
        && (params.budget_ms == Some(0)
            || (bundle.hits.len() < params.top_k && !bundle.seed_entity_ids.is_empty()));
    let graph_outcome = if need_graph_expansion {
        expand_graph_neighborhood_within_budget(
            params.backend,
            &bundle.seed_entity_ids,
            params.chapter_max,
            params.budget_ms,
            params.pov_norm,
            params.include_invalidated,
        )
        .await
    } else {
        GraphExpansionOutcome {
            neighbor_ids: Vec::new(),
            truncated: false,
            reason: None,
            temporal_index_unavailable: false,
            temporal_index_error: None,
        }
    };

    let temporal_unavailable = graph_outcome.temporal_index_unavailable || params.edges_degraded;
    if temporal_unavailable && params.strict_mode {
        let detail = graph_outcome
            .temporal_index_error
            .unwrap_or_else(|| "bitemporal edge index degraded or unavailable".to_string());
        return Err(format!("bitemporal_index_unavailable: {detail}"));
    }

    let neighbor_degraded = append_graph_neighbor_hits(
        params.backend,
        &graph_outcome.neighbor_ids,
        &mut bundle.hits,
        params.chapter_min,
        params.chapter_max,
        params.entity_type_norm,
        params.top_k,
    )
    .await?;

    let temporal_index_status = if temporal_unavailable {
        TemporalIndexStatus::Unavailable
    } else {
        TemporalIndexStatus::Verified
    };

    // DEF-044 + W0-8: 任一检索/水合/双时态边索引发生错误降级时禁止将不完整结果写入 revision 缓存。
    let degraded = params.base_degraded || neighbor_degraded || temporal_unavailable;
    if !graph_outcome.truncated && !degraded {
        params.state.put_cached_search(
            params.project_id,
            params.cache_key,
            bundle.fused_kept,
            bundle.hits.clone(),
        );
    }

    Ok(CanonSearchResponse {
        hits: bundle.hits,
        cache_hit: false,
        max_revision: params.rev,
        graph_truncated: graph_outcome.truncated,
        truncation_reason: graph_outcome.reason,
        degraded,
        temporal_index_status: Some(temporal_index_status.as_str().to_string()),
    })
}

/// 统一混合检索核心（W0-8）：FTS 全表 + 实体向量 RRF 融合 + 真双时态拦截与 Fail-Closed 三态契约 + 服务端 `known_by` POV 过滤 + 图邻域硬预算扩展 + revision 缓存。
#[allow(clippy::too_many_arguments)]
pub async fn canon_search_with_bitemporal_impl(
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
    include_story_invalidated: Option<bool>,
    strict_bitemporal: Option<bool>,
) -> Result<CanonSearchResponse, String> {
    let trimmed = query.trim();
    let top_k = limit.unwrap_or(10).clamp(1, 50);
    let include_invalidated = include_story_invalidated.unwrap_or(false);
    let strict_mode = strict_bitemporal.unwrap_or(false);

    let backend = state.open_backend(&project_id).await?;
    if !state.is_loaded(&project_id) {
        state
            .lazy_load_revision(&project_id, backend.as_ref())
            .await?;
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
            temporal_index_status: Some(TemporalIndexStatus::Verified.as_str().to_string()),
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
        include_invalidated,
        strict_mode,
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
                temporal_index_status: Some(TemporalIndexStatus::Verified.as_str().to_string()),
            });
        }
    }

    let recall_limit = (top_k * 4).clamp(20, 200);
    let ((all_fts, fts_degraded), (vec_hits, vec_degraded)) = tokio::join!(
        backend.recall_fts(trimmed, entity_type_norm.as_deref(), recall_limit),
        backend.recall_vectors(
            query_embedding.as_deref(),
            entity_type_norm.as_deref(),
            chapter_max,
            recall_limit,
        )
    );

    // W1-5 四段流水线：Stage 1 Per-Arm 地板过滤与 id 破平局 → Stage 2 纯 RRF 融合
    // → Stage 3 按 ID 回表水合 → Stage 4 双时态通道分离评分与过滤
    let cfg = SearchConfig::default();
    let fts_ranked = filter_and_rank_arm(&all_fts, 0.0);
    let vec_ranked = filter_and_rank_arm(&vec_hits, 0.0);
    let stage2 =
        stage2_pure_rrf_candidates(cfg.rrf_rank_const, &fts_ranked, &vec_ranked, recall_limit);
    let stage2_ids: Vec<String> = stage2.iter().map(|(id, _)| id.clone()).collect();
    let mut maps = load_search_maps(backend.as_ref(), &stage2_ids).await?;
    let fused = score_stage4_bitemporal_channel_separated(stage2, &maps.edges, chapter_max, &cfg);
    let maps_degraded = maps.degraded;
    let edges_degraded = maps.edges_degraded;
    let bundle = build_seed_search_hits(
        fused,
        &mut maps,
        chapter_min,
        chapter_max,
        entity_type_norm.as_deref(),
        pov_norm,
        include_invalidated,
        top_k,
    );

    finalize_canon_search_with_graph(
        FinalizeGraphSearchParams {
            state,
            backend: backend.as_ref(),
            project_id: &project_id,
            cache_key,
            rev,
            entity_type_norm: entity_type_norm.as_deref(),
            chapter_min,
            chapter_max,
            pov_norm,
            include_invalidated,
            strict_mode,
            budget_ms,
            top_k,
            base_degraded: fts_degraded || vec_degraded || maps_degraded,
            edges_degraded,
        },
        bundle,
    )
    .await
}

#[cfg(test)]
#[path = "commands_core_tests.rs"]
mod tests;

#[cfg(test)]
#[path = "commands_core_w3c2_tests.rs"]
mod w3c2_tests;

#[cfg(test)]
#[path = "commands_core_w3c6_tests.rs"]
mod w3c6_tests;

#[cfg(test)]
#[path = "commands_core_w3c7_tests.rs"]
mod w3c7_tests;
