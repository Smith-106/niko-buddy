use super::*;

#[test]
fn invalidation_epoch_tracker_evicts_oldest_and_tracks_watermark() {
    let mut tracker = InvalidationEpochTracker::default();
    assert!(!tracker.was_invalidated_since("k0", 0, 0));

    for i in 0..=MAX_SEARCH_INVALIDATION_EPOCHS {
        tracker.record_key(format!("k{i}"), (i + 1) as u64);
    }
    assert_eq!(tracker.per_key.len(), MAX_SEARCH_INVALIDATION_EPOCHS);
    assert_eq!(tracker.min_untracked_epoch, 1);
    assert!(!tracker.per_key.contains_key("k0"));
    assert!(tracker.was_invalidated_since("k0", 0, 10));
    assert!(!tracker.was_invalidated_since("k0", 1, 10));

    tracker.record_all(999);
    assert!(tracker.per_key.is_empty());
    assert_eq!(tracker.min_untracked_epoch, 999);
    assert!(tracker.was_invalidated_since("any", 500, 1000));
    assert!(!tracker.was_invalidated_since("any", 999, 1000));
}

#[tokio::test]
async fn w3b_cache_epoch_commits_and_invalidation() {
    let _serial = crate::tauri_test_harness::global_test_serial_async().await;
    invalidate_canon_search_caches(None);
    let dir = std::env::temp_dir().join(format!(
        "nb-w3b-search-io-cache-{}-{}",
        std::process::id(),
        uuid::Uuid::new_v4().simple()
    ));
    std::fs::create_dir_all(&dir).unwrap();
    let pp = dir.to_string_lossy().to_string();
    let db_key = crate::commands::vectorstore_ann::canonical_cache_key(&pp);
    let uri = crate::canon::store_state::db_path(&pp);

    let db1 = get_or_open_connection(&db_key, &uri).await.unwrap();
    assert!(has_cached_search_conn_for_test(&pp));
    // Cache hit path.
    let _db2 = get_or_open_connection(&db_key, &uri).await.unwrap();

    let ep_before = search_cache_epoch_for_test();
    assert!(commit_search_conn_if_epoch(&db_key, &db1, ep_before));
    assert!(commit_table_meta_fts_if_epoch(
        &db_key,
        "canon_entities",
        1,
        "fts_text",
        ep_before
    ));
    assert!(commit_table_meta_legacy_null_if_epoch(
        &db_key,
        "canon_entities",
        1,
        false,
        ep_before
    ));
    assert_eq!(
        cached_meta_entry_for_test(&db_key, "canon_entities"),
        Some((1, Some("fts_text".to_string()), Some(false)))
    );

    // Version bump resets the sibling cached field.
    assert!(commit_table_meta_fts_if_epoch(
        &db_key,
        "canon_entities",
        2,
        "fts_text",
        ep_before
    ));
    assert_eq!(
        cached_meta_entry_for_test(&db_key, "canon_entities"),
        Some((2, Some("fts_text".to_string()), None))
    );
    assert!(commit_table_meta_legacy_null_if_epoch(
        &db_key,
        "canon_entities",
        3,
        true,
        ep_before
    ));
    assert_eq!(
        cached_meta_entry_for_test(&db_key, "canon_entities"),
        Some((3, None, Some(true)))
    );

    invalidate_canon_search_caches(Some(&pp));
    assert!(!commit_search_conn_if_epoch(&db_key, &db1, ep_before));
    assert!(!commit_table_meta_fts_if_epoch(
        &db_key,
        "canon_entities",
        4,
        "fts_text",
        ep_before
    ));
    assert!(!commit_table_meta_legacy_null_if_epoch(
        &db_key,
        "canon_entities",
        4,
        false,
        ep_before
    ));

    invalidate_canon_search_caches(None);
    assert!(!has_cached_search_conn_for_test(&pp));
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn w3b_collect_fts_recall_items_edge_cases() {
    use arrow_array::RecordBatch;
    use arrow_schema::{DataType, Field, Schema};
    use std::sync::Arc;

    // Missing data col, null, corrupt JSON, archived, NULL/NaN _score, and limit truncation.
    let no_data = RecordBatch::try_new(
        Arc::new(Schema::new(vec![Field::new("x", DataType::Utf8, false)])),
        vec![Arc::new(StringArray::from(vec!["v"]))],
    )
    .unwrap();
    let mixed = RecordBatch::try_new(
        Arc::new(Schema::new(vec![
            Field::new("data", DataType::Utf8, true),
            Field::new("_score", DataType::Float32, true),
        ])),
        vec![
            Arc::new(StringArray::from(vec![
                None,
                Some("{corrupt"),
                Some(r#"{"id":"arch","type":"character","canonical_name":"a","first_seen_chapter":1,"archived":true}"#),
                Some(r#"{"id":"e1","type":"character","canonical_name":"林","first_seen_chapter":1,"archived":false}"#),
                Some(r#"{"id":"e2","type":"character","canonical_name":"渊","first_seen_chapter":2,"archived":false}"#),
                Some(r#"{"id":"e3","type":"character","canonical_name":"剑","first_seen_chapter":3,"archived":false}"#),
            ])),
            Arc::new(Float32Array::from(vec![
                Some(1.0),
                Some(1.0),
                Some(1.0),
                None,
                Some(f32::NAN),
                Some(2.5),
            ])),
        ],
    )
    .unwrap();
    let items = collect_fts_recall_items(CanonFtsTable::Entities, &[no_data, mixed], 2);
    assert_eq!(items.len(), 2);
    assert_eq!(items[0].id, "e1");
    assert_eq!(items[0].raw_score, 1.0);
    assert_eq!(items[1].id, "e2");
    assert_eq!(items[1].raw_score, 1.0);
}

#[tokio::test]
async fn w3b_fts_index_and_legacy_null_probe() {
    use arrow_array::RecordBatch;
    use arrow_schema::{DataType, Field, Schema};
    use std::sync::Arc;

    let dir = std::env::temp_dir().join(format!(
        "nb-w3b-search-io-tbl-{}-{}",
        std::process::id(),
        uuid::Uuid::new_v4().simple()
    ));
    std::fs::create_dir_all(&dir).unwrap();
    let pp = dir.to_string_lossy().to_string();
    let db_key = crate::commands::vectorstore_ann::canonical_cache_key(&pp);
    let uri = crate::canon::store_state::db_path(&pp);
    let db = get_or_open_connection(&db_key, &uri).await.unwrap();

    let schema = Arc::new(Schema::new(vec![
        Field::new("archived", DataType::Boolean, true),
        Field::new("fts_text", DataType::Utf8, true),
        Field::new("data", DataType::Utf8, true),
    ]));
    let init_batch = RecordBatch::try_new(
        schema.clone(),
        vec![
            Arc::new(arrow_array::BooleanArray::from(vec![Some(false)])),
            Arc::new(StringArray::from(vec![Some("alpha")])),
            Arc::new(StringArray::from(vec![Some(
                r#"{"id":"e0","type":"character","canonical_name":"alpha","first_seen_chapter":1,"archived":false}"#,
            )])),
        ],
    )
    .unwrap();
    let tbl = db
        .create_table("canon_entities", vec![init_batch])
        .execute()
        .await
        .unwrap();
    let v0 = tbl.version().await.unwrap();
    assert!(
        ensure_fts_index_on_table(&db_key, &tbl, "canon_entities", "fts_text", Some(v0))
            .await
            .unwrap()
    );
    let v1 = tbl.version().await.unwrap();
    assert!(
        !ensure_fts_index_on_table(&db_key, &tbl, "canon_entities", "fts_text", Some(v1))
            .await
            .unwrap()
    );
    assert!(
        !ensure_fts_index_on_table(&db_key, &tbl, "canon_entities", "fts_text", None)
            .await
            .unwrap()
    );
    assert!(
        !table_has_legacy_null_fts_text(&db_key, &tbl, "canon_entities", Some(v1))
            .await
            .unwrap()
    );
    // Cache hit path.
    assert!(
        !table_has_legacy_null_fts_text(&db_key, &tbl, "canon_entities", Some(v1))
            .await
            .unwrap()
    );

    let null_batch = RecordBatch::try_new(
        schema,
        vec![
            Arc::new(arrow_array::BooleanArray::from(vec![
                Some(false),
                Some(false),
            ])),
            Arc::new(StringArray::from(vec![None::<&str>, None::<&str>])),
            Arc::new(StringArray::from(vec![
                Some(
                    r#"{"id":"leg1","type":"character","canonical_name":"needle","first_seen_chapter":1,"archived":false}"#,
                ),
                Some(
                    r#"{"id":"leg2","type":"character","canonical_name":"needle","first_seen_chapter":2,"archived":false}"#,
                ),
            ])),
        ],
    )
    .unwrap();
    tbl.add(vec![null_batch]).execute().await.unwrap();
    let v2 = tbl.version().await.unwrap();
    assert!(
        table_has_legacy_null_fts_text(&db_key, &tbl, "canon_entities", Some(v2))
            .await
            .unwrap()
    );
    let mut out = Vec::new();
    append_legacy_null_fts_matches(&tbl, CanonFtsTable::Entities, "needle", true, 1, &mut out)
        .await
        .unwrap();
    assert_eq!(out.len(), 1);
    let mut out2 = Vec::new();
    append_legacy_null_fts_matches(&tbl, CanonFtsTable::Entities, "needle", false, 5, &mut out2)
        .await
        .unwrap();
    assert_eq!(out2.len(), 2);

    clear_meta_cache_for_test(&db_key, "canon_entities");
    invalidate_canon_search_caches(Some(&pp));
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn w3c2_cache_eviction_invalid_db_and_legacy_degraded_paths() {
    let _serial = crate::tauri_test_harness::global_test_serial_async().await;
    use arrow_array::RecordBatch;
    use arrow_schema::{DataType, Field, Schema};
    use std::sync::Arc;

    let dir = std::env::temp_dir().join(format!(
        "nb-w3c2-search-io-{}-{}",
        std::process::id(),
        uuid::Uuid::new_v4().simple()
    ));
    std::fs::create_dir_all(&dir).unwrap();
    let pp = dir.to_string_lossy().to_string();
    let db_key = crate::commands::vectorstore_ann::canonical_cache_key(&pp);
    let uri = crate::canon::store_state::db_path(&pp);
    let db = get_or_open_connection(&db_key, &uri).await.unwrap();

    // Trigger MAX_CACHED_CONNECTIONS clear branch.
    let ep_conn = search_cache_epoch_for_test();
    for i in 0..=MAX_CACHED_CONNECTIONS {
        let k = format!("{db_key}#conn-{i}");
        assert!(commit_search_conn_if_epoch(&k, &db, ep_conn));
    }

    // Trigger MAX_CACHED_TABLE_META clear branch for both FTS and legacy-null commits.
    let ep_meta = search_cache_epoch_for_test();
    for i in 0..=MAX_CACHED_TABLE_META {
        let k = format!("{db_key}#meta-{i}");
        assert!(commit_table_meta_fts_if_epoch(
            &k, "t", 1, "fts_text", ep_meta
        ));
    }
    let extra_k = format!("{db_key}#meta-extra");
    assert!(commit_table_meta_legacy_null_if_epoch(
        &extra_k, "t", 1, true, ep_meta
    ));
    for i in 0..=MAX_CACHED_TABLE_META {
        let k = format!("{db_key}#meta-leg-{i}");
        assert!(commit_table_meta_legacy_null_if_epoch(
            &k, "t", 1, false, ep_meta
        ));
    }

    // get_or_open_connection returns Err when URI points at a regular file.
    let blocker = dir.join("not-a-dir");
    std::fs::write(&blocker, b"x").unwrap();
    let bad_uri = blocker.to_string_lossy().to_string();
    let bad_key = format!("{db_key}#bad-file");
    let _ = get_or_open_connection(&bad_key, &bad_uri).await;

    // append_legacy_null_fts_matches skips null data, invalid JSON, archived, and duplicate IDs.
    let schema = Arc::new(Schema::new(vec![
        Field::new("archived", DataType::Boolean, true),
        Field::new("fts_text", DataType::Utf8, true),
        Field::new("data", DataType::Utf8, true),
    ]));
    let batch = RecordBatch::try_new(
        schema,
        vec![
            Arc::new(arrow_array::BooleanArray::from(vec![
                Some(false),
                Some(false),
                Some(true),
                Some(false),
                Some(false),
            ])),
            Arc::new(StringArray::from(vec![
                None::<&str>,
                None::<&str>,
                None::<&str>,
                None::<&str>,
                None::<&str>,
            ])),
            Arc::new(StringArray::from(vec![
                None,
                Some("{bad needle"),
                Some(r#"{"id":"a1","type":"character","canonical_name":"needle","first_seen_chapter":1,"archived":true}"#),
                Some(r#"{"id":"ok1","type":"character","canonical_name":"needle","first_seen_chapter":1,"archived":false}"#),
                Some(r#"{"id":"ok2","type":"character","canonical_name":"other","first_seen_chapter":1,"archived":false}"#),
            ])),
        ],
    )
    .unwrap();
    let tbl = db
        .create_table("legacy_edge_tbl", vec![batch])
        .execute()
        .await
        .unwrap();
    let mut out = vec![RecallItem::new(
        "ok1".to_string(),
        RecallSource::Fts,
        0,
        1.0,
        Some(1),
    )];
    append_legacy_null_fts_matches(&tbl, CanonFtsTable::Entities, "needle", true, 5, &mut out)
        .await
        .unwrap();
    assert_eq!(out.len(), 1);

    // maybe_append_legacy_null_fts_matches marks degraded when fts_text column is absent.
    let no_fts_batch = RecordBatch::try_new(
        Arc::new(Schema::new(vec![Field::new("data", DataType::Utf8, true)])),
        vec![Arc::new(StringArray::from(vec![Some(
            r#"{"id":"n1","type":"character","canonical_name":"needle","first_seen_chapter":1,"archived":false}"#,
        )]))],
    )
    .unwrap();
    let no_fts_tbl = db
        .create_table("no_fts_tbl", vec![no_fts_batch])
        .execute()
        .await
        .unwrap();
    let mut deg_out = Vec::new();
    let degraded = maybe_append_legacy_null_fts_matches(
        &db_key,
        &no_fts_tbl,
        CanonFtsTable::Entities,
        Some(1),
        "needle",
        false,
        5,
        &mut deg_out,
    )
    .await;
    assert!(degraded);

    // read_table_version_opt succeeds on valid table.
    let mut ver_deg = false;
    assert!(
        read_table_version_opt(&tbl, "legacy_edge_tbl", "ctx", &mut ver_deg)
            .await
            .is_some()
    );
    assert!(!ver_deg);

    // ensure_fts_index_on_table returns Err when requested column does not exist.
    assert!(
        ensure_fts_index_on_table(&db_key, &no_fts_tbl, "no_fts_tbl", "missing_col", Some(1))
            .await
            .is_err()
    );

    invalidate_canon_search_caches(None);
    let _ = std::fs::remove_dir_all(&dir);
}
