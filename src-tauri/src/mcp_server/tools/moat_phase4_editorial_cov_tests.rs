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
fn editorial_tools_metadata_and_schemas_are_complete_and_strict() {
    let cases: [(&dyn McpTool, &str, SessionScope, bool); 5] = [
        (
            &EditorialListAnnotationsTool,
            "editorial.list_annotations",
            SessionScope::Read,
            false,
        ),
        (
            &EditorialCompilePatchPlanTool,
            "editorial.compile_patch_plan",
            SessionScope::Project,
            true,
        ),
        (
            &GateCheckComplianceAndOriginalityTool,
            "gate.check_compliance_and_originality",
            SessionScope::Read,
            false,
        ),
        (
            &EditorialBatchUnitStatusTool,
            "editorial.batch_unit_status",
            SessionScope::Read,
            false,
        ),
        (
            &EditorialBatchUnitActionTool,
            "editorial.batch_unit_action",
            SessionScope::Project,
            true,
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
fn validate_optional_string_list_covers_all_branches() {
    let empty_obj = serde_json::Map::new();
    validate_optional_string_list(&empty_obj, "t", "items", 2, 8)
        .expect("missing field must succeed");

    let valid_empty = json!({ "items": [] }).as_object().unwrap().clone();
    validate_optional_string_list(&valid_empty, "t", "items", 2, 8)
        .expect("empty list must succeed");

    let valid_items = json!({ "items": ["ok-1", "ok-2"] })
        .as_object()
        .unwrap()
        .clone();
    validate_optional_string_list(&valid_items, "t", "items", 2, 8)
        .expect("valid list must succeed");

    let bad_cases = [
        json!({ "items": "not-an-array" }),
        json!({ "items": ["a", "b", "c"] }),
        json!({ "items": [123] }),
        json!({ "items": [""] }),
        json!({ "items": ["line1\nline2"] }),
        json!({ "items": ["123456789"] }),
    ];
    for bad in bad_cases {
        let obj = bad.as_object().unwrap();
        let err = validate_optional_string_list(obj, "t", "items", 2, 8)
            .expect_err("invalid list must fail");
        assert_eq!(err.code, INVALID_PARAMS, "bad={bad}");
    }
}

#[tokio::test]
async fn editorial_list_annotations_call_happy_invalid_and_bridge_error() {
    let (ctx, recorded) = mock_bridge_ctx_ok(SessionScope::Read);

    let res_empty = EditorialListAnnotationsTool
        .call(&ctx, &json!({}))
        .await
        .expect("empty filter must succeed");
    assert_eq!(res_empty["ok"], json!(true));

    for (status, severity) in [("open", "p0"), ("compiled", "p1"), ("resolved", "p2")] {
        let res = EditorialListAnnotationsTool
            .call(
                &ctx,
                &json!({
                    "chapterNumber": 12,
                    "status": status,
                    "severity": severity
                }),
            )
            .await
            .expect("valid filters must succeed");
        assert_eq!(res["op"], json!("editorial.list_annotations"));
    }

    {
        let calls = recorded.lock().unwrap();
        assert_eq!(calls.len(), 4);
        assert_eq!(calls[0].0, "editorial.list_annotations");
        assert_eq!(calls[3].1["chapterNumber"], json!(12));
        assert_eq!(calls[3].1["status"], json!("resolved"));
        assert_eq!(calls[3].1["severity"], json!("p2"));
    }

    for bad in [
        json!("not-an-object"),
        json!({ "unknown": true }),
        json!({ "chapterNumber": 0 }),
        json!({ "chapterNumber": MAX_CHAPTER_NUM + 1 }),
        json!({ "chapterNumber": "12" }),
        json!({ "status": "archived" }),
        json!({ "status": 1 }),
        json!({ "severity": "p3" }),
        json!({ "severity": false }),
    ] {
        let err = EditorialListAnnotationsTool
            .call(&ctx, &bad)
            .await
            .expect_err("invalid params must fail");
        assert_eq!(err.code, INVALID_PARAMS, "bad={bad}");
    }

    let err_ctx = mock_bridge_ctx_err(SessionScope::Read, "editorial list failed");
    let err = EditorialListAnnotationsTool
        .call(&err_ctx, &json!({ "chapterNumber": 1 }))
        .await
        .expect_err("bridge failure must propagate");
    assert_eq!(err.code, INTERNAL_ERROR);
    assert!(err.message.contains("editorial list failed"));
}

#[tokio::test]
async fn editorial_compile_patch_plan_call_happy_invalid_and_bridge_error() {
    let (ctx, recorded) = mock_bridge_ctx_ok(SessionScope::Project);

    EditorialCompilePatchPlanTool
        .call(&ctx, &json!({ "chapterNumber": 3 }))
        .await
        .expect("chapterNumber only must succeed");

    EditorialCompilePatchPlanTool
        .call(&ctx, &json!({ "draftId": "draft_01" }))
        .await
        .expect("draftId only must succeed");

    let res = EditorialCompilePatchPlanTool
        .call(
            &ctx,
            &json!({
                "chapterNumber": 3,
                "draftId": "draft_01",
                "draftContent": "第一段正文。\n第二段正文。",
                "annotationIds": ["ann-1", "ann-2"],
                "includeUnreplacedAsGuidance": false,
                "includeTtsCheck": true,
                "leaseHolder": "agent-ed",
                "leaseEtag": "etag-ed-1"
            }),
        )
        .await
        .expect("full valid payload must succeed");
    assert_eq!(res["op"], json!("editorial.compile_patch_plan"));

    {
        let calls = recorded.lock().unwrap();
        assert_eq!(calls.len(), 3);
        assert_eq!(calls[2].0, "editorial.compile_patch_plan");
        assert_eq!(calls[2].1["includeTtsCheck"], json!(true));
        assert_eq!(calls[2].1["leaseHolder"], json!("agent-ed"));
    }

    let too_many_ids: Vec<Value> = (0..=MAX_STRING_LIST_ITEMS)
        .map(|i| json!(format!("ann-{i}")))
        .collect();
    for bad in [
        json!("not-object"),
        json!({ "chapterNumber": 1, "extra": 1 }),
        json!({ "chapterNumber": 0 }),
        json!({ "chapterNumber": MAX_CHAPTER_NUM + 1 }),
        json!({ "draftId": 123 }),
        json!({ "draftId": "../escape" }),
        json!({ "chapterNumber": 1, "draftContent": 123 }),
        json!({ "chapterNumber": 1, "draftContent": "" }),
        json!({ "chapterNumber": 1, "draftContent": "bad\0nul" }),
        json!({ "draftContent": "no chapter or draftId" }),
        json!({ "chapterNumber": 1, "annotationIds": "not-arr" }),
        json!({ "chapterNumber": 1, "annotationIds": [1] }),
        json!({ "chapterNumber": 1, "annotationIds": ["a\nb"] }),
        json!({ "chapterNumber": 1, "annotationIds": too_many_ids }),
        json!({ "chapterNumber": 1, "includeUnreplacedAsGuidance": "yes" }),
        json!({ "chapterNumber": 1, "includeTtsCheck": 1 }),
    ] {
        let err = EditorialCompilePatchPlanTool
            .call(&ctx, &bad)
            .await
            .expect_err("invalid compile_patch_plan params must fail");
        assert_eq!(err.code, INVALID_PARAMS, "bad={bad}");
    }

    let err_ctx = mock_bridge_ctx_err(SessionScope::Project, "compile patch failed");
    let err = EditorialCompilePatchPlanTool
        .call(&err_ctx, &json!({ "chapterNumber": 2 }))
        .await
        .expect_err("bridge failure must propagate");
    assert_eq!(err.code, INTERNAL_ERROR);
    assert!(err.message.contains("compile patch failed"));
}

#[tokio::test]
async fn gate_check_compliance_and_originality_call_happy_invalid_and_bridge_error() {
    let (ctx, recorded) = mock_bridge_ctx_ok(SessionScope::Read);

    for payload in [
        json!({ "text": "林舟踏入山谷，夜雾渐浓。" }),
        json!({ "chapterNumber": 5, "platform": "tomato" }),
        json!({ "draftId": "draft-5", "platform": "qidian" }),
        json!({
            "chapterNumber": 5,
            "draftId": "draft-5",
            "text": "全文样本。\n多行内容。",
            "genre": "玄幻",
            "platform": "general",
            "customRedlines": ["禁忌词A", "禁忌词B"],
            "strictMode": true
        }),
    ] {
        let res = GateCheckComplianceAndOriginalityTool
            .call(&ctx, &payload)
            .await
            .expect("valid compliance check must succeed");
        assert_eq!(res["op"], json!("gate.check_compliance_and_originality"));
    }

    assert_eq!(recorded.lock().unwrap().len(), 4);

    let overlong_genre = "a".repeat(65);
    for bad in [
        json!({ "text": "ok", "extra": 1 }),
        json!({ "chapterNumber": 0 }),
        json!({ "draftId": 123 }),
        json!({ "draftId": "../bad" }),
        json!({ "text": 123 }),
        json!({ "text": "" }),
        json!({ "text": "bad\0nul" }),
        json!({ "platform": "tomato" }),
        json!({ "text": "ok", "genre": 123 }),
        json!({ "text": "ok", "genre": "" }),
        json!({ "text": "ok", "genre": "a\nb" }),
        json!({ "text": "ok", "genre": overlong_genre }),
        json!({ "text": "ok", "platform": "unknown" }),
        json!({ "text": "ok", "customRedlines": "not-arr" }),
        json!({ "text": "ok", "customRedlines": [99] }),
        json!({ "text": "ok", "strictMode": "yes" }),
    ] {
        let err = GateCheckComplianceAndOriginalityTool
            .call(&ctx, &bad)
            .await
            .expect_err("invalid compliance params must fail");
        assert_eq!(err.code, INVALID_PARAMS, "bad={bad}");
    }

    let err_ctx = mock_bridge_ctx_err(SessionScope::Read, "compliance bridge error");
    let err = GateCheckComplianceAndOriginalityTool
        .call(&err_ctx, &json!({ "text": "校验文本" }))
        .await
        .expect_err("bridge failure must propagate");
    assert_eq!(err.code, INTERNAL_ERROR);
    assert!(err.message.contains("compliance bridge error"));
}

#[tokio::test]
async fn editorial_batch_unit_status_call_happy_invalid_and_bridge_error() {
    let (ctx, recorded) = mock_bridge_ctx_ok(SessionScope::Read);

    EditorialBatchUnitStatusTool
        .call(&ctx, &json!({}))
        .await
        .expect("empty status query must succeed");

    let res = EditorialBatchUnitStatusTool
        .call(
            &ctx,
            &json!({
                "unitId": "bu_01",
                "status": "blind_review",
                "includeTerminal": false,
                "scorecard": { "overall": 9.3 },
                "scorecardJson": "{\"overall\":9.3}"
            }),
        )
        .await
        .expect("full status query must succeed");
    assert_eq!(res["op"], json!("editorial.batch_unit_status"));
    assert_eq!(recorded.lock().unwrap().len(), 2);

    let too_long_unit_id = "u".repeat(97);
    for bad in [
        json!({ "extra": true }),
        json!({ "unitId": 123 }),
        json!({ "unitId": "../escape" }),
        json!({ "unitId": "a" }),
        json!({ "unitId": too_long_unit_id }),
        json!({ "status": "unknown_status" }),
        json!({ "includeTerminal": "false" }),
        json!({ "scorecard": "not-obj" }),
        json!({ "scorecard": [1, 2] }),
        json!({ "scorecardJson": 123 }),
        json!({ "scorecardJson": "" }),
        json!({ "scorecardJson": "bad\0json" }),
    ] {
        let err = EditorialBatchUnitStatusTool
            .call(&ctx, &bad)
            .await
            .expect_err("invalid batch_unit_status params must fail");
        assert_eq!(err.code, INVALID_PARAMS, "bad={bad}");
    }

    let err_ctx = mock_bridge_ctx_err(SessionScope::Read, "batch unit status failed");
    let err = EditorialBatchUnitStatusTool
        .call(&err_ctx, &json!({ "unitId": "bu-02" }))
        .await
        .expect_err("bridge failure must propagate");
    assert_eq!(err.code, INTERNAL_ERROR);
    assert!(err.message.contains("batch unit status failed"));
}

#[tokio::test]
async fn editorial_batch_unit_action_call_all_operations_invalid_and_bridge_error() {
    let (ctx, recorded) = mock_bridge_ctx_ok(SessionScope::Project);
    let valid_sha = "a".repeat(64);

    let happy_cases = [
        json!({
            "operation": "create",
            "startChapter": 1,
            "unitSize": 3,
            "chapterNumbers": [1, 2, 3],
            "writerId": "writer-1",
            "writerSessionId": "sess-1",
            "title": "第一批次",
            "policy": { "minScore": 9.0 },
            "leaseHolder": "agent-1",
            "leaseEtag": "etag-1"
        }),
        json!({
            "operation": "attach_draft",
            "unitId": "bu-01",
            "chapterNumber": 1,
            "draftId": "draft_001",
            "bodySha256": valid_sha,
            "markPatched": true,
            "mechanicalGate": { "pass": true },
            "snapshotStaged": { "ok": true }
        }),
        json!({
            "operation": "submit_blind_review",
            "unitId": "bu-01"
        }),
        json!({
            "operation": "record_scorecard",
            "unitId": "bu-01",
            "scorecard": { "overall": 9.2 },
            "scorecardJson": "{\"overall\":9.2}"
        }),
        json!({
            "operation": "evaluate_gate",
            "unitId": "bu-01"
        }),
        json!({
            "operation": "finalize",
            "unitId": "bu-01",
            "outcome": "commit",
            "humanAcceptAuthorized": true,
            "rollbackToGatedOnError": true,
            "reason": "三章盲审全部达标"
        }),
    ];

    for payload in happy_cases {
        let res = EditorialBatchUnitActionTool
            .call(&ctx, &payload)
            .await
            .unwrap_or_else(|e| panic!("happy payload failed: {payload} -> {e:?}"));
        assert_eq!(res["op"], json!("editorial.batch_unit_action"));
    }
    assert_eq!(recorded.lock().unwrap().len(), 6);

    let too_long_unit_id = "u".repeat(97);
    let overlong_text = "x".repeat(201);
    let bad_cases = [
        json!({ "operation": "create", "writerId": "w1", "unknown": 1 }),
        json!({}),
        json!({ "operation": 123 }),
        json!({ "operation": "unknown_op" }),
        json!({ "operation": "evaluate_gate", "unitId": 123 }),
        json!({ "operation": "evaluate_gate", "unitId": "../escape" }),
        json!({ "operation": "evaluate_gate", "unitId": "x" }),
        json!({ "operation": "evaluate_gate", "unitId": too_long_unit_id }),
        json!({ "operation": "attach_draft" }),
        json!({ "operation": "create", "writerId": "w1", "startChapter": 0 }),
        json!({ "operation": "create", "writerId": "w1", "unitSize": 0 }),
        json!({ "operation": "create", "writerId": "w1", "unitSize": MAX_BATCH_UNIT_SIZE + 1 }),
        json!({ "operation": "attach_draft", "unitId": "bu-01", "chapterNumber": 0 }),
        json!({ "operation": "create", "writerId": "w1", "chapterNumbers": [] }),
        json!({ "operation": "create", "writerId": "w1", "chapterNumbers": "bad" }),
        json!({ "operation": "create", "writerId": "w1", "chapterNumbers": [0] }),
        json!({ "operation": "create", "writerId": "w1", "chapterNumbers": [1, 2, 3, 4, 5, 6] }),
        json!({ "operation": "attach_draft", "unitId": "bu-01", "draftId": 123 }),
        json!({ "operation": "attach_draft", "unitId": "bu-01", "draftId": "../bad" }),
        json!({ "operation": "attach_draft", "unitId": "bu-01", "bodySha256": 123 }),
        json!({ "operation": "attach_draft", "unitId": "bu-01", "bodySha256": "deadbeef" }),
        json!({ "operation": "finalize", "unitId": "bu-01" }),
        json!({ "operation": "finalize", "unitId": "bu-01", "outcome": "delete" }),
        json!({ "operation": "create", "startChapter": 1 }),
        json!({ "operation": "create", "writerId": 123 }),
        json!({ "operation": "create", "writerId": "w1\nline2" }),
        json!({ "operation": "create", "writerId": "w1", "writerSessionId": 123 }),
        json!({ "operation": "create", "writerId": "w1", "title": 123 }),
        json!({ "operation": "create", "writerId": "w1", "title": overlong_text }),
        json!({ "operation": "finalize", "unitId": "bu-01", "outcome": "fail", "reason": 123 }),
        json!({ "operation": "attach_draft", "unitId": "bu-01", "markPatched": "yes" }),
        json!({ "operation": "finalize", "unitId": "bu-01", "outcome": "archive", "humanAcceptAuthorized": "yes" }),
        json!({ "operation": "finalize", "unitId": "bu-01", "outcome": "commit", "rollbackToGatedOnError": 1 }),
        json!({ "operation": "create", "writerId": "w1", "policy": "not-obj" }),
        json!({ "operation": "attach_draft", "unitId": "bu-01", "mechanicalGate": [] }),
        json!({ "operation": "attach_draft", "unitId": "bu-01", "snapshotStaged": 1 }),
        json!({ "operation": "record_scorecard", "unitId": "bu-01", "scorecard": "bad" }),
        json!({ "operation": "record_scorecard", "unitId": "bu-01", "scorecardJson": 123 }),
        json!({ "operation": "record_scorecard", "unitId": "bu-01", "scorecardJson": "" }),
        json!({ "operation": "record_scorecard", "unitId": "bu-01", "scorecardJson": "bad\0nul" }),
    ];

    for bad in bad_cases {
        let err = EditorialBatchUnitActionTool
            .call(&ctx, &bad)
            .await
            .expect_err("invalid batch_unit_action params must fail");
        assert_eq!(err.code, INVALID_PARAMS, "bad={bad}");
    }

    let err_ctx = mock_bridge_ctx_err(SessionScope::Project, "batch unit action failed");
    let err = EditorialBatchUnitActionTool
        .call(
            &err_ctx,
            &json!({ "operation": "evaluate_gate", "unitId": "bu-01" }),
        )
        .await
        .expect_err("bridge failure must propagate");
    assert_eq!(err.code, INTERNAL_ERROR);
    assert!(err.message.contains("batch unit action failed"));
}
