//! 远程 MCP SSE 流式解析与旧版 HTTP+SSE endpoint 发现。
//!
//! 职责边界：
//! * Streamable HTTP (`2025-06-18`) 下 POST 响应可能为 `text/event-stream`，需按 SSE 帧解析并严格匹配 `expected_id`。
//! * 当 `expected_id` 存在但流在未匹配前闭合时，**禁止**回退到首条 notification / 其它 id 事件（避免 JSON-RPC 错配）。
//! * 旧版 HTTP+SSE (`2024-11-05`) 回落仅允许从 `event: endpoint` 解析**同源**且通过 SSRF 门禁的消息端点。

use std::collections::{HashMap, VecDeque};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use crate::mcp_remote::McpError;

#[cfg(test)]
const MAX_LEGACY_DISCOVERY_BYTES: usize = 64 * 1024;
const LEGACY_DISCOVERY_TIMEOUT_MS: u64 = 5_000;
const MAX_LEGACY_QUEUE_LEN: usize = 256;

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

struct LegacySseState {
    messages: VecDeque<String>,
    closed: Option<String>,
}

struct LegacySseEntry {
    state: Arc<Mutex<LegacySseState>>,
    notify_rx: tokio::sync::watch::Receiver<u64>,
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
        if let Ok(mut s) = entry.state.lock() {
            if s.closed.is_none() {
                s.closed = Some("session closed".to_string());
            }
        }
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
        if let Ok(mut s) = entry.state.lock() {
            if s.closed.is_none() {
                s.closed = Some("session closed".to_string());
            }
        }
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

fn push_legacy_message(state: &Arc<Mutex<LegacySseState>>, payload: String) -> bool {
    if extract_jsonrpc_id(&payload).is_none() {
        return false;
    }
    let mut guard = state.lock().unwrap_or_else(|e| e.into_inner());
    if guard.messages.len() >= MAX_LEGACY_QUEUE_LEN {
        guard.messages.pop_front();
    }
    guard.messages.push_back(payload);
    true
}

fn finish_legacy_reader(
    state: &Arc<Mutex<LegacySseState>>,
    alive: &Arc<AtomicBool>,
    tx: &tokio::sync::watch::Sender<u64>,
    reason: String,
) {
    alive.store(false, Ordering::Release);
    {
        let mut guard = state.lock().unwrap_or_else(|e| e.into_inner());
        if guard.closed.is_none() {
            guard.closed = Some(reason);
        }
    }
    let next = (*tx.borrow()).wrapping_add(1);
    let _ = tx.send(next);
}

struct LegacyReaderDropGuard {
    state: Arc<Mutex<LegacySseState>>,
    alive: Arc<AtomicBool>,
    tx: tokio::sync::watch::Sender<u64>,
    completed: bool,
}

impl Drop for LegacyReaderDropGuard {
    fn drop(&mut self) {
        if !self.completed {
            finish_legacy_reader(
                &self.state,
                &self.alive,
                &self.tx,
                "legacy SSE background reader cancelled".to_string(),
            );
        }
    }
}

fn spawn_legacy_sse_reader(
    mut response: reqwest::Response,
    mut decoder: ContinuousSseDecoder,
    state: Arc<Mutex<LegacySseState>>,
    tx: tokio::sync::watch::Sender<u64>,
    alive: Arc<AtomicBool>,
    long_lived: Arc<AtomicBool>,
) -> tokio::task::AbortHandle {
    let join = tokio::spawn(async move {
        let started = tokio::time::Instant::now();
        let mut drop_guard = LegacyReaderDropGuard {
            state: Arc::clone(&state),
            alive: Arc::clone(&alive),
            tx: tx.clone(),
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
                            let mut pushed_any = false;
                            for (ev_type, data) in events {
                                if ev_type.as_deref() != Some("endpoint")
                                    && push_legacy_message(&state, data)
                                {
                                    pushed_any = true;
                                }
                            }
                            if pushed_any {
                                let next = (*tx.borrow()).wrapping_add(1);
                                let _ = tx.send(next);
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
                            push_legacy_message(&state, data);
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
        finish_legacy_reader(&state, &alive, &tx, exit_reason);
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
        messages: VecDeque::new(),
        closed: if hit_eof {
            Some("legacy SSE stream ended with endpoint event".to_string())
        } else {
            None
        },
    }));
    for msg in initial_messages {
        push_legacy_message(&state, msg);
    }

    let (tx, rx) = tokio::sync::watch::channel(0u64);
    let alive = Arc::new(AtomicBool::new(!hit_eof));
    let long_lived = Arc::new(AtomicBool::new(false));
    let abort_handle = if hit_eof {
        None
    } else {
        Some(spawn_legacy_sse_reader(
            response,
            decoder,
            Arc::clone(&state),
            tx,
            Arc::clone(&alive),
            Arc::clone(&long_lived),
        ))
    };

    let mut guard = legacy_streams();
    guard.get_or_insert_with(HashMap::new).insert(
        stream_key.to_string(),
        LegacySseEntry {
            state,
            notify_rx: rx,
            alive,
            long_lived,
            abort_handle,
        },
    );

    Ok(endpoint)
}

/// 从旧版 `GET` SSE 后台流等待匹配 `expected_id` 的 JSON-RPC 响应。
pub(crate) async fn wait_legacy_sse_response(
    stream_key: &str,
    expected_id: &serde_json::Value,
    timeout_ms: u64,
) -> Result<String, McpError> {
    let (state, mut rx) = {
        let guard = legacy_streams();
        guard
            .as_ref()
            .and_then(|map| map.get(stream_key))
            .map(|entry| (Arc::clone(&entry.state), entry.notify_rx.clone()))
    }
    .ok_or_else(|| McpError::Transport("legacy SSE stream not active for server".into()))?;

    let deadline = tokio::time::Instant::now() + Duration::from_millis(timeout_ms);
    loop {
        let _ = rx.borrow_and_update();
        {
            let mut guard = state.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(pos) = guard
                .messages
                .iter()
                .position(|payload| sse_payload_matches_id(payload, expected_id))
            {
                if let Some(matched) = guard.messages.remove(pos) {
                    return Ok(matched);
                }
            }
            if let Some(ref reason) = guard.closed {
                return Err(McpError::Transport(format!(
                    "legacy SSE stream closed before matching response for json-rpc id {expected_id}: {reason}"
                )));
            }
        }
        match tokio::time::timeout_at(deadline, rx.changed()).await {
            Ok(Ok(())) => continue,
            Ok(Err(_)) => {
                let mut guard = state.lock().unwrap_or_else(|e| e.into_inner());
                if let Some(pos) = guard
                    .messages
                    .iter()
                    .position(|payload| sse_payload_matches_id(payload, expected_id))
                {
                    if let Some(matched) = guard.messages.remove(pos) {
                        return Ok(matched);
                    }
                }
                let reason = guard
                    .closed
                    .as_deref()
                    .unwrap_or("legacy SSE stream closed unexpectedly");
                return Err(McpError::Transport(format!(
                    "legacy SSE stream closed before matching response for json-rpc id {expected_id}: {reason}"
                )));
            }
            Err(_) => {
                return Err(McpError::Transport(format!(
                    "timed out waiting for legacy SSE response matching json-rpc id {expected_id}"
                )));
            }
        }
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
}
