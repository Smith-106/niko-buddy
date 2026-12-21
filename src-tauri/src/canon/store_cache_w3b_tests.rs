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
