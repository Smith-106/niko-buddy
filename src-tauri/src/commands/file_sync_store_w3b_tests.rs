// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use super::*;
use crate::commands::file_sync_watch::SourceWatchConfig;
use std::path::PathBuf;

struct TempDirGuard {
    path: PathBuf,
}

impl TempDirGuard {
    fn new(tag: &str) -> Self {
        let path = std::env::temp_dir().join(format!(
            "nb-w3b2c-fsstore-{tag}-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4().simple()
        ));
        fs::create_dir_all(&path).expect("create temp dir");
        Self { path }
    }
}

impl Drop for TempDirGuard {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.path);
    }
}

fn sample_task(path: &str) -> FileChangeTask {
    serde_json::from_value(serde_json::json!({
        "id": "t-w3b2c",
        "projectId": "p1",
        "path": path,
        "kind": "modified",
        "status": "pending",
        "hashBefore": null,
        "hashAfter": "abc123",
        "size": 5,
        "mtimeMs": 1_000,
        "createdAt": 1_000,
        "updatedAt": 10_000,
        "retryCount": 0,
        "error": null,
        "needsRerun": false,
    }))
    .expect("deserialize FileChangeTask")
}

#[test]
fn w3b2c_store_corrupt_json_and_metadata_error_branches() {
    let tmp = TempDirGuard::new("errs");
    let meta_dir = tmp.path.join(".niko-buddy");
    fs::create_dir_all(&meta_dir).unwrap();

    // Corrupt snapshot -> write_task_meta_to_snapshot propagates error (line 47)
    fs::write(tmp.path.join(SNAPSHOT_FILE), b"{not json").unwrap();
    let task = sample_task("QM/a.md");
    assert!(write_task_meta_to_snapshot(&tmp.path, &task, None).is_err());

    // Corrupt queue -> reset_processing_tasks propagates error (line 62)
    fs::write(tmp.path.join(QUEUE_FILE), b"{not json").unwrap();
    assert!(reset_processing_tasks(&tmp.path, "p1").is_err());

    // NUL byte triggers non-NotFound metadata error in read_meta & read_meta_fast (lines 85, 135)
    assert!(read_meta(&tmp.path, "bad\0rel.md").is_err());
    assert!(read_meta_fast(&tmp.path, "bad\0rel.md").is_err());

    // hydrate_meta_hash: oversized (> MAX_HASH_BYTES) skips hashing, missing returns Ok(None), dir errors
    let big_meta = FileMeta {
        hash: None,
        size: MAX_HASH_BYTES + 1,
        mtime_ms: 1,
    };
    let hydrated_big = hydrate_meta_hash(&tmp.path, "absent.bin", big_meta)
        .unwrap()
        .unwrap();
    assert!(hydrated_big.hash.is_none());

    let small_meta = FileMeta {
        hash: None,
        size: 5,
        mtime_ms: 1,
    };
    assert!(
        hydrate_meta_hash(&tmp.path, "absent.bin", small_meta.clone())
            .unwrap()
            .is_none()
    );
    let subdir = tmp.path.join("dir_as_file");
    fs::create_dir_all(&subdir).unwrap();
    assert!(hydrate_meta_hash(&tmp.path, "dir_as_file", small_meta).is_err());

    // md5_file_optional returns Ok(None) on missing file (line 190)
    assert!(md5_file_optional(&tmp.path.join("no-such.txt"))
        .unwrap()
        .is_none());

    // relative_watch_path with ParentDir component returns None (line 202)
    let cfg = SourceWatchConfig::default();
    let rules = SourceWatchRules::new(&cfg);
    let parent_rel = tmp.path.join("../outside.md");
    assert!(relative_watch_path(&tmp.path, &parent_rel, &rules, None).is_none());

    // resolve_task_meta_reuse_or_hash returns Ok(None) on missing file (line 296)
    assert!(resolve_task_meta_reuse_or_hash(&tmp.path, &task)
        .unwrap()
        .is_none());
}

#[test]
fn w3b2c_store_app_write_ignore_and_queue_lock_poison_recovery() {
    let tmp = TempDirGuard::new("poison");
    let target = tmp.path.join("QM/ch.md");
    // Poison APP_WRITE_IGNORES and QUEUE_LOCKS and verify lock_recover keeps working
    let ignores = APP_WRITE_IGNORES.get_or_init(|| Mutex::new(BTreeMap::new()));
    let _ = std::panic::catch_unwind(|| {
        let _g = ignores.lock().unwrap_or_else(|e| e.into_inner());
        panic!("poison APP_WRITE_IGNORES");
    });
    mark_app_write_path(&target);
    assert!(is_app_write_ignored(&target));
    ignores.clear_poison();

    let qlocks = QUEUE_LOCKS.get_or_init(|| Mutex::new(BTreeMap::new()));
    let _ = std::panic::catch_unwind(|| {
        let _g = qlocks.lock().unwrap_or_else(|e| e.into_inner());
        panic!("poison QUEUE_LOCKS");
    });
    assert_eq!(with_queue_lock(&tmp.path, || Ok(123usize)).unwrap(), 123);
    qlocks.clear_poison();
}
