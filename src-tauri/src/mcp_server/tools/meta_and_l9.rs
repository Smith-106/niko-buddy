// Copyright (c) 2026 Niko Buddy Contributors. MIT License.
// SPDX-License-Identifier: MIT

//! 零 LLM 懒加载发现、单往返读写聚合、Track L9 诊断、单调草稿回滚与零 API Key 快照暂存工具。
//!
//! 安全不变量：
//! - 全部工具零内部 LLM 调用；
//! - `tools.describe` 严格受当前会话 `(caller_scope, caller_profile)` 交集裁剪，绝不泄露越权工具 Schema；
//! - `draft.rollback_if_regressed` 与 `snapshot.stage_candidate` 均为 `SessionScope::Project` 且严格对 `Reviewer` 隐藏；
//! - 严禁接触正式章节与正式记忆（Draft-first / Staging-first 边界）。

use std::sync::OnceLock;

use serde_json::{json, Value};

use crate::mcp_server::registry::{McpTool, ToolError, ToolRegistry};
use crate::mcp_server::session::SessionScope;
use crate::mcp_server::state_bridge::StateQuery;

use super::shared::*;

fn fallback_registry() -> &'static ToolRegistry {
    static FALLBACK: OnceLock<ToolRegistry> = OnceLock::new();
    FALLBACK.get_or_init(super::build_registry)
}

/// `tools.describe` —— 零 LLM 按需检索当前会话可见工具的完整 Schema（Compact 曝光模式配套懒发现入口）。
pub struct ToolsDescribeTool;

impl McpTool for ToolsDescribeTool {
    fn name(&self) -> &'static str {
        "tools.describe"
    }

    fn description(&self) -> &'static str {
        "Zero-LLM lazy schema discovery for tools allowed by the current session profile and scope. Use in compact mode (?compact=1) to look up long-tail tool schemas by keyword, domain prefix, exact tool names, or optional consolidated sub-action (`action`) without bloating tools/list."
    }

    fn input_schema(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "query": {
                    "type": "string",
                    "maxLength": 120,
                    "description": "Optional keyword(s) to match against tool name and description"
                },
                "domain": {
                    "type": "string",
                    "maxLength": 48,
                    "description": "Optional domain prefix filter (e.g. planning, world, character, review, creative, ops, ui, reference, canon, skills, deduction)"
                },
                "names": {
                    "type": "array",
                    "maxItems": 20,
                    "items": { "type": "string", "minLength": 1, "maxLength": 80 },
                    "description": "Optional exact tool names (dot or underscore style, or deprecated legacy aliases) to inspect"
                },
                "action": {
                    "type": "string",
                    "minLength": 1,
                    "maxLength": 64,
                    "description": "Optional consolidated tool sub-action name (e.g. \"bulk_seed\" for planning.upsert) to return the exact sub-action properties/required/description schema"
                },
                "includeSchema": {
                    "type": "boolean",
                    "description": "Whether to include full JSON inputSchema (default true)"
                },
                "limit": {
                    "type": "integer",
                    "minimum": 1,
                    "maximum": 25,
                    "description": "Maximum number of matching tools to return (default 10, max 25)"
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
            let normalized = Value::Object(normalize_strict_object_args(
                args,
                "tools.describe",
                &[
                    "query",
                    "domain",
                    "names",
                    "action",
                    "includeSchema",
                    "limit",
                ],
                &[],
            )?);
            let query = parse_describe_optional_str(&normalized, "query", 120)?;
            let domain = parse_describe_optional_str(&normalized, "domain", 48)?;
            let action = parse_describe_optional_str(&normalized, "action", 64)?;
            let names = parse_describe_names(&normalized)?;
            let include_schema =
                optional_bool(&normalized, "tools.describe", "includeSchema")?.unwrap_or(true);
            let limit = optional_int_in_range(&normalized, "tools.describe", "limit", 1, 25)?
                .unwrap_or(10) as usize;

            let registry: &ToolRegistry = ctx
                .registry
                .as_deref()
                .unwrap_or_else(|| fallback_registry());
            let mut payload = registry.describe_tools_for_with_action(
                ctx.caller_scope,
                ctx.caller_profile,
                ctx.caller_tool_naming,
                query.as_deref(),
                domain.as_deref(),
                &names,
                action.as_deref(),
                include_schema,
                limit,
            );
            if let Some(ref act) = action {
                if !names.is_empty() && payload["totalMatches"].as_u64().unwrap_or(0) == 0 {
                    let hints = collect_visible_action_hints(
                        registry,
                        ctx.caller_scope,
                        ctx.caller_profile,
                        &names,
                    );
                    if !hints.is_empty() {
                        return Err(ToolError::invalid_params(format!(
                            "tools.describe: 指定工具不支持 action `{act}`（可用 action: {}）",
                            hints.join("; ")
                        )));
                    }
                }
            }
            let invoke_name = ctx.caller_tool_naming.format_tool_name("tools.invoke");
            if let Some(obj) = payload.as_object_mut() {
                obj.insert("invokeTool".into(), json!(invoke_name));
                obj.insert(
                    "workflowHint".into(),
                    json!(format!(
                        "In compact mode (?compact=1), invoke any long-tail tool discovered here through `{invoke_name}` with {{\"name\": \"<tool>\", \"arguments\": {{...}}}} under the exact same profile and scope boundaries."
                    )),
                );
            }
            Ok(payload)
        })
    }
}

fn parse_describe_optional_str(
    normalized: &Value,
    field: &str,
    max_chars: usize,
) -> Result<Option<String>, ToolError> {
    let Some(v) = normalized.get(field) else {
        return Ok(None);
    };
    let s = v.as_str().ok_or_else(|| {
        ToolError::invalid_params(format!("tools.describe: `{field}` 必须是字符串"))
    })?;
    let trimmed = s.trim();
    if trimmed.chars().count() > max_chars || trimmed.chars().any(char::is_control) {
        return Err(ToolError::invalid_params(format!(
            "tools.describe: `{field}` 长度不得超过 {max_chars} 字符且不得含控制字符"
        )));
    }
    Ok((!trimmed.is_empty()).then_some(trimmed.to_string()))
}

fn parse_describe_names(normalized: &Value) -> Result<Vec<String>, ToolError> {
    let Some(v) = normalized.get("names") else {
        return Ok(Vec::new());
    };
    let arr = v
        .as_array()
        .ok_or_else(|| ToolError::invalid_params("tools.describe: `names` 必须是字符串数组"))?;
    if arr.len() > 20 {
        return Err(ToolError::invalid_params(
            "tools.describe: `names` 最多 20 项",
        ));
    }
    let mut out = Vec::with_capacity(arr.len());
    for item in arr {
        let s = item
            .as_str()
            .ok_or_else(|| ToolError::invalid_params("tools.describe: `names` 每项必须是字符串"))?;
        let trimmed = s.trim();
        if trimmed.is_empty() || trimmed.len() > 80 || trimmed.chars().any(char::is_control) {
            return Err(ToolError::invalid_params(
                "tools.describe: `names` 元素必须为 1..=80 个有效字符",
            ));
        }
        out.push(trimmed.to_string());
    }
    Ok(out)
}

fn collect_visible_action_hints(
    registry: &ToolRegistry,
    scope: SessionScope,
    profile: crate::mcp_server::session::ToolProfile,
    names: &[String],
) -> Vec<String> {
    let mut hints = Vec::new();
    for raw in names {
        let Some(tool) = registry.resolve_tool(raw) else {
            continue;
        };
        if !scope.satisfies(tool.required_scope()) || !profile.allows(tool.name()) {
            continue;
        }
        if let Some((actions, _)) = tool.action_names() {
            hints.push(format!("{}: {}", tool.name(), actions.join(" | ")));
        }
    }
    hints
}

pub(crate) use super::schema_validation::{
    normalize_canonical_param_aliases, validate_arguments_against_schema,
};

/// `tools.invoke` —— Compact 曝光模式长尾工具安全代理执行器（100% 复用当前会话 `(caller_scope, caller_profile)` 权限交集，严禁递归与越权）。
pub struct ToolsInvokeTool;

impl McpTool for ToolsInvokeTool {
    fn name(&self) -> &'static str {
        "tools.invoke"
    }

    fn description(&self) -> &'static str {
        "Invoke any long-tail MCP tool allowed by the current session profile and scope (discovered via tools.describe in ?compact=1 mode). Enforces identical ToolProfile, SessionScope, and Draft-first boundaries as direct tools/call."
    }

    fn input_schema(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "name": {
                    "type": "string",
                    "minLength": 1,
                    "maxLength": 80,
                    "description": "Target tool name (canonical dot name or underscore wire name discovered via tools.describe)"
                },
                "arguments": {
                    "type": "object",
                    "description": "JSON object arguments matching the target tool's inputSchema (defaults to {})"
                }
            },
            "required": ["name"],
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
                "tools.invoke",
                &["name", "arguments"],
                &["name"],
            )?);
            let raw_name = normalized
                .get("name")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty() && s.len() <= 80 && !s.chars().any(char::is_control))
                .ok_or_else(|| {
                    ToolError::invalid_params(
                        "tools.invoke: `name` 必须是 1..=80 个有效字符的工具名",
                    )
                })?;
            let empty_args = json!({});
            let target_args = match normalized.get("arguments") {
                None => &empty_args,
                Some(v) if v.is_object() => v,
                Some(_) => {
                    return Err(ToolError::invalid_params(
                        "tools.invoke: `arguments` 必须是 JSON object",
                    ));
                }
            };

            let registry: &ToolRegistry = ctx
                .registry
                .as_deref()
                .unwrap_or_else(|| fallback_registry());
            let Some((target, legacy_patched_args)) = registry.resolve_call(raw_name, target_args)
            else {
                return Err(ToolError::invalid_params(format!(
                    "tools.invoke: 未知工具 `{raw_name}`"
                )));
            };
            let target_args = legacy_patched_args.as_ref().unwrap_or(target_args);
            let canonical = target.name();
            if canonical == "tools.invoke" {
                return Err(ToolError::invalid_params(
                    "tools.invoke: 禁止递归调用 tools.invoke",
                ));
            }
            if !ctx.caller_profile.allows(canonical) {
                let (replacements, message) = ctx.caller_profile.blocked_guidance(canonical);
                let formatted_replacements: Vec<String> = replacements
                    .iter()
                    .map(|r| ctx.caller_tool_naming.format_tool_name(r))
                    .collect();
                let display_name = ctx.caller_tool_naming.format_tool_name(canonical);
                let payload = json!({
                    "code": "TOOL_HIDDEN_BY_PROFILE",
                    "tool": display_name,
                    "activeProfile": ctx.caller_profile.as_str(),
                    "replacementTools": formatted_replacements,
                    "message": message,
                });
                return Err(ToolError::permission(
                    serde_json::to_string(&payload).unwrap_or_else(|_| payload.to_string()),
                ));
            }
            let required = target.required_scope();
            if !ctx.caller_scope.satisfies(required) {
                let display_name = ctx.caller_tool_naming.format_tool_name(canonical);
                return Err(ToolError::permission(
                    crate::mcp_server::format_insufficient_scope_message(
                        &display_name,
                        required,
                        ctx.caller_scope,
                    ),
                ));
            }
            let display_name = ctx.caller_tool_naming.format_tool_name(canonical);
            let target_schema = target.input_schema();
            let normalized_target_args =
                normalize_canonical_param_aliases(&target_schema, target_args);
            // #219-3：经由 Compact 模式的 `tools.invoke` 调用 Full 工具时，同样强制执行限时限次细粒度 Full 租约检查，防止绕过。
            if let Some(sessions) = ctx.sessions.as_deref() {
                if let Err(msg) = crate::mcp_server::session_full_lease::enforce_scoped_full_lease(
                    sessions,
                    ctx.session_id.as_deref(),
                    required,
                    canonical,
                    &display_name,
                    ctx.caller_tool_naming,
                    &normalized_target_args,
                ) {
                    return Err(ToolError::permission(msg));
                }
            }
            validate_arguments_against_schema(
                &display_name,
                &target_schema,
                &normalized_target_args,
            )?;
            target.call(ctx, &normalized_target_args).await
        })
    }
}

/// `workflow.prepare_chapter_bundle` —— 单往返读聚合工具（合并 workflow.next + context.prepare_write(50000) + rules.get(compact) + draft.list）。
pub struct WorkflowPrepareChapterBundleTool;

impl McpTool for WorkflowPrepareChapterBundleTool {
    fn name(&self) -> &'static str {
        "workflow.prepare_chapter_bundle"
    }

    fn description(&self) -> &'static str {
        "Single-roundtrip zero-LLM chapter preparation bundle: aggregates workflow.next, context.prepare_write (default limit=50000 to avoid mid-chapter paging), rules.get(compact=true), and draft.list in one deterministic call."
    }

    fn input_schema(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "prepareId": { "type": "string", "minLength": 1, "maxLength": 128, "pattern": "^[a-zA-Z0-9_-]{1,128}$", "description": "Optional prepareId from a prior bundle/context.prepare_write call to reuse frozen prompt for paging" },
                "page": { "type": "integer", "minimum": 1, "maximum": CONTEXT_PREPARE_PAGE_MAX, "description": "Optional 1-based page number forwarded to context.prepare_write (mutually exclusive with offset)" },
                "offset": { "type": "integer", "minimum": 0, "maximum": JS_MAX_SAFE_INTEGER, "description": "Optional 0-based UTF-16 character offset forwarded to context.prepare_write (mutually exclusive with page)" },
                "targetChapter": { "type": "integer", "minimum": 1, "maximum": 100000, "description": "Optional target chapter number (defaults to next chapter from workflow.next)" },
                "povCharacter": { "type": "string", "minLength": 1, "maxLength": 80, "description": "Optional POV character canonical name forwarded to context.prepare_write" },
                "task": { "type": "string", "maxLength": 4000, "description": "Optional chapter drafting goal or scene focus" },
                "limit": { "type": "integer", "minimum": 1000, "maximum": 50000, "description": "Prompt text character budget (default 50000)" },
                "includeDrafts": { "type": "boolean", "description": "Include pending draft metadata list (default true)" },
                "budgetTokens": { "type": "integer", "minimum": 100, "maximum": 500000, "description": "Optional total context token budget override forwarded to context.prepare_write (100..=500000)" },
                "pinnedKeys": { "type": "array", "maxItems": 64, "items": { "type": "string", "minLength": 1, "maxLength": 80 }, "description": "Optional context section keys to pin against budget pruning (up to 64 keys)" },
                "mutedKeys": { "type": "array", "maxItems": 64, "items": { "type": "string", "minLength": 1, "maxLength": 80 }, "description": "Optional non-L0 context section keys to mute before packing (up to 64 keys)" }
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
            let tool = "workflow.prepare_chapter_bundle";
            let normalized = Value::Object(normalize_strict_object_args(
                args,
                tool,
                &[
                    "prepareId",
                    "page",
                    "offset",
                    "targetChapter",
                    "povCharacter",
                    "task",
                    "limit",
                    "includeDrafts",
                    "budgetTokens",
                    "pinnedKeys",
                    "mutedKeys",
                ],
                &[],
            )?);
            let limit = optional_int_in_range(
                &normalized,
                tool,
                "limit",
                1_000,
                CONTEXT_PREPARE_LIMIT_MAX,
            )?
            .unwrap_or(CONTEXT_PREPARE_LIMIT_MAX);
            let page =
                optional_int_in_range(&normalized, tool, "page", 1, CONTEXT_PREPARE_PAGE_MAX)?;
            let offset =
                optional_int_in_range(&normalized, tool, "offset", 0, JS_MAX_SAFE_INTEGER)?;
            if page.is_some() && offset.is_some() {
                return Err(ToolError::invalid_params(format!(
                    "{tool}: `offset` 与 `page` 互斥，不能同时传入"
                )));
            }
            if let Some(p) = page {
                if (p - 1)
                    .checked_mul(limit)
                    .is_none_or(|off| off > JS_MAX_SAFE_INTEGER)
                {
                    return Err(ToolError::invalid_params(format!(
                        "{tool}: (`page` - 1) * `limit` 超出安全整数范围"
                    )));
                }
            }
            let include_drafts = optional_bool(&normalized, tool, "includeDrafts")?.unwrap_or(true);
            let mut params = json!({ "limit": limit, "includeDrafts": include_drafts });
            if let Some(v) = normalized.get("prepareId") {
                let raw = v.as_str().ok_or_else(|| {
                    ToolError::invalid_params(format!("{tool}: `prepareId` 必须是字符串"))
                })?;
                params["prepareId"] = json!(validate_ascii_id(raw, tool, "prepareId")?);
            }
            if let Some(p) = page {
                params["page"] = json!(p);
            }
            if let Some(o) = offset {
                params["offset"] = json!(o);
            }
            if let Some(ch) = optional_int_in_range(&normalized, tool, "targetChapter", 1, 100_000)?
            {
                params["targetChapter"] = json!(ch);
            }
            if let Some(bt) =
                optional_int_in_range(&normalized, tool, "budgetTokens", 100, 500_000)?
            {
                params["budgetTokens"] = json!(bt);
            }
            for field in ["pinnedKeys", "mutedKeys"] {
                if let Some(v) = normalized.get(field) {
                    params[field] = json!(validate_planning_string_array(
                        v, tool, field, 64, 80, true
                    )?);
                }
            }
            if let Some(v) = normalized.get("povCharacter") {
                let raw = v.as_str().ok_or_else(|| {
                    ToolError::invalid_params(format!("{tool}: `povCharacter` 必须是字符串"))
                })?;
                let trimmed = raw.trim();
                if trimmed.is_empty() || trimmed.contains('\0') || trimmed.chars().count() > 80 {
                    return Err(ToolError::invalid_params(format!(
                        "{tool}: `povCharacter` 须为 1..=80 字符的非空字符串且不含空字节"
                    )));
                }
                params["povCharacter"] = json!(trimmed);
            }
            if let Some(v) = normalized.get("task") {
                let raw = v.as_str().ok_or_else(|| {
                    ToolError::invalid_params(format!("{tool}: `task` 必须是字符串"))
                })?;
                params["task"] = json!(validate_multiline_no_nul(
                    raw,
                    tool,
                    "task",
                    1,
                    CONTEXT_PREPARE_MAX_TASK_CHARS
                )?);
            }
            ctx.bridge_query(StateQuery::new("workflow-prepare-chapter-bundle").with_params(params))
                .await
        })
    }
}

/// `review.audit_bundle` —— 单往返只读审校聚合工具（draft.read + gate.check_mechanical(compact) + rules.get(compact) + review.l9_diagnose）。
pub struct ReviewAuditBundleTool;

impl McpTool for ReviewAuditBundleTool {
    fn name(&self) -> &'static str {
        "review.audit_bundle"
    }

    fn description(&self) -> &'static str {
        "Single-roundtrip zero-LLM review audit bundle: reads draft/chapter text with bodySha256, runs gate.check_mechanical(compact), fetches compact bookRules, and runs Track L9 structural/calibration diagnosis in one call."
    }

    fn input_schema(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "draftId": { "type": "string", "minLength": 1, "maxLength": 128, "pattern": "^[a-zA-Z0-9_-]{1,128}$", "description": "Pending draft ID to audit (mutually exclusive with chapter)" },
                "chapter": { "type": "string", "minLength": 1, "maxLength": 256, "description": "Formal chapter number or filename (mutually exclusive with draftId)" },
                "targetOverall": { "type": "number", "minimum": 6.0, "maximum": 10.0, "description": "Optional Track L9 target overall score (default 9.0)" },
                "dimensionScores": {
                    "type": "object",
                    "description": "Optional six-dimension scores map (consistency/continuity/character/thrill/pacing/pull) for L9 debt diagnosis"
                },
                "characterNames": {
                    "type": "array",
                    "maxItems": 30,
                    "items": { "type": "string", "minLength": 1, "maxLength": 40 },
                    "description": "Optional character names to inspect for silent stretches (auto-loaded from project character cards when omitted)"
                },
                "includeContent": {
                    "type": "boolean",
                    "description": "Whether to return full chapter/draft prose in `content` (default true; set false during re-audits to save prompt tokens)"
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
            let normalized = Value::Object(normalize_strict_object_args(
                args,
                "review.audit_bundle",
                &[
                    "draftId",
                    "chapter",
                    "targetOverall",
                    "dimensionScores",
                    "characterNames",
                    "includeContent",
                ],
                &[],
            )?);
            let mut params = serde_json::Map::new();
            let has_draft = normalized.get("draftId").is_some();
            let has_chapter = normalized.get("chapter").is_some();
            if has_draft && has_chapter {
                return Err(ToolError::invalid_params(
                    "review.audit_bundle: `draftId` 与 `chapter` 只能提供其一",
                ));
            }
            if !has_draft && !has_chapter {
                return Err(ToolError::invalid_params(
                    "review.audit_bundle: 必须提供 `draftId` 或 `chapter`",
                ));
            }
            if let Some(v) = normalized.get("draftId") {
                let s = v.as_str().ok_or_else(|| {
                    ToolError::invalid_params("review.audit_bundle: `draftId` 必须是字符串")
                })?;
                validate_draft_id(s, "review.audit_bundle")?;
                params.insert("draftId".into(), json!(s));
            }
            if let Some(v) = normalized.get("chapter") {
                let s = v.as_str().ok_or_else(|| {
                    ToolError::invalid_params("review.audit_bundle: `chapter` 必须是字符串")
                })?;
                validate_mechanical_chapter(s, "review.audit_bundle")?;
                params.insert("chapter".into(), json!(s));
            }
            if let Some(t) = optional_finite_f64_in_range(
                &normalized,
                "review.audit_bundle",
                "targetOverall",
                6.0,
                10.0,
            )? {
                params.insert("targetOverall".into(), json!(t));
            }
            if let Some(scores) = normalized.get("dimensionScores") {
                if !scores.is_object() {
                    return Err(ToolError::invalid_params(
                        "review.audit_bundle: `dimensionScores` 必须是 object",
                    ));
                }
                params.insert("dimensionScores".into(), scores.clone());
            }
            if let Some(chars) =
                validate_optional_character_names(&normalized, "review.audit_bundle")?
            {
                params.insert("characterNames".into(), chars);
            }
            if let Some(inc) = optional_bool(&normalized, "review.audit_bundle", "includeContent")?
            {
                params.insert("includeContent".into(), json!(inc));
            }
            let mut result = ctx
                .bridge_query(
                    StateQuery::new("review-audit-bundle").with_params(Value::Object(params)),
                )
                .await?;
            if let Ok(project_path) = ctx.project_path().await {
                rewrite_chapter_target_to_physical_path(&project_path, &mut result);
            }
            Ok(result)
        })
    }
}

/// Issue #82：将 `review.l9_diagnose` / `review.audit_bundle` 返回的虚拟章节路径（如 `/wiki/chapters/...`）
/// 通过统一真源 `resolve_wiki_file_path` 映射为真实物理路径（如 `.../QM/chapters/...`），
/// 避免 QM 目录布局项目对外暴露不存在的 `/wiki/...` 假路径。
pub(super) fn rewrite_chapter_target_to_physical_path(project_path: &str, value: &mut Value) {
    let rewrite_target_obj = |target: &mut Value| {
        let Some(obj) = target.as_object_mut() else {
            return;
        };
        if obj.get("kind").and_then(Value::as_str) != Some("chapter") {
            return;
        }
        let Some(raw_path) = obj.get("path").and_then(Value::as_str) else {
            return;
        };
        if let Ok(resolved) = crate::commands::wiki_paths::resolve_wiki_file_path(
            project_path,
            raw_path,
            crate::fs_scope::Access::Read,
        ) {
            let normalized_physical = resolved.physical_path.to_string_lossy().replace('\\', "/");
            obj.insert("path".to_string(), json!(normalized_physical));
        }
    };

    if let Some(target) = value.get_mut("target") {
        rewrite_target_obj(target);
    }
    if let Some(l9) = value.get_mut("l9") {
        if let Some(target) = l9.get_mut("target") {
            rewrite_target_obj(target);
        }
    }
}

/// `review.l9_diagnose` —— 零 LLM Track L9 结构诊断、标尺校准与定向抬分指令工具。
pub struct ReviewL9DiagnoseTool;

impl McpTool for ReviewL9DiagnoseTool {
    fn name(&self) -> &'static str {
        "review.l9_diagnose"
    }

    fn description(&self) -> &'static str {
        "Zero-LLM Track L9 diagnosis reusing the engine's deterministic structural signal detector (chorus_sing, silent_stretch, repeated_opening), six-dimension calibration snapshot, and targeted debt repair directive."
    }

    fn input_schema(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "draftId": { "type": "string", "minLength": 1, "maxLength": 128, "pattern": "^[a-zA-Z0-9_-]{1,128}$", "description": "Pending draft ID (1-of-3 with chapter/text)" },
                "chapter": { "type": "string", "minLength": 1, "maxLength": 256, "description": "Formal chapter number or filename (1-of-3 with draftId/text)" },
                "text": { "type": "string", "minLength": 1, "maxLength": 100000, "description": "Raw prose text to diagnose (1-of-3 with draftId/chapter)" },
                "targetOverall": { "type": "number", "minimum": 6.0, "maximum": 10.0, "description": "Track L9 target overall score (default 9.0)" },
                "round": { "type": "integer", "minimum": 1, "maximum": 5, "description": "Current polish round (1..=5, default 1)" },
                "characterNames": {
                    "type": "array",
                    "maxItems": 30,
                    "items": { "type": "string", "minLength": 1, "maxLength": 40 },
                    "description": "Optional character names to inspect for silent stretches"
                },
                "dimensionScores": {
                    "type": "object",
                    "description": "Optional six-dimension scores (consistency/continuity/character/thrill/pacing/pull)"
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
            let normalized = Value::Object(normalize_strict_object_args(
                args,
                "review.l9_diagnose",
                &[
                    "draftId",
                    "chapter",
                    "text",
                    "targetOverall",
                    "round",
                    "characterNames",
                    "dimensionScores",
                ],
                &[],
            )?);
            let target_count = usize::from(normalized.get("draftId").is_some())
                + usize::from(normalized.get("chapter").is_some())
                + usize::from(normalized.get("text").is_some());
            if target_count != 1 {
                return Err(ToolError::invalid_params(
                    "review.l9_diagnose: `draftId` / `chapter` / `text` 必须严格提供其中之一",
                ));
            }
            if let Some(v) = normalized.get("draftId") {
                let s = v.as_str().ok_or_else(|| {
                    ToolError::invalid_params("review.l9_diagnose: `draftId` 必须是字符串")
                })?;
                validate_draft_id(s, "review.l9_diagnose")?;
            }
            if let Some(v) = normalized.get("chapter") {
                let s = v.as_str().ok_or_else(|| {
                    ToolError::invalid_params("review.l9_diagnose: `chapter` 必须是字符串")
                })?;
                validate_mechanical_chapter(s, "review.l9_diagnose")?;
            }
            if let Some(v) = normalized.get("text") {
                let s = v.as_str().ok_or_else(|| {
                    ToolError::invalid_params("review.l9_diagnose: `text` 必须是字符串")
                })?;
                validate_multiline_no_nul(
                    s,
                    "review.l9_diagnose",
                    "text",
                    1,
                    MECHANICAL_GATE_MAX_TEXT_CHARS,
                )?;
            }
            let _ = optional_finite_f64_in_range(
                &normalized,
                "review.l9_diagnose",
                "targetOverall",
                6.0,
                10.0,
            )?;
            let _ = optional_int_in_range(&normalized, "review.l9_diagnose", "round", 1, 5)?;
            let _ = validate_optional_character_names(&normalized, "review.l9_diagnose")?;
            let mut result = ctx
                .bridge_query(StateQuery::new("review-l9-diagnose").with_params(normalized))
                .await?;
            if let Ok(project_path) = ctx.project_path().await {
                rewrite_chapter_target_to_physical_path(&project_path, &mut result);
            }
            Ok(result)
        })
    }
}

/// 校验可选 `characterNames` 数组：最多 30 项，每项为非空、无 NUL 且 <= 40 字符的字符串。
fn validate_optional_character_names(
    normalized: &Value,
    tool_name: &str,
) -> Result<Option<Value>, ToolError> {
    let Some(raw) = normalized.get("characterNames") else {
        return Ok(None);
    };
    let arr = raw.as_array().ok_or_else(|| {
        ToolError::invalid_params(format!("{tool_name}: `characterNames` 必须是字符串数组"))
    })?;
    if arr.len() > 30 {
        return Err(ToolError::invalid_params(format!(
            "{tool_name}: `characterNames` 最多允许 30 项"
        )));
    }
    for (idx, item) in arr.iter().enumerate() {
        let s = item.as_str().ok_or_else(|| {
            ToolError::invalid_params(format!(
                "{tool_name}: `characterNames[{idx}]` 必须是非空字符串"
            ))
        })?;
        let trimmed = s.trim();
        if trimmed.is_empty() || trimmed.contains('\0') || trimmed.chars().count() > 40 {
            return Err(ToolError::invalid_params(format!(
                "{tool_name}: `characterNames[{idx}]` 长度须在 1..=40 且不含空字节"
            )));
        }
    }
    Ok(Some(raw.clone()))
}

/// `draft.rollback_if_regressed` —— 乐观锁守护的确定性单调草稿回滚（仅作用于 `.qm-drafts/`，Draft-first，对 Reviewer 隐藏）。
pub struct DraftRollbackIfRegressedTool;

impl McpTool for DraftRollbackIfRegressedTool {
    fn name(&self) -> &'static str {
        "draft.rollback_if_regressed"
    }

    fn description(&self) -> &'static str {
        "Monotonic quality guardrail for pending drafts: compares `draftId` against its `parentDraftId` (or `baselineDraftId`) via deterministic P0/P1 mechanical checks and optional six-dim scores, and if regressed, restores the baseline text as a new pending draft revision in .qm-drafts/ (Draft-first; never touches formal chapters)."
    }

    fn input_schema(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "draftId": { "type": "string", "minLength": 1, "maxLength": 128, "pattern": "^[a-zA-Z0-9_-]{1,128}$", "description": "Candidate pending draft ID" },
                "expectedSha256": { "type": "string", "minLength": 64, "maxLength": 64, "pattern": "^[0-9a-fA-F]{64}$", "description": "64-char SHA-256 matching candidate draft body" },
                "baselineDraftId": { "type": "string", "minLength": 1, "maxLength": 128, "pattern": "^[a-zA-Z0-9_-]{1,128}$", "description": "Optional explicit baseline draft ID (defaults to candidate's parentDraftId)" },
                "beforeScores": { "type": "object", "description": "Optional baseline six-dimension scores" },
                "afterScores": { "type": "object", "description": "Optional candidate six-dimension scores" },
                "force": { "type": "boolean", "description": "Force restore baseline text even if mechanical checks did not regress (default false)" }
            },
            "required": ["draftId", "expectedSha256"],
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
            let mut normalized = normalize_strict_object_args(
                args,
                "draft.rollback_if_regressed",
                &[
                    "draftId",
                    "expectedSha256",
                    "baselineDraftId",
                    "beforeScores",
                    "afterScores",
                    "force",
                ],
                &["draftId", "expectedSha256"],
            )?;
            let draft_id = normalized
                .get("draftId")
                .and_then(Value::as_str)
                .ok_or_else(|| {
                    ToolError::invalid_params("draft.rollback_if_regressed: 缺少 `draftId`")
                })?;
            validate_draft_id(draft_id, "draft.rollback_if_regressed")?;
            let sha_raw = normalized
                .get("expectedSha256")
                .and_then(Value::as_str)
                .ok_or_else(|| {
                    ToolError::invalid_params("draft.rollback_if_regressed: 缺少 `expectedSha256`")
                })?;
            let sha_norm =
                validate_sha256_hex(sha_raw, "draft.rollback_if_regressed", "expectedSha256")?;
            normalized.insert("expectedSha256".into(), json!(sha_norm));
            if let Some(v) = normalized.get("baselineDraftId") {
                let s = v.as_str().ok_or_else(|| {
                    ToolError::invalid_params(
                        "draft.rollback_if_regressed: `baselineDraftId` 必须是字符串",
                    )
                })?;
                validate_draft_id(s, "draft.rollback_if_regressed")?;
            }
            let _ = optional_bool(
                &Value::Object(normalized.clone()),
                "draft.rollback_if_regressed",
                "force",
            )?;
            ctx.bridge_query(
                StateQuery::new("draft-rollback-if-regressed")
                    .with_params(Value::Object(normalized)),
            )
            .await
        })
    }
}

/// `snapshot.stage_candidate` —— 零 API Key 记忆快照暂存工具（写入 `.novel/staging/snapshots/ch-<N>.json`，绝不直写正式记忆）。
pub struct SnapshotStageCandidateTool;

impl McpTool for SnapshotStageCandidateTool {
    fn name(&self) -> &'static str {
        "snapshot.stage_candidate"
    }

    fn description(&self) -> &'static str {
        "Zero-API-key memory closure (staging only): validates and stages a ChapterSnapshot candidate JSON into .novel/staging/snapshots/ch-<N>.json for explicit human preview and commit via commitPreparedChapterIngest inside Niko Buddy. NEVER mutates formal memory or canon directly."
    }

    fn input_schema(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "chapterNumber": { "type": "integer", "minimum": 1, "maximum": 100000, "description": "Positive integer chapter number" },
                "snapshot": {
                    "type": "object",
                    "description": "Structured ChapterSnapshot JSON object. Populate `characterDetails` (with `arcChange`), `itemDetails` (with `holder` / `previousHolders`), and `knowledgeChanges` to keep EmotionalArcs, ResourceLedger, and CharacterKnowledge projections populated.",
                    "properties": {
                        "summary": { "type": "string", "description": "Chapter summary text" },
                        "povCharacter": { "type": "string", "description": "POV character canonical name" },
                        "presentCharacters": { "type": "array", "items": { "type": "string" }, "description": "Characters present on-screen in this chapter" },
                        "characters": { "type": "array", "items": { "type": "string" }, "description": "Character names mentioned or appearing in this chapter" },
                        "events": { "type": "array", "items": { "type": "string" }, "description": "Key plot events" },
                        "characterStateChanges": super::formal_commit::snapshot_character_state_changes_schema(),
                        "characterDetails": {
                            "type": "object",
                            "description": "Map of characterName -> detail object. Include `arcChange` (string) to feed emotional-arcs.json, plus optional `role`, `traits`, `relationships`.",
                            "additionalProperties": {
                                "type": "object",
                                "properties": {
                                    "role": { "type": "string" },
                                    "arcChange": { "type": "string", "description": "Emotional / inner arc shift in this chapter (feeds emotional-arcs.json)" },
                                    "traits": { "type": "array", "items": { "type": "string" } },
                                    "relationships": { "type": "array", "items": { "type": "string" } }
                                },
                                "additionalProperties": true
                            }
                        },
                        "itemDetails": {
                            "type": "object",
                            "description": "Map of itemName -> detail object. Include `holder` (and optional `previousHolders`) to feed resource-ledger.json.",
                            "additionalProperties": {
                                "type": "object",
                                "properties": {
                                    "holder": { "type": "string", "description": "Current canonical holder name (feeds resource-ledger.json)" },
                                    "previousHolders": { "type": "array", "items": { "type": "string" } },
                                    "function": { "type": "string" },
                                    "description": { "type": "string" }
                                },
                                "additionalProperties": true
                            }
                        },
                        "knowledgeChanges": {
                            "type": "array",
                            "description": "Per-character epistemic updates (feeds cognition-state.json). Accepts structured objects `{ character, learns?, forgets?, misbelieves? }` or legacy natural-language strings.",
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
                            "description": "Optional alias -> canonical character name map for this chapter",
                            "additionalProperties": { "type": "string" }
                        },
                        "foreshadowingChanges": super::formal_commit::snapshot_foreshadowing_changes_schema(),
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
                                    "entity": { "type": "string", "description": "Owner character canonical name" },
                                    "kind": { "type": "string", "enum": ["money", "injury", "technique", "scar", "prop", "fatigue", "secret_mark", "artifact"] },
                                    "partOrAspect": { "type": "string", "description": "Body part, artifact aspect, mark, or currency name" },
                                    "status": { "type": "string", "description": "Current state/severity/change description" },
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
                "sourceDraftId": { "type": "string", "minLength": 1, "maxLength": 128, "pattern": "^[a-zA-Z0-9_-]{1,128}$", "description": "Optional originating draft ID" },
                "leaseHolder": { "type": "string", "minLength": 1, "maxLength": 128, "description": "Optional resource lease holder ID for multi-agent write lock verification" },
                "leaseEtag": { "type": "string", "minLength": 1, "maxLength": 128, "description": "Optional resource lease ETag returned by ops.lease (acquire)" }
            },
            "required": ["chapterNumber", "snapshot"],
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
            let normalized = Value::Object(normalize_strict_lease_object_args(
                args,
                "snapshot.stage_candidate",
                &["chapterNumber", "snapshot", "sourceDraftId"],
                &["chapterNumber", "snapshot"],
            )?);
            let ch = optional_int_in_range(
                &normalized,
                "snapshot.stage_candidate",
                "chapterNumber",
                1,
                100_000,
            )?
            .ok_or_else(|| {
                ToolError::invalid_params("snapshot.stage_candidate: 缺少 `chapterNumber`")
            })?;
            let snap = normalized.get("snapshot").ok_or_else(|| {
                ToolError::invalid_params("snapshot.stage_candidate: 缺少 `snapshot`")
            })?;
            if !snap.is_object() {
                return Err(ToolError::invalid_params(
                    "snapshot.stage_candidate: `snapshot` 必须是 JSON object",
                ));
            }
            let serialized = serde_json::to_string(snap).unwrap_or_default();
            if serialized.len() > 256 * 1024 {
                return Err(ToolError::invalid_params(
                    "snapshot.stage_candidate: `snapshot` 体积不能超过 256 KiB",
                ));
            }
            if let Some(v) = normalized.get("sourceDraftId") {
                let s = v.as_str().ok_or_else(|| {
                    ToolError::invalid_params(
                        "snapshot.stage_candidate: `sourceDraftId` 必须是字符串",
                    )
                })?;
                validate_draft_id(s, "snapshot.stage_candidate")?;
            }
            let mut params = json!({
                "chapterNumber": ch,
                "snapshot": snap,
            });
            if let Some(src) = normalized.get("sourceDraftId") {
                params["sourceDraftId"] = src.clone();
            }
            ctx.bridge_query(StateQuery::new("snapshot-stage-candidate").with_params(params))
                .await
        })
    }
}

#[cfg(test)]
mod issues_78_80_82_tests {
    use super::*;
    use crate::fs_scope::with_test_scope_override;

    #[test]
    fn issue_78_and_80_schemas_expose_pov_character_and_particle_updates() {
        let bundle_schema = WorkflowPrepareChapterBundleTool.input_schema();
        assert!(
            bundle_schema["properties"].get("povCharacter").is_some(),
            "workflow.prepare_chapter_bundle 必须暴露 povCharacter 入参"
        );
        let stage_schema = SnapshotStageCandidateTool.input_schema();
        assert!(
            stage_schema["properties"]["snapshot"]["properties"]
                .get("particleUpdates")
                .is_some(),
            "snapshot.stage_candidate 必须暴露 particleUpdates 通道"
        );
        // Issue #183.4：stage_candidate 与 commit 的 characterStateChanges / foreshadowingChanges 均须同时接纳字符串与结构化对象。
        let mixed = json!({
            "chapterNumber": 1,
            "snapshot": {
                "characterStateChanges": ["林晚：重伤", { "character": "阿宁", "state": "突破", "location": "码头" }],
                "foreshadowingChanges": ["新增伏笔：锈钥匙-暗格信物", { "title": "黑剑", "action": "advance", "detail": "裂纹加深" }]
            }
        });
        for (name, schema) in [
            ("snapshot.stage_candidate", stage_schema),
            (
                "snapshot.commit",
                crate::mcp_server::tools::SnapshotCommitTool.input_schema(),
            ),
        ] {
            crate::mcp_server::tools::validate_arguments_against_schema(name, &schema, &mixed)
                .expect("mixed string/object state & foreshadowing entries must validate");
        }
    }

    #[test]
    fn issue_82_rewrites_virtual_wiki_chapter_path_to_physical_qm_path() {
        let dir = std::env::temp_dir().join(format!(
            "qmai_issue82_qm_{}_{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or(0)
        ));
        let chapters_dir = dir.join("QM").join("chapters");
        std::fs::create_dir_all(&chapters_dir).expect("create QM/chapters");
        let ch_file = chapters_dir.join("chapter-063.md");
        std::fs::write(&ch_file, "第63章正文").expect("write chapter");

        let proj_str = dir.to_string_lossy().replace('\\', "/");
        with_test_scope_override(false, None, || {
            let mut payload = json!({
                "target": {
                    "kind": "chapter",
                    "number": 63,
                    "path": format!("{proj_str}/wiki/chapters/chapter-063.md")
                },
                "l9": {
                    "target": {
                        "kind": "chapter",
                        "number": 63,
                        "path": format!("{proj_str}/wiki/chapters/chapter-063.md")
                    }
                }
            });
            rewrite_chapter_target_to_physical_path(&proj_str, &mut payload);
            let expected = format!("{proj_str}/QM/chapters/chapter-063.md");
            assert_eq!(payload["target"]["path"], json!(expected));
            assert_eq!(payload["l9"]["target"]["path"], json!(expected));
        });

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn issue_149_tools_describe_action_returns_exact_sub_action_schema_and_rejects_unknown() {
        let mut ctx = ToolContext::for_test();
        ctx.caller_scope = SessionScope::Project;
        ctx.caller_profile = crate::mcp_server::session::ToolProfile::WriterSub;
        ctx.registry = Some(std::sync::Arc::new(
            crate::mcp_server::tools::build_registry(),
        ));

        let res = ToolsDescribeTool
            .call(
                &ctx,
                &json!({ "names": ["planning.upsert"], "action": "bulk_seed" }),
            )
            .await
            .expect("bulk_seed sub-action schema");
        assert_eq!(res["returned"], json!(1));
        assert_eq!(res["requestedAction"], json!("bulk_seed"));
        let item = &res["tools"][0];
        assert_eq!(item["canonicalName"], json!("planning.upsert"));
        assert_eq!(item["selectedAction"], json!("bulk_seed"));
        assert!(item["actionDescription"]
            .as_str()
            .unwrap_or("")
            .contains("planning graph seeder"));
        let props = item["inputSchema"]["properties"]
            .as_object()
            .expect("properties");
        assert_eq!(props["action"]["enum"], json!(["bulk_seed"]));
        assert!(props.contains_key("storylines"));
        assert!(props.contains_key("foreshadowing"));
        // 非 bulk_seed 子动作的独占属性不得混入精确子动作 Schema
        assert!(!props.contains_key("sceneTitle"));
        assert!(props["storylines"]["items"]["properties"]
            .get("title")
            .is_some());

        let err = ToolsDescribeTool
            .call(
                &ctx,
                &json!({ "names": ["planning.upsert"], "action": "nonexistent_action" }),
            )
            .await
            .expect_err("unknown action must error");
        assert!(err.message.contains("nonexistent_action"));
        assert!(err.message.contains("bulk_seed"));

        // 遗留别名传给 names 时返回退场元数据，且绝不泄露被 profile 隐藏的工具
        let alias_res = ToolsDescribeTool
            .call(&ctx, &json!({ "names": ["bulk.seed_planning_graph"] }))
            .await
            .expect("legacy alias describe");
        assert_eq!(alias_res["returned"], json!(1));
        assert_eq!(
            alias_res["deprecatedAliases"][0]["canonicalTool"],
            json!("planning.upsert")
        );
        assert_eq!(
            alias_res["deprecatedAliases"][0]["sunsetVersion"],
            json!("3.0.0")
        );

        let mut rev_ctx = ToolContext::for_test();
        rev_ctx.caller_scope = SessionScope::Project;
        rev_ctx.caller_profile = crate::mcp_server::session::ToolProfile::Reviewer;
        rev_ctx.registry = Some(std::sync::Arc::new(
            crate::mcp_server::tools::build_registry(),
        ));
        let hidden = ToolsDescribeTool
            .call(&rev_ctx, &json!({ "names": ["bulk.seed_planning_graph"] }))
            .await
            .expect("reviewer describe");
        assert_eq!(hidden["returned"], json!(0));
        assert!(hidden.get("deprecatedAliases").is_none());
    }
}

#[cfg(test)]
#[path = "meta_and_l9_issue217_tests.rs"]
mod issue217_tests;
