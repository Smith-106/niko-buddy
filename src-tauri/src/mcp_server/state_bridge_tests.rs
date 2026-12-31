use super::*;
use serde_json::json;

#[tokio::test]
async fn resolves_matching_id() {
    let bridge = std::sync::Arc::new(StateBridgeState::new());
    let b2 = bridge.clone();
    let handle = tokio::spawn(async move {
        bridge
            .request_with(
                move |payload| {
                    // 模拟前端：收到请求后立刻按 id 回传。
                    let b = b2.clone();
                    tokio::spawn(async move {
                        tokio::time::sleep(Duration::from_millis(10)).await;
                        b.resolve(
                            &payload.id,
                            BridgeOutcome {
                                ok: true,
                                value: Some(json!({"v": 42})),
                                error: None,
                            },
                        );
                    });
                    Ok(())
                },
                StateQuery::with_key("get", "k"),
            )
            .await
    });
    let out = handle.await.expect("join").expect("ok");
    assert_eq!(out["v"], 42);
}

#[tokio::test]
async fn times_out_with_explicit_error() {
    // 前端从不回传：必须返回 Err，而不是 Ok(None)。
    let bridge = StateBridgeState::with_timeout(Duration::from_millis(50));
    let err = bridge
        .request_with(|_payload| Ok(()), StateQuery::with_key("get", "k"))
        .await
        .expect_err("must time out");
    assert!(err.contains("超时"), "错误信息要能指向真实原因: {err}");
    assert_eq!(
        bridge.pending_count(),
        0,
        "超时后必须清理待决表，避免 id 泄漏"
    );
}

#[tokio::test]
async fn emit_failure_fails_fast_and_forgets_pending_entry() {
    let bridge = StateBridgeState::with_timeout(Duration::from_secs(15));
    let started = std::time::Instant::now();
    let err = bridge
        .request_with(
            |_payload| Err("webview detached".to_string()),
            StateQuery::with_key("get", "k"),
        )
        .await
        .expect_err("emit failure must fail fast");
    assert!(
        started.elapsed() < Duration::from_secs(1),
        "emit 失败必须立刻返回，不得卡住 15s 超时"
    );
    assert!(err.contains("状态桥事件发送失败"), "{err}");
    assert!(err.contains("webview detached"), "{err}");
    assert_eq!(bridge.pending_count(), 0, "emit 失败后必须清理待决表");
}

#[test]
fn expected_project_path_serializes_camel_case_and_omits_when_none() {
    let query = StateQuery::new("chapter-read").with_expected_project_path("C:/Work/BookA");
    assert_eq!(
        query.expected_project_path.as_deref(),
        Some("C:/Work/BookA")
    );

    let with_expected = StateRequestPayload {
        id: "req-1".to_string(),
        op: query.op,
        key: query.key,
        path: query.path,
        offset: query.offset,
        limit: query.limit,
        value: query.value,
        params: query.params,
        expected_project_path: query.expected_project_path,
    };
    let encoded = serde_json::to_value(&with_expected).expect("serialize payload");
    assert_eq!(encoded["expectedProjectPath"], "C:/Work/BookA");
    assert!(encoded.get("expected_project_path").is_none());

    let without_expected = StateRequestPayload {
        expected_project_path: None,
        ..with_expected
    };
    let encoded_none = serde_json::to_value(&without_expected).expect("serialize payload");
    assert!(encoded_none.get("expectedProjectPath").is_none());
}

#[tokio::test]
async fn resolve_unknown_id_is_false() {
    let bridge = StateBridgeState::new();
    assert!(!bridge.resolve(
        "never-issued",
        BridgeOutcome {
            ok: true,
            value: None,
            error: None,
        }
    ));
}

#[tokio::test]
async fn error_outcome_surfaces_message() {
    let bridge = std::sync::Arc::new(StateBridgeState::new());
    let b2 = bridge.clone();
    let out = bridge
        .request_with(
            move |payload| {
                let b = b2.clone();
                tokio::spawn(async move {
                    b.resolve(
                        &payload.id,
                        BridgeOutcome {
                            ok: false,
                            value: None,
                            error: Some("键未登记，拒绝访问: x".into()),
                        },
                    );
                });
                Ok(())
            },
            StateQuery::with_key("get", "x"),
        )
        .await;
    assert_eq!(out.expect_err("must be err"), "键未登记，拒绝访问: x");
}

#[tokio::test]
async fn concurrent_requests_do_not_cross_talk() {
    let bridge = std::sync::Arc::new(StateBridgeState::new());
    let mut handles = Vec::new();
    for i in 0..5 {
        let b = bridge.clone();
        handles.push(tokio::spawn(async move {
            // 先克隆一份给闭包，否则闭包 move 掉 `b` 会与 request_with 的借用冲突。
            let b_for_emit = b.clone();
            b.request_with(
                move |payload| {
                    let b = b_for_emit.clone();
                    tokio::spawn(async move {
                        // 故意乱序回传：id 关联错了就会串号。
                        tokio::time::sleep(Duration::from_millis(5 * (5 - i))).await;
                        b.resolve(
                            &payload.id,
                            BridgeOutcome {
                                ok: true,
                                value: Some(json!({ "i": i })),
                                error: None,
                            },
                        );
                    });
                    Ok(())
                },
                StateQuery::new("get"),
            )
            .await
        }));
    }
    for (i, h) in handles.into_iter().enumerate() {
        let out = h.await.expect("join").expect("ok");
        assert_eq!(out["i"], i, "第 {i} 个请求拿到了别人的响应");
    }
}

#[test]
fn def_w2_025_require_non_empty_string_field_rejects_null_missing_and_non_string() {
    let null_outcome = BridgeOutcome {
        ok: true,
        value: None,
        error: None,
    }
    .into_result()
    .expect("ok with None yields Value::Null");
    assert!(require_non_empty_string_field(&null_outcome, "projectPath").is_err());
    assert!(require_non_empty_string_field(&json!({}), "projectPath").is_err());
    assert!(
        require_non_empty_string_field(&json!({ "projectPath": null }), "projectPath").is_err()
    );
    assert!(require_non_empty_string_field(&json!({ "projectPath": 42 }), "projectPath").is_err());
    assert!(
        require_non_empty_string_field(&json!({ "projectPath": "   " }), "projectPath").is_err()
    );
    assert_eq!(
        require_non_empty_string_field(&json!({ "projectPath": " /proj/a " }), "projectPath")
            .expect("valid string field"),
        "/proj/a"
    );
}

#[tokio::test]
async fn dropped_in_flight_request_cleans_up_pending_and_enforces_capacity_cap() {
    let bridge = StateBridgeState::with_timeout(Duration::from_secs(30));

    // 1. 单个在途请求被取消（Future drop）后必须立刻释放 pending 槽位。
    let emitted = Arc::new(tokio::sync::Notify::new());
    let emitted_tx = Arc::clone(&emitted);
    {
        let mut fut = Box::pin(bridge.request_with(
            move |_| {
                emitted_tx.notify_one();
                Ok(())
            },
            StateQuery::with_key("get", "k"),
        ));
        tokio::select! {
            biased;
            _ = &mut fut => panic!("in-flight future must stay pending"),
            _ = emitted.notified() => {
                assert_eq!(bridge.pending_count(), 1);
            }
        }
    }
    assert_eq!(
        bridge.pending_count(),
        0,
        "dropping an in-flight request_with future must remove pending entry immediately"
    );

    // 2. 填满 MAX_PENDING_BRIDGE_REQUESTS 后，新请求必须 fail-closed 拒绝且不调用 emit。
    let mut in_flight = Vec::with_capacity(MAX_PENDING_BRIDGE_REQUESTS);
    for i in 0..MAX_PENDING_BRIDGE_REQUESTS {
        let ready = Arc::new(tokio::sync::Notify::new());
        let ready_tx = Arc::clone(&ready);
        let mut fut = Box::pin(bridge.request_with(
            move |_| {
                ready_tx.notify_one();
                Ok(())
            },
            StateQuery::with_key("get", &format!("k-{i}")),
        ));
        tokio::select! {
            biased;
            _ = &mut fut => panic!("in-flight future {i} must stay pending"),
            _ = ready.notified() => {}
        }
        in_flight.push(fut);
    }
    assert_eq!(bridge.pending_count(), MAX_PENDING_BRIDGE_REQUESTS);

    let emit_called = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let emit_called_clone = Arc::clone(&emit_called);
    let overflow_err = bridge
        .request_with(
            move |_| {
                emit_called_clone.store(true, std::sync::atomic::Ordering::SeqCst);
                Ok(())
            },
            StateQuery::with_key("get", "overflow"),
        )
        .await
        .expect_err("saturated bridge must reject new requests fail-closed");
    assert!(overflow_err.contains("已满"), "{overflow_err}");
    assert!(
        !emit_called.load(std::sync::atomic::Ordering::SeqCst),
        "cap rejection must happen before emit"
    );
    assert_eq!(bridge.pending_count(), MAX_PENDING_BRIDGE_REQUESTS);

    // 批量取消在途 Future 后，待决表瞬间归零且恢复可接收新请求。
    drop(in_flight);
    assert_eq!(bridge.pending_count(), 0);
}

#[test]
fn issue_68_effective_timeout_scales_for_heavy_and_batch_ops_and_respects_overrides() {
    // 1. 普通查询维持 15s 默认超时
    assert_eq!(StateQuery::new("get").effective_timeout(), DEFAULT_TIMEOUT);
    assert_eq!(
        StateQuery::new("chapter-read").effective_timeout(),
        DEFAULT_TIMEOUT
    );

    // 2. 重型单章提交/投影重建自动升档至 90s
    for op in [
        "draft-accept",
        "snapshot-commit",
        "projection-rebuild-community-summary",
        "projection-retry-failed",
    ] {
        assert_eq!(
            StateQuery::new(op).effective_timeout(),
            HEAVY_COMMIT_TIMEOUT,
            "single {op} must use HEAVY_COMMIT_TIMEOUT"
        );
    }

    // 3. 批量提交自动升档至 180s
    assert_eq!(
        StateQuery::new("draft-accept")
            .with_params(json!({ "acceptAllReady": true }))
            .effective_timeout(),
        BATCH_COMMIT_TIMEOUT
    );
    assert_eq!(
        StateQuery::new("draft-accept")
            .with_params(json!({ "draftIds": ["d1", "d2"] }))
            .effective_timeout(),
        BATCH_COMMIT_TIMEOUT
    );
    assert_eq!(
        StateQuery::new("snapshot-commit")
            .with_params(json!({ "commitAllStaged": true }))
            .effective_timeout(),
        BATCH_COMMIT_TIMEOUT
    );
    assert_eq!(
        StateQuery::new("snapshot-commit")
            .with_params(json!({ "chapterNumbers": [1, 2] }))
            .effective_timeout(),
        BATCH_COMMIT_TIMEOUT
    );
    assert_eq!(
        StateQuery::new("chapter-batch-import-verified").effective_timeout(),
        BATCH_COMMIT_TIMEOUT
    );
    assert_eq!(
        StateQuery::new("bulk-seed-planning-graph").effective_timeout(),
        BATCH_COMMIT_TIMEOUT
    );

    // 4. 显式 with_timeout 覆盖单次查询超时；但 StateBridgeState::with_timeout 测试覆盖优先于单次超时
    let custom_query = StateQuery::new("draft-accept").with_timeout(Duration::from_secs(42));
    assert_eq!(custom_query.effective_timeout(), Duration::from_secs(42));
    let default_bridge = StateBridgeState::new();
    assert_eq!(
        default_bridge.timeout_for(custom_query.effective_timeout()),
        Duration::from_secs(42)
    );
    let fast_test_bridge = StateBridgeState::with_timeout(Duration::from_millis(50));
    assert_eq!(
        fast_test_bridge.timeout_for(custom_query.effective_timeout()),
        Duration::from_millis(50)
    );
}

#[test]
fn issue_210_5_read_only_whitelist_includes_ledger_hygiene_snapshot_validate_and_batch_unit_status()
{
    for op in [
        "audit-ledger-hygiene",
        "snapshot-validate",
        "editorial.batch_unit_status",
    ] {
        assert!(
            StateQuery::new(op).is_read_only(),
            "read-only op `{op}` must be in StateQuery::is_read_only() whitelist"
        );
    }
    for write_op in [
        "snapshot-repair-ledger-hygiene",
        "editorial.batch_unit_action",
        "draft-write",
        "draft-accept",
    ] {
        assert!(
            !StateQuery::new(write_op).is_read_only(),
            "mutating op `{write_op}` must NOT be in StateQuery::is_read_only() whitelist"
        );
    }
}

#[tokio::test]
async fn issue_215_1_timeout_emits_state_bridge_cancel_event_with_request_id() {
    let bridge = StateBridgeState::with_timeout(Duration::from_millis(40));
    let emitted = Arc::new(Mutex::new(Vec::<(String, Value)>::new()));
    let emitted_cb = Arc::clone(&emitted);
    let emitter: BridgeEmitter = Arc::new(move |event, payload| {
        emitted_cb
            .lock()
            .unwrap()
            .push((event.to_string(), payload));
        Ok(())
    });

    let err = request_with_emitter(emitter, &bridge, StateQuery::new("draft-accept"))
        .await
        .expect_err("unanswered request must time out");
    assert!(
        err.starts_with(STATE_BRIDGE_TIMEOUT_PREFIX),
        "must return timeout prefix: {err}"
    );
    assert_eq!(bridge.pending_count(), 0, "pending table must be cleaned");

    let events = emitted.lock().unwrap();
    assert_eq!(events.len(), 2, "must emit request then cancel");
    assert_eq!(events[0].0, REQUEST_EVENT);
    let req_id = events[0].1["id"].as_str().expect("request id").to_string();
    assert_eq!(events[1].0, CANCEL_EVENT);
    assert_eq!(events[1].1["id"], req_id);
    assert_eq!(events[1].1["op"], "draft-accept");
    assert_eq!(events[1].1["reason"], "timeout");
}

#[tokio::test]
async fn issue_215_1_dropped_future_emits_cancel_and_resolved_request_does_not() {
    // 1. 挂起期间 Future 被 drop 时必须发射 state-bridge-cancel (reason=dropped)
    let bridge = StateBridgeState::with_timeout(Duration::from_secs(30));
    let emitted = Arc::new(Mutex::new(Vec::<(String, Value)>::new()));
    let emitted_cb = Arc::clone(&emitted);
    let request_sent = Arc::new(tokio::sync::Notify::new());
    let request_sent_cb = Arc::clone(&request_sent);
    let emitter: BridgeEmitter = Arc::new(move |event, payload| {
        emitted_cb
            .lock()
            .unwrap()
            .push((event.to_string(), payload));
        if event == REQUEST_EVENT {
            request_sent_cb.notify_one();
        }
        Ok(())
    });

    {
        let mut fut = Box::pin(request_with_emitter(
            emitter,
            &bridge,
            StateQuery::new("snapshot-commit"),
        ));
        tokio::select! {
            biased;
            _ = &mut fut => panic!("in-flight future should stay pending"),
            _ = request_sent.notified() => {}
        }
    }

    assert_eq!(bridge.pending_count(), 0);
    {
        let events = emitted.lock().unwrap();
        assert_eq!(events.len(), 2);
        assert_eq!(events[1].0, CANCEL_EVENT);
        assert_eq!(events[1].1["id"], events[0].1["id"]);
        assert_eq!(events[1].1["op"], "snapshot-commit");
        assert_eq!(events[1].1["reason"], "dropped");
    }

    // 2. 正常完成响应时绝不发射 state-bridge-cancel
    let bridge_ok = Arc::new(StateBridgeState::with_timeout(Duration::from_secs(5)));
    let ok_events = Arc::new(Mutex::new(Vec::<String>::new()));
    let ok_events_cb = Arc::clone(&ok_events);
    let b_resolve = Arc::clone(&bridge_ok);
    let ok_emitter: BridgeEmitter = Arc::new(move |event, payload| {
        ok_events_cb.lock().unwrap().push(event.to_string());
        if event == REQUEST_EVENT {
            let id = payload["id"].as_str().expect("id").to_string();
            let b = Arc::clone(&b_resolve);
            tokio::spawn(async move {
                b.resolve(
                    &id,
                    BridgeOutcome {
                        ok: true,
                        value: Some(json!({ "ok": true })),
                        error: None,
                    },
                );
            });
        }
        Ok(())
    });
    let val = request_with_emitter(ok_emitter, &bridge_ok, StateQuery::new("project"))
        .await
        .expect("resolved request must succeed");
    assert_eq!(val["ok"], true);
    assert_eq!(*ok_events.lock().unwrap(), vec![REQUEST_EVENT.to_string()]);
}
