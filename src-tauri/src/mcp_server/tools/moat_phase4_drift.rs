// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Niko Buddy Contributors

//! Phase 4A（Issue #116）下一代长篇防脱轨双引擎 MCP 工具（共 4 项）：
//! 1. `audit.outline_drift`（Read）— 大纲-正文-指南针三源双向漂移检测
//! 2. `planning.reanchor_outline`（Project）— 弹性重锚方案预览与原子落盘
//! 3. `world.upsert_topology`（Project）— 世界地理拓扑、通行耗时图与伤势状态表更新
//! 4. `gate.check_spatiotemporal`（Read）— 场景级时空/地理可达性/伤势连续性校验

#[cfg(test)]
use std::sync::Arc;

use serde_json::{json, Value};

#[cfg(test)]
use crate::mcp_server::registry::ToolRegistry;
use crate::mcp_server::registry::{McpTool, ToolError};
use crate::mcp_server::session::SessionScope;
use crate::mcp_server::state_bridge::StateQuery;

use super::shared::*;

const MAX_CHAPTER_NUM: u64 = 100_000;
const MAX_TOPOLOGY_ARRAY_ITEMS: usize = 500;
const MAX_OVERRIDE_ITEMS: usize = 200;

fn validate_object_array_field(
    obj: &serde_json::Map<String, Value>,
    tool: &str,
    field: &str,
    max_items: usize,
) -> Result<(), ToolError> {
    let Some(raw) = obj.get(field) else {
        return Ok(());
    };
    let arr = raw.as_array().ok_or_else(|| {
        ToolError::invalid_params(format!("{tool}: `{field}` 必须是 JSON 对象数组"))
    })?;
    if arr.len() > max_items {
        return Err(ToolError::invalid_params(format!(
            "{tool}: `{field}` 最多允许 {max_items} 项"
        )));
    }
    for (idx, item) in arr.iter().enumerate() {
        if !item.is_object() {
            return Err(ToolError::invalid_params(format!(
                "{tool}: `{field}[{idx}]` 必须是 JSON object"
            )));
        }
    }
    Ok(())
}

// ── 1. audit.outline_drift (Read) ───────────────────────────────────────────

pub struct AuditOutlineDriftTool;

impl McpTool for AuditOutlineDriftTool {
    fn name(&self) -> &'static str {
        "audit.outline_drift"
    }

    fn description(&self) -> &'static str {
        "Zero-LLM read-only outline-vs-prose live drift auditor: compares committed chapters and chapter summaries against outline-model.json and story-compass.json to detect chapter offset drift, missed milestones, unplanned branches, and volume boundary conflicts."
    }

    fn input_schema(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "fromChapter": { "type": "integer", "minimum": 1, "maximum": MAX_CHAPTER_NUM, "description": "Optional inclusive start chapter filter" },
                "toChapter": { "type": "integer", "minimum": 1, "maximum": MAX_CHAPTER_NUM, "description": "Optional inclusive end chapter filter" },
                "driftThresholdChapters": { "type": "integer", "minimum": 0, "maximum": 500, "description": "Drift alert threshold in chapters (default 3)" }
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
            let normalized = Value::Object(normalize_strict_object_args(
                args,
                self.name(),
                &["fromChapter", "toChapter", "driftThresholdChapters"],
                &[],
            )?);
            let _ =
                optional_int_in_range(&normalized, self.name(), "fromChapter", 1, MAX_CHAPTER_NUM)?;
            let _ =
                optional_int_in_range(&normalized, self.name(), "toChapter", 1, MAX_CHAPTER_NUM)?;
            let _ =
                optional_int_in_range(&normalized, self.name(), "driftThresholdChapters", 0, 500)?;
            ctx.bridge_query(StateQuery::new("audit.outline_drift").with_params(normalized))
                .await
        })
    }
}

// ── 2. planning.reanchor_outline (Project) ──────────────────────────────────

pub struct PlanningReanchorOutlineTool;

impl McpTool for PlanningReanchorOutlineTool {
    fn name(&self) -> &'static str {
        "planning.reanchor_outline"
    }

    fn description(&self) -> &'static str {
        "Zero-LLM elastic outline re-anchoring planner: computes a conflict-free volume/chapter realignment across outline-model.json and story-compass.json (defaults to dryRun=true diff preview; writes atomically when dryRun=false). Requires Project scope."
    }

    fn input_schema(&self) -> Value {
        with_lease_schema_properties(json!({
            "type": "object",
            "properties": {
                "dryRun": { "type": "boolean", "description": "Preview diff without mutating disk (default true)" },
                "maxShiftChapters": { "type": "integer", "minimum": 0, "maximum": 500, "description": "Maximum automatic chapter shift magnitude (default 15)" },
                "preserveVolumeBoundaries": { "type": "boolean", "description": "Preserve per-volume chapter membership while shifting boundaries contiguously (default true)" },
                "driftThresholdChapters": { "type": "integer", "minimum": 0, "maximum": 500, "description": "Drift threshold used for pre/post conflict checks (default 3)" },
                "customMilestoneOverrides": {
                    "type": "array",
                    "maxItems": MAX_OVERRIDE_ITEMS,
                    "items": {
                        "type": "object",
                        "properties": {
                            "milestoneId": { "type": "string", "minLength": 1, "maxLength": 128 },
                            "targetChapter": { "type": "integer", "minimum": 1, "maximum": MAX_CHAPTER_NUM }
                        },
                        "required": ["milestoneId", "targetChapter"],
                        "additionalProperties": false
                    },
                    "description": "Optional explicit milestone-to-chapter target overrides"
                }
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
                &[
                    "dryRun",
                    "maxShiftChapters",
                    "preserveVolumeBoundaries",
                    "driftThresholdChapters",
                    "customMilestoneOverrides",
                ],
                &[],
            )?;
            let val = Value::Object(normalized.clone());
            let _ = optional_bool(&val, self.name(), "dryRun")?;
            let _ = optional_int_in_range(&val, self.name(), "maxShiftChapters", 0, 500)?;
            let _ = optional_bool(&val, self.name(), "preserveVolumeBoundaries")?;
            let _ = optional_int_in_range(&val, self.name(), "driftThresholdChapters", 0, 500)?;
            validate_object_array_field(
                &normalized,
                self.name(),
                "customMilestoneOverrides",
                MAX_OVERRIDE_ITEMS,
            )?;
            ctx.bridge_query(StateQuery::new("planning.reanchor_outline").with_params(val))
                .await
        })
    }
}

// ── 3. world.upsert_topology (Project) ──────────────────────────────────────

pub struct WorldUpsertTopologyTool;

impl McpTool for WorldUpsertTopologyTool {
    fn name(&self) -> &'static str {
        "world.upsert_topology"
    }

    fn description(&self) -> &'static str {
        "Zero-LLM atomic upsert/merge of .novel/world-topology.json (locations, directed/bidirectional travel routes, and active injury debuffs). Requires Project scope."
    }

    fn input_schema(&self) -> Value {
        with_lease_schema_properties(json!({
            "type": "object",
            "properties": {
                "locations": {
                    "type": "array",
                    "maxItems": MAX_TOPOLOGY_ARRAY_ITEMS,
                    "items": { "type": "object" },
                    "description": "Location nodes ({ id, name, aliases?, region?, coordinates?, tags? })"
                },
                "routes": {
                    "type": "array",
                    "maxItems": MAX_TOPOLOGY_ARRAY_ITEMS,
                    "items": { "type": "object" },
                    "description": "Directed/bidirectional route edges ({ from, to, travelHours, mode?, bidirectional?, notes? })"
                },
                "injuryDebuffs": {
                    "type": "array",
                    "maxItems": MAX_TOPOLOGY_ARRAY_ITEMS,
                    "items": { "type": "object" },
                    "description": "Character injury debuffs ({ id, character, condition, startChapter, minRecoveryHours, minRecoveryChapters?, movementMultiplier?, combatPenalty?, resolvedChapter? })"
                },
                "merge": { "type": "boolean", "description": "Merge with existing topology store instead of replacing (default true)" }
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
                &["locations", "routes", "injuryDebuffs", "merge"],
                &[],
            )?;
            if normalized.get("locations").is_none()
                && normalized.get("routes").is_none()
                && normalized.get("injuryDebuffs").is_none()
            {
                return Err(ToolError::invalid_params(
                    "world.upsert_topology: 至少须提供 `locations`、`routes` 或 `injuryDebuffs` 之一",
                ));
            }
            validate_object_array_field(
                &normalized,
                self.name(),
                "locations",
                MAX_TOPOLOGY_ARRAY_ITEMS,
            )?;
            validate_object_array_field(
                &normalized,
                self.name(),
                "routes",
                MAX_TOPOLOGY_ARRAY_ITEMS,
            )?;
            validate_object_array_field(
                &normalized,
                self.name(),
                "injuryDebuffs",
                MAX_TOPOLOGY_ARRAY_ITEMS,
            )?;
            let val = Value::Object(normalized);
            let _ = optional_bool(&val, self.name(), "merge")?;
            ctx.bridge_query(StateQuery::new("world.upsert_topology").with_params(val))
                .await
        })
    }
}

// ── 4. gate.check_spatiotemporal (Read) ─────────────────────────────────────

pub struct GateCheckSpatiotemporalTool;

impl McpTool for GateCheckSpatiotemporalTool {
    fn name(&self) -> &'static str {
        "gate.check_spatiotemporal"
    }

    fn description(&self) -> &'static str {
        "Zero-LLM read-only spatiotemporal, travel logistics, and injury recovery continuity gate (<80ms): parses Chinese shichen/day-night markers and flags impossible teleports, timeline regressions, and premature injury recovery."
    }

    fn input_schema(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "draftId": { "type": "string", "minLength": 1, "maxLength": 128, "pattern": "^[a-zA-Z0-9_-]{1,128}$", "description": "Optional pending draft ID in .qm-drafts/ to inspect (Draft-first)" },
                "chapterNumber": { "type": "integer", "minimum": 1, "maximum": MAX_CHAPTER_NUM, "description": "Optional chapter number anchor or formal chapter to inspect" },
                "content": { "type": "string", "minLength": 1, "maxLength": MECHANICAL_GATE_MAX_TEXT_CHARS, "description": "Optional chapter prose content to check directly" },
                "text": { "type": "string", "minLength": 1, "maxLength": MECHANICAL_GATE_MAX_TEXT_CHARS, "description": "Optional alias of `content`" },
                "previousCharacterLocations": {
                    "type": "object",
                    "additionalProperties": { "type": "string", "minLength": 1, "maxLength": 128 },
                    "description": "Optional map of character name -> previous chapter location"
                },
                "previousTimestampHours": { "type": "number", "minimum": 0, "maximum": 10000000, "description": "Optional absolute story clock hours at end of previous chapter" },
                "explicitElapsedHours": { "type": "number", "minimum": 0, "maximum": 1000000, "description": "Optional explicit chapter elapsed hours" }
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
                    "draftId",
                    "chapterNumber",
                    "content",
                    "text",
                    "previousCharacterLocations",
                    "previousTimestampHours",
                    "explicitElapsedHours",
                ],
                &[],
            )?;
            let val = Value::Object(normalized.clone());
            if let Some(v) = normalized.get("draftId") {
                let s = v.as_str().ok_or_else(|| {
                    ToolError::invalid_params("gate.check_spatiotemporal: `draftId` 必须是字符串")
                })?;
                validate_draft_id(s, self.name())?;
            }
            let _ = optional_int_in_range(&val, self.name(), "chapterNumber", 1, MAX_CHAPTER_NUM)?;
            for field in ["content", "text"] {
                if let Some(v) = normalized.get(field) {
                    let s = v.as_str().ok_or_else(|| {
                        ToolError::invalid_params(format!(
                            "gate.check_spatiotemporal: `{field}` 必须是字符串"
                        ))
                    })?;
                    validate_multiline_no_nul(
                        s,
                        self.name(),
                        field,
                        1,
                        MECHANICAL_GATE_MAX_TEXT_CHARS,
                    )?;
                }
            }
            if let Some(prev_locs) = normalized.get("previousCharacterLocations") {
                let map = prev_locs.as_object().ok_or_else(|| {
                    ToolError::invalid_params(
                        "gate.check_spatiotemporal: `previousCharacterLocations` 必须是字符串映射对象",
                    )
                })?;
                for (k, v) in map {
                    let s = v.as_str().ok_or_else(|| {
                        ToolError::invalid_params(format!(
                            "gate.check_spatiotemporal: `previousCharacterLocations.{k}` 必须是字符串"
                        ))
                    })?;
                    validate_single_line_str(s, self.name(), "previousCharacterLocations", 1, 128)?;
                }
            }
            let _ = optional_finite_f64_in_range(
                &val,
                self.name(),
                "previousTimestampHours",
                0.0,
                10_000_000.0,
            )?;
            let _ = optional_finite_f64_in_range(
                &val,
                self.name(),
                "explicitElapsedHours",
                0.0,
                1_000_000.0,
            )?;
            ctx.bridge_query(StateQuery::new("gate.check_spatiotemporal").with_params(val))
                .await
        })
    }
}

/// 注册 4 项 Phase 4A 长篇防脱轨双引擎 MCP 工具（Issue #116）。
#[cfg(test)]
pub(super) fn register_moat_phase4_drift_tools(r: &mut ToolRegistry) {
    r.register(Arc::new(AuditOutlineDriftTool));
    r.register(Arc::new(PlanningReanchorOutlineTool));
    r.register(Arc::new(WorldUpsertTopologyTool));
    r.register(Arc::new(GateCheckSpatiotemporalTool));
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn phase4_drift_tools_have_expected_names_and_scopes() {
        let mut r = ToolRegistry::new();
        register_moat_phase4_drift_tools(&mut r);
        assert_eq!(r.len(), 4);
        assert_eq!(AuditOutlineDriftTool.name(), "audit.outline_drift");
        assert_eq!(AuditOutlineDriftTool.required_scope(), SessionScope::Read);

        assert_eq!(
            PlanningReanchorOutlineTool.name(),
            "planning.reanchor_outline"
        );
        assert_eq!(
            PlanningReanchorOutlineTool.required_scope(),
            SessionScope::Project
        );

        assert_eq!(WorldUpsertTopologyTool.name(), "world.upsert_topology");
        assert_eq!(
            WorldUpsertTopologyTool.required_scope(),
            SessionScope::Project
        );

        assert_eq!(
            GateCheckSpatiotemporalTool.name(),
            "gate.check_spatiotemporal"
        );
        assert_eq!(
            GateCheckSpatiotemporalTool.required_scope(),
            SessionScope::Read
        );
    }

    #[tokio::test]
    async fn world_upsert_topology_rejects_empty_payload() {
        let ctx = ToolContext::for_test();
        let err = WorldUpsertTopologyTool
            .call(&ctx, &json!({}))
            .await
            .expect_err("empty payload must fail");
        assert!(err.message.contains("至少须提供"));
    }

    #[tokio::test]
    async fn gate_check_spatiotemporal_accepts_and_validates_draft_id() {
        let schema = GateCheckSpatiotemporalTool.input_schema();
        assert!(
            schema["properties"].get("draftId").is_some(),
            "gate.check_spatiotemporal 必须暴露 draftId 参数"
        );
        let ctx = ToolContext::for_test();
        let err = GateCheckSpatiotemporalTool
            .call(&ctx, &json!({ "draftId": "../escape" }))
            .await
            .expect_err("traversal draftId must fail");
        assert_eq!(err.code, crate::mcp_server::protocol::INVALID_PARAMS);
    }
}

#[cfg(test)]
#[path = "moat_phase4_drift_cov_tests.rs"]
mod cov_tests;
