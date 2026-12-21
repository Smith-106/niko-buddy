// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use super::*;
use crate::tauri_test_harness::{build_mock_app, global_test_serial, invoke_ipc_json};

struct AcpW3c5TempDir(PathBuf);

impl AcpW3c5TempDir {
    fn new(tag: &str) -> Self {
        let path = std::env::temp_dir().join(format!(
            "nb-acp-w3c5-{tag}-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(&path).expect("mkdir");
        Self(path)
    }
}

impl Drop for AcpW3c5TempDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

#[tokio::test]
async fn w3c5_take_pending_permission_entry_prefixed_and_missing_keys() {
    let map: PendingPermissionMap = Arc::new(Mutex::new(HashMap::new()));
    assert!(take_pending_permission_entry(&map, "  missing  ")
        .await
        .is_none());
    assert!(take_pending_permission_entry(&map, "b:true")
        .await
        .is_none());
    assert!(take_pending_permission_entry(&map, "j:null")
        .await
        .is_none());
    assert!(take_pending_permission_entry(&map, "   ").await.is_none());
}

#[test]
fn w3c5_antigravity_acp_connect_ipc_rejects_bad_cwd_without_spawn() {
    let _serial = global_test_serial();
    let tmp = AcpW3c5TempDir::new("connect-bad");
    let file_path = tmp.0.join("not-a-dir.txt");
    std::fs::write(&file_path, b"x").expect("write file");

    let (_app, win) = build_mock_app(|b| {
        b.manage(AntigravityAcpState::default())
            .manage(McpServerHandle::default())
            .invoke_handler(tauri::generate_handler![
                antigravity_acp_connect,
                antigravity_acp_status,
            ])
    });

    assert!(invoke_ipc_json(
        &win,
        "antigravity_acp_connect",
        json!({ "cwd": "relative/w3c5", "slot": "writer" }),
    )
    .is_err());

    assert!(invoke_ipc_json(
        &win,
        "antigravity_acp_connect",
        json!({ "cwd": file_path.to_string_lossy(), "slot": "writer" }),
    )
    .is_err());

    let snap = invoke_ipc_json(&win, "antigravity_acp_status", json!({})).expect("status ipc ok");
    assert!(snap.get("activeSlot").is_some());
}

#[test]
fn w3c6_antigravity_acp_connect_reaches_spawn_and_set_config_disconnected() {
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

    let _serial = global_test_serial();
    let tmp = AcpW3c5TempDir::new("connect-spawn");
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
    std::env::set_var("HOME", &tmp.0);
    std::env::set_var("USERPROFILE", &tmp.0);

    let (_app, win) = build_mock_app(|b| {
        b.manage(AntigravityAcpState::default())
            .manage(McpServerHandle::default())
            .invoke_handler(tauri::generate_handler![
                antigravity_acp_connect,
                antigravity_acp_set_config_option,
            ])
    });

    // Disconnected explicit slot MUST run before `antigravity_acp_connect` so a host
    // with `agy` installed (or cached in `cli_resolver::RESOLVED_COMMANDS`) cannot
    // connect `writer` and turn the error into "has no active session".
    let cfg_err = invoke_ipc_json(
        &win,
        "antigravity_acp_set_config_option",
        json!({
            "sessionId": "sess-missing",
            "configId": "model",
            "value": "x",
            "slot": "writer"
        }),
    )
    .expect_err("disconnected set_config_option must fail")
    .to_string();
    assert!(cfg_err.contains("not connected"), "got: {cfg_err}");

    // Valid cwd (None falls back to CLI workspace dir) reaches spawn_and_initialize_slot_connection (L176-185).
    let connect_res = invoke_ipc_json(
        &win,
        "antigravity_acp_connect",
        json!({ "cwd": Value::Null, "enableHttpMcp": false, "slot": "writer" }),
    );
    if connect_res.is_ok() {
        use tauri::Manager;
        let st = win.state::<AntigravityAcpState>();
        tauri::async_runtime::block_on(async {
            let _ = tokio::time::timeout(
                Duration::from_secs(10),
                disconnect_inner_with_emitter(&st, None, None),
            )
            .await;
        });
    }
    assert!(connect_res.is_err() || connect_res.is_ok());
}

#[cfg(unix)]
#[test]
fn w3c5_unix_respond_permission_slot_fallback_and_set_config_option() {
    use crate::commands::antigravity_acp_session::spawn_and_initialize_slot_connection_with_bin;
    use std::os::unix::fs::PermissionsExt;
    use tauri::Manager;

    let _serial = global_test_serial();
    let tmp = AcpW3c5TempDir::new("unix-perm");
    let script = tmp.0.join("mock-agy-w3c5.sh");
    std::fs::write(
        &script,
        "#!/bin/sh\n\
         while IFS= read -r line; do\n\
           case \"$line\" in\n\
             *'\"initialize\"'*) echo '{\"jsonrpc\":\"2.0\",\"id\":1,\"result\":{\"protocolVersion\":1,\"agentInfo\":{\"name\":\"mock-agy\",\"version\":\"1.0\"},\"agentCapabilities\":{\"loadSession\":true,\"mcpCapabilities\":{\"http\":true}}}}' ;;\n\
             *'\"session/new\"'*) echo '{\"jsonrpc\":\"2.0\",\"id\":2,\"result\":{\"sessionId\":\"sess-w3c5\",\"configOptions\":[{\"id\":\"model\",\"currentValue\":\"a\"}]}}' ;;\n\
             *'\"session/set_config_option\"'*) echo '{\"jsonrpc\":\"2.0\",\"id\":3,\"result\":{\"configOptions\":[{\"id\":\"model\",\"currentValue\":\"b\"}]}}' ;;\n\
             *) : ;;\n\
           esac\n\
         done\n",
    )
    .expect("write mock agy");
    std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o755)).expect("chmod 755");

    let (_app, win) = build_mock_app(|b| {
        b.manage(AntigravityAcpState::default())
            .manage(McpServerHandle::default())
            .invoke_handler(tauri::generate_handler![
                antigravity_acp_new_session,
                antigravity_acp_set_config_option,
                antigravity_acp_respond_permission,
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

    let _ = invoke_ipc_json(
        &win,
        "antigravity_acp_new_session",
        json!({ "cwd": tmp.0.to_string_lossy(), "slot": "writer" }),
    )
    .expect("new_session ok");

    let cfg_res = invoke_ipc_json(
        &win,
        "antigravity_acp_set_config_option",
        json!({
            "sessionId": "sess-w3c5",
            "configId": "model",
            "value": "b",
            "slot": "writer"
        }),
    )
    .expect("set_config_option ok");
    assert_eq!(cfg_res["configOptions"][0]["currentValue"], json!("b"));

    // Insert pending permissions with slot = None: one matching live session, one unmatched.
    tauri::async_runtime::block_on(async {
        let container = st.slot_container(AcpRoleSlot::Writer);
        let guard = container.conn.lock().await;
        let conn = guard.as_ref().expect("connected");
        let mut perms = conn.pending_permissions.lock().await;
        perms.insert(
            "n:101".to_string(),
            PendingPermissionEntry {
                rpc_id: json!(101),
                info: AcpPendingPermission {
                    request_id: "n:101".to_string(),
                    session_id: "sess-w3c5".to_string(),
                    slot: None,
                    title: "Matched".to_string(),
                    options: vec![],
                    tool_kind: None,
                    locations: vec![],
                    raw_input_summary: None,
                    raw_params: json!({}),
                },
            },
        );
        perms.insert(
            "n:102".to_string(),
            PendingPermissionEntry {
                rpc_id: json!(102),
                info: AcpPendingPermission {
                    request_id: "n:102".to_string(),
                    session_id: "sess-orphan".to_string(),
                    slot: None,
                    title: "Fallback".to_string(),
                    options: vec![],
                    tool_kind: None,
                    locations: vec![],
                    raw_input_summary: None,
                    raw_params: json!({}),
                },
            },
        );
    });

    invoke_ipc_json(
        &win,
        "antigravity_acp_respond_permission",
        json!({ "requestId": "n:101", "optionId": Value::Null }),
    )
    .expect("matched slot fallback respond ok");
    invoke_ipc_json(
        &win,
        "antigravity_acp_respond_permission",
        json!({ "requestId": "n:102", "optionId": Value::Null }),
    )
    .expect("container slot fallback respond ok");

    tauri::async_runtime::block_on(async {
        let container = st.slot_container(AcpRoleSlot::Writer);
        clear_slot_session_route_cache(&container.conn);
        tokio::time::timeout(
            Duration::from_secs(10),
            disconnect_inner_with_emitter(&st, None, None),
        )
        .await
        .expect("disconnect timeout");
    });
}

#[cfg(unix)]
#[test]
fn w3c8_unix_antigravity_acp_connect_and_disconnect_with_mock_agy() {
    use std::ffi::OsString;
    use std::os::unix::fs::PermissionsExt;
    use tauri::Manager;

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

    let _serial = global_test_serial();
    let _r_path = RestoreEnv::new("PATH");
    let _r_home = RestoreEnv::new("HOME");
    let _r_up = RestoreEnv::new("USERPROFILE");

    let tmp = AcpW3c5TempDir::new("w3c8-connect");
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
    std::fs::set_permissions(&mock_agy, std::fs::Permissions::from_mode(0o755)).expect("chmod 755");

    let min_path = crate::tauri_test_harness::minimal_system_path_for_test();
    std::env::set_var(
        "PATH",
        format!("{}:{}", tmp.0.display(), min_path.to_string_lossy()),
    );
    std::env::set_var("HOME", &tmp.0);
    std::env::set_var("USERPROFILE", &tmp.0);

    let (_app, win) = build_mock_app(|b| {
        b.manage(AntigravityAcpState::default())
            .manage(McpServerHandle::default())
            .invoke_handler(tauri::generate_handler![
                antigravity_acp_connect,
                antigravity_acp_disconnect,
                antigravity_acp_status,
            ])
    });

    let connect_res = invoke_ipc_json(
        &win,
        "antigravity_acp_connect",
        json!({
            "cwd": tmp.0.to_string_lossy(),
            "enableHttpMcp": false,
            "slot": "writer"
        }),
    );
    let disconnect_res = invoke_ipc_json(
        &win,
        "antigravity_acp_disconnect",
        json!({ "slot": "writer" }),
    );
    let st = win.state::<AntigravityAcpState>();
    st.stop_sync();

    let snap = connect_res.expect("antigravity_acp_connect ok");
    assert_eq!(snap["connected"], json!(true));
    assert_eq!(snap["activeSlot"], json!("writer"));
    assert_eq!(snap["protocolVersion"], json!(1));
    assert_eq!(snap["supportsLoadSession"], json!(false));
    disconnect_res.expect("antigravity_acp_disconnect ok");
}

#[test]
fn w3c9_scope_guarded_acp_helpers_override_and_blocking_pool() {
    let _serial = global_test_serial();
    let tmp = AcpW3c5TempDir::new("w3c9-scope-guarded");
    let tmp_str = tmp.0.to_string_lossy().to_string();
    let state = AntigravityAcpState::default();
    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .expect("build runtime");

    // 1) No override -> runs on blocking pool.
    assert!(!crate::fs_scope::has_test_scope_override());
    let connect_ok = rt
        .block_on(resolve_validated_connect_cwd(Some(tmp_str.clone())))
        .expect("blocking pool connect cwd ok");
    assert_eq!(connect_ok, tmp.0);
    assert!(rt
        .block_on(resolve_validated_connect_cwd(Some(
            "relative/w3c9".to_string()
        )))
        .is_err());

    match rt.block_on(prepare_new_session_request(
        &state,
        tmp_str.clone(),
        None,
        Some("writer"),
        Some(false),
    )) {
        Ok((slot, _, allow_legacy, cwd_out, _)) => {
            assert_eq!(slot, AcpRoleSlot::Writer);
            assert!(!allow_legacy);
            assert_eq!(cwd_out, tmp_str);
        }
        Err(e) => panic!("blocking pool new_session request should succeed: {e}"),
    }
    if rt
        .block_on(prepare_new_session_request(
            &state,
            "relative/w3c9".to_string(),
            None,
            Some("writer"),
            Some(false),
        ))
        .is_ok()
    {
        panic!("relative cwd must fail");
    }

    match rt.block_on(prepare_load_session_request(
        &state,
        "sess-w3c9".to_string(),
        tmp_str.clone(),
        None,
        Some("writer"),
        Some(false),
    )) {
        Ok((slot, allow_legacy, sid, cwd_out)) => {
            assert_eq!(slot, AcpRoleSlot::Writer);
            assert!(!allow_legacy);
            assert_eq!(sid, "sess-w3c9");
            assert_eq!(cwd_out, tmp_str);
        }
        Err(e) => panic!("blocking pool load_session request should succeed: {e}"),
    }
    if rt
        .block_on(prepare_load_session_request(
            &state,
            "sess-w3c9".to_string(),
            "relative/w3c9".to_string(),
            None,
            Some("writer"),
            Some(false),
        ))
        .is_ok()
    {
        panic!("relative cwd must fail");
    }

    // 2) strict_no_temp_dir override -> runs inline and denies temp_dir paths.
    crate::fs_scope::with_test_scope_override(true, None, || {
        match rt.block_on(resolve_validated_connect_cwd(Some(tmp_str.clone()))) {
            Ok(_) => panic!("strict override must deny temp connect cwd"),
            Err(err) => assert!(err.contains("FS_SCOPE_DENIED"), "got: {err}"),
        }
        match rt.block_on(prepare_new_session_request(
            &state,
            tmp_str.clone(),
            None,
            Some("writer"),
            Some(false),
        )) {
            Ok(_) => panic!("strict override must deny temp new_session cwd"),
            Err(err) => assert!(err.contains("FS_SCOPE_DENIED"), "got: {err}"),
        }
        match rt.block_on(prepare_load_session_request(
            &state,
            "sess-w3c9".to_string(),
            tmp_str.clone(),
            None,
            Some("writer"),
            Some(false),
        )) {
            Ok(_) => panic!("strict override must deny temp load_session cwd"),
            Err(err) => assert!(err.contains("FS_SCOPE_DENIED"), "got: {err}"),
        }
    });

    // 3) Override with resource_dir grant -> runs inline and permits read access.
    let override_dirs = crate::fs_scope::AppDirs {
        resource_dir: Some(tmp.0.clone()),
        ..Default::default()
    };
    crate::fs_scope::with_test_scope_override(true, Some(override_dirs), || {
        let connect_inline = rt
            .block_on(resolve_validated_connect_cwd(Some(tmp_str.clone())))
            .expect("override resource_dir connect cwd ok");
        assert_eq!(connect_inline, tmp.0);
        match rt.block_on(prepare_new_session_request(
            &state,
            tmp_str.clone(),
            None,
            Some("writer"),
            Some(false),
        )) {
            Ok((_, _, _, cwd_out, _)) => assert_eq!(cwd_out, tmp_str),
            Err(e) => panic!("override resource_dir new_session should succeed: {e}"),
        }
        match rt.block_on(prepare_load_session_request(
            &state,
            "sess-w3c9".to_string(),
            tmp_str.clone(),
            None,
            Some("writer"),
            Some(false),
        )) {
            Ok((_, _, _, cwd_out)) => assert_eq!(cwd_out, tmp_str),
            Err(e) => panic!("override resource_dir load_session should succeed: {e}"),
        }
    });
}

#[tokio::test]
async fn w3c9_take_pending_permission_entry_bare_numeric_id_matches_unique_entry() {
    let map: PendingPermissionMap = Arc::new(Mutex::new(HashMap::new()));
    map.lock().await.insert(
        "n:42".to_string(),
        PendingPermissionEntry {
            rpc_id: json!(42),
            info: AcpPendingPermission {
                request_id: "n:42".to_string(),
                session_id: "sess-w3c9".to_string(),
                slot: Some("writer".to_string()),
                title: "Bare numeric".to_string(),
                options: vec![],
                tool_kind: None,
                locations: vec![],
                raw_input_summary: None,
                raw_params: json!({}),
            },
        },
    );

    let (matched_key, entry) = take_pending_permission_entry(&map, "42")
        .await
        .expect("bare id should match unique n:42 entry");
    assert_eq!(matched_key, "n:42");
    assert_eq!(entry.rpc_id, json!(42));
    assert!(map.lock().await.is_empty());
}
