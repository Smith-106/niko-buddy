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
