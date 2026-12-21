// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

//! `CanonStore::supersede_edges` 批量预检、封顶回写与定向冲突候选查询辅助模块。

use std::collections::{HashMap, HashSet};

use arrow_array::RecordBatch;
use futures::TryStreamExt;
use lancedb::query::{ExecutableQuery, QueryBase};

use super::{CanonStore, UPSERT_CHUNK_SIZE};
use crate::canon::store_helpers::{
    build_edge_sql_filter, edges_table_has_txn_cols, scan_edge_json_stream,
};
use crate::canon::store_state::{edges_batch_many, read_edges, sql_str};
use crate::canon::types::{CanonEdge, CanonEdgeFilter, Modality};
use crate::err_ctx::ResultCtxExt;

impl CanonStore {
    /// 批量预取并校验所有命中的旧边满足 `cap_chapter >= valid_at`，避免半程部分封顶。
    pub(super) async fn precheck_supersede_old_edges(
        &self,
        table: &lancedb::Table,
        old_edge_ids: &[String],
        cap_chapter: i32,
    ) -> Result<HashMap<String, CanonEdge>, String> {
        let mut old_edges_by_id: HashMap<String, CanonEdge> =
            HashMap::with_capacity(old_edge_ids.len());
        if old_edge_ids.is_empty() {
            return Ok(old_edges_by_id);
        }
        let mut unique_old_ids: Vec<&str> = Vec::with_capacity(old_edge_ids.len());
        let mut seen_old_ids: HashSet<&str> = HashSet::with_capacity(old_edge_ids.len());
        for id in old_edge_ids {
            if seen_old_ids.insert(id.as_str()) {
                unique_old_ids.push(id.as_str());
            }
        }
        for chunk in unique_old_ids.chunks(256) {
            let in_list: Vec<String> = chunk.iter().map(|id| sql_str(id)).collect();
            let batches = table
                .query()
                .only_if(format!("id IN ({})", in_list.join(", ")))
                .execute()
                .await
                .ctx("precheck old edges")?
                .try_collect::<Vec<_>>()
                .await
                .ctx("collect precheck old edges")?;
            for old in read_edges(&batches)? {
                if let Some(valid_at) = old.valid_at.filter(|&v| cap_chapter < v) {
                    return Err(format!(
                        "invalid supersede_edges cap_chapter: edge {} has valid_at {} > cap_chapter {}",
                        old.id, valid_at, cap_chapter
                    ));
                }
                old_edges_by_id.entry(old.id.clone()).or_insert(old);
            }
        }
        Ok(old_edges_by_id)
    }

    /// 计算待封顶旧边并按块 `id IN (...)` 批删 + 单次批写回写变更行。
    pub(super) async fn write_capped_old_edges(
        &self,
        table: &lancedb::Table,
        old_edge_ids: &[String],
        cap_chapter: i32,
        old_edges_by_id: &mut HashMap<String, CanonEdge>,
    ) -> Result<(usize, Vec<String>), String> {
        let mut capped = 0usize;
        let mut missing = Vec::new();
        let mut dirty_old_ids: Vec<String> = Vec::new();
        let mut dirty_old_seen: HashSet<String> = HashSet::new();
        for old_id in old_edge_ids {
            if let Some(edge) = old_edges_by_id.get_mut(old_id) {
                capped += 1;
                if crate::canon::bitemporal::apply_monotonic_story_cap(edge, cap_chapter, None)
                    && dirty_old_seen.insert(old_id.clone())
                {
                    dirty_old_ids.push(old_id.clone());
                }
            } else {
                missing.push(old_id.clone());
            }
        }

        if !dirty_old_ids.is_empty() {
            let mut modified_old_edges: Vec<CanonEdge> = Vec::with_capacity(dirty_old_ids.len());
            for id in &dirty_old_ids {
                if let Some(edge) = old_edges_by_id.remove(id) {
                    modified_old_edges.push(edge);
                }
            }
            let mut prepared_old: Vec<(String, RecordBatch)> = Vec::new();
            for chunk in modified_old_edges.chunks(UPSERT_CHUNK_SIZE) {
                let in_list: Vec<String> = chunk.iter().map(|e| sql_str(&e.id)).collect();
                let delete_filter = format!("id IN ({})", in_list.join(", "));
                let batch = edges_batch_many(chunk)?;
                prepared_old.push((delete_filter, batch));
            }
            for (delete_filter, batch) in prepared_old {
                table
                    .delete(&delete_filter)
                    .await
                    .ctx("edges batch invalidate delete")?;
                table
                    .add(vec![batch])
                    .execute()
                    .await
                    .ctx("edges batch invalidate re-add")?;
            }
        }
        Ok((capped, missing))
    }

    /// 仅定向查询 `classify_conflict` 所需的候选旧边，避免 `CanonEdgeFilter::default()` 全表扫。
    pub(super) async fn query_supersede_conflict_candidates(
        &self,
        table: &lancedb::Table,
        new_edges: &[CanonEdge],
    ) -> Result<Vec<CanonEdge>, String> {
        let mut digests: Vec<&str> = Vec::new();
        let mut digest_seen: HashSet<&str> = HashSet::new();
        let mut sp_pairs: Vec<(&str, &str)> = Vec::new();
        let mut sp_seen: HashSet<(&str, &str)> = HashSet::new();
        for ne in new_edges {
            if !ne.digest.is_empty() && digest_seen.insert(ne.digest.as_str()) {
                digests.push(ne.digest.as_str());
            }
            if ne.modality == Modality::Assertive
                && sp_seen.insert((ne.source_id.as_str(), ne.predicate.as_str()))
            {
                sp_pairs.push((ne.source_id.as_str(), ne.predicate.as_str()));
            }
        }
        if digests.is_empty() && sp_pairs.is_empty() {
            return Ok(Vec::new());
        }

        let default_filter = CanonEdgeFilter::default();
        let has_txn_cols = edges_table_has_txn_cols(table).await?;
        let base_sql = build_edge_sql_filter(&default_filter, has_txn_cols);

        let mut targeted_clauses: Vec<String> = Vec::new();
        for chunk in digests.chunks(128) {
            let in_list: Vec<String> = chunk.iter().map(|d| sql_str(d)).collect();
            targeted_clauses.push(format!("digest IN ({})", in_list.join(", ")));
        }
        for chunk in sp_pairs.chunks(48) {
            let pair_sql: Vec<String> = chunk
                .iter()
                .map(|(s, p)| {
                    format!(
                        "(source_id = {} AND predicate = {})",
                        sql_str(s),
                        sql_str(p)
                    )
                })
                .collect();
            targeted_clauses.push(pair_sql.join(" OR "));
        }

        let mut out: Vec<CanonEdge> = Vec::new();
        let mut seen_ids: HashSet<String> = HashSet::new();
        for clause_chunk in targeted_clauses.chunks(2) {
            let sql = format!("({base_sql}) AND ({})", clause_chunk.join(" OR "));
            scan_edge_json_stream(table, sql, |json| {
                let e: CanonEdge = serde_json::from_str(json).ctx("deserialize edge")?;
                if default_filter.matches(&e) && seen_ids.insert(e.id.clone()) {
                    out.push(e);
                }
                Ok(true)
            })
            .await?;
        }
        Ok(out)
    }
}

#[cfg(test)]
#[path = "store_supersede_w3b_tests.rs"]
mod w3b_tests;

#[cfg(test)]
#[path = "store_supersede_w3c7_tests.rs"]
mod w3c7_tests;
