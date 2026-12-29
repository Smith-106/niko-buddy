//! 总管家域 1：规划与长篇台账域零 LLM MCP 工具（8 项：4 只读 + 4 常规写入）。
//!
//! 严格复用前端 `main-control-steward-planning.ts` 锚点逻辑；
//! 全部 `hard_confirm` 破坏性操作（`delete_*`、整章 `beats` 覆写、整份 `calendar` 替换）
//! 均在协议层与桥接层双重 fail-closed 拦截。

use serde_json::{json, Value};

use crate::mcp_server::registry::{McpTool, ToolError};
use crate::mcp_server::session::SessionScope;
use crate::mcp_server::state_bridge::StateQuery;

use super::shared::*;

const SCENE_FUNCTIONS: [&str; 7] = [
    "hook",
    "escalation",
    "turning",
    "payoff",
    "foreshadow",
    "transition",
    "cliffhanger",
];
const CHRONICLE_IMPORTANCE: [&str; 3] = ["minor", "major", "turning_point"];
const MAX_STEWARD_SHORT_TEXT: usize = 200;
const MAX_STEWARD_LONG_TEXT: usize = 4_000;

fn bridge_call<'a>(
    ctx: &'a ToolContext,
    query: StateQuery,
) -> ToolFuture<'a, Result<Value, ToolError>> {
    Box::pin(async move { ctx.bridge_query(query).await })
}

fn validate_optional_pos_u64(
    args: &Value,
    tool: &str,
    field: &str,
    max_val: u64,
) -> Result<Option<u64>, ToolError> {
    optional_int_in_range(args, tool, field, 1, max_val)
}

fn validate_optional_number(
    args: &Value,
    tool: &str,
    field: &str,
) -> Result<Option<f64>, ToolError> {
    match args.get(field) {
        None | Some(Value::Null) => Ok(None),
        Some(v) => match v.as_f64() {
            Some(n) if n.is_finite() => Ok(Some(n)),
            _ => Err(ToolError::invalid_params(format!(
                "{tool}: `{field}` 必须是有限数字"
            ))),
        },
    }
}

// ── 1. planning.list_scene_beats (Read) ─────────────────────────────────────

pub struct PlanningListSceneBeatsTool;

impl McpTool for PlanningListSceneBeatsTool {
    fn name(&self) -> &'static str {
        "planning.list_scene_beats"
    }

    fn description(&self) -> &'static str {
        "Read-only: list 6-element scene beats from .novel/outline-model.json (supports chapterNumber, volume, fromChapter, toChapter, summaryOnly, and page/offset/limit pagination)."
    }

    fn input_schema(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "chapterNumber": { "type": "integer", "minimum": 1, "maximum": PLANNING_MAX_CHAPTER_NUM },
                "volume": { "type": "integer", "minimum": 1, "maximum": PLANNING_MAX_VOLUME_NUM },
                "fromChapter": { "type": "integer", "minimum": 1, "maximum": PLANNING_MAX_CHAPTER_NUM },
                "toChapter": { "type": "integer", "minimum": 1, "maximum": PLANNING_MAX_CHAPTER_NUM },
                "summaryOnly": { "type": "boolean" },
                "page": { "type": "integer", "minimum": 1, "maximum": 10000 },
                "offset": { "type": "integer", "minimum": 0, "maximum": 100000 },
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
        let normalized = match normalize_strict_object_args(
            args,
            tool,
            &[
                "chapterNumber",
                "volume",
                "fromChapter",
                "toChapter",
                "summaryOnly",
                "page",
                "offset",
                "limit",
            ],
            &[],
        ) {
            Ok(m) => Value::Object(m),
            Err(e) => return Box::pin(async move { Err(e) }),
        };
        let build = (|| -> Result<Value, ToolError> {
            let mut params = json!({ "action": "list_scene_beats" });
            for (field, max_v) in [
                ("chapterNumber", PLANNING_MAX_CHAPTER_NUM),
                ("volume", PLANNING_MAX_VOLUME_NUM),
                ("fromChapter", PLANNING_MAX_CHAPTER_NUM),
                ("toChapter", PLANNING_MAX_CHAPTER_NUM),
                ("page", 10_000),
                ("limit", 100),
            ] {
                if let Some(val) = validate_optional_pos_u64(&normalized, tool, field, max_v)? {
                    params[field] = json!(val);
                }
            }
            if let Some(offset) = optional_int_in_range(&normalized, tool, "offset", 0, 100_000)? {
                params["offset"] = json!(offset);
            }
            if params.get("page").is_some() && params.get("offset").is_some() {
                return Err(ToolError::invalid_params(format!(
                    "{tool}: `page` 与 `offset` 不可同时传入"
                )));
            }
            if let (Some(from_ch), Some(to_ch)) = (
                params.get("fromChapter").and_then(Value::as_u64),
                params.get("toChapter").and_then(Value::as_u64),
            ) {
                if from_ch > to_ch {
                    return Err(ToolError::invalid_params(format!(
                        "{tool}: `fromChapter` ({from_ch}) 不能大于 `toChapter` ({to_ch})"
                    )));
                }
            }
            if let Some(summary_only) = optional_bool(&normalized, tool, "summaryOnly")? {
                params["summaryOnly"] = json!(summary_only);
            }
            Ok(params)
        })();
        match build {
            Ok(params) => bridge_call(
                ctx,
                StateQuery::new("steward-planning-read").with_params(params),
            ),
            Err(e) => Box::pin(async move { Err(e) }),
        }
    }
}

// ── 2. planning.upsert_scene_beat (Project) ─────────────────────────────────

pub struct PlanningUpsertSceneBeatTool;

impl McpTool for PlanningUpsertSceneBeatTool {
    fn name(&self) -> &'static str {
        "planning.upsert_scene_beat"
    }

    fn description(&self) -> &'static str {
        "Zero-LLM routine write: incrementally upsert a single 6-element scene beat in .novel/outline-model.json (under withProjectLock). Full-chapter bulk replace/clear is forbidden via MCP."
    }

    fn required_scope(&self) -> SessionScope {
        SessionScope::Project
    }

    fn input_schema(&self) -> Value {
        with_lease_schema_properties(json!({
            "type": "object",
            "properties": {
                "chapterNumber": { "type": "integer", "minimum": 1, "maximum": PLANNING_MAX_CHAPTER_NUM },
                "volumeNumber": { "type": "integer", "minimum": 1, "maximum": PLANNING_MAX_VOLUME_NUM },
                "chapterTitle": { "type": "string" },
                "chapterGoal": { "type": "string" },
                "beatId": { "type": "string" },
                "title": { "type": "string" },
                "entryState": { "type": "string" },
                "goal": { "type": "string" },
                "keyChoice": { "type": "string" },
                "consequence": { "type": "string" },
                "exitState": { "type": "string" },
                "sceneFunction": { "type": "string", "enum": SCENE_FUNCTIONS },
                "pov": { "type": "string" },
                "characters": { "type": "array", "items": { "type": "string" } },
                "targetWords": { "type": "integer", "minimum": 1, "maximum": 50000 }
            },
            "required": ["chapterNumber"],
            "additionalProperties": false
        }))
    }

    fn call<'a>(
        &'a self,
        ctx: &'a ToolContext,
        args: &'a Value,
    ) -> ToolFuture<'a, Result<Value, ToolError>> {
        let tool = self.name();
        let normalized = match normalize_strict_lease_object_args(
            args,
            tool,
            &[
                "chapterNumber",
                "volumeNumber",
                "chapterTitle",
                "chapterGoal",
                "beatId",
                "title",
                "entryState",
                "goal",
                "keyChoice",
                "consequence",
                "exitState",
                "sceneFunction",
                "pov",
                "characters",
                "targetWords",
            ],
            &["chapterNumber"],
        ) {
            Ok(m) => Value::Object(m),
            Err(e) => return Box::pin(async move { Err(e) }),
        };

        let build = (|| -> Result<Value, ToolError> {
            let mut params = json!({ "action": "upsert_scene_beat" });
            let ch = validate_optional_pos_u64(
                &normalized,
                tool,
                "chapterNumber",
                PLANNING_MAX_CHAPTER_NUM,
            )?
            .ok_or_else(|| {
                ToolError::invalid_params(format!("{tool}: 需要正整数 chapterNumber"))
            })?;
            params["chapterNumber"] = json!(ch);
            if let Some(v) = validate_optional_pos_u64(
                &normalized,
                tool,
                "volumeNumber",
                PLANNING_MAX_VOLUME_NUM,
            )? {
                params["volumeNumber"] = json!(v);
            }
            if let Some(tw) = validate_optional_pos_u64(&normalized, tool, "targetWords", 50_000)? {
                params["targetWords"] = json!(tw);
            }
            if let Some(sf) =
                optional_enum_str(&normalized, tool, "sceneFunction", &SCENE_FUNCTIONS)?
            {
                params["sceneFunction"] = json!(sf);
            }
            for field in ["chapterTitle", "beatId", "title", "pov"] {
                if let Some(val) = validate_optional_non_empty_text(
                    &normalized,
                    tool,
                    field,
                    MAX_STEWARD_SHORT_TEXT,
                    true,
                )? {
                    params[field] = json!(val);
                }
            }
            for field in [
                "chapterGoal",
                "entryState",
                "goal",
                "keyChoice",
                "consequence",
                "exitState",
            ] {
                if let Some(val) = validate_optional_text_allow_empty(
                    &normalized,
                    tool,
                    field,
                    MAX_STEWARD_LONG_TEXT,
                    false,
                )? {
                    params[field] = json!(val);
                }
            }
            if let Some(v) = normalized.get("characters") {
                let list = validate_planning_string_array(v, tool, "characters", 40, 120, true)?;
                params["characters"] = json!(list);
            }
            forward_lease_fields(&normalized, &mut params);
            Ok(params)
        })();

        match build {
            Ok(params) => bridge_call(
                ctx,
                StateQuery::new("steward-planning-write").with_params(params),
            ),
            Err(e) => Box::pin(async move { Err(e) }),
        }
    }
}

// ── 3. planning.list_storylines (Read) ──────────────────────────────────────

pub struct PlanningListStorylinesTool;

impl McpTool for PlanningListStorylinesTool {
    fn name(&self) -> &'static str {
        "planning.list_storylines"
    }

    fn description(&self) -> &'static str {
        "Read-only: list main volume arcs and subplot lanes from .novel/outline-model.json and .novel/subplot-board.json."
    }

    fn input_schema(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "status": { "type": "string", "enum": PLANNING_SUBPLOT_STATUSES }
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
        let normalized = match normalize_strict_object_args(args, tool, &["status"], &[]) {
            Ok(m) => Value::Object(m),
            Err(e) => return Box::pin(async move { Err(e) }),
        };
        let mut params = json!({ "action": "list_storylines" });
        match optional_enum_str(&normalized, tool, "status", &PLANNING_SUBPLOT_STATUSES) {
            Ok(Some(st)) => params["status"] = json!(st),
            Ok(None) => {}
            Err(e) => return Box::pin(async move { Err(e) }),
        }
        bridge_call(
            ctx,
            StateQuery::new("steward-planning-read").with_params(params),
        )
    }
}

// ── 4. planning.upsert_storyline (Project) ──────────────────────────────────

pub struct PlanningUpsertStorylineTool;

impl McpTool for PlanningUpsertStorylineTool {
    fn name(&self) -> &'static str {
        "planning.upsert_storyline"
    }

    fn description(&self) -> &'static str {
        "Zero-LLM routine write: create or update a storyline/subplot lane in .novel/subplot-board.json (under withProjectLock). Never deletes lanes."
    }

    fn required_scope(&self) -> SessionScope {
        SessionScope::Project
    }

    fn input_schema(&self) -> Value {
        with_lease_schema_properties(json!({
            "type": "object",
            "properties": {
                "id": { "type": "string" },
                "title": { "type": "string" },
                "status": { "type": "string", "enum": PLANNING_SUBPLOT_STATUSES },
                "startChapter": { "type": "integer", "minimum": 1, "maximum": PLANNING_MAX_CHAPTER_NUM },
                "targetResolutionChapter": { "type": "integer", "minimum": 1, "maximum": PLANNING_MAX_CHAPTER_NUM },
                "resolvedChapter": { "type": "integer", "minimum": 1, "maximum": PLANNING_MAX_CHAPTER_NUM },
                "lastSeenChapter": { "type": "integer", "minimum": 1, "maximum": PLANNING_MAX_CHAPTER_NUM },
                "relatedCharacters": { "type": "array", "items": { "type": "string" } },
                "summary": { "type": "string" },
                "progressNote": { "type": "string" },
                "notes": { "type": "string" },
                "abandoned": { "type": "boolean" }
            },
            "additionalProperties": false
        }))
    }

    fn call<'a>(
        &'a self,
        ctx: &'a ToolContext,
        args: &'a Value,
    ) -> ToolFuture<'a, Result<Value, ToolError>> {
        let tool = self.name();
        let normalized = match normalize_strict_lease_object_args(
            args,
            tool,
            &[
                "id",
                "title",
                "status",
                "startChapter",
                "targetResolutionChapter",
                "resolvedChapter",
                "lastSeenChapter",
                "relatedCharacters",
                "summary",
                "progressNote",
                "notes",
                "abandoned",
            ],
            &[],
        ) {
            Ok(m) => Value::Object(m),
            Err(e) => return Box::pin(async move { Err(e) }),
        };

        let build = (|| -> Result<Value, ToolError> {
            let id = validate_optional_non_empty_text(
                &normalized,
                tool,
                "id",
                MAX_STEWARD_SHORT_TEXT,
                true,
            )?;
            let title = validate_optional_non_empty_text(
                &normalized,
                tool,
                "title",
                MAX_STEWARD_SHORT_TEXT,
                true,
            )?;
            if id.is_none() && title.is_none() {
                return Err(ToolError::invalid_params(format!(
                    "{tool}: 必须提供 `id` 或 `title` 至少之一"
                )));
            }
            let mut params = json!({ "action": "upsert_storyline" });
            if let Some(v) = id {
                params["id"] = json!(v);
            }
            if let Some(v) = title {
                params["title"] = json!(v);
            }
            if let Some(st) =
                optional_enum_str(&normalized, tool, "status", &PLANNING_SUBPLOT_STATUSES)?
            {
                params["status"] = json!(st);
            }
            for field in [
                "startChapter",
                "targetResolutionChapter",
                "resolvedChapter",
                "lastSeenChapter",
            ] {
                if let Some(n) =
                    validate_optional_pos_u64(&normalized, tool, field, PLANNING_MAX_CHAPTER_NUM)?
                {
                    params[field] = json!(n);
                }
            }
            if let Some(v) = normalized.get("relatedCharacters") {
                params["relatedCharacters"] = json!(validate_planning_string_array(
                    v,
                    tool,
                    "relatedCharacters",
                    40,
                    120,
                    true
                )?);
            }
            for field in ["summary", "progressNote", "notes"] {
                if let Some(val) = validate_optional_text_allow_empty(
                    &normalized,
                    tool,
                    field,
                    MAX_STEWARD_LONG_TEXT,
                    false,
                )? {
                    params[field] = json!(val);
                }
            }
            if let Some(ab) = optional_bool(&normalized, tool, "abandoned")? {
                params["abandoned"] = json!(ab);
            }
            forward_lease_fields(&normalized, &mut params);
            Ok(params)
        })();

        match build {
            Ok(params) => bridge_call(
                ctx,
                StateQuery::new("steward-planning-write").with_params(params),
            ),
            Err(e) => Box::pin(async move { Err(e) }),
        }
    }
}

// ── 5. planning.list_chronicle (Read) ───────────────────────────────────────

pub struct PlanningListChronicleTool;

impl McpTool for PlanningListChronicleTool {
    fn name(&self) -> &'static str {
        "planning.list_chronicle"
    }

    fn description(&self) -> &'static str {
        "Read-only: list story chronicle timeline events and custom calendar metadata from .novel/timeline.json."
    }

    fn input_schema(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "fromChapter": { "type": "integer", "minimum": 1, "maximum": PLANNING_MAX_CHAPTER_NUM },
                "toChapter": { "type": "integer", "minimum": 1, "maximum": PLANNING_MAX_CHAPTER_NUM },
                "era": { "type": "string" }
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
            &["fromChapter", "toChapter", "era"],
            &[],
        ) {
            Ok(m) => Value::Object(m),
            Err(e) => return Box::pin(async move { Err(e) }),
        };

        let build = (|| -> Result<Value, ToolError> {
            let mut params = json!({ "action": "list_chronicle_events" });
            for field in ["fromChapter", "toChapter"] {
                if let Some(n) =
                    validate_optional_pos_u64(&normalized, tool, field, PLANNING_MAX_CHAPTER_NUM)?
                {
                    params[field] = json!(n);
                }
            }
            if let Some(era) = validate_optional_non_empty_text(
                &normalized,
                tool,
                "era",
                MAX_STEWARD_SHORT_TEXT,
                true,
            )? {
                params["era"] = json!(era);
            }
            Ok(params)
        })();

        match build {
            Ok(params) => bridge_call(
                ctx,
                StateQuery::new("steward-planning-read").with_params(params),
            ),
            Err(e) => Box::pin(async move { Err(e) }),
        }
    }
}

// ── 6. planning.upsert_chronicle (Project) ──────────────────────────────────

pub struct PlanningUpsertChronicleTool;

impl McpTool for PlanningUpsertChronicleTool {
    fn name(&self) -> &'static str {
        "planning.upsert_chronicle"
    }

    fn description(&self) -> &'static str {
        "Zero-LLM routine write: append or update a single story chronicle event in .novel/timeline.json. Whole-calendar replacement and event deletion are forbidden via MCP."
    }

    fn required_scope(&self) -> SessionScope {
        SessionScope::Project
    }

    fn input_schema(&self) -> Value {
        with_lease_schema_properties(json!({
            "type": "object",
            "properties": {
                "chapterNumber": { "type": "integer", "minimum": 1, "maximum": PLANNING_MAX_CHAPTER_NUM },
                "event": { "type": "string" },
                "eventKey": { "type": "string", "minLength": 1, "maxLength": 120 },
                "calendarLabel": { "type": "string" },
                "era": { "type": "string" },
                "importance": { "type": "string", "enum": CHRONICLE_IMPORTANCE }
            },
            "required": ["chapterNumber", "event"],
            "additionalProperties": false
        }))
    }

    fn call<'a>(
        &'a self,
        ctx: &'a ToolContext,
        args: &'a Value,
    ) -> ToolFuture<'a, Result<Value, ToolError>> {
        let tool = self.name();
        let normalized = match normalize_strict_lease_object_args(
            args,
            tool,
            &[
                "chapterNumber",
                "event",
                "eventKey",
                "calendarLabel",
                "era",
                "importance",
            ],
            &["chapterNumber", "event"],
        ) {
            Ok(m) => Value::Object(m),
            Err(e) => return Box::pin(async move { Err(e) }),
        };

        let build = (|| -> Result<Value, ToolError> {
            let ch = validate_optional_pos_u64(
                &normalized,
                tool,
                "chapterNumber",
                PLANNING_MAX_CHAPTER_NUM,
            )?
            .ok_or_else(|| {
                ToolError::invalid_params(format!("{tool}: 需要正整数 chapterNumber"))
            })?;
            let event = validate_optional_non_empty_text(
                &normalized,
                tool,
                "event",
                MAX_STEWARD_LONG_TEXT,
                false,
            )?
            .ok_or_else(|| ToolError::invalid_params(format!("{tool}: 需要非空 event")))?;

            let mut params = json!({
                "action": "upsert_chronicle_event",
                "chapterNumber": ch,
                "event": event,
            });
            for field in ["eventKey", "calendarLabel", "era"] {
                let max_len = if field == "eventKey" {
                    120
                } else {
                    MAX_STEWARD_SHORT_TEXT
                };
                if let Some(val) =
                    validate_optional_non_empty_text(&normalized, tool, field, max_len, true)?
                {
                    params[field] = json!(val);
                }
            }
            if let Some(imp) =
                optional_enum_str(&normalized, tool, "importance", &CHRONICLE_IMPORTANCE)?
            {
                params["importance"] = json!(imp);
            }
            forward_lease_fields(&normalized, &mut params);
            Ok(params)
        })();

        match build {
            Ok(params) => bridge_call(
                ctx,
                StateQuery::new("steward-planning-write").with_params(params),
            ),
            Err(e) => Box::pin(async move { Err(e) }),
        }
    }
}

// ── 7. planning.inspect_state_ledger (Read) ─────────────────────────────────

pub struct PlanningInspectStateLedgerTool;

impl McpTool for PlanningInspectStateLedgerTool {
    fn name(&self) -> &'static str {
        "planning.inspect_state_ledger"
    }

    fn description(&self) -> &'static str {
        "[Deprecated: prefer character.inspect_states] Read-only: inspect character states, cultivation realms, and item/resource ledger from .novel/character-states.json and .novel/resource-ledger.json."
    }

    fn input_schema(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "characterName": { "type": "string" },
                "asOfChapter": { "type": "integer", "minimum": 0, "maximum": PLANNING_MAX_CHAPTER_NUM },
                "dedupeCanonical": { "type": "boolean" }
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
            &["characterName", "asOfChapter", "dedupeCanonical"],
            &[],
        ) {
            Ok(m) => Value::Object(m),
            Err(e) => return Box::pin(async move { Err(e) }),
        };
        let build = (|| -> Result<Value, ToolError> {
            let mut params = json!({ "action": "inspect_state_ledger" });
            if let Some(name) = validate_optional_non_empty_text(
                &normalized,
                tool,
                "characterName",
                MAX_STEWARD_SHORT_TEXT,
                true,
            )? {
                params["characterName"] = json!(name);
            }
            if let Some(as_of) = optional_int_in_range(
                &normalized,
                tool,
                "asOfChapter",
                0,
                PLANNING_MAX_CHAPTER_NUM,
            )? {
                params["asOfChapter"] = json!(as_of);
            }
            if let Some(dedupe) = optional_bool(&normalized, tool, "dedupeCanonical")? {
                params["dedupeCanonical"] = json!(dedupe);
            }
            Ok(params)
        })();
        match build {
            Ok(params) => bridge_call(
                ctx,
                StateQuery::new("steward-planning-read").with_params(params),
            ),
            Err(e) => Box::pin(async move { Err(e) }),
        }
    }
}

// ── 8. planning.upsert_character_state (Project) ────────────────────────────

pub struct PlanningUpsertCharacterStateTool;

impl McpTool for PlanningUpsertCharacterStateTool {
    fn name(&self) -> &'static str {
        "planning.upsert_character_state"
    }

    fn description(&self) -> &'static str {
        "Zero-LLM routine write: incrementally update a character's location/status/equipment/abilities/cultivation realm and optional item ledger balance (under withProjectLock)."
    }

    fn required_scope(&self) -> SessionScope {
        SessionScope::Project
    }

    fn input_schema(&self) -> Value {
        with_lease_schema_properties(json!({
            "type": "object",
            "properties": {
                "characterName": { "type": "string" },
                "chapterNumber": { "type": "integer", "minimum": 1, "maximum": PLANNING_MAX_CHAPTER_NUM },
                "currentLocation": { "type": "string" },
                "status": { "type": "string" },
                "equipment": { "type": "array", "items": { "type": "string" } },
                "abilities": { "type": "array", "items": { "type": "string" } },
                "realm": { "type": "string" },
                "stage": { "type": "string" },
                "system": { "type": "string" },
                "bottleneck": { "type": "string" },
                "powerNote": { "type": "string" },
                "note": { "type": "string" },
                "itemName": { "type": "string" },
                "canonicalKey": { "type": "string", "minLength": 1, "maxLength": 120 },
                "itemBalance": { "type": "number" },
                "itemUnit": { "type": "string" },
                "isAlive": { "type": "boolean" },
                "deathChapter": { "type": "integer", "minimum": 1, "maximum": PLANNING_MAX_CHAPTER_NUM },
                "overwriteFuture": { "type": "boolean" },
                "pruneFutureAfterChapter": { "type": "integer", "minimum": 0, "maximum": PLANNING_MAX_CHAPTER_NUM }
            },
            "required": ["characterName"],
            "additionalProperties": false
        }))
    }

    fn call<'a>(
        &'a self,
        ctx: &'a ToolContext,
        args: &'a Value,
    ) -> ToolFuture<'a, Result<Value, ToolError>> {
        let tool = self.name();
        let normalized = match normalize_strict_lease_object_args(
            args,
            tool,
            &[
                "characterName",
                "chapterNumber",
                "currentLocation",
                "status",
                "equipment",
                "abilities",
                "realm",
                "stage",
                "system",
                "bottleneck",
                "powerNote",
                "note",
                "itemName",
                "canonicalKey",
                "itemBalance",
                "itemUnit",
                "isAlive",
                "deathChapter",
                "overwriteFuture",
                "pruneFutureAfterChapter",
            ],
            &["characterName"],
        ) {
            Ok(m) => Value::Object(m),
            Err(e) => return Box::pin(async move { Err(e) }),
        };

        let build = (|| -> Result<Value, ToolError> {
            let name = validate_optional_non_empty_text(
                &normalized,
                tool,
                "characterName",
                MAX_STEWARD_SHORT_TEXT,
                true,
            )?
            .ok_or_else(|| ToolError::invalid_params(format!("{tool}: 需要非空 characterName")))?;

            let mut params = json!({
                "action": "upsert_character_state",
                "characterName": name,
            });
            for field in ["chapterNumber", "deathChapter"] {
                if let Some(n) =
                    validate_optional_pos_u64(&normalized, tool, field, PLANNING_MAX_CHAPTER_NUM)?
                {
                    params[field] = json!(n);
                }
            }
            if let Some(prune) = optional_int_in_range(
                &normalized,
                tool,
                "pruneFutureAfterChapter",
                0,
                PLANNING_MAX_CHAPTER_NUM,
            )? {
                params["pruneFutureAfterChapter"] = json!(prune);
            }
            if let Some(overwrite) = optional_bool(&normalized, tool, "overwriteFuture")? {
                params["overwriteFuture"] = json!(overwrite);
            }
            for field in [
                "currentLocation",
                "status",
                "realm",
                "stage",
                "system",
                "bottleneck",
                "itemName",
                "canonicalKey",
                "itemUnit",
            ] {
                let max_len = if field == "canonicalKey" {
                    120
                } else {
                    MAX_STEWARD_SHORT_TEXT
                };
                if let Some(val) =
                    validate_optional_text_allow_empty(&normalized, tool, field, max_len, true)?
                {
                    params[field] = json!(val);
                }
            }
            for field in ["powerNote", "note"] {
                if let Some(val) = validate_optional_text_allow_empty(
                    &normalized,
                    tool,
                    field,
                    MAX_STEWARD_LONG_TEXT,
                    false,
                )? {
                    params[field] = json!(val);
                }
            }
            for field in ["equipment", "abilities"] {
                if let Some(v) = normalized.get(field) {
                    params[field] = json!(validate_planning_string_array(
                        v, tool, field, 50, 120, true
                    )?);
                }
            }
            if let Some(bal) = validate_optional_number(&normalized, tool, "itemBalance")? {
                params["itemBalance"] = json!(bal);
            }
            if let Some(alive) = optional_bool(&normalized, tool, "isAlive")? {
                params["isAlive"] = json!(alive);
            }
            forward_lease_fields(&normalized, &mut params);
            Ok(params)
        })();

        match build {
            Ok(params) => bridge_call(
                ctx,
                StateQuery::new("steward-planning-write").with_params(params),
            ),
            Err(e) => Box::pin(async move { Err(e) }),
        }
    }
}

#[cfg(test)]
#[path = "steward_planning_w3c4_tests.rs"]
mod w3c4_tests;
