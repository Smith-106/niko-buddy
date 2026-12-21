// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use std::sync::{Arc, Mutex};

use super::*;
use crate::canon::backend::{BackendFuture, InMemoryCanonBackend};
use crate::canon::backfill::CanonVectorRow;
use crate::canon::bitemporal::BitemporalFilter;
use crate::canon::search_scoring::{RecallItem, RecallSource};
use crate::canon::types::{EdgeKind, SchemaVersion, SupersedeResult};

#[derive(Default, Clone)]
struct StubFaults {
    fail_load_rev: bool,
    fail_query_edges: bool,
    fail_query_paged: bool,
    fail_table_version: bool,
    fail_load_raw_rows: bool,
    fail_on_second_raw_load: bool,
    seed_fts: Vec<RecallItem>,
}

struct StubBackend {
    inner: InMemoryCanonBackend,
    faults: Mutex<StubFaults>,
    raw_calls: Mutex<usize>,
}

impl StubBackend {
    fn new(faults: StubFaults) -> Arc<Self> {
        Arc::new(Self {
            inner: InMemoryCanonBackend::new(),
            faults: Mutex::new(faults),
            raw_calls: Mutex::new(0),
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

    fn state_failing_open() -> CanonCommandState {
        let factory = Arc::new(|_pid: String| {
            Box::pin(async { Err("inj open_backend fail".to_string()) })
                as BackendFuture<'static, Result<Arc<dyn CanonStorageBackend>, String>>
        });
        let inv = Arc::new(|_pid: &str| {});
        CanonCommandState::with_backend_factory_and_invalidator(factory, inv)
    }
}

impl CanonStorageBackend for StubBackend {
    fn backend_name(&self) -> &'static str {
        "w3c2_stub"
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
        if self.faults.lock().unwrap().fail_query_edges {
            return Box::pin(async { Err("inj query_edges".to_string()) });
        }
        self.inner.query_edges(filter)
    }
    fn query_edges_paged<'a>(
        &'a self,
        filter: &'a CanonEdgeFilter,
    ) -> BackendFuture<'a, Result<(Vec<CanonEdge>, usize), String>> {
        if self.faults.lock().unwrap().fail_query_paged {
            return Box::pin(async { Err("inj query_edges_paged".to_string()) });
        }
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
        if self.faults.lock().unwrap().fail_load_rev {
            return Box::pin(async { Err("inj load_rev".to_string()) });
        }
        self.inner.load_revision()
    }
    fn save_revision(&self, revision: u64) -> BackendFuture<'_, Result<(), String>> {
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
        if self.faults.lock().unwrap().fail_table_version {
            return Box::pin(async { Err("inj table_version".to_string()) });
        }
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
        let (fail_all, fail_later) = {
            let f = self.faults.lock().unwrap();
            (f.fail_load_raw_rows, f.fail_on_second_raw_load)
        };
        let mut count = self.raw_calls.lock().unwrap();
        *count += 1;
        if fail_all || (fail_later && *count >= 4) {
            return Box::pin(async { Err("inj load_raw_rows".to_string()) });
        }
        drop(count);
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
        let seeded = self.faults.lock().unwrap().seed_fts.clone();
        if !seeded.is_empty() {
            return Box::pin(async move { (seeded, false) });
        }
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
async fn w3c2_open_backend_failures_propagate_for_all_impls() {
    let state = StubBackend::state_failing_open();
    let pid = "mem://open-fail".to_string();
    assert!(
        canon_query_impl(&state, pid.clone(), CanonEdgeFilter::default())
            .await
            .is_err()
    );
    assert!(canon_query_batch_impl(&state, pid.clone(), vec![])
        .await
        .is_err());
    assert!(
        canon_facts_known_by_impl(&state, pid.clone(), "pov".into(), None, None, None, None)
            .await
            .is_err()
    );
    assert!(
        canon_ingest_episode_impl(&state, pid.clone(), CanonEpisode::new("ep", 1, "e", "d"))
            .await
            .is_err()
    );
    assert!(canon_supersede_edges_impl(
        &state,
        pid.clone(),
        SupersedeRequest {
            old_edge_ids: vec![],
            new_edges: vec![],
            cap_chapter: 1,
            caused_by: None,
        }
    )
    .await
    .is_err());
    assert!(
        canon_query_episodes_impl(&state, pid.clone(), 1, None, None)
            .await
            .is_err()
    );
    assert!(canon_get_revision_impl(&state, pid.clone()).await.is_err());
    assert!(
        canon_save_divergence_trace_impl(&state, pid.clone(), "{}".into())
            .await
            .is_err()
    );
    assert!(canon_load_divergence_trace_impl(&state, pid.clone())
        .await
        .is_err());
    assert!(canon_upsert_entities_impl(&state, pid.clone(), vec![])
        .await
        .is_err());
    assert!(canon_upsert_entities_impl(
        &state,
        pid.clone(),
        vec![CanonEntity::new("e1", "character", "林", 1)]
    )
    .await
    .is_err());
    assert!(canon_search_with_pov_impl(
        &state,
        pid,
        "林".into(),
        None,
        None,
        None,
        None,
        None,
        None,
        None,
    )
    .await
    .is_err());
}

#[tokio::test]
async fn w3c2_lazy_load_query_table_version_and_neighbor_errors_propagate() {
    let pid = "mem://faults".to_string();

    // 1) load_revision error across read/write impls.
    let b_rev = StubBackend::new(StubFaults {
        fail_load_rev: true,
        ..Default::default()
    });
    let s_rev = StubBackend::state_with(Arc::clone(&b_rev));
    assert!(canon_query_batch_impl(&s_rev, pid.clone(), vec![])
        .await
        .is_err());
    assert!(
        canon_facts_known_by_impl(&s_rev, pid.clone(), "p".into(), None, None, None, None)
            .await
            .is_err()
    );
    assert!(canon_ingest_episode_with_backend(
        &s_rev,
        pid.clone(),
        CanonEpisode::new("ep", 1, "e", "d"),
        Arc::clone(&b_rev) as Arc<dyn CanonStorageBackend>,
    )
    .await
    .is_err());
    assert!(
        canon_query_episodes_impl(&s_rev, pid.clone(), 1, None, None)
            .await
            .is_err()
    );
    assert!(canon_get_revision_impl(&s_rev, pid.clone()).await.is_err());
    assert!(canon_upsert_entities_impl(
        &s_rev,
        pid.clone(),
        vec![CanonEntity::new("e1", "character", "林", 1)]
    )
    .await
    .is_err());
    assert!(canon_search_with_pov_impl(
        &s_rev,
        pid.clone(),
        "林".into(),
        None,
        None,
        None,
        None,
        None,
        None,
        None,
    )
    .await
    .is_err());

    // 2) query_edges / query_edges_paged errors in batch (single & multi) and facts_known_by.
    let b_q = StubBackend::new(StubFaults {
        fail_query_edges: true,
        fail_query_paged: true,
        ..Default::default()
    });
    let s_q = StubBackend::state_with(b_q);
    assert!(
        canon_query_batch_impl(&s_q, pid.clone(), vec![CanonEdgeFilter::default()])
            .await
            .is_err()
    );
    assert!(canon_query_batch_impl(
        &s_q,
        pid.clone(),
        vec![CanonEdgeFilter::default(), CanonEdgeFilter::default()]
    )
    .await
    .is_err());
    assert!(
        canon_facts_known_by_impl(&s_q, pid.clone(), "p".into(), None, None, None, None)
            .await
            .is_err()
    );

    // 3) table_version error in ingest_episode and upsert_entities.
    let b_tv = StubBackend::new(StubFaults {
        fail_table_version: true,
        ..Default::default()
    });
    let s_tv = StubBackend::state_with(Arc::clone(&b_tv));
    assert!(canon_ingest_episode_with_backend(
        &s_tv,
        pid.clone(),
        CanonEpisode::new("ep", 1, "e", "d"),
        Arc::clone(&b_tv) as Arc<dyn CanonStorageBackend>,
    )
    .await
    .is_err());
    assert!(canon_upsert_entities_impl(
        &s_tv,
        pid.clone(),
        vec![CanonEntity::new("e1", "character", "林", 1)]
    )
    .await
    .is_err());

    // 4) load_raw_rows error in load_search_maps.
    let b_raw = StubBackend::new(StubFaults {
        fail_load_raw_rows: true,
        seed_fts: vec![RecallItem::new(
            "entity::e1".to_string(),
            RecallSource::Fts,
            0,
            1.0,
            Some(1),
        )],
        ..Default::default()
    });
    let s_raw = StubBackend::state_with(b_raw);
    assert!(canon_search_with_pov_impl(
        &s_raw,
        pid.clone(),
        "林".into(),
        None,
        None,
        None,
        None,
        None,
        None,
        None,
    )
    .await
    .is_err());

    // 5) append_graph_neighbor_hits error when expanding neighbor entities.
    let b_nb = StubBackend::new(StubFaults {
        fail_on_second_raw_load: true,
        seed_fts: vec![RecallItem::new(
            "entity::e1".to_string(),
            RecallSource::Fts,
            0,
            1.0,
            Some(1),
        )],
        ..Default::default()
    });
    b_nb.inner
        .upsert_entities(&[
            CanonEntity::new("e1", "character", "林", 1),
            CanonEntity::new("e2", "character", "渊", 1),
        ])
        .await
        .unwrap();
    b_nb.inner
        .upsert_edge(CanonEdge::new(
            "ed1",
            "e1",
            "e2",
            "ally",
            EdgeKind::WorldFact,
        ))
        .await
        .unwrap();
    let s_nb = StubBackend::state_with(b_nb);
    assert!(canon_search_with_pov_impl(
        &s_nb,
        pid,
        "林".into(),
        None,
        None,
        None,
        Some(5),
        Some(500),
        None,
        None,
    )
    .await
    .is_err());
}
