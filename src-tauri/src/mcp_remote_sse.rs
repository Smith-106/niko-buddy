//! 远程 MCP SSE 流式解析与旧版 HTTP+SSE endpoint 发现。
//!
//! 职责边界：
//! * Streamable HTTP (`2025-06-18`) 下 POST 响应可能为 `text/event-stream`，需按 SSE 帧解析并严格匹配 `expected_id`。
//! * 当 `expected_id` 存在但流在未匹配前闭合时，**禁止**回退到首条 notification / 其它 id 事件（避免 JSON-RPC 错配）。
//! * 旧版 HTTP+SSE (`2024-11-05`) 回落仅允许从 `event: endpoint` 解析**同源**且通过 SSRF 门禁的消息端点。

use std::time::Duration;

use crate::mcp_remote::McpError;

const MAX_LEGACY_DISCOVERY_BYTES: usize = 64 * 1024;
const LEGACY_DISCOVERY_TIMEOUT_MS: u64 = 5_000;

pub(crate) fn extract_jsonrpc_id(body: &str) -> Option<serde_json::Value> {
    serde_json::from_str::<serde_json::Value>(body)
        .ok()
        .and_then(|v| v.get("id").cloned())
        .filter(|id| !id.is_null())
}

pub(crate) fn extract_negotiated_protocol_version(body: &str) -> Option<String> {
    serde_json::from_str::<serde_json::Value>(body)
        .ok()
        .and_then(|v| {
            v.get("result")?
                .get("protocolVersion")?
                .as_str()
                .map(str::trim)
                .map(str::to_string)
        })
        .filter(|s| !s.is_empty() && s.len() <= 64 && s.bytes().all(|b| (0x21..=0x7e).contains(&b)))
}

fn sse_payload_matches_id(payload: &str, expected_id: &serde_json::Value) -> bool {
    serde_json::from_str::<serde_json::Value>(payload)
        .ok()
        .and_then(|v| v.get("id").cloned())
        .is_some_and(|actual| actual == *expected_id)
}

pub(crate) struct SseStreamParser {
    expected_id: Option<serde_json::Value>,
    expected_event_type: Option<String>,
    pending_line_bytes: Vec<u8>,
    event_type: Option<String>,
    event_data_lines: Vec<String>,
    first_data: Option<String>,
    total_bytes: usize,
    max_bytes: usize,
}

impl SseStreamParser {
    pub(crate) fn new(expected_id: Option<serde_json::Value>, max_bytes: usize) -> Self {
        Self {
            expected_id,
            expected_event_type: None,
            pending_line_bytes: Vec::new(),
            event_type: None,
            event_data_lines: Vec::new(),
            first_data: None,
            total_bytes: 0,
            max_bytes,
        }
    }

    pub(crate) fn for_event(event_type: &str, max_bytes: usize) -> Self {
        let normalized = event_type.trim().to_ascii_lowercase();
        Self {
            expected_id: None,
            expected_event_type: if normalized.is_empty() {
                None
            } else {
                Some(normalized)
            },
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
        if line.is_empty() {
            return self.flush_event();
        }
        if line.starts_with(':') {
            return None;
        }
        if let Some(raw_event) = line.strip_prefix("event:") {
            let trimmed = raw_event.trim();
            self.event_type = if trimmed.is_empty() {
                None
            } else {
                Some(trimmed.to_ascii_lowercase())
            };
            return None;
        }
        if let Some(raw_data) = line.strip_prefix("data:") {
            let data = raw_data.strip_prefix(' ').unwrap_or(raw_data);
            self.event_data_lines.push(data.to_string());
        }
        None
    }

    fn flush_event(&mut self) -> Option<(Option<String>, String)> {
        let ev_type = self.event_type.take();
        if self.event_data_lines.is_empty() {
            return None;
        }
        let payload = std::mem::take(&mut self.event_data_lines).join("\n");
        if payload.trim().is_empty() {
            return None;
        }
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
                    None
                }
            }
            None => Some((ev_type, payload)),
        }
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

pub(crate) async fn read_sse_response_body(
    mut response: reqwest::Response,
    expected_id: Option<serde_json::Value>,
    max_response_bytes: usize,
) -> Result<String, McpError> {
    let mut parser = SseStreamParser::new(expected_id, max_response_bytes);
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
}
