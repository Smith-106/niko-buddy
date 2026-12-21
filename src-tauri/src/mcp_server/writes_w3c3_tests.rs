// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use super::*;

struct TempDirGuard(PathBuf);

impl TempDirGuard {
    fn new(tag: &str) -> Self {
        let dir = std::env::temp_dir().join(format!(
            "nb-writes-w3c3-{tag}-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4().simple()
        ));
        fs::create_dir_all(&dir).expect("mkdir");
        Self(dir)
    }

    fn path(&self) -> &Path {
        &self.0
    }
}

impl Drop for TempDirGuard {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

#[test]
fn w3c3_snapshot_operations_reject_missing_or_file_project() {
    let tmp = TempDirGuard::new("bad-proj");
    let missing = tmp.path().join("does-not-exist");
    let file_proj = tmp.path().join("not-a-dir");
    fs::write(&file_proj, b"plain").expect("write file");
    let fake_hash = sha256_hex(b"x");

    for bad in [missing.as_path(), file_proj.as_path()] {
        let target = bad.join(KNOWLEDGE_DIR).join("chapters").join("ch01.md");
        assert!(create_snapshot(bad, &target).is_err());
        assert!(restore_snapshot(bad, "snap_1_abc", &target, &fake_hash, &fake_hash).is_err());
        assert!(list_snapshots(bad).is_err());
        assert!(prune_snapshots(bad, now_ms()).is_err());
        assert!(external_audit_path(bad).is_err());
    }
}

#[test]
fn w3c3_non_dir_snapshots_state_path_and_direct_child_guards() {
    let tmp = TempDirGuard::new("state-path");
    let root = canonical_project(tmp.path()).expect("canon");
    let chapters = root.join(KNOWLEDGE_DIR).join("chapters");
    fs::create_dir_all(&chapters).expect("mkdir chapters");
    let target = chapters.join("ch01.md");
    fs::write(&target, b"hello").expect("write chapter");

    // `.novel/snapshots` as a regular file blocks create/list/prune
    let novel_dir = root.join(".novel");
    fs::create_dir_all(&novel_dir).expect("mkdir .novel");
    let snap_file = novel_dir.join("snapshots");
    fs::write(&snap_file, b"not-a-dir").expect("write snapshots file");
    assert!(create_snapshot(&root, &target).is_err());
    assert!(list_snapshots(&root).is_err());
    assert!(prune_snapshots(&root, now_ms()).is_err());
    fs::remove_file(&snap_file).expect("rm snapshots file");

    fs::create_dir_all(&snap_file).expect("mkdir snapshots");
    let dir_meta = snap_file.join("snap_123_abc.meta.json");
    fs::create_dir_all(&dir_meta).expect("mkdir fake meta dir");
    assert!(verify_direct_snapshot_child(&dir_meta).is_err());
    assert!(list_snapshots(&root).is_err());
    fs::remove_dir_all(&dir_meta).expect("rm fake meta dir");

    let missing_meta = snap_file.join("snap_999_missing.meta.json");
    assert!(
        read_snapshot_entry_from_meta("snap_999_missing", &missing_meta)
            .expect("missing returns Ok(None)")
            .is_none()
    );
}

#[test]
fn w3c3_restore_absent_deletes_and_prune_removes_expired_entry() {
    let tmp = TempDirGuard::new("restore-prune");
    let root = canonical_project(tmp.path()).expect("canon");
    let chapters = root.join(KNOWLEDGE_DIR).join("chapters");
    fs::create_dir_all(&chapters).expect("mkdir chapters");

    // Snapshot absent file, write it, restore -> deletes target cleanly
    let created = chapters.join("new.md");
    let snap_absent = create_snapshot(&root, &created).expect("snap absent");
    assert!(!snap_absent.existed);
    let new_bytes = b"created-content";
    fs::write(&created, new_bytes).expect("write new file");
    let restored = restore_snapshot(
        &root,
        &snap_absent.id,
        &created,
        "absent",
        &sha256_hex(new_bytes),
    )
    .expect("restore absent deletes file");
    assert!(!restored.existed);
    assert!(!created.exists());

    // Create 2 snapshots: mark older one expired, prune removes older and keeps newer
    let existing = chapters.join("old.md");
    fs::write(&existing, b"v1").expect("write v1");
    let snap_old = create_snapshot(&root, &existing).expect("snap old");
    let snap_new = create_snapshot(&root, &existing).expect("snap new");
    let now = now_ms();
    let old_ts = now.saturating_sub((MAX_AGE_SECS + 60) * 1000);
    let snap_dir = snapshots_dir(&root);
    let old_meta = meta_path(&snap_dir, &snap_old.id);
    let meta_json = serde_json::json!({
        "id": snap_old.id,
        "target": existing.to_string_lossy(),
        "existed": true,
        "hash": snap_old.hash,
        "ts_ms": old_ts,
        "ts": chrono::Utc::now().to_rfc3339(),
    });
    fs::write(&old_meta, serde_json::to_string_pretty(&meta_json).unwrap()).expect("rewrite meta");

    let removed = prune_snapshots(&root, now).expect("prune expired");
    assert_eq!(removed, vec![snap_old.id]);
    assert!(meta_path(&snap_dir, &snap_new.id).exists());
}

#[cfg(unix)]
#[test]
fn w3c3_unix_rebase_symlink_redirect_and_non_utf8_entry() {
    use std::ffi::OsString;
    use std::os::unix::ffi::OsStringExt;
    use std::os::unix::fs::PermissionsExt;

    let tmp = TempDirGuard::new("unix");
    let proj_dir = tmp.path().join("proj");
    fs::create_dir_all(&proj_dir).expect("mkdir proj");
    let root = canonical_project(&proj_dir).expect("canon");

    // Parent symlink whose child `proj` itself is not a symlink triggers rebase -> root.join(rel)
    let sym_parent = tmp.path().join("sym-parent");
    std::os::unix::fs::symlink(tmp.path(), &sym_parent).expect("symlink parent");
    let aliased = sym_parent
        .join("proj")
        .join("QM")
        .join("chapters")
        .join("ch01.md");
    assert_eq!(
        rebase_onto_canonical_root(&root, &aliased),
        root.join("QM").join("chapters").join("ch01.md")
    );

    // Symlinked `.novel/snapshots` rejected by anchored_state_path
    let outside = tmp.path().join("outside-snaps");
    fs::create_dir_all(&outside).expect("mkdir outside");
    let novel_dir = root.join(".novel");
    fs::create_dir_all(&novel_dir).expect("mkdir .novel");
    let snap_link = novel_dir.join("snapshots");
    std::os::unix::fs::symlink(&outside, &snap_link).expect("symlink snapshots");
    assert!(anchored_state_path(&root, &snap_link).is_err());
    assert!(list_snapshots(&root).is_err());
    fs::remove_file(&snap_link).expect("rm symlink");

    // Non-UTF-8 entry in `.novel/snapshots` is skipped cleanly by count_snapshot_meta_files
    fs::create_dir_all(&snap_link).expect("mkdir snapshots");
    let bad_name = OsString::from_vec(vec![0xff, 0xfe, b'.', b'x']);
    fs::write(snap_link.join(bad_name), b"x").expect("write non-utf8");
    assert_eq!(
        count_snapshot_meta_files(&snap_link).expect("count ok"),
        Some(0)
    );

    // Unreadable target fails create_snapshot (only assert when OS enforces chmod 0o000, i.e., non-root)
    let chapters = root.join(KNOWLEDGE_DIR).join("chapters");
    fs::create_dir_all(&chapters).expect("mkdir chapters");
    let secret = chapters.join("unreadable.md");
    fs::write(&secret, b"secret").expect("write secret");
    let mut perms = fs::metadata(&secret).expect("meta").permissions();
    perms.set_mode(0o000);
    fs::set_permissions(&secret, perms).expect("chmod 000");
    if fs::read(&secret).is_err() {
        assert!(create_snapshot(&root, &secret).is_err());
    }
    let mut restore_perms = fs::metadata(&secret).expect("meta").permissions();
    restore_perms.set_mode(0o644);
    let _ = fs::set_permissions(&secret, restore_perms);
}
