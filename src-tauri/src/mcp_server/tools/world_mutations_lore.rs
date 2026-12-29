use serde_json::{json, Value};

use crate::mcp_server::registry::ToolError;
use crate::mcp_server::state_bridge::StateQuery;

use super::shared::*;

fn parse_book_rules_protagonist(raw_protag: &Value, tool: &str) -> Result<Value, ToolError> {
    let sub = Value::Object(normalize_strict_object_args(
        raw_protag,
        tool,
        &["name", "personalityLock", "behavioralConstraints"],
        &["name"],
    )?);
    let name = sub.get("name").and_then(Value::as_str).ok_or_else(|| {
        ToolError::invalid_params(format!("{tool}: `protagonist.name` 必须是字符串"))
    })?;
    validate_single_line_str(name, tool, "protagonist.name", 1, 128)?;
    let mut p_out = serde_json::Map::new();
    p_out.insert("name".to_string(), json!(name.trim()));
    if let Some(pl) = sub.get("personalityLock") {
        let items = validate_planning_string_array(
            pl,
            tool,
            "protagonist.personalityLock",
            100,
            200,
            true,
        )?;
        p_out.insert("personalityLock".to_string(), json!(items));
    }
    if let Some(bc) = sub.get("behavioralConstraints") {
        let items = validate_planning_string_array(
            bc,
            tool,
            "protagonist.behavioralConstraints",
            100,
            200,
            true,
        )?;
        p_out.insert("behavioralConstraints".to_string(), json!(items));
    }
    Ok(Value::Object(p_out))
}

fn parse_book_rules_genre_lock(raw_gl: &Value, tool: &str) -> Result<Value, ToolError> {
    let sub = Value::Object(normalize_strict_object_args(
        raw_gl,
        tool,
        &["primary", "forbidden"],
        &["primary"],
    )?);
    let primary = sub.get("primary").and_then(Value::as_str).ok_or_else(|| {
        ToolError::invalid_params(format!("{tool}: `genreLock.primary` 必须是字符串"))
    })?;
    validate_single_line_str(primary, tool, "genreLock.primary", 1, 128)?;
    let mut g_out = serde_json::Map::new();
    g_out.insert("primary".to_string(), json!(primary.trim()));
    if let Some(forb) = sub.get("forbidden") {
        let items =
            validate_planning_string_array(forb, tool, "genreLock.forbidden", 100, 200, true)?;
        g_out.insert("forbidden".to_string(), json!(items));
    }
    Ok(Value::Object(g_out))
}

fn parse_book_rules_era_constraints(raw_era: &Value, tool: &str) -> Result<Value, ToolError> {
    let sub = Value::Object(normalize_strict_object_args(
        raw_era,
        tool,
        &[
            "enabled",
            "anachronismTerms",
            "period",
            "region",
            "severity",
            "exemptContexts",
        ],
        &["enabled"],
    )?);
    let enabled = optional_bool(&sub, tool, "enabled")?.ok_or_else(|| {
        ToolError::invalid_params(format!("{tool}: `eraConstraints.enabled` 必须是 boolean"))
    })?;
    let mut e_out = serde_json::Map::new();
    e_out.insert("enabled".to_string(), json!(enabled));
    if let Some(terms) = sub.get("anachronismTerms") {
        let items = validate_planning_string_array(
            terms,
            tool,
            "eraConstraints.anachronismTerms",
            200,
            200,
            true,
        )?;
        e_out.insert("anachronismTerms".to_string(), json!(items));
    }
    if let Some(raw_period) = sub.get("period") {
        let period = raw_period.as_str().ok_or_else(|| {
            ToolError::invalid_params(format!("{tool}: `eraConstraints.period` 必须是字符串"))
        })?;
        validate_single_line_str(period, tool, "eraConstraints.period", 1, 128)?;
        e_out.insert("period".to_string(), json!(period.trim()));
    }
    if let Some(raw_region) = sub.get("region") {
        let region = raw_region.as_str().ok_or_else(|| {
            ToolError::invalid_params(format!("{tool}: `eraConstraints.region` 必须是字符串"))
        })?;
        validate_single_line_str(region, tool, "eraConstraints.region", 1, 128)?;
        e_out.insert("region".to_string(), json!(region.trim()));
    }
    if let Some(raw_severity) = sub.get("severity") {
        let severity = raw_severity.as_str().ok_or_else(|| {
            ToolError::invalid_params(format!(
                "{tool}: `eraConstraints.severity` 必须为 \"error\" 或 \"warn\""
            ))
        })?;
        if severity != "error" && severity != "warn" {
            return Err(ToolError::invalid_params(format!(
                "{tool}: `eraConstraints.severity` 必须为 \"error\" 或 \"warn\""
            )));
        }
        e_out.insert("severity".to_string(), json!(severity));
    }
    if let Some(raw_exempt) = sub.get("exemptContexts") {
        let items = validate_planning_string_array(
            raw_exempt,
            tool,
            "eraConstraints.exemptContexts",
            100,
            200,
            true,
        )?;
        e_out.insert("exemptContexts".to_string(), json!(items));
    }
    Ok(Value::Object(e_out))
}

pub(super) fn build_rules_upsert_book_rules_query(args: &Value) -> Result<StateQuery, ToolError> {
    let tool = "rules.upsert_book_rules";
    let normalized = Value::Object(normalize_strict_object_args(
        args,
        tool,
        &[
            "mode",
            "version",
            "prohibitions",
            "allowedDeviations",
            "protagonist",
            "genreLock",
            "eraConstraints",
            "fanficMode",
            "maxRevisionRounds",
            "stagnationFuseWindow",
            "minOverallScore",
            "minDimensionScore",
            "requireAllSixDimensions",
            "blockReadyOnQualityWarning",
            "punctuationPolicy",
            "purgeTerms",
            "spoilerGuards",
            "forbidAsciiAndDigitsUntilChapter",
            "forbidEmDash",
            "forbidEllipsis",
            "requireStyle07Immersion",
            "paragraphRhythmPolicy",
        ],
        &[],
    )?);

    let mut params = serde_json::Map::new();
    let mode =
        optional_enum_str(&normalized, tool, "mode", &["merge", "replace"])?.unwrap_or("merge");
    if normalized.get("mode").is_some() {
        params.insert("mode".to_string(), json!(mode));
    }

    let mut has_rule_field = false;

    if let Some(raw_ver) = normalized.get("version") {
        let ver = raw_ver
            .as_str()
            .ok_or_else(|| ToolError::invalid_params(format!("{tool}: `version` 必须是字符串")))?;
        validate_single_line_str(ver, tool, "version", 1, 32)?;
        params.insert("version".to_string(), json!(ver.trim()));
        has_rule_field = true;
    }

    if let Some(raw_prohib) = normalized.get("prohibitions") {
        let items =
            validate_planning_string_array(raw_prohib, tool, "prohibitions", 200, 200, true)?;
        params.insert("prohibitions".to_string(), json!(items));
        has_rule_field = true;
    }

    if let Some(raw_dev) = normalized.get("allowedDeviations") {
        let items =
            validate_planning_string_array(raw_dev, tool, "allowedDeviations", 200, 200, true)?;
        params.insert("allowedDeviations".to_string(), json!(items));
        has_rule_field = true;
    }

    if let Some(raw_protag) = normalized.get("protagonist") {
        params.insert(
            "protagonist".to_string(),
            parse_book_rules_protagonist(raw_protag, tool)?,
        );
        has_rule_field = true;
    }

    if let Some(raw_gl) = normalized.get("genreLock") {
        params.insert(
            "genreLock".to_string(),
            parse_book_rules_genre_lock(raw_gl, tool)?,
        );
        has_rule_field = true;
    }

    if let Some(raw_era) = normalized.get("eraConstraints") {
        params.insert(
            "eraConstraints".to_string(),
            parse_book_rules_era_constraints(raw_era, tool)?,
        );
        has_rule_field = true;
    }

    if let Some(fm) = optional_enum_str(&normalized, tool, "fanficMode", &PLANNING_FANFIC_MODES)? {
        params.insert("fanficMode".to_string(), json!(fm));
        has_rule_field = true;
    }

    if super::world_mutations_book_rules_wave_a::parse_wave_a_book_rules_args(
        &normalized,
        tool,
        &mut params,
    )? {
        has_rule_field = true;
    }

    if super::world_mutations_book_rules_wave_c::parse_wave_c_book_rules_args(
        &normalized,
        tool,
        &mut params,
    )? {
        has_rule_field = true;
    }

    if mode == "merge" && !has_rule_field {
        return Err(ToolError::invalid_params(format!(
            "{tool}: merge 模式下至少需提供一个规则字段"
        )));
    }

    Ok(StateQuery::new("rules-upsert-book-rules").with_params(Value::Object(params)))
}

/// `rules.upsert_book_rules` —— 零 LLM 原子写入 `.novel/book-rules.json`。
pub struct RulesUpsertBookRulesTool;

impl crate::mcp_server::registry::McpTool for RulesUpsertBookRulesTool {
    fn name(&self) -> &'static str {
        "rules.upsert_book_rules"
    }

    fn description(&self) -> &'static str {
        "Zero-LLM atomic upsert of .novel/book-rules.json (prohibitions, allowedDeviations, protagonist locks, genreLock, eraConstraints, fanficMode). Immediately consumed by mechanical gates and writing context. Requires Project scope; never mutates formal chapters."
    }

    fn input_schema(&self) -> Value {
        let mut schema = json!({
            "type": "object",
            "properties": {
                "mode": {
                    "type": "string",
                    "enum": ["merge", "replace"],
                    "description": "merge (default) or replace full book-rules document"
                },
                "version": { "type": "string", "minLength": 1, "maxLength": 32 },
                "prohibitions": {
                    "type": "array",
                    "maxItems": 200,
                    "items": { "type": "string", "minLength": 1, "maxLength": 200 }
                },
                "allowedDeviations": {
                    "type": "array",
                    "maxItems": 200,
                    "items": { "type": "string", "minLength": 1, "maxLength": 200 }
                },
                "protagonist": {
                    "type": "object",
                    "properties": {
                        "name": { "type": "string", "minLength": 1, "maxLength": 128 },
                        "personalityLock": {
                            "type": "array",
                            "maxItems": 100,
                            "items": { "type": "string", "minLength": 1, "maxLength": 200 }
                        },
                        "behavioralConstraints": {
                            "type": "array",
                            "maxItems": 100,
                            "items": { "type": "string", "minLength": 1, "maxLength": 200 }
                        }
                    },
                    "required": ["name"],
                    "additionalProperties": false
                },
                "genreLock": {
                    "type": "object",
                    "properties": {
                        "primary": { "type": "string", "minLength": 1, "maxLength": 128 },
                        "forbidden": {
                            "type": "array",
                            "maxItems": 100,
                            "items": { "type": "string", "minLength": 1, "maxLength": 200 }
                        }
                    },
                    "required": ["primary"],
                    "additionalProperties": false
                },
                "eraConstraints": {
                    "type": "object",
                    "properties": {
                        "enabled": { "type": "boolean" },
                        "anachronismTerms": {
                            "type": "array",
                            "maxItems": 200,
                            "items": { "type": "string", "minLength": 1, "maxLength": 200 }
                        },
                        "period": { "type": "string", "minLength": 1, "maxLength": 128 },
                        "region": { "type": "string", "minLength": 1, "maxLength": 128 },
                        "severity": { "type": "string", "enum": ["error", "warn"] },
                        "exemptContexts": {
                            "type": "array",
                            "maxItems": 100,
                            "items": { "type": "string", "minLength": 1, "maxLength": 200 }
                        }
                    },
                    "required": ["enabled"],
                    "additionalProperties": false
                },
                "fanficMode": {
                    "type": "string",
                    "enum": PLANNING_FANFIC_MODES
                }
            },
            "additionalProperties": false
        });
        super::world_mutations_book_rules_wave_a::extend_book_rules_input_schema_properties(
            &mut schema,
        );
        super::world_mutations_book_rules_wave_c::extend_book_rules_input_schema_properties(
            &mut schema,
        );
        schema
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
            let query = build_rules_upsert_book_rules_query(args)?;
            ctx.bridge_query(query).await
        })
    }
}

pub(super) fn build_compass_update_query(args: &Value) -> Result<StateQuery, ToolError> {
    let tool = "compass.update";
    let normalized = Value::Object(normalize_strict_object_args(
        args,
        tool,
        &[
            "endingDirection",
            "newThreads",
            "resolvedThreads",
            "estimatedScale",
            "declareFinalVolume",
        ],
        &[],
    )?);

    let mut params = serde_json::Map::new();

    if let Some(ending) =
        validate_optional_text_allow_empty(&normalized, tool, "endingDirection", 2_000, false)?
    {
        params.insert("endingDirection".to_string(), json!(ending));
    }
    if let Some(raw_new) = normalized.get("newThreads") {
        let items = validate_planning_string_array(raw_new, tool, "newThreads", 100, 300, true)?;
        params.insert("newThreads".to_string(), json!(items));
    }
    if let Some(raw_res) = normalized.get("resolvedThreads") {
        let items =
            validate_planning_string_array(raw_res, tool, "resolvedThreads", 100, 300, true)?;
        params.insert("resolvedThreads".to_string(), json!(items));
    }
    if let Some(scale) =
        validate_optional_text_allow_empty(&normalized, tool, "estimatedScale", 200, true)?
    {
        params.insert("estimatedScale".to_string(), json!(scale));
    }
    if let Some(vol) = optional_int_in_range(
        &normalized,
        tool,
        "declareFinalVolume",
        1,
        PLANNING_MAX_VOLUME_NUM,
    )? {
        params.insert("declareFinalVolume".to_string(), json!(vol));
    }

    if params.is_empty() {
        return Err(ToolError::invalid_params(format!(
            "{tool}: 至少需提供 endingDirection / newThreads / resolvedThreads / estimatedScale / declareFinalVolume 之一"
        )));
    }

    Ok(StateQuery::new("compass-update").with_params(Value::Object(params)))
}

/// `compass.update` —— 零 LLM 更新长篇滚动规划指南针（`.novel/story-compass.json`）。
pub struct CompassUpdateTool;

impl crate::mcp_server::registry::McpTool for CompassUpdateTool {
    fn name(&self) -> &'static str {
        "compass.update"
    }

    fn description(&self) -> &'static str {
        "Zero-LLM update of .novel/story-compass.json (endingDirection, newThreads, resolvedThreads, estimatedScale, declareFinalVolume). Requires Project scope; never mutates formal chapters."
    }

    fn input_schema(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "endingDirection": {
                    "type": "string",
                    "maxLength": 2000,
                    "description": "Thematic ending direction"
                },
                "newThreads": {
                    "type": "array",
                    "maxItems": 100,
                    "items": { "type": "string", "minLength": 1, "maxLength": 300 },
                    "description": "New open plot threads to append (deduplicated)"
                },
                "resolvedThreads": {
                    "type": "array",
                    "maxItems": 100,
                    "items": { "type": "string", "minLength": 1, "maxLength": 300 },
                    "description": "Resolved or explicitly waived threads to remove from openThreads"
                },
                "estimatedScale": {
                    "type": "string",
                    "maxLength": 200,
                    "description": "Scale interval expression (e.g. '预计 4-6 卷')"
                },
                "declareFinalVolume": {
                    "type": "integer",
                    "minimum": 1,
                    "maximum": PLANNING_MAX_VOLUME_NUM,
                    "description": "Declare final volume number (sets finalVolumeDeclared=true)"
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
            let query = build_compass_update_query(args)?;
            ctx.bridge_query(query).await
        })
    }
}

const PLANNING_FORESHADOWING_HORIZONS: [&str; 4] = ["micro", "arc", "volume", "epic"];

pub(super) fn build_foreshadowing_upsert_query(args: &Value) -> Result<StateQuery, ToolError> {
    let tool = "foreshadowing.upsert";
    let normalized = Value::Object(normalize_strict_object_args(
        args,
        tool,
        &[
            "id",
            "name",
            "description",
            "status",
            "plantedChapter",
            "advancedChapters",
            "resolvedChapter",
            "relatedCharacters",
            "relatedEvents",
            "notes",
            "horizon",
            "targetVolume",
            "targetPayoffRange",
            "nextTouchChapter",
        ],
        &[],
    )?);

    let mut params = serde_json::Map::new();
    let mut has_identity = false;

    if let Some(raw_id) = normalized.get("id") {
        let id = raw_id
            .as_str()
            .ok_or_else(|| ToolError::invalid_params(format!("{tool}: `id` 必须是字符串")))?;
        validate_ascii_id(id, tool, "id")?;
        params.insert("id".to_string(), json!(id));
        has_identity = true;
    }

    if let Some(raw_name) = normalized.get("name") {
        let name = raw_name
            .as_str()
            .ok_or_else(|| ToolError::invalid_params(format!("{tool}: `name` 必须是字符串")))?;
        validate_single_line_str(name, tool, "name", 1, 200)?;
        params.insert("name".to_string(), json!(name.trim()));
        has_identity = true;
    }

    if !has_identity {
        return Err(ToolError::invalid_params(format!(
            "{tool}: 至少需提供 `id` 或 `name`"
        )));
    }

    if let Some(desc) =
        validate_optional_text_allow_empty(&normalized, tool, "description", 2_000, false)?
    {
        params.insert("description".to_string(), json!(desc));
    }
    if let Some(status) = optional_enum_str(
        &normalized,
        tool,
        "status",
        &PLANNING_FORESHADOWING_STATUSES,
    )? {
        params.insert("status".to_string(), json!(status));
    }
    if let Some(ch) = optional_int_in_range(
        &normalized,
        tool,
        "plantedChapter",
        1,
        PLANNING_MAX_CHAPTER_NUM,
    )? {
        params.insert("plantedChapter".to_string(), json!(ch));
    }
    if let Some(raw_adv) = normalized.get("advancedChapters") {
        let chs = validate_positive_u64_array(
            raw_adv,
            tool,
            "advancedChapters",
            200,
            PLANNING_MAX_CHAPTER_NUM,
        )?;
        params.insert("advancedChapters".to_string(), json!(chs));
    }
    if let Some(ch) = optional_int_in_range(
        &normalized,
        tool,
        "resolvedChapter",
        1,
        PLANNING_MAX_CHAPTER_NUM,
    )? {
        params.insert("resolvedChapter".to_string(), json!(ch));
    }
    if let Some(raw_chars) = normalized.get("relatedCharacters") {
        let items =
            validate_planning_string_array(raw_chars, tool, "relatedCharacters", 100, 128, true)?;
        params.insert("relatedCharacters".to_string(), json!(items));
    }
    if let Some(raw_events) = normalized.get("relatedEvents") {
        let items =
            validate_planning_string_array(raw_events, tool, "relatedEvents", 100, 200, true)?;
        params.insert("relatedEvents".to_string(), json!(items));
    }
    if let Some(notes) =
        validate_optional_text_allow_empty(&normalized, tool, "notes", 2_000, false)?
    {
        params.insert("notes".to_string(), json!(notes));
    }
    if let Some(h) = optional_enum_str(
        &normalized,
        tool,
        "horizon",
        &PLANNING_FORESHADOWING_HORIZONS,
    )? {
        params.insert("horizon".to_string(), json!(h));
    }
    if let Some(vol) = optional_int_in_range(&normalized, tool, "targetVolume", 1, 10_000)? {
        params.insert("targetVolume".to_string(), json!(vol));
    }
    if let Some(raw_range) = normalized.get("targetPayoffRange") {
        let pair = validate_positive_u64_array(
            raw_range,
            tool,
            "targetPayoffRange",
            2,
            PLANNING_MAX_CHAPTER_NUM,
        )?;
        if pair.len() != 2 || pair[0] > pair[1] {
            return Err(ToolError::invalid_params(format!(
                "{tool}: `targetPayoffRange` 必须是 [start, end] 且 start <= end"
            )));
        }
        params.insert("targetPayoffRange".to_string(), json!(pair));
    }
    if let Some(touch) = optional_int_in_range(
        &normalized,
        tool,
        "nextTouchChapter",
        1,
        PLANNING_MAX_CHAPTER_NUM,
    )? {
        params.insert("nextTouchChapter".to_string(), json!(touch));
    }

    Ok(StateQuery::new("foreshadowing-upsert").with_params(Value::Object(params)))
}

/// `foreshadowing.upsert` —— 零 LLM 创建/更新伏笔账本条目（`.novel/foreshadowing-tracker.json`）。
pub struct ForeshadowingUpsertTool;

impl crate::mcp_server::registry::McpTool for ForeshadowingUpsertTool {
    fn name(&self) -> &'static str {
        "foreshadowing.upsert"
    }

    fn description(&self) -> &'static str {
        "Zero-LLM create or update one foreshadowing entry in .novel/foreshadowing-tracker.json (matches by id or name; enforces markAbandoned transition guard). Requires Project scope; never mutates formal chapters."
    }

    fn input_schema(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "id": {
                    "type": "string",
                    "minLength": 1,
                    "maxLength": DRAFT_ID_MAX_LEN,
                    "description": "Optional ASCII identifier [a-zA-Z0-9_-]; auto-generated deterministically on create if omitted"
                },
                "name": {
                    "type": "string",
                    "minLength": 1,
                    "maxLength": 200,
                    "description": "Foreshadowing title/name (required when creating a new entry)"
                },
                "description": { "type": "string", "maxLength": 2000 },
                "status": {
                    "type": "string",
                    "enum": PLANNING_FORESHADOWING_STATUSES
                },
                "plantedChapter": {
                    "type": "integer",
                    "minimum": 1,
                    "maximum": PLANNING_MAX_CHAPTER_NUM
                },
                "advancedChapters": {
                    "type": "array",
                    "maxItems": 200,
                    "items": { "type": "integer", "minimum": 1, "maximum": PLANNING_MAX_CHAPTER_NUM }
                },
                "resolvedChapter": {
                    "type": "integer",
                    "minimum": 1,
                    "maximum": PLANNING_MAX_CHAPTER_NUM
                },
                "relatedCharacters": {
                    "type": "array",
                    "maxItems": 100,
                    "items": { "type": "string", "minLength": 1, "maxLength": 128 }
                },
                "relatedEvents": {
                    "type": "array",
                    "maxItems": 100,
                    "items": { "type": "string", "minLength": 1, "maxLength": 200 }
                },
                "notes": { "type": "string", "maxLength": 2000 },
                "horizon": { "type": "string", "enum": PLANNING_FORESHADOWING_HORIZONS },
                "targetVolume": { "type": "integer", "minimum": 1, "maximum": 10000 },
                "targetPayoffRange": {
                    "type": "array",
                    "minItems": 2,
                    "maxItems": 2,
                    "items": { "type": "integer", "minimum": 1, "maximum": PLANNING_MAX_CHAPTER_NUM }
                },
                "nextTouchChapter": { "type": "integer", "minimum": 1, "maximum": PLANNING_MAX_CHAPTER_NUM }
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
            let query = build_foreshadowing_upsert_query(args)?;
            ctx.bridge_query(query).await
        })
    }
}

pub(super) fn build_subplot_upsert_query(args: &Value) -> Result<StateQuery, ToolError> {
    let tool = "subplot.upsert";
    let normalized = Value::Object(normalize_strict_object_args(
        args,
        tool,
        &[
            "id",
            "title",
            "status",
            "startChapter",
            "resolvedChapter",
            "lastSeenChapter",
            "targetResolutionChapter",
            "abandoned",
            "relatedCharacters",
            "summary",
            "progressEntry",
            "progress",
            "notes",
        ],
        &[],
    )?);

    let mut params = serde_json::Map::new();
    let mut has_identity = false;

    if let Some(raw_id) = normalized.get("id") {
        let id = raw_id
            .as_str()
            .ok_or_else(|| ToolError::invalid_params(format!("{tool}: `id` 必须是字符串")))?;
        validate_ascii_id(id, tool, "id")?;
        params.insert("id".to_string(), json!(id));
        has_identity = true;
    }

    if let Some(raw_title) = normalized.get("title") {
        let title = raw_title
            .as_str()
            .ok_or_else(|| ToolError::invalid_params(format!("{tool}: `title` 必须是字符串")))?;
        validate_single_line_str(title, tool, "title", 1, 200)?;
        params.insert("title".to_string(), json!(title.trim()));
        has_identity = true;
    }

    if !has_identity {
        return Err(ToolError::invalid_params(format!(
            "{tool}: 至少需提供 `id` 或 `title`"
        )));
    }

    if let Some(status) =
        optional_enum_str(&normalized, tool, "status", &PLANNING_SUBPLOT_STATUSES)?
    {
        params.insert("status".to_string(), json!(status));
    }
    for ch_field in [
        "startChapter",
        "resolvedChapter",
        "lastSeenChapter",
        "targetResolutionChapter",
    ] {
        if let Some(ch) =
            optional_int_in_range(&normalized, tool, ch_field, 1, PLANNING_MAX_CHAPTER_NUM)?
        {
            params.insert(ch_field.to_string(), json!(ch));
        }
    }
    if let Some(abandoned) = optional_bool(&normalized, tool, "abandoned")? {
        params.insert("abandoned".to_string(), json!(abandoned));
    }
    if let Some(raw_chars) = normalized.get("relatedCharacters") {
        let items =
            validate_planning_string_array(raw_chars, tool, "relatedCharacters", 100, 128, true)?;
        params.insert("relatedCharacters".to_string(), json!(items));
    }
    if let Some(summary) =
        validate_optional_text_allow_empty(&normalized, tool, "summary", 2_000, false)?
    {
        params.insert("summary".to_string(), json!(summary));
    }
    if let Some(raw_entry) = normalized.get("progressEntry") {
        let entry = raw_entry.as_str().ok_or_else(|| {
            ToolError::invalid_params(format!("{tool}: `progressEntry` 必须是字符串"))
        })?;
        validate_multiline_no_nul(entry, tool, "progressEntry", 1, 1_000)?;
        params.insert("progressEntry".to_string(), json!(entry.trim()));
    }
    if let Some(raw_progress) = normalized.get("progress") {
        let items =
            validate_planning_string_array(raw_progress, tool, "progress", 200, 1_000, false)?;
        params.insert("progress".to_string(), json!(items));
    }
    if let Some(notes) =
        validate_optional_text_allow_empty(&normalized, tool, "notes", 2_000, false)?
    {
        params.insert("notes".to_string(), json!(notes));
    }

    Ok(StateQuery::new("subplot-upsert").with_params(Value::Object(params)))
}

/// `subplot.upsert` —— 零 LLM 创建/更新支线剧情进度板条目（`.novel/subplot-board.json`）。
pub struct SubplotUpsertTool;

impl crate::mcp_server::registry::McpTool for SubplotUpsertTool {
    fn name(&self) -> &'static str {
        "subplot.upsert"
    }

    fn description(&self) -> &'static str {
        "Zero-LLM create or update one subplot entry in .novel/subplot-board.json (matches by id or title; supports appending progressEntry or setting progress log). Requires Project scope; never mutates formal chapters."
    }

    fn input_schema(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "id": {
                    "type": "string",
                    "minLength": 1,
                    "maxLength": DRAFT_ID_MAX_LEN,
                    "description": "Optional ASCII identifier [a-zA-Z0-9_-]; auto-generated deterministically on create if omitted"
                },
                "title": {
                    "type": "string",
                    "minLength": 1,
                    "maxLength": 200,
                    "description": "Subplot title (required when creating a new entry)"
                },
                "status": {
                    "type": "string",
                    "enum": PLANNING_SUBPLOT_STATUSES
                },
                "startChapter": {
                    "type": "integer",
                    "minimum": 1,
                    "maximum": PLANNING_MAX_CHAPTER_NUM
                },
                "resolvedChapter": {
                    "type": "integer",
                    "minimum": 1,
                    "maximum": PLANNING_MAX_CHAPTER_NUM
                },
                "lastSeenChapter": {
                    "type": "integer",
                    "minimum": 1,
                    "maximum": PLANNING_MAX_CHAPTER_NUM
                },
                "targetResolutionChapter": {
                    "type": "integer",
                    "minimum": 1,
                    "maximum": PLANNING_MAX_CHAPTER_NUM
                },
                "abandoned": { "type": "boolean" },
                "relatedCharacters": {
                    "type": "array",
                    "maxItems": 100,
                    "items": { "type": "string", "minLength": 1, "maxLength": 128 }
                },
                "summary": { "type": "string", "maxLength": 2000 },
                "progressEntry": {
                    "type": "string",
                    "minLength": 1,
                    "maxLength": 1000,
                    "description": "Single progress note appended to progress log"
                },
                "progress": {
                    "type": "array",
                    "maxItems": 200,
                    "items": { "type": "string", "minLength": 1, "maxLength": 1000 }
                },
                "notes": { "type": "string", "maxLength": 2000 }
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
            let query = build_subplot_upsert_query(args)?;
            ctx.bridge_query(query).await
        })
    }
}

pub(super) fn build_workflow_settle_arc_query(args: &Value) -> Result<StateQuery, ToolError> {
    let tool = "workflow.settle_arc";
    let normalized = Value::Object(normalize_strict_object_args(
        args,
        tool,
        &[
            "chapterNumber",
            "volumeNumber",
            "arcLabel",
            "arcReview",
            "arcReviewNotes",
            "arcSummary",
            "arcSummaryCompleted",
            "volumeSummary",
            "volumeSummaryCompleted",
            "bookCompleted",
            "endingAnswered",
            "characterFatesClear",
            "userExpectationMet",
            "createBackup",
        ],
        &[],
    )?);

    let mut params = serde_json::Map::new();

    if let Some(ch) = optional_int_in_range(
        &normalized,
        tool,
        "chapterNumber",
        1,
        PLANNING_MAX_CHAPTER_NUM,
    )? {
        params.insert("chapterNumber".to_string(), json!(ch));
    }
    if let Some(vol) = optional_int_in_range(
        &normalized,
        tool,
        "volumeNumber",
        1,
        PLANNING_MAX_VOLUME_NUM,
    )? {
        params.insert("volumeNumber".to_string(), json!(vol));
    }
    if let Some(label) = validate_optional_non_empty_text(&normalized, tool, "arcLabel", 200, true)?
    {
        params.insert("arcLabel".to_string(), json!(label));
    }

    let arc_review = optional_bool(&normalized, tool, "arcReview")?;
    let arc_review_notes =
        validate_optional_non_empty_text(&normalized, tool, "arcReviewNotes", 8_000, false)?;
    if arc_review == Some(false) && arc_review_notes.is_some() {
        return Err(ToolError::invalid_params(format!(
            "{tool}: arcReview=false 与 arcReviewNotes 不可同时传入"
        )));
    }
    if let Some(v) = arc_review {
        params.insert("arcReview".to_string(), json!(v));
    }
    if let Some(v) = arc_review_notes {
        params.insert("arcReviewNotes".to_string(), json!(v));
    }

    let arc_summary =
        validate_optional_non_empty_text(&normalized, tool, "arcSummary", 20_000, false)?;
    let arc_summary_completed = optional_bool(&normalized, tool, "arcSummaryCompleted")?;
    if arc_summary_completed == Some(false) && arc_summary.is_some() {
        return Err(ToolError::invalid_params(format!(
            "{tool}: arcSummaryCompleted=false 与 arcSummary 不可同时传入"
        )));
    }
    if let Some(v) = arc_summary {
        params.insert("arcSummary".to_string(), json!(v));
    }
    if let Some(v) = arc_summary_completed {
        params.insert("arcSummaryCompleted".to_string(), json!(v));
    }

    let volume_summary =
        validate_optional_non_empty_text(&normalized, tool, "volumeSummary", 20_000, false)?;
    let volume_summary_completed = optional_bool(&normalized, tool, "volumeSummaryCompleted")?;
    if volume_summary_completed == Some(false) && volume_summary.is_some() {
        return Err(ToolError::invalid_params(format!(
            "{tool}: volumeSummaryCompleted=false 与 volumeSummary 不可同时传入"
        )));
    }
    if let Some(v) = volume_summary {
        params.insert("volumeSummary".to_string(), json!(v));
    }
    if let Some(v) = volume_summary_completed {
        params.insert("volumeSummaryCompleted".to_string(), json!(v));
    }

    let book_completed = optional_bool(&normalized, tool, "bookCompleted")?;
    if let Some(v) = book_completed {
        params.insert("bookCompleted".to_string(), json!(v));
    }
    if let Some(v) = optional_bool(&normalized, tool, "endingAnswered")? {
        params.insert("endingAnswered".to_string(), json!(v));
    }
    if let Some(v) = optional_bool(&normalized, tool, "characterFatesClear")? {
        params.insert("characterFatesClear".to_string(), json!(v));
    }
    if let Some(v) = optional_bool(&normalized, tool, "userExpectationMet")? {
        params.insert("userExpectationMet".to_string(), json!(v));
    }
    if let Some(v) = optional_bool(&normalized, tool, "createBackup")? {
        params.insert("createBackup".to_string(), json!(v));
    }

    let has_actionable = params.contains_key("arcReview")
        || params.contains_key("arcReviewNotes")
        || params.contains_key("arcSummary")
        || params.contains_key("arcSummaryCompleted")
        || params.contains_key("volumeSummary")
        || params.contains_key("volumeSummaryCompleted")
        || params.contains_key("bookCompleted");
    if !has_actionable {
        return Err(ToolError::invalid_params(format!(
            "{tool}: 至少需提供 arcReview / arcReviewNotes / arcSummary / arcSummaryCompleted / volumeSummary / volumeSummaryCompleted / bookCompleted 之一"
        )));
    }

    Ok(StateQuery::new("workflow-settle-arc").with_params(Value::Object(params)))
}

/// `workflow.settle_arc` —— 零 LLM 写入弧末/卷末结算记录与段摘要（`.novel/status.json` + `.novel/segment-summaries.json`）。
pub struct WorkflowSettleArcTool;

impl crate::mcp_server::registry::McpTool for WorkflowSettleArcTool {
    fn name(&self) -> &'static str {
        "workflow.settle_arc"
    }

    fn description(&self) -> &'static str {
        "Zero-LLM persist arc/volume settlement milestones (arc_review, arc_summary, volume_summary) into .novel/status.json and optional summaries into .novel/segment-summaries.json, or set bookCompleted=true to mark novel completion. Requires Project scope; never calls LLMs or mutates formal chapters."
    }

    fn input_schema(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "chapterNumber": {
                    "type": "integer",
                    "minimum": 1,
                    "maximum": PLANNING_MAX_CHAPTER_NUM,
                    "description": "Optional boundary chapter ordinal (defaults to latest formal chapter)"
                },
                "volumeNumber": {
                    "type": "integer",
                    "minimum": 1,
                    "maximum": PLANNING_MAX_VOLUME_NUM,
                    "description": "Optional volume ordinal (resolved from outline/volume metadata when omitted)"
                },
                "arcLabel": {
                    "type": "string",
                    "minLength": 1,
                    "maxLength": 200,
                    "description": "Optional single-line arc label for segment summary keys"
                },
                "arcReview": {
                    "type": "boolean",
                    "description": "Persist arc_settlement_completed[key].arc_review flag"
                },
                "arcReviewNotes": {
                    "type": "string",
                    "minLength": 1,
                    "maxLength": 8000,
                    "description": "Optional arc review notes stored in segment-summaries and implicitly marks arc_review=true"
                },
                "arcSummary": {
                    "type": "string",
                    "minLength": 1,
                    "maxLength": 20000,
                    "description": "Optional arc summary text stored in segment-summaries and marks arc_summary=true"
                },
                "arcSummaryCompleted": {
                    "type": "boolean",
                    "description": "Persist arc_settlement_completed[key].arc_summary flag"
                },
                "volumeSummary": {
                    "type": "string",
                    "minLength": 1,
                    "maxLength": 20000,
                    "description": "Optional volume summary text stored in segment-summaries and marks volume_summary=true"
                },
                "volumeSummaryCompleted": {
                    "type": "boolean",
                    "description": "Persist arc_settlement_completed[key].volume_summary flag"
                },
                "bookCompleted": {
                    "type": "boolean",
                    "description": "Persist explicit top-level status.book_completed completion marker"
                },
                "endingAnswered": {
                    "type": "boolean",
                    "description": "Completion gate: whether the central ending question has been answered directly"
                },
                "characterFatesClear": {
                    "type": "boolean",
                    "description": "Completion gate: whether protagonist and key supporting character fates are settled"
                },
                "userExpectationMet": {
                    "type": "boolean",
                    "description": "Optional completion checklist evidence: whether length and ending posture match user expectations"
                },
                "createBackup": {
                    "type": "boolean",
                    "description": "Optional: create an automatic milestone zip backup upon arc/volume settlement (default true on desktop runtime, non-fatal)"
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
            let query = build_workflow_settle_arc_query(args)?;
            ctx.bridge_query(query).await
        })
    }
}

#[cfg(test)]
#[path = "world_mutations_lore_tests.rs"]
mod tests;
