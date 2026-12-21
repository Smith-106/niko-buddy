// Copyright (c) 2026 Niko Buddy Contributors. MIT License.
// SPDX-License-Identifier: MIT

//! ACP 流式文本 delta 聚合器（从 `antigravity_acp_demux.rs` 拆分以遵守单文件体积棘轮）。

use std::time::Duration;

use serde_json::Value;

use super::DemuxSessionSink;

/// PERF-B3：连续文本 delta 聚合时间窗（18ms ≈ 55Hz，首包零延迟立即发，窗口内后续分片合并，
/// 遇到控制帧/工具调用/权限请求/RPC 完成/EOF 立即先 flush 文本再发，保证 100% 顺序与协议兼容）。
const TEXT_DELTA_COALESCE_WINDOW: Duration = Duration::from_millis(18);
/// 单次聚合文本分片上限，避免极端长输出无限堆积内存。
const TEXT_DELTA_MAX_BUFFERED_BYTES: usize = 16 * 1024;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum TextDeltaShape {
    ContentObjectText,
    ContentString,
    DirectText,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct TextDeltaKey {
    slot: Option<String>,
    session_id: Option<String>,
    update_kind: String,
    shape: TextDeltaShape,
}

fn extract_coalesceable_text_delta(event: &Value) -> Option<(TextDeltaKey, usize)> {
    if event.get("kind").and_then(Value::as_str) != Some("session_update") {
        return None;
    }
    let params = event.get("params")?.as_object()?;
    if !params.keys().all(|k| k == "sessionId" || k == "update") {
        return None;
    }
    let update = params.get("update")?.as_object()?;
    if update.contains_key("configOptions") {
        return None;
    }

    let (kind_key, update_kind) = match update.get("sessionUpdate").and_then(Value::as_str) {
        Some(k) => ("sessionUpdate", k),
        None => ("type", update.get("type").and_then(Value::as_str)?),
    };
    if update_kind != "agent_message_chunk" && update_kind != "agent_thought_chunk" {
        return None;
    }

    let (shape, text_len) = if let Some(content) = update.get("content") {
        if !update.keys().all(|k| k == kind_key || k == "content") {
            return None;
        }
        match content {
            Value::String(s) => (TextDeltaShape::ContentString, s.len()),
            Value::Object(obj) => {
                let is_text_type = match obj.get("type") {
                    None => true,
                    Some(Value::String(t)) => t == "text",
                    Some(_) => false,
                };
                if !is_text_type || !obj.keys().all(|k| k == "type" || k == "text") {
                    return None;
                }
                let text = obj.get("text").and_then(Value::as_str)?;
                (TextDeltaShape::ContentObjectText, text.len())
            }
            _ => return None,
        }
    } else if let Some(Value::String(text)) = update.get("text") {
        if !update.keys().all(|k| k == kind_key || k == "text") {
            return None;
        }
        (TextDeltaShape::DirectText, text.len())
    } else {
        return None;
    };

    let slot = event.get("slot").and_then(Value::as_str).map(String::from);
    let session_id = params
        .get("sessionId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from);

    Some((
        TextDeltaKey {
            slot,
            session_id,
            update_kind: update_kind.to_string(),
            shape,
        },
        text_len,
    ))
}

fn extract_delta_text_str(event: &Value, shape: TextDeltaShape) -> Option<&str> {
    let update = event.get("params")?.get("update")?;
    match shape {
        TextDeltaShape::ContentObjectText => update.get("content")?.get("text")?.as_str(),
        TextDeltaShape::ContentString => update.get("content")?.as_str(),
        TextDeltaShape::DirectText => update.get("text")?.as_str(),
    }
}

fn append_delta_text(target_event: &mut Value, shape: TextDeltaShape, incoming: &str) -> bool {
    let Some(update) = target_event
        .get_mut("params")
        .and_then(|p| p.get_mut("update"))
    else {
        return false;
    };
    let target_val = match shape {
        TextDeltaShape::ContentObjectText => {
            update.get_mut("content").and_then(|c| c.get_mut("text"))
        }
        TextDeltaShape::ContentString => update.get_mut("content"),
        TextDeltaShape::DirectText => update.get_mut("text"),
    };
    if let Some(Value::String(buf)) = target_val {
        buf.push_str(incoming);
        true
    } else {
        false
    }
}

struct PendingTextDelta {
    key: TextDeltaKey,
    event: Value,
    deadline: tokio::time::Instant,
    buffered_bytes: usize,
}

pub(super) struct TextDeltaCoalescer {
    pending: Option<PendingTextDelta>,
    last_emit: Option<(TextDeltaKey, tokio::time::Instant)>,
}

impl TextDeltaCoalescer {
    pub(super) fn new() -> Self {
        Self {
            pending: None,
            last_emit: None,
        }
    }

    pub(super) fn has_pending(&self) -> bool {
        self.pending.is_some()
    }

    pub(super) fn flush_deadline(&self) -> Option<tokio::time::Instant> {
        self.pending.as_ref().map(|p| p.deadline)
    }

    pub(super) fn flush(&mut self, sink: &dyn DemuxSessionSink) {
        self.flush_at(sink, tokio::time::Instant::now());
    }

    fn flush_at(&mut self, sink: &dyn DemuxSessionSink, now: tokio::time::Instant) {
        if let Some(pending) = self.pending.take() {
            if sink.is_epoch_active() {
                sink.emit_event(pending.event);
                self.last_emit = Some((pending.key, now));
            }
        }
    }

    pub(super) fn flush_and_reset_window(&mut self, sink: &dyn DemuxSessionSink) {
        self.flush(sink);
        self.last_emit = None;
    }

    pub(super) fn push_session_update(&mut self, event: Value, sink: &dyn DemuxSessionSink) {
        self.push_session_update_at(event, sink, tokio::time::Instant::now());
    }

    pub(super) fn push_session_update_at(
        &mut self,
        event: Value,
        sink: &dyn DemuxSessionSink,
        now: tokio::time::Instant,
    ) {
        let Some((key, text_len)) = extract_coalesceable_text_delta(&event) else {
            self.flush_at(sink, now);
            self.last_emit = None;
            if sink.is_epoch_active() {
                sink.emit_event(event);
            }
            return;
        };

        if let Some(pending) = self.pending.as_mut() {
            if pending.key == key {
                let merged = extract_delta_text_str(&event, key.shape).is_some_and(|incoming| {
                    append_delta_text(&mut pending.event, key.shape, incoming)
                });
                if merged {
                    pending.buffered_bytes = pending.buffered_bytes.saturating_add(text_len);
                    if now >= pending.deadline
                        || pending.buffered_bytes >= TEXT_DELTA_MAX_BUFFERED_BYTES
                    {
                        self.flush_at(sink, now);
                    }
                    return;
                }
            }
            self.flush_at(sink, now);
        }

        let within_window = self.last_emit.as_ref().and_then(|(last_key, ts)| {
            if last_key == &key && now.saturating_duration_since(*ts) < TEXT_DELTA_COALESCE_WINDOW {
                Some(*ts)
            } else {
                None
            }
        });

        match within_window {
            None => {
                if sink.is_epoch_active() {
                    sink.emit_event(event);
                    self.last_emit = Some((key, now));
                }
            }
            Some(prev_ts) => {
                if text_len >= TEXT_DELTA_MAX_BUFFERED_BYTES {
                    if sink.is_epoch_active() {
                        sink.emit_event(event);
                        self.last_emit = Some((key, now));
                    }
                } else {
                    self.pending = Some(PendingTextDelta {
                        key,
                        event,
                        deadline: prev_ts + TEXT_DELTA_COALESCE_WINDOW,
                        buffered_bytes: text_len,
                    });
                }
            }
        }
    }
}

#[cfg(test)]
#[path = "antigravity_acp_coalescer_w3b_tests.rs"]
mod w3b_tests;
