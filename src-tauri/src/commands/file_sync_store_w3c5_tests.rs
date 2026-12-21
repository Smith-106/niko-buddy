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
}

#[cfg(unix)]
#[test]
fn w3c5_unix_md5_read_error_on_directory_fd_is_handled() {
    // Reading an open directory fd on Unix returns EISDIR, deterministically hitting
    // md5_file L163 and md5_file_optional L180 without depending on root/chmod.
    let tmp = TempDirGuard::new("eisdir");
    let err1 = md5_file(&tmp.0).expect_err("reading directory fd must fail in md5_file");
    assert!(err1.contains("read failed"), "unexpected error: {err1}");
    let err2 =
        md5_file_optional(&tmp.0).expect_err("reading directory fd must fail in md5_file_optional");
    assert!(err2.contains("read failed"), "unexpected error: {err2}");
}
