// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use serde_json::json;
use tauri::Manager;

use super::*;
use crate::tauri_test_harness::build_mock_app;

#[tokio::test]
async fn request_with_dropped_sender_returns_explicit_discard_error() {
    let bridge = StateBridgeState::with_timeout(Duration::from_secs(5));
    let bridge_clone = bridge.clone();
    let res = bridge
        .request_with(
            move |payload| {
                bridge_clone.forget(&payload.id);
                Ok(())
            },
            StateQuery::with_key("get", "dropped"),
        )
        .await;
    match res {
        Err(err) => assert!(err.contains("被丢弃"), "{err}"),
        Ok(val) => panic!("expected dropped error, got {val}"),
    }
    assert_eq!(bridge.pending_count(), 0);
}

#[tokio::test]
async fn request_with_emitter_roundtrip_and_failure() {
    let bridge = StateBridgeState::with_timeout(Duration::from_secs(2));
    let b_ok = bridge.clone();
    let ok_val = request_with_emitter(
        Arc::new(move |event, payload| {
            assert_eq!(event, REQUEST_EVENT);
            let id = payload["id"].as_str().expect("id").to_string();
            assert!(b_ok.resolve(
                &id,
                BridgeOutcome {
                    ok: true,
                    value: Some(json!({ "ok": true })),
                    error: None,
                },
            ));
            Ok(())
        }),
        &bridge,
        StateQuery::new("project"),
    )
    .await
    .expect("emitter roundtrip ok");
    assert_eq!(ok_val["ok"], true);

    let err = request_with_emitter(
        Arc::new(|_, _| Err("emitter failed".to_string())),
        &bridge,
        StateQuery::new("project"),
    )
    .await
    .expect_err("emitter failure propagates");
    assert!(err.contains("emitter failed"), "{err}");
}

#[tokio::test(flavor = "current_thread")]
async fn mcp_state_respond_rejects_when_app_is_locked() {
    let _locked = crate::app_lock::TestLockedAppGuard::locked_async().await;
    let (app, _win) = build_mock_app(|builder| builder.manage(StateBridgeState::new()));
    let res = mcp_state_respond(
        app.state::<StateBridgeState>(),
        "any-id".to_string(),
        true,
        None,
        None,
    )
    .await;
    assert!(res.is_err());
}
