// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

//! Canon 命令核心辅助模块：后台自动压实防重入与带硬预算的图邻域扩展（引擎无关）。

use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

use crate::canon::backend::CanonStorageBackend;
use crate::canon::bitemporal::{
    score_fused_with_temporal_proximity, BitemporalFilter, TemporalProximityConfig,
};
use crate::canon::commands::CanonCommandState;
use crate::canon::commands_types::{edge_visible_to_pov, GraphExpansionOutcome};
use crate::canon::search::{CanonGraph, DEFAULT_GRAPH_BUDGET_MS, DEFAULT_GRAPH_MAX_NODES};
use crate::canon::search_scoring::{
    channel_separated_temporal_score, FusedAccum, FusedResult, SearchConfig,
};
use crate::canon::types::{CanonEdge, CanonEdgeFilter};

/// Stage 4（双时态时间紧密度 + 通道分离评分）：
/// 结合已水合边表执行双时态有效性加权，并经 `channel_separated_temporal_score` 防止远古高语义伏笔被乘性衰减压杀；
/// 结果按 `(decayed_score DESC, id ASC)` 确定性排序。
pub(super) fn score_stage4_bitemporal_channel_separated(
    stage2: Vec<(String, FusedAccum)>,
    edges: &HashMap<String, CanonEdge>,
    chapter_max: Option<i32>,
    cfg: &SearchConfig,
) -> Vec<FusedResult> {
    let accum: HashMap<String, FusedAccum> = stage2.into_iter().collect();
    let prox_cfg = TemporalProximityConfig::from_decay(cfg.decay_alpha, cfg.decay_beta);
    let mut scored = score_fused_with_temporal_proximity(
        accum,
        edges,
        chapter_max,
        None,
        &prox_cfg,
        cfg.decay_alpha,
        cfg.decay_beta,
    );
    for item in &mut scored {
        let temporal_weight = if item.fusion_score > 0.0 {
            item.decayed_score / item.fusion_score
        } else {
            0.0
        };
        item.decayed_score = channel_separated_temporal_score(item.fusion_score, temporal_weight);
    }
    scored.sort_by(|a, b| {
        b.decayed_score
            .partial_cmp(&a.decayed_score)
            .unwrap_or(std::cmp::Ordering::Equal)
            .then_with(|| a.id.cmp(&b.id))
    });
    scored
}

/// 后台自动压实 RAII 标志守卫：无论完成、出错还是取消，退出时必复位 `false`。
struct CompactionFlagGuard(Arc<AtomicBool>);

impl Drop for CompactionFlagGuard {
    fn drop(&mut self) {
        self.0.store(false, Ordering::Release);
    }
}

/// 异步触发后台 best-effort `compact_tables()`（须在释放当前 `project_locks` 守卫后调用，
/// 按项目防重入；后台任务执行压实前会重新获取 `state.write_lock(project_id)` 以与并发写串行化）。
pub(super) fn spawn_background_compaction(
    state: &CanonCommandState,
    project_id: &str,
    backend: Arc<dyn CanonStorageBackend>,
    context: &'static str,
) {
    let Some(flag) = state.try_acquire_compaction_flag(project_id) else {
        return;
    };
    let write_lock = state.write_lock(project_id);
    tokio::spawn(async move {
        let _flag_guard = CompactionFlagGuard(flag);
        let _write_guard = write_lock.lock().await;
        if let Err(err) = backend.compact_tables().await {
            log::warn!("[canon] background auto-compaction failed after {context}: {err}");
        }
    });
}

pub(super) async fn expand_graph_neighborhood_within_budget(
    backend: &dyn CanonStorageBackend,
    seed_entity_ids: &[String],
    chapter_max: Option<i32>,
    budget_ms: Option<u64>,
    pov_norm: Option<&str>,
    include_story_invalidated: bool,
) -> GraphExpansionOutcome {
    let effective_budget_ms = budget_ms.unwrap_or(DEFAULT_GRAPH_BUDGET_MS);
    if effective_budget_ms == 0 {
        return GraphExpansionOutcome {
            neighbor_ids: Vec::new(),
            truncated: true,
            reason: Some("graph neighborhood search exceeded 0ms budget".to_string()),
            temporal_index_unavailable: false,
            temporal_index_error: None,
        };
    }
    if seed_entity_ids.is_empty() {
        return GraphExpansionOutcome {
            neighbor_ids: Vec::new(),
            truncated: false,
            reason: None,
            temporal_index_unavailable: false,
            temporal_index_error: None,
        };
    }

    let started = std::time::Instant::now();
    let budget = std::time::Duration::from_millis(effective_budget_ms);
    let mut edges = match backend
        .query_edges_bitemporal(
            &CanonEdgeFilter {
                valid_at_chapter: chapter_max,
                include_invalidated: if include_story_invalidated {
                    Some(true)
                } else {
                    None
                },
                ..Default::default()
            },
            &BitemporalFilter {
                at_chapter: chapter_max,
                include_story_invalidated,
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
                temporal_index_unavailable: true,
                temporal_index_error: Some(err),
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
            temporal_index_unavailable: false,
            temporal_index_error: None,
        };
    }
    if edges.is_empty() {
        return GraphExpansionOutcome {
            neighbor_ids: Vec::new(),
            truncated: false,
            reason: None,
            temporal_index_unavailable: false,
            temporal_index_error: None,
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
        temporal_index_unavailable: false,
        temporal_index_error: None,
    }
}
