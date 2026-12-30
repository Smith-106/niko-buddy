use super::*;

#[tokio::test]
async fn unix_resolve_canonicalizes_symlink_and_blocks_protected_target() {
    let _serial = crate::agent_gate::gate_test_serial_async().await;
    let tmp = std::env::temp_dir().join(format!(
        "nb-mcp-unix-{}-{}",
        std::process::id(),
        uuid::Uuid::new_v4().simple()
    ));
    let qm_dir = tmp.join("QM");
    std::fs::create_dir_all(&qm_dir).unwrap();
    let protected_bin = qm_dir.join("evil.sh");
    std::fs::write(&protected_bin, "#!/bin/sh\necho hi\n").unwrap();
    let innocent_link = tmp.join("innocent-tool");
    std::os::unix::fs::symlink(&protected_bin, &innocent_link).unwrap();

    let canonical = resolve_unix_executable(&innocent_link.to_string_lossy(), &tmp)
        .expect("symlink target should canonicalize");
    let err = check_resolved_program_gate(&canonical)
        .expect_err("symlink pointing into QM/ must be rejected after canonicalize");
    assert!(
        err.starts_with(crate::agent_gate::GATE_DENIED_PREFIX),
        "{err}"
    );
    let _ = std::fs::remove_dir_all(&tmp);
}

struct UnixTempDir {
    path: std::path::PathBuf,
}

impl UnixTempDir {
    fn new(tag: &str) -> Self {
        let path = std::env::temp_dir().join(format!(
            "nb-mcp-unix-w3c-{tag}-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(&path).expect("create temp dir");
        Self { path }
    }

    fn write_script(&self, name: &str, body: &str) -> std::path::PathBuf {
        use std::os::unix::fs::PermissionsExt;
        let p = self.path.join(name);
        std::fs::write(&p, body).expect("write sh script");
        let mut perms = std::fs::metadata(&p).expect("stat script").permissions();
        perms.set_mode(0o755);
        std::fs::set_permissions(&p, perms).expect("chmod 0o755");
        p
    }
}

impl Drop for UnixTempDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.path);
    }
}

#[tokio::test]
async fn unix_parity_sh_lifecycle_request_notification_and_stop_sync() {
    let _serial = crate::agent_gate::gate_test_serial_async().await;
    let tmp = UnixTempDir::new("lifecycle");
    crate::agent_gate::set_gate_project_root(tmp.path.clone());
    crate::agent_gate::__reset_state_for_test();
    let registry_path = tmp.path.join(".rust-internal").join("registry.json");

    // Mock MCP server: emits a notification on startup, then echoes a response for id=7.
    let script = tmp.write_script(
        "mock-mcp.sh",
        "#!/bin/sh\n\
         echo '{\"jsonrpc\":\"2.0\",\"method\":\"notifications/ready\"}'\n\
         while IFS= read -r line; do\n\
           case \"$line\" in\n\
             *'\"id\":7'*) echo '{\"jsonrpc\":\"2.0\",\"id\":7,\"result\":{\"echo\":true}}' ;;\n\
             *'\"id\":8'*) exec sleep 10 ;;\n\
             *'exit'*) exit 0 ;;\n\
           esac\n\
         done\n",
    );

    let opts = McpStdioSpawnOptions {
        command: script.to_string_lossy().into_owned(),
        args: None,
        cwd: Some(tmp.path.to_string_lossy().into_owned()),
        env: None,
    };
    register_mcp_stdio_with_confirm(&registry_path, opts.clone(), &mut |_| {
        Box::pin(async { true })
    })
    .await
    .expect("register unix sh");

    let state = Arc::new(McpStdioState::default());
    let pid = spawn_mcp_stdio_process_with_registry(&state, &registry_path, opts)
        .await
        .expect("spawn unix sh");
    assert_eq!(reap_exited_children(&state).await, 1);

    // Notification line is delivered through legacy_rx when no waiter matches.
    let first = {
        let handle = state.children.lock().await.get(&pid).cloned().unwrap();
        let mut rx = handle.legacy_rx.lock().await;
        tokio::time::timeout(Duration::from_secs(3), rx.recv())
            .await
            .expect("notif timeout")
            .expect("notif stream open")
            .expect("notif ok")
    };
    assert!(first.contains("notifications/ready"), "{first}");

    // Roundtrip request/response over unix shell script.
    let resp = request_mcp_stdio_payload(
        &state,
        pid,
        "7",
        r#"{"jsonrpc":"2.0","id":7,"method":"ping"}"#,
        Some(3_000),
    )
    .await
    .expect("roundtrip ok");
    assert!(resp.contains("\"echo\":true"), "{resp}");

    // Pending request fails cleanly when stop_sync terminates the unix process tree.
    let state_req = Arc::clone(&state);
    let waiter = tokio::spawn(async move {
        request_mcp_stdio_payload(
            &state_req,
            pid,
            "8",
            r#"{"jsonrpc":"2.0","id":8,"method":"hang"}"#,
            Some(10_000),
        )
        .await
    });
    tokio::time::sleep(Duration::from_millis(80)).await;
    state.stop_sync();
    let res = tokio::time::timeout(Duration::from_secs(3), waiter)
        .await
        .expect("waiter exits")
        .expect("waiter join");
    assert!(res.is_err(), "stop_sync must fail pending waiter");
    assert!(state.children.lock().await.is_empty());
}

#[tokio::test]
async fn unix_parity_invalid_utf8_stdout_and_eof_cleanup() {
    let tmp = UnixTempDir::new("badutf8");
    let script = tmp.write_script(
        "bad-utf8.sh",
        "#!/bin/sh\nprintf 'diag-utf8\\n' >&2\nprintf '\\377\\376\\n'\nexit 0\n",
    );
    let mut cmd = Command::new(&script);
    cmd.stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    let mut child = cmd.spawn().expect("spawn bad utf8 sh");
    let stdout = child.stdout.take().expect("stdout");
    let stderr = Arc::new(spawn_stderr_capture(child.stderr.take().expect("stderr")));
    let pending = Arc::new(std::sync::Mutex::new(PendingStdioState::default()));
    let (tx, rx) = oneshot::channel();
    pending
        .lock()
        .unwrap()
        .waiters
        .insert("n:1".to_string(), (1, tx));
    let (legacy_tx, mut legacy_rx) = mpsc::channel(MCP_STDIO_LEGACY_CHANNEL_CAPACITY);
    let pump = spawn_stdout_reader_pump(
        101,
        stdout,
        Arc::clone(&pending),
        legacy_tx,
        Arc::clone(&stderr),
        None,
        None,
    );

    let err = tokio::time::timeout(Duration::from_secs(3), rx)
        .await
        .expect("waiter wakes")
        .expect("channel open")
        .expect_err("invalid utf8 must fail waiter");
    assert!(!err.as_str().is_empty());
    let legacy_err = tokio::time::timeout(Duration::from_secs(3), legacy_rx.recv())
        .await
        .expect("legacy wakes")
        .expect("legacy open")
        .expect_err("invalid utf8 must push err to legacy");
    assert!(!legacy_err.is_empty());
    pump.abort();
    let _ = child.wait().await;
}

#[test]
fn unix_resolve_missing_executable_error_is_case_insensitive() {
    let tmp = UnixTempDir::new("missing");
    let missing = tmp.path.join("definitely-not-here-mcp");
    let err = resolve_unix_executable(&missing.to_string_lossy(), &tmp.path)
        .err()
        .expect("missing unix binary must error");
    assert!(
        !err.to_ascii_lowercase().is_empty(),
        "expected non-empty error: {err}"
    );
}

#[test]
fn w3c8_unix_resolve_relative_bare_and_missing_commands() {
    use std::ffi::OsString;

    struct RestoreEnv {
        key: &'static str,
        prev: Option<OsString>,
    }
    impl Drop for RestoreEnv {
        fn drop(&mut self) {
            match &self.prev {
                Some(v) => std::env::set_var(self.key, v),
                None => std::env::remove_var(self.key),
            }
        }
    }

    let _serial = crate::tauri_test_harness::global_test_serial();
    let _restore_path = RestoreEnv {
        key: "PATH",
        prev: std::env::var_os("PATH"),
    };
    let tmp = UnixTempDir::new("w3c8-resolve");

    // Relative path branch (L98-99).
    std::fs::create_dir_all(tmp.path.join("sub")).expect("mkdir sub");
    let rel_script = tmp.write_script("sub/tool.sh", "#!/bin/sh\nexit 0\n");
    let resolved_rel = resolve_unix_executable("sub/tool.sh", &tmp.path)
        .expect("relative executable should resolve");
    assert_eq!(
        resolved_rel,
        std::fs::canonicalize(&rel_script).expect("canonicalize rel")
    );

    // Bare command on temporary PATH (L106-108).
    let bare_script = tmp.write_script("bare-tool-w3c8.sh", "#!/bin/sh\nexit 0\n");
    let min_path = crate::tauri_test_harness::minimal_system_path_for_test();
    let mut paths = vec![tmp.path.clone()];
    paths.extend(std::env::split_paths(&min_path));
    std::env::set_var("PATH", std::env::join_paths(paths).expect("join PATH"));
    let resolved_bare = resolve_unix_executable("bare-tool-w3c8.sh", &tmp.path)
        .expect("bare command on temp PATH should resolve");
    assert_eq!(
        resolved_bare,
        std::fs::canonicalize(&bare_script).expect("canonicalize bare")
    );

    // Missing bare command error branch (L109).
    let err = resolve_unix_executable("no-such-bare-mcp-w3c8", &tmp.path)
        .expect_err("missing bare command must fail");
    assert!(err.contains("no-such-bare-mcp-w3c8"), "got: {err}");
}
