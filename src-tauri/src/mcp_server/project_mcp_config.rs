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

use crate::agent_gate_policy::{
    assert_no_symlink_in_ancestors, assert_no_symlink_or_reparse_in_scope,
    metadata_is_symlink_or_reparse_point,
};
use crate::err_ctx::ResultCtxExt;

use super::antigravity_config::{
    reconcile_antigravity_config_if_drifted_at_path, sync_existing_mcp_config_token,
    write_antigravity_mcp_config_to_path_with_options,
    write_dual_profile_antigravity_mcp_config_to_path_with_options,
};
use super::trusted_workspaces::{clean_display_path, strip_verbatim_prefix};
use super::{auth, session, AntigravityMcpConfigWriteResult};

pub const PROJECT_PLUGIN_REL_DIR: &str = ".agents/plugins/nb-local";
pub const PROJECT_MCP_CONFIG_REL_PATH: &str = ".agents/plugins/nb-local/mcp_config.json";
pub const PROJECT_CONFIGS_REGISTRY_FILENAME: &str = "mcp-project-configs.json";
pub const MAX_REGISTERED_PROJECT_CONFIGS: usize = 64;

const GITIGNORE_HEADER_COMMENT: &str = "# Niko Buddy local MCP token config (do not commit)";
const GITIGNORE_ENTRY_CONFIG: &str = ".agents/plugins/nb-local/mcp_config.json";
const GITIGNORE_ENTRY_BACKUPS: &str = ".agents/plugins/nb-local/mcp_config.json.*.bak";

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
struct PersistedProjectConfigs {
    version: u32,
    projects: Vec<String>,
}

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

    let mut missing: Vec<&str> = Vec::new();
    if !has_entry(GITIGNORE_ENTRY_CONFIG) {
        missing.push(GITIGNORE_ENTRY_CONFIG);
    }
    if !has_entry(GITIGNORE_ENTRY_BACKUPS) {
        missing.push(GITIGNORE_ENTRY_BACKUPS);
    }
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

/// 读取 `app_data_dir/mcp-project-configs.json` 中已登记的项目级配置目录列表。
pub fn read_registered_project_configs(app_data_dir: &Path) -> Vec<String> {
    let path = app_data_dir.join(PROJECT_CONFIGS_REGISTRY_FILENAME);
    if assert_no_symlink_or_reparse_in_scope(&path, Some(app_data_dir)).is_err() {
        return Vec::new();
    }
    let Ok(meta) = std::fs::symlink_metadata(&path) else {
        return Vec::new();
    };
    if metadata_is_symlink_or_reparse_point(&meta) || !meta.is_file() {
        return Vec::new();
    }
    let Ok(raw) = std::fs::read_to_string(&path) else {
        return Vec::new();
    };
    let Ok(parsed) = serde_json::from_str::<PersistedProjectConfigs>(&raw) else {
        return Vec::new();
    };
    parsed
        .projects
        .into_iter()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .take(MAX_REGISTERED_PROJECT_CONFIGS)
        .collect()
}

fn write_registered_project_configs(
    app_data_dir: &Path,
    projects: &[String],
) -> Result<(), String> {
    std::fs::create_dir_all(app_data_dir)
        .ctx("failed to prepare app data dir for mcp project configs")?;
    let path = app_data_dir.join(PROJECT_CONFIGS_REGISTRY_FILENAME);
    assert_no_symlink_or_reparse_in_scope(&path, Some(app_data_dir))?;
    let payload = PersistedProjectConfigs {
        version: 1,
        projects: projects.to_vec(),
    };
    let mut bytes =
        serde_json::to_vec_pretty(&payload).ctx("failed to serialize mcp project configs")?;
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
    let mut current = read_registered_project_configs(app_data_dir);
    let already_exists = current
        .iter()
        .any(|existing| normalized_key(Path::new(existing)) == key);
    current.retain(|existing| normalized_key(Path::new(existing)) != key);
    current.insert(0, display);
    if current.len() > MAX_REGISTERED_PROJECT_CONFIGS {
        current.truncate(MAX_REGISTERED_PROJECT_CONFIGS);
    }
    write_registered_project_configs(app_data_dir, &current)?;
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

/// 启动/自启动漂移对账：仅当已登记项目级 `mcp_config.json` 存在令牌/端口漂移或 `force_sync == true` 时原子写回。
/// 返回 `(synced_paths, warnings)`。
pub fn reconcile_registered_project_mcp_configs_if_drifted(
    app_data_dir: &Path,
    port: u16,
    tokens: &auth::ProfileTokens,
    force_sync: bool,
) -> (Vec<String>, Vec<String>) {
    let registered = read_registered_project_configs(app_data_dir);
    let mut synced = Vec::new();
    let mut warnings = Vec::new();
    for raw_root in registered {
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
    (synced, warnings)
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
}
