// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use super::*;
use crate::commands::file_sync_watch::SourceWatchConfig;
use std::path::PathBuf;

struct TempDirGuard(PathBuf);

impl TempDirGuard {
    fn new(tag: &str) -> Self {
        let path = std::env::temp_dir().join(format!(
            "nb-fsstore-w3c3-{tag}-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4().simple()
        ));
        fs::create_dir_all(&path).expect("create temp dir");
        Self(path)
    }
}

impl Drop for TempDirGuard {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

fn task_with_path(path: &str) -> FileChangeTask {
    serde_json::from_value(serde_json::json!({
        "id": "t-w3c3",
        "projectId": "p1",
        "path": path,
        "kind": "modified",
        "status": "processing",
        "hashBefore": null,
        "hashAfter": null,
        "size": 10,
        "mtimeMs": 1000,
        "createdAt": 1000,
        "updatedAt": 1000,
        "retryCount": 0,
        "error": null,
        "needsRerun": false,
    }))
    .expect("deserialize task")
}

#[test]
fn w3c3_with_queue_lock_dyn_read_meta_sparse_and_watch_path_branches() {
    let tmp = TempDirGuard::new("branches");
    let mut counter = 0usize;
    let res = with_queue_lock(&tmp.0, || {
        counter += 1;
        Ok(counter + 41)
    })
    .unwrap();
    assert_eq!(res, 42);
    assert_eq!(counter, 1);

    let err = with_queue_lock::<usize>(&tmp.0, || Err("lock-err".to_string())).unwrap_err();
    assert_eq!(err, "lock-err");

    // > MAX_HASH_BYTES 稀疏文件：read_meta 返回 hash = None（覆盖 L101）
    let sparse_path = tmp.0.join("sparse.bin");
    let f = fs::File::create(&sparse_path).unwrap();
    f.set_len(MAX_HASH_BYTES + 1).unwrap();
    drop(f);
    let meta = read_meta(&tmp.0, "sparse.bin").unwrap().unwrap();
    assert!(meta.hash.is_none());
    assert_eq!(meta.size, MAX_HASH_BYTES + 1);

    // relative_watch_path：raw/sources/ 下 size = None 触发 metadata 回退
    let raw_file = tmp.0.join("raw/sources/note.md");
    fs::create_dir_all(raw_file.parent().unwrap()).unwrap();
    fs::write(&raw_file, b"abc").unwrap();
    let cfg = SourceWatchConfig {
        max_file_size_mb: 1,
        ..Default::default()
    };
    let rules = SourceWatchRules::new(&cfg);
    assert_eq!(
        relative_watch_path(&tmp.0, &raw_file, &rules, None).as_deref(),
        Some("raw/sources/note.md")
    );

    // resolve_task_meta_reuse_or_hash 传入非法路径触发 read_meta_fast 错误（覆盖 L290）
    let bad_task = task_with_path("bad\0rel.md");
    assert!(resolve_task_meta_reuse_or_hash(&tmp.0, &bad_task).is_err());

    // fast_meta_matches_snapshot_safely 全分支
    let old = FileMeta {
        hash: Some("h".to_string()),
        size: 10,
        mtime_ms: 1_000,
    };
    let same_fast = FileMeta {
        hash: None,
        size: 10,
        mtime_ms: 1_000,
    };
    let diff_size = FileMeta {
        hash: None,
        size: 11,
        mtime_ms: 1_000,
    };
    assert!(!fast_meta_matches_snapshot_safely(
        None, &same_fast, 10_000, 10_000
    ));
    assert!(!fast_meta_matches_snapshot_safely(
        Some(&old),
        &diff_size,
        10_000,
        10_000
    ));
    assert!(!fast_meta_matches_snapshot_safely(
        Some(&old),
        &same_fast,
        2_000,
        10_000
    ));
    assert!(fast_meta_matches_snapshot_safely(
        Some(&old),
        &same_fast,
        10_000,
        10_000
    ));
}

#[cfg(unix)]
#[test]
fn w3c3_sha256_read_error_on_directory_and_reset_write_error_unix() {
    use std::os::unix::fs::PermissionsExt;

    let tmp = TempDirGuard::new("unix-err");
    let dir_target = tmp.0.join("dir_for_sha256");
    fs::create_dir_all(&dir_target).unwrap();

    // Linux 上 File::open(dir) 成功，read() 返回 EISDIR（覆盖 sha256_file / sha256_file_optional 读错误分支）
    let err1 = sha256_file(&dir_target).unwrap_err();
    assert!(err1.contains("read failed"), "got: {err1}");
    let err2 = sha256_file_optional(&dir_target).unwrap_err();
    assert!(err2.contains("read failed"), "got: {err2}");

    // reset_processing_tasks 写入失败（非 root 环境下只读目录触发 L73 write_queue?）
    let nb_dir = tmp.0.join(".niko-buddy");
    fs::create_dir_all(&nb_dir).unwrap();
    write_queue(
        &tmp.0,
        &FileChangeQueue {
            version: 1,
            tasks: vec![task_with_path("QM/a.md")],
        },
    )
    .unwrap();
    fs::set_permissions(&nb_dir, fs::Permissions::from_mode(0o555)).unwrap();
    let res = reset_processing_tasks(&tmp.0, "p1");
    fs::set_permissions(&nb_dir, fs::Permissions::from_mode(0o755)).unwrap();
    let is_root = std::env::var("USER").as_deref() == Ok("root")
        || std::env::var("EUID").as_deref() == Ok("0");
    if !is_root {
        assert!(res.is_err(), "readonly dir must fail write_queue");
    }
}
