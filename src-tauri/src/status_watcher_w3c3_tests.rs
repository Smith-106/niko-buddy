// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use super::*;
use std::io;
use std::sync::mpsc;

#[test]
fn w3c3_forward_relevant_notify_event_filters_errors_and_paths() {
    let novel_dir = PathBuf::from("/tmp/proj/.novel");
    let status_path = novel_dir.join("status.json");
    let unrelated = PathBuf::from("/tmp/proj/QM/chapter1.md");
    let (tx, rx) = mpsc::channel::<PathBuf>();

    // Error event is logged and dropped.
    forward_relevant_notify_event(
        Err(notify::Error::generic("watch boom")),
        &status_path,
        &novel_dir,
        &tx,
    );
    assert!(rx.try_recv().is_err());

    // Irrelevant path event is ignored.
    forward_relevant_notify_event(
        Ok(notify::Event::new(notify::EventKind::Any).add_path(unrelated)),
        &status_path,
        &novel_dir,
        &tx,
    );
    assert!(rx.try_recv().is_err());

    // Relevant status.json event is forwarded.
    forward_relevant_notify_event(
        Ok(notify::Event::new(notify::EventKind::Any).add_path(status_path.clone())),
        &status_path,
        &novel_dir,
        &tx,
    );
    assert_eq!(rx.try_recv().expect("status event forwarded"), status_path);

    // Relevant `.novel` directory event is forwarded.
    forward_relevant_notify_event(
        Ok(notify::Event::new(notify::EventKind::Any).add_path(novel_dir.clone())),
        &status_path,
        &novel_dir,
        &tx,
    );
    assert_eq!(rx.try_recv().expect("novel dir event forwarded"), novel_dir);
}

#[test]
fn w3c3_run_status_watcher_loop_retry_backoff_attach_and_idle_disconnect() {
    let novel_dir = PathBuf::from("/tmp/proj/.novel");
    let status_path = novel_dir.join("status.json");
    let (tx, rx) = mpsc::channel::<PathBuf>();
    let (done_tx, done_rx) = mpsc::channel::<()>();

    let novel_for_thread = novel_dir.clone();
    let status_for_thread = status_path.clone();
    let handle = std::thread::spawn(move || {
        let mut attached = Vec::new();
        let mut wait_calls = Vec::new();
        let mut read_attempt = 0usize;
        let mut emit_attempt = 0usize;
        let mut tx_opt = Some(tx);

        tx_opt
            .as_ref()
            .expect("tx")
            .send(novel_for_thread.clone())
            .expect("send novel_dir");

        run_status_watcher_loop_with(
            rx,
            &novel_for_thread,
            &status_for_thread,
            &mut |dir| attached.push(dir.to_path_buf()),
            &mut |_| {
                read_attempt += 1;
                match read_attempt {
                    1 => Err(io::Error::new(
                        io::ErrorKind::PermissionDenied,
                        "locked transiently",
                    )),
                    _ => Ok((br#"{"v":1}"#.to_vec(), 42)),
                }
            },
            &mut |_| {
                emit_attempt += 1;
                if emit_attempt == 1 {
                    Err("emit unavailable".to_string())
                } else {
                    // Drop sender after final successful emit so next idle recv exits cleanly.
                    tx_opt.take();
                    Ok(())
                }
            },
            &mut |dirty, streak| {
                wait_calls.push((dirty, streak));
                Duration::from_millis(5)
            },
        );
        let _ = done_tx.send(());
        (attached, wait_calls, read_attempt, emit_attempt)
    });

    done_rx
        .recv_timeout(Duration::from_secs(3))
        .expect("watcher loop should exit cleanly");
    let (attached, wait_calls, read_attempt, emit_attempt) = handle.join().expect("join loop");
    assert_eq!(attached, vec![novel_dir]);
    assert_eq!(wait_calls, vec![(true, 0), (true, 1), (true, 2)]);
    assert_eq!(read_attempt, 3);
    assert_eq!(emit_attempt, 2);
}

#[test]
fn w3c3_run_status_watcher_loop_dirty_disconnect_and_dynamic_attach_while_dirty() {
    let novel_dir = PathBuf::from("/tmp/proj/.novel");
    let status_path = novel_dir.join("status.json");

    // 1) Disconnect while dirty exits immediately without sleeping.
    {
        let (tx, rx) = mpsc::channel::<PathBuf>();
        tx.send(status_path.clone()).expect("send dirty event");
        drop(tx);
        run_status_watcher_loop_with(
            rx,
            &novel_dir,
            &status_path,
            &mut |_| panic!("unexpected attach"),
            &mut |_| panic!("unexpected read"),
            &mut |_| panic!("unexpected emit"),
            &mut |_, _| Duration::from_secs(5),
        );
    }

    // 2) Receiving `.novel` while dirty triggers attach and resets retry streak to 0.
    {
        let (tx, rx) = mpsc::channel::<PathBuf>();
        tx.send(status_path.clone()).expect("send initial dirty");
        let mut attached = 0usize;
        let mut wait_calls = Vec::new();
        let mut tx_opt = Some(tx);

        run_status_watcher_loop_with(
            rx,
            &novel_dir,
            &status_path,
            &mut |_| attached += 1,
            &mut |_| Err(io::Error::new(io::ErrorKind::PermissionDenied, "transient")),
            &mut |_| panic!("emit must not run on read error"),
            &mut |dirty, streak| {
                wait_calls.push((dirty, streak));
                if wait_calls.len() == 2 {
                    // Send `.novel` while dirty and retry_streak == 1.
                    if let Some(sender) = tx_opt.as_ref() {
                        sender.send(novel_dir.clone()).expect("send novel_dir");
                    }
                } else if wait_calls.len() >= 3 {
                    // After streak reset is observed, drop sender to break loop.
                    tx_opt.take();
                }
                Duration::from_millis(5)
            },
        );
        assert_eq!(attached, 1);
        assert_eq!(wait_calls, vec![(true, 0), (true, 1), (true, 0)]);
    }
}

#[test]
fn w3c3_start_status_watcher_inner_reports_poisoned_state() {
    let state = StatusWatcherState::default();
    let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        let _guard = state.inner.lock().unwrap();
        panic!("intentional poison");
    }));
    let err = start_status_watcher_inner(&state, "/tmp/nonexistent", Box::new(|_| Ok(())))
        .expect_err("poisoned state must error");
    assert!(err.contains("poisoned"), "unexpected error: {err}");
}
