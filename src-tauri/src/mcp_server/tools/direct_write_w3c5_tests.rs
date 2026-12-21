// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use std::sync::Arc;

use super::*;
use crate::mcp_server::session::{SessionRegistry, SessionScope, ToolProfile};

struct TempDirGuard(PathBuf);

impl TempDirGuard {
    fn new(tag: &str) -> Self {
        let dir = std::env::temp_dir().join(format!(
            "nb-direct-write-w3c5-{tag}-{}-{}",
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
fn w3c5_read_direct_writes_rejects_invalid_utf8_audit_log() {
    let tmp = TempDirGuard::new("bad-utf8");
    let audit_dir = tmp.path().join(".novel").join("audit");
    std::fs::create_dir_all(&audit_dir).expect("mkdir audit");
    std::fs::write(audit_dir.join("external-writes.jsonl"), [0xff, 0xfe, 0xfd])
        .expect("write invalid utf8");
    let err = read_direct_writes(tmp.path()).expect_err("invalid utf8 audit log must fail");
    assert!(err.message.contains("审计文件不可读"), "{}", err.message);
}

#[tokio::test]
async fn w3c5_resolve_direct_write_project_path_falls_back_to_bound_session() {
    let sessions = Arc::new(SessionRegistry::new());
    let sid = sessions.create(SessionScope::Full);
    let bound = if cfg!(windows) {
        r"C:\Work\W3c5DirectWrite"
    } else {
        "/work/W3c5DirectWrite"
    };
    sessions.bind_project(&sid, bound);
    let ctx = ToolContext::for_test().for_caller_with_session(
        SessionScope::Full,
        ToolProfile::WriterSub,
        Some(sid),
        Some(sessions),
    );
    let resolved = resolve_direct_write_project_path(&ctx, &json!({ "path": "QM/chapters/1.md" }))
        .await
        .expect("should return bound project path");
    assert_eq!(resolved, bound);
}

#[test]
fn w3c5_undo_direct_writes_skips_older_entry_via_resolved_key() {
    let tmp = TempDirGuard::new("alias-key");
    let canon = crate::mcp_server::writes::canonical_project(tmp.path()).expect("canon");
    let root = canon.to_string_lossy().to_string();
    let chapters = canon
        .join(crate::commands::fs::KNOWLEDGE_DIR)
        .join("chapters");
    std::fs::create_dir_all(&chapters).expect("mkdir chapters");
    let audit_dir = canon.join(".novel").join("audit");
    std::fs::create_dir_all(&audit_dir).expect("mkdir audit");
    let fake_hash = "3".repeat(64);
    let older_alias = format!("{}/././ch_key.md", chapters.display());
    let newer_alias = format!("{}/./ch_key.md", chapters.display());
    let body = [
        serde_json::json!({
            "ts": "2026-01-01T00:00:01Z",
            "source": "external_agent",
            "tool": "chapter.write_direct",
            "kind": "direct_write",
            "path": older_alias,
            "before_hash": "absent",
            "after_hash": fake_hash,
            "snapshot_ref": "snap_1_older_key"
        }),
        serde_json::json!({
            "ts": "2026-01-01T00:00:02Z",
            "source": "external_agent",
            "tool": "chapter.write_direct",
            "kind": "direct_write",
            "path": newer_alias,
            "before_hash": "absent",
            "after_hash": fake_hash,
            "snapshot_ref": "snap_2_newer_key"
        }),
    ]
    .iter()
    .map(serde_json::Value::to_string)
    .collect::<Vec<_>>()
    .join("\n");
    std::fs::write(audit_dir.join("external-writes.jsonl"), format!("{body}\n"))
        .expect("write audit");

    let err = undo_direct_writes(&root, 2).expect_err("undo must fail and skip older alias");
    assert!(
        err.message.contains("同一目标较新的记录回滚失败"),
        "{}",
        err.message
    );
}
