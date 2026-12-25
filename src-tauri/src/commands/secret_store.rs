// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

//! 凭据落点：独立 secret store（**C-011**）。
//!
//! ## 为什么必须独立
//! Niko Buddy 此前**没有密钥位**：`.niko-buddy/` 是明文载体，`status.json` 是运行时唯一真源
//! （外部来源不可写）。F-004（云端备份 / WebDAV 传输）没有凭据落点就无法落地——把口令
//! 写进项目文件会同时违反 C-001（真源边界）、C-002（Draft-first）与用户资产域纪律。
//! 因此凭据**不落任何文件库**，改以 OS 原生安全存储为后端：Windows Credential Manager
//! / macOS Keychain / Linux Secret Service（`keyring` crate `v1` 面）。
//!
//! ## 硬约束（任一违反即视为实现缺陷）
//! 1. **secret 值 MUST NOT** 出现在 `secret_put` / `secret_delete` / `secret_available`
//!    的返回值、任何日志、`.niko-buddy/` 文件或 `status.json` 中。唯一的值读取路径是
//!    crate 内部 [`read_secret_sync`]（传输层即时消费，**不得缓存到项目文件**；不暴露 WebView 读取 IPC）。
//! 2. 调用方只持有 **`credential_ref`**（形如 `nb:webdav:<project_id>`），
//!    而非明文口令。
//! 3. [`secret_available`] 为 `false` 时，调用方 **MUST** 降级为「不启用该传输目标」，
//!    **禁止**明文回退。
//! 4. 命名绑定设备：service = `nb:<domain>`（项目无关），account = `<设备指纹前 16 位>:<逻辑账户>`
//!    （设备标识派生自 `crypto::get_device_fingerprint`，与既有 AES 密钥绑定同源）。
//!
//! ## 本模块的日志纪律
//! 本文件**不含任何输出语句**（标准输出宏与日志宏均为零命中）——凭据模块的输出面
//! 越窄越安全；错误只经 `Result::Err` 返回，并经 [`opaque`] 压缩为不透明描述。

use crate::commands::crypto::{get_device_fingerprint, legacy_env_device_fingerprint};
use crate::err_ctx::OptionCtxExt;

/// service 命名前缀（项目无关命名空间，避免与他应用条目碰撞）。
pub const SECRET_SERVICE_PREFIX: &str = "nb:";

/// 设备绑定前缀长度（设备指纹是 64 位十六进制；取前 16 位作账户绑定）。
pub const DEVICE_BINDING_HEX_LEN: usize = 16;

/// 系统保留凭据命名空间（SEC-3）：禁止 secret_store（WebView IPC）触达。
const RESERVED_SECRET_PREFIXES: &[&str] = &["mcp-server:", "applock:", "mcp-remote:", "mcp:"];
const RESERVED_SECRET_DOMAINS: &[&str] = &["mcp-server", "applock", "mcp-remote", "mcp"];

fn is_reserved_secret_value(raw: &str) -> bool {
    let mut normalized = raw.trim().to_ascii_lowercase();
    if let Some(stripped) = normalized.strip_prefix("niko-buddy:") {
        normalized = stripped.to_string();
    }
    if let Some(stripped) = normalized.strip_prefix(SECRET_SERVICE_PREFIX) {
        normalized = stripped.to_string();
    }
    RESERVED_SECRET_DOMAINS.contains(&normalized.as_str())
        || RESERVED_SECRET_PREFIXES
            .iter()
            .any(|prefix| normalized.starts_with(prefix))
}

fn reject_reserved_secret_target(service: &str, account: &str) -> Result<(), String> {
    if is_reserved_secret_value(service) || is_reserved_secret_value(account) {
        return Err(
            "[secret_store] Access denied: secret namespace is reserved for internal backend use"
                .to_string(),
        );
    }
    let trimmed_account = account.trim();
    if trimmed_account
        .to_ascii_lowercase()
        .starts_with(SECRET_SERVICE_PREFIX)
    {
        if let Ok((domain, logical)) = resolve_credential_ref(trimmed_account) {
            if is_reserved_secret_value(&domain) || is_reserved_secret_value(&logical) {
                return Err(
                    "[secret_store] Access denied: secret namespace is reserved for internal backend use"
                        .to_string(),
                );
            }
        }
    }
    Ok(())
}

/// 存储后端抽象。真实实现走 OS keyring；测试实现走内存 / 不可用桩。
trait SecretBackend {
    /// 后端是否可用（不可用时不作任何回退，直接上报降级）。
    fn available(&self) -> bool;
    /// 写入 secret（覆盖同名条目）。
    fn set(&self, service: &str, account: &str, secret: &str) -> Result<(), String>;
    /// 读取 secret；`Ok(None)` 表示条目不存在（区别于后端故障）。
    fn get(&self, service: &str, account: &str) -> Result<Option<String>, String>;
    /// 删除 secret；`Ok(false)` 表示原本不存在。
    fn delete(&self, service: &str, account: &str) -> Result<bool, String>;
}

/// OS 原生安全存储后端（Windows Credential Manager / macOS Keychain / Linux Secret Service）。
struct OsKeyringBackend;

trait KeyringEntryOps {
    fn set_password(&self, secret: &str) -> Result<(), keyring::Error>;
    fn get_password(&self) -> Result<String, keyring::Error>;
    fn delete_credential(&self) -> Result<(), keyring::Error>;
}

impl KeyringEntryOps for keyring::Entry {
    fn set_password(&self, secret: &str) -> Result<(), keyring::Error> {
        keyring::Entry::set_password(self, secret)
    }

    fn get_password(&self) -> Result<String, keyring::Error> {
        keyring::Entry::get_password(self)
    }

    fn delete_credential(&self) -> Result<(), keyring::Error> {
        keyring::Entry::delete_credential(self)
    }
}

fn entry_ops(
    entry: &Result<keyring::Entry, keyring::Error>,
) -> Result<&dyn KeyringEntryOps, &keyring::Error> {
    match entry {
        Ok(entry) => Ok(entry),
        Err(e) => Err(e),
    }
}

fn set_with_entry(
    entry: Result<&dyn KeyringEntryOps, &keyring::Error>,
    secret: &str,
) -> Result<(), String> {
    let entry = match entry {
        Ok(entry) => entry,
        Err(e) => {
            return Err(format!("[secret_store] open entry failed: {}", opaque(e)));
        }
    };
    match entry.set_password(secret) {
        Ok(()) => Ok(()),
        Err(e) => Err(format!("[secret_store] write failed: {}", opaque(&e))),
    }
}

fn get_with_entry(
    entry: Result<&dyn KeyringEntryOps, &keyring::Error>,
) -> Result<Option<String>, String> {
    let entry = match entry {
        Ok(entry) => entry,
        Err(e) => {
            return Err(format!("[secret_store] open entry failed: {}", opaque(e)));
        }
    };
    match entry.get_password() {
        Ok(value) => Ok(Some(value)),
        Err(keyring::Error::NoEntry) => Ok(None),
        Err(e) => Err(format!("[secret_store] read failed: {}", opaque(&e))),
    }
}

fn delete_with_entry(entry: Result<&dyn KeyringEntryOps, &keyring::Error>) -> Result<bool, String> {
    let entry = match entry {
        Ok(entry) => entry,
        Err(e) => {
            return Err(format!("[secret_store] open entry failed: {}", opaque(e)));
        }
    };
    match entry.delete_credential() {
        Ok(()) => Ok(true),
        Err(keyring::Error::NoEntry) => Ok(false),
        Err(e) => Err(format!("[secret_store] delete failed: {}", opaque(&e))),
    }
}

impl SecretBackend for OsKeyringBackend {
    fn available(&self) -> bool {
        // store_status() 会在首次调用时初始化默认凭据库；Ok 即表示可用。
        keyring::Entry::store_status().is_ok()
    }

    fn set(&self, service: &str, account: &str, secret: &str) -> Result<(), String> {
        let entry = keyring::Entry::new(service, account);
        set_with_entry(entry_ops(&entry), secret)
    }

    fn get(&self, service: &str, account: &str) -> Result<Option<String>, String> {
        let entry = keyring::Entry::new(service, account);
        get_with_entry(entry_ops(&entry))
    }

    fn delete(&self, service: &str, account: &str) -> Result<bool, String> {
        let entry = keyring::Entry::new(service, account);
        delete_with_entry(entry_ops(&entry))
    }
}

/// 把后端错误压缩为**不透明**描述：只保留错误类别，绝不透传平台细节
/// （平台错误文本可能包含条目名乃至被存值，属必须截断的输出面）。
fn opaque(error: &keyring::Error) -> String {
    match error {
        keyring::Error::NoEntry => "no-entry".to_string(),
        keyring::Error::NoStorageAccess(_) => "no-storage-access".to_string(),
        keyring::Error::PlatformFailure(_) => "platform-failure".to_string(),
        keyring::Error::BadEncoding(_) => "bad-encoding".to_string(),
        keyring::Error::BadDataFormat(_, _) => "bad-data-format".to_string(),
        keyring::Error::BadStoreFormat(_) => "bad-store-format".to_string(),
        _ => "unknown".to_string(),
    }
}

fn default_backend() -> OsKeyringBackend {
    OsKeyringBackend
}

// ── 命名与引用派生（纯函数，无 I/O）──────────────────────────────────────────

/// 设备绑定前缀：`crypto::get_device_fingerprint()` 的前 16 位。
pub fn device_binding_prefix() -> String {
    get_device_fingerprint()
        .chars()
        .take(DEVICE_BINDING_HEX_LEN)
        .collect()
}

/// 兼容旧版仅读取环境变量的绑定前缀（用于 DEF-W2-055 升级后无缝读删历史 GUI 漂移条目）。
fn legacy_env_device_binding_prefix() -> String {
    legacy_env_device_fingerprint()
        .chars()
        .take(DEVICE_BINDING_HEX_LEN)
        .collect()
}

fn bind_account_with_prefix(prefix: &str, account: &str) -> Result<String, String> {
    let account = account.trim();
    if account.is_empty() {
        return Err("[secret_store] account must not be empty".to_string());
    }
    Ok(format!("{prefix}:{account}"))
}

/// 把逻辑域名规范为 service 名（`nb:<domain>`）。
///
/// 只接受 `[a-z0-9_-]`（大小写归一为小写），其余一律拒绝——service 名是**命名空间**，
/// 不允许出现分隔符或路径片段，避免条目名被构造成跨域覆盖。
pub fn normalize_service(domain: &str) -> Result<String, String> {
    let domain = domain.trim();
    if domain.is_empty() {
        return Err("[secret_store] service domain must not be empty".to_string());
    }
    let lowered = domain.to_ascii_lowercase();
    if !lowered
        .chars()
        .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '_' || c == '-')
    {
        return Err(format!(
            "[secret_store] service domain must match [a-z0-9_-]: {lowered}"
        ));
    }
    Ok(format!("{SECRET_SERVICE_PREFIX}{lowered}"))
}

/// 构造 `credential_ref`（调用方唯一持有的凭据句柄形态）：`nb:<domain>:<account>`。
pub fn build_credential_ref(domain: &str, account: &str) -> Result<String, String> {
    let service = normalize_service(domain)?;
    let account = account.trim();
    if account.is_empty() {
        return Err("[secret_store] account must not be empty".to_string());
    }
    Ok(format!("{service}:{account}"))
}

/// 解析 `credential_ref` → `(domain, account)`。
///
/// 消费方（同步引擎 / 技能包导入）只持有 ref，故本函数是它们的唯一入口。
pub fn resolve_credential_ref(credential_ref: &str) -> Result<(String, String), String> {
    let raw = credential_ref.trim();
    let rest = raw
        .strip_prefix(SECRET_SERVICE_PREFIX)
        .ok_or_fmt(format_args!(
            "[secret_store] credential_ref must start with {SECRET_SERVICE_PREFIX}"
        ))?;
    let (domain, account) = rest
        .split_once(':')
        .ok_or_msg("[secret_store] credential_ref must have the form nb:<domain>:<account>")?;
    if account.is_empty() {
        return Err("[secret_store] credential_ref account segment is empty".to_string());
    }
    // 复用归一校验，保证解析结果可被写回路径直接消费。
    normalize_service(domain)?;
    Ok((domain.to_ascii_lowercase(), account.to_string()))
}

/// 解析后的写入目标：逻辑账户、设备绑定账户与最终 service 名三者分离。
///
/// **关键不变量**：`credential_ref` 用**逻辑账户**（跨设备可移植的句柄），
/// 而存储条目名用**设备绑定账户**（本机专有）。两者混用会让 ref 变得不可移植。
struct SecretTarget {
    /// 最终 service 名（`nb:<domain>`）。
    service: String,
    /// 调用方看到的逻辑账户（如 project_id）。
    logical_account: String,
    /// OS 凭据库里的实际账户名（已绑定本机稳定设备指纹）。
    bound_account: String,
    /// 若本机曾因环境变量缺失而漂移至 legacy 指纹，保存兼容回退账户供只读/删除兜底。
    legacy_bound_account: Option<String>,
}

fn resolve_target_with_prefixes(
    service: &str,
    account: &str,
    primary_prefix: &str,
    legacy_prefix: Option<&str>,
) -> Result<SecretTarget, String> {
    reject_reserved_secret_target(service, account)?;
    let account = account.trim();
    let (service, logical_account) = if account.starts_with(SECRET_SERVICE_PREFIX) {
        let (domain, logical) = resolve_credential_ref(account)?;
        (normalize_service(&domain)?, logical)
    } else {
        (normalize_service(service)?, account.to_string())
    };
    if is_reserved_secret_value(&service) || is_reserved_secret_value(&logical_account) {
        return Err(
            "[secret_store] Access denied: secret namespace is reserved for internal backend use"
                .to_string(),
        );
    }
    let bound_account = bind_account_with_prefix(primary_prefix, &logical_account)?;
    let legacy_bound_account = match legacy_prefix {
        Some(legacy) if legacy != primary_prefix => {
            Some(bind_account_with_prefix(legacy, &logical_account)?)
        }
        _ => None,
    };
    Ok(SecretTarget {
        service,
        logical_account,
        bound_account,
        legacy_bound_account,
    })
}

/// 把 `(service, account)` 入参解析为 [`SecretTarget`]。
///
/// 允许 `account` 直接传 `credential_ref`（`nb:<domain>:<account>`）——同步引擎持有的
/// 正是该形态，避免调用方自行拆解。
fn resolve_target(service: &str, account: &str) -> Result<SecretTarget, String> {
    let primary_prefix = device_binding_prefix();
    let legacy_prefix = legacy_env_device_binding_prefix();
    resolve_target_with_prefixes(service, account, &primary_prefix, Some(&legacy_prefix))
}

/// 后端不可用时的统一降级错误（调用方据此**关闭传输目标**，而非明文回退）。
fn unavailable_error() -> String {
    "[secret_store] OS keyring unavailable; disable this transport target instead of falling back to plaintext".to_string()
}

// ── 同步核心（可注入后端，便于测试）────────────────────────────────────────

fn put_with(
    backend: &dyn SecretBackend,
    service: &str,
    account: &str,
    secret: &str,
) -> Result<String, String> {
    if !backend.available() {
        return Err(unavailable_error());
    }
    let target = resolve_target(service, account)?;
    backend.set(&target.service, &target.bound_account, secret)?;
    // 返回值只含引用（逻辑账户形态），secret 值与设备绑定账户均不外流。
    build_credential_ref(
        target.service.trim_start_matches(SECRET_SERVICE_PREFIX),
        &target.logical_account,
    )
}

fn get_with_target(backend: &dyn SecretBackend, target: &SecretTarget) -> Result<String, String> {
    if let Some(secret) = backend.get(&target.service, &target.bound_account)? {
        return Ok(secret);
    }
    if let Some(ref legacy_account) = target.legacy_bound_account {
        if let Some(secret) = backend.get(&target.service, legacy_account)? {
            return Ok(secret);
        }
    }
    Err(format!(
        "[secret_store] no credential stored for {} (account bound to this device)",
        target.service
    ))
}

fn delete_with_target(backend: &dyn SecretBackend, target: &SecretTarget) -> Result<bool, String> {
    let removed_primary = backend.delete(&target.service, &target.bound_account)?;
    let removed_legacy = match &target.legacy_bound_account {
        Some(legacy_account) => backend.delete(&target.service, legacy_account)?,
        None => false,
    };
    Ok(removed_primary || removed_legacy)
}

fn get_with(backend: &dyn SecretBackend, service: &str, account: &str) -> Result<String, String> {
    if !backend.available() {
        return Err(unavailable_error());
    }
    let target = resolve_target(service, account)?;
    get_with_target(backend, &target)
}

fn delete_with(backend: &dyn SecretBackend, service: &str, account: &str) -> Result<bool, String> {
    if !backend.available() {
        return Err(unavailable_error());
    }
    let target = resolve_target(service, account)?;
    delete_with_target(backend, &target)
}

fn available_with(backend: &dyn SecretBackend) -> bool {
    backend.available()
}

/// 内部消费入口（同步引擎用）：经 `get_with` 读取凭据，仅限 crate 内直接调用（无 WebView IPC 暴露）。
///
/// `service` 可传空串，此时要求 `account` 本身是完整 `credential_ref`
/// （`nb:<domain>:<account>`）——同步配置里存的正是该形态。
pub(crate) fn read_secret_sync(service: &str, account: &str) -> Result<String, String> {
    get_with(&default_backend(), service, account)
}

/// 内部可用性探测（同步引擎用）：`false` 时调用方 MUST 关闭传输目标。
pub(crate) fn is_available_sync() -> bool {
    available_with(&default_backend())
}

// ── `nb:github` 域（G1：GitHub 私有仓传输目标）───────────────────────────────
//
// 与 `nb:webdav` 同一套后端与命名规则，**不新增任何读取面**：GitHub token 的取值
// 路径仍是传输层 `read_secret_sync`（同步推送/拉取时即时消费），前端零调用。
//
// journal 纪律：本文件**不含任何输出语句**（见模块头）——凭据库不可用的降级事实由
// 调用方（`sync_target.rs` 的 GitHub 传输前置探针）写进传输 journal，本模块只提供
// **可读降级文案**与探针结论，不裸抛平台错误。

/// GitHub 传输的逻辑域：service = `nb:github`。
pub const GITHUB_SECRET_DOMAIN: &str = "github";

/// GitHub 凭据引用的前缀（配置期硬门：`credential_ref` 必须以此开头）。
pub const GITHUB_CREDENTIAL_REF_PREFIX: &str = "nb:github:";

/// 构造 GitHub 凭据引用：`nb:github:<account>`。
///
/// account 是逻辑账户（跨设备可移植的句柄），实际存储条目名仍经 `bind_account_with_prefix`
/// 绑定本机设备指纹——两者混用会让 ref 变得不可移植。
pub fn github_credential_ref(account: &str) -> Result<String, String> {
    build_credential_ref(GITHUB_SECRET_DOMAIN, account)
}

/// 判定是否为 GitHub 域引用（纯字符串判定，不做 I/O）。
pub fn is_github_credential_ref(credential_ref: &str) -> bool {
    credential_ref
        .trim()
        .starts_with(GITHUB_CREDENTIAL_REF_PREFIX)
}

/// WebDAV 传输目标的专用凭据域与前缀（AUD-S02：禁止跨凭据域复用）。
pub const WEBDAV_SECRET_DOMAIN: &str = "webdav";
pub const WEBDAV_CREDENTIAL_REF_PREFIX: &str = "nb:webdav:";

/// 判别凭据引用是否属于 WebDAV 域。
pub fn is_webdav_credential_ref(credential_ref: &str) -> bool {
    credential_ref
        .trim()
        .starts_with(WEBDAV_CREDENTIAL_REF_PREFIX)
}

/// 解析 WebDAV 域引用；**非 `nb:webdav:` 域一律拒绝**（防止 WebDAV 端点读取 `nb:github:` 等跨域凭据）。
pub fn require_webdav_credential_ref(credential_ref: &str) -> Result<(String, String), String> {
    let raw = credential_ref.trim();
    if !is_webdav_credential_ref(raw) {
        return Err(format!(
            "[secret_store] webdav credential_ref must start with {WEBDAV_CREDENTIAL_REF_PREFIX} (a different credential domain cannot be reused)"
        ));
    }
    let (domain, account) = resolve_credential_ref(raw)?;
    if domain != WEBDAV_SECRET_DOMAIN {
        return Err(format!(
            "[secret_store] webdav credential_ref must use the {WEBDAV_SECRET_DOMAIN} domain, got '{domain}'"
        ));
    }
    Ok((domain, account))
}

/// 解析 GitHub 域引用；**非 `nb:github:` 域一律拒绝**（配置期门禁）。
///
/// 这是「GitHub 传输目标只能用 GitHub 凭据」的唯一判据：把 WebDAV 口令或任意
/// 其他域的 ref 配给 GitHub 目标，会在配置期就失败，而不是等到推送时才 401。
pub fn require_github_credential_ref(credential_ref: &str) -> Result<(String, String), String> {
    let raw = credential_ref.trim();
    if !is_github_credential_ref(raw) {
        return Err(format!(
            "[secret_store] github credential_ref must start with {GITHUB_CREDENTIAL_REF_PREFIX} (a different credential domain cannot be reused)"
        ));
    }
    let (domain, account) = resolve_credential_ref(raw)?;
    if domain != GITHUB_SECRET_DOMAIN {
        return Err(format!(
            "[secret_store] github credential_ref must use the {GITHUB_SECRET_DOMAIN} domain, got '{domain}'"
        ));
    }
    Ok((domain, account))
}

/// OS 凭据库探针（复用 `keyring::Entry::store_status` 门禁，与 [`credential_vault`] 同判）。
///
/// 与 [`is_available_sync`] 的区别：本函数是**同步可调用**的探针，供同步层在构造
/// GitHub 传输目标前一次性判定，避免每次请求都重新初始化凭据库。
pub fn store_status_sync() -> bool {
    keyring::Entry::store_status().is_ok()
}

/// 凭据库探针结论。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CredentialProbe {
    /// 后端可用，可以写入/读取凭据。
    Available,
    /// 后端不可用；携带**可读降级文案**（调用方据此关闭目标并记 journal）。
    Degraded(String),
}

/// 凭据库不可用时的降级文案（G1）。
///
/// Linux 上 `keyring` 走 Secret Service（gnome-keyring / KWallet）：无 provider 或
/// provider 未解锁时 `store_status()` 失败。此处返回可读文案而非把平台错误裸抛，
/// 且文案里明说「禁止明文回退」——这是 C-011 的降级契约。
pub fn github_store_degraded_message() -> String {
    #[cfg(target_os = "linux")]
    {
        "[secret_store] Linux Secret Service (gnome-keyring / KWallet) is unavailable, so the nb:github credential cannot be stored; install or unlock a Secret Service provider and retry — falling back to plaintext is forbidden"
            .to_string()
    }
    #[cfg(not(target_os = "linux"))]
    {
        unavailable_error()
    }
}

/// GitHub 域探针（真实 OS 凭据库）。
pub fn github_store_probe() -> CredentialProbe {
    probe_with(&default_backend())
}

fn probe_with(backend: &dyn SecretBackend) -> CredentialProbe {
    if backend.available() {
        CredentialProbe::Available
    } else {
        CredentialProbe::Degraded(github_store_degraded_message())
    }
}

fn boxed_default_backend() -> Box<dyn SecretBackend> {
    Box::new(default_backend())
}

async fn available_async_dyn(
    make_backend: Box<dyn FnOnce() -> Box<dyn SecretBackend> + Send>,
) -> bool {
    crate::panic_guard::run_guarded_blocking("secret_available", move || {
        let backend = make_backend();
        Ok(available_with(backend.as_ref()))
    })
    .await
    .unwrap_or(false)
}

// ── Tauri commands ─────────────────────────────────────────────────────────

/// 写入凭据。**返回 `credential_ref`，绝不返回 secret 值。**
///
/// `service` 为逻辑域名（如 `webdav`），`account` 为逻辑账户（如 project_id）；
/// `account` 亦可直接传既有 `credential_ref`（`nb:<domain>:<account>`）。
#[tauri::command]
pub async fn secret_put(
    service: String,
    account: String,
    secret: String,
) -> Result<String, String> {
    crate::panic_guard::run_guarded_async("secret_put", async move {
        crate::app_lock::require_unlocked_async().await?;
        crate::panic_guard::run_guarded_blocking("secret_put", move || {
            put_with(&default_backend(), &service, &account, &secret)
        })
        .await
    })
    .await
}

/// 删除凭据；返回是否确实删除了既有条目（`false` = 原本不存在）。
#[tauri::command]
pub async fn secret_delete(service: String, account: String) -> Result<bool, String> {
    crate::panic_guard::run_guarded_async("secret_delete", async move {
        crate::app_lock::require_unlocked_async().await?;
        crate::panic_guard::run_guarded_blocking("secret_delete", move || {
            delete_with(&default_backend(), &service, &account)
        })
        .await
    })
    .await
}

/// OS keyring 是否可用。`false` 时调用方 MUST 关闭该传输目标（禁止明文回退）。
#[tauri::command]
pub async fn secret_available() -> bool {
    crate::panic_guard::run_guarded_async("secret_available", async move {
        if crate::app_lock::require_unlocked_async().await.is_err() {
            return Ok(false);
        }
        Ok(available_async_dyn(Box::new(boxed_default_backend)).await)
    })
    .await
    .unwrap_or(false)
}

// ── Tests ──────────────────────────────────────────────────────────────────

#[cfg(test)]
#[path = "secret_store_tests.rs"]
mod tests;

#[cfg(test)]
#[path = "secret_store_w3c5_tests.rs"]
mod w3c5_tests;
