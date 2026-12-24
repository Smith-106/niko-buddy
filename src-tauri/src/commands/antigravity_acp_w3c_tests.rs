use super::*;
use crate::commands::antigravity_acp_protocol::parse_permission_request;
#[cfg(unix)]
use crate::commands::antigravity_acp_session::spawn_and_initialize_slot_connection_with_bin;
use crate::commands::antigravity_acp_types::{AcpRoleSlot, AntigravityAcpState};
use crate::tauri_test_harness::{build_mock_app, global_test_serial, invoke_ipc_json};
use std::collections::HashMap;
use std::path::PathBuf;
use tauri::Manager;
use tokio::sync::Mutex;

struct W3cTempDir {
    path: PathBuf,
}

impl W3cTempDir {
    fn new(tag: &str) -> Self {
        let path = std::env::temp_dir().join(format!(
            "nb-acp-w3c-{tag}-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(&path).expect("create temp dir");
        Self { path }
    }
}

impl Drop for W3cTempDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.path);
    }
}

struct ResetLockOnDrop;
impl Drop for ResetLockOnDrop {
    fn drop(&mut self) {
        crate::app_lock::__set_unlocked_for_test(false);
    }
}

#[test]
fn w3c_prepare_requests_and_mock_ipc_error_branches() {
    let _serial = global_test_serial();
    let _reset = ResetLockOnDrop;
    let tmp = W3cTempDir::new("prep");
    crate::app_lock::__set_unlocked_for_test(true);

    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .expect("rt");
    rt.block_on(async {
        let state = AntigravityAcpState::default();
        let (writer, resolved_prof, allow_legacy, cwd_out, _warn) = prepare_new_session_request(
            &state,
            tmp.path.to_string_lossy().into_owned(),
            None,
            Some("writer"),
            Some(false),
        )
        .await
        .expect("prepare_new_session_request ok");
        assert_eq!(writer, AcpRoleSlot::Writer);
        assert!(!allow_legacy);
        assert_eq!(cwd_out, tmp.path.to_string_lossy());
        let _ = resolved_prof;

        let (load_slot, load_legacy, load_sid, load_cwd) = prepare_load_session_request(
            &state,
            "  sess-w3c  ".to_string(),
            tmp.path.to_string_lossy().into_owned(),
            None,
            Some("reviewer"),
            Some(false),
        )
        .await
        .expect("prepare_load_session_request ok");
        assert_eq!(load_slot, AcpRoleSlot::Reviewer);
        assert!(!load_legacy);
        assert_eq!(load_sid, "sess-w3c");
        assert_eq!(load_cwd, tmp.path.to_string_lossy());

        assert!(prepare_load_session_request(
            &state,
            "   ".to_string(),
            tmp.path.to_string_lossy().into_owned(),
            None,
            None,
            None,
        )
        .await
        .is_err());
    });

    let (_app, win) = build_mock_app(|b| {
        b.manage(AntigravityAcpState::default())
            .manage(McpServerHandle::default())
            .invoke_handler(tauri::generate_handler![
                antigravity_acp_connect,
                antigravity_acp_disconnect,
                antigravity_acp_authenticate,
                antigravity_acp_set_config_option,
                antigravity_acp_respond_permission,
                antigravity_acp_switch_slot,
            ])
    });

    // Not-connected guards across IPC commands.
    assert!(invoke_ipc_json(
        &win,
        "antigravity_acp_authenticate",
        json!({ "methodId": "   " }),
    )
    .is_err());
    assert!(invoke_ipc_json(
        &win,
        "antigravity_acp_authenticate",
        json!({ "methodId": "oauth" }),
    )
    .is_err());
    assert!(invoke_ipc_json(
        &win,
        "antigravity_acp_set_config_option",
        json!({ "sessionId": "s", "configId": "k", "value": "v", "slot": "invalid-slot" }),
    )
    .is_err());
    assert!(invoke_ipc_json(
        &win,
        "antigravity_acp_respond_permission",
        json!({ "requestId": "n:1", "optionId": null }),
    )
    .is_err());
    assert!(invoke_ipc_json(
        &win,
        "antigravity_acp_switch_slot",
        json!({ "slot": "reviewer" }),
    )
    .is_err());
    invoke_ipc_json(
        &win,
        "antigravity_acp_disconnect",
        json!({ "slot": "writer" }),
    )
    .expect("disconnect idle slot ok");
    assert!(invoke_ipc_json(
        &win,
        "antigravity_acp_connect",
        json!({ "cwd": "relative/not-abs", "enableHttpMcp": false, "slot": "writer" }),
    )
    .is_err());
}

#[test]
fn w3c_take_pending_permission_entry_and_switch_slot_with_logical_config() {
    let _serial = global_test_serial();
    let _reset = ResetLockOnDrop;
    let tmp = W3cTempDir::new("perm");
    crate::app_lock::__set_unlocked_for_test(true);

    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .expect("rt");
    rt.block_on(async {
        let perms: PendingPermissionMap = Arc::new(Mutex::new(HashMap::new()));
        let entry = |id: &str| PendingPermissionEntry {
            rpc_id: json!(id),
            info: parse_permission_request(id.to_string(), &json!({ "sessionId": "s1" })),
        };
        {
            let mut g = perms.lock().await;
            g.insert("n:77".to_string(), entry("n:77"));
            g.insert("s:88".to_string(), entry("s:88"));
            g.insert("n:99".to_string(), entry("n:99"));
            g.insert("s:99".to_string(), entry("s:99"));
        }
        assert_eq!(
            take_pending_permission_entry(&perms, "  n:77  ")
                .await
                .unwrap()
                .0,
            "n:77"
        );
        assert_eq!(
            take_pending_permission_entry(&perms, "88").await.unwrap().0,
            "s:88"
        );
        assert!(take_pending_permission_entry(&perms, "99").await.is_none());
    });

    let (_app, win) = build_mock_app(|b| {
        b.manage(AntigravityAcpState::default())
            .manage(McpServerHandle::default())
            .invoke_handler(tauri::generate_handler![antigravity_acp_switch_slot])
    });
    let st = win.state::<AntigravityAcpState>();
    record_connected_slot_state(
        &st,
        AcpRoleSlot::Writer,
        tmp.path.to_string_lossy().into_owned(),
        None,
        false,
        Vec::new(),
        None,
        false,
    );
    let snap = invoke_ipc_json(
        &win,
        "antigravity_acp_switch_slot",
        json!({ "slot": "architect" }),
    )
    .expect("switch_slot succeeds with logical connect config");
    assert_eq!(snap["activeSlot"], json!("architect"));
}

#[cfg(unix)]
#[tokio::test]
async fn w3c_unix_parity_spawn_and_initialize_slot_connection_with_bin() {
    use std::os::unix::fs::PermissionsExt;

    let _serial = crate::tauri_test_harness::global_test_serial_async().await;
    let tmp = W3cTempDir::new("unix-acp");
    let script = tmp.path.join("mock-agy.sh");
    std::fs::write(
        &script,
        "#!/bin/sh\n\
         echo 'stderr-init-note' >&2\n\
         while IFS= read -r line; do\n\
           case \"$line\" in\n\
             *'\"initialize\"'*) echo '{\"jsonrpc\":\"2.0\",\"id\":1,\"result\":{\"protocolVersion\":1,\"agentInfo\":{\"name\":\"mock-agy\",\"version\":\"1.0\"},\"agentCapabilities\":{\"loadSession\":true,\"mcpCapabilities\":{\"http\":true}}}}' ;;\n\
             *'\"authenticate\"'*) echo '{\"jsonrpc\":\"2.0\",\"id\":2,\"result\":{\"ok\":true}}' ;;\n\
             *) exec sleep 5 ;;\n\
           esac\n\
         done\n",
    )
    .expect("write mock agy");
    let mut perms = std::fs::metadata(&script).expect("stat").permissions();
    perms.set_mode(0o755);
    std::fs::set_permissions(&script, perms).expect("chmod 0o755");

    let state = AntigravityAcpState::default();
    let events = Arc::new(std::sync::Mutex::new(Vec::new()));
    let event_target = AcpEventTarget::TestSink(events);
    let (cwd_out, _warn) = tokio::time::timeout(
        Duration::from_secs(10),
        spawn_and_initialize_slot_connection_with_bin(
            &event_target,
            &state,
            AcpRoleSlot::Writer,
            &tmp.path,
            true,
            &script,
        ),
    )
    .await
    .expect("unix acp init timeout")
    .expect("unix acp init ok");
    assert_eq!(cwd_out, tmp.path.to_string_lossy());
    tokio::time::timeout(
        Duration::from_secs(10),
        disconnect_inner_with_emitter(&state, None, None),
    )
    .await
    .expect("unix acp disconnect timeout");
}
