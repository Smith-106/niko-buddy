// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

//! `canon::backend` 多态存储契约、LanceDB 适配器与内存后端边界单元测试。

use super::*;
use crate::canon::commands::CanonCommandState;
use crate::canon::commands_core::{
    canon_ingest_episode_with_backend, canon_load_divergence_trace_impl, canon_query_with_backend,
    canon_save_divergence_trace_impl, canon_search_with_pov_impl,
    canon_supersede_edges_with_backend, canon_upsert_entities_impl,
};
use crate::canon::types::{EdgeKind, CURRENT_SCHEMA_VERSION};

fn tmp_backend_dir(tag: &str) -> std::path::PathBuf {
    let dir = std::env::temp_dir().join(format!(
        "niko_buddy_canon_backend_{tag}_{}_{}",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos()
    ));
    std::fs::create_dir_all(&dir).expect("create_dir_all");
    dir
}

fn sample_entity() -> CanonEntity {
    CanonEntity::new("ent-hero", "character", "林清", 1)
}

fn sample_edge(id: &str, predicate: &str) -> CanonEdge {
    CanonEdge::new(
        id,
        "ent-hero",
        "realm-foundation",
        predicate,
        EdgeKind::Attribute,
    )
}

fn sample_episode() -> CanonEpisode {
    CanonEpisode::new("ep-ch1", 1, "ent-hero", "sha256:abc123")
}

async fn exercise_polymorphic_contract(backend: &dyn CanonStorageBackend) {
    assert_eq!(backend.schema_version(), CURRENT_SCHEMA_VERSION);
    let written = backend
        .upsert_entities(&[sample_entity()])
        .await
        .expect("upsert_entities");
    assert_eq!(written, 1);

    backend
        .upsert_edge(sample_edge("edge-1", "at_realm"))
        .await
        .expect("upsert_edge");

    let found = backend
        .query_edges(&CanonEdgeFilter {
            entity_ids: Some(vec!["ent-hero".into()]),
            ..Default::default()
        })
        .await
        .expect("query_edges");
    assert_eq!(found.len(), 1);
    assert_eq!(found[0].id, "edge-1");

    let (paged, total) = backend
        .query_edges_paged(&CanonEdgeFilter {
            entity_ids: Some(vec!["ent-hero".into()]),
            offset: Some(0),
            limit: Some(10),
            ..Default::default()
        })
        .await
        .expect("query_edges_paged");
    assert_eq!(total, 1);
    assert_eq!(paged.len(), 1);

    let first_ingest = backend
        .ingest_episode(sample_episode())
        .await
        .expect("first ingest");
    assert!(first_ingest);
    let dup_ingest = backend
        .ingest_episode(sample_episode())
        .await
        .expect("dup ingest");
    assert!(!dup_ingest);

    let (eps, ep_total) = backend
        .query_episodes_by_chapter(1, Some(0), Some(10))
        .await
        .expect("query_episodes_by_chapter");
    assert_eq!(ep_total, 1);
    assert_eq!(eps.len(), 1);

    backend.save_revision(7).await.expect("save_revision");
    assert_eq!(backend.load_revision().await.expect("load_revision"), 7);

    backend
        .save_divergence_trace("{\"ok\":true}")
        .await
        .expect("save_divergence_trace");
    assert_eq!(
        backend
            .load_divergence_trace()
            .await
            .expect("load_divergence_trace"),
        "{\"ok\":true}"
    );
}

#[tokio::test]
async fn in_memory_and_lancedb_backends_satisfy_identical_polymorphic_contract() {
    let mem: Arc<dyn CanonStorageBackend> = Arc::new(InMemoryCanonBackend::new());
    assert_eq!(mem.backend_name(), "in_memory");
    exercise_polymorphic_contract(mem.as_ref()).await;

    let dir = tmp_backend_dir("poly");
    let lance: Arc<dyn CanonStorageBackend> = open_canon_backend(dir.to_str().unwrap())
        .await
        .expect("open_canon_backend");
    assert_eq!(lance.backend_name(), "lancedb");
    exercise_polymorphic_contract(lance.as_ref()).await;
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn command_handlers_execute_polymorphically_against_in_memory_backend() {
    let state = CanonCommandState::default();
    let backend: Arc<dyn CanonStorageBackend> = Arc::new(InMemoryCanonBackend::new());
    let project_id = "mem://project-poly".to_string();

    let ingest_res = canon_ingest_episode_with_backend(
        &state,
        project_id.clone(),
        sample_episode(),
        backend.clone(),
    )
    .await
    .expect("ingest over in-memory backend");
    assert!(ingest_res.inserted);
    assert_eq!(ingest_res.max_revision, 1);

    let mut e1 = sample_edge("e-poly-1", "holds_relic");
    e1.valid_at = Some(1);
    let sup_res = canon_supersede_edges_with_backend(
        &state,
        project_id.clone(),
        SupersedeRequest {
            old_edge_ids: vec![],
            cap_chapter: 1,
            new_edges: vec![e1],
            caused_by: Some("polymorphic-test".into()),
        },
        backend.clone(),
    )
    .await
    .expect("supersede over in-memory backend");
    assert_eq!(sup_res.result.inserted, 1);
    assert_eq!(sup_res.max_revision, 2);

    let query_res = canon_query_with_backend(
        &state,
        project_id,
        CanonEdgeFilter {
            entity_ids: Some(vec!["ent-hero".into()]),
            ..Default::default()
        },
        backend,
    )
    .await
    .expect("query over in-memory backend");
    assert_eq!(query_res.total, 1);
    assert_eq!(query_res.edges[0].id, "e-poly-1");
    assert_eq!(query_res.max_revision, 2);
}

#[tokio::test]
async fn injected_in_memory_factory_runs_upsert_and_hybrid_search_without_lancedb() {
    let shared_mem: Arc<dyn CanonStorageBackend> = Arc::new(InMemoryCanonBackend::new());
    let factory_backend = Arc::clone(&shared_mem);
    let state = CanonCommandState::with_backend_factory(Arc::new(move |_project_id| {
        let b = Arc::clone(&factory_backend);
        Box::pin(async move { Ok(b) })
    }));

    let mut hero = CanonEntity::new("ent-mem-1", "character", "沈青霜", 2);
    hero.wish = vec!["寻回玄铁剑".into()];
    hero.embedding = Some(vec![1.0, 0.0, 0.0, 0.0]);
    let upsert = canon_upsert_entities_impl(&state, "mem://factory-proj".into(), vec![hero])
        .await
        .expect("upsert via injected factory");
    assert_eq!(upsert.upserted, 1);
    assert_eq!(upsert.max_revision, 1);

    let search = canon_search_with_pov_impl(
        &state,
        "mem://factory-proj".into(),
        "完全无关语义查询".into(),
        None,
        None,
        None,
        Some(5),
        Some(500),
        Some(vec![1.0, 0.0, 0.0, 0.0]),
        None,
    )
    .await
    .expect("hybrid search via injected factory");
    assert!(!search.degraded);
    assert_eq!(search.hits.len(), 1);
    assert_eq!(search.hits[0].id, "ent-mem-1");

    let invalidations = Arc::new(std::sync::Mutex::new(Vec::<String>::new()));
    let inv_clone = Arc::clone(&invalidations);
    let factory_backend2 = Arc::clone(&shared_mem);
    let state_with_inv = CanonCommandState::with_backend_factory_and_invalidator(
        Arc::new(move |_project_id| {
            let b = Arc::clone(&factory_backend2);
            Box::pin(async move { Ok(b) })
        }),
        Arc::new(move |pid| {
            inv_clone.lock().unwrap().push(pid.to_string());
        }),
    );
    let trace_payload = r#"[{"digest":"mem-d34","reasons":["injected"]}]"#.to_string();
    canon_save_divergence_trace_impl(
        &state_with_inv,
        "mem://factory-proj".into(),
        trace_payload.clone(),
    )
    .await
    .expect("save divergence trace via injected factory");
    let loaded_trace =
        canon_load_divergence_trace_impl(&state_with_inv, "mem://factory-proj".into())
            .await
            .expect("load divergence trace via injected factory");
    assert_eq!(loaded_trace, trace_payload);
    state_with_inv.invalidate_project("mem://factory-proj");
    assert_eq!(
        invalidations.lock().unwrap().as_slice(),
        &["mem://factory-proj".to_string()]
    );
}

#[test]
fn backend_helper_functions_cover_all_branches() {
    assert_eq!(
        err_table::<i32, &str>(Err("boom"), "canon_search collect", "t"),
        Err("canon_search collect t: boom".to_string())
    );
    assert_eq!(err_table::<i32, &str>(Ok(5), "p", "t"), Ok(5));

    assert!(is_missing_fts_index_error("FTS index missing"));
    assert!(is_missing_fts_index_error("no index found"));
    assert!(is_missing_fts_index_error("table not found"));
    assert!(!is_missing_fts_index_error("io timeout"));

    assert!(!is_cjk_only_query(""));
    assert!(!is_cjk_only_query("   "));
    assert!(is_cjk_only_query("林清 青霜"));
    assert!(!is_cjk_only_query("林清 alpha"));

    assert_eq!(cosine_sim_f32(&[], &[1.0]), None);
    assert_eq!(cosine_sim_f32(&[1.0], &[1.0, 2.0]), None);
    assert_eq!(cosine_sim_f32(&[0.0, 0.0], &[1.0, 0.0]), None);
    assert!((cosine_sim_f32(&[1.0, 0.0], &[1.0, 0.0]).unwrap() - 1.0).abs() < 1e-9);
}

#[tokio::test]
async fn in_memory_backend_covers_rollback_raw_rows_recall_and_bitemporal() {
    let mem = InMemoryCanonBackend::default();
    assert_eq!(mem.backend_name(), "in_memory");
    mem.compact_tables().await.unwrap();

    // 空 ID 集与未知表
    assert_eq!(
        mem.load_raw_rows_by_ids(CANON_TABLE_ENTITIES, &HashSet::new())
            .await
            .unwrap(),
        (Vec::new(), false)
    );
    let one_id: HashSet<String> = ["missing".to_string()].into_iter().collect();
    assert_eq!(
        mem.load_raw_rows_by_ids("unknown_tbl", &one_id)
            .await
            .unwrap(),
        (Vec::new(), false)
    );

    // 实体/边/事件 + 归档过滤
    let mut e_act = CanonEntity::new("e1", "character", "林清", 1);
    e_act.wish = vec!["寻剑".into()];
    let mut e_arch = CanonEntity::new("e2", "character", "林清旧", 1);
    e_arch.archived = true;
    mem.upsert_entities(&[e_act, e_arch]).await.unwrap();

    let mut ep2 = CanonEpisode::new("ep-b", 2, "e1", "d2");
    ep2.summary = "林清破境".into();
    let mut ep1 = CanonEpisode::new("ep-a", 2, "e1", "d1");
    ep1.summary = "林清入城".into();
    let mut ep_arch = CanonEpisode::new("ep-arch", 2, "e1", "d3");
    ep_arch.archived = true;
    ep_arch.summary = "林清归档".into();
    mem.ingest_episode(ep2).await.unwrap();
    mem.ingest_episode(ep1).await.unwrap();
    mem.ingest_episode(ep_arch).await.unwrap();
    let (eps, ep_total) = mem.query_episodes_by_chapter(2, None, None).await.unwrap();
    assert_eq!(ep_total, 2);
    assert_eq!(eps[0].id, "ep-a");
    assert_eq!(eps[1].id, "ep-b");

    // 边版本与回滚 + 审计事件版本与回滚
    let v_edge_0 = mem.table_version(CANON_TABLE_EDGES).await.unwrap();
    let mut ed1 = sample_edge("ed-1", "owns_林清");
    ed1.valid_at = Some(1);
    let mut ed_arch = sample_edge("ed-arch", "owns_林清");
    ed_arch.archived = true;
    mem.upsert_edge(ed1).await.unwrap();
    mem.upsert_edge(ed_arch).await.unwrap();
    assert_eq!(mem.table_version(CANON_TABLE_EDGES).await.unwrap(), 2);
    assert_eq!(mem.table_version("other").await.unwrap(), 0);

    // query_edges_paged 不限 limit 分支
    let (all_edges, all_total) = mem
        .query_edges_paged(&CanonEdgeFilter {
            entity_ids: Some(vec!["ent-hero".into()]),
            ..Default::default()
        })
        .await
        .unwrap();
    assert_eq!(all_total, all_edges.len());

    // query_edges_bitemporal
    let bi_edges = mem
        .query_edges_bitemporal(&CanonEdgeFilter::default(), &BitemporalFilter::default())
        .await
        .unwrap();
    assert_eq!(bi_edges.len(), 1);

    // load_raw_rows_by_ids 覆盖三表
    let e_ids: HashSet<String> = ["e1".to_string()].into_iter().collect();
    assert_eq!(
        mem.load_raw_rows_by_ids(CANON_TABLE_ENTITIES, &e_ids)
            .await
            .unwrap()
            .0
            .len(),
        1
    );
    let ep_ids: HashSet<String> = ["ep-a".to_string()].into_iter().collect();
    assert_eq!(
        mem.load_raw_rows_by_ids(CANON_TABLE_EPISODES, &ep_ids)
            .await
            .unwrap()
            .0
            .len(),
        1
    );
    let ed_ids: HashSet<String> = ["ed-1".to_string()].into_iter().collect();
    assert_eq!(
        mem.load_raw_rows_by_ids(CANON_TABLE_EDGES, &ed_ids)
            .await
            .unwrap()
            .0
            .len(),
        1
    );

    // append_canon_event 去重与回滚
    let v_ev_0 = mem.table_version(CANON_TABLE_EVENTS).await.unwrap();
    let req = SupersedeRequest {
        old_edge_ids: vec![],
        cap_chapter: 2,
        new_edges: vec![],
        caused_by: Some("test".into()),
    };
    let mut ev = CanonEvent::new_supersede(1, &req);
    mem.append_canon_event(&mut ev).await.unwrap();
    assert!(!ev.event_id.is_empty());
    mem.append_canon_event(&mut ev).await.unwrap();
    assert_eq!(mem.table_version(CANON_TABLE_EVENTS).await.unwrap(), 1);
    mem.rollback_table_version(CANON_TABLE_EVENTS, v_ev_0, "ctx")
        .await
        .unwrap();
    assert_eq!(mem.table_version(CANON_TABLE_EVENTS).await.unwrap(), 0);
    mem.rollback_table_version(CANON_TABLE_EDGES, v_edge_0, "ctx")
        .await
        .unwrap();
    assert_eq!(mem.table_version(CANON_TABLE_EDGES).await.unwrap(), 0);
    mem.rollback_table_version("other", 0, "ctx").await.unwrap();

    // recall_fts: 空查询 / limit 0 / episode / world_fact / character / None
    assert_eq!(mem.recall_fts("   ", None, 5).await, (Vec::new(), false));
    assert_eq!(mem.recall_fts("林清", None, 0).await, (Vec::new(), false));
    assert_eq!(mem.recall_fts("林清", None, 1).await.0.len(), 2);
    assert_eq!(mem.recall_fts("林清", Some("episode"), 1).await.0.len(), 1);
    mem.upsert_edge(sample_edge("ed-wf", "owns_林清"))
        .await
        .unwrap();
    assert_eq!(
        mem.recall_fts("林清", Some("world_fact"), 5).await.0.len(),
        2
    );
    assert_eq!(mem.recall_fts("林清", Some("edge"), 1).await.0.len(), 1);

    // sync_entity_vectors 与 recall_vectors（含 tie-break、类型过滤、chapter_max、dim_mismatch）
    let rows = vec![
        CanonVectorRow {
            entity_id: "v-b".into(),
            entity_type: "character".into(),
            canonical_name: "乙".into(),
            first_seen_chapter: 1,
            valid_at: None,
            invalid_at: None,
            archived: false,
            vector: vec![1.0, 0.0],
        },
        CanonVectorRow {
            entity_id: "v-a".into(),
            entity_type: "character".into(),
            canonical_name: "甲".into(),
            first_seen_chapter: 1,
            valid_at: None,
            invalid_at: None,
            archived: false,
            vector: vec![1.0, 0.0],
        },
        CanonVectorRow {
            entity_id: "v-item".into(),
            entity_type: "item".into(),
            canonical_name: "剑".into(),
            first_seen_chapter: 10,
            valid_at: None,
            invalid_at: None,
            archived: false,
            vector: vec![1.0, 0.0],
        },
        CanonVectorRow {
            entity_id: "v-arch".into(),
            entity_type: "character".into(),
            canonical_name: "旧".into(),
            first_seen_chapter: 1,
            valid_at: None,
            invalid_at: None,
            archived: true,
            vector: vec![1.0, 0.0],
        },
        CanonVectorRow {
            entity_id: "v-bad-dim".into(),
            entity_type: "character".into(),
            canonical_name: "错".into(),
            first_seen_chapter: 1,
            valid_at: None,
            invalid_at: None,
            archived: false,
            vector: vec![1.0, 0.0, 0.0],
        },
        CanonVectorRow {
            entity_id: "v-del".into(),
            entity_type: "character".into(),
            canonical_name: "删".into(),
            first_seen_chapter: 1,
            valid_at: None,
            invalid_at: None,
            archived: false,
            vector: vec![1.0, 0.0],
        },
    ];
    mem.sync_entity_vectors(&rows, &["v-del".to_string()])
        .await
        .unwrap();

    assert_eq!(
        mem.recall_vectors(None, None, None, 5).await,
        (Vec::new(), false)
    );
    let (hits, degraded) = mem
        .recall_vectors(Some(&[1.0, 0.0]), Some("character"), Some(5), 5)
        .await;
    assert!(degraded);
    assert_eq!(
        hits.iter().map(|h| h.id.as_str()).collect::<Vec<_>>(),
        vec!["entity::v-a", "entity::v-b"]
    );
    let (none_hits, deg_only_bad) = mem
        .recall_vectors(Some(&[1.0, 0.0, 0.0, 0.0]), None, None, 5)
        .await;
    assert!(none_hits.is_empty());
    assert!(deg_only_bad);
}

#[tokio::test]
async fn in_memory_backend_reports_error_when_lock_is_poisoned() {
    let mem = InMemoryCanonBackend::new();
    let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        let _g = mem.inner.write().unwrap();
        panic!("poison local backend");
    }));
    assert!(mem.read_inner().is_err());
    assert!(mem.write_inner().is_err());
    assert!(mem
        .rollback_table_version(CANON_TABLE_EDGES, 0, "ctx")
        .await
        .is_err());
    assert!(mem.recall_fts("q", None, 5).await.1);
    assert!(mem.recall_vectors(Some(&[1.0]), None, None, 5).await.1);
    assert!(mem.upsert_entities(&[sample_entity()]).await.is_err());
    assert!(mem.upsert_edge(sample_edge("e", "p")).await.is_err());
    assert!(mem.query_edges(&CanonEdgeFilter::default()).await.is_err());
    assert!(mem
        .query_edges_paged(&CanonEdgeFilter::default())
        .await
        .is_err());
    assert!(mem.query_episodes_by_chapter(1, None, None).await.is_err());
    let req = SupersedeRequest {
        old_edge_ids: vec![],
        cap_chapter: 1,
        new_edges: vec![],
        caused_by: None,
    };
    assert!(mem.supersede_edges(req.clone()).await.is_err());
    assert!(mem.ingest_episode(sample_episode()).await.is_err());
    assert!(mem.load_revision().await.is_err());
    assert!(mem.save_revision(1).await.is_err());
    assert!(mem.save_divergence_trace("{}").await.is_err());
    assert!(mem.load_divergence_trace().await.is_err());
    let mut ev = CanonEvent::new_supersede(1, &req);
    assert!(mem.append_canon_event(&mut ev).await.is_err());
    assert!(mem.table_version(CANON_TABLE_EDGES).await.is_err());
    let ids: HashSet<String> = ["e1".to_string()].into_iter().collect();
    assert!(mem
        .load_raw_rows_by_ids(CANON_TABLE_ENTITIES, &ids)
        .await
        .is_err());
    assert!(mem.sync_entity_vectors(&[], &[]).await.is_err());
    assert!(mem
        .query_edges_bitemporal(&CanonEdgeFilter::default(), &BitemporalFilter::default())
        .await
        .is_err());
}

#[tokio::test]
async fn w3b_backend_error_branches_and_vector_edge_cases() {
    use arrow_array::{Int32Array, RecordBatch, StringArray};
    use arrow_schema::{DataType, Field, Schema};

    // 相对路径打开失败
    assert!(open_canon_backend("relative/path/nope").await.is_err());
    assert!(LanceDbCanonBackend::open("relative/path/nope")
        .await
        .is_err());

    // 内存后端：越界 rollback、chapter_max 过滤与零向量相似度
    let mem = InMemoryCanonBackend::new();
    assert!(mem
        .rollback_table_version(CANON_TABLE_EDGES, 99, "ctx")
        .await
        .is_ok());
    mem.sync_entity_vectors(
        &[
            CanonVectorRow {
                entity_id: "late".into(),
                entity_type: "character".into(),
                canonical_name: "晚".into(),
                first_seen_chapter: 10,
                valid_at: None,
                invalid_at: None,
                archived: false,
                vector: vec![1.0, 0.0],
            },
            CanonVectorRow {
                entity_id: "zero".into(),
                entity_type: "character".into(),
                canonical_name: "零".into(),
                first_seen_chapter: 1,
                valid_at: None,
                invalid_at: None,
                archived: false,
                vector: vec![0.0, 0.0],
            },
        ],
        &[],
    )
    .await
    .unwrap();
    let (vhits, _) = mem
        .recall_vectors(Some(&[1.0, 0.0]), Some("character"), Some(5), 5)
        .await;
    assert!(vhits.is_empty());

    // LanceDB 后端：缺 id 列 / 缺 data 列 / 空 data 行 / FTS 非法列类型 & 缺表
    let dir = tmp_backend_dir("w3b-err");
    let pp = dir.to_str().unwrap().to_string();
    let lance = LanceDbCanonBackend::open(&pp).await.unwrap();
    let ids: HashSet<String> = ["k1".to_string()].into_iter().collect();

    let no_id = RecordBatch::try_new(
        Arc::new(Schema::new(vec![Field::new("x", DataType::Utf8, false)])),
        vec![Arc::new(StringArray::from(vec!["v"]))],
    )
    .unwrap();
    lance
        .inner
        .db
        .create_table("w3b_no_id", vec![no_id])
        .execute()
        .await
        .unwrap();
    let (_, deg_no_id) = lance.load_raw_rows_by_ids("w3b_no_id", &ids).await.unwrap();
    assert!(deg_no_id);

    let no_data = RecordBatch::try_new(
        Arc::new(Schema::new(vec![Field::new("id", DataType::Utf8, false)])),
        vec![Arc::new(StringArray::from(vec!["k1"]))],
    )
    .unwrap();
    lance
        .inner
        .db
        .create_table("w3b_no_data", vec![no_data])
        .execute()
        .await
        .unwrap();
    assert!(lance
        .load_raw_rows_by_ids("w3b_no_data", &ids)
        .await
        .is_err());

    let empty_data = RecordBatch::try_new(
        Arc::new(Schema::new(vec![
            Field::new("id", DataType::Utf8, false),
            Field::new("data", DataType::Utf8, false),
        ])),
        vec![
            Arc::new(StringArray::from(vec!["k1"])),
            Arc::new(StringArray::from(vec![""])),
        ],
    )
    .unwrap();
    lance
        .inner
        .db
        .create_table("w3b_empty_data", vec![empty_data])
        .execute()
        .await
        .unwrap();
    let (empty_rows, empty_deg) = lance
        .load_raw_rows_by_ids("w3b_empty_data", &ids)
        .await
        .unwrap();
    assert!(empty_rows.is_empty() && !empty_deg);

    // 破坏 canon_episodes 为 Int32 fts_text 触发 fts_query + like 双失败分支
    let bad_ep = RecordBatch::try_new(
        Arc::new(Schema::new(vec![Field::new(
            "fts_text",
            DataType::Int32,
            false,
        )])),
        vec![Arc::new(Int32Array::from(vec![1]))],
    )
    .unwrap();
    lance
        .inner
        .db
        .drop_table(CANON_TABLE_EPISODES, &[])
        .await
        .unwrap();
    lance
        .inner
        .db
        .create_table(CANON_TABLE_EPISODES, vec![bad_ep])
        .execute()
        .await
        .unwrap();
    let (_, ep_deg) = lance.recall_fts("alpha", Some("episode"), 5).await;
    assert!(ep_deg);

    crate::canon::store::invalidate_canon_store_cache(&pp);
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn lancedb_backend_covers_fts_vectors_raw_rows_and_compact() {
    let dir = tmp_backend_dir("lance-full");
    let pp = dir.to_str().unwrap().to_string();
    let lance = LanceDbCanonBackend::open(&pp).await.unwrap();

    assert_eq!(
        lance
            .load_raw_rows_by_ids(CANON_TABLE_ENTITIES, &HashSet::new())
            .await
            .unwrap(),
        (Vec::new(), false)
    );
    let ids: HashSet<String> = ["ent-hero".to_string()].into_iter().collect();
    assert_eq!(
        lance
            .load_raw_rows_by_ids("nonexistent_tbl", &ids)
            .await
            .unwrap(),
        (Vec::new(), true)
    );

    let mut ent = sample_entity();
    ent.wish = vec!["AlphaToken".into()];
    lance.upsert_entities(&[ent]).await.unwrap();
    let raw = lance
        .load_raw_rows_by_ids(CANON_TABLE_ENTITIES, &ids)
        .await
        .unwrap();
    assert!(!raw.1);
    assert_eq!(raw.0.len(), 1);

    let vrow = CanonVectorRow {
        entity_id: "ent-hero".into(),
        entity_type: "character".into(),
        canonical_name: "林清".into(),
        first_seen_chapter: 1,
        valid_at: Some(1),
        invalid_at: None,
        archived: false,
        vector: vec![1.0, 0.0, 0.0, 0.0],
    };
    lance
        .sync_entity_vectors(&[vrow], &["ent-gone".to_string()])
        .await
        .unwrap();
    assert_eq!(
        lance.recall_vectors(None, None, None, 5).await,
        (Vec::new(), false)
    );
    let (vhits, vdeg) = lance
        .recall_vectors(Some(&[1.0, 0.0, 0.0, 0.0]), None, None, 5)
        .await;
    assert!(!vdeg);
    assert_eq!(vhits.len(), 1);
    let (bad_vhits, bad_vdeg) = lance.recall_vectors(Some(&[1.0, 0.0]), None, None, 5).await;
    assert!(bad_vhits.is_empty());
    assert!(bad_vdeg);

    assert_eq!(lance.recall_fts("   ", None, 5).await, (Vec::new(), false));
    let _ = lance.recall_fts("AlphaToken", Some("episode"), 5).await;
    let _ = lance.recall_fts("AlphaToken", Some("edge"), 5).await;
    let _ = lance.recall_fts("AlphaToken", Some("world_fact"), 5).await;
    let _ = lance.recall_fts("AlphaToken", Some("character"), 5).await;
    let _ = lance
        .recall_fts("不存在的纯中文词", Some("character"), 5)
        .await;
    let (all_hits, _) = lance.recall_fts("AlphaToken", None, 5).await;
    assert!(!all_hits.is_empty());

    lance.compact_tables().await.unwrap();
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn w3c4_backend_sync_errors_events_rollback_and_archived_fts_skip() {
    // 1) InMemoryCanonBackend: events rollback + archived episode/edge skipped in recall_fts.
    let mem = InMemoryCanonBackend::new();
    let req = SupersedeRequest {
        old_edge_ids: vec![],
        cap_chapter: 2,
        new_edges: vec![],
        caused_by: Some("w3c4".into()),
    };
    let mut ev = CanonEvent::new_supersede(1, &req);
    mem.append_canon_event(&mut ev).await.unwrap();
    mem.rollback_table_version(CANON_TABLE_EVENTS, 0, "w3c4")
        .await
        .unwrap();
    mem.rollback_table_version(CANON_TABLE_EVENTS, 99, "w3c4-oob")
        .await
        .unwrap();

    let mut arch_ep = CanonEpisode::new("ep-arch", 1, "e1", "d-arch");
    arch_ep.summary = "ArchToken".into();
    arch_ep.archived = true;
    mem.ingest_episode(arch_ep).await.unwrap();
    let mut arch_edge = CanonEdge::new("ed-arch", "e1", "e2", "ArchToken", EdgeKind::WorldFact);
    arch_edge.archived = true;
    mem.upsert_edge(arch_edge).await.unwrap();
    let (hits, deg) = mem.recall_fts("ArchToken", None, 5).await;
    assert!(!deg);
    assert!(hits.is_empty(), "archived episode/edge must be skipped");

    // 2) LanceDbCanonBackend: sync_entity_vectors upsert/delete error propagation.
    let dir = std::env::temp_dir().join(format!(
        "nb-w3c4-backend-{}-{}",
        std::process::id(),
        uuid::Uuid::new_v4().simple()
    ));
    std::fs::create_dir_all(&dir).unwrap();
    let pp = dir.to_string_lossy().to_string();
    let lance = LanceDbCanonBackend::open(&pp).await.unwrap();
    let bad_vec = CanonVectorRow {
        entity_id: "e-bad".into(),
        entity_type: "character".into(),
        canonical_name: "坏向量".into(),
        first_seen_chapter: 1,
        valid_at: Some(1),
        invalid_at: None,
        archived: false,
        vector: Vec::new(),
    };
    assert!(lance
        .sync_entity_vectors(std::slice::from_ref(&bad_vec), &[])
        .await
        .is_err());

    // Corrupt canon_vectors without entity_id triggers delete_canon_vectors Err.
    let corrupt_batch = arrow_array::RecordBatch::try_new(
        std::sync::Arc::new(arrow_schema::Schema::new(vec![arrow_schema::Field::new(
            "wrong",
            arrow_schema::DataType::Utf8,
            false,
        )])),
        vec![std::sync::Arc::new(arrow_array::StringArray::from(vec![
            "x",
        ]))],
    )
    .unwrap();
    lance
        .inner
        .db
        .create_table(
            crate::canon::backfill::CANON_TABLE_VECTORS,
            vec![corrupt_batch],
        )
        .execute()
        .await
        .unwrap();
    assert!(lance
        .sync_entity_vectors(&[], &["e1".to_string()])
        .await
        .is_err());

    crate::canon::store::invalidate_canon_store_cache(&pp);
    let _ = std::fs::remove_dir_all(&dir);
}

#[cfg(unix)]
#[tokio::test]
async fn w3c5_unix_readonly_fts_fallback_to_like_marks_degraded() {
    use arrow_array::{BooleanArray, RecordBatch, StringArray};
    use arrow_schema::{DataType, Field, Schema};
    use std::os::unix::fs::PermissionsExt;

    struct RestorePerms(Vec<(std::path::PathBuf, u32)>);
    impl Drop for RestorePerms {
        fn drop(&mut self) {
            for (p, mode) in self.0.iter().rev() {
                let _ = std::fs::set_permissions(p, std::fs::Permissions::from_mode(*mode));
            }
        }
    }

    let dir = tmp_backend_dir("w3c5-unix-ro-fts");
    let pp = dir.to_string_lossy().to_string();
    let lance = LanceDbCanonBackend::open(&pp).await.unwrap();

    let batch = RecordBatch::try_new(
        Arc::new(Schema::new(vec![
            Field::new("archived", DataType::Boolean, true),
            Field::new("fts_text", DataType::Utf8, true),
            Field::new("data", DataType::Utf8, false),
        ])),
        vec![
            Arc::new(BooleanArray::from(vec![Some(false)])),
            Arc::new(StringArray::from(vec![Some("FallbackToken")])),
            Arc::new(StringArray::from(vec![Some(
                r#"{"id":"e-fb","type":"character","canonical_name":"FallbackToken","first_seen_chapter":1,"archived":false}"#,
            )])),
        ],
    )
    .unwrap();
    lance
        .inner
        .db
        .drop_table(CANON_TABLE_ENTITIES, &[])
        .await
        .unwrap();
    lance
        .inner
        .db
        .create_table(CANON_TABLE_ENTITIES, vec![batch])
        .execute()
        .await
        .unwrap();

    let db_root = std::path::PathBuf::from(crate::canon::store_state::db_path(&pp));
    let ent_dir = db_root.join(format!("{CANON_TABLE_ENTITIES}.lance"));
    if !ent_dir.is_dir() {
        crate::canon::store::invalidate_canon_store_cache(&pp);
        let _ = std::fs::remove_dir_all(&dir);
        return;
    }

    let mut saved = vec![(
        ent_dir.clone(),
        std::fs::metadata(&ent_dir).unwrap().permissions().mode(),
    )];
    let mut subdirs = Vec::new();
    if let Ok(rd) = std::fs::read_dir(&ent_dir) {
        for entry in rd.flatten() {
            let p = entry.path();
            if p.is_dir() {
                saved.push((
                    p.clone(),
                    std::fs::metadata(&p).unwrap().permissions().mode(),
                ));
                subdirs.push(p);
            }
        }
    }
    let _guard = RestorePerms(saved);
    for p in &subdirs {
        std::fs::set_permissions(p, std::fs::Permissions::from_mode(0o555)).unwrap();
    }
    std::fs::set_permissions(&ent_dir, std::fs::Permissions::from_mode(0o555)).unwrap();

    let versions_dir = ent_dir.join("_versions");
    let probe_dir = if versions_dir.is_dir() {
        &versions_dir
    } else {
        &ent_dir
    };
    let probe = probe_dir.join(".w3c5_probe");
    if std::fs::write(&probe, b"x").is_ok() {
        let _ = std::fs::remove_file(&probe);
        drop(_guard);
        crate::canon::store::invalidate_canon_store_cache(&pp);
        let _ = std::fs::remove_dir_all(&dir);
        return;
    }

    // FTS index creation fails on read-only dir with an error mentioning FTS/index
    // (treated as missing-index by is_missing_fts_index_error -> fts_unexpected = false),
    // while read-only LIKE fallback succeeds -> returns (hits, false).
    let (hits, degraded) = lance
        .recall_fts("FallbackToken", Some("character"), 5)
        .await;
    assert!(!degraded);
    assert!(!hits.is_empty());

    // Dual-failure branch: make `data/` unreadable so LIKE fallback also fails -> degraded = true.
    let data_dir = ent_dir.join("data");
    if data_dir.is_dir() {
        let orig_data_mode = std::fs::metadata(&data_dir).unwrap().permissions().mode();
        let _data_guard = RestorePerms(vec![(data_dir.clone(), orig_data_mode)]);
        if std::fs::set_permissions(&data_dir, std::fs::Permissions::from_mode(0o000)).is_ok()
            && std::fs::read_dir(&data_dir).is_err()
        {
            let (hits2, degraded2) = lance
                .recall_fts("FallbackToken", Some("character"), 5)
                .await;
            assert!(hits2.is_empty());
            assert!(degraded2);
        }
    }

    drop(_guard);
    crate::canon::store::invalidate_canon_store_cache(&pp);
    let _ = std::fs::remove_dir_all(&dir);
}
