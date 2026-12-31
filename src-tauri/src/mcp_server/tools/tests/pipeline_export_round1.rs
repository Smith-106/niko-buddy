use crate::mcp_server::registry::McpTool;
use crate::mcp_server::tools::drafts::{
    build_draft_list_query, build_draft_read_query, build_gate_check_mechanical_query,
    build_rules_get_query,
};
use crate::mcp_server::tools::shared::JS_MAX_SAFE_INTEGER;
use crate::mcp_server::tools::*;
use serde_json::json;

// ── Zero-LLM 只读工具（draft.read / rules.get / gate.check + 旧名兼容别名）──

#[test]
fn four_zero_llm_tools_are_registered_read_only_and_not_privileged() {
    let r = build_registry();
    assert_eq!(r.names()[0], "app.info", "app.info 必须保持在索引 0");
    let privileged = r.privileged_tools();
    let list = r.list();
    let listed_names: Vec<&str> = list["tools"]
        .as_array()
        .expect("tools array")
        .iter()
        .filter_map(|t| t["name"].as_str())
        .collect();

    for name in ["draft.read", "rules.get", "gate.check"] {
        assert_eq!(
            r.required_scope(name),
            Some(crate::mcp_server::session::SessionScope::Read),
            "{name} 必须只需 Read scope"
        );
        assert!(
            !privileged.contains(&name),
            "{name} 不得进入 privileged 列表"
        );
        assert!(listed_names.contains(&name), "{name} 必须出现在 tools/list");
    }

    // 合并后的旧名不得出现在 tools/list，但 resolve_call 仍可平滑路由。
    for legacy in ["draft.list", "gate.check_mechanical"] {
        assert!(
            !listed_names.contains(&legacy),
            "已合并旧名 {legacy} 不得出现在 tools/list"
        );
        assert!(
            r.resolve_call(legacy, &json!({})).is_some(),
            "已合并旧名 {legacy} 必须保留兼容路由"
        );
    }
}

#[tokio::test]
async fn draft_list_accepts_only_empty_object_and_uses_no_params_envelope() {
    let query = build_draft_list_query(&json!({})).expect("empty object ok");
    assert_eq!(query.op, "draft-list");
    assert!(query.params.is_none());
    assert!(query.key.is_none());
    assert!(query.path.is_none());
    assert!(query.offset.is_none());
    assert!(query.limit.is_none());

    let ctx = ToolContext::for_test();
    let err_missing_app = DraftListTool
        .call(&ctx, &json!({}))
        .await
        .expect_err("无 AppHandle 应报内部错");
    assert_eq!(
        err_missing_app.code,
        crate::mcp_server::protocol::INTERNAL_ERROR
    );

    for bad in [
        json!(null),
        json!([]),
        json!("x"),
        json!({ "extra": 1 }),
        json!({ "extra": null }),
    ] {
        let err = DraftListTool
            .call(&ctx, &bad)
            .await
            .expect_err("非法参数必须在桥前拒绝");
        assert_eq!(
            err.code,
            crate::mcp_server::protocol::INVALID_PARAMS,
            "bad={bad}: {err:?}"
        );
    }
}

#[tokio::test]
async fn draft_read_validates_strictly_and_builds_locked_params_envelope() {
    let q_default =
        build_draft_read_query(&json!({ "draftId": "draft_01-abc" })).expect("valid default");
    assert_eq!(q_default.op, "draft-read");
    assert!(q_default.path.is_none());
    assert!(q_default.offset.is_none());
    assert!(q_default.limit.is_none());
    assert_eq!(
        q_default.params,
        Some(json!({ "draftId": "draft_01-abc", "offset": 0, "limit": 200 }))
    );

    let q_custom = build_draft_read_query(&json!({
        "draftId": "A".repeat(128),
        "offset": 15,
        "limit": 2000
    }))
    .expect("valid custom");
    assert_eq!(
        q_custom.params,
        Some(json!({ "draftId": "A".repeat(128), "offset": 15, "limit": 2000 }))
    );

    // 可选字段传 null 会归一化为默认值，必填 draftId 传 null 仍严格拒绝。
    let q_opt_null = build_draft_read_query(&json!({
        "draftId": "ok_1",
        "offset": null,
        "limit": null,
    }))
    .expect("optional nulls normalized");
    assert_eq!(
        q_opt_null.params,
        Some(json!({ "draftId": "ok_1", "offset": 0, "limit": 200 }))
    );

    let ctx = ToolContext::for_test();
    for bad in [
        json!(null),
        json!([]),
        json!({}),
        json!({ "draftId": "" }),
        json!({ "draftId": " " }),
        json!({ "draftId": "draft 1" }),
        json!({ "draftId": "../secret" }),
        json!({ "draftId": "草稿1" }),
        json!({ "draftId": "a".repeat(129) }),
        json!({ "draftId": 123 }),
        json!({ "draftId": null }),
        json!({ "draftId": "ok_1", "offset": -1 }),
        json!({ "draftId": "ok_1", "offset": "0" }),
        json!({ "draftId": "ok_1", "offset": 1.5 }),
        json!({ "draftId": "ok_1", "limit": 0 }),
        json!({ "draftId": "ok_1", "limit": 2001 }),
        json!({ "draftId": "ok_1", "limit": "200" }),
        json!({ "draftId": "ok_1", "unknown": true }),
        json!({ "draftId": "ok_1", "unknown": null }),
    ] {
        let err = DraftReadTool
            .call(&ctx, &bad)
            .await
            .expect_err("draft.read 非法参数必须拒绝");
        assert_eq!(
            err.code,
            crate::mcp_server::protocol::INVALID_PARAMS,
            "bad={bad}: {err:?}"
        );
    }
}

#[tokio::test]
async fn rules_get_defaults_dedups_and_enforces_whitelist() {
    let q_default = build_rules_get_query(&json!({})).expect("default sections");
    assert_eq!(q_default.op, "rules-get");
    assert_eq!(
        q_default.params,
        Some(json!({ "sections": ["writingStyle", "antiAi", "bookRules", "planning"] }))
    );

    // 可选字段 sections / compact 传 null 会归一化为缺省，不转发 compact 键。
    let q_opt_null =
        build_rules_get_query(&json!({ "sections": null, "compact": null })).expect("ok");
    assert_eq!(
        q_opt_null.params,
        Some(json!({ "sections": ["writingStyle", "antiAi", "bookRules", "planning"] }))
    );

    // 显式传入 compact 才转发给 StateQuery。
    let q_compact = build_rules_get_query(&json!({
        "sections": ["antiAi"],
        "compact": true,
    }))
    .expect("compact true ok");
    assert_eq!(
        q_compact.params,
        Some(json!({ "sections": ["antiAi"], "compact": true }))
    );

    let q_dedup = build_rules_get_query(&json!({
        "sections": ["planning", "antiAi", "planning", "writingStyle", "antiAi"]
    }))
    .expect("dedup preserving order");
    assert_eq!(
        q_dedup.params,
        Some(json!({ "sections": ["planning", "antiAi", "writingStyle"] }))
    );

    // 16 项重复项也合法（未超过 max len 16），去重后只留 1 项。
    let max_valid = vec!["bookRules"; 16];
    let q_max = build_rules_get_query(&json!({ "sections": max_valid })).expect("len 16 ok");
    assert_eq!(q_max.params, Some(json!({ "sections": ["bookRules"] })));

    let ctx = ToolContext::for_test();
    let too_many = vec!["bookRules"; 17];
    for bad in [
        json!(null),
        json!([]),
        json!({ "sections": "antiAi" }),
        json!({ "sections": [] }),
        json!({ "sections": ["unknownSection"] }),
        json!({ "sections": ["antiAi", 42] }),
        json!({ "sections": ["antiAi", null] }),
        json!({ "sections": too_many }),
        json!({ "compact": "true" }),
        json!({ "compact": 1 }),
        json!({ "extra": 1 }),
        json!({ "extra": null }),
    ] {
        let err = RulesGetTool
            .call(&ctx, &bad)
            .await
            .expect_err("rules.get 非法参数必须拒绝");
        assert_eq!(
            err.code,
            crate::mcp_server::protocol::INVALID_PARAMS,
            "bad={bad}: {err:?}"
        );
    }
}

#[tokio::test]
async fn gate_check_mechanical_enforces_1_of_3_exclusivity_and_bounds() {
    let q_draft = build_gate_check_mechanical_query(&json!({
        "draftId": "draft-1",
        "chapterNumber": 12
    }))
    .expect("draftId valid");
    assert_eq!(q_draft.op, "gate-check-mechanical");
    assert_eq!(
        q_draft.params,
        Some(json!({ "draftId": "draft-1", "chapterNumber": 12 }))
    );

    let q_chapter = build_gate_check_mechanical_query(&json!({
        "chapter": "chapter-003.md"
    }))
    .expect("chapter valid");
    assert_eq!(
        q_chapter.params,
        Some(json!({ "chapter": "chapter-003.md" }))
    );

    let q_text = build_gate_check_mechanical_query(&json!({
        "text": "正文段落，用于零 LLM 机械检查。"
    }))
    .expect("text valid");
    assert_eq!(
        q_text.params,
        Some(json!({ "text": "正文段落，用于零 LLM 机械检查。" }))
    );

    // 显式 detailLevel 才转发给 StateQuery；可选字段 null 会被剥离。
    let q_compact = build_gate_check_mechanical_query(&json!({
        "draftId": null,
        "text": "hello",
        "chapterNumber": null,
        "detailLevel": "compact"
    }))
    .expect("optional nulls normalized and detailLevel forwarded");
    assert_eq!(
        q_compact.params,
        Some(json!({ "text": "hello", "detailLevel": "compact" }))
    );

    let q_full = build_gate_check_mechanical_query(&json!({
        "text": "hello",
        "detailLevel": "full"
    }))
    .expect("detailLevel full ok");
    assert_eq!(
        q_full.params,
        Some(json!({ "text": "hello", "detailLevel": "full" }))
    );

    let q_detail_null = build_gate_check_mechanical_query(&json!({
        "text": "hello",
        "detailLevel": null
    }))
    .expect("detailLevel null normalized");
    assert_eq!(q_detail_null.params, Some(json!({ "text": "hello" })));

    // Issue #210-1: 允许仅传 chapterNumber 定位目标章，并统一 text / content 别名
    let q_ch_num = build_gate_check_mechanical_query(&json!({ "chapterNumber": 39 }))
        .expect("chapterNumber-only mechanical gate query");
    assert_eq!(
        q_ch_num.params,
        Some(json!({ "chapter": "39", "chapterNumber": 39 }))
    );
    let q_content = build_gate_check_mechanical_query(&json!({
        "content": "正文片段",
        "chapterNumber": 12
    }))
    .expect("content alias mechanical gate query");
    assert_eq!(
        q_content.params,
        Some(json!({ "text": "正文片段", "chapterNumber": 12 }))
    );

    let desc = GateCheckMechanicalTool.description();
    assert!(desc.contains("P0 Continuity") && desc.contains("chapterNumber"));

    let ctx = ToolContext::for_test();
    for bad in [
        json!(null),
        json!([]),
        // 0-of-3（含全部显式 null 归一化后归零）
        json!({}),
        json!({ "draftId": null, "chapter": null, "text": null }),
        // text 与 content 互斥
        json!({ "text": "a", "content": "b" }),
        // >1-of-3
        json!({ "draftId": "d1", "chapter": "1" }),
        json!({ "draftId": "d1", "text": "hello" }),
        json!({ "chapter": "1", "text": "hello" }),
        json!({ "draftId": "d1", "chapter": "1", "text": "hello" }),
        // unknown keys (even if null)
        json!({ "text": "hello", "extra": 1 }),
        json!({ "text": "hello", "extra": null }),
        // invalid detailLevel
        json!({ "text": "hello", "detailLevel": "verbose" }),
        json!({ "text": "hello", "detailLevel": "" }),
        json!({ "text": "hello", "detailLevel": true }),
        // invalid draftId
        json!({ "draftId": "" }),
        json!({ "draftId": "bad/id" }),
        json!({ "draftId": "a".repeat(129) }),
        // invalid chapter
        json!({ "chapter": "" }),
        json!({ "chapter": "   " }),
        json!({ "chapter": "a".repeat(257) }),
        json!({ "chapter": "ch\n1.md" }),
        json!({ "chapter": "ch\0.md" }),
        json!({ "chapter": "../secret.md" }),
        json!({ "chapter": "a/b.md" }),
        json!({ "chapter": r"a\b.md" }),
        // invalid text
        json!({ "text": "" }),
        json!({ "text": "   " }),
        json!({ "text": "字".repeat(100_001) }),
        json!({ "text": 42 }),
        // invalid chapterNumber
        json!({ "text": "ok", "chapterNumber": 0 }),
        json!({ "text": "ok", "chapterNumber": -1 }),
        json!({ "text": "ok", "chapterNumber": "1" }),
        json!({ "text": "ok", "chapterNumber": 1.5 }),
    ] {
        let err = GateCheckMechanicalTool
            .call(&ctx, &bad)
            .await
            .expect_err("gate.check_mechanical 非法参数必须拒绝");
        assert_eq!(
            err.code,
            crate::mcp_server::protocol::INVALID_PARAMS,
            "bad={bad}: {err:?}"
        );
    }
}

// ── Round 2 新增工具（context.prepare_write / director.check / outline.write）──

#[test]
fn round2_zero_llm_tools_have_expected_scopes_and_listing() {
    let r = build_registry();
    let privileged = r.privileged_tools();
    let write_like = crate::mcp_server::contains_write_like_tool(&r);
    let list = r.list();
    let listed_names: Vec<&str> = list["tools"]
        .as_array()
        .expect("tools array")
        .iter()
        .filter_map(|t| t["name"].as_str())
        .collect();

    for read_tool in ["context.prepare_write", "workflow.next"] {
        assert_eq!(
            r.required_scope(read_tool),
            Some(crate::mcp_server::session::SessionScope::Read),
            "{read_tool} 必须只需 Read scope"
        );
        assert!(
            !privileged.contains(&read_tool),
            "{read_tool} 不得进入 privileged 列表"
        );
        assert!(listed_names.contains(&read_tool));
    }

    assert_eq!(
        r.required_scope("outline.write"),
        Some(crate::mcp_server::session::SessionScope::Project),
        "outline.write 必须要求 Project scope"
    );
    assert!(privileged.contains(&"outline.write"));
    assert!(write_like.contains(&"outline.write"));
    assert!(listed_names.contains(&"outline.write"));
    // 安全红线：draft.accept 必须严格要求 SessionScope::Full，绝不对默认/Project 放开
    assert_eq!(
        r.required_scope("draft.accept"),
        Some(crate::mcp_server::session::SessionScope::Full)
    );
    assert!(listed_names.contains(&"draft.accept"));

    // context.prepare_write 的 dimension 不得在 Rust 侧锁死 enum（TS 侧按 SIX_REVIEW_DIMENSION_ORDER 校验），
    // 但 description 与 dimension.description 必须明确列出全部六个键。
    let schema = ContextPrepareWriteTool.input_schema();
    assert_eq!(schema["additionalProperties"], json!(false));
    assert_eq!(schema["properties"]["dimension"]["type"], json!("string"));
    assert!(schema["properties"]["dimension"].get("enum").is_none());
    let prep_desc = ContextPrepareWriteTool.description();
    let dim_desc = schema["properties"]["dimension"]["description"]
        .as_str()
        .expect("dimension description");
    for key in [
        "thrill",
        "consistency",
        "pacing",
        "character",
        "continuity",
        "pull",
    ] {
        assert!(
            prep_desc.contains(key),
            "description 应含 {key}: {prep_desc}"
        );
        assert!(
            dim_desc.contains(key),
            "dimension.description 应含 {key}: {dim_desc}"
        );
    }
    assert_eq!(
        schema["properties"]["targetChapter"]["maximum"],
        json!(JS_MAX_SAFE_INTEGER)
    );
    assert_eq!(
        schema["properties"]["offset"]["maximum"],
        json!(JS_MAX_SAFE_INTEGER)
    );
    assert!(schema["properties"]["includePlanningView"]["description"]
        .as_str()
        .unwrap()
        .contains("default true"));
}
