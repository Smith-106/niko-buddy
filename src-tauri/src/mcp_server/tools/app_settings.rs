use std::path::{Path, PathBuf};

use serde_json::{json, Value};

use crate::mcp_server::protocol::SERVER_VERSION;
use crate::mcp_server::registry::ToolError;
use crate::mcp_server::session::SessionScope;
use crate::mcp_server::state_bridge::StateQuery;

use super::shared::{ToolContext, ToolFuture};

/// `app.status` —— 应用与 MCP 服务端自身的状态。
///
/// 不读项目、不读设置：它回答的是「我在跟谁说话、它什么版本、什么模式」，以及
/// **这一次请求**带着哪一档权限（`readOnly` / `scope` 都取自请求局部上下文，
/// 不取服务器基础 scope，也不取客户端参数推断）。
pub struct AppStatusTool;

impl crate::mcp_server::registry::McpTool for AppStatusTool {
    fn name(&self) -> &'static str {
        "app.status"
    }

    fn description(&self) -> &'static str {
        "Application and MCP server status: version, build mode, listen port. Reads nothing from the project."
    }

    fn input_schema(&self) -> Value {
        json!({ "type": "object", "properties": {}, "additionalProperties": false })
    }

    fn call<'a>(
        &'a self,
        ctx: &'a ToolContext,
        _args: &'a Value,
    ) -> ToolFuture<'a, Result<Value, ToolError>> {
        Box::pin(async move {
            let scope = ctx.caller_scope;
            #[cfg(debug_assertions)]
            let mode = "dev";
            #[cfg(not(debug_assertions))]
            let mode = "production";
            Ok(json!({
                "version": SERVER_VERSION,
                "mode": mode,
                "listen": format!("127.0.0.1:{}", ctx.port),
                "port": ctx.port,
                "endpoint": format!("http://127.0.0.1:{}/mcp", ctx.port),
                "portSource": ctx.port_source().as_str(),
                "officialConfig": {
                    "portConfigFile": crate::mcp_server::MCP_SERVER_PORT_FILENAME,
                    "envVars": [
                        crate::mcp_server::ENV_MCP_PORT,
                        crate::mcp_server::ENV_MCP_AUTOSTART,
                        crate::mcp_server::ENV_MCP_SCOPE
                    ],
                    "cliFlags": [
                        crate::mcp_server::CLI_FLAG_MCP_PORT,
                        crate::mcp_server::CLI_FLAG_MCP_AUTOSTART,
                        crate::mcp_server::CLI_FLAG_MCP_SCOPE
                    ]
                },
                // 只读档 = 没有任何写能力；其余档虽非只读，也不等于有直写正文
                // 权限（那仍是 `full` 的逐会话授权），故同时回 `scope` 让人看清。
                "readOnly": scope == SessionScope::Read,
                "scope": scope.as_str(),
                "profile": ctx.caller_profile.as_str(),
            }))
        })
    }
}

/// `settings.schema` —— 设置目录全量。
pub struct SettingsSchemaTool;

impl crate::mcp_server::registry::McpTool for SettingsSchemaTool {
    fn name(&self) -> &'static str {
        "settings.schema"
    }

    fn description(&self) -> &'static str {
        "Full settings catalog: key, storage, kind, defaultValue, enumValues, scope, human label."
    }

    fn input_schema(&self) -> Value {
        json!({ "type": "object", "properties": {}, "additionalProperties": false })
    }

    fn call<'a>(
        &'a self,
        ctx: &'a ToolContext,
        _args: &'a Value,
    ) -> ToolFuture<'a, Result<Value, ToolError>> {
        Box::pin(async move { ctx.bridge_query(StateQuery::new("schema")).await })
    }
}

/// `settings.list` —— 全部设置的当前值。
///
/// 凭据类只回「已配置/未配置」，永不明文——这是 C-009 在工具层的落实。
pub struct SettingsListTool;

impl crate::mcp_server::registry::McpTool for SettingsListTool {
    fn name(&self) -> &'static str {
        "settings.list"
    }

    fn description(&self) -> &'static str {
        "Current value of every registered setting. Secret categories report configured/not-configured only, never plaintext."
    }

    fn input_schema(&self) -> Value {
        json!({ "type": "object", "properties": {}, "additionalProperties": false })
    }

    fn call<'a>(
        &'a self,
        ctx: &'a ToolContext,
        _args: &'a Value,
    ) -> ToolFuture<'a, Result<Value, ToolError>> {
        Box::pin(async move { ctx.bridge_query(StateQuery::new("list")).await })
    }
}

/// `settings.get` —— 单个设置的值。未登记键由前端白名单拒绝。
pub struct SettingsGetTool;

impl crate::mcp_server::registry::McpTool for SettingsGetTool {
    fn name(&self) -> &'static str {
        "settings.get"
    }

    fn description(&self) -> &'static str {
        "Read one registered setting by key. Unregistered keys are rejected by the bridge whitelist."
    }

    fn input_schema(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "key": { "type": "string", "description": "Registered setting key, e.g. lk-graph-edge-style" }
            },
            "required": ["key"],
            "additionalProperties": false
        })
    }

    fn call<'a>(
        &'a self,
        ctx: &'a ToolContext,
        args: &'a Value,
    ) -> ToolFuture<'a, Result<Value, ToolError>> {
        Box::pin(async move {
            let Some(key) = args.get("key").and_then(|v| v.as_str()) else {
                return Err(ToolError::invalid_params(
                    "settings.get requires string argument `key`",
                ));
            };
            if key.trim().is_empty() {
                return Err(ToolError::invalid_params("`key` must not be empty"));
            }
            ctx.bridge_query(StateQuery::with_key("get", key)).await
        })
    }
}

/// `settings.set` —— 修改一个已登记设置项（P1 唯一的写工具）。
///
/// ## 为什么审计写在 Rust 而不是前端
///
/// 审计的用途是「事后能查外部 Agent 改过什么」。如果由前端写，前端崩了/被绕过就
/// 没有痕迹，而 Rust 这一层是每次调用必经之路。审计**没有开关**：不是配置项，
/// 没有「关闭审计」的分支——这是设计约束，不是遗漏。
///
/// ## 为什么先开文件再写入
///
/// 顺序是「先确保审计可落盘 → 再改设置 → 再写审计行」。反过来（先改再写审计）
/// 一旦落盘失败就会出现「改了但没有痕迹」的状态。先开文件把这种情况挡在前面。
///
/// ## 为什么没有项目就拒绝
///
/// 审计路径是项目相对的 `.novel/audit/external-writes.jsonl`。没有项目就没有
/// 审计落点；此时放行等于允许一次无痕写入，所以直接拒绝并说明原因。
pub struct SettingsSetTool;

/// 一条外部写入审计记录（append-only JSONL 的一行）。
#[derive(Debug, serde::Serialize)]
pub(super) struct ExternalWriteAudit<'a> {
    pub(super) ts: String,
    pub(super) source: &'a str,
    pub(super) tool: &'a str,
    pub(super) key: &'a str,
    pub(super) before_hash: String,
    pub(super) after_hash: String,
}

/// 值 → 稳定字符串 → sha256 十六进制。
///
/// 用 JSON 序列化而不是 `Debug`：前者对同一值稳定，且能区分 `"1"` 与 `1`。
pub(super) fn value_hash(value: &Value) -> String {
    use sha2::{Digest, Sha256};
    let text = match serde_json::to_string(value) {
        Ok(s) => s,
        Err(_) => "null".to_string(),
    };
    let mut hasher = Sha256::new();
    hasher.update(text.as_bytes());
    format!("{:x}", hasher.finalize())
}

impl crate::mcp_server::registry::McpTool for SettingsSetTool {
    fn name(&self) -> &'static str {
        "settings.set"
    }

    fn description(&self) -> &'static str {
        "Change one registered setting. Takes effect immediately in the UI and persists across restart. Every write is appended to .novel/audit/external-writes.jsonl. Secret values cannot be written."
    }

    fn input_schema(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "key": { "type": "string", "description": "Registered setting key, e.g. theme or niko-buddy-ui-font-size-scale" },
                "value": {
                    "description": "New value. Type must match the schema: number for numeric keys, boolean for switches, string for enums/models. Out-of-range values are rejected, never clamped."
                }
            },
            "required": ["key", "value"],
            "additionalProperties": false
        })
    }

    fn required_scope(&self) -> crate::mcp_server::session::SessionScope {
        // 唯一的写工具：权限闸门在 mod.rs 的请求管线里统一比对。
        crate::mcp_server::session::SessionScope::Settings
    }

    fn call<'a>(
        &'a self,
        ctx: &'a ToolContext,
        args: &'a Value,
    ) -> ToolFuture<'a, Result<Value, ToolError>> {
        Box::pin(async move {
            let Some(key) = args.get("key").and_then(|v| v.as_str()) else {
                return Err(ToolError::invalid_params(
                    "settings.set requires string argument `key`",
                ));
            };
            if key.trim().is_empty() {
                return Err(ToolError::invalid_params("`key` must not be empty"));
            }
            // `value` 必须显式给出：`null` 是合法值（清除模型选择），缺字段不是。
            let Some(value) = args.get("value") else {
                return Err(ToolError::invalid_params(
                    "settings.set requires argument `value`",
                ));
            };

            // 审计落点先就位，避免"改了但没有痕迹"；验证可写后立即释放句柄，不在 .await 期间占用文件锁。
            let project_path = ctx.project_path().await?;
            let project_path_probe = project_path.clone();
            let audit_probe = tokio::task::spawn_blocking(move || -> Result<PathBuf, ToolError> {
                let (audit_file, audit_path) =
                    super::direct_write::open_audit_log(Path::new(&project_path_probe))?;
                drop(audit_file);
                Ok(audit_path)
            })
            .await;
            let audit_path = match audit_probe {
                Ok(res) => res?,
                Err(e) => {
                    return Err(ToolError::internal(format!(
                        "settings.set 审计检查任务异常: {e}"
                    )));
                }
            };

            let outcome = ctx
                .bridge_query(StateQuery::with_key("set", key).with_value(value.clone()))
                .await?;

            let before_hash = value_hash(outcome.get("before").unwrap_or(&Value::Null));
            let after_hash = value_hash(outcome.get("after").unwrap_or(&Value::Null));
            let key_owned = key.to_string();
            let before_hash_for_audit = before_hash.clone();
            let after_hash_for_audit = after_hash.clone();
            let audit_task = tokio::task::spawn_blocking(move || -> Result<(), String> {
                let (mut audit_file, _) =
                    match super::direct_write::open_audit_log(Path::new(&project_path)) {
                        Ok(pair) => pair,
                        Err(e) => return Err(e.message),
                    };
                let record = ExternalWriteAudit {
                    ts: chrono::Utc::now().to_rfc3339(),
                    source: "external_agent",
                    tool: "settings.set",
                    key: &key_owned,
                    before_hash: before_hash_for_audit,
                    after_hash: after_hash_for_audit,
                };
                super::direct_write::sync_audit_line(&mut audit_file, &record)
            })
            .await;
            let audit_write = match audit_task {
                Ok(res) => res,
                Err(e) => {
                    return Err(ToolError::internal(format!(
                        "设置已修改（{key}），但审计落盘任务异常: {e}。请检查 {} 的可写性。",
                        audit_path.display()
                    )));
                }
            };
            if let Err(e) = audit_write {
                // 写入已生效、审计没落盘：必须显式报出来，不能让调用方以为没发生。
                return Err(ToolError::internal(format!(
                    "设置已修改（{key}），但审计落盘失败: {e}。请检查 {} 的可写性。",
                    audit_path.display()
                )));
            }

            Ok(json!({
                "key": key,
                "storage": outcome.get("storage").cloned().unwrap_or(Value::Null),
                "before": outcome.get("before").cloned().unwrap_or(Value::Null),
                "after": outcome.get("after").cloned().unwrap_or(Value::Null),
                "audit": {
                    "path": audit_path.display().to_string(),
                    "beforeHash": before_hash,
                    "afterHash": after_hash,
                }
            }))
        })
    }
}

#[cfg(test)]
#[path = "app_settings_tests.rs"]
mod tests;
