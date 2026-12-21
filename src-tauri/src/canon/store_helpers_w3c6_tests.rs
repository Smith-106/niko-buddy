// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use std::path::{Path, PathBuf};
use std::sync::Arc;

use arrow_array::{RecordBatch, StringArray};
use arrow_schema::{DataType, Field, Schema};

use super::*;
use crate::canon::store::invalidate_canon_store_cache;
use crate::canon::store_state::db_path;
use crate::canon::types::{SchemaVersion, CANON_TABLE_EDGES};

fn w3c6_corrupt_data_files(db_root: &Path, table_name: &str) -> usize {
    let data_dir = db_root.join(format!("{table_name}.lance")).join("data");
    let mut touched = 0usize;
    if let Ok(rd) = std::fs::read_dir(&data_dir) {
        for entry in rd.flatten() {
            let p = entry.path();
            if p.extension().and_then(|e| e.to_str()) == Some("lance") {
                std::fs::remove_file(&p).unwrap();
                std::fs::create_dir(&p).unwrap();
                touched += 1;
            }
        }
    }
    touched
}

#[tokio::test]
async fn w3c6_corrupt_data_triggers_meta_and_edge_stream_collect_errors() {
    let dir = std::env::temp_dir().join(format!(
        "nb-w3c6-helpers-{}-{}",
        std::process::id(),
        uuid::Uuid::new_v4().simple()
    ));
    std::fs::create_dir_all(&dir).unwrap();
    let pp = dir.to_string_lossy().to_string();
    let store = CanonStore::open(&pp).await.unwrap();
    let db_root = PathBuf::from(db_path(&pp));

    // Seed meta rows + one edge row so data/*.lance exists.
    CanonStore::save_manifest(&store.db, &SchemaManifest::new(SchemaVersion(1)))
        .await
        .unwrap();
    let mut pre = HashMap::new();
    pre.insert(CANON_TABLE_EDGES.to_string(), 1u64);
    CanonStore::save_lance_pre_migrate(&store.db, &pre)
        .await
        .unwrap();

    let edge_data = RecordBatch::try_new(
        Arc::new(Schema::new(vec![Field::new("data", DataType::Utf8, true)])),
        vec![Arc::new(StringArray::from(vec![Some("{}")]))],
    )
    .unwrap();
    let edge_tbl = store
        .db
        .create_table("w3c6_h_corrupt_edges", vec![edge_data])
        .execute()
        .await
        .unwrap();

    // Corrupt meta data files -> load_manifest (L134) & load_lance_pre_migrate (L207).
    assert!(w3c6_corrupt_data_files(&db_root, CANON_TABLE_META) > 0);
    assert!(CanonStore::load_manifest(&store.db).await.is_err());
    assert!(CanonStore::load_lance_pre_migrate(&store.db).await.is_err());

    // Corrupt edge stream table data files -> scan_edge_json_stream (L264).
    assert!(w3c6_corrupt_data_files(&db_root, "w3c6_h_corrupt_edges") > 0);
    assert!(
        scan_edge_json_stream(&edge_tbl, "true".into(), |_| Ok(true))
            .await
            .is_err()
    );

    invalidate_canon_store_cache(&pp);
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn w3c8_epoch_eviction_meta_edge_schema_and_manifest_errors() {
    use arrow_array::Int32Array;

    // 1) L73-86: MAX_CANON_STORE_INVALIDATION_EPOCHS eviction and existing-key refresh at cap.
    let mut cache = CanonStoreCache::new();
    for i in 0..=MAX_CANON_STORE_INVALIDATION_EPOCHS {
        cache.invalidate(&format!("w3c8-k{i}"), i as u64 + 1);
    }
    cache.invalidate("w3c8-k10", 999);
    assert_eq!(
        cache.invalidated_epochs.len(),
        MAX_CANON_STORE_INVALIDATION_EPOCHS
    );
    assert!(cache.min_untracked_epoch >= 1);
    assert!(cache.was_invalidated_since("w3c8-k0", 0, 1000));
    assert!(!cache.was_invalidated_since("w3c8-k10", 999, 1000));

    let dir = std::env::temp_dir().join(format!(
        "nb-w3c8-helpers-{}-{}",
        std::process::id(),
        uuid::Uuid::new_v4().simple()
    ));
    std::fs::create_dir_all(&dir).unwrap();
    let pp = dir.to_string_lossy().to_string();
    let store = CanonStore::open(&pp).await.unwrap();
    let db_root = PathBuf::from(db_path(&pp));

    // 2) Non-Utf8 `value` (Int32) returns Ok(None) / Ok(empty).
    let int_val_meta = RecordBatch::try_new(
        Arc::new(Schema::new(vec![
            Field::new("key", DataType::Utf8, false),
            Field::new("value", DataType::Int32, false),
        ])),
        vec![
            Arc::new(StringArray::from(vec![META_KEY_SCHEMA, META_KEY_LANCE_PRE])),
            Arc::new(Int32Array::from(vec![1, 2])),
        ],
    )
    .unwrap();
    store.db.drop_table(CANON_TABLE_META, &[]).await.unwrap();
    store
        .db
        .create_table(CANON_TABLE_META, vec![int_val_meta])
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

    // 3) Empty string `value` fails JSON deserialization for manifest and pre-migrate.
    let empty_str_meta = RecordBatch::try_new(
        Arc::new(Schema::new(vec![
            Field::new("key", DataType::Utf8, false),
            Field::new("value", DataType::Utf8, true),
        ])),
        vec![
            Arc::new(StringArray::from(vec![META_KEY_SCHEMA, META_KEY_LANCE_PRE])),
            Arc::new(StringArray::from(vec![Some(""), Some("")])),
        ],
    )
    .unwrap();
    store.db.drop_table(CANON_TABLE_META, &[]).await.unwrap();
    store
        .db
        .create_table(CANON_TABLE_META, vec![empty_str_meta])
        .execute()
        .await
        .unwrap();
    assert!(CanonStore::load_manifest(&store.db).await.is_err());
    assert!(CanonStore::load_lance_pre_migrate(&store.db).await.is_err());

    // 4) Edge stream: invalid SQL (L263), missing `data`, Int32 `data`, NULL/empty skip.
    let edge_batch = RecordBatch::try_new(
        Arc::new(Schema::new(vec![Field::new("data", DataType::Utf8, true)])),
        vec![Arc::new(StringArray::from(vec![
            None,
            Some(""),
            Some(r#"{"ok":true}"#),
        ]))],
    )
    .unwrap();
    let edge_tbl = store
        .db
        .create_table("w3c8_h_edge_ok", vec![edge_batch])
        .execute()
        .await
        .unwrap();
    assert!(
        scan_edge_json_stream(&edge_tbl, "bad_col = 1".into(), |_| Ok(true))
            .await
            .is_err()
    );
    let mut seen = Vec::new();
    scan_edge_json_stream(&edge_tbl, "true".into(), |j| {
        seen.push(j.to_string());
        Ok(true)
    })
    .await
    .unwrap();
    assert_eq!(seen, vec![r#"{"ok":true}"#.to_string()]);

    let no_data_tbl = store
        .db
        .create_table(
            "w3c8_h_no_data",
            vec![RecordBatch::try_new(
                Arc::new(Schema::new(vec![Field::new("x", DataType::Utf8, false)])),
                vec![Arc::new(StringArray::from(vec!["v"]))],
            )
            .unwrap()],
        )
        .execute()
        .await
        .unwrap();
    assert!(
        scan_edge_json_stream(&no_data_tbl, "x = 'v'".into(), |_| Ok(true))
            .await
            .is_err()
    );
    let int_data_tbl = store
        .db
        .create_table(
            "w3c8_h_int_data",
            vec![RecordBatch::try_new(
                Arc::new(Schema::new(vec![Field::new(
                    "data",
                    DataType::Int32,
                    false,
                )])),
                vec![Arc::new(Int32Array::from(vec![7]))],
            )
            .unwrap()],
        )
        .execute()
        .await
        .unwrap();
    assert!(
        scan_edge_json_stream(&int_data_tbl, "data = 7".into(), |_| Ok(true))
            .await
            .is_err()
    );

    // 5) L379: ensure_table create_table error when blocker regular file occupies table path.
    let blocker = db_root.join("w3c8_h_blocked.lance");
    std::fs::write(&blocker, b"blocker").unwrap();
    let blocked_schema = Arc::new(Schema::new(vec![Field::new("k", DataType::Utf8, false)]));
    assert!(
        ensure_table(&store.db, "w3c8_h_blocked", blocked_schema, &[])
            .await
            .is_err()
    );

    // 6) Corrupt canon_meta manifest -> open errors (L125, L164, L198).
    let vers_dir = db_root
        .join(format!("{CANON_TABLE_META}.lance"))
        .join("_versions");
    let mut touched = 0usize;
    if let Ok(rd) = std::fs::read_dir(&vers_dir) {
        for entry in rd.flatten() {
            let p = entry.path();
            if p.extension().and_then(|e| e.to_str()) == Some("manifest") {
                std::fs::remove_file(&p).unwrap();
                std::fs::create_dir(&p).unwrap();
                touched += 1;
            }
        }
    }
    assert!(touched > 0);
    assert!(CanonStore::load_manifest(&store.db).await.is_err());
    assert!(CanonStore::load_lance_pre_migrate(&store.db).await.is_err());
    assert!(CanonStore::replace_meta_key_transactional(
        &store.db,
        META_KEY_SCHEMA,
        "{}",
        "w3c8_open_fail"
    )
    .await
    .is_err());

    invalidate_canon_store_cache(&pp);
    let _ = std::fs::remove_dir_all(&dir);
}
