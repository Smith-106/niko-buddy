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

#[test]
fn w3c8_resolve_project_storage_path_with_exists_error_arms() {
    // L154-155: .llm-wiki candidate check returns Err.
    let mut call1 = 0usize;
    let err1 = resolve_project_storage_path_with_exists("proj/.llm-wiki/a.md", &mut |_| {
        call1 += 1;
        Err(std::io::Error::other("meta cand boom"))
    })
    .expect_err("meta candidate Err must propagate");
    assert!(
        err1.contains("Failed to check path existence for") && err1.contains("meta cand boom"),
        "{err1}"
    );
    assert_eq!(call1, 1);

    // L156-157: .llm-wiki candidate missing, normalized check returns Err.
    let mut call2 = 0usize;
    let err2 = resolve_project_storage_path_with_exists("proj/.llm-wiki/a.md", &mut |_| {
        call2 += 1;
        if call2 == 1 {
            Ok(false)
        } else {
            Err(std::io::Error::other("meta norm boom"))
        }
    })
    .expect_err("meta normalized Err must propagate");
    assert!(
        err2.contains("Failed to check path existence for") && err2.contains("meta norm boom"),
        "{err2}"
    );
    assert_eq!(call2, 2);

    // L167-168: wiki candidate check returns Err.
    let mut call3 = 0usize;
    let err3 = resolve_project_storage_path_with_exists("proj/wiki/ch1.md", &mut |_| {
        call3 += 1;
        Err(std::io::Error::other("wiki cand boom"))
    })
    .expect_err("wiki candidate Err must propagate");
    assert!(
        err3.contains("Failed to check path existence for") && err3.contains("wiki cand boom"),
        "{err3}"
    );
    assert_eq!(call3, 1);

    // L169-170: wiki candidate missing, normalized check returns Err.
    let mut call4 = 0usize;
    let err4 = resolve_project_storage_path_with_exists("proj/wiki/ch1.md", &mut |_| {
        call4 += 1;
        if call4 == 1 {
            Ok(false)
        } else {
            Err(std::io::Error::other("wiki norm boom"))
        }
    })
    .expect_err("wiki normalized Err must propagate");
    assert!(
        err4.contains("Failed to check path existence for") && err4.contains("wiki norm boom"),
        "{err4}"
    );
    assert_eq!(call4, 2);

    // Legacy path kept when candidate is absent and legacy path exists.
    let mut call5 = 0usize;
    let kept = resolve_project_storage_path_with_exists("proj/wiki/ch1.md", &mut |_| {
        call5 += 1;
        Ok(call5 == 2)
    })
    .expect("existing legacy wiki path kept");
    assert_eq!(kept, "proj/wiki/ch1.md");
}

#[test]
fn w3c8_read_file_unknown_ext_exact_utf8_write_dir_and_cache_dir() {
    let _serial = crate::tauri_test_harness::global_test_serial();
    let tmp = TempDir::new("w3c8-fs-io");
    crate::fs_scope::init_app_dirs(crate::fs_scope::AppDirs::default());
    crate::fs_scope::grant_dir_subtree(&tmp.path).expect("grant tmp");

    let missing_xyz = tmp.path.join("missing.xyz");
    let invalid_xyz = tmp.path.join("invalid.xyz");
    let dir_xyz = tmp.path.join("dir.xyz");
    fs::write(&invalid_xyz, [0xffu8, 0xfe, 0xfd]).expect("write invalid utf8");
    fs::create_dir_all(&dir_xyz).expect("mkdir dir.xyz");

    // L322-331: do_read_file fallback arm for unknown `.xyz` extension.
    let e_miss = do_read_file(&missing_xyz.to_string_lossy()).expect_err("missing .xyz");
    assert!(e_miss.contains("File does not exist"), "{e_miss}");
    let e_utf8 = do_read_file(&invalid_xyz.to_string_lossy()).expect_err("invalid utf8 .xyz");
    assert!(e_utf8.contains("INVALID_UTF8"), "{e_utf8}");
    let e_dir = do_read_file(&dir_xyz.to_string_lossy()).expect_err("dir .xyz");
    assert!(e_dir.contains("Failed to read file"), "{e_dir}");

    // L343-347: async read_file(exact_utf8 = true) for missing, invalid UTF-8, and directory.
    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .expect("runtime");
    rt.block_on(async {
        let em = read_file(missing_xyz.to_string_lossy().into_owned(), Some(true))
            .await
            .expect_err("missing exact_utf8");
        assert!(em.contains("ENOENT"), "{em}");
        let eu = read_file(invalid_xyz.to_string_lossy().into_owned(), Some(true))
            .await
            .expect_err("invalid exact_utf8");
        assert!(eu.contains("INVALID_UTF8"), "{eu}");
        let ed = read_file(dir_xyz.to_string_lossy().into_owned(), Some(true))
            .await
            .expect_err("dir exact_utf8");
        assert!(ed.contains("Failed to read exact UTF-8 from"), "{ed}");
    });

    // L518: do_write_file targeting an existing directory fails.
    let e_write_dir =
        do_write_file(&dir_xyz.to_string_lossy(), "hello").expect_err("write to dir must fail");
    assert!(
        e_write_dir.contains("Failed to write file"),
        "{e_write_dir}"
    );

    // L467: write_cache fails when `.cache/<key>` is pre-created as a directory.
    let note = tmp.path.join("note.md");
    fs::write(&note, "body").expect("write note");
    let cache_path = cache_path_for(&note);
    fs::create_dir_all(&cache_path).expect("mkdir blocking cache file");
    let e_cache = write_cache(&note, "cached").expect_err("cache file as dir must fail");
    assert!(e_cache.contains("Failed to write cache"), "{e_cache}");
}

#[test]
fn w3c8_inspect_tree_entry_and_build_tree_limits() {
    let tmp = TempDir::new("w3c8-tree");
    fs::write(tmp.path.join("a.md"), "a").expect("write a");
    fs::write(tmp.path.join("b.md"), "b").expect("write b");

    // L695-702: entry_res = Err(NotFound) returns Ok(None).
    assert!(inspect_tree_entry_with(
        Err(std::io::Error::from(ErrorKind::NotFound)),
        &tmp.path,
        &mut |_| unreachable!("no entry"),
        &mut |_| unreachable!("no entry"),
    )
    .expect("vanished entry skipped")
    .is_none());

    // L703-714: entry_res = Err(other) propagates error.
    let err_entry = inspect_tree_entry_with(
        Err(std::io::Error::other("dir entry boom")),
        &tmp.path,
        &mut |_| unreachable!("no entry"),
        &mut |_| unreachable!("no entry"),
    )
    .expect_err("entry read error must propagate");
    assert!(
        err_entry.contains("Failed to read directory entry")
            && err_entry.contains("dir entry boom"),
        "{err_entry}"
    );

    // L795-797: remaining == 0 on entry truncates immediately.
    let mut rem0 = 0usize;
    let mut trunc0 = false;
    let nodes0 = build_tree(&tmp.path, 0, 5, &mut rem0, &mut trunc0).expect("build_tree 0 ok");
    assert!(nodes0.is_empty());
    assert!(trunc0);

    // L819-821: remaining == 1 with 2 entries returns 1 node and sets truncated = true.
    let mut rem1 = 1usize;
    let mut trunc1 = false;
    let nodes1 = build_tree(&tmp.path, 0, 5, &mut rem1, &mut trunc1).expect("build_tree 1 ok");
    assert_eq!(nodes1.len(), 1);
    assert!(trunc1);
}

#[cfg(unix)]
#[test]
fn w3c8_unix_write_cache_readonly_parent_and_symlink_cache_dir() {
    use std::os::unix::fs::{symlink, PermissionsExt};

    let _serial = crate::tauri_test_harness::global_test_serial();
    let tmp = TempDir::new("w3c8-unix-cache");
    crate::fs_scope::init_app_dirs(crate::fs_scope::AppDirs::default());
    crate::fs_scope::grant_dir_subtree(&tmp.path).expect("grant tmp");

    // L462: read-only parent directory (0o555) cannot create `.cache` (skip if root).
    let ro_parent = tmp.path.join("ro_parent");
    fs::create_dir_all(&ro_parent).expect("mkdir ro_parent");
    fs::set_permissions(&ro_parent, fs::Permissions::from_mode(0o555)).expect("chmod 0555");
    let _guard = ModeGuard {
        path: ro_parent.clone(),
        mode: 0o755,
    };
    let probe = ro_parent.join(".probe");
    if fs::write(&probe, b"x").is_ok() {
        let _ = fs::remove_file(&probe);
    } else {
        let err_ro = write_cache(&ro_parent.join("doc.md"), "cached")
            .expect_err("0o555 parent must fail create cache dir");
        assert!(err_ro.contains("Failed to create cache dir"), "{err_ro}");
    }

    // L455/L461: symlinked `.cache` directory is refused.
    let sym_parent = tmp.path.join("sym_parent");
    let outside = tmp.path.join("outside_cache");
    fs::create_dir_all(&sym_parent).expect("mkdir sym_parent");
    fs::create_dir_all(&outside).expect("mkdir outside_cache");
    symlink(&outside, sym_parent.join(".cache")).expect("symlink .cache");
    let err_sym = write_cache(&sym_parent.join("doc.md"), "cached")
        .expect_err("symlinked .cache must be rejected");
    assert!(
        err_sym.contains("symlink") || err_sym.contains("reparse"),
        "{err_sym}"
    );
}

#[cfg(unix)]
#[test]
fn w3c9_unix_write_cache_symlink_file_and_write_readonly_parent() {
    use std::os::unix::fs::{symlink, PermissionsExt};

    let _serial = crate::tauri_test_harness::global_test_serial();
    let tmp = TempDir::new("w3c9-unix-cache-write");
    crate::fs_scope::init_app_dirs(crate::fs_scope::AppDirs::default());
    crate::fs_scope::grant_dir_subtree(&tmp.path).expect("grant tmp");

    // L465: regular .cache dir containing a symlinked cache file must be rejected.
    let proj = tmp.path.join("sym_file_proj");
    let cache_dir = proj.join(".cache");
    let victim = tmp.path.join("victim.txt");
    fs::create_dir_all(&cache_dir).expect("mkdir .cache");
    fs::write(&victim, b"keep").expect("write victim");
    let cache_file = cache_path_for(&proj.join("doc.md"));
    symlink(&victim, &cache_file).expect("symlink cache file");
    let err_sym_file = match write_cache(&proj.join("doc.md"), "overwrite") {
        Ok(()) => panic!("symlinked cache file must be rejected"),
        Err(e) => e,
    };
    assert!(
        err_sym_file.contains("symlink") || err_sym_file.contains("reparse"),
        "{err_sym_file}"
    );
    assert_eq!(fs::read(&victim).expect("read victim"), b"keep");

    // L516 / L559: chmod 0o555 parent fails create_dir_all in do_write_file & do_write_file_atomic.
    let ro_parent = tmp.path.join("ro_write_parent");
    fs::create_dir_all(&ro_parent).expect("mkdir ro_write_parent");
    fs::set_permissions(&ro_parent, fs::Permissions::from_mode(0o555)).expect("chmod 0555");
    let _guard = ModeGuard {
        path: ro_parent.clone(),
        mode: 0o755,
    };
    let probe = ro_parent.join(".probe");
    if fs::write(&probe, b"x").is_ok() {
        let _ = fs::remove_file(&probe);
        return;
    }
    let err_plain = match do_write_file(&ro_parent.join("sub/a.md").to_string_lossy(), "hello") {
        Ok(()) => panic!("do_write_file into 0o555 parent must fail"),
        Err(e) => e,
    };
    assert!(
        err_plain.contains("Failed to create parent dirs"),
        "{err_plain}"
    );
    let err_atomic =
        match do_write_file_atomic(&ro_parent.join("sub/b.md").to_string_lossy(), "hello") {
            Ok(()) => panic!("do_write_file_atomic into 0o555 parent must fail"),
            Err(e) => e,
        };
    assert!(
        err_atomic.contains("Failed to create parent dirs"),
        "{err_atomic}"
    );
}

#[test]
fn w3c10_do_write_file_atomic_root_is_scope_denied() {
    let _serial = crate::tauri_test_harness::global_test_serial();
    crate::fs_scope::with_test_scope_override(false, None, || {
        let err = do_write_file_atomic("/", "x")
            .expect_err("root path must be rejected by fs_scope before file_name check");
        assert!(err.contains("FS_SCOPE_DENIED"), "{err}");
    });
}

#[tokio::test]
async fn e4_2_all_19_core_fs_commands_reject_when_app_locked() {
    fn assert_locked_err<T>(res: Result<T, String>, cmd: &str) {
        let err = match res {
            Ok(_) => panic!("{cmd} must reject when app is locked"),
            Err(err) => err,
        };
        assert!(
            err.contains(crate::app_lock::APP_LOCK_LOCKED_ERR),
            "{cmd} unexpected error: {err}"
        );
    }

    let _locked = crate::app_lock::TestLockedAppGuard::locked_async().await;
    let p = "dummy.md".to_string();
    assert_locked_err(read_file(p.clone(), None).await, "read_file");
    assert_locked_err(
        read_file(p.clone(), Some(true)).await,
        "read_file(exact_utf8)",
    );
    assert_locked_err(preprocess_file(p.clone()).await, "preprocess_file");
    assert_locked_err(write_file(p.clone(), "x".into()).await, "write_file");
    assert_locked_err(append_file(p.clone(), "x".into()).await, "append_file");
    assert_locked_err(
        write_file_atomic(p.clone(), "x".into()).await,
        "write_file_atomic",
    );
    assert_locked_err(
        write_files_atomic(vec![(p.clone(), "x".into())], None).await,
        "write_files_atomic",
    );
    assert_locked_err(list_directory(p.clone(), None).await, "list_directory");
    assert_locked_err(
        copy_file(p.clone(), "dst.md".into(), None).await,
        "copy_file",
    );
    assert_locked_err(
        copy_directory(p.clone(), "dst".into()).await,
        "copy_directory",
    );
    assert_locked_err(delete_file(p.clone(), None).await, "delete_file");
    assert_locked_err(
        archive_and_remove_entity_page(p.clone(), "arch.md".into(), "r".into()).await,
        "archive_and_remove_entity_page",
    );
    assert_locked_err(
        find_related_wiki_pages(p.clone(), "src.md".into()).await,
        "find_related_wiki_pages",
    );
    assert_locked_err(create_directory(p.clone()).await, "create_directory");
    assert_locked_err(read_file_as_base64(p.clone()).await, "read_file_as_base64");
    assert_locked_err(file_exists(p.clone()).await, "file_exists");
    assert_locked_err(
        path_is_directory(p.clone(), None).await,
        "path_is_directory",
    );
    assert_locked_err(
        get_file_modified_time(p.clone()).await,
        "get_file_modified_time",
    );
    assert_locked_err(get_file_size(p.clone()).await, "get_file_size");
    assert_locked_err(get_file_md5(p).await, "get_file_md5");
}
