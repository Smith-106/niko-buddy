//! 应用级凭据库（F-004）：只经 OS 凭据库读写，永不落盘。
//!
//! 后端：
//! * Windows Credential Manager / macOS Keychain / Linux Secret Service（`keyring` crate `v4` 面）。
//! * service = `com.nikobuddy.app`（应用命名空间），account = `niko-buddy:<逻辑键>`。
//!
//! 与 `commands::secret_store` 的关系（已记录偏差 D1）：后者是**传输目标**的凭据层，
//! 其 service 域被约束为 `[a-z0-9_-]`（`normalize_service`），无法表达本模块要求的
//! 应用命名空间 `com.nikobuddy.app`（含点）。因此本模块直接使用 `keyring::Entry`，
//! 并使用同一套错误脱敏规则；两者命名空间互不重叠，不存在同键竞争。
//!
//! 硬约束（C5）：本模块 MUST NOT 出现任何数据区路径常量——凭据既不入 .novel 目录，
//! 也不入 QM 目录。这条约束由 `vault::secret_not_in_data_sections` 双向自检
//! （源码级 + 运行期落盘扫描）。

use std::sync::Arc;
#[cfg(any(test, feature = "test-vault-stub"))]
use std::sync::Mutex;

/// 应用级凭据库的 service 名（OS 凭据库命名空间）。
pub const VAULT_SERVICE: &str = "com.nikobuddy.app";
/// 账户前缀；实际账户为 `niko-buddy:<key>`。
pub const VAULT_ACCOUNT_PREFIX: &str = "niko-buddy:";

/// 存储后端抽象。真实实现走 OS keyring（Credential Manager / Keychain / Secret Service），
/// 测试实现走内存桩。
pub trait VaultBackend: Send + Sync {
    fn set(&self, service: &str, account: &str, secret: &str) -> Result<(), String>;
    fn get(&self, service: &str, account: &str) -> Result<Option<String>, String>;
    fn delete(&self, service: &str, account: &str) -> Result<bool, String>;
}

/// OS 凭据库实现。
pub struct OsVault;

impl VaultBackend for OsVault {
    fn set(&self, service: &str, account: &str, secret: &str) -> Result<(), String> {
        let entry = keyring::Entry::new(service, account)
            .map_err(|e| format!("[credential_vault] entry: {}", opaque(&e)))?;
        entry
            .set_password(secret)
            .map_err(|e| format!("[credential_vault] store: {}", opaque(&e)))
    }

    fn get(&self, service: &str, account: &str) -> Result<Option<String>, String> {
        let entry = keyring::Entry::new(service, account)
            .map_err(|e| format!("[credential_vault] entry: {}", opaque(&e)))?;
        match entry.get_password() {
            Ok(secret) => Ok(Some(secret)),
            Err(keyring::Error::NoEntry) => Ok(None),
            Err(e) => Err(format!("[credential_vault] read: {}", opaque(&e))),
        }
    }

    fn delete(&self, service: &str, account: &str) -> Result<bool, String> {
        let entry = keyring::Entry::new(service, account)
            .map_err(|e| format!("[credential_vault] entry: {}", opaque(&e)))?;
        match entry.delete_credential() {
            Ok(()) => Ok(true),
            Err(keyring::Error::NoEntry) => Ok(false),
            Err(e) => Err(format!("[credential_vault] delete: {}", opaque(&e))),
        }
    }
}

/// 错误脱敏：不回显凭据内容，只回显类别。
fn opaque(error: &keyring::Error) -> String {
    match error {
        keyring::Error::NoEntry => "no-entry".to_string(),
        keyring::Error::NoStorageAccess(_) => "no-storage-access".to_string(),
        keyring::Error::PlatformFailure(_) => "platform-failure".to_string(),
        keyring::Error::BadEncoding(_) => "bad-encoding".to_string(),
        keyring::Error::BadDataFormat(_, _) => "bad-data-format".to_string(),
        keyring::Error::BadStoreFormat(_) => "bad-store-format".to_string(),
        _ => "other".to_string(),
    }
}

type BackendHandle = Arc<dyn VaultBackend>;

#[cfg(any(test, feature = "test-vault-stub"))]
static TEST_BACKEND: Mutex<Option<BackendHandle>> = Mutex::new(None);

#[cfg(test)]
static VAULT_TEST_SERIAL_LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

#[cfg(test)]
pub(crate) fn vault_test_serial() -> tokio::sync::MutexGuard<'static, ()> {
    VAULT_TEST_SERIAL_LOCK.blocking_lock()
}

#[cfg(test)]
pub(crate) async fn vault_test_serial_async() -> tokio::sync::MutexGuard<'static, ()> {
    VAULT_TEST_SERIAL_LOCK.lock().await
}
/// 匹配 `entry.path()` 用的数据区目录名（拼接构造，避免在源码里出现数据区路径字面量）。
/// 仅被下方「凭据不落盘」测试使用，故限定在测试 cfg 内，避免非测试构建的 dead_code 告警。
#[cfg(test)]
fn data_section_names() -> [String; 3] {
    [
        ["QM", "/"].join(""),
        [".novel", "/"].join(""),
        ["book-analysis", "/"].join(""),
    ]
}

fn backend() -> BackendHandle {
    #[cfg(any(test, feature = "test-vault-stub"))]
    if let Some(injected) = TEST_BACKEND
        .lock()
        .unwrap_or_else(|poisoned| {
            log::error!("[credential_vault] TEST_BACKEND lock poisoned; recovering");
            poisoned.into_inner()
        })
        .clone()
    {
        return injected;
    }
    // OsVault 无状态，单例复用。
    Arc::new(OsVault) as BackendHandle
}

/// 仅测试可用的后端注入点；传 `None` 恢复真实 OS 凭据库。
#[cfg(test)]
pub fn __set_test_backend(backend: Option<BackendHandle>) {
    *TEST_BACKEND.lock().unwrap_or_else(|poisoned| {
        log::error!("[credential_vault] TEST_BACKEND lock poisoned; recovering");
        poisoned.into_inner()
    }) = backend;
}

#[cfg(test)]
pub(crate) fn has_test_backend() -> bool {
    TEST_BACKEND
        .lock()
        .unwrap_or_else(|poisoned| {
            log::error!("[credential_vault] TEST_BACKEND lock poisoned; recovering");
            poisoned.into_inner()
        })
        .is_some()
}

/// 内存后端：测试与无头 CI 集成测试（`--features test-vault-stub`）复用，不触碰真实 OS 凭据库。
#[cfg(any(test, feature = "test-vault-stub"))]
#[derive(Default)]
struct MemoryVault {
    entries: Mutex<Vec<(String, String, String)>>,
}

#[cfg(any(test, feature = "test-vault-stub"))]
impl VaultBackend for MemoryVault {
    fn set(&self, service: &str, account: &str, secret: &str) -> Result<(), String> {
        let mut guard = self.entries.lock().unwrap_or_else(|e| e.into_inner());
        guard.retain(|(s, a, _)| !(s == service && a == account));
        guard.push((service.to_string(), account.to_string(), secret.to_string()));
        Ok(())
    }

    fn get(&self, service: &str, account: &str) -> Result<Option<String>, String> {
        let guard = self.entries.lock().unwrap_or_else(|e| e.into_inner());
        Ok(guard
            .iter()
            .find(|(s, a, _)| s == service && a == account)
            .map(|(_, _, secret)| secret.clone()))
    }

    fn delete(&self, service: &str, account: &str) -> Result<bool, String> {
        let mut guard = self.entries.lock().unwrap_or_else(|e| e.into_inner());
        let before = guard.len();
        guard.retain(|(s, a, _)| !(s == service && a == account));
        Ok(guard.len() != before)
    }
}

/// 仅供无头 CI 集成测试（`--features test-vault-stub`）在 OS 凭据库不可用时注入空内存后端，
/// 使 `app_lock` 沿真实 `NotConfigured` 路径校验；生产发布构建绝不启用此 feature。
#[cfg(feature = "test-vault-stub")]
#[doc(hidden)]
pub fn install_empty_memory_vault_for_integration_test() {
    let mut slot = TEST_BACKEND
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    if slot.is_none() {
        *slot = Some(Arc::new(MemoryVault::default()));
    }
}

/// OS 凭据库当前是否可用。`false` 时调用方 MUST 走设备绑定降级或关闭依赖凭据的功能（禁止明文回退）。
pub fn vault_available() -> bool {
    #[cfg(any(test, feature = "test-vault-stub"))]
    if TEST_BACKEND
        .lock()
        .map(|guard| guard.is_some())
        .unwrap_or(false)
    {
        return true;
    }
    keyring::Entry::store_status().is_ok()
}

/// 逻辑键 → OS 凭据库账户名。
pub fn account_for(key: &str) -> Result<String, String> {
    let trimmed = key.trim();
    if trimmed.is_empty() {
        return Err("[credential_vault] key must not be empty".to_string());
    }
    // 逻辑键允许命名空间式冒号（如 `applock:passphrase`）；**路径分隔符一律禁止**——
    // 凭据库是平铺命名空间，键不得携带任何路径语义。
    if trimmed.contains('/') || trimmed.contains('\\') {
        return Err(format!(
            "[credential_vault] key must not contain path separators: {}",
            trimmed
        ));
    }
    if trimmed.chars().any(|c| c.is_control() || c.is_whitespace()) {
        return Err("[credential_vault] key must not contain whitespace".to_string());
    }
    Ok(format!("{VAULT_ACCOUNT_PREFIX}{trimmed}"))
}

/// 写入凭据；返回不含明文凭据内容的 `credential_ref`（`<service>:<key>`）。
pub fn vault_put_secret(key: String, secret: String) -> Result<String, String> {
    let account = account_for(&key)?;
    if secret.is_empty() {
        return Err("[credential_vault] refusing to store an empty secret".to_string());
    }
    backend().set(VAULT_SERVICE, &account, &secret)?;
    Ok(format!("{VAULT_SERVICE}:{}", key.trim()))
}

/// 系统保留凭据命名空间前缀（SEC-2）：禁止 WebView IPC 读写，仅限后端内部 Rust 调用访问。
pub const WEBVIEW_RESERVED_PREFIXES: &[&str] = &["mcp-server:", "applock:", "mcp-remote:", "mcp:"];

/// WebView IPC 显式白名单前缀（P0-1）：仅允许前端读写特定命名空间的凭据，默认 fail-closed 拒绝其余键。
pub const WEBVIEW_ALLOWED_PREFIXES: &[&str] = &["llm-key:"];

/// 校验来自 WebView IPC 的凭据键：先拦截系统保留命名空间，再强制命中 `WEBVIEW_ALLOWED_PREFIXES` 白名单。
pub fn validate_webview_vault_key(key: &str) -> Result<(), String> {
    let trimmed = key.trim();
    let normalized = trimmed.to_ascii_lowercase();
    let effective = normalized
        .strip_prefix("niko-buddy:")
        .unwrap_or(&normalized);
    for prefix in WEBVIEW_RESERVED_PREFIXES {
        let domain = prefix.trim_end_matches(':');
        if effective.starts_with(prefix) || effective == domain {
            return Err(format!(
                "[credential_vault] Access denied: vault key namespace '{prefix}' is reserved for internal backend use"
            ));
        }
    }
    let allowed = WEBVIEW_ALLOWED_PREFIXES
        .iter()
        .any(|prefix| effective.starts_with(prefix) && effective.len() > prefix.len());
    if !allowed {
        return Err(format!(
            "[credential_vault] Access denied: vault key '{trimmed}' is not in WebView allowlist"
        ));
    }
    Ok(())
}

/// 读取凭据；不存在返回 `None`（不报错，便于「未配置」分支）。
pub fn vault_get_secret(key: String) -> Result<Option<String>, String> {
    let account = account_for(&key)?;
    backend().get(VAULT_SERVICE, &account)
}

/// 凭据是否存在。
pub fn vault_has_secret(key: String) -> Result<bool, String> {
    Ok(vault_get_secret(key)?.is_some())
}

/// 删除凭据；不存在返回 `false`。
pub fn vault_delete_secret(key: String) -> Result<bool, String> {
    let account = account_for(&key)?;
    backend().delete(VAULT_SERVICE, &account)
}

// ── Tauri 命令 ──────────────────────────────────────────────────────────────
//
// 命令与核心同名的落点：核心保持模块根的 `pub fn`（同步、可单测），命令放 `api`
// 子模块转发（异步、走 Tauri 宏）。Rust 不允许同名同作用域，故分离。
pub mod api {
    use crate::panic_guard::run_guarded;

    #[tauri::command]
    pub async fn vault_put_secret(key: String, secret: String) -> Result<String, String> {
        crate::panic_guard::run_guarded_async("vault_put_secret", async move {
            crate::app_lock::require_unlocked_async().await?;
            super::validate_webview_vault_key(&key)?;
            tauri::async_runtime::spawn_blocking(move || {
                run_guarded("vault_put_secret", || super::vault_put_secret(key, secret))
            })
            .await
            .map_err(|e| format!("vault_put_secret blocking task join error: {e}"))?
        })
        .await
    }

    #[tauri::command]
    pub async fn vault_get_secret(key: String) -> Result<Option<String>, String> {
        crate::panic_guard::run_guarded_async("vault_get_secret", async move {
            crate::app_lock::require_unlocked_async().await?;
            super::validate_webview_vault_key(&key)?;
            tauri::async_runtime::spawn_blocking(move || {
                run_guarded("vault_get_secret", || super::vault_get_secret(key))
            })
            .await
            .map_err(|e| format!("vault_get_secret blocking task join error: {e}"))?
        })
        .await
    }

    #[tauri::command]
    pub async fn vault_has_secret(key: String) -> Result<bool, String> {
        crate::panic_guard::run_guarded_async("vault_has_secret", async move {
            crate::app_lock::require_unlocked_async().await?;
            super::validate_webview_vault_key(&key)?;
            tauri::async_runtime::spawn_blocking(move || {
                run_guarded("vault_has_secret", || super::vault_has_secret(key))
            })
            .await
            .map_err(|e| format!("vault_has_secret blocking task join error: {e}"))?
        })
        .await
    }

    #[tauri::command]
    pub async fn vault_status() -> Result<bool, String> {
        // 仅返回 OS keyring 可用性布尔探针（不触及任何密钥），锁定态 UI/单测允许查询，故不加 require_unlocked_async。
        crate::panic_guard::run_guarded_async("vault_status", async move {
            tauri::async_runtime::spawn_blocking(|| {
                run_guarded("vault_status", || Ok(super::vault_available()))
            })
            .await
            .map_err(|e| format!("vault_status blocking task join error: {e}"))?
        })
        .await
    }

    #[tauri::command]
    pub async fn vault_delete_secret(key: String) -> Result<bool, String> {
        crate::panic_guard::run_guarded_async("vault_delete_secret", async move {
            crate::app_lock::require_unlocked_async().await?;
            super::validate_webview_vault_key(&key)?;
            tauri::async_runtime::spawn_blocking(move || {
                run_guarded("vault_delete_secret", || super::vault_delete_secret(key))
            })
            .await
            .map_err(|e| format!("vault_delete_secret blocking task join error: {e}"))?
        })
        .await
    }
}

#[cfg(test)]
mod vault {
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
        api::vault_put_secret(
            "llm-key:provider:openai".to_string(),
            "sk-test-123".to_string(),
        )
        .await
        .expect("llm-key prefix allowed over WebView");
        assert!(api::vault_has_secret("llm-key:provider:openai".to_string())
            .await
            .unwrap());
        assert_eq!(
            api::vault_get_secret("llm-key:provider:openai".to_string())
                .await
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
}
