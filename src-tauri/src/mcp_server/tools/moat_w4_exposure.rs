// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Niko Buddy Contributors

//! W4 阶段 B 工业化写作护城河 MCP 子工具（Part 2，共 9 项）：
//! 11. `review.cast_balance`（Read）— 群像出场均衡度与冷板凳角色扫描
//! 12. `review.retcon_plan`（Read 外层 + `operation=create` 运行时强校验 Project）— 跨章设定回溯修正计划
//! 13. `audit.resolve_retcon_ticket`（Project）— 回溯修正工单状态流转与 SHA-256 验收
//! 14. `canon.world_replay_diff`（Read）— 世界状态按章回放与跨章演进差分
//! 15. `ops.production_cockpit`（Read）— 日产字数、断更风险与滞留草稿驾驶舱
//! 16. `ops.refactor_plan`（Read）— 结构重构影响面预览与零写副作用规划
//! 17. `planning.import_platform_metrics`（Project）— 平台追读/留存指标 CSV/TSV/JSON 导入
//! 18. `audit.platform_attribution`（Read）— 平台追读断崖归因与连续掉队章节定位
//! 19. `audit.scale_inflation`（Read）— 战力/数值膨胀斜率与沉睡体系告警

use serde_json::{json, Value};

use crate::mcp_server::registry::{McpTool, ToolError};
use crate::mcp_server::session::{SessionScope, ToolProfile};
use crate::mcp_server::state_bridge::StateQuery;

use super::moat_w4_industrial::{
    validate_bounded_json_object, validate_opt_multiline, validate_opt_single_line,
    validate_opt_string_list, W4_MAX_CHAPTER_NUM, W4_MAX_NOTES_CHARS, W4_MAX_OBJECT_BYTES,
};
use super::shared::*;

const CAST_WINDOW_VALUES: [u64; 3] = [5, 10, 20];
const COCKPIT_WINDOW_DAYS: [u64; 3] = [7, 14, 30];
const RETCON_OP_ENUM: [&str; 3] = ["list", "create", "compile_patch_plan"];
const RETCON_TICKET_STATUS_ENUM: [&str; 4] = ["pending", "patched", "verified", "dismissed"];
const METRICS_FORMAT_ENUM: [&str; 3] = ["csv", "tsv", "json"];
const METRICS_SOURCE_ENUM: [&str; 4] = ["fanqie", "qidian", "jinjiang", "other"];
const METRICS_MODE_ENUM: [&str; 2] = ["merge", "replace"];
const MAX_METRICS_CONTENT_CHARS: usize = 500_000;

// ── 11. review.cast_balance (Read) ──────────────────────────────────────────

pub struct ReviewCastBalanceTool;

impl McpTool for ReviewCastBalanceTool {
    fn name(&self) -> &'static str {
        "review.cast_balance"
    }

    fn description(&self) -> &'static str {
        "Zero-LLM read-only cast screen-time & ensemble balance analyzer: tracks rolling appearance windows (5/10/20 chapters) and flags cold-benched characters."
    }

    fn input_schema(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "windowSize": { "type": "integer", "enum": [5, 10, 20], "description": "Chapter window" },
                "coldBenchThreshold": { "type": "integer", "minimum": 1, "maximum": 500, "description": "Absent chapters before cold-bench flag" },
                "currentChapter": { "type": "integer", "minimum": 1, "maximum": W4_MAX_CHAPTER_NUM, "description": "Anchor chapter" }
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
            let normalized = normalize_strict_object_args(
                args,
                self.name(),
                &["windowSize", "coldBenchThreshold", "currentChapter"],
                &[],
            )?;
            let val = Value::Object(normalized);
            if let Some(ws) = optional_int_in_range(&val, self.name(), "windowSize", 5, 20)? {
                if !CAST_WINDOW_VALUES.contains(&ws) {
                    return Err(ToolError::invalid_params(format!(
                        "review.cast_balance: `windowSize` 只接受 5 / 10 / 20，收到 {ws}"
                    )));
                }
            }
            let _ = optional_int_in_range(&val, self.name(), "coldBenchThreshold", 1, 500)?;
            let _ =
                optional_int_in_range(&val, self.name(), "currentChapter", 1, W4_MAX_CHAPTER_NUM)?;
            ctx.bridge_query(StateQuery::new("review.cast_balance").with_params(val))
                .await
        })
    }
}

// ── 12. review.retcon_plan (Read + runtime Project guard on create) ─────────

pub struct ReviewRetconPlanTool;

impl McpTool for ReviewRetconPlanTool {
    fn name(&self) -> &'static str {
        "review.retcon_plan"
    }

    fn description(&self) -> &'static str {
        "Zero-LLM retcon impact planner (list [default] | create | compile_patch_plan): lists or compiles surgical patch plans read-only; `operation: \"create\"` enforces Project+ caller scope at runtime and routes to mutating bridge op `review.retcon_plan_create`."
    }

    fn input_schema(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "operation": { "type": "string", "enum": RETCON_OP_ENUM, "description": "Default list; create requires Project scope" },
                "planId": { "type": "string", "minLength": 1, "maxLength": 128 },
                "title": { "type": "string", "minLength": 1, "maxLength": 200 },
                "targetEntity": { "type": "string", "minLength": 1, "maxLength": 200 },
                "oldFact": { "type": "string", "minLength": 1, "maxLength": W4_MAX_NOTES_CHARS },
                "newFact": { "type": "string", "minLength": 1, "maxLength": W4_MAX_NOTES_CHARS },
                "extraTerms": {
                    "type": "array",
                    "maxItems": 200,
                    "items": { "type": "string", "minLength": 1, "maxLength": 200 }
                },
                "replacementMap": {
                    "type": "object",
                    "additionalProperties": { "type": "string", "minLength": 1, "maxLength": 2000 }
                },
                "canonSupersedeMeta": { "type": "object" },
                "maxEditsPerChunk": { "type": "integer", "minimum": 1, "maximum": 25 },
                "leaseHolder": { "type": "string", "minLength": 1, "maxLength": 128 },
                "leaseEtag": { "type": "string", "minLength": 1, "maxLength": 128 }
            },
            "additionalProperties": false
        })
    }

    fn required_scope(&self) -> SessionScope {
        SessionScope::Read
    }

    fn call<'a>(
        &'a self,
        ctx: &'a ToolContext,
        args: &'a Value,
    ) -> ToolFuture<'a, Result<Value, ToolError>> {
        Box::pin(async move {
            let normalized = normalize_strict_lease_object_args(
                args,
                self.name(),
                &[
                    "operation",
                    "planId",
                    "title",
                    "targetEntity",
                    "oldFact",
                    "newFact",
                    "extraTerms",
                    "replacementMap",
                    "canonSupersedeMeta",
                    "maxEditsPerChunk",
                ],
                &[],
            )?;
            validate_opt_single_line(&normalized, self.name(), "planId", 128)?;
            validate_opt_single_line(&normalized, self.name(), "title", 200)?;
            validate_opt_single_line(&normalized, self.name(), "targetEntity", 200)?;
            validate_opt_multiline(&normalized, self.name(), "oldFact", 1, W4_MAX_NOTES_CHARS)?;
            validate_opt_multiline(&normalized, self.name(), "newFact", 1, W4_MAX_NOTES_CHARS)?;
            validate_opt_string_list(&normalized, self.name(), "extraTerms", 200, 200, true)?;
            if let Some(rmap) = normalized.get("replacementMap") {
                validate_bounded_json_object(
                    rmap,
                    self.name(),
                    "replacementMap",
                    W4_MAX_OBJECT_BYTES,
                    false,
                )?;
                if let Some(obj) = rmap.as_object() {
                    if obj.len() > 500 {
                        return Err(ToolError::invalid_params(
                            "review.retcon_plan: `replacementMap` 最多允许 500 项",
                        ));
                    }
                    for (k, v) in obj {
                        validate_single_line_str(k, self.name(), "replacementMap key", 1, 200)?;
                        let s = v.as_str().ok_or_else(|| {
                            ToolError::invalid_params(format!(
                                "review.retcon_plan: `replacementMap[{k}]` 必须是字符串"
                            ))
                        })?;
                        validate_multiline_no_nul(
                            s,
                            self.name(),
                            &format!("replacementMap[{k}]"),
                            1,
                            2000,
                        )?;
                    }
                }
            }
            if let Some(meta) = normalized.get("canonSupersedeMeta") {
                validate_bounded_json_object(
                    meta,
                    self.name(),
                    "canonSupersedeMeta",
                    W4_MAX_OBJECT_BYTES,
                    false,
                )?;
            }
            let val = Value::Object(normalized);
            let op = optional_enum_str(&val, self.name(), "operation", &RETCON_OP_ENUM)?
                .unwrap_or("list");
            let _ = optional_int_in_range(&val, self.name(), "maxEditsPerChunk", 1, 25)?;
            if op == "create" {
                if !ctx.caller_scope.satisfies(SessionScope::Project) {
                    return Err(ToolError::permission(
                        "review.analyze(retcon_plan): `operation: \"create\"` 需要 Project 或更高权限（Read 会话仅允许 list / compile_patch_plan）",
                    ));
                }
                if matches!(ctx.caller_profile, ToolProfile::Reviewer) {
                    return Err(ToolError::permission(
                        "review.analyze(retcon_plan): Reviewer 角色禁止执行 `operation: \"create\"`（仅允许只读 list / compile_patch_plan）",
                    ));
                }
                let _ = require_str(&val, self.name(), "title")?;
                let _ = require_str(&val, self.name(), "targetEntity")?;
                let _ = require_str(&val, self.name(), "oldFact")?;
                let _ = require_str(&val, self.name(), "newFact")?;
                ctx.bridge_query(StateQuery::new("review.retcon_plan_create").with_params(val))
                    .await
            } else {
                ctx.bridge_query(StateQuery::new("review.retcon_plan").with_params(val))
                    .await
            }
        })
    }
}

// ── 13. audit.resolve_retcon_ticket (Project) ───────────────────────────────

pub struct AuditResolveRetconTicketTool;

impl McpTool for AuditResolveRetconTicketTool {
    fn name(&self) -> &'static str {
        "audit.resolve_retcon_ticket"
    }

    fn description(&self) -> &'static str {
        "Zero-LLM resolution of a retcon plan chapter ticket (pending | patched | verified | dismissed) with optional verifiedSha256 and notes. Requires Project scope."
    }

    fn input_schema(&self) -> Value {
        with_lease_schema_properties(json!({
            "type": "object",
            "required": ["planId", "ticketId", "status"],
            "properties": {
                "planId": { "type": "string", "minLength": 1, "maxLength": 128, "description": "Target retcon plan ID" },
                "ticketId": { "type": "string", "minLength": 1, "maxLength": 128, "description": "Target retcon ticket ID" },
                "status": { "type": "string", "enum": RETCON_TICKET_STATUS_ENUM, "description": "New ticket status: pending | patched | verified | dismissed" },
                "notes": { "type": "string", "minLength": 0, "maxLength": W4_MAX_NOTES_CHARS, "description": "Optional resolution notes" },
                "verifiedSha256": { "type": "string", "minLength": 64, "maxLength": 64, "pattern": "^[0-9a-fA-F]{64}$", "description": "Optional 64-hex SHA-256 of the verified patched chapter" }
            },
            "additionalProperties": false
        }))
    }

    fn required_scope(&self) -> SessionScope {
        SessionScope::Project
    }

    fn call<'a>(
        &'a self,
        ctx: &'a ToolContext,
        args: &'a Value,
    ) -> ToolFuture<'a, Result<Value, ToolError>> {
        Box::pin(async move {
            let mut normalized = normalize_strict_lease_object_args(
                args,
                self.name(),
                &["planId", "ticketId", "status", "notes", "verifiedSha256"],
                &["planId", "ticketId", "status"],
            )?;
            let val = Value::Object(normalized.clone());
            let plan_id = require_str(&val, self.name(), "planId")?;
            validate_single_line_str(plan_id, self.name(), "planId", 1, 128)?;
            let ticket_id = require_str(&val, self.name(), "ticketId")?;
            validate_single_line_str(ticket_id, self.name(), "ticketId", 1, 128)?;
            let _ = optional_enum_str(&val, self.name(), "status", &RETCON_TICKET_STATUS_ENUM)?
                .ok_or_else(|| {
                    ToolError::invalid_params("audit.resolve_retcon_ticket: 缺少 `status`")
                })?;
            validate_opt_multiline(&normalized, self.name(), "notes", 0, W4_MAX_NOTES_CHARS)?;
            if let Some(v) = normalized.get("verifiedSha256") {
                let raw = v.as_str().ok_or_else(|| {
                    ToolError::invalid_params(
                        "audit.resolve_retcon_ticket: `verifiedSha256` 必须是字符串",
                    )
                })?;
                let sha = validate_sha256_hex(raw, self.name(), "verifiedSha256")?;
                normalized.insert("verifiedSha256".to_string(), json!(sha));
            }
            ctx.bridge_query(
                StateQuery::new("audit.resolve_retcon_ticket")
                    .with_params(Value::Object(normalized)),
            )
            .await
        })
    }
}

// ── 14. canon.world_replay_diff (Read) ──────────────────────────────────────

pub struct CanonWorldReplayDiffTool;

impl McpTool for CanonWorldReplayDiffTool {
    fn name(&self) -> &'static str {
        "canon.world_replay_diff"
    }

    fn description(&self) -> &'static str {
        "Zero-LLM read-only world-state time-machine replay & diff: reconstructs active canon state at `asOfChapter` or diffs world changes between `fromChapter` and `toChapter`."
    }

    fn input_schema(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "asOfChapter": { "type": "integer", "minimum": 1, "maximum": W4_MAX_CHAPTER_NUM, "description": "Replay chapter" },
                "fromChapter": { "type": "integer", "minimum": 1, "maximum": W4_MAX_CHAPTER_NUM, "description": "Diff start chapter" },
                "toChapter": { "type": "integer", "minimum": 1, "maximum": W4_MAX_CHAPTER_NUM, "description": "Diff end chapter" }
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
            let normalized = normalize_strict_object_args(
                args,
                self.name(),
                &["asOfChapter", "fromChapter", "toChapter"],
                &[],
            )?;
            let val = Value::Object(normalized);
            let _ = optional_int_in_range(&val, self.name(), "asOfChapter", 1, W4_MAX_CHAPTER_NUM)?;
            let from_ch =
                optional_int_in_range(&val, self.name(), "fromChapter", 1, W4_MAX_CHAPTER_NUM)?;
            let to_ch =
                optional_int_in_range(&val, self.name(), "toChapter", 1, W4_MAX_CHAPTER_NUM)?;
            if let (Some(f), Some(t)) = (from_ch, to_ch) {
                if f > t {
                    return Err(ToolError::invalid_params(
                        "canon.world_replay_diff: `fromChapter` 不能大于 `toChapter`",
                    ));
                }
            }
            ctx.bridge_query(StateQuery::new("canon.world_replay_diff").with_params(val))
                .await
        })
    }
}

// ── 15. ops.production_cockpit (Read) ───────────────────────────────────────

pub struct OpsProductionCockpitTool;

impl McpTool for OpsProductionCockpitTool {
    fn name(&self) -> &'static str {
        "ops.production_cockpit"
    }

    fn description(&self) -> &'static str {
        "Zero-LLM read-only serial production cockpit: computes rolling 7/14/30-day word velocity, daily target attainment, streak risk, and stale draft alerts."
    }

    fn input_schema(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "windowDays": { "type": "integer", "enum": [7, 14, 30], "description": "Rolling production window in days: 7 | 14 | 30" },
                "dailyTargetWords": { "type": "integer", "minimum": 100, "maximum": 100_000, "description": "Optional daily word-count target (100..=100000)" },
                "staleDraftDays": { "type": "integer", "minimum": 1, "maximum": 3650, "description": "Optional threshold in days before flagging unaccepted drafts as stale" }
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
            let normalized = normalize_strict_object_args(
                args,
                self.name(),
                &["windowDays", "dailyTargetWords", "staleDraftDays"],
                &[],
            )?;
            let val = Value::Object(normalized);
            if let Some(wd) = optional_int_in_range(&val, self.name(), "windowDays", 7, 30)? {
                if !COCKPIT_WINDOW_DAYS.contains(&wd) {
                    return Err(ToolError::invalid_params(format!(
                        "ops.production_cockpit: `windowDays` 只接受 7 / 14 / 30，收到 {wd}"
                    )));
                }
            }
            let _ = optional_int_in_range(&val, self.name(), "dailyTargetWords", 100, 100_000)?;
            let _ = optional_int_in_range(&val, self.name(), "staleDraftDays", 1, 3650)?;
            ctx.bridge_query(StateQuery::new("ops.production_cockpit").with_params(val))
                .await
        })
    }
}

// ── 16. ops.refactor_plan (Read) ────────────────────────────────────────────

pub struct OpsRefactorPlanTool;

impl McpTool for OpsRefactorPlanTool {
    fn name(&self) -> &'static str {
        "ops.refactor_plan"
    }

    fn description(&self) -> &'static str {
        "Zero-LLM read-only structural refactoring planner: previews chapter split/merge/reorder/renumber impact across outlines, ledgers, and canon references without modifying files."
    }

    fn input_schema(&self) -> Value {
        json!({
            "type": "object",
            "required": ["operation"],
            "properties": {
                "operation": { "type": "object", "description": "Required structured refactor operation descriptor object" }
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
            let normalized =
                normalize_strict_object_args(args, self.name(), &["operation"], &["operation"])?;
            let op = normalized.get("operation").ok_or_else(|| {
                ToolError::invalid_params("ops.refactor_plan: 缺少必填对象参数 `operation`")
            })?;
            validate_bounded_json_object(op, self.name(), "operation", W4_MAX_OBJECT_BYTES, true)?;
            ctx.bridge_query(
                StateQuery::new("ops.refactor_plan").with_params(Value::Object(normalized)),
            )
            .await
        })
    }
}

// ── 17. planning.import_platform_metrics (Project) ──────────────────────────

pub struct PlanningImportPlatformMetricsTool;

impl McpTool for PlanningImportPlatformMetricsTool {
    fn name(&self) -> &'static str {
        "planning.import_platform_metrics"
    }

    fn description(&self) -> &'static str {
        "Zero-LLM importer for external serial platform chapter retention/read-through metrics (csv | tsv | json). Requires Project scope."
    }

    fn input_schema(&self) -> Value {
        with_lease_schema_properties(json!({
            "type": "object",
            "required": ["format", "content"],
            "properties": {
                "format": { "type": "string", "enum": METRICS_FORMAT_ENUM, "description": "Input payload format: csv | tsv | json" },
                "content": { "type": "string", "minLength": 1, "maxLength": MAX_METRICS_CONTENT_CHARS, "description": "Raw CSV/TSV/JSON metrics payload (1..=500000 chars)" },
                "source": { "type": "string", "enum": METRICS_SOURCE_ENUM, "description": "Optional platform source: fanqie | qidian | jinjiang | other" },
                "mode": { "type": "string", "enum": METRICS_MODE_ENUM, "description": "Import mode: merge (default) | replace" }
            },
            "additionalProperties": false
        }))
    }

    fn required_scope(&self) -> SessionScope {
        SessionScope::Project
    }

    fn call<'a>(
        &'a self,
        ctx: &'a ToolContext,
        args: &'a Value,
    ) -> ToolFuture<'a, Result<Value, ToolError>> {
        Box::pin(async move {
            let normalized = normalize_strict_lease_object_args(
                args,
                self.name(),
                &["format", "content", "source", "mode"],
                &["format", "content"],
            )?;
            let val = Value::Object(normalized.clone());
            let _ = optional_enum_str(&val, self.name(), "format", &METRICS_FORMAT_ENUM)?
                .ok_or_else(|| {
                    ToolError::invalid_params("planning.import_platform_metrics: 缺少 `format`")
                })?;
            let content = require_str(&val, self.name(), "content")?;
            validate_multiline_no_nul(
                content,
                self.name(),
                "content",
                1,
                MAX_METRICS_CONTENT_CHARS,
            )?;
            let _ = optional_enum_str(&val, self.name(), "source", &METRICS_SOURCE_ENUM)?;
            let _ = optional_enum_str(&val, self.name(), "mode", &METRICS_MODE_ENUM)?;
            ctx.bridge_query(StateQuery::new("planning.import_platform_metrics").with_params(val))
                .await
        })
    }
}

// ── 18. audit.platform_attribution (Read) ───────────────────────────────────

pub struct AuditPlatformAttributionTool;

impl McpTool for AuditPlatformAttributionTool {
    fn name(&self) -> &'static str {
        "audit.platform_attribution"
    }

    fn description(&self) -> &'static str {
        "Zero-LLM read-only platform retention cliff attribution: correlates imported reader drop-offs with pacing, hooks, and review scores to pinpoint consecutive drop chapters."
    }

    fn input_schema(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "cliffDropThreshold": { "type": "number", "minimum": 0.0, "maximum": 100.0, "description": "Cliff drop threshold" },
                "consecutiveDropChapters": { "type": "integer", "minimum": 2, "maximum": 100, "description": "Min drop streak" },
                "source": { "type": "string", "enum": METRICS_SOURCE_ENUM, "description": "Platform source" },
                "topCount": { "type": "integer", "minimum": 1, "maximum": 200, "description": "Max cliff chapters" }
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
            let normalized = normalize_strict_object_args(
                args,
                self.name(),
                &[
                    "cliffDropThreshold",
                    "consecutiveDropChapters",
                    "source",
                    "topCount",
                ],
                &[],
            )?;
            let val = Value::Object(normalized);
            let _ = optional_enum_str(&val, self.name(), "source", &METRICS_SOURCE_ENUM)?;
            let _ =
                optional_finite_f64_in_range(&val, self.name(), "cliffDropThreshold", 0.0, 100.0)?;
            let _ = optional_int_in_range(&val, self.name(), "consecutiveDropChapters", 2, 100)?;
            let _ = optional_int_in_range(&val, self.name(), "topCount", 1, 200)?;
            ctx.bridge_query(StateQuery::new("audit.platform_attribution").with_params(val))
                .await
        })
    }
}

// ── 19. audit.scale_inflation (Read) ────────────────────────────────────────

pub struct AuditScaleInflationTool;

impl McpTool for AuditScaleInflationTool {
    fn name(&self) -> &'static str {
        "audit.scale_inflation"
    }

    fn description(&self) -> &'static str {
        "Zero-LLM read-only power/economy scale inflation auditor: monitors numeric progression slope across chapter windows and flags runaway multipliers or dormant subsystems."
    }

    fn input_schema(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "windowChapters": { "type": "integer", "minimum": 1, "maximum": 500, "description": "Slope window" },
                "alertMultiplier": { "type": "number", "minimum": 1.0, "maximum": 10000.0, "description": "Alert multiplier" },
                "dormantThresholdChapters": { "type": "integer", "minimum": 1, "maximum": 1000, "description": "Chapter gap before dormant flag" },
                "currentChapter": { "type": "integer", "minimum": 1, "maximum": W4_MAX_CHAPTER_NUM, "description": "Anchor chapter" }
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
            let normalized = normalize_strict_object_args(
                args,
                self.name(),
                &[
                    "windowChapters",
                    "alertMultiplier",
                    "dormantThresholdChapters",
                    "currentChapter",
                ],
                &[],
            )?;
            let val = Value::Object(normalized);
            let _ = optional_int_in_range(&val, self.name(), "windowChapters", 1, 500)?;
            let _ =
                optional_finite_f64_in_range(&val, self.name(), "alertMultiplier", 1.0, 10_000.0)?;
            let _ = optional_int_in_range(&val, self.name(), "dormantThresholdChapters", 1, 1000)?;
            let _ =
                optional_int_in_range(&val, self.name(), "currentChapter", 1, W4_MAX_CHAPTER_NUM)?;
            ctx.bridge_query(StateQuery::new("audit.scale_inflation").with_params(val))
                .await
        })
    }
}
