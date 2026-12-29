// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Niko Buddy Contributors

//! Phase 4 商业爆款深度质检三件套 MCP 工具（Issue #118，共 4 项）：
//! 1. `audit.setup_payoff_sufficiency`（Read）— 反转前置铺垫充足度与降神风险审计
//! 2. `planning.link_causal_chain`（Project）— 因果图谱 `Setup -> Catalyst -> Payoff` 原子建边
//! 3. `audit.commercial_conversion`（Read）— 番茄/起点商业黄金节点与追读转化率体检
//! 4. `review.scene_info_delta`（Read）— 场景信息增量、注水场检测与潜台词/戏剧反讽分析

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
const MAX_LEAD_CHAPTERS: u64 = 500;
const MAX_CHAPTER_LIST_LEN: usize = 200;
const MAX_ENTITIES_LEN: usize = 64;
const MAX_SUMMARY_CHARS: usize = 500;
const MAX_PRIOR_WINDOW_CHAPTERS: u64 = 30;
const CAUSAL_STATUS_ENUM: [&str; 4] = ["planned", "planted", "triggered", "paid_off"];
const COMMERCIAL_PLATFORM_ENUM: [&str; 3] = ["tomato", "qidian", "general"];

// ── 1. audit.setup_payoff_sufficiency (Read) ────────────────────────────────

pub struct AuditSetupPayoffSufficiencyTool;

impl McpTool for AuditSetupPayoffSufficiencyTool {
    fn name(&self) -> &'static str {
        "audit.setup_payoff_sufficiency"
    }

    fn description(&self) -> &'static str {
        "Zero-LLM read-only setup-payoff causal sufficiency auditor: cross-references .novel/causal-graph.json, foreshadowing tracker, and chapter summaries to flag deus-ex-machina risks on climax/reversal chapters and propose pre-planting windows."
    }

    fn input_schema(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "chapterNumber": { "type": "integer", "minimum": 1, "maximum": MAX_CHAPTER_NUM, "description": "Optional single target chapter number to audit" },
                "targetChapters": {
                    "type": "array",
                    "maxItems": MAX_CHAPTER_LIST_LEN,
                    "items": { "type": "integer", "minimum": 1, "maximum": MAX_CHAPTER_NUM },
                    "description": "Optional list of target chapters to audit"
                },
                "climaxChapters": {
                    "type": "array",
                    "maxItems": MAX_CHAPTER_LIST_LEN,
                    "items": { "type": "integer", "minimum": 1, "maximum": MAX_CHAPTER_NUM },
                    "description": "Optional explicit climax or reversal chapter numbers requiring prior setup"
                },
                "minSetupLeadChapters": { "type": "integer", "minimum": 1, "maximum": MAX_LEAD_CHAPTERS, "description": "Minimum chapters between setup and payoff (default 2)" }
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
                    "chapterNumber",
                    "targetChapters",
                    "climaxChapters",
                    "minSetupLeadChapters",
                ],
                &[],
            )?;
            let val = Value::Object(normalized.clone());
            let _ = optional_int_in_range(&val, self.name(), "chapterNumber", 1, MAX_CHAPTER_NUM)?;
            if let Some(arr) = normalized.get("targetChapters") {
                let _ = validate_positive_u64_array(
                    arr,
                    self.name(),
                    "targetChapters",
                    MAX_CHAPTER_LIST_LEN,
                    MAX_CHAPTER_NUM,
                )?;
            }
            if let Some(arr) = normalized.get("climaxChapters") {
                let _ = validate_positive_u64_array(
                    arr,
                    self.name(),
                    "climaxChapters",
                    MAX_CHAPTER_LIST_LEN,
                    MAX_CHAPTER_NUM,
                )?;
            }
            let _ = optional_int_in_range(
                &val,
                self.name(),
                "minSetupLeadChapters",
                1,
                MAX_LEAD_CHAPTERS,
            )?;
            ctx.bridge_query(StateQuery::new("audit.setup_payoff_sufficiency").with_params(val))
                .await
        })
    }
}

// ── 2. planning.link_causal_chain (Project) ─────────────────────────────────

pub struct PlanningLinkCausalChainTool;

impl McpTool for PlanningLinkCausalChainTool {
    fn name(&self) -> &'static str {
        "planning.link_causal_chain"
    }

    fn description(&self) -> &'static str {
        "Zero-LLM DAG-validated upsert for .novel/causal-graph.json: links Setup -> Catalyst -> Payoff chapter causality and rejects reverse causality or graph cycles fail-closed. Requires Project scope (hidden from Reviewer)."
    }

    fn input_schema(&self) -> Value {
        json!({
            "type": "object",
            "required": ["setupChapter", "setupSummary", "payoffChapter", "payoffSummary"],
            "properties": {
                "id": { "type": "string", "minLength": 1, "maxLength": 128, "description": "Optional stable causal link ID for idempotent updates" },
                "setupChapter": { "type": "integer", "minimum": 1, "maximum": MAX_CHAPTER_NUM, "description": "Chapter number where the setup/clue is planted" },
                "setupSummary": { "type": "string", "minLength": 1, "maxLength": MAX_SUMMARY_CHARS, "description": "Concise summary of the planted setup" },
                "catalystChapter": { "type": "integer", "minimum": 1, "maximum": MAX_CHAPTER_NUM, "description": "Optional intermediate catalyst chapter (setupChapter <= catalystChapter <= payoffChapter)" },
                "catalystSummary": { "type": "string", "minLength": 1, "maxLength": MAX_SUMMARY_CHARS, "description": "Optional summary of the catalyst event" },
                "payoffChapter": { "type": "integer", "minimum": 1, "maximum": MAX_CHAPTER_NUM, "description": "Chapter number where the payoff/reversal lands" },
                "payoffSummary": { "type": "string", "minLength": 1, "maxLength": MAX_SUMMARY_CHARS, "description": "Concise summary of the payoff/reversal" },
                "foreshadowingId": { "type": "string", "minLength": 1, "maxLength": 128, "description": "Optional linked foreshadowing tracker item ID" },
                "setupNodeId": { "type": "string", "minLength": 1, "maxLength": 128, "description": "Optional explicit graph node ID for the setup event (enables cross-edge DAG cycle checks)" },
                "catalystNodeId": { "type": "string", "minLength": 1, "maxLength": 128, "description": "Optional explicit graph node ID for the catalyst event" },
                "payoffNodeId": { "type": "string", "minLength": 1, "maxLength": 128, "description": "Optional explicit graph node ID for the payoff event (enables cross-edge DAG cycle checks)" },
                "entities": {
                    "type": "array",
                    "maxItems": MAX_ENTITIES_LEN,
                    "items": { "type": "string", "minLength": 1, "maxLength": 128 },
                    "description": "Optional list of key character/item/location entity names"
                },
                "status": {
                    "type": "string",
                    "enum": CAUSAL_STATUS_ENUM,
                    "description": "Lifecycle status of the causal link (default planned)"
                },
                "leaseHolder": { "type": "string", "minLength": 1, "maxLength": 128, "description": "Optional resource lease holder ID for multi-agent write lock verification" },
                "leaseEtag": { "type": "string", "minLength": 1, "maxLength": 128, "description": "Optional resource lease ETag returned by ops.lease (acquire)" }
            },
            "additionalProperties": false
        })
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
                    "id",
                    "setupChapter",
                    "setupSummary",
                    "catalystChapter",
                    "catalystSummary",
                    "payoffChapter",
                    "payoffSummary",
                    "foreshadowingId",
                    "setupNodeId",
                    "catalystNodeId",
                    "payoffNodeId",
                    "entities",
                    "status",
                ],
                &[
                    "setupChapter",
                    "setupSummary",
                    "payoffChapter",
                    "payoffSummary",
                ],
            )?;
            let val = Value::Object(normalized.clone());
            for key in [
                "id",
                "foreshadowingId",
                "setupNodeId",
                "catalystNodeId",
                "payoffNodeId",
            ] {
                if let Some(v) = normalized.get(key) {
                    let s = v.as_str().ok_or_else(|| {
                        ToolError::invalid_params(format!(
                            "planning.link_causal_chain: `{key}` 必须是字符串"
                        ))
                    })?;
                    validate_single_line_str(s, self.name(), key, 1, 128)?;
                }
            }
            let setup_chapter =
                optional_int_in_range(&val, self.name(), "setupChapter", 1, MAX_CHAPTER_NUM)?
                    .ok_or_else(|| {
                        ToolError::invalid_params(
                            "planning.link_causal_chain: 缺少正整数 `setupChapter`",
                        )
                    })?;
            let payoff_chapter =
                optional_int_in_range(&val, self.name(), "payoffChapter", 1, MAX_CHAPTER_NUM)?
                    .ok_or_else(|| {
                        ToolError::invalid_params(
                            "planning.link_causal_chain: 缺少正整数 `payoffChapter`",
                        )
                    })?;
            let catalyst_chapter =
                optional_int_in_range(&val, self.name(), "catalystChapter", 1, MAX_CHAPTER_NUM)?;
            if setup_chapter > payoff_chapter {
                return Err(ToolError::invalid_params(
                    "planning.link_causal_chain: `setupChapter` 不能大于 `payoffChapter`",
                ));
            }
            if let Some(cat) = catalyst_chapter {
                if cat < setup_chapter || cat > payoff_chapter {
                    return Err(ToolError::invalid_params(
                        "planning.link_causal_chain: `catalystChapter` 必须满足 setupChapter <= catalystChapter <= payoffChapter",
                    ));
                }
            }
            let setup_summary = require_str(&val, self.name(), "setupSummary")?;
            validate_single_line_str(
                setup_summary,
                self.name(),
                "setupSummary",
                1,
                MAX_SUMMARY_CHARS,
            )?;
            let payoff_summary = require_str(&val, self.name(), "payoffSummary")?;
            validate_single_line_str(
                payoff_summary,
                self.name(),
                "payoffSummary",
                1,
                MAX_SUMMARY_CHARS,
            )?;
            if let Some(v) = normalized.get("catalystSummary") {
                let s = v.as_str().ok_or_else(|| {
                    ToolError::invalid_params(
                        "planning.link_causal_chain: `catalystSummary` 必须是字符串",
                    )
                })?;
                validate_single_line_str(s, self.name(), "catalystSummary", 1, MAX_SUMMARY_CHARS)?;
            }
            if let Some(entities) = normalized.get("entities") {
                let _ = validate_planning_string_array(
                    entities,
                    self.name(),
                    "entities",
                    MAX_ENTITIES_LEN,
                    128,
                    true,
                )?;
            }
            let _ = optional_enum_str(&val, self.name(), "status", &CAUSAL_STATUS_ENUM)?;
            ctx.bridge_query(StateQuery::new("planning.link_causal_chain").with_params(val))
                .await
        })
    }
}

// ── 3. audit.commercial_conversion (Read) ───────────────────────────────────

pub struct AuditCommercialConversionTool;

impl McpTool for AuditCommercialConversionTool {
    fn name(&self) -> &'static str {
        "audit.commercial_conversion"
    }

    fn description(&self) -> &'static str {
        "Zero-LLM read-only commercial web-novel conversion & retention auditor (tomato/qidian/general presets): evaluates golden 3 chapters, 100k trial push, paywall/VIP shelf, volume switches, hook slope, payoff latency, MC spotlight ratio, and drop-off risk heatmap."
    }

    fn input_schema(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "platform": {
                    "type": "string",
                    "enum": COMMERCIAL_PLATFORM_ENUM,
                    "description": "Platform preset: tomato, qidian, or general (default general)"
                },
                "protagonistName": { "type": "string", "minLength": 1, "maxLength": 128, "description": "Optional explicit protagonist name for MC spotlight tracking" },
                "fromChapter": { "type": "integer", "minimum": 1, "maximum": MAX_CHAPTER_NUM, "description": "Optional inclusive start chapter filter" },
                "toChapter": { "type": "integer", "minimum": 1, "maximum": MAX_CHAPTER_NUM, "description": "Optional inclusive end chapter filter" },
                "paywallChapter": { "type": "integer", "minimum": 1, "maximum": MAX_CHAPTER_NUM, "description": "Optional custom VIP/paywall chapter anchor" }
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
                    "platform",
                    "protagonistName",
                    "fromChapter",
                    "toChapter",
                    "paywallChapter",
                ],
                &[],
            )?;
            let val = Value::Object(normalized.clone());
            let _ = optional_enum_str(&val, self.name(), "platform", &COMMERCIAL_PLATFORM_ENUM)?;
            if let Some(v) = normalized.get("protagonistName") {
                let s = v.as_str().ok_or_else(|| {
                    ToolError::invalid_params(
                        "audit.commercial_conversion: `protagonistName` 必须是字符串",
                    )
                })?;
                validate_single_line_str(s, self.name(), "protagonistName", 1, 128)?;
            }
            let from_ch =
                optional_int_in_range(&val, self.name(), "fromChapter", 1, MAX_CHAPTER_NUM)?;
            let to_ch = optional_int_in_range(&val, self.name(), "toChapter", 1, MAX_CHAPTER_NUM)?;
            if let (Some(f), Some(t)) = (from_ch, to_ch) {
                if f > t {
                    return Err(ToolError::invalid_params(
                        "audit.commercial_conversion: `fromChapter` 不能大于 `toChapter`",
                    ));
                }
            }
            let _ = optional_int_in_range(&val, self.name(), "paywallChapter", 1, MAX_CHAPTER_NUM)?;
            ctx.bridge_query(StateQuery::new("audit.commercial_conversion").with_params(val))
                .await
        })
    }
}

// ── 4. review.scene_info_delta (Read) ───────────────────────────────────────

pub struct ReviewSceneInfoDeltaTool;

impl McpTool for ReviewSceneInfoDeltaTool {
    fn name(&self) -> &'static str {
        "review.scene_info_delta"
    }

    fn description(&self) -> &'static str {
        "Zero-LLM read-only scene information delta & subtext analyzer: splits chapter into scenes, compares against prior chapter summaries to flag low_info_water_scene filler, and uses character cognition asymmetry to score subtextDensity and dramaticIronyTurns."
    }

    fn input_schema(&self) -> Value {
        json!({
            "type": "object",
            "required": ["chapterNumber"],
            "properties": {
                "chapterNumber": { "type": "integer", "minimum": 1, "maximum": MAX_CHAPTER_NUM, "description": "Target chapter number to analyze" },
                "content": { "type": "string", "minLength": 1, "maxLength": MECHANICAL_GATE_MAX_TEXT_CHARS, "description": "Optional raw chapter markdown/prose (defaults to formal chapter file on disk)" },
                "povCharacter": { "type": "string", "minLength": 1, "maxLength": 128, "description": "Optional POV character name for cognitive asymmetry checks" },
                "priorWindowChapters": { "type": "integer", "minimum": 1, "maximum": MAX_PRIOR_WINDOW_CHAPTERS, "description": "Number of preceding chapters used as known-facts baseline (1..=30, default 5)" }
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
                    "chapterNumber",
                    "content",
                    "povCharacter",
                    "priorWindowChapters",
                ],
                &["chapterNumber"],
            )?;
            let val = Value::Object(normalized.clone());
            let _ = optional_int_in_range(&val, self.name(), "chapterNumber", 1, MAX_CHAPTER_NUM)?
                .ok_or_else(|| {
                    ToolError::invalid_params("review.scene_info_delta: 缺少正整数 `chapterNumber`")
                })?;
            if let Some(v) = normalized.get("content") {
                let s = v.as_str().ok_or_else(|| {
                    ToolError::invalid_params("review.scene_info_delta: `content` 必须是字符串")
                })?;
                validate_multiline_no_nul(
                    s,
                    self.name(),
                    "content",
                    1,
                    MECHANICAL_GATE_MAX_TEXT_CHARS,
                )?;
            }
            if let Some(v) = normalized.get("povCharacter") {
                let s = v.as_str().ok_or_else(|| {
                    ToolError::invalid_params(
                        "review.scene_info_delta: `povCharacter` 必须是字符串",
                    )
                })?;
                validate_single_line_str(s, self.name(), "povCharacter", 1, 128)?;
            }
            let _ = optional_int_in_range(
                &val,
                self.name(),
                "priorWindowChapters",
                1,
                MAX_PRIOR_WINDOW_CHAPTERS,
            )?;
            ctx.bridge_query(StateQuery::new("review.scene_info_delta").with_params(val))
                .await
        })
    }
}

/// 注册 4 项 Phase 4 商业爆款质检三件套工具（Issue #118）。
#[cfg(test)]
pub(super) fn register_moat_phase4_craft_tools(r: &mut ToolRegistry) {
    r.register(Arc::new(AuditSetupPayoffSufficiencyTool));
    r.register(Arc::new(PlanningLinkCausalChainTool));
    r.register(Arc::new(AuditCommercialConversionTool));
    r.register(Arc::new(ReviewSceneInfoDeltaTool));
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::mcp_server::protocol::INVALID_PARAMS;

    #[test]
    fn moat_phase4_craft_tools_have_expected_scopes() {
        let mut r = ToolRegistry::new();
        register_moat_phase4_craft_tools(&mut r);
        assert_eq!(r.len(), 4);
        assert_eq!(
            r.required_scope("audit.setup_payoff_sufficiency"),
            Some(SessionScope::Read)
        );
        assert_eq!(
            r.required_scope("planning.link_causal_chain"),
            Some(SessionScope::Project)
        );
        assert_eq!(
            r.required_scope("audit.commercial_conversion"),
            Some(SessionScope::Read)
        );
        assert_eq!(
            r.required_scope("review.scene_info_delta"),
            Some(SessionScope::Read)
        );
    }

    #[tokio::test]
    async fn moat_phase4_craft_tools_reject_invalid_params() {
        let ctx = ToolContext::for_test();
        let cases: Vec<(&dyn McpTool, Value)> = vec![
            (
                &AuditSetupPayoffSufficiencyTool,
                json!({ "minSetupLeadChapters": 0 }),
            ),
            (
                &PlanningLinkCausalChainTool,
                json!({
                    "setupChapter": 12,
                    "setupSummary": "前置线索",
                    "payoffChapter": 10,
                    "payoffSummary": "反转兑现"
                }),
            ),
            (
                &PlanningLinkCausalChainTool,
                json!({
                    "setupChapter": 3,
                    "setupSummary": "前置线索",
                    "catalystChapter": 15,
                    "payoffChapter": 10,
                    "payoffSummary": "反转兑现"
                }),
            ),
            (
                &PlanningLinkCausalChainTool,
                json!({
                    "setupChapter": 3,
                    "setupSummary": "前置线索",
                    "payoffChapter": 10,
                    "payoffSummary": "反转兑现",
                    "setupNodeId": "bad\nnode"
                }),
            ),
            (
                &PlanningLinkCausalChainTool,
                json!({
                    "setupChapter": 3,
                    "setupSummary": "前置线索",
                    "payoffChapter": 10,
                    "payoffSummary": "反转兑现",
                    "payoffNodeId": ""
                }),
            ),
            (
                &AuditCommercialConversionTool,
                json!({ "platform": "unknown_platform" }),
            ),
            (
                &AuditCommercialConversionTool,
                json!({ "fromChapter": 20, "toChapter": 10 }),
            ),
            (&ReviewSceneInfoDeltaTool, json!({ "chapterNumber": 0 })),
            (
                &ReviewSceneInfoDeltaTool,
                json!({ "chapterNumber": 5, "priorWindowChapters": 50 }),
            ),
        ];
        for (tool, bad) in cases {
            let err = tool.call(&ctx, &bad).await.unwrap_err();
            assert_eq!(
                err.code,
                INVALID_PARAMS,
                "{} must reject {bad}",
                tool.name()
            );
        }
    }
}
