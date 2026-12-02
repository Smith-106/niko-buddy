use serde_json::{json, Value};
use tauri::Manager;

use crate::mcp_server::registry::ToolError;

use super::shared::*;

/// `canon.query` —— 复用既有 `canon_query_impl` 读 canon 边。
///
/// **参数是真实的 `CanonEdgeFilter` 形状，不是自由文本 `q`。** 任务描述写的
/// `canon.query(q)` 是简写；canon 的过滤维度是认知轴（known_by）/世界时态
/// （valid_at_chapter）/谓词/端点/类别/模态，没有「全文搜索」这一维。凭空把 q
/// 映射成 entity_ids 或 predicates 就是编造数据语义——那会让调用方以为自己在做
/// 全文检索，实际只做了精确匹配。因此这里暴露真实字段，让过滤语义与存储一致。
pub struct CanonQueryTool;

pub(super) fn parse_canon_query_filter(
    args: &Value,
) -> Result<crate::canon::types_query::CanonEdgeFilter, ToolError> {
    let filter_value = args
        .get("filter")
        .filter(|v| !v.is_null())
        .cloned()
        .unwrap_or_else(|| json!({}));
    serde_json::from_value(filter_value)
        .map_err(|e| ToolError::invalid_params(format!("`filter` is invalid: {e}")))
}

impl crate::mcp_server::registry::McpTool for CanonQueryTool {
    fn name(&self) -> &'static str {
        "canon.query"
    }

    fn description(&self) -> &'static str {
        "Query canon edges of the current project. `filter` accepts the real CanonEdgeFilter fields: knownBy, validAtChapter, includeInvalidated, edgeKinds, modalities, predicates, entityIds, archived, limit, offset."
    }

    fn input_schema(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "filter": {
                    "type": "object",
                    "description": "CanonEdgeFilter fields; omit for all non-archived edges",
                    "properties": {
                        "knownBy": { "type": "string" },
                        "validAtChapter": { "type": "integer" },
                        "includeInvalidated": { "type": "boolean" },
                        "maxRecordedRevision": { "type": "integer", "minimum": 0 },
                        "edgeKinds": { "type": "array", "items": { "type": "string" } },
                        "modalities": { "type": "array", "items": { "type": "string" } },
                        "predicates": { "type": "array", "items": { "type": "string" } },
                        "entityIds": { "type": "array", "items": { "type": "string" } },
                        "archived": { "type": "boolean" },
                        "limit": { "type": "integer", "minimum": 1 },
                        "offset": { "type": "integer", "minimum": 0 }
                    },
                    "additionalProperties": false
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
            use crate::canon::commands::CanonCommandState;
            use crate::canon::commands_core::canon_query_impl;

            let filter = parse_canon_query_filter(args)?;
            let app = ctx.app()?.clone();
            let project_path = ctx.project_path().await?;

            let state = app.state::<CanonCommandState>();
            let response = canon_query_impl(&state, project_path, filter)
                .await
                .map_err(|e| ToolError {
                    code: crate::mcp_server::protocol::INTERNAL_ERROR,
                    message: e,
                })?;
            serde_json::to_value(response).map_err(|e| ToolError::internal(e.to_string()))
        })
    }
}

pub(super) const CANON_POV_MAX_CHARS: usize = 128;
const CANON_READ_DEFAULT_LIMIT: usize = 50;
const CANON_READ_MAX_LIMIT: u64 = 200;
const CANON_READ_MAX_OFFSET: u64 = 100_000;
const CANON_READ_MAX_CHAPTER: u64 = 100_000;

#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct ParsedCanonFactsKnownByArgs {
    pub(super) pov: String,
    pub(super) at_chapter: Option<i32>,
    pub(super) include_invalidated: Option<bool>,
    pub(super) offset: Option<usize>,
    pub(super) limit: Option<usize>,
}

pub(super) fn parse_canon_facts_known_by_args(
    args: &Value,
) -> Result<ParsedCanonFactsKnownByArgs, ToolError> {
    let tool = "canon.facts_known_by";
    let normalized = Value::Object(normalize_strict_object_args(
        args,
        tool,
        &["pov", "atChapter", "includeInvalidated", "offset", "limit"],
        &["pov"],
    )?);

    let raw_pov = match normalized.get("pov") {
        Some(v) => v.as_str().ok_or_else(|| {
            ToolError::invalid_params(format!("{tool}: `pov` 必须是字符串，收到 {v}"))
        })?,
        None => {
            return Err(ToolError::invalid_params(format!(
                "{tool}: 缺少必填字符串参数 `pov`"
            )))
        }
    };
    let valid_pov = validate_single_line_str(raw_pov, tool, "pov", 1, CANON_POV_MAX_CHARS)?;
    let pov = valid_pov.trim().to_string();

    let at_chapter =
        optional_int_in_range(&normalized, tool, "atChapter", 1, CANON_READ_MAX_CHAPTER)?
            .map(|n| n as i32);
    let include_invalidated = optional_bool(&normalized, tool, "includeInvalidated")?;
    let offset = optional_int_in_range(&normalized, tool, "offset", 0, CANON_READ_MAX_OFFSET)?
        .map(|n| n as usize);
    let limit = Some(
        optional_int_in_range(&normalized, tool, "limit", 1, CANON_READ_MAX_LIMIT)?
            .map(|n| n as usize)
            .unwrap_or(CANON_READ_DEFAULT_LIMIT),
    );

    Ok(ParsedCanonFactsKnownByArgs {
        pov,
        at_chapter,
        include_invalidated,
        offset,
        limit,
    })
}

/// `canon.facts_known_by` —— 严格只读 POV 认知轴事实查询（直调 Rust `canon_facts_known_by_impl`）。
pub struct CanonFactsKnownByTool;

impl crate::mcp_server::registry::McpTool for CanonFactsKnownByTool {
    fn name(&self) -> &'static str {
        "canon.facts_known_by"
    }

    fn description(&self) -> &'static str {
        "Zero-LLM read-only query returning canon edges known by a specific POV character (strictly isolates facts unknown to that POV), optionally filtered at a world chapter number with pagination. Direct Rust CanonStore read; never writes to disk."
    }

    fn input_schema(&self) -> Value {
        json!({
            "type": "object",
            "required": ["pov"],
            "properties": {
                "pov": {
                    "type": "string",
                    "minLength": 1,
                    "maxLength": CANON_POV_MAX_CHARS,
                    "description": "Required non-empty single-line POV character identifier (1..=128 characters)"
                },
                "atChapter": {
                    "type": "integer",
                    "minimum": 1,
                    "maximum": CANON_READ_MAX_CHAPTER,
                    "description": "Optional 1-based world chapter number (validAtChapter, 1..=100000)"
                },
                "includeInvalidated": {
                    "type": "boolean",
                    "description": "Include invalidated/superseded canon edges (default false)"
                },
                "offset": {
                    "type": "integer",
                    "minimum": 0,
                    "maximum": CANON_READ_MAX_OFFSET,
                    "description": "Optional pagination offset (0..=100000, default 0)"
                },
                "limit": {
                    "type": "integer",
                    "minimum": 1,
                    "maximum": CANON_READ_MAX_LIMIT,
                    "description": format!("Optional page size limit (1..={CANON_READ_MAX_LIMIT}, default {CANON_READ_DEFAULT_LIMIT})")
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
            use crate::canon::commands::CanonCommandState;
            use crate::canon::commands_core::canon_facts_known_by_impl;

            let parsed = parse_canon_facts_known_by_args(args)?;
            let app = ctx.app()?.clone();
            let project_path = ctx.project_path().await?;

            let state = app.state::<CanonCommandState>();
            let response = canon_facts_known_by_impl(
                &state,
                project_path,
                parsed.pov,
                parsed.at_chapter,
                parsed.include_invalidated,
                parsed.offset,
                parsed.limit,
            )
            .await
            .map_err(|e| ToolError {
                code: crate::mcp_server::protocol::INTERNAL_ERROR,
                message: e,
            })?;
            serde_json::to_value(response).map_err(|e| ToolError::internal(e.to_string()))
        })
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct ParsedCanonEpisodesArgs {
    pub(super) chapter_number: i32,
    pub(super) offset: Option<usize>,
    pub(super) limit: Option<usize>,
}

pub(super) fn parse_canon_episodes_args(
    args: &Value,
) -> Result<ParsedCanonEpisodesArgs, ToolError> {
    let tool = "canon.episodes";
    let normalized = Value::Object(normalize_strict_object_args(
        args,
        tool,
        &["chapterNumber", "offset", "limit"],
        &["chapterNumber"],
    )?);

    let chapter_number = match normalized.get("chapterNumber") {
        Some(v) => match v.as_u64() {
            Some(n) if (1..=CANON_READ_MAX_CHAPTER).contains(&n) => n as i32,
            _ => {
                return Err(ToolError::invalid_params(format!(
                    "{tool}: `chapterNumber` 必须是 1..={CANON_READ_MAX_CHAPTER} 的整数，收到 {v}"
                )))
            }
        },
        None => {
            return Err(ToolError::invalid_params(format!(
                "{tool}: 缺少必填整数参数 `chapterNumber`"
            )))
        }
    };
    let offset = optional_int_in_range(&normalized, tool, "offset", 0, CANON_READ_MAX_OFFSET)?
        .map(|n| n as usize);
    let limit = Some(
        optional_int_in_range(&normalized, tool, "limit", 1, CANON_READ_MAX_LIMIT)?
            .map(|n| n as usize)
            .unwrap_or(CANON_READ_DEFAULT_LIMIT),
    );

    Ok(ParsedCanonEpisodesArgs {
        chapter_number,
        offset,
        limit,
    })
}

/// `canon.episodes` —— 严格只读按章节查询 Canon Episodes（直调 Rust `canon_query_episodes_impl`）。
pub struct CanonEpisodesTool;

impl crate::mcp_server::registry::McpTool for CanonEpisodesTool {
    fn name(&self) -> &'static str {
        "canon.episodes"
    }

    fn description(&self) -> &'static str {
        "Zero-LLM read-only query returning ingested canon episode provenance rows for a specific 1-based chapter number with pagination. Direct Rust CanonStore read; never writes to disk."
    }

    fn input_schema(&self) -> Value {
        json!({
            "type": "object",
            "required": ["chapterNumber"],
            "properties": {
                "chapterNumber": {
                    "type": "integer",
                    "minimum": 1,
                    "maximum": CANON_READ_MAX_CHAPTER,
                    "description": "Required 1-based chapter number to query ingested canon episodes (1..=100000)"
                },
                "offset": {
                    "type": "integer",
                    "minimum": 0,
                    "maximum": CANON_READ_MAX_OFFSET,
                    "description": "Optional pagination offset (0..=100000, default 0)"
                },
                "limit": {
                    "type": "integer",
                    "minimum": 1,
                    "maximum": CANON_READ_MAX_LIMIT,
                    "description": format!("Optional page size limit (1..={CANON_READ_MAX_LIMIT}, default {CANON_READ_DEFAULT_LIMIT})")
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
            use crate::canon::commands::CanonCommandState;
            use crate::canon::commands_core::canon_query_episodes_impl;

            let parsed = parse_canon_episodes_args(args)?;
            let app = ctx.app()?.clone();
            let project_path = ctx.project_path().await?;

            let state = app.state::<CanonCommandState>();
            let response = canon_query_episodes_impl(
                &state,
                project_path,
                parsed.chapter_number,
                parsed.offset,
                parsed.limit,
            )
            .await
            .map_err(|e| ToolError {
                code: crate::mcp_server::protocol::INTERNAL_ERROR,
                message: e,
            })?;
            serde_json::to_value(response).map_err(|e| ToolError::internal(e.to_string()))
        })
    }
}
