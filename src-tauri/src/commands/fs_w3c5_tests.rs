// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use super::*;
use std::path::PathBuf;

struct TempDir {
    path: PathBuf,
}

impl TempDir {
    fn new(tag: &str) -> Self {
        let path = std::env::temp_dir().join(format!(
            "nb-fs-w3c5-{tag}-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4().simple()
        ));
        fs::create_dir_all(&path).expect("create temp dir");
        Self { path }
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.path);
    }
}

#[test]
fn w3c5_read_file_exact_utf8_guard_and_read_cache_missing_original() {
    // L341: exact_utf8=true propagates resolve_and_guard_fs_path error.
    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .expect("runtime");
    rt.block_on(async {
        let err = read_file("bad/../escape.txt".to_string(), Some(true))
            .await
            .expect_err("traversal path must fail exact_utf8 read_file");
        assert!(!err.is_empty());
    });

    // L443: cache file exists and passes guard_fs_path, while original is missing.
    let tmp = TempDir::new("cache-miss-orig");
    let orig = tmp.path.join("vanished.pdf");
    let cache = cache_path_for(&orig);
    fs::create_dir_all(cache.parent().expect("cache parent")).expect("mkdir .cache");
    fs::write(&cache, "cached text").expect("write cache");
    assert!(read_cache(&orig).is_none());
}

#[test]
fn w3c5_read_file_bytes_capped_grew_during_read() {
    let tmp = TempDir::new("capped-grow");
    let file = tmp.path.join("grow.bin");
    fs::write(&file, b"0123456789").expect("write file");
    // L936: reported_len <= max_bytes passes pre-check, then read exceeds max_bytes.
    let err = read_file_bytes_capped_with_len(&file, 4, 5)
        .expect_err("file growing past max_bytes during read must fail");
    assert!(err.contains("during read"), "{err}");
}

#[test]
fn w3c5_inspect_tree_entry_with_covers_ft_and_meta_error_branches() {
    let tmp = TempDir::new("inspect-entry");
    let file = tmp.path.join("visible.txt");
    fs::write(&file, "hi").expect("write file");

    let first_entry = || {
        fs::read_dir(&tmp.path)
            .expect("read_dir")
            .next()
            .expect("one entry")
    };

    // L691-697: read_ft NotFound -> Ok(None).
    assert!(inspect_tree_entry_with(
        first_entry(),
        &tmp.path,
        &mut |_| Err(std::io::Error::from(ErrorKind::NotFound)),
        &mut |_| unreachable!("should not read meta"),
    )
    .expect("ft NotFound ok")
    .is_none());

    // L700-705: read_ft other error -> Err.
    let ft_err = inspect_tree_entry_with(
        first_entry(),
        &tmp.path,
        &mut |_| Err(std::io::Error::other("ft boom")),
        &mut |_| unreachable!("should not read meta"),
    )
    .expect_err("ft error must propagate");
    assert!(ft_err.contains("ft boom"), "{ft_err}");

    // L726-732: read_meta NotFound -> Ok(None).
    assert!(inspect_tree_entry_with(
        first_entry(),
        &tmp.path,
        &mut |_| Ok((false, false)),
        &mut |_| Err(std::io::Error::from(ErrorKind::NotFound)),
    )
    .expect("meta NotFound ok")
    .is_none());

    // L735-740: read_meta other error -> Err.
    let meta_err = inspect_tree_entry_with(
        first_entry(),
        &tmp.path,
        &mut |_| Ok((false, false)),
        &mut |_| Err(std::io::Error::other("meta boom")),
    )
    .expect_err("meta error must propagate");
    assert!(meta_err.contains("meta boom"), "{meta_err}");

    // L748-752: read_meta reports symlink/reparse -> Ok(None).
    assert!(inspect_tree_entry_with(
        first_entry(),
        &tmp.path,
        &mut |_| Ok((false, false)),
        &mut |_| Ok((true, false, None)),
    )
    .expect("meta symlink skipped")
    .is_none());

    // L756: read_meta reports is_dir=true -> mtime_ms cleared to None.
    let (_, is_dir, mtime_ms) = inspect_tree_entry_with(
        first_entry(),
        &tmp.path,
        &mut |_| Ok((false, false)),
        &mut |_| Ok((false, true, Some(1234))),
    )
    .expect("meta dir ok")
    .expect("kept");
    assert!(is_dir);
    assert_eq!(mtime_ms, None);
}

#[cfg(unix)]
struct ModeGuard {
    path: PathBuf,
    mode: u32,
}

#[cfg(unix)]
impl Drop for ModeGuard {
    fn drop(&mut self) {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(&self.path, fs::Permissions::from_mode(self.mode));
    }
}

#[cfg(unix)]
#[test]
fn w3c5_unix_read_file_bytes_capped_open_and_eisdir_errors() {
    use std::os::unix::fs::PermissionsExt;

    let tmp = TempDir::new("unix-capped");

    // L934: directory opens on Unix then read_to_end fails with EISDIR.
    let sub = tmp.path.join("subdir");
    fs::create_dir_all(&sub).expect("mkdir sub");
    let err_dir = read_file_bytes_capped(&sub, 1024 * 1024).expect_err("reading dir must fail");
    assert!(err_dir.contains("Failed to read"), "{err_dir}");

    // L930: chmod 000 file passes metadata() then fails File::open() (skip if root).
    let secret = tmp.path.join("secret.bin");
    fs::write(&secret, b"abc").expect("write secret");
    fs::set_permissions(&secret, fs::Permissions::from_mode(0o000)).expect("chmod 000");
    let _guard = ModeGuard {
        path: secret.clone(),
        mode: 0o644,
    };
    if fs::File::open(&secret).is_ok() {
        return;
    }
    let err_open = read_file_bytes_capped(&secret, 1024).expect_err("unreadable file must fail");
    assert!(
        err_open.contains("Failed to read") || err_open.contains("Permission denied"),
        "{err_open}"
    );
}
