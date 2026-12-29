// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

//! `commands::sync_target_config` 单元测试（自 `sync_target_config.rs` 拆分并补齐分支覆盖）。

use super::*;

fn new_temp_dir(tag: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!(
        "nb-sync-cfg-{tag}-{}-{}",
        std::process::id(),
        uuid::Uuid::new_v4().simple()
    ));
    fs::create_dir_all(&dir).expect("create temp dir");
    dir
}

#[test]
fn def_w2_031_load_config_file_distinguishes_missing_from_io_errors() {
    let root = new_temp_dir("config");
    assert!(load_config_file(&root)
        .expect("missing config returns None")
        .is_none());

    // 把 sync-config.json 路径建成目录触发非 NotFound 读错，绝不可伪装成未配置
    let cfg_as_dir = root.join(SYNC_CONFIG_FILE);
    fs::create_dir_all(&cfg_as_dir).expect("create dir at config path");
    let err = load_config_file(&root)
        .expect_err("non-NotFound read error on config path must fail closed");
    assert!(err.contains("read config failed"), "{err}");

    let _ = fs::remove_dir_all(&root);
}

#[test]
fn def_w2_031_conflicts_impl_propagates_non_not_found_errors() {
    let root = new_temp_dir("conflicts");
    assert!(conflicts_impl(&root)
        .expect("missing .novel returns empty")
        .is_empty());

    // 把 .novel 路径建成普通文件触发非 NotFound read_dir 错误，绝不可隐藏为 0 冲突
    fs::write(root.join(".novel"), b"not-a-dir").expect("write .novel file");
    let err = conflicts_impl(&root)
        .expect_err("unreadable/non-directory .novel must return Err instead of 0 conflicts");
    assert!(err.contains("read conflict directory"), "{err}");

    let _ = fs::remove_dir_all(&root);
}

#[test]
fn validate_config_file_and_schedule_cover_cross_block_rejections() {
    let root = new_temp_dir("validate-blocks");
    let target = root.join("backup-target");
    fs::create_dir_all(&target).expect("mkdir target");

    let sample_gh = GitHubConfig {
        owner: "acme".to_string(),
        repo: "novel-backup".to_string(),
        branch: "main".to_string(),
        path_prefix: "/book/".to_string(),
    };
    let sample_local = LocalFolderConfig {
        local_path: target.to_string_lossy().to_string(),
    };

    // schedule 档位
    assert!(validate_schedule(&SyncScheduleFile {
        interval_minutes: 15
    })
    .is_ok());
    assert!(validate_schedule(&SyncScheduleFile {
        interval_minutes: 10
    })
    .expect_err("unsupported interval")
    .contains("must be one of"));

    // from_transport / transport_config / interval_minutes
    let webdav_base = SyncConfig {
        endpoint: "https://dav.example.com/sync".to_string(),
        root: "book".to_string(),
        credential_ref: "nb:webdav:acc1".to_string(),
        enabled: true,
    };
    let from_tr = SyncConfigFile::from_transport(&webdav_base);
    assert_eq!(
        from_tr.interval_minutes(),
        SCHEDULE_DEFAULT_INTERVAL_MINUTES
    );
    assert_eq!(from_tr.transport_config().root, "book");

    // local 缺块 / 混入 github / 合法
    let mut cfg = SyncConfigFile {
        endpoint: "local".to_string(),
        root: String::new(),
        credential_ref: String::new(),
        enabled: true,
        github: None,
        local: None,
        schedule: Some(SyncScheduleFile {
            interval_minutes: 30,
        }),
    };
    assert!(validate_config_file(&cfg)
        .expect_err("local requires block")
        .contains("requires a local block"));
    cfg.local = Some(sample_local.clone());
    cfg.github = Some(sample_gh.clone());
    assert!(validate_config_file(&cfg)
        .expect_err("local rejects github block")
        .contains("github block is only valid"));
    cfg.github = None;
    assert_eq!(cfg.interval_minutes(), 30);
    assert_eq!(cfg.transport_config().root, target.to_string_lossy().trim());
    validate_config_file(&cfg).expect("valid local config");

    // github 混入 local / 缺 github 块
    let gh_with_local = SyncConfigFile {
        endpoint: "github".to_string(),
        root: String::new(),
        credential_ref: "nb:github:acc1".to_string(),
        enabled: true,
        github: Some(sample_gh.clone()),
        local: Some(sample_local.clone()),
        schedule: None,
    };
    assert!(validate_config_file(&gh_with_local)
        .expect_err("github rejects local block")
        .contains("local block is only valid"));
    let gh_missing = SyncConfigFile {
        github: None,
        local: None,
        ..gh_with_local
    };
    assert!(validate_config_file(&gh_missing)
        .expect_err("github requires block")
        .contains("requires a github block"));

    // webdav 混入 github / local
    let dav_gh = SyncConfigFile {
        github: Some(sample_gh),
        ..from_tr.clone()
    };
    assert!(validate_config_file(&dav_gh)
        .expect_err("webdav rejects github block")
        .contains("github block is only valid"));
    let dav_local = SyncConfigFile {
        local: Some(sample_local),
        ..from_tr
    };
    assert!(validate_config_file(&dav_local)
        .expect_err("webdav rejects local block")
        .contains("local block is only valid"));

    let _ = fs::remove_dir_all(&root);
}

#[test]
fn assert_config_no_secret_plaintext_rejects_bad_json_types_and_unknown_keys() {
    assert!(assert_config_no_secret_plaintext("{bad")
        .expect_err("invalid json")
        .contains("not valid JSON"));
    assert!(assert_config_no_secret_plaintext("[]")
        .expect_err("non-object json")
        .contains("must be a JSON object"));
    assert!(assert_config_no_secret_plaintext(
        r#"{"schedule":{"intervalMinutes":15},"token":"x"}"#
    )
    .expect_err("unknown top-level key")
    .contains("config key 'token' is not allowed"));
    assert!(assert_config_no_secret_plaintext(r#"{"github":"bad"}"#)
        .expect_err("github not object")
        .contains("'github' must be an object"));
    assert!(
        assert_config_no_secret_plaintext(r#"{"github":{"owner":"a","secret":"x"}}"#)
            .expect_err("github unknown key")
            .contains("github config key 'secret' is not allowed")
    );
    assert!(assert_config_no_secret_plaintext(r#"{"local":123}"#)
        .expect_err("local not object")
        .contains("'local' must be an object"));
    assert!(
        assert_config_no_secret_plaintext(r#"{"local":{"localPath":"/x","pw":"y"}}"#)
            .expect_err("local unknown key")
            .contains("local config key 'pw' is not allowed")
    );
    assert!(assert_config_no_secret_plaintext(r#"{"schedule":true}"#)
        .expect_err("schedule not object")
        .contains("'schedule' must be an object"));
    assert!(
        assert_config_no_secret_plaintext(r#"{"schedule":{"intervalMinutes":15,"extra":1}}"#)
            .expect_err("schedule unknown key")
            .contains("schedule config key 'extra' is not allowed")
    );
    assert_config_no_secret_plaintext(
        r#"{"endpoint":"local","root":"","credential_ref":"","enabled":true,"local":{"localPath":"/tmp"},"schedule":{"intervalMinutes":15}}"#,
    )
    .expect("valid block config");
}

#[test]
fn load_save_status_open_and_conflicts_cover_lifecycle_and_errors() {
    let root = new_temp_dir("lifecycle");
    let target = new_temp_dir("lifecycle-target");

    // 1) 未配置时 open_target_file 报错
    assert!(open_target_file(&root)
        .expect_err("not configured")
        .contains("not configured"));

    // 2) save_config_file 写入成功 -> load_config / open_target_file 成功
    let cfg = SyncConfigFile {
        endpoint: "local".to_string(),
        root: String::new(),
        credential_ref: String::new(),
        enabled: true,
        github: None,
        local: Some(LocalFolderConfig {
            local_path: target.to_string_lossy().to_string(),
        }),
        schedule: Some(SyncScheduleFile {
            interval_minutes: 60,
        }),
    };
    save_config_file(&root, &cfg).expect("save config");
    assert_eq!(
        load_config(&root).expect("load_config").expect("some").root,
        target.to_string_lossy().trim()
    );
    assert!(open_target_file(&root).expect("open enabled").enabled);

    // 3) 禁用态 open_target_file 报错
    let disabled_cfg = SyncConfigFile {
        enabled: false,
        ..cfg
    };
    save_config_file(&root, &disabled_cfg).expect("save disabled");
    assert!(open_target_file(&root)
        .expect_err("disabled target")
        .contains("disabled"));

    // 4) load_config_file 结构解析失败（通过无明文键检查但字段类型错误）
    let cfg_path = root.join(SYNC_CONFIG_FILE);
    fs::write(
        &cfg_path,
        r#"{"endpoint":"local","root":"","credential_ref":"","enabled":"oops","local":{"localPath":"/tmp"}}"#,
    )
    .expect("write bad typed json");
    assert!(load_config_file(&root)
        .expect_err("bad typed json")
        .contains("parse config failed"));

    // 5) status_impl 读取含 journal 的状态
    let novel_dir = root.join(".novel");
    fs::create_dir_all(&novel_dir).expect("mkdir .novel");
    let journal_entry = serde_json::json!({
        "manifest_id": "m1",
        "revision": 7,
        "device_id": "dev-a",
        "direction": "push",
        "ts": "20261220000000",
        "content_hash": "abc"
    });
    fs::write(
        novel_dir.join("sync-journal.jsonl"),
        format!("{journal_entry}\n"),
    )
    .expect("write journal");
    fs::write(
        &cfg_path,
        serde_json::to_string_pretty(&disabled_cfg).expect("json"),
    )
    .expect("restore valid cfg");
    let status = status_impl(&root).expect("status_impl");
    assert!(status.configured);
    assert!(!status.enabled);
    assert_eq!(status.journal_entries, 1);
    assert_eq!(status.last_direction.as_deref(), Some("push"));
    assert_eq!(status.last_manifest_id.as_deref(), Some("m1"));
    assert_eq!(status.last_revision, Some(7));

    // 6) conflicts_impl 统计冲突目录体积
    let conflict_dir = novel_dir.join(format!("{CONFLICT_PREFIX}dev1-20261220"));
    fs::create_dir_all(&conflict_dir).expect("mkdir conflict");
    fs::write(conflict_dir.join("ch1.md"), b"hello").expect("write conflict file");
    let conflicts = conflicts_impl(&root).expect("conflicts_impl");
    assert_eq!(conflicts.len(), 1);
    assert_eq!(conflicts[0].size, 5);
    assert_eq!(conflicts[0].default_resolution, "keep_both");

    // 7) sanitize_token / unique_run_token / now_ts
    assert_eq!(sanitize_token("!!!"), "0");
    assert_eq!(sanitize_token("a-b_1/!c"), "a-b_1c");
    assert_ne!(unique_run_token("ts"), unique_run_token("ts"));
    assert_eq!(now_ts().len(), 14);

    // 8) save_config_file 父路径是普通文件 -> create config dir failed
    let blocked = new_temp_dir("blocked-parent");
    let parent = blocked
        .join(SYNC_CONFIG_FILE)
        .parent()
        .expect("cfg parent")
        .to_path_buf();
    fs::write(&parent, b"not-a-dir").expect("block parent");
    assert!(save_config_file(&blocked, &disabled_cfg)
        .expect_err("parent is file")
        .contains("create config dir failed"));

    let _ = fs::remove_dir_all(&root);
    let _ = fs::remove_dir_all(&target);
    let _ = fs::remove_dir_all(&blocked);
}

#[test]
fn try_acquire_sync_run_protected_zone_and_snapshot_dir_checks() {
    let root = new_temp_dir("guard-zone");
    let novel_dir = root.join(".novel");
    fs::create_dir_all(&novel_dir).expect("mkdir .novel");

    // 1) try_acquire_sync_run 互斥与释放
    let guard = try_acquire_sync_run(&root).expect("first acquire");
    assert!(try_acquire_sync_run(&root)
        .err()
        .expect("busy while held")
        .contains("another sync cycle is already running"));
    drop(guard);
    let _guard2 = try_acquire_sync_run(&root).expect("re-acquire after drop");

    // 2) assert_artifact_outside_protected_data_zone
    let inside_artifact = novel_dir.join("export.zip");
    assert!(
        assert_artifact_outside_protected_data_zone(&inside_artifact)
            .expect_err("inside .novel rejected")
            .contains("protected data directory")
    );
    assert!(
        assert_artifact_outside_protected_data_zone(&root.join("missing.zip"))
            .expect_err("missing canonicalize err")
            .contains("failed to canonicalize export artifact")
    );
    let outside_file = root.join("safe.zip");
    fs::write(&outside_file, b"ok").expect("write safe file");
    assert_artifact_outside_protected_data_zone(&outside_file).expect("outside allowed");

    // 3) check_snapshot_dir_present (#202.5: validates manifest.json integrity)
    assert!(!check_snapshot_dir_present(&root.join("no-snap")).expect("missing ok"));
    let snap_dir = root.join("snap-dir");
    fs::create_dir_all(&snap_dir).expect("mkdir snap");
    assert!(
        !check_snapshot_dir_present(&snap_dir).expect("empty dir without manifest must be false")
    );
    fs::write(snap_dir.join("manifest.json"), "{corrupt").expect("write corrupt manifest");
    assert!(
        !check_snapshot_dir_present(&snap_dir).expect("corrupt manifest must be false")
    );
    let valid_digest =
        "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855".to_string();
    let valid_manifest = crate::canon::archive::ArchiveManifest {
        schema_version: crate::canon::archive::ARCHIVE_SCHEMA_VERSION,
        id: valid_digest.clone(),
        version: "2.53.0".to_string(),
        created_at: "2026-12-29T00:00:00Z".to_string(),
        blocks: Vec::new(),
        content_digest: valid_digest,
    };
    fs::write(
        snap_dir.join("manifest.json"),
        serde_json::to_vec(&valid_manifest).unwrap(),
    )
    .expect("write valid manifest");
    assert!(check_snapshot_dir_present(&snap_dir).expect("valid snapshot dir ok"));
    assert!(check_snapshot_dir_present(&outside_file)
        .expect_err("file rejected")
        .contains("non-directory"));

    let _ = fs::remove_dir_all(&root);
}

#[cfg(unix)]
#[test]
fn unix_symlink_and_enotdir_guards_in_sync_target_config() {
    use std::os::unix::fs::symlink;

    let root = new_temp_dir("unix");
    let novel_dir = root.join(".novel");
    fs::create_dir_all(&novel_dir).expect("mkdir .novel");

    // 1) 冲突目录内符号链接被跳过
    let conflict_dir = novel_dir.join(format!("{CONFLICT_PREFIX}unix-1"));
    fs::create_dir_all(&conflict_dir).expect("mkdir conflict");
    let real_file = root.join("real.md");
    fs::write(&real_file, b"123456").expect("write real");
    symlink(&real_file, conflict_dir.join("link.md")).expect("symlink conflict file");
    let conflicts = conflicts_impl(&root).expect("conflicts ok");
    assert_eq!(conflicts.len(), 1);
    assert_eq!(conflicts[0].size, 0);

    // 2) 指向受保护区的符号链接被 assert_artifact_outside_protected_data_zone 拦截
    let secret_in_novel = novel_dir.join("status.json");
    fs::write(&secret_in_novel, b"{}").expect("write status");
    let link_to_novel = root.join("outside-link.zip");
    symlink(&secret_in_novel, &link_to_novel).expect("symlink to .novel");
    assert!(assert_artifact_outside_protected_data_zone(&link_to_novel)
        .expect_err("symlink into .novel rejected")
        .contains("protected data directory"));

    // 3) check_snapshot_dir_present 拒绝符号链接与 ENOTDIR
    let snap_link = root.join("snap-link");
    symlink(&conflict_dir, &snap_link).expect("symlink snap");
    assert!(check_snapshot_dir_present(&snap_link)
        .expect_err("symlink snap rejected")
        .contains("symlink"));
    assert!(check_snapshot_dir_present(&real_file.join("child"))
        .expect_err("ENOTDIR must fail closed")
        .contains("inspect snapshot directory"));

    let _ = fs::remove_dir_all(&root);
}
