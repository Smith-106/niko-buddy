// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use super::*;
use crate::mcp_server::registry::McpTool;
use crate::mcp_server::session::SessionScope;
use crate::mcp_server::state_bridge::BridgeOutcome;

fn lore_mock_bridge_ctx<F>(handler: F) -> ToolContext
where
    F: Fn(&str, &Value) -> Result<Value, String> + Send + Sync + 'static,
{
    let mut ctx = ToolContext::for_test();
    let bridge = ctx.bridge.clone();
    ctx.emit_event = Some(std::sync::Arc::new(move |_event, payload| {
        let id = payload["id"].as_str().unwrap_or_default();
        let op = payload["op"].as_str().unwrap_or_default();
        let outcome = match handler(op, &payload) {
            Ok(v) => BridgeOutcome {
                ok: true,
                value: Some(v),
                error: None,
            },
            Err(e) => BridgeOutcome {
                ok: false,
                value: None,
                error: Some(e),
            },
        };
        bridge.resolve(id, outcome);
        Ok(())
    }));
    ctx
}

#[tokio::test]
async fn coverage_lore_tools_metadata_and_happy_calls() {
    for tool in [
        &RulesUpsertBookRulesTool as &dyn McpTool,
        &CompassUpdateTool,
        &ForeshadowingUpsertTool,
        &SubplotUpsertTool,
        &WorkflowSettleArcTool,
    ] {
        assert!(!tool.name().is_empty());
        assert!(!tool.description().is_empty());
        assert_eq!(tool.input_schema()["type"], "object");
        assert_eq!(tool.required_scope(), SessionScope::Project);
    }

    let ctx = lore_mock_bridge_ctx(|op, _payload| Ok(json!({ "op": op })));

    assert_eq!(
        RulesUpsertBookRulesTool
            .call(
                &ctx,
                &json!({
                    "mode": "merge",
                    "version": "1.0",
                    "prohibitions": ["no magic"],
                    "allowedDeviations": ["humor"],
                    "protagonist": {
                        "name": "Lin",
                        "personalityLock": ["calm"],
                        "behavioralConstraints": ["no betrayal"]
                    },
                    "genreLock": { "primary": "mystery", "forbidden": ["harem"] },
                    "eraConstraints": {
                        "enabled": true,
                        "anachronismTerms": ["phone"],
                        "period": "Tang",
                        "region": "Chang'an",
                        "severity": "warn",
                        "exemptContexts": ["dream"]
                    },
                    "fanficMode": "canon"
                })
            )
            .await
            .unwrap()["op"],
        "rules-upsert-book-rules"
    );

    assert_eq!(
        CompassUpdateTool
            .call(
                &ctx,
                &json!({
                    "endingDirection": "bittersweet",
                    "newThreads": ["t1"],
                    "resolvedThreads": ["t0"],
                    "estimatedScale": "4-6 vols",
                    "declareFinalVolume": 5
                })
            )
            .await
            .unwrap()["op"],
        "compass-update"
    );

    assert_eq!(
        ForeshadowingUpsertTool
            .call(
                &ctx,
                &json!({
                    "id": "fs-1",
                    "name": "Broken Jade",
                    "description": "glows at night",
                    "status": "planted",
                    "plantedChapter": 1,
                    "advancedChapters": [3, 5],
                    "resolvedChapter": 10,
                    "relatedCharacters": ["Lin"],
                    "relatedEvents": ["banquet"],
                    "notes": "check ch12"
                })
            )
            .await
            .unwrap()["op"],
        "foreshadowing-upsert"
    );

    assert_eq!(
        SubplotUpsertTool
            .call(
                &ctx,
                &json!({
                    "id": "sp-1",
                    "title": "Court Intrigue",
                    "status": "active",
                    "startChapter": 2,
                    "resolvedChapter": 20,
                    "lastSeenChapter": 6,
                    "targetResolutionChapter": 18,
                    "abandoned": false,
                    "relatedCharacters": ["Lin"],
                    "summary": "minister plot",
                    "progressEntry": "letter intercepted",
                    "progress": ["rumor started"],
                    "notes": "tighten pacing"
                })
            )
            .await
            .unwrap()["op"],
        "subplot-upsert"
    );

    assert_eq!(
        WorkflowSettleArcTool
            .call(
                &ctx,
                &json!({
                    "chapterNumber": 20,
                    "volumeNumber": 1,
                    "arcLabel": "arc-1",
                    "arcReview": true,
                    "arcReviewNotes": "solid arc",
                    "arcSummary": "summary text",
                    "arcSummaryCompleted": true,
                    "volumeSummary": "vol summary",
                    "volumeSummaryCompleted": true,
                    "bookCompleted": false,
                    "endingAnswered": true,
                    "characterFatesClear": true,
                    "userExpectationMet": true
                })
            )
            .await
            .unwrap()["op"],
        "workflow-settle-arc"
    );
}

#[test]
fn coverage_lore_validation_error_branches() {
    // rules.upsert_book_rules
    assert!(build_rules_upsert_book_rules_query(&json!({})).is_err());
    assert!(build_rules_upsert_book_rules_query(&json!({ "mode": "replace" })).is_ok());
    assert!(build_rules_upsert_book_rules_query(&json!({ "version": 1 })).is_err());
    assert!(build_rules_upsert_book_rules_query(&json!({ "protagonist": { "name": 1 } })).is_err());
    assert!(
        build_rules_upsert_book_rules_query(&json!({ "genreLock": { "primary": 1 } })).is_err()
    );
    assert!(build_rules_upsert_book_rules_query(&json!({
        "eraConstraints": { "enabled": true, "period": 1 }
    }))
    .is_err());
    assert!(build_rules_upsert_book_rules_query(&json!({
        "eraConstraints": { "enabled": true, "region": 1 }
    }))
    .is_err());
    assert!(build_rules_upsert_book_rules_query(&json!({
        "eraConstraints": { "enabled": true, "severity": 1 }
    }))
    .is_err());
    assert!(build_rules_upsert_book_rules_query(&json!({
        "eraConstraints": { "enabled": true, "severity": "info" }
    }))
    .is_err());

    // compass.update
    assert!(build_compass_update_query(&json!({})).is_err());

    // foreshadowing.upsert
    assert!(build_foreshadowing_upsert_query(&json!({})).is_err());
    assert!(build_foreshadowing_upsert_query(&json!({ "id": 1 })).is_err());
    assert!(build_foreshadowing_upsert_query(&json!({ "name": 1 })).is_err());

    // subplot.upsert
    assert!(build_subplot_upsert_query(&json!({})).is_err());
    assert!(build_subplot_upsert_query(&json!({ "id": 1 })).is_err());
    assert!(build_subplot_upsert_query(&json!({ "title": 1 })).is_err());
    assert!(build_subplot_upsert_query(&json!({ "id": "sp-1", "progressEntry": 1 })).is_err());

    // workflow.settle_arc
    assert!(build_workflow_settle_arc_query(&json!({})).is_err());
    assert!(build_workflow_settle_arc_query(&json!({
        "arcReview": false,
        "arcReviewNotes": "notes"
    }))
    .is_err());
    assert!(build_workflow_settle_arc_query(&json!({
        "arcSummaryCompleted": false,
        "arcSummary": "sum"
    }))
    .is_err());
    assert!(build_workflow_settle_arc_query(&json!({
        "volumeSummaryCompleted": false,
        "volumeSummary": "vsum"
    }))
    .is_err());
}
