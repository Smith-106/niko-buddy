// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use super::*;
use crate::commands::sync_target::{
    save_config_file, LocalFolderConfig, SyncConfigFile, LOCAL_ENDPOINT,
};
use crate::tauri_test_harness::{build_mock_app, global_test_serial};
use std::fs;
use tauri::Manager;

struct TempDirGuard(PathBuf);

impl TempDirGuard {
    fn new(tag: &str) -> Self {
        let path = std::env::temp_dir().join(format!(
            "nb-sched-w3b-{tag}-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4().simple()
        ));
        fs::create_dir_all(&path).expect("create temp dir");
        Self(path)
    }

    fn path(&self) -> &Path {
        &self.0
    }
}

impl Drop for TempDirGuard {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

fn local_cfg(target: &Path, enabled: bool) -> SyncConfigFile {
    SyncConfigFile {
        endpoint: LOCAL_ENDPOINT.to_string(),
        root: String::new(),
        credential_ref: String::new(),
        enabled,
        github: None,
        local: Some(LocalFolderConfig {
            local_path: target.to_string_lossy().replace('\\', "/"),
        }),
        schedule: None,
    }
}

#[test]
fn latest_auto_artifact_picks_newer_zip_by_mtime() {
    let project = TempDirGuard::new("latest-art");
    let auto_dir = project.path().join(AUTO_BACKUP_DIR);
    fs::create_dir_all(&auto_dir).expect("mkdir auto");
    let older = auto_dir.join("a-old.zip");
    fs::write(&older, b"old").expect("write old");
    std::thread::sleep(Duration::from_millis(30));
    let newer = auto_dir.join("b-new.zip");
    fs::write(&newer, b"new").expect("write new");

    let picked = latest_auto_artifact(project.path()).expect("picked zip");
    assert_eq!(picked, newer);
}

#[tokio::test]
async fn run_cycle_propagates_append_skip_journal_errors() {
    let project = TempDirGuard::new("journal-err");
    let remote = TempDirGuard::new("journal-remote");
    // Occupy journal file path with a directory so append_skip_journal fails.
    fs::create_dir_all(project.path().join(".novel/sync-journal.jsonl"))
        .expect("mkdir journal blocker");

    // 1) NotConfigured path hits L325-326, L339.
    let err_unconf = run_cycle(project.path(), "dev-1", "2026-01-01T00:00:00Z")
        .await
        .unwrap_err();
    assert!(!err_unconf.is_empty());

    // 2) Disabled path hits L330.
    save_config_file(project.path(), &local_cfg(remote.path(), false)).expect("save disabled");
    let err_disabled = run_cycle(project.path(), "dev-1", "2026-01-01T00:00:00Z")
        .await
        .unwrap_err();
    assert!(!err_disabled.is_empty());

    // 3) NoArtifact path hits L334.
    save_config_file(project.path(), &local_cfg(remote.path(), true)).expect("save enabled");
    let err_no_art = run_cycle(project.path(), "dev-1", "2026-01-01T00:00:00Z")
        .await
        .unwrap_err();
    assert!(!err_no_art.is_empty());
}

#[test]
fn run_cycle_unchanged_skip_journal_and_start_scope_validation() {
    let _serial = global_test_serial();
    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .expect("build current_thread runtime");

    let project = TempDirGuard::new("scope-proj");
    let remote = TempDirGuard::new("scope-remote");
    crate::fs_scope::grant_dir_subtree(project.path()).expect("grant project root");
    save_config_file(project.path(), &local_cfg(remote.path(), true)).expect("save cfg");

    // Unchanged journal error: run once with valid journal & zip, then swap journal to a directory.
    let auto_dir = project.path().join(AUTO_BACKUP_DIR);
    fs::create_dir_all(&auto_dir).expect("mkdir auto");
    fs::write(auto_dir.join("chapter.zip"), b"fake-zip-bytes").expect("write zip");

    let first = rt
        .block_on(run_cycle(project.path(), "dev-1", "2026-01-01T00:00:00Z"))
        .expect("first cycle");
    assert!(first.ran);

    let journal_path = project.path().join(".novel/sync-journal.jsonl");
    let _ = fs::remove_file(&journal_path);
    fs::create_dir_all(&journal_path).expect("block journal with dir");
    let err_unchanged = rt
        .block_on(run_cycle(project.path(), "dev-1", "2026-01-01T00:01:00Z"))
        .unwrap_err();
    assert!(!err_unchanged.is_empty());

    // sync_scheduler_start rejects protected project data zone targets deterministically.
    // Write raw JSON bypassing save_config_file validation so load_config_file feeds it to start.
    let bad_cfg = local_cfg(&project.path().join(".novel"), true);
    let cfg_path = project
        .path()
        .join(crate::commands::sync_target::SYNC_CONFIG_FILE);
    fs::create_dir_all(cfg_path.parent().expect("cfg parent")).expect("mkdir cfg parent");
    fs::write(
        &cfg_path,
        serde_json::to_string_pretty(&bad_cfg).expect("encode bad cfg"),
    )
    .expect("write bad cfg");
    let (app, _win) = build_mock_app(|b| b.manage(SyncSchedulerState::default()));
    let state: tauri::State<SyncSchedulerState> = app.state();
    let err_scope = rt
        .block_on(sync_scheduler_start(
            app.handle().clone(),
            state,
            project.path().to_string_lossy().into_owned(),
            "dev-1".to_string(),
            Some(15),
        ))
        .unwrap_err();
    assert!(!err_scope.is_empty());
}

#[test]
fn w3c4_scheduler_artifact_order_cycle_errors_and_loop_exit() {
    let _serial = global_test_serial();
    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .expect("build current_thread runtime");

    // 1) latest_auto_artifact picks newest when older, newest, and middle zips exist
    let project = TempDirGuard::new("w3c4-art");
    let auto_dir = project.path().join(AUTO_BACKUP_DIR);
    fs::create_dir_all(&auto_dir).expect("mkdir auto");
    fs::write(auto_dir.join("1-old.zip"), b"old").unwrap();
    std::thread::sleep(Duration::from_millis(25));
    let newest = auto_dir.join("2-newest.zip");
    fs::write(&newest, b"new").unwrap();
    // Write a non-zip file and a directory with .zip extension after newest; both must be skipped
    fs::write(auto_dir.join("ignore.txt"), b"txt").unwrap();
    fs::create_dir_all(auto_dir.join("dir.zip")).unwrap();
    assert_eq!(latest_auto_artifact(project.path()), Some(newest));

    // 2) run_cycle propagates corrupt config load error (L325)
    let corrupt = TempDirGuard::new("w3c4-corrupt");
    let cfg_path = corrupt
        .path()
        .join(crate::commands::sync_target::SYNC_CONFIG_FILE);
    fs::create_dir_all(cfg_path.parent().unwrap()).unwrap();
    fs::write(&cfg_path, b"{bad json").unwrap();
    let err_cfg = rt
        .block_on(run_cycle(corrupt.path(), "dev-1", "2026-01-01T00:00:00Z"))
        .expect_err("corrupt config must error");
    assert!(!err_cfg.is_empty());

    // 3) run_cycle propagates pull_configured error when another device pushed a newer revision (#137.3)
    let pull_err_proj = TempDirGuard::new("w3c4-pull-err");
    let peer_proj = TempDirGuard::new("w3c4-peer");
    let remote = TempDirGuard::new("w3c4-remote");
    crate::fs_scope::grant_dir_subtree(remote.path()).unwrap();
    save_config_file(pull_err_proj.path(), &local_cfg(remote.path(), true)).unwrap();
    save_config_file(peer_proj.path(), &local_cfg(remote.path(), true)).unwrap();
    let pe_auto = pull_err_proj.path().join(AUTO_BACKUP_DIR);
    fs::create_dir_all(&pe_auto).unwrap();
    fs::write(pe_auto.join("book.zip"), b"zip-data-v1").unwrap();
    // First cycle pushes rev-1 cleanly (skips redundant immediate pull).
    let first_tick = rt
        .block_on(run_cycle(
            pull_err_proj.path(),
            "dev-1",
            "2026-01-01T00:00:00Z",
        ))
        .expect("first push succeeds");
    assert_eq!(first_tick.revision, 1);
    // Peer device pushes rev-1 then rev-2 to remote so remote head (rev-2) > dev-1's rev-1.
    let peer_auto = peer_proj.path().join(AUTO_BACKUP_DIR);
    fs::create_dir_all(&peer_auto).unwrap();
    fs::write(peer_auto.join("book.zip"), b"zip-data-v2-from-peer").unwrap();
    let _ = rt
        .block_on(run_cycle(
            peer_proj.path(),
            "dev-peer",
            "2026-01-01T00:01:00Z",
        ))
        .expect("peer push rev-1 succeeds");
    fs::write(peer_auto.join("book.zip"), b"zip-data-v3-from-peer").unwrap();
    let peer_tick = rt
        .block_on(run_cycle(
            peer_proj.path(),
            "dev-peer",
            "2026-01-01T00:01:30Z",
        ))
        .expect("peer push rev-2 succeeds");
    assert_eq!(peer_tick.revision, 2);
    // Now block .novel/snapshots with a file on dev-1 and run cycle again:
    // local artifact is unchanged, remote head is rev-2 > rev-1 -> triggers pull_configured and fails.
    fs::write(pull_err_proj.path().join(".novel/snapshots"), b"blocker").unwrap();
    let err_pull = rt
        .block_on(run_cycle(
            pull_err_proj.path(),
            "dev-1",
            "2026-01-01T00:02:00Z",
        ))
        .expect_err("pull must fail when .novel/snapshots is a file");
    assert!(!err_pull.is_empty());

    // 4) scheduler_loop_with_sleep exits cleanly when running=false (L619)
    let (app, _win) = build_mock_app(|b| b.manage(SyncSchedulerState::default()));
    let state = SyncSchedulerState::default();
    rt.block_on(scheduler_loop_with_sleep(
        app.handle().clone(),
        state,
        project.path().to_path_buf(),
        "dev-1".to_string(),
        15,
        1,
        Duration::from_millis(5),
    ));

    // 5) sync_scheduler_start rejects out-of-scope local target (L678) and succeeds for valid (L679/L680)
    crate::fs_scope::grant_dir_subtree(corrupt.path()).unwrap();
    #[cfg(windows)]
    let out_of_scope_target = PathBuf::from(r"C:\Windows\System32\niko-sched-w3c4-deny");
    #[cfg(not(windows))]
    let out_of_scope_target = PathBuf::from("/etc/niko-sched-w3c4-deny");
    let oos_proj = TempDirGuard::new("w3c4-oos");
    crate::fs_scope::grant_dir_subtree(oos_proj.path()).unwrap();
    let oos_cfg = oos_proj
        .path()
        .join(crate::commands::sync_target::SYNC_CONFIG_FILE);
    fs::create_dir_all(oos_cfg.parent().unwrap()).unwrap();
    fs::write(
        &oos_cfg,
        serde_json::to_vec(&local_cfg(&out_of_scope_target, true)).unwrap(),
    )
    .unwrap();
    let st_ref: tauri::State<SyncSchedulerState> = app.state();
    let err_oos = rt
        .block_on(sync_scheduler_start(
            app.handle().clone(),
            st_ref,
            oos_proj.path().to_string_lossy().into_owned(),
            "dev-1".to_string(),
            Some(15),
        ))
        .expect_err("out-of-scope local target must be denied");
    assert!(!err_oos.is_empty());

    // Valid start hits L679/L680 then stop immediately
    let ok_proj = TempDirGuard::new("w3c4-ok");
    let ok_remote = TempDirGuard::new("w3c4-ok-remote");
    crate::fs_scope::grant_dir_subtree(ok_proj.path()).unwrap();
    crate::fs_scope::grant_dir_subtree(ok_remote.path()).unwrap();
    save_config_file(ok_proj.path(), &local_cfg(ok_remote.path(), true)).unwrap();
    let st_ref2: tauri::State<SyncSchedulerState> = app.state();
    let started = rt
        .block_on(sync_scheduler_start(
            app.handle().clone(),
            st_ref2,
            ok_proj.path().to_string_lossy().into_owned(),
            "dev-1".to_string(),
            Some(30),
        ))
        .expect("valid start should succeed");
    assert!(started.running);
    app.state::<SyncSchedulerState>().stop_sync();

    // 6) sync_now propagates run_cycle error on corrupt config (L777)
    let st_ref3: tauri::State<SyncSchedulerState> = app.state();
    let err_now = rt
        .block_on(sync_now(
            st_ref3,
            corrupt.path().to_string_lossy().into_owned(),
            "dev-1".to_string(),
        ))
        .expect_err("sync_now with corrupt config must fail");
    assert!(!err_now.is_empty());
}
