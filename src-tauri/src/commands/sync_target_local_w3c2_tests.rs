use super::*;

#[test]
fn validate_local_config_rejects_invalid_paths_and_credentials() {
    let base = std::env::temp_dir().join(format!("niko-local-val-{}", uuid::Uuid::new_v4()));
    let project = base.join("proj");
    fs::create_dir_all(project.join(".novel")).unwrap();
    fs::create_dir_all(project.join("QM")).unwrap();

    let bad_ctrl = base.join("bad\npath").to_string_lossy().to_string();
    let bad_parent = base
        .join("a")
        .join("..")
        .join("b")
        .to_string_lossy()
        .to_string();
    for bad in ["", "relative/path", bad_ctrl.as_str(), bad_parent.as_str()] {
        let cfg = LocalFolderConfig {
            local_path: bad.to_string(),
        };
        assert!(
            validate_local_config(&cfg, "").is_err(),
            "expected reject for {bad:?}"
        );
    }

    let protected_cfg = LocalFolderConfig {
        local_path: project.join("QM").to_string_lossy().to_string(),
    };
    assert!(validate_local_config(&protected_cfg, "")
        .unwrap_err()
        .contains("protected project data directory"));

    let valid_cfg = LocalFolderConfig {
        local_path: base.join("backup-out").to_string_lossy().to_string(),
    };
    assert!(validate_local_config(&valid_cfg, "nb:webdav:x")
        .unwrap_err()
        .contains("empty credential_ref"));

    let _ = fs::remove_dir_all(&base);
}

#[test]
fn local_target_list_get_put_and_test_cover_error_and_state_branches() {
    let _serial = crate::tauri_test_harness::global_test_serial();
    let base = std::env::temp_dir().join(format!("niko-local-ops-{}", uuid::Uuid::new_v4()));
    let root = base.join("target");
    fs::create_dir_all(&base).unwrap();
    crate::fs_scope::init_app_dirs(crate::fs_scope::AppDirs::default());
    crate::fs_scope::grant_dir_subtree(&base).expect("grant base");

    tauri::async_runtime::block_on(async {
        let target = LocalFolderTarget::at_root(root.clone());

        // 目录尚不存在：list 返回空
        assert!(target.list("").await.unwrap().is_empty());

        // local_test：父存在但目标不存在
        let res_creatable = local_test(
            &LocalFolderConfig {
                local_path: root.to_string_lossy().to_string(),
            },
            "",
        )
        .await
        .unwrap();
        assert!(res_creatable.ok);
        assert!(!res_creatable.reachable);

        // local_test：父不存在
        let res_no_parent = local_test(
            &LocalFolderConfig {
                local_path: base.join("no-parent/sub").to_string_lossy().to_string(),
            },
            "",
        )
        .await
        .unwrap();
        assert!(!res_no_parent.ok);
        assert!(!res_no_parent.reachable);

        // put / get / list 正常 + 危险键 + 非法 manifest + 目录当文件
        assert!(target.put("../escape", b"x").await.is_err());
        assert!(target.get("../escape").await.is_err());
        assert!(target.get("m/rev-1/blocks/missing").await.is_err());

        target
            .put("m/rev-1/blocks/b1", b"hello")
            .await
            .expect("put block ok");
        assert_eq!(target.get("m/rev-1/blocks/b1").await.unwrap(), b"hello");
        assert_eq!(target.list("m").await.unwrap(), vec!["m/rev-1/blocks/b1"]);

        // manifest.json 必须包含合法 JSON 与 content_digest
        let valid_manifest = br#"{"content_digest":"sha256:abc"}"#;
        target
            .put("m/rev-1/manifest.json", valid_manifest)
            .await
            .expect("valid manifest put ok");
        assert!(target.put("m/rev-1/manifest.json", b"{bad").await.is_err());

        // 目录当文件 -> get 报错
        fs::create_dir_all(root.join("m/rev-1/dir_entry")).unwrap();
        assert!(target
            .get("m/rev-1/dir_entry")
            .await
            .unwrap_err()
            .contains("not a regular file"));

        // local_test：目录存在且可读
        let res_ok = local_test(
            &LocalFolderConfig {
                local_path: root.to_string_lossy().to_string(),
            },
            "",
        )
        .await
        .unwrap();
        assert!(res_ok.ok);
        assert!(res_ok.reachable);
        assert!(res_ok.object_count >= 2);

        #[cfg(unix)]
        {
            let real = base.join("real_target");
            fs::create_dir_all(&real).unwrap();
            let link_root = base.join("link_target");
            std::os::unix::fs::symlink(&real, &link_root).unwrap();
            let t_link = LocalFolderTarget::at_root(link_root.clone());
            let link_err = t_link.list("").await.unwrap_err();
            assert!(
                link_err.to_ascii_lowercase().contains("symlink")
                    || link_err.to_ascii_lowercase().contains("reparse"),
                "got: {link_err}"
            );
            assert!(assert_sync_path_chain_has_no_symlink(&link_root, "test")
                .unwrap_err()
                .contains("symlink"));
        }
    });

    let _ = fs::remove_dir_all(&base);
}
