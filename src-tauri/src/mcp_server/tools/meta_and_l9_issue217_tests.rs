// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Niko Buddy Contributors

use super::*;
use crate::mcp_server::protocol::{INTERNAL_ERROR, INVALID_PARAMS};

#[tokio::test]
async fn prepare_chapter_bundle_schema_and_whitelist_allow_prepare_id_page_offset() {
    let schema = WorkflowPrepareChapterBundleTool.input_schema();
    let props = schema["properties"].as_object().expect("properties");
    for key in ["prepareId", "page", "offset"] {
        assert!(
            props.contains_key(key),
            "workflow.prepare_chapter_bundle schema missing {key}"
        );
    }
    assert_eq!(schema["additionalProperties"], json!(false));

    let ctx = ToolContext::for_test();
    // 合法分页参数应通过校验进入 bridge_query（无 AppHandle 返回 INTERNAL_ERROR）
    let ok_page_err = WorkflowPrepareChapterBundleTool
        .call(
            &ctx,
            &json!({ "prepareId": "prep_abc123", "page": 2, "limit": 16000 }),
        )
        .await
        .expect_err("no AppHandle => INTERNAL_ERROR after passing validation");
    assert_eq!(ok_page_err.code, INTERNAL_ERROR);

    let ok_offset_err = WorkflowPrepareChapterBundleTool
        .call(
            &ctx,
            &json!({ "prepareId": "prep_abc123", "offset": 16000, "limit": 16000 }),
        )
        .await
        .expect_err("no AppHandle => INTERNAL_ERROR after passing validation");
    assert_eq!(ok_offset_err.code, INTERNAL_ERROR);

    // page 与 offset 互斥，非法 prepareId、越界页码与未知字段均应被 INVALID_PARAMS 拒绝
    for bad in [
        json!({ "prepareId": "prep_abc", "page": 1, "offset": 0 }),
        json!({ "prepareId": "../bad" }),
        json!({ "page": 0 }),
        json!({ "offset": -1 }),
        json!({ "unknownField": true }),
    ] {
        let err = WorkflowPrepareChapterBundleTool
            .call(&ctx, &bad)
            .await
            .expect_err("invalid args must fail");
        assert_eq!(err.code, INVALID_PARAMS, "bad={bad}: {err:?}");
    }
}
