// Copyright (c) 2026 Niko Buddy Contributors. MIT License.
// SPDX-License-Identifier: MIT

use std::sync::{Arc, Mutex};

use tempfile::TempDir;

use super::*;
use crate::mcp_server::protocol::{INTERNAL_ERROR, INVALID_PARAMS};
use crate::mcp_server::session::ToolProfile;
use crate::mcp_server::state_bridge::{BridgeOutcome, StateBridgeState};
use crate::mcp_server::tools::steward_ops_nav::OpsCreateBackupTool;

type RecordedCalls = Arc<Mutex<Vec<(String, Option<Value>)>>>;

fn ctx_with_mock_bridge(
    project_path: String,
    handler: impl Fn(&str, Option<&Value>) -> BridgeOutcome + Send + Sync + 'static,
) -> (ToolContext, RecordedCalls) {
    let calls: RecordedCalls = Arc::new(Mutex::new(Vec::new()));
    let calls_ref = Arc::clone(&calls);
    let bridge = StateBridgeState::new();
    let bridge_clone = bridge.clone();
    let mut ctx = ToolContext::for_test();
    ctx.bridge = bridge;
    ctx.emit_event = Some(Arc::new(move |_event, payload| {
        let id = payload["id"]
            .as_str()
            .expect("bridge request id")
            .to_string();
        let op = payload["op"].as_str().unwrap_or("").to_string();
        let params = payload.get("params").cloned();
        calls_ref.lock().unwrap().push((op.clone(), params.clone()));
        let outcome = if op == "project" {
            BridgeOutcome {
                ok: true,
                value: Some(json!({ "projectPath": project_path })),
                error: None,
            }
        } else {
            handler(&op, params.as_ref())
        };
        assert!(bridge_clone.resolve(&id, outcome));
        Ok(())
    }));
    (ctx, calls)
}

fn ctx_with_failing_bridge(err_msg: &'static str) -> ToolContext {
    let (ctx, _) = ctx_with_mock_bridge(String::new(), move |_op, _params| BridgeOutcome {
        ok: false,
        value: None,
        error: Some(err_msg.to_string()),
    });
    ctx
}

#[test]
fn governance_ops_scopes_and_profile_isolation_hold() {
    assert_eq!(DraftArchiveTool.required_scope(), SessionScope::Project);
    assert_eq!(
        ProjectionRebuildCommunitySummaryTool.required_scope(),
        SessionScope::Project
    );
    assert_eq!(
        ProjectionRetryFailedTool.required_scope(),
        SessionScope::Project
    );
    assert_eq!(ProposalsListTool.required_scope(), SessionScope::Read);
    assert_eq!(ProposalsResolveTool.required_scope(), SessionScope::Project);
    assert_eq!(
        EntityMergeAliasesTool.required_scope(),
        SessionScope::Project
    );
    assert_eq!(AuditListChaseDebtsTool.required_scope(), SessionScope::Read);
    assert_eq!(
        AuditResolveChaseDebtTool.required_scope(),
        SessionScope::Project
    );
    assert_eq!(
        SnapshotPruneOrphansTool.required_scope(),
        SessionScope::Project
    );
    assert_eq!(OpsCreateBackupTool.required_scope(), SessionScope::Project);

    // Reviewer 只读隔离：只能看到 audit.read，绝不可接触写工具
    assert!(ToolProfile::Reviewer.allows("audit.read"));
    assert!(!ToolProfile::Reviewer.allows("draft.archive"));
    assert!(!ToolProfile::Reviewer.allows("snapshot.maintenance"));
    assert!(!ToolProfile::Reviewer.allows("audit.resolve"));
    assert!(!ToolProfile::Reviewer.allows("ops.create_backup"));

    // WriterSub 可用全部治理工具；Architect 可用共享治理工具（不含 draft.archive）
    for name in [
        "draft.archive",
        "snapshot.maintenance",
        "audit.read",
        "audit.resolve",
        "ops.create_backup",
    ] {
        assert!(ToolProfile::WriterSub.allows(name));
    }
    assert!(!ToolProfile::Architect.allows("draft.archive"));
    assert!(ToolProfile::Architect.allows("snapshot.maintenance"));
    assert!(ToolProfile::Architect.allows("audit.read"));
    assert!(ToolProfile::Architect.allows("audit.resolve"));
    assert!(ToolProfile::Architect.allows("ops.create_backup"));
}

#[tokio::test]
async fn issue_87_backup_and_orphan_prune_validate_params_strictly() {
    let bare = ToolContext::for_test();
    for bad in [json!({ "dryRun": "yes" }), json!({ "unknown": true })] {
        let err = SnapshotPruneOrphansTool
            .call(&bare, &bad)
            .await
            .unwrap_err();
        assert_eq!(err.code, INVALID_PARAMS, "bad={bad}");
    }
    for bad in [
        json!({ "reason": 123 }),
        json!({ "reason": "   " }),
        json!({ "reason": "bad\nline" }),
        json!({ "unknown": true }),
    ] {
        let err = OpsCreateBackupTool.call(&bare, &bad).await.unwrap_err();
        assert_eq!(err.code, INVALID_PARAMS, "bad={bad}");
    }
}

#[tokio::test]
async fn issue_70_72_and_81_tools_validate_params_strictly() {
    let bare = ToolContext::for_test();
    for bad in [
        json!({ "chapterNumber": 0 }),
        json!({ "projection": "INVALID-UPPER" }),
        json!({ "dryRun": "yes" }),
    ] {
        let err = ProjectionRetryFailedTool
            .call(&bare, &bad)
            .await
            .unwrap_err();
        assert_eq!(err.code, INVALID_PARAMS, "bad={bad}");
    }

    for bad in [
        json!({}),
        json!({ "canonicalName": "周守业", "aliasNames": [] }),
        json!({ "canonicalName": "周守业", "aliasNames": ["周守业"] }),
        json!({ "canonicalName": "周守业", "aliasNames": ["周执事"], "entityType": "invalid" }),
    ] {
        let err = EntityMergeAliasesTool.call(&bare, &bad).await.unwrap_err();
        assert_eq!(err.code, INVALID_PARAMS, "bad={bad}");
    }

    for bad in [
        json!({ "status": "unknown" }),
        json!({ "limit": 0 }),
        json!({ "currentChapter": 0 }),
    ] {
        let err = AuditListChaseDebtsTool.call(&bare, &bad).await.unwrap_err();
        assert_eq!(err.code, INVALID_PARAMS, "bad={bad}");
    }

    for bad in [
        json!({}),
        json!({ "debtId": "d1", "resolution": "overdue", "reason": "bad" }),
        json!({ "debtId": "d1", "resolution": "paid", "reason": "   " }),
        json!({ "debtId": "d1", "resolution": "written_off", "reason": "ok", "chapter": 0 }),
    ] {
        let err = AuditResolveChaseDebtTool
            .call(&bare, &bad)
            .await
            .unwrap_err();
        assert_eq!(err.code, INVALID_PARAMS, "bad={bad}");
    }
}

#[test]
fn all_governance_ops_tools_expose_metadata_and_schemas() {
    let tools: [(&dyn McpTool, &str, SessionScope, bool); 9] = [
        (
            &DraftArchiveTool,
            "draft.archive",
            SessionScope::Project,
            true,
        ),
        (
            &ProjectionRebuildCommunitySummaryTool,
            "projection.rebuild_community_summary",
            SessionScope::Project,
            true,
        ),
        (
            &ProjectionRetryFailedTool,
            "projection.retry_failed",
            SessionScope::Project,
            true,
        ),
        (
            &ProposalsListTool,
            "proposals.list",
            SessionScope::Read,
            false,
        ),
        (
            &ProposalsResolveTool,
            "proposals.resolve",
            SessionScope::Project,
            true,
        ),
        (
            &EntityMergeAliasesTool,
            "entity.merge_aliases",
            SessionScope::Project,
            true,
        ),
        (
            &AuditListChaseDebtsTool,
            "audit.list_chase_debts",
            SessionScope::Read,
            false,
        ),
        (
            &AuditResolveChaseDebtTool,
            "audit.resolve_chase_debt",
            SessionScope::Project,
            true,
        ),
        (
            &SnapshotPruneOrphansTool,
            "snapshot.prune_orphans",
            SessionScope::Project,
            true,
        ),
    ];

    for (tool, expected_name, expected_scope, has_lease) in tools {
        assert_eq!(tool.name(), expected_name);
        assert!(
            !tool.description().is_empty(),
            "empty desc for {expected_name}"
        );
        assert_eq!(tool.required_scope(), expected_scope);
        let schema = tool.input_schema();
        assert_eq!(schema["type"], json!("object"));
        assert_eq!(schema["additionalProperties"], json!(false));
        let props = schema["properties"].as_object().expect("properties object");
        assert_eq!(
            props.contains_key("leaseHolder"),
            has_lease,
            "leaseHolder mismatch for {expected_name}"
        );
        assert_eq!(
            props.contains_key("leaseEtag"),
            has_lease,
            "leaseEtag mismatch for {expected_name}"
        );
    }

    assert_eq!(
        ProposalsResolveTool.input_schema()["required"],
        json!(["action"])
    );
    assert_eq!(
        EntityMergeAliasesTool.input_schema()["required"],
        json!(["canonicalName", "aliasNames"])
    );
    assert_eq!(
        AuditResolveChaseDebtTool.input_schema()["required"],
        json!(["debtId", "resolution", "reason"])
    );
}

#[tokio::test]
async fn draft_archive_validates_all_param_error_branches() {
    let bare = ToolContext::for_test();
    let too_many_ids: Vec<String> = (0..101).map(|i| format!("draft_{i}")).collect();

    for bad in [
        json!("not-object"),
        json!([]),
        json!({}),
        json!({ "unknownField": true }),
        json!({ "draftId": 123 }),
        json!({ "draftId": "" }),
        json!({ "draftId": "../escape" }),
        json!({ "draftId": "bad id" }),
        json!({ "draftIds": "draft_1" }),
        json!({ "draftIds": [] }),
        json!({ "draftIds": too_many_ids }),
        json!({ "draftIds": [123] }),
        json!({ "draftIds": ["draft_ok", "bad/id"] }),
        json!({ "archiveStale": "true" }),
        json!({ "archiveStale": false }),
        json!({ "cleanupOrphanStagedSnapshots": 1 }),
        json!({ "cleanupOrphanStagedSnapshots": false }),
        json!({ "archiveStale": false, "cleanupOrphanStagedSnapshots": false }),
        json!({ "draftId": "draft_1", "archiveObsoleteForFormalChapters": "yes" }),
        json!({ "draftId": "draft_1", "force": 1 }),
        json!({ "archiveStale": true, "keepLatestPerChapter": "2" }),
        json!({ "archiveStale": true, "keepLatestPerChapter": -1 }),
        json!({ "archiveStale": true, "keepLatestPerChapter": 0 }),
        json!({ "archiveStale": true, "keepLatestPerChapter": 6 }),
        json!({ "draftId": "draft_1", "leaseHolder": 99 }),
        json!({ "draftId": "draft_1", "leaseEtag": "   " }),
    ] {
        let err = DraftArchiveTool.call(&bare, &bad).await.unwrap_err();
        assert_eq!(err.code, INVALID_PARAMS, "bad={bad}");
    }
}

#[tokio::test]
async fn draft_archive_happy_paths_audit_trail_and_error_paths() {
    let tmp = TempDir::new().unwrap();
    let proj = tmp.path().to_string_lossy().to_string();

    // 1) 正常路径：覆盖 archiveStale / draftId / draftIds / cleanupOrphanStagedSnapshots 四种选择器与 archivedCount 有/无分支
    let (ctx, calls) = ctx_with_mock_bridge(proj.clone(), |op, params| {
        assert_eq!(op, "draft-archive");
        let is_stale = params
            .and_then(|p| p.get("archiveStale"))
            .and_then(Value::as_bool)
            == Some(true);
        let value = if is_stale {
            json!({ "ok": true, "archivedCount": 4, "seen": params })
        } else {
            json!({ "ok": true, "seen": params })
        };
        BridgeOutcome {
            ok: true,
            value: Some(value),
            error: None,
        }
    });

    let res_stale = DraftArchiveTool
        .call(
            &ctx,
            &json!({
                "archiveStale": true,
                "archiveObsoleteForFormalChapters": false,
                "keepLatestPerChapter": 3
            }),
        )
        .await
        .expect("archiveStale ok");
    assert_eq!(res_stale["archivedCount"], json!(4));

    let res_single = DraftArchiveTool
        .call(&ctx, &json!({ "draftId": "draft_ch01_v2", "force": true }))
        .await
        .expect("single draftId ok");
    assert_eq!(res_single["ok"], json!(true));

    let res_batch = DraftArchiveTool
        .call(
            &ctx,
            &json!({
                "draftIds": ["draft_a", "draft_b"],
                "keepLatestPerChapter": 5,
                "leaseHolder": "writer-1",
                "leaseEtag": "etag-9"
            }),
        )
        .await
        .expect("batch draftIds ok");
    assert_eq!(res_batch["seen"]["leaseHolder"], json!("writer-1"));

    let res_orphan = DraftArchiveTool
        .call(&ctx, &json!({ "cleanupOrphanStagedSnapshots": true }))
        .await
        .expect("cleanupOrphanStagedSnapshots ok");
    assert_eq!(res_orphan["ok"], json!(true));

    let archive_ops = {
        let recorded = calls.lock().unwrap();
        recorded
            .iter()
            .filter(|(op, _)| op == "draft-archive")
            .count()
    };
    assert_eq!(archive_ops, 4);

    let audit_path = tmp
        .path()
        .join(".novel")
        .join("audit")
        .join("external-writes.jsonl");
    let audit_text = std::fs::read_to_string(&audit_path).expect("audit log written");
    assert!(audit_text.contains("\"tool\":\"draft.archive\""));
    assert!(audit_text.contains("\"kind\":\"draft_archive_intent\""));
    assert!(audit_text.contains("\"kind\":\"draft_archive_done\""));
    assert!(audit_text.contains("\"path\":\"archive_stale\""));
    assert!(audit_text.contains("\"after_hash\":\"archived=4\""));
    assert!(audit_text.contains("\"path\":\"draft_ch01_v2\""));
    assert!(audit_text.contains("\"path\":\"batch_drafts\""));

    // 2) 错误路径：无桥接上下文导致 project_path 失败
    let bare = ToolContext::for_test();
    let err_no_bridge = DraftArchiveTool
        .call(&bare, &json!({ "draftId": "draft_1" }))
        .await
        .unwrap_err();
    assert_eq!(err_no_bridge.code, INTERNAL_ERROR);

    // 3) 错误路径：不存在的项目路径导致审计写前校验失败
    let missing_proj = tmp
        .path()
        .join("does-not-exist-subdir")
        .to_string_lossy()
        .to_string();
    let (ctx_bad_proj, _) = ctx_with_mock_bridge(missing_proj, |_op, _params| BridgeOutcome {
        ok: true,
        value: Some(json!({ "ok": true })),
        error: None,
    });
    let err_bad_proj = DraftArchiveTool
        .call(&ctx_bad_proj, &json!({ "draftId": "draft_1" }))
        .await
        .unwrap_err();
    assert_eq!(err_bad_proj.code, INTERNAL_ERROR);

    // 4) 错误路径：bridge_query 返回失败
    let (ctx_bridge_err, _) = ctx_with_mock_bridge(proj, |_op, _params| BridgeOutcome {
        ok: false,
        value: None,
        error: Some("archive bridge failed".to_string()),
    });
    let err_bridge = DraftArchiveTool
        .call(&ctx_bridge_err, &json!({ "draftId": "draft_1" }))
        .await
        .unwrap_err();
    assert_eq!(err_bridge.code, INTERNAL_ERROR);
    assert!(err_bridge.message.contains("archive bridge failed"));
}

#[tokio::test]
async fn projection_rebuild_community_summary_validation_happy_and_bridge_error() {
    let bare = ToolContext::for_test();
    let too_long_model = "m".repeat(201);
    for bad in [
        json!("not-object"),
        json!({ "unknown": 1 }),
        json!({ "model": 123 }),
        json!({ "model": "   " }),
        json!({ "model": "bad\0model" }),
        json!({ "model": too_long_model }),
        json!({ "chapterNumber": "1" }),
        json!({ "chapterNumber": -1 }),
        json!({ "chapterNumber": 0 }),
        json!({ "chapterNumber": 100_001 }),
    ] {
        let err = ProjectionRebuildCommunitySummaryTool
            .call(&bare, &bad)
            .await
            .unwrap_err();
        assert_eq!(err.code, INVALID_PARAMS, "bad={bad}");
    }

    let (ctx, calls) = ctx_with_mock_bridge(String::new(), |op, params| {
        assert_eq!(op, "projection-rebuild-community-summary");
        BridgeOutcome {
            ok: true,
            value: Some(json!({ "ok": true, "params": params })),
            error: None,
        }
    });

    assert!(ProjectionRebuildCommunitySummaryTool
        .call(&ctx, &json!({}))
        .await
        .is_ok());
    let max_model = "m".repeat(200);
    let out = ProjectionRebuildCommunitySummaryTool
        .call(
            &ctx,
            &json!({
                "model": max_model,
                "chapterNumber": 100_000,
                "leaseHolder": "architect-1",
                "leaseEtag": "etag-1"
            }),
        )
        .await
        .expect("rebuild ok");
    assert_eq!(out["params"]["chapterNumber"], json!(100_000));
    assert_eq!(calls.lock().unwrap().len(), 2);

    let err_ctx = ctx_with_failing_bridge("rebuild community failed");
    let err = ProjectionRebuildCommunitySummaryTool
        .call(
            &err_ctx,
            &json!({ "model": "openai/gpt-4o", "chapterNumber": 1 }),
        )
        .await
        .unwrap_err();
    assert_eq!(err.code, INTERNAL_ERROR);
    assert!(err.message.contains("rebuild community failed"));
}

#[tokio::test]
async fn projection_retry_failed_validation_happy_and_bridge_error() {
    let bare = ToolContext::for_test();
    let too_long_proj = "a".repeat(65);
    for bad in [
        json!(123),
        json!({ "unknown": true }),
        json!({ "chapterNumber": 0 }),
        json!({ "chapterNumber": 100_001 }),
        json!({ "chapterNumber": "5" }),
        json!({ "dryRun": 1 }),
        json!({ "projection": 123 }),
        json!({ "projection": "   " }),
        json!({ "projection": too_long_proj }),
        json!({ "projection": "bad-dash" }),
        json!({ "projection": "BadUpper" }),
    ] {
        let err = ProjectionRetryFailedTool
            .call(&bare, &bad)
            .await
            .unwrap_err();
        assert_eq!(err.code, INVALID_PARAMS, "bad={bad}");
    }

    let (ctx, calls) = ctx_with_mock_bridge(String::new(), |op, params| {
        assert_eq!(op, "projection-retry-failed");
        BridgeOutcome {
            ok: true,
            value: Some(json!({ "healed": 2, "params": params })),
            error: None,
        }
    });

    assert!(ProjectionRetryFailedTool
        .call(&ctx, &json!({}))
        .await
        .is_ok());
    let max_proj = "p".repeat(64);
    let out = ProjectionRetryFailedTool
        .call(
            &ctx,
            &json!({
                "chapterNumber": 12,
                "projection": max_proj,
                "dryRun": true,
                "leaseHolder": "writer-2"
            }),
        )
        .await
        .expect("retry_failed ok");
    assert_eq!(out["healed"], json!(2));
    assert_eq!(out["params"]["dryRun"], json!(true));
    assert_eq!(calls.lock().unwrap().len(), 2);

    let err_ctx = ctx_with_failing_bridge("retry failed bridge err");
    let err = ProjectionRetryFailedTool
        .call(&err_ctx, &json!({ "projection": "community_summary" }))
        .await
        .unwrap_err();
    assert_eq!(err.code, INTERNAL_ERROR);
    assert!(err.message.contains("retry failed bridge err"));
}

#[tokio::test]
async fn proposals_list_validation_happy_and_bridge_error() {
    let bare = ToolContext::for_test();
    for bad in [
        json!("bad"),
        json!({ "unknown": true }),
        json!({ "leaseHolder": "not-allowed-on-read" }),
        json!({ "status": 123 }),
        json!({ "status": "invalid" }),
        json!({ "chapterNumber": "1" }),
        json!({ "chapterNumber": 0 }),
        json!({ "chapterNumber": 100_001 }),
        json!({ "limit": "10" }),
        json!({ "limit": 0 }),
        json!({ "limit": 201 }),
    ] {
        let err = ProposalsListTool.call(&bare, &bad).await.unwrap_err();
        assert_eq!(err.code, INVALID_PARAMS, "bad={bad}");
    }

    let (ctx, calls) = ctx_with_mock_bridge(String::new(), |op, params| {
        assert_eq!(op, "proposals-list");
        BridgeOutcome {
            ok: true,
            value: Some(json!({ "items": [], "params": params })),
            error: None,
        }
    });

    for valid in [
        json!({}),
        json!({ "status": "pending_review", "chapterNumber": 1, "limit": 1 }),
        json!({ "status": "reviewed", "chapterNumber": 100_000, "limit": 200 }),
        json!({ "status": "all" }),
    ] {
        let out = ProposalsListTool
            .call(&ctx, &valid)
            .await
            .expect("proposals.list ok");
        assert_eq!(out["items"], json!([]));
    }
    assert_eq!(calls.lock().unwrap().len(), 4);

    let err_ctx = ctx_with_failing_bridge("proposals list err");
    let err = ProposalsListTool
        .call(&err_ctx, &json!({}))
        .await
        .unwrap_err();
    assert_eq!(err.code, INTERNAL_ERROR);
    assert!(err.message.contains("proposals list err"));
}

#[tokio::test]
async fn proposals_resolve_validation_happy_and_bridge_error() {
    let bare = ToolContext::for_test();
    let too_many_ids: Vec<String> = (0..201).map(|i| format!("prop_{i}")).collect();
    let too_long_id = "i".repeat(161);
    let too_long_reason = "r".repeat(301);

    for bad in [
        json!("bad"),
        json!({}),
        json!({ "action": null }),
        json!({ "action": 123 }),
        json!({ "action": "delete" }),
        json!({ "action": "prune", "unknown": true }),
        json!({ "action": "accept" }),
        json!({ "action": "accept", "acceptAllPending": false }),
        json!({ "action": "reject" }),
        json!({ "action": "reject", "rejectAllPending": false }),
        json!({ "action": "accept", "ids": "prop_1" }),
        json!({ "action": "accept", "ids": [] }),
        json!({ "action": "accept", "ids": too_many_ids }),
        json!({ "action": "accept", "ids": [123] }),
        json!({ "action": "accept", "ids": ["   "] }),
        json!({ "action": "accept", "ids": ["prop\0bad"] }),
        json!({ "action": "accept", "ids": [too_long_id] }),
        json!({ "action": "accept", "acceptAllPending": "yes" }),
        json!({ "action": "reject", "rejectAllPending": 1 }),
        json!({ "action": "prune", "keepLatestReviewed": "0" }),
        json!({ "action": "prune", "keepLatestReviewed": -1 }),
        json!({ "action": "prune", "keepLatestReviewed": 201 }),
        json!({ "action": "reject", "ids": ["p1"], "rejectionReason": 123 }),
        json!({ "action": "reject", "ids": ["p1"], "rejectionReason": "bad\0reason" }),
        json!({ "action": "reject", "ids": ["p1"], "rejectionReason": too_long_reason }),
    ] {
        let err = ProposalsResolveTool.call(&bare, &bad).await.unwrap_err();
        assert_eq!(err.code, INVALID_PARAMS, "bad={bad}");
    }

    let (ctx, calls) = ctx_with_mock_bridge(String::new(), |op, params| {
        assert_eq!(op, "proposals-resolve");
        BridgeOutcome {
            ok: true,
            value: Some(json!({ "resolved": true, "params": params })),
            error: None,
        }
    });

    let max_reason = "r".repeat(300);
    for valid in [
        json!({ "action": "accept", "ids": ["p1", "p2"] }),
        json!({ "action": "accept", "acceptAllPending": true }),
        json!({ "action": "reject", "ids": ["p3"], "rejectionReason": "off-tone" }),
        json!({ "action": "reject", "rejectAllPending": true, "rejectionReason": max_reason }),
        json!({ "action": "prune", "keepLatestReviewed": 0 }),
        json!({ "action": "prune", "ids": ["p4"], "keepLatestReviewed": 200, "leaseHolder": "w1" }),
    ] {
        let out = ProposalsResolveTool
            .call(&ctx, &valid)
            .await
            .expect("proposals.resolve ok");
        assert_eq!(out["resolved"], json!(true));
    }
    assert_eq!(calls.lock().unwrap().len(), 6);

    let err_ctx = ctx_with_failing_bridge("proposals resolve err");
    let err = ProposalsResolveTool
        .call(&err_ctx, &json!({ "action": "prune" }))
        .await
        .unwrap_err();
    assert_eq!(err.code, INTERNAL_ERROR);
    assert!(err.message.contains("proposals resolve err"));
}

#[tokio::test]
async fn entity_merge_aliases_validation_happy_and_bridge_error() {
    let bare = ToolContext::for_test();
    let too_many_aliases: Vec<String> = (0..31).map(|i| format!("alias_{i}")).collect();
    let too_long_name = "名".repeat(81);

    for bad in [
        json!("bad"),
        json!({}),
        json!({ "canonicalName": "周守业" }),
        json!({ "canonicalName": "周守业", "aliasNames": null }),
        json!({ "canonicalName": "   ", "aliasNames": ["周执事"] }),
        json!({ "canonicalName": too_long_name, "aliasNames": ["周执事"] }),
        json!({ "canonicalName": "周守业", "aliasNames": "周执事" }),
        json!({ "canonicalName": "周守业", "aliasNames": [] }),
        json!({ "canonicalName": "周守业", "aliasNames": [" 周守业 "] }),
        json!({ "canonicalName": "周守业", "aliasNames": too_many_aliases }),
        json!({ "canonicalName": "周守业", "aliasNames": ["周执事"], "entityType": "unknown" }),
        json!({ "canonicalName": "周守业", "aliasNames": ["周执事"], "archiveAliasPages": "yes" }),
        json!({ "canonicalName": "周守业", "aliasNames": ["周执事"], "extra": 1 }),
    ] {
        let err = EntityMergeAliasesTool.call(&bare, &bad).await.unwrap_err();
        assert_eq!(err.code, INVALID_PARAMS, "bad={bad}");
    }

    let (ctx, calls) = ctx_with_mock_bridge(String::new(), |op, params| {
        assert_eq!(op, "entity-merge-aliases");
        BridgeOutcome {
            ok: true,
            value: Some(json!({ "merged": 1, "params": params })),
            error: None,
        }
    });

    for entity_type in [
        "character",
        "location",
        "organization",
        "faction",
        "item",
        "event",
        "concept",
    ] {
        let out = EntityMergeAliasesTool
            .call(
                &ctx,
                &json!({
                    "canonicalName": "青云宗",
                    "aliasNames": ["青云派"],
                    "entityType": entity_type,
                    "archiveAliasPages": false
                }),
            )
            .await
            .expect("entity.merge_aliases ok");
        assert_eq!(out["merged"], json!(1));
    }
    assert!(EntityMergeAliasesTool
        .call(
            &ctx,
            &json!({
                "canonicalName": "周守业",
                "aliasNames": ["周执事", "老周"],
                "archiveAliasPages": true,
                "leaseHolder": "arch-1",
                "leaseEtag": "etag-2"
            })
        )
        .await
        .is_ok());
    assert_eq!(calls.lock().unwrap().len(), 8);

    let err_ctx = ctx_with_failing_bridge("merge aliases err");
    let err = EntityMergeAliasesTool
        .call(
            &err_ctx,
            &json!({ "canonicalName": "周守业", "aliasNames": ["周执事"] }),
        )
        .await
        .unwrap_err();
    assert_eq!(err.code, INTERNAL_ERROR);
    assert!(err.message.contains("merge aliases err"));
}

#[tokio::test]
async fn audit_chase_debts_and_snapshot_prune_happy_and_error_paths() {
    let bare = ToolContext::for_test();
    let too_long_id = "d".repeat(161);
    let too_long_reason = "r".repeat(301);

    for bad in [
        json!("bad"),
        json!({ "unknown": true }),
        json!({ "status": "bad" }),
        json!({ "currentChapter": 100_001 }),
        json!({ "limit": 201 }),
    ] {
        assert_eq!(
            AuditListChaseDebtsTool
                .call(&bare, &bad)
                .await
                .unwrap_err()
                .code,
            INVALID_PARAMS,
            "bad={bad}"
        );
    }

    for bad in [
        json!("bad"),
        json!({ "debtId": "  ", "resolution": "paid", "reason": "ok" }),
        json!({ "debtId": too_long_id, "resolution": "paid", "reason": "ok" }),
        json!({ "debtId": "d1", "resolution": "paid", "reason": too_long_reason }),
        json!({ "debtId": "d1", "resolution": "paid", "reason": "ok", "chapter": 100_001 }),
        json!({ "debtId": "d1", "resolution": "paid", "reason": "ok", "extra": 1 }),
    ] {
        assert_eq!(
            AuditResolveChaseDebtTool
                .call(&bare, &bad)
                .await
                .unwrap_err()
                .code,
            INVALID_PARAMS,
            "bad={bad}"
        );
    }

    let (ctx, calls) = ctx_with_mock_bridge(String::new(), |op, params| BridgeOutcome {
        ok: true,
        value: Some(json!({ "op": op, "params": params })),
        error: None,
    });

    for status in ["active", "overdue", "paid", "written_off", "all"] {
        let out = AuditListChaseDebtsTool
            .call(
                &ctx,
                &json!({ "status": status, "currentChapter": 10, "limit": 50 }),
            )
            .await
            .expect("audit.list_chase_debts ok");
        assert_eq!(out["op"], json!("audit-list-chase-debts"));
    }
    assert!(AuditListChaseDebtsTool.call(&ctx, &json!({})).await.is_ok());

    let out_paid = AuditResolveChaseDebtTool
        .call(
            &ctx,
            &json!({
                "debtId": "debt-1",
                "resolution": "paid",
                "reason": "repaid in ch12"
            }),
        )
        .await
        .expect("resolve paid ok");
    assert_eq!(out_paid["op"], json!("audit-resolve-chase-debt"));

    let out_wo = AuditResolveChaseDebtTool
        .call(
            &ctx,
            &json!({
                "debtId": "debt-2",
                "resolution": "written_off",
                "reason": "arc superseded",
                "chapter": 100_000,
                "leaseHolder": "w1",
                "leaseEtag": "e1"
            }),
        )
        .await
        .expect("resolve written_off ok");
    assert_eq!(out_wo["params"]["chapter"], json!(100_000));

    for valid in [
        json!({}),
        json!({ "dryRun": true }),
        json!({ "dryRun": false, "leaseHolder": "w1", "leaseEtag": "e1" }),
    ] {
        let out = SnapshotPruneOrphansTool
            .call(&ctx, &valid)
            .await
            .expect("snapshot.prune_orphans ok");
        assert_eq!(out["op"], json!("snapshot-prune-orphans"));
    }
    assert_eq!(calls.lock().unwrap().len(), 11);

    let err_ctx = ctx_with_failing_bridge("governance bridge failure");
    assert_eq!(
        AuditListChaseDebtsTool
            .call(&err_ctx, &json!({}))
            .await
            .unwrap_err()
            .code,
        INTERNAL_ERROR
    );
    assert_eq!(
        AuditResolveChaseDebtTool
            .call(
                &err_ctx,
                &json!({ "debtId": "d1", "resolution": "paid", "reason": "ok" })
            )
            .await
            .unwrap_err()
            .code,
        INTERNAL_ERROR
    );
    assert_eq!(
        SnapshotPruneOrphansTool
            .call(&err_ctx, &json!({ "dryRun": true }))
            .await
            .unwrap_err()
            .code,
        INTERNAL_ERROR
    );
}
