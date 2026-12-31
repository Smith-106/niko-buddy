use std::collections::HashSet;

use serde_json::{json, Value};

use crate::mcp_server::registry::ToolError;
use crate::mcp_server::state_bridge::StateQuery;

use super::shared::*;

const DRAFT_LIST_ALLOWED_STATUSES: &[&str] = &["draft", "confirming", "saving", "saved", "failed"];
const DRAFT_LIST_MAX_LIMIT: u64 = 200;
const MECHANICAL_GATE_MAX_ISSUES_UPPER: u64 = 200;

pub(super) fn build_draft_list_query(args: &Value) -> Result<StateQuery, ToolError> {
    let tool = "draft.list";
    let normalized = Value::Object(normalize_strict_object_args(
        args,
        tool,
        &["status", "chapterNumber", "limit", "offset", "includeBody"],
        &[],
    )?);
    let mut params = serde_json::Map::new();
    if let Some(status) =
        optional_enum_str(&normalized, tool, "status", DRAFT_LIST_ALLOWED_STATUSES)?
    {
        params.insert("status".into(), json!(status));
    }
    if let Some(chapter_number) = optional_int_in_range(
        &normalized,
        tool,
        "chapterNumber",
        1,
        ATOMIC_READ_MAX_CHAPTER,
    )? {
        params.insert("chapterNumber".into(), json!(chapter_number));
    }
    if let Some(limit) = optional_int_in_range(&normalized, tool, "limit", 1, DRAFT_LIST_MAX_LIMIT)?
    {
        params.insert("limit".into(), json!(limit));
    }
    if let Some(offset) =
        optional_int_in_range(&normalized, tool, "offset", 0, JS_MAX_SAFE_INTEGER)?
    {
        params.insert("offset".into(), json!(offset));
    }
    if let Some(include_body) = optional_bool(&normalized, tool, "includeBody")? {
        params.insert("includeBody".into(), json!(include_body));
    }
    if params.is_empty() {
        Ok(StateQuery::new("draft-list"))
    } else {
        Ok(StateQuery::new("draft-list").with_params(Value::Object(params)))
    }
}

pub(super) fn build_draft_read_query(args: &Value) -> Result<StateQuery, ToolError> {
    let tool = "draft.read";
    let normalized = Value::Object(normalize_strict_object_args(
        args,
        tool,
        &["draftId", "offset", "limit"],
        &["draftId"],
    )?);
    let draft_id = normalized
        .get("draftId")
        .and_then(Value::as_str)
        .ok_or_else(|| ToolError::invalid_params(format!("{tool}: 缺少字符串参数 `draftId`")))?;
    let draft_id = validate_draft_id(draft_id, tool)?;
    let offset =
        optional_int_in_range(&normalized, tool, "offset", 0, JS_MAX_SAFE_INTEGER)?.unwrap_or(0);
    let limit = optional_int_in_range(&normalized, tool, "limit", 1, DRAFT_READ_MAX_LIMIT)?
        .unwrap_or(DRAFT_READ_DEFAULT_LIMIT);
    Ok(StateQuery::new("draft-read").with_params(json!({
        "draftId": draft_id,
        "offset": offset,
        "limit": limit,
    })))
}

pub(super) fn build_rules_get_query(args: &Value) -> Result<StateQuery, ToolError> {
    let tool = "rules.get";
    let normalized = Value::Object(normalize_strict_object_args(
        args,
        tool,
        &["sections", "compact"],
        &[],
    )?);
    let sections: Vec<&'static str> = match normalized.get("sections") {
        None => RULES_GET_ALLOWED_SECTIONS.to_vec(),
        Some(value) => {
            let arr = value.as_array().ok_or_else(|| {
                ToolError::invalid_params(format!("{tool}: `sections` 必须是非空数组"))
            })?;
            if arr.is_empty() {
                return Err(ToolError::invalid_params(format!(
                    "{tool}: `sections` 不能为空数组"
                )));
            }
            if arr.len() > RULES_GET_MAX_SECTIONS {
                return Err(ToolError::invalid_params(format!(
                    "{tool}: `sections` 长度不能超过 {RULES_GET_MAX_SECTIONS}，收到 {}",
                    arr.len()
                )));
            }
            let mut deduped = Vec::with_capacity(arr.len());
            let mut seen = HashSet::with_capacity(arr.len());
            for (idx, item) in arr.iter().enumerate() {
                let raw = item.as_str().ok_or_else(|| {
                    ToolError::invalid_params(format!(
                        "{tool}: `sections[{idx}]` 必须是字符串，收到 {item}"
                    ))
                })?;
                let matched = RULES_GET_ALLOWED_SECTIONS
                    .iter()
                    .copied()
                    .find(|allowed| *allowed == raw)
                    .ok_or_else(|| {
                        ToolError::invalid_params(format!(
                            "{tool}: `sections[{idx}]` 只接受 writingStyle / antiAi / bookRules / planning，收到 {raw}"
                        ))
                    })?;
                if seen.insert(matched) {
                    deduped.push(matched);
                }
            }
            deduped
        }
    };
    let mut params = json!({ "sections": sections });
    if let Some(compact) = optional_bool(&normalized, tool, "compact")? {
        params["compact"] = json!(compact);
    }
    Ok(StateQuery::new("rules-get").with_params(params))
}

pub(super) fn build_gate_check_mechanical_query(args: &Value) -> Result<StateQuery, ToolError> {
    let tool = "gate.check_mechanical";
    let mut object = normalize_strict_object_args(
        args,
        tool,
        &[
            "draftId",
            "chapter",
            "text",
            "content",
            "chapterNumber",
            "detailLevel",
            "genre",
            "platform",
            "customRedlines",
            "includeSeamCheck",
            "previousChapterContent",
            "characterNames",
            "targetChars",
            "maxIssues",
        ],
        &[],
    )?;
    // Issue #210-1: 统一 `text` / `content` 别名（禁止同时提供两者）。
    if object.contains_key("text") && object.contains_key("content") {
        return Err(ToolError::invalid_params(format!(
            "{tool}: `text` 与 `content` 为同义参数，请勿同时提供"
        )));
    }
    if !object.contains_key("text") {
        if let Some(content_val) = object.remove("content") {
            object.insert("text".to_string(), content_val);
        }
    }

    let source_count = ["draftId", "chapter", "text"]
        .iter()
        .filter(|field| object.contains_key(**field))
        .count();
    let has_chapter_number = object.contains_key("chapterNumber");
    if source_count > 1 || (source_count == 0 && !has_chapter_number) {
        return Err(ToolError::invalid_params(format!(
            "{tool}: 必须且只能提供 `draftId`、`chapter`、`text`（或 `content`）三者之一，或单独提供 `chapterNumber` 定位目标章"
        )));
    }

    let mut params = json!({});
    if let Some(v) = object.get("draftId") {
        let raw = v.as_str().ok_or_else(|| {
            ToolError::invalid_params(format!("{tool}: `draftId` 必须是字符串，收到 {v}"))
        })?;
        let draft_id = validate_draft_id(raw, tool)?;
        params["draftId"] = json!(draft_id);
    } else if let Some(v) = object.get("chapter") {
        let raw = v.as_str().ok_or_else(|| {
            ToolError::invalid_params(format!("{tool}: `chapter` 必须是字符串，收到 {v}"))
        })?;
        let chapter = validate_mechanical_chapter(raw, tool)?;
        params["chapter"] = json!(chapter);
    } else if let Some(v) = object.get("text") {
        let raw = v.as_str().ok_or_else(|| {
            ToolError::invalid_params(format!("{tool}: `text` 必须是字符串，收到 {v}"))
        })?;
        let char_len = raw.chars().count();
        if raw.trim().is_empty() {
            return Err(ToolError::invalid_params(format!(
                "{tool}: `text` 不能为空"
            )));
        }
        if char_len > MECHANICAL_GATE_MAX_TEXT_CHARS {
            return Err(ToolError::invalid_params(format!(
                "{tool}: `text` 长度不能超过 {MECHANICAL_GATE_MAX_TEXT_CHARS} 字符，收到 {char_len}"
            )));
        }
        params["text"] = json!(raw);
    }

    if let Some(v) = object.get("detailLevel") {
        let level = v.as_str().ok_or_else(|| {
            ToolError::invalid_params(format!(
                "{tool}: `detailLevel` 只接受 compact / full，收到 {v}"
            ))
        })?;
        if !matches!(level, "compact" | "full") {
            return Err(ToolError::invalid_params(format!(
                "{tool}: `detailLevel` 只接受 compact / full，收到 {level}"
            )));
        }
        params["detailLevel"] = json!(level);
    }

    let normalized = Value::Object(object);
    apply_gate_check_mechanical_extra_params(&normalized, tool, source_count, &mut params)?;
    Ok(StateQuery::new("gate-check-mechanical").with_params(params))
}

fn apply_gate_check_mechanical_extra_params(
    normalized: &Value,
    tool: &str,
    source_count: usize,
    params: &mut Value,
) -> Result<(), ToolError> {
    if let Some(chapter_number) =
        optional_int_in_range(normalized, tool, "chapterNumber", 1, JS_MAX_SAFE_INTEGER)?
    {
        if source_count == 0 {
            params["chapter"] = json!(chapter_number.to_string());
        }
        params["chapterNumber"] = json!(chapter_number);
    }
    if let Some(v) = normalized.get("genre") {
        let raw = v.as_str().ok_or_else(|| {
            ToolError::invalid_params(format!("{tool}: `genre` 必须是字符串，收到 {v}"))
        })?;
        validate_single_line_str(raw, tool, "genre", 1, 64)?;
        params["genre"] = json!(raw.trim());
    }
    if let Some(platform) = optional_enum_str(
        normalized,
        tool,
        "platform",
        &["tomato", "qidian", "general"],
    )? {
        params["platform"] = json!(platform);
    }
    if let Some(v) = normalized.get("customRedlines") {
        params["customRedlines"] = json!(validate_planning_string_array(
            v,
            tool,
            "customRedlines",
            200,
            128,
            true
        )?);
    }
    if let Some(include_seam) = optional_bool(normalized, tool, "includeSeamCheck")? {
        params["includeSeamCheck"] = json!(include_seam);
    }
    if let Some(v) = normalized.get("previousChapterContent") {
        let raw = v.as_str().ok_or_else(|| {
            ToolError::invalid_params(format!(
                "{tool}: `previousChapterContent` 必须是字符串，收到 {v}"
            ))
        })?;
        validate_multiline_no_nul(
            raw,
            tool,
            "previousChapterContent",
            1,
            MECHANICAL_GATE_MAX_TEXT_CHARS,
        )?;
        params["previousChapterContent"] = json!(raw);
    }
    if let Some(v) = normalized.get("characterNames") {
        params["characterNames"] = json!(validate_planning_string_array(
            v,
            tool,
            "characterNames",
            100,
            80,
            true
        )?);
    }
    if let Some(target_chars) = optional_int_in_range(normalized, tool, "targetChars", 1, 100_000)?
    {
        params["targetChars"] = json!(target_chars);
    }
    if let Some(max_issues) = optional_int_in_range(
        normalized,
        tool,
        "maxIssues",
        1,
        MECHANICAL_GATE_MAX_ISSUES_UPPER,
    )? {
        params["maxIssues"] = json!(max_issues);
    }
    Ok(())
}

/// `draft.list` —— 列出当前项目的待审/就绪草稿（只读，零 LLM 调用）。
pub struct DraftListTool;

impl crate::mcp_server::registry::McpTool for DraftListTool {
    fn name(&self) -> &'static str {
        "draft.list"
    }

    fn description(&self) -> &'static str {
        "List chapter drafts in the current project's draft area (.qm-drafts) with optional status/chapterNumber filtering, limit/offset pagination, and includeBody (default false, frontmatter only). Read-only, zero LLM calls."
    }

    fn input_schema(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "status": {
                    "type": "string",
                    "enum": DRAFT_LIST_ALLOWED_STATUSES,
                    "description": "Draft status filter"
                },
                "chapterNumber": {
                    "type": "integer",
                    "minimum": 1,
                    "maximum": ATOMIC_READ_MAX_CHAPTER,
                    "description": "Chapter number filter"
                },
                "limit": {
                    "type": "integer",
                    "minimum": 1,
                    "maximum": DRAFT_LIST_MAX_LIMIT,
                    "description": "Max drafts"
                },
                "offset": {
                    "type": "integer",
                    "minimum": 0,
                    "maximum": JS_MAX_SAFE_INTEGER,
                    "description": "Pagination offset (default 0)"
                },
                "includeBody": {
                    "type": "boolean",
                    "description": "Include prose body (default false: frontmatter only)"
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
            let query = build_draft_list_query(args)?;
            ctx.bridge_query(query).await
        })
    }
}

/// `draft.read` —— 按行窗口只读某个草稿正文（零 LLM 调用）。
pub struct DraftReadTool;

impl crate::mcp_server::registry::McpTool for DraftReadTool {
    fn name(&self) -> &'static str {
        "draft.read"
    }

    fn description(&self) -> &'static str {
        "Read one draft's text by draftId. Returns at most `limit` lines (default 200, max 2000) starting at 0-based `offset` (default 0). Read-only, zero LLM calls."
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
                    "description": "Draft ID returned by draft.list or chapter.write"
                },
                "offset": {
                    "type": "integer",
                    "minimum": 0,
                    "maximum": JS_MAX_SAFE_INTEGER,
                    "description": "0-based first line (default 0)"
                },
                "limit": {
                    "type": "integer",
                    "minimum": 1,
                    "maximum": DRAFT_READ_MAX_LIMIT,
                    "description": "Max lines to return (default 200)"
                }
            },
            "required": ["draftId"],
            "additionalProperties": false
        })
    }

    fn call<'a>(
        &'a self,
        ctx: &'a ToolContext,
        args: &'a Value,
    ) -> ToolFuture<'a, Result<Value, ToolError>> {
        Box::pin(async move {
            let query = build_draft_read_query(args)?;
            ctx.bridge_query(query).await
        })
    }
}

/// `rules.get` —— 读取当前项目的写作规范/反 AI 规则/书规/规划摘要（只读，零 LLM 调用）。
pub struct RulesGetTool;

impl crate::mcp_server::registry::McpTool for RulesGetTool {
    fn name(&self) -> &'static str {
        "rules.get"
    }

    fn description(&self) -> &'static str {
        "Read active writing rules and planning guidance for the current project. Optional `sections` filters any subset of [writingStyle, antiAi, bookRules, planning] (default: all four); optional `compact` returns condensed rule summaries. Read-only, zero LLM calls."
    }

    fn input_schema(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "sections": {
                    "type": "array",
                    "minItems": 1,
                    "maxItems": RULES_GET_MAX_SECTIONS,
                    "items": {
                        "type": "string",
                        "enum": RULES_GET_ALLOWED_SECTIONS
                    },
                    "description": "Rule sections to fetch (default: all four)"
                },
                "compact": {
                    "type": "boolean",
                    "description": "When true, return condensed rule summaries optimized for low-token prompt injection"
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
            let query = build_rules_get_query(args)?;
            ctx.bridge_query(query).await
        })
    }
}

/// `gate.check_mechanical` —— 对草稿/章节/纯文本执行零 LLM 机械门控检查（只读）。
pub struct GateCheckMechanicalTool;

impl crate::mcp_server::registry::McpTool for GateCheckMechanicalTool {
    fn name(&self) -> &'static str {
        "gate.check_mechanical"
    }

    fn description(&self) -> &'static str {
        "Run deterministic zero-LLM mechanical gate checks covering P0 Continuity preflight + BookRules + P1 Anti-AI patterns and word/line metrics on exactly one of `draftId`, `chapter`, or raw `text`. When passing raw `text`, include `chapterNumber` to activate P0 Continuity preflight checks. Optional `detailLevel` (`compact` | `full`) controls verbosity. Read-only; never modifies chapters, drafts, or memory."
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
                    "description": "Draft ID to check (mutually exclusive with chapter/text)"
                },
                "chapter": {
                    "type": "string",
                    "minLength": 1,
                    "maxLength": MECHANICAL_GATE_MAX_CHAPTER_CHARS,
                    "description": "1-based chapter/filename (mutually exclusive with draftId/text)"
                },
                "text": {
                    "type": "string",
                    "minLength": 1,
                    "maxLength": MECHANICAL_GATE_MAX_TEXT_CHARS,
                    "description": "Inline prose to check (mutually exclusive with draftId/chapter; pass chapterNumber for P0 Continuity)"
                },
                "chapterNumber": {
                    "type": "integer",
                    "minimum": 1,
                    "maximum": JS_MAX_SAFE_INTEGER,
                    "description": "Formal chapter number (activates P0 Continuity for raw text)"
                },
                "detailLevel": {
                    "type": "string",
                    "enum": ["compact", "full"],
                    "description": "Output verbosity"
                },
                "genre": {
                    "type": "string",
                    "minLength": 1,
                    "maxLength": 64,
                    "description": "Genre for pacing/Anti-AI"
                },
                "platform": {
                    "type": "string",
                    "enum": ["tomato", "qidian", "general"],
                    "description": "Platform compliance preset"
                },
                "customRedlines": {
                    "type": "array",
                    "maxItems": 200,
                    "items": { "type": "string", "minLength": 1, "maxLength": 128 },
                    "description": "Custom compliance redlines"
                },
                "includeSeamCheck": {
                    "type": "boolean",
                    "description": "Include seam continuity check"
                },
                "previousChapterContent": {
                    "type": "string",
                    "minLength": 1,
                    "maxLength": MECHANICAL_GATE_MAX_TEXT_CHARS,
                    "description": "Previous chapter text for seam check"
                },
                "characterNames": {
                    "type": "array",
                    "maxItems": 100,
                    "items": { "type": "string", "minLength": 1, "maxLength": 80 },
                    "description": "Character names for continuity"
                },
                "targetChars": {
                    "type": "integer",
                    "minimum": 1,
                    "maximum": 100000,
                    "description": "Target chapter char count"
                },
                "maxIssues": {
                    "type": "integer",
                    "minimum": 1,
                    "maximum": MECHANICAL_GATE_MAX_ISSUES_UPPER,
                    "description": "Max issues in compact mode (default 20)"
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
            let query = build_gate_check_mechanical_query(args)?;
            ctx.bridge_query(query).await
        })
    }
}

pub(super) fn build_draft_diff_query(args: &Value) -> Result<StateQuery, ToolError> {
    let tool = "draft.diff";
    let normalized = Value::Object(normalize_strict_object_args(
        args,
        tool,
        &[
            "baseDraftId",
            "targetDraftId",
            "draftId",
            "chapterNumber",
            "compareToFormal",
            "contextLines",
            "maxHunks",
            "maxChars",
        ],
        &[],
    )?);

    let base_draft_id = match normalized.get("baseDraftId") {
        None => None,
        Some(v) => {
            let raw = v.as_str().ok_or_else(|| {
                ToolError::invalid_params(format!("{tool}: `baseDraftId` 必须是字符串，收到 {v}"))
            })?;
            Some(validate_ascii_id(raw, tool, "baseDraftId")?)
        }
    };
    let target_draft_id = match normalized.get("targetDraftId") {
        None => None,
        Some(v) => {
            let raw = v.as_str().ok_or_else(|| {
                ToolError::invalid_params(format!("{tool}: `targetDraftId` 必须是字符串，收到 {v}"))
            })?;
            Some(validate_ascii_id(raw, tool, "targetDraftId")?)
        }
    };
    let draft_id = match normalized.get("draftId") {
        None => None,
        Some(v) => {
            let raw = v.as_str().ok_or_else(|| {
                ToolError::invalid_params(format!("{tool}: `draftId` 必须是字符串，收到 {v}"))
            })?;
            Some(validate_ascii_id(raw, tool, "draftId")?)
        }
    };
    let chapter_number = optional_int_in_range(
        &normalized,
        tool,
        "chapterNumber",
        1,
        ATOMIC_READ_MAX_CHAPTER,
    )?;
    let compare_to_formal = optional_bool(&normalized, tool, "compareToFormal")?;
    let context_lines = optional_int_in_range(
        &normalized,
        tool,
        "contextLines",
        0,
        DRAFT_DIFF_MAX_CONTEXT_LINES,
    )?;
    let max_hunks = optional_int_in_range(&normalized, tool, "maxHunks", 1, DRAFT_DIFF_MAX_HUNKS)?;
    let max_chars = optional_int_in_range(
        &normalized,
        tool,
        "maxChars",
        DRAFT_DIFF_MIN_MAX_CHARS,
        DRAFT_DIFF_MAX_MAX_CHARS,
    )?;

    let mut params = json!({});
    if base_draft_id.is_some() || target_draft_id.is_some() {
        let (Some(base), Some(target)) = (base_draft_id, target_draft_id) else {
            return Err(ToolError::invalid_params(format!(
                "{tool}: 草稿对比模式必须同时提供 `baseDraftId` 与 `targetDraftId`"
            )));
        };
        if draft_id.is_some() {
            return Err(ToolError::invalid_params(format!(
                "{tool}: `baseDraftId`/`targetDraftId` 与 `draftId` 互斥"
            )));
        }
        if chapter_number.is_some() {
            return Err(ToolError::invalid_params(format!(
                "{tool}: `baseDraftId`/`targetDraftId` 模式下不得传入 `chapterNumber`"
            )));
        }
        if compare_to_formal == Some(true) {
            return Err(ToolError::invalid_params(format!(
                "{tool}: `baseDraftId`/`targetDraftId` 模式下不得设置 `compareToFormal: true`"
            )));
        }
        params["baseDraftId"] = json!(base);
        params["targetDraftId"] = json!(target);
        if compare_to_formal == Some(false) {
            params["compareToFormal"] = json!(false);
        }
    } else if let Some(draft) = draft_id {
        if compare_to_formal == Some(false) {
            return Err(ToolError::invalid_params(format!(
                "{tool}: `draftId` 与正式章对比模式下不得设置 `compareToFormal: false`"
            )));
        }
        params["draftId"] = json!(draft);
        params["compareToFormal"] = json!(true);
        if let Some(ch) = chapter_number {
            params["chapterNumber"] = json!(ch);
        }
    } else {
        return Err(ToolError::invalid_params(format!(
            "{tool}: 必须提供 `baseDraftId`+`targetDraftId`（双草稿对比）或 `draftId`（草稿与正式章对比）"
        )));
    }

    if let Some(lines) = context_lines {
        params["contextLines"] = json!(lines);
    }
    if let Some(hunks) = max_hunks {
        params["maxHunks"] = json!(hunks);
    }
    if let Some(chars) = max_chars {
        params["maxChars"] = json!(chars);
    }

    Ok(StateQuery::new("draft-diff").with_params(params))
}

/// `draft.diff` —— 零 LLM、只读行级草稿差异比对（草稿 vs 草稿，或草稿 vs 正式章）。
pub struct DraftDiffTool;

impl crate::mcp_server::registry::McpTool for DraftDiffTool {
    fn name(&self) -> &'static str {
        "draft.diff"
    }

    fn description(&self) -> &'static str {
        "Zero-LLM read-only Myers line-level diff between two drafts (baseDraftId + targetDraftId) or between a draft and its formal chapter (draftId with optional chapterNumber). Returns bounded unified hunks, line stats, and SHA-256 digests without modifying files."
    }

    fn input_schema(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "baseDraftId": {
                    "type": "string",
                    "minLength": 1,
                    "maxLength": DRAFT_ID_MAX_LEN,
                    "pattern": "^[a-zA-Z0-9_-]{1,128}$",
                    "description": "Base draft ID for draft-vs-draft comparison (must be paired with targetDraftId; mutually exclusive with draftId/chapterNumber/compareToFormal=true)"
                },
                "targetDraftId": {
                    "type": "string",
                    "minLength": 1,
                    "maxLength": DRAFT_ID_MAX_LEN,
                    "pattern": "^[a-zA-Z0-9_-]{1,128}$",
                    "description": "Target draft ID for draft-vs-draft comparison (must be paired with baseDraftId)"
                },
                "draftId": {
                    "type": "string",
                    "minLength": 1,
                    "maxLength": DRAFT_ID_MAX_LEN,
                    "pattern": "^[a-zA-Z0-9_-]{1,128}$",
                    "description": "Draft ID to compare against the corresponding formal chapter (mutually exclusive with baseDraftId/targetDraftId/compareToFormal=false)"
                },
                "chapterNumber": {
                    "type": "integer",
                    "minimum": 1,
                    "maximum": ATOMIC_READ_MAX_CHAPTER,
                    "description": "Optional 1-based formal chapter number override when using draftId mode (1..=100000)"
                },
                "compareToFormal": {
                    "type": "boolean",
                    "description": "Explicitly select draft-vs-formal (true, with draftId) or draft-vs-draft (false, with baseDraftId+targetDraftId)"
                },
                "contextLines": {
                    "type": "integer",
                    "minimum": 0,
                    "maximum": DRAFT_DIFF_MAX_CONTEXT_LINES,
                    "description": "Context lines around each diff hunk (0..=10, default 2)"
                },
                "maxHunks": {
                    "type": "integer",
                    "minimum": 1,
                    "maximum": DRAFT_DIFF_MAX_HUNKS,
                    "description": "Maximum unified diff hunks to return (1..=200, default 50)"
                },
                "maxChars": {
                    "type": "integer",
                    "minimum": DRAFT_DIFF_MIN_MAX_CHARS,
                    "maximum": DRAFT_DIFF_MAX_MAX_CHARS,
                    "description": "Maximum serialized diff character budget (500..=50000, default 16000)"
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
            let query = build_draft_diff_query(args)?;
            ctx.bridge_query(query).await
        })
    }
}

#[cfg(test)]
#[path = "drafts_w3b_tests.rs"]
mod w3b_tests;

#[cfg(test)]
mod issue217_tests {
    use super::*;
    use crate::mcp_server::registry::McpTool;
    use crate::mcp_server::tools::build_registry;

    #[test]
    fn draft_list_schema_and_whitelist_accept_filter_pagination_and_reject_unknown() {
        let schema = DraftListTool.input_schema();
        let props = schema["properties"].as_object().expect("properties object");
        for key in ["status", "chapterNumber", "limit", "offset", "includeBody"] {
            assert!(props.contains_key(key), "draft.list schema missing {key}");
        }
        assert_eq!(schema["additionalProperties"], json!(false));

        let q = build_draft_list_query(&json!({
            "status": "draft",
            "chapterNumber": 12,
            "limit": 20,
            "offset": 5,
            "includeBody": false
        }))
        .expect("valid filter/pagination args");
        assert_eq!(q.op, "draft-list");
        assert_eq!(
            q.params,
            Some(json!({
                "status": "draft",
                "chapterNumber": 12,
                "limit": 20,
                "offset": 5,
                "includeBody": false
            }))
        );

        assert!(build_draft_list_query(&json!({ "status": "unknown" })).is_err());
        assert!(build_draft_list_query(&json!({ "limit": 0 })).is_err());
        assert!(build_draft_list_query(&json!({ "limit": 201 })).is_err());
        assert!(build_draft_list_query(&json!({ "offset": -1 })).is_err());
        assert!(build_draft_list_query(&json!({ "includeBody": "yes" })).is_err());
        assert!(build_draft_list_query(&json!({ "bogus": 1 })).is_err());
    }

    #[test]
    fn gate_check_mechanical_schema_and_whitelist_accept_max_issues_and_keep_registry_len_54() {
        let schema = GateCheckMechanicalTool.input_schema();
        assert!(schema["properties"]["maxIssues"].is_object());
        let q = build_gate_check_mechanical_query(&json!({
            "text": "林渊踏入寒潭。",
            "chapterNumber": 155,
            "detailLevel": "compact",
            "maxIssues": 15
        }))
        .expect("maxIssues accepted");
        assert_eq!(q.params.as_ref().unwrap()["maxIssues"], json!(15));
        assert!(build_gate_check_mechanical_query(&json!({
            "text": "林渊踏入寒潭。",
            "maxIssues": 0
        }))
        .is_err());
        assert!(build_gate_check_mechanical_query(&json!({
            "text": "林渊踏入寒潭。",
            "maxIssues": 201
        }))
        .is_err());

        let reg = build_registry();
        assert_eq!(reg.len(), 54, "top-level MCP tool count must stay 54");
    }
}
