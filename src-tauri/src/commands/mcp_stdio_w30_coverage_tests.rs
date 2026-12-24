use super::*;
use std::path::PathBuf;

struct TempDirGuard {
    path: PathBuf,
}

impl TempDirGuard {
    fn new(tag: &str) -> Self {
        let path = std::env::temp_dir().join(format!(
            "nb-w30-mcpstdio-{tag}-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(&path).expect("create temp dir");
        Self { path }
    }
}

impl Drop for TempDirGuard {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.path);
    }
}

fn spawn_handle(win_cmd: &str, unix_cmd: &str, with_tree: bool) -> (u32, Arc<McpChildHandle>) {
    #[cfg(windows)]
    let mut cmd = {
        let mut c = Command::new("cmd");
        c.args(["/C", win_cmd]);
        suppress_windows_console(&mut c);
        c
    };
    #[cfg(not(windows))]
    let mut cmd = {
        let mut c = Command::new("sh");
        c.args(["-c", unix_cmd]);
        c
    };
    #[cfg(windows)]
    let _ = unix_cmd;
    #[cfg(not(windows))]
    let _ = win_cmd;

    cmd.stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    if with_tree {
        process_tree::configure_isolated_process_group(cmd.as_std_mut());
    }
    let mut child = cmd.spawn().expect("spawn test child");
    let pid = child.id().expect("child pid");
    let tree = if with_tree {
        process_tree::attach_pid(pid)
    } else {
        None
    };
    let stdin = child.stdin.take().expect("stdin");
    let stdout = child.stdout.take().expect("stdout");
    let stderr = spawn_stderr_capture(child.stderr.take().expect("stderr"));
    let handle = McpChildHandle::new(McpChildSpawnParts {
        pid,
        stdin,
        stdout,
        stderr,
        child,
        tree,
        app: None,
        notification_sink: None,
    });
    (pid, handle)
}

#[test]
fn dto_derives_and_camel_case_aliases() {
    let opts: McpStdioSpawnOptions = serde_json::from_str(
        r#"{"command":"node","args":["--stdio"],"cwd":"/work","env":{"K":"V"}}"#,
    )
    .unwrap();
    let opts_clone = opts.clone();
    assert_eq!(opts_clone.command, "node");
    assert!(format!("{opts:?}").contains("--stdio"));

    let entry: McpStdioRegisteredEntry = serde_json::from_str(
        r#"{
            "tupleSha256":"abc123",
            "command":"node",
            "program":"/usr/bin/node",
            "args":["--stdio"],
            "cwd":"/work",
            "envKeys":["K"],
            "registeredAt":"2026-12-09T00:00:00Z"
        }"#,
    )
    .unwrap();
    let rt: McpStdioRegisteredEntry =
        serde_json::from_str(&serde_json::to_string(&entry).unwrap()).unwrap();
    assert_eq!(rt, entry.clone());
    assert!(format!("{entry:?}").contains("abc123"));
}

#[tokio::test]
async fn reap_terminate_cleanup_write_and_stop_sync_lifecycle() {
    let state = McpStdioState::default();
    assert_eq!(reap_exited_children(&state).await, 0);

    // 已退出子进程可被 reap 回收，terminate 返回 Ok(())
    let (exit_pid, exit_handle) = spawn_handle("exit 0", "exit 0", false);
    {
        let mut pg = exit_handle.process.lock().await;
        let _ = pg.child.wait().await;
    }
    state
        .children
        .lock()
        .await
        .insert(exit_pid, Arc::clone(&exit_handle));
    assert_eq!(reap_exited_children(&state).await, 0);
    terminate_child_process(&exit_handle).await.unwrap();

    // 活跃子进程（无 tree）: reap 保留 + write 无换行/有换行 + cleanup_dead_handle 指针匹配与失配
    let (live_pid, live_handle) = spawn_handle("findstr .*", "cat", false);
    state
        .children
        .lock()
        .await
        .insert(live_pid, Arc::clone(&live_handle));
    assert_eq!(reap_exited_children(&state).await, 1);

    assert!(write_mcp_stdio_payload(&state, 999_999_991, "ping")
        .await
        .unwrap_err()
        .contains("未找到进程"));
    write_mcp_stdio_payload(&state, live_pid, "hello")
        .await
        .unwrap();
    write_mcp_stdio_payload(&state, live_pid, "world\n")
        .await
        .unwrap();

    // cleanup_dead_handle: 缺失 pid / 不同 Arc 不误删 / 匹配 Arc 摘除并终止
    cleanup_dead_handle(&state, 999_999_992, &live_handle).await;
    cleanup_dead_handle(&state, live_pid, &exit_handle).await;
    assert_eq!(state.children.lock().await.len(), 1);
    cleanup_dead_handle(&state, live_pid, &live_handle).await;
    assert!(state.children.lock().await.is_empty());

    // 活跃子进程（带 ProcessTree）终止
    let (_tree_pid, tree_handle) = spawn_handle("ping -n 6 127.0.0.1 >NUL", "sleep 5", true);
    terminate_child_process(&tree_handle).await.unwrap();

    // 已退出且写 stderr 的子进程触发 write_mcp_stdio_payload broken pipe + stderr tail
    let (err_pid, err_handle) = spawn_handle(
        "echo w30-stderr-marker 1>&2 && exit 1",
        "echo w30-stderr-marker 1>&2; exit 1",
        false,
    );
    {
        let mut pg = err_handle.process.lock().await;
        let _ = pg.child.wait().await;
    }
    tokio::time::sleep(Duration::from_millis(40)).await;
    state
        .children
        .lock()
        .await
        .insert(err_pid, Arc::clone(&err_handle));
    let broken_err = write_mcp_stdio_payload(&state, err_pid, "payload")
        .await
        .unwrap_err();
    assert!(broken_err.contains("MCP 写入失败"));
    state.children.lock().await.remove(&err_pid);

    // stop_sync: 持锁时非阻塞返回不清空；释放锁后清空并终止子进程
    let (sync_pid, sync_handle) = spawn_handle("ping -n 6 127.0.0.1 >NUL", "sleep 5", true);
    {
        let mut map = state.children.lock().await;
        map.insert(sync_pid, Arc::clone(&sync_handle));
        state.stop_sync();
        assert_eq!(map.len(), 1);
    }
    state.stop_sync();
    assert!(state.children.lock().await.is_empty());
}

#[tokio::test]
async fn spawn_with_registry_enforces_capacity_and_trims_env_keys() {
    let _serial = crate::agent_gate::gate_test_serial_async().await;
    crate::agent_gate::__reset_state_for_test();
    let tmp = TempDirGuard::new("cap");
    let registry_path = tmp.path.join(".rust-internal").join("registry.json");

    #[cfg(windows)]
    let script = {
        let p = tmp.path.join("w30-echo-mcp.cmd");
        std::fs::write(&p, "@echo off\r\necho ok\r\n").unwrap();
        p
    };
    #[cfg(not(windows))]
    let script = {
        use std::os::unix::fs::PermissionsExt;
        let p = tmp.path.join("w30-echo-mcp.sh");
        std::fs::write(&p, "#!/bin/sh\necho ok\n").unwrap();
        let mut perms = std::fs::metadata(&p).unwrap().permissions();
        perms.set_mode(0o755);
        std::fs::set_permissions(&p, perms).unwrap();
        p
    };

    let mut env = HashMap::new();
    env.insert(" W30_CUSTOM ".to_string(), "1".to_string());
    let opts = McpStdioSpawnOptions {
        command: script.to_string_lossy().into_owned(),
        args: None,
        cwd: None,
        env: Some(env),
    };
    register_mcp_stdio_with_confirm(&registry_path, opts.clone(), &mut |_| {
        Box::pin(async { true })
    })
    .await
    .expect("register script");

    // 复用 1 个真实活跃句柄填满 MAX_MCP_STDIO_CHILDREN 槽位以验证容量上限
    let state = McpStdioState::default();
    let (_real_pid, keeper) = spawn_handle("ping -n 6 127.0.0.1 >NUL", "sleep 5", true);
    {
        let mut map = state.children.lock().await;
        for fake_pid in 1..=(MAX_MCP_STDIO_CHILDREN as u32) {
            map.insert(fake_pid, Arc::clone(&keeper));
        }
    }
    let cap_err = spawn_mcp_stdio_process_with_registry(&state, &registry_path, opts.clone())
        .await
        .unwrap_err();
    assert!(cap_err.contains("活跃子进程数量已达上限"));

    state.children.lock().await.clear();
    terminate_child_process(&keeper).await.unwrap();

    // 正常启动带 env 空白键裁剪与 cwd=None 的已登记命令
    let spawned_pid = spawn_mcp_stdio_process_with_registry(&state, &registry_path, opts.clone())
        .await
        .expect("spawn registered script");
    let removed = state.children.lock().await.remove(&spawned_pid);
    if let Some(h) = removed {
        let _ = terminate_child_process(&h).await;
    }
}

#[tokio::test]
async fn stdio_jsonrpc_id_extraction_and_request_cancel_lifecycle() {
    assert_eq!(
        extract_stdio_jsonrpc_id(r#"{"jsonrpc":"2.0","id":42,"result":{"ok":true}}"#).as_deref(),
        Some("n:42")
    );
    assert_eq!(
        extract_stdio_jsonrpc_id(r#"{"jsonrpc":"2.0","id":"req-9","result":{}}"#).as_deref(),
        Some("s:req-9")
    );
    assert_eq!(
        extract_stdio_jsonrpc_id(r#"{"jsonrpc":"2.0","id":"1","error":{"code":-32601}}"#)
            .as_deref(),
        Some("s:1")
    );
    assert_eq!(
        extract_stdio_jsonrpc_id(r#"{"jsonrpc":"2.0","id":1,"result":{"v":1}}"#).as_deref(),
        Some("n:1")
    );
    assert_eq!(
        extract_stdio_jsonrpc_id(r#"{"jsonrpc":"2.0","id":" 1 ","result":{}}"#).as_deref(),
        Some("s: 1 ")
    );
    // 服务端发起的 JSON-RPC 请求（同时带 id 与 method）绝不得命中客户端 waiter。
    assert_eq!(
        extract_stdio_jsonrpc_id(r#"{"jsonrpc":"2.0","id":1,"method":"ping"}"#),
        None
    );
    assert_eq!(
        extract_stdio_jsonrpc_id(r#"{"jsonrpc":"2.0","id":1,"method":"roots/list"}"#),
        None
    );
    assert_eq!(
        extract_stdio_jsonrpc_id(
            r#"{"jsonrpc":"2.0","id":1,"method":"sampling/createMessage","result":{}}"#
        ),
        None
    );
    assert_eq!(
        extract_stdio_jsonrpc_id(r#"{"jsonrpc":"2.0","id":null,"method":"notify"}"#),
        None
    );
    assert_eq!(
        extract_stdio_jsonrpc_id(r#"{"jsonrpc":"2.0","method":"notifications/progress"}"#),
        None
    );
    assert_eq!(
        extract_stdio_jsonrpc_id(r#"{"jsonrpc":"2.0","id":1}"#),
        None
    );

    let state = Arc::new(McpStdioState::default());
    let (pid, handle) = spawn_handle("ping -n 6 127.0.0.1 >NUL", "sleep 5", false);
    state.children.lock().await.insert(pid, Arc::clone(&handle));

    // 载荷 id 与 request_id 不一致、跨类型或缺失时必须 fail-closed 拒绝。
    let mismatch = request_mcp_stdio_payload(
        &state,
        pid,
        "99",
        r#"{"jsonrpc":"2.0","id":42,"method":"tools/list"}"#,
        Some(1_000),
    )
    .await
    .expect_err("mismatched id must fail");
    assert!(mismatch.contains("不一致"), "{mismatch}");

    let cross_type = request_mcp_stdio_payload(
        &state,
        pid,
        "s:42",
        r#"{"jsonrpc":"2.0","id":42,"method":"tools/list"}"#,
        Some(1_000),
    )
    .await
    .expect_err("typed string id must not match numeric payload id");
    assert!(cross_type.contains("不一致"), "{cross_type}");

    let state_req = Arc::clone(&state);
    let req_task = tokio::spawn(async move {
        request_mcp_stdio_payload(
            &state_req,
            pid,
            "42",
            r#"{"jsonrpc":"2.0","id":42,"method":"tools/list"}"#,
            Some(5_000),
        )
        .await
    });

    for _ in 0..200 {
        if handle
            .pending
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .waiters
            .contains_key("n:42")
        {
            break;
        }
        tokio::time::sleep(Duration::from_millis(5)).await;
    }

    // 同 key 重复在途请求必须 fail-closed 拒绝，绝不覆盖既有 waiter。
    let dup_err = request_mcp_stdio_payload(
        &state,
        pid,
        "42",
        r#"{"jsonrpc":"2.0","id":42,"method":"tools/list"}"#,
        Some(1_000),
    )
    .await
    .expect_err("duplicate in-flight request_id must fail");
    assert!(dup_err.contains("重复的在途 request_id"), "{dup_err}");

    // 字符串 "42" 与数值 42 共存时分属 s:42 与 n:42，互不碰撞。
    let state_str = Arc::clone(&state);
    let str_task = tokio::spawn(async move {
        request_mcp_stdio_payload(
            &state_str,
            pid,
            "s:42",
            r#"{"jsonrpc":"2.0","id":"42","method":"tools/list"}"#,
            Some(5_000),
        )
        .await
    });
    for _ in 0..200 {
        if handle
            .pending
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .waiters
            .contains_key("s:42")
        {
            break;
        }
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    // 两者同时在途时，显式带前缀取消互不干扰。
    assert!(cancel_mcp_stdio_request(&state, pid, "s:42").await.unwrap());
    let str_err = str_task.await.unwrap().expect_err("cancelled s:42 fails");
    assert!(str_err.contains("已取消"), "{str_err}");

    assert!(cancel_mcp_stdio_request(&state, pid, "42").await.unwrap());
    assert!(!cancel_mcp_stdio_request(&state, pid, "42").await.unwrap());

    let err = req_task
        .await
        .unwrap()
        .expect_err("cancelled request fails");
    assert!(err.contains("已取消"), "{err}");

    state.children.lock().await.remove(&pid);
    terminate_child_process(&handle).await.unwrap();
}

#[tokio::test]
async fn stdio_server_initiated_request_with_colliding_id_routes_to_legacy_not_waiter() {
    // 将 3 条 JSON-RPC 行写入临时文件（免除 shell 引号转义差异），预注册 waiter 后再启动读泵，杜绝竞态。
    let payload_path = std::env::temp_dir().join(format!(
        "nb-stdio-rev005-{}-{}.jsonl",
        std::process::id(),
        uuid::Uuid::new_v4().simple()
    ));
    let fixture = concat!(
        "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"ping\"}\n",
        "{\"jsonrpc\":\"2.0\",\"id\":\"1\",\"result\":{\"kind\":\"string\"}}\n",
        "{\"jsonrpc\":\"2.0\",\"id\":1,\"result\":{\"kind\":\"number\"}}\n"
    );
    std::fs::write(&payload_path, fixture).unwrap();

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
    let mut child = cmd.spawn().expect("spawn fixture reader");
    let stdout = child.stdout.take().expect("stdout");
    let stderr = Arc::new(spawn_stderr_capture(child.stderr.take().expect("stderr")));

    let pending = Arc::new(std::sync::Mutex::new(PendingStdioState::default()));
    let (tx_num, rx_num) = oneshot::channel();
    let (tx_str, rx_str) = oneshot::channel();
    {
        let mut guard = pending.lock().unwrap_or_else(|e| e.into_inner());
        guard.waiters.insert("n:1".to_string(), (1, tx_num));
        guard.waiters.insert("s:1".to_string(), (2, tx_str));
    }
    let (legacy_tx, mut legacy_rx) = mpsc::channel(MCP_STDIO_LEGACY_CHANNEL_CAPACITY);
    let (notif_tx, mut notif_rx) = mpsc::unbounded_channel();
    let pump_abort = spawn_stdout_reader_pump(
        42,
        stdout,
        Arc::clone(&pending),
        legacy_tx,
        Arc::clone(&stderr),
        None,
        Some(notif_tx),
    );

    let num_resp = tokio::time::timeout(Duration::from_secs(3), rx_num)
        .await
        .expect("n:1 response arrived")
        .expect("n:1 channel open")
        .expect("n:1 response ok");
    let str_resp = tokio::time::timeout(Duration::from_secs(3), rx_str)
        .await
        .expect("s:1 response arrived")
        .expect("s:1 channel open")
        .expect("s:1 response ok");
    assert!(
        num_resp.contains(r#""kind":"number""#),
        "数值 waiter n:1 必须收到数值响应而非服务端 ping: {num_resp}"
    );
    assert!(
        str_resp.contains(r#""kind":"string""#),
        "字符串 waiter s:1 必须收到字符串响应: {str_resp}"
    );

    let legacy_msg = tokio::time::timeout(Duration::from_secs(3), legacy_rx.recv())
        .await
        .expect("legacy message arrived")
        .expect("legacy stream open")
        .expect("legacy message ok");
    assert!(
        legacy_msg.contains(r#""method":"ping""#),
        "服务端主动发起的同 id 请求必须落入 legacy 通道: {legacy_msg}"
    );
    let notif_msg = tokio::time::timeout(Duration::from_secs(3), notif_rx.recv())
        .await
        .expect("notification sink arrived")
        .expect("notification sink open");
    assert!(
        notif_msg.contains(r#""method":"ping""#),
        "无匹配响应帧必须同步广播至实时通知通道: {notif_msg}"
    );

    pump_abort.abort();
    let _ = child.wait().await;
    let _ = std::fs::remove_file(&payload_path);
}

#[tokio::test]
async fn stdio_pipelined_dispatches_tools_list_changed_notification_without_id() {
    let payload_path = std::env::temp_dir().join(format!(
        "nb-stdio-p16-notif-{}-{}.jsonl",
        std::process::id(),
        uuid::Uuid::new_v4().simple()
    ));
    let fixture = concat!(
        "{\"jsonrpc\":\"2.0\",\"method\":\"notifications/tools/list_changed\"}\n",
        "{\"jsonrpc\":\"2.0\",\"id\":7,\"result\":{\"tools\":[]}}\n"
    );
    std::fs::write(&payload_path, fixture).unwrap();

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
    let mut child = cmd.spawn().expect("spawn fixture reader");
    let stdout = child.stdout.take().expect("stdout");
    let stderr = Arc::new(spawn_stderr_capture(child.stderr.take().expect("stderr")));

    let pending = Arc::new(std::sync::Mutex::new(PendingStdioState::default()));
    let (tx_req, rx_req) = oneshot::channel();
    {
        let mut guard = pending.lock().unwrap_or_else(|e| e.into_inner());
        guard.waiters.insert("n:7".to_string(), (1, tx_req));
    }
    let (legacy_tx, _legacy_rx) = mpsc::channel(MCP_STDIO_LEGACY_CHANNEL_CAPACITY);
    let (notif_tx, mut notif_rx) = mpsc::unbounded_channel();
    let pump_abort = spawn_stdout_reader_pump(
        99,
        stdout,
        Arc::clone(&pending),
        legacy_tx,
        Arc::clone(&stderr),
        None,
        Some(notif_tx),
    );

    let resp = tokio::time::timeout(Duration::from_secs(3), rx_req)
        .await
        .expect("pipelined response arrived")
        .expect("channel open")
        .expect("response ok");
    assert!(
        resp.contains(r#""tools":[]"#),
        "unexpected response: {resp}"
    );

    let notif = tokio::time::timeout(Duration::from_secs(3), notif_rx.recv())
        .await
        .expect("list_changed notification arrived")
        .expect("sink open");
    assert!(
        notif.contains("notifications/tools/list_changed"),
        "pipelined mode must emit notifications/tools/list_changed: {notif}"
    );

    pump_abort.abort();
    let _ = child.wait().await;
    let _ = std::fs::remove_file(&payload_path);
}

#[tokio::test]
async fn wave3b_stdio_payload_and_cancel_error_paths() {
    let state = McpStdioState::default();

    let err_write = write_mcp_stdio_payload(&state, 999_999, "{}\n")
        .await
        .expect_err("missing pid write");
    assert!(err_write.contains("未找到进程 999999"), "{err_write}");

    let err_empty_id = request_mcp_stdio_payload(&state, 999_999, "", "{}\n", Some(100))
        .await
        .expect_err("empty request_id");
    assert!(err_empty_id.contains("request_id"), "{err_empty_id}");

    let err_missing_id = request_mcp_stdio_payload(
        &state,
        999_999,
        "1",
        r#"{"jsonrpc":"2.0","method":"ping"}"#,
        Some(100),
    )
    .await
    .expect_err("missing jsonrpc id");
    assert!(err_missing_id.contains("JSON-RPC id"), "{err_missing_id}");

    let err_mismatch = request_mcp_stdio_payload(
        &state,
        999_999,
        "2",
        r#"{"jsonrpc":"2.0","id":1,"method":"ping"}"#,
        Some(100),
    )
    .await
    .expect_err("mismatched jsonrpc id");
    assert!(err_mismatch.contains("不一致"), "{err_mismatch}");

    let err_missing_pid = request_mcp_stdio_payload(
        &state,
        999_999,
        "1",
        r#"{"jsonrpc":"2.0","id":1,"method":"ping"}"#,
        Some(100),
    )
    .await
    .expect_err("missing pid request");
    assert!(
        err_missing_pid.contains("未找到进程 999999"),
        "{err_missing_pid}"
    );

    assert!(!cancel_mcp_stdio_request(&state, 999_999, "")
        .await
        .expect("empty cancel ok"));
    assert!(!cancel_mcp_stdio_request(&state, 999_999, "1")
        .await
        .expect("missing pid cancel ok"));

    // PendingStdioWaiterGuard drop removes matching token waiter
    let pending = Arc::new(std::sync::Mutex::new(PendingStdioState::default()));
    {
        let (tx, _rx) = oneshot::channel();
        pending
            .lock()
            .unwrap()
            .waiters
            .insert("n:42".to_string(), (7, tx));
        let _guard = PendingStdioWaiterGuard {
            pending: Arc::clone(&pending),
            request_id: Some("n:42".to_string()),
            token: 7,
        };
    }
    assert!(!pending.lock().unwrap().waiters.contains_key("n:42"));

    // stop_sync on empty state is a safe no-op
    state.stop_sync();
}

#[test]
fn w3c_mcp_stdio_read_ipc_killed_cancelled_err_and_eof_branches() {
    use crate::tauri_test_harness::{build_mock_app, global_test_serial, invoke_ipc_json};
    use tauri::Manager;

    struct ResetLockOnDrop;
    impl Drop for ResetLockOnDrop {
        fn drop(&mut self) {
            crate::app_lock::__set_unlocked_for_test(false);
        }
    }

    let _serial = global_test_serial();
    let _reset = ResetLockOnDrop;
    crate::app_lock::__set_unlocked_for_test(true);

    let state = McpStdioState::default();
    let (_app, win) = build_mock_app(|b| {
        b.manage(McpStdioState::default())
            .invoke_handler(tauri::generate_handler![
                mcp_stdio_read,
                mcp_stdio_cancel_read,
                mcp_stdio_kill,
            ])
    });
    let app_state = win.state::<McpStdioState>();

    // 1) killed flag already true -> Ok(None)
    let (p_kill, h_kill) = tauri::async_runtime::block_on(async {
        let (p, h) = spawn_handle("ping -n 6 127.0.0.1 >NUL", "sleep 5", false);
        h.killed.store(true, Ordering::SeqCst);
        app_state.children.lock().await.insert(p, Arc::clone(&h));
        (p, h)
    });
    let res_killed = invoke_ipc_json(
        &win,
        "mcp_stdio_read",
        serde_json::json!({ "pid": p_kill, "timeoutMs": 500 }),
    )
    .expect("killed read returns null");
    assert!(res_killed.is_null());
    tauri::async_runtime::block_on(async {
        app_state.children.lock().await.remove(&p_kill);
        let _ = terminate_child_process(&h_kill).await;
    });

    // 2) EOF with closed_error populated -> Err(closed_error)
    let h_closed = tauri::async_runtime::block_on(async {
        let (p, h) = spawn_handle("exit 0", "exit 0", false);
        h.reader_abort.abort();
        lock_recover(&h.pending).closed_error = Some("w3c-closed-marker".to_string());
        let (dead_tx, dead_rx) = mpsc::channel(1);
        drop(dead_tx);
        *h.legacy_rx.lock().await = dead_rx;
        app_state.children.lock().await.insert(p, Arc::clone(&h));
        (p, h)
    });
    let closed_err = invoke_ipc_json(
        &win,
        "mcp_stdio_read",
        serde_json::json!({ "pid": h_closed.0, "timeoutMs": 500 }),
    )
    .expect_err("eof with closed_error must fail");
    assert!(
        closed_err.to_string().contains("w3c-closed-marker"),
        "{closed_err}"
    );
    tauri::async_runtime::block_on(async {
        let _ = terminate_child_process(&h_closed.1).await;
    });

    // 3) Ok(Some(Err(...))) pushed on legacy channel -> Err(msg)
    let h_err = tauri::async_runtime::block_on(async {
        let (p, h) = spawn_handle("ping -n 6 127.0.0.1 >NUL", "sleep 5", false);
        h.reader_abort.abort();
        let (err_tx, err_rx) = mpsc::channel(2);
        err_tx
            .try_send(Err("w3c-stream-err".to_string()))
            .expect("send err");
        *h.legacy_rx.lock().await = err_rx;
        app_state.children.lock().await.insert(p, Arc::clone(&h));
        (p, h)
    });
    let stream_err = invoke_ipc_json(
        &win,
        "mcp_stdio_read",
        serde_json::json!({ "pid": h_err.0, "timeoutMs": 500 }),
    )
    .expect_err("legacy err line must fail");
    assert!(
        stream_err.to_string().contains("w3c-stream-err"),
        "{stream_err}"
    );
    tauri::async_runtime::block_on(async {
        app_state.children.lock().await.remove(&h_err.0);
        let _ = terminate_child_process(&h_err.1).await;
    });

    // 4) EOF with closed_error = None returns formatted stderr error
    let h_eof = tauri::async_runtime::block_on(async {
        let (p, h) = spawn_handle("exit 0", "exit 0", false);
        h.reader_abort.abort();
        let (tx_k, rx_k) = mpsc::channel(1);
        drop(tx_k);
        *h.legacy_rx.lock().await = rx_k;
        app_state.children.lock().await.insert(p, Arc::clone(&h));
        (p, h)
    });
    let res_eof_none = invoke_ipc_json(
        &win,
        "mcp_stdio_read",
        serde_json::json!({ "pid": h_eof.0, "timeoutMs": 500 }),
    );
    assert!(res_eof_none.is_err());
    tauri::async_runtime::block_on(async {
        let _ = terminate_child_process(&h_eof.1).await;
    });

    // 5) mcp_stdio_cancel_read missing pid -> Ok(false)
    let cancel_missing = invoke_ipc_json(
        &win,
        "mcp_stdio_cancel_read",
        serde_json::json!({ "pid": 999_888 }),
    )
    .expect("cancel missing ok");
    assert_eq!(cancel_missing, serde_json::json!(false));

    // 6) mcp_stdio_kill unknown pid -> Ok(())
    invoke_ipc_json(
        &win,
        "mcp_stdio_kill",
        serde_json::json!({ "pid": 999_888 }),
    )
    .expect("kill missing ok");

    // 7) stop_sync drains pending waiter with error message
    tauri::async_runtime::block_on(async {
        let (p_wait, h_wait) = spawn_handle("ping -n 6 127.0.0.1 >NUL", "sleep 5", true);
        let (wtx, wrx) = oneshot::channel();
        lock_recover(&h_wait.pending)
            .waiters
            .insert("n:55".to_string(), (1, wtx));
        state.children.lock().await.insert(p_wait, h_wait);
        state.stop_sync();
        let waiter_err = wrx
            .await
            .expect("waiter channel")
            .expect_err("waiter failed");
        assert!(waiter_err.contains("进程已终止"), "{waiter_err}");
    });
}

#[tokio::test]
async fn w3c_stdout_reader_pump_emits_app_notification_callback() {
    let payload_path = std::env::temp_dir().join(format!(
        "nb-stdio-w3c-emit-{}-{}.jsonl",
        std::process::id(),
        uuid::Uuid::new_v4().simple()
    ));
    std::fs::write(
        &payload_path,
        "{\"jsonrpc\":\"2.0\",\"method\":\"notifications/ping\"}\n",
    )
    .unwrap();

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
    let (legacy_tx, _legacy_rx) = mpsc::channel(MCP_STDIO_LEGACY_CHANNEL_CAPACITY);
    let emitted = Arc::new(std::sync::Mutex::new(
        Vec::<(String, serde_json::Value)>::new(),
    ));
    let emitted_cb = Arc::clone(&emitted);
    let emitter: StdioEventEmitter = Arc::new(move |evt, payload| {
        emitted_cb.lock().unwrap().push((evt.to_string(), payload));
    });
    let pump =
        spawn_stdout_reader_pump(77, stdout, pending, legacy_tx, stderr, Some(emitter), None);
    let deadline = tokio::time::Instant::now() + Duration::from_secs(2);
    let captured = loop {
        let snap = emitted.lock().unwrap().clone();
        if snap
            .iter()
            .any(|(evt, p)| evt == MCP_STDIO_NOTIFICATION_EVENT && p["pid"] == 77)
            || tokio::time::Instant::now() >= deadline
        {
            break snap;
        }
        tokio::time::sleep(Duration::from_millis(15)).await;
    };
    assert!(
        captured
            .iter()
            .any(|(evt, p)| evt == MCP_STDIO_NOTIFICATION_EVENT && p["pid"] == 77),
        "expected notification emitter event, got {captured:?}"
    );
    pump.abort();
    let _ = child.wait().await;
    let _ = std::fs::remove_file(&payload_path);
}
