// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

//! MCP 工具入参 JSON Schema 校验增强与规范参数别名归一化（Issue #99）。
//!
//! 职责：
//! 1. `normalize_canonical_param_aliases`：在校验/分发前基于目标工具 `inputSchema.properties`
//!    做无损别名映射（`chapterNumber` ↔ `targetChapter`/`atChapter`/`currentChapter`/`asOfChapter`/`chapter`，
//!    `povCharacter` ↔ `pov`），仅在目标键存在且调用方未显式传入目标键时生效；
//! 2. `validate_arguments_against_schema`：完整校验 `required`、`additionalProperties: false`、
//!    `type`、`enum`、`minimum`/`maximum`、`minLength`/`maxLength`（按字符数）、`minItems`/`maxItems`、
//!    数组 `items` 递归校验以及嵌套对象 `properties`/`required` 校验。

use serde_json::Value;

use crate::mcp_server::registry::ToolError;

/// 章号别名组（按规范优先级排序）。
const CHAPTER_ALIAS_KEYS: &[&str] = &[
    "chapterNumber",
    "targetChapter",
    "currentChapter",
    "atChapter",
    "asOfChapter",
    "chapter",
];

/// POV 角色名别名组（按规范优先级排序）。
const POV_ALIAS_KEYS: &[&str] = &["povCharacter", "pov"];

/// 卷号别名组（Issue #114：双向归一化 `volumeNumber` ↔ `volume`）。
const VOLUME_ALIAS_KEYS: &[&str] = &["volumeNumber", "volume"];

/// 变更说明 / 原因别名组（Issue #114：双向归一化 `reason` ↔ `note` / `notes`）。
const REASON_ALIAS_KEYS: &[&str] = &["reason", "note", "notes"];

const MAX_SCHEMA_RECURSION_DEPTH: usize = 8;

/// 快速判定入参对象是否包含可能触发规范别名映射的键，避免无别名调用时构造 Schema。
pub(crate) fn may_contain_canonical_alias_key(args: &Value) -> bool {
    let Some(map) = args.as_object() else {
        return false;
    };
    map.keys().any(|k| {
        let key = k.as_str();
        CHAPTER_ALIAS_KEYS.contains(&key)
            || POV_ALIAS_KEYS.contains(&key)
            || VOLUME_ALIAS_KEYS.contains(&key)
            || REASON_ALIAS_KEYS.contains(&key)
    })
}

fn prop_expects_string_only(prop_schema: &Value) -> bool {
    match prop_schema.get("type") {
        Some(Value::String(t)) => t == "string",
        Some(Value::Array(arr)) => {
            let mut has_str = false;
            for item in arr {
                match item.as_str() {
                    Some("string") => has_str = true,
                    Some("null") => {}
                    _ => return false,
                }
            }
            has_str
        }
        _ => false,
    }
}

fn normalize_alias_group(
    props: &serde_json::Map<String, Value>,
    arg_map: &mut serde_json::Map<String, Value>,
    group: &[&str],
    coerce_int_to_string: bool,
) {
    // 选出目标 schema 声明的最高优先级规范键；若未声明该组任何键则不改写。
    let Some(&dst_key) = group.iter().find(|&&k| props.contains_key(k)) else {
        return;
    };
    // 目标键已存在时绝不覆盖或静默丢弃多余别名，保留给严格校验报错。
    if arg_map.contains_key(dst_key) {
        return;
    }
    // 仅映射调用方传入但不在目标 schema.properties 中的别名键（如同时存在两个未定义别名，不猜测）。
    let unknown_sources: Vec<String> = group
        .iter()
        .copied()
        .filter(|k| !props.contains_key(*k) && arg_map.contains_key(*k))
        .map(str::to_string)
        .collect();
    if unknown_sources.len() != 1 {
        return;
    }
    let src_key = &unknown_sources[0];
    let Some(mut val) = arg_map.remove(src_key) else {
        return;
    };
    if coerce_int_to_string && prop_expects_string_only(&props[dst_key]) {
        if let Some(n) = val.as_u64() {
            val = Value::String(n.to_string());
        } else if let Some(n) = val.as_i64() {
            val = Value::String(n.to_string());
        }
    }
    arg_map.insert(dst_key.to_string(), val);
}

/// 基于目标工具 `schema.properties` 对规范参数别名做无损归一化：
/// - 章号：`targetChapter` / `atChapter` / `currentChapter` / `asOfChapter` / `chapter` ↔ `chapterNumber`
/// - 视角角色：`pov` ↔ `povCharacter`
///
/// 仅当目标键存在于 `schema.properties` 且调用方尚未传入目标键时执行映射；不破坏任何既有合法参数。
pub(crate) fn normalize_canonical_param_aliases(schema: &Value, args: &Value) -> Value {
    let Some(props) = schema.get("properties").and_then(Value::as_object) else {
        return args.clone();
    };
    let Some(src_map) = args.as_object() else {
        return args.clone();
    };
    if !may_contain_canonical_alias_key(args) {
        return args.clone();
    }
    let mut normalized = src_map.clone();
    normalize_alias_group(props, &mut normalized, CHAPTER_ALIAS_KEYS, true);
    normalize_alias_group(props, &mut normalized, POV_ALIAS_KEYS, false);
    normalize_alias_group(props, &mut normalized, VOLUME_ALIAS_KEYS, false);
    normalize_alias_group(props, &mut normalized, REASON_ALIAS_KEYS, false);
    Value::Object(normalized)
}

fn json_value_type_name(value: &Value) -> &'static str {
    match value {
        Value::Null => "null",
        Value::Bool(_) => "boolean",
        Value::Number(n) if n.is_i64() || n.is_u64() => "integer",
        Value::Number(_) => "number",
        Value::String(_) => "string",
        Value::Array(_) => "array",
        Value::Object(_) => "object",
    }
}

pub(super) fn format_expected_schema_params(schema: &Value) -> String {
    let required: Vec<&str> = schema
        .get("required")
        .and_then(Value::as_array)
        .map(|arr| arr.iter().filter_map(Value::as_str).collect())
        .unwrap_or_default();
    let Some(props) = schema.get("properties").and_then(Value::as_object) else {
        return "（无声明参数）".to_string();
    };
    if props.is_empty() {
        return "（无声明参数）".to_string();
    }
    let mut keys: Vec<&str> = props.keys().map(String::as_str).collect();
    keys.sort_unstable();
    keys.into_iter()
        .map(|key| {
            let prop = &props[key];
            let ty = match prop.get("type") {
                Some(Value::String(s)) => s.clone(),
                Some(Value::Array(arr)) => arr
                    .iter()
                    .filter_map(Value::as_str)
                    .collect::<Vec<_>>()
                    .join("|"),
                _ => "any".to_string(),
            };
            let req_tag = if required.contains(&key) {
                "required"
            } else {
                "optional"
            };
            format!("{key}: {ty} ({req_tag})")
        })
        .collect::<Vec<_>>()
        .join(", ")
}

fn matches_json_schema_type(expected: &str, value: &Value) -> bool {
    match expected {
        "null" => value.is_null(),
        "string" => value.is_string(),
        "integer" => value.is_i64() || value.is_u64(),
        "number" => value.is_number(),
        "boolean" => value.is_boolean(),
        "array" => value.is_array(),
        "object" => value.is_object(),
        _ => true,
    }
}

fn validate_prop_type_schema(prop_schema: &Value, value: &Value) -> Option<String> {
    match prop_schema.get("type") {
        None => None,
        Some(Value::String(expected)) => {
            if matches_json_schema_type(expected, value) {
                None
            } else {
                Some(expected.clone())
            }
        }
        Some(Value::Array(types)) => {
            let expected_names: Vec<&str> = types.iter().filter_map(Value::as_str).collect();
            if expected_names.is_empty()
                || expected_names
                    .iter()
                    .any(|t| matches_json_schema_type(t, value))
            {
                None
            } else {
                Some(expected_names.join("|"))
            }
        }
        Some(_) => None,
    }
}

fn check_numeric_bounds(
    call_label: &str,
    field_path: &str,
    prop_schema: &Value,
    value: &Value,
    hint: &str,
) -> Result<(), ToolError> {
    let Some(num) = value.as_f64() else {
        return Ok(());
    };
    if let Some(min_val) = prop_schema.get("minimum") {
        let too_small = match (value.as_i64(), min_val.as_i64()) {
            (Some(v), Some(m)) => v < m,
            _ => match (value.as_u64(), min_val.as_u64()) {
                (Some(v), Some(m)) => v < m,
                _ => min_val.as_f64().is_some_and(|m| num < m),
            },
        };
        if too_small {
            return Err(ToolError::invalid_params(format!(
                "{call_label}: 参数 `{field_path}` 小于最小值 {min_val}（实际收到 {value}）。有效参数: {hint}"
            )));
        }
    }
    if let Some(max_val) = prop_schema.get("maximum") {
        let too_large = match (value.as_i64(), max_val.as_i64()) {
            (Some(v), Some(m)) => v > m,
            _ => match (value.as_u64(), max_val.as_u64()) {
                (Some(v), Some(m)) => v > m,
                _ => max_val.as_f64().is_some_and(|m| num > m),
            },
        };
        if too_large {
            return Err(ToolError::invalid_params(format!(
                "{call_label}: 参数 `{field_path}` 超过最大值 {max_val}（实际收到 {value}）。有效参数: {hint}"
            )));
        }
    }
    Ok(())
}

fn check_string_bounds(
    call_label: &str,
    field_path: &str,
    prop_schema: &Value,
    s: &str,
    hint: &str,
) -> Result<(), ToolError> {
    let char_len = s.chars().count();
    if let Some(min_len) = prop_schema.get("minLength").and_then(Value::as_u64) {
        if (char_len as u64) < min_len {
            return Err(ToolError::invalid_params(format!(
                "{call_label}: 参数 `{field_path}` 长度小于 minLength={min_len}（实际字符数 {char_len}）。有效参数: {hint}"
            )));
        }
    }
    if let Some(max_len) = prop_schema.get("maxLength").and_then(Value::as_u64) {
        if (char_len as u64) > max_len {
            return Err(ToolError::invalid_params(format!(
                "{call_label}: 参数 `{field_path}` 长度超过 maxLength={max_len}（实际字符数 {char_len}）。有效参数: {hint}"
            )));
        }
    }
    Ok(())
}

fn validate_object_fields(
    call_label: &str,
    prefix: &str,
    obj_schema: &Value,
    arg_map: &serde_json::Map<String, Value>,
    hint: &str,
    depth: usize,
) -> Result<(), ToolError> {
    let props = obj_schema.get("properties").and_then(Value::as_object);
    let required_keys: Vec<&str> = obj_schema
        .get("required")
        .and_then(Value::as_array)
        .map(|arr| arr.iter().filter_map(Value::as_str).collect())
        .unwrap_or_default();

    let mut missing: Vec<String> = required_keys
        .iter()
        .copied()
        .filter(|key| !arg_map.contains_key(*key))
        .map(|key| {
            if prefix.is_empty() {
                key.to_string()
            } else {
                format!("{prefix}.{key}")
            }
        })
        .collect();
    if !missing.is_empty() {
        missing.sort_unstable();
        return Err(ToolError::invalid_params(format!(
            "{call_label}: 缺少必填参数 {}。有效参数: {hint}",
            missing.join(", ")
        )));
    }

    if obj_schema.get("additionalProperties") == Some(&Value::Bool(false)) {
        let mut unknown: Vec<String> = arg_map
            .keys()
            .filter(|key| props.is_none_or(|map| !map.contains_key(key.as_str())))
            .map(|key| {
                if prefix.is_empty() {
                    key.clone()
                } else {
                    format!("{prefix}.{key}")
                }
            })
            .collect();
        if !unknown.is_empty() {
            unknown.sort_unstable();
            return Err(ToolError::invalid_params(format!(
                "{call_label}: 包含未定义参数 {}。有效参数: {hint}",
                unknown.join(", ")
            )));
        }
    }

    if let Some(prop_map) = props {
        for (key, value) in arg_map {
            let Some(prop_schema) = prop_map.get(key) else {
                continue;
            };
            if value.is_null() && !required_keys.contains(&key.as_str()) {
                continue;
            }
            let child_path = if prefix.is_empty() {
                key.clone()
            } else {
                format!("{prefix}.{key}")
            };
            validate_value_against_schema(
                call_label,
                &child_path,
                prop_schema,
                value,
                hint,
                depth + 1,
            )?;
        }
    }
    Ok(())
}

fn validate_value_against_schema(
    call_label: &str,
    field_path: &str,
    prop_schema: &Value,
    value: &Value,
    hint: &str,
    depth: usize,
) -> Result<(), ToolError> {
    if depth > MAX_SCHEMA_RECURSION_DEPTH {
        return Ok(());
    }
    if let Some(one_of) = prop_schema.get("oneOf").and_then(Value::as_array) {
        if !one_of.is_empty()
            && prop_schema.get("type").is_none()
            && !one_of.iter().any(|branch| {
                validate_value_against_schema(
                    call_label,
                    field_path,
                    branch,
                    value,
                    hint,
                    depth + 1,
                )
                .is_ok()
            })
        {
            return Err(ToolError::invalid_params(format!(
                "{call_label}: 参数 `{field_path}` 不符合 oneOf 任一允许结构。有效参数: {hint}"
            )));
        }
    }
    if let Some(expected_type) = validate_prop_type_schema(prop_schema, value) {
        return Err(ToolError::invalid_params(format!(
            "{call_label}: 参数 `{field_path}` 期望类型 {expected_type}，实际收到 {}。有效参数: {hint}",
            json_value_type_name(value)
        )));
    }
    if let Some(allowed_values) = prop_schema
        .get("enum")
        .and_then(Value::as_array)
        .filter(|arr| !arr.is_empty())
    {
        if !allowed_values.iter().any(|allowed| allowed == value) {
            let allowed_list = allowed_values
                .iter()
                .map(Value::to_string)
                .collect::<Vec<_>>()
                .join(" | ");
            return Err(ToolError::invalid_params(format!(
                "{call_label}: 参数 `{field_path}` 取值不在枚举允许范围内（实际收到 {value}，允许: {allowed_list}）。有效参数: {hint}"
            )));
        }
    }
    if value.is_number() {
        check_numeric_bounds(call_label, field_path, prop_schema, value, hint)?;
    }
    if let Some(s) = value.as_str() {
        check_string_bounds(call_label, field_path, prop_schema, s, hint)?;
    }
    if let Some(arr) = value.as_array() {
        if let Some(min_items) = prop_schema.get("minItems").and_then(Value::as_u64) {
            if (arr.len() as u64) < min_items {
                return Err(ToolError::invalid_params(format!(
                    "{call_label}: 参数 `{field_path}` 数组元素数小于 minItems={min_items}（实际 {}）。有效参数: {hint}",
                    arr.len()
                )));
            }
        }
        if let Some(max_items) = prop_schema.get("maxItems").and_then(Value::as_u64) {
            if (arr.len() as u64) > max_items {
                return Err(ToolError::invalid_params(format!(
                    "{call_label}: 参数 `{field_path}` 数组元素数超过 maxItems={max_items}（实际 {}）。有效参数: {hint}",
                    arr.len()
                )));
            }
        }
        if let Some(item_schema) = prop_schema.get("items").filter(|v| v.is_object()) {
            for (idx, elem) in arr.iter().enumerate() {
                let elem_path = format!("{field_path}[{idx}]");
                validate_value_against_schema(
                    call_label,
                    &elem_path,
                    item_schema,
                    elem,
                    hint,
                    depth + 1,
                )?;
            }
        }
    }
    if let Some(obj) = value.as_object() {
        if prop_schema.get("properties").is_some()
            || prop_schema.get("required").is_some()
            || prop_schema.get("additionalProperties") == Some(&Value::Bool(false))
        {
            validate_object_fields(call_label, field_path, prop_schema, obj, hint, depth)?;
        }
    }
    Ok(())
}

/// 依据目标工具 JSON Schema 校验入参对象，并自定义错误前缀（供直调 `tools/call` 与 `tools.invoke` 共用）。
pub(crate) fn validate_arguments_against_schema_with_prefix(
    call_label: &str,
    schema: &Value,
    args: &Value,
) -> Result<(), ToolError> {
    let Some(arg_map) = args.as_object() else {
        return Err(ToolError::invalid_params(format!(
            "{call_label}: `arguments` 必须是 JSON object，实际收到 {}",
            json_value_type_name(args)
        )));
    };
    let expected_hint = format_expected_schema_params(schema);
    validate_object_fields(call_label, "", schema, arg_map, &expected_hint, 0)
}

/// 依据目标工具 JSON Schema 校验入参对象（`tools.invoke` 代理调用默认入口）。
pub(crate) fn validate_arguments_against_schema(
    display_name: &str,
    schema: &Value,
    args: &Value,
) -> Result<(), ToolError> {
    let label = format!("tools.invoke({display_name})");
    validate_arguments_against_schema_with_prefix(&label, schema, args)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn schema_enforces_numeric_string_array_and_recursive_item_bounds() {
        let schema = json!({
            "type": "object",
            "properties": {
                "chapter": { "type": "integer", "minimum": 1, "maximum": 100 },
                "score": { "type": "number", "minimum": 0.0, "maximum": 10.0 },
                "title": { "type": "string", "minLength": 2, "maxLength": 4 },
                "tags": {
                    "type": "array",
                    "minItems": 1,
                    "maxItems": 3,
                    "items": { "type": "string", "minLength": 1, "maxLength": 5, "enum": ["a", "bb", "中文"] }
                },
                "entries": {
                    "type": "array",
                    "items": {
                        "type": "object",
                        "required": ["name", "weight"],
                        "properties": {
                            "name": { "type": "string", "minLength": 1, "maxLength": 10 },
                            "weight": { "type": "integer", "minimum": 1, "maximum": 50 }
                        },
                        "additionalProperties": false
                    }
                }
            },
            "additionalProperties": false
        });

        // 合法全量通过（包含中文 2 字符长度计算）
        assert!(validate_arguments_against_schema(
            "demo.tool",
            &schema,
            &json!({
                "chapter": 1,
                "score": 9.5,
                "title": "修仙传",
                "tags": ["a", "中文"],
                "entries": [{ "name": "林澈", "weight": 10 }]
            })
        )
        .is_ok());

        // minimum / maximum
        assert!(
            validate_arguments_against_schema("demo.tool", &schema, &json!({ "chapter": 0 }))
                .is_err()
        );
        assert!(validate_arguments_against_schema(
            "demo.tool",
            &schema,
            &json!({ "chapter": 101 })
        )
        .is_err());
        assert!(
            validate_arguments_against_schema("demo.tool", &schema, &json!({ "score": -0.1 }))
                .is_err()
        );
        assert!(
            validate_arguments_against_schema("demo.tool", &schema, &json!({ "score": 10.1 }))
                .is_err()
        );

        // minLength / maxLength（Unicode 字符计数）
        assert!(
            validate_arguments_against_schema("demo.tool", &schema, &json!({ "title": "甲" }))
                .is_err()
        );
        assert!(validate_arguments_against_schema(
            "demo.tool",
            &schema,
            &json!({ "title": "一二三四五" })
        )
        .is_err());

        // minItems / maxItems
        assert!(
            validate_arguments_against_schema("demo.tool", &schema, &json!({ "tags": [] }))
                .is_err()
        );
        assert!(validate_arguments_against_schema(
            "demo.tool",
            &schema,
            &json!({ "tags": ["a", "a", "a", "a"] })
        )
        .is_err());

        // items 元素类型 / 枚举 / 嵌套对象约束
        assert!(
            validate_arguments_against_schema("demo.tool", &schema, &json!({ "tags": [123] }))
                .is_err()
        );
        assert!(validate_arguments_against_schema(
            "demo.tool",
            &schema,
            &json!({ "tags": ["bad"] })
        )
        .is_err());
        assert!(validate_arguments_against_schema(
            "demo.tool",
            &schema,
            &json!({ "entries": [{ "name": "ok" }] })
        )
        .is_err());
        assert!(validate_arguments_against_schema(
            "demo.tool",
            &schema,
            &json!({ "entries": [{ "name": "", "weight": 5 }] })
        )
        .is_err());
        assert!(validate_arguments_against_schema(
            "demo.tool",
            &schema,
            &json!({ "entries": [{ "name": "ok", "weight": 99 }] })
        )
        .is_err());
        assert!(validate_arguments_against_schema(
            "demo.tool",
            &schema,
            &json!({ "entries": [{ "name": "ok", "weight": 5, "extra": 1 }] })
        )
        .is_err());
    }

    #[test]
    fn canonical_param_aliases_map_chapter_and_pov_bidirectionally_without_clobbering() {
        // 1) targetChapter schema accepts chapterNumber
        let target_ch_schema = json!({
            "type": "object",
            "properties": { "targetChapter": { "type": "integer" }, "povCharacter": { "type": "string" } }
        });
        assert_eq!(
            normalize_canonical_param_aliases(
                &target_ch_schema,
                &json!({ "chapterNumber": 12, "pov": "苏砚秋" })
            ),
            json!({ "targetChapter": 12, "povCharacter": "苏砚秋" })
        );

        // 2) atChapter + pov schema accepts chapterNumber + povCharacter
        let canon_schema = json!({
            "type": "object",
            "properties": { "atChapter": { "type": "integer" }, "pov": { "type": "string" } }
        });
        assert_eq!(
            normalize_canonical_param_aliases(
                &canon_schema,
                &json!({ "chapterNumber": 7, "povCharacter": "林澈" })
            ),
            json!({ "atChapter": 7, "pov": "林澈" })
        );

        // 3) currentChapter / asOfChapter schemas accept chapterNumber
        let cur_schema =
            json!({ "type": "object", "properties": { "currentChapter": { "type": "integer" } } });
        assert_eq!(
            normalize_canonical_param_aliases(&cur_schema, &json!({ "chapterNumber": 20 })),
            json!({ "currentChapter": 20 })
        );
        let as_of_schema =
            json!({ "type": "object", "properties": { "asOfChapter": { "type": "integer" } } });
        assert_eq!(
            normalize_canonical_param_aliases(&as_of_schema, &json!({ "chapterNumber": 15 })),
            json!({ "asOfChapter": 15 })
        );

        // 4) chapterNumber schema accepts all 5 legacy aliases
        let canonical_schema = json!({
            "type": "object",
            "properties": { "chapterNumber": { "type": "integer" } }
        });
        for alias in [
            "targetChapter",
            "atChapter",
            "currentChapter",
            "asOfChapter",
            "chapter",
        ] {
            assert_eq!(
                normalize_canonical_param_aliases(&canonical_schema, &json!({ alias: 9 })),
                json!({ "chapterNumber": 9 }),
                "alias `{alias}` must normalize to chapterNumber"
            );
        }

        // 5) string-typed `chapter` schema coerces integer chapterNumber -> string
        let str_chapter_schema = json!({
            "type": "object",
            "properties": { "chapter": { "type": "string" } }
        });
        assert_eq!(
            normalize_canonical_param_aliases(&str_chapter_schema, &json!({ "chapterNumber": 63 })),
            json!({ "chapter": "63" })
        );

        // 6) Non-destructive: when target key is already present, do NOT drop or overwrite alias
        let dup = normalize_canonical_param_aliases(
            &target_ch_schema,
            &json!({ "targetChapter": 3, "chapterNumber": 5 }),
        );
        assert_eq!(dup, json!({ "targetChapter": 3, "chapterNumber": 5 }));

        // 7) No matching property in schema: untouched
        let empty_schema = json!({ "type": "object", "properties": {} });
        assert_eq!(
            normalize_canonical_param_aliases(&empty_schema, &json!({ "chapterNumber": 1 })),
            json!({ "chapterNumber": 1 })
        );

        // 8) Issue #114: volumeNumber <-> volume and reason <-> note/notes
        let vol_schema = json!({
            "type": "object",
            "properties": { "volume": { "type": "integer" } }
        });
        assert_eq!(
            normalize_canonical_param_aliases(&vol_schema, &json!({ "volumeNumber": 3 })),
            json!({ "volume": 3 })
        );
        let vol_num_schema = json!({
            "type": "object",
            "properties": { "volumeNumber": { "type": "integer" } }
        });
        assert_eq!(
            normalize_canonical_param_aliases(&vol_num_schema, &json!({ "volume": 2 })),
            json!({ "volumeNumber": 2 })
        );
        let reason_schema = json!({
            "type": "object",
            "properties": { "reason": { "type": "string" } }
        });
        assert_eq!(
            normalize_canonical_param_aliases(&reason_schema, &json!({ "note": "人工补录" })),
            json!({ "reason": "人工补录" })
        );
        let note_schema = json!({
            "type": "object",
            "properties": { "note": { "type": "string" } }
        });
        assert_eq!(
            normalize_canonical_param_aliases(&note_schema, &json!({ "reason": "人工修订" })),
            json!({ "note": "人工修订" })
        );
    }
}
