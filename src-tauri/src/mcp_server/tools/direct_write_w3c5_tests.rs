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

#[test]
fn w3c6_undo_direct_writes_fails_on_readonly_audit_log() {
    struct RestoreReadonly(PathBuf, std::fs::Permissions);
    impl Drop for RestoreReadonly {
        fn drop(&mut self) {
            let _ = std::fs::set_permissions(&self.0, self.1.clone());
        }
    }

    let tmp = TempDirGuard::new("w3c6-ro-audit");
    let canon = crate::mcp_server::writes::canonical_project(tmp.path()).expect("canon");
    let root = canon.to_string_lossy().to_string();
    let chapters = canon
        .join(crate::commands::fs::KNOWLEDGE_DIR)
        .join("chapters");
    std::fs::create_dir_all(&chapters).expect("mkdir chapters");
    let audit_dir = canon.join(".novel").join("audit");
    std::fs::create_dir_all(&audit_dir).expect("mkdir audit");
    let audit_file = audit_dir.join("external-writes.jsonl");
    let line = serde_json::json!({
        "ts": "2026-01-01T00:00:01Z",
        "source": "external_agent",
        "tool": "chapter.write_direct",
        "kind": "direct_write",
        "path": chapters.join("ro.md").to_string_lossy(),
        "before_hash": "absent",
        "after_hash": "4".repeat(64),
        "snapshot_ref": "snap_1_ro_audit"
    });
    std::fs::write(&audit_file, format!("{line}\n")).expect("write audit");

    let orig_perms = std::fs::metadata(&audit_file).expect("meta").permissions();
    let mut perms = orig_perms.clone();
    perms.set_readonly(true);
    std::fs::set_permissions(&audit_file, perms).expect("set readonly");
    let _restore = RestoreReadonly(audit_file.clone(), orig_perms);

    if std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(&audit_file)
        .is_err()
    {
        // L60 & L640: read_direct_writes succeeds, open_audit_log fails with permission denied.
        assert!(undo_direct_writes(&root, 1).is_err());
    }
}

#[cfg(unix)]
#[test]
fn w3c6_unix_direct_write_permission_errors() {
    use std::os::unix::fs::PermissionsExt;

    struct RestoreMode(PathBuf, u32);
    impl Drop for RestoreMode {
        fn drop(&mut self) {
            let _ = std::fs::set_permissions(&self.0, std::fs::Permissions::from_mode(self.1));
        }
    }

    // L210: dangling intent pointing to unreadable file fails file_hash in reconcile.
    let tmp1 = TempDirGuard::new("w3c6-unreadable");
    let canon1 = crate::mcp_server::writes::canonical_project(tmp1.path()).expect("canon");
    let ch1 = canon1
        .join(crate::commands::fs::KNOWLEDGE_DIR)
        .join("chapters");
    std::fs::create_dir_all(&ch1).expect("mkdir ch1");
    let unreadable = ch1.join("unreadable.md");
    std::fs::write(&unreadable, b"secret").expect("write unreadable");
    let audit_dir1 = canon1.join(".novel").join("audit");
    std::fs::create_dir_all(&audit_dir1).expect("mkdir audit1");
    let intent = serde_json::json!({
        "ts": "2026-01-01T00:00:01Z",
        "source": "external_agent",
        "tool": "chapter.write_direct",
        "kind": "direct_write_intent",
        "path": unreadable.to_string_lossy(),
        "before_hash": "absent",
        "after_hash": crate::mcp_server::writes::sha256_hex(b"secret"),
        "snapshot_ref": "snap_1_unreadable"
    });
    std::fs::write(
        audit_dir1.join("external-writes.jsonl"),
        format!("{intent}\n"),
    )
    .expect("write intent");
    let file_mode = std::fs::metadata(&unreadable)
        .expect("meta")
        .permissions()
        .mode();
    let _g1 = RestoreMode(unreadable.clone(), file_mode);
    std::fs::set_permissions(&unreadable, std::fs::Permissions::from_mode(0o000))
        .expect("chmod 000");
    if std::fs::read(&unreadable).is_err() {
        let writes = read_direct_writes(&canon1).expect("read_direct_writes ok");
        assert!(writes.is_empty());
    }

    // L406: read-only QM without chapters dir blocks create_dir_all(parent).
    let tmp2 = TempDirGuard::new("w3c6-ro-qm");
    let canon2 = crate::mcp_server::writes::canonical_project(tmp2.path()).expect("canon");
    let qm2 = canon2.join(crate::commands::fs::KNOWLEDGE_DIR);
    std::fs::create_dir_all(&qm2).expect("mkdir qm2");
    let qm2_mode = std::fs::metadata(&qm2).expect("meta").permissions().mode();
    let _g2 = RestoreMode(qm2.clone(), qm2_mode);
    std::fs::set_permissions(&qm2, std::fs::Permissions::from_mode(0o555)).expect("chmod 555");
    let probe2 = qm2.join("probe-dir");
    if std::fs::create_dir(&probe2).is_err() {
        let root2 = canon2.to_string_lossy().to_string();
        assert!(direct_write(&root2, "chapter.write_direct", "QM/chapters/ch.md", "hi").is_err());
    } else {
        let _ = std::fs::remove_dir(&probe2);
    }

    // L425: read-only QM/chapters blocks write_atomic_physical_bytes.
    let tmp3 = TempDirGuard::new("w3c6-ro-ch");
    let canon3 = crate::mcp_server::writes::canonical_project(tmp3.path()).expect("canon");
    let ch3 = canon3
        .join(crate::commands::fs::KNOWLEDGE_DIR)
        .join("chapters");
    std::fs::create_dir_all(&ch3).expect("mkdir ch3");
    let ch3_mode = std::fs::metadata(&ch3).expect("meta").permissions().mode();
    let _g3 = RestoreMode(ch3.clone(), ch3_mode);
    std::fs::set_permissions(&ch3, std::fs::Permissions::from_mode(0o555)).expect("chmod 555");
    let probe3 = ch3.join("probe.tmp");
    if std::fs::write(&probe3, b"p").is_err() {
        let root3 = canon3.to_string_lossy().to_string();
        assert!(direct_write(&root3, "chapter.write_direct", "QM/chapters/ch.md", "hi").is_err());
    } else {
        let _ = std::fs::remove_file(&probe3);
    }
}

#[cfg(unix)]
#[test]
fn w3c7_unix_open_audit_log_fails_when_novel_dir_is_readonly() {
    use std::os::unix::fs::PermissionsExt;

    struct RestoreMode(PathBuf, u32);
    impl Drop for RestoreMode {
        fn drop(&mut self) {
            let _ = std::fs::set_permissions(&self.0, std::fs::Permissions::from_mode(self.1));
        }
    }

    let tmp = TempDirGuard::new("w3c7-ro-novel");
    let canon = crate::mcp_server::writes::canonical_project(tmp.path()).expect("canon");
    let novel = canon.join(".novel");
    std::fs::create_dir_all(&novel).expect("mkdir .novel");
    let orig_mode = std::fs::metadata(&novel)
        .expect("meta")
        .permissions()
        .mode();
    let guard = RestoreMode(novel.clone(), orig_mode);
    std::fs::set_permissions(&novel, std::fs::Permissions::from_mode(0o555)).expect("chmod 555");
    let probe = novel.join("probe-audit");
    if std::fs::create_dir(&probe).is_err() {
        // L48: external_audit_path passes (0o555 allows traversal), create_dir_all(audit_dir) fails.
        assert!(open_audit_log(&canon).is_err());
    } else {
        let _ = std::fs::remove_dir(&probe);
    }
    drop(guard);
}

#[test]
fn w3c9_reconcile_dangling_intent_dir_target_skips_file_hash_err() {
    let tmp = TempDirGuard::new("w3c9-dir-intent");
    let canon = crate::mcp_server::writes::canonical_project(tmp.path()).expect("canon");
    let ch = canon
        .join(crate::commands::fs::KNOWLEDGE_DIR)
        .join("chapters");
    let dir_target = ch.join("as-dir.md");
    std::fs::create_dir_all(&dir_target).expect("mkdir target as dir");
    let audit_dir = canon.join(".novel").join("audit");
    std::fs::create_dir_all(&audit_dir).expect("mkdir audit");
    let intent = serde_json::json!({
        "ts": "2026-01-01T00:00:01Z",
        "source": "external_agent",
        "tool": "chapter.write_direct",
        "kind": "direct_write_intent",
        "path": dir_target.to_string_lossy(),
        "before_hash": "absent",
        "after_hash": "a".repeat(64),
        "snapshot_ref": "snap_w3c9_dir_intent"
    });
    std::fs::write(
        audit_dir.join("external-writes.jsonl"),
        format!("{intent}\n"),
    )
    .expect("write intent");
    // Reading a directory via file_hash returns Err -> .ok()? returns None (L210).
    let writes = read_direct_writes(&canon).expect("read_direct_writes ok");
    assert!(writes.is_empty());
}

#[test]
fn w3c10_direct_write_prune_failure_reports_warning_error() {
    let tmp = TempDirGuard::new("w3c10-prune-err");
    let canon = crate::mcp_server::writes::canonical_project(tmp.path()).expect("canon");
    let root = canon.to_string_lossy().to_string();
    let snap_dir = canon.join(".novel").join("snapshots");
    std::fs::create_dir_all(snap_dir.join("snap_old.snap")).expect("mkdir snap_old.snap");
    std::fs::write(snap_dir.join("snap_old.meta.json"), r#"{"ts_ms":1}"#)
        .expect("write snap_old.meta.json");

    let err = direct_write(&root, "chapter.write_direct", "QM/chapters/ch.md", "hello")
        .expect_err("prune_snapshots must fail when old .snap path is a directory");
    assert!(
        err.message.contains("快照裁剪失败"),
        "unexpected error: {}",
        err.message
    );
}

#[test]
fn w3c10_direct_write_readback_hash_error_and_mismatch() {
    let tmp = TempDirGuard::new("w3c10-readback");
    let canon = crate::mcp_server::writes::canonical_project(tmp.path()).expect("canon");
    let root = canon.to_string_lossy().to_string();

    let io_err = direct_write_with_audit_and_readback_inner(
        &root,
        "chapter.write_direct",
        "QM/chapters/rb_err.md",
        "body-1",
        &append_audit_line,
        &|_| Err("readback io boom".to_string()),
    )
    .expect_err("readback Err must fail");
    assert!(
        io_err.message.contains("无法回读校验"),
        "unexpected error: {}",
        io_err.message
    );

    let mismatch_hash = "0".repeat(64);
    let mismatch_err = direct_write_with_audit_and_readback_inner(
        &root,
        "chapter.write_direct",
        "QM/chapters/rb_mismatch.md",
        "body-2",
        &append_audit_line,
        &|_| Ok(Some(mismatch_hash.clone())),
    )
    .expect_err("readback mismatch must fail");
    assert!(
        mismatch_err.message.contains("回读冲突"),
        "unexpected error: {}",
        mismatch_err.message
    );
}

#[test]
fn w3c10_undo_direct_writes_audit_append_failures() {
    use std::sync::atomic::{AtomicUsize, Ordering};

    let tmp = TempDirGuard::new("w3c10-undo-audit");
    let canon = crate::mcp_server::writes::canonical_project(tmp.path()).expect("canon");
    let root = canon.to_string_lossy().to_string();
    direct_write(&root, "chapter.write_direct", "QM/chapters/u.md", "v1")
        .expect("seed direct write");

    // 1st audit append (undo_intent) fails before restoring file.
    let err_intent = undo_direct_writes_with_audit(&root, 1, |_, _| Err("intent fail".to_string()))
        .expect_err("undo intent audit failure must propagate");
    assert!(
        err_intent.message.contains("回滚意图未能同步到审计"),
        "unexpected error: {}",
        err_intent.message
    );

    // 1st audit append succeeds (undo_intent), 2nd (undo commit) fails after restoring file.
    let calls = AtomicUsize::new(0);
    let err_commit = undo_direct_writes_with_audit(&root, 1, |file, rec| {
        if calls.fetch_add(1, Ordering::SeqCst) == 0 {
            append_audit_line(file, rec)
        } else {
            Err("commit fail".to_string())
        }
    })
    .expect_err("undo commit audit failure must propagate");
    assert!(
        err_commit.message.contains("已还原但审计落盘失败"),
        "unexpected error: {}",
        err_commit.message
    );
}
