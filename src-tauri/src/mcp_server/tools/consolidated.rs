// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

//! Phase 3/4（Epic #115 / #149 / #151 / #154）MCP 工具分域参数化收敛分发器。
//!
//! 职责：
//! - 将 128 个保留旧工具按严格 `[SessionScope, ToolProfile]` 权限隔离收敛至 54 个注册工具
//!   （20 独立工具 + 34 个基于 `action` 枚举分发的高内聚域工具）；
//! - 每个子动作 100% 复用既有内部 `McpTool` 实现与精确 JSON Schema 校验；
//! - 向 `ToolRegistry` 注册遗留旧名与子动作直调别名（已拆分至 `consolidated_aliases.rs`，
//!   不进入 `tools/list` 与 `len()`），平滑兼容既有外部客户端调用，绝不包含已物理删除的 20 个幽灵工具。

#[path = "consolidated_aliases.rs"]
mod aliases;
#[path = "consolidated_schema.rs"]
mod schema;

use std::sync::{Arc, OnceLock};

use serde_json::{json, Map, Value};

use crate::mcp_server::project_lifecycle_tools::{
    ProjectCreateTool, ProjectOpenTool, ProjectSwitchTool,
};
use crate::mcp_server::registry::{McpTool, PingTool, ToolError};
use crate::mcp_server::session::{SessionScope, ToolProfile};
use crate::mcp_server::state_bridge::StateQuery;

pub(super) use aliases::register_legacy_aliases;
use schema::merge_property_schema;

use super::moat_phase4_ops::{CanonAutoSupersedePreviewTool, SnapshotBackfillLegacyFactsTool};

use super::schema_validation::{
    may_contain_canonical_alias_key, normalize_canonical_param_aliases,
    validate_arguments_against_schema_with_prefix,
};
use super::shared::{
    normalize_strict_object_args, require_str, validate_ascii_id, validate_draft_id,
    validate_multiline_no_nul, validate_sha256_hex, validate_single_line_str, ToolContext,
    ToolFuture,
};
use super::{
    AppStatusTool, AuditCommercialConversionTool, AuditLedgerHygieneTool, AuditListChaseDebtsTool,
    AuditLongformHealthTool, AuditOutlineDriftTool, AuditPacingCadenceTool,
    AuditResolveChaseDebtTool, AuditSetupPayoffSufficiencyTool, BatchPrepareVolumePackTool,
    BulkSeedPlanningGraphTool, CanonAutoSupersedePlanTool, CanonDetectContradictionsTool,
    CanonEpisodesTool, CanonFactsKnownByTool, CanonIngestEpisodeTool, CanonQueryTool,
    CanonSupersedeEdgesTool, CanonUpsertEntitiesTool, ChapterBatchImportVerifiedTool,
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
    GateCheckSpatiotemporalTool, KnowledgeListTool, KnowledgeReadTool, KnowledgeSearchTool,
    McpSetPortTool, McpSyncClientConfigTool, OpsAcquireLeaseTool, OpsDiagnosticsTool,
    OpsExportReadinessTool, OpsListBackupsTool, OpsPipelineTelemetryTool, OpsReleaseLeaseTool,
    OpsWorkbenchOverviewTool, PlanningInspectStateLedgerTool, PlanningLinkCausalChainTool,
    PlanningListChronicleTool, PlanningListSceneBeatsTool, PlanningListStorylinesTool,
    PlanningReanchorOutlineTool, PlanningSuggestCallbacksTool, PlanningUpsertCharacterStateTool,
    PlanningUpsertChronicleTool, PlanningUpsertEmotionalArcTool, PlanningUpsertPacingBlueprintTool,
    PlanningUpsertResourceLedgerTool, PlanningUpsertSceneBeatTool, PlanningUpsertStorylineTool,
    ProjectionRebuildCommunitySummaryTool, ProjectionRetryFailedTool, ProposalsListTool,
    ProposalsResolveTool, ReferenceInspectPackTool, ReferenceSearchPackTool,
    ReviewAnalyzeImpactTool, ReviewAuditBundleTool, ReviewAuditCharacterVoicesTool,
    ReviewCompareRevisionsTool, ReviewFollowUpQueueTool, ReviewL9DiagnoseTool,
    ReviewListAntiAiRulesTool, ReviewMacroFatigueScanTool, ReviewMemoryLintTool,
    ReviewSceneInfoDeltaTool, RulesGetTool, RulesUpsertBookRulesTool, RulesUpsertInvariantsTool,
    SettingsGetTool, SettingsListTool, SettingsSchemaTool, SettingsSetTool, SkillsGetTool,
    SkillsListTool, SnapshotPruneOrphansTool, SnapshotRepairLedgerHygieneTool,
    SnapshotValidateTool, StyleExemplarsTool, SubplotUpsertTool, UiListViewsTool, WebReadPageTool,
    WebSearchTool, WorkflowNextTool, WorkflowPrepareChapterBundleTool, WorkflowSettleArcTool,
    WorldInspectTool, WorldListAssetsTool, WorldListSourcesTool, WorldReadSourceTool,
    WorldUpsertSectionTool, WorldUpsertTopologyTool,
};

pub(crate) struct SubAction {
    pub action: &'static str,
    pub fixed_inner_action: Option<&'static str>,
    pub tool: Arc<dyn McpTool>,
}

impl SubAction {
    pub(super) fn new(action: &'static str, tool: Arc<dyn McpTool>) -> Self {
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

fn action_required_fields(sub_schema: &Value) -> Vec<String> {
    sub_schema
        .get("required")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(Value::as_str)
                .filter(|k| *k != "action")
                .map(str::to_string)
                .collect()
        })
        .unwrap_or_default()
}

fn example_value_for_prop(key: &str, prop: Option<&Value>) -> Value {
    if let Some(v) = prop.and_then(|p| p.get("enum")?.as_array()?.first()) {
        return v.clone();
    }
    let ty = match prop.and_then(|p| p.get("type")) {
        Some(Value::String(s)) => s.as_str(),
        Some(Value::Array(a)) => a.iter().filter_map(Value::as_str).find(|t| *t != "null").unwrap_or("string"),
        _ => "string",
    };
    match ty {
        "integer" | "number" => json!(1),
        "boolean" => json!(true),
        "array" => json!([]),
        "object" => json!({}),
        _ => Value::String(format!("<{key}>")),
    }
}

fn build_action_example_value(sub_schema: &Value, action: &str, required: &[String]) -> Value {
    let mut obj = Map::new();
    obj.insert("action".to_string(), Value::String(action.to_string()));
    let props = sub_schema.get("properties").and_then(Value::as_object);
    for key in required {
        obj.insert(key.clone(), example_value_for_prop(key, props.and_then(|p| p.get(key))));
    }
    Value::Object(obj)
}

fn enrich_action_invalid_params(mut err: ToolError, sub_schema: &Value, action: &str) -> ToolError {
    if err.code == crate::mcp_server::protocol::INVALID_PARAMS {
        let req = action_required_fields(sub_schema);
        let req_label = if req.is_empty() { "无".to_string() } else { req.join(", ") };
        let example = build_action_example_value(sub_schema, action, &req);
        let ex_str = serde_json::to_string(&example).unwrap_or_else(|_| example.to_string());
        err.message = format!("{}。action `{action}` 必填字段: [{req_label}]；示例调用: {ex_str}", err.message);
    }
    err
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
        let req_summary = self.format_actions_with_required();
        let action_desc = match self.default_action {
            Some(def) => format!("Action to execute (default: \"{def}\"). Required: {req_summary}"),
            None => format!("Action to execute. Required: {req_summary}"),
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

    fn format_actions_with_required(&self) -> String {
        self.actions
            .iter()
            .map(|sub| {
                let req = action_required_fields(&sub.tool.input_schema());
                if req.is_empty() {
                    format!("{}(-)", sub.action)
                } else {
                    format!("{}({})", sub.action, req.join(","))
                }
            })
            .collect::<Vec<_>>()
            .join("; ")
    }

    fn first_action_example_json(&self) -> String {
        let Some(first) = self.actions.first() else {
            return "{}".to_string();
        };
        let sub_schema = first.tool.input_schema();
        let req = action_required_fields(&sub_schema);
        let ex = build_action_example_value(&sub_schema, first.action, &req);
        serde_json::to_string(&ex).unwrap_or_else(|_| ex.to_string())
    }

    fn build_action_schema(&self, sub: &SubAction) -> Value {
        let sub_schema = sub.tool.input_schema();
        let mut props = Map::new();
        let action_desc = if self.default_action == Some(sub.action) {
            format!("Action to execute (pinned to default \"{}\")", sub.action)
        } else {
            format!("Action to execute (pinned to \"{}\")", sub.action)
        };
        props.insert(
            "action".to_string(),
            json!({
                "type": "string",
                "enum": [sub.action],
                "description": action_desc,
            }),
        );
        if let Some(sub_props) = sub_schema.get("properties").and_then(Value::as_object) {
            for (k, v) in sub_props {
                if k == "action" {
                    continue;
                }
                props.insert(k.clone(), v.clone());
            }
        }

        let mut required: Vec<Value> = Vec::new();
        if self.default_action != Some(sub.action) {
            required.push(Value::String("action".to_string()));
        }
        if let Some(sub_req) = sub_schema.get("required").and_then(Value::as_array) {
            for item in sub_req {
                if item.as_str() == Some("action") {
                    continue;
                }
                if !required.contains(item) {
                    required.push(item.clone());
                }
            }
        }

        let mut schema = Map::new();
        schema.insert("type".to_string(), json!("object"));
        schema.insert("properties".to_string(), Value::Object(props));
        if !required.is_empty() {
            schema.insert("required".to_string(), Value::Array(required));
        }
        schema.insert(
            "additionalProperties".to_string(),
            sub_schema
                .get("additionalProperties")
                .cloned()
                .unwrap_or(Value::Bool(false)),
        );
        Value::Object(schema)
    }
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

    fn action_names(&self) -> Option<(Vec<&'static str>, Option<&'static str>)> {
        Some((
            self.actions.iter().map(|a| a.action).collect(),
            self.default_action,
        ))
    }

    fn describe_action(&self, action: &str) -> Option<Value> {
        let sub = self.actions.iter().find(|a| a.action == action)?;
        let available: Vec<&str> = self.actions.iter().map(|a| a.action).collect();
        let sub_schema = sub.tool.input_schema();
        let req = action_required_fields(&sub_schema);
        let example = build_action_example_value(&sub_schema, sub.action, &req);
        let mut out = json!({
            "action": sub.action,
            "description": sub.tool.description(),
            "inputSchema": self.build_action_schema(sub),
            "requiredFields": req,
            "exampleCall": example,
            "availableActions": available,
        });
        if let Some(def) = self.default_action {
            out["defaultAction"] = json!(def);
        }
        Some(out)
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
                        return Err(ToolError::invalid_params(format!(
                            "{}: 缺少必填参数 `action`（允许及必填字段: {}）。示例调用: {}",
                            self.name,
                            self.format_actions_with_required(),
                            self.first_action_example_json()
                        )));
                    }
                },
                Some(Value::String(s)) => s.as_str(),
                Some(other) => {
                    return Err(ToolError::invalid_params(format!(
                        "{}: `action` 必须是字符串，实际收到 {other}（允许及必填字段: {}）。示例调用: {}",
                        self.name,
                        self.format_actions_with_required(),
                        self.first_action_example_json()
                    )));
                }
            };

            let Some(sub) = self.actions.iter().find(|a| a.action == action_str) else {
                return Err(ToolError::invalid_params(format!(
                    "{}: 未知 action `{action_str}`（允许及必填字段: {}）。示例调用: {}",
                    self.name,
                    self.format_actions_with_required(),
                    self.first_action_example_json()
                )));
            };

            let mut sub_map = map.clone();
            sub_map.remove("action");
            if let Some(inner_action) = sub.fixed_inner_action {
                sub_map.insert(
                    "action".to_string(),
                    Value::String(inner_action.to_string()),
                );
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
            if let Err(err) =
                validate_arguments_against_schema_with_prefix(&label, &sub_schema, &normalized)
            {
                return Err(enrich_action_invalid_params(err, &sub_schema, sub.action));
            }
            sub.tool
                .call(ctx, &normalized)
                .await
                .map_err(|err| enrich_action_invalid_params(err, &sub_schema, sub.action))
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
        "Zero-LLM arc settlement, director phase gate commit & 3-chapter batch unit state transitions (action: settle_arc [default] | commit_phase | batch_unit_action).",
        SessionScope::Project,
        Some("settle_arc"),
        vec![
            SubAction::new("settle_arc", Arc::new(WorkflowSettleArcTool)),
            SubAction::new("commit_phase", Arc::new(DirectorCommitPhaseTool)),
            SubAction::new("batch_unit_action", Arc::new(BatchUnitActionGuardTool(EditorialBatchUnitActionTool))),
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
        "Zero-LLM review diagnostics & blind batch-unit scorecard submission (action: impact | follow_up_queue | memory_lint | macro_fatigue_scan | compare_revisions | audit_character_voices | scene_info_delta | batch_unit_record_scorecard).",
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
        ],
    ))
}

pub(super) fn build_audit_read_tool() -> Arc<dyn McpTool> {
    Arc::new(ConsolidatedTool::new(
        "audit.read",
        "Zero-LLM long-form health, pacing cadence, outline drift, setup-payoff sufficiency, commercial conversion, ledger hygiene, snapshot sanity validation, chase debts & post-accept proposals (action: longform_health [default] | pacing_cadence | list_chase_debts | proposals_list | outline_drift | setup_payoff_sufficiency | commercial_conversion | ledger_hygiene | validate_snapshot).",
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
        "Read-only canon graph query, POV cognition isolation, chapter provenance, zero-LLM contradiction detection & dry-run auto-supersede preview (action: query [default] | facts_known_by | episodes | detect_contradictions | auto_supersede_preview).",
        SessionScope::Read,
        Some("query"),
        vec![
            SubAction::new("query", Arc::new(CanonQueryTool)),
            SubAction::new("facts_known_by", Arc::new(CanonFactsKnownByTool)),
            SubAction::new("episodes", Arc::new(CanonEpisodesTool)),
            SubAction::new("detect_contradictions", Arc::new(CanonDetectContradictionsTool)),
            SubAction::new("auto_supersede_preview", Arc::new(CanonAutoSupersedePreviewTool)),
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
        "Zero-LLM staged snapshot, sanity validation, projection, ledger hygiene repair & legacy canon facts maintenance (action: prune_orphans [default] | rebuild_community_summary | retry_failed | merge_aliases | backfill_legacy_facts | validate | repair_ledger_hygiene).",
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
        "Zero-LLM planning graph mutations, outline reanchor & causal-chain linkage (action: scene_beat | storyline | chronicle | character_state | emotional_arc | resource_ledger | pacing_blueprint | compass | foreshadowing | subplot | entity | bulk_seed | reanchor_outline | link_causal_chain).",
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
        "Zero-LLM read-only studio workbench overview, export readiness, platform preflight, diagnostics, pipeline telemetry, backups & UI views (action: workbench_overview [default] | export_readiness | export_platform_preflight | diagnostics | list_backups | list_views | pipeline_telemetry).",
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

#[cfg(test)]
mod tests {
    use serde_json::json;

    use crate::mcp_server::session::{
        SessionScope, ToolExposureMode, ToolNamingStyle, ToolProfile,
    };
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
        assert_eq!(
            reg.len(),
            54,
            "Phase 4 硬指标：全量注册工具必须精确为 54 (<= 65)"
        );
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
            assert!(
                !full_names.contains(&ghost),
                "幽灵工具不得出现在 tools/list: {ghost}"
            );
            assert!(
                reg.resolve_call(ghost, &json!({})).is_none(),
                "幽灵工具不得有别名: {ghost}"
            );
            let wire = ghost.replace('.', "_");
            assert!(
                reg.resolve_call(&wire, &json!({})).is_none(),
                "幽灵工具下划线名不得有别名: {wire}"
            );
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
            (
                "review.scene_info_delta",
                "review.analyze",
                "scene_info_delta",
            ),
            (
                "editorial.batch_unit_status",
                "workflow.next",
                "batch_unit_status",
            ),
            (
                "editorial.batch_unit_action",
                "workflow.settle_arc",
                "batch_unit_action",
            ),
            ("audit.ledger_hygiene", "audit.read", "ledger_hygiene"),
            ("snapshot.validate", "snapshot.maintenance", "validate"),
            (
                "snapshot.repair_ledger_hygiene",
                "snapshot.maintenance",
                "repair_ledger_hygiene",
            ),
        ] {
            assert!(
                !full_names.contains(&alias),
                "legacy alias {alias} 不得出现在 tools/list"
            );
            let (tool, patched) = reg
                .resolve_call(alias, &json!({}))
                .expect("alias must resolve");
            assert_eq!(tool.name(), expected_canonical);
            let eff = patched.expect("legacy alias must patch default action");
            assert_eq!(eff["action"], json!(expected_action));
        }

        // Phase 4 3 项新增规范工具在 tools/list 直接可见
        for phase4_canonical in [
            "ops.lease",
            "editorial.list_annotations",
            "editorial.compile_patch_plan",
        ] {
            assert!(
                full_names.contains(&phase4_canonical),
                "Phase 4 规范工具必须注册: {phase4_canonical}"
            );
        }

        // `proposals.resolve` 保留入参 action 并自动加前缀 `proposal_`
        let (prop_tool, prop_patched) = reg
            .resolve_call(
                "proposals.resolve",
                &json!({ "action": "accept", "id": "p1" }),
            )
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
        for (scope, profile, mode, expected) in [
            (
                SessionScope::Full,
                ToolProfile::FullLegacy,
                ToolExposureMode::Full,
                54,
            ),
            (
                SessionScope::Full,
                ToolProfile::FullLegacy,
                ToolExposureMode::Compact,
                23,
            ),
            (
                SessionScope::Project,
                ToolProfile::WriterSub,
                ToolExposureMode::Full,
                47,
            ),
            (
                SessionScope::Full,
                ToolProfile::WriterSub,
                ToolExposureMode::Full,
                51,
            ),
            (
                SessionScope::Project,
                ToolProfile::WriterSub,
                ToolExposureMode::Compact,
                16,
            ),
            (
                SessionScope::Full,
                ToolProfile::WriterSub,
                ToolExposureMode::Compact,
                19,
            ),
            (
                SessionScope::Read,
                ToolProfile::Reviewer,
                ToolExposureMode::Full,
                26,
            ),
            (
                SessionScope::Project,
                ToolProfile::Reviewer,
                ToolExposureMode::Full,
                27,
            ),
            (
                SessionScope::Full,
                ToolProfile::Reviewer,
                ToolExposureMode::Full,
                27,
            ),
            (
                SessionScope::Project,
                ToolProfile::Reviewer,
                ToolExposureMode::Compact,
                12,
            ),
            (
                SessionScope::Project,
                ToolProfile::Architect,
                ToolExposureMode::Full,
                40,
            ),
            (
                SessionScope::Full,
                ToolProfile::Architect,
                ToolExposureMode::Full,
                42,
            ),
            (
                SessionScope::Project,
                ToolProfile::Architect,
                ToolExposureMode::Compact,
                15,
            ),
            (
                SessionScope::Full,
                ToolProfile::Architect,
                ToolExposureMode::Compact,
                17,
            ),
        ] {
            assert_eq!(
                count(scope, profile, mode),
                expected,
                "{scope:?}/{profile:?}/{mode:?}"
            );
        }
    }

    #[tokio::test]
    async fn issue_178_1_consolidated_schema_and_32602_include_action_required_fields_and_example() {
        let reg = build_registry();
        let ctx = crate::mcp_server::tools::ToolContext::for_test();

        // 1. Merged schema description of `action` lists per-action required fields
        let ops_lease = reg.resolve_tool("ops.lease").expect("ops.lease");
        let schema = ops_lease.input_schema();
        let action_desc = schema["properties"]["action"]["description"]
            .as_str()
            .expect("action description");
        assert!(
            action_desc.contains("Required:"),
            "action description must list required fields: {action_desc}"
        );
        assert!(
            action_desc.contains("acquire(") && action_desc.contains("release("),
            "ops.lease action description must cover acquire/release required fields: {action_desc}"
        );

        // 2. describe_action returns structured requiredFields & exampleCall
        let desc_acquire = ops_lease
            .describe_action("acquire")
            .expect("describe acquire");
        assert!(desc_acquire["requiredFields"].is_array());
        assert_eq!(desc_acquire["exampleCall"]["action"], json!("acquire"));

        // 3. Missing action -> -32602 with allowed actions, required fields & example call
        let missing_err = ops_lease
            .call(&ctx, &json!({}))
            .await
            .expect_err("missing action must fail");
        assert_eq!(
            missing_err.code,
            crate::mcp_server::protocol::INVALID_PARAMS
        );
        assert!(missing_err.message.contains("示例调用:"));
        assert!(missing_err.message.contains("acquire("));

        // 4. Unknown action -> -32602 with allowed actions & example call
        let unknown_err = ops_lease
            .call(&ctx, &json!({ "action": "bogus" }))
            .await
            .expect_err("unknown action must fail");
        assert_eq!(
            unknown_err.code,
            crate::mcp_server::protocol::INVALID_PARAMS
        );
        assert!(unknown_err.message.contains("未知 action `bogus`"));
        assert!(unknown_err.message.contains("示例调用:"));

        // 5. Known action missing required parameter -> -32602 with current action's required fields & example
        let canon_query = reg.resolve_tool("canon.query").expect("canon.query");
        let facts_err = canon_query
            .call(&ctx, &json!({ "action": "facts_known_by" }))
            .await
            .expect_err("missing pov must fail");
        assert_eq!(facts_err.code, crate::mcp_server::protocol::INVALID_PARAMS);
        assert!(
            facts_err.message.contains("action `facts_known_by` 必填字段:"),
            "actual: {}",
            facts_err.message
        );
        assert!(
            facts_err.message.contains("pov"),
            "actual: {}",
            facts_err.message
        );
        assert!(
            facts_err.message.contains("示例调用:"),
            "actual: {}",
            facts_err.message
        );
        assert!(
            facts_err.message.contains("\"action\":\"facts_known_by\""),
            "actual: {}",
            facts_err.message
        );
    }
}
