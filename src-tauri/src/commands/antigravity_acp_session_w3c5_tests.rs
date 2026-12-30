// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

#[cfg(unix)]
mod unix_w3c5 {
    use super::super::*;
    use crate::commands::antigravity_acp_demux::RunningConnectionFuture;
    use crate::mcp_server::{LocalMcpBinding, ToolProfile};
    use std::ffi::OsString;
    use std::future::Future;
    use std::os::unix::fs::PermissionsExt;
    use std::pin::Pin;

    struct NoopMcpSource;

    impl McpAttachmentSource for NoopMcpSource {
        fn running_binding_fingerprint<'a>(
            &'a self,
        ) -> Pin<Box<dyn Future<Output = Option<LocalMcpBinding>> + Send + 'a>> {
            Box::pin(async { None })
        }

        fn running_connection_info_with_binding(
            &self,
            _profile: ToolProfile,
        ) -> RunningConnectionFuture<'_> {
            Box::pin(async { None })
        }
    }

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

    #[tokio::test]
    async fn w3c5_unix_load_session_rpc_error_and_ensure_slot_missing_agy() {
        let _serial = crate::tauri_test_harness::global_test_serial_async().await;
        let tmp = std::env::temp_dir().join(format!(
            "nb-acp-sess-w3c5-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(&tmp).expect("mkdir");

        let script = tmp.join("mock-load-err.sh");
        std::fs::write(
            &script,
            "#!/bin/sh\n\
             while IFS= read -r line; do\n\
               case \"$line\" in\n\
                 *'\"initialize\"'*) echo '{\"jsonrpc\":\"2.0\",\"id\":1,\"result\":{\"protocolVersion\":1,\"agentInfo\":{\"name\":\"mock\",\"version\":\"1.0\"},\"agentCapabilities\":{\"loadSession\":true,\"mcpCapabilities\":{\"http\":true}}}}' ;;\n\
                 *'\"session/load\"'*) echo '{\"jsonrpc\":\"2.0\",\"id\":2,\"error\":{\"code\":-32000,\"message\":\"session missing\"}}' ;;\n\
                 *) : ;;\n\
               esac\n\
             done\n",
        )
        .expect("write script");
        std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o755))
            .expect("chmod 755");

        let state = AntigravityAcpState::default();
        let target = AcpEventTarget::TestSink(Arc::new(std::sync::Mutex::new(Vec::new())));
        spawn_and_initialize_slot_connection_with_bin(
            &target,
            &state,
            AcpRoleSlot::Writer,
            &tmp,
            true,
            &script,
        )
        .await
        .expect("init ok");

        let container = state.slot_container(AcpRoleSlot::Writer);
        let err = load_session_on_container_with_extra_mcp(
            &state,
            container,
            &NoopMcpSource,
            &target,
            "sess-missing".to_string(),
            tmp.to_string_lossy().into_owned(),
            Some(false),
            None,
            false,
            None,
        )
        .await
        .expect_err("rpc error must propagate");
        assert!(err.contains("session missing"), "got: {err}");

        // Exercise spawn_and_initialize_slot_connection / ensure_slot_connected_for_session when agy is missing.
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
        std::env::set_var("HOME", &tmp);
        state
            .pool
            .set_logical_connect_config(Some(LogicalConnectConfig {
                connect_cwd: Some(tmp.to_string_lossy().into_owned()),
                connect_parent_code_repo_warning: None,
                http_mcp_enabled: false,
                ..Default::default()
            }));
        let _ = ensure_slot_connected_for_session(
            &target,
            &state,
            AcpRoleSlot::Reviewer,
            &tmp.to_string_lossy(),
        )
        .await;

        state.stop_sync();
        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[tokio::test]
    async fn w3c6_unix_spawn_acp_child_process_nonexistent_bin_with_http_mcp() {
        let tmp = std::env::temp_dir().join(format!(
            "nb-acp-sess-w3c6-child-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(&tmp).expect("mkdir");
        let missing = tmp.join("missing-agy-w3c6");
        let err = spawn_acp_child_process(&missing, &["acp".to_string()], &tmp, true)
            .await
            .expect_err("nonexistent binary must fail spawn");
        assert!(err.contains("Failed to start"), "got: {err}");
        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[tokio::test]
    async fn w3c8_unix_spawn_and_ensure_slot_connected_with_mock_agy() {
        struct TempDir(std::path::PathBuf);
        impl Drop for TempDir {
            fn drop(&mut self) {
                let _ = std::fs::remove_dir_all(&self.0);
            }
        }

        struct StopOnDrop<'a>(&'a AntigravityAcpState);
        impl Drop for StopOnDrop<'_> {
            fn drop(&mut self) {
                self.0.stop_sync();
            }
        }

        let _serial = crate::tauri_test_harness::global_test_serial_async().await;
        let _r_path = RestoreEnv {
            key: "PATH",
            prev: std::env::var_os("PATH"),
        };
        let _r_home = RestoreEnv {
            key: "HOME",
            prev: std::env::var_os("HOME"),
        };
        let _r_up = RestoreEnv {
            key: "USERPROFILE",
            prev: std::env::var_os("USERPROFILE"),
        };

        let tmp = TempDir(std::env::temp_dir().join(format!(
            "nb-acp-sess-w3c8-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4().simple()
        )));
        std::fs::create_dir_all(&tmp.0).expect("mkdir");
        let mock_agy = tmp.0.join("agy");
        std::fs::write(
            &mock_agy,
            "#!/bin/sh\n\
             if IFS= read -r line; then\n\
               req_id=$(printf '%s\\n' \"$line\" | sed -n 's/.*\"id\":\\([0-9][0-9]*\\).*/\\1/p')\n\
               [ -n \"$req_id\" ] || req_id=1\n\
               printf '{\"jsonrpc\":\"2.0\",\"id\":%s,\"result\":{\"protocolVersion\":1,\"agentCapabilities\":{\"loadSession\":false},\"authMethods\":[]}}\\n' \"$req_id\"\n\
             fi\n\
             exec sleep 5\n",
        )
        .expect("write mock agy");
        std::fs::set_permissions(&mock_agy, std::fs::Permissions::from_mode(0o755))
            .expect("chmod 755");

        let min_path = crate::tauri_test_harness::minimal_system_path_for_test();
        std::env::set_var(
            "PATH",
            format!("{}:{}", tmp.0.display(), min_path.to_string_lossy()),
        );
        std::env::set_var("HOME", &tmp.0);
        std::env::set_var("USERPROFILE", &tmp.0);

        let state = AntigravityAcpState::default();
        let _stop = StopOnDrop(&state);
        let target = AcpEventTarget::TestSink(Arc::new(std::sync::Mutex::new(Vec::new())));

        // Cover spawn_and_initialize_slot_connection (L236-245).
        spawn_and_initialize_slot_connection(&target, &state, AcpRoleSlot::Writer, &tmp.0, false)
            .await
            .expect("spawn_and_initialize_slot_connection ok");
        assert!(state
            .slot_container(AcpRoleSlot::Writer)
            .conn
            .lock()
            .await
            .is_some());

        // Cover ensure_slot_connected_for_session deriving config from Writer (L396-404).
        let tmp_str = tmp.0.to_string_lossy().into_owned();
        ensure_slot_connected_for_session(&target, &state, AcpRoleSlot::Reviewer, &tmp_str)
            .await
            .expect("ensure_slot_connected_for_session ok");
        assert!(state
            .slot_container(AcpRoleSlot::Reviewer)
            .conn
            .lock()
            .await
            .is_some());

        let _ = tokio::time::timeout(
            Duration::from_secs(5),
            disconnect_slot_container(state.slot_container(AcpRoleSlot::Reviewer), None, true),
        )
        .await;
        let _ = tokio::time::timeout(
            Duration::from_secs(5),
            disconnect_slot_container(state.slot_container(AcpRoleSlot::Writer), None, true),
        )
        .await;
    }

    #[tokio::test]
    async fn w3c9_unix_session_close_on_reset_and_skip_same_session_load() {
        let _serial = crate::tauri_test_harness::global_test_serial_async().await;
        let tmp = std::env::temp_dir().join(format!(
            "nb-acp-sess-w3c9-close-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(&tmp).expect("mkdir");
        let close_log = tmp.join("closed.log");

        let script = tmp.join("mock-close-session.sh");
        let script_body = format!(
            "#!/bin/sh\n\
             new_idx=0\n\
             while IFS= read -r line; do\n\
               req_id=$(printf '%s\\n' \"$line\" | sed -n 's/.*\"id\":\\([0-9][0-9]*\\).*/\\1/p')\n\
               case \"$line\" in\n\
                 *'\"initialize\"'*)\n\
                   printf '{{\"jsonrpc\":\"2.0\",\"id\":%s,\"result\":{{\"protocolVersion\":1,\"agentInfo\":{{\"name\":\"mock\",\"version\":\"1.6.1\"}},\"agentCapabilities\":{{\"mcpCapabilities\":{{\"http\":true}},\"sessionCapabilities\":{{\"load\":{{}},\"close\":{{}}}}}}}}}}\\n' \"$req_id\"\n\
                   ;;\n\
                 *'\"session/new\"'*)\n\
                   new_idx=$((new_idx + 1))\n\
                   printf '{{\"jsonrpc\":\"2.0\",\"id\":%s,\"result\":{{\"sessionId\":\"sess-new-%d\"}}}}\\n' \"$req_id\" \"$new_idx\"\n\
                   ;;\n\
                 *'\"session/load\"'*)\n\
                   printf '{{\"jsonrpc\":\"2.0\",\"id\":%s,\"result\":{{}}}}\\n' \"$req_id\"\n\
                   ;;\n\
                 *'\"session/close\"'*)\n\
                   closed_sid=$(printf '%s\\n' \"$line\" | sed -n 's/.*\"sessionId\":\"\\([^\"]*\\)\".*/\\1/p')\n\
                   printf '%s\\n' \"$closed_sid\" >> '{}'\n\
                   printf '{{\"jsonrpc\":\"2.0\",\"id\":%s,\"result\":{{}}}}\\n' \"$req_id\"\n\
                   ;;\n\
                 *) : ;;\n\
               esac\n\
             done\n",
            close_log.display()
        );
        std::fs::write(&script, script_body).expect("write script");
        std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o755))
            .expect("chmod 755");

        let state = AntigravityAcpState::default();
        let target = AcpEventTarget::TestSink(Arc::new(std::sync::Mutex::new(Vec::new())));
        spawn_and_initialize_slot_connection_with_bin(
            &target,
            &state,
            AcpRoleSlot::Writer,
            &tmp,
            true,
            &script,
        )
        .await
        .expect("init ok");

        let container = state.slot_container(AcpRoleSlot::Writer);
        let tmp_str = tmp.to_string_lossy().into_owned();

        // 1. Create initial session (`sess-new-1`): no prior session to close.
        let s1 = new_session_on_container(
            &state,
            container,
            &NoopMcpSource,
            &target,
            tmp_str.clone(),
            Some(false),
            ToolProfile::WriterSub,
            false,
            None,
        )
        .await
        .expect("new session 1");
        assert_eq!(s1.session_id, "sess-new-1");
        assert!(!close_log.exists(), "no prior session should be closed yet");

        // 2. Loading the SAME session id skips `session/close` (`Some(old) == skip_close_session_id`).
        let loaded_same = load_session_on_container(
            &state,
            container,
            &NoopMcpSource,
            &target,
            "sess-new-1".to_string(),
            tmp_str.clone(),
            Some(false),
            None,
            false,
        )
        .await
        .expect("reload same session");
        assert_eq!(loaded_same.session_id, "sess-new-1");
        assert!(
            !close_log.exists(),
            "reloading the same sessionId must skip session/close"
        );

        // 3. Loading a DIFFERENT session id sends `session/close` for `sess-new-1`.
        let loaded_other = load_session_on_container(
            &state,
            container,
            &NoopMcpSource,
            &target,
            "sess-other".to_string(),
            tmp_str.clone(),
            Some(false),
            None,
            false,
        )
        .await
        .expect("load different session");
        assert_eq!(loaded_other.session_id, "sess-other");

        // 4. Creating a brand-new session via `prepare_slot_session_reset` sends `session/close` for `sess-other`.
        let s2 = new_session_on_container(
            &state,
            container,
            &NoopMcpSource,
            &target,
            tmp_str,
            Some(false),
            ToolProfile::WriterSub,
            false,
            None,
        )
        .await
        .expect("new session 2");
        assert_eq!(s2.session_id, "sess-new-2");

        let closed_text = std::fs::read_to_string(&close_log).expect("read closed.log");
        let closed_lines: Vec<&str> = closed_text.lines().collect();
        assert_eq!(closed_lines, vec!["sess-new-1", "sess-other"]);

        state.stop_sync();
        let _ = std::fs::remove_dir_all(&tmp);
    }
}

#[tokio::test]
async fn w3c6_spawn_and_init_missing_agy_and_prepare_reset_disconnected() {
    use super::*;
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
    let tmp = std::env::temp_dir().join(format!(
        "nb-acp-sess-w3c6-xplat-{}-{}",
        std::process::id(),
        uuid::Uuid::new_v4().simple()
    ));
    std::fs::create_dir_all(&tmp).expect("mkdir");
    let _r_path = RestoreEnv {
        key: "PATH",
        prev: std::env::var_os("PATH"),
    };
    let _r_home = RestoreEnv {
        key: "HOME",
        prev: std::env::var_os("HOME"),
    };
    let _r_up = RestoreEnv {
        key: "USERPROFILE",
        prev: std::env::var_os("USERPROFILE"),
    };
    std::env::set_var(
        "PATH",
        crate::tauri_test_harness::minimal_system_path_for_test(),
    );
    std::env::set_var("HOME", &tmp);
    std::env::set_var("USERPROFILE", &tmp);

    let state = AntigravityAcpState::default();
    let target = AcpEventTarget::TestSink(Arc::new(std::sync::Mutex::new(Vec::new())));
    let container = state.slot_container(AcpRoleSlot::Writer);

    // Check disconnected reset BEFORE `spawn_and_initialize_slot_connection` so a host
    // with `agy` installed (or cached in `cli_resolver::RESOLVED_COMMANDS`) cannot
    // connect `Writer` first and cause `prepare_slot_session_reset` to return `Ok`.
    let err =
        match prepare_slot_session_reset(container, AcpRoleSlot::Writer, &target, true, "load")
            .await
        {
            Ok(_) => panic!("disconnected reset must fail"),
            Err(e) => e,
        };
    assert!(err.contains("not connected"), "got: {err}");

    let spawn_res =
        spawn_and_initialize_slot_connection(&target, &state, AcpRoleSlot::Writer, &tmp, false)
            .await;
    if spawn_res.is_ok() {
        let _ = tokio::time::timeout(
            Duration::from_secs(10),
            disconnect_slot_container(container, None, true),
        )
        .await;
    }

    state.stop_sync();
    let _ = std::fs::remove_dir_all(&tmp);
}

#[tokio::test]
async fn w3c7_resolve_slot_spawn_cwd_and_ensure_slot_derived_config() {
    use super::*;
    let _air_gap = crate::commands::safe_http::AirGapTestGuard::lock_async().await;

    let tmp = std::env::temp_dir().join(format!(
        "nb-acp-sess-w3c7-cwd-{}-{}",
        std::process::id(),
        uuid::Uuid::new_v4().simple()
    ));
    std::fs::create_dir_all(&tmp).expect("mkdir");
    let tmp_str = tmp.to_string_lossy().into_owned();

    // Empty/whitespace connect_cwd falls back to fallback_cwd.
    let resolved_fallback = resolve_slot_spawn_cwd(Some("   "), &tmp_str).expect("fallback cwd ok");
    assert_eq!(resolved_fallback, tmp);

    // Explicit invalid connect_cwd fails closed instead of falling back.
    assert!(resolve_slot_spawn_cwd(Some("relative/invalid-w3c7"), &tmp_str).is_err());

    // ensure_slot_connected_for_session returns "not connected" when no logical config or live slot exists.
    let state = AntigravityAcpState::default();
    let target = AcpEventTarget::TestSink(Arc::new(std::sync::Mutex::new(Vec::new())));
    let err = ensure_slot_connected_for_session(&target, &state, AcpRoleSlot::Reviewer, &tmp_str)
        .await
        .expect_err("no logical config or live slot must fail");
    assert!(err.contains("not connected"), "got: {err}");

    // When `logical_connect_config` is None and Writer slot is live, Reviewer derives config from it
    // (we use an invalid connect_cwd so it fails closed before spawning `agy`).
    #[cfg(unix)]
    {
        let (stdin_tx, _stdin_rx) = tokio::io::duplex(64);
        let child = tokio::process::Command::new("/bin/sh")
            .args(["-c", "sleep 2"])
            .kill_on_drop(true)
            .spawn()
            .expect("spawn dummy");
        let conn = ActiveAcpConnection {
            epoch: 1,
            child: Some(child),
            stdin: Arc::new(Mutex::new(Box::new(stdin_tx))),
            next_id: AtomicU64::new(1),
            pending_rpc: Arc::new(Mutex::new(HashMap::new())),
            pending_permissions: Arc::new(Mutex::new(HashMap::new())),
            binary_path: "/nonexistent/agy".to_string(),
            agent_name: None,
            agent_version: None,
            protocol_version: None,
            auth_methods: Vec::new(),
            slots: HashMap::new(),
            active_slot: AcpRoleSlot::Writer,
            resetting_slots: Arc::new(std::sync::Mutex::new(HashSet::new())),
            connect_cwd: Some("relative/derived-bad".to_string()),
            connect_parent_code_repo_warning: None,
            http_mcp_enabled: false,
            supports_http_mcp: None,
            supports_load_session: None,
            supports_close_session: None,
            supports_image_prompt: None,
            supports_list_sessions: None,
            supports_fork_session: None,
            supports_additional_directories: None,
            additional_dirs: Vec::new(),
            selected_agent: None,
            sandbox: false,
            stderr_ring: Arc::new(Mutex::new(VecDeque::new())),
        };
        *state.slot_container(AcpRoleSlot::Writer).conn.lock().await = Some(conn);
        let derived_err =
            ensure_slot_connected_for_session(&target, &state, AcpRoleSlot::Reviewer, &tmp_str)
                .await
                .expect_err("derived bad connect_cwd must fail before spawn");
        assert!(
            derived_err.contains("absolute") || derived_err.contains("Invalid"),
            "got: {derived_err}"
        );
        state.stop_sync();
    }

    let _ = std::fs::remove_dir_all(&tmp);
}
