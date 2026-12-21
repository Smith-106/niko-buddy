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
    let _ = spawn_and_initialize_slot_connection(&target, &state, AcpRoleSlot::Writer, &tmp, false)
        .await;

    let container = state.slot_container(AcpRoleSlot::Writer);
    let err =
        match prepare_slot_session_reset(container, AcpRoleSlot::Writer, &target, true, "load")
            .await
        {
            Ok(_) => panic!("disconnected reset must fail"),
            Err(e) => e,
        };
    assert!(err.contains("not connected"), "got: {err}");

    state.stop_sync();
    let _ = std::fs::remove_dir_all(&tmp);
}
