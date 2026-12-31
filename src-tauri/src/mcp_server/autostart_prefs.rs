// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

//! 外部控制 UI 显式 opt-in 启动时自动恢复本地 MCP 偏好持久化（`app_data_dir/mcp-server-autostart.json`）。
//!
//! 安全不变量（fail-closed）：
//! - 默认关闭（缺失文件、损坏 JSON、非普通文件或含符号链接/重解析点时一律返回 `enabled = false`）；
//! - **UI 持久化自启仅允许 `read` 或 `project` 档位**；严禁 `full` / `auto` / `settings` 或任何未知值落盘与生效；
//! - 若 CLI `--mcp-autostart` / `--mcp-scope` 或 Env `NIKO_BUDDY_MCP_*` 已显式指定，则启动时优先尊重 CLI/Env，本偏好不越权覆盖。

use std::path::Path;

use serde::{Deserialize, Serialize};

use crate::agent_gate_policy::{
    assert_no_symlink_or_reparse_in_scope, metadata_is_symlink_or_reparse_point,
};
use crate::err_ctx::ResultCtxExt;

use super::session::SessionScope;

pub const MCP_AUTOSTART_PREFS_FILENAME: &str = "mcp-server-autostart.json";

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PersistedMcpAutostart {
    pub version: u32,
    pub enabled: bool,
    pub scope: String,
}

/// 返回给设置页的自动恢复配置快照。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct McpAutostartConfigDto {
    pub enabled: bool,
    pub scope: String,
    pub allowed_scopes: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub warning: Option<String>,
}

impl Default for McpAutostartConfigDto {
    fn default() -> Self {
        Self {
            enabled: false,
            scope: "read".to_string(),
            allowed_scopes: vec!["read".to_string(), "project".to_string()],
            warning: None,
        }
    }
}

/// 严格校验 UI 持久化自启权限域：仅接受 `"read"` 与 `"project"`，其余一律 fail-closed 拒绝。
pub fn parse_persisted_autostart_scope(raw: &str) -> Result<SessionScope, String> {
    match raw.trim().to_ascii_lowercase().as_str() {
        "read" => Ok(SessionScope::Read),
        "project" => Ok(SessionScope::Project),
        "full" => Err(
            "UI 自动恢复本地 MCP 仅允许 read 或 project 权限档，已拒绝 `full`（fail-closed：重启后 full 权限会被安全策略自动降级，如需 full 请在设置页「外部控制」通过 set_scope_in_place 即时热切，无需重连客户端）"
                .to_string(),
        ),
        other => Err(format!(
            "UI 自动恢复本地 MCP 仅允许 read 或 project 权限档，已拒绝 `{other}`（fail-closed）"
        )),
    }
}

/// 读取 `app_data_dir/mcp-server-autostart.json`；任何异常（损坏/符号链接/越权 scope）均 fail-closed 返回禁用状态与诊断告警。
pub fn read_autostart_prefs(app_data_dir: &Path) -> McpAutostartConfigDto {
    let path = app_data_dir.join(MCP_AUTOSTART_PREFS_FILENAME);
    if assert_no_symlink_or_reparse_in_scope(&path, Some(app_data_dir)).is_err() {
        return McpAutostartConfigDto {
            warning: Some("自动恢复配置文件含符号链接/重解析点，已按 fail-closed 禁用".into()),
            ..Default::default()
        };
    }
    let meta = match std::fs::symlink_metadata(&path) {
        Ok(m) => m,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            return McpAutostartConfigDto::default();
        }
        Err(_) => {
            return McpAutostartConfigDto {
                warning: Some("无法读取自动恢复配置文件，已按 fail-closed 禁用".into()),
                ..Default::default()
            };
        }
    };
    if metadata_is_symlink_or_reparse_point(&meta) || !meta.is_file() {
        return McpAutostartConfigDto {
            warning: Some("自动恢复配置文件不是普通文件，已按 fail-closed 禁用".into()),
            ..Default::default()
        };
    }
    let Ok(raw) = std::fs::read_to_string(&path) else {
        return McpAutostartConfigDto {
            warning: Some("读取自动恢复配置文件失败，已按 fail-closed 禁用".into()),
            ..Default::default()
        };
    };
    let parsed = match serde_json::from_str::<PersistedMcpAutostart>(&raw) {
        Ok(p) => p,
        Err(_) => {
            return McpAutostartConfigDto {
                warning: Some("自动恢复配置文件 JSON 损坏，已按 fail-closed 禁用".into()),
                ..Default::default()
            };
        }
    };
    if parsed.version != 1 {
        return McpAutostartConfigDto {
            warning: Some("自动恢复配置文件版本不受支持，已按 fail-closed 禁用".into()),
            ..Default::default()
        };
    }
    match parse_persisted_autostart_scope(&parsed.scope) {
        Ok(scope) => McpAutostartConfigDto {
            enabled: parsed.enabled,
            scope: scope.as_str().to_string(),
            allowed_scopes: vec!["read".to_string(), "project".to_string()],
            warning: None,
        },
        Err(msg) => McpAutostartConfigDto {
            enabled: false,
            scope: "read".to_string(),
            allowed_scopes: vec!["read".to_string(), "project".to_string()],
            warning: Some(msg),
        },
    }
}

/// 解析可供应用启动时使用的已持久化自启权限域；仅在 `enabled == true` 且校验通过时返回 `Some(scope)`。
pub fn read_persisted_autostart_target(app_data_dir: &Path) -> Option<SessionScope> {
    let dto = read_autostart_prefs(app_data_dir);
    if !dto.enabled || dto.warning.is_some() {
        return None;
    }
    parse_persisted_autostart_scope(&dto.scope).ok()
}

/// 校验并原子持久化 UI 自动恢复配置（严格拒绝 `full`/`auto`/`settings`/未知值）。
pub fn write_autostart_prefs(
    app_data_dir: &Path,
    enabled: bool,
    raw_scope: &str,
) -> Result<McpAutostartConfigDto, String> {
    let scope = parse_persisted_autostart_scope(raw_scope)?;
    std::fs::create_dir_all(app_data_dir)
        .ctx("failed to prepare app data dir for mcp autostart config")?;
    let path = app_data_dir.join(MCP_AUTOSTART_PREFS_FILENAME);
    assert_no_symlink_or_reparse_in_scope(&path, Some(app_data_dir))?;
    let payload = PersistedMcpAutostart {
        version: 1,
        enabled,
        scope: scope.as_str().to_string(),
    };
    let mut bytes =
        serde_json::to_vec_pretty(&payload).ctx("failed to serialize mcp autostart config")?;
    bytes.push(b'\n');
    crate::commands::fs::write_atomic_physical_bytes(&path, &bytes)
        .ctx("failed to persist mcp autostart config")?;
    Ok(McpAutostartConfigDto {
        enabled,
        scope: scope.as_str().to_string(),
        allowed_scopes: vec!["read".to_string(), "project".to_string()],
        warning: None,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    fn temp_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "niko-buddy-autostart-{tag}-{}",
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(&dir).expect("create temp dir");
        dir
    }

    #[test]
    fn scope_allowlist_accepts_read_project_and_rejects_elevated_scopes() {
        assert_eq!(
            parse_persisted_autostart_scope("read").unwrap(),
            SessionScope::Read
        );
        assert_eq!(
            parse_persisted_autostart_scope("PROJECT").unwrap(),
            SessionScope::Project
        );
        for forbidden in ["full", "auto", "settings", "admin", ""] {
            assert!(
                parse_persisted_autostart_scope(forbidden).is_err(),
                "{forbidden} must be rejected"
            );
        }
    }

    #[test]
    fn persistence_roundtrip_and_fail_closed_on_tampered_or_corrupt_files() {
        let dir = temp_dir("roundtrip");
        assert!(!read_autostart_prefs(&dir).enabled);
        assert_eq!(read_persisted_autostart_target(&dir), None);

        let saved = write_autostart_prefs(&dir, true, "project").expect("save project autostart");
        assert!(saved.enabled);
        assert_eq!(saved.scope, "project");
        assert_eq!(
            read_persisted_autostart_target(&dir),
            Some(SessionScope::Project)
        );

        assert!(write_autostart_prefs(&dir, true, "full").is_err());
        assert!(write_autostart_prefs(&dir, true, "auto").is_err());
        assert!(write_autostart_prefs(&dir, true, "settings").is_err());

        // 篡改为 full 后读取必须 fail-closed 禁用
        std::fs::write(
            dir.join(MCP_AUTOSTART_PREFS_FILENAME),
            r#"{"version":1,"enabled":true,"scope":"full"}"#,
        )
        .unwrap();
        let tampered = read_autostart_prefs(&dir);
        assert!(!tampered.enabled);
        assert_eq!(tampered.scope, "read");
        assert!(tampered.warning.is_some());
        assert_eq!(read_persisted_autostart_target(&dir), None);

        // 损坏 JSON fail-closed
        std::fs::write(dir.join(MCP_AUTOSTART_PREFS_FILENAME), "{bad").unwrap();
        let corrupt = read_autostart_prefs(&dir);
        assert!(!corrupt.enabled);
        assert!(corrupt.warning.is_some());

        // 版本不匹配 fail-closed
        std::fs::write(
            dir.join(MCP_AUTOSTART_PREFS_FILENAME),
            r#"{"version":9,"enabled":true,"scope":"read"}"#,
        )
        .unwrap();
        let wrong_ver = read_autostart_prefs(&dir);
        assert!(!wrong_ver.enabled);
        assert!(wrong_ver.warning.is_some());

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn issue_217_full_scope_downgrade_error_explains_policy_and_in_place_elevation() {
        let msg = super::super::format_insufficient_scope_message(
            "chapter.commit_bundle",
            SessionScope::Full,
            SessionScope::Project,
        );
        assert!(msg.contains("权限不足"));
        assert!(msg.contains("scope=\"full\""));
        assert!(msg.contains("scope=\"project\""));
        assert!(msg.contains("自动降级"));
        assert!(msg.contains("set_scope_in_place"));
        assert!(msg.contains("无需重新连接客户端"));

        let err_full = parse_persisted_autostart_scope("full").unwrap_err();
        assert!(err_full.contains("自动降级"));
        assert!(err_full.contains("set_scope_in_place"));
    }
}
