// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use super::*;
use crate::tauri_test_harness::{build_mock_app, global_test_serial_async};
use std::fs;
use std::path::PathBuf;
use tauri::Manager;

struct TempDirGuard(PathBuf);

impl TempDirGuard {
    fn new(tag: &str) -> Self {
        let path = std::env::temp_dir().join(format!(
            "nb-sched-w3c5-{tag}-{}-{}",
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

#[test]
fn w3c5_latest_auto_artifact_with_skips_unreadable_mtime_and_picks_newest() {
    let tmp = TempDirGuard::new("mtime");
    let auto_dir = tmp.0.join(AUTO_BACKUP_DIR);
    fs::create_dir_all(&auto_dir).unwrap();
    let bad = auto_dir.join("aaa-bad.zip");
    let good = auto_dir.join("bbb-good.zip");
    fs::write(&bad, b"bad").unwrap();
    fs::write(&good, b"good").unwrap();

    // Return Err for aaa-bad.zip to deterministically hit L292-296 warning + skip.
    let picked = latest_auto_artifact_with(&tmp.0, |entry| {
        if entry.file_name() == "aaa-bad.zip" {
            Err(std::io::Error::other("simulated mtime error"))
        } else {
            entry.metadata().and_then(|m| m.modified())
        }
    });
    assert_eq!(picked.as_deref(), Some(good.as_path()));
}

#[tokio::test]
async fn w3c5_sync_scheduler_stop_and_status_commands_direct() {
    let _serial = global_test_serial_async().await;
    let (app, _win) = build_mock_app(|b| b.manage(SyncSchedulerState::default()));

    // Locked rejection covered safely via TestLockedAppGuard.
    {
        let _locked = crate::app_lock::TestLockedAppGuard::locked_async().await;
        let stop_err = sync_scheduler_stop(app.state::<SyncSchedulerState>())
            .await
            .expect_err("stop must reject when locked");
        assert!(stop_err.contains("[app_lock]"), "got: {stop_err}");
        let status_err = sync_scheduler_status(app.state::<SyncSchedulerState>())
            .await
            .expect_err("status must reject when locked");
        assert!(status_err.contains("[app_lock]"), "got: {status_err}");
    }

    // Unlocked path (TEST_ENFORCE_LOCK_GATE is restored to false after guard drops).
    let status = sync_scheduler_status(app.state::<SyncSchedulerState>())
        .await
        .expect("status should succeed unlocked");
    assert!(!status.running);
    let stopped = sync_scheduler_stop(app.state::<SyncSchedulerState>())
        .await
        .expect("stop should succeed unlocked");
    assert!(!stopped.running);
    assert!(stopped.next_run_at.is_none());
}

#[tokio::test]
async fn w3c7_sync_scheduler_start_validation_and_scope_guards() {
    use crate::commands::sync_target_config::{save_config_file, SyncConfigFile};
    use crate::commands::sync_target_local::LocalFolderConfig;

    let _serial = global_test_serial_async().await;
    let (app, _win) = build_mock_app(|b| b.manage(SyncSchedulerState::default()));
    let tmp = TempDirGuard::new("w3c7-start");
    let proj = tmp.0.join("proj");
    fs::create_dir_all(&proj).unwrap();
    #[cfg(windows)]
    let blocked_local = PathBuf::from(r"C:\Windows\nb-w3c7-blocked");
    #[cfg(not(windows))]
    let blocked_local = PathBuf::from("/etc/nb-w3c7-blocked");

    crate::fs_scope::init_app_dirs(crate::fs_scope::AppDirs::default());
    crate::fs_scope::grant_dir_subtree(&proj).expect("grant project dir only");

    // 1) Empty project_path rejected (L663-665)
    let err_empty = sync_scheduler_start(
        app.handle().clone(),
        app.state::<SyncSchedulerState>(),
        "   ".to_string(),
        "dev1".to_string(),
        None,
    )
    .await
    .expect_err("empty project_path must fail");
    assert!(err_empty.contains("must not be empty"), "{err_empty}");

    // 2) Unconfigured project fails global switch check (L687-691)
    let err_off = sync_scheduler_start(
        app.handle().clone(),
        app.state::<SyncSchedulerState>(),
        proj.to_string_lossy().into_owned(),
        "dev1".to_string(),
        Some(15),
    )
    .await
    .expect_err("unconfigured project must fail start");
    assert!(err_off.contains("global sync switch is off"), "{err_off}");

    // 3) Enabled local config outside fs_scope hits local scope guard (L679-683)
    let cfg = SyncConfigFile {
        endpoint: "local".to_string(),
        root: String::new(),
        credential_ref: String::new(),
        enabled: true,
        github: None,
        local: Some(LocalFolderConfig {
            local_path: blocked_local.to_string_lossy().into_owned(),
        }),
        schedule: None,
    };
    save_config_file(&proj, &cfg).expect("save local config");
    let err_scope = sync_scheduler_start(
        app.handle().clone(),
        app.state::<SyncSchedulerState>(),
        proj.to_string_lossy().into_owned(),
        "dev1".to_string(),
        None,
    )
    .await
    .expect_err("ungranted local_root must fail fs_scope");
    assert!(
        err_scope.contains("FS_SCOPE_DENIED")
            || err_scope.contains("outside")
            || err_scope.contains("system")
            || err_scope.contains("protected")
            || err_scope.contains("workspace root"),
        "{err_scope}"
    );
}

#[cfg(unix)]
#[tokio::test]
async fn w3c7_unix_run_cycle_unchanged_journal_append_error() {
    use crate::commands::sync_target_config::{save_config_file, SyncConfigFile};
    use crate::commands::sync_target_decision::SYNC_JOURNAL_FILE;
    use crate::commands::sync_target_local::LocalFolderConfig;
    use std::os::unix::fs::PermissionsExt;

    struct ModeRestore(PathBuf, u32);
    impl Drop for ModeRestore {
        fn drop(&mut self) {
            let _ = fs::set_permissions(&self.0, fs::Permissions::from_mode(self.1));
        }
    }

    let _serial = global_test_serial_async().await;
    let tmp = TempDirGuard::new("w3c7-unchanged-ro");
    let proj = tmp.0.join("proj");
    let local_dir = tmp.0.join("local-target");
    let auto_dir = proj.join(AUTO_BACKUP_DIR);
    fs::create_dir_all(&auto_dir).unwrap();
    fs::create_dir_all(&local_dir).unwrap();
    fs::write(auto_dir.join("book.zip"), b"stable-content").unwrap();

    crate::fs_scope::init_app_dirs(crate::fs_scope::AppDirs::default());
    crate::fs_scope::grant_dir_subtree(&tmp.0).expect("grant tmp");

    let cfg = SyncConfigFile {
        endpoint: "local".to_string(),
        root: String::new(),
        credential_ref: String::new(),
        enabled: true,
        github: None,
        local: Some(LocalFolderConfig {
            local_path: local_dir.to_string_lossy().into_owned(),
        }),
        schedule: None,
    };
    save_config_file(&proj, &cfg).expect("save local config");

    // First cycle pushes and pulls baseline revision.
    let first = run_cycle(&proj, "dev1", "20261221-010000")
        .await
        .expect("first cycle should succeed");
    assert!(first.ran);

    // Make sync-journal.jsonl read-only so unchanged cycle fails at append_skip_journal (L365).
    let journal = proj.join(SYNC_JOURNAL_FILE);
    let orig = fs::metadata(&journal).unwrap().permissions().mode();
    let _restore = ModeRestore(journal.clone(), orig);
    fs::set_permissions(&journal, fs::Permissions::from_mode(0o444)).unwrap();
    let probe = fs::OpenOptions::new().append(true).open(&journal);
    if probe.is_ok() {
        return; // Running as root; skip permission-denied assertion cleanly.
    }
    let err = run_cycle(&proj, "dev1", "20261221-010100")
        .await
        .expect_err("read-only journal must fail unchanged skip append");
    assert!(!err.is_empty());
}
