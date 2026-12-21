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
