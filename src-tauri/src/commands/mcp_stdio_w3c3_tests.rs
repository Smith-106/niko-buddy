// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use super::*;
use crate::tauri_test_harness::build_mock_app;
use tauri::Manager;

struct ResetLockOnDrop;

impl Drop for ResetLockOnDrop {
    fn drop(&mut self) {
        crate::app_lock::__set_unlocked_for_test(false);
    }
}

#[tokio::test]
async fn w3c3_stdout_reader_pump_handles_invalid_utf8_and_fails_pending() {
    let payload_path = std::env::temp_dir().join(format!(
        "nb-stdio-w3c3-utf8-{}-{}.bin",
        std::process::id(),
        uuid::Uuid::new_v4().simple()
    ));
    std::fs::write(&payload_path, [b'a', 0x80u8, 0x81u8, b'\n']).expect("write invalid utf8");

    #[cfg(windows)]
    let mut cmd = {
        let mut c = Command::new("cmd");
        c.arg("/C").arg("type").arg(&payload_path);
        suppress_windows_console(&mut c);
        c
    };
    #[cfg(not(windows))]
    let mut cmd = {
        let mut c = Command::new("cat");
        c.arg(&payload_path);
        c
    };
    cmd.stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    let mut child = cmd.spawn().expect("spawn fixture");
    let stdout = child.stdout.take().expect("stdout");
    let stderr = Arc::new(spawn_stderr_capture(child.stderr.take().expect("stderr")));

    let pending = Arc::new(std::sync::Mutex::new(PendingStdioState::default()));
    let (tx_wait, rx_wait) = oneshot::channel();
    lock_recover(&pending)
        .waiters
        .insert("n:1".to_string(), (1, tx_wait));
    let (legacy_tx, mut legacy_rx) = mpsc::channel(MCP_STDIO_LEGACY_CHANNEL_CAPACITY);

    let pump_abort = spawn_stdout_reader_pump(
        77,
        stdout,
        Arc::clone(&pending),
        legacy_tx,
        stderr,
        None,
        None,
    );

    let wait_err = tokio::time::timeout(Duration::from_secs(3), rx_wait)
        .await
        .expect("waiter notified")
        .expect("channel open")
        .expect_err("invalid utf8 must fail waiter");
    assert!(wait_err.contains("UTF-8"), "{wait_err}");

    let legacy_err = tokio::time::timeout(Duration::from_secs(3), legacy_rx.recv())
        .await
        .expect("legacy notified")
        .expect("legacy open")
        .expect_err("invalid utf8 must fail legacy stream");
    assert!(legacy_err.contains("UTF-8"), "{legacy_err}");

    pump_abort.abort();
    let _ = child.wait().await;
    let _ = std::fs::remove_file(&payload_path);
}

#[tokio::test(flavor = "current_thread")]
async fn w3c3_all_ten_commands_reject_when_app_locked() {
    let _locked = crate::app_lock::TestLockedAppGuard::locked_async().await;
    let (app, _win) = build_mock_app(|b| b.manage(McpStdioState::default()));
    let handle = app.handle().clone();
    let state = app.state::<McpStdioState>();
    let opts = McpStdioSpawnOptions {
        command: "node".to_string(),
        args: None,
        cwd: None,
        env: None,
    };

    let errors = [
        mcp_stdio_register(handle.clone(), opts.clone())
            .await
            .unwrap_err(),
        mcp_stdio_unregister(handle.clone(), None, None)
            .await
            .unwrap_err(),
        mcp_stdio_list_registered(handle.clone()).await.unwrap_err(),
        mcp_stdio_spawn(handle, state.clone(), opts)
            .await
            .unwrap_err(),
        mcp_stdio_write(state.clone(), 1, "{}".to_string())
            .await
            .unwrap_err(),
        mcp_stdio_request(state.clone(), 1, "1".to_string(), "{}".to_string(), None)
            .await
            .unwrap_err(),
        mcp_stdio_cancel_request(state.clone(), 1, "1".to_string())
            .await
            .unwrap_err(),
        mcp_stdio_read(state.clone(), 1, None).await.unwrap_err(),
        mcp_stdio_cancel_read(state.clone(), 1).await.unwrap_err(),
        mcp_stdio_kill(state, 1).await.unwrap_err(),
    ];
    for err in errors {
        assert!(err.contains("[app_lock]"), "expected app_lock error: {err}");
    }
}

#[tokio::test(flavor = "current_thread")]
async fn w3c3_mcp_stdio_read_cancel_and_killed_after_channel_close() {
    let _serial = crate::tauri_test_harness::global_test_serial_async().await;
    let _reset = ResetLockOnDrop;
    crate::app_lock::__set_unlocked_for_test(true);

    let (app, _win) = build_mock_app(|b| b.manage(McpStdioState::default()));
    let state = app.state::<McpStdioState>();

    let (pid, handle) = {
        #[cfg(windows)]
        let mut cmd = {
            let mut c = Command::new("cmd");
            c.args(["/C", "ping -n 6 127.0.0.1 >NUL"]);
            suppress_windows_console(&mut c);
            c
        };
        #[cfg(not(windows))]
        let mut cmd = {
            let mut c = Command::new("sh");
            c.args(["-c", "sleep 5"]);
            c
        };
        cmd.stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true);
        let mut child = cmd.spawn().expect("spawn sleeper");
        let pid = child.id().expect("pid");
        let stdin = child.stdin.take().expect("stdin");
        let stdout = child.stdout.take().expect("stdout");
        let stderr = spawn_stderr_capture(child.stderr.take().expect("stderr"));
        let h = McpChildHandle::new(McpChildSpawnParts {
            pid,
            stdin,
            stdout,
            stderr,
            child,
            tree: None,
            app: None,
            notification_sink: None,
        });
        (pid, h)
    };
    state.children.lock().await.insert(pid, Arc::clone(&handle));

    // Subcase A: cancel_read wakes pending mcp_stdio_read and returns Ok(None)
    let read_fut = mcp_stdio_read(state.clone(), pid, Some(5_000));
    let cancel_fut = async {
        tokio::time::sleep(Duration::from_millis(30)).await;
        mcp_stdio_cancel_read(state.clone(), pid).await
    };
    let (read_res, cancel_res) = tokio::join!(read_fut, cancel_fut);
    assert!(cancel_res.expect("cancel ok"));
    assert_eq!(read_res.expect("cancelled read ok"), None);

    // Subcase B: channel closes after killed flag flips -> Ok(None)
    handle.reader_abort.abort();
    let (tx, rx) = mpsc::channel(1);
    *handle.legacy_rx.lock().await = rx;
    let read_fut2 = mcp_stdio_read(state.clone(), pid, Some(5_000));
    let close_fut = async {
        tokio::time::sleep(Duration::from_millis(30)).await;
        handle.killed.store(true, Ordering::SeqCst);
        drop(tx);
    };
    let (read_res2, ()) = tokio::join!(read_fut2, close_fut);
    assert_eq!(read_res2.expect("killed eof ok"), None);

    state.children.lock().await.remove(&pid);
    let _ = terminate_child_process(&handle).await;
}

#[tokio::test]
async fn w3c3_payload_size_limit_and_request_closed_stdin() {
    let state = McpStdioState::default();
    let oversized = "x".repeat(MAX_MCP_STDIO_WRITE_BYTES + 1);
    assert!(write_mcp_stdio_payload(&state, 1, &oversized)
        .await
        .unwrap_err()
        .contains("载荷体积超过上限"));
    assert!(
        request_mcp_stdio_payload(&state, 1, "1", &oversized, Some(100))
            .await
            .unwrap_err()
            .contains("载荷体积超过上限")
    );
    assert!(serde_json::from_str::<MinimalStdioId>(r#"{1:2}"#).is_err());

    // Exited child causes write_handle_stdin inside request_mcp_stdio_payload to fail
    #[cfg(windows)]
    let mut cmd = {
        let mut c = Command::new("cmd");
        c.args(["/C", "exit 0"]);
        suppress_windows_console(&mut c);
        c
    };
    #[cfg(not(windows))]
    let mut cmd = {
        let mut c = Command::new("sh");
        c.args(["-c", "exit 0"]);
        c
    };
    cmd.stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    let mut child = cmd.spawn().expect("spawn exit");
    let pid = child.id().expect("pid");
    let stdin = child.stdin.take().expect("stdin");
    let stdout = child.stdout.take().expect("stdout");
    let stderr = spawn_stderr_capture(child.stderr.take().expect("stderr"));
    let handle = McpChildHandle::new(McpChildSpawnParts {
        pid,
        stdin,
        stdout,
        stderr,
        child,
        tree: None,
        app: None,
        notification_sink: None,
    });
    {
        let mut pg = handle.process.lock().await;
        let _ = pg.child.wait().await;
    }
    tokio::time::sleep(Duration::from_millis(40)).await;
    state.children.lock().await.insert(pid, Arc::clone(&handle));
    let req_err = request_mcp_stdio_payload(
        &state,
        pid,
        "1",
        r#"{"jsonrpc":"2.0","id":1,"method":"ping"}"#,
        Some(1_000),
    )
    .await
    .expect_err("request on exited child must fail");
    assert!(
        req_err.contains("MCP 写入失败") || req_err.contains("进程已结束"),
        "{req_err}"
    );
    state.children.lock().await.remove(&pid);
}

#[tokio::test]
async fn w3c4_stdout_reader_pump_emits_notification_and_reap_removes_exited() {
    let payload_path = std::env::temp_dir().join(format!(
        "nb-stdio-w3c4-notify-{}-{}.jsonl",
        std::process::id(),
        uuid::Uuid::new_v4().simple()
    ));
    std::fs::write(
        &payload_path,
        "{\"jsonrpc\":\"2.0\",\"method\":\"notifications/w3c4\",\"params\":{}}\n",
    )
    .expect("write notification");

    #[cfg(windows)]
    let mut cmd = {
        let mut c = Command::new("cmd");
        c.arg("/C").arg("type").arg(&payload_path);
        suppress_windows_console(&mut c);
        c
    };
    #[cfg(not(windows))]
    let mut cmd = {
        let mut c = Command::new("cat");
        c.arg(&payload_path);
        c
    };
    cmd.stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    let mut child = cmd.spawn().expect("spawn emitter fixture");
    let pid = child.id().expect("pid");
    let stdin = child.stdin.take().expect("stdin");
    let stdout = child.stdout.take().expect("stdout");
    let stderr = spawn_stderr_capture(child.stderr.take().expect("stderr"));

    let (ev_tx, mut ev_rx) = mpsc::unbounded_channel::<(String, serde_json::Value)>();
    let emitter: StdioEventEmitter = Arc::new(move |event, payload| {
        let _ = ev_tx.send((event.to_string(), payload));
    });
    let handle = McpChildHandle::new(McpChildSpawnParts {
        pid,
        stdin,
        stdout,
        stderr,
        child,
        tree: None,
        app: Some(emitter),
        notification_sink: None,
    });

    let (event_name, payload) = tokio::time::timeout(Duration::from_secs(3), ev_rx.recv())
        .await
        .expect("emitter timed out")
        .expect("emitter channel closed");
    assert_eq!(event_name, MCP_STDIO_NOTIFICATION_EVENT);
    assert_eq!(payload["pid"], pid);
    assert!(payload["line"]
        .as_str()
        .is_some_and(|s| s.contains("notifications/w3c4")));

    {
        let mut pg = handle.process.lock().await;
        let _ = pg.child.wait().await;
    }
    let state = McpStdioState::default();
    state.children.lock().await.insert(pid, handle);
    let remaining = reap_exited_children(&state).await;
    assert_eq!(remaining, 0);
    let _ = std::fs::remove_file(&payload_path);
}

#[tokio::test]
async fn w3c5_spawn_registry_error_gate_denied_unresolved_and_stdin_errors() {
    let _serial = crate::agent_gate::gate_test_serial_async().await;
    let dir = std::env::temp_dir().join(format!(
        "nb-stdio-w3c5-{}-{}",
        std::process::id(),
        uuid::Uuid::new_v4().simple()
    ));
    std::fs::create_dir_all(dir.join(".novel/audit")).unwrap();
    crate::agent_gate::set_gate_project_root(dir.clone());
    crate::agent_gate::__reset_state_for_test();

    let state = McpStdioState::default();

    // L642: directory at registry_path propagates is_tuple_registered error.
    let dir_as_reg = dir.join("reg-dir");
    std::fs::create_dir_all(&dir_as_reg).unwrap();
    let opts_any = McpStdioSpawnOptions {
        command: "nonexistent-w3c5-bin".to_string(),
        args: None,
        cwd: None,
        env: None,
    };
    assert!(
        spawn_mcp_stdio_process_with_registry(&state, &dir_as_reg, opts_any.clone())
            .await
            .is_err()
    );

    // L659: register fallback tuple for an unresolved command, then hit resolved_launch? Err.
    let reg_path = dir.join("registry.json");
    let empty_env = std::collections::BTreeMap::new();
    let fallback_hash = compute_mcp_tuple_sha256(
        &opts_any.command,
        &opts_any.command,
        None,
        &[],
        None,
        &empty_env,
    );
    let reg_json = serde_json::json!({
        "version": 1,
        "entries": [{
            "tupleSha256": fallback_hash,
            "command": opts_any.command,
            "program": opts_any.command,
            "args": [],
            "cwd": null,
            "envKeys": [],
            "registeredAt": "2026-01-01T00:00:00Z"
        }]
    });
    std::fs::write(&reg_path, serde_json::to_string_pretty(&reg_json).unwrap())
        .expect("seed fallback registry file");
    assert!(
        spawn_mcp_stdio_process_with_registry(&state, &reg_path, opts_any.clone())
            .await
            .is_err()
    );

    // L656: exhaust agent_gate loop budget for the registered target to trigger gate_authorize deny.
    let gate_target = build_mcp_gate_target(&opts_any.command, &[], None);
    for _ in 0..=crate::agent_gate::LOOP_THRESHOLD {
        let _ = crate::agent_gate::gate_authorize(
            "runCommand",
            &gate_target,
            crate::agent_gate::GateActor::Cli,
        );
    }
    let gate_err = spawn_mcp_stdio_process_with_registry(&state, &reg_path, opts_any)
        .await
        .expect_err("loop-tripped target must fail gate_authorize");
    assert!(
        gate_err.starts_with(crate::agent_gate::GATE_DENIED_PREFIX),
        "{gate_err}"
    );
    crate::agent_gate::__reset_state_for_test();

    // L746 & L751: write_handle_stdin fails cleanly on closed pipe both with and without trailing '\n'.
    #[cfg(windows)]
    let mut exit_cmd = {
        let mut c = Command::new("cmd");
        c.args(["/C", "exit 0"]);
        suppress_windows_console(&mut c);
        c
    };
    #[cfg(not(windows))]
    let mut exit_cmd = {
        let mut c = Command::new("sh");
        c.args(["-c", "exit 0"]);
        c
    };
    exit_cmd
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    let mut child = exit_cmd.spawn().expect("spawn exit");
    let pid = child.id().expect("pid");
    let stdin = child.stdin.take().expect("stdin");
    let stdout = child.stdout.take().expect("stdout");
    let stderr = spawn_stderr_capture(child.stderr.take().expect("stderr"));
    let handle = McpChildHandle::new(McpChildSpawnParts {
        pid,
        stdin,
        stdout,
        stderr,
        child,
        tree: None,
        app: None,
        notification_sink: None,
    });
    {
        let mut pg = handle.process.lock().await;
        let _ = pg.child.wait().await;
    }
    tokio::time::sleep(Duration::from_millis(40)).await;
    assert!(write_handle_stdin(&handle, "ping\n").await.is_err());
    assert!(write_handle_stdin(&handle, "ping").await.is_err());

    let _ = std::fs::remove_dir_all(&dir);
}
