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

use std::future::Future;
use std::path::PathBuf;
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
        || err.contains("无法读取")
    {
        ToolError::invalid_params(err)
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
    .map_err(|e| ToolError::internal(format!("UI 侧激活响应路径校验后台任务异常: {e}")))?;
    if !same {
        return Err(ToolError::internal(format!(
            "UI 侧激活返回的项目路径 '{}' 与请求路径 '{}' 不一致，已中止会话绑定",
            reported, expected
        )));
    }
    Ok(())
}

async fn execute_create_with<F, Fut, R>(
    ctx: &ToolContext,
    args: &Value,
    app_handle: Option<AppHandle>,
    ensure_ready: R,
    activate: F,
) -> Result<Value, ToolError>
where
    R: FnOnce() -> Result<(), ToolError>,
    F: FnOnce(StateQuery) -> Fut,
    Fut: Future<Output = Result<Value, ToolError>>,
{
    let map = require_object_with_allowed_keys(args, CREATE_ALLOWED_KEYS)?;
    let name = validate_project_name(require_non_empty_str(map, "name")?)?;
    let parent_raw = require_non_empty_str(map, "parentDir")?;

    let stripped_parent = validate_basic_absolute_dir_syntax(parent_raw)
        .map_err(|e| ToolError::invalid_params(format!("invalid 'parentDir': {e}")))?;

    let store = require_trusted_store(ctx)?;
    let parent_raw_owned = parent_raw.to_string();
    let name_for_check = name.clone();
    let normalized_parent = tokio::task::spawn_blocking(move || -> Result<PathBuf, ToolError> {
        let parent_trusted = store
            .is_path_or_existing_ancestor_trusted(&stripped_parent)
            .map_err(|e| map_trust_error("受信任工作区校验拒绝 parentDir", e))?;
        if !parent_trusted {
            return Err(ToolError::permission(format!(
                "parentDir '{}' 不在任何已配置的受信任工作区内，已拒绝 project.create",
                clean_display_path(&stripped_parent)
            )));
        }

        let normalized_parent = match clean_existing_dir_forward(&parent_raw_owned) {
            Ok(canon_parent) => PathBuf::from(canon_parent),
            Err(canon_err) => match std::fs::symlink_metadata(&stripped_parent) {
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => stripped_parent.clone(),
                _ => return Err(map_trust_error("parentDir 目录状态不安全", canon_err)),
            },
        };

        let candidate_target = normalized_parent.join(&name_for_check);
        let target_trusted = store
            .is_path_or_existing_ancestor_trusted(&candidate_target)
            .map_err(|e| map_trust_error("目标项目路径安全校验失败", e))?;
        if !target_trusted {
            return Err(ToolError::permission(format!(
                "目标项目路径 '{}' 超出受信任工作区范围，已拒绝 project.create",
                clean_display_path(&candidate_target)
            )));
        }
        Ok(normalized_parent)
    })
    .await
    .map_err(|e| ToolError::internal(format!("project.create 路径安全校验后台任务失败: {e}")))??;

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
        let canonical_project_path = clean_existing_dir_forward(&project.path).map_err(|e| {
            ToolError::internal(format!("project.create 完成后路径规范化校验失败: {e}"))
        })?;
        Ok::<_, ToolError>((project, canonical_project_path))
    })
    .await
    .map_err(|e| ToolError::internal(format!("project.create 后台任务执行失败: {e}")))??;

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

async fn execute_open_or_switch_with<F, Fut, R>(
    ctx: &ToolContext,
    args: &Value,
    mode: &'static str,
    app_handle: Option<AppHandle>,
    ensure_ready: R,
    activate: F,
) -> Result<Value, ToolError>
where
    R: FnOnce() -> Result<(), ToolError>,
    F: FnOnce(StateQuery) -> Fut,
    Fut: Future<Output = Result<Value, ToolError>>,
{
    let map = require_object_with_allowed_keys(args, PATH_ALLOWED_KEYS)?;
    let raw_path = require_non_empty_str(map, "path")?;

    let stripped_path = validate_basic_absolute_dir_syntax(raw_path)
        .map_err(|e| ToolError::invalid_params(format!("invalid 'path': {e}")))?;

    let store = require_trusted_store(ctx)?;
    let raw_path_owned = raw_path.to_string();
    let canonical_project_path =
        tokio::task::spawn_blocking(move || -> Result<String, ToolError> {
            let ancestor_trusted = store
                .is_path_or_existing_ancestor_trusted(&stripped_path)
                .map_err(|e| map_trust_error("受信任工作区安全校验失败", e))?;
            if !ancestor_trusted {
                return Err(ToolError::permission(format!(
                    "路径 '{}' 不在任何已配置的受信任工作区内，已拒绝 project.{mode}",
                    clean_display_path(&stripped_path)
                )));
            }

            let trusted = store
                .is_path_trusted_or_child(&stripped_path)
                .map_err(|e| {
                    if e.contains("does not exist") || e.contains("not a directory") {
                        ToolError::invalid_params(format!("目标项目目录不存在或不是目录: {e}"))
                    } else {
                        map_trust_error("受信任工作区校验拒绝路径", e)
                    }
                })?;
            if !trusted {
                return Err(ToolError::permission(format!(
                    "路径 '{}' 不在任何已配置的受信任工作区内，已拒绝 project.{mode}",
                    clean_display_path(&stripped_path)
                )));
            }

            clean_existing_dir_forward(&raw_path_owned)
                .map_err(|e| map_trust_error("目标项目路径安全校验失败", e))
        })
        .await
        .map_err(|e| {
            ToolError::internal(format!("project.{mode} 路径安全校验后台任务失败: {e}"))
        })??;

    ensure_ready()?;

    let path_for_blocking = canonical_project_path.clone();
    let project = tokio::task::spawn_blocking(move || {
        open_project_with_optional_app(app_handle.as_ref(), &path_for_blocking)
    })
    .await
    .map_err(|e| ToolError::internal(format!("project.{mode} 后台任务执行失败: {e}")))?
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
                || ctx.ensure_app_ready(),
                |query| ctx.bridge_query(query),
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
                || ctx.ensure_app_ready(),
                |query| ctx.bridge_query(query),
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
                || ctx.ensure_app_ready(),
                |query| ctx.bridge_query(query),
            )
            .await
        })
    }
}

#[cfg(test)]
mod tests {
    use std::sync::{Arc, Mutex};

    use super::*;
    use crate::mcp_server::protocol::{INVALID_PARAMS, PERMISSION_DENIED};
    use crate::mcp_server::registry::McpTool;
    use crate::mcp_server::session::{SessionRegistry, SessionScope, ToolProfile};
    use crate::mcp_server::trusted_workspaces::TrustedWorkspacesStore;

    struct TempDir {
        path: PathBuf,
    }

    impl TempDir {
        fn new(prefix: &str) -> Self {
            let path = std::env::temp_dir().join(format!(
                "qmai_proj_lifecycle_{prefix}_{}",
                uuid::Uuid::new_v4().simple()
            ));
            std::fs::create_dir_all(&path).unwrap();
            Self { path }
        }
    }

    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.path);
        }
    }

    #[cfg(windows)]
    fn create_dir_junction(link: &std::path::Path, target: &std::path::Path) -> bool {
        std::process::Command::new("cmd")
            .args([
                "/C",
                "mklink",
                "/J",
                &link.to_string_lossy(),
                &target.to_string_lossy(),
            ])
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .status()
            .is_ok_and(|s| s.success())
    }

    #[test]
    fn project_lifecycle_tools_require_project_scope_and_exclude_reviewer() {
        for tool in ["project.create", "project.open", "project.switch"] {
            assert!(ToolProfile::FullLegacy.allows(tool));
            assert!(ToolProfile::WriterSub.allows(tool));
            assert!(ToolProfile::Architect.allows(tool));
            assert!(
                !ToolProfile::Reviewer.allows(tool),
                "Reviewer 必须严禁访问 {tool}"
            );
        }
        assert_eq!(ProjectCreateTool.required_scope(), SessionScope::Project);
        assert_eq!(ProjectOpenTool.required_scope(), SessionScope::Project);
        assert_eq!(ProjectSwitchTool.required_scope(), SessionScope::Project);
    }

    #[tokio::test]
    async fn untrusted_paths_are_rejected_fail_closed_for_create_open_switch() {
        let tmp = TempDir::new("untrusted");
        let trusted_dir = tmp.path.join("trusted");
        let untrusted_dir = tmp.path.join("untrusted");
        std::fs::create_dir_all(&trusted_dir).unwrap();
        std::fs::create_dir_all(&untrusted_dir).unwrap();

        let store = Arc::new(TrustedWorkspacesStore::in_memory());
        let sessions = Arc::new(SessionRegistry::new());
        let sid = sessions.create(SessionScope::Project);
        let ctx = ToolContext::for_test().for_caller_with_request_context(
            SessionScope::Project,
            ToolProfile::WriterSub,
            Some(sid.clone()),
            Some(Arc::clone(&sessions)),
            Some(Arc::clone(&store)),
        );

        let err_empty = ProjectCreateTool
            .call(
                &ctx,
                &json!({
                    "name": "book1",
                    "parentDir": trusted_dir.to_string_lossy()
                }),
            )
            .await
            .expect_err("empty allowlist must fail closed");
        assert_eq!(err_empty.code, PERMISSION_DENIED);

        store.add_root(&trusted_dir.to_string_lossy()).unwrap();
        let err_outside_open = ProjectOpenTool
            .call(&ctx, &json!({ "path": untrusted_dir.to_string_lossy() }))
            .await
            .expect_err("untrusted path must fail closed");
        assert_eq!(err_outside_open.code, PERMISSION_DENIED);

        let err_outside_switch = ProjectSwitchTool
            .call(&ctx, &json!({ "path": untrusted_dir.to_string_lossy() }))
            .await
            .expect_err("untrusted switch path must fail closed");
        assert_eq!(err_outside_switch.code, PERMISSION_DENIED);

        assert!(sessions.bound_project_of(&sid).is_none());
        assert_eq!(sessions.project_generation_of(&sid), Some(0));
    }

    #[tokio::test]
    async fn rejects_traversal_invalid_names_unknown_fields_and_symlinks() {
        let tmp = TempDir::new("invalid-inputs");
        let trusted_dir = tmp.path.join("trusted");
        let outside_dir = tmp.path.join("outside");
        std::fs::create_dir_all(&trusted_dir).unwrap();
        std::fs::create_dir_all(outside_dir.join("QM")).unwrap();
        std::fs::write(outside_dir.join("schema.md"), "# schema").unwrap();

        let store = Arc::new(TrustedWorkspacesStore::in_memory());
        store.add_root(&trusted_dir.to_string_lossy()).unwrap();
        let sessions = Arc::new(SessionRegistry::new());
        let sid = sessions.create(SessionScope::Project);
        let ctx = ToolContext::for_test().for_caller_with_request_context(
            SessionScope::Project,
            ToolProfile::WriterSub,
            Some(sid),
            Some(sessions),
            Some(store),
        );

        let err_bad_name = ProjectCreateTool
            .call(
                &ctx,
                &json!({
                    "name": "../escape",
                    "parentDir": trusted_dir.to_string_lossy()
                }),
            )
            .await
            .expect_err("path separator / traversal in name must fail");
        assert_eq!(err_bad_name.code, INVALID_PARAMS);

        let err_unknown = ProjectOpenTool
            .call(
                &ctx,
                &json!({
                    "path": trusted_dir.to_string_lossy(),
                    "extra": true
                }),
            )
            .await
            .expect_err("unknown parameter must fail");
        assert_eq!(err_unknown.code, INVALID_PARAMS);

        let err_traversal = ProjectSwitchTool
            .call(
                &ctx,
                &json!({ "path": format!("{}/../outside", trusted_dir.to_string_lossy()) }),
            )
            .await
            .expect_err(".. traversal in path must fail");
        assert_eq!(err_traversal.code, INVALID_PARAMS);

        let err_rel = ProjectOpenTool
            .call(&ctx, &json!({ "path": "relative/project" }))
            .await
            .expect_err("relative path must fail");
        assert_eq!(err_rel.code, INVALID_PARAMS);

        let linked_child = trusted_dir.join("linked_project");
        #[cfg(windows)]
        let linked_ok = create_dir_junction(&linked_child, &outside_dir);
        #[cfg(unix)]
        let linked_ok = std::os::unix::fs::symlink(&outside_dir, &linked_child).is_ok();
        assert!(linked_ok, "test requires symlink/junction");

        let err_symlink = ProjectOpenTool
            .call(&ctx, &json!({ "path": linked_child.to_string_lossy() }))
            .await
            .expect_err("symlink/junction project dir must fail closed");
        assert_eq!(err_symlink.code, PERMISSION_DENIED);

        #[cfg(windows)]
        let _ = std::fs::remove_dir(&linked_child);
    }

    #[tokio::test]
    async fn create_open_switch_lifecycle_binds_and_rebinds_session_and_rolls_back_on_bridge_error()
    {
        let tmp = TempDir::new("happy-path");
        let trusted_root = tmp.path.join("workspace");
        let nested_parent = trusted_root.join("series-a");
        std::fs::create_dir_all(&trusted_root).unwrap();

        let store = Arc::new(TrustedWorkspacesStore::in_memory());
        store.add_root(&trusted_root.to_string_lossy()).unwrap();
        let sessions = Arc::new(SessionRegistry::new());
        let sid = sessions.create(SessionScope::Project);
        let ctx = ToolContext::for_test().for_caller_with_request_context(
            SessionScope::Project,
            ToolProfile::WriterSub,
            Some(sid.clone()),
            Some(Arc::clone(&sessions)),
            Some(Arc::clone(&store)),
        );

        let recorded_queries: Arc<Mutex<Vec<StateQuery>>> = Arc::new(Mutex::new(Vec::new()));

        // 1. project.create（含未预先创建的嵌套 parentDir）
        let q1 = Arc::clone(&recorded_queries);
        let created = execute_create_with(
            &ctx,
            &json!({
                "name": "BookAlpha",
                "parentDir": nested_parent.to_string_lossy()
            }),
            None,
            || Ok(()),
            move |query| {
                let params = query.params.as_ref().expect("project-activate params");
                let path = params["path"].as_str().unwrap().to_string();
                let name = params["name"].as_str().unwrap().to_string();
                q1.lock().unwrap().push(query);
                async move {
                    Ok(json!({
                        "projectPath": path,
                        "projectName": name,
                        "mode": "create",
                    }))
                }
            },
        )
        .await
        .expect("project.create should succeed");

        let alpha_path = created["projectPath"].as_str().unwrap().to_string();
        assert!(nested_parent.join("BookAlpha/schema.md").exists());
        assert_eq!(created["mode"], "create");
        assert_eq!(created["projectGeneration"], 1);
        assert_eq!(
            sessions.bound_project_of(&sid).as_deref(),
            Some(alpha_path.as_str())
        );
        assert_eq!(sessions.project_generation_of(&sid), Some(1));

        // 2. 创建第二个项目并测试激活失败不更新会话绑定
        let err_bridge = execute_create_with(
            &ctx,
            &json!({
                "name": "BookBeta",
                "parentDir": trusted_root.to_string_lossy()
            }),
            None,
            || Ok(()),
            |_| async { Err(ToolError::internal("bridge timeout")) },
        )
        .await
        .expect_err("bridge failure must propagate error");
        assert_eq!(err_bridge.code, crate::mcp_server::protocol::INTERNAL_ERROR);
        // 关键不变量：bridge 失败时绝不能改写原 bound_project_path 与 project_generation！
        assert_eq!(
            sessions.bound_project_of(&sid).as_deref(),
            Some(alpha_path.as_str())
        );
        assert_eq!(sessions.project_generation_of(&sid), Some(1));

        // 3. project.switch 切换到已落盘的 BookBeta（必须重绑定且 project_generation 单调增至 2）
        let beta_dir = trusted_root.join("BookBeta");
        let switched = execute_open_or_switch_with(
            &ctx,
            &json!({ "path": beta_dir.to_string_lossy() }),
            "switch",
            None,
            || Ok(()),
            |query| {
                let params = query.params.as_ref().expect("project-activate params");
                let path = params["path"].as_str().unwrap().to_string();
                let mode = params["mode"].as_str().unwrap().to_string();
                async move {
                    Ok(json!({
                        "projectPath": path,
                        "projectName": "BookBeta",
                        "mode": mode,
                    }))
                }
            },
        )
        .await
        .expect("project.switch should succeed");

        let beta_canon = switched["projectPath"].as_str().unwrap().to_string();
        assert_eq!(switched["mode"], "switch");
        assert_eq!(switched["projectGeneration"], 2);
        assert_eq!(
            sessions.bound_project_of(&sid).as_deref(),
            Some(beta_canon.as_str())
        );
        assert_eq!(sessions.project_generation_of(&sid), Some(2));

        // 4. 非 Niko Buddy 项目目录拒绝打开（即使位于受信任目录内）
        let empty_dir = trusted_root.join("plain-folder");
        std::fs::create_dir_all(&empty_dir).unwrap();
        let err_non_project = execute_open_or_switch_with(
            &ctx,
            &json!({ "path": empty_dir.to_string_lossy() }),
            "open",
            None,
            || Ok(()),
            |_| async { Ok(json!({})) },
        )
        .await
        .expect_err("non-project dir must fail");
        assert_eq!(err_non_project.code, INVALID_PARAMS);
        assert_eq!(
            sessions.bound_project_of(&sid).as_deref(),
            Some(beta_canon.as_str())
        );

        let queries = recorded_queries.lock().unwrap();
        assert_eq!(queries.len(), 1);
        assert_eq!(queries[0].op, "project-activate");
        assert_eq!(queries[0].params.as_ref().unwrap()["mode"], "create");
    }

    #[tokio::test]
    async fn def_w2_025_rejects_missing_null_or_non_string_activation_project_path_without_binding()
    {
        let tmp = TempDir::new("def-w2-025");
        let trusted_root = tmp.path.join("workspace");
        let proj_dir = trusted_root.join("BookGuard");
        std::fs::create_dir_all(proj_dir.join("QM")).unwrap();
        std::fs::write(proj_dir.join("schema.md"), "# schema").unwrap();

        let store = Arc::new(TrustedWorkspacesStore::in_memory());
        store.add_root(&trusted_root.to_string_lossy()).unwrap();
        let sessions = Arc::new(SessionRegistry::new());
        let sid = sessions.create(SessionScope::Project);
        let ctx = ToolContext::for_test().for_caller_with_request_context(
            SessionScope::Project,
            ToolProfile::WriterSub,
            Some(sid.clone()),
            Some(Arc::clone(&sessions)),
            Some(Arc::clone(&store)),
        );

        let invalid_payloads = [
            Value::Null,
            json!({}),
            json!({ "projectPath": null }),
            json!({ "projectPath": 12345 }),
            json!({ "projectPath": "   " }),
            json!({ "projectPath": trusted_root.join("OtherBook").to_string_lossy() }),
        ];

        for payload in invalid_payloads {
            let payload_clone = payload.clone();
            let err = execute_open_or_switch_with(
                &ctx,
                &json!({ "path": proj_dir.to_string_lossy() }),
                "open",
                None,
                || Ok(()),
                move |_| async move { Ok(payload_clone) },
            )
            .await
            .expect_err(&format!(
                "invalid activation bridge payload `{payload}` must fail closed"
            ));
            assert_eq!(err.code, crate::mcp_server::protocol::INTERNAL_ERROR);
            assert!(
                sessions.bound_project_of(&sid).is_none(),
                "session must not bind on invalid payload `{payload}`"
            );
            assert_eq!(sessions.project_generation_of(&sid), Some(0));
        }
    }
}
