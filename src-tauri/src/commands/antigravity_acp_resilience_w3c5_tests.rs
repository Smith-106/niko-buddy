// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use super::*;

fn poison_std_mutex<T: Send + 'static>(mutex: Arc<StdMutex<T>>) {
    let cloned = Arc::clone(&mutex);
    let _ = std::thread::spawn(move || {
        let _guard = cloned.lock().unwrap();
        panic!("intentional w3c5 poison");
    })
    .join();
    assert!(mutex.is_poisoned());
}

#[test]
fn w3c5_refresh_cooldown_remaining_none_and_poison_recovery() {
    let cooldown = RefreshCooldown::new(Duration::from_secs(5));
    let t0 = Instant::now();
    assert_eq!(cooldown.try_acquire_at(AcpRoleSlot::Writer, t0), Ok(()));
    assert_eq!(
        cooldown.remaining_at(AcpRoleSlot::Writer, t0 + Duration::from_secs(6)),
        None
    );

    let poisoned_cd = Arc::new(RefreshCooldown::new(Duration::from_secs(5)));
    {
        let cd_clone = Arc::clone(&poisoned_cd);
        let _ = std::thread::spawn(move || {
            let _g = cd_clone.last_attempts.lock().unwrap();
            panic!("poison refresh cooldown");
        })
        .join();
    }
    assert!(poisoned_cd.last_attempts.is_poisoned());
    assert_eq!(
        poisoned_cd.remaining_at(AcpRoleSlot::Writer, Instant::now()),
        None
    );
    poisoned_cd.clear(AcpRoleSlot::Writer);
    poisoned_cd.clear_all();
    assert_eq!(
        poisoned_cd.try_acquire_at(AcpRoleSlot::Reviewer, t0),
        Ok(())
    );
    assert!(poisoned_cd
        .remaining_at(AcpRoleSlot::Reviewer, t0)
        .is_some());
}

#[test]
fn w3c5_slot_runtime_poison_recovery_on_clear_and_exit_reason() {
    let rt = Arc::new(SlotRuntime::default());
    {
        let rt_clone = Arc::clone(&rt);
        let _ = std::thread::spawn(move || {
            let _g = rt_clone.resumable.lock().unwrap();
            panic!("poison resumable");
        })
        .join();
    }
    {
        let rt_clone = Arc::new(SlotRuntime::default());
        let rt_clone_ref = Arc::clone(&rt_clone);
        let _ = std::thread::spawn(move || {
            let _g = rt_clone_ref.last_exit_reason.lock().unwrap();
            panic!("poison last_exit_reason");
        })
        .join();
        assert!(rt_clone.last_exit_reason.is_poisoned());
        rt_clone.set_last_exit_reason(Some("crash".to_string()));
        assert_eq!(rt_clone.last_exit_reason().as_deref(), Some("crash"));
    }

    assert!(rt.resumable.is_poisoned());
    rt.clear_resumable();
    assert_eq!(rt.get_resumable(), None);
}

#[test]
fn w3c5_slot_container_epoch_mismatch_poison_and_contended_stop_sync() {
    let container: Arc<SlotConnectionContainer<&'static str>> =
        Arc::new(SlotConnectionContainer::new(AcpRoleSlot::Writer));
    let ep = container.bump_epoch();

    // Poison exit_guard and exercise install_exit_guard_if_epoch mismatch + drop path.
    poison_std_mutex(Arc::clone(&container.exit_guard));
    assert!(!container.install_exit_guard_if_epoch(ep + 99, None));
    assert!(container.install_exit_guard_if_epoch(ep, None));

    // Contended async mutex: stop_sync_with must not block or panic, and still bumps epoch.
    let held = container.conn.try_lock().expect("lock uncontended conn");
    let before = container.current_epoch();
    let mut called = false;
    container.stop_sync_with(|_| called = true);
    assert!(!called);
    assert_eq!(container.current_epoch(), before + 1);
    drop(held);

    // Uncontended None conn: stop_sync_with leaves callback uncalled.
    container.stop_sync_with(|_| called = true);
    assert!(!called);
}

#[test]
fn w3c5_slot_pool_poison_recovery_active_slot_and_logical_connect() {
    let pool: Arc<AcpSlotPool<&'static str>> = Arc::new(AcpSlotPool::new());
    {
        let pool_clone = Arc::clone(&pool);
        let _ = std::thread::spawn(move || {
            let _g = pool_clone.active_slot.lock().unwrap();
            panic!("poison active_slot");
        })
        .join();
    }
    {
        let pool_clone = Arc::clone(&pool);
        let _ = std::thread::spawn(move || {
            let _g = pool_clone.logical_connect.lock().unwrap();
            panic!("poison logical_connect");
        })
        .join();
    }

    assert!(pool.active_slot.is_poisoned());
    assert!(pool.logical_connect.is_poisoned());
    assert_eq!(pool.active_slot(), AcpRoleSlot::Writer);
    pool.set_active_slot(AcpRoleSlot::Architect);
    assert_eq!(pool.active_slot(), AcpRoleSlot::Architect);

    let cfg = LogicalConnectConfig {
        connect_cwd: Some("/novel".to_string()),
        connect_parent_code_repo_warning: None,
        http_mcp_enabled: true,
        ..Default::default()
    };
    assert_eq!(pool.logical_connect_config(), None);
    pool.set_logical_connect_config(Some(cfg.clone()));
    assert_eq!(pool.logical_connect_config(), Some(cfg));
}

#[cfg(unix)]
#[tokio::test]
async fn w3c5_unix_exit_guard_and_stop_sync_with_isolated_process_tree() {
    let container: SlotConnectionContainer<u32> =
        SlotConnectionContainer::new(AcpRoleSlot::Reviewer);
    let ep = container.bump_epoch();

    let mut cmd = tokio::process::Command::new("/bin/sh");
    cmd.args(["-c", "sleep 5"]).kill_on_drop(true);
    crate::commands::process_tree::configure_isolated_process_group(cmd.as_std_mut());
    let mut child = cmd.spawn().expect("spawn isolated sleeper");
    let pid = child.id().expect("child pid");
    let stale_tree = crate::commands::process_tree::ProcessTree::attach_pid(pid);

    // Mismatched epoch rejects and drops the tree safely.
    let mut stale_cmd = tokio::process::Command::new("/bin/sh");
    stale_cmd.args(["-c", "sleep 5"]).kill_on_drop(true);
    crate::commands::process_tree::configure_isolated_process_group(stale_cmd.as_std_mut());
    let mut stale_child = stale_cmd.spawn().expect("spawn stale sleeper");
    let stale_pid = stale_child.id().expect("stale pid");
    let rejected_tree = crate::commands::process_tree::ProcessTree::attach_pid(stale_pid);
    assert!(!container.install_exit_guard_if_epoch(ep + 1, rejected_tree));
    let _ = stale_child.wait().await;

    // Matching epoch installs the guard, and clear_slot_exit_guard_if_epoch respects epoch.
    assert!(container.install_exit_guard_if_epoch(ep, stale_tree));
    clear_slot_exit_guard_if_epoch(&container.exit_guard, ep + 1);
    assert!(container.exit_guard.lock().expect("guard lock").is_some());

    // Poisoned exit_guard still clears on matching epoch.
    poison_std_mutex(Arc::clone(&container.exit_guard));
    clear_slot_exit_guard_if_epoch(&container.exit_guard, ep);
    let _ = child.wait().await;
}

#[test]
fn w3c7_refresh_cooldown_default_try_acquire_and_clear_poisoned_exit_guard() {
    let cd = RefreshCooldown::default();
    assert_eq!(
        cd.cooldown_duration(),
        Duration::from_secs(DEFAULT_MCP_REFRESH_COOLDOWN_SECS)
    );
    assert_eq!(cd.try_acquire(AcpRoleSlot::Writer), Ok(()));
    assert!(cd.try_acquire(AcpRoleSlot::Writer).is_err());
    cd.clear(AcpRoleSlot::Writer);
    assert_eq!(cd.try_acquire(AcpRoleSlot::Writer), Ok(()));
    cd.clear_all();
    assert_eq!(cd.try_acquire(AcpRoleSlot::Writer), Ok(()));

    let guard: Arc<StdMutex<Option<(u64, ProcessTree)>>> = Arc::new(StdMutex::new(None));
    poison_std_mutex(Arc::clone(&guard));
    clear_slot_exit_guard(&guard);
}
