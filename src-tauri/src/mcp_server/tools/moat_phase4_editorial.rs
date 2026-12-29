// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Niko Buddy Contributors

//! Phase 4D 人类主编沉浸式终审与平台合规原创度护栏 MCP 工具（Issue #119，共 3 项）：
//! 1. `editorial.list_annotations`（Read）— 导出按章/状态/严重度筛选的人类主编结构化批注
//! 2. `editorial.compile_patch_plan`（Project）— 将批注一键编译为带 `expectedSha256` 的 `draft.patch` 施工单
//! 3. `gate.check_compliance_and_originality`（Read）— 零 LLM 分级平台合规语义自净与反套路原创度护栏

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
const MAX_STRING_LIST_ITEMS: usize = 200;
const ANNOTATION_STATUS_ENUM: [&str; 3] = ["open", "compiled", "resolved"];
const ANNOTATION_SEVERITY_ENUM: [&str; 3] = ["p0", "p1", "p2"];
const COMPLIANCE_PLATFORM_ENUM: [&str; 3] = ["tomato", "qidian", "general"];

fn validate_optional_string_list(
    obj: &serde_json::Map<String, Value>,
    tool: &str,
    field: &str,
    max_items: usize,
    max_item_chars: usize,
) -> Result<(), ToolError> {
    let Some(raw) = obj.get(field) else {
        return Ok(());
    };
    let arr = raw
        .as_array()
        .ok_or_else(|| ToolError::invalid_params(format!("{tool}: `{field}` 必须是字符串数组")))?;
    if arr.len() > max_items {
        return Err(ToolError::invalid_params(format!(
            "{tool}: `{field}` 最多允许 {max_items} 项"
        )));
    }
    for (idx, item) in arr.iter().enumerate() {
        let s = item.as_str().ok_or_else(|| {
            ToolError::invalid_params(format!("{tool}: `{field}[{idx}]` 必须是字符串"))
        })?;
        validate_single_line_str(s, tool, &format!("{field}[{idx}]"), 1, max_item_chars)?;
    }
    Ok(())
}

// ── 1. editorial.list_annotations (Read) ────────────────────────────────────

pub struct EditorialListAnnotationsTool;

impl McpTool for EditorialListAnnotationsTool {
    fn name(&self) -> &'static str {
        "editorial.list_annotations"
    }

    fn description(&self) -> &'static str {
        "Zero-LLM read-only query of persisted human editor structured annotations (.novel/editorial-annotations.json), filterable by chapterNumber, status, and severity."
    }

    fn input_schema(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "chapterNumber": { "type": "integer", "minimum": 1, "maximum": MAX_CHAPTER_NUM, "description": "Optional chapter number filter" },
                "status": { "type": "string", "enum": ANNOTATION_STATUS_ENUM, "description": "Optional status filter (open | compiled | resolved)" },
                "severity": { "type": "string", "enum": ANNOTATION_SEVERITY_ENUM, "description": "Optional severity filter (p0 | p1 | p2)" }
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
                &["chapterNumber", "status", "severity"],
                &[],
            )?);
            let _ = optional_int_in_range(
                &normalized,
                self.name(),
                "chapterNumber",
                1,
                MAX_CHAPTER_NUM,
            )?;
            let _ = optional_enum_str(&normalized, self.name(), "status", &ANNOTATION_STATUS_ENUM)?;
            let _ = optional_enum_str(
                &normalized,
                self.name(),
                "severity",
                &ANNOTATION_SEVERITY_ENUM,
            )?;
            ctx.bridge_query(StateQuery::new("editorial.list_annotations").with_params(normalized))
                .await
        })
    }
}

// ── 2. editorial.compile_patch_plan (Project) ───────────────────────────────

pub struct EditorialCompilePatchPlanTool;

impl McpTool for EditorialCompilePatchPlanTool {
    fn name(&self) -> &'static str {
        "editorial.compile_patch_plan"
    }

    fn description(&self) -> &'static str {
        "Zero-LLM deterministic compiler turning human editor annotations into an expectedSha256-anchored draft.patch execution plan with strict unique-quote ambiguity rejection."
    }

    fn input_schema(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "chapterNumber": { "type": "integer", "minimum": 1, "maximum": MAX_CHAPTER_NUM, "description": "Target chapter number (optional if inferable from draftId)" },
                "draftId": { "type": "string", "minLength": 1, "maxLength": 128, "pattern": "^[a-zA-Z0-9_-]{1,128}$", "description": "Optional pending draft ID to compile against" },
                "draftContent": { "type": "string", "minLength": 1, "maxLength": MECHANICAL_GATE_MAX_TEXT_CHARS, "description": "Optional explicit draft content override" },
                "annotationIds": {
                    "type": "array",
                    "maxItems": MAX_STRING_LIST_ITEMS,
                    "items": { "type": "string", "minLength": 1, "maxLength": 128 },
                    "description": "Optional subset of annotation IDs to compile"
                },
                "includeUnreplacedAsGuidance": { "type": "boolean", "description": "Export annotations without suggestedReplacement as manualGuidance (default true)" },
                "includeTtsCheck": { "type": "boolean", "description": "Attach zero-LLM TTS acoustic readability report (default false)" }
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
            let normalized = normalize_strict_object_args(
                args,
                self.name(),
                &[
                    "chapterNumber",
                    "draftId",
                    "draftContent",
                    "annotationIds",
                    "includeUnreplacedAsGuidance",
                    "includeTtsCheck",
                ],
                &[],
            )?;
            let val = Value::Object(normalized.clone());
            let _ = optional_int_in_range(&val, self.name(), "chapterNumber", 1, MAX_CHAPTER_NUM)?;
            if let Some(v) = normalized.get("draftId") {
                let s = v.as_str().ok_or_else(|| {
                    ToolError::invalid_params(
                        "editorial.compile_patch_plan: `draftId` 必须是字符串",
                    )
                })?;
                validate_draft_id(s, self.name())?;
            }
            if let Some(v) = normalized.get("draftContent") {
                let s = v.as_str().ok_or_else(|| {
                    ToolError::invalid_params(
                        "editorial.compile_patch_plan: `draftContent` 必须是字符串",
                    )
                })?;
                validate_multiline_no_nul(
                    s,
                    self.name(),
                    "draftContent",
                    1,
                    MECHANICAL_GATE_MAX_TEXT_CHARS,
                )?;
            }
            if normalized.get("chapterNumber").is_none() && normalized.get("draftId").is_none() {
                return Err(ToolError::invalid_params(
                    "editorial.compile_patch_plan: 必须提供 `chapterNumber` 或 `draftId` 之一",
                ));
            }
            validate_optional_string_list(
                &normalized,
                self.name(),
                "annotationIds",
                MAX_STRING_LIST_ITEMS,
                128,
            )?;
            let _ = optional_bool(&val, self.name(), "includeUnreplacedAsGuidance")?;
            let _ = optional_bool(&val, self.name(), "includeTtsCheck")?;
            ctx.bridge_query(StateQuery::new("editorial.compile_patch_plan").with_params(val))
                .await
        })
    }
}

// ── 3. gate.check_compliance_and_originality (Read) ─────────────────────────

pub struct GateCheckComplianceAndOriginalityTool;

impl McpTool for GateCheckComplianceAndOriginalityTool {
    fn name(&self) -> &'static str {
        "gate.check_compliance_and_originality"
    }

    fn description(&self) -> &'static str {
        "Zero-LLM (<50ms) tiered platform compliance & anti-cliche originality guard: separates hard redlines from contextual warnings with lossless literary substitutes and detects formulaic web-novel trope skeletons."
    }

    fn input_schema(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "chapterNumber": { "type": "integer", "minimum": 1, "maximum": MAX_CHAPTER_NUM, "description": "Optional chapter number to scan" },
                "draftId": { "type": "string", "minLength": 1, "maxLength": 128, "pattern": "^[a-zA-Z0-9_-]{1,128}$", "description": "Optional pending draft ID to scan" },
                "text": { "type": "string", "minLength": 1, "maxLength": MECHANICAL_GATE_MAX_TEXT_CHARS, "description": "Optional raw chapter prose to scan" },
                "genre": { "type": "string", "minLength": 1, "maxLength": 64, "description": "Optional genre hint for contextual risk calibration" },
                "platform": { "type": "string", "enum": COMPLIANCE_PLATFORM_ENUM, "description": "Target serialization platform (tomato | qidian | general)" },
                "customRedlines": {
                    "type": "array",
                    "maxItems": MAX_STRING_LIST_ITEMS,
                    "items": { "type": "string", "minLength": 1, "maxLength": 128 },
                    "description": "Optional project-specific hard redline terms"
                },
                "strictMode": { "type": "boolean", "description": "Fail on p1 contextual warnings or originalityScore < 60 (default false)" }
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
                    "genre",
                    "platform",
                    "customRedlines",
                    "strictMode",
                ],
                &[],
            )?;
            let val = Value::Object(normalized.clone());
            let _ = optional_int_in_range(&val, self.name(), "chapterNumber", 1, MAX_CHAPTER_NUM)?;
            if let Some(v) = normalized.get("draftId") {
                let s = v.as_str().ok_or_else(|| {
                    ToolError::invalid_params(
                        "gate.check_compliance_and_originality: `draftId` 必须是字符串",
                    )
                })?;
                validate_draft_id(s, self.name())?;
            }
            if let Some(v) = normalized.get("text") {
                let s = v.as_str().ok_or_else(|| {
                    ToolError::invalid_params(
                        "gate.check_compliance_and_originality: `text` 必须是字符串",
                    )
                })?;
                validate_multiline_no_nul(
                    s,
                    self.name(),
                    "text",
                    1,
                    MECHANICAL_GATE_MAX_TEXT_CHARS,
                )?;
            }
            if normalized.get("chapterNumber").is_none()
                && normalized.get("draftId").is_none()
                && normalized.get("text").is_none()
            {
                return Err(ToolError::invalid_params(
                    "gate.check_compliance_and_originality: 必须提供 `text`、`draftId` 或 `chapterNumber` 之一",
                ));
            }
            if let Some(v) = normalized.get("genre") {
                let s = v.as_str().ok_or_else(|| {
                    ToolError::invalid_params(
                        "gate.check_compliance_and_originality: `genre` 必须是字符串",
                    )
                })?;
                validate_single_line_str(s, self.name(), "genre", 1, 64)?;
            }
            let _ = optional_enum_str(&val, self.name(), "platform", &COMPLIANCE_PLATFORM_ENUM)?;
            validate_optional_string_list(
                &normalized,
                self.name(),
                "customRedlines",
                MAX_STRING_LIST_ITEMS,
                128,
            )?;
            let _ = optional_bool(&val, self.name(), "strictMode")?;
            ctx.bridge_query(
                StateQuery::new("gate.check_compliance_and_originality").with_params(val),
            )
            .await
        })
    }
}

/// 注册 3 项 Phase 4D 人类主编终审与平台合规原创度护栏工具（Issue #119）。
#[cfg(test)]
pub(super) fn register_moat_phase4_editorial_tools(r: &mut ToolRegistry) {
    r.register(Arc::new(EditorialListAnnotationsTool));
    r.register(Arc::new(EditorialCompilePatchPlanTool));
    r.register(Arc::new(GateCheckComplianceAndOriginalityTool));
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::mcp_server::protocol::INVALID_PARAMS;
    use crate::mcp_server::session::SessionScope;

    #[test]
    fn moat_phase4_editorial_tools_scopes_and_registration() {
        let mut r = ToolRegistry::new();
        register_moat_phase4_editorial_tools(&mut r);
        assert_eq!(r.len(), 3);
        assert_eq!(
            r.required_scope("editorial.list_annotations"),
            Some(SessionScope::Read)
        );
        assert_eq!(
            r.required_scope("editorial.compile_patch_plan"),
            Some(SessionScope::Project)
        );
        assert_eq!(
            r.required_scope("gate.check_compliance_and_originality"),
            Some(SessionScope::Read)
        );
    }

    #[tokio::test]
    async fn moat_phase4_editorial_tools_reject_invalid_params() {
        let ctx = ToolContext::for_test();
        let cases: Vec<(&dyn McpTool, Value)> = vec![
            (&EditorialListAnnotationsTool, json!({ "chapterNumber": 0 })),
            (
                &EditorialListAnnotationsTool,
                json!({ "status": "deleted" }),
            ),
            (&EditorialListAnnotationsTool, json!({ "severity": "p9" })),
            (&EditorialCompilePatchPlanTool, json!({})),
            (
                &EditorialCompilePatchPlanTool,
                json!({ "draftId": "../bad" }),
            ),
            (&GateCheckComplianceAndOriginalityTool, json!({})),
            (
                &GateCheckComplianceAndOriginalityTool,
                json!({ "text": "hello", "platform": "unknown" }),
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
