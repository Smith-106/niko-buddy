// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use std::sync::Arc;

use super::*;
use crate::mcp_server::protocol::INVALID_PARAMS;
use crate::mcp_server::registry::McpTool;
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
async fn w3c5_chapter_read_and_context_inspect_cover_remaining_validation_and_happy_path() {
    let ctx = ctx_with_bridge(|payload| {
        assert_eq!(payload["op"], "chapter-read");
        assert_eq!(payload["path"], "1");
        assert_eq!(payload["offset"], 0);
        assert_eq!(payload["limit"], 50);
        BridgeOutcome {
            ok: true,
            value: Some(json!({ "text": "hello", "truncated": false })),
            error: None,
        }
    });

    // L108: whitespace-only chapter rejected
    let empty_err = ChapterReadTool
        .call(&ctx, &json!({ "chapter": "   " }))
        .await
        .expect_err("blank chapter must fail");
    assert_eq!(empty_err.code, INVALID_PARAMS);

    // L114-117: valid chapter.read dispatches through bridge_query
    let read_res = ChapterReadTool
        .call(&ctx, &json!({ "chapter": "1", "offset": 0, "limit": 50 }))
        .await
        .expect("chapter.read ok");
    assert_eq!(read_res["text"], "hello");

    // L230: invalid/blank task rejected
    let task_err = ContextInspectTool
        .call(&ctx, &json!({ "chapter": "1", "task": "   " }))
        .await
        .expect_err("blank task must fail");
    assert_eq!(task_err.code, INVALID_PARAMS);

    // L241: invalid dimension rejected
    let dim_err = ContextInspectTool
        .call(&ctx, &json!({ "chapter": "1", "dimension": 123 }))
        .await
        .expect_err("non-string dimension must fail");
    assert_eq!(dim_err.code, INVALID_PARAMS);
}
