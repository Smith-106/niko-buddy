use crate::mcp_server::registry::{McpTool, ToolError};
use crate::mcp_server::tools::canon::parse_canon_query_filter;
use crate::mcp_server::tools::pipeline_write::{
    build_draft_patch_query, build_draft_record_review_bridge_query,
    build_draft_record_review_query,
};
use crate::mcp_server::tools::planning_read::{
    build_character_read_query, build_context_prepare_write_params, build_director_check_query,
    build_foreshadowing_list_query, build_workflow_next_query,
};
use crate::mcp_server::tools::shared::{
    run_async_bridge_job, ATOMIC_READ_MAX_CHAPTER, ATOMIC_READ_MAX_OFFSET, JS_MAX_SAFE_INTEGER,
};
use crate::mcp_server::tools::world_mutations_outline::build_outline_write_query;
use crate::mcp_server::tools::*;
use serde_json::{json, Value};

#[tokio::test]
async fn context_prepare_write_validates_defaults_bounds_and_polls_async_job() {
    // 默认不注入 allowRetrievalNetwork / retrievalMode（仅显式提供时转发）。
    let defaults = build_context_prepare_write_params(&json!({})).expect("empty object ok");
    assert_eq!(
        defaults,
        json!({
            "offset": 0,
            "limit": 16_000,
        })
    );
    assert!(defaults.get("allowRetrievalNetwork").is_none());
    assert!(defaults.get("retrievalMode").is_none());

    // 可选字段显式 null 会被归一化剥离。
    let null_opts = build_context_prepare_write_params(&json!({
        "targetChapter": null,
        "allowRetrievalNetwork": null,
        "retrievalMode": null,
        "dimension": null,
    }))
    .expect("optional nulls normalized");
    assert_eq!(null_opts, json!({ "offset": 0, "limit": 16_000 }));

    // retrievalMode 单独传入不注入 allowRetrievalNetwork；兼容组合放行。
    let local_only = build_context_prepare_write_params(&json!({
        "retrievalMode": "local_only",
    }))
    .expect("local_only ok");
    assert_eq!(local_only["retrievalMode"], json!("local_only"));
    assert!(local_only.get("allowRetrievalNetwork").is_none());

    let local_compat = build_context_prepare_write_params(&json!({
        "retrievalMode": "local_only",
        "allowRetrievalNetwork": false,
    }))
    .expect("local_only + false ok");
    assert_eq!(local_compat["retrievalMode"], json!("local_only"));
    assert_eq!(local_compat["allowRetrievalNetwork"], json!(false));

    let net_compat = build_context_prepare_write_params(&json!({
        "retrievalMode": "configured_network",
        "allowRetrievalNetwork": true,
    }))
    .expect("configured_network + true ok");
    assert_eq!(net_compat["retrievalMode"], json!("configured_network"));
    assert_eq!(net_compat["allowRetrievalNetwork"], json!(true));

    let full = build_context_prepare_write_params(&json!({
        "targetChapter": 12,
        "draftId": "draft_12-rev1",
        "task": "推进主线冲突",
        "includePack": true,
        "includeDraft": true,
        "includePlanningView": true,
        "dimension": "consistency",
        "allowRetrievalNetwork": true,
        "retrievalMode": "configured_network",
        "offset": 100,
        "limit": 50_000,
    }))
    .expect("full params ok");
    assert_eq!(full["targetChapter"], json!(12));
    assert_eq!(full["draftId"], json!("draft_12-rev1"));
    assert_eq!(full["task"], json!("推进主线冲突"));
    assert_eq!(full["includePack"], json!(true));
    assert_eq!(full["includeDraft"], json!(true));
    assert_eq!(full["includePlanningView"], json!(true));
    assert_eq!(full["dimension"], json!("consistency"));
    assert_eq!(full["allowRetrievalNetwork"], json!(true));
    assert_eq!(full["retrievalMode"], json!("configured_network"));
    assert_eq!(full["offset"], json!(100));
    assert_eq!(full["limit"], json!(50_000));

    // JS MAX_SAFE_INTEGER 边界放行，+1 必须拒绝。
    let safe_max = build_context_prepare_write_params(&json!({
        "targetChapter": JS_MAX_SAFE_INTEGER,
        "offset": JS_MAX_SAFE_INTEGER,
    }))
    .expect("MAX_SAFE_INTEGER ok");
    assert_eq!(safe_max["targetChapter"], json!(JS_MAX_SAFE_INTEGER));
    assert_eq!(safe_max["offset"], json!(JS_MAX_SAFE_INTEGER));

    let ctx = ToolContext::for_test();
    for bad in [
        json!(null),
        json!([]),
        json!({ "extra": 1 }),
        json!({ "extra": null }),
        json!({ "targetChapter": 0 }),
        json!({ "targetChapter": -1 }),
        json!({ "targetChapter": JS_MAX_SAFE_INTEGER + 1 }),
        json!({ "targetChapter": "1" }),
        json!({ "draftId": "" }),
        json!({ "draftId": "../bad" }),
        json!({ "draftId": "a".repeat(129) }),
        json!({ "draftId": 123 }),
        json!({ "task": "" }),
        json!({ "task": "   " }),
        json!({ "task": "字".repeat(4001) }),
        json!({ "task": 99 }),
        json!({ "includePack": "true" }),
        json!({ "includeDraft": 1 }),
        json!({ "includePlanningView": "yes" }),
        json!({ "allowRetrievalNetwork": "false" }),
        json!({ "retrievalMode": "auto" }),
        json!({ "retrievalMode": "" }),
        json!({ "retrievalMode": 1 }),
        // retrievalMode 与 allowRetrievalNetwork 语义冲突必须 fail-closed 拒收
        json!({ "retrievalMode": "local_only", "allowRetrievalNetwork": true }),
        json!({ "retrievalMode": "configured_network", "allowRetrievalNetwork": false }),
        json!({ "dimension": "" }),
        json!({ "dimension": "   " }),
        json!({ "dimension": "d".repeat(65) }),
        json!({ "dimension": 7 }),
        json!({ "offset": -1 }),
        json!({ "offset": JS_MAX_SAFE_INTEGER + 1 }),
        json!({ "offset": "0" }),
        json!({ "limit": 0 }),
        json!({ "limit": 50_001 }),
        json!({ "limit": "16000" }),
    ] {
        let err = ContextPrepareWriteTool
            .call(&ctx, &bad)
            .await
            .expect_err("context.prepare_write 非法参数必须拒绝");
        assert_eq!(
            err.code,
            crate::mcp_server::protocol::INVALID_PARAMS,
            "bad={bad}: {err:?}"
        );
    }

    // 共享 run_async_bridge_job：context-prepare-start -> running -> context-prepare-poll -> done
    let polls = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let polls_ref = polls.clone();
    let ok = run_async_bridge_job(
        "context.prepare_write",
        "context-prepare-start",
        "context-prepare-poll",
        defaults,
        std::time::Duration::from_millis(1),
        std::time::Duration::from_secs(2),
        move |q| {
            let p = polls_ref.clone();
            async move {
                match q.op.as_str() {
                    "context-prepare-start" => {
                        Ok(json!({ "status": "running", "jobId": "prep-1" }))
                    }
                    "context-prepare-poll" => {
                        let n = p.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                        if n == 0 {
                            Ok(json!({ "status": "running", "jobId": "prep-1" }))
                        } else {
                            Ok(json!({
                                "status": "done",
                                "jobId": "prep-1",
                                "value": { "ready": true, "packBuilt": false }
                            }))
                        }
                    }
                    other => Err(ToolError::internal(format!("unexpected op {other}"))),
                }
            }
        },
    )
    .await
    .expect("prepare job should complete");
    assert_eq!(ok["ready"], json!(true));
    assert_eq!(polls.load(std::sync::atomic::Ordering::SeqCst), 2);
}

#[tokio::test]
async fn director_check_accepts_only_empty_object() {
    let q = build_director_check_query(&json!({})).expect("empty object ok");
    assert_eq!(q.op, "director-check");
    assert!(q.params.is_none());

    let ctx = ToolContext::for_test();
    let missing_app = DirectorCheckTool
        .call(&ctx, &json!({}))
        .await
        .expect_err("无 AppHandle 应报内部错");
    assert_eq!(
        missing_app.code,
        crate::mcp_server::protocol::INTERNAL_ERROR
    );

    for bad in [
        json!(null),
        json!([]),
        json!("check"),
        json!({ "phase": "outline" }),
        json!({ "extra": null }),
    ] {
        let err = DirectorCheckTool
            .call(&ctx, &bad)
            .await
            .expect_err("director.check 非空参数必须拒绝");
        assert_eq!(
            err.code,
            crate::mcp_server::protocol::INVALID_PARAMS,
            "bad={bad}: {err:?}"
        );
    }
}

#[tokio::test]
async fn outline_write_validates_filename_content_and_sync_model() {
    let q_default = build_outline_write_query(&json!({
        "filename": "第一卷-总纲.md",
        "content": "# 第一卷\n开篇"
    }))
    .expect("default syncModel ok");
    assert_eq!(q_default.op, "outline-write");
    assert_eq!(
        q_default.params,
        Some(json!({
            "filename": "第一卷-总纲.md",
            "content": "# 第一卷\n开篇",
            "syncModel": true,
        }))
    );

    let q_no_sync = build_outline_write_query(&json!({
        "filename": "MAIN-OUTLINE.MD",
        "content": "大纲正文",
        "syncModel": false,
    }))
    .expect("case-insensitive .MD and syncModel=false ok");
    assert_eq!(
        q_no_sync.params.as_ref().unwrap()["syncModel"],
        json!(false)
    );

    // 边界值：128 字符文件名与 200_000 字符正文放行。
    let max_name = format!("{}.md", "a".repeat(125));
    assert_eq!(max_name.chars().count(), 128);
    assert!(build_outline_write_query(&json!({
        "filename": max_name,
        "content": "字".repeat(200_000),
    }))
    .is_ok());

    // 可选 syncModel=null 归一化为默认 true；必填 filename/content 为 null 与未知键仍严格拒绝。
    let q_null_sync = build_outline_write_query(&json!({
        "filename": "ok.md",
        "content": "ok",
        "syncModel": null,
    }))
    .expect("optional syncModel=null normalized");
    assert_eq!(
        q_null_sync.params,
        Some(json!({ "filename": "ok.md", "content": "ok", "syncModel": true }))
    );

    let ctx = ToolContext::for_test();
    for bad in [
        json!(null),
        json!([]),
        json!({}),
        json!({ "filename": "ok.md" }),
        json!({ "content": "ok" }),
        json!({ "filename": null, "content": "ok" }),
        json!({ "filename": "ok.md", "content": null }),
        json!({ "filename": "ok.md", "content": "ok", "extra": 1 }),
        json!({ "filename": "ok.md", "content": "ok", "extra": null }),
        json!({ "filename": "ok.md", "content": "ok", "syncModel": "true" }),
        // 非法文件名
        json!({ "filename": "", "content": "ok" }),
        json!({ "filename": "   ", "content": "ok" }),
        json!({ "filename": " ok.md", "content": "ok" }),
        json!({ "filename": "ok.md ", "content": "ok" }),
        json!({ "filename": format!("{}.md", "a".repeat(126)), "content": "ok" }),
        json!({ "filename": "../escape.md", "content": "ok" }),
        json!({ "filename": "sub/outline.md", "content": "ok" }),
        json!({ "filename": r"sub\outline.md", "content": "ok" }),
        json!({ "filename": "a..b.md", "content": "ok" }),
        json!({ "filename": "out:stream.md", "content": "ok" }),
        json!({ "filename": "bad\nname.md", "content": "ok" }),
        json!({ "filename": "bad\0name.md", "content": "ok" }),
        json!({ "filename": ".md", "content": "ok" }),
        json!({ "filename": ".hidden.md", "content": "ok" }),
        json!({ "filename": "foo..md", "content": "ok" }),
        json!({ "filename": "outline.txt", "content": "ok" }),
        json!({ "filename": "outline", "content": "ok" }),
        json!({ "filename": "outline.md.txt", "content": "ok" }),
        // Windows 保留设备名（含首段与 `.md` 间夹尾随空格的变体）
        json!({ "filename": "CON.md", "content": "ok" }),
        json!({ "filename": "CON .md", "content": "ok" }),
        json!({ "filename": "prn.md", "content": "ok" }),
        json!({ "filename": "AUX.md", "content": "ok" }),
        json!({ "filename": "nul.md", "content": "ok" }),
        json!({ "filename": "NUL .md", "content": "ok" }),
        json!({ "filename": "COM1.md", "content": "ok" }),
        json!({ "filename": "com1 .sub.md", "content": "ok" }),
        json!({ "filename": "com9.md", "content": "ok" }),
        json!({ "filename": "LPT1.md", "content": "ok" }),
        json!({ "filename": "lpt9.md", "content": "ok" }),
        json!({ "filename": "CON.sub.md", "content": "ok" }),
        // 非法 content
        json!({ "filename": "ok.md", "content": "" }),
        json!({ "filename": "ok.md", "content": "   \n\t  " }),
        json!({ "filename": "ok.md", "content": "字".repeat(200_001) }),
        json!({ "filename": "ok.md", "content": 42 }),
    ] {
        let err = OutlineWriteTool
            .call(&ctx, &bad)
            .await
            .expect_err("outline.write 非法参数必须拒绝");
        assert_eq!(
            err.code,
            crate::mcp_server::protocol::INVALID_PARAMS,
            "bad={bad}: {err:?}"
        );
    }
}

#[tokio::test]
async fn canon_query_normalizes_null_filter_and_rejects_invalid_filter() {
    let default_filter = parse_canon_query_filter(&json!({})).expect("omitted filter ok");
    let null_filter =
        parse_canon_query_filter(&json!({ "filter": null })).expect("explicit null filter ok");
    assert_eq!(
        serde_json::to_value(&null_filter).expect("ser"),
        serde_json::to_value(&default_filter).expect("ser")
    );

    let scoped = parse_canon_query_filter(&json!({
        "filter": { "known_by": "林清", "limit": 20 }
    }))
    .expect("valid filter ok");
    assert_eq!(scoped.known_by.as_deref(), Some("林清"));
    assert_eq!(scoped.limit, Some(20));

    let ctx = ToolContext::for_test();
    // 显式 `filter: null` 归一化后直达状态桥（无 AppHandle -> INTERNAL_ERROR，而非 INVALID_PARAMS）。
    let err_null = CanonQueryTool
        .call(&ctx, &json!({ "filter": null }))
        .await
        .expect_err("无 AppHandle 应报内部错");
    assert_eq!(err_null.code, crate::mcp_server::protocol::INTERNAL_ERROR);

    // 非对象 `filter` 仍严格在状态桥前报 INVALID_PARAMS。
    let err_bad = CanonQueryTool
        .call(&ctx, &json!({ "filter": "invalid" }))
        .await
        .expect_err("非法 filter 必须拒绝");
    assert_eq!(err_bad.code, crate::mcp_server::protocol::INVALID_PARAMS);
}

// ── Phase 2：context.prepare_write (prepareId/page) + 8 个新零 LLM 工具 ──

#[tokio::test]
async fn context_prepare_write_supports_prepare_id_page_and_offset_mutual_exclusion() {
    // 1) 传入 page 时转发 page 并省略 offset（绝不注入默认 offset=0）。
    let paged = build_context_prepare_write_params(&json!({
        "prepareId": "prep_snap-01",
        "page": 2,
        "limit": 8_000,
    }))
    .expect("prepareId + page ok");
    assert_eq!(
        paged,
        json!({
            "prepareId": "prep_snap-01",
            "page": 2,
            "limit": 8_000,
        })
    );
    assert!(paged.get("offset").is_none(), "传 page 时不得注入 offset");

    // 2) offset 显式 null + page 合法 -> 归一化后只走 page，省略 offset。
    let null_offset_page = build_context_prepare_write_params(&json!({
        "prepareId": null,
        "offset": null,
        "page": 1,
    }))
    .expect("offset=null + page=1 ok");
    assert_eq!(null_offset_page, json!({ "page": 1, "limit": 16_000 }));
    assert!(null_offset_page.get("offset").is_none());

    // 3) page=null + 未传 offset -> 保留既有默认 offset=0。
    let null_page = build_context_prepare_write_params(&json!({
        "page": null,
        "prepareId": null,
    }))
    .expect("page=null defaults to offset=0");
    assert_eq!(null_page, json!({ "offset": 0, "limit": 16_000 }));
    assert!(null_page.get("page").is_none());

    // 4) page 边界最大值 10_000 + limit 50_000 放行。
    let max_page = build_context_prepare_write_params(&json!({
        "page": 10_000,
        "limit": 50_000,
    }))
    .expect("page max ok");
    assert_eq!(max_page, json!({ "page": 10_000, "limit": 50_000 }));

    // 5) description / schema 必须反映 prepareId 与 page。
    let desc = ContextPrepareWriteTool.description();
    assert!(desc.contains("prepareId") && desc.contains("page"));
    let schema = ContextPrepareWriteTool.input_schema();
    assert_eq!(schema["properties"]["prepareId"]["type"], json!("string"));
    assert_eq!(schema["properties"]["page"]["minimum"], json!(1));
    assert_eq!(schema["properties"]["page"]["maximum"], json!(10_000));

    // 6) 互斥与非法边界必须在桥前拒绝（INVALID_PARAMS）。
    let ctx = ToolContext::for_test();
    for bad in [
        json!({ "offset": 0, "page": 1 }),
        json!({ "offset": 100, "page": 2 }),
        json!({ "page": 0 }),
        json!({ "page": -1 }),
        json!({ "page": 10_001 }),
        json!({ "page": "1" }),
        json!({ "page": 1.5 }),
        json!({ "prepareId": "" }),
        json!({ "prepareId": "bad/id" }),
        json!({ "prepareId": "bad id" }),
        json!({ "prepareId": "a".repeat(129) }),
        json!({ "prepareId": 42 }),
    ] {
        let err = ContextPrepareWriteTool
            .call(&ctx, &bad)
            .await
            .expect_err("prepareId/page 非法参数或互斥组合必须拒绝");
        assert_eq!(
            err.code,
            crate::mcp_server::protocol::INVALID_PARAMS,
            "bad={bad}: {err:?}"
        );
    }
}

#[test]
fn phase2_eight_tools_have_expected_scopes_descriptions_and_no_draft_accept() {
    let r = build_registry();
    assert_eq!(r.len(), 126);
    assert_eq!(r.privileged_tools().len(), 53);
    assert_eq!(
        r.required_scope("draft.accept"),
        Some(crate::mcp_server::session::SessionScope::Full)
    );
    assert!(!crate::mcp_server::session::ToolProfile::Reviewer.allows("draft.accept"));

    for read_name in [
        "workflow.next",
        "foreshadowing.list",
        "character.read",
        "outline.read",
        "style.exemplars",
        "chapter.search",
        "draft.diff",
        "audit.longform_health",
    ] {
        assert_eq!(
            r.required_scope(read_name),
            Some(crate::mcp_server::session::SessionScope::Read),
            "{read_name} 必须为 Read scope"
        );
    }
    for project_name in ["draft.patch", "draft.record_review"] {
        assert_eq!(
            r.required_scope(project_name),
            Some(crate::mcp_server::session::SessionScope::Project),
            "{project_name} 必须为 Project scope"
        );
    }

    let patch_desc = DraftPatchTool.description();
    assert!(patch_desc.contains("expectedSha256"));
    assert!(patch_desc.contains("bodySha256"));
    assert!(patch_desc.contains("1-based inclusive"));
    assert!(patch_desc.contains("HARD_FUSE_LIMIT = 5"));
    assert!(patch_desc.contains("parentDraftId"));
    assert!(patch_desc.contains(".qm-drafts/"));

    let review_desc = DraftRecordReviewTool.description();
    assert!(review_desc.contains("Consistency(P0) > Anti-AI(P1) > Quality(P2)"));
    assert!(review_desc.contains("pending -> ready"));
    assert!(review_desc.contains("NEVER accepts"));
}

#[tokio::test]
async fn workflow_next_validates_strictly_before_bridge() {
    let q_empty = build_workflow_next_query(&json!({})).expect("empty ok");
    assert_eq!(q_empty.op, "workflow-next");
    assert_eq!(q_empty.params, Some(json!({})));

    let q_full = build_workflow_next_query(&json!({
        "targetChapter": 12,
        "draftId": "draft_12-a"
    }))
    .expect("full ok");
    assert_eq!(
        q_full.params,
        Some(json!({ "targetChapter": 12, "draftId": "draft_12-a" }))
    );

    let q_nulls = build_workflow_next_query(&json!({
        "targetChapter": null,
        "draftId": null
    }))
    .expect("optional nulls ok");
    assert_eq!(q_nulls.params, Some(json!({})));

    let ctx = ToolContext::for_test();
    for bad in [
        json!(null),
        json!([]),
        json!({ "targetChapter": 0 }),
        json!({ "targetChapter": JS_MAX_SAFE_INTEGER + 1 }),
        json!({ "targetChapter": "1" }),
        json!({ "draftId": "" }),
        json!({ "draftId": "../x" }),
        json!({ "draftId": "a".repeat(129) }),
        json!({ "extra": 1 }),
        json!({ "extra": null }),
    ] {
        let err = WorkflowNextTool
            .call(&ctx, &bad)
            .await
            .expect_err("workflow.next 非法参数必须拒绝");
        assert_eq!(
            err.code,
            crate::mcp_server::protocol::INVALID_PARAMS,
            "{bad}"
        );
    }
}

#[tokio::test]
async fn draft_patch_enforces_sha_union_bounds_and_nul_safety() {
    let upper_sha = "A".repeat(64);
    let lower_sha = "a".repeat(64);
    let q_valid = build_draft_patch_query(&json!({
        "draftId": "draft_09",
        "expectedSha256": upper_sha,
        "edits": [
            { "find": "旧句子", "replace": "新句子", "occurrence": 2 },
            { "find": "删除我", "replace": "", "occurrence": null },
            { "startLine": 10, "endLine": 12, "replacement": "替换段落\n第二行" }
        ],
        "note": "修复 P0 细节"
    }))
    .expect("valid patch ok");
    assert_eq!(q_valid.op, "draft-patch");
    assert_eq!(
        q_valid.params,
        Some(json!({
            "draftId": "draft_09",
            "expectedSha256": lower_sha,
            "edits": [
                { "find": "旧句子", "replace": "新句子", "occurrence": 2 },
                { "find": "删除我", "replace": "" },
                { "startLine": 10, "endLine": 12, "replacement": "替换段落\n第二行" }
            ],
            "note": "修复 P0 细节"
        }))
    );

    // note=null 归一化剥离；总字符数恰好 100_000 放行。
    let exact_100k = build_draft_patch_query(&json!({
        "draftId": "d1",
        "expectedSha256": lower_sha,
        "edits": [{ "startLine": 1, "endLine": 1, "replacement": "字".repeat(100_000) }],
        "note": null
    }))
    .expect("100_000 chars ok");
    assert!(exact_100k.params.unwrap().get("note").is_none());

    let too_many_edits: Vec<Value> = (0..26)
        .map(|i| json!({ "find": format!("k{i}"), "replace": "v" }))
        .collect();
    let ctx = ToolContext::for_test();
    for bad in [
        json!(null),
        json!({}),
        // bad SHA-256
        json!({ "draftId": "d1", "expectedSha256": "a".repeat(63), "edits": [{ "find": "a", "replace": "b" }] }),
        json!({ "draftId": "d1", "expectedSha256": "a".repeat(65), "edits": [{ "find": "a", "replace": "b" }] }),
        json!({ "draftId": "d1", "expectedSha256": format!("g{}", "a".repeat(63)), "edits": [{ "find": "a", "replace": "b" }] }),
        json!({ "draftId": "d1", "expectedSha256": null, "edits": [{ "find": "a", "replace": "b" }] }),
        // empty or > 25 edits
        json!({ "draftId": "d1", "expectedSha256": lower_sha, "edits": [] }),
        json!({ "draftId": "d1", "expectedSha256": lower_sha, "edits": too_many_edits }),
        // mixed union / unknown keys / empty edit
        json!({ "draftId": "d1", "expectedSha256": lower_sha, "edits": [{}] }),
        json!({ "draftId": "d1", "expectedSha256": lower_sha, "edits": [{ "find": "a", "replace": "b", "startLine": 1 }] }),
        json!({ "draftId": "d1", "expectedSha256": lower_sha, "edits": [{ "find": "a", "replace": "b", "startLine": null }] }),
        json!({ "draftId": "d1", "expectedSha256": lower_sha, "edits": [{ "find": "a", "replace": "b", "extra": 1 }] }),
        json!({ "draftId": "d1", "expectedSha256": lower_sha, "edits": [{ "startLine": 1, "endLine": 1, "replacement": "x", "occurrence": 1 }] }),
        // find/replace bounds & NUL
        json!({ "draftId": "d1", "expectedSha256": lower_sha, "edits": [{ "find": "", "replace": "b" }] }),
        json!({ "draftId": "d1", "expectedSha256": lower_sha, "edits": [{ "find": "a\0b", "replace": "c" }] }),
        json!({ "draftId": "d1", "expectedSha256": lower_sha, "edits": [{ "find": "a", "replace": "b\0c" }] }),
        json!({ "draftId": "d1", "expectedSha256": lower_sha, "edits": [{ "find": "a", "replace": "b", "occurrence": 0 }] }),
        json!({ "draftId": "d1", "expectedSha256": lower_sha, "edits": [{ "find": "a", "replace": "b", "occurrence": 1001 }] }),
        // line bounds & NUL
        json!({ "draftId": "d1", "expectedSha256": lower_sha, "edits": [{ "startLine": 0, "endLine": 1, "replacement": "x" }] }),
        json!({ "draftId": "d1", "expectedSha256": lower_sha, "edits": [{ "startLine": 5, "endLine": 4, "replacement": "x" }] }),
        json!({ "draftId": "d1", "expectedSha256": lower_sha, "edits": [{ "startLine": 1, "endLine": 1_000_001, "replacement": "x" }] }),
        json!({ "draftId": "d1", "expectedSha256": lower_sha, "edits": [{ "startLine": 1, "endLine": 1, "replacement": "x\0y" }] }),
        // total char cap > 100_000
        json!({
            "draftId": "d1",
            "expectedSha256": lower_sha,
            "edits": [
                { "find": "a".repeat(50_000), "replace": "b".repeat(50_001) }
            ]
        }),
        // bad note
        json!({ "draftId": "d1", "expectedSha256": lower_sha, "edits": [{ "find": "a", "replace": "b" }], "note": "   " }),
        json!({ "draftId": "d1", "expectedSha256": lower_sha, "edits": [{ "find": "a", "replace": "b" }], "note": "a\0b" }),
        json!({ "draftId": "d1", "expectedSha256": lower_sha, "edits": [{ "find": "a", "replace": "b" }], "note": "x".repeat(1001) }),
    ] {
        let err = DraftPatchTool
            .call(&ctx, &bad)
            .await
            .expect_err("draft.patch 非法参数必须拒绝");
        assert_eq!(
            err.code,
            crate::mcp_server::protocol::INVALID_PARAMS,
            "bad={bad}: {err:?}"
        );
    }
}

#[tokio::test]
async fn draft_record_review_validates_gates_scores_and_bounds() {
    let sha = "0123456789abcdef".repeat(4);
    let q_valid = build_draft_record_review_query(&json!({
        "draftId": "draft_10",
        "expectedSha256": sha.to_uppercase(),
        "gates": {
            "consistency": "pass",
            "anti_ai": "pass",
            "quality": "warning"
        },
        "overallScore": 8.75,
        "dimensionScores": {
            "thrill": 9,
            "consistency": 9.5,
            "pacing": 8.0
        },
        "summary": "整体连贯\n节奏良好",
        "blockingIssues": ["第3段情绪略急"],
        "reviewerRole": "literary-critic",
        "autoArmEnabled": true
    }))
    .expect("valid record_review ok");
    assert_eq!(q_valid.op, "draft-record-review");
    let p = q_valid.params.unwrap();
    assert_eq!(p["expectedSha256"], json!(sha));
    assert_eq!(p["gates"]["quality"], json!("warning"));
    assert_eq!(p["overallScore"], json!(8.75));
    assert_eq!(p["autoArmEnabled"], json!(true));

    // 可选字段传 null 归一化剥离（含 gates.quality = null）。
    let q_opt_null = build_draft_record_review_query(&json!({
        "draftId": "draft_10",
        "expectedSha256": sha,
        "gates": { "consistency": "not_evaluated", "anti_ai": "fail", "quality": null },
        "overallScore": null,
        "dimensionScores": null,
        "summary": null,
        "blockingIssues": null,
        "reviewerRole": null,
        "autoArmEnabled": null
    }))
    .expect("optional nulls ok");
    assert_eq!(
        q_opt_null.params,
        Some(json!({
            "draftId": "draft_10",
            "expectedSha256": sha,
            "gates": { "consistency": "not_evaluated", "anti_ai": "fail" }
        }))
    );

    let mut too_many_dims = serde_json::Map::new();
    for i in 0..13 {
        too_many_dims.insert(format!("dim{i}"), json!(8.0));
    }
    let too_many_issues: Vec<Value> = (0..51).map(|i| json!(format!("issue {i}"))).collect();
    let ctx = ToolContext::for_test();
    for bad in [
        json!(null),
        json!({}),
        json!({ "draftId": "d1", "expectedSha256": "short", "gates": { "consistency": "pass", "anti_ai": "pass" } }),
        // invalid gate enums / unknown gate keys / missing required gate
        json!({ "draftId": "d1", "expectedSha256": sha, "gates": { "consistency": "warning", "anti_ai": "pass" } }),
        json!({ "draftId": "d1", "expectedSha256": sha, "gates": { "consistency": "pass", "anti_ai": "warning" } }),
        json!({ "draftId": "d1", "expectedSha256": sha, "gates": { "consistency": "pass", "anti_ai": "pass", "quality": "bad" } }),
        json!({ "draftId": "d1", "expectedSha256": sha, "gates": { "consistency": "pass" } }),
        json!({ "draftId": "d1", "expectedSha256": sha, "gates": { "consistency": "pass", "anti_ai": "pass", "extra": "pass" } }),
        // score bounds
        json!({ "draftId": "d1", "expectedSha256": sha, "gates": { "consistency": "pass", "anti_ai": "pass" }, "overallScore": -0.1 }),
        json!({ "draftId": "d1", "expectedSha256": sha, "gates": { "consistency": "pass", "anti_ai": "pass" }, "overallScore": 10.1 }),
        json!({ "draftId": "d1", "expectedSha256": sha, "gates": { "consistency": "pass", "anti_ai": "pass" }, "overallScore": "9.0" }),
        // dimensionScores bounds
        json!({ "draftId": "d1", "expectedSha256": sha, "gates": { "consistency": "pass", "anti_ai": "pass" }, "dimensionScores": Value::Object(too_many_dims) }),
        json!({ "draftId": "d1", "expectedSha256": sha, "gates": { "consistency": "pass", "anti_ai": "pass" }, "dimensionScores": { "": 8.0 } }),
        json!({ "draftId": "d1", "expectedSha256": sha, "gates": { "consistency": "pass", "anti_ai": "pass" }, "dimensionScores": { "bad\nkey": 8.0 } }),
        json!({ "draftId": "d1", "expectedSha256": sha, "gates": { "consistency": "pass", "anti_ai": "pass" }, "dimensionScores": { "thrill": 10.5 } }),
        // summary / blockingIssues / reviewerRole / autoArmEnabled
        json!({ "draftId": "d1", "expectedSha256": sha, "gates": { "consistency": "pass", "anti_ai": "pass" }, "summary": "a\0b" }),
        json!({ "draftId": "d1", "expectedSha256": sha, "gates": { "consistency": "pass", "anti_ai": "pass" }, "summary": "字".repeat(4001) }),
        json!({ "draftId": "d1", "expectedSha256": sha, "gates": { "consistency": "pass", "anti_ai": "pass" }, "blockingIssues": too_many_issues }),
        json!({ "draftId": "d1", "expectedSha256": sha, "gates": { "consistency": "pass", "anti_ai": "pass" }, "blockingIssues": ["  "] }),
        json!({ "draftId": "d1", "expectedSha256": sha, "gates": { "consistency": "pass", "anti_ai": "pass" }, "blockingIssues": ["x\0y"] }),
        json!({ "draftId": "d1", "expectedSha256": sha, "gates": { "consistency": "pass", "anti_ai": "pass" }, "reviewerRole": "bad\nrole" }),
        json!({ "draftId": "d1", "expectedSha256": sha, "gates": { "consistency": "pass", "anti_ai": "pass" }, "reviewerRole": "r".repeat(65) }),
        json!({ "draftId": "d1", "expectedSha256": sha, "gates": { "consistency": "pass", "anti_ai": "pass" }, "autoArmEnabled": "true" }),
        // 客户端伪造 _trustedCallerProfile 必须被严格未知键拒收
        json!({ "draftId": "d1", "expectedSha256": sha, "gates": { "consistency": "pass", "anti_ai": "pass" }, "_trustedCallerProfile": "reviewer" }),
    ] {
        let err = DraftRecordReviewTool
            .call(&ctx, &bad)
            .await
            .expect_err("draft.record_review 非法参数必须拒绝");
        assert_eq!(
            err.code,
            crate::mcp_server::protocol::INVALID_PARAMS,
            "bad={bad}: {err:?}"
        );
    }

    // 服务端在校验通过后由 ToolContext.caller_profile 权威注入 _trustedCallerProfile
    let valid_args = json!({
        "draftId": "d1",
        "expectedSha256": sha,
        "gates": { "consistency": "pass", "anti_ai": "pass" },
        "reviewerRole": "canon_auditor"
    });
    let reviewer_ctx = ctx.for_caller_with_profile(
        crate::mcp_server::session::SessionScope::Project,
        crate::mcp_server::session::ToolProfile::Reviewer,
    );
    let q_rev =
        build_draft_record_review_bridge_query(&reviewer_ctx, &valid_args).expect("reviewer valid");
    assert_eq!(
        q_rev.params.expect("params")["_trustedCallerProfile"],
        json!("reviewer")
    );
    let writer_ctx = ctx.for_caller_with_profile(
        crate::mcp_server::session::SessionScope::Project,
        crate::mcp_server::session::ToolProfile::WriterSub,
    );
    let q_writer = build_draft_record_review_bridge_query(&writer_ctx, &valid_args)
        .expect("writer valid bridge build");
    assert_eq!(
        q_writer.params.expect("params")["_trustedCallerProfile"],
        json!("writer-sub")
    );

    let architect_ctx = ctx.for_caller_with_profile(
        crate::mcp_server::session::SessionScope::Project,
        crate::mcp_server::session::ToolProfile::Architect,
    );
    for forbidden_ctx in [&writer_ctx, &architect_ctx] {
        let err = DraftRecordReviewTool
            .call(forbidden_ctx, &valid_args)
            .await
            .expect_err("DraftRecordReviewTool::call must fail-closed for non-reviewer profiles");
        assert_eq!(
            err.code,
            crate::mcp_server::protocol::PERMISSION_DENIED,
            "err={err:?}"
        );
        assert!(
            err.message.contains("REVIEWER_ROLE_FORBIDDEN"),
            "unexpected permission message: {err:?}"
        );
    }
}

#[tokio::test]
async fn foreshadowing_list_and_character_read_validate_strictly() {
    let q_fs = build_foreshadowing_list_query(&json!({
        "status": "overdue",
        "character": "林清",
        "currentChapter": 25,
        "includeDebt": true,
        "debtLevel": "critical",
        "offset": 0,
        "limit": 50
    }))
    .expect("foreshadowing valid ok");
    assert_eq!(q_fs.op, "foreshadowing-list");
    assert_eq!(q_fs.params.unwrap()["debtLevel"], json!("critical"));

    assert_eq!(
        build_foreshadowing_list_query(&json!({ "status": null, "debtLevel": null }))
            .expect("nulls ok")
            .params,
        Some(json!({}))
    );

    let ctx = ToolContext::for_test();
    let q_fs_max = build_foreshadowing_list_query(&json!({
        "currentChapter": ATOMIC_READ_MAX_CHAPTER,
        "offset": ATOMIC_READ_MAX_OFFSET
    }))
    .expect("foreshadowing max bounds ok");
    assert_eq!(
        q_fs_max.params.unwrap()["currentChapter"],
        json!(ATOMIC_READ_MAX_CHAPTER)
    );
    let fs_schema = ForeshadowingListTool.input_schema();
    assert_eq!(
        fs_schema["properties"]["currentChapter"]["maximum"],
        json!(ATOMIC_READ_MAX_CHAPTER)
    );
    assert_eq!(
        fs_schema["properties"]["offset"]["maximum"],
        json!(ATOMIC_READ_MAX_OFFSET)
    );

    for bad in [
        json!({ "status": "closed" }),
        json!({ "character": "a\nb" }),
        json!({ "character": "x".repeat(129) }),
        json!({ "currentChapter": 0 }),
        json!({ "currentChapter": 100_001 }),
        json!({ "offset": 100_001 }),
        json!({ "includeDebt": "yes" }),
        json!({ "debtLevel": "high" }),
        json!({ "limit": 0 }),
        json!({ "limit": 201 }),
        json!({ "extra": 1 }),
    ] {
        let err = ForeshadowingListTool.call(&ctx, &bad).await.unwrap_err();
        assert_eq!(
            err.code,
            crate::mcp_server::protocol::INVALID_PARAMS,
            "{bad}"
        );
    }

    let q_ch = build_character_read_query(&json!({
        "name": "林清",
        "query": "剑修",
        "aliveOnly": true,
        "includeAura": true,
        "includeState": true,
        "includeRelationships": false,
        "offset": ATOMIC_READ_MAX_OFFSET,
        "limit": 100
    }))
    .expect("character.read valid ok");
    assert_eq!(q_ch.op, "character-read");
    assert_eq!(q_ch.params.unwrap()["name"], json!("林清"));
    assert_eq!(
        CharacterReadTool.input_schema()["properties"]["offset"]["maximum"],
        json!(ATOMIC_READ_MAX_OFFSET)
    );

    for bad in [
        json!({ "name": "../secret" }),
        json!({ "name": "a/b" }),
        json!({ "name": r"a\b" }),
        json!({ "name": "a\0b" }),
        json!({ "name": "  " }),
        json!({ "query": "a\nb" }),
        json!({ "query": "x".repeat(201) }),
        json!({ "aliveOnly": 1 }),
        json!({ "offset": 100_001 }),
        json!({ "limit": 201 }),
        json!({ "extra": null }),
    ] {
        let err = CharacterReadTool.call(&ctx, &bad).await.unwrap_err();
        assert_eq!(
            err.code,
            crate::mcp_server::protocol::INVALID_PARAMS,
            "{bad}"
        );
    }
}
