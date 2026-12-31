// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Niko Buddy Contributors

use std::sync::{Arc, Mutex};

use super::*;
use crate::mcp_server::protocol::{INTERNAL_ERROR, INVALID_PARAMS};
use crate::mcp_server::state_bridge::BridgeOutcome;

type RecordedQueries = Arc<Mutex<Vec<(String, Value)>>>;

fn mock_bridge_ctx_ok(scope: SessionScope) -> (ToolContext, RecordedQueries) {
    let recorded: RecordedQueries = Arc::new(Mutex::new(Vec::new()));
    let recorded_cb = Arc::clone(&recorded);
    let mut ctx = ToolContext::for_test();
    ctx.caller_scope = scope;
    let bridge = ctx.bridge.clone();
    ctx.emit_event = Some(Arc::new(move |_event, payload| {
        let id = payload["id"].as_str().unwrap_or_default();
        let op = payload["op"].as_str().unwrap_or_default().to_string();
        let params = payload.get("params").cloned().unwrap_or(Value::Null);
        recorded_cb.lock().unwrap().push((op.clone(), params));
        let _ = bridge.resolve(
            id,
            BridgeOutcome {
                ok: true,
                value: Some(json!({ "ok": true, "op": op })),
                error: None,
            },
        );
        Ok(())
    }));
    (ctx, recorded)
}

fn mock_bridge_ctx_err(scope: SessionScope, err_msg: &'static str) -> ToolContext {
    let mut ctx = ToolContext::for_test();
    ctx.caller_scope = scope;
    let bridge = ctx.bridge.clone();
    ctx.emit_event = Some(Arc::new(move |_event, payload| {
        let id = payload["id"].as_str().unwrap_or_default();
        let _ = bridge.resolve(
            id,
            BridgeOutcome {
                ok: false,
                value: None,
                error: Some(err_msg.to_string()),
            },
        );
        Ok(())
    }));
    ctx
}

#[test]
fn drift_tools_metadata_and_schemas_are_complete_and_strict() {
    let cases: [(&dyn McpTool, &str, SessionScope, bool); 4] = [
        (
            &AuditOutlineDriftTool,
            "audit.outline_drift",
            SessionScope::Read,
            false,
        ),
        (
            &PlanningReanchorOutlineTool,
            "planning.reanchor_outline",
            SessionScope::Project,
            true,
        ),
        (
            &WorldUpsertTopologyTool,
            "world.upsert_topology",
            SessionScope::Project,
            true,
        ),
        (
            &GateCheckSpatiotemporalTool,
            "gate.check_spatiotemporal",
            SessionScope::Read,
            false,
        ),
    ];

    for (tool, expected_name, expected_scope, expect_lease) in cases {
        assert_eq!(tool.name(), expected_name);
        assert!(
            !tool.description().trim().is_empty(),
            "{expected_name} description must not be empty"
        );
        assert_eq!(tool.required_scope(), expected_scope);
        let schema = tool.input_schema();
        assert_eq!(schema["type"], json!("object"));
        assert_eq!(schema["additionalProperties"], json!(false));
        let props = schema["properties"]
            .as_object()
            .expect("schema must declare properties object");
        assert!(!props.is_empty());
        if expect_lease {
            assert!(props.contains_key("leaseHolder"));
            assert!(props.contains_key("leaseEtag"));
        }
    }
}

#[test]
fn validate_object_array_field_covers_all_branches() {
    let empty_map = serde_json::Map::new();
    validate_object_array_field(&empty_map, "t", "items", 2).expect("absent field must pass");

    let empty_arr = json!({ "items": [] }).as_object().unwrap().clone();
    validate_object_array_field(&empty_arr, "t", "items", 2).expect("empty array must pass");

    let valid_objs = json!({ "items": [{ "id": 1 }, { "id": 2 }] })
        .as_object()
        .unwrap()
        .clone();
    validate_object_array_field(&valid_objs, "t", "items", 2).expect("valid objects must pass");

    for bad in [
        json!({ "items": "not-arr" }),
        json!({ "items": { "id": 1 } }),
        json!({ "items": [{}, {}, {}] }),
        json!({ "items": [123] }),
        json!({ "items": [{}, "not-obj"] }),
    ] {
        let obj = bad.as_object().unwrap();
        let err = validate_object_array_field(obj, "t", "items", 2)
            .expect_err("invalid object array must fail");
        assert_eq!(err.code, INVALID_PARAMS, "bad={bad}");
    }
}

#[tokio::test]
async fn audit_outline_drift_call_happy_invalid_and_bridge_error() {
    let (ctx, recorded) = mock_bridge_ctx_ok(SessionScope::Read);

    AuditOutlineDriftTool
        .call(&ctx, &json!({}))
        .await
        .expect("empty args must succeed");

    let res = AuditOutlineDriftTool
        .call(
            &ctx,
            &json!({
                "fromChapter": 1,
                "toChapter": 50,
                "driftThresholdChapters": 0
            }),
        )
        .await
        .expect("valid range must succeed");
    assert_eq!(res["op"], json!("audit.outline_drift"));

    AuditOutlineDriftTool
        .call(&ctx, &json!({ "driftThresholdChapters": 500 }))
        .await
        .expect("upper boundary driftThresholdChapters must succeed");

    {
        let calls = recorded.lock().unwrap();
        assert_eq!(calls.len(), 3);
        assert_eq!(calls[1].1["fromChapter"], json!(1));
        assert_eq!(calls[1].1["toChapter"], json!(50));
    }

    for bad in [
        json!("not-object"),
        json!({ "extra": 1 }),
        json!({ "fromChapter": 0 }),
        json!({ "fromChapter": MAX_CHAPTER_NUM + 1 }),
        json!({ "fromChapter": "1" }),
        json!({ "toChapter": 0 }),
        json!({ "toChapter": MAX_CHAPTER_NUM + 1 }),
        json!({ "driftThresholdChapters": -1 }),
        json!({ "driftThresholdChapters": 501 }),
        json!({ "driftThresholdChapters": "3" }),
    ] {
        let err = AuditOutlineDriftTool
            .call(&ctx, &bad)
            .await
            .expect_err("invalid audit.outline_drift params must fail");
        assert_eq!(err.code, INVALID_PARAMS, "bad={bad}");
    }

    let err_ctx = mock_bridge_ctx_err(SessionScope::Read, "outline drift failed");
    let err = AuditOutlineDriftTool
        .call(&err_ctx, &json!({ "fromChapter": 1 }))
        .await
        .expect_err("bridge error must propagate");
    assert_eq!(err.code, INTERNAL_ERROR);
    assert!(err.message.contains("outline drift failed"));
}

#[tokio::test]
async fn planning_reanchor_outline_call_happy_invalid_and_bridge_error() {
    let (ctx, recorded) = mock_bridge_ctx_ok(SessionScope::Project);

    PlanningReanchorOutlineTool
        .call(&ctx, &json!({}))
        .await
        .expect("empty args must succeed");

    let res = PlanningReanchorOutlineTool
        .call(
            &ctx,
            &json!({
                "dryRun": false,
                "maxShiftChapters": 12,
                "preserveVolumeBoundaries": false,
                "driftThresholdChapters": 4,
                "customMilestoneOverrides": [
                    { "milestoneId": "ms-1", "targetChapter": 30 }
                ],
                "leaseHolder": "agent-drift",
                "leaseEtag": "etag-drift-1"
            }),
        )
        .await
        .expect("full reanchor args must succeed");
    assert_eq!(res["op"], json!("planning.reanchor_outline"));

    {
        let calls = recorded.lock().unwrap();
        assert_eq!(calls.len(), 2);
        assert_eq!(calls[1].1["dryRun"], json!(false));
        assert_eq!(calls[1].1["leaseHolder"], json!("agent-drift"));
    }

    let too_many_overrides: Vec<Value> = (0..=MAX_OVERRIDE_ITEMS)
        .map(|i| json!({ "milestoneId": format!("ms-{i}"), "targetChapter": 1 }))
        .collect();
    for bad in [
        json!("not-object"),
        json!({ "extra": true }),
        json!({ "dryRun": "false" }),
        json!({ "maxShiftChapters": -1 }),
        json!({ "maxShiftChapters": 501 }),
        json!({ "preserveVolumeBoundaries": 1 }),
        json!({ "driftThresholdChapters": -1 }),
        json!({ "driftThresholdChapters": 501 }),
        json!({ "customMilestoneOverrides": "bad" }),
        json!({ "customMilestoneOverrides": [123] }),
        json!({ "customMilestoneOverrides": too_many_overrides }),
    ] {
        let err = PlanningReanchorOutlineTool
            .call(&ctx, &bad)
            .await
            .expect_err("invalid reanchor params must fail");
        assert_eq!(err.code, INVALID_PARAMS, "bad={bad}");
    }

    let err_ctx = mock_bridge_ctx_err(SessionScope::Project, "reanchor failed");
    let err = PlanningReanchorOutlineTool
        .call(&err_ctx, &json!({ "dryRun": true }))
        .await
        .expect_err("bridge error must propagate");
    assert_eq!(err.code, INTERNAL_ERROR);
    assert!(err.message.contains("reanchor failed"));
}

#[tokio::test]
async fn world_upsert_topology_call_happy_invalid_and_bridge_error() {
    let (ctx, recorded) = mock_bridge_ctx_ok(SessionScope::Project);

    for payload in [
        json!({ "locations": [{ "id": "loc-1", "name": "北城" }] }),
        json!({ "routes": [{ "from": "loc-1", "to": "loc-2", "travelHours": 6 }] }),
        json!({ "injuryDebuffs": [{ "id": "inj-1", "character": "林舟" }] }),
        json!({
            "locations": [{ "id": "loc-1", "name": "北城" }],
            "routes": [{ "from": "loc-1", "to": "loc-2", "travelHours": 6 }],
            "injuryDebuffs": [{ "id": "inj-1", "character": "林舟" }],
            "merge": false,
            "leaseHolder": "agent-world",
            "leaseEtag": "etag-w-1"
        }),
    ] {
        let res = WorldUpsertTopologyTool
            .call(&ctx, &payload)
            .await
            .expect("valid topology upsert must succeed");
        assert_eq!(res["op"], json!("world.upsert_topology"));
    }
    assert_eq!(recorded.lock().unwrap().len(), 4);

    let too_many_locs: Vec<Value> = (0..=MAX_TOPOLOGY_ARRAY_ITEMS)
        .map(|i| json!({ "id": format!("loc-{i}") }))
        .collect();
    for bad in [
        json!("not-object"),
        json!({ "locations": [], "unknown": 1 }),
        json!({}),
        json!({ "merge": true }),
        json!({ "locations": "bad" }),
        json!({ "locations": [1] }),
        json!({ "locations": too_many_locs }),
        json!({ "routes": "bad" }),
        json!({ "routes": ["edge"] }),
        json!({ "injuryDebuffs": "bad" }),
        json!({ "injuryDebuffs": [false] }),
        json!({ "locations": [{ "id": "a" }], "merge": "yes" }),
    ] {
        let err = WorldUpsertTopologyTool
            .call(&ctx, &bad)
            .await
            .expect_err("invalid topology params must fail");
        assert_eq!(err.code, INVALID_PARAMS, "bad={bad}");
    }

    let err_ctx = mock_bridge_ctx_err(SessionScope::Project, "topology write failed");
    let err = WorldUpsertTopologyTool
        .call(&err_ctx, &json!({ "locations": [{ "id": "loc-1" }] }))
        .await
        .expect_err("bridge error must propagate");
    assert_eq!(err.code, INTERNAL_ERROR);
    assert!(err.message.contains("topology write failed"));
}

#[tokio::test]
async fn gate_check_spatiotemporal_call_happy_invalid_and_bridge_error() {
    let (ctx, recorded) = mock_bridge_ctx_ok(SessionScope::Read);

    GateCheckSpatiotemporalTool
        .call(&ctx, &json!({}))
        .await
        .expect("empty spatiotemporal payload must succeed");

    let res = GateCheckSpatiotemporalTool
        .call(
            &ctx,
            &json!({
                "draftId": "draft_10",
                "chapterNumber": 10,
                "content": "子时三刻，林舟抵达北城。\n夜色如墨。",
                "text": "别名文本。",
                "previousCharacterLocations": {
                    "林舟": "南城",
                    "沈青": "渡口"
                },
                "previousTimestampHours": 24.5,
                "explicitElapsedHours": 3.0
            }),
        )
        .await
        .expect("full spatiotemporal payload must succeed");
    assert_eq!(res["op"], json!("gate.check_spatiotemporal"));

    {
        let calls = recorded.lock().unwrap();
        assert_eq!(calls.len(), 2);
        assert_eq!(calls[1].1["previousTimestampHours"], json!(24.5));
        assert_eq!(calls[1].1["explicitElapsedHours"], json!(3.0));
    }

    for bad in [
        json!("not-object"),
        json!({ "extra": 1 }),
        json!({ "draftId": 123 }),
        json!({ "draftId": "../bad" }),
        json!({ "chapterNumber": 0 }),
        json!({ "chapterNumber": MAX_CHAPTER_NUM + 1 }),
        json!({ "content": 123 }),
        json!({ "content": "" }),
        json!({ "content": "bad\0nul" }),
        json!({ "text": 123 }),
        json!({ "text": "" }),
        json!({ "text": "bad\0nul" }),
        json!({ "previousCharacterLocations": "not-obj" }),
        json!({ "previousCharacterLocations": ["北城"] }),
        json!({ "previousCharacterLocations": { "林舟": 123 } }),
        json!({ "previousCharacterLocations": { "林舟": "" } }),
        json!({ "previousCharacterLocations": { "林舟": "北城\n南城" } }),
        json!({ "previousTimestampHours": -0.1 }),
        json!({ "previousTimestampHours": 10_000_001.0 }),
        json!({ "previousTimestampHours": "24" }),
        json!({ "explicitElapsedHours": -1.0 }),
        json!({ "explicitElapsedHours": 1_000_001.0 }),
        json!({ "explicitElapsedHours": "2" }),
    ] {
        let err = GateCheckSpatiotemporalTool
            .call(&ctx, &bad)
            .await
            .expect_err("invalid spatiotemporal params must fail");
        assert_eq!(err.code, INVALID_PARAMS, "bad={bad}");
    }

    let err_ctx = mock_bridge_ctx_err(SessionScope::Read, "spatiotemporal bridge error");
    let err = GateCheckSpatiotemporalTool
        .call(&err_ctx, &json!({ "chapterNumber": 2 }))
        .await
        .expect_err("bridge error must propagate");
    assert_eq!(err.code, INTERNAL_ERROR);
    assert!(err.message.contains("spatiotemporal bridge error"));
}
