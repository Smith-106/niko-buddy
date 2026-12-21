// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use super::*;
use crate::commands::antigravity_acp_demux::BoxFuture;
use crate::commands::antigravity_acp_types::{AcpRpcError, PendingPermissionEntry};
use serde_json::json;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;

struct CaptureSink {
    active: AtomicBool,
    events: Mutex<Vec<Value>>,
}

impl CaptureSink {
    fn new(active: bool) -> Self {
        Self {
            active: AtomicBool::new(active),
            events: Mutex::new(Vec::new()),
        }
    }

    fn take_events(&self) -> Vec<Value> {
        std::mem::take(&mut *self.events.lock().unwrap())
    }
}

impl DemuxSessionSink for CaptureSink {
    fn is_epoch_active(&self) -> bool {
        self.active.load(Ordering::SeqCst)
    }

    fn resolve_rpc_response<'a>(
        &'a self,
        _key: String,
        _result: Result<Value, AcpRpcError>,
    ) -> BoxFuture<'a, ()> {
        Box::pin(async {})
    }

    fn write_client_reply<'a>(&'a self, _payload: Value) -> BoxFuture<'a, Result<(), String>> {
        Box::pin(async { Ok(()) })
    }

    fn insert_pending_permission<'a>(
        &'a self,
        _req_key: String,
        _entry: PendingPermissionEntry,
    ) -> BoxFuture<'a, ()> {
        Box::pin(async {})
    }

    fn update_config_options<'a>(
        &'a self,
        _evt_sid: Option<String>,
        _opts: Vec<Value>,
    ) -> BoxFuture<'a, ()> {
        Box::pin(async {})
    }

    fn emit_event(&self, payload: Value) {
        self.events.lock().unwrap().push(payload);
    }

    fn on_loop_exit<'a>(&'a self) -> BoxFuture<'a, ()> {
        Box::pin(async {})
    }
}

fn msg_obj(sid: &str, text: &str) -> Value {
    json!({
        "kind": "session_update",
        "slot": "writer",
        "params": {
            "sessionId": sid,
            "update": {
                "sessionUpdate": "agent_message_chunk",
                "content": { "type": "text", "text": text }
            }
        }
    })
}

fn msg_str(sid: &str, text: &str) -> Value {
    json!({
        "kind": "session_update",
        "slot": "writer",
        "params": {
            "sessionId": sid,
            "update": { "type": "agent_message_chunk", "content": text }
        }
    })
}

fn msg_direct(sid: &str, text: &str) -> Value {
    json!({
        "kind": "session_update",
        "slot": "writer",
        "params": {
            "sessionId": sid,
            "update": { "sessionUpdate": "agent_thought_chunk", "text": text }
        }
    })
}

#[test]
fn extract_coalesceable_text_delta_rejects_and_accepts_shapes() {
    assert!(extract_coalesceable_text_delta(&json!({"kind": "other"})).is_none());
    assert!(extract_coalesceable_text_delta(&json!({"kind": "session_update"})).is_none());
    assert!(extract_coalesceable_text_delta(&json!({
        "kind": "session_update",
        "params": { "sessionId": "s", "update": {}, "extra": 1 }
    }))
    .is_none());
    assert!(extract_coalesceable_text_delta(&json!({
        "kind": "session_update",
        "params": { "sessionId": "s" }
    }))
    .is_none());
    assert!(extract_coalesceable_text_delta(&json!({
        "kind": "session_update",
        "params": { "sessionId": "s", "update": { "sessionUpdate": "agent_message_chunk", "content": "a", "extra": 1 } }
    }))
    .is_none());
    assert!(extract_coalesceable_text_delta(&json!({
        "kind": "session_update",
        "params": { "sessionId": "s", "update": { "sessionUpdate": "agent_message_chunk", "content": 42 } }
    }))
    .is_none());
    assert!(extract_coalesceable_text_delta(&json!({
        "kind": "session_update",
        "params": { "sessionId": "s", "update": { "sessionUpdate": "agent_message_chunk", "content": { "type": 9, "text": "x" } } }
    }))
    .is_none());
    assert!(extract_coalesceable_text_delta(&json!({
        "kind": "session_update",
        "params": { "sessionId": "s", "update": { "sessionUpdate": "agent_message_chunk", "content": { "type": "image", "text": "x" } } }
    }))
    .is_none());
    assert!(extract_coalesceable_text_delta(&json!({
        "kind": "session_update",
        "params": { "sessionId": "s", "update": { "sessionUpdate": "agent_message_chunk", "content": { "text": "no-type" } } }
    }))
    .is_some());
    assert!(extract_coalesceable_text_delta(&json!({
        "kind": "session_update",
        "params": { "sessionId": "s", "update": { "sessionUpdate": "agent_message_chunk", "content": { "type": "text", "text": 123 } } }
    }))
    .is_none());
    assert!(extract_coalesceable_text_delta(&json!({
        "kind": "session_update",
        "params": { "sessionId": "s", "update": { "sessionUpdate": "agent_message_chunk", "text": "ok", "extra": 1 } }
    }))
    .is_none());
    assert!(extract_coalesceable_text_delta(&json!({
        "kind": "session_update",
        "params": { "sessionId": "s", "update": { "sessionUpdate": "agent_message_chunk" } }
    }))
    .is_none());

    assert_eq!(
        extract_delta_text_str(&msg_str("s", "hi"), TextDeltaShape::ContentString),
        Some("hi")
    );
    assert_eq!(
        extract_delta_text_str(&msg_direct("s", "th"), TextDeltaShape::DirectText),
        Some("th")
    );
    assert_eq!(
        extract_delta_text_str(&json!({}), TextDeltaShape::DirectText),
        None
    );

    let mut bad_target = json!({});
    assert!(!append_delta_text(
        &mut bad_target,
        TextDeltaShape::ContentString,
        "x"
    ));
    let mut s_evt = msg_str("s", "a");
    assert!(append_delta_text(
        &mut s_evt,
        TextDeltaShape::ContentString,
        "b"
    ));
    assert_eq!(s_evt["params"]["update"]["content"], "ab");
    let mut d_evt = msg_direct("s", "c");
    assert!(append_delta_text(
        &mut d_evt,
        TextDeltaShape::DirectText,
        "d"
    ));
    assert_eq!(d_evt["params"]["update"]["text"], "cd");
    let mut wrong_shape = msg_str("s", "a");
    assert!(!append_delta_text(
        &mut wrong_shape,
        TextDeltaShape::ContentObjectText,
        "b"
    ));
}

#[test]
fn coalescer_dyn_sink_covers_flush_window_switch_and_oversize() {
    let mut coalescer = TextDeltaCoalescer::new();
    let sink = CaptureSink::new(true);
    let sink_dyn: &dyn DemuxSessionSink = &sink;
    let t0 = tokio::time::Instant::now();

    // Non-coalesceable event emits directly.
    let ctrl = json!({"kind": "session_update", "params": {"sessionId": "s1", "update": {"sessionUpdate": "other"}}});
    coalescer.push_session_update_at(ctrl, sink_dyn, t0);
    assert_eq!(sink.take_events().len(), 1);

    // First chunk emits immediately (sets last_emit).
    coalescer.push_session_update_at(msg_obj("s1", "a"), sink_dyn, t0);
    assert_eq!(sink.take_events().len(), 1);

    // Oversized chunk within window emits immediately without buffering.
    let big = "x".repeat(TEXT_DELTA_MAX_BUFFERED_BYTES);
    coalescer.push_session_update_at(msg_obj("s1", &big), sink_dyn, t0 + Duration::from_millis(2));
    assert_eq!(sink.take_events().len(), 1);

    // Small chunk buffered, then merged chunk reaching deadline flushes immediately.
    coalescer.push_session_update_at(msg_obj("s1", "p1"), sink_dyn, t0 + Duration::from_millis(3));
    assert!(coalescer.has_pending());
    coalescer.push_session_update_at(
        msg_obj("s1", "p2"),
        sink_dyn,
        t0 + TEXT_DELTA_COALESCE_WINDOW + Duration::from_millis(5),
    );
    assert!(!coalescer.has_pending());
    assert_eq!(
        sink.take_events()[0]["params"]["update"]["content"]["text"],
        "p1p2"
    );

    // Key switch flushes pending delta before emitting new key.
    coalescer.push_session_update_at(
        msg_obj("s1", "buf"),
        sink_dyn,
        t0 + TEXT_DELTA_COALESCE_WINDOW + Duration::from_millis(6),
    );
    coalescer.push_session_update_at(
        msg_direct("s1", "thought"),
        sink_dyn,
        t0 + TEXT_DELTA_COALESCE_WINDOW + Duration::from_millis(7),
    );
    assert_eq!(sink.take_events().len(), 2);

    // Inactive epoch drops pending event on flush.
    coalescer.push_session_update_at(
        msg_direct("s1", "drop-me"),
        sink_dyn,
        t0 + TEXT_DELTA_COALESCE_WINDOW + Duration::from_millis(8),
    );
    sink.active.store(false, Ordering::SeqCst);
    coalescer.flush(sink_dyn);
    assert!(sink.take_events().is_empty());
}

#[test]
fn w3c4_coalescer_content_string_type_fallback_and_inactive_epoch_branches() {
    // Non-object params / update and missing type key fallback.
    assert!(extract_coalesceable_text_delta(&json!({
        "kind": "session_update",
        "params": 42
    }))
    .is_none());
    assert!(extract_coalesceable_text_delta(&json!({
        "kind": "session_update",
        "params": { "sessionId": "s", "update": [] }
    }))
    .is_none());
    assert!(extract_coalesceable_text_delta(&json!({
        "kind": "session_update",
        "params": { "sessionId": "s", "update": { "content": "no-kind" } }
    }))
    .is_none());

    // ContentString shape with legacy `type` key.
    let (key, len) = extract_coalesceable_text_delta(&msg_str("s1", "hello"))
        .expect("ContentString delta must be coalesceable");
    assert_eq!(key.shape, TextDeltaShape::ContentString);
    assert_eq!(len, 5);

    // extract_delta_text_str None branches across all shapes.
    assert_eq!(
        extract_delta_text_str(&json!({"params": {}}), TextDeltaShape::ContentString),
        None
    );
    assert_eq!(
        extract_delta_text_str(
            &json!({"params": {"update": {"content": {"text": 9}}}}),
            TextDeltaShape::ContentObjectText
        ),
        None
    );
    assert_eq!(
        extract_delta_text_str(
            &json!({"params": {"update": {"content": {}}}}),
            TextDeltaShape::ContentObjectText
        ),
        None
    );
    assert_eq!(
        extract_delta_text_str(
            &json!({"params": {"update": {}}}),
            TextDeltaShape::ContentObjectText
        ),
        None
    );
    assert_eq!(
        extract_delta_text_str(
            &json!({"params": {"update": {"content": 9}}}),
            TextDeltaShape::ContentString
        ),
        None
    );
    assert_eq!(
        extract_delta_text_str(
            &json!({"params": {"update": {"text": 9}}}),
            TextDeltaShape::DirectText
        ),
        None
    );

    // Inactive epoch drops non-coalesceable, first chunk, and oversized chunk within window.
    let mut coalescer = TextDeltaCoalescer::new();
    let inactive = CaptureSink::new(false);
    let t0 = tokio::time::Instant::now();
    let ctrl = json!({"kind": "session_update", "params": {"sessionId": "s1", "update": {"sessionUpdate": "other"}}});
    coalescer.push_session_update_at(ctrl, &inactive, t0);
    coalescer.push_session_update_at(msg_str("s1", "first"), &inactive, t0);
    assert!(inactive.take_events().is_empty());

    let active = CaptureSink::new(true);
    coalescer.push_session_update_at(msg_str("s1", "seed"), &active, t0);
    assert_eq!(active.take_events().len(), 1);
    active.active.store(false, Ordering::SeqCst);
    let big = "y".repeat(TEXT_DELTA_MAX_BUFFERED_BYTES);
    coalescer.push_session_update_at(msg_str("s1", &big), &active, t0 + Duration::from_millis(1));
    assert!(active.take_events().is_empty());
}
