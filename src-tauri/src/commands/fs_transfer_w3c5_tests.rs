// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use super::*;

struct TempDir {
    path: PathBuf,
}

impl TempDir {
    fn new(tag: &str) -> Self {
        let raw = std::env::temp_dir().join(format!(
            "nb-fs-transfer-w3c5-{tag}-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4().simple()
        ));
        fs::create_dir_all(&raw).expect("create temp dir");
        let canon = fs::canonicalize(&raw).unwrap_or(raw);
        let path = crate::mcp_server::trusted_workspaces::strip_verbatim_prefix(&canon);
        Self { path }
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.path);
    }
}

#[test]
fn w3c5_copy_file_dir_source_copy_limit_and_delete_upgrade_vanish() {
    let tmp = TempDir::new("core");
    let root = &tmp.path;

    // L92: Copy source is a directory.
    let src_dir = root.join("src_dir");
    fs::create_dir_all(&src_dir).expect("mkdir src_dir");
    let dest = root.join("dest.md");
    let err_dir = do_copy_file(&src_dir.to_string_lossy(), &dest.to_string_lossy(), false)
        .expect_err("copying dir as file must fail");
    assert!(
        err_dir.contains("is a directory")
            || err_dir.contains("os error 5")
            || err_dir.contains("Access is denied")
            || err_dir.contains("存取被拒"),
        "{err_dir}"
    );

    // L101 (ENOTDIR on Unix; path-inspect/not-found error cross-platform).
    let src_file = root.join("src.md");
    fs::write(&src_file, "hello").expect("write src");
    let blocker = root.join("blocker.txt");
    fs::write(&blocker, "not-dir").expect("write blocker");
    let bad_dest = blocker.join("child.md");
    let err_ex = do_copy_file(
        &src_file.to_string_lossy(),
        &bad_dest.to_string_lossy(),
        true,
    )
    .expect_err("exclusive copy under file must fail");
    assert!(!err_ex.is_empty(), "{err_ex}");

    // L304: copy_recursive_with_limit enforces max_files cap.
    let two_src = root.join("two_src");
    fs::create_dir_all(&two_src).expect("mkdir two_src");
    fs::write(two_src.join("a.md"), "a").expect("write a");
    fs::write(two_src.join("b.md"), "b").expect("write b");
    let two_dest = root.join("two_dest");
    let mut copied = Vec::new();
    let err_cap = copy_recursive_with_limit(&two_src, &two_dest, &mut copied, 0, 1)
        .expect_err("exceeding max_files must err");
    assert!(err_cap.contains("maximum file count (1)"), "{err_cap}");

    // L433-435: lock upgrade from Path -> Global where target vanishes before second check.
    let target = root.join("vanished_on_upgrade.md");
    let mut checks = 0usize;
    let mut ops = DeleteRetryOps {
        peek_is_dir: &mut |_| false,
        remove_file: &mut |_| unreachable!("should vanish on upgrade"),
        remove_dir_all: &mut |_| unreachable!("should vanish on upgrade"),
        is_transient: &mut |_| false,
        sleep: &mut |_| {},
    };
    let mut checker = |_: &Path, _: &str| -> Result<Option<bool>, String> {
        checks += 1;
        if checks == 1 {
            Ok(Some(true)) // Triggers Path -> Global upgrade.
        } else {
            Ok(None) // Target vanished between locks.
        }
    };
    delete_path_locked_with_ops_and_check(
        &target,
        "vanished_on_upgrade.md",
        &mut ops,
        &mut checker,
    )
    .expect("vanished target during lock upgrade returns Ok(())");
    assert_eq!(checks, 2);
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
fn w3c5_unix_transfer_readonly_dest_unreadable_src_and_remove_if_unchanged() {
    use std::os::unix::fs::PermissionsExt;

    let tmp = TempDir::new("unix");
    let root = &tmp.path;

    // 1. Exercise #[cfg(not(windows))] remove_regular_file_if_unchanged branches (L595-609).
    let missing = root.join("missing.md");
    remove_regular_file_if_unchanged(&missing, b"x").expect("missing ok");
    let dir = root.join("as_dir");
    fs::create_dir_all(&dir).expect("mkdir dir");
    assert!(remove_regular_file_if_unchanged(&dir, b"x")
        .expect_err("dir rejected")
        .contains("not a regular file"));
    let changed = root.join("changed.md");
    fs::write(&changed, b"new").expect("write changed");
    assert!(remove_regular_file_if_unchanged(&changed, b"old")
        .expect_err("changed rejected")
        .contains("target changed"));
    remove_regular_file_if_unchanged(&changed, b"new").expect("matching removed");
    assert!(!changed.exists());

    // 2. Read-only dest dir fails staging in do_copy_file (L110, L118) — skip if root.
    let src = root.join("src.md");
    fs::write(&src, b"data").expect("write src");
    let ro_dest_dir = root.join("ro_dest");
    fs::create_dir_all(&ro_dest_dir).expect("mkdir ro_dest");
    fs::set_permissions(&ro_dest_dir, fs::Permissions::from_mode(0o555)).expect("chmod 0555");
    let _ro_guard = ModeGuard {
        path: ro_dest_dir.clone(),
        mode: 0o755,
    };
    let probe = ro_dest_dir.join(".probe");
    if fs::write(&probe, b"x").is_ok() {
        let _ = fs::remove_file(&probe);
    } else {
        let target = ro_dest_dir.join("out.md");
        assert!(do_copy_file(&src.to_string_lossy(), &target.to_string_lossy(), true).is_err());
        assert!(do_copy_file(&src.to_string_lossy(), &target.to_string_lossy(), false).is_err());
    }
    drop(_ro_guard);

    // 3. Unreadable source directory triggers L279 (skip if root).
    let locked_src = root.join("locked_src");
    fs::create_dir_all(&locked_src).expect("mkdir locked_src");
    fs::set_permissions(&locked_src, fs::Permissions::from_mode(0o000)).expect("chmod 000");
    let _src_guard = ModeGuard {
        path: locked_src.clone(),
        mode: 0o755,
    };
    if fs::read_dir(&locked_src).is_err() {
        let mut files = Vec::new();
        let err = copy_recursive_with_limit(&locked_src, &root.join("dst_ok"), &mut files, 0, 10)
            .expect_err("unreadable src dir must fail");
        assert!(
            err.contains("Failed to read dir") || err.contains("Permission denied"),
            "{err}"
        );
    }
}

#[test]
fn w3c6_copy_and_delete_root_proof_error_paths() {
    let tmp = TempDir::new("w3c6-core");
    let root = &tmp.path;
    let src_dir = root.join("src_dir");
    let src_with_file = root.join("src_with_file");
    let src_file = root.join("src.md");
    let blocker = root.join("blocker.txt");
    fs::create_dir_all(&src_dir).expect("mkdir src_dir");
    fs::create_dir_all(&src_with_file).expect("mkdir src_with_file");
    fs::write(src_with_file.join("a.md"), b"hello").expect("write a.md");
    fs::write(&src_file, b"payload").expect("write src.md");
    fs::write(&blocker, b"not-a-dir").expect("write blocker");

    // L222 / L223: do_copy_directory rejects unsafe traversal in source and destination.
    assert!(do_copy_directory("bad/../src", &root.join("d1").to_string_lossy()).is_err());
    assert!(do_copy_directory(&src_dir.to_string_lossy(), "bad/../dest").is_err());

    // L242: do_copy_directory hits resolve_copy_dest_path error on file/child (ENOTDIR on Linux).
    assert!(do_copy_directory(
        &src_dir.to_string_lossy(),
        &blocker.join("child").to_string_lossy()
    )
    .is_err());

    // L108-109 / L116-117: do_copy_file hits create_dir_all error when parent contains regular file.
    assert!(do_copy_file(
        &src_file.to_string_lossy(),
        &blocker.join("sub").join("out.md").to_string_lossy(),
        false,
    )
    .is_err());
    assert!(do_copy_file(
        &src_file.to_string_lossy(),
        &blocker.join("sub").join("out.md").to_string_lossy(),
        true,
    )
    .is_err());

    // L284: copy_recursive_with_limit hits read_dir error when src is a regular file (root-proof).
    let mut copied = Vec::new();
    let err_rd = copy_recursive_with_limit(&src_file, &root.join("dst_rd"), &mut copied, 0, 10)
        .expect_err("read_dir on regular file must fail");
    assert!(err_rd.contains("Failed to read dir"), "{err_rd}");

    // L279 / L316: copy_recursive_with_limit propagates guard_write scope denial (root-proof).
    crate::fs_scope::with_test_scope_override(true, None, || {
        let err_sub =
            copy_recursive_with_limit(&src_dir, &root.join("dst_scoped"), &mut copied, 1, 10)
                .expect_err("depth>0 guard_write must deny outside scope");
        assert!(err_sub.contains("FS_SCOPE_DENIED"), "{err_sub}");

        let err_file = copy_recursive_with_limit(
            &src_with_file,
            &root.join("dst_file_scoped"),
            &mut copied,
            0,
            10,
        )
        .expect_err("file guard_write must deny outside scope");
        assert!(err_file.contains("FS_SCOPE_DENIED"), "{err_file}");
    });

    // L159: commit_exclusive_staged_dyn Unsupported fallback fails renaming into missing parent.
    let mut staged = StagedBytes::prepare_from_reader(
        &root.join("stage_w3c6.md"),
        std::io::Cursor::new(b"x"),
        None,
    )
    .expect("stage");
    let missing_dest = root.join("missing_parent_w3c6").join("out.md");
    let mut link_unsup = |_: &Path, _: &Path| Err(std::io::Error::from(ErrorKind::Unsupported));
    let err_fb = commit_exclusive_staged_dyn(&mut staged, &missing_dest, &mut link_unsup)
        .expect_err("fallback rename into missing parent must fail");
    assert!(err_fb.contains("Failed to move temp file"), "{err_fb}");

    // L417 / L440: delete_path_locked_with_ops_and_check propagates check_target errors.
    let target = root.join("chk_err.md");
    let mut ops = DeleteRetryOps {
        peek_is_dir: &mut |_| false,
        remove_file: &mut |_| unreachable!("check fails before remove"),
        remove_dir_all: &mut |_| unreachable!("check fails before remove"),
        is_transient: &mut |_| false,
        sleep: &mut |_| {},
    };
    let mut fail_first = |_: &Path, _: &str| -> Result<Option<bool>, String> {
        Err("injected first check error".to_string())
    };
    let err_c1 =
        delete_path_locked_with_ops_and_check(&target, "chk_err.md", &mut ops, &mut fail_first)
            .expect_err("first check error must propagate");
    assert!(err_c1.contains("injected first check error"), "{err_c1}");

    let mut calls = 0usize;
    let mut fail_upgrade = |_: &Path, _: &str| -> Result<Option<bool>, String> {
        calls += 1;
        if calls == 1 {
            Ok(Some(true))
        } else {
            Err("injected upgrade check error".to_string())
        }
    };
    let err_c2 =
        delete_path_locked_with_ops_and_check(&target, "chk_err.md", &mut ops, &mut fail_upgrade)
            .expect_err("upgrade check error must propagate");
    assert!(err_c2.contains("injected upgrade check error"), "{err_c2}");
    assert_eq!(calls, 2);

    // L543 (Windows) / L610 (Unix): remove_regular_file_if_unchanged rejects directory.
    let dir_err = remove_regular_file_if_unchanged(&src_dir, b"x").expect_err("dir rejected");
    assert!(
        dir_err.contains("not a regular file")
            || dir_err.contains("Could not open rollback target"),
        "{dir_err}"
    );
}

#[cfg(unix)]
mod w3c6_unix_tests {
    use super::super::*;
    use super::TempDir;
    use std::os::unix::fs::symlink;

    #[test]
    fn w3c6_unix_copy_directory_and_recursive_reject_symlinks() {
        let tmp = TempDir::new("w3c6-unix-sym");
        let root = &tmp.path;
        let real_dir = root.join("real_dir");
        let src_with_file = root.join("src_with_file");
        let dest_dir = root.join("dest_with_sym");
        let real_file = root.join("real_file.md");
        fs::create_dir_all(&real_dir).expect("mkdir real_dir");
        fs::create_dir_all(&src_with_file).expect("mkdir src_with_file");
        fs::create_dir_all(&dest_dir).expect("mkdir dest_with_sym");
        fs::write(src_with_file.join("a.md"), b"new").expect("write a.md");
        fs::write(&real_file, b"target").expect("write real_file.md");

        let sym_dir = root.join("sym_dir");
        symlink(&real_dir, &sym_dir).expect("symlink dir");
        symlink(&real_file, dest_dir.join("a.md")).expect("symlink dest file");

        // L232: do_copy_directory rejects symlink source (may fail earlier at guard_fs_path).
        assert!(do_copy_directory(
            &sym_dir.to_string_lossy(),
            &root.join("out1").to_string_lossy()
        )
        .is_err());

        // L271 / L272: copy_recursive_with_limit rejects symlink src and symlink dest.
        let mut copied = Vec::new();
        let err_src = copy_recursive_with_limit(&sym_dir, &root.join("out2"), &mut copied, 0, 10)
            .expect_err("symlink src rejected");
        assert!(err_src.contains("symlink"), "{err_src}");

        let err_dst = copy_recursive_with_limit(&real_dir, &sym_dir, &mut copied, 0, 10)
            .expect_err("symlink dest rejected");
        assert!(err_dst.contains("symlink"), "{err_dst}");

        // L313: copy_recursive_with_limit rejects overwriting a symlink destination file.
        let err_ow = copy_recursive_with_limit(&src_with_file, &dest_dir, &mut copied, 0, 10)
            .expect_err("symlink overwrite target rejected");
        assert!(err_ow.contains("symlink"), "{err_ow}");
    }
}

#[cfg(unix)]
mod w3c7_unix_tests {
    use super::super::*;
    use super::TempDir;
    use std::os::unix::fs::{symlink, PermissionsExt};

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
    fn w3c7_unix_do_copy_directory_copies_files_and_skips_hidden_and_symlinks() {
        let _serial = crate::tauri_test_harness::global_test_serial();
        let tmp = TempDir::new("w3c7-copy-dir-ok");
        crate::fs_scope::init_app_dirs(crate::fs_scope::AppDirs::default());
        crate::fs_scope::grant_dir_subtree(&tmp.path).expect("grant tmp");

        let src = tmp.path.join("src");
        let dest = tmp.path.join("dest");
        fs::create_dir_all(src.join("sub")).expect("mkdir src/sub");
        fs::write(src.join("a.md"), b"alpha").expect("write a.md");
        fs::write(src.join("sub/b.md"), b"beta").expect("write b.md");
        fs::write(src.join(".hidden.md"), b"skip").expect("write .hidden.md");
        symlink(src.join("a.md"), src.join("link.md")).expect("symlink link.md");

        let copied = do_copy_directory(&src.to_string_lossy(), &dest.to_string_lossy())
            .expect("copy directory must succeed");
        assert_eq!(copied.len(), 2, "{copied:?}");
        assert!(dest.join("a.md").is_file());
        assert!(dest.join("sub/b.md").is_file());
        assert!(!dest.join(".hidden.md").exists());
        assert!(!dest.join("link.md").exists());
    }

    #[test]
    fn w3c7_unix_copy_permission_errors() {
        let _serial = crate::tauri_test_harness::global_test_serial();
        let tmp = TempDir::new("w3c7-copy-perm");
        let mut modes = ModeRestoreVec::new();
        crate::fs_scope::init_app_dirs(crate::fs_scope::AppDirs::default());
        crate::fs_scope::grant_dir_subtree(&tmp.path).expect("grant tmp");

        let src = tmp.path.join("src.md");
        fs::write(&src, b"payload").expect("write src");

        // L108-109, L110, L116-117, L118: 0o555 destination parent passes guard_write.
        let ro_dir = tmp.path.join("ro_dir");
        fs::create_dir_all(&ro_dir).expect("mkdir ro_dir");
        modes.set_mode(&ro_dir, 0o555);
        let probe = ro_dir.join(".probe");
        if fs::write(&probe, b"x").is_ok() {
            let _ = fs::remove_file(&probe);
        } else {
            assert!(do_copy_file(
                &src.to_string_lossy(),
                &ro_dir.join("newsub/out.md").to_string_lossy(),
                true,
            )
            .is_err());
            assert!(do_copy_file(
                &src.to_string_lossy(),
                &ro_dir.join("newsub/out.md").to_string_lossy(),
                false,
            )
            .is_err());
            assert!(do_copy_file(
                &src.to_string_lossy(),
                &ro_dir.join("out.md").to_string_lossy(),
                true,
            )
            .is_err());
            assert!(do_copy_file(
                &src.to_string_lossy(),
                &ro_dir.join("out.md").to_string_lossy(),
                false,
            )
            .is_err());

            // L319: copy_recursive_with_limit fails staging inside existing 0o555 dest_dir.
            let src_ok = tmp.path.join("src_ok");
            fs::create_dir_all(&src_ok).expect("mkdir src_ok");
            fs::write(src_ok.join("item.md"), b"data").expect("write item.md");
            let mut copied = Vec::new();
            assert!(copy_recursive_with_limit(&src_ok, &ro_dir, &mut copied, 0, 10).is_err());
        }

        // L318: copy_recursive_with_limit fails opening chmod 0o000 source file.
        let src_unreadable = tmp.path.join("src_unreadable");
        let dest_ok = tmp.path.join("dest_ok");
        fs::create_dir_all(&src_unreadable).expect("mkdir src_unreadable");
        let secret = src_unreadable.join("secret.md");
        fs::write(&secret, b"secret").expect("write secret");
        modes.set_mode(&secret, 0o000);
        if fs::File::open(&secret).is_err() {
            let mut copied = Vec::new();
            let err = copy_recursive_with_limit(&src_unreadable, &dest_ok, &mut copied, 0, 10)
                .expect_err("unreadable source file must fail");
            assert!(err.contains("Failed to read"), "{err}");
        }
    }
}

#[test]
fn w3c8_commit_exclusive_staged_dyn_and_copy_errors() {
    let _serial = crate::tauri_test_harness::global_test_serial();
    let tmp = TempDir::new("w3c8-exclusive-copy");
    let root = &tmp.path;

    let dest_dir = root.join("dest_dir");
    let dest_file = root.join("dest_file.md");
    let blocker = root.join("blocker.txt");
    fs::create_dir_all(&dest_dir).expect("mkdir dest_dir");
    fs::write(&dest_file, b"existing").expect("write dest_file");
    fs::write(&blocker, b"not-a-dir").expect("write blocker");

    let stage_for = |name: &str| {
        StagedBytes::prepare_from_reader(&root.join(name), std::io::Cursor::new(b"payload"), None)
            .expect("prepare stage")
    };

    // L147-151: AlreadyExists when dest is a directory -> Err; when dest is regular file -> Ok.
    let mut s1 = stage_for("s1.md");
    let mut link_exists = |_: &Path, _: &Path| Err(std::io::Error::from(ErrorKind::AlreadyExists));
    let err_ex_dir = commit_exclusive_staged_dyn(&mut s1, &dest_dir, &mut link_exists)
        .expect_err("AlreadyExists on dir must fail");
    assert!(err_ex_dir.contains("not a regular file"), "{err_ex_dir}");
    commit_exclusive_staged_dyn(&mut s1, &dest_file, &mut link_exists)
        .expect("AlreadyExists on regular file returns Ok");

    // L155-167: Unsupported fallback for regular file, dir, missing file, and file/child.
    let mut link_unsup = |_: &Path, _: &Path| Err(std::io::Error::from(ErrorKind::Unsupported));
    commit_exclusive_staged_dyn(&mut s1, &dest_file, &mut link_unsup)
        .expect("Unsupported fallback on regular file returns Ok");
    let err_unsup_dir = commit_exclusive_staged_dyn(&mut s1, &dest_dir, &mut link_unsup)
        .expect_err("Unsupported fallback on dir must fail");
    assert!(
        err_unsup_dir.contains("not a regular file"),
        "{err_unsup_dir}"
    );
    let dest_new = root.join("created_via_fallback.md");
    commit_exclusive_staged_dyn(&mut s1, &dest_new, &mut link_unsup)
        .expect("Unsupported fallback on NotFound commits");
    assert_eq!(fs::read(&dest_new).expect("read fallback dest"), b"payload");

    let mut s2 = stage_for("s2.md");
    let err_child =
        commit_exclusive_staged_dyn(&mut s2, &blocker.join("child.md"), &mut link_unsup)
            .expect_err("Unsupported fallback under regular file must fail");
    #[cfg(unix)]
    assert!(
        err_child.contains("Failed to inspect copy destination"),
        "{err_child}"
    );
    #[cfg(not(unix))]
    assert!(!err_child.is_empty(), "{err_child}");

    // L169-172: PermissionDenied error propagates with exclusive copy context.
    let mut link_denied =
        |_: &Path, _: &Path| Err(std::io::Error::from(ErrorKind::PermissionDenied));
    let err_perm = commit_exclusive_staged_dyn(&mut s2, &dest_file, &mut link_denied)
        .expect_err("PermissionDenied must fail");
    assert!(
        err_perm.contains("Failed to create exclusive copy"),
        "{err_perm}"
    );

    crate::fs_scope::with_test_scope_override(false, None, || {
        // L237-239: do_copy_directory rejects a regular file source.
        let err_not_dir = do_copy_directory(
            &blocker.to_string_lossy(),
            &root.join("out_not_dir").to_string_lossy(),
        )
        .expect_err("regular file source must fail");
        assert!(err_not_dir.contains("is not a directory"), "{err_not_dir}");

        // L243-248: do_copy_directory rejects self-contained destination inside source.
        let src_tree = root.join("src_tree");
        fs::create_dir_all(&src_tree).expect("mkdir src_tree");
        let err_self = do_copy_directory(
            &src_tree.to_string_lossy(),
            &src_tree.join("nested").to_string_lossy(),
        )
        .expect_err("copying dir into itself must fail");
        assert!(err_self.contains("into itself"), "{err_self}");

        // L264-268: copy_recursive_with_limit enforces MAX_COPY_DIR_DEPTH.
        let mut copied = Vec::new();
        let err_depth = copy_recursive_with_limit(
            &src_tree,
            &root.join("out_depth"),
            &mut copied,
            MAX_COPY_DIR_DEPTH + 1,
            10,
        )
        .expect_err("exceeding max copy depth must fail");
        assert!(err_depth.contains("maximum depth"), "{err_depth}");

        // L323-325: src file `a.md` committed over pre-created dest directory `a.md` fails commit.
        let src_a = root.join("src_a");
        let dst_a = root.join("dst_a");
        fs::create_dir_all(&src_a).expect("mkdir src_a");
        fs::write(src_a.join("a.md"), b"alpha").expect("write a.md");
        fs::create_dir_all(dst_a.join("a.md")).expect("mkdir blocking dst a.md");
        let err_eisdir = copy_recursive_with_limit(&src_a, &dst_a, &mut copied, 0, 10)
            .expect_err("renaming file over directory must fail");
        assert!(
            err_eisdir.contains("Failed to move temp file"),
            "{err_eisdir}"
        );
    });
}

#[test]
fn w3c8_delete_path_locked_retry_outcomes() {
    let _serial = crate::tauri_test_harness::global_test_serial();
    let tmp = TempDir::new("w3c8-delete-retry");
    let target = tmp.path.join("item.md");

    crate::fs_scope::with_test_scope_override(false, None, || {
        // L461-465: transient failure on attempt 0 followed by NotFound on attempt 1 returns Ok.
        let mut attempts = 0usize;
        let mut sleeps = Vec::new();
        let mut ops = DeleteRetryOps {
            peek_is_dir: &mut |_| false,
            remove_file: &mut |_| {
                attempts += 1;
                if attempts == 1 {
                    Err(std::io::Error::from(ErrorKind::PermissionDenied))
                } else {
                    Err(std::io::Error::from(ErrorKind::NotFound))
                }
            },
            remove_dir_all: &mut |_| unreachable!("file path should not call remove_dir_all"),
            is_transient: &mut |e| e.kind() == ErrorKind::PermissionDenied,
            sleep: &mut |d| sleeps.push(d),
        };
        let mut file_checker = |_: &Path, _: &str| Ok(Some(false));
        delete_path_locked_with_ops_and_check(&target, "item.md", &mut ops, &mut file_checker)
            .expect("NotFound on retry treated as deleted");
        assert_eq!(attempts, 2);
        assert_eq!(sleeps, vec![Duration::from_millis(250)]);

        // L466-470 & L477-479: exhaust all 4 transient retries and return last_err.
        let mut attempts2 = 0usize;
        let mut sleeps2 = Vec::new();
        let mut ops2 = DeleteRetryOps {
            peek_is_dir: &mut |_| false,
            remove_file: &mut |_| {
                attempts2 += 1;
                Err(std::io::Error::other("transient busy"))
            },
            remove_dir_all: &mut |_| unreachable!("file path should not call remove_dir_all"),
            is_transient: &mut |_| true,
            sleep: &mut |d| sleeps2.push(d),
        };
        let err_exhaust =
            delete_path_locked_with_ops_and_check(&target, "item.md", &mut ops2, &mut file_checker)
                .expect_err("exhausted retries must return last_err");
        assert!(
            err_exhaust.contains("Failed to delete file"),
            "{err_exhaust}"
        );
        assert!(err_exhaust.contains("transient busy"), "{err_exhaust}");
        assert_eq!(attempts2, 4);
        assert_eq!(
            sleeps2,
            vec![
                Duration::from_millis(250),
                Duration::from_millis(500),
                Duration::from_millis(1000),
            ]
        );

        // L471-474: non-transient error on directory returns explicit directory failure.
        let mut ops3 = DeleteRetryOps {
            peek_is_dir: &mut |_| true,
            remove_file: &mut |_| unreachable!("dir path should not call remove_file"),
            remove_dir_all: &mut |_| Err(std::io::Error::other("dir boom")),
            is_transient: &mut |_| false,
            sleep: &mut |_| unreachable!("non-transient error must not sleep"),
        };
        let mut dir_checker = |_: &Path, _: &str| Ok(Some(true));
        let err_dir =
            delete_path_locked_with_ops_and_check(&target, "item_dir", &mut ops3, &mut dir_checker)
                .expect_err("non-transient dir error must fail");
        assert!(err_dir.contains("Failed to delete directory"), "{err_dir}");
        assert!(err_dir.contains("dir boom"), "{err_dir}");
    });
}

#[cfg(unix)]
#[test]
fn w3c8_unix_remove_regular_file_if_unchanged_enotdir_and_eacces() {
    use std::os::unix::fs::PermissionsExt;

    let tmp = TempDir::new("w3c8-unix-rm");
    let root = &tmp.path;

    // L611: file/child produces ENOTDIR from symlink_metadata.
    let blocker = root.join("blocker.txt");
    fs::write(&blocker, b"not-a-dir").expect("write blocker");
    let err_enotdir = remove_regular_file_if_unchanged(&blocker.join("child.md"), b"x")
        .expect_err("ENOTDIR must fail");
    assert!(!err_enotdir.is_empty(), "{err_enotdir}");

    // L617: matching file inside 0o555 parent fails fs::remove_file with EACCES (skip if root).
    let ro_dir = root.join("ro_dir");
    fs::create_dir_all(&ro_dir).expect("mkdir ro_dir");
    let target = ro_dir.join("locked.md");
    fs::write(&target, b"match").expect("write target");
    fs::set_permissions(&ro_dir, fs::Permissions::from_mode(0o555)).expect("chmod 0555");
    let _ro_guard = ModeGuard {
        path: ro_dir.clone(),
        mode: 0o755,
    };
    let probe = ro_dir.join(".probe");
    if fs::write(&probe, b"x").is_ok() {
        let _ = fs::remove_file(&probe);
    } else {
        let err_eacces = remove_regular_file_if_unchanged(&target, b"match")
            .expect_err("unremovable file in 0o555 parent must fail");
        assert!(!err_eacces.is_empty(), "{err_eacces}");
    }
}

#[test]
fn w3c9_delete_dir_exhausts_four_retries_returns_directory_error() {
    let _serial = crate::tauri_test_harness::global_test_serial();
    let tmp = TempDir::new("w3c9-del-dir-exhaust");
    let target = tmp.path.join("dir_item");

    crate::fs_scope::with_test_scope_override(false, None, || {
        // L477: exhaust all 4 transient retries with was_dir == true.
        let mut attempts = 0usize;
        let mut sleeps = Vec::new();
        let mut ops = DeleteRetryOps {
            peek_is_dir: &mut |_| true,
            remove_file: &mut |_| unreachable!("dir path must not call remove_file"),
            remove_dir_all: &mut |_| {
                attempts += 1;
                Err(std::io::Error::other("dir busy"))
            },
            is_transient: &mut |_| true,
            sleep: &mut |d| sleeps.push(d),
        };
        let mut dir_checker = |_: &Path, _: &str| Ok(Some(true));
        let err =
            delete_path_locked_with_ops_and_check(&target, "dir_item", &mut ops, &mut dir_checker)
                .expect_err("exhausted directory retries must return directory error");
        assert!(err.contains("Failed to delete directory"), "{err}");
        assert!(err.contains("dir busy"), "{err}");
        assert_eq!(attempts, 4);
        assert_eq!(
            sleeps,
            vec![
                Duration::from_millis(250),
                Duration::from_millis(500),
                Duration::from_millis(1000),
            ]
        );
    });
}

#[cfg(unix)]
#[test]
fn w3c10_unix_hard_link_and_rollback_verify_edge_branches() {
    let tmp = TempDir::new("w3c10-unix-transfer");
    let existing = tmp.path.join("still_here.md");
    fs::write(&existing, b"keep").expect("write existing");

    // Non-windows transient delete helper always returns false.
    assert!(!is_windows_transient_delete_error(&std::io::Error::from(
        ErrorKind::PermissionDenied
    )));

    // verify_rollback_target_removed: existing file -> Err("still exists"), ENOTDIR -> Err("Could not verify").
    let err_exists = verify_rollback_target_removed(&existing)
        .expect_err("existing file must fail verify_rollback_target_removed");
    assert!(
        err_exists.contains("still exists after guarded removal"),
        "{err_exists}"
    );
    let err_enotdir = verify_rollback_target_removed(&existing.join("child.md"))
        .expect_err("ENOTDIR path must fail verify_rollback_target_removed");
    assert!(
        err_enotdir.contains("Could not verify removal"),
        "{err_enotdir}"
    );

    #[cfg(not(target_os = "macos"))]
    {
        assert!(is_hard_link_unsupported_error(
            &std::io::Error::from_raw_os_error(95)
        ));
        assert!(is_hard_link_unsupported_error(
            &std::io::Error::from_raw_os_error(38)
        ));
        assert!(is_hard_link_unsupported_error(
            &std::io::Error::from_raw_os_error(31)
        ));
        assert!(!is_hard_link_unsupported_error(
            &std::io::Error::from_raw_os_error(2)
        ));
    }
}
