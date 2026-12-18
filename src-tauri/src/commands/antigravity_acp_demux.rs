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
    compute_local_mcp_staleness, drain_pending_permissions, parse_permission_request,
    resolve_slot_for_session_in_pool, rpc_id_key, write_jsonrpc_line,
};
use super::antigravity_acp_resilience::{
    clear_slot_exit_guard as clear_exit_guard,
    clear_slot_exit_guard_if_epoch as clear_exit_guard_if_epoch, ResumableSlotMetadata,
    SlotConnectionContainer, SlotRuntime,
};
use super::antigravity_acp_sanitize::{
    read_bounded_stdout_line, redact_sensitive_text, sanitize_session_update_params,
    truncate_chars, BoundedLineOutcome,
};
use super::antigravity_acp_types::{
    AcpAuthMethod, AcpEventTarget, AcpPendingPermission, AcpRoleSlot, AcpRpcError, AcpSlotSession,
    AcpSlotStatusSnapshot, AcpStatusSnapshot, AcpStdinWriter, ActiveAcpConnection,
    AntigravityAcpState, PendingPermissionEntry, PendingPermissionMap, PendingRpcMap,
};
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
    let mut guard = session_slot_route_cache()
        .write()
        .unwrap_or_else(|e| e.into_inner());
    guard.insert(conn_id, entry);
}

/// 清理指定连接容器的路由缓存（断连时调用）。
pub(crate) fn clear_slot_session_route_cache(conn: &Arc<Mutex<Option<ActiveAcpConnection>>>) {
    let conn_id = Arc::as_ptr(conn) as usize;
    let mut guard = session_slot_route_cache()
        .write()
        .unwrap_or_else(|e| e.into_inner());
    guard.remove(&conn_id);
}

fn clear_slot_session_route_cache_if_epoch(
    conn: &Arc<Mutex<Option<ActiveAcpConnection>>>,
    expected_epoch: u64,
) {
    let conn_id = Arc::as_ptr(conn) as usize;
    let mut guard = session_slot_route_cache()
        .write()
        .unwrap_or_else(|e| e.into_inner());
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
    fn emit_event(&self, payload: Value);
    fn on_loop_exit<'a>(&'a self) -> BoxFuture<'a, ()>;
}

async fn handle_demux_rpc_response<S: DemuxSessionSink>(msg: &Value, id_val: Value, sink: &S) {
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

async fn handle_demux_agent_request<S: DemuxSessionSink>(
    id_val: Value,
    method: &str,
    params: Value,
    sink: &S,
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

async fn handle_demux_session_update<S: DemuxSessionSink>(
    params: Value,
    sink: &S,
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
    R: AsyncBufRead + Unpin,
    S: DemuxSessionSink,
{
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
                            coalescer.flush(&sink);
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
                coalescer.flush(&sink);
                log::debug!("[antigravity-acp stdout read error] {e}");
                break;
            }
        };
        if !sink.is_epoch_active() {
            break;
        }

        let line = match outcome {
            BoundedLineOutcome::Eof => {
                coalescer.flush(&sink);
                break;
            }
            BoundedLineOutcome::Oversized { bytes, preview } => {
                coalescer.flush_and_reset_window(&sink);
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
                coalescer.flush_and_reset_window(&sink);
                handle_demux_rpc_response(&msg, id_val, &sink).await;
            }
            continue;
        };

        let params = msg.get("params").cloned().unwrap_or(Value::Null);
        if let Some(id_val) = id_opt {
            coalescer.flush_and_reset_window(&sink);
            if handle_demux_agent_request(id_val, method, params, &sink).await {
                break;
            }
        } else if method == "session/update" {
            if handle_demux_session_update(params, &sink, &mut coalescer).await {
                break;
            }
        } else {
            coalescer.flush_and_reset_window(&sink);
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
            self.pending_permissions.lock().await.insert(req_key, entry);
        })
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
                let guard = session_slot_route_cache()
                    .read()
                    .unwrap_or_else(|e| e.into_inner());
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

    if conn_metas.is_empty() {
        return AcpStatusSnapshot {
            active_slot: active_slot.as_str().to_string(),
            resumable_slots,
            ..Default::default()
        };
    }

    let Some(primary) = conn_metas
        .get(&active_slot)
        .or_else(|| AcpRoleSlot::ALL.iter().find_map(|s| conn_metas.get(s)))
        .or_else(|| conn_metas.values().next())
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

pub(crate) async fn disconnect_slot_container(
    container: &Arc<SlotConnectionContainer<ActiveAcpConnection>>,
    event_target: Option<&AcpEventTarget>,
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
        if let Some(target) = event_target {
            target.emit(json!({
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

pub(crate) async fn any_slot_connected(state: &AntigravityAcpState) -> bool {
    for container in state.all_containers() {
        if container.conn.lock().await.is_some() {
            return true;
        }
    }
    false
}

pub(crate) async fn disconnect_inner(
    state: &AntigravityAcpState,
    slot: Option<AcpRoleSlot>,
    event_target: Option<&AcpEventTarget>,
) {
    if let Some(target_slot) = slot {
        disconnect_slot_container(state.slot_container(target_slot), event_target, true).await;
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
        if disconnect_slot_container(container, None, true).await {
            any_closed = true;
        }
    }
    if any_closed {
        if let Some(target) = event_target {
            target.emit(json!({ "kind": "disconnected", "reason": "closed" }));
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
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicBool, AtomicU64};
    use tokio::io::BufReader;

    struct DefW2064TestSink {
        resolved: Arc<Mutex<HashMap<String, Result<Value, AcpRpcError>>>>,
        reply_error: Option<String>,
        exit_called: Arc<AtomicBool>,
    }

    impl DemuxSessionSink for DefW2064TestSink {
        fn is_epoch_active(&self) -> bool {
            true
        }

        fn resolve_rpc_response<'a>(
            &'a self,
            key: String,
            result: Result<Value, AcpRpcError>,
        ) -> BoxFuture<'a, ()> {
            Box::pin(async move {
                self.resolved.lock().await.insert(key, result);
            })
        }

        fn write_client_reply<'a>(&'a self, _payload: Value) -> BoxFuture<'a, Result<(), String>> {
            Box::pin(async move {
                if let Some(err) = &self.reply_error {
                    Err(err.clone())
                } else {
                    Ok(())
                }
            })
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

        fn emit_event(&self, _payload: Value) {}

        fn on_loop_exit<'a>(&'a self) -> BoxFuture<'a, ()> {
            Box::pin(async move {
                self.exit_called.store(true, Ordering::Release);
            })
        }
    }

    #[tokio::test]
    async fn def_w2_064_rpc_response_missing_result_and_error_returns_protocol_error() {
        let resolved = Arc::new(Mutex::new(HashMap::new()));
        let exit_called = Arc::new(AtomicBool::new(false));
        let sink = DefW2064TestSink {
            resolved: Arc::clone(&resolved),
            reply_error: None,
            exit_called: Arc::clone(&exit_called),
        };
        let payload = concat!(
            "{\"jsonrpc\":\"2.0\",\"id\":1}\n",
            "{\"jsonrpc\":\"2.0\",\"id\":2,\"result\":null}\n"
        );
        run_stdout_demux_loop(BufReader::new(payload.as_bytes()), sink, 64 * 1024).await;

        let map = resolved.lock().await;
        let err = map
            .get("n:1")
            .expect("id 1 resolved")
            .as_ref()
            .expect_err("missing result and error must fail");
        assert_eq!(err.code, -32600);
        assert!(err.message.contains("missing both `result` and `error`"));

        let ok_null = map
            .get("n:2")
            .expect("id 2 resolved")
            .as_ref()
            .expect("explicit result:null stays Ok");
        assert_eq!(ok_null, &Value::Null);
        assert!(exit_called.load(Ordering::Acquire));
    }

    #[tokio::test]
    async fn def_w2_064_broken_stdin_client_reply_aborts_demux_loop() {
        let resolved = Arc::new(Mutex::new(HashMap::new()));
        let exit_called = Arc::new(AtomicBool::new(false));
        let sink = DefW2064TestSink {
            resolved: Arc::clone(&resolved),
            reply_error: Some("broken pipe".to_string()),
            exit_called: Arc::clone(&exit_called),
        };
        let payload = concat!(
            "{\"jsonrpc\":\"2.0\",\"id\":7,\"method\":\"client/unsupported\",\"params\":{}}\n",
            "{\"jsonrpc\":\"2.0\",\"id\":8,\"result\":{\"ok\":true}}\n"
        );
        run_stdout_demux_loop(BufReader::new(payload.as_bytes()), sink, 64 * 1024).await;

        assert!(
            exit_called.load(Ordering::Acquire),
            "on_loop_exit must run on broken stdin write"
        );
        assert!(
            !resolved.lock().await.contains_key("n:8"),
            "subsequent lines must not be processed after broken stdin abort"
        );
    }

    #[tokio::test]
    async fn def_w2_064_production_demux_sink_write_client_reply_propagates_broken_pipe() {
        let (client_tx, server_rx) = tokio::io::duplex(64);
        drop(server_rx);
        let events = Arc::new(std::sync::Mutex::new(Vec::new()));
        let sink = ProductionDemuxSink {
            my_slot: AcpRoleSlot::Writer,
            my_epoch: 1,
            conn_epoch: Arc::new(AtomicU64::new(1)),
            pending_rpc: Arc::new(Mutex::new(HashMap::new())),
            pending_permissions: Arc::new(Mutex::new(HashMap::new())),
            stdin: Arc::new(Mutex::new(
                Box::new(client_tx) as Box<dyn tokio::io::AsyncWrite + Send + Unpin>
            )),
            conn: Arc::new(Mutex::new(None)),
            exit_guard: Arc::new(std::sync::Mutex::new(None)),
            runtime: Arc::new(SlotRuntime::default()),
            event_target: AcpEventTarget::TestSink(Arc::clone(&events)),
        };

        let err = sink
            .write_client_reply(json!({ "jsonrpc": "2.0", "id": 1, "result": {} }))
            .await
            .expect_err("broken stdin pipe must return Err");
        assert!(!err.is_empty());

        let emitted = events.lock().unwrap();
        assert!(emitted.iter().any(|e| {
            e.get("kind").and_then(Value::as_str) == Some("protocol_warning")
                && e.get("code").and_then(Value::as_str) == Some("stdin_write_failed")
        }));
    }

    #[tokio::test]
    async fn perf_b3_text_delta_coalescer_merges_window_and_flushes_before_control() {
        struct RecordingSink {
            events: Arc<std::sync::Mutex<Vec<Value>>>,
        }
        impl DemuxSessionSink for RecordingSink {
            fn is_epoch_active(&self) -> bool {
                true
            }
            fn resolve_rpc_response<'a>(
                &'a self,
                _key: String,
                _result: Result<Value, AcpRpcError>,
            ) -> BoxFuture<'a, ()> {
                Box::pin(async {})
            }
            fn write_client_reply<'a>(
                &'a self,
                _payload: Value,
            ) -> BoxFuture<'a, Result<(), String>> {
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

        let events = Arc::new(std::sync::Mutex::new(Vec::new()));
        let sink = RecordingSink {
            events: Arc::clone(&events),
        };
        let mut coalescer = TextDeltaCoalescer::new();
        let t0 = tokio::time::Instant::now();

        let mk_chunk = |kind: &str, text: &str| {
            json!({
                "kind": "session_update",
                "slot": "writer",
                "params": {
                    "sessionId": "s1",
                    "update": {
                        "sessionUpdate": kind,
                        "content": { "type": "text", "text": text }
                    }
                }
            })
        };

        // 首分片零延迟立即发射；窗口内后续 3 个分片合并为 1 条事件
        coalescer.push_session_update_at(mk_chunk("agent_message_chunk", "A"), &sink, t0);
        coalescer.push_session_update_at(
            mk_chunk("agent_message_chunk", "B"),
            &sink,
            t0 + Duration::from_millis(2),
        );
        coalescer.push_session_update_at(
            mk_chunk("agent_message_chunk", "C"),
            &sink,
            t0 + Duration::from_millis(5),
        );
        coalescer.push_session_update_at(
            mk_chunk("agent_message_chunk", "D"),
            &sink,
            t0 + Duration::from_millis(9),
        );
        // 工具调用帧必须先 flush 已聚合文本 "BCD" 再发射工具事件
        coalescer.push_session_update_at(
            json!({
                "kind": "session_update",
                "slot": "writer",
                "params": {
                    "sessionId": "s1",
                    "update": { "sessionUpdate": "tool_call", "toolCallId": "tc-1" }
                }
            }),
            &sink,
            t0 + Duration::from_millis(10),
        );

        let recorded = events.lock().unwrap().clone();
        assert_eq!(recorded.len(), 3);
        assert_eq!(
            recorded[0]["params"]["update"]["content"]["text"],
            json!("A")
        );
        assert_eq!(
            recorded[1]["params"]["update"]["content"]["text"],
            json!("BCD")
        );
        assert_eq!(
            recorded[2]["params"]["update"]["sessionUpdate"],
            json!("tool_call")
        );
    }

    #[tokio::test]
    async fn perf_b3_session_route_cache_resolves_slot_without_locking_conn() {
        let (client_tx, _server_rx) = tokio::io::duplex(64);
        let conn: Arc<Mutex<Option<ActiveAcpConnection>>> = Arc::new(Mutex::new(None));
        let mut slots = HashMap::new();
        slots.insert(
            AcpRoleSlot::Writer,
            AcpSlotSession {
                slot: AcpRoleSlot::Writer,
                session_id: "sess-fast-route".to_string(),
                cwd: "/novel".to_string(),
                config_options: Vec::new(),
                attached_local_mcp: false,
                local_mcp_scope: None,
                effective_mcp_scope: None,
                local_mcp_profile: None,
                allow_full_legacy: false,
                attached_mcp_binding: None,
                parent_code_repo_warning: None,
                extra_mcp_servers: Vec::new(),
                in_flight_prompt: Arc::new(AtomicBool::new(false)),
            },
        );
        sync_slot_session_route_cache(&conn, AcpRoleSlot::Writer, 7, &slots);

        let sink = ProductionDemuxSink {
            my_slot: AcpRoleSlot::Writer,
            my_epoch: 7,
            conn_epoch: Arc::new(AtomicU64::new(7)),
            pending_rpc: Arc::new(Mutex::new(HashMap::new())),
            pending_permissions: Arc::new(Mutex::new(HashMap::new())),
            stdin: Arc::new(Mutex::new(
                Box::new(client_tx) as Box<dyn tokio::io::AsyncWrite + Send + Unpin>
            )),
            conn: Arc::clone(&conn),
            exit_guard: Arc::new(std::sync::Mutex::new(None)),
            runtime: Arc::new(SlotRuntime::default()),
            event_target: AcpEventTarget::TestSink(Arc::new(std::sync::Mutex::new(Vec::new()))),
        };

        // 持有重型异步 conn 锁时，快路径仍可无阻塞解析出 slot
        let _hold_conn = conn.lock().await;
        assert_eq!(
            sink.resolve_slot_for_session(Some("sess-fast-route")).await,
            Some("writer".to_string())
        );
        assert_eq!(
            sink.resolve_slot_for_session(None).await,
            Some("writer".to_string())
        );
        drop(_hold_conn);
        clear_slot_session_route_cache(&conn);
    }

    #[tokio::test]
    async fn disc_005_demux_rpc_and_permission_ids_do_not_collide_between_number_and_string() {
        struct CollisionCheckSink {
            resolved: Arc<Mutex<HashMap<String, Result<Value, AcpRpcError>>>>,
            perms: PendingPermissionMap,
        }
        impl DemuxSessionSink for CollisionCheckSink {
            fn is_epoch_active(&self) -> bool {
                true
            }
            fn resolve_rpc_response<'a>(
                &'a self,
                key: String,
                result: Result<Value, AcpRpcError>,
            ) -> BoxFuture<'a, ()> {
                Box::pin(async move {
                    self.resolved.lock().await.insert(key, result);
                })
            }
            fn write_client_reply<'a>(
                &'a self,
                _payload: Value,
            ) -> BoxFuture<'a, Result<(), String>> {
                Box::pin(async { Ok(()) })
            }
            fn insert_pending_permission<'a>(
                &'a self,
                req_key: String,
                entry: PendingPermissionEntry,
            ) -> BoxFuture<'a, ()> {
                Box::pin(async move {
                    self.perms.lock().await.insert(req_key, entry);
                })
            }
            fn update_config_options<'a>(
                &'a self,
                _evt_sid: Option<String>,
                _opts: Vec<Value>,
            ) -> BoxFuture<'a, ()> {
                Box::pin(async {})
            }
            fn emit_event(&self, _payload: Value) {}
            fn on_loop_exit<'a>(&'a self) -> BoxFuture<'a, ()> {
                Box::pin(async {})
            }
        }

        let resolved = Arc::new(Mutex::new(HashMap::new()));
        let perms: PendingPermissionMap = Arc::new(Mutex::new(HashMap::new()));
        let sink = CollisionCheckSink {
            resolved: Arc::clone(&resolved),
            perms: Arc::clone(&perms),
        };
        let payload = concat!(
            "{\"jsonrpc\":\"2.0\",\"id\":1,\"result\":{\"kind\":\"num\"}}\n",
            "{\"jsonrpc\":\"2.0\",\"id\":\"1\",\"result\":{\"kind\":\"str\"}}\n",
            "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"session/request_permission\",\"params\":{\"sessionId\":\"s1\",\"title\":\"Num perm\"}}\n",
            "{\"jsonrpc\":\"2.0\",\"id\":\"1\",\"method\":\"session/request_permission\",\"params\":{\"sessionId\":\"s1\",\"title\":\"Str perm\"}}\n"
        );
        run_stdout_demux_loop(BufReader::new(payload.as_bytes()), sink, 64 * 1024).await;

        let rpc_map = resolved.lock().await;
        assert_eq!(rpc_map.len(), 2);
        assert_eq!(
            rpc_map["n:1"].as_ref().unwrap()["kind"],
            json!("num"),
            "numeric id=1 must resolve under n:1"
        );
        assert_eq!(
            rpc_map["s:1"].as_ref().unwrap()["kind"],
            json!("str"),
            "string id=\"1\" must resolve under s:1"
        );

        let perm_map = perms.lock().await;
        assert_eq!(
            perm_map.len(),
            2,
            "numeric and string permission ids must coexist"
        );
        assert_eq!(perm_map["n:1"].rpc_id, json!(1));
        assert_eq!(perm_map["n:1"].info.request_id, "n:1");
        assert_eq!(perm_map["n:1"].info.title, "Num perm");
        assert_eq!(perm_map["s:1"].rpc_id, json!("1"));
        assert_eq!(perm_map["s:1"].info.request_id, "s:1");
        assert_eq!(perm_map["s:1"].info.title, "Str perm");
    }
}
