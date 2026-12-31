// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Niko Buddy Contributors

//! Phase 3/4（Epic #115/#149/#151/#154）33 个分域合并 MCP 工具的工厂构造函数与批次盲审守卫包装器。

use serde_json::{json, Map, Value};
use std::sync::Arc;

use crate::mcp_server::project_lifecycle_tools::{
    ProjectCreateTool, ProjectOpenTool, ProjectSwitchTool,
};
use crate::mcp_server::registry::{McpTool, PingTool, ToolError};
use crate::mcp_server::session::{SessionScope, ToolProfile};
use crate::mcp_server::state_bridge::StateQuery;

use super::consolidated::{ConsolidatedTool, SubAction};
use super::moat_phase4_ops::{CanonAutoSupersedePreviewTool, SnapshotBackfillLegacyFactsTool};
use super::shared::{
    normalize_strict_object_args, optional_bool, require_str, validate_ascii_id, validate_draft_id,
    validate_multiline_no_nul, validate_sha256_hex, validate_single_line_str, ToolContext,
    ToolFuture,
};
use super::{
    AppStatusTool, AuditCommercialConversionTool, AuditLedgerHygieneTool, AuditListChaseDebtsTool,
    AuditLongformHealthTool, AuditOutlineDriftTool, AuditPacingCadenceTool,
    AuditPlatformAttributionTool, AuditRemasterQueueTool, AuditResolveChaseDebtTool,
    AuditResolveRetconTicketTool, AuditReviewLedgerHeatmapTool, AuditScaleInflationTool,
    AuditSetupPayoffSufficiencyTool, BatchPrepareVolumePackTool, BulkSeedPlanningGraphTool,
    CanonAutoSupersedePlanTool, CanonDetectContradictionsTool, CanonEpisodesTool,
    CanonFactsKnownByTool, CanonIngestEpisodeTool, CanonQueryTool, CanonSupersedeEdgesTool,
    CanonUpsertEntitiesTool, CanonWorldReplayDiffTool, ChapterBatchImportVerifiedTool,
    ChapterCommitBundleTool, ChapterListTool, ChapterReadTool, ChapterSearchTool,
    CharacterGetAuraTool, CharacterInspectStatesTool, CharacterListAurasTool, CharacterReadTool,
    CharacterSetAuraBindingTool, CharacterUpsertAuraTool, CharacterUpsertTool, CompassUpdateTool,
    CreativeCompareBookAnalysesTool, CreativeImportBookAnalysisArtifactsTool,
    CreativeInspectBookAnalysisTool, CreativeListBookAnalysesTool,
    CreativeReadBookAnalysisChaptersTool, CreativeUpsertWritingStylePresetTool, DeductionListTool,
    DeductionReadTool, DirectorCheckTool, DirectorCommitPhaseTool, DirectorUpsertWorldTool,
    DraftDiffTool, DraftListTool, DraftReadTool, EditorialBatchUnitActionTool,
    EditorialBatchUnitStatusTool, EntityMergeAliasesTool, EntityUpsertTool, ForeshadowingListTool,
    ForeshadowingUpcomingCalendarTool, ForeshadowingUpsertTool,
    GateCheckComplianceAndOriginalityTool, GateCheckMechanicalTool, GateCheckSecrecyLocksTool,
    GateCheckSocialAddressTool, GateCheckSpatiotemporalTool, GateCheckZhProofreadTool,
    KnowledgeListTool, KnowledgeReadTool, KnowledgeSearchTool, McpSetPortTool,
    McpSyncClientConfigTool, OpsAcquireLeaseTool, OpsDiagnosticsTool, OpsExportReadinessTool,
    OpsListBackupsTool, OpsListLeasesTool, OpsPipelineTelemetryTool, OpsProductionCockpitTool,
    OpsRefactorPlanTool, OpsReleaseLeaseTool, OpsRenewLeaseTool, OpsWorkbenchOverviewTool,
    PlanningImportPlatformMetricsTool, PlanningInspectStateLedgerTool, PlanningLinkCausalChainTool,
    PlanningListChronicleTool, PlanningListSceneBeatsTool, PlanningListStorylinesTool,
    PlanningReanchorOutlineTool, PlanningSuggestCallbacksTool, PlanningUpsertCharacterStateTool,
    PlanningUpsertChronicleTool, PlanningUpsertEmotionalArcTool, PlanningUpsertPacingBlueprintTool,
    PlanningUpsertResourceLedgerTool, PlanningUpsertSceneBeatTool, PlanningUpsertStorylineTool,
    ProjectionRebuildCommunitySummaryTool, ProjectionRetryFailedTool, ProposalsListTool,
    ProposalsResolveTool, ReferenceInspectPackTool, ReferenceSearchPackTool,
    ReviewAnalyzeImpactTool, ReviewAuditBundleTool, ReviewAuditCharacterVoicesTool,
    ReviewCastBalanceTool, ReviewCompareRevisionsTool, ReviewFollowUpQueueTool,
    ReviewL9DiagnoseTool, ReviewListAntiAiRulesTool, ReviewMacroFatigueScanTool,
    ReviewMemoryLintTool, ReviewRetconPlanTool, ReviewSceneInfoDeltaTool,
    RulesGetCanonicalTermsTool, RulesGetTool, RulesManageGlobalAssetsTool,
    RulesUpsertBookRulesTool, RulesUpsertCanonicalTermsTool, RulesUpsertInvariantsTool,
    SettingsGetTool, SettingsListTool, SettingsSchemaTool, SettingsSetTool, SkillsGetTool,
    SkillsListTool, SnapshotPruneOrphansTool, SnapshotRenameTitlesApplyTool,
    SnapshotRenameTitlesPreviewTool, SnapshotRepairLedgerHygieneTool, SnapshotValidateTool,
    StyleExemplarsTool, SubplotUpsertTool, UiListViewsTool, WebReadPageTool, WebSearchTool,
    WorkflowNextTool, WorkflowPrepareChapterBundleTool, WorkflowRemasterCampaignTool,
    WorkflowSettleArcTool, WorldInspectTool, WorldListAssetsTool, WorldListSourcesTool,
    WorldReadSourceTool, WorldUpsertSectionTool, WorldUpsertTopologyTool,
};

// ───────────────────── 33 个分域合并工具构造函数 ─────────────────────

pub(super) fn build_app_info_tool() -> Arc<dyn McpTool> {
    Arc::new(ConsolidatedTool::new(
        "app.info",
        "Zero-LLM app liveness & runtime status (action: status [default] | ping).",
        SessionScope::Read,
        Some("status"),
        vec![
            SubAction::new("status", Arc::new(AppStatusTool)),
            SubAction::new("ping", Arc::new(PingTool)),
        ],
    ))
}

pub(super) fn build_settings_manage_tool() -> Arc<dyn McpTool> {
    Arc::new(ConsolidatedTool::new(
        "settings.manage",
        "Admin settings inspection & audited writes (action: schema | list | get | set). FullLegacy + Settings scope only.",
        SessionScope::Settings,
        None,
        vec![
            SubAction::new("schema", Arc::new(SettingsSchemaTool)),
            SubAction::new("list", Arc::new(SettingsListTool)),
            SubAction::new("get", Arc::new(SettingsGetTool)),
            SubAction::new("set", Arc::new(SettingsSetTool)),
        ],
    ))
}

pub(super) fn build_mcp_admin_tool() -> Arc<dyn McpTool> {
    Arc::new(ConsolidatedTool::new(
        "mcp.admin",
        "MCP server administration (action: set_port | sync_client_config). FullLegacy + Settings scope only.",
        SessionScope::Settings,
        None,
        vec![
            SubAction::new("set_port", Arc::new(McpSetPortTool)),
            SubAction::new("sync_client_config", Arc::new(McpSyncClientConfigTool)),
        ],
    ))
}

pub(super) fn build_project_manage_tool() -> Arc<dyn McpTool> {
    Arc::new(ConsolidatedTool::new(
        "project.manage",
        "Project lifecycle management under trusted workspace roots (action: create | open | switch).",
        SessionScope::Project,
        None,
        vec![
            SubAction::new("create", Arc::new(ProjectCreateTool)),
            SubAction::new("open", Arc::new(ProjectOpenTool)),
            SubAction::new("switch", Arc::new(ProjectSwitchTool)),
        ],
    ))
}

pub(super) fn build_workflow_next_tool() -> Arc<dyn McpTool> {
    Arc::new(ConsolidatedTool::new(
        "workflow.next",
        "Zero-LLM workflow routing, setup gate diagnostics & 3-chapter batch unit status (action: next [default] | director_check | batch_unit_status).",
        SessionScope::Read,
        Some("next"),
        vec![
            SubAction::new("next", Arc::new(WorkflowNextTool)),
            SubAction::new("director_check", Arc::new(DirectorCheckTool)),
            SubAction::new(
                "batch_unit_status",
                Arc::new(EditorialBatchUnitStatusTool),
            ),
        ],
    ))
}

pub(super) fn build_workflow_prepare_chapter_bundle_tool() -> Arc<dyn McpTool> {
    Arc::new(ConsolidatedTool::new(
        "workflow.prepare_chapter_bundle",
        "Single-roundtrip zero-LLM chapter or volume preparation bundle (action: chapter [default] | volume_pack).",
        SessionScope::Read,
        Some("chapter"),
        vec![
            SubAction::new("chapter", Arc::new(WorkflowPrepareChapterBundleTool)),
            SubAction::new("volume_pack", Arc::new(BatchPrepareVolumePackTool)),
        ],
    ))
}

fn inject_trusted_batch_unit_meta(out: &mut Map<String, Value>, ctx: &ToolContext) {
    out.insert(
        "_trustedCallerScope".to_string(),
        json!(ctx.caller_scope.as_str()),
    );
    out.insert(
        "_trustedCallerProfile".to_string(),
        json!(ctx.caller_profile.as_str()),
    );
    if let Some(ref sid) = ctx.session_id {
        out.insert("_trustedSessionId".to_string(), json!(sid));
    }
}

/// 包装 `EditorialBatchUnitActionTool`：注入不可伪造的服务端 scope/profile/session_id，
/// 并阻止 WriterSub/Architect 在 `workflow.settle_arc` 内直调 `record_scorecard` 自审（#191.5）。
struct BatchUnitActionGuardTool(EditorialBatchUnitActionTool);

impl McpTool for BatchUnitActionGuardTool {
    fn name(&self) -> &'static str {
        self.0.name()
    }
    fn description(&self) -> &'static str {
        self.0.description()
    }
    fn input_schema(&self) -> Value {
        self.0.input_schema()
    }
    fn required_scope(&self) -> SessionScope {
        self.0.required_scope()
    }

    fn call<'a>(
        &'a self,
        ctx: &'a ToolContext,
        args: &'a Value,
    ) -> ToolFuture<'a, Result<Value, ToolError>> {
        Box::pin(async move {
            let tool = self.name();
            let Some(map) = args.as_object() else {
                return Err(ToolError::invalid_params(format!(
                    "{tool}: 参数必须是 JSON 对象"
                )));
            };
            let op = require_str(args, tool, "operation")?;
            if op == "record_scorecard"
                && !matches!(
                    ctx.caller_profile,
                    ToolProfile::Reviewer | ToolProfile::FullLegacy
                )
            {
                return Err(ToolError::permission(format!(
                    "{tool}(record_scorecard): 写手/架构师角色禁止自提交盲审评分卡，请使用独立的 Reviewer 会话"
                )));
            }
            if op != "create" && !map.contains_key("unitId") {
                return Err(ToolError::invalid_params(format!(
                    "{tool}: `{op}` 必须提供 `unitId`"
                )));
            }
            if op == "create" && !map.contains_key("writerId") {
                return Err(ToolError::invalid_params(format!(
                    "{tool}: `create` 必须提供 `writerId`"
                )));
            }
            if op == "finalize" && !map.contains_key("outcome") {
                return Err(ToolError::invalid_params(format!(
                    "{tool}: `finalize` 必须提供 `outcome`"
                )));
            }
            if let Some(s) = map.get("unitId").and_then(Value::as_str) {
                validate_ascii_id(s, tool, "unitId")?;
                if !(2..=96).contains(&s.len()) {
                    return Err(ToolError::invalid_params(format!(
                        "{tool}: `unitId` 长度必须在 2..=96 之间"
                    )));
                }
            }
            if let Some(s) = map.get("draftId").and_then(Value::as_str) {
                validate_draft_id(s, tool)?;
            }
            if let Some(s) = map.get("bodySha256").and_then(Value::as_str) {
                validate_sha256_hex(s, tool, "bodySha256")?;
            }
            for key in ["writerId", "writerSessionId", "title", "reason"] {
                if let Some(s) = map.get(key).and_then(Value::as_str) {
                    validate_single_line_str(s, tool, key, 1, 200)?;
                }
            }
            if let Some(s) = map.get("scorecardJson").and_then(Value::as_str) {
                validate_multiline_no_nul(s, tool, "scorecardJson", 1, 120_000)?;
            }
            let mut out = map.clone();
            inject_trusted_batch_unit_meta(&mut out, ctx);
            ctx.bridge_query(
                StateQuery::new("editorial.batch_unit_action").with_params(Value::Object(out)),
            )
            .await
        })
    }
}

/// Reviewer 可调用的冷盲审评分卡提交子动作（挂载于 `review.analyze`，运行时强校验 `Project+` 与 `Reviewer|FullLegacy`，不增顶层工具数）。
struct BatchUnitRecordScorecardTool;

impl McpTool for BatchUnitRecordScorecardTool {
    fn name(&self) -> &'static str {
        "editorial.batch_unit_record_scorecard"
    }
    fn description(&self) -> &'static str {
        "Submit a cold blind-review JSON scorecard for a 3-chapter batch unit (Reviewer / FullLegacy with Project+ scope only; server binds trusted session & profile)."
    }
    fn input_schema(&self) -> Value {
        json!({
            "type": "object",
            "required": ["unitId"],
            "properties": {
                "unitId": { "type": "string", "minLength": 2, "maxLength": 96, "pattern": "^[a-zA-Z0-9_-]{2,96}$", "description": "Batch unit ID in blind_review status" },
                "scorecard": { "type": "object", "description": "Structured blind-review scorecard object" },
                "scorecardJson": { "type": "string", "minLength": 1, "maxLength": 120000, "description": "Raw JSON string blind-review scorecard" }
            },
            "additionalProperties": false
        })
    }
    fn call<'a>(
        &'a self,
        ctx: &'a ToolContext,
        args: &'a Value,
    ) -> ToolFuture<'a, Result<Value, ToolError>> {
        Box::pin(async move {
            let tool = "review.analyze(batch_unit_record_scorecard)";
            if !ctx.caller_scope.satisfies(SessionScope::Project) {
                return Err(ToolError::permission(format!(
                    "{tool}: 需要 Project 或更高权限（Read 会话禁止提交盲审评分卡）"
                )));
            }
            if !matches!(
                ctx.caller_profile,
                ToolProfile::Reviewer | ToolProfile::FullLegacy
            ) {
                return Err(ToolError::permission(format!(
                    "{tool}: 仅允许 Reviewer（或 FullLegacy）角色提交冷盲审评分卡，当前角色 `{}` 禁止自审",
                    ctx.caller_profile.as_str()
                )));
            }
            let normalized = normalize_strict_object_args(
                args,
                tool,
                &["unitId", "scorecard", "scorecardJson"],
                &["unitId"],
            )?;
            let uid = normalized
                .get("unitId")
                .and_then(Value::as_str)
                .ok_or_else(|| {
                    ToolError::invalid_params(format!("{tool}: `unitId` 必须是字符串"))
                })?;
            validate_ascii_id(uid, tool, "unitId")?;
            if !(2..=96).contains(&uid.len()) {
                return Err(ToolError::invalid_params(format!(
                    "{tool}: `unitId` 长度必须在 2..=96 之间"
                )));
            }
            if normalized.get("scorecard").is_none() && normalized.get("scorecardJson").is_none() {
                return Err(ToolError::invalid_params(format!(
                    "{tool}: 必须提供 `scorecard` 或 `scorecardJson`"
                )));
            }
            if normalized.get("scorecard").is_some_and(|v| !v.is_object()) {
                return Err(ToolError::invalid_params(format!(
                    "{tool}: `scorecard` 必须是 JSON 对象"
                )));
            }
            if let Some(v) = normalized.get("scorecardJson") {
                let s = v.as_str().ok_or_else(|| {
                    ToolError::invalid_params(format!("{tool}: `scorecardJson` 必须是字符串"))
                })?;
                validate_multiline_no_nul(s, tool, "scorecardJson", 1, 120_000)?;
            }
            let mut out = normalized;
            out.insert("operation".to_string(), json!("record_scorecard"));
            inject_trusted_batch_unit_meta(&mut out, ctx);
            ctx.bridge_query(
                StateQuery::new("editorial.batch_unit_action").with_params(Value::Object(out)),
            )
            .await
        })
    }
}

pub(super) fn build_workflow_settle_arc_tool() -> Arc<dyn McpTool> {
    Arc::new(ConsolidatedTool::new(
        "workflow.settle_arc",
        "Zero-LLM arc settlement, director phase gate commit, 3-chapter batch unit state transitions & remaster campaign lifecycle (action: settle_arc [default] | commit_phase | batch_unit_action | remaster_campaign).",
        SessionScope::Project,
        Some("settle_arc"),
        vec![
            SubAction::new("settle_arc", Arc::new(WorkflowSettleArcTool)),
            SubAction::new("commit_phase", Arc::new(DirectorCommitPhaseTool)),
            SubAction::new("batch_unit_action", Arc::new(BatchUnitActionGuardTool(EditorialBatchUnitActionTool))),
            SubAction::new("remaster_campaign", Arc::new(WorkflowRemasterCampaignTool)),
        ],
    ))
}

pub(super) fn build_chapter_read_tool() -> Arc<dyn McpTool> {
    Arc::new(ConsolidatedTool::new(
        "chapter.read",
        "Read-only formal chapter inspection (action: read [default] | list | search).",
        SessionScope::Read,
        Some("read"),
        vec![
            SubAction::new("read", Arc::new(ChapterReadTool)),
            SubAction::new("list", Arc::new(ChapterListTool)),
            SubAction::new("search", Arc::new(ChapterSearchTool)),
        ],
    ))
}

pub(super) fn build_chapter_commit_bundle_tool() -> Arc<dyn McpTool> {
    Arc::new(ConsolidatedTool::new(
        "chapter.commit_bundle",
        "Full-scope formal chapter commit & verified batch import (action: commit_bundle [default] | batch_import_verified).",
        SessionScope::Full,
        Some("commit_bundle"),
        vec![
            SubAction::new("commit_bundle", Arc::new(ChapterCommitBundleTool)),
            SubAction::new(
                "batch_import_verified",
                Arc::new(ChapterBatchImportVerifiedTool),
            ),
        ],
    ))
}

pub(super) fn build_draft_read_tool() -> Arc<dyn McpTool> {
    Arc::new(ConsolidatedTool::new(
        "draft.read",
        "Read-only pending draft inspection (action: read [default] | list | diff).",
        SessionScope::Read,
        Some("read"),
        vec![
            SubAction::new("read", Arc::new(DraftReadTool)),
            SubAction::new("list", Arc::new(DraftListTool)),
            SubAction::new("diff", Arc::new(DraftDiffTool)),
        ],
    ))
}

pub(super) fn build_rules_get_tool() -> Arc<dyn McpTool> {
    Arc::new(ConsolidatedTool::new(
        "rules.get",
        "Read-only rules, De-AI rules & terms (action: get [default] | list_anti_ai_rules | canonical_terms).",
        SessionScope::Read,
        Some("get"),
        vec![
            SubAction::new("get", Arc::new(RulesGetTool)),
            SubAction::new("list_anti_ai_rules", Arc::new(ReviewListAntiAiRulesTool)),
            SubAction::new("canonical_terms", Arc::new(RulesGetCanonicalTermsTool)),
        ],
    ))
}

pub(super) fn build_rules_upsert_tool() -> Arc<dyn McpTool> {
    Arc::new(ConsolidatedTool::new(
        "rules.upsert",
        "Zero-LLM book rules, world invariants/secrecy-locks, canonical terms & global assets writes (action: book_rules [default] | invariants | canonical_terms | global_assets).",
        SessionScope::Project,
        Some("book_rules"),
        vec![
            SubAction::new("book_rules", Arc::new(RulesUpsertBookRulesTool)),
            SubAction::new("invariants", Arc::new(RulesUpsertInvariantsTool)),
            SubAction::new("canonical_terms", Arc::new(RulesUpsertCanonicalTermsTool)),
            SubAction::new("global_assets", Arc::new(RulesManageGlobalAssetsTool)),
        ],
    ))
}

pub(super) fn build_gate_check_tool() -> Arc<dyn McpTool> {
    Arc::new(ConsolidatedTool::new(
        "gate.check",
        "Zero-LLM P0/P1 gates (action: mechanical [default] | secrecy_locks | spatiotemporal | compliance_and_originality | social_address | zh_proofread).",
        SessionScope::Read,
        Some("mechanical"),
        vec![
            SubAction::new("mechanical", Arc::new(GateCheckMechanicalTool)),
            SubAction::new("secrecy_locks", Arc::new(GateCheckSecrecyLocksTool)),
            SubAction::new("spatiotemporal", Arc::new(GateCheckSpatiotemporalTool)),
            SubAction::new(
                "compliance_and_originality",
                Arc::new(GateCheckComplianceAndOriginalityTool),
            ),
            SubAction::new("social_address", Arc::new(GateCheckSocialAddressTool)),
            SubAction::new("zh_proofread", Arc::new(GateCheckZhProofreadTool)),
        ],
    ))
}

pub(super) fn build_review_audit_bundle_tool() -> Arc<dyn McpTool> {
    Arc::new(ConsolidatedTool::new(
        "review.audit_bundle",
        "Single-roundtrip zero-LLM review audit bundle & Track L9 structural diagnosis (action: audit_bundle [default] | l9_diagnose).",
        SessionScope::Read,
        Some("audit_bundle"),
        vec![
            SubAction::new("audit_bundle", Arc::new(ReviewAuditBundleTool)),
            SubAction::new("l9_diagnose", Arc::new(ReviewL9DiagnoseTool)),
        ],
    ))
}

pub(super) fn build_review_analyze_tool() -> Arc<dyn McpTool> {
    Arc::new(ConsolidatedTool::new(
        "review.analyze",
        "Zero-LLM review diagnostics & retcon planner (action: impact | follow_up_queue | memory_lint | macro_fatigue_scan | compare_revisions | audit_character_voices | scene_info_delta | batch_unit_record_scorecard | cast_balance | retcon_plan).",
        SessionScope::Read,
        None,
        vec![
            SubAction::new("impact", Arc::new(ReviewAnalyzeImpactTool)),
            SubAction::new("follow_up_queue", Arc::new(ReviewFollowUpQueueTool)),
            SubAction::new("memory_lint", Arc::new(ReviewMemoryLintTool)),
            SubAction::new("macro_fatigue_scan", Arc::new(ReviewMacroFatigueScanTool)),
            SubAction::new("compare_revisions", Arc::new(ReviewCompareRevisionsTool)),
            SubAction::new("audit_character_voices", Arc::new(ReviewAuditCharacterVoicesTool)),
            SubAction::new("scene_info_delta", Arc::new(ReviewSceneInfoDeltaTool)),
            SubAction::new("batch_unit_record_scorecard", Arc::new(BatchUnitRecordScorecardTool)),
            SubAction::new("cast_balance", Arc::new(ReviewCastBalanceTool)),
            SubAction::new("retcon_plan", Arc::new(ReviewRetconPlanTool)),
        ],
    ))
}

pub(super) fn build_audit_read_tool() -> Arc<dyn McpTool> {
    Arc::new(ConsolidatedTool::new(
        "audit.read",
        "Zero-LLM long-form health & quality audits (action: longform_health [default] | pacing_cadence | list_chase_debts | proposals_list | outline_drift | setup_payoff_sufficiency | commercial_conversion | ledger_hygiene | validate_snapshot | remaster_queue | review_ledger_heatmap | platform_attribution | scale_inflation).",
        SessionScope::Read,
        Some("longform_health"),
        vec![
            SubAction::new("longform_health", Arc::new(AuditLongformHealthTool)),
            SubAction::new("pacing_cadence", Arc::new(AuditPacingCadenceTool)),
            SubAction::new("list_chase_debts", Arc::new(AuditListChaseDebtsTool)),
            SubAction::new("proposals_list", Arc::new(ProposalsListTool)),
            SubAction::new("outline_drift", Arc::new(AuditOutlineDriftTool)),
            SubAction::new(
                "setup_payoff_sufficiency",
                Arc::new(AuditSetupPayoffSufficiencyTool),
            ),
            SubAction::new(
                "commercial_conversion",
                Arc::new(AuditCommercialConversionTool),
            ),
            SubAction::new("ledger_hygiene", Arc::new(AuditLedgerHygieneTool)),
            SubAction::new("validate_snapshot", Arc::new(SnapshotValidateTool)),
            SubAction::new("remaster_queue", Arc::new(AuditRemasterQueueTool)),
            SubAction::new(
                "review_ledger_heatmap",
                Arc::new(AuditReviewLedgerHeatmapTool),
            ),
            SubAction::new(
                "platform_attribution",
                Arc::new(AuditPlatformAttributionTool),
            ),
            SubAction::new("scale_inflation", Arc::new(AuditScaleInflationTool)),
        ],
    ))
}

pub(super) fn build_audit_resolve_tool() -> Arc<dyn McpTool> {
    let proposals: Arc<dyn McpTool> = Arc::new(ProposalsResolveTool);
    Arc::new(ConsolidatedTool::new(
        "audit.resolve",
        "Zero-LLM chase-debt, retcon-ticket & post-accept proposal resolution (action: chase_debt | proposal_accept | proposal_reject | proposal_prune | retcon_ticket).",
        SessionScope::Project,
        None,
        vec![
            SubAction::new("chase_debt", Arc::new(AuditResolveChaseDebtTool)),
            SubAction::with_inner_action("proposal_accept", "accept", Arc::clone(&proposals)),
            SubAction::with_inner_action("proposal_reject", "reject", Arc::clone(&proposals)),
            SubAction::with_inner_action("proposal_prune", "prune", proposals),
            SubAction::new("retcon_ticket", Arc::new(AuditResolveRetconTicketTool)),
        ],
    ))
}

pub(super) fn build_canon_query_tool() -> Arc<dyn McpTool> {
    Arc::new(ConsolidatedTool::new(
        "canon.query",
        "Read-only canon query, contradiction & replay diff (action: query [default] | facts_known_by | episodes | detect_contradictions | auto_supersede_preview | world_replay_diff).",
        SessionScope::Read,
        Some("query"),
        vec![
            SubAction::new("query", Arc::new(CanonQueryTool)),
            SubAction::new("facts_known_by", Arc::new(CanonFactsKnownByTool)),
            SubAction::new("episodes", Arc::new(CanonEpisodesTool)),
            SubAction::new("detect_contradictions", Arc::new(CanonDetectContradictionsTool)),
            SubAction::new("auto_supersede_preview", Arc::new(CanonAutoSupersedePreviewTool)),
            SubAction::new("world_replay_diff", Arc::new(CanonWorldReplayDiffTool)),
        ],
    ))
}

pub(super) fn build_canon_write_tool() -> Arc<dyn McpTool> {
    Arc::new(ConsolidatedTool::new(
        "canon.write",
        "Full-scope formal canon graph mutations & auto-supersede planner (action: ingest_episode | upsert_entities | supersede_edges | auto_supersede_plan; dryRun=true auto-routes to read-only canon.query(auto_supersede_preview)).",
        SessionScope::Full,
        None,
        vec![
            SubAction::new("ingest_episode", Arc::new(CanonIngestEpisodeTool)),
            SubAction::new("upsert_entities", Arc::new(CanonUpsertEntitiesTool)),
            SubAction::new("supersede_edges", Arc::new(CanonSupersedeEdgesTool)),
            SubAction::new("auto_supersede_plan", Arc::new(CanonAutoSupersedePlanTool)),
        ],
    ))
}

pub(super) fn build_snapshot_maintenance_tool() -> Arc<dyn McpTool> {
    Arc::new(ConsolidatedTool::new(
        "snapshot.maintenance",
        "Zero-LLM staged snapshot, sanity validation, projection, ledger hygiene repair, legacy canon facts & batch chapter title rename maintenance (action: prune_orphans [default] | rebuild_community_summary | retry_failed | merge_aliases | backfill_legacy_facts | validate | repair_ledger_hygiene | rename_titles_preview | rename_titles_apply).",
        SessionScope::Project,
        Some("prune_orphans"),
        vec![
            SubAction::new("prune_orphans", Arc::new(SnapshotPruneOrphansTool)),
            SubAction::new("rebuild_community_summary", Arc::new(ProjectionRebuildCommunitySummaryTool)),
            SubAction::new("retry_failed", Arc::new(ProjectionRetryFailedTool)),
            SubAction::new("merge_aliases", Arc::new(EntityMergeAliasesTool)),
            SubAction::new("backfill_legacy_facts", Arc::new(SnapshotBackfillLegacyFactsTool)),
            SubAction::new("validate", Arc::new(SnapshotValidateTool)),
            SubAction::new("repair_ledger_hygiene", Arc::new(SnapshotRepairLedgerHygieneTool)),
            SubAction::new("rename_titles_preview", Arc::new(SnapshotRenameTitlesPreviewTool)),
            SubAction::new("rename_titles_apply", Arc::new(SnapshotRenameTitlesApplyTool)),
        ],
    ))
}

pub(super) fn build_planning_read_tool() -> Arc<dyn McpTool> {
    Arc::new(ConsolidatedTool::new(
        "planning.read",
        "Read-only planning & foreshadowing ledgers (action: list_scene_beats | list_storylines | list_chronicle | inspect_state_ledger | suggest_callbacks | foreshadowing_list | foreshadowing_calendar).",
        SessionScope::Read,
        None,
        vec![
            SubAction::new("list_scene_beats", Arc::new(PlanningListSceneBeatsTool)),
            SubAction::new("list_storylines", Arc::new(PlanningListStorylinesTool)),
            SubAction::new("list_chronicle", Arc::new(PlanningListChronicleTool)),
            SubAction::new("inspect_state_ledger", Arc::new(PlanningInspectStateLedgerTool)),
            SubAction::new("suggest_callbacks", Arc::new(PlanningSuggestCallbacksTool)),
            SubAction::new("foreshadowing_list", Arc::new(ForeshadowingListTool)),
            SubAction::new("foreshadowing_calendar", Arc::new(ForeshadowingUpcomingCalendarTool)),
        ],
    ))
}

pub(super) fn build_planning_upsert_tool() -> Arc<dyn McpTool> {
    Arc::new(ConsolidatedTool::new(
        "planning.upsert",
        "Zero-LLM planning graph mutations, outline reanchor, causal-chain linkage & platform metrics import (action: scene_beat | storyline | chronicle | character_state | emotional_arc | resource_ledger | pacing_blueprint | compass | foreshadowing | subplot | entity | bulk_seed | reanchor_outline | link_causal_chain | platform_metrics_import).",
        SessionScope::Project,
        None,
        vec![
            SubAction::new("scene_beat", Arc::new(PlanningUpsertSceneBeatTool)),
            SubAction::new("storyline", Arc::new(PlanningUpsertStorylineTool)),
            SubAction::new("chronicle", Arc::new(PlanningUpsertChronicleTool)),
            SubAction::new("character_state", Arc::new(PlanningUpsertCharacterStateTool)),
            SubAction::new("emotional_arc", Arc::new(PlanningUpsertEmotionalArcTool)),
            SubAction::new("resource_ledger", Arc::new(PlanningUpsertResourceLedgerTool)),
            SubAction::new("pacing_blueprint", Arc::new(PlanningUpsertPacingBlueprintTool)),
            SubAction::new("compass", Arc::new(CompassUpdateTool)),
            SubAction::new("foreshadowing", Arc::new(ForeshadowingUpsertTool)),
            SubAction::new("subplot", Arc::new(SubplotUpsertTool)),
            SubAction::new("entity", Arc::new(EntityUpsertTool)),
            SubAction::new("bulk_seed", Arc::new(BulkSeedPlanningGraphTool)),
            SubAction::new("reanchor_outline", Arc::new(PlanningReanchorOutlineTool)),
            SubAction::new("link_causal_chain", Arc::new(PlanningLinkCausalChainTool)),
            SubAction::new("platform_metrics_import", Arc::new(PlanningImportPlatformMetricsTool)),
        ],
    ))
}

pub(super) fn build_world_read_tool() -> Arc<dyn McpTool> {
    Arc::new(ConsolidatedTool::new(
        "world.read",
        "Read-only worldbuilding, assets & sources inspection (action: inspect [default] | list_assets | list_sources | read_source).",
        SessionScope::Read,
        Some("inspect"),
        vec![
            SubAction::new("inspect", Arc::new(WorldInspectTool)),
            SubAction::new("list_assets", Arc::new(WorldListAssetsTool)),
            SubAction::new("list_sources", Arc::new(WorldListSourcesTool)),
            SubAction::new("read_source", Arc::new(WorldReadSourceTool)),
        ],
    ))
}

pub(super) fn build_world_upsert_tool() -> Arc<dyn McpTool> {
    Arc::new(ConsolidatedTool::new(
        "world.upsert",
        "Zero-LLM worldbuilding & world topology writes (action: section [default] | director_world | topology).",
        SessionScope::Project,
        Some("section"),
        vec![
            SubAction::new("section", Arc::new(WorldUpsertSectionTool)),
            SubAction::new("director_world", Arc::new(DirectorUpsertWorldTool)),
            SubAction::new("topology", Arc::new(WorldUpsertTopologyTool)),
        ],
    ))
}

pub(super) fn build_character_read_tool() -> Arc<dyn McpTool> {
    Arc::new(ConsolidatedTool::new(
        "character.read",
        "Read-only character cards, soul auras & state inspection (action: read [default] | list_auras | get_aura | inspect_states).",
        SessionScope::Read,
        Some("read"),
        vec![
            SubAction::new("read", Arc::new(CharacterReadTool)),
            SubAction::new("list_auras", Arc::new(CharacterListAurasTool)),
            SubAction::new("get_aura", Arc::new(CharacterGetAuraTool)),
            SubAction::new("inspect_states", Arc::new(CharacterInspectStatesTool)),
        ],
    ))
}

pub(super) fn build_character_upsert_tool() -> Arc<dyn McpTool> {
    Arc::new(ConsolidatedTool::new(
        "character.upsert",
        "Zero-LLM character card & soul aura writes (action: upsert [default] | upsert_aura | set_aura_binding).",
        SessionScope::Project,
        Some("upsert"),
        vec![
            SubAction::new("upsert", Arc::new(CharacterUpsertTool)),
            SubAction::new("upsert_aura", Arc::new(CharacterUpsertAuraTool)),
            SubAction::new("set_aura_binding", Arc::new(CharacterSetAuraBindingTool)),
        ],
    ))
}

pub(super) fn build_knowledge_query_tool() -> Arc<dyn McpTool> {
    Arc::new(ConsolidatedTool::new(
        "knowledge.query",
        "Zero-LLM project knowledge base retrieval (action: search [default] | list | read).",
        SessionScope::Read,
        Some("search"),
        vec![
            SubAction::new("search", Arc::new(KnowledgeSearchTool)),
            SubAction::new("list", Arc::new(KnowledgeListTool)),
            SubAction::new("read", Arc::new(KnowledgeReadTool)),
        ],
    ))
}

pub(super) fn build_web_fetch_tool() -> Arc<dyn McpTool> {
    Arc::new(ConsolidatedTool::new(
        "web.fetch",
        "Zero-LLM public web search & page reader (action: search [default] | read_page).",
        SessionScope::Read,
        Some("search"),
        vec![
            SubAction::new("search", Arc::new(WebSearchTool)),
            SubAction::new("read_page", Arc::new(WebReadPageTool)),
        ],
    ))
}

pub(super) fn build_skills_read_tool() -> Arc<dyn McpTool> {
    Arc::new(ConsolidatedTool::new(
        "skills.read",
        "Read-only writing skills, deductions & style exemplars (action: list [default] | get | deduction_list | deduction_read | style_exemplars).",
        SessionScope::Read,
        Some("list"),
        vec![
            SubAction::new("list", Arc::new(SkillsListTool)),
            SubAction::new("get", Arc::new(SkillsGetTool)),
            SubAction::new("deduction_list", Arc::new(DeductionListTool)),
            SubAction::new("deduction_read", Arc::new(DeductionReadTool)),
            SubAction::new("style_exemplars", Arc::new(StyleExemplarsTool)),
        ],
    ))
}

pub(super) fn build_reference_query_tool() -> Arc<dyn McpTool> {
    Arc::new(ConsolidatedTool::new(
        "reference.query",
        "Zero-LLM offline FTS5 reference pack inspection & search with K-11 isolation (action: inspect_pack [default] | search_pack).",
        SessionScope::Read,
        Some("inspect_pack"),
        vec![
            SubAction::new("inspect_pack", Arc::new(ReferenceInspectPackTool)),
            SubAction::new("search_pack", Arc::new(ReferenceSearchPackTool)),
        ],
    ))
}

pub(super) fn build_creative_book_analysis_read_tool() -> Arc<dyn McpTool> {
    Arc::new(ConsolidatedTool::new(
        "creative.book_analysis_read",
        "Zero-LLM read-only book analysis library inspection (action: list [default] | inspect | read_chapters | compare).",
        SessionScope::Read,
        Some("list"),
        vec![
            SubAction::new("list", Arc::new(CreativeListBookAnalysesTool)),
            SubAction::new("inspect", Arc::new(CreativeInspectBookAnalysisTool)),
            SubAction::new(
                "read_chapters",
                Arc::new(CreativeReadBookAnalysisChaptersTool),
            ),
            SubAction::new("compare", Arc::new(CreativeCompareBookAnalysesTool)),
        ],
    ))
}

pub(super) fn build_creative_book_analysis_write_tool() -> Arc<dyn McpTool> {
    Arc::new(ConsolidatedTool::new(
        "creative.book_analysis_write",
        "Zero-LLM book analysis artifact import & style preset write (action: import_artifacts | upsert_style_preset).",
        SessionScope::Project,
        None,
        vec![
            SubAction::new(
                "import_artifacts",
                Arc::new(CreativeImportBookAnalysisArtifactsTool),
            ),
            SubAction::new(
                "upsert_style_preset",
                Arc::new(CreativeUpsertWritingStylePresetTool),
            ),
        ],
    ))
}

/// `ops.read(action: "job_status")` 子动作：查询或续跑后台异步任务（如 `draft.accept(async: true)`）的进度与检查点（`#219-1`）。
struct OpsJobStatusTool;

impl McpTool for OpsJobStatusTool {
    fn name(&self) -> &'static str {
        "ops.job_status"
    }

    fn description(&self) -> &'static str {
        "Zero-LLM read-only background job status & checkpoint query (supports optional jobId, resume, projectPath)."
    }

    fn input_schema(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "jobId": {
                    "type": "string",
                    "minLength": 1,
                    "maxLength": 128,
                    "description": "Optional async background job ID to inspect"
                },
                "resume": {
                    "type": "boolean",
                    "description": "Optional flag to resume a paused or checkpointed job (default false)"
                },
                "projectPath": {
                    "type": "string",
                    "minLength": 1,
                    "maxLength": 1024,
                    "description": "Optional project root path hint"
                }
            },
            "additionalProperties": false
        })
    }

    fn call<'a>(
        &'a self,
        ctx: &'a ToolContext,
        args: &'a Value,
    ) -> ToolFuture<'a, Result<Value, ToolError>> {
        Box::pin(async move {
            let tool = self.name();
            let mut normalized =
                normalize_strict_object_args(args, tool, &["jobId", "resume", "projectPath"], &[])?;
            if let Some(raw_job_id) = normalized.get("jobId") {
                let s = raw_job_id.as_str().ok_or_else(|| {
                    ToolError::invalid_params(format!("{tool}: `jobId` 必须是字符串"))
                })?;
                let validated = validate_single_line_str(s, tool, "jobId", 1, 128)?;
                normalized.insert("jobId".to_string(), json!(validated.trim()));
            }
            let _ = optional_bool(&Value::Object(normalized.clone()), tool, "resume")?;
            if let Some(raw_path) = normalized.get("projectPath") {
                let s = raw_path.as_str().ok_or_else(|| {
                    ToolError::invalid_params(format!("{tool}: `projectPath` 必须是字符串"))
                })?;
                let validated = validate_single_line_str(s, tool, "projectPath", 1, 1024)?;
                normalized.insert("projectPath".to_string(), json!(validated.trim()));
            }
            ctx.bridge_query(
                StateQuery::new("ops.job_status").with_params(Value::Object(normalized)),
            )
            .await
        })
    }
}

pub(super) fn build_ops_read_tool() -> Arc<dyn McpTool> {
    Arc::new(ConsolidatedTool::new(
        "ops.read",
        "Zero-LLM read-only studio workbench overview, export readiness, platform preflight, diagnostics, pipeline telemetry, production cockpit, refactor plan, job status, backups & UI views (action: workbench_overview [default] | export_readiness | export_platform_preflight | diagnostics | list_backups | list_views | pipeline_telemetry | production_cockpit | refactor_plan | job_status).",
        SessionScope::Read,
        Some("workbench_overview"),
        vec![
            SubAction::new("workbench_overview", Arc::new(OpsWorkbenchOverviewTool)),
            SubAction::new("export_readiness", Arc::new(OpsExportReadinessTool)),
            SubAction::new("export_platform_preflight", Arc::new(super::platform_export_subtools::OpsExportPlatformPreflightTool)),
            SubAction::new("diagnostics", Arc::new(OpsDiagnosticsTool)),
            SubAction::new("list_backups", Arc::new(OpsListBackupsTool)),
            SubAction::new("list_views", Arc::new(UiListViewsTool)),
            SubAction::new("pipeline_telemetry", Arc::new(OpsPipelineTelemetryTool)),
            SubAction::new("production_cockpit", Arc::new(OpsProductionCockpitTool)),
            SubAction::new("refactor_plan", Arc::new(OpsRefactorPlanTool)),
            SubAction::new("job_status", Arc::new(OpsJobStatusTool)),
        ],
    ))
}

pub(super) fn build_ops_lease_tool() -> Arc<dyn McpTool> {
    Arc::new(ConsolidatedTool::new(
        "ops.lease",
        "Zero-LLM multi-agent resource lease lifecycle in .novel/leases.json (action: acquire | renew | release | list).",
        SessionScope::Project,
        None,
        vec![
            SubAction::new("acquire", Arc::new(OpsAcquireLeaseTool)),
            SubAction::new("renew", Arc::new(OpsRenewLeaseTool)),
            SubAction::new("release", Arc::new(OpsReleaseLeaseTool)),
            SubAction::new("list", Arc::new(OpsListLeasesTool)),
        ],
    ))
}
