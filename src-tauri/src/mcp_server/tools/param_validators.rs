// Copyright (c) 2026 Niko Buddy Contributors. MIT License.
// SPDX-License-Identifier: MIT

//! MCP 工具通用参数校验辅助函数（从 `tools/shared.rs` 拆出以遵守单文件体积上限）。

use serde_json::Value;

use crate::mcp_server::registry::ToolError;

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
