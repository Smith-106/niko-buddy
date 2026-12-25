// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use super::*;

async fn available_async_with<B, F>(make_backend: F) -> bool
where
    B: SecretBackend + 'static,
    F: FnOnce() -> B + Send + 'static,
{
    available_async_dyn(Box::new(move || Box::new(make_backend()))).await
}

/// 内存后端：测试专用，不触碰真实 OS 凭据库。
struct MemoryBackend {
    entries: std::sync::Mutex<std::collections::HashMap<(String, String), String>>,
}

impl MemoryBackend {
    fn new() -> Self {
        MemoryBackend {
            entries: std::sync::Mutex::new(std::collections::HashMap::new()),
        }
    }
}

impl SecretBackend for MemoryBackend {
    fn available(&self) -> bool {
        true
    }

    fn set(&self, service: &str, account: &str, secret: &str) -> Result<(), String> {
        let mut guard = self.entries.lock().unwrap();
        guard.insert(
            (service.to_string(), account.to_string()),
            secret.to_string(),
        );
        Ok(())
    }

    fn get(&self, service: &str, account: &str) -> Result<Option<String>, String> {
        let guard = self.entries.lock().unwrap();
        Ok(guard
            .get(&(service.to_string(), account.to_string()))
            .cloned())
    }

    fn delete(&self, service: &str, account: &str) -> Result<bool, String> {
        let mut guard = self.entries.lock().unwrap();
        Ok(guard
            .remove(&(service.to_string(), account.to_string()))
            .is_some())
    }
}

/// 不可用后端桩：模拟「OS 无凭据库」环境。
struct UnavailableBackend;

impl SecretBackend for UnavailableBackend {
    fn available(&self) -> bool {
        false
    }
    fn set(&self, _service: &str, _account: &str, _secret: &str) -> Result<(), String> {
        Err("backend must not be reached when unavailable".to_string())
    }
    fn get(&self, _service: &str, _account: &str) -> Result<Option<String>, String> {
        Err("backend must not be reached when unavailable".to_string())
    }
    fn delete(&self, _service: &str, _account: &str) -> Result<bool, String> {
        Err("backend must not be reached when unavailable".to_string())
    }
}

struct PanickingBackend;

impl SecretBackend for PanickingBackend {
    fn available(&self) -> bool {
        panic!("simulated keyring backend panic");
    }
    fn set(&self, _service: &str, _account: &str, _secret: &str) -> Result<(), String> {
        panic!("simulated keyring set panic");
    }
    fn get(&self, _service: &str, _account: &str) -> Result<Option<String>, String> {
        panic!("simulated keyring get panic");
    }
    fn delete(&self, _service: &str, _account: &str) -> Result<bool, String> {
        panic!("simulated keyring delete panic");
    }
}

#[test]
fn roundtrip() {
    let backend = MemoryBackend::new();
    let secret = "s3cr3t-not-echoed";

    let reference = put_with(&backend, "webdav", "proj-42", secret).expect("put");
    assert_eq!(reference, "nb:webdav:proj-42");
    assert!(!reference.contains(secret));

    let read_back = get_with(&backend, "webdav", "proj-42").expect("get");
    assert_eq!(read_back, secret);
    let target = resolve_target("webdav", "proj-42").expect("resolve");
    assert_eq!(target.service, "nb:webdav");
    assert_eq!(target.logical_account, "proj-42");
    assert!(target.bound_account.starts_with(&device_binding_prefix()));
    assert!(!reference.contains(&device_binding_prefix()));

    assert_eq!(
        get_with(&backend, "ignored", &reference).expect("get by ref"),
        secret
    );

    assert!(delete_with(&backend, "webdav", "proj-42").expect("delete"));
    assert!(!delete_with(&backend, "webdav", "proj-42").expect("delete again"));
    assert!(get_with(&backend, "webdav", "proj-42").is_err());

    assert_eq!(
        resolve_credential_ref("nb:webdav:proj-42").expect("resolve ref"),
        ("webdav".to_string(), "proj-42".to_string())
    );
    assert!(resolve_credential_ref("webdav:proj-42").is_err());
    assert!(resolve_credential_ref("nb:webdav").is_err());
    assert!(resolve_credential_ref("nb:webdav:").is_err());
    assert!(resolve_credential_ref("nb:bad/domain:proj").is_err());
    assert!(normalize_service("WebDAV").is_ok());
    assert!(normalize_service("bad/domain").is_err());
    assert!(normalize_service("").is_err());
    assert!(build_credential_ref("webdav", "  ").is_err());
    assert!(bind_account_with_prefix("abcd", "   ").is_err());
}

#[test]
fn github_and_webdav_domains_are_namespaced_and_guarded() {
    let backend = MemoryBackend::new();
    let token = "ghp_never_echoed";

    let reference = put_with(&backend, GITHUB_SECRET_DOMAIN, "niko", token).expect("put github");
    assert_eq!(reference, "nb:github:niko");
    assert!(!reference.contains(token));
    assert!(is_github_credential_ref(&reference));
    assert_eq!(
        get_with(&backend, "ignored", &reference).expect("get"),
        token
    );
    let target = resolve_target("ignored", &reference).expect("resolve");
    assert_eq!(target.service, "nb:github");
    assert_eq!(target.logical_account, "niko");

    assert_eq!(
        github_credential_ref("niko").expect("ref"),
        "nb:github:niko"
    );
    assert_eq!(
        require_github_credential_ref("nb:github:niko").expect("require"),
        ("github".to_string(), "niko".to_string())
    );
    for other in ["nb:webdav:niko", "nb:githubx:niko", "github:niko", ""] {
        assert!(require_github_credential_ref(other).is_err());
    }
    assert!(!is_github_credential_ref("nb:webdav:niko"));

    assert!(is_webdav_credential_ref("nb:webdav:p1"));
    assert!(!is_webdav_credential_ref("nb:github:p1"));
    assert_eq!(
        require_webdav_credential_ref("nb:webdav:p1").expect("require webdav"),
        ("webdav".to_string(), "p1".to_string())
    );
    for other in ["nb:github:p1", "nb:webdavx:p1", "nb:webdav:", ""] {
        assert!(require_webdav_credential_ref(other).is_err());
    }

    assert!(delete_with(&backend, GITHUB_SECRET_DOMAIN, "niko").expect("delete"));
    assert!(!delete_with(&backend, GITHUB_SECRET_DOMAIN, "niko").expect("delete again"));
    assert!(get_with(&backend, "ignored", &reference).is_err());
}

#[test]
fn opaque_maps_all_keyring_error_variants_without_leaking_details() {
    let io_err = || Box::new(std::io::Error::other("super-secret-value"));
    assert_eq!(opaque(&keyring::Error::NoEntry), "no-entry");
    assert_eq!(
        opaque(&keyring::Error::NoStorageAccess(io_err())),
        "no-storage-access"
    );
    assert_eq!(
        opaque(&keyring::Error::PlatformFailure(io_err())),
        "platform-failure"
    );
    assert_eq!(
        opaque(&keyring::Error::BadEncoding(b"secret".to_vec())),
        "bad-encoding"
    );
    assert_eq!(
        opaque(&keyring::Error::BadDataFormat(b"secret".to_vec(), io_err())),
        "bad-data-format"
    );
    assert_eq!(
        opaque(&keyring::Error::BadStoreFormat("secret".into())),
        "bad-store-format"
    );
    assert_eq!(
        opaque(&keyring::Error::TooLong("secret".into(), 10)),
        "unknown"
    );
    assert_eq!(
        opaque(&keyring::Error::Invalid("secret".into(), "bad".into())),
        "unknown"
    );
}

#[test]
fn github_store_probe_degrades_without_bare_error() {
    assert_eq!(
        probe_with(&MemoryBackend::new()),
        CredentialProbe::Available
    );
    let CredentialProbe::Degraded(message) = probe_with(&UnavailableBackend) else {
        panic!("unavailable backend must degrade, not report available");
    };
    assert!(message.contains("unavailable"));
    assert!(message.contains("plaintext"));
    assert!(!message.contains("s3cr3t"));
    if cfg!(target_os = "linux") {
        assert!(message.contains("Secret Service"));
    }
    let _ = store_status_sync();
}

#[test]
fn unavailable_is_reported() {
    let backend = UnavailableBackend;
    assert!(!available_with(&backend));

    let put = put_with(&backend, "webdav", "proj-42", "secret").unwrap_err();
    assert!(put.contains("unavailable"));
    assert!(put.contains("plaintext"));

    let get = get_with(&backend, "webdav", "proj-42").unwrap_err();
    assert!(get.contains("unavailable"));

    let delete = delete_with(&backend, "webdav", "proj-42").unwrap_err();
    assert!(delete.contains("unavailable"));

    let leaked = "s3cr3t-not-echoed";
    let with_value = put_with(&backend, "webdav", "proj-42", leaked).unwrap_err();
    assert!(!with_value.contains(leaked));
}

#[test]
fn reserved_secret_domains_and_prefixes_are_rejected_across_put_get_delete() {
    let backend = MemoryBackend::new();

    for (service, account) in [
        ("mcp-server", "bearer-token"),
        ("mcp-server:", "bearer-token"),
        ("applock", "passphrase"),
        ("mcp-remote", "srv1"),
        ("mcp", "github"),
        ("mcp:", "github"),
        ("  MCP-SERVER  ", "token"),
        ("  MCP  ", "github"),
        ("webdav", "mcp-server:bearer-token"),
        ("webdav", "nb:mcp-server:bearer-token"),
        ("webdav", "nb:webdav:mcp-server"),
        ("webdav", "nb:webdav:applock"),
        ("webdav", "applock:passphrase"),
        ("webdav", "nb:applock:passphrase"),
        ("webdav", "mcp:github"),
        ("webdav", "nb:mcp:github"),
        ("github", "nb:mcp-remote:srv1"),
        ("nb:mcp-remote", "srv1"),
        ("niko-buddy:mcp-server", "bearer-token"),
        ("niko-buddy:mcp", "github"),
    ] {
        let put_err = put_with(&backend, service, account, "secret-value")
            .expect_err("reserved put must be rejected");
        assert!(
            put_err.contains("reserved for internal backend use")
                || put_err.contains("[secret_store] Access denied"),
            "unexpected put error for ({service}, {account}): {put_err}"
        );
        assert!(get_with(&backend, service, account).is_err());
        assert!(delete_with(&backend, service, account).is_err());
    }

    let ref_webdav = put_with(&backend, "webdav", "proj-1", "pass-123").expect("webdav put");
    assert_eq!(ref_webdav, "nb:webdav:proj-1");
    assert_eq!(get_with(&backend, "", &ref_webdav).unwrap(), "pass-123");
    assert!(delete_with(&backend, "webdav", "proj-1").unwrap());
}

#[test]
fn def_w2_055_legacy_drifted_binding_stays_readable_and_deletable() {
    let backend = MemoryBackend::new();
    let stable_prefix = "1111222233334444";
    let legacy_prefix = "aaaabbbbccccdddd";

    backend
        .set(
            "nb:webdav",
            &format!("{legacy_prefix}:proj-legacy"),
            "old-secret",
        )
        .expect("seed legacy entry");

    let target =
        resolve_target_with_prefixes("webdav", "proj-legacy", stable_prefix, Some(legacy_prefix))
            .expect("resolve target");
    assert_eq!(target.bound_account, format!("{stable_prefix}:proj-legacy"));
    assert_eq!(
        target.legacy_bound_account.as_deref(),
        Some("aaaabbbbccccdddd:proj-legacy")
    );
    assert_eq!(
        get_with_target(&backend, &target).expect("legacy fallback read must succeed"),
        "old-secret"
    );
    assert!(delete_with_target(&backend, &target).expect("legacy fallback delete must succeed"));
    assert!(get_with_target(&backend, &target).is_err());

    // Equal prefixes skip legacy slot cleanly.
    let same =
        resolve_target_with_prefixes("webdav", "proj-same", stable_prefix, Some(stable_prefix))
            .unwrap();
    assert_eq!(same.legacy_bound_account, None);
    assert!(!delete_with_target(&backend, &same).unwrap());
}

#[tokio::test]
async fn secret_available_offloads_to_blocking_and_fails_closed_on_panic() {
    assert!(available_async_with(MemoryBackend::new).await);
    assert!(!available_async_with(|| UnavailableBackend).await);
    assert!(!available_async_with(|| PanickingBackend).await);
    let _ = secret_available().await;
}

#[tokio::test(flavor = "current_thread")]
async fn secret_commands_reject_when_app_locked_and_reserved_when_unlocked() {
    {
        let _locked = crate::app_lock::TestLockedAppGuard::locked_async().await;
        assert!(!secret_available().await);
        assert!(secret_put("webdav".into(), "p".into(), "s".into())
            .await
            .is_err());
        assert!(secret_delete("webdav".into(), "p".into()).await.is_err());
    }
    let put_err = secret_put("mcp-server".into(), "tok".into(), "val".into())
        .await
        .unwrap_err();
    assert!(
        put_err.contains("reserved") || put_err.contains("unavailable"),
        "{put_err}"
    );
    let del_err = secret_delete("mcp-server".into(), "tok".into())
        .await
        .unwrap_err();
    assert!(
        del_err.contains("reserved") || del_err.contains("unavailable"),
        "{del_err}"
    );
}

struct FailingBackend {
    fail_on_legacy: bool,
}

impl SecretBackend for FailingBackend {
    fn available(&self) -> bool {
        true
    }
    fn set(&self, _service: &str, _account: &str, _secret: &str) -> Result<(), String> {
        Err("simulated set failure".to_string())
    }
    fn get(&self, _service: &str, account: &str) -> Result<Option<String>, String> {
        if self.fail_on_legacy && !account.starts_with("legacy:") {
            return Ok(None);
        }
        Err("simulated get failure".to_string())
    }
    fn delete(&self, _service: &str, account: &str) -> Result<bool, String> {
        if self.fail_on_legacy && !account.starts_with("legacy:") {
            return Ok(false);
        }
        Err("simulated delete failure".to_string())
    }
}

#[test]
fn error_propagation_and_malformed_ref_paths() {
    // build_credential_ref rejects invalid domain
    assert!(build_credential_ref("bad/domain", "acc").is_err());

    // Malformed nb: account in reject_reserved_secret_target & resolve_target_with_prefixes
    assert!(resolve_target_with_prefixes("webdav", "nb:malformed", "abcd", None).is_err());
    assert!(resolve_target_with_prefixes("bad/domain", "acc", "abcd", None).is_err());
    assert!(resolve_target_with_prefixes("webdav", "   ", "abcd", None).is_err());

    // Backend error propagation on put / get (primary & legacy) / delete (primary & legacy)
    let fail_primary = FailingBackend {
        fail_on_legacy: false,
    };
    assert_eq!(
        put_with(&fail_primary, "webdav", "p1", "sec").unwrap_err(),
        "simulated set failure"
    );
    let target =
        resolve_target_with_prefixes("webdav", "p1", "primary", Some("legacy")).expect("target");
    assert_eq!(
        get_with_target(&fail_primary, &target).unwrap_err(),
        "simulated get failure"
    );
    assert_eq!(
        delete_with_target(&fail_primary, &target).unwrap_err(),
        "simulated delete failure"
    );

    let fail_legacy = FailingBackend {
        fail_on_legacy: true,
    };
    assert_eq!(
        get_with_target(&fail_legacy, &target).unwrap_err(),
        "simulated get failure"
    );
    assert_eq!(
        delete_with_target(&fail_legacy, &target).unwrap_err(),
        "simulated delete failure"
    );
}

#[test]
fn mock_runtime_ipc_covers_secret_commands_when_locked() {
    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .expect("current-thread runtime");
    rt.block_on(async {
        let _locked = crate::app_lock::TestLockedAppGuard::locked_async().await;
        assert!(
            secret_put("webdav".to_string(), "p1".to_string(), "s".to_string())
                .await
                .is_err()
        );
        assert!(secret_delete("webdav".to_string(), "p1".to_string())
            .await
            .is_err());
        assert!(!secret_available().await);
    });
}

#[test]
fn w3c_secret_store_nb_ref_reserved_and_legacy_prefix_edges() {
    // Valid nb:webdav ref passed as account resolves service & logical account.
    let resolved = resolve_target_with_prefixes("ignored", "nb:webdav:profile-1", "p1", Some("l1"))
        .expect("nb:webdav ref resolves");
    assert_eq!(resolved.service, "nb:webdav");
    assert_eq!(resolved.logical_account, "profile-1");
    assert!(resolved.legacy_bound_account.is_some());

    // Same primary & legacy prefix yields legacy_bound_account = None.
    let same_prefix = resolve_target_with_prefixes("webdav", "profile-1", "p1", Some("p1"))
        .expect("same prefix ok");
    assert!(same_prefix.legacy_bound_account.is_none());

    // Reserved domain/prefix behind nb: ref is rejected fail-closed.
    assert!(resolve_target_with_prefixes("webdav", "nb:mcp-server:x", "p1", None).is_err());
    assert!(resolve_target_with_prefixes("webdav", "nb:webdav:mcp:x", "p1", None).is_err());
    assert!(resolve_target_with_prefixes("webdav", "nb:github:", "p1", None).is_err());

    // require_github_credential_ref rejects empty account after valid prefix.
    assert!(require_github_credential_ref("nb:github:").is_err());
    assert!(require_github_credential_ref("nb:webdav:p1").is_err());
    assert!(require_webdav_credential_ref("nb:webdav:").is_err());
}

#[test]
fn w3c2_probe_with_available_async_with_and_degraded_message() {
    let msg = github_store_degraded_message();
    assert!(!msg.is_empty());
    #[cfg(target_os = "linux")]
    assert!(msg.contains("Secret Service"), "got: {msg}");

    let mem = MemoryBackend::new();
    assert_eq!(probe_with(&mem), CredentialProbe::Available);
    assert_eq!(
        probe_with(&UnavailableBackend),
        CredentialProbe::Degraded(msg)
    );

    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .expect("rt");
    rt.block_on(async {
        assert!(available_async_with(MemoryBackend::new).await);
        assert!(!available_async_with(|| UnavailableBackend).await);
        assert!(!available_async_with(|| PanickingBackend).await);
    });

    assert!(resolve_target_with_prefixes("webdav", "   ", "prim", Some("legacy")).is_err());
    assert!(resolve_target_with_prefixes("bad/svc", "p1", "prim", None).is_err());
    let with_legacy =
        resolve_target_with_prefixes("webdav", "p1", "prim", Some("legacy")).expect("legacy ok");
    assert_eq!(
        with_legacy.legacy_bound_account.as_deref(),
        Some("legacy:p1")
    );
}

#[test]
fn w3c4_os_keyring_backend_errors_when_store_unavailable() {
    let backend = OsKeyringBackend;
    if !backend.available() {
        let secret = "w3c4-never-leaked-dummy";
        let err_set = backend
            .set("nb:w3c4-probe", "probe", secret)
            .expect_err("unavailable OS keyring set must fail");
        assert!(err_set.starts_with("[secret_store]"), "{err_set}");
        assert!(!err_set.contains(secret));

        let err_get = backend
            .get("nb:w3c4-probe", "probe")
            .expect_err("unavailable OS keyring get must fail");
        assert!(err_get.starts_with("[secret_store]"), "{err_get}");

        let err_del = backend
            .delete("nb:w3c4-probe", "probe")
            .expect_err("unavailable OS keyring delete must fail");
        assert!(err_del.starts_with("[secret_store]"), "{err_del}");
    }
}
