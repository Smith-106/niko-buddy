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

#[tokio::test(flavor = "current_thread")]
async fn e4_5_wait_until_ready_enable_prevents_lost_wakeup() {
    let bridge = StateBridgeState::with_timeout(Duration::from_secs(5));
    bridge.signal_webview_unloading();
    assert!(bridge.unloading.load(std::sync::atomic::Ordering::Acquire));

    let b_wait = bridge.clone();
    let waiter = tokio::spawn(async move {
        b_wait.wait_until_ready(Duration::from_secs(5)).await;
    });
    // 让 waiter 先进入 wait_until_ready 并调用 notified.enable() 注册唤醒器
    tokio::task::yield_now().await;

    bridge.signal_webview_ready();
    assert!(!bridge.unloading.load(std::sync::atomic::Ordering::Acquire));

    tokio::time::timeout(Duration::from_millis(300), waiter)
        .await
        .expect("wait_until_ready must wake immediately without lost-wakeup")
        .expect("waiter task ok");

    // 已就绪状态下 wait_until_ready 应立即返回
    tokio::time::timeout(
        Duration::from_millis(100),
        bridge.wait_until_ready(Duration::from_secs(5)),
    )
    .await
    .expect("ready bridge must not block");
}

#[tokio::test(flavor = "current_thread")]
async fn e4_5_mcp_state_respond_allows_lifecycle_signals_while_locked() {
    let _locked = crate::app_lock::TestLockedAppGuard::locked_async().await;
    let (app, _win) = build_mock_app(|builder| builder.manage(StateBridgeState::new()));

    let unloading_ok = mcp_state_respond(
        app.state::<StateBridgeState>(),
        BRIDGE_UNLOADING_SIGNAL_ID.to_string(),
        true,
        None,
        None,
    )
    .await
    .expect("UNLOADING signal must bypass app_lock");
    assert!(unloading_ok);
    assert!(app
        .state::<StateBridgeState>()
        .unloading
        .load(std::sync::atomic::Ordering::Acquire));

    let ready_ok = mcp_state_respond(
        app.state::<StateBridgeState>(),
        BRIDGE_READY_SIGNAL_ID.to_string(),
        true,
        None,
        None,
    )
    .await
    .expect("READY signal must bypass app_lock");
    assert!(ready_ok);
    assert!(!app
        .state::<StateBridgeState>()
        .unloading
        .load(std::sync::atomic::Ordering::Acquire));

    let normal_err = mcp_state_respond(
        app.state::<StateBridgeState>(),
        "normal-query-id".to_string(),
        true,
        Some(json!({ "ok": true })),
        None,
    )
    .await
    .expect_err("normal response must remain blocked when app is locked");
    assert!(normal_err.contains("[app_lock]"), "{normal_err}");
}
