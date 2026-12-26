// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use std::sync::Arc;

use super::*;
use crate::mcp_server::protocol::INVALID_PARAMS;
use crate::mcp_server::state_bridge::{BridgeOutcome, StateBridgeState};

fn ctx_with_bridge<F>(handler: F) -> ToolContext
where
    F: Fn(&Value) -> BridgeOutcome + Send + Sync + 'static,
{
    let bridge = StateBridgeState::new();
    let bridge_clone = bridge.clone();
    let mut ctx = ToolContext::for_test();
    ctx.bridge = bridge;
    ctx.emit_event = Some(Arc::new(move |_event, payload| {
        let id = payload["id"].as_str().expect("id").to_string();
        let outcome = handler(&payload);
        assert!(bridge_clone.resolve(&id, outcome));
        Ok(())
    }));
    ctx
}

#[tokio::test]
async fn w3c5_review_and_creative_tools_cover_validation_error_branches() {
    let ctx = ctx_with_bridge(|payload| {
        assert_eq!(payload["op"], "steward-review-read");
        BridgeOutcome {
            ok: true,
            value: Some(json!({ "ok": true })),
            error: None,
        }
    });

    // ReviewAnalyzeImpactTool: L74, L82, L89, L104, L116
    for bad in [
        json!({ "after": "", "chapterNumber": 1 }),
        json!({ "after": "hi", "chapterNumber": 0 }),
        json!({ "after": "hi", "before": "a\0b" }),
        json!({ "after": "hi", "chapterNumber": 1, "changedTerms": "not-arr" }),
    ] {
        let err = ReviewAnalyzeImpactTool
            .call(&ctx, &bad)
            .await
            .expect_err("expected INVALID_PARAMS");
        assert_eq!(err.code, INVALID_PARAMS, "bad={bad}");
    }
    let ok = ReviewAnalyzeImpactTool
        .call(&ctx, &json!({ "after": "hi", "chapterNumber": 2 }))
        .await
        .expect("chapterNumber happy path");
    assert_eq!(ok["ok"], true);

    // ReviewUpdateAntiAiRuleTool: L306, L327, L332, L342
    for bad in [
        json!({ "operation": "toggle", "skillId": "   ", "enabled": true }),
        json!({ "operation": "create", "name": "   " }),
        json!({ "operation": "create", "description": 123 }),
        json!({ "operation": "create", "content": 123 }),
    ] {
        let err = ReviewUpdateAntiAiRuleTool
            .call(&ctx, &bad)
            .await
            .expect_err("expected INVALID_PARAMS");
        assert_eq!(err.code, INVALID_PARAMS, "bad={bad}");
    }

    // CreativeInspectMarketRadarTool: L651
    for bad in [json!({ "query": "   " }), json!({ "genre": "bad\nline" })] {
        let err = CreativeInspectMarketRadarTool
            .call(&ctx, &bad)
            .await
            .expect_err("expected INVALID_PARAMS");
        assert_eq!(err.code, INVALID_PARAMS, "bad={bad}");
    }
}

#[tokio::test]
async fn wave_b_creative_upsert_tools_dispatch_and_allow_style_disable() {
    let seen = Arc::new(std::sync::Mutex::new(Vec::<Value>::new()));
    let seen_clone = Arc::clone(&seen);
    let ctx = ctx_with_bridge(move |payload| {
        assert_eq!(payload["op"], "steward-creative-write");
        seen_clone.lock().unwrap().push(payload.clone());
        BridgeOutcome {
            ok: true,
            value: Some(json!({ "ok": true })),
            error: None,
        }
    });

    // creative.upsert_simulation happy path
    let sim_res = CreativeUpsertSimulationTool
        .call(
            &ctx,
            &json!({
                "frameworkId": "fw-01",
                "title": "Test Sim",
                "shortTitle": "Sim",
                "userIdea": "Core conflict",
                "minefields": ["No deus ex machina"],
                "rhythmHints": ["Open with tension"]
            }),
        )
        .await
        .expect("upsert simulation ok");
    assert_eq!(sim_res["ok"], true);

    let bad_hints = CreativeUpsertSimulationTool
        .call(&ctx, &json!({ "title": "Bad", "minefields": "invalid" }))
        .await;
    assert!(bad_hints.is_err());

    // creative.upsert_style_engine allows empty enableStyleId to disable
    let style_res = CreativeUpsertStyleEngineTool
        .call(&ctx, &json!({ "enableStyleId": "" }))
        .await
        .expect("disable style engine ok");
    assert_eq!(style_res["ok"], true);

    let recorded = seen.lock().unwrap();
    assert_eq!(recorded.len(), 2);
    assert_eq!(
        recorded[0]["params"]["action"],
        "upsert_simulation_framework"
    );
    assert_eq!(recorded[1]["params"]["action"], "update_style_config");
    assert_eq!(recorded[1]["params"]["enableStyleId"], "");
}
