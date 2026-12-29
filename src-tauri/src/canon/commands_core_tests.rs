// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use super::*;
use crate::canon::backend::{BackendFuture, InMemoryCanonBackend};
use crate::canon::backfill::{CanonVectorRow, CANON_TABLE_VECTORS};
use crate::canon::bitemporal::BitemporalFilter;
use crate::canon::search_scoring::RecallItem;
use crate::canon::types::{EdgeKind, SchemaVersion, SupersedeResult};
use crate::commands::vectorstore_ann::get_or_connect_db;
use std::path::PathBuf;
use std::sync::Mutex;

fn tmp_canon_core_project() -> PathBuf {
    use std::sync::atomic::{AtomicU64, Ordering};
    static COUNTER: AtomicU64 = AtomicU64::new(0);
    let ts = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    let id = COUNTER.fetch_add(1, Ordering::SeqCst);
    let p = std::env::temp_dir().join(format!("niko-canon-core-{}-{ts}-{id}", std::process::id()));
    std::fs::create_dir_all(&p).unwrap();
    p
}

#[derive(Default)]
struct FaultFlags {
    fail_ingest: bool,
    fail_save_rev: bool,
    fail_load_rev: bool,
    fail_query_edges: bool,
    fail_query_episodes: bool,
    fail_table_version: bool,
    fail_load_raw_rows: bool,
    fail_compact: bool,
    fail_query_bitemporal: bool,
    query_edges_sleep_ms: u64,
    fail_append_event: bool,
    fail_supersede: bool,
    fail_upsert_entities: bool,
    fail_sync_vectors: bool,
    fail_rollback_tables: Vec<&'static str>,
    corrupt_rows_table: Option<&'static str>,
    extra_corrupt_neighbor: bool,
    fts_degraded: bool,
}

struct FaultCanonBackend {
    inner: InMemoryCanonBackend,
    faults: Mutex<FaultFlags>,
}

impl FaultCanonBackend {
    fn new(faults: FaultFlags) -> Self {
        Self {
            inner: InMemoryCanonBackend::new(),
            faults: Mutex::new(faults),
        }
    }

    fn set_faults(&self, f: FaultFlags) {
        *self.faults.lock().unwrap() = f;
    }

    fn state_for(backend: Arc<Self>) -> CanonCommandState {
        let dyn_backend: Arc<dyn CanonStorageBackend> = backend;
        let factory = Arc::new(move |_pid: String| {
            let b = dyn_backend.clone();
            Box::pin(async move { Ok(b) })
                as BackendFuture<'static, Result<Arc<dyn CanonStorageBackend>, String>>
        });
        let inv = Arc::new(|_pid: &str| {});
        CanonCommandState::with_backend_factory_and_invalidator(factory, inv)
    }
}

impl CanonStorageBackend for FaultCanonBackend {
    fn backend_name(&self) -> &'static str {
        "fault_in_memory"
    }
    fn schema_version(&self) -> SchemaVersion {
        self.inner.schema_version()
    }
    fn upsert_entities<'a>(
        &'a self,
        entities: &'a [CanonEntity],
    ) -> BackendFuture<'a, Result<usize, String>> {
        if self.faults.lock().unwrap().fail_upsert_entities {
            return Box::pin(async { Err("inj upsert_entities fail".to_string()) });
        }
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
            return Box::pin(async { Err("inj query_edges fail".to_string()) });
        }
        self.inner.query_edges(filter)
    }
    fn query_edges_paged<'a>(
        &'a self,
        filter: &'a CanonEdgeFilter,
    ) -> BackendFuture<'a, Result<(Vec<CanonEdge>, usize), String>> {
        if self.faults.lock().unwrap().fail_query_edges {
            return Box::pin(async { Err("inj query_edges fail".to_string()) });
        }
        self.inner.query_edges_paged(filter)
    }
    fn query_episodes_by_chapter<'a>(
        &'a self,
        chapter_number: i32,
        offset: Option<usize>,
        limit: Option<usize>,
    ) -> BackendFuture<'a, Result<(Vec<CanonEpisode>, usize), String>> {
        if self.faults.lock().unwrap().fail_query_episodes {
            return Box::pin(async { Err("inj query_episodes fail".to_string()) });
        }
        self.inner
            .query_episodes_by_chapter(chapter_number, offset, limit)
    }
    fn supersede_edges<'a>(
        &'a self,
        req: SupersedeRequest,
    ) -> BackendFuture<'a, Result<SupersedeResult, String>> {
        if self.faults.lock().unwrap().fail_supersede {
            return Box::pin(async { Err("inj supersede fail".to_string()) });
        }
        self.inner.supersede_edges(req)
    }
    fn ingest_episode<'a>(&'a self, ep: CanonEpisode) -> BackendFuture<'a, Result<bool, String>> {
        if self.faults.lock().unwrap().fail_ingest {
            return Box::pin(async { Err("inj ingest fail".to_string()) });
        }
        self.inner.ingest_episode(ep)
    }
    fn load_revision(&self) -> BackendFuture<'_, Result<u64, String>> {
        if self.faults.lock().unwrap().fail_load_rev {
            return Box::pin(async { Err("inj load_rev fail".to_string()) });
        }
        self.inner.load_revision()
    }
    fn save_revision(&self, revision: u64) -> BackendFuture<'_, Result<(), String>> {
        if self.faults.lock().unwrap().fail_save_rev {
            return Box::pin(async { Err("inj save_rev fail".to_string()) });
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
        if self.faults.lock().unwrap().fail_append_event {
            return Box::pin(async { Err("inj append_event fail".to_string()) });
        }
        self.inner.append_canon_event(ev)
    }
    fn table_version<'a>(&'a self, table_name: &'a str) -> BackendFuture<'a, Result<u64, String>> {
        if self.faults.lock().unwrap().fail_table_version {
            return Box::pin(async { Err("inj table_version fail".to_string()) });
        }
        self.inner.table_version(table_name)
    }
    fn rollback_table_version<'a>(
        &'a self,
        table_name: &'a str,
        version: u64,
        context: &'a str,
    ) -> BackendFuture<'a, Result<(), String>> {
        let should_fail = self
            .faults
            .lock()
            .unwrap()
            .fail_rollback_tables
            .contains(&table_name);
        if should_fail {
            let msg = format!("inj rollback fail ({table_name})");
            return Box::pin(async move { Err(msg) });
        }
        self.inner
            .rollback_table_version(table_name, version, context)
    }
    fn compact_tables(&self) -> BackendFuture<'_, Result<(), String>> {
        if self.faults.lock().unwrap().fail_compact {
            return Box::pin(async { Err("inj compact fail".to_string()) });
        }
        self.inner.compact_tables()
    }
    fn load_raw_rows_by_ids<'a>(
        &'a self,
        table_name: &'a str,
        ids: &'a HashSet<String>,
    ) -> BackendFuture<'a, Result<(Vec<String>, bool), String>> {
        let (fail, corrupt, corrupt_neighbor) = {
            let f = self.faults.lock().unwrap();
            (
                f.fail_load_raw_rows,
                f.corrupt_rows_table == Some(table_name),
                f.extra_corrupt_neighbor,
            )
        };
        if fail {
            return Box::pin(async { Err("inj load_raw_rows fail".to_string()) });
        }
        if corrupt {
            return Box::pin(async { Ok((vec!["{corrupt-json".to_string()], false)) });
        }
        let fut = self.inner.load_raw_rows_by_ids(table_name, ids);
        Box::pin(async move {
            let (mut rows, deg) = fut.await?;
            if corrupt_neighbor && table_name == CANON_TABLE_ENTITIES && !ids.is_empty() {
                rows.insert(0, "{corrupt-neighbor".to_string());
            }
            Ok((rows, deg))
        })
    }
    fn sync_entity_vectors<'a>(
        &'a self,
        vector_rows: &'a [CanonVectorRow],
        archived_ids: &'a [String],
    ) -> BackendFuture<'a, Result<(), String>> {
        if self.faults.lock().unwrap().fail_sync_vectors {
            return Box::pin(async { Err("inj sync_vectors fail".to_string()) });
        }
        self.inner.sync_entity_vectors(vector_rows, archived_ids)
    }
    fn recall_fts<'a>(
        &'a self,
        query: &'a str,
        entity_type_norm: Option<&'a str>,
        recall_limit: usize,
    ) -> BackendFuture<'a, (Vec<RecallItem>, bool)> {
        if self.faults.lock().unwrap().fts_degraded {
            return Box::pin(async { (Vec::new(), true) });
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
        let (fail, sleep_ms) = {
            let f = self.faults.lock().unwrap();
            (f.fail_query_bitemporal, f.query_edges_sleep_ms)
        };
        if fail {
            return Box::pin(async { Err("inj bitemporal fail".to_string()) });
        }
        let fut = self.inner.query_edges_bitemporal(filter, bi_filter);
        Box::pin(async move {
            if sleep_ms > 0 {
                tokio::time::sleep(std::time::Duration::from_millis(sleep_ms)).await;
            }
            fut.await
        })
    }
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

    let write =
        canon_upsert_entities_impl(&state, pp.clone(), vec![vec_ent, zero_norm_ent, no_vec_ent])
            .await
            .expect("upsert entities with optional embeddings");
    assert_eq!(write.upserted, 3);
    assert_eq!(write.max_revision, 1);

    let db = get_or_connect_db(&pp).await.expect("connect lancedb");
    let vec_tbl = db
        .open_table(CANON_TABLE_VECTORS)
        .execute()
        .await
        .expect("canon_vectors table created");
    assert_eq!(vec_tbl.count_rows(None).await.expect("count rows"), 1);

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

#[tokio::test]
async fn def_w2_051_dim_mismatch_marks_canon_search_degraded_and_skips_query_cache() {
    let dir = tmp_canon_core_project();
    let pp = dir.to_string_lossy().to_string();
    let state = CanonCommandState::default();

    let mut ent = CanonEntity::new("ent-dim32", "character", "沈青霜", 1);
    let mut emb32 = vec![0.0_f32; 32];
    emb32[2] = 1.0;
    ent.embedding = Some(emb32);
    canon_upsert_entities_impl(&state, pp.clone(), vec![ent])
        .await
        .unwrap();

    let mut bad_dim16 = vec![0.0_f32; 16];
    bad_dim16[0] = 1.0;

    let first = canon_search_with_pov_impl(
        &state,
        pp.clone(),
        "无匹配关键词".into(),
        None,
        None,
        None,
        Some(5),
        Some(500),
        Some(bad_dim16.clone()),
        None,
    )
    .await
    .unwrap();
    assert!(first.degraded, "dim mismatch must mark response degraded");
    assert!(!first.cache_hit);

    let second = canon_search_with_pov_impl(
        &state,
        pp.clone(),
        "无匹配关键词".into(),
        None,
        None,
        None,
        Some(5),
        Some(500),
        Some(bad_dim16),
        None,
    )
    .await
    .unwrap();
    assert!(second.degraded);
    assert!(
        !second.cache_hit,
        "degraded dim-mismatch result must never poison CanonQueryCache"
    );

    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn commands_core_queries_episodes_revision_and_trace_with_in_memory_backend() {
    let backend = Arc::new(FaultCanonBackend::new(FaultFlags::default()));
    let state = FaultCanonBackend::state_for(backend.clone());
    let pid = "mem-proj".to_string();

    let mut edge = CanonEdge::new("e1", "a", "b", "knows", EdgeKind::WorldFact);
    edge.valid_at = Some(1);
    edge.known_by = vec!["pov1".into()];
    backend.upsert_edge(edge).await.unwrap();

    let q_unpaged = canon_query_impl(&state, pid.clone(), CanonEdgeFilter::default())
        .await
        .unwrap();
    assert_eq!(q_unpaged.total, 1);

    let q_paged = canon_query_impl(
        &state,
        pid.clone(),
        CanonEdgeFilter {
            offset: Some(0),
            limit: Some(10),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    assert_eq!(q_paged.total, 1);

    let empty_batch = canon_query_batch_impl(&state, pid.clone(), vec![])
        .await
        .unwrap();
    assert!(empty_batch.results.is_empty());

    let single_batch =
        canon_query_batch_impl(&state, pid.clone(), vec![CanonEdgeFilter::default()])
            .await
            .unwrap();
    assert_eq!(single_batch.totals, vec![1]);

    let multi_batch = canon_query_batch_impl(
        &state,
        pid.clone(),
        vec![
            CanonEdgeFilter::default(),
            CanonEdgeFilter {
                offset: Some(0),
                limit: Some(1),
                ..Default::default()
            },
        ],
    )
    .await
    .unwrap();
    assert_eq!(multi_batch.totals, vec![1, 1]);

    state.invalidate_project(&pid);
    let known = canon_facts_known_by_impl(
        &state,
        pid.clone(),
        "pov1".into(),
        Some(2),
        None,
        None,
        None,
    )
    .await
    .unwrap();
    assert_eq!(known.total, 1);

    state.invalidate_project(&pid);
    let eps = canon_query_episodes_impl(&state, pid.clone(), 1, None, None)
        .await
        .unwrap();
    assert_eq!(eps.total, 0);

    state.invalidate_project(&pid);
    let rev = canon_get_revision_impl(&state, pid.clone()).await.unwrap();
    assert_eq!(rev.total, 0);

    canon_save_divergence_trace_impl(&state, pid.clone(), "{\"ok\":true}".into())
        .await
        .unwrap();
    let loaded = canon_load_divergence_trace_impl(&state, pid).await.unwrap();
    assert_eq!(loaded, "{\"ok\":true}");
}

#[tokio::test]
async fn commands_core_ingest_and_supersede_error_and_rollback_paths() {
    let backend = Arc::new(FaultCanonBackend::new(FaultFlags::default()));
    let state = FaultCanonBackend::state_for(backend.clone());
    let pid = "mem-write".to_string();
    state.set_compaction_threshold_for_test(1);

    // 1) Ingest happy path triggers compaction
    let ep = CanonEpisode::new("ep1", 1, "ent1", "d1");
    let ok = canon_ingest_episode_impl(&state, pid.clone(), ep.clone())
        .await
        .unwrap();
    assert!(ok.inserted);

    // 2) Ingest error + save_rev rollback ok/err
    backend.set_faults(FaultFlags {
        fail_ingest: true,
        ..Default::default()
    });
    assert!(canon_ingest_episode_impl(&state, pid.clone(), ep.clone())
        .await
        .is_err());

    backend.set_faults(FaultFlags {
        fail_save_rev: true,
        ..Default::default()
    });
    let err =
        canon_ingest_episode_impl(&state, pid.clone(), CanonEpisode::new("ep2", 1, "e", "d2"))
            .await
            .expect_err("save_rev fails");
    assert!(err.contains("inj save_rev fail"));

    backend.set_faults(FaultFlags {
        fail_save_rev: true,
        fail_rollback_tables: vec![CANON_TABLE_EPISODES],
        ..Default::default()
    });
    let err =
        canon_ingest_episode_impl(&state, pid.clone(), CanonEpisode::new("ep3", 1, "e", "d3"))
            .await
            .expect_err("save_rev + rollback fail");
    assert!(err.contains("inj rollback fail"));

    // 3) Supersede cap & invalid temporal bounds
    let too_many = SupersedeRequest {
        old_edge_ids: vec!["x".into(); CANON_SUPERSEDE_HARD_CAP + 1],
        cap_chapter: 2,
        new_edges: vec![],
        caused_by: None,
    };
    assert!(canon_supersede_edges_impl(&state, pid.clone(), too_many)
        .await
        .is_err());

    let mut bad_edge = CanonEdge::new("be", "a", "b", "p", EdgeKind::WorldFact);
    bad_edge.valid_at = Some(5);
    bad_edge.invalid_at = Some(2);
    let bad_req = SupersedeRequest {
        old_edge_ids: vec![],
        cap_chapter: 2,
        new_edges: vec![bad_edge],
        caused_by: None,
    };
    assert!(canon_supersede_edges_impl(&state, pid.clone(), bad_req)
        .await
        .is_err());

    // 4) Supersede append_event / supersede / save_rev + rollback errors
    let mut good_edge = CanonEdge::new("ge", "a", "b", "p", EdgeKind::WorldFact);
    good_edge.valid_at = Some(1);
    let good_req = SupersedeRequest {
        old_edge_ids: vec![],
        cap_chapter: 2,
        new_edges: vec![good_edge],
        caused_by: Some("test".into()),
    };
    backend.set_faults(FaultFlags {
        fail_append_event: true,
        ..Default::default()
    });
    assert!(
        canon_supersede_edges_impl(&state, pid.clone(), good_req.clone())
            .await
            .is_err()
    );

    backend.set_faults(FaultFlags {
        fail_supersede: true,
        fail_rollback_tables: vec![crate::canon::types::CANON_TABLE_EVENTS],
        ..Default::default()
    });
    let err = canon_supersede_edges_impl(&state, pid.clone(), good_req.clone())
        .await
        .expect_err("supersede + rollback fail");
    assert!(err.contains("inj rollback fail"));

    backend.set_faults(FaultFlags {
        fail_save_rev: true,
        fail_rollback_tables: vec![CANON_TABLE_EDGES, crate::canon::types::CANON_TABLE_EVENTS],
        ..Default::default()
    });
    let err = canon_supersede_edges_impl(&state, pid.clone(), good_req.clone())
        .await
        .expect_err("save_rev + both rollbacks fail");
    assert!(err.contains("inj save_rev fail"));
    assert!(err.contains(CANON_TABLE_EDGES));

    backend.set_faults(FaultFlags::default());
    let ok = canon_supersede_edges_impl(&state, pid, good_req)
        .await
        .unwrap();
    assert_eq!(ok.result.inserted, 1);
}

#[tokio::test]
async fn commands_core_upsert_entities_validation_errors_and_vector_sync_warn() {
    let backend = Arc::new(FaultCanonBackend::new(FaultFlags::default()));
    let state = FaultCanonBackend::state_for(backend.clone());
    let tmp = tempfile::tempdir().expect("tempdir");
    let pid = tmp.path().to_string_lossy().to_string();
    state.set_compaction_threshold_for_test(1);

    let bad = CanonEntity::new(" ", "character", "name", 1);
    assert!(canon_upsert_entities_impl(&state, pid.clone(), vec![bad])
        .await
        .is_err());

    let empty = canon_upsert_entities_impl(&state, pid.clone(), vec![])
        .await
        .unwrap();
    assert_eq!(empty.upserted, 0);

    let mut ent = CanonEntity::new("e1", "character", "林渊", 1);
    ent.embedding = Some(vec![1.0, 2.0, 3.0, 4.0]);

    backend.set_faults(FaultFlags {
        fail_upsert_entities: true,
        ..Default::default()
    });
    assert!(
        canon_upsert_entities_impl(&state, pid.clone(), vec![ent.clone()])
            .await
            .is_err()
    );

    backend.set_faults(FaultFlags {
        fail_save_rev: true,
        fail_rollback_tables: vec![CANON_TABLE_ENTITIES],
        ..Default::default()
    });
    let err = canon_upsert_entities_impl(&state, pid.clone(), vec![ent.clone()])
        .await
        .expect_err("upsert save_rev + rollback fail");
    assert!(err.contains("inj rollback fail"));

    backend.set_faults(FaultFlags {
        fail_sync_vectors: true,
        ..Default::default()
    });
    let ok = canon_upsert_entities_impl(&state, pid, vec![ent])
        .await
        .unwrap();
    assert_eq!(ok.upserted, 1);
}

#[tokio::test]
async fn commands_core_hit_builders_search_maps_and_neighbor_degraded_paths() {
    // 1) build_entity_hit / build_episode_hit / build_edge_hit edge arms
    let mut ent = CanonEntity::new("ent1", "character", "甲", 1);
    ent.wish = vec![" ".into(), "w1".into()];
    ent.motive = vec!["m1".into(), "m2".into()];
    let hit = build_entity_hit(ent.clone(), 1.0).unwrap();
    assert!(hit.snippet.contains("w1") && hit.snippet.contains("m1"));
    ent.archived = true;
    assert!(build_entity_hit(ent, 1.0).is_none());

    let mut ep = CanonEpisode::new("ep1", 2, "", "d");
    let ep_hit = build_episode_hit(ep.clone(), 0.5).unwrap();
    assert!(ep_hit.title.contains("第2章叙事快照"));
    assert!(ep_hit.snippet.contains("progress"));
    ep.archived = true;
    assert!(build_episode_hit(ep, 0.5).is_none());

    let mut edge = CanonEdge::new("ed1", "a", "b", "p", EdgeKind::WorldFact);
    edge.beat_label = Some("高潮".into());
    let ed_hit = build_edge_hit(edge.clone(), 0.4, BitemporalValidity::Active).unwrap();
    assert!(ed_hit.snippet.contains("[高潮]"));
    edge.archived = true;
    assert!(build_edge_hit(edge, 0.4, BitemporalValidity::Active).is_none());

    // 2) load_search_maps with unknown kind + corrupt JSON for all three tables
    let backend = Arc::new(FaultCanonBackend::new(FaultFlags::default()));
    let fused_ids: Vec<String> = ["unknown::x", "entity::e1", "episode::p1", "edge::g1"]
        .into_iter()
        .map(String::from)
        .collect();
    for tbl in [
        CANON_TABLE_ENTITIES,
        CANON_TABLE_EPISODES,
        CANON_TABLE_EDGES,
    ] {
        backend.set_faults(FaultFlags {
            corrupt_rows_table: Some(tbl),
            ..Default::default()
        });
        let maps = load_search_maps(backend.as_ref(), &fused_ids)
            .await
            .unwrap();
        assert!(maps.degraded);
    }

    // 3) append_graph_neighbor_hits: corrupt row, existing skip, archived skip
    let e_live = CanonEntity::new("live", "character", "活", 1);
    let mut e_arch = CanonEntity::new("arch", "character", "归档", 1);
    e_arch.archived = true;
    let e_new = CanonEntity::new("nbr", "character", "邻", 1);
    backend
        .upsert_entities(&[e_live.clone(), e_arch, e_new])
        .await
        .unwrap();
    backend.set_faults(FaultFlags {
        extra_corrupt_neighbor: true,
        ..Default::default()
    });
    let mut hits = vec![build_entity_hit(e_live, 1.0).unwrap()];
    let deg = append_graph_neighbor_hits(
        backend.as_ref(),
        &["live".into(), "arch".into(), "nbr".into()],
        &mut hits,
        None,
        None,
        None,
        5,
    )
    .await
    .unwrap();
    assert!(deg);
    assert_eq!(hits.len(), 2);
}

#[tokio::test]
async fn commands_core_search_impl_cache_empty_budget_and_seed_filters() {
    let backend = Arc::new(FaultCanonBackend::new(FaultFlags::default()));
    let state = FaultCanonBackend::state_for(backend.clone());
    let pid = "mem-search".to_string();

    let e1 = CanonEntity::new("e1", "character", "关键词甲", 1);
    let e2 = CanonEntity::new("e2", "character", "关键词乙", 1);
    backend.upsert_entities(&[e1, e2]).await.unwrap();
    let mut edge = CanonEdge::new("ed1", "e1", "e2", "关键词", EdgeKind::WorldFact);
    edge.known_by = vec!["pov_a".into()];
    backend.upsert_edge(edge).await.unwrap();

    // Empty query short-circuit
    let empty = canon_search_impl(
        &state,
        pid.clone(),
        "  ".into(),
        None,
        None,
        None,
        None,
        None,
    )
    .await
    .unwrap();
    assert!(empty.hits.is_empty() && !empty.cache_hit);

    // Non-empty query -> miss then cache hit
    let miss = canon_search_with_budget_impl(
        &state,
        pid.clone(),
        "关键词".into(),
        None,
        None,
        None,
        Some(1),
        Some(500),
    )
    .await
    .unwrap();
    assert!(!miss.cache_hit && miss.hits.len() == 1);

    let hit = canon_search_with_budget_impl(
        &state,
        pid.clone(),
        "关键词".into(),
        None,
        None,
        None,
        Some(1),
        Some(500),
    )
    .await
    .unwrap();
    assert!(hit.cache_hit);

    // budget_ms == Some(0) skips cache and truncates graph expansion
    let zero_budget = canon_search_with_budget_impl(
        &state,
        pid.clone(),
        "关键词".into(),
        None,
        None,
        None,
        Some(5),
        Some(0),
    )
    .await
    .unwrap();
    assert!(!zero_budget.cache_hit && zero_budget.graph_truncated);

    // entity_type = "edge" disables entity graph expansion & POV filters edge
    let edge_hidden = canon_search_with_pov_impl(
        &state,
        pid.clone(),
        "关键词".into(),
        Some("edge".into()),
        None,
        None,
        Some(5),
        Some(500),
        None,
        Some("other_pov".into()),
    )
    .await
    .unwrap();
    assert!(edge_hidden.hits.is_empty());

    let ep_only = canon_search_with_pov_impl(
        &state,
        pid,
        "关键词".into(),
        Some("episode".into()),
        Some(99),
        None,
        Some(5),
        Some(500),
        None,
        None,
    )
    .await
    .unwrap();
    assert!(ep_only.hits.is_empty());

    // Ensure build_seed_search_hits handles missing id & chapter filter reject
    let mut maps = LoadedSearchMaps {
        entities: HashMap::new(),
        episodes: HashMap::new(),
        edges: HashMap::new(),
        degraded: false,
        edges_degraded: false,
    };
    maps.entities.insert(
        "entity::e1".into(),
        CanonEntity::new("e1", "character", "丙", 1),
    );
    let fused = vec![
        FusedResult {
            id: "entity::missing".into(),
            fusion_score: 1.0,
            decayed_score: 1.0,
            fts_rank: Some(0),
            vector_rank: None,
            chapter_distance: 0,
        },
        FusedResult {
            id: "entity::e1".into(),
            fusion_score: 0.9,
            decayed_score: 0.9,
            fts_rank: Some(1),
            vector_rank: None,
            chapter_distance: 0,
        },
    ];
    let bundle = build_seed_search_hits(fused, &mut maps, Some(5), None, None, None, false, 5);
    assert!(bundle.hits.is_empty());
}

#[tokio::test]
async fn w3b_commands_core_error_propagation_and_rollback_paths() {
    let backend = Arc::new(FaultCanonBackend::new(FaultFlags::default()));
    let state = FaultCanonBackend::state_for(backend.clone());
    let pid = "mem://w3b-core-errs".to_string();

    // 1) 硬上限早拒（CANON_SUPERSEDE_HARD_CAP + 1）
    let over_cap = SupersedeRequest {
        old_edge_ids: (0..=CANON_SUPERSEDE_HARD_CAP)
            .map(|i| format!("old-{i}"))
            .collect(),
        cap_chapter: 1,
        new_edges: vec![],
        caused_by: None,
    };
    assert!(
        canon_supersede_edges_with_backend(&state, pid.clone(), over_cap, backend.clone(),)
            .await
            .is_err()
    );

    // 2) 空 upsert_entities + fail_load_rev
    backend.set_faults(FaultFlags {
        fail_load_rev: true,
        ..Default::default()
    });
    assert!(canon_upsert_entities_impl(&state, pid.clone(), vec![])
        .await
        .is_err());
    assert!(canon_query_with_backend(
        &state,
        pid.clone(),
        CanonEdgeFilter::default(),
        backend.clone()
    )
    .await
    .is_err());
    assert!(
        canon_query_episodes_impl(&state, pid.clone(), 1, None, None)
            .await
            .is_err()
    );
    assert!(canon_get_revision_impl(&state, pid.clone()).await.is_err());

    // 3) query_edges / query_episodes 报错
    state.set_revision(&pid, 0);
    backend.set_faults(FaultFlags {
        fail_query_edges: true,
        fail_query_episodes: true,
        ..Default::default()
    });
    assert!(canon_query_with_backend(
        &state,
        pid.clone(),
        CanonEdgeFilter::default(),
        backend.clone()
    )
    .await
    .is_err());
    assert!(canon_query_with_backend(
        &state,
        pid.clone(),
        CanonEdgeFilter {
            offset: Some(0),
            ..Default::default()
        },
        backend.clone()
    )
    .await
    .is_err());
    assert!(
        canon_query_episodes_impl(&state, pid.clone(), 1, None, None)
            .await
            .is_err()
    );

    // 4) upsert_entities 保存 rev 失败且回滚成功（Ok(()) 分支）
    backend.set_faults(FaultFlags {
        fail_save_rev: true,
        ..Default::default()
    });
    let ent = CanonEntity::new("ent-rb", "character", "甲", 1);
    assert!(canon_upsert_entities_impl(&state, pid.clone(), vec![ent])
        .await
        .is_err());

    // 5) supersede_edges save_rev 失败且双表回滚均失败（340, 350, 353）
    backend.set_faults(FaultFlags {
        fail_save_rev: true,
        fail_rollback_tables: vec![CANON_TABLE_EDGES, crate::canon::types::CANON_TABLE_EVENTS],
        ..Default::default()
    });
    let req = SupersedeRequest {
        old_edge_ids: vec![],
        cap_chapter: 1,
        new_edges: vec![],
        caused_by: None,
    };
    let err = canon_supersede_edges_with_backend(&state, pid.clone(), req, backend.clone())
        .await
        .expect_err("dual rollback err");
    assert!(err.contains("inj rollback fail"), "{err}");

    // 6) append_graph_neighbor_hits 达到 top_k 早停分支
    backend.set_faults(FaultFlags::default());
    backend
        .upsert_entities(&[
            CanonEntity::new("n1", "character", "一", 1),
            CanonEntity::new("n2", "character", "二", 1),
        ])
        .await
        .unwrap();
    let mut hits = vec![CanonSearchHit {
        id: "seed".into(),
        kind: "entity".into(),
        entity_type: "character".into(),
        title: "seed".into(),
        snippet: String::new(),
        reference_chapter: Some(1),
        score: 1.0,
        temporal_status: None,
    }];
    let deg = append_graph_neighbor_hits(
        backend.as_ref(),
        &["n1".into(), "n2".into()],
        &mut hits,
        None,
        None,
        None,
        2,
    )
    .await
    .unwrap();
    assert!(!deg);
    assert_eq!(hits.len(), 2);
}

#[tokio::test]
async fn w3b_core_helpers_compaction_and_graph_budget_edges() {
    let backend = Arc::new(FaultCanonBackend::new(FaultFlags {
        fail_compact: true,
        ..Default::default()
    }));
    let state = FaultCanonBackend::state_for(backend.clone());
    let pid = "mem://w3b-helpers".to_string();

    // 1) spawn_background_compaction 失败时日志告警且标志自动复位
    spawn_background_compaction(&state, &pid, backend.clone(), "w3b_test");
    let mut released = false;
    for _ in 0..50 {
        if let Some(flag) = state.try_acquire_compaction_flag(&pid) {
            flag.store(false, std::sync::atomic::Ordering::Release);
            released = true;
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(5)).await;
    }
    assert!(released, "compaction flag must be released on failure");

    // 2) 空 seeds 早退
    let empty =
        expand_graph_neighborhood_within_budget(backend.as_ref(), &[], None, Some(50), None, false)
            .await;
    assert!(!empty.truncated && empty.neighbor_ids.is_empty());

    // 3) query_edges_bitemporal 报错 fallback（W0-8: 必须标记 temporal_index_unavailable）
    backend.set_faults(FaultFlags {
        fail_query_bitemporal: true,
        ..Default::default()
    });
    let err_out = expand_graph_neighborhood_within_budget(
        backend.as_ref(),
        &["s1".into()],
        None,
        Some(50),
        None,
        false,
    )
    .await;
    assert!(err_out.truncated && err_out.reason.is_some());
    assert!(err_out.temporal_index_unavailable);
    assert!(err_out.temporal_index_error.is_some());

    // 4) 加载耗时超过 budget 触发截断
    backend.set_faults(FaultFlags {
        query_edges_sleep_ms: 40,
        ..Default::default()
    });
    let sleep_out = expand_graph_neighborhood_within_budget(
        backend.as_ref(),
        &["s1".into()],
        None,
        Some(5),
        None,
        false,
    )
    .await;
    assert!(sleep_out.truncated);

    // 5) 宽扇出 > 512 节点触发 DEFAULT_GRAPH_MAX_NODES 截断
    backend.set_faults(FaultFlags::default());
    for i in 0..540 {
        backend
            .upsert_edge(CanonEdge::new(
                format!("fan-{i}"),
                "hub",
                format!("leaf-{i}"),
                "LINKS",
                EdgeKind::WorldFact,
            ))
            .await
            .unwrap();
    }
    let fan_out = expand_graph_neighborhood_within_budget(
        backend.as_ref(),
        &["hub".into()],
        None,
        Some(2000),
        None,
        false,
    )
    .await;
    assert!(fan_out.truncated);
}

#[tokio::test]
async fn w0_8_bitemporal_blocks_future_edges_and_enforces_fail_closed_contract() {
    let backend = Arc::new(FaultCanonBackend::new(FaultFlags::default()));
    let state = FaultCanonBackend::state_for(backend.clone());
    let pid = "mem://w0-8-bitemporal".to_string();

    backend
        .upsert_entities(&[CanonEntity::new("hero", "character", "林渊", 1)])
        .await
        .unwrap();

    // 1) 活跃边（valid_at=1）
    let mut active_edge =
        CanonEdge::new("edge-active", "hero", "玄铁剑", "持有", EdgeKind::WorldFact);
    active_edge.valid_at = Some(1);
    active_edge.source_chapter = Some(1);
    // 2) 未来边（valid_at=10，第 5 章不可见，必须被 NotYetValid 拦截）
    let mut future_edge =
        CanonEdge::new("edge-future", "hero", "星辰剑", "持有", EdgeKind::WorldFact);
    future_edge.valid_at = Some(10);
    future_edge.source_chapter = Some(1);
    // 3) 故事内已失效边（valid_at=1, invalid_at=4，第 5 章默认过滤，include_story_invalidated=true 时可见）
    let mut invalid_edge =
        CanonEdge::new("edge-broken", "hero", "断铁剑", "持有", EdgeKind::WorldFact);
    invalid_edge.valid_at = Some(1);
    invalid_edge.invalid_at = Some(4);
    invalid_edge.source_chapter = Some(1);

    backend.upsert_edge(active_edge).await.unwrap();
    backend.upsert_edge(future_edge).await.unwrap();
    backend.upsert_edge(invalid_edge).await.unwrap();

    // 默认检索（chapter_max = 5，include_story_invalidated = None）：仅返回 active，拦截 NotYetValid 与 StoryInvalidated
    let res_default = canon_search_with_bitemporal_impl(
        &state,
        pid.clone(),
        "持有".into(),
        Some("edge".into()),
        None,
        Some(5),
        Some(10),
        None,
        None,
        None,
        None,
        None,
    )
    .await
    .unwrap();
    assert_eq!(
        res_default.temporal_index_status.as_deref(),
        Some("verified")
    );
    let ids_default: Vec<&str> = res_default.hits.iter().map(|h| h.id.as_str()).collect();
    assert!(ids_default.contains(&"edge-active"));
    assert!(
        !ids_default.contains(&"edge-future"),
        "NotYetValid future edge must never leak"
    );
    assert!(
        !ids_default.contains(&"edge-broken"),
        "StoryInvalidated edge filtered by default"
    );
    let active_hit = res_default
        .hits
        .iter()
        .find(|h| h.id == "edge-active")
        .unwrap();
    assert_eq!(active_hit.temporal_status.as_deref(), Some("active"));

    // include_story_invalidated = Some(true)：允许召回 StoryInvalidated 并标注 temporal_status，但仍拦截 NotYetValid
    let res_hist = canon_search_with_bitemporal_impl(
        &state,
        pid.clone(),
        "持有".into(),
        Some("edge".into()),
        None,
        Some(5),
        Some(10),
        None,
        None,
        None,
        Some(true),
        None,
    )
    .await
    .unwrap();
    assert!(
        !res_hist.cache_hit,
        "cache key must distinguish include_story_invalidated"
    );
    let broken_hit = res_hist
        .hits
        .iter()
        .find(|h| h.id == "edge-broken")
        .unwrap();
    assert_eq!(
        broken_hit.temporal_status.as_deref(),
        Some("story_invalidated")
    );
    assert!(!res_hist.hits.iter().any(|h| h.id == "edge-future"));

    // 双时态索引故障：默认降级返回 degraded=true + temporal_index_status="unavailable"
    backend.set_faults(FaultFlags {
        fail_query_bitemporal: true,
        ..Default::default()
    });
    let res_degraded = canon_search_with_bitemporal_impl(
        &state,
        pid.clone(),
        "林渊".into(),
        None,
        None,
        Some(5),
        Some(10),
        None,
        None,
        None,
        None,
        Some(false),
    )
    .await
    .unwrap();
    assert!(res_degraded.degraded);
    assert_eq!(
        res_degraded.temporal_index_status.as_deref(),
        Some("unavailable")
    );

    // strict_bitemporal = Some(true)：Fail-Closed 直接返回 Err
    let res_strict = canon_search_with_bitemporal_impl(
        &state,
        pid,
        "林渊".into(),
        None,
        None,
        Some(5),
        Some(10),
        None,
        None,
        None,
        None,
        Some(true),
    )
    .await;
    assert!(res_strict.is_err());
    assert!(res_strict
        .unwrap_err()
        .contains("bitemporal_index_unavailable"));
}

#[tokio::test]
async fn w1_5_stage4_tie_break_zero_fusion_and_finalize_strict_edges_degraded() {
    use crate::canon::search_scoring::FusedAccum;

    // 1) score_stage4_bitemporal_channel_separated: equal decayed_score tie-break + fusion_score == 0.0
    let stage2 = vec![
        (
            "entity::z".to_string(),
            FusedAccum {
                fusion_score: 0.5,
                fts_rank: Some(0),
                vector_rank: None,
                reference_chapter: Some(1),
            },
        ),
        (
            "entity::a".to_string(),
            FusedAccum {
                fusion_score: 0.5,
                fts_rank: Some(0),
                vector_rank: None,
                reference_chapter: Some(1),
            },
        ),
        (
            "entity::zero".to_string(),
            FusedAccum {
                fusion_score: 0.0,
                fts_rank: None,
                vector_rank: None,
                reference_chapter: Some(1),
            },
        ),
    ];
    let scored = score_stage4_bitemporal_channel_separated(
        stage2,
        &HashMap::new(),
        Some(1),
        &SearchConfig::default(),
    );
    assert_eq!(scored.len(), 3);
    assert_eq!(scored[0].id, "entity::a");
    assert_eq!(scored[1].id, "entity::z");
    assert_eq!(scored[2].id, "entity::zero");
    assert_eq!(scored[2].decayed_score, 0.0);

    // 2) finalize_canon_search_with_graph: edges_degraded=true + strict_mode=true with None temporal_index_error
    let backend = Arc::new(FaultCanonBackend::new(FaultFlags::default()));
    let state = FaultCanonBackend::state_for(backend.clone());
    let cache_key = build_search_cache_key("q", None, None, Some(5), 5, None, None, false, true, 0);
    let err = finalize_canon_search_with_graph(
        FinalizeGraphSearchParams {
            state: &state,
            backend: backend.as_ref(),
            project_id: "mem://strict-degraded",
            cache_key,
            rev: 0,
            entity_type_norm: None,
            chapter_min: None,
            chapter_max: Some(5),
            pov_norm: None,
            include_invalidated: false,
            strict_mode: true,
            budget_ms: None,
            top_k: 5,
            base_degraded: false,
            edges_degraded: true,
        },
        SeedHitsBundle {
            hits: Vec::new(),
            fused_kept: Vec::new(),
            seed_entity_ids: Vec::new(),
        },
    )
    .await
    .expect_err("edges_degraded + strict_mode must fail closed");
    assert!(err.contains("bitemporal edge index degraded or unavailable"));
}
