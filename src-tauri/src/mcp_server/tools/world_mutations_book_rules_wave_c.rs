// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

//! `world_mutations_book_rules_wave_c` — `rules.upsert_book_rules` Wave C 扩展字段解析与 Schema。

use std::collections::HashMap;

use serde_json::{json, Map, Value};

use crate::mcp_server::registry::ToolError;

use super::shared::*;

const SPOILER_GUARDS_MAX_TOTAL: usize = 2000;
const SPOILER_GUARDS_MAX_PER_VOLUME: usize = 200;

fn parse_spoiler_guards(raw: &Value, tool: &str) -> Result<Value, ToolError> {
    let arr = raw
        .as_array()
        .ok_or_else(|| ToolError::invalid_params(format!("{tool}: `spoilerGuards` 必须是数组")))?;
    if arr.len() > SPOILER_GUARDS_MAX_TOTAL {
        return Err(ToolError::invalid_params(format!(
            "{tool}: `spoilerGuards` 最多 {SPOILER_GUARDS_MAX_TOTAL} 项"
        )));
    }
    let mut out = Vec::with_capacity(arr.len());
    let mut per_volume_counts: HashMap<u64, usize> = HashMap::new();
    for (idx, item) in arr.iter().enumerate() {
        let sub = normalize_strict_object_args(
            item,
            tool,
            &[
                "term",
                "unlockChapter",
                "severity",
                "reason",
                "requireAt",
                "aliases",
                "excludePattern",
                "volume",
            ],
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
        if let Some(require_at) = optional_int_in_range(&sub_val, tool, "requireAt", 1, 100_000)? {
            entry.insert("requireAt".to_string(), json!(require_at));
        }
        if let Some(raw_aliases) = sub.get("aliases") {
            let aliases_arr = raw_aliases.as_array().ok_or_else(|| {
                ToolError::invalid_params(format!(
                    "{tool}: `spoilerGuards[{idx}].aliases` 必须是非空字符串数组"
                ))
            })?;
            if aliases_arr.is_empty() || aliases_arr.len() > 64 {
                return Err(ToolError::invalid_params(format!(
                    "{tool}: `spoilerGuards[{idx}].aliases` 长度须在 1..=64 之间"
                )));
            }
            let mut aliases = Vec::with_capacity(aliases_arr.len());
            for (a_idx, alias_val) in aliases_arr.iter().enumerate() {
                let alias_str = alias_val.as_str().ok_or_else(|| {
                    ToolError::invalid_params(format!(
                        "{tool}: `spoilerGuards[{idx}].aliases[{a_idx}]` 必须是字符串"
                    ))
                })?;
                validate_single_line_str(
                    alias_str,
                    tool,
                    &format!("spoilerGuards[{idx}].aliases[{a_idx}]"),
                    1,
                    200,
                )?;
                aliases.push(alias_str.trim().to_string());
            }
            entry.insert("aliases".to_string(), json!(aliases));
        }
        if let Some(raw_exclude) = sub.get("excludePattern") {
            let exclude = raw_exclude.as_str().ok_or_else(|| {
                ToolError::invalid_params(format!(
                    "{tool}: `spoilerGuards[{idx}].excludePattern` 必须是非空字符串"
                ))
            })?;
            validate_single_line_str(
                exclude,
                tool,
                &format!("spoilerGuards[{idx}].excludePattern"),
                1,
                400,
            )?;
            entry.insert("excludePattern".to_string(), json!(exclude.trim()));
        }
        if let Some(volume) = optional_int_in_range(&sub_val, tool, "volume", 1, 100_000)? {
            let count = per_volume_counts.entry(volume).or_insert(0);
            *count += 1;
            if *count > SPOILER_GUARDS_MAX_PER_VOLUME {
                return Err(ToolError::invalid_params(format!(
                    "{tool}: `spoilerGuards` 第 {volume} 卷最多 {SPOILER_GUARDS_MAX_PER_VOLUME} 项"
                )));
            }
            entry.insert("volume".to_string(), json!(volume));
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
                "maxItems": SPOILER_GUARDS_MAX_TOTAL,
                "items": {
                    "type": "object",
                    "properties": {
                        "term": { "type": "string", "minLength": 1, "maxLength": 200 },
                        "unlockChapter": { "type": "integer", "minimum": 1, "maximum": 100000 },
                        "severity": { "type": "string", "enum": ["error", "warn"] },
                        "reason": { "type": "string", "maxLength": 400 },
                        "requireAt": { "type": "integer", "minimum": 1, "maximum": 100000 },
                        "aliases": {
                            "type": "array",
                            "minItems": 1,
                            "maxItems": 64,
                            "items": { "type": "string", "minLength": 1, "maxLength": 200 }
                        },
                        "excludePattern": { "type": "string", "minLength": 1, "maxLength": 400 },
                        "volume": { "type": "integer", "minimum": 1, "maximum": 100000 }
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
        assert_eq!(
            schema["properties"]["spoilerGuards"]["maxItems"],
            json!(2000)
        );
        let guard_props = &schema["properties"]["spoilerGuards"]["items"]["properties"];
        for field in ["requireAt", "aliases", "excludePattern", "volume"] {
            assert!(
                guard_props.get(field).is_some(),
                "missing spoilerGuards.{field}"
            );
        }
    }

    #[test]
    fn parse_wave_c_book_rules_args_accepts_valid_and_rejects_invalid() {
        let valid = json!({
            "purgeTerms": ["旧设定"],
            "spoilerGuards": [{
                "term": "幕后黑手",
                "unlockChapter": 12,
                "severity": "error",
                "reason": "伏笔",
                "requireAt": 25,
                "aliases": ["暗影阁主", "黑衣人"],
                "excludePattern": "回忆中提及|传说里的",
                "volume": 2
            }],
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
        assert_eq!(params["spoilerGuards"][0]["requireAt"], json!(25));
        assert_eq!(
            params["spoilerGuards"][0]["aliases"],
            json!(["暗影阁主", "黑衣人"])
        );
        assert_eq!(
            params["spoilerGuards"][0]["excludePattern"],
            json!("回忆中提及|传说里的")
        );
        assert_eq!(params["spoilerGuards"][0]["volume"], json!(2));
        assert_eq!(params["forbidAsciiAndDigitsUntilChapter"], json!(3));

        for bad in [
            json!({ "spoilerGuards": [{ "term": "x", "unlockChapter": 0 }] }),
            json!({ "spoilerGuards": [{ "term": "x", "unlockChapter": 5, "severity": "bad" }] }),
            json!({ "spoilerGuards": [{ "term": "x", "unlockChapter": 5, "requireAt": 0 }] }),
            json!({ "spoilerGuards": [{ "term": "x", "unlockChapter": 5, "requireAt": "10" }] }),
            json!({ "spoilerGuards": [{ "term": "x", "unlockChapter": 5, "aliases": [] }] }),
            json!({ "spoilerGuards": [{ "term": "x", "unlockChapter": 5, "aliases": [""] }] }),
            json!({ "spoilerGuards": [{ "term": "x", "unlockChapter": 5, "aliases": [123] }] }),
            json!({ "spoilerGuards": [{ "term": "x", "unlockChapter": 5, "aliases": "bad" }] }),
            json!({ "spoilerGuards": [{ "term": "x", "unlockChapter": 5, "excludePattern": "" }] }),
            json!({ "spoilerGuards": [{ "term": "x", "unlockChapter": 5, "excludePattern": 42 }] }),
            json!({ "spoilerGuards": [{ "term": "x", "unlockChapter": 5, "volume": 0 }] }),
            json!({ "spoilerGuards": [{ "term": "x", "unlockChapter": 5, "volume": "1" }] }),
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

    #[test]
    fn spoiler_guards_supports_volume_sharding_above_200_and_enforces_2000_cap() {
        // 1) >200 条跨卷放行（300 条分布于 2 卷，每卷 150 条）
        let multi_vol: Vec<Value> = (0..300)
            .map(|i| {
                json!({
                    "term": format!("伏笔词-{i}"),
                    "unlockChapter": (i % 100) + 1,
                    "volume": if i < 150 { 1 } else { 2 }
                })
            })
            .collect();
        let mut params = Map::new();
        parse_wave_c_book_rules_args(
            &json!({ "spoilerGuards": multi_vol }),
            "rules.upsert_book_rules",
            &mut params,
        )
        .expect("300 guards across 2 volumes must pass");
        assert_eq!(params["spoilerGuards"].as_array().unwrap().len(), 300);

        // 2) 未指定 volume 时也允许 >200 条（上限 2000）
        let unscoped: Vec<Value> = (0..250)
            .map(|i| json!({ "term": format!("全局词-{i}"), "unlockChapter": 50 }))
            .collect();
        let mut unscoped_params = Map::new();
        parse_wave_c_book_rules_args(
            &json!({ "spoilerGuards": unscoped }),
            "rules.upsert_book_rules",
            &mut unscoped_params,
        )
        .expect("250 unscoped guards must pass");
        assert_eq!(
            unscoped_params["spoilerGuards"].as_array().unwrap().len(),
            250
        );

        // 3) 单卷 >200 条拒绝
        let single_vol_overflow: Vec<Value> = (0..201)
            .map(|i| json!({ "term": format!("单卷词-{i}"), "unlockChapter": 10, "volume": 1 }))
            .collect();
        let mut ov_params = Map::new();
        assert!(parse_wave_c_book_rules_args(
            &json!({ "spoilerGuards": single_vol_overflow }),
            "rules.upsert_book_rules",
            &mut ov_params,
        )
        .is_err());

        // 4) 总计 >2000 条拒绝（即使按卷分散每卷 <= 200）
        let total_overflow: Vec<Value> = (0..2001)
            .map(|i| {
                json!({
                    "term": format!("超限词-{i}"),
                    "unlockChapter": 10,
                    "volume": (i / 200) + 1
                })
            })
            .collect();
        let mut tot_params = Map::new();
        assert!(parse_wave_c_book_rules_args(
            &json!({ "spoilerGuards": total_overflow }),
            "rules.upsert_book_rules",
            &mut tot_params,
        )
        .is_err());
    }
}
