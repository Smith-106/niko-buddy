// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

//! MCP Stage 1 项目生命周期工具：`project.create`、`project.open`、`project.switch`。
//!
//! 安全与一致性边界：
//! - 全部工具均声明 `SessionScope::Project` 并进入 `privileged_tools()`；
//! - 严格禁止进入 `ToolProfile::Reviewer`（仅 `FullLegacy` / `WriterSub` / `Architect` 可见与调用）；
//! - 先经 Rust `TrustedWorkspacesStore` 校验目录或祖先链安全性（拒绝未配置工作区、非受信任路径、
//!   `..` 穿越、符号链接与 Windows Junction/重解析点），再委托 `commands::project` 落盘与注册运行时监听器；
//! - 通过状态桥 `project-activate` 异步等待前端完成 `hydrateProjectOnOpen`，校验回传路径一致后，
//!   再原子更新 `SessionInfo.bound_project_path` 并单调递增 `project_generation`。

use std::path::{Path, PathBuf};
use std::sync::Arc;

use serde_json::{json, Value};
use tauri::AppHandle;

use crate::agent_gate_policy::validate_safe_single_segment;
use crate::commands::project::{create_project_with_optional_app, open_project_with_optional_app};

use super::registry::ToolError;
use super::session::SessionScope;
use super::state_bridge::StateQuery;
use super::tools::{ToolContext, ToolFuture};
use super::trusted_workspaces::{
    clean_display_path, clean_existing_dir_forward, paths_refer_to_same_project,
    validate_basic_absolute_dir_syntax, TrustedWorkspacesStore,
};
use super::ToolResultCtxExt;

const CREATE_ALLOWED_KEYS: &[&str] = &["name", "parentDir"];
const PATH_ALLOWED_KEYS: &[&str] = &["path"];

fn require_object_with_allowed_keys<'a>(
    args: &'a Value,
    allowed: &[&str],
) -> Result<&'a serde_json::Map<String, Value>, ToolError> {
    let map = args
        .as_object()
        .ok_or_else(|| ToolError::invalid_params("arguments must be a JSON object"))?;
    for key in map.keys() {
        if !allowed.contains(&key.as_str()) {
            return Err(ToolError::invalid_params(format!(
                "unknown parameter '{key}'"
            )));
        }
    }
    Ok(map)
}

fn require_non_empty_str<'a>(
    map: &'a serde_json::Map<String, Value>,
    key: &str,
) -> Result<&'a str, ToolError> {
    let raw = map
        .get(key)
        .and_then(|v| v.as_str())
        .ok_or_else(|| ToolError::invalid_params(format!("missing required string '{key}'")))?;
    if raw.trim().is_empty() {
        return Err(ToolError::invalid_params(format!(
            "parameter '{key}' must not be empty"
        )));
    }
    Ok(raw)
}

fn validate_project_name(raw: &str) -> Result<String, ToolError> {
    if raw.trim() != raw {
        return Err(ToolError::invalid_params(
            "parameter 'name' must not contain leading or trailing whitespace",
        ));
    }
    let validated = validate_safe_single_segment(raw, "name").map_err(ToolError::invalid_params)?;
    if validated.ends_with('.')
        || validated
            .chars()
            .any(|c| matches!(c, '<' | '>' | '"' | '|' | '?' | '*'))
    {
        return Err(ToolError::invalid_params(
            "parameter 'name' contains disallowed filename characters",
        ));
    }
    Ok(validated.to_string())
}

fn require_trusted_store(ctx: &ToolContext) -> Result<Arc<TrustedWorkspacesStore>, ToolError> {
    let store = ctx
        .trusted_workspaces()
        .cloned()
        .ok_or_else(|| ToolError::internal("受信任工作区存储未就绪，已拒绝执行项目生命周期操作"))?;
    if store.get_roots().is_empty() {
        return Err(ToolError::permission(
            "未配置受信任工作区（trustedWorkspaces 为空），已按 fail-closed 策略拒绝操作；请先在「外部控制 -> 受信任工作区」添加允许的根目录。",
        ));
    }
    Ok(store)
}

fn map_trust_error(context: &str, err: String) -> ToolError {
    ToolError::permission(format!("{context}: {err}"))
}

fn map_open_trust_error(err: String) -> ToolError {
    if err.contains("does not exist") || err.contains("not a directory") {
        ToolError::invalid_params(format!("目标项目目录不存在或不是目录: {err}"))
    } else {
        map_trust_error("受信任工作区校验拒绝路径", err)
    }
}

fn map_project_command_error(err: String) -> ToolError {
    if err.contains("符号链接")
        || err.contains("重解析点")
        || err.contains("symlink")
        || err.contains("reparse")
    {
        ToolError::permission(err)
    } else if err.contains("目录已存在")
        || err.contains("不存在")
        || err.contains("不是目录")
        || err.contains("不能为空")
        || err.contains("不包含")
        || err.contains("不是有效")
        || err.contains("缺少项目标识")
        || err.contains("无法读取")
    {
        ToolError::invalid_params(err)
    } else if err.contains("FS_SCOPE_DENIED") {
        ToolError::permission(err)
    } else {
        ToolError::internal(err)
    }
}

fn bind_session_project_if_present(ctx: &ToolContext, canonical_project_path: &str) -> Option<u64> {
    let (Some(sid), Some(sessions)) = (ctx.session_id(), ctx.sessions()) else {
        return None;
    };
    sessions.bind_verified_project(sid, canonical_project_path)
}

async fn validate_activation_response_path_async(
    bridge_data: &Value,
    canonical_project_path: &str,
) -> Result<(), ToolError> {
    let reported = super::state_bridge::require_non_empty_string_field(bridge_data, "projectPath")
        .map_err(|reason| {
            ToolError::internal(format!(
                "UI 侧激活响应校验失败（{reason}，请求路径 '{}'），已中止会话绑定",
                canonical_project_path
            ))
        })?
        .to_string();
    let expected = canonical_project_path.to_string();
    let reported_for_check = reported.clone();
    let expected_for_check = expected.clone();
    let same = tokio::task::spawn_blocking(move || {
        paths_refer_to_same_project(&reported_for_check, &expected_for_check)
    })
    .await
    .tool_internal("UI 侧激活响应路径校验后台任务异常")?;
    if !same {
        return Err(ToolError::internal(format!(
            "UI 侧激活返回的项目路径 '{}' 与请求路径 '{}' 不一致，已中止会话绑定",
            reported, expected
        )));
    }
    Ok(())
}

type ReadyFn<'a> = Box<dyn FnOnce() -> Result<(), ToolError> + Send + 'a>;
type ActivateFuture<'a> = ToolFuture<'a, Result<Value, ToolError>>;
type ActivateFn<'a> = Box<dyn FnOnce(StateQuery) -> ActivateFuture<'a> + Send + 'a>;
type TrustedCheckFn<'a> = &'a dyn Fn(&Path) -> Result<bool, String>;
type CanonDirFn<'a> = &'a dyn Fn(&str) -> Result<String, String>;

struct LifecyclePathChecks<'a> {
    is_ancestor_trusted: TrustedCheckFn<'a>,
    is_target_trusted: TrustedCheckFn<'a>,
    canon_dir: CanonDirFn<'a>,
}

fn resolve_create_parent_with(
    stripped_parent: &Path,
    parent_raw: &str,
    name: &str,
    checks: LifecyclePathChecks<'_>,
) -> Result<PathBuf, ToolError> {
    let parent_trusted = (checks.is_ancestor_trusted)(stripped_parent)
        .map_err(|e| map_trust_error("受信任工作区校验拒绝 parentDir", e))?;
    if !parent_trusted {
        return Err(ToolError::permission(format!(
            "parentDir '{}' 不在任何已配置的受信任工作区内，已拒绝 project.create",
            clean_display_path(stripped_parent)
        )));
    }

    let normalized_parent = match (checks.canon_dir)(parent_raw) {
        Ok(canon_parent) => PathBuf::from(canon_parent),
        Err(canon_err) => match std::fs::symlink_metadata(stripped_parent) {
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => stripped_parent.to_path_buf(),
            _ => return Err(map_trust_error("parentDir 目录状态不安全", canon_err)),
        },
    };

    let candidate_target = normalized_parent.join(name);
    let target_trusted = (checks.is_target_trusted)(&candidate_target)
        .map_err(|e| map_trust_error("目标项目路径安全校验失败", e))?;
    if !target_trusted {
        return Err(ToolError::permission(format!(
            "目标项目路径 '{}' 超出受信任工作区范围，已拒绝 project.create",
            clean_display_path(&candidate_target)
        )));
    }
    Ok(normalized_parent)
}

fn resolve_open_path_with(
    stripped_path: &Path,
    raw_path: &str,
    mode: &str,
    checks: LifecyclePathChecks<'_>,
) -> Result<String, ToolError> {
    let ancestor_trusted = (checks.is_ancestor_trusted)(stripped_path)
        .map_err(|e| map_trust_error("受信任工作区安全校验失败", e))?;
    if !ancestor_trusted {
        return Err(ToolError::permission(format!(
            "路径 '{}' 不在任何已配置的受信任工作区内，已拒绝 project.{mode}",
            clean_display_path(stripped_path)
        )));
    }

    let trusted = (checks.is_target_trusted)(stripped_path).map_err(map_open_trust_error)?;
    if !trusted {
        return Err(ToolError::permission(format!(
            "路径 '{}' 不在任何已配置的受信任工作区内，已拒绝 project.{mode}",
            clean_display_path(stripped_path)
        )));
    }

    (checks.canon_dir)(raw_path).map_err(|e| map_trust_error("目标项目路径安全校验失败", e))
}

async fn execute_create_with(
    ctx: &ToolContext,
    args: &Value,
    app_handle: Option<AppHandle>,
    ensure_ready: ReadyFn<'_>,
    activate: ActivateFn<'_>,
) -> Result<Value, ToolError> {
    let map = require_object_with_allowed_keys(args, CREATE_ALLOWED_KEYS)?;
    let name = validate_project_name(require_non_empty_str(map, "name")?)?;
    let parent_raw = require_non_empty_str(map, "parentDir")?;

    let stripped_parent =
        validate_basic_absolute_dir_syntax(parent_raw).tool_invalid("invalid 'parentDir'")?;

    let store = require_trusted_store(ctx)?;
    let parent_raw_owned = parent_raw.to_string();
    let name_for_check = name.clone();
    let normalized_parent = tokio::task::spawn_blocking(move || -> Result<PathBuf, ToolError> {
        let is_trusted = |p: &Path| store.is_path_or_existing_ancestor_trusted(p);
        resolve_create_parent_with(
            &stripped_parent,
            &parent_raw_owned,
            &name_for_check,
            LifecyclePathChecks {
                is_ancestor_trusted: &is_trusted,
                is_target_trusted: &is_trusted,
                canon_dir: &clean_existing_dir_forward,
            },
        )
    })
    .await
    .tool_internal("project.create 路径安全校验后台任务失败")??;

    ensure_ready()?;

    let parent_str = clean_display_path(&normalized_parent).replace('\\', "/");
    let name_for_blocking = name.clone();
    let parent_for_blocking = parent_str;
    let (project, canonical_project_path) = tokio::task::spawn_blocking(move || {
        let project = create_project_with_optional_app(
            app_handle.as_ref(),
            name_for_blocking,
            parent_for_blocking,
        )
        .map_err(map_project_command_error)?;
        let canonical_project_path = clean_existing_dir_forward(&project.path)
            .tool_internal("project.create 完成后路径规范化校验失败")?;
        Ok::<_, ToolError>((project, canonical_project_path))
    })
    .await
    .tool_internal("project.create 后台任务执行失败")??;

    let bridge_data = activate(StateQuery::new("project-activate").with_params(json!({
        "path": canonical_project_path,
        "name": project.name,
        "mode": "create",
    })))
    .await?;
    validate_activation_response_path_async(&bridge_data, &canonical_project_path).await?;

    let project_generation = bind_session_project_if_present(ctx, &canonical_project_path);

    Ok(json!({
        "mode": "create",
        "projectName": project.name,
        "projectPath": canonical_project_path,
        "sessionId": ctx.session_id(),
        "projectGeneration": project_generation,
        "activated": true,
        "bridgeData": bridge_data,
    }))
}

async fn execute_open_or_switch_with(
    ctx: &ToolContext,
    args: &Value,
    mode: &'static str,
    app_handle: Option<AppHandle>,
    ensure_ready: ReadyFn<'_>,
    activate: ActivateFn<'_>,
) -> Result<Value, ToolError> {
    let map = require_object_with_allowed_keys(args, PATH_ALLOWED_KEYS)?;
    let raw_path = require_non_empty_str(map, "path")?;

    let stripped_path =
        validate_basic_absolute_dir_syntax(raw_path).tool_invalid("invalid 'path'")?;

    let store = require_trusted_store(ctx)?;
    let raw_path_owned = raw_path.to_string();
    let canonical_project_path =
        tokio::task::spawn_blocking(move || -> Result<String, ToolError> {
            let is_ancestor = |p: &Path| store.is_path_or_existing_ancestor_trusted(p);
            let is_target = |p: &Path| store.is_path_trusted_or_child(p);
            resolve_open_path_with(
                &stripped_path,
                &raw_path_owned,
                mode,
                LifecyclePathChecks {
                    is_ancestor_trusted: &is_ancestor,
                    is_target_trusted: &is_target,
                    canon_dir: &clean_existing_dir_forward,
                },
            )
        })
        .await
        .tool_internal_fmt(format_args!("project.{mode} 路径安全校验后台任务失败"))??;

    ensure_ready()?;

    let path_for_blocking = canonical_project_path.clone();
    let op_label = if mode == "open" {
        "project.open"
    } else {
        "project.switch"
    };
    let project = crate::panic_guard::run_guarded_blocking(op_label, move || {
        open_project_with_optional_app(app_handle.as_ref(), &path_for_blocking)
    })
    .await
    .map_err(map_project_command_error)?;

    let bridge_data = activate(StateQuery::new("project-activate").with_params(json!({
        "path": canonical_project_path,
        "name": project.name,
        "mode": mode,
    })))
    .await?;
    validate_activation_response_path_async(&bridge_data, &canonical_project_path).await?;

    let project_generation = bind_session_project_if_present(ctx, &canonical_project_path);

    Ok(json!({
        "mode": mode,
        "projectName": project.name,
        "projectPath": canonical_project_path,
        "sessionId": ctx.session_id(),
        "projectGeneration": project_generation,
        "activated": true,
        "bridgeData": bridge_data,
    }))
}

pub struct ProjectCreateTool;

impl super::registry::McpTool for ProjectCreateTool {
    fn name(&self) -> &'static str {
        "project.create"
    }

    fn description(&self) -> &'static str {
        "Create a new Niko Buddy project under a trusted workspace parent directory, activate it in the UI, and bind this MCP session to it. Requires Project scope; hidden in Reviewer profile."
    }

    fn input_schema(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "name": {
                    "type": "string",
                    "description": "Single-segment project directory name."
                },
                "parentDir": {
                    "type": "string",
                    "description": "Absolute path to an existing or nested parent directory inside a configured trusted workspace root."
                }
            },
            "required": ["name", "parentDir"],
            "additionalProperties": false
        })
    }

    fn required_scope(&self) -> SessionScope {
        SessionScope::Project
    }

    fn call<'a>(
        &'a self,
        ctx: &'a ToolContext,
        args: &'a Value,
    ) -> ToolFuture<'a, Result<Value, ToolError>> {
        Box::pin(async move {
            execute_create_with(
                ctx,
                args,
                ctx.clone_app(),
                Box::new(|| ctx.ensure_app_ready()),
                Box::new(|query| Box::pin(ctx.bridge_query(query))),
            )
            .await
        })
    }
}

pub struct ProjectOpenTool;

impl super::registry::McpTool for ProjectOpenTool {
    fn name(&self) -> &'static str {
        "project.open"
    }

    fn description(&self) -> &'static str {
        "Open an existing Niko Buddy project inside a trusted workspace directory, activate it in the UI, and bind this MCP session to it. Requires Project scope; hidden in Reviewer profile."
    }

    fn input_schema(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "path": {
                    "type": "string",
                    "description": "Absolute path to an existing Niko Buddy project directory inside a configured trusted workspace root."
                }
            },
            "required": ["path"],
            "additionalProperties": false
        })
    }

    fn required_scope(&self) -> SessionScope {
        SessionScope::Project
    }

    fn call<'a>(
        &'a self,
        ctx: &'a ToolContext,
        args: &'a Value,
    ) -> ToolFuture<'a, Result<Value, ToolError>> {
        Box::pin(async move {
            execute_open_or_switch_with(
                ctx,
                args,
                "open",
                ctx.clone_app(),
                Box::new(|| ctx.ensure_app_ready()),
                Box::new(|query| Box::pin(ctx.bridge_query(query))),
            )
            .await
        })
    }
}

pub struct ProjectSwitchTool;

impl super::registry::McpTool for ProjectSwitchTool {
    fn name(&self) -> &'static str {
        "project.switch"
    }

    fn description(&self) -> &'static str {
        "Switch the active Niko Buddy project to another existing project inside a trusted workspace directory, reload UI state, and rebind this MCP session (incrementing project_generation). Requires Project scope; hidden in Reviewer profile."
    }

    fn input_schema(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "path": {
                    "type": "string",
                    "description": "Absolute path to an existing Niko Buddy project directory inside a configured trusted workspace root."
                }
            },
            "required": ["path"],
            "additionalProperties": false
        })
    }

    fn required_scope(&self) -> SessionScope {
        SessionScope::Project
    }

    fn call<'a>(
        &'a self,
        ctx: &'a ToolContext,
        args: &'a Value,
    ) -> ToolFuture<'a, Result<Value, ToolError>> {
        Box::pin(async move {
            execute_open_or_switch_with(
                ctx,
                args,
                "switch",
                ctx.clone_app(),
                Box::new(|| ctx.ensure_app_ready()),
                Box::new(|query| Box::pin(ctx.bridge_query(query))),
            )
            .await
        })
    }
}

#[cfg(test)]
#[path = "project_lifecycle_tools_tests.rs"]
mod tests;

#[cfg(test)]
#[path = "project_lifecycle_tools_w3c2_tests.rs"]
mod w3c2_tests;

#[cfg(test)]
#[path = "project_lifecycle_tools_w3c5_tests.rs"]
mod w3c5_tests;
