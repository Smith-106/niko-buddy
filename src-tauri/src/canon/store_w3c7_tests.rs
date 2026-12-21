// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use std::path::PathBuf;
use std::sync::Arc;

use arrow_array::{BooleanArray, Int32Array, RecordBatch, StringArray};
use arrow_schema::{DataType, Field, Schema};

use super::*;
use crate::canon::types::{SchemaManifest, SchemaVersion, CURRENT_SCHEMA_VERSION};

struct TempStoreDir(PathBuf);

impl TempStoreDir {
    fn new(tag: &str) -> Self {
        let dir = std::env::temp_dir().join(format!(
            "nb-w3c7-store-{tag}-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        Self(dir)
    }

    fn path_str(&self) -> String {
        self.0.to_string_lossy().to_string()
    }
}

impl Drop for TempStoreDir {
    fn drop(&mut self) {
        invalidate_canon_store_cache(&self.path_str());
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

#[tokio::test]
async fn w3c7_open_pending_marker_enotdir_and_post_migrate_backfill_err() {
    // 1) L237: .niko-buddy as a regular file makes pending marker inspection fail.
    let blocked = TempStoreDir::new("marker-enotdir");
    std::fs::write(blocked.0.join(".niko-buddy"), b"not-a-dir").unwrap();
    let bpp = blocked.path_str();
    let open_res = CanonStore::open(&bpp).await;
    match open_res {
        Ok(_) => panic!("expected ENOTDIR error when .niko-buddy is a regular file"),
        Err(err) => assert!(
            err.contains("pending backfill marker") || !err.is_empty(),
            "{err}"
        ),
    }

    // 2) L279: v1 manifest with all additive column names already present (so migrate_up
    //    succeeds), while fts_text has Int32 type so backfill_and_index_post_migrate fails
    //    and retains the pending marker.
    let dir = TempStoreDir::new("post-migrate-bf-err");
    let pp = dir.path_str();
    let store = CanonStore::open(&pp).await.unwrap();
    CanonStore::save_manifest(&store.db, &SchemaManifest::new(SchemaVersion(1)))
        .await
        .unwrap();
    let bad_ent = RecordBatch::try_new(
        Arc::new(Schema::new(vec![
            Field::new("id", DataType::Utf8, false),
            Field::new("data", DataType::Utf8, false),
            Field::new("archived", DataType::Boolean, true),
            Field::new("embedding_model", DataType::Utf8, true),
            Field::new("embedding_version", DataType::Utf8, true),
            Field::new("fts_text", DataType::Int32, true),
        ])),
        vec![
            Arc::new(StringArray::from(vec!["e1"])),
            Arc::new(StringArray::from(vec!["{}"])),
            Arc::new(BooleanArray::from(vec![Some(false)])),
            Arc::new(StringArray::from(vec![Option::<&str>::None])),
            Arc::new(StringArray::from(vec![Option::<&str>::None])),
            Arc::new(Int32Array::from(vec![Option::<i32>::None])),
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
        .create_table(CANON_TABLE_ENTITIES, vec![bad_ent])
        .execute()
        .await
        .unwrap();
    drop(store);
    invalidate_canon_store_cache(&pp);

    let reopened = CanonStore::open(&pp).await.unwrap();
    assert_eq!(reopened.manifest.version, CURRENT_SCHEMA_VERSION);
    let marker = PathBuf::from(db_path(&pp)).join(".canon-backfill-pending");
    assert!(
        marker.exists(),
        "pending marker must be retained on backfill error"
    );
}

#[cfg(unix)]
mod unix_tests {
    use super::super::*;
    use super::TempStoreDir;
    use crate::canon::types::{SchemaManifest, SchemaVersion};
    use arrow_array::{RecordBatch, StringArray};
    use arrow_schema::{DataType, Field, Schema};
    use std::os::unix::fs::PermissionsExt;
    use std::path::{Path, PathBuf};
    use std::sync::Arc;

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

    #[tokio::test]
    async fn w3c7_unix_open_migrate_up_failure_and_supersede_double_err() {
        // 1) store.rs L261-263 + store_migrate.rs L232 & L295:
        //    v1 manifest + canon_entities missing additive columns + read-only table dir
        //    (while db_root and canon_meta remain writable).
        let dir1 = TempStoreDir::new("unix-open-mig-err");
        let pp1 = dir1.path_str();
        let store1 = CanonStore::open(&pp1).await.unwrap();
        CanonStore::save_manifest(&store1.db, &SchemaManifest::new(SchemaVersion(1)))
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
        store1
            .db
            .drop_table(CANON_TABLE_ENTITIES, &[])
            .await
            .unwrap();
        store1
            .db
            .create_table(CANON_TABLE_ENTITIES, vec![min_ent])
            .execute()
            .await
            .unwrap();
        drop(store1);
        invalidate_canon_store_cache(&pp1);

        let db_root1 = PathBuf::from(db_path(&pp1));
        let ent_dir1 = db_root1.join(format!("{CANON_TABLE_ENTITIES}.lance"));
        if ent_dir1.is_dir() {
            let mut saved1 = Vec::new();
            save_and_chmod_dirs(&ent_dir1, 0o555, &mut saved1);
            let guard1 = RestorePerms(saved1);
            let probe1 = ent_dir1.join("_versions").join(".w3c7_probe");
            if std::fs::write(&probe1, b"x").is_ok() {
                let _ = std::fs::remove_file(&probe1);
                drop(guard1);
                return;
            }
            let err1 = match CanonStore::open(&pp1).await {
                Ok(_) => panic!("expected migrate_up add_columns error"),
                Err(e) => e,
            };
            assert!(err1.contains("add_columns"), "{err1}");
            let marker = db_root1.join(".canon-backfill-pending");
            assert!(
                !marker.exists(),
                "marker must be cleared after migrate_up error"
            );
            drop(guard1);
        }

        // 2) store.rs L693 + store_cache.rs L102-104:
        //    read-only canon_edges dir causes both upsert_edges and rollback_table_version to fail.
        let dir2 = TempStoreDir::new("unix-sup-double-err");
        let pp2 = dir2.path_str();
        let store2 = CanonStore::open(&pp2).await.unwrap();
        let mut base_edge = CanonEdge::new("e-base", "s", "t", "REL", EdgeKind::WorldFact);
        base_edge.valid_at = Some(1);
        store2.upsert_edge(base_edge).await.unwrap();

        let edges_dir = PathBuf::from(db_path(&pp2)).join(format!("{CANON_TABLE_EDGES}.lance"));
        if edges_dir.is_dir() {
            let mut saved2 = Vec::new();
            save_and_chmod_dirs(&edges_dir, 0o555, &mut saved2);
            let guard2 = RestorePerms(saved2);
            let probe2 = edges_dir.join("_versions").join(".w3c7_probe");
            if std::fs::write(&probe2, b"x").is_ok() {
                let _ = std::fs::remove_file(&probe2);
                drop(guard2);
                return;
            }
            let mut new_edge = CanonEdge::new("e-new", "s", "t", "REL", EdgeKind::WorldFact);
            new_edge.valid_at = Some(2);
            let err2 = match store2
                .supersede_edges(SupersedeRequest {
                    old_edge_ids: vec![],
                    new_edges: vec![new_edge],
                    cap_chapter: 2,
                    caused_by: None,
                })
                .await
            {
                Ok(_) => panic!("expected supersede_edges double error on read-only edges dir"),
                Err(e) => e,
            };
            assert!(err2.contains("rollback"), "{err2}");
            drop(guard2);
        }
    }

    #[tokio::test]
    async fn w3c8_unix_upsert_batch_rollback_double_error() {
        let dir = TempStoreDir::new("w3c8-unix-batch-rb");
        let pp = dir.path_str();
        let store = CanonStore::open(&pp).await.unwrap();
        store
            .upsert_entity(CanonEntity::new("e1", "character", "林渊", 1))
            .await
            .unwrap();
        let table = store
            .db
            .open_table(CANON_TABLE_ENTITIES)
            .execute()
            .await
            .unwrap();
        let ent_dir = PathBuf::from(db_path(&pp)).join(format!("{CANON_TABLE_ENTITIES}.lance"));
        if ent_dir.is_dir() {
            let mut saved = Vec::new();
            save_and_chmod_dirs(&ent_dir, 0o555, &mut saved);
            let guard = RestorePerms(saved);
            let probe = ent_dir.join("_versions").join(".w3c8_probe");
            if std::fs::write(&probe, b"x").is_err() {
                let batch = entities_batch(&CanonEntity::new("e1", "character", "改", 1)).unwrap();
                let err = CanonStore::upsert_batch_with_rollback(
                    &table,
                    vec![("id = 'e1'".to_string(), batch)],
                    "entities ver",
                    "w3c8/del",
                    "entities del",
                    "w3c8/add",
                    "entities add",
                )
                .await
                .unwrap_err();
                assert!(err.contains("rollback"), "{err}");
            } else {
                let _ = std::fs::remove_file(&probe);
            }
            drop(guard);
        }
    }
}

#[tokio::test]
async fn w3c8_pending_marker_version_rollback_edges_and_episodes_errors() {
    use arrow_array::Int64Array;

    // 1) L259: pre-existing directory at .canon-backfill-pending fails write_pending_backfill_marker_async.
    let dir_m = TempStoreDir::new("w3c8-marker-dir");
    let pp_m = dir_m.path_str();
    let store_m = CanonStore::open(&pp_m).await.unwrap();
    CanonStore::save_manifest(&store_m.db, &SchemaManifest::new(SchemaVersion(1)))
        .await
        .unwrap();
    drop(store_m);
    invalidate_canon_store_cache(&pp_m);
    std::fs::create_dir_all(PathBuf::from(db_path(&pp_m)).join(".canon-backfill-pending")).unwrap();
    let marker_err = match CanonStore::open(&pp_m).await {
        Ok(_) => panic!("expected pending marker write error when marker path is a dir"),
        Err(e) => e,
    };
    assert!(
        marker_err.contains("pending backfill marker"),
        "{marker_err}"
    );

    // 2) L282 / L290-294: vCURRENT with pending marker + failing backfill retains marker.
    let dir_retry = TempStoreDir::new("w3c8-pending-retry-err");
    let pp_retry = dir_retry.path_str();
    let store_r = CanonStore::open(&pp_retry).await.unwrap();
    let bad_ent = RecordBatch::try_new(
        Arc::new(Schema::new(vec![
            Field::new("id", DataType::Utf8, false),
            Field::new("data", DataType::Utf8, false),
            Field::new("fts_text", DataType::Int32, true),
        ])),
        vec![
            Arc::new(StringArray::from(vec!["e1"])),
            Arc::new(StringArray::from(vec!["{}"])),
            Arc::new(Int32Array::from(vec![Some(1)])),
        ],
    )
    .unwrap();
    store_r
        .db
        .drop_table(CANON_TABLE_ENTITIES, &[])
        .await
        .unwrap();
    store_r
        .db
        .create_table(CANON_TABLE_ENTITIES, vec![bad_ent])
        .execute()
        .await
        .unwrap();
    drop(store_r);
    invalidate_canon_store_cache(&pp_retry);
    let marker_r = PathBuf::from(db_path(&pp_retry)).join(".canon-backfill-pending");
    std::fs::write(&marker_r, b"pending\n").unwrap();
    let reopened_r = CanonStore::open(&pp_retry).await.unwrap();
    assert_eq!(reopened_r.manifest.version, CURRENT_SCHEMA_VERSION);
    assert!(marker_r.exists());

    // 2b) Healthy vCURRENT with pending marker clears marker (L286-288).
    let dir_ok = TempStoreDir::new("w3c8-pending-retry-ok");
    let pp_ok = dir_ok.path_str();
    let _store_ok = CanonStore::open(&pp_ok).await.unwrap();
    drop(_store_ok);
    invalidate_canon_store_cache(&pp_ok);
    let marker_ok = PathBuf::from(db_path(&pp_ok)).join(".canon-backfill-pending");
    std::fs::write(&marker_ok, b"pending\n").unwrap();
    let _reopened_ok = CanonStore::open(&pp_ok).await.unwrap();
    assert!(!marker_ok.exists());

    // 3) L350 / L369 / L371-379 / L396-405 / L414-422.
    let dir_s = TempStoreDir::new("w3c8-ver-rb");
    let pp_s = dir_s.path_str();
    let store_s = CanonStore::open(&pp_s).await.unwrap();
    assert!(store_s.table_version("w3c8_missing_tbl").await.is_err());
    assert!(store_s.table_version(CANON_TABLE_ENTITIES).await.is_ok());
    assert!(store_s
        .rollback_table_version("w3c8_missing_tbl", 1, "w3c8")
        .await
        .is_err());

    let ent_tbl = store_s
        .db
        .open_table(CANON_TABLE_ENTITIES)
        .execute()
        .await
        .unwrap();
    let ent_batch = entities_batch(&CanonEntity::new("e1", "character", "林", 1)).unwrap();
    assert!(CanonStore::upsert_batch_with_rollback(
        &ent_tbl,
        vec![("missing_col = 'x'".to_string(), ent_batch.clone())],
        "ver",
        "w3c8/del",
        "del",
        "w3c8/add",
        "add",
    )
    .await
    .is_err());

    assert!(CanonStore::upsert_one_with_rollback(
        &ent_tbl,
        "missing_col = 'x'",
        ent_batch.clone(),
        "ver-one",
        "del",
        "w3c8/one",
        "add",
    )
    .await
    .is_err());
    let bad_batch = RecordBatch::try_new(
        Arc::new(Schema::new(vec![Field::new(
            "wrong_col",
            DataType::Int32,
            false,
        )])),
        vec![Arc::new(Int32Array::from(vec![1]))],
    )
    .unwrap();
    assert!(CanonStore::upsert_one_with_rollback(
        &ent_tbl,
        "id = 'e1'",
        bad_batch.clone(),
        "ver-one",
        "del",
        "w3c8/one",
        "add",
    )
    .await
    .is_err());
    assert!(CanonStore::upsert_batch_with_rollback(
        &ent_tbl,
        vec![("id = 'e1'".to_string(), bad_batch)],
        "ver-batch",
        "w3c8/del",
        "del",
        "w3c8/add",
        "add",
    )
    .await
    .is_err());

    // 4) L558 (empty edge bulk add error), L587 (invalidate_edge query error), L761 (count_rows error).
    let dir_e = TempStoreDir::new("w3c8-edges");
    let pp_e = dir_e.path_str();
    let store_e = CanonStore::open(&pp_e).await.unwrap();
    let mut extra_fields: Vec<Field> = edges_schema()
        .fields()
        .iter()
        .map(|f| (**f).clone())
        .collect();
    extra_fields.push(Field::new("extra_req", DataType::Int32, false));
    let empty_extra_edges = RecordBatch::new_empty(Arc::new(Schema::new(extra_fields)));
    store_e.db.drop_table(CANON_TABLE_EDGES, &[]).await.unwrap();
    store_e
        .db
        .create_table(CANON_TABLE_EDGES, vec![empty_extra_edges])
        .execute()
        .await
        .unwrap();
    let edge = CanonEdge::new("ed1", "s", "t", "REL", EdgeKind::WorldFact);
    assert!(store_e
        .upsert_edges(vec![edge])
        .await
        .unwrap_err()
        .contains("edges bulk add"));

    let edge_no_id_no_arch = RecordBatch::try_new(
        Arc::new(Schema::new(vec![
            Field::new("created_at", DataType::Int64, true),
            Field::new("expired_at", DataType::Int64, true),
            Field::new("data", DataType::Utf8, false),
        ])),
        vec![
            Arc::new(Int64Array::from(vec![Some(1i64)])),
            Arc::new(Int64Array::from(vec![None::<i64>])),
            Arc::new(StringArray::from(vec!["{}"])),
        ],
    )
    .unwrap();
    store_e.db.drop_table(CANON_TABLE_EDGES, &[]).await.unwrap();
    store_e
        .db
        .create_table(CANON_TABLE_EDGES, vec![edge_no_id_no_arch])
        .execute()
        .await
        .unwrap();
    assert!(store_e
        .invalidate_edge("ed1", 2)
        .await
        .unwrap_err()
        .contains("query edge"));
    assert!(store_e
        .query_edges_paged(&CanonEdgeFilter::default())
        .await
        .unwrap_err()
        .contains("count edges"));

    // 5) L916-925 & L957-960: query_episodes_by_chapter schema and payload cases.
    let dir_ep = TempStoreDir::new("w3c8-episodes");
    let pp_ep = dir_ep.path_str();
    let store_ep = CanonStore::open(&pp_ep).await.unwrap();

    // 5a) id is Int32 -> missing episode id column (L916).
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
    store_ep
        .db
        .drop_table(CANON_TABLE_EPISODES, &[])
        .await
        .unwrap();
    store_ep
        .db
        .create_table(CANON_TABLE_EPISODES, vec![ep_int_id])
        .execute()
        .await
        .unwrap();
    assert!(store_ep
        .query_episodes_by_chapter(1, None, None)
        .await
        .unwrap_err()
        .contains("missing episode id column"));

    // 5b) nullable id with NULL and empty string skipped while valid episode returned (L924-925, L928).
    let ok_ep = CanonEpisode::new("ep-ok", 1, "sum", "d1");
    let ok_json = serde_json::to_string(&ok_ep).unwrap();
    let ep_null_id = RecordBatch::try_new(
        Arc::new(Schema::new(vec![
            Field::new("id", DataType::Utf8, true),
            Field::new("chapter_number", DataType::Int32, false),
            Field::new("archived", DataType::Boolean, true),
            Field::new("data", DataType::Utf8, false),
        ])),
        vec![
            Arc::new(StringArray::from(vec![None, Some(""), Some("ep-ok")])),
            Arc::new(Int32Array::from(vec![1, 1, 1])),
            Arc::new(BooleanArray::from(vec![
                Some(false),
                Some(false),
                Some(false),
            ])),
            Arc::new(StringArray::from(vec!["{}", "{}", ok_json.as_str()])),
        ],
    )
    .unwrap();
    store_ep
        .db
        .drop_table(CANON_TABLE_EPISODES, &[])
        .await
        .unwrap();
    store_ep
        .db
        .create_table(CANON_TABLE_EPISODES, vec![ep_null_id])
        .execute()
        .await
        .unwrap();
    let (eps, total) = store_ep
        .query_episodes_by_chapter(1, None, None)
        .await
        .unwrap();
    assert_eq!(total, 1);
    assert_eq!(eps.len(), 1);
    assert_eq!(eps[0].id, "ep-ok");

    // 5c) missing `data` column -> phase-2 query episodes error (L958).
    let ep_no_data = RecordBatch::try_new(
        Arc::new(Schema::new(vec![
            Field::new("id", DataType::Utf8, false),
            Field::new("chapter_number", DataType::Int32, false),
            Field::new("archived", DataType::Boolean, true),
        ])),
        vec![
            Arc::new(StringArray::from(vec!["ep-1"])),
            Arc::new(Int32Array::from(vec![1])),
            Arc::new(BooleanArray::from(vec![Some(false)])),
        ],
    )
    .unwrap();
    store_ep
        .db
        .drop_table(CANON_TABLE_EPISODES, &[])
        .await
        .unwrap();
    store_ep
        .db
        .create_table(CANON_TABLE_EPISODES, vec![ep_no_data])
        .execute()
        .await
        .unwrap();
    assert!(store_ep
        .query_episodes_by_chapter(1, None, None)
        .await
        .unwrap_err()
        .contains("query episodes"));

    // 5d) corrupt JSON in `data` -> phase-2 read_episodes error (L960).
    let ep_bad_json = RecordBatch::try_new(
        Arc::new(Schema::new(vec![
            Field::new("id", DataType::Utf8, false),
            Field::new("chapter_number", DataType::Int32, false),
            Field::new("archived", DataType::Boolean, true),
            Field::new("data", DataType::Utf8, false),
        ])),
        vec![
            Arc::new(StringArray::from(vec!["ep-1"])),
            Arc::new(Int32Array::from(vec![1])),
            Arc::new(BooleanArray::from(vec![Some(false)])),
            Arc::new(StringArray::from(vec!["{bad"])),
        ],
    )
    .unwrap();
    store_ep
        .db
        .drop_table(CANON_TABLE_EPISODES, &[])
        .await
        .unwrap();
    store_ep
        .db
        .create_table(CANON_TABLE_EPISODES, vec![ep_bad_json])
        .execute()
        .await
        .unwrap();
    assert!(store_ep
        .query_episodes_by_chapter(1, None, None)
        .await
        .is_err());
}

#[tokio::test]
async fn w3c10_reconcile_locked_manifest_and_retry_pending_backfill_paths() {
    use std::sync::atomic::AtomicBool;
    use std::sync::Arc;

    let dir = TempStoreDir::new("w3c10-locked-helpers");
    let pp = dir.path_str();

    // 1) load_manifest Err propagates (old L245).
    let err_load = reconcile_locked_manifest_action(&pp, Err("manifest read boom".to_string()))
        .expect_err("load_manifest error must propagate");
    assert_eq!(err_load, "manifest read boom");

    // 2) future manifest version invalidates cache and fails closed (old L248-254).
    let epoch_before = CANON_STORE_CACHE_EPOCH.load(Ordering::Acquire);
    let future_ver = SchemaVersion(CURRENT_SCHEMA_VERSION.get() + 1);
    let err_future =
        reconcile_locked_manifest_action(&pp, Ok(Some(SchemaManifest::new(future_ver))))
            .expect_err("future schema version must fail closed");
    assert!(err_future.contains("newer than supported"), "{err_future}");
    assert!(CANON_STORE_CACHE_EPOCH.load(Ordering::Acquire) > epoch_before);

    // 3) current manifest version returns needs_migrate = false (old L256 false).
    let (cur, needs_cur) = reconcile_locked_manifest_action(
        &pp,
        Ok(Some(SchemaManifest::new(CURRENT_SCHEMA_VERSION))),
    )
    .expect("current version should succeed");
    assert_eq!(cur.version, CURRENT_SCHEMA_VERSION);
    assert!(!needs_cur);

    // 4) missing manifest defaults to v1 and requests migration.
    let (missing, needs_missing) =
        reconcile_locked_manifest_action(&pp, Ok(None)).expect("missing manifest defaults to v1");
    assert_eq!(missing.version, SchemaVersion(1));
    assert!(needs_missing);

    // 5) marker read Err propagates (old L282 Err).
    let ran = Arc::new(AtomicBool::new(false));
    let cleared = Arc::new(AtomicBool::new(false));
    let ran_c = Arc::clone(&ran);
    let cleared_c = Arc::clone(&cleared);
    let err_marker = retry_pending_backfill_with(
        Err("marker io boom".to_string()),
        move || {
            ran_c.store(true, Ordering::SeqCst);
            Box::pin(async { Ok(()) })
        },
        move || {
            cleared_c.store(true, Ordering::SeqCst);
            Box::pin(async {})
        },
    )
    .await
    .expect_err("marker read error must propagate");
    assert_eq!(err_marker, "marker io boom");
    assert!(!ran.load(Ordering::SeqCst));
    assert!(!cleared.load(Ordering::SeqCst));

    // 6) marker gone returns Ok(false) without running backfill (old L297).
    let ran_c = Arc::clone(&ran);
    let cleared_c = Arc::clone(&cleared);
    let pending_gone = retry_pending_backfill_with(
        Ok(false),
        move || {
            ran_c.store(true, Ordering::SeqCst);
            Box::pin(async { Ok(()) })
        },
        move || {
            cleared_c.store(true, Ordering::SeqCst);
            Box::pin(async {})
        },
    )
    .await
    .expect("missing marker should return Ok(false)");
    assert!(!pending_gone);
    assert!(!ran.load(Ordering::SeqCst));
    assert!(!cleared.load(Ordering::SeqCst));

    // 7) marker present + backfill Err retains pending state without clearing marker.
    let ran_err = Arc::new(AtomicBool::new(false));
    let cleared_err = Arc::new(AtomicBool::new(false));
    let ran_c = Arc::clone(&ran_err);
    let cleared_c = Arc::clone(&cleared_err);
    let pending_err = retry_pending_backfill_with(
        Ok(true),
        move || {
            ran_c.store(true, Ordering::SeqCst);
            Box::pin(async { Err("backfill boom".to_string()) })
        },
        move || {
            cleared_c.store(true, Ordering::SeqCst);
            Box::pin(async {})
        },
    )
    .await
    .expect("backfill error should keep pending flag");
    assert!(pending_err);
    assert!(ran_err.load(Ordering::SeqCst));
    assert!(!cleared_err.load(Ordering::SeqCst));

    // 8) marker present + backfill Ok clears marker and returns Ok(false).
    let ran_ok = Arc::new(AtomicBool::new(false));
    let cleared_ok = Arc::new(AtomicBool::new(false));
    let ran_c = Arc::clone(&ran_ok);
    let cleared_c = Arc::clone(&cleared_ok);
    let pending_ok = retry_pending_backfill_with(
        Ok(true),
        move || {
            ran_c.store(true, Ordering::SeqCst);
            Box::pin(async { Ok(()) })
        },
        move || {
            cleared_c.store(true, Ordering::SeqCst);
            Box::pin(async {})
        },
    )
    .await
    .expect("backfill ok should clear pending flag");
    assert!(!pending_ok);
    assert!(ran_ok.load(Ordering::SeqCst));
    assert!(cleared_ok.load(Ordering::SeqCst));
}
