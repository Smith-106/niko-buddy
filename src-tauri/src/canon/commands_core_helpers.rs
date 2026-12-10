// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

//! Canon 命令核心辅助模块：后台自动压实防重入、多表 FTS/LIKE 召回与带硬预算的图邻域扩展。

use std::collections::HashSet;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

use crate::canon::bitemporal::BitemporalFilter;
use crate::canon::commands::CanonCommandState;
use crate::canon::commands_types::{edge_visible_to_pov, GraphExpansionOutcome};
use crate::canon::search::{
    CanonFtsTable, CanonGraph, CanonSearch, DEFAULT_GRAPH_BUDGET_MS, DEFAULT_GRAPH_MAX_NODES,
};
use crate::canon::search_scoring::RecallItem;
use crate::canon::store::CanonStore;
use crate::canon::types::CanonEdgeFilter;

use super::namespaced_recall_id;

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
    store: CanonStore,
    context: &'static str,
) {
    let Some(flag) = state.try_acquire_compaction_flag(project_id) else {
        return;
    };
    tokio::spawn(async move {
        let _flag_guard = CompactionFlagGuard(flag);
        if let Err(err) = store.compact_tables().await {
            log::warn!("[canon] background auto-compaction failed after {context}: {err}");
        }
    });
}

fn is_missing_fts_index_error(err: &str) -> bool {
    let lower = err.to_lowercase();
    lower.contains("fts") || lower.contains("index") || lower.contains("not found")
}

/// 判断查询词是否仅由 CJK 汉字与空白构成。
/// 对于纯 CJK 查询，`tokenize_fts_cjk` 索引已覆盖全部 unigram + bigram 且
/// `fts_query_with_status` 已自动补扫 legacy NULL `fts_text` 行，
/// 当 FTS 正常无降级返回空时无需再执行全表 `LIKE` 扫描。
fn is_cjk_only_query(query: &str) -> bool {
    let mut has_cjk = false;
    for ch in query.chars() {
        if ch.is_whitespace() {
            continue;
        }
        if matches!(
            ch,
            '\u{4E00}'..='\u{9FFF}' | '\u{3400}'..='\u{4DBF}' | '\u{F900}'..='\u{FAFF}'
        ) {
            has_cjk = true;
        } else {
            return false;
        }
    }
    has_cjk
}

async fn recall_table_fts_or_like(
    search: &CanonSearch,
    table: CanonFtsTable,
    kind: &str,
    query: &str,
    recall_limit: usize,
) -> (Vec<RecallItem>, bool) {
    let (items, degraded) = match search
        .fts_query_with_status(table, query, recall_limit)
        .await
    {
        Ok((v, fts_deg)) if !v.is_empty() => (v, fts_deg),
        Ok((v, false)) if is_cjk_only_query(query) => (v, false),
        Ok((_, fts_deg)) => match search
            .fts_query_like_with_status(table, query, recall_limit)
            .await
        {
            Ok((v, like_deg)) => (v, fts_deg || like_deg),
            Err(err) => {
                log::warn!("[canon] fts_query_like failed on {kind} (degraded): {err}");
                (Vec::new(), true)
            }
        },
        Err(fts_err) => {
            let fts_unexpected = !is_missing_fts_index_error(&fts_err);
            match search
                .fts_query_like_with_status(table, query, recall_limit)
                .await
            {
                Ok((v, like_deg)) => {
                    if fts_unexpected {
                        log::warn!(
                            "[canon] fts_query failed on {kind}, fell back to LIKE (degraded): {fts_err}"
                        );
                    }
                    (v, fts_unexpected || like_deg)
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

pub(super) async fn recall_fts_all_tables(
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
        Some("world_fact" | "motivation" | "arc" | "foreshadow" | "hook" | "attribute") => {
            // 细分边类型命中 `edge.edge_kind`（也兼容同名实体子类型），无需扫描 episodes 表。
            let ((mut entities, d1), (edges, d2)) = tokio::join!(
                recall(CanonFtsTable::Entities, "entity"),
                recall(CanonFtsTable::Edges, "edge"),
            );
            entities.extend(edges);
            (entities, d1 || d2)
        }
        Some(_) => {
            // 指定为 "entity" 或具体实体类型（character/location/item 等）时仅查 entities 表，
            // 避免在 episodes/edges 上触发无意义的跨表 FTS 与全表 LIKE 扫描。
            recall(CanonFtsTable::Entities, "entity").await
        }
        None => {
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

pub(super) async fn expand_graph_neighborhood_within_budget(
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
