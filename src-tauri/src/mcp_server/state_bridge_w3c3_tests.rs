// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use super::*;
use std::cell::Cell;
use std::rc::Rc;

#[tokio::test]
async fn w3c3_request_with_accepts_non_send_closure_and_cleans_on_error() {
    let bridge = StateBridgeState::with_timeout(Duration::from_secs(2));
    let called = Rc::new(Cell::new(false));
    let called_in_emit = Rc::clone(&called);

    let err = bridge
        .request_with(
            move |_payload| {
                called_in_emit.set(true);
                Err("local emit failed".to_string())
            },
            StateQuery::with_key("get", "k"),
        )
        .await
        .expect_err("emit failure must return Err");

    assert!(called.get());
    assert!(err.contains("local emit failed"), "{err}");
    assert_eq!(bridge.pending_count(), 0);
}

#[test]
fn w3c3_register_and_emit_dyn_error_cleans_pending() {
    let bridge = StateBridgeState::with_timeout(Duration::from_secs(2));
    let mut emit = |_payload: StateRequestPayload| Err("dyn boom".to_string());
    let err = bridge
        .register_and_emit_dyn(&mut emit, StateQuery::new("project"))
        .expect_err("dyn emit failure must fail fast");
    assert!(err.contains("dyn boom"), "{err}");
    assert_eq!(bridge.pending_count(), 0);
}

#[tokio::test]
async fn w3c3_await_registered_request_with_dropped_sender_and_null_value() {
    let bridge = StateBridgeState::with_timeout(Duration::from_secs(2));
    let (tx, rx) = tokio::sync::oneshot::channel();
    lock_recover(&bridge.pending).insert("id-drop".to_string(), tx);
    drop(lock_recover(&bridge.pending).remove("id-drop"));

    let err = bridge
        .await_registered_request(Ok((
            "id-drop".to_string(),
            "get".to_string(),
            DEFAULT_TIMEOUT,
            rx,
        )))
        .await
        .expect_err("dropped sender must fail");
    assert!(err.contains("被丢弃"), "{err}");
    assert_eq!(bridge.pending_count(), 0);

    let b_ok = bridge.clone();
    let val = request_with_emitter(
        Arc::new(move |_event, payload| {
            let id = payload["id"].as_str().expect("id").to_string();
            assert!(b_ok.resolve(
                &id,
                BridgeOutcome {
                    ok: true,
                    value: None,
                    error: None,
                },
            ));
            Ok(())
        }),
        &bridge,
        StateQuery::new("get"),
    )
    .await
    .expect("ok with None value yields Null");
    assert_eq!(val, Value::Null);
}
