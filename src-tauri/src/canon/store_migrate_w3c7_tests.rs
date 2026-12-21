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
}
