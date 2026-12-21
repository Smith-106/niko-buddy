// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use super::*;

struct W3c6TempTree(PathBuf);

impl W3c6TempTree {
    fn new(tag: &str) -> Self {
        let p = std::env::temp_dir().join(format!(
            "nb-w3c6-archive-{tag}-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4().simple()
        ));
        fs::create_dir_all(&p).unwrap();
        Self(p)
    }

    fn write(&self, rel: &str, bytes: &[u8]) -> PathBuf {
        let p = self.0.join(rel);
        if let Some(parent) = p.parent() {
            fs::create_dir_all(parent).unwrap();
        }
        fs::write(&p, bytes).unwrap();
        p
    }
}

impl Drop for W3c6TempTree {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

#[test]
fn w3c6_pack_blocks_non_dir_root_and_dir_blocking_block_target() {
    let src = W3c6TempTree::new("src");
    let file = src.write("chapter.md", b"content-for-w3c6");
    let manifest = build_manifest(&src.0).unwrap();

    // Non-directory root hits pack_blocks enumerate_files error (L242).
    let dst1 = W3c6TempTree::new("dst1");
    assert!(pack_blocks(&file, &manifest, &dst1.0).is_err());

    // Directory occupying <dest>/blocks/<hash> hits write_file_synced error (L266).
    let dst2 = W3c6TempTree::new("dst2");
    let block_dir = dst2
        .0
        .join(ARCHIVE_BLOCKS_DIR)
        .join(&manifest.blocks[0].hash);
    fs::create_dir_all(&block_dir).unwrap();
    assert!(pack_blocks(&src.0, &manifest, &dst2.0).is_err());
}

#[cfg(unix)]
#[test]
fn w3c6_unix_archive_eisdir_walk_and_verify_blocks_dir_errors() {
    use std::os::unix::fs::PermissionsExt;

    struct RestoreMode(PathBuf, u32);
    impl Drop for RestoreMode {
        fn drop(&mut self) {
            let _ = fs::set_permissions(&self.0, fs::Permissions::from_mode(self.1));
        }
    }

    // 1) Reading a directory hits block_hash_of_file read() EISDIR (L93).
    let dir = W3c6TempTree::new("unix-dir");
    assert!(block_hash_of_file(&dir.0).is_err());

    // 2) Unreadable subdirectory hits WalkDir entry error in enumerate_files (L113).
    let walk_src = W3c6TempTree::new("unix-walk");
    let locked_sub = walk_src.0.join("locked");
    fs::create_dir_all(&locked_sub).unwrap();
    let mode_sub = fs::metadata(&locked_sub).unwrap().permissions().mode();
    let guard_sub = RestoreMode(locked_sub.clone(), mode_sub);
    fs::set_permissions(&locked_sub, fs::Permissions::from_mode(0o000)).unwrap();
    if fs::read_dir(&locked_sub).is_err() {
        assert!(build_manifest(&walk_src.0).is_err());
    }
    drop(guard_sub);

    // 3) Unreadable file hits build_manifest (L162) and pack_blocks source hash (L246).
    let src = W3c6TempTree::new("unix-file");
    let secret = src.write("secret.md", b"secret-data");
    let manifest = build_manifest(&src.0).unwrap();
    let dst = W3c6TempTree::new("unix-dst");
    let mode_f = fs::metadata(&secret).unwrap().permissions().mode();
    let guard_f = RestoreMode(secret.clone(), mode_f);
    fs::set_permissions(&secret, fs::Permissions::from_mode(0o000)).unwrap();
    if fs::read(&secret).is_err() {
        assert!(build_manifest(&src.0).is_err());
        assert!(pack_blocks(&src.0, &manifest, &dst.0).is_err());
    }
    drop(guard_f);

    // 4) Empty manifest + unreadable blocks dir hits verify_manifest read_dir error (L323).
    let empty_src = W3c6TempTree::new("unix-empty");
    let empty_manifest = build_manifest(&empty_src.0).unwrap();
    let verify_dst = W3c6TempTree::new("unix-verify-dir");
    let blocks_dir = verify_dst.0.join(ARCHIVE_BLOCKS_DIR);
    fs::create_dir_all(&blocks_dir).unwrap();
    let mode_b = fs::metadata(&blocks_dir).unwrap().permissions().mode();
    let guard_b = RestoreMode(blocks_dir.clone(), mode_b);
    fs::set_permissions(&blocks_dir, fs::Permissions::from_mode(0o000)).unwrap();
    if fs::read_dir(&blocks_dir).is_err() {
        assert!(verify_manifest(&verify_dst.0, &empty_manifest).is_err());
    }
    drop(guard_b);

    // 5) Empty manifest + unreadable file inside blocks dir hits verify_manifest block_hash_of_file (L329).
    let bad_blk = verify_dst.write(&format!("{ARCHIVE_BLOCKS_DIR}/extra-unreadable"), b"x");
    let mode_x = fs::metadata(&bad_blk).unwrap().permissions().mode();
    let guard_x = RestoreMode(bad_blk.clone(), mode_x);
    fs::set_permissions(&bad_blk, fs::Permissions::from_mode(0o000)).unwrap();
    if fs::read(&bad_blk).is_err() {
        assert!(verify_manifest(&verify_dst.0, &empty_manifest).is_err());
    }
    drop(guard_x);
}
