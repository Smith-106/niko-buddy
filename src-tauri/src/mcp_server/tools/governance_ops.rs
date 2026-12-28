// Copyright (c) 2026 Niko Buddy Contributors. MIT License.
// SPDX-License-Identifier: MIT

//! Issues #63 / #64 / #65 治理闭环 MCP 工具：
//! - `draft.archive`（Project scope，WriterSub/FullLegacy 可见；零 LLM、零物理删文件，原位标记 `failed` + 审计日志）
//! - `projection.rebuild_community_summary`（Project scope，WriterSub/Architect/FullLegacy 可见；三层模型回退重建社区摘要）
//! - `proposals.list`（Read scope，全 4 档含 Reviewer 可见；零 LLM 只读查看 `.novel/post-accept-proposals.json`）
//! - `proposals.resolve`（Project scope，WriterSub/Architect/FullLegacy 可见；单写手原子 accept/reject/prune）

use serde_json::{json, Value};

use crate::mcp_server::registry::{McpTool, ToolError};
use crate::mcp_server::session::SessionScope;
use crate::mcp_server::state_bridge::StateQuery;

use super::formal_commit::append_formal_commit_audit;
use super::shared::*;

/// `draft.archive` —— 安全归档过期/废弃草稿（原位标记 `failed` + JSONL 审计，绝不物理删文件）。
pub struct DraftArchiveTool;

impl McpTool for DraftArchiveTool {
    fn name(&self) -> &'static str {
        "draft.archive"
    }

    fn description(&self) -> &'static str {
        "Archive obsolete/rejected chapter drafts safely in place (marks status='failed' and appends .qm-drafts/archive-audit.jsonl; never physically deletes files, zero LLM). Supports explicit `draftId`/`draftIds` and/or `archiveStale: true` to clean up superseded/unreviewed drafts while protecting the latest ready draft per chapter (pass `force: true` to override ready protection on explicit IDs)."
    }

    fn input_schema(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "draftId": { "type": "string", "minLength": 1, "maxLength": 128, "pattern": "^[a-zA-Z0-9_-]{1,128}$", "description": "Single draft ID to archive" },
                "draftIds": {
                    "type": "array",
                    "minItems": 1,
                    "maxItems": 100,
                    "items": { "type": "string", "minLength": 1, "maxLength": 128, "pattern": "^[a-zA-Z0-9_-]{1,128}$" },
                    "description": "Batch of draft IDs to archive"
                },
                "archiveStale": { "type": "boolean", "description": "Run stale draft classification and archive superseded/unreviewed drafts (default false)" },
                "archiveObsoleteForFormalChapters": { "type": "boolean", "description": "When archiveStale=true, also archive older unreviewed drafts whose chapter is already formalized (default true)" },
                "keepLatestPerChapter": { "type": "integer", "minimum": 1, "maximum": 5, "description": "Number of latest active drafts to retain per chapter when archiveStale=true (default 1)" },
                "force": { "type": "boolean", "description": "Allow archiving an explicit draftId even if it has passed gate status (default false)" }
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
                "draft.archive",
                &[
                    "draftId",
                    "draftIds",
                    "archiveStale",
                    "archiveObsoleteForFormalChapters",
                    "keepLatestPerChapter",
                    "force",
                ],
                &[],
            )?;
            let mut has_selector = false;
            if let Some(v) = normalized.get("draftId") {
                let s = v.as_str().ok_or_else(|| {
                    ToolError::invalid_params("draft.archive: `draftId` 必须是字符串")
                })?;
                validate_draft_id(s, "draft.archive")?;
                has_selector = true;
            }
            if let Some(v) = normalized.get("draftIds") {
                let arr = v.as_array().ok_or_else(|| {
                    ToolError::invalid_params("draft.archive: `draftIds` 必须是字符串数组")
                })?;
                if arr.is_empty() || arr.len() > 100 {
                    return Err(ToolError::invalid_params(
                        "draft.archive: `draftIds` 长度须在 1..=100 之间",
                    ));
                }
                for item in arr {
                    let s = item.as_str().ok_or_else(|| {
                        ToolError::invalid_params("draft.archive: `draftIds` 成员必须是字符串")
                    })?;
                    validate_draft_id(s, "draft.archive")?;
                }
                has_selector = true;
            }
            if let Some(v) = normalized.get("archiveStale") {
                let b = v.as_bool().ok_or_else(|| {
                    ToolError::invalid_params("draft.archive: `archiveStale` 必须是布尔值")
                })?;
                if b {
                    has_selector = true;
                }
            }
            if !has_selector {
                return Err(ToolError::invalid_params(
                    "draft.archive: 必须提供 `draftId`、`draftIds` 或 `archiveStale: true`",
                ));
            }
            for flag in ["archiveObsoleteForFormalChapters", "force"] {
                let _ = optional_bool(&Value::Object(normalized.clone()), "draft.archive", flag)?;
            }
            if let Some(v) = normalized.get("keepLatestPerChapter") {
                let n = v.as_u64().ok_or_else(|| {
                    ToolError::invalid_params(
                        "draft.archive: `keepLatestPerChapter` 必须是 1..=5 的整数",
                    )
                })?;
                if !(1..=5).contains(&n) {
                    return Err(ToolError::invalid_params(
                        "draft.archive: `keepLatestPerChapter` 必须在 1..=5 之间",
                    ));
                }
            }

            let project_path = ctx.project_path().await?;
            let target_label = if normalized.get("archiveStale") == Some(&Value::Bool(true)) {
                "archive_stale".to_string()
            } else if let Some(id) = normalized.get("draftId").and_then(Value::as_str) {
                id.to_string()
            } else {
                "batch_drafts".to_string()
            };
            let pp_intent = project_path.clone();
            let lbl_intent = target_label.clone();
            tokio::task::spawn_blocking(move || {
                append_formal_commit_audit(
                    &pp_intent,
                    "draft.archive",
                    "draft_archive_intent",
                    &lbl_intent,
                    "",
                    "",
                )
            })
            .await
            .map_err(|e| ToolError::internal(format!("draft.archive 审计线程异常: {e}")))??;
            let res = ctx
                .bridge_query(
                    StateQuery::new("draft-archive").with_params(Value::Object(normalized)),
                )
                .await?;
            let archived_note = res
                .get("archivedCount")
                .and_then(Value::as_u64)
                .map(|n| format!("archived={n}"))
                .unwrap_or_default();
            let _ = tokio::task::spawn_blocking(move || {
                let _ = append_formal_commit_audit(
                    &project_path,
                    "draft.archive",
                    "draft_archive_done",
                    &target_label,
                    "",
                    &archived_note,
                );
            })
            .await;
            Ok(res)
        })
    }
}

/// `projection.rebuild_community_summary` —— 重建知识图谱社区摘要并清理投影失败账本告警。
pub struct ProjectionRebuildCommunitySummaryTool;

impl McpTool for ProjectionRebuildCommunitySummaryTool {
    fn name(&self) -> &'static str {
        "projection.rebuild_community_summary"
    }

    fn description(&self) -> &'static str {
        "Rebuild GraphRAG community summaries using the 3-tier model fallback chain (project novelConfig -> global novelConfig -> aiChatModel -> defaultLlmModel) or an explicit temporary `model` override, then update .novel/projection-status.json to clear failed community_summary alerts."
    }

    fn input_schema(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "model": { "type": "string", "minLength": 1, "maxLength": 200, "description": "Optional temporary model ID override (e.g. 'provider/model') for this rebuild without mutating saved config" },
                "chapterNumber": { "type": "integer", "minimum": 1, "maximum": 100000, "description": "Optional chapter number anchor for ledger bookkeeping (defaults to latest committed snapshot chapter)" }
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
                "projection.rebuild_community_summary",
                &["model", "chapterNumber"],
                &[],
            )?;
            if let Some(v) = normalized.get("model") {
                let s = v.as_str().map(str::trim).unwrap_or("");
                if s.is_empty() || s.contains('\0') || s.chars().count() > 200 {
                    return Err(ToolError::invalid_params(
                        "projection.rebuild_community_summary: `model` 必须为 1..=200 字符的非空字符串",
                    ));
                }
            }
            if let Some(v) = normalized.get("chapterNumber") {
                let n = v.as_u64().ok_or_else(|| {
                    ToolError::invalid_params(
                        "projection.rebuild_community_summary: `chapterNumber` 必须是正整数",
                    )
                })?;
                if !(1..=100_000).contains(&n) {
                    return Err(ToolError::invalid_params(
                        "projection.rebuild_community_summary: `chapterNumber` 必须在 1..=100000 之间",
                    ));
                }
            }
            ctx.bridge_query(
                StateQuery::new("projection-rebuild-community-summary")
                    .with_params(Value::Object(normalized)),
            )
            .await
        })
    }
}

/// `proposals.list` —— 零 LLM 只读列出 `.novel/post-accept-proposals.json` 中的待审/已审提案。
pub struct ProposalsListTool;

impl McpTool for ProposalsListTool {
    fn name(&self) -> &'static str {
        "proposals.list"
    }

    fn description(&self) -> &'static str {
        "Read-only, zero-LLM listing of post-accept proposals stored in .novel/post-accept-proposals.json (replan drafts, candidate writing rules, and continuation training rules) with pending/reviewed counts."
    }

    fn input_schema(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "status": { "type": "string", "enum": ["pending_review", "reviewed", "all"], "description": "Filter by proposal status (default 'all')" },
                "chapterNumber": { "type": "integer", "minimum": 1, "maximum": 100000, "description": "Optional chapter number filter" },
                "limit": { "type": "integer", "minimum": 1, "maximum": 200, "description": "Maximum entries to return (default 50, max 200)" }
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
            let normalized = normalize_strict_object_args(
                args,
                "proposals.list",
                &["status", "chapterNumber", "limit"],
                &[],
            )?;
            if let Some(v) = normalized.get("status") {
                let s = v.as_str().unwrap_or("");
                if !matches!(s, "pending_review" | "reviewed" | "all") {
                    return Err(ToolError::invalid_params(
                        "proposals.list: `status` 必须为 pending_review / reviewed / all",
                    ));
                }
            }
            if let Some(v) = normalized.get("chapterNumber") {
                let n = v.as_u64().ok_or_else(|| {
                    ToolError::invalid_params("proposals.list: `chapterNumber` 必须是正整数")
                })?;
                if !(1..=100_000).contains(&n) {
                    return Err(ToolError::invalid_params(
                        "proposals.list: `chapterNumber` 必须在 1..=100000 之间",
                    ));
                }
            }
            if let Some(v) = normalized.get("limit") {
                let n = v.as_u64().ok_or_else(|| {
                    ToolError::invalid_params("proposals.list: `limit` 必须是 1..=200 的整数")
                })?;
                if !(1..=200).contains(&n) {
                    return Err(ToolError::invalid_params(
                        "proposals.list: `limit` 必须在 1..=200 之间",
                    ));
                }
            }
            ctx.bridge_query(
                StateQuery::new("proposals-list").with_params(Value::Object(normalized)),
            )
            .await
        })
    }
}

/// `proposals.resolve` —— 原子采纳、驳回或清理 `.novel/post-accept-proposals.json` 积压提案（单写手保护已采纳训练规则）。
pub struct ProposalsResolveTool;

impl McpTool for ProposalsResolveTool {
    fn name(&self) -> &'static str {
        "proposals.resolve"
    }

    fn description(&self) -> &'static str {
        "Atomically accept, reject, or prune post-accept proposals in .novel/post-accept-proposals.json through the single-writer lock. `prune` always preserves entries that contain accepted learned training rules."
    }

    fn input_schema(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "action": { "type": "string", "enum": ["accept", "reject", "prune"], "description": "Resolution action: accept, reject, or prune" },
                "ids": {
                    "type": "array",
                    "minItems": 1,
                    "maxItems": 200,
                    "items": { "type": "string", "minLength": 1, "maxLength": 160 },
                    "description": "Specific proposal IDs to target"
                },
                "acceptAllPending": { "type": "boolean", "description": "When action='accept', mark all pending_review proposals as accepted" },
                "rejectAllPending": { "type": "boolean", "description": "When action='reject', mark all pending_review proposals as rejected" },
                "keepLatestReviewed": { "type": "integer", "minimum": 0, "maximum": 200, "description": "When action='prune' without explicit ids, keep the latest N reviewed entries (default 0)" },
                "rejectionReason": { "type": "string", "maxLength": 300, "description": "Optional reason when rejecting pending training rules" }
            },
            "required": ["action"],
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
                "proposals.resolve",
                &[
                    "action",
                    "ids",
                    "acceptAllPending",
                    "rejectAllPending",
                    "keepLatestReviewed",
                    "rejectionReason",
                ],
                &["action"],
            )?;
            let action = normalized
                .get("action")
                .and_then(Value::as_str)
                .unwrap_or("");
            if !matches!(action, "accept" | "reject" | "prune") {
                return Err(ToolError::invalid_params(
                    "proposals.resolve: `action` 必须为 accept / reject / prune",
                ));
            }
            let has_ids = if let Some(v) = normalized.get("ids") {
                let arr = v.as_array().ok_or_else(|| {
                    ToolError::invalid_params("proposals.resolve: `ids` 必须是字符串数组")
                })?;
                if arr.is_empty() || arr.len() > 200 {
                    return Err(ToolError::invalid_params(
                        "proposals.resolve: `ids` 长度须在 1..=200 之间",
                    ));
                }
                for item in arr {
                    let s = item.as_str().map(str::trim).unwrap_or("");
                    if s.is_empty() || s.contains('\0') || s.chars().count() > 160 {
                        return Err(ToolError::invalid_params(
                            "proposals.resolve: `ids` 成员必须为 1..=160 字符的非空字符串",
                        ));
                    }
                }
                true
            } else {
                false
            };
            let accept_all = optional_bool(
                &Value::Object(normalized.clone()),
                "proposals.resolve",
                "acceptAllPending",
            )?
            .unwrap_or(false);
            let reject_all = optional_bool(
                &Value::Object(normalized.clone()),
                "proposals.resolve",
                "rejectAllPending",
            )?
            .unwrap_or(false);
            if action == "accept" && !has_ids && !accept_all {
                return Err(ToolError::invalid_params(
                    "proposals.resolve: action='accept' 需要提供 `ids` 或 `acceptAllPending: true`",
                ));
            }
            if action == "reject" && !has_ids && !reject_all {
                return Err(ToolError::invalid_params(
                    "proposals.resolve: action='reject' 需要提供 `ids` 或 `rejectAllPending: true`",
                ));
            }
            if let Some(v) = normalized.get("keepLatestReviewed") {
                let n = v.as_u64().ok_or_else(|| {
                    ToolError::invalid_params(
                        "proposals.resolve: `keepLatestReviewed` 必须是 0..=200 的整数",
                    )
                })?;
                if n > 200 {
                    return Err(ToolError::invalid_params(
                        "proposals.resolve: `keepLatestReviewed` 不能超过 200",
                    ));
                }
            }
            if let Some(v) = normalized.get("rejectionReason") {
                let s = v.as_str().ok_or_else(|| {
                    ToolError::invalid_params("proposals.resolve: `rejectionReason` 必须是字符串")
                })?;
                if s.contains('\0') || s.chars().count() > 300 {
                    return Err(ToolError::invalid_params(
                        "proposals.resolve: `rejectionReason` 长度不得超过 300 且不含空字节",
                    ));
                }
            }

            ctx.bridge_query(
                StateQuery::new("proposals-resolve").with_params(Value::Object(normalized)),
            )
            .await
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::mcp_server::session::ToolProfile;

    #[test]
    fn governance_ops_scopes_and_profile_isolation_hold() {
        assert_eq!(DraftArchiveTool.required_scope(), SessionScope::Project);
        assert_eq!(
            ProjectionRebuildCommunitySummaryTool.required_scope(),
            SessionScope::Project
        );
        assert_eq!(ProposalsListTool.required_scope(), SessionScope::Read);
        assert_eq!(ProposalsResolveTool.required_scope(), SessionScope::Project);

        // Reviewer 只读隔离：只能看到 proposals.list，绝不可接触 3 个写工具
        assert!(ToolProfile::Reviewer.allows("proposals.list"));
        assert!(!ToolProfile::Reviewer.allows("draft.archive"));
        assert!(!ToolProfile::Reviewer.allows("projection.rebuild_community_summary"));
        assert!(!ToolProfile::Reviewer.allows("proposals.resolve"));

        // WriterSub 可用全部 4 个工具；Architect 可用 3 个（不含 draft.archive）
        for name in [
            "draft.archive",
            "projection.rebuild_community_summary",
            "proposals.list",
            "proposals.resolve",
        ] {
            assert!(ToolProfile::WriterSub.allows(name));
        }
        assert!(!ToolProfile::Architect.allows("draft.archive"));
        assert!(ToolProfile::Architect.allows("projection.rebuild_community_summary"));
        assert!(ToolProfile::Architect.allows("proposals.list"));
        assert!(ToolProfile::Architect.allows("proposals.resolve"));
    }
}
