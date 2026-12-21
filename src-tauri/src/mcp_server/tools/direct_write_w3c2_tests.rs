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

#[test]
fn w3c4_direct_write_open_audit_snapshot_reconcile_and_undo_alias_skip() {
    // 1) `.novel` as regular file triggers open_audit_log create_dir_all error (L48 & L389).
    let tmp1 = TempDirGuard::new("w3c4-novel-file");
    let root1 = tmp1.path().to_string_lossy().to_string();
    std::fs::write(tmp1.path().join(".novel"), b"not-a-dir").expect("write .novel");
    assert!(open_audit_log(tmp1.path()).is_err());
    assert!(direct_write_with_audit_inner(
        &root1,
        "chapter.write",
        "QM/chapters/ch01.md",
        "hi",
        &|_, _| Ok(()),
    )
    .is_err());

    // 2) `external-writes.jsonl` as dir triggers open_audit_log open error (L60).
    let tmp2 = TempDirGuard::new("w3c4-audit-dir");
    let audit_dir2 = tmp2.path().join(".novel").join("audit");
    std::fs::create_dir_all(audit_dir2.join("external-writes.jsonl")).expect("mkdir audit file");
    assert!(open_audit_log(tmp2.path()).is_err());

    // 3) `.novel/snapshots` as regular file triggers create_snapshot failure (L393).
    let tmp3 = TempDirGuard::new("w3c4-snap-file");
    let root3 = tmp3.path().to_string_lossy().to_string();
    std::fs::create_dir_all(tmp3.path().join(".novel")).expect("mkdir .novel");
    std::fs::write(tmp3.path().join(".novel").join("snapshots"), b"x").expect("write snap file");
    let chapters3 = tmp3
        .path()
        .join(crate::commands::fs::KNOWLEDGE_DIR)
        .join("chapters");
    std::fs::create_dir_all(&chapters3).expect("mkdir chapters");
    assert!(direct_write_with_audit_inner(
        &root3,
        "chapter.write",
        "QM/chapters/ch01.md",
        "hi",
        &|_, _| Ok(()),
    )
    .is_err());

    // 4) Reconcile with committed outside-truth direct_write (L249) + undo alias skip (L670).
    let tmp4 = TempDirGuard::new("w3c4-undo-skip");
    let root4 = tmp4.path().to_string_lossy().to_string();
    let canon4 = crate::mcp_server::writes::canonical_project(tmp4.path()).expect("canon");
    let chapters4 = canon4
        .join(crate::commands::fs::KNOWLEDGE_DIR)
        .join("chapters");
    std::fs::create_dir_all(&chapters4).expect("mkdir chapters");
    let ch_path = chapters4.join("ch_alias.md");
    let fake_hash = "1".repeat(64);
    let audit_dir4 = canon4.join(".novel").join("audit");
    std::fs::create_dir_all(&audit_dir4).expect("mkdir audit");
    let lines = [
        serde_json::json!({
            "ts": "2026-01-01T00:00:00Z",
            "source": "external_agent",
            "tool": "chapter.write",
            "kind": "direct_write",
            "path": canon4.join("notes/outside.md").to_string_lossy(),
            "before_hash": "absent",
            "after_hash": fake_hash,
            "snapshot_ref": "snap_1_out"
        }),
        serde_json::json!({
            "ts": "2026-01-01T00:00:01Z",
            "source": "external_agent",
            "tool": "chapter.write",
            "kind": "direct_write_intent",
            "path": ch_path.to_string_lossy(),
            "before_hash": "absent",
            "after_hash": fake_hash,
            "snapshot_ref": "snap_2_dangling"
        }),
        serde_json::json!({
            "ts": "2026-01-01T00:00:02Z",
            "source": "external_agent",
            "tool": "chapter.write",
            "kind": "direct_write",
            "path": ch_path.to_string_lossy(),
            "before_hash": "absent",
            "after_hash": fake_hash,
            "snapshot_ref": "snap_3_older"
        }),
        serde_json::json!({
            "ts": "2026-01-01T00:00:03Z",
            "source": "external_agent",
            "tool": "chapter.write",
            "kind": "direct_write",
            "path": format!("{}/./ch_alias.md", chapters4.display()),
            "before_hash": "absent",
            "after_hash": fake_hash,
            "snapshot_ref": "snap_4_newer"
        }),
    ];
    let body = lines
        .iter()
        .map(serde_json::Value::to_string)
        .collect::<Vec<_>>()
        .join("\n");
    std::fs::write(
        audit_dir4.join("external-writes.jsonl"),
        format!("{body}\n"),
    )
    .expect("write audit");
    let err = undo_direct_writes(&root4, 3).expect_err("undo should fail and skip older alias");
    assert!(err.message.contains("回滚未全部成功"), "{}", err.message);
}

#[cfg(unix)]
#[test]
fn w3c4_unix_direct_write_permission_error_paths() {
    use std::os::unix::fs::PermissionsExt;

    struct RestoreMode(PathBuf, u32);
    impl Drop for RestoreMode {
        fn drop(&mut self) {
            let _ = std::fs::set_permissions(&self.0, std::fs::Permissions::from_mode(self.1));
        }
    }

    let tmp = TempDirGuard::new("w3c4-unix-perm");
    let canon = crate::mcp_server::writes::canonical_project(tmp.path()).expect("canon");
    let root = canon.to_string_lossy().to_string();
    let audit_dir = canon.join(".novel").join("audit");
    let chapters = canon
        .join(crate::commands::fs::KNOWLEDGE_DIR)
        .join("chapters");
    std::fs::create_dir_all(&audit_dir).expect("mkdir audit");
    std::fs::create_dir_all(&chapters).expect("mkdir chapters");

    // 1) Unreadable audit file (L294) and read-only audit file during undo (L640).
    let audit_file = audit_dir.join("external-writes.jsonl");
    let chapter = chapters.join("perm.md");
    std::fs::write(&chapter, b"text").expect("write chapter");
    let fake_hash = "2".repeat(64);
    let line = serde_json::json!({
        "ts": "2026-01-01T00:00:00Z",
        "source": "external_agent",
        "tool": "chapter.write",
        "kind": "direct_write",
        "path": chapter.to_string_lossy(),
        "before_hash": "absent",
        "after_hash": fake_hash,
        "snapshot_ref": "snap_1_perm"
    });
    std::fs::write(&audit_file, format!("{line}\n")).expect("write audit");
    let orig_audit_mode = std::fs::metadata(&audit_file).unwrap().permissions().mode();
    let _audit_guard = RestoreMode(audit_file.clone(), orig_audit_mode);

    std::fs::set_permissions(&audit_file, std::fs::Permissions::from_mode(0o000)).unwrap();
    if std::fs::read_to_string(&audit_file).is_err() {
        assert!(read_direct_writes(&canon).is_err());
    }
    std::fs::set_permissions(&audit_file, std::fs::Permissions::from_mode(0o444)).unwrap();
    if std::fs::OpenOptions::new()
        .append(true)
        .open(&audit_file)
        .is_err()
    {
        assert!(undo_direct_writes(&root, 1).is_err());
    }
    drop(_audit_guard);

    // 2) Unreadable chapter during dangling intent reconciliation (L210).
    let orig_ch_mode = std::fs::metadata(&chapter).unwrap().permissions().mode();
    let _ch_guard = RestoreMode(chapter.clone(), orig_ch_mode);
    std::fs::set_permissions(&chapter, std::fs::Permissions::from_mode(0o000)).unwrap();
    if std::fs::read(&chapter).is_err() {
        let mut state = HashMap::new();
        let id = UndoAuditIdentity {
            _kind: "direct_write_intent".to_string(),
            path: chapter.to_string_lossy().to_string(),
            snapshot_ref: "snap_1_intent".to_string(),
            before_hash: "absent".to_string(),
            after_hash: fake_hash,
        };
        assert!(check_intent_matches_expected_state(&canon, &id, &mut state).is_none());
    }
    drop(_ch_guard);

    // 3) Read-only chapters dir fails atomic write (L425).
    let orig_dir_mode = std::fs::metadata(&chapters).unwrap().permissions().mode();
    let _dir_guard = RestoreMode(chapters.clone(), orig_dir_mode);
    std::fs::set_permissions(&chapters, std::fs::Permissions::from_mode(0o555)).unwrap();
    let probe = chapters.join("probe.tmp");
    if std::fs::write(&probe, b"p").is_err() {
        assert!(direct_write_with_audit_inner(
            &root,
            "chapter.write",
            "QM/chapters/new.md",
            "body",
            &|_, _| Ok(()),
        )
        .is_err());
    } else {
        let _ = std::fs::remove_file(&probe);
    }
}
