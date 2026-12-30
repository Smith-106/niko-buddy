use std::collections::HashSet;

use serde_json::{json, Value};

use crate::mcp_server::registry::ToolError;
use crate::mcp_server::state_bridge::StateQuery;

use super::shared::*;

/// `project.state` —— 当前项目与 `.novel/status.json` 的只读投影。
pub struct ProjectStateTool;

impl crate::mcp_server::registry::McpTool for ProjectStateTool {
    fn name(&self) -> &'static str {
        "project.state"
    }

    fn description(&self) -> &'static str {
        "Current project path plus the read-only projection of .novel/status.json (session status, current chapter, decision gates). Prefer ops.read (action: workbench_overview) for full workbench overview. Errors if no project is open."
    }

    fn input_schema(&self) -> Value {
        json!({ "type": "object", "properties": {}, "additionalProperties": false })
    }

    fn call<'a>(
        &'a self,
        ctx: &'a ToolContext,
        _args: &'a Value,
    ) -> ToolFuture<'a, Result<Value, ToolError>> {
        Box::pin(async move {
            // 桥超时/未打开项目都是「调用成功但没办成」：bridge_query 已把它们标成
            // INTERNAL_ERROR，因此走 200 + isError，客户端不会误以为是参数写错去重试。
            ctx.bridge_query(StateQuery::new("project-state")).await
        })
    }
}

/// `chapter.list` —— 章节文件列表。
pub struct ChapterListTool;

impl crate::mcp_server::registry::McpTool for ChapterListTool {
    fn name(&self) -> &'static str {
        "chapter.list"
    }

    fn description(&self) -> &'static str {
        "List chapter markdown files under <project>/QM/chapters (legacy wiki/chapters), ordered by filename with 1-based index."
    }

    fn input_schema(&self) -> Value {
        json!({ "type": "object", "properties": {}, "additionalProperties": false })
    }

    fn call<'a>(
        &'a self,
        ctx: &'a ToolContext,
        _args: &'a Value,
    ) -> ToolFuture<'a, Result<Value, ToolError>> {
        Box::pin(async move { ctx.bridge_query(StateQuery::new("chapter-list")).await })
    }
}

/// `chapter.read` —— 单章正文，带行窗口。
///
/// 默认只回 200 行：单章动辄上万字，不设窗口会撑爆 MCP 响应（客户端有内容上限，
/// 超了就是一次静默失败）。`truncated` 明确告诉调用方还有没读完的部分。
pub struct ChapterReadTool;

impl crate::mcp_server::registry::McpTool for ChapterReadTool {
    fn name(&self) -> &'static str {
        "chapter.read"
    }

    fn description(&self) -> &'static str {
        "Read one chapter's text by 1-based index or filename. Returns at most `limit` lines (default 200) starting at `offset`; `truncated` says whether more remains."
    }

    fn input_schema(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "chapter": {
                    "type": "string",
                    "description": "1-based chapter index (e.g. \"3\") or filename (e.g. \"chapter-003.md\")"
                },
                "offset": { "type": "integer", "minimum": 0, "maximum": JS_MAX_SAFE_INTEGER, "description": "0-based first line (default 0)" },
                "limit": { "type": "integer", "minimum": 1, "maximum": DRAFT_READ_MAX_LIMIT, "description": "Max lines to return (default 200)" }
            },
            "required": ["chapter"],
            "additionalProperties": false
        })
    }

    fn call<'a>(
        &'a self,
        ctx: &'a ToolContext,
        args: &'a Value,
    ) -> ToolFuture<'a, Result<Value, ToolError>> {
        Box::pin(async move {
            let chapter = args
                .get("chapter")
                .and_then(|v| v.as_str())
                .ok_or_else(|| {
                    ToolError::invalid_params("chapter.read requires string argument `chapter`")
                })?;
            if chapter.trim().is_empty() {
                return Err(ToolError::invalid_params("`chapter` must not be empty"));
            }
            let offset =
                optional_int_in_range(args, "chapter.read", "offset", 0, JS_MAX_SAFE_INTEGER)?;
            let limit =
                optional_int_in_range(args, "chapter.read", "limit", 1, DRAFT_READ_MAX_LIMIT)?;
            ctx.bridge_query(
                StateQuery::with_path("chapter-read", chapter).with_window(offset, limit),
            )
            .await
        })
    }
}

pub(super) fn build_chapter_search_query(args: &Value) -> Result<StateQuery, ToolError> {
    let tool = "chapter.search";
    let normalized = Value::Object(normalize_strict_object_args(
        args,
        tool,
        &[
            "query",
            "scope",
            "chapterStart",
            "chapterEnd",
            "limit",
            "contextChars",
        ],
        &["query"],
    )?);
    let query_raw = normalized
        .get("query")
        .and_then(Value::as_str)
        .ok_or_else(|| ToolError::invalid_params(format!("{tool}: 缺少字符串参数 `query`")))?;
    let query_str =
        validate_single_line_str(query_raw, tool, "query", 1, CHAPTER_SEARCH_MAX_QUERY_CHARS)?;

    let chapter_start = optional_int_in_range(
        &normalized,
        tool,
        "chapterStart",
        1,
        ATOMIC_READ_MAX_CHAPTER,
    )?;
    let chapter_end =
        optional_int_in_range(&normalized, tool, "chapterEnd", 1, ATOMIC_READ_MAX_CHAPTER)?;
    if let (Some(start), Some(end)) = (chapter_start, chapter_end) {
        if start > end {
            return Err(ToolError::invalid_params(format!(
                "{tool}: `chapterStart` ({start}) 不能大于 `chapterEnd` ({end})"
            )));
        }
    }

    let mut params = json!({ "query": query_str });
    if let Some(scope) = optional_enum_str(&normalized, tool, "scope", &CHAPTER_SEARCH_SCOPE_ENUM)?
    {
        params["scope"] = json!(scope);
    }
    if let Some(start) = chapter_start {
        params["chapterStart"] = json!(start);
    }
    if let Some(end) = chapter_end {
        params["chapterEnd"] = json!(end);
    }
    if let Some(limit) =
        optional_int_in_range(&normalized, tool, "limit", 1, CHAPTER_SEARCH_MAX_LIMIT)?
    {
        params["limit"] = json!(limit);
    }
    if let Some(ctx_chars) = optional_int_in_range(
        &normalized,
        tool,
        "contextChars",
        CHAPTER_SEARCH_MIN_CONTEXT_CHARS,
        CHAPTER_SEARCH_MAX_CONTEXT_CHARS,
    )? {
        params["contextChars"] = json!(ctx_chars);
    }
    Ok(StateQuery::new("chapter-search").with_params(params))
}

/// `chapter.search` —— 跨章节/实体/大纲/记忆/草稿的只读全文检索（零 LLM 调用）。
pub struct ChapterSearchTool;

impl crate::mcp_server::registry::McpTool for ChapterSearchTool {
    fn name(&self) -> &'static str {
        "chapter.search"
    }

    fn description(&self) -> &'static str {
        "Read-only full-text search across project chapters (or entities, outlines, memory, drafts, or all scopes) with optional chapter range and context snippets. Zero LLM calls; never modifies project files."
    }

    fn input_schema(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "query": {
                    "type": "string",
                    "minLength": 1,
                    "maxLength": CHAPTER_SEARCH_MAX_QUERY_CHARS,
                    "description": "Required search query (1..=256 chars, non-empty single-line, no control chars)"
                },
                "scope": {
                    "type": "string",
                    "enum": CHAPTER_SEARCH_SCOPE_ENUM,
                    "description": "Search scope: chapters | all | entities | outlines | memory | drafts"
                },
                "chapterStart": {
                    "type": "integer",
                    "minimum": 1,
                    "maximum": ATOMIC_READ_MAX_CHAPTER,
                    "description": "Optional inclusive 1-based start chapter number (1..=100000)"
                },
                "chapterEnd": {
                    "type": "integer",
                    "minimum": 1,
                    "maximum": ATOMIC_READ_MAX_CHAPTER,
                    "description": "Optional inclusive 1-based end chapter number (1..=100000; >= chapterStart when both given)"
                },
                "limit": {
                    "type": "integer",
                    "minimum": 1,
                    "maximum": CHAPTER_SEARCH_MAX_LIMIT,
                    "description": "Maximum matches to return (1..=50)"
                },
                "contextChars": {
                    "type": "integer",
                    "minimum": CHAPTER_SEARCH_MIN_CONTEXT_CHARS,
                    "maximum": CHAPTER_SEARCH_MAX_CONTEXT_CHARS,
                    "description": "Context snippet window around each hit in characters (40..=400)"
                }
            },
            "required": ["query"],
            "additionalProperties": false
        })
    }

    fn call<'a>(
        &'a self,
        ctx: &'a ToolContext,
        args: &'a Value,
    ) -> ToolFuture<'a, Result<Value, ToolError>> {
        Box::pin(async move {
            let query = build_chapter_search_query(args)?;
            ctx.bridge_query(query).await
        })
    }
}

pub(super) fn build_audit_longform_health_query(args: &Value) -> Result<StateQuery, ToolError> {
    let tool = "audit.longform_health";
    let normalized = Value::Object(normalize_strict_object_args(
        args,
        tool,
        &[
            "currentChapter",
            "chapterStart",
            "chapterEnd",
            "volume",
            "sections",
            "topK",
            "includeDetails",
            "emotionBreakerThreshold",
        ],
        &[],
    )?);

    let current_chapter = optional_int_in_range(
        &normalized,
        tool,
        "currentChapter",
        1,
        ATOMIC_READ_MAX_CHAPTER,
    )?;
    let chapter_start = optional_int_in_range(
        &normalized,
        tool,
        "chapterStart",
        1,
        ATOMIC_READ_MAX_CHAPTER,
    )?;
    let chapter_end =
        optional_int_in_range(&normalized, tool, "chapterEnd", 1, ATOMIC_READ_MAX_CHAPTER)?;
    let volume = optional_int_in_range(&normalized, tool, "volume", 1, OUTLINE_READ_MAX_VOLUME)?;

    if volume.is_some() && (chapter_start.is_some() || chapter_end.is_some()) {
        return Err(ToolError::invalid_params(format!(
            "{tool}: `volume` 与 `chapterStart`/`chapterEnd` 互斥"
        )));
    }
    if let (Some(start), Some(end)) = (chapter_start, chapter_end) {
        if start > end {
            return Err(ToolError::invalid_params(format!(
                "{tool}: `chapterStart` ({start}) 不能大于 `chapterEnd` ({end})"
            )));
        }
    }

    let mut params = json!({});
    if let Some(ch) = current_chapter {
        params["currentChapter"] = json!(ch);
    }
    if let Some(start) = chapter_start {
        params["chapterStart"] = json!(start);
    }
    if let Some(end) = chapter_end {
        params["chapterEnd"] = json!(end);
    }
    if let Some(vol) = volume {
        params["volume"] = json!(vol);
    }
    if let Some(v) = normalized.get("sections") {
        let arr = v.as_array().ok_or_else(|| {
            ToolError::invalid_params(format!("{tool}: `sections` 必须是非空数组"))
        })?;
        if arr.is_empty() {
            return Err(ToolError::invalid_params(format!(
                "{tool}: `sections` 不能为空数组"
            )));
        }
        if arr.len() > AUDIT_LONGFORM_HEALTH_SECTIONS.len() {
            return Err(ToolError::invalid_params(format!(
                "{tool}: `sections` 最多包含 {} 项，收到 {}",
                AUDIT_LONGFORM_HEALTH_SECTIONS.len(),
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
            let matched = AUDIT_LONGFORM_HEALTH_SECTIONS
                .iter()
                .copied()
                .find(|allowed| *allowed == raw)
                .ok_or_else(|| {
                    ToolError::invalid_params(format!(
                        "{tool}: `sections[{idx}]` 只接受 {}，收到 {raw}",
                        AUDIT_LONGFORM_HEALTH_SECTIONS.join(" / ")
                    ))
                })?;
            if seen.insert(matched) {
                deduped.push(matched);
            }
        }
        params["sections"] = json!(deduped);
    }
    if let Some(top_k) = optional_int_in_range(
        &normalized,
        tool,
        "topK",
        1,
        AUDIT_LONGFORM_HEALTH_MAX_TOP_K,
    )? {
        params["topK"] = json!(top_k);
    }
    if let Some(details) = optional_bool(&normalized, tool, "includeDetails")? {
        params["includeDetails"] = json!(details);
    }
    if let Some(threshold) = optional_finite_f64_in_range(
        &normalized,
        tool,
        "emotionBreakerThreshold",
        AUDIT_LONGFORM_HEALTH_MIN_BREAKER,
        AUDIT_LONGFORM_HEALTH_MAX_BREAKER,
    )? {
        let normalized_threshold = if threshold == 0.0 { 0.0 } else { threshold };
        params["emotionBreakerThreshold"] = json!(normalized_threshold);
    }

    Ok(StateQuery::new("audit-longform-health").with_params(params))
}

/// `audit.longform_health` —— 零 LLM、只读长篇健康诊断（伏笔债 / 追读债 / 情绪熔断 / 草稿队列 / 正典风险）。
pub struct AuditLongformHealthTool;

impl crate::mcp_server::registry::McpTool for AuditLongformHealthTool {
    fn name(&self) -> &'static str {
        "audit.longform_health"
    }

    fn description(&self) -> &'static str {
        "Zero-LLM read-only long-form novel health audit aggregating foreshadowing debt, chase/subplot debt, emotion circuit-breaker trends, pending draft queue status, and deterministic P0 canon risks across a book, volume, or chapter window. Never writes to disk."
    }

    fn input_schema(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "currentChapter": {
                    "type": "integer",
                    "minimum": 1,
                    "maximum": ATOMIC_READ_MAX_CHAPTER,
                    "description": "Optional 1-based reference chapter number for overdue debt calculation (1..=100000)"
                },
                "chapterStart": {
                    "type": "integer",
                    "minimum": 1,
                    "maximum": ATOMIC_READ_MAX_CHAPTER,
                    "description": "Optional inclusive 1-based window start chapter (1..=100000; mutually exclusive with volume; <= chapterEnd)"
                },
                "chapterEnd": {
                    "type": "integer",
                    "minimum": 1,
                    "maximum": ATOMIC_READ_MAX_CHAPTER,
                    "description": "Optional inclusive 1-based window end chapter (1..=100000; mutually exclusive with volume)"
                },
                "volume": {
                    "type": "integer",
                    "minimum": 1,
                    "maximum": OUTLINE_READ_MAX_VOLUME,
                    "description": "Optional 1-based volume number filter (1..=1000; mutually exclusive with chapterStart/chapterEnd)"
                },
                "sections": {
                    "type": "array",
                    "minItems": 1,
                    "maxItems": AUDIT_LONGFORM_HEALTH_SECTIONS.len(),
                    "uniqueItems": true,
                    "items": {
                        "type": "string",
                        "enum": AUDIT_LONGFORM_HEALTH_SECTIONS
                    },
                    "description": "Optional subset of diagnostic sections: foreshadowing, chaseDebt, emotion, drafts, canonRisk (default all 5)"
                },
                "topK": {
                    "type": "integer",
                    "minimum": 1,
                    "maximum": AUDIT_LONGFORM_HEALTH_MAX_TOP_K,
                    "description": "Maximum top findings per section (1..=50, default 10)"
                },
                "includeDetails": {
                    "type": "boolean",
                    "description": "Include per-item diagnostic details alongside aggregate counters (default false)"
                },
                "emotionBreakerThreshold": {
                    "type": "number",
                    "minimum": AUDIT_LONGFORM_HEALTH_MIN_BREAKER,
                    "maximum": AUDIT_LONGFORM_HEALTH_MAX_BREAKER,
                    "description": "Finite emotion circuit-breaker threshold in [-10.0, 0.0] (default -0.6)"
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
            let query = build_audit_longform_health_query(args)?;
            ctx.bridge_query(query).await
        })
    }
}

#[cfg(test)]
#[path = "read_novel_w3c5_tests.rs"]
mod w3c5_tests;
