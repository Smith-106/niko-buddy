//! 工具集（P0 只读 → P1 设置写入 → P2 项目动作 → P3 直写，以及一窗口全流程的编排工具）。
//!
//! 本文件包含各权限档的工具，权限不在文件名上分：每个工具用
//! `required_scope()` 声明自己最低需要的档位，调度器在 `dispatch_as` 里逐次校验
//! （见 `mod.rs`）。因此“本文件只放只读工具”这类按文件分的约定已不成立——
//! 新增工具必须做的事是**声明 scope**，并在 `build_registry` 的权限集合断言里
//! 主动改一行。
//!
//! ## 工具为什么是异步的
//!
//! `settings.*` / `project.*` / `chapter.*` 需要经状态桥往返 WebView 读
//! `localStorage`、`status.json` 与章节文件，而桥是异步的（oneshot + 超时）。
//! 用 `block_on` 在 axum 的异步上下文里同步等待会阻塞 worker 线程，所以 trait
//! 直接返回 boxed future，不引入 `async_trait` 依赖。
//!
//! ## 为什么项目相关工具走桥而不是在 Rust 里读文件
//!
//! `status.json` 的读取链路（锁、降级、字段兼容）已经在
//! `src/lib/novel/novel-session-status.ts`；章节文件读取走前端 fs 命令。
//! 在 Rust 另写一份 JSON 解析与目录扫描就是第二套真源，迟早不一致。
//! 唯一留在 Rust 的是 `canon.query`——canon 存储本来就在 Rust 侧。

mod app_settings;
mod batch_export;
mod bulk_import;
mod canon;
mod direct_write;
mod drafts;
pub(in crate::mcp_server) mod formal_commit;
mod governance_ops;
mod knowledge_web;
mod mcp_control;
mod meta_and_l9;
mod moat_and_batch;
mod moat_phase3;
mod param_validators;
mod pipeline_write;
mod planning_read;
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

pub(crate) use schema_validation::{
    may_contain_canonical_alias_key, normalize_canonical_param_aliases,
};
#[cfg(test)]
pub(crate) use schema_validation::validate_arguments_against_schema;

use std::sync::{Arc, OnceLock};

pub use app_settings::{
    AppStatusTool, SettingsGetTool, SettingsListTool, SettingsSchemaTool, SettingsSetTool,
};
pub use batch_export::{ChapterBatchTool, ExportRunTool};
pub use bulk_import::{BulkSeedPlanningGraphTool, ChapterBatchImportVerifiedTool};
pub use canon::{
    CanonEpisodesTool, CanonFactsKnownByTool, CanonIngestEpisodeTool, CanonQueryTool,
    CanonSupersedeEdgesTool, CanonUpsertEntitiesTool,
};
pub use direct_write::{ChapterWriteDirectTool, MemoryWriteTool, UndoLastTool};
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
pub use pipeline_write::{
    ChapterWriteTool, DraftPatchTool, DraftRecordReviewTool, GateRunTool, PipelineRunChapterTool,
    PipelineStatusTool,
};
pub use planning_read::{
    CharacterReadTool, ContextPrepareWriteTool, DirectorCheckTool, ForeshadowingListTool,
    OutlineReadTool, StyleExemplarsTool, WorkflowNextTool,
};
pub use read_novel::{
    AuditLongformHealthTool, ChapterListTool, ChapterReadTool, ChapterSearchTool,
    ContextInspectTool, ProjectStateTool,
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
    OpsListBackupsTool, OpsStatusDashboardTool, OpsWorkbenchOverviewTool, UiListViewsTool,
    UiNavigateTool,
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
    CreativeGetSimulationDetailTool, CreativeInspectBookAnalysisTool, CreativeInspectHubTool,
    CreativeInspectMarketRadarTool, CreativeInspectStyleEngineTool, CreativeListBookAnalysesTool,
    CreativeListSimulationsTool, CreativeUpsertSimulationTool, CreativeUpsertStyleEngineTool,
    ReviewAnalyzeImpactTool, ReviewFollowUpQueueTool, ReviewListAntiAiRulesTool,
    ReviewMemoryLintTool, ReviewUpdateAntiAiRuleTool,
};
pub use steward_world_character::{
    CharacterGetAuraTool, CharacterInspectStatesTool, CharacterListAurasTool,
    CharacterSetAuraBindingTool, CharacterUpsertAuraTool, WorldInspectTool, WorldListAssetsTool,
    WorldListGenresTool, WorldListSourcesTool, WorldReadSourceTool, WorldSetGenreTool,
    WorldUpsertSectionTool,
};
pub use world_mutations_lore::{
    CompassUpdateTool, ForeshadowingUpsertTool, RulesUpsertBookRulesTool, SubplotUpsertTool,
    WorkflowSettleArcTool,
};
pub use world_mutations_outline::{
    CharacterUpsertTool, DirectorAdvanceTool, DirectorCommitPhaseTool, DirectorUpsertWorldTool,
    OutlineGenerateTool, OutlineWriteTool,
};

pub fn build_registry() -> super::registry::ToolRegistry {
    let mut r = super::registry::ToolRegistry::new();
    r.register(Arc::new(super::registry::PingTool));
    r.register(Arc::new(AppStatusTool));
    r.register(Arc::new(SettingsSchemaTool));
    r.register(Arc::new(SettingsListTool));
    r.register(Arc::new(SettingsGetTool));
    r.register(Arc::new(SettingsSetTool));
    r.register(Arc::new(ProjectStateTool));
    r.register(Arc::new(ChapterListTool));
    r.register(Arc::new(ChapterReadTool));
    r.register(Arc::new(ContextInspectTool));
    r.register(Arc::new(CanonQueryTool));
    r.register(Arc::new(CanonFactsKnownByTool));
    r.register(Arc::new(CanonEpisodesTool));
    r.register(Arc::new(DraftListTool));
    r.register(Arc::new(DraftReadTool));
    r.register(Arc::new(RulesGetTool));
    r.register(Arc::new(GateCheckMechanicalTool));
    r.register(Arc::new(ContextPrepareWriteTool));
    r.register(Arc::new(DirectorCheckTool));
    r.register(Arc::new(WorkflowNextTool));
    r.register(Arc::new(ForeshadowingListTool));
    r.register(Arc::new(CharacterReadTool));
    r.register(Arc::new(OutlineReadTool));
    r.register(Arc::new(StyleExemplarsTool));
    r.register(Arc::new(ChapterSearchTool));
    r.register(Arc::new(DraftDiffTool));
    r.register(Arc::new(AuditLongformHealthTool));
    r.register(Arc::new(SkillsListTool));
    r.register(Arc::new(SkillsGetTool));
    r.register(Arc::new(DeductionListTool));
    r.register(Arc::new(DeductionReadTool));
    r.register(Arc::new(PipelineRunChapterTool));
    r.register(Arc::new(PipelineStatusTool));
    r.register(Arc::new(GateRunTool));
    r.register(Arc::new(ChapterWriteTool));
    r.register(Arc::new(DraftPatchTool));
    r.register(Arc::new(DraftRecordReviewTool));
    r.register(Arc::new(DirectorAdvanceTool));
    r.register(Arc::new(OutlineGenerateTool));
    r.register(Arc::new(OutlineWriteTool));
    r.register(Arc::new(CharacterUpsertTool));
    r.register(Arc::new(DirectorUpsertWorldTool));
    r.register(Arc::new(DirectorCommitPhaseTool));
    r.register(Arc::new(RulesUpsertBookRulesTool));
    r.register(Arc::new(CompassUpdateTool));
    r.register(Arc::new(ForeshadowingUpsertTool));
    r.register(Arc::new(SubplotUpsertTool));
    r.register(Arc::new(WorkflowSettleArcTool));
    r.register(Arc::new(ChapterBatchTool));
    r.register(Arc::new(ExportRunTool));
    r.register(Arc::new(MemoryWriteTool));
    r.register(Arc::new(ChapterWriteDirectTool));
    r.register(Arc::new(UndoLastTool));
    // Stage 1 项目生命周期工具（Project scope，对 Reviewer 隐藏）
    r.register(Arc::new(super::project_lifecycle_tools::ProjectCreateTool));
    r.register(Arc::new(super::project_lifecycle_tools::ProjectOpenTool));
    r.register(Arc::new(super::project_lifecycle_tools::ProjectSwitchTool));
    register_steward_tools(&mut r);
    register_meta_and_formal_tools(&mut r);
    // 编译期自检（两条，缺一不可）：
    // 1. 名字像写的工具**必须**声明高于只读的权限——名字像写但 scope 仍是 Read 是
    //    最危险的组合：客户端以为被拦住了，实际没有。
    // 2. 需要权限的工具集合必须与下面这行完全一致——新增一个能改东西的工具就必须
    //    主动改这里，不能靠"名字不像写"蒙过去。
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
            "settings.set",
            "pipeline.run_chapter",
            "pipeline.status",
            "gate.run",
            "chapter.write",
            "draft.patch",
            "draft.record_review",
            "director.advance",
            "outline.generate",
            "outline.write",
            "character.upsert",
            "director.upsert_world",
            "director.commit_phase",
            "rules.upsert_book_rules",
            "compass.update",
            "foreshadowing.upsert",
            "subplot.upsert",
            "workflow.settle_arc",
            "chapter.batch",
            "export.run",
            "memory.write",
            "chapter.write_direct",
            "undo_last",
            "project.create",
            "project.open",
            "project.switch",
            "planning.upsert_scene_beat",
            "planning.upsert_storyline",
            "planning.upsert_chronicle",
            "planning.upsert_character_state",
            "planning.upsert_emotional_arc",
            "planning.upsert_resource_ledger",
            "world.upsert_section",
            "world.set_genre",
            "character.upsert_aura",
            "character.set_aura_binding",
            "review.update_anti_ai_rule",
            "creative.upsert_simulation",
            "creative.upsert_style_engine",
            "creative.import_book_analysis_artifacts",
            "creative.upsert_writing_style_preset",
            "ops.create_backup",
            "ops.export_book",
            "ui.navigate",
            "draft.rollback_if_regressed",
            "snapshot.stage_candidate",
            "mcp.set_port",
            "mcp.sync_client_config",
            "draft.accept",
            "snapshot.commit",
            "entity.upsert",
            "canon.ingest_episode",
            "canon.upsert_entities",
            "canon.supersede_edges",
            "bulk.seed_planning_graph",
            "chapter.batch_import_verified",
            "draft.archive",
            "projection.rebuild_community_summary",
            "proposals.resolve",
            "projection.retry_failed",
            "entity.merge_aliases",
            "audit.resolve_chase_debt",
            "snapshot.prune_orphans",
            "rules.upsert_invariants",
            "planning.upsert_pacing_blueprint",
            "chapter.commit_bundle",
        ],
        "需要权限的工具集合变了：确认新工具确实需要 Project/Settings，再改这行"
    );
    r
}

/// 注册元工具、知识库/联网只读、管理面工具与 Full 权限正式提交/Canon 图谱工具。
fn register_meta_and_formal_tools(r: &mut super::registry::ToolRegistry) {
    // 零 LLM 懒加载发现与安全代理执行、单往返组合、Track L9 诊断、单调草稿回滚与快照暂存工具（5 Read + 2 Project）
    r.register(Arc::new(ToolsDescribeTool));
    r.register(Arc::new(ToolsInvokeTool));
    r.register(Arc::new(WorkflowPrepareChapterBundleTool));
    r.register(Arc::new(ReviewAuditBundleTool));
    r.register(Arc::new(ReviewL9DiagnoseTool));
    r.register(Arc::new(DraftRollbackIfRegressedTool));
    r.register(Arc::new(SnapshotStageCandidateTool));
    // 项目知识库检索与公网搜索/阅读零 LLM 只读工具（5 Read，全部 4 档 Profile 与 Compact 首屏可见）
    r.register(Arc::new(KnowledgeSearchTool));
    r.register(Arc::new(KnowledgeListTool));
    r.register(Arc::new(KnowledgeReadTool));
    r.register(Arc::new(WebSearchTool));
    r.register(Arc::new(WebReadPageTool));
    // 官方外部控制管理面工具（2 Settings，仅 FullLegacy 管理档可见，带审计日志与零明文保证）
    r.register(Arc::new(McpSetPortTool));
    r.register(Arc::new(McpSyncClientConfigTool));
    // Full 权限正式提交与图谱/Canon 写口 + 规划期实体卡写口（5 Full + 1 Project，均对 Reviewer 严格隐藏）
    r.register(Arc::new(DraftAcceptTool));
    r.register(Arc::new(SnapshotCommitTool));
    r.register(Arc::new(EntityUpsertTool));
    r.register(Arc::new(CanonIngestEpisodeTool));
    r.register(Arc::new(CanonUpsertEntitiesTool));
    r.register(Arc::new(CanonSupersedeEdgesTool));
    // Wave B 批量冷启动导入工具（1 Project + 1 Full，均对 Reviewer 严格隐藏）
    r.register(Arc::new(BulkSeedPlanningGraphTool));
    r.register(Arc::new(ChapterBatchImportVerifiedTool));
    // Issues #63-#65 & #70/#72/#81 治理闭环工具（2 Read + 6 Project；全部写口对 Reviewer 严格隐藏）
    r.register(Arc::new(DraftArchiveTool));
    r.register(Arc::new(ProjectionRebuildCommunitySummaryTool));
    r.register(Arc::new(ProposalsListTool));
    r.register(Arc::new(ProposalsResolveTool));
    r.register(Arc::new(ProjectionRetryFailedTool));
    r.register(Arc::new(EntityMergeAliasesTool));
    r.register(Arc::new(AuditListChaseDebtsTool));
    r.register(Arc::new(AuditResolveChaseDebtTool));
    r.register(Arc::new(SnapshotPruneOrphansTool));
    // Phase 2 长篇护城河与外部多 Agent 原子批处理原语（5 Read + 2 Project + 1 Full）
    moat_and_batch::register_moat_and_batch_tools(r);
    // Phase 3 长篇质量护城河只读工具（Issue #104，3 Read）
    moat_phase3::register_moat_phase3_tools(r);
}

/// 注册 ACP 总管家 7 大域零 LLM 工具（29 Read + 11 Project）。
fn register_steward_tools(r: &mut super::registry::ToolRegistry) {
    // 域 1：规划与长篇台账域
    r.register(Arc::new(PlanningListSceneBeatsTool));
    r.register(Arc::new(PlanningUpsertSceneBeatTool));
    r.register(Arc::new(PlanningListStorylinesTool));
    r.register(Arc::new(PlanningUpsertStorylineTool));
    r.register(Arc::new(PlanningListChronicleTool));
    r.register(Arc::new(PlanningUpsertChronicleTool));
    r.register(Arc::new(PlanningInspectStateLedgerTool));
    r.register(Arc::new(PlanningUpsertCharacterStateTool));
    r.register(Arc::new(PlanningUpsertEmotionalArcTool));
    r.register(Arc::new(PlanningUpsertResourceLedgerTool));
    // 域 2 & 3：世界与资料域 + 角色灵魂域
    r.register(Arc::new(WorldInspectTool));
    r.register(Arc::new(WorldUpsertSectionTool));
    r.register(Arc::new(WorldListAssetsTool));
    r.register(Arc::new(WorldListSourcesTool));
    r.register(Arc::new(WorldReadSourceTool));
    r.register(Arc::new(WorldListGenresTool));
    r.register(Arc::new(WorldSetGenreTool));
    r.register(Arc::new(CharacterListAurasTool));
    r.register(Arc::new(CharacterGetAuraTool));
    r.register(Arc::new(CharacterInspectStatesTool));
    r.register(Arc::new(CharacterUpsertAuraTool));
    r.register(Arc::new(CharacterSetAuraBindingTool));
    // 域 4 & 5：审改影响/反 AI 域 + 创作调研域
    r.register(Arc::new(ReviewAnalyzeImpactTool));
    r.register(Arc::new(ReviewFollowUpQueueTool));
    r.register(Arc::new(ReviewMemoryLintTool));
    r.register(Arc::new(ReviewListAntiAiRulesTool));
    r.register(Arc::new(ReviewUpdateAntiAiRuleTool));
    r.register(Arc::new(CreativeListBookAnalysesTool));
    r.register(Arc::new(CreativeInspectBookAnalysisTool));
    r.register(Arc::new(CreativeListSimulationsTool));
    r.register(Arc::new(CreativeGetSimulationDetailTool));
    r.register(Arc::new(CreativeInspectHubTool));
    r.register(Arc::new(CreativeInspectStyleEngineTool));
    r.register(Arc::new(CreativeInspectMarketRadarTool));
    r.register(Arc::new(CreativeUpsertSimulationTool));
    r.register(Arc::new(CreativeUpsertStyleEngineTool));
    r.register(Arc::new(CreativeReadBookAnalysisChaptersTool));
    r.register(Arc::new(CreativeCompareBookAnalysesTool));
    r.register(Arc::new(CreativeImportBookAnalysisArtifactsTool));
    r.register(Arc::new(CreativeUpsertWritingStylePresetTool));
    // 域 6 & 7：运维视图、沙箱导出与安全应用内导航域
    r.register(Arc::new(OpsWorkbenchOverviewTool));
    r.register(Arc::new(OpsStatusDashboardTool));
    r.register(Arc::new(OpsExportReadinessTool));
    r.register(Arc::new(OpsDiagnosticsTool));
    r.register(Arc::new(OpsListBackupsTool));
    r.register(Arc::new(OpsCreateBackupTool));
    r.register(Arc::new(OpsExportBookTool));
    r.register(Arc::new(UiListViewsTool));
    r.register(Arc::new(UiNavigateTool));
    // 域 8：离线参考包零 LLM 只读检索域（2 Read，K-11 隔离）
    r.register(Arc::new(ReferenceInspectPackTool));
    r.register(Arc::new(ReferenceSearchPackTool));
}

/// 缓存静态 MCP 工具名清单，供 `mcp_server_status` 等高频状态轮询复用，避免每次重新构建完整注册表。
pub fn cached_tool_names() -> &'static [&'static str] {
    static NAMES: OnceLock<Vec<&'static str>> = OnceLock::new();
    NAMES.get_or_init(|| build_registry().names()).as_slice()
}

#[cfg(test)]
mod tests;
