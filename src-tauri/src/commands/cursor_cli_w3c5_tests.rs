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
