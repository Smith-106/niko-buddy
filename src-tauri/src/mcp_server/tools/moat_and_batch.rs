// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

//! Phase 2 长篇护城河与外部多 Agent 原子批处理 MCP 工具（Issues #101 / #102 / #103，共 8 项）：
//! 1. `rules.upsert_invariants`（Project，对 Reviewer 隐藏）
//! 2. `gate.check_secrecy_locks`（Read，全 4 档 Profile 放行）
//! 3. `review.macro_fatigue_scan`（Read，全 4 档 Profile 放行）
//! 4. `planning.upsert_pacing_blueprint`（Project，对 Reviewer 隐藏）
//! 5. `audit.pacing_cadence`（Read，全 4 档 Profile 放行）
//! 6. `chapter.commit_bundle`（Full，仅 FullLegacy / WriterSub，对 Reviewer 与 Architect 隐藏）
//! 7. `batch.prepare_volume_pack`（Read，全 4 档 Profile 放行）
//! 8. `review.compare_revisions`（Read，全 4 档 Profile 放行）

#[cfg(test)]
use std::sync::Arc;

use serde_json::{json, Value};

#[cfg(test)]
use crate::mcp_server::registry::ToolRegistry;
use crate::mcp_server::registry::{McpTool, ToolError};
use crate::mcp_server::session::SessionScope;
use crate::mcp_server::state_bridge::{StateQuery, BATCH_COMMIT_TIMEOUT};

use super::formal_commit::{run_audited_formal_commit_bridge, AuditedBridgeSpec};
use super::shared::*;

const MAX_JSON_PAYLOAD_BYTES: usize = 256 * 1024;
const MAX_CHAPTER_NUM: u64 = 100_000;
const MAX_VOLUME_NUM: u64 = 10_000;
const MAX_ARRAY_ITEMS: usize = 200;

fn validate_json_object_size(val: &Value, tool: &str, field: &str) -> Result<(), ToolError> {
    if !val.is_object() {
        return Err(ToolError::invalid_params(format!(
            "{tool}: `{field}` 必须是 JSON object"
        )));
    }
    if serde_json::to_string(val).unwrap_or_default().len() > MAX_JSON_PAYLOAD_BYTES {
        return Err(ToolError::invalid_params(format!(
            "{tool}: `{field}` 体积不能超过 256 KiB"
        )));
    }
    Ok(())
}

fn validate_object_array(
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

// ── 1. rules.upsert_invariants (Project) ────────────────────────────────────

pub struct RulesUpsertInvariantsTool;

impl McpTool for RulesUpsertInvariantsTool {
    fn name(&self) -> &'static str {
        "rules.upsert_invariants"
    }

    fn description(&self) -> &'static str {
        "Zero-LLM upsert/merge of declarative numeric invariants (.novel/invariants.json) and dramatic-irony secrecy locks (.novel/secrecy-locks.json) enforced deterministically during mechanical gates. Requires Project scope (hidden from Reviewer)."
    }

    fn input_schema(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "invariants": { "type": "object", "description": "Declarative numeric conservation/bounds/cooldown/forbidden-term invariants object" },
                "secrecyLocks": {
                    "type": "array",
                    "maxItems": MAX_ARRAY_ITEMS,
                    "items": { "type": "object" },
                    "description": "List of secrecy lock rules ({ secretId, holders, forbiddenWitnesses, triggerLexemes, unlockCondition })"
                },
                "merge": { "type": "boolean", "description": "Merge with existing invariants/locks instead of replacing (default true)" }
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
                &["invariants", "secrecyLocks", "merge"],
                &[],
            )?;
            if normalized.get("invariants").is_none() && normalized.get("secrecyLocks").is_none() {
                return Err(ToolError::invalid_params(
                    "rules.upsert_invariants: 至少须提供 `invariants` 或 `secrecyLocks` 之一",
                ));
            }
            if let Some(inv) = normalized.get("invariants") {
                validate_json_object_size(inv, self.name(), "invariants")?;
            }
            validate_object_array(&normalized, self.name(), "secrecyLocks", MAX_ARRAY_ITEMS)?;
            let _ = optional_bool(&Value::Object(normalized.clone()), self.name(), "merge")?;
            ctx.bridge_query(
                StateQuery::new("rules_upsert_invariants").with_params(Value::Object(normalized)),
            )
            .await
        })
    }
}

// ── 2. gate.check_secrecy_locks (Read) ──────────────────────────────────────

pub struct GateCheckSecrecyLocksTool;

impl McpTool for GateCheckSecrecyLocksTool {
    fn name(&self) -> &'static str {
        "gate.check_secrecy_locks"
    }

    fn description(&self) -> &'static str {
        "Zero-LLM read-only dramatic irony & secrecy lock scanner: checks draft, formal chapter, or raw prose against .novel/secrecy-locks.json (or inline locks) for forbidden witness/trigger co-occurrences."
    }

    fn input_schema(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "chapterNumber": { "type": "integer", "minimum": 1, "maximum": MAX_CHAPTER_NUM, "description": "Optional formal chapter number to scan" },
                "draftId": { "type": "string", "minLength": 1, "maxLength": 128, "pattern": "^[a-zA-Z0-9_-]{1,128}$", "description": "Optional pending draft ID to scan" },
                "text": { "type": "string", "minLength": 1, "maxLength": MECHANICAL_GATE_MAX_TEXT_CHARS, "description": "Optional raw prose text to scan" },
                "locks": {
                    "type": "array",
                    "maxItems": MAX_ARRAY_ITEMS,
                    "items": { "type": "object" },
                    "description": "Optional inline secrecy lock overrides"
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
                &["chapterNumber", "draftId", "text", "locks"],
                &[],
            )?;
            let val = Value::Object(normalized.clone());
            let _ = optional_int_in_range(&val, self.name(), "chapterNumber", 1, MAX_CHAPTER_NUM)?;
            if let Some(v) = normalized.get("draftId") {
                let s = v.as_str().ok_or_else(|| {
                    ToolError::invalid_params("gate.check_secrecy_locks: `draftId` 必须是字符串")
                })?;
                validate_draft_id(s, self.name())?;
            }
            if let Some(v) = normalized.get("text") {
                let s = v.as_str().ok_or_else(|| {
                    ToolError::invalid_params("gate.check_secrecy_locks: `text` 必须是字符串")
                })?;
                validate_multiline_no_nul(
                    s,
                    self.name(),
                    "text",
                    1,
                    MECHANICAL_GATE_MAX_TEXT_CHARS,
                )?;
            }
            validate_object_array(&normalized, self.name(), "locks", MAX_ARRAY_ITEMS)?;
            ctx.bridge_query(StateQuery::new("gate_check_secrecy_locks").with_params(val))
                .await
        })
    }
}

// ── 3. review.macro_fatigue_scan (Read) ─────────────────────────────────────

pub struct ReviewMacroFatigueScanTool;

impl McpTool for ReviewMacroFatigueScanTool {
    fn name(&self) -> &'static str {
        "review.macro_fatigue_scan"
    }

    fn description(&self) -> &'static str {
        "Zero-LLM read-only macro repetition & cliché fatigue radar: scans a sliding window of finalized chapters for overused imagery, n-gram spikes, repeated hook archetypes, and outputs cooldown recommendations."
    }

    fn input_schema(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "chapterNumber": { "type": "integer", "minimum": 1, "maximum": MAX_CHAPTER_NUM, "description": "Optional anchor chapter number (defaults to latest finalized chapter)" },
                "windowChapters": { "type": "integer", "minimum": 2, "maximum": 100, "description": "Sliding window length in chapters (2..=100, default 15)" }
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
                &["chapterNumber", "windowChapters"],
                &[],
            )?);
            let _ = optional_int_in_range(
                &normalized,
                self.name(),
                "chapterNumber",
                1,
                MAX_CHAPTER_NUM,
            )?;
            let _ = optional_int_in_range(&normalized, self.name(), "windowChapters", 2, 100)?;
            ctx.bridge_query(StateQuery::new("review_macro_fatigue_scan").with_params(normalized))
                .await
        })
    }
}

// ── 4. planning.upsert_pacing_blueprint (Project) ───────────────────────────

pub struct PlanningUpsertPacingBlueprintTool;

impl McpTool for PlanningUpsertPacingBlueprintTool {
    fn name(&self) -> &'static str {
        "planning.upsert_pacing_blueprint"
    }

    fn description(&self) -> &'static str {
        "Zero-LLM upsert/merge of macro pacing blueprint (volume/arc chapter budgets, climax/payoff cadence quotas, and word-count corridor) for fuse checks. Requires Project scope (hidden from Reviewer)."
    }

    fn input_schema(&self) -> Value {
        json!({
            "type": "object",
            "required": ["blueprint"],
            "properties": {
                "blueprint": { "type": "object", "description": "Structured macro pacing blueprint object" },
                "merge": { "type": "boolean", "description": "Merge into existing blueprint instead of replacing (default true)" }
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
                &["blueprint", "merge"],
                &["blueprint"],
            )?;
            let blueprint = normalized.get("blueprint").ok_or_else(|| {
                ToolError::invalid_params("planning.upsert_pacing_blueprint: 缺少 `blueprint`")
            })?;
            validate_json_object_size(blueprint, self.name(), "blueprint")?;
            let _ = optional_bool(&Value::Object(normalized.clone()), self.name(), "merge")?;
            ctx.bridge_query(
                StateQuery::new("planning_upsert_pacing_blueprint")
                    .with_params(Value::Object(normalized)),
            )
            .await
        })
    }
}

// ── 5. audit.pacing_cadence (Read) ──────────────────────────────────────────

pub struct AuditPacingCadenceTool;

impl McpTool for AuditPacingCadenceTool {
    fn name(&self) -> &'static str {
        "audit.pacing_cadence"
    }

    fn description(&self) -> &'static str {
        "Zero-LLM read-only macro pacing & cadence fuse auditor: evaluates volume/arc chapter budgets, consecutive suppression stretches, progression deltas, and next-volume pre-trigger signals."
    }

    fn input_schema(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "chapterNumber": { "type": "integer", "minimum": 1, "maximum": MAX_CHAPTER_NUM, "description": "Optional anchor chapter number" },
                "volumeNumber": { "type": "integer", "minimum": 1, "maximum": MAX_VOLUME_NUM, "description": "Optional target volume number to audit" }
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
                &["chapterNumber", "volumeNumber"],
                &[],
            )?);
            let _ = optional_int_in_range(
                &normalized,
                self.name(),
                "chapterNumber",
                1,
                MAX_CHAPTER_NUM,
            )?;
            let _ =
                optional_int_in_range(&normalized, self.name(), "volumeNumber", 1, MAX_VOLUME_NUM)?;
            ctx.bridge_query(StateQuery::new("audit_pacing_cadence").with_params(normalized))
                .await
        })
    }
}

// ── 6. chapter.commit_bundle (Full) ─────────────────────────────────────────

pub struct ChapterCommitBundleTool;

impl McpTool for ChapterCommitBundleTool {
    fn name(&self) -> &'static str {
        "chapter.commit_bundle"
    }

    fn description(&self) -> &'static str {
        "Atomic single-roundtrip chapter finalization bundle: promotes draft + commits snapshot + applies characterState/foreshadowing/subplot/compass updates with dryRun preview and rollback safety. Requires Full scope (hidden from Reviewer and Architect)."
    }

    fn input_schema(&self) -> Value {
        json!({
            "type": "object",
            "required": ["chapterNumber"],
            "properties": {
                "chapterNumber": { "type": "integer", "minimum": 1, "maximum": MAX_CHAPTER_NUM, "description": "1-based chapter number to finalize" },
                "draftId": { "type": "string", "minLength": 1, "maxLength": 128, "pattern": "^[a-zA-Z0-9_-]{1,128}$", "description": "Optional pending draft ID to accept" },
                "dryRun": { "type": "boolean", "description": "Validate and preview bundle changes without writing formal files (default false)" },
                "archiveStaleDrafts": { "type": "boolean", "description": "Archive older superseded drafts for this chapter (default false)" },
                "commitSnapshot": { "type": "boolean", "description": "Commit staged or inline ChapterSnapshot in the same bundle (default true)" },
                "snapshot": { "type": "object", "description": "Optional inline ChapterSnapshot JSON" },
                "expectedSha256": { "type": "string", "minLength": 64, "maxLength": 64, "pattern": "^[0-9a-fA-F]{64}$", "description": "Optional 64-char SHA-256 matching target draft content" },
                "characterStateUpdates": { "type": "array", "maxItems": 100, "items": { "type": "object" }, "description": "Optional character state ledger updates" },
                "foreshadowingUpdates": { "type": "array", "maxItems": 100, "items": { "type": "object" }, "description": "Optional foreshadowing updates" },
                "subplotUpdates": { "type": "array", "maxItems": 100, "items": { "type": "object" }, "description": "Optional subplot updates" },
                "compassUpdate": { "type": "object", "description": "Optional story compass update object" },
                "leaseHolder": { "type": "string", "minLength": 1, "maxLength": 128, "description": "Optional resource lease holder ID for multi-agent chapter lock verification" },
                "leaseEtag": { "type": "string", "minLength": 1, "maxLength": 128, "description": "Optional resource lease ETag returned by ops.lease (acquire)" },
                "remasterMode": { "type": "boolean", "description": "Optional flag enabling remaster campaign commit bundle rules (default false)" },
                "campaignId": { "type": "string", "minLength": 1, "maxLength": 128, "description": "Optional remaster campaign ID associated with this commit bundle" }
            },
            "additionalProperties": false
        })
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
            let mut normalized = normalize_strict_object_args(
                args,
                self.name(),
                &[
                    "chapterNumber",
                    "draftId",
                    "dryRun",
                    "archiveStaleDrafts",
                    "commitSnapshot",
                    "snapshot",
                    "expectedSha256",
                    "characterStateUpdates",
                    "foreshadowingUpdates",
                    "subplotUpdates",
                    "compassUpdate",
                    "leaseHolder",
                    "leaseEtag",
                    "remasterMode",
                    "campaignId",
                ],
                &["chapterNumber"],
            )?;
            let ch = optional_int_in_range(
                &Value::Object(normalized.clone()),
                self.name(),
                "chapterNumber",
                1,
                MAX_CHAPTER_NUM,
            )?
            .ok_or_else(|| {
                ToolError::invalid_params("chapter.commit_bundle: 缺少 `chapterNumber`")
            })?;
            if let Some(v) = normalized.get("draftId") {
                let s = v.as_str().ok_or_else(|| {
                    ToolError::invalid_params("chapter.commit_bundle: `draftId` 必须是字符串")
                })?;
                validate_draft_id(s, self.name())?;
            }
            if let Some(v) = normalized.get("expectedSha256") {
                let raw = v.as_str().ok_or_else(|| {
                    ToolError::invalid_params(
                        "chapter.commit_bundle: `expectedSha256` 必须是字符串",
                    )
                })?;
                let sha = validate_sha256_hex(raw, self.name(), "expectedSha256")?;
                normalized.insert("expectedSha256".into(), json!(sha));
            }
            for field in ["leaseHolder", "leaseEtag"] {
                if let Some(v) = normalized.get(field) {
                    let raw = v.as_str().ok_or_else(|| {
                        ToolError::invalid_params(format!(
                            "chapter.commit_bundle: `{field}` 必须是字符串"
                        ))
                    })?;
                    let cleaned = validate_multiline_no_nul(raw, self.name(), field, 1, 128)?;
                    normalized.insert(field.into(), json!(cleaned));
                }
            }
            let dry_run = optional_bool(&Value::Object(normalized.clone()), self.name(), "dryRun")?
                .unwrap_or(false);
            for flag in ["archiveStaleDrafts", "commitSnapshot", "remasterMode"] {
                let _ = optional_bool(&Value::Object(normalized.clone()), self.name(), flag)?;
            }
            if let Some(v) = normalized.get("campaignId") {
                let raw = v.as_str().ok_or_else(|| {
                    ToolError::invalid_params("chapter.commit_bundle: `campaignId` 必须是字符串")
                })?;
                let cid = validate_single_line_str(raw, self.name(), "campaignId", 1, 128)?;
                normalized.insert("campaignId".into(), json!(cid));
            }
            if let Some(snap) = normalized.get("snapshot") {
                validate_json_object_size(snap, self.name(), "snapshot")?;
            }
            if let Some(compass) = normalized.get("compassUpdate") {
                validate_json_object_size(compass, self.name(), "compassUpdate")?;
            }
            for arr_field in [
                "characterStateUpdates",
                "foreshadowingUpdates",
                "subplotUpdates",
            ] {
                validate_object_array(&normalized, self.name(), arr_field, 100)?;
            }

            if dry_run {
                ctx.bridge_query(
                    StateQuery::new("chapter_commit_bundle")
                        .with_params(Value::Object(normalized))
                        .with_timeout(BATCH_COMMIT_TIMEOUT),
                )
                .await
            } else {
                run_audited_formal_commit_bridge(
                    ctx,
                    AuditedBridgeSpec {
                        tool: "chapter.commit_bundle",
                        op: "chapter_commit_bundle",
                        intent_kind: "commit_bundle_intent",
                        intent_before: "pending",
                        commit_kind: "commit_bundle_commit",
                        failed_kind: "commit_bundle_failed",
                        target_label: format!("chapter.commit_bundle:ch-{ch}"),
                        timeout: BATCH_COMMIT_TIMEOUT,
                    },
                    normalized,
                )
                .await
            }
        })
    }
}

// ── 7. batch.prepare_volume_pack (Read) ─────────────────────────────────────

pub struct BatchPrepareVolumePackTool;

impl McpTool for BatchPrepareVolumePackTool {
    fn name(&self) -> &'static str {
        "batch.prepare_volume_pack"
    }

    fn description(&self) -> &'static str {
        "Zero-LLM read-only volume transition pack: aggregates volume outline, unresolved causality/foreshadowing, cast callback candidates, and economy/power baselines in a single roundtrip."
    }

    fn input_schema(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "volumeNumber": { "type": "integer", "minimum": 1, "maximum": MAX_VOLUME_NUM, "description": "Optional target volume number" },
                "chapterNumber": { "type": "integer", "minimum": 1, "maximum": MAX_CHAPTER_NUM, "description": "Optional current chapter number anchor" }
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
                &["volumeNumber", "chapterNumber"],
                &[],
            )?);
            let _ =
                optional_int_in_range(&normalized, self.name(), "volumeNumber", 1, MAX_VOLUME_NUM)?;
            let _ = optional_int_in_range(
                &normalized,
                self.name(),
                "chapterNumber",
                1,
                MAX_CHAPTER_NUM,
            )?;
            ctx.bridge_query(StateQuery::new("batch_prepare_volume_pack").with_params(normalized))
                .await
        })
    }
}

// ── 8. review.compare_revisions (Read) ──────────────────────────────────────

pub struct ReviewCompareRevisionsTool;

impl McpTool for ReviewCompareRevisionsTool {
    fn name(&self) -> &'static str {
        "review.compare_revisions"
    }

    fn description(&self) -> &'static str {
        "Zero-LLM read-only side-by-side revision comparator: compares two draft revisions (draftA vs draftB) for a chapter across mechanical gates, L9 structural signals, and diff metrics."
    }

    fn input_schema(&self) -> Value {
        json!({
            "type": "object",
            "required": ["chapterNumber", "draftA", "draftB"],
            "properties": {
                "chapterNumber": { "type": "integer", "minimum": 1, "maximum": MAX_CHAPTER_NUM, "description": "1-based chapter number" },
                "draftA": { "type": "string", "minLength": 1, "maxLength": 128, "description": "Baseline draft revision ID" },
                "draftB": { "type": "string", "minLength": 1, "maxLength": 128, "description": "Candidate draft revision ID" }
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
                &["chapterNumber", "draftA", "draftB"],
                &["chapterNumber", "draftA", "draftB"],
            )?);
            let _ = optional_int_in_range(
                &normalized,
                self.name(),
                "chapterNumber",
                1,
                MAX_CHAPTER_NUM,
            )?
            .ok_or_else(|| {
                ToolError::invalid_params("review.compare_revisions: 缺少 `chapterNumber`")
            })?;
            for field in ["draftA", "draftB"] {
                let raw = normalized
                    .get(field)
                    .and_then(Value::as_str)
                    .ok_or_else(|| {
                        ToolError::invalid_params(format!(
                            "review.compare_revisions: `{field}` 必须是字符串"
                        ))
                    })?;
                validate_single_line_str(raw, self.name(), field, 1, 128)?;
                if raw.contains("..") || raw.contains(['/', '\\']) {
                    return Err(ToolError::invalid_params(format!(
                        "review.compare_revisions: `{field}` 禁止包含路径分隔符或 `..`"
                    )));
                }
            }
            ctx.bridge_query(StateQuery::new("review_compare_revisions").with_params(normalized))
                .await
        })
    }
}

/// 注册 8 项 Phase 2 长篇护城河与批处理原语工具（单测辅助）。
#[cfg(test)]
pub(super) fn register_moat_and_batch_tools(r: &mut ToolRegistry) {
    r.register(Arc::new(RulesUpsertInvariantsTool));
    r.register(Arc::new(GateCheckSecrecyLocksTool));
    r.register(Arc::new(ReviewMacroFatigueScanTool));
    r.register(Arc::new(PlanningUpsertPacingBlueprintTool));
    r.register(Arc::new(AuditPacingCadenceTool));
    r.register(Arc::new(ChapterCommitBundleTool));
    r.register(Arc::new(BatchPrepareVolumePackTool));
    r.register(Arc::new(ReviewCompareRevisionsTool));
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::mcp_server::protocol::INVALID_PARAMS;
    use crate::mcp_server::session::ToolProfile;

    #[test]
    fn moat_and_batch_tools_have_strict_schemas_and_expected_scopes() {
        let mut r = ToolRegistry::new();
        register_moat_and_batch_tools(&mut r);
        assert_eq!(r.len(), 8);
        assert_eq!(
            r.privileged_tools(),
            vec![
                "rules.upsert_invariants",
                "planning.upsert_pacing_blueprint",
                "chapter.commit_bundle",
            ]
        );
        assert_eq!(
            r.required_scope("rules.upsert_invariants"),
            Some(SessionScope::Project)
        );
        assert_eq!(
            r.required_scope("planning.upsert_pacing_blueprint"),
            Some(SessionScope::Project)
        );
        assert_eq!(
            r.required_scope("chapter.commit_bundle"),
            Some(SessionScope::Full)
        );
        let full_reg = crate::mcp_server::tools::build_registry();
        for read_tool in [
            "gate.check",
            "review.analyze",
            "audit.read",
            "workflow.prepare_chapter_bundle",
        ] {
            assert_eq!(full_reg.required_scope(read_tool), Some(SessionScope::Read));
            for prof in ToolProfile::ALL {
                assert!(prof.allows(read_tool), "{prof:?} must allow {read_tool}");
            }
        }
        assert!(ToolProfile::FullLegacy.allows("chapter.commit_bundle"));
        assert!(ToolProfile::WriterSub.allows("chapter.commit_bundle"));
        assert!(!ToolProfile::Reviewer.allows("chapter.commit_bundle"));
        assert!(!ToolProfile::Architect.allows("chapter.commit_bundle"));
    }

    #[tokio::test]
    async fn moat_and_batch_tools_fail_closed_on_invalid_params() {
        let ctx = ToolContext::for_test();
        let cases: Vec<(&dyn McpTool, Value)> = vec![
            (&RulesUpsertInvariantsTool, json!({})),
            (&RulesUpsertInvariantsTool, json!({ "invariants": "bad" })),
            (&GateCheckSecrecyLocksTool, json!({ "chapterNumber": 0 })),
            (&ReviewMacroFatigueScanTool, json!({ "windowChapters": 1 })),
            (
                &ReviewMacroFatigueScanTool,
                json!({ "windowChapters": 101 }),
            ),
            (&PlanningUpsertPacingBlueprintTool, json!({})),
            (
                &PlanningUpsertPacingBlueprintTool,
                json!({ "blueprint": [] }),
            ),
            (&AuditPacingCadenceTool, json!({ "volumeNumber": 0 })),
            (&ChapterCommitBundleTool, json!({})),
            (&ChapterCommitBundleTool, json!({ "chapterNumber": 0 })),
            (
                &ChapterCommitBundleTool,
                json!({ "chapterNumber": 1, "expectedSha256": "short" }),
            ),
            (&BatchPrepareVolumePackTool, json!({ "chapterNumber": 0 })),
            (&ReviewCompareRevisionsTool, json!({ "chapterNumber": 1 })),
            (
                &ReviewCompareRevisionsTool,
                json!({ "chapterNumber": 1, "draftA": "", "draftB": "b" }),
            ),
            (
                &ReviewCompareRevisionsTool,
                json!({ "chapterNumber": 1, "draftA": "../a", "draftB": "b" }),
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

    #[tokio::test]
    async fn chapter_commit_bundle_uses_batch_timeout_and_dual_phase_audit() {
        use crate::mcp_server::state_bridge::{BridgeOutcome, StateBridgeState};
        use std::path::PathBuf;
        use std::time::Duration;

        // 1) StateQuery effective_timeout must be BATCH_COMMIT_TIMEOUT (180s)
        assert_eq!(BATCH_COMMIT_TIMEOUT, Duration::from_secs(180));
        assert_eq!(
            StateQuery::new("chapter_commit_bundle").effective_timeout(),
            BATCH_COMMIT_TIMEOUT
        );

        struct TempAuditDir(PathBuf);
        impl Drop for TempAuditDir {
            fn drop(&mut self) {
                let _ = std::fs::remove_dir_all(&self.0);
            }
        }
        let dir = std::env::temp_dir().join(format!(
            "nb-commit-bundle-audit-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(&dir).expect("mkdir");
        let _guard = TempAuditDir(dir.clone());
        let proj = dir.to_string_lossy().to_string();

        let mk_ctx = |project_path: String, ok_mode: bool| {
            let bridge = StateBridgeState::new();
            let bridge_clone = bridge.clone();
            let mut ctx = ToolContext::for_test();
            ctx.bridge = bridge;
            ctx.emit_event = Some(Arc::new(move |_event, payload| {
                let id = payload["id"].as_str().expect("id").to_string();
                let op = payload["op"].as_str().unwrap_or("");
                let outcome = if op == "project" {
                    BridgeOutcome {
                        ok: true,
                        value: Some(json!({ "projectPath": project_path })),
                        error: None,
                    }
                } else if ok_mode {
                    BridgeOutcome {
                        ok: true,
                        value: Some(json!({ "committed": true, "op": op })),
                        error: None,
                    }
                } else {
                    BridgeOutcome {
                        ok: false,
                        value: None,
                        error: Some("simulated bundle failure".to_string()),
                    }
                };
                assert!(bridge_clone.resolve(&id, outcome));
                Ok(())
            }));
            ctx
        };

        // 2) dryRun: true must NOT write audit entries
        let ctx_dry = mk_ctx(proj.clone(), true);
        let dry_res = ChapterCommitBundleTool
            .call(&ctx_dry, &json!({ "chapterNumber": 5, "dryRun": true }))
            .await
            .expect("dryRun ok");
        assert_eq!(dry_res["committed"], json!(true));
        let audit_path = dir
            .join(".novel")
            .join("audit")
            .join("external-writes.jsonl");
        assert!(!audit_path.exists(), "dryRun must not create audit file");

        // 3) Success writes BOTH commit_bundle_intent and commit_bundle_commit
        let ctx_ok = mk_ctx(proj.clone(), true);
        let ok_res = ChapterCommitBundleTool
            .call(&ctx_ok, &json!({ "chapterNumber": 6 }))
            .await
            .expect("commit ok");
        assert_eq!(ok_res["committed"], json!(true));

        // 4) Failure writes BOTH commit_bundle_intent and commit_bundle_failed
        let ctx_err = mk_ctx(proj, false);
        let err = ChapterCommitBundleTool
            .call(&ctx_err, &json!({ "chapterNumber": 7 }))
            .await
            .expect_err("commit err");
        assert!(err.message.contains("simulated bundle failure"));

        let audit_text = std::fs::read_to_string(&audit_path).expect("audit written");
        assert!(audit_text.contains("\"tool\":\"chapter.commit_bundle\""));
        assert!(audit_text.contains("\"kind\":\"commit_bundle_intent\""));
        assert!(audit_text.contains("\"kind\":\"commit_bundle_commit\""));
        assert!(audit_text.contains("\"kind\":\"commit_bundle_failed\""));
        assert!(audit_text.contains("\"path\":\"chapter.commit_bundle:ch-6\""));
        assert!(audit_text.contains("\"path\":\"chapter.commit_bundle:ch-7\""));
    }
}
