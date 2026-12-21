// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use super::*;
use crate::credential_vault::{
    __set_test_backend, vault_test_serial, vault_test_serial_async, VaultBackend,
};
use std::sync::{Arc, Mutex};

#[derive(Default)]
struct MemoryVault {
    entries: Mutex<Vec<(String, String)>>,
}

impl VaultBackend for MemoryVault {
    fn set(&self, _service: &str, account: &str, secret: &str) -> Result<(), String> {
        let mut guard = self.entries.lock().unwrap_or_else(|e| e.into_inner());
        guard.retain(|(a, _)| a != account);
        guard.push((account.to_string(), secret.to_string()));
        Ok(())
    }

    fn get(&self, _service: &str, account: &str) -> Result<Option<String>, String> {
        let guard = self.entries.lock().unwrap_or_else(|e| e.into_inner());
        Ok(guard
            .iter()
            .find(|(a, _)| a == account)
            .map(|(_, s)| s.clone()))
    }

    fn delete(&self, _service: &str, account: &str) -> Result<bool, String> {
        let mut guard = self.entries.lock().unwrap_or_else(|e| e.into_inner());
        let before = guard.len();
        guard.retain(|(a, _)| a != account);
        Ok(guard.len() != before)
    }
}

struct FailingVault {
    fail_get: bool,
    fail_set: bool,
}

impl VaultBackend for FailingVault {
    fn set(&self, _service: &str, _account: &str, _secret: &str) -> Result<(), String> {
        if self.fail_set {
            return Err("vault set error".to_string());
        }
        Ok(())
    }

    fn get(&self, _service: &str, _account: &str) -> Result<Option<String>, String> {
        if self.fail_get {
            return Err("vault get error".to_string());
        }
        Ok(None)
    }

    fn delete(&self, _service: &str, _account: &str) -> Result<bool, String> {
        Ok(false)
    }
}

struct TestGuard {
    _lock_gate: TestLockGateGuard,
    _lock: tokio::sync::MutexGuard<'static, ()>,
}

impl TestGuard {
    fn new() -> Self {
        let lock = vault_test_serial();
        let lock_gate = TestLockGateGuard::enable();
        __set_test_backend(Some(Arc::new(MemoryVault::default())));
        TEST_PBKDF2_ITERATIONS.store(1_000, Ordering::SeqCst);
        UNLOCKED.store(false, Ordering::SeqCst);
        __reset_rate_limit_for_test();
        Self {
            _lock_gate: lock_gate,
            _lock: lock,
        }
    }
}

impl Drop for TestGuard {
    fn drop(&mut self) {
        TEST_PBKDF2_ITERATIONS.store(PBKDF2_ITERATIONS, Ordering::SeqCst);
        __reset_rate_limit_for_test();
        __set_test_backend(None);
        UNLOCKED.store(false, Ordering::SeqCst);
    }
}

#[test]
fn w3c5_hex_to_bytes_into_covers_low_nibble_and_edge_cases() {
    let mut out = [0u8; 2];
    assert_eq!(hex_to_bytes_into("0aFf", &mut out), Some(()));
    assert_eq!(out, [0x0a, 0xff]);

    // Low-nibble invalid digit hits `hex_nibble(lo_b)?`.
    assert_eq!(hex_to_bytes_into("0a0Z", &mut out), None);
    assert_eq!(hex_to_bytes::<2>("0a0Z"), None);
    // High-nibble invalid digit, wrong length, and non-ASCII.
    assert_eq!(hex_to_bytes_into("0aZ0", &mut out), None);
    assert_eq!(hex_to_bytes_into("0a", &mut out), None);
    assert_eq!(hex_to_bytes_into("0a中", &mut out), None);
}

#[test]
fn w3c5_set_unlocked_for_test_ignores_threads_without_gate_guard() {
    let _guard = TestGuard::new();
    assert!(!UNLOCKED.load(Ordering::SeqCst));

    // Thread without `TestLockGateGuard` must not flip global `UNLOCKED`.
    std::thread::spawn(|| {
        __set_unlocked_for_test(true);
    })
    .join()
    .expect("thread join");
    assert!(!UNLOCKED.load(Ordering::SeqCst));

    // Guarded thread can update `UNLOCKED`.
    __set_unlocked_for_test(true);
    assert!(UNLOCKED.load(Ordering::SeqCst));

    std::thread::spawn(|| {
        __set_unlocked_for_test(false);
    })
    .join()
    .expect("thread join");
    assert!(UNLOCKED.load(Ordering::SeqCst));
}

#[test]
fn w3c5_vault_and_rate_limit_error_paths_fail_closed() {
    let _guard = TestGuard::new();

    // 1) Set passphrase succeeds, then corrupt persisted rate-limit state triggers `?` in
    //    `check_verify_rate_limit`, `app_lock_verify`, and both locked/unlocked branches of
    //    `app_lock_set_passphrase`.
    app_lock_set_passphrase("correct-horse".to_string(), None).expect("set passphrase");
    // Reset in-memory rate-limit state BEFORE seeding corrupt JSON (reset clears persisted secret).
    __reset_rate_limit_for_test();
    vault_put_secret(APP_LOCK_RATE_LIMIT_KEY.to_string(), "{bad".to_string())
        .expect("seed corrupt rate limit");

    // Unlocked branch with `Some(current)`.
    let err_unlocked =
        app_lock_set_passphrase("new-horse-pass".to_string(), Some("wrong".to_string()))
            .expect_err("unlocked branch must propagate rate-limit error");
    assert!(err_unlocked.contains("rate-limit"), "{err_unlocked}");

    // Locked branch with `Some(current)`.
    __set_unlocked_for_test(false);
    let err_locked =
        app_lock_set_passphrase("new-horse-pass".to_string(), Some("wrong".to_string()))
            .expect_err("locked branch must propagate rate-limit error");
    assert!(err_locked.contains("rate-limit"), "{err_locked}");

    // `app_lock_verify` propagates rate-limit load failure.
    let err_verify = app_lock_verify("correct-horse".to_string())
        .expect_err("verify must propagate rate-limit error");
    assert!(err_verify.contains("rate-limit"), "{err_verify}");

    // 2) `vault_put_secret` failure in `app_lock_set_passphrase`.
    __set_test_backend(Some(Arc::new(FailingVault {
        fail_get: false,
        fail_set: true,
    })));
    __reset_rate_limit_for_test();
    let err_set = app_lock_set_passphrase("new-horse-pass".to_string(), None)
        .expect_err("vault set failure must propagate");
    assert!(err_set.contains("vault set error"), "{err_set}");

    // 3) `stored_verifier()?` failures in both `app_lock_set_passphrase` and `app_lock_verify`.
    __set_test_backend(Some(Arc::new(FailingVault {
        fail_get: true,
        fail_set: false,
    })));
    let err_get_set = app_lock_set_passphrase("new-horse-pass".to_string(), None)
        .expect_err("stored_verifier get failure must propagate");
    assert!(err_get_set.contains("vault get error"), "{err_get_set}");

    let err_get_verify = app_lock_verify("correct-horse".to_string())
        .expect_err("verify stored_verifier failure must propagate");
    assert!(
        err_get_verify.contains("vault get error"),
        "{err_get_verify}"
    );
}

#[tokio::test]
async fn w3c8_failing_vault_rate_limit_upgrade_state_and_corrupt_v2_verifier() {
    struct SelectiveFailingVault {
        stored_verifier: Option<String>,
        fail_get: bool,
        fail_set: bool,
        fail_delete: bool,
    }

    impl VaultBackend for SelectiveFailingVault {
        fn set(&self, _service: &str, _account: &str, _secret: &str) -> Result<(), String> {
            if self.fail_set {
                return Err("w3c8 vault set error".to_string());
            }
            Ok(())
        }

        fn get(&self, _service: &str, account: &str) -> Result<Option<String>, String> {
            if self.fail_get {
                return Err("w3c8 vault get error".to_string());
            }
            if account.ends_with(APP_LOCK_KEY) {
                return Ok(self.stored_verifier.clone());
            }
            Ok(None)
        }

        fn delete(&self, _service: &str, _account: &str) -> Result<bool, String> {
            if self.fail_delete {
                return Err("w3c8 vault delete error".to_string());
            }
            Ok(false)
        }
    }

    struct AsyncTestGuard {
        _lock_gate: TestLockGateGuard,
        _lock: tokio::sync::MutexGuard<'static, ()>,
    }

    impl Drop for AsyncTestGuard {
        fn drop(&mut self) {
            TEST_PBKDF2_ITERATIONS.store(PBKDF2_ITERATIONS, Ordering::SeqCst);
            __reset_rate_limit_for_test();
            __set_test_backend(None);
            UNLOCKED.store(false, Ordering::SeqCst);
        }
    }

    crate::tauri_test_harness::ensure_test_logger();
    let lock = vault_test_serial_async().await;
    let _guard = AsyncTestGuard {
        _lock_gate: TestLockGateGuard::enable(),
        _lock: lock,
    };
    TEST_PBKDF2_ITERATIONS.store(1_000, Ordering::SeqCst);
    UNLOCKED.store(false, Ordering::SeqCst);
    __reset_rate_limit_for_test();

    // 1) Corrupt v2 verifier variants hit parse_stored_verifier error arms (incl. L552) and fail closed.
    let valid_salt = "00".repeat(PBKDF2_SALT_BYTES);
    let valid_dk = "aa".repeat(PBKDF2_DK_BYTES);
    for bad in [
        "v2$1000".to_string(),
        format!("v2$1000${valid_salt}"),
        format!("v2$1000${valid_salt}${valid_dk}$extra"),
        format!("v2$not-a-num${valid_salt}${valid_dk}"),
        format!("v2$0${valid_salt}${valid_dk}"),
        format!(
            "v2${}${valid_salt}${valid_dk}",
            PBKDF2_MAX_VERIFY_ITERATIONS + 1
        ),
        format!("v2$1000$zz${valid_dk}"),
        format!("v2$1000${valid_salt}$zz"),
    ] {
        assert!(
            matches!(parse_stored_verifier(&bad), StoredVerifierKind::Invalid),
            "expected Invalid for {bad}"
        );
    }

    let corrupt_v2 = format!("v2$1000${valid_salt}");
    __set_test_backend(Some(Arc::new(SelectiveFailingVault {
        stored_verifier: Some(corrupt_v2),
        fail_get: false,
        fail_set: true,
        fail_delete: true,
    })));
    __simulate_restart_rate_limit_cache_for_test();
    assert_eq!(app_lock_verify("any-passphrase".to_string()), Ok(false));
    assert!(!UNLOCKED.load(Ordering::SeqCst));

    // 2) persist_rate_limit (L320) & clear_persisted_rate_limit (L327) log warnings without panicking.
    let rate_snapshot = VerifyRateLimit {
        loaded: true,
        consecutive_failures: 3,
        lockout_count: 1,
        locked_until_unix_secs: None,
    };
    persist_rate_limit(&rate_snapshot);
    clear_persisted_rate_limit();

    // 3) app_lock_state (L704) fails closed to Locked when stored_verifier errors.
    __set_test_backend(Some(Arc::new(SelectiveFailingVault {
        stored_verifier: None,
        fail_get: true,
        fail_set: true,
        fail_delete: true,
    })));
    assert_eq!(app_lock_state(), LockState::Locked);

    // 4) app_lock_verify silent upgrade failure (L675) still unlocks when legacy v1 matches.
    let legacy_v1 = derive_verifier_v1("w3c8-legacy-pass");
    __set_test_backend(Some(Arc::new(SelectiveFailingVault {
        stored_verifier: Some(legacy_v1),
        fail_get: false,
        fail_set: true,
        fail_delete: true,
    })));
    __simulate_restart_rate_limit_cache_for_test();
    assert_eq!(app_lock_verify("w3c8-legacy-pass".to_string()), Ok(true));
    assert!(UNLOCKED.load(Ordering::SeqCst));
}
