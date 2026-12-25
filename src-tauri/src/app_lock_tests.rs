// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use super::*;
use crate::credential_vault::__set_test_backend;
use std::sync::{Arc, Mutex};

#[derive(Default)]
struct MemoryVault {
    entries: Mutex<Vec<(String, String)>>,
}

impl crate::credential_vault::VaultBackend for MemoryVault {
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
    fail_delete: bool,
    inner: MemoryVault,
}

impl crate::credential_vault::VaultBackend for FailingVault {
    fn set(&self, service: &str, account: &str, secret: &str) -> Result<(), String> {
        if self.fail_set {
            return Err("vault set error".to_string());
        }
        self.inner.set(service, account, secret)
    }

    fn get(&self, service: &str, account: &str) -> Result<Option<String>, String> {
        if self.fail_get {
            return Err("vault get error".to_string());
        }
        self.inner.get(service, account)
    }

    fn delete(&self, service: &str, account: &str) -> Result<bool, String> {
        if self.fail_delete {
            return Err("vault delete error".to_string());
        }
        self.inner.delete(service, account)
    }
}

struct Guard {
    _lock_gate: TestLockGateGuard,
    _lock: tokio::sync::MutexGuard<'static, ()>,
}

impl Guard {
    fn new() -> Guard {
        Self::with_iterations(1_000)
    }

    fn new_production() -> Guard {
        Self::with_iterations(PBKDF2_ITERATIONS)
    }

    fn with_iterations(iterations: u32) -> Guard {
        let lock = crate::credential_vault::vault_test_serial();
        let lock_gate = TestLockGateGuard::enable();
        __set_test_backend(Some(Arc::new(MemoryVault::default())));
        TEST_PBKDF2_ITERATIONS.store(iterations, Ordering::SeqCst);
        UNLOCKED.store(false, Ordering::SeqCst);
        __reset_rate_limit_for_test();
        Guard {
            _lock_gate: lock_gate,
            _lock: lock,
        }
    }
}

impl Drop for Guard {
    fn drop(&mut self) {
        TEST_PBKDF2_ITERATIONS.store(PBKDF2_ITERATIONS, Ordering::SeqCst);
        __reset_rate_limit_for_test();
        __set_test_backend(None);
        UNLOCKED.store(false, Ordering::SeqCst);
    }
}

#[test]
fn lock_state_as_str_and_hex_helpers_cover_edges() {
    assert_eq!(LockState::NotConfigured.as_str(), "not_configured");
    assert_eq!(LockState::Locked.as_str(), "locked");
    assert_eq!(LockState::Unlocked.as_str(), "unlocked");

    assert_eq!(hex_nibble(b'0'), Some(0));
    assert_eq!(hex_nibble(b'f'), Some(15));
    assert_eq!(hex_nibble(b'A'), Some(10));
    assert_eq!(hex_nibble(b'F'), Some(15));
    assert_eq!(hex_nibble(b'g'), None);

    assert_eq!(hex_to_bytes::<2>("0aAF"), Some([0x0a, 0xaf]));
    assert_eq!(hex_to_bytes::<2>("0a"), None);
    assert_eq!(hex_to_bytes::<2>("éé"), None);
    assert_eq!(hex_to_bytes::<2>("0aZZ"), None);

    assert!(matches!(
        parse_stored_verifier("v2$notanumber$00$00"),
        StoredVerifierKind::Invalid
    ));
}

#[test]
fn not_configured_before_setting_passphrase() {
    let _guard = Guard::new();
    assert_eq!(app_lock_state(), LockState::NotConfigured);
}

#[test]
fn wrong_passphrase_rejects() {
    let _guard = Guard::new();
    assert_eq!(
        app_lock_set_passphrase("correct-horse".into(), None).unwrap(),
        LockState::Unlocked
    );
    UNLOCKED.store(false, Ordering::SeqCst);
    assert_eq!(app_lock_state(), LockState::Locked);

    assert!(!app_lock_verify("wrong-horse".into()).unwrap());
    assert_eq!(app_lock_state(), LockState::Locked, "错误口令不得解锁");

    assert!(app_lock_verify("correct-horse".into()).unwrap());
    assert_eq!(app_lock_state(), LockState::Unlocked);
}

#[test]
fn verifier_never_contains_plaintext_and_is_device_bound() {
    let _guard = Guard::new();
    app_lock_set_passphrase("correct-horse".into(), None).unwrap();
    let stored = stored_verifier().unwrap().expect("stored");
    assert!(!stored.contains("correct-horse"), "不得存明文口令");
    assert!(
        stored.starts_with("v2$"),
        "新口令必须以 v2 PBKDF2 格式存储: {stored}"
    );
    let parts: Vec<&str> = stored.split('$').collect();
    assert_eq!(parts.len(), 4, "v2 格式应为 4 段: {stored}");
    assert_eq!(parts[0], VERIFIER_V2_PREFIX);
    assert_eq!(parts[1], "1000");
    assert_eq!(parts[2].len(), PBKDF2_SALT_BYTES * 2, "16 字节盐 = 32 hex");
    assert_eq!(parts[3].len(), PBKDF2_DK_BYTES * 2, "32 字节摘要 = 64 hex");

    let second = derive_verifier_v2("correct-horse");
    assert_ne!(stored, second, "随机盐必须使两次派生值不同");
}

#[test]
fn pbkdf2_hmac_sha256_matches_rfc_standard_vectors() {
    assert_eq!(
        bytes_to_hex(&pbkdf2_hmac_sha256_32(b"password", b"salt", 1)),
        "120fb6cffcf8b32c43e7225256c4f837a86548c92ccc35480805987cb70be17b"
    );
    assert_eq!(
        bytes_to_hex(&pbkdf2_hmac_sha256_32(b"password", b"salt", 2)),
        "ae4d0c95af6b46d32d0adff928f06dd02a303f8ef3c251dfd6e2d85a95474c43"
    );
    assert_eq!(
        bytes_to_hex(&pbkdf2_hmac_sha256_32(b"password", b"salt", 4096)),
        "c5e478d59288c841aa530db6845c4c8d962893a001ce4e11a4963873aa98134a"
    );
    assert_eq!(
        bytes_to_hex(&pbkdf2_hmac_sha256_32(
            b"passwordPASSWORDpassword",
            b"saltSALTsaltSALTsaltSALTsaltSALTsalt",
            4096
        )),
        "348c89dbcbd32b2f32d814b8116e84cf2b17347ebc1800181c4e2a1fb8dd53e1"
    );
}

#[test]
fn production_600k_iterations_roundtrip_and_random_salt() {
    let _guard = Guard::new_production();
    assert_eq!(active_pbkdf2_iterations(), PBKDF2_ITERATIONS);
    assert_eq!(PBKDF2_ITERATIONS, 600_000);

    let v2 = derive_verifier_v2("prod-passphrase");
    assert!(v2.starts_with("v2$600000$"), "got: {v2}");
    vault_put_secret(APP_LOCK_KEY.to_string(), v2).unwrap();

    assert!(!app_lock_verify("wrong-passphrase".into()).unwrap());
    assert!(app_lock_verify("prod-passphrase".into()).unwrap());
    assert_eq!(app_lock_state(), LockState::Unlocked);
}

#[test]
fn legacy_200k_v2_verifier_verifies_and_silently_upgrades_to_600k() {
    let _guard = Guard::new_production();
    assert_eq!(active_pbkdf2_iterations(), 600_000);

    let salt = *uuid::Uuid::new_v4().as_bytes();
    let legacy_200k = derive_verifier_v2_with_salt("legacy-200k-horse", &salt, 200_000);
    assert!(legacy_200k.starts_with("v2$200000$"), "got: {legacy_200k}");
    vault_put_secret(APP_LOCK_KEY.to_string(), legacy_200k.clone()).unwrap();
    assert_eq!(app_lock_state(), LockState::Locked);

    assert!(!app_lock_verify("wrong-horse".into()).unwrap());
    assert_eq!(
        stored_verifier().unwrap().as_deref(),
        Some(legacy_200k.as_str())
    );
    assert_eq!(app_lock_state(), LockState::Locked);

    assert!(app_lock_verify("legacy-200k-horse".into()).unwrap());
    assert_eq!(app_lock_state(), LockState::Unlocked);
    let upgraded = stored_verifier().unwrap().expect("upgraded verifier");
    assert!(
        upgraded.starts_with("v2$600000$"),
        "应静默升级为 v2$600000$: {upgraded}"
    );
    assert_ne!(upgraded, legacy_200k);

    UNLOCKED.store(false, Ordering::SeqCst);
    assert!(app_lock_verify("legacy-200k-horse".into()).unwrap());
    assert_eq!(
        stored_verifier().unwrap().as_deref(),
        Some(upgraded.as_str())
    );
}

#[test]
fn legacy_v1_verifier_verifies_and_silently_upgrades_to_v2() {
    let _guard = Guard::new();
    let legacy = derive_verifier_v1("legacy-horse");
    assert_eq!(legacy.len(), 64);
    vault_put_secret(APP_LOCK_KEY.to_string(), legacy.clone()).unwrap();
    assert_eq!(app_lock_state(), LockState::Locked);

    assert!(!app_lock_verify("wrong-horse".into()).unwrap());
    assert_eq!(stored_verifier().unwrap().as_deref(), Some(legacy.as_str()));

    assert!(app_lock_verify("legacy-horse".into()).unwrap());
    assert_eq!(app_lock_state(), LockState::Unlocked);
    let upgraded = stored_verifier().unwrap().expect("upgraded verifier");
    assert!(upgraded.starts_with("v2$"), "应静默升级为 v2: {upgraded}");
    assert_ne!(upgraded, legacy);

    UNLOCKED.store(false, Ordering::SeqCst);
    assert!(app_lock_verify("legacy-horse".into()).unwrap());
}

#[test]
fn malformed_and_out_of_bounds_v2_verifiers_are_rejected() {
    let _guard = Guard::new_production();
    let valid_salt = [0x11u8; PBKDF2_SALT_BYTES];
    let low_iters = derive_verifier_v2_with_salt("correct-horse", &valid_salt, 99_999);
    let high_iters = format!(
        "v2$2000001${}${}",
        bytes_to_hex(&valid_salt),
        "aa".repeat(PBKDF2_DK_BYTES)
    );
    let zero_iters = format!(
        "v2$0${}${}",
        bytes_to_hex(&valid_salt),
        "aa".repeat(PBKDF2_DK_BYTES)
    );
    let bad_hex = format!(
        "v2$200000$zzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz${}",
        "aa".repeat(PBKDF2_DK_BYTES)
    );
    let wrong_parts = "v2$200000$abcd".to_string();
    let garbage = "not-a-valid-verifier".to_string();

    for bad in [
        low_iters,
        high_iters,
        zero_iters,
        bad_hex,
        wrong_parts,
        garbage,
    ] {
        __reset_rate_limit_for_test();
        vault_put_secret(APP_LOCK_KEY.to_string(), bad.clone()).unwrap();
        assert!(
            !app_lock_verify("correct-horse".into()).unwrap(),
            "非法或越界迭代数 verifier 必须 fail-closed 拒绝: {bad}"
        );
    }
}

#[test]
fn short_passphrase_is_rejected() {
    let _guard = Guard::new();
    assert!(app_lock_set_passphrase("abc".into(), None).is_err());
    assert_eq!(app_lock_state(), LockState::NotConfigured);
}

#[test]
fn state_without_passphrase_never_blocks() {
    let _guard = Guard::new();
    assert!(app_lock_verify("anything".into()).is_err());
    assert_eq!(app_lock_state(), LockState::NotConfigured);
}

#[test]
fn locked_state_requires_valid_current_passphrase_to_rotate() {
    let _guard = Guard::new();
    app_lock_set_passphrase("initial-secret".into(), None).unwrap();
    UNLOCKED.store(false, Ordering::SeqCst);
    assert_eq!(app_lock_state(), LockState::Locked);

    let err_none = app_lock_set_passphrase("hijack-secret".into(), None).unwrap_err();
    assert!(err_none.contains("required"), "{err_none}");
    assert_eq!(app_lock_state(), LockState::Locked);

    let err_wrong =
        app_lock_set_passphrase("hijack-secret".into(), Some("wrong-secret".into())).unwrap_err();
    assert!(err_wrong.contains("incorrect"), "{err_wrong}");
    assert_eq!(app_lock_state(), LockState::Locked);

    assert_eq!(
        app_lock_set_passphrase("rotated-secret".into(), Some("initial-secret".into())).unwrap(),
        LockState::Unlocked
    );

    assert!(app_lock_set_passphrase("bad-rotate".into(), Some("wrong-secret".into())).is_err());
    assert_eq!(
        app_lock_set_passphrase("unlocked-rotate".into(), None).unwrap(),
        LockState::Unlocked
    );
    UNLOCKED.store(false, Ordering::SeqCst);
    assert!(app_lock_verify("unlocked-rotate".into()).unwrap());
}

#[test]
fn verify_rate_limits_after_five_failures_and_test_reset_clears() {
    let _guard = Guard::new();
    app_lock_set_passphrase("correct-horse".into(), None).unwrap();
    UNLOCKED.store(false, Ordering::SeqCst);

    for _ in 0..MAX_VERIFY_FAILURES {
        assert!(!app_lock_verify("wrong-guess".into()).unwrap());
    }
    let locked_err = app_lock_verify("correct-horse".into()).unwrap_err();
    assert!(
        locked_err.contains("too many failed attempts"),
        "{locked_err}"
    );
    assert_eq!(app_lock_state(), LockState::Locked);

    __reset_rate_limit_for_test();
    assert!(app_lock_verify("correct-horse".into()).unwrap());
    assert_eq!(app_lock_state(), LockState::Unlocked);
}

#[test]
fn rate_limit_persists_across_simulated_restart_applies_backoff_and_clears_on_unlock() {
    let _guard = Guard::new();
    app_lock_set_passphrase("correct-horse".into(), None).unwrap();
    UNLOCKED.store(false, Ordering::SeqCst);

    for _ in 0..(MAX_VERIFY_FAILURES - 1) {
        assert!(!app_lock_verify("wrong-guess".into()).unwrap());
    }
    assert!(vault_get_secret(APP_LOCK_RATE_LIMIT_KEY.to_string())
        .unwrap()
        .is_some());

    __simulate_restart_rate_limit_cache_for_test();
    UNLOCKED.store(false, Ordering::SeqCst);
    assert!(!app_lock_verify("wrong-guess".into()).unwrap());

    __simulate_restart_rate_limit_cache_for_test();
    UNLOCKED.store(false, Ordering::SeqCst);
    let err = app_lock_verify("correct-horse".into()).unwrap_err();
    assert!(err.contains("too many failed attempts"), "{err}");

    assert_eq!(compute_lockout_secs(1), 30);
    assert_eq!(compute_lockout_secs(2), 60);
    assert_eq!(compute_lockout_secs(3), 120);
    assert_eq!(compute_lockout_secs(4), 240);
    assert_eq!(compute_lockout_secs(5), 480);
    assert_eq!(compute_lockout_secs(6), 900);
    assert_eq!(compute_lockout_secs(20), 900);

    let expired = PersistedRateLimit {
        consecutive_failures: MAX_VERIFY_FAILURES,
        lockout_count: 1,
        locked_until_unix_secs: Some(now_unix_secs().saturating_sub(1)),
    };
    vault_put_secret(
        APP_LOCK_RATE_LIMIT_KEY.to_string(),
        serde_json::to_string(&expired).unwrap(),
    )
    .unwrap();
    __simulate_restart_rate_limit_cache_for_test();

    for _ in 0..MAX_VERIFY_FAILURES {
        assert!(!app_lock_verify("wrong-guess".into()).unwrap());
    }
    let persisted_raw = vault_get_secret(APP_LOCK_RATE_LIMIT_KEY.to_string())
        .unwrap()
        .expect("rate limit state persisted");
    let persisted: PersistedRateLimit = serde_json::from_str(&persisted_raw).unwrap();
    assert_eq!(persisted.lockout_count, 2);

    __reset_rate_limit_for_test();
    assert!(app_lock_verify("correct-horse".into()).unwrap());
    assert_eq!(
        vault_get_secret(APP_LOCK_RATE_LIMIT_KEY.to_string()).unwrap(),
        None
    );
}

#[test]
fn vault_errors_and_corrupt_rate_limit_fail_closed_and_warn() {
    let _guard = Guard::new();

    // 1) 损坏限流 JSON -> fail-closed 拒绝。
    vault_put_secret(APP_LOCK_RATE_LIMIT_KEY.to_string(), "{bad-json".to_string()).unwrap();
    __simulate_restart_rate_limit_cache_for_test();
    {
        let mut rate = APP_LOCK_RATE.lock().unwrap_or_else(|e| e.into_inner());
        let err = load_rate_limit_into(&mut rate).expect_err("corrupt json must fail closed");
        assert!(err.contains("corrupt"), "{err}");
    }

    // 2) 读取失败时：load_rate_limit_into fail-closed，record_verify_outcome 不覆写，app_lock_state 保守返回 Locked。
    __set_test_backend(Some(Arc::new(FailingVault {
        fail_get: true,
        fail_set: true,
        fail_delete: true,
        inner: MemoryVault::default(),
    })));
    __simulate_restart_rate_limit_cache_for_test();
    assert_eq!(app_lock_state(), LockState::Locked);
    {
        let mut rate = APP_LOCK_RATE.lock().unwrap_or_else(|e| e.into_inner());
        let err = load_rate_limit_into(&mut rate).expect_err("vault get err must fail closed");
        assert!(err.contains("unable to read"), "{err}");
        persist_rate_limit(&rate);
    }
    record_verify_outcome(false);
    clear_persisted_rate_limit();

    // 3) 静默升级写入失败时仍允许解锁并记录 warn。
    let inner = MemoryVault::default();
    let legacy = derive_verifier_v1("legacy-upgrade-warn");
    let account = format!(
        "{}{}",
        crate::credential_vault::VAULT_ACCOUNT_PREFIX,
        APP_LOCK_KEY
    );
    crate::credential_vault::VaultBackend::set(
        &inner,
        crate::credential_vault::VAULT_SERVICE,
        &account,
        &legacy,
    )
    .unwrap();
    __set_test_backend(Some(Arc::new(FailingVault {
        fail_get: false,
        fail_set: true,
        fail_delete: true,
        inner,
    })));
    __simulate_restart_rate_limit_cache_for_test();
    assert!(app_lock_verify("legacy-upgrade-warn".into()).unwrap());
    assert_eq!(app_lock_state(), LockState::Unlocked);
}

#[test]
fn stub_locked_vault_supports_set_get_delete() {
    let stub = StubLockedVault::default();
    crate::credential_vault::VaultBackend::set(&stub, "svc", "k", "v1").unwrap();
    crate::credential_vault::VaultBackend::set(&stub, "svc", "k", "v2").unwrap();
    assert_eq!(
        crate::credential_vault::VaultBackend::get(&stub, "svc", "k").unwrap(),
        Some("v2".to_string())
    );
    assert!(crate::credential_vault::VaultBackend::delete(&stub, "svc", "k").unwrap());
    assert!(!crate::credential_vault::VaultBackend::delete(&stub, "svc", "k").unwrap());
}

#[test]
fn require_unlocked_allows_not_configured_and_unlocked_but_blocks_locked() {
    let _guard = Guard::new();
    assert_eq!(app_lock_state(), LockState::NotConfigured);
    assert!(require_unlocked().is_ok());

    app_lock_set_passphrase("correct-horse".into(), None).unwrap();
    assert!(require_unlocked().is_ok());

    UNLOCKED.store(false, Ordering::SeqCst);
    let err = require_unlocked().unwrap_err();
    assert!(err.contains("app is locked"), "{err}");

    assert!(app_lock_verify("correct-horse".into()).unwrap());
    assert!(require_unlocked().is_ok());
}

#[tokio::test]
async fn require_unlocked_async_and_api_commands_roundtrip() {
    let lock = crate::credential_vault::vault_test_serial_async().await;
    let _lock_gate = TestLockGateGuard::enable();
    __set_test_backend(Some(Arc::new(MemoryVault::default())));
    TEST_PBKDF2_ITERATIONS.store(1_000, Ordering::SeqCst);
    UNLOCKED.store(false, Ordering::SeqCst);
    __reset_rate_limit_for_test();

    assert!(require_unlocked_async().await.is_ok());
    assert_eq!(
        api::app_lock_state().await.unwrap(),
        LockState::NotConfigured
    );

    assert_eq!(
        api::app_lock_set_passphrase("correct-horse".into(), None)
            .await
            .unwrap(),
        LockState::Unlocked
    );
    assert!(require_unlocked_async().await.is_ok());
    assert_eq!(api::app_lock_state().await.unwrap(), LockState::Unlocked);

    UNLOCKED.store(false, Ordering::SeqCst);
    assert_eq!(api::app_lock_state().await.unwrap(), LockState::Locked);
    let err = require_unlocked_async().await.unwrap_err();
    assert!(err.contains("app is locked"), "{err}");

    assert!(api::app_lock_verify("correct-horse".into()).await.unwrap());
    assert!(require_unlocked_async().await.is_ok());

    TEST_PBKDF2_ITERATIONS.store(PBKDF2_ITERATIONS, Ordering::SeqCst);
    __reset_rate_limit_for_test();
    __set_test_backend(None);
    UNLOCKED.store(false, Ordering::SeqCst);
    drop(lock);
}

#[test]
fn w3c4_hmac_long_key_invalid_dk_min_iters_and_is_locked_helpers() {
    // Key > 64 bytes exercises SHA-256 key-hashing branch in `hmac_sha256_key_block`.
    let long_key = vec![0x42u8; 80];
    let dk_long = pbkdf2_hmac_sha256_32(&long_key, b"salt", 2);
    assert_eq!(dk_long, pbkdf2_hmac_sha256_32(&long_key, b"salt", 2));
    assert_ne!(dk_long, pbkdf2_hmac_sha256_32(&long_key[..64], b"salt", 2));

    // Valid salt + invalid/short expected_dk rejected by `parse_stored_verifier`.
    {
        let _guard = Guard::with_iterations(0);
        assert_eq!(min_verify_iterations(), 1);
        let valid_salt = "11".repeat(PBKDF2_SALT_BYTES);
        assert!(matches!(
            parse_stored_verifier(&format!("v2$1000${valid_salt}$short")),
            StoredVerifierKind::Invalid
        ));
    }

    // `is_locked()` & `__set_unlocked_for_test(false)`.
    let _guard = Guard::new();
    assert!(!is_locked());
    assert!(!is_currently_locked());
    app_lock_set_passphrase("correct-horse".into(), None).expect("set passphrase");
    assert!(!is_locked());
    assert!(!is_currently_locked());
    __set_unlocked_for_test(false);
    assert!(is_locked());
    assert!(is_currently_locked());
}

#[test]
fn app_lock_lock_now_transitions_configured_unlocked_to_locked_and_handles_not_configured_and_errors(
) {
    let _guard = Guard::new();

    // 1. 未配置口令时返回 NotConfigured，不进入锁定态。
    assert_eq!(app_lock_lock_now().unwrap(), LockState::NotConfigured);
    assert!(!is_currently_locked());

    // 2. 配置口令后处于 Unlocked，调用 app_lock_lock_now 立即转为 Locked 并清缓存。
    assert_eq!(
        app_lock_set_passphrase("correct-horse".into(), None).unwrap(),
        LockState::Unlocked
    );
    assert!(!is_currently_locked());
    assert_eq!(app_lock_lock_now().unwrap(), LockState::Locked);
    assert_eq!(app_lock_state(), LockState::Locked);
    assert!(is_currently_locked());
    assert!(require_unlocked().is_err());

    // 3. 重新验证口令后恢复 Unlocked。
    assert!(app_lock_verify("correct-horse".into()).unwrap());
    assert!(!is_currently_locked());

    // 4. 凭据库读取异常时仍 fail-closed 置 UNLOCKED=false 并向上返回错误。
    __set_test_backend(Some(Arc::new(FailingVault {
        fail_get: true,
        fail_set: false,
        fail_delete: false,
        inner: MemoryVault::default(),
    })));
    assert!(app_lock_lock_now().is_err());
    assert!(!UNLOCKED.load(Ordering::SeqCst));
    assert!(is_currently_locked());
}

#[tokio::test]
async fn api_app_lock_lock_now_roundtrip() {
    let lock = crate::credential_vault::vault_test_serial_async().await;
    let _lock_gate = TestLockGateGuard::enable();
    __set_test_backend(Some(Arc::new(MemoryVault::default())));
    TEST_PBKDF2_ITERATIONS.store(1_000, Ordering::SeqCst);
    UNLOCKED.store(false, Ordering::SeqCst);
    __reset_rate_limit_for_test();

    assert_eq!(
        api::app_lock_lock_now().await.unwrap(),
        LockState::NotConfigured
    );
    assert!(!is_currently_locked());

    assert_eq!(
        api::app_lock_set_passphrase("correct-horse".into(), None)
            .await
            .unwrap(),
        LockState::Unlocked
    );
    assert!(!is_currently_locked());

    assert_eq!(api::app_lock_lock_now().await.unwrap(), LockState::Locked);
    assert!(is_currently_locked());
    assert!(require_unlocked_async().await.is_err());

    assert!(api::app_lock_verify("correct-horse".into()).await.unwrap());
    assert!(!is_currently_locked());

    TEST_PBKDF2_ITERATIONS.store(PBKDF2_ITERATIONS, Ordering::SeqCst);
    __reset_rate_limit_for_test();
    __set_test_backend(None);
    UNLOCKED.store(false, Ordering::SeqCst);
    drop(lock);
}

#[test]
fn concurrent_wrong_passphrase_attempts_are_serialized_by_rate_limit_guard() {
    let _guard = Guard::with_iterations(500);
    app_lock_set_passphrase("correct-horse".into(), None).expect("set passphrase");
    UNLOCKED.store(false, Ordering::SeqCst);

    let barrier = Arc::new(std::sync::Barrier::new(8));
    let mut handles = Vec::new();
    for _ in 0..8 {
        let b = Arc::clone(&barrier);
        handles.push(std::thread::spawn(move || {
            b.wait();
            app_lock_verify("wrong-horse".into())
        }));
    }
    let mut ok_false = 0usize;
    let mut rate_limited = 0usize;
    for h in handles {
        match h.join().expect("thread join") {
            Ok(false) => ok_false += 1,
            Err(msg) if msg.contains("too many failed") => rate_limited += 1,
            other => panic!("unexpected verify result: {other:?}"),
        }
    }
    assert_eq!(ok_false, MAX_VERIFY_FAILURES as usize);
    assert_eq!(rate_limited, 8 - MAX_VERIFY_FAILURES as usize);
}
