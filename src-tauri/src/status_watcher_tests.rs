// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use super::*;
use crate::tauri_test_harness::build_mock_app;
use std::io;
use std::sync::mpsc;
use tauri::Listener;

struct TempWatcherDir(PathBuf);

impl TempWatcherDir {
    fn new(tag: &str) -> Self {
        let base = std::env::temp_dir().join(format!(
            "niko-status-watcher-{tag}-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(&base).expect("create temp watcher dir");
        Self(base)
    }

    fn path(&self) -> &Path {
        &self.0
    }
}

impl Drop for TempWatcherDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

fn sync_status_with<R, E>(
    novel_dir: &Path,
    status_path: &Path,
    last_content: &mut Option<Vec<u8>>,
    read_fn: R,
    emit_fn: E,
) -> StatusSyncOutcome
where
    R: FnOnce(&Path) -> std::io::Result<Vec<u8>>,
    E: FnOnce(NovelStatusChangedPayload) -> Result<(), String>,
{
    let mut read_once = Some(read_fn);
    let mut emit_once = Some(emit_fn);
    sync_status_with_meta(
        novel_dir,
        status_path,
        last_content,
        &mut |p| read_once.take().expect("read_fn called once")(p).map(|bytes| (bytes, 0)),
        &mut |payload| emit_once.take().expect("emit_fn called once")(payload),
    )
}

#[test]
fn def_w2_033_transient_read_error_preserves_dirty_and_last_content() {
    let novel_dir = PathBuf::from("/tmp/proj/.novel");
    let status_path = novel_dir.join("status.json");
    let mut last_content = Some(br#"{"v":1}"#.to_vec());
    let mut emit_count = 0usize;

    let outcome = sync_status_with(
        &novel_dir,
        &status_path,
        &mut last_content,
        |_| {
            Err(io::Error::new(
                io::ErrorKind::PermissionDenied,
                "sharing violation",
            ))
        },
        |_| {
            emit_count += 1;
            Ok(())
        },
    );
    assert_eq!(outcome, StatusSyncOutcome::RetryNeeded);
    assert_eq!(emit_count, 0);
    assert_eq!(last_content.as_deref(), Some(br#"{"v":1}"#.as_slice()));
    assert_eq!(next_wait_duration(false, 5), DEBOUNCE_MS);
    assert_eq!(next_wait_duration(true, 0), DEBOUNCE_MS);
    assert_eq!(next_wait_duration(true, 1), Duration::from_millis(1000));
    assert_eq!(next_wait_duration(true, 2), Duration::from_millis(2000));
    assert_eq!(next_wait_duration(true, 10), Duration::from_millis(4000));
}

#[test]
fn def_w2_033_not_found_clears_last_content_so_recreation_re_emits() {
    let novel_dir = PathBuf::from("/tmp/proj/.novel");
    let status_path = novel_dir.join("status.json");
    let mut last_content = Some(br#"{"v":1}"#.to_vec());
    let mut emitted = Vec::new();

    let deleted = sync_status_with(
        &novel_dir,
        &status_path,
        &mut last_content,
        |_| Err(io::Error::new(io::ErrorKind::NotFound, "gone")),
        |p| {
            emitted.push(p);
            Ok(())
        },
    );
    assert_eq!(deleted, StatusSyncOutcome::Clean);
    assert!(last_content.is_none());
    assert!(emitted.is_empty());

    // Recreating with identical bytes must trigger a fresh emit.
    let recreated = sync_status_with(
        &novel_dir,
        &status_path,
        &mut last_content,
        |_| Ok(br#"{"v":1}"#.to_vec()),
        |p| {
            emitted.push(p);
            Ok(())
        },
    );
    assert_eq!(recreated, StatusSyncOutcome::Emitted);
    assert_eq!(emitted.len(), 1);
    assert_eq!(last_content.as_deref(), Some(br#"{"v":1}"#.as_slice()));
}

#[test]
fn def_w2_033_emit_failure_does_not_advance_last_content() {
    let novel_dir = PathBuf::from("/tmp/proj/.novel");
    let status_path = novel_dir.join("status.json");
    let mut last_content: Option<Vec<u8>> = None;

    let failed = sync_status_with(
        &novel_dir,
        &status_path,
        &mut last_content,
        |_| Ok(br#"{"v":2}"#.to_vec()),
        |_| Err("window unavailable".to_string()),
    );
    assert_eq!(failed, StatusSyncOutcome::RetryNeeded);
    assert!(last_content.is_none());

    let recovered = sync_status_with(
        &novel_dir,
        &status_path,
        &mut last_content,
        |_| Ok(br#"{"v":2}"#.to_vec()),
        |_| Ok(()),
    );
    assert_eq!(recovered, StatusSyncOutcome::Emitted);
    assert_eq!(last_content.as_deref(), Some(br#"{"v":2}"#.as_slice()));

    let deduped = sync_status_with(
        &novel_dir,
        &status_path,
        &mut last_content,
        |_| Ok(br#"{"v":2}"#.to_vec()),
        |_| panic!("identical content must not emit"),
    );
    assert_eq!(deduped, StatusSyncOutcome::Clean);
}

#[test]
fn def_w2_033_watch_novel_dir_surfaces_watch_and_non_dir_errors() {
    let base = TempWatcherDir::new("watch-dir");

    let missing = base.path().join(".novel");
    assert!(!watch_novel_dir_with(&missing, &mut |_| Ok(())).expect("missing dir is allowed"));

    let file_novel = base.path().join(".novel-file");
    std::fs::write(&file_novel, b"not a dir").unwrap();
    let non_dir_err = watch_novel_dir_with(&file_novel, &mut |_| Ok(()))
        .expect_err("non-directory must return Err");
    assert!(non_dir_err.contains("non-directory"), "{non_dir_err}");

    std::fs::create_dir_all(&missing).unwrap();
    let watch_err =
        watch_novel_dir_with(&missing, &mut |_| Err("inotify limit reached".to_string()))
            .expect_err("watch registration error must surface");
    assert!(watch_err.contains("inotify limit reached"), "{watch_err}");
    assert!(watch_novel_dir_with(&missing, &mut |_| Ok(())).expect("watch ok"));
}

#[test]
fn read_status_bytes_and_mtime_reads_content_and_timestamp_in_single_open() {
    let base = TempWatcherDir::new("meta");
    let status_path = base.path().join("status.json");
    std::fs::write(&status_path, br#"{"chapter":42}"#).unwrap();

    let (bytes, mtime) = read_status_bytes_and_mtime(&status_path).expect("read ok");
    assert_eq!(bytes, br#"{"chapter":42}"#);
    assert!(mtime > 0, "expected positive epoch ms mtime, got {mtime}");

    let missing_err = read_status_bytes_and_mtime(&base.path().join("missing.json"))
        .expect_err("missing file must error");
    assert_eq!(missing_err.kind(), io::ErrorKind::NotFound);

    #[cfg(unix)]
    {
        let dir_err =
            read_status_bytes_and_mtime(base.path()).expect_err("reading directory must fail");
        assert_ne!(dir_err.kind(), io::ErrorKind::NotFound);
    }
}

#[test]
fn attach_novel_dir_watch_in_worker_handles_dropped_empty_error_and_valid_watcher() {
    let base = TempWatcherDir::new("attach");
    let novel_dir = base.path().join(".novel");

    // 1. Weak::upgrade 失败直接返回。
    let dropped_weak = {
        let tmp: Arc<Mutex<Option<RecommendedWatcher>>> = Arc::new(Mutex::new(None));
        Arc::downgrade(&tmp)
    };
    attach_novel_dir_watch_in_worker(&dropped_weak, &novel_dir);

    // 2. holder 存在但内部 watcher 为 None 直接返回。
    let empty_holder: Arc<Mutex<Option<RecommendedWatcher>>> = Arc::new(Mutex::new(None));
    attach_novel_dir_watch_in_worker(&Arc::downgrade(&empty_holder), &novel_dir);

    // 3. 真实 watcher 下：`.novel` 为普通文件走 error 日志；创建为目录后成功补挂。
    let watcher = RecommendedWatcher::new(|_| {}, Config::default()).expect("create watcher");
    let holder = Arc::new(Mutex::new(Some(watcher)));
    std::fs::write(&novel_dir, b"not-a-dir").unwrap();
    attach_novel_dir_watch_in_worker(&Arc::downgrade(&holder), &novel_dir);
    std::fs::remove_file(&novel_dir).unwrap();
    std::fs::create_dir_all(&novel_dir).unwrap();
    attach_novel_dir_watch_in_worker(&Arc::downgrade(&holder), &novel_dir);
}

#[test]
fn start_emit_switch_and_stop_status_watcher_with_mock_runtime() {
    let proj_a = TempWatcherDir::new("proj-a");
    let novel_a = proj_a.path().join(".novel");
    std::fs::create_dir_all(&novel_a).unwrap();
    let status_a = novel_a.join("status.json");

    let proj_b = TempWatcherDir::new("proj-b");
    let novel_b = proj_b.path().join(".novel");

    let (app, _win) = build_mock_app(|b| b.manage(StatusWatcherState::default()));
    let (tx, rx) = mpsc::channel::<String>();
    app.listen(EVENT_STATUS_CHANGED, move |ev| {
        let _ = tx.send(ev.payload().to_string());
    });

    // 直接调用 emit_if_changed 覆盖 Emitted 与去重 Clean。
    std::fs::write(&status_a, br#"{"step":1}"#).unwrap();
    let mut last_content = None;
    assert_eq!(
        emit_if_changed(app.handle(), &novel_a, &status_a, &mut last_content),
        StatusSyncOutcome::Emitted
    );
    let first_payload = rx
        .recv_timeout(Duration::from_secs(2))
        .expect("emit_if_changed should deliver event");
    assert!(first_payload.contains("mtime"), "got: {first_payload}");
    assert_eq!(
        emit_if_changed(app.handle(), &novel_a, &status_a, &mut last_content),
        StatusSyncOutcome::Clean
    );

    // 启动监听器并触发真实文件系统变更。
    start_status_watcher(app.handle(), &proj_a.path().to_string_lossy()).expect("start watcher A");
    std::thread::sleep(Duration::from_millis(80));
    std::fs::write(&status_a, br#"{"step":2}"#).unwrap();
    let watched_payload = rx
        .recv_timeout(Duration::from_secs(5))
        .expect("watcher A should emit after status.json update");
    assert!(
        watched_payload.contains("projectId"),
        "got: {watched_payload}"
    );

    // 切换到尚未创建 `.novel` 的项目 B（覆盖先停旧后启新 + 惰性创建补挂）。
    start_status_watcher(app.handle(), &proj_b.path().to_string_lossy()).expect("start watcher B");
    std::thread::sleep(Duration::from_millis(80));
    std::fs::create_dir_all(&novel_b).unwrap();
    std::fs::write(novel_b.join("status.json"), br#"{"step":3}"#).unwrap();
    let _ = rx.recv_timeout(Duration::from_secs(5));

    // `.novel` 是普通文件时必须显式报错。
    let bad_proj = TempWatcherDir::new("bad-proj");
    std::fs::write(bad_proj.path().join(".novel"), b"file").unwrap();
    let err = start_status_watcher(app.handle(), &bad_proj.path().to_string_lossy())
        .expect_err("non-dir .novel must fail");
    assert!(err.contains("non-directory"), "{err}");

    // stop_status_watcher 清理句柄。
    stop_status_watcher(app.handle());
    let state: tauri::State<StatusWatcherState> = app.state();
    assert!(state.inner.lock().expect("lock").is_none());
}
