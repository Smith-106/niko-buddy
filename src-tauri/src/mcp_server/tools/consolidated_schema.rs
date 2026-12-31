// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

//! Phase 3/4 分域合并工具的 JSON Schema 属性合并逻辑。
//!
//! 职责：
//! - 将同一域下不同子动作的同名属性合并为不误杀合法入参的外层超集 Schema；
//! - 当 `items` / `properties` / `required` / `additionalProperties` / `oneOf` / `anyOf` / `enum` / `pattern`
//!   存在差异时，递归合并可并字段并同时保留去重后的 `anyOf` 变体分支，避免外部客户端丢失精确字段约束；
//! - 精确校验随后仍由 `ConsolidatedTool::call` 按目标子动作 Schema 严格执行。

use serde_json::{json, Map, Value};

fn collect_schema_types(schema: &Value) -> Option<Vec<String>> {
    match schema.get("type") {
        Some(Value::String(s)) => Some(vec![s.clone()]),
        Some(Value::Array(arr)) => {
            let list: Vec<String> = arr
                .iter()
                .filter_map(Value::as_str)
                .map(str::to_string)
                .collect();
            (!list.is_empty()).then_some(list)
        }
        _ => None,
    }
}

fn merge_number_bound(a: Option<&Value>, b: Option<&Value>, take_min: bool) -> Option<Value> {
    let (Some(va), Some(vb)) = (a, b) else {
        return None;
    };
    let (Some(fa), Some(fb)) = (va.as_f64(), vb.as_f64()) else {
        return None;
    };
    if take_min {
        Some(if fa <= fb { va.clone() } else { vb.clone() })
    } else {
        Some(if fa >= fb { va.clone() } else { vb.clone() })
    }
}

fn merge_unique_array(a: &[Value], b: &[Value]) -> Vec<Value> {
    let mut combined = a.to_vec();
    for item in b {
        if !combined.contains(item) {
            combined.push(item.clone());
        }
    }
    combined
}

fn merge_properties_map(a: &Map<String, Value>, b: &Map<String, Value>) -> Value {
    let mut merged = Map::new();
    for (k, va) in a {
        match b.get(k) {
            Some(vb) => {
                merged.insert(k.clone(), merge_property_schema(va, vb));
            }
            None => {
                merged.insert(k.clone(), va.clone());
            }
        }
    }
    for (k, vb) in b {
        if !merged.contains_key(k) {
            merged.insert(k.clone(), vb.clone());
        }
    }
    Value::Object(merged)
}

fn merge_required_arrays(a: &[Value], b: &[Value]) -> Option<Value> {
    let intersection: Vec<Value> = a.iter().filter(|item| b.contains(item)).cloned().collect();
    (!intersection.is_empty()).then_some(Value::Array(intersection))
}

fn merge_additional_properties(a: Option<&Value>, b: Option<&Value>) -> Option<Value> {
    match (a, b) {
        (Some(va), Some(vb)) if va == vb => Some(va.clone()),
        (Some(Value::Bool(false)), Some(_)) | (Some(_), Some(Value::Bool(false))) => {
            Some(json!(true))
        }
        (Some(Value::Bool(true)), _) | (_, Some(Value::Bool(true))) => Some(json!(true)),
        (Some(va), Some(vb)) if va.is_object() && vb.is_object() => {
            Some(merge_property_schema(va, vb))
        }
        _ => None,
    }
}

fn strip_descriptions(value: &Value) -> Value {
    match value {
        Value::Object(map) => {
            let mut out = Map::new();
            for (k, v) in map {
                if k == "description" {
                    continue;
                }
                out.insert(k.clone(), strip_descriptions(v));
            }
            Value::Object(out)
        }
        Value::Array(arr) => Value::Array(arr.iter().map(strip_descriptions).collect()),
        _ => value.clone(),
    }
}

fn push_variant_branches(schema: &Value, out: &mut Vec<Value>) {
    if let Some(Value::Array(existing)) = schema.get("anyOf") {
        for branch in existing {
            let compact = strip_descriptions(branch);
            if !out.contains(&compact) {
                out.push(compact);
            }
        }
        return;
    }
    let compact = strip_descriptions(schema);
    if !out.contains(&compact) {
        out.push(compact);
    }
}

fn has_structural_conflict(a: &Value, b: &Value) -> bool {
    const STRUCTURAL_KEYS: &[&str] = &[
        "pattern",
        "items",
        "properties",
        "required",
        "additionalProperties",
        "oneOf",
        "anyOf",
        "enum",
    ];
    STRUCTURAL_KEYS
        .iter()
        .any(|key| a.get(*key).map(strip_descriptions) != b.get(*key).map(strip_descriptions))
}

fn merge_description(a: &Value, b: &Value) -> Option<String> {
    let da = a
        .get("description")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let db = b
        .get("description")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty());
    match (da, db) {
        (Some(x), Some(y)) if x == y || x.contains(y) => Some(x.to_string()),
        (Some(x), Some(y)) if y.contains(x) => Some(y.to_string()),
        (Some(x), Some(y)) if x.len() + y.len() + 3 <= 240 => Some(format!("{x} / {y}")),
        (Some(x), _) => Some(x.to_string()),
        (None, Some(y)) => Some(y.to_string()),
        (None, None) => None,
    }
}

/// 将两个子动作同名属性的 JSON Schema 合并为宽松超集，同时保留冲突子约束（`anyOf`）。
pub(super) fn merge_property_schema(a: &Value, b: &Value) -> Value {
    if a == b {
        return a.clone();
    }
    let mut out = Map::new();

    if let (Some(ta), Some(tb)) = (collect_schema_types(a), collect_schema_types(b)) {
        let mut combined = ta;
        for t in tb {
            if !combined.contains(&t) {
                combined.push(t);
            }
        }
        if combined.len() == 1 {
            out.insert("type".to_string(), Value::String(combined.remove(0)));
        } else {
            out.insert(
                "type".to_string(),
                Value::Array(combined.into_iter().map(Value::String).collect()),
            );
        }
    }

    for (key, take_min) in [
        ("minimum", true),
        ("maximum", false),
        ("minLength", true),
        ("maxLength", false),
        ("minItems", true),
        ("maxItems", false),
    ] {
        if let Some(v) = merge_number_bound(a.get(key), b.get(key), take_min) {
            out.insert(key.to_string(), v);
        }
    }

    if let (Some(Value::Array(ea)), Some(Value::Array(eb))) = (a.get("enum"), b.get("enum")) {
        out.insert("enum".to_string(), Value::Array(merge_unique_array(ea, eb)));
    }

    if let (Some(va), Some(vb)) = (a.get("pattern"), b.get("pattern")) {
        if va == vb {
            out.insert("pattern".to_string(), va.clone());
        }
    }

    if let (Some(ia), Some(ib)) = (a.get("items"), b.get("items")) {
        out.insert("items".to_string(), merge_property_schema(ia, ib));
    }

    if let (Some(Value::Object(pa)), Some(Value::Object(pb))) =
        (a.get("properties"), b.get("properties"))
    {
        out.insert("properties".to_string(), merge_properties_map(pa, pb));
    }

    if let (Some(Value::Array(ra)), Some(Value::Array(rb))) = (a.get("required"), b.get("required"))
    {
        if let Some(req) = merge_required_arrays(ra, rb) {
            out.insert("required".to_string(), req);
        }
    }

    if let Some(ap) =
        merge_additional_properties(a.get("additionalProperties"), b.get("additionalProperties"))
    {
        out.insert("additionalProperties".to_string(), ap);
    }

    if let (Some(Value::Array(oa)), Some(Value::Array(ob))) = (a.get("oneOf"), b.get("oneOf")) {
        out.insert(
            "oneOf".to_string(),
            Value::Array(merge_unique_array(oa, ob)),
        );
    }

    if has_structural_conflict(a, b) {
        let mut variants = Vec::new();
        push_variant_branches(a, &mut variants);
        push_variant_branches(b, &mut variants);
        if variants.len() >= 2 {
            out.insert("anyOf".to_string(), Value::Array(variants));
        }
    }

    if let Some(desc) = merge_description(a, b) {
        out.insert("description".to_string(), Value::String(desc));
    }

    Value::Object(out)
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::merge_property_schema;
    use crate::mcp_server::tools::schema_validation::validate_arguments_against_schema;

    #[test]
    fn merge_property_schema_preserves_conflicting_items_properties_required_and_anyof() {
        let a = json!({
            "type": "array",
            "items": {
                "type": "object",
                "properties": {
                    "title": { "type": "string" },
                    "scope": { "type": "string", "enum": ["main", "sub"] }
                },
                "required": ["title"],
                "additionalProperties": false
            }
        });
        let b = json!({
            "type": "array",
            "items": {
                "type": "object",
                "properties": {
                    "name": { "type": "string" },
                    "scope": { "type": "string", "enum": ["volume"] }
                },
                "required": ["name"],
                "additionalProperties": false
            }
        });

        let merged = merge_property_schema(&a, &b);
        assert_eq!(merged["type"], json!("array"));
        assert!(merged["items"]["properties"].get("title").is_some());
        assert!(merged["items"]["properties"].get("name").is_some());
        assert_eq!(
            merged["items"]["properties"]["scope"]["enum"],
            json!(["main", "sub", "volume"])
        );
        // 冲突分支保留在 anyOf 中，不静默丢弃
        let any_of = merged["anyOf"].as_array().expect("anyOf variants");
        assert_eq!(any_of.len(), 2);

        // 外层合并 Schema 必须同时放行两个子动作的合法载荷
        let outer = json!({
            "type": "object",
            "properties": { "records": merged },
            "additionalProperties": false
        });
        assert!(validate_arguments_against_schema(
            "test",
            &outer,
            &json!({ "records": [{ "title": "主线", "scope": "main" }] })
        )
        .is_ok());
        assert!(validate_arguments_against_schema(
            "test",
            &outer,
            &json!({ "records": [{ "name": "角色", "scope": "volume" }] })
        )
        .is_ok());
    }

    #[test]
    fn merge_property_schema_flattens_three_way_anyof_and_merges_oneof_and_enum() {
        let a = json!({ "type": "string", "enum": ["alpha", "beta"] });
        let b = json!({ "type": "string", "enum": ["gamma"] });
        let c = json!({
            "oneOf": [
                { "type": "string", "minLength": 1 },
                { "type": "integer", "minimum": 1 }
            ]
        });

        let ab = merge_property_schema(&a, &b);
        assert_eq!(ab["enum"], json!(["alpha", "beta", "gamma"]));
        assert_eq!(ab["anyOf"].as_array().unwrap().len(), 2);

        let abc = merge_property_schema(&ab, &c);
        let variants = abc["anyOf"].as_array().expect("flattened anyOf");
        assert_eq!(variants.len(), 3, "三路合并应扁平化 anyOf 而非嵌套");
        assert!(variants.iter().any(|v| v.get("oneOf").is_some()));
    }

    #[test]
    fn merge_property_schema_preserves_oneof_union_when_both_define_oneof() {
        let a = json!({
            "oneOf": [
                { "type": "string" },
                { "type": "integer" }
            ]
        });
        let b = json!({
            "oneOf": [
                { "type": "integer" },
                { "type": "boolean" }
            ]
        });
        let merged = merge_property_schema(&a, &b);
        assert_eq!(merged["oneOf"].as_array().unwrap().len(), 3);
        assert_eq!(merged["anyOf"].as_array().unwrap().len(), 2);
    }
}
