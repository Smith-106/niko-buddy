// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use super::*;

struct TempDir {
    path: PathBuf,
}

impl TempDir {
    fn new(prefix: &str) -> Self {
        let raw = std::env::temp_dir().join(format!(
            "nb-fs-transfer-w3c3-{prefix}-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4().simple()
        ));
        fs::create_dir_all(&raw).expect("create temp dir");
        let canon = fs::canonicalize(&raw).unwrap_or(raw);
        let path = crate::mcp_server::trusted_workspaces::strip_verbatim_prefix(&canon);
        Self { path }
    }

    fn path(&self) -> &Path {
        &self.path
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.path);
    }
}

#[test]
fn commit_exclusive_staged_dyn_covers_ok_collision_fallback_and_errors() {
    let tmp = TempDir::new("commit-dyn");
    let root = tmp.path();
    let existing_file = root.join("exists.md");
    let existing_dir = root.join("dir");
    fs::write(&existing_file, "keep").expect("write existing");
    fs::create_dir_all(&existing_dir).expect("mkdir dir");

    // Ok(()) links cleanly.
    let ok_dest = root.join("linked.md");
    let mut staged_ok =
        StagedBytes::prepare_from_reader(&ok_dest, std::io::Cursor::new(b"data"), None)
            .expect("stage ok");
    let mut link_ok = |from: &Path, to: &Path| fs::hard_link(from, to);
    commit_exclusive_staged_dyn(&mut staged_ok, &ok_dest, &mut link_ok).expect("link ok");
    assert_eq!(fs::read_to_string(&ok_dest).unwrap(), "data");

    // AlreadyExists on regular file -> Ok(()).
    let mut staged_ae =
        StagedBytes::prepare_from_reader(&existing_file, std::io::Cursor::new(b"new"), None)
            .expect("stage ae");
    let mut link_ae = |_: &Path, _: &Path| Err(std::io::Error::from(ErrorKind::AlreadyExists));
    commit_exclusive_staged_dyn(&mut staged_ae, &existing_file, &mut link_ae)
        .expect("already exists regular file ok");
    assert_eq!(fs::read_to_string(&existing_file).unwrap(), "keep");

    // AlreadyExists on directory -> Err.
    let mut staged_ae_dir = StagedBytes::prepare_from_reader(
        &existing_dir.join("tmp"),
        std::io::Cursor::new(b"new"),
        None,
    )
    .expect("stage ae dir");
    assert!(commit_exclusive_staged_dyn(&mut staged_ae_dir, &existing_dir, &mut link_ae).is_err());

    // Unsupported fallback: missing target commits via rename.
    let fb_missing = root.join("fb_missing.md");
    let mut staged_fb =
        StagedBytes::prepare_from_reader(&fb_missing, std::io::Cursor::new(b"fb"), None)
            .expect("stage fb");
    let mut link_unsup = |_: &Path, _: &Path| Err(std::io::Error::from(ErrorKind::Unsupported));
    commit_exclusive_staged_dyn(&mut staged_fb, &fb_missing, &mut link_unsup)
        .expect("fallback rename ok");
    assert_eq!(fs::read_to_string(&fb_missing).unwrap(), "fb");

    // Unsupported fallback: existing regular file returns Ok(()), existing dir returns Err.
    let mut staged_fb_file =
        StagedBytes::prepare_from_reader(&existing_file, std::io::Cursor::new(b"x"), None)
            .expect("stage fb file");
    commit_exclusive_staged_dyn(&mut staged_fb_file, &existing_file, &mut link_unsup)
        .expect("fallback existing regular file ok");
    let mut staged_fb_dir = StagedBytes::prepare_from_reader(
        &existing_dir.join("tmp2"),
        std::io::Cursor::new(b"x"),
        None,
    )
    .expect("stage fb dir");
    assert!(
        commit_exclusive_staged_dyn(&mut staged_fb_dir, &existing_dir, &mut link_unsup).is_err()
    );

    // Other hard_link error propagates directly.
    let perm_dest = root.join("perm.md");
    let mut staged_perm =
        StagedBytes::prepare_from_reader(&perm_dest, std::io::Cursor::new(b"x"), None)
            .expect("stage perm");
    let mut link_perm = |_: &Path, _: &Path| Err(std::io::Error::from(ErrorKind::PermissionDenied));
    let err = commit_exclusive_staged_dyn(&mut staged_perm, &perm_dest, &mut link_perm)
        .expect_err("permission denied must err");
    assert!(err.contains("Failed to create exclusive copy"), "{err}");
}

#[test]
fn copy_file_and_dir_cover_missing_src_parent_is_file_and_dest_collisions() {
    let tmp = TempDir::new("collisions");
    let root = tmp.path();
    let src_file = root.join("src.md");
    fs::write(&src_file, "body").expect("write src");
    let src_str = src_file.to_string_lossy().into_owned();

    // Missing source must not create missing destination parent dir.
    let missing_src = root.join("absent.md");
    let uncreated_parent = root.join("should-not-exist");
    let uncreated_dest = uncreated_parent.join("out.md");
    for exclusive in [false, true] {
        assert!(do_copy_file(
            &missing_src.to_string_lossy(),
            &uncreated_dest.to_string_lossy(),
            exclusive,
        )
        .is_err());
        assert!(!uncreated_parent.exists());
    }

    // Destination parent is a regular file -> fails in both modes.
    let parent_file = root.join("blocker.txt");
    fs::write(&parent_file, "not-dir").expect("write blocker");
    let under_file = parent_file.join("child.md");
    for exclusive in [false, true] {
        assert!(do_copy_file(&src_str, &under_file.to_string_lossy(), exclusive).is_err());
    }

    // Destination is an existing directory -> fails in both modes.
    let dest_dir = root.join("existing_dir");
    fs::create_dir_all(&dest_dir).expect("mkdir dest_dir");
    for exclusive in [false, true] {
        assert!(do_copy_file(&src_str, &dest_dir.to_string_lossy(), exclusive).is_err());
    }

    // copy_directory: destination has regular file where source has subdir.
    let src_tree = root.join("tree");
    fs::create_dir_all(src_tree.join("sub")).expect("mkdir src sub");
    fs::write(src_tree.join("sub").join("leaf.md"), "leaf").expect("write leaf");
    let dest_file_collision = root.join("dest_file_col");
    fs::create_dir_all(&dest_file_collision).expect("mkdir dest_file_col");
    fs::write(dest_file_collision.join("sub"), "file-not-dir").expect("write colliding file");
    assert!(do_copy_directory(
        &src_tree.to_string_lossy(),
        &dest_file_collision.to_string_lossy(),
    )
    .is_err());

    // copy_directory: destination has directory where source has regular file.
    fs::write(src_tree.join("note.md"), "note").expect("write note");
    let dest_dir_collision = root.join("dest_dir_col");
    fs::create_dir_all(dest_dir_collision.join("note.md")).expect("mkdir colliding dir");
    assert!(do_copy_directory(
        &src_tree.to_string_lossy(),
        &dest_dir_collision.to_string_lossy(),
    )
    .is_err());
}

#[test]
fn delete_path_locked_with_ops_covers_upgrade_vanish_transient_and_exhaustion() {
    let tmp = TempDir::new("del-ops");
    let root = tmp.path();

    // 1. Lock upgrade: peek_is_dir lies (false) for a real directory -> upgrades to Global lock.
    let dir = root.join("upgrade_dir");
    fs::create_dir_all(dir.join("inner")).expect("mkdir inner");
    let mut peek_false = |_: &Path| false;
    let mut rm_file = |p: &Path| fs::remove_file(p);
    let mut rm_dir = |p: &Path| fs::remove_dir_all(p);
    let mut no_transient = |_: &std::io::Error| false;
    let mut noop_sleep = |_: Duration| {};
    let mut ops_upgrade = DeleteRetryOps {
        peek_is_dir: &mut peek_false,
        remove_file: &mut rm_file,
        remove_dir_all: &mut rm_dir,
        is_transient: &mut no_transient,
        sleep: &mut noop_sleep,
    };
    delete_path_locked_with_ops(&dir, "upgrade_dir", &mut ops_upgrade).expect("upgrade ok");
    assert!(!dir.exists());

    // 2. Transient failure on attempt 0, file vanishes during sleep -> attempt 1 returns Ok(()).
    let vanish_file = root.join("vanish.md");
    fs::write(&vanish_file, "bye").expect("write vanish");
    let vanish_clone = vanish_file.clone();
    let mut peek_f = |_: &Path| false;
    let mut rm_transient = |_: &Path| Err(std::io::Error::from(ErrorKind::PermissionDenied));
    let mut rm_dir_unused = |p: &Path| fs::remove_dir_all(p);
    let mut all_transient = |e: &std::io::Error| e.kind() == ErrorKind::PermissionDenied;
    let mut delete_on_sleep = |_: Duration| {
        let _ = fs::remove_file(&vanish_clone);
    };
    let mut ops_vanish = DeleteRetryOps {
        peek_is_dir: &mut peek_f,
        remove_file: &mut rm_transient,
        remove_dir_all: &mut rm_dir_unused,
        is_transient: &mut all_transient,
        sleep: &mut delete_on_sleep,
    };
    delete_path_locked_with_ops(&vanish_file, "vanish.md", &mut ops_vanish)
        .expect("vanished target succeeds");

    // 3. Transient failure on attempt 0, NotFound from remove_file on attempt 1 -> Ok(()).
    let nf_file = root.join("nf.md");
    fs::write(&nf_file, "nf").expect("write nf");
    let mut attempts = 0usize;
    let mut rm_then_nf = |_: &Path| {
        attempts += 1;
        if attempts == 1 {
            Err(std::io::Error::from(ErrorKind::PermissionDenied))
        } else {
            Err(std::io::Error::from(ErrorKind::NotFound))
        }
    };
    let mut peek_nf = |_: &Path| false;
    let mut rm_dir_nf = |p: &Path| fs::remove_dir_all(p);
    let mut trans_nf = |e: &std::io::Error| e.kind() == ErrorKind::PermissionDenied;
    let mut sleep_nf = |_: Duration| {};
    let mut ops_nf = DeleteRetryOps {
        peek_is_dir: &mut peek_nf,
        remove_file: &mut rm_then_nf,
        remove_dir_all: &mut rm_dir_nf,
        is_transient: &mut trans_nf,
        sleep: &mut sleep_nf,
    };
    delete_path_locked_with_ops(&nf_file, "nf.md", &mut ops_nf).expect("not found retry ok");
    assert_eq!(attempts, 2);

    // 4. Exhausted transient retries (4 attempts, 3 backoff sleeps).
    let stuck_file = root.join("stuck.md");
    fs::write(&stuck_file, "stuck").expect("write stuck");
    let mut delays = Vec::new();
    let mut peek_s = |_: &Path| false;
    let mut rm_s = |_: &Path| Err(std::io::Error::from(ErrorKind::PermissionDenied));
    let mut rm_dir_s = |p: &Path| fs::remove_dir_all(p);
    let mut trans_s = |e: &std::io::Error| e.kind() == ErrorKind::PermissionDenied;
    let mut record_sleep = |d: Duration| delays.push(d.as_millis() as u64);
    let mut ops_stuck = DeleteRetryOps {
        peek_is_dir: &mut peek_s,
        remove_file: &mut rm_s,
        remove_dir_all: &mut rm_dir_s,
        is_transient: &mut trans_s,
        sleep: &mut record_sleep,
    };
    let err = delete_path_locked_with_ops(&stuck_file, "stuck.md", &mut ops_stuck)
        .expect_err("exhausted retries must err");
    assert!(err.contains("Failed to delete file 'stuck.md'"), "{err}");
    assert_eq!(delays, vec![250, 500, 1000]);

    // 5. Non-transient directory delete error reports "Failed to delete directory".
    let err_dir = root.join("err_dir");
    fs::create_dir_all(&err_dir).expect("mkdir err_dir");
    let mut peek_d = |_: &Path| true;
    let mut rm_f_unused = |p: &Path| fs::remove_file(p);
    let mut rm_d_err = |_: &Path| Err(std::io::Error::other("disk busy"));
    let mut no_trans_d = |_: &std::io::Error| false;
    let mut sleep_d = |_: Duration| {};
    let mut ops_dir = DeleteRetryOps {
        peek_is_dir: &mut peek_d,
        remove_file: &mut rm_f_unused,
        remove_dir_all: &mut rm_d_err,
        is_transient: &mut no_trans_d,
        sleep: &mut sleep_d,
    };
    let err_dir_msg = delete_path_locked_with_ops(&err_dir, "err_dir", &mut ops_dir)
        .expect_err("dir error must fail");
    assert!(
        err_dir_msg.contains("Failed to delete directory 'err_dir'"),
        "{err_dir_msg}"
    );
}

#[tokio::test]
async fn transfer_commands_fail_closed_when_app_locked() {
    let _locked = crate::app_lock::TestLockedAppGuard::locked_async().await;
    let tmp = TempDir::new("locked");
    let src = tmp.path().join("src.md");
    let dst = tmp.path().join("dst.md");
    let src_dir = tmp.path().join("src_dir");
    let dst_dir = tmp.path().join("dst_dir");
    fs::write(&src, "data").expect("write src");
    fs::create_dir_all(&src_dir).expect("mkdir src_dir");

    assert!(do_copy_file(&src.to_string_lossy(), &dst.to_string_lossy(), false).is_err());
    assert!(do_copy_directory(&src_dir.to_string_lossy(), &dst_dir.to_string_lossy()).is_err());
    assert!(do_delete_file(&src.to_string_lossy()).is_err());
    assert!(do_delete_file_if_unchanged(&src.to_string_lossy(), "data").is_err());
    assert!(src.exists());
    assert!(!dst.exists());
}

#[cfg(unix)]
#[test]
fn fs_transfer_unix_symlinks_and_unreadable_entries() {
    use std::os::unix::fs::{symlink, PermissionsExt};

    let tmp = TempDir::new("unix-sym");
    let root = tmp.path();
    let real_file = root.join("real.md");
    let link_file = root.join("link.md");
    let dest = root.join("dest.md");
    fs::write(&real_file, "real").expect("write real");
    symlink(&real_file, &link_file).expect("symlink file");

    // Copy from or to symlink rejected by guard_fs_path / resolve_copy_dest_path.
    assert!(do_copy_file(&link_file.to_string_lossy(), &dest.to_string_lossy(), false).is_err());
    assert!(do_copy_file(
        &real_file.to_string_lossy(),
        &link_file.to_string_lossy(),
        false
    )
    .is_err());
    assert!(do_copy_file(
        &real_file.to_string_lossy(),
        &link_file.to_string_lossy(),
        true
    )
    .is_err());

    // Dangling symlink rejected by resolve_copy_dest_path.
    let dangling = root.join("dangling.md");
    symlink(root.join("nonexistent"), &dangling).expect("symlink dangling");
    assert!(resolve_copy_dest_path(&dangling).is_err());
    assert!(resolve_copy_dest_path(&dangling.join("child.md")).is_err());

    // Unreadable source file inside copy_directory fails cleanly (skip when running as root).
    let src_dir = root.join("src_unreadable");
    fs::create_dir_all(&src_dir).expect("mkdir src_unreadable");
    let secret = src_dir.join("secret.md");
    fs::write(&secret, "hidden").expect("write secret");
    fs::set_permissions(&secret, fs::Permissions::from_mode(0o000)).expect("chmod 000");
    if fs::File::open(&secret).is_err() {
        assert!(do_copy_directory(
            &src_dir.to_string_lossy(),
            &root.join("out_unreadable").to_string_lossy(),
        )
        .is_err());
    }
    let _ = fs::set_permissions(&secret, fs::Permissions::from_mode(0o644));
}

#[test]
fn w3c4_transfer_inspect_errors_and_bare_root_dest() {
    let tmp = TempDir::new("w3c4-errors");
    let root = tmp.path();
    let src = root.join("src.md");
    fs::write(&src, "payload").expect("write src");

    // Cross-platform non-NotFound inspection errors via NUL byte (InvalidInput).
    let nul_path = Path::new("bad\0path");
    let err_chk = check_target_not_symlink_or_reparse(nul_path, "inspect")
        .expect_err("NUL path must fail inspect");
    assert!(err_chk.contains("Failed to inspect"), "{err_chk}");

    let err_res = resolve_copy_dest_path(nul_path).expect_err("NUL path must fail resolve");
    assert!(
        err_res.contains("Failed to inspect copy destination"),
        "{err_res}"
    );

    let err_ver = verify_rollback_target_removed(nul_path).expect_err("NUL path must fail verify");
    assert!(err_ver.contains("Could not verify removal of"), "{err_ver}");

    // commit_exclusive_staged_dyn Unsupported fallback with non-NotFound inspect error.
    let mut staged =
        StagedBytes::prepare_from_reader(&root.join("stage.md"), std::io::Cursor::new(b"x"), None)
            .expect("stage");
    let mut link_unsup = |_: &Path, _: &Path| Err(std::io::Error::from(ErrorKind::Unsupported));
    let err_fb = commit_exclusive_staged_dyn(&mut staged, nul_path, &mut link_unsup)
        .expect_err("NUL dest in unsupported fallback must err");
    assert!(
        err_fb.contains("Failed to inspect copy destination"),
        "{err_fb}"
    );

    // Root path without file_name is rejected in both overwrite and exclusive modes
    // (by fs_scope's default-deny before/or by the defensive no-file-name / write-authority check).
    let fs_root = if cfg!(windows) { "C:/" } else { "/" };
    crate::fs_scope::with_test_scope_override(false, None, || {
        let err_ow = do_copy_file(&src.to_string_lossy(), fs_root, false)
            .expect_err("root destination must fail");
        assert!(
            err_ow.contains("no file name")
                || err_ow.contains("Write authority")
                || err_ow.contains("FS_SCOPE_DENIED"),
            "{err_ow}"
        );
        let err_ex = do_copy_file(&src.to_string_lossy(), fs_root, true)
            .expect_err("exclusive root destination must fail");
        assert!(
            err_ex.contains("no file name")
                || err_ex.contains("Write authority")
                || err_ex.contains("FS_SCOPE_DENIED"),
            "{err_ex}"
        );
    });
}

#[cfg(unix)]
#[test]
fn w3c4_transfer_unix_readonly_dest_dir_and_copy_file_enotdir() {
    use std::os::unix::fs::PermissionsExt;

    struct DirModeRestore {
        path: PathBuf,
        mode: u32,
    }
    impl Drop for DirModeRestore {
        fn drop(&mut self) {
            let _ = fs::set_permissions(&self.path, fs::Permissions::from_mode(self.mode));
        }
    }

    let tmp = TempDir::new("w3c4-unix");
    let root = tmp.path();
    let src = root.join("src.md");
    fs::write(&src, "hello").expect("write src");

    // Regular file parent triggers ENOTDIR inspection error in exclusive copy.
    let blocker = root.join("blocker.txt");
    fs::write(&blocker, "not-dir").expect("write blocker");
    let err_enotdir = do_copy_file(
        &src.to_string_lossy(),
        &blocker.join("child.md").to_string_lossy(),
        true,
    )
    .expect_err("ENOTDIR exclusive copy must err");
    assert!(
        err_enotdir.contains("Failed to inspect copy destination")
            || err_enotdir.contains("不是目录")
            || err_enotdir.to_ascii_lowercase().contains("not a directory")
            || err_enotdir.contains("Failed to create temp file")
            || err_enotdir.contains("FS_SCOPE_DENIED"),
        "{err_enotdir}"
    );

    // Read-only destination dir fails StagedBytes::prepare_from_reader in both modes (skip as root).
    let ro_dir = root.join("ro_dest");
    fs::create_dir_all(&ro_dir).expect("mkdir ro_dest");
    fs::set_permissions(&ro_dir, fs::Permissions::from_mode(0o555)).expect("chmod 0555");
    let _restore = DirModeRestore {
        path: ro_dir.clone(),
        mode: 0o755,
    };
    if fs::File::create(ro_dir.join("probe")).is_err() {
        let dest = ro_dir.join("out.md");
        assert!(do_copy_file(&src.to_string_lossy(), &dest.to_string_lossy(), true).is_err());
        assert!(do_copy_file(&src.to_string_lossy(), &dest.to_string_lossy(), false).is_err());
    }
}
