// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

//! GitHub 私有仓传输目标实现（自 `sync_target.rs` 剥离）。

use std::fs;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use super::sync_target::{
    assert_remote_key_allowed, SyncTarget, SyncTestResult, REMOTE_MANIFEST_FILE, SYNC_JOURNAL_FILE,
};
use super::sync_target_config::now_ts;
use super::sync_target_decision::{redact_sync_url, validate_relative_posix_prefix};
use super::sync_target_webdav::{
    base64_encode, build_sync_http_client, read_response_bounded, SYNC_MAX_BLOB_BYTES,
    SYNC_MAX_GITHUB_B64_JSON_BYTES, SYNC_MAX_METADATA_BYTES,
};
use crate::commands::secret_store::{self, read_secret_sync, store_status_sync};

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
        serde_json::from_str(&self.body).map_err(|e| {
            format!(
                "[sync_target] github response is not JSON (status {}): {e}",
                self.status
            )
        })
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
    let line = serde_json::to_string(&entry)
        .map_err(|e| format!("[sync_target] transport journal encode failed: {e}"))?;
    let path = project_path.join(SYNC_JOURNAL_FILE);
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)
            .map_err(|e| format!("[sync_target] create journal dir failed: {e}"))?;
    }
    let mut sink = fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(&path)
        .map_err(|e| format!("[sync_target] open journal failed: {e}"))?;
    use std::io::Write;
    writeln!(sink, "{line}").map_err(|e| format!("[sync_target] append journal failed: {e}"))
}

/// manifest 的 `content_digest`（写后校验的唯一判据）。
pub(crate) fn manifest_digest_of(bytes: &[u8]) -> Result<String, String> {
    let value: serde_json::Value = serde_json::from_slice(bytes)
        .map_err(|e| format!("[sync_target] manifest is not valid JSON: {e}"))?;
    value
        .get("content_digest")
        .and_then(|value| value.as_str())
        .map(|value| value.to_string())
        .ok_or_else(|| "[sync_target] manifest has no content_digest".to_string())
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
        .map_err(|e| format!("[sync_target] github base64 decode failed: {e}"))
}

/// GitHub 私有仓传输目标。
pub struct GitHubTarget {
    owner: String,
    repo: String,
    branch: String,
    path_prefix: String,
    credential_ref: String,
    client: reqwest::Client,
    /// 单次同步周期内的瞬态内存令牌缓存（随 GitHubTarget 实例生命周期销毁，避免重复 Keyring RPC）。
    cached_token: tokio::sync::OnceCell<String>,
    /// 传输 journal 落点（项目根）；`None` = 不记 journal（单测/无项目上下文）。
    journal_root: Option<PathBuf>,
    #[cfg(test)]
    api_base_override: Option<String>,
    #[cfg(test)]
    token_override: Option<String>,
}

impl GitHubTarget {
    /// 由配置构造（不做 I/O；凭据惰性读取，但**配置期**先过校验，HTTP 客户端在实例生命周期内复用）。
    pub fn new(config: &GitHubConfig, credential_ref: &str) -> Result<Self, String> {
        validate_github_config(config, credential_ref)?;
        // 引用归一化：存储查找只认 `nb:github:<account>` 的规范形态。
        let (_, account) = secret_store::require_github_credential_ref(credential_ref)?;
        let client = build_sync_http_client(Some(GITHUB_USER_AGENT))?;
        Ok(GitHubTarget {
            owner: config.owner.trim().to_string(),
            repo: config.repo.trim().to_string(),
            branch: config.branch.trim().to_string(),
            path_prefix: config.path_prefix.trim().trim_matches('/').to_string(),
            credential_ref: secret_store::github_credential_ref(&account)?,
            client,
            cached_token: tokio::sync::OnceCell::new(),
            journal_root: None,
            #[cfg(test)]
            api_base_override: None,
            #[cfg(test)]
            token_override: None,
        })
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
                tokio::task::spawn_blocking(move || {
                    if !store_status_sync() {
                        return Err(secret_store::github_store_degraded_message());
                    }
                    let token = read_secret_sync("", &credential_ref)?;
                    let token = token.trim().to_string();
                    if token.is_empty() {
                        return Err(format!(
                            "[sync_target] the stored credential for {credential_ref} is empty; store a GitHub token first"
                        ));
                    }
                    Ok(token)
                })
                .await
                .map_err(|e| format!("[sync_target] github credential read task join error: {e}"))?
            })
            .await
            .cloned()
    }

    /// 发一次 API 调用（不做状态映射；调用方决定 404 等语义；响应体严格受 `max_response_bytes` 限制）。
    async fn call(
        &self,
        method: &str,
        suffix: &str,
        body: Option<serde_json::Value>,
        max_response_bytes: usize,
    ) -> Result<GitHubResponse, String> {
        let url = self.api_url(suffix);
        let redacted_url = redact_sync_url(&url);
        let method = reqwest::Method::from_bytes(method.as_bytes())
            .map_err(|e| format!("[sync_target] github method is invalid: {e}"))?;
        let token = self.token().await?;
        let mut request = self
            .client
            .request(method, &url)
            .header("Accept", "application/vnd.github+json")
            .header("X-GitHub-Api-Version", GITHUB_API_VERSION)
            // token 只进请求头：**永不**进 journal / 错误文案 / 配置文件。
            .header("Authorization", format!("Bearer {token}"));
        if let Some(body) = body {
            let encoded = serde_json::to_string(&body)
                .map_err(|e| format!("[sync_target] github request encode failed: {e}"))?;
            request = request
                .header("Content-Type", "application/json")
                .body(encoded);
        }
        let response = request.send().await.map_err(|e| {
            format!(
                "[sync_target] github request {redacted_url} failed: {}",
                e.without_url()
            )
        })?;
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
        let raw_bytes = read_response_bounded(response, max_response_bytes, "github").await?;
        let body = String::from_utf8(raw_bytes)
            .map_err(|e| format!("[sync_target] github response is not UTF-8: {e}"))?;
        Ok(GitHubResponse {
            status,
            body,
            rate_limit_remaining,
            rate_limit_reset,
        })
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

    /// 大对象路径（> [`CONTENTS_API_MAX_BYTES`]）：blob → tree → commit → update ref。
    async fn put_via_git_data(&self, key: &str, bytes: &[u8]) -> Result<(), String> {
        let remote = self.remote_path(key);
        // 1) create blob
        let blob = self
            .post_json(
                "/git/blobs",
                serde_json::json!({
                    "content": base64_encode(bytes),
                    "encoding": "base64",
                }),
                &format!("create blob for {key}"),
            )
            .await?;
        let blob_sha = json_str(&blob, "sha", "create blob")?;
        // 2) 当前分支头 commit（读取基线）
        let reference = self
            .get_json(
                &format!("/git/ref/heads/{}", encode_path(&self.branch)),
                "read branch ref",
                SYNC_MAX_METADATA_BYTES,
            )
            .await?;
        let head_sha = reference
            .get("object")
            .and_then(|object| object.get("sha"))
            .and_then(|value| value.as_str())
            .ok_or_else(|| "[sync_target] github branch ref has no object sha".to_string())?
            .to_string();
        // 3) 基线 commit → base tree
        let commit = self
            .get_json(
                &format!("/git/commits/{head_sha}"),
                "read head commit",
                SYNC_MAX_METADATA_BYTES,
            )
            .await?;
        let base_tree = commit
            .get("tree")
            .and_then(|tree| tree.get("sha"))
            .and_then(|value| value.as_str())
            .ok_or_else(|| "[sync_target] github head commit has no tree sha".to_string())?
            .to_string();
        // 4) create tree（在基线树之上只加本对象）
        let tree = self
            .post_json(
                "/git/trees",
                serde_json::json!({
                    "base_tree": base_tree,
                    "tree": [{
                        "path": remote,
                        "mode": "100644",
                        "type": "blob",
                        "sha": blob_sha,
                    }],
                }),
                &format!("create tree for {key}"),
            )
            .await?;
        let tree_sha = json_str(&tree, "sha", "create tree")?;
        // 5) create commit
        let new_commit = self
            .post_json(
                "/git/commits",
                serde_json::json!({
                    "message": format!("niko-buddy backup: {key}"),
                    "tree": tree_sha,
                    "parents": [head_sha],
                }),
                &format!("create commit for {key}"),
            )
            .await?;
        let commit_sha = json_str(&new_commit, "sha", "create commit")?;
        // 6) update ref（`force: false`：非快进 → 422 可重试，绝不强推覆盖别人）
        self.patch_json(
            &format!("/git/refs/heads/{}", encode_path(&self.branch)),
            serde_json::json!({"sha": commit_sha, "force": false}),
            &format!("update ref for {key}"),
        )
        .await?;
        Ok(())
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
            .ok_or_else(|| format!("[sync_target] github blob {sha} has no content"))?;
        let decoded = base64_decode(&strip_whitespace(encoded))?;
        if decoded.len() > SYNC_MAX_BLOB_BYTES {
            return Err(format!(
                "[sync_target] github blob {sha} exceeds {SYNC_MAX_BLOB_BYTES} bytes after decoding"
            ));
        }
        Ok(decoded)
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
        .ok_or_else(|| format!("[sync_target] github {context} response has no '{field}'"))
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
            let entries = value.as_array().ok_or_else(|| {
                format!("[sync_target] github listing for '{dir}' is not a directory")
            })?;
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
                let decoded = base64_decode(&cleaned)?;
                if decoded.len() > SYNC_MAX_BLOB_BYTES {
                    return Err(format!(
                        "[sync_target] github object {path} exceeds {SYNC_MAX_BLOB_BYTES} bytes"
                    ));
                }
                return Ok(decoded);
            }
        }
        // 超过 CONTENTS_API_MAX_BYTES（R1 同一分界点）时 contents API 不返回内容
        // （`encoding: "none"`）→ 用 blob sha 走 Git Data API 取原始字节。
        let sha = value
            .get("sha")
            .and_then(|value| value.as_str())
            .ok_or_else(|| {
                format!("[sync_target] github get {path} returned neither content nor sha")
            })?;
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
        let message = tokio::task::spawn_blocking(move || -> Result<String, String> {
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
        })
        .await
        .map_err(|e| format!("[sync_target] github_test blocking task join error: {e}"))??;
        return Ok(SyncTestResult { message, ..base });
    }
    let target = GitHubTarget::new(github, credential_ref)?.with_journal_root(project_path);
    match target.list("").await {
        Ok(objects) => Ok(SyncTestResult {
            ok: true,
            reachable: true,
            object_count: objects.len(),
            message: "[sync_target] github reachable".to_string(),
            ..base
        }),
        Err(reason) => Ok(SyncTestResult {
            message: reason,
            ..base
        }),
    }
}

#[cfg(test)]
mod w28_coverage_tests {
    use super::*;

    struct TempDirGuard {
        path: PathBuf,
    }

    impl TempDirGuard {
        fn new(tag: &str) -> Self {
            let path = std::env::temp_dir().join(format!(
                "nb-w28-gh-{tag}-{}-{}",
                std::process::id(),
                uuid::Uuid::new_v4().simple()
            ));
            fs::create_dir_all(&path).expect("create temp dir");
            Self { path }
        }
    }

    impl Drop for TempDirGuard {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.path);
        }
    }

    fn sample_config() -> GitHubConfig {
        GitHubConfig {
            owner: "niko-owner".to_string(),
            repo: "novel_repo.v1".to_string(),
            branch: "sync/main-v1".to_string(),
            path_prefix: "backups/qmai".to_string(),
        }
    }

    fn absent_credential_ref() -> String {
        let id = uuid::Uuid::new_v4().simple().to_string();
        format!("nb:github:w28absent{}", &id[..12])
    }

    #[test]
    fn transfer_path_endpoint_and_config_serde_roundtrip() {
        let small = choose_transfer_path(0);
        let boundary = choose_transfer_path(CONTENTS_API_MAX_BYTES);
        let large = choose_transfer_path(CONTENTS_API_MAX_BYTES + 1);
        assert_eq!(small, TransferPath::ContentsApi);
        assert_eq!(boundary, small);
        assert_ne!(large, small);
        let copied = large;
        assert_eq!(format!("{copied:?}"), "GitDataApi");

        assert!(is_github_endpoint("github"));
        assert!(is_github_endpoint("  GiThUb\t"));
        assert!(!is_github_endpoint("webdav"));
        assert!(!is_github_endpoint(""));

        let cfg = sample_config();
        let cloned = cfg.clone();
        assert_eq!(cfg, cloned);
        assert!(format!("{cfg:?}").contains("niko-owner"));

        let wire = serde_json::to_string(&cfg).expect("serialize camelCase");
        assert!(wire.contains("\"pathPrefix\":\"backups/qmai\""), "{wire}");
        let from_camel: GitHubConfig = serde_json::from_str(&wire).expect("parse camelCase");
        assert_eq!(from_camel, cfg);

        let snake = r#"{"owner":"a","repo":"b","branch":"main","path_prefix":"p/q"}"#;
        let from_snake: GitHubConfig = serde_json::from_str(snake).expect("parse snake alias");
        assert_eq!(from_snake.path_prefix, "p/q");

        let unknown = r#"{"owner":"a","repo":"b","branch":"main","pathPrefix":"","extra":1}"#;
        assert!(serde_json::from_str::<GitHubConfig>(unknown).is_err());
    }

    #[test]
    fn validate_github_config_covers_all_rejection_branches() {
        let base = sample_config();
        let cred = "nb:github:acct1";
        validate_github_config(&base, cred).expect("valid config");

        let root_cfg = GitHubConfig {
            path_prefix: String::new(),
            ..base.clone()
        };
        validate_github_config(&root_cfg, cred).expect("empty pathPrefix valid");

        let invalid_cases = [
            (
                GitHubConfig {
                    owner: "bad owner".into(),
                    ..base.clone()
                },
                "whitespace",
            ),
            (
                GitHubConfig {
                    owner: "bad\nowner".into(),
                    ..base.clone()
                },
                "control",
            ),
            (
                GitHubConfig {
                    owner: "".into(),
                    ..base.clone()
                },
                "empty",
            ),
            (
                GitHubConfig {
                    owner: ".".into(),
                    ..base.clone()
                },
                "..",
            ),
            (
                GitHubConfig {
                    owner: "..".into(),
                    ..base.clone()
                },
                "..",
            ),
            (
                GitHubConfig {
                    owner: "a..b".into(),
                    ..base.clone()
                },
                "..",
            ),
            (
                GitHubConfig {
                    owner: "bad@owner".into(),
                    ..base.clone()
                },
                "match",
            ),
            (
                GitHubConfig {
                    repo: "bad\trepo".into(),
                    ..base.clone()
                },
                "whitespace",
            ),
            (
                GitHubConfig {
                    repo: "bad/repo".into(),
                    ..base.clone()
                },
                "match",
            ),
            (
                GitHubConfig {
                    branch: "bad branch".into(),
                    ..base.clone()
                },
                "whitespace",
            ),
            (
                GitHubConfig {
                    branch: "bad\x07branch".into(),
                    ..base.clone()
                },
                "control",
            ),
            (
                GitHubConfig {
                    branch: "".into(),
                    ..base.clone()
                },
                "empty",
            ),
            (
                GitHubConfig {
                    branch: "/main".into(),
                    ..base.clone()
                },
                "relative ref",
            ),
            (
                GitHubConfig {
                    branch: "main/".into(),
                    ..base.clone()
                },
                "relative ref",
            ),
            (
                GitHubConfig {
                    branch: "a..b".into(),
                    ..base.clone()
                },
                "relative ref",
            ),
            (
                GitHubConfig {
                    branch: r"a\b".into(),
                    ..base.clone()
                },
                "relative ref",
            ),
            (
                GitHubConfig {
                    branch: "heads:main".into(),
                    ..base.clone()
                },
                "relative ref",
            ),
            (
                GitHubConfig {
                    branch: "feat@1".into(),
                    ..base.clone()
                },
                "match",
            ),
            (
                GitHubConfig {
                    path_prefix: "a\0b".into(),
                    ..base.clone()
                },
                "control",
            ),
            (
                GitHubConfig {
                    path_prefix: "a\x1fb".into(),
                    ..base.clone()
                },
                "control",
            ),
            (
                GitHubConfig {
                    path_prefix: "/abs/prefix".into(),
                    ..base.clone()
                },
                "pathPrefix",
            ),
            (
                GitHubConfig {
                    path_prefix: "a/../b".into(),
                    ..base.clone()
                },
                "pathPrefix",
            ),
        ];

        for (cfg, expected) in invalid_cases {
            let err = validate_github_config(&cfg, cred).expect_err("must reject invalid config");
            assert!(err.contains(expected), "cfg={cfg:?}, err={err}");
        }

        for bad_ref in ["nb:webdav:acct1", "ghp_raw", ""] {
            assert!(validate_github_config(&base, bad_ref).is_err());
        }
    }

    #[test]
    fn response_json_status_classification_and_json_str() {
        let ok_resp = GitHubResponse {
            status: 200,
            body: r#"{"sha":"abc123","num":42}"#.to_string(),
            rate_limit_remaining: Some("4999".to_string()),
            rate_limit_reset: None,
        };
        let parsed = ok_resp.json().expect("valid JSON");
        assert_eq!(json_str(&parsed, "sha", "blob").as_deref(), Ok("abc123"));
        let missing_err = json_str(&parsed, "missing", "blob").expect_err("missing field");
        assert!(missing_err.contains("no 'missing'"), "{missing_err}");
        let non_str_err = json_str(&parsed, "num", "blob").expect_err("non-string field");
        assert!(non_str_err.contains("no 'num'"), "{non_str_err}");

        let bad_resp = GitHubResponse {
            status: 502,
            body: "<html>bad gateway</html>".to_string(),
            rate_limit_remaining: None,
            rate_limit_reset: None,
        };
        let json_err = bad_resp.json().expect_err("invalid JSON");
        assert!(json_err.contains("status 502"), "{json_err}");

        for ok_code in [200, 204, 299] {
            assert!(classify_status(ok_code, None, None, "", "ctx").is_ok());
        }

        let forbidden = classify_status(403, Some("99"), None, "protected branch", "put k")
            .expect_err("plain 403 forbidden");
        assert!(!forbidden.retryable);
        assert_eq!(forbidden.status, 403);
        assert_eq!(forbidden.rate_limit_reset, None);
        assert!(
            forbidden.message.contains("forbidden"),
            "{}",
            forbidden.message
        );
        let forbidden_clone = forbidden.clone();
        assert_eq!(forbidden, forbidden_clone);
        assert!(format!("{forbidden:?}").contains("403"));

        let rl_ws = classify_status(403, Some(" 0 "), Some("1700000000"), "", "get k")
            .expect_err("403 rate limited via remaining");
        assert!(rl_ws.retryable);
        assert!(rl_ws.message.contains("x-ratelimit-reset=1700000000"));

        let rl_body = classify_status(403, None, None, "Secondary RATE LIMIT hit", "get k")
            .expect_err("403 rate limited via body");
        assert!(rl_body.retryable);

        let e429 = classify_status(429, None, None, "", "get k").expect_err("429");
        assert!(e429.retryable);
        assert!(!e429.message.contains("x-ratelimit-reset="));

        let e401 = classify_status(401, None, None, "", "ctx").expect_err("401");
        assert!(!e401.retryable);
        let e404 = classify_status(404, None, None, "", "ctx").expect_err("404");
        assert!(!e404.retryable);
        let e409 = classify_status(409, None, None, "", "ctx").expect_err("409");
        assert!(e409.retryable);
        let e422 = classify_status(422, None, None, "", "ctx").expect_err("422");
        assert!(e422.retryable);
        let e500 = classify_status(500, None, None, "", "ctx").expect_err("500");
        assert!(e500.retryable);
        let e418 = classify_status(418, None, None, "", "ctx").expect_err("418 fallback");
        assert!(!e418.retryable);
        assert!(e418.message.contains("status=418"), "{}", e418.message);
    }

    #[test]
    fn digest_encoding_base64_paths_and_journal_errors() {
        assert_eq!(
            manifest_digest_of(br#"{"content_digest":"abc"}"#).as_deref(),
            Ok("abc")
        );
        assert!(manifest_digest_of(b"not-json")
            .expect_err("bad json")
            .contains("not valid JSON"));
        assert!(manifest_digest_of(b"{}")
            .expect_err("missing digest")
            .contains("no content_digest"));
        assert!(manifest_digest_of(br#"{"content_digest":123}"#).is_err());

        verify_manifest_digest(
            br#"{"content_digest":"same"}"#,
            br#"{"content_digest":"same"}"#,
        )
        .expect("matching digest");
        assert!(
            verify_manifest_digest(br#"{"content_digest":"a"}"#, br#"{"content_digest":"b"}"#,)
                .expect_err("mismatch")
                .contains("mismatch")
        );
        assert!(verify_manifest_digest(b"bad", br#"{"content_digest":"a"}"#).is_err());
        assert!(verify_manifest_digest(br#"{"content_digest":"a"}"#, b"bad").is_err());

        assert_eq!(
            encode_path("AZaz09._~/- space#?%中"),
            "AZaz09._~/-%20space%23%3F%25%E4%B8%AD"
        );
        assert_eq!(strip_whitespace("a b\tc\rd\ne"), "abcde");
        assert_eq!(base64_decode("").expect("empty b64"), Vec::<u8>::new());
        assert_eq!(base64_decode("aGVsbG8=").expect("hello b64"), b"hello");
        assert!(base64_decode("%%%invalid%%%").is_err());

        let cfg = sample_config();
        let target = GitHubTarget::new(&cfg, "nb:github:acct1").expect("build target");
        assert_eq!(target.remote_path(""), "backups/qmai");
        assert_eq!(target.remote_path("/a/b/"), "backups/qmai/a/b");
        assert_eq!(target.relative_key("backups/qmai"), None);
        assert_eq!(target.relative_key("backups/qmai-extra/x"), None);
        assert_eq!(
            target.relative_key("backups/qmai/rev-1/manifest.json"),
            Some("rev-1/manifest.json".to_string())
        );
        assert_eq!(
            target.api_url("/git/blobs"),
            "https://api.github.com/repos/niko-owner/novel_repo.v1/git/blobs"
        );

        let root_cfg = GitHubConfig {
            path_prefix: String::new(),
            ..cfg
        };
        let root = GitHubTarget::new(&root_cfg, "nb:github:acct1").expect("root target");
        assert_eq!(root.remote_path(""), "");
        assert_eq!(root.remote_path("/x/y"), "x/y");
        assert_eq!(root.relative_key("/x/y/"), Some("x/y".to_string()));

        assert!(GitHubTarget::new(&root_cfg, "nb:webdav:bad").is_err());

        append_transport_journal(None, "retryable", "ctx", None, "noop").expect("none ok");
        let tmp = TempDirGuard::new("journal");
        append_transport_journal(
            Some(&tmp.path),
            "credential_degraded",
            "sync_test",
            None,
            "degraded",
        )
        .expect("write degraded line");
        let content = fs::read_to_string(tmp.path.join(SYNC_JOURNAL_FILE)).expect("read");
        assert!(content.contains("\"retryable\":false"), "{content}");

        // Regular file passed as project_path triggers create_dir_all / open error closure.
        let file_root = tmp.path.join("not-a-dir");
        fs::write(&file_root, b"x").expect("write file");
        assert!(append_transport_journal(Some(&file_root), "retryable", "ctx", None, "m").is_err());
    }

    #[tokio::test]
    async fn ensure_success_journals_only_retryable_errors_when_bound() {
        let tmp = TempDirGuard::new("ensure");
        let cfg = sample_config();
        let cred = absent_credential_ref();

        let unbound = GitHubTarget::new(&cfg, &cred).expect("target");
        let ok_resp = GitHubResponse {
            status: 201,
            body: "{}".into(),
            rate_limit_remaining: None,
            rate_limit_reset: None,
        };
        unbound
            .ensure_success(&ok_resp, "put")
            .await
            .expect("201 ok");

        let rl_resp = GitHubResponse {
            status: 429,
            body: "slow down".into(),
            rate_limit_remaining: Some("0".into()),
            rate_limit_reset: Some("1735689600".into()),
        };
        assert!(unbound.ensure_success(&rl_resp, "put").await.is_err());

        let bound = unbound.with_journal_root(&tmp.path);
        let not_found = GitHubResponse {
            status: 404,
            body: String::new(),
            rate_limit_remaining: None,
            rate_limit_reset: None,
        };
        assert!(bound.ensure_success(&not_found, "get x").await.is_err());
        assert!(!tmp.path.join(SYNC_JOURNAL_FILE).exists());

        let err = bound
            .ensure_success(&rl_resp, "put x")
            .await
            .expect_err("429 err");
        assert!(err.contains("rate limited"), "{err}");

        let server_err = GitHubResponse {
            status: 503,
            body: String::new(),
            rate_limit_remaining: None,
            rate_limit_reset: None,
        };
        assert!(bound
            .ensure_success(&server_err, "patch ref")
            .await
            .is_err());

        let journal = fs::read_to_string(tmp.path.join(SYNC_JOURNAL_FILE)).expect("journal");
        let lines: Vec<&str> = journal.lines().collect();
        assert_eq!(lines.len(), 2, "{journal}");
        assert!(lines[0].contains("1735689600"));
        assert!(lines[1].contains("status=503"));
    }

    #[tokio::test]
    async fn offline_async_methods_fail_fast_before_network_on_absent_credential() {
        let tmp = TempDirGuard::new("offline");
        let cfg = sample_config();
        let root_cfg = GitHubConfig {
            path_prefix: String::new(),
            ..cfg.clone()
        };
        let cred = absent_credential_ref();
        let target = GitHubTarget::new(&cfg, &cred)
            .expect("target")
            .with_journal_root(&tmp.path);
        let root = GitHubTarget::new(&root_cfg, &cred).expect("root");

        // Pre-token validation paths (zero keyring / zero network).
        let bad_method = target
            .call("BAD METHOD", "/x", None, 256)
            .await
            .err()
            .expect("invalid method");
        assert!(bad_method.contains("method is invalid"), "{bad_method}");

        let empty_key = root.get("").await.expect_err("empty key rejected");
        assert!(empty_key.contains("requires an object key"), "{empty_key}");

        assert!(target.put("../escape", b"nope").await.is_err());
        target
            .verify_manifest_write_back("demo/rev-1/blocks/abcd", b"data")
            .await
            .expect("non-manifest write-back is no-op");

        // Guaranteed-absent credential fails inside token() before request.send().
        assert!(target.token().await.is_err());
        assert!(target.get_json("/x", "ctx", 256).await.is_err());
        assert!(target
            .post_json("/x", serde_json::json!({"k": "v"}), "ctx")
            .await
            .is_err());
        assert!(target
            .patch_json("/x", serde_json::json!({"k": "v"}), "ctx")
            .await
            .is_err());
        assert!(target.contents_sha("backups/qmai/k", "k").await.is_err());
        assert!(target
            .put_via_contents("demo/rev-1/k", b"hi")
            .await
            .is_err());
        assert!(target
            .put_via_git_data("demo/rev-1/big", b"hi")
            .await
            .is_err());
        assert!(target.get_blob("deadbeef").await.is_err());
        assert!(target
            .verify_manifest_write_back("demo/rev-1/manifest.json", b"{}")
            .await
            .is_err());
        assert!(target.list("").await.is_err());
        assert!(root.list("").await.is_err());
        assert!(target.get("demo/rev-1/blocks/abcd").await.is_err());
        assert!(target.put("demo/rev-1/blocks/small", b"hi").await.is_err());
        let oversized = vec![0u8; CONTENTS_API_MAX_BYTES + 1];
        assert!(target
            .put("demo/rev-1/blocks/large", &oversized)
            .await
            .is_err());

        // github_test degraded path (credential_available = false) writes journal.
        let degraded = github_test(&tmp.path, &cfg, &cred, false)
            .await
            .expect("degraded result");
        assert!(!degraded.ok);
        assert!(!degraded.reachable);
        assert!(!degraded.credential_available);
        assert_eq!(degraded.endpoint, GITHUB_ENDPOINT);
        assert_eq!(degraded.root, "backups/qmai");
        assert!(!degraded.message.is_empty());
        let journal = fs::read_to_string(tmp.path.join(SYNC_JOURNAL_FILE)).expect("journal");
        assert!(journal.contains("credential_degraded"), "{journal}");

        // github_test degraded path with unwriteable file root returns Err.
        let file_root = tmp.path.join("file-root");
        fs::write(&file_root, b"x").expect("write");
        assert!(github_test(&file_root, &cfg, &cred, false).await.is_err());

        // github_test invalid config returns Err; valid config with absent token returns ok=false.
        assert!(github_test(&tmp.path, &cfg, "nb:webdav:bad", true)
            .await
            .is_err());
        let missing_tok = github_test(&tmp.path, &cfg, &cred, true)
            .await
            .expect("missing token maps to SyncTestResult");
        assert!(!missing_tok.ok);
        assert!(!missing_tok.reachable);
        assert!(missing_tok.credential_available);
        assert!(!missing_tok.message.is_empty());
    }

    #[test]
    fn def_w2_011_classify_contents_404_probe_distinguishes_missing_subdir_from_repo_branch_errors()
    {
        assert!(classify_contents_404_probe(200, 200, "{}", "{}", "main").is_ok());

        let repo_404 =
            classify_contents_404_probe(404, 200, r#"{"message":"Not Found"}"#, "{}", "main")
                .expect_err("missing or unauthorized private repo must fail");
        assert!(repo_404.contains("status=404"), "{repo_404}");

        let auth_401 =
            classify_contents_404_probe(401, 200, r#"{"message":"Bad credentials"}"#, "{}", "main")
                .expect_err("unauthorized repo must fail");
        assert!(auth_401.contains("status=401"), "{auth_401}");

        let branch_404 = classify_contents_404_probe(
            200,
            404,
            "{}",
            r#"{"message":"Branch not found"}"#,
            "nonexistent-branch",
        )
        .expect_err("missing branch must fail");
        assert!(branch_404.contains("nonexistent-branch"), "{branch_404}");
        assert!(branch_404.contains("status=404"), "{branch_404}");
    }

    #[tokio::test]
    async fn def_w2_011_github_list_verifies_repo_and_branch_before_treating_404_as_empty() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};

        async fn spawn_mock_github(
            repo_status: u16,
            branch_status: u16,
        ) -> (String, tokio::task::JoinHandle<()>) {
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
                .await
                .expect("bind loopback");
            let addr = listener.local_addr().expect("local addr");
            let handle = tokio::spawn(async move {
                for _ in 0..4 {
                    let Ok((mut stream, _)) = listener.accept().await else {
                        break;
                    };
                    let mut buf = [0u8; 4096];
                    let n = stream.read(&mut buf).await.unwrap_or(0);
                    let req = String::from_utf8_lossy(&buf[..n]);
                    let path = req
                        .lines()
                        .next()
                        .and_then(|line| line.split_whitespace().nth(1))
                        .unwrap_or("");
                    let (code, body) = if path.contains("/contents") {
                        (404, r#"{"message":"Not Found"}"#)
                    } else if path.contains("/branches/") {
                        (
                            branch_status,
                            if branch_status == 200 {
                                r#"{"name":"main"}"#
                            } else {
                                r#"{"message":"Branch not found"}"#
                            },
                        )
                    } else {
                        (
                            repo_status,
                            if repo_status == 200 {
                                r#"{"full_name":"niko-owner/novel_repo.v1"}"#
                            } else {
                                r#"{"message":"Not Found"}"#
                            },
                        )
                    };
                    let resp = format!(
                        "HTTP/1.1 {code} OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                        body.len()
                    );
                    let _ = stream.write_all(resp.as_bytes()).await;
                }
            });
            (format!("http://{addr}/repos"), handle)
        }

        let cfg = sample_config();
        let cred = absent_credential_ref();

        // 1) 仓库 404（不存在或私有仓 PAT 缺权限）→ 明确 Err
        let (base_repo_404, h1) = spawn_mock_github(404, 200).await;
        let t1 = GitHubTarget::new(&cfg, &cred)
            .unwrap()
            .with_test_endpoint(base_repo_404, "ghp_test_token");
        let err_repo = t1
            .list("")
            .await
            .expect_err("repo 404 must not return Ok([])");
        assert!(err_repo.contains("status=404"), "{err_repo}");
        h1.abort();

        // 2) 仓库 200 但分支 404 → 明确 Err
        let (base_branch_404, h2) = spawn_mock_github(200, 404).await;
        let t2 = GitHubTarget::new(&cfg, &cred)
            .unwrap()
            .with_test_endpoint(base_branch_404, "ghp_test_token");
        let err_branch = t2
            .list("")
            .await
            .expect_err("branch 404 must not return Ok([])");
        assert!(err_branch.contains("status=404"), "{err_branch}");
        h2.abort();

        // 3) 仓库 200 + 分支 200 + 目标子目录 404 → Ok(vec![])
        let (base_ok, h3) = spawn_mock_github(200, 200).await;
        let t3 = GitHubTarget::new(&cfg, &cred)
            .unwrap()
            .with_test_endpoint(base_ok, "ghp_test_token");
        let listed = t3
            .list("")
            .await
            .expect("reachable repo+branch with missing subdir should return empty");
        assert!(listed.is_empty());
        h3.abort();
    }
}
