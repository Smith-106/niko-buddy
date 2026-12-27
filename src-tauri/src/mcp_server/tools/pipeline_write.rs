use serde_json::{json, Value};

use crate::mcp_server::registry::ToolError;
use crate::mcp_server::session::ToolProfile;
use crate::mcp_server::state_bridge::StateQuery;

use super::shared::*;

/// `pipeline.run_chapter` —— 起一章深章生成，**立刻**返回 taskId。
///
/// 不等待结果：深章管线跑几分钟，同步等必然撞上状态桥 15s 超时，超时后前端还在跑
/// 而调用方以为失败——最糟的一种不一致。结果靠 `pipeline.status` 轮询。
pub struct PipelineRunChapterTool;

pub(super) fn build_pipeline_run_chapter_params(args: &Value) -> Result<Value, ToolError> {
    let user_request = require_str(args, "pipeline.run_chapter", "userRequest")?;
    let chapter_number = optional_positive_int(args, "pipeline.run_chapter", "chapterNumber")?;
    let workflow_mode = optional_enum_str(
        args,
        "pipeline.run_chapter",
        "workflowMode",
        &["fast", "standard", "strict"],
    )?;
    let mut params = json!({ "userRequest": user_request });
    if let Some(n) = chapter_number {
        params["chapterNumber"] = json!(n);
    }
    if let Some(mode) = workflow_mode {
        params["workflowMode"] = json!(mode);
    }
    Ok(params)
}

impl crate::mcp_server::registry::McpTool for PipelineRunChapterTool {
    fn name(&self) -> &'static str {
        "pipeline.run_chapter"
    }

    fn description(&self) -> &'static str {
        "Start generating one chapter through the existing deep-chapter pipeline and return a taskId immediately. Poll pipeline.status for progress and gates. Generation takes minutes, so this never blocks. Output stays in the draft area; the user must accept it in the app."
    }

    fn input_schema(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "userRequest": { "type": "string", "description": "What this chapter should accomplish, in natural language" },
                "chapterNumber": { "type": "integer", "minimum": 1, "description": "Target chapter number (optional)" },
                "workflowMode": { "type": "string", "enum": ["fast", "standard", "strict"], "description": "Depth preset bound to the pipeline's real switches: fast turns off consensus writing/review and the post-gate literary polish (fewer stages, faster); standard follows app settings (default); strict turns both on (multi-model consensus still needs configured consensus model lists). No preset ever skips the consistency gate." }
            },
            "required": ["userRequest"],
            "additionalProperties": false
        })
    }

    fn required_scope(&self) -> crate::mcp_server::session::SessionScope {
        crate::mcp_server::session::SessionScope::Project
    }

    fn call<'a>(
        &'a self,
        ctx: &'a ToolContext,
        args: &'a Value,
    ) -> ToolFuture<'a, Result<Value, ToolError>> {
        Box::pin(async move {
            let params = build_pipeline_run_chapter_params(args)?;
            let started = ctx
                .bridge_query(StateQuery::new("pipeline-start").with_params(params))
                .await?;
            Ok(json!({
                "taskId": started.get("taskId").cloned().unwrap_or(Value::Null),
                "stage": started.get("stage").cloned().unwrap_or(Value::Null),
                "note": "任务已起，用 pipeline.status 轮询。正文不会直接落到正式章节：管线产出草稿，需用户在应用内确认。",
            }))
        })
    }
}

/// `pipeline.status` 的投影：把前端快照整形成对外 JSON。
///
/// 抽成不依赖 `AppHandle` 的纯函数，才能用 `json!` 直接单测键名与缺省语义——
/// 埋在 `call` 里就没有真实桥接可测。10 个老键的名字与取值来源保持不变；
/// `kind` / `phase` / `advanced` / `advancedCount` / `artifactPath` 是 additive 补充，
/// 缺省 `null`（key 恒出，调用方不必判断存在性）。
pub(super) fn project_pipeline_status(snapshot: &Value, fallback_task_id: &str) -> Value {
    json!({
        "taskId": snapshot.get("taskId").cloned().unwrap_or_else(|| json!(fallback_task_id)),
        "status": snapshot.get("status").cloned().unwrap_or(Value::Null),
        "stage": snapshot.get("stage").cloned().unwrap_or(Value::Null),
        "startedAt": snapshot.get("startedAt").cloned().unwrap_or(Value::Null),
        "finishedAt": snapshot.get("finishedAt").cloned().unwrap_or(Value::Null),
        "error": snapshot.get("error").cloned().unwrap_or(Value::Null),
        "overallVerdict": snapshot
            .get("gates")
            .and_then(|g| g.get("overall"))
            .cloned()
            .unwrap_or(Value::Null),
        "manualReviewRequired": snapshot
            .get("manualReviewRequired")
            .cloned()
            .unwrap_or(Value::Null),
        "partial": snapshot.get("partial").cloned().unwrap_or(Value::Null),
        "contentChars": snapshot.get("contentChars").cloned().unwrap_or(Value::Null),
        "kind": snapshot.get("kind").cloned().unwrap_or(Value::Null),
        "phase": snapshot.get("phase").cloned().unwrap_or(Value::Null),
        "advanced": snapshot.get("advanced").cloned().unwrap_or(Value::Null),
        "advancedCount": snapshot.get("advancedCount").cloned().unwrap_or(Value::Null),
        "artifactPath": snapshot.get("artifactPath").cloned().unwrap_or(Value::Null),
        "partialReason": snapshot.get("partialReason").cloned().unwrap_or(Value::Null),
        "adoptionGate": snapshot.get("adoptionGate").cloned().unwrap_or(Value::Null),
        "lastStage": snapshot.get("lastStage").cloned().unwrap_or(Value::Null),
        "durationMs": snapshot.get("durationMs").cloned().unwrap_or(Value::Null),
        "gateVerdicts": snapshot
            .get("gates")
            .map(|gates| {
                json!({
                    "consistency": gates["consistency"]["verdict"],
                    "anti_ai": gates["anti_ai"]["verdict"],
                    "quality": gates["quality"]["verdict"],
                })
            })
            .unwrap_or(Value::Null),
    })
}

/// `pipeline.status` —— 长任务快照。
pub struct PipelineStatusTool;

impl crate::mcp_server::registry::McpTool for PipelineStatusTool {
    fn name(&self) -> &'static str {
        "pipeline.status"
    }

    fn description(&self) -> &'static str {
        "Poll a pipeline task started by any pipeline starter (run_chapter, run_chapter_batch, director.advance, outline.generate). Returns status, current stage, timings, the overall gate verdict, and any error. Never returns generated body text — artifactPath (when present) points at the task output file (e.g. the draft the pipeline wrote), not at a formal chapter."
    }

    fn input_schema(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "taskId": { "type": "string", "description": "Task id returned by pipeline.run_chapter" }
            },
            "required": ["taskId"],
            "additionalProperties": false
        })
    }

    fn required_scope(&self) -> crate::mcp_server::session::SessionScope {
        crate::mcp_server::session::SessionScope::Project
    }

    fn call<'a>(
        &'a self,
        ctx: &'a ToolContext,
        args: &'a Value,
    ) -> ToolFuture<'a, Result<Value, ToolError>> {
        Box::pin(async move {
            let task_id = require_str(args, "pipeline.status", "taskId")?;
            let snapshot = ctx
                .bridge_query(
                    StateQuery::new("pipeline-status").with_params(json!({ "taskId": task_id })),
                )
                .await?;
            Ok(project_pipeline_status(&snapshot, task_id))
        })
    }
}

/// `gate.run` —— 取某次生成的门控结论。
///
/// 门控**不是**独立跑的：结论由深章管线产出（`decisionGates`），这里只做读取与
/// 整形。另起一套门控判定等于第二套真源，两边给出不同结论时无从判断谁对。
pub struct GateRunTool;

impl crate::mcp_server::registry::McpTool for GateRunTool {
    fn name(&self) -> &'static str {
        "gate.run"
    }

    fn description(&self) -> &'static str {
        "Read the gate verdict for a pipeline task: consistency, anti-AI, and quality gates plus the overall verdict and repair suggestions. Fails clearly while the task is still running. Gates come from the pipeline itself, not a second engine."
    }

    fn input_schema(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "taskId": { "type": "string", "description": "Task id returned by pipeline.run_chapter" }
            },
            "required": ["taskId"],
            "additionalProperties": false
        })
    }

    fn required_scope(&self) -> crate::mcp_server::session::SessionScope {
        crate::mcp_server::session::SessionScope::Project
    }

    fn call<'a>(
        &'a self,
        ctx: &'a ToolContext,
        args: &'a Value,
    ) -> ToolFuture<'a, Result<Value, ToolError>> {
        Box::pin(async move {
            let task_id = require_str(args, "gate.run", "taskId")?;
            let snapshot = ctx
                .bridge_query(
                    StateQuery::new("pipeline-status").with_params(json!({ "taskId": task_id })),
                )
                .await?;

            let status = snapshot
                .get("status")
                .and_then(|v| v.as_str())
                .unwrap_or("");
            if status == "failed" {
                let err = snapshot
                    .get("error")
                    .and_then(|v| v.as_str())
                    .unwrap_or("未知原因");
                return Err(ToolError::internal(format!(
                    "任务 {task_id} 生成失败，没有门控结论：{err}"
                )));
            }
            let gates = snapshot.get("gates").filter(|g| !g.is_null());
            let Some(gates) = gates else {
                // 运行中/未完成：明确说清现在没有结论，而不是回一个空对象让调用方猜。
                let stage = snapshot
                    .get("stage")
                    .and_then(|v| v.as_str())
                    .unwrap_or("未知");
                return Err(ToolError::internal(format!(
                    "任务 {task_id} 尚未产出门控结论（status={status}, stage={stage}）。请用 pipeline.status 继续轮询。"
                )));
            };

            let summarize = |key: &str| {
                let gate = gates.get(key);
                json!({
                    "verdict": gate.and_then(|g| g.get("verdict")).cloned().unwrap_or(Value::Null),
                    "status": gate.and_then(|g| g.get("status")).cloned().unwrap_or(Value::Null),
                    "findingCount": gate
                        .and_then(|g| g.get("findings"))
                        .and_then(|f| f.as_array())
                        .map(|a| a.len())
                        .unwrap_or(0),
                    "repairSuggestions": gate
                        .and_then(|g| g.get("repair_suggestions"))
                        .cloned()
                        .unwrap_or_else(|| json!([])),
                })
            };

            Ok(json!({
                "taskId": task_id,
                "overall": gates.get("overall").cloned().unwrap_or(Value::Null),
                "consistency": summarize("consistency"),
                "anti_ai": summarize("anti_ai"),
                "quality": summarize("quality"),
                "manualReviewRequired": snapshot
                    .get("manualReviewRequired")
                    .cloned()
                    .unwrap_or(Value::Null),
                "partial": snapshot.get("partial").cloned().unwrap_or(Value::Null),
                "note": "门控优先级固定 Consistency(P0) > Anti-AI(P1) > Quality(P2)；Quality 不得覆盖 Consistency 的失败。",
            }))
        })
    }
}

/// `chapter.write` —— 写章节草稿（Draft-first，绝不直写正式章节）。
pub struct ChapterWriteTool;

impl crate::mcp_server::registry::McpTool for ChapterWriteTool {
    fn name(&self) -> &'static str {
        "chapter.write"
    }

    fn description(&self) -> &'static str {
        "Write a chapter draft into the project draft area (.qm-drafts). Never writes a formal chapter: the user must accept the draft in the app first. Returns the draft id and path."
    }

    fn input_schema(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "chapterName": { "type": "string", "description": "Chapter name, e.g. 第171章-破局" },
                "content": { "type": "string", "description": "Full chapter draft text" },
                "expectedSha256": { "type": "string", "description": "Optional 64-hex SHA-256 of the latest active draft for same-chapter concurrent write conflict protection" }
            },
            "required": ["chapterName", "content"],
            "additionalProperties": false
        })
    }

    fn required_scope(&self) -> crate::mcp_server::session::SessionScope {
        crate::mcp_server::session::SessionScope::Project
    }

    fn call<'a>(
        &'a self,
        ctx: &'a ToolContext,
        args: &'a Value,
    ) -> ToolFuture<'a, Result<Value, ToolError>> {
        Box::pin(async move {
            let chapter_name = require_str(args, "chapter.write", "chapterName")?;
            let content = require_str(args, "chapter.write", "content")?;
            let mut params = json!({
                "chapterName": chapter_name,
                "content": content,
            });
            if let Some(v) = args.get("expectedSha256") {
                if !v.is_null() {
                    let raw = v.as_str().ok_or_else(|| {
                        ToolError::invalid_params("chapter.write: `expectedSha256` 必须是字符串")
                    })?;
                    let sha = validate_sha256_hex(raw, "chapter.write", "expectedSha256")?;
                    params["expectedSha256"] = Value::String(sha);
                }
            }
            let result = ctx
                .bridge_query(StateQuery::new("draft-write").with_params(params))
                .await?;
            Ok(result)
        })
    }
}

const DRAFT_PATCH_MAX_EDITS: usize = 25;
const DRAFT_PATCH_MAX_TOTAL_CHARS: usize = 100_000;
const DRAFT_PATCH_MAX_OCCURRENCE: u64 = 1_000;
const DRAFT_PATCH_MAX_LINE: u64 = 1_000_000;
const DRAFT_PATCH_MAX_NOTE_CHARS: usize = 1_000;

pub(super) fn build_draft_patch_query(args: &Value) -> Result<StateQuery, ToolError> {
    let tool = "draft.patch";
    let normalized = Value::Object(normalize_strict_object_args(
        args,
        tool,
        &["draftId", "expectedSha256", "edits", "note"],
        &["draftId", "expectedSha256", "edits"],
    )?);

    let draft_id_raw = normalized
        .get("draftId")
        .and_then(Value::as_str)
        .ok_or_else(|| ToolError::invalid_params(format!("{tool}: 缺少字符串参数 `draftId`")))?;
    let draft_id = validate_draft_id(draft_id_raw, tool)?;

    let sha_raw = normalized
        .get("expectedSha256")
        .and_then(Value::as_str)
        .ok_or_else(|| {
            ToolError::invalid_params(format!("{tool}: 缺少字符串参数 `expectedSha256`"))
        })?;
    let expected_sha256 = validate_sha256_hex(sha_raw, tool, "expectedSha256")?;

    let edits_arr = normalized
        .get("edits")
        .and_then(Value::as_array)
        .ok_or_else(|| ToolError::invalid_params(format!("{tool}: `edits` 必须是非空数组")))?;
    if edits_arr.is_empty() || edits_arr.len() > DRAFT_PATCH_MAX_EDITS {
        return Err(ToolError::invalid_params(format!(
            "{tool}: `edits` 长度必须在 1..={DRAFT_PATCH_MAX_EDITS} 之间，收到 {}",
            edits_arr.len()
        )));
    }

    let mut normalized_edits = Vec::with_capacity(edits_arr.len());
    let mut total_chars: usize = 0;

    for (idx, item) in edits_arr.iter().enumerate() {
        normalized_edits.push(normalize_draft_patch_edit(
            tool,
            idx,
            item,
            &mut total_chars,
        )?);
    }

    let mut params = json!({
        "draftId": draft_id,
        "expectedSha256": expected_sha256,
        "edits": normalized_edits,
    });

    if let Some(v) = normalized.get("note") {
        let raw = v.as_str().ok_or_else(|| {
            ToolError::invalid_params(format!("{tool}: `note` 必须是字符串，收到 {v}"))
        })?;
        let note = validate_multiline_no_nul(raw, tool, "note", 1, DRAFT_PATCH_MAX_NOTE_CHARS)?;
        params["note"] = json!(note);
    }

    Ok(StateQuery::new("draft-patch").with_params(params))
}

fn normalize_draft_patch_edit(
    tool: &str,
    idx: usize,
    item: &Value,
    total_chars: &mut usize,
) -> Result<Value, ToolError> {
    let obj = item.as_object().ok_or_else(|| {
        ToolError::invalid_params(format!("{tool}: `edits[{idx}]` 必须是 object"))
    })?;
    for key in obj.keys() {
        if !matches!(
            key.as_str(),
            "find" | "replace" | "occurrence" | "startLine" | "endLine" | "replacement"
        ) {
            return Err(ToolError::invalid_params(format!(
                "{tool}: `edits[{idx}]` 包含未知字段 `{key}`"
            )));
        }
    }

    let has_find_family =
        obj.contains_key("find") || obj.contains_key("replace") || obj.contains_key("occurrence");
    let has_line_family = obj.contains_key("startLine")
        || obj.contains_key("endLine")
        || obj.contains_key("replacement");

    if has_find_family && has_line_family {
        return Err(ToolError::invalid_params(format!(
            "{tool}: `edits[{idx}]` 不能混用 find/replace 与 startLine/endLine/replacement"
        )));
    }
    if !has_find_family && !has_line_family {
        return Err(ToolError::invalid_params(format!(
            "{tool}: `edits[{idx}]` 必须提供 find/replace 或 startLine/endLine/replacement"
        )));
    }

    let item_label = format!("{tool}.edits[{idx}]");
    if has_find_family {
        normalize_find_replace_edit(tool, &item_label, item, total_chars)
    } else {
        normalize_line_range_edit(tool, &item_label, item, total_chars)
    }
}

fn normalize_find_replace_edit(
    tool: &str,
    item_label: &str,
    item: &Value,
    total_chars: &mut usize,
) -> Result<Value, ToolError> {
    let clean = Value::Object(normalize_strict_object_args(
        item,
        item_label,
        &["find", "replace", "occurrence"],
        &["find", "replace"],
    )?);
    let find = clean
        .get("find")
        .and_then(Value::as_str)
        .ok_or_else(|| ToolError::invalid_params(format!("{item_label}: 缺少字符串参数 `find`")))?;
    if find.is_empty() {
        return Err(ToolError::invalid_params(format!(
            "{item_label}: `find` 不能为空字符串"
        )));
    }
    if find.contains('\0') {
        return Err(ToolError::invalid_params(format!(
            "{item_label}: `find` 不得包含 NUL 字节"
        )));
    }
    let replace = clean
        .get("replace")
        .and_then(Value::as_str)
        .ok_or_else(|| {
            ToolError::invalid_params(format!("{item_label}: 缺少字符串参数 `replace`"))
        })?;
    if replace.contains('\0') {
        return Err(ToolError::invalid_params(format!(
            "{item_label}: `replace` 不得包含 NUL 字节"
        )));
    }
    let occurrence = optional_int_in_range(
        &clean,
        item_label,
        "occurrence",
        1,
        DRAFT_PATCH_MAX_OCCURRENCE,
    )?;

    *total_chars = total_chars
        .saturating_add(find.chars().count())
        .saturating_add(replace.chars().count());
    if *total_chars > DRAFT_PATCH_MAX_TOTAL_CHARS {
        return Err(ToolError::invalid_params(format!(
            "{tool}: 所有 edits 的 find/replace/replacement 总字符数不能超过 {DRAFT_PATCH_MAX_TOTAL_CHARS}"
        )));
    }

    let mut edit_val = json!({
        "find": find,
        "replace": replace,
    });
    if let Some(occ) = occurrence {
        edit_val["occurrence"] = json!(occ);
    }
    Ok(edit_val)
}

fn normalize_line_range_edit(
    tool: &str,
    item_label: &str,
    item: &Value,
    total_chars: &mut usize,
) -> Result<Value, ToolError> {
    let clean = Value::Object(normalize_strict_object_args(
        item,
        item_label,
        &["startLine", "endLine", "replacement"],
        &["startLine", "endLine", "replacement"],
    )?);
    let start_line =
        optional_int_in_range(&clean, item_label, "startLine", 1, DRAFT_PATCH_MAX_LINE)?
            .ok_or_else(|| {
                ToolError::invalid_params(format!("{item_label}: 缺少整数参数 `startLine`"))
            })?;
    let end_line = optional_int_in_range(&clean, item_label, "endLine", 1, DRAFT_PATCH_MAX_LINE)?
        .ok_or_else(|| {
        ToolError::invalid_params(format!("{item_label}: 缺少整数参数 `endLine`"))
    })?;
    if end_line < start_line {
        return Err(ToolError::invalid_params(format!(
            "{item_label}: `endLine` ({end_line}) 不能小于 `startLine` ({start_line})"
        )));
    }
    let replacement = clean
        .get("replacement")
        .and_then(Value::as_str)
        .ok_or_else(|| {
            ToolError::invalid_params(format!("{item_label}: 缺少字符串参数 `replacement`"))
        })?;
    if replacement.contains('\0') {
        return Err(ToolError::invalid_params(format!(
            "{item_label}: `replacement` 不得包含 NUL 字节"
        )));
    }

    *total_chars = total_chars.saturating_add(replacement.chars().count());
    if *total_chars > DRAFT_PATCH_MAX_TOTAL_CHARS {
        return Err(ToolError::invalid_params(format!(
            "{tool}: 所有 edits 的 find/replace/replacement 总字符数不能超过 {DRAFT_PATCH_MAX_TOTAL_CHARS}"
        )));
    }

    Ok(json!({
        "startLine": start_line,
        "endLine": end_line,
        "replacement": replacement,
    }))
}

/// `draft.patch` —— 基于乐观锁与硬熔断的手术式草稿修订（Draft-first，绝不写正式章节）。
pub struct DraftPatchTool;

impl crate::mcp_server::registry::McpTool for DraftPatchTool {
    fn name(&self) -> &'static str {
        "draft.patch"
    }

    fn description(&self) -> &'static str {
        "Apply 1..=25 surgical edits to an existing chapter draft in .qm-drafts/ using optimistic concurrency (`expectedSha256` must match `draft.read` `bodySha256`). Each edit is either substring `{find, replace, occurrence?}` or 1-based inclusive line range `{startLine, endLine, replacement}`. Enforces HARD_FUSE_LIMIT = 5 (`revisionRound`) and preserves `parentDraftId`. Draft-first and zero LLM calls: writes ONLY to .qm-drafts/, NEVER writes formal chapters or accepts drafts."
    }

    fn input_schema(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "draftId": {
                    "type": "string",
                    "minLength": 1,
                    "maxLength": DRAFT_ID_MAX_LEN,
                    "pattern": "^[a-zA-Z0-9_-]{1,128}$",
                    "description": "Target draft ID in .qm-drafts/"
                },
                "expectedSha256": {
                    "type": "string",
                    "minLength": 64,
                    "maxLength": 64,
                    "pattern": "^[0-9a-fA-F]{64}$",
                    "description": "64-char hex SHA-256 matching `draft.read` `bodySha256` (optimistic concurrency lock)"
                },
                "edits": {
                    "type": "array",
                    "minItems": 1,
                    "maxItems": DRAFT_PATCH_MAX_EDITS,
                    "description": "1..=25 ordered surgical edits (total chars across find/replace/replacement <= 100000); each item is either {find, replace, occurrence?} or 1-based inclusive {startLine, endLine, replacement}",
                    "items": {
                        "type": "object",
                        "properties": {
                            "find": { "type": "string", "minLength": 1, "description": "Exact text to locate (search-and-replace mode; mutually exclusive with startLine/endLine/replacement)" },
                            "replace": { "type": "string", "description": "Replacement text for `find`" },
                            "occurrence": { "type": "integer", "minimum": 1, "maximum": DRAFT_PATCH_MAX_OCCURRENCE, "description": "Optional 1-based occurrence index when `find` appears multiple times" },
                            "startLine": { "type": "integer", "minimum": 1, "maximum": DRAFT_PATCH_MAX_LINE, "description": "1-based inclusive start line (line-range mode; mutually exclusive with find/replace)" },
                            "endLine": { "type": "integer", "minimum": 1, "maximum": DRAFT_PATCH_MAX_LINE, "description": "1-based inclusive end line" },
                            "replacement": { "type": "string", "description": "Replacement text for [startLine..=endLine]" }
                        },
                        "additionalProperties": false
                    }
                },
                "note": {
                    "type": "string",
                    "minLength": 1,
                    "maxLength": DRAFT_PATCH_MAX_NOTE_CHARS,
                    "description": "Optional non-empty revision note (max 1000 chars, no NUL bytes)"
                }
            },
            "required": ["draftId", "expectedSha256", "edits"],
            "additionalProperties": false
        })
    }

    fn required_scope(&self) -> crate::mcp_server::session::SessionScope {
        crate::mcp_server::session::SessionScope::Project
    }

    fn call<'a>(
        &'a self,
        ctx: &'a ToolContext,
        args: &'a Value,
    ) -> ToolFuture<'a, Result<Value, ToolError>> {
        Box::pin(async move {
            let query = build_draft_patch_query(args)?;
            ctx.bridge_query(query).await
        })
    }
}

const DRAFT_REVIEW_HARD_GATE_ENUM: [&str; 3] = ["pass", "fail", "not_evaluated"];
const DRAFT_REVIEW_QUALITY_GATE_ENUM: [&str; 4] = ["pass", "fail", "warning", "not_evaluated"];
const DRAFT_REVIEW_MAX_DIMENSIONS: usize = DRAFT_REVIEW_DIMENSION_KEYS.len();
const DRAFT_REVIEW_MAX_DIMENSION_KEY_CHARS: usize = 64;
const DRAFT_REVIEW_MAX_SUMMARY_CHARS: usize = 4_000;
const DRAFT_REVIEW_MAX_BLOCKING_ISSUES: usize = 50;
const DRAFT_REVIEW_MAX_ISSUE_CHARS: usize = 1_000;
const DRAFT_REVIEW_MAX_ROLE_CHARS: usize = 64;

pub(super) fn build_draft_record_review_query(args: &Value) -> Result<StateQuery, ToolError> {
    let tool = "draft.record_review";
    let normalized = Value::Object(normalize_strict_object_args(
        args,
        tool,
        &[
            "draftId",
            "expectedSha256",
            "gates",
            "overallScore",
            "dimensionScores",
            "summary",
            "blockingIssues",
            "reviewerRole",
            "autoArmEnabled",
            "style07Immersion",
        ],
        &["draftId", "expectedSha256", "gates"],
    )?);

    let draft_id_raw = normalized
        .get("draftId")
        .and_then(Value::as_str)
        .ok_or_else(|| ToolError::invalid_params(format!("{tool}: 缺少字符串参数 `draftId`")))?;
    let draft_id = validate_draft_id(draft_id_raw, tool)?;

    let sha_raw = normalized
        .get("expectedSha256")
        .and_then(Value::as_str)
        .ok_or_else(|| {
            ToolError::invalid_params(format!("{tool}: 缺少字符串参数 `expectedSha256`"))
        })?;
    let expected_sha256 = validate_sha256_hex(sha_raw, tool, "expectedSha256")?;

    let gates_out = parse_review_gates_param(tool, &normalized)?;

    let mut params = json!({
        "draftId": draft_id,
        "expectedSha256": expected_sha256,
        "gates": gates_out,
    });

    if let Some(score) = optional_finite_f64_in_range(&normalized, tool, "overallScore", 0.0, 10.0)?
    {
        params["overallScore"] = json!(score);
    }

    if let Some(v) = normalized.get("dimensionScores") {
        params["dimensionScores"] = parse_review_dimension_scores(tool, v)?;
    }

    if let Some(v) = normalized.get("summary") {
        let raw = v.as_str().ok_or_else(|| {
            ToolError::invalid_params(format!("{tool}: `summary` 必须是字符串，收到 {v}"))
        })?;
        if raw.contains('\0') {
            return Err(ToolError::invalid_params(format!(
                "{tool}: `summary` 不得包含 NUL 字节"
            )));
        }
        let char_len = raw.chars().count();
        if char_len > DRAFT_REVIEW_MAX_SUMMARY_CHARS {
            return Err(ToolError::invalid_params(format!(
                "{tool}: `summary` 长度不能超过 {DRAFT_REVIEW_MAX_SUMMARY_CHARS} 字符，收到 {char_len}"
            )));
        }
        let trimmed = raw.trim();
        if !trimmed.is_empty() {
            params["summary"] = json!(trimmed);
        }
    }

    if let Some(v) = normalized.get("blockingIssues") {
        params["blockingIssues"] = Value::Array(parse_review_blocking_issues(tool, v)?);
    }

    if let Some(v) = normalized.get("reviewerRole") {
        let raw = v.as_str().ok_or_else(|| {
            ToolError::invalid_params(format!("{tool}: `reviewerRole` 必须是字符串，收到 {v}"))
        })?;
        let role =
            validate_single_line_str(raw, tool, "reviewerRole", 1, DRAFT_REVIEW_MAX_ROLE_CHARS)?;
        params["reviewerRole"] = json!(role);
    }

    if let Some(flag) = optional_bool(&normalized, tool, "autoArmEnabled")? {
        params["autoArmEnabled"] = json!(flag);
    }

    if let Some(raw_style07) = normalized.get("style07Immersion") {
        params["style07Immersion"] = parse_style07_immersion(tool, raw_style07)?;
    }

    Ok(StateQuery::new("draft-record-review").with_params(params))
}

fn parse_style07_immersion(tool: &str, v: &Value) -> Result<Value, ToolError> {
    let sub = normalize_strict_object_args(
        v,
        "draft.record_review.style07Immersion",
        &["emotionalArc", "sensoryAnchor", "readerQuestion", "notes"],
        &["emotionalArc", "sensoryAnchor", "readerQuestion"],
    )?;
    let mut out = serde_json::Map::new();
    for key in ["emotionalArc", "sensoryAnchor", "readerQuestion"] {
        let b = sub.get(key).and_then(Value::as_bool).ok_or_else(|| {
            ToolError::invalid_params(format!("{tool}: `style07Immersion.{key}` 必须是布尔值"))
        })?;
        out.insert(key.to_string(), json!(b));
    }
    if let Some(raw_notes) = sub.get("notes") {
        let notes = raw_notes.as_str().ok_or_else(|| {
            ToolError::invalid_params(format!("{tool}: `style07Immersion.notes` 必须是字符串"))
        })?;
        let cleaned = validate_multiline_no_nul(notes, tool, "style07Immersion.notes", 0, 1_000)?;
        if !cleaned.is_empty() {
            out.insert("notes".to_string(), json!(cleaned));
        }
    }
    Ok(Value::Object(out))
}

fn parse_review_gates_param(tool: &str, normalized: &Value) -> Result<Value, ToolError> {
    let gates_raw = normalized
        .get("gates")
        .ok_or_else(|| ToolError::invalid_params(format!("{tool}: 缺少 object 参数 `gates`")))?;
    let gates_obj = Value::Object(normalize_strict_object_args(
        gates_raw,
        "draft.record_review.gates",
        &["consistency", "anti_ai", "quality"],
        &["consistency", "anti_ai"],
    )?);

    let consistency = optional_enum_str(
        &gates_obj,
        "draft.record_review.gates",
        "consistency",
        &DRAFT_REVIEW_HARD_GATE_ENUM,
    )?
    .ok_or_else(|| ToolError::invalid_params(format!("{tool}: `gates.consistency` 为必填枚举")))?;
    let anti_ai = optional_enum_str(
        &gates_obj,
        "draft.record_review.gates",
        "anti_ai",
        &DRAFT_REVIEW_HARD_GATE_ENUM,
    )?
    .ok_or_else(|| ToolError::invalid_params(format!("{tool}: `gates.anti_ai` 为必填枚举")))?;
    let quality = optional_enum_str(
        &gates_obj,
        "draft.record_review.gates",
        "quality",
        &DRAFT_REVIEW_QUALITY_GATE_ENUM,
    )?;

    let mut gates_out = json!({
        "consistency": consistency,
        "anti_ai": anti_ai,
    });
    if let Some(q) = quality {
        gates_out["quality"] = json!(q);
    }
    Ok(gates_out)
}

fn parse_review_dimension_scores(tool: &str, v: &Value) -> Result<Value, ToolError> {
    let map = v.as_object().ok_or_else(|| {
        ToolError::invalid_params(format!("{tool}: `dimensionScores` 必须是 object"))
    })?;
    if map.len() > DRAFT_REVIEW_MAX_DIMENSIONS {
        return Err(ToolError::invalid_params(format!(
            "{tool}: `dimensionScores` 最多 {DRAFT_REVIEW_MAX_DIMENSIONS} 项，收到 {}",
            map.len()
        )));
    }
    let mut clean_scores = serde_json::Map::with_capacity(map.len());
    for (k, score_val) in map {
        let key = validate_single_line_str(
            k,
            tool,
            "dimensionScores key",
            1,
            DRAFT_REVIEW_MAX_DIMENSION_KEY_CHARS,
        )?;
        if !DRAFT_REVIEW_DIMENSION_KEYS.contains(&key) {
            return Err(ToolError::invalid_params(format!(
                "{tool}: `dimensionScores` 仅接受六维键 {}，收到 `{key}`",
                DRAFT_REVIEW_DIMENSION_KEYS.join(" / ")
            )));
        }
        let n = score_val.as_f64().ok_or_else(|| {
            ToolError::invalid_params(format!(
                "{tool}: `dimensionScores[{key}]` 必须是 0.0..=10.0 的有限数字，收到 {score_val}"
            ))
        })?;
        if !n.is_finite() || !(0.0..=10.0).contains(&n) {
            return Err(ToolError::invalid_params(format!(
                "{tool}: `dimensionScores[{key}]` 必须是 0.0..=10.0 的有限数字，收到 {score_val}"
            )));
        }
        clean_scores.insert(key.to_string(), json!(n));
    }
    Ok(Value::Object(clean_scores))
}

fn parse_review_blocking_issues(tool: &str, v: &Value) -> Result<Vec<Value>, ToolError> {
    let arr = v.as_array().ok_or_else(|| {
        ToolError::invalid_params(format!("{tool}: `blockingIssues` 必须是字符串数组"))
    })?;
    if arr.len() > DRAFT_REVIEW_MAX_BLOCKING_ISSUES {
        return Err(ToolError::invalid_params(format!(
            "{tool}: `blockingIssues` 最多 {DRAFT_REVIEW_MAX_BLOCKING_ISSUES} 项，收到 {}",
            arr.len()
        )));
    }
    let mut clean_issues = Vec::with_capacity(arr.len());
    for (idx, item) in arr.iter().enumerate() {
        let raw = item.as_str().ok_or_else(|| {
            ToolError::invalid_params(format!(
                "{tool}: `blockingIssues[{idx}]` 必须是字符串，收到 {item}"
            ))
        })?;
        let issue = validate_multiline_no_nul(
            raw,
            tool,
            &format!("blockingIssues[{idx}]"),
            1,
            DRAFT_REVIEW_MAX_ISSUE_CHARS,
        )?;
        clean_issues.push(json!(issue));
    }
    Ok(clean_issues)
}

pub(super) fn build_draft_record_review_bridge_query(
    ctx: &ToolContext,
    args: &Value,
) -> Result<StateQuery, ToolError> {
    let mut query = build_draft_record_review_query(args)?;
    if let Some(obj) = query.params.as_mut().and_then(Value::as_object_mut) {
        obj.insert(
            "_trustedCallerProfile".to_string(),
            json!(ctx.caller_profile.as_str()),
        );
    }
    Ok(query)
}

/// `draft.record_review` —— 记录草稿审校结论并在门控通过时最多提升 `pending -> ready`（绝不接受/入库）。
pub struct DraftRecordReviewTool;

impl crate::mcp_server::registry::McpTool for DraftRecordReviewTool {
    fn name(&self) -> &'static str {
        "draft.record_review"
    }

    fn description(&self) -> &'static str {
        "Record structured review verdicts and optional six-dimension scores against a draft (`expectedSha256` must match `draft.read` `bodySha256`). Strictly enforces `Consistency(P0) > Anti-AI(P1) > Quality(P2)` (P2 NEVER overrides a P0 failure) and promotes `.novel/status.json` `draft_status` at most `pending -> ready`. Zero LLM calls; NEVER accepts drafts or writes formal chapters/memory."
    }

    fn input_schema(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "draftId": {
                    "type": "string",
                    "minLength": 1,
                    "maxLength": DRAFT_ID_MAX_LEN,
                    "pattern": "^[a-zA-Z0-9_-]{1,128}$",
                    "description": "Target draft ID in .qm-drafts/"
                },
                "expectedSha256": {
                    "type": "string",
                    "minLength": 64,
                    "maxLength": 64,
                    "pattern": "^[0-9a-fA-F]{64}$",
                    "description": "64-char hex SHA-256 matching `draft.read` `bodySha256`"
                },
                "gates": {
                    "type": "object",
                    "properties": {
                        "consistency": { "type": "string", "enum": DRAFT_REVIEW_HARD_GATE_ENUM },
                        "anti_ai": { "type": "string", "enum": DRAFT_REVIEW_HARD_GATE_ENUM },
                        "quality": { "type": "string", "enum": DRAFT_REVIEW_QUALITY_GATE_ENUM }
                    },
                    "required": ["consistency", "anti_ai"],
                    "additionalProperties": false,
                    "description": "Gate verdicts enforcing Consistency(P0) > Anti-AI(P1) > Quality(P2)"
                },
                "overallScore": {
                    "type": "number",
                    "minimum": 0.0,
                    "maximum": 10.0,
                    "description": "Optional overall literary quality score (0.0..=10.0)"
                },
                "dimensionScores": {
                    "type": "object",
                    "properties": {
                        "thrill": { "type": "number", "minimum": 0.0, "maximum": 10.0 },
                        "consistency": { "type": "number", "minimum": 0.0, "maximum": 10.0 },
                        "pacing": { "type": "number", "minimum": 0.0, "maximum": 10.0 },
                        "character": { "type": "number", "minimum": 0.0, "maximum": 10.0 },
                        "continuity": { "type": "number", "minimum": 0.0, "maximum": 10.0 },
                        "pull": { "type": "number", "minimum": 0.0, "maximum": 10.0 }
                    },
                    "additionalProperties": false,
                    "description": "Optional per-dimension score map (<= 6 entries, each 0.0..=10.0; canonical six keys: thrill, consistency, pacing, character, continuity, pull)"
                },
                "summary": {
                    "type": "string",
                    "minLength": 0,
                    "maxLength": DRAFT_REVIEW_MAX_SUMMARY_CHARS,
                    "description": "Optional concise review summary (0..=4000 chars, whitespace-only treated as omitted, no NUL bytes)"
                },
                "blockingIssues": {
                    "type": "array",
                    "maxItems": DRAFT_REVIEW_MAX_BLOCKING_ISSUES,
                    "items": { "type": "string", "minLength": 1, "maxLength": DRAFT_REVIEW_MAX_ISSUE_CHARS },
                    "description": "Optional list of blocking findings (<= 50 items, each 1..=1000 chars, no NUL bytes)"
                },
                "reviewerRole": {
                    "type": "string",
                    "minLength": 1,
                    "maxLength": DRAFT_REVIEW_MAX_ROLE_CHARS,
                    "description": "Optional single-line reviewer persona label (e.g. canon-auditor, literary-critic)"
                },
                "autoArmEnabled": {
                    "type": "boolean",
                    "description": "Optional flag controlling whether passing P0+P1 arms pending -> ready promotion"
                },
                "style07Immersion": {
                    "type": "object",
                    "properties": {
                        "emotionalArc": { "type": "boolean" },
                        "sensoryAnchor": { "type": "boolean" },
                        "readerQuestion": { "type": "boolean" },
                        "notes": { "type": "string", "minLength": 0, "maxLength": 1000 }
                    },
                    "required": ["emotionalArc", "sensoryAnchor", "readerQuestion"],
                    "additionalProperties": false,
                    "description": "Optional STYLE-07 reader immersion 3-question check"
                }
            },
            "required": ["draftId", "expectedSha256", "gates"],
            "additionalProperties": false
        })
    }

    fn required_scope(&self) -> crate::mcp_server::session::SessionScope {
        crate::mcp_server::session::SessionScope::Project
    }

    fn call<'a>(
        &'a self,
        ctx: &'a ToolContext,
        args: &'a Value,
    ) -> ToolFuture<'a, Result<Value, ToolError>> {
        Box::pin(async move {
            if !matches!(
                ctx.caller_profile,
                ToolProfile::Reviewer | ToolProfile::FullLegacy
            ) {
                return Err(ToolError::permission(
                    "REVIEWER_ROLE_FORBIDDEN: draft.record_review requires reviewer or full-legacy profile",
                ));
            }
            let query = build_draft_record_review_bridge_query(ctx, args)?;
            ctx.bridge_query(query).await
        })
    }
}

#[cfg(test)]
#[path = "pipeline_write_tests.rs"]
mod tests;
