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

/// 只读探测全局 `mcp_config.json` 中受管 Niko Buddy 条目布局（Issue #71；绝不暴露明文 Token）。
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AntigravityMcpConfigInspection {
    pub exists: bool,
    pub config_path: String,
    pub has_single_entry: bool,
    pub has_writer_entry: bool,
    pub has_reviewer_entry: bool,
    pub is_dual_profile: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub compact: Option<bool>,
}

/// 单条受管 MCP 条目的脱敏指纹漂移比对结果（Issue #89；绝不暴露明文 Token）。
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AntigravityTokenDriftEntry {
    pub server_name: String,
    pub profile: String,
    pub config_token_fingerprint_prefix: String,
    pub active_token_fingerprint_prefix: String,
    pub token_drifted: bool,
    pub port_drifted: bool,
}

/// 只读探测 Antigravity `mcp_config.json` 与当前生效服务令牌/端口的漂移报告（Issue #89；零明文 Token 暴露）。
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AntigravityConfigDriftReport {
    pub exists: bool,
    pub config_path: String,
    pub has_managed_entries: bool,
    pub has_drift: bool,
    pub entries: Vec<AntigravityTokenDriftEntry>,
}

pub(super) fn token_fingerprint_prefix(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return "-".to_string();
    }
    super::writes::sha256_hex(trimmed.as_bytes())
        .chars()
        .take(8)
        .collect()
}

fn extract_bearer_token_from_entry(entry: &Value) -> Option<&str> {
    let headers = entry.get("headers").and_then(Value::as_object)?;
    for (key, value) in headers {
        if key.eq_ignore_ascii_case("authorization") {
            return auth::parse_bearer(value.as_str());
        }
    }
    None
}

fn entry_matches_port(entry: &Value, active_port: u16) -> bool {
    let Some(raw_url) = entry.get("serverUrl").and_then(Value::as_str) else {
        return false;
    };
    let without_frag = raw_url.split('#').next().unwrap_or(raw_url);
    let without_query = without_frag.split('?').next().unwrap_or(without_frag);
    let expected_loopback = format!("http://127.0.0.1:{active_port}/mcp");
    let expected_localhost = format!("http://localhost:{active_port}/mcp");
    without_query == expected_loopback || without_query == expected_localhost
}

/// 只读比对指定路径的 Antigravity `mcp_config.json` 中受管条目令牌指纹与当前生效 Token/端口是否漂移（Issue #89）。
/// 严格复用既有符号链接/重解析点与 fail-closed Profile 解析校验，绝不暴露明文 Token。
pub fn detect_antigravity_config_drift_at_path(
    home_root: &Path,
    config_path: &Path,
    active_port: u16,
    active_tokens: &auth::ProfileTokens,
) -> Result<AntigravityConfigDriftReport, String> {
    active_tokens.validate()?;
    crate::agent_gate_policy::assert_no_symlink_in_ancestors(home_root, config_path)?;
    let raw_display = config_path.to_string_lossy();
    let clean_path = raw_display
        .strip_prefix(r"\\?\")
        .unwrap_or(&raw_display)
        .to_string();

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
                    "Expected regular file at '{}', refusing to inspect",
                    config_path.display()
                ));
            }
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            return Ok(AntigravityConfigDriftReport {
                exists: false,
                config_path: clean_path,
                has_managed_entries: false,
                has_drift: false,
                entries: Vec::new(),
            });
        }
        Err(e) => {
            return Err(format!(
                "Failed to inspect Antigravity mcp_config.json '{}': {e}",
                config_path.display()
            ));
        }
    }

    let root_doc = read_existing_config_or_empty(config_path)?;
    let Some(servers) = root_doc.get("mcpServers").and_then(Value::as_object) else {
        return Ok(AntigravityConfigDriftReport {
            exists: true,
            config_path: clean_path,
            has_managed_entries: false,
            has_drift: false,
            entries: Vec::new(),
        });
    };

    let mut entries = Vec::new();
    for server_name in MANAGED_MCP_SERVER_NAMES {
        let Some(entry) = servers.get(server_name) else {
            continue;
        };
        let profile = resolve_existing_entry_profile(server_name, entry)?;
        let active_token = active_tokens.token_for(profile).trim();
        let active_fp = token_fingerprint_prefix(active_token);
        let configured_token = extract_bearer_token_from_entry(entry);
        let config_fp = configured_token
            .map(token_fingerprint_prefix)
            .unwrap_or_else(|| "-".to_string());
        let token_drifted = match configured_token {
            Some(tok) => !auth::tokens_match(tok, active_token),
            None => true,
        };
        let port_drifted = !entry_matches_port(entry, active_port);
        entries.push(AntigravityTokenDriftEntry {
            server_name: server_name.to_string(),
            profile: profile.as_str().to_string(),
            config_token_fingerprint_prefix: config_fp,
            active_token_fingerprint_prefix: active_fp,
            token_drifted,
            port_drifted,
        });
    }

    let has_managed_entries = !entries.is_empty();
    let has_drift = entries.iter().any(|e| e.token_drifted || e.port_drifted);
    Ok(AntigravityConfigDriftReport {
        exists: true,
        config_path: clean_path,
        has_managed_entries,
        has_drift,
        entries,
    })
}

/// 若存在漂移或显式要求强制同步（如遗留单 Token 迁移），原子同步指定路径的 Antigravity `mcp_config.json`。
/// 若已一致或无受管条目则不落盘，返回 `Ok(false)`。
pub fn reconcile_antigravity_config_if_drifted_at_path(
    home_root: &Path,
    config_path: &Path,
    active_port: u16,
    active_tokens: &auth::ProfileTokens,
    force_sync: bool,
) -> Result<bool, String> {
    let report = detect_antigravity_config_drift_at_path(
        home_root,
        config_path,
        active_port,
        active_tokens,
    )?;
    if !report.has_managed_entries {
        return Ok(false);
    }
    if force_sync || report.has_drift {
        sync_existing_mcp_config_token(home_root, config_path, active_port, active_tokens)
    } else {
        Ok(false)
    }
}

/// 只读探测指定路径的 Antigravity `mcp_config.json` 是否已采用双配置隔离（零明文 Token 暴露）。
pub fn inspect_antigravity_mcp_config_at_path(
    home_root: &Path,
    config_path: &Path,
) -> Result<AntigravityMcpConfigInspection, String> {
    crate::agent_gate_policy::assert_no_symlink_in_ancestors(home_root, config_path)?;
    let raw_display = config_path.to_string_lossy();
    let clean_path = raw_display
        .strip_prefix(r"\\?\")
        .unwrap_or(&raw_display)
        .to_string();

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
                    "Expected regular file at '{}', refusing to inspect",
                    config_path.display()
                ));
            }
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            return Ok(AntigravityMcpConfigInspection {
                exists: false,
                config_path: clean_path,
                has_single_entry: false,
                has_writer_entry: false,
                has_reviewer_entry: false,
                is_dual_profile: false,
                compact: None,
            });
        }
        Err(e) => {
            return Err(format!(
                "Failed to inspect Antigravity mcp_config.json '{}': {e}",
                config_path.display()
            ));
        }
    }

    let root_doc = read_existing_config_or_empty(config_path)?;
    let Some(servers) = root_doc.get("mcpServers").and_then(Value::as_object) else {
        return Ok(AntigravityMcpConfigInspection {
            exists: true,
            config_path: clean_path,
            has_single_entry: false,
            has_writer_entry: false,
            has_reviewer_entry: false,
            is_dual_profile: false,
            compact: None,
        });
    };

    let single_entry = servers.get("niko-buddy");
    let writer_entry = servers.get("niko-buddy-writer");
    let reviewer_entry = servers.get("niko-buddy-reviewer");
    let has_single_entry = single_entry.is_some();
    let has_writer_entry = writer_entry.is_some();
    let has_reviewer_entry = reviewer_entry.is_some();
    let is_dual_profile = has_writer_entry && has_reviewer_entry;
    let compact = writer_entry
        .or(reviewer_entry)
        .or(single_entry)
        .map(entry_requests_compact);

    Ok(AntigravityMcpConfigInspection {
        exists: true,
        config_path: clean_path,
        has_single_entry,
        has_writer_entry,
        has_reviewer_entry,
        is_dual_profile,
        compact,
    })
}

fn build_antigravity_server_entry_with_extra_headers(
    port: u16,
    profile: session::ToolProfile,
    trimmed_token: &str,
    compact: bool,
    preserved_headers: Option<&serde_json::Map<String, Value>>,
) -> (String, Value) {
    let endpoint = if compact {
        format!(
            "http://127.0.0.1:{port}/mcp?profile={}&compact=1",
            profile.as_str()
        )
    } else {
        format!("http://127.0.0.1:{port}/mcp?profile={}", profile.as_str())
    };
    let mut headers = serde_json::Map::new();
    if let Some(existing) = preserved_headers {
        for (k, v) in existing {
            if k.eq_ignore_ascii_case("authorization")
                || k.eq_ignore_ascii_case("x-niko-profile")
                || k.eq_ignore_ascii_case("x-niko-compact")
            {
                continue;
            }
            headers.insert(k.clone(), v.clone());
        }
    }
    headers.insert(
        "Authorization".to_string(),
        Value::String(format!("Bearer {trimmed_token}")),
    );
    let entry = json!({
        "serverUrl": endpoint,
        "headers": Value::Object(headers),
        "timeoutSeconds": 600,
    });
    (endpoint, entry)
}

fn entry_requests_compact(entry: &Value) -> bool {
    let url_compact = entry
        .get("serverUrl")
        .and_then(Value::as_str)
        .is_some_and(|u| {
            let without_frag = u.split('#').next().unwrap_or(u);
            let Some((_, query)) = without_frag.split_once('?') else {
                return false;
            };
            query.split('&').any(|pair| {
                let Some((k, v)) = pair.split_once('=') else {
                    return false;
                };
                (k.eq_ignore_ascii_case("compact") || k.eq_ignore_ascii_case("exposure"))
                    && session::ToolExposureMode::parse_flag(v)
                        == Some(session::ToolExposureMode::Compact)
            })
        });
    if url_compact {
        return true;
    }
    entry
        .get("headers")
        .and_then(Value::as_object)
        .is_some_and(|headers| {
            headers.iter().any(|(k, v)| {
                k.eq_ignore_ascii_case("x-niko-compact")
                    && v.as_str().is_some_and(|raw| {
                        session::ToolExposureMode::parse_flag(raw)
                            == Some(session::ToolExposureMode::Compact)
                    })
            })
        })
}

fn write_antigravity_mcp_entries_to_path(
    home_root: &Path,
    config_path: &Path,
    port: u16,
    entries: &[(&str, session::ToolProfile, bool)],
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
    for (server_name, profile, compact) in entries {
        let profile_token = tokens.token_for(*profile).trim();
        let existing_headers = servers_obj
            .get(*server_name)
            .and_then(|v| v.get("headers"))
            .and_then(Value::as_object)
            .cloned();
        let (endpoint, entry) = build_antigravity_server_entry_with_extra_headers(
            port,
            *profile,
            profile_token,
            *compact,
            existing_headers.as_ref(),
        );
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

/// 原子更新 Antigravity `mcp_config.json`（单配置模式，默认非紧凑以保持向后兼容）。
pub fn write_antigravity_mcp_config_to_path(
    home_root: &Path,
    config_path: &Path,
    port: u16,
    profile: session::ToolProfile,
    tokens: &auth::ProfileTokens,
) -> Result<AntigravityMcpConfigWriteResult, String> {
    write_antigravity_mcp_config_to_path_with_options(
        home_root,
        config_path,
        port,
        profile,
        tokens,
        false,
    )
}

/// 原子更新 Antigravity `mcp_config.json`（单配置模式，支持可选 `&compact=1` 精简 Schema 曝光）。
pub fn write_antigravity_mcp_config_to_path_with_options(
    home_root: &Path,
    config_path: &Path,
    port: u16,
    profile: session::ToolProfile,
    tokens: &auth::ProfileTokens,
    compact: bool,
) -> Result<AntigravityMcpConfigWriteResult, String> {
    let (clean_path, endpoint) = write_antigravity_mcp_entries_to_path(
        home_root,
        config_path,
        port,
        &[("niko-buddy", profile, compact)],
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

/// 原子写入推荐双 Profile 配置：`niko-buddy-writer` + `niko-buddy-reviewer`。
pub fn write_dual_profile_antigravity_mcp_config_to_path(
    home_root: &Path,
    config_path: &Path,
    port: u16,
    tokens: &auth::ProfileTokens,
) -> Result<AntigravityMcpConfigWriteResult, String> {
    write_dual_profile_antigravity_mcp_config_to_path_with_options(
        home_root,
        config_path,
        port,
        tokens,
        false,
    )
}

/// 原子写入推荐双 Profile 配置（支持 `&compact=1` 消除双 Profile 工具重叠与 33k token 膨胀）。
pub fn write_dual_profile_antigravity_mcp_config_to_path_with_options(
    home_root: &Path,
    config_path: &Path,
    port: u16,
    tokens: &auth::ProfileTokens,
    compact: bool,
) -> Result<AntigravityMcpConfigWriteResult, String> {
    let (clean_path, endpoint) = write_antigravity_mcp_entries_to_path(
        home_root,
        config_path,
        port,
        &[
            (
                "niko-buddy-writer",
                session::ToolProfile::WriterSub,
                compact,
            ),
            (
                "niko-buddy-reviewer",
                session::ToolProfile::Reviewer,
                compact,
            ),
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

    let mut to_sync: Vec<(&str, session::ToolProfile, bool)> = Vec::new();
    for server_name in MANAGED_MCP_SERVER_NAMES {
        if let Some(entry) = servers.get(server_name) {
            let profile = resolve_existing_entry_profile(server_name, entry)?;
            let compact = entry_requests_compact(entry);
            to_sync.push((server_name, profile, compact));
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
    let result =
        crate::panic_guard::run_guarded_blocking("sync_mcp_config_after_rotation", move || {
            let home = crate::commands::local_cli_config::resolve_home_dir().ok_or_msg(
                "Unable to resolve user home directory while syncing Antigravity mcp_config.json",
            )?;
            let config_path = home.join(".gemini").join("config").join("mcp_config.json");
            sync_existing_mcp_config_token(&home, &config_path, port, &tokens)
        })
        .await;

    if let Err(ref err) = result {
        log::warn!("mcp_server_rotate_token failed to sync mcp_config.json: {err}");
    }
    result
}

/// 统一同步全局 `~/.gemini/config/mcp_config.json` 与全部已登记项目级配置。
/// 返回 `(global_synced, synced_project_paths, project_warnings)`。
pub(super) async fn sync_all_antigravity_configs_after_change(
    app_data_dir: Option<std::path::PathBuf>,
    port: u16,
    tokens: auth::ProfileTokens,
) -> (Result<bool, String>, Vec<String>, Vec<String>) {
    let global_res = sync_default_antigravity_mcp_config_after_rotation(port, tokens.clone()).await;
    let Some(dir) = app_data_dir else {
        let msg =
            "app_data_dir unavailable; skipped project-level mcp_config.json sync".to_string();
        log::warn!("[mcp_server] {msg}");
        return (global_res, Vec::new(), vec![msg]);
    };
    let (proj_synced, proj_warnings) = crate::panic_guard::run_guarded_blocking(
        "sync_project_mcp_configs_after_change",
        move || {
            Ok(super::project_mcp_config::sync_registered_project_mcp_configs(&dir, port, &tokens))
        },
    )
    .await
    .unwrap_or_else(|e| (Vec::new(), vec![e]));
    for warn in &proj_warnings {
        log::warn!("[mcp_server] project mcp_config.json sync warning: {warn}");
    }
    (global_res, proj_synced, proj_warnings)
}

/// 启动/自启动后对全局及已登记项目级 `mcp_config.json` 执行漂移检测与安全原子自愈同步（Issue #89）。
/// 仅在检测到令牌/端口漂移或 `force_sync == true`（遗留迁移）时写回磁盘，无漂移时零写入。
pub(super) async fn reconcile_all_antigravity_configs_on_start(
    app_data_dir: Option<std::path::PathBuf>,
    port: u16,
    tokens: auth::ProfileTokens,
    force_sync: bool,
) -> (Result<bool, String>, Vec<String>, Vec<String>) {
    let tokens_global = tokens.clone();
    let global_res = crate::panic_guard::run_guarded_blocking(
        "reconcile_mcp_config_on_start",
        move || {
            let home = crate::commands::local_cli_config::resolve_home_dir().ok_or_msg(
                "Unable to resolve user home directory while reconciling Antigravity mcp_config.json",
            )?;
            let config_path = home.join(".gemini").join("config").join("mcp_config.json");
            reconcile_antigravity_config_if_drifted_at_path(
                &home,
                &config_path,
                port,
                &tokens_global,
                force_sync,
            )
        },
    )
    .await;
    let Some(dir) = app_data_dir else {
        let msg =
            "app_data_dir unavailable; skipped startup project-level mcp_config.json reconcile"
                .to_string();
        log::warn!("[mcp_server] {msg}");
        return (global_res, Vec::new(), vec![msg]);
    };
    let (proj_synced, proj_warnings) = crate::panic_guard::run_guarded_blocking(
        "reconcile_project_mcp_configs_on_start",
        move || {
            Ok(
                super::project_mcp_config::reconcile_registered_project_mcp_configs_if_drifted(
                    &dir, port, &tokens, force_sync,
                ),
            )
        },
    )
    .await
    .unwrap_or_else(|e| (Vec::new(), vec![e]));
    for warn in &proj_warnings {
        log::warn!("[mcp_server] startup project mcp_config.json reconcile warning: {warn}");
    }
    (global_res, proj_synced, proj_warnings)
}

/// 启动/自启动阶段统一执行配置对齐并输出结构化日志（Issue #89 / #113 / #210-2）。
pub(super) async fn reconcile_configs_and_log(
    phase: &str,
    app_data_dir: Option<std::path::PathBuf>,
    port: u16,
    tokens: auth::ProfileTokens,
    migrated_from_legacy: bool,
) {
    let (global_res, proj_synced, proj_warns) = reconcile_all_antigravity_configs_on_start(
        app_data_dir,
        port,
        tokens,
        migrated_from_legacy,
    )
    .await;
    if !proj_warns.is_empty() {
        log::warn!(
            "[mcp_server] {phase}: project MCP config reconciliation completed with {} warning(s): {}",
            proj_warns.len(),
            proj_warns.join("; ")
        );
    }
    match global_res {
        Ok(true) => {
            if migrated_from_legacy {
                log::info!(
                    "[mcp_server] {phase}: retired legacy bearer token and synced Antigravity mcp_config.json (project_configs={})",
                    proj_synced.len()
                );
            } else {
                log::info!(
                    "[mcp_server] {phase}: detected token/port drift and reconciled Antigravity mcp_config.json (project_configs={})",
                    proj_synced.len()
                );
            }
        }
        Ok(false) => {
            if migrated_from_legacy {
                log::info!(
                    "[mcp_server] {phase}: retired legacy bearer token to per-profile tokens (global absent, project_configs={})",
                    proj_synced.len()
                );
            } else if !proj_synced.is_empty() {
                log::info!(
                    "[mcp_server] {phase}: reconciled drifted project mcp_config.json files (project_configs={})",
                    proj_synced.len()
                );
            }
        }
        Err(err) => {
            log::warn!(
                "[mcp_server] {phase} Antigravity mcp_config.json reconciliation failed (migrated_from_legacy={migrated_from_legacy}): {err}"
            );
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

#[cfg(test)]
#[path = "antigravity_config_w3c5_tests.rs"]
mod w3c5_tests;
