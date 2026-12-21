// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use std::sync::Arc;

use arrow_array::{BooleanArray, Int32Array, RecordBatch, StringArray};
use arrow_schema::{DataType, Field, Schema};

use super::*;

fn w3c2_tmp_project(tag: &str) -> std::path::PathBuf {
    let dir = std::env::temp_dir().join(format!(
        "nb-w3c2-store-{tag}-{}-{}",
        std::process::id(),
        uuid::Uuid::new_v4().simple()
    ));
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

fn w3c2_edge(id: &str, v: Option<i32>, inv: Option<i32>) -> CanonEdge {
    let mut e = CanonEdge::new(id, "src", "tgt", "rel", EdgeKind::WorldFact);
    e.valid_at = v;
    e.invalid_at = inv;
    e.known_by = vec!["pov".into()];
    e
}

#[tokio::test]
async fn w3c2_rollback_with_err_and_upsert_helpers_cover_ok_and_err_branches() {
    let dir = w3c2_tmp_project("rb-helpers");
    let pp = dir.to_string_lossy().to_string();
    let store = CanonStore::open(&pp).await.unwrap();

    // Seed an entity and verify rollback_with_err formats both Ok and Err rollback outcomes.
    let ent = CanonEntity::new("ent-1", "character", "林渊", 1);
    store.upsert_entity(ent.clone()).await.unwrap();
    let table = store
        .open_canon_table(CANON_TABLE_ENTITIES, "open entities")
        .await
        .unwrap();
    let valid_ver = table.version().await.unwrap();

    let ok_rb_msg =
        CanonStore::rollback_with_err(&table, valid_ver, "ctx-ok", "prefix", &"boom").await;
    assert_eq!(ok_rb_msg, "prefix: boom");

    let err_rb_msg =
        CanonStore::rollback_with_err(&table, 999_999, "ctx-err", "prefix", &"boom").await;
    assert!(
        err_rb_msg.contains("prefix: boom;") && err_rb_msg.contains("ctx-err"),
        "{err_rb_msg}"
    );

    // upsert_one_with_rollback: mismatched schema triggers add error + rollback.
    let bad_batch = RecordBatch::try_new(
        Arc::new(Schema::new(vec![Field::new(
            "wrong",
            DataType::Int32,
            false,
        )])),
        vec![Arc::new(Int32Array::from(vec![1]))],
    )
    .unwrap();
    let one_err = CanonStore::upsert_one_with_rollback(
        &table,
        "id = 'ent-1'",
        bad_batch.clone(),
        "v-ctx",
        "d-ctx",
        "rb-one",
        "add-one",
    )
    .await
    .unwrap_err();
    assert!(one_err.contains("add-one:"), "{one_err}");
    // Verify original entity was restored after rollback.
    let rows = table
        .query()
        .only_if("id = 'ent-1'")
        .execute()
        .await
        .unwrap()
        .try_collect::<Vec<_>>()
        .await
        .unwrap();
    assert_eq!(rows.iter().map(|b| b.num_rows()).sum::<usize>(), 1);

    // upsert_batch_with_rollback: bad SQL filter triggers delete error + rollback.
    let good_batch = entities_batch(&ent).unwrap();
    let del_err = CanonStore::upsert_batch_with_rollback(
        &table,
        vec![("invalid sql ((((".to_string(), good_batch)],
        "v-ctx",
        "rb-del",
        "del-pfx",
        "rb-add",
        "add-pfx",
    )
    .await
    .unwrap_err();
    assert!(del_err.contains("del-pfx:"), "{del_err}");

    // upsert_batch_with_rollback: mismatched batch triggers add error + rollback.
    let add_err = CanonStore::upsert_batch_with_rollback(
        &table,
        vec![("id = 'ent-1'".to_string(), bad_batch)],
        "v-ctx",
        "rb-del",
        "del-pfx",
        "rb-add",
        "add-pfx",
    )
    .await
    .unwrap_err();
    assert!(add_err.contains("add-pfx:"), "{add_err}");

    // invalidate_edge: missing edge returns Ok(false); valid edge caps and returns Ok(true).
    assert!(!store.invalidate_edge("no-such-edge", 5).await.unwrap());
    store
        .upsert_edge(w3c2_edge("e-cap", Some(1), None))
        .await
        .unwrap();
    assert!(store.invalidate_edge("e-cap", 5).await.unwrap());
    // Idempotent re-cap at higher chapter returns Ok(true) without downgrading.
    assert!(store.invalidate_edge("e-cap", 10).await.unwrap());

    invalidate_canon_store_cache(&pp);
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn w3c2_open_pending_backfill_marker_and_query_edge_paths() {
    let dir = w3c2_tmp_project("pending-bf");
    let pp = dir.to_string_lossy().to_string();

    // Seed store at CURRENT_SCHEMA_VERSION, invalidate cache, drop pending marker, and re-open.
    let store = CanonStore::open(&pp).await.unwrap();
    store
        .upsert_entity(CanonEntity::new("e1", "character", "渊", 1))
        .await
        .unwrap();
    store
        .upsert_edge(w3c2_edge("edge-1", Some(1), None))
        .await
        .unwrap();
    let mut ep_active = CanonEpisode::new("ep-active", 2, "e1", "dig-a");
    ep_active.summary = "active".to_string();
    assert!(store.ingest_episode(ep_active.clone()).await.unwrap());
    // Duplicate ingest returns Ok(false).
    assert!(!store.ingest_episode(ep_active).await.unwrap());
    let mut ep_arch = CanonEpisode::new("ep-arch", 2, "e1", "dig-b");
    ep_arch.archived = true;
    assert!(store.ingest_episode(ep_arch).await.unwrap());
    let (eps, total) = store
        .query_episodes_by_chapter(2, None, None)
        .await
        .unwrap();
    assert_eq!(total, 1);
    assert_eq!(eps[0].id, "ep-active");

    invalidate_canon_store_cache(&pp);
    let marker = pending_backfill_marker_path(&pp);
    write_pending_backfill_marker(&marker).unwrap();
    assert!(marker.exists());

    // Re-opening at CURRENT_SCHEMA_VERSION with pending marker runs backfill and clears marker.
    let _reopened = CanonStore::open(&pp).await.unwrap();
    assert!(
        !marker.exists(),
        "pending backfill marker should be cleared on successful retry"
    );

    // query_edges_paged with include_txn_retracted=Some(true) and as_of_txn_time=None.
    let filter = CanonEdgeFilter {
        include_txn_retracted: Some(true),
        as_of_txn_time: None,
        ..Default::default()
    };
    let (paged, paged_total) = _reopened.query_edges_paged(&filter).await.unwrap();
    assert_eq!(paged_total, 1);
    assert_eq!(paged.len(), 1);

    // query_edges_bitemporal exercises wrapper path.
    let bi = BitemporalFilter::default();
    let bi_edges = _reopened
        .query_edges_bitemporal(&filter, &bi)
        .await
        .unwrap();
    assert_eq!(bi_edges.len(), 1);

    // append_canon_event idempotency + query_canon_events roundtrip.
    let mut ev = CanonEvent::new_supersede(
        1,
        &SupersedeRequest {
            old_edge_ids: vec![],
            new_edges: vec![],
            cap_chapter: 2,
            caused_by: None,
        },
    );
    _reopened.append_canon_event(&mut ev).await.unwrap();
    _reopened.append_canon_event(&mut ev).await.unwrap();
    let events = _reopened.query_canon_events().await.unwrap();
    assert_eq!(events.len(), 1);

    invalidate_canon_store_cache(&pp);
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn w3c2_open_rejects_newer_manifest_and_handles_missing_tables() {
    let dir = w3c2_tmp_project("newer-and-missing");
    let pp = dir.to_string_lossy().to_string();
    let store = CanonStore::open(&pp).await.unwrap();

    // Persist a newer schema version than CURRENT_SCHEMA_VERSION and confirm fail-closed open.
    let future = SchemaManifest::new(SchemaVersion(CURRENT_SCHEMA_VERSION.get() + 10));
    CanonStore::save_manifest(&store.db, &future).await.unwrap();
    invalidate_canon_store_cache(&pp);
    let err = match CanonStore::open(&pp).await {
        Ok(_) => panic!("future schema must fail closed"),
        Err(e) => e,
    };
    assert!(err.contains("newer than supported"), "{err}");

    // Drop edges/episodes/events/entities tables to exercise open_canon_table error paths.
    store.db.drop_table(CANON_TABLE_EDGES, &[]).await.unwrap();
    store
        .db
        .drop_table(CANON_TABLE_EPISODES, &[])
        .await
        .unwrap();
    store.db.drop_table(CANON_TABLE_EVENTS, &[]).await.unwrap();
    assert!(store.invalidate_edge("e1", 2).await.is_err());
    assert!(store
        .query_edges(&CanonEdgeFilter::default())
        .await
        .is_err());
    assert!(store
        .query_edges_paged(&CanonEdgeFilter::default())
        .await
        .is_err());
    assert!(store.query_canon_events().await.is_err());
    assert!(store
        .query_episodes_by_chapter(1, None, None)
        .await
        .is_err());
    assert!(store
        .ingest_episode(CanonEpisode::new("ep", 1, "e", "d"))
        .await
        .is_err());

    invalidate_canon_store_cache(&pp);
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn w3c2_query_episodes_skips_archived_boolean_and_null_id_rows() {
    let dir = w3c2_tmp_project("ep-skip");
    let pp = dir.to_string_lossy().to_string();
    let db = connect(&db_path(&pp)).execute().await.unwrap();
    let ep_ok = CanonEpisode::new("ep-ok", 3, "ent", "dig-ok");
    let schema = Arc::new(Schema::new(vec![
        Field::new("id", DataType::Utf8, true),
        Field::new("chapter_number", DataType::Int32, false),
        Field::new("digest", DataType::Utf8, false),
        Field::new("archived", DataType::Boolean, true),
        Field::new("data", DataType::Utf8, false),
    ]));
    let batch = RecordBatch::try_new(
        schema,
        vec![
            Arc::new(StringArray::from(vec![
                Some("ep-archived"),
                None,
                Some("ep-ok"),
            ])),
            Arc::new(Int32Array::from(vec![3, 3, 3])),
            Arc::new(StringArray::from(vec!["d1", "d2", "dig-ok"])),
            Arc::new(BooleanArray::from(vec![
                Some(true),
                Some(false),
                Some(false),
            ])),
            Arc::new(StringArray::from(vec![
                serde_json::to_string(&ep_ok).unwrap(),
                serde_json::to_string(&ep_ok).unwrap(),
                serde_json::to_string(&ep_ok).unwrap(),
            ])),
        ],
    )
    .unwrap();
    db.create_table(CANON_TABLE_EPISODES, vec![batch])
        .execute()
        .await
        .unwrap();

    let store = CanonStore::open(&pp).await.unwrap();
    let (eps, total) = store
        .query_episodes_by_chapter(3, None, None)
        .await
        .unwrap();
    assert_eq!(total, 1);
    assert_eq!(eps.len(), 1);
    assert_eq!(eps[0].id, "ep-ok");

    invalidate_canon_store_cache(&pp);
    let _ = std::fs::remove_dir_all(&dir);
}
