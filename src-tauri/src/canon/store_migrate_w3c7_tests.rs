// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use std::path::PathBuf;
use std::sync::Arc;

use arrow_array::RecordBatch;
use arrow_schema::{DataType, Field, Schema};

use super::*;

struct TempMigrateDir(PathBuf);

impl TempMigrateDir {
    fn new(tag: &str) -> Self {
        let root = std::env::temp_dir().join(format!(
            "nb-w3c7-migrate-{tag}-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(&root).unwrap();
        Self(root)
    }

    fn path_str(&self) -> String {
        self.0.to_string_lossy().to_string()
    }
}

impl Drop for TempMigrateDir {
    fn drop(&mut self) {
        crate::canon::store::invalidate_canon_store_cache(&self.path_str());
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

#[tokio::test]
async fn w3c7_disk_usage_counts_meta_and_load_revision_skips_empty_batch() {
    let dir = TempMigrateDir::new("disk-usage");
    let pp = dir.path_str();
    let store = CanonStore::open(&pp).await.unwrap();
    store.save_revision(7).await.unwrap();

    // L524-528: ensure canon_meta.lance is counted in disk_usage().
    let usage = store.disk_usage().unwrap();
    assert!(usage.meta_bytes > 0);
    assert!(usage.total_bytes >= usage.meta_bytes);

    // L80: empty canon_meta batch returns Ok(0).
    let empty_meta = RecordBatch::new_empty(Arc::new(Schema::new(vec![
        Field::new("key", DataType::Utf8, false),
        Field::new("value", DataType::Utf8, true),
    ])));
    store.db.drop_table(CANON_TABLE_META, &[]).await.unwrap();
    store
        .db
        .create_table(CANON_TABLE_META, vec![empty_meta])
        .execute()
        .await
        .unwrap();
    assert_eq!(store.load_revision().await.unwrap(), 0);
}

#[tokio::test]
async fn w3c9_disk_usage_ignores_non_table_entries() {
    // Targets store_migrate.rs L524-528: unrelated file and directory inside lancedb root are ignored.
    let dir = TempMigrateDir::new("w3c9-disk-extra");
    let pp = dir.path_str();
    let store = CanonStore::open(&pp).await.unwrap();
    store.save_revision(1).await.unwrap();
    let base = store.disk_usage().unwrap();

    let root = PathBuf::from(db_path(&pp));
    std::fs::write(root.join("extra_unrelated.tmp"), b"ignored-file").unwrap();
    let extra_dir = root.join("extra_unrelated_dir");
    std::fs::create_dir_all(&extra_dir).unwrap();
    std::fs::write(extra_dir.join("payload.bin"), b"ignored-dir-file").unwrap();

    let after = store.disk_usage().unwrap();
    assert_eq!(after.meta_bytes, base.meta_bytes);
    assert_eq!(after.total_bytes, base.total_bytes);
}

#[cfg(unix)]
mod unix_tests {
    use super::super::*;
    use super::TempMigrateDir;
    use std::os::unix::fs::PermissionsExt;
    use std::path::{Path, PathBuf};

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
    async fn w3c7_unix_prune_table_versions_list_and_prune_errors() {
        let dir = TempMigrateDir::new("unix-prune");
        let pp = dir.path_str();
        let mut store = CanonStore::open(&pp).await.unwrap();
        store.set_retain_versions(1);
        for i in 0..3 {
            store
                .upsert_entity(crate::canon::types::CanonEntity::new(
                    format!("pr-{i}"),
                    "character",
                    "林",
                    1,
                ))
                .await
                .unwrap();
            if i == 0 {
                // Ensure oldest version is >1s older than the newest retained version
                // so Prune's `older_than = (now - retained_ts) + 1s` attempts deletion.
                tokio::time::sleep(std::time::Duration::from_millis(1200)).await;
            }
        }
        let ent_table = store
            .db
            .open_table(CANON_TABLE_ENTITIES)
            .execute()
            .await
            .unwrap();
        let ent_dir = PathBuf::from(db_path(&pp)).join(format!("{CANON_TABLE_ENTITIES}.lance"));
        if !ent_dir.is_dir() {
            return;
        }

        // 1) L477: read-only table dir allows list_versions() but blocks optimize(Prune).
        let mut saved = Vec::new();
        save_and_chmod_dirs(&ent_dir, 0o555, &mut saved);
        let guard = RestorePerms(saved);
        let probe = ent_dir.join("_versions").join(".w3c7_probe");
        if std::fs::write(&probe, b"x").is_ok() {
            let _ = std::fs::remove_file(&probe);
            drop(guard);
            return;
        }
        let prune_err = store
            .prune_table_versions(&ent_table)
            .await
            .expect_err("readonly table dir must fail prune");
        assert!(prune_err.contains("prune"), "{prune_err}");
        drop(guard);

        // 2) L454: unreadable _versions dir causes list_versions() error.
        let vers_dir = ent_dir.join("_versions");
        if vers_dir.is_dir() {
            let orig = std::fs::metadata(&vers_dir).unwrap().permissions().mode();
            let guard_v = RestorePerms(vec![(vers_dir.clone(), orig)]);
            std::fs::set_permissions(&vers_dir, std::fs::Permissions::from_mode(0o000)).unwrap();
            if std::fs::read_dir(&vers_dir).is_err() {
                let list_err = store
                    .prune_table_versions(&ent_table)
                    .await
                    .expect_err("unreadable _versions must fail list_versions");
                assert!(list_err.contains("list versions"), "{list_err}");
            }
            drop(guard_v);
        }
    }

    #[tokio::test]
    async fn w3c8_unix_readonly_meta_hits_save_lance_pre_migrate_error() {
        let dir = TempMigrateDir::new("w3c8-unix-meta-ro");
        let pp = dir.path_str();
        let mut store = CanonStore::open(&pp).await.unwrap();
        store.manifest.version = SchemaVersion(1);
        let meta_dir = PathBuf::from(db_path(&pp)).join(format!("{CANON_TABLE_META}.lance"));
        if meta_dir.is_dir() {
            let mut saved = Vec::new();
            save_and_chmod_dirs(&meta_dir, 0o555, &mut saved);
            let guard = RestorePerms(saved);
            let probe = meta_dir.join("_versions").join(".w3c8_probe");
            if std::fs::write(&probe, b"x").is_err() {
                assert!(store
                    .migrate_up_inner(crate::canon::types::CURRENT_SCHEMA_VERSION, None)
                    .await
                    .is_err());
            } else {
                let _ = std::fs::remove_file(&probe);
            }
            drop(guard);
        }
    }
}

#[tokio::test]
async fn w3c8_meta_errors_migrate_rollback_and_prune_some() {
    use arrow_array::StringArray;

    fn corrupt_manifests(db_root: &Path, table_name: &str) -> usize {
        let vers_dir = db_root
            .join(format!("{table_name}.lance"))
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
        touched
    }

    // 1) L85 / L91 / L94 / L141: meta value missing, NULL, and non-u64.
    let dir = TempMigrateDir::new("w3c8-meta-vals");
    let pp = dir.path_str();
    let mut store = CanonStore::open(&pp).await.unwrap();

    // Missing `value` column.
    let no_val = RecordBatch::try_new(
        Arc::new(Schema::new(vec![Field::new("key", DataType::Utf8, false)])),
        vec![Arc::new(StringArray::from(vec![
            META_KEY_REVISION,
            META_KEY_DIVERGENCE_TRACE,
        ]))],
    )
    .unwrap();
    store.db.drop_table(CANON_TABLE_META, &[]).await.unwrap();
    store
        .db
        .create_table(CANON_TABLE_META, vec![no_val])
        .execute()
        .await
        .unwrap();
    assert!(store
        .load_revision()
        .await
        .unwrap_err()
        .contains("missing StringArray value column"));
    assert_eq!(store.load_divergence_trace().await.unwrap(), "");

    // NULL `value` column.
    let null_val = RecordBatch::try_new(
        Arc::new(Schema::new(vec![
            Field::new("key", DataType::Utf8, false),
            Field::new("value", DataType::Utf8, true),
        ])),
        vec![
            Arc::new(StringArray::from(vec![
                META_KEY_REVISION,
                META_KEY_DIVERGENCE_TRACE,
            ])),
            Arc::new(StringArray::from(vec![None::<&str>, None::<&str>])),
        ],
    )
    .unwrap();
    store.db.drop_table(CANON_TABLE_META, &[]).await.unwrap();
    store
        .db
        .create_table(CANON_TABLE_META, vec![null_val])
        .execute()
        .await
        .unwrap();
    assert!(store
        .load_revision()
        .await
        .unwrap_err()
        .contains("NULL value"));
    assert_eq!(store.load_divergence_trace().await.unwrap(), "");

    // Non-u64 `canon_revision`.
    let bad_u64 = RecordBatch::try_new(
        Arc::new(Schema::new(vec![
            Field::new("key", DataType::Utf8, false),
            Field::new("value", DataType::Utf8, false),
        ])),
        vec![
            Arc::new(StringArray::from(vec![META_KEY_REVISION])),
            Arc::new(StringArray::from(vec!["not-a-number"])),
        ],
    )
    .unwrap();
    store.db.drop_table(CANON_TABLE_META, &[]).await.unwrap();
    store
        .db
        .create_table(CANON_TABLE_META, vec![bad_u64])
        .execute()
        .await
        .unwrap();
    assert!(store.load_revision().await.unwrap_err().contains("non-u64"));

    // Missing `key` column -> query errors (L74, L131) and save_lance_pre_migrate error (L266).
    let no_key = RecordBatch::try_new(
        Arc::new(Schema::new(vec![Field::new(
            "value",
            DataType::Utf8,
            false,
        )])),
        vec![Arc::new(StringArray::from(vec!["0"]))],
    )
    .unwrap();
    store.db.drop_table(CANON_TABLE_META, &[]).await.unwrap();
    store
        .db
        .create_table(CANON_TABLE_META, vec![no_key])
        .execute()
        .await
        .unwrap();
    assert!(store
        .load_revision()
        .await
        .unwrap_err()
        .contains("query revision"));
    assert!(store
        .load_divergence_trace()
        .await
        .unwrap_err()
        .contains("query divergence trace"));
    store.manifest.version = SchemaVersion(1);
    assert!(store
        .migrate_up_inner(crate::canon::types::CURRENT_SCHEMA_VERSION, None)
        .await
        .is_err());

    // 2) L67 / L124 / L330 / L342: corrupt manifests on meta and entities.
    let dir_rb = TempMigrateDir::new("w3c8-rb-manifest");
    let pp_rb = dir_rb.path_str();
    let mut store_rb = CanonStore::open(&pp_rb).await.unwrap();
    let mut pre = HashMap::new();
    pre.insert(CANON_TABLE_ENTITIES.to_string(), 1u64);
    CanonStore::save_lance_pre_migrate(&store_rb.db, &pre)
        .await
        .unwrap();
    let db_root_rb = PathBuf::from(db_path(&pp_rb));
    assert!(corrupt_manifests(&db_root_rb, CANON_TABLE_ENTITIES) > 0);
    store_rb.manifest.version = SchemaVersion(2);
    assert!(store_rb
        .migrate_rollback(SchemaVersion(1))
        .await
        .unwrap_err()
        .contains("open canon_entities"));

    assert!(corrupt_manifests(&db_root_rb, CANON_TABLE_META) > 0);
    assert!(store_rb
        .load_revision()
        .await
        .unwrap_err()
        .contains("open meta"));
    assert!(store_rb
        .load_divergence_trace()
        .await
        .unwrap_err()
        .contains("open meta"));
    assert!(store_rb.migrate_rollback(SchemaVersion(1)).await.is_err());

    // 3) L479-481: successful prune returns Some(p) stats.
    let dir_pr = TempMigrateDir::new("w3c8-prune-ok");
    let pp_pr = dir_pr.path_str();
    let mut store_pr = CanonStore::open(&pp_pr).await.unwrap();
    store_pr.set_retain_versions(1);
    store_pr
        .upsert_entity(crate::canon::types::CanonEntity::new(
            "pr-a",
            "character",
            "林",
            1,
        ))
        .await
        .unwrap();
    tokio::time::sleep(std::time::Duration::from_millis(1200)).await;
    store_pr
        .upsert_entity(crate::canon::types::CanonEntity::new(
            "pr-b",
            "character",
            "渊",
            1,
        ))
        .await
        .unwrap();
    let report = store_pr.compact_tables().await.unwrap();
    assert!(report
        .tables_compacted
        .contains(&CANON_TABLE_ENTITIES.to_string()));
}

#[tokio::test]
async fn w3c10_finalize_manifest_clear_pre_migrate_and_map_prune_stats() {
    // 1) finalize_manifest_after_migrate Err rolls back mutated table and keeps old manifest (L314-318).
    let dir = TempMigrateDir::new("w3c10-finalize");
    let pp = dir.path_str();
    let mut store = CanonStore::open(&pp).await.unwrap();
    store
        .upsert_entity(crate::canon::types::CanonEntity::new(
            "e-before",
            "character",
            "林",
            1,
        ))
        .await
        .unwrap();
    let pre_ver = store.table_version(CANON_TABLE_ENTITIES).await.unwrap();
    store
        .upsert_entity(crate::canon::types::CanonEntity::new(
            "e-after",
            "character",
            "渊",
            2,
        ))
        .await
        .unwrap();
    let mut pre_versions = HashMap::new();
    pre_versions.insert(CANON_TABLE_ENTITIES.to_string(), pre_ver);

    let old_version = SchemaVersion(1);
    let target = crate::canon::types::CURRENT_SCHEMA_VERSION;
    store.manifest = SchemaManifest::new(old_version);
    let plan = plan_migration(old_version, target);
    let mut next_manifest = store.manifest.clone();
    next_manifest.apply_plan(&plan);

    let err = store
        .finalize_manifest_after_migrate(
            plan.clone(),
            next_manifest.clone(),
            Err("injected save_manifest failure".to_string()),
            &[CANON_TABLE_ENTITIES],
            &pre_versions,
        )
        .await
        .expect_err("save_manifest error must return Err and roll back");
    assert!(err.contains("injected save_manifest failure"), "{err}");
    assert_eq!(store.manifest.version, old_version);
    let ent_table = store
        .db
        .open_table(CANON_TABLE_ENTITIES)
        .execute()
        .await
        .unwrap();
    assert_eq!(ent_table.count_rows(None).await.unwrap(), 1);

    // 2) finalize_manifest_after_migrate Ok updates in-memory manifest.
    let applied = store
        .finalize_manifest_after_migrate(plan, next_manifest.clone(), Ok(()), &[], &HashMap::new())
        .await
        .expect("Ok save_res must commit manifest");
    assert_eq!(applied.to, target);
    assert_eq!(store.manifest.version, target);

    // 3) clear_pre_migrate_and_invalidate_res Err and Ok paths (L356).
    let clear_err = store
        .clear_pre_migrate_and_invalidate_res(Err("clear pre_migrate boom".to_string()))
        .expect_err("clear_res Err must propagate");
    assert_eq!(clear_err, "clear pre_migrate boom");
    assert!(store.clear_pre_migrate_and_invalidate_res(Ok(())).is_ok());

    // 4) map_prune_stats None and Some paths (L481-483).
    let mut stats = OptimizeStats::default();
    assert_eq!(map_prune_stats(&stats), (0, 0));
    let prune = stats.prune.get_or_insert_with(Default::default);
    prune.bytes_removed = 128;
    prune.old_versions = 3;
    assert_eq!(map_prune_stats(&stats), (128, 3));
}
