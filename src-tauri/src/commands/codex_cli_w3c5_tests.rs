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

struct NoopEmitterW3c5;

impl CodexEmitterDyn for NoopEmitterW3c5 {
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

#[test]
fn w3c5_combine_io_errors_covers_all_four_arms() {
    assert_eq!(combine_io_errors(None, None), None);
    assert_eq!(
        combine_io_errors(Some("out".to_string()), None).as_deref(),
        Some("out")
    );
    assert_eq!(
        combine_io_errors(None, Some("wait".to_string())).as_deref(),
        Some("wait")
    );
    assert_eq!(
        combine_io_errors(Some("out".to_string()), Some("wait".to_string())).as_deref(),
        Some("out; wait")
    );
}

#[tokio::test]
async fn w3c5_do_codex_cli_detect_from_missing_binary() {
    let local_cfg = LocalCliConfigInfo {
        model: Some("gpt-5".to_string()),
    };
    let res = do_codex_cli_detect_from(
        local_cfg,
        Err("`codex` not found on PATH".to_string()),
        Duration::from_secs(1),
    )
    .await;
    assert!(!res.installed);
    assert_eq!(res.version, None);
    assert_eq!(res.path, None);
    assert_eq!(res.model.as_deref(), Some("gpt-5"));
    assert!(res.error.unwrap_or_default().contains("not found"));
}

#[tokio::test]
async fn w3c5_codex_spawn_with_bin_fails_closed_without_workspace_base() {
    let _serial = crate::tauri_test_harness::global_test_serial_async().await;
    let _r_local = RestoreEnv::new("LOCALAPPDATA");
    let _r_home = RestoreEnv::new("HOME");
    let _r_profile = RestoreEnv::new("USERPROFILE");
    let _r_xdg = RestoreEnv::new("XDG_CACHE_HOME");

    std::env::remove_var("LOCALAPPDATA");
    std::env::remove_var("HOME");
    std::env::remove_var("USERPROFILE");
    std::env::remove_var("XDG_CACHE_HOME");

    let state = CodexCliState::default();
    let err = do_codex_cli_spawn_with_bin(
        &state,
        Arc::new(NoopEmitterW3c5),
        "s-no-ws-w3c5".to_string(),
        "gpt-5".to_string(),
        "hello".to_string(),
        false,
        None,
        std::path::PathBuf::from("nonexistent-codex-w3c5"),
    )
    .await
    .expect_err("missing workspace base must fail closed");
    assert!(err.contains("Cannot resolve"), "got: {err}");
}

#[tokio::test]
async fn w3c5_codex_spawn_with_bin_large_prompt_on_immediate_exit() {
    let _serial = crate::tauri_test_harness::global_test_serial_async().await;
    let dir = std::env::temp_dir().join(format!(
        "nb-codex-w3c5-{}-{}",
        std::process::id(),
        uuid::Uuid::new_v4().simple()
    ));
    std::fs::create_dir_all(&dir).expect("mkdir");
    crate::agent_gate::set_gate_project_root(dir.clone());
    crate::agent_gate::__reset_state_for_test();

    #[cfg(windows)]
    let fast_exit = {
        let p = dir.join("fast_exit.cmd");
        std::fs::write(&p, "@echo off\r\nexit /b 1\r\n").expect("write cmd");
        p
    };
    #[cfg(not(windows))]
    let fast_exit = {
        use std::os::unix::fs::PermissionsExt;
        let p = dir.join("fast_exit.sh");
        std::fs::write(&p, "#!/bin/sh\nexit 1\n").expect("write sh");
        std::fs::set_permissions(&p, std::fs::Permissions::from_mode(0o755)).expect("chmod 755");
        p
    };

    let state = CodexCliState::default();
    let big_prompt = "a".repeat(2 * 1024 * 1024);
    let _ = do_codex_cli_spawn_with_bin(
        &state,
        Arc::new(NoopEmitterW3c5),
        "s-fast-exit-w3c5".to_string(),
        String::new(),
        big_prompt,
        false,
        Some(1),
        fast_exit,
    )
    .await;

    state.stop_sync();
    crate::agent_gate::__reset_state_for_test();
    let _ = std::fs::remove_dir_all(&dir);
}

#[cfg(unix)]
#[tokio::test]
async fn w3c5_unix_probe_non_exec_and_spawn_attaches_process_tree_and_kills() {
    use std::os::unix::fs::PermissionsExt;

    let _serial = crate::tauri_test_harness::global_test_serial_async().await;
    let dir = std::env::temp_dir().join(format!(
        "nb-codex-unix-w3c5-{}-{}",
        std::process::id(),
        uuid::Uuid::new_v4().simple()
    ));
    std::fs::create_dir_all(&dir).expect("mkdir");
    crate::agent_gate::set_gate_project_root(dir.clone());
    crate::agent_gate::__reset_state_for_test();

    // 0644 non-executable script triggers permission-denied spawn error.
    let noexec = dir.join("codex-noexec");
    std::fs::write(&noexec, "#!/bin/sh\necho 1.0\n").expect("write noexec");
    std::fs::set_permissions(&noexec, std::fs::Permissions::from_mode(0o644)).expect("chmod 644");
    let noexec_res = probe_codex_version_with_timeout(&noexec, None, Duration::from_secs(2)).await;
    assert!(!noexec_res.installed);
    assert!(noexec_res
        .error
        .unwrap_or_default()
        .contains("Failed to spawn `codex`"));

    // 0755 executable script verifies version probe and spawn + process_tree attach + kill.
    let exec_ok = dir.join("codex-ok");
    std::fs::write(&exec_ok, "#!/bin/sh\necho codex-w3c5-1.0\n").expect("write exec");
    std::fs::set_permissions(&exec_ok, std::fs::Permissions::from_mode(0o755)).expect("chmod 755");
    let ok_res = probe_codex_version_with_timeout(&exec_ok, None, Duration::from_secs(2)).await;
    assert!(ok_res.installed);
    assert_eq!(ok_res.version.as_deref(), Some("codex-w3c5-1.0"));

    let sleeper = dir.join("codex-sleep");
    std::fs::write(&sleeper, "#!/bin/sh\ncat >/dev/null\nsleep 10\n").expect("write sleeper");
    std::fs::set_permissions(&sleeper, std::fs::Permissions::from_mode(0o755)).expect("chmod 755");

    let state = CodexCliState::default();
    do_codex_cli_spawn_with_bin(
        &state,
        Arc::new(NoopEmitterW3c5),
        "s-unix-job-w3c5".to_string(),
        String::new(),
        "keep alive".to_string(),
        true,
        Some(1),
        sleeper,
    )
    .await
    .expect("unix spawn sleeper ok");
    assert!(state.jobs.lock().await.contains_key("s-unix-job-w3c5"));
    do_codex_cli_kill(&state, "s-unix-job-w3c5")
        .await
        .expect("kill ok");
    assert!(!state.jobs.lock().await.contains_key("s-unix-job-w3c5"));

    crate::agent_gate::__reset_state_for_test();
    let _ = std::fs::remove_dir_all(&dir);
}
