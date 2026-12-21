// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use super::*;

#[tokio::test]
async fn w3c2_subagent_rejects_disabled_sandbox_and_precancelled_registration() {
    let state = AntigravitySubagentState::default();

    let sandbox_err = do_antigravity_subagent_run_inner(
        AntigravitySubagentRunInput {
            role: Some("researcher".to_string()),
            task: "inspect module".to_string(),
            context_excerpt: None,
            workspace_path: None,
            model: None,
            effort: None,
            sandbox: Some(false),
            timeout_secs: Some(5),
            run_id: None,
            state: &state,
            trusted_workspaces: None,
            active_project_root: None,
        },
        None,
    )
    .await
    .unwrap_err();
    assert!(
        sandbox_err.contains("sandbox cannot be disabled"),
        "got: {sandbox_err}"
    );

    let mut reg = state.register("run-precancel-w3c2").unwrap();
    assert!(do_antigravity_subagent_cancel(&state, "run-precancel-w3c2")
        .await
        .unwrap());
    let cancel_err = run_cancellable(async { 42usize }, Some(&mut reg))
        .await
        .unwrap_err();
    assert!(
        cancel_err.to_ascii_lowercase().contains("cancel"),
        "got: {cancel_err}"
    );
}

#[cfg(unix)]
#[tokio::test]
async fn w3c2_subagent_unix_timeout_with_exec_sleep() {
    let state = AntigravitySubagentState::default();
    let dir = std::env::temp_dir().join(format!(
        "nb-subagent-w3c2-{}-{}",
        std::process::id(),
        uuid::Uuid::new_v4().simple()
    ));
    std::fs::create_dir_all(&dir).unwrap();
    let script = dir.join("fake-agy.sh");
    std::fs::write(&script, b"#!/bin/sh\nexec sleep 10\n").unwrap();
    use std::os::unix::fs::PermissionsExt;
    std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o755)).unwrap();

    let mut reg = state.register("run-timeout-w3c2".to_string()).unwrap();
    let cmd = Command::new(&script);
    let res = tokio::time::timeout(
        Duration::from_secs(10),
        execute_monitored_child(cmd, 0, Duration::from_millis(200), Some(&mut reg)),
    )
    .await
    .expect("outer timeout guard must not fire");
    let err = res.err().expect("expected timeout error");
    assert!(err.contains("timed out"), "got: {err}");

    let _ = std::fs::remove_dir_all(&dir);
}
