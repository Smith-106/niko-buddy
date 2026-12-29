//! 总管家域 2（世界与资料域）与域 3（角色灵魂域）零 LLM MCP 工具（12 项：8 只读 + 4 常规写入）。
//!
//! 严格复用 `main-control-steward-world.ts` 与 `main-control-steward-character.ts`；
//! 排除 `upsert_canon_fact`、`world.upsert_section(mode="replace")`、`delete_custom_aura` 等 `hard_confirm` 动作。

use serde_json::{json, Value};

use crate::mcp_server::registry::{McpTool, ToolError};
use crate::mcp_server::session::SessionScope;
use crate::mcp_server::state_bridge::StateQuery;

use super::shared::*;

const MAX_SHORT: usize = 200;
const MAX_LONG: usize = 8_000;
const SOURCE_MAX_CHARS_MIN: u64 = 200;
const SOURCE_MAX_CHARS_MAX: u64 = 7_500;
const ALLOWED_SOURCE_PREFIXES: [&str; 5] = [
    "sources/",
    "QM/entities/",
    "QM/outlines/",
    "wiki/entities/",
    "wiki/outlines/",
];
const AURA_BINDING_ACTIONS: [&str; 2] = ["bind", "unbind"];

fn bridge_call<'a>(
    ctx: &'a ToolContext,
    query: StateQuery,
) -> ToolFuture<'a, Result<Value, ToolError>> {
    Box::pin(async move { ctx.bridge_query(query).await })
}

fn validate_safe_source_rel_path(raw: &str, tool: &str) -> Result<String, ToolError> {
    let normalized = validate_single_line_str(raw, tool, "relativePath", 1, 512)?
        .trim()
        .replace('\\', "/");
    let stripped = normalized.trim_start_matches("./");
    if stripped.is_empty()
        || stripped.starts_with('/')
        || stripped.ends_with('/')
        || stripped.contains(':')
        || stripped
            .split('/')
            .any(|seg| seg.is_empty() || seg == "." || seg == "..")
    {
        return Err(ToolError::invalid_params(format!(
            "{tool}: `relativePath` 必须是项目 sources/、QM/entities/、QM/outlines/、wiki/entities/ 或 wiki/outlines/ 内的安全相对文件路径（禁止绝对路径、盘符或 `..`）"
        )));
    }
    let in_allowed_dir = ALLOWED_SOURCE_PREFIXES
        .iter()
        .any(|prefix| stripped.starts_with(prefix) && stripped.len() > prefix.len());
    if !in_allowed_dir {
        return Err(ToolError::invalid_params(format!(
            "{tool}: `relativePath` 仅允许读取 sources/、QM/entities/、QM/outlines/、wiki/entities/ 或 wiki/outlines/ 下的资料文件"
        )));
    }
    Ok(stripped.to_string())
}

// ── 1. world.inspect (Read) ─────────────────────────────────────────────────

pub struct WorldInspectTool;

impl McpTool for WorldInspectTool {
    fn name(&self) -> &'static str {
        "world.inspect"
    }

    fn description(&self) -> &'static str {
        "Read-only: inspect full or single-layer world blueprint from .novel/world-blueprint.json with validation status."
    }

    fn input_schema(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "layer": { "type": "string", "enum": PLANNING_WORLD_LAYERS }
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
        let normalized = match normalize_strict_object_args(args, tool, &["layer"], &[]) {
            Ok(m) => Value::Object(m),
            Err(e) => return Box::pin(async move { Err(e) }),
        };
        let mut params = json!({ "action": "inspect_world" });
        match optional_enum_str(&normalized, tool, "layer", &PLANNING_WORLD_LAYERS) {
            Ok(Some(layer)) => params["layer"] = json!(layer),
            Ok(None) => {}
            Err(e) => return Box::pin(async move { Err(e) }),
        }
        bridge_call(
            ctx,
            StateQuery::new("steward-world-read").with_params(params),
        )
    }
}

// ── 2. world.upsert_section (Project) ───────────────────────────────────────

pub struct WorldUpsertSectionTool;

impl McpTool for WorldUpsertSectionTool {
    fn name(&self) -> &'static str {
        "world.upsert_section"
    }

    fn description(&self) -> &'static str {
        "Zero-LLM routine write: incrementally merge entries or structured sections (realityPolicy/axiomsStructured/powerSystems/locations/planes) into .novel/world-blueprint.json under withProjectLock. Destructive mode='replace' is forbidden via MCP."
    }

    fn required_scope(&self) -> SessionScope {
        SessionScope::Project
    }

    fn input_schema(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "worldType": { "type": "string" },
                "layer": { "type": "string", "enum": PLANNING_WORLD_LAYERS },
                "items": { "type": "array", "items": { "type": "string" } },
                "mode": { "type": "string", "enum": ["merge"] },
                "realityPolicy": { "type": "object" },
                "axiomsStructured": { "type": "array", "items": { "type": "object" } },
                "powerSystems": { "type": "array", "items": { "type": "object" } },
                "locations": { "type": "array", "items": { "type": "object" } },
                "planes": { "type": "array", "items": { "type": "object" } }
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
                "worldType",
                "layer",
                "items",
                "mode",
                "realityPolicy",
                "axiomsStructured",
                "powerSystems",
                "locations",
                "planes",
            ],
            &[],
        ) {
            Ok(m) => Value::Object(m),
            Err(e) => return Box::pin(async move { Err(e) }),
        };

        let build = (|| -> Result<Value, ToolError> {
            let mut params = json!({ "action": "upsert_world_section", "mode": "merge" });
            if let Some(mode) = optional_enum_str(&normalized, tool, "mode", &["merge"])? {
                params["mode"] = json!(mode);
            }
            let mut has_mutation = false;
            if let Some(wt) =
                validate_optional_non_empty_text(&normalized, tool, "worldType", MAX_SHORT, true)?
            {
                params["worldType"] = json!(wt);
                has_mutation = true;
            }
            if let Some(layer) =
                optional_enum_str(&normalized, tool, "layer", &PLANNING_WORLD_LAYERS)?
            {
                params["layer"] = json!(layer);
                has_mutation = true;
            }
            if let Some(v) = normalized.get("items") {
                params["items"] = json!(validate_planning_string_array(
                    v, tool, "items", 100, 1_000, false
                )?);
                has_mutation = true;
            }
            if let Some(rp) = normalized.get("realityPolicy") {
                if !rp.is_object() {
                    return Err(ToolError::invalid_params(format!(
                        "{tool}: `realityPolicy` 必须是对象"
                    )));
                }
                params["realityPolicy"] = rp.clone();
                has_mutation = true;
            }
            for arr_field in ["axiomsStructured", "powerSystems", "locations", "planes"] {
                if let Some(val) = normalized.get(arr_field) {
                    let arr = val.as_array().ok_or_else(|| {
                        ToolError::invalid_params(format!("{tool}: `{arr_field}` 必须是对象数组"))
                    })?;
                    if arr.len() > 80 {
                        return Err(ToolError::invalid_params(format!(
                            "{tool}: `{arr_field}` 最多 80 项"
                        )));
                    }
                    if !arr.iter().all(Value::is_object) {
                        return Err(ToolError::invalid_params(format!(
                            "{tool}: `{arr_field}` 每项必须是对象"
                        )));
                    }
                    params[arr_field] = val.clone();
                    has_mutation = true;
                }
            }
            if !has_mutation {
                return Err(ToolError::invalid_params(format!(
                    "{tool}: 至少需要提供一个世界设定写入字段"
                )));
            }
            Ok(params)
        })();

        match build {
            Ok(params) => bridge_call(
                ctx,
                StateQuery::new("steward-world-write").with_params(params),
            ),
            Err(e) => Box::pin(async move { Err(e) }),
        }
    }
}

// ── 3. world.list_assets (Read) ─────────────────────────────────────────────

pub struct WorldListAssetsTool;

impl McpTool for WorldListAssetsTool {
    fn name(&self) -> &'static str {
        "world.list_assets"
    }

    fn description(&self) -> &'static str {
        "Read-only: list project knowledge asset library snapshots or entries for a given libraryId."
    }

    fn input_schema(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "libraryId": { "type": "string" }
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
        let normalized = match normalize_strict_object_args(args, tool, &["libraryId"], &[]) {
            Ok(m) => Value::Object(m),
            Err(e) => return Box::pin(async move { Err(e) }),
        };
        let mut params = json!({ "action": "list_knowledge_assets" });
        match validate_optional_non_empty_text(&normalized, tool, "libraryId", 100, true) {
            Ok(Some(id)) => params["libraryId"] = json!(id),
            Ok(None) => {}
            Err(e) => return Box::pin(async move { Err(e) }),
        }
        bridge_call(
            ctx,
            StateQuery::new("steward-world-read").with_params(params),
        )
    }
}

// ── 4. world.list_sources (Read) ────────────────────────────────────────────

pub struct WorldListSourcesTool;

impl McpTool for WorldListSourcesTool {
    fn name(&self) -> &'static str {
        "world.list_sources"
    }

    fn description(&self) -> &'static str {
        "Read-only: list sandboxed reference files inside the project's sources/ directory."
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
            StateQuery::new("steward-world-read").with_params(json!({ "action": "list_sources" })),
        )
    }
}

// ── 5. world.read_source (Read) ─────────────────────────────────────────────

pub struct WorldReadSourceTool;

impl McpTool for WorldReadSourceTool {
    fn name(&self) -> &'static str {
        "world.read_source"
    }

    fn description(&self) -> &'static str {
        "[Deprecated: prefer knowledge.read] Read-only: read a single sandboxed reference file under sources/, QM/entities/, or QM/outlines/ (legacy wiki/ supported; bounded by maxChars up to 7500, rejects traversal)."
    }

    fn input_schema(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "relativePath": { "type": "string" },
                "maxChars": { "type": "integer", "minimum": SOURCE_MAX_CHARS_MIN, "maximum": SOURCE_MAX_CHARS_MAX }
            },
            "required": ["relativePath"],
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
            &["relativePath", "maxChars"],
            &["relativePath"],
        ) {
            Ok(m) => Value::Object(m),
            Err(e) => return Box::pin(async move { Err(e) }),
        };

        let build = (|| -> Result<Value, ToolError> {
            let raw_path = normalized
                .get("relativePath")
                .and_then(Value::as_str)
                .ok_or_else(|| {
                    ToolError::invalid_params(format!("{tool}: 需要字符串 relativePath"))
                })?;
            let safe_path = validate_safe_source_rel_path(raw_path, tool)?;
            let mut params = json!({
                "action": "read_source_file",
                "relativePath": safe_path,
            });
            if let Some(mc) = optional_int_in_range(
                &normalized,
                tool,
                "maxChars",
                SOURCE_MAX_CHARS_MIN,
                SOURCE_MAX_CHARS_MAX,
            )? {
                params["maxChars"] = json!(mc);
            }
            Ok(params)
        })();

        match build {
            Ok(params) => bridge_call(
                ctx,
                StateQuery::new("steward-world-read").with_params(params),
            ),
            Err(e) => Box::pin(async move { Err(e) }),
        }
    }
}

// ── 6. world.list_genres (Read) ─────────────────────────────────────────────

pub struct WorldListGenresTool;

impl McpTool for WorldListGenresTool {
    fn name(&self) -> &'static str {
        "world.list_genres"
    }

    fn description(&self) -> &'static str {
        "Read-only: list available genres, story modes, and current project genre binding."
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
            StateQuery::new("steward-world-read")
                .with_params(json!({ "action": "list_genres_and_modes" })),
        )
    }
}

// ── 7. world.set_genre (Project) ────────────────────────────────────────────

pub struct WorldSetGenreTool;

impl McpTool for WorldSetGenreTool {
    fn name(&self) -> &'static str {
        "world.set_genre"
    }

    fn description(&self) -> &'static str {
        "Zero-LLM routine write: bind project genre in novel config."
    }

    fn required_scope(&self) -> SessionScope {
        SessionScope::Project
    }

    fn input_schema(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "genre": { "type": "string" }
            },
            "required": ["genre"],
            "additionalProperties": false
        })
    }

    fn call<'a>(
        &'a self,
        ctx: &'a ToolContext,
        args: &'a Value,
    ) -> ToolFuture<'a, Result<Value, ToolError>> {
        let tool = self.name();
        let normalized = match normalize_strict_object_args(args, tool, &["genre"], &["genre"]) {
            Ok(m) => Value::Object(m),
            Err(e) => return Box::pin(async move { Err(e) }),
        };
        let build = (|| -> Result<Value, ToolError> {
            let genre = validate_optional_non_empty_text(&normalized, tool, "genre", 100, true)?
                .ok_or_else(|| ToolError::invalid_params(format!("{tool}: 需要非空 `genre`")))?;
            Ok(json!({
                "action": "set_project_genre",
                "genre": genre,
            }))
        })();

        match build {
            Ok(params) => bridge_call(
                ctx,
                StateQuery::new("steward-world-write").with_params(params),
            ),
            Err(e) => Box::pin(async move { Err(e) }),
        }
    }
}

// ── 8. character.list_auras (Read) ──────────────────────────────────────────

pub struct CharacterListAurasTool;

impl McpTool for CharacterListAurasTool {
    fn name(&self) -> &'static str {
        "character.list_auras"
    }

    fn description(&self) -> &'static str {
        "Read-only: list built-in and custom character soul auras, bindings, and bindable characters from .novel/character-auras.json."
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
            StateQuery::new("steward-character-read")
                .with_params(json!({ "action": "list_auras" })),
        )
    }
}

// ── 9. character.get_aura (Read) ────────────────────────────────────────────

pub struct CharacterGetAuraTool;

impl McpTool for CharacterGetAuraTool {
    fn name(&self) -> &'static str {
        "character.get_aura"
    }

    fn description(&self) -> &'static str {
        "Read-only: get full details of a character soul aura by auraId or name."
    }

    fn input_schema(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "auraId": { "type": "string" },
                "name": { "type": "string" }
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
        let normalized = match normalize_strict_object_args(args, tool, &["auraId", "name"], &[]) {
            Ok(m) => Value::Object(m),
            Err(e) => return Box::pin(async move { Err(e) }),
        };
        let build = (|| -> Result<Value, ToolError> {
            let aura_id =
                validate_optional_non_empty_text(&normalized, tool, "auraId", MAX_SHORT, true)?;
            let name =
                validate_optional_non_empty_text(&normalized, tool, "name", MAX_SHORT, true)?;
            if aura_id.is_none() && name.is_none() {
                return Err(ToolError::invalid_params(format!(
                    "{tool}: 必须提供 `auraId` 或 `name` 至少之一"
                )));
            }
            let mut params = json!({ "action": "get_aura" });
            if let Some(v) = aura_id {
                params["auraId"] = json!(v);
            }
            if let Some(v) = name {
                params["name"] = json!(v);
            }
            Ok(params)
        })();

        match build {
            Ok(params) => bridge_call(
                ctx,
                StateQuery::new("steward-character-read").with_params(params),
            ),
            Err(e) => Box::pin(async move { Err(e) }),
        }
    }
}

// ── 10. character.inspect_states (Read) ─────────────────────────────────────

pub struct CharacterInspectStatesTool;

impl McpTool for CharacterInspectStatesTool {
    fn name(&self) -> &'static str {
        "character.inspect_states"
    }

    fn description(&self) -> &'static str {
        "Read-only: jointly inspect character states alongside their soul aura bindings."
    }

    fn input_schema(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "characterName": { "type": "string" }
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
        let normalized = match normalize_strict_object_args(args, tool, &["characterName"], &[]) {
            Ok(m) => Value::Object(m),
            Err(e) => return Box::pin(async move { Err(e) }),
        };
        let mut params = json!({ "action": "inspect_character_states" });
        match validate_optional_non_empty_text(&normalized, tool, "characterName", MAX_SHORT, true)
        {
            Ok(Some(v)) => params["characterName"] = json!(v),
            Ok(None) => {}
            Err(e) => return Box::pin(async move { Err(e) }),
        }
        bridge_call(
            ctx,
            StateQuery::new("steward-character-read").with_params(params),
        )
    }
}

// ── 11. character.upsert_aura (Project) ─────────────────────────────────────

pub struct CharacterUpsertAuraTool;

impl McpTool for CharacterUpsertAuraTool {
    fn name(&self) -> &'static str {
        "character.upsert_aura"
    }

    fn description(&self) -> &'static str {
        "Zero-LLM routine write: create or update a custom character soul aura in .novel/character-auras.json. Deleting auras is forbidden via MCP."
    }

    fn required_scope(&self) -> SessionScope {
        SessionScope::Project
    }

    fn input_schema(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "auraId": { "type": "string" },
                "name": { "type": "string" },
                "category": { "type": "string" },
                "sourceNote": { "type": "string" },
                "corpus": { "type": "string" },
                "styleDescription": { "type": "string" },
                "behaviorRules": { "type": "string" },
                "boundaries": { "type": "string" },
                "notes": { "type": "string" },
                "expressionDna": { "type": "string" },
                "mentalModel": { "type": "string" },
                "decisionHeuristics": { "type": "string" },
                "valueAntiPatterns": { "type": "string" },
                "honestyBoundaries": { "type": "string" }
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
                "auraId",
                "name",
                "category",
                "sourceNote",
                "corpus",
                "styleDescription",
                "behaviorRules",
                "boundaries",
                "notes",
                "expressionDna",
                "mentalModel",
                "decisionHeuristics",
                "valueAntiPatterns",
                "honestyBoundaries",
            ],
            &[],
        ) {
            Ok(m) => Value::Object(m),
            Err(e) => return Box::pin(async move { Err(e) }),
        };

        let build = (|| -> Result<Value, ToolError> {
            let aura_id =
                validate_optional_non_empty_text(&normalized, tool, "auraId", MAX_SHORT, true)?;
            let name =
                validate_optional_non_empty_text(&normalized, tool, "name", MAX_SHORT, true)?;
            if aura_id.is_none() && name.is_none() {
                return Err(ToolError::invalid_params(format!(
                    "{tool}: 创建自定义灵魂需要 `name`，更新需要 `auraId`"
                )));
            }
            let mut params = json!({ "action": "upsert_custom_aura" });
            if let Some(v) = aura_id {
                params["auraId"] = json!(v);
            }
            if let Some(v) = name {
                params["name"] = json!(v);
            }
            if let Some(cat) =
                validate_optional_text_allow_empty(&normalized, tool, "category", MAX_SHORT, true)?
            {
                params["category"] = json!(cat);
            }
            for field in [
                "sourceNote",
                "corpus",
                "styleDescription",
                "behaviorRules",
                "boundaries",
                "notes",
                "expressionDna",
                "mentalModel",
                "decisionHeuristics",
                "valueAntiPatterns",
                "honestyBoundaries",
            ] {
                if let Some(val) =
                    validate_optional_text_allow_empty(&normalized, tool, field, MAX_LONG, false)?
                {
                    params[field] = json!(val);
                }
            }
            Ok(params)
        })();

        match build {
            Ok(params) => bridge_call(
                ctx,
                StateQuery::new("steward-character-write").with_params(params),
            ),
            Err(e) => Box::pin(async move { Err(e) }),
        }
    }
}

// ── 12. character.set_aura_binding (Project) ────────────────────────────────

pub struct CharacterSetAuraBindingTool;

impl McpTool for CharacterSetAuraBindingTool {
    fn name(&self) -> &'static str {
        "character.set_aura_binding"
    }

    fn description(&self) -> &'static str {
        "Zero-LLM routine write: bind or unbind a character's soul aura in .novel/character-auras.json."
    }

    fn required_scope(&self) -> SessionScope {
        SessionScope::Project
    }

    fn input_schema(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "operation": { "type": "string", "enum": AURA_BINDING_ACTIONS },
                "characterName": { "type": "string" },
                "auraId": { "type": "string" },
                "aliases": { "type": "array", "items": { "type": "string" } }
            },
            "required": ["operation", "characterName"],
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
            &["operation", "characterName", "auraId", "aliases"],
            &["operation", "characterName"],
        ) {
            Ok(m) => Value::Object(m),
            Err(e) => return Box::pin(async move { Err(e) }),
        };

        let build = (|| -> Result<Value, ToolError> {
            let op = optional_enum_str(&normalized, tool, "operation", &AURA_BINDING_ACTIONS)?
                .ok_or_else(|| {
                    ToolError::invalid_params(format!("{tool}: 需要 operation (bind/unbind)"))
                })?;
            let char_name = validate_optional_non_empty_text(
                &normalized,
                tool,
                "characterName",
                MAX_SHORT,
                true,
            )?
            .ok_or_else(|| ToolError::invalid_params(format!("{tool}: 需要非空 characterName")))?;
            let aura_id =
                validate_optional_non_empty_text(&normalized, tool, "auraId", MAX_SHORT, true)?;
            if op == "bind" && aura_id.is_none() {
                return Err(ToolError::invalid_params(format!(
                    "{tool}: operation='bind' 必须提供非空 `auraId`"
                )));
            }
            let action = if op == "bind" {
                "bind_character_aura"
            } else {
                "unbind_character_aura"
            };
            let mut params = json!({
                "action": action,
                "characterName": char_name,
            });
            if let Some(id) = aura_id {
                params["auraId"] = json!(id);
            }
            if let Some(v) = normalized.get("aliases") {
                params["aliases"] = json!(validate_planning_string_array(
                    v, tool, "aliases", 30, 80, true
                )?);
            }
            Ok(params)
        })();

        match build {
            Ok(params) => bridge_call(
                ctx,
                StateQuery::new("steward-character-write").with_params(params),
            ),
            Err(e) => Box::pin(async move { Err(e) }),
        }
    }
}

#[cfg(test)]
#[path = "steward_world_character_w3c4_tests.rs"]
mod w3c4_tests;
