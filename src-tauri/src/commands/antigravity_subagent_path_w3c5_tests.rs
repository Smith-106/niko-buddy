// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use super::*;

#[cfg(unix)]
struct PathTempGuard(PathBuf);

#[cfg(unix)]
impl PathTempGuard {
    fn new(tag: &str) -> Self {
        let path = std::env::temp_dir().join(format!(
            "nb-subagent-path-w3c5-{tag}-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(&path).expect("mkdir");
        Self(path)
    }
}

#[cfg(unix)]
impl Drop for PathTempGuard {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

#[test]
fn w3c5_reject_unc_verbatim_and_device_prefixes() {
    for raw in [
        r"\\server\share\dir",
        "//server/share/dir",
        r"\\?\C:\workspace",
        r"\\.\pipe\demo",
    ] {
        assert!(
            reject_unc_verbatim_or_device_prefix(raw, Path::new(raw)).is_err(),
            "must reject {raw}"
        );
    }
    assert!(!is_component_prefix_match(
        Path::new("/"),
        Path::new("/tmp/a")
    ));
}

#[cfg(unix)]
mod unix_w3c5 {
    use super::*;
    use std::ffi::OsStr;
    use std::os::unix::ffi::OsStrExt;
    use std::os::unix::fs::PermissionsExt;

    struct ChmodRestore {
        path: PathBuf,
        mode: u32,
    }

    impl Drop for ChmodRestore {
        fn drop(&mut self) {
            let _ =
                std::fs::set_permissions(&self.path, std::fs::Permissions::from_mode(self.mode));
        }
    }

    #[test]
    fn w3c5_unix_case_sensitivity_and_symlink_ancestor_rejected() {
        let tmp = PathTempGuard::new("case-sym");
        let real_root = tmp.0.join("Root");
        let real_child = real_root.join("child");
        std::fs::create_dir_all(&real_child).expect("mkdir child");
        let lower_root = tmp.0.join("root");

        // On Unix path segment keys are case-sensitive.
        assert!(!is_component_prefix_match(&lower_root, &real_child));
        assert!(is_component_prefix_match(&real_root, &real_child));

        let sym_parent = tmp.0.join("sym-parent");
        std::os::unix::fs::symlink(&real_root, &sym_parent).expect("symlink parent");
        let via_sym = sym_parent.join("child");
        let store = TrustedWorkspacesStore::in_memory_with_protected_dirs(vec![]);
        let _ = store
            .add_root(&tmp.0.to_string_lossy())
            .expect("trust temp root");
        assert!(
            resolve_subagent_cwd(Some(&via_sym.to_string_lossy()), Some(&store), None).is_err()
        );
    }

    #[test]
    fn w3c5_unix_non_utf8_and_unreadable_dir_fail_closed() {
        let tmp = PathTempGuard::new("perm-utf8");
        let real_child = tmp.0.join("child");
        std::fs::create_dir_all(&real_child).expect("mkdir child");
        let canon_child =
            strip_verbatim_prefix(&std::fs::canonicalize(&real_child).expect("canon child"));

        // Non-UTF-8 active project root is rejected cleanly.
        let bad_utf8_path = tmp.0.join(OsStr::from_bytes(b"dir-\xfe\xff-w3c5"));
        if std::fs::create_dir(&bad_utf8_path).is_ok() {
            assert!(!is_under_verified_active_project_root(
                &real_child,
                &canon_child,
                Some(&bad_utf8_path)
            ));
        }

        // Unreadable parent directory (0o000): skip cleanly if running as root.
        let locked_dir = tmp.0.join("locked");
        let inner = locked_dir.join("inner");
        std::fs::create_dir_all(&inner).expect("mkdir inner");
        let orig_mode = std::fs::metadata(&locked_dir)
            .expect("stat locked")
            .permissions()
            .mode();
        std::fs::set_permissions(&locked_dir, std::fs::Permissions::from_mode(0o000))
            .expect("chmod 000");
        let _restore = ChmodRestore {
            path: locked_dir.clone(),
            mode: orig_mode,
        };

        // Probe whether chmod actually blocks access (root bypasses DAC checks).
        if std::fs::metadata(&inner).is_err() {
            let store = TrustedWorkspacesStore::in_memory_with_protected_dirs(vec![]);
            let _ = store
                .add_root(&tmp.0.to_string_lossy())
                .expect("trust temp root");
            let err = resolve_subagent_cwd(Some(&inner.to_string_lossy()), Some(&store), None)
                .expect_err("inaccessible directory must fail closed");
            assert!(
                err.contains("failed to inspect")
                    || err.contains("Permission denied")
                    || err.contains("not a directory")
                    || err.contains("FS_SCOPE_DENIED"),
                "got: {err}"
            );
            assert!(!is_under_verified_active_project_root(
                &real_child,
                &canon_child,
                Some(&inner)
            ));
        }
    }
}
