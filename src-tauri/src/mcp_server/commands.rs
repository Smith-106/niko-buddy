// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

//! Tauri IPC 命令：MCP 服务端启停、会话授权、Token 轮换、Antigravity 配置写入与受信任工作区管理。

use std::sync::Arc;

use super::handle::write_antigravity_config_with_handle;
use super::*;
use crate::err_ctx::{OptionCtxExt, ResultCtxExt};
use tauri::Manager;

// ── 生命周期托管与 Tauri 命令 ───────────────────────────────────────────────

fn resolve_app_data_dir_logged<R: tauri::Runtime>(
    app: &tauri::AppHandle<R>,
    context: &str,
) -> Option<std::path::PathBuf> {
    match app.path().app_data_dir() {
        Ok(dir) => Some(dir),
        Err(err) => {
            log::warn!(
                "[mcp_server] {context}: failed to resolve app_data_dir; project-level mcp_config.json sync/reconcile will be skipped: {err}"
            );
            None
        }
    }
}

fn parse_start_scope(scope: Option<&str>) -> Result<session::SessionScope, String> {
    // 缺省 = 只读：不传 scope 的老调用方（含测试）保持最小权限默认。
    match scope {
        None => Ok(session::SessionScope::Read),
        Some(raw) => session::SessionScope::parse(raw).ok_or_else(|| {
            format!("未知 scope: {raw}（只接受 read / settings / project / auto / full）")
        }),
    }
}

/// 启动对外控制面。已在运行时幂等返回当前端口；权限域变化时原地热更新并同步在线会话（零断连）。
#[tauri::command]
pub async fn mcp_server_start<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    handle: tauri::State<'_, McpServerHandle>,
    bridge: tauri::State<'_, state_bridge::StateBridgeState>,
    trusted_workspaces: tauri::State<'_, Arc<trusted_workspaces::TrustedWorkspacesStore>>,
    scope: Option<String>,
) -> Result<u16, String> {
    crate::panic_guard::run_guarded_async("mcp_server_start", async move {
        crate::app_lock::require_unlocked_async().await?;
        let granted = parse_start_scope(scope.as_deref())?;

        let _lifecycle = handle.lifecycle.lock().await;
        if let Some(port) = handle.port() {
            // 已在运行：scope 未变则幂等返回；变了就原地热切换权限域并同步在线会话，不中断现有连接。
            if handle.scope() == Some(granted) {
                return Ok(port);
            }
            if handle.set_scope_in_place(granted) {
                log::info!(
                    "[mcp_server] scope updated in-place to {granted:?} on 127.0.0.1:{port} (active sessions synced without restart)"
                );
                return Ok(port);
            }
        }

        let (tokens, migrated_from_legacy) =
            crate::panic_guard::run_guarded_blocking(
                "mcp_server_start_ensure_tokens",
                auth::ensure_profile_tokens,
            )
            .await?;
        let clipper_token = crate::panic_guard::run_guarded_blocking(
            "mcp_server_start_ensure_clipper_token",
            auth::load_or_create_clipper_token,
        )
        .await?;
        let tokens_for_sync = tokens.clone();
        let app_data_dir_for_sync = resolve_app_data_dir_logged(&app, "mcp_server_start");
        let target_port = handle.configured_port();
        // Issue #89 / #113: 在绑定/暴露 HTTP 端口前先对齐全局与项目级 mcp_config.json，消除启动 401 竞态窗口。
        if target_port > 0 {
            antigravity_config::reconcile_configs_and_log(
                "startup",
                app_data_dir_for_sync.clone(),
                target_port,
                tokens_for_sync.clone(),
                migrated_from_legacy,
            )
            .await;
        }
        // `StateBridgeState` 与 `TrustedWorkspacesStore` 均持共享引用，克隆即共享同一实例。
        let server = start_with_clipper_auth(
            app,
            bridge.inner().clone(),
            trusted_workspaces.inner().clone(),
            target_port,
            tokens,
            None,
            Some(clipper_token),
            granted,
        )
        .await?;
        let port = server.port;
        handle.replace(Some(server));
        if target_port == 0 || port != target_port {
            antigravity_config::reconcile_configs_and_log(
                "startup",
                app_data_dir_for_sync,
                port,
                tokens_for_sync,
                migrated_from_legacy,
            )
            .await;
        }
        log::info!("[mcp_server] listening on 127.0.0.1:{port} (scope={granted:?})");
        Ok(port)
    })
    .await
}

/// 对**具体会话**授予完整写入（`full`）。
///
/// ## 为什么不给「整个服务端」开一个 full 档
///
/// 服务端级 full 等于「从现在起连上来的任何人都能直写正文」。用户点这一下时心里
/// 想的是「让屏幕上这个客户端能写」，不是「给未来所有客户端开门」。所以授权落在
/// 会话上：用户看到的是哪个会话，授权的就是哪个。
#[tauri::command]
pub async fn mcp_session_grant_full(
    handle: tauri::State<'_, McpServerHandle>,
    session_id: String,
) -> Result<(), String> {
    crate::panic_guard::run_guarded_async("mcp_session_grant_full", async move {
        crate::app_lock::require_unlocked_async().await?;
        let granted = handle
            .with_state(|state| {
                state.sessions.evict_expired();
                state.sessions.grant_full(&session_id)
            })
            .ok_or_msg("服务未运行，没有可授权的会话")?;
        if granted {
            log::info!("[mcp_server] full write granted to session {session_id}");
            Ok(())
        } else {
            Err(format!(
                "没有这个会话：{session_id}（可能已断开，请刷新会话列表）"
            ))
        }
    })
    .await
}

/// 吊销某会话的完整写入。不影响它原有的 scope。
#[tauri::command]
pub async fn mcp_session_revoke_full(
    handle: tauri::State<'_, McpServerHandle>,
    session_id: String,
) -> Result<(), String> {
    crate::panic_guard::run_guarded_async("mcp_session_revoke_full", async move {
        crate::app_lock::require_unlocked_async().await?;
        let revoked = handle
            .with_state(|state| state.sessions.revoke_full(&session_id))
            .ok_or_msg("服务未运行，没有可吊销的会话")?;
        if revoked {
            log::info!("[mcp_server] full write revoked for session {session_id}");
            Ok(())
        } else {
            Err(format!(
                "没有这个会话：{session_id}（可能已断开，请刷新会话列表）"
            ))
        }
    })
    .await
}

/// 对**具体会话**授予自动编排（`auto` = settings + project，不含直写正文）。
///
/// 与 `full` 同理落在会话上而不是服务端：「让屏幕上这个客户端能跑全流程」不等于
/// 「给未来所有客户端开门」。它与 `full` 分开的只是「能不能不经草稿改正文」。
#[tauri::command]
pub async fn mcp_session_grant_auto(
    handle: tauri::State<'_, McpServerHandle>,
    session_id: String,
) -> Result<(), String> {
    crate::panic_guard::run_guarded_async("mcp_session_grant_auto", async move {
        crate::app_lock::require_unlocked_async().await?;
        let granted = handle
            .with_state(|state| {
                state.sessions.evict_expired();
                state.sessions.grant_auto(&session_id)
            })
            .ok_or_msg("服务未运行，没有可授权的会话")?;
        if granted {
            log::info!("[mcp_server] auto orchestration granted to session {session_id}");
            Ok(())
        } else {
            Err(format!(
                "没有这个会话：{session_id}（可能已断开，请刷新会话列表）"
            ))
        }
    })
    .await
}

/// 吊销某会话的自动编排。不影响它原有的 scope 与 `full` 授权。
#[tauri::command]
pub async fn mcp_session_revoke_auto(
    handle: tauri::State<'_, McpServerHandle>,
    session_id: String,
) -> Result<(), String> {
    crate::panic_guard::run_guarded_async("mcp_session_revoke_auto", async move {
        crate::app_lock::require_unlocked_async().await?;
        let revoked = handle
            .with_state(|state| state.sessions.revoke_auto(&session_id))
            .ok_or_msg("服务未运行，没有可吊销的会话")?;
        if revoked {
            log::info!("[mcp_server] auto orchestration revoked for session {session_id}");
            Ok(())
        } else {
            Err(format!(
                "没有这个会话：{session_id}（可能已断开，请刷新会话列表）"
            ))
        }
    })
    .await
}

/// 停止对外控制面；端口真正释放。未运行时为空操作。
#[tauri::command]
pub async fn mcp_server_stop(handle: tauri::State<'_, McpServerHandle>) -> Result<(), String> {
    crate::panic_guard::run_guarded_async("mcp_server_stop", async move {
        crate::app_lock::require_unlocked_async().await?;
        let _lifecycle = handle.lifecycle.lock().await;
        handle.replace(None);
        Ok(())
    })
    .await
}

fn build_status_snapshot(handle: &McpServerHandle) -> McpServerStatus {
    let port = handle.port();
    let effective_port = port.unwrap_or_else(|| handle.configured_port());
    let tool_names = tools::cached_tool_names();
    McpServerStatus {
        running: port.is_some(),
        port,
        tool_count: tool_names.len(),
        tools: tool_names.to_vec(),
        scope: handle.scope().unwrap_or(session::SessionScope::Read),
        sessions: handle.sessions(),
        endpoint: format!("http://127.0.0.1:{effective_port}/mcp"),
    }
}

/// 查询服务端状态。
#[tauri::command]
pub async fn mcp_server_status(
    handle: tauri::State<'_, McpServerHandle>,
) -> Result<McpServerStatus, String> {
    crate::panic_guard::run_guarded_async("mcp_server_status", async move {
        crate::app_lock::require_unlocked_async().await?;
        Ok(build_status_snapshot(&handle))
    })
    .await
}

struct PortSwitchOutcome {
    previous_port: u16,
    port: u16,
    antigravity_config_synced: bool,
    status: McpServerStatus,
}

async fn switch_mcp_server_port_inner<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    handle: &McpServerHandle,
    bridge: state_bridge::StateBridgeState,
    trusted_workspaces: Arc<trusted_workspaces::TrustedWorkspacesStore>,
    port: u16,
    sync_antigravity: bool,
    deferred_old_stop: Option<std::time::Duration>,
) -> Result<PortSwitchOutcome, String> {
    crate::app_lock::require_unlocked_async().await?;
    let valid_port = validate_configurable_port(port)?;
    use tauri::Manager;
    let app_data_dir = app
        .path()
        .app_data_dir()
        .ctx("failed to resolve app data directory")?;

    let _lifecycle = handle.lifecycle.lock().await;
    let running_port = handle.port();
    let previous_port = running_port.unwrap_or_else(|| handle.configured_port());

    if let Some(current_port) = running_port {
        if current_port == valid_port {
            let dir_clone = app_data_dir.clone();
            crate::panic_guard::run_guarded_blocking("mcp_server_set_port_write", move || {
                write_persisted_port(&dir_clone, valid_port)
            })
            .await?;
            handle.set_configured_port_memory(valid_port);
            return Ok(PortSwitchOutcome {
                previous_port: current_port,
                port: valid_port,
                antigravity_config_synced: false,
                status: build_status_snapshot(handle),
            });
        }

        let active_scope = handle.scope().unwrap_or(session::SessionScope::Read);
        let tokens = if let Some(live) = handle.current_tokens() {
            live
        } else {
            let (ensured, _) = crate::panic_guard::run_guarded_blocking(
                "mcp_server_set_port_ensure_tokens",
                auth::ensure_profile_tokens,
            )
            .await?;
            ensured
        };
        let clipper_token = crate::panic_guard::run_guarded_blocking(
            "mcp_server_set_port_ensure_clipper_token",
            auth::load_or_create_clipper_token,
        )
        .await?;

        // 先绑定新端口，成功后再落盘并替换旧监听，避免目标端口冲突时中断现有健康服务。
        let next_server = start_with_clipper_auth(
            app,
            bridge,
            trusted_workspaces,
            valid_port,
            tokens.clone(),
            None,
            Some(clipper_token),
            active_scope,
        )
        .await?;

        let dir_clone = app_data_dir.clone();
        if let Err(err) =
            crate::panic_guard::run_guarded_blocking("mcp_server_set_port_write", move || {
                write_persisted_port(&dir_clone, valid_port)
            })
            .await
        {
            next_server.stop();
            return Err(err);
        }

        handle.set_configured_port_memory(valid_port);
        match deferred_old_stop {
            Some(delay) => handle.swap_with_deferred_stop(next_server, delay),
            None => handle.replace(Some(next_server)),
        }
        let mut antigravity_config_synced = false;
        if sync_antigravity {
            let (global_res, proj_synced, _proj_warns) =
                antigravity_config::sync_all_antigravity_configs_after_change(
                    Some(app_data_dir.clone()),
                    valid_port,
                    tokens,
                )
                .await;
            match global_res {
                Ok(synced) => antigravity_config_synced = synced || !proj_synced.is_empty(),
                Err(err) => {
                    antigravity_config_synced = !proj_synced.is_empty();
                    log::warn!(
                        "[mcp_server] port switched to 127.0.0.1:{valid_port}, but best-effort Antigravity mcp_config.json sync failed: {err}"
                    );
                }
            }
        }
        log::info!(
            "[mcp_server] switched listening port from 127.0.0.1:{current_port} to 127.0.0.1:{valid_port} (scope={active_scope:?})"
        );
        return Ok(PortSwitchOutcome {
            previous_port: current_port,
            port: valid_port,
            antigravity_config_synced,
            status: build_status_snapshot(handle),
        });
    }

    let dir_clone = app_data_dir.clone();
    crate::panic_guard::run_guarded_blocking("mcp_server_set_port_write", move || {
        write_persisted_port(&dir_clone, valid_port)
    })
    .await?;
    handle.set_configured_port_memory(valid_port);
    log::info!(
        "[mcp_server] configured listening port updated to 127.0.0.1:{valid_port} (stopped)"
    );
    Ok(PortSwitchOutcome {
        previous_port,
        port: valid_port,
        antigravity_config_synced: false,
        status: build_status_snapshot(handle),
    })
}

/// 供 `setup_app` 在显式传入 `--mcp-autostart` / `NIKO_BUDDY_MCP_AUTOSTART=1` 时调用的自动启动入口。
/// 严格尊重 App Lock 与合法权限域（`read / settings / project / auto / full`），失败仅记录告警、不阻塞应用启动。
pub async fn autostart_from_startup_config<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    scope: session::SessionScope,
) {
    if let Err(err) = crate::app_lock::require_unlocked_async().await {
        log::info!("[mcp_server] startup autostart skipped while app is locked: {err}");
        return;
    }
    use tauri::Manager;
    let Some(handle) = app.try_state::<McpServerHandle>() else {
        log::warn!("[mcp_server] startup autostart skipped: McpServerHandle not managed");
        return;
    };
    let Some(bridge) = app.try_state::<state_bridge::StateBridgeState>() else {
        log::warn!("[mcp_server] startup autostart skipped: StateBridgeState not managed");
        return;
    };
    let Some(trusted) = app.try_state::<Arc<trusted_workspaces::TrustedWorkspacesStore>>() else {
        log::warn!("[mcp_server] startup autostart skipped: TrustedWorkspacesStore not managed");
        return;
    };
    let _lifecycle = handle.lifecycle.lock().await;
    if handle.port().is_some() {
        return;
    }
    let (tokens, migrated_from_legacy) = match crate::panic_guard::run_guarded_blocking(
        "mcp_server_autostart_ensure_tokens",
        auth::ensure_profile_tokens,
    )
    .await
    {
        Ok(res) => res,
        Err(err) => {
            log::warn!("[mcp_server] startup autostart failed to ensure bearer tokens: {err}");
            return;
        }
    };
    let clipper_token = match crate::panic_guard::run_guarded_blocking(
        "mcp_server_autostart_ensure_clipper_token",
        auth::load_or_create_clipper_token,
    )
    .await
    {
        Ok(tok) => tok,
        Err(err) => {
            log::warn!("[mcp_server] startup autostart failed to ensure clipper token: {err}");
            return;
        }
    };
    let tokens_for_sync = tokens.clone();
    let app_data_dir_for_sync = resolve_app_data_dir_logged(&app, "autostart_from_startup_config");
    let target_port = handle.configured_port();
    let source = handle.port_source();
    // Issue #89 / #113: 自启动同样在绑定端口前完成配置对齐，避免外部客户端首连命中 401 退避。
    if target_port > 0 {
        antigravity_config::reconcile_configs_and_log(
            "autostart",
            app_data_dir_for_sync.clone(),
            target_port,
            tokens_for_sync.clone(),
            migrated_from_legacy,
        )
        .await;
    }
    match start_with_clipper_auth(
        app.clone(),
        bridge.inner().clone(),
        trusted.inner().clone(),
        target_port,
        tokens,
        None,
        Some(clipper_token),
        scope,
    )
    .await
    {
        Ok(server) => {
            let bound = server.port;
            handle.replace(Some(server));
            if target_port == 0 || bound != target_port {
                antigravity_config::reconcile_configs_and_log(
                    "autostart",
                    app_data_dir_for_sync,
                    bound,
                    tokens_for_sync,
                    migrated_from_legacy,
                )
                .await;
            }
            log::info!(
                "[mcp_server] autostarted on http://127.0.0.1:{bound}/mcp (scope={}, port_source={})",
                scope.as_str(),
                source.as_str()
            );
        }
        Err(err) => {
            log::warn!(
                "[mcp_server] startup autostart failed to bind 127.0.0.1:{target_port}: {err}"
            );
        }
    }
}

/// 运行时无关的 MCP 控制后端实现，供 `mcp.set_port`、`mcp.sync_client_config` 与 `app.status` 调用。
pub(super) struct AppHandleMcpControlBackend<R: tauri::Runtime> {
    app: tauri::AppHandle<R>,
}

impl<R: tauri::Runtime> AppHandleMcpControlBackend<R> {
    pub(super) fn new(app: tauri::AppHandle<R>) -> Self {
        Self { app }
    }
}

impl<R: tauri::Runtime> tools::McpControlBackend for AppHandleMcpControlBackend<R> {
    fn port_source(&self) -> startup_config::McpPortSource {
        use tauri::Manager;
        self.app
            .try_state::<McpServerHandle>()
            .map(|h| h.port_source())
            .unwrap_or_default()
    }

    fn set_port(
        &self,
        port: u16,
        sync_antigravity_config: bool,
    ) -> tools::ToolFuture<'static, Result<Value, ToolError>> {
        let app = self.app.clone();
        Box::pin(async move {
            use tauri::Manager;
            let Some(handle) = app.try_state::<McpServerHandle>() else {
                return Err(ToolError::internal("MCP 服务端句柄未就绪"));
            };
            let Some(bridge) = app.try_state::<state_bridge::StateBridgeState>() else {
                return Err(ToolError::internal("MCP 状态桥未就绪"));
            };
            let Some(trusted) = app.try_state::<Arc<trusted_workspaces::TrustedWorkspacesStore>>()
            else {
                return Err(ToolError::internal("受信任工作区存储未就绪"));
            };
            let outcome = switch_mcp_server_port_inner(
                app.clone(),
                handle.inner(),
                bridge.inner().clone(),
                trusted.inner().clone(),
                port,
                sync_antigravity_config,
                Some(std::time::Duration::from_millis(150)),
            )
            .await
            .map_err(ToolError::internal)?;
            Ok(json!({
                "previousPort": outcome.previous_port,
                "port": outcome.port,
                "endpoint": outcome.status.endpoint,
                "persisted": true,
                "portSource": handle.port_source().as_str(),
                "antigravityConfigSynced": outcome.antigravity_config_synced,
                "reconnectRequired": outcome.previous_port != outcome.port,
            }))
        })
    }

    fn sync_client_config(
        &self,
        profile: session::ToolProfile,
        dual_profile: bool,
        compact: bool,
        scope: Option<String>,
        project_path: Option<String>,
    ) -> tools::ToolFuture<'static, Result<Value, ToolError>> {
        let app = self.app.clone();
        Box::pin(async move {
            crate::app_lock::require_unlocked_async()
                .await
                .map_err(ToolError::internal)?;
            use tauri::Manager;
            let Some(handle) = app.try_state::<McpServerHandle>() else {
                return Err(ToolError::internal("MCP 服务端句柄未就绪"));
            };
            let active_port = handle.port().unwrap_or_else(|| handle.configured_port());
            let app_data_dir = resolve_app_data_dir_logged(&app, "mcp.sync_client_config");
            let target_scope = scope.as_deref().unwrap_or("all");

            if target_scope == "project" {
                let proj = project_path.ok_or_else(|| {
                    ToolError::invalid_params(
                        "mcp.sync_client_config: scope='project' 需要 projectPath 或活动项目",
                    )
                })?;
                let dir =
                    app_data_dir.ok_or_else(|| ToolError::internal("无法解析应用数据目录"))?;
                let _lifecycle = handle.lifecycle.lock().await;
                let res = crate::panic_guard::run_guarded_blocking(
                    "mcp_sync_project_client_config",
                    move || {
                        let (tokens, _) = auth::ensure_profile_tokens()?;
                        project_mcp_config::write_project_antigravity_mcp_config(
                            &dir,
                            &proj,
                            active_port,
                            profile,
                            dual_profile,
                            compact,
                            &tokens,
                        )
                    },
                )
                .await
                .map_err(ToolError::internal)?;
                let mut val = serde_json::to_value(res).unwrap_or(Value::Null);
                if let Some(obj) = val.as_object_mut() {
                    obj.insert("port".to_string(), json!(active_port));
                    obj.insert("scope".to_string(), json!("project"));
                }
                return Ok(val);
            }

            let result = write_antigravity_config_inner(
                handle.inner(),
                Some(profile.as_str().to_string()),
                dual_profile,
                compact,
            )
            .await
            .map_err(ToolError::internal)?;
            let mut synced_projects = Vec::new();
            let mut project_sync_warnings = Vec::new();
            if target_scope == "all" {
                if let Some(dir) = app_data_dir {
                    let tokens_res = crate::panic_guard::run_guarded_blocking(
                        "mcp_sync_all_ensure_tokens",
                        auth::ensure_profile_tokens,
                    )
                    .await;
                    if let Ok((tokens, _)) = tokens_res {
                        let (proj_synced, proj_warnings) =
                            crate::panic_guard::run_guarded_blocking(
                                "mcp_sync_all_projects",
                                move || {
                                    Ok(project_mcp_config::sync_registered_project_mcp_configs(
                                        &dir,
                                        active_port,
                                        &tokens,
                                    ))
                                },
                            )
                            .await
                            .unwrap_or_default();
                        synced_projects = proj_synced;
                        project_sync_warnings = proj_warnings;
                    }
                }
            }
            let mut val = serde_json::to_value(result).unwrap_or(Value::Null);
            if let Some(obj) = val.as_object_mut() {
                obj.insert("port".to_string(), json!(active_port));
                obj.insert("scope".to_string(), json!(target_scope));
                obj.insert("syncedProjectPaths".to_string(), json!(synced_projects));
                if !project_sync_warnings.is_empty() {
                    obj.insert(
                        "projectSyncWarnings".to_string(),
                        json!(project_sync_warnings),
                    );
                }
            }
            Ok(val)
        })
    }
}

/// 修改并持久化本地回环 MCP 监听端口（严格限制 127.0.0.1 与 1024..=65535）。
///
/// 事务性保障：服务端处于运行态且切换至新端口时，先尝试绑定新端口，
/// 绑定与持久化全部成功后才原子切换并停止旧监听；若新端口已被占用，旧运行实例与既有配置保持完好。
#[tauri::command]
pub async fn mcp_server_set_port<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    handle: tauri::State<'_, McpServerHandle>,
    bridge: tauri::State<'_, state_bridge::StateBridgeState>,
    trusted_workspaces: tauri::State<'_, Arc<trusted_workspaces::TrustedWorkspacesStore>>,
    port: u16,
) -> Result<McpServerStatus, String> {
    crate::panic_guard::run_guarded_async("mcp_server_set_port", async move {
        let outcome = switch_mcp_server_port_inner(
            app,
            handle.inner(),
            bridge.inner().clone(),
            trusted_workspaces.inner().clone(),
            port,
            true,
            None,
        )
        .await?;
        Ok(outcome.status)
    })
    .await
}

/// 查询当前 Bearer Token 脱敏状态（仅返回配置态、前缀/掩码与短指纹，绝不返回明文）。
#[tauri::command]
pub async fn mcp_server_token_status() -> Result<McpTokenStatus, String> {
    crate::panic_guard::run_guarded_async("mcp_server_token_status", async move {
        crate::app_lock::require_unlocked_async().await?;
        crate::panic_guard::run_guarded_blocking("mcp_server_token_status", token_status_sync).await
    })
    .await
}

/// 由后端从运行态或 OS 凭据库读取指定档位 Bearer Token 并直接写入系统剪贴板
/// （绝不经 WebView 暴露明文；仅返回更新后的脱敏状态）。
#[tauri::command]
pub async fn mcp_server_copy_token(
    handle: tauri::State<'_, McpServerHandle>,
    profile: Option<String>,
) -> Result<McpTokenStatus, String> {
    crate::panic_guard::run_guarded_async("mcp_server_copy_token", async move {
        crate::app_lock::require_unlocked_async().await?;
        let parsed_profile = match profile.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            None => session::ToolProfile::WriterSub,
            Some(raw) => session::ToolProfile::parse(raw)
                .ok_or_fmt(format_args!("Unknown MCP tool profile: {raw}"))?,
        };
        let _lifecycle = handle.lifecycle.lock().await;
        let tokens = if let Some(live_tokens) = handle.current_tokens() {
            live_tokens
        } else {
            let (ensured, _migrated) = crate::panic_guard::run_guarded_blocking(
                "mcp_server_copy_token_ensure",
                auth::ensure_profile_tokens,
            )
            .await?;
            ensured
        };
        let status = build_profile_tokens_status(&tokens);
        let secret_to_copy = tokens.token_for(parsed_profile).to_string();
        crate::panic_guard::run_guarded_blocking("mcp_server_copy_token_write", move || {
            let mut secret = secret_to_copy;
            let result = clipboard::write_secret_to_clipboard(&secret);
            clipboard::zeroize_string(&mut secret);
            result
        })
        .await?;
        log::info!(
            "[mcp_server] bearer token copied directly to OS clipboard for profile={} (redacted)",
            parsed_profile.as_str()
        );
        Ok(status)
    })
    .await
}

async fn write_antigravity_config_inner(
    handle: &McpServerHandle,
    profile: Option<String>,
    write_dual: bool,
    use_compact: bool,
) -> Result<AntigravityMcpConfigWriteResult, String> {
    write_antigravity_config_with_handle(
        handle,
        profile,
        Box::new(move |port, parsed_profile| {
            crate::panic_guard::run_guarded("mcp_server_write_antigravity_config", || {
                let home = crate::commands::local_cli_config::resolve_home_dir()
                    .ok_or_msg("Unable to resolve user home directory")?;
                let config_path = home.join(".gemini").join("config").join("mcp_config.json");
                let (tokens, _migrated) = auth::ensure_profile_tokens()?;
                if write_dual {
                    write_dual_profile_antigravity_mcp_config_to_path_with_options(
                        &home,
                        &config_path,
                        port,
                        &tokens,
                        use_compact,
                    )
                } else {
                    write_antigravity_mcp_config_to_path_with_options(
                        &home,
                        &config_path,
                        port,
                        parsed_profile,
                        &tokens,
                        use_compact,
                    )
                }
            })
        }),
    )
    .await
}

/// 由后端从凭据库读取 Bearer Token 并直接写入 `~/.gemini/config/mcp_config.json`（不经 WebView）。
#[tauri::command]
pub async fn mcp_server_write_antigravity_config(
    handle: tauri::State<'_, McpServerHandle>,
    profile: Option<String>,
    dual_profile: Option<bool>,
    compact: Option<bool>,
) -> Result<AntigravityMcpConfigWriteResult, String> {
    let write_dual = dual_profile.unwrap_or(false);
    let use_compact = compact.unwrap_or(true);
    crate::panic_guard::run_guarded_async("mcp_server_write_antigravity_config", async move {
        crate::app_lock::require_unlocked_async().await?;
        write_antigravity_config_inner(&handle, profile, write_dual, use_compact).await
    })
    .await
}

/// 只读探测全局 `~/.gemini/config/mcp_config.json` 是否已启用双配置隔离（Issue #71；绝不返回明文 Token）。
#[tauri::command]
pub async fn mcp_server_inspect_antigravity_config(
) -> Result<AntigravityMcpConfigInspection, String> {
    crate::panic_guard::run_guarded_async("mcp_server_inspect_antigravity_config", async move {
        crate::app_lock::require_unlocked_async().await?;
        crate::panic_guard::run_guarded_blocking("mcp_server_inspect_antigravity_config", || {
            let home = crate::commands::local_cli_config::resolve_home_dir()
                .ok_or_msg("Unable to resolve user home directory")?;
            let config_path = home.join(".gemini").join("config").join("mcp_config.json");
            inspect_antigravity_mcp_config_at_path(&home, &config_path)
        })
        .await
    })
    .await
}

/// Token 轮换结果：通过 `#[serde(flatten)]` 完整保留 `McpTokenStatus` 全部既有字段（向后兼容前端），
/// 并向上透传 Antigravity `mcp_config.json` 同步状态与平滑过渡宽限时长，避免静默吞错（DEF-W2-076）。
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct McpTokenRotateResult {
    #[serde(flatten)]
    pub token_status: McpTokenStatus,
    pub ide_config_synced: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ide_sync_warning: Option<String>,
    pub grace_window_seconds: u64,
    #[serde(default)]
    pub synced_project_paths: Vec<String>,
}

#[cfg(test)]
pub(super) fn build_rotate_token_result(
    token_status: McpTokenStatus,
    sync_result: Result<bool, String>,
) -> McpTokenRotateResult {
    build_rotate_token_result_with_grace(token_status, sync_result, 0)
}

#[cfg(test)]
pub(super) fn build_rotate_token_result_with_grace(
    token_status: McpTokenStatus,
    sync_result: Result<bool, String>,
    grace_window_seconds: u64,
) -> McpTokenRotateResult {
    build_rotate_token_result_full(token_status, sync_result, grace_window_seconds, Vec::new())
}

#[cfg(test)]
pub(super) fn build_rotate_token_result_full(
    token_status: McpTokenStatus,
    sync_result: Result<bool, String>,
    grace_window_seconds: u64,
    synced_project_paths: Vec<String>,
) -> McpTokenRotateResult {
    build_rotate_token_result_with_warnings(
        token_status,
        sync_result,
        grace_window_seconds,
        synced_project_paths,
        Vec::new(),
    )
}

pub(super) fn build_rotate_token_result_with_warnings(
    token_status: McpTokenStatus,
    sync_result: Result<bool, String>,
    grace_window_seconds: u64,
    synced_project_paths: Vec<String>,
    proj_warnings: Vec<String>,
) -> McpTokenRotateResult {
    let proj_warning_summary = if proj_warnings.is_empty() {
        None
    } else {
        Some(format!(
            "Project MCP config sync warnings ({}): {}",
            proj_warnings.len(),
            proj_warnings.join("; ")
        ))
    };
    match sync_result {
        Ok(synced) => McpTokenRotateResult {
            token_status,
            ide_config_synced: synced || !synced_project_paths.is_empty(),
            ide_sync_warning: proj_warning_summary.map(|w| {
                format!(
                    "Token rotated, but syncing one or more project MCP configs reported warnings (clients may still hold the previous token; please re-write config manually): {w}"
                )
            }),
            grace_window_seconds,
            synced_project_paths,
        },
        Err(err) => {
            let base = format!(
                "Token rotated, but syncing Antigravity mcp_config.json failed (IDE may still hold the previous token; please re-write config manually): {err}"
            );
            let combined = match proj_warning_summary {
                Some(w) => format!("{base} | {w}"),
                None => base,
            };
            McpTokenRotateResult {
                token_status,
                ide_config_synced: !synced_project_paths.is_empty(),
                ide_sync_warning: Some(combined),
                grace_window_seconds,
                synced_project_paths,
            }
        }
    }
}

async fn rotate_token_with_handle(
    handle: &McpServerHandle,
    app_data_dir: Option<std::path::PathBuf>,
) -> Result<McpTokenRotateResult, String> {
    crate::app_lock::require_unlocked_async().await?;
    let _lifecycle = handle.lifecycle.lock().await;
    let port = handle.port().unwrap_or_else(|| handle.configured_port());
    let tokens = crate::panic_guard::run_guarded_blocking(
        "mcp_server_rotate_token",
        auth::rotate_profile_tokens,
    )
    .await?;
    let status = build_profile_tokens_status(&tokens);
    let tokens_for_sync = tokens.clone();
    let grace_secs = if handle.rotate_tokens_in_place(tokens, TOKEN_ROTATION_GRACE_SECS) {
        TOKEN_ROTATION_GRACE_SECS
    } else {
        0
    };
    let (sync_result, synced_project_paths, proj_warnings) =
        antigravity_config::sync_all_antigravity_configs_after_change(
            app_data_dir,
            port,
            tokens_for_sync,
        )
        .await;
    Ok(build_rotate_token_result_with_warnings(
        status,
        sync_result,
        grace_secs,
        synced_project_paths,
        proj_warnings,
    ))
}

/// 轮换 bearer token；若服务端在运行，则原地热切换新 token 并为上一代 token 保留 60s 平滑过渡宽限窗
/// （零停服、零 TCP 断流、完整保留在途 `Mcp-Session-Id` 会话表；停服/吊销立即失效；仅返回脱敏状态，不返回明文）。
#[tauri::command]
pub async fn mcp_server_rotate_token<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    handle: tauri::State<'_, McpServerHandle>,
    _bridge: tauri::State<'_, state_bridge::StateBridgeState>,
    _trusted_workspaces: tauri::State<'_, Arc<trusted_workspaces::TrustedWorkspacesStore>>,
) -> Result<McpTokenRotateResult, String> {
    crate::panic_guard::run_guarded_async("mcp_server_rotate_token", async move {
        let app_data_dir = resolve_app_data_dir_logged(&app, "mcp_server_rotate_token");
        rotate_token_with_handle(&handle, app_data_dir).await
    })
    .await
}

/// 查询已注册的受信任工作区根目录列表（MCP `project.{create,open,switch}` 白名单）。
#[tauri::command]
pub async fn trusted_workspace_roots_get(
    store: tauri::State<'_, Arc<trusted_workspaces::TrustedWorkspacesStore>>,
) -> Result<Vec<String>, String> {
    crate::panic_guard::run_guarded_async("trusted_workspace_roots_get", async move {
        crate::app_lock::require_unlocked_async().await?;
        let store = Arc::clone(store.inner());
        crate::panic_guard::run_guarded_blocking("trusted_workspace_roots_get", move || {
            Ok(store.get_roots())
        })
        .await
    })
    .await
}

/// 校验、规范化并新增受信任工作区根目录（拒绝盘符根、相对路径、`..` 与符号链接/重解析点）。
#[tauri::command]
pub async fn trusted_workspace_roots_add(
    store: tauri::State<'_, Arc<trusted_workspaces::TrustedWorkspacesStore>>,
    path: String,
) -> Result<Vec<String>, String> {
    crate::panic_guard::run_guarded_async("trusted_workspace_roots_add", async move {
        crate::app_lock::require_unlocked_async().await?;
        let store = Arc::clone(store.inner());
        crate::panic_guard::run_guarded_blocking("trusted_workspace_roots_add", move || {
            // 故意跳过 fs_scope::assert_path（该命令在打开项目前注册新根）；
            // 改为校验排除系统目录、凭据目录、受保护应用目录与 `.git`。
            crate::fs_scope::assert_safe_workspace_root_candidate(std::path::Path::new(&path))?;
            store.add_root(&path)
        })
        .await
    })
    .await
}

/// 按规范化路径移除受信任工作区根目录并持久化更新后的白名单（仅从 JSON 白名单删减记录，无任意文件读写）。
#[tauri::command]
pub async fn trusted_workspace_roots_remove(
    store: tauri::State<'_, Arc<trusted_workspaces::TrustedWorkspacesStore>>,
    path: String,
) -> Result<Vec<String>, String> {
    crate::panic_guard::run_guarded_async("trusted_workspace_roots_remove", async move {
        crate::app_lock::require_unlocked_async().await?;
        let store = Arc::clone(store.inner());
        crate::panic_guard::run_guarded_blocking("trusted_workspace_roots_remove", move || {
            store.remove_root(&path)
        })
        .await
    })
    .await
}

pub(super) fn trusted_workspace_is_trusted_inner(
    store: &trusted_workspaces::TrustedWorkspacesStore,
    path: &str,
) -> Result<bool, String> {
    if path.trim().is_empty() {
        return Ok(false);
    }
    Ok(matches!(store.is_path_trusted_or_child(path), Ok(true)))
}

/// 校验目标路径是否位于受信任工作区根目录内或为其安全子目录（fail-closed：空路径或异常路径返回 `false`）。
#[tauri::command]
pub async fn trusted_workspace_is_trusted(
    store: tauri::State<'_, Arc<trusted_workspaces::TrustedWorkspacesStore>>,
    path: String,
) -> Result<bool, String> {
    crate::panic_guard::run_guarded_async("trusted_workspace_is_trusted", async move {
        crate::app_lock::require_unlocked_async().await?;
        let store = Arc::clone(store.inner());
        crate::panic_guard::run_guarded_blocking("trusted_workspace_is_trusted", move || {
            trusted_workspace_is_trusted_inner(&store, &path)
        })
        .await
    })
    .await
}

/// 查询 Web Clipper 专属最小权限 Bearer Token 的非明文脱敏状态（绝不返回明文）。
#[tauri::command]
pub async fn mcp_clipper_token_status() -> Result<McpTokenStatus, String> {
    crate::panic_guard::run_guarded_async("mcp_clipper_token_status", async move {
        crate::app_lock::require_unlocked_async().await?;
        crate::panic_guard::run_guarded_blocking(
            "mcp_clipper_token_status",
            clipper_token_status_sync,
        )
        .await
    })
    .await
}

/// 轮换 Web Clipper 专属最小权限 Bearer Token；服务端运行时原地热切换并保留 60s 宽限窗，仅返回脱敏状态。
#[tauri::command]
pub async fn mcp_clipper_rotate_token(
    handle: tauri::State<'_, McpServerHandle>,
) -> Result<McpTokenStatus, String> {
    crate::panic_guard::run_guarded_async("mcp_clipper_rotate_token", async move {
        crate::app_lock::require_unlocked_async().await?;
        let _lifecycle = handle.lifecycle.lock().await;
        let next_token = crate::panic_guard::run_guarded_blocking(
            "mcp_clipper_rotate_token",
            auth::rotate_clipper_token,
        )
        .await?;
        let status = build_token_status(Some(&next_token));
        handle.rotate_clipper_token_in_place(next_token, TOKEN_ROTATION_GRACE_SECS);
        Ok(status)
    })
    .await
}

/// 供设置页显式配对按钮复制的 Web Clipper 最小权限专属令牌（严格仅限 `/clipper/*`，绝不可访问 `/mcp`；不落盘、不记日志）。
#[tauri::command]
pub async fn mcp_clipper_get_pairing_token() -> Result<String, String> {
    crate::panic_guard::run_guarded_async("mcp_clipper_get_pairing_token", async move {
        crate::app_lock::require_unlocked_async().await?;
        let token = crate::panic_guard::run_guarded_blocking(
            "mcp_clipper_get_pairing_token",
            auth::load_or_create_clipper_token,
        )
        .await?;
        log::info!("[mcp_server] clipper pairing token retrieved for explicit copy (redacted)");
        Ok(token)
    })
    .await
}

async fn clipper_allowed_extensions_get_inner(
    app_data_dir: std::path::PathBuf,
    slot: Option<handle::SharedClipperAllowlistSlot>,
) -> Result<Vec<String>, String> {
    crate::panic_guard::run_guarded_blocking("mcp_clipper_allowed_extensions_get", move || {
        let store = match slot {
            Some(s) => McpServerHandle::shared_clipper_allowlist_from_slot(&s, &app_data_dir),
            None => std::sync::Arc::new(
                clipper_auth::ClipperExtensionAllowlist::load_from_app_data_dir(&app_data_dir),
            ),
        };
        Ok(store.list())
    })
    .await
}

async fn clipper_allowed_extensions_mutate_inner(
    op_name: &'static str,
    app_data_dir: std::path::PathBuf,
    handle: &McpServerHandle,
    extension_id: String,
    add: bool,
) -> Result<Vec<String>, String> {
    let slot = handle.clipper_allowlist_slot();
    let updated = crate::panic_guard::run_guarded_blocking(op_name, move || {
        let store = McpServerHandle::shared_clipper_allowlist_from_slot(&slot, &app_data_dir);
        if add {
            store.add_id(&extension_id)
        } else {
            store.remove_id(&extension_id)
        }
    })
    .await?;
    handle.sync_clipper_allowed_extensions(updated.clone());
    Ok(updated)
}

/// 查询已登记的 Web Clipper 浏览器扩展 ID 白名单（fail-closed：空列表拒绝所有浏览器扩展 Origin）。
#[tauri::command]
pub async fn mcp_clipper_allowed_extensions_get<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
) -> Result<Vec<String>, String> {
    crate::panic_guard::run_guarded_async("mcp_clipper_allowed_extensions_get", async move {
        crate::app_lock::require_unlocked_async().await?;
        use tauri::Manager;
        let app_data_dir = app
            .path()
            .app_data_dir()
            .ctx("failed to resolve app data directory")?;
        let slot = app
            .try_state::<McpServerHandle>()
            .map(|h| h.clipper_allowlist_slot());
        clipper_allowed_extensions_get_inner(app_data_dir, slot).await
    })
    .await
}

/// 校验并登记一个允许跨域访问 `/clipper/*` 的浏览器扩展 ID（持久化至 `clipper-allowed-extensions.json` 并热同步运行态）。
#[tauri::command]
pub async fn mcp_clipper_allowed_extensions_add<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    handle: tauri::State<'_, McpServerHandle>,
    extension_id: String,
) -> Result<Vec<String>, String> {
    crate::panic_guard::run_guarded_async("mcp_clipper_allowed_extensions_add", async move {
        crate::app_lock::require_unlocked_async().await?;
        use tauri::Manager;
        let app_data_dir = app
            .path()
            .app_data_dir()
            .ctx("failed to resolve app data directory")?;
        clipper_allowed_extensions_mutate_inner(
            "mcp_clipper_allowed_extensions_add",
            app_data_dir,
            &handle,
            extension_id,
            true,
        )
        .await
    })
    .await
}

/// 移除一个已登记的 Web Clipper 浏览器扩展 ID 并立即热同步运行态。
#[tauri::command]
pub async fn mcp_clipper_allowed_extensions_remove<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    handle: tauri::State<'_, McpServerHandle>,
    extension_id: String,
) -> Result<Vec<String>, String> {
    crate::panic_guard::run_guarded_async("mcp_clipper_allowed_extensions_remove", async move {
        crate::app_lock::require_unlocked_async().await?;
        use tauri::Manager;
        let app_data_dir = app
            .path()
            .app_data_dir()
            .ctx("failed to resolve app data directory")?;
        clipper_allowed_extensions_mutate_inner(
            "mcp_clipper_allowed_extensions_remove",
            app_data_dir,
            &handle,
            extension_id,
            false,
        )
        .await
    })
    .await
}
