// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use super::*;

struct NoopCodexEmitter;

impl CodexEmitterDyn for NoopCodexEmitter {
    fn emit_data_dyn(&self, _stream_id: &str, _data: String) {}
    fn emit_done_dyn(
        &self,
        _stream_id: &str,
        _code: Option<i32>,
        _stderr: String,
        _stdout: String,
    ) {
    }
}

#[tokio::test]
async fn w3c2_codex_spawn_rejects_empty_prompt_and_bad_binary() {
    let _serial = crate::tauri_test_harness::global_test_serial_async().await;
    let dir = std::env::temp_dir().join(format!(
        "nb-codex-w3c2-{}-{}",
        std::process::id(),
        uuid::Uuid::new_v4().simple()
    ));
    std::fs::create_dir_all(&dir).unwrap();
    crate::agent_gate::set_gate_project_root(dir.clone());
    crate::agent_gate::__reset_state_for_test();

    let state = CodexCliState::default();
    let emitter: Arc<dyn CodexEmitterDyn> = Arc::new(NoopCodexEmitter);

    let empty_err = do_codex_cli_spawn_with_bin(
        &state,
        Arc::clone(&emitter),
        "s-empty".to_string(),
        "gpt-5".to_string(),
        "   ".to_string(),
        false,
        None,
        std::path::PathBuf::from("nonexistent-codex-w3c2-bin"),
    )
    .await
    .unwrap_err();
    assert!(empty_err.contains("No prompt"), "got: {empty_err}");

    let bad_bin_err = do_codex_cli_spawn_with_bin(
        &state,
        emitter,
        "s-bad".to_string(),
        "gpt-5".to_string(),
        "hello codex".to_string(),
        true,
        Some(1),
        std::path::PathBuf::from("/nonexistent-codex-w3c2-dir/codex"),
    )
    .await
    .unwrap_err();
    assert!(
        bad_bin_err.contains("Failed to spawn codex") || bad_bin_err.contains("GATE_"),
        "got: {bad_bin_err}"
    );

    crate::agent_gate::__reset_state_for_test();
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn w3c4_codex_detect_unlocked_ipc_and_spawn_paths() {
    use crate::tauri_test_harness::{build_mock_app, global_test_serial, invoke_ipc_json};

    struct ResetAppLockOnDrop;
    impl Drop for ResetAppLockOnDrop {
        fn drop(&mut self) {
            crate::app_lock::__set_unlocked_for_test(false);
        }
    }

    let _serial = global_test_serial();
    let _reset_lock = ResetAppLockOnDrop;
    crate::app_lock::__set_unlocked_for_test(true);

    let (_app, win) = build_mock_app(|b| {
        b.manage(CodexCliState::default())
            .invoke_handler(tauri::generate_handler![codex_cli_detect])
    });

    let det = invoke_ipc_json(&win, "codex_cli_detect", serde_json::json!({}))
        .expect("codex_cli_detect unlocked ipc ok");
    assert!(det.get("installed").is_some());
}

#[tokio::test]
async fn w3c4_codex_spawn_gate_breaker_non_empty_entry_and_timeout_kill() {
    let _serial = crate::tauri_test_harness::global_test_serial_async().await;
    let dir = std::env::temp_dir().join(format!(
        "nb-codex-w3c4-{}-{}",
        std::process::id(),
        uuid::Uuid::new_v4().simple()
    ));
    std::fs::create_dir_all(&dir).expect("mkdir");
    crate::agent_gate::set_gate_project_root(dir.clone());
    crate::agent_gate::__reset_state_for_test();

    let state = CodexCliState::default();
    let emitter: Arc<dyn CodexEmitterDyn> = Arc::new(NoopCodexEmitter);

    // Non-empty prompt enters do_codex_cli_spawn -> find_codex_command(); invalid model prevents
    // executing a real binary even when codex happens to be installed on PATH.
    let spawn_res = do_codex_cli_spawn(
        &state,
        crate::commands::codex_cli::w3c2_tests::DummyCloneEmitter,
        "s-entry".to_string(),
        "--invalid-w3c4-model".to_string(),
        "hello codex".to_string(),
        false,
        None,
    )
    .await;
    assert!(spawn_res.is_err());

    // Windows: cover build_safe_cli_command error branch for direct .ps1 rejection
    // before tripping the persistent agent_gate loop breaker below.
    #[cfg(windows)]
    {
        let ps1 = dir.join("blocked-codex.ps1");
        std::fs::write(&ps1, "Write-Output hi\n").expect("write ps1");
        let ps1_err = do_codex_cli_spawn_with_bin(
            &state,
            Arc::clone(&emitter),
            "s-ps1".to_string(),
            "gpt-5".to_string(),
            "ps1-reject-w3c4".to_string(),
            false,
            Some(1),
            ps1,
        )
        .await
        .expect_err("ps1 must be rejected");
        assert!(ps1_err.contains("PowerShell"), "got: {ps1_err}");
    }

    // Trip the 3-in-60s agent_gate loop breaker to cover the `!gate.may_proceed()` branch.
    let mut saw_gate_err = false;
    for idx in 0..5 {
        let err = do_codex_cli_spawn_with_bin(
            &state,
            Arc::clone(&emitter),
            format!("s-gate-{idx}"),
            "gpt-5".to_string(),
            "loop-breaker-w3c4".to_string(),
            false,
            Some(1),
            std::path::PathBuf::from("/nonexistent-codex-w3c4-dir/codex"),
        )
        .await
        .expect_err("spawn must fail");
        if err.contains("GATE_") {
            saw_gate_err = true;
            break;
        }
    }
    assert!(
        saw_gate_err,
        "repeated identical spawns must trip agent_gate"
    );

    // Exercise timeout task removing and killing an active child process.
    #[cfg(unix)]
    let mut sleeper_cmd = {
        let mut c = Command::new("sleep");
        c.arg("5");
        c
    };
    #[cfg(windows)]
    let mut sleeper_cmd = {
        let mut c = Command::new("cmd");
        c.args(["/C", "ping", "-n", "6", "127.0.0.1", ">nul"]);
        c
    };
    sleeper_cmd.kill_on_drop(true);
    let child = sleeper_cmd.spawn().expect("spawn sleeper");
    state
        .children
        .lock()
        .await
        .insert("s-timeout-w3c4".to_string(), child);
    let timed_out = Arc::new(AtomicBool::new(false));
    spawn_codex_timeout_task(&state, "s-timeout-w3c4", 0, &timed_out);
    let deadline = tokio::time::Instant::now() + Duration::from_secs(3);
    while !timed_out.load(Ordering::SeqCst) && tokio::time::Instant::now() < deadline {
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    assert!(timed_out.load(Ordering::SeqCst), "timeout task should fire");

    crate::agent_gate::__reset_state_for_test();
    let _ = std::fs::remove_dir_all(&dir);
}

#[derive(Clone)]
struct DummyCloneEmitter;

impl CodexEmitter for DummyCloneEmitter {
    fn emit_data(&self, _stream_id: &str, _data: String) {}
    fn emit_done(&self, _stream_id: &str, _code: Option<i32>, _stderr: String, _stdout: String) {}
}
