// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use std::path::{Path, PathBuf};
use std::sync::Arc;

use arrow_array::{RecordBatch, StringArray};
use arrow_schema::{DataType, Field, Schema};

use super::*;

fn w3c6_migrate_root(tag: &str) -> PathBuf {
    let root = std::env::temp_dir().join(format!(
        "nb-w3c6-migrate-{tag}-{}-{}",
        std::process::id(),
        uuid::Uuid::new_v4().simple()
    ));
    std::fs::create_dir_all(&root).unwrap();
    root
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

fn w3c6_corrupt_manifests(db_root: &Path, table_name: &str) -> usize {
    let versions_dir = db_root
        .join(format!("{table_name}.lance"))
        .join("_versions");
    let mut touched = 0usize;
    if let Ok(rd) = std::fs::read_dir(&versions_dir) {
        for entry in rd.flatten() {
            let p = entry.path();
            if p.extension().and_then(|e| e.to_str()) == Some("manifest") {
                std::fs::remove_file(&p).unwrap();
                std::fs::create_dir(&p).unwrap();
                touched += 1;
            }
        }
    }
    touched
}

#[tokio::test]
async fn w3c6_corrupt_meta_and_compact_prune_and_rollback_save_manifest_error() {
    // 1) Compact with retain_versions = 1 after multiple writes hits list_versions / prune (L421, L454, L477).
    let root1 = w3c6_migrate_root("compact-prune");
    let pp1 = root1.to_string_lossy().to_string();
    let mut store1 = CanonStore::open(&pp1).await.unwrap();
    store1.set_retain_versions(1);
    for i in 0..3 {
        store1
            .upsert_entity(crate::canon::types::CanonEntity::new(
                format!("p-{i}"),
                "character",
                "林",
                1,
            ))
            .await
            .unwrap();
    }
    let report = store1.compact_tables().await.unwrap();
    assert!(report
        .tables_compacted
        .contains(&CANON_TABLE_ENTITIES.to_string()));

    // 2) Corrupt canon_meta data files -> load_revision (L77) & load_divergence_trace (L134).
    store1.save_revision(42).await.unwrap();
    store1.save_divergence_trace("[]").await.unwrap();
    let db_root1 = PathBuf::from(db_path(&pp1));
    assert!(w3c6_corrupt_data_files(&db_root1, CANON_TABLE_META) > 0);
    assert!(store1.load_revision().await.is_err());
    assert!(store1.load_divergence_trace().await.is_err());
    super::super::store::invalidate_canon_store_cache(&pp1);
    let _ = std::fs::remove_dir_all(&root1);

    // 3) migrate_rollback with canon_meta missing `value` col -> load_lance_pre_migrate returns empty,
    //    then save_manifest fails (L354).
    let root2 = w3c6_migrate_root("rollback-save-err");
    let pp2 = root2.to_string_lossy().to_string();
    let mut store2 = CanonStore::open(&pp2).await.unwrap();
    let no_val_meta = RecordBatch::try_new(
        Arc::new(Schema::new(vec![Field::new("key", DataType::Utf8, false)])),
        vec![Arc::new(StringArray::from(vec!["k"]))],
    )
    .unwrap();
    store2.db.drop_table(CANON_TABLE_META, &[]).await.unwrap();
    store2
        .db
        .create_table(CANON_TABLE_META, vec![no_val_meta])
        .execute()
        .await
        .unwrap();
    store2.manifest.version = SchemaVersion(2);
    assert!(store2.migrate_rollback(SchemaVersion(1)).await.is_err());
    super::super::store::invalidate_canon_store_cache(&pp2);
    let _ = std::fs::remove_dir_all(&root2);

    // 4) Corrupt canon_entities manifest -> migrate_table_add_columns / migrate_up_inner / compact_tables errors.
    let root3 = w3c6_migrate_root("manifest-ent");
    let pp3 = root3.to_string_lossy().to_string();
    let mut store3 = CanonStore::open(&pp3).await.unwrap();
    let db_root3 = PathBuf::from(db_path(&pp3));
    assert!(w3c6_corrupt_manifests(&db_root3, CANON_TABLE_ENTITIES) > 0);
    assert!(
        CanonStore::migrate_table_add_columns(&store3.db, CANON_TABLE_ENTITIES, &[])
            .await
            .is_err()
    );
    store3.manifest.version = SchemaVersion(1);
    assert!(store3
        .migrate_up_inner(crate::canon::types::CURRENT_SCHEMA_VERSION, None)
        .await
        .is_err());
    assert!(store3.compact_tables().await.is_err());
    super::super::store::invalidate_canon_store_cache(&pp3);
    let _ = std::fs::remove_dir_all(&root3);
}

#[cfg(unix)]
#[tokio::test]
async fn w3c6_unix_readonly_table_hits_compact_and_rollback_errors() {
    use std::os::unix::fs::PermissionsExt;

    struct RestorePerms(Vec<(PathBuf, u32)>);
    impl Drop for RestorePerms {
        fn drop(&mut self) {
            for (p, m) in self.0.iter().rev() {
                let _ = std::fs::set_permissions(p, std::fs::Permissions::from_mode(*m));
            }
        }
    }

    let root = w3c6_migrate_root("unix-compact-rb");
    let pp = root.to_string_lossy().to_string();
    let mut store = CanonStore::open(&pp).await.unwrap();
    for i in 0..3 {
        store
            .upsert_entity(crate::canon::types::CanonEntity::new(
                &format!("u-{i}"),
                "character",
                "渊",
                1,
            ))
            .await
            .unwrap();
    }
    let ent_t = store
        .db
        .open_table(CANON_TABLE_ENTITIES)
        .execute()
        .await
        .unwrap();
    let pre_ver = ent_t.version().await.unwrap();
    let mut pre_map = HashMap::new();
    pre_map.insert(CANON_TABLE_ENTITIES.to_string(), pre_ver);
    CanonStore::save_lance_pre_migrate(&store.db, &pre_map)
        .await
        .unwrap();

    let ent_dir = PathBuf::from(db_path(&pp)).join(format!("{CANON_TABLE_ENTITIES}.lance"));
    if ent_dir.is_dir() {
        let mut saved = vec![(
            ent_dir.clone(),
            std::fs::metadata(&ent_dir).unwrap().permissions().mode(),
        )];
        let mut subdirs = Vec::new();
        if let Ok(rd) = std::fs::read_dir(&ent_dir) {
            for e in rd.flatten() {
                let p = e.path();
                if p.is_dir() {
                    saved.push((
                        p.clone(),
                        std::fs::metadata(&p).unwrap().permissions().mode(),
                    ));
                    subdirs.push(p);
                }
            }
        }
        let guard = RestorePerms(saved);
        for p in &subdirs {
            std::fs::set_permissions(p, std::fs::Permissions::from_mode(0o555)).unwrap();
        }
        std::fs::set_permissions(&ent_dir, std::fs::Permissions::from_mode(0o555)).unwrap();
        let probe = ent_dir.join("_versions").join(".w3c6_probe");
        if std::fs::write(&probe, b"x").is_err() {
            // Multiple fragments -> compact_tables must fail (L418).
            assert!(store.compact_tables().await.is_err());
            // migrate_rollback with saved pre_version -> checkout/restore fails (L346/L350).
            store.manifest.version = SchemaVersion(2);
            assert!(store.migrate_rollback(SchemaVersion(1)).await.is_err());
        } else {
            let _ = std::fs::remove_file(&probe);
        }
        drop(guard);
    }

    super::super::store::invalidate_canon_store_cache(&pp);
    let _ = std::fs::remove_dir_all(&root);
}
