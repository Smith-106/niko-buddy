// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

//! Canon 命令核心辅助模块：后台自动压实防重入与带硬预算的图邻域扩展（引擎无关）。

use std::collections::HashSet;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

use crate::canon::backend::CanonStorageBackend;
use crate::canon::bitemporal::BitemporalFilter;
use crate::canon::commands::CanonCommandState;
use crate::canon::commands_types::{edge_visible_to_pov, GraphExpansionOutcome};
use crate::canon::search::{CanonGraph, DEFAULT_GRAPH_BUDGET_MS, DEFAULT_GRAPH_MAX_NODES};
use crate::canon::types::CanonEdgeFilter;

/// 后台自动压实 RAII 标志守卫：无论完成、出错还是取消，退出时必复位 `false`。
struct CompactionFlagGuard(Arc<AtomicBool>);

impl Drop for CompactionFlagGuard {
    fn drop(&mut self) {
        self.0.store(false, Ordering::Release);
    }
}

/// 异步触发后台 best-effort `compact_tables()`（须在释放 `project_locks` 后调用，按项目防重入）。
pub(super) fn spawn_background_compaction(
    state: &CanonCommandState,
    project_id: &str,
    backend: Arc<dyn CanonStorageBackend>,
    context: &'static str,
) {
    let Some(flag) = state.try_acquire_compaction_flag(project_id) else {
        return;
    };
    tokio::spawn(async move {
        let _flag_guard = CompactionFlagGuard(flag);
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
