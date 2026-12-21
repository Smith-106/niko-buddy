use super::*;
use std::sync::OnceLock;

pub(super) fn wake_test_lock() -> &'static tokio::sync::Mutex<()> {
    static LOCK: OnceLock<tokio::sync::Mutex<()>> = OnceLock::new();
    LOCK.get_or_init(|| tokio::sync::Mutex::new(()))
}

#[tokio::test]
async fn acquire_then_release_roundtrip() {
    let _serial = wake_test_lock().lock().await;
    let got = acquire_wake_lock().await.unwrap();
    // On Windows CI we expect true; on non-Windows we accept false.
    assert!(got || cfg!(not(target_os = "windows")));
    let released = release_wake_lock().await.unwrap();
    assert!(released || cfg!(not(target_os = "windows")));
}

#[tokio::test]
async fn release_is_idempotent() {
    let _serial = wake_test_lock().lock().await;
    let r1 = release_wake_lock().await.unwrap();
    let r2 = release_wake_lock().await.unwrap();
    assert!(r1 || cfg!(not(target_os = "windows")));
    assert!(r2 || cfg!(not(target_os = "windows")));
}

#[cfg(target_os = "windows")]
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn windows_wake_lock_uses_single_os_thread_and_ref_count() {
    let _serial = wake_test_lock().lock().await;
    // 确保起点 ref_count 归零
    while win_wake::debug_state().unwrap().0 > 0 {
        release_wake_lock().await.unwrap();
    }
    let (_, tid_initial) = win_wake::debug_state().unwrap();

    // 跨多线程并发/嵌套 acquire，所有操作均应落在同一 nb-wake-lock OS 线程
    let h1 = tokio::spawn(acquire_wake_lock());
    let h2 = tokio::spawn(acquire_wake_lock());
    assert!(h1.await.unwrap().unwrap());
    assert!(h2.await.unwrap().unwrap());
    let (rc_after_two, tid_after_two) = win_wake::debug_state().unwrap();
    assert_eq!(rc_after_two, 2);
    assert_eq!(tid_initial, tid_after_two);

    // 释放一次 → ref_count 降为 1
    assert!(tokio::spawn(release_wake_lock()).await.unwrap().unwrap());
    let (rc_after_one_rel, tid_after_one_rel) = win_wake::debug_state().unwrap();
    assert_eq!(rc_after_one_rel, 1);
    assert_eq!(tid_initial, tid_after_one_rel);

    // 释放第二次 → ref_count 归零
    assert!(tokio::spawn(release_wake_lock()).await.unwrap().unwrap());
    let (rc_zero, tid_zero) = win_wake::debug_state().unwrap();
    assert_eq!(rc_zero, 0);
    assert_eq!(tid_initial, tid_zero);

    // 归零后再次释放保持幂等且返回 Ok(true)
    assert!(release_wake_lock().await.unwrap());
    assert_eq!(win_wake::debug_state().unwrap().0, 0);
}

#[test]
fn wake_ref_counter_tracks_nested_acquires_and_idempotent_releases() {
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::Arc;

    struct DropTracker(Arc<AtomicUsize>);
    impl Drop for DropTracker {
        fn drop(&mut self) {
            self.0.fetch_add(1, Ordering::SeqCst);
        }
    }

    let created = Arc::new(AtomicUsize::new(0));
    let dropped = Arc::new(AtomicUsize::new(0));
    let mut counter = WakeRefCounter::<DropTracker>::new();

    // 初始状态 release 幂等
    assert_eq!(counter.ref_count(), 0);
    assert!(!counter.is_active());
    assert!(counter.release());
    assert_eq!(dropped.load(Ordering::SeqCst), 0);

    // 首次创建失败不得递增计数
    let err = counter.acquire(|| Err::<DropTracker, _>("create failed"));
    assert!(err.is_err());
    assert_eq!(counter.ref_count(), 0);
    assert!(!counter.is_active());

    // 连续两次 acquire：仅创建 1 次 guard，引用计数为 2
    assert!(counter
        .acquire(|| {
            created.fetch_add(1, Ordering::SeqCst);
            Ok::<_, String>(DropTracker(Arc::clone(&dropped)))
        })
        .unwrap());
    assert!(counter
        .acquire(|| {
            created.fetch_add(1, Ordering::SeqCst);
            Ok::<_, String>(DropTracker(Arc::clone(&dropped)))
        })
        .unwrap());
    assert_eq!(counter.ref_count(), 2);
    assert!(counter.is_active());
    assert_eq!(created.load(Ordering::SeqCst), 1);
    assert_eq!(dropped.load(Ordering::SeqCst), 0);

    // 第 1 次 release：计数降至 1，守卫保持活跃未释放
    assert!(counter.release());
    assert_eq!(counter.ref_count(), 1);
    assert!(counter.is_active());
    assert_eq!(dropped.load(Ordering::SeqCst), 0);

    // 第 2 次 release：计数归零，守卫释放
    assert!(counter.release());
    assert_eq!(counter.ref_count(), 0);
    assert!(!counter.is_active());
    assert_eq!(dropped.load(Ordering::SeqCst), 1);

    // 多余 release 保持幂等
    assert!(counter.release());
    assert_eq!(counter.ref_count(), 0);
    assert_eq!(dropped.load(Ordering::SeqCst), 1);

    // 释放后再次 acquire 会重新创建守卫
    assert!(counter
        .acquire(|| {
            created.fetch_add(1, Ordering::SeqCst);
            Ok::<_, String>(DropTracker(Arc::clone(&dropped)))
        })
        .unwrap());
    assert_eq!(counter.ref_count(), 1);
    assert!(counter.is_active());
    assert_eq!(created.load(Ordering::SeqCst), 2);
}

#[tokio::test]
async fn acquire_and_release_wake_lock_reject_when_app_locked() {
    let _locked = crate::app_lock::TestLockedAppGuard::locked_async().await;
    let acq_err = acquire_wake_lock().await.unwrap_err();
    assert!(acq_err.contains("[app_lock]"), "{acq_err}");
    let rel_err = release_wake_lock().await.unwrap_err();
    assert!(rel_err.contains("[app_lock]"), "{rel_err}");
}
