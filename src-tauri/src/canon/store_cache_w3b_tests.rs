// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use super::*;

struct TempDirGuard(std::path::PathBuf);

impl TempDirGuard {
    fn new(tag: &str) -> Self {
        let dir = std::env::temp_dir().join(format!(
            "nb-w3b-store-cache-{tag}-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(&dir).expect("create temp dir");
        Self(dir)
    }
}

impl Drop for TempDirGuard {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

#[tokio::test]
async fn w3b_commit_canon_store_cache_respects_epoch_invalidation() {
    let dir = TempDirGuard::new("commit");
    let project = dir.0.to_string_lossy().to_string();
    let key = crate::commands::vectorstore_ann::canonical_cache_key(&project);
    let db = lancedb::connect(&db_path(&project))
        .execute()
        .await
        .expect("connect temp lancedb");
    let entry = CachedCanonEntry {
        db,
        manifest: crate::canon::types::SchemaManifest::default(),
    };

    let epoch_before = CANON_STORE_CACHE_EPOCH.load(Ordering::Acquire);
    assert!(commit_canon_store_cache_if_epoch(
        key.clone(),
        entry.clone(),
        epoch_before
    ));

    invalidate_canon_store_cache(&project);
    assert!(!commit_canon_store_cache_if_epoch(key, entry, epoch_before));
}

#[cfg(unix)]
#[test]
fn w3b_pending_backfill_marker_exists_propagates_enotdir() {
    let dir = TempDirGuard::new("enotdir");
    let blocker = dir.0.join("not-a-dir");
    std::fs::write(&blocker, b"x").expect("write blocking file");
    let err = pending_backfill_marker_exists(&blocker.join(".canon-backfill-pending"))
        .expect_err("ENOTDIR must propagate");
    assert!(
        err.contains("failed to inspect pending backfill marker"),
        "{err}"
    );
}

#[cfg(unix)]
#[tokio::test]
async fn w3c5_unix_rollback_table_to_version_restore_failure() {
    use arrow_array::{RecordBatch, StringArray};
    use arrow_schema::{DataType, Field, Schema};
    use std::os::unix::fs::PermissionsExt;
    use std::sync::Arc;

    struct RestorePerms(Vec<(std::path::PathBuf, u32)>);
    impl Drop for RestorePerms {
        fn drop(&mut self) {
            for (p, mode) in self.0.iter().rev() {
                let _ = std::fs::set_permissions(p, std::fs::Permissions::from_mode(*mode));
            }
        }
    }

    let dir = TempDirGuard::new("w3c5-rb-ro");
    let project = dir.0.to_string_lossy().to_string();
    let uri = db_path(&project);
    let db = lancedb::connect(&uri).execute().await.unwrap();
    let schema = Arc::new(Schema::new(vec![Field::new("id", DataType::Utf8, false)]));
    let tbl = db
        .create_table("rb_ro_tbl", vec![RecordBatch::new_empty(schema.clone())])
        .execute()
        .await
        .unwrap();
    let v1 = tbl.version().await.unwrap();
    let batch =
        RecordBatch::try_new(schema, vec![Arc::new(StringArray::from(vec!["r1"]))]).unwrap();
    tbl.add(vec![batch]).execute().await.unwrap();

    let tbl_dir = std::path::PathBuf::from(&uri).join("rb_ro_tbl.lance");
    if !tbl_dir.is_dir() {
        return;
    }
    let mut saved = vec![(
        tbl_dir.clone(),
        std::fs::metadata(&tbl_dir).unwrap().permissions().mode(),
    )];
    let mut subdirs = Vec::new();
    if let Ok(rd) = std::fs::read_dir(&tbl_dir) {
        for entry in rd.flatten() {
            let sub = entry.path();
            if sub.is_dir() {
                saved.push((
                    sub.clone(),
                    std::fs::metadata(&sub).unwrap().permissions().mode(),
                ));
                subdirs.push(sub);
            }
        }
    }
    let guard = RestorePerms(saved);
    for sub in &subdirs {
        std::fs::set_permissions(sub, std::fs::Permissions::from_mode(0o555)).unwrap();
    }
    std::fs::set_permissions(&tbl_dir, std::fs::Permissions::from_mode(0o555)).unwrap();

    let probe_dir = if tbl_dir.join("_versions").is_dir() {
        tbl_dir.join("_versions")
    } else {
        tbl_dir.clone()
    };
    let probe = probe_dir.join(".w3c5_probe");
    if std::fs::write(&probe, b"x").is_ok() {
        let _ = std::fs::remove_file(&probe);
        drop(guard);
        return;
    }

    let err = rollback_table_to_version(&tbl, v1, "w3c5_ctx")
        .await
        .unwrap_err();
    assert!(
        err.contains("rollback restore") || err.contains("rollback checkout"),
        "{err}"
    );
    drop(guard);
}
