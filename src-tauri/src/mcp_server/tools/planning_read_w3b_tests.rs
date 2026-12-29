// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use super::*;
use crate::mcp_server::protocol::INVALID_PARAMS;
use crate::mcp_server::registry::McpTool;
use crate::mcp_server::state_bridge::BridgeOutcome;

fn pr_mock_bridge_ctx<F>(handler: F) -> ToolContext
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

#[test]
fn w3b_context_prepare_write_and_director_check_validation() {
    let ok = build_context_prepare_write_params(&json!({
        "prepareId": "prep-1",
        "targetChapter": 3,
        "draftId": "draft_1",
        "task": "write opening",
        "includePack": true,
        "includeDraft": false,
        "includePlanningView": true,
        "dimension": "thrill",
        "retrievalMode": "local_only",
        "allowRetrievalNetwork": false,
        "budgetTokens": 8000,
        "pinnedKeys": ["worldBlueprint", "worldBlueprint", "activeForeshadowing"],
        "mutedKeys": ["segmentSummaries"],
        "page": 2,
        "limit": 1000
    }))
    .unwrap();
    assert_eq!(ok["page"], 2);
    assert_eq!(ok["limit"], 1000);
    assert_eq!(ok["retrievalMode"], "local_only");
    assert_eq!(ok["budgetTokens"], 8000);
    assert_eq!(
        ok["pinnedKeys"],
        json!(["worldBlueprint", "activeForeshadowing"])
    );
    assert_eq!(ok["mutedKeys"], json!(["segmentSummaries"]));

    // page * limit > JS_MAX_SAFE_INTEGER? max page=10000, max limit=50000 -> always safe, check offset+page conflict
    for bad in [
        json!({ "retrievalMode": 123 }),
        json!({ "retrievalMode": "bad_mode" }),
        json!({ "retrievalMode": "local_only", "allowRetrievalNetwork": true }),
        json!({ "retrievalMode": "configured_network", "allowRetrievalNetwork": false }),
        json!({ "budgetTokens": 99 }),
        json!({ "budgetTokens": 500_001 }),
        json!({ "budgetTokens": "8000" }),
        json!({ "pinnedKeys": "worldBlueprint" }),
        json!({ "pinnedKeys": [""] }),
        json!({ "pinnedKeys": ["   "] }),
        json!({ "pinnedKeys": [123] }),
        json!({ "pinnedKeys": ["k".repeat(81)] }),
        json!({ "pinnedKeys": (0..65).map(|i| format!("k{i}")).collect::<Vec<_>>() }),
        json!({ "mutedKeys": "segmentSummaries" }),
        json!({ "mutedKeys": ["bad\nkey"] }),
        json!({ "mutedKeys": ["m".repeat(81)] }),
        json!({ "mutedKeys": (0..65).map(|i| format!("m{i}")).collect::<Vec<_>>() }),
        json!({ "offset": 0, "page": 1 }),
        json!({ "prepareId": 123 }),
        json!({ "draftId": 123 }),
        json!({ "task": 123 }),
        json!({ "task": "   " }),
        json!({ "task": "a".repeat(CONTEXT_PREPARE_MAX_TASK_CHARS + 1) }),
        json!({ "dimension": 123 }),
        json!({ "dimension": "  " }),
        json!({ "dimension": "d".repeat(CONTEXT_PREPARE_MAX_DIMENSION_CHARS + 1) }),
    ] {
        let err = build_context_prepare_write_params(&bad)
            .expect_err(&format!("expected invalid params for {bad}"));
        assert_eq!(err.code, INVALID_PARAMS, "bad={bad}");
    }

    assert_eq!(
        build_director_check_query(&json!({})).unwrap().op,
        "director-check"
    );
    assert!(build_director_check_query(&json!({ "extra": 1 })).is_err());
}

#[test]
fn w3b_workflow_foreshadowing_and_character_query_validation() {
    let wf = build_workflow_next_query(&json!({ "targetChapter": 2, "draftId": "d-1" })).unwrap();
    assert_eq!(wf.op, "workflow-next");
    assert_eq!(
        build_workflow_next_query(&json!({ "draftId": 99 }))
            .unwrap_err()
            .code,
        INVALID_PARAMS
    );

    let fs_q = build_foreshadowing_list_query(&json!({
        "status": "active",
        "character": "Hero",
        "currentChapter": 5,
        "includeDebt": true,
        "debtLevel": "critical",
        "offset": 0,
        "limit": 10
    }))
    .unwrap();
    assert_eq!(fs_q.op, "foreshadowing-list");
    assert_eq!(
        build_foreshadowing_list_query(&json!({ "character": 123 }))
            .unwrap_err()
            .code,
        INVALID_PARAMS
    );

    let ch_q = build_character_read_query(&json!({
        "name": "Alice",
        "query": "mage",
        "aliveOnly": true,
        "includeAura": true,
        "includeState": false,
        "includeRelationships": true,
        "offset": 1,
        "limit": 5
    }))
    .unwrap();
    assert_eq!(ch_q.op, "character-read");
    for bad in [
        json!({ "name": 123 }),
        json!({ "name": "a/b" }),
        json!({ "name": "a\\b" }),
        json!({ "name": "a..b" }),
        json!({ "query": 123 }),
    ] {
        assert_eq!(
            build_character_read_query(&bad).unwrap_err().code,
            INVALID_PARAMS,
            "bad={bad}"
        );
    }
}

#[test]
fn w3b_outline_read_and_style_exemplars_validation() {
    let out_file = build_outline_read_query(&json!({
        "filename": "vol1.md",
        "includeSummaryOnly": true,
        "offset": 0,
        "limit": 1000
    }))
    .unwrap();
    assert_eq!(out_file.op, "outline-read");

    let out_ch = build_outline_read_query(&json!({
        "chapterNumber": 3,
        "window": 1,
        "volume": 1,
        "offset": 0,
        "limit": 10
    }))
    .unwrap();
    assert_eq!(out_ch.op, "outline-read");

    for bad in [
        json!({ "filename": 123 }),
        json!({ "filename": "a.md", "chapterNumber": 1 }),
        json!({ "window": 1 }),
    ] {
        assert_eq!(
            build_outline_read_query(&bad).unwrap_err().code,
            INVALID_PARAMS,
            "bad={bad}"
        );
    }

    let style_ok = build_style_exemplars_query(&json!({
        "markTypes": ["style", "style", "pacing"],
        "category": "action",
        "chapterId": "ch-1",
        "topK": 5,
        "maxCharsPerItem": 200,
        "offset": 0,
        "limit": 10
    }))
    .unwrap();
    assert_eq!(
        style_ok.params.as_ref().unwrap()["markTypes"],
        json!(["style", "pacing"])
    );

    for bad in [
        json!({ "markTypes": "style" }),
        json!({ "markTypes": [] }),
        json!({ "markTypes": ["a", "b", "c", "d", "e", "f", "g"] }),
        json!({ "markTypes": [123] }),
        json!({ "markTypes": ["unknown"] }),
        json!({ "category": 123 }),
        json!({ "chapterId": 123 }),
    ] {
        assert_eq!(
            build_style_exemplars_query(&bad).unwrap_err().code,
            INVALID_PARAMS,
            "bad={bad}"
        );
    }
}

#[tokio::test]
async fn w3b_planning_read_tools_metadata_and_bridge_calls() {
    let ctx = pr_mock_bridge_ctx(|op, _payload| match op {
        "context-prepare-start" => Ok(json!({ "status": "done", "value": { "ok": true } })),
        _ => Ok(json!({ "ok": true })),
    });

    let tools: [&dyn McpTool; 6] = [
        &ContextPrepareWriteTool,
        &DirectorCheckTool,
        &WorkflowNextTool,
        &ForeshadowingListTool,
        &CharacterReadTool,
        &OutlineReadTool,
    ];
    for tool in tools {
        assert!(!tool.name().is_empty());
        assert!(!tool.description().is_empty());
        assert_eq!(tool.input_schema()["type"], "object");
        assert!(tool.call(&ctx, &json!({})).await.is_ok());
    }
    assert_eq!(StyleExemplarsTool.name(), "style.exemplars");
    assert!(!StyleExemplarsTool.description().is_empty());
    assert!(StyleExemplarsTool.call(&ctx, &json!({})).await.is_ok());
}

#[test]
fn w3c7_outline_read_and_style_exemplars_invalid_args() {
    for bad in [
        json!([]),
        json!({ "extra": 1 }),
        json!({ "includeSummaryOnly": "yes" }),
    ] {
        let err = build_outline_read_query(&bad).expect_err(&format!("expected error for {bad}"));
        assert_eq!(err.code, INVALID_PARAMS, "bad={bad}");
    }

    for bad in [json!("bad"), json!({ "extra": 1 })] {
        let err =
            build_style_exemplars_query(&bad).expect_err(&format!("expected error for {bad}"));
        assert_eq!(err.code, INVALID_PARAMS, "bad={bad}");
    }
}

#[test]
fn wave_a_context_prepare_write_as_of_chapter_validation() {
    let ok = build_context_prepare_write_params(&json!({
        "targetChapter": 5,
        "asOfChapter": 4,
        "retrievalMode": "local_only"
    }))
    .unwrap();
    assert_eq!(ok["targetChapter"], 5);
    assert_eq!(ok["asOfChapter"], 4);

    for bad in [
        json!({ "targetChapter": 5, "asOfChapter": 5 }),
        json!({ "targetChapter": 5, "asOfChapter": 6 }),
        json!({ "targetChapter": 5, "asOfChapter": -1 }),
    ] {
        let err = build_context_prepare_write_params(&bad)
            .expect_err(&format!("expected invalid params for {bad}"));
        assert_eq!(err.code, INVALID_PARAMS, "bad={bad}");
    }
}
