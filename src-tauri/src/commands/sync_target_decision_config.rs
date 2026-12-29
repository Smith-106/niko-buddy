// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

//! sync-target 传输配置校验、路径安全守卫与同步状态/结果 DTO——自 `sync_target_decision.rs` 剥离（M9 收敛拆分）。

use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};
use std::path::Path;

use serde::{Deserialize, Serialize};

use crate::canon::write_authority::{may_write, WriteDecision, WriteSource};
use crate::commands::secret_store::require_webdav_credential_ref;
use crate::commands::web_fetch::is_blocked_ip;

use super::sync_target::REMOTE_REVISION_PREFIX;

/// 远端对象键中**禁止**出现的路径段（远端不得镜像本地真值面）。
const FORBIDDEN_REMOTE_SEGMENTS: [&str; 4] = ["qm", "canon", "status.json", ".novel"];

// ── 配置 ───────────────────────────────────────────────────────────────────

/// 传输配置：**只有**四个字段，且不含任何密钥明文。
///
/// `deny_unknown_fields` 是结构层护栏：试图把口令塞进配置的包会被直接拒绝解析，
/// 而不是被静默忽略。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SyncConfig {
    /// WebDAV 端点（http/https）。
    pub endpoint: String,
    /// 目标根前缀（相对形态；不得含 `..`）。
    pub root: String,
    /// 凭据引用（`nb:<domain>:<account>`）；**不是**凭据本体。
    pub credential_ref: String,
    /// 是否启用。
    pub enabled: bool,
}

/// 脱敏同步相关 URL：隐藏 userinfo 凭据（复用 `proxy::redact_url`）、剥离 query/fragment，
/// 并将控制字符替换为空格，确保错误消息绝不回显原始 query 或凭据。
pub(crate) fn redact_sync_url(raw: &str) -> String {
    let without_query = raw.split(['?', '#']).next().unwrap_or(raw);
    let redacted = crate::proxy::redact_url(without_query);
    let sanitized: String = redacted
        .chars()
        .map(|c| if c.is_control() { ' ' } else { c })
        .collect();
    if without_query.len() < raw.len() {
        format!("{sanitized}?***")
    } else {
        sanitized
    }
}

fn is_blocked_webdav_hostname(host: &str) -> bool {
    let normalized = host.trim().trim_end_matches('.').to_ascii_lowercase();
    normalized == "localhost"
        || normalized.ends_with(".localhost")
        || normalized.ends_with(".local")
        || normalized.ends_with(".internal")
}

/// 校验 WebDAV 远端端点 URL（AUD-S02 SSRF 门禁）：
/// 仅接受公网 `https://` URL，拒绝空白/控制字符、内嵌凭据、本机/内网/云元数据/保留 IP 与本地保留域名。
pub(crate) fn validate_webdav_endpoint_url(endpoint: &str) -> Result<reqwest::Url, String> {
    if endpoint.is_empty() {
        return Err("[sync_target] endpoint must not be empty".to_string());
    }
    if endpoint
        .chars()
        .any(|c| c.is_control() || c.is_whitespace())
    {
        return Err(format!(
            "[sync_target] endpoint must not contain whitespace or control characters: {}",
            redact_sync_url(endpoint)
        ));
    }
    let Some((scheme, after_scheme)) = endpoint.split_once("://") else {
        return Err(format!(
            "[sync_target] endpoint must use https://: {}",
            redact_sync_url(endpoint)
        ));
    };
    let authority = after_scheme
        .split(['/', '?', '#'])
        .next()
        .unwrap_or_default();
    if authority.contains('@') {
        return Err(format!(
            "[sync_target] endpoint must not embed userinfo credentials: {}",
            redact_sync_url(endpoint)
        ));
    }
    if !scheme.eq_ignore_ascii_case("https") {
        return Err(format!(
            "[sync_target] endpoint must use https://: {}",
            redact_sync_url(endpoint)
        ));
    }
    if authority.is_empty() {
        return Err(format!(
            "[sync_target] endpoint must have a non-empty host: {}",
            redact_sync_url(endpoint)
        ));
    }
    let parsed = reqwest::Url::parse(endpoint).map_err(|_| {
        format!(
            "[sync_target] endpoint is not a valid https:// URL: {}",
            redact_sync_url(endpoint)
        )
    })?;
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err(format!(
            "[sync_target] endpoint must not embed userinfo credentials: {}",
            redact_sync_url(endpoint)
        ));
    }
    let Some(raw_host) = parsed.host_str().map(str::trim).filter(|h| !h.is_empty()) else {
        return Err(format!(
            "[sync_target] endpoint must have a non-empty host: {}",
            redact_sync_url(endpoint)
        ));
    };
    let host_trimmed = raw_host.trim_end_matches('.');
    if host_trimmed.is_empty() || is_blocked_webdav_hostname(host_trimmed) {
        return Err(format!(
            "[sync_target] endpoint host is blocked (loopback/local/internal not permitted): {}",
            redact_sync_url(endpoint)
        ));
    }
    validate_webdav_host_ip(host_trimmed, endpoint)?;
    Ok(parsed)
}

fn validate_webdav_host_ip(host_trimmed: &str, endpoint: &str) -> Result<(), String> {
    if let Ok(v4) = host_trimmed.parse::<Ipv4Addr>() {
        if is_blocked_ip(IpAddr::V4(v4)) {
            return Err(format!(
                "[sync_target] endpoint IP is blocked (private/loopback/metadata/reserved not permitted): {}",
                redact_sync_url(endpoint)
            ));
        }
    } else if let Some(inner) = host_trimmed
        .strip_prefix('[')
        .and_then(|s| s.strip_suffix(']'))
    {
        let without_zone = inner.split('%').next().unwrap_or(inner);
        let v6 = without_zone.parse::<Ipv6Addr>().map_err(|_| {
            format!(
                "[sync_target] endpoint has malformed IPv6 host: {}",
                redact_sync_url(endpoint)
            )
        })?;
        if is_blocked_ip(IpAddr::V6(v6)) {
            return Err(format!(
                "[sync_target] endpoint IP is blocked (private/loopback/metadata/reserved not permitted): {}",
                redact_sync_url(endpoint)
            ));
        }
    } else if let Ok(v6) = host_trimmed.parse::<Ipv6Addr>() {
        if is_blocked_ip(IpAddr::V6(v6)) {
            return Err(format!(
                "[sync_target] endpoint IP is blocked (private/loopback/metadata/reserved not permitted): {}",
                redact_sync_url(endpoint)
            ));
        }
    }
    Ok(())
}

/// 校验同步路径前缀（允许空串；非空时拒绝 `\`、`:`、控制字符、前导 `/` 及任意非法段）。
pub(crate) fn validate_relative_posix_prefix(raw: &str, field_name: &str) -> Result<(), String> {
    if raw.is_empty() {
        return Ok(());
    }
    if raw.starts_with('/')
        || raw.contains('\\')
        || raw.contains(':')
        || raw.chars().any(|c| c == '\0' || c.is_control())
    {
        return Err(format!(
            "[sync_target] {field_name} must be a relative POSIX path without '\\', ':' or control chars"
        ));
    }
    for segment in raw.split('/') {
        crate::agent_gate_policy::validate_safe_single_segment(segment, field_name)
            .map_err(|e| format!("[sync_target] invalid {field_name}: {e}"))?;
    }
    Ok(())
}

/// 配置校验（纯函数）。
pub fn validate_config(config: &SyncConfig) -> Result<(), String> {
    validate_webdav_endpoint_url(&config.endpoint)?;
    validate_relative_posix_prefix(&config.root, "root")?;

    require_webdav_credential_ref(&config.credential_ref)
        .map_err(|e| format!("[sync_target] invalid credential_ref: {e}"))?;
    // 拒绝把疑似明文口令写进凭据引用字段。
    for suspicious in ["password", "passwd", "token", "secret", "apikey", "api_key"] {
        if config
            .credential_ref
            .to_ascii_lowercase()
            .contains(suspicious)
        {
            return Err(format!(
                "[sync_target] credential_ref must be a reference, not key material (found '{suspicious}')"
            ));
        }
    }
    Ok(())
}

/// 配置 JSON 的无明文断言（供测试与启动自检复用）。
///
/// 除四个白名单键之外出现任何键即判失败；键名命中口令家族关键字亦判失败。
pub fn assert_no_secret_plaintext(raw_json: &str) -> Result<(), String> {
    let parsed: serde_json::Value = serde_json::from_str(raw_json)
        .map_err(|e| format!("[sync_target] config is not valid JSON: {e}"))?;
    let object = parsed
        .as_object()
        .ok_or_else(|| "[sync_target] config must be a JSON object".to_string())?;
    let allowed = ["endpoint", "root", "credential_ref", "enabled"];
    for key in object.keys() {
        if !allowed.contains(&key.as_str()) {
            return Err(format!(
                "[sync_target] config key '{key}' is not allowed (only endpoint/root/credential_ref/enabled)"
            ));
        }
        let lowered = key.to_ascii_lowercase();
        for suspicious in ["password", "passwd", "token", "secret", "key"] {
            if lowered.contains(suspicious) {
                return Err(format!(
                    "[sync_target] config key '{key}' looks like key material storage"
                ));
            }
        }
    }
    Ok(())
}

// ── 远端键与本地落点守卫 ───────────────────────────────────────────────────

/// 远端对象键守卫：不得为绝对路径、不得含 `..`、不得镜像本地真值面。
pub fn assert_remote_key_allowed(key: &str) -> Result<(), String> {
    if key.is_empty() {
        return Err("[sync_target] remote key must not be empty".to_string());
    }
    if key.starts_with('/')
        || key.contains('\\')
        || key.contains(':')
        || key.chars().any(|c| c == '\0' || c.is_control())
    {
        return Err(format!(
            "[sync_target] remote key must be a relative POSIX path without '\\', ':' or control chars: {key}"
        ));
    }
    for segment in key.split('/') {
        if segment == ".." || segment.is_empty() {
            return Err(format!("[sync_target] malformed remote key: {key}"));
        }
        let lowered = segment.to_ascii_lowercase();
        if FORBIDDEN_REMOTE_SEGMENTS.contains(&lowered.as_str()) {
            return Err(format!(
                "[sync_target] remote key must never mirror a local truth surface: {key}"
            ));
        }
    }
    Ok(())
}

/// 本地落点守卫：经 TASK-002 的写入权威判定（`SyncPull` 来源），**只接受 `Allow`**。
///
/// 严于矩阵：矩阵给 `QM/`、`canon` 的是 `RequireGate`，但远端副本永非真值，
/// 连过门的资格都没有 → 一并拒绝。
pub fn assert_local_target_allowed(target: &Path) -> Result<(), String> {
    match may_write(WriteSource::SyncPull, target) {
        WriteDecision::Allow => Ok(()),
        other => Err(format!(
            "[sync_target] write_authority={} for {} (a remote copy is never truth)",
            other.as_str(),
            target.display()
        )),
    }
}

// ── 远端布局 ───────────────────────────────────────────────────────────────

/// 远端版本目录：`<manifest_id>/rev-<n>`。
pub fn remote_revision_dir(manifest_id: &str, revision: u64) -> String {
    format!("{manifest_id}/{REMOTE_REVISION_PREFIX}{revision}")
}

/// 从远端对象键中解析 `rev-<n>`（无则 None）。
pub fn parse_remote_revision(key: &str) -> Option<u64> {
    key.split('/')
        .find_map(|segment| segment.strip_prefix(REMOTE_REVISION_PREFIX))
        .and_then(|digits| digits.parse::<u64>().ok())
}

// ── 结果类型 ───────────────────────────────────────────────────────────────

/// 连接测试结果。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SyncTestResult {
    pub ok: bool,
    pub endpoint: String,
    pub root: String,
    pub credential_available: bool,
    pub reachable: bool,
    pub object_count: usize,
    pub message: String,
}

/// 传输状态。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SyncStatus {
    pub configured: bool,
    pub enabled: bool,
    pub endpoint: String,
    pub root: String,
    pub credential_ref: String,
    pub credential_available: bool,
    pub journal_entries: usize,
    pub last_direction: Option<String>,
    pub last_manifest_id: Option<String>,
    pub last_revision: Option<u64>,
}

/// 推送结果。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SyncPushResult {
    pub manifest_id: String,
    pub revision: u64,
    pub content_hash: String,
    pub block_count: usize,
    pub total_bytes: u64,
    pub remote_prefix: String,
    /// 内容指纹与本地水位一致 → **未产生新版本**（没传任何块、没写 journal）。
    ///
    /// `revision` / `remote_prefix` 此时指向已存在的那个版本；`total_bytes = 0`。
    /// 老后端不返回该字段 → `#[serde(default)]` 视为 false（不会把“不知道”当成“没变”）。
    #[serde(default)]
    pub unchanged: bool,
}

/// 拉取结果。
///
/// `decision` 值域：
///   - `apply`：快照入库（首次拉取该版本）
///   - `unchanged`：远端版本与本地一致且该版本的快照已存在 → 不下载块、不重写快照
///   - `refuse_stale`：远端更旧，本地新态被保留（journal direction = `refused`）
///   - `keep_both`：同版本异内容，两份都保留（journal direction = `conflict`）
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SyncPullResult {
    pub manifest_id: String,
    pub remote_revision: u64,
    pub decision: String,
    pub snapshot_dir: Option<String>,
    pub conflict_path: Option<String>,
    pub message: String,
}

/// 冲突副本描述（默认裁决：保留两者）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SyncConflict {
    pub name: String,
    pub path: String,
    pub size: u64,
    /// 默认裁决恒为 `keep_both`（MUST NOT 静默覆盖）。
    pub default_resolution: String,
}

#[cfg(test)]
#[path = "sync_target_decision_config_w3b_tests.rs"]
mod w3b_tests;

#[cfg(test)]
#[path = "sync_target_decision_config_w3c5_tests.rs"]
mod w3c5_tests;
