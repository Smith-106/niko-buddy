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

#[cfg(unix)]
struct RestoreStdioEnv {
    key: &'static str,
    prev: Option<std::ffi::OsString>,
}

#[cfg(unix)]
impl RestoreStdioEnv {
    fn new(key: &'static str) -> Self {
        Self {
            key,
            prev: std::env::var_os(key),
        }
    }
}

#[cfg(unix)]
impl Drop for RestoreStdioEnv {
    fn drop(&mut self) {
        match &self.prev {
            Some(v) => std::env::set_var(self.key, v),
            None => std::env::remove_var(self.key),
        }
    }
}

#[cfg(unix)]
#[tokio::test]
async fn w3c6_unix_spawn_canon_cwd_and_resolved_program_gate_and_broken_shebang() {
    use std::os::unix::fs::PermissionsExt;

    let _serial = crate::agent_gate::gate_test_serial_async().await;
    let dir = std::env::temp_dir().join(format!(
        "nb-stdio-w3c6-gate-{}-{}",
        std::process::id(),
        uuid::Uuid::new_v4().simple()
    ));
    let qm_dir = dir.join("QM");
    std::fs::create_dir_all(&qm_dir).expect("mkdir QM");
    std::fs::create_dir_all(dir.join(".novel/audit")).expect("mkdir audit");
    crate::agent_gate::set_gate_project_root(dir.clone());
    crate::agent_gate::__reset_state_for_test();

    // 1) L626: cwd symlink pointing to protected QM/ passes lexical check, fails canonicalized gate.
    let safe_link = dir.join("safe-cwd-link");
    std::os::unix::fs::symlink(&qm_dir, &safe_link).expect("symlink QM");
    let ok_sh = dir.join("ok-w3c6.sh");
    std::fs::write(&ok_sh, "#!/bin/sh\nexit 0\n").expect("write ok_sh");
    std::fs::set_permissions(&ok_sh, std::fs::Permissions::from_mode(0o755)).expect("chmod ok_sh");
    let state = McpStdioState::default();
    let reg_path = dir.join("registry.json");
    let err_canon_cwd = spawn_mcp_stdio_process_with_registry(
        &state,
        &reg_path,
        McpStdioSpawnOptions {
            command: ok_sh.to_string_lossy().into_owned(),
            args: None,
            cwd: Some(safe_link.to_string_lossy().into_owned()),
            env: None,
        },
    )
    .await
    .expect_err("canonicalized QM cwd must fail gate");
    assert!(
        err_canon_cwd.starts_with(crate::agent_gate::GATE_DENIED_PREFIX),
        "got: {err_canon_cwd}"
    );

    // 2) L633: bare command resolved via PATH into protected QM/ fails check_resolved_program_gate(&spec.program).
    let qm_tool = qm_dir.join("w3c6-qm-tool.sh");
    std::fs::write(&qm_tool, "#!/bin/sh\nexit 0\n").expect("write qm_tool");
    std::fs::set_permissions(&qm_tool, std::fs::Permissions::from_mode(0o755))
        .expect("chmod qm_tool");
    let _r_path = RestoreStdioEnv::new("PATH");
    let mut joined = vec![qm_dir.clone()];
    joined.extend(std::env::split_paths(
        &crate::tauri_test_harness::minimal_system_path_for_test(),
    ));
    std::env::set_var("PATH", std::env::join_paths(joined).expect("join PATH"));
    let err_prog = spawn_mcp_stdio_process_with_registry(
        &state,
        &reg_path,
        McpStdioSpawnOptions {
            command: "w3c6-qm-tool.sh".to_string(),
            args: None,
            cwd: None,
            env: None,
        },
    )
    .await
    .expect_err("PATH-resolved QM executable must fail gate");
    assert!(
        err_prog.starts_with(crate::agent_gate::GATE_DENIED_PREFIX),
        "got: {err_prog}"
    );
    drop(_r_path);

    // 3) L695: broken shebang passes resolve_unix_executable + registration, fails cmd.spawn().
    let bad_shebang = dir.join("w3c6-bad-shebang.sh");
    std::fs::write(&bad_shebang, "#!/nonexistent/w3c6-missing-interpreter\n")
        .expect("write bad shebang");
    std::fs::set_permissions(&bad_shebang, std::fs::Permissions::from_mode(0o755))
        .expect("chmod bad shebang");
    let bad_opts = McpStdioSpawnOptions {
        command: bad_shebang.to_string_lossy().into_owned(),
        args: Some(vec![]),
        cwd: Some(dir.to_string_lossy().into_owned()),
        env: None,
    };
    let mut accept = |_p: &super::super::mcp_stdio_registry::PreparedMcpRegistration| -> super::super::mcp_stdio_registry::ConfirmRegisterFuture<'_> {
        Box::pin(async { true })
    };
    register_mcp_stdio_with_confirm(&reg_path, bad_opts.clone(), &mut accept)
        .await
        .expect("register broken shebang script");
    let err_spawn = spawn_mcp_stdio_process_with_registry(&state, &reg_path, bad_opts)
        .await
        .expect_err("broken shebang must fail spawn");
    assert!(err_spawn.contains("MCP 启动失败"), "got: {err_spawn}");

    crate::agent_gate::__reset_state_for_test();
    let _ = std::fs::remove_dir_all(&dir);
}

#[cfg(unix)]
#[tokio::test]
async fn w3c6_unix_write_handle_stdin_request_closed_pipe_and_eof_cleanup() {
    let state = McpStdioState::default();

    // 1) L746, L751, L872: aborted reader pump ensures closed_error stays None so write_all fails directly.
    let mut exited = Command::new("/bin/sh")
        .args(["-c", "exit 0"])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .expect("spawn exit 0");
    let pid = exited.id().expect("pid");
    let stdin = exited.stdin.take().expect("stdin");
    let stdout = exited.stdout.take().expect("stdout");
    let stderr = spawn_stderr_capture(exited.stderr.take().expect("stderr"));
    let handle = McpChildHandle::new(McpChildSpawnParts {
        pid,
        stdin,
        stdout,
        stderr,
        child: exited,
        tree: None,
        app: None,
        notification_sink: None,
    });
    handle.reader_abort.abort();
    {
        let mut pg = handle.process.lock().await;
        let _ = tokio::time::timeout(Duration::from_secs(2), pg.child.wait()).await;
    }
    tokio::time::sleep(Duration::from_millis(40)).await;
    let big_nl = format!("{}\n", "x".repeat(256 * 1024));
    let big_no_nl = "y".repeat(256 * 1024);
    assert!(write_handle_stdin(&handle, &big_nl)
        .await
        .unwrap_err()
        .contains("MCP 写入失败"));
    assert!(write_handle_stdin(&handle, &big_no_nl)
        .await
        .unwrap_err()
        .contains("MCP 写入失败"));
    state.children.lock().await.insert(pid, Arc::clone(&handle));
    let big_req = format!(
        r#"{{"jsonrpc":"2.0","id":1,"method":"ping","params":"{}"}}"#,
        "z".repeat(256 * 1024)
    );
    let req_err = request_mcp_stdio_payload(&state, pid, "1", &big_req, Some(1_000))
        .await
        .expect_err("request write on closed pipe must fail");
    assert!(req_err.contains("MCP 写入失败"), "got: {req_err}");
    state.children.lock().await.remove(&pid);

    // 2) L883: child exits after sleeping briefly without responding -> cleanup_dead_handle removes it.
    let mut short_lived = Command::new("/bin/sh")
        .args(["-c", "sleep 0.06; exit 0"])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .expect("spawn short_lived");
    let pid2 = short_lived.id().expect("pid2");
    let h2 = McpChildHandle::new(McpChildSpawnParts {
        pid: pid2,
        stdin: short_lived.stdin.take().expect("stdin"),
        stdout: short_lived.stdout.take().expect("stdout"),
        stderr: spawn_stderr_capture(short_lived.stderr.take().expect("stderr")),
        child: short_lived,
        tree: None,
        app: None,
        notification_sink: None,
    });
    state.children.lock().await.insert(pid2, Arc::clone(&h2));
    let eof_err = request_mcp_stdio_payload(
        &state,
        pid2,
        "1",
        r#"{"jsonrpc":"2.0","id":1,"method":"ping"}"#,
        Some(3_000),
    )
    .await
    .expect_err("exiting child must fail pending request");
    assert!(eof_err.contains("进程已结束"), "got: {eof_err}");
    assert!(!state.children.lock().await.contains_key(&pid2));
}

#[tokio::test(flavor = "current_thread")]
async fn w3c6_mcp_stdio_read_eof_without_closed_error_and_stop_sync_branches() {
    let (app, _win) = build_mock_app(|b| b.manage(McpStdioState::default()));
    let state = app.state::<McpStdioState>();

    let make_sleeper = || {
        #[cfg(windows)]
        let mut cmd = {
            let mut c = Command::new("cmd");
            c.args(["/C", "ping -n 6 127.0.0.1 >NUL"]);
            suppress_windows_console(&mut c);
            c
        };
        #[cfg(not(windows))]
        let mut cmd = {
            let mut c = Command::new("/bin/sh");
            c.args(["-c", "sleep 5"]);
            c
        };
        cmd.stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true);
        let mut child = cmd.spawn().expect("spawn sleeper");
        let pid = child.id().expect("pid");
        let h = McpChildHandle::new(McpChildSpawnParts {
            pid,
            stdin: child.stdin.take().expect("stdin"),
            stdout: child.stdout.take().expect("stdout"),
            stderr: spawn_stderr_capture(child.stderr.take().expect("stderr")),
            child,
            tree: None,
            app: None,
            notification_sink: None,
        });
        (pid, h)
    };

    // 1) L1116-1117: legacy_rx closes while killed == false and closed_error == None.
    let (pid1, h1) = make_sleeper();
    h1.reader_abort.abort();
    {
        let (tx, rx) = mpsc::channel(1);
        *h1.legacy_rx.lock().await = rx;
        drop(tx);
    }
    state.children.lock().await.insert(pid1, Arc::clone(&h1));
    let read_err = mcp_stdio_read(state.clone(), pid1, Some(2_000))
        .await
        .expect_err("eof without closed_error must return Err");
    assert!(
        read_err.contains("MCP 读取失败：进程已结束")
            || read_err.contains("MCP 读取失败：进程已终止"),
        "got: {read_err}"
    );
    let _ = terminate_child_process(&h1).await;

    // 2) L1162, L1171, L1177: stop_sync with preset closed_error and with locked pending mutex.
    let sync_state = McpStdioState::default();
    let (pid_a, h_a) = make_sleeper();
    let (pid_b, h_b) = make_sleeper();
    lock_recover(&h_a.pending).closed_error = Some("preset-closed".to_string());
    sync_state
        .children
        .lock()
        .await
        .insert(pid_a, Arc::clone(&h_a));
    sync_state
        .children
        .lock()
        .await
        .insert(pid_b, Arc::clone(&h_b));
    let pending_guard = lock_recover(&h_b.pending);
    sync_state.stop_sync();
    drop(pending_guard);
    assert!(sync_state.children.lock().await.is_empty());
    let _ = terminate_child_process(&h_a).await;
    let _ = terminate_child_process(&h_b).await;
}

#[cfg(unix)]
#[test]
fn w3c6_unix_registry_path_missing_env_error() {
    let _serial = crate::tauri_test_harness::global_test_serial();
    let _r_home = RestoreStdioEnv::new("HOME");
    let _r_xdg_cfg = RestoreStdioEnv::new("XDG_CONFIG_HOME");
    std::env::remove_var("HOME");
    std::env::remove_var("XDG_CONFIG_HOME");

    let (app, _win) = build_mock_app(|b| b.manage(McpStdioState::default()));
    let handle = app.handle().clone();
    let state = app.state::<McpStdioState>();
    let opts = McpStdioSpawnOptions {
        command: "node".to_string(),
        args: None,
        cwd: None,
        env: None,
    };
    if handle.path().app_config_dir().is_err() {
        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .expect("rt");
        rt.block_on(async move {
            assert!(mcp_stdio_register(handle.clone(), opts.clone())
                .await
                .is_err());
            assert!(mcp_stdio_unregister(handle.clone(), None, None)
                .await
                .is_err());
            assert!(mcp_stdio_list_registered(handle.clone()).await.is_err());
            assert!(mcp_stdio_spawn(handle, state, opts).await.is_err());
        });
    }
}

#[tokio::test(flavor = "current_thread")]
async fn w3c7_unlocked_commands_validation_cancel_ambiguity_and_stop_sync_tree() {
    let _serial = crate::tauri_test_harness::global_test_serial_async().await;
    let _gate = crate::app_lock::TestLockGateGuard::enable();

    let (app, _win) = build_mock_app(|b| b.manage(McpStdioState::default()));
    let handle = app.handle().clone();
    let state = app.state::<McpStdioState>();

    // Invalid empty command fails before any registry write or dialog popup.
    let empty_opts = McpStdioSpawnOptions {
        command: "   ".to_string(),
        args: None,
        cwd: None,
        env: None,
    };
    assert!(mcp_stdio_register(handle.clone(), empty_opts.clone())
        .await
        .is_err());
    assert!(mcp_stdio_unregister(handle.clone(), None, None)
        .await
        .is_err());
    assert!(mcp_stdio_spawn(handle.clone(), state.clone(), empty_opts)
        .await
        .is_err());
    assert!(!mcp_stdio_cancel_read(state.clone(), 999_999)
        .await
        .expect("missing pid cancel_read ok"));

    // cancel_mcp_stdio_request edge cases: empty id, missing pid, ambiguous n:/s:, double-prefix s:n:.
    assert!(!cancel_mcp_stdio_request(&state, 1, "").await.unwrap());
    assert!(!cancel_mcp_stdio_request(&state, 999_999, "1")
        .await
        .unwrap());

    #[cfg(windows)]
    let mut cmd = {
        let mut c = Command::new("cmd");
        c.args(["/C", "ping -n 6 127.0.0.1 >NUL"]);
        suppress_windows_console(&mut c);
        c
    };
    #[cfg(not(windows))]
    let mut cmd = {
        let mut c = Command::new("/bin/sh");
        c.args(["-c", "sleep 5"]);
        c
    };
    cmd.stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    process_tree::configure_isolated_process_group(cmd.as_std_mut());
    let mut child = cmd.spawn().expect("spawn sleeper");
    let pid = child.id().expect("pid");
    let tree = process_tree::attach_pid(pid);
    let h = McpChildHandle::new(McpChildSpawnParts {
        pid,
        stdin: child.stdin.take().expect("stdin"),
        stdout: child.stdout.take().expect("stdout"),
        stderr: spawn_stderr_capture(child.stderr.take().expect("stderr")),
        child,
        tree,
        app: None,
        notification_sink: None,
    });
    {
        let mut pending = lock_recover(&h.pending);
        let (tx_n, _rx_n) = oneshot::channel();
        let (tx_s, _rx_s) = oneshot::channel();
        let (tx_pref, _rx_pref) = oneshot::channel();
        pending.waiters.insert("n:42".to_string(), (1, tx_n));
        pending.waiters.insert("s:42".to_string(), (2, tx_s));
        pending.waiters.insert("s:n:7".to_string(), (3, tx_pref));
    }
    state.children.lock().await.insert(pid, Arc::clone(&h));

    let ambig_err = cancel_mcp_stdio_request(&state, pid, "42")
        .await
        .expect_err("ambiguous n:42 and s:42 must error");
    assert!(ambig_err.contains("歧义"), "got: {ambig_err}");
    assert!(cancel_mcp_stdio_request(&state, pid, "n:7")
        .await
        .expect("double-prefix fallback ok"));
    assert!(cancel_mcp_stdio_request(&state, pid, "n:42")
        .await
        .expect("explicit n:42 cancel ok"));
    assert!(cancel_mcp_stdio_request(&state, pid, "42")
        .await
        .expect("remaining s:42 cancel ok"));

    // stop_sync with attached ProcessTree exercises tree.terminate() (L1173-1175).
    state.stop_sync();
    assert!(state.children.lock().await.is_empty());
}

#[tokio::test]
async fn w3c8_request_waiter_dropped_covers_cancelled_and_preset_closed_error() {
    let state = McpStdioState::default();

    #[cfg(windows)]
    let mut cmd = {
        let mut c = Command::new("cmd");
        c.args(["/C", "ping -n 6 127.0.0.1 >NUL"]);
        suppress_windows_console(&mut c);
        c
    };
    #[cfg(not(windows))]
    let mut cmd = {
        let mut c = Command::new("/bin/sh");
        c.args(["-c", "sleep 5"]);
        c
    };
    cmd.stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    let mut child = cmd.spawn().expect("spawn sleeper");
    let pid = child.id().expect("pid");
    let h = McpChildHandle::new(McpChildSpawnParts {
        pid,
        stdin: child.stdin.take().expect("stdin"),
        stdout: child.stdout.take().expect("stdout"),
        stderr: spawn_stderr_capture(child.stderr.take().expect("stderr")),
        child,
        tree: None,
        app: None,
        notification_sink: None,
    });
    state.children.lock().await.insert(pid, Arc::clone(&h));

    // Subcase A: closed_error = None -> cancel_mcp_stdio_request drops waiter tx.
    let req_cancel = request_mcp_stdio_payload(
        &state,
        pid,
        "1",
        r#"{"jsonrpc":"2.0","id":1,"method":"ping"}"#,
        Some(5_000),
    );
    let do_cancel = async {
        for _ in 0..200 {
            if lock_recover(&h.pending).waiters.contains_key("n:1") {
                break;
            }
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        assert!(
            lock_recover(&h.pending).waiters.contains_key("n:1"),
            "waiter n:1 did not register in time"
        );
        cancel_mcp_stdio_request(&state, pid, "1").await
    };
    let (req_res, cancel_res) = tokio::join!(req_cancel, do_cancel);
    assert!(cancel_res.expect("cancel ok"));
    let cancel_err = req_res.expect_err("cancelled request must fail");
    assert_eq!(cancel_err, "MCP 请求已取消（id=n:1）");

    // Subcase B: closed_error = Some("preset-err") -> waiter tx removed and dropped.
    let req_preset = request_mcp_stdio_payload(
        &state,
        pid,
        "2",
        r#"{"jsonrpc":"2.0","id":2,"method":"ping"}"#,
        Some(5_000),
    );
    let do_drop_with_preset = async {
        for _ in 0..200 {
            if lock_recover(&h.pending).waiters.contains_key("n:2") {
                break;
            }
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        let removed = {
            let mut guard = lock_recover(&h.pending);
            guard.closed_error = Some("preset-err".to_string());
            guard.waiters.remove("n:2")
        };
        assert!(removed.is_some(), "waiter n:2 did not register in time");
        drop(removed);
    };
    let (preset_res, ()) = tokio::join!(req_preset, do_drop_with_preset);
    let preset_err = preset_res.expect_err("dropped waiter with preset error must fail");
    assert_eq!(preset_err, "preset-err");

    state.children.lock().await.remove(&pid);
    let _ = terminate_child_process(&h).await;
}

#[cfg(windows)]
#[tokio::test]
async fn w3c9_windows_spawn_path_qm_gate_bad_pe_closed_pipe_and_eof_cleanup() {
    struct RestoreWinEnv {
        key: &'static str,
        prev: Option<std::ffi::OsString>,
    }
    impl RestoreWinEnv {
        fn new(key: &'static str) -> Self {
            Self {
                key,
                prev: std::env::var_os(key),
            }
        }
    }
    impl Drop for RestoreWinEnv {
        fn drop(&mut self) {
            match &self.prev {
                Some(v) => std::env::set_var(self.key, v),
                None => std::env::remove_var(self.key),
            }
        }
    }
    struct CleanupDir(std::path::PathBuf);
    impl Drop for CleanupDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    let _global_serial = crate::tauri_test_harness::global_test_serial_async().await;
    let dir_path = std::env::temp_dir().join(format!(
        "nb-stdio-w3c9-win-{}-{}",
        std::process::id(),
        uuid::Uuid::new_v4().simple()
    ));
    let _cleanup = CleanupDir(dir_path.clone());
    let qm_dir = dir_path.join("QM");
    std::fs::create_dir_all(&qm_dir).expect("mkdir QM");
    std::fs::create_dir_all(dir_path.join(".novel/audit")).expect("mkdir audit");
    crate::agent_gate::set_gate_project_root(dir_path.clone());
    crate::agent_gate::__reset_state_for_test();

    let state = McpStdioState::default();
    let reg_path = dir_path.join("registry.json");

    // 1) L626: cwd symlink pointing to protected QM/ (when Windows allows symlink_dir).
    let ok_exe = dir_path.join("w3c9-ok.exe");
    std::fs::write(&ok_exe, b"not-a-valid-pe").expect("write ok_exe");
    let safe_link = dir_path.join("safe-cwd-link");
    if std::os::windows::fs::symlink_dir(&qm_dir, &safe_link).is_ok() {
        let err_canon_cwd = spawn_mcp_stdio_process_with_registry(
            &state,
            &reg_path,
            McpStdioSpawnOptions {
                command: ok_exe.to_string_lossy().into_owned(),
                args: None,
                cwd: Some(safe_link.to_string_lossy().into_owned()),
                env: None,
            },
        )
        .await
        .expect_err("canonicalized QM cwd must fail gate");
        assert!(
            err_canon_cwd.starts_with(crate::agent_gate::GATE_DENIED_PREFIX),
            "got: {err_canon_cwd}"
        );
    }

    // 2) L633: bare command resolved via PATH into protected QM/ fails check_resolved_program_gate(&spec.program).
    let qm_tool = qm_dir.join("w3c9-qm-tool.exe");
    std::fs::write(&qm_tool, b"not-a-valid-pe").expect("write qm_tool");
    let _r_path = RestoreWinEnv::new("PATH");
    let mut joined = vec![qm_dir.clone()];
    if let Some(existing) = std::env::var_os("PATH") {
        joined.extend(std::env::split_paths(&existing));
    }
    std::env::set_var("PATH", std::env::join_paths(joined).expect("join PATH"));
    let err_prog = spawn_mcp_stdio_process_with_registry(
        &state,
        &reg_path,
        McpStdioSpawnOptions {
            command: "w3c9-qm-tool.exe".to_string(),
            args: None,
            cwd: None,
            env: None,
        },
    )
    .await
    .expect_err("PATH-resolved QM executable must fail gate");
    assert!(
        err_prog.starts_with(crate::agent_gate::GATE_DENIED_PREFIX),
        "got: {err_prog}"
    );
    drop(_r_path);

    // 3) L695: invalid PE executable passes Windows launch resolution + registration, fails cmd.spawn().
    let bad_pe = dir_path.join("w3c9-bad-pe.exe");
    std::fs::write(&bad_pe, b"not-a-valid-pe-executable").expect("write bad_pe");
    let bad_opts = McpStdioSpawnOptions {
        command: bad_pe.to_string_lossy().into_owned(),
        args: Some(vec![]),
        cwd: Some(dir_path.to_string_lossy().into_owned()),
        env: None,
    };
    let mut accept = |_p: &super::super::mcp_stdio_registry::PreparedMcpRegistration| -> super::super::mcp_stdio_registry::ConfirmRegisterFuture<'_> {
        Box::pin(async { true })
    };
    register_mcp_stdio_with_confirm(&reg_path, bad_opts.clone(), &mut accept)
        .await
        .expect("register bad PE fixture");
    let err_spawn = match spawn_mcp_stdio_process_with_registry(&state, &reg_path, bad_opts).await {
        Ok(_) => panic!("invalid PE executable must fail cmd.spawn()"),
        Err(e) => e,
    };
    assert!(err_spawn.contains("MCP 启动失败"), "got: {err_spawn}");

    crate::agent_gate::__reset_state_for_test();
    drop(_global_serial);

    // 4) L746, L751, L872: abort reader pump before exit so closed_error stays None and write fails directly.
    let mut exit_cmd = Command::new("cmd");
    exit_cmd.args(["/C", "exit 0"]);
    suppress_windows_console(&mut exit_cmd);
    let mut exited = exit_cmd
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .expect("spawn exit 0");
    let pid = exited.id().expect("pid");
    let handle = McpChildHandle::new(McpChildSpawnParts {
        pid,
        stdin: exited.stdin.take().expect("stdin"),
        stdout: exited.stdout.take().expect("stdout"),
        stderr: spawn_stderr_capture(exited.stderr.take().expect("stderr")),
        child: exited,
        tree: None,
        app: None,
        notification_sink: None,
    });
    handle.reader_abort.abort();
    {
        let mut pg = handle.process.lock().await;
        let _ = tokio::time::timeout(Duration::from_secs(2), pg.child.wait()).await;
    }
    tokio::time::sleep(Duration::from_millis(40)).await;
    let big_nl = format!("{}\n", "x".repeat(256 * 1024));
    let big_no_nl = "y".repeat(256 * 1024);
    assert!(write_handle_stdin(&handle, &big_nl)
        .await
        .expect_err("write with newline on closed pipe must fail")
        .contains("MCP 写入失败"));
    assert!(write_handle_stdin(&handle, &big_no_nl)
        .await
        .expect_err("write without newline on closed pipe must fail")
        .contains("MCP 写入失败"));
    state.children.lock().await.insert(pid, Arc::clone(&handle));
    let big_req = format!(
        r#"{{"jsonrpc":"2.0","id":1,"method":"ping","params":"{}"}}"#,
        "z".repeat(256 * 1024)
    );
    let req_err = request_mcp_stdio_payload(&state, pid, "1", &big_req, Some(1_000))
        .await
        .expect_err("request write on closed pipe must fail");
    assert!(req_err.contains("MCP 写入失败"), "got: {req_err}");
    state.children.lock().await.remove(&pid);

    // 5) L883: child exits shortly after request starts without responding -> cleanup_dead_handle removes it.
    let mut short_cmd = Command::new("cmd");
    short_cmd.args(["/C", "ping -n 2 127.0.0.1 >NUL"]);
    suppress_windows_console(&mut short_cmd);
    let mut short_lived = short_cmd
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .expect("spawn short_lived");
    let pid2 = short_lived.id().expect("pid2");
    let h2 = McpChildHandle::new(McpChildSpawnParts {
        pid: pid2,
        stdin: short_lived.stdin.take().expect("stdin"),
        stdout: short_lived.stdout.take().expect("stdout"),
        stderr: spawn_stderr_capture(short_lived.stderr.take().expect("stderr")),
        child: short_lived,
        tree: None,
        app: None,
        notification_sink: None,
    });
    state.children.lock().await.insert(pid2, Arc::clone(&h2));
    let eof_err = request_mcp_stdio_payload(
        &state,
        pid2,
        "1",
        r#"{"jsonrpc":"2.0","id":1,"method":"ping"}"#,
        Some(10_000),
    )
    .await
    .expect_err("exiting child must fail pending request");
    assert!(eof_err.contains("进程已结束"), "got: {eof_err}");
    assert!(!state.children.lock().await.contains_key(&pid2));
}

#[tokio::test(flavor = "current_thread")]
async fn w3c9_mcp_stdio_list_registered_unlocked_direct() {
    let _serial = crate::tauri_test_harness::global_test_serial_async().await;
    let _gate = crate::app_lock::TestLockGateGuard::enable();
    let (app, _win) = build_mock_app(|b| b.manage(McpStdioState::default()));
    let handle = app.handle().clone();
    let listed = mcp_stdio_list_registered(handle)
        .await
        .expect("mcp_stdio_list_registered unlocked direct call must succeed");
    let _ = listed.len();
}

#[cfg(unix)]
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn w3c10_unix_spawn_concurrent_overflow_cleans_up() {
    use std::os::unix::fs::PermissionsExt;

    struct CleanupDir(std::path::PathBuf);
    impl Drop for CleanupDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }
    struct StopGuard<'a>(&'a McpStdioState);
    impl Drop for StopGuard<'_> {
        fn drop(&mut self) {
            self.0.stop_sync();
            crate::agent_gate::__reset_state_for_test();
        }
    }

    let _serial = crate::tauri_test_harness::global_test_serial_async().await;
    let dir = CleanupDir(std::env::temp_dir().join(format!(
        "nb-stdio-w3c10-overflow-{}-{}",
        std::process::id(),
        uuid::Uuid::new_v4().simple()
    )));
    std::fs::create_dir_all(dir.0.join(".novel/audit")).expect("mkdir audit");
    crate::agent_gate::set_gate_project_root(dir.0.clone());
    crate::agent_gate::__reset_state_for_test();

    let state = McpStdioState::default();
    let _stop_guard = StopGuard(&state);

    // Pre-fill MAX_MCP_STDIO_CHILDREN - 1 alive handles so exactly one racer can win.
    for _ in 0..(MAX_MCP_STDIO_CHILDREN - 1) {
        let mut child = Command::new("/bin/sh")
            .args(["-c", "sleep 5"])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true)
            .spawn()
            .expect("spawn prefill sleeper");
        let pid = child.id().expect("pid");
        let h = McpChildHandle::new(McpChildSpawnParts {
            pid,
            stdin: child.stdin.take().expect("stdin"),
            stdout: child.stdout.take().expect("stdout"),
            stderr: spawn_stderr_capture(child.stderr.take().expect("stderr")),
            child,
            tree: None,
            app: None,
            notification_sink: None,
        });
        state.children.lock().await.insert(pid, h);
    }

    let sleep_sh = dir.0.join("w3c10-sleep.sh");
    std::fs::write(&sleep_sh, "#!/bin/sh\nsleep 1\n").expect("write sleep script");
    std::fs::set_permissions(&sleep_sh, std::fs::Permissions::from_mode(0o755)).expect("chmod 755");
    let reg_path = dir.0.join("registry.json");
    let mut accept = |_p: &super::super::mcp_stdio_registry::PreparedMcpRegistration| -> super::super::mcp_stdio_registry::ConfirmRegisterFuture<'_> {
        Box::pin(async { true })
    };
    let mut opts_list = Vec::with_capacity(4);
    for idx in 0..4 {
        let opts = McpStdioSpawnOptions {
            command: sleep_sh.to_string_lossy().into_owned(),
            args: Some(vec![idx.to_string()]),
            cwd: Some(dir.0.to_string_lossy().into_owned()),
            env: None,
        };
        register_mcp_stdio_with_confirm(&reg_path, opts.clone(), &mut accept)
            .await
            .expect("register sleep script");
        opts_list.push(opts);
    }

    // Distinct args avoid LOOP_THRESHOLD=3 so all 4 race through capacity/insert.
    let (r0, r1, r2, r3) = tokio::join!(
        spawn_mcp_stdio_process_with_registry(&state, &reg_path, opts_list[0].clone()),
        spawn_mcp_stdio_process_with_registry(&state, &reg_path, opts_list[1].clone()),
        spawn_mcp_stdio_process_with_registry(&state, &reg_path, opts_list[2].clone()),
        spawn_mcp_stdio_process_with_registry(&state, &reg_path, opts_list[3].clone()),
    );

    let mut ok_count = 0usize;
    for res in [r0, r1, r2, r3] {
        match res {
            Ok(_) => ok_count += 1,
            Err(e) => assert!(e.contains("活跃子进程数量已达上限"), "unexpected err: {e}"),
        }
    }
    assert_eq!(ok_count, 1, "expected exactly one winner");
    assert_eq!(state.children.lock().await.len(), MAX_MCP_STDIO_CHILDREN);

    let leftover: Vec<Arc<McpChildHandle>> = {
        let mut children = state.children.lock().await;
        children.drain().map(|(_, h)| h).collect()
    };
    for h in leftover {
        let _ = terminate_child_process(&h).await;
    }
}

#[tokio::test(flavor = "current_thread")]
async fn w3c10_mcp_stdio_stop_sync_skips_locked_process() {
    #[cfg(windows)]
    let mut cmd = {
        let mut c = Command::new("cmd");
        c.args(["/C", "ping -n 6 127.0.0.1 >NUL"]);
        suppress_windows_console(&mut c);
        c
    };
    #[cfg(not(windows))]
    let mut cmd = {
        let mut c = Command::new("/bin/sh");
        c.args(["-c", "sleep 5"]);
        c
    };
    cmd.stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    let mut child = cmd.spawn().expect("spawn sleeper");
    let pid = child.id().expect("pid");
    let h = McpChildHandle::new(McpChildSpawnParts {
        pid,
        stdin: child.stdin.take().expect("stdin"),
        stdout: child.stdout.take().expect("stdout"),
        stderr: spawn_stderr_capture(child.stderr.take().expect("stderr")),
        child,
        tree: None,
        app: None,
        notification_sink: None,
    });

    let sync_state = McpStdioState::default();
    sync_state.children.lock().await.insert(pid, Arc::clone(&h));

    // L1172: holding h.process mutex makes stop_sync's try_lock() take the false branch.
    let proc_guard = h.process.lock().await;
    sync_state.stop_sync();
    drop(proc_guard);
    assert!(sync_state.children.lock().await.is_empty());
    let _ = terminate_child_process(&h).await;
}

#[test]
fn w4_stdio_id_serde_visitors_capacity_and_register_dialog_builder() {
    // Visitor expecting() error paths
    assert!(serde_json::from_str::<StdioIdKey>("123").is_err());
    assert!(serde_json::from_str::<MinimalStdioId>("[]").is_err());

    // StdioIdValue across all visitor branches
    assert_eq!(
        serde_json::from_str::<StdioIdValue>(r#""""#).unwrap().0,
        None
    );
    assert_eq!(
        serde_json::from_str::<StdioIdValue>(r#""abc""#).unwrap().0,
        Some(StdioJsonRpcId::String("abc".into()))
    );
    assert_eq!(
        serde_json::from_str::<StdioIdValue>("-7").unwrap().0,
        Some(StdioJsonRpcId::Number("-7".into()))
    );
    assert_eq!(
        serde_json::from_str::<StdioIdValue>("42").unwrap().0,
        Some(StdioJsonRpcId::Number("42".into()))
    );
    assert_eq!(
        serde_json::from_str::<StdioIdValue>("0.0").unwrap().0,
        Some(StdioJsonRpcId::Number("0".into()))
    );
    assert_eq!(
        serde_json::from_str::<StdioIdValue>("42.0").unwrap().0,
        Some(StdioJsonRpcId::Number("42".into()))
    );
    assert_eq!(
        serde_json::from_str::<StdioIdValue>("1.5").unwrap().0,
        Some(StdioJsonRpcId::Number("1.5".into()))
    );
    assert_eq!(
        serde_json::from_str::<StdioIdValue>("1e20").unwrap().0,
        Some(StdioJsonRpcId::Number("100000000000000000000".into()))
    );
    assert_eq!(
        serde_json::from_str::<StdioIdValue>("true").unwrap().0,
        None
    );
    assert_eq!(
        serde_json::from_str::<StdioIdValue>("null").unwrap().0,
        None
    );
    assert_eq!(
        serde_json::from_str::<StdioIdValue>("[1, 2]").unwrap().0,
        None
    );
    assert_eq!(
        serde_json::from_str::<StdioIdValue>(r#"{"k":1}"#)
            .unwrap()
            .0,
        None
    );

    // StdioJsonRpcId::matches_request_id branches
    let num_id = StdioJsonRpcId::Number("42".into());
    let str_id = StdioJsonRpcId::String("n:42".into());
    assert!(!num_id.matches_request_id(""));
    assert!(num_id.matches_request_id("n:42"));
    assert!(num_id.matches_request_id("42"));
    assert!(!num_id.matches_request_id("s:42"));
    assert!(str_id.matches_request_id("n:42"));
    assert!(str_id.matches_request_id("s:n:42"));

    // ensure_child_capacity boundary
    assert!(ensure_child_capacity(0).is_ok());
    assert!(ensure_child_capacity(MAX_MCP_STDIO_CHILDREN).is_err());

    // Register confirmation dialog builder on MockRuntime (never calls .show()).
    let (app, _win) = build_mock_app(|b| b.plugin(tauri_plugin_dialog::init()));
    let _dialog = build_register_confirm_dialog(app.handle(), "confirm-mcp-stdio".to_string());
}
