// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use super::*;
use crate::canon::store::invalidate_canon_store_cache;
use crate::canon::types::EdgeKind;
use arrow_schema::{DataType, Field, Schema};
use std::sync::Arc;

#[test]
fn cache_invalidate_evicts_oldest_epoch_and_tracks_watermark() {
    let mut cache = CanonStoreCache::new();
    assert!(cache.get("missing").is_none());

    for i in 0..=MAX_CANON_STORE_INVALIDATION_EPOCHS {
        cache.invalidate(&format!("k{i}"), i as u64 + 1);
    }

    assert_eq!(
        cache.invalidated_epochs.len(),
        MAX_CANON_STORE_INVALIDATION_EPOCHS
    );
    assert_eq!(cache.min_untracked_epoch, 1);
    assert!(cache.was_invalidated_since("k0", 0, 1000));
    assert!(!cache.was_invalidated_since("k0", 1, 1000));
    assert!(!cache.was_invalidated_since("k0", 10, 10));
    assert!(cache.was_invalidated_since(
        &format!("k{MAX_CANON_STORE_INVALIDATION_EPOCHS}"),
        1,
        1000
    ));
}

#[test]
fn build_edge_sql_filter_covers_all_clauses_and_helpers() {
    let default_filter = CanonEdgeFilter::default();
    assert!(!has_empty_edge_filter(&default_filter));
    assert!(!has_rust_only_edge_filters(&default_filter));

    assert!(has_empty_edge_filter(&CanonEdgeFilter {
        edge_kinds: Some(vec![]),
        ..Default::default()
    }));
    assert!(has_rust_only_edge_filters(&CanonEdgeFilter {
        known_by: Some("hero".into()),
        ..Default::default()
    }));

    let filter = CanonEdgeFilter {
        archived: Some(true),
        edge_kinds: Some(vec![EdgeKind::WorldFact, EdgeKind::Arc]),
        predicates: Some(vec!["p1".into()]),
        entity_ids: Some(vec!["e1".into()]),
        valid_at_chapter: Some(3),
        include_invalidated: Some(false),
        digest: Some(vec!["d1".into()]),
        as_of_txn_time: Some(100),
        include_txn_retracted: Some(false),
        ..Default::default()
    };
    let sql = build_edge_sql_filter(&filter, true);
    assert!(sql.contains("archived = true"), "{sql}");
    assert!(sql.contains("edge_kind IN ('world_fact', 'arc')"), "{sql}");
    assert!(sql.contains("predicate IN ('p1')"), "{sql}");
    assert!(
        sql.contains("(source_id IN ('e1') OR target_id IN ('e1'))"),
        "{sql}"
    );
    assert!(sql.contains("invalid_at > 3"), "{sql}");
    assert!(sql.contains("digest IN ('d1')"), "{sql}");
    assert!(sql.contains("created_at <= 100"), "{sql}");
    assert!(sql.contains("expired_at > 100"), "{sql}");

    let sql2 = build_edge_sql_filter(
        &CanonEdgeFilter {
            valid_at_chapter: Some(5),
            include_invalidated: Some(true),
            ..Default::default()
        },
        true,
    );
    assert!(
        sql2.contains("(valid_at IS NULL OR valid_at <= 5)"),
        "{sql2}"
    );
    assert!(sql2.contains("expired_at IS NULL"), "{sql2}");

    // 空列表 + has_txn_cols = false + include_txn_retracted = Some(true)
    let sql3 = build_edge_sql_filter(
        &CanonEdgeFilter {
            edge_kinds: Some(vec![]),
            predicates: Some(vec![]),
            entity_ids: Some(vec![]),
            digest: Some(vec![]),
            include_txn_retracted: Some(true),
            ..Default::default()
        },
        false,
    );
    assert!(
        sql3.contains("archived = false OR archived IS NULL"),
        "{sql3}"
    );
    assert!(!sql3.contains("expired_at"), "{sql3}");
}

#[tokio::test]
async fn w3b_store_cache_eviction_meta_and_edge_stream_error_paths() {
    use crate::canon::store::invalidate_canon_store_cache;
    use crate::canon::types::SchemaVersion;
    use arrow_array::{Int32Array, RecordBatch, StringArray};
    use arrow_schema::{DataType, Field, Schema};
    use std::sync::Arc;

    let dir = std::env::temp_dir().join(format!(
        "nb-w3b-helpers-{}-{}",
        std::process::id(),
        uuid::Uuid::new_v4().simple()
    ));
    std::fs::create_dir_all(&dir).unwrap();
    let pp = dir.to_string_lossy().to_string();
    let store = CanonStore::open(&pp).await.expect("open store");

    // 1) CanonStoreCache 满容量淘汰与重复键更新
    let mut cache = CanonStoreCache::new();
    let entry = CachedCanonEntry {
        db: store.db.clone(),
        manifest: SchemaManifest::new(SchemaVersion(1)),
    };
    for i in 0..=CANON_STORE_CACHE_CAPACITY {
        cache.insert(format!("p{i}"), entry.clone());
    }
    assert_eq!(cache.entries.len(), CANON_STORE_CACHE_CAPACITY);
    assert!(cache.get("p0").is_none());
    cache.insert("p1".to_string(), entry);
    assert!(cache.get("p1").is_some());

    // 2) ensure_table 已存在表名（绕过 existing）返回 Err，避免空表名触发 LanceDB 内部 panic
    let empty_schema = Arc::new(Schema::new(vec![Field::new("id", DataType::Utf8, false)]));
    assert!(ensure_table(
        &store.db,
        crate::canon::types::CANON_TABLE_EDGES,
        empty_schema,
        &[]
    )
    .await
    .is_err());

    // 3) edges_table_has_txn_cols & scan_edge_json_stream 多分支
    let edge_tbl = store
        .db
        .open_table(crate::canon::types::CANON_TABLE_EDGES)
        .execute()
        .await
        .unwrap();
    assert!(edges_table_has_txn_cols(&edge_tbl).await.unwrap());

    let no_data_batch = RecordBatch::try_new(
        Arc::new(Schema::new(vec![Field::new("id", DataType::Utf8, false)])),
        vec![Arc::new(StringArray::from(vec!["1"]))],
    )
    .unwrap();
    let no_data_tbl = store
        .db
        .create_table("w3b_h_no_data", vec![no_data_batch])
        .execute()
        .await
        .unwrap();
    assert!(
        scan_edge_json_stream(&no_data_tbl, "id = '1'".into(), |_| Ok(true))
            .await
            .is_err()
    );

    let int_data_batch = RecordBatch::try_new(
        Arc::new(Schema::new(vec![Field::new(
            "data",
            DataType::Int32,
            false,
        )])),
        vec![Arc::new(Int32Array::from(vec![42]))],
    )
    .unwrap();
    let int_data_tbl = store
        .db
        .create_table("w3b_h_int_data", vec![int_data_batch])
        .execute()
        .await
        .unwrap();
    assert!(
        scan_edge_json_stream(&int_data_tbl, "data = 42".into(), |_| Ok(true))
            .await
            .is_err()
    );

    let mixed_batch = RecordBatch::try_new(
        Arc::new(Schema::new(vec![Field::new("data", DataType::Utf8, true)])),
        vec![Arc::new(StringArray::from(vec![
            None,
            Some(""),
            Some("{}"),
            Some("{\"x\":1}"),
        ]))],
    )
    .unwrap();
    let mixed_tbl = store
        .db
        .create_table("w3b_h_mixed", vec![mixed_batch])
        .execute()
        .await
        .unwrap();
    let mut seen = 0usize;
    scan_edge_json_stream(&mixed_tbl, "true".into(), |_| {
        seen += 1;
        Ok(false)
    })
    .await
    .unwrap();
    assert_eq!(seen, 1);

    invalidate_canon_store_cache(&pp);
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn w3b_meta_table_null_corrupt_add_fail_and_missing_paths() {
    use crate::canon::store::invalidate_canon_store_cache;
    use crate::canon::types::SchemaVersion;
    use arrow_array::{Int32Array, RecordBatch, StringArray};
    use arrow_schema::{DataType, Field, Schema};
    use std::sync::Arc;

    let dir = std::env::temp_dir().join(format!(
        "nb-w3b-helpers-meta-{}-{}",
        std::process::id(),
        uuid::Uuid::new_v4().simple()
    ));
    std::fs::create_dir_all(&dir).unwrap();
    let pp = dir.to_string_lossy().to_string();
    let store = CanonStore::open(&pp).await.expect("open store");

    let null_meta = RecordBatch::try_new(
        Arc::new(Schema::new(vec![
            Field::new("key", DataType::Utf8, false),
            Field::new("value", DataType::Utf8, true),
        ])),
        vec![
            Arc::new(StringArray::from(vec![META_KEY_SCHEMA, META_KEY_LANCE_PRE])),
            Arc::new(StringArray::from(vec![None::<&str>, None::<&str>])),
        ],
    )
    .unwrap();
    store.db.drop_table(CANON_TABLE_META, &[]).await.unwrap();
    store
        .db
        .create_table(CANON_TABLE_META, vec![null_meta])
        .execute()
        .await
        .unwrap();
    assert!(CanonStore::load_manifest(&store.db)
        .await
        .unwrap()
        .is_none());
    assert!(CanonStore::load_lance_pre_migrate(&store.db)
        .await
        .unwrap()
        .is_empty());

    let bad_meta = RecordBatch::try_new(
        Arc::new(Schema::new(vec![
            Field::new("key", DataType::Utf8, false),
            Field::new("value", DataType::Utf8, false),
        ])),
        vec![
            Arc::new(StringArray::from(vec![META_KEY_SCHEMA, META_KEY_LANCE_PRE])),
            Arc::new(StringArray::from(vec!["{bad", "{bad"])),
        ],
    )
    .unwrap();
    store.db.drop_table(CANON_TABLE_META, &[]).await.unwrap();
    store
        .db
        .create_table(CANON_TABLE_META, vec![bad_meta])
        .execute()
        .await
        .unwrap();
    assert!(CanonStore::load_manifest(&store.db).await.is_err());
    assert!(CanonStore::load_lance_pre_migrate(&store.db).await.is_err());

    let wrong_meta = RecordBatch::try_new(
        Arc::new(Schema::new(vec![
            Field::new("key", DataType::Utf8, false),
            Field::new("extra", DataType::Int32, false),
        ])),
        vec![
            Arc::new(StringArray::from(vec![META_KEY_SCHEMA])),
            Arc::new(Int32Array::from(vec![1])),
        ],
    )
    .unwrap();
    store.db.drop_table(CANON_TABLE_META, &[]).await.unwrap();
    store
        .db
        .create_table(CANON_TABLE_META, vec![wrong_meta])
        .execute()
        .await
        .unwrap();
    assert!(CanonStore::replace_meta_key_transactional(
        &store.db,
        META_KEY_SCHEMA,
        "{}",
        "w3b_add_fail"
    )
    .await
    .is_err());

    store.db.drop_table(CANON_TABLE_META, &[]).await.unwrap();
    assert!(CanonStore::load_manifest(&store.db).await.is_err());
    assert!(CanonStore::load_lance_pre_migrate(&store.db).await.is_err());
    assert!(
        CanonStore::save_manifest(&store.db, &SchemaManifest::new(SchemaVersion(1)))
            .await
            .is_err()
    );
    assert!(
        CanonStore::save_lance_pre_migrate(&store.db, &HashMap::new())
            .await
            .is_err()
    );

    invalidate_canon_store_cache(&pp);
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn w3c3_meta_missing_key_column_and_edge_schema_error_paths() {
    use crate::canon::store::invalidate_canon_store_cache;
    use crate::canon::types::SchemaVersion;
    use arrow_array::{RecordBatch, StringArray};
    use arrow_schema::{DataType, Field, Schema};
    use std::sync::Arc;

    let dir = std::env::temp_dir().join(format!(
        "nb-w3c3-helpers-meta-{}-{}",
        std::process::id(),
        uuid::Uuid::new_v4().simple()
    ));
    std::fs::create_dir_all(&dir).unwrap();
    let pp = dir.to_string_lossy().to_string();
    let store = CanonStore::open(&pp).await.expect("open store");

    // Drop key column from canon_meta to trigger query/delete SQL error paths.
    let no_key_meta = RecordBatch::try_new(
        Arc::new(Schema::new(vec![Field::new(
            "value",
            DataType::Utf8,
            false,
        )])),
        vec![Arc::new(StringArray::from(vec!["{}"]))],
    )
    .unwrap();
    store.db.drop_table(CANON_TABLE_META, &[]).await.unwrap();
    store
        .db
        .create_table(CANON_TABLE_META, vec![no_key_meta])
        .execute()
        .await
        .unwrap();

    assert!(CanonStore::load_manifest(&store.db).await.is_err());
    assert!(CanonStore::load_lance_pre_migrate(&store.db).await.is_err());
    assert!(CanonStore::replace_meta_key_transactional(
        &store.db,
        META_KEY_SCHEMA,
        "{}",
        "w3c3_del_fail"
    )
    .await
    .is_err());
    assert!(
        CanonStore::save_manifest(&store.db, &SchemaManifest::new(SchemaVersion(1)))
            .await
            .is_err()
    );

    invalidate_canon_store_cache(&pp);
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn w3c4_load_manifest_and_pre_migrate_missing_value_col_return_empty() {
    let dir = std::env::temp_dir().join(format!(
        "nb-w3c4-helpers-noval-{}-{}",
        std::process::id(),
        uuid::Uuid::new_v4().simple()
    ));
    std::fs::create_dir_all(&dir).unwrap();
    let pp = dir.to_string_lossy().to_string();
    let store = CanonStore::open(&pp).await.expect("open store");

    let no_val_meta = RecordBatch::try_new(
        Arc::new(Schema::new(vec![Field::new("key", DataType::Utf8, false)])),
        vec![Arc::new(StringArray::from(vec![
            META_KEY_SCHEMA,
            META_KEY_LANCE_PRE,
        ]))],
    )
    .unwrap();
    store.db.drop_table(CANON_TABLE_META, &[]).await.unwrap();
    store
        .db
        .create_table(CANON_TABLE_META, vec![no_val_meta])
        .execute()
        .await
        .unwrap();

    assert!(CanonStore::load_manifest(&store.db)
        .await
        .unwrap()
        .is_none());
    assert!(CanonStore::load_lance_pre_migrate(&store.db)
        .await
        .unwrap()
        .is_empty());

    invalidate_canon_store_cache(&pp);
    let _ = std::fs::remove_dir_all(&dir);
}
