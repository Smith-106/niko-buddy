use std::collections::HashSet;

use serde_json::{json, Value};

use crate::mcp_server::registry::ToolError;
use crate::mcp_server::state_bridge::StateQuery;
use crate::mcp_server::ToolOptionCtxExt;

use super::shared::*;

const CONTEXT_PREPARE_BUDGET_TOKENS_MIN: u64 = 100;
const CONTEXT_PREPARE_BUDGET_TOKENS_MAX: u64 = 500_000;
const CONTEXT_PREPARE_OVERRIDE_KEYS_MAX: usize = 64;
const CONTEXT_PREPARE_OVERRIDE_KEY_MAX_CHARS: usize = 80;

fn apply_context_prepare_budget_overrides(
    normalized: &Value,
    tool: &str,
    params: &mut Value,
) -> Result<(), ToolError> {
    if let Some(budget_tokens) = optional_int_in_range(
        normalized,
        tool,
        "budgetTokens",
        CONTEXT_PREPARE_BUDGET_TOKENS_MIN,
        CONTEXT_PREPARE_BUDGET_TOKENS_MAX,
    )? {
        params["budgetTokens"] = json!(budget_tokens);
    }

    for field in ["pinnedKeys", "mutedKeys"] {
        if let Some(raw) = normalized.get(field) {
            let arr = raw.as_array().ok_or_invalid_fmt(format_args!(
                "{tool}: `{field}` 必须是字符串数组，收到 {raw}"
            ))?;
            if arr.len() > CONTEXT_PREPARE_OVERRIDE_KEYS_MAX {
                return Err(ToolError::invalid_params(format!(
                    "{tool}: `{field}` 最多允许 {CONTEXT_PREPARE_OVERRIDE_KEYS_MAX} 项，收到 {}",
                    arr.len()
                )));
            }
            let mut deduped = Vec::with_capacity(arr.len());
            let mut seen = HashSet::with_capacity(arr.len());
            for (idx, item) in arr.iter().enumerate() {
                let s = item.as_str().ok_or_invalid_fmt(format_args!(
                    "{tool}: `{field}[{idx}]` 必须是字符串，收到 {item}"
                ))?;
                let clean = validate_single_line_str(
                    s,
                    tool,
                    &format!("{field}[{idx}]"),
                    1,
                    CONTEXT_PREPARE_OVERRIDE_KEY_MAX_CHARS,
                )?;
                if seen.insert(clean) {
                    deduped.push(clean);
                }
            }
            params[field] = json!(deduped);
        }
    }
    Ok(())
}

fn apply_context_prepare_retrieval_mode(
    normalized: &Value,
    tool: &str,
    params: &mut Value,
) -> Result<(), ToolError> {
    let retrieval_mode = match normalized.get("retrievalMode") {
        None => None,
        Some(v) => {
            let mode = v.as_str().ok_or_invalid_fmt(format_args!(
                "{tool}: `retrievalMode` 只接受 local_only / configured_network，收到 {v}"
            ))?;
            if !matches!(mode, "local_only" | "configured_network") {
                return Err(ToolError::invalid_params(format!(
                    "{tool}: `retrievalMode` 只接受 local_only / configured_network，收到 {mode}"
                )));
            }
            Some(mode)
        }
    };
    let allow_retrieval_network = optional_bool(normalized, tool, "allowRetrievalNetwork")?;

    if matches!(
        (retrieval_mode, allow_retrieval_network),
        (Some("local_only"), Some(true)) | (Some("configured_network"), Some(false))
    ) {
        return Err(ToolError::invalid_params(format!(
            "{tool}: `retrievalMode={}` 与 `allowRetrievalNetwork={}` 冲突",
            retrieval_mode.unwrap_or(""),
            allow_retrieval_network.unwrap_or(false)
        )));
    }

    if let Some(flag) = allow_retrieval_network {
        params["allowRetrievalNetwork"] = json!(flag);
    }
    if let Some(mode) = retrieval_mode {
        params["retrievalMode"] = json!(mode);
    }
    Ok(())
}

fn apply_context_prepare_pagination(
    normalized: &Value,
    tool: &str,
    params: &mut Value,
) -> Result<(), ToolError> {
    let explicit_offset =
        optional_int_in_range(normalized, tool, "offset", 0, JS_MAX_SAFE_INTEGER)?;
    let page = optional_int_in_range(normalized, tool, "page", 1, CONTEXT_PREPARE_PAGE_MAX)?;
    let limit = optional_int_in_range(normalized, tool, "limit", 1, CONTEXT_PREPARE_LIMIT_MAX)?
        .unwrap_or(CONTEXT_PREPARE_DEFAULT_LIMIT);

    if explicit_offset.is_some() && page.is_some() {
        return Err(ToolError::invalid_params(format!(
            "{tool}: `offset` 与 `page` 互斥，不能同时传入"
        )));
    }

    if let Some(p) = page {
        let computed = (p - 1).checked_mul(limit);
        if computed.is_none_or(|off| off > JS_MAX_SAFE_INTEGER) {
            return Err(ToolError::invalid_params(format!(
                "{tool}: (`page` - 1) * `limit` 超出安全整数范围"
            )));
        }
        params["page"] = json!(p);
    } else {
        params["offset"] = json!(explicit_offset.unwrap_or(0));
    }
    params["limit"] = json!(limit);
    Ok(())
}

pub(super) fn build_context_prepare_write_params(args: &Value) -> Result<Value, ToolError> {
    let tool = "context.prepare_write";
    let object = normalize_strict_object_args(
        args,
        tool,
        &[
            "prepareId",
            "targetChapter",
            "asOfChapter",
            "povCharacter",
            "draftId",
            "task",
            "includePack",
            "includeDraft",
            "includePlanningView",
            "dimension",
            "allowRetrievalNetwork",
            "retrievalMode",
            "budgetTokens",
            "pinnedKeys",
            "mutedKeys",
            "offset",
            "page",
            "limit",
        ],
        &[],
    )?;
    let normalized = Value::Object(object);

    let mut params = json!({});

    if let Some(v) = normalized.get("prepareId") {
        let raw = v
            .as_str()
            .ok_or_invalid_fmt(format_args!("{tool}: `prepareId` 必须是字符串，收到 {v}"))?;
        let prepare_id = validate_ascii_id(raw, tool, "prepareId")?;
        params["prepareId"] = json!(prepare_id);
    }

    if let Some(target_chapter) =
        optional_int_in_range(&normalized, tool, "targetChapter", 1, JS_MAX_SAFE_INTEGER)?
    {
        params["targetChapter"] = json!(target_chapter);
    }

    if let Some(as_of_chapter) =
        optional_int_in_range(&normalized, tool, "asOfChapter", 0, JS_MAX_SAFE_INTEGER)?
    {
        if let Some(target_ch) = params.get("targetChapter").and_then(Value::as_u64) {
            if as_of_chapter >= target_ch {
                return Err(ToolError::invalid_params(format!(
                    "{tool}: `asOfChapter` ({as_of_chapter}) 必须严格小于 `targetChapter` ({target_ch})"
                )));
            }
        }
        params["asOfChapter"] = json!(as_of_chapter);
    }

    if let Some(v) = normalized.get("povCharacter") {
        let raw = v.as_str().ok_or_invalid_fmt(format_args!(
            "{tool}: `povCharacter` 必须是字符串，收到 {v}"
        ))?;
        let trimmed = raw.trim();
        if trimmed.is_empty() || trimmed.contains('\0') || trimmed.chars().count() > 80 {
            return Err(ToolError::invalid_params(format!(
                "{tool}: `povCharacter` 必须是 1..=80 字符的非空字符串且不含空字节"
            )));
        }
        params["povCharacter"] = json!(trimmed);
    }

    if let Some(v) = normalized.get("draftId") {
        let raw = v
            .as_str()
            .ok_or_invalid_fmt(format_args!("{tool}: `draftId` 必须是字符串，收到 {v}"))?;
        let draft_id = validate_draft_id(raw, tool)?;
        params["draftId"] = json!(draft_id);
    }

    if let Some(v) = normalized.get("task") {
        let raw = v
            .as_str()
            .ok_or_invalid_fmt(format_args!("{tool}: `task` 必须是字符串，收到 {v}"))?;
        if raw.trim().is_empty() {
            return Err(ToolError::invalid_params(format!(
                "{tool}: `task` 必须是非空字符串"
            )));
        }
        let char_len = raw.chars().count();
        if char_len > CONTEXT_PREPARE_MAX_TASK_CHARS {
            return Err(ToolError::invalid_params(format!(
                "{tool}: `task` 长度不能超过 {CONTEXT_PREPARE_MAX_TASK_CHARS} 字符，收到 {char_len}"
            )));
        }
        params["task"] = json!(raw);
    }

    for field in ["includePack", "includeDraft", "includePlanningView"] {
        if let Some(flag) = optional_bool(&normalized, tool, field)? {
            params[field] = json!(flag);
        }
    }

    if let Some(v) = normalized.get("dimension") {
        let raw = v
            .as_str()
            .ok_or_invalid_fmt(format_args!("{tool}: `dimension` 必须是字符串，收到 {v}"))?;
        if raw.trim().is_empty() {
            return Err(ToolError::invalid_params(format!(
                "{tool}: `dimension` 必须是非空字符串"
            )));
        }
        let char_len = raw.chars().count();
        if char_len > CONTEXT_PREPARE_MAX_DIMENSION_CHARS {
            return Err(ToolError::invalid_params(format!(
                "{tool}: `dimension` 长度不能超过 {CONTEXT_PREPARE_MAX_DIMENSION_CHARS} 字符，收到 {char_len}"
            )));
        }
        params["dimension"] = json!(raw);
    }

    apply_context_prepare_retrieval_mode(&normalized, tool, &mut params)?;
    apply_context_prepare_budget_overrides(&normalized, tool, &mut params)?;
    apply_context_prepare_pagination(&normalized, tool, &mut params)?;

    Ok(params)
}

pub(super) fn build_director_check_query(args: &Value) -> Result<StateQuery, ToolError> {
    normalize_strict_object_args(args, "director.check", &[], &[])?;
    Ok(StateQuery::new("director-check"))
}

/// `context.prepare_write` —— 为下一章写作准备只读上下文包与规划视图（零 LLM 调用）。
///
/// 复用共享异步桥轮询机制（`context-prepare-start` / `context-prepare-poll`），
/// 默认不隐式出网；`dimension` 不在 Rust 侧列举枚举，
/// 统一由前端真源 `SIX_REVIEW_DIMENSION_ORDER` 校验。
pub struct ContextPrepareWriteTool;

impl crate::mcp_server::registry::McpTool for ContextPrepareWriteTool {
    fn name(&self) -> &'static str {
        "context.prepare_write"
    }

    fn description(&self) -> &'static str {
        "Assemble read-only writing preparation context (effective config, planning view, optional draft snippet, optional ContextPack/dimension prompt for thrill, consistency, pacing, character, continuity, pull) for the target chapter or draft. Supports `prepareId` snapshot reuse across pages/dimensions without rebuilding, plus 1-based `page` pagination (mutually exclusive with `offset`). Zero LLM calls; supports retrievalMode (`local_only` | `configured_network`) and explicit allowRetrievalNetwork opt-in (refuses network retrieval by default). Never modifies chapters, drafts, memory, or settings."
    }

    fn input_schema(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "prepareId": {
                    "type": "string",
                    "minLength": 1,
                    "maxLength": DRAFT_ID_MAX_LEN,
                    "pattern": "^[a-zA-Z0-9_-]{1,128}$",
                    "description": "Optional opaque snapshot ID returned by a prior context.prepare_write call for zero-rebuild pagination or dimension lookup"
                },
                "targetChapter": {
                    "type": "integer",
                    "minimum": 1,
                    "maximum": JS_MAX_SAFE_INTEGER,
                    "description": "Optional 1-based target chapter number to prepare context for"
                },
                "asOfChapter": {
                    "type": "integer",
                    "minimum": 0,
                    "maximum": JS_MAX_SAFE_INTEGER,
                    "description": "Optional state-ledger slice cutoff chapter (must be strictly < targetChapter)"
                },
                "povCharacter": {
                    "type": "string",
                    "minLength": 1,
                    "maxLength": 80,
                    "description": "Optional POV character canonical name for target chapter (populates planningView cognition/encounter/particles; falls back to latest prior committed snapshot POV when omitted)"
                },
                "draftId": {
                    "type": "string",
                    "minLength": 1,
                    "maxLength": DRAFT_ID_MAX_LEN,
                    "pattern": "^[a-zA-Z0-9_-]{1,128}$",
                    "description": "Optional draft ID to inspect alongside writing preparation context"
                },
                "task": {
                    "type": "string",
                    "minLength": 1,
                    "maxLength": CONTEXT_PREPARE_MAX_TASK_CHARS,
                    "description": format!("Optional writing goal or scene brief (max {CONTEXT_PREPARE_MAX_TASK_CHARS} chars)")
                },
                "includePack": {
                    "type": "boolean",
                    "description": "Whether to build and include a production ContextPack"
                },
                "includeDraft": {
                    "type": "boolean",
                    "description": "Whether to include the referenced draft content window"
                },
                "includePlanningView": {
                    "type": "boolean",
                    "description": "Whether to include structured planning/outline/foreshadowing view (default true)"
                },
                "dimension": {
                    "type": "string",
                    "minLength": 1,
                    "maxLength": CONTEXT_PREPARE_MAX_DIMENSION_CHARS,
                    "description": "Optional six-dimension review key (thrill, consistency, pacing, character, continuity, pull), validated in the WebView against SIX_REVIEW_DIMENSION_ORDER"
                },
                "allowRetrievalNetwork": {
                    "type": "boolean",
                    "description": "Explicit opt-in for network embedding/rerank retrieval when building a pack (default false)"
                },
                "retrievalMode": {
                    "type": "string",
                    "enum": ["local_only", "configured_network"],
                    "description": "Optional retrieval network policy: \"local_only\" (zero outbound network calls) or \"configured_network\" (allow configured remote retrieval)"
                },
                "budgetTokens": {
                    "type": "integer",
                    "minimum": CONTEXT_PREPARE_BUDGET_TOKENS_MIN,
                    "maximum": CONTEXT_PREPARE_BUDGET_TOKENS_MAX,
                    "description": format!("Optional total context token budget override for L0/L1/L2 deterministic pruning ({CONTEXT_PREPARE_BUDGET_TOKENS_MIN}..={CONTEXT_PREPARE_BUDGET_TOKENS_MAX})")
                },
                "pinnedKeys": {
                    "type": "array",
                    "maxItems": CONTEXT_PREPARE_OVERRIDE_KEYS_MAX,
                    "items": {
                        "type": "string",
                        "minLength": 1,
                        "maxLength": CONTEXT_PREPARE_OVERRIDE_KEY_MAX_CHARS
                    },
                    "description": format!("Optional list of context section keys to pin against budget pruning (up to {CONTEXT_PREPARE_OVERRIDE_KEYS_MAX} non-empty keys, <= {CONTEXT_PREPARE_OVERRIDE_KEY_MAX_CHARS} chars each)")
                },
                "mutedKeys": {
                    "type": "array",
                    "maxItems": CONTEXT_PREPARE_OVERRIDE_KEYS_MAX,
                    "items": {
                        "type": "string",
                        "minLength": 1,
                        "maxLength": CONTEXT_PREPARE_OVERRIDE_KEY_MAX_CHARS
                    },
                    "description": format!("Optional list of non-L0 context section keys to mute before packing (up to {CONTEXT_PREPARE_OVERRIDE_KEYS_MAX} non-empty keys, <= {CONTEXT_PREPARE_OVERRIDE_KEY_MAX_CHARS} chars each)")
                },
                "offset": {
                    "type": "integer",
                    "minimum": 0,
                    "maximum": JS_MAX_SAFE_INTEGER,
                    "description": "0-based character offset for paged output (default 0; mutually exclusive with `page`)"
                },
                "page": {
                    "type": "integer",
                    "minimum": 1,
                    "maximum": CONTEXT_PREPARE_PAGE_MAX,
                    "description": format!("Optional 1-based page number (1..={CONTEXT_PREPARE_PAGE_MAX}; mutually exclusive with `offset`)")
                },
                "limit": {
                    "type": "integer",
                    "minimum": 1,
                    "maximum": CONTEXT_PREPARE_LIMIT_MAX,
                    "description": format!("Character limit per page (1..={CONTEXT_PREPARE_LIMIT_MAX}, default {CONTEXT_PREPARE_DEFAULT_LIMIT})")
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
            let params = build_context_prepare_write_params(args)?;
            run_async_bridge_job(
                "context.prepare_write",
                "context-prepare-start",
                "context-prepare-poll",
                params,
                CONTEXT_INSPECT_POLL_INTERVAL,
                CONTEXT_INSPECT_MAX_WAIT,
                |query| ctx.bridge_query(query),
            )
            .await
        })
    }
}

/// `director.check` —— 只读检查开书导演管线的当前阶段门与阻塞原因（零 LLM 调用）。
pub struct DirectorCheckTool;

impl crate::mcp_server::registry::McpTool for DirectorCheckTool {
    fn name(&self) -> &'static str {
        "director.check"
    }

    fn description(&self) -> &'static str {
        "Read-only diagnostic of the book-setup director pipeline gates (idea -> world -> character -> outline -> chapter). Zero LLM calls; never advances phases or writes files."
    }

    fn input_schema(&self) -> Value {
        json!({ "type": "object", "properties": {}, "additionalProperties": false })
    }

    fn call<'a>(
        &'a self,
        ctx: &'a ToolContext,
        args: &'a Value,
    ) -> ToolFuture<'a, Result<Value, ToolError>> {
        Box::pin(async move {
            let query = build_director_check_query(args)?;
            ctx.bridge_query(query).await
        })
    }
}

pub(super) fn build_workflow_next_query(args: &Value) -> Result<StateQuery, ToolError> {
    let tool = "workflow.next";
    let normalized = Value::Object(normalize_strict_object_args(
        args,
        tool,
        &["targetChapter", "draftId"],
        &[],
    )?);
    let mut params = json!({});
    if let Some(target_chapter) =
        optional_int_in_range(&normalized, tool, "targetChapter", 1, JS_MAX_SAFE_INTEGER)?
    {
        params["targetChapter"] = json!(target_chapter);
    }
    if let Some(v) = normalized.get("draftId") {
        let raw = v
            .as_str()
            .ok_or_invalid_fmt(format_args!("{tool}: `draftId` 必须是字符串，收到 {v}"))?;
        let draft_id = validate_draft_id(raw, tool)?;
        params["draftId"] = json!(draft_id);
    }
    Ok(StateQuery::new("workflow-next").with_params(params))
}

/// `workflow.next` —— 基于 `control-kernel.route` 的确定性下一步工作流路由（零 LLM、零磁盘写）。
pub struct WorkflowNextTool;

impl crate::mcp_server::registry::McpTool for WorkflowNextTool {
    fn name(&self) -> &'static str {
        "workflow.next"
    }

    fn description(&self) -> &'static str {
        "Deterministic next-step workflow router powered by control-kernel.route (zero LLM, zero disk writes). Inspects .novel/status.json, director gates, and pending drafts to recommend the next canonical action and MCP tool sequence."
    }

    fn input_schema(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "targetChapter": {
                    "type": "integer",
                    "minimum": 1,
                    "maximum": JS_MAX_SAFE_INTEGER,
                    "description": "Optional 1-based target chapter number for routing context"
                },
                "draftId": {
                    "type": "string",
                    "minLength": 1,
                    "maxLength": DRAFT_ID_MAX_LEN,
                    "pattern": "^[a-zA-Z0-9_-]{1,128}$",
                    "description": "Optional draft ID to focus routing on"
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
            let query = build_workflow_next_query(args)?;
            ctx.bridge_query(query).await
        })
    }
}

pub(super) fn build_foreshadowing_list_query(args: &Value) -> Result<StateQuery, ToolError> {
    let tool = "foreshadowing.list";
    let normalized = Value::Object(normalize_strict_object_args(
        args,
        tool,
        &[
            "status",
            "character",
            "currentChapter",
            "includeDebt",
            "debtLevel",
            "offset",
            "limit",
        ],
        &[],
    )?);
    let mut params = json!({});
    if let Some(status) =
        optional_enum_str(&normalized, tool, "status", &FORESHADOWING_STATUS_ENUM)?
    {
        params["status"] = json!(status);
    }
    if let Some(v) = normalized.get("character") {
        let raw = v
            .as_str()
            .ok_or_invalid_fmt(format_args!("{tool}: `character` 必须是字符串，收到 {v}"))?;
        let character = validate_single_line_str(raw, tool, "character", 1, 128)?;
        params["character"] = json!(character);
    }
    if let Some(ch) = optional_int_in_range(
        &normalized,
        tool,
        "currentChapter",
        1,
        ATOMIC_READ_MAX_CHAPTER,
    )? {
        params["currentChapter"] = json!(ch);
    }
    if let Some(flag) = optional_bool(&normalized, tool, "includeDebt")? {
        params["includeDebt"] = json!(flag);
    }
    if let Some(level) = optional_enum_str(
        &normalized,
        tool,
        "debtLevel",
        &FORESHADOWING_DEBT_LEVEL_ENUM,
    )? {
        params["debtLevel"] = json!(level);
    }
    if let Some(offset) =
        optional_int_in_range(&normalized, tool, "offset", 0, ATOMIC_READ_MAX_OFFSET)?
    {
        params["offset"] = json!(offset);
    }
    if let Some(limit) =
        optional_int_in_range(&normalized, tool, "limit", 1, FORESHADOWING_LIST_MAX_LIMIT)?
    {
        params["limit"] = json!(limit);
    }
    Ok(StateQuery::new("foreshadowing-list").with_params(params))
}

/// `foreshadowing.list` —— 只读查询项目伏笔账本与伏笔债（零 LLM 调用）。
pub struct ForeshadowingListTool;

impl crate::mcp_server::registry::McpTool for ForeshadowingListTool {
    fn name(&self) -> &'static str {
        "foreshadowing.list"
    }

    fn description(&self) -> &'static str {
        "Read-only query of the project's foreshadowing ledger (planted, advanced, resolved, abandoned, overdue threads and optional foreshadowing debt). Zero LLM calls; never modifies project files."
    }

    fn input_schema(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "status": {
                    "type": "string",
                    "enum": FORESHADOWING_STATUS_ENUM,
                    "description": "Filter by thread lifecycle status"
                },
                "character": {
                    "type": "string",
                    "minLength": 1,
                    "maxLength": 128,
                    "description": "Optional character name filter (single-line, no control chars)"
                },
                "currentChapter": {
                    "type": "integer",
                    "minimum": 1,
                    "maximum": ATOMIC_READ_MAX_CHAPTER,
                    "description": format!("Optional reference chapter number for overdue and debt calculations (1..={ATOMIC_READ_MAX_CHAPTER})")
                },
                "includeDebt": {
                    "type": "boolean",
                    "description": "Whether to compute and include foreshadowing debt summary"
                },
                "debtLevel": {
                    "type": "string",
                    "enum": FORESHADOWING_DEBT_LEVEL_ENUM,
                    "description": "Optional debt severity filter (critical | warning | normal)"
                },
                "offset": {
                    "type": "integer",
                    "minimum": 0,
                    "maximum": ATOMIC_READ_MAX_OFFSET,
                    "description": format!("0-based item offset (0..={ATOMIC_READ_MAX_OFFSET})")
                },
                "limit": {
                    "type": "integer",
                    "minimum": 1,
                    "maximum": FORESHADOWING_LIST_MAX_LIMIT,
                    "description": format!("Maximum items to return (1..={FORESHADOWING_LIST_MAX_LIMIT})")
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
            let query = build_foreshadowing_list_query(args)?;
            ctx.bridge_query(query).await
        })
    }
}

pub(super) fn build_character_read_query(args: &Value) -> Result<StateQuery, ToolError> {
    let tool = "character.read";
    let normalized = Value::Object(normalize_strict_object_args(
        args,
        tool,
        &[
            "name",
            "query",
            "aliveOnly",
            "includeAura",
            "includeState",
            "includeRelationships",
            "offset",
            "limit",
        ],
        &[],
    )?);
    let mut params = json!({});
    if let Some(v) = normalized.get("name") {
        let raw = v
            .as_str()
            .ok_or_invalid_fmt(format_args!("{tool}: `name` 必须是字符串，收到 {v}"))?;
        let name = validate_single_line_str(raw, tool, "name", 1, 128)?;
        if name.contains('/') || name.contains('\\') || name.contains("..") {
            return Err(ToolError::invalid_params(format!(
                "{tool}: `name` 不得包含 `/`、`\\` 或 `..`"
            )));
        }
        params["name"] = json!(name);
    }
    if let Some(v) = normalized.get("query") {
        let raw = v
            .as_str()
            .ok_or_invalid_fmt(format_args!("{tool}: `query` 必须是字符串，收到 {v}"))?;
        let q = validate_single_line_str(raw, tool, "query", 1, CHARACTER_READ_MAX_QUERY_CHARS)?;
        params["query"] = json!(q);
    }
    for field in [
        "aliveOnly",
        "includeAura",
        "includeState",
        "includeRelationships",
    ] {
        if let Some(flag) = optional_bool(&normalized, tool, field)? {
            params[field] = json!(flag);
        }
    }
    if let Some(offset) =
        optional_int_in_range(&normalized, tool, "offset", 0, ATOMIC_READ_MAX_OFFSET)?
    {
        params["offset"] = json!(offset);
    }
    if let Some(limit) =
        optional_int_in_range(&normalized, tool, "limit", 1, CHARACTER_READ_MAX_LIMIT)?
    {
        params["limit"] = json!(limit);
    }
    Ok(StateQuery::new("character-read").with_params(params))
}

/// `character.read` —— 只读读取角色档案、状态、光环与关系（零 LLM 调用）。
pub struct CharacterReadTool;

impl crate::mcp_server::registry::McpTool for CharacterReadTool {
    fn name(&self) -> &'static str {
        "character.read"
    }

    fn description(&self) -> &'static str {
        "[Deprecated: prefer character.inspect_states] Read-only query of character entity cards, optional character state, aura/traits, and relationship edges. Zero LLM calls; never modifies character files or ledgers."
    }

    fn input_schema(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "name": {
                    "type": "string",
                    "minLength": 1,
                    "maxLength": 128,
                    "description": "Optional exact character name (single-line, no control chars, no /, \\, or ..)"
                },
                "query": {
                    "type": "string",
                    "minLength": 1,
                    "maxLength": CHARACTER_READ_MAX_QUERY_CHARS,
                    "description": "Optional keyword filter across character names and summaries"
                },
                "aliveOnly": {
                    "type": "boolean",
                    "description": "When true, filter to alive characters only"
                },
                "includeAura": {
                    "type": "boolean",
                    "description": "Whether to include character aura / personality traits"
                },
                "includeState": {
                    "type": "boolean",
                    "description": "Whether to include latest character state snapshot"
                },
                "includeRelationships": {
                    "type": "boolean",
                    "description": "Whether to include character relationship edges"
                },
                "offset": {
                    "type": "integer",
                    "minimum": 0,
                    "maximum": ATOMIC_READ_MAX_OFFSET,
                    "description": format!("0-based item offset (0..={ATOMIC_READ_MAX_OFFSET})")
                },
                "limit": {
                    "type": "integer",
                    "minimum": 1,
                    "maximum": CHARACTER_READ_MAX_LIMIT,
                    "description": format!("Maximum characters to return (1..={CHARACTER_READ_MAX_LIMIT})")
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
            let query = build_character_read_query(args)?;
            ctx.bridge_query(query).await
        })
    }
}

pub(super) fn build_outline_read_query(args: &Value) -> Result<StateQuery, ToolError> {
    let tool = "outline.read";
    let normalized = Value::Object(normalize_strict_object_args(
        args,
        tool,
        &[
            "chapterNumber",
            "window",
            "volume",
            "filename",
            "includeSummaryOnly",
            "offset",
            "limit",
        ],
        &[],
    )?);
    let chapter_number = optional_int_in_range(
        &normalized,
        tool,
        "chapterNumber",
        1,
        ATOMIC_READ_MAX_CHAPTER,
    )?;
    let window = optional_int_in_range(&normalized, tool, "window", 0, OUTLINE_READ_MAX_WINDOW)?;
    let volume = optional_int_in_range(&normalized, tool, "volume", 1, OUTLINE_READ_MAX_VOLUME)?;
    let filename = match normalized.get("filename") {
        None => None,
        Some(v) => {
            let raw = v
                .as_str()
                .ok_or_invalid_fmt(format_args!("{tool}: `filename` 必须是字符串，收到 {v}"))?;
            Some(validate_outline_filename(raw, tool)?)
        }
    };
    if filename.is_some() && (chapter_number.is_some() || volume.is_some() || window.is_some()) {
        return Err(ToolError::invalid_params(format!(
            "{tool}: `filename` 与 `chapterNumber` / `volume` / `window` 互斥，不能同时传入"
        )));
    }
    if window.is_some() && chapter_number.is_none() {
        return Err(ToolError::invalid_params(format!(
            "{tool}: window requires chapterNumber"
        )));
    }

    let max_limit = if filename.is_some() {
        OUTLINE_READ_FILE_MAX_LIMIT
    } else {
        OUTLINE_READ_CHAPTER_MAX_LIMIT
    };

    let mut params = json!({});
    if let Some(ch) = chapter_number {
        params["chapterNumber"] = json!(ch);
    }
    if let Some(w) = window {
        params["window"] = json!(w);
    }
    if let Some(vol) = volume {
        params["volume"] = json!(vol);
    }
    if let Some(f) = filename {
        params["filename"] = json!(f);
    }
    if let Some(flag) = optional_bool(&normalized, tool, "includeSummaryOnly")? {
        params["includeSummaryOnly"] = json!(flag);
    }
    if let Some(offset) =
        optional_int_in_range(&normalized, tool, "offset", 0, OUTLINE_READ_MAX_OFFSET)?
    {
        params["offset"] = json!(offset);
    }
    if let Some(limit) = optional_int_in_range(&normalized, tool, "limit", 1, max_limit)? {
        params["limit"] = json!(limit);
    }
    Ok(StateQuery::new("outline-read").with_params(params))
}

/// `outline.read` —— 只读读取大纲文档或按章/卷切片（零 LLM 调用）。
pub struct OutlineReadTool;

impl crate::mcp_server::registry::McpTool for OutlineReadTool {
    fn name(&self) -> &'static str {
        "outline.read"
    }

    fn description(&self) -> &'static str {
        "Read-only query of project outlines under QM/outlines/ (legacy wiki/outlines/) by chapter window, volume, or safe single-segment .md filename (mutually exclusive with chapterNumber, volume, and window). Zero LLM calls; never modifies outline files."
    }

    fn input_schema(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "chapterNumber": {
                    "type": "integer",
                    "minimum": 1,
                    "maximum": ATOMIC_READ_MAX_CHAPTER,
                    "description": format!("Optional 1-based chapter number (1..={ATOMIC_READ_MAX_CHAPTER}) to slice outline around (mutually exclusive with filename)")
                },
                "window": {
                    "type": "integer",
                    "minimum": 0,
                    "maximum": OUTLINE_READ_MAX_WINDOW,
                    "description": format!("Optional +/- chapter window around chapterNumber (0..={OUTLINE_READ_MAX_WINDOW}; requires chapterNumber and conflicts with filename)")
                },
                "volume": {
                    "type": "integer",
                    "minimum": 1,
                    "maximum": OUTLINE_READ_MAX_VOLUME,
                    "description": format!("Optional 1-based volume number (1..={OUTLINE_READ_MAX_VOLUME}; mutually exclusive with filename)")
                },
                "filename": {
                    "type": "string",
                    "minLength": 1,
                    "maxLength": OUTLINE_WRITE_MAX_FILENAME_CHARS,
                    "description": "Optional safe single-segment .md filename under QM/outlines/ (legacy wiki/outlines/; mutually exclusive with chapterNumber, volume, and window)"
                },
                "includeSummaryOnly": {
                    "type": "boolean",
                    "description": "When true, return condensed outline summary metadata only"
                },
                "offset": {
                    "type": "integer",
                    "minimum": 0,
                    "maximum": OUTLINE_READ_MAX_OFFSET,
                    "description": format!("0-based offset (0..={OUTLINE_READ_MAX_OFFSET}; character offset in filename mode, chapter entry offset in chapterNumber/volume/overview modes)")
                },
                "limit": {
                    "type": "integer",
                    "minimum": 1,
                    "maximum": OUTLINE_READ_FILE_MAX_LIMIT,
                    "description": format!("Maximum payload size: 1..={OUTLINE_READ_FILE_MAX_LIMIT} characters in filename mode; 1..={OUTLINE_READ_CHAPTER_MAX_LIMIT} chapter entries in chapterNumber/volume/overview modes")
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
            let query = build_outline_read_query(args)?;
            ctx.bridge_query(query).await
        })
    }
}

pub(super) fn build_style_exemplars_query(args: &Value) -> Result<StateQuery, ToolError> {
    let tool = "style.exemplars";
    let normalized = Value::Object(normalize_strict_object_args(
        args,
        tool,
        &[
            "markTypes",
            "category",
            "chapterId",
            "topK",
            "maxCharsPerItem",
            "offset",
            "limit",
        ],
        &[],
    )?);
    let mut params = json!({});
    if let Some(v) = normalized.get("markTypes") {
        let arr = v
            .as_array()
            .ok_or_invalid_fmt(format_args!("{tool}: `markTypes` 必须是非空数组"))?;
        if arr.is_empty() {
            return Err(ToolError::invalid_params(format!(
                "{tool}: `markTypes` 不能为空数组"
            )));
        }
        if arr.len() > STYLE_EXEMPLARS_MARK_TYPES.len() {
            return Err(ToolError::invalid_params(format!(
                "{tool}: `markTypes` 最多包含 {} 项，收到 {}",
                STYLE_EXEMPLARS_MARK_TYPES.len(),
                arr.len()
            )));
        }
        let mut deduped = Vec::with_capacity(arr.len());
        let mut seen = HashSet::with_capacity(arr.len());
        for (idx, item) in arr.iter().enumerate() {
            let raw = item.as_str().ok_or_invalid_fmt(format_args!(
                "{tool}: `markTypes[{idx}]` 必须是字符串，收到 {item}"
            ))?;
            let matched = STYLE_EXEMPLARS_MARK_TYPES
                .iter()
                .copied()
                .find(|allowed| *allowed == raw)
                .ok_or_invalid_fmt(format_args!(
                    "{tool}: `markTypes[{idx}]` 只接受 {}，收到 {raw}",
                    STYLE_EXEMPLARS_MARK_TYPES.join(" / ")
                ))?;
            if seen.insert(matched) {
                deduped.push(matched);
            }
        }
        params["markTypes"] = json!(deduped);
    }
    if let Some(v) = normalized.get("category") {
        let raw = v
            .as_str()
            .ok_or_invalid_fmt(format_args!("{tool}: `category` 必须是字符串，收到 {v}"))?;
        let category = validate_single_line_str(raw, tool, "category", 1, 128)?;
        params["category"] = json!(category);
    }
    if let Some(v) = normalized.get("chapterId") {
        let raw = v
            .as_str()
            .ok_or_invalid_fmt(format_args!("{tool}: `chapterId` 必须是字符串，收到 {v}"))?;
        let chapter_id = validate_single_line_str(raw, tool, "chapterId", 1, 128)?;
        params["chapterId"] = json!(chapter_id);
    }
    if let Some(top_k) =
        optional_int_in_range(&normalized, tool, "topK", 1, STYLE_EXEMPLARS_MAX_TOP_K)?
    {
        params["topK"] = json!(top_k);
    }
    if let Some(max_chars) = optional_int_in_range(
        &normalized,
        tool,
        "maxCharsPerItem",
        STYLE_EXEMPLARS_MIN_CHARS_PER_ITEM,
        STYLE_EXEMPLARS_MAX_CHARS_PER_ITEM,
    )? {
        params["maxCharsPerItem"] = json!(max_chars);
    }
    if let Some(offset) =
        optional_int_in_range(&normalized, tool, "offset", 0, ATOMIC_READ_MAX_OFFSET)?
    {
        params["offset"] = json!(offset);
    }
    if let Some(limit) =
        optional_int_in_range(&normalized, tool, "limit", 1, STYLE_EXEMPLARS_MAX_LIMIT)?
    {
        params["limit"] = json!(limit);
    }
    Ok(StateQuery::new("style-exemplars").with_params(params))
}

/// `style.exemplars` —— 只读检索作者风格范例与标定片段（零 LLM 调用）。
pub struct StyleExemplarsTool;

impl crate::mcp_server::registry::McpTool for StyleExemplarsTool {
    fn name(&self) -> &'static str {
        "style.exemplars"
    }

    fn description(&self) -> &'static str {
        "Read-only retrieval of curated author style exemplars and prose marks filtered by markTypes, category, or chapterId. Zero LLM calls; never modifies style stores or chapters."
    }

    fn input_schema(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "markTypes": {
                    "type": "array",
                    "minItems": 1,
                    "maxItems": STYLE_EXEMPLARS_MARK_TYPES.len(),
                    "uniqueItems": true,
                    "items": {
                        "type": "string",
                        "enum": STYLE_EXEMPLARS_MARK_TYPES
                    },
                    "description": "Optional subset of mark types: style, voice, pacing, thrill, pull, consistency"
                },
                "category": {
                    "type": "string",
                    "minLength": 1,
                    "maxLength": 128,
                    "description": "Optional exemplar category filter (single-line, no control chars)"
                },
                "chapterId": {
                    "type": "string",
                    "minLength": 1,
                    "maxLength": 128,
                    "description": "Optional source chapter identifier filter (single-line, no control chars)"
                },
                "topK": {
                    "type": "integer",
                    "minimum": 1,
                    "maximum": STYLE_EXEMPLARS_MAX_TOP_K,
                    "description": format!("Optional top-K exemplar count (1..={STYLE_EXEMPLARS_MAX_TOP_K})")
                },
                "maxCharsPerItem": {
                    "type": "integer",
                    "minimum": STYLE_EXEMPLARS_MIN_CHARS_PER_ITEM,
                    "maximum": STYLE_EXEMPLARS_MAX_CHARS_PER_ITEM,
                    "description": format!("Optional max excerpt length per exemplar ({STYLE_EXEMPLARS_MIN_CHARS_PER_ITEM}..={STYLE_EXEMPLARS_MAX_CHARS_PER_ITEM})")
                },
                "offset": {
                    "type": "integer",
                    "minimum": 0,
                    "maximum": ATOMIC_READ_MAX_OFFSET,
                    "description": format!("0-based item offset (0..={ATOMIC_READ_MAX_OFFSET})")
                },
                "limit": {
                    "type": "integer",
                    "minimum": 1,
                    "maximum": STYLE_EXEMPLARS_MAX_LIMIT,
                    "description": format!("Maximum items to return (1..={STYLE_EXEMPLARS_MAX_LIMIT})")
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
            let query = build_style_exemplars_query(args)?;
            ctx.bridge_query(query).await
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::mcp_server::registry::McpTool;

    #[test]
    fn def_w2_077_planning_read_schema_descriptions_match_contract_limits() {
        let foreshadow = ForeshadowingListTool.input_schema();
        assert!(foreshadow["properties"]["limit"]["description"]
            .as_str()
            .unwrap()
            .contains(&format!("1..={FORESHADOWING_LIST_MAX_LIMIT}")));

        let character = CharacterReadTool.input_schema();
        assert!(character["properties"]["limit"]["description"]
            .as_str()
            .unwrap()
            .contains(&format!("1..={CHARACTER_READ_MAX_LIMIT}")));

        let outline = OutlineReadTool.input_schema();
        assert!(outline["properties"]["volume"]["description"]
            .as_str()
            .unwrap()
            .contains(&format!("1..={OUTLINE_READ_MAX_VOLUME}")));

        let style = StyleExemplarsTool.input_schema();
        assert!(style["properties"]["topK"]["description"]
            .as_str()
            .unwrap()
            .contains(&format!("1..={STYLE_EXEMPLARS_MAX_TOP_K}")));
        assert!(style["properties"]["maxCharsPerItem"]["description"]
            .as_str()
            .unwrap()
            .contains(&format!(
                "{STYLE_EXEMPLARS_MIN_CHARS_PER_ITEM}..={STYLE_EXEMPLARS_MAX_CHARS_PER_ITEM}"
            )));
        assert!(style["properties"]["limit"]["description"]
            .as_str()
            .unwrap()
            .contains(&format!("1..={STYLE_EXEMPLARS_MAX_LIMIT}")));
    }
}

#[cfg(test)]
#[path = "planning_read_w3b_tests.rs"]
mod w3b_tests;
