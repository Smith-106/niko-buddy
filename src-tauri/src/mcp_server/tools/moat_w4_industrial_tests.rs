// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Niko Buddy Contributors

//! W4 阶段 B（#212 / #213 / #214）Rust MCP 子工具、挂载、Scope、Read-Only 与既有工具增量字段回归测试。

use std::sync::{Arc, Mutex};

use serde_json::{json, Value};

use crate::mcp_server::protocol::{INTERNAL_ERROR, INVALID_PARAMS, PERMISSION_DENIED};
use crate::mcp_server::registry::McpTool;
use crate::mcp_server::session::{SessionScope, ToolExposureMode, ToolNamingStyle, ToolProfile};
use crate::mcp_server::state_bridge::{BridgeOutcome, StateQuery};

use super::pipeline_write::{build_draft_patch_query, build_draft_record_review_query};
use super::planning_read::build_foreshadowing_list_query;
use super::{
    build_registry, AuditPlatformAttributionTool, AuditRemasterQueueTool,
    AuditResolveRetconTicketTool, AuditReviewLedgerHeatmapTool, AuditScaleInflationTool,
    CanonWorldReplayDiffTool, ChapterCommitBundleTool, ChapterWriteTool, DraftAcceptTool,
    GateCheckSocialAddressTool, GateCheckZhProofreadTool, OpsProductionCockpitTool,
    OpsRefactorPlanTool, PlanningImportPlatformMetricsTool, ReviewCastBalanceTool,
    ReviewRetconPlanTool, RulesGetCanonicalTermsTool, RulesManageGlobalAssetsTool,
    RulesUpsertCanonicalTermsTool, SnapshotRenameTitlesApplyTool, SnapshotRenameTitlesPreviewTool,
    ToolContext, WorkflowRemasterCampaignTool,
};

type RecordedQueries = Arc<Mutex<Vec<(String, Value)>>>;

fn mock_bridge_ctx_recording(scope: SessionScope) -> (ToolContext, RecordedQueries) {
    let recorded = Arc::new(Mutex::new(Vec::<(String, Value)>::new()));
    let recorded_cb = Arc::clone(&recorded);
    let mut ctx = ToolContext::for_test();
    ctx.caller_scope = scope;
    let bridge = ctx.bridge.clone();
    ctx.emit_event = Some(Arc::new(move |_event, payload| {
        let id = payload["id"].as_str().unwrap_or_default();
        let op = payload["op"].as_str().unwrap_or_default().to_string();
        let params = payload.get("params").cloned().unwrap_or(Value::Null);
        recorded_cb.lock().unwrap().push((op.clone(), params));
        bridge.resolve(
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

#[test]
fn w4_registry_keeps_exactly_54_tools_and_mounts_all_19_sub_actions() {
    let reg = build_registry();
    assert_eq!(reg.len(), 54, "W4 硬红线：顶层注册工具数必须严格保持 54");
    assert_eq!(reg.privileged_tools().len(), 28);

    let full_list = reg.list_for_style_and_mode(
        SessionScope::Full,
        ToolProfile::FullLegacy,
        ToolNamingStyle::Dot,
        ToolExposureMode::Full,
    );
    assert_eq!(full_list["tools"].as_array().unwrap().len(), 54);

    let expected_mounts: [(&str, &str); 19] = [
        ("workflow.settle_arc", "remaster_campaign"),
        ("audit.read", "remaster_queue"),
        ("audit.read", "review_ledger_heatmap"),
        ("audit.read", "platform_attribution"),
        ("audit.read", "scale_inflation"),
        ("snapshot.maintenance", "rename_titles_preview"),
        ("snapshot.maintenance", "rename_titles_apply"),
        ("rules.get", "canonical_terms"),
        ("rules.upsert", "canonical_terms"),
        ("rules.upsert", "global_assets"),
        ("gate.check", "social_address"),
        ("gate.check", "zh_proofread"),
        ("review.analyze", "cast_balance"),
        ("review.analyze", "retcon_plan"),
        ("audit.resolve", "retcon_ticket"),
        ("canon.query", "world_replay_diff"),
        ("ops.read", "production_cockpit"),
        ("ops.read", "refactor_plan"),
        ("planning.upsert", "platform_metrics_import"),
    ];

    for (top_tool, sub_action) in expected_mounts {
        let tool = reg
            .resolve_tool(top_tool)
            .unwrap_or_else(|| panic!("top tool missing: {top_tool}"));
        assert!(
            tool.description().contains(sub_action),
            "{top_tool} description must list `{sub_action}`: {}",
            tool.description()
        );
        let desc = tool
            .describe_action(sub_action)
            .unwrap_or_else(|| panic!("{top_tool} missing sub-action `{sub_action}`"));
        assert_eq!(desc["action"], json!(sub_action));
        assert_eq!(
            desc["inputSchema"]["additionalProperties"],
            json!(false),
            "{top_tool}({sub_action}) must enforce additionalProperties=false"
        );
    }
}

#[test]
fn w4_all_19_subtools_schema_strictness_and_required_scopes() {
    let tools: [(&dyn McpTool, SessionScope); 19] = [
        (&WorkflowRemasterCampaignTool, SessionScope::Project),
        (&AuditRemasterQueueTool, SessionScope::Read),
        (&AuditReviewLedgerHeatmapTool, SessionScope::Read),
        (&AuditPlatformAttributionTool, SessionScope::Read),
        (&AuditScaleInflationTool, SessionScope::Read),
        (&SnapshotRenameTitlesPreviewTool, SessionScope::Read),
        (&SnapshotRenameTitlesApplyTool, SessionScope::Project),
        (&RulesGetCanonicalTermsTool, SessionScope::Read),
        (&RulesUpsertCanonicalTermsTool, SessionScope::Project),
        (&RulesManageGlobalAssetsTool, SessionScope::Project),
        (&GateCheckSocialAddressTool, SessionScope::Read),
        (&GateCheckZhProofreadTool, SessionScope::Read),
        (&ReviewCastBalanceTool, SessionScope::Read),
        (&ReviewRetconPlanTool, SessionScope::Read),
        (&AuditResolveRetconTicketTool, SessionScope::Project),
        (&CanonWorldReplayDiffTool, SessionScope::Read),
        (&OpsProductionCockpitTool, SessionScope::Read),
        (&OpsRefactorPlanTool, SessionScope::Read),
        (&PlanningImportPlatformMetricsTool, SessionScope::Project),
    ];

    for (tool, expected_scope) in tools {
        assert_eq!(
            tool.required_scope(),
            expected_scope,
            "{} scope mismatch",
            tool.name()
        );
        let schema = tool.input_schema();
        assert_eq!(
            schema["additionalProperties"],
            json!(false),
            "{} must declare additionalProperties=false",
            tool.name()
        );
        let serialized = serde_json::to_string(&schema).unwrap();
        assert!(
            !serialized.contains("\"propertyNames\""),
            "{} schema must not contain propertyNames",
            tool.name()
        );
        assert!(
            !serialized.contains("\"oneOf\""),
            "{} schema must not contain oneOf",
            tool.name()
        );
    }
}

#[test]
fn w4_state_query_read_only_whitelist_exact_partition() {
    let read_only_ops = [
        "ops.list_leases",
        "audit.remaster_queue",
        "snapshot.rename_titles_preview",
        "audit.review_ledger_heatmap",
        "rules.get_canonical_terms",
        "gate.check_social_address",
        "gate.check_zh_proofread",
        "review.cast_balance",
        "canon.world_replay_diff",
        "ops.production_cockpit",
        "ops.refactor_plan",
        "audit.platform_attribution",
        "audit.scale_inflation",
        "review.retcon_plan",
    ];
    for op in read_only_ops {
        assert!(
            StateQuery::new(op).is_read_only(),
            "read-only op `{op}` must be in StateQuery::is_read_only()"
        );
    }

    let write_ops = [
        "workflow.remaster_campaign",
        "snapshot.rename_titles_apply",
        "rules.upsert_canonical_terms",
        "rules.manage_global_assets",
        "review.retcon_plan_create",
        "audit.resolve_retcon_ticket",
        "planning.import_platform_metrics",
    ];
    for op in write_ops {
        assert!(
            !StateQuery::new(op).is_read_only(),
            "mutating op `{op}` must NOT be in StateQuery::is_read_only()"
        );
    }
}

#[tokio::test]
async fn w4_retcon_plan_enforces_project_scope_on_create_and_routes_read_vs_write_ops() {
    let reg = build_registry();
    let review_analyze = reg.resolve_tool("review.analyze").unwrap();

    // 1) Read 会话执行 list / compile_patch_plan 放行并路由只读 op `review.retcon_plan`
    let (read_ctx, read_calls) = mock_bridge_ctx_recording(SessionScope::Read);
    review_analyze
        .call(&read_ctx, &json!({ "action": "retcon_plan" }))
        .await
        .expect("default list under Read must succeed");
    review_analyze
        .call(
            &read_ctx,
            &json!({
                "action": "retcon_plan",
                "operation": "compile_patch_plan",
                "planId": "retcon-01",
                "maxEditsPerChunk": 10
            }),
        )
        .await
        .expect("compile_patch_plan under Read must succeed");
    {
        let calls = read_calls.lock().unwrap();
        assert_eq!(calls.len(), 2);
        assert_eq!(calls[0].0, "review.retcon_plan");
        assert_eq!(calls[1].0, "review.retcon_plan");
    }

    // 2) Read 会话执行 create 必须返回 PERMISSION_DENIED，不得触达桥接
    let err = review_analyze
        .call(
            &read_ctx,
            &json!({
                "action": "retcon_plan",
                "operation": "create",
                "title": "修改宗门旧名",
                "targetEntity": "青云宗",
                "oldFact": "青云宗为东域第一大派",
                "newFact": "玄天宗为东域第一大派",
                "extraTerms": ["旧宗名"]
            }),
        )
        .await
        .expect_err("create under Read must fail");
    assert_eq!(err.code, PERMISSION_DENIED);
    assert_eq!(read_calls.lock().unwrap().len(), 2);

    // 2b) A-01: Reviewer 角色即便持有 Project scope 也必须拒绝 operation="create"，不得触达桥接
    let (mut reviewer_proj_ctx, reviewer_calls) = mock_bridge_ctx_recording(SessionScope::Project);
    reviewer_proj_ctx.caller_profile = ToolProfile::Reviewer;
    let rev_err = review_analyze
        .call(
            &reviewer_proj_ctx,
            &json!({
                "action": "retcon_plan",
                "operation": "create",
                "title": "修改宗门旧名",
                "targetEntity": "青云宗",
                "oldFact": "青云宗为东域第一大派",
                "newFact": "玄天宗为东域第一大派"
            }),
        )
        .await
        .expect_err("Reviewer profile must be rejected on retcon_plan create");
    assert_eq!(rev_err.code, PERMISSION_DENIED);
    assert!(
        rev_err.message.contains("Reviewer"),
        "expected Reviewer rejection hint, got: {}",
        rev_err.message
    );
    assert_eq!(reviewer_calls.lock().unwrap().len(), 0);

    // 3) Project 会话（非 Reviewer）执行 create 放行并路由写 op `review.retcon_plan_create`
    let (proj_ctx, proj_calls) = mock_bridge_ctx_recording(SessionScope::Project);
    review_analyze
        .call(
            &proj_ctx,
            &json!({
                "action": "retcon_plan",
                "operation": "create",
                "title": "修改宗门旧名",
                "targetEntity": "青云宗",
                "oldFact": "青云宗为东域第一大派",
                "newFact": "玄天宗为东域第一大派",
                "extraTerms": ["旧宗名"],
                "replacementMap": { "旧宗名": "新宗名" }
            }),
        )
        .await
        .expect("create under Project must succeed");
    let calls = proj_calls.lock().unwrap();
    assert_eq!(calls.len(), 1);
    assert_eq!(calls[0].0, "review.retcon_plan_create");
}

async fn assert_routed_ops(cases: &[(&str, Value, &str)]) {
    let reg = build_registry();
    let (ctx, recorded) = mock_bridge_ctx_recording(SessionScope::Project);
    for (top_tool, args, expected_op) in cases {
        let tool = reg.resolve_tool(top_tool).unwrap();
        let before = recorded.lock().unwrap().len();
        tool.call(&ctx, args)
            .await
            .unwrap_or_else(|e| panic!("{top_tool} with {args} failed: {e:?}"));
        let calls = recorded.lock().unwrap();
        assert_eq!(calls.len(), before + 1);
        assert_eq!(calls[before].0, *expected_op, "{top_tool} op mismatch");
    }
}

#[tokio::test]
async fn w4_industrial_10_sub_actions_route_exact_state_ops() {
    let valid_sha = "a".repeat(64);
    assert_routed_ops(&[
        (
            "workflow.settle_arc",
            json!({
                "action": "remaster_campaign",
                "operation": "upsert",
                "campaignId": "camp-1",
                "name": "第一卷精修",
                "targetChapters": [1, 2, 3],
                "quotaPerChapter": 10,
                "lockedDownstreamFacts": [{
                    "factId": "f1",
                    "referencedByChapters": [12],
                    "anchorText": "玄铁剑"
                }],
                "lockedResolvedForeshadowings": [{
                    "foreshadowingId": "fs1",
                    "name": "玉佩",
                    "resolvedChapter": 20
                }],
                "baselineSha256ByChapter": { "1": valid_sha },
                "statusByChapter": { "1": "in_progress" }
            }),
            "workflow.remaster_campaign",
        ),
        (
            "audit.read",
            json!({ "action": "remaster_queue", "campaignId": "camp-1", "status": "pending", "limit": 20, "offset": 0 }),
            "audit.remaster_queue",
        ),
        (
            "audit.read",
            json!({
                "action": "review_ledger_heatmap",
                "caliber": "cold_blind_hetero",
                "topLowCount": 5,
                "chapterRange": { "from": 1, "to": 20 }
            }),
            "audit.review_ledger_heatmap",
        ),
        (
            "snapshot.maintenance",
            json!({
                "action": "rename_titles_preview",
                "renames": { "1": "初入青云", "2": "暗流涌动" },
                "updateH1": true,
                "auditTitles": true
            }),
            "snapshot.rename_titles_preview",
        ),
        (
            "snapshot.maintenance",
            json!({ "action": "rename_titles_apply", "confirmToken": "tok-abc-123" }),
            "snapshot.rename_titles_apply",
        ),
        (
            "rules.get",
            json!({ "action": "canonical_terms", "category": "official_title", "keyword": "枢密" }),
            "rules.get_canonical_terms",
        ),
        (
            "rules.upsert",
            json!({
                "action": "canonical_terms",
                "terms": [{ "id": "t1", "canonical": "青云宗" }],
                "mode": "merge"
            }),
            "rules.upsert_canonical_terms",
        ),
        (
            "rules.upsert",
            json!({
                "action": "global_assets",
                "operation": "promote",
                "category": "anti_ai_lexicon",
                "assetId": "lex-1",
                "title": "通用去味词库",
                "payload": { "slopWords": ["蓦然"], "avoidPatterns": [] }
            }),
            "rules.manage_global_assets",
        ),
        (
            "gate.check",
            json!({ "action": "social_address", "chapterNumber": 5, "context": "public" }),
            "gate.check_social_address",
        ),
        (
            "gate.check",
            json!({
                "action": "zh_proofread",
                "text": "林舟推门而入。",
                "enableRules": ["punctuation"],
                "eraPack": "xianxia"
            }),
            "gate.check_zh_proofread",
        ),
    ])
    .await;
}

#[tokio::test]
async fn w4_exposure_9_sub_actions_route_exact_state_ops() {
    let valid_sha = "a".repeat(64);
    assert_routed_ops(&[
        (
            "audit.read",
            json!({
                "action": "platform_attribution",
                "cliffDropThreshold": 0.15,
                "consecutiveDropChapters": 3,
                "source": "fanqie",
                "topCount": 10
            }),
            "audit.platform_attribution",
        ),
        (
            "audit.read",
            json!({
                "action": "scale_inflation",
                "windowChapters": 10,
                "alertMultiplier": 3.5,
                "dormantThresholdChapters": 20,
                "currentChapter": 50
            }),
            "audit.scale_inflation",
        ),
        (
            "review.analyze",
            json!({ "action": "cast_balance", "windowSize": 10, "coldBenchThreshold": 8 }),
            "review.cast_balance",
        ),
        (
            "review.analyze",
            json!({ "action": "retcon_plan", "operation": "list" }),
            "review.retcon_plan",
        ),
        (
            "audit.resolve",
            json!({
                "action": "retcon_ticket",
                "planId": "plan-1",
                "ticketId": "tk-1",
                "status": "verified",
                "verifiedSha256": valid_sha
            }),
            "audit.resolve_retcon_ticket",
        ),
        (
            "canon.query",
            json!({ "action": "world_replay_diff", "fromChapter": 1, "toChapter": 15 }),
            "canon.world_replay_diff",
        ),
        (
            "ops.read",
            json!({
                "action": "production_cockpit",
                "windowDays": 14,
                "dailyTargetWords": 4000,
                "staleDraftDays": 5
            }),
            "ops.production_cockpit",
        ),
        (
            "ops.read",
            json!({ "action": "refactor_plan", "operation": { "type": "split", "chapter": 12 } }),
            "ops.refactor_plan",
        ),
        (
            "planning.upsert",
            json!({
                "action": "platform_metrics_import",
                "format": "csv",
                "content": "chapter,retention\n1,0.92",
                "source": "fanqie",
                "mode": "merge"
            }),
            "planning.import_platform_metrics",
        ),
    ])
    .await;
}

#[tokio::test]
async fn w4_sub_actions_reject_unknown_or_bad_args() {
    let reg = build_registry();
    let (ctx, _) = mock_bridge_ctx_recording(SessionScope::Project);
    for (top_tool, bad) in [
        (
            "workflow.settle_arc",
            json!({ "action": "remaster_campaign", "operation": "upsert", "unknown": 1 }),
        ),
        (
            "snapshot.maintenance",
            json!({ "action": "rename_titles_preview", "renames": {} }),
        ),
        (
            "snapshot.maintenance",
            json!({ "action": "rename_titles_apply", "confirmToken": "bad\nline" }),
        ),
        ("rules.upsert", json!({ "action": "canonical_terms" })),
        (
            "review.analyze",
            json!({ "action": "cast_balance", "windowSize": 7 }),
        ),
        (
            "ops.read",
            json!({ "action": "production_cockpit", "windowDays": 10 }),
        ),
        (
            "ops.read",
            json!({ "action": "refactor_plan", "operation": {} }),
        ),
        (
            "canon.query",
            json!({ "action": "world_replay_diff", "fromChapter": 10, "toChapter": 5 }),
        ),
        (
            "planning.upsert",
            json!({ "action": "platform_metrics_import", "format": "xml", "content": "x" }),
        ),
    ] {
        let tool = reg.resolve_tool(top_tool).unwrap();
        let err = tool.call(&ctx, &bad).await.expect_err("bad args must fail");
        assert_eq!(err.code, INVALID_PARAMS, "{top_tool} bad={bad}");
    }
}

#[tokio::test]
async fn w4_pipeline_write_tools_accept_and_validate_new_optional_fields() {
    let sha = "b".repeat(64);
    let (ctx, recorded) = mock_bridge_ctx_recording(SessionScope::Full);

    // 1. chapter.write: campaignId 透传与非法值拒绝
    ChapterWriteTool
        .call(
            &ctx,
            &json!({
                "chapterName": "第1章-重制",
                "content": "正文",
                "campaignId": "camp-2026"
            }),
        )
        .await
        .expect("chapter.write campaignId valid");
    assert_eq!(
        recorded.lock().unwrap()[0].1["campaignId"],
        json!("camp-2026")
    );
    let bad_cw = ChapterWriteTool
        .call(
            &ctx,
            &json!({
                "chapterName": "第1章",
                "content": "正文",
                "campaignId": "bad\nline"
            }),
        )
        .await
        .expect_err("bad campaignId");
    assert_eq!(bad_cw.code, INVALID_PARAMS);

    // 2. draft.patch: campaignId 透传与非法值拒绝
    let patch_q = build_draft_patch_query(&json!({
        "draftId": "d-1",
        "expectedSha256": sha,
        "edits": [{ "find": "旧", "replace": "新" }],
        "campaignId": "camp-patch"
    }))
    .expect("draft.patch campaignId valid");
    assert_eq!(
        patch_q.params.as_ref().unwrap()["campaignId"],
        json!("camp-patch")
    );
    assert!(build_draft_patch_query(&json!({
        "draftId": "d-1",
        "expectedSha256": sha,
        "edits": [{ "find": "旧", "replace": "新" }],
        "campaignId": "   "
    }))
    .is_err());

    // 3. draft.record_review: 5 个新可选字段透传与非法值拒绝
    let rev_q = build_draft_record_review_query(&json!({
        "draftId": "d-1",
        "expectedSha256": sha,
        "gates": { "consistency": "pass", "anti_ai": "pass" },
        "writerModel": "claude-sonnet-4",
        "reviewerModel": "gpt-5",
        "reviewCaliber": "cold_blind_hetero",
        "requireHeterogeneousModel": true,
        "campaignId": "camp-rev"
    }))
    .expect("draft.record_review w4 fields valid");
    let rp = rev_q.params.as_ref().unwrap();
    assert_eq!(rp["writerModel"], json!("claude-sonnet-4"));
    assert_eq!(rp["reviewerModel"], json!("gpt-5"));
    assert_eq!(rp["reviewCaliber"], json!("cold_blind_hetero"));
    assert_eq!(rp["requireHeterogeneousModel"], json!(true));
    assert_eq!(rp["campaignId"], json!("camp-rev"));
    assert!(build_draft_record_review_query(&json!({
        "draftId": "d-1",
        "expectedSha256": sha,
        "gates": { "consistency": "pass", "anti_ai": "pass" },
        "reviewCaliber": "invalid_caliber"
    }))
    .is_err());
}

#[tokio::test]
async fn w4_commit_and_foreshadowing_tools_accept_and_validate_new_optional_fields() {
    let (ctx, recorded) = mock_bridge_ctx_recording(SessionScope::Full);

    // 4. draft.accept: schema & 校验 remasterMode / campaignId
    let accept_schema = DraftAcceptTool.input_schema();
    assert_eq!(
        accept_schema["properties"]["remasterMode"]["type"],
        json!("boolean")
    );
    assert_eq!(
        accept_schema["properties"]["campaignId"]["type"],
        json!("string")
    );
    let bad_accept = DraftAcceptTool
        .call(&ctx, &json!({ "draftId": "d-1", "remasterMode": "yes" }))
        .await
        .expect_err("non-bool remasterMode");
    assert_eq!(bad_accept.code, INVALID_PARAMS);
    let bad_accept_cid = DraftAcceptTool
        .call(&ctx, &json!({ "draftId": "d-1", "campaignId": "bad\ncid" }))
        .await
        .expect_err("multiline campaignId");
    assert_eq!(bad_accept_cid.code, INVALID_PARAMS);
    let no_bridge_ctx = ToolContext::for_test();
    let valid_accept_err = DraftAcceptTool
        .call(
            &no_bridge_ctx,
            &json!({ "draftId": "d-1", "remasterMode": true, "campaignId": "camp-acc" }),
        )
        .await
        .expect_err("no bridge in bare ctx");
    assert_ne!(valid_accept_err.code, INVALID_PARAMS);

    // 5. chapter.commit_bundle: remasterMode & campaignId 透传与非法值拒绝
    ChapterCommitBundleTool
        .call(
            &ctx,
            &json!({
                "chapterNumber": 3,
                "dryRun": true,
                "remasterMode": true,
                "campaignId": "camp-bundle"
            }),
        )
        .await
        .expect("chapter.commit_bundle w4 fields valid");
    {
        let calls = recorded.lock().unwrap();
        let last = calls.last().unwrap();
        assert_eq!(last.0, "chapter_commit_bundle");
        assert_eq!(last.1["remasterMode"], json!(true));
        assert_eq!(last.1["campaignId"], json!("camp-bundle"));
    }
    let bad_bundle = ChapterCommitBundleTool
        .call(
            &ctx,
            &json!({ "chapterNumber": 3, "dryRun": true, "remasterMode": 1 }),
        )
        .await
        .expect_err("non-bool remasterMode");
    assert_eq!(bad_bundle.code, INVALID_PARAMS);

    // 6. foreshadowing.list: includeResolvedQuality 透传与非法值拒绝
    let fl_q = build_foreshadowing_list_query(&json!({ "includeResolvedQuality": true }))
        .expect("foreshadowing.list includeResolvedQuality valid");
    assert_eq!(
        fl_q.params.as_ref().unwrap()["includeResolvedQuality"],
        json!(true)
    );
    assert!(build_foreshadowing_list_query(&json!({ "includeResolvedQuality": "true" })).is_err());
}

#[tokio::test]
async fn w4_shared_golden_fixture_passes_rust_schema_and_routes_with_lease_forwarding() {
    let fixture_raw = include_str!("../../../tests/fixtures/w4-wire-golden.json");
    let fixture: Value =
        serde_json::from_str(fixture_raw).expect("valid w4-wire-golden.json fixture");
    let cases = fixture["cases"]
        .as_array()
        .expect("golden fixture must contain `cases` array");
    assert!(
        cases.len() >= 19,
        "golden fixture must cover all 19 W4b sub-actions"
    );

    let reg = build_registry();
    let (ctx, recorded) = mock_bridge_ctx_recording(SessionScope::Project);
    let mut lease_verified_ops = std::collections::HashSet::<String>::new();

    for case in cases {
        let id = case["id"].as_str().expect("case.id");
        let top_tool_name = case["topTool"].as_str().expect("case.topTool");
        let sub_action = case["subAction"].as_str().expect("case.subAction");
        let expected_op = case["expectedStateOp"]
            .as_str()
            .expect("case.expectedStateOp");
        let payload = case["payload"].as_object().expect("case.payload object");

        let top_tool = reg
            .resolve_tool(top_tool_name)
            .unwrap_or_else(|| panic!("case {id}: unknown topTool {top_tool_name}"));
        let action_desc = top_tool
            .describe_action(sub_action)
            .unwrap_or_else(|| panic!("case {id}: {top_tool_name} missing subAction {sub_action}"));
        let sub_schema = &action_desc["inputSchema"];

        let mut call_args = payload.clone();
        call_args.insert("action".to_string(), json!(sub_action));
        let call_val = Value::Object(call_args);

        super::schema_validation::validate_arguments_against_schema_with_prefix(
            &format!("{top_tool_name}({sub_action})"),
            sub_schema,
            &call_val,
        )
        .unwrap_or_else(|e| panic!("case {id}: Rust schema validation failed: {e:?}"));

        let before = recorded.lock().unwrap().len();
        top_tool
            .call(&ctx, &call_val)
            .await
            .unwrap_or_else(|e| panic!("case {id}: tool.call failed: {e:?}"));
        let calls = recorded.lock().unwrap();
        assert_eq!(calls.len(), before + 1, "case {id}: expected 1 bridge call");
        assert_eq!(
            calls[before].0, expected_op,
            "case {id}: routed StateOp mismatch"
        );
        if let Some(expected_holder) = payload.get("leaseHolder") {
            assert_eq!(
                calls[before].1.get("leaseHolder"),
                Some(expected_holder),
                "case {id}: leaseHolder must be forwarded to TS bridge"
            );
            assert_eq!(
                calls[before].1.get("leaseEtag"),
                payload.get("leaseEtag"),
                "case {id}: leaseEtag must be forwarded to TS bridge"
            );
            lease_verified_ops.insert(expected_op.to_string());
        }
    }

    // A-03: All 7 lease-protected write sub-actions must accept & forward leaseHolder/leaseEtag
    for required_lease_op in [
        "workflow.remaster_campaign",
        "snapshot.rename_titles_apply",
        "planning.import_platform_metrics",
        "review.retcon_plan_create",
        "audit.resolve_retcon_ticket",
        "rules.manage_global_assets",
        "rules.upsert_canonical_terms",
    ] {
        assert!(
            lease_verified_ops.contains(required_lease_op),
            "A-03: golden fixture must verify lease forwarding for `{required_lease_op}`"
        );
    }
}

fn mock_bridge_ctx_failing(scope: SessionScope, err_msg: &'static str) -> ToolContext {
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
fn w4_industrial_shared_validators_cover_all_error_and_happy_branches() {
    use super::moat_w4_industrial::{
        validate_bounded_json_object, validate_opt_chapter_range, validate_opt_multiline,
        validate_opt_single_line, validate_opt_string_list, W4_MAX_CHAPTER_NUM,
    };

    let empty = serde_json::Map::new();
    validate_opt_single_line(&empty, "t", "f", 10).unwrap();
    validate_opt_multiline(&empty, "t", "f", 1, 10).unwrap();
    validate_opt_string_list(&empty, "t", "f", 2, 10, true).unwrap();
    validate_opt_chapter_range(&empty, "t", "range").unwrap();

    // validate_opt_single_line
    let ok_sl = json!({ "f": "hello" }).as_object().unwrap().clone();
    validate_opt_single_line(&ok_sl, "t", "f", 10).unwrap();
    for bad in [
        json!({ "f": 123 }),
        json!({ "f": "" }),
        json!({ "f": "a\nb" }),
        json!({ "f": "12345678901" }),
    ] {
        let err = validate_opt_single_line(bad.as_object().unwrap(), "t", "f", 10).unwrap_err();
        assert_eq!(err.code, INVALID_PARAMS, "bad={bad}");
    }

    // validate_opt_multiline
    let ok_ml = json!({ "f": "a\nb" }).as_object().unwrap().clone();
    validate_opt_multiline(&ok_ml, "t", "f", 1, 10).unwrap();
    for bad in [
        json!({ "f": 123 }),
        json!({ "f": "" }),
        json!({ "f": "a\0b" }),
        json!({ "f": "12345678901" }),
    ] {
        let err = validate_opt_multiline(bad.as_object().unwrap(), "t", "f", 1, 10).unwrap_err();
        assert_eq!(err.code, INVALID_PARAMS, "bad={bad}");
    }

    // validate_opt_string_list (single_line=true and single_line=false)
    let ok_list_sl = json!({ "f": ["a", "b"] }).as_object().unwrap().clone();
    validate_opt_string_list(&ok_list_sl, "t", "f", 2, 10, true).unwrap();
    let ok_list_ml = json!({ "f": ["a\nb"] }).as_object().unwrap().clone();
    validate_opt_string_list(&ok_list_ml, "t", "f", 2, 10, false).unwrap();
    for (bad, single_line) in [
        (json!({ "f": "not-arr" }), true),
        (json!({ "f": ["a", "b", "c"] }), true),
        (json!({ "f": [1] }), true),
        (json!({ "f": ["a\nb"] }), true),
        (json!({ "f": ["a\0b"] }), false),
        (json!({ "f": [""] }), false),
    ] {
        let err = validate_opt_string_list(bad.as_object().unwrap(), "t", "f", 2, 10, single_line)
            .unwrap_err();
        assert_eq!(err.code, INVALID_PARAMS, "bad={bad}");
    }

    // validate_bounded_json_object
    validate_bounded_json_object(&json!({}), "t", "obj", 128, false).unwrap();
    validate_bounded_json_object(&json!({ "a": 1 }), "t", "obj", 128, true).unwrap();
    for (bad, req_non_empty, max_bytes) in [
        (json!("not-obj"), false, 128),
        (json!([1]), false, 128),
        (json!({}), true, 128),
        (json!({ "k": "0123456789abcdef" }), false, 10),
    ] {
        let err =
            validate_bounded_json_object(&bad, "t", "obj", max_bytes, req_non_empty).unwrap_err();
        assert_eq!(err.code, INVALID_PARAMS, "bad={bad}");
    }

    // validate_opt_chapter_range
    for ok_range in [
        json!({ "range": {} }),
        json!({ "range": { "from": 1, "to": 10 } }),
        json!({ "range": { "start": 2, "end": 5 } }),
        json!({ "range": { "fromChapter": 3, "toChapter": 3 } }),
    ] {
        validate_opt_chapter_range(ok_range.as_object().unwrap(), "t", "range").unwrap();
    }
    let huge_pad = "x".repeat(9_000);
    for bad_range in [
        json!({ "range": "not-obj" }),
        json!({ "range": { "pad": huge_pad } }),
        json!({ "range": { "from": 10, "to": 5 } }),
        json!({ "range": { "start": 8, "end": 2 } }),
        json!({ "range": { "fromChapter": 9, "toChapter": 4 } }),
        json!({ "range": { "from": 0 } }),
        json!({ "range": { "to": W4_MAX_CHAPTER_NUM + 1 } }),
    ] {
        let err =
            validate_opt_chapter_range(bad_range.as_object().unwrap(), "t", "range").unwrap_err();
        assert_eq!(err.code, INVALID_PARAMS, "bad={bad_range}");
    }
}

#[tokio::test]
async fn w4_industrial_10_tools_descriptions_and_bridge_error_propagation() {
    let err_ctx = mock_bridge_ctx_failing(SessionScope::Project, "w4 industrial bridge boom");
    let cases: [(&dyn McpTool, Value); 10] = [
        (
            &WorkflowRemasterCampaignTool,
            json!({ "operation": "list" }),
        ),
        (&AuditRemasterQueueTool, json!({})),
        (&AuditReviewLedgerHeatmapTool, json!({})),
        (
            &SnapshotRenameTitlesPreviewTool,
            json!({ "renames": { "1": "第一章" } }),
        ),
        (
            &SnapshotRenameTitlesApplyTool,
            json!({ "confirmToken": "tok-1" }),
        ),
        (&RulesGetCanonicalTermsTool, json!({})),
        (
            &RulesUpsertCanonicalTermsTool,
            json!({ "deleteIds": ["term-1"] }),
        ),
        (
            &RulesManageGlobalAssetsTool,
            json!({
                "operation": "link",
                "category": "shared_world_bible",
                "assetPath": "global/world.json"
            }),
        ),
        (&GateCheckSocialAddressTool, json!({ "chapterNumber": 1 })),
        (&GateCheckZhProofreadTool, json!({ "chapterNumber": 1 })),
    ];

    for (tool, args) in cases {
        assert!(
            !tool.description().trim().is_empty(),
            "{} description must not be empty",
            tool.name()
        );
        let err = tool
            .call(&err_ctx, &args)
            .await
            .expect_err("bridge failure must propagate");
        assert_eq!(err.code, INTERNAL_ERROR, "{} code mismatch", tool.name());
        assert!(
            err.message.contains("w4 industrial bridge boom"),
            "{} unexpected error: {}",
            tool.name(),
            err.message
        );
    }
}

#[tokio::test]
async fn w4_remaster_campaign_validation_and_sha256_normalization() {
    let (ctx, recorded) = mock_bridge_ctx_recording(SessionScope::Project);
    let upper_sha = "A".repeat(64);
    let lower_sha = "a".repeat(64);

    // Happy path: advance + trimmed chapter key + uppercase SHA normalization + full locked facts
    WorkflowRemasterCampaignTool
        .call(
            &ctx,
            &json!({
                "operation": "advance",
                "campaignId": "camp-norm",
                "name": "第二卷精修",
                "chapterNumber": 2,
                "status": "verified",
                "baselineSha256": upper_sha,
                "baselineSha256ByChapter": { " 2 ": upper_sha },
                "statusByChapter": { "2": "verified" },
                "lockedDownstreamFacts": [{
                    "factId": "f-2",
                    "sourceChapter": 1,
                    "referencedByChapters": [5, 8],
                    "anchorText": "黑曜石令\n第二行",
                    "subject": "林舟",
                    "predicate": "持有黑曜石令"
                }],
                "lockedResolvedForeshadowings": [{
                    "foreshadowingId": "fs-2",
                    "name": "古镜之谜",
                    "resolvedChapter": 18
                }]
            }),
        )
        .await
        .expect("advance with normalized sha256 must succeed");
    {
        let calls = recorded.lock().unwrap();
        assert_eq!(calls.len(), 1);
        assert_eq!(calls[0].1["baselineSha256"], json!(lower_sha));
        assert_eq!(calls[0].1["baselineSha256ByChapter"]["2"], json!(lower_sha));
    }

    WorkflowRemasterCampaignTool
        .call(
            &ctx,
            &json!({ "operation": "get", "campaignId": "camp-norm" }),
        )
        .await
        .expect("get operation must succeed");

    // Exhaustive invalid branches for campaign + private validators
    let too_many_facts: Vec<Value> = (0..501)
        .map(|i| {
            json!({
                "factId": format!("f-{i}"),
                "referencedByChapters": [1],
                "anchorText": "a"
            })
        })
        .collect();
    let too_many_fs: Vec<Value> = (0..501)
        .map(|i| {
            json!({
                "foreshadowingId": format!("fs-{i}"),
                "name": "n",
                "resolvedChapter": 1
            })
        })
        .collect();
    let mut too_many_sha_map = serde_json::Map::new();
    let mut too_many_status_map = serde_json::Map::new();
    for i in 1..=1001 {
        too_many_sha_map.insert(i.to_string(), json!(lower_sha));
        too_many_status_map.insert(i.to_string(), json!("pending"));
    }

    let bad_cases = [
        json!("not-object"),
        json!({}),
        json!({ "operation": "delete" }),
        json!({ "operation": "upsert", "campaignId": 123 }),
        json!({ "operation": "upsert", "name": "a\nb" }),
        json!({ "operation": "advance", "status": "bad_status" }),
        json!({ "operation": "upsert", "targetChapters": [0] }),
        json!({ "operation": "upsert", "quotaPerChapter": 0 }),
        json!({ "operation": "upsert", "quotaPerChapter": 51 }),
        json!({ "operation": "advance", "chapterNumber": 0 }),
        json!({ "operation": "advance", "baselineSha256": 123 }),
        json!({ "operation": "advance", "baselineSha256": "short" }),
        // lockedDownstreamFacts
        json!({ "operation": "upsert", "lockedDownstreamFacts": "not-arr" }),
        json!({ "operation": "upsert", "lockedDownstreamFacts": too_many_facts }),
        json!({ "operation": "upsert", "lockedDownstreamFacts": [{ "factId": "f1", "referencedByChapters": [1], "anchorText": "a", "extra": 1 }] }),
        json!({ "operation": "upsert", "lockedDownstreamFacts": [{ "factId": "f1", "referencedByChapters": [], "anchorText": "a" }] }),
        json!({ "operation": "upsert", "lockedDownstreamFacts": [{ "factId": "f1", "referencedByChapters": [1], "anchorText": "a\0b" }] }),
        json!({ "operation": "upsert", "lockedDownstreamFacts": [{ "factId": "f1", "referencedByChapters": [1], "anchorText": "a", "sourceChapter": 0 }] }),
        json!({ "operation": "upsert", "lockedDownstreamFacts": [{ "factId": "f1", "referencedByChapters": [1], "anchorText": "a", "subject": 1 }] }),
        json!({ "operation": "upsert", "lockedDownstreamFacts": [{ "factId": "f1", "referencedByChapters": [1], "anchorText": "a", "predicate": "p\nq" }] }),
        // lockedResolvedForeshadowings
        json!({ "operation": "upsert", "lockedResolvedForeshadowings": "not-arr" }),
        json!({ "operation": "upsert", "lockedResolvedForeshadowings": too_many_fs }),
        json!({ "operation": "upsert", "lockedResolvedForeshadowings": [{ "foreshadowingId": "fs1", "name": "n" }] }),
        json!({ "operation": "upsert", "lockedResolvedForeshadowings": [{ "foreshadowingId": "fs1", "name": "n", "resolvedChapter": 0 }] }),
        json!({ "operation": "upsert", "lockedResolvedForeshadowings": [{ "foreshadowingId": 1, "name": "n", "resolvedChapter": 2 }] }),
        // baselineSha256ByChapter
        json!({ "operation": "upsert", "baselineSha256ByChapter": [] }),
        json!({ "operation": "upsert", "baselineSha256ByChapter": Value::Object(too_many_sha_map) }),
        json!({ "operation": "upsert", "baselineSha256ByChapter": { "0": lower_sha } }),
        json!({ "operation": "upsert", "baselineSha256ByChapter": { "abc": lower_sha } }),
        json!({ "operation": "upsert", "baselineSha256ByChapter": { "1": 123 } }),
        json!({ "operation": "upsert", "baselineSha256ByChapter": { "1": "not-sha" } }),
        // statusByChapter
        json!({ "operation": "upsert", "statusByChapter": [] }),
        json!({ "operation": "upsert", "statusByChapter": Value::Object(too_many_status_map) }),
        json!({ "operation": "upsert", "statusByChapter": { "0": "pending" } }),
        json!({ "operation": "upsert", "statusByChapter": { "abc": "pending" } }),
        json!({ "operation": "upsert", "statusByChapter": { "1": 123 } }),
        json!({ "operation": "upsert", "statusByChapter": { "1": "unknown_status" } }),
    ];

    for bad in bad_cases {
        let err = WorkflowRemasterCampaignTool
            .call(&ctx, &bad)
            .await
            .expect_err("invalid remaster_campaign payload must fail");
        assert_eq!(err.code, INVALID_PARAMS, "bad={bad}");
    }
}

#[tokio::test]
async fn w4_remaster_queue_heatmap_and_rename_titles_validation_branches() {
    let (ctx, _recorded) = mock_bridge_ctx_recording(SessionScope::Project);

    // AuditRemasterQueueTool
    AuditRemasterQueueTool
        .call(&ctx, &json!({}))
        .await
        .expect("empty remaster_queue must succeed");
    for bad in [
        json!({ "extra": 1 }),
        json!({ "campaignId": 123 }),
        json!({ "status": "" }),
        json!({ "limit": 0 }),
        json!({ "limit": 501 }),
        json!({ "offset": -1 }),
        json!({ "offset": 100_001 }),
    ] {
        let err = AuditRemasterQueueTool.call(&ctx, &bad).await.unwrap_err();
        assert_eq!(err.code, INVALID_PARAMS, "queue bad={bad}");
    }

    // AuditReviewLedgerHeatmapTool
    for caliber in ["chief_editor", "self_check", "cold_blind_hetero"] {
        AuditReviewLedgerHeatmapTool
            .call(
                &ctx,
                &json!({
                    "caliber": caliber,
                    "campaignId": "camp-1",
                    "topLowCount": 10,
                    "chapterRange": { "start": 1, "end": 10 }
                }),
            )
            .await
            .expect("valid heatmap must succeed");
    }
    for bad in [
        json!({ "extra": 1 }),
        json!({ "caliber": "invalid" }),
        json!({ "campaignId": 123 }),
        json!({ "topLowCount": 0 }),
        json!({ "topLowCount": 201 }),
        json!({ "chapterRange": "bad" }),
        json!({ "chapterRange": { "from": 5, "to": 1 } }),
    ] {
        let err = AuditReviewLedgerHeatmapTool
            .call(&ctx, &bad)
            .await
            .unwrap_err();
        assert_eq!(err.code, INVALID_PARAMS, "heatmap bad={bad}");
    }

    // SnapshotRenameTitlesPreviewTool
    let mut too_many_renames = serde_json::Map::new();
    for i in 1..=501 {
        too_many_renames.insert(i.to_string(), json!("标题"));
    }
    let overlong_title = "标".repeat(201);
    for bad in [
        json!({}),
        json!({ "renames": "not-obj" }),
        json!({ "renames": {} }),
        json!({ "renames": Value::Object(too_many_renames) }),
        json!({ "renames": { "0": "标题" } }),
        json!({ "renames": { "abc": "标题" } }),
        json!({ "renames": { "100001": "标题" } }),
        json!({ "renames": { "1": 123 } }),
        json!({ "renames": { "1": "" } }),
        json!({ "renames": { "1": "第一行\n第二行" } }),
        json!({ "renames": { "1": overlong_title } }),
        json!({ "renames": { "1": "标题" }, "updateH1": "yes" }),
        json!({ "renames": { "1": "标题" }, "auditTitles": 1 }),
    ] {
        let err = SnapshotRenameTitlesPreviewTool
            .call(&ctx, &bad)
            .await
            .unwrap_err();
        assert_eq!(err.code, INVALID_PARAMS, "rename_preview bad={bad}");
    }

    // SnapshotRenameTitlesApplyTool
    let overlong_token = "t".repeat(257);
    for bad in [
        json!({}),
        json!({ "confirmToken": 123 }),
        json!({ "confirmToken": "" }),
        json!({ "confirmToken": "tok\n1" }),
        json!({ "confirmToken": overlong_token }),
        json!({ "confirmToken": "tok-1", "extra": 1 }),
    ] {
        let err = SnapshotRenameTitlesApplyTool
            .call(&ctx, &bad)
            .await
            .unwrap_err();
        assert_eq!(err.code, INVALID_PARAMS, "rename_apply bad={bad}");
    }
}

#[tokio::test]
async fn w4_terms_global_assets_and_gates_validation_branches() {
    use super::moat_w4_industrial::W4_MAX_OBJECT_BYTES;

    let (ctx, _recorded) = mock_bridge_ctx_recording(SessionScope::Project);

    // RulesGetCanonicalTermsTool
    RulesGetCanonicalTermsTool
        .call(&ctx, &json!({}))
        .await
        .expect("empty get_canonical_terms must succeed");
    for bad in [
        json!({ "extra": 1 }),
        json!({ "category": 123 }),
        json!({ "category": "" }),
        json!({ "keyword": "a\nb" }),
    ] {
        let err = RulesGetCanonicalTermsTool
            .call(&ctx, &bad)
            .await
            .unwrap_err();
        assert_eq!(err.code, INVALID_PARAMS, "get_terms bad={bad}");
    }

    // RulesUpsertCanonicalTermsTool
    RulesUpsertCanonicalTermsTool
        .call(
            &ctx,
            &json!({ "terms": [{ "id": "t1" }], "mode": "replace", "deleteIds": ["t0"] }),
        )
        .await
        .expect("valid replace upsert_canonical_terms must succeed");
    let too_many_terms: Vec<Value> = (0..501).map(|i| json!({ "id": i })).collect();
    let oversized_terms = json!({
        "terms": [{ "body": "a".repeat(W4_MAX_OBJECT_BYTES + 1024) }]
    });
    for bad in [
        json!({}),
        json!({ "terms": "not-arr" }),
        json!({ "terms": too_many_terms }),
        json!({ "terms": ["not-obj"] }),
        oversized_terms,
        json!({ "deleteIds": "not-arr" }),
        json!({ "deleteIds": [123] }),
        json!({ "deleteIds": [""] }),
        json!({ "terms": [{ "id": "t1" }], "mode": "overwrite" }),
    ] {
        let err = RulesUpsertCanonicalTermsTool
            .call(&ctx, &bad)
            .await
            .unwrap_err();
        assert_eq!(err.code, INVALID_PARAMS, "upsert_terms bad={bad}");
    }

    // RulesManageGlobalAssetsTool
    RulesManageGlobalAssetsTool
        .call(
            &ctx,
            &json!({
                "operation": "link",
                "category": "authority_dictionary",
                "assetPath": "global/dict.json"
            }),
        )
        .await
        .expect("valid link must succeed");
    for bad in [
        json!({}),
        json!({ "operation": "promote" }),
        json!({ "operation": "delete", "category": "anti_ai_lexicon" }),
        json!({ "operation": "link", "category": "unknown_cat", "assetPath": "a" }),
        json!({ "operation": "link", "category": "anti_ai_lexicon" }),
        json!({ "operation": "promote", "category": "shared_world_bible", "title": "t", "payload": {} }),
        json!({ "operation": "promote", "category": "shared_world_bible", "assetId": "a1", "payload": {} }),
        json!({ "operation": "promote", "category": "shared_world_bible", "assetId": "a1", "title": "t" }),
        json!({ "operation": "promote", "category": "shared_world_bible", "assetId": "a1", "title": "t", "payload": "not-obj" }),
        json!({ "operation": "link", "category": "anti_ai_lexicon", "assetPath": 123 }),
    ] {
        let err = RulesManageGlobalAssetsTool
            .call(&ctx, &bad)
            .await
            .unwrap_err();
        assert_eq!(err.code, INVALID_PARAMS, "global_assets bad={bad}");
    }

    // GateCheckSocialAddressTool
    GateCheckSocialAddressTool
        .call(
            &ctx,
            &json!({
                "draftId": "draft_sa_1",
                "chapterNumber": 4,
                "text": "“师兄请留步。”\n“无妨。”",
                "context": "private"
            }),
        )
        .await
        .expect("valid social_address must succeed");
    for bad in [
        json!({ "extra": 1 }),
        json!({ "draftId": 123 }),
        json!({ "draftId": "../bad" }),
        json!({ "text": 123 }),
        json!({ "text": "" }),
        json!({ "text": "a\0b" }),
        json!({ "chapterNumber": 0 }),
        json!({ "context": "secret" }),
    ] {
        let err = GateCheckSocialAddressTool
            .call(&ctx, &bad)
            .await
            .unwrap_err();
        assert_eq!(err.code, INVALID_PARAMS, "social_address bad={bad}");
    }

    // GateCheckZhProofreadTool
    GateCheckZhProofreadTool
        .call(
            &ctx,
            &json!({
                "draftId": "draft_zh_1",
                "chapterNumber": 4,
                "text": "林舟推门而入，见烛火微明。",
                "enableRules": ["punctuation", "homophone"],
                "eraPack": "historical"
            }),
        )
        .await
        .expect("valid zh_proofread must succeed");
    let too_many_rules: Vec<Value> = (0..101).map(|i| json!(format!("r-{i}"))).collect();
    for bad in [
        json!({ "extra": 1 }),
        json!({ "draftId": 123 }),
        json!({ "draftId": "../bad" }),
        json!({ "text": 123 }),
        json!({ "text": "" }),
        json!({ "text": "a\0b" }),
        json!({ "enableRules": "bad" }),
        json!({ "enableRules": too_many_rules }),
        json!({ "enableRules": [1] }),
        json!({ "enableRules": ["a\nb"] }),
        json!({ "eraPack": 123 }),
        json!({ "eraPack": "" }),
        json!({ "chapterNumber": 0 }),
    ] {
        let err = GateCheckZhProofreadTool.call(&ctx, &bad).await.unwrap_err();
        assert_eq!(err.code, INVALID_PARAMS, "zh_proofread bad={bad}");
    }
}
