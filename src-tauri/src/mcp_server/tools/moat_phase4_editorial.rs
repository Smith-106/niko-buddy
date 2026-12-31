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
const MAX_BATCH_UNIT_SIZE: u64 = 5;
const MAX_SCORECARD_JSON_CHARS: usize = 200_000;
const ANNOTATION_STATUS_ENUM: [&str; 3] = ["open", "compiled", "resolved"];
const ANNOTATION_SEVERITY_ENUM: [&str; 3] = ["p0", "p1", "p2"];
const COMPLIANCE_PLATFORM_ENUM: [&str; 3] = ["tomato", "qidian", "general"];
const BATCH_UNIT_STATUS_ENUM: [&str; 7] = [
    "planned",
    "drafting",
    "blind_review",
    "gated",
    "committed",
    "archived",
    "failed",
];
const BATCH_UNIT_OPERATION_ENUM: [&str; 6] = [
    "create",
    "attach_draft",
    "submit_blind_review",
    "record_scorecard",
    "evaluate_gate",
    "finalize",
];
const BATCH_UNIT_FINALIZE_OUTCOME_ENUM: [&str; 3] = ["commit", "archive", "fail"];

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
        with_lease_schema_properties(json!({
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

// ── 4. editorial.batch_unit_status (Read) ───────────────────────────────────

pub struct EditorialBatchUnitStatusTool;

impl McpTool for EditorialBatchUnitStatusTool {
    fn name(&self) -> &'static str {
        "editorial.batch_unit_status"
    }

    fn description(&self) -> &'static str {
        "Zero-LLM read-only inspection of 3-chapter Writer-Blind-Reviewer batch units (.novel/batch-units.json) and optional dry-run blind-review JSON scorecard hard-gate validation."
    }

    fn input_schema(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "unitId": { "type": "string", "minLength": 2, "maxLength": 96, "pattern": "^[a-zA-Z0-9_-]{2,96}$", "description": "Optional batch unit ID to fetch" },
                "status": { "type": "string", "enum": BATCH_UNIT_STATUS_ENUM, "description": "Optional status filter when listing batch units" },
                "includeTerminal": { "type": "boolean", "description": "Include committed/archived/failed units when listing (default true)" },
                "scorecard": { "type": "object", "description": "Optional blind-review JSON scorecard object for dry-run hard-gate validation against unitId" },
                "scorecardJson": { "type": "string", "minLength": 1, "maxLength": MAX_SCORECARD_JSON_CHARS, "description": "Optional raw blind-review JSON scorecard string for dry-run validation" }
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
                    "unitId",
                    "status",
                    "includeTerminal",
                    "scorecard",
                    "scorecardJson",
                ],
                &[],
            )?;
            let val = Value::Object(normalized.clone());
            if let Some(v) = normalized.get("unitId") {
                let s = v.as_str().ok_or_else(|| {
                    ToolError::invalid_params("editorial.batch_unit_status: `unitId` 必须是字符串")
                })?;
                validate_ascii_id(s, self.name(), "unitId")?;
                if s.len() < 2 || s.len() > 96 {
                    return Err(ToolError::invalid_params(
                        "editorial.batch_unit_status: `unitId` 长度必须在 2..=96 之间",
                    ));
                }
            }
            let _ = optional_enum_str(&val, self.name(), "status", &BATCH_UNIT_STATUS_ENUM)?;
            let _ = optional_bool(&val, self.name(), "includeTerminal")?;
            if let Some(v) = normalized.get("scorecard") {
                if !v.is_object() {
                    return Err(ToolError::invalid_params(
                        "editorial.batch_unit_status: `scorecard` 必须是 JSON 对象",
                    ));
                }
            }
            if let Some(v) = normalized.get("scorecardJson") {
                let s = v.as_str().ok_or_else(|| {
                    ToolError::invalid_params(
                        "editorial.batch_unit_status: `scorecardJson` 必须是字符串",
                    )
                })?;
                validate_multiline_no_nul(
                    s,
                    self.name(),
                    "scorecardJson",
                    1,
                    MAX_SCORECARD_JSON_CHARS,
                )?;
            }
            ctx.bridge_query(StateQuery::new("editorial.batch_unit_status").with_params(val))
                .await
        })
    }
}

// ── 5. editorial.batch_unit_action (Project) ────────────────────────────────

pub struct EditorialBatchUnitActionTool;

fn validate_batch_unit_action_params(
    normalized: &serde_json::Map<String, Value>,
    val: &Value,
    tool: &str,
) -> Result<(), ToolError> {
    let op = require_str(val, tool, "operation")?;
    if !BATCH_UNIT_OPERATION_ENUM.contains(&op) {
        return Err(ToolError::invalid_params(format!(
            "{tool}: 无效 operation `{op}`"
        )));
    }
    if let Some(v) = normalized.get("unitId") {
        let s = v
            .as_str()
            .ok_or_else(|| ToolError::invalid_params(format!("{tool}: `unitId` 必须是字符串")))?;
        validate_ascii_id(s, tool, "unitId")?;
        if s.len() < 2 || s.len() > 96 {
            return Err(ToolError::invalid_params(format!(
                "{tool}: `unitId` 长度必须在 2..=96 之间"
            )));
        }
    } else if op != "create" {
        return Err(ToolError::invalid_params(format!(
            "{tool}: `{op}` 必须提供 `unitId`"
        )));
    }
    let _ = optional_int_in_range(val, tool, "startChapter", 1, MAX_CHAPTER_NUM)?;
    let _ = optional_int_in_range(val, tool, "unitSize", 1, MAX_BATCH_UNIT_SIZE)?;
    let _ = optional_int_in_range(val, tool, "chapterNumber", 1, MAX_CHAPTER_NUM)?;
    if let Some(arr) = normalized.get("chapterNumbers") {
        let nums = validate_positive_u64_array(
            arr,
            tool,
            "chapterNumbers",
            MAX_BATCH_UNIT_SIZE as usize,
            MAX_CHAPTER_NUM,
        )?;
        if nums.is_empty() {
            return Err(ToolError::invalid_params(format!(
                "{tool}: `chapterNumbers` 不能为空"
            )));
        }
    }
    if let Some(v) = normalized.get("draftId") {
        let s = v
            .as_str()
            .ok_or_else(|| ToolError::invalid_params(format!("{tool}: `draftId` 必须是字符串")))?;
        validate_draft_id(s, tool)?;
    }
    if let Some(v) = normalized.get("bodySha256") {
        let s = v.as_str().ok_or_else(|| {
            ToolError::invalid_params(format!("{tool}: `bodySha256` 必须是字符串"))
        })?;
        validate_sha256_hex(s, tool, "bodySha256")?;
    }
    let _ = optional_enum_str(val, tool, "outcome", &BATCH_UNIT_FINALIZE_OUTCOME_ENUM)?;
    if op == "finalize" && normalized.get("outcome").is_none() {
        return Err(ToolError::invalid_params(format!(
            "{tool}: `finalize` 必须提供 `outcome`"
        )));
    }
    if op == "create" && normalized.get("writerId").is_none() {
        return Err(ToolError::invalid_params(format!(
            "{tool}: `create` 必须提供 `writerId`"
        )));
    }
    for key in ["writerId", "writerSessionId", "title", "reason"] {
        if let Some(v) = normalized.get(key) {
            let s = v.as_str().ok_or_else(|| {
                ToolError::invalid_params(format!("{tool}: `{key}` 必须是字符串"))
            })?;
            validate_single_line_str(s, tool, key, 1, 200)?;
        }
    }
    for key in [
        "markPatched",
        "humanAcceptAuthorized",
        "rollbackToGatedOnError",
    ] {
        let _ = optional_bool(val, tool, key)?;
    }
    for key in ["policy", "mechanicalGate", "snapshotStaged", "scorecard"] {
        if let Some(v) = normalized.get(key) {
            if !v.is_object() {
                return Err(ToolError::invalid_params(format!(
                    "{tool}: `{key}` 必须是 JSON 对象"
                )));
            }
        }
    }
    if let Some(v) = normalized.get("scorecardJson") {
        let s = v.as_str().ok_or_else(|| {
            ToolError::invalid_params(format!("{tool}: `scorecardJson` 必须是字符串"))
        })?;
        validate_multiline_no_nul(s, tool, "scorecardJson", 1, MAX_SCORECARD_JSON_CHARS)?;
    }
    Ok(())
}

impl McpTool for EditorialBatchUnitActionTool {
    fn name(&self) -> &'static str {
        "editorial.batch_unit_action"
    }

    fn description(&self) -> &'static str {
        "Zero-LLM atomic state-machine transition for 3-chapter Writer-Blind-Reviewer batch units (.novel/batch-units.json): create | attach_draft | submit_blind_review | record_scorecard | evaluate_gate | finalize."
    }

    fn input_schema(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "operation": { "type": "string", "enum": BATCH_UNIT_OPERATION_ENUM, "description": "Batch unit state transition operation" },
                "unitId": { "type": "string", "minLength": 2, "maxLength": 96, "pattern": "^[a-zA-Z0-9_-]{2,96}$", "description": "Batch unit identifier (required for non-create operations)" },
                "startChapter": { "type": "integer", "minimum": 1, "maximum": MAX_CHAPTER_NUM },
                "unitSize": { "type": "integer", "minimum": 1, "maximum": MAX_BATCH_UNIT_SIZE },
                "chapterNumbers": {
                    "type": "array",
                    "minItems": 1,
                    "maxItems": MAX_BATCH_UNIT_SIZE,
                    "items": { "type": "integer", "minimum": 1, "maximum": MAX_CHAPTER_NUM }
                },
                "writerId": { "type": "string", "minLength": 1, "maxLength": 128 },
                "writerSessionId": { "type": "string", "minLength": 1, "maxLength": 128 },
                "title": { "type": "string", "minLength": 1, "maxLength": 200 },
                "policy": { "type": "object" },
                "chapterNumber": { "type": "integer", "minimum": 1, "maximum": MAX_CHAPTER_NUM },
                "draftId": { "type": "string", "minLength": 1, "maxLength": 128, "pattern": "^[a-zA-Z0-9_-]{1,128}$" },
                "bodySha256": { "type": "string", "minLength": 64, "maxLength": 64, "pattern": "^[0-9a-fA-F]{64}$" },
                "markPatched": { "type": "boolean" },
                "mechanicalGate": { "type": "object" },
                "snapshotStaged": { "type": "object" },
                "scorecard": { "type": "object" },
                "scorecardJson": { "type": "string", "minLength": 1, "maxLength": MAX_SCORECARD_JSON_CHARS },
                "outcome": { "type": "string", "enum": BATCH_UNIT_FINALIZE_OUTCOME_ENUM },
                "humanAcceptAuthorized": { "type": "boolean" },
                "rollbackToGatedOnError": { "type": "boolean" },
                "reason": { "type": "string", "minLength": 1, "maxLength": 200 },
                "leaseHolder": { "type": "string", "minLength": 1, "maxLength": 128, "description": "Optional resource lease holder ID for multi-agent write lock verification" },
                "leaseEtag": { "type": "string", "minLength": 1, "maxLength": 128, "description": "Optional resource lease ETag returned by ops.lease (acquire)" }
            },
            "required": ["operation"],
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
                    "operation",
                    "unitId",
                    "startChapter",
                    "unitSize",
                    "chapterNumbers",
                    "writerId",
                    "writerSessionId",
                    "title",
                    "policy",
                    "chapterNumber",
                    "draftId",
                    "bodySha256",
                    "markPatched",
                    "mechanicalGate",
                    "snapshotStaged",
                    "scorecard",
                    "scorecardJson",
                    "outcome",
                    "humanAcceptAuthorized",
                    "rollbackToGatedOnError",
                    "reason",
                ],
                &[],
            )?;
            let val = Value::Object(normalized.clone());
            validate_batch_unit_action_params(&normalized, &val, self.name())?;
            ctx.bridge_query(StateQuery::new("editorial.batch_unit_action").with_params(val))
                .await
        })
    }
}

/// 注册 5 项 Phase 4D 人类主编终审、平台合规护栏与 3 章写审单元编排工具（Issue #119 / #155.3）。
#[cfg(test)]
pub(super) fn register_moat_phase4_editorial_tools(r: &mut ToolRegistry) {
    r.register(Arc::new(EditorialListAnnotationsTool));
    r.register(Arc::new(EditorialCompilePatchPlanTool));
    r.register(Arc::new(GateCheckComplianceAndOriginalityTool));
    r.register(Arc::new(EditorialBatchUnitStatusTool));
    r.register(Arc::new(EditorialBatchUnitActionTool));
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
        assert_eq!(r.len(), 5);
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
        assert_eq!(
            r.required_scope("editorial.batch_unit_status"),
            Some(SessionScope::Read)
        );
        assert_eq!(
            r.required_scope("editorial.batch_unit_action"),
            Some(SessionScope::Project)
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
            (
                &EditorialBatchUnitStatusTool,
                json!({ "unitId": "../escape" }),
            ),
            (
                &EditorialBatchUnitStatusTool,
                json!({ "status": "invalid_status" }),
            ),
            (
                &EditorialBatchUnitStatusTool,
                json!({ "scorecard": "not-an-object" }),
            ),
            (&EditorialBatchUnitActionTool, json!({})),
            (
                &EditorialBatchUnitActionTool,
                json!({ "operation": "unknown_op" }),
            ),
            (
                &EditorialBatchUnitActionTool,
                json!({ "operation": "create", "startChapter": 1 }),
            ),
            (
                &EditorialBatchUnitActionTool,
                json!({ "operation": "create", "startChapter": 1, "unitSize": 6, "writerId": "w1" }),
            ),
            (
                &EditorialBatchUnitActionTool,
                json!({ "operation": "evaluate_gate" }),
            ),
            (
                &EditorialBatchUnitActionTool,
                json!({ "operation": "attach_draft", "unitId": "u-1", "bodySha256": "short" }),
            ),
            (
                &EditorialBatchUnitActionTool,
                json!({ "operation": "finalize", "unitId": "u-1" }),
            ),
            (
                &EditorialBatchUnitActionTool,
                json!({ "operation": "finalize", "unitId": "u-1", "outcome": "delete" }),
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

#[cfg(test)]
#[path = "moat_phase4_editorial_cov_tests.rs"]
mod cov_tests;
