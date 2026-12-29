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
        "[Deprecated: prefer ops.status_dashboard] Current project path plus the read-only projection of .novel/status.json (session status, current chapter, decision gates). Errors if no project is open."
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

/// `context.inspect` —— 只读上下文回读（生效配置 + 选定章来源/窗口/哈希）。
///
/// 默认 **0 次 pack 构建**：只回真实生效配置、章节来源与 review 窗口。
/// 显式 `includePack` / `dimension` 才触发一次生产 `buildContextPack`；
/// embedding/rerank 生效时检索会真出网，故 `allowRetrievalNetwork` 默认 false
/// 并在构建前拒绝，只有显式 true 才按真实配置构建（绝不改写成 disabled）。
///
/// `dimension` 在 schema 里刻意保持 `string` 而不列 enum：六维真源是前端
/// `SIX_REVIEW_DIMENSION_ORDER`，在 Rust 再抄一份枚举就会出现「Rust 列了但生产
/// 没有」/「生产加了但 Rust 漏了」的漂移。非法键由前端真源严格拒绝。
pub struct ContextInspectTool;

/// 与前端 `MAX_PROMPT_PAGE_CHARS` 对齐的单页硬上限。
const CONTEXT_INSPECT_PROMPT_LIMIT_MAX: u64 = 50_000;

impl crate::mcp_server::registry::McpTool for ContextInspectTool {
    fn name(&self) -> &'static str {
        "context.inspect"
    }

    fn description(&self) -> &'static str {
        "Read-only context readback: the effective runtime config (public fields only), the selected chapter's exact source path/size/UTF-8 SHA-256, and the review window. Builds no ContextPack by default; includePack=true returns a full production ContextPack copy and a new opaque inspectionId. Reuse that ID with the same chapter/task/network policy for six dimensions and pages (8 in-memory snapshots, 5-minute TTL; unknown, expired or drifted IDs fail without rebuilding). dimension returns the base production user analysis prompt; runtime skill hook fragments and system prompt are not included. promptOffset/promptLimit use UTF-16 code units. includeChapter=true returns the exact chapter text. Building requires allowRetrievalNetwork=true when embedding/rerank retrieval is enabled because that build really uses the network. Never writes chapter text, drafts, memory, settings or telemetry."
    }

    fn input_schema(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "chapter": {
                    "type": "string",
                    "description": "1-based chapter index (e.g. \"3\") or exact listed filename; never an arbitrary filesystem path"
                },
                "task": {
                    "type": "string",
                    "description": "Caller-supplied frozen task passed to the production builder (default: 六维审查第N章)"
                },
                "inspectionId": {
                    "type": "string",
                    "minLength": 1,
                    "description": "Opaque ID returned by a prior includePack or dimension call. Reuse only with the same chapter, task and allowRetrievalNetwork policy; unknown/expired/drifted IDs are rejected without a new build."
                },
                "includePack": {
                    "type": "boolean",
                    "description": "Return the actual full ContextPack produced by the production builder (default false)"
                },
                "dimension": {
                    "type": "string",
                    "description": "One production six-dimension key: thrill, consistency, pacing, character, continuity, pull. Validated in the WebView against SIX_REVIEW_DIMENSION_ORDER; one dimension per call."
                },
                "includeChapter": {
                    "type": "boolean",
                    "description": "Return the exact chapter text read through the existing Tauri FS (default false)"
                },
                "allowRetrievalNetwork": {
                    "type": "boolean",
                    "description": "Explicit opt-in for a build while embedding/rerank retrieval is enabled (default false: the build is refused before any network call)"
                },
                "promptOffset": {
                    "type": "integer",
                    "minimum": 0,
                    "maximum": JS_MAX_SAFE_INTEGER,
                    "description": "0-based UTF-16 code-unit offset into the frozen base production prompt (default 0)"
                },
                "promptLimit": {
                    "type": "integer",
                    "minimum": 1,
                    "maximum": 50_000,
                    "description": "Page length in UTF-16 code units (default 16000); never changes the review chapter window"
                }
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
            let tool = "context.inspect";
            let allowed_fields = [
                "chapter",
                "task",
                "inspectionId",
                "dimension",
                "includePack",
                "includeChapter",
                "allowRetrievalNetwork",
                "promptOffset",
                "promptLimit",
            ];
            let normalized = Value::Object(normalize_strict_object_args(
                args,
                tool,
                &allowed_fields,
                &["chapter"],
            )?);
            let chapter = require_str(&normalized, tool, "chapter")?;
            let mut params = json!({ "chapter": chapter });

            match normalized.get("task") {
                None => {}
                Some(Value::String(task)) if !task.trim().is_empty() => {
                    params["task"] = json!(task);
                }
                Some(other) => {
                    return Err(ToolError::invalid_params(format!(
                        "{tool}: `task` 必须是非空字符串，收到 {other}"
                    )))
                }
            }
            match normalized.get("dimension") {
                None => {}
                Some(Value::String(dim)) if !dim.trim().is_empty() => {
                    params["dimension"] = json!(dim);
                }
                Some(other) => {
                    return Err(ToolError::invalid_params(format!(
                        "{tool}: `dimension` 必须是非空字符串，收到 {other}"
                    )))
                }
            }
            match normalized.get("inspectionId") {
                None => {}
                Some(Value::String(id)) if !id.trim().is_empty() => {
                    params["inspectionId"] = json!(id);
                }
                Some(other) => {
                    return Err(ToolError::invalid_params(format!(
                        "{tool}: `inspectionId` 必须是非空字符串，收到 {other}"
                    )))
                }
            }

            for field in ["includePack", "includeChapter", "allowRetrievalNetwork"] {
                if let Some(value) = optional_bool(&normalized, tool, field)? {
                    params[field] = json!(value);
                }
            }
            if let Some(offset) =
                optional_int_in_range(&normalized, tool, "promptOffset", 0, JS_MAX_SAFE_INTEGER)?
            {
                params["promptOffset"] = json!(offset);
            }
            if let Some(limit) = optional_int_in_range(
                &normalized,
                tool,
                "promptLimit",
                1,
                CONTEXT_INSPECT_PROMPT_LIMIT_MAX,
            )? {
                params["promptLimit"] = json!(limit);
            }

            let needs_async_build = params.get("includePack").and_then(|v| v.as_bool())
                == Some(true)
                || params.get("dimension").is_some()
                || params.get("inspectionId").is_some();
            if !needs_async_build {
                return ctx
                    .bridge_query(StateQuery::new("context-inspect").with_params(params))
                    .await;
            }
            run_context_inspect_async(
                params,
                CONTEXT_INSPECT_POLL_INTERVAL,
                CONTEXT_INSPECT_MAX_WAIT,
                |query| ctx.bridge_query(query),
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
