// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use super::*;

struct TempDirGuard(PathBuf);

impl TempDirGuard {
    fn new(tag: &str) -> Self {
        let path = std::env::temp_dir().join(format!(
            "nb-local-w3c3-{tag}-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4().simple()
        ));
        fs::create_dir_all(&path).expect("create temp dir");
        Self(path)
    }

    fn canon(&self) -> PathBuf {
        fs::canonicalize(&self.0).expect("canonicalize temp dir")
    }
}

impl Drop for TempDirGuard {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

#[test]
fn w3c3_local_config_protected_zones_and_serde_aliases() {
    let tmp = TempDirGuard::new("zones");
    let root = tmp.canon();
    let proj = root.join("novel");
    fs::create_dir_all(proj.join(".novel")).unwrap();

    for zone in ["QM", "wiki", ".novel", ".niko-buddy", "canon"] {
        let p = proj.join(zone).join("sub");
        assert!(is_inside_project_protected_data_zone(&p), "zone={zone}");
    }
    assert!(!is_inside_project_protected_data_zone(
        &proj.join("exports")
    ));
    assert!(is_local_endpoint("  LOCAL  "));
    assert!(!is_local_endpoint("github"));

    let camel: LocalFolderConfig =
        serde_json::from_str(r#"{"localPath":"/tmp/backup"}"#).expect("camelCase");
    let snake: LocalFolderConfig =
        serde_json::from_str(r#"{"local_path":"/tmp/backup"}"#).expect("snake_case");
    assert_eq!(camel, snake);
}

#[test]
fn w3c3_local_target_scope_denied_oversized_blob_and_put_parent_errors() {
    let _serial = crate::tauri_test_harness::global_test_serial();
    let tmp = TempDirGuard::new("ops");
    let root = tmp.canon();
    let target_dir = root.join("target");

    // 1) 未授权目录 -> list/get/put 均因 scope 拒绝（命中 L208/L258/L292）
    tauri::async_runtime::block_on(async {
        #[cfg(windows)]
        let outside = PathBuf::from(r"C:\Windows\System32\niko-local-scope-deny");
        #[cfg(not(windows))]
        let outside = PathBuf::from("/etc/niko-local-scope-deny");
        let denied = LocalFolderTarget::at_root(outside);
        assert!(denied.list("").await.is_err());
        assert!(denied.get("m/rev-1/blocks/a").await.is_err());
        assert!(denied.put("m/rev-1/blocks/a", b"x").await.is_err());
    });

    crate::fs_scope::with_test_scope_override(false, None, || {
        tauri::async_runtime::block_on(async {
            let target = LocalFolderTarget::at_root(target_dir.clone());
            fs::create_dir_all(target_dir.join("m/rev-1/blocks")).unwrap();

            // 2) > SYNC_MAX_BLOB_BYTES 稀疏文件 -> get 报错（命中 L277-L279）
            let big_path = target_dir.join("m/rev-1/blocks/too-big");
            let f = fs::File::create(&big_path).unwrap();
            f.set_len(SYNC_MAX_BLOB_BYTES as u64 + 1).unwrap();
            drop(f);
            let big_err = target.get("m/rev-1/blocks/too-big").await.unwrap_err();
            assert!(big_err.contains("exceeds"), "got: {big_err}");

            // 3) put 父路径被普通文件占用 -> create_dir_all 报错
            fs::write(target_dir.join("m/blocker"), b"file").unwrap();
            assert!(target.put("m/blocker/child", b"x").await.is_err());

            // 4) local_test 非法配置（含控制字符 / 非空 credential_ref）
            assert!(local_test(
                &LocalFolderConfig {
                    local_path: "relative/dir".to_string(),
                },
                "",
            )
            .await
            .is_err());
            assert!(local_test(
                &LocalFolderConfig {
                    local_path: target_dir.to_string_lossy().to_string(),
                },
                "nb:webdav:bad",
            )
            .await
            .is_err());
        });
    });
}

#[cfg(unix)]
#[test]
fn w3c3_local_unix_symlink_enotdir_and_unreadable_local_test() {
    use std::os::unix::fs::PermissionsExt;

    let _serial = crate::tauri_test_harness::global_test_serial();
    let tmp = TempDirGuard::new("unix");
    let root = tmp.canon();
    let target_dir = root.join("target");
    fs::create_dir_all(&target_dir).unwrap();

    // 1) 普通文件作为父目录 -> assert_sync_path_chain_has_no_symlink 触发 ENOTDIR（命中 L75-L76）
    let file_as_parent = root.join("reg_parent");
    fs::write(&file_as_parent, b"x").unwrap();
    let err = assert_sync_path_chain_has_no_symlink(&file_as_parent.join("child"), "unit")
        .expect_err("ENOTDIR expected");
    assert!(err.contains("failed to inspect"), "got: {err}");

    crate::fs_scope::with_test_scope_override(false, None, || {
        tauri::async_runtime::block_on(async {
            // 2) get / put 路径含符号链接祖先 -> 拒绝
            let real_sub = root.join("real_sub");
            fs::create_dir_all(&real_sub).unwrap();
            let real_file = real_sub.join("f.bin");
            fs::write(&real_file, b"secret").unwrap();
            let sym_dir = target_dir.join("sym_dir");
            std::os::unix::fs::symlink(&real_sub, &sym_dir).unwrap();

            let target = LocalFolderTarget::at_root(target_dir.clone());
            // list 跳过符号链接子目录
            assert!(target.list("").await.unwrap().is_empty());
            // get / put 拒绝符号链接祖先
            assert!(target.get("sym_dir/f.bin").await.is_err());
            assert!(target.put("sym_dir/out.bin", b"x").await.is_err());

            // 3) local_test 命中不可读目录 Err 分支（非 root 环境下生效）
            let locked = root.join("locked_dir");
            fs::create_dir_all(locked.join("sub")).unwrap();
            fs::set_permissions(&locked, fs::Permissions::from_mode(0o000)).unwrap();
            let res = local_test(
                &LocalFolderConfig {
                    local_path: locked.to_string_lossy().to_string(),
                },
                "",
            )
            .await
            .expect("local_test should fail-closed instead of panicking");
            fs::set_permissions(&locked, fs::Permissions::from_mode(0o755)).unwrap();
            let is_root = std::env::var("USER").as_deref() == Ok("root")
                || std::env::var("EUID").as_deref() == Ok("0");
            if !is_root {
                assert!(!res.ok, "unreadable dir must return ok=false");
                assert!(!res.reachable);
            }
        });
    });
}
