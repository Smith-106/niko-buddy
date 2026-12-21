// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use super::*;

struct TempDirGuard(PathBuf);

impl TempDirGuard {
    fn new(tag: &str) -> Self {
        let dir = std::env::temp_dir().join(format!(
            "nb-direct-write-w3c2-{tag}-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(&dir).expect("mkdir");
        Self(dir)
    }
    fn path(&self) -> &Path {
        &self.0
    }
}

impl Drop for TempDirGuard {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

#[test]
fn w3c2_undo_direct_writes_empty_audit_and_outside_truth_surface() {
    let tmp = TempDirGuard::new("undo");
    let root = tmp.path().to_string_lossy().to_string();
    let empty_err = undo_direct_writes(&root, 1).unwrap_err();
    assert!(
        empty_err.message.contains("审计文件不存在"),
        "got: {}",
        empty_err.message
    );

    // Seed an audit entry pointing outside truth surface.
    let audit_dir = tmp.path().join(".novel").join("audit");
    std::fs::create_dir_all(&audit_dir).unwrap();
    let audit_line = serde_json::json!({
        "ts": "2026-01-01T00:00:00Z",
        "source": "external_agent",
        "tool": "chapter.write",
        "kind": "direct_write",
        "path": tmp.path().join("notes/not-truth.md").to_string_lossy(),
        "before_hash": "absent",
        "after_hash": "0".repeat(64),
        "snapshot_ref": "snap_1_abcd1234"
    });
    std::fs::write(
        audit_dir.join("external-writes.jsonl"),
        format!("{audit_line}\n"),
    )
    .unwrap();
    let err = undo_direct_writes(&root, 1).expect_err("outside truth surface fails rollback");
    assert!(
        err.message.contains("回滚未全部成功"),
        "got: {}",
        err.message
    );
    assert!(
        err.message.contains("0 项已还原，1 项失败"),
        "got: {}",
        err.message
    );
}

#[test]
fn w3c2_direct_write_with_audit_inner_rejects_bad_target_and_intent_failure() {
    let tmp = TempDirGuard::new("dw");
    let root = tmp.path().to_string_lossy().to_string();
    let chapters = tmp
        .path()
        .join(crate::commands::fs::KNOWLEDGE_DIR)
        .join("chapters");
    std::fs::create_dir_all(&chapters).unwrap();

    let bad = direct_write_with_audit_inner(
        &root,
        "chapter.write",
        "outside/file.md",
        "text",
        &|_, _| Ok(()),
    );
    assert!(bad.is_err());

    let intent_fail = direct_write_with_audit_inner(
        &root,
        "chapter.write",
        "QM/chapters/ch01.md",
        "hello",
        &|_, _| Err("audit disk full".to_string()),
    );
    assert!(intent_fail
        .expect_err("intent fail")
        .message
        .contains("audit disk full"));
    assert!(!chapters.join("ch01.md").exists());

    let calls = std::cell::Cell::new(0usize);
    let record_fail = direct_write_with_audit_inner(
        &root,
        "chapter.write",
        "QM/chapters/ch01.md",
        "hello",
        &|_, _| {
            let n = calls.get();
            calls.set(n + 1);
            if n == 0 {
                Ok(())
            } else {
                Err("audit record disk full".to_string())
            }
        },
    );
    assert!(record_fail
        .expect_err("record fail")
        .message
        .contains("审计落盘失败"));
}
