// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use std::sync::Arc;

use arrow_array::{BooleanArray, Int32Array, Int64Array, RecordBatch, StringArray};
use arrow_schema::{DataType, Field, Schema};

use super::*;

fn w3c3_tmp_project(tag: &str) -> std::path::PathBuf {
    let dir = std::env::temp_dir().join(format!(
        "nb-w3c3-store-{tag}-{}-{}",
        std::process::id(),
        uuid::Uuid::new_v4().simple()
    ));
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

fn w3c3_edge(id: &str, v: Option<i32>, inv: Option<i32>) -> CanonEdge {
    let mut e = CanonEdge::new(id, "src", "tgt", "rel", EdgeKind::WorldFact);
    e.valid_at = v;
    e.invalid_at = inv;
    e
}

#[tokio::test]
async fn w3c3_upsert_entities_and_edges_schema_error_paths() {
    let dir = w3c3_tmp_project("upsert-errs");
    let pp = dir.to_string_lossy().to_string();
    let store = CanonStore::open(&pp).await.unwrap();

    // 1) canon_entities missing `id` column triggers query error.
    let no_id = RecordBatch::try_new(
        Arc::new(Schema::new(vec![Field::new("data", DataType::Utf8, false)])),
        vec![Arc::new(StringArray::from(vec!["{}"]))],
    )
    .unwrap();
    store
        .db
        .drop_table(CANON_TABLE_ENTITIES, &[])
        .await
        .unwrap();
    store
        .db
        .create_table(CANON_TABLE_ENTITIES, vec![no_id])
        .execute()
        .await
        .unwrap();
    let ent = CanonEntity::new("e1", "character", "林渊", 1);
    let err_q = store
        .upsert_entities(std::slice::from_ref(&ent))
        .await
        .unwrap_err();
    assert!(err_q.contains("existing entities"), "{err_q}");

    // 2) canon_entities with `id` but missing `data` column triggers read_data_column error.
    let no_data = RecordBatch::try_new(
        Arc::new(Schema::new(vec![Field::new("id", DataType::Utf8, false)])),
        vec![Arc::new(StringArray::from(vec!["e1"]))],
    )
    .unwrap();
    store
        .db
        .drop_table(CANON_TABLE_ENTITIES, &[])
        .await
        .unwrap();
    store
        .db
        .create_table(CANON_TABLE_ENTITIES, vec![no_data])
        .execute()
        .await
        .unwrap();
    assert!(store.upsert_entities(&[ent]).await.is_err());

    // 3) Empty canon_edges with mismatched schema triggers bulk add error.
    let empty_wrong = RecordBatch::new_empty(Arc::new(Schema::new(vec![Field::new(
        "id",
        DataType::Int32,
        false,
    )])));
    store.db.drop_table(CANON_TABLE_EDGES, &[]).await.unwrap();
    store
        .db
        .create_table(CANON_TABLE_EDGES, vec![empty_wrong])
        .execute()
        .await
        .unwrap();
    let err_bulk = store
        .upsert_edges(vec![w3c3_edge("e-bulk", Some(1), None)])
        .await
        .unwrap_err();
    assert!(err_bulk.contains("edges bulk add"), "{err_bulk}");

    invalidate_canon_store_cache(&pp);
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn w3c3_invalidate_edge_and_supersede_rollback_error_paths() {
    let dir = w3c3_tmp_project("inv-sup-errs");
    let pp = dir.to_string_lossy().to_string();
    let store = CanonStore::open(&pp).await.unwrap();

    // 1) canon_edges with extra non-null column causes supersede cap write failure + rollback.
    let old_edge = w3c3_edge("e-old", Some(1), None);
    let base_batch = edges_batch(&old_edge).unwrap();
    let mut fields: Vec<Field> = edges_schema()
        .fields()
        .iter()
        .map(|f| (**f).clone())
        .collect();
    fields.push(Field::new("extra_req", DataType::Int32, false));
    let mut cols = base_batch.columns().to_vec();
    cols.push(Arc::new(Int32Array::from(vec![7])));
    let extra_batch = RecordBatch::try_new(Arc::new(Schema::new(fields)), cols).unwrap();
    store.db.drop_table(CANON_TABLE_EDGES, &[]).await.unwrap();
    store
        .db
        .create_table(CANON_TABLE_EDGES, vec![extra_batch])
        .execute()
        .await
        .unwrap();
    let sup_err = store
        .supersede_edges(SupersedeRequest {
            old_edge_ids: vec!["e-old".to_string()],
            new_edges: vec![w3c3_edge("e-new", Some(2), None)],
            cap_chapter: 2,
            caused_by: None,
        })
        .await
        .unwrap_err();
    assert!(!sup_err.is_empty());

    // 2) canon_edges missing `id` column triggers invalidate_edge query error.
    let no_id = RecordBatch::try_new(
        Arc::new(Schema::new(vec![Field::new("data", DataType::Utf8, false)])),
        vec![Arc::new(StringArray::from(vec!["{}"]))],
    )
    .unwrap();
    store.db.drop_table(CANON_TABLE_EDGES, &[]).await.unwrap();
    store
        .db
        .create_table(CANON_TABLE_EDGES, vec![no_id])
        .execute()
        .await
        .unwrap();
    let err_q = store.invalidate_edge("e1", 2).await.unwrap_err();
    assert!(err_q.contains("edge"), "{err_q}");

    // 3) canon_edges with corrupt JSON triggers read_edges error.
    let bad_json = RecordBatch::try_new(
        Arc::new(Schema::new(vec![
            Field::new("id", DataType::Utf8, false),
            Field::new("data", DataType::Utf8, false),
        ])),
        vec![
            Arc::new(StringArray::from(vec!["e-bad"])),
            Arc::new(StringArray::from(vec!["{bad-json"])),
        ],
    )
    .unwrap();
    store.db.drop_table(CANON_TABLE_EDGES, &[]).await.unwrap();
    store
        .db
        .create_table(CANON_TABLE_EDGES, vec![bad_json])
        .execute()
        .await
        .unwrap();
    assert!(store.invalidate_edge("e-bad", 2).await.is_err());

    invalidate_canon_store_cache(&pp);
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn w3c3_query_edges_slim_and_corrupt_json_and_bitemporal_error() {
    let dir = w3c3_tmp_project("edge-query-errs");
    let pp = dir.to_string_lossy().to_string();
    let store = CanonStore::open(&pp).await.unwrap();

    // 1) Slim canon_edges without created_at/expired_at hits sql_is_exact fallback branch.
    let valid_json = serde_json::to_string(&w3c3_edge("e-slim", Some(1), None)).unwrap();
    let slim_batch = RecordBatch::try_new(
        Arc::new(Schema::new(vec![
            Field::new("id", DataType::Utf8, false),
            Field::new("archived", DataType::Boolean, true),
            Field::new("data", DataType::Utf8, false),
        ])),
        vec![
            Arc::new(StringArray::from(vec!["e-slim"])),
            Arc::new(BooleanArray::from(vec![Some(false)])),
            Arc::new(StringArray::from(vec![valid_json])),
        ],
    )
    .unwrap();
    store.db.drop_table(CANON_TABLE_EDGES, &[]).await.unwrap();
    store
        .db
        .create_table(CANON_TABLE_EDGES, vec![slim_batch])
        .execute()
        .await
        .unwrap();
    let filter_exact = CanonEdgeFilter {
        include_txn_retracted: Some(true),
        as_of_txn_time: None,
        ..Default::default()
    };
    let (paged, total) = store.query_edges_paged(&filter_exact).await.unwrap();
    assert_eq!(total, 1);
    assert_eq!(paged.len(), 1);

    // 2) canon_edges with txn cols and corrupt JSON triggers deserialize error in paged path.
    let corrupt_batch = RecordBatch::try_new(
        Arc::new(Schema::new(vec![
            Field::new("id", DataType::Utf8, false),
            Field::new("archived", DataType::Boolean, true),
            Field::new("created_at", DataType::Int64, true),
            Field::new("expired_at", DataType::Int64, true),
            Field::new("data", DataType::Utf8, false),
        ])),
        vec![
            Arc::new(StringArray::from(vec!["e-corrupt"])),
            Arc::new(BooleanArray::from(vec![Some(false)])),
            Arc::new(Int64Array::from(vec![Some(10i64)])),
            Arc::new(Int64Array::from(vec![None::<i64>])),
            Arc::new(StringArray::from(vec!["{bad-json"])),
        ],
    )
    .unwrap();
    store.db.drop_table(CANON_TABLE_EDGES, &[]).await.unwrap();
    store
        .db
        .create_table(CANON_TABLE_EDGES, vec![corrupt_batch])
        .execute()
        .await
        .unwrap();
    let err_deser = store
        .query_edges_paged(&CanonEdgeFilter::default())
        .await
        .unwrap_err();
    assert!(err_deser.contains("deserialize edge"), "{err_deser}");

    // 3) Dropped canon_edges triggers query_edges_bitemporal error propagation.
    store.db.drop_table(CANON_TABLE_EDGES, &[]).await.unwrap();
    assert!(store
        .query_edges_bitemporal(&CanonEdgeFilter::default(), &BitemporalFilter::default())
        .await
        .is_err());

    invalidate_canon_store_cache(&pp);
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn w3c3_events_and_episodes_corrupt_schema_error_paths() {
    let dir = w3c3_tmp_project("ev-ep-errs");
    let pp = dir.to_string_lossy().to_string();
    let store = CanonStore::open(&pp).await.unwrap();

    let mut ev = CanonEvent::new_supersede(
        1,
        &SupersedeRequest {
            old_edge_ids: vec![],
            new_edges: vec![],
            cap_chapter: 1,
            caused_by: None,
        },
    );

    // 1) canon_events missing `id` column triggers query events error.
    let ev_no_id = RecordBatch::try_new(
        Arc::new(Schema::new(vec![Field::new("data", DataType::Utf8, false)])),
        vec![Arc::new(StringArray::from(vec!["{}"]))],
    )
    .unwrap();
    store.db.drop_table(CANON_TABLE_EVENTS, &[]).await.unwrap();
    store
        .db
        .create_table(CANON_TABLE_EVENTS, vec![ev_no_id])
        .execute()
        .await
        .unwrap();
    let err_ev_q = store.append_canon_event(&mut ev).await.unwrap_err();
    assert!(err_ev_q.contains("events"), "{err_ev_q}");

    // 2) canon_events with mismatched extra column triggers events add error.
    let ev_wrong = RecordBatch::try_new(
        Arc::new(Schema::new(vec![
            Field::new("id", DataType::Utf8, false),
            Field::new("extra", DataType::Int32, false),
        ])),
        vec![
            Arc::new(StringArray::from(vec!["other-id"])),
            Arc::new(Int32Array::from(vec![1])),
        ],
    )
    .unwrap();
    store.db.drop_table(CANON_TABLE_EVENTS, &[]).await.unwrap();
    store
        .db
        .create_table(CANON_TABLE_EVENTS, vec![ev_wrong])
        .execute()
        .await
        .unwrap();
    let err_ev_add = store.append_canon_event(&mut ev).await.unwrap_err();
    assert!(err_ev_add.contains("events add"), "{err_ev_add}");

    // 3) canon_episodes missing filter columns triggers dup-check query error.
    let ep_slim = RecordBatch::try_new(
        Arc::new(Schema::new(vec![Field::new("id", DataType::Utf8, false)])),
        vec![Arc::new(StringArray::from(vec!["ep0"]))],
    )
    .unwrap();
    store
        .db
        .drop_table(CANON_TABLE_EPISODES, &[])
        .await
        .unwrap();
    store
        .db
        .create_table(CANON_TABLE_EPISODES, vec![ep_slim])
        .execute()
        .await
        .unwrap();
    let err_dup = store
        .ingest_episode(CanonEpisode::new("ep1", 1, "e1", "d1"))
        .await
        .unwrap_err();
    assert!(err_dup.contains("dup-check"), "{err_dup}");

    // 4) canon_episodes with matching row and corrupt JSON triggers read_episodes error in ingest.
    let ep_bad_json = RecordBatch::try_new(
        Arc::new(Schema::new(vec![
            Field::new("id", DataType::Utf8, false),
            Field::new("chapter_number", DataType::Int32, false),
            Field::new("digest", DataType::Utf8, false),
            Field::new("archived", DataType::Boolean, true),
            Field::new("data", DataType::Utf8, false),
        ])),
        vec![
            Arc::new(StringArray::from(vec!["ep1"])),
            Arc::new(Int32Array::from(vec![1])),
            Arc::new(StringArray::from(vec!["d1"])),
            Arc::new(BooleanArray::from(vec![Some(false)])),
            Arc::new(StringArray::from(vec!["{bad-json"])),
        ],
    )
    .unwrap();
    store
        .db
        .drop_table(CANON_TABLE_EPISODES, &[])
        .await
        .unwrap();
    store
        .db
        .create_table(CANON_TABLE_EPISODES, vec![ep_bad_json])
        .execute()
        .await
        .unwrap();
    assert!(store
        .ingest_episode(CanonEpisode::new("ep2", 1, "e1", "d1"))
        .await
        .is_err());

    // 5) query_episodes_by_chapter hits read_episodes error on corrupt JSON.
    assert!(store
        .query_episodes_by_chapter(1, None, None)
        .await
        .is_err());

    // 6) query_episodes_by_chapter hits missing episode id column when `id` is Int32.
    let ep_int_id = RecordBatch::try_new(
        Arc::new(Schema::new(vec![
            Field::new("id", DataType::Int32, false),
            Field::new("chapter_number", DataType::Int32, false),
            Field::new("archived", DataType::Boolean, true),
            Field::new("data", DataType::Utf8, false),
        ])),
        vec![
            Arc::new(Int32Array::from(vec![1])),
            Arc::new(Int32Array::from(vec![1])),
            Arc::new(BooleanArray::from(vec![Some(false)])),
            Arc::new(StringArray::from(vec!["{}"])),
        ],
    )
    .unwrap();
    store
        .db
        .drop_table(CANON_TABLE_EPISODES, &[])
        .await
        .unwrap();
    store
        .db
        .create_table(CANON_TABLE_EPISODES, vec![ep_int_id])
        .execute()
        .await
        .unwrap();
    let err_id_col = store
        .query_episodes_by_chapter(1, None, None)
        .await
        .unwrap_err();
    assert!(
        err_id_col.contains("missing episode id column"),
        "{err_id_col}"
    );

    invalidate_canon_store_cache(&pp);
    let _ = std::fs::remove_dir_all(&dir);
}
