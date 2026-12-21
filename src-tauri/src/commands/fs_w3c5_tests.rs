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

#[test]
fn w3c6_fs_root_proof_error_paths() {
    let tmp = TempDir::new("w3c6-core");
    let blocker = tmp.path.join("blocker.txt");
    fs::write(&blocker, b"not-a-dir").expect("write blocker");
    let file_child = blocker.join("child.md");

    // L515-516 / L558-559: do_write_file and do_write_file_atomic fail create_dir_all under file.
    assert!(do_write_file(&file_child.to_string_lossy(), "hi").is_err());
    assert!(do_write_file_atomic(&file_child.to_string_lossy(), "hi").is_err());

    // L608: do_list_directory hits non-NotFound stat error on Unix (file/child -> ENOTDIR).
    assert!(do_list_directory(&file_child.to_string_lossy()).is_err());

    // L634: build_tree_with_limit propagates read_dir error on regular file (root-proof).
    let err_tree = build_tree_with_limit("blocker.txt", &blocker, Some(2), 10)
        .expect_err("build_tree_with_limit on regular file must fail");
    assert!(err_tree.contains("Failed to read directory"), "{err_tree}");

    // L1040 (Unix): do_path_is_directory propagates ENOTDIR stat error on file/child.
    #[cfg(unix)]
    {
        let err_is_dir = do_path_is_directory(&file_child.to_string_lossy())
            .expect_err("ENOTDIR must propagate from do_path_is_directory");
        assert!(
            err_is_dir.contains("Failed to stat") || err_is_dir.contains("FS_SCOPE_DENIED"),
            "{err_is_dir}"
        );

        // L1106 (Unix): do_get_file_md5 opens directory then read fails with EISDIR (root-proof).
        let dir = tmp.path.join("dir_md5");
        fs::create_dir_all(&dir).expect("mkdir dir_md5");
        let err_md5 = do_get_file_md5(&dir.to_string_lossy())
            .expect_err("md5 on directory must fail on read");
        assert!(err_md5.contains("Failed to read file"), "{err_md5}");
    }
}

#[test]
fn w3c7_read_cache_missing_original_under_serial_scope() {
    let _serial = crate::tauri_test_harness::global_test_serial();
    let tmp = TempDir::new("w3c7-cache-miss");
    let orig = tmp.path.join("vanished.pdf");
    let cache = cache_path_for(&orig);
    fs::create_dir_all(cache.parent().expect("cache parent")).expect("mkdir .cache");
    fs::write(&cache, "cached text").expect("write cache");

    // L443: guaranteed pass through guard_fs_path, then missing original returns None.
    crate::fs_scope::with_test_scope_override(false, None, || {
        assert!(read_cache(&orig).is_none());
    });
}

#[cfg(unix)]
mod w3c7_unix_tests {
    use super::super::*;
    use super::TempDir;
    use std::os::unix::fs::PermissionsExt;

    struct ModeRestoreVec(Vec<(PathBuf, fs::Permissions)>);

    impl ModeRestoreVec {
        fn new() -> Self {
            Self(Vec::new())
        }

        fn set_mode(&mut self, path: &Path, mode: u32) {
            let orig = fs::metadata(path).expect("stat before chmod").permissions();
            self.0.push((path.to_path_buf(), orig));
            fs::set_permissions(path, fs::Permissions::from_mode(mode)).expect("chmod path");
        }
    }

    impl Drop for ModeRestoreVec {
        fn drop(&mut self) {
            for (path, perms) in self.0.drain(..).rev() {
                let _ = fs::set_permissions(&path, perms);
            }
        }
    }

    #[test]
    fn w3c7_unix_write_list_and_pre_epoch_mtime() {
        let _serial = crate::tauri_test_harness::global_test_serial();
        let tmp = TempDir::new("w3c7-unix-fs");
        let mut modes = ModeRestoreVec::new();
        crate::fs_scope::init_app_dirs(crate::fs_scope::AppDirs::default());
        crate::fs_scope::grant_dir_subtree(&tmp.path).expect("grant tmp");

        // L1065: pre-epoch mtime hits duration_since(UNIX_EPOCH) error when supported by FS.
        let old = tmp.path.join("old.txt");
        fs::write(&old, b"old").expect("write old");
        if let Ok(file) = fs::File::options().write(true).open(&old) {
            if file
                .set_modified(std::time::UNIX_EPOCH - std::time::Duration::from_secs(1))
                .is_ok()
            {
                let err_time = do_get_file_modified_time(&old.to_string_lossy())
                    .expect_err("pre-epoch mtime must fail");
                assert!(err_time.contains("Time error for"), "{err_time}");
            }
        }

        // L515-516 / L558-559: 0o555 parent passes guard_write and fails create_dir_all.
        let ro_dir = tmp.path.join("ro_dir");
        fs::create_dir_all(&ro_dir).expect("mkdir ro_dir");
        modes.set_mode(&ro_dir, 0o555);
        let probe = ro_dir.join(".probe");
        if fs::write(&probe, b"x").is_ok() {
            let _ = fs::remove_file(&probe);
        } else {
            assert!(do_write_file(&ro_dir.join("newsub/a.md").to_string_lossy(), "x").is_err());
            assert!(
                do_write_file_atomic(&ro_dir.join("newsub/b.md").to_string_lossy(), "x").is_err()
            );
        }

        // L620 / L835: execute-only 0o111 dir passes stat/canonicalize and fails read_dir.
        let list_parent = tmp.path.join("list_parent");
        let exec_only = list_parent.join("exec_only");
        fs::create_dir_all(&exec_only).expect("mkdir exec_only");
        modes.set_mode(&exec_only, 0o111);
        if fs::read_dir(&exec_only).is_err() {
            assert!(do_list_directory(&exec_only.to_string_lossy()).is_err());
            assert!(do_list_directory(&list_parent.to_string_lossy()).is_err());
        }
    }
}
