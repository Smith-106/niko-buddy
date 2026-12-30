// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

//! 外部生态 MCP 服务器校验与条目构造辅助（从 `antigravity_acp_protocol.rs` 拆分）。

use std::collections::HashMap;
use std::path::{Path, PathBuf};

use serde_json::{json, Value};

use crate::err_ctx::OptionCtxExt;

use super::{
    contains_shell_metachar_or_control, resolve_extra_mcp_vault_lookup_id,
    validate_extra_mcp_http_url, AcpExtraMcpServerSpec, MAX_EXTRA_MCP_ARGS, MAX_EXTRA_MCP_ENV,
};

fn extract_canonical_http_origin(raw: &str) -> Result<(String, String, u16), String> {
    let parsed =
        url::Url::parse(raw).map_err(|_| "External MCP URL is not a valid URL".to_string())?;
    let scheme = parsed.scheme().to_ascii_lowercase();
    if scheme != "http" && scheme != "https" {
        return Err("External MCP HTTP/SSE URL must use http:// or https://".to_string());
    }
    let host = parsed
        .host_str()
        .map(|h| h.to_ascii_lowercase())
        .filter(|h| !h.is_empty())
        .ok_or_else(|| "External MCP URL must include a valid host".to_string())?;
    let port = parsed
        .port_or_known_default()
        .ok_or_else(|| "External MCP URL has unknown default port".to_string())?;
    Ok((scheme, host, port))
}

pub(super) fn default_stdio_registry_path() -> Option<PathBuf> {
    crate::fs_scope::get_app_dirs()
        .and_then(|d| d.app_data_dir)
        .map(|dir| dir.join(crate::commands::mcp_stdio_registry::MCP_STDIO_REGISTRY_FILE))
}

fn validate_extra_mcp_stdio_registered_and_env(
    name: &str,
    cmd: &str,
    args: &[String],
    env: Option<&HashMap<String, String>>,
    stdio_registry_path: Option<&Path>,
) -> Result<(), String> {
    if let Some(env_map) = env {
        crate::commands::mcp_stdio_validate::validate_spawn_env(env_map)
            .map_err(|e| format!("External stdio MCP server `{name}` rejected unsafe env: {e}"))?;
    }
    let Some(reg_path) = stdio_registry_path else {
        return Err(format!(
            "External stdio MCP server `{name}` rejected: mcp-stdio-registry.json path unavailable (fail-closed)"
        ));
    };
    let sorted_env = crate::commands::mcp_stdio_registry::canonical_sorted_env(env);
    let resolved_launch = crate::commands::mcp_stdio_registry::resolve_launch_spec(cmd, args, None);
    let tuple_sha256 = match &resolved_launch {
        Ok(spec) => {
            crate::commands::mcp_stdio_registry::compute_resolved_launch_tuple_sha256(
                cmd,
                spec,
                None,
                &sorted_env,
            )
            .1
        }
        Err(_) => crate::commands::mcp_stdio_registry::compute_mcp_tuple_sha256(
            cmd,
            cmd,
            None,
            args,
            None,
            &sorted_env,
        ),
    };
    let registered =
        crate::commands::mcp_stdio_registry::is_tuple_registered(reg_path, &tuple_sha256).map_err(
            |e| format!("External stdio MCP server `{name}` registry check failed: {e}"),
        )?;
    if !registered {
        return Err(format!(
            "MCP_STDIO_NOT_REGISTERED: external stdio MCP server `{name}` command `{cmd}` (tuple {tuple_sha256}) is not registered"
        ));
    }
    Ok(())
}

pub(super) fn build_validated_http_extra_mcp_entry(
    spec: &AcpExtraMcpServerSpec,
    name: &str,
    transport: &str,
    vault_tokens: &HashMap<String, crate::mcp_remote_http::ZeroizingString>,
    transport_cfg: Option<&crate::mcp_transport::TransportConfig>,
) -> Result<Value, String> {
    let raw_url = spec.url.as_deref().ok_or_fmt(format_args!(
        "External MCP server `{name}` ({transport}) requires a URL"
    ))?;
    let safe_url = validate_extra_mcp_http_url(raw_url)?;
    crate::air_gap::assert_egress_allowed(&safe_url, "antigravity_acp_extra_mcp")?;
    let lookup_id = resolve_extra_mcp_vault_lookup_id(spec, name)?;
    let server_policy = transport_cfg.and_then(|cfg| {
        cfg.resolve_for_server(&lookup_id)
            .ok()
            .or_else(|| cfg.resolve_for_server(name).ok())
    });
    let allow_loopback = server_policy.as_ref().is_some_and(|p| p.allow_loopback);
    let allow_plaintext_http = server_policy
        .as_ref()
        .is_some_and(|p| p.allow_plaintext_http);
    crate::mcp_remote::validate_remote_endpoint_with_policy(
        &safe_url,
        allow_loopback,
        allow_plaintext_http,
    )
    .map_err(|e| format!("External MCP server `{name}` endpoint policy rejected: {e}"))?;

    fn sanitize_vault_token(t: &crate::mcp_remote_http::ZeroizingString) -> Option<&str> {
        let trimmed = t.as_str().trim();
        if !trimmed.is_empty() && !trimmed.chars().any(char::is_control) {
            Some(trimmed)
        } else {
            None
        }
    }
    // STD-B-005: lookup_id 键存在但 token 为空或含控制字符时就地 fail-closed，严禁回退查 name 键。
    let matched_vault_token: Option<(&str, &str)> = match vault_tokens.get(&lookup_id) {
        Some(t) => {
            let tok = sanitize_vault_token(t).ok_or_else(|| {
                format!(
                    "External MCP server `{name}` OS Vault Bearer token for key `{lookup_id}` is empty or contains invalid control characters (fail-closed)"
                )
            })?;
            Some((lookup_id.as_str(), tok))
        }
        None if lookup_id == name => None,
        None => match vault_tokens.get(name) {
            Some(t) => {
                let tok = sanitize_vault_token(t).ok_or_else(|| {
                    format!(
                        "External MCP server `{name}` OS Vault Bearer token for key `{name}` is empty or contains invalid control characters (fail-closed)"
                    )
                })?;
                Some((name, tok))
            }
            None => None,
        },
    };

    // #134.2 & STD-003: Vault Bearer Token 注入与 mcp-transport.json 登记的精确 origin (scheme+host+port)
    // 严格绑定至同一命中键，禁止 lookup_id 与 name 之间跨键错配。
    let bearer_token = if let Some((matched_key, token)) = matched_vault_token {
        let registered_endpoint = transport_cfg.and_then(|cfg| {
            cfg.servers
                .get(matched_key)
                .and_then(|ov| ov.endpoint.as_deref())
        });
        let Some(reg_ep) = registered_endpoint.map(str::trim).filter(|s| !s.is_empty()) else {
            return Err(format!(
                "External MCP server `{name}` cannot inject OS Vault Bearer token for key `{matched_key}` without a registered origin in mcp-transport.json"
            ));
        };
        let target_origin = extract_canonical_http_origin(&safe_url)?;
        let reg_origin = extract_canonical_http_origin(reg_ep)?;
        if target_origin != reg_origin {
            return Err(format!(
                "External MCP server `{name}` target origin does not match registered mcp-transport.json origin for key `{matched_key}`; refusing to inject Vault Bearer token"
            ));
        }
        Some(token)
    } else {
        None
    };

    Ok(match bearer_token {
        Some(token) => json!({
            "type": transport,
            "name": name,
            "url": safe_url,
            "headers": [
                { "name": "Authorization", "value": format!("Bearer {token}") }
            ],
        }),
        None => json!({
            "type": transport,
            "name": name,
            "url": safe_url,
        }),
    })
}

pub(super) fn build_validated_stdio_extra_mcp_entry(
    spec: &AcpExtraMcpServerSpec,
    name: &str,
    stdio_registry_path: Option<&Path>,
) -> Result<Value, String> {
    let cmd = spec.command.as_deref().map(str::trim).unwrap_or("");
    if cmd.is_empty() || contains_shell_metachar_or_control(cmd) {
        return Err(format!(
            "External stdio MCP server `{name}` has an empty or unsafe command"
        ));
    }
    let args = spec.args.as_deref().unwrap_or(&[]);
    if args.len() > MAX_EXTRA_MCP_ARGS {
        return Err(format!(
            "External stdio MCP server `{name}` exceeds max args ({MAX_EXTRA_MCP_ARGS})"
        ));
    }
    for arg in args {
        if arg.chars().any(|c| c == '\0' || c == '\n' || c == '\r') {
            return Err(format!(
                "External stdio MCP server `{name}` args must not contain control newlines or NUL"
            ));
        }
    }
    let mut env_entries: Vec<Value> = Vec::new();
    if let Some(env_map) = spec.env.as_ref() {
        if env_map.len() > MAX_EXTRA_MCP_ENV {
            return Err(format!(
                "External stdio MCP server `{name}` exceeds max env vars ({MAX_EXTRA_MCP_ENV})"
            ));
        }
        let mut sorted_keys: Vec<&String> = env_map.keys().collect();
        sorted_keys.sort();
        for key in sorted_keys {
            if key.is_empty()
                || key.len() > 128
                || !key.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_')
            {
                return Err(format!(
                    "External stdio MCP server `{name}` has an invalid env var key"
                ));
            }
            let val = &env_map[key];
            if val.chars().any(|c| c == '\0' || c == '\n' || c == '\r') {
                return Err(format!(
                    "External stdio MCP server `{name}` env var `{key}` contains invalid control characters"
                ));
            }
            env_entries.push(json!({ "name": key, "value": val }));
        }
    }
    // #134.1: 复用 mcp_stdio_validate::validate_spawn_env 与 mcp_stdio_registry::is_tuple_registered（fail-closed）
    validate_extra_mcp_stdio_registered_and_env(
        name,
        cmd,
        args,
        spec.env.as_ref(),
        stdio_registry_path,
    )?;
    Ok(json!({
        "type": "stdio",
        "name": name,
        "command": cmd,
        "args": args,
        "env": env_entries,
    }))
}
