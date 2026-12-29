// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

//! Phase 3（Epic #115）MCP 工具分域参数化收敛分发器。
//!
//! 职责：
//! - 将 128 个保留旧工具按严格 `[SessionScope, ToolProfile]` 权限隔离收敛至 51 个注册工具
//!   （18 独立工具 + 33 个基于 `action` 枚举分发的高内聚域工具）；
//! - 每个子动作 100% 复用既有内部 `McpTool` 实现与精确 JSON Schema 校验；
//! - 向 `ToolRegistry` 注册被合并的 99 条旧工具名 legacy alias（不进入 `tools/list` 与 `len()`），
//!   平滑兼容既有外部客户端调用，同时绝不包含已物理删除的 20 个幽灵工具。

use std::sync::{Arc, OnceLock};

use serde_json::{json, Map, Value};

use crate::mcp_server::project_lifecycle_tools::{
    ProjectCreateTool, ProjectOpenTool, ProjectSwitchTool,
};
use crate::mcp_server::registry::{LegacyAliasTarget, McpTool, PingTool, ToolError, ToolRegistry};
use crate::mcp_server::session::SessionScope;

use super::schema_validation::{
    may_contain_canonical_alias_key, normalize_canonical_param_aliases,
    validate_arguments_against_schema_with_prefix,
};
use super::shared::{ToolContext, ToolFuture};
use super::{
    AppStatusTool, AuditCommercialConversionTool, AuditListChaseDebtsTool, AuditLongformHealthTool,
    AuditOutlineDriftTool, AuditPacingCadenceTool, AuditResolveChaseDebtTool,
    AuditSetupPayoffSufficiencyTool, BatchPrepareVolumePackTool, BulkSeedPlanningGraphTool,
    CanonAutoSupersedePlanTool, CanonDetectContradictionsTool, CanonEpisodesTool,
    CanonFactsKnownByTool, CanonIngestEpisodeTool, CanonQueryTool, CanonSupersedeEdgesTool,
    CanonUpsertEntitiesTool, ChapterBatchImportVerifiedTool, ChapterCommitBundleTool,
    ChapterListTool, ChapterReadTool, ChapterSearchTool, CharacterGetAuraTool,
    CharacterInspectStatesTool, CharacterListAurasTool, CharacterReadTool,
    CharacterSetAuraBindingTool, CharacterUpsertAuraTool, CharacterUpsertTool, CompassUpdateTool,
    CreativeCompareBookAnalysesTool, CreativeImportBookAnalysisArtifactsTool,
    CreativeInspectBookAnalysisTool, CreativeListBookAnalysesTool,
    CreativeReadBookAnalysisChaptersTool, CreativeUpsertWritingStylePresetTool, DeductionListTool,
    DeductionReadTool, DirectorCheckTool, DirectorCommitPhaseTool, DirectorUpsertWorldTool,
    DraftDiffTool, DraftListTool, DraftReadTool, EntityMergeAliasesTool, EntityUpsertTool,
    ForeshadowingListTool, ForeshadowingUpcomingCalendarTool, ForeshadowingUpsertTool,
    GateCheckComplianceAndOriginalityTool, GateCheckMechanicalTool, GateCheckSecrecyLocksTool,
    GateCheckSpatiotemporalTool, KnowledgeListTool, KnowledgeReadTool, KnowledgeSearchTool,
    McpSetPortTool, McpSyncClientConfigTool, OpsAcquireLeaseTool, OpsDiagnosticsTool,
    OpsExportReadinessTool, OpsListBackupsTool, OpsPipelineTelemetryTool, OpsReleaseLeaseTool,
    OpsWorkbenchOverviewTool, PlanningInspectStateLedgerTool, PlanningLinkCausalChainTool,
    PlanningListChronicleTool, PlanningListSceneBeatsTool, PlanningListStorylinesTool,
    PlanningReanchorOutlineTool, PlanningSuggestCallbacksTool, PlanningUpsertCharacterStateTool,
    PlanningUpsertChronicleTool, PlanningUpsertEmotionalArcTool,
    PlanningUpsertPacingBlueprintTool, PlanningUpsertResourceLedgerTool,
    PlanningUpsertSceneBeatTool, PlanningUpsertStorylineTool,
    ProjectionRebuildCommunitySummaryTool, ProjectionRetryFailedTool, ProposalsListTool,
    ProposalsResolveTool, ReferenceInspectPackTool, ReferenceSearchPackTool,
    ReviewAnalyzeImpactTool, ReviewAuditBundleTool, ReviewAuditCharacterVoicesTool,
    ReviewCompareRevisionsTool, ReviewFollowUpQueueTool, ReviewL9DiagnoseTool,
    ReviewListAntiAiRulesTool, ReviewMacroFatigueScanTool, ReviewMemoryLintTool,
    ReviewSceneInfoDeltaTool, RulesGetTool, RulesUpsertBookRulesTool, RulesUpsertInvariantsTool,
    SettingsGetTool, SettingsListTool, SettingsSchemaTool, SettingsSetTool, SkillsGetTool,
    SkillsListTool, SnapshotPruneOrphansTool, StyleExemplarsTool, SubplotUpsertTool,
    UiListViewsTool, WebReadPageTool, WebSearchTool, WorkflowNextTool,
    WorkflowPrepareChapterBundleTool, WorkflowSettleArcTool, WorldInspectTool, WorldListAssetsTool,
    WorldListSourcesTool, WorldReadSourceTool, WorldUpsertSectionTool, WorldUpsertTopologyTool,
};

pub(crate) struct SubAction {
    pub action: &'static str,
    pub fixed_inner_action: Option<&'static str>,
    pub tool: Arc<dyn McpTool>,
}

impl SubAction {
    fn new(action: &'static str, tool: Arc<dyn McpTool>) -> Self {
        Self {
            action,
            fixed_inner_action: None,
            tool,
        }
    }

    fn with_inner_action(
        action: &'static str,
        fixed_inner_action: &'static str,
        tool: Arc<dyn McpTool>,
    ) -> Self {
        Self {
            action,
            fixed_inner_action: Some(fixed_inner_action),
            tool,
        }
    }
}

/// 分域参数化收敛工具：外层按 `action` 枚举路由，内层委托既有子 `McpTool` 做完整校验与执行。
pub(crate) struct ConsolidatedTool {
    name: &'static str,
    description: &'static str,
    required_scope: SessionScope,
    default_action: Option<&'static str>,
    actions: Vec<SubAction>,
    cached_schema: OnceLock<Value>,
}

impl ConsolidatedTool {
    pub(crate) fn new(
        name: &'static str,
        description: &'static str,
        required_scope: SessionScope,
        default_action: Option<&'static str>,
        actions: Vec<SubAction>,
    ) -> Self {
        debug_assert!(!actions.is_empty(), "{name}: actions must not be empty");
        if let Some(def) = default_action {
            debug_assert!(
                actions.iter().any(|a| a.action == def),
                "{name}: default_action `{def}` not in actions"
            );
        }
        for sub in &actions {
            debug_assert!(
                required_scope.satisfies(sub.tool.required_scope()),
                "{name}({}): outer scope {:?} does not satisfy inner scope {:?}",
                sub.action,
                required_scope,
                sub.tool.required_scope()
            );
        }
        Self {
            name,
            description,
            required_scope,
            default_action,
            actions,
            cached_schema: OnceLock::new(),
        }
    }

    fn build_merged_schema(&self) -> Value {
        let mut props = Map::new();
        let action_values: Vec<Value> = self
            .actions
            .iter()
            .map(|a| Value::String(a.action.to_string()))
            .collect();
        let action_desc = match self.default_action {
            Some(def) => format!("Action to execute (default: \"{def}\")"),
            None => "Action to execute".to_string(),
        };
        props.insert(
            "action".to_string(),
            json!({
                "type": "string",
                "enum": action_values,
                "description": action_desc,
            }),
        );

        for sub in &self.actions {
            let sub_schema = sub.tool.input_schema();
            let Some(sub_props) = sub_schema.get("properties").and_then(Value::as_object) else {
                continue;
            };
            for (k, v) in sub_props {
                // 冲突键（如 ProposalsResolveTool 自身的 `action`）已由外层枚举值展开。
                if k == "action" {
                    continue;
                }
                match props.get(k) {
                    None => {
                        props.insert(k.clone(), v.clone());
                    }
                    Some(existing) => {
                        let merged = merge_property_schema(existing, v);
                        props.insert(k.clone(), merged);
                    }
                }
            }
        }

        let mut schema = Map::new();
        schema.insert("type".to_string(), json!("object"));
        schema.insert("properties".to_string(), Value::Object(props));
        if self.default_action.is_none() {
            schema.insert("required".to_string(), json!(["action"]));
        }
        schema.insert("additionalProperties".to_string(), json!(false));
        Value::Object(schema)
    }
}

fn collect_schema_types(schema: &Value) -> Option<Vec<String>> {
    match schema.get("type") {
        Some(Value::String(s)) => Some(vec![s.clone()]),
        Some(Value::Array(arr)) => {
            let list: Vec<String> = arr
                .iter()
                .filter_map(Value::as_str)
                .map(str::to_string)
                .collect();
            (!list.is_empty()).then_some(list)
        }
        _ => None,
    }
}

fn merge_number_bound(a: Option<&Value>, b: Option<&Value>, take_min: bool) -> Option<Value> {
    let (Some(va), Some(vb)) = (a, b) else {
        return None;
    };
    let (Some(fa), Some(fb)) = (va.as_f64(), vb.as_f64()) else {
        return None;
    };
    if take_min {
        Some(if fa <= fb { va.clone() } else { vb.clone() })
    } else {
        Some(if fa >= fb { va.clone() } else { vb.clone() })
    }
}

/// 将两个子动作同名属性的 JSON Schema 合并为宽松超集，避免外层误杀合法子动作参数；
/// 精确校验随后在 `ConsolidatedTool::call` 中由具体子动作 Schema 严格执行。
fn merge_property_schema(a: &Value, b: &Value) -> Value {
    if a == b {
        return a.clone();
    }
    let mut out = Map::new();

    if let (Some(ta), Some(tb)) = (collect_schema_types(a), collect_schema_types(b)) {
        let mut combined = ta;
        for t in tb {
            if !combined.contains(&t) {
                combined.push(t);
            }
        }
        if combined.len() == 1 {
            out.insert("type".to_string(), Value::String(combined.remove(0)));
        } else {
            out.insert(
                "type".to_string(),
                Value::Array(combined.into_iter().map(Value::String).collect()),
            );
        }
    }

    if let Some(v) = merge_number_bound(a.get("minimum"), b.get("minimum"), true) {
        out.insert("minimum".to_string(), v);
    }
    if let Some(v) = merge_number_bound(a.get("maximum"), b.get("maximum"), false) {
        out.insert("maximum".to_string(), v);
    }
    if let Some(v) = merge_number_bound(a.get("minLength"), b.get("minLength"), true) {
        out.insert("minLength".to_string(), v);
    }
    if let Some(v) = merge_number_bound(a.get("maxLength"), b.get("maxLength"), false) {
        out.insert("maxLength".to_string(), v);
    }
    if let Some(v) = merge_number_bound(a.get("minItems"), b.get("minItems"), true) {
        out.insert("minItems".to_string(), v);
    }
    if let Some(v) = merge_number_bound(a.get("maxItems"), b.get("maxItems"), false) {
        out.insert("maxItems".to_string(), v);
    }

    if let (Some(Value::Array(ea)), Some(Value::Array(eb))) = (a.get("enum"), b.get("enum")) {
        let mut combined = ea.clone();
        for item in eb {
            if !combined.contains(item) {
                combined.push(item.clone());
            }
        }
        out.insert("enum".to_string(), Value::Array(combined));
    }

    for key in [
        "pattern",
        "items",
        "properties",
        "required",
        "additionalProperties",
        "oneOf",
    ] {
        if let (Some(va), Some(vb)) = (a.get(key), b.get(key)) {
            if va == vb {
                out.insert(key.to_string(), va.clone());
            }
        }
    }

    if let Some(desc) = a
        .get("description")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .or_else(|| {
            b.get("description")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
        })
    {
        out.insert("description".to_string(), Value::String(desc.to_string()));
    }

    Value::Object(out)
}

impl McpTool for ConsolidatedTool {
    fn name(&self) -> &'static str {
        self.name
    }

    fn description(&self) -> &'static str {
        self.description
    }

    fn input_schema(&self) -> Value {
        self.cached_schema
            .get_or_init(|| self.build_merged_schema())
            .clone()
    }

    fn required_scope(&self) -> SessionScope {
        self.required_scope
    }

    fn call<'a>(
        &'a self,
        ctx: &'a ToolContext,
        args: &'a Value,
    ) -> ToolFuture<'a, Result<Value, ToolError>> {
        Box::pin(async move {
            let Some(map) = args.as_object() else {
                return Err(ToolError::invalid_params(format!(
                    "{}: `arguments` 必须是 JSON object",
                    self.name
                )));
            };

            let action_str: &str = match map.get("action") {
                None | Some(Value::Null) => match self.default_action {
                    Some(def) => def,
                    None => {
                        let allowed: Vec<&str> = self.actions.iter().map(|a| a.action).collect();
                        return Err(ToolError::invalid_params(format!(
                            "{}: 缺少必填参数 `action`（允许: {}）",
                            self.name,
                            allowed.join(" | ")
                        )));
                    }
                },
                Some(Value::String(s)) => s.as_str(),
                Some(other) => {
                    return Err(ToolError::invalid_params(format!(
                        "{}: `action` 必须是字符串，实际收到 {other}",
                        self.name
                    )));
                }
            };

            let Some(sub) = self.actions.iter().find(|a| a.action == action_str) else {
                let allowed: Vec<&str> = self.actions.iter().map(|a| a.action).collect();
                return Err(ToolError::invalid_params(format!(
                    "{}: 未知 action `{action_str}`（允许: {}）",
                    self.name,
                    allowed.join(" | ")
                )));
            };

            let mut sub_map = map.clone();
            sub_map.remove("action");
            if let Some(inner_action) = sub.fixed_inner_action {
                sub_map.insert("action".to_string(), Value::String(inner_action.to_string()));
            }
            let sub_args = Value::Object(sub_map);
            let sub_schema = sub.tool.input_schema();
            let normalized = if may_contain_canonical_alias_key(&sub_args) {
                normalize_canonical_param_aliases(&sub_schema, &sub_args)
            } else {
                sub_args
            };
            let display_name = ctx.caller_tool_naming.format_tool_name(self.name);
            let label = format!("{display_name}({})", sub.action);
            validate_arguments_against_schema_with_prefix(&label, &sub_schema, &normalized)?;
            sub.tool.call(ctx, &normalized).await
        })
    }
}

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
        "Zero-LLM workflow routing & setup gate diagnostics (action: next [default] | director_check).",
        SessionScope::Read,
        Some("next"),
        vec![
            SubAction::new("next", Arc::new(WorkflowNextTool)),
            SubAction::new("director_check", Arc::new(DirectorCheckTool)),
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

pub(super) fn build_workflow_settle_arc_tool() -> Arc<dyn McpTool> {
    Arc::new(ConsolidatedTool::new(
        "workflow.settle_arc",
        "Zero-LLM arc settlement & director phase gate commit (action: settle_arc [default] | commit_phase).",
        SessionScope::Project,
        Some("settle_arc"),
        vec![
            SubAction::new("settle_arc", Arc::new(WorkflowSettleArcTool)),
            SubAction::new("commit_phase", Arc::new(DirectorCommitPhaseTool)),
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
        "Read-only book rules, writing guidelines & De-AI rules (action: get [default] | list_anti_ai_rules).",
        SessionScope::Read,
        Some("get"),
        vec![
            SubAction::new("get", Arc::new(RulesGetTool)),
            SubAction::new("list_anti_ai_rules", Arc::new(ReviewListAntiAiRulesTool)),
        ],
    ))
}

pub(super) fn build_rules_upsert_tool() -> Arc<dyn McpTool> {
    Arc::new(ConsolidatedTool::new(
        "rules.upsert",
        "Zero-LLM book rules & world invariants/secrecy-locks writes (action: book_rules [default] | invariants).",
        SessionScope::Project,
        Some("book_rules"),
        vec![
            SubAction::new("book_rules", Arc::new(RulesUpsertBookRulesTool)),
            SubAction::new("invariants", Arc::new(RulesUpsertInvariantsTool)),
        ],
    ))
}

pub(super) fn build_gate_check_tool() -> Arc<dyn McpTool> {
    Arc::new(ConsolidatedTool::new(
        "gate.check",
        "Zero-LLM deterministic P0/P1 gates (action: mechanical [default] | secrecy_locks | spatiotemporal | compliance_and_originality).",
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
        "Zero-LLM review diagnostics (action: impact | follow_up_queue | memory_lint | macro_fatigue_scan | compare_revisions | audit_character_voices | scene_info_delta).",
        SessionScope::Read,
        None,
        vec![
            SubAction::new("impact", Arc::new(ReviewAnalyzeImpactTool)),
            SubAction::new("follow_up_queue", Arc::new(ReviewFollowUpQueueTool)),
            SubAction::new("memory_lint", Arc::new(ReviewMemoryLintTool)),
            SubAction::new("macro_fatigue_scan", Arc::new(ReviewMacroFatigueScanTool)),
            SubAction::new("compare_revisions", Arc::new(ReviewCompareRevisionsTool)),
            SubAction::new(
                "audit_character_voices",
                Arc::new(ReviewAuditCharacterVoicesTool),
            ),
            SubAction::new("scene_info_delta", Arc::new(ReviewSceneInfoDeltaTool)),
        ],
    ))
}

pub(super) fn build_audit_read_tool() -> Arc<dyn McpTool> {
    Arc::new(ConsolidatedTool::new(
        "audit.read",
        "Zero-LLM long-form health, pacing cadence, outline drift, setup-payoff sufficiency, commercial conversion, chase debts & post-accept proposals (action: longform_health [default] | pacing_cadence | list_chase_debts | proposals_list | outline_drift | setup_payoff_sufficiency | commercial_conversion).",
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
        ],
    ))
}

pub(super) fn build_audit_resolve_tool() -> Arc<dyn McpTool> {
    let proposals: Arc<dyn McpTool> = Arc::new(ProposalsResolveTool);
    Arc::new(ConsolidatedTool::new(
        "audit.resolve",
        "Zero-LLM chase-debt & post-accept proposal resolution (action: chase_debt | proposal_accept | proposal_reject | proposal_prune).",
        SessionScope::Project,
        None,
        vec![
            SubAction::new("chase_debt", Arc::new(AuditResolveChaseDebtTool)),
            SubAction::with_inner_action("proposal_accept", "accept", Arc::clone(&proposals)),
            SubAction::with_inner_action("proposal_reject", "reject", Arc::clone(&proposals)),
            SubAction::with_inner_action("proposal_prune", "prune", proposals),
        ],
    ))
}

pub(super) fn build_canon_query_tool() -> Arc<dyn McpTool> {
    Arc::new(ConsolidatedTool::new(
        "canon.query",
        "Read-only canon graph query, POV cognition isolation, chapter provenance & zero-LLM contradiction detection (action: query [default] | facts_known_by | episodes | detect_contradictions).",
        SessionScope::Read,
        Some("query"),
        vec![
            SubAction::new("query", Arc::new(CanonQueryTool)),
            SubAction::new("facts_known_by", Arc::new(CanonFactsKnownByTool)),
            SubAction::new("episodes", Arc::new(CanonEpisodesTool)),
            SubAction::new(
                "detect_contradictions",
                Arc::new(CanonDetectContradictionsTool),
            ),
        ],
    ))
}

pub(super) fn build_canon_write_tool() -> Arc<dyn McpTool> {
    Arc::new(ConsolidatedTool::new(
        "canon.write",
        "Full-scope formal canon graph mutations & auto-supersede planner (action: ingest_episode | upsert_entities | supersede_edges | auto_supersede_plan).",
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
        "Zero-LLM staged snapshot & projection maintenance (action: prune_orphans [default] | rebuild_community_summary | retry_failed | merge_aliases).",
        SessionScope::Project,
        Some("prune_orphans"),
        vec![
            SubAction::new("prune_orphans", Arc::new(SnapshotPruneOrphansTool)),
            SubAction::new(
                "rebuild_community_summary",
                Arc::new(ProjectionRebuildCommunitySummaryTool),
            ),
            SubAction::new("retry_failed", Arc::new(ProjectionRetryFailedTool)),
            SubAction::new("merge_aliases", Arc::new(EntityMergeAliasesTool)),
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
            SubAction::new(
                "inspect_state_ledger",
                Arc::new(PlanningInspectStateLedgerTool),
            ),
            SubAction::new("suggest_callbacks", Arc::new(PlanningSuggestCallbacksTool)),
            SubAction::new("foreshadowing_list", Arc::new(ForeshadowingListTool)),
            SubAction::new(
                "foreshadowing_calendar",
                Arc::new(ForeshadowingUpcomingCalendarTool),
            ),
        ],
    ))
}

pub(super) fn build_planning_upsert_tool() -> Arc<dyn McpTool> {
    Arc::new(ConsolidatedTool::new(
        "planning.upsert",
        "Zero-LLM planning graph mutations, outline reanchor & causal-chain linkage (action: scene_beat | storyline | chronicle | character_state | emotional_arc | resource_ledger | pacing_blueprint | compass | foreshadowing | subplot | entity | bulk_seed | reanchor_outline | link_causal_chain).",
        SessionScope::Project,
        None,
        vec![
            SubAction::new("scene_beat", Arc::new(PlanningUpsertSceneBeatTool)),
            SubAction::new("storyline", Arc::new(PlanningUpsertStorylineTool)),
            SubAction::new("chronicle", Arc::new(PlanningUpsertChronicleTool)),
            SubAction::new(
                "character_state",
                Arc::new(PlanningUpsertCharacterStateTool),
            ),
            SubAction::new("emotional_arc", Arc::new(PlanningUpsertEmotionalArcTool)),
            SubAction::new(
                "resource_ledger",
                Arc::new(PlanningUpsertResourceLedgerTool),
            ),
            SubAction::new(
                "pacing_blueprint",
                Arc::new(PlanningUpsertPacingBlueprintTool),
            ),
            SubAction::new("compass", Arc::new(CompassUpdateTool)),
            SubAction::new("foreshadowing", Arc::new(ForeshadowingUpsertTool)),
            SubAction::new("subplot", Arc::new(SubplotUpsertTool)),
            SubAction::new("entity", Arc::new(EntityUpsertTool)),
            SubAction::new("bulk_seed", Arc::new(BulkSeedPlanningGraphTool)),
            SubAction::new("reanchor_outline", Arc::new(PlanningReanchorOutlineTool)),
            SubAction::new("link_causal_chain", Arc::new(PlanningLinkCausalChainTool)),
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

pub(super) fn build_ops_read_tool() -> Arc<dyn McpTool> {
    Arc::new(ConsolidatedTool::new(
        "ops.read",
        "Zero-LLM read-only studio workbench overview, export readiness, diagnostics, pipeline telemetry, backups & UI views (action: workbench_overview [default] | export_readiness | diagnostics | list_backups | list_views | pipeline_telemetry).",
        SessionScope::Read,
        Some("workbench_overview"),
        vec![
            SubAction::new("workbench_overview", Arc::new(OpsWorkbenchOverviewTool)),
            SubAction::new("export_readiness", Arc::new(OpsExportReadinessTool)),
            SubAction::new("diagnostics", Arc::new(OpsDiagnosticsTool)),
            SubAction::new("list_backups", Arc::new(OpsListBackupsTool)),
            SubAction::new("list_views", Arc::new(UiListViewsTool)),
            SubAction::new("pipeline_telemetry", Arc::new(OpsPipelineTelemetryTool)),
        ],
    ))
}

pub(super) fn build_ops_lease_tool() -> Arc<dyn McpTool> {
    Arc::new(ConsolidatedTool::new(
        "ops.lease",
        "Zero-LLM multi-agent resource lease lifecycle in .novel/leases.json (action: acquire | release).",
        SessionScope::Project,
        None,
        vec![
            SubAction::new("acquire", Arc::new(OpsAcquireLeaseTool)),
            SubAction::new("release", Arc::new(OpsReleaseLeaseTool)),
        ],
    ))
}

/// 注册 99 条旧名兼容映射（仅覆盖 128→51 合并项，严禁包含已物理删除的 20 个幽灵工具）。
const SIMPLE_LEGACY_ALIASES: &[(&str, &str, &str)] = &[
        // Meta / App / Admin
        ("app.ping", "app.info", "ping"),
        ("app.status", "app.info", "status"),
        ("settings.schema", "settings.manage", "schema"),
        ("settings.list", "settings.manage", "list"),
        ("settings.get", "settings.manage", "get"),
        ("settings.set", "settings.manage", "set"),
        ("mcp.set_port", "mcp.admin", "set_port"),
        ("mcp.sync_client_config", "mcp.admin", "sync_client_config"),
        // Project / UI
        ("project.create", "project.manage", "create"),
        ("project.open", "project.manage", "open"),
        ("project.switch", "project.manage", "switch"),
        ("ui.list_views", "ops.read", "list_views"),
        // Workflow / Bundle
        ("director.check", "workflow.next", "director_check"),
        (
            "batch.prepare_volume_pack",
            "workflow.prepare_chapter_bundle",
            "volume_pack",
        ),
        (
            "director.commit_phase",
            "workflow.settle_arc",
            "commit_phase",
        ),
        // Chapters
        ("chapter.list", "chapter.read", "list"),
        ("chapter.search", "chapter.read", "search"),
        (
            "chapter.batch_import_verified",
            "chapter.commit_bundle",
            "batch_import_verified",
        ),
        // Drafts
        ("draft.list", "draft.read", "list"),
        ("draft.diff", "draft.read", "diff"),
        // Context / Rules / Gates
        ("review.list_anti_ai_rules", "rules.get", "list_anti_ai_rules"),
        ("rules.upsert_book_rules", "rules.upsert", "book_rules"),
        ("rules.upsert_invariants", "rules.upsert", "invariants"),
        ("gate.check_mechanical", "gate.check", "mechanical"),
        ("gate.check_secrecy_locks", "gate.check", "secrecy_locks"),
        // Review / Audit
        ("review.l9_diagnose", "review.audit_bundle", "l9_diagnose"),
        ("review.analyze_impact", "review.analyze", "impact"),
        ("review.follow_up_queue", "review.analyze", "follow_up_queue"),
        ("review.memory_lint", "review.analyze", "memory_lint"),
        (
            "review.macro_fatigue_scan",
            "review.analyze",
            "macro_fatigue_scan",
        ),
        (
            "review.compare_revisions",
            "review.analyze",
            "compare_revisions",
        ),
        (
            "review.audit_character_voices",
            "review.analyze",
            "audit_character_voices",
        ),
        ("audit.longform_health", "audit.read", "longform_health"),
        ("audit.pacing_cadence", "audit.read", "pacing_cadence"),
        ("audit.list_chase_debts", "audit.read", "list_chase_debts"),
        ("proposals.list", "audit.read", "proposals_list"),
        ("audit.resolve_chase_debt", "audit.resolve", "chase_debt"),
        // Canon / Snapshots
        ("canon.facts_known_by", "canon.query", "facts_known_by"),
        ("canon.episodes", "canon.query", "episodes"),
        ("canon.ingest_episode", "canon.write", "ingest_episode"),
        ("canon.upsert_entities", "canon.write", "upsert_entities"),
        ("canon.supersede_edges", "canon.write", "supersede_edges"),
        ("snapshot.prune_orphans", "snapshot.maintenance", "prune_orphans"),
        (
            "projection.rebuild_community_summary",
            "snapshot.maintenance",
            "rebuild_community_summary",
        ),
        ("projection.retry_failed", "snapshot.maintenance", "retry_failed"),
        ("entity.merge_aliases", "snapshot.maintenance", "merge_aliases"),
        // Planning / World / Character
        ("planning.list_scene_beats", "planning.read", "list_scene_beats"),
        ("planning.list_storylines", "planning.read", "list_storylines"),
        ("planning.list_chronicle", "planning.read", "list_chronicle"),
        (
            "planning.inspect_state_ledger",
            "planning.read",
            "inspect_state_ledger",
        ),
        ("planning.suggest_callbacks", "planning.read", "suggest_callbacks"),
        ("foreshadowing.list", "planning.read", "foreshadowing_list"),
        (
            "foreshadowing.upcoming_calendar",
            "planning.read",
            "foreshadowing_calendar",
        ),
        ("planning.upsert_scene_beat", "planning.upsert", "scene_beat"),
        ("planning.upsert_storyline", "planning.upsert", "storyline"),
        ("planning.upsert_chronicle", "planning.upsert", "chronicle"),
        (
            "planning.upsert_character_state",
            "planning.upsert",
            "character_state",
        ),
        (
            "planning.upsert_emotional_arc",
            "planning.upsert",
            "emotional_arc",
        ),
        (
            "planning.upsert_resource_ledger",
            "planning.upsert",
            "resource_ledger",
        ),
        (
            "planning.upsert_pacing_blueprint",
            "planning.upsert",
            "pacing_blueprint",
        ),
        ("compass.update", "planning.upsert", "compass"),
        ("foreshadowing.upsert", "planning.upsert", "foreshadowing"),
        ("subplot.upsert", "planning.upsert", "subplot"),
        ("entity.upsert", "planning.upsert", "entity"),
        ("bulk.seed_planning_graph", "planning.upsert", "bulk_seed"),
        ("world.inspect", "world.read", "inspect"),
        ("world.list_assets", "world.read", "list_assets"),
        ("world.list_sources", "world.read", "list_sources"),
        ("world.read_source", "world.read", "read_source"),
        ("world.upsert_section", "world.upsert", "section"),
        ("director.upsert_world", "world.upsert", "director_world"),
        ("character.list_auras", "character.read", "list_auras"),
        ("character.get_aura", "character.read", "get_aura"),
        ("character.inspect_states", "character.read", "inspect_states"),
        ("character.upsert_aura", "character.upsert", "upsert_aura"),
        ("character.set_aura_binding", "character.upsert", "set_aura_binding"),
        // Knowledge / Skills / Creative / Ops
        ("knowledge.search", "knowledge.query", "search"),
        ("knowledge.list", "knowledge.query", "list"),
        ("knowledge.read", "knowledge.query", "read"),
        ("web.search", "web.fetch", "search"),
        ("web.read_page", "web.fetch", "read_page"),
        ("skills.list", "skills.read", "list"),
        ("skills.get", "skills.read", "get"),
        ("deduction.list", "skills.read", "deduction_list"),
        ("deduction.read", "skills.read", "deduction_read"),
        ("style.exemplars", "skills.read", "style_exemplars"),
        ("reference.inspect_pack", "reference.query", "inspect_pack"),
        ("reference.search_pack", "reference.query", "search_pack"),
        (
            "creative.list_book_analyses",
            "creative.book_analysis_read",
            "list",
        ),
        (
            "creative.inspect_book_analysis",
            "creative.book_analysis_read",
            "inspect",
        ),
        (
            "creative.read_book_analysis_chapters",
            "creative.book_analysis_read",
            "read_chapters",
        ),
        (
            "creative.compare_book_analyses",
            "creative.book_analysis_read",
            "compare",
        ),
        (
            "creative.import_book_analysis_artifacts",
            "creative.book_analysis_write",
            "import_artifacts",
        ),
        (
            "creative.upsert_writing_style_preset",
            "creative.book_analysis_write",
            "upsert_style_preset",
        ),
        ("ops.workbench_overview", "ops.read", "workbench_overview"),
        ("ops.export_readiness", "ops.read", "export_readiness"),
        ("ops.diagnostics", "ops.read", "diagnostics"),
        ("ops.list_backups", "ops.read", "list_backups"),
        // Phase 4 (#116-#119) 14 项子动作直调兼容映射（确保全部 16 个功能名 100% 直接可调）
        ("audit.outline_drift", "audit.read", "outline_drift"),
        (
            "audit.setup_payoff_sufficiency",
            "audit.read",
            "setup_payoff_sufficiency",
        ),
        (
            "audit.commercial_conversion",
            "audit.read",
            "commercial_conversion",
        ),
        (
            "planning.reanchor_outline",
            "planning.upsert",
            "reanchor_outline",
        ),
        (
            "planning.link_causal_chain",
            "planning.upsert",
            "link_causal_chain",
        ),
        ("world.upsert_topology", "world.upsert", "topology"),
        ("gate.check_spatiotemporal", "gate.check", "spatiotemporal"),
        (
            "gate.check_compliance_and_originality",
            "gate.check",
            "compliance_and_originality",
        ),
        (
            "canon.detect_contradictions",
            "canon.query",
            "detect_contradictions",
        ),
        (
            "canon.auto_supersede_plan",
            "canon.write",
            "auto_supersede_plan",
        ),
        ("ops.pipeline_telemetry", "ops.read", "pipeline_telemetry"),
        ("ops.acquire_lease", "ops.lease", "acquire"),
        ("ops.release_lease", "ops.lease", "release"),
        ("review.scene_info_delta", "review.analyze", "scene_info_delta"),
    ];

pub(super) fn register_legacy_aliases(r: &mut ToolRegistry) {
    for &(legacy, canonical, action) in SIMPLE_LEGACY_ALIASES {
        r.register_legacy_alias(
            legacy,
            LegacyAliasTarget {
                canonical_tool: canonical,
                default_action: action,
                prefix_existing_action: false,
            },
        );
    }

    // `proposals.resolve` 入参自身含 `action: "accept" | "reject" | "prune"`，
    // 路由到 `audit.resolve` 的 `proposal_accept` / `proposal_reject` / `proposal_prune`。
    r.register_legacy_alias(
        "proposals.resolve",
        LegacyAliasTarget {
            canonical_tool: "audit.resolve",
            default_action: "proposal",
            prefix_existing_action: true,
        },
    );
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use crate::mcp_server::session::{SessionScope, ToolExposureMode, ToolNamingStyle, ToolProfile};
    use crate::mcp_server::tools::build_registry;

    const DELETED_GHOSTS: [&str; 20] = [
        "pipeline.run_chapter",
        "pipeline.status",
        "gate.run",
        "chapter.batch",
        "director.advance",
        "outline.generate",
        "export.run",
        "chapter.write_direct",
        "memory.write",
        "undo_last",
        "creative.inspect_hub",
        "creative.list_simulations",
        "creative.get_simulation_detail",
        "creative.upsert_simulation",
        "creative.inspect_style_engine",
        "creative.upsert_style_engine",
        "world.list_genres",
        "world.set_genre",
        "ops.status_dashboard",
        "context.inspect",
    ];

    #[test]
    fn phase3_registry_converges_to_51_tools_with_aliases_hidden_and_20_ghosts_deleted() {
        let reg = build_registry();
        assert_eq!(reg.len(), 54, "Phase 4 硬指标：全量注册工具必须精确为 54 (<= 65)");
        assert_eq!(reg.privileged_tools().len(), 28);

        // 全量 tools/list 严格等于 54，不暴露任何 legacy alias 或已删幽灵工具
        let full_list = reg.list_for_style_and_mode(
            SessionScope::Full,
            ToolProfile::FullLegacy,
            ToolNamingStyle::Dot,
            ToolExposureMode::Full,
        );
        let full_names: Vec<&str> = full_list["tools"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|v| v["name"].as_str())
            .collect();
        assert_eq!(full_names.len(), 54);

        // 20 个已删幽灵工具既不在注册表，也没有任何 legacy alias（点号或下划线均不可路由）
        for ghost in DELETED_GHOSTS {
            assert!(!full_names.contains(&ghost), "幽灵工具不得出现在 tools/list: {ghost}");
            assert!(reg.resolve_call(ghost, &json!({})).is_none(), "幽灵工具不得有别名: {ghost}");
            let wire = ghost.replace('.', "_");
            assert!(reg.resolve_call(&wire, &json!({})).is_none(), "幽灵工具下划线名不得有别名: {wire}");
        }

        // 代表性 legacy aliases + 全部 14 项 Phase 4 折叠工具别名不出现在 tools/list，但 resolve_call 可无缝路由并补齐 action
        for (alias, expected_canonical, expected_action) in [
            ("app.ping", "app.info", "ping"),
            ("draft.list", "draft.read", "list"),
            ("chapter.list", "chapter.read", "list"),
            ("gate.check_mechanical", "gate.check", "mechanical"),
            ("foreshadowing.list", "planning.read", "foreshadowing_list"),
            ("audit.longform_health", "audit.read", "longform_health"),
            ("review.l9_diagnose", "review.audit_bundle", "l9_diagnose"),
            ("canon.facts_known_by", "canon.query", "facts_known_by"),
            ("audit.outline_drift", "audit.read", "outline_drift"),
            ("audit.setup_payoff_sufficiency", "audit.read", "setup_payoff_sufficiency"),
            ("audit.commercial_conversion", "audit.read", "commercial_conversion"),
            ("planning.reanchor_outline", "planning.upsert", "reanchor_outline"),
            ("planning.link_causal_chain", "planning.upsert", "link_causal_chain"),
            ("world.upsert_topology", "world.upsert", "topology"),
            ("gate.check_spatiotemporal", "gate.check", "spatiotemporal"),
            ("gate.check_compliance_and_originality", "gate.check", "compliance_and_originality"),
            ("canon.detect_contradictions", "canon.query", "detect_contradictions"),
            ("canon.auto_supersede_plan", "canon.write", "auto_supersede_plan"),
            ("ops.pipeline_telemetry", "ops.read", "pipeline_telemetry"),
            ("ops.acquire_lease", "ops.lease", "acquire"),
            ("ops.release_lease", "ops.lease", "release"),
            ("review.scene_info_delta", "review.analyze", "scene_info_delta"),
        ] {
            assert!(!full_names.contains(&alias), "legacy alias {alias} 不得出现在 tools/list");
            let (tool, patched) = reg.resolve_call(alias, &json!({})).expect("alias must resolve");
            assert_eq!(tool.name(), expected_canonical);
            let eff = patched.expect("legacy alias must patch default action");
            assert_eq!(eff["action"], json!(expected_action));
        }

        // Phase 4 3 项新增规范工具在 tools/list 直接可见
        for phase4_canonical in ["ops.lease", "editorial.list_annotations", "editorial.compile_patch_plan"] {
            assert!(full_names.contains(&phase4_canonical), "Phase 4 规范工具必须注册: {phase4_canonical}");
        }

        // `proposals.resolve` 保留入参 action 并自动加前缀 `proposal_`
        let (prop_tool, prop_patched) = reg
            .resolve_call("proposals.resolve", &json!({ "action": "accept", "id": "p1" }))
            .expect("proposals.resolve alias");
        assert_eq!(prop_tool.name(), "audit.resolve");
        let prop_eff = prop_patched.expect("proposals.resolve patched args");
        assert_eq!(prop_eff["action"], json!("proposal_accept"));
        assert_eq!(prop_eff["id"], json!("p1"));

        // 四档 Profile Full & Compact 工具数精确核对
        let count = |scope, profile, mode| {
            reg.list_for_style_and_mode(scope, profile, ToolNamingStyle::Dot, mode)["tools"]
                .as_array()
                .unwrap()
                .len()
        };
        assert_eq!(count(SessionScope::Full, ToolProfile::FullLegacy, ToolExposureMode::Full), 54);
        assert_eq!(count(SessionScope::Full, ToolProfile::FullLegacy, ToolExposureMode::Compact), 23);
        assert_eq!(count(SessionScope::Project, ToolProfile::WriterSub, ToolExposureMode::Full), 47);
        assert_eq!(count(SessionScope::Full, ToolProfile::WriterSub, ToolExposureMode::Full), 51);
        assert_eq!(count(SessionScope::Project, ToolProfile::WriterSub, ToolExposureMode::Compact), 16);
        assert_eq!(count(SessionScope::Full, ToolProfile::WriterSub, ToolExposureMode::Compact), 19);
        assert_eq!(count(SessionScope::Read, ToolProfile::Reviewer, ToolExposureMode::Full), 26);
        assert_eq!(count(SessionScope::Project, ToolProfile::Reviewer, ToolExposureMode::Full), 27);
        assert_eq!(count(SessionScope::Full, ToolProfile::Reviewer, ToolExposureMode::Full), 27);
        assert_eq!(count(SessionScope::Project, ToolProfile::Reviewer, ToolExposureMode::Compact), 12);
        assert_eq!(count(SessionScope::Project, ToolProfile::Architect, ToolExposureMode::Full), 40);
        assert_eq!(count(SessionScope::Full, ToolProfile::Architect, ToolExposureMode::Full), 42);
        assert_eq!(count(SessionScope::Project, ToolProfile::Architect, ToolExposureMode::Compact), 15);
        assert_eq!(count(SessionScope::Full, ToolProfile::Architect, ToolExposureMode::Compact), 17);
    }
}
