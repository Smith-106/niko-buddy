// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

//! `world_mutations_book_rules_wave_c` — `rules.upsert_book_rules` Wave C 扩展字段解析与 Schema。

use serde_json::{json, Map, Value};

use crate::mcp_server::registry::ToolError;

use super::shared::*;

fn parse_spoiler_guards(raw: &Value, tool: &str) -> Result<Value, ToolError> {
    let arr = raw
        .as_array()
        .ok_or_else(|| ToolError::invalid_params(format!("{tool}: `spoilerGuards` 必须是数组")))?;
    if arr.len() > 200 {
        return Err(ToolError::invalid_params(format!(
            "{tool}: `spoilerGuards` 最多 200 项"
        )));
    }
    let mut out = Vec::with_capacity(arr.len());
    for (idx, item) in arr.iter().enumerate() {
        let sub = normalize_strict_object_args(
            item,
            tool,
            &["term", "unlockChapter", "severity", "reason"],
            &["term", "unlockChapter"],
        )?;
        let term_raw = sub.get("term").and_then(Value::as_str).ok_or_else(|| {
            ToolError::invalid_params(format!("{tool}: `spoilerGuards[{idx}].term` 必须是字符串"))
        })?;
        validate_single_line_str(
            term_raw,
            tool,
            &format!("spoilerGuards[{idx}].term"),
            1,
            200,
        )?;
        let sub_val = Value::Object(sub.clone());
        let unlock = optional_int_in_range(&sub_val, tool, "unlockChapter", 1, 100_000)?
            .ok_or_else(|| {
                ToolError::invalid_params(format!(
                    "{tool}: `spoilerGuards[{idx}].unlockChapter` 必须是 >= 1 的整数"
                ))
            })?;
        let mut entry = Map::new();
        entry.insert("term".to_string(), json!(term_raw.trim()));
        entry.insert("unlockChapter".to_string(), json!(unlock));
        if let Some(sev) = optional_enum_str(&sub_val, tool, "severity", &["error", "warn"])? {
            entry.insert("severity".to_string(), json!(sev));
        }
        if let Some(raw_reason) = sub.get("reason") {
            let reason = raw_reason.as_str().ok_or_else(|| {
                ToolError::invalid_params(format!(
                    "{tool}: `spoilerGuards[{idx}].reason` 必须是字符串"
                ))
            })?;
            validate_single_line_str(
                reason,
                tool,
                &format!("spoilerGuards[{idx}].reason"),
                0,
                400,
            )?;
            if !reason.trim().is_empty() {
                entry.insert("reason".to_string(), json!(reason.trim()));
            }
        }
        out.push(Value::Object(entry));
    }
    Ok(Value::Array(out))
}

fn parse_rhythm_policy(raw: &Value, tool: &str) -> Result<Value, ToolError> {
    let sub = normalize_strict_object_args(
        raw,
        tool,
        &[
            "enabled",
            "minParaSdError",
            "minParaSdWarn",
            "minParaAvgChars",
            "maxNonDialogueParaChars",
            "maxConsecutiveShortParas",
            "shortParaThresholdChars",
            "maxOpeningRepeatCount",
        ],
        &[],
    )?;
    let sub_val = Value::Object(sub.clone());
    let mut out = Map::new();
    if let Some(val) = sub.get("enabled") {
        let b = val.as_bool().ok_or_else(|| {
            ToolError::invalid_params(format!(
                "{tool}: `paragraphRhythmPolicy.enabled` 必须是布尔值"
            ))
        })?;
        out.insert("enabled".to_string(), json!(b));
    }
    for (key, max) in [
        ("minParaSdError", 500.0),
        ("minParaSdWarn", 500.0),
        ("minParaAvgChars", 1000.0),
    ] {
        if let Some(val) = sub.get(key) {
            let min = if key == "minParaAvgChars" { 1.0 } else { 0.0 };
            let Some(num) = val
                .as_f64()
                .filter(|v| v.is_finite() && *v >= min && *v <= max)
            else {
                return Err(ToolError::invalid_params(format!(
                    "{tool}: `paragraphRhythmPolicy.{key}` 必须是 {min}..{max} 之间的有限数字"
                )));
            };
            out.insert(key.to_string(), json!((num * 100.0).round() / 100.0));
        }
    }
    for (key, min, max) in [
        ("maxNonDialogueParaChars", 50, 5000),
        ("maxConsecutiveShortParas", 1, 50),
        ("shortParaThresholdChars", 1, 200),
        ("maxOpeningRepeatCount", 1, 20),
    ] {
        if let Some(v) = optional_int_in_range(&sub_val, tool, key, min, max)? {
            out.insert(key.to_string(), json!(v));
        }
    }
    Ok(Value::Object(out))
}

pub(super) fn parse_wave_c_book_rules_args(
    normalized: &Value,
    tool: &str,
    params: &mut Map<String, Value>,
) -> Result<bool, ToolError> {
    let mut has_any = false;
    if let Some(raw_purge) = normalized.get("purgeTerms") {
        let items = validate_planning_string_array(raw_purge, tool, "purgeTerms", 200, 200, true)?;
        params.insert("purgeTerms".to_string(), json!(items));
        has_any = true;
    }
    if let Some(raw_spoilers) = normalized.get("spoilerGuards") {
        params.insert(
            "spoilerGuards".to_string(),
            parse_spoiler_guards(raw_spoilers, tool)?,
        );
        has_any = true;
    }
    if let Some(v) = optional_int_in_range(
        normalized,
        tool,
        "forbidAsciiAndDigitsUntilChapter",
        1,
        100_000,
    )? {
        params.insert("forbidAsciiAndDigitsUntilChapter".to_string(), json!(v));
        has_any = true;
    }
    for bool_key in ["forbidEmDash", "forbidEllipsis", "requireStyle07Immersion"] {
        if let Some(val) = normalized.get(bool_key) {
            let b = val.as_bool().ok_or_else(|| {
                ToolError::invalid_params(format!("{tool}: `{bool_key}` 必须是布尔值"))
            })?;
            params.insert(bool_key.to_string(), json!(b));
            has_any = true;
        }
    }
    if let Some(raw_policy) = normalized.get("paragraphRhythmPolicy") {
        params.insert(
            "paragraphRhythmPolicy".to_string(),
            parse_rhythm_policy(raw_policy, tool)?,
        );
        has_any = true;
    }
    Ok(has_any)
}

pub(super) fn extend_book_rules_input_schema_properties(schema: &mut Value) {
    if let Some(props) = schema.get_mut("properties").and_then(Value::as_object_mut) {
        props.insert(
            "purgeTerms".to_string(),
            json!({
                "type": "array",
                "maxItems": 200,
                "items": { "type": "string", "minLength": 1, "maxLength": 200 }
            }),
        );
        props.insert(
            "spoilerGuards".to_string(),
            json!({
                "type": "array",
                "maxItems": 200,
                "items": {
                    "type": "object",
                    "properties": {
                        "term": { "type": "string", "minLength": 1, "maxLength": 200 },
                        "unlockChapter": { "type": "integer", "minimum": 1, "maximum": 100000 },
                        "severity": { "type": "string", "enum": ["error", "warn"] },
                        "reason": { "type": "string", "maxLength": 400 }
                    },
                    "required": ["term", "unlockChapter"],
                    "additionalProperties": false
                }
            }),
        );
        props.insert(
            "forbidAsciiAndDigitsUntilChapter".to_string(),
            json!({ "type": "integer", "minimum": 1, "maximum": 100000 }),
        );
        props.insert("forbidEmDash".to_string(), json!({ "type": "boolean" }));
        props.insert("forbidEllipsis".to_string(), json!({ "type": "boolean" }));
        props.insert(
            "requireStyle07Immersion".to_string(),
            json!({ "type": "boolean" }),
        );
        props.insert(
            "paragraphRhythmPolicy".to_string(),
            json!({
                "type": "object",
                "properties": {
                    "enabled": { "type": "boolean" },
                    "minParaSdError": { "type": "number", "minimum": 0, "maximum": 500 },
                    "minParaSdWarn": { "type": "number", "minimum": 0, "maximum": 500 },
                    "minParaAvgChars": { "type": "number", "minimum": 1, "maximum": 1000 },
                    "maxNonDialogueParaChars": { "type": "integer", "minimum": 50, "maximum": 5000 },
                    "maxConsecutiveShortParas": { "type": "integer", "minimum": 1, "maximum": 50 },
                    "shortParaThresholdChars": { "type": "integer", "minimum": 1, "maximum": 200 },
                    "maxOpeningRepeatCount": { "type": "integer", "minimum": 1, "maximum": 20 }
                },
                "additionalProperties": false
            }),
        );
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn wave_c_book_rules_schema_has_no_property_names() {
        let mut schema = json!({ "type": "object", "properties": {} });
        extend_book_rules_input_schema_properties(&mut schema);
        let serialized = schema.to_string();
        assert!(!serialized.contains("\"propertyNames\""));
        for key in [
            "purgeTerms",
            "spoilerGuards",
            "forbidAsciiAndDigitsUntilChapter",
            "forbidEmDash",
            "forbidEllipsis",
            "requireStyle07Immersion",
            "paragraphRhythmPolicy",
        ] {
            assert!(schema["properties"].get(key).is_some(), "missing {key}");
        }
    }

    #[test]
    fn parse_wave_c_book_rules_args_accepts_valid_and_rejects_invalid() {
        let valid = json!({
            "purgeTerms": ["旧设定"],
            "spoilerGuards": [{ "term": "幕后黑手", "unlockChapter": 12, "severity": "error", "reason": "伏笔" }],
            "forbidAsciiAndDigitsUntilChapter": 3,
            "forbidEmDash": true,
            "forbidEllipsis": false,
            "requireStyle07Immersion": true,
            "paragraphRhythmPolicy": {
                "enabled": true,
                "minParaSdError": 30.0,
                "minParaSdWarn": 35.0,
                "minParaAvgChars": 45.0,
                "maxNonDialogueParaChars": 350,
                "maxConsecutiveShortParas": 3,
                "shortParaThresholdChars": 20,
                "maxOpeningRepeatCount": 2
            }
        });
        let mut params = Map::new();
        let has_any = parse_wave_c_book_rules_args(&valid, "rules.upsert_book_rules", &mut params)
            .expect("valid wave c book rules args");
        assert!(has_any);
        assert_eq!(params["purgeTerms"], json!(["旧设定"]));
        assert_eq!(params["spoilerGuards"][0]["unlockChapter"], json!(12));
        assert_eq!(params["forbidAsciiAndDigitsUntilChapter"], json!(3));

        for bad in [
            json!({ "spoilerGuards": [{ "term": "x", "unlockChapter": 0 }] }),
            json!({ "spoilerGuards": [{ "term": "x", "unlockChapter": 5, "severity": "bad" }] }),
            json!({ "forbidEmDash": "yes" }),
            json!({ "paragraphRhythmPolicy": { "minParaSdError": -1.0 } }),
            json!({ "paragraphRhythmPolicy": { "unknownKey": 1 } }),
        ] {
            let mut bad_params = Map::new();
            assert!(
                parse_wave_c_book_rules_args(&bad, "rules.upsert_book_rules", &mut bad_params)
                    .is_err(),
                "expected error for {bad}"
            );
        }
    }
}
