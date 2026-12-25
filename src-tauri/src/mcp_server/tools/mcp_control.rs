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
        let tool = self.name();
        let parsed = (|| -> Result<(u16, bool), ToolError> {
            let map = normalize_strict_object_args(
                args,
                tool,
                &["port", "syncAntigravityConfig"],
                &["port"],
            )?;
            let normalized = Value::Object(map);
            let port_u64 = optional_int_in_range(
                &normalized,
                tool,
                "port",
                u64::from(MIN_CONFIGURABLE_PORT),
                u64::from(MAX_CONFIGURABLE_PORT),
            )?
            .ok_or_else(|| {
                ToolError::invalid_params(format!(
                    "{tool}: `port` 必须为 {MIN_CONFIGURABLE_PORT}-{MAX_CONFIGURABLE_PORT} 之间的整数"
                ))
            })?;
            let port = u16::try_from(port_u64).map_err(|_| {
                ToolError::invalid_params(format!(
                    "{tool}: `port` 越界（允许 {MIN_CONFIGURABLE_PORT}-{MAX_CONFIGURABLE_PORT}）"
                ))
            })?;
            let sync_ag =
                optional_bool(&normalized, tool, "syncAntigravityConfig")?.unwrap_or(true);
            Ok((port, sync_ag))
        })();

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
        let tool = self.name();
        let parsed = (|| -> Result<(ToolProfile, bool, bool), ToolError> {
            let map = normalize_strict_object_args(
                args,
                tool,
                &["profile", "dualProfile", "compact"],
                &[],
            )?;
            let normalized = Value::Object(map);
            let profile = match optional_enum_str(&normalized, tool, "profile", &VALID_PROFILES)? {
                Some(raw) => ToolProfile::parse(raw).ok_or_else(|| {
                    ToolError::invalid_params(format!("{tool}: 未知 profile `{raw}`"))
                })?,
                None => ToolProfile::WriterSub,
            };
            let dual = optional_bool(&normalized, tool, "dualProfile")?.unwrap_or(false);
            let compact = optional_bool(&normalized, tool, "compact")?.unwrap_or(true);
            Ok((profile, dual, compact))
        })();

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
mod tests {
    use super::*;
    use std::sync::{Arc, Mutex};

    struct StubMcpControlBackend {
        source: McpPortSource,
        calls: Mutex<Vec<String>>,
    }

    impl McpControlBackend for StubMcpControlBackend {
        fn port_source(&self) -> McpPortSource {
            self.source
        }

        fn set_port(
            &self,
            port: u16,
            sync_antigravity_config: bool,
        ) -> ToolFuture<'static, Result<Value, ToolError>> {
            self.calls
                .lock()
                .unwrap()
                .push(format!("set_port:{port}:{sync_antigravity_config}"));
            Box::pin(async move {
                Ok(json!({
                    "previousPort": 45871,
                    "port": port,
                    "endpoint": format!("http://127.0.0.1:{port}/mcp"),
                    "persisted": true,
                    "portSource": "persisted",
                    "antigravityConfigSynced": sync_antigravity_config,
                    "reconnectRequired": port != 45871,
                }))
            })
        }

        fn sync_client_config(
            &self,
            profile: ToolProfile,
            dual_profile: bool,
            compact: bool,
        ) -> ToolFuture<'static, Result<Value, ToolError>> {
            self.calls.lock().unwrap().push(format!(
                "sync:{}:{dual_profile}:{compact}",
                profile.as_str()
            ));
            Box::pin(async move {
                Ok(json!({
                    "configPath": "/mock/.gemini/config/mcp_config.json",
                    "serverNames": if dual_profile {
                        json!(["niko-buddy-writer", "niko-buddy-reviewer"])
                    } else {
                        json!(["niko-buddy"])
                    },
                    "port": 45871,
                    "endpoint": "http://127.0.0.1:45871/mcp",
                    "compact": compact,
                }))
            })
        }
    }

    #[tokio::test]
    async fn mcp_set_port_validates_bounds_and_dispatches_to_backend() {
        let mut ctx = ToolContext::for_test();
        ctx.port = 45871;
        // 缺后端时报错
        let err = McpSetPortTool
            .call(&ctx, &json!({ "port": 45888 }))
            .await
            .expect_err("missing backend must fail");
        assert!(err.message.contains("MCP 控制后端不可用"));

        let backend = Arc::new(StubMcpControlBackend {
            source: McpPortSource::Env,
            calls: Mutex::new(Vec::new()),
        });
        ctx.mcp_control = Some(backend.clone());

        // 非法端口拒绝
        assert!(McpSetPortTool
            .call(&ctx, &json!({ "port": 80 }))
            .await
            .is_err());
        assert!(McpSetPortTool
            .call(&ctx, &json!({ "port": 70000 }))
            .await
            .is_err());
        assert!(McpSetPortTool.call(&ctx, &json!({})).await.is_err());

        // 合法端口通过
        let out = McpSetPortTool
            .call(
                &ctx,
                &json!({ "port": 45888, "syncAntigravityConfig": false }),
            )
            .await
            .expect("valid port");
        assert_eq!(out["port"], json!(45888));
        assert_eq!(out["endpoint"], json!("http://127.0.0.1:45888/mcp"));
        assert_eq!(out["reconnectRequired"], json!(true));
        assert_eq!(backend.port_source(), McpPortSource::Env);
        assert_eq!(
            *backend.calls.lock().unwrap(),
            vec!["set_port:45888:false".to_string()]
        );
    }

    #[tokio::test]
    async fn mcp_sync_client_config_validates_and_dispatches_to_backend() {
        let mut ctx = ToolContext::for_test();
        let backend = Arc::new(StubMcpControlBackend {
            source: McpPortSource::Default,
            calls: Mutex::new(Vec::new()),
        });
        ctx.mcp_control = Some(backend.clone());

        // 非法 profile 拒绝
        assert!(McpSyncClientConfigTool
            .call(&ctx, &json!({ "profile": "root" }))
            .await
            .is_err());

        // 默认参数与显式双档参数
        let default_res = McpSyncClientConfigTool
            .call(&ctx, &json!({}))
            .await
            .expect("default sync");
        assert_eq!(default_res["serverNames"], json!(["niko-buddy"]));

        let dual_res = McpSyncClientConfigTool
            .call(
                &ctx,
                &json!({ "profile": "architect", "dualProfile": true, "compact": false }),
            )
            .await
            .expect("dual sync");
        assert_eq!(
            dual_res["serverNames"],
            json!(["niko-buddy-writer", "niko-buddy-reviewer"])
        );
        assert_eq!(
            *backend.calls.lock().unwrap(),
            vec![
                "sync:writer-sub:false:true".to_string(),
                "sync:architect:true:false".to_string()
            ]
        );
    }

    #[tokio::test]
    async fn mcp_control_tools_cover_schema_scope_audit_write_and_error_paths() {
        use crate::mcp_server::state_bridge::BridgeOutcome;

        assert_eq!(McpSetPortTool.required_scope(), SessionScope::Settings);
        assert!(!McpSetPortTool.description().is_empty());
        assert!(McpSetPortTool.input_schema().is_object());
        assert_eq!(
            McpSyncClientConfigTool.required_scope(),
            SessionScope::Settings
        );
        assert!(!McpSyncClientConfigTool.description().is_empty());
        assert!(McpSyncClientConfigTool.input_schema().is_object());

        // Missing backend on mcp.sync_client_config
        let empty_ctx = ToolContext::for_test();
        assert!(McpSyncClientConfigTool
            .call(&empty_ctx, &json!({}))
            .await
            .is_err());

        // Temp project + mock bridge emitter so append_best_effort_project_audit writes real JSONL
        let proj = std::env::temp_dir().join(format!(
            "nb-mcp-control-audit-{}",
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(&proj).expect("create temp project");
        let proj_str = proj.to_string_lossy().into_owned();

        let mut ctx = ToolContext::for_test();
        ctx.port = 45871;
        let bridge = ctx.bridge.clone();
        let proj_for_cb = proj_str.clone();
        ctx.emit_event = Some(Arc::new(move |_ev, payload| {
            let id = payload["id"].as_str().unwrap().to_string();
            bridge.resolve(
                &id,
                BridgeOutcome {
                    ok: true,
                    value: Some(json!({ "projectPath": proj_for_cb })),
                    error: None,
                },
            );
            Ok(())
        }));
        let backend = Arc::new(StubMcpControlBackend {
            source: McpPortSource::Persisted,
            calls: Mutex::new(Vec::new()),
        });
        ctx.mcp_control = Some(backend);

        // Invalid types/unknown params rejected
        assert!(McpSetPortTool
            .call(&ctx, &json!({ "port": "45888" }))
            .await
            .is_err());
        assert!(McpSetPortTool
            .call(
                &ctx,
                &json!({ "port": 45888, "syncAntigravityConfig": "yes" })
            )
            .await
            .is_err());
        assert!(McpSetPortTool
            .call(&ctx, &json!({ "port": 45888, "extra": 1 }))
            .await
            .is_err());
        assert!(McpSyncClientConfigTool
            .call(&ctx, &json!({ "dualProfile": "yes" }))
            .await
            .is_err());
        assert!(McpSyncClientConfigTool
            .call(&ctx, &json!({ "compact": 1 }))
            .await
            .is_err());
        assert!(McpSyncClientConfigTool
            .call(&ctx, &json!({ "extra": true }))
            .await
            .is_err());

        // Successful call records project audit JSONL and injects auditLogPath
        let out = McpSetPortTool
            .call(&ctx, &json!({ "port": 45890 }))
            .await
            .expect("audited mcp.set_port ok");
        let audit_path = out["auditLogPath"]
            .as_str()
            .expect("auditLogPath populated");
        let audit_body = std::fs::read_to_string(audit_path).expect("read audit log");
        assert!(audit_body.contains("mcp.set_port"));
        assert!(audit_body.contains("mcp_server_port"));

        let _ = std::fs::remove_dir_all(&proj);
    }
}
