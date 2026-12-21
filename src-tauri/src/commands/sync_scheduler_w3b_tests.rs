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
