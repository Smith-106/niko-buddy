// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

//! MCP HTTP 请求协商参数解析与 `clientInfo` 清洗——自 `mcp_server/http_guards.rs` 拆分。

use axum::http::HeaderMap;

use super::session;

/// 清洗 `initialize` 的 `params.clientInfo.{name, version}`：剥离控制字符并按字符数截断（UTF-8 安全）。
pub(super) fn sanitize_client_info_field(raw: Option<&str>, max_chars: usize) -> Option<String> {
    let value = raw?;
    let cleaned: String = value
        .chars()
        .filter(|c| !c.is_control())
        .skip_while(|c| c.is_whitespace())
        .take(max_chars)
        .collect();
    let trimmed = cleaned.trim_end();
    if trimmed.is_empty() {
        None
    } else {
        Some(trimmed.to_string())
    }
}

/// 解析并严格校验请求携带的 MCP `ToolProfile`（来自 `?profile=` 查询参数与 `X-Niko-Profile` 头）。
///
/// 全部异常场景均 fail-closed 返回 `Err`（由 `handle_mcp` 映射为 HTTP `400 Bad Request`）：
/// - 空值或未知 profile（如 `?profile`、`?profile=`、`?profile=admin`、`X-Niko-Profile: invalid`）；
/// - 重复 `?profile` 查询参数或重复 `X-Niko-Profile` 请求头；
/// - `X-Niko-Profile` 含非 ASCII/无效编码；
/// - query 与 header 同时存在但值冲突。
pub(super) fn resolve_requested_profile(
    raw_query: Option<&str>,
    headers: &HeaderMap,
) -> Result<Option<session::ToolProfile>, String> {
    let mut query_profile: Option<session::ToolProfile> = None;
    if let Some(query) = raw_query {
        for segment in query.split('&') {
            if segment.is_empty() {
                continue;
            }
            let (key, val_opt) = match segment.split_once('=') {
                Some((k, v)) => (k, Some(v)),
                None => (segment, None),
            };
            if key == "profile" {
                if query_profile.is_some() {
                    return Err("duplicate `profile` query parameter".to_string());
                }
                let raw_val = val_opt.unwrap_or("");
                let parsed = session::ToolProfile::parse(raw_val).ok_or_else(|| {
                    format!(
                        "invalid MCP tool profile in query: `{raw_val}` (expected writer-sub | reviewer | architect | full-legacy)"
                    )
                })?;
                query_profile = Some(parsed);
            }
        }
    }

    let mut header_values = headers.get_all("x-niko-profile").iter();
    let header_profile = match header_values.next() {
        None => None,
        Some(first) => {
            if header_values.next().is_some() {
                return Err("duplicate `X-Niko-Profile` header".to_string());
            }
            let raw_val = match first.to_str() {
                Ok(v) => v,
                Err(_) => return Err("invalid `X-Niko-Profile` header encoding".to_string()),
            };
            let parsed = session::ToolProfile::parse(raw_val).ok_or_else(|| {
                format!(
                    "invalid MCP tool profile in `X-Niko-Profile` header: `{raw_val}` (expected writer-sub | reviewer | architect | full-legacy)"
                )
            })?;
            Some(parsed)
        }
    };

    match (query_profile, header_profile) {
        (Some(q), Some(h)) if q != h => Err(format!(
            "conflicting MCP tool profile: query `{}` vs header `{}`",
            q.as_str(),
            h.as_str()
        )),
        (Some(q), _) => Ok(Some(q)),
        (None, Some(h)) => Ok(Some(h)),
        (None, None) => Ok(None),
    }
}

/// 解析并严格校验可选的 MCP 工具命名风格（`?tool_names=underscore|dot` 与 `X-Niko-Tool-Names` 头）。
///
/// 全部异常场景均 fail-closed 返回 `Err`（映射为 HTTP `400 Bad Request`）：
/// 未知值、重复参数/头、非 UTF-8 头或 query/header 值冲突。
pub(super) fn resolve_requested_tool_naming(
    raw_query: Option<&str>,
    headers: &HeaderMap,
) -> Result<Option<session::ToolNamingStyle>, String> {
    let mut query_style: Option<session::ToolNamingStyle> = None;
    if let Some(query) = raw_query {
        for segment in query.split('&') {
            if segment.is_empty() {
                continue;
            }
            let (key, val_opt) = match segment.split_once('=') {
                Some((k, v)) => (k, Some(v)),
                None => (segment, None),
            };
            if key == "tool_names" {
                if query_style.is_some() {
                    return Err("duplicate `tool_names` query parameter".to_string());
                }
                let raw_val = val_opt.unwrap_or("");
                let parsed = session::ToolNamingStyle::parse(raw_val).ok_or_else(|| {
                    format!(
                        "invalid MCP tool_names in query: `{raw_val}` (expected dot | underscore)"
                    )
                })?;
                query_style = Some(parsed);
            }
        }
    }

    let mut header_values = headers.get_all("x-niko-tool-names").iter();
    let header_style = match header_values.next() {
        None => None,
        Some(first) => {
            if header_values.next().is_some() {
                return Err("duplicate `X-Niko-Tool-Names` header".to_string());
            }
            let raw_val = match first.to_str() {
                Ok(v) => v,
                Err(_) => return Err("invalid `X-Niko-Tool-Names` header encoding".to_string()),
            };
            let parsed = session::ToolNamingStyle::parse(raw_val).ok_or_else(|| {
                format!(
                    "invalid MCP tool naming style in `X-Niko-Tool-Names` header: `{raw_val}` (expected dot | underscore)"
                )
            })?;
            Some(parsed)
        }
    };

    match (query_style, header_style) {
        (Some(q), Some(h)) if q != h => Err(format!(
            "conflicting MCP tool naming style: query `{}` vs header `{}`",
            q.as_str(),
            h.as_str()
        )),
        (Some(q), _) => Ok(Some(q)),
        (None, Some(h)) => Ok(Some(h)),
        (None, None) => Ok(None),
    }
}

/// 根据显式请求覆盖、`initialize` 的 `clientInfo.name` 与 HTTP `User-Agent` 自动判定工具命名风格。
///
/// Antigravity CLI 1.6.0+（`User-Agent: antigravity-client/1.6.1` / `clientInfo.name: antigravity-client`）
/// 会静默丢弃含 `.` 的 MCP 工具名，因此自动协商为 `ToolNamingStyle::Underscore`；
/// 其余客户端默认保持传统 `ToolNamingStyle::Dot` 以 100% 兼容既有调用方。
pub(super) fn detect_tool_naming_style(
    requested: Option<session::ToolNamingStyle>,
    client_name: Option<&str>,
    headers: &HeaderMap,
) -> session::ToolNamingStyle {
    if let Some(explicit) = requested {
        return explicit;
    }
    if let Some(name) = client_name {
        let lower = name.trim().to_ascii_lowercase();
        if lower.starts_with("antigravity") {
            return session::ToolNamingStyle::Underscore;
        }
    }
    if let Some(ua) = headers
        .get(axum::http::header::USER_AGENT)
        .and_then(|v| v.to_str().ok())
    {
        let lower = ua.trim().to_ascii_lowercase();
        if lower.starts_with("antigravity-client/") || lower.starts_with("antigravity/") {
            return session::ToolNamingStyle::Underscore;
        }
    }
    session::ToolNamingStyle::Dot
}

/// 解析并严格校验可选的工具曝光密度模式（`?compact=1|0|true|false`、`?exposure=compact|full`
/// 与 `X-Niko-Compact: 1|0|true|false` 头）。冲突或非法值一律 fail-closed 返回 `Err`（400）。
pub(super) fn resolve_requested_exposure_mode(
    raw_query: Option<&str>,
    headers: &HeaderMap,
) -> Result<Option<session::ToolExposureMode>, String> {
    let mut query_mode: Option<session::ToolExposureMode> = None;
    if let Some(query) = raw_query {
        for segment in query.split('&') {
            if segment.is_empty() {
                continue;
            }
            let (key, val_opt) = match segment.split_once('=') {
                Some((k, v)) => (k, Some(v)),
                None => (segment, None),
            };
            if key == "compact" || key == "exposure" {
                if query_mode.is_some() {
                    return Err(format!("duplicate `{key}` / exposure query parameter"));
                }
                let raw_val = val_opt.unwrap_or("");
                let parsed = session::ToolExposureMode::parse_flag(raw_val).ok_or_else(|| {
                    format!(
                        "invalid MCP exposure mode in query `{key}`: `{raw_val}` (expected 1|0|true|false|compact|full)"
                    )
                })?;
                query_mode = Some(parsed);
            }
        }
    }

    let mut header_values = headers.get_all("x-niko-compact").iter();
    let header_mode = match header_values.next() {
        None => None,
        Some(first) => {
            if header_values.next().is_some() {
                return Err("duplicate `X-Niko-Compact` header".to_string());
            }
            let raw_val = match first.to_str() {
                Ok(v) => v,
                Err(_) => return Err("invalid `X-Niko-Compact` header encoding".to_string()),
            };
            let parsed = session::ToolExposureMode::parse_flag(raw_val).ok_or_else(|| {
                format!(
                    "invalid MCP exposure mode in `X-Niko-Compact` header: `{raw_val}` (expected 1|0|true|false|compact|full)"
                )
            })?;
            Some(parsed)
        }
    };

    match (query_mode, header_mode) {
        (Some(q), Some(h)) if q != h => Err(format!(
            "conflicting MCP exposure mode: query `{}` vs header `{}`",
            q.as_str(),
            h.as_str()
        )),
        (Some(q), _) => Ok(Some(q)),
        (None, Some(h)) => Ok(Some(h)),
        (None, None) => Ok(None),
    }
}
