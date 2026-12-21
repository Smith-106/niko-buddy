// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use super::*;
use crate::tauri_test_harness::{build_mock_app, global_test_serial, invoke_ipc_json};

struct SubagentTempDir(std::path::PathBuf);

impl SubagentTempDir {
    fn new(tag: &str) -> Self {
        let path = std::env::temp_dir().join(format!(
            "nb-subagent-w3c5-{tag}-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(&path).expect("mkdir");
        Self(path)
    }
}

impl Drop for SubagentTempDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

#[test]
fn w3c5_antigravity_subagent_run_ipc_reaches_body_with_trusted_store() {
    let _serial = global_test_serial();
    let tmp = SubagentTempDir::new("ipc");
    let trusted_dir = tmp.0.join("trusted");
    let untrusted_dir = tmp.0.join("untrusted");
    std::fs::create_dir_all(&trusted_dir).expect("mkdir trusted");
    std::fs::create_dir_all(&untrusted_dir).expect("mkdir untrusted");

    let store = Arc::new(TrustedWorkspacesStore::in_memory_with_protected_dirs(
        vec![],
    ));
    let _ = store
        .add_root(&trusted_dir.to_string_lossy())
        .expect("trust dir");

    let (_app, win) = build_mock_app(|b| {
        b.manage(AntigravitySubagentState::default())
            .manage(Arc::clone(&store))
            .invoke_handler(tauri::generate_handler![
                antigravity_subagent_run,
                antigravity_subagent_cancel,
            ])
    });

    // 1) workspace_path = None -> reaches do_antigravity_subagent_run and rejects sandbox=false.
    let err_sandbox = invoke_ipc_json(
        &win,
        "antigravity_subagent_run",
        serde_json::json!({
            "task": "review",
            "role": "reviewer",
            "sandbox": false
        }),
    )
    .expect_err("sandbox=false must fail")
    .to_string();
    assert!(err_sandbox.contains("sandbox"), "got: {err_sandbox}");

    // 2) workspace_path in trusted store -> bypasses fs_scope deny, reaches validation inside do_antigravity_subagent_run.
    let err_model = invoke_ipc_json(
        &win,
        "antigravity_subagent_run",
        serde_json::json!({
            "task": "review",
            "role": "reviewer",
            "workspacePath": trusted_dir.to_string_lossy(),
            "model": "--inject-w3c5",
            "sandbox": true
        }),
    )
    .expect_err("bad model must fail")
    .to_string();
    assert!(err_model.contains("model slug"), "got: {err_model}");

    // 3) workspace_path outside trusted store -> hits fs_scope::assert_path in assert_subagent_workspace_fs_scope.
    let err_untrusted = invoke_ipc_json(
        &win,
        "antigravity_subagent_run",
        serde_json::json!({
            "task": "review",
            "role": "reviewer",
            "workspacePath": untrusted_dir.to_string_lossy(),
            "sandbox": true
        }),
    )
    .expect_err("untrusted dir must fail")
    .to_string();
    assert!(
        err_untrusted.contains("WORKSPACE_UNTRUSTED") || err_untrusted.contains("FS_SCOPE_DENIED"),
        "got: {err_untrusted}"
    );
}

#[cfg(unix)]
#[tokio::test]
async fn w3c5_unix_subagent_run_inner_env_and_missing_agy_lookup() {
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
    let tmp = SubagentTempDir::new("unix-inner");
    let ws = tmp.0.join("ws");
    std::fs::create_dir_all(&ws).expect("mkdir ws");
    let fake_agy = tmp.0.join("fake-agy.sh");
    std::fs::write(
        &fake_agy,
        "#!/bin/sh\nprintf '{\"status\":\"SUCCESS\",\"response\":\"ok-w3c5\"}\\n'\n",
    )
    .expect("write fake agy");
    std::fs::set_permissions(&fake_agy, std::fs::Permissions::from_mode(0o755)).expect("chmod 755");

    let store = Arc::new(TrustedWorkspacesStore::in_memory_with_protected_dirs(
        vec![],
    ));
    let _ = store.add_root(&ws.to_string_lossy()).expect("trust ws");
    let state = AntigravitySubagentState::default();

    let ok = do_antigravity_subagent_run_inner(
        AntigravitySubagentRunInput {
            task: "analyze".to_string(),
            role: Some("reviewer".to_string()),
            workspace_path: Some(ws.to_string_lossy().into_owned()),
            context_excerpt: None,
            model: None,
            effort: None,
            sandbox: Some(true),
            timeout_secs: Some(15),
            run_id: Some("w3c5-unix-run".to_string()),
            state: &state,
            trusted_workspaces: Some(Arc::clone(&store)),
            active_project_root: None,
        },
        Some(&fake_agy),
    )
    .await
    .expect("fake agy run succeeds");
    assert!(ok.ok);
    assert_eq!(ok.response, "ok-w3c5");

    // bin_override = None exercises run_cancellable(find_agy_command(), ...).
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
    std::env::set_var("HOME", &tmp.0);
    let _ = do_antigravity_subagent_run_inner(
        AntigravitySubagentRunInput {
            task: "lookup".to_string(),
            role: Some("researcher".to_string()),
            workspace_path: Some(ws.to_string_lossy().into_owned()),
            context_excerpt: None,
            model: None,
            effort: None,
            sandbox: Some(true),
            timeout_secs: Some(15),
            run_id: Some("w3c5-unix-find".to_string()),
            state: &state,
            trusted_workspaces: Some(store),
            active_project_root: None,
        },
        None,
    )
    .await;
}

#[cfg(unix)]
#[tokio::test]
async fn w3c6_unix_subagent_bad_cwd_missing_bin_and_pre_cancelled_exec() {
    let _serial = crate::tauri_test_harness::global_test_serial_async().await;
    let tmp = SubagentTempDir::new("w3c6-unix");
    let ws = tmp.0.join("ws");
    std::fs::create_dir_all(&ws).expect("mkdir ws");
    let file_not_dir = tmp.0.join("not-a-dir.txt");
    std::fs::write(&file_not_dir, b"x").expect("write file");
    let missing_bin = tmp.0.join("definitely-missing-agy-w3c6");

    let store = Arc::new(TrustedWorkspacesStore::in_memory_with_protected_dirs(
        vec![],
    ));
    let _ = store.add_root(&ws.to_string_lossy()).expect("trust ws");
    let state = AntigravitySubagentState::default();

    // 1) L911: resolve_subagent_cwd error propagates through run_cancellable.
    let cwd_err = do_antigravity_subagent_run_inner(
        AntigravitySubagentRunInput {
            task: "check".to_string(),
            role: Some("reviewer".to_string()),
            workspace_path: Some(file_not_dir.to_string_lossy().into_owned()),
            context_excerpt: None,
            model: None,
            effort: None,
            sandbox: Some(true),
            timeout_secs: Some(10),
            run_id: Some("w3c6-bad-cwd".to_string()),
            state: &state,
            trusted_workspaces: Some(Arc::clone(&store)),
            active_project_root: None,
        },
        Some(&missing_bin),
    )
    .await
    .expect_err("non-directory workspace must fail");
    assert!(!cwd_err.is_empty());

    // 2) L952: missing bin_override fails execute_monitored_child spawn.
    let spawn_err = do_antigravity_subagent_run_inner(
        AntigravitySubagentRunInput {
            task: "check".to_string(),
            role: Some("reviewer".to_string()),
            workspace_path: Some(ws.to_string_lossy().into_owned()),
            context_excerpt: None,
            model: None,
            effort: None,
            sandbox: Some(true),
            timeout_secs: Some(10),
            run_id: Some("w3c6-missing-bin".to_string()),
            state: &state,
            trusted_workspaces: Some(store),
            active_project_root: None,
        },
        Some(&missing_bin),
    )
    .await
    .expect_err("missing bin must fail spawn");
    assert!(spawn_err.contains("Failed to spawn"), "got: {spawn_err}");

    // 3) Pre-cancelled registration aborts immediately in execute_monitored_child (L760-762).
    let mut reg = state.register("w3c6-pre-spawn-cancel").expect("register");
    assert!(state.cancel("w3c6-pre-spawn-cancel"));
    let mut cmd = Command::new("/bin/sh");
    cmd.args(["-c", "sleep 5"]);
    let cancel_err =
        match execute_monitored_child(cmd, 5, Duration::from_secs(5), Some(&mut reg)).await {
            Ok(_) => panic!("cancelled registration must abort immediately"),
            Err(err) => err,
        };
    assert!(cancel_err.contains("cancelled"), "got: {cancel_err}");
    drop(reg);
    state.stop_sync();
}

#[cfg(unix)]
#[tokio::test]
async fn w3c7_unix_subagent_timeout_mid_run_cancel_and_active_root_run() {
    use std::os::unix::fs::PermissionsExt;

    let _serial = crate::tauri_test_harness::global_test_serial_async().await;
    let tmp = SubagentTempDir::new("w3c7-subagent");
    let ws = tmp.0.join("ws");
    std::fs::create_dir_all(&ws).expect("mkdir ws");

    // 1) execute_monitored_child timeout path (L828-834).
    let mut cmd_to = Command::new("/bin/sh");
    cmd_to.args(["-c", "sleep 5"]);
    let to_err = match execute_monitored_child(cmd_to, 1, Duration::from_millis(80), None).await {
        Ok(_) => panic!("slow child must time out"),
        Err(e) => e,
    };
    assert!(to_err.contains("timed out"), "got: {to_err}");

    // 2) execute_monitored_child mid-run cancellation path (L824-827).
    let state = AntigravitySubagentState::default();
    let mut reg = state.register("w3c7-live-cancel").expect("register");
    let mut cmd_cancel = Command::new("/bin/sh");
    cmd_cancel.args(["-c", "sleep 5"]);
    let (exec_res, cancelled) = tokio::join!(
        execute_monitored_child(cmd_cancel, 5, Duration::from_secs(5), Some(&mut reg)),
        async {
            tokio::time::sleep(Duration::from_millis(40)).await;
            state.cancel("w3c7-live-cancel")
        }
    );
    let cancel_err = match exec_res {
        Ok(_) => panic!("cancelled live child must abort"),
        Err(e) => e,
    };
    assert!(cancel_err.contains("cancelled"), "got: {cancel_err}");
    assert!(cancelled);
    drop(reg);

    // 3) Run via active_project_root (without trusted_workspaces) with model/effort/context_excerpt.
    let fake_agy = tmp.0.join("fake-agy-w3c7.sh");
    std::fs::write(
        &fake_agy,
        "#!/bin/sh\nprintf '{\"status\":\"SUCCESS\",\"response\":\"w3c7-ok\"}\\n'\n",
    )
    .expect("write fake agy");
    std::fs::set_permissions(&fake_agy, std::fs::Permissions::from_mode(0o755)).expect("chmod 755");
    let ok = do_antigravity_subagent_run_inner(
        AntigravitySubagentRunInput {
            task: "verify".to_string(),
            role: Some("architect".to_string()),
            workspace_path: Some(ws.to_string_lossy().into_owned()),
            context_excerpt: Some("excerpt".to_string()),
            model: Some("gemini-2.5-pro".to_string()),
            effort: Some("high".to_string()),
            sandbox: Some(true),
            timeout_secs: Some(15),
            run_id: None,
            state: &state,
            trusted_workspaces: None,
            active_project_root: Some(&ws),
        },
        Some(&fake_agy),
    )
    .await
    .expect("active_project_root run ok");
    assert!(ok.ok);
    assert_eq!(ok.response, "w3c7-ok");

    state.stop_sync();
}

#[cfg(unix)]
#[tokio::test]
async fn w3c9_unix_subagent_missing_agy_with_empty_env_fails() {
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

    let _serial = crate::tauri_test_harness::global_test_serial_async().await;
    let _r_path = RestoreEnv::new("PATH");
    let _r_home = RestoreEnv::new("HOME");
    let _r_shell = RestoreEnv::new("SHELL");

    let tmp = SubagentTempDir::new("w3c9-empty-env");
    let empty_bin = tmp.0.join("empty-bin");
    let ws = tmp.0.join("ws");
    std::fs::create_dir_all(&empty_bin).expect("mkdir empty_bin");
    std::fs::create_dir_all(&ws).expect("mkdir ws");
    let min_path = crate::tauri_test_harness::minimal_system_path_for_test();
    let mut paths = vec![empty_bin.clone()];
    paths.extend(std::env::split_paths(&min_path));
    std::env::set_var("PATH", std::env::join_paths(paths).expect("join PATH"));
    std::env::set_var("HOME", &tmp.0);
    std::env::set_var("SHELL", tmp.0.join("nonexistent-shell-w3c9"));

    let store = Arc::new(TrustedWorkspacesStore::in_memory_with_protected_dirs(
        vec![],
    ));
    let _ = store.add_root(&ws.to_string_lossy()).expect("trust ws");
    let state = AntigravitySubagentState::default();

    let err = do_antigravity_subagent_run_inner(
        AntigravitySubagentRunInput {
            task: "lookup".to_string(),
            role: Some("researcher".to_string()),
            workspace_path: Some(ws.to_string_lossy().into_owned()),
            context_excerpt: None,
            model: None,
            effort: None,
            sandbox: Some(true),
            timeout_secs: Some(10),
            run_id: Some("w3c9-missing-agy".to_string()),
            state: &state,
            trusted_workspaces: Some(store),
            active_project_root: None,
        },
        None,
    )
    .await
    .expect_err("missing agy with empty env must fail");
    let lower = err.to_ascii_lowercase();
    assert!(
        lower.contains("agy") || lower.contains("antigravity"),
        "got: {err}"
    );
    state.stop_sync();
}

#[cfg(unix)]
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn w3c9_unix_execute_monitored_child_post_spawn_cancel_race_guard() {
    struct Cleanup<'a>(&'a AntigravitySubagentState);
    impl Drop for Cleanup<'_> {
        fn drop(&mut self) {
            self.0.stop_sync();
        }
    }

    let state = Arc::new(AntigravitySubagentState::default());
    let _cleanup = Cleanup(&state);

    for idx in 0..20 {
        let run_id = format!("w3c9-cancel-race-{idx}");
        let mut reg = state.register(&run_id).expect("register");
        let start = Arc::new(tokio::sync::Notify::new());
        let start_wait = Arc::clone(&start);
        let canceller = Arc::clone(&state);
        let cancel_id = run_id.clone();
        let cancel_task = tokio::spawn(async move {
            start_wait.notified().await;
            canceller.cancel(&cancel_id)
        });

        let mut cmd = Command::new("/bin/sh");
        cmd.args(["-c", "sleep 30"]);
        start.notify_one();
        let err =
            match execute_monitored_child(cmd, 10, Duration::from_secs(10), Some(&mut reg)).await {
                Ok(_) => panic!("sleep child must be cancelled before completing"),
                Err(e) => e,
            };
        assert!(err.contains("cancelled"), "got: {err}");
        let _ = cancel_task.await;
        drop(reg);
    }
}
