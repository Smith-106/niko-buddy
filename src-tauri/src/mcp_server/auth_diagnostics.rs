// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

//! 本地 MCP 401/403/429 拒登与异常请求脱敏诊断数据结构。
//!
//! 安全不变量：
//! - 仅保留最近 20 条脱敏记录；
//! - `token_fingerprint` 仅存 8 位 SHA-256 前缀或 `"-"`，绝不包含明文 Bearer Token；
//! - `user_agent` 已做控制字符清洗与长度截断。

use serde::{Deserialize, Serialize};

/// 内存中保留的最近拒登/异常请求诊断事件上限。
pub const MAX_AUTH_DIAGNOSTIC_EVENTS: usize = 20;

/// 单条脱敏拒登/异常请求诊断记录。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct McpAuthDiagnosticEvent {
    pub timestamp: String,
    pub status: u16,
    pub outcome: String,
    pub bucket: String,
    pub token_fingerprint: String,
    pub user_agent: String,
    pub retry_after_secs: u64,
}

/// 供外部控制 UI 展示的诊断快照。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct McpAuthDiagnosticsSnapshot {
    pub active_backoff_buckets: usize,
    pub max_retry_after_secs: u64,
    #[serde(default)]
    pub active_session_count: usize,
    #[serde(default)]
    pub last_rejected_reason: Option<String>,
    pub events: Vec<McpAuthDiagnosticEvent>,
}

/// 一键清空退避桶的返回结果。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct McpClearBackoffResult {
    pub cleared_buckets: usize,
    pub cleared_events: usize,
}

/// 生成 RFC 3339 UTC 时间戳（精确到秒）。
pub(super) fn now_rfc3339() -> String {
    chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Secs, true)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn diagnostics_dtos_serialize_camel_case_without_secrets() {
        let ev = McpAuthDiagnosticEvent {
            timestamp: now_rfc3339(),
            status: 429,
            outcome: "auth_backoff".into(),
            bucket: "ext:global".into(),
            token_fingerprint: "abcd1234".into(),
            user_agent: "antigravity-client/1.6.1".into(),
            retry_after_secs: 16,
        };
        let snap = McpAuthDiagnosticsSnapshot {
            active_backoff_buckets: 1,
            max_retry_after_secs: 16,
            active_session_count: 2,
            last_rejected_reason: Some("429 auth_backoff".into()),
            events: vec![ev],
        };
        let val = serde_json::to_value(&snap).expect("serialize snapshot");
        assert_eq!(val["activeBackoffBuckets"], 1);
        assert_eq!(val["maxRetryAfterSecs"], 16);
        assert_eq!(val["activeSessionCount"], 2);
        assert_eq!(val["lastRejectedReason"], "429 auth_backoff");
        assert_eq!(val["events"][0]["tokenFingerprint"], "abcd1234");
        assert_eq!(val["events"][0]["retryAfterSecs"], 16);

        let cleared = McpClearBackoffResult {
            cleared_buckets: 1,
            cleared_events: 1,
        };
        let cval = serde_json::to_value(&cleared).expect("serialize cleared");
        assert_eq!(cval["clearedBuckets"], 1);
        assert_eq!(cval["clearedEvents"], 1);
    }
}
