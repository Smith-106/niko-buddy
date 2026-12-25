// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use super::*;

#[test]
fn w3c5_os_keyring_readonly_probe_when_store_available() {
    let backend = OsKeyringBackend;
    if backend.available() {
        let probe_account = format!("w3c5-probe-{}", uuid::Uuid::new_v4().simple());
        // Read-only / nonexistent delete probe (never calls set on real OS keyring).
        if let Ok(val) = backend.get("nb:w3c5-probe", &probe_account) {
            assert!(val.is_none());
        }
        if let Ok(deleted) = backend.delete("nb:w3c5-probe", &probe_account) {
            assert!(!deleted);
        }
    }
}

#[test]
fn w3c5_resolve_target_nb_ref_and_legacy_prefix_edges() {
    // Exercises L260/L273 valid branches with distinct primary and legacy prefixes.
    let target = resolve_target_with_prefixes(
        "ignored",
        "nb:webdav:proj-w3c5",
        "primary16",
        Some("legacy16"),
    )
    .expect("valid nb:webdav ref should resolve");
    assert_eq!(target.service, "nb:webdav");
    assert_eq!(target.logical_account, "proj-w3c5");
    assert_eq!(target.bound_account, "primary16:proj-w3c5");
    assert_eq!(
        target.legacy_bound_account.as_deref(),
        Some("legacy16:proj-w3c5")
    );

    // Invalid domain inside nb: ref hits L260 error path via resolve_credential_ref.
    let err = resolve_target_with_prefixes("ignored", "nb:bad.domain:acct", "p", None)
        .map(|_| ())
        .expect_err("invalid domain must fail");
    assert!(err.contains("[a-z0-9_-]"), "{err}");
}

#[derive(Clone, Copy)]
enum StubEntryMode {
    Ok,
    NoEntry,
    Fail,
}

struct StubKeyringEntry {
    mode: StubEntryMode,
}

impl KeyringEntryOps for StubKeyringEntry {
    fn set_password(&self, _secret: &str) -> Result<(), keyring::Error> {
        match self.mode {
            StubEntryMode::Ok => Ok(()),
            StubEntryMode::NoEntry => Err(keyring::Error::NoEntry),
            StubEntryMode::Fail => Err(keyring::Error::PlatformFailure(Box::new(
                std::io::Error::other("never-leak-detail"),
            ))),
        }
    }

    fn get_password(&self) -> Result<String, keyring::Error> {
        match self.mode {
            StubEntryMode::Ok => Ok("stored-value".to_string()),
            StubEntryMode::NoEntry => Err(keyring::Error::NoEntry),
            StubEntryMode::Fail => Err(keyring::Error::PlatformFailure(Box::new(
                std::io::Error::other("never-leak-detail"),
            ))),
        }
    }

    fn delete_credential(&self) -> Result<(), keyring::Error> {
        match self.mode {
            StubEntryMode::Ok => Ok(()),
            StubEntryMode::NoEntry => Err(keyring::Error::NoEntry),
            StubEntryMode::Fail => Err(keyring::Error::PlatformFailure(Box::new(
                std::io::Error::other("never-leak-detail"),
            ))),
        }
    }
}

#[test]
fn w3c6_keyring_entry_helpers_cover_all_ok_no_entry_and_opaque_error_paths() {
    let open_err = || {
        Err::<StubKeyringEntry, keyring::Error>(keyring::Error::NoStorageAccess(Box::new(
            std::io::Error::other("never-leak-detail"),
        )))
    };
    let secret = "super-secret-input";

    // open entry failures (L103/L116/L130)
    let e_set_open = set_with_entry(open_err, secret).expect_err("set open err");
    assert!(e_set_open.contains("open entry failed: no-storage-access"));
    assert!(!e_set_open.contains("never-leak-detail"));
    assert!(!e_set_open.contains(secret));
    let e_get_open = get_with_entry(open_err).expect_err("get open err");
    assert!(e_get_open.contains("open entry failed: no-storage-access"));
    let e_del_open = delete_with_entry(open_err).expect_err("delete open err");
    assert!(e_del_open.contains("open entry failed: no-storage-access"));

    // Ok paths (L107/L120/L134)
    assert!(set_with_entry(
        || Ok(StubKeyringEntry {
            mode: StubEntryMode::Ok
        }),
        secret
    )
    .is_ok());
    assert_eq!(
        get_with_entry(|| Ok(StubKeyringEntry {
            mode: StubEntryMode::Ok
        })),
        Ok(Some("stored-value".to_string()))
    );
    assert_eq!(
        delete_with_entry(|| Ok(StubKeyringEntry {
            mode: StubEntryMode::Ok
        })),
        Ok(true)
    );

    // NoEntry paths (L121/L135)
    assert_eq!(
        get_with_entry(|| Ok(StubKeyringEntry {
            mode: StubEntryMode::NoEntry
        })),
        Ok(None)
    );
    assert_eq!(
        delete_with_entry(|| Ok(StubKeyringEntry {
            mode: StubEntryMode::NoEntry
        })),
        Ok(false)
    );

    // operation error paths (L108/L122/L136)
    let e_set = set_with_entry(
        || {
            Ok(StubKeyringEntry {
                mode: StubEntryMode::Fail,
            })
        },
        secret,
    )
    .expect_err("set err");
    assert!(e_set.contains("write failed: platform-failure"));
    assert!(!e_set.contains("never-leak-detail"));
    assert!(!e_set.contains(secret));
    let e_get = get_with_entry(|| {
        Ok(StubKeyringEntry {
            mode: StubEntryMode::Fail,
        })
    })
    .expect_err("get err");
    assert!(e_get.contains("read failed: platform-failure"));
    let e_del = delete_with_entry(|| {
        Ok(StubKeyringEntry {
            mode: StubEntryMode::Fail,
        })
    })
    .expect_err("delete err");
    assert!(e_del.contains("delete failed: platform-failure"));

    // Same primary & legacy prefix collapses legacy_bound_account to None.
    let same = resolve_target_with_prefixes("webdav", "proj", "same16", Some("same16"))
        .expect("same prefix ok");
    assert!(same.legacy_bound_account.is_none());
}

#[test]
fn w3c7_os_keyring_set_probe_and_sync_helpers() {
    struct ProbeDeleteGuard {
        service: &'static str,
        account: String,
    }

    impl Drop for ProbeDeleteGuard {
        fn drop(&mut self) {
            let _ = OsKeyringBackend.delete(self.service, &self.account);
        }
    }

    let backend = OsKeyringBackend;
    let probe_service = "nb:w3c7-probe";
    let probe_account = format!("w3c7-{}", uuid::Uuid::new_v4().simple());

    // Cover `is_available_sync` and `read_secret_sync` on a guaranteed nonexistent UUID entry.
    let _avail = is_available_sync();
    let missing_ref = format!("{probe_service}:missing-{probe_account}");
    assert!(read_secret_sync("", &missing_ref).is_err());

    if backend.available() {
        let _cleanup = ProbeDeleteGuard {
            service: probe_service,
            account: probe_account.clone(),
        };
        let dummy = "w3c7-dummy-probe-not-a-secret";
        if backend.set(probe_service, &probe_account, dummy).is_ok() {
            if let Ok(Some(val)) = backend.get(probe_service, &probe_account) {
                assert_eq!(val, dummy);
            }
            let _ = backend.delete(probe_service, &probe_account);
        }
    }
}

#[test]
fn w3c8_os_keyring_headless_probe_and_github_helpers() {
    struct ProbeDeleteGuard {
        service: &'static str,
        account: String,
    }

    impl Drop for ProbeDeleteGuard {
        fn drop(&mut self) {
            let _ = OsKeyringBackend.delete(self.service, &self.account);
        }
    }

    let degraded = github_store_degraded_message();
    assert!(degraded.contains("[secret_store]"), "{degraded}");
    let status_ok = store_status_sync();
    let probe = github_store_probe();
    if status_ok {
        assert_eq!(probe, CredentialProbe::Available);
    } else {
        assert_eq!(probe, CredentialProbe::Degraded(degraded));
    }

    let backend = OsKeyringBackend;
    if !backend.available() {
        let probe_service = "nb:w3c8-probe";
        let probe_account = format!("w3c8-{}", uuid::Uuid::new_v4().simple());
        let _cleanup = ProbeDeleteGuard {
            service: probe_service,
            account: probe_account.clone(),
        };
        let dummy = "w3c8-dummy-probe-not-a-secret";

        let set_err = backend
            .set(probe_service, &probe_account, dummy)
            .expect_err("headless OS keyring set must fail safely");
        assert!(set_err.contains("[secret_store]"), "{set_err}");
        assert!(!set_err.contains(dummy), "{set_err}");
        assert!(!set_err.contains(&probe_account), "{set_err}");

        let get_err = backend
            .get(probe_service, &probe_account)
            .expect_err("headless OS keyring get must fail safely");
        assert!(get_err.contains("[secret_store]"), "{get_err}");
        assert!(!get_err.contains(dummy), "{get_err}");
        assert!(!get_err.contains(&probe_account), "{get_err}");

        let del_err = backend
            .delete(probe_service, &probe_account)
            .expect_err("headless OS keyring delete must fail safely");
        assert!(del_err.contains("[secret_store]"), "{del_err}");
        assert!(!del_err.contains(dummy), "{del_err}");
        assert!(!del_err.contains(&probe_account), "{del_err}");
    }
}

#[tokio::test]
async fn w3c11_domain_ref_guards_and_locked_secret_commands() {
    assert_eq!(
        github_credential_ref("proj-1").expect("github ref"),
        "nb:github:proj-1"
    );
    assert!(is_github_credential_ref("  nb:github:acct  "));
    assert!(!is_github_credential_ref("nb:webdav:acct"));
    assert!(is_webdav_credential_ref("  nb:webdav:acct  "));
    assert!(!is_webdav_credential_ref("nb:github:acct"));

    assert_eq!(
        require_webdav_credential_ref("nb:webdav:proj-a").expect("webdav ok"),
        ("webdav".to_string(), "proj-a".to_string())
    );
    assert!(require_webdav_credential_ref("nb:github:proj-a")
        .unwrap_err()
        .contains("must start with nb:webdav:"));
    assert!(require_webdav_credential_ref("nb:webdav:")
        .unwrap_err()
        .contains("empty"));

    assert_eq!(
        require_github_credential_ref("nb:github:proj-b").expect("github ok"),
        ("github".to_string(), "proj-b".to_string())
    );
    assert!(require_github_credential_ref("nb:webdav:proj-b")
        .unwrap_err()
        .contains("must start with nb:github:"));
    assert!(require_github_credential_ref("nb:github:")
        .unwrap_err()
        .contains("empty"));

    {
        let _locked = crate::app_lock::TestLockedAppGuard::locked_async().await;
        assert!(!secret_available().await);
        assert!(secret_put("webdav".into(), "acct".into(), "sec".into())
            .await
            .unwrap_err()
            .contains("[app_lock]"));
        assert!(secret_delete("webdav".into(), "acct".into())
            .await
            .unwrap_err()
            .contains("[app_lock]"));
    }

    // Unlocked secret_available invokes available_async_with(default_backend).
    let _serial = crate::tauri_test_harness::global_test_serial_async().await;
    let _gate = crate::app_lock::TestLockGateGuard::enable();
    let _ = secret_available().await;
}
