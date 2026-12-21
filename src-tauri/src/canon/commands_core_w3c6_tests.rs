// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use std::sync::{Arc, Mutex};

use super::*;
use crate::canon::backend::{BackendFuture, InMemoryCanonBackend};
use crate::canon::backfill::CanonVectorRow;
use crate::canon::bitemporal::BitemporalFilter;
use crate::canon::search_scoring::RecallItem;
use crate::canon::types::{EdgeKind, SchemaVersion, SupersedeResult};

#[derive(Default, Clone)]
struct FaultPlan {
    fail_load_rev: bool,
    fail_table_version_on: Option<&'static str>,
    fail_save_rev: bool,
    fail_rollback_edges: bool,
    fail_rollback_events: bool,
}

struct W3c6FaultBackend {
    inner: InMemoryCanonBackend,
    plan: Mutex<FaultPlan>,
}

impl W3c6FaultBackend {
    fn new(plan: FaultPlan) -> Arc<Self> {
        Arc::new(Self {
            inner: InMemoryCanonBackend::new(),
            plan: Mutex::new(plan),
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

impl CanonStorageBackend for W3c6FaultBackend {
    fn backend_name(&self) -> &'static str {
        "w3c6_fault"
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
        if self.plan.lock().unwrap().fail_load_rev {
            return Box::pin(async { Err("inj load_rev".to_string()) });
        }
        self.inner.load_revision()
    }
    fn save_revision(&self, revision: u64) -> BackendFuture<'_, Result<(), String>> {
        if self.plan.lock().unwrap().fail_save_rev {
            return Box::pin(async { Err("inj save_rev".to_string()) });
        }
        self.inner.save_revision(revision)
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
        if self.plan.lock().unwrap().fail_table_version_on == Some(table_name) {
            let msg = format!("inj table_version {table_name}");
            return Box::pin(async move { Err(msg) });
        }
        self.inner.table_version(table_name)
    }
    fn rollback_table_version<'a>(
        &'a self,
        table_name: &'a str,
        version: u64,
        context: &'a str,
    ) -> BackendFuture<'a, Result<(), String>> {
        let p = self.plan.lock().unwrap().clone();
        if (table_name == crate::canon::types::CANON_TABLE_EDGES && p.fail_rollback_edges)
            || (table_name == crate::canon::types::CANON_TABLE_EVENTS && p.fail_rollback_events)
        {
            let msg = format!("inj rollback {table_name}");
            return Box::pin(async move { Err(msg) });
        }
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

fn sample_req() -> SupersedeRequest {
    let mut e = CanonEdge::new("new-1", "hero", "sword", "holds", EdgeKind::WorldFact);
    e.valid_at = Some(1);
    SupersedeRequest {
        old_edge_ids: vec![],
        cap_chapter: 2,
        new_edges: vec![e],
        caused_by: Some("w3c6".into()),
    }
}

#[tokio::test]
async fn w3c6_supersede_propagates_lazy_load_table_version_and_rollback_errors() {
    // 1) L283: lazy_load_revision error.
    let b1 = W3c6FaultBackend::new(FaultPlan {
        fail_load_rev: true,
        ..Default::default()
    });
    let s1 = W3c6FaultBackend::state_with(Arc::clone(&b1));
    let err1 = canon_supersede_edges_with_backend(
        &s1,
        "mem://p1".into(),
        sample_req(),
        b1 as Arc<dyn CanonStorageBackend>,
    )
    .await
    .expect_err("load_rev fail");
    assert!(err1.contains("inj load_rev"), "{err1}");

    // 2) L303: table_version(CANON_TABLE_EVENTS) error.
    let b2 = W3c6FaultBackend::new(FaultPlan {
        fail_table_version_on: Some(crate::canon::types::CANON_TABLE_EVENTS),
        ..Default::default()
    });
    let s2 = W3c6FaultBackend::state_with(Arc::clone(&b2));
    let err2 = canon_supersede_edges_with_backend(
        &s2,
        "mem://p2".into(),
        sample_req(),
        b2 as Arc<dyn CanonStorageBackend>,
    )
    .await
    .expect_err("events table_version fail");
    assert!(err2.contains("inj table_version"), "{err2}");

    // 3) L306: table_version(CANON_TABLE_EDGES) error.
    let b3 = W3c6FaultBackend::new(FaultPlan {
        fail_table_version_on: Some(crate::canon::types::CANON_TABLE_EDGES),
        ..Default::default()
    });
    let s3 = W3c6FaultBackend::state_with(Arc::clone(&b3));
    let err3 = canon_supersede_edges_with_backend(
        &s3,
        "mem://p3".into(),
        sample_req(),
        b3 as Arc<dyn CanonStorageBackend>,
    )
    .await
    .expect_err("edges table_version fail");
    assert!(err3.contains("inj table_version"), "{err3}");

    // 4) L340/L350/L353: save_revision error + both rollbacks failing combines all errors.
    let b4 = W3c6FaultBackend::new(FaultPlan {
        fail_save_rev: true,
        fail_rollback_edges: true,
        fail_rollback_events: true,
        ..Default::default()
    });
    let s4 = W3c6FaultBackend::state_with(Arc::clone(&b4));
    let err4 = canon_supersede_edges_with_backend(
        &s4,
        "mem://p4".into(),
        sample_req(),
        b4 as Arc<dyn CanonStorageBackend>,
    )
    .await
    .expect_err("save_rev + rollbacks fail");
    assert!(err4.contains("inj save_rev"), "{err4}");
    assert!(err4.contains("inj rollback"), "{err4}");
}
