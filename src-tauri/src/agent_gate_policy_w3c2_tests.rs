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
