// Copyright (c) 2026 Niko Buddy Contributors. MIT License.
// SPDX-License-Identifier: MIT

//! MCP 工具通用参数校验辅助函数（从 `tools/shared.rs` 拆出以遵守单文件体积上限）。

use serde_json::{json, Map, Value};

use crate::mcp_server::registry::ToolError;

/// #160.1: 向受租约保护的写工具 JSON Schema 注入可选的 `leaseHolder` 与 `leaseEtag` 字段。
pub(super) fn with_lease_schema_properties(mut schema: Value) -> Value {
    if let Some(props) = schema.get_mut("properties").and_then(Value::as_object_mut) {
        props.entry("leaseHolder".to_string()).or_insert_with(|| {
            json!({
                "type": "string",
                "minLength": 1,
                "maxLength": 128,
                "description": "Optional resource lease holder ID for multi-agent write lock verification"
            })
        });
        props.entry("leaseEtag".to_string()).or_insert_with(|| {
            json!({
                "type": "string",
                "minLength": 1,
                "maxLength": 128,
                "description": "Optional resource lease ETag returned by ops.lease (acquire)"
            })
        });
    }
    schema
}

/// #160.1: 将已校验的 `leaseHolder`/`leaseEtag` 转发至手工组装的 bridge `params` 对象。
pub(super) fn forward_lease_fields(src: &Value, dst: &mut Value) {
    for field in ["leaseHolder", "leaseEtag"] {
        if let Some(v) = src.get(field).filter(|v| !v.is_null()) {
            dst[field] = v.clone();
        }
    }
}

/// #160.1: 严格校验对象参数并放行可选 `leaseHolder`/`leaseEtag` 租约字段（供所有受租约保护的 MCP 写工具复用）。
pub(super) fn normalize_strict_lease_object_args(
    args: &Value,
    tool: &str,
    allowed_fields: &[&str],
    required_fields: &[&str],
) -> Result<Map<String, Value>, ToolError> {
    let mut allowed: Vec<&str> = Vec::with_capacity(allowed_fields.len() + 2);
    allowed.extend_from_slice(allowed_fields);
    if !allowed.contains(&"leaseHolder") {
        allowed.push("leaseHolder");
    }
    if !allowed.contains(&"leaseEtag") {
        allowed.push("leaseEtag");
    }
    let mut normalized =
        super::shared::normalize_strict_object_args(args, tool, &allowed, required_fields)?;
    for field in ["leaseHolder", "leaseEtag"] {
        if let Some(v) = normalized.get(field) {
            let raw = v.as_str().ok_or_else(|| {
                ToolError::invalid_params(format!("{tool}: `{field}` 必须是字符串"))
            })?;
            let trimmed = raw.trim();
            if trimmed.is_empty()
                || trimmed.chars().count() > 128
                || trimmed.chars().any(char::is_control)
            {
                return Err(ToolError::invalid_params(format!(
                    "{tool}: `{field}` 必须是 1..=128 字符的非空单行字符串，且不得包含控制字符"
                )));
            }
            normalized.insert(field.to_string(), Value::String(trimmed.to_string()));
        }
    }
    Ok(normalized)
}

/// 取必填非空字符串（裁剪空白、禁空字节、限制最大字符数）。
pub(super) fn require_non_empty_string_max(
    args: &Value,
    tool: &str,
    field: &str,
    max_chars: usize,
) -> Result<String, ToolError> {
    let raw = args
        .get(field)
        .and_then(Value::as_str)
        .ok_or_else(|| ToolError::invalid_params(format!("{tool}: `{field}` 必须是非空字符串")))?;
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.contains('\0') || trimmed.chars().count() > max_chars {
        return Err(ToolError::invalid_params(format!(
            "{tool}: `{field}` 长度须在 1..={max_chars} 字符内且不含空字节"
        )));
    }
    Ok(trimmed.to_string())
}

/// 取可选字符串（允许 null/缺省；提供时禁空字节、限制最大字符数）。
pub(super) fn optional_string_max(
    args: &Value,
    tool: &str,
    field: &str,
    max_chars: usize,
) -> Result<Option<String>, ToolError> {
    match args.get(field) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(raw)) => {
            if raw.contains('\0') || raw.chars().count() > max_chars {
                return Err(ToolError::invalid_params(format!(
                    "{tool}: `{field}` 长度不得超过 {max_chars} 字符且不含空字节"
                )));
            }
            Ok(Some(raw.trim().to_string()))
        }
        Some(other) => Err(ToolError::invalid_params(format!(
            "{tool}: `{field}` 必须是字符串，收到 {other}"
        ))),
    }
}

/// 取可选字符串数组（限制项数与单项非空字符上限）。
pub(super) fn optional_string_array(
    args: &Value,
    tool: &str,
    field: &str,
    max_items: usize,
    max_chars: usize,
) -> Result<Option<Vec<String>>, ToolError> {
    match args.get(field) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::Array(arr)) => {
            if arr.len() > max_items {
                return Err(ToolError::invalid_params(format!(
                    "{tool}: `{field}` 最多允许 {max_items} 项"
                )));
            }
            let mut out = Vec::with_capacity(arr.len());
            for (idx, item) in arr.iter().enumerate() {
                let raw = item.as_str().ok_or_else(|| {
                    ToolError::invalid_params(format!("{tool}: `{field}[{idx}]` 必须是字符串"))
                })?;
                let trimmed = raw.trim();
                if trimmed.is_empty()
                    || trimmed.contains('\0')
                    || trimmed.chars().count() > max_chars
                {
                    return Err(ToolError::invalid_params(format!(
                        "{tool}: `{field}[{idx}]` 长度须在 1..={max_chars} 字符内且不含空字节"
                    )));
                }
                out.push(trimmed.to_string());
            }
            Ok(Some(out))
        }
        Some(other) => Err(ToolError::invalid_params(format!(
            "{tool}: `{field}` 必须是字符串数组，收到 {other}"
        ))),
    }
}

/// 取可选枚举字符串参数。
pub(super) fn optional_enum(
    args: &Value,
    tool: &str,
    field: &str,
    allowed: &[&str],
) -> Result<Option<String>, ToolError> {
    match args.get(field) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(raw)) => {
            let trimmed = raw.trim();
            if allowed.contains(&trimmed) {
                Ok(Some(trimmed.to_string()))
            } else {
                Err(ToolError::invalid_params(format!(
                    "{tool}: `{field}` 仅接受 [{}]，收到 `{trimmed}`",
                    allowed.join(", ")
                )))
            }
        }
        Some(other) => Err(ToolError::invalid_params(format!(
            "{tool}: `{field}` 必须是字符串，收到 {other}"
        ))),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn param_validators_enforce_bounds_nul_control_and_enum() {
        let ok = json!({
            "name": "  林舟 ",
            "note": "hello",
            "tags": ["a", "b"],
            "mode": "strict",
            "leaseHolder": "agent-1",
            "leaseEtag": "etag-9"
        });
        assert_eq!(
            require_non_empty_string_max(&ok, "t", "name", 10).unwrap(),
            "林舟"
        );
        assert!(require_non_empty_string_max(&json!({"name": "   "}), "t", "name", 10).is_err());
        assert!(require_non_empty_string_max(&json!({"name": "a\0b"}), "t", "name", 10).is_err());
        assert!(require_non_empty_string_max(&json!({"name": "12345"}), "t", "name", 3).is_err());

        assert_eq!(optional_string_max(&ok, "t", "missing", 10).unwrap(), None);
        assert_eq!(
            optional_string_max(&ok, "t", "note", 10)
                .unwrap()
                .as_deref(),
            Some("hello")
        );
        assert!(optional_string_max(&json!({"note": 42}), "t", "note", 10).is_err());

        assert_eq!(
            optional_string_array(&ok, "t", "tags", 5, 10).unwrap(),
            Some(vec!["a".to_string(), "b".to_string()])
        );
        assert!(optional_string_array(&ok, "t", "tags", 1, 10).is_err());
        assert!(optional_string_array(&json!({"tags": [""]}), "t", "tags", 5, 10).is_err());

        assert_eq!(
            optional_enum(&ok, "t", "mode", &["strict", "loose"])
                .unwrap()
                .as_deref(),
            Some("strict")
        );
        assert!(optional_enum(&ok, "t", "mode", &["loose"]).is_err());
    }

    #[test]
    fn lease_schema_and_strict_validator_handle_valid_and_invalid_fields() {
        let schema = with_lease_schema_properties(json!({
            "type": "object",
            "properties": { "action": { "type": "string" } }
        }));
        assert!(schema["properties"]["leaseHolder"].is_object());
        assert!(schema["properties"]["leaseEtag"].is_object());

        let args = json!({
            "action": "commit",
            "leaseHolder": " writer-sub ",
            "leaseEtag": "v1"
        });
        let norm = normalize_strict_lease_object_args(&args, "t", &["action"], &["action"])
            .expect("valid lease args");
        assert_eq!(norm["leaseHolder"], "writer-sub");
        assert_eq!(norm["leaseEtag"], "v1");

        let mut dst = json!({"action": "commit"});
        forward_lease_fields(&Value::Object(norm), &mut dst);
        assert_eq!(dst["leaseHolder"], "writer-sub");
        assert_eq!(dst["leaseEtag"], "v1");

        assert!(normalize_strict_lease_object_args(
            &json!({"action": "commit", "extra": 1}),
            "t",
            &["action"],
            &["action"]
        )
        .is_err());
        assert!(normalize_strict_lease_object_args(
            &json!({"action": "commit", "leaseHolder": "bad\nline"}),
            "t",
            &["action"],
            &["action"]
        )
        .is_err());
        assert!(normalize_strict_lease_object_args(
            &json!({"action": "commit", "leaseEtag": "   "}),
            "t",
            &["action"],
            &["action"]
        )
        .is_err());
    }
}
