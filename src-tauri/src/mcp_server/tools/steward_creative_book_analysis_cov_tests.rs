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
fn creative_book_analysis_tools_metadata_and_schemas() {
    let cases: [(&dyn McpTool, &str, SessionScope, bool); 4] = [
        (
            &CreativeReadBookAnalysisChaptersTool,
            "creative.read_book_analysis_chapters",
            SessionScope::Read,
            false,
        ),
        (
            &CreativeCompareBookAnalysesTool,
            "creative.compare_book_analyses",
            SessionScope::Read,
            false,
        ),
        (
            &CreativeImportBookAnalysisArtifactsTool,
            "creative.import_book_analysis_artifacts",
            SessionScope::Project,
            true,
        ),
        (
            &CreativeUpsertWritingStylePresetTool,
            "creative.upsert_writing_style_preset",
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
            .expect("properties must be object");
        assert!(!props.is_empty());
        if expect_lease {
            assert!(props.contains_key("leaseHolder"));
            assert!(props.contains_key("leaseEtag"));
        }
    }
}

#[test]
fn validate_safe_book_id_covers_all_rejection_and_trim_paths() {
    assert_eq!(
        validate_safe_book_id("  book_01-demo  ", "t", "bookId").unwrap(),
        "book_01-demo"
    );

    let too_long = "b".repeat(121);
    for bad in [
        "",
        "   ",
        too_long.as_str(),
        ".",
        "..",
        "a/b",
        "a\\b",
        "foo..bar",
        "a\0b",
    ] {
        let err =
            validate_safe_book_id(bad, "t", "bookId").expect_err("unsafe bookId must be rejected");
        assert_eq!(err.code, INVALID_PARAMS, "bad={bad:?}");
    }
}

#[tokio::test]
async fn read_book_analysis_chapters_happy_invalid_and_bridge_error() {
    let (ctx, recorded) = mock_bridge_ctx_ok(SessionScope::Read);

    let res_min = CreativeReadBookAnalysisChaptersTool
        .call(&ctx, &json!({ "bookId": "book-1" }))
        .await
        .expect("minimal args must succeed");
    assert_eq!(res_min["op"], json!("steward-creative-read"));

    let res_full = CreativeReadBookAnalysisChaptersTool
        .call(
            &ctx,
            &json!({
                "bookId": "  book-2  ",
                "startChapter": 2,
                "endChapter": 5,
                "includeMetrics": true,
                "maxCharsPerChapter": 4000
            }),
        )
        .await
        .expect("full args must succeed");
    assert_eq!(res_full["ok"], json!(true));

    {
        let calls = recorded.lock().unwrap();
        assert_eq!(calls.len(), 2);
        assert_eq!(calls[0].0, "steward-creative-read");
        assert_eq!(calls[0].1["action"], json!("read_book_analysis_chapters"));
        assert_eq!(calls[0].1["bookId"], json!("book-1"));
        assert!(calls[0].1.get("startChapter").is_none());

        assert_eq!(calls[1].1["bookId"], json!("book-2"));
        assert_eq!(calls[1].1["startChapter"], json!(2));
        assert_eq!(calls[1].1["endChapter"], json!(5));
        assert_eq!(calls[1].1["includeMetrics"], json!(true));
        assert_eq!(calls[1].1["maxCharsPerChapter"], json!(4000));
    }

    for bad in [
        json!("not-object"),
        json!({ "bookId": "book-1", "extra": 1 }),
        json!({}),
        json!({ "bookId": Value::Null }),
        json!({ "bookId": 123 }),
        json!({ "bookId": "   " }),
        json!({ "bookId": "dir/book" }),
        json!({ "bookId": "dir\\book" }),
        json!({ "bookId": "book-1", "startChapter": 0 }),
        json!({ "bookId": "book-1", "endChapter": 0 }),
        json!({ "bookId": "book-1", "startChapter": 6, "endChapter": 3 }),
        json!({ "bookId": "book-1", "includeMetrics": "yes" }),
        json!({ "bookId": "book-1", "maxCharsPerChapter": 199 }),
        json!({ "bookId": "book-1", "maxCharsPerChapter": 24_001 }),
    ] {
        let err = CreativeReadBookAnalysisChaptersTool
            .call(&ctx, &bad)
            .await
            .expect_err("invalid read_book_analysis_chapters args must fail");
        assert_eq!(err.code, INVALID_PARAMS, "bad={bad}");
    }

    let err_ctx = mock_bridge_ctx_err(SessionScope::Read, "read book chapters failed");
    let err = CreativeReadBookAnalysisChaptersTool
        .call(&err_ctx, &json!({ "bookId": "book-1" }))
        .await
        .expect_err("bridge failure must propagate");
    assert_eq!(err.code, INTERNAL_ERROR);
    assert!(err.message.contains("read book chapters failed"));
}

#[tokio::test]
async fn compare_book_analyses_happy_invalid_and_bridge_error() {
    let (ctx, recorded) = mock_bridge_ctx_ok(SessionScope::Read);

    CreativeCompareBookAnalysesTool
        .call(&ctx, &json!({ "bookIds": ["b1", "b2"] }))
        .await
        .expect("minimal compare args must succeed");

    CreativeCompareBookAnalysesTool
        .call(
            &ctx,
            &json!({
                "bookIds": [" b1 ", "b2", "b3"],
                "includeFusedPreset": true,
                "trackLabel": "都市异能"
            }),
        )
        .await
        .expect("full compare args must succeed");

    {
        let calls = recorded.lock().unwrap();
        assert_eq!(calls.len(), 2);
        assert_eq!(calls[0].0, "steward-creative-read");
        assert_eq!(calls[0].1["action"], json!("compare_book_analyses"));
        assert_eq!(calls[0].1["bookIds"], json!(["b1", "b2"]));
        assert!(calls[0].1.get("includeFusedPreset").is_none());

        assert_eq!(calls[1].1["bookIds"], json!(["b1", "b2", "b3"]));
        assert_eq!(calls[1].1["includeFusedPreset"], json!(true));
        assert_eq!(calls[1].1["trackLabel"], json!("都市异能"));
    }

    let eleven_books: Vec<Value> = (0..11).map(|i| json!(format!("b-{i}"))).collect();
    let overlong_label = "x".repeat(121);
    for bad in [
        json!("not-object"),
        json!({ "bookIds": ["b1", "b2"], "extra": 1 }),
        json!({}),
        json!({ "bookIds": Value::Null }),
        json!({ "bookIds": "b1" }),
        json!({ "bookIds": [] }),
        json!({ "bookIds": ["b1"] }),
        json!({ "bookIds": ["b1", "b1"] }),
        json!({ "bookIds": eleven_books }),
        json!({ "bookIds": ["b1", 2] }),
        json!({ "bookIds": ["b1", "../escape"] }),
        json!({ "bookIds": ["b1", "a\\b"] }),
        json!({ "bookIds": ["b1", "b2"], "includeFusedPreset": "yes" }),
        json!({ "bookIds": ["b1", "b2"], "trackLabel": 123 }),
        json!({ "bookIds": ["b1", "b2"], "trackLabel": "   " }),
        json!({ "bookIds": ["b1", "b2"], "trackLabel": overlong_label }),
    ] {
        let err = CreativeCompareBookAnalysesTool
            .call(&ctx, &bad)
            .await
            .expect_err("invalid compare_book_analyses args must fail");
        assert_eq!(err.code, INVALID_PARAMS, "bad={bad}");
    }

    let err_ctx = mock_bridge_ctx_err(SessionScope::Read, "compare books failed");
    let err = CreativeCompareBookAnalysesTool
        .call(&err_ctx, &json!({ "bookIds": ["b1", "b2"] }))
        .await
        .expect_err("bridge failure must propagate");
    assert_eq!(err.code, INTERNAL_ERROR);
    assert!(err.message.contains("compare books failed"));
}

#[tokio::test]
async fn import_book_analysis_artifacts_happy_invalid_and_bridge_error() {
    let (ctx, recorded) = mock_bridge_ctx_ok(SessionScope::Project);

    for payload in [
        json!({ "bookId": "book-a", "styleProfile": { "pace": "fast" } }),
        json!({ "bookId": "book-b", "structureProfile": { "acts": 3 } }),
        json!({ "bookId": "book-c", "characters": [{ "name": "林舟" }] }),
        json!({
            "bookId": "  book-d  ",
            "bookTitle": "样书名称",
            "styleProfile": { "pace": "tight" },
            "structureProfile": { "acts": 4 },
            "characters": [{ "name": "沈青" }],
            "leaseHolder": "agent-imp",
            "leaseEtag": "etag-imp-1"
        }),
    ] {
        let res = CreativeImportBookAnalysisArtifactsTool
            .call(&ctx, &payload)
            .await
            .expect("valid import args must succeed");
        assert_eq!(res["op"], json!("steward-creative-write"));
    }

    {
        let calls = recorded.lock().unwrap();
        assert_eq!(calls.len(), 4);
        assert_eq!(calls[3].0, "steward-creative-write");
        assert_eq!(
            calls[3].1["action"],
            json!("import_book_analysis_artifacts")
        );
        assert_eq!(calls[3].1["bookId"], json!("book-d"));
        assert_eq!(calls[3].1["bookTitle"], json!("样书名称"));
        assert_eq!(calls[3].1["leaseHolder"], json!("agent-imp"));
        assert_eq!(calls[3].1["leaseEtag"], json!("etag-imp-1"));
    }

    let too_many_chars: Vec<Value> = (0..51)
        .map(|i| json!({ "name": format!("c-{i}") }))
        .collect();
    for bad in [
        json!("not-object"),
        json!({ "bookId": "b1", "styleProfile": {}, "extra": 1 }),
        json!({ "styleProfile": {} }),
        json!({ "bookId": Value::Null, "styleProfile": {} }),
        json!({ "bookId": "a/b", "styleProfile": {} }),
        json!({ "bookId": "b1", "bookTitle": 123, "styleProfile": {} }),
        json!({ "bookId": "b1", "bookTitle": "   ", "styleProfile": {} }),
        json!({ "bookId": "b1", "styleProfile": "not-obj" }),
        json!({ "bookId": "b1", "structureProfile": [1] }),
        json!({ "bookId": "b1", "characters": { "name": "x" } }),
        json!({ "bookId": "b1", "characters": too_many_chars }),
        json!({ "bookId": "b1", "characters": [] }),
        json!({ "bookId": "b1" }),
    ] {
        let err = CreativeImportBookAnalysisArtifactsTool
            .call(&ctx, &bad)
            .await
            .expect_err("invalid import args must fail");
        assert_eq!(err.code, INVALID_PARAMS, "bad={bad}");
    }

    let err_ctx = mock_bridge_ctx_err(SessionScope::Project, "import artifacts failed");
    let err = CreativeImportBookAnalysisArtifactsTool
        .call(
            &err_ctx,
            &json!({ "bookId": "b1", "styleProfile": { "a": 1 } }),
        )
        .await
        .expect_err("bridge failure must propagate");
    assert_eq!(err.code, INTERNAL_ERROR);
    assert!(err.message.contains("import artifacts failed"));
}

#[tokio::test]
async fn upsert_writing_style_preset_happy_invalid_and_bridge_error() {
    let (ctx, recorded) = mock_bridge_ctx_ok(SessionScope::Project);

    CreativeUpsertWritingStylePresetTool
        .call(
            &ctx,
            &json!({
                "name": "冷峻推理",
                "profile": { "tone": "noir" }
            }),
        )
        .await
        .expect("minimal style preset must succeed");

    CreativeUpsertWritingStylePresetTool
        .call(
            &ctx,
            &json!({
                "name": "  古风权谋  ",
                "sourceBook": "参考样书",
                "profile": { "dimensions24": { "rhythm": 8 } },
                "enable": true,
                "leaseHolder": "agent-style",
                "leaseEtag": "etag-style-1"
            }),
        )
        .await
        .expect("full style preset must succeed");

    {
        let calls = recorded.lock().unwrap();
        assert_eq!(calls.len(), 2);
        assert_eq!(calls[0].0, "steward-creative-write");
        assert_eq!(calls[0].1["action"], json!("upsert_writing_style_preset"));
        assert!(calls[0].1.get("sourceBook").is_none());
        assert!(calls[0].1.get("enable").is_none());

        assert_eq!(calls[1].1["name"], json!("古风权谋"));
        assert_eq!(calls[1].1["sourceBook"], json!("参考样书"));
        assert_eq!(calls[1].1["enable"], json!(true));
        assert_eq!(calls[1].1["leaseHolder"], json!("agent-style"));
        assert_eq!(calls[1].1["leaseEtag"], json!("etag-style-1"));
    }

    for bad in [
        json!("not-object"),
        json!({ "name": "x", "profile": {}, "extra": 1 }),
        json!({ "profile": {} }),
        json!({ "name": Value::Null, "profile": {} }),
        json!({ "name": 123, "profile": {} }),
        json!({ "name": "   ", "profile": {} }),
        json!({ "name": "x" }),
        json!({ "name": "x", "profile": Value::Null }),
        json!({ "name": "x", "profile": "not-obj" }),
        json!({ "name": "x", "profile": [1] }),
        json!({ "name": "x", "profile": {}, "sourceBook": 123 }),
        json!({ "name": "x", "profile": {}, "sourceBook": "   " }),
        json!({ "name": "x", "profile": {}, "enable": "true" }),
    ] {
        let err = CreativeUpsertWritingStylePresetTool
            .call(&ctx, &bad)
            .await
            .expect_err("invalid style preset args must fail");
        assert_eq!(err.code, INVALID_PARAMS, "bad={bad}");
    }

    let err_ctx = mock_bridge_ctx_err(SessionScope::Project, "upsert style preset failed");
    let err = CreativeUpsertWritingStylePresetTool
        .call(&err_ctx, &json!({ "name": "预设", "profile": {} }))
        .await
        .expect_err("bridge failure must propagate");
    assert_eq!(err.code, INTERNAL_ERROR);
    assert!(err.message.contains("upsert style preset failed"));
}
