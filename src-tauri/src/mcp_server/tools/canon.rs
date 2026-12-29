use serde_json::{json, Value};

use crate::err_ctx::ResultCtxExt;
use crate::mcp_server::registry::ToolError;
use crate::mcp_server::{ToolOptionCtxExt, ToolResultCtxExt};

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
    serde_json::from_value(filter_value).tool_invalid("`filter` is invalid")
}

async fn execute_canon_query_parsed(
    ctx: &ToolContext,
    filter: crate::canon::types_query::CanonEdgeFilter,
    state: &crate::canon::commands::CanonCommandState,
) -> Result<Value, ToolError> {
    let project_path = ctx.project_path().await?;
    let response = crate::canon::commands_core::canon_query_impl(state, project_path, filter)
        .await
        .map_err(ToolError::internal)?;
    serde_json::to_value(response)
        .ctx_str()
        .map_err(ToolError::internal)
}

async fn execute_canon_facts_known_by_parsed(
    ctx: &ToolContext,
    parsed: ParsedCanonFactsKnownByArgs,
    state: &crate::canon::commands::CanonCommandState,
) -> Result<Value, ToolError> {
    let project_path = ctx.project_path().await?;
    let response = crate::canon::commands_core::canon_facts_known_by_impl(
        state,
        project_path,
        parsed.pov,
        parsed.at_chapter,
        parsed.include_invalidated,
        parsed.offset,
        parsed.limit,
    )
    .await
    .map_err(ToolError::internal)?;
    serde_json::to_value(response)
        .ctx_str()
        .map_err(ToolError::internal)
}

async fn execute_canon_episodes_parsed(
    ctx: &ToolContext,
    parsed: ParsedCanonEpisodesArgs,
    state: &crate::canon::commands::CanonCommandState,
) -> Result<Value, ToolError> {
    let project_path = ctx.project_path().await?;
    let response = crate::canon::commands_core::canon_query_episodes_impl(
        state,
        project_path,
        parsed.chapter_number,
        parsed.offset,
        parsed.limit,
    )
    .await
    .map_err(ToolError::internal)?;
    serde_json::to_value(response)
        .ctx_str()
        .map_err(ToolError::internal)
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
            let filter = parse_canon_query_filter(args)?;
            let state = ctx.canon_state()?;
            execute_canon_query_parsed(ctx, filter, state).await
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
        Some(v) => v
            .as_str()
            .ok_or_invalid_fmt(format_args!("{tool}: `pov` 必须是字符串，收到 {v}"))?,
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
            let parsed = parse_canon_facts_known_by_args(args)?;
            let state = ctx.canon_state()?;
            execute_canon_facts_known_by_parsed(ctx, parsed, state).await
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
            let parsed = parse_canon_episodes_args(args)?;
            let state = ctx.canon_state()?;
            execute_canon_episodes_parsed(ctx, parsed, state).await
        })
    }
}

/// `canon.ingest_episode` —— Full 权限正式摄取 Canon Episode（直调 Rust `canon_ingest_episode_impl` + C-008 审计）。
pub struct CanonIngestEpisodeTool;

impl crate::mcp_server::registry::McpTool for CanonIngestEpisodeTool {
    fn name(&self) -> &'static str {
        "canon.ingest_episode"
    }

    fn description(&self) -> &'static str {
        "Idempotently ingest a formal CanonEpisode into the project's Rust CanonStore (deduped by chapter_number + digest, bumps canon revision). Requires full scope (hidden from Reviewer) and always appends an audit record."
    }

    fn input_schema(&self) -> Value {
        with_lease_schema_properties(json!({
            "type": "object",
            "required": ["episode"],
            "properties": {
                "episode": {
                    "type": "object",
                    "required": ["id", "chapter_number", "entity_id"],
                    "description": "CanonEpisode payload (id, chapter_number, entity_id, digest, summary, narrative_stage, beat_hits, tension_curve, arc_closure, etc.)"
                }
            },
            "additionalProperties": false
        }))
    }

    fn required_scope(&self) -> crate::mcp_server::session::SessionScope {
        crate::mcp_server::session::SessionScope::Full
    }

    fn call<'a>(
        &'a self,
        ctx: &'a ToolContext,
        args: &'a Value,
    ) -> ToolFuture<'a, Result<Value, ToolError>> {
        Box::pin(async move {
            let normalized = normalize_strict_lease_object_args(
                args,
                "canon.ingest_episode",
                &["episode"],
                &["episode"],
            )?;
            let episode_val = normalized
                .get("episode")
                .cloned()
                .ok_or_else(|| ToolError::invalid_params("canon.ingest_episode: 缺少 `episode`"))?;
            let episode: crate::canon::types::CanonEpisode =
                serde_json::from_value(episode_val).tool_invalid("`episode` is invalid")?;
            let state = ctx.canon_state()?;
            let project_path = ctx.project_path().await?;
            let target_label =
                format!("canon.episode:ch-{}:{}", episode.chapter_number, episode.id);
            let req_digest = crate::mcp_server::writes::sha256_hex(
                serde_json::to_string(&episode)
                    .unwrap_or_default()
                    .as_bytes(),
            );
            let pp_audit = project_path.clone();
            let lbl_audit = target_label.clone();
            let dig_audit = req_digest.clone();
            tokio::task::spawn_blocking(move || {
                super::formal_commit::append_formal_commit_audit(
                    &pp_audit,
                    "canon.ingest_episode",
                    "canon_write_intent",
                    &lbl_audit,
                    "canon",
                    &dig_audit,
                )
            })
            .await
            .map_err(|e| {
                ToolError::internal(format!("canon.ingest_episode 审计线程异常: {e}"))
            })??;

            let response = crate::canon::commands_core::canon_ingest_episode_impl(
                state,
                project_path.clone(),
                episode,
            )
            .await
            .map_err(ToolError::internal)?;
            let out = serde_json::to_value(response)
                .ctx_str()
                .map_err(ToolError::internal)?;
            let res_digest = crate::mcp_server::writes::sha256_hex(
                serde_json::to_string(&out).unwrap_or_default().as_bytes(),
            );
            tokio::task::spawn_blocking(move || {
                super::formal_commit::append_formal_commit_audit(
                    &project_path,
                    "canon.ingest_episode",
                    "canon_write",
                    &target_label,
                    &req_digest,
                    &res_digest,
                )
            })
            .await
            .map_err(|e| {
                ToolError::internal(format!("canon.ingest_episode 审计线程异常: {e}"))
            })??;
            Ok(out)
        })
    }
}

/// `canon.upsert_entities` —— Full 权限批量写入/更新正式 Canon 实体（直调 Rust `canon_upsert_entities_impl` + C-008 审计）。
pub struct CanonUpsertEntitiesTool;

impl crate::mcp_server::registry::McpTool for CanonUpsertEntitiesTool {
    fn name(&self) -> &'static str {
        "canon.upsert_entities"
    }

    fn description(&self) -> &'static str {
        "Upsert one or more formal CanonEntity records into the project's Rust CanonStore (last-write-wins by id, bumps canon revision). Requires full scope (hidden from Reviewer) and always appends an audit record."
    }

    fn input_schema(&self) -> Value {
        with_lease_schema_properties(json!({
            "type": "object",
            "required": ["entities"],
            "properties": {
                "entities": {
                    "type": "array",
                    "minItems": 1,
                    "maxItems": 200,
                    "items": {
                        "type": "object",
                        "required": ["id", "type", "canonical_name", "first_seen_chapter"]
                    },
                    "description": "Array of CanonEntity records to upsert"
                }
            },
            "additionalProperties": false
        }))
    }

    fn required_scope(&self) -> crate::mcp_server::session::SessionScope {
        crate::mcp_server::session::SessionScope::Full
    }

    fn call<'a>(
        &'a self,
        ctx: &'a ToolContext,
        args: &'a Value,
    ) -> ToolFuture<'a, Result<Value, ToolError>> {
        Box::pin(async move {
            let normalized = normalize_strict_lease_object_args(
                args,
                "canon.upsert_entities",
                &["entities"],
                &["entities"],
            )?;
            let entities_val = normalized.get("entities").cloned().ok_or_else(|| {
                ToolError::invalid_params("canon.upsert_entities: 缺少 `entities`")
            })?;
            let entities: Vec<crate::canon::types::CanonEntity> =
                serde_json::from_value(entities_val).tool_invalid("`entities` is invalid")?;
            if entities.is_empty() || entities.len() > 200 {
                return Err(ToolError::invalid_params(
                    "canon.upsert_entities: `entities` 数量须在 1..=200 之间",
                ));
            }
            let state = ctx.canon_state()?;
            let project_path = ctx.project_path().await?;
            let target_label = format!("canon.entities:count={}", entities.len());
            let req_digest = crate::mcp_server::writes::sha256_hex(
                serde_json::to_string(&entities)
                    .unwrap_or_default()
                    .as_bytes(),
            );
            let pp_audit = project_path.clone();
            let lbl_audit = target_label.clone();
            let dig_audit = req_digest.clone();
            tokio::task::spawn_blocking(move || {
                super::formal_commit::append_formal_commit_audit(
                    &pp_audit,
                    "canon.upsert_entities",
                    "canon_write_intent",
                    &lbl_audit,
                    "canon",
                    &dig_audit,
                )
            })
            .await
            .map_err(|e| {
                ToolError::internal(format!("canon.upsert_entities 审计线程异常: {e}"))
            })??;

            let response = crate::canon::commands_core::canon_upsert_entities_impl(
                state,
                project_path.clone(),
                entities,
            )
            .await
            .map_err(ToolError::internal)?;
            let out = serde_json::to_value(response)
                .ctx_str()
                .map_err(ToolError::internal)?;
            let res_digest = crate::mcp_server::writes::sha256_hex(
                serde_json::to_string(&out).unwrap_or_default().as_bytes(),
            );
            tokio::task::spawn_blocking(move || {
                super::formal_commit::append_formal_commit_audit(
                    &project_path,
                    "canon.upsert_entities",
                    "canon_write",
                    &target_label,
                    &req_digest,
                    &res_digest,
                )
            })
            .await
            .map_err(|e| {
                ToolError::internal(format!("canon.upsert_entities 审计线程异常: {e}"))
            })??;
            Ok(out)
        })
    }
}

/// `canon.supersede_edges` —— Full 权限写入/封顶正式 Canon 事实边与 POV 认知边（直调 Rust `canon_supersede_edges_impl` + C-008 审计）。
pub struct CanonSupersedeEdgesTool;

impl crate::mcp_server::registry::McpTool for CanonSupersedeEdgesTool {
    fn name(&self) -> &'static str {
        "canon.supersede_edges"
    }

    fn description(&self) -> &'static str {
        "Atomically insert new formal CanonEdge facts (with temporal bounds and known_by POV visibility) and optionally cap/supersede old edges in the project's Rust CanonStore. Requires full scope (hidden from Reviewer) and always appends an audit record."
    }

    fn input_schema(&self) -> Value {
        with_lease_schema_properties(json!({
            "type": "object",
            "required": ["request"],
            "properties": {
                "request": {
                    "type": "object",
                    "required": ["old_edge_ids", "cap_chapter", "new_edges"],
                    "properties": {
                        "old_edge_ids": { "type": "array", "items": { "type": "string" } },
                        "cap_chapter": { "type": "integer", "minimum": 0 },
                        "new_edges": { "type": "array", "items": { "type": "object" } },
                        "caused_by": { "type": "string" }
                    },
                    "description": "SupersedeRequest payload (pass empty old_edge_ids to insert new canon edges)"
                }
            },
            "additionalProperties": false
        }))
    }

    fn required_scope(&self) -> crate::mcp_server::session::SessionScope {
        crate::mcp_server::session::SessionScope::Full
    }

    fn call<'a>(
        &'a self,
        ctx: &'a ToolContext,
        args: &'a Value,
    ) -> ToolFuture<'a, Result<Value, ToolError>> {
        Box::pin(async move {
            let normalized = normalize_strict_lease_object_args(
                args,
                "canon.supersede_edges",
                &["request"],
                &["request"],
            )?;
            let req_val = normalized.get("request").cloned().ok_or_else(|| {
                ToolError::invalid_params("canon.supersede_edges: 缺少 `request`")
            })?;
            let mut request: crate::canon::types::SupersedeRequest =
                serde_json::from_value(req_val).tool_invalid("`request` is invalid")?;
            if request.caused_by.as_deref().unwrap_or("").trim().is_empty() {
                request.caused_by = Some("mcp:canon.supersede_edges".to_string());
            }
            let state = ctx.canon_state()?;
            let project_path = ctx.project_path().await?;
            let target_label = format!(
                "canon.edges:old={}:new={}:cap={}",
                request.old_edge_ids.len(),
                request.new_edges.len(),
                request.cap_chapter
            );
            let req_digest = crate::mcp_server::writes::sha256_hex(
                serde_json::to_string(&request)
                    .unwrap_or_default()
                    .as_bytes(),
            );
            let pp_audit = project_path.clone();
            let lbl_audit = target_label.clone();
            let dig_audit = req_digest.clone();
            tokio::task::spawn_blocking(move || {
                super::formal_commit::append_formal_commit_audit(
                    &pp_audit,
                    "canon.supersede_edges",
                    "canon_write_intent",
                    &lbl_audit,
                    "canon",
                    &dig_audit,
                )
            })
            .await
            .map_err(|e| {
                ToolError::internal(format!("canon.supersede_edges 审计线程异常: {e}"))
            })??;

            let response = crate::canon::commands_core::canon_supersede_edges_impl(
                state,
                project_path.clone(),
                request,
            )
            .await
            .map_err(ToolError::internal)?;
            let out = serde_json::to_value(response)
                .ctx_str()
                .map_err(ToolError::internal)?;
            let res_digest = crate::mcp_server::writes::sha256_hex(
                serde_json::to_string(&out).unwrap_or_default().as_bytes(),
            );
            tokio::task::spawn_blocking(move || {
                super::formal_commit::append_formal_commit_audit(
                    &project_path,
                    "canon.supersede_edges",
                    "canon_write",
                    &target_label,
                    &req_digest,
                    &res_digest,
                )
            })
            .await
            .map_err(|e| {
                ToolError::internal(format!("canon.supersede_edges 审计线程异常: {e}"))
            })??;
            Ok(out)
        })
    }
}

#[cfg(test)]
#[path = "canon_w3b_tests.rs"]
mod w3b_tests;

#[cfg(test)]
#[path = "canon_w3c5_tests.rs"]
mod w3c5_tests;
