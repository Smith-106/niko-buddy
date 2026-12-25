// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

//! Tauri IPC 命令：MCP 服务端启停、会话授权、Token 轮换、Antigravity 配置写入与受信任工作区管理。

use std::sync::Arc;

use super::handle::write_antigravity_config_with_handle;
use super::*;
use crate::err_ctx::OptionCtxExt;

// ── 生命周期托管与 Tauri 命令 ───────────────────────────────────────────────

/// 启动对外控制面。已在运行时幂等返回当前端口。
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
        // 缺省 = 只读：不传 scope 的老调用方（含测试）不会因为这次改动凭空拿到写权限。
        let granted = match scope.as_deref() {
            None => session::SessionScope::Read,
            Some(raw) => match session::SessionScope::parse(raw) {
                Some(parsed) => parsed,
                None => {
                    return Err(format!(
                        "未知 scope: {raw}（只接受 read / settings / project）"
                    ));
                }
            },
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
        let tokens_for_sync = migrated_from_legacy.then(|| tokens.clone());
        // `StateBridgeState` 与 `TrustedWorkspacesStore` 均持共享引用，克隆即共享同一实例。
        let server = start_with_clipper_auth(
            app,
            bridge.inner().clone(),
            trusted_workspaces.inner().clone(),
            DEFAULT_PORT,
            tokens,
            None,
            Some(clipper_token),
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
                .ok_or_else(|| format!("Unknown MCP tool profile: {raw}"))?,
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
        write_antigravity_config_with_handle(
            &handle,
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
}

#[cfg(test)]
pub(super) fn build_rotate_token_result(
    token_status: McpTokenStatus,
    sync_result: Result<bool, String>,
) -> McpTokenRotateResult {
    build_rotate_token_result_with_grace(token_status, sync_result, 0)
}

pub(super) fn build_rotate_token_result_with_grace(
    token_status: McpTokenStatus,
    sync_result: Result<bool, String>,
    grace_window_seconds: u64,
) -> McpTokenRotateResult {
    match sync_result {
        Ok(synced) => McpTokenRotateResult {
            token_status,
            ide_config_synced: synced,
            ide_sync_warning: None,
            grace_window_seconds,
        },
        Err(err) => McpTokenRotateResult {
            token_status,
            ide_config_synced: false,
            ide_sync_warning: Some(format!(
                "Token rotated, but syncing Antigravity mcp_config.json failed (IDE may still hold the previous token; please re-write config manually): {err}"
            )),
            grace_window_seconds,
        },
    }
}

/// 轮换 bearer token；若服务端在运行，则原地热切换新 token 并为上一代 token 保留 60s 平滑过渡宽限窗
/// （零停服、零 TCP 断流、完整保留在途 `Mcp-Session-Id` 会话表；停服/吊销立即失效；仅返回脱敏状态，不返回明文）。
#[tauri::command]
pub async fn mcp_server_rotate_token<R: tauri::Runtime>(
    _app: tauri::AppHandle<R>,
    handle: tauri::State<'_, McpServerHandle>,
    _bridge: tauri::State<'_, state_bridge::StateBridgeState>,
    _trusted_workspaces: tauri::State<'_, Arc<trusted_workspaces::TrustedWorkspacesStore>>,
) -> Result<McpTokenRotateResult, String> {
    crate::panic_guard::run_guarded_async("mcp_server_rotate_token", async move {
        crate::app_lock::require_unlocked_async().await?;
        let _lifecycle = handle.lifecycle.lock().await;
        let port = handle.port().unwrap_or(DEFAULT_PORT);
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
        let sync_result = antigravity_config::sync_default_antigravity_mcp_config_after_rotation(
            port,
            tokens_for_sync,
        )
        .await;
        Ok(build_rotate_token_result_with_grace(
            status,
            sync_result,
            grace_secs,
        ))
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
            .map_err(|e| format!("failed to resolve app data directory: {e}"))?;
        crate::panic_guard::run_guarded_blocking("mcp_clipper_allowed_extensions_get", move || {
            Ok(
                clipper_auth::ClipperExtensionAllowlist::load_from_app_data_dir(&app_data_dir)
                    .list(),
            )
        })
        .await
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
            .map_err(|e| format!("failed to resolve app data directory: {e}"))?;
        let updated = crate::panic_guard::run_guarded_blocking(
            "mcp_clipper_allowed_extensions_add",
            move || {
                let store =
                    clipper_auth::ClipperExtensionAllowlist::load_from_app_data_dir(&app_data_dir);
                store.add_id(&extension_id)
            },
        )
        .await?;
        handle.sync_clipper_allowed_extensions(updated.clone());
        Ok(updated)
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
            .map_err(|e| format!("failed to resolve app data directory: {e}"))?;
        let updated = crate::panic_guard::run_guarded_blocking(
            "mcp_clipper_allowed_extensions_remove",
            move || {
                let store =
                    clipper_auth::ClipperExtensionAllowlist::load_from_app_data_dir(&app_data_dir);
                store.remove_id(&extension_id)
            },
        )
        .await?;
        handle.sync_clipper_allowed_extensions(updated.clone());
        Ok(updated)
    })
    .await
}
