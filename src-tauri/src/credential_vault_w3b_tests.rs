// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use super::*;

struct VaultGuard {
    _lock: tokio::sync::MutexGuard<'static, ()>,
}

impl VaultGuard {
    fn new() -> Self {
        let lock = vault_test_serial();
        __set_test_backend(Some(Arc::new(MemoryVault::default())));
        Self { _lock: lock }
    }

    async fn new_async() -> Self {
        let lock = vault_test_serial_async().await;
        __set_test_backend(Some(Arc::new(MemoryVault::default())));
        Self { _lock: lock }
    }
}

impl Drop for VaultGuard {
    fn drop(&mut self) {
        __set_test_backend(None);
    }
}

#[test]
fn account_for_rejects_backslash_whitespace_and_control_chars() {
    let _guard = VaultGuard::new();
    assert!(account_for("   ").is_err());
    assert!(account_for("a\\b").is_err());
    assert!(account_for("a\nb").is_err());
    assert!(account_for("a\0b").is_err());
    assert!(account_for("a\tb").is_err());
}

#[test]
fn sync_vault_helpers_propagate_invalid_key_and_empty_secret_errors() {
    let _guard = VaultGuard::new();
    assert!(vault_put_secret("bad/key".into(), "val".into()).is_err());
    assert!(vault_put_secret("llm-key:empty".into(), String::new()).is_err());
    assert!(vault_get_secret("bad\\key".into()).is_err());
    assert!(vault_has_secret("bad key".into()).is_err());
    assert!(vault_delete_secret("bad\nkey".into()).is_err());
}

#[tokio::test]
async fn api_vault_commands_enforce_webview_key_rules_with_memory_vault() {
    let _guard = VaultGuard::new_async().await;
    crate::app_lock::__set_unlocked_for_test(true);

    // Reserved namespace rejected across has/delete.
    let err_has_res = api::vault_has_secret("mcp-server:foo".into())
        .await
        .unwrap_err();
    assert!(err_has_res.contains("reserved"), "got: {err_has_res}");
    let err_del_res = api::vault_delete_secret("applock:pin".into())
        .await
        .unwrap_err();
    assert!(err_del_res.contains("reserved"), "got: {err_del_res}");

    // Non-allowlisted prefix rejected.
    let err_has_other = api::vault_has_secret("other:foo".into()).await.unwrap_err();
    assert!(err_has_other.contains("allowlist"), "got: {err_has_other}");
    let err_del_other = api::vault_delete_secret("other:foo".into())
        .await
        .unwrap_err();
    assert!(err_del_other.contains("allowlist"), "got: {err_del_other}");

    // Allowlisted prefix containing separator passes allowlist check and fails inner account_for.
    let err_has_sep = api::vault_has_secret("llm-key:a/b".into())
        .await
        .unwrap_err();
    assert!(
        err_has_sep.contains("path separators"),
        "got: {err_has_sep}"
    );
    let err_del_sep = api::vault_delete_secret("llm-key:a/b".into())
        .await
        .unwrap_err();
    assert!(
        err_del_sep.contains("path separators"),
        "got: {err_del_sep}"
    );

    // Valid allowlisted key write/probe/delete roundtrip strictly backed by MemoryVault, while WebView read stays forbidden.
    let key = "llm-key:w3b-test".to_string();
    let reference = api::vault_put_secret(key.clone(), "stub-secret".into())
        .await
        .expect("put via memory vault");
    assert_eq!(reference, format!("{VAULT_SERVICE}:{key}"));
    let read_err = api::vault_get_secret(key.clone())
        .await
        .expect_err("WebView plaintext read must stay forbidden");
    assert!(
        read_err.contains("VAULT_WEBVIEW_READ_FORBIDDEN"),
        "got: {read_err}"
    );
    assert_eq!(
        vault_get_secret(key.clone()).unwrap().as_deref(),
        Some("stub-secret")
    );
    assert!(api::vault_has_secret(key.clone()).await.unwrap());
    assert!(api::vault_delete_secret(key.clone()).await.unwrap());
    assert!(!api::vault_has_secret(key).await.unwrap());
}

#[test]
fn w3c4_os_vault_errors_when_store_unavailable() {
    let _serial = vault_test_serial();
    __set_test_backend(None);
    let _ = vault_available();
    if keyring::Entry::store_status().is_err() {
        let vault = OsVault;
        let secret = "w3c4-never-leaked-vault-dummy";
        let err_set = vault
            .set(VAULT_SERVICE, "niko-buddy:w3c4-probe", secret)
            .expect_err("unavailable OS vault set must fail");
        assert!(err_set.starts_with("[credential_vault]"), "{err_set}");
        assert!(!err_set.contains(secret));

        let err_get = vault
            .get(VAULT_SERVICE, "niko-buddy:w3c4-probe")
            .expect_err("unavailable OS vault get must fail");
        assert!(err_get.starts_with("[credential_vault]"), "{err_get}");

        let err_del = vault
            .delete(VAULT_SERVICE, "niko-buddy:w3c4-probe")
            .expect_err("unavailable OS vault delete must fail");
        assert!(err_del.starts_with("[credential_vault]"), "{err_del}");
    }
}
