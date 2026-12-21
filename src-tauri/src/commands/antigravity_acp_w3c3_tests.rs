// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use super::*;
use crate::tauri_test_harness::{build_mock_app, global_test_serial, invoke_ipc_json};

struct W3c3TempDir(PathBuf);

impl W3c3TempDir {
    fn new(tag: &str) -> Self {
        let path = std::env::temp_dir().join(format!(
            "nb-acp-w3c3-{tag}-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(&path).expect("create temp dir");
        Self(path)
    }
}

impl Drop for W3c3TempDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

struct ResetLockOnDrop;
impl Drop for ResetLockOnDrop {
    fn drop(&mut self) {
        crate::app_lock::__set_unlocked_for_test(false);
    }
}

#[tokio::test]
async fn w3c3_prepare_requests_error_branches() {
    let state = AntigravityAcpState::default();
    let tmp = W3c3TempDir::new("prep-err");
    let valid_cwd = tmp.0.to_string_lossy().into_owned();

    // prepare_new_session_request invalid relative cwd.
    assert!(prepare_new_session_request(
        &state,
        "relative/not-abs".to_string(),
        None,
        Some("writer"),
        Some(false),
    )
    .await
    .is_err());

    // prepare_load_session_request invalid slot.
    assert!(prepare_load_session_request(
        &state,
        "sid-1".to_string(),
        valid_cwd.clone(),
        None,
        Some("bogus-slot"),
        None,
    )
    .await
    .is_err());

    // prepare_load_session_request disallowed full-legacy without opt-in.
    assert!(prepare_load_session_request(
        &state,
        "sid-1".to_string(),
        valid_cwd,
        Some("full-legacy"),
        Some("writer"),
        Some(false),
    )
    .await
    .is_err());

    // prepare_load_session_request invalid relative cwd.
    assert!(prepare_load_session_request(
        &state,
        "sid-1".to_string(),
        "relative/not-abs".to_string(),
        None,
        Some("writer"),
        Some(false),
    )
    .await
    .is_err());
}

#[test]
fn w3c3_antigravity_acp_status_ipc_unlocked() {
    let _serial = global_test_serial();
    let _reset = ResetLockOnDrop;
    crate::app_lock::__set_unlocked_for_test(true);

    let (_app, win) = build_mock_app(|b| {
        b.manage(AntigravityAcpState::default())
            .manage(McpServerHandle::default())
            .invoke_handler(tauri::generate_handler![
                antigravity_acp_status,
                antigravity_acp_set_config_option,
            ])
    });

    let snap = invoke_ipc_json(&win, "antigravity_acp_status", json!({}))
        .expect("antigravity_acp_status ipc ok");
    assert!(snap.get("activeSlot").is_some(), "got: {snap}");

    let err = invoke_ipc_json(
        &win,
        "antigravity_acp_set_config_option",
        json!({ "sessionId": "sid-none", "configId": "model", "value": "x" }),
    )
    .expect_err("set_config_option must fail when disconnected")
    .to_string();
    assert!(err.contains("not connected"), "got: {err}");
}

#[cfg(unix)]
#[test]
fn w3c3_unix_authenticate_and_cancel_against_live_mock_slot() {
    use crate::commands::antigravity_acp_session::spawn_and_initialize_slot_connection_with_bin;
    use std::os::unix::fs::PermissionsExt;
    use tauri::Manager;

    let _serial = global_test_serial();
    let _reset = ResetLockOnDrop;
    crate::app_lock::__set_unlocked_for_test(true);

    let tmp = W3c3TempDir::new("unix-auth");
    let script = tmp.0.join("mock-agy-auth.sh");
    std::fs::write(
        &script,
        "#!/bin/sh\n\
         while IFS= read -r line; do\n\
           case \"$line\" in\n\
             *'\"initialize\"'*) echo '{\"jsonrpc\":\"2.0\",\"id\":1,\"result\":{\"protocolVersion\":1,\"agentInfo\":{\"name\":\"mock-agy\",\"version\":\"1.0\"},\"agentCapabilities\":{\"loadSession\":true,\"mcpCapabilities\":{\"http\":true}}}}' ;;\n\
             *'\"authenticate\"'*) echo '{\"jsonrpc\":\"2.0\",\"id\":2,\"result\":{\"token\":\"sk-1234567890abcdef\",\"ok\":true}}' ;;\n\
             *) exec sleep 5 ;;\n\
           esac\n\
         done\n",
    )
    .expect("write mock agy");
    let mut perms = std::fs::metadata(&script).expect("stat").permissions();
    perms.set_mode(0o755);
    std::fs::set_permissions(&script, perms).expect("chmod 0o755");

    let (_app, win) = build_mock_app(|b| {
        b.manage(AntigravityAcpState::default())
            .manage(McpServerHandle::default())
            .invoke_handler(tauri::generate_handler![
                antigravity_acp_authenticate,
                antigravity_acp_cancel,
                antigravity_acp_status,
            ])
    });
    let st = win.state::<AntigravityAcpState>();
    let target = AcpEventTarget::TestSink(Arc::new(std::sync::Mutex::new(Vec::new())));
    tauri::async_runtime::block_on(async {
        tokio::time::timeout(
            Duration::from_secs(10),
            spawn_and_initialize_slot_connection_with_bin(
                &target,
                &st,
                AcpRoleSlot::Writer,
                &tmp.0,
                true,
                &script,
            ),
        )
        .await
        .expect("init timeout")
        .expect("init ok");
    });

    let auth_res = invoke_ipc_json(
        &win,
        "antigravity_acp_authenticate",
        json!({ "methodId": "oauth", "slot": "writer" }),
    )
    .expect("authenticate ok");
    assert_eq!(auth_res["token"], json!("[REDACTED]"));

    let _ = invoke_ipc_json(
        &win,
        "antigravity_acp_cancel",
        json!({ "sessionId": "   ", "slot": "writer" }),
    )
    .expect("blank cancel is no-op");

    let snap =
        invoke_ipc_json(&win, "antigravity_acp_status", json!({})).expect("status while connected");
    assert!(snap.get("activeSlot").is_some());

    tauri::async_runtime::block_on(async {
        tokio::time::timeout(
            Duration::from_secs(10),
            disconnect_inner_with_emitter(&st, None, None),
        )
        .await
        .expect("disconnect timeout");
    });
}
