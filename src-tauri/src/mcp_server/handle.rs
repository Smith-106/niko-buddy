// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

//! MCP Server 托管句柄、运行态与脱敏 Token 状态——自 `mcp_server/mod.rs` 剥离（M9 收敛拆分）。

use std::collections::BTreeMap;

use crate::err_ctx::{lock_recover, OptionCtxExt, ResultCtxExt};

use super::startup_config::{McpPortSource, McpStartupConfig};
use super::{auth, session, writes, LocalMcpBinding, RunningServer, ServerState, DEFAULT_PORT};

pub(super) type SharedClipperAllowlistInner = std::sync::Mutex<
    Option<(
        std::path::PathBuf,
        std::sync::Arc<super::clipper_auth::ClipperExtensionAllowlist>,
    )>,
>;
pub(super) type SharedClipperAllowlistSlot = std::sync::Arc<SharedClipperAllowlistInner>;

/// 用户可配置的本地回环 MCP 监听端口区间（避开特权端口 <1024）与持久化配置文件名。
pub const MIN_CONFIGURABLE_PORT: u16 = 1024;
pub const MAX_CONFIGURABLE_PORT: u16 = 65535;
pub const MCP_SERVER_PORT_FILENAME: &str = "mcp-server-port.json";

#[derive(serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct PersistedMcpPort {
    version: u32,
    port: u16,
}

/// 校验本地回环 MCP 端口是否处于允许区间 `1024..=65535`。
pub fn validate_configurable_port(port: u16) -> Result<u16, String> {
    if port < MIN_CONFIGURABLE_PORT {
        return Err(format!(
            "MCP 监听端口必须在 {MIN_CONFIGURABLE_PORT}-{MAX_CONFIGURABLE_PORT} 之间（收到 {port}）"
        ));
    }
    Ok(port)
}

/// 从 `app_data_dir/mcp-server-port.json` 安全读取已持久化的本地监听端口（缺失、损坏或含符号链接时返回 `None`）。
pub fn read_persisted_port_opt(app_data_dir: &std::path::Path) -> Option<u16> {
    let path = app_data_dir.join(MCP_SERVER_PORT_FILENAME);
    if crate::agent_gate_policy::assert_no_symlink_or_reparse_in_scope(&path, Some(app_data_dir))
        .is_err()
    {
        return None;
    }
    let meta = std::fs::symlink_metadata(&path).ok()?;
    if crate::agent_gate_policy::metadata_is_symlink_or_reparse_point(&meta) || !meta.is_file() {
        return None;
    }
    let raw = std::fs::read_to_string(&path).ok()?;
    serde_json::from_str::<PersistedMcpPort>(&raw)
        .ok()
        .and_then(|cfg| validate_configurable_port(cfg.port).ok())
}

/// 从 `app_data_dir/mcp-server-port.json` 安全读取已持久化的本地监听端口（缺失、损坏或含符号链接时回退 `DEFAULT_PORT`）。
pub fn read_persisted_port(app_data_dir: &std::path::Path) -> u16 {
    read_persisted_port_opt(app_data_dir).unwrap_or(DEFAULT_PORT)
}

/// 校验并原子持久化本地监听端口至 `app_data_dir/mcp-server-port.json`（拒绝符号链接/重解析点）。
pub fn write_persisted_port(app_data_dir: &std::path::Path, port: u16) -> Result<u16, String> {
    let valid = validate_configurable_port(port)?;
    std::fs::create_dir_all(app_data_dir)
        .ctx("failed to prepare app data dir for mcp port config")?;
    let path = app_data_dir.join(MCP_SERVER_PORT_FILENAME);
    crate::agent_gate_policy::assert_no_symlink_or_reparse_in_scope(&path, Some(app_data_dir))?;
    let payload = PersistedMcpPort {
        version: 1,
        port: valid,
    };
    let mut bytes =
        serde_json::to_vec_pretty(&payload).ctx("failed to serialize mcp port config")?;
    bytes.push(b'\n');
    crate::commands::fs::write_atomic_physical_bytes(&path, &bytes)
        .ctx("failed to persist mcp port config")?;
    Ok(valid)
}

/// 托管的服务端句柄。
///
/// **默认不启动**：开启外部控制是用户的显式动作，不是应用启动时的默认行为
/// （沿用仓库既有「最小攻击面」取向）。设置页的「外部控制」开关调
/// [`mcp_server_start`] / [`mcp_server_stop`]。
#[derive(Default)]
pub struct McpServerHandle {
    pub(super) inner: std::sync::Mutex<Option<RunningServer>>,
    pub(super) lifecycle: tokio::sync::Mutex<()>,
    pub(super) generation: std::sync::atomic::AtomicU64,
    pub(super) configured_port: std::sync::atomic::AtomicU16,
    pub(super) port_source: std::sync::atomic::AtomicU8,
    pub(super) clipper_allowlist: SharedClipperAllowlistSlot,
}

impl McpServerHandle {
    /// 当前已配置的监听端口（未配置时回退 `DEFAULT_PORT = 45871`）。
    pub fn configured_port(&self) -> u16 {
        let stored = self
            .configured_port
            .load(std::sync::atomic::Ordering::Acquire);
        if stored >= MIN_CONFIGURABLE_PORT {
            stored
        } else {
            DEFAULT_PORT
        }
    }

    /// 当前端口配置的真源来源（`cli` / `env` / `persisted` / `default`）。
    pub fn port_source(&self) -> McpPortSource {
        McpPortSource::from_u8(self.port_source.load(std::sync::atomic::Ordering::Acquire))
    }

    /// 更新内存中的已配置监听端口与来源标记。
    pub fn set_configured_port_with_source(&self, port: u16, source: McpPortSource) {
        self.configured_port
            .store(port, std::sync::atomic::Ordering::Release);
        self.port_source
            .store(source.to_u8(), std::sync::atomic::Ordering::Release);
    }

    /// 更新内存中的已配置监听端口（由持久化命令或应用启动回水调用）。
    pub fn set_configured_port_memory(&self, port: u16) {
        self.set_configured_port_with_source(port, McpPortSource::Persisted);
    }

    /// 启动时按优先级（CLI > Env > 持久化文件 > 默认 45871）回水监听端口配置。
    pub fn hydrate_from_startup_config(
        &self,
        app_data_dir: Option<&std::path::Path>,
        cfg: &McpStartupConfig,
    ) -> (u16, McpPortSource) {
        if let Some((port, source)) = cfg.port_override {
            self.set_configured_port_with_source(port, source);
            return (port, source);
        }
        if let Some(dir) = app_data_dir {
            if let Some(persisted) = read_persisted_port_opt(dir) {
                self.set_configured_port_with_source(persisted, McpPortSource::Persisted);
                return (persisted, McpPortSource::Persisted);
            }
        }
        self.set_configured_port_with_source(DEFAULT_PORT, McpPortSource::Default);
        (DEFAULT_PORT, McpPortSource::Default)
    }

    /// 启动时从 `app_data_dir/mcp-server-port.json` 回水已配置端口至内存缓存。
    pub fn hydrate_configured_port_from_app_data_dir(&self, app_data_dir: &std::path::Path) -> u16 {
        self.hydrate_from_startup_config(Some(app_data_dir), &McpStartupConfig::default())
            .0
    }

    /// 当前监听端口（未运行为 `None`）。
    pub fn port(&self) -> Option<u16> {
        let guard = lock_recover(&self.inner);
        guard.as_ref().map(|s| s.port)
    }

    /// 当前授予的权限域（未运行为 `None`；优先反映原地热切换值）。
    pub fn scope(&self) -> Option<session::SessionScope> {
        let guard = lock_recover(&self.inner);
        guard.as_ref().map(|s| s.state.current_granted_scope())
    }

    /// 运行中原地热切换服务端权限域并同步全部在线会话（零停服、零断连），
    /// 同时递增 `generation` 通知同进程 ACP 感知权限变更。未运行返回 `false`。
    pub(super) fn set_scope_in_place(&self, next: session::SessionScope) -> bool {
        let mut guard = lock_recover(&self.inner);
        let Some(server) = guard.as_mut() else {
            return false;
        };
        server.state.set_granted_scope_in_place(next);
        server.state.sessions.sync_all_base_scopes(next);
        // #202.4: 确保降级后的会话权限快照立即持久化，异常重启绝不复活旧授权标记。
        server.state.sessions.persist_current_snapshot();
        server.generation = self
            .generation
            .fetch_add(1, std::sync::atomic::Ordering::AcqRel)
            + 1;
        true
    }

    /// 读取当前运行实例的 4 档 Token 副本（仅 `mcp_server` 模块内部使用，绝不暴露给 WebView）。
    pub(super) fn current_tokens(&self) -> Option<auth::ProfileTokens> {
        let guard = lock_recover(&self.inner);
        guard.as_ref().map(|s| s.state.current_tokens())
    }

    /// 读取同进程嵌入式 ACP 专属 256-bit 随机通道密钥（绝不暴露给 WebView 或落盘）。
    pub(crate) fn embedded_channel_secret(&self) -> Option<String> {
        let guard = lock_recover(&self.inner);
        guard
            .as_ref()
            .map(|s| s.state.embedded_channel_secret.clone())
            .filter(|s| !s.is_empty())
    }

    /// 运行中原地热切换 Token：不停止 TCP 监听、不清空 `SessionRegistry`，同时递增 `generation` 通知 ACP 检测变更。
    /// 若服务端当前在运行返回 `true`，未运行返回 `false`。
    pub(super) fn rotate_tokens_in_place(
        &self,
        new_tokens: auth::ProfileTokens,
        grace_secs: u64,
    ) -> bool {
        let mut guard = lock_recover(&self.inner);
        let Some(server) = guard.as_mut() else {
            return false;
        };
        server.state.rotate_tokens_in_place(new_tokens, grace_secs);
        server.generation = self
            .generation
            .fetch_add(1, std::sync::atomic::Ordering::AcqRel)
            + 1;
        true
    }

    /// 运行中原地热切换 Web Clipper 专属令牌（零停服、零 MCP 会话中断）。
    pub(super) fn rotate_clipper_token_in_place(&self, new_token: String, grace_secs: u64) -> bool {
        let guard = lock_recover(&self.inner);
        let Some(server) = guard.as_ref() else {
            return false;
        };
        server
            .state
            .rotate_clipper_token_in_place(new_token, grace_secs);
        true
    }

    /// 获取或加载共享的 Web Clipper 扩展白名单存储，确保并发 add/remove 串行化（RS-07）。
    pub(super) fn shared_clipper_allowlist(
        &self,
        app_data_dir: &std::path::Path,
    ) -> std::sync::Arc<super::clipper_auth::ClipperExtensionAllowlist> {
        Self::shared_clipper_allowlist_from_slot(&self.clipper_allowlist, app_data_dir)
    }

    /// 克隆底层白名单缓存槽句柄，便于在 `spawn_blocking` 中延迟加载而不阻塞 async 线程。
    pub(super) fn clipper_allowlist_slot(&self) -> SharedClipperAllowlistSlot {
        std::sync::Arc::clone(&self.clipper_allowlist)
    }

    pub(super) fn shared_clipper_allowlist_from_slot(
        slot_lock: &SharedClipperAllowlistInner,
        app_data_dir: &std::path::Path,
    ) -> std::sync::Arc<super::clipper_auth::ClipperExtensionAllowlist> {
        let mut slot = lock_recover(slot_lock);
        if let Some((ref cached_dir, ref store)) = *slot {
            if cached_dir == app_data_dir && !store.is_load_failed() {
                return std::sync::Arc::clone(store);
            }
        }
        let store = std::sync::Arc::new(
            super::clipper_auth::ClipperExtensionAllowlist::load_from_app_data_dir(app_data_dir),
        );
        if !store.is_load_failed() {
            *slot = Some((app_data_dir.to_path_buf(), std::sync::Arc::clone(&store)));
        } else {
            *slot = None;
        }
        store
    }

    /// 同步运行中服务端的 Web Clipper 浏览器扩展 ID 白名单。
    pub(super) fn sync_clipper_allowed_extensions(&self, ids: Vec<String>) -> bool {
        let guard = lock_recover(&self.inner);
        let Some(server) = guard.as_ref() else {
            return false;
        };
        server.state.sync_clipper_allowed_extensions(ids);
        true
    }

    /// 返回当前运行实例的脱敏绑定指纹（端口、scope、token SHA-256 摘要、单调代数）。
    /// 绝不暴露明文 Bearer token。
    pub async fn running_binding_fingerprint(&self) -> Option<LocalMcpBinding> {
        let guard = lock_recover(&self.inner);
        guard.as_ref().map(RunningServer::binding)
    }

    /// 供同进程官方 ACP 会话按角色档位读取当前运行中的本地回环端口、
    /// 对应 `ToolProfile` 的 Bearer token 与共享脱敏绑定指纹。
    /// 仅限 Rust crate 内部使用（`pub(crate)`），绝不向 webview 或日志泄露明文 token。
    pub(crate) async fn running_connection_info_with_binding_for_profile(
        &self,
        profile: session::ToolProfile,
    ) -> Option<(u16, String, LocalMcpBinding)> {
        let guard = lock_recover(&self.inner);
        guard.as_ref().map(|server| {
            (
                server.port,
                server.state.current_tokens().token_for(profile).to_string(),
                server.binding(),
            )
        })
    }

    /// 仅限单测使用的默认 `WriterSub` 便捷包装；生产 ACP 调用方必须显式调用
    /// [`Self::running_connection_info_with_binding_for_profile`]。
    #[cfg(test)]
    pub(crate) async fn running_connection_info_with_binding(
        &self,
    ) -> Option<(u16, String, LocalMcpBinding)> {
        self.running_connection_info_with_binding_for_profile(session::ToolProfile::WriterSub)
            .await
    }

    /// 供同进程官方 ACP 会话读取当前运行中的本地回环端口、`WriterSub` Bearer token 与授予权限域。
    /// 仅限 Rust crate 内部使用（`pub(crate)`），绝不向 webview 泄露明文 token。
    #[cfg(test)]
    pub(crate) fn running_connection_info_with_scope(
        &self,
    ) -> Option<(u16, String, session::SessionScope)> {
        let guard = lock_recover(&self.inner);
        guard.as_ref().map(|server| {
            (
                server.port,
                server
                    .state
                    .current_tokens()
                    .token_for(session::ToolProfile::WriterSub)
                    .to_string(),
                server.state.current_granted_scope(),
            )
        })
    }

    /// 供同进程官方 ACP 会话读取当前运行中的本地回环端口与 Bearer token。
    /// 仅限 Rust crate 内部使用（`pub(crate)`），绝不向 webview 泄露明文 token。
    #[cfg(test)]
    pub(crate) fn running_connection_info(&self) -> Option<(u16, String)> {
        self.running_connection_info_with_scope()
            .map(|(port, token, _scope)| (port, token))
    }

    /// 当前会话快照（未运行则为空）。
    pub fn sessions(&self) -> Vec<session::SessionInfo> {
        let guard = lock_recover(&self.inner);
        guard.as_ref().map(|s| s.sessions()).unwrap_or_default()
    }

    /// 在运行中服务端的状态上执行一段闭包；未运行返回 `None`。
    ///
    /// 给 `mcp_session_grant_full` / `revoke_full` 用：它们要改的是会话表本体，
    /// 而不是快照。
    pub(super) fn with_state<R>(&self, f: impl FnOnce(&ServerState) -> R) -> Option<R> {
        let guard = lock_recover(&self.inner);
        guard.as_ref().map(|running| f(&running.state))
    }

    /// 返回运行中服务端的最近 20 条脱敏 401/403/404/429 拒登/退避诊断快照（未运行则返回空快照）。
    pub fn auth_diagnostics(&self) -> super::auth_diagnostics::McpAuthDiagnosticsSnapshot {
        self.with_state(|state| {
            state.sessions.evict_expired();
            let mut snap = state
                .rate_limiter
                .diagnostics_snapshot(std::time::Instant::now());
            snap.active_session_count = state.sessions.len();
            snap
        })
        .unwrap_or(super::auth_diagnostics::McpAuthDiagnosticsSnapshot {
            active_backoff_buckets: 0,
            max_retry_after_secs: 0,
            active_session_count: 0,
            last_rejected_reason: None,
            events: Vec::new(),
        })
    }

    /// 一键清空运行中服务端的鉴权失败退避桶与诊断记录（未运行则返回全 0）。
    pub fn clear_auth_backoffs(&self) -> super::auth_diagnostics::McpClearBackoffResult {
        self.with_state(|state| state.rate_limiter.clear_auth_backoffs())
            .unwrap_or(super::auth_diagnostics::McpClearBackoffResult {
                cleared_buckets: 0,
                cleared_events: 0,
            })
    }

    pub(super) fn replace(&self, next: Option<RunningServer>) {
        let mut guard = lock_recover(&self.inner);
        if let Some(previous) = guard.take() {
            previous.stop();
        }
        *guard = next.map(|mut server| {
            server.generation = self
                .generation
                .fetch_add(1, std::sync::atomic::Ordering::AcqRel)
                + 1;
            server
        });
    }

    /// 原子切换到新运行实例，并延迟指定时间后关闭旧监听（供 `mcp.set_port` 在旧连接刷出 HTTP 200 后平滑释放旧端口）。
    pub(super) fn swap_with_deferred_stop(
        &self,
        mut next: RunningServer,
        delay: std::time::Duration,
    ) {
        let previous = {
            let mut guard = lock_recover(&self.inner);
            let prev = guard.take();
            next.generation = self
                .generation
                .fetch_add(1, std::sync::atomic::Ordering::AcqRel)
                + 1;
            *guard = Some(next);
            prev
        };
        if let Some(prev) = previous {
            if delay.is_zero() {
                prev.stop();
            } else {
                tokio::spawn(async move {
                    tokio::time::sleep(delay).await;
                    prev.stop();
                });
            }
        }
    }

    /// 停止运行中的服务端并释放监听端口（进程退出清理用）。
    pub fn stop(&self) {
        self.replace(None);
    }
}

/// 服务端状态快照（供设置页展示）。
#[derive(Debug, Clone, serde::Serialize)]
pub struct McpServerStatus {
    pub running: bool,
    pub port: Option<u16>,
    pub tool_count: usize,
    pub tools: Vec<&'static str>,
    /// 当前授予外部 Agent 的权限域（未运行时给出「将会授予」的值，便于界面回显）。
    pub scope: session::SessionScope,
    /// 已连接会话（未运行时为空）。
    pub sessions: Vec<session::SessionInfo>,
    /// 连接地址（未运行时仍给出，供用户提前配置客户端）。
    pub endpoint: String,
}

/// 非明文 Bearer Token 脱敏状态（P0-7：绝不向 WebView 返回完整明文 token）。
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct McpTokenStatus {
    pub configured: bool,
    pub prefix: String,
    pub masked_preview: String,
    pub fingerprint: String,
    pub length: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub profiles: Option<BTreeMap<String, McpTokenStatus>>,
}

/// 服务端直写 Antigravity `mcp_config.json` 的结果摘要（不含明文 token）。
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AntigravityMcpConfigWriteResult {
    pub config_path: String,
    pub server_name: String,
    pub endpoint: String,
    pub profile: String,
    pub token_status: McpTokenStatus,
}

/// 从可选 Bearer Token 构建非明文脱敏状态；短于 8 字符时隐藏前缀以防完整泄露。
pub fn build_token_status(token: Option<&str>) -> McpTokenStatus {
    let trimmed = token.map(str::trim).filter(|t| !t.is_empty());
    let Some(tok) = trimmed else {
        return McpTokenStatus {
            configured: false,
            prefix: String::new(),
            masked_preview: String::new(),
            fingerprint: String::new(),
            length: 0,
            profiles: None,
        };
    };
    let len = tok.chars().count();
    let prefix: String = if len >= 8 {
        tok.chars().take(4).collect()
    } else {
        String::new()
    };
    let masked_preview = if prefix.is_empty() {
        "••••••••".to_string()
    } else {
        format!("{prefix}••••••••")
    };
    let full_hash = writes::sha256_hex(tok.as_bytes());
    let fingerprint: String = full_hash.chars().take(8).collect();
    McpTokenStatus {
        configured: true,
        prefix,
        masked_preview,
        fingerprint,
        length: len,
        profiles: None,
    }
}

/// 从 4 档 per-profile token 槽位构建聚合非明文脱敏状态：
/// 顶层 5 字段按 `writer-sub` 填充保持前端完全向后兼容，`profiles` 含全部 4 档子摘要（各自 `profiles: None`、零明文）。
pub fn build_profile_token_statuses(slots: &auth::ProfileTokenSlots) -> McpTokenStatus {
    let mut profiles = BTreeMap::new();
    for profile in session::ToolProfile::ALL {
        profiles.insert(
            profile.as_str().to_string(),
            build_token_status(slots.token_for(profile)),
        );
    }
    let mut summary = build_token_status(slots.token_for(session::ToolProfile::WriterSub));
    summary.profiles = Some(profiles);
    summary
}

/// 从已就绪的 [`auth::ProfileTokens`] 构建聚合非明文脱敏状态。
pub fn build_profile_tokens_status(tokens: &auth::ProfileTokens) -> McpTokenStatus {
    build_profile_token_statuses(&tokens.to_slots())
}

/// 同步读取 OS Vault 中 4 档 MCP Bearer Token 的非明文脱敏状态。
pub fn token_status_sync() -> Result<McpTokenStatus, String> {
    let slots = auth::read_profile_tokens_locked()?;
    Ok(build_profile_token_statuses(&slots))
}

/// 同步读取 OS Vault 中 Web Clipper 专属 Bearer Token 的非明文脱敏状态。
pub fn clipper_token_status_sync() -> Result<McpTokenStatus, String> {
    let token = auth::read_clipper_token()?;
    Ok(build_token_status(token.as_deref()))
}

pub(super) type AntigravityConfigWriter = Box<
    dyn FnOnce(u16, session::ToolProfile) -> Result<AntigravityMcpConfigWriteResult, String>
        + Send
        + 'static,
>;

pub(super) async fn write_antigravity_config_with_handle(
    handle: &McpServerHandle,
    profile: Option<String>,
    writer: AntigravityConfigWriter,
) -> Result<AntigravityMcpConfigWriteResult, String> {
    let parsed_profile = match profile.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        None => session::ToolProfile::WriterSub,
        Some(raw) => session::ToolProfile::parse(raw)
            .ok_or_fmt(format_args!("Unknown MCP tool profile: {raw}"))?,
    };
    let _lifecycle = handle.lifecycle.lock().await;
    let port = handle.port().unwrap_or_else(|| handle.configured_port());
    tauri::async_runtime::spawn_blocking(move || writer(port, parsed_profile))
        .await
        .ctx("mcp_server_write_antigravity_config blocking task join error")?
}

#[cfg(test)]
mod handle_ratchet_tests {
    use super::*;

    #[tokio::test]
    async fn idle_handle_accessors_token_masking_and_config_writer_validation() {
        let handle = McpServerHandle::default();
        assert_eq!(handle.port(), None);
        assert_eq!(handle.scope(), None);
        assert!(handle.current_tokens().is_none());
        assert!(handle.embedded_channel_secret().is_none());
        assert!(!handle.rotate_tokens_in_place(
            auth::ProfileTokens {
                writer_sub: "w".into(),
                reviewer: "r".into(),
                architect: "a".into(),
                full_legacy: "f".into(),
            },
            60,
        ));
        assert!(handle.sessions().is_empty());
        assert!(handle.with_state(|_| 1u8).is_none());
        assert!(handle.running_binding_fingerprint().await.is_none());
        assert!(handle.running_connection_info().is_none());
        assert!(handle.running_connection_info_with_scope().is_none());
        handle.stop();

        let empty = build_token_status(None);
        assert!(!empty.configured);
        assert_eq!(empty.length, 0);

        let blank = build_token_status(Some("   "));
        assert!(!blank.configured);

        let short = build_token_status(Some("abc123"));
        assert!(short.configured);
        assert_eq!(short.prefix, "");
        assert_eq!(short.masked_preview, "••••••••");
        assert_eq!(short.fingerprint.len(), 8);

        let long = build_token_status(Some("nb_secret_token_12345"));
        assert!(long.configured);
        assert_eq!(long.prefix, "nb_s");
        assert_eq!(long.masked_preview, "nb_s••••••••");

        let bad = write_antigravity_config_with_handle(
            &handle,
            Some("unknown-profile".into()),
            Box::new(|_, _| unreachable!()),
        )
        .await
        .expect_err("unknown profile must fail");
        assert!(bad.contains("Unknown MCP tool profile"));

        let ok = write_antigravity_config_with_handle(
            &handle,
            None,
            Box::new(|port, profile| {
                Ok(AntigravityMcpConfigWriteResult {
                    config_path: "/tmp/mcp_config.json".into(),
                    server_name: "niko-buddy".into(),
                    endpoint: format!("http://127.0.0.1:{port}/mcp"),
                    profile: profile.as_str().into(),
                    token_status: build_token_status(Some("nb_secret_token_12345")),
                })
            }),
        )
        .await
        .expect("default profile succeeds");
        assert_eq!(ok.profile, "writer-sub");
        assert!(ok.endpoint.contains(&DEFAULT_PORT.to_string()));

        // Exercise derives & profile status helpers on status/result DTOs.
        let ok_clone = ok.clone();
        assert_eq!(ok, ok_clone);
        assert!(format!("{ok:?}").contains("niko-buddy"));
        let ok_val = serde_json::to_value(&ok).expect("serialize config write result");
        assert_eq!(ok_val["serverName"], "niko-buddy");

        let status_dto = McpServerStatus {
            running: false,
            port: None,
            tool_count: 1,
            tools: vec!["app.status"],
            scope: session::SessionScope::Read,
            sessions: vec![],
            endpoint: "http://127.0.0.1:45871/mcp".into(),
        };
        let status_clone = status_dto.clone();
        assert!(format!("{status_clone:?}").contains("app.status"));
        assert!(serde_json::to_value(&status_clone).is_ok());

        let tok_clone = long.clone();
        assert_eq!(long, tok_clone);
        assert!(format!("{tok_clone:?}").contains("nb_s"));

        let slots = auth::ProfileTokenSlots {
            writer_sub: Some("nb_writer_token_12345".into()),
            reviewer: Some("nb_review_token_12345".into()),
            architect: None,
            full_legacy: Some("short".into()),
        };
        let agg = build_profile_token_statuses(&slots);
        assert!(agg.configured);
        assert_eq!(agg.profiles.as_ref().map(|m| m.len()), Some(4));

        // Configurable port validation & persistence roundtrip (missing / valid / corrupt / out-of-range)
        assert!(validate_configurable_port(0).is_err());
        assert!(validate_configurable_port(1023).is_err());
        assert_eq!(validate_configurable_port(1024).unwrap(), 1024);
        assert_eq!(validate_configurable_port(65535).unwrap(), 65535);
        assert_eq!(handle.configured_port(), DEFAULT_PORT);

        let port_dir = std::env::temp_dir().join(format!(
            "niko-buddy-mcp-port-test-{}",
            uuid::Uuid::new_v4().simple()
        ));
        assert_eq!(read_persisted_port(&port_dir), DEFAULT_PORT);
        assert_eq!(write_persisted_port(&port_dir, 46901).unwrap(), 46901);
        assert_eq!(
            handle.hydrate_configured_port_from_app_data_dir(&port_dir),
            46901
        );
        assert_eq!(handle.configured_port(), 46901);
        assert!(write_persisted_port(&port_dir, 80).is_err());
        std::fs::write(port_dir.join(MCP_SERVER_PORT_FILENAME), "not-json").unwrap();
        assert_eq!(read_persisted_port(&port_dir), DEFAULT_PORT);
        std::fs::write(
            port_dir.join(MCP_SERVER_PORT_FILENAME),
            r#"{"version":1,"port":80}"#,
        )
        .unwrap();
        assert_eq!(read_persisted_port(&port_dir), DEFAULT_PORT);
        let _ = std::fs::remove_file(port_dir.join(MCP_SERVER_PORT_FILENAME));
        std::fs::create_dir_all(port_dir.join(MCP_SERVER_PORT_FILENAME)).unwrap();
        assert_eq!(read_persisted_port_opt(&port_dir), None);
        let _ = std::fs::remove_dir_all(&port_dir);
    }

    #[tokio::test]
    async fn poisoned_mutex_recovery_and_panicking_writer_join_error() {
        let poisoned = std::sync::Arc::new(McpServerHandle::default());
        let cloned = std::sync::Arc::clone(&poisoned);
        let _ = std::thread::spawn(move || {
            let _guard = cloned.inner.lock().unwrap();
            panic!("intentional handle mutex poison");
        })
        .join();

        assert_eq!(poisoned.port(), None);
        assert_eq!(poisoned.scope(), None);
        assert!(poisoned.current_tokens().is_none());
        assert!(poisoned.embedded_channel_secret().is_none());
        assert!(!poisoned.rotate_tokens_in_place(
            auth::ProfileTokens {
                writer_sub: "w".into(),
                reviewer: "r".into(),
                architect: "a".into(),
                full_legacy: "f".into(),
            },
            60,
        ));
        assert!(poisoned.running_binding_fingerprint().await.is_none());
        assert!(poisoned
            .running_connection_info_with_binding_for_profile(session::ToolProfile::WriterSub)
            .await
            .is_none());
        assert!(poisoned.running_connection_info_with_scope().is_none());
        assert!(poisoned.sessions().is_empty());
        assert!(poisoned.with_state(|_| 1u8).is_none());
        assert!(!poisoned.rotate_clipper_token_in_place("clip".into(), 60));
        assert!(!poisoned.sync_clipper_allowed_extensions(Vec::new()));
        poisoned.replace(None);

        let join_err = write_antigravity_config_with_handle(
            &poisoned,
            Some("writer-sub".into()),
            Box::new(|_, _| panic!("intentional writer panic")),
        )
        .await
        .expect_err("panicking blocking writer must surface join error");
        assert!(join_err.contains("join error"), "got: {join_err}");

        // Poison a handle holding Some(RunningServer) so Err(poisoned) maps over Some(s).
        let live_server = crate::mcp_server::start_headless_for_test(
            auth::ProfileTokens {
                writer_sub: "poison-live-writer-0001".into(),
                reviewer: "poison-live-reviewer-0002".into(),
                architect: "poison-live-architect-0003".into(),
                full_legacy: "poison-live-full-0004".into(),
            },
            session::SessionScope::Read,
        )
        .await
        .expect("start headless server for poisoned-some test");
        let live_port = live_server.port;
        let poisoned_live = std::sync::Arc::new(McpServerHandle::default());
        poisoned_live.replace(Some(live_server));
        let cloned_live = std::sync::Arc::clone(&poisoned_live);
        let _ = std::thread::spawn(move || {
            let _guard = cloned_live.inner.lock().unwrap();
            panic!("intentional poisoned-some handle mutex poison");
        })
        .join();
        assert_eq!(poisoned_live.port(), Some(live_port));
        assert!(poisoned_live.sessions().is_empty());
        assert!(poisoned_live.with_state(|s| s.port).is_some());
        poisoned_live.stop();
    }

    #[tokio::test]
    async fn running_handle_accessors_rotate_and_replace_cover_all_running_closures() {
        let tokens1 = auth::ProfileTokens {
            writer_sub: "run-handle-writer-token-0001".to_string(),
            reviewer: "run-handle-reviewer-token-0002".to_string(),
            architect: "run-handle-architect-token-0003".to_string(),
            full_legacy: "run-handle-full-legacy-token-0004".to_string(),
        };
        let tokens2 = auth::ProfileTokens {
            writer_sub: "run-handle-writer-token-rot1".to_string(),
            reviewer: "run-handle-reviewer-token-rot2".to_string(),
            architect: "run-handle-architect-token-rot3".to_string(),
            full_legacy: "run-handle-full-legacy-token-rot4".to_string(),
        };
        let server1 = crate::mcp_server::start_headless_for_test(
            tokens1.clone(),
            session::SessionScope::Project,
        )
        .await
        .expect("start headless server 1");
        let port1 = server1.port;

        let handle = McpServerHandle::default();
        assert!(!handle.set_scope_in_place(session::SessionScope::Auto));
        handle.replace(Some(server1));

        assert_eq!(handle.port(), Some(port1));
        assert_eq!(handle.scope(), Some(session::SessionScope::Project));
        // 原地热切换权限域（覆盖 live_tokens=None 与 Some 两分支），且后续 token 轮换保留该覆写
        let sid_live = handle
            .with_state(|s| s.sessions.create(session::SessionScope::Project))
            .expect("seed session");
        assert!(handle.set_scope_in_place(session::SessionScope::Auto));
        assert_eq!(handle.scope(), Some(session::SessionScope::Auto));
        assert_eq!(
            handle.with_state(|s| s.sessions.effective_scope(&sid_live)),
            Some(Some(session::SessionScope::Auto))
        );
        assert!(handle.set_scope_in_place(session::SessionScope::Full));
        assert_eq!(handle.scope(), Some(session::SessionScope::Full));
        assert!(handle.rotate_tokens_in_place(tokens1.clone(), 0));
        assert_eq!(handle.scope(), Some(session::SessionScope::Full));
        assert!(handle.set_scope_in_place(session::SessionScope::Project));
        assert_eq!(handle.scope(), Some(session::SessionScope::Project));
        handle.with_state(|s| s.sessions.clear());
        assert_eq!(
            handle
                .current_tokens()
                .as_ref()
                .map(|t| t.writer_sub.as_str()),
            Some("run-handle-writer-token-0001")
        );
        assert!(handle.embedded_channel_secret().is_some());
        assert!(handle.running_binding_fingerprint().await.is_some());
        let (p_b, tok_b, _bind) = handle
            .running_connection_info_with_binding()
            .await
            .expect("running binding");
        assert_eq!(p_b, port1);
        assert_eq!(tok_b, "run-handle-writer-token-0001");
        let (p_s, tok_s, sc_s) = handle
            .running_connection_info_with_scope()
            .expect("running scope info");
        assert_eq!(p_s, port1);
        assert_eq!(tok_s, "run-handle-writer-token-0001");
        assert_eq!(sc_s, session::SessionScope::Project);
        let (p_i, tok_i) = handle.running_connection_info().expect("running conn info");
        assert_eq!(p_i, port1);
        assert_eq!(tok_i, "run-handle-writer-token-0001");
        assert!(handle.sessions().is_empty());
        assert_eq!(
            handle.with_state(|s| s.granted_scope),
            Some(session::SessionScope::Project)
        );

        assert!(handle.rotate_tokens_in_place(tokens2.clone(), 60));
        assert!(handle.rotate_clipper_token_in_place("clip-tok-1".into(), 60));
        assert!(handle.sync_clipper_allowed_extensions(vec![
            "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa".to_string(),
        ]));
        assert_eq!(
            handle.with_state(|s| s.is_clipper_extension_origin_allowed(
                "chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
            )),
            Some(true)
        );
        let agg = build_profile_tokens_status(&tokens2);
        assert!(agg.configured);
        assert_eq!(
            handle
                .current_tokens()
                .as_ref()
                .map(|t| t.writer_sub.as_str()),
            Some("run-handle-writer-token-rot1")
        );

        let server2 = crate::mcp_server::start_headless_for_test(
            tokens2.clone(),
            session::SessionScope::Read,
        )
        .await
        .expect("start headless server 2");
        let port2 = server2.port;
        handle.swap_with_deferred_stop(server2, std::time::Duration::ZERO);
        assert_eq!(handle.port(), Some(port2));
        assert_eq!(handle.scope(), Some(session::SessionScope::Read));

        let server3 =
            crate::mcp_server::start_headless_for_test(tokens2, session::SessionScope::Read)
                .await
                .expect("start headless server 3");
        let port3 = server3.port;
        handle.swap_with_deferred_stop(server3, std::time::Duration::from_millis(5));
        assert_eq!(handle.port(), Some(port3));
        tokio::time::sleep(std::time::Duration::from_millis(25)).await;
        handle.stop();
        assert_eq!(handle.port(), None);
    }
}

#[cfg(test)]
#[path = "handle_w3b_tests.rs"]
mod w3b_tests;
