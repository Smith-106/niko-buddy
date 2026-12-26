// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use super::*;

struct Guard {
    _lock: tokio::sync::MutexGuard<'static, ()>,
}

impl Guard {
    fn new() -> Guard {
        let lock = vault_test_serial();
        __set_test_backend(Some(Arc::new(MemoryVault::default())));
        Guard { _lock: lock }
    }

    async fn new_async() -> Guard {
        let lock = vault_test_serial_async().await;
        __set_test_backend(Some(Arc::new(MemoryVault::default())));
        Guard { _lock: lock }
    }
}

impl Drop for Guard {
    fn drop(&mut self) {
        __set_test_backend(None);
    }
}

#[test]
fn account_uses_app_namespace_prefix() {
    let _guard = Guard::new();
    assert_eq!(account_for("api-key").unwrap(), "niko-buddy:api-key");
    assert!(account_for("").is_err());
    assert!(account_for("a/b").is_err());
    assert!(account_for("a b").is_err());
    assert_eq!(
        account_for("applock:passphrase").unwrap(),
        "niko-buddy:applock:passphrase"
    );
    assert_eq!(VAULT_SERVICE, "com.nikobuddy.app");
}

#[test]
fn put_get_has_delete_roundtrip() {
    let _guard = Guard::new();
    let reference = vault_put_secret("api-key".into(), "SECRET-VALUE".into()).unwrap();
    assert_eq!(reference, "com.nikobuddy.app:api-key");
    assert!(!reference.contains("SECRET-VALUE"));
    assert_eq!(
        vault_get_secret("api-key".into()).unwrap().as_deref(),
        Some("SECRET-VALUE")
    );
    assert!(vault_has_secret("api-key".into()).unwrap());
    assert!(vault_delete_secret("api-key".into()).unwrap());
    assert!(!vault_has_secret("api-key".into()).unwrap());
    assert!(!vault_delete_secret("api-key".into()).unwrap());
    assert!(vault_get_secret("api-key".into()).unwrap().is_none());
}

#[test]
fn empty_secret_is_rejected() {
    let _guard = Guard::new();
    assert!(vault_put_secret("k".into(), String::new()).is_err());
}

/// C5 + verify-4：凭据既不落入数据区路径，也不出现在任何项目文件中。
///
/// 双向自检：(1) 源码级——本模块不含数据区路径常量；
/// (2) 运行期——经凭据库写入的秘密在整棵项目树里搜不到。
#[test]
fn secret_not_in_data_sections() {
    let _guard = Guard::new();

    let source = include_str!("credential_vault.rs");
    for needle in data_section_names().iter() {
        // 本模块 MUST NOT 持有数据区路径常量。
        assert!(
            !source.contains(needle.as_str()),
            "credential_vault must not reference data-section path {}",
            needle
        );
    }

    let secret = ["leak", "probe", "0xDEADBEEF"].join("-");
    vault_put_secret("probe".into(), secret.clone()).unwrap();

    let root = std::env::temp_dir().join(format!(
        "nb-vault-probe-{}-{}",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0)
    ));
    let dirs = [
        root.join("QM").join("raw"),
        root.join(".novel").join("snapshots"),
    ];
    for dir in dirs.iter() {
        std::fs::create_dir_all(dir).expect("mkdir");
        std::fs::write(dir.join("status.json"), b"{}").expect("write");
    }

    let mut leaked = Vec::new();
    let mut stack = vec![root.clone()];
    while let Some(dir) = stack.pop() {
        let Ok(entries) = std::fs::read_dir(&dir) else {
            continue;
        };
        for entry in entries.flatten() {
            let path = entry.path();
            if path.is_dir() {
                stack.push(path);
            } else if let Ok(body) = std::fs::read_to_string(&path) {
                if body.contains(&secret) {
                    leaked.push(path.to_string_lossy().to_string());
                }
            }
        }
    }
    let _ = std::fs::remove_dir_all(&root);
    assert!(
        leaked.is_empty(),
        "credential plaintext must not appear in data sections: {:?}",
        leaked
    );
}

#[test]
fn opaque_never_echoes_raw_error_details() {
    assert_eq!(opaque(&keyring::Error::NoEntry), "no-entry");
    assert_eq!(
        opaque(&keyring::Error::BadEncoding(b"SECRET-VALUE".to_vec())),
        "bad-encoding"
    );
    assert_eq!(
        opaque(&keyring::Error::NoStorageAccess(Box::new(
            std::io::Error::other("x")
        ))),
        "no-storage-access"
    );
    assert_eq!(
        opaque(&keyring::Error::PlatformFailure(Box::new(
            std::io::Error::other("x")
        ))),
        "platform-failure"
    );
    assert_eq!(
        opaque(&keyring::Error::BadDataFormat(
            b"x".to_vec(),
            Box::new(std::io::Error::other("x"))
        )),
        "bad-data-format"
    );
    assert_eq!(
        opaque(&keyring::Error::BadStoreFormat("x".to_string())),
        "bad-store-format"
    );
    assert_eq!(
        opaque(&keyring::Error::TooLong("x".to_string(), 10)),
        "other"
    );
    let source = include_str!("credential_vault.rs");
    let forbidden = ["other:", " {other}"].join("");
    assert!(
        !source.contains(&forbidden),
        "opaque fallback must not interpolate raw keyring::Error Display text"
    );
}

#[tokio::test]
async fn webview_api_blocks_reserved_prefixes_while_internal_rust_callers_still_work() {
    let _guard = Guard::new_async().await;
    let _lock_gate = crate::app_lock::TestLockGateGuard::enable();
    crate::app_lock::__set_unlocked_for_test(false);

    // Internal crate-root callers must remain unaffected for all reserved namespaces.
    for (key, secret) in [
        ("mcp-server:bearer-token", "internal-mcp-token-secret"),
        ("applock:passphrase", "internal-applock-hash"),
        ("mcp-remote:srv1", "internal-remote-token"),
        ("mcp:github", "internal-mcp-github-pat"),
    ] {
        vault_put_secret(key.to_string(), secret.to_string())
            .expect("internal crate-root put must succeed");
        assert_eq!(
            vault_get_secret(key.to_string()).unwrap().as_deref(),
            Some(secret)
        );
        assert!(vault_has_secret(key.to_string()).unwrap());
    }

    // WebView IPC layer (`api::*`) must fail closed on direct, case/whitespace, and `niko-buddy:` variants.
    for blocked_key in [
        "mcp-server:bearer-token",
        "applock:passphrase",
        "mcp-remote:srv1",
        "mcp:github",
        "  MCP-SERVER:bearer-token ",
        "  MCP:github ",
        "AppLock",
        "mcp",
        "niko-buddy:mcp-server:bearer-token",
        "niko-buddy:applock:passphrase",
        "niko-buddy:mcp-remote:demo",
        "niko-buddy:mcp:github",
        // Non-allowlist prefixes must also fail closed after switching to allowlist validation.
        "provider:openai",
        "arbitrary-key",
        "llm-key:",
        "  unknown:bar ",
    ] {
        assert!(
            validate_webview_vault_key(blocked_key).is_err(),
            "expected validate_webview_vault_key to reject {blocked_key}"
        );
        assert!(
            api::vault_put_secret(blocked_key.to_string(), "overwrite".to_string())
                .await
                .is_err(),
            "expected api::vault_put_secret to reject {blocked_key}"
        );
        assert!(
            api::vault_get_secret(blocked_key.to_string())
                .await
                .is_err(),
            "expected api::vault_get_secret to reject {blocked_key}"
        );
        assert!(
            api::vault_has_secret(blocked_key.to_string())
                .await
                .is_err(),
            "expected api::vault_has_secret to reject {blocked_key}"
        );
        assert!(
            api::vault_delete_secret(blocked_key.to_string())
                .await
                .is_err(),
            "expected api::vault_delete_secret to reject {blocked_key}"
        );
    }

    // Verify internal values were not modified or deleted by blocked WebView attempts.
    assert_eq!(
        vault_get_secret("mcp-server:bearer-token".to_string())
            .unwrap()
            .as_deref(),
        Some("internal-mcp-token-secret")
    );
    assert_eq!(
        vault_get_secret(crate::mcp_remote::credential_key("github"))
            .unwrap()
            .as_deref(),
        Some("internal-mcp-github-pat")
    );

    // While applock:passphrase exists and process is still locked, even allowlisted WebView vault calls must fail closed.
    assert!(api::vault_status().await.unwrap());
    let locked_err = api::vault_put_secret(
        "llm-key:provider:openai".to_string(),
        "sk-should-block".to_string(),
    )
    .await
    .unwrap_err();
    assert!(locked_err.contains("[app_lock]"), "{locked_err}");
    let locked_get_err = api::vault_get_secret("llm-key:provider:openai".to_string())
        .await
        .unwrap_err();
    assert!(locked_get_err.contains("[app_lock]"), "{locked_get_err}");

    // Unlock for testing allowlisted `llm-key:` operations over WebView API, and verify reserved prefixes remain blocked after unlock.
    crate::app_lock::__set_unlocked_for_test(true);
    for reserved_key in ["mcp-server:bearer-token", "applock:passphrase"] {
        let get_err = api::vault_get_secret(reserved_key.to_string())
            .await
            .unwrap_err();
        assert!(
            !get_err.contains("[app_lock]"),
            "expected validate_webview_vault_key rejection for {reserved_key}, got: {get_err}"
        );
        let put_err = api::vault_put_secret(reserved_key.to_string(), "overwrite".to_string())
            .await
            .unwrap_err();
        assert!(
            !put_err.contains("[app_lock]"),
            "expected validate_webview_vault_key rejection for {reserved_key}, got: {put_err}"
        );
    }
    // Option C KPI-C2B-01: WEBVIEW_ALLOWED_PREFIXES 必须永久为空，WebView 明文读取始终 fail-closed。
    assert!(
        WEBVIEW_ALLOWED_PREFIXES.is_empty(),
        "WEBVIEW_ALLOWED_PREFIXES must remain permanently empty"
    );
    api::vault_put_secret(
        "llm-key:provider:openai".to_string(),
        "sk-test-123".to_string(),
    )
    .await
    .expect("llm-key prefix allowed for write over WebView");
    assert!(api::vault_has_secret("llm-key:provider:openai".to_string())
        .await
        .unwrap());
    let read_err = api::vault_get_secret("llm-key:provider:openai".to_string())
        .await
        .expect_err("WebView vault_get_secret must fail closed for llm-key:");
    assert!(
        read_err.contains("VAULT_WEBVIEW_READ_FORBIDDEN"),
        "expected VAULT_WEBVIEW_READ_FORBIDDEN, got: {read_err}"
    );
    assert_eq!(
        vault_get_secret("llm-key:provider:openai".to_string())
            .unwrap()
            .as_deref(),
        Some("sk-test-123")
    );
    assert!(
        api::vault_delete_secret("llm-key:provider:openai".to_string())
            .await
            .unwrap()
    );
    crate::app_lock::__set_unlocked_for_test(false);
}

#[tokio::test]
async fn vault_has_any_llm_key_probes_known_and_extra_keys_without_bypassing_guards() {
    let _guard = Guard::new_async().await;
    let _lock_gate = crate::app_lock::TestLockGateGuard::enable();
    crate::app_lock::__set_unlocked_for_test(false);

    // 1. 空凭据库与仅含内部保留凭据时均返回 false。
    assert!(!vault_has_any_llm_key().unwrap());
    assert!(!api::vault_has_any_llm_key(None).await.unwrap());
    vault_put_secret(
        "mcp-server:bearer-token".to_string(),
        "internal-mcp-token".to_string(),
    )
    .unwrap();
    assert!(!vault_has_any_llm_key().unwrap());

    // 2. 应用锁已配置且处于锁定态时，WebView IPC 入口 fail-closed 拒绝。
    vault_put_secret(
        "applock:passphrase".to_string(),
        "stub-verifier".to_string(),
    )
    .unwrap();
    let locked_err = api::vault_has_any_llm_key(None).await.unwrap_err();
    assert!(locked_err.contains("[app_lock]"), "{locked_err}");

    // 3. 解锁后探测主 LLM Key 与内置 Provider Key。
    crate::app_lock::__set_unlocked_for_test(true);
    assert!(!api::vault_has_any_llm_key(None).await.unwrap());

    vault_put_secret(
        "llm-key:llmConfig:apiKey".to_string(),
        "sk-primary-secret".to_string(),
    )
    .unwrap();
    assert!(vault_has_any_llm_key().unwrap());
    assert!(api::vault_has_any_llm_key(None).await.unwrap());
    vault_delete_secret("llm-key:llmConfig:apiKey".to_string()).unwrap();

    vault_put_secret(
        "llm-key:providerConfigs:anthropic.apiKey".to_string(),
        "sk-ant-secret".to_string(),
    )
    .unwrap();
    assert!(api::vault_has_any_llm_key(None).await.unwrap());
    vault_delete_secret("llm-key:providerConfigs:anthropic.apiKey".to_string()).unwrap();

    // 4. 自定义 Provider Key 通过 extra_keys 安全命中；未传 extra_keys 时为 false。
    vault_put_secret(
        "llm-key:providerConfigs:custom-deepseek.apiKey".to_string(),
        "sk-custom-secret".to_string(),
    )
    .unwrap();
    assert!(!api::vault_has_any_llm_key(None).await.unwrap());
    assert!(api::vault_has_any_llm_key(Some(vec![
        "llm-key:providerConfigs:custom-deepseek.apiKey".to_string(),
    ]))
    .await
    .unwrap());

    // 5. 含非法或保留命名空间的 extra_keys 一律 fail-closed 拒绝（即使同批包含合法已存在键）。
    for bad_key in [
        "llm_api_key",
        "applock:passphrase",
        "mcp-server:bearer-token",
    ] {
        let err = api::vault_has_any_llm_key(Some(vec![
            "llm-key:providerConfigs:custom-deepseek.apiKey".to_string(),
            bad_key.to_string(),
        ]))
        .await
        .unwrap_err();
        assert!(
            err.contains("Access denied"),
            "expected Access denied for {bad_key}, got: {err}"
        );
    }

    // 6. 超出 extra_keys 上限拒绝。
    let too_many: Vec<String> = (0..=MAX_EXTRA_LLM_PROBE_KEYS)
        .map(|idx| format!("llm-key:providerConfigs:custom-{idx}.apiKey"))
        .collect();
    let cap_err = api::vault_has_any_llm_key(Some(too_many))
        .await
        .unwrap_err();
    assert!(cap_err.contains("too many extra probe keys"), "{cap_err}");

    crate::app_lock::__set_unlocked_for_test(false);
}

#[cfg(feature = "test-vault-stub")]
#[test]
fn integration_stub_install_is_idempotent_and_restorable() {
    let _lock = vault_test_serial();
    __set_test_backend(None);
    install_empty_memory_vault_for_integration_test();
    assert!(has_test_backend());
    assert!(vault_available());
    vault_put_secret("stub-check".to_string(), "v1".to_string()).unwrap();
    // 二次调用不得覆盖已注入的后端实例。
    install_empty_memory_vault_for_integration_test();
    assert_eq!(
        vault_get_secret("stub-check".to_string())
            .unwrap()
            .as_deref(),
        Some("v1")
    );
    __set_test_backend(None);
}
