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

#[cfg(any(test, feature = "test-vault-stub"))]
use crate::err_ctx::lock_recover;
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

fn format_entry_err(error: &keyring::Error) -> String {
    format!("[credential_vault] entry: {}", opaque(error))
}

fn open_entry(service: &str, account: &str) -> Result<keyring::Entry, String> {
    match keyring::Entry::new(service, account) {
        Ok(entry) => Ok(entry),
        Err(e) => Err(format_entry_err(&e)),
    }
}

fn map_set_result(res: Result<(), keyring::Error>) -> Result<(), String> {
    match res {
        Ok(()) => Ok(()),
        Err(e) => Err(format!("[credential_vault] store: {}", opaque(&e))),
    }
}

fn map_get_result(res: Result<String, keyring::Error>) -> Result<Option<String>, String> {
    match res {
        Ok(secret) => Ok(Some(secret)),
        Err(keyring::Error::NoEntry) => Ok(None),
        Err(e) => Err(format!("[credential_vault] read: {}", opaque(&e))),
    }
}

fn map_delete_result(res: Result<(), keyring::Error>) -> Result<bool, String> {
    match res {
        Ok(()) => Ok(true),
        Err(keyring::Error::NoEntry) => Ok(false),
        Err(e) => Err(format!("[credential_vault] delete: {}", opaque(&e))),
    }
}

impl VaultBackend for OsVault {
    fn set(&self, service: &str, account: &str, secret: &str) -> Result<(), String> {
        let entry = open_entry(service, account)?;
        map_set_result(entry.set_password(secret))
    }

    fn get(&self, service: &str, account: &str) -> Result<Option<String>, String> {
        let entry = open_entry(service, account)?;
        map_get_result(entry.get_password())
    }

    fn delete(&self, service: &str, account: &str) -> Result<bool, String> {
        let entry = open_entry(service, account)?;
        map_delete_result(entry.delete_credential())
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
    if let Some(injected) = lock_recover(&TEST_BACKEND).clone() {
        return injected;
    }
    // OsVault 无状态，单例复用。
    Arc::new(OsVault) as BackendHandle
}

/// 仅测试可用的后端注入点；传 `None` 恢复真实 OS 凭据库。
#[cfg(test)]
pub fn __set_test_backend(backend: Option<BackendHandle>) {
    *lock_recover(&TEST_BACKEND) = backend;
}

#[cfg(test)]
pub(crate) fn has_test_backend() -> bool {
    lock_recover(&TEST_BACKEND).is_some()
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
        let mut guard = lock_recover(&self.entries);
        guard.retain(|(s, a, _)| !(s == service && a == account));
        guard.push((service.to_string(), account.to_string(), secret.to_string()));
        Ok(())
    }

    fn get(&self, service: &str, account: &str) -> Result<Option<String>, String> {
        let guard = lock_recover(&self.entries);
        Ok(guard
            .iter()
            .find(|(s, a, _)| s == service && a == account)
            .map(|(_, _, secret)| secret.clone()))
    }

    fn delete(&self, service: &str, account: &str) -> Result<bool, String> {
        let mut guard = lock_recover(&self.entries);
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
    let mut slot = lock_recover(&TEST_BACKEND);
    if slot.is_none() {
        *slot = Some(Arc::new(MemoryVault::default()));
    }
}

/// OS 凭据库当前是否可用。`false` 时调用方 MUST 走设备绑定降级或关闭依赖凭据的功能（禁止明文回退）。
pub fn vault_available() -> bool {
    #[cfg(any(test, feature = "test-vault-stub"))]
    if let Ok(guard) = TEST_BACKEND.lock() {
        if guard.is_some() {
            return true;
        }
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

/// WebView 明文读取白名单永久锁死为空（Option C KPI-C2B-01 / 零 WebView 密钥暴露不变量）。
/// 前端仅允许写入、存在性探测与删除 `WEBVIEW_WRITE_PROBE_PREFIXES` 命名空间，
/// 100% LLM/API 凭据解析与注入仅在 Rust 受控代理层 (`safe_http.rs`) 内存完成。
pub const WEBVIEW_ALLOWED_PREFIXES: &[&str] = &[];

/// WebView IPC 允许执行写入 / 存在性探测 / 删除的凭据键命名空间前缀（不包含明文读取权限）。
pub const WEBVIEW_WRITE_PROBE_PREFIXES: &[&str] = &["llm-key:"];

/// WebView 明文读取守卫：先校验保留命名空间与基础前缀，再强制要求命中 `WEBVIEW_ALLOWED_PREFIXES`（永久为空，fail-closed）。
pub fn validate_webview_read_key(key: &str) -> Result<(), String> {
    validate_webview_vault_key(key)?;
    let trimmed = key.trim();
    let normalized = trimmed.to_ascii_lowercase();
    let effective = normalized
        .strip_prefix("niko-buddy:")
        .unwrap_or(&normalized);
    let read_allowed = WEBVIEW_ALLOWED_PREFIXES
        .iter()
        .any(|prefix| effective.starts_with(prefix) && effective.len() > prefix.len());
    if !read_allowed {
        return Err(
            "[credential_vault] VAULT_WEBVIEW_READ_FORBIDDEN: WebView plaintext secret reads are disabled (WEBVIEW_ALLOWED_PREFIXES is empty); use vault_has_secret and Rust safe_http proxy injection"
                .to_string(),
        );
    }
    Ok(())
}

/// 校验来自 WebView IPC 的凭据键（写入/探测/删除与 Rust `safe_http` 注入键范围限制）：
/// 先拦截系统保留命名空间，再强制命中 `WEBVIEW_WRITE_PROBE_PREFIXES` 白名单。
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
    let allowed = WEBVIEW_WRITE_PROBE_PREFIXES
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

/// 前端经 `credential-ref-helpers.ts` 持久化至 OS 凭据库的标准 LLM / 模型 API Key 探针键集合。
/// 仅用于只读存在性探测，绝不返回或记录任何明文密钥。
pub const KNOWN_LLM_VAULT_PROBE_KEYS: &[&str] = &[
    "llm-key:llmConfig:apiKey",
    "llm-key:providerConfigs:openai.apiKey",
    "llm-key:providerConfigs:anthropic.apiKey",
    "llm-key:providerConfigs:google.apiKey",
    "llm-key:providerConfigs:azure.apiKey",
    "llm-key:providerConfigs:custom.apiKey",
    "llm-key:providerConfigs:minimax.apiKey",
    "llm-key:embeddingConfig:apiKey",
    "llm-key:multimodalConfig:apiKey",
    "llm-key:rerankConfig:apiKey",
    "llm-key:searchApiConfig:apiKey",
];

/// 单次 `vault_has_any_llm_key` 探针允许附加的自定义 provider 候选键上限（防滥用 DoS）。
const MAX_EXTRA_LLM_PROBE_KEYS: usize = 64;

/// 安全只读查询：探测 OS 凭据库中是否存在至少一条已托管的 LLM / 模型 API Key（不泄露任何明文）。
///
/// 先对调用方可选提供的额外候选键逐条执行 `validate_webview_vault_key` 白名单校验，
/// 再按候选键与 `KNOWN_LLM_VAULT_PROBE_KEYS` 顺序探测存在性。
pub fn vault_has_any_llm_key_with_extra(extra_keys: Option<&[String]>) -> Result<bool, String> {
    if let Some(keys) = extra_keys {
        if keys.len() > MAX_EXTRA_LLM_PROBE_KEYS {
            return Err(format!(
                "[credential_vault] too many extra probe keys (max {MAX_EXTRA_LLM_PROBE_KEYS})"
            ));
        }
        for key in keys {
            validate_webview_vault_key(key)?;
        }
    }
    let mut checked = std::collections::HashSet::new();
    if let Some(keys) = extra_keys {
        for key in keys {
            let trimmed = key.trim();
            if checked.insert(trimmed) && vault_has_secret(trimmed.to_string())? {
                return Ok(true);
            }
        }
    }
    for &key in KNOWN_LLM_VAULT_PROBE_KEYS {
        if checked.insert(key) && vault_has_secret(key.to_string())? {
            return Ok(true);
        }
    }
    Ok(false)
}

/// 安全只读查询：探测内置标准 LLM / 模型 API Key 命名空间中是否存在任意已托管凭据。
pub fn vault_has_any_llm_key() -> Result<bool, String> {
    vault_has_any_llm_key_with_extra(None)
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
    #[tauri::command]
    pub async fn vault_put_secret(key: String, secret: String) -> Result<String, String> {
        crate::panic_guard::run_guarded_async("vault_put_secret", async move {
            crate::app_lock::require_unlocked_async().await?;
            super::validate_webview_vault_key(&key)?;
            crate::panic_guard::run_guarded_blocking("vault_put_secret", move || {
                super::vault_put_secret(key, secret)
            })
            .await
        })
        .await
    }

    #[tauri::command]
    pub async fn vault_get_secret(key: String) -> Result<Option<String>, String> {
        crate::panic_guard::run_guarded_async("vault_get_secret", async move {
            crate::app_lock::require_unlocked_async().await?;
            super::validate_webview_read_key(&key)?;
            Err(
                "[credential_vault] VAULT_WEBVIEW_READ_FORBIDDEN: WebView plaintext secret reads are disabled"
                    .to_string(),
            )
        })
        .await
    }

    #[tauri::command]
    pub async fn vault_has_secret(key: String) -> Result<bool, String> {
        crate::panic_guard::run_guarded_async("vault_has_secret", async move {
            crate::app_lock::require_unlocked_async().await?;
            super::validate_webview_vault_key(&key)?;
            crate::panic_guard::run_guarded_blocking("vault_has_secret", move || {
                super::vault_has_secret(key)
            })
            .await
        })
        .await
    }

    #[tauri::command]
    pub async fn vault_has_any_llm_key(extra_keys: Option<Vec<String>>) -> Result<bool, String> {
        crate::panic_guard::run_guarded_async("vault_has_any_llm_key", async move {
            crate::app_lock::require_unlocked_async().await?;
            if let Some(ref keys) = extra_keys {
                if keys.len() > super::MAX_EXTRA_LLM_PROBE_KEYS {
                    return Err(format!(
                        "[credential_vault] too many extra probe keys (max {})",
                        super::MAX_EXTRA_LLM_PROBE_KEYS
                    ));
                }
                for key in keys {
                    super::validate_webview_vault_key(key)?;
                }
            }
            crate::panic_guard::run_guarded_blocking("vault_has_any_llm_key", move || {
                super::vault_has_any_llm_key_with_extra(extra_keys.as_deref())
            })
            .await
        })
        .await
    }

    #[tauri::command]
    pub async fn vault_status() -> Result<bool, String> {
        // 仅返回 OS keyring 可用性布尔探针（不触及任何密钥），锁定态 UI/单测允许查询，故不加 require_unlocked_async。
        crate::panic_guard::run_guarded_blocking("vault_status", || Ok(super::vault_available()))
            .await
    }

    #[tauri::command]
    pub async fn vault_delete_secret(key: String) -> Result<bool, String> {
        crate::panic_guard::run_guarded_async("vault_delete_secret", async move {
            crate::app_lock::require_unlocked_async().await?;
            super::validate_webview_vault_key(&key)?;
            crate::panic_guard::run_guarded_blocking("vault_delete_secret", move || {
                super::vault_delete_secret(key)
            })
            .await
        })
        .await
    }
}

#[cfg(test)]
#[path = "credential_vault_tests.rs"]
mod vault;

#[cfg(test)]
#[path = "credential_vault_w3b_tests.rs"]
mod w3b_tests;

#[cfg(test)]
#[path = "credential_vault_w3c5_tests.rs"]
mod w3c5_tests;
