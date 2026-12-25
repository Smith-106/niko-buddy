// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use super::*;

#[test]
fn w3c5_os_vault_nonexistent_read_and_delete_when_store_available() {
    if keyring::Entry::store_status().is_ok() {
        let vault = OsVault;
        let account = format!("niko-buddy:w3c5-probe-{}", uuid::Uuid::new_v4().simple());
        // Read-only probe on a guaranteed nonexistent UUID key (never calls set).
        if let Ok(val) = vault.get(VAULT_SERVICE, &account) {
            assert!(val.is_none());
        }
        // Delete on a guaranteed nonexistent UUID key hits Err(NoEntry) => Ok(false) (L69) or Err(e) (L70).
        if let Ok(deleted) = vault.delete(VAULT_SERVICE, &account) {
            assert!(!deleted);
        }
    }
}

#[derive(Clone, Copy)]
enum StubVaultEntryMode {
    Ok,
    NoEntry,
    Fail,
}

struct StubVaultEntry {
    mode: StubVaultEntryMode,
}

impl KeyringEntryOps for StubVaultEntry {
    fn set_password(&self, _secret: &str) -> Result<(), keyring::Error> {
        match self.mode {
            StubVaultEntryMode::Ok => Ok(()),
            StubVaultEntryMode::NoEntry => Err(keyring::Error::NoEntry),
            StubVaultEntryMode::Fail => Err(keyring::Error::PlatformFailure(Box::new(
                std::io::Error::other("never-leak-vault-detail"),
            ))),
        }
    }

    fn get_password(&self) -> Result<String, keyring::Error> {
        match self.mode {
            StubVaultEntryMode::Ok => Ok("vault-val".to_string()),
            StubVaultEntryMode::NoEntry => Err(keyring::Error::NoEntry),
            StubVaultEntryMode::Fail => Err(keyring::Error::PlatformFailure(Box::new(
                std::io::Error::other("never-leak-vault-detail"),
            ))),
        }
    }

    fn delete_credential(&self) -> Result<(), keyring::Error> {
        match self.mode {
            StubVaultEntryMode::Ok => Ok(()),
            StubVaultEntryMode::NoEntry => Err(keyring::Error::NoEntry),
            StubVaultEntryMode::Fail => Err(keyring::Error::PlatformFailure(Box::new(
                std::io::Error::other("never-leak-vault-detail"),
            ))),
        }
    }
}

#[test]
fn w3c6_vault_entry_helpers_cover_all_ok_no_entry_and_opaque_error_paths() {
    let open_err = || {
        Err::<StubVaultEntry, keyring::Error>(keyring::Error::NoStorageAccess(Box::new(
            std::io::Error::other("never-leak-vault-detail"),
        )))
    };
    let secret = "super-secret-vault-input";

    // open entry failures (L42/L53/L65)
    let e_set_open = set_with_entry(open_err, secret).expect_err("set open err");
    assert!(e_set_open.contains("[credential_vault] entry: no-storage-access"));
    assert!(!e_set_open.contains("never-leak-vault-detail"));
    assert!(!e_set_open.contains(secret));
    let e_get_open = get_with_entry(open_err).expect_err("get open err");
    assert!(e_get_open.contains("[credential_vault] entry: no-storage-access"));
    let e_del_open = delete_with_entry(open_err).expect_err("delete open err");
    assert!(e_del_open.contains("[credential_vault] entry: no-storage-access"));

    // Ok paths
    assert!(set_with_entry(
        || Ok(StubVaultEntry {
            mode: StubVaultEntryMode::Ok
        }),
        secret
    )
    .is_ok());
    assert_eq!(
        get_with_entry(|| Ok(StubVaultEntry {
            mode: StubVaultEntryMode::Ok
        })),
        Ok(Some("vault-val".to_string()))
    );
    assert_eq!(
        delete_with_entry(|| Ok(StubVaultEntry {
            mode: StubVaultEntryMode::Ok
        })),
        Ok(true)
    );

    // NoEntry paths
    assert_eq!(
        get_with_entry(|| Ok(StubVaultEntry {
            mode: StubVaultEntryMode::NoEntry
        })),
        Ok(None)
    );
    assert_eq!(
        delete_with_entry(|| Ok(StubVaultEntry {
            mode: StubVaultEntryMode::NoEntry
        })),
        Ok(false)
    );

    // store/read/delete error paths (L45/L58/L70)
    let e_set = set_with_entry(
        || {
            Ok(StubVaultEntry {
                mode: StubVaultEntryMode::Fail,
            })
        },
        secret,
    )
    .expect_err("set err");
    assert!(e_set.contains("[credential_vault] store: platform-failure"));
    assert!(!e_set.contains("never-leak-vault-detail"));
    assert!(!e_set.contains(secret));
    let e_get = get_with_entry(|| {
        Ok(StubVaultEntry {
            mode: StubVaultEntryMode::Fail,
        })
    })
    .expect_err("get err");
    assert!(e_get.contains("[credential_vault] read: platform-failure"));
    let e_del = delete_with_entry(|| {
        Ok(StubVaultEntry {
            mode: StubVaultEntryMode::Fail,
        })
    })
    .expect_err("delete err");
    assert!(e_del.contains("[credential_vault] delete: platform-failure"));
}

#[test]
fn w3c7_os_vault_set_probe_when_store_available() {
    struct VaultProbeDeleteGuard {
        account: String,
    }

    impl Drop for VaultProbeDeleteGuard {
        fn drop(&mut self) {
            let _ = OsVault.delete(VAULT_SERVICE, &self.account);
        }
    }

    if keyring::Entry::store_status().is_ok() {
        let vault = OsVault;
        let account = format!("niko-buddy:w3c7-probe-{}", uuid::Uuid::new_v4().simple());
        let _cleanup = VaultProbeDeleteGuard {
            account: account.clone(),
        };
        let dummy = "w3c7-dummy-vault-probe-not-a-secret";
        if vault.set(VAULT_SERVICE, &account, dummy).is_ok() {
            if let Ok(Some(val)) = vault.get(VAULT_SERVICE, &account) {
                assert_eq!(val, dummy);
            }
            let _ = vault.delete(VAULT_SERVICE, &account);
        }
    }
}

#[test]
fn w3c8_os_vault_headless_probe_exercises_entry_ops() {
    struct VaultProbeDeleteGuard {
        account: String,
    }

    impl Drop for VaultProbeDeleteGuard {
        fn drop(&mut self) {
            let _ = OsVault.delete(VAULT_SERVICE, &self.account);
        }
    }

    if keyring::Entry::store_status().is_err() {
        let vault = OsVault;
        let account = format!("niko-buddy:w3c8-probe-{}", uuid::Uuid::new_v4().simple());
        let _cleanup = VaultProbeDeleteGuard {
            account: account.clone(),
        };
        let dummy = "w3c8-dummy-vault-probe-not-a-secret";

        let set_err = vault
            .set(VAULT_SERVICE, &account, dummy)
            .expect_err("headless OS vault set must fail safely");
        assert!(set_err.starts_with("[credential_vault] "), "{set_err}");
        assert!(!set_err.contains(dummy), "{set_err}");
        assert!(!set_err.contains(&account), "{set_err}");

        let get_err = vault
            .get(VAULT_SERVICE, &account)
            .expect_err("headless OS vault get must fail safely");
        assert!(get_err.starts_with("[credential_vault] "), "{get_err}");
        assert!(!get_err.contains(dummy), "{get_err}");
        assert!(!get_err.contains(&account), "{get_err}");

        let del_err = vault
            .delete(VAULT_SERVICE, &account)
            .expect_err("headless OS vault delete must fail safely");
        assert!(del_err.starts_with("[credential_vault] "), "{del_err}");
        assert!(!del_err.contains(dummy), "{del_err}");
        assert!(!del_err.contains(&account), "{del_err}");
    }
}

#[tokio::test]
async fn w4_vault_has_any_llm_key_probes_extra_known_and_api_guards() {
    struct ResetTestBackend;
    impl Drop for ResetTestBackend {
        fn drop(&mut self) {
            __set_test_backend(None);
        }
    }

    // 1) Locked app must reject api::vault_has_any_llm_key (must NOT nest inside vault_test_serial).
    {
        let _locked = crate::app_lock::TestLockedAppGuard::locked_async().await;
        let lock_err = api::vault_has_any_llm_key(None)
            .await
            .expect_err("locked app must reject vault_has_any_llm_key");
        assert!(
            lock_err.contains(crate::app_lock::APP_LOCK_LOCKED_ERR),
            "got: {lock_err}"
        );
    }

    // 2) Deterministic in-memory vault backend (works identically on Windows & headless Linux CI).
    let _vserial = vault_test_serial_async().await;
    __set_test_backend(Some(Arc::new(MemoryVault::default())));
    let _reset = ResetTestBackend;

    // Too many extra keys & invalid key rejected synchronously and via Tauri command.
    let too_many: Vec<String> = (0..=MAX_EXTRA_LLM_PROBE_KEYS)
        .map(|i| format!("llm-key:custom-{i}"))
        .collect();
    assert!(vault_has_any_llm_key_with_extra(Some(&too_many))
        .unwrap_err()
        .contains("too many extra probe keys"));
    assert!(vault_has_any_llm_key_with_extra(Some(&["forbidden-ns:secret".to_string()])).is_err());
    assert!(api::vault_has_any_llm_key(Some(too_many))
        .await
        .unwrap_err()
        .contains("too many extra probe keys"));
    assert!(
        api::vault_has_any_llm_key(Some(vec!["forbidden-ns:secret".to_string()]))
            .await
            .is_err()
    );

    // Empty vault returns false across full KNOWN_LLM_VAULT_PROBE_KEYS scan & duplicate extra keys.
    let custom_key = format!("llm-key:w4-probe-{}", uuid::Uuid::new_v4().simple());
    let known_key = KNOWN_LLM_VAULT_PROBE_KEYS[0].to_string();
    assert!(!vault_has_any_llm_key().expect("empty known scan ok"));
    assert!(
        !api::vault_has_any_llm_key(Some(vec![custom_key.clone(), custom_key.clone()]))
            .await
            .expect("empty api scan ok")
    );

    // Extra key hit -> delete -> known key hit.
    vault_put_secret(custom_key.clone(), "dummy-test-value".to_string()).expect("set custom key");
    assert!(
        vault_has_any_llm_key_with_extra(Some(std::slice::from_ref(&custom_key)))
            .expect("extra hit")
    );
    assert!(api::vault_has_any_llm_key(Some(vec![custom_key.clone()]))
        .await
        .expect("api extra hit"));
    assert!(vault_delete_secret(custom_key).expect("delete custom key"));

    vault_put_secret(known_key, "dummy-known-value".to_string()).expect("set known key");
    assert!(vault_has_any_llm_key().expect("known hit"));
    assert!(api::vault_has_any_llm_key(None)
        .await
        .expect("api known hit"));
}
