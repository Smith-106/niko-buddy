// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Niko Buddy Contributors

//! Phase 4 运维与 Canon 矛盾仲裁 MCP 工具（Issue #117 / #217，共 7 项核心子工具）：
//! 1. `canon.detect_contradictions`（Read）— 零 LLM 扫描活跃事实同槽冲突、数值跳变与死后活动
//! 2. `canon.auto_supersede_plan`（Full）— 规划或落盘高置信度自动取代，低置信度路由 Reviewer 仲裁
//! 3. `ops.acquire_lease`（Project）— 多 Agent 资源级乐观租约锁申请与续约
//! 4. `ops.renew_lease`（Project）— 校验 holder/etag 后原地续约并轮换 etag
//! 5. `ops.release_lease`（Project）— 校验 holder/etag 后释放资源租约锁
//! 6. `ops.list_leases`（Read）— 只读列出当前未过期活跃租约（可按 resource/holder 过滤）
//! 7. `ops.pipeline_telemetry`（Read）— 章节流水线首过率、返工轮次、阻塞热点与耗时分布查询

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
const MIN_LEASE_TTL_MS: u64 = 1_000;
const MAX_LEASE_TTL_MS: u64 = 86_400_000;
const SNAPSHOT_VALIDATE_SOURCE_ENUM: [&str; 2] = ["staged", "committed"];
const MAX_SNAPSHOT_VALIDATE_STRING_LIST: usize = 500;

fn validate_optional_string_array(
    obj: &serde_json::Map<String, Value>,
    tool: &str,
    field: &str,
    max_items: usize,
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
        validate_single_line_str(s, tool, &format!("{field}[{idx}]"), 1, 128)?;
    }
    Ok(())
}

fn validate_lease_resource_key<'a>(raw: &'a str, tool: &str) -> Result<&'a str, ToolError> {
    let trimmed = raw.trim();
    let len = trimmed.len();
    if !(2..=64).contains(&len)
        || !trimmed
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b':' | b'-'))
    {
        return Err(ToolError::invalid_params(format!(
            "{tool}: `resource` 必须是 2..=64 位 ASCII [a-zA-Z0-9_:-] 资源键"
        )));
    }
    Ok(trimmed)
}

// ── 1. canon.detect_contradictions (Read) ───────────────────────────────────

pub struct CanonDetectContradictionsTool;

impl McpTool for CanonDetectContradictionsTool {
    fn name(&self) -> &'static str {
        "canon.detect_contradictions"
    }

    fn description(&self) -> &'static str {
        "Zero-LLM read-only Canon contradiction scanner: analyzes active facts across single-value predicate families (location/rank/realm/balance/owner/alive_status/affiliation) for mutex slot conflicts, numeric jump anomalies, and posthumous activity."
    }

    fn input_schema(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "subject": { "type": "string", "minLength": 1, "maxLength": 128, "description": "Optional canonical subject filter" },
                "chapter": { "type": "integer", "minimum": 1, "maximum": MAX_CHAPTER_NUM, "description": "Optional chapter anchor to inspect active facts at" },
                "numericJumpRatio": { "type": "number", "minimum": 1.1, "maximum": 10000.0, "description": "Numeric jump ratio threshold for balance/realm anomaly alerts (default 5.0)" }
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
                &["subject", "chapter", "numericJumpRatio"],
                &[],
            )?;
            let val = Value::Object(normalized.clone());
            if let Some(v) = normalized.get("subject") {
                let s = v.as_str().ok_or_else(|| {
                    ToolError::invalid_params("canon.detect_contradictions: `subject` 必须是字符串")
                })?;
                validate_single_line_str(s, self.name(), "subject", 1, 128)?;
            }
            let _ = optional_int_in_range(&val, self.name(), "chapter", 1, MAX_CHAPTER_NUM)?;
            let _ =
                optional_finite_f64_in_range(&val, self.name(), "numericJumpRatio", 1.1, 10_000.0)?;
            ctx.bridge_query(StateQuery::new("canon.detect_contradictions").with_params(val))
                .await
        })
    }
}

// ── 2. canon.auto_supersede_plan (Full) & auto_supersede_preview (Read) ──

fn auto_supersede_input_schema(preview_only: bool) -> Value {
    let dry_run_desc = if preview_only {
        "Read-only preview mode: must be true (or omitted, defaults to true). Passing false is rejected with INVALID_PARAMS."
    } else {
        "Preview supersede plan without writing .novel/facts.json (default true)"
    };
    let schema = json!({
        "type": "object",
        "properties": {
            "dryRun": { "type": "boolean", "description": dry_run_desc },
            "minAutoConfidence": { "type": "number", "minimum": 0.0, "maximum": 1.0, "description": "Minimum confidence required for automatic supersession (default 0.85)" },
            "actor": { "type": "string", "minLength": 1, "maxLength": 128, "description": "Optional actor identifier recorded in audit logs" },
            "subject": { "type": "string", "minLength": 1, "maxLength": 128, "description": "Optional canonical subject filter" },
            "chapter": { "type": "integer", "minimum": 1, "maximum": MAX_CHAPTER_NUM, "description": "Optional chapter anchor" },
            "numericJumpRatio": { "type": "number", "minimum": 1.1, "maximum": 10000.0, "description": "Optional numeric jump anomaly ratio threshold" }
        },
        "additionalProperties": false
    });
    if preview_only {
        schema
    } else {
        with_lease_schema_properties(schema)
    }
}

fn validate_auto_supersede_args(
    tool: &str,
    args: &Value,
    force_dry_run: bool,
) -> Result<Value, ToolError> {
    let allowed = [
        "dryRun",
        "minAutoConfidence",
        "actor",
        "subject",
        "chapter",
        "numericJumpRatio",
    ];
    let mut normalized = if force_dry_run {
        normalize_strict_object_args(args, tool, &allowed, &[])?
    } else {
        normalize_strict_lease_object_args(args, tool, &allowed, &[])?
    };
    let val = Value::Object(normalized.clone());
    let dry_run = optional_bool(&val, tool, "dryRun")?;
    if force_dry_run {
        if dry_run == Some(false) {
            return Err(ToolError::invalid_params(format!(
                "{tool}: 只读预览模式禁止 `dryRun: false`；如需落盘请使用 Full 权限的 `canon.write(action=\"auto_supersede_plan\", dryRun=false)`"
            )));
        }
        normalized.insert("dryRun".to_string(), Value::Bool(true));
    }
    let _ = optional_finite_f64_in_range(&val, tool, "minAutoConfidence", 0.0, 1.0)?;
    for field in ["actor", "subject"] {
        if let Some(v) = normalized.get(field) {
            let s = v.as_str().ok_or_else(|| {
                ToolError::invalid_params(format!("{tool}: `{field}` 必须是字符串"))
            })?;
            validate_single_line_str(s, tool, field, 1, 128)?;
        }
    }
    let _ = optional_int_in_range(&val, tool, "chapter", 1, MAX_CHAPTER_NUM)?;
    let _ = optional_finite_f64_in_range(&val, tool, "numericJumpRatio", 1.1, 10_000.0)?;
    Ok(Value::Object(normalized))
}

/// `canon.auto_supersede_preview`（Read，挂载于 `canon.query(action: "auto_supersede_preview")`）—
/// 严禁落盘的纯只读自动取代方案预览，使 Read/Project 与 Reviewer 会话无需 Full 权限即可预览（Issue #151）。
pub(super) struct CanonAutoSupersedePreviewTool;

impl McpTool for CanonAutoSupersedePreviewTool {
    fn name(&self) -> &'static str {
        "canon.auto_supersede_preview"
    }

    fn description(&self) -> &'static str {
        "Zero-LLM strictly read-only preview of Canon auto-supersede plan (always enforces dryRun=true; never mutates .novel/facts.json). Safe for Read/Project scopes and Reviewer profile."
    }

    fn input_schema(&self) -> Value {
        auto_supersede_input_schema(true)
    }

    fn call<'a>(
        &'a self,
        ctx: &'a ToolContext,
        args: &'a Value,
    ) -> ToolFuture<'a, Result<Value, ToolError>> {
        Box::pin(async move {
            let val = validate_auto_supersede_args(self.name(), args, true)?;
            // #170.3: 使用独立的只读桥接 op `canon.auto_supersede_preview`，与 state_bridge::is_read_only() 严格对齐。
            ctx.bridge_query(StateQuery::new("canon.auto_supersede_preview").with_params(val))
                .await
        })
    }
}

pub struct CanonAutoSupersedePlanTool;

impl McpTool for CanonAutoSupersedePlanTool {
    fn name(&self) -> &'static str {
        "canon.auto_supersede_plan"
    }

    fn description(&self) -> &'static str {
        "Zero-LLM Canon auto-supersede planner: auto-caps high-confidence chronological mutex conflicts (validUntilChapter + supersededBy) while routing ambiguous, same-chapter, numeric-jump, or posthumous contradictions to the Reviewer arbitration queue. Defaults to dryRun=true."
    }

    fn input_schema(&self) -> Value {
        auto_supersede_input_schema(false)
    }

    fn required_scope(&self) -> SessionScope {
        SessionScope::Full
    }

    fn call<'a>(
        &'a self,
        ctx: &'a ToolContext,
        args: &'a Value,
    ) -> ToolFuture<'a, Result<Value, ToolError>> {
        Box::pin(async move {
            let val = validate_auto_supersede_args(self.name(), args, false)?;
            ctx.bridge_query(StateQuery::new("canon.auto_supersede_plan").with_params(val))
                .await
        })
    }
}

// ── 2b. snapshot.backfill_legacy_facts (Project, Issue #148) ────────────────

/// `snapshot.backfill_legacy_facts`（挂载于 `snapshot.maintenance(action: "backfill_legacy_facts")`）—
/// 幂等清洗旧版 `facts.json`、补全结构化谓词并回填 `promotions.json` 缺失的 `indexMode`。
pub(super) struct SnapshotBackfillLegacyFactsTool;

impl McpTool for SnapshotBackfillLegacyFactsTool {
    fn name(&self) -> &'static str {
        "snapshot.backfill_legacy_facts"
    }

    fn description(&self) -> &'static str {
        "Zero-LLM idempotent maintenance migration (Issue #148): sanitizes legacy .novel/facts.json subjects, enriches structured predicates, supersedes conflicting legacy facts, and backfills missing indexMode on .novel/promotions.json."
    }

    fn input_schema(&self) -> Value {
        with_lease_schema_properties(json!({
            "type": "object",
            "properties": {
                "dryRun": { "type": "boolean", "description": "Preview migration counts without mutating disk (default false)" },
                "defaultIndexMode": { "type": "string", "enum": ["vector", "fts_only", "skipped"], "description": "Optional fallback indexMode for legacy promotion records lacking indexMode" },
                "indexModeReason": { "type": "string", "minLength": 1, "maxLength": 200, "description": "Optional reason label attached to backfilled promotion indexMode entries" }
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
                &["dryRun", "defaultIndexMode", "indexModeReason"],
                &[],
            )?;
            let val = Value::Object(normalized.clone());
            let _ = optional_bool(&val, self.name(), "dryRun")?;
            let _ = optional_enum_str(
                &val,
                self.name(),
                "defaultIndexMode",
                &["vector", "fts_only", "skipped"],
            )?;
            if let Some(v) = normalized.get("indexModeReason") {
                let s = v.as_str().ok_or_else(|| {
                    ToolError::invalid_params(
                        "snapshot.backfill_legacy_facts: `indexModeReason` 必须是字符串",
                    )
                })?;
                validate_single_line_str(s, self.name(), "indexModeReason", 1, 200)?;
            }
            ctx.bridge_query(StateQuery::new("snapshot-backfill-legacy-facts").with_params(val))
                .await
        })
    }
}

// ── 3. ops.acquire_lease (Project) ──────────────────────────────────────────

pub struct OpsAcquireLeaseTool;

impl McpTool for OpsAcquireLeaseTool {
    fn name(&self) -> &'static str {
        "ops.acquire_lease"
    }

    fn description(&self) -> &'static str {
        "Acquire or renew an atomic multi-agent resource lease in .novel/leases.json (e.g. chapter:64, planning, canon) with TTL and etag. Fails closed with LEASE_CONFLICT when held by another active agent."
    }

    fn input_schema(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "resource": { "type": "string", "minLength": 2, "maxLength": 64, "pattern": "^[a-zA-Z0-9_:-]{2,64}$", "description": "Scoped resource key (e.g. chapter:64, planning, canon)" },
                "holder": { "type": "string", "minLength": 1, "maxLength": 128, "description": "Unique agent or worker identifier claiming the lease" },
                "ttlMs": { "type": "integer", "minimum": MIN_LEASE_TTL_MS, "maximum": MAX_LEASE_TTL_MS, "description": "Lease TTL in milliseconds (1000..=86400000, default 300000)" },
                "forceTakeoverIfExpired": { "type": "boolean", "description": "Allow automatic pruning/takeover of expired leases (default true)" }
            },
            "required": ["resource", "holder"],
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
                &["resource", "holder", "ttlMs", "forceTakeoverIfExpired"],
                &[],
            )?;
            let val = Value::Object(normalized);
            let resource = require_str(&val, self.name(), "resource")?;
            validate_lease_resource_key(resource, self.name())?;
            let holder = require_str(&val, self.name(), "holder")?;
            validate_single_line_str(holder, self.name(), "holder", 1, 128)?;
            let _ = optional_int_in_range(
                &val,
                self.name(),
                "ttlMs",
                MIN_LEASE_TTL_MS,
                MAX_LEASE_TTL_MS,
            )?;
            let _ = optional_bool(&val, self.name(), "forceTakeoverIfExpired")?;
            ctx.bridge_query(StateQuery::new("ops.acquire_lease").with_params(val))
                .await
        })
    }
}

// ── 4. ops.release_lease (Project) ──────────────────────────────────────────

pub struct OpsReleaseLeaseTool;

impl McpTool for OpsReleaseLeaseTool {
    fn name(&self) -> &'static str {
        "ops.release_lease"
    }

    fn description(&self) -> &'static str {
        "Release an active multi-agent resource lease in .novel/leases.json after verifying holder and optional etag."
    }

    fn input_schema(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "resource": { "type": "string", "minLength": 2, "maxLength": 64, "pattern": "^[a-zA-Z0-9_:-]{2,64}$", "description": "Scoped resource key to release" },
                "holder": { "type": "string", "minLength": 1, "maxLength": 128, "description": "Lease holder identifier" },
                "etag": { "type": "string", "minLength": 1, "maxLength": 128, "description": "Optional lease etag for optimistic concurrency verification" }
            },
            "required": ["resource", "holder"],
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
                &["resource", "holder", "etag"],
                &[],
            )?;
            let val = Value::Object(normalized.clone());
            let resource = require_str(&val, self.name(), "resource")?;
            validate_lease_resource_key(resource, self.name())?;
            let holder = require_str(&val, self.name(), "holder")?;
            validate_single_line_str(holder, self.name(), "holder", 1, 128)?;
            if let Some(v) = normalized.get("etag") {
                let s = v.as_str().ok_or_else(|| {
                    ToolError::invalid_params("ops.release_lease: `etag` 必须是字符串")
                })?;
                validate_single_line_str(s, self.name(), "etag", 1, 128)?;
            }
            ctx.bridge_query(StateQuery::new("ops.release_lease").with_params(val))
                .await
        })
    }
}

// ── 4b. ops.renew_lease (Project, Issue #217) ───────────────────────────────

pub struct OpsRenewLeaseTool;

impl McpTool for OpsRenewLeaseTool {
    fn name(&self) -> &'static str {
        "ops.renew_lease"
    }

    fn description(&self) -> &'static str {
        "Renew an active multi-agent resource lease in .novel/leases.json after verifying holder and optional etag, extending expiresAt and rotating etag. Fails closed with LEASE_NOT_FOUND, LEASE_HOLDER_MISMATCH, or LEASE_ETAG_MISMATCH."
    }

    fn input_schema(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "resource": { "type": "string", "minLength": 2, "maxLength": 64, "pattern": "^[a-zA-Z0-9_:-]{2,64}$", "description": "Scoped resource key to renew (e.g. chapter:64, planning, canon)" },
                "holder": { "type": "string", "minLength": 1, "maxLength": 128, "description": "Current lease holder identifier" },
                "etag": { "type": "string", "minLength": 1, "maxLength": 128, "description": "Optional current lease etag for optimistic concurrency verification" },
                "ttlMs": { "type": "integer", "minimum": MIN_LEASE_TTL_MS, "maximum": MAX_LEASE_TTL_MS, "description": "New lease TTL in milliseconds from now (1000..=86400000, default 300000)" }
            },
            "required": ["resource", "holder"],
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
                &["resource", "holder", "etag", "ttlMs"],
                &[],
            )?;
            let val = Value::Object(normalized.clone());
            let resource = require_str(&val, self.name(), "resource")?;
            validate_lease_resource_key(resource, self.name())?;
            let holder = require_str(&val, self.name(), "holder")?;
            validate_single_line_str(holder, self.name(), "holder", 1, 128)?;
            if let Some(v) = normalized.get("etag") {
                let s = v.as_str().ok_or_else(|| {
                    ToolError::invalid_params("ops.renew_lease: `etag` 必须是字符串")
                })?;
                validate_single_line_str(s, self.name(), "etag", 1, 128)?;
            }
            let _ = optional_int_in_range(
                &val,
                self.name(),
                "ttlMs",
                MIN_LEASE_TTL_MS,
                MAX_LEASE_TTL_MS,
            )?;
            ctx.bridge_query(StateQuery::new("ops.renew_lease").with_params(val))
                .await
        })
    }
}

// ── 4c. ops.list_leases (Read, Issue #217) ──────────────────────────────────

pub struct OpsListLeasesTool;

impl McpTool for OpsListLeasesTool {
    fn name(&self) -> &'static str {
        "ops.list_leases"
    }

    fn description(&self) -> &'static str {
        "Zero-LLM read-only listing of active (non-expired) multi-agent resource leases in .novel/leases.json, with optional resource or holder filters."
    }

    fn input_schema(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "resource": { "type": "string", "minLength": 2, "maxLength": 64, "pattern": "^[a-zA-Z0-9_:-]{2,64}$", "description": "Optional scoped resource key filter" },
                "holder": { "type": "string", "minLength": 1, "maxLength": 128, "description": "Optional lease holder identifier filter" }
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
            let normalized =
                normalize_strict_object_args(args, self.name(), &["resource", "holder"], &[])?;
            if let Some(v) = normalized.get("resource") {
                let s = v.as_str().ok_or_else(|| {
                    ToolError::invalid_params("ops.list_leases: `resource` 必须是字符串")
                })?;
                validate_lease_resource_key(s, self.name())?;
            }
            if let Some(v) = normalized.get("holder") {
                let s = v.as_str().ok_or_else(|| {
                    ToolError::invalid_params("ops.list_leases: `holder` 必须是字符串")
                })?;
                validate_single_line_str(s, self.name(), "holder", 1, 128)?;
            }
            let val = Value::Object(normalized);
            ctx.bridge_query(StateQuery::new("ops.list_leases").with_params(val))
                .await
        })
    }
}

// ── 5. ops.pipeline_telemetry (Read) ────────────────────────────────────────

pub struct OpsPipelineTelemetryTool;

impl McpTool for OpsPipelineTelemetryTool {
    fn name(&self) -> &'static str {
        "ops.pipeline_telemetry"
    }

    fn description(&self) -> &'static str {
        "Zero-LLM read-only writing pipeline telemetry query: aggregates first-pass rate, average rework rounds, top blocking gates, and per-stage latency percentiles (p50/p90/avg/max) from .novel/telemetry/pipeline-telemetry.json."
    }

    fn input_schema(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "fromChapter": { "type": "integer", "minimum": 1, "maximum": MAX_CHAPTER_NUM, "description": "Optional inclusive start chapter filter" },
                "toChapter": { "type": "integer", "minimum": 1, "maximum": MAX_CHAPTER_NUM, "description": "Optional inclusive end chapter filter" },
                "lastNChapters": { "type": "integer", "minimum": 1, "maximum": 1000, "description": "Optional sliding window over the most recent N tracked chapters" },
                "recentLimit": { "type": "integer", "minimum": 1, "maximum": 100, "description": "Maximum number of recent raw events to return (1..=100, default 20)" }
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
                &["fromChapter", "toChapter", "lastNChapters", "recentLimit"],
                &[],
            )?;
            let val = Value::Object(normalized);
            let from_ch =
                optional_int_in_range(&val, self.name(), "fromChapter", 1, MAX_CHAPTER_NUM)?;
            let to_ch = optional_int_in_range(&val, self.name(), "toChapter", 1, MAX_CHAPTER_NUM)?;
            if let (Some(from), Some(to)) = (from_ch, to_ch) {
                if from > to {
                    return Err(ToolError::invalid_params(format!(
                        "ops.pipeline_telemetry: `fromChapter` ({from}) 不能大于 `toChapter` ({to})"
                    )));
                }
            }
            let _ = optional_int_in_range(&val, self.name(), "lastNChapters", 1, 1_000)?;
            let _ = optional_int_in_range(&val, self.name(), "recentLimit", 1, 100)?;
            ctx.bridge_query(StateQuery::new("ops.pipeline_telemetry").with_params(val))
                .await
        })
    }
}

// ── 6. audit.ledger_hygiene (Read, Issue #156.1) ────────────────────────────

pub struct AuditLedgerHygieneTool;

impl McpTool for AuditLedgerHygieneTool {
    fn name(&self) -> &'static str {
        "audit.ledger_hygiene"
    }

    fn description(&self) -> &'static str {
        "Zero-LLM read-only ledger hygiene audit: detects stale resource ledgers, overdue foreshadowing, orphan taint marks, and hollow/contaminated recent snapshots without mutating disk."
    }

    fn input_schema(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "resourceStaleGapChapters": { "type": "integer", "minimum": 1, "maximum": MAX_CHAPTER_NUM, "description": "Optional chapter gap threshold for stale resource ledger warnings" },
                "foreshadowingStaleChapters": { "type": "integer", "minimum": 1, "maximum": MAX_CHAPTER_NUM, "description": "Optional chapter gap threshold for overdue foreshadowing warnings" },
                "checkLatestSnapshotsCount": { "type": "integer", "minimum": 0, "maximum": 1000, "description": "Optional count of latest committed snapshots to sanity-check (0 disables snapshot scan)" }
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
                    "resourceStaleGapChapters",
                    "foreshadowingStaleChapters",
                    "checkLatestSnapshotsCount",
                ],
                &[],
            )?;
            let val = Value::Object(normalized);
            let _ = optional_int_in_range(
                &val,
                self.name(),
                "resourceStaleGapChapters",
                1,
                MAX_CHAPTER_NUM,
            )?;
            let _ = optional_int_in_range(
                &val,
                self.name(),
                "foreshadowingStaleChapters",
                1,
                MAX_CHAPTER_NUM,
            )?;
            let _ =
                optional_int_in_range(&val, self.name(), "checkLatestSnapshotsCount", 0, 1_000)?;
            ctx.bridge_query(StateQuery::new("audit-ledger-hygiene").with_params(val))
                .await
        })
    }
}

// ── 7. snapshot.validate (Read, Issue #156.1) ───────────────────────────────

pub struct SnapshotValidateTool;

impl McpTool for SnapshotValidateTool {
    fn name(&self) -> &'static str {
        "snapshot.validate"
    }

    fn description(&self) -> &'static str {
        "Zero-LLM read-only ChapterSnapshot sanity validator: inspects a staged, committed, or inline snapshot JSON for hollow payloads, death-word contamination on living characters, and unregistered entities."
    }

    fn input_schema(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "chapterNumber": { "type": "integer", "minimum": 1, "maximum": MAX_CHAPTER_NUM, "description": "Optional chapter number to load from staged/committed snapshots or validate against" },
                "source": { "type": "string", "enum": SNAPSHOT_VALIDATE_SOURCE_ENUM, "description": "Snapshot lookup source when `snapshot` is omitted (staged [default] | committed)" },
                "snapshot": { "type": "object", "description": "Optional inline ChapterSnapshot JSON object to validate directly" },
                "strictHollowCheck": { "type": "boolean", "description": "Fail on empty/hollow snapshot fields (default false)" },
                "strictUnregisteredEntities": { "type": "boolean", "description": "Flag unregistered entities referenced in snapshot deltas (default true)" },
                "allowUnverifiedDeaths": { "type": "boolean", "description": "Allow death wording on known living characters without blocking (default false)" },
                "knownLivingCharacters": {
                    "type": "array",
                    "maxItems": MAX_SNAPSHOT_VALIDATE_STRING_LIST,
                    "items": { "type": "string", "minLength": 1, "maxLength": 128 },
                    "description": "Optional override list of known living character names"
                },
                "registeredEntities": {
                    "type": "array",
                    "maxItems": MAX_SNAPSHOT_VALIDATE_STRING_LIST,
                    "items": { "type": "string", "minLength": 1, "maxLength": 128 },
                    "description": "Optional override list of registered canonical entity names"
                }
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
                    "source",
                    "snapshot",
                    "strictHollowCheck",
                    "strictUnregisteredEntities",
                    "allowUnverifiedDeaths",
                    "knownLivingCharacters",
                    "registeredEntities",
                ],
                &[],
            )?;
            let val = Value::Object(normalized.clone());
            let _ = optional_int_in_range(&val, self.name(), "chapterNumber", 1, MAX_CHAPTER_NUM)?;
            let _ = optional_enum_str(&val, self.name(), "source", &SNAPSHOT_VALIDATE_SOURCE_ENUM)?;
            if let Some(v) = normalized.get("snapshot") {
                if !v.is_object() {
                    return Err(ToolError::invalid_params(
                        "snapshot.validate: `snapshot` 必须是 JSON 对象",
                    ));
                }
            }
            for flag in [
                "strictHollowCheck",
                "strictUnregisteredEntities",
                "allowUnverifiedDeaths",
            ] {
                let _ = optional_bool(&val, self.name(), flag)?;
            }
            validate_optional_string_array(
                &normalized,
                self.name(),
                "knownLivingCharacters",
                MAX_SNAPSHOT_VALIDATE_STRING_LIST,
            )?;
            validate_optional_string_array(
                &normalized,
                self.name(),
                "registeredEntities",
                MAX_SNAPSHOT_VALIDATE_STRING_LIST,
            )?;
            ctx.bridge_query(StateQuery::new("snapshot-validate").with_params(val))
                .await
        })
    }
}

// ── 8. snapshot.repair_ledger_hygiene (Project, Issue #156.1) ───────────────

pub struct SnapshotRepairLedgerHygieneTool;

impl McpTool for SnapshotRepairLedgerHygieneTool {
    fn name(&self) -> &'static str {
        "snapshot.repair_ledger_hygiene"
    }

    fn description(&self) -> &'static str {
        "Zero-LLM ledger hygiene repair delegating writes strictly to each ledger's single-writer API (defaults to dryRun=true; optional pruneOrphanTaints=false)."
    }

    fn input_schema(&self) -> Value {
        with_lease_schema_properties(json!({
            "type": "object",
            "properties": {
                "dryRun": { "type": "boolean", "description": "Preview ledger hygiene repairs without mutating disk (default true)" },
                "pruneOrphanTaints": { "type": "boolean", "description": "Prune orphan taint markers when repairing (default false)" }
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
                &["dryRun", "pruneOrphanTaints"],
                &[],
            )?;
            let val = Value::Object(normalized);
            let _ = optional_bool(&val, self.name(), "dryRun")?;
            let _ = optional_bool(&val, self.name(), "pruneOrphanTaints")?;
            ctx.bridge_query(StateQuery::new("snapshot-repair-ledger-hygiene").with_params(val))
                .await
        })
    }
}

/// 注册 5 项 Phase 4 运维与 Canon 仲裁工具（Issue #117，测试辅助）。
#[cfg(test)]
pub(super) fn register_moat_phase4_ops_tools(r: &mut ToolRegistry) {
    r.register(Arc::new(CanonDetectContradictionsTool));
    r.register(Arc::new(CanonAutoSupersedePlanTool));
    r.register(Arc::new(OpsAcquireLeaseTool));
    r.register(Arc::new(OpsReleaseLeaseTool));
    r.register(Arc::new(OpsPipelineTelemetryTool));
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::mcp_server::protocol::INVALID_PARAMS;

    #[test]
    fn moat_phase4_ops_tools_register_with_expected_scopes() {
        let mut r = ToolRegistry::new();
        register_moat_phase4_ops_tools(&mut r);
        assert_eq!(r.len(), 5);
        assert_eq!(
            r.required_scope("canon.detect_contradictions"),
            Some(SessionScope::Read)
        );
        assert_eq!(
            r.required_scope("canon.auto_supersede_plan"),
            Some(SessionScope::Full)
        );
        assert_eq!(
            r.required_scope("ops.acquire_lease"),
            Some(SessionScope::Project)
        );
        assert_eq!(
            r.required_scope("ops.release_lease"),
            Some(SessionScope::Project)
        );
        assert_eq!(
            r.required_scope("ops.pipeline_telemetry"),
            Some(SessionScope::Read)
        );
    }

    #[tokio::test]
    async fn moat_phase4_ops_tools_reject_invalid_params() {
        let ctx = ToolContext::for_test();
        let cases: Vec<(&dyn McpTool, Value)> = vec![
            (&CanonDetectContradictionsTool, json!({ "chapter": 0 })),
            (
                &CanonDetectContradictionsTool,
                json!({ "numericJumpRatio": 1.0 }),
            ),
            (
                &CanonAutoSupersedePlanTool,
                json!({ "minAutoConfidence": 1.5 }),
            ),
            (
                &OpsAcquireLeaseTool,
                json!({ "resource": "../bad", "holder": "w1" }),
            ),
            (
                &OpsAcquireLeaseTool,
                json!({ "resource": "chapter:1", "holder": "w1", "ttlMs": 100 }),
            ),
            (&OpsReleaseLeaseTool, json!({ "resource": "chapter:1" })),
            (
                &OpsRenewLeaseTool,
                json!({ "resource": "../bad", "holder": "w1" }),
            ),
            (
                &OpsRenewLeaseTool,
                json!({ "resource": "chapter:1", "holder": "w1", "ttlMs": 100 }),
            ),
            (&OpsRenewLeaseTool, json!({ "resource": "chapter:1" })),
            (&OpsListLeasesTool, json!({ "resource": "../bad" })),
            (&OpsListLeasesTool, json!({ "holder": "" })),
            (
                &OpsPipelineTelemetryTool,
                json!({ "fromChapter": 10, "toChapter": 5 }),
            ),
            (&OpsPipelineTelemetryTool, json!({ "recentLimit": 101 })),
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

        // Issue #151: CanonAutoSupersedePreviewTool is strictly Read-only and rejects dryRun=false
        assert_eq!(
            CanonAutoSupersedePreviewTool.required_scope(),
            SessionScope::Read
        );
        let err_preview = CanonAutoSupersedePreviewTool
            .call(&ctx, &json!({ "dryRun": false }))
            .await
            .unwrap_err();
        assert_eq!(err_preview.code, INVALID_PARAMS);

        // Issue #148: SnapshotBackfillLegacyFactsTool validates defaultIndexMode against PromotionIndexMode
        assert_eq!(
            SnapshotBackfillLegacyFactsTool.required_scope(),
            SessionScope::Project
        );
        for bad_mode in ["invalid_mode", "hybrid"] {
            let err_backfill = SnapshotBackfillLegacyFactsTool
                .call(&ctx, &json!({ "defaultIndexMode": bad_mode }))
                .await
                .unwrap_err();
            assert_eq!(err_backfill.code, INVALID_PARAMS);
        }

        // Issue #156.1: AuditLedgerHygieneTool (Read), SnapshotValidateTool (Read), SnapshotRepairLedgerHygieneTool (Project)
        assert_eq!(AuditLedgerHygieneTool.required_scope(), SessionScope::Read);
        assert_eq!(SnapshotValidateTool.required_scope(), SessionScope::Read);
        assert_eq!(
            SnapshotRepairLedgerHygieneTool.required_scope(),
            SessionScope::Project
        );
        for (tool, bad) in [
            (
                &AuditLedgerHygieneTool as &dyn McpTool,
                json!({ "resourceStaleGapChapters": 0 }),
            ),
            (
                &AuditLedgerHygieneTool as &dyn McpTool,
                json!({ "checkLatestSnapshotsCount": -1 }),
            ),
            (
                &SnapshotValidateTool as &dyn McpTool,
                json!({ "source": "invalid" }),
            ),
            (
                &SnapshotValidateTool as &dyn McpTool,
                json!({ "snapshot": "not-an-object" }),
            ),
            (
                &SnapshotValidateTool as &dyn McpTool,
                json!({ "knownLivingCharacters": [123] }),
            ),
            (
                &SnapshotRepairLedgerHygieneTool as &dyn McpTool,
                json!({ "dryRun": "yes" }),
            ),
            (
                &SnapshotRepairLedgerHygieneTool as &dyn McpTool,
                json!({ "pruneOrphanTaints": 1 }),
            ),
        ] {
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
