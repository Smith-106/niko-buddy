// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

//! Phase 3 长篇护城河只读 MCP 工具（Issue #104，共 3 项，全 4 档 Profile 放行）：
//! 1. `foreshadowing.upcoming_calendar`（Read）— 多层级伏笔回收日历（micro/arc/volume/epic）
//! 2. `review.audit_character_voices`（Read）— 多角色声纹同质化与 OOC 禁忌词漂移审计
//! 3. `planning.suggest_callbacks`（Read）— 沉睡配角与旧地冷资产回调调度建议

#[cfg(test)]
use std::sync::Arc;

use serde_json::{json, Value};

#[cfg(test)]
use crate::mcp_server::registry::ToolRegistry;
use crate::mcp_server::registry::{McpTool, ToolError};
use crate::mcp_server::state_bridge::StateQuery;

use super::shared::*;

const MAX_CHAPTER_NUM: u64 = 100_000;

// ── 1. foreshadowing.upcoming_calendar (Read) ───────────────────────────────

pub struct ForeshadowingUpcomingCalendarTool;

impl McpTool for ForeshadowingUpcomingCalendarTool {
    fn name(&self) -> &'static str {
        "foreshadowing.upcoming_calendar"
    }

    fn description(&self) -> &'static str {
        "Zero-LLM read-only multi-horizon foreshadowing payoff calendar (micro/arc/volume/epic): buckets active foreshadowing hooks into overdue, dueSoon, dormantLongHorizon, and unscheduled."
    }

    fn input_schema(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "currentChapter": { "type": "integer", "minimum": 1, "maximum": MAX_CHAPTER_NUM, "description": "Optional current chapter anchor (defaults to latest chapter or tracker watermark)" },
                "aheadChapters": { "type": "integer", "minimum": 0, "maximum": 1000, "description": "Lookahead window in chapters for dueSoon bucket (0..=1000, default 15)" }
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
                &["currentChapter", "aheadChapters"],
                &[],
            )?);
            let _ = optional_int_in_range(
                &normalized,
                self.name(),
                "currentChapter",
                1,
                MAX_CHAPTER_NUM,
            )?;
            let _ = optional_int_in_range(&normalized, self.name(), "aheadChapters", 0, 1000)?;
            ctx.bridge_query(
                StateQuery::new("foreshadowing_upcoming_calendar").with_params(normalized),
            )
            .await
        })
    }
}

// ── 2. review.audit_character_voices (Read) ─────────────────────────────────

pub struct ReviewAuditCharacterVoicesTool;

impl McpTool for ReviewAuditCharacterVoicesTool {
    fn name(&self) -> &'static str {
        "review.audit_character_voices"
    }

    fn description(&self) -> &'static str {
        "Zero-LLM read-only multi-character voiceprint & OOC drift auditor: checks speaker dialogue against character aura boundaries/forbidden lexemes and flags pairwise voice homogenization across a rolling chapter window."
    }

    fn input_schema(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "chapterNumber": { "type": "integer", "minimum": 1, "maximum": MAX_CHAPTER_NUM, "description": "Optional chapter number anchor" },
                "draftId": { "type": "string", "minLength": 1, "maxLength": 128, "pattern": "^[a-zA-Z0-9_-]{1,128}$", "description": "Optional pending draft ID to audit" },
                "text": { "type": "string", "minLength": 1, "maxLength": MECHANICAL_GATE_MAX_TEXT_CHARS, "description": "Optional raw chapter text to audit" },
                "windowChapters": { "type": "integer", "minimum": 1, "maximum": 50, "description": "Rolling chapter window for homogenization matrix (1..=50, default 10)" },
                "similarityThreshold": { "type": "number", "minimum": 0.1, "maximum": 0.99, "description": "Cosine similarity alert threshold (0.1..=0.99, default 0.78)" }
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
                    "draftId",
                    "text",
                    "windowChapters",
                    "similarityThreshold",
                ],
                &[],
            )?;
            let val = Value::Object(normalized.clone());
            let _ = optional_int_in_range(&val, self.name(), "chapterNumber", 1, MAX_CHAPTER_NUM)?;
            if let Some(v) = normalized.get("draftId") {
                let s = v.as_str().ok_or_else(|| {
                    ToolError::invalid_params(
                        "review.audit_character_voices: `draftId` 必须是字符串",
                    )
                })?;
                validate_draft_id(s, self.name())?;
            }
            if let Some(v) = normalized.get("text") {
                let s = v.as_str().ok_or_else(|| {
                    ToolError::invalid_params("review.audit_character_voices: `text` 必须是字符串")
                })?;
                validate_multiline_no_nul(
                    s,
                    self.name(),
                    "text",
                    1,
                    MECHANICAL_GATE_MAX_TEXT_CHARS,
                )?;
            }
            let _ = optional_int_in_range(&val, self.name(), "windowChapters", 1, 50)?;
            if let Some(v) = normalized.get("similarityThreshold") {
                let n = v.as_f64().ok_or_else(|| {
                    ToolError::invalid_params(
                        "review.audit_character_voices: `similarityThreshold` 必须是有限数值",
                    )
                })?;
                if !n.is_finite() || !(0.1..=0.99).contains(&n) {
                    return Err(ToolError::invalid_params(
                        "review.audit_character_voices: `similarityThreshold` 必须在 [0.1, 0.99] 区间内",
                    ));
                }
            }
            ctx.bridge_query(StateQuery::new("review_audit_character_voices").with_params(val))
                .await
        })
    }
}

// ── 3. planning.suggest_callbacks (Read) ────────────────────────────────────

pub struct PlanningSuggestCallbacksTool;

impl McpTool for PlanningSuggestCallbacksTool {
    fn name(&self) -> &'static str {
        "planning.suggest_callbacks"
    }

    fn description(&self) -> &'static str {
        "Zero-LLM read-only dormant cast & old-location callback scheduler: ranks long-absent characters and past locations by absence duration, intimacy, unresolved hooks, and target peak relevance."
    }

    fn input_schema(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "currentChapter": { "type": "integer", "minimum": 1, "maximum": MAX_CHAPTER_NUM, "description": "Optional current chapter anchor" },
                "targetPeak": {
                    "oneOf": [
                        { "type": "string", "minLength": 1, "maxLength": 200 },
                        { "type": "integer", "minimum": 1, "maximum": MAX_CHAPTER_NUM }
                    ],
                    "description": "Optional target peak name/keyword or volume/chapter number"
                },
                "protagonistName": { "type": "string", "minLength": 1, "maxLength": 128, "description": "Optional protagonist name to exclude from dormant side-cast list" },
                "minAbsenceChapters": { "type": "integer", "minimum": 1, "maximum": 10000, "description": "Minimum absence threshold in chapters (default 10)" },
                "maxSuggestions": { "type": "integer", "minimum": 1, "maximum": 15, "description": "Maximum character callback suggestions to return (1..=15, default 5)" }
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
                    "currentChapter",
                    "targetPeak",
                    "protagonistName",
                    "minAbsenceChapters",
                    "maxSuggestions",
                ],
                &[],
            )?;
            let val = Value::Object(normalized.clone());
            let _ = optional_int_in_range(&val, self.name(), "currentChapter", 1, MAX_CHAPTER_NUM)?;
            if let Some(tp) = normalized.get("targetPeak") {
                if let Some(s) = tp.as_str() {
                    validate_single_line_str(s, self.name(), "targetPeak", 1, 200)?;
                } else if let Some(n) = tp.as_u64() {
                    if !(1..=MAX_CHAPTER_NUM).contains(&n) {
                        return Err(ToolError::invalid_params(
                            "planning.suggest_callbacks: `targetPeak` 数值须在 1..=100000",
                        ));
                    }
                } else {
                    return Err(ToolError::invalid_params(
                        "planning.suggest_callbacks: `targetPeak` 必须是字符串或正整数",
                    ));
                }
            }
            if let Some(v) = normalized.get("protagonistName") {
                let s = v.as_str().ok_or_else(|| {
                    ToolError::invalid_params(
                        "planning.suggest_callbacks: `protagonistName` 必须是字符串",
                    )
                })?;
                validate_single_line_str(s, self.name(), "protagonistName", 1, 128)?;
            }
            let _ = optional_int_in_range(&val, self.name(), "minAbsenceChapters", 1, 10_000)?;
            let _ = optional_int_in_range(&val, self.name(), "maxSuggestions", 1, 15)?;
            ctx.bridge_query(StateQuery::new("planning_suggest_callbacks").with_params(val))
                .await
        })
    }
}

/// 注册 3 项 Phase 3 长篇质量护城河只读工具（Issue #104，单测辅助）。
#[cfg(test)]
pub(super) fn register_moat_phase3_tools(r: &mut ToolRegistry) {
    r.register(Arc::new(ForeshadowingUpcomingCalendarTool));
    r.register(Arc::new(ReviewAuditCharacterVoicesTool));
    r.register(Arc::new(PlanningSuggestCallbacksTool));
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::mcp_server::protocol::INVALID_PARAMS;
    use crate::mcp_server::session::{SessionScope, ToolProfile};

    #[test]
    fn moat_phase3_tools_are_read_only_and_visible_to_all_profiles() {
        let mut r = ToolRegistry::new();
        register_moat_phase3_tools(&mut r);
        assert_eq!(r.len(), 3);
        assert!(r.privileged_tools().is_empty());
        for name in [
            "foreshadowing.upcoming_calendar",
            "review.audit_character_voices",
            "planning.suggest_callbacks",
        ] {
            assert_eq!(r.required_scope(name), Some(SessionScope::Read));
        }
        let full_reg = crate::mcp_server::tools::build_registry();
        for canonical in ["planning.read", "review.analyze"] {
            assert_eq!(full_reg.required_scope(canonical), Some(SessionScope::Read));
            for prof in ToolProfile::ALL {
                assert!(prof.allows(canonical), "{prof:?} must allow {canonical}");
            }
        }
    }

    #[tokio::test]
    async fn moat_phase3_tools_reject_invalid_params() {
        let ctx = ToolContext::for_test();
        let cases: Vec<(&dyn McpTool, Value)> = vec![
            (
                &ForeshadowingUpcomingCalendarTool,
                json!({ "currentChapter": 0 }),
            ),
            (
                &ForeshadowingUpcomingCalendarTool,
                json!({ "aheadChapters": 1001 }),
            ),
            (
                &ReviewAuditCharacterVoicesTool,
                json!({ "windowChapters": 0 }),
            ),
            (
                &ReviewAuditCharacterVoicesTool,
                json!({ "similarityThreshold": 0.05 }),
            ),
            (
                &ReviewAuditCharacterVoicesTool,
                json!({ "draftId": "../evil" }),
            ),
            (
                &PlanningSuggestCallbacksTool,
                json!({ "maxSuggestions": 16 }),
            ),
            (&PlanningSuggestCallbacksTool, json!({ "targetPeak": true })),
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
