// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use super::*;
use std::io;

fn poison_mutex<T>(mutex: &Mutex<T>) {
    let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        let _guard = mutex.lock().unwrap();
        panic!("intentional poison");
    }));
}

#[test]
fn w3c6_watcher_holder_and_state_error_helpers() {
    // L272: format_create_watcher_err
    let msg = format_create_watcher_err(notify::Error::generic("boom"));
    assert!(
        msg.contains("Failed to create status watcher: boom"),
        "{msg}"
    );

    // L287: watch_project_and_novel when holder is None
    let empty_holder: Mutex<Option<RecommendedWatcher>> = Mutex::new(None);
    let err_uninit = watch_project_and_novel(
        &empty_holder,
        Path::new("/tmp/proj/.novel"),
        Path::new("/tmp/proj"),
    )
    .expect_err("uninitialized watcher must error");
    assert!(err_uninit.contains("not initialized"), "{err_uninit}");

    // L277 & L286: poisoned holder on init and watch
    let poisoned_holder: Mutex<Option<RecommendedWatcher>> = Mutex::new(None);
    poison_mutex(&poisoned_holder);
    let watcher = RecommendedWatcher::new(|_| {}, Config::default()).expect("create watcher");
    let err_init = init_watcher_holder(&poisoned_holder, watcher)
        .expect_err("poisoned holder init must error");
    assert!(err_init.contains("holder poisoned"), "{err_init}");
    let err_watch = watch_project_and_novel(
        &poisoned_holder,
        Path::new("/tmp/proj/.novel"),
        Path::new("/tmp/proj"),
    )
    .expect_err("poisoned holder watch must error");
    assert!(err_watch.contains("holder poisoned"), "{err_watch}");

    // L296: poisoned state on store_watcher_holder
    let poisoned_state = StatusWatcherState::default();
    poison_mutex(&poisoned_state.inner);
    let err_store = store_watcher_holder(&poisoned_state, Arc::new(Mutex::new(None)))
        .expect_err("poisoned state store must error");
    assert!(err_store.contains("state poisoned"), "{err_store}");
}

#[test]
fn w3c6_read_bytes_and_mtime_from_handles_meta_and_read_errors() {
    struct FailingReader;
    impl io::Read for FailingReader {
        fn read(&mut self, _buf: &mut [u8]) -> io::Result<usize> {
            Err(io::Error::new(io::ErrorKind::BrokenPipe, "read boom"))
        }
    }

    // L344: metadata error falls back to (0, 0) capacity/mtime and still reads payload.
    let mut ok_reader = io::Cursor::new(b"{\"ok\":true}".to_vec());
    let (bytes, mtime) = read_bytes_and_mtime_from(
        Err(io::Error::new(io::ErrorKind::PermissionDenied, "no meta")),
        &mut ok_reader,
    )
    .expect("read should succeed even when metadata fails");
    assert_eq!(bytes, br#"{"ok":true}"#);
    assert_eq!(mtime, 0);

    // L347: read_to_end error propagates.
    let mut bad_reader = FailingReader;
    let err = read_bytes_and_mtime_from(Err(io::Error::other("no meta")), &mut bad_reader)
        .expect_err("read failure must propagate");
    assert_eq!(err.kind(), io::ErrorKind::BrokenPipe);
}

#[cfg(unix)]
#[test]
fn w3c6_unix_read_status_bytes_and_mtime_on_directory_fails_with_eisdir() {
    let dir = std::env::temp_dir().join(format!(
        "nb-status-watcher-w3c6-dir-{}-{}",
        std::process::id(),
        uuid::Uuid::new_v4().simple()
    ));
    std::fs::create_dir_all(&dir).expect("mkdir temp dir");
    let err = read_status_bytes_and_mtime(&dir).expect_err("reading directory must fail");
    let _ = std::fs::remove_dir_all(&dir);
    assert_eq!(err.kind(), io::ErrorKind::IsADirectory);
}
