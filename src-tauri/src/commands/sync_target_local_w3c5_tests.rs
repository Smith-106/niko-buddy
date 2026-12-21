// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

#[cfg(unix)]
mod unix_tests {
    use super::super::*;
    use std::os::unix::fs::PermissionsExt;
    use std::path::PathBuf;

    struct TempDirGuard(PathBuf);

    impl TempDirGuard {
        fn new(tag: &str) -> Self {
            let path = std::env::temp_dir().join(format!(
                "nb-local-w3c5-{tag}-{}-{}",
                std::process::id(),
                uuid::Uuid::new_v4().simple()
            ));
            fs::create_dir_all(&path).expect("create temp dir");
            Self(path)
        }
    }

    impl Drop for TempDirGuard {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    /// Restores saved directory/file modes in reverse order so nested chmods unlock cleanly.
    struct ModeRestoreGuard(Vec<(PathBuf, u32)>);

    impl ModeRestoreGuard {
        fn new() -> Self {
            Self(Vec::new())
        }

        fn set_mode(&mut self, path: &Path, mode: u32) -> std::io::Result<()> {
            let orig = fs::symlink_metadata(path)?.permissions().mode();
            fs::set_permissions(path, fs::Permissions::from_mode(mode))?;
            self.0.push((path.to_path_buf(), orig));
            Ok(())
        }
    }

    impl Drop for ModeRestoreGuard {
        fn drop(&mut self) {
            for (path, mode) in self.0.iter().rev() {
                let _ = fs::set_permissions(path, fs::Permissions::from_mode(*mode));
            }
        }
    }

    fn read_blocked(path: &Path) -> bool {
        fs::read_dir(path).is_err()
    }

    #[tokio::test]
    async fn w3c5_unix_local_root_symlink_and_unreadable_subdir() {
        let _serial = crate::tauri_test_harness::global_test_serial_async().await;
        let tmp = TempDirGuard::new("sym-and-eacces");
        let real_dir = tmp.0.join("real");
        let link_root = tmp.0.join("link-root");
        fs::create_dir_all(&real_dir).unwrap();
        std::os::unix::fs::symlink(&real_dir, &link_root).unwrap();

        crate::fs_scope::init_app_dirs(crate::fs_scope::AppDirs::default());
        crate::fs_scope::grant_dir_subtree(&tmp.0).expect("grant tmp root");

        let link_target = LocalFolderTarget::at_root(link_root.clone());

        // list() refuses root that is a symlink (L213)
        let list_err = link_target
            .list("")
            .await
            .expect_err("list must reject symlink root");
        assert!(
            list_err.contains("symlink") || list_err.contains("FS_SCOPE_DENIED"),
            "unexpected list err: {list_err}"
        );

        // put() refuses root that is a symlink (L297)
        let put_err = link_target
            .put("m/rev-1/blocks/abc", b"data")
            .await
            .expect_err("put must reject symlink root");
        assert!(
            put_err.contains("symlink")
                || put_err.contains("reparse")
                || put_err.contains("FS_SCOPE_DENIED"),
            "unexpected put err: {put_err}"
        );

        // list() surfaces walk error on chmod 0o000 subdir (L233), skipping cleanly as root.
        let blocked = real_dir.join("locked-sub");
        fs::create_dir_all(&blocked).unwrap();
        let mut modes = ModeRestoreGuard::new();
        modes.set_mode(&blocked, 0o000).unwrap();
        if !read_blocked(&blocked) {
            return;
        }
        let real_target = LocalFolderTarget::at_root(real_dir);
        let walk_err = real_target
            .list("")
            .await
            .expect_err("list must fail on unreadable subdir");
        assert!(
            walk_err.contains("local walk failed") || walk_err.contains("Permission denied"),
            "unexpected walk err: {walk_err}"
        );
    }

    #[tokio::test]
    async fn w3c6_unix_local_test_unreadable_root_dir() {
        let _serial = crate::tauri_test_harness::global_test_serial_async().await;
        let tmp = TempDirGuard::new("unreadable-root");
        let locked_root = tmp.0.join("locked-root");
        fs::create_dir_all(&locked_root).unwrap();

        crate::fs_scope::init_app_dirs(crate::fs_scope::AppDirs::default());
        crate::fs_scope::grant_dir_subtree(&tmp.0).expect("grant tmp root");

        let mut modes = ModeRestoreGuard::new();
        modes.set_mode(&locked_root, 0o000).unwrap();
        if !read_blocked(&locked_root) {
            return;
        }
        let res = local_test(
            &LocalFolderConfig {
                local_path: locked_root.to_string_lossy().to_string(),
            },
            "",
        )
        .await
        .expect("local_test must fail closed");
        assert!(!res.ok);
        assert!(!res.reachable);
        assert_eq!(res.object_count, 0);
        assert!(
            res.message.contains("unreadable"),
            "unexpected message: {}",
            res.message
        );
    }

    #[tokio::test]
    async fn w3c7_unix_enotdir_and_symlink_ancestors_in_get_and_put() {
        let _serial = crate::tauri_test_harness::global_test_serial_async().await;
        let tmp = TempDirGuard::new("w3c7-unix");
        let root = tmp.0.join("local-root");
        let outside = tmp.0.join("outside");
        fs::create_dir_all(&root).unwrap();
        fs::create_dir_all(&outside).unwrap();
        let file_blocker = tmp.0.join("blocker");
        fs::write(&file_blocker, b"not-a-dir").unwrap();

        // 1) assert_sync_path_chain_has_no_symlink propagates ENOTDIR (L75-76)
        let err_enotdir = match assert_sync_path_chain_has_no_symlink(
            &file_blocker.join("child"),
            "local target root",
        ) {
            Ok(()) => panic!("file parent must fail ENOTDIR"),
            Err(e) => e,
        };
        assert!(err_enotdir.contains("failed to inspect"), "{err_enotdir}");

        // 2) get() and put() reject symlink subdir inside root (L262, L298)
        std::os::unix::fs::symlink(&outside, root.join("sub")).unwrap();
        crate::fs_scope::init_app_dirs(crate::fs_scope::AppDirs::default());
        crate::fs_scope::grant_dir_subtree(&tmp.0).expect("grant tmp root");
        let target = LocalFolderTarget::at_root(root.clone());

        let get_err = match target.get("sub/item.bin").await {
            Ok(_) => panic!("get through symlink subdir must fail"),
            Err(e) => e,
        };
        assert!(
            get_err.contains("symlink") || get_err.contains("FS_SCOPE_DENIED"),
            "{get_err}"
        );
        let put_err = match target.put("sub/item.bin", b"data").await {
            Ok(()) => panic!("put through symlink subdir must fail"),
            Err(e) => e,
        };
        assert!(
            put_err.contains("symlink") || put_err.contains("FS_SCOPE_DENIED"),
            "{put_err}"
        );

        // 3) assert_sync_path_chain_has_no_symlink propagates EACCES on chmod 0o000 parent (root-proofed)
        let locked_parent = tmp.0.join("locked-parent");
        fs::create_dir_all(&locked_parent).unwrap();
        let mut modes = ModeRestoreGuard::new();
        modes.set_mode(&locked_parent, 0o000).unwrap();
        if read_blocked(&locked_parent) {
            let err_perm = match assert_sync_path_chain_has_no_symlink(
                &locked_parent.join("child"),
                "local target root",
            ) {
                Ok(()) => panic!("unsearchable parent must fail"),
                Err(e) => e,
            };
            assert!(err_perm.contains("failed to inspect"), "{err_perm}");
        }
    }
}

#[test]
fn w3c7_protected_data_zone_covers_all_segments() {
    use super::is_inside_project_protected_data_zone;
    use std::fs;
    let dir = std::env::temp_dir().join(format!(
        "nb-local-w3c7-zone-{}-{}",
        std::process::id(),
        uuid::Uuid::new_v4().simple()
    ));
    let proj = dir.join("proj");
    fs::create_dir_all(proj.join(".novel")).unwrap();
    for seg in ["QM", "wiki", ".novel", ".niko-buddy", "canon"] {
        assert!(
            is_inside_project_protected_data_zone(&proj.join(seg).join("nested")),
            "expected {seg} to be protected"
        );
    }
    assert!(!is_inside_project_protected_data_zone(
        &proj.join("exports").join("ok")
    ));
    let _ = fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn w3c8_local_missing_list_get_guards_manifest_dir_and_local_test() {
    use super::*;
    use std::path::PathBuf;

    struct Guard(PathBuf);
    impl Drop for Guard {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    let _serial = crate::tauri_test_harness::global_test_serial_async().await;
    let base = std::env::temp_dir().join(format!(
        "nb-local-w3c8-{}-{}",
        std::process::id(),
        uuid::Uuid::new_v4().simple()
    ));
    fs::create_dir_all(&base).unwrap();
    let _guard = Guard(base.clone());
    crate::fs_scope::init_app_dirs(crate::fs_scope::AppDirs::default());
    crate::fs_scope::grant_dir_subtree(&base).expect("grant base");

    // 1) Missing list dir -> Ok(empty)
    let missing = base.join("does-not-exist");
    let missing_target = LocalFolderTarget::at_root(missing.clone());
    assert!(missing_target
        .list("")
        .await
        .expect("missing list ok")
        .is_empty());

    // 2) local_test missing dir with existing parent -> ok=true, reachable=false
    let with_parent = local_test(
        &LocalFolderConfig {
            local_path: missing.to_string_lossy().into_owned(),
        },
        "",
    )
    .await
    .expect("local_test with parent ok");
    assert!(with_parent.ok);
    assert!(!with_parent.reachable);
    assert_eq!(with_parent.object_count, 0);

    // 3) local_test missing dir without existing parent -> ok=false, reachable=false
    let no_parent = local_test(
        &LocalFolderConfig {
            local_path: base.join("no-parent/leaf").to_string_lossy().into_owned(),
        },
        "",
    )
    .await
    .expect("local_test without parent returns result");
    assert!(!no_parent.ok);
    assert!(!no_parent.reachable);
    assert_eq!(no_parent.object_count, 0);

    // 4) get dir -> Err, get 64MiB+1 sparse file -> Err
    let root = base.join("target");
    fs::create_dir_all(root.join("m/rev-1/dir-obj")).unwrap();
    let target = LocalFolderTarget::at_root(root.clone());
    let err_dir = target
        .get("m/rev-1/dir-obj")
        .await
        .expect_err("get directory must fail");
    assert!(err_dir.contains("not a regular file"), "{err_dir}");

    let sparse_path = root.join("m/rev-1/blocks/sparse");
    fs::create_dir_all(sparse_path.parent().unwrap()).unwrap();
    {
        let f = fs::File::create(&sparse_path).expect("create sparse file");
        f.set_len(SYNC_MAX_BLOB_BYTES as u64 + 1)
            .expect("set sparse length");
    }
    let err_sparse = target
        .get("m/rev-1/blocks/sparse")
        .await
        .expect_err("oversized sparse blob must fail");
    assert!(err_sparse.contains("exceeds"), "{err_sparse}");
    let _ = fs::remove_file(&sparse_path);

    // 5) put manifest.json occupied by directory -> Err
    fs::create_dir_all(root.join("m/rev-1/manifest.json")).unwrap();
    let err_put_dir = target
        .put("m/rev-1/manifest.json", br#"{"content_digest":"d"}"#)
        .await
        .expect_err("put over directory manifest.json must fail");
    assert!(err_put_dir.contains("local write"), "{err_put_dir}");
}

#[cfg(unix)]
#[tokio::test]
async fn w3c8_unix_local_get_symlink_and_put_readonly_parent() {
    use super::*;
    use std::os::unix::fs::{symlink, PermissionsExt};
    use std::path::PathBuf;

    struct Guard(PathBuf);
    impl Drop for Guard {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }
    struct ModeRestore(PathBuf, u32);
    impl Drop for ModeRestore {
        fn drop(&mut self) {
            let _ = fs::set_permissions(&self.0, fs::Permissions::from_mode(self.1));
        }
    }

    let _serial = crate::tauri_test_harness::global_test_serial_async().await;
    let base = std::env::temp_dir().join(format!(
        "nb-local-w3c8-unix-{}-{}",
        std::process::id(),
        uuid::Uuid::new_v4().simple()
    ));
    let root = base.join("target");
    let outside = base.join("outside");
    fs::create_dir_all(root.join("m/rev-1/blocks")).unwrap();
    fs::create_dir_all(&outside).unwrap();
    fs::write(outside.join("secret.bin"), b"secret").unwrap();
    let _guard = Guard(base.clone());
    crate::fs_scope::init_app_dirs(crate::fs_scope::AppDirs::default());
    crate::fs_scope::grant_dir_subtree(&base).expect("grant base");

    // 1) get symlink file -> Err
    symlink(outside.join("secret.bin"), root.join("m/rev-1/blocks/link")).unwrap();
    let target = LocalFolderTarget::at_root(root.clone());
    let err_sym = target
        .get("m/rev-1/blocks/link")
        .await
        .expect_err("get symlink must fail");
    assert!(
        err_sym.contains("not a regular file") || err_sym.contains("symlink"),
        "{err_sym}"
    );

    // 2) put into chmod 0o555 parent dir -> Err (skip assertion cleanly if running as root)
    let ro_dir = root.join("m/rev-1/ro");
    fs::create_dir_all(&ro_dir).unwrap();
    let orig = fs::metadata(&ro_dir).unwrap().permissions().mode();
    let _restore = ModeRestore(ro_dir.clone(), orig);
    fs::set_permissions(&ro_dir, fs::Permissions::from_mode(0o555)).unwrap();
    if fs::write(ro_dir.join(".probe"), b"x").is_err() {
        let err_ro = target
            .put("m/rev-1/ro/obj.bin", b"data")
            .await
            .expect_err("put into read-only parent dir must fail");
        assert!(err_ro.contains("local write"), "{err_ro}");
    }
}

#[test]
fn w3c9_local_get_and_put_child_scope_denied() {
    use super::*;
    use std::path::PathBuf;

    struct Guard(PathBuf);
    impl Drop for Guard {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    let _serial = crate::tauri_test_harness::global_test_serial();
    let base = std::env::temp_dir().join(format!(
        "nb-local-w3c9-{}-{}",
        std::process::id(),
        uuid::Uuid::new_v4().simple()
    ));
    let root = base.join("target");
    let denied_sub = root.join("denied");
    fs::create_dir_all(&denied_sub).expect("mkdir denied_sub");
    let _guard = Guard(base.clone());

    crate::fs_scope::init_app_dirs(crate::fs_scope::AppDirs::default());
    crate::fs_scope::grant_dir_subtree(&base).expect("grant base");

    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .expect("build current_thread runtime");
    let target = LocalFolderTarget::at_root(root);

    // L260 / L293: self.root passes assert_local_target_scope, while resolved child is denied.
    crate::fs_scope::with_test_scope_override(
        false,
        Some(crate::fs_scope::AppDirs {
            app_data_dir: Some(denied_sub),
            ..Default::default()
        }),
        || {
            let err_get = match rt.block_on(target.get("denied/item.bin")) {
                Ok(_) => panic!("get on denied child must fail fs_scope"),
                Err(e) => e,
            };
            assert!(err_get.contains("FS_SCOPE_DENIED"), "{err_get}");

            let err_put = match rt.block_on(target.put("denied/item.bin", b"data")) {
                Ok(()) => panic!("put on denied child must fail fs_scope"),
                Err(e) => e,
            };
            assert!(err_put.contains("FS_SCOPE_DENIED"), "{err_put}");
        },
    );
}

#[tokio::test]
async fn w3c10_local_list_exact_key() {
    use super::*;
    use std::path::PathBuf;

    struct Guard(PathBuf);
    impl Drop for Guard {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    let _serial = crate::tauri_test_harness::global_test_serial_async().await;
    let base = std::env::temp_dir().join(format!(
        "nb-local-w3c10-exact-{}-{}",
        std::process::id(),
        uuid::Uuid::new_v4().simple()
    ));
    let root = base.join("target");
    fs::create_dir_all(root.join("m/rev-1/blocks")).unwrap();
    fs::write(root.join("m/rev-1/blocks/b1"), b"one").unwrap();
    fs::write(root.join("m/rev-1/blocks/b10"), b"ten").unwrap();
    let _guard = Guard(base.clone());

    crate::fs_scope::init_app_dirs(crate::fs_scope::AppDirs::default());
    crate::fs_scope::grant_dir_subtree(&base).expect("grant base");

    let target = LocalFolderTarget::at_root(root);
    let keys = target
        .list("m/rev-1/blocks/b1")
        .await
        .expect("exact key list ok");
    assert_eq!(keys, vec!["m/rev-1/blocks/b1".to_string()]);
}

#[test]
fn w3c10_local_test_scope_denied() {
    use super::*;
    use std::path::PathBuf;

    struct Guard(PathBuf);
    impl Drop for Guard {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    let _serial = crate::tauri_test_harness::global_test_serial();
    let base = std::env::temp_dir().join(format!(
        "nb-local-w3c10-deny-{}-{}",
        std::process::id(),
        uuid::Uuid::new_v4().simple()
    ));
    let unauth = base.join("unauth");
    let other = base.join("other.txt");
    fs::create_dir_all(&unauth).unwrap();
    fs::write(&other, b"x").unwrap();
    let _guard = Guard(base.clone());

    crate::fs_scope::init_app_dirs(crate::fs_scope::AppDirs::default());
    crate::fs_scope::grant_open_file(&other).expect("grant unrelated file only");

    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .expect("runtime");
    crate::fs_scope::with_test_scope_override(true, None, || {
        let err = rt
            .block_on(local_test(
                &LocalFolderConfig {
                    local_path: unauth.to_string_lossy().into_owned(),
                },
                "",
            ))
            .expect_err("unauthorized dir must fail local_test");
        assert!(err.contains("FS_SCOPE_DENIED"), "{err}");
    });
}

#[cfg(unix)]
#[tokio::test]
async fn w3c10_unix_local_get_unreadable_regular_file() {
    use super::*;
    use std::os::unix::fs::PermissionsExt;
    use std::path::PathBuf;

    struct Guard(PathBuf);
    impl Drop for Guard {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }
    struct ModeRestore(PathBuf, u32);
    impl Drop for ModeRestore {
        fn drop(&mut self) {
            let _ = fs::set_permissions(&self.0, fs::Permissions::from_mode(self.1));
        }
    }

    let _serial = crate::tauri_test_harness::global_test_serial_async().await;
    let base = std::env::temp_dir().join(format!(
        "nb-local-w3c10-unix-{}-{}",
        std::process::id(),
        uuid::Uuid::new_v4().simple()
    ));
    let root = base.join("target");
    let obj_dir = root.join("m/rev-1/blocks");
    fs::create_dir_all(&obj_dir).unwrap();
    let obj_path = obj_dir.join("unreadable");
    fs::write(&obj_path, b"secret").unwrap();
    let _guard = Guard(base.clone());

    let orig = fs::metadata(&obj_path).unwrap().permissions().mode();
    let _restore = ModeRestore(obj_path.clone(), orig);
    fs::set_permissions(&obj_path, fs::Permissions::from_mode(0o000)).unwrap();
    if fs::read(&obj_path).is_ok() {
        return;
    }

    crate::fs_scope::init_app_dirs(crate::fs_scope::AppDirs::default());
    crate::fs_scope::grant_dir_subtree(&base).expect("grant base");

    let target = LocalFolderTarget::at_root(root);
    let err = target
        .get("m/rev-1/blocks/unreadable")
        .await
        .expect_err("0o000 file must fail get");
    assert!(err.contains("local read"), "{err}");
}
