// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

//! GitHub 私有仓传输目标实现（自 `sync_target.rs` 剥离）。

use std::fs;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use super::sync_target::sync_target_retry::{
    is_retryable_http_status, is_retryable_reqwest_error, retry_async_with_backoff, RetryPolicy,
    RetryStep,
};
use super::sync_target::{
    assert_remote_key_allowed, SyncTarget, SyncTestResult, REMOTE_MANIFEST_FILE, SYNC_JOURNAL_FILE,
};
use super::sync_target_config::now_ts;
use super::sync_target_decision::{redact_sync_url, validate_relative_posix_prefix};
#[cfg(test)]
use super::sync_target_webdav::build_sync_http_client;
use super::sync_target_webdav::{
    base64_encode, build_sync_http_client_pinned, build_sync_http_client_with_proxy,
    read_response_bounded, SYNC_MAX_BLOB_BYTES, SYNC_MAX_GITHUB_B64_JSON_BYTES,
    SYNC_MAX_METADATA_BYTES,
};
use crate::commands::secret_store::{self, read_secret_sync, store_status_sync};
use crate::err_ctx::{OptionCtxExt, ResultCtxExt};

// ── G1：GitHub 私有仓传输目标（D1 传输选型锁定）───────────────────────────────
//
// 定位：与 [`WebDavTarget`] 并列的**第二种传输实现**，同样只实现 [`SyncTarget`]
// 三原语（list / get / put），所以推送 / 拉取 / 冲突裁决零改动地复用。
// 真值边界不变：远端任一副本皆非真值；远端键仍经 [`assert_remote_key_allowed`]。
//
// 传输选型（**R1 锁定**）：≤ [`CONTENTS_API_MAX_BYTES`] 走 contents API 单 PUT
// （含 sha 并发保护）；更大对象（含备份 zip）走 Git Data API
// （create blob → create tree → create commit → update ref）。两路共用
// [`verify_manifest_digest`] 的写后校验。

/// GitHub REST API 仓库根（`/repos/{owner}/{repo}` 之前的固定前缀）。
pub const GITHUB_API_BASE: &str = "https://api.github.com/repos";

/// 配置里选择 GitHub 传输目标的 `endpoint` 字面量（前端 `RawSyncConfig.endpoint`）。
pub const GITHUB_ENDPOINT: &str = "github";

/// GitHub API 版本头（固定值，避免隐式跟随默认版本漂移）。
const GITHUB_API_VERSION: &str = "2022-11-28";

/// 客户端标识（GitHub 要求带 User-Agent）。
const GITHUB_USER_AGENT: &str = "niko-buddy-sync";

/// 目录列举最大深度（异常远端结构不得把列举变成无限循环）。
const GITHUB_LIST_MAX_DEPTH: usize = 8;

/// 传输选型阈值（**R1 锁定**）：≤ 1 MiB 走 contents API 单 PUT，> 1 MiB 走 Git Data API。
///
/// R1 依据：contents API 的写请求要求把内容 base64 内联进 JSON，且单文件在 1 MiB 处
/// 换档（超过时响应里 `content` 为空、`encoding: "none"`）。备份 zip 通常在数 MB 到
/// 数十 MB，必须走 Git Data API（blob → tree → commit → ref）。**同一个分界点同时用于
/// 读与写**，避免「写得进、读不回」的不对称。阈值是具名常量，改它等于改传输契约。
pub const CONTENTS_API_MAX_BYTES: usize = 1024 * 1024;

/// 传输选路结果（具名枚举，便于对阈值边界做单测）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TransferPath {
    /// contents API 单 PUT（≤ 1 MiB）。
    ContentsApi,
    /// Git Data API（blob → tree → commit → ref；> 1 MiB）。
    GitDataApi,
}

/// 按字节数选路（R1）。边界含在 contents 一侧（`<=`）。
pub fn choose_transfer_path(byte_len: usize) -> TransferPath {
    if byte_len <= CONTENTS_API_MAX_BYTES {
        TransferPath::ContentsApi
    } else {
        TransferPath::GitDataApi
    }
}

/// `endpoint` 是否选择了 GitHub 传输目标（大小写与首尾空白不敏感）。
pub fn is_github_endpoint(endpoint: &str) -> bool {
    endpoint.trim().eq_ignore_ascii_case(GITHUB_ENDPOINT)
}

/// GitHub 传输块（`endpoint == "github"` 时必填）。
///
/// 线上字段是 camelCase（`pathPrefix`），同时接受 snake_case 别名——前端
/// `RawSyncConfig` 用 `pathPrefix`，Rust 内部字段名保持 snake_case。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct GitHubConfig {
    /// 仓库所有者。
    pub owner: String,
    /// 仓库名（私有仓）。
    pub repo: String,
    /// 分支（ref 名）。
    pub branch: String,
    /// 仓内对象前缀（相对路径；空串 = 仓库根）。
    #[serde(alias = "path_prefix")]
    pub path_prefix: String,
}

/// GitHub 传输配置校验（**配置期**门禁，纯函数）。
///
/// 关键一条：`credential_ref` 必须形如 `nb:github:<account>`。把别的域的引用配给
/// GitHub 目标会在配置期就失败，而不是等推送时才 401。
pub fn validate_github_config(config: &GitHubConfig, credential_ref: &str) -> Result<(), String> {
    for (label, value) in [("owner", &config.owner), ("repo", &config.repo)] {
        if value.chars().any(|c| c.is_control() || c.is_whitespace()) {
            return Err(format!(
                "[sync_target] github {label} must not contain whitespace or control characters"
            ));
        }
        let trimmed = value.trim();
        if trimmed.is_empty() || trimmed == "." || trimmed == ".." || trimmed.contains("..") {
            return Err(format!(
                "[sync_target] github {label} must not be empty or contain '..'"
            ));
        }
        if !trimmed
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-'))
        {
            return Err(format!(
                "[sync_target] github {label} must match [A-Za-z0-9._-]: {trimmed}"
            ));
        }
    }
    if config
        .branch
        .chars()
        .any(|c| c.is_control() || c.is_whitespace())
    {
        return Err(
            "[sync_target] github branch must not contain whitespace or control characters"
                .to_string(),
        );
    }
    let branch = config.branch.trim();
    if branch.is_empty() {
        return Err("[sync_target] github branch must not be empty".to_string());
    }
    if branch.starts_with('/')
        || branch.ends_with('/')
        || branch.contains("..")
        || branch.contains('\\')
        || branch.contains(':')
    {
        return Err(format!(
            "[sync_target] github branch must be a relative ref without '..': {branch}"
        ));
    }
    if !branch
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-' | '/'))
    {
        return Err(format!(
            "[sync_target] github branch must match [A-Za-z0-9._/-]: {branch}"
        ));
    }
    if config
        .path_prefix
        .chars()
        .any(|c| c == '\0' || c.is_control())
    {
        return Err(
            "[sync_target] github pathPrefix must not contain control characters".to_string(),
        );
    }
    let prefix = config.path_prefix.trim();
    validate_relative_posix_prefix(prefix, "github pathPrefix")?;
    // 凭据域硬门（A2）：只有 nb:github: 引用能配给 GitHub 传输目标。
    secret_store::require_github_credential_ref(credential_ref)?;
    Ok(())
}

/// 一次 GitHub API 调用的原始结果。
pub(crate) struct GitHubResponse {
    pub(crate) status: u16,
    pub(crate) body: String,
    pub(crate) rate_limit_remaining: Option<String>,
    pub(crate) rate_limit_reset: Option<String>,
}

impl GitHubResponse {
    pub(crate) fn json(&self) -> Result<serde_json::Value, String> {
        serde_json::from_str(&self.body).ctx_fmt(format_args!(
            "[sync_target] github response is not JSON (status {})",
            self.status
        ))
    }
}

/// GitHub 调用失败分类（可重试性 + 速率限制重置 + 面向调用方的文案）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GitHubHttpError {
    pub status: u16,
    /// `true` 表示可原样重试（速率限制 / 并发冲突 / 5xx）。
    pub retryable: bool,
    /// `x-ratelimit-reset` 原值（Unix 秒）；速率限制之外为 `None`。
    pub rate_limit_reset: Option<String>,
    /// 文案（**绝不含 token**：分类只吃状态码 / 限流头 / 响应体）。
    pub message: String,
}

/// HTTP 状态码 → 错误分类（纯函数，可单测）。
///
/// - 403（限流耗尽或响应体提示限流）/ 429 → `retryable = true`，文案带 `x-ratelimit-reset`。
/// - 401 / 404 → 直接失败，文案提示检查 token 权限与仓名 / 分支。
/// - 409（contents sha 并发冲突）/ 422（非快进）/ 5xx → 可重试。
pub fn classify_status(
    status: u16,
    rate_limit_remaining: Option<&str>,
    rate_limit_reset: Option<&str>,
    body: &str,
    context: &str,
) -> Result<(), GitHubHttpError> {
    if (200..300).contains(&status) {
        return Ok(());
    }
    let exhausted = rate_limit_remaining
        .map(|value| value.trim() == "0")
        .unwrap_or(false);
    let rate_limited = exhausted || body.to_ascii_lowercase().contains("rate limit");
    let reset_hint = rate_limit_reset
        .map(|value| format!(" x-ratelimit-reset={value}"))
        .unwrap_or_default();
    let error = |retryable: bool, message: String| GitHubHttpError {
        status,
        retryable,
        rate_limit_reset: rate_limit_reset.map(|value| value.to_string()),
        message,
    };
    match status {
        401 => Err(error(
            false,
            format!(
                "[sync_target] github authentication failed (retryable=false, status=401) on {context}; check that the stored nb:github token is valid and has 'repo' scope for this private repository"
            ),
        )),
        403 if rate_limited => Err(error(
            true,
            format!(
                "[sync_target] github rate limited (retryable=true, status=403){reset_hint} on {context}; wait for the reset window then retry"
            ),
        )),
        403 => Err(error(
            false,
            format!(
                "[sync_target] github forbidden (retryable=false, status=403) on {context}; check the token permissions ('repo' scope, push access) and the branch protection rules"
            ),
        )),
        404 => Err(error(
            false,
            format!(
                "[sync_target] github not found (retryable=false, status=404) on {context}; check the token permissions and the repository name (owner/repo) / branch"
            ),
        )),
        409 => Err(error(
            true,
            format!(
                "[sync_target] github write conflict (retryable=true, status=409) on {context}; the remote object changed between read and write (sha guard), retry the push"
            ),
        )),
        422 => Err(error(
            true,
            format!(
                "[sync_target] github rejected the update (retryable=true, status=422) on {context}; the branch moved (non-fast-forward) or the tree/commit payload was rejected, retry the push"
            ),
        )),
        429 => Err(error(
            true,
            format!(
                "[sync_target] github rate limited (retryable=true, status=429){reset_hint} on {context}; wait for the reset window then retry"
            ),
        )),
        code if code >= 500 => Err(error(
            true,
            format!(
                "[sync_target] github server error (retryable=true, status={code}) on {context}; retry later"
            ),
        )),
        code => Err(error(
            false,
            format!("[sync_target] github request failed (retryable=false, status={code}) on {context}"),
        )),
    }
}

/// 记一条传输健康 journal（速率限制 / 凭据降级 / 可重试失败）。
///
/// 与 [`SyncJournalEntry`] 同文件同格式（JSONL），字段集更宽：额外带 `context` /
/// `retryable` / `rate_limit_reset` / `message`。既有读取器 [`read_journal`] 仍能解析
/// 这些行（未知字段被忽略），[`local_state`] 按 `manifest_id` 过滤故不受影响。
/// **文案里永不出现 token**：调用方只传分类结果，不传请求头。
pub fn append_transport_journal(
    project_path: Option<&Path>,
    direction: &str,
    context: &str,
    rate_limit_reset: Option<&str>,
    message: &str,
) -> Result<(), String> {
    let Some(project_path) = project_path else {
        return Ok(());
    };
    let entry = serde_json::json!({
        "manifest_id": "transport-health",
        "revision": 0,
        "device_id": "github-target",
        "direction": direction,
        "ts": now_ts(),
        "content_hash": "",
        "context": context,
        "retryable": direction == "retryable",
        "rate_limit_reset": rate_limit_reset,
        "message": message,
    });
    let line =
        serde_json::to_string(&entry).ctx("[sync_target] transport journal encode failed")?;
    let path = project_path.join(SYNC_JOURNAL_FILE);
    // #137.2: 与 sync_target_decision 共用 `FILE_MUTATION_LOCK` + `mark_app_write_path` 防止混写竞态与误触发监听。
    let _mutation = crate::commands::fs::lock_file_mutations()?;
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).ctx("[sync_target] create journal dir failed")?;
    }
    crate::commands::file_sync_store::mark_app_write_path(&path);
    let mut sink = fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(&path)
        .ctx("[sync_target] open journal failed")?;
    use std::io::Write;
    writeln!(sink, "{line}").ctx("[sync_target] append journal failed")
}

/// manifest 的 `content_digest`（写后校验的唯一判据）。
pub(crate) fn manifest_digest_of(bytes: &[u8]) -> Result<String, String> {
    let value: serde_json::Value =
        serde_json::from_slice(bytes).ctx("[sync_target] manifest is not valid JSON")?;
    value
        .get("content_digest")
        .and_then(|value| value.as_str())
        .map(|value| value.to_string())
        .ok_or_msg("[sync_target] manifest has no content_digest")
}

/// manifest 写后校验（**两路共用**）：写进去的与读回来的必须同指纹。
pub fn verify_manifest_digest(written: &[u8], read_back: &[u8]) -> Result<(), String> {
    let expected = manifest_digest_of(written)?;
    let actual = manifest_digest_of(read_back)?;
    if expected != actual {
        return Err(format!(
            "[sync_target] manifest content_hash mismatch after write: wrote {expected}, remote returned {actual}"
        ));
    }
    Ok(())
}

/// 最小 URL 路径编码：只放行 `[A-Za-z0-9._~/-]`，其余按 `%XX` 转义。
pub(crate) fn encode_path(path: &str) -> String {
    let mut out = String::with_capacity(path.len());
    for byte in path.bytes() {
        match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'.' | b'_' | b'~' | b'/' | b'-' => {
                out.push(byte as char)
            }
            other => out.push_str(&format!("%{other:02X}")),
        }
    }
    out
}

/// 去掉 base64 文本里的换行/空白（GitHub 会在 60 字符处换行）。
pub(crate) fn strip_whitespace(text: &str) -> String {
    text.chars().filter(|c| !c.is_whitespace()).collect()
}

/// base64 解码（GitHub blob / contents 响应；`base64` 已是既有依赖，不新增包）。
pub(crate) fn base64_decode(text: &str) -> Result<Vec<u8>, String> {
    use base64::Engine as _;
    base64::engine::general_purpose::STANDARD
        .decode(text.as_bytes())
        .ctx("[sync_target] github base64 decode failed")
}

/// GitHub 私有仓传输目标。
pub struct GitHubTarget {
    owner: String,
    repo: String,
    branch: String,
    path_prefix: String,
    credential_ref: String,
    /// 单次同步周期内的瞬态内存令牌缓存（随 GitHubTarget 实例生命周期销毁，避免重复 Keyring RPC）。
    cached_token: tokio::sync::OnceCell<String>,
    /// 传输 journal 落点（项目根）；`None` = 不记 journal（单测/无项目上下文）。
    journal_root: Option<PathBuf>,
    retry_policy: RetryPolicy,
    #[cfg(test)]
    api_base_override: Option<String>,
    #[cfg(test)]
    token_override: Option<String>,
    #[cfg(test)]
    dns_override: Option<Vec<std::net::SocketAddr>>,
}

impl GitHubTarget {
    /// 由配置构造（不做 I/O；凭据惰性读取，但**配置期**先过校验，每次请求动态选择代理或 DNS 钉扎直连客户端）。
    pub fn new(config: &GitHubConfig, credential_ref: &str) -> Result<Self, String> {
        validate_github_config(config, credential_ref)?;
        // 引用归一化：存储查找只认 `nb:github:<account>` 的规范形态。
        let (_, account) = secret_store::require_github_credential_ref(credential_ref)?;
        Ok(GitHubTarget {
            owner: config.owner.trim().to_string(),
            repo: config.repo.trim().to_string(),
            branch: config.branch.trim().to_string(),
            path_prefix: config.path_prefix.trim().trim_matches('/').to_string(),
            credential_ref: secret_store::github_credential_ref(&account)?,
            cached_token: tokio::sync::OnceCell::new(),
            journal_root: None,
            retry_policy: RetryPolicy::default(),
            #[cfg(test)]
            api_base_override: None,
            #[cfg(test)]
            token_override: None,
            #[cfg(test)]
            dns_override: None,
        })
    }

    #[cfg(test)]
    pub(crate) fn with_retry_policy(mut self, policy: RetryPolicy) -> Self {
        self.retry_policy = policy;
        self
    }

    #[cfg(test)]
    pub(crate) fn with_test_endpoint(
        mut self,
        api_base: impl Into<String>,
        token: impl Into<String>,
    ) -> Self {
        self.api_base_override = Some(api_base.into());
        self.token_override = Some(token.into());
        self
    }

    #[cfg(test)]
    pub(crate) fn with_test_dns_addrs(mut self, addrs: Vec<std::net::SocketAddr>) -> Self {
        self.dns_override = Some(addrs);
        self
    }

    /// 绑定传输 journal 落点（项目根）。
    pub fn with_journal_root(mut self, project_path: &Path) -> Self {
        self.journal_root = Some(project_path.to_path_buf());
        self
    }

    /// 远端对象路径（相对仓库根）：`<pathPrefix>/<key>`。
    pub(crate) fn remote_path(&self, key: &str) -> String {
        let key = key.trim_matches('/');
        if self.path_prefix.is_empty() {
            key.to_string()
        } else if key.is_empty() {
            self.path_prefix.clone()
        } else {
            format!("{}/{key}", self.path_prefix)
        }
    }

    /// 仓库根相对路径 → 对象键（不在 `pathPrefix` 下则 `None`）。
    pub(crate) fn relative_key(&self, remote: &str) -> Option<String> {
        if self.path_prefix.is_empty() {
            return Some(remote.trim_matches('/').to_string());
        }
        remote
            .strip_prefix(&self.path_prefix)
            .and_then(|rest| rest.strip_prefix('/'))
            .map(|rest| rest.to_string())
    }

    pub(crate) fn api_url(&self, suffix: &str) -> String {
        #[cfg(test)]
        if let Some(base) = &self.api_base_override {
            return format!(
                "{}/{}/{}{suffix}",
                base.trim_end_matches('/'),
                self.owner,
                self.repo
            );
        }
        format!("{GITHUB_API_BASE}/{}/{}{suffix}", self.owner, self.repo)
    }

    /// 惰性取 token 并在当前同步周期内复用：**凭据库探针先行**——不可用时返回降级文案（经 `spawn_blocking` 避免阻塞异步 worker）。
    async fn token(&self) -> Result<String, String> {
        #[cfg(test)]
        if let Some(tok) = &self.token_override {
            return Ok(tok.clone());
        }
        self.cached_token
            .get_or_try_init(|| async {
                let credential_ref = self.credential_ref.clone();
                crate::panic_guard::run_guarded_blocking("sync_github_read_token", move || {
                    resolve_github_token_with(
                        &credential_ref,
                        store_status_sync(),
                        read_secret_sync,
                    )
                })
                .await
            })
            .await
            .cloned()
    }

    async fn resolve_github_addrs(
        &self,
        host: &str,
        port: u16,
        target_url: &str,
    ) -> Result<Vec<std::net::SocketAddr>, String> {
        let bare_host = host
            .strip_prefix('[')
            .and_then(|s| s.strip_suffix(']'))
            .map(|s| s.split('%').next().unwrap_or(s))
            .unwrap_or(host);
        if let Ok(ip) = bare_host.parse::<std::net::IpAddr>() {
            return Ok(vec![std::net::SocketAddr::new(ip, port)]);
        }
        #[cfg(test)]
        if let Some(ref addrs) = self.dns_override {
            return Ok(addrs.clone());
        }
        let resolved: Vec<std::net::SocketAddr> = tokio::net::lookup_host((host, port))
            .await
            .ctx_fmt(format_args!(
                "[sync_target] github DNS resolution failed for {}",
                redact_sync_url(target_url)
            ))?
            .collect();
        Ok(resolved)
    }

    /// 为单次 GitHub API 调用选择传输客户端：
    /// - 代理与直连分支均统一先执行 DNS 预解析 + `is_blocked_ip` SSRF 校验（对齐 `safe_http.rs` #136.3 / STD-002）；
    /// - 命中经校验的系统/环境代理（且未命中 `NO_PROXY`）时通过显式代理发送；
    /// - 直连模式下额外通过 `resolve_to_addrs` 钉扎已校验 IP（防 DNS rebinding）。
    async fn resolve_http_client(&self, target_url: &str) -> Result<reqwest::Client, String> {
        let parsed = reqwest::Url::parse(target_url).map_err(|_| {
            format!(
                "[sync_target] github url is invalid: {}",
                redact_sync_url(target_url)
            )
        })?;
        let host = parsed
            .host_str()
            .map(str::trim)
            .filter(|h| !h.is_empty())
            .ok_or_msg("[sync_target] github url missing host")?;
        #[cfg(test)]
        if self.api_base_override.is_some()
            && crate::commands::safe_http::is_loopback_http_hostname(host)
        {
            return build_sync_http_client(Some(GITHUB_USER_AGENT));
        }
        let port = parsed.port_or_known_default().unwrap_or(443);
        let proxy_url = crate::commands::safe_http::resolve_configured_proxy_for_url(&parsed)?;
        // STD-002: always enforce DNS pre-resolution + is_blocked_ip SSRF validation even when
        // routing through an HTTP/HTTPS/ALL proxy (consistent with safe_http.rs #136.3).
        let resolved = self.resolve_github_addrs(host, port, target_url).await?;
        validate_github_resolved_addrs(target_url, &resolved)?;
        if let Some(proxy_url) = proxy_url {
            return build_sync_http_client_with_proxy(Some(GITHUB_USER_AGENT), Some(&proxy_url));
        }
        build_pinned_github_direct_client(host, target_url, resolved)
    }

    /// 发一次 API 调用（对 429 / 5xx / 瞬态传输错误按退避重试；401/403/404 等立即 fail-fast；
    /// 响应体严格受 `max_response_bytes` 限制）。
    async fn call(
        &self,
        method: &str,
        suffix: &str,
        body: Option<serde_json::Value>,
        max_response_bytes: usize,
    ) -> Result<GitHubResponse, String> {
        if crate::commands::safe_http::is_air_gap_mode_enabled() {
            return Err(
                "[SEC-AIRGAP] Air-gap/offline mode is enabled: blocked outbound GitHub sync request."
                    .to_string(),
            );
        }
        let url = self.api_url(suffix);
        let url_ref = url.as_str();
        let redacted_url = redact_sync_url(&url);
        let redacted_ref = redacted_url.as_str();
        let method = reqwest::Method::from_bytes(method.as_bytes())
            .ctx("[sync_target] github method is invalid")?;
        let method_ref = &method;
        let token = self.token().await?;
        let token_ref = token.as_str();
        let client = self.resolve_http_client(url_ref).await?;
        let client_ref = &client;
        let encoded_body = body
            .map(|value| {
                serde_json::to_string(&value).ctx("[sync_target] github request encode failed")
            })
            .transpose()?;
        let body_ref = encoded_body.as_deref();
        let outcome = retry_async_with_backoff(
            self.retry_policy.max_attempts,
            self.retry_policy.base_delay_ms,
            move |attempt| async move {
                let mut request = client_ref
                    .request(method_ref.clone(), url_ref)
                    .header("Accept", "application/vnd.github+json")
                    .header("X-GitHub-Api-Version", GITHUB_API_VERSION)
                    // token 只进请求头：**永不**进 journal / 错误文案 / 配置文件。
                    .header("Authorization", format!("Bearer {token_ref}"));
                if let Some(encoded) = body_ref {
                    request = request
                        .header("Content-Type", "application/json")
                        .body(encoded.to_string());
                }
                let response = match request.send().await {
                    Ok(resp) => resp,
                    Err(e) => {
                        let retryable = is_retryable_reqwest_error(&e);
                        let msg = format!(
                            "[sync_target] github request {redacted_ref} failed: {}",
                            e.without_url()
                        );
                        return if retryable {
                            log::warn!(
                                "[sync_target] transient GitHub transport error (attempt {attempt}): {msg}"
                            );
                            RetryStep::Retry(Err(msg))
                        } else {
                            RetryStep::FailFast(Err(msg))
                        };
                    }
                };
                let status = response.status().as_u16();
                let rate_limit_remaining = response
                    .headers()
                    .get("x-ratelimit-remaining")
                    .and_then(|value| value.to_str().ok())
                    .map(|value| value.to_string());
                let rate_limit_reset = response
                    .headers()
                    .get("x-ratelimit-reset")
                    .and_then(|value| value.to_str().ok())
                    .map(|value| value.to_string());
                let raw_bytes =
                    match read_response_bounded(response, max_response_bytes, "github").await {
                        Ok(bytes) => bytes,
                        Err(err) => return RetryStep::FailFast(Err(err)),
                    };
                let body = match String::from_utf8(raw_bytes)
                    .ctx("[sync_target] github response is not UTF-8")
                {
                    Ok(text) => text,
                    Err(err) => return RetryStep::FailFast(Err(err)),
                };
                let gh_resp = GitHubResponse {
                    status,
                    body,
                    rate_limit_remaining,
                    rate_limit_reset,
                };
                if is_retryable_http_status(status) {
                    log::warn!(
                        "[sync_target] retryable GitHub HTTP status {status} on {redacted_ref} (attempt {attempt})"
                    );
                    RetryStep::Retry(Ok(gh_resp))
                } else {
                    RetryStep::Done(Ok(gh_resp))
                }
            },
        )
        .await;
        match outcome {
            Ok(res) | Err(res) => res,
        }
    }

    /// 状态映射：可重试错误同时落传输 journal（含 `x-ratelimit-reset`）。
    async fn ensure_success(&self, response: &GitHubResponse, context: &str) -> Result<(), String> {
        match classify_status(
            response.status,
            response.rate_limit_remaining.as_deref(),
            response.rate_limit_reset.as_deref(),
            &response.body,
            context,
        ) {
            Ok(()) => Ok(()),
            Err(error) => {
                if error.retryable {
                    if let Some(root) = self.journal_root.clone() {
                        let ctx = format!("{context} (status={})", error.status);
                        let reset = error.rate_limit_reset.clone();
                        let msg = error.message.clone();
                        let _ = tokio::task::spawn_blocking(move || {
                            let _ = append_transport_journal(
                                Some(root.as_path()),
                                "retryable",
                                &ctx,
                                reset.as_deref(),
                                &msg,
                            );
                        })
                        .await;
                    }
                }
                Err(error.message)
            }
        }
    }

    async fn get_json(
        &self,
        suffix: &str,
        context: &str,
        max_response_bytes: usize,
    ) -> Result<serde_json::Value, String> {
        let response = self.call("GET", suffix, None, max_response_bytes).await?;
        self.ensure_success(&response, context).await?;
        response.json()
    }

    async fn post_json(
        &self,
        suffix: &str,
        body: serde_json::Value,
        context: &str,
    ) -> Result<serde_json::Value, String> {
        let response = self
            .call("POST", suffix, Some(body), SYNC_MAX_METADATA_BYTES)
            .await?;
        self.ensure_success(&response, context).await?;
        response.json()
    }

    async fn patch_json(
        &self,
        suffix: &str,
        body: serde_json::Value,
        context: &str,
    ) -> Result<serde_json::Value, String> {
        let response = self
            .call("PATCH", suffix, Some(body), SYNC_MAX_METADATA_BYTES)
            .await?;
        self.ensure_success(&response, context).await?;
        response.json()
    }

    /// 读远端当前对象 sha（不存在 → `None`）；contents API 的并发保护输入。
    async fn contents_sha(&self, remote: &str, key: &str) -> Result<Option<String>, String> {
        let suffix = format!("/contents/{}?ref={}", encode_path(remote), self.branch);
        let response = self
            .call("GET", &suffix, None, SYNC_MAX_METADATA_BYTES)
            .await?;
        if response.status == 404 {
            return Ok(None);
        }
        self.ensure_success(&response, &format!("read sha for {key}"))
            .await?;
        let value = response.json()?;
        Ok(value
            .get("sha")
            .and_then(|value| value.as_str())
            .map(|sha| sha.to_string()))
    }

    /// 小对象路径（≤ [`CONTENTS_API_MAX_BYTES`]）：contents API 单 PUT。
    async fn put_via_contents(&self, key: &str, bytes: &[u8]) -> Result<(), String> {
        let remote = self.remote_path(key);
        let existing_sha = self.contents_sha(&remote, key).await?;
        let mut body = serde_json::json!({
            "message": format!("niko-buddy backup: {key}"),
            "content": base64_encode(bytes),
            "branch": self.branch,
        });
        if let Some(sha) = existing_sha {
            // sha 并发保护：远端在两个请求之间变化时 GitHub 返回 409（可重试），
            // 而不是让后写者静默覆盖先写者。
            body["sha"] = serde_json::Value::String(sha);
        }
        let suffix = format!("/contents/{}", encode_path(&remote));
        let response = self
            .call("PUT", &suffix, Some(body), SYNC_MAX_METADATA_BYTES)
            .await?;
        self.ensure_success(&response, &format!("put {key} (contents api)"))
            .await
    }

    /// 大对象路径（> [`CONTENTS_API_MAX_BYTES`]）：委派批量树提交并带 422 非快进重试。
    async fn put_via_git_data(&self, key: &str, bytes: &[u8]) -> Result<(), String> {
        self.put_batch_via_git_data(&[(key, bytes)]).await
    }

    /// #137.4b: 批量 Git Data API 树提交（多对象单 commit、及时释放 base64 内存缓冲、遇 422 非快进自动重拉 head 重试最多 3 次）。
    pub(crate) async fn put_batch_via_git_data(
        &self,
        items: &[(&str, &[u8])],
    ) -> Result<(), String> {
        if items.is_empty() {
            return Ok(());
        }
        let mut tree_entries = Vec::with_capacity(items.len());
        let mut label_keys = Vec::with_capacity(items.len());
        for &(key, bytes) in items {
            let remote = self.remote_path(key);
            let encoded = base64_encode(bytes);
            let payload = serde_json::json!({
                "content": encoded,
                "encoding": "base64",
            });
            drop(encoded);
            let blob = self
                .post_json("/git/blobs", payload, &format!("create blob for {key}"))
                .await?;
            let blob_sha = json_str(&blob, "sha", "create blob")?;
            tree_entries.push(serde_json::json!({
                "path": remote,
                "mode": "100644",
                "type": "blob",
                "sha": blob_sha,
            }));
            label_keys.push(key);
        }
        let commit_label = if label_keys.len() == 1 {
            label_keys[0].to_string()
        } else {
            format!("{} objects", label_keys.len())
        };
        const MAX_REF_RETRY_ATTEMPTS: usize = 3;
        let mut last_422_err: Option<String> = None;
        for attempt in 1..=MAX_REF_RETRY_ATTEMPTS {
            let reference = match self
                .get_json(
                    &format!("/git/ref/heads/{}", encode_path(&self.branch)),
                    "read branch ref",
                    SYNC_MAX_METADATA_BYTES,
                )
                .await
            {
                Ok(v) => v,
                Err(e) => return Err(last_422_err.unwrap_or(e)),
            };
            let head_sha = reference
                .get("object")
                .and_then(|object| object.get("sha"))
                .and_then(|value| value.as_str())
                .ok_or_msg("[sync_target] github branch ref has no object sha")?
                .to_string();
            let commit = match self
                .get_json(
                    &format!("/git/commits/{head_sha}"),
                    "read head commit",
                    SYNC_MAX_METADATA_BYTES,
                )
                .await
            {
                Ok(v) => v,
                Err(e) => return Err(last_422_err.unwrap_or(e)),
            };
            let base_tree = commit
                .get("tree")
                .and_then(|tree| tree.get("sha"))
                .and_then(|value| value.as_str())
                .ok_or_msg("[sync_target] github head commit has no tree sha")?
                .to_string();
            let tree = match self
                .post_json(
                    "/git/trees",
                    serde_json::json!({
                        "base_tree": base_tree,
                        "tree": tree_entries,
                    }),
                    &format!("create tree for {commit_label}"),
                )
                .await
            {
                Ok(v) => v,
                Err(e) => return Err(last_422_err.unwrap_or(e)),
            };
            let tree_sha = json_str(&tree, "sha", "create tree")?;
            let new_commit = match self
                .post_json(
                    "/git/commits",
                    serde_json::json!({
                        "message": format!("niko-buddy backup: {commit_label}"),
                        "tree": tree_sha,
                        "parents": [head_sha],
                    }),
                    &format!("create commit for {commit_label}"),
                )
                .await
            {
                Ok(v) => v,
                Err(e) => return Err(last_422_err.unwrap_or(e)),
            };
            let commit_sha = json_str(&new_commit, "sha", "create commit")?;
            match self
                .patch_json(
                    &format!("/git/refs/heads/{}", encode_path(&self.branch)),
                    serde_json::json!({"sha": commit_sha, "force": false}),
                    &format!("update ref for {commit_label}"),
                )
                .await
            {
                Ok(_) => return Ok(()),
                Err(err) if attempt < MAX_REF_RETRY_ATTEMPTS && err.contains("status=422") => {
                    log::warn!(
                        "[sync_target] github non-fast-forward 422 on {commit_label} (attempt {attempt}/{MAX_REF_RETRY_ATTEMPTS}), rebasing tree onto latest head"
                    );
                    last_422_err = Some(err);
                    continue;
                }
                Err(err) => return Err(err),
            }
        }
        Ok(())
    }

    /// #137.4b: 当 Contents API 命中 1000 项目录上限时回退 Git Trees API 递归列举，避免大仓静默截断。
    async fn list_via_git_trees(&self, dir_prefix: &str) -> Result<Vec<String>, String> {
        let suffix = format!("/git/trees/{}?recursive=1", encode_path(&self.branch));
        let value = self
            .get_json(
                &suffix,
                "list via git trees",
                SYNC_MAX_GITHUB_B64_JSON_BYTES,
            )
            .await?;
        let entries = value
            .get("tree")
            .and_then(|v| v.as_array())
            .ok_or_msg("[sync_target] github git trees response missing 'tree' array")?;
        let remote_dir = self.remote_path(dir_prefix);
        let remote_dir_slash = if remote_dir.is_empty() {
            String::new()
        } else {
            format!("{remote_dir}/")
        };
        let mut objects = Vec::new();
        for entry in entries {
            let entry_type = entry
                .get("type")
                .and_then(|v| v.as_str())
                .unwrap_or_default();
            if entry_type != "blob" {
                continue;
            }
            let entry_path = entry
                .get("path")
                .and_then(|v| v.as_str())
                .unwrap_or_default();
            if !remote_dir_slash.is_empty() && !entry_path.starts_with(&remote_dir_slash) {
                continue;
            }
            if let Some(key) = self.relative_key(entry_path) {
                if !key.is_empty() {
                    objects.push(key);
                }
            }
        }
        Ok(objects)
    }

    /// 取 blob 原始字节（contents API 对 >1 MiB 文件不返回内容时的兜底；
    /// JSON 外壳上限 90 MiB，base64 解码后再验 `<= 64 MiB`）。
    async fn get_blob(&self, sha: &str) -> Result<Vec<u8>, String> {
        let value = self
            .get_json(
                &format!("/git/blobs/{sha}"),
                "get blob",
                SYNC_MAX_GITHUB_B64_JSON_BYTES,
            )
            .await?;
        let encoded = value
            .get("content")
            .and_then(|value| value.as_str())
            .ok_or_fmt(format_args!(
                "[sync_target] github blob {sha} has no content"
            ))?;
        decode_github_blob_bounded(encoded, &format!("github blob {sha}"), SYNC_MAX_BLOB_BYTES)
    }

    /// manifest 写后读回校验（**两路共用**；其它对象不额外往返一次）。
    async fn verify_manifest_write_back(&self, key: &str, written: &[u8]) -> Result<(), String> {
        if !key.ends_with(REMOTE_MANIFEST_FILE) {
            return Ok(());
        }
        let read_back = self.get(key).await?;
        verify_manifest_digest(written, &read_back)
    }

    /// DEF-W2-011：`/contents` 返回 404 时先核验仓库与目标分支均明确 200 可达，
    /// 区分「仓库不存在 / 分支错误 / 私有仓 PAT 缺权限」与「合法空子目录」。
    async fn verify_repo_and_branch_reachable(&self, dir: &str) -> Result<(), String> {
        let repo_resp = self.call("GET", "", None, SYNC_MAX_METADATA_BYTES).await?;
        if repo_resp.status != 200 {
            self.ensure_success(&repo_resp, &format!("verify repository for list '{dir}'"))
                .await?;
            return Err(format!(
                "[sync_target] github repository verification returned unexpected status {} (expected 200)",
                repo_resp.status
            ));
        }
        let branch_suffix = format!("/branches/{}", encode_path(&self.branch));
        let branch_resp = self
            .call("GET", &branch_suffix, None, SYNC_MAX_METADATA_BYTES)
            .await?;
        if branch_resp.status != 200 {
            self.ensure_success(
                &branch_resp,
                &format!("verify branch '{}' for list '{dir}'", self.branch),
            )
            .await?;
            return Err(format!(
                "[sync_target] github branch '{}' verification returned unexpected status {} (expected 200)",
                self.branch, branch_resp.status
            ));
        }
        classify_contents_404_probe(
            repo_resp.status,
            branch_resp.status,
            &repo_resp.body,
            &branch_resp.body,
            &self.branch,
        )
    }
}

/// 纯判定函数（DEF-W2-011）：仅当仓库与分支元数据接口均返回 HTTP 200 时，才允许将 `/contents` 404 视作空子目录。
pub(crate) fn classify_contents_404_probe(
    repo_status: u16,
    branch_status: u16,
    repo_body: &str,
    branch_body: &str,
    branch: &str,
) -> Result<(), String> {
    if repo_status != 200 {
        return match classify_status(repo_status, None, None, repo_body, "verify repository") {
            Err(err) => Err(err.message),
            Ok(()) => Err(format!(
                "[sync_target] github repository verification returned unexpected status {repo_status} (expected 200)"
            )),
        };
    }
    if branch_status != 200 {
        let ctx = format!("verify branch '{branch}'");
        return match classify_status(branch_status, None, None, branch_body, &ctx) {
            Err(err) => Err(err.message),
            Ok(()) => Err(format!(
                "[sync_target] github branch '{branch}' verification returned unexpected status {branch_status} (expected 200)"
            )),
        };
    }
    Ok(())
}

fn json_str(value: &serde_json::Value, field: &str, context: &str) -> Result<String, String> {
    value
        .get(field)
        .and_then(|value| value.as_str())
        .map(|value| value.to_string())
        .ok_or_fmt(format_args!(
            "[sync_target] github {context} response has no '{field}'"
        ))
}

impl SyncTarget for GitHubTarget {
    async fn list(&self, path: &str) -> Result<Vec<String>, String> {
        let mut objects: Vec<String> = Vec::new();
        let mut queue: Vec<(String, usize)> = vec![(path.trim_matches('/').to_string(), 0)];
        let mut repo_branch_verified = false;
        while let Some((dir, depth)) = queue.pop() {
            if depth > GITHUB_LIST_MAX_DEPTH {
                return Err(format!(
                    "[sync_target] github directory listing exceeded depth {GITHUB_LIST_MAX_DEPTH} at {dir}"
                ));
            }
            let remote = self.remote_path(&dir);
            let suffix = if remote.is_empty() {
                format!("/contents?ref={}", self.branch)
            } else {
                format!("/contents/{}?ref={}", encode_path(&remote), self.branch)
            };
            let response = self
                .call("GET", &suffix, None, SYNC_MAX_METADATA_BYTES)
                .await?;
            if response.status == 404 {
                if !repo_branch_verified {
                    self.verify_repo_and_branch_reachable(&dir).await?;
                    repo_branch_verified = true;
                }
                // 仓库与分支均已明确 200 可达，目标子目录尚未创建 = 空。
                continue;
            }
            self.ensure_success(&response, &format!("list {dir}"))
                .await?;
            let value = response.json()?;
            let entries = value.as_array().ok_or_fmt(format_args!(
                "[sync_target] github listing for '{dir}' is not a directory"
            ))?;
            // #137.4b: GitHub Contents API 单目录上限 1000 项，命中边界时回退 Git Trees API。
            if entries.len() >= 1000 {
                if let Ok(tree_objects) = self.list_via_git_trees(&dir).await {
                    objects.extend(tree_objects);
                    continue;
                }
            }
            for entry in entries {
                let entry_path = entry
                    .get("path")
                    .and_then(|value| value.as_str())
                    .unwrap_or_default();
                let entry_type = entry
                    .get("type")
                    .and_then(|value| value.as_str())
                    .unwrap_or_default();
                let Some(key) = self.relative_key(entry_path) else {
                    continue;
                };
                if key.is_empty() {
                    continue;
                }
                if entry_type == "dir" {
                    queue.push((key, depth + 1));
                } else {
                    objects.push(key);
                }
            }
        }
        objects.sort();
        objects.dedup();
        Ok(objects)
    }

    async fn get(&self, path: &str) -> Result<Vec<u8>, String> {
        let remote = self.remote_path(path);
        if remote.is_empty() {
            return Err("[sync_target] github get requires an object key".to_string());
        }
        let suffix = format!("/contents/{}?ref={}", encode_path(&remote), self.branch);
        let response = self
            .call("GET", &suffix, None, SYNC_MAX_METADATA_BYTES)
            .await?;
        self.ensure_success(&response, &format!("get {path}"))
            .await?;
        let value = response.json()?;
        if let Some(encoded) = value.get("content").and_then(|value| value.as_str()) {
            let cleaned = strip_whitespace(encoded);
            if !cleaned.is_empty() {
                return decode_github_blob_bounded(
                    &cleaned,
                    &format!("github object {path}"),
                    SYNC_MAX_BLOB_BYTES,
                );
            }
        }
        // 超过 CONTENTS_API_MAX_BYTES（R1 同一分界点）时 contents API 不返回内容
        // （`encoding: "none"`）→ 用 blob sha 走 Git Data API 取原始字节。
        let sha = value
            .get("sha")
            .and_then(|value| value.as_str())
            .ok_or_fmt(format_args!(
                "[sync_target] github get {path} returned neither content nor sha"
            ))?;
        self.get_blob(sha).await
    }

    async fn put(&self, path: &str, bytes: &[u8]) -> Result<(), String> {
        assert_remote_key_allowed(path)?;
        // R1：按字节数选路（阈值是具名常量 [`CONTENTS_API_MAX_BYTES`]）。
        match choose_transfer_path(bytes.len()) {
            TransferPath::ContentsApi => self.put_via_contents(path, bytes).await?,
            TransferPath::GitDataApi => self.put_via_git_data(path, bytes).await?,
        }
        // 两路共用：manifest 写后读回校验 content_hash（写成功 ≠ 内容正确）。
        self.verify_manifest_write_back(path, bytes).await
    }

    async fn exists(&self, path: &str) -> Result<bool, String> {
        assert_remote_key_allowed(path)?;
        let remote = self.remote_path(path);
        if remote.is_empty() {
            return Ok(false);
        }
        Ok(self.contents_sha(&remote, path).await?.is_some())
    }
}

/// GitHub 目标的连接测试（凭据库不可用时**返回降级文案并记 journal**，不裸抛）。
pub(crate) async fn github_test(
    project_path: &Path,
    github: &GitHubConfig,
    credential_ref: &str,
    credential_available: bool,
) -> Result<SyncTestResult, String> {
    let base = SyncTestResult {
        ok: false,
        endpoint: GITHUB_ENDPOINT.to_string(),
        root: github.path_prefix.trim().trim_matches('/').to_string(),
        credential_available,
        reachable: false,
        object_count: 0,
        message: String::new(),
    };
    if !credential_available {
        // A1 降级：凭据库不可用 → 返回**可读降级文案**并记 journal，不裸抛平台错误。
        let project_owned = project_path.to_path_buf();
        let message = crate::panic_guard::run_guarded_blocking(
            "sync_github_test_degraded",
            move || -> Result<String, String> {
                let message = match secret_store::github_store_probe() {
                    secret_store::CredentialProbe::Degraded(message) => message,
                    // 探针与布尔门禁不同源时（探测间竞态）仍不静默：退回通用降级文案。
                    secret_store::CredentialProbe::Available => {
                        secret_store::github_store_degraded_message()
                    }
                };
                append_transport_journal(
                    Some(project_owned.as_path()),
                    "credential_degraded",
                    "sync_test",
                    None,
                    &message,
                )?;
                Ok(message)
            },
        )
        .await?;
        return Ok(SyncTestResult { message, ..base });
    }
    let target = GitHubTarget::new(github, credential_ref)?.with_journal_root(project_path);
    Ok(finish_github_test(base, target.list("").await))
}

fn resolve_github_token_with(
    credential_ref: &str,
    store_ok: bool,
    read_secret: impl FnOnce(&str, &str) -> Result<String, String>,
) -> Result<String, String> {
    if !store_ok {
        return Err(secret_store::github_store_degraded_message());
    }
    let token = read_secret("", credential_ref)?;
    let token = token.trim().to_string();
    if token.is_empty() {
        return Err(format!(
            "[sync_target] the stored credential for {credential_ref} is empty; store a GitHub token first"
        ));
    }
    Ok(token)
}

fn decode_github_blob_bounded(
    encoded: &str,
    label: &str,
    max_bytes: usize,
) -> Result<Vec<u8>, String> {
    let decoded = base64_decode(&strip_whitespace(encoded))?;
    if decoded.len() > max_bytes {
        return Err(format!(
            "[sync_target] {label} exceeds {max_bytes} bytes after decoding"
        ));
    }
    Ok(decoded)
}

fn finish_github_test(
    base: SyncTestResult,
    list_result: Result<Vec<String>, String>,
) -> SyncTestResult {
    match list_result {
        Ok(objects) => SyncTestResult {
            ok: true,
            reachable: true,
            object_count: objects.len(),
            message: "[sync_target] github reachable".to_string(),
            ..base
        },
        Err(reason) => SyncTestResult {
            message: reason,
            ..base
        },
    }
}

fn validate_github_resolved_addrs(
    target_url: &str,
    resolved: &[std::net::SocketAddr],
) -> Result<(), String> {
    if resolved.is_empty() {
        return Err(format!(
            "[sync_target] github DNS resolution returned no addresses for {}",
            redact_sync_url(target_url)
        ));
    }
    for addr in resolved {
        let ip = addr.ip();
        if crate::commands::safe_http::is_air_gap_mode_enabled() && !ip.is_loopback() {
            return Err(format!(
                "[SEC-AIRGAP] Air-gap/offline mode is enabled: blocked GitHub connection to non-loopback IP ({ip})."
            ));
        }
        if crate::commands::web_fetch::is_blocked_ip(ip)
            && !crate::commands::safe_http::is_tun_fake_ip_v4(ip)
        {
            return Err(format!(
                "[sync_target] github endpoint resolved to blocked IP ({ip}): {}",
                redact_sync_url(target_url)
            ));
        }
    }
    Ok(())
}

fn build_pinned_github_direct_client(
    host: &str,
    target_url: &str,
    mut resolved: Vec<std::net::SocketAddr>,
) -> Result<reqwest::Client, String> {
    validate_github_resolved_addrs(target_url, &resolved)?;
    resolved.sort_unstable();
    resolved.dedup();
    build_sync_http_client_pinned(Some(GITHUB_USER_AGENT), host, &resolved)
}

#[cfg(test)]
#[path = "sync_target_github_tests.rs"]
mod w28_coverage_tests;

#[cfg(test)]
#[path = "sync_target_github_w3c2_tests.rs"]
mod w3c2_tests;

#[cfg(test)]
#[path = "sync_target_github_w3c3_tests.rs"]
mod w3c3_tests;

#[cfg(test)]
#[path = "sync_target_github_w3c5_tests.rs"]
mod w3c5_tests;

#[cfg(test)]
#[path = "sync_target_github_proxy_tests.rs"]
mod w2d_proxy_tests;
