//! 总管家域 4（审改影响与反 AI 域）与域 5（创作调研域）零 LLM MCP 工具（12 项：11 只读 + 1 常规写入）。
//!
//! 严格零内部 API LLM 调用：排除 `start_book_optimization_job`、`start_book_analysis_job`、
//! `start_simulation_job`、`generate_titles` 与全部 `delete_*` / `clear` / `replace`。

use serde_json::{json, Value};

use crate::mcp_server::registry::{McpTool, ToolError};
use crate::mcp_server::session::SessionScope;
use crate::mcp_server::state_bridge::StateQuery;

use super::shared::*;

const ANTI_AI_WRITE_OPS: [&str; 5] = ["create", "update", "toggle", "set_default", "reset_builtin"];
const MAX_IMPACT_TEXT_CHARS: usize = 120_000;
const MAX_RULE_CONTENT_CHARS: usize = 30_000;
const MAX_SHORT: usize = 200;

fn bridge_call<'a>(
    ctx: &'a ToolContext,
    query: StateQuery,
) -> ToolFuture<'a, Result<Value, ToolError>> {
    Box::pin(async move { ctx.bridge_query(query).await })
}

// ── 1. review.analyze_impact (Read) ─────────────────────────────────────────

pub struct ReviewAnalyzeImpactTool;

impl McpTool for ReviewAnalyzeImpactTool {
    fn name(&self) -> &'static str {
        "review.analyze_impact"
    }

    fn description(&self) -> &'static str {
        "Zero-LLM read-only: analyze revision ripple impact (affected entities, foreshadows, subplots, stale chapters, and bounded replan draft) before editing a chapter."
    }

    fn input_schema(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "chapterNumber": { "type": "integer", "minimum": 1, "maximum": PLANNING_MAX_CHAPTER_NUM },
                "before": { "type": "string" },
                "after": { "type": "string" },
                "changedTerms": { "type": "array", "items": { "type": "string" } }
            },
            "required": ["after"],
            "additionalProperties": false
        })
    }

    fn call<'a>(
        &'a self,
        ctx: &'a ToolContext,
        args: &'a Value,
    ) -> ToolFuture<'a, Result<Value, ToolError>> {
        let tool = self.name();
        let normalized = match normalize_strict_object_args(
            args,
            tool,
            &["chapterNumber", "before", "after", "changedTerms"],
            &["after"],
        ) {
            Ok(m) => Value::Object(m),
            Err(e) => return Box::pin(async move { Err(e) }),
        };

        let build = (|| -> Result<Value, ToolError> {
            let after_raw = normalized
                .get("after")
                .and_then(Value::as_str)
                .ok_or_else(|| ToolError::invalid_params(format!("{tool}: 需要字符串 after")))?;
            validate_multiline_no_nul(after_raw, tool, "after", 1, MAX_IMPACT_TEXT_CHARS)?;

            let ch = optional_int_in_range(
                &normalized,
                tool,
                "chapterNumber",
                1,
                PLANNING_MAX_CHAPTER_NUM,
            )?;
            let before = match normalized.get("before") {
                None | Some(Value::Null) => None,
                Some(v) => {
                    let s = v.as_str().ok_or_else(|| {
                        ToolError::invalid_params(format!("{tool}: `before` 必须是字符串"))
                    })?;
                    validate_multiline_no_nul(s, tool, "before", 0, MAX_IMPACT_TEXT_CHARS)?;
                    Some(s.to_string())
                }
            };
            if before.is_none() && ch.is_none() {
                return Err(ToolError::invalid_params(format!(
                    "{tool}: 必须提供 `before` 或正整数 `chapterNumber`"
                )));
            }
            let mut params = json!({
                "action": "analyze_revision_impact",
                "after": after_raw,
            });
            if let Some(c) = ch {
                params["chapterNumber"] = json!(c);
            }
            if let Some(b) = before {
                params["before"] = json!(b);
            }
            if let Some(v) = normalized.get("changedTerms") {
                params["changedTerms"] = json!(validate_planning_string_array(
                    v,
                    tool,
                    "changedTerms",
                    40,
                    120,
                    true
                )?);
            }
            Ok(params)
        })();

        match build {
            Ok(params) => bridge_call(
                ctx,
                StateQuery::new("steward-review-read").with_params(params),
            ),
            Err(e) => Box::pin(async move { Err(e) }),
        }
    }
}

// ── 2. review.follow_up_queue (Read) ────────────────────────────────────────

pub struct ReviewFollowUpQueueTool;

impl McpTool for ReviewFollowUpQueueTool {
    fn name(&self) -> &'static str {
        "review.follow_up_queue"
    }

    fn description(&self) -> &'static str {
        "Zero-LLM read-only: inspect follow-up blocking gate queue, latest gate evidence, and pending chapter drafts (enforcing Consistency(P0) > Anti-AI(P1) > Quality(P2))."
    }

    fn input_schema(&self) -> Value {
        json!({ "type": "object", "properties": {}, "additionalProperties": false })
    }

    fn call<'a>(
        &'a self,
        ctx: &'a ToolContext,
        args: &'a Value,
    ) -> ToolFuture<'a, Result<Value, ToolError>> {
        let tool = self.name();
        if let Err(e) = normalize_strict_object_args(args, tool, &[], &[]) {
            return Box::pin(async move { Err(e) });
        }
        bridge_call(
            ctx,
            StateQuery::new("steward-review-read")
                .with_params(json!({ "action": "inspect_follow_up_queue" })),
        )
    }
}

// ── 3. review.memory_lint (Read) ────────────────────────────────────────────

pub struct ReviewMemoryLintTool;

impl McpTool for ReviewMemoryLintTool {
    fn name(&self) -> &'static str {
        "review.memory_lint"
    }

    fn description(&self) -> &'static str {
        "Zero-LLM read-only: scan chapter snapshot completeness and formal chapter backfill gaps in memory center."
    }

    fn input_schema(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "chapters": { "type": "array", "items": { "type": "integer", "minimum": 1, "maximum": PLANNING_MAX_CHAPTER_NUM } }
            },
            "additionalProperties": false
        })
    }

    fn call<'a>(
        &'a self,
        ctx: &'a ToolContext,
        args: &'a Value,
    ) -> ToolFuture<'a, Result<Value, ToolError>> {
        let tool = self.name();
        let normalized = match normalize_strict_object_args(args, tool, &["chapters"], &[]) {
            Ok(m) => Value::Object(m),
            Err(e) => return Box::pin(async move { Err(e) }),
        };
        let mut params = json!({ "action": "inspect_memory_lint" });
        if let Some(v) = normalized.get("chapters") {
            match validate_positive_u64_array(v, tool, "chapters", 200, PLANNING_MAX_CHAPTER_NUM) {
                Ok(list) => params["chapters"] = json!(list),
                Err(e) => return Box::pin(async move { Err(e) }),
            }
        }
        bridge_call(
            ctx,
            StateQuery::new("steward-review-read").with_params(params),
        )
    }
}

// ── 4. review.list_anti_ai_rules (Read) ─────────────────────────────────────

pub struct ReviewListAntiAiRulesTool;

impl McpTool for ReviewListAntiAiRulesTool {
    fn name(&self) -> &'static str {
        "review.list_anti_ai_rules"
    }

    fn description(&self) -> &'static str {
        "Zero-LLM, zero-disk-write read-only: list project and built-in De-AI rules, default selection, enabled status, and genre baselines."
    }

    fn input_schema(&self) -> Value {
        json!({ "type": "object", "properties": {}, "additionalProperties": false })
    }

    fn call<'a>(
        &'a self,
        ctx: &'a ToolContext,
        args: &'a Value,
    ) -> ToolFuture<'a, Result<Value, ToolError>> {
        let tool = self.name();
        if let Err(e) = normalize_strict_object_args(args, tool, &[], &[]) {
            return Box::pin(async move { Err(e) });
        }
        bridge_call(
            ctx,
            StateQuery::new("steward-review-read")
                .with_params(json!({ "action": "list_anti_ai_rules" })),
        )
    }
}

// ── 5. review.update_anti_ai_rule (Project) ─────────────────────────────────

pub struct ReviewUpdateAntiAiRuleTool;

impl McpTool for ReviewUpdateAntiAiRuleTool {
    fn name(&self) -> &'static str {
        "review.update_anti_ai_rule"
    }

    fn description(&self) -> &'static str {
        "Zero-LLM routine write: create, update, toggle, set_default, or reset_builtin De-AI rules under withProjectLock. Deleting rules is strictly forbidden via MCP."
    }

    fn required_scope(&self) -> SessionScope {
        SessionScope::Project
    }

    fn input_schema(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "operation": { "type": "string", "enum": ANTI_AI_WRITE_OPS },
                "skillId": { "type": "string" },
                "name": { "type": "string" },
                "description": { "type": "string" },
                "content": { "type": "string" },
                "enabled": { "type": "boolean" }
            },
            "required": ["operation"],
            "additionalProperties": false
        })
    }

    fn call<'a>(
        &'a self,
        ctx: &'a ToolContext,
        args: &'a Value,
    ) -> ToolFuture<'a, Result<Value, ToolError>> {
        let tool = self.name();
        let normalized = match normalize_strict_object_args(
            args,
            tool,
            &[
                "operation",
                "skillId",
                "name",
                "description",
                "content",
                "enabled",
            ],
            &["operation"],
        ) {
            Ok(m) => Value::Object(m),
            Err(e) => return Box::pin(async move { Err(e) }),
        };

        let build = (|| -> Result<Value, ToolError> {
            let op = optional_enum_str(&normalized, tool, "operation", &ANTI_AI_WRITE_OPS)?
                .ok_or_else(|| ToolError::invalid_params(format!("{tool}: 需要合法 operation")))?;
            let skill_id =
                validate_optional_non_empty_text(&normalized, tool, "skillId", MAX_SHORT, true)?;
            let enabled = optional_bool(&normalized, tool, "enabled")?;

            if op != "create" && skill_id.is_none() {
                return Err(ToolError::invalid_params(format!(
                    "{tool}: operation='{op}' 必须提供非空 `skillId`"
                )));
            }
            if op == "toggle" && enabled.is_none() {
                return Err(ToolError::invalid_params(format!(
                    "{tool}: operation='toggle' 必须提供 boolean `enabled`"
                )));
            }
            let mut params = json!({
                "action": "update_anti_ai_rule",
                "operation": op,
            });
            if let Some(id) = skill_id {
                params["skillId"] = json!(id);
            }
            if let Some(name) =
                validate_optional_non_empty_text(&normalized, tool, "name", MAX_SHORT, true)?
            {
                params["name"] = json!(name);
            }
            if let Some(desc) =
                validate_optional_text_allow_empty(&normalized, tool, "description", 1_000, false)?
            {
                params["description"] = json!(desc);
            }
            if let Some(content) = validate_optional_text_allow_empty(
                &normalized,
                tool,
                "content",
                MAX_RULE_CONTENT_CHARS,
                false,
            )? {
                params["content"] = json!(content);
            }
            if let Some(en) = enabled {
                params["enabled"] = json!(en);
            }
            Ok(params)
        })();

        match build {
            Ok(params) => bridge_call(
                ctx,
                StateQuery::new("steward-review-write").with_params(params),
            ),
            Err(e) => Box::pin(async move { Err(e) }),
        }
    }
}

// ── 6. creative.list_book_analyses (Read) ───────────────────────────────────

pub struct CreativeListBookAnalysesTool;

impl McpTool for CreativeListBookAnalysesTool {
    fn name(&self) -> &'static str {
        "creative.list_book_analyses"
    }

    fn description(&self) -> &'static str {
        "Zero-LLM read-only: list analyzed reference books and dismantling projects in the book analysis library."
    }

    fn input_schema(&self) -> Value {
        json!({ "type": "object", "properties": {}, "additionalProperties": false })
    }

    fn call<'a>(
        &'a self,
        ctx: &'a ToolContext,
        args: &'a Value,
    ) -> ToolFuture<'a, Result<Value, ToolError>> {
        let tool = self.name();
        if let Err(e) = normalize_strict_object_args(args, tool, &[], &[]) {
            return Box::pin(async move { Err(e) });
        }
        bridge_call(
            ctx,
            StateQuery::new("steward-creative-read")
                .with_params(json!({ "action": "list_book_analyses" })),
        )
    }
}

// ── 7. creative.inspect_book_analysis (Read) ────────────────────────────────

pub struct CreativeInspectBookAnalysisTool;

impl McpTool for CreativeInspectBookAnalysisTool {
    fn name(&self) -> &'static str {
        "creative.inspect_book_analysis"
    }

    fn description(&self) -> &'static str {
        "Zero-LLM read-only: inspect details (characters, style profile, chapter breakdown, structure memory) of an analyzed/dismantled book by bookId."
    }

    fn input_schema(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "bookId": { "type": "string" }
            },
            "required": ["bookId"],
            "additionalProperties": false
        })
    }

    fn call<'a>(
        &'a self,
        ctx: &'a ToolContext,
        args: &'a Value,
    ) -> ToolFuture<'a, Result<Value, ToolError>> {
        let tool = self.name();
        let normalized = match normalize_strict_object_args(args, tool, &["bookId"], &["bookId"]) {
            Ok(m) => Value::Object(m),
            Err(e) => return Box::pin(async move { Err(e) }),
        };
        let book_id =
            match validate_optional_non_empty_text(&normalized, tool, "bookId", MAX_SHORT, true) {
                Ok(Some(id)) => id,
                Ok(None) => {
                    return Box::pin(async move {
                        Err(ToolError::invalid_params(format!(
                            "{tool}: 需要非空 bookId"
                        )))
                    })
                }
                Err(e) => return Box::pin(async move { Err(e) }),
            };
        bridge_call(
            ctx,
            StateQuery::new("steward-creative-read")
                .with_params(json!({ "action": "inspect_book_analysis", "bookId": book_id })),
        )
    }
}

// ── 8. creative.list_simulations (Read) ─────────────────────────────────────

pub struct CreativeListSimulationsTool;

impl McpTool for CreativeListSimulationsTool {
    fn name(&self) -> &'static str {
        "creative.list_simulations"
    }

    fn description(&self) -> &'static str {
        "[Deprecated: prefer deduction.list] Zero-LLM read-only: list saved story simulation frameworks and completed simulation reports."
    }

    fn input_schema(&self) -> Value {
        json!({ "type": "object", "properties": {}, "additionalProperties": false })
    }

    fn call<'a>(
        &'a self,
        ctx: &'a ToolContext,
        args: &'a Value,
    ) -> ToolFuture<'a, Result<Value, ToolError>> {
        let tool = self.name();
        if let Err(e) = normalize_strict_object_args(args, tool, &[], &[]) {
            return Box::pin(async move { Err(e) });
        }
        bridge_call(
            ctx,
            StateQuery::new("steward-creative-read")
                .with_params(json!({ "action": "list_simulations" })),
        )
    }
}

// ── 9. creative.get_simulation_detail (Read) ────────────────────────────────

pub struct CreativeGetSimulationDetailTool;

impl McpTool for CreativeGetSimulationDetailTool {
    fn name(&self) -> &'static str {
        "creative.get_simulation_detail"
    }

    fn description(&self) -> &'static str {
        "Zero-LLM read-only: read details of a story simulation framework and its associated reports by frameworkId."
    }

    fn input_schema(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "frameworkId": { "type": "string" }
            },
            "required": ["frameworkId"],
            "additionalProperties": false
        })
    }

    fn call<'a>(
        &'a self,
        ctx: &'a ToolContext,
        args: &'a Value,
    ) -> ToolFuture<'a, Result<Value, ToolError>> {
        let tool = self.name();
        let normalized =
            match normalize_strict_object_args(args, tool, &["frameworkId"], &["frameworkId"]) {
                Ok(m) => Value::Object(m),
                Err(e) => return Box::pin(async move { Err(e) }),
            };
        let build = (|| -> Result<Value, ToolError> {
            let fw = validate_optional_non_empty_text(
                &normalized,
                tool,
                "frameworkId",
                MAX_SHORT,
                true,
            )?
            .ok_or_else(|| ToolError::invalid_params(format!("{tool}: 需要非空 `frameworkId`")))?;
            Ok(json!({
                "action": "get_simulation_detail",
                "frameworkId": fw,
            }))
        })();

        match build {
            Ok(params) => bridge_call(
                ctx,
                StateQuery::new("steward-creative-read").with_params(params),
            ),
            Err(e) => Box::pin(async move { Err(e) }),
        }
    }
}

// ── 10. creative.inspect_hub (Read) ─────────────────────────────────────────

pub struct CreativeInspectHubTool;

impl McpTool for CreativeInspectHubTool {
    fn name(&self) -> &'static str {
        "creative.inspect_hub"
    }

    fn description(&self) -> &'static str {
        "Zero-LLM read-only: inspect creative hub readiness health, counts, and recommended next actions."
    }

    fn input_schema(&self) -> Value {
        json!({ "type": "object", "properties": {}, "additionalProperties": false })
    }

    fn call<'a>(
        &'a self,
        ctx: &'a ToolContext,
        args: &'a Value,
    ) -> ToolFuture<'a, Result<Value, ToolError>> {
        let tool = self.name();
        if let Err(e) = normalize_strict_object_args(args, tool, &[], &[]) {
            return Box::pin(async move { Err(e) });
        }
        bridge_call(
            ctx,
            StateQuery::new("steward-creative-read")
                .with_params(json!({ "action": "inspect_creative_hub" })),
        )
    }
}

// ── 11. creative.inspect_style_engine (Read) ────────────────────────────────

pub struct CreativeInspectStyleEngineTool;

impl McpTool for CreativeInspectStyleEngineTool {
    fn name(&self) -> &'static str {
        "creative.inspect_style_engine"
    }

    fn description(&self) -> &'static str {
        "Zero-LLM read-only: inspect active writing style presets and typography/punctuation settings."
    }

    fn input_schema(&self) -> Value {
        json!({ "type": "object", "properties": {}, "additionalProperties": false })
    }

    fn call<'a>(
        &'a self,
        ctx: &'a ToolContext,
        args: &'a Value,
    ) -> ToolFuture<'a, Result<Value, ToolError>> {
        let tool = self.name();
        if let Err(e) = normalize_strict_object_args(args, tool, &[], &[]) {
            return Box::pin(async move { Err(e) });
        }
        bridge_call(
            ctx,
            StateQuery::new("steward-creative-read")
                .with_params(json!({ "action": "inspect_style_engine" })),
        )
    }
}

// ── 12. creative.inspect_market_radar (Read) ────────────────────────────────

pub struct CreativeInspectMarketRadarTool;

impl McpTool for CreativeInspectMarketRadarTool {
    fn name(&self) -> &'static str {
        "creative.inspect_market_radar"
    }

    fn description(&self) -> &'static str {
        "Zero-LLM read-only: query local market radar signals and context injection health."
    }

    fn input_schema(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "query": { "type": "string" },
                "genre": { "type": "string" },
                "limit": { "type": "integer", "minimum": 1, "maximum": 100 }
            },
            "additionalProperties": false
        })
    }

    fn call<'a>(
        &'a self,
        ctx: &'a ToolContext,
        args: &'a Value,
    ) -> ToolFuture<'a, Result<Value, ToolError>> {
        let tool = self.name();
        let normalized =
            match normalize_strict_object_args(args, tool, &["query", "genre", "limit"], &[]) {
                Ok(m) => Value::Object(m),
                Err(e) => return Box::pin(async move { Err(e) }),
            };
        let build = (|| -> Result<Value, ToolError> {
            let mut params = json!({ "action": "inspect_market_radar" });
            for field in ["query", "genre"] {
                if let Some(val) =
                    validate_optional_non_empty_text(&normalized, tool, field, MAX_SHORT, true)?
                {
                    params[field] = json!(val);
                }
            }
            if let Some(lim) = optional_int_in_range(&normalized, tool, "limit", 1, 100)? {
                params["limit"] = json!(lim);
            }
            Ok(params)
        })();

        match build {
            Ok(params) => bridge_call(
                ctx,
                StateQuery::new("steward-creative-read").with_params(params),
            ),
            Err(e) => Box::pin(async move { Err(e) }),
        }
    }
}

// ── 13. creative.upsert_simulation (Project) ────────────────────────────────

pub struct CreativeUpsertSimulationTool;

impl McpTool for CreativeUpsertSimulationTool {
    fn name(&self) -> &'static str {
        "creative.upsert_simulation"
    }

    fn description(&self) -> &'static str {
        "Zero-LLM routine write: create or update a story simulation framework (aligned with StoryFramework). Hidden from Reviewer."
    }

    fn required_scope(&self) -> SessionScope {
        SessionScope::Project
    }

    fn input_schema(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "frameworkId": { "type": "string", "minLength": 1, "maxLength": 128 },
                "title": { "type": "string", "minLength": 1, "maxLength": 200 },
                "shortTitle": { "type": "string", "maxLength": 120 },
                "premise": { "type": "string", "maxLength": 4000 },
                "targetWords": { "type": "integer", "minimum": 500, "maximum": 500000 },
                "simulationMode": { "type": "string", "enum": ["event-driven", "free-emergence", "decision-tree", "hybrid"] },
                "userIdea": { "type": "string", "maxLength": 4000 },
                "sourceChapters": { "type": "integer", "minimum": 1, "maximum": 200 },
                "nodes": { "type": "array" },
                "minefields": {
                    "type": "array",
                    "maxItems": 30,
                    "items": { "type": "string", "minLength": 1, "maxLength": 300 }
                },
                "rhythmHints": {
                    "type": "array",
                    "maxItems": 30,
                    "items": { "type": "string", "minLength": 1, "maxLength": 300 }
                }
            },
            "required": ["title"],
            "additionalProperties": false
        })
    }

    fn call<'a>(
        &'a self,
        ctx: &'a ToolContext,
        args: &'a Value,
    ) -> ToolFuture<'a, Result<Value, ToolError>> {
        let tool = self.name();
        let normalized = match normalize_strict_object_args(
            args,
            tool,
            &[
                "frameworkId",
                "title",
                "shortTitle",
                "premise",
                "targetWords",
                "simulationMode",
                "userIdea",
                "sourceChapters",
                "nodes",
                "minefields",
                "rhythmHints",
            ],
            &["title"],
        ) {
            Ok(m) => Value::Object(m),
            Err(e) => return Box::pin(async move { Err(e) }),
        };
        let build = (|| -> Result<Value, ToolError> {
            let title =
                validate_optional_non_empty_text(&normalized, tool, "title", MAX_SHORT, true)?
                    .ok_or_else(|| {
                        ToolError::invalid_params(format!("{tool}: 需要非空 `title`"))
                    })?;
            let mut params = json!({
                "action": "upsert_simulation_framework",
                "title": title,
            });
            if let Some(fw) =
                validate_optional_non_empty_text(&normalized, tool, "frameworkId", 128, true)?
            {
                if fw.contains('/') || fw.contains('\\') || fw.contains("..") {
                    return Err(ToolError::invalid_params(format!(
                        "{tool}: `frameworkId` 不可含路径分隔符或 `..`"
                    )));
                }
                params["frameworkId"] = json!(fw);
            }
            if let Some(st) =
                validate_optional_text_allow_empty(&normalized, tool, "shortTitle", 120, false)?
            {
                params["shortTitle"] = json!(st);
            }
            if let Some(premise) =
                validate_optional_text_allow_empty(&normalized, tool, "premise", 4_000, false)?
            {
                params["premise"] = json!(premise);
            }
            if let Some(tw) = optional_int_in_range(&normalized, tool, "targetWords", 500, 500_000)?
            {
                params["targetWords"] = json!(tw);
            }
            if let Some(mode) = optional_enum_str(
                &normalized,
                tool,
                "simulationMode",
                &["event-driven", "free-emergence", "decision-tree", "hybrid"],
            )? {
                params["simulationMode"] = json!(mode);
            }
            if let Some(idea) =
                validate_optional_text_allow_empty(&normalized, tool, "userIdea", 4_000, false)?
            {
                params["userIdea"] = json!(idea);
            }
            if let Some(sc) = optional_int_in_range(&normalized, tool, "sourceChapters", 1, 200)? {
                params["sourceChapters"] = json!(sc);
            }
            if let Some(nodes) = normalized.get("nodes") {
                if !nodes.is_array() {
                    return Err(ToolError::invalid_params(format!(
                        "{tool}: `nodes` 必须是数组"
                    )));
                }
                params["nodes"] = nodes.clone();
            }
            for field in ["minefields", "rhythmHints"] {
                if let Some(raw_arr) = normalized.get(field) {
                    let items =
                        validate_planning_string_array(raw_arr, tool, field, 30, 300, true)?;
                    params[field] = json!(items);
                }
            }
            Ok(params)
        })();
        match build {
            Ok(params) => bridge_call(
                ctx,
                StateQuery::new("steward-creative-write").with_params(params),
            ),
            Err(e) => Box::pin(async move { Err(e) }),
        }
    }
}

// ── 14. creative.upsert_style_engine (Project) ──────────────────────────────

pub struct CreativeUpsertStyleEngineTool;

impl McpTool for CreativeUpsertStyleEngineTool {
    fn name(&self) -> &'static str {
        "creative.upsert_style_engine"
    }

    fn description(&self) -> &'static str {
        "Zero-LLM routine write: enable/disable a writing style preset (pass empty enableStyleId \"\" to clear active preset) or update style presets and typography/punctuation settings. Hidden from Reviewer."
    }

    fn required_scope(&self) -> SessionScope {
        SessionScope::Project
    }

    fn input_schema(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "dialoguePunctuationStyle": { "type": "string", "maxLength": 64 },
                "paragraphIndent": { "oneOf": [{ "type": "string", "maxLength": 64 }, { "type": "boolean" }] },
                "quoteConvention": { "type": "string", "maxLength": 64 },
                "stylePresetId": { "type": "string", "maxLength": 128 },
                "styleName": { "type": "string", "maxLength": 200 },
                "sourceBook": { "type": "string", "maxLength": 200 },
                "profilePatch": { "type": "object" },
                "enableStyleId": { "type": "string", "maxLength": 128, "description": "Style preset ID to enable, or empty string \"\" to deactivate the active style." }
            },
            "additionalProperties": false
        })
    }

    fn call<'a>(
        &'a self,
        ctx: &'a ToolContext,
        args: &'a Value,
    ) -> ToolFuture<'a, Result<Value, ToolError>> {
        let tool = self.name();
        let normalized = match normalize_strict_object_args(
            args,
            tool,
            &[
                "dialoguePunctuationStyle",
                "paragraphIndent",
                "quoteConvention",
                "stylePresetId",
                "styleName",
                "sourceBook",
                "profilePatch",
                "enableStyleId",
            ],
            &[],
        ) {
            Ok(m) => Value::Object(m),
            Err(e) => return Box::pin(async move { Err(e) }),
        };
        let build = (|| -> Result<Value, ToolError> {
            let mut params = json!({ "action": "update_style_config" });
            let mut has_any = false;
            // 注意：enableStyleId 允许空串 ""（语义为停用当前文风并置为 null），严禁拦截空串。
            if let Some(id) =
                validate_optional_text_allow_empty(&normalized, tool, "enableStyleId", 128, false)?
            {
                params["enableStyleId"] = json!(id);
                has_any = true;
            }
            for (field, max_len) in [
                ("dialoguePunctuationStyle", 64usize),
                ("quoteConvention", 64usize),
                ("stylePresetId", 128usize),
                ("styleName", 200usize),
                ("sourceBook", 200usize),
            ] {
                if let Some(v) =
                    validate_optional_text_allow_empty(&normalized, tool, field, max_len, true)?
                {
                    params[field] = json!(v);
                    has_any = true;
                }
            }
            if let Some(pi) = normalized.get("paragraphIndent") {
                match pi {
                    Value::Bool(b) => {
                        params["paragraphIndent"] = json!(b);
                        has_any = true;
                    }
                    Value::String(s) if s.chars().count() <= 64 && !s.contains('\0') => {
                        params["paragraphIndent"] = json!(s.trim());
                        has_any = true;
                    }
                    _ => {
                        return Err(ToolError::invalid_params(format!(
                            "{tool}: `paragraphIndent` 必须是布尔值或不超过 64 字符的字符串"
                        )));
                    }
                }
            }
            if let Some(pp) = normalized.get("profilePatch") {
                if !pp.is_object() {
                    return Err(ToolError::invalid_params(format!(
                        "{tool}: `profilePatch` 必须是对象"
                    )));
                }
                params["profilePatch"] = pp.clone();
                has_any = true;
            }
            if !has_any {
                return Err(ToolError::invalid_params(format!(
                    "{tool}: 至少需要提供一个样式或排版参数"
                )));
            }
            Ok(params)
        })();
        match build {
            Ok(params) => bridge_call(
                ctx,
                StateQuery::new("steward-creative-write").with_params(params),
            ),
            Err(e) => Box::pin(async move { Err(e) }),
        }
    }
}

#[cfg(test)]
#[path = "steward_review_creative_w3c5_tests.rs"]
mod w3c5_tests;
