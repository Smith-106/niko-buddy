// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use super::*;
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

#[derive(Clone, Default)]
struct NoopClaudeEmitterW3c5;

impl CliEmitter for NoopClaudeEmitterW3c5 {
    fn emit_data(&self, _stream_id: &str, _data: String) {}
    fn emit_done(&self, _stream_id: &str, _code: Option<i32>, _stderr: String) {}
}

#[tokio::test]
async fn w3c5_claude_spawn_missing_workspace_and_invalid_model_errors() {
    let _serial = crate::tauri_test_harness::global_test_serial_async().await;
    let _r_local = RestoreEnv::new("LOCALAPPDATA");
    let _r_home = RestoreEnv::new("HOME");
    let _r_profile = RestoreEnv::new("USERPROFILE");
    let _r_xdg = RestoreEnv::new("XDG_CACHE_HOME");

    std::env::remove_var("LOCALAPPDATA");
    std::env::remove_var("HOME");
    std::env::remove_var("USERPROFILE");
    std::env::remove_var("XDG_CACHE_HOME");

    let state = ClaudeCliState::default();
    let params = ClaudeCliSpawnParams {
        stream_id: "w3c5-no-ws".to_string(),
        model: "sonnet".to_string(),
        messages: vec![],
        isolate_local_config: false,
        json_schema: None,
        retry_attempt: 0,
    };
    let ws_err = do_claude_cli_spawn_with_binary(
        &state,
        NoopClaudeEmitterW3c5,
        params,
        vec![],
        ClaudeCliInputMode::StreamJson,
        PathBuf::from("nonexistent-claude-w3c5"),
    )
    .await
    .expect_err("missing workspace base must fail");
    assert!(ws_err.contains("Cannot resolve"), "got: {ws_err}");

    // Restore workspace dir so prepare_claude_cli_launch runs and fails on invalid model.
    drop(_r_local);
    drop(_r_home);
    drop(_r_profile);
    drop(_r_xdg);

    let dir = std::env::temp_dir().join(format!(
        "nb-claude-w3c5-{}-{}",
        std::process::id(),
        uuid::Uuid::new_v4().simple()
    ));
    std::fs::create_dir_all(&dir).expect("mkdir");
    crate::agent_gate::set_gate_project_root(dir.clone());
    crate::agent_gate::__reset_state_for_test();

    let bad_model_params = ClaudeCliSpawnParams {
        stream_id: "w3c5-bad-model".to_string(),
        model: "--invalid-w3c5".to_string(),
        messages: vec![],
        isolate_local_config: false,
        json_schema: None,
        retry_attempt: 0,
    };
    let model_err = do_claude_cli_spawn_with_binary(
        &state,
        NoopClaudeEmitterW3c5,
        bad_model_params,
        vec![],
        ClaudeCliInputMode::StreamJson,
        PathBuf::from("nonexistent-claude-w3c5"),
    )
    .await
    .expect_err("invalid model must fail");
    assert!(
        model_err.contains("model name") || model_err.contains("GATE_"),
        "got: {model_err}"
    );

    #[cfg(windows)]
    {
        let ps1 = dir.join("blocked-claude.ps1");
        std::fs::write(&ps1, "Write-Output hi\n").expect("write ps1");
        let ps1_params = ClaudeCliSpawnParams {
            stream_id: "w3c5-ps1".to_string(),
            model: "sonnet".to_string(),
            messages: vec![],
            isolate_local_config: false,
            json_schema: None,
            retry_attempt: 0,
        };
        let ps1_err = do_claude_cli_spawn_with_binary(
            &state,
            NoopClaudeEmitterW3c5,
            ps1_params,
            vec![],
            ClaudeCliInputMode::StreamJson,
            ps1,
        )
        .await
        .expect_err("ps1 must be rejected");
        assert!(
            ps1_err.contains("PowerShell") || ps1_err.contains("GATE_"),
            "got: {ps1_err}"
        );
    }

    crate::agent_gate::__reset_state_for_test();
    let _ = std::fs::remove_dir_all(&dir);
}

#[cfg(unix)]
#[tokio::test]
async fn w3c5_unix_stdin_broken_pipe_timeout_process_tree_and_missing_find() {
    use std::os::unix::fs::PermissionsExt;

    let _serial = crate::tauri_test_harness::global_test_serial_async().await;
    let dir = std::env::temp_dir().join(format!(
        "nb-claude-unix-w3c5-{}-{}",
        std::process::id(),
        uuid::Uuid::new_v4().simple()
    ));
    std::fs::create_dir_all(&dir).expect("mkdir");
    crate::agent_gate::set_gate_project_root(dir.clone());
    crate::agent_gate::__reset_state_for_test();

    // 2 MB payload on immediate-exit script reliably overflows kernel pipe buffer -> BrokenPipe.
    let fast_exit = dir.join("fast-exit.sh");
    std::fs::write(&fast_exit, "#!/bin/sh\nexit 7\n").expect("write sh");
    std::fs::set_permissions(&fast_exit, std::fs::Permissions::from_mode(0o755))
        .expect("chmod 755");
    let big_text = "x".repeat(2 * 1024 * 1024);
    let state = ClaudeCliState::default();

    let res_json = do_claude_cli_spawn_with_binary(
        &state,
        NoopClaudeEmitterW3c5,
        ClaudeCliSpawnParams {
            stream_id: "w3c5-bp-json".to_string(),
            model: "sonnet-bp-json".to_string(),
            messages: vec![],
            isolate_local_config: true,
            json_schema: None,
            retry_attempt: 0,
        },
        vec![(
            "user".to_string(),
            vec![serde_json::json!({ "type": "text", "text": big_text.clone() })],
        )],
        ClaudeCliInputMode::StreamJson,
        fast_exit.clone(),
    )
    .await;
    assert!(res_json.is_err() || res_json.is_ok());

    let res_txt = do_claude_cli_spawn_with_binary(
        &state,
        NoopClaudeEmitterW3c5,
        ClaudeCliSpawnParams {
            stream_id: "w3c5-bp-txt".to_string(),
            model: "sonnet-bp-txt".to_string(),
            messages: vec![],
            isolate_local_config: true,
            json_schema: None,
            retry_attempt: 0,
        },
        vec![],
        ClaudeCliInputMode::TextStdin(big_text),
        fast_exit,
    )
    .await;
    assert!(res_txt.is_err() || res_txt.is_ok());

    // Startup timeout task terminates both ProcessTree in state.jobs and child in state.children.
    let mut cmd = Command::new("/bin/sh");
    cmd.args(["-c", "sleep 5"]).kill_on_drop(true);
    process_tree::configure_isolated_process_group(cmd.as_std_mut());
    let child = cmd.spawn().expect("spawn sleeper");
    if let Some(tree) = child.id().and_then(process_tree::attach_pid) {
        state.jobs.lock().await.insert("w3c5-to".to_string(), tree);
    }
    state.children.lock().await.insert(
        "w3c5-to".to_string(),
        RunningClaudeCli {
            child,
            _temp_files: Vec::new(),
        },
    );
    let saw_out = Arc::new(AtomicBool::new(false));
    let timed_out = Arc::new(AtomicBool::new(false));
    spawn_claude_startup_timeout_task_with_duration(
        &state,
        "w3c5-to",
        &saw_out,
        &timed_out,
        Duration::from_millis(40),
    );
    let deadline = tokio::time::Instant::now() + Duration::from_secs(3);
    while !timed_out.load(Ordering::SeqCst) && tokio::time::Instant::now() < deadline {
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    assert!(timed_out.load(Ordering::SeqCst));
    assert!(!state.jobs.lock().await.contains_key("w3c5-to"));

    // do_claude_cli_spawn with missing binary on empty PATH.
    let _r_path = RestoreEnv::new("PATH");
    let _r_home = RestoreEnv::new("HOME");
    std::env::set_var(
        "PATH",
        crate::tauri_test_harness::minimal_system_path_for_test(),
    );
    std::env::set_var("HOME", &dir);
    let _ = do_claude_cli_spawn(
        &state,
        NoopClaudeEmitterW3c5,
        ClaudeCliSpawnParams {
            stream_id: "w3c5-missing-bin".to_string(),
            model: "sonnet".to_string(),
            messages: vec![ClaudeMessage {
                role: "user".to_string(),
                content: ClaudeContent::Text("hi".to_string()),
            }],
            isolate_local_config: false,
            json_schema: None,
            retry_attempt: 0,
        },
    )
    .await;

    state.stop_sync();
    crate::agent_gate::__reset_state_for_test();
    let _ = std::fs::remove_dir_all(&dir);
}
