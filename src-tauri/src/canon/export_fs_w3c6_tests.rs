// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use super::*;

struct W3c6TempDir(PathBuf);

impl W3c6TempDir {
    fn new(tag: &str) -> Self {
        let p = std::env::temp_dir().join(format!(
            "nb-w3c6-export-fs-{tag}-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4().simple()
        ));
        fs::create_dir_all(&p).unwrap();
        Self(p)
    }

    fn path(&self) -> &Path {
        &self.0
    }
}

impl Drop for W3c6TempDir {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

#[test]
fn w3c6_read_entry_bytes_catches_spoofed_uncompressed_size() {
    let dir = W3c6TempDir::new("spoofed-zip");
    let zip_path = dir.path().join("spoofed.zip");
    {
        let f = fs::File::create(&zip_path).unwrap();
        let mut zw = ZipWriter::new(f);
        zw.start_file("bomb.txt", base_opts()).unwrap();
        // Highly compressible 200 bytes (Deflated stream emits 200 bytes regardless of header size).
        zw.write_all(&[b'A'; 200]).unwrap();
        zw.finish().unwrap();
    }

    // Rewrite uncompressed_size to 1 in both Local File Header (offset 22) and Central Directory (offset 24).
    let mut raw = fs::read(&zip_path).unwrap();
    let one = 1u32.to_le_bytes();
    let mut patched_lfh = false;
    let mut patched_cd = false;
    for i in 0..raw.len().saturating_sub(28) {
        if !patched_lfh && raw[i..i + 4] == [0x50, 0x4b, 0x03, 0x04] {
            raw[i + 22..i + 26].copy_from_slice(&one);
            patched_lfh = true;
        }
        if !patched_cd && raw[i..i + 4] == [0x50, 0x4b, 0x01, 0x02] {
            raw[i + 24..i + 28].copy_from_slice(&one);
            patched_cd = true;
        }
    }
    assert!(patched_lfh && patched_cd);
    fs::write(&zip_path, &raw).unwrap();

    // Case 1: actual_len > max_entry_bytes (L545).
    let mut archive1 = ZipArchive::new(fs::File::open(&zip_path).unwrap()).unwrap();
    let mut total1 = 0u64;
    let err1 = read_entry_bytes(&mut archive1, 0, None, 5, &mut total1, 100)
        .expect_err("spoofed entry must trip actual entry limit");
    assert!(
        err1.contains("实际解压体积超过单条目上限") || err1.contains("解压读取失败"),
        "{err1}"
    );

    // Case 2: actual_len > remaining_total (L550).
    let mut archive2 = ZipArchive::new(fs::File::open(&zip_path).unwrap()).unwrap();
    let mut total2 = 0u64;
    let err2 = read_entry_bytes(&mut archive2, 0, None, 100, &mut total2, 5)
        .expect_err("spoofed entry must trip actual total limit");
    assert!(
        err2.contains("累计实际解压体积超过总上限") || err2.contains("解压读取失败"),
        "{err2}"
    );
}

#[cfg(unix)]
#[test]
fn w3c6_unix_fifo_probe_copy_eisdir_and_staged_roots_enotdir_eacces() {
    use std::os::unix::fs::PermissionsExt;

    struct RestoreMode(PathBuf, u32);
    impl Drop for RestoreMode {
        fn drop(&mut self) {
            let _ = fs::set_permissions(&self.0, fs::Permissions::from_mode(self.1));
        }
    }

    let dir = W3c6TempDir::new("unix-fs");

    // 1) FIFO yields EntryProbe::Other (L185).
    let fifo = dir.path().join("pipe.fifo");
    let mk = std::process::Command::new("mkfifo").arg(&fifo).status();
    if mk.is_ok_and(|s| s.success()) {
        assert_eq!(probe_entry(&fifo).unwrap(), EntryProbe::Other);
    }

    // 2) Directory opened as File passed to copy_and_hash hits read() EISDIR (L428).
    let sub = dir.path().join("sub-dir");
    fs::create_dir_all(&sub).unwrap();
    let mut dir_f = fs::File::open(&sub).unwrap();
    let zp = dir.path().join("c.zip");
    let mut zw = ZipWriter::new(fs::File::create(&zp).unwrap());
    zw.start_file("a.bin", base_opts()).unwrap();
    assert!(copy_and_hash(&mut dir_f, &mut zw, None).is_err());
    drop(zw);

    // 3) hash_file / stream_file_sha256 on directory (L446, L486).
    assert!(hash_file(&sub).is_err());
    assert!(stream_file_sha256(&sub).is_err());

    // 4) staged_roots with regular file replacing `root-docs` / `status` hits ENOTDIR (L578, L585).
    let st1 = dir.path().join("st-root-docs-file");
    fs::create_dir_all(&st1).unwrap();
    fs::write(st1.join("root-docs"), b"blocker").unwrap();
    assert!(staged_roots(&st1).is_err());

    let st2 = dir.path().join("st-status-file");
    fs::create_dir_all(&st2).unwrap();
    fs::write(st2.join("status"), b"blocker").unwrap();
    assert!(staged_roots(&st2).is_err());

    // 5) Non-executable staging dir (chmod 0o600) hits probe_entry EACCES on staged_roots (L578, L585-L590).
    let st3 = dir.path().join("st-nox");
    fs::create_dir_all(st3.join("drafts")).unwrap();
    let orig = fs::metadata(&st3).unwrap().permissions().mode();
    let guard = RestoreMode(st3.clone(), orig);
    fs::set_permissions(&st3, fs::Permissions::from_mode(0o600)).unwrap();
    if fs::symlink_metadata(st3.join("drafts")).is_err() {
        assert!(staged_roots(&st3).is_err());
    }
    drop(guard);

    // 6) Non-executable parent dir on enumerate_dir root hits L319 check_symlink_or_reparse_point error.
    let parent_nox = dir.path().join("parent-nox");
    let child_dir = parent_nox.join("child");
    fs::create_dir_all(&child_dir).unwrap();
    let pmode = fs::metadata(&parent_nox).unwrap().permissions().mode();
    let pguard = RestoreMode(parent_nox.clone(), pmode);
    fs::set_permissions(&parent_nox, fs::Permissions::from_mode(0o600)).unwrap();
    if fs::symlink_metadata(&child_dir).is_err() {
        assert!(enumerate_dir(&child_dir, DRAFTS_PREFIX).is_err());
    }
    drop(pguard);
}
