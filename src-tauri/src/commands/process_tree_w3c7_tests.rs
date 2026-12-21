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

#[cfg(unix)]
#[test]
fn w3c9_unix_process_tree_safety_guards_skip_own_and_non_isolated_pgid() {
    extern "C" {
        fn getpgid(pid: i32) -> i32;
    }

    struct ChildKillGuard(std::process::Child);
    impl Drop for ChildKillGuard {
        fn drop(&mut self) {
            let _ = self.0.kill();
            let _ = self.0.wait();
        }
    }

    let own_pgid = unsafe { getpgid(0) };
    assert!(own_pgid > 0, "getpgid(0) must succeed on Unix");

    // 1) Own process group must be rejected without signalling (L130-131, L149).
    if own_pgid > 1 {
        let mut own_tree = match attach_pid(own_pgid as u32) {
            Some(tree) => tree,
            None => panic!("own_pgid > 1 should attach structurally"),
        };
        assert!(own_tree.prepare_and_send_sigterm().is_none());
        own_tree.terminate();
    }

    // 2) Non-isolated child sharing own pgid must be rejected without signalling (L135-136, L149).
    let child = ChildKillGuard(
        std::process::Command::new("/bin/sh")
            .args(["-c", "sleep 30"])
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .spawn()
            .expect("spawn non-isolated sleeper"),
    );
    let child_pid = child.0.id();
    let child_pgid = unsafe { getpgid(child_pid as i32) };
    assert_eq!(
        child_pgid, own_pgid,
        "non-isolated child should inherit caller pgid"
    );
    assert_ne!(
        child_pgid, child_pid as i32,
        "non-isolated child must not lead its own pgid"
    );
    let mut child_tree = match attach_pid(child_pid) {
        Some(tree) => tree,
        None => panic!("valid child pid should attach structurally"),
    };
    assert!(child_tree.prepare_and_send_sigterm().is_none());
    child_tree.terminate();
}
