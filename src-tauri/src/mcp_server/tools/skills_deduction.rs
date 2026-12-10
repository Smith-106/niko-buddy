use std::collections::HashSet;

use serde_json::{json, Value};

use crate::mcp_server::registry::ToolError;
use crate::mcp_server::state_bridge::StateQuery;

use super::shared::*;

// ── Zero-LLM 只读技能目录与按需水合工具（skills.list / skills.get）───────────

const SKILLS_STAGE_VALUES: [&str; 9] = [
    "planning", "drafting", "review", "rewrite", "output", "outline", "writing", "summary",
    "extract",
];
const SKILLS_KIND_VALUES: [&str; 3] = ["writing", "de_ai", "all"];
pub(super) const SKILLS_MAX_QUERY_CHARS: usize = 200;
pub(super) const SKILLS_MAX_SELECTOR_ITEMS: usize = 20;
const SKILLS_DEFAULT_PAGE_LIMIT: u64 = 50;
const SKILLS_MAX_PAGE_LIMIT: u64 = 200;
const SKILLS_MAX_OFFSET: u64 = 100_000;
const SKILLS_MIN_MAX_CHARS_PER_SKILL: u64 = 200;
const SKILLS_DEFAULT_MAX_CHARS_PER_SKILL: u64 = 6_000;
const SKILLS_MAX_MAX_CHARS_PER_SKILL: u64 = 20_000;
const SKILLS_MIN_MAX_TOTAL_CHARS: u64 = 500;
const SKILLS_DEFAULT_MAX_TOTAL_CHARS: u64 = 18_000;
const SKILLS_MAX_MAX_TOTAL_CHARS: u64 = 30_000;

fn parse_optional_skill_selector_array(
    args: &Value,
    tool: &str,
    field: &str,
) -> Result<Option<Vec<String>>, ToolError> {
    match args.get(field) {
        None | Some(Value::Null) => Ok(None),
        Some(v) => {
            let arr = v.as_array().ok_or_else(|| {
                ToolError::invalid_params(format!("{tool}: `{field}` 必须是非空字符串数组"))
            })?;
            if arr.is_empty() {
                return Err(ToolError::invalid_params(format!(
                    "{tool}: `{field}` 不能为空数组"
                )));
            }
            if arr.len() > SKILLS_MAX_SELECTOR_ITEMS {
                return Err(ToolError::invalid_params(format!(
                    "{tool}: `{field}` 最多允许 {SKILLS_MAX_SELECTOR_ITEMS} 项，收到 {}",
                    arr.len()
                )));
            }
            let mut deduped = Vec::with_capacity(arr.len());
            let mut seen = HashSet::with_capacity(arr.len());
            for (idx, item) in arr.iter().enumerate() {
                let raw = item.as_str().ok_or_else(|| {
                    ToolError::invalid_params(format!(
                        "{tool}: `{field}[{idx}]` 必须是字符串，收到 {item}"
                    ))
                })?;
                let valid = validate_single_line_str(raw, tool, field, 1, SKILLS_MAX_QUERY_CHARS)?;
                let trimmed = valid.trim().to_string();
                if seen.insert(trimmed.clone()) {
                    deduped.push(trimmed);
                }
            }
            Ok(Some(deduped))
        }
    }
}

pub(super) fn build_skills_list_query(args: &Value) -> Result<StateQuery, ToolError> {
    let tool = "skills.list";
    let normalized = Value::Object(normalize_strict_object_args(
        args,
        tool,
        &[
            "stage",
            "kind",
            "includeDeAi",
            "includeBuiltin",
            "enabledOnly",
            "query",
            "offset",
            "limit",
        ],
        &[],
    )?);

    let mut params = json!({});
    if let Some(stage) = optional_enum_str(&normalized, tool, "stage", &SKILLS_STAGE_VALUES)? {
        params["stage"] = json!(stage);
    }
    if let Some(kind) = optional_enum_str(&normalized, tool, "kind", &SKILLS_KIND_VALUES)? {
        params["kind"] = json!(kind);
    }
    if let Some(include_de_ai) = optional_bool(&normalized, tool, "includeDeAi")? {
        params["includeDeAi"] = json!(include_de_ai);
    }
    if let Some(include_builtin) = optional_bool(&normalized, tool, "includeBuiltin")? {
        params["includeBuiltin"] = json!(include_builtin);
    }
    if let Some(enabled_only) = optional_bool(&normalized, tool, "enabledOnly")? {
        params["enabledOnly"] = json!(enabled_only);
    }
    if let Some(v) = normalized.get("query") {
        let raw = v.as_str().ok_or_else(|| {
            ToolError::invalid_params(format!("{tool}: `query` 必须是字符串，收到 {v}"))
        })?;
        let valid = validate_single_line_str(raw, tool, "query", 1, SKILLS_MAX_QUERY_CHARS)?;
        params["query"] = json!(valid.trim());
    }
    if let Some(offset) = optional_int_in_range(&normalized, tool, "offset", 0, SKILLS_MAX_OFFSET)?
    {
        params["offset"] = json!(offset);
    }
    if let Some(limit) =
        optional_int_in_range(&normalized, tool, "limit", 1, SKILLS_MAX_PAGE_LIMIT)?
    {
        params["limit"] = json!(limit);
    }

    Ok(StateQuery::new("skills-list").with_params(params))
}

/// `skills.list` —— 严格只读、零 LLM 技能目录浏览（仅返回元数据与字符数，不返回正文）。
pub struct SkillsListTool;

impl crate::mcp_server::registry::McpTool for SkillsListTool {
    fn name(&self) -> &'static str {
        "skills.list"
    }

    fn description(&self) -> &'static str {
        "Zero-LLM read-only catalog listing for built-in + project writing and De-AI skills (returns lightweight metadata, stage mappings, and contentChars without skill bodies). Never writes to disk."
    }

    fn input_schema(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "stage": {
                    "type": "string",
                    "enum": SKILLS_STAGE_VALUES,
                    "description": "Optional stage or task-key filter: planning, drafting, review, rewrite, output, outline, writing, summary, extract"
                },
                "kind": {
                    "type": "string",
                    "enum": SKILLS_KIND_VALUES,
                    "description": "Optional skill library filter: writing, de_ai, or all (default all)"
                },
                "includeDeAi": {
                    "type": "boolean",
                    "description": "Include De-AI skills in the catalog (default true)"
                },
                "includeBuiltin": {
                    "type": "boolean",
                    "description": "Include built-in skills alongside project-custom skills (default true)"
                },
                "enabledOnly": {
                    "type": "boolean",
                    "description": "Return only currently enabled skills (default false)"
                },
                "query": {
                    "type": "string",
                    "minLength": 1,
                    "maxLength": SKILLS_MAX_QUERY_CHARS,
                    "description": "Optional single-line keyword filter matching id, name, description, or tags (1..=200 chars)"
                },
                "offset": {
                    "type": "integer",
                    "minimum": 0,
                    "maximum": SKILLS_MAX_OFFSET,
                    "description": "Optional pagination offset (0..=100000, default 0)"
                },
                "limit": {
                    "type": "integer",
                    "minimum": 1,
                    "maximum": SKILLS_MAX_PAGE_LIMIT,
                    "description": format!("Optional page size limit (1..={SKILLS_MAX_PAGE_LIMIT}, default {SKILLS_DEFAULT_PAGE_LIMIT})")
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
            let query = build_skills_list_query(args)?;
            ctx.bridge_query(query).await
        })
    }
}

pub(super) fn build_skills_get_query(args: &Value) -> Result<StateQuery, ToolError> {
    let tool = "skills.get";
    let normalized = Value::Object(normalize_strict_object_args(
        args,
        tool,
        &[
            "ids",
            "names",
            "stage",
            "includeDeAi",
            "includeDisabled",
            "stripFrontmatter",
            "maxCharsPerSkill",
            "maxTotalChars",
        ],
        &[],
    )?);

    let ids = parse_optional_skill_selector_array(&normalized, tool, "ids")?;
    let names = parse_optional_skill_selector_array(&normalized, tool, "names")?;
    let stage = optional_enum_str(&normalized, tool, "stage", &SKILLS_STAGE_VALUES)?;

    if ids.is_none() && names.is_none() && stage.is_none() {
        return Err(ToolError::invalid_params(format!(
            "{tool}: 至少需要提供 `ids`、`names` 或 `stage` 之一"
        )));
    }

    let mut params = json!({});
    if let Some(ids) = ids {
        params["ids"] = json!(ids);
    }
    if let Some(names) = names {
        params["names"] = json!(names);
    }
    if let Some(stage) = stage {
        params["stage"] = json!(stage);
    }
    if let Some(include_de_ai) = optional_bool(&normalized, tool, "includeDeAi")? {
        params["includeDeAi"] = json!(include_de_ai);
    }
    if let Some(include_disabled) = optional_bool(&normalized, tool, "includeDisabled")? {
        params["includeDisabled"] = json!(include_disabled);
    }
    if let Some(strip_frontmatter) = optional_bool(&normalized, tool, "stripFrontmatter")? {
        params["stripFrontmatter"] = json!(strip_frontmatter);
    }
    if let Some(max_chars_per_skill) = optional_int_in_range(
        &normalized,
        tool,
        "maxCharsPerSkill",
        SKILLS_MIN_MAX_CHARS_PER_SKILL,
        SKILLS_MAX_MAX_CHARS_PER_SKILL,
    )? {
        params["maxCharsPerSkill"] = json!(max_chars_per_skill);
    }
    if let Some(max_total_chars) = optional_int_in_range(
        &normalized,
        tool,
        "maxTotalChars",
        SKILLS_MIN_MAX_TOTAL_CHARS,
        SKILLS_MAX_MAX_TOTAL_CHARS,
    )? {
        params["maxTotalChars"] = json!(max_total_chars);
    }

    Ok(StateQuery::new("skills-get").with_params(params))
}

/// `skills.get` —— 严格只读、零 LLM 按需水合技能正文（强制至少传 `ids`/`names`/`stage` 之一）。
pub struct SkillsGetTool;

impl crate::mcp_server::registry::McpTool for SkillsGetTool {
    fn name(&self) -> &'static str {
        "skills.get"
    }

    fn description(&self) -> &'static str {
        "Zero-LLM read-only on-demand hydration of writing/De-AI skill bodies by ids, names, or stage (at least one selector required), with YAML frontmatter stripping and strict per-skill / total character budgets. Never writes to disk."
    }

    fn input_schema(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "ids": {
                    "type": "array",
                    "minItems": 1,
                    "maxItems": SKILLS_MAX_SELECTOR_ITEMS,
                    "uniqueItems": true,
                    "items": {
                        "type": "string",
                        "minLength": 1,
                        "maxLength": SKILLS_MAX_QUERY_CHARS
                    },
                    "description": "Optional list of 1..=20 skill IDs to hydrate (at least one of ids, names, or stage is required)"
                },
                "names": {
                    "type": "array",
                    "minItems": 1,
                    "maxItems": SKILLS_MAX_SELECTOR_ITEMS,
                    "uniqueItems": true,
                    "items": {
                        "type": "string",
                        "minLength": 1,
                        "maxLength": SKILLS_MAX_QUERY_CHARS
                    },
                    "description": "Optional list of 1..=20 skill names to hydrate (at least one of ids, names, or stage is required)"
                },
                "stage": {
                    "type": "string",
                    "enum": SKILLS_STAGE_VALUES,
                    "description": "Optional stage or task-key selector to hydrate enabled skills (at least one of ids, names, or stage is required)"
                },
                "includeDeAi": {
                    "type": "boolean",
                    "description": "Include De-AI skills when resolving selectors (default true)"
                },
                "includeDisabled": {
                    "type": "boolean",
                    "description": "Include disabled skills instead of skipping them into disabledSkipped (default false)"
                },
                "stripFrontmatter": {
                    "type": "boolean",
                    "description": "Strip YAML frontmatter from returned skill bodies (default true)"
                },
                "maxCharsPerSkill": {
                    "type": "integer",
                    "minimum": SKILLS_MIN_MAX_CHARS_PER_SKILL,
                    "maximum": SKILLS_MAX_MAX_CHARS_PER_SKILL,
                    "description": format!("Per-skill body character budget ({SKILLS_MIN_MAX_CHARS_PER_SKILL}..={SKILLS_MAX_MAX_CHARS_PER_SKILL}, default {SKILLS_DEFAULT_MAX_CHARS_PER_SKILL})")
                },
                "maxTotalChars": {
                    "type": "integer",
                    "minimum": SKILLS_MIN_MAX_TOTAL_CHARS,
                    "maximum": SKILLS_MAX_MAX_TOTAL_CHARS,
                    "description": format!("Cumulative body character budget across returned skills ({SKILLS_MIN_MAX_TOTAL_CHARS}..={SKILLS_MAX_MAX_TOTAL_CHARS}, default {SKILLS_DEFAULT_MAX_TOTAL_CHARS})")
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
            let query = build_skills_get_query(args)?;
            ctx.bridge_query(query).await
        })
    }
}

const DEDUCTION_CATEGORIES: [&str; 6] = [
    "all",
    "frameworks",
    "results",
    "bindings",
    "interviews",
    "exports",
];
const DEDUCTION_MAX_QUERY_CHARS: usize = 200;
const DEDUCTION_LIST_MAX_OFFSET: u64 = 100_000;
const DEDUCTION_LIST_MAX_LIMIT: u64 = 200;
const DEDUCTION_READ_MAX_OFFSET: u64 = 10_000_000;
const DEDUCTION_READ_MAX_LIMIT: u64 = 50_000;
const DEDUCTION_MAX_REL_PATH_CHARS: usize = 320;

fn has_unsafe_encoded_path_tokens(raw: &str) -> bool {
    let bytes = raw.as_bytes();
    for i in 0..bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            let h1 = bytes[i + 1];
            let h2 = bytes[i + 2];
            if let (Some(d1), Some(d2)) = ((h1 as char).to_digit(16), (h2 as char).to_digit(16)) {
                let decoded = ((d1 << 4) | d2) as u8;
                if decoded < 0x20
                    || decoded == 0x7f
                    || matches!(decoded, b'.' | b'/' | b'\\' | b'%')
                {
                    return true;
                }
            }
        }
    }
    false
}

fn validate_safe_simulation_relative_path<'a>(
    raw: &'a str,
    tool: &str,
    field: &str,
) -> Result<&'a str, ToolError> {
    if raw.trim().is_empty() {
        return Err(ToolError::invalid_params(format!(
            "{tool}: `{field}` 不能为空"
        )));
    }
    if raw.trim() != raw {
        return Err(ToolError::invalid_params(format!(
            "{tool}: `{field}` 首尾不得包含空白字符"
        )));
    }
    if raw.chars().count() > DEDUCTION_MAX_REL_PATH_CHARS {
        return Err(ToolError::invalid_params(format!(
            "{tool}: `{field}` 长度不得超过 {DEDUCTION_MAX_REL_PATH_CHARS} 字符"
        )));
    }
    if raw.chars().any(|c| c.is_control()) {
        return Err(ToolError::invalid_params(format!(
            "{tool}: `{field}` 不得包含控制字符"
        )));
    }
    if has_unsafe_encoded_path_tokens(raw) {
        return Err(ToolError::invalid_params(format!(
            "{tool}: `{field}` 不得包含危险 URL 编码路径字符"
        )));
    }
    if raw.contains('\\') || raw.contains(':') || raw.starts_with('/') || raw.starts_with('~') {
        return Err(ToolError::invalid_params(format!(
            "{tool}: `{field}` 必须是 `.niko-buddy/simulations/` 内的相对正斜杠路径"
        )));
    }

    let mut last_seg = "";
    for seg in raw.split('/') {
        // 统一复用 `agent_gate_policy::is_windows_reserved_device_name` 单一真源，
        // 同时裁剪首段尾随空白与点号，阻断 `"CON .md"` / `"NUL .json"` 等绕过。
        let first_dot_stem = seg
            .split('.')
            .next()
            .unwrap_or_default()
            .trim_end_matches(|c: char| c == '.' || c.is_whitespace());
        if seg.is_empty()
            || seg == "."
            || seg == ".."
            || seg.starts_with('.')
            || crate::agent_gate_policy::is_windows_reserved_device_name(seg)
            || crate::agent_gate_policy::is_windows_reserved_device_name(first_dot_stem)
        {
            return Err(ToolError::invalid_params(format!(
                "{tool}: `{field}` 包含非法路径段 `{seg}`"
            )));
        }
        last_seg = seg;
    }

    let lower = last_seg.to_ascii_lowercase();
    let valid_ext = (lower.ends_with(".md") && last_seg.len() > 3)
        || (lower.ends_with(".json") && last_seg.len() > 5);
    if !valid_ext {
        return Err(ToolError::invalid_params(format!(
            "{tool}: `{field}` 仅允许 `.md` 或 `.json` 白名单文件"
        )));
    }

    Ok(raw)
}

pub(super) fn build_deduction_list_query(args: &Value) -> Result<StateQuery, ToolError> {
    let tool = "deduction.list";
    let normalized = Value::Object(normalize_strict_object_args(
        args,
        tool,
        &["category", "query", "offset", "limit"],
        &[],
    )?);
    let mut params = serde_json::Map::new();
    if let Some(category) = optional_enum_str(&normalized, tool, "category", &DEDUCTION_CATEGORIES)?
    {
        params.insert("category".into(), json!(category));
    }
    if let Some(v) = normalized.get("query") {
        let raw = v
            .as_str()
            .ok_or_else(|| ToolError::invalid_params(format!("{tool}: `query` 必须是 string")))?;
        let valid = validate_single_line_str(raw, tool, "query", 1, DEDUCTION_MAX_QUERY_CHARS)?;
        params.insert("query".into(), json!(valid.trim()));
    }
    if let Some(offset) =
        optional_int_in_range(&normalized, tool, "offset", 0, DEDUCTION_LIST_MAX_OFFSET)?
    {
        params.insert("offset".into(), json!(offset));
    }
    if let Some(limit) =
        optional_int_in_range(&normalized, tool, "limit", 1, DEDUCTION_LIST_MAX_LIMIT)?
    {
        params.insert("limit".into(), json!(limit));
    }
    Ok(StateQuery::new("deduction-list").with_params(Value::Object(params)))
}

pub(super) fn build_deduction_read_query(args: &Value) -> Result<StateQuery, ToolError> {
    let tool = "deduction.read";
    let normalized = Value::Object(normalize_strict_object_args(
        args,
        tool,
        &["relativePath", "offset", "limit"],
        &["relativePath"],
    )?);
    let rel_raw = require_str(&normalized, tool, "relativePath")?;
    let rel = validate_safe_simulation_relative_path(rel_raw, tool, "relativePath")?;
    let mut params = serde_json::Map::new();
    params.insert("relativePath".into(), json!(rel));
    if let Some(offset) =
        optional_int_in_range(&normalized, tool, "offset", 0, DEDUCTION_READ_MAX_OFFSET)?
    {
        params.insert("offset".into(), json!(offset));
    }
    if let Some(limit) =
        optional_int_in_range(&normalized, tool, "limit", 1, DEDUCTION_READ_MAX_LIMIT)?
    {
        params.insert("limit".into(), json!(limit));
    }
    Ok(StateQuery::new("deduction-read").with_params(Value::Object(params)))
}

/// `deduction.list` —— 零 LLM、严格沙箱化只读列举 `.niko-buddy/simulations/` 推演产物。
pub struct DeductionListTool;

impl crate::mcp_server::registry::McpTool for DeductionListTool {
    fn name(&self) -> &'static str {
        "deduction.list"
    }

    fn description(&self) -> &'static str {
        "Zero-LLM read-only listing of story simulation artifacts strictly inside <projectRoot>/.niko-buddy/simulations/ (frameworks, results, bindings, interviews, exports). Safely returns an empty list if absent and never writes to disk."
    }

    fn input_schema(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "category": {
                    "type": "string",
                    "enum": DEDUCTION_CATEGORIES,
                    "description": "Optional category filter: all, frameworks, results, bindings, interviews, exports"
                },
                "query": {
                    "type": "string",
                    "minLength": 1,
                    "maxLength": DEDUCTION_MAX_QUERY_CHARS,
                    "description": "Optional single-line substring filter matched against relativePath and filename"
                },
                "offset": {
                    "type": "integer",
                    "minimum": 0,
                    "maximum": DEDUCTION_LIST_MAX_OFFSET,
                    "description": "0-based pagination offset (default 0)"
                },
                "limit": {
                    "type": "integer",
                    "minimum": 1,
                    "maximum": DEDUCTION_LIST_MAX_LIMIT,
                    "description": "Maximum entries per page (1..=200, default 50)"
                }
            },
            "additionalProperties": false
        })
    }

    fn required_scope(&self) -> crate::mcp_server::session::SessionScope {
        crate::mcp_server::session::SessionScope::Read
    }

    fn call<'a>(
        &'a self,
        ctx: &'a ToolContext,
        args: &'a Value,
    ) -> ToolFuture<'a, Result<Value, ToolError>> {
        Box::pin(async move {
            let query = build_deduction_list_query(args)?;
            ctx.bridge_query(query).await
        })
    }
}

/// `deduction.read` —— 零 LLM、严格 SEC-4 沙箱只读单个白名单（`.md` / `.json`）推演产物。
pub struct DeductionReadTool;

impl crate::mcp_server::registry::McpTool for DeductionReadTool {
    fn name(&self) -> &'static str {
        "deduction.read"
    }

    fn description(&self) -> &'static str {
        "Zero-LLM read-only reader for a single allowlisted (.md/.json) story simulation file strictly inside <projectRoot>/.niko-buddy/simulations/. Enforces SEC-4 path sandboxing, rejects traversal/symlinks, and supports character window slicing."
    }

    fn input_schema(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "relativePath": {
                    "type": "string",
                    "minLength": 1,
                    "maxLength": DEDUCTION_MAX_REL_PATH_CHARS,
                    "description": "Relative forward-slash path inside .niko-buddy/simulations/ ending in .md or .json (e.g. frameworks/fw-1.md)"
                },
                "offset": {
                    "type": "integer",
                    "minimum": 0,
                    "maximum": DEDUCTION_READ_MAX_OFFSET,
                    "description": "0-based character offset (default 0)"
                },
                "limit": {
                    "type": "integer",
                    "minimum": 1,
                    "maximum": DEDUCTION_READ_MAX_LIMIT,
                    "description": "Maximum characters to return (1..=50000, default 20000)"
                }
            },
            "required": ["relativePath"],
            "additionalProperties": false
        })
    }

    fn required_scope(&self) -> crate::mcp_server::session::SessionScope {
        crate::mcp_server::session::SessionScope::Read
    }

    fn call<'a>(
        &'a self,
        ctx: &'a ToolContext,
        args: &'a Value,
    ) -> ToolFuture<'a, Result<Value, ToolError>> {
        Box::pin(async move {
            let query = build_deduction_read_query(args)?;
            ctx.bridge_query(query).await
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::mcp_server::protocol::INVALID_PARAMS;

    #[test]
    fn def_w2_077_simulation_path_rejects_windows_reserved_names_with_trailing_spaces() {
        for bad in [
            "CON .md",
            "nul .json",
            "frameworks/PRN .md",
            "results/AUX   .json",
            "exports/COM1 .md",
            "interviews/LPT9.md",
            "CON.md",
        ] {
            let err = validate_safe_simulation_relative_path(bad, "deduction.read", "relativePath")
                .expect_err(&format!(
                    "expected Windows reserved segment `{bad}` to be rejected"
                ));
            assert_eq!(err.code, INVALID_PARAMS, "bad={bad}");
        }

        assert_eq!(
            validate_safe_simulation_relative_path(
                "frameworks/console-plan.md",
                "deduction.read",
                "relativePath"
            )
            .expect("normal md ok"),
            "frameworks/console-plan.md"
        );
        assert_eq!(
            validate_safe_simulation_relative_path(
                "results/outcome.json",
                "deduction.read",
                "relativePath"
            )
            .expect("normal json ok"),
            "results/outcome.json"
        );
    }
}
