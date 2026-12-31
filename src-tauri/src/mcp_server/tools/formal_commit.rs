// Copyright (c) 2026 Niko Buddy Contributors. MIT License.
// SPDX-License-Identifier: MIT

//! MCP `SessionScope::Full` 正式提交工具（`draft.accept`、`snapshot.commit`）与规划实体写口（`entity.upsert`）。
//!
//! 安全不变量：
//! - `draft.accept` 与 `snapshot.commit` 均强制要求 `SessionScope::Full` 且对 `ToolProfile::Reviewer` 严格隐藏；
//! - 每次正式提交前均先打开 append-only 不可关闭审计日志（C-008），写前记 intent、写后记提交结果；
//! - `draft.accept` 默认要求草稿通过机械门与审校门达到 `ready`（显式 `force: true` 方可覆盖）；
//! - `entity.upsert` 归属 `SessionScope::Project`（规划期 Wiki 实体卡，不触碰正式正文与正式记忆）。

use std::path::Path;

use serde_json::{json, Value};

use crate::mcp_server::registry::{McpTool, ToolError};
use crate::mcp_server::session::SessionScope;
use crate::mcp_server::state_bridge::{StateQuery, BATCH_COMMIT_TIMEOUT, HEAVY_COMMIT_TIMEOUT};

use super::direct_write::{open_and_append_audit_line, DirectWriteAudit};
use super::shared::*;

pub(in crate::mcp_server) fn append_formal_commit_audit(
    project_path: &str,
    tool: &'static str,
    kind: &'static str,
    target_label: &str,
    before_hash: &str,
    after_hash: &str,
) -> Result<(), ToolError> {
    let project = crate::mcp_server::writes::canonical_project(Path::new(project_path))
        .map_err(ToolError::internal)?;
    let record = DirectWriteAudit {
        ts: chrono::Utc::now().to_rfc3339(),
        source: "external_agent",
        tool,
        kind,
        path: target_label,
        before_hash: before_hash.to_string(),
        after_hash: after_hash.to_string(),
        snapshot_ref: None,
    };
    open_and_append_audit_line(&project, &record, tool).map(|_| ())
}

pub(super) struct AuditedBridgeSpec {
    pub(super) tool: &'static str,
    pub(super) op: &'static str,
    pub(super) intent_kind: &'static str,
    pub(super) intent_before: &'static str,
    pub(super) commit_kind: &'static str,
    pub(super) failed_kind: &'static str,
    pub(super) target_label: String,
    pub(super) timeout: std::time::Duration,
}

pub(super) async fn run_audited_formal_commit_bridge(
    ctx: &ToolContext,
    spec: AuditedBridgeSpec,
    normalized: serde_json::Map<String, Value>,
) -> Result<Value, ToolError> {
    let project_path = ctx.project_path().await?;
    let intent_digest = crate::mcp_server::writes::sha256_hex(
        serde_json::to_string(&normalized)
            .unwrap_or_default()
            .as_bytes(),
    );
    let pp_intent = project_path.clone();
    let lbl_intent = spec.target_label.clone();
    let dig_intent = intent_digest.clone();
    let tool = spec.tool;
    let intent_kind = spec.intent_kind;
    let intent_before = spec.intent_before;
    tokio::task::spawn_blocking(move || {
        append_formal_commit_audit(
            &pp_intent,
            tool,
            intent_kind,
            &lbl_intent,
            intent_before,
            &dig_intent,
        )
    })
    .await
    .map_err(|e| ToolError::internal(format!("{tool} 审计线程异常: {e}")))??;

    let bridge_res = ctx
        .bridge_query(
            StateQuery::new(spec.op)
                .with_params(Value::Object(normalized))
                .with_timeout(spec.timeout),
        )
        .await;

    match bridge_res {
        Ok(result) => {
            let result_digest = crate::mcp_server::writes::sha256_hex(
                serde_json::to_string(&result)
                    .unwrap_or_default()
                    .as_bytes(),
            );
            // #207.4：部分事务写口（如 chapter.commit_bundle）在回滚后返回 `{ ok: false, rolledBack, error }`，
            // 审计日志必须将其记为 failed_kind 而非误记为成功提交。
            let logical_failed = result.get("ok").and_then(Value::as_bool) == Some(false);
            let (audit_kind, after_hash) = if logical_failed {
                let rolled_back = result.get("rolledBack").and_then(Value::as_bool) == Some(true);
                let prefix = if rolled_back { "rollback" } else { "fail" };
                (spec.failed_kind, format!("{prefix}:{result_digest}"))
            } else {
                (spec.commit_kind, result_digest)
            };
            let lbl = spec.target_label;
            tokio::task::spawn_blocking(move || {
                append_formal_commit_audit(
                    &project_path,
                    tool,
                    audit_kind,
                    &lbl,
                    &intent_digest,
                    &after_hash,
                )
            })
            .await
            .map_err(|e| ToolError::internal(format!("{tool} 审计线程异常: {e}")))??;
            Ok(result)
        }
        Err(err) => {
            let err_digest = crate::mcp_server::writes::sha256_hex(err.message.as_bytes());
            let failed_kind = spec.failed_kind;
            let lbl = spec.target_label;
            let _ = tokio::task::spawn_blocking(move || {
                let _ = append_formal_commit_audit(
                    &project_path,
                    tool,
                    failed_kind,
                    &lbl,
                    &intent_digest,
                    &format!("err:{err_digest}"),
                );
            })
            .await;
            Err(err)
        }
    }
}

fn validate_optional_string_list(
    obj: &serde_json::Map<String, Value>,
    tool: &str,
    field: &str,
    max_items: usize,
    max_chars: usize,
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
            ToolError::invalid_params(format!("{tool}: `{field}[{idx}]` 必须是非空字符串"))
        })?;
        let trimmed = s.trim();
        if trimmed.is_empty() || trimmed.contains('\0') || trimmed.chars().count() > max_chars {
            return Err(ToolError::invalid_params(format!(
                "{tool}: `{field}[{idx}]` 长度须在 1..={max_chars} 且不含空字节"
            )));
        }
    }
    Ok(())
}

pub(super) fn validate_relationships_arg(
    obj: &serde_json::Map<String, Value>,
    tool: &str,
) -> Result<(), ToolError> {
    let Some(raw) = obj.get("relationships") else {
        return Ok(());
    };
    let arr = raw.as_array().ok_or_else(|| {
        ToolError::invalid_params(format!("{tool}: `relationships` 必须是对象数组"))
    })?;
    if arr.len() > 64 {
        return Err(ToolError::invalid_params(format!(
            "{tool}: `relationships` 最多允许 64 条"
        )));
    }
    for (idx, item) in arr.iter().enumerate() {
        let rel = item.as_object().ok_or_else(|| {
            ToolError::invalid_params(format!("{tool}: `relationships[{idx}]` 必须是对象"))
        })?;
        for key in rel.keys() {
            if !matches!(key.as_str(), "target" | "relation" | "note") {
                return Err(ToolError::invalid_params(format!(
                    "{tool}: `relationships[{idx}]` 包含未知字段 `{key}`"
                )));
            }
        }
        let target = rel
            .get("target")
            .and_then(Value::as_str)
            .map(str::trim)
            .unwrap_or("");
        if target.is_empty() || target.contains('\0') || target.chars().count() > 80 {
            return Err(ToolError::invalid_params(format!(
                "{tool}: `relationships[{idx}].target` 须为 1..=80 字符的非空字符串"
            )));
        }
        let relation = rel
            .get("relation")
            .and_then(Value::as_str)
            .map(str::trim)
            .unwrap_or("");
        if relation.is_empty() || relation.contains('\0') || relation.chars().count() > 32 {
            return Err(ToolError::invalid_params(format!(
                "{tool}: `relationships[{idx}].relation` 须为 1..=32 字符的非空字符串"
            )));
        }
        if let Some(note_val) = rel.get("note") {
            let note = note_val.as_str().ok_or_else(|| {
                ToolError::invalid_params(format!(
                    "{tool}: `relationships[{idx}].note` 必须是字符串"
                ))
            })?;
            if note.contains('\0') || note.chars().count() > 160 {
                return Err(ToolError::invalid_params(format!(
                    "{tool}: `relationships[{idx}].note` 长度不得超过 160 且不含空字节"
                )));
            }
        }
    }
    Ok(())
}

/// `draft.accept` —— Full 权限正式转正草稿（单章 / 批量 / 全部 ready），可选自动提交同章暂存快照与归档陈旧草稿。
pub struct DraftAcceptTool;

impl McpTool for DraftAcceptTool {
    fn name(&self) -> &'static str {
        "draft.accept"
    }

    fn description(&self) -> &'static str {
        "Promote pending draft(s) into formal chapter(s) via the production acceptDraftAndIngest pipeline. Requires full scope (hidden from Reviewer). By default requires drafts to be in `ready` gate status (pass `force: true` to override). Supports single `draftId`, ordered `draftIds`, or `acceptAllReady: true`, and can automatically commit matching staged snapshots (.novel/staging/snapshots/ch-<N>.json) and archive stale drafts. Always records append-only audit."
    }

    fn input_schema(&self) -> Value {
        with_lease_schema_properties(json!({
            "type": "object",
            "properties": {
                "draftId": { "type": "string", "minLength": 1, "maxLength": 128, "pattern": "^[a-zA-Z0-9_-]{1,128}$", "description": "Single pending draft ID to accept" },
                "draftIds": {
                    "type": "array",
                    "minItems": 1,
                    "maxItems": 100,
                    "items": { "type": "string", "minLength": 1, "maxLength": 128, "pattern": "^[a-zA-Z0-9_-]{1,128}$" },
                    "description": "Batch of pending draft IDs to accept in ascending chapter order"
                },
                "acceptAllReady": { "type": "boolean", "description": "Accept all latest ready pending drafts in ascending chapter order (default false)" },
                "expectedSha256": { "type": "string", "minLength": 64, "maxLength": 64, "pattern": "^[0-9a-fA-F]{64}$", "description": "Optional 64-char SHA-256 matching single draft content" },
                "force": { "type": "boolean", "description": "Allow accepting drafts that have not reached ready gate status (default false)" },
                "commitStagedSnapshot": { "type": "boolean", "description": "Automatically commit matching .novel/staging/snapshots/ch-<N>.json after accepting each chapter (default true)" },
                "snapshot": { "type": "object", "description": "Optional inline ChapterSnapshot JSON to commit immediately after accepting a single draft" },
                "archiveStaleDrafts": { "type": "boolean", "description": "Also archive older superseded/unassessed drafts via archiveStaleChapterDrafts (default false)" },
                "createBackup": { "type": "boolean", "description": "Optional: create a project zip backup after accepting drafts (milestone chapters every 10 chapters also trigger automatic non-fatal backup)" },
                "stopOnError": { "type": "boolean", "description": "Stop batch execution on first failure (default true)" },
                "remasterMode": { "type": "boolean", "description": "Optional flag enabling remaster campaign acceptance rules (default false)" },
                "campaignId": { "type": "string", "minLength": 1, "maxLength": 128, "description": "Optional remaster campaign ID associated with this acceptance" },
                "dryRun": { "type": "boolean", "description": "Preflight validation mode without writing formal chapters or state (default false)" },
                "async": { "type": "boolean", "description": "Run acceptance as an async background job and return jobId immediately (default false)" }
            },
            "additionalProperties": false
        }))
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
            let mut normalized = normalize_strict_lease_object_args(
                args,
                "draft.accept",
                &[
                    "draftId",
                    "draftIds",
                    "acceptAllReady",
                    "expectedSha256",
                    "force",
                    "commitStagedSnapshot",
                    "snapshot",
                    "archiveStaleDrafts",
                    "createBackup",
                    "stopOnError",
                    "remasterMode",
                    "campaignId",
                    "dryRun",
                    "async",
                ],
                &[],
            )?;
            let mut has_selector = false;
            if let Some(v) = normalized.get("draftId") {
                let s = v.as_str().ok_or_else(|| {
                    ToolError::invalid_params("draft.accept: `draftId` 必须是字符串")
                })?;
                validate_draft_id(s, "draft.accept")?;
                has_selector = true;
            }
            if let Some(v) = normalized.get("draftIds") {
                let arr = v.as_array().ok_or_else(|| {
                    ToolError::invalid_params("draft.accept: `draftIds` 必须是字符串数组")
                })?;
                if arr.is_empty() || arr.len() > 100 {
                    return Err(ToolError::invalid_params(
                        "draft.accept: `draftIds` 数量须在 1..=100 之间",
                    ));
                }
                for (idx, item) in arr.iter().enumerate() {
                    let s = item.as_str().ok_or_else(|| {
                        ToolError::invalid_params(format!(
                            "draft.accept: `draftIds[{idx}]` 必须是字符串"
                        ))
                    })?;
                    validate_draft_id(s, "draft.accept")?;
                }
                has_selector = true;
            }
            let accept_all = optional_bool(
                &Value::Object(normalized.clone()),
                "draft.accept",
                "acceptAllReady",
            )?
            .unwrap_or(false);
            if accept_all {
                has_selector = true;
            }
            if !has_selector {
                return Err(ToolError::invalid_params(
                    "draft.accept: 至少须提供 `draftId`、`draftIds` 或 `acceptAllReady: true` 之一",
                ));
            }
            if let Some(v) = normalized.get("expectedSha256") {
                let raw = v.as_str().ok_or_else(|| {
                    ToolError::invalid_params("draft.accept: `expectedSha256` 必须是字符串")
                })?;
                let sha = validate_sha256_hex(raw, "draft.accept", "expectedSha256")?;
                normalized.insert("expectedSha256".into(), json!(sha));
            }
            for flag in [
                "force",
                "commitStagedSnapshot",
                "archiveStaleDrafts",
                "createBackup",
                "stopOnError",
                "remasterMode",
                "dryRun",
                "async",
            ] {
                let _ = optional_bool(&Value::Object(normalized.clone()), "draft.accept", flag)?;
            }
            if let Some(v) = normalized.get("campaignId") {
                let raw = v.as_str().ok_or_else(|| {
                    ToolError::invalid_params("draft.accept: `campaignId` 必须是字符串")
                })?;
                let cid = validate_single_line_str(raw, "draft.accept", "campaignId", 1, 128)?;
                normalized.insert("campaignId".into(), json!(cid));
            }
            if let Some(snap) = normalized.get("snapshot") {
                if !snap.is_object() {
                    return Err(ToolError::invalid_params(
                        "draft.accept: `snapshot` 必须是 JSON object",
                    ));
                }
                if serde_json::to_string(snap).unwrap_or_default().len() > 256 * 1024 {
                    return Err(ToolError::invalid_params(
                        "draft.accept: `snapshot` 体积不能超过 256 KiB",
                    ));
                }
            }

            let target_label = if accept_all {
                "draft.accept:all_ready".to_string()
            } else if let Some(id) = normalized.get("draftId").and_then(Value::as_str) {
                format!("draft.accept:{id}")
            } else {
                "draft.accept:batch".to_string()
            };
            let is_batch_accept = accept_all
                || normalized
                    .get("draftIds")
                    .and_then(Value::as_array)
                    .is_some_and(|arr| arr.len() > 1);
            let commit_timeout = if is_batch_accept {
                BATCH_COMMIT_TIMEOUT
            } else {
                HEAVY_COMMIT_TIMEOUT
            };
            run_audited_formal_commit_bridge(
                ctx,
                AuditedBridgeSpec {
                    tool: "draft.accept",
                    op: "draft-accept",
                    intent_kind: "formal_commit_intent",
                    intent_before: "pending",
                    commit_kind: "formal_commit",
                    failed_kind: "formal_commit_failed",
                    target_label,
                    timeout: commit_timeout,
                },
                normalized,
            )
            .await
        })
    }
}

/// Issue #183.4：供 `snapshot.commit` 与 `snapshot.stage_candidate` 共享的 `characterStateChanges` 条目 Schema。
pub(super) fn snapshot_character_state_changes_schema() -> Value {
    json!({
        "type": "array",
        "description": "Per-character location/status/equipment/ability/vital updates. Accepts strings (\"角色名：变更\") or structured objects.",
        "items": {
            "oneOf": [
                { "type": "string", "minLength": 1 },
                {
                    "type": "object",
                    "properties": {
                        "character": { "type": "string" },
                        "name": { "type": "string" },
                        "characterName": { "type": "string" },
                        "state": { "type": "string" },
                        "status": { "type": "string" },
                        "change": { "type": "string" },
                        "summary": { "type": "string" },
                        "description": { "type": "string" },
                        "location": { "type": "string" },
                        "detail": { "type": "string" }
                    },
                    "additionalProperties": true
                }
            ]
        }
    })
}

/// Issue #183.4：供 `snapshot.commit` 与 `snapshot.stage_candidate` 共享的 `foreshadowingChanges` 条目 Schema。
pub(super) fn snapshot_foreshadowing_changes_schema() -> Value {
    json!({
        "type": "array",
        "description": "Planted/advanced/resolved foreshadowing updates. Accepts strings (\"新增伏笔/推进伏笔/回收伏笔：名称-说明\") or structured objects.",
        "items": {
            "oneOf": [
                { "type": "string", "minLength": 1 },
                {
                    "type": "object",
                    "properties": {
                        "id": { "type": "string" },
                        "title": { "type": "string" },
                        "name": { "type": "string" },
                        "clue": { "type": "string" },
                        "foreshadowing": { "type": "string" },
                        "action": { "type": "string", "description": "plant|advance|resolve|abandon or 新增/推进/回收/废弃" },
                        "status": { "type": "string" },
                        "detail": { "type": "string" },
                        "summary": { "type": "string" },
                        "description": { "type": "string" }
                    },
                    "additionalProperties": true
                }
            ]
        }
    })
}

/// `snapshot.commit` —— Full 权限正式提交暂存或直传的 `ChapterSnapshot` 至正式记忆、Wiki `[[双链]]` 与 Rust Canon 图谱。
pub struct SnapshotCommitTool;

impl McpTool for SnapshotCommitTool {
    fn name(&self) -> &'static str {
        "snapshot.commit"
    }

    fn description(&self) -> &'static str {
        "Commit staged (.novel/staging/snapshots/ch-<N>.json) or inline ChapterSnapshot JSON into formal memory, Wiki entity/[[wikilink]] graph, and Rust Canon via commitPreparedChapterIngest. Requires full scope (hidden from Reviewer). Supports single `chapterNumber`, ordered `chapterNumbers`, or `commitAllStaged: true` to ingest all staged chapters in ascending order. Always records append-only audit."
    }

    fn input_schema(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "chapterNumber": { "type": "integer", "minimum": 1, "maximum": 100000, "description": "Single 1-based chapter number to commit" },
                "chapterNumbers": {
                    "type": "array",
                    "minItems": 1,
                    "maxItems": 200,
                    "items": { "type": "integer", "minimum": 1, "maximum": 100000 },
                    "description": "Batch of chapter numbers to commit in ascending order"
                },
                "commitAllStaged": { "type": "boolean", "description": "Commit all staged snapshots under .novel/staging/snapshots/ in ascending chapter order (default false)" },
                "snapshot": {
                    "type": "object",
                    "description": "Optional inline ChapterSnapshot JSON object (used with single chapterNumber). Include `characterDetails` (with `arcChange`), `itemDetails` (with `holder`), and `knowledgeChanges` to populate EmotionalArcs, ResourceLedger, and CharacterKnowledge.",
                    "properties": {
                        "summary": { "type": "string" },
                        "povCharacter": { "type": "string" },
                        "presentCharacters": { "type": "array", "items": { "type": "string" } },
                        "characters": { "type": "array", "items": { "type": "string" } },
                        "events": { "type": "array", "items": { "type": "string" } },
                        "characterStateChanges": snapshot_character_state_changes_schema(),
                        "characterDetails": {
                            "type": "object",
                            "additionalProperties": {
                                "type": "object",
                                "properties": {
                                    "role": { "type": "string" },
                                    "arcChange": { "type": "string" },
                                    "traits": { "type": "array", "items": { "type": "string" } },
                                    "relationships": { "type": "array", "items": { "type": "string" } }
                                },
                                "additionalProperties": true
                            }
                        },
                        "itemDetails": {
                            "type": "object",
                            "additionalProperties": {
                                "type": "object",
                                "properties": {
                                    "holder": { "type": "string" },
                                    "previousHolders": { "type": "array", "items": { "type": "string" } },
                                    "function": { "type": "string" },
                                    "description": { "type": "string" }
                                },
                                "additionalProperties": true
                            }
                        },
                        "knowledgeChanges": {
                            "type": "array",
                            "description": "Per-character epistemic updates (feeds cognition-state.json). Accepts structured objects `{ character, learns?, forgets?, misbelieves? }` or legacy strings.",
                            "items": {
                                "oneOf": [
                                    {
                                        "type": "object",
                                        "properties": {
                                            "character": { "type": "string" },
                                            "learns": { "type": "array", "items": { "type": "string" } },
                                            "forgets": { "type": "array", "items": { "type": "string" } },
                                            "misbelieves": { "type": "array", "items": { "type": "string" } }
                                        },
                                        "required": ["character"],
                                        "additionalProperties": true
                                    },
                                    { "type": "string", "minLength": 1 }
                                ]
                            }
                        },
                        "characterAliases": {
                            "type": "object",
                            "additionalProperties": { "type": "string" }
                        },
                        "foreshadowingChanges": snapshot_foreshadowing_changes_schema(),
                        "newCanonFacts": { "type": "array", "items": { "type": "string" } },
                        "beliefFacts": { "type": "array", "items": { "type": "object" } },
                        "hypothesisFacts": { "type": "array", "items": { "type": "object" } },
                        "timelineEvents": {
                            "type": "array",
                            "description": "Chapter timeline events. Accepts concise strings or structured `{ date, summary }` objects.",
                            "items": {
                                "oneOf": [
                                    { "type": "string", "minLength": 1 },
                                    {
                                        "type": "object",
                                        "properties": {
                                            "date": { "type": "string" },
                                            "summary": { "type": "string" }
                                        },
                                        "additionalProperties": true
                                    }
                                ]
                            }
                        },
                        "particleUpdates": {
                            "type": "array",
                            "description": "Explicit particle ledger updates (physical injuries/scars/mutations, artifact damage, secret marks, currency, or cultivation changes; feeds particle-ledger.json).",
                            "items": {
                                "type": "object",
                                "properties": {
                                    "entity": { "type": "string" },
                                    "kind": { "type": "string", "enum": ["money", "injury", "technique", "scar", "prop", "fatigue", "secret_mark", "artifact"] },
                                    "partOrAspect": { "type": "string" },
                                    "status": { "type": "string" },
                                    "reversible": { "type": "boolean" },
                                    "delta": { "type": "number" },
                                    "note": { "type": "string" }
                                },
                                "required": ["entity", "partOrAspect", "status"],
                                "additionalProperties": true
                            }
                        }
                    },
                    "additionalProperties": true
                },
                "expectedSha256": { "type": "string", "minLength": 64, "maxLength": 64, "pattern": "^[0-9a-fA-F]{64}$", "description": "Optional 64-char SHA-256 verifying staged snapshot integrity" },
                "stopOnError": { "type": "boolean", "description": "Stop batch execution on first failure (default true)" },
                "leaseHolder": { "type": "string", "minLength": 1, "maxLength": 128, "description": "Optional resource lease holder ID for multi-agent write lock verification" },
                "leaseEtag": { "type": "string", "minLength": 1, "maxLength": 128, "description": "Optional resource lease ETag returned by ops.lease (acquire)" }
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
            let mut normalized = normalize_strict_lease_object_args(
                args,
                "snapshot.commit",
                &[
                    "chapterNumber",
                    "chapterNumbers",
                    "commitAllStaged",
                    "snapshot",
                    "expectedSha256",
                    "stopOnError",
                ],
                &[],
            )?;
            let mut has_selector = false;
            if optional_int_in_range(
                &Value::Object(normalized.clone()),
                "snapshot.commit",
                "chapterNumber",
                1,
                100_000,
            )?
            .is_some()
            {
                has_selector = true;
            }
            if let Some(v) = normalized.get("chapterNumbers") {
                let arr = v.as_array().ok_or_else(|| {
                    ToolError::invalid_params("snapshot.commit: `chapterNumbers` 必须是整数数组")
                })?;
                if arr.is_empty() || arr.len() > 200 {
                    return Err(ToolError::invalid_params(
                        "snapshot.commit: `chapterNumbers` 数量须在 1..=200 之间",
                    ));
                }
                for (idx, item) in arr.iter().enumerate() {
                    let ok = item.as_u64().is_some_and(|n| (1..=100_000).contains(&n));
                    if !ok {
                        return Err(ToolError::invalid_params(format!(
                            "snapshot.commit: `chapterNumbers[{idx}]` 必须是 1..=100000 的整数"
                        )));
                    }
                }
                has_selector = true;
            }
            let commit_all = optional_bool(
                &Value::Object(normalized.clone()),
                "snapshot.commit",
                "commitAllStaged",
            )?
            .unwrap_or(false);
            if commit_all {
                has_selector = true;
            }
            if !has_selector {
                return Err(ToolError::invalid_params(
                    "snapshot.commit: 至少须提供 `chapterNumber`、`chapterNumbers` 或 `commitAllStaged: true` 之一",
                ));
            }
            if let Some(v) = normalized.get("expectedSha256") {
                let raw = v.as_str().ok_or_else(|| {
                    ToolError::invalid_params("snapshot.commit: `expectedSha256` 必须是字符串")
                })?;
                let sha = validate_sha256_hex(raw, "snapshot.commit", "expectedSha256")?;
                normalized.insert("expectedSha256".into(), json!(sha));
            }
            let _ = optional_bool(
                &Value::Object(normalized.clone()),
                "snapshot.commit",
                "stopOnError",
            )?;
            if let Some(snap) = normalized.get("snapshot") {
                if !snap.is_object() {
                    return Err(ToolError::invalid_params(
                        "snapshot.commit: `snapshot` 必须是 JSON object",
                    ));
                }
                if serde_json::to_string(snap).unwrap_or_default().len() > 256 * 1024 {
                    return Err(ToolError::invalid_params(
                        "snapshot.commit: `snapshot` 体积不能超过 256 KiB",
                    ));
                }
            }

            let target_label = if commit_all {
                "snapshot.commit:all_staged".to_string()
            } else if let Some(ch) = normalized.get("chapterNumber").and_then(Value::as_u64) {
                format!("snapshot.commit:ch-{ch}")
            } else {
                "snapshot.commit:batch".to_string()
            };
            let is_batch_commit = commit_all
                || normalized
                    .get("chapterNumbers")
                    .and_then(Value::as_array)
                    .is_some_and(|arr| arr.len() > 1);
            let commit_timeout = if is_batch_commit {
                BATCH_COMMIT_TIMEOUT
            } else {
                HEAVY_COMMIT_TIMEOUT
            };
            run_audited_formal_commit_bridge(
                ctx,
                AuditedBridgeSpec {
                    tool: "snapshot.commit",
                    op: "snapshot-commit",
                    intent_kind: "snapshot_commit_intent",
                    intent_before: "staged",
                    commit_kind: "snapshot_commit",
                    failed_kind: "snapshot_commit_failed",
                    target_label,
                    timeout: commit_timeout,
                },
                normalized,
            )
            .await
        })
    }
}

/// `entity.upsert` —— 创建或更新规划期地点/势力/器物/事件/概念 Wiki 实体卡（含 `[[双链]]` 关系，Project scope）。
pub struct EntityUpsertTool;

impl McpTool for EntityUpsertTool {
    fn name(&self) -> &'static str {
        "entity.upsert"
    }

    fn description(&self) -> &'static str {
        "Create or update a non-character planning entity wiki page (location, organization/faction, item, event, or concept) with structured frontmatter and [[wikilink]] relationships so the knowledge graph works even before chapters are finalized. Requires Project scope (hidden from Reviewer)."
    }

    fn input_schema(&self) -> Value {
        with_lease_schema_properties(json!({
            "type": "object",
            "required": ["entityType", "name", "summary"],
            "properties": {
                "entityType": {
                    "type": "string",
                    "enum": ["location", "organization", "faction", "item", "event", "concept"],
                    "description": "Entity category (faction maps to organization)"
                },
                "name": { "type": "string", "minLength": 1, "maxLength": 80, "description": "Entity canonical name" },
                "summary": { "type": "string", "minLength": 1, "maxLength": 4000, "description": "Concise entity summary" },
                "aliases": {
                    "type": "array",
                    "maxItems": 20,
                    "items": { "type": "string", "minLength": 1, "maxLength": 64 },
                    "description": "Optional aliases for [[wikilink]] resolution"
                },
                "details": {
                    "type": "array",
                    "maxItems": 40,
                    "items": { "type": "string", "minLength": 1, "maxLength": 500 },
                    "description": "Optional bullet points describing key facts/rules"
                },
                "relationships": {
                    "type": "array",
                    "maxItems": 64,
                    "items": {
                        "type": "object",
                        "required": ["target", "relation"],
                        "properties": {
                            "target": { "type": "string", "minLength": 1, "maxLength": 80 },
                            "relation": { "type": "string", "minLength": 1, "maxLength": 32 },
                            "note": { "type": "string", "maxLength": 160 }
                        },
                        "additionalProperties": false
                    },
                    "description": "Optional structured [[wikilink]] relationships rendered under ## 关联关系"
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
                "entity.upsert",
                &[
                    "entityType",
                    "name",
                    "summary",
                    "aliases",
                    "details",
                    "relationships",
                ],
                &["entityType", "name", "summary"],
            )?;
            let et = normalized
                .get("entityType")
                .and_then(Value::as_str)
                .ok_or_else(|| {
                    ToolError::invalid_params("entity.upsert: `entityType` 必须是字符串")
                })?;
            if !matches!(
                et,
                "location" | "organization" | "faction" | "item" | "event" | "concept"
            ) {
                return Err(ToolError::invalid_params(format!(
                    "entity.upsert: `entityType` 不合法，收到 `{et}`"
                )));
            }
            let name = normalized
                .get("name")
                .and_then(Value::as_str)
                .ok_or_else(|| ToolError::invalid_params("entity.upsert: `name` 必须是字符串"))?;
            validate_single_line_str(name, "entity.upsert", "name", 1, 80)?;
            let summary = normalized
                .get("summary")
                .and_then(Value::as_str)
                .ok_or_else(|| {
                    ToolError::invalid_params("entity.upsert: `summary` 必须是字符串")
                })?;
            if summary.trim().is_empty() || summary.contains('\0') || summary.chars().count() > 4000
            {
                return Err(ToolError::invalid_params(
                    "entity.upsert: `summary` 须为 1..=4000 字符的非空字符串",
                ));
            }
            validate_optional_string_list(&normalized, "entity.upsert", "aliases", 20, 64)?;
            validate_optional_string_list(&normalized, "entity.upsert", "details", 40, 500)?;
            validate_relationships_arg(&normalized, "entity.upsert")?;
            ctx.bridge_query(
                StateQuery::new("entity-upsert").with_params(Value::Object(normalized)),
            )
            .await
        })
    }
}

#[cfg(test)]
#[path = "formal_commit_tests.rs"]
mod tests;
