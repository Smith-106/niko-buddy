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
    use crate::commands::sync_target::SYNC_JOURNAL_FILE;
    use crate::commands::sync_target_config::{save_config_file, SyncConfigFile};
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

#[test]
fn w3c8_endpoint_host_port_and_invalid_dns_probe() {
    assert_eq!(endpoint_host_port("ftp://example.com/dav"), None);
    assert_eq!(endpoint_host_port("https://"), None);
    assert_eq!(endpoint_host_port("https://example.com:notaport/dav"), None);
    assert_eq!(endpoint_host_port("https://example.com:99999/dav"), None);
    assert_eq!(
        endpoint_host_port("http://example.com/dav"),
        Some(("example.com".to_string(), 80))
    );
    assert_eq!(
        endpoint_host_port("https://example.com:8443/dav"),
        Some(("example.com".to_string(), 8443))
    );
    assert!(network_reachable("local"));
    assert!(!network_reachable("ftp://example.com/dav"));
    let closed_listener = std::net::TcpListener::bind("127.0.0.1:0").expect("bind temp port");
    let closed_port = closed_listener.local_addr().expect("local addr").port();
    drop(closed_listener);
    assert!(!network_reachable(&format!(
        "http://127.0.0.1:{closed_port}/dav"
    )));
    assert!(!network_reachable("http://bad\0host/dav"));
}

#[tokio::test]
async fn w3c8_scheduler_step_with_online_override_and_loop_gen_switch() {
    use crate::commands::sync_target::SYNC_CONFIG_FILE;
    use crate::commands::sync_target_config::{save_config_file, SyncConfigFile};
    use crate::commands::sync_target_local::LocalFolderConfig;

    let _serial = global_test_serial_async().await;
    let (app, _win) = build_mock_app(|b| b.manage(SyncSchedulerState::default()));
    let state = app.state::<SyncSchedulerState>();
    let tmp = TempDirGuard::new("w3c8-step");
    let proj = tmp.0.join("proj");
    let local_dir = tmp.0.join("local");
    fs::create_dir_all(proj.join(".niko-buddy")).unwrap();
    fs::create_dir_all(&local_dir).unwrap();
    crate::fs_scope::init_app_dirs(crate::fs_scope::AppDirs::default());
    crate::fs_scope::grant_dir_subtree(&tmp.0).expect("grant tmp");

    let reset_state = |s: &SyncSchedulerState, generation: u64| {
        let mut inner = s.lock();
        inner.running = true;
        inner.generation = generation;
        inner.last_outcome = None;
        inner.next_run_at = None;
    };

    // 1) Corrupt config JSON -> keeps scheduler alive (returns true), records error:config_read:
    fs::write(proj.join(SYNC_CONFIG_FILE), b"{corrupt-json").unwrap();
    reset_state(&state, 1);
    let keep_alive = scheduler_step(
        app.handle(),
        &state,
        &proj,
        "dev1",
        15,
        1,
        false,
        Some(true),
    )
    .await;
    assert!(keep_alive);
    assert!(state
        .lock()
        .last_outcome
        .as_deref()
        .is_some_and(|s| s.starts_with("error:config_read:")));

    // 2) Disabled (config removed) -> returns false and stops scheduler
    let _ = fs::remove_file(proj.join(SYNC_CONFIG_FILE));
    reset_state(&state, 2);
    let cont_disabled = scheduler_step(
        app.handle(),
        &state,
        &proj,
        "dev1",
        15,
        2,
        false,
        Some(true),
    )
    .await;
    assert!(!cont_disabled);
    {
        let inner = state.lock();
        assert!(!inner.running);
        assert_eq!(inner.last_outcome.as_deref(), Some("skip:disabled"));
        assert!(inner.next_run_at.is_none());
    }

    // 3) Offline (enabled local config + visible window + online_override=Some(false)) -> returns true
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
    reset_state(&state, 3);
    let cont_offline = scheduler_step(
        app.handle(),
        &state,
        &proj,
        "dev1",
        15,
        3,
        false,
        Some(false),
    )
    .await;
    assert!(cont_offline);
    assert_eq!(state.lock().last_outcome.as_deref(), Some("skip:offline"));

    // 4) WindowClosed (headless mock app with no webview windows) -> returns true
    let headless_app = tauri::test::mock_builder()
        .manage(SyncSchedulerState::default())
        .build(tauri::test::mock_context(tauri::test::noop_assets()))
        .expect("build headless mock app");
    let headless_state = headless_app.state::<SyncSchedulerState>();
    reset_state(&headless_state, 4);
    let cont_closed = scheduler_step(
        headless_app.handle(),
        &headless_state,
        &proj,
        "dev1",
        15,
        4,
        false,
        Some(true),
    )
    .await;
    assert!(cont_closed);
    assert_eq!(
        headless_state.lock().last_outcome.as_deref(),
        Some("skip:window_closed")
    );

    // 5) scheduler_loop_with_sleep short sleep + generation switch exits promptly
    reset_state(&state, 10);
    let handle_gen = app.handle().clone();
    let state_gen = state.clone_handle();
    let proj_gen = proj.clone();
    let task_gen = tauri::async_runtime::spawn(async move {
        scheduler_loop_with_sleep(
            handle_gen,
            state_gen,
            proj_gen,
            "dev1".to_string(),
            15,
            10,
            Duration::from_millis(15),
        )
        .await;
    });
    // Switch generation before the loop's first tick runs
    state.lock().generation = 11;
    tokio::time::timeout(Duration::from_secs(3), task_gen)
        .await
        .expect("scheduler_loop_with_sleep must exit on gen switch")
        .expect("loop task panicked");

    // 6) scheduler_loop_with_sleep self-stops when config is missing/disabled
    let uncfg_proj = tmp.0.join("uncfg-proj");
    fs::create_dir_all(&uncfg_proj).unwrap();
    reset_state(&state, 12);
    let handle_stop = app.handle().clone();
    let state_stop = state.clone_handle();
    let task_stop = tauri::async_runtime::spawn(async move {
        scheduler_loop_with_sleep(
            handle_stop,
            state_stop,
            uncfg_proj,
            "dev1".to_string(),
            15,
            12,
            Duration::from_millis(15),
        )
        .await;
    });
    tokio::time::timeout(Duration::from_secs(3), task_stop)
        .await
        .expect("scheduler_loop_with_sleep must self-stop when disabled")
        .expect("loop self-stop panicked");
    assert!(!state.lock().running);
}

#[tokio::test]
async fn w4_sync_scheduler_air_gap_lock_skip_stale_gen_and_wake_notify() {
    let _serial = global_test_serial_async().await;
    let (app, _win) = build_mock_app(|b| b.manage(SyncSchedulerState::default()));
    let state = app.state::<SyncSchedulerState>();
    let tmp = TempDirGuard::new("w4-sched");
    let proj = tmp.0.join("proj");
    fs::create_dir_all(&proj).unwrap();

    // 1) Air-Gap blocks network_reachable even for local endpoints.
    {
        let _air_gap = crate::commands::safe_http::AirGapTestGuard::enabled_async().await;
        assert!(!network_reachable("local"));
        assert!(!network_reachable("https://example.com/dav"));
    }

    // 2) Stale generation exits scheduler_step immediately with false.
    {
        let mut inner = state.lock();
        inner.running = true;
        inner.generation = 20;
    }
    assert!(
        !scheduler_step(
            app.handle(),
            &state,
            &proj,
            "dev1",
            15,
            19,
            false,
            Some(true)
        )
        .await
    );

    // 3) scheduler_loop_with_sleep wakes on Notify (continue while active, exit promptly on stop_sync).
    {
        let mut inner = state.lock();
        inner.running = true;
        inner.generation = 30;
    }
    let handle = app.handle().clone();
    let loop_state = state.clone_handle();
    let loop_proj = proj.clone();
    let loop_task = tauri::async_runtime::spawn(async move {
        scheduler_loop_with_sleep(
            handle,
            loop_state,
            loop_proj,
            "dev1".to_string(),
            15,
            30,
            Duration::from_secs(60),
        )
        .await;
    });
    tokio::time::sleep(Duration::from_millis(20)).await;
    // Spurious wake while generation is still active hits `continue` arm.
    state.wake.notify_waiters();
    tokio::time::sleep(Duration::from_millis(20)).await;
    // stop_sync bumps generation + notifies waiters -> exits well before 60s sleep.
    state.stop_sync();
    tokio::time::timeout(Duration::from_secs(3), loop_task)
        .await
        .expect("stop_sync must wake scheduler_loop_with_sleep immediately")
        .expect("loop task panicked");
    assert!(!state.lock().running);

    // 4) Locked app skips background sync with skip:locked while keeping scheduler alive.
    // Drop global_test_serial first to avoid lock-order inversion with vault_test_serial.
    drop(_serial);
    {
        let mut inner = state.lock();
        inner.running = true;
        inner.generation = 40;
    }
    {
        let _locked = crate::app_lock::TestLockedAppGuard::locked_async().await;
        assert!(
            scheduler_step(
                app.handle(),
                &state,
                &proj,
                "dev1",
                15,
                40,
                false,
                Some(true)
            )
            .await
        );
        assert_eq!(state.lock().last_outcome.as_deref(), Some("skip:locked"));
    }
}

#[tokio::test]
async fn w4_sync_scheduler_start_success_sync_now_running_and_stop() {
    use crate::commands::sync_target_config::{save_config_file, SyncConfigFile};
    use crate::commands::sync_target_local::LocalFolderConfig;

    let _serial = global_test_serial_async().await;
    let (app, _win) = build_mock_app(|b| b.manage(SyncSchedulerState::default()));
    let state = app.state::<SyncSchedulerState>();
    let tmp = TempDirGuard::new("w4-start-ok");
    let proj = tmp.0.join("proj");
    let local_dir = tmp.0.join("local");
    let auto_dir = proj.join(AUTO_BACKUP_DIR);
    fs::create_dir_all(&auto_dir).expect("mkdir auto");
    fs::create_dir_all(&local_dir).expect("mkdir local");
    fs::write(auto_dir.join("book.zip"), b"w4-sync-now-bytes").expect("write zip");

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
    let proj_str = proj.to_string_lossy().into_owned();

    // Start scheduler -> spawns scheduler_loop_dyn and sets running = true.
    let started = sync_scheduler_start(
        app.handle().clone(),
        state.clone(),
        proj_str.clone(),
        "dev-w4".to_string(),
        Some(15),
    )
    .await
    .expect("sync_scheduler_start must succeed");
    assert!(started.running);
    assert_eq!(started.interval_minutes, 15);
    assert!(started.sync_enabled);
    assert!(started.next_run_at.is_some());
    tokio::time::sleep(Duration::from_millis(20)).await;

    // sync_now rejects empty project_path and updates next_run_at when running.
    let err_empty = sync_now(state.clone(), "   ".to_string(), "dev-w4".to_string())
        .await
        .expect_err("empty sync_now must fail");
    assert!(err_empty.contains("must not be empty"), "{err_empty}");

    let tick = sync_now(state.clone(), proj_str, "dev-w4".to_string())
        .await
        .expect("sync_now while running must succeed");
    assert!(tick.ran);
    {
        let inner = state.lock();
        assert!(inner.last_run_at.is_some());
        assert!(inner.next_run_at.is_some());
    }

    // Stop scheduler cleanly.
    let stopped = sync_scheduler_stop(state)
        .await
        .expect("sync_scheduler_stop must succeed");
    assert!(!stopped.running);
    assert!(stopped.sync_enabled);
}

#[tokio::test]
async fn e4_2_sync_scheduler_start_and_sync_now_reject_when_app_locked() {
    let _locked = crate::app_lock::TestLockedAppGuard::locked_async().await;
    let (app, _win) = build_mock_app(|b| b.manage(SyncSchedulerState::default()));

    let start_err = sync_scheduler_start(
        app.handle().clone(),
        app.state::<SyncSchedulerState>(),
        "proj".into(),
        "dev-1".into(),
        Some(15),
    )
    .await
    .expect_err("sync_scheduler_start must reject when locked");
    assert!(
        start_err.contains(crate::app_lock::APP_LOCK_LOCKED_ERR),
        "got: {start_err}"
    );

    let now_err = sync_now(
        app.state::<SyncSchedulerState>(),
        "proj".into(),
        "dev-1".into(),
    )
    .await
    .expect_err("sync_now must reject when locked");
    assert!(
        now_err.contains(crate::app_lock::APP_LOCK_LOCKED_ERR),
        "got: {now_err}"
    );
}
