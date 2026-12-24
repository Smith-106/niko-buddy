// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

//! MCP Server 托管句柄、运行态与脱敏 Token 状态——自 `mcp_server/mod.rs` 剥离（M9 收敛拆分）。

use std::collections::BTreeMap;

use super::{auth, session, writes, LocalMcpBinding, RunningServer, ServerState, DEFAULT_PORT};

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
}

impl McpServerHandle {
    /// 当前监听端口（未运行为 `None`）。
    pub fn port(&self) -> Option<u16> {
        let guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        guard.as_ref().map(|s| s.port)
    }

    /// 当前授予的权限域（未运行为 `None`）。
    pub fn scope(&self) -> Option<session::SessionScope> {
        let guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        guard.as_ref().map(|s| s.state.granted_scope)
    }

    /// 读取当前运行实例的 4 档 Token 副本（仅 crate 内测试使用，绝不暴露给 WebView）。
    #[cfg(test)]
    pub(super) fn current_tokens(&self) -> Option<auth::ProfileTokens> {
        let guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        guard.as_ref().map(|s| s.state.current_tokens())
    }

    /// 读取同进程嵌入式 ACP 专属 256-bit 随机通道密钥（绝不暴露给 WebView 或落盘）。
    pub(crate) fn embedded_channel_secret(&self) -> Option<String> {
        let guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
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
        let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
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
        let guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        let Some(server) = guard.as_ref() else {
            return false;
        };
        server
            .state
            .rotate_clipper_token_in_place(new_token, grace_secs);
        true
    }

    /// 同步运行中服务端的 Web Clipper 浏览器扩展 ID 白名单。
    pub(super) fn sync_clipper_allowed_extensions(&self, ids: Vec<String>) -> bool {
        let guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        let Some(server) = guard.as_ref() else {
            return false;
        };
        server.state.sync_clipper_allowed_extensions(ids);
        true
    }

    /// 返回当前运行实例的脱敏绑定指纹（端口、scope、token SHA-256 摘要、单调代数）。
    /// 绝不暴露明文 Bearer token。
    pub async fn running_binding_fingerprint(&self) -> Option<LocalMcpBinding> {
        let guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        guard.as_ref().map(RunningServer::binding)
    }

    /// 供同进程官方 ACP 会话按角色档位读取当前运行中的本地回环端口、
    /// 对应 `ToolProfile` 的 Bearer token 与共享脱敏绑定指纹。
    /// 仅限 Rust crate 内部使用（`pub(crate)`），绝不向 webview 或日志泄露明文 token。
    pub(crate) async fn running_connection_info_with_binding_for_profile(
        &self,
        profile: session::ToolProfile,
    ) -> Option<(u16, String, LocalMcpBinding)> {
        let guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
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
        let guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        guard.as_ref().map(|server| {
            (
                server.port,
                server
                    .state
                    .current_tokens()
                    .token_for(session::ToolProfile::WriterSub)
                    .to_string(),
                server.state.granted_scope,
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
        match self.inner.lock() {
            Ok(g) => g.as_ref().map(|s| s.sessions()).unwrap_or_default(),
            Err(poisoned) => poisoned
                .into_inner()
                .as_ref()
                .map(|s| s.sessions())
                .unwrap_or_default(),
        }
    }

    /// 在运行中服务端的状态上执行一段闭包；未运行返回 `None`。
    ///
    /// 给 `mcp_session_grant_full` / `revoke_full` 用：它们要改的是会话表本体，
    /// 而不是快照。
    pub(super) fn with_state<R>(&self, f: impl FnOnce(&ServerState) -> R) -> Option<R> {
        let guard = match self.inner.lock() {
            Ok(g) => g,
            Err(poisoned) => poisoned.into_inner(),
        };
        guard.as_ref().map(|running| f(&running.state))
    }

    pub(super) fn replace(&self, next: Option<RunningServer>) {
        let mut guard = match self.inner.lock() {
            Ok(g) => g,
            Err(poisoned) => poisoned.into_inner(),
        };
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
            .ok_or_else(|| format!("Unknown MCP tool profile: {raw}"))?,
    };
    let _lifecycle = handle.lifecycle.lock().await;
    let port = handle.port().unwrap_or(DEFAULT_PORT);
    tauri::async_runtime::spawn_blocking(move || writer(port, parsed_profile))
        .await
        .map_err(|e| format!("mcp_server_write_antigravity_config blocking task join error: {e}"))?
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
        handle.replace(Some(server1));

        assert_eq!(handle.port(), Some(port1));
        assert_eq!(handle.scope(), Some(session::SessionScope::Project));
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

        let server2 =
            crate::mcp_server::start_headless_for_test(tokens2, session::SessionScope::Read)
                .await
                .expect("start headless server 2");
        let port2 = server2.port;
        handle.replace(Some(server2));
        assert_eq!(handle.port(), Some(port2));
        assert_eq!(handle.scope(), Some(session::SessionScope::Read));
        handle.stop();
        assert_eq!(handle.port(), None);
    }
}

#[cfg(test)]
#[path = "handle_w3b_tests.rs"]
mod w3b_tests;
