// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

//! `world_mutations_book_rules_wave_a` — `rules.upsert_book_rules` Wave A 扩展字段解析与 Schema。

use serde_json::{json, Map, Value};

use crate::mcp_server::registry::ToolError;

use super::shared::*;

fn parse_score_in_range(val: &Value, tool: &str, field: &str) -> Result<f64, ToolError> {
    let Some(num) = val
        .as_f64()
        .filter(|v| v.is_finite() && (0.0..=10.0).contains(v))
    else {
        return Err(ToolError::invalid_params(format!(
            "{tool}: `{field}` 必须是 0..10 之间的有限数字"
        )));
    };
    Ok((num * 100.0).round() / 100.0)
}

fn parse_punctuation_policy(raw: &Value, tool: &str) -> Result<Value, ToolError> {
    let sub = normalize_strict_object_args(
        raw,
        tool,
        &[
            "narrationExclamationMaxPerK",
            "dialogueExclamationMaxPerK",
            "allowNarrationExclamation",
        ],
        &[],
    )?;
    let mut out = Map::new();
    for key in ["narrationExclamationMaxPerK", "dialogueExclamationMaxPerK"] {
        if let Some(val) = sub.get(key) {
            let Some(num) = val
                .as_f64()
                .filter(|v| v.is_finite() && (0.0..=100.0).contains(v))
            else {
                return Err(ToolError::invalid_params(format!(
                    "{tool}: `punctuationPolicy.{key}` 必须是 0..100 之间的有限数字"
                )));
            };
            out.insert(key.to_string(), json!((num * 100.0).round() / 100.0));
        }
    }
    if let Some(val) = sub.get("allowNarrationExclamation") {
        let b = val.as_bool().ok_or_else(|| {
            ToolError::invalid_params(format!(
                "{tool}: `punctuationPolicy.allowNarrationExclamation` 必须是布尔值"
            ))
        })?;
        out.insert("allowNarrationExclamation".to_string(), json!(b));
    }
    Ok(Value::Object(out))
}

pub(super) fn parse_wave_a_book_rules_args(
    normalized: &Value,
    tool: &str,
    params: &mut Map<String, Value>,
) -> Result<bool, ToolError> {
    let mut has_any = false;
    if let Some(v) = optional_int_in_range(normalized, tool, "maxRevisionRounds", 5, 15)? {
        params.insert("maxRevisionRounds".to_string(), json!(v));
        has_any = true;
    }
    if let Some(v) = optional_int_in_range(normalized, tool, "stagnationFuseWindow", 2, 6)? {
        params.insert("stagnationFuseWindow".to_string(), json!(v));
        has_any = true;
    }
    for score_key in ["minOverallScore", "minDimensionScore"] {
        if let Some(val) = normalized.get(score_key) {
            let num = parse_score_in_range(val, tool, score_key)?;
            params.insert(score_key.to_string(), json!(num));
            has_any = true;
        }
    }
    for bool_key in ["requireAllSixDimensions", "blockReadyOnQualityWarning"] {
        if let Some(val) = normalized.get(bool_key) {
            let b = val.as_bool().ok_or_else(|| {
                ToolError::invalid_params(format!("{tool}: `{bool_key}` 必须是布尔值"))
            })?;
            params.insert(bool_key.to_string(), json!(b));
            has_any = true;
        }
    }
    if let Some(raw_pp) = normalized.get("punctuationPolicy") {
        params.insert(
            "punctuationPolicy".to_string(),
            parse_punctuation_policy(raw_pp, tool)?,
        );
        has_any = true;
    }
    Ok(has_any)
}

pub(super) fn extend_book_rules_input_schema_properties(schema: &mut Value) {
    if let Some(props) = schema.get_mut("properties").and_then(Value::as_object_mut) {
        props.insert(
            "maxRevisionRounds".to_string(),
            json!({ "type": "integer", "minimum": 5, "maximum": 15 }),
        );
        props.insert(
            "stagnationFuseWindow".to_string(),
            json!({ "type": "integer", "minimum": 2, "maximum": 6 }),
        );
        props.insert(
            "minOverallScore".to_string(),
            json!({ "type": "number", "minimum": 0, "maximum": 10 }),
        );
        props.insert(
            "minDimensionScore".to_string(),
            json!({ "type": "number", "minimum": 0, "maximum": 10 }),
        );
        props.insert(
            "requireAllSixDimensions".to_string(),
            json!({ "type": "boolean" }),
        );
        props.insert(
            "blockReadyOnQualityWarning".to_string(),
            json!({ "type": "boolean" }),
        );
        props.insert(
            "punctuationPolicy".to_string(),
            json!({
                "type": "object",
                "properties": {
                    "narrationExclamationMaxPerK": { "type": "number", "minimum": 0, "maximum": 100 },
                    "dialogueExclamationMaxPerK": { "type": "number", "minimum": 0, "maximum": 100 },
                    "allowNarrationExclamation": { "type": "boolean" }
                },
                "additionalProperties": false
            }),
        );
    }
}
