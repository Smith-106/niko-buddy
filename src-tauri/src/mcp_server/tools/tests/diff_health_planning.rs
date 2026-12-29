use crate::mcp_server::registry::McpTool;
use crate::mcp_server::tools::drafts::build_draft_diff_query;
use crate::mcp_server::tools::planning_read::{
    build_outline_read_query, build_style_exemplars_query,
};
use crate::mcp_server::tools::read_novel::{
    build_audit_longform_health_query, build_chapter_search_query,
};
use crate::mcp_server::tools::shared::{
    ATOMIC_READ_MAX_CHAPTER, ATOMIC_READ_MAX_OFFSET, OUTLINE_READ_FILE_MAX_LIMIT,
    OUTLINE_READ_MAX_OFFSET, PLANNING_MAX_CHAPTER_NUM, PLANNING_MAX_VOLUME_NUM,
};
use crate::mcp_server::tools::world_mutations_lore::{
    build_compass_update_query, build_foreshadowing_upsert_query,
    build_rules_upsert_book_rules_query, build_subplot_upsert_query,
    build_workflow_settle_arc_query,
};
use crate::mcp_server::tools::world_mutations_outline::{
    build_director_commit_phase_query, build_director_upsert_world_query,
};
use crate::mcp_server::tools::*;
use serde_json::{json, Value};

#[tokio::test]
async fn outline_read_style_exemplars_and_chapter_search_validate_strictly() {
    // outline.read valid cases: chapterNumber + window mode caps limit at 200
    let q_out_win = build_outline_read_query(&json!({
        "chapterNumber": 15,
        "window": 3,
        "volume": 2,
        "includeSummaryOnly": true,
        "offset": 0,
        "limit": 200
    }))
    .expect("outline window valid");
    assert_eq!(q_out_win.op, "outline-read");
    let win_params = q_out_win.params.unwrap();
    assert_eq!(win_params["window"], json!(3));
    assert_eq!(win_params["limit"], json!(200));

    // outline.read filename mode allows limit up to 50_000 and offset up to 10_000_000
    let q_out_file = build_outline_read_query(&json!({
        "filename": "vol1.md",
        "chapterNumber": null,
        "volume": null,
        "window": null
    }))
    .expect("outline filename valid");
    assert_eq!(q_out_file.params, Some(json!({ "filename": "vol1.md" })));

    let q_out_file_max = build_outline_read_query(&json!({
        "filename": "vol1.md",
        "offset": OUTLINE_READ_MAX_OFFSET,
        "limit": OUTLINE_READ_FILE_MAX_LIMIT
    }))
    .expect("outline filename max limit/offset valid");
    let file_max_params = q_out_file_max.params.unwrap();
    assert_eq!(file_max_params["offset"], json!(OUTLINE_READ_MAX_OFFSET));
    assert_eq!(file_max_params["limit"], json!(OUTLINE_READ_FILE_MAX_LIMIT));

    let out_schema = OutlineReadTool.input_schema();
    assert_eq!(
        out_schema["properties"]["chapterNumber"]["maximum"],
        json!(ATOMIC_READ_MAX_CHAPTER)
    );
    assert_eq!(
        out_schema["properties"]["offset"]["maximum"],
        json!(OUTLINE_READ_MAX_OFFSET)
    );
    assert_eq!(
        out_schema["properties"]["limit"]["maximum"],
        json!(OUTLINE_READ_FILE_MAX_LIMIT)
    );

    let ctx = ToolContext::for_test();
    let orphan_window_err = OutlineReadTool
        .call(&ctx, &json!({ "window": 2 }))
        .await
        .unwrap_err();
    assert_eq!(
        orphan_window_err.code,
        crate::mcp_server::protocol::INVALID_PARAMS
    );
    assert!(
        orphan_window_err
            .message
            .contains("outline.read: window requires chapterNumber"),
        "unexpected error: {}",
        orphan_window_err.message
    );

    for bad in [
        json!({ "filename": "vol1.md", "chapterNumber": 1 }),
        json!({ "filename": "vol1.md", "volume": 1 }),
        json!({ "filename": "vol1.md", "window": 0 }),
        json!({ "filename": "vol1.md", "window": 2 }),
        json!({ "window": 0 }),
        json!({ "window": 2 }),
        json!({ "volume": 1, "window": 2 }),
        json!({ "chapterNumber": 1, "limit": 201 }),
        json!({ "volume": 1, "limit": 201 }),
        json!({ "limit": 201 }),
        json!({ "chapterNumber": 100_001 }),
        json!({ "offset": 10_000_001 }),
        json!({ "filename": "vol1.md", "offset": 10_000_001 }),
        json!({ "filename": "vol1.md", "limit": 50_001 }),
        json!({ "filename": "../vol1.md" }),
        json!({ "filename": "sub/vol1.md" }),
        json!({ "filename": "vol1.txt" }),
        json!({ "filename": "CON.md" }),
        json!({ "chapterNumber": 1, "window": 11 }),
        json!({ "volume": 0 }),
        json!({ "volume": 10_001 }),
    ] {
        let err = OutlineReadTool.call(&ctx, &bad).await.unwrap_err();
        assert_eq!(
            err.code,
            crate::mcp_server::protocol::INVALID_PARAMS,
            "{bad}"
        );
    }

    // style.exemplars valid & dedup
    let q_style = build_style_exemplars_query(&json!({
        "markTypes": ["style", "voice", "style", "pacing"],
        "category": "打斗描写",
        "chapterId": "chapter-005",
        "topK": 10,
        "maxCharsPerItem": 1200,
        "offset": ATOMIC_READ_MAX_OFFSET,
        "limit": 20
    }))
    .expect("style.exemplars valid");
    assert_eq!(q_style.op, "style-exemplars");
    assert_eq!(
        q_style.params.unwrap()["markTypes"],
        json!(["style", "voice", "pacing"])
    );
    assert_eq!(
        StyleExemplarsTool.input_schema()["properties"]["offset"]["maximum"],
        json!(ATOMIC_READ_MAX_OFFSET)
    );

    for bad in [
        json!({ "markTypes": [] }),
        json!({ "markTypes": ["unknown"] }),
        json!({ "markTypes": ["style", "voice", "pacing", "thrill", "pull", "consistency", "style"] }),
        json!({ "category": "a\nb" }),
        json!({ "chapterId": "   " }),
        json!({ "topK": 0 }),
        json!({ "topK": 101 }),
        json!({ "maxCharsPerItem": 49 }),
        json!({ "maxCharsPerItem": 10_001 }),
        json!({ "offset": 100_001 }),
        json!({ "limit": 201 }),
    ] {
        let err = StyleExemplarsTool.call(&ctx, &bad).await.unwrap_err();
        assert_eq!(
            err.code,
            crate::mcp_server::protocol::INVALID_PARAMS,
            "{bad}"
        );
    }

    // chapter.search valid & inverted range
    let q_search = build_chapter_search_query(&json!({
        "query": "黑铁剑",
        "scope": "all",
        "chapterStart": 5,
        "chapterEnd": ATOMIC_READ_MAX_CHAPTER,
        "limit": 25,
        "contextChars": 120
    }))
    .expect("chapter.search valid");
    assert_eq!(q_search.op, "chapter-search");
    assert_eq!(q_search.params.unwrap()["scope"], json!("all"));
    let search_schema = ChapterSearchTool.input_schema();
    assert_eq!(
        search_schema["properties"]["chapterStart"]["maximum"],
        json!(ATOMIC_READ_MAX_CHAPTER)
    );
    assert_eq!(
        search_schema["properties"]["chapterEnd"]["maximum"],
        json!(ATOMIC_READ_MAX_CHAPTER)
    );

    let q_eq_range = build_chapter_search_query(&json!({
        "query": "黑铁剑",
        "chapterStart": 5,
        "chapterEnd": 5,
        "scope": null
    }))
    .expect("equal start/end ok");
    assert_eq!(q_eq_range.params.unwrap()["chapterStart"], json!(5));

    for bad in [
        json!({}),
        json!({ "query": null }),
        json!({ "query": "   " }),
        json!({ "query": "a\nb" }),
        json!({ "query": "字".repeat(501) }),
        json!({ "query": "ok", "scope": "invalid" }),
        json!({ "query": "ok", "chapterStart": 10, "chapterEnd": 9 }),
        json!({ "query": "ok", "chapterStart": 0 }),
        json!({ "query": "ok", "chapterStart": 100_001 }),
        json!({ "query": "ok", "chapterEnd": 100_001 }),
        json!({ "query": "ok", "limit": 101 }),
        json!({ "query": "ok", "contextChars": 19 }),
        json!({ "query": "ok", "contextChars": 1_001 }),
    ] {
        let err = ChapterSearchTool.call(&ctx, &bad).await.unwrap_err();
        assert_eq!(
            err.code,
            crate::mcp_server::protocol::INVALID_PARAMS,
            "{bad}"
        );
    }

    // Advisory #2: draft.record_review dimensionScores schema documents the 6 canonical keys
    let review_schema = DraftRecordReviewTool.input_schema();
    let dim_desc = review_schema["properties"]["dimensionScores"]["description"]
        .as_str()
        .expect("dimensionScores description");
    assert!(
        dim_desc.contains("thrill, consistency, pacing, character, continuity, pull"),
        "dimensionScores description missing canonical six keys: {dim_desc}"
    );
}

#[tokio::test]
async fn rust_ts_mcp_contracts_json_parity_and_def057_boundaries() {
    use crate::commands::mcp_stdio::{DEFAULT_MCP_STDIO_TIMEOUT_MS, MAX_MCP_STDIO_TIMEOUT_MS};
    use crate::mcp_remote::{MAX_REMOTE_TIMEOUT_MS, REMOTE_TIMEOUT_MS};
    use crate::mcp_server::tools::drafts::{
        build_draft_read_query, build_gate_check_mechanical_query,
    };
    use crate::mcp_server::tools::pipeline_write::build_draft_record_review_query;
    use crate::mcp_server::tools::shared::{
        CHAPTER_SEARCH_MAX_CONTEXT_CHARS, CHAPTER_SEARCH_MAX_LIMIT, CHAPTER_SEARCH_MAX_QUERY_CHARS,
        CHAPTER_SEARCH_MIN_CONTEXT_CHARS, CHARACTER_READ_MAX_LIMIT, CHARACTER_READ_MAX_QUERY_CHARS,
        DRAFT_READ_MAX_LIMIT, DRAFT_REVIEW_DIMENSION_KEYS, FORESHADOWING_LIST_MAX_LIMIT,
        JS_MAX_SAFE_INTEGER, OUTLINE_READ_CHAPTER_MAX_LIMIT, OUTLINE_READ_MAX_VOLUME,
        OUTLINE_READ_MAX_WINDOW, STYLE_EXEMPLARS_MAX_CHARS_PER_ITEM, STYLE_EXEMPLARS_MAX_LIMIT,
        STYLE_EXEMPLARS_MAX_TOP_K, STYLE_EXEMPLARS_MIN_CHARS_PER_ITEM,
    };

    let contracts: Value = serde_json::from_str(include_str!(
        "../../../../../src/lib/mcp/mcp-contracts.json"
    ))
    .expect("mcp-contracts.json must be valid JSON");

    assert_eq!(
        contracts["atomicReadMaxChapter"],
        json!(ATOMIC_READ_MAX_CHAPTER)
    );
    assert_eq!(
        contracts["atomicReadMaxOffset"],
        json!(ATOMIC_READ_MAX_OFFSET)
    );
    assert_eq!(
        contracts["outlineReadMaxOffset"],
        json!(OUTLINE_READ_MAX_OFFSET)
    );
    assert_eq!(
        contracts["foreshadowingListMaxLimit"],
        json!(FORESHADOWING_LIST_MAX_LIMIT)
    );
    assert_eq!(
        contracts["characterReadMaxLimit"],
        json!(CHARACTER_READ_MAX_LIMIT)
    );
    assert_eq!(
        contracts["characterReadMaxQueryChars"],
        json!(CHARACTER_READ_MAX_QUERY_CHARS)
    );
    assert_eq!(
        contracts["outlineReadMaxWindow"],
        json!(OUTLINE_READ_MAX_WINDOW)
    );
    assert_eq!(
        contracts["outlineReadMaxVolume"],
        json!(OUTLINE_READ_MAX_VOLUME)
    );
    assert_eq!(
        contracts["outlineReadFileMaxLimit"],
        json!(OUTLINE_READ_FILE_MAX_LIMIT)
    );
    assert_eq!(
        contracts["outlineReadChapterMaxLimit"],
        json!(OUTLINE_READ_CHAPTER_MAX_LIMIT)
    );
    assert_eq!(
        contracts["styleExemplarsMaxTopK"],
        json!(STYLE_EXEMPLARS_MAX_TOP_K)
    );
    assert_eq!(
        contracts["styleExemplarsMinCharsPerItem"],
        json!(STYLE_EXEMPLARS_MIN_CHARS_PER_ITEM)
    );
    assert_eq!(
        contracts["styleExemplarsMaxCharsPerItem"],
        json!(STYLE_EXEMPLARS_MAX_CHARS_PER_ITEM)
    );
    assert_eq!(
        contracts["styleExemplarsMaxLimit"],
        json!(STYLE_EXEMPLARS_MAX_LIMIT)
    );
    assert_eq!(
        contracts["chapterSearchMaxQueryChars"],
        json!(CHAPTER_SEARCH_MAX_QUERY_CHARS)
    );
    assert_eq!(
        contracts["chapterSearchMaxLimit"],
        json!(CHAPTER_SEARCH_MAX_LIMIT)
    );
    assert_eq!(
        contracts["chapterSearchMinContextChars"],
        json!(CHAPTER_SEARCH_MIN_CONTEXT_CHARS)
    );
    assert_eq!(
        contracts["chapterSearchMaxContextChars"],
        json!(CHAPTER_SEARCH_MAX_CONTEXT_CHARS)
    );
    assert_eq!(contracts["draftReadMaxLimit"], json!(DRAFT_READ_MAX_LIMIT));
    assert_eq!(
        contracts["mcpRpcDefaultTimeoutMs"],
        json!(DEFAULT_MCP_STDIO_TIMEOUT_MS)
    );
    assert_eq!(
        contracts["mcpRpcDefaultTimeoutMs"],
        json!(REMOTE_TIMEOUT_MS)
    );
    assert_eq!(
        contracts["mcpRpcMaxTimeoutMs"],
        json!(MAX_MCP_STDIO_TIMEOUT_MS)
    );
    assert_eq!(
        contracts["mcpRpcMaxTimeoutMs"],
        json!(MAX_REMOTE_TIMEOUT_MS)
    );
    assert_eq!(
        contracts["draftReviewDimensionKeys"],
        json!(DRAFT_REVIEW_DIMENSION_KEYS)
    );

    // DEF-057: chapter.read strictly validates offset & limit instead of silently dropping bad args
    let ctx = ToolContext::for_test();
    let over_safe = JS_MAX_SAFE_INTEGER + 1;
    for bad in [
        json!({ "chapter": "1", "limit": 0 }),
        json!({ "chapter": "1", "limit": DRAFT_READ_MAX_LIMIT + 1 }),
        json!({ "chapter": "1", "limit": "200" }),
        json!({ "chapter": "1", "offset": -1 }),
        json!({ "chapter": "1", "offset": over_safe }),
    ] {
        let err = ChapterReadTool.call(&ctx, &bad).await.unwrap_err();
        assert_eq!(
            err.code,
            crate::mcp_server::protocol::INVALID_PARAMS,
            "{bad}"
        );
    }

    // DEF-057: u64::MAX replaced by JS_MAX_SAFE_INTEGER across draft.read, gate.check_mechanical
    assert_eq!(
        build_draft_read_query(&json!({ "draftId": "d1", "offset": over_safe }))
            .unwrap_err()
            .code,
        crate::mcp_server::protocol::INVALID_PARAMS
    );
    assert_eq!(
        build_gate_check_mechanical_query(&json!({ "text": "正文", "chapterNumber": over_safe }))
            .unwrap_err()
            .code,
        crate::mcp_server::protocol::INVALID_PARAMS
    );

    // DEF-057: draft.record_review rejects unknown dimension keys & normalizes whitespace-only summary
    let sha = "0123456789abcdef".repeat(4);
    assert_eq!(
        build_draft_record_review_query(&json!({
            "draftId": "d1",
            "expectedSha256": sha,
            "gates": { "consistency": "pass", "anti_ai": "pass" },
            "dimensionScores": { "unknown_dim": 8.0 }
        }))
        .unwrap_err()
        .code,
        crate::mcp_server::protocol::INVALID_PARAMS
    );
    let q_blank_summary = build_draft_record_review_query(&json!({
        "draftId": "d1",
        "expectedSha256": sha,
        "gates": { "consistency": "pass", "anti_ai": "pass" },
        "summary": "   \n\t  "
    }))
    .expect("whitespace-only summary should normalize to omitted");
    assert!(q_blank_summary.params.unwrap().get("summary").is_none());
}

#[tokio::test]
async fn draft_diff_validates_modes_bounds_and_null_tolerance_strictly() {
    // Mode 1: draft vs draft (baseDraftId + targetDraftId), optional compareToFormal=false & null-stripped fields.
    let q_mode1 = build_draft_diff_query(&json!({
        "baseDraftId": "draft_base-1",
        "targetDraftId": "draft_target-2",
        "draftId": null,
        "chapterNumber": null,
        "compareToFormal": false,
        "contextLines": 0,
        "maxHunks": 200,
        "maxChars": 50_000
    }))
    .expect("mode 1 valid");
    assert_eq!(q_mode1.op, "draft-diff");
    let p1 = q_mode1.params.expect("params");
    assert_eq!(p1["baseDraftId"], json!("draft_base-1"));
    assert_eq!(p1["targetDraftId"], json!("draft_target-2"));
    assert_eq!(p1["compareToFormal"], json!(false));
    assert_eq!(p1["contextLines"], json!(0));
    assert_eq!(p1["maxHunks"], json!(200));
    assert_eq!(p1["maxChars"], json!(50_000));
    assert!(p1.get("draftId").is_none());

    // Mode 1 without compareToFormal
    let q_mode1_min = build_draft_diff_query(&json!({
        "baseDraftId": "d1",
        "targetDraftId": "d2",
        "contextLines": 10,
        "maxHunks": 1,
        "maxChars": 500
    }))
    .expect("mode 1 min valid");
    let p1_min = q_mode1_min.params.expect("params");
    assert!(p1_min.get("compareToFormal").is_none());

    // Mode 2: draft vs formal (draftId + optional chapterNumber), normalizes compareToFormal=true.
    let q_mode2 = build_draft_diff_query(&json!({
        "draftId": "draft_003",
        "chapterNumber": 3,
        "baseDraftId": null,
        "targetDraftId": null,
        "compareToFormal": null
    }))
    .expect("mode 2 valid");
    assert_eq!(q_mode2.op, "draft-diff");
    let p2 = q_mode2.params.expect("params");
    assert_eq!(p2["draftId"], json!("draft_003"));
    assert_eq!(p2["chapterNumber"], json!(3));
    assert_eq!(p2["compareToFormal"], json!(true));

    let q_mode2_explicit = build_draft_diff_query(&json!({
        "draftId": "draft_003",
        "compareToFormal": true
    }))
    .expect("mode 2 explicit compareToFormal=true valid");
    assert_eq!(
        q_mode2_explicit.params.expect("params")["compareToFormal"],
        json!(true)
    );

    let schema = DraftDiffTool.input_schema();
    assert_eq!(schema["additionalProperties"], json!(false));
    assert_eq!(schema["properties"]["contextLines"]["maximum"], json!(10));
    assert_eq!(schema["properties"]["maxHunks"]["maximum"], json!(200));
    assert_eq!(schema["properties"]["maxChars"]["minimum"], json!(500));
    assert_eq!(schema["properties"]["maxChars"]["maximum"], json!(50_000));

    let ctx = ToolContext::for_test();
    for bad in [
        // Neither mode present / orphan fields / all null
        json!({}),
        json!({ "chapterNumber": 5 }),
        json!({ "compareToFormal": true }),
        json!({ "compareToFormal": false }),
        json!({ "baseDraftId": null, "targetDraftId": null, "draftId": null }),
        // Partial mode 1
        json!({ "baseDraftId": "d1" }),
        json!({ "targetDraftId": "d2" }),
        // Forbidden cross-field combinations in mode 1
        json!({ "baseDraftId": "d1", "targetDraftId": "d2", "draftId": "d3" }),
        json!({ "baseDraftId": "d1", "targetDraftId": "d2", "chapterNumber": 1 }),
        json!({ "baseDraftId": "d1", "targetDraftId": "d2", "compareToFormal": true }),
        // Forbidden cross-field combination in mode 2
        json!({ "draftId": "d1", "compareToFormal": false }),
        // Bad ASCII IDs & bounds
        json!({ "draftId": "" }),
        json!({ "draftId": "bad/id" }),
        json!({ "draftId": "a".repeat(129) }),
        json!({ "baseDraftId": "bad id", "targetDraftId": "d2" }),
        json!({ "baseDraftId": "d1", "targetDraftId": "../x" }),
        json!({ "draftId": "d1", "chapterNumber": 0 }),
        json!({ "draftId": "d1", "chapterNumber": 100_001 }),
        json!({ "draftId": "d1", "compareToFormal": "true" }),
        json!({ "draftId": "d1", "contextLines": -1 }),
        json!({ "draftId": "d1", "contextLines": 11 }),
        json!({ "draftId": "d1", "maxHunks": 0 }),
        json!({ "draftId": "d1", "maxHunks": 201 }),
        json!({ "draftId": "d1", "maxChars": 499 }),
        json!({ "draftId": "d1", "maxChars": 50_001 }),
        // Unknown keys even when null
        json!({ "draftId": "d1", "unknown": null }),
        json!({ "draftId": "d1", "extra": 1 }),
    ] {
        let err = DraftDiffTool.call(&ctx, &bad).await.unwrap_err();
        assert_eq!(
            err.code,
            crate::mcp_server::protocol::INVALID_PARAMS,
            "draft.diff must reject bad args: {bad}"
        );
    }
}

#[tokio::test]
async fn audit_longform_health_validates_bounds_sections_and_exclusivity_strictly() {
    // Empty {} is valid!
    let q_empty = build_audit_longform_health_query(&json!({})).expect("empty ok");
    assert_eq!(q_empty.op, "audit-longform-health");
    assert_eq!(q_empty.params, Some(json!({})));

    // Full valid query with section dedup, chapter window, null-stripped volume, and boundary threshold.
    let q_win = build_audit_longform_health_query(&json!({
        "currentChapter": 50,
        "chapterStart": 10,
        "chapterEnd": 50,
        "volume": null,
        "sections": ["foreshadowing", "emotion", "foreshadowing", "canonRisk"],
        "topK": 50,
        "includeDetails": true,
        "emotionBreakerThreshold": -0.6
    }))
    .expect("window query valid");
    let p_win = q_win.params.expect("params");
    assert_eq!(p_win["currentChapter"], json!(50));
    assert_eq!(p_win["chapterStart"], json!(10));
    assert_eq!(p_win["chapterEnd"], json!(50));
    assert!(p_win.get("volume").is_none());
    assert_eq!(
        p_win["sections"],
        json!(["foreshadowing", "emotion", "canonRisk"])
    );
    assert_eq!(p_win["topK"], json!(50));
    assert_eq!(p_win["includeDetails"], json!(true));
    assert_eq!(p_win["emotionBreakerThreshold"], json!(-0.6));

    // Volume mode + threshold boundary extremes (-10.0 and 0.0)
    let q_vol = build_audit_longform_health_query(&json!({
        "volume": 1000,
        "sections": ["chaseDebt", "drafts"],
        "topK": 1,
        "includeDetails": false,
        "emotionBreakerThreshold": -10.0
    }))
    .expect("volume query valid");
    assert_eq!(q_vol.params.as_ref().unwrap()["volume"], json!(1000));
    assert_eq!(
        q_vol.params.as_ref().unwrap()["emotionBreakerThreshold"],
        json!(-10.0)
    );

    let q_zero = build_audit_longform_health_query(&json!({
        "chapterStart": 5,
        "chapterEnd": 5,
        "emotionBreakerThreshold": 0
    }))
    .expect("zero threshold & equal range valid");
    assert_eq!(
        q_zero.params.as_ref().unwrap()["emotionBreakerThreshold"],
        json!(0.0)
    );

    let schema = AuditLongformHealthTool.input_schema();
    assert_eq!(schema["additionalProperties"], json!(false));
    assert_eq!(schema["properties"]["volume"]["maximum"], json!(10_000));
    assert_eq!(schema["properties"]["topK"]["maximum"], json!(50));
    assert_eq!(
        schema["properties"]["emotionBreakerThreshold"]["minimum"],
        json!(-10.0)
    );
    assert_eq!(
        schema["properties"]["emotionBreakerThreshold"]["maximum"],
        json!(0.0)
    );

    let ctx = ToolContext::for_test();
    for bad in [
        json!({ "currentChapter": 0 }),
        json!({ "currentChapter": 100_001 }),
        json!({ "chapterStart": 0 }),
        json!({ "chapterStart": 100_001 }),
        json!({ "chapterEnd": 0 }),
        json!({ "chapterEnd": 100_001 }),
        json!({ "chapterStart": 12, "chapterEnd": 11 }),
        json!({ "volume": 0 }),
        json!({ "volume": 10_001 }),
        json!({ "volume": 1, "chapterStart": 1 }),
        json!({ "volume": 1, "chapterEnd": 10 }),
        json!({ "volume": 1, "chapterStart": 1, "chapterEnd": 10 }),
        json!({ "sections": [] }),
        json!({ "sections": "emotion" }),
        json!({ "sections": [123] }),
        json!({ "sections": ["unknown"] }),
        json!({ "sections": ["foreshadowing", "chaseDebt", "emotion", "drafts", "canonRisk", "emotion"] }),
        json!({ "topK": 0 }),
        json!({ "topK": 51 }),
        json!({ "includeDetails": "true" }),
        json!({ "emotionBreakerThreshold": 0.01 }),
        json!({ "emotionBreakerThreshold": -10.01 }),
        json!({ "emotionBreakerThreshold": "-0.6" }),
        json!({ "unknown": null }),
    ] {
        let err = AuditLongformHealthTool.call(&ctx, &bad).await.unwrap_err();
        assert_eq!(
            err.code,
            crate::mcp_server::protocol::INVALID_PARAMS,
            "audit.longform_health must reject bad args: {bad}"
        );
    }
}

#[tokio::test]
async fn six_planning_write_tools_enforce_strict_schemas_null_tolerance_and_project_scope() {
    let reg = build_registry();
    assert_eq!(reg.len(), 54, "全量工具注册表应为 54 个");
    assert_eq!(
        reg.required_scope("draft.accept"),
        Some(crate::mcp_server::session::SessionScope::Full),
        "draft.accept 必须严格锁定 SessionScope::Full"
    );
    assert!(
        !crate::mcp_server::session::ToolProfile::Reviewer.allows("draft.accept"),
        "Reviewer 绝不得接触 draft.accept"
    );

    let canonical_tools = [
        "world.upsert",
        "workflow.settle_arc",
        "rules.upsert",
        "planning.upsert",
    ];
    for name in canonical_tools {
        assert_eq!(
            reg.required_scope(name),
            Some(crate::mcp_server::session::SessionScope::Project),
            "{name} 必须声明 Project scope"
        );
        assert!(reg.privileged_tools().contains(&name));
    }
    for (alias, canonical) in [
        ("director.upsert_world", "world.upsert"),
        ("director.commit_phase", "workflow.settle_arc"),
        ("rules.upsert_book_rules", "rules.upsert"),
        ("compass.update", "planning.upsert"),
        ("foreshadowing.upsert", "planning.upsert"),
        ("subplot.upsert", "planning.upsert"),
    ] {
        assert_eq!(
            reg.resolve_call(alias, &json!({}))
                .expect("legacy alias")
                .0
                .name(),
            canonical
        );
    }

    // Schema strictness
    for schema in [
        DirectorUpsertWorldTool.input_schema(),
        DirectorCommitPhaseTool.input_schema(),
        RulesUpsertBookRulesTool.input_schema(),
        CompassUpdateTool.input_schema(),
        ForeshadowingUpsertTool.input_schema(),
        SubplotUpsertTool.input_schema(),
    ] {
        assert_eq!(schema["type"], json!("object"));
        assert_eq!(schema["additionalProperties"], json!(false));
    }

    // 1. director.upsert_world valid + optional null tolerance
    let q_world = build_director_upsert_world_query(&json!({
        "worldType": "东方玄幻",
        "mode": null,
        "layers": {
            "axioms": ["灵气守恒", "灵气守恒"],
            "background": ["三千年前天倾"],
            "magicSystem": null
        },
        "crossRefs": [{ "from": "axioms", "to": "background", "term": "天倾" }],
        "fillMissingRequired": true
    }))
    .expect("director.upsert_world valid");
    assert_eq!(q_world.op, "director-upsert-world");
    let p_world = q_world.params.expect("params");
    assert_eq!(p_world["layers"]["axioms"], json!(["灵气守恒"]));
    assert!(p_world["layers"].get("magicSystem").is_none());
    assert_eq!(p_world["fillMissingRequired"], json!(true));

    // 2. director.commit_phase valid (empty & with idea + optional nulls)
    let q_commit_empty = build_director_commit_phase_query(&json!({})).expect("empty valid");
    assert_eq!(q_commit_empty.op, "director-commit-phase");
    let q_commit = build_director_commit_phase_query(&json!({
        "idea": { "title": "租借之躯", "genre": "都市异能", "coreConflict": null },
        "expectedPhase": "idea",
        "retryIfFailed": true,
        "persistOnBlocked": null
    }))
    .expect("commit with idea valid");
    assert_eq!(
        q_commit.params.as_ref().unwrap()["expectedPhase"],
        json!("idea")
    );
    assert_eq!(
        q_commit.params.as_ref().unwrap()["idea"]["title"],
        json!("租借之躯")
    );

    // 3. rules.upsert_book_rules valid
    let q_rules = build_rules_upsert_book_rules_query(&json!({
        "mode": "merge",
        "prohibitions": ["主角死亡", "主角死亡"],
        "allowedDeviations": null,
        "protagonist": { "name": "林澈", "personalityLock": ["冷静"], "behavioralConstraints": null },
        "genreLock": { "primary": "刑侦", "forbidden": ["修仙"] },
        "eraConstraints": {
            "enabled": true,
            "anachronismTerms": ["智能手机"],
            "period": "1990s",
            "region": null,
            "severity": "error",
            "exemptContexts": ["前世梦境", "前世梦境"]
        },
        "fanficMode": "canon"
    }))
    .expect("rules.upsert_book_rules valid");
    assert_eq!(q_rules.op, "rules-upsert-book-rules");
    assert_eq!(
        q_rules.params.as_ref().unwrap()["prohibitions"],
        json!(["主角死亡"])
    );
    assert_eq!(
        q_rules.params.as_ref().unwrap()["eraConstraints"]["severity"],
        json!("error")
    );
    assert_eq!(
        q_rules.params.as_ref().unwrap()["eraConstraints"]["exemptContexts"],
        json!(["前世梦境"])
    );
    assert!(build_rules_upsert_book_rules_query(&json!({
        "eraConstraints": { "enabled": true, "severity": "block" }
    }))
    .is_err());

    // replace mode with no rule fields allowed (resets to empty)
    let q_rules_reset = build_rules_upsert_book_rules_query(&json!({ "mode": "replace" }))
        .expect("replace reset valid");
    assert_eq!(
        q_rules_reset.params.as_ref().unwrap()["mode"],
        json!("replace")
    );

    // 4. compass.update valid
    let q_compass = build_compass_update_query(&json!({
        "endingDirection": "终局抉择",
        "newThreads": ["古玉秘密"],
        "resolvedThreads": null,
        "estimatedScale": "预计 4-6 卷",
        "declareFinalVolume": 5
    }))
    .expect("compass.update valid");
    assert_eq!(q_compass.op, "compass-update");
    assert_eq!(
        q_compass.params.as_ref().unwrap()["declareFinalVolume"],
        json!(5)
    );

    // 5. foreshadowing.upsert valid
    let q_fs = build_foreshadowing_upsert_query(&json!({
        "id": "fs_01",
        "name": "青铜古镜",
        "status": "advanced",
        "plantedChapter": 1,
        "advancedChapters": [5, 3, 5],
        "resolvedChapter": null,
        "relatedCharacters": ["林澈"]
    }))
    .expect("foreshadowing.upsert valid");
    assert_eq!(q_fs.op, "foreshadowing-upsert");
    assert_eq!(
        q_fs.params.as_ref().unwrap()["advancedChapters"],
        json!([3, 5])
    );

    // 6. subplot.upsert valid
    let q_sp = build_subplot_upsert_query(&json!({
        "title": "失踪案支线",
        "status": "active",
        "startChapter": 2,
        "lastSeenChapter": 10,
        "targetResolutionChapter": 30,
        "abandoned": false,
        "progressEntry": "第10章发现旧钥匙",
        "notes": null
    }))
    .expect("subplot.upsert valid");
    assert_eq!(q_sp.op, "subplot-upsert");
    assert_eq!(
        q_sp.params.as_ref().unwrap()["progressEntry"],
        json!("第10章发现旧钥匙")
    );

    // Reject invalid payloads across all 6 tools
    let ctx = ToolContext::for_test();
    let bad_cases: [(&dyn McpTool, Value); 14] = [
        (&DirectorUpsertWorldTool, json!({})),
        (
            &DirectorUpsertWorldTool,
            json!({ "layers": { "badLayer": ["x"] } }),
        ),
        (&DirectorUpsertWorldTool, json!({ "unknown": null })),
        (
            &DirectorCommitPhaseTool,
            json!({ "expectedPhase": "bogus" }),
        ),
        (
            &DirectorCommitPhaseTool,
            json!({ "idea": { "title": "   " } }),
        ),
        (&RulesUpsertBookRulesTool, json!({})),
        (
            &RulesUpsertBookRulesTool,
            json!({ "fanficMode": "invalid" }),
        ),
        (
            &RulesUpsertBookRulesTool,
            json!({ "protagonist": { "name": null } }),
        ),
        (&CompassUpdateTool, json!({})),
        (&CompassUpdateTool, json!({ "declareFinalVolume": 0 })),
        (&ForeshadowingUpsertTool, json!({})),
        (
            &ForeshadowingUpsertTool,
            json!({ "id": "../escape", "name": "x" }),
        ),
        (&SubplotUpsertTool, json!({})),
        (
            &SubplotUpsertTool,
            json!({ "title": "x", "status": "bogus" }),
        ),
    ];
    for (tool, bad) in bad_cases {
        let err = tool.call(&ctx, &bad).await.unwrap_err();
        assert_eq!(
            err.code,
            crate::mcp_server::protocol::INVALID_PARAMS,
            "{} must reject bad args: {bad}",
            tool.name()
        );
    }
}

#[tokio::test]
async fn workflow_settle_arc_enforces_strict_schema_contradictions_and_project_scope() {
    let reg = build_registry();
    assert_eq!(
        reg.required_scope("workflow.settle_arc"),
        Some(crate::mcp_server::session::SessionScope::Project),
        "workflow.settle_arc 必须要求 SessionScope::Project"
    );
    let schema = WorkflowSettleArcTool.input_schema();
    assert_eq!(schema["additionalProperties"], json!(false));
    assert_eq!(
        schema["properties"]["chapterNumber"]["maximum"],
        json!(PLANNING_MAX_CHAPTER_NUM)
    );
    assert_eq!(
        schema["properties"]["volumeNumber"]["maximum"],
        json!(PLANNING_MAX_VOLUME_NUM)
    );
    for key in [
        "endingAnswered",
        "characterFatesClear",
        "userExpectationMet",
    ] {
        assert_eq!(
            schema["properties"][key]["type"],
            json!("boolean"),
            "workflow.settle_arc schema must declare optional boolean `{key}`"
        );
    }

    let q = build_workflow_settle_arc_query(&json!({
        "chapterNumber": 10,
        "volumeNumber": 1,
        "arcLabel": " 初露锋芒 ",
        "arcReviewNotes": " 伏笔与节奏收束正常 ",
        "arcSummary": " 第一弧完结摘要 ",
        "volumeSummary": null,
        "bookCompleted": false,
        "endingAnswered": true,
        "characterFatesClear": false,
        "userExpectationMet": true
    }))
    .expect("workflow.settle_arc valid");
    assert_eq!(q.op, "workflow-settle-arc");
    let p = q.params.as_ref().unwrap();
    assert_eq!(p["chapterNumber"], json!(10));
    assert_eq!(p["arcLabel"], json!("初露锋芒"));
    assert_eq!(p["arcReviewNotes"], json!("伏笔与节奏收束正常"));
    assert_eq!(p["arcSummary"], json!("第一弧完结摘要"));
    assert_eq!(p["bookCompleted"], json!(false));
    assert_eq!(p["endingAnswered"], json!(true));
    assert_eq!(p["characterFatesClear"], json!(false));
    assert_eq!(p["userExpectationMet"], json!(true));
    assert!(p.get("volumeSummary").is_none());

    let ctx = ToolContext::for_test();
    for bad in [
        json!({}),
        json!({ "chapterNumber": 10 }),
        json!({ "chapterNumber": 0, "arcReview": true }),
        json!({ "volumeNumber": 0, "bookCompleted": true }),
        json!({ "arcLabel": "   ", "arcReview": true }),
        json!({ "arcLabel": "bad\nline", "arcReview": true }),
        json!({ "arcReview": false, "arcReviewNotes": "notes" }),
        json!({ "arcSummaryCompleted": false, "arcSummary": "sum" }),
        json!({ "volumeSummaryCompleted": false, "volumeSummary": "vsum" }),
        json!({ "arcSummary": "   " }),
        json!({ "arcReview": "true" }),
        json!({ "endingAnswered": "yes", "bookCompleted": true }),
        json!({ "endingAnswered": true }),
        json!({ "unknown": true, "bookCompleted": true }),
    ] {
        let err = WorkflowSettleArcTool.call(&ctx, &bad).await.unwrap_err();
        assert_eq!(
            err.code,
            crate::mcp_server::protocol::INVALID_PARAMS,
            "workflow.settle_arc must reject bad args: {bad}"
        );
    }
}
