use std::collections::{HashSet, VecDeque};
use std::pin::Pin;
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize};
use std::task::{Context, Poll};

use tokio::io::{AsyncBufRead, AsyncRead, AsyncWriteExt, BufReader, ReadBuf};

use super::super::antigravity_acp_resilience::LogicalConnectConfig;
use super::*;

fn make_slot_session(slot: AcpRoleSlot, session_id: &str) -> AcpSlotSession {
    AcpSlotSession {
        slot,
        session_id: session_id.to_string(),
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
        current_mode: None,
        additional_dirs: Vec::new(),
        in_flight_prompt: Arc::new(AtomicBool::new(false)),
    }
}

fn make_active_conn(
    slot: AcpRoleSlot,
    epoch: u64,
    stdin_tx: tokio::io::DuplexStream,
    slots: HashMap<AcpRoleSlot, AcpSlotSession>,
    connect_cwd: Option<String>,
    connect_warn: Option<String>,
) -> (ActiveAcpConnection, PendingRpcMap, PendingPermissionMap) {
    let pending_rpc: PendingRpcMap = Arc::new(Mutex::new(HashMap::new()));
    let pending_permissions: PendingPermissionMap = Arc::new(Mutex::new(HashMap::new()));
    let conn = ActiveAcpConnection {
        epoch,
        child: None,
        stdin: Arc::new(Mutex::new(
            Box::new(stdin_tx) as Box<dyn tokio::io::AsyncWrite + Send + Unpin>
        )),
        next_id: AtomicU64::new(10),
        pending_rpc: Arc::clone(&pending_rpc),
        pending_permissions: Arc::clone(&pending_permissions),
        binary_path: "agy".to_string(),
        agent_name: Some("Antigravity ACP".to_string()),
        agent_version: Some("1.6.0".to_string()),
        protocol_version: Some(1),
        auth_methods: Vec::new(),
        slots,
        active_slot: slot,
        resetting_slots: Arc::new(std::sync::Mutex::new(HashSet::new())),
        connect_cwd,
        connect_parent_code_repo_warning: connect_warn,
        http_mcp_enabled: false,
        supports_http_mcp: Some(true),
        supports_load_session: Some(true),
        supports_close_session: None,
        supports_image_prompt: None,
        supports_list_sessions: None,
        supports_fork_session: None,
        supports_additional_directories: None,
        additional_dirs: Vec::new(),
        selected_agent: None,
        sandbox: false,
        stderr_ring: Arc::new(Mutex::new(VecDeque::new())),
    };
    (conn, pending_rpc, pending_permissions)
}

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
        make_slot_session(AcpRoleSlot::Writer, "sess-fast-route"),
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
        fn write_client_reply<'a>(&'a self, _payload: Value) -> BoxFuture<'a, Result<(), String>> {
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

// ── New comprehensive coverage tests for antigravity_acp_demux.rs ──

#[test]
fn slot_index_round_trip_and_out_of_range_returns_none() {
    for slot in AcpRoleSlot::ALL {
        let idx = slot_to_index(slot);
        assert_eq!(slot_from_index(idx), Some(slot));
    }
    assert_eq!(slot_from_index(3), None);
    assert_eq!(slot_from_index(usize::MAX), None);
}

#[test]
fn route_cache_clear_if_epoch_only_removes_matching_epoch() {
    let conn: Arc<Mutex<Option<ActiveAcpConnection>>> = Arc::new(Mutex::new(None));
    let conn_id = Arc::as_ptr(&conn) as usize;
    let mut slots = HashMap::new();
    slots.insert(
        AcpRoleSlot::Reviewer,
        make_slot_session(AcpRoleSlot::Reviewer, "sess-rev-cache"),
    );
    sync_slot_session_route_cache(&conn, AcpRoleSlot::Reviewer, 42, &slots);

    // Mismatched epoch must leave entry intact.
    clear_slot_session_route_cache_if_epoch(&conn, 41);
    assert!(rwlock_read_recover(session_slot_route_cache()).contains_key(&conn_id));

    // Matching epoch removes entry.
    clear_slot_session_route_cache_if_epoch(&conn, 42);
    assert!(!rwlock_read_recover(session_slot_route_cache()).contains_key(&conn_id));

    // Repeating on missing entry is a safe no-op.
    clear_slot_session_route_cache_if_epoch(&conn, 42);
}

#[tokio::test]
async fn demux_sink_default_resolve_slot_for_session_returns_none() {
    let sink = DefW2064TestSink {
        resolved: Arc::new(Mutex::new(HashMap::new())),
        reply_error: None,
        exit_called: Arc::new(AtomicBool::new(false)),
    };
    assert_eq!(sink.resolve_slot_for_session(Some("s1")).await, None);
    assert_eq!(sink.resolve_slot_for_session(None).await, None);
}

#[tokio::test]
async fn demux_agent_request_stale_epoch_before_and_after_resolve_writes_cancel_and_exits() {
    struct ScriptedEpochSink {
        active_checks: Arc<AtomicUsize>,
        active_sequence: Vec<bool>,
        reply_error: Option<String>,
        replies: Arc<Mutex<Vec<Value>>>,
        events: Arc<std::sync::Mutex<Vec<Value>>>,
        resolved_slot: Option<String>,
    }

    impl DemuxSessionSink for ScriptedEpochSink {
        fn is_epoch_active(&self) -> bool {
            let idx = self.active_checks.fetch_add(1, Ordering::AcqRel);
            self.active_sequence.get(idx).copied().unwrap_or(false)
        }
        fn resolve_rpc_response<'a>(
            &'a self,
            _key: String,
            _result: Result<Value, AcpRpcError>,
        ) -> BoxFuture<'a, ()> {
            Box::pin(async {})
        }
        fn write_client_reply<'a>(&'a self, payload: Value) -> BoxFuture<'a, Result<(), String>> {
            Box::pin(async move {
                self.replies.lock().await.push(payload);
                match &self.reply_error {
                    Some(err) => Err(err.clone()),
                    None => Ok(()),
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
        fn resolve_slot_for_session<'a>(
            &'a self,
            _session_id: Option<&'a str>,
        ) -> BoxFuture<'a, Option<String>> {
            Box::pin(async move { self.resolved_slot.clone() })
        }
        fn emit_event(&self, payload: Value) {
            self.events.lock().unwrap().push(payload);
        }
        fn on_loop_exit<'a>(&'a self) -> BoxFuture<'a, ()> {
            Box::pin(async {})
        }
    }

    // 1) Stale BEFORE resolve (Ok write)
    let replies = Arc::new(Mutex::new(Vec::new()));
    let events = Arc::new(std::sync::Mutex::new(Vec::new()));
    let sink1 = ScriptedEpochSink {
        active_checks: Arc::new(AtomicUsize::new(0)),
        active_sequence: vec![false],
        reply_error: None,
        replies: Arc::clone(&replies),
        events: Arc::clone(&events),
        resolved_slot: Some("writer".to_string()),
    };
    assert!(
        handle_demux_agent_request(
            json!(10),
            "session/request_permission",
            json!({ "sessionId": "s1" }),
            &sink1,
        )
        .await
    );
    assert_eq!(replies.lock().await.len(), 1);
    assert_eq!(
        replies.lock().await[0]["result"]["outcome"]["outcome"],
        json!("cancelled")
    );

    // 2) Stale BEFORE resolve (Err write)
    let sink2 = ScriptedEpochSink {
        active_checks: Arc::new(AtomicUsize::new(0)),
        active_sequence: vec![false],
        reply_error: Some("pipe closed".to_string()),
        replies: Arc::new(Mutex::new(Vec::new())),
        events: Arc::new(std::sync::Mutex::new(Vec::new())),
        resolved_slot: Some("writer".to_string()),
    };
    assert!(
        handle_demux_agent_request(
            json!(11),
            "session/request_permission",
            json!({ "sessionId": "s1" }),
            &sink2,
        )
        .await
    );

    // 3) Active before resolve, stale AFTER resolve (Ok write)
    let replies3 = Arc::new(Mutex::new(Vec::new()));
    let sink3 = ScriptedEpochSink {
        active_checks: Arc::new(AtomicUsize::new(0)),
        active_sequence: vec![true, false],
        reply_error: None,
        replies: Arc::clone(&replies3),
        events: Arc::new(std::sync::Mutex::new(Vec::new())),
        resolved_slot: Some("reviewer".to_string()),
    };
    assert!(
        handle_demux_agent_request(
            json!(12),
            "session/request_permission",
            json!({ "sessionId": "s1" }),
            &sink3,
        )
        .await
    );
    assert_eq!(replies3.lock().await.len(), 1);

    // 4) Active before resolve, stale AFTER resolve (Err write)
    let sink4 = ScriptedEpochSink {
        active_checks: Arc::new(AtomicUsize::new(0)),
        active_sequence: vec![true, false],
        reply_error: Some("pipe closed".to_string()),
        replies: Arc::new(Mutex::new(Vec::new())),
        events: Arc::new(std::sync::Mutex::new(Vec::new())),
        resolved_slot: Some("reviewer".to_string()),
    };
    assert!(
        handle_demux_agent_request(
            json!(13),
            "session/request_permission",
            json!({ "sessionId": "s1" }),
            &sink4,
        )
        .await
    );

    // 5) Active throughout -> inserts slot into emitted permission_request event.
    let events5 = Arc::new(std::sync::Mutex::new(Vec::new()));
    let sink5 = ScriptedEpochSink {
        active_checks: Arc::new(AtomicUsize::new(0)),
        active_sequence: vec![true, true, true],
        reply_error: None,
        replies: Arc::new(Mutex::new(Vec::new())),
        events: Arc::clone(&events5),
        resolved_slot: Some("architect".to_string()),
    };
    assert!(
        !handle_demux_agent_request(
            json!(14),
            "session/request_permission",
            json!({ "sessionId": "s1", "title": "Need ok" }),
            &sink5,
        )
        .await
    );
    let emitted = events5.lock().unwrap();
    assert_eq!(emitted.len(), 1);
    assert_eq!(emitted[0]["kind"], json!("permission_request"));
    assert_eq!(emitted[0]["slot"], json!("architect"));
}

#[tokio::test]
async fn demux_session_update_handles_stale_epoch_and_attaches_slot() {
    struct SlotUpdateSink {
        active: bool,
        events: Arc<std::sync::Mutex<Vec<Value>>>,
        exit_called: Arc<AtomicBool>,
    }
    impl DemuxSessionSink for SlotUpdateSink {
        fn is_epoch_active(&self) -> bool {
            self.active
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
        fn resolve_slot_for_session<'a>(
            &'a self,
            _session_id: Option<&'a str>,
        ) -> BoxFuture<'a, Option<String>> {
            Box::pin(async { Some("reviewer".to_string()) })
        }
        fn emit_event(&self, payload: Value) {
            self.events.lock().unwrap().push(payload);
        }
        fn on_loop_exit<'a>(&'a self) -> BoxFuture<'a, ()> {
            Box::pin(async move {
                self.exit_called.store(true, Ordering::Release);
            })
        }
    }

    // Stale epoch directly in handle_demux_session_update
    let mut coalescer = TextDeltaCoalescer::new();
    let stale_sink = SlotUpdateSink {
        active: false,
        events: Arc::new(std::sync::Mutex::new(Vec::new())),
        exit_called: Arc::new(AtomicBool::new(false)),
    };
    assert!(handle_demux_session_update(json!({}), &stale_sink, &mut coalescer).await);

    // Active epoch attaches slot to session_update event.
    let events = Arc::new(std::sync::Mutex::new(Vec::new()));
    let live_sink = SlotUpdateSink {
        active: true,
        events: Arc::clone(&events),
        exit_called: Arc::new(AtomicBool::new(false)),
    };
    assert!(
        !handle_demux_session_update(
            json!({
                "sessionId": "s1",
                "update": {
                    "sessionUpdate": "agent_message_chunk",
                    "content": { "type": "text", "text": "hello" }
                }
            }),
            &live_sink,
            &mut coalescer,
        )
        .await
    );
    let recorded = events.lock().unwrap();
    assert_eq!(recorded.len(), 1);
    assert_eq!(recorded[0]["slot"], json!("reviewer"));
    assert_eq!(recorded[0]["kind"], json!("session_update"));
}

#[tokio::test]
async fn run_stdout_demux_loop_handles_blank_nonjson_ignored_control_oversized_and_timer_flush() {
    struct EventSink {
        events: Arc<std::sync::Mutex<Vec<Value>>>,
        exit_called: Arc<AtomicBool>,
    }
    impl DemuxSessionSink for EventSink {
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
            Box::pin(async move {
                self.exit_called.store(true, Ordering::Release);
            })
        }
    }

    let events = Arc::new(std::sync::Mutex::new(Vec::new()));
    let exit_called = Arc::new(AtomicBool::new(false));
    let sink = EventSink {
        events: Arc::clone(&events),
        exit_called: Arc::clone(&exit_called),
    };
    let (mut tx, rx) = tokio::io::duplex(4096);
    let task = tokio::spawn(async move {
        run_stdout_demux_loop(BufReader::new(rx), sink, 180).await;
    });

    // Chunk 1 emits immediately; chunk 2 is buffered and flushed by the coalescer timer branch.
    let chunk_a = json!({
        "jsonrpc": "2.0",
        "method": "session/update",
        "params": {
            "sessionId": "s1",
            "update": { "sessionUpdate": "agent_message_chunk", "content": { "type": "text", "text": "A" } }
        }
    });
    let chunk_b = json!({
        "jsonrpc": "2.0",
        "method": "session/update",
        "params": {
            "sessionId": "s1",
            "update": { "sessionUpdate": "agent_message_chunk", "content": { "type": "text", "text": "B" } }
        }
    });
    tx.write_all(format!("{chunk_a}\n{chunk_b}\n").as_bytes())
        .await
        .unwrap();
    tx.flush().await.unwrap();
    tokio::time::sleep(Duration::from_millis(60)).await;
    assert_eq!(
        events.lock().unwrap().len(),
        2,
        "timer flush must emit chunk B"
    );

    // Blank line, non-JSON line, JSON with neither method nor id, non-session/update notification, oversized line.
    let oversized = format!("{}\n", "z".repeat(250));
    let noise = concat!(
        "   \n",
        "not valid json line\n",
        "{\"jsonrpc\":\"2.0\"}\n",
        "{\"jsonrpc\":\"2.0\",\"method\":\"session/other\",\"params\":{}}\n",
    );
    tx.write_all(noise.as_bytes()).await.unwrap();
    tx.write_all(oversized.as_bytes()).await.unwrap();
    tx.flush().await.unwrap();
    drop(tx);
    task.await.unwrap();

    assert!(exit_called.load(Ordering::Acquire));
    let recorded = events.lock().unwrap();
    assert!(recorded.iter().any(|e| {
        e["kind"] == json!("protocol_warning") && e["code"] == json!("oversized_stdout_line")
    }));
}

#[tokio::test]
async fn run_stdout_demux_loop_handles_read_error_and_post_read_stale_epoch() {
    struct FailBufReader;
    impl AsyncRead for FailBufReader {
        fn poll_read(
            self: Pin<&mut Self>,
            _cx: &mut Context<'_>,
            _buf: &mut ReadBuf<'_>,
        ) -> Poll<std::io::Result<()>> {
            Poll::Ready(Err(std::io::Error::new(
                std::io::ErrorKind::BrokenPipe,
                "forced read error",
            )))
        }
    }
    impl AsyncBufRead for FailBufReader {
        fn poll_fill_buf(
            self: Pin<&mut Self>,
            _cx: &mut Context<'_>,
        ) -> Poll<std::io::Result<&[u8]>> {
            Poll::Ready(Err(std::io::Error::new(
                std::io::ErrorKind::BrokenPipe,
                "forced read error",
            )))
        }
        fn consume(self: Pin<&mut Self>, _amt: usize) {}
    }

    let exit_called = Arc::new(AtomicBool::new(false));
    let sink = DefW2064TestSink {
        resolved: Arc::new(Mutex::new(HashMap::new())),
        reply_error: None,
        exit_called: Arc::clone(&exit_called),
    };
    run_stdout_demux_loop(FailBufReader, sink, 1024).await;
    assert!(exit_called.load(Ordering::Acquire));

    // Post-read stale epoch fence + session/update stale break.
    struct FlipEpochSink {
        checks: Arc<AtomicUsize>,
        active_seq: Vec<bool>,
        resolved: Arc<Mutex<HashMap<String, Result<Value, AcpRpcError>>>>,
        exit_called: Arc<AtomicBool>,
    }
    impl DemuxSessionSink for FlipEpochSink {
        fn is_epoch_active(&self) -> bool {
            let i = self.checks.fetch_add(1, Ordering::AcqRel);
            self.active_seq.get(i).copied().unwrap_or(false)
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
        fn emit_event(&self, _payload: Value) {}
        fn on_loop_exit<'a>(&'a self) -> BoxFuture<'a, ()> {
            Box::pin(async move {
                self.exit_called.store(true, Ordering::Release);
            })
        }
    }

    let resolved_post = Arc::new(Mutex::new(HashMap::new()));
    let exit_post = Arc::new(AtomicBool::new(false));
    let post_sink = FlipEpochSink {
        checks: Arc::new(AtomicUsize::new(0)),
        active_seq: vec![true, false],
        resolved: Arc::clone(&resolved_post),
        exit_called: Arc::clone(&exit_post),
    };
    run_stdout_demux_loop(
        BufReader::new(b"{\"jsonrpc\":\"2.0\",\"id\":1,\"result\":{}}\n".as_slice()),
        post_sink,
        1024,
    )
    .await;
    assert!(resolved_post.lock().await.is_empty());
    assert!(exit_post.load(Ordering::Acquire));

    let exit_update = Arc::new(AtomicBool::new(false));
    let update_sink = FlipEpochSink {
        checks: Arc::new(AtomicUsize::new(0)),
        active_seq: vec![true, true, false],
        resolved: Arc::new(Mutex::new(HashMap::new())),
        exit_called: Arc::clone(&exit_update),
    };
    let update_line =
        b"{\"jsonrpc\":\"2.0\",\"method\":\"session/update\",\"params\":{\"sessionId\":\"s1\"}}\n";
    run_stdout_demux_loop(BufReader::new(update_line.as_slice()), update_sink, 1024).await;
    assert!(exit_update.load(Ordering::Acquire));
}

#[tokio::test]
async fn production_demux_sink_covers_rpc_reply_permission_config_route_slow_path_and_eof_exit() {
    let (stdin_tx, mut stdin_rx) = tokio::io::duplex(4096);
    let mut slots = HashMap::new();
    slots.insert(
        AcpRoleSlot::Writer,
        make_slot_session(AcpRoleSlot::Writer, "sess-prod-1"),
    );
    let (conn_val, pending_rpc, pending_permissions) = make_active_conn(
        AcpRoleSlot::Writer,
        10,
        stdin_tx,
        slots,
        Some("/novel".to_string()),
        None,
    );
    let stdin_writer = Arc::clone(&conn_val.stdin);
    let conn_arc = Arc::new(Mutex::new(Some(conn_val)));
    let events = Arc::new(std::sync::Mutex::new(Vec::new()));
    let runtime = Arc::new(SlotRuntime::default());
    let conn_epoch = Arc::new(AtomicU64::new(10));

    let sink = ProductionDemuxSink {
        my_slot: AcpRoleSlot::Writer,
        my_epoch: 10,
        conn_epoch: Arc::clone(&conn_epoch),
        pending_rpc: Arc::clone(&pending_rpc),
        pending_permissions: Arc::clone(&pending_permissions),
        stdin: stdin_writer,
        conn: Arc::clone(&conn_arc),
        exit_guard: Arc::new(std::sync::Mutex::new(None)),
        runtime: Arc::clone(&runtime),
        event_target: AcpEventTarget::TestSink(Arc::clone(&events)),
    };

    // Waiter resolution
    let (tx, rx) = oneshot::channel();
    pending_rpc.lock().await.insert("n:5".to_string(), tx);
    sink.resolve_rpc_response("n:5".to_string(), Ok(json!({ "ok": true })))
        .await;
    assert_eq!(rx.await.unwrap().unwrap()["ok"], json!(true));

    // write_client_reply Ok(())
    sink.write_client_reply(json!({ "jsonrpc": "2.0", "id": 5, "result": {} }))
        .await
        .expect("reply should write cleanly");
    let mut read_buf = [0u8; 64];
    let n = tokio::io::AsyncReadExt::read(&mut stdin_rx, &mut read_buf)
        .await
        .unwrap();
    assert!(n > 0);

    // insert_pending_permission
    sink.insert_pending_permission(
        "n:7".to_string(),
        PendingPermissionEntry {
            rpc_id: json!(7),
            info: parse_permission_request(
                "n:7".to_string(),
                &json!({ "sessionId": "sess-prod-1" }),
            ),
        },
    )
    .await;
    assert!(pending_permissions.lock().await.contains_key("n:7"));

    // update_config_options matching epoch
    let opts = vec![json!({ "id": "model", "value": "gemini" })];
    sink.update_config_options(Some("sess-prod-1".to_string()), opts.clone())
        .await;
    assert_eq!(
        conn_arc.lock().await.as_ref().unwrap().slots[&AcpRoleSlot::Writer].config_options,
        opts
    );

    // Slow path resolve_slot_for_session (no cache yet)
    clear_slot_session_route_cache(&conn_arc);
    assert_eq!(
        sink.resolve_slot_for_session(Some("sess-prod-1")).await,
        Some("writer".to_string())
    );
    clear_slot_session_route_cache(&conn_arc);

    // emit_event
    sink.emit_event(json!({ "kind": "custom_test" }));
    assert!(events
        .lock()
        .unwrap()
        .iter()
        .any(|e| e["kind"] == json!("custom_test")));

    // Epoch mismatch branches for resolve_slot_for_session & update_config_options
    conn_arc.lock().await.as_mut().unwrap().epoch = 11;
    clear_slot_session_route_cache(&conn_arc);
    assert_eq!(
        sink.resolve_slot_for_session(Some("sess-prod-1")).await,
        None
    );
    sink.update_config_options(Some("sess-prod-1".to_string()), Vec::new())
        .await;
    assert_eq!(
        conn_arc.lock().await.as_ref().unwrap().slots[&AcpRoleSlot::Writer]
            .config_options
            .len(),
        1
    );

    // Restore epoch and test on_loop_exit WITH resumable slot metadata
    conn_arc.lock().await.as_mut().unwrap().epoch = 10;
    sink.on_loop_exit().await;
    assert!(runtime.get_resumable().is_some());
    assert_eq!(runtime.last_exit_reason().as_deref(), Some("eof"));
    let emitted = events.lock().unwrap().clone();
    assert!(emitted.iter().any(|e| {
        e["kind"] == json!("disconnected")
            && e["resumableSessionId"] == json!("sess-prod-1")
            && e["cwd"] == json!("/novel")
    }));

    // on_loop_exit when epoch is already stale (else branch)
    conn_epoch.store(12, Ordering::Release);
    assert_eq!(
        sink.resolve_slot_for_session(Some("sess-prod-1")).await,
        None
    );
    sink.on_loop_exit().await;

    // on_loop_exit when active.slots does NOT contain my_slot (clears resumable)
    let (stdin_tx2, _stdin_rx2) = tokio::io::duplex(64);
    let (conn2, pending_rpc2, pending_perms2) = make_active_conn(
        AcpRoleSlot::Writer,
        20,
        stdin_tx2,
        HashMap::new(),
        None,
        None,
    );
    let runtime2 = Arc::new(SlotRuntime::default());
    runtime2.set_resumable(ResumableSlotMetadata {
        slot: "writer".to_string(),
        session_id: "old".to_string(),
        cwd: "/old".to_string(),
        attach_local_mcp: false,
        mcp_profile: None,
    });
    let stdin_writer2 = Arc::clone(&conn2.stdin);
    let sink2 = ProductionDemuxSink {
        my_slot: AcpRoleSlot::Writer,
        my_epoch: 20,
        conn_epoch: Arc::new(AtomicU64::new(20)),
        pending_rpc: pending_rpc2,
        pending_permissions: pending_perms2,
        stdin: stdin_writer2,
        conn: Arc::new(Mutex::new(Some(conn2))),
        exit_guard: Arc::new(std::sync::Mutex::new(None)),
        runtime: Arc::clone(&runtime2),
        event_target: AcpEventTarget::TestSink(Arc::new(std::sync::Mutex::new(Vec::new()))),
    };
    sink2.on_loop_exit().await;
    assert!(runtime2.get_resumable().is_none());
}

#[tokio::test]
async fn send_rpc_request_covers_ok_write_err_closed_channel_and_timeout() {
    // 0) Ok response round-trip
    let (tx_ok, _rx_ok) = tokio::io::duplex(256);
    let writer_ok: AcpStdinWriter = Arc::new(Mutex::new(Box::new(tx_ok)));
    let pending_ok: PendingRpcMap = Arc::new(Mutex::new(HashMap::new()));
    let pending_resolver = Arc::clone(&pending_ok);
    tokio::spawn(async move {
        tokio::time::sleep(Duration::from_millis(10)).await;
        if let Some(tx) = pending_resolver.lock().await.remove("n:0") {
            let _ = tx.send(Ok(json!({ "ok": true })));
        }
    });
    let ok_val = send_rpc_request(
        &writer_ok,
        &pending_ok,
        0,
        "test/ok",
        json!({}),
        Duration::from_secs(1),
    )
    .await
    .expect("ok rpc response");
    assert_eq!(ok_val["ok"], json!(true));

    // 1) Write error -> -32099
    let (tx_broken, rx_broken) = tokio::io::duplex(64);
    drop(rx_broken);
    let writer_broken: AcpStdinWriter = Arc::new(Mutex::new(Box::new(tx_broken)));
    let pending: PendingRpcMap = Arc::new(Mutex::new(HashMap::new()));
    let err = send_rpc_request(
        &writer_broken,
        &pending,
        1,
        "test/write_fail",
        json!({}),
        Duration::from_secs(1),
    )
    .await
    .expect_err("broken pipe must fail");
    assert_eq!(err.code, -32099);
    assert!(pending.lock().await.is_empty());

    // 2) Closed waiter channel -> -32098
    let (tx_closed, _rx_closed) = tokio::io::duplex(256);
    let writer_closed: AcpStdinWriter = Arc::new(Mutex::new(Box::new(tx_closed)));
    let pending_closed: PendingRpcMap = Arc::new(Mutex::new(HashMap::new()));
    let pending_dropper = Arc::clone(&pending_closed);
    tokio::spawn(async move {
        tokio::time::sleep(Duration::from_millis(15)).await;
        pending_dropper.lock().await.remove("n:2");
    });
    let err_closed = send_rpc_request(
        &writer_closed,
        &pending_closed,
        2,
        "test/closed",
        json!({}),
        Duration::from_secs(1),
    )
    .await
    .expect_err("dropped waiter must fail");
    assert_eq!(err_closed.code, -32098);

    // 3) Timeout -> -32097
    let (tx_timeout, _rx_timeout) = tokio::io::duplex(256);
    let writer_timeout: AcpStdinWriter = Arc::new(Mutex::new(Box::new(tx_timeout)));
    let pending_timeout: PendingRpcMap = Arc::new(Mutex::new(HashMap::new()));
    let err_timeout = send_rpc_request(
        &writer_timeout,
        &pending_timeout,
        3,
        "test/timeout",
        json!({}),
        Duration::from_millis(20),
    )
    .await
    .expect_err("timeout must fail");
    assert_eq!(err_timeout.code, -32097);
    assert!(pending_timeout.lock().await.is_empty());
}

#[tokio::test]
async fn status_snapshot_from_state_covers_empty_fallback_primary_and_resumable_slots() {
    let state = AntigravityAcpState::default();

    // Empty state with resumable slot on reviewer.
    state
        .slot_container(AcpRoleSlot::Reviewer)
        .runtime
        .set_resumable(ResumableSlotMetadata {
            slot: "reviewer".to_string(),
            session_id: "res-1".to_string(),
            cwd: "/res".to_string(),
            attach_local_mcp: false,
            mcp_profile: Some("reviewer".to_string()),
        });
    let empty_snap = status_snapshot_from_state(&state, None).await;
    assert!(!empty_snap.connected);
    assert_eq!(empty_snap.active_slot, "writer");
    assert!(empty_snap.resumable_slots.contains_key("reviewer"));

    // Active slot (Writer) disconnected, Architect connected without connect_cwd/warning -> falls back to logical config.
    let (tx_arch, _rx_arch) = tokio::io::duplex(64);
    let mut arch_slots = HashMap::new();
    arch_slots.insert(
        AcpRoleSlot::Architect,
        make_slot_session(AcpRoleSlot::Architect, "sess-arch"),
    );
    let (arch_conn, _, _) =
        make_active_conn(AcpRoleSlot::Architect, 1, tx_arch, arch_slots, None, None);
    *state
        .slot_container(AcpRoleSlot::Architect)
        .conn
        .lock()
        .await = Some(arch_conn);
    state
        .pool
        .set_logical_connect_config(Some(LogicalConnectConfig {
            connect_cwd: Some("/logical".to_string()),
            connect_parent_code_repo_warning: Some("parent-repo-warn".to_string()),
            http_mcp_enabled: false,
            ..Default::default()
        }));

    let snap = status_snapshot_from_state(&state, None).await;
    assert!(snap.connected);
    assert_eq!(snap.active_slot, "writer");
    assert_eq!(snap.cwd.as_deref(), Some("/logical"));
    assert_eq!(
        snap.parent_code_repo_warning.as_deref(),
        Some("parent-repo-warn")
    );
    assert!(snap.resumable_slots.contains_key("reviewer"));
    assert!(snap.slots.contains_key("architect"));

    state.stop_sync();
}

#[tokio::test]
async fn disconnect_slot_container_and_inner_cover_waiters_child_emitter_and_pool_cleanup() {
    let state = AntigravityAcpState::default();
    assert!(!any_slot_connected(&state).await);

    // Disconnecting when nothing is connected is a safe no-op and emits nothing.
    let events = Arc::new(std::sync::Mutex::new(Vec::new()));
    let emitter = |payload: Value| events.lock().unwrap().push(payload);
    disconnect_inner_with_emitter(&state, None, Some(&emitter)).await;
    assert!(events.lock().unwrap().is_empty());

    // Attach Writer with a dummy child + pending RPC waiter.
    let (tx_w, _rx_w) = tokio::io::duplex(256);
    let mut w_slots = HashMap::new();
    w_slots.insert(
        AcpRoleSlot::Writer,
        make_slot_session(AcpRoleSlot::Writer, "sess-w"),
    );
    let (mut w_conn, w_pending_rpc, _) = make_active_conn(
        AcpRoleSlot::Writer,
        1,
        tx_w,
        w_slots,
        Some("/w".to_string()),
        None,
    );

    let mut cmd = if cfg!(windows) {
        let mut c = tokio::process::Command::new("cmd");
        c.args(["/c", "ping", "-n", "15", "127.0.0.1"]);
        c
    } else {
        let mut c = tokio::process::Command::new("sh");
        c.args(["-c", "sleep 15"]);
        c
    };
    cmd.stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .kill_on_drop(true);
    let child = cmd.spawn().expect("spawn dummy child");
    w_conn.child = Some(child);

    let (waiter_tx, waiter_rx) = oneshot::channel();
    w_pending_rpc
        .lock()
        .await
        .insert("n:99".to_string(), waiter_tx);
    *state.slot_container(AcpRoleSlot::Writer).conn.lock().await = Some(w_conn);
    state
        .pool
        .set_logical_connect_config(Some(LogicalConnectConfig {
            connect_cwd: Some("/w".to_string()),
            connect_parent_code_repo_warning: None,
            http_mcp_enabled: false,
            ..Default::default()
        }));
    assert!(any_slot_connected(&state).await);

    // Single-slot disconnect of the last connected slot clears logical_connect_config and notifies waiter.
    disconnect_inner_with_emitter(&state, Some(AcpRoleSlot::Writer), Some(&emitter)).await;
    let waiter_err = waiter_rx
        .await
        .unwrap()
        .expect_err("waiter must receive disconnect error");
    assert_eq!(waiter_err.code, -32098);
    assert!(state.pool.logical_connect_config().is_none());
    assert!(!any_slot_connected(&state).await);
    assert!(events
        .lock()
        .unwrap()
        .iter()
        .any(|e| { e["kind"] == json!("disconnected") && e["slot"] == json!("writer") }));

    // All-slot disconnect closes connected slots and emits a single global event.
    events.lock().unwrap().clear();
    let (tx_r, _rx_r) = tokio::io::duplex(64);
    let (r_conn, _, _) =
        make_active_conn(AcpRoleSlot::Reviewer, 2, tx_r, HashMap::new(), None, None);
    *state
        .slot_container(AcpRoleSlot::Reviewer)
        .conn
        .lock()
        .await = Some(r_conn);
    state.set_active_slot(AcpRoleSlot::Reviewer);
    let target = AcpEventTarget::TestSink(Arc::clone(&events));
    let emit_fn = |payload: Value| target.emit(payload);
    disconnect_inner_with_emitter(&state, None, Some(&emit_fn)).await;
    assert_eq!(state.active_slot(), AcpRoleSlot::Writer);
    assert!(!any_slot_connected(&state).await);
    {
        let emitted = events.lock().unwrap();
        assert_eq!(emitted.len(), 1);
        assert_eq!(emitted[0]["kind"], json!("disconnected"));
        assert_eq!(emitted[0]["reason"], json!("closed"));
    }

    // Exercise None-emitter wrappers cleanly.
    assert!(
        !disconnect_slot_container(state.slot_container(AcpRoleSlot::Architect), None, true).await
    );
    disconnect_inner_with_emitter(&state, None, None).await;
}

#[tokio::test]
async fn mcp_attachment_source_for_handle_returns_none_when_stopped() {
    let handle = McpServerHandle::default();
    assert!(McpAttachmentSource::running_binding_fingerprint(&handle)
        .await
        .is_none());
    assert!(McpAttachmentSource::running_connection_info_with_binding(
        &handle,
        ToolProfile::WriterSub,
    )
    .await
    .is_none());
}

#[tokio::test]
async fn w3b_demux_sink_disconnected_epoch_and_disconnect_target_edges() {
    let state = AntigravityAcpState::default();
    let events: Arc<std::sync::Mutex<Vec<Value>>> = Arc::new(std::sync::Mutex::new(Vec::new()));
    let target = AcpEventTarget::TestSink(Arc::clone(&events));

    // 1) disconnect_slot_container with Some(target) emits slot disconnected event.
    let writer_c = state.slot_container(AcpRoleSlot::Writer);
    let (tx_w, _rx_w) = tokio::io::duplex(64);
    let mut w_slots = HashMap::new();
    w_slots.insert(
        AcpRoleSlot::Writer,
        make_slot_session(AcpRoleSlot::Writer, "w-target-sid"),
    );
    let (w_conn, _, _) = make_active_conn(AcpRoleSlot::Writer, 1, tx_w, w_slots, None, None);
    *writer_c.conn.lock().await = Some(w_conn);
    assert!(disconnect_slot_container(writer_c, Some(&target), true).await);
    assert!(events
        .lock()
        .unwrap()
        .iter()
        .any(|e| e["kind"] == json!("disconnected") && e["slot"] == json!("writer")));

    // 2) ProductionDemuxSink when conn is None -> resolve_slot_for_session returns None,
    //    and update_config_options is a clean no-op.
    let arch_c = state.slot_container(AcpRoleSlot::Architect);
    let epoch = arch_c.bump_epoch();
    let (tx_a, _rx_a) = tokio::io::duplex(64);
    let sink = ProductionDemuxSink {
        my_slot: AcpRoleSlot::Architect,
        my_epoch: epoch,
        conn_epoch: Arc::clone(&arch_c.conn_epoch),
        pending_rpc: Arc::new(Mutex::new(HashMap::new())),
        pending_permissions: Arc::new(Mutex::new(HashMap::new())),
        stdin: Arc::new(Mutex::new(Box::new(tx_a))),
        conn: Arc::clone(&arch_c.conn),
        exit_guard: Arc::clone(&arch_c.exit_guard),
        runtime: Arc::clone(&arch_c.runtime),
        event_target: target.clone(),
    };
    assert!(sink
        .resolve_slot_for_session(Some("missing-sid"))
        .await
        .is_none());
    sink.update_config_options(Some("missing-sid".to_string()), vec![json!({"id": "m"})])
        .await;

    // 3) Stale active.epoch inside conn -> both methods ignore stale connection safely.
    let (tx_stale, _rx_stale) = tokio::io::duplex(64);
    let (stale_conn, _, _) = make_active_conn(
        AcpRoleSlot::Architect,
        epoch.saturating_add(99),
        tx_stale,
        HashMap::new(),
        None,
        None,
    );
    *arch_c.conn.lock().await = Some(stale_conn);
    clear_slot_session_route_cache(&arch_c.conn);
    assert!(sink.resolve_slot_for_session(None).await.is_none());
    sink.update_config_options(None, vec![json!({"id": "ignored"})])
        .await;

    // 4) status_snapshot_from_state skips resumable metadata when the slot already has an active session.
    let rev_c = state.slot_container(AcpRoleSlot::Reviewer);
    let (tx_r, _rx_r) = tokio::io::duplex(64);
    let mut r_slots = HashMap::new();
    r_slots.insert(
        AcpRoleSlot::Reviewer,
        make_slot_session(AcpRoleSlot::Reviewer, "r-live-sid"),
    );
    let (r_conn, _, _) = make_active_conn(AcpRoleSlot::Reviewer, 2, tx_r, r_slots, None, None);
    *rev_c.conn.lock().await = Some(r_conn);
    rev_c.runtime.set_resumable(ResumableSlotMetadata {
        slot: "reviewer".to_string(),
        session_id: "r-old-sid".to_string(),
        cwd: "/rev".to_string(),
        attach_local_mcp: false,
        mcp_profile: Some("reviewer".to_string()),
    });
    let snap = status_snapshot_from_state(&state, None).await;
    assert!(snap.connected);
    assert!(!snap.resumable_slots.contains_key("reviewer"));
}

#[tokio::test]
async fn w3c_demux_inserts_resolved_slot_on_permission_request_and_session_update() {
    struct SlotEchoSink {
        events: Arc<std::sync::Mutex<Vec<Value>>>,
    }
    impl DemuxSessionSink for SlotEchoSink {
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
        fn resolve_slot_for_session<'a>(
            &'a self,
            _session_id: Option<&'a str>,
        ) -> BoxFuture<'a, Option<String>> {
            Box::pin(async { Some("reviewer".to_string()) })
        }
        fn emit_event(&self, payload: Value) {
            self.events.lock().unwrap().push(payload);
        }
        fn on_loop_exit<'a>(&'a self) -> BoxFuture<'a, ()> {
            Box::pin(async {})
        }
    }

    let events = Arc::new(std::sync::Mutex::new(Vec::new()));
    let sink = SlotEchoSink {
        events: Arc::clone(&events),
    };
    let stream = concat!(
        "{\"jsonrpc\":\"2.0\",\"id\":41,\"method\":\"session/request_permission\",\"params\":{\"sessionId\":\"s-rev\",\"options\":[]}}\n",
        "{\"jsonrpc\":\"2.0\",\"method\":\"session/update\",\"params\":{\"sessionId\":\"s-rev\",\"update\":{\"sessionUpdate\":\"agent_message_chunk\",\"content\":{\"type\":\"text\",\"text\":\"hi\"}}}}\n",
    );
    run_stdout_demux_loop(BufReader::new(stream.as_bytes()), sink, 4096).await;

    let captured = events.lock().unwrap().clone();
    assert!(
        captured
            .iter()
            .any(|e| e["kind"] == json!("permission_request") && e["slot"] == json!("reviewer")),
        "permission_request must carry slot, got {captured:?}"
    );
    assert!(
        captured
            .iter()
            .any(|e| e["kind"] == json!("session_update") && e["slot"] == json!("reviewer")),
        "session_update must carry slot, got {captured:?}"
    );
}

#[tokio::test]
async fn w3c9_demux_disconnect_preserves_resumable_and_late_epoch_guards() {
    // 1) disconnect_slot_container(..., false) preserves resumable state and last_exit_reason (L916).
    let state = AntigravityAcpState::default();
    let events = Arc::new(std::sync::Mutex::new(Vec::new()));
    let target = AcpEventTarget::TestSink(Arc::clone(&events));
    let rev_c = state.slot_container(AcpRoleSlot::Reviewer);
    rev_c.runtime.set_resumable(ResumableSlotMetadata {
        slot: "reviewer".to_string(),
        session_id: "w3c9-res-sid".to_string(),
        cwd: "/rev".to_string(),
        attach_local_mcp: false,
        mcp_profile: Some("reviewer".to_string()),
    });
    rev_c.runtime.set_last_exit_reason(Some("eof".to_string()));
    let (tx_r, _rx_r) = tokio::io::duplex(64);
    let mut r_slots = HashMap::new();
    r_slots.insert(
        AcpRoleSlot::Reviewer,
        make_slot_session(AcpRoleSlot::Reviewer, "w3c9-res-sid"),
    );
    let (r_conn, _, _) = make_active_conn(AcpRoleSlot::Reviewer, 1, tx_r, r_slots, None, None);
    *rev_c.conn.lock().await = Some(r_conn);

    assert!(disconnect_slot_container(rev_c, Some(&target), false).await);
    assert_eq!(rev_c.runtime.last_exit_reason().as_deref(), Some("eof"));
    let snap = status_snapshot_from_state(&state, None).await;
    assert!(snap.resumable_slots.contains_key("reviewer"));

    // 2) Late stale epoch after insert_pending_permission / resolve_slot_for_session skips emit (L248, L291).
    struct LateStaleDemuxSink {
        checks: Arc<AtomicUsize>,
        sequence: Vec<bool>,
        inserted: Arc<AtomicBool>,
        replies: Arc<Mutex<Vec<Value>>>,
        events: Arc<std::sync::Mutex<Vec<Value>>>,
    }
    impl DemuxSessionSink for LateStaleDemuxSink {
        fn is_epoch_active(&self) -> bool {
            let idx = self.checks.fetch_add(1, Ordering::SeqCst);
            self.sequence.get(idx).copied().unwrap_or(false)
        }
        fn resolve_rpc_response<'a>(
            &'a self,
            _key: String,
            _result: Result<Value, AcpRpcError>,
        ) -> BoxFuture<'a, ()> {
            Box::pin(async {})
        }
        fn write_client_reply<'a>(&'a self, payload: Value) -> BoxFuture<'a, Result<(), String>> {
            Box::pin(async move {
                self.replies.lock().await.push(payload);
                Ok(())
            })
        }
        fn insert_pending_permission<'a>(
            &'a self,
            _req_key: String,
            _entry: PendingPermissionEntry,
        ) -> BoxFuture<'a, ()> {
            Box::pin(async move {
                self.inserted.store(true, Ordering::SeqCst);
            })
        }
        fn update_config_options<'a>(
            &'a self,
            _evt_sid: Option<String>,
            _opts: Vec<Value>,
        ) -> BoxFuture<'a, ()> {
            Box::pin(async {})
        }
        fn resolve_slot_for_session<'a>(
            &'a self,
            _session_id: Option<&'a str>,
        ) -> BoxFuture<'a, Option<String>> {
            Box::pin(async { Some("reviewer".to_string()) })
        }
        fn emit_event(&self, payload: Value) {
            self.events.lock().unwrap().push(payload);
        }
        fn on_loop_exit<'a>(&'a self) -> BoxFuture<'a, ()> {
            Box::pin(async {})
        }
    }

    let perm_events = Arc::new(std::sync::Mutex::new(Vec::new()));
    let perm_replies = Arc::new(Mutex::new(Vec::new()));
    let inserted = Arc::new(AtomicBool::new(false));
    let perm_sink = LateStaleDemuxSink {
        checks: Arc::new(AtomicUsize::new(0)),
        sequence: vec![true, true, false],
        inserted: Arc::clone(&inserted),
        replies: Arc::clone(&perm_replies),
        events: Arc::clone(&perm_events),
    };
    assert!(
        !handle_demux_agent_request(
            json!(91),
            "session/request_permission",
            json!({ "sessionId": "w3c9-s", "options": [] }),
            &perm_sink,
        )
        .await
    );
    assert!(inserted.load(Ordering::SeqCst));
    assert!(perm_events.lock().unwrap().is_empty());
    assert!(perm_replies.lock().await.is_empty());

    let upd_events = Arc::new(std::sync::Mutex::new(Vec::new()));
    let upd_sink = LateStaleDemuxSink {
        checks: Arc::new(AtomicUsize::new(0)),
        sequence: vec![true, false],
        inserted: Arc::new(AtomicBool::new(false)),
        replies: Arc::new(Mutex::new(Vec::new())),
        events: Arc::clone(&upd_events),
    };
    let mut coalescer = TextDeltaCoalescer::new();
    assert!(
        !handle_demux_session_update(
            json!({
                "sessionId": "w3c9-s",
                "update": {
                    "sessionUpdate": "agent_message_chunk",
                    "content": { "type": "text", "text": "drop-me" }
                }
            }),
            &upd_sink,
            &mut coalescer,
        )
        .await
    );
    assert!(upd_events.lock().unwrap().is_empty());
}

#[tokio::test]
async fn agy_1_6_1_capabilities_and_disconnect_sends_best_effort_session_close() {
    use super::super::antigravity_acp_protocol::parse_agent_capabilities;
    use tokio::io::AsyncReadExt;

    let caps = parse_agent_capabilities(&json!({
        "agentCapabilities": {
            "mcpCapabilities": { "http": true },
            "sessionCapabilities": {
                "close": {},
                "load": {},
                "resume": {}
            }
        }
    }));
    assert_eq!(caps.supports_http_mcp, Some(true));
    assert_eq!(caps.supports_load_session, Some(true));
    assert_eq!(caps.supports_close_session, Some(true));

    let legacy_caps = parse_agent_capabilities(&json!({
        "agentCapabilities": {
            "loadSession": false,
            "mcpCapabilities": { "http": true }
        }
    }));
    assert_eq!(legacy_caps.supports_load_session, Some(false));
    assert_eq!(legacy_caps.supports_close_session, Some(false));

    let (mut stdin_rx, stdin_tx) = tokio::io::duplex(4096);
    let mut slots = HashMap::new();
    slots.insert(
        AcpRoleSlot::Writer,
        make_slot_session(AcpRoleSlot::Writer, "sess-close-1"),
    );
    let (mut conn, _pending_rpc, _pending_permissions) =
        make_active_conn(AcpRoleSlot::Writer, 1, stdin_tx, slots, None, None);
    conn.supports_close_session = Some(true);

    let container = Arc::new(SlotConnectionContainer::new(AcpRoleSlot::Writer));
    *container.conn.lock().await = Some(conn);

    assert!(disconnect_slot_container_with_emitter(&container, None, true).await);

    let mut written = String::new();
    stdin_rx
        .read_to_string(&mut written)
        .await
        .expect("read stdin");
    let frame: Value = serde_json::from_str(written.trim()).expect("parse session/close frame");
    assert_eq!(frame["method"], "session/close");
    assert_eq!(frame["params"]["sessionId"], "sess-close-1");
}

#[tokio::test]
async fn w0_6_permission_ttl_fail_closed_auto_cancels_and_respects_epoch_and_user_reply() {
    use tokio::io::AsyncReadExt;

    let state = AntigravityAcpState::default();
    let container = state.slot_container(AcpRoleSlot::Writer);
    let my_epoch = container.bump_epoch();
    let events = Arc::new(std::sync::Mutex::new(Vec::<Value>::new()));
    let target = AcpEventTarget::TestSink(Arc::clone(&events));
    let (mut stdin_rx, stdin_tx) = tokio::io::duplex(4096);
    let pending_permissions: PendingPermissionMap = Arc::new(Mutex::new(HashMap::new()));
    let sink = ProductionDemuxSink {
        my_slot: AcpRoleSlot::Writer,
        my_epoch,
        conn_epoch: Arc::clone(&container.conn_epoch),
        pending_rpc: Arc::new(Mutex::new(HashMap::new())),
        pending_permissions: Arc::clone(&pending_permissions),
        stdin: Arc::new(Mutex::new(Box::new(stdin_tx))),
        conn: Arc::clone(&container.conn),
        exit_guard: Arc::clone(&container.exit_guard),
        runtime: Arc::clone(&container.runtime),
        event_target: target,
    };

    let make_entry = |id: u64, key: &str| PendingPermissionEntry {
        rpc_id: json!(id),
        info: AcpPendingPermission {
            request_id: key.to_string(),
            session_id: "sess-ttl-1".to_string(),
            slot: Some("writer".to_string()),
            title: "Run tool".to_string(),
            options: Vec::new(),
            tool_kind: Some("execute".to_string()),
            locations: Vec::new(),
            raw_input_summary: None,
            raw_params: json!({}),
        },
    };

    // 1) Interactive default (0 ms): entry stays pending with no auto-cancel.
    container.runtime.set_permission_timeout_ms(0);
    sink.insert_pending_permission("n:1".to_string(), make_entry(1, "n:1"))
        .await;
    tokio::time::sleep(Duration::from_millis(35)).await;
    assert!(pending_permissions.lock().await.contains_key("n:1"));
    assert!(events.lock().unwrap().is_empty());
    pending_permissions.lock().await.clear();

    // 2) Unattended TTL (30 ms): auto-cancels Fail-Closed and emits timedOut=true event.
    container.runtime.set_permission_timeout_ms(30);
    sink.insert_pending_permission("n:2".to_string(), make_entry(2, "n:2"))
        .await;
    tokio::time::sleep(Duration::from_millis(90)).await;
    assert!(pending_permissions.lock().await.is_empty());
    {
        let evts = events.lock().unwrap();
        assert_eq!(evts.len(), 1);
        assert_eq!(evts[0]["kind"], "permission_resolved");
        assert_eq!(evts[0]["requestId"], "n:2");
        assert_eq!(evts[0]["optionId"], Value::Null);
        assert_eq!(evts[0]["timedOut"], json!(true));
        assert_eq!(evts[0]["reason"], "permission_timeout");
    }

    // 3) User responds before TTL: timer sees entry already removed and does nothing.
    container.runtime.set_permission_timeout_ms(50);
    sink.insert_pending_permission("n:3".to_string(), make_entry(3, "n:3"))
        .await;
    assert!(pending_permissions.lock().await.remove("n:3").is_some());
    tokio::time::sleep(Duration::from_millis(90)).await;
    assert_eq!(events.lock().unwrap().len(), 1);

    // 4) Stale epoch before TTL fires: epoch fence prevents cancel reply / event.
    container.runtime.set_permission_timeout_ms(30);
    sink.insert_pending_permission("n:4".to_string(), make_entry(4, "n:4"))
        .await;
    container.bump_epoch();
    tokio::time::sleep(Duration::from_millis(80)).await;
    assert_eq!(events.lock().unwrap().len(), 1);

    drop(sink);
    let mut written = String::new();
    stdin_rx
        .read_to_string(&mut written)
        .await
        .expect("read stdin replies");
    let lines: Vec<&str> = written.lines().collect();
    assert_eq!(
        lines.len(),
        1,
        "expected exactly 1 timeout reply: {written}"
    );
    let reply: Value = serde_json::from_str(lines[0]).expect("parse timeout reply");
    assert_eq!(reply["id"], json!(2));
    assert_eq!(reply["result"]["outcome"]["outcome"], "cancelled");
}

#[tokio::test]
async fn w0_6_extension_notification_passthrough_sanitizes_and_suppresses_replay() {
    let state = AntigravityAcpState::default();
    let container = state.slot_container(AcpRoleSlot::Writer);
    let my_epoch = container.bump_epoch();
    let events = Arc::new(std::sync::Mutex::new(Vec::<Value>::new()));
    let target = AcpEventTarget::TestSink(Arc::clone(&events));
    let (_stdin_rx, stdin_tx) = tokio::io::duplex(1024);

    let mut slots = HashMap::new();
    slots.insert(
        AcpRoleSlot::Writer,
        make_slot_session(AcpRoleSlot::Writer, "sid-ext-1"),
    );
    let (conn, pending_rpc, pending_permissions) =
        make_active_conn(AcpRoleSlot::Writer, my_epoch, stdin_tx, slots, None, None);
    let stdin_arc = Arc::clone(&conn.stdin);
    sync_slot_session_route_cache(&container.conn, AcpRoleSlot::Writer, my_epoch, &conn.slots);
    *container.conn.lock().await = Some(conn);

    let sink = ProductionDemuxSink {
        my_slot: AcpRoleSlot::Writer,
        my_epoch,
        conn_epoch: Arc::clone(&container.conn_epoch),
        pending_rpc,
        pending_permissions,
        stdin: stdin_arc,
        conn: Arc::clone(&container.conn),
        exit_guard: Arc::clone(&container.exit_guard),
        runtime: Arc::clone(&container.runtime),
        event_target: target,
    };

    // Active session/* extension notification is sanitized and forwarded with resolved slot;
    // non-session/* notification is ignored.
    let payload_lines = [
        json!({
            "jsonrpc": "2.0",
            "method": "session/progress",
            "params": {
                "sessionId": "sid-ext-1",
                "detail": "Bearer ext-secret-token-888",
                "mcpServers": [{ "name": "hidden" }]
            }
        })
        .to_string(),
        json!({
            "jsonrpc": "2.0",
            "method": "notifications/other",
            "params": { "ignored": true }
        })
        .to_string(),
    ]
    .join("\n")
        + "\n";

    run_stdout_demux_loop(
        tokio::io::BufReader::new(payload_lines.as_bytes()),
        sink,
        1024 * 1024,
    )
    .await;

    let captured = events.lock().unwrap().clone();
    let ext_events: Vec<&Value> = captured
        .iter()
        .filter(|e| e["kind"] == "extension_notification")
        .collect();
    assert_eq!(ext_events.len(), 1, "events={captured:?}");
    assert_eq!(ext_events[0]["method"], "session/progress");
    assert_eq!(ext_events[0]["slot"], "writer");
    assert_eq!(ext_events[0]["params"]["detail"], "Bearer [REDACTED]");
    assert!(ext_events[0]["params"].get("mcpServers").is_none());

    // During session/load replay, session/* extension notifications MUST be suppressed.
    let replay_epoch = container.bump_epoch();
    let replay_events = Arc::new(std::sync::Mutex::new(Vec::<Value>::new()));
    let (_rx2, tx2) = tokio::io::duplex(1024);
    let replay_sink = ProductionDemuxSink {
        my_slot: AcpRoleSlot::Writer,
        my_epoch: replay_epoch,
        conn_epoch: Arc::clone(&container.conn_epoch),
        pending_rpc: Arc::new(Mutex::new(HashMap::new())),
        pending_permissions: Arc::new(Mutex::new(HashMap::new())),
        stdin: Arc::new(Mutex::new(Box::new(tx2))),
        conn: Arc::clone(&container.conn),
        exit_guard: Arc::clone(&container.exit_guard),
        runtime: Arc::clone(&container.runtime),
        event_target: AcpEventTarget::TestSink(Arc::clone(&replay_events)),
    };
    let replay_guard = container.runtime.enter_session_load_replay();
    assert!(container.runtime.is_replaying_session_load());
    handle_demux_extension_notification(
        "session/progress",
        json!({ "sessionId": "sid-ext-1", "step": 1 }),
        &replay_sink,
    )
    .await;
    assert!(replay_events.lock().unwrap().is_empty());
    drop(replay_guard);
    assert!(!container.runtime.is_replaying_session_load());
}

#[tokio::test]
async fn w0_6_mcp_attachment_source_channel_secret_and_stale_extension_notification() {
    struct DefaultSecretMcpSource;
    impl McpAttachmentSource for DefaultSecretMcpSource {
        fn running_binding_fingerprint<'a>(
            &'a self,
        ) -> Pin<Box<dyn Future<Output = Option<LocalMcpBinding>> + Send + 'a>> {
            Box::pin(async { None })
        }
        fn running_connection_info_with_binding(
            &self,
            _profile: ToolProfile,
        ) -> RunningConnectionFuture<'_> {
            Box::pin(async { None })
        }
    }

    let default_src = DefaultSecretMcpSource;
    assert_eq!(default_src.embedded_channel_secret(), None);
    let idle_handle = crate::mcp_server::McpServerHandle::default();
    assert_eq!(
        <crate::mcp_server::McpServerHandle as McpAttachmentSource>::embedded_channel_secret(
            &idle_handle
        ),
        None
    );

    // Extension notification dropped if epoch becomes stale after resolve_slot_for_session
    struct FlipExtSink {
        checks: Arc<AtomicUsize>,
        events: Arc<std::sync::Mutex<Vec<Value>>>,
    }
    impl DemuxSessionSink for FlipExtSink {
        fn is_epoch_active(&self) -> bool {
            self.checks.fetch_add(1, Ordering::AcqRel) == 0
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
        fn resolve_slot_for_session<'a>(
            &'a self,
            _session_id: Option<&'a str>,
        ) -> BoxFuture<'a, Option<String>> {
            Box::pin(async { Some("writer".to_string()) })
        }
        fn emit_event(&self, payload: Value) {
            self.events.lock().unwrap().push(payload);
        }
        fn on_loop_exit<'a>(&'a self) -> BoxFuture<'a, ()> {
            Box::pin(async {})
        }
    }

    let ext_events = Arc::new(std::sync::Mutex::new(Vec::new()));
    let flip_sink = FlipExtSink {
        checks: Arc::new(AtomicUsize::new(0)),
        events: Arc::clone(&ext_events),
    };
    handle_demux_extension_notification(
        "session/progress",
        json!({ "sessionId": "s1" }),
        &flip_sink,
    )
    .await;
    assert!(ext_events.lock().unwrap().is_empty());
}

#[tokio::test]
async fn w4_demux_mode_updates_close_session_slot_index_and_rpc_errors() {
    use tokio::io::AsyncReadExt;

    // 1) slot_to_index / slot_from_index all arms + default DemuxSessionSink::update_current_mode.
    assert_eq!(
        slot_from_index(slot_to_index(AcpRoleSlot::Writer)),
        Some(AcpRoleSlot::Writer)
    );
    assert_eq!(
        slot_from_index(slot_to_index(AcpRoleSlot::Reviewer)),
        Some(AcpRoleSlot::Reviewer)
    );
    assert_eq!(
        slot_from_index(slot_to_index(AcpRoleSlot::Architect)),
        Some(AcpRoleSlot::Architect)
    );
    assert_eq!(slot_from_index(99), None);

    let default_sink = DefW2064TestSink {
        resolved: Arc::new(Mutex::new(HashMap::new())),
        reply_error: None,
        exit_called: Arc::new(AtomicBool::new(false)),
    };
    default_sink
        .update_current_mode(Some("s1".into()), "plan".into())
        .await;

    // 2) ProductionDemuxSink handles current_mode_update (`currentModeId` & `modeId`) + cache lookup.
    let state = AntigravityAcpState::default();
    let container = state.slot_container(AcpRoleSlot::Writer);
    let my_epoch = container.bump_epoch();
    let events = Arc::new(std::sync::Mutex::new(Vec::<Value>::new()));
    let (mut stdin_rx, stdin_tx) = tokio::io::duplex(4096);
    let mut slots = HashMap::new();
    slots.insert(
        AcpRoleSlot::Writer,
        make_slot_session(AcpRoleSlot::Writer, "sid-mode-1"),
    );
    let (mut conn, pending_rpc, pending_permissions) =
        make_active_conn(AcpRoleSlot::Writer, my_epoch, stdin_tx, slots, None, None);
    conn.supports_close_session = Some(true);
    let stdin_arc = Arc::clone(&conn.stdin);
    *container.conn.lock().await = Some(conn);

    let sink = ProductionDemuxSink {
        my_slot: AcpRoleSlot::Writer,
        my_epoch,
        conn_epoch: Arc::clone(&container.conn_epoch),
        pending_rpc: Arc::clone(&pending_rpc),
        pending_permissions: Arc::clone(&pending_permissions),
        stdin: Arc::clone(&stdin_arc),
        conn: Arc::clone(&container.conn),
        exit_guard: Arc::clone(&container.exit_guard),
        runtime: Arc::clone(&container.runtime),
        event_target: AcpEventTarget::TestSink(Arc::clone(&events)),
    };

    // Cold cache resolve populates route cache, then cached None & Some lookups succeed.
    assert_eq!(
        sink.resolve_slot_for_session(Some("sid-mode-1"))
            .await
            .as_deref(),
        Some("writer")
    );
    assert_eq!(
        sink.resolve_slot_for_session(None).await.as_deref(),
        Some("writer")
    );

    // Direct current_mode_update via demux loop (both `currentModeId` and `modeId` fallbacks).
    let mode_lines = [
        json!({
            "jsonrpc": "2.0",
            "method": "session/update",
            "params": {
                "sessionId": "sid-mode-1",
                "update": {
                    "sessionUpdate": "current_mode_update",
                    "currentModeId": "plan"
                }
            }
        })
        .to_string(),
        json!({
            "jsonrpc": "2.0",
            "method": "session/update",
            "params": {
                "sessionId": "sid-mode-1",
                "update": {
                    "sessionUpdate": "current_mode_update",
                    "modeId": "code"
                }
            }
        })
        .to_string(),
    ]
    .join("\n")
        + "\n";
    // Exercise update_current_mode directly while connection is live, then verify disconnect sends session/close.
    sink.update_current_mode(Some("sid-mode-1".into()), "plan".into())
        .await;
    assert_eq!(
        container.conn.lock().await.as_ref().unwrap().slots[&AcpRoleSlot::Writer]
            .current_mode
            .as_deref(),
        Some("plan")
    );

    // Disconnect while supports_close_session == Some(true) writes `session/close` to stdin.
    let disc_events = Arc::new(std::sync::Mutex::new(Vec::<Value>::new()));
    let disc_events_clone = Arc::clone(&disc_events);
    let emitter = move |v: Value| disc_events_clone.lock().unwrap().push(v);
    assert!(disconnect_slot_container_with_emitter(container, Some(&emitter), true).await);
    // Second disconnect on already-empty container returns false cleanly.
    assert!(!disconnect_slot_container_with_emitter(container, Some(&emitter), true).await);
    drop(sink);
    drop(stdin_arc);
    let mut written = String::new();
    let _ = stdin_rx.read_to_string(&mut written).await;
    assert!(
        written.contains("session/close") && written.contains("sid-mode-1"),
        "expected session/close written to stdin, got: {written}"
    );

    // Also run mode_lines through run_stdout_demux_loop with a fresh live container.
    let epoch2 = container.bump_epoch();
    let (_rx2, tx2) = tokio::io::duplex(2048);
    let mut slots2 = HashMap::new();
    slots2.insert(
        AcpRoleSlot::Writer,
        make_slot_session(AcpRoleSlot::Writer, "sid-mode-1"),
    );
    let (conn2, rpc2, perm2) =
        make_active_conn(AcpRoleSlot::Writer, epoch2, tx2, slots2, None, None);
    let stdin2 = Arc::clone(&conn2.stdin);
    *container.conn.lock().await = Some(conn2);
    let sink2 = ProductionDemuxSink {
        my_slot: AcpRoleSlot::Writer,
        my_epoch: epoch2,
        conn_epoch: Arc::clone(&container.conn_epoch),
        pending_rpc: rpc2,
        pending_permissions: perm2,
        stdin: stdin2,
        conn: Arc::clone(&container.conn),
        exit_guard: Arc::clone(&container.exit_guard),
        runtime: Arc::clone(&container.runtime),
        event_target: AcpEventTarget::TestSink(Arc::clone(&events)),
    };
    run_stdout_demux_loop(BufReader::new(mode_lines.as_bytes()), sink2, 1024 * 1024).await;

    // 3) send_rpc_request timeout (-32097), closed channel (-32098), and stdin write error (-32099).
    let (_r_ok, w_ok) = tokio::io::duplex(1024);
    let stdin_ok: AcpStdinWriter = Arc::new(Mutex::new(Box::new(w_ok)));
    let rpc_map: PendingRpcMap = Arc::new(Mutex::new(HashMap::new()));
    let err_to = send_rpc_request(
        &stdin_ok,
        &rpc_map,
        101,
        "test/timeout",
        json!({}),
        Duration::from_millis(25),
    )
    .await
    .expect_err("must time out");
    assert_eq!(err_to.code, -32097);

    let rpc_map_drop = Arc::clone(&rpc_map);
    let drop_task = tokio::spawn(async move {
        tokio::time::sleep(Duration::from_millis(15)).await;
        rpc_map_drop.lock().await.clear();
    });
    let err_closed = send_rpc_request(
        &stdin_ok,
        &rpc_map,
        102,
        "test/closed",
        json!({}),
        Duration::from_secs(2),
    )
    .await
    .expect_err("dropped oneshot must return -32098");
    drop_task.await.unwrap();
    assert_eq!(err_closed.code, -32098);

    struct BrokenWrite;
    impl tokio::io::AsyncWrite for BrokenWrite {
        fn poll_write(
            self: Pin<&mut Self>,
            _cx: &mut Context<'_>,
            _buf: &[u8],
        ) -> Poll<std::io::Result<usize>> {
            Poll::Ready(Err(std::io::Error::new(
                std::io::ErrorKind::BrokenPipe,
                "broken",
            )))
        }
        fn poll_flush(self: Pin<&mut Self>, _cx: &mut Context<'_>) -> Poll<std::io::Result<()>> {
            Poll::Ready(Ok(()))
        }
        fn poll_shutdown(self: Pin<&mut Self>, _cx: &mut Context<'_>) -> Poll<std::io::Result<()>> {
            Poll::Ready(Ok(()))
        }
    }
    let broken_stdin: AcpStdinWriter = Arc::new(Mutex::new(Box::new(BrokenWrite)));
    let err_write = send_rpc_request(
        &broken_stdin,
        &rpc_map,
        103,
        "test/write_err",
        json!({}),
        Duration::from_secs(1),
    )
    .await
    .expect_err("write failure must return -32099");
    assert_eq!(err_write.code, -32099);
}
