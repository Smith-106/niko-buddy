// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use std::sync::Arc;

use super::*;
use crate::canon::backend::{BackendFuture, InMemoryCanonBackend};
use crate::canon::backfill::CanonVectorRow;
use crate::canon::bitemporal::BitemporalFilter;
use crate::canon::search_scoring::RecallItem;
use crate::canon::types::{EdgeKind, SchemaVersion, SupersedeResult};

struct W3c7SaveRevFailBackend {
    inner: InMemoryCanonBackend,
}

impl W3c7SaveRevFailBackend {
    fn new() -> Arc<Self> {
        Arc::new(Self {
            inner: InMemoryCanonBackend::new(),
        })
    }

    fn state_with(backend: Arc<Self>) -> CanonCommandState {
        let dyn_b: Arc<dyn CanonStorageBackend> = backend;
        let factory = Arc::new(move |_pid: String| {
            let b = Arc::clone(&dyn_b);
            Box::pin(async move { Ok(b) })
                as BackendFuture<'static, Result<Arc<dyn CanonStorageBackend>, String>>
        });
        let inv = Arc::new(|_pid: &str| {});
        CanonCommandState::with_backend_factory_and_invalidator(factory, inv)
    }
}

impl CanonStorageBackend for W3c7SaveRevFailBackend {
    fn backend_name(&self) -> &'static str {
        "w3c7_save_rev_fail"
    }
    fn schema_version(&self) -> SchemaVersion {
        self.inner.schema_version()
    }
    fn upsert_entities<'a>(
        &'a self,
        entities: &'a [CanonEntity],
    ) -> BackendFuture<'a, Result<usize, String>> {
        self.inner.upsert_entities(entities)
    }
    fn upsert_edge<'a>(&'a self, edge: CanonEdge) -> BackendFuture<'a, Result<(), String>> {
        self.inner.upsert_edge(edge)
    }
    fn query_edges<'a>(
        &'a self,
        filter: &'a CanonEdgeFilter,
    ) -> BackendFuture<'a, Result<Vec<CanonEdge>, String>> {
        self.inner.query_edges(filter)
    }
    fn query_edges_paged<'a>(
        &'a self,
        filter: &'a CanonEdgeFilter,
    ) -> BackendFuture<'a, Result<(Vec<CanonEdge>, usize), String>> {
        self.inner.query_edges_paged(filter)
    }
    fn query_episodes_by_chapter<'a>(
        &'a self,
        chapter_number: i32,
        offset: Option<usize>,
        limit: Option<usize>,
    ) -> BackendFuture<'a, Result<(Vec<CanonEpisode>, usize), String>> {
        self.inner
            .query_episodes_by_chapter(chapter_number, offset, limit)
    }
    fn supersede_edges<'a>(
        &'a self,
        req: SupersedeRequest,
    ) -> BackendFuture<'a, Result<SupersedeResult, String>> {
        self.inner.supersede_edges(req)
    }
    fn ingest_episode<'a>(&'a self, ep: CanonEpisode) -> BackendFuture<'a, Result<bool, String>> {
        self.inner.ingest_episode(ep)
    }
    fn load_revision(&self) -> BackendFuture<'_, Result<u64, String>> {
        self.inner.load_revision()
    }
    fn save_revision(&self, _revision: u64) -> BackendFuture<'_, Result<(), String>> {
        Box::pin(async { Err("inj save_rev only".to_string()) })
    }
    fn save_divergence_trace<'a>(&'a self, json: &'a str) -> BackendFuture<'a, Result<(), String>> {
        self.inner.save_divergence_trace(json)
    }
    fn load_divergence_trace(&self) -> BackendFuture<'_, Result<String, String>> {
        self.inner.load_divergence_trace()
    }
    fn append_canon_event<'a>(
        &'a self,
        ev: &'a mut CanonEvent,
    ) -> BackendFuture<'a, Result<(), String>> {
        self.inner.append_canon_event(ev)
    }
    fn table_version<'a>(&'a self, table_name: &'a str) -> BackendFuture<'a, Result<u64, String>> {
        self.inner.table_version(table_name)
    }
    fn rollback_table_version<'a>(
        &'a self,
        table_name: &'a str,
        version: u64,
        context: &'a str,
    ) -> BackendFuture<'a, Result<(), String>> {
        self.inner
            .rollback_table_version(table_name, version, context)
    }
    fn compact_tables(&self) -> BackendFuture<'_, Result<(), String>> {
        self.inner.compact_tables()
    }
    fn load_raw_rows_by_ids<'a>(
        &'a self,
        table_name: &'a str,
        ids: &'a HashSet<String>,
    ) -> BackendFuture<'a, Result<(Vec<String>, bool), String>> {
        self.inner.load_raw_rows_by_ids(table_name, ids)
    }
    fn sync_entity_vectors<'a>(
        &'a self,
        vector_rows: &'a [CanonVectorRow],
        archived_ids: &'a [String],
    ) -> BackendFuture<'a, Result<(), String>> {
        self.inner.sync_entity_vectors(vector_rows, archived_ids)
    }
    fn recall_fts<'a>(
        &'a self,
        query: &'a str,
        entity_type_norm: Option<&'a str>,
        recall_limit: usize,
    ) -> BackendFuture<'a, (Vec<RecallItem>, bool)> {
        self.inner.recall_fts(query, entity_type_norm, recall_limit)
    }
    fn recall_vectors<'a>(
        &'a self,
        query_embedding: Option<&'a [f32]>,
        entity_type_norm: Option<&'a str>,
        chapter_max: Option<i32>,
        recall_limit: usize,
    ) -> BackendFuture<'a, (Vec<RecallItem>, bool)> {
        self.inner
            .recall_vectors(query_embedding, entity_type_norm, chapter_max, recall_limit)
    }
    fn query_edges_bitemporal<'a>(
        &'a self,
        filter: &'a CanonEdgeFilter,
        bi_filter: &'a BitemporalFilter,
    ) -> BackendFuture<'a, Result<Vec<CanonEdge>, String>> {
        self.inner.query_edges_bitemporal(filter, bi_filter)
    }
}

#[tokio::test]
async fn w3c7_supersede_save_rev_err_with_successful_rollbacks_returns_plain_err() {
    // Hits commands_core.rs L353 (rb_errs.is_empty() arm).
    let backend = W3c7SaveRevFailBackend::new();
    let state = W3c7SaveRevFailBackend::state_with(Arc::clone(&backend));
    let mut e = CanonEdge::new("e1", "hero", "sword", "holds", EdgeKind::WorldFact);
    e.valid_at = Some(1);
    let req = SupersedeRequest {
        old_edge_ids: vec![],
        cap_chapter: 2,
        new_edges: vec![e],
        caused_by: Some("w3c7".into()),
    };
    let err = canon_supersede_edges_with_backend(
        &state,
        "mem://w3c7-save-rev-only".into(),
        req,
        backend as Arc<dyn CanonStorageBackend>,
    )
    .await
    .expect_err("save_revision failure must return Err");
    assert_eq!(err, "inj save_rev only");
}

#[tokio::test]
async fn w3c7_expand_graph_neighborhood_hits_loop_budget_truncation() {
    // Hits commands_core_helpers.rs L124-129: query_edges_bitemporal returns fast while
    // iterating many seeds exceeds the loop budget.
    let backend = InMemoryCanonBackend::new();
    for i in 0..120usize {
        let mut edge = CanonEdge::new(
            format!("ge-{i}"),
            format!("n-{i}"),
            format!("n-{}", i + 1),
            "LINKS",
            EdgeKind::WorldFact,
        );
        edge.valid_at = Some(1);
        backend.upsert_edge(edge).await.unwrap();
    }
    let seeds: Vec<String> = (0..12_000usize).map(|i| format!("n-{}", i % 120)).collect();
    let outcome = core_helpers::expand_graph_neighborhood_within_budget(
        &backend,
        &seeds,
        None,
        Some(2),
        None,
        false,
    )
    .await;
    assert!(outcome.truncated);
    assert!(outcome.reason.is_some());
}

#[tokio::test]
async fn w3c9_empty_entities_unloaded_and_whitespace_beat_label() {
    // Targets commands_core.rs L473-477: empty entities upsert on an unloaded project triggers lazy_load_revision.
    let backend = W3c7SaveRevFailBackend::new();
    let state = W3c7SaveRevFailBackend::state_with(Arc::clone(&backend));
    let pid = "mem://w3c9-unloaded-empty".to_string();
    assert!(!state.is_loaded(&pid));
    let resp = canon_upsert_entities_impl(&state, pid.clone(), vec![])
        .await
        .unwrap();
    assert_eq!(resp.upserted, 0);
    assert!(state.is_loaded(&pid));

    // Targets commands_core.rs L610-612: whitespace-only beat_label is omitted from snippet.
    let mut edge = CanonEdge::new("e-ws-label", "s", "t", "rel", EdgeKind::WorldFact);
    edge.beat_label = Some("   ".to_string());
    let hit = build_edge_hit(edge, 0.5, BitemporalValidity::Active).unwrap();
    assert!(!hit.snippet.contains('['));
}
