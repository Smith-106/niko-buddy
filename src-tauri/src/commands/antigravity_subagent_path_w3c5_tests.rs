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

    #[test]
    fn w3c6_unix_subagent_path_active_root_and_exec_only_ancestor() {
        let tmp = PathTempGuard::new("w3c6-path");
        let root_a = tmp.0.join("root_a");
        let child_a = root_a.join("child");
        let root_b = tmp.0.join("root_b");
        let file_a = tmp.0.join("file.txt");
        std::fs::create_dir_all(&child_a).expect("mkdir child_a");
        std::fs::create_dir_all(&root_b).expect("mkdir root_b");
        std::fs::write(&file_a, b"x").expect("write file_a");
        let canon_child_a =
            strip_verbatim_prefix(&std::fs::canonicalize(&child_a).expect("canon child_a"));

        // path_segment_keys rejects ParentDir and bare root.
        assert!(path_segment_keys(Path::new("/a/../b")).is_none());
        assert!(path_segment_keys(Path::new("/")).is_none());
        assert!(path_segment_keys(Path::new("/a/./b")).is_some());

        // is_under_verified_active_project_root negative arms (L100, L108, L111, L120, L136).
        assert!(!is_under_verified_active_project_root(
            &child_a,
            &canon_child_a,
            None
        ));
        assert!(!is_under_verified_active_project_root(
            &child_a,
            &canon_child_a,
            Some(Path::new(r"\\server\share\root"))
        ));
        assert!(!is_under_verified_active_project_root(
            &child_a,
            &canon_child_a,
            Some(Path::new("/"))
        ));
        assert!(!is_under_verified_active_project_root(
            &child_a,
            &canon_child_a,
            Some(&file_a)
        ));
        assert!(!is_under_verified_active_project_root(
            &child_a,
            &canon_child_a,
            Some(&root_b)
        ));

        // resolve_subagent_cwd accepts child under verified active project root and rejects file.
        assert_eq!(
            resolve_subagent_cwd(Some(&child_a.to_string_lossy()), None, Some(&root_a))
                .expect("child under active root ok"),
            canon_child_a
        );
        assert!(resolve_subagent_cwd(Some(&file_a.to_string_lossy()), None, Some(&tmp.0)).is_err());
        assert!(resolve_subagent_cwd(Some("bad\x07path"), None, None).is_err());
        assert!(
            resolve_subagent_cwd(Some(&root_b.to_string_lossy()), None, Some(&root_a)).is_err()
        );

        // Execute-only ancestor (0o111) where metadata succeeds but canonicalize may fail (skip on root).
        let exec_only = tmp.0.join("exec_only");
        let deep = exec_only.join("deep");
        std::fs::create_dir_all(&deep).expect("mkdir deep");
        let orig = std::fs::metadata(&exec_only)
            .expect("stat exec_only")
            .permissions()
            .mode();
        std::fs::set_permissions(&exec_only, std::fs::Permissions::from_mode(0o111))
            .expect("chmod 111");
        let _restore = ChmodRestore {
            path: exec_only.clone(),
            mode: orig,
        };
        if std::fs::read_dir(&exec_only).is_err() {
            let _ = is_under_verified_active_project_root(&child_a, &canon_child_a, Some(&deep));
            let store = TrustedWorkspacesStore::in_memory_with_protected_dirs(vec![]);
            let _ = store.add_root(&tmp.0.to_string_lossy());
            let _ = resolve_subagent_cwd(Some(&deep.to_string_lossy()), Some(&store), None);
        }
    }

    #[test]
    fn w3c7_unix_subagent_path_fallback_symlink_and_prefix_collision() {
        use std::ffi::OsString;

        struct RestoreEnv {
            key: &'static str,
            prev: Option<OsString>,
        }
        impl Drop for RestoreEnv {
            fn drop(&mut self) {
                match &self.prev {
                    Some(v) => std::env::set_var(self.key, v),
                    None => std::env::remove_var(self.key),
                }
            }
        }

        let _serial = crate::tauri_test_harness::global_test_serial();
        let tmp = PathTempGuard::new("w3c7-path");
        let _r_home = RestoreEnv {
            key: "HOME",
            prev: std::env::var_os("HOME"),
        };
        let _r_xdg = RestoreEnv {
            key: "XDG_CACHE_HOME",
            prev: std::env::var_os("XDG_CACHE_HOME"),
        };
        std::env::set_var("HOME", &tmp.0);
        std::env::set_var("XDG_CACHE_HOME", &tmp.0);

        assert!(resolve_subagent_cwd(None, None, None).is_ok());
        assert!(resolve_subagent_cwd(Some("   "), None, None).is_ok());
        assert!(resolve_subagent_cwd(Some("relative/path"), None, None).is_err());

        let missing = tmp.0.join("does-not-exist-w3c7");
        let missing_err = resolve_subagent_cwd(Some(&missing.to_string_lossy()), None, None)
            .expect_err("missing dir must fail");
        assert!(
            missing_err.contains("failed to inspect"),
            "got: {missing_err}"
        );

        let root = tmp.0.join("root");
        let root_sibling = tmp.0.join("root2");
        std::fs::create_dir_all(&root).expect("mkdir root");
        std::fs::create_dir_all(&root_sibling).expect("mkdir root2");
        let canon_root = strip_verbatim_prefix(&std::fs::canonicalize(&root).expect("canon"));
        let canon_sibling =
            strip_verbatim_prefix(&std::fs::canonicalize(&root_sibling).expect("canon"));

        // Exact root match succeeds; sibling with shared string prefix fails.
        assert!(is_under_verified_active_project_root(
            &root,
            &canon_root,
            Some(&root)
        ));
        assert!(!is_under_verified_active_project_root(
            &root_sibling,
            &canon_sibling,
            Some(&root)
        ));

        // Direct symlink active project root and missing active project root are rejected.
        let sym_root = tmp.0.join("sym-root");
        std::os::unix::fs::symlink(&root, &sym_root).expect("symlink root");
        assert!(!is_under_verified_active_project_root(
            &root,
            &canon_root,
            Some(&sym_root)
        ));
        assert!(!is_under_verified_active_project_root(
            &root,
            &canon_root,
            Some(&missing)
        ));
    }

    #[test]
    fn w3c10_unix_symlink_meta_and_non_utf8_canon_fault_injection() {
        let tmp = PathTempGuard::new("w3c10-sym-utf8");
        let root = tmp.0.join("root");
        let child = root.join("child");
        std::fs::create_dir_all(&child).expect("mkdir child");
        let canon_child =
            strip_verbatim_prefix(&std::fs::canonicalize(&child).expect("canon child"));
        let sym_path = tmp.0.join("sym-target");
        std::os::unix::fs::symlink(&root, &sym_path).expect("symlink");

        let fake_sym_meta = |_p: &Path| std::fs::symlink_metadata(&sym_path);
        // L119: symlink metadata on active_project_root rejected after scope check passes.
        assert!(!is_under_verified_active_project_root_with(
            &child,
            &canon_child,
            Some(&root),
            &fake_sym_meta,
            &|p| std::fs::canonicalize(p),
        ));

        // L127: non-UTF-8 canonicalized root path rejected.
        let non_utf8_canon = |_p: &Path| Ok(PathBuf::from(OsStr::from_bytes(b"/tmp/\xff\xfe")));
        assert!(!is_under_verified_active_project_root_with(
            &child,
            &canon_child,
            Some(&root),
            &|p| std::fs::symlink_metadata(p),
            &non_utf8_canon,
        ));

        // L175-178: symlink metadata on target rejected.
        let err_sym = resolve_subagent_cwd_with(
            Some(&child.to_string_lossy()),
            None,
            Some(&root),
            &fake_sym_meta,
            &|p| std::fs::canonicalize(p),
        )
        .expect_err("symlink metadata on target must fail");
        assert!(
            err_sym.contains("symlink or reparse point"),
            "got: {err_sym}"
        );
    }
}

#[test]
fn w3c10_canon_fn_fault_injection_errors() {
    struct TempDir(PathBuf);
    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    let tmp = TempDir(std::env::temp_dir().join(format!(
        "nb-subagent-path-w3c10-{}-{}",
        std::process::id(),
        uuid::Uuid::new_v4().simple()
    )));
    let root = tmp.0.join("root");
    let child = root.join("child");
    std::fs::create_dir_all(&child).expect("mkdir child");
    let canon_child = strip_verbatim_prefix(&std::fs::canonicalize(&child).expect("canon child"));
    let child_str = child.to_string_lossy().into_owned();

    let err_canon = |_p: &Path| Err(std::io::Error::other("forced canon err"));
    let unc_canon = |_p: &Path| Ok(PathBuf::from(r"\\server\share\x"));
    let root_canon = |_p: &Path| Ok(PathBuf::from("/"));

    // L123, L130, L133: is_under_verified_active_project_root_with rejects bad canon results.
    assert!(!is_under_verified_active_project_root_with(
        &child,
        &canon_child,
        Some(&root),
        &|p| std::fs::symlink_metadata(p),
        &err_canon,
    ));
    assert!(!is_under_verified_active_project_root_with(
        &child,
        &canon_child,
        Some(&root),
        &|p| std::fs::symlink_metadata(p),
        &unc_canon,
    ));
    assert!(!is_under_verified_active_project_root_with(
        &child,
        &canon_child,
        Some(&root),
        &|p| std::fs::symlink_metadata(p),
        &root_canon,
    ));

    // L187-192, L195, L196: resolve_subagent_cwd_with rejects bad canon results.
    let e_canon = resolve_subagent_cwd_with(
        Some(&child_str),
        None,
        Some(&root),
        &|p| std::fs::symlink_metadata(p),
        &err_canon,
    )
    .expect_err("canon Err must fail");
    assert!(
        e_canon.contains("failed to canonicalize directory"),
        "got: {e_canon}"
    );
    let e_unc = resolve_subagent_cwd_with(
        Some(&child_str),
        None,
        Some(&root),
        &|p| std::fs::symlink_metadata(p),
        &unc_canon,
    )
    .expect_err("UNC canon must fail");
    assert!(e_unc.contains("UNC"), "got: {e_unc}");
    assert!(resolve_subagent_cwd_with(
        Some(&child_str),
        None,
        Some(&root),
        &|p| std::fs::symlink_metadata(p),
        &root_canon,
    )
    .is_err());
}
