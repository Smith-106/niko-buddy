// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use super::*;
use crate::mcp_server::protocol::{INTERNAL_ERROR, INVALID_PARAMS};
use crate::mcp_server::registry::McpTool;

#[test]
fn w3b_canon_query_filter_and_metadata() {
    assert_eq!(CanonQueryTool.name(), "canon.query");
    assert!(!CanonQueryTool.description().is_empty());
    assert_eq!(CanonQueryTool.input_schema()["type"], "object");

    assert!(parse_canon_query_filter(&json!({})).is_ok());
    assert!(parse_canon_query_filter(&json!({ "filter": null })).is_ok());
    assert!(parse_canon_query_filter(&json!({
        "filter": { "knownBy": "hero", "validAtChapter": 3, "limit": 10, "offset": 0 }
    }))
    .is_ok());

    let err =
        parse_canon_query_filter(&json!({ "filter": { "valid_at_chapter": "not-a-number" } }))
            .expect_err("invalid filter field type must fail");
    assert_eq!(err.code, INVALID_PARAMS);
    assert!(
        err.message.contains("`filter` is invalid"),
        "{}",
        err.message
    );

    let err_type = parse_canon_query_filter(&json!({ "filter": "not-an-object" }))
        .expect_err("non-object filter must fail");
    assert_eq!(err_type.code, INVALID_PARAMS);
}

#[test]
fn w3b_canon_facts_known_by_args_validation() {
    assert_eq!(CanonFactsKnownByTool.name(), "canon.facts_known_by");
    assert!(!CanonFactsKnownByTool.description().is_empty());
    assert_eq!(CanonFactsKnownByTool.input_schema()["type"], "object");

    let parsed = parse_canon_facts_known_by_args(&json!({ "pov": "  Alice  " })).unwrap();
    assert_eq!(
        parsed,
        ParsedCanonFactsKnownByArgs {
            pov: "Alice".to_string(),
            at_chapter: None,
            include_invalidated: None,
            offset: None,
            limit: Some(CANON_READ_DEFAULT_LIMIT),
        }
    );

    let full = parse_canon_facts_known_by_args(&json!({
        "pov": "Bob",
        "atChapter": 5,
        "includeInvalidated": true,
        "offset": 2,
        "limit": 20
    }))
    .unwrap();
    assert_eq!(full.at_chapter, Some(5));
    assert_eq!(full.include_invalidated, Some(true));
    assert_eq!(full.offset, Some(2));
    assert_eq!(full.limit, Some(20));

    for bad in [
        json!({}),
        json!({ "pov": null }),
        json!({ "pov": 123 }),
        json!({ "pov": "   " }),
        json!({ "pov": "bad\nline" }),
        json!({ "pov": "Alice", "atChapter": 0 }),
        json!({ "pov": "Alice", "includeInvalidated": "yes" }),
        json!({ "pov": "Alice", "offset": -1 }),
        json!({ "pov": "Alice", "limit": 0 }),
        json!({ "pov": "Alice", "extra": 1 }),
    ] {
        let err = parse_canon_facts_known_by_args(&bad)
            .expect_err(&format!("expected invalid params for {bad}"));
        assert_eq!(err.code, INVALID_PARAMS, "bad={bad}");
    }
}

#[test]
fn w3b_canon_episodes_args_validation() {
    assert_eq!(CanonEpisodesTool.name(), "canon.episodes");
    assert!(!CanonEpisodesTool.description().is_empty());
    assert_eq!(CanonEpisodesTool.input_schema()["type"], "object");

    let parsed = parse_canon_episodes_args(&json!({ "chapterNumber": 1 })).unwrap();
    assert_eq!(
        parsed,
        ParsedCanonEpisodesArgs {
            chapter_number: 1,
            offset: None,
            limit: Some(CANON_READ_DEFAULT_LIMIT),
        }
    );

    let full = parse_canon_episodes_args(&json!({ "chapterNumber": 7, "offset": 3, "limit": 15 }))
        .unwrap();
    assert_eq!(full.chapter_number, 7);
    assert_eq!(full.offset, Some(3));
    assert_eq!(full.limit, Some(15));

    for bad in [
        json!({}),
        json!({ "chapterNumber": null }),
        json!({ "chapterNumber": 0 }),
        json!({ "chapterNumber": "1" }),
        json!({ "chapterNumber": CANON_READ_MAX_CHAPTER + 1 }),
        json!({ "chapterNumber": 1, "offset": "bad" }),
        json!({ "chapterNumber": 1, "limit": 9999 }),
        json!({ "chapterNumber": 1, "extra": 1 }),
    ] {
        let err = parse_canon_episodes_args(&bad)
            .expect_err(&format!("expected invalid params for {bad}"));
        assert_eq!(err.code, INVALID_PARAMS, "bad={bad}");
    }
}

#[tokio::test]
async fn w3b_canon_tools_call_rejects_invalid_and_missing_app() {
    let ctx = ToolContext::for_test();

    // Missing AppHandle returns INTERNAL_ERROR for all three tools
    assert_eq!(
        CanonQueryTool
            .call(&ctx, &json!({}))
            .await
            .unwrap_err()
            .code,
        INTERNAL_ERROR
    );
    assert_eq!(
        CanonFactsKnownByTool
            .call(&ctx, &json!({ "pov": "Alice" }))
            .await
            .unwrap_err()
            .code,
        INTERNAL_ERROR
    );
    assert_eq!(
        CanonEpisodesTool
            .call(&ctx, &json!({ "chapterNumber": 1 }))
            .await
            .unwrap_err()
            .code,
        INTERNAL_ERROR
    );

    // Invalid params fail before hitting app()
    assert_eq!(
        CanonQueryTool
            .call(&ctx, &json!({ "filter": 42 }))
            .await
            .unwrap_err()
            .code,
        INVALID_PARAMS
    );
    assert_eq!(
        CanonFactsKnownByTool
            .call(&ctx, &json!({ "pov": 42 }))
            .await
            .unwrap_err()
            .code,
        INVALID_PARAMS
    );
    assert_eq!(
        CanonEpisodesTool
            .call(&ctx, &json!({ "chapterNumber": 0 }))
            .await
            .unwrap_err()
            .code,
        INVALID_PARAMS
    );
}
