// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use super::*;

struct TempDirGuard(PathBuf);

impl TempDirGuard {
    fn new(tag: &str) -> Self {
        let dir = std::env::temp_dir().join(format!(
            "nb-writes-w3c2-{tag}-{}-{}",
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
fn w3c2_ancestor_regular_file_rebase_and_collision_errors() {
    let tmp = TempDirGuard::new("anc");
    let root = canonical_project(tmp.path()).unwrap();
    let plain = root.join("plain.txt");
    fs::write(&plain, b"abc").unwrap();

    // Missing child under a regular file -> non-dir ancestor error
    assert!(resolve_existing_ancestor(&plain.join("child")).is_err());

    // Directory passed to require_regular_file_if_present -> Err
    let sub = root.join("subdir");
    fs::create_dir_all(&sub).unwrap();
    assert!(require_regular_file_if_present(&sub).is_err());

    // Relative path or already-under-root path returns unchanged from rebase
    let rel = Path::new("QM/chapters/ch01.md");
    assert_eq!(rebase_onto_canonical_root(&root, rel), rel);
    let inside = root.join("QM").join("chapters").join("ch01.md");
    assert_eq!(rebase_onto_canonical_root(&root, &inside), inside);

    // write_new_snapshot_file create_new collision
    let snap_file = root.join("exists.snap");
    write_new_snapshot_file(&snap_file, b"first").unwrap();
    assert!(write_new_snapshot_file(&snap_file, b"second").is_err());

    #[cfg(unix)]
    {
        let link = root.join("link-file");
        std::os::unix::fs::symlink(&plain, &link).unwrap();
        assert!(require_regular_file_if_present(&link).is_err());
        assert!(resolve_existing_ancestor(&link).is_err());

        let sym_root = tmp.path().join("sym-root");
        std::os::unix::fs::symlink(&root, &sym_root).unwrap();
        let via_sym = sym_root.join("QM/chapters/ch01.md");
        // Non-system symlink ancestor must NOT be silently rebased.
        assert_eq!(rebase_onto_canonical_root(&root, &via_sym), via_sym);
    }
}

#[test]
fn w3c2_restore_snapshot_validation_and_prune_edges() {
    let tmp = TempDirGuard::new("restore");
    let root = canonical_project(tmp.path()).unwrap();
    let missing_snap_dir = root.join(".novel").join("snapshots");
    assert_eq!(count_snapshot_meta_files(&missing_snap_dir).unwrap(), None);
    assert!(list_snapshot_entries_with_validity(&missing_snap_dir)
        .unwrap()
        .is_empty());

    let chapters = root.join(KNOWLEDGE_DIR).join("chapters");
    fs::create_dir_all(&chapters).unwrap();
    let target_a = chapters.join("ch01.md");
    let target_b = chapters.join("ch02.md");
    fs::write(&target_a, b"before-a").unwrap();
    fs::write(&target_b, b"before-b").unwrap();

    let snap_a = create_snapshot(&root, &target_a).unwrap();
    let after_a = b"after-a";
    fs::write(&target_a, after_a).unwrap();
    let after_hash = sha256_hex(after_a);

    // Invalid sha256 rejected
    assert!(restore_snapshot(&root, &snap_a.id, &target_a, "bad-hash", &after_hash).is_err());
    assert!(restore_snapshot(&root, &snap_a.id, &target_a, &snap_a.hash, "bad-hash").is_err());

    // Target mismatch rejected
    assert!(restore_snapshot(&root, &snap_a.id, &target_b, &snap_a.hash, &after_hash).is_err());

    // Conflict hash mismatch rejected (current content != expected_written_hash)
    let wrong_written = sha256_hex(b"something-else");
    assert!(restore_snapshot(&root, &snap_a.id, &target_a, &snap_a.hash, &wrong_written).is_err());

    // Fresh snapshot preserved & latest valid rank-0 preserved even if old
    let now = now_ms();
    let removed = prune_snapshots(&root, now).unwrap();
    assert!(removed.is_empty());

    let future = now + (MAX_AGE_SECS + 3600) * 1000;
    let removed_future = prune_snapshots(&root, future).unwrap();
    assert!(
        removed_future.is_empty(),
        "single latest snapshot (rank 0) must never be pruned"
    );
}
