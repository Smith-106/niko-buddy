// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use super::*;

#[tokio::test]
async fn w3c3_run_cancellable_cancels_mid_flight_future() {
    let state = Arc::new(AntigravitySubagentState::default());
    let mut reg = state.register("run-mid-cancel-w3c3").expect("register");
    let canceller_state = Arc::clone(&state);
    let cancel_task = tokio::spawn(async move {
        tokio::time::sleep(Duration::from_millis(20)).await;
        canceller_state.cancel("run-mid-cancel-w3c3")
    });

    let err = tokio::time::timeout(
        Duration::from_secs(3),
        run_cancellable(std::future::pending::<u8>(), Some(&mut reg)),
    )
    .await
    .expect("timeout guard must not trigger")
    .expect_err("mid-flight cancel must return Err");
    assert!(err.contains("cancelled"), "got: {err}");
    assert!(cancel_task.await.expect("cancel task join"));
}

#[tokio::test]
async fn w3c3_do_antigravity_subagent_run_inner_validation_errors() {
    let state = AntigravitySubagentState::default();
    let base = |role: Option<&str>,
                task: &str,
                model: Option<&str>,
                effort: Option<&str>,
                run_id: Option<&str>,
                ws: Option<&str>| AntigravitySubagentRunInput {
        task: task.to_string(),
        role: role.map(str::to_string),
        workspace_path: ws.map(str::to_string),
        context_excerpt: None,
        model: model.map(str::to_string),
        effort: effort.map(str::to_string),
        sandbox: Some(true),
        timeout_secs: Some(15),
        run_id: run_id.map(str::to_string),
        state: &state,
        trusted_workspaces: None,
        active_project_root: None,
    };

    assert!(do_antigravity_subagent_run_inner(
        base(Some("hacker"), "ok", None, None, None, None),
        None
    )
    .await
    .is_err());
    assert!(
        do_antigravity_subagent_run_inner(base(None, "   ", None, None, None, None), None)
            .await
            .is_err()
    );
    assert!(do_antigravity_subagent_run_inner(
        base(None, "ok", Some("--bad"), None, None, None),
        None
    )
    .await
    .is_err());
    assert!(do_antigravity_subagent_run_inner(
        base(None, "ok", None, Some("ultra"), None, None),
        None
    )
    .await
    .is_err());
    assert!(do_antigravity_subagent_run_inner(
        base(None, "ok", None, None, Some("bad\0id"), None),
        None
    )
    .await
    .is_err());

    let dir = std::env::temp_dir().join(format!(
        "nb-subagent-untrusted-w3c3-{}-{}",
        std::process::id(),
        uuid::Uuid::new_v4().simple()
    ));
    std::fs::create_dir_all(&dir).expect("mkdir");
    let ws_err = do_antigravity_subagent_run_inner(
        base(None, "ok", None, None, None, Some(&dir.to_string_lossy())),
        None,
    )
    .await
    .expect_err("untrusted workspace must fail");
    assert!(ws_err.contains("WORKSPACE_UNTRUSTED"), "got: {ws_err}");

    let store = TrustedWorkspacesStore::in_memory_with_protected_dirs(vec![]);
    let _ = store.add_root(&dir.to_string_lossy()).expect("trust dir");
    assert!(assert_subagent_workspace_fs_scope(None, &store).is_ok());
    assert!(assert_subagent_workspace_fs_scope(Some("   "), &store).is_ok());
    assert!(assert_subagent_workspace_fs_scope(Some(&dir.to_string_lossy()), &store).is_ok());
    let _ = std::fs::remove_dir_all(&dir);
}

#[cfg(unix)]
#[tokio::test]
async fn w3c3_unix_execute_monitored_child_cancelled_mid_run() {
    use std::os::unix::fs::PermissionsExt;

    let dir = std::env::temp_dir().join(format!(
        "nb-subagent-cancel-w3c3-{}-{}",
        std::process::id(),
        uuid::Uuid::new_v4().simple()
    ));
    std::fs::create_dir_all(&dir).expect("mkdir");
    let script = dir.join("fake-agy-sleep.sh");
    std::fs::write(&script, b"#!/bin/sh\nexec sleep 10\n").expect("write script");
    std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o755)).expect("chmod");

    let state = Arc::new(AntigravitySubagentState::default());
    let mut reg = state.register("run-exec-cancel-w3c3").expect("register");
    let canceller = Arc::clone(&state);
    let cancel_task = tokio::spawn(async move {
        tokio::time::sleep(Duration::from_millis(40)).await;
        canceller.cancel("run-exec-cancel-w3c3")
    });

    let err = match tokio::time::timeout(
        Duration::from_secs(5),
        execute_monitored_child(
            Command::new(&script),
            15,
            Duration::from_secs(5),
            Some(&mut reg),
        ),
    )
    .await
    .expect("cancel must return promptly")
    {
        Err(e) => e,
        Ok(_) => panic!("cancelled child must return Err"),
    };
    assert!(err.contains("cancelled"), "got: {err}");
    assert!(cancel_task.await.expect("cancel task join"));

    let _ = std::fs::remove_dir_all(&dir);
}
