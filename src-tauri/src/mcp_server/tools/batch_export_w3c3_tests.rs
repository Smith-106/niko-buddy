// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use super::*;

struct TempDirGuard(PathBuf);

impl TempDirGuard {
    fn new(tag: &str) -> Self {
        let dir = std::env::temp_dir().join(format!(
            "nb-batch-export-w3c3-{tag}-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(&dir).expect("mkdir");
        Self(dir)
    }

    fn path(&self) -> &Path {
        &self.0
    }
}

impl Drop for TempDirGuard {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

#[test]
fn w3c3_resolve_controlled_export_path_defaults_curdir_and_reserved_name() {
    let tmp = TempDirGuard::new("ctrl");
    let root = crate::mcp_server::writes::canonical_project(tmp.path()).expect("canon");
    let exports_dir = root.join("backups").join("exports");
    std::fs::create_dir_all(&exports_dir).expect("mkdir exports");

    let default_path = resolve_controlled_export_path(&root, None).expect("default zip path");
    assert!(default_path.starts_with(&exports_dir));
    assert_eq!(
        default_path.extension().and_then(|e| e.to_str()),
        Some("zip")
    );

    let rel_cur = resolve_controlled_export_path(&root, Some("./sub/backup.zip"))
        .expect("relative curdir zip path");
    assert_eq!(rel_cur, exports_dir.join("sub").join("backup.zip"));

    // Component::CurDir inside absolute controlled path exercises `_ => None` filter arm.
    let abs_cur = exports_dir.join(".").join("nested").join("abs.zip");
    let resolved_abs =
        resolve_absolute_export_path(&root, &exports_dir, &abs_cur.to_string_lossy(), &abs_cur)
            .expect("abs curdir resolved");
    assert_eq!(resolved_abs, exports_dir.join("nested").join("abs.zip"));

    assert!(verify_export_target_filename_and_freshness(&exports_dir.join("CON.zip")).is_err());

    let missing_proj = tmp.path().join("no-such-project");
    assert!(resolve_controlled_export_path(&missing_proj, None).is_err());
}

#[cfg(unix)]
#[test]
fn w3c3_unix_symlink_to_root_inside_project_is_rejected() {
    let tmp = TempDirGuard::new("loop-root");
    let root = crate::mcp_server::writes::canonical_project(tmp.path()).expect("canon");
    let exports_dir = root.join("backups").join("exports");
    std::fs::create_dir_all(&exports_dir).expect("mkdir exports");

    let loop_link = root.join("loop-root");
    std::os::unix::fs::symlink(&root, &loop_link).expect("symlink to root");
    let via_loop = loop_link.join("backups").join("exports").join("out.zip");

    let err =
        resolve_absolute_export_path(&root, &exports_dir, &via_loop.to_string_lossy(), &via_loop)
            .expect_err("symlink to project root must be rejected");
    assert_eq!(err.code, crate::mcp_server::protocol::PERMISSION_DENIED);
}

#[test]
fn w3c4_batch_export_missing_parent_and_enotdir_guards() {
    let tmp = TempDirGuard::new("w3c4");
    let root = crate::mcp_server::writes::canonical_project(tmp.path()).expect("canon");
    let exports_dir = root.join("backups").join("exports");
    std::fs::create_dir_all(&exports_dir).expect("mkdir exports");

    // Path without valid file_name (root directory) triggers L273 invalid_params.
    #[cfg(not(windows))]
    let root_only = Path::new("/");
    #[cfg(windows)]
    let root_only = Path::new(r"C:\");
    let err_root =
        resolve_absolute_export_path(&root, &exports_dir, &root_only.to_string_lossy(), root_only)
            .expect_err("filesystem root must be rejected");
    assert_eq!(err_root.code, crate::mcp_server::protocol::INVALID_PARAMS);

    // Regular file as parent triggers symlink_metadata error (ENOTDIR on Unix).
    let file_blocker = exports_dir.join("blocker");
    std::fs::write(&file_blocker, b"x").expect("write blocker");
    let under_file_zip = file_blocker.join("sub").join("out.zip");
    assert!(resolve_absolute_export_path(
        &root,
        &exports_dir,
        &under_file_zip.to_string_lossy(),
        &under_file_zip,
    )
    .is_err());
    #[cfg(unix)]
    assert!(verify_export_target_filename_and_freshness(&file_blocker.join("out.zip")).is_err());
}

#[cfg(unix)]
#[test]
fn w3c4_unix_batch_export_non_utf8_and_unreadable_dir() {
    use std::ffi::OsString;
    use std::os::unix::ffi::OsStringExt;
    use std::os::unix::fs::PermissionsExt;

    let tmp = TempDirGuard::new("w3c4-unix");
    let root = crate::mcp_server::writes::canonical_project(tmp.path()).expect("canon");
    let exports_dir = root.join("backups").join("exports");
    std::fs::create_dir_all(&exports_dir).expect("mkdir exports");

    // Non-UTF-8 filename fails verify_export_target_filename_and_freshness (L387).
    let non_utf8 = exports_dir.join(OsString::from_vec(vec![0xff, 0xfe, b'.', b'z', b'i', b'p']));
    assert_eq!(
        verify_export_target_filename_and_freshness(&non_utf8)
            .expect_err("non-utf8 filename must fail")
            .code,
        crate::mcp_server::protocol::INVALID_PARAMS
    );

    // Unreadable subdir (chmod 000, skipped if root) hits verify_controlled_subdir_chain L199.
    let locked = exports_dir.join("locked");
    std::fs::create_dir_all(&locked).expect("mkdir locked");
    let orig_mode = std::fs::metadata(&locked)
        .expect("meta")
        .permissions()
        .mode();
    struct RestoreMode(PathBuf, u32);
    impl Drop for RestoreMode {
        fn drop(&mut self) {
            let _ = std::fs::set_permissions(&self.0, std::fs::Permissions::from_mode(self.1));
        }
    }
    let _restore = RestoreMode(locked.clone(), orig_mode);
    std::fs::set_permissions(&locked, std::fs::Permissions::from_mode(0o000)).expect("chmod 000");
    if std::fs::read_dir(&locked).is_err() {
        let chain = [
            std::ffi::OsStr::new("locked"),
            std::ffi::OsStr::new("child"),
        ];
        assert!(verify_controlled_subdir_chain(&exports_dir, &chain).is_err());
    }
}
