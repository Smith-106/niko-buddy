// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Niko Buddy Contributors

//! W4 阶段 B 工业化写作护城河 MCP 子工具（Part 1，共 10 项）：
//! 1. `workflow.remaster_campaign`（Project）— 整卷/批量重制活动生命周期管理
//! 2. `audit.remaster_queue`（Read）— 重制活动待审队列与进度查询
//! 3. `audit.review_ledger_heatmap`（Read）— 多口径审校台账质量热力图与低分排行
//! 4. `snapshot.rename_titles_preview`（Read）— 批量改章节标题预览与标题体检
//! 5. `snapshot.rename_titles_apply`（Project）— 凭 confirmToken 原子落盘批量改标题
//! 6. `rules.get_canonical_terms`（Read）— 规范术语词典只读检索
//! 7. `rules.upsert_canonical_terms`（Project）— 规范术语词典合并/替换/删除
//! 8. `rules.manage_global_assets`（Project）— 跨书全局资产晋升与挂载链接
//! 9. `gate.check_social_address`（Read）— 称谓/敬称/公开私下语境一致性零 LLM 门控
//! 10. `gate.check_zh_proofread`（Read）— 中文排版/标点/时代用词零 LLM 校对门控

use serde_json::{json, Map, Value};

use crate::mcp_server::registry::{McpTool, ToolError};
use crate::mcp_server::session::SessionScope;
use crate::mcp_server::state_bridge::StateQuery;

use super::shared::*;

pub(super) const W4_MAX_CHAPTER_NUM: u64 = 100_000;
const W4_MAX_LIST_LIMIT: u64 = 500;
const W4_MAX_OFFSET: u64 = 100_000;
pub(super) const W4_MAX_NOTES_CHARS: usize = 4_000;
pub(super) const W4_MAX_OBJECT_BYTES: usize = 512 * 1024;
const W4_MAX_SMALL_OBJECT_BYTES: usize = 8 * 1024;

const REMASTER_OP_ENUM: [&str; 4] = ["upsert", "advance", "list", "get"];
const REMASTER_STATUS_ENUM: [&str; 5] =
    ["pending", "in_progress", "verified", "completed", "blocked"];
const REMASTER_MAX_QUOTA_PER_CHAPTER: u64 = 50;
const REVIEW_CALIBER_ENUM: [&str; 3] = ["cold_blind_hetero", "chief_editor", "self_check"];
const TERMS_MODE_ENUM: [&str; 2] = ["merge", "replace"];
const GLOBAL_ASSET_OP_ENUM: [&str; 2] = ["promote", "link"];
const GLOBAL_ASSET_CATEGORY_ENUM: [&str; 3] = [
    "anti_ai_lexicon",
    "authority_dictionary",
    "shared_world_bible",
];
const SOCIAL_ADDRESS_CONTEXT_ENUM: [&str; 3] = ["public", "private", "any"];

pub(super) fn validate_opt_single_line(
    map: &Map<String, Value>,
    tool: &str,
    field: &str,
    max_chars: usize,
) -> Result<(), ToolError> {
    let Some(v) = map.get(field) else {
        return Ok(());
    };
    let s = v
        .as_str()
        .ok_or_else(|| ToolError::invalid_params(format!("{tool}: `{field}` 必须是字符串")))?;
    validate_single_line_str(s, tool, field, 1, max_chars)?;
    Ok(())
}

pub(super) fn validate_opt_multiline(
    map: &Map<String, Value>,
    tool: &str,
    field: &str,
    min_chars: usize,
    max_chars: usize,
) -> Result<(), ToolError> {
    let Some(v) = map.get(field) else {
        return Ok(());
    };
    let s = v
        .as_str()
        .ok_or_else(|| ToolError::invalid_params(format!("{tool}: `{field}` 必须是字符串")))?;
    validate_multiline_no_nul(s, tool, field, min_chars, max_chars)?;
    Ok(())
}

pub(super) fn validate_opt_string_list(
    map: &Map<String, Value>,
    tool: &str,
    field: &str,
    max_items: usize,
    max_chars: usize,
    single_line: bool,
) -> Result<(), ToolError> {
    let Some(v) = map.get(field) else {
        return Ok(());
    };
    let arr = v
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
        let elem_field = format!("{field}[{idx}]");
        if single_line {
            validate_single_line_str(s, tool, &elem_field, 1, max_chars)?;
        } else {
            validate_multiline_no_nul(s, tool, &elem_field, 1, max_chars)?;
        }
    }
    Ok(())
}

pub(super) fn validate_bounded_json_object(
    value: &Value,
    tool: &str,
    field: &str,
    max_bytes: usize,
    require_non_empty: bool,
) -> Result<(), ToolError> {
    let Some(obj) = value.as_object() else {
        return Err(ToolError::invalid_params(format!(
            "{tool}: `{field}` 必须是 JSON 对象"
        )));
    };
    if require_non_empty && obj.is_empty() {
        return Err(ToolError::invalid_params(format!(
            "{tool}: `{field}` 不能为空对象"
        )));
    }
    let bytes = serde_json::to_string(value)
        .map_err(|e| ToolError::invalid_params(format!("{tool}: `{field}` 序列化失败: {e}")))?
        .len();
    if bytes > max_bytes {
        return Err(ToolError::invalid_params(format!(
            "{tool}: `{field}` 体积超过上限 ({bytes} > {max_bytes} bytes)"
        )));
    }
    Ok(())
}

pub(super) fn validate_opt_chapter_range(
    map: &Map<String, Value>,
    tool: &str,
    field: &str,
) -> Result<(), ToolError> {
    let Some(v) = map.get(field) else {
        return Ok(());
    };
    validate_bounded_json_object(v, tool, field, W4_MAX_SMALL_OBJECT_BYTES, false)?;
    for (lo_key, hi_key) in [
        ("from", "to"),
        ("start", "end"),
        ("fromChapter", "toChapter"),
    ] {
        let lo = optional_int_in_range(v, tool, lo_key, 1, W4_MAX_CHAPTER_NUM)?;
        let hi = optional_int_in_range(v, tool, hi_key, 1, W4_MAX_CHAPTER_NUM)?;
        if let (Some(a), Some(b)) = (lo, hi) {
            if a > b {
                return Err(ToolError::invalid_params(format!(
                    "{tool}: `{field}.{lo_key}` ({a}) 不能大于 `{field}.{hi_key}` ({b})"
                )));
            }
        }
    }
    Ok(())
}

fn validate_opt_locked_downstream_facts(
    map: &Map<String, Value>,
    tool: &str,
) -> Result<(), ToolError> {
    let Some(raw) = map.get("lockedDownstreamFacts") else {
        return Ok(());
    };
    let arr = raw.as_array().ok_or_else(|| {
        ToolError::invalid_params(format!("{tool}: `lockedDownstreamFacts` 必须是对象数组"))
    })?;
    if arr.len() > 500 {
        return Err(ToolError::invalid_params(format!(
            "{tool}: `lockedDownstreamFacts` 最多允许 500 项"
        )));
    }
    for (idx, item) in arr.iter().enumerate() {
        let scope = format!("{tool}.lockedDownstreamFacts[{idx}]");
        let obj = normalize_strict_object_args(
            item,
            &scope,
            &[
                "factId",
                "sourceChapter",
                "referencedByChapters",
                "anchorText",
                "subject",
                "predicate",
            ],
            &["factId", "referencedByChapters", "anchorText"],
        )?;
        validate_opt_single_line(&obj, &scope, "factId", 128)?;
        validate_opt_multiline(&obj, &scope, "anchorText", 1, 500)?;
        validate_opt_single_line(&obj, &scope, "subject", 200)?;
        validate_opt_single_line(&obj, &scope, "predicate", 200)?;
        let val = Value::Object(obj.clone());
        let _ = optional_int_in_range(&val, &scope, "sourceChapter", 1, W4_MAX_CHAPTER_NUM)?;
        if let Some(refs) = obj.get("referencedByChapters") {
            let parsed = validate_positive_u64_array(
                refs,
                &scope,
                "referencedByChapters",
                1000,
                W4_MAX_CHAPTER_NUM,
            )?;
            if parsed.is_empty() {
                return Err(ToolError::invalid_params(format!(
                    "{scope}: `referencedByChapters` 不能为空数组"
                )));
            }
        }
    }
    Ok(())
}

fn validate_opt_locked_resolved_foreshadowings(
    map: &Map<String, Value>,
    tool: &str,
) -> Result<(), ToolError> {
    let Some(raw) = map.get("lockedResolvedForeshadowings") else {
        return Ok(());
    };
    let arr = raw.as_array().ok_or_else(|| {
        ToolError::invalid_params(format!(
            "{tool}: `lockedResolvedForeshadowings` 必须是对象数组"
        ))
    })?;
    if arr.len() > 500 {
        return Err(ToolError::invalid_params(format!(
            "{tool}: `lockedResolvedForeshadowings` 最多允许 500 项"
        )));
    }
    for (idx, item) in arr.iter().enumerate() {
        let scope = format!("{tool}.lockedResolvedForeshadowings[{idx}]");
        let obj = normalize_strict_object_args(
            item,
            &scope,
            &["foreshadowingId", "name", "resolvedChapter"],
            &["foreshadowingId", "name", "resolvedChapter"],
        )?;
        validate_opt_single_line(&obj, &scope, "foreshadowingId", 128)?;
        validate_opt_single_line(&obj, &scope, "name", 200)?;
        let val = Value::Object(obj);
        let resolved =
            optional_int_in_range(&val, &scope, "resolvedChapter", 1, W4_MAX_CHAPTER_NUM)?;
        if resolved.is_none() {
            return Err(ToolError::invalid_params(format!(
                "{scope}: 缺少必填正整数 `resolvedChapter`"
            )));
        }
    }
    Ok(())
}

fn validate_opt_chapter_sha256_map(
    map: &mut Map<String, Value>,
    tool: &str,
    field: &str,
) -> Result<(), ToolError> {
    let Some(raw) = map.get(field) else {
        return Ok(());
    };
    validate_bounded_json_object(raw, tool, field, W4_MAX_OBJECT_BYTES, false)?;
    let Some(obj) = raw.as_object() else {
        return Ok(());
    };
    if obj.len() > 1000 {
        return Err(ToolError::invalid_params(format!(
            "{tool}: `{field}` 最多允许 1000 项"
        )));
    }
    let mut normalized_map = Map::new();
    for (ch_key, val) in obj {
        let parsed = ch_key.trim().parse::<u64>().ok();
        if !parsed.is_some_and(|n| (1..=W4_MAX_CHAPTER_NUM).contains(&n)) {
            return Err(ToolError::invalid_params(format!(
                "{tool}: `{field}` 键 `{ch_key}` 必须是 1..={W4_MAX_CHAPTER_NUM} 的章号字符串"
            )));
        }
        let s = val.as_str().ok_or_else(|| {
            ToolError::invalid_params(format!("{tool}: `{field}[{ch_key}]` 必须是字符串"))
        })?;
        let sha = validate_sha256_hex(s, tool, &format!("{field}[{ch_key}]"))?;
        normalized_map.insert(ch_key.trim().to_string(), json!(sha));
    }
    map.insert(field.to_string(), Value::Object(normalized_map));
    Ok(())
}

fn validate_opt_chapter_status_map(
    map: &Map<String, Value>,
    tool: &str,
    field: &str,
) -> Result<(), ToolError> {
    let Some(raw) = map.get(field) else {
        return Ok(());
    };
    validate_bounded_json_object(raw, tool, field, W4_MAX_OBJECT_BYTES, false)?;
    let Some(obj) = raw.as_object() else {
        return Ok(());
    };
    if obj.len() > 1000 {
        return Err(ToolError::invalid_params(format!(
            "{tool}: `{field}` 最多允许 1000 项"
        )));
    }
    for (ch_key, val) in obj {
        let parsed = ch_key.trim().parse::<u64>().ok();
        if !parsed.is_some_and(|n| (1..=W4_MAX_CHAPTER_NUM).contains(&n)) {
            return Err(ToolError::invalid_params(format!(
                "{tool}: `{field}` 键 `{ch_key}` 必须是 1..={W4_MAX_CHAPTER_NUM} 的章号字符串"
            )));
        }
        let s = val.as_str().ok_or_else(|| {
            ToolError::invalid_params(format!("{tool}: `{field}[{ch_key}]` 必须是字符串"))
        })?;
        if !REMASTER_STATUS_ENUM.contains(&s) {
            return Err(ToolError::invalid_params(format!(
                "{tool}: `{field}[{ch_key}]` 非法（允许值: {}）",
                REMASTER_STATUS_ENUM.join(" | ")
            )));
        }
    }
    Ok(())
}

// ── 1. workflow.remaster_campaign (Project) ─────────────────────────────────

pub struct WorkflowRemasterCampaignTool;

impl McpTool for WorkflowRemasterCampaignTool {
    fn name(&self) -> &'static str {
        "workflow.remaster_campaign"
    }

    fn description(&self) -> &'static str {
        "Zero-LLM remaster campaign lifecycle manager (upsert | advance | list | get): tracks multi-chapter rewrite campaigns, chapter quotas, locked downstream facts/foreshadowings, baseline SHA-256, and chapter statuses."
    }

    fn input_schema(&self) -> Value {
        with_lease_schema_properties(json!({
            "type": "object",
            "required": ["operation"],
            "properties": {
                "operation": { "type": "string", "enum": REMASTER_OP_ENUM, "description": "Campaign operation: upsert | advance | list | get" },
                "campaignId": { "type": "string", "minLength": 1, "maxLength": 128, "description": "Stable remaster campaign identifier" },
                "name": { "type": "string", "minLength": 1, "maxLength": 200, "description": "Campaign display name" },
                "targetChapters": {
                    "type": "array",
                    "maxItems": 1000,
                    "items": { "type": "integer", "minimum": 1, "maximum": W4_MAX_CHAPTER_NUM },
                    "description": "Target chapter numbers covered by this remaster campaign"
                },
                "quotaPerChapter": { "type": "integer", "minimum": 1, "maximum": REMASTER_MAX_QUOTA_PER_CHAPTER, "description": "Optional independent revision quota per chapter (1..=50)" },
                "lockedDownstreamFacts": {
                    "type": "array",
                    "maxItems": 500,
                    "items": {
                        "type": "object",
                        "required": ["factId", "referencedByChapters", "anchorText"],
                        "properties": {
                            "factId": { "type": "string", "minLength": 1, "maxLength": 128 },
                            "sourceChapter": { "type": "integer", "minimum": 1, "maximum": W4_MAX_CHAPTER_NUM },
                            "referencedByChapters": { "type": "array", "minItems": 1, "maxItems": 1000, "items": { "type": "integer", "minimum": 1, "maximum": W4_MAX_CHAPTER_NUM } },
                            "anchorText": { "type": "string", "minLength": 1, "maxLength": 500 },
                            "subject": { "type": "string", "minLength": 1, "maxLength": 200 },
                            "predicate": { "type": "string", "minLength": 1, "maxLength": 200 }
                        },
                        "additionalProperties": false
                    },
                    "description": "Downstream canon facts locked against breakage during remaster"
                },
                "lockedResolvedForeshadowings": {
                    "type": "array",
                    "maxItems": 500,
                    "items": {
                        "type": "object",
                        "required": ["foreshadowingId", "name", "resolvedChapter"],
                        "properties": {
                            "foreshadowingId": { "type": "string", "minLength": 1, "maxLength": 128 },
                            "name": { "type": "string", "minLength": 1, "maxLength": 200 },
                            "resolvedChapter": { "type": "integer", "minimum": 1, "maximum": W4_MAX_CHAPTER_NUM }
                        },
                        "additionalProperties": false
                    },
                    "description": "Resolved foreshadowings locked against regression"
                },
                "baselineSha256ByChapter": {
                    "type": "object",
                    "additionalProperties": { "type": "string", "minLength": 64, "maxLength": 64, "pattern": "^[0-9a-fA-F]{64}$" },
                    "description": "Map from chapter number string to 64-hex baseline SHA-256"
                },
                "statusByChapter": {
                    "type": "object",
                    "additionalProperties": { "type": "string", "enum": REMASTER_STATUS_ENUM },
                    "description": "Map from chapter number string to remaster chapter status"
                },
                "chapterNumber": { "type": "integer", "minimum": 1, "maximum": W4_MAX_CHAPTER_NUM, "description": "Target chapter number when advancing campaign state" },
                "status": { "type": "string", "enum": REMASTER_STATUS_ENUM, "description": "Target chapter remaster status when advancing" },
                "baselineSha256": { "type": "string", "minLength": 64, "maxLength": 64, "pattern": "^[0-9a-fA-F]{64}$", "description": "64-hex SHA-256 baseline digest when advancing a chapter" }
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
                &[
                    "operation",
                    "campaignId",
                    "name",
                    "targetChapters",
                    "quotaPerChapter",
                    "lockedDownstreamFacts",
                    "lockedResolvedForeshadowings",
                    "baselineSha256ByChapter",
                    "statusByChapter",
                    "chapterNumber",
                    "status",
                    "baselineSha256",
                ],
                &["operation"],
            )?;
            let val = Value::Object(normalized.clone());
            let _ = optional_enum_str(&val, self.name(), "operation", &REMASTER_OP_ENUM)?
                .ok_or_else(|| {
                    ToolError::invalid_params("workflow.remaster_campaign: 缺少 `operation`")
                })?;
            validate_opt_single_line(&normalized, self.name(), "campaignId", 128)?;
            validate_opt_single_line(&normalized, self.name(), "name", 200)?;
            let _ = optional_enum_str(&val, self.name(), "status", &REMASTER_STATUS_ENUM)?;
            if let Some(arr) = normalized.get("targetChapters") {
                let _ = validate_positive_u64_array(
                    arr,
                    self.name(),
                    "targetChapters",
                    1000,
                    W4_MAX_CHAPTER_NUM,
                )?;
            }
            let _ = optional_int_in_range(
                &val,
                self.name(),
                "quotaPerChapter",
                1,
                REMASTER_MAX_QUOTA_PER_CHAPTER,
            )?;
            validate_opt_locked_downstream_facts(&normalized, self.name())?;
            validate_opt_locked_resolved_foreshadowings(&normalized, self.name())?;
            validate_opt_chapter_sha256_map(
                &mut normalized,
                self.name(),
                "baselineSha256ByChapter",
            )?;
            validate_opt_chapter_status_map(&normalized, self.name(), "statusByChapter")?;
            let _ =
                optional_int_in_range(&val, self.name(), "chapterNumber", 1, W4_MAX_CHAPTER_NUM)?;
            if let Some(v) = normalized.get("baselineSha256") {
                let raw = v.as_str().ok_or_else(|| {
                    ToolError::invalid_params(
                        "workflow.remaster_campaign: `baselineSha256` 必须是字符串",
                    )
                })?;
                let sha = validate_sha256_hex(raw, self.name(), "baselineSha256")?;
                normalized.insert("baselineSha256".to_string(), json!(sha));
            }
            ctx.bridge_query(
                StateQuery::new("workflow.remaster_campaign")
                    .with_params(Value::Object(normalized)),
            )
            .await
        })
    }
}

// ── 2. audit.remaster_queue (Read) ──────────────────────────────────────────

pub struct AuditRemasterQueueTool;

impl McpTool for AuditRemasterQueueTool {
    fn name(&self) -> &'static str {
        "audit.remaster_queue"
    }

    fn description(&self) -> &'static str {
        "Zero-LLM read-only query of remaster campaign chapter queue, filterable by campaignId and status with pagination."
    }

    fn input_schema(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "campaignId": { "type": "string", "minLength": 1, "maxLength": 128, "description": "Campaign ID" },
                "status": { "type": "string", "minLength": 1, "maxLength": 64, "description": "Queue status" },
                "limit": { "type": "integer", "minimum": 1, "maximum": W4_MAX_LIST_LIMIT, "description": "Max items" },
                "offset": { "type": "integer", "minimum": 0, "maximum": W4_MAX_OFFSET, "description": "Offset" }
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
                &["campaignId", "status", "limit", "offset"],
                &[],
            )?;
            validate_opt_single_line(&normalized, self.name(), "campaignId", 128)?;
            validate_opt_single_line(&normalized, self.name(), "status", 64)?;
            let val = Value::Object(normalized);
            let _ = optional_int_in_range(&val, self.name(), "limit", 1, W4_MAX_LIST_LIMIT)?;
            let _ = optional_int_in_range(&val, self.name(), "offset", 0, W4_MAX_OFFSET)?;
            ctx.bridge_query(StateQuery::new("audit.remaster_queue").with_params(val))
                .await
        })
    }
}

// ── 3. audit.review_ledger_heatmap (Read) ───────────────────────────────────

pub struct AuditReviewLedgerHeatmapTool;

impl McpTool for AuditReviewLedgerHeatmapTool {
    fn name(&self) -> &'static str {
        "audit.review_ledger_heatmap"
    }

    fn description(&self) -> &'static str {
        "Zero-LLM read-only review ledger quality heatmap: aggregates chapter scores by review caliber (cold_blind_hetero | chief_editor | self_check), campaign, and chapter range to surface lowest-scoring chapters."
    }

    fn input_schema(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "caliber": { "type": "string", "enum": REVIEW_CALIBER_ENUM, "description": "Review caliber" },
                "campaignId": { "type": "string", "minLength": 1, "maxLength": 128, "description": "Campaign ID" },
                "topLowCount": { "type": "integer", "minimum": 1, "maximum": 200, "description": "Lowest-scoring chapter count" },
                "chapterRange": { "type": "object", "description": "Chapter range ({from,to} or {start,end})" }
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
                &["caliber", "campaignId", "topLowCount", "chapterRange"],
                &[],
            )?;
            validate_opt_single_line(&normalized, self.name(), "campaignId", 128)?;
            validate_opt_chapter_range(&normalized, self.name(), "chapterRange")?;
            let val = Value::Object(normalized);
            let _ = optional_enum_str(&val, self.name(), "caliber", &REVIEW_CALIBER_ENUM)?;
            let _ = optional_int_in_range(&val, self.name(), "topLowCount", 1, 200)?;
            ctx.bridge_query(StateQuery::new("audit.review_ledger_heatmap").with_params(val))
                .await
        })
    }
}

// ── 4. snapshot.rename_titles_preview (Read) ────────────────────────────────

pub struct SnapshotRenameTitlesPreviewTool;

impl McpTool for SnapshotRenameTitlesPreviewTool {
    fn name(&self) -> &'static str {
        "snapshot.rename_titles_preview"
    }

    fn description(&self) -> &'static str {
        "Zero-LLM read-only preview for batch chapter title renames: validates chapter mapping, checks H1 sync and optional title quality audit, and issues a short-lived confirmToken."
    }

    fn input_schema(&self) -> Value {
        json!({
            "type": "object",
            "required": ["renames"],
            "properties": {
                "renames": { "type": "object", "description": "Required map from chapter number string (e.g. \"12\") to new chapter title" },
                "updateH1": { "type": "boolean", "description": "Whether to also update the Markdown H1 heading inside chapter files" },
                "auditTitles": { "type": "boolean", "description": "Whether to run deterministic title hook/length/duplication audit" }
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
                &["renames", "updateH1", "auditTitles"],
                &["renames"],
            )?;
            let renames = normalized.get("renames").ok_or_else(|| {
                ToolError::invalid_params("snapshot.rename_titles_preview: 缺少必填参数 `renames`")
            })?;
            validate_bounded_json_object(
                renames,
                self.name(),
                "renames",
                W4_MAX_OBJECT_BYTES,
                true,
            )?;
            if let Some(map) = renames.as_object() {
                if map.len() > 500 {
                    return Err(ToolError::invalid_params(
                        "snapshot.rename_titles_preview: `renames` 最多包含 500 条章节映射",
                    ));
                }
                for (ch_key, title_val) in map {
                    let parsed = ch_key.trim().parse::<u64>().ok();
                    if !parsed.is_some_and(|n| (1..=W4_MAX_CHAPTER_NUM).contains(&n)) {
                        return Err(ToolError::invalid_params(format!(
                            "snapshot.rename_titles_preview: `renames` 键 `{ch_key}` 必须是 1..={W4_MAX_CHAPTER_NUM} 的章号字符串"
                        )));
                    }
                    let title = title_val.as_str().ok_or_else(|| {
                        ToolError::invalid_params(format!(
                            "snapshot.rename_titles_preview: `renames[{ch_key}]` 必须是字符串"
                        ))
                    })?;
                    validate_single_line_str(
                        title,
                        self.name(),
                        &format!("renames[{ch_key}]"),
                        1,
                        200,
                    )?;
                }
            }
            let val = Value::Object(normalized);
            let _ = optional_bool(&val, self.name(), "updateH1")?;
            let _ = optional_bool(&val, self.name(), "auditTitles")?;
            ctx.bridge_query(StateQuery::new("snapshot.rename_titles_preview").with_params(val))
                .await
        })
    }
}

// ── 5. snapshot.rename_titles_apply (Project) ───────────────────────────────

pub struct SnapshotRenameTitlesApplyTool;

impl McpTool for SnapshotRenameTitlesApplyTool {
    fn name(&self) -> &'static str {
        "snapshot.rename_titles_apply"
    }

    fn description(&self) -> &'static str {
        "Zero-LLM atomic commit of a previously previewed batch chapter title rename plan using its confirmToken. Requires Project scope."
    }

    fn input_schema(&self) -> Value {
        with_lease_schema_properties(json!({
            "type": "object",
            "required": ["confirmToken"],
            "properties": {
                "confirmToken": { "type": "string", "minLength": 1, "maxLength": 256, "description": "Confirmation token returned by snapshot.rename_titles_preview" }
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
                &["confirmToken"],
                &["confirmToken"],
            )?;
            let token = normalized
                .get("confirmToken")
                .and_then(Value::as_str)
                .ok_or_else(|| {
                    ToolError::invalid_params(
                        "snapshot.rename_titles_apply: 缺少字符串参数 `confirmToken`",
                    )
                })?;
            validate_single_line_str(token, self.name(), "confirmToken", 1, 256)?;
            ctx.bridge_query(
                StateQuery::new("snapshot.rename_titles_apply")
                    .with_params(Value::Object(normalized)),
            )
            .await
        })
    }
}

// ── 6. rules.get_canonical_terms (Read) ─────────────────────────────────────

pub struct RulesGetCanonicalTermsTool;

impl McpTool for RulesGetCanonicalTermsTool {
    fn name(&self) -> &'static str {
        "rules.get_canonical_terms"
    }

    fn description(&self) -> &'static str {
        "Zero-LLM read-only query of the project's canonical terminology dictionary, filterable by category and keyword."
    }

    fn input_schema(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "category": { "type": "string", "minLength": 1, "maxLength": 64, "description": "Term category" },
                "keyword": { "type": "string", "minLength": 1, "maxLength": 128, "description": "Term keyword" }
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
                normalize_strict_object_args(args, self.name(), &["category", "keyword"], &[])?;
            validate_opt_single_line(&normalized, self.name(), "category", 64)?;
            validate_opt_single_line(&normalized, self.name(), "keyword", 128)?;
            ctx.bridge_query(
                StateQuery::new("rules.get_canonical_terms").with_params(Value::Object(normalized)),
            )
            .await
        })
    }
}

// ── 7. rules.upsert_canonical_terms (Project) ───────────────────────────────

pub struct RulesUpsertCanonicalTermsTool;

impl McpTool for RulesUpsertCanonicalTermsTool {
    fn name(&self) -> &'static str {
        "rules.upsert_canonical_terms"
    }

    fn description(&self) -> &'static str {
        "Zero-LLM write to the project's canonical terminology dictionary (merge | replace | delete by ID). Requires Project scope and at least one of `terms` or `deleteIds`."
    }

    fn input_schema(&self) -> Value {
        with_lease_schema_properties(json!({
            "type": "object",
            "properties": {
                "terms": {
                    "type": "array",
                    "maxItems": 500,
                    "items": { "type": "object" },
                    "description": "Canonical term entries to upsert"
                },
                "mode": { "type": "string", "enum": TERMS_MODE_ENUM, "description": "Upsert mode: merge (default) | replace" },
                "deleteIds": {
                    "type": "array",
                    "maxItems": 500,
                    "items": { "type": "string", "minLength": 1, "maxLength": 128 },
                    "description": "Term IDs to delete from the dictionary"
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
                &["terms", "mode", "deleteIds"],
                &[],
            )?;
            let has_terms = normalized.contains_key("terms");
            let has_deletes = normalized.contains_key("deleteIds");
            if !has_terms && !has_deletes {
                return Err(ToolError::invalid_params(
                    "rules.upsert_canonical_terms: 至少必须提供 `terms` 或 `deleteIds` 之一",
                ));
            }
            if let Some(raw_terms) = normalized.get("terms") {
                let arr = raw_terms.as_array().ok_or_else(|| {
                    ToolError::invalid_params(
                        "rules.upsert_canonical_terms: `terms` 必须是对象数组",
                    )
                })?;
                if arr.len() > 500 {
                    return Err(ToolError::invalid_params(
                        "rules.upsert_canonical_terms: `terms` 最多允许 500 项",
                    ));
                }
                for (idx, item) in arr.iter().enumerate() {
                    if !item.is_object() {
                        return Err(ToolError::invalid_params(format!(
                            "rules.upsert_canonical_terms: `terms[{idx}]` 必须是 JSON 对象"
                        )));
                    }
                }
                let bytes = serde_json::to_string(raw_terms)
                    .map_err(|e| {
                        ToolError::invalid_params(format!(
                            "rules.upsert_canonical_terms: `terms` 序列化失败: {e}"
                        ))
                    })?
                    .len();
                if bytes > W4_MAX_OBJECT_BYTES {
                    return Err(ToolError::invalid_params(format!(
                        "rules.upsert_canonical_terms: `terms` 体积超过上限 ({bytes} > {W4_MAX_OBJECT_BYTES} bytes)"
                    )));
                }
            }
            validate_opt_string_list(&normalized, self.name(), "deleteIds", 500, 128, true)?;
            let val = Value::Object(normalized);
            let _ = optional_enum_str(&val, self.name(), "mode", &TERMS_MODE_ENUM)?;
            ctx.bridge_query(StateQuery::new("rules.upsert_canonical_terms").with_params(val))
                .await
        })
    }
}

// ── 8. rules.manage_global_assets (Project) ─────────────────────────────────

pub struct RulesManageGlobalAssetsTool;

impl McpTool for RulesManageGlobalAssetsTool {
    fn name(&self) -> &'static str {
        "rules.manage_global_assets"
    }

    fn description(&self) -> &'static str {
        "Zero-LLM cross-book global asset manager (promote | link) for anti_ai_lexicon, authority_dictionary, and shared_world_bible assets. Requires Project scope."
    }

    fn input_schema(&self) -> Value {
        with_lease_schema_properties(json!({
            "type": "object",
            "required": ["operation", "category"],
            "properties": {
                "operation": { "type": "string", "enum": GLOBAL_ASSET_OP_ENUM, "description": "Asset action: promote | link" },
                "category": { "type": "string", "enum": GLOBAL_ASSET_CATEGORY_ENUM, "description": "Asset category: anti_ai_lexicon | authority_dictionary | shared_world_bible" },
                "assetId": { "type": "string", "minLength": 1, "maxLength": 128, "description": "Stable global asset identifier (required when operation=promote)" },
                "title": { "type": "string", "minLength": 1, "maxLength": 200, "description": "Human-readable asset title (required when operation=promote)" },
                "payload": { "type": "object", "description": "Asset content payload object (required when operation=promote)" },
                "assetPath": { "type": "string", "minLength": 1, "maxLength": 512, "description": "Relative global asset path (required when operation=link)" }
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
                    "operation",
                    "category",
                    "assetId",
                    "title",
                    "payload",
                    "assetPath",
                ],
                &["operation", "category"],
            )?;
            validate_opt_single_line(&normalized, self.name(), "assetId", 128)?;
            validate_opt_single_line(&normalized, self.name(), "title", 200)?;
            validate_opt_single_line(&normalized, self.name(), "assetPath", 512)?;
            if let Some(payload) = normalized.get("payload") {
                validate_bounded_json_object(
                    payload,
                    self.name(),
                    "payload",
                    W4_MAX_OBJECT_BYTES,
                    false,
                )?;
            }
            let val = Value::Object(normalized);
            let op = optional_enum_str(&val, self.name(), "operation", &GLOBAL_ASSET_OP_ENUM)?
                .ok_or_else(|| {
                    ToolError::invalid_params("rules.manage_global_assets: 缺少 `operation`")
                })?;
            let _ = optional_enum_str(&val, self.name(), "category", &GLOBAL_ASSET_CATEGORY_ENUM)?
                .ok_or_else(|| {
                    ToolError::invalid_params("rules.manage_global_assets: 缺少 `category`")
                })?;
            if op == "link" {
                let _ = require_str(&val, self.name(), "assetPath")?;
            } else if op == "promote" {
                let _ = require_str(&val, self.name(), "assetId")?;
                let _ = require_str(&val, self.name(), "title")?;
                if val.get("payload").is_none() {
                    return Err(ToolError::invalid_params(
                        "rules.manage_global_assets: `operation=\"promote\"` 缺少必填对象参数 `payload`",
                    ));
                }
            }
            ctx.bridge_query(StateQuery::new("rules.manage_global_assets").with_params(val))
                .await
        })
    }
}

// ── 9. gate.check_social_address (Read) ─────────────────────────────────────

pub struct GateCheckSocialAddressTool;

impl McpTool for GateCheckSocialAddressTool {
    fn name(&self) -> &'static str {
        "gate.check_social_address"
    }

    fn description(&self) -> &'static str {
        "Zero-LLM read-only deterministic gate checking character titles, honorifics, and social address consistency across public/private/any dialogue contexts."
    }

    fn input_schema(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "draftId": { "type": "string", "minLength": 1, "maxLength": DRAFT_ID_MAX_LEN, "pattern": "^[a-zA-Z0-9_-]{1,128}$", "description": "Draft ID to check" },
                "chapterNumber": { "type": "integer", "minimum": 1, "maximum": W4_MAX_CHAPTER_NUM, "description": "Formal chapter number" },
                "text": { "type": "string", "minLength": 1, "maxLength": MECHANICAL_GATE_MAX_TEXT_CHARS, "description": "Inline prose to check" },
                "context": { "type": "string", "enum": SOCIAL_ADDRESS_CONTEXT_ENUM, "description": "Dialogue context (default any)" }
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
                &["draftId", "chapterNumber", "text", "context"],
                &[],
            )?;
            if let Some(v) = normalized.get("draftId") {
                let raw = v.as_str().ok_or_else(|| {
                    ToolError::invalid_params("gate.check_social_address: `draftId` 必须是字符串")
                })?;
                validate_draft_id(raw, self.name())?;
            }
            validate_opt_multiline(
                &normalized,
                self.name(),
                "text",
                1,
                MECHANICAL_GATE_MAX_TEXT_CHARS,
            )?;
            let val = Value::Object(normalized);
            let _ =
                optional_int_in_range(&val, self.name(), "chapterNumber", 1, W4_MAX_CHAPTER_NUM)?;
            let _ = optional_enum_str(&val, self.name(), "context", &SOCIAL_ADDRESS_CONTEXT_ENUM)?;
            ctx.bridge_query(StateQuery::new("gate.check_social_address").with_params(val))
                .await
        })
    }
}

// ── 10. gate.check_zh_proofread (Read) ──────────────────────────────────────

pub struct GateCheckZhProofreadTool;

impl McpTool for GateCheckZhProofreadTool {
    fn name(&self) -> &'static str {
        "gate.check_zh_proofread"
    }

    fn description(&self) -> &'static str {
        "Zero-LLM read-only Chinese typography, punctuation, homophone/typo, and era-appropriate diction proofread gate."
    }

    fn input_schema(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "draftId": { "type": "string", "minLength": 1, "maxLength": DRAFT_ID_MAX_LEN, "pattern": "^[a-zA-Z0-9_-]{1,128}$", "description": "Draft ID to check" },
                "chapterNumber": { "type": "integer", "minimum": 1, "maximum": W4_MAX_CHAPTER_NUM, "description": "Formal chapter number" },
                "text": { "type": "string", "minLength": 1, "maxLength": MECHANICAL_GATE_MAX_TEXT_CHARS, "description": "Inline prose to check" },
                "enableRules": {
                    "type": "array",
                    "maxItems": 100,
                    "items": { "type": "string", "minLength": 1, "maxLength": 64 },
                    "description": "Proofread rule IDs"
                },
                "eraPack": { "type": "string", "minLength": 1, "maxLength": 64, "description": "Era vocabulary pack" }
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
                &["draftId", "chapterNumber", "text", "enableRules", "eraPack"],
                &[],
            )?;
            if let Some(v) = normalized.get("draftId") {
                let raw = v.as_str().ok_or_else(|| {
                    ToolError::invalid_params("gate.check_zh_proofread: `draftId` 必须是字符串")
                })?;
                validate_draft_id(raw, self.name())?;
            }
            validate_opt_multiline(
                &normalized,
                self.name(),
                "text",
                1,
                MECHANICAL_GATE_MAX_TEXT_CHARS,
            )?;
            validate_opt_string_list(&normalized, self.name(), "enableRules", 100, 64, true)?;
            validate_opt_single_line(&normalized, self.name(), "eraPack", 64)?;
            let val = Value::Object(normalized);
            let _ =
                optional_int_in_range(&val, self.name(), "chapterNumber", 1, W4_MAX_CHAPTER_NUM)?;
            ctx.bridge_query(StateQuery::new("gate.check_zh_proofread").with_params(val))
                .await
        })
    }
}
