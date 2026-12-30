// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use super::*;
use std::path::PathBuf;

struct TempDirGuard(PathBuf);

impl TempDirGuard {
    fn new(tag: &str) -> Self {
        let path = std::env::temp_dir().join(format!(
            "nb-fsstore-w3c5-{tag}-{}-{}",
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

fn processing_task(project_id: &str) -> FileChangeTask {
    serde_json::from_value(serde_json::json!({
        "id": "t-w3c5",
        "projectId": project_id,
        "path": "QM/ch01.md",
        "kind": "modified",
        "status": "processing",
        "hashBefore": null,
        "hashAfter": null,
        "size": 12,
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
fn w3c5_read_meta_with_none_and_reset_processing_tasks_with_write_err() {
    let tmp = TempDirGuard::new("seams");
    fs::write(tmp.0.join("chapter.md"), b"hello").unwrap();

    // Simulates file disappearing between fs::metadata and file open (L98)
    let meta = read_meta_with(&tmp.0, "chapter.md", |_| Ok(None)).unwrap();
    assert!(meta.is_none());

    // Simulates write_queue failure when resetting processing tasks (L73)
    let queue = FileChangeQueue {
        version: 1,
        tasks: vec![processing_task("p1")],
    };
    write_queue(&tmp.0, &queue).unwrap();
    let err = reset_processing_tasks_with(&tmp.0, "p1", |_, _| {
        Err("injected write_queue failure".to_string())
    })
    .expect_err("write error must propagate");
    assert_eq!(err, "injected write_queue failure");

    // Additional error, directory, absent raw/sources & oversized (>MAX_HASH_BYTES) reuse paths
    assert!(read_meta_with(&tmp.0, "chapter.md", |_| Err("injected hash err".into())).is_err());
    assert!(read_meta_fast(&tmp.0, "").unwrap().is_none());
    assert!(read_meta_fast(&tmp.0, "bad\0path").is_err());
    assert!(sha256_file_optional(Path::new("bad\0path")).is_err());

    let watch_cfg = super::super::file_sync_watch::SourceWatchConfig::default();
    let rules = SourceWatchRules::new(&watch_cfg);
    assert_eq!(
        relative_watch_path(&tmp.0, &tmp.0.join("raw/sources/absent.md"), &rules, None).as_deref(),
        Some("raw/sources/absent.md")
    );

    let huge_rel = "wiki/huge.md";
    let huge_path = tmp.0.join(huge_rel);
    fs::create_dir_all(huge_path.parent().unwrap()).unwrap();
    {
        let f = fs::File::create(&huge_path).unwrap();
        f.set_len(MAX_HASH_BYTES + 1).unwrap();
    }
    let old_time = std::time::SystemTime::now() - std::time::Duration::from_secs(10);
    fs::OpenOptions::new()
        .write(true)
        .open(&huge_path)
        .unwrap()
        .set_modified(old_time)
        .unwrap();
    let huge_read = read_meta(&tmp.0, huge_rel).unwrap().unwrap();
    assert!(huge_read.hash.is_none());
    let mut huge_task = processing_task("p1");
    huge_task.path = huge_rel.to_string();
    huge_task.hash_after = None;
    huge_task.size = Some(huge_read.size);
    huge_task.mtime_ms = Some(huge_read.mtime_ms);
    huge_task.updated_at = super::super::file_sync_watch::now_ms();
    let huge_reused = resolve_task_meta_reuse_or_hash(&tmp.0, &huge_task)
        .unwrap()
        .unwrap();
    assert!(huge_reused.hash.is_none());
    assert_eq!(huge_reused.size, MAX_HASH_BYTES + 1);
}

#[cfg(unix)]
#[test]
fn w3c5_unix_sha256_read_error_on_directory_fd_is_handled() {
    // Reading an open directory fd on Unix returns EISDIR, deterministically hitting
    // sha256_file and sha256_file_optional read-error paths without depending on root/chmod.
    let tmp = TempDirGuard::new("eisdir");
    let err1 = sha256_file(&tmp.0).expect_err("reading directory fd must fail in sha256_file");
    assert!(err1.contains("read failed"), "unexpected error: {err1}");
    let err2 = sha256_file_optional(&tmp.0)
        .expect_err("reading directory fd must fail in sha256_file_optional");
    assert!(err2.contains("read failed"), "unexpected error: {err2}");
}
