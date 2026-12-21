//! Antigravity `mcp_config.json` 原子写入与 Token 轮换同步辅助模块。

use serde_json::{json, Value};
use std::path::Path;

use super::{
    acl, auth, build_profile_tokens_status, build_token_status, session,
    AntigravityMcpConfigWriteResult,
};
use crate::err_ctx::{OptionCtxExt, ResultCtxExt};

const MANAGED_MCP_SERVER_NAMES: [&str; 3] =
    ["niko-buddy", "niko-buddy-writer", "niko-buddy-reviewer"];

fn build_antigravity_server_entry(
    port: u16,
    profile: session::ToolProfile,
    trimmed_token: &str,
) -> (String, Value) {
    let endpoint = format!("http://127.0.0.1:{port}/mcp?profile={}", profile.as_str());
    let entry = json!({
        "serverUrl": endpoint,
        "headers": {
            "Authorization": format!("Bearer {trimmed_token}"),
        },
        "timeoutSeconds": 600,
    });
    (endpoint, entry)
}

fn write_antigravity_mcp_entries_to_path(
    home_root: &Path,
    config_path: &Path,
    port: u16,
    entries: &[(&str, session::ToolProfile)],
    remove_server_names: &[&str],
    tokens: &auth::ProfileTokens,
) -> Result<(String, String), String> {
    tokens.validate()?;

    crate::agent_gate_policy::assert_no_symlink_in_ancestors(home_root, config_path)?;
    if let Some(parent) = config_path.parent() {
        crate::agent_gate_policy::assert_no_symlink_in_ancestors(home_root, parent)?;
        std::fs::create_dir_all(parent)
            .ctx_quoted_path("Failed to create Antigravity config directory", parent)?;
    }
    crate::agent_gate_policy::assert_no_symlink_in_ancestors(home_root, config_path)?;

    let mut root_doc = read_existing_config_or_empty(config_path)?;
    let root_obj = root_doc.as_object_mut().ok_or_fmt(format_args!(
        "Existing Antigravity mcp_config.json '{}' root must be a JSON object (refusing to overwrite)",
        config_path.display()
    ))?;
    let servers_val = root_obj
        .entry("mcpServers".to_string())
        .or_insert_with(|| json!({}));
    let servers_obj = servers_val.as_object_mut().ok_or_fmt(format_args!(
        "Existing Antigravity mcp_config.json '{}' `mcpServers` field must be a JSON object (refusing to overwrite)",
        config_path.display()
    ))?;

    for removed in remove_server_names {
        servers_obj.remove(*removed);
    }

    let mut primary_endpoint = String::new();
    for (server_name, profile) in entries {
        let profile_token = tokens.token_for(*profile).trim();
        let (endpoint, entry) = build_antigravity_server_entry(port, *profile, profile_token);
        if primary_endpoint.is_empty() {
            primary_endpoint = endpoint;
        }
        servers_obj.insert((*server_name).to_string(), entry);
    }

    let mut serialized = serde_json::to_string_pretty(&root_doc)
        .ctx("Failed to serialize Antigravity mcp_config.json")?;
    serialized.push('\n');
    acl::write_restricted_file_atomic(config_path, serialized.as_bytes())?;

    let raw_display = config_path.to_string_lossy();
    let clean_path = raw_display
        .strip_prefix(r"\\?\")
        .unwrap_or(&raw_display)
        .to_string();
    Ok((clean_path, primary_endpoint))
}

/// 原子更新 Antigravity `mcp_config.json`（单配置模式：注入匹配 `profile` 的独立 Bearer token，
/// 移除旧双配置受管条目，保留其余 top-level 键与其它第三方 `mcpServers`）。
pub fn write_antigravity_mcp_config_to_path(
    home_root: &Path,
    config_path: &Path,
    port: u16,
    profile: session::ToolProfile,
    tokens: &auth::ProfileTokens,
) -> Result<AntigravityMcpConfigWriteResult, String> {
    let (clean_path, endpoint) = write_antigravity_mcp_entries_to_path(
        home_root,
        config_path,
        port,
        &[("niko-buddy", profile)],
        &["niko-buddy-writer", "niko-buddy-reviewer"],
        tokens,
    )?;
    let mut token_status = build_token_status(Some(tokens.token_for(profile).trim()));
    token_status.profiles = build_profile_tokens_status(tokens).profiles;
    Ok(AntigravityMcpConfigWriteResult {
        config_path: clean_path,
        server_name: "niko-buddy".to_string(),
        endpoint,
        profile: profile.as_str().to_string(),
        token_status,
    })
}

/// 原子写入推荐双 Profile 配置：`niko-buddy-writer`（`writer-sub` 独立 token）+
/// `niko-buddy-reviewer`（`reviewer` 独立 token），同时清理既有单配置受管条目 `niko-buddy`
/// 以保证写作/审校角色强隔离与后续 Token 轮换无冲突。
pub fn write_dual_profile_antigravity_mcp_config_to_path(
    home_root: &Path,
    config_path: &Path,
    port: u16,
    tokens: &auth::ProfileTokens,
) -> Result<AntigravityMcpConfigWriteResult, String> {
    let (clean_path, endpoint) = write_antigravity_mcp_entries_to_path(
        home_root,
        config_path,
        port,
        &[
            ("niko-buddy-writer", session::ToolProfile::WriterSub),
            ("niko-buddy-reviewer", session::ToolProfile::Reviewer),
        ],
        &["niko-buddy"],
        tokens,
    )?;
    Ok(AntigravityMcpConfigWriteResult {
        config_path: clean_path,
        server_name: "niko-buddy-writer + niko-buddy-reviewer".to_string(),
        endpoint,
        profile: "dual-writer-reviewer".to_string(),
        token_status: build_profile_tokens_status(tokens),
    })
}

/// 若已存在受管 Niko Buddy MCP 条目（`niko-buddy` / `niko-buddy-writer` / `niko-buddy-reviewer`），
/// 按各条目既有 profile 注入对应档位的新 token 原位同步（任一条目 profile 非法时 fail-closed 不落盘）。
pub fn sync_existing_mcp_config_token(
    home_root: &Path,
    config_path: &Path,
    port: u16,
    tokens: &auth::ProfileTokens,
) -> Result<bool, String> {
    crate::agent_gate_policy::assert_no_symlink_in_ancestors(home_root, config_path)?;
    match std::fs::symlink_metadata(config_path) {
        Ok(meta) => {
            if crate::agent_gate_policy::metadata_is_symlink_or_reparse_point(&meta) {
                return Err(format!(
                    "Symlink or reparse point rejected: {}",
                    config_path.display()
                ));
            }
            if !meta.is_file() {
                return Err(format!(
                    "Expected regular file at '{}', refusing to overwrite",
                    config_path.display()
                ));
            }
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(false),
        Err(e) => {
            return Err(format!(
                "Failed to inspect Antigravity mcp_config.json '{}': {e}",
                config_path.display()
            ));
        }
    }

    let root_doc = read_existing_config_or_empty(config_path)?;
    let Some(servers) = root_doc.get("mcpServers").and_then(Value::as_object) else {
        return Ok(false);
    };

    let mut to_sync: Vec<(&str, session::ToolProfile)> = Vec::new();
    for server_name in MANAGED_MCP_SERVER_NAMES {
        if let Some(entry) = servers.get(server_name) {
            let profile = resolve_existing_entry_profile(server_name, entry)?;
            to_sync.push((server_name, profile));
        }
    }
    if to_sync.is_empty() {
        return Ok(false);
    }

    write_antigravity_mcp_entries_to_path(home_root, config_path, port, &to_sync, &[], tokens)?;
    Ok(true)
}

/// 供 `mcp_server_rotate_token` / 首次遗留迁移在异步任务中同步用户默认 Antigravity `mcp_config.json`。
/// 失败时返回 `Err` 供调用方向上透传告警，避免静默吞错导致 IDE 仍持有旧 Token（DEF-W2-076）。
pub(super) async fn sync_default_antigravity_mcp_config_after_rotation(
    port: u16,
    tokens: auth::ProfileTokens,
) -> Result<bool, String> {
    let result = tauri::async_runtime::spawn_blocking(move || {
        crate::panic_guard::run_guarded("sync_mcp_config_after_rotation", || {
            let home = crate::commands::local_cli_config::resolve_home_dir().ok_or_msg(
                "Unable to resolve user home directory while syncing Antigravity mcp_config.json",
            )?;
            let config_path = home.join(".gemini").join("config").join("mcp_config.json");
            sync_existing_mcp_config_token(&home, &config_path, port, &tokens)
        })
    })
    .await;

    match result {
        Ok(Ok(synced)) => Ok(synced),
        Ok(Err(err)) => {
            log::warn!("mcp_server_rotate_token failed to sync mcp_config.json: {err}");
            Err(err)
        }
        Err(err) => {
            let msg = format!("mcp_server_rotate_token sync task join error: {err}");
            log::warn!("{msg}");
            Err(msg)
        }
    }
}

fn read_existing_config_or_empty(config_path: &Path) -> Result<Value, String> {
    match std::fs::symlink_metadata(config_path) {
        Ok(meta) => {
            if crate::agent_gate_policy::metadata_is_symlink_or_reparse_point(&meta) {
                return Err(format!(
                    "Symlink or reparse point rejected: {}",
                    config_path.display()
                ));
            }
            if !meta.is_file() {
                return Err(format!(
                    "Expected regular file at '{}', refusing to overwrite",
                    config_path.display()
                ));
            }
            let raw = std::fs::read_to_string(config_path).ctx_quoted_path(
                "Failed to read existing Antigravity mcp_config.json",
                config_path,
            )?;
            if raw.trim().is_empty() {
                Ok(json!({}))
            } else {
                serde_json::from_str(&raw).ctx_fmt(format_args!(
                    "Existing Antigravity mcp_config.json '{}' is malformed JSON (refusing to overwrite)",
                    config_path.display()
                ))
            }
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(json!({})),
        Err(e) => Err(format!(
            "Failed to inspect Antigravity mcp_config.json '{}': {e}",
            config_path.display()
        )),
    }
}

fn extract_profile_from_headers(
    server_name: &str,
    entry: &Value,
) -> Result<Option<session::ToolProfile>, String> {
    let Some(headers_val) = entry.get("headers") else {
        return Ok(None);
    };
    if headers_val.is_null() {
        return Ok(None);
    }
    let headers_obj = headers_val.as_object().ok_or_fmt(format_args!(
        "Existing `mcpServers.{server_name}.headers` must be a JSON object (refusing to overwrite)"
    ))?;
    let mut found: Option<session::ToolProfile> = None;
    for (key, value) in headers_obj {
        if key.eq_ignore_ascii_case("x-niko-profile") {
            if found.is_some() {
                return Err(format!(
                    "Duplicate `X-Niko-Profile` header in existing `mcpServers.{server_name}` config (refusing to overwrite)"
                ));
            }
            let raw = value.as_str().ok_or_fmt(format_args!(
                "Non-string `X-Niko-Profile` header in existing `mcpServers.{server_name}` config (refusing to overwrite)"
            ))?;
            let parsed = session::ToolProfile::parse(raw).ok_or_fmt(format_args!(
                "Unknown MCP tool profile `{raw}` in `mcpServers.{server_name}.headers[\"X-Niko-Profile\"]` (refusing to overwrite)"
            ))?;
            found = Some(parsed);
        }
    }
    Ok(found)
}

fn extract_profile_from_server_url(
    server_name: &str,
    server_url: &str,
) -> Result<Option<session::ToolProfile>, String> {
    let without_fragment = server_url.split('#').next().unwrap_or(server_url);
    let Some((_, query)) = without_fragment.split_once('?') else {
        return Ok(None);
    };
    let mut found: Option<session::ToolProfile> = None;
    for pair in query.split('&') {
        if pair.is_empty() {
            continue;
        }
        let (key, val_opt) = match pair.split_once('=') {
            Some((k, v)) => (k, Some(v)),
            None => (pair, None),
        };
        if key == "profile" {
            if found.is_some() {
                return Err(format!(
                    "Duplicate `profile` query parameter in existing `mcpServers.{server_name}.serverUrl` (refusing to overwrite)"
                ));
            }
            let raw_profile = val_opt.unwrap_or("");
            let parsed = session::ToolProfile::parse(raw_profile).ok_or_fmt(format_args!(
                "Unknown MCP tool profile `{raw_profile}` in `mcpServers.{server_name}.serverUrl` query (refusing to overwrite)"
            ))?;
            found = Some(parsed);
        }
    }
    Ok(found)
}

/// 严格解析既有受管 `mcpServers.<server_name>` 条目的 MCP Profile（DEF-W2-006）：
/// 优先读取 `headers["X-Niko-Profile"]`，其次剥离 `#fragment` 解析 `serverUrl` query；
/// 两端冲突、未知或均缺失时 fail-closed 拒绝覆写，绝不静默提权为 `WriterSub`。
fn resolve_existing_entry_profile(
    server_name: &str,
    entry: &Value,
) -> Result<session::ToolProfile, String> {
    if !entry.is_object() {
        return Err(format!(
            "Existing `mcpServers.{server_name}` entry must be a JSON object (refusing to overwrite)"
        ));
    }
    let header_profile = extract_profile_from_headers(server_name, entry)?;
    let url_profile = match entry.get("serverUrl") {
        None | Some(Value::Null) => None,
        Some(Value::String(url)) => extract_profile_from_server_url(server_name, url)?,
        Some(_) => {
            return Err(format!(
                "Existing `mcpServers.{server_name}.serverUrl` must be a string (refusing to overwrite)"
            ));
        }
    };

    match (header_profile, url_profile) {
        (Some(h), Some(u)) if h != u => Err(format!(
            "Conflicting MCP tool profile in existing `mcpServers.{server_name}` config: header `{}` vs serverUrl `{}` (refusing to overwrite)",
            h.as_str(),
            u.as_str()
        )),
        (Some(h), _) => Ok(h),
        (None, Some(u)) => Ok(u),
        (None, None) => Err(format!(
            "Missing MCP tool profile in existing `mcpServers.{server_name}` config (`headers[\"X-Niko-Profile\"]` and `serverUrl?profile=` are both absent; refusing to overwrite)"
        )),
    }
}

#[cfg(test)]
#[path = "antigravity_config_tests.rs"]
mod tests;
