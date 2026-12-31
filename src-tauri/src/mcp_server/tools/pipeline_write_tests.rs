// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use super::*;
use crate::mcp_server::protocol::{INTERNAL_ERROR, INVALID_PARAMS, PERMISSION_DENIED};
use crate::mcp_server::registry::McpTool;
use crate::mcp_server::session::{SessionScope, ToolProfile};
use crate::mcp_server::state_bridge::BridgeOutcome;

fn mock_bridge_ctx<F>(handler: F) -> ToolContext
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
async fn coverage_pipeline_tools_metadata_and_bridge_calls() {
    let ctx = mock_bridge_ctx(|op, _payload| match op {
        "draft-write" => Ok(json!({ "draftId": "d-1" })),
        "draft-patch" => Ok(json!({ "draftId": "d-2" })),
        "draft-record-review" => Ok(json!({ "ok": true, "draftStatus": "ready" })),
        other => Err(format!("unexpected op: {other}")),
    });

    // Metadata checks
    for tool in [
        &ChapterWriteTool as &dyn McpTool,
        &DraftPatchTool,
        &DraftRecordReviewTool,
    ] {
        assert!(!tool.name().is_empty());
        assert!(!tool.description().is_empty());
        assert_eq!(tool.input_schema()["type"], "object");
        assert_eq!(tool.required_scope(), SessionScope::Project);
    }

    // ChapterWriteTool (含可选 expectedSha256 并发锁透传与非法值拦截)
    let dw = ChapterWriteTool
        .call(&ctx, &json!({ "chapterName": "ch1", "content": "text" }))
        .await
        .unwrap();
    assert_eq!(dw["draftId"], "d-1");
    let sha_lock = "b".repeat(64);
    let dw_lock = ChapterWriteTool
        .call(
            &ctx,
            &json!({ "chapterName": "ch1", "content": "text", "expectedSha256": sha_lock }),
        )
        .await
        .unwrap();
    assert_eq!(dw_lock["draftId"], "d-1");
    let dw_bad_sha = ChapterWriteTool
        .call(
            &ctx,
            &json!({ "chapterName": "ch1", "content": "text", "expectedSha256": "invalid" }),
        )
        .await;
    assert!(dw_bad_sha.is_err());

    // DraftPatchTool call
    let sha = "a".repeat(64);
    let dp = DraftPatchTool
        .call(
            &ctx,
            &json!({
                "draftId": "d-1",
                "expectedSha256": sha,
                "edits": [{ "find": "old", "replace": "new", "occurrence": 1 }],
                "note": "polish"
            }),
        )
        .await
        .unwrap();
    assert_eq!(dp["draftId"], "d-2");

    // DraftRecordReviewTool profile enforcement
    let writer_ctx = ctx.for_caller_with_profile(SessionScope::Project, ToolProfile::WriterSub);
    let err_role = DraftRecordReviewTool
        .call(
            &writer_ctx,
            &json!({
                "draftId": "d-1",
                "expectedSha256": sha,
                "gates": { "consistency": "pass", "anti_ai": "pass" }
            }),
        )
        .await
        .unwrap_err();
    assert_eq!(err_role.code, PERMISSION_DENIED);

    let rev_ctx = ctx.for_caller_with_profile(SessionScope::Project, ToolProfile::Reviewer);
    let rev_ok = DraftRecordReviewTool
        .call(
            &rev_ctx,
            &json!({
                "draftId": "d-1",
                "expectedSha256": sha,
                "gates": { "consistency": "pass", "anti_ai": "pass", "quality": "warning" },
                "overallScore": 8.5,
                "dimensionScores": { "thrill": 8.0, "pacing": 9.0 },
                "summary": "solid chapter",
                "blockingIssues": ["fix pacing"],
                "reviewerRole": "canon-auditor",
                "autoArmEnabled": true
            }),
        )
        .await
        .unwrap();
    assert_eq!(rev_ok["draftStatus"], "ready");
}

#[test]
fn bug07_draft_patch_and_record_review_schemas_are_agy_gemini_compatible() {
    let patch_schema_str = DraftPatchTool.input_schema().to_string();
    assert!(
        !patch_schema_str.contains("\"oneOf\""),
        "draft.patch schema must not contain oneOf for AGY/Gemini compatibility: {patch_schema_str}"
    );

    let review_schema = DraftRecordReviewTool.input_schema();
    let review_schema_str = review_schema.to_string();
    assert!(
        !review_schema_str.contains("\"propertyNames\""),
        "draft.record_review schema must not contain propertyNames for AGY/Gemini compatibility: {review_schema_str}"
    );
    let dim_props = review_schema["properties"]["dimensionScores"]["properties"]
        .as_object()
        .expect("explicit dimensionScores properties");
    for key in [
        "thrill",
        "consistency",
        "pacing",
        "character",
        "continuity",
        "pull",
    ] {
        assert!(dim_props.contains_key(key), "missing dimension key {key}");
    }
}

#[test]
fn coverage_draft_patch_and_record_review_validation_errors() {
    let sha = "b".repeat(64);

    // draft.patch basic required / bounds checks
    assert!(build_draft_patch_query(&json!({ "expectedSha256": sha, "edits": [] })).is_err());
    assert!(build_draft_patch_query(&json!({ "draftId": "d", "edits": [] })).is_err());
    assert!(build_draft_patch_query(&json!({ "draftId": "d", "expectedSha256": sha })).is_err());
    assert!(build_draft_patch_query(
        &json!({ "draftId": "d", "expectedSha256": sha, "edits": [] })
    )
    .is_err());
    let too_many: Vec<Value> = (0..=DRAFT_PATCH_MAX_EDITS)
        .map(|_| json!({ "find": "a", "replace": "b" }))
        .collect();
    assert!(build_draft_patch_query(
        &json!({ "draftId": "d", "expectedSha256": sha, "edits": too_many })
    )
    .is_err());

    // note bad type
    assert!(build_draft_patch_query(&json!({
        "draftId": "d",
        "expectedSha256": sha,
        "edits": [{ "find": "a", "replace": "b" }],
        "note": 123
    }))
    .is_err());

    // edit shape errors
    for bad_edit in [
        json!("not-obj"),
        json!({ "unknown": 1 }),
        json!({ "find": "a", "replace": "b", "startLine": 1 }),
        json!({}),
        json!({ "find": 1, "replace": "b" }),
        json!({ "find": "", "replace": "b" }),
        json!({ "find": "a\0b", "replace": "b" }),
        json!({ "find": "a", "replace": 1 }),
        json!({ "find": "a", "replace": "b\0c" }),
        json!({ "startLine": "1", "endLine": 2, "replacement": "x" }),
        json!({ "startLine": 1, "endLine": "2", "replacement": "x" }),
        json!({ "startLine": 3, "endLine": 2, "replacement": "x" }),
        json!({ "startLine": 1, "endLine": 2, "replacement": 5 }),
        json!({ "startLine": 1, "endLine": 2, "replacement": "a\0b" }),
    ] {
        assert!(
            build_draft_patch_query(&json!({
                "draftId": "d",
                "expectedSha256": sha,
                "edits": [bad_edit]
            }))
            .is_err(),
            "expected error for edit {bad_edit}"
        );
    }

    // total chars overflow for both find/replace and line range
    let huge = "x".repeat(DRAFT_PATCH_MAX_TOTAL_CHARS + 1);
    assert!(build_draft_patch_query(&json!({
        "draftId": "d",
        "expectedSha256": sha,
        "edits": [{ "find": "a", "replace": huge }]
    }))
    .is_err());
    assert!(build_draft_patch_query(&json!({
        "draftId": "d",
        "expectedSha256": sha,
        "edits": [{ "startLine": 1, "endLine": 1, "replacement": huge }]
    }))
    .is_err());

    // valid line range edit
    let line_ok = build_draft_patch_query(&json!({
        "draftId": "d",
        "expectedSha256": sha,
        "edits": [{ "startLine": 2, "endLine": 4, "replacement": "updated" }]
    }))
    .unwrap();
    assert_eq!(line_ok.op, "draft-patch");

    // #208-1: F2 diff guard schema & params validation/passthrough
    let patch_schema = DraftPatchTool.input_schema();
    let patch_props = patch_schema["properties"]
        .as_object()
        .expect("draft.patch schema properties");
    assert!(patch_props.contains_key("guardMode"));
    assert!(patch_props.contains_key("allowDropAnchors"));
    assert!(patch_props.contains_key("requiredAnchors"));

    let guard_ok = build_draft_patch_query(&json!({
        "draftId": "d",
        "expectedSha256": sha,
        "edits": [{ "find": "a", "replace": "b" }],
        "guardMode": "strict",
        "allowDropAnchors": [" scene-1 ", ""],
        "requiredAnchors": ["oath-seal"]
    }))
    .expect("F2 guard params should pass whitelist");
    let guard_params = guard_ok.params.expect("F2 guard params payload");
    assert_eq!(guard_params["guardMode"], "strict");
    assert_eq!(guard_params["allowDropAnchors"], json!(["scene-1"]));
    assert_eq!(guard_params["requiredAnchors"], json!(["oath-seal"]));

    for bad_guard in [
        json!({ "guardMode": "invalid" }),
        json!({ "guardMode": 1 }),
        json!({ "allowDropAnchors": "not-array" }),
        json!({ "allowDropAnchors": [123] }),
        json!({ "allowDropAnchors": ["bad\0nul"] }),
        json!({ "requiredAnchors": "not-array" }),
        json!({ "requiredAnchors": ["x".repeat(DRAFT_PATCH_MAX_ANCHOR_CHARS + 1)] }),
    ] {
        let mut payload = json!({
            "draftId": "d",
            "expectedSha256": sha,
            "edits": [{ "find": "a", "replace": "b" }]
        });
        for (k, v) in bad_guard.as_object().unwrap() {
            payload[k] = v.clone();
        }
        assert!(
            build_draft_patch_query(&payload).is_err(),
            "expected F2 guard validation error for {bad_guard}"
        );
    }

    // draft.record_review validation errors
    assert!(
        build_draft_record_review_query(&json!({ "expectedSha256": sha, "gates": {} })).is_err()
    );
    assert!(build_draft_record_review_query(&json!({ "draftId": "d", "gates": {} })).is_err());
    assert!(
        build_draft_record_review_query(&json!({ "draftId": "d", "expectedSha256": sha })).is_err()
    );
    assert!(build_draft_record_review_query(&json!({
        "draftId": "d",
        "expectedSha256": sha,
        "gates": { "anti_ai": "pass" }
    }))
    .is_err());
    assert!(build_draft_record_review_query(&json!({
        "draftId": "d",
        "expectedSha256": sha,
        "gates": { "consistency": "pass" }
    }))
    .is_err());

    let valid_gates = json!({ "consistency": "pass", "anti_ai": "pass" });

    // dimensionScores errors
    assert!(build_draft_record_review_query(&json!({
        "draftId": "d", "expectedSha256": sha, "gates": valid_gates,
        "dimensionScores": []
    }))
    .is_err());
    assert!(build_draft_record_review_query(&json!({
        "draftId": "d", "expectedSha256": sha, "gates": valid_gates,
        "dimensionScores": { "a": 1, "b": 1, "c": 1, "d": 1, "e": 1, "f": 1, "g": 1 }
    }))
    .is_err());
    assert!(build_draft_record_review_query(&json!({
        "draftId": "d", "expectedSha256": sha, "gates": valid_gates,
        "dimensionScores": { "bogus": 5.0 }
    }))
    .is_err());
    assert!(build_draft_record_review_query(&json!({
        "draftId": "d", "expectedSha256": sha, "gates": valid_gates,
        "dimensionScores": { "thrill": "high" }
    }))
    .is_err());
    assert!(build_draft_record_review_query(&json!({
        "draftId": "d", "expectedSha256": sha, "gates": valid_gates,
        "dimensionScores": { "thrill": 11.0 }
    }))
    .is_err());

    // summary errors and whitespace-only omission
    assert!(build_draft_record_review_query(&json!({
        "draftId": "d", "expectedSha256": sha, "gates": valid_gates,
        "summary": 1
    }))
    .is_err());
    assert!(build_draft_record_review_query(&json!({
        "draftId": "d", "expectedSha256": sha, "gates": valid_gates,
        "summary": "a\0b"
    }))
    .is_err());
    assert!(build_draft_record_review_query(&json!({
        "draftId": "d", "expectedSha256": sha, "gates": valid_gates,
        "summary": "s".repeat(DRAFT_REVIEW_MAX_SUMMARY_CHARS + 1)
    }))
    .is_err());
    let ws_summary = build_draft_record_review_query(&json!({
        "draftId": "d", "expectedSha256": sha, "gates": valid_gates,
        "summary": "   "
    }))
    .unwrap();
    assert!(ws_summary.params.unwrap().get("summary").is_none());

    // blockingIssues errors
    assert!(build_draft_record_review_query(&json!({
        "draftId": "d", "expectedSha256": sha, "gates": valid_gates,
        "blockingIssues": "nope"
    }))
    .is_err());
    let too_many_issues: Vec<&str> = vec!["issue"; DRAFT_REVIEW_MAX_BLOCKING_ISSUES + 1];
    assert!(build_draft_record_review_query(&json!({
        "draftId": "d", "expectedSha256": sha, "gates": valid_gates,
        "blockingIssues": too_many_issues
    }))
    .is_err());
    assert!(build_draft_record_review_query(&json!({
        "draftId": "d", "expectedSha256": sha, "gates": valid_gates,
        "blockingIssues": [123]
    }))
    .is_err());

    // reviewerRole error
    assert!(build_draft_record_review_query(&json!({
        "draftId": "d", "expectedSha256": sha, "gates": valid_gates,
        "reviewerRole": 9
    }))
    .is_err());
}

#[tokio::test]
async fn w3b_pipeline_write_extra_error_paths() {
    let fail_ctx = mock_bridge_ctx(|_, _| Err("bridge fail".to_string()));
    assert_eq!(
        ChapterWriteTool
            .call(&fail_ctx, &json!({ "chapterName": "ch1", "content": "c" }))
            .await
            .unwrap_err()
            .code,
        INTERNAL_ERROR
    );

    let sha = "c".repeat(64);
    for args in [
        json!({ "draftId": "bad id!", "expectedSha256": sha, "edits": [{ "find": "a", "replace": "b" }] }),
        json!({ "draftId": "d", "expectedSha256": sha, "edits": [{ "find": "a" }] }),
        json!({ "draftId": "d", "expectedSha256": sha, "edits": [{ "startLine": 1, "endLine": 2 }] }),
        json!({ "draftId": "d", "expectedSha256": sha, "edits": [{ "endLine": 2, "replacement": "x" }] }),
        json!({ "draftId": "d", "expectedSha256": sha, "edits": [{ "startLine": 1, "replacement": "x" }] }),
    ] {
        assert!(
            build_draft_patch_query(&args).is_err(),
            "expected err for {args}"
        );
    }

    assert!(build_draft_record_review_query(&json!({
        "draftId": "bad id!",
        "expectedSha256": sha,
        "gates": { "consistency": "pass", "anti_ai": "pass" }
    }))
    .is_err());
}

#[test]
fn w3c9_draft_patch_edit_rejects_unknown_keys() {
    let sha = "d".repeat(64);
    for edit in [
        json!({ "find": "a", "replace": "b", "extra": 1 }),
        json!({ "startLine": 1, "endLine": 2, "replacement": "x", "extra": 1 }),
    ] {
        let err = build_draft_patch_query(&json!({
            "draftId": "d",
            "expectedSha256": sha,
            "edits": [edit]
        }))
        .expect_err("unknown key inside edit must fail");
        assert_eq!(err.code, INVALID_PARAMS);
        assert!(
            err.message.contains("未知字段") && err.message.contains("extra"),
            "unexpected error: {}",
            err.message
        );
    }
}

#[test]
fn wave_c_draft_record_review_style07_immersion_validation() {
    let sha = "e".repeat(64);
    let ok = build_draft_record_review_query(&json!({
        "draftId": "d-style07",
        "expectedSha256": sha,
        "gates": { "consistency": "pass", "anti_ai": "pass" },
        "style07Immersion": {
            "emotionalArc": true,
            "sensoryAnchor": true,
            "readerQuestion": false,
            "notes": "结尾钩子偏弱"
        }
    }))
    .expect("valid style07Immersion should pass");
    let params = ok.params.expect("params should be present");
    assert_eq!(params["style07Immersion"]["emotionalArc"], json!(true));
    assert_eq!(params["style07Immersion"]["readerQuestion"], json!(false));
    assert_eq!(params["style07Immersion"]["notes"], json!("结尾钩子偏弱"));

    for bad in [
        json!({ "emotionalArc": true, "sensoryAnchor": true }),
        json!({ "emotionalArc": "yes", "sensoryAnchor": true, "readerQuestion": true }),
        json!({ "emotionalArc": true, "sensoryAnchor": true, "readerQuestion": true, "extra": 1 }),
    ] {
        assert!(
            build_draft_record_review_query(&json!({
                "draftId": "d-style07",
                "expectedSha256": sha,
                "gates": { "consistency": "pass", "anti_ai": "pass" },
                "style07Immersion": bad
            }))
            .is_err(),
            "expected error for style07Immersion={bad}"
        );
    }
}
