// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use super::*;

struct TempDirGuard(PathBuf);

impl TempDirGuard {
    fn new(tag: &str) -> Self {
        let dir = std::env::temp_dir().join(format!(
            "nb-gate-policy-w3c2-{tag}-{}-{}",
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
fn w3c2_symlink_chain_and_cached_scope_edge_cases() {
    let tmp = TempDirGuard::new("chain");
    let plain = tmp.path().join("plain-file");
    std::fs::write(&plain, b"x").unwrap();

    // ParentDir rejected in both assert_no_symlink_chain and scope helpers
    assert!(assert_no_symlink_chain(Path::new("a/../b")).is_err());
    assert!(assert_no_symlink_or_reparse_in_scope(Path::new("a/../b"), None).is_err());
    assert!(assert_no_symlink_or_reparse_in_scope_cached(Path::new("a/../b"), None).is_err());

    // NotADirectory under regular file is treated as non-existent tail without error
    assert!(assert_no_symlink_chain(&plain.join("nested").join("child")).is_ok());

    // ActiveRootCache with canon_resolved = false exercises fallback canonicalize branch
    let cache = ActiveRootCache {
        raw: Arc::new(tmp.path().to_path_buf()),
        stripped_canon: Arc::new(tmp.path().to_path_buf()),
        canon_resolved: false,
    };
    assert!(assert_no_symlink_or_reparse_in_scope_cached(
        &tmp.path().join("future").join("file.md"),
        Some(&cache),
    )
    .is_ok());

    #[cfg(unix)]
    {
        let link = tmp.path().join("sym-root");
        std::os::unix::fs::symlink(tmp.path(), &link).unwrap();
        assert!(assert_no_symlink_chain(&link).is_err());
        assert!(assert_no_symlink_or_reparse_in_scope(&link.join("child"), Some(&link)).is_err());
    }
}

#[test]
fn w3c2_write_audit_payload_sync_errors_and_auto_flush() {
    let tmp = TempDirGuard::new("audit");

    // Empty payload is a no-op
    write_audit_payload_sync(tmp.path(), "");

    // audit_dir blocked by a regular file at `.novel`
    let blocked_root = tmp.path().join("blocked-dir");
    std::fs::create_dir_all(&blocked_root).unwrap();
    std::fs::write(blocked_root.join(".novel"), b"file").unwrap();
    write_audit_payload_sync(&blocked_root, "{\"ok\":true}\n");

    // audit_file replaced by a directory
    let dir_file_root = tmp.path().join("dir-as-file");
    let audit_file = join_rel(&dir_file_root, GATE_AUDIT_FILE);
    std::fs::create_dir_all(&audit_file).unwrap();
    write_audit_payload_sync(&dir_file_root, "{\"ok\":true}\n");

    // append_audit_batch_with_auto_flush: empty recs & auto_flush_async=true
    let good_root = tmp.path().join("good");
    std::fs::create_dir_all(&good_root).unwrap();
    append_audit_batch_with_auto_flush(Some(&good_root), &[], true);
    let rec = GateAuditRecord {
        ts: now_ms(),
        op: "readFile".to_string(),
        target: "notes/a.md".to_string(),
        class: RebuildClass::Rebuildable,
        hit_criteria: vec![],
        decision: Decision::Allowed,
        actor: GateActor::Agent,
    };
    append_audit_batch_with_auto_flush(Some(&good_root), &[rec], true);
    let written = std::fs::read_to_string(join_rel(&good_root, GATE_AUDIT_FILE)).unwrap();
    assert!(written.contains("notes/a.md"));
}

#[cfg(windows)]
#[test]
fn w3c2_strip_windows_root_prefix_boundaries() {
    assert_eq!(
        strip_windows_root_prefix(Path::new(r"C:\proj"), r"C:\"),
        None
    );
    assert_eq!(strip_windows_root_prefix(Path::new(r"\\?\"), r"C:\a"), None);
    assert_eq!(
        strip_windows_root_prefix(Path::new(r"C:\proj"), r"C:\proj"),
        Some(String::new())
    );
    assert_eq!(
        strip_windows_root_prefix(Path::new(r"C:\proj"), r"C:\proj\notes\a.md"),
        Some("notes/a.md".to_string())
    );
}

#[test]
fn w3c4_segment_guards_classification_decision_matrix_and_batch_drain() {
    // Windows reserved device names & validate_safe_single_segment arms.
    for reserved in ["CON", "con.txt", "PRN", "aux.md", "NUL", "COM1", "lpt9.zip"] {
        assert!(is_windows_reserved_device_name(reserved), "{reserved}");
        assert!(validate_safe_single_segment(reserved, "id").is_err());
    }
    assert!(!is_windows_reserved_device_name("COM0"));
    assert!(!is_windows_reserved_device_name("notes.md"));
    for bad in [
        "", "   ", " lead", "trail ", ".", "..", "a/b", "a\\b", "a\0b", "a<b", "end.",
    ] {
        assert!(validate_safe_single_segment(bad, "id").is_err(), "{bad:?}");
    }
    assert_eq!(
        validate_safe_single_segment("snap-1", "id").unwrap(),
        "snap-1"
    );

    // classify_rebuild_class all branches.
    assert_eq!(
        classify_rebuild_class(".novel/audit/gate.jsonl"),
        RebuildClass::Irreversible
    );
    assert_eq!(
        classify_rebuild_class(".novel/snapshots/s1/status.json"),
        RebuildClass::Irreversible
    );
    assert_eq!(
        classify_rebuild_class("a/../b.md"),
        RebuildClass::Irreversible
    );
    assert_eq!(classify_rebuild_class(".novel"), RebuildClass::Irreversible);
    assert_eq!(
        classify_rebuild_class(".niko-buddy/cache/idx.bin"),
        RebuildClass::DerivedRebuildable
    );
    assert_eq!(
        classify_rebuild_class("backups/x.zip"),
        RebuildClass::DerivedRebuildable
    );
    assert_eq!(
        classify_rebuild_class("book/ch1.md"),
        RebuildClass::Irreversible
    );

    // effective_decision matrix.
    assert_eq!(
        effective_decision(
            "deleteFile",
            ".novel/status.json",
            RebuildClass::Irreversible,
            GateActor::User
        )
        .0,
        Decision::Denied
    );
    assert_eq!(
        effective_decision(
            "writeFile",
            ".novel/status.json",
            RebuildClass::Irreversible,
            GateActor::Agent
        )
        .0,
        Decision::RequireConfirm
    );
    assert_eq!(
        effective_decision(
            "writeFile",
            ".novel/status.json",
            RebuildClass::Irreversible,
            GateActor::User
        )
        .0,
        Decision::Allowed
    );
    assert_eq!(
        effective_decision(
            "writeFile",
            ".novel/audit/x.jsonl",
            RebuildClass::Irreversible,
            GateActor::Agent
        )
        .0,
        Decision::Denied
    );
    assert_eq!(
        effective_decision(
            "writeFile",
            ".novel/audit/x.jsonl",
            RebuildClass::Irreversible,
            GateActor::User
        )
        .0,
        Decision::Allowed
    );
    assert_eq!(
        effective_decision(
            "deleteFile",
            "book/ch1.md",
            RebuildClass::Irreversible,
            GateActor::Cli
        )
        .0,
        Decision::Allowed
    );
    assert_eq!(
        effective_decision(
            "deleteFile",
            ".niko-buddy/cache/a",
            RebuildClass::Rebuildable,
            GateActor::Agent
        )
        .0,
        Decision::Allowed
    );
    assert_eq!(
        effective_decision(
            "deleteFile",
            ".niko-buddy/cache/a",
            RebuildClass::DerivedRebuildable,
            GateActor::Agent
        )
        .0,
        Decision::Allowed
    );
    assert_eq!(
        effective_decision(
            "deleteFile",
            "book/ch1.md",
            RebuildClass::Irreversible,
            GateActor::Agent
        )
        .0,
        Decision::RequireConfirm
    );

    // hit_criteria (all 4 criteria) & empty folded fingerprint & same_canonical_root.
    let hits = hit_criteria("runCommand", "QM/raw/notes.md", GateActor::Cli);
    assert!(hits.contains(&"protected_prefix".to_string()));
    assert!(hits.contains(&"external_side_effect".to_string()));
    let rebuild_hits = hit_criteria("deleteFile", ".niko-buddy/cache/a", GateActor::Agent);
    assert!(rebuild_hits.contains(&"destructive_op".to_string()));
    assert!(rebuild_hits.contains(&"rebuildable".to_string()));
    assert_eq!(fingerprint("readFile", "./."), "readfile|.");
    assert!(same_canonical_root(Path::new("a"), Path::new("a")));
    assert!(!same_canonical_root(Path::new("a"), Path::new("b")));

    // drain_and_write_audit_batch hitting AUDIT_WRITER_MAX_BATCH (64).
    let tmp = TempDirGuard::new("batch-drain");
    let (tx, rx) = mpsc::channel();
    for i in 0..65 {
        tx.send(AuditWriterCmd::Append {
            root: tmp.path().to_path_buf(),
            payload: format!("{{\"i\":{i}}}\n"),
        })
        .expect("send");
    }
    let waiters = drain_and_write_audit_batch(&rx, tmp.path().to_path_buf(), "{\"i\":-1}\n".into());
    assert!(waiters.is_empty());
    let written = std::fs::read_to_string(join_rel(tmp.path(), GATE_AUDIT_FILE)).expect("read");
    assert_eq!(written.lines().count(), AUDIT_WRITER_MAX_BATCH);
}

#[cfg(unix)]
#[test]
fn w3c4_unix_unreadable_inspect_errors_in_symlink_helpers() {
    use std::os::unix::fs::PermissionsExt;

    struct PermRestore(Vec<(PathBuf, u32)>);
    impl Drop for PermRestore {
        fn drop(&mut self) {
            for (path, mode) in self.0.drain(..).rev() {
                let _ = std::fs::set_permissions(&path, std::fs::Permissions::from_mode(mode));
            }
        }
    }

    let tmp = TempDirGuard::new("unix-perm");
    let locked = tmp.path().join("locked");
    let inner = locked.join("inner");
    std::fs::create_dir_all(&inner).expect("mkdir inner");
    let child = inner.join("a.md");
    std::fs::write(&child, b"x").expect("write child");
    let _restore = PermRestore(vec![(locked.clone(), 0o755)]);
    std::fs::set_permissions(&locked, std::fs::Permissions::from_mode(0o000)).expect("chmod 000");
    if std::fs::metadata(&child).is_err() {
        assert!(assert_no_symlink_chain(&child).is_err());
        assert!(assert_no_symlink_in_ancestors(&inner, &child).is_err());
        assert!(assert_no_symlink_in_ancestors(tmp.path(), &child).is_err());
    }
}
