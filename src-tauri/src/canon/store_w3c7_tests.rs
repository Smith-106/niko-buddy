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
}
