// Copyright (c) 2026 Niko Buddy Contributors. MIT License.
// SPDX-License-Identifier: MIT

//! Stdout JSON-RPC demultiplexer, RPC request/response broker, status snapshot
//! projection, disconnect lifecycle, and `McpAttachmentSource` trait
//! (extracted from `antigravity_acp.rs` in Wave 4 Phase B).

use std::collections::HashMap;
use std::future::Future;
use std::pin::Pin;
use std::sync::atomic::Ordering;
use std::sync::{Arc, OnceLock, RwLock};
use std::time::Duration;

use serde_json::{json, Value};
use tokio::io::AsyncBufRead;
use tokio::sync::{oneshot, Mutex};

use super::antigravity_acp_protocol::{
    apply_config_options_update_to_slots, build_permission_response_result,
    build_permission_timeout_resolved_event, compute_local_mcp_staleness,
    drain_pending_permissions, parse_permission_request, resolve_slot_for_session_in_pool,
    rpc_id_key, write_jsonrpc_line,
};
use super::antigravity_acp_resilience::{
    clear_slot_exit_guard as clear_exit_guard,
    clear_slot_exit_guard_if_epoch as clear_exit_guard_if_epoch, ResumableSlotMetadata,
    SlotConnectionContainer, SlotRuntime,
};
use super::antigravity_acp_sanitize::{
    read_bounded_stdout_line, redact_sensitive_text, sanitize_rpc_payload,
    sanitize_session_update_params, truncate_chars, BoundedLineOutcome,
};
use super::antigravity_acp_types::{
    AcpAuthMethod, AcpEventTarget, AcpPendingPermission, AcpRoleSlot, AcpRpcError, AcpSlotSession,
    AcpSlotStatusSnapshot, AcpStatusSnapshot, AcpStdinWriter, ActiveAcpConnection,
    AntigravityAcpState, PendingPermissionEntry, PendingPermissionMap, PendingRpcMap,
};
use crate::err_ctx::{rwlock_read_recover, rwlock_write_recover};
use crate::mcp_server::{LocalMcpBinding, McpServerHandle, ToolProfile};

pub(crate) type BoxFuture<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;

#[path = "antigravity_acp_coalescer.rs"]
mod coalescer;
use coalescer::TextDeltaCoalescer;

#[derive(Debug, Clone)]
struct ConnSlotRouteEntry {
    epoch: u64,
    /// 轻量 `sessionId -> slot index` 映射，避免流式 token 热路径每次抢占 `self.conn.lock().await`。
    session_to_slot: HashMap<String, usize>,
    has_my_slot: bool,
}

static SESSION_SLOT_ROUTE_CACHE: OnceLock<RwLock<HashMap<usize, ConnSlotRouteEntry>>> =
    OnceLock::new();

fn session_slot_route_cache() -> &'static RwLock<HashMap<usize, ConnSlotRouteEntry>> {
    SESSION_SLOT_ROUTE_CACHE.get_or_init(|| RwLock::new(HashMap::new()))
}

fn slot_to_index(slot: AcpRoleSlot) -> usize {
    match slot {
        AcpRoleSlot::Writer => 0,
        AcpRoleSlot::Reviewer => 1,
        AcpRoleSlot::Architect => 2,
    }
}

fn slot_from_index(idx: usize) -> Option<AcpRoleSlot> {
    match idx {
        0 => Some(AcpRoleSlot::Writer),
        1 => Some(AcpRoleSlot::Reviewer),
        2 => Some(AcpRoleSlot::Architect),
        _ => None,
    }
}

/// 同步指定连接容器的轻量 `sessionId -> slot` 路由缓存（在创建/替换会话时由 `antigravity_acp_session` 调用）。
pub(crate) fn sync_slot_session_route_cache(
    conn: &Arc<Mutex<Option<ActiveAcpConnection>>>,
    my_slot: AcpRoleSlot,
    epoch: u64,
    slots: &HashMap<AcpRoleSlot, AcpSlotSession>,
) {
    let conn_id = Arc::as_ptr(conn) as usize;
    let mut session_to_slot = HashMap::with_capacity(slots.len());
    for (slot, sess) in slots {
        session_to_slot.insert(sess.session_id.clone(), slot_to_index(*slot));
    }
    let entry = ConnSlotRouteEntry {
        epoch,
        session_to_slot,
        has_my_slot: slots.contains_key(&my_slot),
    };
    let mut guard = rwlock_write_recover(session_slot_route_cache());
    guard.insert(conn_id, entry);
}

/// 清理指定连接容器的路由缓存（断连时调用）。
pub(crate) fn clear_slot_session_route_cache(conn: &Arc<Mutex<Option<ActiveAcpConnection>>>) {
    let conn_id = Arc::as_ptr(conn) as usize;
    let mut guard = rwlock_write_recover(session_slot_route_cache());
    guard.remove(&conn_id);
}

fn clear_slot_session_route_cache_if_epoch(
    conn: &Arc<Mutex<Option<ActiveAcpConnection>>>,
    expected_epoch: u64,
) {
    let conn_id = Arc::as_ptr(conn) as usize;
    let mut guard = rwlock_write_recover(session_slot_route_cache());
    if guard
        .get(&conn_id)
        .is_some_and(|entry| entry.epoch == expected_epoch)
    {
        guard.remove(&conn_id);
    }
}

/// Sink abstraction for the stdout JSON-RPC demultiplexer, enabling deterministic
/// `tokio::io::duplex` async E2E testing without a live Tauri `AppHandle`.
pub(crate) trait DemuxSessionSink: Send + Sync {
    fn is_epoch_active(&self) -> bool;
    fn resolve_rpc_response<'a>(
        &'a self,
        key: String,
        result: Result<Value, AcpRpcError>,
    ) -> BoxFuture<'a, ()>;
    fn write_client_reply<'a>(&'a self, payload: Value) -> BoxFuture<'a, Result<(), String>>;
    fn insert_pending_permission<'a>(
        &'a self,
        req_key: String,
        entry: PendingPermissionEntry,
    ) -> BoxFuture<'a, ()>;
    fn update_config_options<'a>(
        &'a self,
        evt_sid: Option<String>,
        opts: Vec<Value>,
    ) -> BoxFuture<'a, ()>;
    fn resolve_slot_for_session<'a>(
        &'a self,
        _session_id: Option<&'a str>,
    ) -> BoxFuture<'a, Option<String>> {
        Box::pin(async { None })
    }
    fn is_replaying_session_load(&self) -> bool {
        false
    }
    fn emit_event(&self, payload: Value);
    fn on_loop_exit<'a>(&'a self) -> BoxFuture<'a, ()>;
}

async fn handle_demux_rpc_response(msg: &Value, id_val: Value, sink: &dyn DemuxSessionSink) {
    let key = rpc_id_key(&id_val);
    if let Some(rpc_err) = extract_rpc_error(msg) {
        sink.resolve_rpc_response(key, Err(rpc_err)).await;
    } else if let Some(res) = msg.get("result") {
        sink.resolve_rpc_response(key, Ok(res.clone())).await;
    } else {
        log::warn!(
            "[antigravity-acp] malformed JSON-RPC response for id `{key}`: missing both `result` and `error`"
        );
        sink.resolve_rpc_response(
            key,
            Err(AcpRpcError {
                code: -32600,
                message: "Malformed JSON-RPC response: missing both `result` and `error` fields"
                    .to_string(),
            }),
        )
        .await;
    }
}

async fn handle_demux_agent_request(
    id_val: Value,
    method: &str,
    params: Value,
    sink: &dyn DemuxSessionSink,
) -> bool {
    if method != "session/request_permission" {
        // Unsupported client-side method: respond cleanly with JSON-RPC MethodNotFound.
        let err_reply = json!({
            "jsonrpc": "2.0",
            "id": id_val,
            "error": {
                "code": -32601,
                "message": format!("Client does not implement `{method}`"),
            }
        });
        if let Err(err) = sink.write_client_reply(err_reply).await {
            log::error!(
                "[antigravity-acp] aborting demux loop after stdin reply write failure for `{method}`: {err}"
            );
            return true;
        }
        return false;
    }

    if !sink.is_epoch_active() {
        let reply = json!({
            "jsonrpc": "2.0",
            "id": id_val,
            "result": build_permission_response_result(None),
        });
        if let Err(err) = sink.write_client_reply(reply).await {
            log::warn!("[antigravity-acp] failed to write stale-epoch cancellation reply: {err}");
        }
        return true;
    }

    let req_key = rpc_id_key(&id_val);
    let mut info = parse_permission_request(req_key.clone(), &params);
    let perm_sid = (!info.session_id.trim().is_empty()).then_some(info.session_id.trim());
    let resolved_slot = sink.resolve_slot_for_session(perm_sid).await;
    info.slot = resolved_slot.clone();

    if !sink.is_epoch_active() {
        let reply = json!({
            "jsonrpc": "2.0",
            "id": id_val,
            "result": build_permission_response_result(None),
        });
        if let Err(err) = sink.write_client_reply(reply).await {
            log::warn!("[antigravity-acp] failed to write stale-epoch cancellation reply: {err}");
        }
        return true;
    }

    sink.insert_pending_permission(
        req_key,
        PendingPermissionEntry {
            rpc_id: id_val,
            info: info.clone(),
        },
    )
    .await;

    if sink.is_epoch_active() {
        let mut event = json!({
            "kind": "permission_request",
            "permission": info,
        });
        if let Some(slot_name) = resolved_slot {
            if let Some(obj) = event.as_object_mut() {
                obj.insert("slot".to_string(), Value::String(slot_name));
            }
        }
        sink.emit_event(event);
    }

    false
}

async fn handle_demux_session_update(
    params: Value,
    sink: &dyn DemuxSessionSink,
    coalescer: &mut TextDeltaCoalescer,
) -> bool {
    if !sink.is_epoch_active() {
        return true;
    }
    let sanitized_params = sanitize_session_update_params(params);
    let evt_sid = sanitized_params
        .get("sessionId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from);
    // Sync cached configOptions if the server pushes a `config_option_update`
    // using the already-sanitized payload so secrets never enter cached state.
    if let Some(opts) = sanitized_params
        .get("update")
        .and_then(|u| u.get("configOptions"))
        .and_then(Value::as_array)
    {
        coalescer.flush_and_reset_window(sink);
        sink.update_config_options(evt_sid.clone(), opts.clone())
            .await;
    }
    let resolved_slot = sink.resolve_slot_for_session(evt_sid.as_deref()).await;
    if sink.is_epoch_active() {
        let mut event = json!({
            "kind": "session_update",
            "params": sanitized_params,
        });
        if let Some(slot_name) = resolved_slot {
            if let Some(obj) = event.as_object_mut() {
                obj.insert("slot".to_string(), Value::String(slot_name));
            }
        }
        coalescer.push_session_update(event, sink);
    }
    false
}

async fn handle_demux_extension_notification(
    method: &str,
    params: Value,
    sink: &dyn DemuxSessionSink,
) {
    if !sink.is_epoch_active() || sink.is_replaying_session_load() {
        return;
    }
    let sanitized_params = sanitize_rpc_payload(params);
    let evt_sid = sanitized_params
        .get("sessionId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from);
    let resolved_slot = sink.resolve_slot_for_session(evt_sid.as_deref()).await;
    if sink.is_epoch_active() && !sink.is_replaying_session_load() {
        let mut event = json!({
            "kind": "extension_notification",
            "method": method,
            "params": sanitized_params,
        });
        if let Some(slot_name) = resolved_slot {
            if let Some(obj) = event.as_object_mut() {
                obj.insert("slot".to_string(), Value::String(slot_name));
            }
        }
        sink.emit_event(event);
    }
}

/// Core ACP stdout JSON-RPC demultiplexer loop.
///
/// Safety properties:
/// - Enforces a top-of-loop (and post-read / pre-emit) epoch fence so stale connections exit immediately.
/// - Reads lines with a bounded `fill_buf()`/`consume()` reader capped at `max_line_bytes` (16 MiB in prod).
/// - Emits a redacted `protocol_warning` on oversized lines and stays cleanly framed for subsequent lines.
/// - Applies targeted redaction to `tool_call`/`tool_call_update` payloads while leaving prose untouched.
/// - Coalesces rapid consecutive text delta chunks within an 18ms window while preserving strict ordering
///   by flushing buffered text before any control frame, tool call, permission request, RPC response, or EOF.
pub(crate) async fn run_stdout_demux_loop<R, S>(mut reader: R, sink: S, max_line_bytes: usize)
where
    R: AsyncBufRead + Unpin + Send,
    S: DemuxSessionSink,
{
    run_stdout_demux_loop_dyn(&mut reader, &sink, max_line_bytes).await;
}

async fn run_stdout_demux_loop_dyn(
    mut reader: &mut (dyn AsyncBufRead + Unpin + Send),
    sink: &dyn DemuxSessionSink,
    max_line_bytes: usize,
) {
    let mut coalescer = TextDeltaCoalescer::new();

    loop {
        if !sink.is_epoch_active() {
            break;
        }
        let read_res = if coalescer.has_pending() {
            // 通过 `tokio::pin!` 持续轮询同一 `read_bounded_stdout_line` future，
            // 定时器触发 flush 时绝不取消读取，确保分片行缓冲 100% cancel-safe。
            let read_fut = read_bounded_stdout_line(&mut reader, max_line_bytes);
            tokio::pin!(read_fut);
            loop {
                if let Some(deadline) = coalescer.flush_deadline() {
                    tokio::select! {
                        biased;
                        res = &mut read_fut => break res,
                        _ = tokio::time::sleep_until(deadline) => {
                            coalescer.flush(sink);
                        }
                    }
                } else {
                    break read_fut.await;
                }
            }
        } else {
            read_bounded_stdout_line(&mut reader, max_line_bytes).await
        };

        let outcome = match read_res {
            Ok(o) => o,
            Err(e) => {
                coalescer.flush(sink);
                log::debug!("[antigravity-acp stdout read error] {e}");
                break;
            }
        };
        if !sink.is_epoch_active() {
            break;
        }

        let line = match outcome {
            BoundedLineOutcome::Eof => {
                coalescer.flush(sink);
                break;
            }
            BoundedLineOutcome::Oversized { bytes, preview } => {
                coalescer.flush_and_reset_window(sink);
                let redacted_preview = redact_sensitive_text(&preview);
                log::warn!(
                    "[antigravity-acp] dropped oversized stdout line ({bytes} bytes > {max_line_bytes} bytes)"
                );
                sink.emit_event(json!({
                    "kind": "protocol_warning",
                    "code": "oversized_stdout_line",
                    "bytes": bytes,
                    "limitBytes": max_line_bytes,
                    "preview": redacted_preview,
                    "message": format!(
                        "Dropped oversized ACP stdout line ({bytes} bytes exceeds {max_line_bytes}-byte limit)"
                    ),
                }));
                continue;
            }
            BoundedLineOutcome::Line(l) => l,
        };

        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let Ok(msg) = serde_json::from_str::<Value>(trimmed) else {
            let redacted_preview = truncate_chars(&redact_sensitive_text(trimmed), 512);
            log::debug!("[antigravity-acp non-json stdout] {redacted_preview}");
            continue;
        };

        let method_opt = msg.get("method").and_then(Value::as_str);
        let id_opt = msg.get("id").filter(|v| !v.is_null()).cloned();

        let Some(method) = method_opt else {
            if let Some(id_val) = id_opt {
                coalescer.flush_and_reset_window(sink);
                handle_demux_rpc_response(&msg, id_val, sink).await;
            }
            continue;
        };

        let params = msg.get("params").cloned().unwrap_or(Value::Null);
        if let Some(id_val) = id_opt {
            coalescer.flush_and_reset_window(sink);
            if handle_demux_agent_request(id_val, method, params, sink).await {
                break;
            }
        } else if method == "session/update" {
            if handle_demux_session_update(params, sink, &mut coalescer).await {
                break;
            }
        } else {
            coalescer.flush_and_reset_window(sink);
            if method.starts_with("session/") && !sink.is_replaying_session_load() {
                handle_demux_extension_notification(method, params, sink).await;
            }
        }
    }

    sink.on_loop_exit().await;
}

pub(crate) struct ProductionDemuxSink {
    pub(crate) my_slot: AcpRoleSlot,
    pub(crate) my_epoch: u64,
    pub(crate) conn_epoch: Arc<std::sync::atomic::AtomicU64>,
    pub(crate) pending_rpc: PendingRpcMap,
    pub(crate) pending_permissions: PendingPermissionMap,
    pub(crate) stdin: AcpStdinWriter,
    pub(crate) conn: Arc<Mutex<Option<ActiveAcpConnection>>>,
    pub(crate) exit_guard: Arc<std::sync::Mutex<Option<(u64, super::process_tree::ProcessTree)>>>,
    pub(crate) runtime: Arc<SlotRuntime>,
    pub(crate) event_target: AcpEventTarget,
}

impl DemuxSessionSink for ProductionDemuxSink {
    fn is_epoch_active(&self) -> bool {
        self.conn_epoch.load(Ordering::Acquire) == self.my_epoch
    }

    fn resolve_rpc_response<'a>(
        &'a self,
        key: String,
        result: Result<Value, AcpRpcError>,
    ) -> BoxFuture<'a, ()> {
        Box::pin(async move {
            if let Some(tx) = self.pending_rpc.lock().await.remove(&key) {
                let _ = tx.send(result);
            }
        })
    }

    fn write_client_reply<'a>(&'a self, payload: Value) -> BoxFuture<'a, Result<(), String>> {
        Box::pin(async move {
            if let Err(err) = write_jsonrpc_line(&self.stdin, &payload).await {
                let redacted = redact_sensitive_text(&err);
                log::error!(
                    "[antigravity-acp:{slot}] failed to write client reply to stdin: {redacted}",
                    slot = self.my_slot.as_str()
                );
                self.event_target.emit(json!({
                    "kind": "protocol_warning",
                    "slot": self.my_slot.as_str(),
                    "code": "stdin_write_failed",
                    "message": format!("Failed to write ACP client reply to stdin: {redacted}"),
                }));
                return Err(redacted);
            }
            Ok(())
        })
    }

    fn insert_pending_permission<'a>(
        &'a self,
        req_key: String,
        entry: PendingPermissionEntry,
    ) -> BoxFuture<'a, ()> {
        Box::pin(async move {
            let timeout_ms = self.runtime.permission_timeout_ms();
            let req_key_for_timer = req_key.clone();
            self.pending_permissions.lock().await.insert(req_key, entry);

            if timeout_ms > 0 {
                let conn_epoch = Arc::clone(&self.conn_epoch);
                let my_epoch = self.my_epoch;
                let my_slot_name = self.my_slot.as_str().to_string();
                let pending_permissions = Arc::clone(&self.pending_permissions);
                let stdin = Arc::clone(&self.stdin);
                let event_target = self.event_target.clone();
                tokio::spawn(async move {
                    tokio::time::sleep(Duration::from_millis(timeout_ms)).await;
                    if conn_epoch.load(Ordering::Acquire) != my_epoch {
                        return;
                    }
                    let removed = pending_permissions.lock().await.remove(&req_key_for_timer);
                    let Some(timed_out_entry) = removed else {
                        return;
                    };
                    let reply = json!({
                        "jsonrpc": "2.0",
                        "id": timed_out_entry.rpc_id,
                        "result": build_permission_response_result(None),
                    });
                    if let Err(err) = write_jsonrpc_line(&stdin, &reply).await {
                        log::warn!(
                            "[antigravity-acp:{my_slot_name}] failed to write permission timeout cancellation reply: {}",
                            redact_sensitive_text(&err)
                        );
                    }
                    event_target.emit(build_permission_timeout_resolved_event(
                        &req_key_for_timer,
                        Some(timed_out_entry.info.session_id.as_str()),
                        timed_out_entry
                            .info
                            .slot
                            .as_deref()
                            .or(Some(my_slot_name.as_str())),
                    ));
                });
            }
        })
    }

    fn is_replaying_session_load(&self) -> bool {
        self.runtime.is_replaying_session_load()
    }

    fn update_config_options<'a>(
        &'a self,
        evt_sid: Option<String>,
        opts: Vec<Value>,
    ) -> BoxFuture<'a, ()> {
        Box::pin(async move {
            if let Some(active) = self.conn.lock().await.as_mut() {
                if active.epoch == self.my_epoch {
                    apply_config_options_update_to_slots(
                        &mut active.slots,
                        self.my_slot,
                        evt_sid.as_deref(),
                        opts,
                    );
                }
            }
        })
    }

    fn resolve_slot_for_session<'a>(
        &'a self,
        session_id: Option<&'a str>,
    ) -> BoxFuture<'a, Option<String>> {
        Box::pin(async move {
            if !self.is_epoch_active() {
                return None;
            }
            let normalized_sid = session_id.map(str::trim).filter(|s| !s.is_empty());
            let conn_id = Arc::as_ptr(&self.conn) as usize;

            // PERF-B3 快路径：先查轻量 `RwLock<HashMap<String, usize>>`，避免每个流式 token 抢占 `self.conn.lock().await`。
            let cached_slot = {
                let guard = rwlock_read_recover(session_slot_route_cache());
                guard
                    .get(&conn_id)
                    .filter(|entry| entry.epoch == self.my_epoch)
                    .and_then(|entry| match normalized_sid {
                        Some(sid) => entry
                            .session_to_slot
                            .get(sid)
                            .copied()
                            .and_then(slot_from_index),
                        None => entry.has_my_slot.then_some(self.my_slot),
                    })
            };
            if let Some(slot) = cached_slot {
                return Some(slot.as_str().to_string());
            }

            let guard = self.conn.lock().await;
            let active = guard.as_ref()?;
            if active.epoch != self.my_epoch {
                return None;
            }
            sync_slot_session_route_cache(&self.conn, self.my_slot, self.my_epoch, &active.slots);
            resolve_slot_for_session_in_pool(&active.slots, self.my_slot, normalized_sid)
                .map(|slot| slot.as_str().to_string())
        })
    }

    fn emit_event(&self, payload: Value) {
        self.event_target.emit(payload);
    }

    fn on_loop_exit<'a>(&'a self) -> BoxFuture<'a, ()> {
        Box::pin(async move {
            // EOF or epoch fence exit: fail ONLY this connection's waiters and clear ONLY this slot.
            let waiters: Vec<_> = self.pending_rpc.lock().await.drain().collect();
            for (_, tx) in waiters {
                let _ = tx.send(Err(AcpRpcError {
                    code: -32098,
                    message: "agy acp exited unexpectedly".to_string(),
                }));
            }
            self.pending_permissions.lock().await.clear();

            let mut conn_guard = self.conn.lock().await;
            if self.is_epoch_active()
                && conn_guard
                    .as_ref()
                    .is_some_and(|c| c.epoch == self.my_epoch)
            {
                clear_slot_session_route_cache_if_epoch(&self.conn, self.my_epoch);
                let taken = conn_guard.take();
                drop(conn_guard);
                let resumable_meta = taken.and_then(|active| {
                    active
                        .slots
                        .get(&self.my_slot)
                        .map(|sess| ResumableSlotMetadata {
                            slot: self.my_slot.as_str().to_string(),
                            session_id: sess.session_id.clone(),
                            cwd: sess.cwd.clone(),
                            attach_local_mcp: sess.attached_local_mcp,
                            mcp_profile: sess.local_mcp_profile.clone(),
                        })
                });
                if let Some(meta) = resumable_meta.as_ref() {
                    self.runtime.set_resumable(meta.clone());
                } else {
                    self.runtime.clear_resumable();
                }
                self.runtime.set_last_exit_reason(Some("eof".to_string()));
                clear_exit_guard_if_epoch(&self.exit_guard, self.my_epoch);
                let mut evt = json!({
                    "kind": "disconnected",
                    "slot": self.my_slot.as_str(),
                    "reason": "eof",
                });
                if let Some(meta) = resumable_meta {
                    if let Some(obj) = evt.as_object_mut() {
                        obj.insert(
                            "resumableSessionId".to_string(),
                            Value::String(meta.session_id),
                        );
                        obj.insert("cwd".to_string(), Value::String(meta.cwd));
                    }
                }
                self.event_target.emit(evt);
            } else {
                drop(conn_guard);
                clear_exit_guard_if_epoch(&self.exit_guard, self.my_epoch);
            }
        })
    }
}

pub(crate) async fn send_rpc_request(
    stdin: &AcpStdinWriter,
    pending_rpc: &PendingRpcMap,
    id: u64,
    method: &str,
    params: Value,
    timeout: Duration,
) -> Result<Value, AcpRpcError> {
    let key = rpc_id_key(&Value::from(id));
    let (tx, rx) = oneshot::channel();
    pending_rpc.lock().await.insert(key.clone(), tx);

    let req = json!({
        "jsonrpc": "2.0",
        "id": id,
        "method": method,
        "params": params,
    });
    if let Err(err) = write_jsonrpc_line(stdin, &req).await {
        pending_rpc.lock().await.remove(&key);
        return Err(AcpRpcError {
            code: -32099,
            message: err,
        });
    }

    match tokio::time::timeout(timeout, rx).await {
        Ok(Ok(result)) => result,
        Ok(Err(_)) => Err(AcpRpcError {
            code: -32098,
            message: format!("ACP connection closed while awaiting `{method}` response"),
        }),
        Err(_) => {
            pending_rpc.lock().await.remove(&key);
            Err(AcpRpcError {
                code: -32097,
                message: format!("ACP `{method}` timed out after {}s", timeout.as_secs()),
            })
        }
    }
}

pub(crate) fn build_slot_status_snapshot(
    slot_sess: &AcpSlotSession,
    all_pending: &[AcpPendingPermission],
    current_mcp_binding: Option<&LocalMcpBinding>,
) -> AcpSlotStatusSnapshot {
    let slot_name = slot_sess.slot.as_str().to_string();
    let pending_permissions: Vec<AcpPendingPermission> = all_pending
        .iter()
        .filter(|perm| perm.session_id == slot_sess.session_id)
        .cloned()
        .map(|mut perm| {
            if perm.slot.is_none() {
                perm.slot = Some(slot_name.clone());
            }
            perm
        })
        .collect();
    let (local_mcp_stale, local_mcp_stale_reason) =
        compute_local_mcp_staleness(slot_sess.attached_mcp_binding.as_ref(), current_mcp_binding);
    AcpSlotStatusSnapshot {
        slot: slot_name,
        session_id: slot_sess.session_id.clone(),
        cwd: slot_sess.cwd.clone(),
        config_options: slot_sess.config_options.clone(),
        pending_permissions,
        attached_local_mcp: slot_sess.attached_local_mcp,
        local_mcp_scope: slot_sess.local_mcp_scope.clone(),
        effective_mcp_scope: slot_sess.effective_mcp_scope.clone(),
        local_mcp_profile: slot_sess.local_mcp_profile.clone(),
        read_only: slot_sess.slot.is_read_only(),
        in_flight_prompt: slot_sess.in_flight_prompt.load(Ordering::Acquire),
        local_mcp_stale,
        local_mcp_stale_reason: local_mcp_stale_reason.map(String::from),
        parent_code_repo_warning: slot_sess.parent_code_repo_warning.clone(),
    }
}

pub(crate) fn project_pool_status_snapshot(
    base: AcpStatusSnapshot,
    slots: &HashMap<AcpRoleSlot, AcpSlotSession>,
    active_slot: AcpRoleSlot,
    connect_cwd: Option<&str>,
    connect_parent_code_repo_warning: Option<&str>,
    all_pending: &[AcpPendingPermission],
    current_mcp_binding: Option<&LocalMcpBinding>,
) -> AcpStatusSnapshot {
    let mut slot_snapshots: HashMap<String, AcpSlotStatusSnapshot> =
        HashMap::with_capacity(slots.len());
    for slot_key in AcpRoleSlot::ALL {
        if let Some(slot_sess) = slots.get(&slot_key) {
            slot_snapshots.insert(
                slot_key.as_str().to_string(),
                build_slot_status_snapshot(slot_sess, all_pending, current_mcp_binding),
            );
        }
    }

    let active_slot_str = active_slot.as_str().to_string();
    let active_snap = slot_snapshots.get(&active_slot_str).cloned();

    let (
        active_session_id,
        cwd,
        config_options,
        pending_permissions,
        attached_local_mcp,
        local_mcp_scope,
        local_mcp_profile,
        in_flight_prompt,
        local_mcp_stale,
        local_mcp_stale_reason,
        parent_code_repo_warning,
    ) = match active_snap {
        Some(s) => (
            Some(s.session_id),
            Some(s.cwd),
            s.config_options,
            s.pending_permissions,
            s.attached_local_mcp,
            s.local_mcp_scope,
            s.local_mcp_profile,
            s.in_flight_prompt,
            s.local_mcp_stale,
            s.local_mcp_stale_reason,
            s.parent_code_repo_warning,
        ),
        None => (
            None,
            connect_cwd.map(String::from),
            Vec::new(),
            Vec::new(),
            false,
            None,
            None,
            false,
            false,
            None,
            connect_parent_code_repo_warning.map(String::from),
        ),
    };

    AcpStatusSnapshot {
        active_slot: active_slot_str,
        slots: slot_snapshots,
        active_session_id,
        cwd,
        config_options,
        pending_permissions,
        attached_local_mcp,
        local_mcp_scope,
        local_mcp_profile,
        in_flight_prompt,
        local_mcp_stale,
        local_mcp_stale_reason,
        parent_code_repo_warning,
        ..base
    }
}

pub(crate) async fn status_snapshot_from_state(
    state: &AntigravityAcpState,
    current_mcp_binding: Option<&LocalMcpBinding>,
) -> AcpStatusSnapshot {
    let active_slot = state.active_slot();
    let logical = state.pool.logical_connect_config();

    struct ConnMeta {
        binary_path: String,
        agent_name: Option<String>,
        agent_version: Option<String>,
        protocol_version: Option<u64>,
        auth_methods: Vec<AcpAuthMethod>,
        http_mcp_enabled: bool,
        supports_http_mcp: Option<bool>,
        supports_load_session: Option<bool>,
        connect_cwd: Option<String>,
        connect_parent_code_repo_warning: Option<String>,
    }

    let mut conn_metas: HashMap<AcpRoleSlot, ConnMeta> = HashMap::new();
    let mut all_slots: HashMap<AcpRoleSlot, AcpSlotSession> = HashMap::new();
    let mut all_pending: Vec<AcpPendingPermission> = Vec::new();
    let mut resumable_slots: HashMap<String, ResumableSlotMetadata> = HashMap::new();

    for slot in AcpRoleSlot::ALL {
        let container = state.slot_container(slot);
        let resumable = container.runtime.get_resumable();

        let (meta_opt, slot_sessions, slot_pending) = {
            let guard = container.conn.lock().await;
            if let Some(c) = guard.as_ref() {
                let pending: Vec<AcpPendingPermission> = c
                    .pending_permissions
                    .lock()
                    .await
                    .values()
                    .map(|entry| entry.info.clone())
                    .collect();
                let meta = ConnMeta {
                    binary_path: c.binary_path.clone(),
                    agent_name: c.agent_name.clone(),
                    agent_version: c.agent_version.clone(),
                    protocol_version: c.protocol_version,
                    auth_methods: c.auth_methods.clone(),
                    http_mcp_enabled: c.http_mcp_enabled,
                    supports_http_mcp: c.supports_http_mcp,
                    supports_load_session: c.supports_load_session,
                    connect_cwd: c.connect_cwd.clone(),
                    connect_parent_code_repo_warning: c.connect_parent_code_repo_warning.clone(),
                };
                let sessions: Vec<(AcpRoleSlot, AcpSlotSession)> =
                    c.slots.iter().map(|(k, v)| (*k, v.clone())).collect();
                (Some(meta), sessions, pending)
            } else {
                (None, Vec::new(), Vec::new())
            }
        };

        if let Some(meta) = meta_opt {
            conn_metas.insert(slot, meta);
        }
        for (s_key, s_val) in slot_sessions {
            all_slots.insert(s_key, s_val);
        }
        all_pending.extend(slot_pending);
        if let Some(res_meta) = resumable {
            if !all_slots.contains_key(&slot) {
                resumable_slots.insert(slot.as_str().to_string(), res_meta);
            }
        }
    }

    let Some(primary) = conn_metas
        .get(&active_slot)
        .or_else(|| AcpRoleSlot::ALL.iter().find_map(|s| conn_metas.get(s)))
    else {
        return AcpStatusSnapshot {
            active_slot: active_slot.as_str().to_string(),
            resumable_slots,
            ..Default::default()
        };
    };

    let connect_cwd = primary
        .connect_cwd
        .clone()
        .or_else(|| logical.as_ref().and_then(|cfg| cfg.connect_cwd.clone()));
    let connect_warn = primary
        .connect_parent_code_repo_warning
        .clone()
        .or_else(|| {
            logical
                .as_ref()
                .and_then(|cfg| cfg.connect_parent_code_repo_warning.clone())
        });

    let base = AcpStatusSnapshot {
        connected: true,
        binary_path: Some(primary.binary_path.clone()),
        agent_name: primary.agent_name.clone(),
        agent_version: primary.agent_version.clone(),
        protocol_version: primary.protocol_version,
        auth_methods: primary.auth_methods.clone(),
        http_mcp_enabled: primary.http_mcp_enabled,
        supports_http_mcp: primary.supports_http_mcp,
        supports_load_session: primary.supports_load_session,
        ..Default::default()
    };

    let mut snap = project_pool_status_snapshot(
        base,
        &all_slots,
        active_slot,
        connect_cwd.as_deref(),
        connect_warn.as_deref(),
        &all_pending,
        current_mcp_binding,
    );
    snap.resumable_slots = resumable_slots;
    snap
}

pub(crate) fn extract_rpc_error(msg: &Value) -> Option<AcpRpcError> {
    let err = msg.get("error").filter(|v| !v.is_null())?;
    let code = err.get("code").and_then(Value::as_i64).unwrap_or(-32096);
    let message = redact_sensitive_text(
        err.get("message")
            .and_then(Value::as_str)
            .unwrap_or("Unknown ACP error"),
    );
    Some(AcpRpcError { code, message })
}

pub(crate) async fn disconnect_slot_container_with_emitter(
    container: &Arc<SlotConnectionContainer<ActiveAcpConnection>>,
    emit: Option<&(dyn Fn(Value) + Sync)>,
    clear_resumable: bool,
) -> bool {
    container.bump_epoch();
    clear_slot_session_route_cache(&container.conn);
    if clear_resumable {
        container.runtime.clear_resumable();
        container
            .runtime
            .set_last_exit_reason(Some("closed".to_string()));
    }
    let active_opt = container.conn.lock().await.take();

    if let Some(mut active) = active_opt {
        let _ = drain_pending_permissions(&active.pending_permissions, &active.stdin).await;
        // Best-effort ACP `session/close` (`agy 1.5.31+` / `1.6.1+`) before tearing down the process.
        if active.supports_close_session == Some(true) {
            let mut session_ids: Vec<String> = active
                .slots
                .values()
                .map(|s| s.session_id.clone())
                .collect();
            session_ids.sort();
            session_ids.dedup();
            for sid in session_ids {
                let close_id = active.next_id.fetch_add(1, Ordering::Relaxed);
                let payload = json!({
                    "jsonrpc": "2.0",
                    "id": close_id,
                    "method": "session/close",
                    "params": { "sessionId": sid },
                });
                let _ = tokio::time::timeout(
                    Duration::from_millis(200),
                    write_jsonrpc_line(&active.stdin, &payload),
                )
                .await;
            }
        }
        let waiters: Vec<_> = active.pending_rpc.lock().await.drain().collect();
        for (_, tx) in waiters {
            let _ = tx.send(Err(AcpRpcError {
                code: -32098,
                message: "ACP session disconnected".to_string(),
            }));
        }
        clear_exit_guard_if_epoch(&container.exit_guard, active.epoch);
        if let Some(ref mut child) = active.child {
            let _ = child.start_kill();
        }
        if let Some(emit_fn) = emit {
            emit_fn(json!({
                "kind": "disconnected",
                "slot": container.slot.as_str(),
                "reason": "closed",
            }));
        }
        true
    } else {
        clear_exit_guard(&container.exit_guard);
        false
    }
}

pub(crate) async fn disconnect_slot_container(
    container: &Arc<SlotConnectionContainer<ActiveAcpConnection>>,
    event_target: Option<&AcpEventTarget>,
    clear_resumable: bool,
) -> bool {
    match event_target {
        Some(target) => {
            let emit_fn = |payload: Value| target.emit(payload);
            disconnect_slot_container_with_emitter(container, Some(&emit_fn), clear_resumable).await
        }
        None => disconnect_slot_container_with_emitter(container, None, clear_resumable).await,
    }
}

pub(crate) async fn any_slot_connected(state: &AntigravityAcpState) -> bool {
    for container in state.all_containers() {
        if container.conn.lock().await.is_some() {
            return true;
        }
    }
    false
}

pub(crate) async fn disconnect_inner_with_emitter(
    state: &AntigravityAcpState,
    slot: Option<AcpRoleSlot>,
    emit: Option<&(dyn Fn(Value) + Sync)>,
) {
    if let Some(target_slot) = slot {
        disconnect_slot_container_with_emitter(state.slot_container(target_slot), emit, true).await;
        state.pool.refresh_cooldown.clear(target_slot);
        if !any_slot_connected(state).await {
            state.pool.set_logical_connect_config(None);
        }
        return;
    }

    state.pool.set_logical_connect_config(None);
    state.pool.refresh_cooldown.clear_all();
    state.set_active_slot(AcpRoleSlot::Writer);
    let mut any_closed = false;
    for container in state.all_containers() {
        if disconnect_slot_container_with_emitter(container, None, true).await {
            any_closed = true;
        }
    }
    if any_closed {
        if let Some(emit_fn) = emit {
            emit_fn(json!({ "kind": "disconnected", "reason": "closed" }));
        }
    }
}

pub(crate) type RunningConnectionFuture<'a> =
    Pin<Box<dyn Future<Output = Option<(u16, String, LocalMcpBinding)>> + Send + 'a>>;

pub(crate) trait McpAttachmentSource: Sync {
    fn running_binding_fingerprint<'a>(
        &'a self,
    ) -> Pin<Box<dyn Future<Output = Option<LocalMcpBinding>> + Send + 'a>>;

    fn running_connection_info_with_binding(
        &self,
        profile: ToolProfile,
    ) -> RunningConnectionFuture<'_>;

    /// 返回同进程嵌入式 ACP 专属随机通道密钥（用于常量时间验证 `X-Niko-Client-Channel: acp-embedded`）。
    fn embedded_channel_secret(&self) -> Option<String> {
        None
    }
}

impl McpAttachmentSource for McpServerHandle {
    fn running_binding_fingerprint<'a>(
        &'a self,
    ) -> Pin<Box<dyn Future<Output = Option<LocalMcpBinding>> + Send + 'a>> {
        Box::pin(McpServerHandle::running_binding_fingerprint(self))
    }

    fn running_connection_info_with_binding(
        &self,
        profile: ToolProfile,
    ) -> RunningConnectionFuture<'_> {
        Box::pin(McpServerHandle::running_connection_info_with_binding_for_profile(self, profile))
    }

    fn embedded_channel_secret(&self) -> Option<String> {
        McpServerHandle::embedded_channel_secret(self)
    }
}

#[cfg(test)]
#[path = "antigravity_acp_demux_tests.rs"]
mod tests;
