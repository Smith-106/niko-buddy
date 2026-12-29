// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use super::*;

#[tokio::test]
async fn w3c5_cursor_proxy_ensure_restarts_live_but_unhealthy_child() {
    let _port_guard = super::tests::TEST_PORT_LOCK.lock().await;
    let state = CursorProxyState::default();

    #[cfg(windows)]
    let mut cmd = {
        let mut c = Command::new("cmd");
        c.args(["/C", "ping", "-n", "6", "127.0.0.1", ">nul"]);
        c
    };
    #[cfg(not(windows))]
    let mut cmd = {
        let mut c = Command::new("/bin/sh");
        c.args(["-c", "sleep 5"]);
        c
    };
    cmd.kill_on_drop(true);
    let child = cmd.spawn().expect("spawn live child");

    // Pick a closed port so ping_health returns false while child is still alive.
    let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("bind ephemeral");
    let closed_port = listener.local_addr().expect("local_addr").port();
    drop(listener);

    {
        let mut guard = state.managed.lock().await;
        guard.child = Some(child);
        guard.base_url = Some(base_url_for_port(closed_port));
    }

    let err = match cursor_proxy_ensure_with(
        &state,
        Some(false),
        |_port| async move { Err("simulated restart spawn err".to_string()) },
        Duration::from_millis(200),
        Duration::from_millis(20),
    )
    .await
    {
        Ok(_) => panic!("unhealthy live child must fall through to restart"),
        Err(e) => e,
    };
    assert!(err.contains("simulated restart spawn err"), "got: {err}");
    state.stop_sync();
}

#[cfg(unix)]
#[tokio::test]
async fn w3c5_unix_detect_and_spawn_proxy_process_missing_launcher() {
    use std::ffi::OsString;
    use std::os::unix::fs::PermissionsExt;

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

    let _serial = crate::tauri_test_harness::global_test_serial_async().await;
    let dir = std::env::temp_dir().join(format!(
        "nb-cursor-w3c5-{}-{}",
        std::process::id(),
        uuid::Uuid::new_v4().simple()
    ));
    std::fs::create_dir_all(&dir).expect("mkdir");

    let noexec = dir.join("agent-noexec");
    std::fs::write(&noexec, "#!/bin/sh\necho agent-1.0\n").expect("write noexec");
    std::fs::set_permissions(&noexec, std::fs::Permissions::from_mode(0o644)).expect("chmod 644");
    let bad = do_cursor_cli_detect_from(Ok(noexec), Duration::from_secs(2)).await;
    assert!(!bad.installed);
    assert!(bad
        .error
        .unwrap_or_default()
        .contains("Failed to spawn `agent`"));

    let exec_ok = dir.join("agent-ok");
    std::fs::write(&exec_ok, "#!/bin/sh\necho agent-w3c5-1.0\n").expect("write exec");
    std::fs::set_permissions(&exec_ok, std::fs::Permissions::from_mode(0o755)).expect("chmod 755");
    let ok = do_cursor_cli_detect_from(Ok(exec_ok), Duration::from_secs(2)).await;
    assert!(ok.installed);
    assert_eq!(ok.version.as_deref(), Some("agent-w3c5-1.0"));

    // Clear PATH so spawn_proxy_process fails cleanly at find_proxy_launcher().
    let _r_path = RestoreEnv {
        key: "PATH",
        prev: std::env::var_os("PATH"),
    };
    let _r_home = RestoreEnv {
        key: "HOME",
        prev: std::env::var_os("HOME"),
    };
    std::env::set_var(
        "PATH",
        crate::tauri_test_harness::minimal_system_path_for_test(),
    );
    std::env::set_var("HOME", &dir);
    let _ = spawn_proxy_process(18777).await;

    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn w3c6_http_get_status_refused_and_drop_peer_and_live_no_base_url() {
    // 1) Closed ephemeral port hits L305 ("health check connect failed").
    let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("bind ephemeral");
    let closed_port = listener.local_addr().expect("local_addr").port();
    drop(listener);
    let conn_err = http_get_status(&base_url_for_port(closed_port), "/health")
        .await
        .expect_err("closed port must fail connect");
    assert!(
        conn_err.contains("health check connect failed")
            || conn_err.contains("health check timed out"),
        "got: {conn_err}"
    );

    // 2) Loopback peer that accepts and immediately closes triggers empty/unexpected response path.
    let drop_listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind drop listener");
    let drop_port = drop_listener.local_addr().expect("drop addr").port();
    let accept_task = tokio::spawn(async move {
        if let Ok((stream, _)) = drop_listener.accept().await {
            drop(stream);
        }
    });
    let drop_err = http_get_status(&base_url_for_port(drop_port), "/health")
        .await
        .expect_err("dropped peer must fail health check");
    assert!(!drop_err.is_empty());
    let _ = accept_task.await;

    // 3) Live child with base_url = None hits L811 fallthrough to restart in cursor_proxy_ensure_with.
    let state = CursorProxyState::default();
    #[cfg(windows)]
    let mut cmd = {
        let mut c = Command::new("cmd");
        c.args(["/C", "ping", "-n", "6", "127.0.0.1", ">nul"]);
        c
    };
    #[cfg(not(windows))]
    let mut cmd = {
        let mut c = Command::new("/bin/sh");
        c.args(["-c", "sleep 5"]);
        c
    };
    cmd.kill_on_drop(true);
    let child = cmd.spawn().expect("spawn live child");
    {
        let mut guard = state.managed.lock().await;
        guard.child = Some(child);
        guard.base_url = None;
    }
    let _port_guard = super::tests::TEST_PORT_LOCK.lock().await;
    let err = match cursor_proxy_ensure_with(
        &state,
        Some(false),
        |_port| async move { Err("w3c6 restart err".to_string()) },
        Duration::from_millis(100),
        Duration::from_millis(20),
    )
    .await
    {
        Ok(_) => panic!("missing base_url must fall through to restart"),
        Err(e) => e,
    };
    assert!(err.contains("w3c6 restart err"), "got: {err}");
    state.stop_sync();
}

#[cfg(unix)]
#[tokio::test]
async fn w3c6_unix_spawn_proxy_process_with_launcher_direct() {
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

    let _serial = crate::tauri_test_harness::global_test_serial_async().await;
    let _r_shell = RestoreEnv {
        key: "SHELL",
        prev: std::env::var_os("SHELL"),
    };
    std::env::set_var("SHELL", "/bin/sh");

    let dir = std::env::temp_dir().join(format!(
        "nb-cursor-w3c6-launch-{}-{}",
        std::process::id(),
        uuid::Uuid::new_v4().simple()
    ));
    std::fs::create_dir_all(&dir).expect("mkdir");
    let auth = CursorAuthEnvValues {
        api_key: Some("dummy-key-w3c6".to_string()),
        store: "file".to_string(),
        auth_token: Some("dummy-tok-w3c6".to_string()),
    };
    if let Ok(mut child) = spawn_proxy_process_with_launcher(
        std::path::PathBuf::from("/bin/sh"),
        vec!["-c".to_string(), "exit 0".to_string()],
        18778,
        dir.clone(),
        auth,
        Some(
            crate::tauri_test_harness::minimal_system_path_for_test()
                .to_string_lossy()
                .into_owned(),
        ),
    )
    .await
    {
        let _ = tokio::time::timeout(Duration::from_secs(2), child.wait()).await;
    }
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn w3c7_cursor_detect_variants_http_status_and_busy_port_fallback() {
    // 1) Missing binary detect result.
    let missing =
        do_cursor_cli_detect_from(Err("missing agent".to_string()), Duration::from_secs(1)).await;
    assert!(!missing.installed);
    assert_eq!(missing.error.as_deref(), Some("missing agent"));

    // 2) allocate_proxy_port falls back to an ephemeral port when PREFERRED_PROXY_PORT is occupied.
    {
        let _port_guard = super::tests::TEST_PORT_LOCK.lock().await;
        if let Ok(blocker) = std::net::TcpListener::bind(("127.0.0.1", PREFERRED_PROXY_PORT)) {
            let fallback = allocate_proxy_port().expect("fallback ephemeral port");
            assert_ne!(fallback, PREFERRED_PROXY_PORT);
            drop(blocker);
        }
    }

    // 3) http_get_status: path without leading slash + valid 200 OK, and malformed response line.
    let ok_listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind ok listener");
    let ok_port = ok_listener.local_addr().unwrap().port();
    let ok_srv = tokio::spawn(async move {
        if let Ok((mut s, _)) = ok_listener.accept().await {
            let mut req_buf = [0u8; 512];
            let _ = s.read(&mut req_buf).await;
            let _ = s
                .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 0\r\n\r\n")
                .await;
            let _ = s.shutdown().await;
        }
    });
    assert_eq!(
        http_get_status(&base_url_for_port(ok_port), "health")
            .await
            .expect("200 ok"),
        200
    );
    let _ = ok_srv.await;

    let bad_listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind bad listener");
    let bad_port = bad_listener.local_addr().unwrap().port();
    let bad_srv = tokio::spawn(async move {
        if let Ok((mut s, _)) = bad_listener.accept().await {
            let mut req_buf = [0u8; 512];
            let _ = s.read(&mut req_buf).await;
            let _ = s.write_all(b"NOT_HTTP\r\n\r\n").await;
            let _ = s.shutdown().await;
        }
    });
    let bad_err = http_get_status(&base_url_for_port(bad_port), "/health")
        .await
        .expect_err("garbage status must fail");
    assert!(
        bad_err.contains("unexpected health response"),
        "got: {bad_err}"
    );
    let _ = bad_srv.await;

    // 4) Unix script stderr-only version & timeout.
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let dir = std::env::temp_dir().join(format!(
            "nb-cursor-w3c7-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(&dir).expect("mkdir");
        let stderr_ok = dir.join("agent-stderr.sh");
        std::fs::write(&stderr_ok, "#!/bin/sh\necho stderr-ver-2.0 >&2\n").expect("write");
        std::fs::set_permissions(&stderr_ok, std::fs::Permissions::from_mode(0o755))
            .expect("chmod");
        let det = do_cursor_cli_detect_from(Ok(stderr_ok), Duration::from_secs(2)).await;
        assert!(det.installed);
        assert_eq!(det.version.as_deref(), Some("stderr-ver-2.0"));

        let slow = dir.join("agent-slow.sh");
        std::fs::write(&slow, "#!/bin/sh\nsleep 5\n").expect("write");
        std::fs::set_permissions(&slow, std::fs::Permissions::from_mode(0o755)).expect("chmod");
        let det_to = do_cursor_cli_detect_from(Ok(slow), Duration::from_millis(80)).await;
        assert!(!det_to.installed);
        assert!(det_to.error.unwrap_or_default().contains("timed out"));
        let _ = std::fs::remove_dir_all(&dir);
    }
}

#[tokio::test]
async fn w3c8_spawn_proxy_process_with_launcher_res_err() {
    let err = spawn_proxy_process_with_launcher_res(
        18779,
        Err("w3c8 launcher unavailable".to_string()),
        None,
    )
    .await
    .expect_err("launcher Err must propagate");
    assert_eq!(err, "w3c8 launcher unavailable");
}

#[cfg(unix)]
#[tokio::test]
async fn w3c8_unix_spawn_proxy_process_with_launcher_res_ok_and_missing_shell() {
    use std::ffi::OsString;
    use std::os::unix::fs::PermissionsExt;

    struct RestoreEnv {
        key: &'static str,
        prev: Option<OsString>,
    }
    impl RestoreEnv {
        fn new(key: &'static str) -> Self {
            Self {
                key,
                prev: std::env::var_os(key),
            }
        }
    }
    impl Drop for RestoreEnv {
        fn drop(&mut self) {
            match &self.prev {
                Some(v) => std::env::set_var(self.key, v),
                None => std::env::remove_var(self.key),
            }
        }
    }

    struct TempDir(std::path::PathBuf);
    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    let _serial = crate::tauri_test_harness::global_test_serial_async().await;
    let _r_shell = RestoreEnv::new("SHELL");
    let _r_home = RestoreEnv::new("HOME");
    let _r_xdg = RestoreEnv::new("XDG_CACHE_HOME");

    let dir = TempDir(std::env::temp_dir().join(format!(
        "nb-cursor-w3c8-{}-{}",
        std::process::id(),
        uuid::Uuid::new_v4().simple()
    )));
    std::fs::create_dir_all(&dir.0).expect("mkdir");
    std::env::set_var("HOME", &dir.0);
    std::env::set_var("XDG_CACHE_HOME", dir.0.join("cache"));

    let script = dir.0.join("mock-cursor-proxy.sh");
    std::fs::write(&script, "#!/bin/sh\nsleep 2\n").expect("write mock proxy");
    std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o755)).expect("chmod 755");

    std::env::set_var("SHELL", "/bin/sh");
    let mut child = spawn_proxy_process_with_launcher_res(
        18780,
        Ok((script.clone(), vec![])),
        Some(
            crate::tauri_test_harness::minimal_system_path_for_test()
                .to_string_lossy()
                .into_owned(),
        ),
    )
    .await
    .expect("spawn_proxy_process_with_launcher_res ok");
    let _ = child.start_kill();
    let _ = tokio::time::timeout(Duration::from_secs(2), child.wait()).await;

    // Missing SHELL hits L658 fallback directly without touching RESOLVED_SHELL_PATH.
    std::env::remove_var("SHELL");
    let auth = CursorAuthEnvValues {
        api_key: None,
        store: "file".to_string(),
        auth_token: None,
    };
    let res =
        spawn_proxy_process_with_launcher(script, vec![], 18781, dir.0.clone(), auth, None).await;
    if let Ok(mut fallback_child) = res {
        let _ = fallback_child.start_kill();
        let _ = tokio::time::timeout(Duration::from_secs(2), fallback_child.wait()).await;
    }
}

#[test]
fn w3c10_installed_proxy_version_missing_dir_returns_none() {
    // L124: canonicalize fails on nonexistent dir and falls back to original path -> None.
    assert_eq!(
        installed_proxy_version(std::path::Path::new(
            "/nonexistent-w3c10-dir/cursor-api-proxy"
        )),
        None
    );
}

#[tokio::test]
async fn w3c10_spawn_proxy_process_with_launcher_res_fails_when_cache_base_is_file() {
    use std::ffi::OsString;

    struct RestoreEnv {
        key: &'static str,
        prev: Option<OsString>,
    }
    impl RestoreEnv {
        fn new(key: &'static str) -> Self {
            Self {
                key,
                prev: std::env::var_os(key),
            }
        }
    }
    impl Drop for RestoreEnv {
        fn drop(&mut self) {
            match &self.prev {
                Some(v) => std::env::set_var(self.key, v),
                None => std::env::remove_var(self.key),
            }
        }
    }
    struct TempDir(std::path::PathBuf);
    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    let _serial = crate::tauri_test_harness::global_test_serial_async().await;
    let dir = TempDir(std::env::temp_dir().join(format!(
        "nb-cursor-w3c10-{}-{}",
        std::process::id(),
        uuid::Uuid::new_v4().simple()
    )));
    std::fs::create_dir_all(&dir.0).expect("mkdir");
    let blocker = dir.0.join("not-a-dir");
    std::fs::write(&blocker, b"file").expect("write blocker file");
    let script = dir.0.join("dummy-proxy");

    let _r_home = RestoreEnv::new("HOME");
    let _r_xdg = RestoreEnv::new("XDG_CACHE_HOME");
    let _r_local = RestoreEnv::new("LOCALAPPDATA");
    let _r_profile = RestoreEnv::new("USERPROFILE");
    std::env::set_var("HOME", &blocker);
    std::env::set_var("XDG_CACHE_HOME", &blocker);
    std::env::set_var("LOCALAPPDATA", &blocker);
    std::env::set_var("USERPROFILE", &blocker);

    // L720: ensure_cli_workspace_dir() fails because cache base points at an existing regular file.
    let err = spawn_proxy_process_with_launcher_res(18782, Ok((script, vec![])), None)
        .await
        .expect_err("file cache base must fail workspace creation");
    assert!(
        err.contains("Failed to create local CLI working directory"),
        "got: {err}"
    );
}

#[tokio::test]
async fn w3c10_detect_proxy_status_serialize_and_stop_sync_branches() {
    let det_ok = DetectResult {
        installed: true,
        version: Some("1.7.0".to_string()),
        path: Some("/usr/local/bin/agent".to_string()),
        model: Some("auto".to_string()),
        error: None,
    };
    let det_val = serde_json::to_value(&det_ok).expect("serialize DetectResult");
    assert_eq!(det_val["installed"], true);
    assert_eq!(det_val["version"], "1.7.0");

    let st_err = ProxyStatus {
        healthy: false,
        base_url: "http://127.0.0.1:8765".to_string(),
        managed: false,
        error: Some("offline".to_string()),
    };
    let st_val = serde_json::to_value(&st_err).expect("serialize ProxyStatus");
    assert_eq!(st_val["healthy"], false);
    assert_eq!(st_val["error"], "offline");

    let state = CursorProxyState::default();
    {
        let mut guard = state.managed.lock().await;
        guard.base_url = Some("http://127.0.0.1:18785".to_string());
        // Lock held -> stop_sync try_lock fails gracefully without modifying base_url
        state.stop_sync();
        assert!(guard.base_url.is_some());
    }
    // Uncontested -> stop_sync clears base_url
    state.stop_sync();
    assert!(state.managed.lock().await.base_url.is_none());

    #[cfg(unix)]
    {
        let child = Command::new("/bin/sh")
            .args(["-c", "sleep 2"])
            .spawn()
            .expect("spawn short sleep child");
        let tree = child.id().and_then(process_tree::attach_pid);
        {
            let mut guard = state.managed.lock().await;
            guard.child = Some(child);
            guard.tree = tree;
            guard.base_url = Some("http://127.0.0.1:18786".to_string());
        }
        state.stop_sync();
        let guard = state.managed.lock().await;
        assert!(guard.child.is_none());
        assert!(guard.tree.is_none());
        assert!(guard.base_url.is_none());
    }
}
