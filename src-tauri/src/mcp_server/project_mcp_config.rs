// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

//! 项目级本地 Antigravity MCP 插件隔离配置（`<book_root>/.agents/plugins/nb-local/mcp_config.json`）。
//!
//! 安全不变量：
//! - 拒绝符号链接/重解析点、`..` 路径穿越与非法项目根目录；
//! - 仅在已登记工作区根目录或其子目录（或当前已显式授权的项目目录）内落盘；
//! - 写入或同步项目级 `mcp_config.json` 时自动维护 `<book_root>/.gitignore`（幂等、保留原有 EOL），防止 Token 入库；
//! - 通过 `app_data_dir/mcp-project-configs.json` 记录已登记项目（上限 64 条），供端口切换、令牌轮换与 `mcp.sync_client_config` 统一同步。

use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tauri::Manager;

use crate::agent_gate_policy::{
    assert_no_symlink_in_ancestors, assert_no_symlink_or_reparse_in_scope,
    metadata_is_symlink_or_reparse_point, strip_path_under_root,
};
use crate::err_ctx::{OptionCtxExt, ResultCtxExt};

use super::antigravity_config::{
    reconcile_antigravity_config_if_drifted_at_path, sync_existing_mcp_config_token,
    write_antigravity_mcp_config_to_path_with_options,
    write_dual_profile_antigravity_mcp_config_to_path_with_options,
};
use super::trusted_workspaces::{clean_display_path, strip_verbatim_prefix};
use super::{
    acl, auth, build_profile_tokens_status, build_token_status, session,
    AntigravityMcpConfigWriteResult, McpServerHandle, McpTokenStatus,
};

pub const PROJECT_PLUGIN_REL_DIR: &str = ".agents/plugins/nb-local";
pub const PROJECT_MCP_CONFIG_REL_PATH: &str = ".agents/plugins/nb-local/mcp_config.json";
pub const PROJECT_CONFIGS_REGISTRY_FILENAME: &str = "mcp-project-configs.json";
pub const MAX_REGISTERED_PROJECT_CONFIGS: usize = 64;

const GITIGNORE_HEADER_COMMENT: &str = "# Niko Buddy local MCP token config (do not commit)";
const GITIGNORE_ENTRY_CONFIG: &str = ".agents/plugins/nb-local/mcp_config.json";
const GITIGNORE_ENTRY_BACKUPS: &str = ".agents/plugins/nb-local/mcp_config.json.*.bak";
const GITIGNORE_ENTRY_CLAUDE_MCP: &str = ".mcp.json";
const GITIGNORE_ENTRY_CLAUDE_MCP_BACKUPS: &str = ".mcp.json.*.bak";
const GITIGNORE_ENTRY_CURSOR_MCP: &str = ".cursor/mcp.json";
const GITIGNORE_ENTRY_CURSOR_MCP_BACKUPS: &str = ".cursor/mcp.json.*.bak";

/// 支持项目目录内受控写入的外部 MCP 客户端类型（Codex 仅提供片段复制，严禁落盘用户 home）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ProjectMcpClientKind {
    ClaudeCode,
    Cursor,
}

impl ProjectMcpClientKind {
    pub fn parse(raw: &str) -> Result<Self, String> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "claude-code" => Ok(Self::ClaudeCode),
            "cursor" => Ok(Self::Cursor),
            "codex" => Err(
                "Codex CLI config is snippet-only and must never be written to user home or disk"
                    .to_string(),
            ),
            other => Err(format!(
                "Unsupported project MCP client `{other}` (allowed: \"claude-code\" | \"cursor\")"
            )),
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::ClaudeCode => "claude-code",
            Self::Cursor => "cursor",
        }
    }

    pub fn config_path(self, project_root: &Path) -> PathBuf {
        match self {
            Self::ClaudeCode => project_root.join(".mcp.json"),
            Self::Cursor => project_root.join(".cursor").join("mcp.json"),
        }
    }

    fn gitignore_entries(self) -> &'static [&'static str] {
        match self {
            Self::ClaudeCode => &[
                GITIGNORE_ENTRY_CLAUDE_MCP,
                GITIGNORE_ENTRY_CLAUDE_MCP_BACKUPS,
            ],
            Self::Cursor => &[
                GITIGNORE_ENTRY_CURSOR_MCP,
                GITIGNORE_ENTRY_CURSOR_MCP_BACKUPS,
            ],
        }
    }
}

/// 项目目录内写入外部客户端 MCP 配置（`.mcp.json` / `.cursor/mcp.json`）的脱敏返回结果（不含明文 Token）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectClientMcpConfigWriteResult {
    pub client: String,
    pub config_path: String,
    pub project_path: String,
    pub server_name: String,
    pub endpoint: String,
    pub profile: String,
    pub gitignore_path: String,
    pub gitignore_updated: bool,
    pub token_status: McpTokenStatus,
}

/// 已登记的项目级外部客户端 MCP 配置条目（`.mcp.json` / `.cursor/mcp.json`，Issue #210-2）。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct RegisteredProjectClientConfig {
    pub project_path: String,
    pub client: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
struct PersistedProjectConfigs {
    version: u32,
    #[serde(default)]
    projects: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    client_entries: Vec<RegisteredProjectClientConfig>,
}

const MANAGED_CLIENT_SERVER_NAMES: [&str; 3] =
    ["niko-buddy", "niko-buddy-writer", "niko-buddy-reviewer"];

/// 写入项目级本地插件隔离配置的结果（继承脱敏 `AntigravityMcpConfigWriteResult`，不含明文 Token）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectAntigravityMcpConfigWriteResult {
    #[serde(flatten)]
    pub config: AntigravityMcpConfigWriteResult,
    pub project_path: String,
    pub gitignore_path: String,
    pub gitignore_updated: bool,
    pub registered: bool,
}

/// 返回项目级 `mcp_config.json` 路径：`<project_root>/.agents/plugins/nb-local/mcp_config.json`。
pub fn project_mcp_config_path(project_root: &Path) -> PathBuf {
    project_root
        .join(".agents")
        .join("plugins")
        .join("nb-local")
        .join("mcp_config.json")
}

/// 严格校验并返回规范化项目根目录（拒绝相对路径、`..`、控制字符、符号链接/重解析点）。
pub fn canonicalize_safe_project_root(raw_path: &str) -> Result<PathBuf, String> {
    let trimmed = raw_path.trim();
    if trimmed.is_empty() {
        return Err("projectPath must not be empty".to_string());
    }
    if trimmed.chars().any(|c| c == '\0' || c.is_control()) {
        return Err("projectPath contains forbidden control characters".to_string());
    }
    if trimmed.replace('\\', "/").split('/').any(|s| s == "..") {
        return Err("path traversal ('..') is forbidden in projectPath".to_string());
    }
    let path = Path::new(trimmed);
    if !path.is_absolute() {
        return Err("projectPath must be an absolute path".to_string());
    }
    crate::fs_scope::validate_project_root(path)?;
    let meta =
        std::fs::symlink_metadata(path).ctx_quoted_path("projectPath is not accessible", path)?;
    if metadata_is_symlink_or_reparse_point(&meta) || !meta.is_dir() {
        return Err("projectPath must be a real non-symlink directory".to_string());
    }
    let canon =
        std::fs::canonicalize(path).ctx_quoted_path("failed to canonicalize projectPath", path)?;
    let display_root = strip_verbatim_prefix(&canon);
    crate::fs_scope::validate_project_root(&display_root)?;
    Ok(display_root)
}

fn normalized_key(path: &Path) -> String {
    let cleaned = clean_display_path(path).replace('\\', "/");
    #[cfg(windows)]
    {
        cleaned.to_ascii_lowercase()
    }
    #[cfg(not(windows))]
    {
        cleaned
    }
}

/// 幂等维护 `<project_root>/.gitignore`：确保忽略项目级 `mcp_config.json` 与备份文件（保留 CRLF/LF）。
/// 返回 `(gitignore_display_path, updated)`。
pub fn ensure_project_gitignore(project_root: &Path) -> Result<(String, bool), String> {
    ensure_project_gitignore_entries(
        project_root,
        &[GITIGNORE_ENTRY_CONFIG, GITIGNORE_ENTRY_BACKUPS],
    )
}

fn ensure_project_gitignore_entries(
    project_root: &Path,
    required_entries: &[&str],
) -> Result<(String, bool), String> {
    let gitignore_path = project_root.join(".gitignore");
    assert_no_symlink_in_ancestors(project_root, &gitignore_path)?;

    let existing = match std::fs::symlink_metadata(&gitignore_path) {
        Ok(meta) => {
            if metadata_is_symlink_or_reparse_point(&meta) {
                return Err(format!(
                    "Symlink or reparse point rejected: {}",
                    gitignore_path.display()
                ));
            }
            if !meta.is_file() {
                return Err(format!(
                    "Expected regular file at '{}', refusing to overwrite",
                    gitignore_path.display()
                ));
            }
            std::fs::read_to_string(&gitignore_path)
                .ctx_quoted_path("failed to read project .gitignore", &gitignore_path)?
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => String::new(),
        Err(e) => {
            return Err(format!(
                "failed to inspect project .gitignore '{}': {e}",
                gitignore_path.display()
            ));
        }
    };

    let eol = if existing.contains("\r\n") {
        "\r\n"
    } else {
        "\n"
    };
    let existing_lines: Vec<&str> = existing.lines().map(str::trim).collect();
    let has_entry = |entry: &str| existing_lines.contains(&entry);

    let missing: Vec<&str> = required_entries
        .iter()
        .copied()
        .filter(|entry| !has_entry(entry))
        .collect();
    if missing.is_empty() {
        return Ok((clean_display_path(&gitignore_path), false));
    }

    let mut next = existing.clone();
    if !next.is_empty() && !next.ends_with('\n') {
        next.push_str(eol);
    }
    if !has_entry(GITIGNORE_HEADER_COMMENT) {
        next.push_str(GITIGNORE_HEADER_COMMENT);
        next.push_str(eol);
    }
    for entry in missing {
        next.push_str(entry);
        next.push_str(eol);
    }

    crate::commands::fs::write_atomic_physical_bytes(&gitignore_path, next.as_bytes())
        .ctx_quoted_path("failed to update project .gitignore", &gitignore_path)?;
    Ok((clean_display_path(&gitignore_path), true))
}

fn read_persisted_project_configs(app_data_dir: &Path) -> PersistedProjectConfigs {
    let empty = PersistedProjectConfigs {
        version: 1,
        projects: Vec::new(),
        client_entries: Vec::new(),
    };
    let path = app_data_dir.join(PROJECT_CONFIGS_REGISTRY_FILENAME);
    if assert_no_symlink_or_reparse_in_scope(&path, Some(app_data_dir)).is_err() {
        return empty;
    }
    let Ok(meta) = std::fs::symlink_metadata(&path) else {
        return empty;
    };
    if metadata_is_symlink_or_reparse_point(&meta) || !meta.is_file() {
        return empty;
    }
    let Ok(raw) = std::fs::read_to_string(&path) else {
        return empty;
    };
    let Ok(parsed) = serde_json::from_str::<PersistedProjectConfigs>(&raw) else {
        return empty;
    };
    let projects = parsed
        .projects
        .into_iter()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .take(MAX_REGISTERED_PROJECT_CONFIGS)
        .collect();
    let client_entries = parsed
        .client_entries
        .into_iter()
        .filter_map(|entry| {
            let project_path = entry.project_path.trim().to_string();
            let client = ProjectMcpClientKind::parse(&entry.client).ok()?;
            if project_path.is_empty() {
                return None;
            }
            Some(RegisteredProjectClientConfig {
                project_path,
                client: client.as_str().to_string(),
            })
        })
        .take(MAX_REGISTERED_PROJECT_CONFIGS)
        .collect();
    PersistedProjectConfigs {
        version: parsed.version.max(1),
        projects,
        client_entries,
    }
}

/// 读取 `app_data_dir/mcp-project-configs.json` 中已登记的项目级 Antigravity 配置目录列表。
pub fn read_registered_project_configs(app_data_dir: &Path) -> Vec<String> {
    read_persisted_project_configs(app_data_dir).projects
}

/// 读取 `app_data_dir/mcp-project-configs.json` 中已登记的项目级外部客户端（`.mcp.json` / `.cursor/mcp.json`）条目。
pub fn read_registered_project_client_configs(
    app_data_dir: &Path,
) -> Vec<RegisteredProjectClientConfig> {
    read_persisted_project_configs(app_data_dir).client_entries
}

fn write_persisted_project_configs(
    app_data_dir: &Path,
    payload: &PersistedProjectConfigs,
) -> Result<(), String> {
    std::fs::create_dir_all(app_data_dir)
        .ctx("failed to prepare app data dir for mcp project configs")?;
    let path = app_data_dir.join(PROJECT_CONFIGS_REGISTRY_FILENAME);
    assert_no_symlink_or_reparse_in_scope(&path, Some(app_data_dir))?;
    let mut bytes =
        serde_json::to_vec_pretty(payload).ctx("failed to serialize mcp project configs")?;
    bytes.push(b'\n');
    crate::commands::fs::write_atomic_physical_bytes(&path, &bytes)
        .ctx("failed to persist mcp project configs")?;
    Ok(())
}

/// 将项目根目录登记到 `mcp-project-configs.json`（去重、上限 64 条、最新置前）。
pub fn register_project_config_root(
    app_data_dir: &Path,
    project_root: &Path,
) -> Result<bool, String> {
    let display = clean_display_path(project_root);
    let key = normalized_key(project_root);
    let mut persisted = read_persisted_project_configs(app_data_dir);
    let already_exists = persisted
        .projects
        .iter()
        .any(|existing| normalized_key(Path::new(existing)) == key);
    persisted
        .projects
        .retain(|existing| normalized_key(Path::new(existing)) != key);
    persisted.projects.insert(0, display);
    if persisted.projects.len() > MAX_REGISTERED_PROJECT_CONFIGS {
        persisted.projects.truncate(MAX_REGISTERED_PROJECT_CONFIGS);
    }
    write_persisted_project_configs(app_data_dir, &persisted)?;
    Ok(!already_exists)
}

/// 将项目级外部客户端配置（`.mcp.json` / `.cursor/mcp.json`）登记到 `mcp-project-configs.json`
/// （按 `(project_root, client)` 去重、上限 64 条、最新置前；保留原有 Antigravity 登记列表）。
pub fn register_project_client_config(
    app_data_dir: &Path,
    project_root: &Path,
    client: ProjectMcpClientKind,
) -> Result<bool, String> {
    let display = clean_display_path(project_root);
    let key = normalized_key(project_root);
    let client_str = client.as_str();
    let mut persisted = read_persisted_project_configs(app_data_dir);
    let already_exists = persisted.client_entries.iter().any(|existing| {
        normalized_key(Path::new(&existing.project_path)) == key && existing.client == client_str
    });
    persisted.client_entries.retain(|existing| {
        !(normalized_key(Path::new(&existing.project_path)) == key && existing.client == client_str)
    });
    persisted.client_entries.insert(
        0,
        RegisteredProjectClientConfig {
            project_path: display,
            client: client_str.to_string(),
        },
    );
    if persisted.client_entries.len() > MAX_REGISTERED_PROJECT_CONFIGS {
        persisted
            .client_entries
            .truncate(MAX_REGISTERED_PROJECT_CONFIGS);
    }
    persisted.version = persisted.version.max(2);
    write_persisted_project_configs(app_data_dir, &persisted)?;
    Ok(!already_exists)
}

/// 原子写入项目级隔离配置 `<project_root>/.agents/plugins/nb-local/mcp_config.json`，
/// 维护 `.gitignore` 并登记至 `app_data_dir/mcp-project-configs.json`。
pub fn write_project_antigravity_mcp_config(
    app_data_dir: &Path,
    raw_project_path: &str,
    port: u16,
    profile: session::ToolProfile,
    dual_profile: bool,
    compact: bool,
    tokens: &auth::ProfileTokens,
) -> Result<ProjectAntigravityMcpConfigWriteResult, String> {
    let project_root = canonicalize_safe_project_root(raw_project_path)?;
    let config_path = project_mcp_config_path(&project_root);
    let (gitignore_path, gitignore_updated) = ensure_project_gitignore(&project_root)?;
    let config = if dual_profile {
        write_dual_profile_antigravity_mcp_config_to_path_with_options(
            &project_root,
            &config_path,
            port,
            tokens,
            compact,
        )?
    } else {
        write_antigravity_mcp_config_to_path_with_options(
            &project_root,
            &config_path,
            port,
            profile,
            tokens,
            compact,
        )?
    };
    let registered = register_project_config_root(app_data_dir, &project_root)?;
    Ok(ProjectAntigravityMcpConfigWriteResult {
        config,
        project_path: clean_display_path(&project_root),
        gitignore_path,
        gitignore_updated,
        registered,
    })
}

/// 同步全部已登记项目级 `mcp_config.json`（仅同步已存在的受管配置，跳过失效或已删除项目并记告警）。
/// 返回 `(synced_paths, warnings)`。
pub fn sync_registered_project_mcp_configs(
    app_data_dir: &Path,
    port: u16,
    tokens: &auth::ProfileTokens,
) -> (Vec<String>, Vec<String>) {
    reconcile_registered_project_mcp_configs_if_drifted(app_data_dir, port, tokens, true)
}

fn extract_client_entry_profile_and_compact(
    server_name: &str,
    entry: &Value,
) -> Result<(session::ToolProfile, bool), String> {
    let raw_url = entry.get("url").and_then(Value::as_str).unwrap_or("");
    let without_frag = raw_url.split('#').next().unwrap_or(raw_url);
    let query = without_frag.split_once('?').map(|(_, q)| q).unwrap_or("");
    let mut parsed_profile: Option<session::ToolProfile> = None;
    let mut compact = false;
    for pair in query.split('&').filter(|s| !s.is_empty()) {
        let (k, v) = pair.split_once('=').unwrap_or((pair, ""));
        if k.eq_ignore_ascii_case("profile") && !v.trim().is_empty() {
            let p = session::ToolProfile::parse(v.trim()).ok_or_fmt(format_args!(
                "Unknown MCP tool profile `{v}` in project client entry `{server_name}`"
            ))?;
            parsed_profile = Some(p);
        } else if k.eq_ignore_ascii_case("compact") {
            let lower = v.trim().to_ascii_lowercase();
            compact = matches!(lower.as_str(), "1" | "true");
        }
    }
    let profile = parsed_profile.unwrap_or(match server_name {
        "niko-buddy-reviewer" => session::ToolProfile::Reviewer,
        _ => session::ToolProfile::WriterSub,
    });
    Ok((profile, compact))
}

fn extract_client_bearer_token(entry: &Value) -> Option<&str> {
    let headers = entry.get("headers").and_then(Value::as_object)?;
    for (k, v) in headers {
        if k.eq_ignore_ascii_case("authorization") {
            return auth::parse_bearer(v.as_str());
        }
    }
    None
}

fn client_entry_matches_expected(
    client: ProjectMcpClientKind,
    existing: &Value,
    expected_url: &str,
    expected_token: &str,
) -> bool {
    let url_ok = existing.get("url").and_then(Value::as_str) == Some(expected_url);
    let token_ok = extract_client_bearer_token(existing)
        .is_some_and(|tok| auth::tokens_match(tok, expected_token));
    let type_ok = match client {
        ProjectMcpClientKind::ClaudeCode => {
            existing.get("type").and_then(Value::as_str) == Some("http")
        }
        ProjectMcpClientKind::Cursor => true,
    };
    url_ok && token_ok && type_ok
}

/// 对已登记的 `.mcp.json`（Claude Code）或 `.cursor/mcp.json`（Cursor）执行漂移检测与原位同步（Issue #210-2）。
/// 无受管条目或无漂移（且 `!force_sync`）时零写入返回 `Ok(false)`；有漂移或 `force_sync` 时保留第三方条目原子写回返回 `Ok(true)`。
pub fn reconcile_project_client_mcp_config_if_drifted(
    project_root: &Path,
    client: ProjectMcpClientKind,
    port: u16,
    tokens: &auth::ProfileTokens,
    force_sync: bool,
) -> Result<bool, String> {
    tokens.validate()?;
    let config_path = client.config_path(project_root);
    assert_no_symlink_in_ancestors(project_root, &config_path)?;
    match std::fs::symlink_metadata(&config_path) {
        Ok(meta) => {
            if metadata_is_symlink_or_reparse_point(&meta) {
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
                "Failed to inspect project MCP config '{}': {e}",
                config_path.display()
            ));
        }
    }

    let mut root_doc = read_existing_client_config_or_empty(&config_path)?;
    let Some(servers_obj) = root_doc
        .as_object_mut()
        .and_then(|o| o.get_mut("mcpServers"))
        .and_then(Value::as_object_mut)
    else {
        return Ok(false);
    };

    let mut managed_updates: Vec<(&str, Value, bool)> = Vec::new();
    for server_name in MANAGED_CLIENT_SERVER_NAMES {
        let Some(existing) = servers_obj.get(server_name) else {
            continue;
        };
        let (profile, compact) = extract_client_entry_profile_and_compact(server_name, existing)?;
        let tok = tokens.token_for(profile).trim();
        let (expected_url, next_entry) =
            build_client_server_entry(client, port, profile, tok, compact);
        let drifted = !client_entry_matches_expected(client, existing, &expected_url, tok);
        managed_updates.push((server_name, next_entry, drifted));
    }

    if managed_updates.is_empty() {
        return Ok(false);
    }
    let has_drift = managed_updates.iter().any(|(_, _, drifted)| *drifted);
    if !force_sync && !has_drift {
        return Ok(false);
    }

    for (server_name, next_entry, _) in managed_updates {
        servers_obj.insert(server_name.to_string(), next_entry);
    }
    if crate::fs_scope::get_app_dirs().is_some() {
        crate::fs_scope::assert_path(&config_path, crate::fs_scope::Access::Write)?;
    }
    let mut serialized = serde_json::to_string_pretty(&root_doc)
        .ctx("failed to serialize project client MCP config")?;
    serialized.push('\n');
    acl::write_restricted_file_atomic(&config_path, serialized.as_bytes())?;
    let _ = ensure_project_gitignore_entries(project_root, client.gitignore_entries());
    Ok(true)
}

/// 启动/自启动漂移对账：仅当已登记项目级配置（Antigravity `mcp_config.json` + Claude Code `.mcp.json` + Cursor `.cursor/mcp.json`）
/// 存在令牌/端口漂移或 `force_sync == true` 时原子写回。
/// 返回 `(synced_paths, warnings)`。
pub fn reconcile_registered_project_mcp_configs_if_drifted(
    app_data_dir: &Path,
    port: u16,
    tokens: &auth::ProfileTokens,
    force_sync: bool,
) -> (Vec<String>, Vec<String>) {
    let persisted = read_persisted_project_configs(app_data_dir);
    let mut synced = Vec::new();
    let mut warnings = Vec::new();
    for raw_root in persisted.projects {
        let project_root = match canonicalize_safe_project_root(&raw_root) {
            Ok(p) => p,
            Err(err) => {
                warnings.push(format!("{raw_root}: {err}"));
                continue;
            }
        };
        let config_path = project_mcp_config_path(&project_root);
        let res = if force_sync {
            sync_existing_mcp_config_token(&project_root, &config_path, port, tokens)
        } else {
            reconcile_antigravity_config_if_drifted_at_path(
                &project_root,
                &config_path,
                port,
                tokens,
                false,
            )
        };
        match res {
            Ok(true) => {
                let _ = ensure_project_gitignore(&project_root);
                synced.push(clean_display_path(&config_path));
            }
            Ok(false) => {}
            Err(err) => {
                warnings.push(format!("{}: {err}", clean_display_path(&config_path)));
            }
        }
    }
    for entry in persisted.client_entries {
        let client = match ProjectMcpClientKind::parse(&entry.client) {
            Ok(c) => c,
            Err(err) => {
                warnings.push(format!("{} ({}): {err}", entry.project_path, entry.client));
                continue;
            }
        };
        let project_root = match canonicalize_safe_project_root(&entry.project_path) {
            Ok(p) => p,
            Err(err) => {
                warnings.push(format!("{} ({}): {err}", entry.project_path, entry.client));
                continue;
            }
        };
        let config_path = client.config_path(&project_root);
        match reconcile_project_client_mcp_config_if_drifted(
            &project_root,
            client,
            port,
            tokens,
            force_sync,
        ) {
            Ok(true) => synced.push(clean_display_path(&config_path)),
            Ok(false) => {}
            Err(err) => {
                warnings.push(format!("{}: {err}", clean_display_path(&config_path)));
            }
        }
    }
    (synced, warnings)
}

fn read_existing_client_config_or_empty(config_path: &Path) -> Result<Value, String> {
    match std::fs::symlink_metadata(config_path) {
        Ok(meta) => {
            if metadata_is_symlink_or_reparse_point(&meta) {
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
            let raw = std::fs::read_to_string(config_path)
                .ctx_quoted_path("failed to read existing project MCP config", config_path)?;
            if raw.trim().is_empty() {
                Ok(json!({}))
            } else {
                serde_json::from_str(&raw).ctx_fmt(format_args!(
                    "Existing project MCP config '{}' is malformed JSON (refusing to overwrite)",
                    config_path.display()
                ))
            }
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(json!({})),
        Err(e) => Err(format!(
            "Failed to inspect project MCP config '{}': {e}",
            config_path.display()
        )),
    }
}

fn build_client_server_entry(
    client: ProjectMcpClientKind,
    port: u16,
    profile: session::ToolProfile,
    trimmed_token: &str,
    compact: bool,
) -> (String, Value) {
    let endpoint = if compact {
        format!(
            "http://127.0.0.1:{port}/mcp?profile={}&compact=1",
            profile.as_str()
        )
    } else {
        format!("http://127.0.0.1:{port}/mcp?profile={}", profile.as_str())
    };
    let entry = match client {
        ProjectMcpClientKind::ClaudeCode => json!({
            "type": "http",
            "url": endpoint,
            "headers": {
                "Authorization": format!("Bearer {trimmed_token}"),
            },
        }),
        ProjectMcpClientKind::Cursor => json!({
            "url": endpoint,
            "headers": {
                "Authorization": format!("Bearer {trimmed_token}"),
            },
        }),
    };
    (endpoint, entry)
}

/// 仅限项目目录内受控写入 `.mcp.json`（Claude Code）或 `.cursor/mcp.json`（Cursor），
/// 严格执行路径穿越防护、符号链接阻断与 `fs_scope` 校验，绝不触碰用户 home 目录。
pub fn write_project_client_mcp_config(
    raw_project_path: &str,
    raw_client: &str,
    port: u16,
    profile: session::ToolProfile,
    dual_profile: bool,
    compact: bool,
    tokens: &auth::ProfileTokens,
) -> Result<ProjectClientMcpConfigWriteResult, String> {
    write_project_client_mcp_config_with_registry(
        None,
        raw_project_path,
        raw_client,
        port,
        profile,
        dual_profile,
        compact,
        tokens,
    )
}

/// 写入 `.mcp.json` / `.cursor/mcp.json`，并在提供 `app_data_dir` 时登记至 `mcp-project-configs.json`
/// 以纳入全量 Token 轮换、端口切换与启动漂移自愈（Issue #210-2）。
#[allow(clippy::too_many_arguments)]
pub fn write_project_client_mcp_config_with_registry(
    app_data_dir: Option<&Path>,
    raw_project_path: &str,
    raw_client: &str,
    port: u16,
    profile: session::ToolProfile,
    dual_profile: bool,
    compact: bool,
    tokens: &auth::ProfileTokens,
) -> Result<ProjectClientMcpConfigWriteResult, String> {
    tokens.validate()?;
    let client = ProjectMcpClientKind::parse(raw_client)?;
    let project_root = canonicalize_safe_project_root(raw_project_path)?;
    let config_path = client.config_path(&project_root);

    assert_no_symlink_in_ancestors(&project_root, &config_path)?;
    if let Some(parent) = config_path.parent() {
        if parent != project_root {
            assert_no_symlink_in_ancestors(&project_root, parent)?;
            std::fs::create_dir_all(parent)
                .ctx_quoted_path("failed to create project client config directory", parent)?;
            let parent_canon = std::fs::canonicalize(parent).ctx_quoted_path(
                "failed to canonicalize project client config directory",
                parent,
            )?;
            if strip_path_under_root(&project_root, &parent_canon).is_none() {
                return Err(format!(
                    "Refusing to write outside project root: '{}'",
                    parent.display()
                ));
            }
        }
    }
    assert_no_symlink_in_ancestors(&project_root, &config_path)?;
    if crate::fs_scope::get_app_dirs().is_some() {
        crate::fs_scope::assert_path(&config_path, crate::fs_scope::Access::Write)?;
    }

    let mut root_doc = read_existing_client_config_or_empty(&config_path)?;
    let root_obj = root_doc.as_object_mut().ok_or_fmt(format_args!(
        "Existing project MCP config '{}' root must be a JSON object (refusing to overwrite)",
        config_path.display()
    ))?;
    let servers_obj = root_obj
        .entry("mcpServers".to_string())
        .or_insert_with(|| json!({}))
        .as_object_mut()
        .ok_or_fmt(format_args!(
            "Existing project MCP config '{}' `mcpServers` field must be a JSON object (refusing to overwrite)",
            config_path.display()
        ))?;

    let (server_name, effective_profile, endpoint, token_status) = if dual_profile {
        servers_obj.remove("niko-buddy");
        let (writer_ep, writer_entry) = build_client_server_entry(
            client,
            port,
            session::ToolProfile::WriterSub,
            tokens.token_for(session::ToolProfile::WriterSub).trim(),
            compact,
        );
        let (_, reviewer_entry) = build_client_server_entry(
            client,
            port,
            session::ToolProfile::Reviewer,
            tokens.token_for(session::ToolProfile::Reviewer).trim(),
            compact,
        );
        servers_obj.insert("niko-buddy-writer".to_string(), writer_entry);
        servers_obj.insert("niko-buddy-reviewer".to_string(), reviewer_entry);
        (
            "niko-buddy-writer + niko-buddy-reviewer".to_string(),
            "dual-writer-reviewer".to_string(),
            writer_ep,
            build_profile_tokens_status(tokens),
        )
    } else {
        servers_obj.remove("niko-buddy-writer");
        servers_obj.remove("niko-buddy-reviewer");
        let tok = tokens.token_for(profile).trim();
        let (ep, entry) = build_client_server_entry(client, port, profile, tok, compact);
        servers_obj.insert("niko-buddy".to_string(), entry);
        let mut status = build_token_status(Some(tok));
        status.profiles = build_profile_tokens_status(tokens).profiles;
        (
            "niko-buddy".to_string(),
            profile.as_str().to_string(),
            ep,
            status,
        )
    };

    let mut serialized = serde_json::to_string_pretty(&root_doc)
        .ctx("failed to serialize project client MCP config")?;
    serialized.push('\n');
    acl::write_restricted_file_atomic(&config_path, serialized.as_bytes())?;

    let (gitignore_path, gitignore_updated) =
        ensure_project_gitignore_entries(&project_root, client.gitignore_entries())?;
    if let Some(dir) = app_data_dir {
        register_project_client_config(dir, &project_root, client)?;
    }

    Ok(ProjectClientMcpConfigWriteResult {
        client: client.as_str().to_string(),
        config_path: clean_display_path(&config_path),
        project_path: clean_display_path(&project_root),
        server_name,
        endpoint,
        profile: effective_profile,
        gitignore_path,
        gitignore_updated,
        token_status,
    })
}

/// 受控 Tauri IPC：仅限当前项目目录内写入 `.mcp.json`（Claude Code）或 `.cursor/mcp.json`（Cursor），
/// 严格走 `fs_scope` 校验与路径穿越防护，严禁触碰用户 home 目录（Issue #178.4 + #210-2 登记同步）。
#[tauri::command]
pub async fn mcp_server_write_project_client_mcp_config<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    handle: tauri::State<'_, McpServerHandle>,
    project_path: String,
    client: String,
    profile: Option<String>,
    dual_profile: Option<bool>,
    compact: Option<bool>,
) -> Result<ProjectClientMcpConfigWriteResult, String> {
    crate::panic_guard::run_guarded_async(
        "mcp_server_write_project_client_mcp_config",
        async move {
            crate::app_lock::require_unlocked_async().await?;
            crate::fs_scope::assert_path(
                &PathBuf::from(&project_path),
                crate::fs_scope::Access::Write,
            )?;
            let parsed_profile = match profile.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
                None => session::ToolProfile::WriterSub,
                Some(raw) => session::ToolProfile::parse(raw)
                    .ok_or_fmt(format_args!("Unknown MCP tool profile: {raw}"))?,
            };
            let write_dual = dual_profile.unwrap_or(true);
            let use_compact = compact.unwrap_or(true);
            let app_data_dir = match app.path().app_data_dir() {
                Ok(dir) => Some(dir),
                Err(err) => {
                    log::warn!(
                        "[mcp_server] mcp_server_write_project_client_mcp_config failed to resolve app_data_dir: {err}"
                    );
                    None
                }
            };
            let _lifecycle = handle.lifecycle.lock().await;
            let port = handle.port().unwrap_or_else(|| handle.configured_port());
            crate::panic_guard::run_guarded_blocking(
                "mcp_server_write_project_client_mcp_config",
                move || {
                    let (tokens, _migrated) = auth::ensure_profile_tokens()?;
                    write_project_client_mcp_config_with_registry(
                        app_data_dir.as_deref(),
                        &project_path,
                        &client,
                        port,
                        parsed_profile,
                        write_dual,
                        use_compact,
                        &tokens,
                    )
                },
            )
            .await
        },
    )
    .await
}

#[cfg(test)]
mod tests {
    use super::*;

    fn test_tokens() -> auth::ProfileTokens {
        auth::ProfileTokens {
            writer_sub: "nb_writer_project_test_token_01".into(),
            reviewer: "nb_review_project_test_token_02".into(),
            architect: "nb_arch_project_test_token_0003".into(),
            full_legacy: "nb_full_project_test_token_0004".into(),
        }
    }

    fn temp_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "niko-buddy-proj-mcp-{tag}-{}",
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(&dir).expect("create temp dir");
        dir
    }

    #[test]
    fn write_project_config_maintains_gitignore_crlf_and_registers_idempotently() {
        let app_data = temp_dir("appdata");
        let book = temp_dir("book");
        std::fs::write(book.join(".gitignore"), "node_modules/\r\n").expect("seed gitignore");

        let res = write_project_antigravity_mcp_config(
            &app_data,
            &book.to_string_lossy(),
            45901,
            session::ToolProfile::WriterSub,
            true,
            true,
            &test_tokens(),
        )
        .expect("write project config");

        assert!(res.gitignore_updated);
        assert!(res.registered);
        assert!(res.config.config_path.contains(".agents"));
        assert!(res.config.config_path.contains("nb-local"));
        assert!(!res.config.endpoint.contains("nb_writer_project"));

        let gi = std::fs::read_to_string(book.join(".gitignore")).expect("read gitignore");
        assert!(gi.contains("\r\n"), "must preserve CRLF");
        assert!(gi.contains(GITIGNORE_ENTRY_CONFIG));
        assert!(gi.contains(GITIGNORE_ENTRY_BACKUPS));

        // 再次写入应幂等（gitignore_updated == false，registered == false）
        let res2 = write_project_antigravity_mcp_config(
            &app_data,
            &book.to_string_lossy(),
            45901,
            session::ToolProfile::WriterSub,
            true,
            true,
            &test_tokens(),
        )
        .expect("re-write project config");
        assert!(!res2.gitignore_updated);
        assert!(!res2.registered);

        let registered = read_registered_project_configs(&app_data);
        assert_eq!(registered.len(), 1);

        // 端口切换 + 令牌轮换应同步更新已登记项目级配置
        let rotated = auth::ProfileTokens {
            writer_sub: "nb_writer_rotated_token_0000001".into(),
            reviewer: "nb_review_rotated_token_0000002".into(),
            architect: "nb_arch_rotated_token_000000003".into(),
            full_legacy: "nb_full_rotated_token_000000004".into(),
        };
        let (synced, warnings) = sync_registered_project_mcp_configs(&app_data, 46002, &rotated);
        assert!(warnings.is_empty(), "warnings={warnings:?}");
        assert_eq!(synced.len(), 1);

        let raw_cfg =
            std::fs::read_to_string(project_mcp_config_path(&book)).expect("read synced config");
        assert!(raw_cfg.contains("127.0.0.1:46002"));
        assert!(raw_cfg.contains("nb_writer_rotated_token_0000001"));
        assert!(raw_cfg.contains("nb_review_rotated_token_0000002"));

        let _ = std::fs::remove_dir_all(&app_data);
        let _ = std::fs::remove_dir_all(&book);
    }

    #[test]
    fn canonicalize_rejects_relative_and_traversal_and_gitignore_creates_when_missing() {
        assert!(canonicalize_safe_project_root("").is_err());
        assert!(canonicalize_safe_project_root("relative/path").is_err());
        assert!(canonicalize_safe_project_root("/tmp/../etc").is_err());

        let book = temp_dir("fresh");
        let (_, updated) = ensure_project_gitignore(&book).expect("create gitignore");
        assert!(updated);
        let gi = std::fs::read_to_string(book.join(".gitignore")).expect("read gitignore");
        assert!(gi.contains(GITIGNORE_ENTRY_CONFIG));
        assert!(!gi.contains("\r\n"));

        let _ = std::fs::remove_dir_all(&book);
    }

    #[test]
    fn issue_89_reconcile_registered_project_configs_only_syncs_drifted_entries() {
        let app_data = temp_dir("appdata-reconcile");
        let book = temp_dir("book-reconcile");
        let initial = test_tokens();

        write_project_antigravity_mcp_config(
            &app_data,
            &book.to_string_lossy(),
            45871,
            session::ToolProfile::WriterSub,
            true,
            true,
            &initial,
        )
        .expect("write initial project config");

        // 无漂移且 force_sync=false -> 不重复写回
        let (synced_clean, warns_clean) =
            reconcile_registered_project_mcp_configs_if_drifted(&app_data, 45871, &initial, false);
        assert!(warns_clean.is_empty());
        assert!(synced_clean.is_empty());

        // 单 Profile 重建漂移 -> force_sync=false 也自动写回修复
        let mut drifted = initial.clone();
        drifted.writer_sub = "nb_writer_rebuilt_after_restart_89".into();
        let (synced_drifted, warns_drifted) =
            reconcile_registered_project_mcp_configs_if_drifted(&app_data, 45871, &drifted, false);
        assert!(warns_drifted.is_empty());
        assert_eq!(synced_drifted.len(), 1);
        let raw_cfg = std::fs::read_to_string(project_mcp_config_path(&book)).unwrap();
        assert!(raw_cfg.contains("nb_writer_rebuilt_after_restart_89"));

        let _ = std::fs::remove_dir_all(&app_data);
        let _ = std::fs::remove_dir_all(&book);
    }

    #[test]
    fn issue_178_4_write_project_client_mcp_config_writes_claude_and_cursor_inside_project_only() {
        let book = temp_dir("client-cfg");
        let tokens = test_tokens();

        // Pre-seed third-party entry in .mcp.json and CRLF .gitignore
        std::fs::write(
            book.join(".mcp.json"),
            r#"{"mcpServers":{"third-party":{"command":"npx"}},"custom":1}"#,
        )
        .expect("seed .mcp.json");
        std::fs::write(book.join(".gitignore"), "dist/\r\n").expect("seed gitignore");

        // 1. Claude Code (.mcp.json) dual profile preserves third-party entries and updates .gitignore
        let claude = write_project_client_mcp_config(
            &book.to_string_lossy(),
            "claude-code",
            45871,
            session::ToolProfile::WriterSub,
            true,
            true,
            &tokens,
        )
        .expect("write claude .mcp.json");
        assert_eq!(claude.client, "claude-code");
        assert!(claude.config_path.ends_with(".mcp.json"));
        assert!(claude.gitignore_updated);
        assert!(!claude.endpoint.contains("nb_writer_project"));
        let claude_json: Value =
            serde_json::from_str(&std::fs::read_to_string(book.join(".mcp.json")).unwrap())
                .unwrap();
        assert_eq!(claude_json["custom"], json!(1));
        assert_eq!(
            claude_json["mcpServers"]["third-party"]["command"],
            json!("npx")
        );
        assert_eq!(
            claude_json["mcpServers"]["niko-buddy-writer"]["type"],
            json!("http")
        );
        assert_eq!(
            claude_json["mcpServers"]["niko-buddy-writer"]["url"],
            json!("http://127.0.0.1:45871/mcp?profile=writer-sub&compact=1")
        );
        assert_eq!(
            claude_json["mcpServers"]["niko-buddy-reviewer"]["headers"]["Authorization"],
            json!("Bearer nb_review_project_test_token_02")
        );

        // 2. Cursor (.cursor/mcp.json) single profile writes inside project/.cursor/mcp.json
        let cursor = write_project_client_mcp_config(
            &book.to_string_lossy(),
            "cursor",
            45900,
            session::ToolProfile::Architect,
            false,
            false,
            &tokens,
        )
        .expect("write cursor .cursor/mcp.json");
        assert_eq!(cursor.client, "cursor");
        assert!(cursor
            .config_path
            .replace('\\', "/")
            .ends_with(".cursor/mcp.json"));
        assert!(cursor.gitignore_updated);
        let cursor_json: Value = serde_json::from_str(
            &std::fs::read_to_string(book.join(".cursor").join("mcp.json")).unwrap(),
        )
        .unwrap();
        assert!(cursor_json["mcpServers"]["niko-buddy"]
            .get("type")
            .is_none());
        assert_eq!(
            cursor_json["mcpServers"]["niko-buddy"]["url"],
            json!("http://127.0.0.1:45900/mcp?profile=architect")
        );
        assert_eq!(
            cursor_json["mcpServers"]["niko-buddy"]["headers"]["Authorization"],
            json!("Bearer nb_arch_project_test_token_0003")
        );

        // .gitignore preserves CRLF and excludes both client configs
        let gi = std::fs::read_to_string(book.join(".gitignore")).unwrap();
        assert!(gi.contains("\r\n"));
        assert!(gi.contains(".mcp.json"));
        assert!(gi.contains(".cursor/mcp.json"));

        // 3. Codex & unknown clients are strictly rejected (never touch user home)
        assert!(write_project_client_mcp_config(
            &book.to_string_lossy(),
            "codex",
            45871,
            session::ToolProfile::WriterSub,
            true,
            true,
            &tokens,
        )
        .is_err());
        assert!(write_project_client_mcp_config(
            &book.to_string_lossy(),
            "unknown",
            45871,
            session::ToolProfile::WriterSub,
            true,
            true,
            &tokens,
        )
        .is_err());

        // 4. Relative & traversal paths are strictly rejected
        assert!(write_project_client_mcp_config(
            "relative/book",
            "claude-code",
            45871,
            session::ToolProfile::WriterSub,
            true,
            true,
            &tokens,
        )
        .is_err());
        assert!(write_project_client_mcp_config(
            "/tmp/../etc",
            "cursor",
            45871,
            session::ToolProfile::WriterSub,
            true,
            true,
            &tokens,
        )
        .is_err());

        let _ = std::fs::remove_dir_all(&book);
    }

    #[test]
    fn project_antigravity_write_result_serializes_flat_without_nested_config() {
        let res = ProjectAntigravityMcpConfigWriteResult {
            config: crate::mcp_server::AntigravityMcpConfigWriteResult {
                config_path: "C:/book/.agents/plugins/nb-local/mcp_config.json".to_string(),
                server_name: "niko-buddy".to_string(),
                endpoint: "http://127.0.0.1:45871/mcp?profile=writer-sub&compact=1".to_string(),
                profile: "writer-sub".to_string(),
                token_status: crate::mcp_server::McpTokenStatus {
                    configured: true,
                    prefix: "nb_".to_string(),
                    masked_preview: "nb_***".to_string(),
                    fingerprint: "abcd1234".to_string(),
                    length: 32,
                    profiles: None,
                },
            },
            project_path: "C:/book".to_string(),
            gitignore_path: "C:/book/.gitignore".to_string(),
            gitignore_updated: true,
            registered: true,
        };
        let wire =
            serde_json::to_value(&res).expect("serialize ProjectAntigravityMcpConfigWriteResult");
        assert!(
            wire.get("config").is_none(),
            "flattened wire JSON must not nest config"
        );
        assert_eq!(wire["profile"], json!("writer-sub"));
        assert_eq!(
            wire["configPath"],
            json!("C:/book/.agents/plugins/nb-local/mcp_config.json")
        );
        assert_eq!(wire["tokenStatus"]["configured"], json!(true));
        assert_eq!(wire["registered"], json!(true));
    }

    #[test]
    fn issue_210_2_project_client_configs_register_and_sync_on_token_rotation_port_switch_and_drift(
    ) {
        let make_tokens = |tag: &str| auth::ProfileTokens {
            writer_sub: format!("nb_writer_{tag}_project_token_0001"),
            reviewer: format!("nb_review_{tag}_project_token_0002"),
            architect: format!("nb_arch_{tag}_project_token_00003"),
            full_legacy: format!("nb_full_{tag}_project_token_00004"),
        };
        let app_data = temp_dir("issue210-2-appdata");
        let book = temp_dir("issue210-2-book");

        let initial = make_tokens("init");
        // 先写入第三方 MCP 条目，验证同步不破坏非受管配置
        std::fs::write(
            book.join(".mcp.json"),
            r#"{"mcpServers":{"third-party":{"type":"http","url":"http://127.0.0.1:9999/mcp"}}}"#,
        )
        .unwrap();

        let claude_res = write_project_client_mcp_config_with_registry(
            Some(&app_data),
            &book.to_string_lossy(),
            "claude-code",
            45871,
            session::ToolProfile::WriterSub,
            true,
            true,
            &initial,
        )
        .expect("write and register claude-code .mcp.json");
        assert_eq!(claude_res.client, "claude-code");

        let cursor_res = write_project_client_mcp_config_with_registry(
            Some(&app_data),
            &book.to_string_lossy(),
            "cursor",
            45871,
            session::ToolProfile::WriterSub,
            false,
            true,
            &initial,
        )
        .expect("write and register cursor .cursor/mcp.json");
        assert_eq!(cursor_res.client, "cursor");

        let entries = read_registered_project_client_configs(&app_data);
        assert_eq!(entries.len(), 2);

        // 1) 无漂移时 reconcile 零写入
        let (noop_synced, noop_warns) =
            reconcile_registered_project_mcp_configs_if_drifted(&app_data, 45871, &initial, false);
        assert!(noop_synced.is_empty(), "unexpected sync: {noop_synced:?}");
        assert!(noop_warns.is_empty(), "unexpected warns: {noop_warns:?}");

        // 2) Token 轮换 + 端口切换触发全量同步
        let rotated = make_tokens("rot2");
        let (synced, warns) = sync_registered_project_mcp_configs(&app_data, 46123, &rotated);
        assert_eq!(synced.len(), 2, "synced={synced:?}, warns={warns:?}");
        assert!(warns.is_empty(), "warns={warns:?}");

        let claude_doc: Value =
            serde_json::from_str(&std::fs::read_to_string(book.join(".mcp.json")).unwrap())
                .unwrap();
        assert_eq!(
            claude_doc["mcpServers"]["third-party"]["url"],
            json!("http://127.0.0.1:9999/mcp"),
            "third-party server must be preserved"
        );
        assert_eq!(
            claude_doc["mcpServers"]["niko-buddy-writer"]["type"],
            json!("http")
        );
        assert_eq!(
            claude_doc["mcpServers"]["niko-buddy-writer"]["url"],
            json!("http://127.0.0.1:46123/mcp?profile=writer-sub&compact=1")
        );
        assert_eq!(
            claude_doc["mcpServers"]["niko-buddy-writer"]["headers"]["Authorization"],
            json!(format!("Bearer {}", rotated.writer_sub))
        );
        assert_eq!(
            claude_doc["mcpServers"]["niko-buddy-reviewer"]["headers"]["Authorization"],
            json!(format!("Bearer {}", rotated.reviewer))
        );

        let cursor_doc: Value = serde_json::from_str(
            &std::fs::read_to_string(book.join(".cursor").join("mcp.json")).unwrap(),
        )
        .unwrap();
        assert_eq!(
            cursor_doc["mcpServers"]["niko-buddy"]["url"],
            json!("http://127.0.0.1:46123/mcp?profile=writer-sub&compact=1")
        );
        assert_eq!(
            cursor_doc["mcpServers"]["niko-buddy"]["headers"]["Authorization"],
            json!(format!("Bearer {}", rotated.writer_sub))
        );

        // 3) 仅端口/令牌漂移时非强制 reconcile 自动自愈
        let drifted_tokens = make_tokens("drift3");
        let (healed, heal_warns) = reconcile_registered_project_mcp_configs_if_drifted(
            &app_data,
            46124,
            &drifted_tokens,
            false,
        );
        assert_eq!(healed.len(), 2, "healed={healed:?}, warns={heal_warns:?}");
        assert!(heal_warns.is_empty());

        let _ = std::fs::remove_dir_all(&app_data);
        let _ = std::fs::remove_dir_all(&book);
    }
}
