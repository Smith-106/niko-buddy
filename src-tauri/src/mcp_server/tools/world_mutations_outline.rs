use serde_json::{json, Value};

use crate::mcp_server::registry::ToolError;
use crate::mcp_server::state_bridge::StateQuery;

use super::shared::*;

/// `director.advance` —— 推进开书管线（idea → world → character → outline）。
///
/// ## 为什么也是异步任务
///
/// 每个阶段都是一次 LLM 生成，跑几十秒到几分钟。状态桥 15s 超时，同步等必然超时，
/// 超时后前端还在跑而调用方以为失败。所以这里只起任务并立刻返回 taskId，进度与结果
/// 一律用 `pipeline.status` 轮询（与 `pipeline.run_chapter` 同一张登记表）。
///
/// ## 为什么一阶段一次
///
/// 单一真源 `advanceDirectorAutomatically` 的语义就是「推进一步，由调用方循环」——
/// 阶段门（`advanceDirectorPhase`）要逐阶段判。这里用 `maxPhases` 表达循环次数，
/// 不给它另造一套「一口气跑完」的状态机。
pub struct DirectorAdvanceTool;

pub(super) fn build_director_advance_params(args: &Value) -> Result<Value, ToolError> {
    let mut params = json!({});
    if let Some(n) = optional_positive_int(args, "director.advance", "maxPhases")? {
        if n > 4 {
            return Err(ToolError::invalid_params(format!(
                "director.advance: `maxPhases` 最多 4（管线只有 4 个阶段），收到 {n}"
            )));
        }
        params["maxPhases"] = json!(n);
    }
    match args.get("brief") {
        None | Some(Value::Null) => {}
        Some(Value::String(brief)) => {
            params["brief"] = json!(brief);
        }
        Some(other) => {
            return Err(ToolError::invalid_params(format!(
                "director.advance: `brief` 必须是字符串，收到 {other}"
            )));
        }
    }
    if let Some(n) = optional_positive_int(args, "director.advance", "targetVolumes")? {
        if n > 30 {
            return Err(ToolError::invalid_params(format!(
                "director.advance: `targetVolumes` 最多 30，收到 {n}"
            )));
        }
        params["targetVolumes"] = json!(n);
    }
    Ok(params)
}

impl crate::mcp_server::registry::McpTool for DirectorAdvanceTool {
    fn name(&self) -> &'static str {
        "director.advance"
    }

    fn description(&self) -> &'static str {
        "Advance the book-setup pipeline (idea -> world -> character -> outline) and return a taskId immediately. Poll pipeline.status for progress; the state machine keeps the last-good phase and never rolls backward. Outline and character artifacts land in wiki/ as planning documents; the first chapter (if the pipeline reaches it) lands in the draft area, never as a formal chapter."
    }

    fn input_schema(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "maxPhases": { "type": "integer", "minimum": 1, "maximum": 4, "description": "How many phases to advance in this task (default 1). Stops early on a blocked gate or failure." },
                "brief": { "type": "string", "description": "Extra authorial constraints (tone, length, taboos). Participates in the stage digest." },
                "targetVolumes": { "type": "integer", "minimum": 1, "maximum": 30, "description": "Desired volume count for the outline phase (optional)" }
            },
            "additionalProperties": false
        })
    }

    fn required_scope(&self) -> crate::mcp_server::session::SessionScope {
        crate::mcp_server::session::SessionScope::Project
    }

    fn call<'a>(
        &'a self,
        ctx: &'a ToolContext,
        args: &'a Value,
    ) -> ToolFuture<'a, Result<Value, ToolError>> {
        Box::pin(async move {
            let params = build_director_advance_params(args)?;
            let started = ctx
                .bridge_query(StateQuery::new("director-advance").with_params(params))
                .await?;
            Ok(json!({
                "taskId": started.get("taskId").cloned().unwrap_or(Value::Null),
                "stage": started.get("stage").cloned().unwrap_or(Value::Null),
                "note": "任务已起，用 pipeline.status 轮询。阶段门未过时任务不推进，原因在 status 的 error 里。",
            }))
        })
    }
}

/// `outline.generate` —— 生成/重生成大纲。
///
/// 复用设置页大纲生成器的同一个函数（`generateOutlineFile`）：大纲是**规划产物**，
/// 落 `QM/outlines/`（兼容 `wiki/outlines/`），不是正文，因此不触发 Draft-first；正文边界不受影响。
pub struct OutlineGenerateTool;

impl crate::mcp_server::registry::McpTool for OutlineGenerateTool {
    fn name(&self) -> &'static str {
        "outline.generate"
    }

    fn description(&self) -> &'static str {
        "Generate or regenerate the book outline from a natural-language brief and return a taskId immediately. Poll pipeline.status. The outline is a planning artifact written under QM/outlines (legacy wiki/outlines); no chapter text and no formal memory are touched."
    }

    fn input_schema(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "prompt": { "type": "string", "description": "What the outline should cover: genre, scale, structure, hard constraints" },
                "multiAgent": { "type": "boolean", "description": "Use the multi-agent outline workflow instead of the single-pass generator (default false)" }
            },
            "required": ["prompt"],
            "additionalProperties": false
        })
    }

    fn required_scope(&self) -> crate::mcp_server::session::SessionScope {
        crate::mcp_server::session::SessionScope::Project
    }

    fn call<'a>(
        &'a self,
        ctx: &'a ToolContext,
        args: &'a Value,
    ) -> ToolFuture<'a, Result<Value, ToolError>> {
        Box::pin(async move {
            let prompt = require_str(args, "outline.generate", "prompt")?;
            let mut params = json!({ "prompt": prompt });
            if let Some(flag) = args.get("multiAgent") {
                let flag = flag.as_bool().ok_or_else(|| {
                    ToolError::invalid_params(
                        "outline.generate: `multiAgent` 必须是布尔值".to_string(),
                    )
                })?;
                params["multiAgent"] = json!(flag);
            }
            let started = ctx
                .bridge_query(StateQuery::new("outline-generate").with_params(params))
                .await?;
            Ok(json!({
                "taskId": started.get("taskId").cloned().unwrap_or(Value::Null),
                "stage": started.get("stage").cloned().unwrap_or(Value::Null),
                "note": "任务已起，用 pipeline.status 轮询；完成后大纲路径在结果的 artifactPath / 末态里。",
            }))
        })
    }
}

pub(super) fn build_outline_write_query(args: &Value) -> Result<StateQuery, ToolError> {
    let tool = "outline.write";
    let normalized = Value::Object(normalize_strict_object_args(
        args,
        tool,
        &["filename", "content", "syncModel"],
        &["filename", "content"],
    )?);

    let filename_raw = normalized
        .get("filename")
        .and_then(Value::as_str)
        .ok_or_else(|| ToolError::invalid_params(format!("{tool}: 缺少字符串参数 `filename`")))?;
    let filename = validate_outline_filename(filename_raw, tool)?;

    let content = normalized
        .get("content")
        .and_then(Value::as_str)
        .ok_or_else(|| ToolError::invalid_params(format!("{tool}: 缺少字符串参数 `content`")))?;
    if content.trim().is_empty() {
        return Err(ToolError::invalid_params(format!(
            "{tool}: `content` 不能为空"
        )));
    }
    let content_chars = content.chars().count();
    if content_chars > OUTLINE_WRITE_MAX_CONTENT_CHARS {
        return Err(ToolError::invalid_params(format!(
            "{tool}: `content` 长度不能超过 {OUTLINE_WRITE_MAX_CONTENT_CHARS} 字符，收到 {content_chars}"
        )));
    }

    let sync_model = optional_bool(&normalized, tool, "syncModel")?.unwrap_or(true);
    Ok(StateQuery::new("outline-write").with_params(json!({
        "filename": filename,
        "content": content,
        "syncModel": sync_model,
    })))
}

/// `outline.write` —— 直接写入一个受控大纲文档（`QM/outlines/<filename>.md`，兼容 `wiki/outlines/`），零 LLM 调用。
///
/// 大纲属于规划产物而非正式章节正文，受 `Project` 权限域保护，不修改正式章节与正式记忆。
pub struct OutlineWriteTool;

impl crate::mcp_server::registry::McpTool for OutlineWriteTool {
    fn name(&self) -> &'static str {
        "outline.write"
    }

    fn description(&self) -> &'static str {
        "Write a planning outline markdown file under QM/outlines/<filename> (legacy wiki/outlines/). Requires Project scope. Zero LLM calls; validates safe single-segment .md filename and optionally syncs the structured outline model (default syncModel=true). Never writes formal chapters or formal memory."
    }

    fn input_schema(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "filename": {
                    "type": "string",
                    "minLength": 1,
                    "maxLength": OUTLINE_WRITE_MAX_FILENAME_CHARS,
                    "description": "Safe single-segment .md filename under QM/outlines/ (legacy wiki/outlines/; e.g. main-outline.md)"
                },
                "content": {
                    "type": "string",
                    "minLength": 1,
                    "maxLength": OUTLINE_WRITE_MAX_CONTENT_CHARS,
                    "description": "Non-empty markdown outline content (max 200000 chars)"
                },
                "syncModel": {
                    "type": "boolean",
                    "description": "Whether to sync the structured outline planning model after writing (default true)"
                }
            },
            "required": ["filename", "content"],
            "additionalProperties": false
        })
    }

    fn required_scope(&self) -> crate::mcp_server::session::SessionScope {
        crate::mcp_server::session::SessionScope::Project
    }

    fn call<'a>(
        &'a self,
        ctx: &'a ToolContext,
        args: &'a Value,
    ) -> ToolFuture<'a, Result<Value, ToolError>> {
        Box::pin(async move {
            let query = build_outline_write_query(args)?;
            ctx.bridge_query(query).await
        })
    }
}

/// `character.upsert` —— 建/改一个角色实体（`wiki/entities/characters/<name>.md`）。
///
/// 落盘格式复用导演管线同一个 `characterEntityDoc`（同一个真源），因此外部 Agent
/// 建的角色与导演阶段产出的角色长得一样，后续 `character` 阶段门看到的是同一批实体。
/// 只写实体文档，不碰正式章节、正式记忆与角色状态账本。
pub struct CharacterUpsertTool;

impl crate::mcp_server::registry::McpTool for CharacterUpsertTool {
    fn name(&self) -> &'static str {
        "character.upsert"
    }

    fn description(&self) -> &'static str {
        "Create or overwrite one character entity under wiki/entities/characters. Same document format as the director pipeline produces, so later stages and gates see the same ledger. Does not write chapters, formal memory, or character state."
    }

    fn input_schema(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "name": { "type": "string", "description": "Character name; also the file name (path separators are sanitized)" },
                "role": { "type": "string", "enum": ["protagonist", "antagonist", "supporting"], "description": "Narrative role" },
                "desire": { "type": "string", "description": "What this character wants" },
                "flaw": { "type": "string", "description": "This character's fatal flaw" },
                "summary": { "type": "string", "maxLength": 4000, "description": "Optional character overview paragraph" },
                "aliases": {
                    "type": "array",
                    "maxItems": 20,
                    "items": { "type": "string", "minLength": 1, "maxLength": 64 },
                    "description": "Optional aliases for [[wikilink]] resolution"
                },
                "relationships": {
                    "type": "array",
                    "maxItems": 64,
                    "items": {
                        "type": "object",
                        "required": ["target", "relation"],
                        "properties": {
                            "target": { "type": "string", "minLength": 1, "maxLength": 80 },
                            "relation": { "type": "string", "minLength": 1, "maxLength": 32 },
                            "note": { "type": "string", "maxLength": 160 }
                        },
                        "additionalProperties": false
                    },
                    "description": "Optional structured [[wikilink]] character relationships rendered under ## 人物关系"
                }
            },
            "required": ["name", "role", "desire", "flaw"],
            "additionalProperties": false
        })
    }

    fn required_scope(&self) -> crate::mcp_server::session::SessionScope {
        crate::mcp_server::session::SessionScope::Project
    }

    fn call<'a>(
        &'a self,
        ctx: &'a ToolContext,
        args: &'a Value,
    ) -> ToolFuture<'a, Result<Value, ToolError>> {
        Box::pin(async move {
            let normalized = normalize_strict_object_args(
                args,
                "character.upsert",
                &[
                    "name",
                    "role",
                    "desire",
                    "flaw",
                    "summary",
                    "aliases",
                    "relationships",
                ],
                &["name", "role", "desire", "flaw"],
            )?;
            let name = require_str(args, "character.upsert", "name")?;
            let role = require_str(args, "character.upsert", "role")?;
            if !matches!(role, "protagonist" | "antagonist" | "supporting") {
                return Err(ToolError::invalid_params(format!(
                    "character.upsert: `role` 只接受 protagonist / antagonist / supporting，收到 {role}"
                )));
            }
            let desire = require_str(args, "character.upsert", "desire")?;
            let flaw = require_str(args, "character.upsert", "flaw")?;
            let mut params = json!({
                "name": name,
                "role": role,
                "desire": desire,
                "flaw": flaw,
            });
            if let Some(raw_summary) = normalized.get("summary") {
                let s = raw_summary.as_str().ok_or_else(|| {
                    ToolError::invalid_params("character.upsert: `summary` 必须是字符串")
                })?;
                if s.contains('\0') || s.chars().count() > 4000 {
                    return Err(ToolError::invalid_params(
                        "character.upsert: `summary` 长度不得超过 4000 且不含空字节",
                    ));
                }
                params["summary"] = json!(s);
            }
            if let Some(raw_aliases) = normalized.get("aliases") {
                let arr = raw_aliases.as_array().ok_or_else(|| {
                    ToolError::invalid_params("character.upsert: `aliases` 必须是字符串数组")
                })?;
                if arr.len() > 20 {
                    return Err(ToolError::invalid_params(
                        "character.upsert: `aliases` 最多允许 20 项",
                    ));
                }
                for (idx, item) in arr.iter().enumerate() {
                    let s = item.as_str().ok_or_else(|| {
                        ToolError::invalid_params(format!(
                            "character.upsert: `aliases[{idx}]` 必须是非空字符串"
                        ))
                    })?;
                    let trimmed = s.trim();
                    if trimmed.is_empty() || trimmed.contains('\0') || trimmed.chars().count() > 64
                    {
                        return Err(ToolError::invalid_params(format!(
                            "character.upsert: `aliases[{idx}]` 长度须在 1..=64 且不含空字节"
                        )));
                    }
                }
                params["aliases"] = raw_aliases.clone();
            }
            super::formal_commit::validate_relationships_arg(&normalized, "character.upsert")?;
            if let Some(raw_rels) = normalized.get("relationships") {
                params["relationships"] = raw_rels.clone();
            }
            let written = ctx
                .bridge_query(StateQuery::new("character-upsert").with_params(params))
                .await?;
            Ok(written)
        })
    }
}

pub(super) fn build_director_upsert_world_query(args: &Value) -> Result<StateQuery, ToolError> {
    let tool = "director.upsert_world";
    let normalized = Value::Object(normalize_strict_object_args(
        args,
        tool,
        &[
            "worldType",
            "mode",
            "layers",
            "crossRefs",
            "deriveFromEntities",
            "fillMissingRequired",
        ],
        &[],
    )?);

    let mut params = serde_json::Map::new();
    let mut has_action = false;

    if let Some(raw_wt) = normalized.get("worldType") {
        let wt = raw_wt.as_str().ok_or_else(|| {
            ToolError::invalid_params(format!("{tool}: `worldType` 必须是字符串"))
        })?;
        validate_single_line_str(wt, tool, "worldType", 1, 128)?;
        params.insert("worldType".to_string(), json!(wt.trim()));
        has_action = true;
    }

    if let Some(mode) = optional_enum_str(&normalized, tool, "mode", &["merge", "replace"])? {
        params.insert("mode".to_string(), json!(mode));
    }

    if let Some(raw_layers) = normalized.get("layers") {
        let layer_obj = raw_layers
            .as_object()
            .ok_or_else(|| ToolError::invalid_params(format!("{tool}: `layers` 必须是对象")))?;
        let mut clean_layers = serde_json::Map::new();
        for (layer_name, layer_val) in layer_obj {
            if !PLANNING_WORLD_LAYERS.contains(&layer_name.as_str()) {
                return Err(ToolError::invalid_params(format!(
                    "{tool}: `layers` 包含未知世界层 `{layer_name}`"
                )));
            }
            if layer_val.is_null() {
                continue;
            }
            let entries = validate_planning_string_array(
                layer_val,
                tool,
                &format!("layers.{layer_name}"),
                100,
                2_000,
                false,
            )?;
            clean_layers.insert(layer_name.clone(), json!(entries));
        }
        if !clean_layers.is_empty() {
            params.insert("layers".to_string(), Value::Object(clean_layers));
            has_action = true;
        }
    }

    if let Some(raw_refs) = normalized.get("crossRefs") {
        let refs_arr = raw_refs
            .as_array()
            .ok_or_else(|| ToolError::invalid_params(format!("{tool}: `crossRefs` 必须是数组")))?;
        if refs_arr.len() > 200 {
            return Err(ToolError::invalid_params(format!(
                "{tool}: `crossRefs` 最多 200 项（收到 {}）",
                refs_arr.len()
            )));
        }
        let mut clean_refs = Vec::with_capacity(refs_arr.len());
        for (idx, item) in refs_arr.iter().enumerate() {
            let sub = Value::Object(normalize_strict_object_args(
                item,
                tool,
                &["from", "to", "term"],
                &["from", "to", "term"],
            )?);
            let from = optional_enum_str(&sub, tool, "from", &PLANNING_WORLD_LAYERS)?.ok_or_else(
                || ToolError::invalid_params(format!("{tool}: `crossRefs[{idx}].from` 缺失")),
            )?;
            let to =
                optional_enum_str(&sub, tool, "to", &PLANNING_WORLD_LAYERS)?.ok_or_else(|| {
                    ToolError::invalid_params(format!("{tool}: `crossRefs[{idx}].to` 缺失"))
                })?;
            let term = sub.get("term").and_then(Value::as_str).ok_or_else(|| {
                ToolError::invalid_params(format!("{tool}: `crossRefs[{idx}].term` 必须是字符串"))
            })?;
            validate_single_line_str(term, tool, &format!("crossRefs[{idx}].term"), 1, 256)?;
            clean_refs.push(json!({ "from": from, "to": to, "term": term.trim() }));
        }
        params.insert("crossRefs".to_string(), Value::Array(clean_refs));
        has_action = true;
    }

    if let Some(derive) = optional_bool(&normalized, tool, "deriveFromEntities")? {
        params.insert("deriveFromEntities".to_string(), json!(derive));
        if derive {
            has_action = true;
        }
    }
    if let Some(fill) = optional_bool(&normalized, tool, "fillMissingRequired")? {
        params.insert("fillMissingRequired".to_string(), json!(fill));
        if fill {
            has_action = true;
        }
    }

    if !has_action {
        return Err(ToolError::invalid_params(format!(
            "{tool}: 至少需提供 worldType / layers / crossRefs / deriveFromEntities / fillMissingRequired 之一"
        )));
    }

    Ok(StateQuery::new("director-upsert-world").with_params(Value::Object(params)))
}

/// `director.upsert_world` —— 零 LLM 创建/合并/推导世界观骨架（`.novel/world-blueprint.json`）。
pub struct DirectorUpsertWorldTool;

impl crate::mcp_server::registry::McpTool for DirectorUpsertWorldTool {
    fn name(&self) -> &'static str {
        "director.upsert_world"
    }

    fn description(&self) -> &'static str {
        "[Deprecated: prefer world.upsert_section] Zero-LLM upsert/merge/replace of .novel/world-blueprint.json (13 world layers + crossRefs). Optionally derives layers from wiki/entities/* and/or deterministically fills missing required layers (axioms, background, geography, cultures, conflicts). Requires Project scope; never mutates formal chapters."
    }

    fn input_schema(&self) -> Value {
        let mut layer_props = serde_json::Map::new();
        for layer in PLANNING_WORLD_LAYERS {
            layer_props.insert(
                layer.to_string(),
                json!({
                    "type": "array",
                    "maxItems": 100,
                    "items": { "type": "string", "minLength": 1, "maxLength": 2000 }
                }),
            );
        }
        json!({
            "type": "object",
            "properties": {
                "worldType": {
                    "type": "string",
                    "minLength": 1,
                    "maxLength": 128,
                    "description": "World genre/type label (e.g. fantasy, 东方玄幻)"
                },
                "mode": {
                    "type": "string",
                    "enum": ["merge", "replace"],
                    "description": "merge (default, dedupe-append) or replace (overwrite supplied layers)"
                },
                "layers": {
                    "type": "object",
                    "properties": Value::Object(layer_props),
                    "additionalProperties": false,
                    "description": "World blueprint layers map (required layers: axioms, background, geography, cultures, conflicts)"
                },
                "crossRefs": {
                    "type": "array",
                    "maxItems": 200,
                    "items": {
                        "type": "object",
                        "properties": {
                            "from": { "type": "string", "enum": PLANNING_WORLD_LAYERS },
                            "to": { "type": "string", "enum": PLANNING_WORLD_LAYERS },
                            "term": { "type": "string", "minLength": 1, "maxLength": 256 }
                        },
                        "required": ["from", "to", "term"],
                        "additionalProperties": false
                    },
                    "description": "Cross-layer term references"
                },
                "deriveFromEntities": {
                    "type": "boolean",
                    "description": "Whether to derive layer seeds from wiki/entities/* before applying layers patch (default false)"
                },
                "fillMissingRequired": {
                    "type": "boolean",
                    "description": "Whether to deterministically seed any still-empty required layers so validation reaches complete (default false)"
                }
            },
            "additionalProperties": false
        })
    }

    fn required_scope(&self) -> crate::mcp_server::session::SessionScope {
        crate::mcp_server::session::SessionScope::Project
    }

    fn call<'a>(
        &'a self,
        ctx: &'a ToolContext,
        args: &'a Value,
    ) -> ToolFuture<'a, Result<Value, ToolError>> {
        Box::pin(async move {
            let query = build_director_upsert_world_query(args)?;
            ctx.bridge_query(query).await
        })
    }
}

pub(super) fn build_director_commit_phase_query(args: &Value) -> Result<StateQuery, ToolError> {
    let tool = "director.commit_phase";
    let normalized = Value::Object(normalize_strict_object_args(
        args,
        tool,
        &["idea", "expectedPhase", "retryIfFailed", "persistOnBlocked"],
        &[],
    )?);

    let mut params = serde_json::Map::new();

    if let Some(raw_idea) = normalized.get("idea") {
        let clean_idea_map =
            normalize_strict_object_args(raw_idea, tool, &["title", "genre", "coreConflict"], &[])?;
        let clean_idea_val = Value::Object(clean_idea_map);
        let mut idea_out = serde_json::Map::new();
        if let Some(raw_title) = clean_idea_val.get("title") {
            let title = raw_title.as_str().ok_or_else(|| {
                ToolError::invalid_params(format!("{tool}: `idea.title` 必须是字符串"))
            })?;
            validate_single_line_str(title, tool, "idea.title", 1, 200)?;
            idea_out.insert("title".to_string(), json!(title.trim()));
        }
        if let Some(raw_genre) = clean_idea_val.get("genre") {
            let genre = raw_genre.as_str().ok_or_else(|| {
                ToolError::invalid_params(format!("{tool}: `idea.genre` 必须是字符串"))
            })?;
            validate_single_line_str(genre, tool, "idea.genre", 1, 128)?;
            idea_out.insert("genre".to_string(), json!(genre.trim()));
        }
        if let Some(raw_conflict) = clean_idea_val.get("coreConflict") {
            let conflict = raw_conflict.as_str().ok_or_else(|| {
                ToolError::invalid_params(format!("{tool}: `idea.coreConflict` 必须是字符串"))
            })?;
            validate_multiline_no_nul(conflict, tool, "idea.coreConflict", 1, 2_000)?;
            idea_out.insert("coreConflict".to_string(), json!(conflict.trim()));
        }
        if !idea_out.is_empty() {
            params.insert("idea".to_string(), Value::Object(idea_out));
        }
    }

    if let Some(expected_phase) = optional_enum_str(
        &normalized,
        tool,
        "expectedPhase",
        &PLANNING_DIRECTOR_PHASES,
    )? {
        params.insert("expectedPhase".to_string(), json!(expected_phase));
    }

    if let Some(retry) = optional_bool(&normalized, tool, "retryIfFailed")? {
        params.insert("retryIfFailed".to_string(), json!(retry));
    }

    if let Some(persist_blocked) = optional_bool(&normalized, tool, "persistOnBlocked")? {
        params.insert("persistOnBlocked".to_string(), json!(persist_blocked));
    }

    Ok(StateQuery::new("director-commit-phase").with_params(Value::Object(params)))
}

/// `director.commit_phase` —— 零 LLM 导演阶段门核验与提交（绝不绕过阶段门）。
pub struct DirectorCommitPhaseTool;

impl crate::mcp_server::registry::McpTool for DirectorCommitPhaseTool {
    fn name(&self) -> &'static str {
        "director.commit_phase"
    }

    fn description(&self) -> &'static str {
        "Zero-LLM deterministic verification and commit of the current director phase (.novel/director-pipeline.json). Evaluates real project artifacts via collectProjectSnapshot + tryAdvanceDirector + assertIrreversible; never bypasses phase gates or mutates formal chapters. Requires Project scope."
    }

    fn input_schema(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "idea": {
                    "type": "object",
                    "properties": {
                        "title": { "type": "string", "minLength": 1, "maxLength": 200 },
                        "genre": { "type": "string", "minLength": 1, "maxLength": 128 },
                        "coreConflict": { "type": "string", "minLength": 1, "maxLength": 2000 }
                    },
                    "additionalProperties": false,
                    "description": "Optional idea fields to merge into persisted ideaInput before evaluating phase gates"
                },
                "expectedPhase": {
                    "type": "string",
                    "enum": PLANNING_DIRECTOR_PHASES,
                    "description": "Optional optimistic phase guard (fails if persisted currentPhase differs)"
                },
                "retryIfFailed": {
                    "type": "boolean",
                    "description": "Whether to transition failed->running before evaluating gates (default true)"
                },
                "persistOnBlocked": {
                    "type": "boolean",
                    "description": "Whether to persist failed state/retryCount when blocked by gate (default false)"
                }
            },
            "additionalProperties": false
        })
    }

    fn required_scope(&self) -> crate::mcp_server::session::SessionScope {
        crate::mcp_server::session::SessionScope::Project
    }

    fn call<'a>(
        &'a self,
        ctx: &'a ToolContext,
        args: &'a Value,
    ) -> ToolFuture<'a, Result<Value, ToolError>> {
        Box::pin(async move {
            let query = build_director_commit_phase_query(args)?;
            ctx.bridge_query(query).await
        })
    }
}

#[cfg(test)]
#[path = "world_mutations_outline_tests.rs"]
mod tests;
