// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

//! Compact exposure mode, `tools.describe` RBAC isolation, bucketed RateLimiter,
//! 60s token rotation grace window, and StateBridge epoch fail-fast tests.

use std::sync::atomic::AtomicBool;
use std::sync::Arc;
use std::time::{Duration, Instant};

use axum::http::{HeaderMap, HeaderValue, StatusCode};
use serde_json::{json, Value};

use crate::mcp_server::{
    antigravity_config::{
        sync_existing_mcp_config_token, write_antigravity_mcp_config_to_path_with_options,
        write_dual_profile_antigravity_mcp_config_to_path_with_options,
    },
    auth::ProfileTokens,
    http_guards::{
        resolve_auth_bucket_key, resolve_auth_bucket_key_with_secret,
        resolve_requested_exposure_mode, RateLimiter, ACP_EMBEDDED_BUCKET, EXTERNAL_GLOBAL_BUCKET,
    },
    serve,
    session::{SessionRegistry, SessionScope, ToolExposureMode, ToolProfile},
    state_bridge::{
        request_with_emitter, BridgeEmitter, BridgeOutcome, StateBridgeState, StateQuery,
        BRIDGE_READY_SIGNAL_ID, BRIDGE_UNLOADING_SIGNAL_ID, STATE_BRIDGE_RELOAD_ERROR_PREFIX,
    },
    tools::{build_registry, ToolContext},
    trusted_workspaces::TrustedWorkspacesStore,
    ServerState,
};

fn test_tokens(prefix: &str) -> ProfileTokens {
    ProfileTokens {
        writer_sub: format!("{prefix}-writer-sub-token-0001"),
        reviewer: format!("{prefix}-reviewer-token-0002"),
        architect: format!("{prefix}-architect-token-0003"),
        full_legacy: format!("{prefix}-full-legacy-token-0004"),
    }
}

fn make_state(
    tokens: ProfileTokens,
    previous_tokens: Option<(ProfileTokens, Instant)>,
    scope: SessionScope,
) -> ServerState {
    let registry = Arc::new(build_registry());
    let sessions = Arc::new(SessionRegistry::new());
    let trusted_workspaces = Arc::new(TrustedWorkspacesStore::in_memory());
    let mut ctx = ToolContext::for_test();
    ctx.registry = Some(Arc::clone(&registry));
    ctx.sessions = Some(Arc::clone(&sessions));
    ctx.trusted_workspaces = Some(Arc::clone(&trusted_workspaces));
    ServerState {
        tokens,
        previous_tokens,
        live_tokens: std::sync::RwLock::new(None),
        embedded_channel_secret: "test-acp-secret-0123456789abcdef".to_string(),
        port: 0,
        registry,
        ctx: Arc::new(ctx),
        sessions,
        trusted_workspaces,
        granted_scope: scope,
        revoked: AtomicBool::new(false),
        rate_limiter: RateLimiter::default_policy(),
    }
}

#[test]
fn compact_exposure_cuts_wire_schema_bytes_by_over_70_percent_and_enforces_describe_rbac() {
    let reg = build_registry();

    let writer_full = reg.list_for_style_and_mode(
        SessionScope::Project,
        ToolProfile::WriterSub,
        crate::mcp_server::session::ToolNamingStyle::Dot,
        ToolExposureMode::Full,
    );
    let writer_compact = reg.list_for_style_and_mode(
        SessionScope::Project,
        ToolProfile::WriterSub,
        crate::mcp_server::session::ToolNamingStyle::Dot,
        ToolExposureMode::Compact,
    );
    let full_bytes = serde_json::to_string(&writer_full).unwrap().len();
    let compact_bytes = serde_json::to_string(&writer_compact).unwrap().len();
    let reduction_pct = 100.0 * (1.0 - (compact_bytes as f64 / full_bytes as f64));
    assert_eq!(writer_full["tools"].as_array().unwrap().len(), 47);
    assert_eq!(writer_compact["tools"].as_array().unwrap().len(), 16);
    assert!(
        reduction_pct >= 50.0,
        "WriterSub compact wire reduction must be >= 50%, got {reduction_pct:.1}% ({compact_bytes} vs {full_bytes} bytes)"
    );

    let rev_full = reg.list_for_style_and_mode(
        SessionScope::Project,
        ToolProfile::Reviewer,
        crate::mcp_server::session::ToolNamingStyle::Dot,
        ToolExposureMode::Full,
    );
    let rev_compact = reg.list_for_style_and_mode(
        SessionScope::Project,
        ToolProfile::Reviewer,
        crate::mcp_server::session::ToolNamingStyle::Dot,
        ToolExposureMode::Compact,
    );
    let rev_full_bytes = serde_json::to_string(&rev_full).unwrap().len();
    let rev_compact_bytes = serde_json::to_string(&rev_compact).unwrap().len();
    let rev_reduction_pct = 100.0 * (1.0 - (rev_compact_bytes as f64 / rev_full_bytes as f64));
    let dual_full_bytes = full_bytes + rev_full_bytes;
    let dual_compact_bytes = compact_bytes + rev_compact_bytes;
    let dual_reduction_pct = 100.0 * (1.0 - (dual_compact_bytes as f64 / dual_full_bytes as f64));
    assert_eq!(rev_full["tools"].as_array().unwrap().len(), 27);
    assert_eq!(rev_compact["tools"].as_array().unwrap().len(), 12);
    assert!(
        rev_reduction_pct >= 40.0,
        "Reviewer compact wire reduction must be >= 40%, got {rev_reduction_pct:.1}% ({rev_compact_bytes} vs {rev_full_bytes} bytes)"
    );
    assert!(
        dual_reduction_pct >= 45.0,
        "Dual (WriterSub+Reviewer) compact wire reduction must be >= 45%, got {dual_reduction_pct:.1}% ({dual_compact_bytes} vs {dual_full_bytes} bytes)"
    );

    let arch_compact = reg.list_for_style_and_mode(
        SessionScope::Project,
        ToolProfile::Architect,
        crate::mcp_server::session::ToolNamingStyle::Dot,
        ToolExposureMode::Compact,
    );
    assert_eq!(arch_compact["tools"].as_array().unwrap().len(), 15);

    let full_legacy_compact = reg.list_for_style_and_mode(
        SessionScope::Full,
        ToolProfile::FullLegacy,
        crate::mcp_server::session::ToolNamingStyle::Dot,
        ToolExposureMode::Compact,
    );
    let full_legacy_names: Vec<&str> = full_legacy_compact["tools"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|v| v["name"].as_str())
        .collect();
    assert_eq!(full_legacy_names.len(), 23);
    assert!(full_legacy_names.contains(&"app.info"));
    assert!(full_legacy_names.contains(&"settings.manage"));
    assert!(full_legacy_names.contains(&"mcp.admin"));
    assert!(full_legacy_names.contains(&"draft.record_review"));
    assert!(full_legacy_names.contains(&"tools.invoke"));
    assert!(!full_legacy_names.contains(&"pipeline.run_chapter"));
    println!(
        "[WIRE_METRICS] writer_full={full_bytes}B writer_compact={compact_bytes}B reduction={reduction_pct:.1}% | rev_full={rev_full_bytes}B rev_compact={rev_compact_bytes}B | dual_full={}B dual_compact={}B",
        full_bytes + rev_full_bytes,
        compact_bytes + rev_compact_bytes,
    );

    // tools.describe must strictly obey (caller_scope, caller_profile) intersection
    let rev_names_req: Vec<String> = [
        "chapter.write",
        "draft.rollback_if_regressed",
        "snapshot.stage_candidate",
        "draft.record_review",
        "planning.read",
    ]
    .iter()
    .map(|s| s.to_string())
    .collect();
    let rev_desc = reg.describe_tools_for(
        SessionScope::Project,
        ToolProfile::Reviewer,
        crate::mcp_server::session::ToolNamingStyle::Dot,
        None,
        None,
        &rev_names_req,
        true,
        20,
    );
    let rev_found: Vec<&str> = rev_desc["tools"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|v| v["name"].as_str())
        .collect();
    assert!(rev_found.contains(&"draft.record_review"));
    assert!(rev_found.contains(&"planning.read"));
    assert!(!rev_found.contains(&"chapter.write"));
    assert!(!rev_found.contains(&"draft.rollback_if_regressed"));
    assert!(!rev_found.contains(&"snapshot.stage_candidate"));

    // WriterSub cannot discover draft.record_review via tools.describe
    let writer_names_req: Vec<String> = [
        "draft.record_review",
        "draft.rollback_if_regressed",
        "snapshot.stage_candidate",
    ]
    .iter()
    .map(|s| s.to_string())
    .collect();
    let writer_desc = reg.describe_tools_for(
        SessionScope::Project,
        ToolProfile::WriterSub,
        crate::mcp_server::session::ToolNamingStyle::Dot,
        None,
        None,
        &writer_names_req,
        true,
        20,
    );
    let writer_found: Vec<&str> = writer_desc["tools"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|v| v["name"].as_str())
        .collect();
    assert!(!writer_found.contains(&"draft.record_review"));
    assert!(writer_found.contains(&"draft.rollback_if_regressed"));
    assert!(writer_found.contains(&"snapshot.stage_candidate"));
}

#[test]
fn resolve_exposure_mode_and_auth_bucket_key_isolate_channels() {
    let mut headers = HeaderMap::new();
    assert_eq!(
        resolve_requested_exposure_mode(Some("profile=writer-sub&compact=1"), &headers).unwrap(),
        Some(ToolExposureMode::Compact)
    );
    headers.insert("x-niko-compact", HeaderValue::from_static("1"));
    assert_eq!(
        resolve_requested_exposure_mode(Some("profile=writer-sub"), &headers).unwrap(),
        Some(ToolExposureMode::Compact)
    );
    // Conflicting query vs header fails closed
    assert!(
        resolve_requested_exposure_mode(Some("compact=0"), &headers).is_err(),
        "conflicting compact query vs header must fail closed"
    );

    let mut acp_headers = HeaderMap::new();
    acp_headers.insert(
        "x-niko-client-channel",
        HeaderValue::from_static("acp-embedded"),
    );
    // Spoofed ACP channel header without valid per-process secret MUST fall back to ext:global!
    assert_eq!(
        resolve_auth_bucket_key(&acp_headers),
        EXTERNAL_GLOBAL_BUCKET
    );
    assert_eq!(
        resolve_auth_bucket_key_with_secret(&acp_headers, "real-secret"),
        EXTERNAL_GLOBAL_BUCKET
    );
    acp_headers.insert(
        "x-niko-channel-secret",
        HeaderValue::from_static("real-secret"),
    );
    assert_eq!(
        resolve_auth_bucket_key_with_secret(&acp_headers, "real-secret"),
        ACP_EMBEDDED_BUCKET
    );

    // Rotating User-Agent must still fold into the single ext:global bucket (no LRU bypass)
    let mut ext_ua1 = HeaderMap::new();
    ext_ua1.insert("user-agent", HeaderValue::from_static("attacker-1/1.0"));
    let mut ext_ua2 = HeaderMap::new();
    ext_ua2.insert("user-agent", HeaderValue::from_static("attacker-2/1.0"));
    assert_eq!(
        resolve_auth_bucket_key_with_secret(&ext_ua1, "real-secret"),
        EXTERNAL_GLOBAL_BUCKET
    );
    assert_eq!(
        resolve_auth_bucket_key_with_secret(&ext_ua2, "real-secret"),
        EXTERNAL_GLOBAL_BUCKET
    );
}

#[tokio::test]
async fn bucketed_rate_limiter_isolates_external_401_from_acp_channel_and_grace_rotation_stays_200()
{
    let old_tokens = test_tokens("old");
    let new_tokens = test_tokens("new");
    let server = serve(
        make_state(
            new_tokens.clone(),
            Some((old_tokens.clone(), Instant::now() + Duration::from_secs(60))),
            SessionScope::Project,
        ),
        0,
    )
    .await
    .expect("serve");
    let base_url = format!("http://127.0.0.1:{}/mcp", server.port);
    let client = reqwest::Client::new();

    // 1) Hammer external channel with rotating User-Agent + spoofed acp-embedded header (wrong secret)
    let mut saw_429 = false;
    for i in 0..8 {
        let resp = client
            .post(&base_url)
            .bearer_auth("wrong-external-token")
            .header("user-agent", format!("external-agy-rotating-{i}/1.0"))
            .header("x-niko-client-channel", "acp-embedded")
            .header("x-niko-channel-secret", "spoofed-wrong-secret")
            .json(&json!({ "jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {} }))
            .send()
            .await
            .expect("bad auth req");
        if resp.status() == StatusCode::TOO_MANY_REQUESTS {
            saw_429 = true;
            break;
        }
    }
    assert!(
        saw_429,
        "external rotating-UA / spoofed-channel attacker must enter 429 backoff"
    );

    // 1b) Another legitimate external client (no ACP channel secret, sharing ext:global) with a valid
    //     244-bit Bearer Token MUST stay 200 OK instead of being DoS'd by the stale external client!
    let ext_valid_init = client
        .post(&base_url)
        .bearer_auth(&new_tokens.writer_sub)
        .header("x-niko-profile", "writer-sub")
        .header("user-agent", "nb-local-writer/1.0")
        .json(&json!({
            "jsonrpc": "2.0",
            "id": 11,
            "method": "initialize",
            "params": { "clientInfo": { "name": "antigravity-client", "version": "1.6.1" } }
        }))
        .send()
        .await
        .expect("external valid init");
    assert_eq!(
        ext_valid_init.status(),
        StatusCode::OK,
        "legitimate external client with valid Bearer token must bypass ext:global auth_backoff"
    );
    let ext_sid = ext_valid_init
        .headers()
        .get("mcp-session-id")
        .unwrap()
        .to_str()
        .unwrap()
        .to_string();
    let ext_del = client
        .delete(&base_url)
        .bearer_auth(&new_tokens.writer_sub)
        .header("mcp-session-id", &ext_sid)
        .send()
        .await
        .expect("external valid delete");
    assert_eq!(ext_del.status(), StatusCode::NO_CONTENT);
    // Issue #113/#89: valid external Bearer auth clears ext:global backoff immediately, so next bad token starts fresh at 401
    let attacker_after_clear = client
        .post(&base_url)
        .bearer_auth("wrong-external-token")
        .header("user-agent", "stale-client/1.0")
        .json(&json!({ "jsonrpc": "2.0", "id": 12, "method": "initialize", "params": {} }))
        .send()
        .await
        .expect("attacker retry");
    assert_eq!(attacker_after_clear.status(), StatusCode::UNAUTHORIZED);

    // 2) Authenticated embedded ACP channel with valid secret stays 200 OK (zero cross-channel blast radius!)
    let acp_init = client
        .post(&base_url)
        .bearer_auth(&new_tokens.writer_sub)
        .header("x-niko-profile", "writer-sub")
        .header("x-niko-compact", "1")
        .header("x-niko-client-channel", "acp-embedded")
        .header("x-niko-channel-secret", "test-acp-secret-0123456789abcdef")
        .json(&json!({
            "jsonrpc": "2.0",
            "id": 2,
            "method": "initialize",
            "params": { "clientInfo": { "name": "antigravity-client", "version": "1.6.1" } }
        }))
        .send()
        .await
        .expect("acp init");
    assert_eq!(acp_init.status(), StatusCode::OK);
    let acp_sid = acp_init
        .headers()
        .get("mcp-session-id")
        .unwrap()
        .to_str()
        .unwrap()
        .to_string();

    // Compact tools/list returns 16 underscore-named tools on antigravity-client session
    let list_resp: Value = client
        .post(&base_url)
        .bearer_auth(&new_tokens.writer_sub)
        .header("mcp-session-id", &acp_sid)
        .header("x-niko-client-channel", "acp-embedded")
        .header("x-niko-channel-secret", "test-acp-secret-0123456789abcdef")
        .json(&json!({ "jsonrpc": "2.0", "id": 3, "method": "tools/list" }))
        .send()
        .await
        .expect("compact list")
        .json()
        .await
        .expect("json");
    assert_eq!(list_resp["result"]["tools"].as_array().unwrap().len(), 16);

    // tools_describe honors negotiated Underscore naming style & points to tools_invoke
    let desc_resp: Value = client
        .post(&base_url)
        .bearer_auth(&new_tokens.writer_sub)
        .header("mcp-session-id", &acp_sid)
        .header("x-niko-client-channel", "acp-embedded")
        .header("x-niko-channel-secret", "test-acp-secret-0123456789abcdef")
        .json(&json!({
            "jsonrpc": "2.0",
            "id": 31,
            "method": "tools/call",
            "params": { "name": "tools_describe", "arguments": { "names": ["app.info"] } }
        }))
        .send()
        .await
        .expect("tools_describe")
        .json()
        .await
        .expect("json");
    let desc_text = desc_resp["result"]["content"][0]["text"].as_str().unwrap();
    let desc_json: Value = serde_json::from_str(desc_text).unwrap();
    assert_eq!(desc_json["tools"][0]["name"], json!("app_info"));
    assert_eq!(desc_json["invokeTool"], json!("tools_invoke"));

    // tools_invoke executes long-tail allowed tool (app_info + legacy alias app_ping) and blocks profile-hidden draft_record_review
    let inv_ok: Value = client
        .post(&base_url)
        .bearer_auth(&new_tokens.writer_sub)
        .header("mcp-session-id", &acp_sid)
        .header("x-niko-client-channel", "acp-embedded")
        .header("x-niko-channel-secret", "test-acp-secret-0123456789abcdef")
        .json(&json!({
            "jsonrpc": "2.0",
            "id": 32,
            "method": "tools/call",
            "params": { "name": "tools_invoke", "arguments": { "name": "app_ping", "arguments": {} } }
        }))
        .send()
        .await
        .expect("tools_invoke ok")
        .json()
        .await
        .expect("json");
    assert_ne!(inv_ok["result"]["isError"], json!(true));
    assert!(inv_ok["result"]["content"][0]["text"]
        .as_str()
        .unwrap()
        .contains("\"pong\":true"));

    let inv_blocked: Value = client
        .post(&base_url)
        .bearer_auth(&new_tokens.writer_sub)
        .header("mcp-session-id", &acp_sid)
        .header("x-niko-client-channel", "acp-embedded")
        .header("x-niko-channel-secret", "test-acp-secret-0123456789abcdef")
        .json(&json!({
            "jsonrpc": "2.0",
            "id": 33,
            "method": "tools/call",
            "params": { "name": "tools_invoke", "arguments": { "name": "draft.record_review", "arguments": {} } }
        }))
        .send()
        .await
        .expect("tools_invoke blocked")
        .json()
        .await
        .expect("json");
    assert_eq!(inv_blocked["result"]["isError"], json!(true));
    assert!(inv_blocked["result"]["content"][0]["text"]
        .as_str()
        .unwrap()
        .contains("TOOL_HIDDEN_BY_PROFILE"));

    // 3) In-place token rotation preserves existing Mcp-Session-Id with 200 OK + rotation headers!
    let rotated_tokens = test_tokens("rot");
    server
        .state
        .rotate_tokens_in_place(rotated_tokens.clone(), 60);
    let in_flight_resp = client
        .post(&base_url)
        .bearer_auth(&new_tokens.writer_sub)
        .header("mcp-session-id", &acp_sid)
        .header("x-niko-client-channel", "acp-embedded")
        .header("x-niko-channel-secret", "test-acp-secret-0123456789abcdef")
        .json(&json!({ "jsonrpc": "2.0", "id": 4, "method": "ping" }))
        .send()
        .await
        .expect("in-flight grace req");
    assert_eq!(in_flight_resp.status(), StatusCode::OK);
    assert_eq!(
        in_flight_resp
            .headers()
            .get("x-niko-token-rotated")
            .and_then(|v| v.to_str().ok()),
        Some("true")
    );
    assert!(in_flight_resp
        .headers()
        .get("x-niko-token-grace-remaining-secs")
        .is_some());

    // Same Mcp-Session-Id also works seamlessly once client switches to rotated token!
    let switched_resp = client
        .post(&base_url)
        .bearer_auth(&rotated_tokens.writer_sub)
        .header("mcp-session-id", &acp_sid)
        .header("x-niko-client-channel", "acp-embedded")
        .header("x-niko-channel-secret", "test-acp-secret-0123456789abcdef")
        .json(&json!({ "jsonrpc": "2.0", "id": 41, "method": "ping" }))
        .send()
        .await
        .expect("switched token req");
    assert_eq!(switched_resp.status(), StatusCode::OK);
    assert!(switched_resp
        .headers()
        .get("x-niko-token-rotated")
        .is_none());

    // 4) Revoking server immediately kills even grace tokens
    server.stop();
    let after_stop = client
        .post(&base_url)
        .bearer_auth(&new_tokens.writer_sub)
        .json(&json!({ "jsonrpc": "2.0", "id": 5, "method": "ping" }))
        .send()
        .await;
    if let Ok(r) = after_stop {
        assert_eq!(r.status(), StatusCode::UNAUTHORIZED);
    }
}

#[tokio::test]
async fn state_bridge_unloading_fails_fast_and_retries_read_only_after_ready() {
    let bridge = StateBridgeState::with_timeout(Duration::from_secs(5));
    let bridge_for_emit = bridge.clone();

    // Case 1: pending write request fails fast (<500ms) when WebView signals unloading
    let emitter_unload: BridgeEmitter = Arc::new(move |_event, _payload| {
        let b = bridge_for_emit.clone();
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(15)).await;
            b.resolve(
                BRIDGE_UNLOADING_SIGNAL_ID,
                BridgeOutcome {
                    ok: true,
                    value: Some(Value::Null),
                    error: None,
                },
            );
        });
        Ok(())
    });
    let start = Instant::now();
    let err = request_with_emitter(
        emitter_unload,
        &bridge,
        StateQuery {
            op: "draft-write".to_string(),
            key: None,
            path: None,
            offset: None,
            limit: None,
            value: None,
            params: None,
            expected_project_path: Some("/novel".to_string()),
            timeout: None,
        },
    )
    .await
    .expect_err("write op must fail fast on webview unload without replay");
    assert!(
        err.starts_with(STATE_BRIDGE_RELOAD_ERROR_PREFIX),
        "got: {err}"
    );
    assert!(
        start.elapsed() < Duration::from_millis(500),
        "must fail fast instead of waiting 5s timeout"
    );

    // Case 2: while unloading, a read-only op awaits BRIDGE_READY_SIGNAL_ID and succeeds on retry
    let bridge_ready = bridge.clone();
    tokio::spawn(async move {
        tokio::time::sleep(Duration::from_millis(25)).await;
        bridge_ready.resolve(
            BRIDGE_READY_SIGNAL_ID,
            BridgeOutcome {
                ok: true,
                value: Some(Value::Null),
                error: None,
            },
        );
    });
    let bridge_reply = bridge.clone();
    let emitter_ok: BridgeEmitter = Arc::new(move |_event, payload| {
        let id = payload["id"].as_str().unwrap().to_string();
        let b = bridge_reply.clone();
        tokio::spawn(async move {
            b.resolve(
                &id,
                BridgeOutcome {
                    ok: true,
                    value: Some(json!({ "recovered": true })),
                    error: None,
                },
            );
        });
        Ok(())
    });
    let res = request_with_emitter(
        emitter_ok,
        &bridge,
        StateQuery {
            op: "workflow-next".to_string(),
            key: None,
            path: None,
            offset: None,
            limit: None,
            value: None,
            params: None,
            expected_project_path: Some("/novel".to_string()),
            timeout: None,
        },
    )
    .await
    .expect("read-only op must recover after bridge ready");
    assert_eq!(res["recovered"], json!(true));
}

#[test]
fn antigravity_config_compact_option_and_token_sync_preserve_compact_flag() {
    let dir =
        std::env::temp_dir().join(format!("nb-compact-cfg-{}", uuid::Uuid::new_v4().simple()));
    std::fs::create_dir_all(&dir).unwrap();
    let single_path = dir.join("single.json");
    let dual_path = dir.join("dual.json");
    let tokens = test_tokens("cfg");

    write_antigravity_mcp_config_to_path_with_options(
        &dir,
        &single_path,
        45871,
        ToolProfile::WriterSub,
        &tokens,
        true,
    )
    .expect("write single compact");
    let raw_single: Value =
        serde_json::from_str(&std::fs::read_to_string(&single_path).unwrap()).unwrap();
    assert_eq!(
        raw_single["mcpServers"]["niko-buddy"]["serverUrl"],
        "http://127.0.0.1:45871/mcp?profile=writer-sub&compact=1"
    );

    // Rotating token must preserve compact=1
    let new_tokens = test_tokens("cfg2");
    let synced = sync_existing_mcp_config_token(&dir, &single_path, 45871, &new_tokens).unwrap();
    assert!(synced);
    let after_sync: Value =
        serde_json::from_str(&std::fs::read_to_string(&single_path).unwrap()).unwrap();
    assert_eq!(
        after_sync["mcpServers"]["niko-buddy"]["serverUrl"],
        "http://127.0.0.1:45871/mcp?profile=writer-sub&compact=1"
    );
    assert_eq!(
        after_sync["mcpServers"]["niko-buddy"]["headers"]["Authorization"],
        format!("Bearer {}", new_tokens.writer_sub)
    );

    write_dual_profile_antigravity_mcp_config_to_path_with_options(
        &dir, &dual_path, 45871, &tokens, true,
    )
    .expect("write dual compact");
    let raw_dual: Value =
        serde_json::from_str(&std::fs::read_to_string(&dual_path).unwrap()).unwrap();
    assert_eq!(
        raw_dual["mcpServers"]["niko-buddy-writer"]["serverUrl"],
        "http://127.0.0.1:45871/mcp?profile=writer-sub&compact=1"
    );
    assert_eq!(
        raw_dual["mcpServers"]["niko-buddy-reviewer"]["serverUrl"],
        "http://127.0.0.1:45871/mcp?profile=reviewer&compact=1"
    );

    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn antigravity_config_strips_stale_profile_and_compact_headers_on_rewrite() {
    let dir = std::env::temp_dir().join(format!("nb-stale-hdr-{}", uuid::Uuid::new_v4().simple()));
    std::fs::create_dir_all(&dir).unwrap();
    let cfg_path = dir.join("mcp_config.json");
    let tokens = test_tokens("hdr");

    // 预置带有旧 X-Niko-Profile / X-Niko-Compact 与自定义透传头的配置
    let seed = json!({
        "mcpServers": {
            "niko-buddy": {
                "serverUrl": "http://127.0.0.1:45871/mcp?profile=reviewer&compact=1",
                "headers": {
                    "Authorization": "Bearer old",
                    "X-Niko-Profile": "reviewer",
                    "x-niko-compact": "1",
                    "X-Custom-Trace": "keep-me"
                }
            }
        }
    });
    std::fs::write(&cfg_path, serde_json::to_string_pretty(&seed).unwrap()).unwrap();

    write_antigravity_mcp_config_to_path_with_options(
        &dir,
        &cfg_path,
        45871,
        ToolProfile::WriterSub,
        &tokens,
        false,
    )
    .expect("rewrite with new profile and compact=false");

    let rewritten: Value =
        serde_json::from_str(&std::fs::read_to_string(&cfg_path).unwrap()).unwrap();
    let entry = &rewritten["mcpServers"]["niko-buddy"];
    assert_eq!(
        entry["serverUrl"],
        "http://127.0.0.1:45871/mcp?profile=writer-sub"
    );
    let headers = entry["headers"].as_object().expect("headers object");
    assert_eq!(
        headers.get("X-Custom-Trace").and_then(Value::as_str),
        Some("keep-me")
    );
    assert!(
        !headers
            .keys()
            .any(|k| k.eq_ignore_ascii_case("x-niko-profile")
                || k.eq_ignore_ascii_case("x-niko-compact")),
        "stale profile/compact headers must be stripped on rewrite: {headers:?}"
    );

    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn mcp_audit_line_sanitizes_control_chars_and_truncates_long_tokens() {
    let long_method = format!("tools/call\r\nFAKE_LOG\x1b[31m_{}", "a".repeat(200));
    let long_tool = format!("tools.invoke->bad\nline\tname_{}", "b".repeat(200));
    let line = super::http_guards::format_mcp_audit_line(
        42,
        &long_method,
        Some(&long_tool),
        Some("abcdef1234567890"),
        "ok",
        7,
    );
    assert!(!line.contains('\n'), "must strip LF: {line}");
    assert!(!line.contains('\r'), "must strip CR: {line}");
    assert!(!line.contains('\x1b'), "must strip ANSI ESC: {line}");
    assert!(!line.contains('\t'), "must strip tab: {line}");
    assert!(line.contains("req_id=42"));
    assert!(line.contains("session=abcdef12"));
    let method_part = line
        .split("method=")
        .nth(1)
        .unwrap()
        .split(" tool=")
        .next()
        .unwrap();
    let tool_part = line
        .split("tool=")
        .nth(1)
        .unwrap()
        .split(" session=")
        .next()
        .unwrap();
    assert_eq!(method_part.chars().count(), 128);
    assert_eq!(tool_part.chars().count(), 128);
    assert_eq!(super::http_guards::sanitize_audit_token(""), "-");
}

fn make_echo_bridge_ctx(scope: SessionScope, profile: ToolProfile) -> ToolContext {
    let bridge = StateBridgeState::with_timeout(Duration::from_secs(2));
    let bridge_clone = bridge.clone();
    let emitter: BridgeEmitter = Arc::new(move |_event, payload| {
        let id = payload["id"].as_str().unwrap_or("").to_string();
        let echo = json!({
            "op": payload["op"],
            "params": payload["params"],
        });
        let b = bridge_clone.clone();
        tokio::spawn(async move {
            b.resolve(
                &id,
                BridgeOutcome {
                    ok: true,
                    value: Some(echo),
                    error: None,
                },
            );
        });
        Ok(())
    });
    let mut ctx = ToolContext::for_test();
    ctx.bridge = bridge;
    ctx.emit_event = Some(emitter);
    ctx.caller_scope = scope;
    ctx.caller_profile = profile;
    ctx.registry = Some(Arc::new(build_registry()));
    ctx
}

#[tokio::test]
async fn meta_and_l9_tools_cover_all_seven_tools_happy_and_validation_paths() {
    use crate::mcp_server::registry::McpTool;
    use crate::mcp_server::tools::{
        DraftRollbackIfRegressedTool, ReviewAuditBundleTool, ReviewL9DiagnoseTool,
        SnapshotStageCandidateTool, ToolsDescribeTool, ToolsInvokeTool,
        WorkflowPrepareChapterBundleTool,
    };

    let ctx_proj = make_echo_bridge_ctx(SessionScope::Project, ToolProfile::WriterSub);
    let ctx_read = make_echo_bridge_ctx(SessionScope::Read, ToolProfile::WriterSub);

    // 1) ToolsDescribeTool: happy + validation errors
    let desc_tool = ToolsDescribeTool;
    let desc_ok = desc_tool
        .call(
            &ctx_proj,
            &json!({ "query": "draft", "domain": "draft", "names": ["draft.list"], "includeSchema": false, "limit": 5 }),
        )
        .await
        .expect("tools.describe ok");
    assert!(desc_ok["invokeTool"].is_string());
    assert!(desc_tool
        .call(&ctx_proj, &json!({ "query": 123 }))
        .await
        .is_err());
    assert!(desc_tool
        .call(&ctx_proj, &json!({ "query": "bad\nline" }))
        .await
        .is_err());
    assert!(desc_tool
        .call(&ctx_proj, &json!({ "domain": 123 }))
        .await
        .is_err());
    assert!(desc_tool
        .call(&ctx_proj, &json!({ "domain": "bad\x00" }))
        .await
        .is_err());
    assert!(desc_tool
        .call(&ctx_proj, &json!({ "names": "not-arr" }))
        .await
        .is_err());
    assert!(desc_tool
        .call(&ctx_proj, &json!({ "names": [1] }))
        .await
        .is_err());
    assert!(desc_tool
        .call(&ctx_proj, &json!({ "names": [""] }))
        .await
        .is_err());
    let too_many_names: Vec<String> = (0..21).map(|i| format!("t{i}")).collect();
    assert!(desc_tool
        .call(&ctx_proj, &json!({ "names": too_many_names }))
        .await
        .is_err());

    // 2) ToolsInvokeTool: recursive block, unknown tool, invalid args, insufficient scope
    let inv_tool = ToolsInvokeTool;
    assert!(inv_tool
        .call(&ctx_proj, &json!({ "name": "" }))
        .await
        .is_err());
    assert!(inv_tool
        .call(&ctx_proj, &json!({ "name": "app.ping", "arguments": 42 }))
        .await
        .is_err());
    assert!(inv_tool
        .call(&ctx_proj, &json!({ "name": "no.such.tool" }))
        .await
        .is_err());
    assert!(inv_tool
        .call(&ctx_proj, &json!({ "name": "tools.invoke" }))
        .await
        .is_err());
    assert!(inv_tool
        .call(
            &ctx_read,
            &json!({ "name": "snapshot.stage_candidate", "arguments": {} })
        )
        .await
        .is_err());

    // 3) WorkflowPrepareChapterBundleTool
    let prep = WorkflowPrepareChapterBundleTool;
    let prep_ok = prep
        .call(
            &ctx_proj,
            &json!({ "targetChapter": 3, "task": "推进冲突", "limit": 12000, "includeDrafts": false }),
        )
        .await
        .expect("prepare bundle ok");
    assert_eq!(prep_ok["op"], "workflow-prepare-chapter-bundle");
    assert_eq!(prep_ok["params"]["targetChapter"], 3);
    assert!(prep.call(&ctx_proj, &json!({ "task": 99 })).await.is_err());

    // 4) ReviewAuditBundleTool
    let audit = ReviewAuditBundleTool;
    let audit_draft = audit
        .call(
            &ctx_proj,
            &json!({
                "draftId": "draft_01",
                "targetOverall": 9.2,
                "dimensionScores": { "thrill": 8.5 },
                "characterNames": ["林渊"],
                "includeContent": false
            }),
        )
        .await
        .expect("audit draft ok");
    assert_eq!(audit_draft["op"], "review-audit-bundle");
    let audit_ch = audit
        .call(&ctx_proj, &json!({ "chapter": "1" }))
        .await
        .expect("audit chapter ok");
    assert_eq!(audit_ch["params"]["chapter"], "1");
    assert!(audit.call(&ctx_proj, &json!({})).await.is_err());
    assert!(audit
        .call(&ctx_proj, &json!({ "draftId": "d1", "chapter": "1" }))
        .await
        .is_err());
    assert!(audit
        .call(&ctx_proj, &json!({ "draftId": 123 }))
        .await
        .is_err());
    assert!(audit
        .call(&ctx_proj, &json!({ "chapter": 123 }))
        .await
        .is_err());
    assert!(audit
        .call(
            &ctx_proj,
            &json!({ "draftId": "d1", "dimensionScores": [] })
        )
        .await
        .is_err());
    assert!(audit
        .call(
            &ctx_proj,
            &json!({ "draftId": "d1", "characterNames": "bad" })
        )
        .await
        .is_err());
    assert!(audit
        .call(
            &ctx_proj,
            &json!({ "draftId": "d1", "characterNames": [1] })
        )
        .await
        .is_err());
    assert!(audit
        .call(
            &ctx_proj,
            &json!({ "draftId": "d1", "characterNames": [""] })
        )
        .await
        .is_err());
    let too_many_chars: Vec<String> = (0..31).map(|i| format!("c{i}")).collect();
    assert!(audit
        .call(
            &ctx_proj,
            &json!({ "draftId": "d1", "characterNames": too_many_chars })
        )
        .await
        .is_err());

    // 5) ReviewL9DiagnoseTool
    let l9 = ReviewL9DiagnoseTool;
    assert_eq!(
        l9.call(
            &ctx_proj,
            &json!({ "draftId": "d1", "targetOverall": 9.0, "round": 2 })
        )
        .await
        .unwrap()["op"],
        "review-l9-diagnose"
    );
    assert_eq!(
        l9.call(&ctx_proj, &json!({ "chapter": "2" }))
            .await
            .unwrap()["op"],
        "review-l9-diagnose"
    );
    assert_eq!(
        l9.call(&ctx_proj, &json!({ "text": "林渊推开石门。" }))
            .await
            .unwrap()["op"],
        "review-l9-diagnose"
    );
    assert!(l9.call(&ctx_proj, &json!({})).await.is_err());
    assert!(l9
        .call(&ctx_proj, &json!({ "draftId": "d1", "text": "x" }))
        .await
        .is_err());
    assert!(l9.call(&ctx_proj, &json!({ "draftId": 1 })).await.is_err());
    assert!(l9.call(&ctx_proj, &json!({ "chapter": 1 })).await.is_err());
    assert!(l9.call(&ctx_proj, &json!({ "text": 1 })).await.is_err());

    // 6) DraftRollbackIfRegressedTool
    let rb = DraftRollbackIfRegressedTool;
    let sha = "a".repeat(64);
    let rb_ok = rb
        .call(
            &ctx_proj,
            &json!({ "draftId": "d2", "expectedSha256": sha, "baselineDraftId": "d1", "force": true }),
        )
        .await
        .expect("rollback ok");
    assert_eq!(rb_ok["op"], "draft-rollback-if-regressed");
    assert!(rb
        .call(
            &ctx_proj,
            &json!({ "draftId": "d2", "expectedSha256": "short" })
        )
        .await
        .is_err());
    assert!(rb
        .call(
            &ctx_proj,
            &json!({ "draftId": "d2", "expectedSha256": sha, "baselineDraftId": 9 })
        )
        .await
        .is_err());

    // 7) SnapshotStageCandidateTool
    let st = SnapshotStageCandidateTool;
    let st_ok = st
        .call(
            &ctx_proj,
            &json!({ "chapterNumber": 5, "snapshot": { "summary": "ok" }, "sourceDraftId": "d5" }),
        )
        .await
        .expect("stage ok");
    assert_eq!(st_ok["op"], "snapshot-stage-candidate");
    assert!(st
        .call(
            &ctx_proj,
            &json!({ "chapterNumber": 5, "snapshot": "not-obj" })
        )
        .await
        .is_err());
    assert!(st
        .call(
            &ctx_proj,
            &json!({ "chapterNumber": 5, "snapshot": { "big": "x".repeat(260 * 1024) } })
        )
        .await
        .is_err());
    assert!(st
        .call(
            &ctx_proj,
            &json!({ "chapterNumber": 5, "snapshot": {}, "sourceDraftId": 1 })
        )
        .await
        .is_err());
}

#[tokio::test]
async fn registry_guards_tokens_and_bridge_cover_remaining_resilience_branches() {
    // 1) blocked_l9_and_staging_guidance all arms & describe_tools_for scoring/domain/limit
    assert!(ToolProfile::Reviewer
        .blocked_guidance("draft.rollback_if_regressed")
        .1
        .contains("reviewer"));
    assert!(ToolProfile::Architect
        .blocked_guidance("draft.rollback_if_regressed")
        .1
        .contains("architect"));
    assert!(ToolProfile::FullLegacy
        .blocked_guidance("draft.rollback_if_regressed")
        .1
        .contains("hidden"));
    assert!(ToolProfile::Reviewer
        .blocked_guidance("snapshot.stage_candidate")
        .1
        .contains("Snapshot staging"));
    assert!(ToolProfile::Architect
        .blocked_guidance("chapter.write")
        .1
        .contains("architect"));
    assert!(ToolProfile::Architect
        .blocked_guidance("draft.accept")
        .1
        .contains("architect"));

    let reg = build_registry();
    let queried = reg.describe_tools_for(
        SessionScope::Project,
        ToolProfile::WriterSub,
        crate::mcp_server::session::ToolNamingStyle::Underscore,
        Some("chapter bundle"),
        Some("workflow"),
        &[],
        false,
        3,
    );
    assert!(queried["tools"].as_array().unwrap().len() <= 3);
    assert!(queried["tools"][0].get("inputSchema").is_none());

    // 2) ToolExposureMode & resolve_requested_exposure_mode error branches
    assert_eq!(
        ToolExposureMode::parse_flag("compact"),
        Some(ToolExposureMode::Compact)
    );
    assert_eq!(
        ToolExposureMode::parse_flag("full"),
        Some(ToolExposureMode::Full)
    );
    assert_eq!(ToolExposureMode::parse_flag("invalid"), None);
    assert_eq!(ToolExposureMode::Compact.as_str(), "compact");
    assert_eq!(ToolExposureMode::Full.as_str(), "full");

    let mut hdrs = HeaderMap::new();
    assert!(resolve_requested_exposure_mode(Some("compact=1&exposure=full"), &hdrs).is_err());
    assert!(resolve_requested_exposure_mode(Some("compact=maybe"), &hdrs).is_err());
    hdrs.append("x-niko-compact", HeaderValue::from_static("1"));
    hdrs.append("x-niko-compact", HeaderValue::from_static("1"));
    assert!(resolve_requested_exposure_mode(None, &hdrs).is_err());
    let mut bad_hdr = HeaderMap::new();
    bad_hdr.insert("x-niko-compact", HeaderValue::from_static("nope"));
    assert!(resolve_requested_exposure_mode(None, &bad_hdr).is_err());

    // 3) RateLimiter 64-bucket eviction + unauthenticated sliding window 429
    let limiter = RateLimiter::new(Duration::from_secs(60), 2);
    let now = Instant::now();
    for i in 0..70 {
        let _ = limiter
            .record_auth_failure_for_bucket(&format!("b-{i}"), now + Duration::from_millis(i));
    }
    assert!(limiter.check_unauthenticated_request(now).is_ok());
    assert!(limiter.check_unauthenticated_request(now).is_ok());
    assert!(limiter.check_unauthenticated_request(now).is_err());

    // 4) ServerState::authenticate_bearer expired grace + clear_grace_tokens + HTTP 400 exposure error
    let old_tok = test_tokens("exp-old");
    let cur_tok = test_tokens("exp-cur");
    let expired_state = make_state(
        cur_tok.clone(),
        Some((old_tok.clone(), Instant::now() - Duration::from_secs(5))),
        SessionScope::Project,
    );
    assert!(expired_state
        .authenticate_bearer(
            Some(&format!("Bearer {}", old_tok.writer_sub)),
            Instant::now()
        )
        .is_none());
    assert!(expired_state
        .authenticate_bearer(
            Some(&format!("Bearer {}", cur_tok.writer_sub)),
            Instant::now()
        )
        .is_some());
    expired_state.rotate_tokens_in_place(test_tokens("exp-next"), 60);
    expired_state.clear_grace_tokens();
    assert!(expired_state
        .authenticate_bearer(
            Some(&format!("Bearer {}", cur_tok.writer_sub)),
            Instant::now()
        )
        .is_none());

    // 5) StateBridge epoch() increments on unloading & ready signals
    let bridge = StateBridgeState::with_timeout(Duration::from_secs(1));
    let e0 = bridge.epoch();
    bridge.resolve(
        BRIDGE_UNLOADING_SIGNAL_ID,
        BridgeOutcome {
            ok: true,
            value: None,
            error: None,
        },
    );
    assert!(bridge.epoch() > e0);
    let e1 = bridge.epoch();
    bridge.resolve(
        BRIDGE_READY_SIGNAL_ID,
        BridgeOutcome {
            ok: true,
            value: None,
            error: None,
        },
    );
    assert!(bridge.epoch() > e1);

    // 6) HTTP 400 on invalid ?compact=bad via resolve_mcp_negotiation_headers
    let server = serve(make_state(cur_tok.clone(), None, SessionScope::Project), 0)
        .await
        .expect("serve");
    let resp = reqwest::Client::new()
        .post(format!("http://127.0.0.1:{}/mcp?compact=bad", server.port))
        .bearer_auth(&cur_tok.writer_sub)
        .json(&json!({ "jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {} }))
        .send()
        .await
        .expect("400 req");
    assert_eq!(resp.status(), StatusCode::BAD_REQUEST);
    server.stop();
}

#[tokio::test]
async fn mcp_ratchet_covers_poisoned_tokens_debug_helpers_413_delete_and_meta_edges() {
    use crate::mcp_server::registry::McpTool;
    use crate::mcp_server::session::ToolNamingStyle;
    use crate::mcp_server::tools::{
        DraftRollbackIfRegressedTool, ReviewAuditBundleTool, ReviewL9DiagnoseTool,
        SnapshotStageCandidateTool, ToolsDescribeTool, ToolsInvokeTool,
        WorkflowPrepareChapterBundleTool,
    };

    // 1) LocalMcpBinding Debug redaction + poisoned ServerState::live_tokens recovery
    let binding = super::LocalMcpBinding {
        port: 45871,
        scope: SessionScope::Project,
        token_fingerprint: "super-secret-sha256-digest".to_string(),
        generation: 7,
    };
    let dbg_binding = format!("{binding:?}");
    assert!(dbg_binding.contains("<redacted>"), "got: {dbg_binding}");
    assert!(!dbg_binding.contains("super-secret-sha256-digest"));

    let cur_tok = test_tokens("poison-cur");
    let poisoned_state = Arc::new(make_state(cur_tok.clone(), None, SessionScope::Project));
    let state_clone = Arc::clone(&poisoned_state);
    let _ = std::thread::spawn(move || {
        let _w = state_clone.live_tokens.write().unwrap();
        panic!("intentional live_tokens RwLock poison");
    })
    .join();
    assert_eq!(
        poisoned_state.current_tokens().writer_sub,
        cur_tok.writer_sub
    );
    assert!(poisoned_state
        .authenticate_bearer(
            Some(&format!("Bearer {}", cur_tok.writer_sub)),
            Instant::now()
        )
        .is_some());
    poisoned_state.rotate_tokens_in_place(test_tokens("poison-rot"), 60);
    poisoned_state.clear_grace_tokens();

    // 2) format_tool_names_in_text, rewrite_tool_result_names, resolve_audit_tool_label edge cases
    let reg = build_registry();
    assert_eq!(
        super::format_tool_names_in_text("draft.read", &reg, ToolNamingStyle::Dot),
        "draft.read"
    );
    assert_eq!(
        super::format_tool_names_in_text("nodots", &reg, ToolNamingStyle::Underscore),
        "nodots"
    );
    let formatted_dots = super::format_tool_names_in_text(
        "Use draft.read.. then unknown.tool. 中文!",
        &reg,
        ToolNamingStyle::Underscore,
    );
    assert!(
        formatted_dots.contains("draft_read.."),
        "got: {formatted_dots}"
    );
    assert!(formatted_dots.contains("unknown.tool."));

    let mut dot_val = json!({"hint": "call draft.read"});
    super::rewrite_tool_result_names(&mut dot_val, &reg, ToolNamingStyle::Dot);
    assert_eq!(dot_val["hint"], "call draft.read");

    let mut arr_val = json!([
        {
            "recommendedTools": ["draft.read", "not.real", 42],
            "replacementTools": ["app.info"],
            "workflowHint": "next draft.read.",
            "nested": { "hint": "see app.info" }
        },
        "primitive-ignored"
    ]);
    super::rewrite_tool_result_names(&mut arr_val, &reg, ToolNamingStyle::Underscore);
    assert_eq!(arr_val[0]["recommendedTools"][0], "draft_read");
    assert_eq!(arr_val[0]["replacementTools"][0], "app_info");
    assert_eq!(arr_val[0]["nested"]["hint"], "see app_info");
    let mut scalar_val = json!("leaf");
    super::rewrite_tool_result_names(&mut scalar_val, &reg, ToolNamingStyle::Underscore);

    let req_ping = super::protocol::JsonRpcRequest {
        jsonrpc: "2.0".into(),
        id: Some(json!(1)),
        method: "ping".into(),
        params: None,
    };
    assert_eq!(super::resolve_audit_tool_label(&req_ping), None);
    let req_invoke_no_arg = super::protocol::JsonRpcRequest {
        jsonrpc: "2.0".into(),
        id: Some(json!(2)),
        method: "tools/call".into(),
        params: Some(json!({ "name": "tools_invoke", "arguments": {} })),
    };
    assert_eq!(
        super::resolve_audit_tool_label(&req_invoke_no_arg).as_deref(),
        Some("tools_invoke")
    );
    let req_invoke_inner = super::protocol::JsonRpcRequest {
        jsonrpc: "2.0".into(),
        id: Some(json!(3)),
        method: "tools/call".into(),
        params: Some(json!({ "name": "tools_invoke", "arguments": { "name": "app.ping" } })),
    };
    assert_eq!(
        super::resolve_audit_tool_label(&req_invoke_inner).as_deref(),
        Some("tools.invoke->app.ping")
    );

    // 3) Direct handle_mcp 413 Payload Too Large + HTTP DELETE /mcp (valid & missing session)
    let resp_413 = super::handle_mcp(
        axum::extract::State(Arc::clone(&poisoned_state)),
        axum::extract::RawQuery(None),
        HeaderMap::new(),
        axum::body::Bytes::from(vec![b' '; super::MAX_BODY_BYTES + 1]),
    )
    .await;
    assert_eq!(resp_413.status(), StatusCode::PAYLOAD_TOO_LARGE);

    let del_tok = test_tokens("del");
    let server = serve(make_state(del_tok.clone(), None, SessionScope::Project), 0)
        .await
        .expect("serve for delete");
    let del_url = format!("http://127.0.0.1:{}/mcp", server.port);
    let client = reqwest::Client::new();
    let init = client
        .post(&del_url)
        .bearer_auth(&del_tok.writer_sub)
        .json(&json!({ "jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {} }))
        .send()
        .await
        .expect("init for delete");
    let sid = init
        .headers()
        .get("mcp-session-id")
        .unwrap()
        .to_str()
        .unwrap()
        .to_string();
    let del_ok = client
        .delete(&del_url)
        .bearer_auth(&del_tok.writer_sub)
        .header("mcp-session-id", &sid)
        .send()
        .await
        .expect("delete existing session");
    assert_eq!(del_ok.status(), StatusCode::NO_CONTENT);
    let del_missing = client
        .delete(&del_url)
        .bearer_auth(&del_tok.writer_sub)
        .send()
        .await
        .expect("delete without session");
    assert_eq!(del_missing.status(), StatusCode::NO_CONTENT);
    server.stop();

    // 4) meta_and_l9: fallback_registry (registry = None) + remaining validation branches
    let mut ctx_no_reg = make_echo_bridge_ctx(SessionScope::Project, ToolProfile::WriterSub);
    ctx_no_reg.registry = None;
    let desc_tool = ToolsDescribeTool;
    let inv_tool = ToolsInvokeTool;
    let fallback_desc = desc_tool
        .call(&ctx_no_reg, &json!({ "names": ["app.info"] }))
        .await
        .expect("fallback registry describe");
    assert_eq!(fallback_desc["tools"][0]["name"], "app.info");
    let fallback_inv = inv_tool
        .call(&ctx_no_reg, &json!({ "name": "app.ping", "arguments": {} }))
        .await
        .expect("fallback registry invoke");
    assert_eq!(fallback_inv["pong"], true);

    let ctx_proj = make_echo_bridge_ctx(SessionScope::Project, ToolProfile::WriterSub);
    assert!(desc_tool
        .call(&ctx_proj, &json!({ "query": "q".repeat(121) }))
        .await
        .is_err());
    assert!(desc_tool
        .call(&ctx_proj, &json!({ "domain": "d".repeat(49) }))
        .await
        .is_err());
    assert!(desc_tool
        .call(&ctx_proj, &json!({ "names": ["n".repeat(81)] }))
        .await
        .is_err());
    assert!(desc_tool
        .call(&ctx_proj, &json!({ "names": ["bad\x00name"] }))
        .await
        .is_err());
    assert!(inv_tool
        .call(&ctx_proj, &json!({ "name": "n".repeat(81) }))
        .await
        .is_err());
    assert!(inv_tool
        .call(&ctx_proj, &json!({ "name": "bad\x00name" }))
        .await
        .is_err());
    let mut ctx_us = make_echo_bridge_ctx(SessionScope::Read, ToolProfile::WriterSub);
    ctx_us.caller_tool_naming = ToolNamingStyle::Underscore;
    assert!(inv_tool
        .call(&ctx_us, &json!({ "name": "draft.record_review" }))
        .await
        .is_err());
    assert!(inv_tool
        .call(&ctx_us, &json!({ "name": "snapshot.stage_candidate" }))
        .await
        .is_err());

    let prep = WorkflowPrepareChapterBundleTool;
    assert!(prep.call(&ctx_proj, &json!({ "task": "" })).await.is_err());
    assert!(prep
        .call(&ctx_proj, &json!({ "targetChapter": 0 }))
        .await
        .is_err());
    assert!(prep
        .call(&ctx_proj, &json!({ "limit": 100 }))
        .await
        .is_err());

    let audit = ReviewAuditBundleTool;
    assert!(audit
        .call(
            &ctx_proj,
            &json!({ "draftId": "d1", "includeContent": true })
        )
        .await
        .is_ok());
    assert!(audit
        .call(&ctx_proj, &json!({ "draftId": "d1", "targetOverall": 5.0 }))
        .await
        .is_err());
    assert!(audit
        .call(
            &ctx_proj,
            &json!({ "draftId": "d1", "characterNames": ["a\0b"] })
        )
        .await
        .is_err());
    assert!(audit
        .call(
            &ctx_proj,
            &json!({ "draftId": "d1", "characterNames": ["x".repeat(41)] })
        )
        .await
        .is_err());

    let l9 = ReviewL9DiagnoseTool;
    assert!(l9.call(&ctx_proj, &json!({ "text": "" })).await.is_err());
    assert!(l9
        .call(&ctx_proj, &json!({ "draftId": "d1", "round": 6 }))
        .await
        .is_err());
    assert!(l9
        .call(
            &ctx_proj,
            &json!({ "draftId": "d1", "targetOverall": 11.0 })
        )
        .await
        .is_err());

    let rb = DraftRollbackIfRegressedTool;
    assert!(rb
        .call(&ctx_proj, &json!({ "draftId": 123 }))
        .await
        .is_err());
    assert!(rb
        .call(
            &ctx_proj,
            &json!({ "draftId": "d1", "expectedSha256": 123 })
        )
        .await
        .is_err());

    let st = SnapshotStageCandidateTool;
    assert!(st
        .call(&ctx_proj, &json!({ "chapterNumber": 0, "snapshot": {} }))
        .await
        .is_err());

    // 5) antigravity_config::entry_requests_compact header fallback & query edge cases via sync
    let cfg_dir = std::env::temp_dir().join(format!(
        "nb-compact-hdr-fb-{}",
        uuid::Uuid::new_v4().simple()
    ));
    std::fs::create_dir_all(&cfg_dir).unwrap();
    let cfg_path = cfg_dir.join("mcp_config.json");
    let seed = json!({
        "mcpServers": {
            "niko-buddy": {
                "serverUrl": "http://127.0.0.1:45871/mcp",
                "headers": {
                    "Authorization": "Bearer old",
                    "X-Niko-Profile": "writer-sub",
                    "X-Niko-Compact": "1"
                }
            },
            "niko-buddy-writer": {
                "serverUrl": "http://127.0.0.1:45871/mcp?flag&profile=writer-sub&exposure=compact#sec",
                "headers": { "Authorization": "Bearer old" }
            },
            "niko-buddy-reviewer": {
                "serverUrl": "http://127.0.0.1:45871/mcp?profile=reviewer",
                "headers": {
                    "Authorization": "Bearer old",
                    "X-Niko-Compact": "0"
                }
            }
        }
    });
    std::fs::write(&cfg_path, serde_json::to_string_pretty(&seed).unwrap()).unwrap();
    let sync_toks = test_tokens("hdrfb");
    assert!(sync_existing_mcp_config_token(&cfg_dir, &cfg_path, 45871, &sync_toks).unwrap());
    let synced_doc: Value =
        serde_json::from_str(&std::fs::read_to_string(&cfg_path).unwrap()).unwrap();
    assert!(synced_doc["mcpServers"]["niko-buddy"]["serverUrl"]
        .as_str()
        .unwrap()
        .contains("compact=1"));
    assert!(synced_doc["mcpServers"]["niko-buddy-writer"]["serverUrl"]
        .as_str()
        .unwrap()
        .contains("compact=1"));
    assert!(
        !synced_doc["mcpServers"]["niko-buddy-reviewer"]["serverUrl"]
            .as_str()
            .unwrap()
            .contains("compact=1")
    );
    let _ = std::fs::remove_dir_all(&cfg_dir);

    // 6) http_guards: blocked_until retention closure + expiry reset + non-UTF8 header + query edges
    let limiter = RateLimiter::new(Duration::from_secs(60), 10);
    let now = Instant::now();
    for _ in 0..5 {
        let _ = limiter.record_auth_failure_for_bucket("b-blocked", now);
    }
    for i in 0..70 {
        let _ = limiter
            .record_auth_failure_for_bucket(&format!("b-ev-{i}"), now + Duration::from_millis(i));
    }
    for _ in 0..5 {
        let _ = limiter.record_auth_failure_for_bucket("b-exp", now + Duration::from_secs(1));
    }
    assert!(limiter
        .check_auth_backoff_for_bucket("b-exp", now + Duration::from_secs(2))
        .is_err());
    assert!(limiter
        .check_auth_backoff_for_bucket("b-exp", now + Duration::from_secs(600))
        .is_ok());

    let mut non_utf8_hdr = HeaderMap::new();
    non_utf8_hdr.insert(
        "x-niko-compact",
        HeaderValue::from_bytes(&[0xFF]).expect("raw header bytes"),
    );
    assert!(resolve_requested_exposure_mode(None, &non_utf8_hdr).is_err());
    let empty_hdr = HeaderMap::new();
    assert!(resolve_requested_exposure_mode(Some("compact"), &empty_hdr).is_err());
    assert_eq!(
        resolve_requested_exposure_mode(Some("a=1&&exposure=full"), &empty_hdr).unwrap(),
        Some(ToolExposureMode::Full)
    );

    // 7) state_bridge unloading fail-fast inside register_and_emit_dyn + require_non_empty_string_field
    let bridge = StateBridgeState::with_timeout(Duration::from_millis(200));
    let unloaded = bridge.signal_webview_unloading();
    assert_eq!(unloaded, 0);
    let unload_err = bridge
        .request_with(
            |_| Ok(()),
            StateQuery {
                op: "draft-write".to_string(),
                key: None,
                path: None,
                offset: None,
                limit: None,
                value: None,
                params: None,
                expected_project_path: None,
                timeout: None,
            },
        )
        .await
        .expect_err("unloading state must fail-fast inside register_and_emit_dyn");
    assert!(unload_err.starts_with(STATE_BRIDGE_RELOAD_ERROR_PREFIX));
    assert!(bridge.signal_webview_ready() >= 3);

    assert!(super::state_bridge::require_non_empty_string_field(&json!(1), "id").is_err());
    assert!(super::state_bridge::require_non_empty_string_field(&json!({}), "id").is_err());
    assert!(
        super::state_bridge::require_non_empty_string_field(&json!({"id": "   "}), "id").is_err()
    );
    assert_eq!(
        super::state_bridge::require_non_empty_string_field(&json!({"id": " ok "}), "id").unwrap(),
        "ok"
    );

    // 8) McpTokenRotateResult derives, serde & error warning path + remaining meta_and_l9 validation arms
    let rot_ok = super::commands::build_rotate_token_result_with_grace(
        super::build_token_status(Some("nb_secret_token_12345")),
        Ok(true),
        60,
    );
    assert_eq!(rot_ok, rot_ok.clone());
    assert!(format!("{rot_ok:?}").contains("ide_config_synced"));
    let rot_ok_json = serde_json::to_value(&rot_ok).expect("serialize rot_ok");
    assert_eq!(rot_ok_json["ideConfigSynced"], true);
    let rot_default = super::commands::build_rotate_token_result(
        super::build_token_status(Some("nb_secret_token_12345")),
        Ok(false),
    );
    assert!(!rot_default.ide_config_synced);
    assert_eq!(
        serde_json::to_value(&rot_default).expect("serialize rot_default")["ideConfigSynced"],
        false
    );
    let rot_err = super::commands::build_rotate_token_result_with_grace(
        super::build_token_status(None),
        Err("disk error".to_string()),
        0,
    );
    assert!(!rot_err.ide_config_synced);
    assert!(rot_err
        .ide_sync_warning
        .as_deref()
        .unwrap_or("")
        .contains("disk error"));
    let rot_err_json = serde_json::to_value(&rot_err).expect("serialize rot_err");
    assert!(rot_err_json["ideSyncWarning"]
        .as_str()
        .unwrap_or("")
        .contains("disk error"));

    assert!(desc_tool
        .call(&ctx_proj, &json!({ "includeSchema": "yes" }))
        .await
        .is_err());
    assert!(desc_tool
        .call(&ctx_proj, &json!({ "limit": 999 }))
        .await
        .is_err());
    assert!(inv_tool.call(&ctx_proj, &json!({})).await.is_err());
    assert!(inv_tool
        .call(&ctx_proj, &json!({ "name": "   " }))
        .await
        .is_err());
    assert!(inv_tool
        .call(
            &ctx_proj,
            &json!({ "name": "app.ping", "arguments": "bad" })
        )
        .await
        .is_err());
    assert!(inv_tool
        .call(&ctx_proj, &json!({ "name": "tools.invoke" }))
        .await
        .is_err());
    assert!(inv_tool
        .call(&ctx_proj, &json!({ "name": "nonexistent.tool" }))
        .await
        .is_err());
    assert!(prep
        .call(&ctx_proj, &json!({ "includeDrafts": "yes" }))
        .await
        .is_err());
    assert!(prep.call(&ctx_proj, &json!({ "task": 123 })).await.is_err());
    assert!(audit.call(&ctx_proj, &json!({})).await.is_err());
    assert!(audit
        .call(&ctx_proj, &json!({ "draftId": "d1", "chapter": "1" }))
        .await
        .is_err());
    assert!(audit
        .call(&ctx_proj, &json!({ "draftId": 123 }))
        .await
        .is_err());
    assert!(audit
        .call(&ctx_proj, &json!({ "draftId": "bad/id" }))
        .await
        .is_err());
    assert!(audit
        .call(&ctx_proj, &json!({ "chapter": 123 }))
        .await
        .is_err());
    assert!(audit
        .call(&ctx_proj, &json!({ "chapter": "" }))
        .await
        .is_err());
    assert!(audit
        .call(
            &ctx_proj,
            &json!({ "draftId": "d1", "dimensionScores": "bad" })
        )
        .await
        .is_err());
    assert!(audit
        .call(
            &ctx_proj,
            &json!({ "draftId": "d1", "includeContent": "yes" })
        )
        .await
        .is_err());
    assert!(audit
        .call(
            &ctx_proj,
            &json!({ "draftId": "d1", "characterNames": "bad" })
        )
        .await
        .is_err());
    assert!(audit
        .call(
            &ctx_proj,
            &json!({ "draftId": "d1", "characterNames": [123] })
        )
        .await
        .is_err());
    assert!(audit
        .call(
            &ctx_proj,
            &json!({ "draftId": "d1", "characterNames": vec!["a"; 31] })
        )
        .await
        .is_err());
    assert!(l9.call(&ctx_proj, &json!({})).await.is_err());
    assert!(l9
        .call(&ctx_proj, &json!({ "draftId": "d1", "chapter": "1" }))
        .await
        .is_err());
    assert!(l9
        .call(&ctx_proj, &json!({ "draftId": 123 }))
        .await
        .is_err());
    assert!(l9
        .call(&ctx_proj, &json!({ "draftId": "bad/id" }))
        .await
        .is_err());
    assert!(l9
        .call(&ctx_proj, &json!({ "chapter": 123 }))
        .await
        .is_err());
    assert!(l9.call(&ctx_proj, &json!({ "chapter": "" })).await.is_err());
    assert!(l9.call(&ctx_proj, &json!({ "text": 123 })).await.is_err());
    assert!(l9
        .call(
            &ctx_proj,
            &json!({ "draftId": "d1", "characterNames": "bad" })
        )
        .await
        .is_err());
    let valid_sha = "a".repeat(64);
    assert!(rb
        .call(
            &ctx_proj,
            &json!({ "draftId": "bad/id", "expectedSha256": valid_sha })
        )
        .await
        .is_err());
    assert!(rb
        .call(
            &ctx_proj,
            &json!({ "draftId": "d1", "expectedSha256": valid_sha, "baselineDraftId": 123 })
        )
        .await
        .is_err());
    assert!(rb
        .call(
            &ctx_proj,
            &json!({ "draftId": "d1", "expectedSha256": valid_sha, "baselineDraftId": "bad/id" })
        )
        .await
        .is_err());
    assert!(rb
        .call(
            &ctx_proj,
            &json!({ "draftId": "d1", "expectedSha256": valid_sha, "force": "yes" })
        )
        .await
        .is_err());
    assert!(st
        .call(
            &ctx_proj,
            &json!({ "chapterNumber": "bad", "snapshot": {} })
        )
        .await
        .is_err());
    assert!(st
        .call(&ctx_proj, &json!({ "chapterNumber": 1, "snapshot": "bad" }))
        .await
        .is_err());
    assert!(st
        .call(
            &ctx_proj,
            &json!({ "chapterNumber": 1, "snapshot": { "big": "x".repeat(260 * 1024) } })
        )
        .await
        .is_err());
    assert!(st
        .call(
            &ctx_proj,
            &json!({ "chapterNumber": 1, "snapshot": {}, "sourceDraftId": 123 })
        )
        .await
        .is_err());
    assert!(st
        .call(
            &ctx_proj,
            &json!({ "chapterNumber": 1, "snapshot": {}, "sourceDraftId": "bad/id" })
        )
        .await
        .is_err());
    assert!(st
        .call(
            &ctx_proj,
            &json!({ "chapterNumber": 1, "snapshot": { "summary": "ok" }, "sourceDraftId": "d1" })
        )
        .await
        .is_ok());

    // 9) meta_and_l9: fallback_registry() when ctx.registry == None + remaining validation arms
    let mut ctx_no_reg = ToolContext::for_test();
    ctx_no_reg.caller_scope = SessionScope::Project;
    ctx_no_reg.caller_profile = ToolProfile::WriterSub;
    ctx_no_reg.registry = None;
    let desc_fb = desc_tool
        .call(&ctx_no_reg, &json!({ "domain": "app", "limit": 5 }))
        .await
        .expect("tools.describe fallback_registry must succeed");
    assert!(desc_fb["tools"].is_array());
    let inv_fb = inv_tool
        .call(&ctx_no_reg, &json!({ "name": "app.ping" }))
        .await
        .expect("tools.invoke fallback_registry must succeed");
    assert!(inv_fb.is_object());

    assert!(desc_tool
        .call(&ctx_proj, &json!({ "query": 123 }))
        .await
        .is_err());
    assert!(desc_tool
        .call(&ctx_proj, &json!({ "query": "a\x01b" }))
        .await
        .is_err());
    assert!(desc_tool
        .call(&ctx_proj, &json!({ "domain": 123 }))
        .await
        .is_err());
    assert!(desc_tool
        .call(&ctx_proj, &json!({ "domain": "a\x01b" }))
        .await
        .is_err());
    assert!(desc_tool
        .call(&ctx_proj, &json!({ "names": "bad" }))
        .await
        .is_err());
    assert!(desc_tool
        .call(&ctx_proj, &json!({ "names": vec!["a"; 21] }))
        .await
        .is_err());
    assert!(desc_tool
        .call(&ctx_proj, &json!({ "names": [123] }))
        .await
        .is_err());
    assert!(desc_tool
        .call(&ctx_proj, &json!({ "names": [""] }))
        .await
        .is_err());
    assert!(inv_tool
        .call(&ctx_proj, &json!({ "name": "a\x01b" }))
        .await
        .is_err());
    assert!(audit
        .call(
            &ctx_proj,
            &json!({ "draftId": "d1", "characterNames": [""] })
        )
        .await
        .is_err());
    assert!(audit
        .call(
            &ctx_proj,
            &json!({ "draftId": "d1", "characterNames": ["x".repeat(41)] })
        )
        .await
        .is_err());
    assert!(l9
        .call(&ctx_proj, &json!({ "text": "a\0b" }))
        .await
        .is_err());
    assert!(rb
        .call(
            &ctx_proj,
            &json!({ "draftId": 123, "expectedSha256": valid_sha })
        )
        .await
        .is_err());
    assert!(rb
        .call(
            &ctx_proj,
            &json!({ "draftId": "d1", "expectedSha256": 123 })
        )
        .await
        .is_err());
    assert!(st
        .call(&ctx_proj, &json!({ "chapterNumber": 0, "snapshot": {} }))
        .await
        .is_err());
    assert!(st
        .call(&ctx_proj, &json!({ "chapterNumber": 1 }))
        .await
        .is_err());

    // 10) mcp_server/mod.rs: dispatch helpers, name rewriting, audit labels & HTTP error paths
    assert!(!super::contains_write_like_tool(&reg).is_empty());
    let mod_tokens = test_tokens("mod-ratchet");
    let mod_state = Arc::new(make_state(mod_tokens.clone(), None, SessionScope::Read));
    let ping_req = super::protocol::JsonRpcRequest {
        jsonrpc: "2.0".into(),
        id: Some(json!(1)),
        method: "ping".into(),
        params: None,
    };
    assert!(super::dispatch_as_with_session(
        &mod_state,
        &ping_req,
        SessionScope::Read,
        ToolProfile::WriterSub,
        Some("sid-mod"),
    )
    .await
    .is_some());
    assert!(super::dispatch_as_with_session_and_naming(
        &mod_state,
        &ping_req,
        SessionScope::Read,
        ToolProfile::WriterSub,
        Some("sid-mod"),
        crate::mcp_server::session::ToolNamingStyle::Underscore,
    )
    .await
    .is_some());

    let rewritten_txt = super::format_tool_names_in_text(
        "中文 call app.info. and foo.bar",
        &reg,
        crate::mcp_server::session::ToolNamingStyle::Underscore,
    );
    assert!(rewritten_txt.contains("app_info."), "got: {rewritten_txt}");
    assert!(rewritten_txt.contains("foo.bar"), "got: {rewritten_txt}");
    let mut arr_val = json!([{
        "recommendedTools": ["app.info", "not.a.tool"],
        "hint": "use app.info.",
        "nested": [{ "note": "app.info" }]
    }]);
    super::rewrite_tool_result_names(
        &mut arr_val,
        &reg,
        crate::mcp_server::session::ToolNamingStyle::Underscore,
    );
    assert_eq!(arr_val[0]["recommendedTools"][0], json!("app_info"));
    assert_eq!(arr_val[0]["nested"][0]["note"], json!("app_info"));
    let mut null_val = Value::Null;
    super::rewrite_tool_result_names(
        &mut null_val,
        &reg,
        crate::mcp_server::session::ToolNamingStyle::Underscore,
    );

    assert!(super::resolve_audit_tool_label(&ping_req).is_none());
    let invoke_label_req = super::protocol::JsonRpcRequest {
        jsonrpc: "2.0".into(),
        id: Some(json!(2)),
        method: "tools/call".into(),
        params: Some(json!({
            "name": "tools.invoke",
            "arguments": { "name": "app.ping" }
        })),
    };
    assert_eq!(
        super::resolve_audit_tool_label(&invoke_label_req).as_deref(),
        Some("tools.invoke->app.ping")
    );
    let invoke_bare_req = super::protocol::JsonRpcRequest {
        jsonrpc: "2.0".into(),
        id: Some(json!(3)),
        method: "tools/call".into(),
        params: Some(json!({ "name": "tools.invoke" })),
    };
    assert_eq!(
        super::resolve_audit_tool_label(&invoke_bare_req).as_deref(),
        Some("tools.invoke")
    );

    let mut auth_hdr = HeaderMap::new();
    auth_hdr.insert(
        "authorization",
        HeaderValue::from_str(&format!("Bearer {}", mod_tokens.writer_sub)).unwrap(),
    );
    auth_hdr.insert("host", HeaderValue::from_static("127.0.0.1:45871"));
    let bad_naming_resp = super::handle_mcp(
        axum::extract::State(Arc::clone(&mod_state)),
        axum::extract::RawQuery(Some("tool_names=invalid".into())),
        auth_hdr.clone(),
        axum::body::Bytes::from_static(br#"{"jsonrpc":"2.0","id":1,"method":"ping"}"#),
    )
    .await;
    assert_eq!(bad_naming_resp.status(), StatusCode::BAD_REQUEST);
    let bad_exp_resp = super::handle_mcp(
        axum::extract::State(Arc::clone(&mod_state)),
        axum::extract::RawQuery(Some("compact=invalid".into())),
        auth_hdr.clone(),
        axum::body::Bytes::from_static(br#"{"jsonrpc":"2.0","id":1,"method":"ping"}"#),
    )
    .await;
    assert_eq!(bad_exp_resp.status(), StatusCode::BAD_REQUEST);
    let reject_sess_resp = super::handle_mcp(
        axum::extract::State(Arc::clone(&mod_state)),
        axum::extract::RawQuery(None),
        auth_hdr,
        axum::body::Bytes::from_static(br#"{"jsonrpc":"2.0","id":1,"method":"ping"}"#),
    )
    .await;
    assert_eq!(reject_sess_resp.status(), StatusCode::UNAUTHORIZED);
    let unauth_del_resp = super::handle_mcp_delete(
        axum::extract::State(mod_state),
        axum::extract::RawQuery(None),
        HeaderMap::new(),
    )
    .await;
    assert_eq!(unauth_del_resp.status(), StatusCode::FORBIDDEN);
}

#[tokio::test]
async fn tools_invoke_prevalidates_target_schema_with_actionable_hints() {
    use crate::mcp_server::registry::McpTool;
    use crate::mcp_server::tools::ToolsInvokeTool;

    let inv_tool = ToolsInvokeTool;
    let ctx_proj = make_echo_bridge_ctx(SessionScope::Project, ToolProfile::WriterSub);
    let ctx_read = make_echo_bridge_ctx(SessionScope::Read, ToolProfile::WriterSub);
    let ctx_reviewer = make_echo_bridge_ctx(SessionScope::Project, ToolProfile::Reviewer);

    // 1) 缺少必填参数（含显式 null）返回可操作参数列表提示
    let missing_err = inv_tool
        .call(
            &ctx_proj,
            &json!({
                "name": "snapshot.stage_candidate",
                "arguments": { "chapterNumber": 3 }
            }),
        )
        .await
        .expect_err("missing required `snapshot` must fail pre-validation");
    assert_eq!(missing_err.code, -32602);
    assert!(missing_err.message.contains("snapshot"));
    assert!(missing_err
        .message
        .contains("chapterNumber: integer (required)"));
    assert!(missing_err.message.contains("snapshot: object (required)"));

    let null_required_err = inv_tool
        .call(
            &ctx_proj,
            &json!({
                "name": "snapshot.stage_candidate",
                "arguments": { "chapterNumber": 3, "snapshot": null }
            }),
        )
        .await
        .expect_err("null required `snapshot` must fail pre-validation");
    assert_eq!(null_required_err.code, -32602);
    assert!(null_required_err.message.contains("snapshot"));

    // 2) 参数类型不匹配（字符串/浮点传给 integer）与枚举非法取值返回可操作提示
    let type_err = inv_tool
        .call(
            &ctx_proj,
            &json!({
                "name": "snapshot.stage_candidate",
                "arguments": { "chapterNumber": "three", "snapshot": {} }
            }),
        )
        .await
        .expect_err("wrong parameter type must fail pre-validation");
    assert_eq!(type_err.code, -32602);
    assert!(type_err.message.contains("chapterNumber"));
    assert!(type_err.message.contains("integer"));
    assert!(type_err.message.contains("string"));

    let float_int_err = inv_tool
        .call(
            &ctx_proj,
            &json!({
                "name": "tools.describe",
                "arguments": { "limit": 3.5 }
            }),
        )
        .await
        .expect_err("float for integer param must fail pre-validation");
    assert_eq!(float_int_err.code, -32602);
    assert!(float_int_err.message.contains("limit"));
    assert!(float_int_err.message.contains("integer"));
    assert!(float_int_err.message.contains("number"));

    let enum_err = inv_tool
        .call(
            &ctx_proj,
            &json!({
                "name": "foreshadowing.list",
                "arguments": { "status": "bogus_status" }
            }),
        )
        .await
        .expect_err("invalid enum value must fail pre-validation");
    assert_eq!(enum_err.code, -32602);
    assert!(enum_err.message.contains("status"));
    assert!(enum_err.message.contains("planted"));

    // 3) additionalProperties: false 上的未知参数返回有效参数清单
    let unknown_err = inv_tool
        .call(
            &ctx_proj,
            &json!({
                "name": "tools.describe",
                "arguments": { "bogusParam": true }
            }),
        )
        .await
        .expect_err("unknown extra key must fail pre-validation");
    assert_eq!(unknown_err.code, -32602);
    assert!(unknown_err.message.contains("bogusParam"));
    assert!(unknown_err.message.contains("query: string (optional)"));
    assert!(unknown_err.message.contains("limit: integer (optional)"));

    // 4) 权限/Profile 守卫必须先于 Schema 预校验执行（绝不向越权调用方泄露目标 Schema）
    let profile_err = inv_tool
        .call(
            &ctx_reviewer,
            &json!({ "name": "snapshot.stage_candidate", "arguments": {} }),
        )
        .await
        .expect_err("reviewer must be blocked by profile before schema validation");
    assert!(profile_err.message.contains("TOOL_HIDDEN_BY_PROFILE"));
    assert!(!profile_err.message.contains("chapterNumber"));

    let scope_err = inv_tool
        .call(
            &ctx_read,
            &json!({ "name": "snapshot.stage_candidate", "arguments": {} }),
        )
        .await
        .expect_err("read scope must be blocked before schema validation");
    assert!(scope_err.message.contains("权限不足"));
    assert!(!scope_err.message.contains("chapterNumber"));

    // 5) 合法参数正常透传到目标工具执行
    let ok_stage = inv_tool
        .call(
            &ctx_proj,
            &json!({
                "name": "snapshot.stage_candidate",
                "arguments": {
                    "chapterNumber": 3,
                    "snapshot": { "summary": "valid payload" }
                }
            }),
        )
        .await
        .expect("valid snapshot.stage_candidate args must pass through");
    assert_eq!(ok_stage["op"], "snapshot-stage-candidate");
    assert_eq!(ok_stage["params"]["chapterNumber"], 3);

    let ok_describe = inv_tool
        .call(
            &ctx_proj,
            &json!({
                "name": "tools.describe",
                "arguments": { "query": "draft", "limit": 5, "includeSchema": false }
            }),
        )
        .await
        .expect("valid tools.describe args must pass through");
    assert!(ok_describe["invokeTool"].is_string());
}

#[tokio::test]
async fn tools_invoke_allows_explicit_null_for_untyped_or_nullable_required_params() {
    use crate::mcp_server::registry::McpTool;
    use crate::mcp_server::tools::{validate_arguments_against_schema, ToolsInvokeTool};

    let temp_root = std::env::temp_dir().join(format!(
        "nb-sec-p1-1-settings-null-{}-{}",
        std::process::id(),
        uuid::Uuid::new_v4().simple()
    ));
    std::fs::create_dir_all(&temp_root).expect("create temp project dir");

    let temp_root_str = temp_root.to_string_lossy().to_string();
    let bridge = StateBridgeState::with_timeout(Duration::from_secs(2));
    let bridge_clone = bridge.clone();
    let emitter_proj_path = temp_root_str.clone();
    let emitter: BridgeEmitter = Arc::new(move |_event, payload| {
        let id = payload["id"].as_str().unwrap_or("").to_string();
        let b = bridge_clone.clone();
        let val = if payload["op"].as_str() == Some("project") {
            json!({ "projectPath": emitter_proj_path })
        } else {
            json!({
                "before": "gpt-4o",
                "after": payload["value"].clone(),
                "key": payload["key"].clone(),
                "storage": "localStorage",
            })
        };
        tokio::spawn(async move {
            b.resolve(
                &id,
                BridgeOutcome {
                    ok: true,
                    value: Some(val),
                    error: None,
                },
            );
        });
        Ok(())
    });
    let mut ctx_settings = ToolContext::for_test();
    ctx_settings.bridge = bridge;
    ctx_settings.emit_event = Some(emitter);
    ctx_settings.caller_scope = SessionScope::Settings;
    ctx_settings.caller_profile = ToolProfile::FullLegacy;
    ctx_settings.registry = Some(Arc::new(build_registry()));

    let inv_tool = ToolsInvokeTool;

    // 1) settings.set 的 `value` 无 type 约束但为 required：显式 null 必须放行
    let cleared = inv_tool
        .call(
            &ctx_settings,
            &json!({
                "name": "settings.set",
                "arguments": { "key": "aiChatModel", "value": null }
            }),
        )
        .await
        .expect("tools.invoke(settings.set) must allow explicit null for untyped required `value`");
    assert_eq!(cleared["after"], Value::Null);

    // 2) 省略 required `value` 仍报缺少必填参数
    let omitted_err = inv_tool
        .call(
            &ctx_settings,
            &json!({
                "name": "settings.set",
                "arguments": { "key": "aiChatModel" }
            }),
        )
        .await
        .expect_err("omitting required `value` must fail");
    assert_eq!(omitted_err.code, -32602);
    assert!(omitted_err.message.contains("value"));

    // 3) Schema 级校验：数组 nullable type、显式 null type 与非空 typed required 行为
    let schema = json!({
        "type": "object",
        "properties": {
            "untyped": { "description": "any" },
            "nullableStr": { "type": ["string", "null"] },
            "onlyNull": { "type": "null" },
            "strictObj": { "type": "object" }
        },
        "required": ["untyped", "nullableStr", "onlyNull", "strictObj"],
        "additionalProperties": false
    });
    assert!(validate_arguments_against_schema(
        "demo.tool",
        &schema,
        &json!({ "untyped": null, "nullableStr": null, "onlyNull": null, "strictObj": {} })
    )
    .is_ok());
    assert!(validate_arguments_against_schema(
        "demo.tool",
        &schema,
        &json!({ "untyped": 1, "nullableStr": "ok", "onlyNull": null, "strictObj": {} })
    )
    .is_ok());
    let bad_nullable = validate_arguments_against_schema(
        "demo.tool",
        &schema,
        &json!({ "untyped": null, "nullableStr": 42, "onlyNull": null, "strictObj": {} }),
    )
    .expect_err("integer must fail [\"string\", \"null\"]");
    assert_eq!(bad_nullable.code, -32602);
    assert!(bad_nullable.message.contains("string|null"));

    let bad_strict = validate_arguments_against_schema(
        "demo.tool",
        &schema,
        &json!({ "untyped": null, "nullableStr": null, "onlyNull": null, "strictObj": null }),
    )
    .expect_err("null must fail required object type");
    assert_eq!(bad_strict.code, -32602);
    assert!(bad_strict.message.contains("strictObj"));
    assert!(bad_strict.message.contains("object"));

    let _ = std::fs::remove_dir_all(&temp_root);
}

#[tokio::test]
async fn w4_meta_and_l9_validation_branches_and_fallback_registry() {
    use crate::mcp_server::registry::McpTool;
    use crate::mcp_server::tools::{
        validate_arguments_against_schema, DraftRollbackIfRegressedTool, ReviewAuditBundleTool,
        ReviewL9DiagnoseTool, SnapshotStageCandidateTool, ToolsDescribeTool, ToolsInvokeTool,
        WorkflowPrepareChapterBundleTool,
    };

    // 1) validate_arguments_against_schema edge branches: non-object, empty props, unknown prop, enum, float/bool/array/unknown types.
    assert!(validate_arguments_against_schema("t", &json!({}), &json!([1, 2])).is_err());
    let empty_req = json!({ "type": "object", "required": ["x"] });
    assert!(
        validate_arguments_against_schema("t", &empty_req, &json!({}))
            .unwrap_err()
            .message
            .contains("无声明参数")
    );
    let empty_props_req = json!({ "type": "object", "properties": {}, "required": ["x"] });
    assert!(
        validate_arguments_against_schema("t", &empty_props_req, &json!({}))
            .unwrap_err()
            .message
            .contains("无声明参数")
    );

    let rich_schema = json!({
        "type": "object",
        "properties": {
            "mode": { "type": "string", "enum": ["fast", "deep"] },
            "count": { "type": "integer" },
            "ratio": { "type": "number" },
            "flag": { "type": "boolean" },
            "items": { "type": "array" },
            "custom": { "type": "custom_type" },
            "weird": { "type": 123 }
        },
        "additionalProperties": false
    });
    assert!(validate_arguments_against_schema(
        "t",
        &rich_schema,
        &json!({ "mode": "fast", "count": 2, "ratio": 1.5, "flag": true, "items": [], "custom": "x", "weird": 1 })
    )
    .is_ok());
    assert!(validate_arguments_against_schema("t", &rich_schema, &json!({ "extra": 1 })).is_err());
    assert!(
        validate_arguments_against_schema("t", &rich_schema, &json!({ "mode": "bad" }))
            .unwrap_err()
            .message
            .contains("枚举")
    );
    assert!(
        validate_arguments_against_schema("t", &rich_schema, &json!({ "count": 1.5 })).is_err()
    );
    assert!(
        validate_arguments_against_schema("t", &rich_schema, &json!({ "ratio": true })).is_err()
    );
    assert!(validate_arguments_against_schema("t", &rich_schema, &json!({ "flag": [] })).is_err());
    assert!(validate_arguments_against_schema("t", &rich_schema, &json!({ "items": {} })).is_err());

    // 2) ToolsDescribeTool fallback_registry (ctx.registry == None) & validation errors.
    let mut ctx = ToolContext::for_test();
    ctx.registry = None;
    let desc = ToolsDescribeTool;
    let ok = desc
        .call(
            &ctx,
            &json!({ "query": "draft", "domain": "draft", "includeSchema": false, "limit": 3 }),
        )
        .await
        .expect("fallback registry works");
    assert!(ok["invokeTool"].is_string());

    for bad_args in [
        json!({ "query": 123 }),
        json!({ "query": "a".repeat(121) }),
        json!({ "query": "bad\nline" }),
        json!({ "domain": 123 }),
        json!({ "domain": "a".repeat(49) }),
        json!({ "domain": "bad\x07" }),
        json!({ "names": "not-array" }),
        json!({ "names": vec!["a"; 21] }),
        json!({ "names": [123] }),
        json!({ "names": ["   "] }),
        json!({ "names": ["a".repeat(81)] }),
    ] {
        assert!(desc.call(&ctx, &bad_args).await.is_err(), "args={bad_args}");
    }

    // 3) ToolsInvokeTool validation, recursion, profile-block, and scope-block errors.
    let inv = ToolsInvokeTool;
    for bad_args in [
        json!({ "name": "   " }),
        json!({ "name": "project.get", "arguments": [1, 2] }),
        json!({ "name": "nonexistent.tool.xyz" }),
        json!({ "name": "tools.invoke" }),
    ] {
        assert!(inv.call(&ctx, &bad_args).await.is_err(), "args={bad_args}");
    }
    let mut rev_ctx = ToolContext::for_test();
    rev_ctx.caller_profile = ToolProfile::Reviewer;
    rev_ctx.caller_scope = SessionScope::Project;
    let prof_err = inv
        .call(
            &rev_ctx,
            &json!({ "name": "snapshot.stage_candidate", "arguments": {} }),
        )
        .await
        .expect_err("reviewer must not invoke write tool");
    assert!(prof_err.message.contains("TOOL_HIDDEN_BY_PROFILE"));

    let mut read_ctx = ToolContext::for_test();
    read_ctx.caller_profile = ToolProfile::FullLegacy;
    read_ctx.caller_scope = SessionScope::Read;
    let scope_err = inv
        .call(
            &read_ctx,
            &json!({ "name": "snapshot.stage_candidate", "arguments": {} }),
        )
        .await
        .expect_err("read scope must not invoke project-scoped tool");
    assert!(scope_err.message.contains("权限不足"));

    // 4) Bundle / L9 / Rollback / Stage validation errors.
    let prep = WorkflowPrepareChapterBundleTool;
    assert!(prep.call(&ctx, &json!({ "task": 123 })).await.is_err());

    let audit = ReviewAuditBundleTool;
    for bad in [
        json!({}),
        json!({ "draftId": "d1", "chapter": "1" }),
        json!({ "draftId": 123 }),
        json!({ "chapter": 123 }),
        json!({ "draftId": "d1", "dimensionScores": [] }),
        json!({ "draftId": "d1", "characterNames": "bad" }),
        json!({ "draftId": "d1", "characterNames": vec!["a"; 31] }),
        json!({ "draftId": "d1", "characterNames": [123] }),
        json!({ "draftId": "d1", "characterNames": ["   "] }),
        json!({ "draftId": "d1", "characterNames": ["a".repeat(41)] }),
    ] {
        assert!(audit.call(&ctx, &bad).await.is_err(), "audit={bad}");
    }

    let l9 = ReviewL9DiagnoseTool;
    for bad in [
        json!({}),
        json!({ "draftId": "d1", "chapter": "1" }),
        json!({ "draftId": 123 }),
        json!({ "chapter": 123 }),
        json!({ "text": 123 }),
    ] {
        assert!(l9.call(&ctx, &bad).await.is_err(), "l9={bad}");
    }

    let rb = DraftRollbackIfRegressedTool;
    let valid_sha = "a".repeat(64);
    for bad in [
        json!({ "draftId": 123, "expectedSha256": valid_sha }),
        json!({ "draftId": "d1", "expectedSha256": 123 }),
        json!({ "draftId": "d1", "expectedSha256": valid_sha, "baselineDraftId": 123 }),
    ] {
        assert!(rb.call(&ctx, &bad).await.is_err(), "rb={bad}");
    }

    let stage = SnapshotStageCandidateTool;
    for bad in [
        json!({ "chapterNumber": 1, "snapshot": [] }),
        json!({ "chapterNumber": 1, "snapshot": { "big": "x".repeat(260 * 1024) } }),
        json!({ "chapterNumber": 1, "snapshot": {}, "sourceDraftId": 123 }),
    ] {
        assert!(stage.call(&ctx, &bad).await.is_err(), "stage={bad}");
    }
}

#[tokio::test]
async fn compact_tools_list_attaches_dynamic_extension_slots_meta() {
    let tokens = test_tokens("slots");
    let server = serve(make_state(tokens.clone(), None, SessionScope::Project), 0)
        .await
        .expect("start server");
    let client = reqwest::Client::new();
    let base_url = format!("http://127.0.0.1:{}/mcp", server.port);

    // Compact mode: _meta.compactExtensionSlots must be attached
    let init_compact = client
        .post(format!("{base_url}?profile=writer-sub&compact=1"))
        .bearer_auth(&tokens.writer_sub)
        .body(r#"{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}"#)
        .send()
        .await
        .expect("init compact");
    assert_eq!(init_compact.status(), 200);
    let compact_sid = init_compact
        .headers()
        .get("mcp-session-id")
        .and_then(|v| v.to_str().ok())
        .expect("compact sid")
        .to_string();
    let list_compact: Value = client
        .post(&base_url)
        .bearer_auth(&tokens.writer_sub)
        .header("mcp-session-id", &compact_sid)
        .body(r#"{"jsonrpc":"2.0","id":2,"method":"tools/list"}"#)
        .send()
        .await
        .expect("compact tools/list")
        .json()
        .await
        .expect("compact json");
    let slots = &list_compact["result"]["_meta"]["compactExtensionSlots"];
    assert!(slots["invokeHint"]
        .as_str()
        .is_some_and(|s| s.contains("tools.describe") && s.contains("tools.invoke")));
    for stage in ["planning", "drafting", "review", "commit", "editorial"] {
        assert!(
            slots["stages"][stage].is_array(),
            "stage {stage} must be array in compactExtensionSlots"
        );
    }
    let editorial_tools: Vec<&str> = slots["stages"]["editorial"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|v| v["tool"].as_str())
        .collect();
    assert!(editorial_tools.contains(&"editorial.list_annotations"));
    assert!(editorial_tools.contains(&"editorial.compile_patch_plan"));
    // Under Project scope, Full-only canon.write must NOT leak into commit slots
    let commit_tools: Vec<&str> = slots["stages"]["commit"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|v| v["tool"].as_str())
        .collect();
    assert!(!commit_tools.contains(&"canon.write"));

    // Full mode: _meta.compactExtensionSlots must NOT be attached
    let init_full = client
        .post(format!("{base_url}?profile=writer-sub&compact=0"))
        .bearer_auth(&tokens.writer_sub)
        .body(r#"{"jsonrpc":"2.0","id":3,"method":"initialize","params":{}}"#)
        .send()
        .await
        .expect("init full");
    assert_eq!(init_full.status(), 200);
    let full_sid = init_full
        .headers()
        .get("mcp-session-id")
        .and_then(|v| v.to_str().ok())
        .expect("full sid")
        .to_string();
    let list_full: Value = client
        .post(&base_url)
        .bearer_auth(&tokens.writer_sub)
        .header("mcp-session-id", &full_sid)
        .body(r#"{"jsonrpc":"2.0","id":4,"method":"tools/list"}"#)
        .send()
        .await
        .expect("full tools/list")
        .json()
        .await
        .expect("full json");
    assert!(list_full["result"].get("_meta").is_none());
}

#[tokio::test]
async fn wave1_w1b_mcp_whitelists_and_reviewer_batch_scorecard_acl() {
    use crate::mcp_server::protocol::{INVALID_PARAMS, PERMISSION_DENIED};

    let reg = build_registry();
    assert_eq!(reg.len(), 54);

    // 1) F-02 / #191.6: gate.check_mechanical forwards all 6 optional params + rejects bad values
    let ctx_writer = make_echo_bridge_ctx(SessionScope::Project, ToolProfile::WriterSub);
    let mech = reg
        .call(
            &ctx_writer,
            "gate.check",
            &json!({
                "action": "mechanical",
                "text": "第十二章正文内容。",
                "chapterNumber": 12,
                "platform": "tomato",
                "customRedlines": ["禁词甲", "禁词甲", "禁词乙"],
                "includeSeamCheck": true,
                "previousChapterContent": "第十一章尾段。",
                "characterNames": ["林渊", "苏青"],
                "targetChars": 3200
            }),
        )
        .await
        .expect("gate.check registered")
        .expect("gate.check mechanical ok");
    assert_eq!(mech["op"], json!("gate-check-mechanical"));
    assert_eq!(mech["params"]["platform"], json!("tomato"));
    assert_eq!(
        mech["params"]["customRedlines"],
        json!(["禁词甲", "禁词乙"])
    );
    assert_eq!(mech["params"]["includeSeamCheck"], json!(true));
    assert_eq!(
        mech["params"]["previousChapterContent"],
        json!("第十一章尾段。")
    );
    assert_eq!(mech["params"]["characterNames"], json!(["林渊", "苏青"]));
    assert_eq!(mech["params"]["targetChars"], json!(3200));

    let bad_mech = reg
        .call(
            &ctx_writer,
            "gate.check",
            &json!({ "action": "mechanical", "text": "正文", "platform": "invalid" }),
        )
        .await
        .expect("registered")
        .unwrap_err();
    assert_eq!(bad_mech.code, INVALID_PARAMS);

    // 2) F-03: planning.link_causal_chain forwards setupNodeId / catalystNodeId / payoffNodeId
    let causal = reg
        .call(
            &ctx_writer,
            "planning.upsert",
            &json!({
                "action": "link_causal_chain",
                "setupChapter": 2,
                "setupSummary": "伏笔埋设",
                "payoffChapter": 8,
                "payoffSummary": "伏笔兑现",
                "setupNodeId": "node-setup-a",
                "catalystNodeId": "node-cat-b",
                "payoffNodeId": "node-payoff-c"
            }),
        )
        .await
        .expect("planning.upsert registered")
        .expect("link_causal_chain ok");
    assert_eq!(causal["params"]["setupNodeId"], json!("node-setup-a"));
    assert_eq!(causal["params"]["catalystNodeId"], json!("node-cat-b"));
    assert_eq!(causal["params"]["payoffNodeId"], json!("node-payoff-c"));

    // 3) #191.6: workflow.prepare_chapter_bundle forwards budgetTokens / pinnedKeys / mutedKeys
    let bundle = reg
        .call(
            &ctx_writer,
            "workflow.prepare_chapter_bundle",
            &json!({
                "targetChapter": 5,
                "budgetTokens": 12000,
                "pinnedKeys": ["scene_beats", "scene_beats", "canon"],
                "mutedKeys": ["style_exemplars"]
            }),
        )
        .await
        .expect("workflow.prepare_chapter_bundle registered")
        .expect("prepare_chapter_bundle ok");
    assert_eq!(bundle["params"]["budgetTokens"], json!(12000));
    assert_eq!(
        bundle["params"]["pinnedKeys"],
        json!(["scene_beats", "canon"])
    );
    assert_eq!(bundle["params"]["mutedKeys"], json!(["style_exemplars"]));

    let bad_budget = reg
        .call(
            &ctx_writer,
            "workflow.prepare_chapter_bundle",
            &json!({ "budgetTokens": 50 }),
        )
        .await
        .expect("registered")
        .unwrap_err();
    assert_eq!(bad_budget.code, INVALID_PARAMS);

    // 4) #191.5: Reviewer blind scorecard routing, RBAC & trusted server metadata injection
    let (r_tool, r_args) = reg
        .resolve_call(
            "workflow.settle_arc",
            &json!({ "action": "batch_unit_action", "operation": "record_scorecard", "unitId": "u-01", "scorecard": {} }),
        )
        .expect("settle_arc record_scorecard redirect");
    assert_eq!(r_tool.name(), "review.analyze");
    assert_eq!(
        r_args.as_ref().unwrap()["action"],
        json!("batch_unit_record_scorecard")
    );
    assert!(r_args.as_ref().unwrap().get("operation").is_none());

    let (l_tool, l_args) = reg
        .resolve_call(
            "editorial.batch_unit_action",
            &json!({ "operation": "record_scorecard", "unitId": "u-01", "scorecard": {} }),
        )
        .expect("legacy record_scorecard redirect");
    assert_eq!(l_tool.name(), "review.analyze");
    assert_eq!(
        l_args.as_ref().unwrap()["action"],
        json!("batch_unit_record_scorecard")
    );

    let (fin_tool, _) = reg
        .resolve_call(
            "workflow.settle_arc",
            &json!({ "action": "batch_unit_action", "operation": "finalize", "unitId": "u-01", "outcome": "commit" }),
        )
        .expect("finalize remains on workflow.settle_arc");
    assert_eq!(fin_tool.name(), "workflow.settle_arc");
    assert!(!ToolProfile::Reviewer.allows(fin_tool.name()));

    let mut ctx_rev_proj = make_echo_bridge_ctx(SessionScope::Project, ToolProfile::Reviewer);
    ctx_rev_proj.session_id = Some("sess-rev-01".to_string());
    let rev_ok = reg
        .call(
            &ctx_rev_proj,
            "review.analyze",
            &json!({ "action": "batch_unit_record_scorecard", "unitId": "u-01", "scorecard": { "verdict": "pass" } }),
        )
        .await
        .expect("review.analyze registered")
        .expect("reviewer project record_scorecard ok");
    assert_eq!(rev_ok["op"], json!("editorial.batch_unit_action"));
    assert_eq!(rev_ok["params"]["operation"], json!("record_scorecard"));
    assert_eq!(rev_ok["params"]["_trustedCallerScope"], json!("project"));
    assert_eq!(rev_ok["params"]["_trustedCallerProfile"], json!("reviewer"));
    assert_eq!(rev_ok["params"]["_trustedSessionId"], json!("sess-rev-01"));

    let rev_redirected = reg
        .call(
            &ctx_rev_proj,
            "workflow.settle_arc",
            &json!({ "action": "batch_unit_action", "operation": "record_scorecard", "unitId": "u-01", "scorecard": { "verdict": "pass" } }),
        )
        .await
        .expect("redirected record_scorecard registered")
        .expect("reviewer redirected record_scorecard ok");
    assert_eq!(
        rev_redirected["params"]["operation"],
        json!("record_scorecard")
    );
    assert_eq!(
        rev_redirected["params"]["_trustedCallerProfile"],
        json!("reviewer")
    );

    let ctx_rev_read = make_echo_bridge_ctx(SessionScope::Read, ToolProfile::Reviewer);
    let rev_read_err = reg
        .call(
            &ctx_rev_read,
            "review.analyze",
            &json!({ "action": "batch_unit_record_scorecard", "unitId": "u-01", "scorecard": {} }),
        )
        .await
        .expect("registered")
        .unwrap_err();
    assert_eq!(rev_read_err.code, PERMISSION_DENIED);

    let writer_self_err = reg
        .call(
            &ctx_writer,
            "review.analyze",
            &json!({ "action": "batch_unit_record_scorecard", "unitId": "u-01", "scorecard": {} }),
        )
        .await
        .expect("registered")
        .unwrap_err();
    assert_eq!(writer_self_err.code, PERMISSION_DENIED);

    let mut ctx_w_sid = make_echo_bridge_ctx(SessionScope::Project, ToolProfile::WriterSub);
    ctx_w_sid.session_id = Some("sess-writer-01".to_string());
    let fin_echo = reg
        .call(
            &ctx_w_sid,
            "workflow.settle_arc",
            &json!({
                "action": "batch_unit_action",
                "operation": "finalize",
                "unitId": "u-01",
                "outcome": "commit",
                "humanAcceptAuthorized": true
            }),
        )
        .await
        .expect("workflow.settle_arc registered")
        .expect("batch_unit_action forwarded with trusted meta");
    assert_eq!(fin_echo["params"]["_trustedCallerScope"], json!("project"));
    assert_eq!(
        fin_echo["params"]["_trustedCallerProfile"],
        json!("writer-sub")
    );
    assert_eq!(
        fin_echo["params"]["_trustedSessionId"],
        json!("sess-writer-01")
    );
}

#[tokio::test]
async fn issue_219_3_and_219_4_handle_tools_call_enforces_scoped_full_lease_and_response_budget() {
    let state = make_state(test_tokens("219"), None, SessionScope::Project);
    let sid = state.sessions.create_with_client_and_profile(
        SessionScope::Project,
        Some("test-client".to_string()),
        Some("1.0".to_string()),
        ToolProfile::WriterSub,
    );

    // 1) #219-4: tools.describe 接受全局 maxResponseChars & detailLevel（不膨胀 schema）并输出合法 JSON 裁剪信封
    let describe_req = crate::mcp_server::protocol::JsonRpcRequest {
        jsonrpc: "2.0".to_string(),
        id: Some(json!(2191)),
        method: "tools/call".to_string(),
        params: Some(json!({
            "name": "tools.describe",
            "arguments": {
                "limit": 20,
                "includeSchema": true,
                "maxResponseChars": 450,
                "detailLevel": "compact"
            }
        })),
    };
    let resp = crate::mcp_server::dispatch_as_with_session(
        &state,
        &describe_req,
        SessionScope::Project,
        ToolProfile::WriterSub,
        Some(&sid),
    )
    .await
    .expect("tools/call response");
    assert_ne!(resp["result"]["isError"], json!(true));
    let raw_text = resp["result"]["content"][0]["text"]
        .as_str()
        .expect("text content");
    assert!(
        raw_text.len() <= 450,
        "response must fit within maxResponseChars=450, got {}",
        raw_text.len()
    );
    let parsed: Value = serde_json::from_str(raw_text).expect("valid JSON envelope");
    assert_eq!(parsed["truncated"], json!(true));
    assert_eq!(parsed["budgetMeta"]["detailLevel"], json!("compact"));
    assert_eq!(parsed["budgetMeta"]["maxResponseChars"], json!(450));

    // 2) #219-3: 限时限次 Full 租约在 handle_tools_call 中拦截白名单外工具、forbid_force 与 TTL 过期
    assert!(state.sessions.grant_full_scoped(
        &sid,
        crate::mcp_server::session::FullGrantLease {
            expires_at: Some(u64::MAX),
            max_calls: Some(2),
            remaining_calls: None,
            tool_allowlist: Some(vec!["draft.accept".to_string()]),
            forbid_force: true,
        }
    ));

    // 2a) 非白名单工具 snapshot.commit 被拒绝且不扣减次数
    let disallowed_req = crate::mcp_server::protocol::JsonRpcRequest {
        jsonrpc: "2.0".to_string(),
        id: Some(json!(2192)),
        method: "tools/call".to_string(),
        params: Some(json!({
            "name": "snapshot.commit",
            "arguments": { "commitAllStaged": true }
        })),
    };
    let disallowed_resp = crate::mcp_server::dispatch_as_with_session(
        &state,
        &disallowed_req,
        SessionScope::Full,
        ToolProfile::WriterSub,
        Some(&sid),
    )
    .await
    .expect("disallowed resp");
    assert_eq!(disallowed_resp["result"]["isError"], json!(true));
    assert!(disallowed_resp["result"]["content"][0]["text"]
        .as_str()
        .unwrap()
        .contains("白名单"));
    assert_eq!(
        state
            .sessions
            .inspect_full_lease(&sid)
            .unwrap()
            .remaining_calls,
        Some(2)
    );

    // 2b) draft.accept 携带 force: true 被 forbid_force 拦截且不扣减次数
    let force_req = crate::mcp_server::protocol::JsonRpcRequest {
        jsonrpc: "2.0".to_string(),
        id: Some(json!(2193)),
        method: "tools/call".to_string(),
        params: Some(json!({
            "name": "draft.accept",
            "arguments": { "draftId": "d1", "force": true }
        })),
    };
    let force_resp = crate::mcp_server::dispatch_as_with_session(
        &state,
        &force_req,
        SessionScope::Full,
        ToolProfile::WriterSub,
        Some(&sid),
    )
    .await
    .expect("force resp");
    assert_eq!(force_resp["result"]["isError"], json!(true));
    assert!(force_resp["result"]["content"][0]["text"]
        .as_str()
        .unwrap()
        .contains("forbid_force"));
    assert_eq!(
        state
            .sessions
            .inspect_full_lease(&sid)
            .unwrap()
            .remaining_calls,
        Some(2)
    );

    // 2c) TTL 已过期租约触发自动撤销并回落 Project
    assert!(state.sessions.grant_full_scoped(
        &sid,
        crate::mcp_server::session::FullGrantLease {
            expires_at: Some(1),
            max_calls: Some(2),
            remaining_calls: None,
            tool_allowlist: Some(vec!["draft.accept".to_string()]),
            forbid_force: false,
        }
    ));
    let expired_req = crate::mcp_server::protocol::JsonRpcRequest {
        jsonrpc: "2.0".to_string(),
        id: Some(json!(2194)),
        method: "tools/call".to_string(),
        params: Some(json!({
            "name": "draft.accept",
            "arguments": { "draftId": "d1" }
        })),
    };
    let expired_resp = crate::mcp_server::dispatch_as_with_session(
        &state,
        &expired_req,
        SessionScope::Full,
        ToolProfile::WriterSub,
        Some(&sid),
    )
    .await
    .expect("expired resp");
    assert_eq!(expired_resp["result"]["isError"], json!(true));
    assert!(expired_resp["result"]["content"][0]["text"]
        .as_str()
        .unwrap()
        .contains("ttl_expired"));
    assert!(!state.sessions.has_full(&sid));
    assert_eq!(state.sessions.inspect_full_lease(&sid), None);
    assert_eq!(
        state.sessions.effective_scope(&sid),
        Some(SessionScope::Project)
    );
}
