// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

//! Tauri IPC 命令：MCP 服务端启停、会话授权、Token 轮换、Antigravity 配置写入与受信任工作区管理。

use std::sync::Arc;

use super::handle::write_antigravity_config_with_handle;
use super::*;

// ── 生命周期托管与 Tauri 命令 ───────────────────────────────────────────────

/// 启动对外控制面。已在运行时幂等返回当前端口。
#[tauri::command]
pub async fn mcp_server_start(
    app: tauri::AppHandle,
    handle: tauri::State<'_, McpServerHandle>,
    bridge: tauri::State<'_, state_bridge::StateBridgeState>,
    trusted_workspaces: tauri::State<'_, Arc<trusted_workspaces::TrustedWorkspacesStore>>,
    scope: Option<String>,
) -> Result<u16, String> {
    crate::panic_guard::run_guarded_async("mcp_server_start", async move {
        crate::app_lock::require_unlocked_async().await?;
        // 缺省 = 只读：不传 scope 的老调用方（含测试）不会因为这次改动凭空拿到写权限。
        let granted = match scope.as_deref() {
            None => session::SessionScope::Read,
            Some(raw) => session::SessionScope::parse(raw)
                .ok_or_else(|| format!("未知 scope: {raw}（只接受 read / settings / project）"))?,
        };
        // `full` 与 `auto` 不能在启动时授予：客户端带着 token 重新 initialize 就能拿到，
        // 而用户根本不知道发过。它们只能逐会话授权（见 `mcp_session_grant_full` /
        // `mcp_session_grant_auto`）。
        if granted == session::SessionScope::Full {
            return Err(
                "full 不能在启动时授予。请先用 read / settings / project 启动，再到设置页「外部控制」里对具体会话点「授予完整写入」。".to_string(),
            );
        }
        if granted == session::SessionScope::Auto {
            return Err(
                "auto 不能在启动时授予。请先用 read / settings / project 启动，再到设置页「外部控制」里对具体会话点「授予自动编排」。".to_string(),
            );
        }

        let _lifecycle = handle.lifecycle.lock().await;
        if let Some(port) = handle.port() {
            // 已在运行：scope 未变则幂等返回；变了就按新 scope 重启。
            // 静默忽略 scope 变化会让界面上的开关看起来生效了、实际没生效。
            if handle.scope() == Some(granted) {
                return Ok(port);
            }
            handle.replace(None);
            log::info!("[mcp_server] scope changed to {granted:?}, restarting");
        }

        let (tokens, migrated_from_legacy) =
            tokio::task::spawn_blocking(auth::ensure_profile_tokens)
                .await
                .map_err(|e| format!("mcp_server_start ensure_profile_tokens task join error: {e}"))??;
        let tokens_for_sync = migrated_from_legacy.then(|| tokens.clone());
        // `StateBridgeState` 与 `TrustedWorkspacesStore` 均持共享引用，克隆即共享同一实例。
        let server = start(
            app,
            bridge.inner().clone(),
            trusted_workspaces.inner().clone(),
            DEFAULT_PORT,
            tokens,
            granted,
        )
        .await?;
        let port = server.port;
        handle.replace(Some(server));
        if let Some(sync_tokens) = tokens_for_sync {
            match antigravity_config::sync_default_antigravity_mcp_config_after_rotation(
                port,
                sync_tokens,
            )
            .await
            {
                Ok(true) => {
                    log::info!(
                        "[mcp_server] retired legacy bearer token and synced Antigravity mcp_config.json with per-profile tokens"
                    );
                }
                Ok(false) => {
                    log::info!(
                        "[mcp_server] retired legacy bearer token to per-profile tokens (no existing Antigravity mcp_config.json entries to sync)"
                    );
                }
                Err(err) => {
                    log::warn!(
                        "[mcp_server] retired legacy bearer token, but best-effort Antigravity mcp_config.json sync failed: {err}"
                    );
                }
            }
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
            .ok_or_else(|| "服务未运行，没有可授权的会话".to_string())?;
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
            .ok_or_else(|| "服务未运行，没有可吊销的会话".to_string())?;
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
            .ok_or_else(|| "服务未运行，没有可授权的会话".to_string())?;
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
            .ok_or_else(|| "服务未运行，没有可吊销的会话".to_string())?;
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

/// 查询服务端状态。
#[tauri::command]
pub async fn mcp_server_status(
    handle: tauri::State<'_, McpServerHandle>,
) -> Result<McpServerStatus, String> {
    crate::panic_guard::run_guarded_async("mcp_server_status", async move {
        crate::app_lock::require_unlocked_async().await?;
        let port = handle.port();
        let tool_names = tools::cached_tool_names();
        Ok(McpServerStatus {
            running: port.is_some(),
            port,
            tool_count: tool_names.len(),
            tools: tool_names.to_vec(),
            scope: handle.scope().unwrap_or(session::SessionScope::Read),
            sessions: handle.sessions(),
            endpoint: format!("http://127.0.0.1:{}/mcp", port.unwrap_or(DEFAULT_PORT)),
        })
    })
    .await
}

/// 查询当前 Bearer Token 脱敏状态（仅返回配置态、前缀/掩码与短指纹，绝不返回明文）。
#[tauri::command]
pub async fn mcp_server_token_status() -> Result<McpTokenStatus, String> {
    crate::panic_guard::run_guarded_async("mcp_server_token_status", async move {
        crate::app_lock::require_unlocked_async().await?;
        tauri::async_runtime::spawn_blocking(|| {
            crate::panic_guard::run_guarded("mcp_server_token_status", token_status_sync)
        })
        .await
        .map_err(|e| format!("mcp_server_token_status blocking task join error: {e}"))?
    })
    .await
}

/// 由后端从凭据库读取 Bearer Token 并直接写入 `~/.gemini/config/mcp_config.json`（不经 WebView）。
#[tauri::command]
pub async fn mcp_server_write_antigravity_config(
    handle: tauri::State<'_, McpServerHandle>,
    profile: Option<String>,
    dual_profile: Option<bool>,
) -> Result<AntigravityMcpConfigWriteResult, String> {
    let write_dual = dual_profile.unwrap_or(false);
    crate::panic_guard::run_guarded_async("mcp_server_write_antigravity_config", async move {
        crate::app_lock::require_unlocked_async().await?;
        write_antigravity_config_with_handle(&handle, profile, move |port, parsed_profile| {
            crate::panic_guard::run_guarded("mcp_server_write_antigravity_config", || {
                let home = crate::commands::local_cli_config::resolve_home_dir()
                    .ok_or_else(|| "Unable to resolve user home directory".to_string())?;
                let config_path = home.join(".gemini").join("config").join("mcp_config.json");
                let (tokens, _migrated) = auth::ensure_profile_tokens()?;
                if write_dual {
                    write_dual_profile_antigravity_mcp_config_to_path(
                        &home,
                        &config_path,
                        port,
                        &tokens,
                    )
                } else {
                    write_antigravity_mcp_config_to_path(
                        &home,
                        &config_path,
                        port,
                        parsed_profile,
                        &tokens,
                    )
                }
            })
        })
        .await
    })
    .await
}

/// Token 轮换结果：通过 `#[serde(flatten)]` 完整保留 `McpTokenStatus` 全部既有字段（向后兼容前端），
/// 并向上透传 Antigravity `mcp_config.json` 同步状态与告警，避免静默吞错（DEF-W2-076）。
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct McpTokenRotateResult {
    #[serde(flatten)]
    pub token_status: McpTokenStatus,
    pub ide_config_synced: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ide_sync_warning: Option<String>,
}

pub(super) fn build_rotate_token_result(
    token_status: McpTokenStatus,
    sync_result: Result<bool, String>,
) -> McpTokenRotateResult {
    match sync_result {
        Ok(synced) => McpTokenRotateResult {
            token_status,
            ide_config_synced: synced,
            ide_sync_warning: None,
        },
        Err(err) => McpTokenRotateResult {
            token_status,
            ide_config_synced: false,
            ide_sync_warning: Some(format!(
                "Token rotated, but syncing Antigravity mcp_config.json failed (IDE may still hold the previous token; please re-write config manually): {err}"
            )),
        },
    }
}

/// 轮换 bearer token；若服务端在运行，则用新 token 重启，旧 token 立即失效（仅返回脱敏状态，不返回明文）。
#[tauri::command]
pub async fn mcp_server_rotate_token(
    app: tauri::AppHandle,
    handle: tauri::State<'_, McpServerHandle>,
    bridge: tauri::State<'_, state_bridge::StateBridgeState>,
    trusted_workspaces: tauri::State<'_, Arc<trusted_workspaces::TrustedWorkspacesStore>>,
) -> Result<McpTokenRotateResult, String> {
    crate::panic_guard::run_guarded_async("mcp_server_rotate_token", async move {
        crate::app_lock::require_unlocked_async().await?;
        let _lifecycle = handle.lifecycle.lock().await;
        let port = handle.port().unwrap_or(DEFAULT_PORT);
        let previous_scope = handle.scope();
        handle.replace(None);
        let tokens = tokio::task::spawn_blocking(auth::rotate_profile_tokens)
            .await
            .map_err(|e| format!("mcp_server_rotate_token task join error: {e}"))??;
        let status = build_profile_tokens_status(&tokens);
        let tokens_for_sync = tokens.clone();
        if let Some(granted) = previous_scope {
            let server = start(
                app,
                bridge.inner().clone(),
                trusted_workspaces.inner().clone(),
                DEFAULT_PORT,
                tokens,
                granted,
            )
            .await?;
            handle.replace(Some(server));
        }
        let sync_result = antigravity_config::sync_default_antigravity_mcp_config_after_rotation(
            port,
            tokens_for_sync,
        )
        .await;
        Ok(build_rotate_token_result(status, sync_result))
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
        tauri::async_runtime::spawn_blocking(move || {
            crate::panic_guard::run_guarded("trusted_workspace_roots_get", || Ok(store.get_roots()))
        })
        .await
        .map_err(|e| format!("trusted_workspace_roots_get blocking task join error: {e}"))?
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
        tauri::async_runtime::spawn_blocking(move || {
            crate::panic_guard::run_guarded("trusted_workspace_roots_add", || {
                // 故意跳过 fs_scope::assert_path（该命令在打开项目前注册新根）；
                // 改为校验排除系统目录、凭据目录、受保护应用目录与 `.git`。
                crate::fs_scope::assert_safe_workspace_root_candidate(std::path::Path::new(&path))?;
                store.add_root(&path)
            })
        })
        .await
        .map_err(|e| format!("trusted_workspace_roots_add blocking task join error: {e}"))?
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
        tauri::async_runtime::spawn_blocking(move || {
            crate::panic_guard::run_guarded("trusted_workspace_roots_remove", || {
                store.remove_root(&path)
            })
        })
        .await
        .map_err(|e| format!("trusted_workspace_roots_remove blocking task join error: {e}"))?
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
        tauri::async_runtime::spawn_blocking(move || {
            crate::panic_guard::run_guarded("trusted_workspace_is_trusted", || {
                trusted_workspace_is_trusted_inner(&store, &path)
            })
        })
        .await
        .map_err(|e| format!("trusted_workspace_is_trusted blocking task join error: {e}"))?
    })
    .await
}
