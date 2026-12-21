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

#[tokio::test]
async fn w3c4_store_upsert_invalidate_supersede_query_and_open_edges() {
    let dir = w3c3_tmp_project("edges");
    let pp = dir.to_string_lossy().to_string();
    let store = CanonStore::open(&pp).await.expect("open store");

    // 1) rollback_table_version on missing table returns Err.
    assert!(store
        .rollback_table_version("no_such_table", 1, "w3c4")
        .await
        .is_err());

    // 2) upsert_entities empty slice and in-batch duplicate merge.
    assert_eq!(store.upsert_entities(&[]).await.unwrap(), 0);
    let mut e1a = CanonEntity::new("ent-dup", "character", "林渊", 1);
    e1a.wish = vec!["w1".into()];
    let mut e1b = CanonEntity::new("ent-dup", "character", "林渊", 1);
    e1b.wish = vec!["w2".into()];
    assert_eq!(store.upsert_entities(&[e1a, e1b]).await.unwrap(), 1);

    // 3) invalidate_edge: missing -> Ok(false); already capped -> Ok(true).
    assert!(!store.invalidate_edge("missing-edge", 5).await.unwrap());
    let edge = w3c3_edge("ed-cap", Some(1), Some(3));
    store.upsert_edge(edge).await.unwrap();
    assert!(store.invalidate_edge("ed-cap", 5).await.unwrap());

    // 4) supersede_edges: empty new_edges, duplicate skipped, same-id snapshot update.
    let mut dup_edge = w3c3_edge("ed-dup", Some(1), None);
    dup_edge.digest = "dup-digest-w3c4".into();
    store.upsert_edge(dup_edge.clone()).await.unwrap();
    let mut dup_copy = w3c3_edge("ed-dup-2", Some(1), None);
    dup_copy.digest = "dup-digest-w3c4".into();
    let empty_res = store
        .supersede_edges(SupersedeRequest {
            old_edge_ids: vec![],
            cap_chapter: 2,
            new_edges: vec![],
            caused_by: None,
        })
        .await
        .unwrap();
    assert_eq!(empty_res.inserted, 0);

    let sup_res = store
        .supersede_edges(SupersedeRequest {
            old_edge_ids: vec![],
            cap_chapter: 2,
            new_edges: vec![
                dup_copy,
                w3c3_edge("ed-new", Some(2), None),
                w3c3_edge("ed-new", Some(3), None),
            ],
            caused_by: Some("w3c4".into()),
        })
        .await
        .unwrap();
    assert_eq!(sup_res.duplicate_skipped, 1);
    assert_eq!(sup_res.inserted, 2);

    // 5) query_edges / query_edges_paged empty filter, limit=0, offset >= total.
    let empty_filter = CanonEdgeFilter {
        edge_kinds: Some(vec![]),
        ..Default::default()
    };
    assert!(store.query_edges(&empty_filter).await.unwrap().is_empty());
    assert!(store
        .query_edges(&CanonEdgeFilter {
            limit: Some(0),
            ..Default::default()
        })
        .await
        .unwrap()
        .is_empty());
    let (paged_empty, paged_empty_total) = store.query_edges_paged(&empty_filter).await.unwrap();
    assert!(paged_empty.is_empty());
    assert_eq!(paged_empty_total, 0);
    let (paged_oob, _oob_total) = store
        .query_edges_paged(&CanonEdgeFilter {
            offset: Some(999),
            limit: Some(10),
            ..Default::default()
        })
        .await
        .unwrap();
    assert!(paged_oob.is_empty());

    // 6) upsert_entities empty data payload & corrupt JSON & existing duplicate rows.
    let dup_existing = crate::canon::store_state::entities_batch_many(&[
        CanonEntity::new("ent-x", "character", "甲", 1),
        CanonEntity::new("ent-x", "character", "甲", 2),
    ])
    .unwrap();
    store
        .db
        .drop_table(CANON_TABLE_ENTITIES, &[])
        .await
        .unwrap();
    store
        .db
        .create_table(CANON_TABLE_ENTITIES, vec![dup_existing])
        .execute()
        .await
        .unwrap();
    assert_eq!(
        store
            .upsert_entities(std::slice::from_ref(&CanonEntity::new(
                "ent-x",
                "character",
                "甲",
                1
            )))
            .await
            .unwrap(),
        1
    );

    let empty_data = RecordBatch::try_new(
        Arc::new(Schema::new(vec![
            Field::new("id", DataType::Utf8, false),
            Field::new("data", DataType::Utf8, false),
        ])),
        vec![
            Arc::new(StringArray::from(vec!["ent-empty"])),
            Arc::new(StringArray::from(vec![""])),
        ],
    )
    .unwrap();
    store
        .db
        .drop_table(CANON_TABLE_ENTITIES, &[])
        .await
        .unwrap();
    store
        .db
        .create_table(CANON_TABLE_ENTITIES, vec![empty_data])
        .execute()
        .await
        .unwrap();
    assert!(store
        .upsert_entities(std::slice::from_ref(&CanonEntity::new(
            "ent-empty",
            "character",
            "空",
            1
        )))
        .await
        .unwrap_err()
        .contains("empty data payload"));

    let bad_json = RecordBatch::try_new(
        Arc::new(Schema::new(vec![
            Field::new("id", DataType::Utf8, false),
            Field::new("data", DataType::Utf8, false),
        ])),
        vec![
            Arc::new(StringArray::from(vec!["ent-bad"])),
            Arc::new(StringArray::from(vec!["{not-json"])),
        ],
    )
    .unwrap();
    store
        .db
        .drop_table(CANON_TABLE_ENTITIES, &[])
        .await
        .unwrap();
    store
        .db
        .create_table(CANON_TABLE_ENTITIES, vec![bad_json])
        .execute()
        .await
        .unwrap();
    assert!(store
        .upsert_entities(std::slice::from_ref(&CanonEntity::new(
            "ent-bad",
            "character",
            "坏",
            1
        )))
        .await
        .unwrap_err()
        .contains("corrupt canon_entities row JSON"));

    // 7) open_without_auto_migrate with existing canon_meta only (no core tables).
    let meta_only_dir = w3c3_tmp_project("meta-only");
    let meta_pp = meta_only_dir.to_string_lossy().to_string();
    let meta_db_path = crate::canon::store_state::db_path(&meta_pp);
    std::fs::create_dir_all(&meta_db_path).unwrap();
    let db = lancedb::connect(&meta_db_path).execute().await.unwrap();
    let manifest_json = serde_json::to_string(&SchemaManifest::new(SchemaVersion(1))).unwrap();
    let meta_batch = RecordBatch::try_new(
        Arc::new(Schema::new(vec![
            Field::new("key", DataType::Utf8, false),
            Field::new("value", DataType::Utf8, false),
        ])),
        vec![
            Arc::new(StringArray::from(vec!["schema_version"])),
            Arc::new(StringArray::from(vec![manifest_json])),
        ],
    )
    .unwrap();
    db.create_table(CANON_TABLE_META, vec![meta_batch])
        .execute()
        .await
        .unwrap();
    drop(db);
    let reopened = CanonStore::open_without_auto_migrate(&meta_pp)
        .await
        .unwrap();
    assert_eq!(reopened.manifest.version, SchemaVersion(1));

    invalidate_canon_store_cache(&pp);
    invalidate_canon_store_cache(&meta_pp);
    let _ = std::fs::remove_dir_all(&dir);
    let _ = std::fs::remove_dir_all(&meta_only_dir);
}

#[tokio::test]
async fn w3c5_open_rejects_future_schema_and_filters_json_archived_episodes() {
    // 1) Future schema version in canon_meta must be refused by CanonStore::open.
    let future_dir = w3c3_tmp_project("w3c5-future");
    let future_pp = future_dir.to_string_lossy().to_string();
    let future_db_path = crate::canon::store_state::db_path(&future_pp);
    std::fs::create_dir_all(&future_db_path).unwrap();
    let db = lancedb::connect(&future_db_path).execute().await.unwrap();
    let future_ver = SchemaVersion(CURRENT_SCHEMA_VERSION.get() + 1);
    let manifest_json = serde_json::to_string(&SchemaManifest::new(future_ver)).unwrap();
    let meta_batch = RecordBatch::try_new(
        Arc::new(Schema::new(vec![
            Field::new("key", DataType::Utf8, false),
            Field::new("value", DataType::Utf8, false),
        ])),
        vec![
            Arc::new(StringArray::from(vec!["schema_version"])),
            Arc::new(StringArray::from(vec![manifest_json])),
        ],
    )
    .unwrap();
    db.create_table(CANON_TABLE_META, vec![meta_batch])
        .execute()
        .await
        .unwrap();
    drop(db);

    let err_msg = match CanonStore::open(&future_pp).await {
        Ok(_) => panic!("future schema version must be rejected"),
        Err(e) => e,
    };
    assert!(err_msg.contains("newer than supported"), "{err_msg}");
    invalidate_canon_store_cache(&future_pp);
    let _ = std::fs::remove_dir_all(&future_dir);

    // 2) Physical archived = false with JSON archived = true is filtered in query_episodes_by_chapter.
    let ep_dir = w3c3_tmp_project("w3c5-ep-arch");
    let ep_pp = ep_dir.to_string_lossy().to_string();
    let store = CanonStore::open(&ep_pp).await.unwrap();
    let mut archived_ep = CanonEpisode::new("ep-json-arch", 1, "e1", "d-arch");
    archived_ep.archived = true;
    let ep_json = serde_json::to_string(&archived_ep).unwrap();
    let ep_batch = RecordBatch::try_new(
        Arc::new(Schema::new(vec![
            Field::new("id", DataType::Utf8, false),
            Field::new("chapter_number", DataType::Int32, false),
            Field::new("archived", DataType::Boolean, true),
            Field::new("data", DataType::Utf8, false),
        ])),
        vec![
            Arc::new(StringArray::from(vec!["ep-json-arch"])),
            Arc::new(Int32Array::from(vec![1])),
            Arc::new(BooleanArray::from(vec![Some(false)])),
            Arc::new(StringArray::from(vec![ep_json])),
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
        .create_table(CANON_TABLE_EPISODES, vec![ep_batch])
        .execute()
        .await
        .unwrap();
    let (page, total) = store
        .query_episodes_by_chapter(1, None, None)
        .await
        .unwrap();
    assert_eq!(total, 1);
    assert!(page.is_empty());

    invalidate_canon_store_cache(&ep_pp);
    let _ = std::fs::remove_dir_all(&ep_dir);
}

#[cfg(unix)]
#[tokio::test]
async fn w3c5_unix_open_migrate_up_failure_clears_marker_and_invalidates() {
    use std::os::unix::fs::PermissionsExt;

    struct RestorePerms(Vec<(std::path::PathBuf, u32)>);
    impl Drop for RestorePerms {
        fn drop(&mut self) {
            for (p, mode) in self.0.iter().rev() {
                let _ = std::fs::set_permissions(p, std::fs::Permissions::from_mode(*mode));
            }
        }
    }

    let dir = w3c3_tmp_project("w3c5-unix-mig-fail");
    let pp = dir.to_string_lossy().to_string();
    let store = CanonStore::open(&pp).await.unwrap();

    // Downgrade persisted manifest to v1 and replace canon_entities with minimal schema so migrate_up writes.
    let v1_json = serde_json::to_string(&SchemaManifest::new(SchemaVersion(1))).unwrap();
    let meta_batch = RecordBatch::try_new(
        Arc::new(Schema::new(vec![
            Field::new("key", DataType::Utf8, false),
            Field::new("value", DataType::Utf8, false),
        ])),
        vec![
            Arc::new(StringArray::from(vec!["schema_version"])),
            Arc::new(StringArray::from(vec![v1_json])),
        ],
    )
    .unwrap();
    store.db.drop_table(CANON_TABLE_META, &[]).await.unwrap();
    store
        .db
        .create_table(CANON_TABLE_META, vec![meta_batch])
        .execute()
        .await
        .unwrap();

    let min_ent = RecordBatch::try_new(
        Arc::new(Schema::new(vec![
            Field::new("id", DataType::Utf8, false),
            Field::new("data", DataType::Utf8, false),
        ])),
        vec![
            Arc::new(StringArray::from(vec!["e1"])),
            Arc::new(StringArray::from(vec!["{}"])),
        ],
    )
    .unwrap();
    store
        .db
        .drop_table(CANON_TABLE_ENTITIES, &[])
        .await
        .unwrap();
    store
        .db
        .create_table(CANON_TABLE_ENTITIES, vec![min_ent])
        .execute()
        .await
        .unwrap();
    drop(store);
    invalidate_canon_store_cache(&pp);

    let db_root = std::path::PathBuf::from(crate::canon::store_state::db_path(&pp));
    let ent_dir = db_root.join(format!("{CANON_TABLE_ENTITIES}.lance"));
    if !ent_dir.is_dir() {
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
            let sub = entry.path();
            if sub.is_dir() {
                saved.push((
                    sub.clone(),
                    std::fs::metadata(&sub).unwrap().permissions().mode(),
                ));
                subdirs.push(sub);
            }
        }
    }
    let guard = RestorePerms(saved);
    for sub in &subdirs {
        std::fs::set_permissions(sub, std::fs::Permissions::from_mode(0o555)).unwrap();
    }
    std::fs::set_permissions(&ent_dir, std::fs::Permissions::from_mode(0o555)).unwrap();
    let probe_dir = if ent_dir.join("_versions").is_dir() {
        ent_dir.join("_versions")
    } else {
        ent_dir.clone()
    };
    let probe = probe_dir.join(".w3c5_probe");
    if std::fs::write(&probe, b"x").is_ok() {
        let _ = std::fs::remove_file(&probe);
        drop(guard);
        let _ = std::fs::remove_dir_all(&dir);
        return;
    }

    let open_res = CanonStore::open(&pp).await;
    assert!(open_res.is_err());
    let marker = pending_backfill_marker_path(&pp);
    assert!(
        !marker.exists(),
        "pending marker must be cleared on migrate_up error"
    );

    drop(guard);
    invalidate_canon_store_cache(&pp);
    let _ = std::fs::remove_dir_all(&dir);
}
