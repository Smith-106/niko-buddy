// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use super::*;

#[cfg(windows)]
#[test]
fn w3c7_windows_attach_pid_invalid_returns_none() {
    assert!(attach_pid(0).is_none());
    assert!(attach_pid(u32::MAX).is_none());
}

#[cfg(unix)]
#[tokio::test]
async fn w3c7_unix_process_tree_invalid_pids_and_terminate_async() {
    assert!(attach_pid(0).is_none());
    assert!(attach_pid(1).is_none());
    assert!(attach_pid((i32::MAX as u32).saturating_add(1)).is_none());

    let mut std_cmd = std::process::Command::new("/bin/sh");
    std_cmd
        .args(["-c", "sleep 30"])
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null());
    configure_isolated_process_group(&mut std_cmd);
    let mut child = std_cmd.spawn().expect("spawn isolated sleeper");
    let tree = attach_pid(child.id()).expect("valid isolated child attaches");
    tree.terminate_async().await;

    let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(3);
    loop {
        if matches!(child.try_wait(), Ok(Some(_))) {
            break;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "child should exit after terminate_async()"
        );
        tokio::time::sleep(std::time::Duration::from_millis(20)).await;
    }
}
