// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use super::*;

#[cfg(target_os = "windows")]
#[tokio::test]
async fn win_wake_debug_state_and_balanced_acquire_release() {
    let _serial = super::tests::wake_test_lock().lock().await;
    let (before_count, tid_before) =
        win_wake::debug_state().expect("win_wake debug_state before acquire");
    let acquired = win_wake::acquire().expect("win_wake acquire");
    let (mid_count, tid_mid) = win_wake::debug_state().expect("win_wake debug_state after acquire");
    assert_eq!(
        tid_before, tid_mid,
        "win_wake commands must run on the same dedicated OS thread"
    );
    if acquired {
        assert_eq!(mid_count, before_count.saturating_add(1));
    }
    let released = win_wake::release().expect("win_wake release");
    assert!(released || !acquired);
    let (after_count, tid_after) =
        win_wake::debug_state().expect("win_wake debug_state after release");
    assert_eq!(tid_before, tid_after);
    assert_eq!(
        after_count, before_count,
        "win_wake ref_count must return to baseline after balanced acquire/release"
    );
}

#[test]
fn wake_ref_counter_handles_release_when_empty_and_create_error() {
    let mut counter: WakeRefCounter<()> = WakeRefCounter::new();
    assert!(!counter.is_active());
    assert_eq!(counter.ref_count(), 0);
    assert!(counter.release());
    assert_eq!(counter.ref_count(), 0);

    let err = counter
        .acquire(|| Err::<(), String>("boom".to_string()))
        .unwrap_err();
    assert_eq!(err, "boom");
    assert_eq!(counter.ref_count(), 0);
    assert!(!counter.is_active());

    assert!(counter.acquire(|| Ok::<(), String>(())).unwrap());
    assert!(counter.acquire(|| Ok::<(), String>(())).unwrap());
    assert_eq!(counter.ref_count(), 2);
    assert!(counter.release());
    assert_eq!(counter.ref_count(), 1);
    assert!(counter.release());
    assert_eq!(counter.ref_count(), 0);
    assert!(!counter.is_active());
}
