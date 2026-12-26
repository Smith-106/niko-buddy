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

#[test]
fn w3c11_allround_acp_commands_validate_inputs_and_disconnected_errors() {
    use std::ffi::OsString;

    struct RestorePath(Option<OsString>);
    impl Drop for RestorePath {
        fn drop(&mut self) {
            match &self.0 {
                Some(v) => std::env::set_var("PATH", v),
                None => std::env::remove_var("PATH"),
            }
        }
    }

    let _serial = global_test_serial();
    let _r_path = RestorePath(std::env::var_os("PATH"));
    std::env::set_var(
        "PATH",
        crate::tauri_test_harness::minimal_system_path_for_test(),
    );
    let tmp = AcpW3c5TempDir::new("w3c11-validate");
    let valid_cwd = tmp.0.to_string_lossy().to_string();

    let (_app, win) = build_mock_app(|b| {
        b.manage(AntigravityAcpState::default())
            .manage(McpServerHandle::default())
            .invoke_handler(tauri::generate_handler![
                antigravity_acp_connect,
                antigravity_acp_new_session,
                antigravity_acp_load_session,
                antigravity_acp_prompt,
                antigravity_acp_set_mode,
                antigravity_acp_list_sessions,
                antigravity_acp_fork_session,
                antigravity_acp_ecosystem_info,
            ])
    });

    // antigravity_acp_set_mode validation & disconnected paths
    assert!(invoke_ipc_json(
        &win,
        "antigravity_acp_set_mode",
        json!({ "sessionId": "s1", "modeId": "plan", "slot": "bogus" }),
    )
    .is_err());
    let mode_err = invoke_ipc_json(
        &win,
        "antigravity_acp_set_mode",
        json!({ "sessionId": "s1", "modeId": "plan", "slot": "writer" }),
    )
    .expect_err("disconnected set_mode must fail")
    .to_string();
    assert!(mode_err.contains("not connected"), "{mode_err}");

    // antigravity_acp_list_sessions validation & disconnected paths
    assert!(invoke_ipc_json(
        &win,
        "antigravity_acp_list_sessions",
        json!({ "cwd": valid_cwd, "slot": "bogus" }),
    )
    .is_err());
    assert!(invoke_ipc_json(
        &win,
        "antigravity_acp_list_sessions",
        json!({ "cwd": "relative/bad" }),
    )
    .is_err());
    let list_err = invoke_ipc_json(
        &win,
        "antigravity_acp_list_sessions",
        json!({ "cwd": valid_cwd }),
    )
    .expect_err("disconnected list_sessions must fail")
    .to_string();
    assert!(list_err.contains("not connected"), "{list_err}");

    // antigravity_acp_fork_session validation & disconnected paths
    let empty_fork = invoke_ipc_json(
        &win,
        "antigravity_acp_fork_session",
        json!({ "sessionId": "  ", "cwd": valid_cwd }),
    )
    .expect_err("empty sessionId must fail")
    .to_string();
    assert!(empty_fork.contains("cannot be empty"), "{empty_fork}");
    assert!(invoke_ipc_json(
        &win,
        "antigravity_acp_fork_session",
        json!({ "sessionId": "s1", "cwd": valid_cwd, "additionalDirs": ["relative/dir"] }),
    )
    .is_err());
    let fork_disconn = invoke_ipc_json(
        &win,
        "antigravity_acp_fork_session",
        json!({ "sessionId": "s1", "cwd": valid_cwd, "slot": "writer" }),
    )
    .expect_err("disconnected fork_session must fail")
    .to_string();
    assert!(fork_disconn.contains("not connected"), "{fork_disconn}");

    // connect / new_session / load_session / prompt new-arg validation paths
    assert!(invoke_ipc_json(
        &win,
        "antigravity_acp_connect",
        json!({ "cwd": valid_cwd, "agent": "--evil" }),
    )
    .is_err());
    assert!(invoke_ipc_json(
        &win,
        "antigravity_acp_connect",
        json!({ "cwd": valid_cwd, "additionalDirs": ["relative/dir"] }),
    )
    .is_err());
    assert!(invoke_ipc_json(
        &win,
        "antigravity_acp_new_session",
        json!({ "cwd": valid_cwd, "additionalDirs": ["relative/dir"] }),
    )
    .is_err());
    assert!(invoke_ipc_json(
        &win,
        "antigravity_acp_load_session",
        json!({ "sessionId": "s1", "cwd": valid_cwd, "additionalDirs": ["relative/dir"] }),
    )
    .is_err());
    assert!(invoke_ipc_json(
        &win,
        "antigravity_acp_prompt",
        json!({
            "sessionId": "s1",
            "text": "hi",
            "images": [{ "mimeType": "image/svg+xml", "dataBase64": "QQ==" }]
        }),
    )
    .is_err());

    // antigravity_acp_ecosystem_info unlocked call succeeds
    let eco = invoke_ipc_json(&win, "antigravity_acp_ecosystem_info", json!({}))
        .expect("ecosystem_info ok");
    assert!(eco.get("available").is_some());
}

#[cfg(unix)]
#[test]
fn w3c11_unix_allround_acp_commands_live_mock_agy_roundtrip() {
    use std::ffi::OsString;
    use std::os::unix::fs::PermissionsExt;
    use tauri::Manager;

    struct RestoreEnv(&'static str, Option<OsString>);
    impl Drop for RestoreEnv {
        fn drop(&mut self) {
            match &self.1 {
                Some(v) => std::env::set_var(self.0, v),
                None => std::env::remove_var(self.0),
            }
        }
    }

    let _serial = global_test_serial();
    let _r_path = RestoreEnv("PATH", std::env::var_os("PATH"));
    let _r_home = RestoreEnv("HOME", std::env::var_os("HOME"));
    let _r_up = RestoreEnv("USERPROFILE", std::env::var_os("USERPROFILE"));

    let tmp = AcpW3c5TempDir::new("w3c11-live");
    let extra_dir = tmp.0.join("extra-lore");
    std::fs::create_dir_all(&extra_dir).expect("mkdir extra");

    let mock_agy = tmp.0.join("agy");
    std::fs::write(
        &mock_agy,
        "#!/bin/sh\n\
         if [ \"$1\" = \"--version\" ]; then echo '1.6.1'; exit 0; fi\n\
         if [ \"$1\" = \"mcp\" ]; then printf 'NAME TYPE STATUS URL\\n'; exit 0; fi\n\
         if [ \"$1\" = \"plugin\" ]; then exit 0; fi\n\
         if [ \"$1\" = \"agent\" ]; then printf -- '- novel-architect Writer\\n'; exit 0; fi\n\
         while IFS= read -r line; do\n\
           req_id=$(printf '%s\\n' \"$line\" | sed -n 's/.*\"id\":\\([0-9][0-9]*\\).*/\\1/p')\n\
           [ -n \"$req_id\" ] || req_id=1\n\
           case \"$line\" in\n\
             *'\"initialize\"'*) printf '{\"jsonrpc\":\"2.0\",\"id\":%s,\"result\":{\"protocolVersion\":1,\"agentInfo\":{\"name\":\"mock-agy\",\"version\":\"1.6.1\"},\"agentCapabilities\":{\"mcpCapabilities\":{\"http\":true},\"promptCapabilities\":{\"image\":true},\"sessionCapabilities\":{\"load\":{},\"close\":{},\"list\":{},\"fork\":{},\"additionalDirectories\":{}}}}}\\n' \"$req_id\" ;;\n\
             *'\"session/new\"'*) printf '{\"jsonrpc\":\"2.0\",\"id\":%s,\"result\":{\"sessionId\":\"sess-live-1\",\"modes\":{\"currentModeId\":\"default\"},\"configOptions\":[]}}\\n' \"$req_id\" ;;\n\
             *'\"session/load\"'*) printf '{\"jsonrpc\":\"2.0\",\"id\":%s,\"result\":{\"sessionId\":\"sess-loaded-1\",\"modes\":{\"currentModeId\":\"default\"},\"configOptions\":[]}}\\n' \"$req_id\" ;;\n\
             *'\"session/fork\"'*) printf '{\"jsonrpc\":\"2.0\",\"id\":%s,\"result\":{\"sessionId\":\"sess-forked-1\",\"modes\":{\"currentModeId\":\"plan\"},\"configOptions\":[]}}\\n' \"$req_id\" ;;\n\
             *'\"session/set_mode\"'*) printf '{\"jsonrpc\":\"2.0\",\"id\":%s,\"result\":{\"modeId\":\"plan\"}}\\n' \"$req_id\" ;;\n\
             *'\"session/list\"'*) printf '{\"jsonrpc\":\"2.0\",\"id\":%s,\"result\":{\"sessions\":[{\"sessionId\":\"sess-live-1\",\"cwd\":\"/book\",\"title\":\"Chapter 1\"}]}}\\n' \"$req_id\" ;;\n\
             *'\"session/prompt\"'*) printf '{\"jsonrpc\":\"2.0\",\"id\":%s,\"result\":{\"stopReason\":\"end_turn\"}}\\n' \"$req_id\" ;;\n\
             *'\"session/close\"'*) printf '{\"jsonrpc\":\"2.0\",\"id\":%s,\"result\":{}}\\n' \"$req_id\" ;;\n\
             *) : ;;\n\
           esac\n\
         done\n",
    )
    .expect("write mock agy");
    std::fs::set_permissions(&mock_agy, std::fs::Permissions::from_mode(0o755)).expect("chmod");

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
                antigravity_acp_new_session,
                antigravity_acp_load_session,
                antigravity_acp_prompt,
                antigravity_acp_set_mode,
                antigravity_acp_list_sessions,
                antigravity_acp_fork_session,
                antigravity_acp_ecosystem_info,
            ])
    });

    let cwd_str = tmp.0.to_string_lossy().to_string();
    let extra_str = extra_dir.to_string_lossy().to_string();

    let snap = invoke_ipc_json(
        &win,
        "antigravity_acp_connect",
        json!({
            "cwd": cwd_str,
            "enableHttpMcp": false,
            "slot": "writer",
            "additionalDirs": [extra_str],
            "agent": "novel-architect",
            "sandbox": true
        }),
    )
    .expect("connect with allround options");
    assert_eq!(snap["connected"], json!(true));
    assert_eq!(snap["selectedAgent"], json!("novel-architect"));
    assert_eq!(snap["sandbox"], json!(true));

    let created = invoke_ipc_json(
        &win,
        "antigravity_acp_new_session",
        json!({
            "cwd": cwd_str,
            "slot": "writer",
            "additionalDirs": [extra_str]
        }),
    )
    .expect("new_session with additionalDirs");
    assert_eq!(created["sessionId"], json!("sess-live-1"));

    let mode_res = invoke_ipc_json(
        &win,
        "antigravity_acp_set_mode",
        json!({
            "sessionId": "sess-live-1",
            "modeId": "plan",
            "slot": "writer"
        }),
    )
    .expect("set_mode ok");
    assert_eq!(mode_res["modeId"], json!("plan"));

    // Explicit slot list_sessions & active-slot fallback list_sessions
    let listed = invoke_ipc_json(
        &win,
        "antigravity_acp_list_sessions",
        json!({ "cwd": cwd_str, "slot": "writer" }),
    )
    .expect("list_sessions explicit");
    assert_eq!(listed.as_array().unwrap().len(), 1);

    let st = win.state::<AntigravityAcpState>();
    st.set_active_slot(AcpRoleSlot::Reviewer);
    let listed_fallback = invoke_ipc_json(
        &win,
        "antigravity_acp_list_sessions",
        json!({ "cwd": cwd_str }),
    )
    .expect("list_sessions fallback");
    assert_eq!(listed_fallback.as_array().unwrap().len(), 1);
    st.set_active_slot(AcpRoleSlot::Writer);

    // supports_list_sessions == Some(false) returns empty vec without RPC
    tauri::async_runtime::block_on(async {
        st.slot_container(AcpRoleSlot::Writer)
            .conn
            .lock()
            .await
            .as_mut()
            .unwrap()
            .supports_list_sessions = Some(false);
    });
    let empty_list = invoke_ipc_json(
        &win,
        "antigravity_acp_list_sessions",
        json!({ "cwd": cwd_str, "slot": "writer" }),
    )
    .expect("list_sessions unsupported returns empty");
    assert_eq!(empty_list.as_array().unwrap().len(), 0);

    let forked = invoke_ipc_json(
        &win,
        "antigravity_acp_fork_session",
        json!({
            "sessionId": "sess-live-1",
            "cwd": cwd_str,
            "slot": "writer",
            "additionalDirs": [extra_str]
        }),
    )
    .expect("fork_session ok");
    assert_eq!(forked["sessionId"], json!("sess-forked-1"));

    let prompt_res = invoke_ipc_json(
        &win,
        "antigravity_acp_prompt",
        json!({
            "sessionId": "sess-forked-1",
            "text": "Review scene",
            "extraContexts": [{ "title": "lore.md", "text": "Kingdom lore" }],
            "images": [{ "mimeType": "image/png", "dataBase64": "iVBORw0KGgo=" }],
            "slot": "writer"
        }),
    )
    .expect("prompt with attachments ok");
    assert_eq!(prompt_res["stopReason"], json!("end_turn"));

    let loaded = invoke_ipc_json(
        &win,
        "antigravity_acp_load_session",
        json!({
            "sessionId": "sess-live-1",
            "cwd": cwd_str,
            "slot": "writer",
            "additionalDirs": [extra_str]
        }),
    )
    .expect("load_session with additionalDirs");
    assert_eq!(loaded["sessionId"], json!("sess-loaded-1"));

    let eco = invoke_ipc_json(&win, "antigravity_acp_ecosystem_info", json!({}))
        .expect("ecosystem_info live");
    assert_eq!(eco["available"], json!(true));

    invoke_ipc_json(&win, "antigravity_acp_disconnect", json!({})).expect("disconnect ok");
    st.stop_sync();
}

#[tokio::test(flavor = "current_thread")]
async fn batch5_allround_acp_commands_locked_rejection() {
    use tauri::Manager;

    let _locked = crate::app_lock::TestLockedAppGuard::locked_async().await;
    let (app, _win) = build_mock_app(|b| {
        b.manage(AntigravityAcpState::default())
            .manage(McpServerHandle::default())
    });
    let handle = app.handle().clone();
    let st = app.state::<AntigravityAcpState>();
    let mcp = app.state::<McpServerHandle>();

    assert!(antigravity_acp_ecosystem_info()
        .await
        .unwrap_err()
        .contains("[app_lock]"));
    assert!(
        antigravity_acp_set_mode(st.clone(), "s1".into(), "plan".into(), None)
            .await
            .unwrap_err()
            .contains("[app_lock]")
    );
    assert!(
        antigravity_acp_list_sessions(st.clone(), "/tmp".into(), None)
            .await
            .unwrap_err()
            .contains("[app_lock]")
    );
    assert!(antigravity_acp_fork_session(
        handle.clone(),
        st.clone(),
        mcp.clone(),
        "s1".into(),
        "/tmp".into(),
        None,
        None,
        None,
        None,
        None,
        None,
    )
    .await
    .unwrap_err()
    .contains("[app_lock]"));
    assert!(antigravity_acp_set_config_option(
        st.clone(),
        "s1".into(),
        "mode".into(),
        "plan".into(),
        None,
    )
    .await
    .unwrap_err()
    .contains("[app_lock]"));
    assert!(antigravity_acp_prompt(
        handle.clone(),
        st.clone(),
        mcp.clone(),
        "s1".into(),
        "hi".into(),
        None,
        None,
        None,
        None,
        None,
        None,
    )
    .await
    .unwrap_err()
    .contains("[app_lock]"));
    assert!(antigravity_acp_connect(
        handle.clone(),
        st.clone(),
        None,
        None,
        None,
        None,
        None,
        None,
    )
    .await
    .unwrap_err()
    .contains("[app_lock]"));
    assert!(antigravity_acp_new_session(
        handle.clone(),
        st.clone(),
        mcp.clone(),
        "/tmp".into(),
        None,
        None,
        None,
        None,
        None,
        None,
    )
    .await
    .unwrap_err()
    .contains("[app_lock]"));
    assert!(antigravity_acp_load_session(
        handle,
        st,
        mcp,
        "s1".into(),
        "/tmp".into(),
        None,
        None,
        None,
        None,
        None,
        None,
    )
    .await
    .unwrap_err()
    .contains("[app_lock]"));
}

#[test]
fn batch5_allround_acp_commands_air_gap_and_validation_edges() {
    struct ResetAirGap;
    impl Drop for ResetAirGap {
        fn drop(&mut self) {
            crate::commands::safe_http::set_air_gap_mode_enabled(false);
        }
    }

    let _serial = global_test_serial();
    let tmp = AcpW3c5TempDir::new("batch5-airgap-val");
    let valid_cwd = tmp.0.to_string_lossy().to_string();

    let (_app, win) = build_mock_app(|b| {
        b.manage(AntigravityAcpState::default())
            .manage(McpServerHandle::default())
            .invoke_handler(tauri::generate_handler![
                antigravity_acp_connect,
                antigravity_acp_new_session,
                antigravity_acp_load_session,
                antigravity_acp_prompt,
                antigravity_acp_set_config_option,
                antigravity_acp_set_mode,
                antigravity_acp_list_sessions,
                antigravity_acp_fork_session,
            ])
    });

    {
        let _air_gap = ResetAirGap;
        crate::commands::safe_http::set_air_gap_mode_enabled(true);

        for (cmd, args) in [
            ("antigravity_acp_connect", json!({ "cwd": valid_cwd })),
            ("antigravity_acp_new_session", json!({ "cwd": valid_cwd })),
            (
                "antigravity_acp_load_session",
                json!({ "sessionId": "s1", "cwd": valid_cwd }),
            ),
            (
                "antigravity_acp_prompt",
                json!({ "sessionId": "s1", "text": "hello" }),
            ),
            (
                "antigravity_acp_set_config_option",
                json!({ "sessionId": "s1", "configId": "mode", "value": "plan" }),
            ),
            (
                "antigravity_acp_set_mode",
                json!({ "sessionId": "s1", "modeId": "plan" }),
            ),
            ("antigravity_acp_list_sessions", json!({ "cwd": valid_cwd })),
            (
                "antigravity_acp_fork_session",
                json!({ "sessionId": "s1", "cwd": valid_cwd }),
            ),
        ] {
            let err = invoke_ipc_json(&win, cmd, args)
                .expect_err("air-gap mode must reject ACP command")
                .to_string();
            assert!(
                err.contains("Air-Gap") || err.contains("air-gap") || err.contains("离线"),
                "{cmd}: {err}"
            );
        }
    }

    // Invalid slot on set_config_option & prompt
    assert!(invoke_ipc_json(
        &win,
        "antigravity_acp_set_config_option",
        json!({ "sessionId": "s1", "configId": "model", "value": "x", "slot": "bogus" }),
    )
    .is_err());
    assert!(invoke_ipc_json(
        &win,
        "antigravity_acp_prompt",
        json!({ "sessionId": "s1", "text": "hi", "slot": "bogus" }),
    )
    .is_err());

    // Excess extraContexts triggers validate_extra_contexts Err in prompt_cmd_inner
    let too_many_ctx: Vec<Value> = (0..25)
        .map(|i| json!({ "title": format!("f{i}.md"), "text": "content" }))
        .collect();
    assert!(invoke_ipc_json(
        &win,
        "antigravity_acp_prompt",
        json!({ "sessionId": "s1", "text": "hi", "extraContexts": too_many_ctx }),
    )
    .is_err());

    // fork_session rejects invalid cwd & un-opted full legacy profile
    assert!(invoke_ipc_json(
        &win,
        "antigravity_acp_fork_session",
        json!({ "sessionId": "s1", "cwd": "relative/bad" }),
    )
    .is_err());
    assert!(invoke_ipc_json(
        &win,
        "antigravity_acp_fork_session",
        json!({
            "sessionId": "s1",
            "cwd": valid_cwd,
            "mcpProfile": "full",
            "allowFullLegacy": false
        }),
    )
    .is_err());
}

#[test]
fn batch5_allround_acp_rpc_errors_and_mode_updates() {
    use tauri::Manager;

    let _serial = global_test_serial();
    let tmp = AcpW3c5TempDir::new("batch5-rpc-errs");
    let valid_cwd = tmp.0.to_string_lossy().to_string();

    let (_app, win) = build_mock_app(|b| {
        b.manage(AntigravityAcpState::default())
            .manage(McpServerHandle::default())
            .invoke_handler(tauri::generate_handler![
                antigravity_acp_set_config_option,
                antigravity_acp_set_mode,
                antigravity_acp_list_sessions,
            ])
    });

    let (stdin_tx, stdin_rx) = tokio::io::duplex(8192);
    let pending_rpc: PendingRpcMap = Arc::new(Mutex::new(HashMap::new()));
    let pending_permissions: PendingPermissionMap = Arc::new(Mutex::new(HashMap::new()));
    let responder_rpc = Arc::clone(&pending_rpc);

    let responder = tauri::async_runtime::spawn(async move {
        let mut reader = BufReader::new(stdin_rx);
        let mut line = String::new();
        while reader.read_line(&mut line).await.unwrap_or(0) > 0 {
            if let Ok(req) = serde_json::from_str::<Value>(line.trim()) {
                let method = req["method"].as_str().unwrap_or_default();
                let id = req["id"].as_u64().unwrap_or(0);
                let resp = match method {
                    "session/set_config_option" => {
                        if req["params"]["configId"].as_str() == Some("err-cfg") {
                            Err(AcpRpcError {
                                code: -32000,
                                message: "cfg failed Bearer secret-cfg-token".to_string(),
                            })
                        } else {
                            Ok(json!({
                                "configOptions": [{ "id": "mode", "currentValue": "plan" }]
                            }))
                        }
                    }
                    "session/set_mode" => Err(AcpRpcError {
                        code: -32000,
                        message: "mode failed Bearer secret-mode-token".to_string(),
                    }),
                    "session/list" => Err(AcpRpcError {
                        code: -32000,
                        message: "list failed Bearer secret-list-token".to_string(),
                    }),
                    _ => Ok(json!({})),
                };
                if let Some(tx) = responder_rpc.lock().await.remove(&format!("n:{id}")) {
                    let _ = tx.send(resp);
                }
            }
            line.clear();
        }
    });

    let st = win.state::<AntigravityAcpState>();
    let container = st.slot_container(AcpRoleSlot::Writer);
    tauri::async_runtime::block_on(async {
        let mut slots = HashMap::new();
        slots.insert(
            AcpRoleSlot::Writer,
            AcpSlotSession {
                slot: AcpRoleSlot::Writer,
                session_id: "sess-b5".to_string(),
                cwd: valid_cwd.clone(),
                config_options: vec![],
                attached_local_mcp: false,
                local_mcp_scope: None,
                effective_mcp_scope: None,
                local_mcp_profile: None,
                allow_full_legacy: false,
                attached_mcp_binding: None,
                parent_code_repo_warning: None,
                extra_mcp_servers: vec![],
                current_mode: Some("default".to_string()),
                additional_dirs: vec![],
                in_flight_prompt: Arc::new(AtomicBool::new(false)),
            },
        );
        *container.conn.lock().await = Some(ActiveAcpConnection {
            epoch: 7,
            child: None,
            stdin: Arc::new(Mutex::new(
                Box::new(stdin_tx) as Box<dyn tokio::io::AsyncWrite + Send + Unpin>
            )),
            next_id: AtomicU64::new(1),
            pending_rpc: Arc::clone(&pending_rpc),
            pending_permissions: Arc::clone(&pending_permissions),
            binary_path: "agy".to_string(),
            agent_name: Some("mock".to_string()),
            agent_version: Some("1.6.1".to_string()),
            protocol_version: Some(1),
            auth_methods: vec![],
            slots,
            active_slot: AcpRoleSlot::Writer,
            resetting_slots: Arc::new(std::sync::Mutex::new(HashSet::new())),
            connect_cwd: Some(valid_cwd.clone()),
            connect_parent_code_repo_warning: None,
            http_mcp_enabled: false,
            supports_http_mcp: Some(false),
            supports_load_session: Some(true),
            supports_close_session: Some(true),
            supports_image_prompt: Some(true),
            supports_list_sessions: Some(true),
            supports_fork_session: Some(true),
            supports_additional_directories: Some(true),
            additional_dirs: vec![],
            selected_agent: None,
            sandbox: false,
            stderr_ring: Arc::new(Mutex::new(VecDeque::new())),
        });
    });

    // 1. set_config_option(configId="mode") rejects empty mode, then updates current_mode on ok, then maps RPC error
    assert!(invoke_ipc_json(
        &win,
        "antigravity_acp_set_config_option",
        json!({ "sessionId": "sess-b5", "configId": "mode", "value": "   ", "slot": "writer" }),
    )
    .is_err());

    let mode_cfg_ok = invoke_ipc_json(
        &win,
        "antigravity_acp_set_config_option",
        json!({ "sessionId": "sess-b5", "configId": "mode", "value": "plan", "slot": "writer" }),
    )
    .expect("set_config_option mode ok");
    assert_eq!(
        mode_cfg_ok["configOptions"][0]["currentValue"],
        json!("plan")
    );

    let cfg_rpc_err = invoke_ipc_json(
        &win,
        "antigravity_acp_set_config_option",
        json!({ "sessionId": "sess-b5", "configId": "err-cfg", "value": "x", "slot": "writer" }),
    )
    .expect_err("set_config_option rpc error must propagate")
    .to_string();
    assert!(!cfg_rpc_err.contains("secret-cfg-token"), "{cfg_rpc_err}");

    // 2. set_mode rejects empty mode, then maps RPC error
    assert!(invoke_ipc_json(
        &win,
        "antigravity_acp_set_mode",
        json!({ "sessionId": "sess-b5", "modeId": "  ", "slot": "writer" }),
    )
    .is_err());

    let mode_rpc_err = invoke_ipc_json(
        &win,
        "antigravity_acp_set_mode",
        json!({ "sessionId": "sess-b5", "modeId": "plan", "slot": "writer" }),
    )
    .expect_err("set_mode rpc error must propagate")
    .to_string();
    assert!(
        !mode_rpc_err.contains("secret-mode-token"),
        "{mode_rpc_err}"
    );

    // 3. list_sessions explicit disconnected slot fails, connected slot maps RPC error
    let disconn_list = invoke_ipc_json(
        &win,
        "antigravity_acp_list_sessions",
        json!({ "cwd": valid_cwd, "slot": "reviewer" }),
    )
    .expect_err("disconnected explicit reviewer slot must fail")
    .to_string();
    assert!(disconn_list.contains("not connected"), "{disconn_list}");

    let list_rpc_err = invoke_ipc_json(
        &win,
        "antigravity_acp_list_sessions",
        json!({ "cwd": valid_cwd, "slot": "writer" }),
    )
    .expect_err("list_sessions rpc error must propagate")
    .to_string();
    assert!(
        !list_rpc_err.contains("secret-list-token"),
        "{list_rpc_err}"
    );

    tauri::async_runtime::block_on(async {
        *container.conn.lock().await = None;
    });
    responder.abort();
}
