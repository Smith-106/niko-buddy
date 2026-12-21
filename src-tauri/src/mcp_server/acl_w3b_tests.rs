// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use super::*;
use std::path::PathBuf;

struct TempDirGuard(PathBuf);

impl TempDirGuard {
    fn new(tag: &str) -> Self {
        let path = std::env::temp_dir().join(format!(
            "nb-acl-w3b-{tag}-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(&path).expect("create temp dir");
        Self(path)
    }
}

impl Drop for TempDirGuard {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

#[test]
fn w3b_acl_error_paths_and_cross_platform_roundtrip() {
    let dir = TempDirGuard::new("errors");

    // 1) create_restricted_file_exclusive creates nested parents, writes bytes, returns false on duplicate
    let nested = dir.0.join("nested").join("deep").join("secret.bin");
    assert!(create_restricted_file_exclusive(&nested, b"v1").unwrap());
    assert!(!create_restricted_file_exclusive(&nested, b"v2").unwrap());
    assert_eq!(std::fs::read(&nested).unwrap(), b"v1");

    // 2) Parent blocked by regular file triggers parent creation errors
    let blocker = dir.0.join("blocker");
    std::fs::write(&blocker, b"file").unwrap();
    let blocked_target = blocker.join("child.json");
    let err_excl = create_restricted_file_exclusive(&blocked_target, b"x").unwrap_err();
    assert!(
        err_excl.contains("Failed to create parent directory"),
        "{err_excl}"
    );
    let err_atomic = write_restricted_file_atomic(&blocked_target, b"x").unwrap_err();
    assert!(
        err_atomic.contains("Failed to create parent directory"),
        "{err_atomic}"
    );

    // 3) Target path without parent directory fails closed
    let err_no_parent = write_restricted_file_atomic(Path::new("bare.json"), b"x").unwrap_err();
    assert!(
        err_no_parent.contains("no parent directory"),
        "{err_no_parent}"
    );

    // 4) Atomic write roundtrip + replace failure when target is a directory
    let ok_file = dir.0.join("cfg.json");
    write_restricted_file_atomic(&ok_file, b"{\"a\":1}").unwrap();
    write_restricted_file_atomic(&ok_file, b"{\"a\":2}").unwrap();
    assert_eq!(std::fs::read(&ok_file).unwrap(), b"{\"a\":2}");

    let dir_target = dir.0.join("target-is-dir");
    std::fs::create_dir_all(&dir_target).unwrap();
    assert!(write_restricted_file_atomic(&dir_target, b"x").is_err());

    // 5) restrict_file_to_current_user fails on missing file
    let missing = dir.0.join("does-not-exist.json");
    assert!(restrict_file_to_current_user(&missing).is_err());

    // 6) replace_file_with_retry fails when source does not exist
    assert!(replace_file_with_retry(&dir.0.join("no-src"), &dir.0.join("dst")).is_err());
}

#[cfg(unix)]
#[test]
fn w3b_acl_unix_sets_mode_0600_and_handles_existing_dir() {
    use std::os::unix::fs::PermissionsExt;

    let dir = TempDirGuard::new("unix-mode");
    let excl = dir.0.join("excl.secret");
    assert!(create_restricted_file_exclusive(&excl, b"abc").unwrap());
    let excl_mode = std::fs::metadata(&excl).unwrap().permissions().mode() & 0o777;
    assert_eq!(excl_mode, 0o600);

    let atomic = dir.0.join("atomic.json");
    write_restricted_file_atomic(&atomic, b"{}").unwrap();
    let atomic_mode = std::fs::metadata(&atomic).unwrap().permissions().mode() & 0o777;
    assert_eq!(atomic_mode, 0o600);

    std::fs::set_permissions(&atomic, std::fs::Permissions::from_mode(0o644)).unwrap();
    restrict_file_to_current_user(&atomic).unwrap();
    let fixed_mode = std::fs::metadata(&atomic).unwrap().permissions().mode() & 0o777;
    assert_eq!(fixed_mode, 0o600);

    // Existing directory returns Ok(false) (AlreadyExists)
    let sub_dir = dir.0.join("sub");
    std::fs::create_dir_all(&sub_dir).unwrap();
    assert!(!create_restricted_file_exclusive(&sub_dir, b"x").unwrap());

    // Open restricted file fails under a non-existent directory
    assert!(open_new_restricted_file(&dir.0.join("missing/file")).is_err());

    // Read-only directory triggers open_new_restricted_file failure in exclusive & atomic writes (L22/L57).
    let ro_dir = dir.0.join("ro");
    std::fs::create_dir_all(&ro_dir).unwrap();
    let orig_mode = std::fs::metadata(&ro_dir).unwrap().permissions().mode();
    struct RestoreMode(PathBuf, u32);
    impl Drop for RestoreMode {
        fn drop(&mut self) {
            let _ = std::fs::set_permissions(&self.0, std::fs::Permissions::from_mode(self.1));
        }
    }
    let _restore = RestoreMode(ro_dir.clone(), orig_mode);
    std::fs::set_permissions(&ro_dir, std::fs::Permissions::from_mode(0o555)).unwrap();
    let probe = ro_dir.join("probe.tmp");
    if std::fs::write(&probe, b"p").is_err() {
        assert!(create_restricted_file_exclusive(&ro_dir.join("a.secret"), b"x").is_err());
        assert!(write_restricted_file_atomic(&ro_dir.join("b.json"), b"{}").is_err());
    } else {
        let _ = std::fs::remove_file(&probe);
    }
}

#[cfg(windows)]
#[test]
fn w3b_acl_windows_guards_and_error_paths() {
    let dir = TempDirGuard::new("win-extra");
    // Creating a restricted file under a missing directory returns Err (ERROR_PATH_NOT_FOUND)
    assert!(open_new_restricted_file(&dir.0.join("missing").join("secret.bin")).is_err());

    // Dropping invalid/null guards must be safe no-ops
    let _null_handle = OwnedHandle(windows::Win32::Foundation::INVALID_HANDLE_VALUE);
    let _null_alloc = OwnedLocalAlloc(std::ptr::null_mut());

    // current_user_sid_string returns a non-empty SID starting with "S-"
    let sid = current_user_sid_string().expect("current user SID");
    assert!(sid.starts_with("S-"), "{sid}");
}
