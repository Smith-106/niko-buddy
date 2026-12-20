//! 远程 MCP SSE 流式解析与旧版 HTTP+SSE endpoint 发现。
//!
//! 职责边界：
//! * Streamable HTTP (`2025-06-18`) 下 POST 响应可能为 `text/event-stream`，需按 SSE 帧解析并严格匹配 `expected_id`。
//! * 当 `expected_id` 存在但流在未匹配前闭合时，**禁止**回退到首条 notification / 其它 id 事件（避免 JSON-RPC 错配）。
//! * 旧版 HTTP+SSE (`2024-11-05`) 回落仅允许从 `event: endpoint` 解析**同源**且通过 SSRF 门禁的消息端点。

use std::collections::{HashMap, VecDeque};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;

use serde::de::{self, Deserializer, IgnoredAny, MapAccess, Visitor};
use serde::{Deserialize, Serialize};
use tauri::Emitter;

use crate::mcp_remote::McpError;

pub const MCP_REMOTE_NOTIFICATION_EVENT: &str = "mcp:remote-notification";

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct McpRemoteNotificationPayload {
    pub server_id: String,
    pub line: String,
}

static REMOTE_NOTIFICATION_APP: OnceLock<Mutex<Option<tauri::AppHandle>>> = OnceLock::new();

#[cfg(test)]
type NotificationTestSink = Arc<Mutex<Vec<(String, String)>>>;

#[cfg(test)]
static REMOTE_NOTIFICATION_TEST_SINK: OnceLock<Mutex<Option<NotificationTestSink>>> =
    OnceLock::new();

pub(crate) fn set_remote_notification_app_handle(app: tauri::AppHandle) {
    let cell = REMOTE_NOTIFICATION_APP.get_or_init(|| Mutex::new(None));
    let mut guard = cell.lock().unwrap_or_else(|e| e.into_inner());
    *guard = Some(app);
}

#[cfg(test)]
pub(crate) fn install_remote_notification_test_sink(sink: Option<NotificationTestSink>) {
    let cell = REMOTE_NOTIFICATION_TEST_SINK.get_or_init(|| Mutex::new(None));
    let mut guard = cell.lock().unwrap_or_else(|e| e.into_inner());
    *guard = sink;
}

pub(crate) fn is_jsonrpc_notification_or_server_message(payload: &str) -> bool {
    let trimmed = payload.trim();
    if trimmed.is_empty() {
        return false;
    }
    if trimmed.starts_with('[') {
        if let Ok(serde_json::Value::Array(items)) =
            serde_json::from_str::<serde_json::Value>(trimmed)
        {
            return items.iter().any(|item| {
                item.as_object().is_some_and(|obj| {
                    obj.get("method").and_then(|m| m.as_str()).is_some()
                        && !obj.contains_key("result")
                        && !obj.contains_key("error")
                })
            });
        }
        return false;
    }
    serde_json::from_str::<MinimalJsonRpcId>(trimmed)
        .map(|parsed| parsed.has_method && !parsed.has_result && !parsed.has_error)
        .unwrap_or(false)
}

pub(crate) fn emit_remote_notification(server_id: &str, payload: &str) {
    let trimmed_server = server_id.trim();
    let trimmed_payload = payload.trim();
    if trimmed_server.is_empty() || trimmed_payload.is_empty() {
        return;
    }
    #[cfg(test)]
    {
        if let Some(cell) = REMOTE_NOTIFICATION_TEST_SINK.get() {
            let guard = cell.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(ref sink) = *guard {
                let mut log = sink.lock().unwrap_or_else(|e| e.into_inner());
                log.push((trimmed_server.to_string(), trimmed_payload.to_string()));
            }
        }
    }
    if let Some(cell) = REMOTE_NOTIFICATION_APP.get() {
        let app_opt = cell.lock().unwrap_or_else(|e| e.into_inner()).clone();
        if let Some(app) = app_opt {
            let _ = app.emit(
                MCP_REMOTE_NOTIFICATION_EVENT,
                McpRemoteNotificationPayload {
                    server_id: trimmed_server.to_string(),
                    line: trimmed_payload.to_string(),
                },
            );
        }
    }
}

#[cfg(test)]
const MAX_LEGACY_DISCOVERY_BYTES: usize = 64 * 1024;
const LEGACY_DISCOVERY_TIMEOUT_MS: u64 = 5_000;
const MAX_LEGACY_QUEUE_LEN: usize = 256;

static NEXT_LEGACY_WAITER_TOKEN: AtomicU64 = AtomicU64::new(1);

enum MinimalIdKey {
    Id,
    Method,
    Result,
    Error,
    Other,
}

impl<'de> Deserialize<'de> for MinimalIdKey {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct V;
        impl<'de> Visitor<'de> for V {
            type Value = MinimalIdKey;
            fn expecting(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
                f.write_str("JSON-RPC field key")
            }
            fn visit_str<E: de::Error>(self, v: &str) -> Result<Self::Value, E> {
                Ok(match v {
                    "id" => MinimalIdKey::Id,
                    "method" => MinimalIdKey::Method,
                    "result" => MinimalIdKey::Result,
                    "error" => MinimalIdKey::Error,
                    _ => MinimalIdKey::Other,
                })
            }
        }
        deserializer.deserialize_identifier(V)
    }
}

struct MinimalJsonRpcId {
    id: Option<serde_json::Value>,
    has_method: bool,
    has_result: bool,
    has_error: bool,
}

impl MinimalJsonRpcId {
    fn response_id(self) -> Option<serde_json::Value> {
        if !self.has_method && (self.has_result || self.has_error) {
            self.id
        } else {
            None
        }
    }
}

impl<'de> Deserialize<'de> for MinimalJsonRpcId {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct V;
        impl<'de> Visitor<'de> for V {
            type Value = MinimalJsonRpcId;
            fn expecting(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
                f.write_str("JSON-RPC object")
            }
            fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
                let mut id = None;
                let mut has_method = false;
                let mut has_result = false;
                let mut has_error = false;
                while let Some(key) = map.next_key::<MinimalIdKey>()? {
                    match key {
                        MinimalIdKey::Id => {
                            let val = map.next_value::<serde_json::Value>()?;
                            if !val.is_null() {
                                id = Some(val);
                            }
                        }
                        MinimalIdKey::Method => {
                            let _ = map.next_value::<IgnoredAny>()?;
                            has_method = true;
                        }
                        MinimalIdKey::Result => {
                            let _ = map.next_value::<IgnoredAny>()?;
                            has_result = true;
                        }
                        MinimalIdKey::Error => {
                            let _ = map.next_value::<IgnoredAny>()?;
                            has_error = true;
                        }
                        MinimalIdKey::Other => {
                            let _ = map.next_value::<IgnoredAny>()?;
                        }
                    }
                }
                Ok(MinimalJsonRpcId {
                    id,
                    has_method,
                    has_result,
                    has_error,
                })
            }
        }
        deserializer.deserialize_map(V)
    }
}

pub(crate) fn extract_jsonrpc_id(body: &str) -> Option<serde_json::Value> {
    serde_json::from_str::<MinimalJsonRpcId>(body)
        .ok()
        .and_then(MinimalJsonRpcId::response_id)
}

fn jsonrpc_id_key(id: &serde_json::Value) -> Option<String> {
    match id {
        serde_json::Value::Null => None,
        serde_json::Value::String(s) => Some(format!("s:{s}")),
        serde_json::Value::Number(n) => Some(format!("n:{n}")),
        serde_json::Value::Bool(b) => Some(format!("b:{b}")),
        other => serde_json::to_string(other).ok().map(|s| format!("j:{s}")),
    }
}

enum MinimalRespKey {
    Result,
    Other,
}

impl<'de> Deserialize<'de> for MinimalRespKey {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct V;
        impl<'de> Visitor<'de> for V {
            type Value = MinimalRespKey;
            fn expecting(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
                f.write_str("JSON-RPC response key")
            }
            fn visit_str<E: de::Error>(self, v: &str) -> Result<Self::Value, E> {
                Ok(if v == "result" {
                    MinimalRespKey::Result
                } else {
                    MinimalRespKey::Other
                })
            }
        }
        deserializer.deserialize_identifier(V)
    }
}

enum MinimalResultKey {
    ProtocolVersion,
    Other,
}

impl<'de> Deserialize<'de> for MinimalResultKey {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct V;
        impl<'de> Visitor<'de> for V {
            type Value = MinimalResultKey;
            fn expecting(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
                f.write_str("JSON-RPC result key")
            }
            fn visit_str<E: de::Error>(self, v: &str) -> Result<Self::Value, E> {
                Ok(if v == "protocolVersion" {
                    MinimalResultKey::ProtocolVersion
                } else {
                    MinimalResultKey::Other
                })
            }
        }
        deserializer.deserialize_identifier(V)
    }
}

struct MaybeProtocolStr(Option<String>);

impl<'de> Deserialize<'de> for MaybeProtocolStr {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct V;
        impl<'de> Visitor<'de> for V {
            type Value = MaybeProtocolStr;
            fn expecting(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
                f.write_str("any JSON value")
            }
            fn visit_str<E: de::Error>(self, v: &str) -> Result<Self::Value, E> {
                Ok(MaybeProtocolStr(Some(v.to_string())))
            }
            fn visit_string<E: de::Error>(self, v: String) -> Result<Self::Value, E> {
                Ok(MaybeProtocolStr(Some(v)))
            }
            fn visit_bool<E: de::Error>(self, _: bool) -> Result<Self::Value, E> {
                Ok(MaybeProtocolStr(None))
            }
            fn visit_i64<E: de::Error>(self, _: i64) -> Result<Self::Value, E> {
                Ok(MaybeProtocolStr(None))
            }
            fn visit_u64<E: de::Error>(self, _: u64) -> Result<Self::Value, E> {
                Ok(MaybeProtocolStr(None))
            }
            fn visit_f64<E: de::Error>(self, _: f64) -> Result<Self::Value, E> {
                Ok(MaybeProtocolStr(None))
            }
            fn visit_unit<E: de::Error>(self) -> Result<Self::Value, E> {
                Ok(MaybeProtocolStr(None))
            }
            fn visit_none<E: de::Error>(self) -> Result<Self::Value, E> {
                Ok(MaybeProtocolStr(None))
            }
            fn visit_seq<A: de::SeqAccess<'de>>(self, mut seq: A) -> Result<Self::Value, A::Error> {
                while seq.next_element::<IgnoredAny>()?.is_some() {}
                Ok(MaybeProtocolStr(None))
            }
            fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
                while map.next_entry::<IgnoredAny, IgnoredAny>()?.is_some() {}
                Ok(MaybeProtocolStr(None))
            }
        }
        deserializer.deserialize_any(V)
    }
}

struct MinimalInitResult(Option<String>);

impl<'de> Deserialize<'de> for MinimalInitResult {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct V;
        impl<'de> Visitor<'de> for V {
            type Value = MinimalInitResult;
            fn expecting(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
                f.write_str("JSON-RPC result value")
            }
            fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
                let mut version = None;
                while let Some(key) = map.next_key::<MinimalResultKey>()? {
                    match key {
                        MinimalResultKey::ProtocolVersion => {
                            version = map.next_value::<MaybeProtocolStr>()?.0;
                        }
                        MinimalResultKey::Other => {
                            let _ = map.next_value::<IgnoredAny>()?;
                        }
                    }
                }
                Ok(MinimalInitResult(version))
            }
            fn visit_bool<E: de::Error>(self, _: bool) -> Result<Self::Value, E> {
                Ok(MinimalInitResult(None))
            }
            fn visit_i64<E: de::Error>(self, _: i64) -> Result<Self::Value, E> {
                Ok(MinimalInitResult(None))
            }
            fn visit_u64<E: de::Error>(self, _: u64) -> Result<Self::Value, E> {
                Ok(MinimalInitResult(None))
            }
            fn visit_f64<E: de::Error>(self, _: f64) -> Result<Self::Value, E> {
                Ok(MinimalInitResult(None))
            }
            fn visit_str<E: de::Error>(self, _: &str) -> Result<Self::Value, E> {
                Ok(MinimalInitResult(None))
            }
            fn visit_unit<E: de::Error>(self) -> Result<Self::Value, E> {
                Ok(MinimalInitResult(None))
            }
            fn visit_none<E: de::Error>(self) -> Result<Self::Value, E> {
                Ok(MinimalInitResult(None))
            }
            fn visit_seq<A: de::SeqAccess<'de>>(self, mut seq: A) -> Result<Self::Value, A::Error> {
                while seq.next_element::<IgnoredAny>()?.is_some() {}
                Ok(MinimalInitResult(None))
            }
        }
        deserializer.deserialize_any(V)
    }
}

struct MinimalNegotiatedVersion(Option<String>);

impl<'de> Deserialize<'de> for MinimalNegotiatedVersion {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct V;
        impl<'de> Visitor<'de> for V {
            type Value = MinimalNegotiatedVersion;
            fn expecting(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
                f.write_str("JSON-RPC response object")
            }
            fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
                let mut version = None;
                while let Some(key) = map.next_key::<MinimalRespKey>()? {
                    match key {
                        MinimalRespKey::Result => {
                            version = map.next_value::<MinimalInitResult>()?.0;
                        }
                        MinimalRespKey::Other => {
                            let _ = map.next_value::<IgnoredAny>()?;
                        }
                    }
                }
                Ok(MinimalNegotiatedVersion(version))
            }
        }
        deserializer.deserialize_map(V)
    }
}

pub(crate) fn extract_negotiated_protocol_version(body: &str) -> Option<String> {
    serde_json::from_str::<MinimalNegotiatedVersion>(body)
        .ok()
        .and_then(|parsed| parsed.0)
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty() && s.len() <= 64 && s.bytes().all(|b| (0x21..=0x7e).contains(&b)))
}

fn sse_payload_matches_id(payload: &str, expected_id: &serde_json::Value) -> bool {
    extract_jsonrpc_id(payload).is_some_and(|actual| actual == *expected_id)
}

pub(crate) struct SseStreamParser {
    expected_id: Option<serde_json::Value>,
    expected_event_type: Option<String>,
    server_id: Option<String>,
    pending_line_bytes: Vec<u8>,
    event_type: Option<String>,
    event_data_lines: Vec<String>,
    first_data: Option<String>,
    total_bytes: usize,
    max_bytes: usize,
}

impl SseStreamParser {
    #[cfg(test)]
    pub(crate) fn new(expected_id: Option<serde_json::Value>, max_bytes: usize) -> Self {
        Self::new_with_server(expected_id, max_bytes, None)
    }

    pub(crate) fn new_with_server(
        expected_id: Option<serde_json::Value>,
        max_bytes: usize,
        server_id: Option<&str>,
    ) -> Self {
        Self {
            expected_id,
            expected_event_type: None,
            server_id: server_id
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string),
            pending_line_bytes: Vec::new(),
            event_type: None,
            event_data_lines: Vec::new(),
            first_data: None,
            total_bytes: 0,
            max_bytes,
        }
    }

    #[cfg(test)]
    pub(crate) fn for_event(event_type: &str, max_bytes: usize) -> Self {
        let normalized = event_type.trim().to_ascii_lowercase();
        Self {
            expected_id: None,
            expected_event_type: if normalized.is_empty() {
                None
            } else {
                Some(normalized)
            },
            server_id: None,
            pending_line_bytes: Vec::new(),
            event_type: None,
            event_data_lines: Vec::new(),
            first_data: None,
            total_bytes: 0,
            max_bytes,
        }
    }

    pub(crate) fn feed_chunk(
        &mut self,
        chunk: &[u8],
    ) -> Result<Option<(Option<String>, String)>, McpError> {
        if self.total_bytes.saturating_add(chunk.len()) > self.max_bytes {
            return Err(McpError::Transport(format!(
                "response exceeds {} bytes",
                self.max_bytes
            )));
        }
        self.total_bytes = self.total_bytes.saturating_add(chunk.len());
        let mut rest = chunk;
        while let Some(nl_pos) = rest.iter().position(|&b| b == b'\n') {
            self.pending_line_bytes.extend_from_slice(&rest[..nl_pos]);
            rest = &rest[nl_pos + 1..];
            let mut line_bytes = std::mem::take(&mut self.pending_line_bytes);
            if line_bytes.last() == Some(&b'\r') {
                line_bytes.pop();
            }
            let line = String::from_utf8(line_bytes)
                .map_err(|e| McpError::Transport(format!("response is not utf-8: {e}")))?;
            if let Some(matched) = self.process_line(&line) {
                return Ok(Some(matched));
            }
        }
        if !rest.is_empty() {
            self.pending_line_bytes.extend_from_slice(rest);
        }
        Ok(None)
    }

    fn process_line(&mut self, line: &str) -> Option<(Option<String>, String)> {
        if let Some((ev_type, payload)) =
            consume_sse_line(&mut self.event_type, &mut self.event_data_lines, line)
        {
            return self.match_event(ev_type, payload);
        }
        None
    }

    fn match_event(
        &mut self,
        ev_type: Option<String>,
        payload: String,
    ) -> Option<(Option<String>, String)> {
        if let Some(ref expected_ev) = self.expected_event_type {
            if ev_type.as_deref() != Some(expected_ev.as_str()) {
                return None;
            }
        }
        if self.first_data.is_none() {
            self.first_data = Some(payload.clone());
        }
        match self.expected_id.as_ref() {
            Some(expected) => {
                if sse_payload_matches_id(&payload, expected) {
                    Some((ev_type, payload))
                } else {
                    if let Some(ref srv) = self.server_id {
                        if is_jsonrpc_notification_or_server_message(&payload) {
                            emit_remote_notification(srv, &payload);
                        }
                    }
                    None
                }
            }
            None => Some((ev_type, payload)),
        }
    }

    fn flush_event(&mut self) -> Option<(Option<String>, String)> {
        let (ev_type, payload) = flush_sse_event(&mut self.event_type, &mut self.event_data_lines)?;
        self.match_event(ev_type, payload)
    }

    pub(crate) fn finish(mut self) -> Result<String, McpError> {
        if !self.pending_line_bytes.is_empty() {
            let mut line_bytes = std::mem::take(&mut self.pending_line_bytes);
            if line_bytes.last() == Some(&b'\r') {
                line_bytes.pop();
            }
            let line = String::from_utf8(line_bytes)
                .map_err(|e| McpError::Transport(format!("response is not utf-8: {e}")))?;
            if let Some((_, matched)) = self.process_line(&line) {
                return Ok(matched);
            }
        }
        if let Some((_, matched)) = self.flush_event() {
            return Ok(matched);
        }
        if let Some(expected) = self.expected_id {
            return Err(McpError::Transport(format!(
                "sse stream closed without response matching json-rpc id {expected}"
            )));
        }
        if let Some(first) = self.first_data {
            return Ok(first);
        }
        if self.total_bytes == 0 {
            return Ok(String::new());
        }
        Err(McpError::Transport(
            "sse stream contained no data event".into(),
        ))
    }
}

#[cfg(test)]
pub(crate) async fn read_sse_response_body(
    response: reqwest::Response,
    expected_id: Option<serde_json::Value>,
    max_response_bytes: usize,
) -> Result<String, McpError> {
    read_sse_response_body_with_server(response, expected_id, max_response_bytes, None).await
}

pub(crate) async fn read_sse_response_body_with_server(
    mut response: reqwest::Response,
    expected_id: Option<serde_json::Value>,
    max_response_bytes: usize,
    server_id: Option<&str>,
) -> Result<String, McpError> {
    let mut parser = SseStreamParser::new_with_server(expected_id, max_response_bytes, server_id);
    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(|e| McpError::Transport(format!("read body failed: {e}")))?
    {
        if let Some((_, matched)) = parser.feed_chunk(&chunk)? {
            return Ok(matched);
        }
    }
    parser.finish()
}

pub(crate) fn resolve_same_origin_endpoint(
    base_url: &str,
    discovered: &str,
    allow_loopback: bool,
    allow_plaintext_http: bool,
) -> Result<String, McpError> {
    let base = reqwest::Url::parse(base_url.trim())
        .map_err(|_| McpError::Transport("legacy SSE base URL is invalid".into()))?;
    let trimmed = discovered.trim();
    if trimmed.is_empty() {
        return Err(McpError::Transport(
            "legacy SSE endpoint event contained empty URL".into(),
        ));
    }
    let resolved = base.join(trimmed).map_err(|_| {
        McpError::Transport("legacy SSE endpoint event contained invalid URL".into())
    })?;
    let same_origin = resolved.scheme() == base.scheme()
        && resolved.host_str() == base.host_str()
        && resolved.port_or_known_default() == base.port_or_known_default();
    if !same_origin {
        return Err(McpError::Transport(
            "legacy SSE endpoint event refused: cross-origin redirect forbidden".into(),
        ));
    }
    crate::mcp_remote::validate_remote_endpoint_with_policy(
        resolved.as_str(),
        allow_loopback,
        allow_plaintext_http,
    )
}

/// 旧版 HTTP+SSE 端点发现：`GET` 订阅首帧 `event: endpoint`，校验同源与 SSRF 策略后返回 POST 端点。
#[cfg(test)]
pub(crate) async fn discover_legacy_sse_endpoint(
    client: &reqwest::Client,
    sse_url: &str,
    token_opt: Option<&str>,
    protocol_version: Option<&str>,
    allow_loopback: bool,
    allow_plaintext_http: bool,
) -> Result<String, McpError> {
    let mut req = client
        .get(sse_url)
        .header("accept", "text/event-stream")
        .header("cache-control", "no-cache");
    if let Some(ver) = protocol_version.filter(|s| !s.trim().is_empty()) {
        req = req.header("mcp-protocol-version", ver.trim());
    }
    if let Some(token) = token_opt {
        req = req.header("authorization", format!("Bearer {token}"));
    }

    let mut response = tokio::time::timeout(
        Duration::from_millis(LEGACY_DISCOVERY_TIMEOUT_MS),
        req.send(),
    )
    .await
    .map_err(|_| McpError::Transport("legacy SSE GET handshake timed out".into()))?
    .map_err(|e| {
        McpError::Transport(format!(
            "legacy SSE GET to {} failed: {}",
            crate::mcp_remote::redact_endpoint(sse_url),
            e.without_url()
        ))
    })?;

    if !response.status().is_success() {
        return Err(McpError::Transport(format!(
            "legacy SSE GET returned status {}",
            response.status()
        )));
    }

    let mut parser = SseStreamParser::for_event("endpoint", MAX_LEGACY_DISCOVERY_BYTES);
    let read_fut = async {
        while let Some(chunk) = response
            .chunk()
            .await
            .map_err(|e| McpError::Transport(format!("legacy SSE GET read failed: {e}")))?
        {
            if let Some((_, data)) = parser.feed_chunk(&chunk)? {
                return resolve_same_origin_endpoint(
                    sse_url,
                    &data,
                    allow_loopback,
                    allow_plaintext_http,
                );
            }
        }
        if let Ok(data) = parser.finish() {
            if !data.trim().is_empty() {
                return resolve_same_origin_endpoint(
                    sse_url,
                    &data,
                    allow_loopback,
                    allow_plaintext_http,
                );
            }
        }
        Err(McpError::Transport(
            "legacy SSE stream closed before sending endpoint event".into(),
        ))
    };

    tokio::time::timeout(Duration::from_millis(LEGACY_DISCOVERY_TIMEOUT_MS), read_fut)
        .await
        .map_err(|_| McpError::Transport("legacy SSE endpoint discovery timed out".into()))?
}

fn consume_sse_line(
    event_type: &mut Option<String>,
    event_data_lines: &mut Vec<String>,
    line: &str,
) -> Option<(Option<String>, String)> {
    if line.is_empty() {
        return flush_sse_event(event_type, event_data_lines);
    }
    if line.starts_with(':') {
        return None;
    }
    if let Some(raw_event) = line.strip_prefix("event:") {
        let trimmed = raw_event.trim();
        *event_type = if trimmed.is_empty() {
            None
        } else {
            Some(trimmed.to_ascii_lowercase())
        };
        return None;
    }
    if let Some(raw_data) = line.strip_prefix("data:") {
        let data = raw_data.strip_prefix(' ').unwrap_or(raw_data);
        event_data_lines.push(data.to_string());
    }
    None
}

fn flush_sse_event(
    event_type: &mut Option<String>,
    event_data_lines: &mut Vec<String>,
) -> Option<(Option<String>, String)> {
    let ev_type = event_type.take();
    if event_data_lines.is_empty() {
        return None;
    }
    let payload = std::mem::take(event_data_lines).join("\n");
    if payload.trim().is_empty() {
        return None;
    }
    Some((ev_type, payload))
}

/// 连续多事件 SSE 解码器：按单事件字节预算运行，供旧版长连接 `GET` SSE 流持续读取。
struct ContinuousSseDecoder {
    pending_line_bytes: Vec<u8>,
    event_type: Option<String>,
    event_data_lines: Vec<String>,
    event_bytes: usize,
    max_event_bytes: usize,
}

impl ContinuousSseDecoder {
    fn new(max_event_bytes: usize) -> Self {
        Self {
            pending_line_bytes: Vec::new(),
            event_type: None,
            event_data_lines: Vec::new(),
            event_bytes: 0,
            max_event_bytes,
        }
    }

    fn feed_chunk(&mut self, chunk: &[u8]) -> Result<Vec<(Option<String>, String)>, McpError> {
        let mut events = Vec::new();
        let mut rest = chunk;
        while let Some(nl_pos) = rest.iter().position(|&b| b == b'\n') {
            self.push_pending(&rest[..nl_pos])?;
            rest = &rest[nl_pos + 1..];
            let mut line_bytes = std::mem::take(&mut self.pending_line_bytes);
            if line_bytes.last() == Some(&b'\r') {
                line_bytes.pop();
            }
            let line = String::from_utf8(line_bytes)
                .map_err(|e| McpError::Transport(format!("response is not utf-8: {e}")))?;
            if let Some(ev) =
                consume_sse_line(&mut self.event_type, &mut self.event_data_lines, &line)
            {
                self.event_bytes = 0;
                events.push(ev);
            } else if line.is_empty() {
                self.event_bytes = 0;
            }
        }
        if !rest.is_empty() {
            self.push_pending(rest)?;
        }
        Ok(events)
    }

    fn push_pending(&mut self, slice: &[u8]) -> Result<(), McpError> {
        if self.event_bytes.saturating_add(slice.len()) > self.max_event_bytes {
            return Err(McpError::Transport(format!(
                "SSE event exceeds {} bytes",
                self.max_event_bytes
            )));
        }
        self.event_bytes = self.event_bytes.saturating_add(slice.len());
        self.pending_line_bytes.extend_from_slice(slice);
        Ok(())
    }

    fn finish(&mut self) -> Result<Option<(Option<String>, String)>, McpError> {
        self.event_bytes = 0;
        if !self.pending_line_bytes.is_empty() {
            let mut line_bytes = std::mem::take(&mut self.pending_line_bytes);
            if line_bytes.last() == Some(&b'\r') {
                line_bytes.pop();
            }
            let line = String::from_utf8(line_bytes)
                .map_err(|e| McpError::Transport(format!("response is not utf-8: {e}")))?;
            if let Some(ev) =
                consume_sse_line(&mut self.event_type, &mut self.event_data_lines, &line)
            {
                return Ok(Some(ev));
            }
        }
        Ok(flush_sse_event(
            &mut self.event_type,
            &mut self.event_data_lines,
        ))
    }
}

type LegacyWaiterTx = tokio::sync::oneshot::Sender<Result<String, String>>;

struct LegacySseState {
    pending: HashMap<String, (u64, LegacyWaiterTx)>,
    unmatched: VecDeque<(Option<String>, String)>,
    closed: Option<String>,
}

struct LegacySseEntry {
    state: Arc<Mutex<LegacySseState>>,
    alive: Arc<AtomicBool>,
    long_lived: Arc<AtomicBool>,
    abort_handle: Option<tokio::task::AbortHandle>,
}

impl Drop for LegacySseEntry {
    fn drop(&mut self) {
        if let Some(ref handle) = self.abort_handle {
            handle.abort();
        }
    }
}

static LEGACY_SSE_STREAMS: Mutex<Option<HashMap<String, LegacySseEntry>>> = Mutex::new(None);

fn legacy_streams() -> std::sync::MutexGuard<'static, Option<HashMap<String, LegacySseEntry>>> {
    LEGACY_SSE_STREAMS.lock().unwrap_or_else(|e| e.into_inner())
}

fn close_legacy_state(state: &Arc<Mutex<LegacySseState>>, reason: String) {
    let (close_reason, waiters) = {
        let mut guard = state.lock().unwrap_or_else(|e| e.into_inner());
        if guard.closed.is_none() {
            guard.closed = Some(reason);
        }
        let close_reason = guard
            .closed
            .clone()
            .unwrap_or_else(|| "legacy SSE stream closed".to_string());
        let waiters: Vec<LegacyWaiterTx> = guard.pending.drain().map(|(_, (_, tx))| tx).collect();
        (close_reason, waiters)
    };
    for tx in waiters {
        let _ = tx.send(Err(close_reason.clone()));
    }
}

pub(crate) fn legacy_stream_key(plan: &crate::mcp_remote::RemoteRequestPlan) -> String {
    let proj = plan.project_key.as_deref().unwrap_or("__anon__");
    crate::mcp_remote::session_key(proj, &plan.server_id)
}

pub(crate) fn close_legacy_sse_stream(stream_key: &str) {
    let removed = {
        let mut guard = legacy_streams();
        guard.as_mut().and_then(|map| map.remove(stream_key))
    };
    if let Some(entry) = removed {
        entry.alive.store(false, Ordering::Release);
        close_legacy_state(&entry.state, "session closed".to_string());
    }
}

pub(crate) fn close_legacy_sse_streams_for_server(server_id: &str) {
    let suffix = format!("\0{}", server_id.trim());
    let removed: Vec<LegacySseEntry> = {
        let mut guard = legacy_streams();
        let Some(map) = guard.as_mut() else {
            return;
        };
        let keys: Vec<String> = map
            .keys()
            .filter(|k| k.ends_with(&suffix))
            .cloned()
            .collect();
        keys.into_iter().filter_map(|k| map.remove(&k)).collect()
    };
    for entry in removed {
        entry.alive.store(false, Ordering::Release);
        close_legacy_state(&entry.state, "session closed".to_string());
    }
}

pub(crate) fn has_legacy_sse_entry(stream_key: &str) -> bool {
    let guard = legacy_streams();
    guard
        .as_ref()
        .is_some_and(|map| map.contains_key(stream_key))
}

pub(crate) fn should_reconnect_legacy_sse_stream(stream_key: &str) -> bool {
    let guard = legacy_streams();
    guard
        .as_ref()
        .and_then(|map| map.get(stream_key))
        .is_some_and(|entry| {
            !entry.alive.load(Ordering::Acquire) && entry.long_lived.load(Ordering::Acquire)
        })
}

fn push_legacy_message(
    state: &Arc<Mutex<LegacySseState>>,
    server_id: &str,
    payload: String,
) -> bool {
    if is_jsonrpc_notification_or_server_message(&payload) {
        emit_remote_notification(server_id, &payload);
        return false;
    }
    let Some(id_val) = extract_jsonrpc_id(&payload) else {
        return false;
    };
    let Some(id_key) = jsonrpc_id_key(&id_val) else {
        return false;
    };
    let waiter = {
        let mut guard = state.lock().unwrap_or_else(|e| e.into_inner());
        if let Some((_, tx)) = guard.pending.remove(&id_key) {
            Some(tx)
        } else {
            if guard.unmatched.len() >= MAX_LEGACY_QUEUE_LEN {
                guard.unmatched.pop_front();
            }
            guard.unmatched.push_back((Some(id_key), payload));
            return true;
        }
    };
    if let Some(tx) = waiter {
        let _ = tx.send(Ok(payload));
    }
    true
}

fn finish_legacy_reader(
    state: &Arc<Mutex<LegacySseState>>,
    alive: &Arc<AtomicBool>,
    reason: String,
) {
    alive.store(false, Ordering::Release);
    close_legacy_state(state, reason);
}

struct LegacyReaderDropGuard {
    state: Arc<Mutex<LegacySseState>>,
    alive: Arc<AtomicBool>,
    completed: bool,
}

impl Drop for LegacyReaderDropGuard {
    fn drop(&mut self) {
        if !self.completed {
            finish_legacy_reader(
                &self.state,
                &self.alive,
                "legacy SSE background reader cancelled".to_string(),
            );
        }
    }
}

fn spawn_legacy_sse_reader(
    server_id: String,
    mut response: reqwest::Response,
    mut decoder: ContinuousSseDecoder,
    state: Arc<Mutex<LegacySseState>>,
    alive: Arc<AtomicBool>,
    long_lived: Arc<AtomicBool>,
) -> tokio::task::AbortHandle {
    let join = tokio::spawn(async move {
        let started = tokio::time::Instant::now();
        let mut drop_guard = LegacyReaderDropGuard {
            state: Arc::clone(&state),
            alive: Arc::clone(&alive),
            completed: false,
        };
        let mut exit_reason = "legacy SSE stream closed by server (EOF)".to_string();
        loop {
            match response.chunk().await {
                Ok(Some(chunk)) => {
                    if !chunk.is_empty() {
                        long_lived.store(true, Ordering::Release);
                    }
                    match decoder.feed_chunk(&chunk) {
                        Ok(events) => {
                            for (ev_type, data) in events {
                                if ev_type.as_deref() != Some("endpoint") {
                                    push_legacy_message(&state, &server_id, data);
                                }
                            }
                        }
                        Err(err) => {
                            exit_reason = err.to_string();
                            break;
                        }
                    }
                }
                Ok(None) => {
                    if started.elapsed() >= Duration::from_millis(50) {
                        long_lived.store(true, Ordering::Release);
                    }
                    if let Ok(Some((ev_type, data))) = decoder.finish() {
                        if ev_type.as_deref() != Some("endpoint") {
                            push_legacy_message(&state, &server_id, data);
                        }
                    }
                    break;
                }
                Err(err) => {
                    exit_reason = format!("legacy SSE GET read failed: {err}");
                    break;
                }
            }
        }
        drop_guard.completed = true;
        finish_legacy_reader(&state, &alive, exit_reason);
    });
    join.abort_handle()
}

/// 打开旧版 HTTP+SSE（2024-11-05）`GET` 流：解析首帧 `event: endpoint` 后在后台保持长连接监听 JSON-RPC 响应。
#[allow(clippy::too_many_arguments)]
pub(crate) async fn open_legacy_sse_session(
    stream_key: &str,
    client: &reqwest::Client,
    sse_url: &str,
    token_opt: Option<&str>,
    protocol_version: Option<&str>,
    allow_loopback: bool,
    allow_plaintext_http: bool,
    max_event_bytes: usize,
) -> Result<String, McpError> {
    close_legacy_sse_stream(stream_key);

    let mut req = client
        .get(sse_url)
        .header("accept", "text/event-stream")
        .header("cache-control", "no-cache");
    if let Some(ver) = protocol_version.filter(|s| !s.trim().is_empty()) {
        req = req.header("mcp-protocol-version", ver.trim());
    }
    if let Some(token) = token_opt {
        req = req.header("authorization", format!("Bearer {token}"));
    }

    let mut response = tokio::time::timeout(
        Duration::from_millis(LEGACY_DISCOVERY_TIMEOUT_MS),
        req.send(),
    )
    .await
    .map_err(|_| McpError::Transport("legacy SSE GET handshake timed out".into()))?
    .map_err(|e| {
        McpError::Transport(format!(
            "legacy SSE GET to {} failed: {}",
            crate::mcp_remote::redact_endpoint(sse_url),
            e.without_url()
        ))
    })?;

    if !response.status().is_success() {
        return Err(McpError::Transport(format!(
            "legacy SSE GET returned status {}",
            response.status()
        )));
    }

    let mut decoder = ContinuousSseDecoder::new(max_event_bytes);
    let mut discovered_endpoint: Option<String> = None;
    let mut initial_messages: Vec<String> = Vec::new();
    let mut hit_eof = false;

    let discover_fut = async {
        while let Some(chunk) = response
            .chunk()
            .await
            .map_err(|e| McpError::Transport(format!("legacy SSE GET read failed: {e}")))?
        {
            let events = decoder.feed_chunk(&chunk)?;
            for (idx, (ev_type, data)) in events.iter().enumerate() {
                if ev_type.as_deref() == Some("endpoint") {
                    let resolved = resolve_same_origin_endpoint(
                        sse_url,
                        data,
                        allow_loopback,
                        allow_plaintext_http,
                    )?;
                    discovered_endpoint = Some(resolved);
                    for (tail_ev, tail_data) in events.into_iter().skip(idx + 1) {
                        if tail_ev.as_deref() != Some("endpoint") {
                            initial_messages.push(tail_data);
                        }
                    }
                    return Ok::<(), McpError>(());
                }
            }
        }
        hit_eof = true;
        if let Some((ev_type, data)) = decoder.finish()? {
            if ev_type.as_deref() == Some("endpoint") {
                discovered_endpoint = Some(resolve_same_origin_endpoint(
                    sse_url,
                    &data,
                    allow_loopback,
                    allow_plaintext_http,
                )?);
                return Ok(());
            }
        }
        Err(McpError::Transport(
            "legacy SSE stream closed before sending endpoint event".into(),
        ))
    };

    tokio::time::timeout(
        Duration::from_millis(LEGACY_DISCOVERY_TIMEOUT_MS),
        discover_fut,
    )
    .await
    .map_err(|_| McpError::Transport("legacy SSE endpoint discovery timed out".into()))??;

    let endpoint = discovered_endpoint.ok_or_else(|| {
        McpError::Transport("legacy SSE stream closed before sending endpoint event".into())
    })?;

    let state = Arc::new(Mutex::new(LegacySseState {
        pending: HashMap::new(),
        unmatched: VecDeque::new(),
        closed: if hit_eof {
            Some("legacy SSE stream ended with endpoint event".to_string())
        } else {
            None
        },
    }));
    let server_id = stream_key
        .rsplit('\0')
        .next()
        .unwrap_or(stream_key)
        .to_string();
    for msg in initial_messages {
        push_legacy_message(&state, &server_id, msg);
    }

    let alive = Arc::new(AtomicBool::new(!hit_eof));
    let long_lived = Arc::new(AtomicBool::new(false));
    let abort_handle = if hit_eof {
        None
    } else {
        Some(spawn_legacy_sse_reader(
            server_id,
            response,
            decoder,
            Arc::clone(&state),
            Arc::clone(&alive),
            Arc::clone(&long_lived),
        ))
    };

    let mut guard = legacy_streams();
    guard.get_or_insert_with(HashMap::new).insert(
        stream_key.to_string(),
        LegacySseEntry {
            state,
            alive,
            long_lived,
            abort_handle,
        },
    );

    Ok(endpoint)
}

struct PendingLegacyWaiterGuard {
    state: Arc<Mutex<LegacySseState>>,
    id_key: Option<String>,
    token: u64,
}

impl PendingLegacyWaiterGuard {
    fn disarm(&mut self) {
        self.id_key = None;
    }
}

impl Drop for PendingLegacyWaiterGuard {
    fn drop(&mut self) {
        if let Some(ref key) = self.id_key {
            let mut guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
            if guard
                .pending
                .get(key)
                .is_some_and(|(tok, _)| *tok == self.token)
            {
                guard.pending.remove(key);
            }
        }
    }
}

fn take_unmatched_response(state: &mut LegacySseState, id_key: &str) -> Option<String> {
    let pos = state
        .unmatched
        .iter()
        .position(|(k, _)| k.as_deref() == Some(id_key))?;
    state.unmatched.remove(pos).map(|(_, matched)| matched)
}

/// 从旧版 `GET` SSE 后台流 O(1) 路由等待匹配 `expected_id` 的 JSON-RPC 响应。
pub(crate) async fn wait_legacy_sse_response(
    stream_key: &str,
    expected_id: &serde_json::Value,
    timeout_ms: u64,
) -> Result<String, McpError> {
    let state = {
        let guard = legacy_streams();
        guard
            .as_ref()
            .and_then(|map| map.get(stream_key))
            .map(|entry| Arc::clone(&entry.state))
    }
    .ok_or_else(|| McpError::Transport("legacy SSE stream not active for server".into()))?;
    let id_key = jsonrpc_id_key(expected_id).ok_or_else(|| {
        McpError::Transport(format!("invalid json-rpc id for legacy SSE: {expected_id}"))
    })?;
    let (rx, token) = {
        let mut guard = state.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(matched) = take_unmatched_response(&mut guard, &id_key) {
            return Ok(matched);
        }
        if let Some(ref reason) = guard.closed {
            return Err(McpError::Transport(format!("legacy SSE stream closed before matching response for json-rpc id {expected_id}: {reason}")));
        }
        if guard.pending.contains_key(&id_key) {
            return Err(McpError::Transport(format!(
                "duplicate in-flight legacy SSE waiter for json-rpc id {expected_id}"
            )));
        }
        let (tx, rx) = tokio::sync::oneshot::channel();
        let token = NEXT_LEGACY_WAITER_TOKEN.fetch_add(1, Ordering::Relaxed);
        guard.pending.insert(id_key.clone(), (token, tx));
        (rx, token)
    };
    let mut waiter_guard = PendingLegacyWaiterGuard {
        state: Arc::clone(&state),
        id_key: Some(id_key.clone()),
        token,
    };
    match tokio::time::timeout(Duration::from_millis(timeout_ms), rx).await {
        Ok(Ok(Ok(payload))) => {
            waiter_guard.disarm();
            Ok(payload)
        }
        Ok(Ok(Err(reason))) => {
            waiter_guard.disarm();
            Err(McpError::Transport(format!("legacy SSE stream closed before matching response for json-rpc id {expected_id}: {reason}")))
        }
        Ok(Err(_)) => {
            waiter_guard.disarm();
            let mut guard = state.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(matched) = take_unmatched_response(&mut guard, &id_key) {
                return Ok(matched);
            }
            let reason = guard
                .closed
                .as_deref()
                .unwrap_or("legacy SSE stream closed unexpectedly");
            Err(McpError::Transport(format!("legacy SSE stream closed before matching response for json-rpc id {expected_id}: {reason}")))
        }
        Err(_) => Err(McpError::Transport(format!(
            "timed out waiting for legacy SSE response matching json-rpc id {expected_id}"
        ))),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parser_for_event_skips_preceding_non_matching_events_in_same_chunk() {
        let mut parser = SseStreamParser::for_event("endpoint", 4096);
        let chunk = b": keepalive\n\nevent: message\ndata: {\"ignored\":1}\n\ndata: plain-noise\n\nevent: endpoint\ndata: /messages?session=77\n\n";
        let matched = parser
            .feed_chunk(chunk)
            .expect("utf-8 valid")
            .expect("should match endpoint event after skipping earlier frames");
        assert_eq!(matched.0.as_deref(), Some("endpoint"));
        assert_eq!(matched.1, "/messages?session=77");
    }

    #[tokio::test]
    async fn discover_legacy_sse_endpoint_handles_multi_event_chunk() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            let mut req_buf = [0u8; 2048];
            let _ = socket.read(&mut req_buf).await.unwrap();
            let sse_payload = concat!(
                ": ping\n\n",
                "data: noise-before-endpoint\n\n",
                "event: endpoint\n",
                "data: /messages?sessionId=multi-chunk\n\n"
            );
            let resp = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                sse_payload.len(),
                sse_payload
            );
            socket.write_all(resp.as_bytes()).await.unwrap();
            let _ = socket.shutdown().await;
        });

        let client = reqwest::Client::builder().no_proxy().build().unwrap();
        let url = format!("http://127.0.0.1:{port}/sse");
        let resolved =
            discover_legacy_sse_endpoint(&client, &url, None, Some("2025-06-18"), true, true)
                .await
                .expect("should discover same-origin endpoint across preceding events");
        assert_eq!(
            resolved,
            format!("http://127.0.0.1:{port}/messages?sessionId=multi-chunk")
        );
        server.abort();
    }

    #[tokio::test]
    async fn legacy_sse_o1_routing_handles_out_of_order_and_close_drain() {
        let stream_key = format!("test-sse-o1-{}", uuid::Uuid::new_v4().simple());
        let state = Arc::new(Mutex::new(LegacySseState {
            pending: HashMap::new(),
            unmatched: VecDeque::new(),
            closed: None,
        }));
        {
            let mut guard = legacy_streams();
            guard.get_or_insert_with(HashMap::new).insert(
                stream_key.clone(),
                LegacySseEntry {
                    state: Arc::clone(&state),
                    alive: Arc::new(AtomicBool::new(true)),
                    long_lived: Arc::new(AtomicBool::new(true)),
                    abort_handle: None,
                },
            );
        }

        // 先到后等（unmatched 缓冲直接 O(1) 命中）
        assert!(push_legacy_message(
            &state,
            "srv-test",
            r#"{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":"2025-06-18"}}"#.to_string()
        ));
        let early = wait_legacy_sse_response(&stream_key, &serde_json::json!(1), 1_000)
            .await
            .expect("early message matched");
        assert_eq!(
            extract_negotiated_protocol_version(&early).as_deref(),
            Some("2025-06-18")
        );

        // 先等后到（pending oneshot 精确唤醒）+ 关闭排空失败
        let k2 = stream_key.clone();
        let wait_id2 = tokio::spawn(async move {
            wait_legacy_sse_response(&k2, &serde_json::json!("req-2"), 2_000).await
        });
        let k3 = stream_key.clone();
        let wait_id3 = tokio::spawn(async move {
            wait_legacy_sse_response(&k3, &serde_json::json!(3), 2_000).await
        });
        tokio::time::sleep(Duration::from_millis(20)).await;
        assert!(push_legacy_message(
            &state,
            "srv-test",
            r#"{"jsonrpc":"2.0","id":"req-2","result":{"ok":true}}"#.to_string()
        ));
        let resp2 = wait_id2.await.unwrap().expect("req-2 matched");
        assert!(resp2.contains("\"req-2\""));

        close_legacy_sse_stream(&stream_key);
        let err3 = wait_id3
            .await
            .unwrap()
            .expect_err("closed stream fails waiter");
        assert!(err3.to_string().contains("session closed"), "{err3}");
    }

    #[tokio::test]
    async fn sse_and_legacy_routing_ignore_server_requests_with_colliding_id_and_separate_types() {
        // 1) Streamable HTTP SSE：同 id=1 的服务端请求（含 method）必须跳过，直到真正的响应到达。
        let mut parser = SseStreamParser::new(Some(serde_json::json!(1)), 8192);
        let chunk = concat!(
            "data: {\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"sampling/createMessage\"}\n\n",
            "data: {\"jsonrpc\":\"2.0\",\"id\":\"1\",\"result\":{\"kind\":\"str\"}}\n\n",
            "data: {\"jsonrpc\":\"2.0\",\"id\":1,\"error\":{\"code\":-32000,\"message\":\"real-err\"}}\n\n"
        );
        let (_, matched) = parser
            .feed_chunk(chunk.as_bytes())
            .expect("valid utf-8")
            .expect("real error response for id=1 matched");
        assert!(
            matched.contains("real-err"),
            "必须跳过服务端请求与字符串 id=\"1\"，仅匹配真实数值 id=1 响应: {matched}"
        );

        // 2) Legacy SSE：服务端请求不得唤醒等待者也不得进入 unmatched。
        let stream_key = format!("test-sse-rev005-{}", uuid::Uuid::new_v4().simple());
        let state = Arc::new(Mutex::new(LegacySseState {
            pending: HashMap::new(),
            unmatched: VecDeque::new(),
            closed: None,
        }));
        {
            let mut guard = legacy_streams();
            guard.get_or_insert_with(HashMap::new).insert(
                stream_key.clone(),
                LegacySseEntry {
                    state: Arc::clone(&state),
                    alive: Arc::new(AtomicBool::new(true)),
                    long_lived: Arc::new(AtomicBool::new(true)),
                    abort_handle: None,
                },
            );
        }

        let k1 = stream_key.clone();
        let wait_num = tokio::spawn(async move {
            wait_legacy_sse_response(&k1, &serde_json::json!(1), 2_000).await
        });
        let k2 = stream_key.clone();
        let wait_str = tokio::spawn(async move {
            wait_legacy_sse_response(&k2, &serde_json::json!("1"), 2_000).await
        });
        tokio::time::sleep(Duration::from_millis(20)).await;

        assert!(
            !push_legacy_message(
                &state,
                "srv-rev005",
                r#"{"jsonrpc":"2.0","id":1,"method":"roots/list"}"#.to_string()
            ),
            "服务端主动请求不得被路由为响应"
        );
        assert!(push_legacy_message(
            &state,
            "srv-rev005",
            r#"{"jsonrpc":"2.0","id":"1","result":{"kind":"str"}}"#.to_string()
        ));
        assert!(push_legacy_message(
            &state,
            "srv-rev005",
            r#"{"jsonrpc":"2.0","id":1,"result":{"kind":"num"}}"#.to_string()
        ));

        let num_res = wait_num.await.unwrap().expect("numeric id 1 matched");
        let str_res = wait_str.await.unwrap().expect("string id 1 matched");
        assert!(num_res.contains(r#""kind":"num""#), "{num_res}");
        assert!(str_res.contains(r#""kind":"str""#), "{str_res}");
        close_legacy_sse_stream(&stream_key);
    }

    #[test]
    fn wave8c_sse_and_legacy_forward_server_notifications_to_sink() {
        let captured: NotificationTestSink = Arc::new(Mutex::new(Vec::new()));
        install_remote_notification_test_sink(Some(Arc::clone(&captured)));

        // 1) Streamable HTTP SSE emits notification before matching response
        let mut parser =
            SseStreamParser::new_with_server(Some(serde_json::json!(7)), 8192, Some("srv-stream"));
        let chunk = concat!(
            "data: {\"jsonrpc\":\"2.0\",\"method\":\"notifications/tools/list_changed\"}\n\n",
            "data: {\"jsonrpc\":\"2.0\",\"id\":7,\"result\":{\"ok\":true}}\n\n"
        );
        let (_, matched) = parser
            .feed_chunk(chunk.as_bytes())
            .expect("valid")
            .expect("response id=7");
        assert!(matched.contains("\"ok\":true"));

        // 2) Legacy SSE emits notification and returns false (not queued as response)
        let state = Arc::new(Mutex::new(LegacySseState {
            pending: HashMap::new(),
            unmatched: VecDeque::new(),
            closed: None,
        }));
        assert!(!push_legacy_message(
            &state,
            "srv-legacy",
            r#"{"jsonrpc":"2.0","method":"notifications/resources/updated","params":{"uri":"file:///a.md"}}"#.to_string(),
        ));

        install_remote_notification_test_sink(None);
        let events = captured.lock().unwrap();
        assert!(events
            .iter()
            .any(|(srv, line)| srv == "srv-stream" && line.contains("tools/list_changed")));
        assert!(events
            .iter()
            .any(|(srv, line)| srv == "srv-legacy" && line.contains("resources/updated")));
    }
}

#[cfg(test)]
#[path = "mcp_remote_sse_tests.rs"]
mod mcp_remote_sse_coverage_tests;
