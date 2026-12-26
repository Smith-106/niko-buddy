// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

//! 官方 MCP 服务端运维控制工具（`mcp.set_port`、`mcp.sync_client_config`）。
//!
//! 为外部 Agent 提供官方文档化、经鉴权、带审计日志的正规接口，替代「修改私有内部文件」或
//! 「模拟鼠标点击 UI」等不合规路径：
//! - 均声明 `SessionScope::Settings`，并仅在 `ToolProfile::FullLegacy` 管理档位曝光（对写作/审校/架构档物理隔离）。
//! - `mcp.set_port`：严格限制 `127.0.0.1` 回环与 `1024..=65535` 端口区间，先绑定新端口并原子持久化
//!   `mcp-server-port.json`，再在响应刷出后平滑关闭旧监听，端口冲突时零中断回滚。
//! - `mcp.sync_client_config`：服务端直读 OS 凭据库并原子写入 `~/.gemini/config/mcp_config.json`，
//!   绝不向调用方或日志返回明文 Bearer Token。

use std::path::Path;

use serde_json::{json, Value};

use crate::mcp_server::handle::{MAX_CONFIGURABLE_PORT, MIN_CONFIGURABLE_PORT};
use crate::mcp_server::registry::{McpTool, ToolError};
use crate::mcp_server::session::{SessionScope, ToolProfile};
use crate::mcp_server::startup_config::McpPortSource;

use super::app_settings::{value_hash, ExternalWriteAudit};
use super::shared::{
    normalize_strict_object_args, optional_bool, optional_enum_str, optional_int_in_range,
    ToolContext, ToolFuture,
};

const VALID_PROFILES: [&str; 4] = ["writer-sub", "reviewer", "architect", "full-legacy"];

/// 运行时无关的 MCP 服务端控制后端抽象（支持生产 `Wry`、`MockRuntime` 与单测桩实现）。
pub(crate) trait McpControlBackend: Send + Sync {
    /// 返回当前生效端口的配置来源（`cli` / `env` / `persisted` / `default`）。
    fn port_source(&self) -> McpPortSource;

    /// 事务性切换并持久化本地回环 MCP 监听端口（旧监听延迟平滑关闭，确保本次 JSON-RPC 响应完整送达）。
    fn set_port(
        &self,
        port: u16,
        sync_antigravity_config: bool,
    ) -> ToolFuture<'static, Result<Value, ToolError>>;

    /// 原子同步 `~/.gemini/config/mcp_config.json`（仅返回脱敏状态与指纹，零明文 Token）。
    fn sync_client_config(
        &self,
        profile: ToolProfile,
        dual_profile: bool,
        compact: bool,
    ) -> ToolFuture<'static, Result<Value, ToolError>>;
}

async fn append_best_effort_project_audit(
    ctx: &ToolContext,
    tool: &'static str,
    key: &'static str,
    before: Value,
    after: Value,
) -> Option<String> {
    let project_path = ctx.project_path().await.ok()?;
    let before_hash = value_hash(&before);
    let after_hash = value_hash(&after);
    tokio::task::spawn_blocking(move || -> Option<String> {
        let (mut audit_file, audit_path) =
            super::direct_write::open_audit_log(Path::new(&project_path)).ok()?;
        let record = ExternalWriteAudit {
            ts: chrono::Utc::now().to_rfc3339(),
            source: "external_agent",
            tool,
            key,
            before_hash,
            after_hash,
        };
        super::direct_write::sync_audit_line(&mut audit_file, &record).ok()?;
        Some(audit_path.display().to_string())
    })
    .await
    .ok()
    .flatten()
}

fn parse_set_port_args(tool: &str, args: &Value) -> Result<(u16, bool), ToolError> {
    let map =
        normalize_strict_object_args(args, tool, &["port", "syncAntigravityConfig"], &["port"])?;
    let normalized = Value::Object(map);
    let Some(port_u64) = optional_int_in_range(
        &normalized,
        tool,
        "port",
        u64::from(MIN_CONFIGURABLE_PORT),
        u64::from(MAX_CONFIGURABLE_PORT),
    )?
    else {
        return Err(ToolError::invalid_params(format!(
            "{tool}: `port` 必须为 {MIN_CONFIGURABLE_PORT}-{MAX_CONFIGURABLE_PORT} 之间的整数"
        )));
    };
    let Ok(port) = u16::try_from(port_u64) else {
        return Err(ToolError::invalid_params(format!(
            "{tool}: `port` 越界（允许 {MIN_CONFIGURABLE_PORT}-{MAX_CONFIGURABLE_PORT}）"
        )));
    };
    let sync_ag = optional_bool(&normalized, tool, "syncAntigravityConfig")?.unwrap_or(true);
    Ok((port, sync_ag))
}

fn parse_sync_client_config_args(
    tool: &str,
    args: &Value,
) -> Result<(ToolProfile, bool, bool), ToolError> {
    let map =
        normalize_strict_object_args(args, tool, &["profile", "dualProfile", "compact"], &[])?;
    let normalized = Value::Object(map);
    let profile = match optional_enum_str(&normalized, tool, "profile", &VALID_PROFILES)? {
        Some(raw) => match ToolProfile::parse(raw) {
            Some(p) => p,
            None => {
                return Err(ToolError::invalid_params(format!(
                    "{tool}: 未知 profile `{raw}`"
                )))
            }
        },
        None => ToolProfile::WriterSub,
    };
    let dual = optional_bool(&normalized, tool, "dualProfile")?.unwrap_or(false);
    let compact = optional_bool(&normalized, tool, "compact")?.unwrap_or(true);
    Ok((profile, dual, compact))
}

/// `mcp.set_port` —— 经鉴权修改并持久化本地回环 MCP 监听端口（1024..=65535）。
pub struct McpSetPortTool;

impl McpTool for McpSetPortTool {
    fn name(&self) -> &'static str {
        "mcp.set_port"
    }

    fn description(&self) -> &'static str {
        "Change and persist the local loopback (127.0.0.1) MCP listening port (1024-65535). Transactionally pre-binds the new port before persisting mcp-server-port.json and gracefully retiring the previous listener; leaves the active listener intact on port conflict."
    }

    fn required_scope(&self) -> SessionScope {
        SessionScope::Settings
    }

    fn input_schema(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "port": {
                    "type": "integer",
                    "minimum": MIN_CONFIGURABLE_PORT,
                    "maximum": MAX_CONFIGURABLE_PORT,
                    "description": "Target local loopback port on 127.0.0.1 (1024-65535, default 45871)."
                },
                "syncAntigravityConfig": {
                    "type": "boolean",
                    "description": "Best-effort sync ~/.gemini/config/mcp_config.json to the new port after switching (default: true)."
                }
            },
            "required": ["port"],
            "additionalProperties": false
        })
    }

    fn call<'a>(
        &'a self,
        ctx: &'a ToolContext,
        args: &'a Value,
    ) -> ToolFuture<'a, Result<Value, ToolError>> {
        let parsed = parse_set_port_args(self.name(), args);

        Box::pin(async move {
            let (port, sync_ag) = parsed?;
            let backend = ctx.mcp_control()?;
            let prev_port = ctx.port;
            let mut result = backend.set_port(port, sync_ag).await?;
            let project_audit_path = append_best_effort_project_audit(
                ctx,
                "mcp.set_port",
                "mcp_server_port",
                json!(prev_port),
                json!(port),
            )
            .await;
            if let Some(obj) = result.as_object_mut() {
                if let Some(path) = project_audit_path {
                    obj.insert("auditLogPath".to_string(), json!(path));
                }
            }
            log::info!(
                "[mcp_audit] tool=mcp.set_port prev_port={prev_port} new_port={port} sync_ag={sync_ag}"
            );
            Ok(result)
        })
    }
}

/// `mcp.sync_client_config` —— 原子同步本机 Antigravity 全局 `mcp_config.json`（零明文泄露）。
pub struct McpSyncClientConfigTool;

impl McpTool for McpSyncClientConfigTool {
    fn name(&self) -> &'static str {
        "mcp.sync_client_config"
    }

    fn description(&self) -> &'static str {
        "Atomically sync ~/.gemini/config/mcp_config.json with the current local loopback MCP port and OS-vault Bearer tokens (creates backup; returns masked token status only, never plaintext secrets)."
    }

    fn required_scope(&self) -> SessionScope {
        SessionScope::Settings
    }

    fn input_schema(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "profile": {
                    "type": "string",
                    "enum": VALID_PROFILES,
                    "description": "Target MCP tool profile for single-entry mode (default: writer-sub)."
                },
                "dualProfile": {
                    "type": "boolean",
                    "description": "Write isolated dual entries (niko-buddy-writer + niko-buddy-reviewer) instead of a single entry (default: false)."
                },
                "compact": {
                    "type": "boolean",
                    "description": "Enable ?compact=1 initial tool listing to reduce context token footprint (default: true)."
                }
            },
            "additionalProperties": false
        })
    }

    fn call<'a>(
        &'a self,
        ctx: &'a ToolContext,
        args: &'a Value,
    ) -> ToolFuture<'a, Result<Value, ToolError>> {
        let parsed = parse_sync_client_config_args(self.name(), args);

        Box::pin(async move {
            let (profile, dual, compact) = parsed?;
            let backend = ctx.mcp_control()?;
            let result = backend.sync_client_config(profile, dual, compact).await?;
            log::info!(
                "[mcp_audit] tool=mcp.sync_client_config profile={} dual={} compact={}",
                profile.as_str(),
                dual,
                compact
            );
            Ok(result)
        })
    }
}

#[cfg(test)]
#[path = "mcp_control_tests.rs"]
mod tests;
