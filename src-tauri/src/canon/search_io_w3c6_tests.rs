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

struct W3c8TempDir {
    path: PathBuf,
    project_path: String,
}

impl W3c8TempDir {
    fn new(tag: &str) -> Self {
        let path = w3c6_search_io_dir(&format!("w3c8-{tag}"));
        let project_path = path.to_string_lossy().to_string();
        Self { path, project_path }
    }
}

impl Drop for W3c8TempDir {
    fn drop(&mut self) {
        invalidate_canon_search_caches(Some(&self.project_path));
        let _ = std::fs::remove_dir_all(&self.path);
    }
}

#[tokio::test]
async fn w3c8_cache_eviction_and_legacy_fts_missing_column_degraded() {
    let _serial = crate::tauri_test_harness::global_test_serial_async().await;
    // 1) L43-54: InvalidationEpochTracker eviction and duplicate key update at capacity.
    let mut tracker = InvalidationEpochTracker::default();
    for i in 0..=MAX_SEARCH_INVALIDATION_EPOCHS {
        tracker.record_key(format!("w3c8-k{i}"), i as u64 + 1);
    }
    tracker.record_key("w3c8-k10".to_string(), 500);
    assert_eq!(tracker.per_key.len(), MAX_SEARCH_INVALIDATION_EPOCHS);
    assert!(tracker.min_untracked_epoch >= 1);
    assert!(tracker.was_invalidated_since("w3c8-k0", 0, 600));
    assert!(!tracker.was_invalidated_since("w3c8-k10", 500, 600));

    let dir = W3c8TempDir::new("legacy-missing");
    let pp = &dir.project_path;
    let db_key = crate::commands::vectorstore_ann::canonical_cache_key(pp);
    let uri = crate::canon::store_state::db_path(pp);
    let db = get_or_open_connection(&db_key, &uri).await.unwrap();

    // 2) L153-155 & L175-177: overflow and existing-key overwrite at cap.
    let ep_conn = search_cache_epoch_for_test();
    for i in 0..=MAX_CACHED_CONNECTIONS {
        let k = format!("{db_key}#w3c8-c-{i}");
        assert!(commit_search_conn_if_epoch(&k, &db, ep_conn));
    }
    assert!(commit_search_conn_if_epoch(
        &format!("{db_key}#w3c8-c-{MAX_CACHED_CONNECTIONS}"),
        &db,
        ep_conn
    ));

    let ep_meta = search_cache_epoch_for_test();
    for i in 0..=MAX_CACHED_TABLE_META {
        let k = format!("{db_key}#w3c8-m-{i}");
        assert!(commit_table_meta_fts_if_epoch(
            &k, "t", 1, "fts_text", ep_meta
        ));
    }
    assert!(commit_table_meta_legacy_null_if_epoch(
        &format!("{db_key}#w3c8-m-{MAX_CACHED_TABLE_META}"),
        "t",
        1,
        true,
        ep_meta
    ));

    // 3) L328 / L414 / L494-511: table without `fts_text` column triggers probe + append errors.
    let no_fts_batch = RecordBatch::try_new(
        Arc::new(Schema::new(vec![Field::new("data", DataType::Utf8, true)])),
        vec![Arc::new(StringArray::from(vec![Some(
            r#"{"id":"nf1","type":"character","canonical_name":"needle","first_seen_chapter":1,"archived":false}"#,
        )]))],
    )
    .unwrap();
    let no_fts_tbl = db
        .create_table("w3c8_no_fts", vec![no_fts_batch])
        .execute()
        .await
        .unwrap();
    assert!(
        table_has_legacy_null_fts_text(&db_key, &no_fts_tbl, "w3c8_no_fts", None)
            .await
            .is_err()
    );
    let mut err_out = Vec::new();
    assert!(append_legacy_null_fts_matches(
        &no_fts_tbl,
        CanonFtsTable::Entities,
        "needle",
        false,
        5,
        &mut err_out,
    )
    .await
    .is_err());
    assert!(
        maybe_append_legacy_null_fts_matches(
            &db_key,
            &no_fts_tbl,
            CanonFtsTable::Entities,
            None,
            "needle",
            false,
            5,
            &mut err_out,
        )
        .await
    );

    // 4) Healthy legacy NULL table without `archived` column covers L428-449 and L493/502-505.
    let leg_batch = RecordBatch::try_new(
        Arc::new(Schema::new(vec![
            Field::new("fts_text", DataType::Utf8, true),
            Field::new("data", DataType::Utf8, true),
        ])),
        vec![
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
                Some(r#"{"id":"arch","type":"character","canonical_name":"needle","first_seen_chapter":1,"archived":true}"#),
                Some(r#"{"id":"miss","type":"character","canonical_name":"other","first_seen_chapter":1,"archived":false}"#),
                Some(r#"{"id":"hit","type":"character","canonical_name":"needle","first_seen_chapter":2,"archived":false}"#),
            ])),
        ],
    )
    .unwrap();
    let leg_tbl = db
        .create_table("w3c8_leg_ok", vec![leg_batch])
        .execute()
        .await
        .unwrap();
    let mut leg_out = Vec::new();
    assert!(
        !maybe_append_legacy_null_fts_matches(
            &db_key,
            &leg_tbl,
            CanonFtsTable::Entities,
            Some(1),
            "needle",
            false,
            5,
            &mut leg_out,
        )
        .await
    );
    assert_eq!(leg_out.len(), 1);
    assert_eq!(leg_out[0].id, "hit");

    // 5) Non-null fts_text table skips legacy scan and returns degraded = false.
    let clean_batch = RecordBatch::try_new(
        Arc::new(Schema::new(vec![
            Field::new("fts_text", DataType::Utf8, true),
            Field::new("data", DataType::Utf8, true),
        ])),
        vec![
            Arc::new(StringArray::from(vec![Some("indexed")])),
            Arc::new(StringArray::from(vec![Some("{}")])),
        ],
    )
    .unwrap();
    let clean_tbl = db
        .create_table("w3c8_clean", vec![clean_batch])
        .execute()
        .await
        .unwrap();
    let mut clean_out = Vec::new();
    assert!(
        !maybe_append_legacy_null_fts_matches(
            &db_key,
            &clean_tbl,
            CanonFtsTable::Entities,
            Some(1),
            "indexed",
            false,
            5,
            &mut clean_out,
        )
        .await
    );
    assert!(clean_out.is_empty());

    invalidate_canon_search_caches(None);
}

#[cfg(unix)]
#[tokio::test]
async fn w3c8_unix_ensure_fts_index_readonly_create_index_error() {
    use std::os::unix::fs::PermissionsExt;

    struct RestorePerms(Vec<(PathBuf, u32)>);
    impl Drop for RestorePerms {
        fn drop(&mut self) {
            for (p, m) in self.0.iter().rev() {
                let _ = std::fs::set_permissions(p, std::fs::Permissions::from_mode(*m));
            }
        }
    }

    fn save_and_chmod_dirs(root: &Path, mode: u32, saved: &mut Vec<(PathBuf, u32)>) {
        if let Ok(meta) = std::fs::metadata(root) {
            saved.push((root.to_path_buf(), meta.permissions().mode()));
        }
        if let Ok(rd) = std::fs::read_dir(root) {
            for entry in rd.flatten() {
                let p = entry.path();
                if p.is_dir() {
                    save_and_chmod_dirs(&p, mode, saved);
                }
            }
        }
        let _ = std::fs::set_permissions(root, std::fs::Permissions::from_mode(mode));
    }

    let dir = W3c8TempDir::new("unix-fts-ro");
    let pp = &dir.project_path;
    let db_key = crate::commands::vectorstore_ann::canonical_cache_key(pp);
    let uri = crate::canon::store_state::db_path(pp);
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
        .create_table("w3c8_ro_fts", vec![batch])
        .execute()
        .await
        .unwrap();

    let tbl_dir = PathBuf::from(&uri).join("w3c8_ro_fts.lance");
    if tbl_dir.is_dir() {
        let mut saved = Vec::new();
        save_and_chmod_dirs(&tbl_dir, 0o555, &mut saved);
        let guard = RestorePerms(saved);
        let probe = tbl_dir.join("_versions").join(".w3c8_probe");
        if std::fs::write(&probe, b"x").is_err() {
            let err = ensure_fts_index_on_table(&db_key, &tbl, "w3c8_ro_fts", "fts_text", None)
                .await
                .unwrap_err();
            assert!(err.contains("create fts index"), "{err}");
        } else {
            let _ = std::fs::remove_file(&probe);
        }
        drop(guard);
    }
}

#[tokio::test]
async fn w3c9_seams_cache_eviction_and_fts_meta_partial_cache_hit() {
    let _serial = crate::tauri_test_harness::global_test_serial_async().await;
    // 1) InvalidationEpochTracker evicts lowest epoch at capacity (L53).
    let mut tracker = InvalidationEpochTracker::default();
    for i in 0..=MAX_SEARCH_INVALIDATION_EPOCHS {
        tracker.record_key(format!("w3c9-k{i}"), i as u64 + 1);
    }
    assert_eq!(tracker.per_key.len(), MAX_SEARCH_INVALIDATION_EPOCHS);
    assert_eq!(tracker.min_untracked_epoch, 1);

    // 2) resolve_post_fts_version: Ok, Err without invalidation (evicts), Err after invalidation (preserves).
    let db_key = format!("__w3c9_post_fts_{}", uuid::Uuid::new_v4().simple());
    let table_name = "w3c9_tbl";
    let cache_key = (db_key.clone(), table_name.to_string());
    assert_eq!(
        resolve_post_fts_version(&db_key, &cache_key, table_name, 0, Ok::<u64, &str>(7)),
        Some(7)
    );

    let ep_fresh = search_cache_epoch_for_test();
    assert!(commit_table_meta_fts_if_epoch(
        &db_key, table_name, 1, "fts_text", ep_fresh
    ));
    assert_eq!(
        resolve_post_fts_version(&db_key, &cache_key, table_name, ep_fresh, Err("boom")),
        None
    );
    assert!(cached_meta_entry_for_test(&db_key, table_name).is_none());

    let ep_stale = search_cache_epoch_for_test();
    invalidate_canon_search_caches_by_key(Some(&db_key));
    let ep_after = search_cache_epoch_for_test();
    assert!(commit_table_meta_fts_if_epoch(
        &db_key, table_name, 2, "fts_text", ep_after
    ));
    assert_eq!(
        resolve_post_fts_version(&db_key, &cache_key, table_name, ep_stale, Err("boom")),
        None
    );
    assert_eq!(
        cached_meta_entry_for_test(&db_key, table_name),
        Some((2, Some("fts_text".to_string()), None))
    );
    clear_meta_cache_for_test(&db_key, table_name);

    // 3) handle_table_version_result: Ok leaves degraded false, Err sets degraded true.
    let mut degraded = false;
    assert_eq!(
        handle_table_version_result(Ok::<u64, &str>(5), table_name, "w3c9", &mut degraded),
        Some(5)
    );
    assert!(!degraded);
    assert_eq!(
        handle_table_version_result(Err("ver-fail"), table_name, "w3c9", &mut degraded),
        None
    );
    assert!(degraded);

    // 4) table_has_legacy_null_fts_text: cached fts_indexed_column with has_legacy_null_fts_text == None (L317)
    //    falls through to query and detects fts_text IS NULL row (L338).
    let dir = W3c8TempDir::new("w3c9-meta-partial");
    let pp = &dir.project_path;
    let pkey = crate::commands::vectorstore_ann::canonical_cache_key(pp);
    let uri = crate::canon::store_state::db_path(pp);
    let db = get_or_open_connection(&pkey, &uri).await.unwrap();
    let batch = RecordBatch::try_new(
        Arc::new(Schema::new(vec![
            Field::new("fts_text", DataType::Utf8, true),
            Field::new("data", DataType::Utf8, true),
        ])),
        vec![
            Arc::new(StringArray::from(vec![None::<&str>])),
            Arc::new(StringArray::from(vec![Some("{}")])),
        ],
    )
    .unwrap();
    let tbl = db
        .create_table("w3c9_null_tbl", vec![batch])
        .execute()
        .await
        .unwrap();
    let ver = tbl.version().await.unwrap();
    let ep = search_cache_epoch_for_test();
    assert!(commit_table_meta_fts_if_epoch(
        &pkey,
        "w3c9_null_tbl",
        ver,
        "fts_text",
        ep
    ));
    assert_eq!(
        cached_meta_entry_for_test(&pkey, "w3c9_null_tbl"),
        Some((ver, Some("fts_text".to_string()), None))
    );
    assert!(
        table_has_legacy_null_fts_text(&pkey, &tbl, "w3c9_null_tbl", Some(ver))
            .await
            .unwrap()
    );
    assert_eq!(
        cached_meta_entry_for_test(&pkey, "w3c9_null_tbl"),
        Some((ver, Some("fts_text".to_string()), Some(true)))
    );
}
