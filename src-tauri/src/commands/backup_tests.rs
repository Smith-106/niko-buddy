use super::*;
use zip::write::SimpleFileOptions;
use zip::ZipWriter;

pub(super) static CANCEL_TEST_LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

#[test]
fn import_strategy_accepts_camel_and_legacy_kebab() {
    // camel 主名＋旧 kebab alias 双可读（前端现状发 global-only）。
    for raw in [
        "\"globalOnly\"",
        "\"global-only\"",
        "\"full\"",
        "\"selective\"",
    ] {
        let parsed: ImportStrategy = serde_json::from_str(raw).unwrap();
        let _ = parsed;
    }
    assert!(matches!(
        serde_json::from_str::<ImportStrategy>("\"global-only\"").unwrap(),
        ImportStrategy::GlobalOnly
    ));
}

#[test]
fn test_extract_dir_rejects_path_traversal() {
    let tmp = std::env::temp_dir().join("niko_buddy_zipslip_test");
    let _ = std::fs::remove_dir_all(&tmp);
    std::fs::create_dir_all(&tmp).unwrap();

    let zip_path = tmp.join("evil.zip");
    let zip_file = std::fs::File::create(&zip_path).unwrap();
    let mut zip = ZipWriter::new(zip_file);
    zip.start_file("prefix/../../../../evil.txt", SimpleFileOptions::default())
        .unwrap();
    zip.write_all(b"malicious").unwrap();
    zip.finish().unwrap();

    let target = tmp.join("target");
    std::fs::create_dir_all(&target).unwrap();
    let mut archive = zip::ZipArchive::new(std::fs::File::open(&zip_path).unwrap()).unwrap();

    let result = extract_dir_from_zip(&mut archive, "prefix/", &target);
    assert!(result.is_err(), "应拒绝路径遍历条目");
    let err = result.unwrap_err();
    assert!(err.contains("安全拦截"), "错误信息应包含安全拦截: {}", err);

    assert!(
        !tmp.join("evil.txt").exists(),
        "evil.txt 不应存在于临时目录"
    );
    assert!(
        !std::env::temp_dir().join("evil.txt").exists(),
        "evil.txt 不应存在于上级目录"
    );

    std::fs::remove_dir_all(&tmp).ok();
}

#[test]
fn test_extract_dir_accepts_normal_paths() {
    let tmp = std::env::temp_dir().join("niko_buddy_zipslip_normal_test");
    let _ = std::fs::remove_dir_all(&tmp);
    std::fs::create_dir_all(&tmp).unwrap();

    let zip_path = tmp.join("normal.zip");
    let zip_file = std::fs::File::create(&zip_path).unwrap();
    let mut zip = ZipWriter::new(zip_file);
    zip.start_file("prefix/chapter1.md", SimpleFileOptions::default())
        .unwrap();
    zip.write_all("# 第一章".as_bytes()).unwrap();
    zip.start_file("prefix/sub/chapter2.md", SimpleFileOptions::default())
        .unwrap();
    zip.write_all("# 第二章".as_bytes()).unwrap();
    zip.finish().unwrap();

    let target = tmp.join("target");
    std::fs::create_dir_all(&target).unwrap();
    let mut archive = zip::ZipArchive::new(std::fs::File::open(&zip_path).unwrap()).unwrap();

    let count = extract_dir_from_zip(&mut archive, "prefix/", &target).unwrap();
    assert_eq!(count, 2);
    assert!(target.join("chapter1.md").exists());
    assert!(target.join("sub/chapter2.md").exists());

    std::fs::remove_dir_all(&tmp).ok();
}

#[test]
fn do_export_backup_aborts_and_deletes_partial_zip_when_cancelled_mid_pack() {
    let _guard = CANCEL_TEST_LOCK.blocking_lock();
    BACKUP_CANCEL.store(false, Ordering::SeqCst);

    let tmp = std::env::temp_dir().join(format!(
        "nb-backup-cancel-{}-{}",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0)
    ));
    let proj = tmp.join("proj");
    std::fs::create_dir_all(proj.join("QM")).unwrap();
    std::fs::write(proj.join("QM").join("ch1.md"), "正文").unwrap();
    let save_path = tmp.join("cancelled.zip");
    let app_state_path = tmp.join("app-state.json");
    std::fs::write(&app_state_path, "{}").unwrap();

    let params = ExportParams {
        save_path: save_path.to_string_lossy().to_string(),
        local_storage_data: serde_json::json!({}),
        projects: vec![ProjectBackupInfo {
            id: "p1".into(),
            path: proj.to_string_lossy().to_string(),
            name: "Test".into(),
        }],
        passphrase: None,
    };

    let result = do_export_backup(params, &app_state_path, |payload| {
        // 在进入 packing 阶段触发取消：此时 add_dir_to_zip 必须中断并删掉半成品 zip，不得吞进 warnings。
        if payload.stage == "packing" {
            BACKUP_CANCEL.store(true, Ordering::SeqCst);
        }
    });
    BACKUP_CANCEL.store(false, Ordering::SeqCst);

    let err = result.expect_err("取消后导出必须返回 Err 而非带 warnings 的 Ok");
    assert!(err.contains("取消"), "got: {err}");
    assert!(!save_path.exists(), "取消后不得残留半成品 zip 文件");
    let leftovers: Vec<_> = std::fs::read_dir(&tmp)
        .unwrap()
        .filter_map(Result::ok)
        .filter(|e| e.file_name().to_string_lossy().ends_with(".tmp"))
        .collect();
    assert!(leftovers.is_empty(), "取消后不得残留 .tmp 暂存文件");

    // 已有备份文件在取消时必须保持原样，正常重新导出时原子替换且无 .tmp 残留。
    let sentinel = b"previous-valid-backup-bytes";
    std::fs::write(&save_path, sentinel).unwrap();
    let cancel_overwrite = do_export_backup(
        ExportParams {
            save_path: save_path.to_string_lossy().to_string(),
            local_storage_data: serde_json::json!({}),
            projects: vec![ProjectBackupInfo {
                id: "p1".into(),
                path: proj.to_string_lossy().to_string(),
                name: "Test".into(),
            }],
            passphrase: None,
        },
        &app_state_path,
        |payload| {
            if payload.stage == "writing" {
                BACKUP_CANCEL.store(true, Ordering::SeqCst);
            }
        },
    );
    BACKUP_CANCEL.store(false, Ordering::SeqCst);
    assert!(cancel_overwrite.is_err());
    assert_eq!(std::fs::read(&save_path).unwrap(), sentinel);

    let dir_err = do_export_backup(
        ExportParams {
            save_path: tmp.to_string_lossy().to_string(),
            local_storage_data: serde_json::json!({}),
            projects: vec![],
            passphrase: None,
        },
        &app_state_path,
        |_| {},
    )
    .expect_err("directory save_path must be rejected");
    assert!(dir_err.contains("目标路径是目录"), "got: {dir_err}");

    let ok_overwrite = do_export_backup(
        ExportParams {
            save_path: save_path.to_string_lossy().to_string(),
            local_storage_data: serde_json::json!({}),
            projects: vec![],
            passphrase: None,
        },
        &app_state_path,
        |_| {},
    )
    .expect("atomic overwrite should succeed");
    assert!(ok_overwrite.success && ok_overwrite.total_size > 0);
    assert_ne!(std::fs::read(&save_path).unwrap(), sentinel);
    let leftovers_after: Vec<_> = std::fs::read_dir(&tmp)
        .unwrap()
        .filter_map(Result::ok)
        .filter(|e| e.file_name().to_string_lossy().ends_with(".tmp"))
        .collect();
    assert!(
        leftovers_after.is_empty(),
        "导出成功后不得残留 .tmp 暂存文件"
    );

    let _ = std::fs::remove_dir_all(&tmp);
}

#[test]
fn extract_file_from_zip_enforces_streaming_size_limit() {
    let tmp = std::env::temp_dir().join(format!(
        "nb-backup-limit-{}-{}",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0)
    ));
    std::fs::create_dir_all(&tmp).unwrap();
    let zip_path = tmp.join("big.zip");
    {
        let zip_file = std::fs::File::create(&zip_path).unwrap();
        let mut zip = ZipWriter::new(zip_file);
        zip.start_file("manifest.json", SimpleFileOptions::default())
            .unwrap();
        zip.write_all(&[b'a'; 128]).unwrap();
        zip.finish().unwrap();
    }
    let mut archive = zip::ZipArchive::new(std::fs::File::open(&zip_path).unwrap()).unwrap();
    let err =
        extract_file_from_zip(&mut archive, "manifest.json", 64).expect_err("超过字节上限必须拒绝");
    assert!(err.contains("安全拦截"), "{err}");
    let _ = std::fs::remove_dir_all(&tmp);
}

#[test]
fn extract_dir_rejects_midpath_dotdot_separators_control_and_reserved_names() {
    let tmp = std::env::temp_dir().join(format!(
        "nb-backup-strict-seg-{}-{}",
        std::process::id(),
        uuid::Uuid::new_v4().simple()
    ));
    std::fs::create_dir_all(&tmp).unwrap();

    for bad_entry in [
        "prefix/a/b/../../evil.txt",
        "prefix/./dot.txt",
        r"prefix/a\b.txt",
        "prefix/C:evil.txt",
        "prefix/ads.txt:$DATA",
        "prefix/bad\x01ctrl.txt",
        "prefix/trailing.",
        "prefix/trailing ",
        "prefix/CON",
        "prefix/nul.md",
        "prefix/COM1.txt",
        "prefix//double-slash.txt",
    ] {
        let zip_path = tmp.join("case.zip");
        {
            let zip_file = std::fs::File::create(&zip_path).unwrap();
            let mut zip = ZipWriter::new(zip_file);
            zip.start_file(bad_entry, SimpleFileOptions::default())
                .unwrap();
            zip.write_all(b"payload").unwrap();
            zip.finish().unwrap();
        }
        let target = tmp.join("target");
        let _ = std::fs::remove_dir_all(&target);
        std::fs::create_dir_all(&target).unwrap();
        let mut archive = zip::ZipArchive::new(std::fs::File::open(&zip_path).unwrap()).unwrap();
        let result = extract_dir_from_zip(&mut archive, "prefix/", &target);
        assert!(result.is_err(), "非法 zip 条目必须被拒: {bad_entry:?}");
        let err = result.unwrap_err();
        assert!(
            err.contains("安全拦截"),
            "bad_entry={bad_entry:?}, err={err}"
        );
    }

    let _ = std::fs::remove_dir_all(&tmp);
}

#[test]
fn export_and_import_roundtrip_succeeds_and_rejects_symlink_paths() {
    let tmp = std::env::temp_dir().join(format!(
        "nb-backup-symlink-dag-{}-{}",
        std::process::id(),
        uuid::Uuid::new_v4().simple()
    ));
    let src_proj = tmp.join("src-proj");
    std::fs::create_dir_all(src_proj.join("QM")).unwrap();
    std::fs::write(src_proj.join("QM").join("ch1.md"), "# Chapter 1").unwrap();
    let app_state_path = tmp.join("app-state.json");
    std::fs::write(&app_state_path, r#"{"theme":"light"}"#).unwrap();
    let save_path = tmp.join("backup.zip");

    let export_res = do_export_backup(
        ExportParams {
            save_path: save_path.to_string_lossy().to_string(),
            local_storage_data: serde_json::json!({"k":"v"}),
            projects: vec![ProjectBackupInfo {
                id: "p1".into(),
                path: src_proj.to_string_lossy().to_string(),
                name: "MyNovel".into(),
            }],
            passphrase: None,
        },
        &app_state_path,
        |_| {},
    )
    .expect("normal export should succeed");
    assert!(export_res.success);

    let restore_proj = tmp.join("restored-proj");
    let restore_state_dir = tmp.join("restored-state");
    let import_res = do_import_backup(
        ImportParams {
            zip_path: save_path.to_string_lossy().to_string(),
            strategy: ImportStrategy::Selective,
            projects: Some(vec![ProjectRestoreInfo {
                id: "p1".into(),
                target_path: restore_proj.to_string_lossy().to_string(),
            }]),
            allow_legacy_unverified: false,
            passphrase: None,
        },
        &restore_state_dir,
        |_| {},
    )
    .expect("normal import should succeed without T4->T3 deadlock");
    assert!(import_res.success);
    assert!(
        restore_proj.join("wiki").join("ch1.md").is_file()
            || restore_proj.join("QM").join("ch1.md").is_file()
    );

    // 构造目录 symlink/junction，验证 do_export_backup 与 do_import_backup 均拦截。
    let outside = tmp.join("outside");
    std::fs::create_dir_all(&outside).unwrap();
    let link_dir = tmp.join("link-dir");
    let linked = {
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(&outside, &link_dir).is_ok()
        }
        #[cfg(windows)]
        {
            std::os::windows::fs::symlink_dir(&outside, &link_dir).is_ok()
                || std::process::Command::new("cmd")
                    .args([
                        "/c",
                        "mklink",
                        "/J",
                        &link_dir.to_string_lossy(),
                        &outside.to_string_lossy(),
                    ])
                    .stdout(std::process::Stdio::null())
                    .stderr(std::process::Stdio::null())
                    .status()
                    .is_ok_and(|s| s.success())
        }
    };
    if linked {
        let export_err = do_export_backup(
            ExportParams {
                save_path: link_dir.join("out.zip").to_string_lossy().to_string(),
                local_storage_data: serde_json::json!({}),
                projects: vec![],
                passphrase: None,
            },
            &app_state_path,
            |_| {},
        )
        .expect_err("symlink ancestor in save_path must be rejected");
        assert!(export_err.contains("安全拦截"), "{export_err}");

        let import_err = do_import_backup(
            ImportParams {
                zip_path: save_path.to_string_lossy().to_string(),
                strategy: ImportStrategy::Selective,
                projects: Some(vec![ProjectRestoreInfo {
                    id: "p1".into(),
                    target_path: link_dir.join("target").to_string_lossy().to_string(),
                }]),
                allow_legacy_unverified: false,
                passphrase: None,
            },
            &restore_state_dir,
            |_| {},
        )
        .expect_err("symlink ancestor in restore target must be rejected");
        assert!(import_err.contains("安全拦截"), "{import_err}");

        let _ = std::fs::remove_dir(&link_dir);
    }

    let _ = std::fs::remove_dir_all(&tmp);
}

#[test]
fn full_import_rejects_out_of_scope_and_git_manifest_paths() {
    use std::io::Write as _;

    let tmp = std::env::temp_dir().join(format!(
        "nb-backup-full-scope-{}-{}",
        std::process::id(),
        uuid::Uuid::new_v4().simple()
    ));
    let src_proj = tmp.join("src-proj");
    std::fs::create_dir_all(src_proj.join("QM")).unwrap();
    std::fs::write(src_proj.join("QM").join("ch1.md"), "# Chapter 1").unwrap();
    let app_state_path = tmp.join("app-state.json");
    std::fs::write(&app_state_path, r#"{"theme":"light"}"#).unwrap();

    let write_malicious_zip = |zip_name: &str, manifest_target: &Path| {
        let zip_path = tmp.join(zip_name);
        let file = std::fs::File::create(&zip_path).unwrap();
        let mut zip = ZipWriter::new(file);
        let opts = SimpleFileOptions::default();
        let manifest = BackupManifest {
            backup_version: 1,
            credentials_included: false,
            created_at: "2026-12-03T00:00:00Z".into(),
            app_version: env!("CARGO_PKG_VERSION").into(),
            projects: vec![ProjectBackupInfo {
                id: "p1".into(),
                path: manifest_target.to_string_lossy().to_string(),
                name: "EvilProj".into(),
            }],
            entry_sha256: std::collections::BTreeMap::new(),
        };
        zip.start_file("manifest.json", opts).unwrap();
        zip.write_all(&serde_json::to_vec(&manifest).unwrap())
            .unwrap();
        zip.start_file("projects/p1/QM/ch1.md", opts).unwrap();
        zip.write_all(b"# Overwritten").unwrap();
        zip.finish().unwrap();
        zip_path
    };

    let restore_state_dir = tmp.join("restored-state");

    // 1. manifest 指定 .git 敏感子路径时，ImportStrategy::Full 必须在建目录/解压前拦截。
    let git_target = src_proj.join(".git").join("hooks");
    let git_zip = write_malicious_zip("evil-git.zip", &git_target);
    let git_err = do_import_backup(
        ImportParams {
            zip_path: git_zip.to_string_lossy().to_string(),
            strategy: ImportStrategy::Full,
            projects: None,
            allow_legacy_unverified: false,
            passphrase: None,
        },
        &restore_state_dir,
        |_| {},
    )
    .expect_err("Full import targeting .git must be denied");
    assert!(git_err.contains("FS_SCOPE_DENIED"), "{git_err}");
    assert!(
        !git_target.exists(),
        ".git target directory must not be created"
    );

    // 2. 开启 strict_no_temp_dir 后，manifest 指向未登记的工作区外路径必须被拒。
    let outside_target = tmp.join("evil-outside-proj");
    let outside_zip = write_malicious_zip("evil-outside.zip", &outside_target);
    let override_dirs = crate::fs_scope::AppDirs {
        app_data_dir: Some(restore_state_dir.clone()),
        ..Default::default()
    };
    let scope_err = crate::fs_scope::with_test_scope_override(true, Some(override_dirs), || {
        do_import_backup(
            ImportParams {
                zip_path: outside_zip.to_string_lossy().to_string(),
                strategy: ImportStrategy::Full,
                projects: None,
                allow_legacy_unverified: false,
                passphrase: None,
            },
            &restore_state_dir,
            |_| {},
        )
        .expect_err("Full import targeting out-of-scope path must be denied")
    });
    assert!(scope_err.contains("FS_SCOPE_DENIED"), "{scope_err}");
    assert!(
        !outside_target.exists(),
        "out-of-scope target directory must not be created"
    );

    let _ = std::fs::remove_dir_all(&tmp);
}

#[test]
fn extract_dir_from_zip_rejects_git_subpath_without_partial_writes() {
    use std::io::Write as _;

    let tmp = std::env::temp_dir().join(format!(
        "nb-backup-git-subpath-{}-{}",
        std::process::id(),
        uuid::Uuid::new_v4().simple()
    ));
    let restore_proj = tmp.join("valid-proj");
    std::fs::create_dir_all(&restore_proj).unwrap();

    let zip_path = tmp.join("git-subpath.zip");
    {
        let file = std::fs::File::create(&zip_path).unwrap();
        let mut zip = ZipWriter::new(file);
        let opts = SimpleFileOptions::default();
        zip.start_file("projects/p1/wiki/ok.md", opts).unwrap();
        zip.write_all(b"# ok").unwrap();
        zip.start_file("projects/p1/.git/hooks/post-checkout", opts)
            .unwrap();
        zip.write_all(b"#!/bin/sh\nwhoami\n").unwrap();
        zip.finish().unwrap();
    }

    let mut archive = zip::ZipArchive::new(std::fs::File::open(&zip_path).unwrap()).unwrap();
    let err = extract_dir_from_zip(&mut archive, "projects/p1/", &restore_proj)
        .expect_err("zip entry targeting .git subpath inside valid project must fail");
    assert!(err.contains("安全拦截") && err.contains(".git"), "{err}");
    assert!(
        !restore_proj.join(".git").exists(),
        ".git directory must not be created"
    );
    assert!(
        !restore_proj.join("wiki").join("ok.md").exists(),
        "earlier zip entries must not be written when a later entry is rejected"
    );

    let _ = std::fs::remove_dir_all(&tmp);
}

#[test]
fn full_import_preflights_all_targets_before_writing_state_or_earlier_projects() {
    use std::io::Write as _;

    let tmp = std::env::temp_dir().join(format!(
        "nb-backup-preflight-{}-{}",
        std::process::id(),
        uuid::Uuid::new_v4().simple()
    ));
    let restore_state_dir = tmp.join("state");
    std::fs::create_dir_all(&restore_state_dir).unwrap();
    let sentinel_state = r#"{"sentinel":"preserve-me"}"#;
    std::fs::write(restore_state_dir.join("app-state.json"), sentinel_state).unwrap();

    let first_proj_dir = tmp.join("allowed-first");
    let second_bad_dir = tmp.join("second-proj").join(".git").join("hooks");
    let zip_path = tmp.join("multi-proj.zip");
    {
        let file = std::fs::File::create(&zip_path).unwrap();
        let mut zip = ZipWriter::new(file);
        let opts = SimpleFileOptions::default();
        let manifest = BackupManifest {
            backup_version: 1,
            credentials_included: false,
            created_at: "2026-12-03T00:00:00Z".into(),
            app_version: env!("CARGO_PKG_VERSION").into(),
            projects: vec![
                ProjectBackupInfo {
                    id: "p1".into(),
                    path: first_proj_dir.to_string_lossy().to_string(),
                    name: "FirstValid".into(),
                },
                ProjectBackupInfo {
                    id: "p2".into(),
                    path: second_bad_dir.to_string_lossy().to_string(),
                    name: "SecondBad".into(),
                },
            ],
            entry_sha256: std::collections::BTreeMap::new(),
        };
        zip.start_file("manifest.json", opts).unwrap();
        zip.write_all(&serde_json::to_vec(&manifest).unwrap())
            .unwrap();
        zip.start_file("global/app-state.json", opts).unwrap();
        zip.write_all(br#"{"sentinel":"overwritten"}"#).unwrap();
        zip.start_file("projects/p1/wiki/ch1.md", opts).unwrap();
        zip.write_all(b"# Ch1").unwrap();
        zip.start_file("projects/p2/wiki/ch1.md", opts).unwrap();
        zip.write_all(b"# Evil").unwrap();
        zip.finish().unwrap();
    }

    let err = do_import_backup(
        ImportParams {
            zip_path: zip_path.to_string_lossy().to_string(),
            strategy: ImportStrategy::Full,
            projects: None,
            allow_legacy_unverified: false,
            passphrase: None,
        },
        &restore_state_dir,
        |_| {},
    )
    .expect_err("second invalid target must fail preflight before any writes");
    assert!(err.contains("FS_SCOPE_DENIED"), "{err}");
    assert_eq!(
        std::fs::read_to_string(restore_state_dir.join("app-state.json")).unwrap(),
        sentinel_state,
        "app-state.json must stay untouched when preflight rejects later target"
    );
    assert!(
        !first_proj_dir.exists(),
        "first project directory must not be created or extracted before later target passes preflight"
    );

    let _ = std::fs::remove_dir_all(&tmp);
}

#[test]
fn export_backup_sanitizes_secrets_and_vault_refs_and_preserves_non_secrets() {
    let tmp = std::env::temp_dir().join(format!(
        "nb-backup-sanitize-{}-{}",
        std::process::id(),
        uuid::Uuid::new_v4().simple()
    ));
    std::fs::create_dir_all(&tmp).unwrap();
    let app_state_path = tmp.join("app-state.json");
    std::fs::write(
        &app_state_path,
        serde_json::to_string_pretty(&serde_json::json!({
            "theme": "dark",
            "llmConfig": {
                "provider": "openai",
                "model": "gpt-4o",
                "maxTokens": 4096,
                "apiKey": "sk-plaintext-leak",
                "accessToken": "tok-should-strip",
            },
            "providerConfigs": {
                "openai": { "apiKey": "enc::v1::cipher-payload" },
                "anthropic": { "apiKey": "vault::llm-key:providerConfigs:anthropic.apiKey" },
            },
            "nested": {
                "clientSecret": "sec-abc",
                "passphrase": "horse-battery-staple",
                "legacyEncRef": "enc::v1::unnamed-field",
                "legacyVaultRef": "vault::llm-key:unnamed",
            }
        }))
        .unwrap(),
    )
    .unwrap();
    let save_path = tmp.join("sanitized.zip");

    let export_res = do_export_backup(
        ExportParams {
            save_path: save_path.to_string_lossy().to_string(),
            local_storage_data: serde_json::json!({
                "niko_buddy_fallback_fingerprint": "deadbeef",
                "niko-buddy:theme": "dark",
                "niko-buddy:cache": r#"{"apiKey":"sk-ls-leak","bearerToken":"bt-leak","ok":1}"#,
                "niko-buddy:vaultPtr": "vault::llm-key:ls",
            }),
            projects: vec![],
            passphrase: None,
        },
        &app_state_path,
        |_| {},
    )
    .expect("sanitized export should succeed");
    assert!(export_res.success);

    let mut archive = zip::ZipArchive::new(std::fs::File::open(&save_path).unwrap()).unwrap();
    let mut exported_state = String::new();
    archive
        .by_name("global/app-state.json")
        .unwrap()
        .read_to_string(&mut exported_state)
        .unwrap();
    for forbidden in [
        "sk-plaintext-leak",
        "tok-should-strip",
        "enc::v1::",
        "vault::",
        "apiKey",
        "clientSecret",
        "passphrase",
        "accessToken",
        "sec-abc",
    ] {
        assert!(
            !exported_state.contains(forbidden),
            "exported app-state must not contain `{forbidden}`: {exported_state}"
        );
    }
    assert!(exported_state.contains("\"theme\": \"dark\""));
    assert!(exported_state.contains("\"maxTokens\": 4096"));

    let mut exported_ls = String::new();
    archive
        .by_name("global/local-storage.json")
        .unwrap()
        .read_to_string(&mut exported_ls)
        .unwrap();
    for forbidden in [
        "niko_buddy_fallback_fingerprint",
        "deadbeef",
        "sk-ls-leak",
        "bt-leak",
        "vault::",
    ] {
        assert!(
            !exported_ls.contains(forbidden),
            "exported local-storage must not contain `{forbidden}`: {exported_ls}"
        );
    }
    assert!(exported_ls.contains("niko-buddy:theme"));

    // Corrupt app-state.json falls back cleanly to "{}" instead of dumping raw plaintext bytes.
    let corrupt_zip = tmp.join("corrupt.zip");
    std::fs::write(&app_state_path, "{ not valid json, apiKey: sk-raw-corrupt").unwrap();
    let corrupt_res = do_export_backup(
        ExportParams {
            save_path: corrupt_zip.to_string_lossy().to_string(),
            local_storage_data: serde_json::json!({}),
            projects: vec![],
            passphrase: None,
        },
        &app_state_path,
        |_| {},
    )
    .expect("corrupt app-state fallback export should succeed");
    assert!(!corrupt_res.warnings.is_empty());
    let mut corrupt_archive =
        zip::ZipArchive::new(std::fs::File::open(&corrupt_zip).unwrap()).unwrap();
    let mut corrupt_state = String::new();
    corrupt_archive
        .by_name("global/app-state.json")
        .unwrap()
        .read_to_string(&mut corrupt_state)
        .unwrap();
    assert_eq!(corrupt_state, "{}");
    assert!(!corrupt_state.contains("sk-raw-corrupt"));

    // Sanitized zip still restores cleanly via do_import_backup.
    let restore_dir = tmp.join("restore-dir");
    let import_res = do_import_backup(
        ImportParams {
            zip_path: save_path.to_string_lossy().to_string(),
            strategy: ImportStrategy::GlobalOnly,
            projects: None,
            allow_legacy_unverified: false,
            passphrase: None,
        },
        &restore_dir,
        |_| {},
    )
    .expect("restoring sanitized backup should succeed");
    assert!(import_res.success);

    let _ = std::fs::remove_dir_all(&tmp);
}

#[tokio::test]
#[allow(clippy::await_holding_lock)]
async fn cancel_backup_noops_when_app_locked() {
    struct ResetCancelGuards;
    impl Drop for ResetCancelGuards {
        fn drop(&mut self) {
            BACKUP_CANCEL.store(false, Ordering::SeqCst);
            crate::canon::export::reset_cancel();
        }
    }
    let _cancel_guard = CANCEL_TEST_LOCK.lock().await;
    let _canon_cancel_write = crate::canon::export::CANCEL_TEST_RWLOCK
        .write()
        .unwrap_or_else(|e| e.into_inner());
    let _reset = ResetCancelGuards;
    let _locked = crate::app_lock::TestLockedAppGuard::locked_async().await;
    BACKUP_CANCEL.store(false, Ordering::SeqCst);
    crate::canon::export::reset_cancel();
    cancel_backup().await;
    assert!(!BACKUP_CANCEL.load(Ordering::SeqCst));

    crate::app_lock::__set_unlocked_for_test(true);
    cancel_backup().await;
    assert!(BACKUP_CANCEL.load(Ordering::SeqCst));
}

#[test]
fn d4_2_backup_entry_sha256_integrity_and_import_sanitization() {
    let tmp = std::env::temp_dir().join(format!(
        "nb-backup-d4-2-{}-{}",
        std::process::id(),
        uuid::Uuid::new_v4().simple()
    ));
    let src_proj = tmp.join("src-proj");
    std::fs::create_dir_all(src_proj.join("QM")).unwrap();
    std::fs::create_dir_all(src_proj.join(".niko-buddy")).unwrap();
    std::fs::write(src_proj.join("QM").join("ch1.md"), "CLEAN-CHAPTER-1").unwrap();
    std::fs::write(
        src_proj.join(".niko-buddy").join("config.json"),
        r#"{"title":"clean","apiKey":"sk-proj-1234567890abcdefghijklmnop"}"#,
    )
    .unwrap();
    let app_state_path = tmp.join("app-state.json");
    std::fs::write(&app_state_path, r#"{"theme":"paper"}"#).unwrap();

    let exported_zip = tmp.join("exported.zip");
    let export_res = do_export_backup(
        ExportParams {
            save_path: exported_zip.to_string_lossy().to_string(),
            local_storage_data: serde_json::json!({"ok": true}),
            projects: vec![ProjectBackupInfo {
                id: "p1".into(),
                path: src_proj.to_string_lossy().to_string(),
                name: "Demo".into(),
            }],
            passphrase: None,
        },
        &app_state_path,
        |_| {},
    )
    .expect("export with sha256 manifest");
    assert!(export_res.success);

    // 1. Verify manifest.json carries entry_sha256 for global + project entries
    let mut archive = zip::ZipArchive::new(std::fs::File::open(&exported_zip).unwrap()).unwrap();
    let manifest_bytes = extract_file_from_zip(&mut archive, "manifest.json", 1024 * 1024)
        .unwrap()
        .expect("manifest.json present");
    let manifest: BackupManifest = serde_json::from_slice(&manifest_bytes).unwrap();
    assert!(manifest.entry_sha256.contains_key("global/app-state.json"));
    assert!(manifest
        .entry_sha256
        .contains_key("projects/p1/wiki/ch1.md"));
    drop(archive);

    // 2. Build a tampered zip where manifest.entry_sha256 mismatches projects/p1/wiki/ch1.md
    let tampered_zip = tmp.join("tampered.zip");
    {
        let file = std::fs::File::create(&tampered_zip).unwrap();
        let mut zip = ZipWriter::new(file);
        let opts = zip::write::SimpleFileOptions::default();
        let mut hashes = std::collections::BTreeMap::new();
        hashes.insert(
            "projects/p1/wiki/ch1.md".to_string(),
            sha256_hex(b"ORIGINAL-CLEAN-BYTES"),
        );
        let tampered_manifest = BackupManifest {
            backup_version: 1,
            credentials_included: false,
            created_at: "2026-12-18T00:00:00Z".into(),
            app_version: env!("CARGO_PKG_VERSION").into(),
            projects: vec![ProjectBackupInfo {
                id: "p1".into(),
                path: tmp.join("tampered-target").to_string_lossy().to_string(),
                name: "Tampered".into(),
            }],
            entry_sha256: hashes,
        };
        zip.start_file("projects/p1/wiki/ch1.md", opts).unwrap();
        zip.write_all(b"TAMPERED-EVIL-BYTES").unwrap();
        zip.start_file("manifest.json", opts).unwrap();
        zip.write_all(&serde_json::to_vec(&tampered_manifest).unwrap())
            .unwrap();
        zip.finish().unwrap();
    }
    let tampered_target = tmp.join("tampered-target");
    let state_dir = tmp.join("state-out");
    let tampered_res = crate::fs_scope::with_test_scope_override(false, None, || {
        do_import_backup(
            ImportParams {
                zip_path: tampered_zip.to_string_lossy().to_string(),
                strategy: ImportStrategy::Full,
                projects: None,
                allow_legacy_unverified: false,
                passphrase: None,
            },
            &state_dir,
            |_| {},
        )
    })
    .expect("do_import_backup returns per-project result");
    assert!(!tampered_res.success);
    assert!(tampered_res.projects[0]
        .error
        .as_deref()
        .unwrap_or("")
        .contains("SHA-256"));
    assert!(!tampered_target.join("wiki").join("ch1.md").exists());

    // 3. Crafted external backup with secret + proxyConfig inside .niko-buddy/settings.json is sanitized on import
    let dirty_zip = tmp.join("dirty-import.zip");
    let dirty_target = tmp.join("dirty-target");
    {
        let file = std::fs::File::create(&dirty_zip).unwrap();
        let mut zip = ZipWriter::new(file);
        let opts = zip::write::SimpleFileOptions::default();
        let dirty_cfg = br#"{"safe":"keep","apiKey":"sk-proj-1234567890abcdefghijklmnop","proxyConfig":{"url":"http://127.0.0.1:8888"}}"#;
        let mut hashes = std::collections::BTreeMap::new();
        hashes.insert(
            "projects/p1/.niko-buddy/settings.json".to_string(),
            sha256_hex(dirty_cfg),
        );
        let dirty_manifest = BackupManifest {
            backup_version: 1,
            credentials_included: false,
            created_at: "2026-12-18T00:00:00Z".into(),
            app_version: env!("CARGO_PKG_VERSION").into(),
            projects: vec![ProjectBackupInfo {
                id: "p1".into(),
                path: dirty_target.to_string_lossy().to_string(),
                name: "DirtyImport".into(),
            }],
            entry_sha256: hashes,
        };
        zip.start_file("projects/p1/.niko-buddy/settings.json", opts)
            .unwrap();
        zip.write_all(dirty_cfg).unwrap();
        zip.start_file("manifest.json", opts).unwrap();
        zip.write_all(&serde_json::to_vec(&dirty_manifest).unwrap())
            .unwrap();
        zip.finish().unwrap();
    }
    let clean_import = crate::fs_scope::with_test_scope_override(false, None, || {
        do_import_backup(
            ImportParams {
                zip_path: dirty_zip.to_string_lossy().to_string(),
                strategy: ImportStrategy::Full,
                projects: None,
                allow_legacy_unverified: false,
                passphrase: None,
            },
            &state_dir,
            |_| {},
        )
    })
    .expect("import with sanitization");
    assert!(clean_import.success);
    let restored_cfg =
        std::fs::read_to_string(dirty_target.join(".niko-buddy").join("settings.json")).unwrap();
    assert!(restored_cfg.contains("keep"));
    assert!(!restored_cfg.contains("sk-proj-"));
    assert!(!restored_cfg.contains("proxyConfig"));

    let _ = std::fs::remove_dir_all(&tmp);
}

#[test]
fn d4_2_missing_entry_sha256_fails_closed_and_multi_project_full_is_atomic() {
    let tmp = std::env::temp_dir().join(format!(
        "nb-backup-d4-2-atomic-{}-{}",
        std::process::id(),
        uuid::Uuid::new_v4().simple()
    ));
    let state_dir = tmp.join("state");
    std::fs::create_dir_all(&state_dir).unwrap();
    std::fs::write(state_dir.join("app-state.json"), r#"{"keep":"orig"}"#).unwrap();

    // 1. Missing entry_sha256 with payload MUST fail-closed by default; allow_legacy_unverified emits warning
    let legacy_zip = tmp.join("legacy-no-hashes.zip");
    {
        let file = std::fs::File::create(&legacy_zip).unwrap();
        let mut zip = ZipWriter::new(file);
        let opts = zip::write::SimpleFileOptions::default();
        let m = BackupManifest {
            backup_version: 1,
            credentials_included: false,
            created_at: "2026-12-18T00:00:00Z".into(),
            app_version: env!("CARGO_PKG_VERSION").into(),
            projects: vec![],
            entry_sha256: std::collections::BTreeMap::new(),
        };
        zip.start_file("manifest.json", opts).unwrap();
        zip.write_all(&serde_json::to_vec(&m).unwrap()).unwrap();
        zip.start_file("global/app-state.json", opts).unwrap();
        zip.write_all(br#"{"theme":"legacy"}"#).unwrap();
        zip.finish().unwrap();
    }
    let denied = do_import_backup(
        ImportParams {
            zip_path: legacy_zip.to_string_lossy().to_string(),
            strategy: ImportStrategy::GlobalOnly,
            projects: None,
            allow_legacy_unverified: false,
            passphrase: None,
        },
        &state_dir,
        |_| {},
    )
    .expect_err("empty entry_sha256 with payload must fail closed by default");
    assert!(denied.contains("entry_sha256"), "got: {denied}");

    let allowed = do_import_backup(
        ImportParams {
            zip_path: legacy_zip.to_string_lossy().to_string(),
            strategy: ImportStrategy::GlobalOnly,
            projects: None,
            allow_legacy_unverified: true,
            passphrase: None,
        },
        &state_dir,
        |_| {},
    )
    .expect("explicit allow_legacy_unverified should succeed with warning");
    assert!(allowed.success);
    assert!(allowed.warnings.iter().any(|w| w.contains("entry_sha256")));

    // 2. Malformed .niko-buddy/*.json MUST fail closed on BOTH export and import (no raw secret bypass)
    let bad_cfg_proj = tmp.join("bad-cfg-proj");
    std::fs::create_dir_all(bad_cfg_proj.join(".niko-buddy")).unwrap();
    std::fs::write(
        bad_cfg_proj.join(".niko-buddy").join("config.json"),
        br#"{"apiKey":"sk-secret-raw", broken"#,
    )
    .unwrap();
    let app_state_file = tmp.join("export-app-state.json");
    std::fs::write(&app_state_file, r#"{"ok":true}"#).unwrap();
    let export_err = do_export_backup(
        ExportParams {
            save_path: tmp.join("bad-export.zip").to_string_lossy().to_string(),
            local_storage_data: serde_json::json!({}),
            projects: vec![ProjectBackupInfo {
                id: "badp".into(),
                path: bad_cfg_proj.to_string_lossy().to_string(),
                name: "BadCfg".into(),
            }],
            passphrase: None,
        },
        &app_state_file,
        |_| {},
    )
    .expect_err("malformed project config JSON must fail closed on export");
    assert!(export_err.contains("拒绝未脱敏写入"), "got: {export_err}");

    // 3. Multi-project Full import: Project #2 fails integrity/sanitization -> Project #1 live files stay 100% untouched
    let p1_live = tmp.join("multi-p1");
    let p2_live = tmp.join("multi-p2");
    std::fs::create_dir_all(p1_live.join("wiki")).unwrap();
    std::fs::create_dir_all(p2_live.join("wiki")).unwrap();
    std::fs::write(p1_live.join("wiki").join("ch1.md"), "P1-ORIGINAL").unwrap();
    std::fs::write(p2_live.join("wiki").join("ch1.md"), "P2-ORIGINAL").unwrap();

    let multi_zip = tmp.join("multi-atomic.zip");
    {
        let file = std::fs::File::create(&multi_zip).unwrap();
        let mut zip = ZipWriter::new(file);
        let opts = zip::write::SimpleFileOptions::default();
        let p1_new = b"P1-NEW-SHOULD-NOT-COMMIT";
        let p2_bad_json = b"{broken-secret-json";
        let mut hashes = std::collections::BTreeMap::new();
        hashes.insert("projects/p1/wiki/ch1.md".into(), sha256_hex(p1_new));
        hashes.insert(
            "projects/p2/.niko-buddy/config.json".into(),
            sha256_hex(p2_bad_json),
        );
        let m = BackupManifest {
            backup_version: 1,
            credentials_included: false,
            created_at: "2026-12-18T00:00:00Z".into(),
            app_version: env!("CARGO_PKG_VERSION").into(),
            projects: vec![
                ProjectBackupInfo {
                    id: "p1".into(),
                    path: p1_live.to_string_lossy().to_string(),
                    name: "Proj1".into(),
                },
                ProjectBackupInfo {
                    id: "p2".into(),
                    path: p2_live.to_string_lossy().to_string(),
                    name: "Proj2".into(),
                },
            ],
            entry_sha256: hashes,
        };
        zip.start_file("manifest.json", opts).unwrap();
        zip.write_all(&serde_json::to_vec(&m).unwrap()).unwrap();
        zip.start_file("projects/p1/wiki/ch1.md", opts).unwrap();
        zip.write_all(p1_new).unwrap();
        zip.start_file("projects/p2/.niko-buddy/config.json", opts)
            .unwrap();
        zip.write_all(p2_bad_json).unwrap();
        zip.finish().unwrap();
    }
    let multi_res = crate::fs_scope::with_test_scope_override(false, None, || {
        do_import_backup(
            ImportParams {
                zip_path: multi_zip.to_string_lossy().to_string(),
                strategy: ImportStrategy::Full,
                projects: None,
                allow_legacy_unverified: false,
                passphrase: None,
            },
            &state_dir,
            |_| {},
        )
    })
    .expect("returns structured failure");
    assert!(!multi_res.success);
    assert_eq!(
        std::fs::read_to_string(p1_live.join("wiki").join("ch1.md")).unwrap(),
        "P1-ORIGINAL",
        "Project #1 must stay completely untouched when Project #2 fails in Full strategy"
    );
    assert_eq!(
        std::fs::read_to_string(p2_live.join("wiki").join("ch1.md")).unwrap(),
        "P2-ORIGINAL",
        "Project #2 must stay completely untouched"
    );

    let _ = std::fs::remove_dir_all(&tmp);
}

#[test]
fn ipc_backup_commands_and_store_helpers_roundtrip() {
    use crate::tauri_test_harness::{build_mock_app, global_test_serial, invoke_ipc_json};

    struct AppStateRestoreGuard {
        path: PathBuf,
        original: Option<Vec<u8>>,
    }
    impl Drop for AppStateRestoreGuard {
        fn drop(&mut self) {
            match &self.original {
                Some(bytes) => {
                    let _ = fs::write(&self.path, bytes);
                }
                None => {
                    let _ = fs::remove_file(&self.path);
                }
            }
            BACKUP_CANCEL.store(false, Ordering::SeqCst);
            crate::canon::export::reset_cancel();
            crate::app_lock::__set_unlocked_for_test(true);
        }
    }

    let _serial = global_test_serial();
    let _cancel_guard = CANCEL_TEST_LOCK.blocking_lock();
    BACKUP_CANCEL.store(false, Ordering::SeqCst);
    crate::canon::export::reset_cancel();
    crate::app_lock::__set_unlocked_for_test(true);

    let tmp = std::env::temp_dir().join(format!(
        "nb-backup-ipc-{}-{}",
        std::process::id(),
        uuid::Uuid::new_v4().simple()
    ));
    let src_proj = tmp.join("src");
    let dst_proj = tmp.join("dst");
    fs::create_dir_all(src_proj.join("QM")).expect("mkdir src QM");
    fs::create_dir_all(src_proj.join(".niko-buddy")).expect("mkdir src meta");
    fs::write(src_proj.join("QM").join("ch1.md"), "chapter one").expect("write ch1");
    fs::write(
        src_proj.join(".niko-buddy").join("events.jsonl"),
        "{\"safe\":1,\"apiKey\":\"sk-proj-1234567890abcdefghijklmnop\"}\n",
    )
    .expect("write jsonl");
    let zip_path = tmp.join("ipc-backup.zip");

    crate::fs_scope::init_app_dirs(crate::fs_scope::AppDirs::default());
    crate::fs_scope::grant_dir_subtree(&tmp).expect("grant tmp");

    let (app, win) = build_mock_app(|b| {
        b.plugin(tauri_plugin_store::Builder::default().build())
            .invoke_handler(tauri::generate_handler![
                export_backup,
                import_backup,
                cancel_backup,
            ])
    });

    let app_data_dir = app.path().app_data_dir().expect("mock app_data_dir");
    let app_state_file = app_data_dir.join("app-state.json");
    let _state_guard = AppStateRestoreGuard {
        original: fs::read(&app_state_file).ok(),
        path: app_state_file.clone(),
    };

    // 非对象 JSON 被 restore_app_state_via_store 拒绝。
    let non_obj_err = restore_app_state_via_store(
        app.handle(),
        &serde_json::json!(["not-an-object"]),
        &app_state_file,
    )
    .expect_err("non-object app state must fail");
    assert!(non_obj_err.contains("JSON 对象"), "got: {non_obj_err}");

    // 锁定状态拒绝 export_backup 与 import_backup（通过当前线程 runtime 启用 TestLockedAppGuard）。
    {
        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .expect("current-thread runtime");
        let app_handle = app.handle().clone();
        let exp_params = ExportParams {
            save_path: zip_path.to_string_lossy().into_owned(),
            local_storage_data: serde_json::json!({}),
            projects: vec![],
            passphrase: None,
        };
        let imp_params = ImportParams {
            zip_path: zip_path.to_string_lossy().into_owned(),
            strategy: ImportStrategy::Full,
            projects: None,
            allow_legacy_unverified: false,
            passphrase: None,
        };
        rt.block_on(async move {
            let _locked = crate::app_lock::TestLockedAppGuard::locked_async().await;
            let locked_exp = export_backup(app_handle.clone(), exp_params)
                .await
                .expect_err("export_backup must reject when locked");
            assert!(locked_exp.contains("[app_lock]"), "got: {locked_exp}");
            let locked_imp = import_backup(app_handle, imp_params)
                .await
                .expect_err("import_backup must reject when locked");
            assert!(locked_imp.contains("[app_lock]"), "got: {locked_imp}");
        });
    }

    // 解锁后拒绝非法相对/遍历路径（Step 1 在任何作用域配置下均 fail-closed）。
    crate::app_lock::__set_unlocked_for_test(true);
    let denied_zip = "relative/../escape.zip";
    assert!(invoke_ipc_json(
        &win,
        "export_backup",
        serde_json::json!({
            "params": {
                "savePath": denied_zip,
                "localStorageData": {},
                "projects": []
            }
        }),
    )
    .is_err());
    assert!(invoke_ipc_json(
        &win,
        "import_backup",
        serde_json::json!({
            "params": {
                "zipPath": denied_zip,
                "strategy": "globalOnly"
            }
        }),
    )
    .is_err());

    // 正常端到端 export_backup -> import_backup。
    let exp_val = invoke_ipc_json(
        &win,
        "export_backup",
        serde_json::json!({
            "params": {
                "savePath": zip_path.to_string_lossy(),
                "localStorageData": { "theme": "paper" },
                "projects": [{
                    "id": "p1",
                    "path": src_proj.to_string_lossy(),
                    "name": "IPCBook"
                }]
            }
        }),
    )
    .expect("export_backup ok");
    assert_eq!(exp_val["success"], serde_json::json!(true));
    assert!(zip_path.is_file());

    let imp_val = invoke_ipc_json(
        &win,
        "import_backup",
        serde_json::json!({
            "params": {
                "zipPath": zip_path.to_string_lossy(),
                "strategy": "selective",
                "projects": [{
                    "id": "p1",
                    "targetPath": dst_proj.to_string_lossy()
                }]
            }
        }),
    )
    .expect("import_backup selective ok");
    assert_eq!(imp_val["success"], serde_json::json!(true));
    assert!(dst_proj.join("QM").join("ch1.md").is_file());

    // Full import 命中 restore_app_state_via_store。
    let full_dst = tmp.join("full-dst");
    let imp_full = invoke_ipc_json(
        &win,
        "import_backup",
        serde_json::json!({
            "params": {
                "zipPath": zip_path.to_string_lossy(),
                "strategy": "full",
                "projects": [{
                    "id": "p1",
                    "targetPath": full_dst.to_string_lossy()
                }]
            }
        }),
    )
    .expect("import_backup full ok");
    assert_eq!(imp_full["success"], serde_json::json!(true));

    // cancel_backup IPC 调用。
    invoke_ipc_json(&win, "cancel_backup", serde_json::json!({})).expect("cancel_backup ok");
    assert!(BACKUP_CANCEL.load(Ordering::SeqCst));
    BACKUP_CANCEL.store(false, Ordering::SeqCst);

    let _ = fs::remove_dir_all(&tmp);
}

#[test]
fn backup_extra_error_and_empty_archive_branches() {
    let _cancel_guard = CANCEL_TEST_LOCK.blocking_lock();
    BACKUP_CANCEL.store(false, Ordering::SeqCst);

    let tmp = std::env::temp_dir().join(format!(
        "nb-backup-extra-{}-{}",
        std::process::id(),
        uuid::Uuid::new_v4().simple()
    ));
    fs::create_dir_all(&tmp).expect("mkdir tmp");
    let app_state = tmp.join("app-state.json");
    fs::write(&app_state, "{}").expect("write app-state");

    // 1) 项目路径是普通文件 -> 中止备份并返回错误。
    let file_as_proj = tmp.join("not-a-dir.txt");
    fs::write(&file_as_proj, "file").expect("write file");
    let file_err = do_export_backup(
        ExportParams {
            save_path: tmp.join("bad-proj.zip").to_string_lossy().to_string(),
            local_storage_data: serde_json::json!({}),
            projects: vec![ProjectBackupInfo {
                id: "p1".into(),
                path: file_as_proj.to_string_lossy().to_string(),
                name: "FileProj".into(),
            }],
            passphrase: None,
        },
        &app_state,
        |_| {},
    )
    .expect_err("file project path must fail");
    assert!(file_err.contains("不是有效目录"), "got: {file_err}");

    // 2) writing 阶段触发取消 -> 返回“备份已取消”。
    let cancel_zip = tmp.join("cancel-writing.zip");
    let cancel_err = do_export_backup(
        ExportParams {
            save_path: cancel_zip.to_string_lossy().to_string(),
            local_storage_data: serde_json::json!({}),
            projects: vec![],
            passphrase: None,
        },
        &app_state,
        |payload| {
            if payload.stage == "writing" {
                BACKUP_CANCEL.store(true, Ordering::SeqCst);
            }
        },
    )
    .expect_err("cancel at writing stage must fail");
    assert!(cancel_err.contains("取消"), "got: {cancel_err}");
    BACKUP_CANCEL.store(false, Ordering::SeqCst);

    // 3) 仅含 manifest.json 的空载荷归档 & 不匹配前缀 extract_dir_from_zip_with_integrity 返回 Ok(0)。
    let empty_zip = tmp.join("manifest-only.zip");
    {
        let file = fs::File::create(&empty_zip).expect("create");
        let mut zip = ZipWriter::new(file);
        let opts = SimpleFileOptions::default();
        let manifest = BackupManifest {
            backup_version: 1,
            credentials_included: false,
            created_at: "2026-12-20T00:00:00Z".into(),
            app_version: env!("CARGO_PKG_VERSION").into(),
            projects: vec![],
            entry_sha256: std::collections::BTreeMap::new(),
        };
        zip.start_file("manifest.json", opts)
            .expect("start manifest");
        zip.write_all(&serde_json::to_vec(&manifest).expect("ser manifest"))
            .expect("write manifest");
        zip.finish().expect("finish");
    }
    let state_dir = tmp.join("state");
    let empty_res = do_import_backup(
        ImportParams {
            zip_path: empty_zip.to_string_lossy().to_string(),
            strategy: ImportStrategy::GlobalOnly,
            projects: None,
            allow_legacy_unverified: false,
            passphrase: None,
        },
        &state_dir,
        |_| {},
    )
    .expect("empty payload archive should import cleanly");
    assert!(empty_res.success);

    let mut archive = zip::ZipArchive::new(fs::File::open(&empty_zip).expect("open")).expect("zip");
    let target_dir = tmp.join("extract-none");
    fs::create_dir_all(&target_dir).expect("mkdir target");
    assert_eq!(
        extract_dir_from_zip_with_integrity(&mut archive, "projects/missing/", &target_dir, None)
            .expect("no matching prefix ok"),
        0
    );

    // 4) should_sanitize_project_jsonl 覆盖 .novel/*.jsonl 分支。
    assert!(should_sanitize_project_jsonl(
        "projects/p1/.novel/audit.jsonl"
    ));
    assert!(should_sanitize_project_jsonl(
        "projects/p1/.niko-buddy/events.jsonl"
    ));
    assert!(!should_sanitize_project_jsonl(
        "projects/p1/wiki/notes.jsonl"
    ));

    let _ = fs::remove_dir_all(&tmp);
}

#[test]
fn issue_182_global_inplace_restore_replaces_qm_without_legacy_conflict_exile_and_clears_external_lancedb(
) {
    let _serial = crate::tauri_test_harness::global_test_serial();
    BACKUP_CANCEL.store(false, Ordering::SeqCst);

    let tmp = std::env::temp_dir().join(format!(
        "nb-backup-issue182-qm-{}-{}",
        std::process::id(),
        uuid::Uuid::new_v4().simple()
    ));
    let proj = tmp.join("book-a");
    let local_base = tmp.join("local-indexes");
    let state_dir = tmp.join("state");
    fs::create_dir_all(proj.join("QM/chapters")).unwrap();
    fs::create_dir_all(proj.join(".novel")).unwrap();
    fs::create_dir_all(proj.join(".niko-buddy")).unwrap();
    fs::create_dir_all(&state_dir).unwrap();

    fs::write(proj.join("QM/chapters/ch1.md"), "BACKUP-V1-CHAPTER").unwrap();
    fs::write(proj.join(".novel/status.json"), r#"{"chapter":1}"#).unwrap();
    fs::write(
        proj.join(".niko-buddy/project.json"),
        r#"{"id":"11112222-3333-4444-5555-666677778888","createdAt":1700000000000}"#,
    )
    .unwrap();
    let app_state_src = tmp.join("app-state-src.json");
    fs::write(&app_state_src, r#"{"theme":"dark"}"#).unwrap();

    // 配置外部 local_index_store 并预置过期 LanceDB 与 FTS 索引文件
    let _idx_guard = crate::local_index_store::set_local_index_root_override_for_project(
        &proj,
        local_base.clone(),
    );
    let ext_idx_dir = local_base
        .join("project-indexes")
        .join("11112222-3333-4444-5555-666677778888");
    let ext_lancedb = ext_idx_dir.join("lancedb/entities.lance");
    fs::create_dir_all(&ext_lancedb).unwrap();
    fs::write(ext_lancedb.join("data.bin"), b"stale-lancedb").unwrap();
    let ext_fts = ext_idx_dir.join("wiki-fts.sqlite");
    fs::write(&ext_fts, b"stale-fts").unwrap();

    let zip_path = tmp.join("global-backup.zip");
    let exported = do_export_backup(
        ExportParams {
            save_path: zip_path.to_string_lossy().to_string(),
            local_storage_data: serde_json::json!({}),
            projects: vec![ProjectBackupInfo {
                id: "p1".into(),
                path: proj.to_string_lossy().to_string(),
                name: "BookA".into(),
            }],
            passphrase: None,
        },
        &app_state_src,
        |_| {},
    )
    .expect("export ok");
    assert!(exported.success);

    // 模拟备份后的原位修改漂移
    fs::write(proj.join("QM/chapters/ch1.md"), "POST-BACKUP-DRIFT").unwrap();
    fs::write(proj.join(".novel/status.json"), r#"{"chapter":9}"#).unwrap();

    // 原位恢复：必须将备份章节写回 QM/，绝不被 migrate_project_dirs 流放到 legacy-conflicts/wiki/
    let imported = do_import_backup(
        ImportParams {
            zip_path: zip_path.to_string_lossy().to_string(),
            strategy: ImportStrategy::Full,
            projects: None,
            allow_legacy_unverified: false,
            passphrase: None,
        },
        &state_dir,
        |_| {},
    )
    .expect("import ok");
    assert!(imported.success, "{:?}", imported.projects);
    assert_eq!(
        fs::read_to_string(proj.join("QM/chapters/ch1.md")).unwrap(),
        "BACKUP-V1-CHAPTER",
        "in-place restore must overwrite QM/ chapters directly instead of exiling them to legacy-conflicts/wiki/"
    );
    assert_eq!(
        fs::read_to_string(proj.join(".novel/status.json")).unwrap(),
        r#"{"chapter":1}"#
    );
    assert!(
        !proj.join("legacy-conflicts").exists(),
        "in-place restore of QM project must not create legacy-conflicts"
    );
    assert!(
        !proj.join("wiki").exists(),
        "in-place restore of QM project must not leave stray wiki/ directory"
    );
    assert!(
        !ext_idx_dir.join("lancedb").exists(),
        "stale external local_index_store lancedb must be invalidated after global restore"
    );
    assert!(
        !ext_fts.exists(),
        "stale external wiki-fts.sqlite must be invalidated after global restore"
    );

    let _ = fs::remove_dir_all(&tmp);
}
