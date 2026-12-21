// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use super::*;
use crate::tauri_test_harness::{build_mock_app, global_test_serial};

struct TempDirGuard(PathBuf);

impl TempDirGuard {
    fn new(tag: &str) -> Self {
        let path = std::env::temp_dir().join(format!(
            "nb-sw-w3b-{tag}-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(&path).expect("create temp dir");
        Self(path)
    }

    fn path(&self) -> &Path {
        &self.0
    }
}

impl Drop for TempDirGuard {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

#[test]
fn watch_novel_dir_with_reports_metadata_error_on_nul_path() {
    let err = watch_novel_dir_with(Path::new("bad\0path"), &mut |_| Ok(())).unwrap_err();
    assert!(err.contains("Failed to inspect"), "got: {err}");
}

#[test]
fn attach_novel_dir_watch_in_worker_handles_poisoned_holder_mutex() {
    let tmp = TempDirGuard::new("poison-holder");
    let holder: Arc<Mutex<Option<RecommendedWatcher>>> = Arc::new(Mutex::new(None));
    let holder_clone = Arc::clone(&holder);
    let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(move || {
        let _guard = holder_clone.lock().unwrap();
        panic!("intentional holder poison");
    }));
    attach_novel_dir_watch_in_worker(&Arc::downgrade(&holder), tmp.path());
}

#[test]
fn start_and_stop_status_watcher_handle_unmanaged_missing_and_poisoned_state() {
    let _serial = global_test_serial();

    // Unmanaged StatusWatcherState fails cleanly.
    let (unmanaged_app, _w1) = build_mock_app(|b| b);
    let unmanaged_err =
        start_status_watcher(unmanaged_app.handle(), "/nonexistent/w3b").unwrap_err();
    assert!(
        unmanaged_err.contains("not managed"),
        "got: {unmanaged_err}"
    );

    // Managed StatusWatcherState with nonexistent project_path fails watch setup.
    let (managed_app, _w2) = build_mock_app(|b| b.manage(StatusWatcherState::default()));
    let missing_root =
        std::env::temp_dir().join(format!("nb-sw-missing-{}", uuid::Uuid::new_v4().simple()));
    let missing_err = start_status_watcher(
        managed_app.handle(),
        missing_root.to_string_lossy().as_ref(),
    )
    .unwrap_err();
    assert!(
        missing_err.contains("Failed to watch"),
        "got: {missing_err}"
    );

    // Poison StatusWatcherState::inner on this isolated mock app instance.
    let state: tauri::State<StatusWatcherState> = managed_app.state();
    let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        let _guard = state.inner.lock().unwrap();
        panic!("intentional state poison");
    }));
    let poisoned_err = start_status_watcher(
        managed_app.handle(),
        missing_root.to_string_lossy().as_ref(),
    )
    .unwrap_err();
    assert!(poisoned_err.contains("poisoned"), "got: {poisoned_err}");
    stop_status_watcher(managed_app.handle());
}

#[test]
fn sync_status_with_meta_dyn_covers_transient_read_and_emit_errors() {
    let novel_dir = Path::new("/tmp/project/.novel");
    let status_path = Path::new("/tmp/project/.novel/status.json");
    let mut last_content = Some(br#"{"v":1}"#.to_vec());

    // Transient read error preserves last_content and returns RetryNeeded.
    let outcome = sync_status_with_meta(
        novel_dir,
        status_path,
        &mut last_content,
        &mut |_| {
            Err(std::io::Error::new(
                std::io::ErrorKind::PermissionDenied,
                "locked",
            ))
        },
        &mut |_| panic!("emit must not be called on read error"),
    );
    assert_eq!(outcome, StatusSyncOutcome::RetryNeeded);
    assert_eq!(last_content.as_deref(), Some(br#"{"v":1}"#.as_slice()));

    // Emit error preserves last_content and returns RetryNeeded.
    let outcome = sync_status_with_meta(
        novel_dir,
        status_path,
        &mut last_content,
        &mut |_| Ok((br#"{"v":2}"#.to_vec(), 1234)),
        &mut |_| Err("emit failed".to_string()),
    );
    assert_eq!(outcome, StatusSyncOutcome::RetryNeeded);
    assert_eq!(last_content.as_deref(), Some(br#"{"v":1}"#.as_slice()));

    // Emit success advances last_content and returns Emitted.
    let mut emitted = None;
    let outcome = sync_status_with_meta(
        novel_dir,
        status_path,
        &mut last_content,
        &mut |_| Ok((br#"{"v":2}"#.to_vec(), 1234)),
        &mut |payload| {
            emitted = Some(payload);
            Ok(())
        },
    );
    assert_eq!(outcome, StatusSyncOutcome::Emitted);
    assert_eq!(last_content.as_deref(), Some(br#"{"v":2}"#.as_slice()));
    assert_eq!(emitted.expect("payload emitted").mtime, 1234);
}

#[test]
fn read_status_bytes_and_mtime_errors_on_directory() {
    let tmp = TempDirGuard::new("read-dir");
    assert!(read_status_bytes_and_mtime(tmp.path()).is_err());
}
