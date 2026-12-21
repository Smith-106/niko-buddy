// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use std::path::{Path, PathBuf};
use std::sync::Arc;

use arrow_array::{BooleanArray, LargeStringArray, RecordBatch, StringArray};
use arrow_schema::{DataType, Field, Schema};

use super::*;

fn w3c6_search_io_dir(tag: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!(
        "nb-w3c6-search-io-{tag}-{}-{}",
        std::process::id(),
        uuid::Uuid::new_v4().simple()
    ));
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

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
async fn w3c6_connect_error_large_utf8_skip_and_corrupt_stream_errors() {
    let dir = w3c6_search_io_dir("errs");
    let pp = dir.to_string_lossy().to_string();
    let db_key = crate::commands::vectorstore_ann::canonical_cache_key(&pp);

    // 1) get_or_open_connection on child path under regular file hits connect error (L229).
    let blocker = dir.join("blocker-file");
    std::fs::write(&blocker, b"x").unwrap();
    let bad_uri = blocker.join("sub-db").to_string_lossy().to_string();
    let bad_key = format!("{db_key}#bad-child");
    assert!(get_or_open_connection(&bad_key, &bad_uri).await.is_err());

    // 2) Valid DB + table with LargeUtf8 `data` column hits L426 else { continue; } in append_legacy_null_fts_matches.
    let uri = crate::canon::store_state::db_path(&pp);
    let db = get_or_open_connection(&db_key, &uri).await.unwrap();
    let large_batch = RecordBatch::try_new(
        Arc::new(Schema::new(vec![
            Field::new("archived", DataType::Boolean, true),
            Field::new("fts_text", DataType::Utf8, true),
            Field::new("data", DataType::LargeUtf8, true),
        ])),
        vec![
            Arc::new(BooleanArray::from(vec![Some(false)])),
            Arc::new(StringArray::from(vec![None::<&str>])),
            Arc::new(LargeStringArray::from(vec![Some(
                r#"{"id":"l1","type":"character","canonical_name":"needle","first_seen_chapter":1,"archived":false}"#,
            )])),
        ],
    )
    .unwrap();
    let large_tbl = db
        .create_table("w3c6_large_data", vec![large_batch])
        .execute()
        .await
        .unwrap();
    let mut out = Vec::new();
    append_legacy_null_fts_matches(
        &large_tbl,
        CanonFtsTable::Entities,
        "needle",
        true,
        5,
        &mut out,
    )
    .await
    .unwrap();
    assert!(out.is_empty());

    // 3) Corrupt data files -> table_has_legacy_null_fts_text (L334) and append_legacy_null_fts_matches (L421) errors.
    let schema = Arc::new(Schema::new(vec![
        Field::new("archived", DataType::Boolean, true),
        Field::new("fts_text", DataType::Utf8, true),
        Field::new("data", DataType::Utf8, true),
    ]));
    let batch = RecordBatch::try_new(
        schema,
        vec![
            Arc::new(BooleanArray::from(vec![Some(false)])),
            Arc::new(StringArray::from(vec![None::<&str>])),
            Arc::new(StringArray::from(vec![Some(
                r#"{"id":"c1","type":"character","canonical_name":"needle","first_seen_chapter":1,"archived":false}"#,
            )])),
        ],
    )
    .unwrap();
    let corrupt_tbl = db
        .create_table("w3c6_corrupt_fts", vec![batch])
        .execute()
        .await
        .unwrap();
    let db_root = PathBuf::from(&uri);
    assert!(w3c6_corrupt_data_files(&db_root, "w3c6_corrupt_fts") > 0);
    assert!(
        table_has_legacy_null_fts_text(&db_key, &corrupt_tbl, "w3c6_corrupt_fts", None)
            .await
            .is_err()
    );
    let mut out_err = Vec::new();
    assert!(append_legacy_null_fts_matches(
        &corrupt_tbl,
        CanonFtsTable::Entities,
        "needle",
        true,
        5,
        &mut out_err,
    )
    .await
    .is_err());

    // 4) Corrupt _versions dir on open table -> test list_indices (L259) and read_table_version_opt (L468-L472).
    let versions_dir = db_root.join("w3c6_corrupt_fts.lance").join("_versions");
    if let Ok(rd) = std::fs::read_dir(&versions_dir) {
        for entry in rd.flatten() {
            let p = entry.path();
            if p.extension().and_then(|e| e.to_str()) == Some("manifest") {
                std::fs::remove_file(&p).unwrap();
                std::fs::create_dir(&p).unwrap();
            }
        }
    }
    let _ = ensure_fts_index_on_table(&db_key, &corrupt_tbl, "w3c6_corrupt_fts", "fts_text", None)
        .await;
    let mut deg = false;
    let _ = read_table_version_opt(&corrupt_tbl, "w3c6_corrupt_fts", "w3c6", &mut deg).await;

    invalidate_canon_search_caches(Some(&pp));
    let _ = std::fs::remove_dir_all(&dir);
}

#[cfg(unix)]
#[tokio::test]
async fn w3c6_unix_unreadable_versions_hits_list_indices_and_version_errors() {
    use std::os::unix::fs::PermissionsExt;

    struct RestoreMode(PathBuf, u32);
    impl Drop for RestoreMode {
        fn drop(&mut self) {
            let _ = std::fs::set_permissions(&self.0, std::fs::Permissions::from_mode(self.1));
        }
    }

    let dir = w3c6_search_io_dir("unix-vers");
    let pp = dir.to_string_lossy().to_string();
    let db_key = crate::commands::vectorstore_ann::canonical_cache_key(&pp);
    let uri = crate::canon::store_state::db_path(&pp);
    let db = get_or_open_connection(&db_key, &uri).await.unwrap();
    let batch = RecordBatch::try_new(
        Arc::new(Schema::new(vec![
            Field::new("fts_text", DataType::Utf8, true),
            Field::new("data", DataType::Utf8, true),
        ])),
        vec![
            Arc::new(StringArray::from(vec![Some("alpha")])),
            Arc::new(StringArray::from(vec![Some("{}")])),
        ],
    )
    .unwrap();
    let tbl = db
        .create_table("w3c6_unix_tbl", vec![batch])
        .execute()
        .await
        .unwrap();
    let versions_dir = PathBuf::from(&uri)
        .join("w3c6_unix_tbl.lance")
        .join("_versions");
    if versions_dir.is_dir() {
        let mode = std::fs::metadata(&versions_dir)
            .unwrap()
            .permissions()
            .mode();
        let guard = RestoreMode(versions_dir.clone(), mode);
        std::fs::set_permissions(&versions_dir, std::fs::Permissions::from_mode(0o000)).unwrap();
        if std::fs::read_dir(&versions_dir).is_err() {
            let mut deg = false;
            let _ = read_table_version_opt(&tbl, "w3c6_unix_tbl", "w3c6_unix", &mut deg).await;
            let _ =
                ensure_fts_index_on_table(&db_key, &tbl, "w3c6_unix_tbl", "fts_text", None).await;
        }
        drop(guard);
    }

    invalidate_canon_search_caches(Some(&pp));
    let _ = std::fs::remove_dir_all(&dir);
}
