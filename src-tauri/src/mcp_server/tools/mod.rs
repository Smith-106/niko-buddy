//! MCP 工具集（Phase 3 收敛至 51 个注册工具：18 独立 + 33 分域参数化分发器）。
//!
//! 本文件包含各权限档的工具，权限不在文件名上分：每个工具用
//! `required_scope()` 声明自己最低需要的档位，调度器在 `dispatch_as` 里逐次校验
//! （见 `mod.rs`）。新增工具必须声明 scope，并在 `build_registry` 的权限集合断言里
//! 主动更新。

mod app_settings;
mod bulk_import;
mod canon;
mod consolidated;
mod consolidated_builders;
mod direct_write;
mod drafts;
pub(in crate::mcp_server) mod formal_commit;
mod governance_ops;
mod knowledge_web;
mod mcp_control;
mod meta_and_l9;
mod moat_and_batch;
mod moat_phase3;
mod moat_phase4_craft;
mod moat_phase4_drift;
mod moat_phase4_editorial;
mod moat_phase4_ops;
mod moat_w4_exposure;
mod moat_w4_industrial;
mod param_validators;
mod pipeline_write;
mod planning_read;
mod platform_export_subtools;
mod read_novel;
mod reference_pack_read;
mod schema_validation;
mod shared;
mod skills_deduction;
mod steward_creative_book_analysis;
mod steward_ops_nav;
mod steward_planning;
mod steward_planning_ledgers;
mod steward_review_creative;
mod steward_world_character;
mod world_mutations_book_rules_wave_a;
mod world_mutations_book_rules_wave_c;
mod world_mutations_lore;
mod world_mutations_outline;

#[cfg(test)]
pub(crate) use schema_validation::validate_arguments_against_schema;
pub(crate) use schema_validation::{
    may_contain_canonical_alias_key, normalize_canonical_param_aliases,
    validate_arguments_against_schema_with_prefix,
};

use std::sync::{Arc, OnceLock};

pub use app_settings::{
    AppStatusTool, SettingsGetTool, SettingsListTool, SettingsSchemaTool, SettingsSetTool,
};
pub use bulk_import::{BulkSeedPlanningGraphTool, ChapterBatchImportVerifiedTool};
pub use canon::{
    CanonEpisodesTool, CanonFactsKnownByTool, CanonIngestEpisodeTool, CanonQueryTool,
    CanonSupersedeEdgesTool, CanonUpsertEntitiesTool,
};
pub use drafts::{
    DraftDiffTool, DraftListTool, DraftReadTool, GateCheckMechanicalTool, RulesGetTool,
};
pub use formal_commit::{DraftAcceptTool, EntityUpsertTool, SnapshotCommitTool};
pub use governance_ops::{
    AuditListChaseDebtsTool, AuditResolveChaseDebtTool, DraftArchiveTool, EntityMergeAliasesTool,
    ProjectionRebuildCommunitySummaryTool, ProjectionRetryFailedTool, ProposalsListTool,
    ProposalsResolveTool, SnapshotPruneOrphansTool,
};
pub use knowledge_web::{
    KnowledgeListTool, KnowledgeReadTool, KnowledgeSearchTool, WebReadPageTool, WebSearchTool,
};
pub(crate) use mcp_control::McpControlBackend;
pub use mcp_control::{McpSetPortTool, McpSyncClientConfigTool};
pub use meta_and_l9::{
    DraftRollbackIfRegressedTool, ReviewAuditBundleTool, ReviewL9DiagnoseTool,
    SnapshotStageCandidateTool, ToolsDescribeTool, ToolsInvokeTool,
    WorkflowPrepareChapterBundleTool,
};
pub use moat_and_batch::{
    AuditPacingCadenceTool, BatchPrepareVolumePackTool, ChapterCommitBundleTool,
    GateCheckSecrecyLocksTool, PlanningUpsertPacingBlueprintTool, ReviewCompareRevisionsTool,
    ReviewMacroFatigueScanTool, RulesUpsertInvariantsTool,
};
pub use moat_phase3::{
    ForeshadowingUpcomingCalendarTool, PlanningSuggestCallbacksTool, ReviewAuditCharacterVoicesTool,
};
pub use moat_phase4_craft::{
    AuditCommercialConversionTool, AuditSetupPayoffSufficiencyTool, PlanningLinkCausalChainTool,
    ReviewSceneInfoDeltaTool,
};
pub use moat_phase4_drift::{
    AuditOutlineDriftTool, GateCheckSpatiotemporalTool, PlanningReanchorOutlineTool,
    WorldUpsertTopologyTool,
};
pub use moat_phase4_editorial::{
    EditorialBatchUnitActionTool, EditorialBatchUnitStatusTool, EditorialCompilePatchPlanTool,
    EditorialListAnnotationsTool, GateCheckComplianceAndOriginalityTool,
};
pub use moat_phase4_ops::{
    AuditLedgerHygieneTool, CanonAutoSupersedePlanTool, CanonDetectContradictionsTool,
    OpsAcquireLeaseTool, OpsListLeasesTool, OpsPipelineTelemetryTool, OpsReleaseLeaseTool,
    OpsRenewLeaseTool, SnapshotRepairLedgerHygieneTool, SnapshotValidateTool,
};
pub use moat_w4_exposure::{
    AuditPlatformAttributionTool, AuditResolveRetconTicketTool, AuditScaleInflationTool,
    CanonWorldReplayDiffTool, OpsProductionCockpitTool, OpsRefactorPlanTool,
    PlanningImportPlatformMetricsTool, ReviewCastBalanceTool, ReviewRetconPlanTool,
};
pub use moat_w4_industrial::{
    AuditRemasterQueueTool, AuditReviewLedgerHeatmapTool, GateCheckSocialAddressTool,
    GateCheckZhProofreadTool, RulesGetCanonicalTermsTool, RulesManageGlobalAssetsTool,
    RulesUpsertCanonicalTermsTool, SnapshotRenameTitlesApplyTool, SnapshotRenameTitlesPreviewTool,
    WorkflowRemasterCampaignTool,
};
pub use pipeline_write::{ChapterWriteTool, DraftPatchTool, DraftRecordReviewTool};
pub use planning_read::{
    CharacterReadTool, ContextPrepareWriteTool, DirectorCheckTool, ForeshadowingListTool,
    OutlineReadTool, StyleExemplarsTool, WorkflowNextTool,
};
pub use read_novel::{
    AuditLongformHealthTool, ChapterListTool, ChapterReadTool, ChapterSearchTool, ProjectStateTool,
};
pub use reference_pack_read::{ReferenceInspectPackTool, ReferenceSearchPackTool};
pub use shared::{ToolContext, ToolFuture};
pub(crate) use shared::{ToolOptionCtxExt, ToolResultCtxExt};
pub use skills_deduction::{DeductionListTool, DeductionReadTool, SkillsGetTool, SkillsListTool};
pub use steward_creative_book_analysis::{
    CreativeCompareBookAnalysesTool, CreativeImportBookAnalysisArtifactsTool,
    CreativeReadBookAnalysisChaptersTool, CreativeUpsertWritingStylePresetTool,
};
pub use steward_ops_nav::{
    OpsCreateBackupTool, OpsDiagnosticsTool, OpsExportBookTool, OpsExportReadinessTool,
    OpsListBackupsTool, OpsWorkbenchOverviewTool, UiListViewsTool, UiNavigateTool,
};
pub use steward_planning::{
    PlanningInspectStateLedgerTool, PlanningListChronicleTool, PlanningListSceneBeatsTool,
    PlanningListStorylinesTool, PlanningUpsertCharacterStateTool, PlanningUpsertChronicleTool,
    PlanningUpsertSceneBeatTool, PlanningUpsertStorylineTool,
};
pub use steward_planning_ledgers::{
    PlanningUpsertEmotionalArcTool, PlanningUpsertResourceLedgerTool,
};
pub use steward_review_creative::{
    CreativeInspectBookAnalysisTool, CreativeListBookAnalysesTool, ReviewAnalyzeImpactTool,
    ReviewFollowUpQueueTool, ReviewListAntiAiRulesTool, ReviewMemoryLintTool,
    ReviewUpdateAntiAiRuleTool,
};
pub use steward_world_character::{
    CharacterGetAuraTool, CharacterInspectStatesTool, CharacterListAurasTool,
    CharacterSetAuraBindingTool, CharacterUpsertAuraTool, WorldInspectTool, WorldListAssetsTool,
    WorldListSourcesTool, WorldReadSourceTool, WorldUpsertSectionTool,
};
pub use world_mutations_lore::{
    CompassUpdateTool, ForeshadowingUpsertTool, RulesUpsertBookRulesTool, SubplotUpsertTool,
    WorkflowSettleArcTool,
};
pub use world_mutations_outline::{
    CharacterUpsertTool, DirectorCommitPhaseTool, DirectorUpsertWorldTool, OutlineWriteTool,
};

pub fn build_registry() -> super::registry::ToolRegistry {
    let mut r = super::registry::ToolRegistry::new();

    // 域 1：Meta / App / Admin (5)
    r.register(consolidated::build_app_info_tool());
    r.register(Arc::new(ToolsDescribeTool));
    r.register(Arc::new(ToolsInvokeTool));
    r.register(consolidated::build_settings_manage_tool());
    r.register(consolidated::build_mcp_admin_tool());

    // 域 2：Project / UI (3)
    r.register(Arc::new(ProjectStateTool));
    r.register(consolidated::build_project_manage_tool());
    r.register(Arc::new(UiNavigateTool));

    // 域 3：Workflow / Bundle (3)
    r.register(consolidated::build_workflow_next_tool());
    r.register(consolidated::build_workflow_prepare_chapter_bundle_tool());
    r.register(consolidated::build_workflow_settle_arc_tool());

    // 域 4：Chapters (3)
    r.register(consolidated::build_chapter_read_tool());
    r.register(Arc::new(ChapterWriteTool));
    r.register(consolidated::build_chapter_commit_bundle_tool());

    // 域 5：Drafts (6)
    r.register(consolidated::build_draft_read_tool());
    r.register(Arc::new(DraftPatchTool));
    r.register(Arc::new(DraftRollbackIfRegressedTool));
    r.register(Arc::new(DraftRecordReviewTool));
    r.register(Arc::new(DraftArchiveTool));
    r.register(Arc::new(DraftAcceptTool));

    // 域 6：Context / Rules / Gates (5)
    r.register(Arc::new(ContextPrepareWriteTool));
    r.register(consolidated::build_rules_get_tool());
    r.register(consolidated::build_rules_upsert_tool());
    r.register(Arc::new(ReviewUpdateAntiAiRuleTool));
    r.register(consolidated::build_gate_check_tool());

    // 域 7：Review / Audit / Editorial (6)
    r.register(consolidated::build_review_audit_bundle_tool());
    r.register(consolidated::build_review_analyze_tool());
    r.register(consolidated::build_audit_read_tool());
    r.register(consolidated::build_audit_resolve_tool());
    r.register(Arc::new(EditorialListAnnotationsTool));
    r.register(Arc::new(EditorialCompilePatchPlanTool));

    // 域 8：Canon / Snapshots (5)
    r.register(consolidated::build_canon_query_tool());
    r.register(consolidated::build_canon_write_tool());
    r.register(Arc::new(SnapshotStageCandidateTool));
    r.register(Arc::new(SnapshotCommitTool));
    r.register(consolidated::build_snapshot_maintenance_tool());

    // 域 9：Planning / World / Character (8)
    r.register(Arc::new(OutlineReadTool));
    r.register(Arc::new(OutlineWriteTool));
    r.register(consolidated::build_planning_read_tool());
    r.register(consolidated::build_planning_upsert_tool());
    r.register(consolidated::build_world_read_tool());
    r.register(consolidated::build_world_upsert_tool());
    r.register(consolidated::build_character_read_tool());
    r.register(consolidated::build_character_upsert_tool());

    // 域 10：Knowledge / Skills / Creative / Ops (10)
    r.register(consolidated::build_knowledge_query_tool());
    r.register(consolidated::build_web_fetch_tool());
    r.register(consolidated::build_skills_read_tool());
    r.register(consolidated::build_reference_query_tool());
    r.register(consolidated::build_creative_book_analysis_read_tool());
    r.register(consolidated::build_creative_book_analysis_write_tool());
    r.register(consolidated::build_ops_read_tool());
    r.register(consolidated::build_ops_lease_tool());
    r.register(Arc::new(OpsCreateBackupTool));
    r.register(platform_export_subtools::build_ops_export_book_tool());

    // 注册 113 条旧名/子动作兼容映射（覆盖 Phase 3 合并项与 Phase 4 14 项子动作直调别名，不进 tools/list 或 len()，绝不含已删 20 幽灵工具）。
    consolidated::register_legacy_aliases(&mut r);

    // 编译期自检：
    // 1. 严格锁定全量注册工具数为 54（Phase 4 硬上限 <= 65）；
    // 2. 名字像写的工具必须声明高于只读的权限；
    // 3. 需要权限的工具集合必须与下方 28 项完全一致。
    debug_assert_eq!(r.len(), 54, "Phase 4 注册工具总数必须严格等于 54 (<= 65)");
    let write_like = super::contains_write_like_tool(&r);
    let privileged = r.privileged_tools();
    for name in &write_like {
        debug_assert!(
            privileged.contains(name),
            "{name} 名字像写工具却没声明写权限"
        );
    }
    debug_assert_eq!(
        privileged,
        vec![
            "settings.manage",
            "mcp.admin",
            "project.manage",
            "ui.navigate",
            "workflow.settle_arc",
            "chapter.write",
            "chapter.commit_bundle",
            "draft.patch",
            "draft.rollback_if_regressed",
            "draft.record_review",
            "draft.archive",
            "draft.accept",
            "rules.upsert",
            "review.update_anti_ai_rule",
            "audit.resolve",
            "editorial.compile_patch_plan",
            "canon.write",
            "snapshot.stage_candidate",
            "snapshot.commit",
            "snapshot.maintenance",
            "outline.write",
            "planning.upsert",
            "world.upsert",
            "character.upsert",
            "creative.book_analysis_write",
            "ops.lease",
            "ops.create_backup",
            "ops.export_book",
        ],
        "需要权限的工具集合变了：确认新工具确实需要 Project/Settings/Full，再改这行"
    );
    r
}

/// 缓存静态 MCP 工具名清单，供 `mcp_server_status` 等高频状态轮询复用，避免每次重新构建完整注册表。
pub fn cached_tool_names() -> &'static [&'static str] {
    static NAMES: OnceLock<Vec<&'static str>> = OnceLock::new();
    NAMES.get_or_init(|| build_registry().names()).as_slice()
}

#[cfg(test)]
mod moat_w4_industrial_tests;

#[cfg(test)]
mod tests;
