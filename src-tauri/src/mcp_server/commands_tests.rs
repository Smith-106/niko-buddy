// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

//! `mcp_server` 命令层、状态桥、`mod.rs` 分发/错误路径与 `tools/shared.rs` 覆盖率测试。

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use axum::body::Bytes;
use axum::extract::{RawQuery, State};
use axum::http::{HeaderMap, StatusCode};
use serde_json::{json, Value};
use tauri::{Listener, Manager};

use super::state_bridge::{
    request, request_with_emitter, BridgeEmitter, BridgeOutcome, StateBridgeState, StateQuery,
    PROJECT_DRIFT_ERROR_PREFIX, REQUEST_EVENT,
};
use super::*;
use crate::credential_vault::{vault_put_secret, VaultBackend};
use crate::err_ctx::lock_recover;
use crate::tauri_test_harness::{build_mock_app, global_test_serial, invoke_ipc_json};

// ── 共享测试夹具（Vault 内存桩 / 临时 HOME / Server 自动停机） ───────────────

#[derive(Default)]
struct InMemoryVault {
    entries: Mutex<HashMap<String, String>>,
}

impl InMemoryVault {
    fn clear(&self) {
        lock_recover(&self.entries).clear();
    }
}

impl VaultBackend for InMemoryVault {
    fn set(&self, _service: &str, account: &str, secret: &str) -> Result<(), String> {
        lock_recover(&self.entries).insert(account.to_string(), secret.to_string());
        Ok(())
    }

    fn get(&self, _service: &str, account: &str) -> Result<Option<String>, String> {
        Ok(lock_recover(&self.entries).get(account).cloned())
    }

    fn delete(&self, _service: &str, account: &str) -> Result<bool, String> {
        Ok(lock_recover(&self.entries).remove(account).is_some())
    }
}

struct VaultStubGuard {
    vault: Arc<InMemoryVault>,
}

impl VaultStubGuard {
    fn install() -> Self {
        let vault = Arc::new(InMemoryVault::default());
        crate::credential_vault::__set_test_backend(Some(
            Arc::clone(&vault) as Arc<dyn VaultBackend>
        ));
        Self { vault }
    }
}

impl Drop for VaultStubGuard {
    fn drop(&mut self) {
        crate::credential_vault::__set_test_backend(None);
    }
}

struct EnvHomeGuard {
    prev_home: Option<std::ffi::OsString>,
    prev_userprofile: Option<std::ffi::OsString>,
    temp_dir: Option<PathBuf>,
}

impl EnvHomeGuard {
    fn with_temp_home(label: &str) -> Self {
        let prev_home = std::env::var_os("HOME");
        let prev_userprofile = std::env::var_os("USERPROFILE");
        let dir = unique_temp_dir(label);
        std::fs::create_dir_all(&dir).expect("create temp home");
        std::env::set_var("HOME", &dir);
        std::env::set_var("USERPROFILE", &dir);
        Self {
            prev_home,
            prev_userprofile,
            temp_dir: Some(dir),
        }
    }

    fn path(&self) -> &std::path::Path {
        self.temp_dir.as_deref().expect("temp home path")
    }

    fn unset_home(&self) {
        std::env::remove_var("HOME");
        std::env::remove_var("USERPROFILE");
    }

    fn restore_temp_home(&self) {
        if let Some(dir) = &self.temp_dir {
            std::env::set_var("HOME", dir);
            std::env::set_var("USERPROFILE", dir);
        }
    }
}

impl Drop for EnvHomeGuard {
    fn drop(&mut self) {
        match self.prev_home.take() {
            Some(v) => std::env::set_var("HOME", v),
            None => std::env::remove_var("HOME"),
        }
        match self.prev_userprofile.take() {
            Some(v) => std::env::set_var("USERPROFILE", v),
            None => std::env::remove_var("USERPROFILE"),
        }
        if let Some(dir) = self.temp_dir.take() {
            let _ = std::fs::remove_dir_all(dir);
        }
    }
}

struct ServerStopGuard {
    app: tauri::AppHandle<tauri::test::MockRuntime>,
}

impl Drop for ServerStopGuard {
    fn drop(&mut self) {
        self.app.state::<McpServerHandle>().stop();
    }
}

fn unique_temp_dir(label: &str) -> PathBuf {
    std::env::temp_dir().join(format!(
        "qmai-mcp-cmd-tests-{label}-{}",
        uuid::Uuid::new_v4().simple()
    ))
}

/// 分配本机空闲临时回环端口，避免单测硬绑定默认 45871 与宿主机运行中的桌面端冲突。
fn pick_ephemeral_test_port() -> u16 {
    let listener = std::net::TcpListener::bind(("127.0.0.1", 0)).expect("bind ephemeral test port");
    listener
        .local_addr()
        .expect("ephemeral test port local_addr")
        .port()
}

fn test_tokens(prefix: &str) -> auth::ProfileTokens {
    auth::ProfileTokens {
        writer_sub: format!("{prefix}-writer-sub-token-0001"),
        reviewer: format!("{prefix}-reviewer-token-0002"),
        architect: format!("{prefix}-architect-token-0003"),
        full_legacy: format!("{prefix}-full-legacy-token-0004"),
    }
}

fn make_server_state(
    tokens: auth::ProfileTokens,
    scope: session::SessionScope,
) -> Arc<ServerState> {
    Arc::new(ServerState {
        tokens,
        port: 0,
        registry: Arc::new(tools::build_registry()),
        ctx: Arc::new(ToolContext::for_test()),
        sessions: Arc::new(session::SessionRegistry::new()),
        trusted_workspaces: Arc::new(trusted_workspaces::TrustedWorkspacesStore::in_memory()),
        granted_scope: scope,
        previous_tokens: None,
        live_tokens: std::sync::RwLock::new(None),
        embedded_channel_secret: String::new(),
        revoked: std::sync::atomic::AtomicBool::new(false),
        rate_limiter: RateLimiter::default_policy(),
    })
}

fn rpc_req(method: &str, params: Option<Value>) -> JsonRpcRequest {
    JsonRpcRequest {
        jsonrpc: "2.0".to_string(),
        id: Some(json!(1)),
        method: method.to_string(),
        params,
    }
}

fn build_mcp_mock_app(
    bridge_timeout: Duration,
) -> (
    tauri::App<tauri::test::MockRuntime>,
    tauri::WebviewWindow<tauri::test::MockRuntime>,
) {
    let trusted = Arc::new(
        trusted_workspaces::TrustedWorkspacesStore::in_memory_with_protected_dirs(Vec::new()),
    );
    build_mock_app(|builder| {
        builder
            .manage(McpServerHandle::default())
            .manage(StateBridgeState::with_timeout(bridge_timeout))
            .manage(trusted)
            .invoke_handler(tauri::generate_handler![
                mcp_server_start,
                mcp_server_stop,
                mcp_server_status,
                mcp_server_set_port,
                mcp_server_token_status,
                mcp_server_copy_token,
                mcp_server_write_antigravity_config,
                mcp_session_grant_full,
                mcp_session_revoke_full,
                mcp_session_grant_auto,
                mcp_session_revoke_auto,
                mcp_server_rotate_token,
                trusted_workspace_roots_get,
                trusted_workspace_roots_add,
                trusted_workspace_roots_remove,
                trusted_workspace_is_trusted,
                mcp_clipper_token_status,
                mcp_clipper_rotate_token,
                mcp_clipper_get_pairing_token,
                mcp_clipper_allowed_extensions_get,
                mcp_clipper_allowed_extensions_add,
                mcp_clipper_allowed_extensions_remove,
                state_bridge::mcp_state_respond,
            ])
    })
}

fn make_emitting_ctx(
    bridge: StateBridgeState,
    scope: session::SessionScope,
    sessions: Option<Arc<session::SessionRegistry>>,
    session_id: Option<String>,
    responder: impl Fn(Value) -> Result<BridgeOutcome, String> + Send + Sync + 'static,
) -> ToolContext {
    let bridge_clone = bridge.clone();
    let emit_event: BridgeEmitter = Arc::new(move |_event, payload| {
        let id = payload["id"]
            .as_str()
            .expect("bridge payload id")
            .to_string();
        match responder(payload) {
            Ok(outcome) => {
                assert!(
                    bridge_clone.resolve(&id, outcome),
                    "pending bridge entry must exist for {id}"
                );
                Ok(())
            }
            Err(err) => Err(err),
        }
    });
    ToolContext {
        app: None,
        bridge,
        port: 0,
        caller_scope: scope,
        caller_profile: session::ToolProfile::FullLegacy,
        caller_tool_naming: session::ToolNamingStyle::Dot,
        session_id,
        sessions,
        trusted_workspaces: None,
        emit_event: Some(emit_event),
        canon_state: None,
        registry: None,
        mcp_control: None,
    }
}

// ── 1. 全部 MCP 生命周期 / 会话授权 / Token / Config IPC 命令 ──────────────

#[test]
fn mcp_server_commands_lifecycle_scope_and_sessions_via_mock_ipc() {
    let _gate = global_test_serial();
    let _vault_serial = crate::credential_vault::vault_test_serial();
    let _vault = VaultStubGuard::install();
    let home = EnvHomeGuard::with_temp_home("lifecycle");
    let (app, win) = build_mcp_mock_app(Duration::from_secs(2));
    let _stop = ServerStopGuard {
        app: app.handle().clone(),
    };

    // 停机态 status
    let status = invoke_ipc_json(&win, "mcp_server_status", json!({})).expect("status stopped");
    assert_eq!(status["running"], false);
    assert!(status["port"].is_null());
    assert_eq!(status["scope"], "read");
    assert_eq!(
        status["endpoint"],
        format!("http://127.0.0.1:{DEFAULT_PORT}/mcp")
    );

    // 停机态逐会话授权/吊销全部报错
    for cmd in [
        "mcp_session_grant_full",
        "mcp_session_revoke_full",
        "mcp_session_grant_auto",
        "mcp_session_revoke_auto",
    ] {
        let err = invoke_ipc_json(&win, cmd, json!({ "sessionId": "sid-missing" }))
            .expect_err("must reject when stopped");
        assert!(
            err.as_str().unwrap_or_default().contains("服务未运行"),
            "{cmd}: {err}"
        );
    }

    // 启动非法 scope 仍被拒绝
    let bad = invoke_ipc_json(&win, "mcp_server_start", json!({ "scope": "bogus" }))
        .expect_err("unknown scope");
    assert!(bad.as_str().unwrap_or_default().contains("未知 scope"));

    // 缺省启动 = read；同 scope 幂等返回；换 scope（含 settings / auto / full）原地热切换不踢掉在线会话
    let test_port = pick_ephemeral_test_port();
    app.state::<McpServerHandle>()
        .set_configured_port_memory(test_port);
    let port1 = invoke_ipc_json(&win, "mcp_server_start", json!({}))
        .expect("start default read")
        .as_u64()
        .expect("port u64");
    assert_eq!(port1, u64::from(test_port));
    let port2 = invoke_ipc_json(&win, "mcp_server_start", json!({ "scope": "read" }))
        .expect("idempotent start read")
        .as_u64()
        .expect("port u64");
    assert_eq!(port2, port1);

    let live_sid = app
        .state::<McpServerHandle>()
        .with_state(|s| s.sessions.create(session::SessionScope::Read))
        .expect("seed live session");

    for next_scope in ["auto", "full", "settings"] {
        let port_next = invoke_ipc_json(&win, "mcp_server_start", json!({ "scope": next_scope }))
            .expect("in-place scope update")
            .as_u64()
            .expect("port u64");
        assert_eq!(port_next, u64::from(test_port));
        let st = invoke_ipc_json(&win, "mcp_server_status", json!({})).expect("status running");
        assert_eq!(st["scope"], next_scope);
        let kept_sessions = st["sessions"].as_array().expect("sessions array");
        assert!(
            kept_sessions
                .iter()
                .any(|item| item["id"] == live_sid && item["scope"] == next_scope),
            "switching to {next_scope} must keep active session and sync scope in-place"
        );
    }

    let running = invoke_ipc_json(&win, "mcp_server_status", json!({})).expect("status running");
    assert_eq!(running["running"], true);
    assert_eq!(running["port"], test_port);
    assert_eq!(running["scope"], "settings");

    // 未知会话授权/吊销报错
    for cmd in [
        "mcp_session_grant_full",
        "mcp_session_revoke_full",
        "mcp_session_grant_auto",
        "mcp_session_revoke_auto",
    ] {
        let err = invoke_ipc_json(&win, cmd, json!({ "sessionId": "ghost-session" }))
            .expect_err("unknown session must fail");
        assert!(
            err.as_str().unwrap_or_default().contains("没有这个会话"),
            "{cmd}: {err}"
        );
    }

    // 真实会话授权/吊销（full 与 auto）
    let sid = app
        .state::<McpServerHandle>()
        .with_state(|s| s.sessions.create(session::SessionScope::Read))
        .expect("running state");
    for cmd in [
        "mcp_session_grant_full",
        "mcp_session_revoke_full",
        "mcp_session_grant_auto",
        "mcp_session_revoke_auto",
    ] {
        invoke_ipc_json(&win, cmd, json!({ "sessionId": sid })).expect(cmd);
    }

    // token_status 仅返回脱敏摘要
    let tok_status =
        invoke_ipc_json(&win, "mcp_server_token_status", json!({})).expect("token status");
    assert_eq!(tok_status["configured"], true);
    assert!(tok_status["profiles"].is_object());

    // write_antigravity_config：默认单档 / 指定档 / 双档
    let single = invoke_ipc_json(&win, "mcp_server_write_antigravity_config", json!({}))
        .expect("write single default");
    assert_eq!(single["profile"], "writer-sub");
    let reviewer = invoke_ipc_json(
        &win,
        "mcp_server_write_antigravity_config",
        json!({ "profile": "reviewer" }),
    )
    .expect("write reviewer");
    assert_eq!(reviewer["profile"], "reviewer");
    let dual = invoke_ipc_json(
        &win,
        "mcp_server_write_antigravity_config",
        json!({ "dualProfile": true }),
    )
    .expect("write dual profile");
    assert!(dual["configPath"]
        .as_str()
        .unwrap_or_default()
        .contains("mcp_config.json"));
    assert!(home
        .path()
        .join(".gemini")
        .join("config")
        .join("mcp_config.json")
        .exists());

    // rotate_token 运行中重启并同步配置
    let rotated =
        invoke_ipc_json(&win, "mcp_server_rotate_token", json!({})).expect("rotate running");
    assert_eq!(rotated["configured"], true);
    assert_eq!(rotated["ideConfigSynced"], true);
    assert!(rotated.get("ideSyncWarning").is_none());

    // HOME 缺失时：write_antigravity_config 报错；rotate_token 返回告警但不吞错
    home.unset_home();
    let cfg_err = invoke_ipc_json(&win, "mcp_server_write_antigravity_config", json!({}))
        .expect_err("missing home must fail");
    assert!(cfg_err
        .as_str()
        .unwrap_or_default()
        .contains("Unable to resolve user home directory"));
    let rotated_warn =
        invoke_ipc_json(&win, "mcp_server_rotate_token", json!({})).expect("rotate with warn");
    assert_eq!(rotated_warn["ideConfigSynced"], false);
    assert!(rotated_warn["ideSyncWarning"].is_string());
    home.restore_temp_home();

    // 停机 + 停机态轮换 + 幂等停机
    invoke_ipc_json(&win, "mcp_server_stop", json!({})).expect("stop");
    let after_stop =
        invoke_ipc_json(&win, "mcp_server_status", json!({})).expect("status after stop");
    assert_eq!(after_stop["running"], false);
    let rotated_stopped =
        invoke_ipc_json(&win, "mcp_server_rotate_token", json!({})).expect("rotate stopped");
    assert_eq!(rotated_stopped["configured"], true);
    invoke_ipc_json(&win, "mcp_server_stop", json!({})).expect("stop idempotent");
}

#[test]
fn mcp_server_start_legacy_migration_sync_branches_via_mock_ipc() {
    let _gate = global_test_serial();
    let _vault_serial = crate::credential_vault::vault_test_serial();
    let vault_guard = VaultStubGuard::install();
    let home = EnvHomeGuard::with_temp_home("legacy-migrate");
    let (app, win) = build_mcp_mock_app(Duration::from_secs(2));
    let _stop = ServerStopGuard {
        app: app.handle().clone(),
    };
    let test_port = pick_ephemeral_test_port();
    app.state::<McpServerHandle>()
        .set_configured_port_memory(test_port);

    // Branch A: Ok(false) — 无既有 mcp_config.json
    vault_put_secret(
        auth::LEGACY_TOKEN_VAULT_KEY.to_string(),
        "legacy-token-branch-a".to_string(),
    )
    .expect("seed legacy a");
    let p_a = invoke_ipc_json(&win, "mcp_server_start", json!({ "scope": "read" }))
        .expect("migrate branch a");
    assert_eq!(p_a, test_port);
    invoke_ipc_json(&win, "mcp_server_stop", json!({})).expect("stop a");

    // Branch B: Ok(true) — 既有 niko-buddy 配置需要同步
    vault_guard.vault.clear();
    vault_put_secret(
        auth::LEGACY_TOKEN_VAULT_KEY.to_string(),
        "legacy-token-branch-b".to_string(),
    )
    .expect("seed legacy b");
    let cfg_path = home
        .path()
        .join(".gemini")
        .join("config")
        .join("mcp_config.json");
    std::fs::create_dir_all(cfg_path.parent().expect("cfg parent")).expect("mkdir .gemini/config");
    std::fs::write(
        &cfg_path,
        serde_json::to_string_pretty(&json!({
            "mcpServers": {
                "niko-buddy": {
                    "serverUrl": format!("http://127.0.0.1:{test_port}/mcp?profile=reviewer"),
                    "headers": { "Authorization": "Bearer legacy-token-branch-b" }
                }
            }
        }))
        .expect("json"),
    )
    .expect("write cfg");
    let p_b = invoke_ipc_json(&win, "mcp_server_start", json!({ "scope": "project" }))
        .expect("migrate branch b");
    assert_eq!(p_b, test_port);
    invoke_ipc_json(&win, "mcp_server_stop", json!({})).expect("stop b");

    // Branch C: Err — 迁移成功但无法解析 HOME 导致同步告警
    vault_guard.vault.clear();
    vault_put_secret(
        auth::LEGACY_TOKEN_VAULT_KEY.to_string(),
        "legacy-token-branch-c".to_string(),
    )
    .expect("seed legacy c");
    home.unset_home();
    let p_c = invoke_ipc_json(&win, "mcp_server_start", json!({ "scope": "read" }))
        .expect("migrate branch c still starts");
    assert_eq!(p_c, test_port);
    home.restore_temp_home();
    invoke_ipc_json(&win, "mcp_server_stop", json!({})).expect("stop c");
}

// ── 2. 受信任工作区 IPC 命令 ────────────────────────────────────────────────

#[test]
fn trusted_workspace_commands_roundtrip_via_mock_ipc() {
    let _gate = global_test_serial();
    let base = unique_temp_dir("trusted-roots");
    let root = base.join("ws_root");
    let child = root.join("novel_a");
    let other = base.join("other_dir");
    std::fs::create_dir_all(&child).expect("mkdir child");
    std::fs::create_dir_all(&other).expect("mkdir other");

    let (_app, win) = build_mcp_mock_app(Duration::from_secs(2));

    let empty = invoke_ipc_json(&win, "trusted_workspace_roots_get", json!({})).expect("get empty");
    assert_eq!(empty, json!([]));

    let bad = invoke_ipc_json(
        &win,
        "trusted_workspace_roots_add",
        json!({ "path": "../bad" }),
    )
    .expect_err("relative path rejected");
    assert!(bad.is_string());

    let added = invoke_ipc_json(
        &win,
        "trusted_workspace_roots_add",
        json!({ "path": root.to_str().expect("utf8 root") }),
    )
    .expect("add root");
    assert_eq!(added.as_array().expect("roots array").len(), 1);

    assert_eq!(
        invoke_ipc_json(
            &win,
            "trusted_workspace_is_trusted",
            json!({ "path": root.to_str().expect("utf8 root") }),
        )
        .expect("root trusted"),
        json!(true)
    );
    assert_eq!(
        invoke_ipc_json(
            &win,
            "trusted_workspace_is_trusted",
            json!({ "path": child.to_str().expect("utf8 child") }),
        )
        .expect("child trusted"),
        json!(true)
    );
    assert_eq!(
        invoke_ipc_json(
            &win,
            "trusted_workspace_is_trusted",
            json!({ "path": other.to_str().expect("utf8 other") }),
        )
        .expect("other untrusted"),
        json!(false)
    );
    assert_eq!(
        invoke_ipc_json(
            &win,
            "trusted_workspace_is_trusted",
            json!({ "path": "   " })
        )
        .expect("blank untrusted"),
        json!(false)
    );

    let removed = invoke_ipc_json(
        &win,
        "trusted_workspace_roots_remove",
        json!({ "path": root.to_str().expect("utf8 root") }),
    )
    .expect("remove root");
    assert_eq!(removed, json!([]));

    let _ = std::fs::remove_dir_all(&base);
}

// ── 3. state_bridge::mcp_state_respond / request<MockRuntime> / 辅助方法 ────

#[test]
fn state_bridge_ipc_respond_request_and_helpers() {
    let _gate = global_test_serial();
    let (app, win) = build_mcp_mock_app(Duration::from_secs(2));

    // 未知 id 返回 false
    let unknown = invoke_ipc_json(
        &win,
        "mcp_state_respond",
        json!({ "id": "never-existed", "ok": true, "value": null, "error": null }),
    )
    .expect("respond unknown");
    assert_eq!(unknown, json!(false));

    // 注册监听器模拟前端按 id 回传，验证泛型 state_bridge::request<MockRuntime>
    let bridge = app.state::<StateBridgeState>().inner().clone();
    let bridge_listener = bridge.clone();
    let _handler = app.listen(REQUEST_EVENT, move |event| {
        let payload: Value = serde_json::from_str(event.payload()).expect("event json");
        let id = payload["id"].as_str().expect("id").to_string();
        assert!(bridge_listener.resolve(
            &id,
            BridgeOutcome {
                ok: true,
                value: Some(json!({ "echo": payload["op"], "path": payload["path"] })),
                error: None,
            },
        ));
    });

    let query = StateQuery::with_path("chapter-read", "001.md")
        .with_window(Some(10), Some(20))
        .with_value(json!({ "v": 1 }));
    let ok_val = tauri::async_runtime::block_on(request(app.handle(), &bridge, query))
        .expect("request via MockRuntime");
    assert_eq!(ok_val["echo"], "chapter-read");
    assert_eq!(ok_val["path"], "001.md");

    // 端到端通过 mcp_state_respond IPC 回传 ok=false 且 error=None（默认错误文案）
    let bridge_for_wait = bridge.clone();
    let captured_id = Arc::new(Mutex::new(String::new()));
    let captured_clone = Arc::clone(&captured_id);
    let wait_handle = std::thread::spawn(move || {
        tauri::async_runtime::block_on(request_with_emitter(
            Arc::new(move |_ev, payload| {
                *lock_recover(&captured_clone) =
                    payload["id"].as_str().unwrap_or_default().to_string();
                Ok(())
            }),
            &bridge_for_wait,
            StateQuery::new("project"),
        ))
    });

    let mut pending_id = String::new();
    for _ in 0..100 {
        let candidate = lock_recover(&captured_id).clone();
        if !candidate.is_empty() {
            pending_id = candidate;
            break;
        }
        std::thread::sleep(Duration::from_millis(5));
    }
    assert!(!pending_id.is_empty(), "emitter should capture request id");

    let resolved = invoke_ipc_json(
        &win,
        "mcp_state_respond",
        json!({ "id": pending_id, "ok": false, "value": null, "error": null }),
    )
    .expect("respond err outcome");
    assert_eq!(resolved, json!(true));

    let err_msg = wait_handle
        .join()
        .expect("join waiter")
        .expect_err("ok=false must surface Err");
    assert_eq!(err_msg, "前端返回失败但未给出原因");

    // request_with_emitter 遇到发射失败应立即 fail-fast
    let emit_err = tauri::async_runtime::block_on(request_with_emitter(
        Arc::new(|_ev, _payload| Err("emit boom".to_string())),
        &bridge,
        StateQuery::new("get"),
    ))
    .expect_err("emitter error");
    assert!(emit_err.contains("emit boom"));
}

// ── 4. mcp_server/mod.rs 分发 / HTTP 异常分支 / binding 脱敏 / bind 重试 ────

#[tokio::test]
async fn mcp_server_mod_dispatch_http_errors_binding_and_bind_retry() {
    let tokens = test_tokens("mod-test");
    let state = make_server_state(tokens.clone(), session::SessionScope::Read);

    // dispatch / dispatch_as / dispatch_as_with_profile / internal_error
    let ping = dispatch(&state, &rpc_req("ping", None))
        .await
        .expect("ping resp");
    assert!(ping.get("result").is_some());
    let init = dispatch_as(
        &state,
        &rpc_req(
            "initialize",
            Some(json!({ "protocolVersion": "2025-03-26" })),
        ),
        session::SessionScope::Read,
    )
    .await
    .expect("init resp");
    assert!(init.get("result").is_some());
    let missing_params = dispatch_as_with_profile(
        &state,
        &rpc_req("tools/call", None),
        session::SessionScope::Read,
        session::ToolProfile::WriterSub,
    )
    .await
    .expect("missing params resp");
    assert_eq!(missing_params["error"]["code"], protocol::INVALID_REQUEST);

    let hidden = dispatch_as_with_profile(
        &state,
        &rpc_req(
            "tools/call",
            Some(json!({ "name": "settings.set", "arguments": {} })),
        ),
        session::SessionScope::Full,
        session::ToolProfile::WriterSub,
    )
    .await
    .expect("hidden tool resp");
    let hidden_text = hidden["result"]["content"][0]["text"]
        .as_str()
        .expect("text");
    assert!(hidden_text.contains("TOOL_HIDDEN_BY_PROFILE"));

    let ie = internal_error("boom-err");
    assert_eq!(ie.code, protocol::INTERNAL_ERROR);
    assert_eq!(ie.message, "boom-err");

    // 直接驱动 handle_mcp 命中 > MAX_BODY_BYTES 413 分支
    let too_large = handle_mcp(
        State(Arc::clone(&state)),
        RawQuery(None),
        HeaderMap::new(),
        Bytes::from(vec![b'x'; MAX_BODY_BYTES + 1]),
    )
    .await;
    assert_eq!(too_large.status(), StatusCode::PAYLOAD_TOO_LARGE);

    // 真实回环 HTTP 测试：parse error / jsonrpc != 2.0 / DELETE session / binding 脱敏
    let server = serve(
        ServerState {
            tokens: tokens.clone(),
            port: 0,
            registry: Arc::new(tools::build_registry()),
            ctx: Arc::new(ToolContext::for_test()),
            sessions: Arc::new(session::SessionRegistry::new()),
            trusted_workspaces: Arc::new(trusted_workspaces::TrustedWorkspacesStore::in_memory()),
            granted_scope: session::SessionScope::Read,
            previous_tokens: None,
            live_tokens: std::sync::RwLock::new(None),
            embedded_channel_secret: String::new(),
            revoked: std::sync::atomic::AtomicBool::new(false),
            rate_limiter: RateLimiter::default_policy(),
        },
        0,
    )
    .await
    .expect("serve ephemeral");
    let binding = server.binding();
    let dbg = format!("{binding:?}");
    assert!(dbg.contains("<redacted>"));
    assert!(!dbg.contains(&binding.token_fingerprint));

    let url = format!("http://127.0.0.1:{}/mcp", server.port);
    let client = reqwest::Client::new();

    let parse_resp: Value = client
        .post(&url)
        .bearer_auth(&tokens.writer_sub)
        .body("{not-json")
        .send()
        .await
        .expect("parse error req")
        .json()
        .await
        .expect("parse error json");
    assert_eq!(parse_resp["error"]["code"], protocol::PARSE_ERROR);

    let bad_ver: Value = client
        .post(&url)
        .bearer_auth(&tokens.writer_sub)
        .json(&json!({ "jsonrpc": "1.0", "id": 9, "method": "ping" }))
        .send()
        .await
        .expect("bad jsonrpc req")
        .json()
        .await
        .expect("bad jsonrpc json");
    assert_eq!(bad_ver["error"]["code"], protocol::INVALID_REQUEST);

    let init_http = client
        .post(&url)
        .bearer_auth(&tokens.writer_sub)
        .json(&json!({ "jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {} }))
        .send()
        .await
        .expect("init http");
    let sid = init_http
        .headers()
        .get("mcp-session-id")
        .expect("mcp-session-id header")
        .to_str()
        .expect("utf8 sid")
        .to_string();

    let del_resp = client
        .delete(&url)
        .bearer_auth(&tokens.writer_sub)
        .header("mcp-session-id", &sid)
        .send()
        .await
        .expect("delete session");
    assert_eq!(del_resp.status(), StatusCode::NO_CONTENT);

    // DELETE without mcp-session-id still returns 204 (covers mod.rs L479 false branch).
    let del_no_sid = client
        .delete(&url)
        .bearer_auth(&tokens.writer_sub)
        .send()
        .await
        .expect("delete without sid");
    assert_eq!(del_no_sid.status(), StatusCode::NO_CONTENT);

    server.stop();

    // invalid tokens fail-closed
    let empty_tok = auth::ProfileTokens {
        writer_sub: String::new(),
        reviewer: "r".to_string(),
        architect: "a".to_string(),
        full_legacy: "f".to_string(),
    };
    let tok_err = serve(
        ServerState {
            tokens: empty_tok,
            port: 0,
            registry: Arc::new(tools::build_registry()),
            ctx: Arc::new(ToolContext::for_test()),
            sessions: Arc::new(session::SessionRegistry::new()),
            trusted_workspaces: Arc::new(trusted_workspaces::TrustedWorkspacesStore::in_memory()),
            granted_scope: session::SessionScope::Read,
            previous_tokens: None,
            live_tokens: std::sync::RwLock::new(None),
            embedded_channel_secret: String::new(),
            revoked: std::sync::atomic::AtomicBool::new(false),
            rate_limiter: RateLimiter::default_policy(),
        },
        0,
    )
    .await
    .err()
    .expect("empty token must fail");
    assert!(tok_err.contains("refusing to start"));

    // 占用端口触发 serve 重试并在上限后明确报错
    let occupied = tokio::net::TcpListener::bind(("127.0.0.1", 0))
        .await
        .expect("bind occupied");
    let busy_port = occupied.local_addr().expect("local addr").port();
    let bind_err = serve(
        ServerState {
            tokens,
            port: busy_port,
            registry: Arc::new(tools::build_registry()),
            ctx: Arc::new(ToolContext::for_test()),
            sessions: Arc::new(session::SessionRegistry::new()),
            trusted_workspaces: Arc::new(trusted_workspaces::TrustedWorkspacesStore::in_memory()),
            granted_scope: session::SessionScope::Read,
            previous_tokens: None,
            live_tokens: std::sync::RwLock::new(None),
            embedded_channel_secret: String::new(),
            revoked: std::sync::atomic::AtomicBool::new(false),
            rate_limiter: RateLimiter::default_policy(),
        },
        busy_port,
    )
    .await
    .err()
    .expect("busy port must fail after retries");
    assert!(bind_err.contains("failed after retries"), "{bind_err}");
    drop(occupied);
}

// ── 5. tools/shared.rs 覆盖率（经公共 ToolRegistry 与 ToolContext） ──────────

#[tokio::test]
async fn tools_shared_coverage_via_registry_and_context() {
    let registry = tools::build_registry();
    let empty_ctx = ToolContext::for_test();
    assert!(empty_ctx.ensure_app_ready().is_err());
    assert!(empty_ctx.clone_app().is_none());
    assert!(empty_ctx.session_id().is_none());
    assert!(empty_ctx.sessions().is_none());
    assert!(empty_ctx.trusted_workspaces().is_none());
    assert!(
        empty_ctx
            .for_caller(session::SessionScope::Project)
            .caller_scope
            == session::SessionScope::Project
    );
    assert!(empty_ctx
        .bridge_query(StateQuery::new("project"))
        .await
        .is_err());

    // bridge_query: session_id=Some, sessions=None + 非漂移错误
    let err_ctx = make_emitting_ctx(
        StateBridgeState::new(),
        session::SessionScope::Project,
        None,
        Some("orphan-sid".to_string()),
        |_payload| {
            Ok(BridgeOutcome {
                ok: false,
                value: None,
                error: Some("bridge boom".to_string()),
            })
        },
    );
    let bq_err = err_ctx
        .bridge_query(StateQuery::new("chapter-list"))
        .await
        .expect_err("non-drift error");
    assert!(bq_err.message.contains("bridge boom"));

    // bridge_query: 同项目别名重试再次漂移 -> SESSION_PROJECT_MISMATCH；重试普通错误 -> INTERNAL_ERROR
    #[cfg(windows)]
    let (bound, alias, other) = (
        r"C:\Work\SharedAlias",
        r"C:/work/sharedalias/",
        r"C:\Work\SharedOther",
    );
    #[cfg(not(windows))]
    let (bound, alias, other) = (
        "/work/SharedAlias",
        "/work/SharedAlias/",
        "/work/SharedOther",
    );

    for (second_err, expect_perm_denied) in [
        (format!("{PROJECT_DRIFT_ERROR_PREFIX}{other}"), true),
        ("network reset".to_string(), false),
    ] {
        let sessions = Arc::new(session::SessionRegistry::new());
        let sid = sessions.create(session::SessionScope::Project);
        sessions.bind_project(&sid, bound);
        let calls = Arc::new(Mutex::new(0usize));
        let calls_clone = Arc::clone(&calls);
        let alias_owned = alias.to_string();
        let retry_ctx = make_emitting_ctx(
            StateBridgeState::new(),
            session::SessionScope::Project,
            Some(sessions),
            Some(sid),
            move |_payload| {
                let mut n = lock_recover(&calls_clone);
                *n += 1;
                let msg = if *n == 1 {
                    format!("{PROJECT_DRIFT_ERROR_PREFIX}{alias_owned}")
                } else {
                    second_err.clone()
                };
                Ok(BridgeOutcome {
                    ok: false,
                    value: None,
                    error: Some(msg),
                })
            },
        );
        let err = retry_ctx
            .bridge_query(StateQuery::new("chapter-list"))
            .await
            .expect_err("retry error must propagate");
        if expect_perm_denied {
            assert_eq!(err.code, protocol::PERMISSION_DENIED);
        } else {
            assert_eq!(err.code, protocol::INTERNAL_ERROR);
            assert!(err.message.contains("network reset"));
        }
    }

    // snapshot.commit 经 project_path 覆盖 missing / empty / bound ".." 漂移
    for response in [json!({}), json!({ "projectPath": "   " })] {
        let ctx = make_emitting_ctx(
            StateBridgeState::new(),
            session::SessionScope::Full,
            None,
            None,
            move |_payload| {
                Ok(BridgeOutcome {
                    ok: true,
                    value: Some(response.clone()),
                    error: None,
                })
            },
        );
        assert!(registry
            .call(&ctx, "snapshot.commit", &json!({ "chapterNumber": 1 }))
            .await
            .expect("tool exists")
            .is_err());
    }
    let sessions_dots = Arc::new(session::SessionRegistry::new());
    let sid_dots = sessions_dots.create(session::SessionScope::Full);
    sessions_dots.bind_project(&sid_dots, "/work/../dotpath");
    let dot_ctx = make_emitting_ctx(
        StateBridgeState::new(),
        session::SessionScope::Full,
        Some(sessions_dots),
        Some(sid_dots),
        |_payload| {
            Ok(BridgeOutcome {
                ok: true,
                value: Some(json!({ "projectPath": "/work/other" })),
                error: None,
            })
        },
    );
    let dot_err = registry
        .call(&dot_ctx, "snapshot.commit", &json!({ "chapterNumber": 1 }))
        .await
        .expect("snapshot.commit")
        .expect_err("drift with .. must reject");
    assert_eq!(dot_err.code, protocol::PERMISSION_DENIED);

    // context.prepare_write 覆盖 run_async_bridge_job 全部分支
    let cases: Vec<(Vec<Value>, bool)> = vec![
        (
            vec![json!({ "status": "done", "value": { "ok": 1 } })],
            true,
        ),
        (
            vec![json!({ "status": "failed", "error": "bad start" })],
            false,
        ),
        (vec![json!({ "status": "failed" })], false),
        (vec![json!({ "status": "weird" })], false),
        (vec![json!({ "status": "running" })], false),
        (
            vec![
                json!({ "status": "running", "jobId": "job-1" }),
                json!({ "status": "running" }),
                json!({ "status": "done", "value": { "done": true } }),
            ],
            true,
        ),
        (
            vec![
                json!({ "status": "running", "jobId": "job-2" }),
                json!({ "status": "failed", "error": "bad poll" }),
            ],
            false,
        ),
        (
            vec![
                json!({ "status": "running", "jobId": "job-3" }),
                json!({ "status": "failed" }),
            ],
            false,
        ),
        (
            vec![
                json!({ "status": "running", "jobId": "job-4" }),
                json!({ "status": "unknown-poll" }),
            ],
            false,
        ),
    ];
    for (script, expect_ok) in cases {
        let idx = Arc::new(Mutex::new(0usize));
        let idx_clone = Arc::clone(&idx);
        let ctx = make_emitting_ctx(
            StateBridgeState::new(),
            session::SessionScope::Read,
            None,
            None,
            move |_payload| {
                let mut i = lock_recover(&idx_clone);
                let val = script
                    .get(*i)
                    .cloned()
                    .unwrap_or_else(|| json!({ "status": "failed" }));
                *i += 1;
                Ok(BridgeOutcome {
                    ok: true,
                    value: Some(val),
                    error: None,
                })
            },
        );
        let res = registry
            .call(
                &ctx,
                "context.prepare_write",
                &json!({ "targetChapter": 1 }),
            )
            .await
            .expect("context.prepare_write");
        assert_eq!(res.is_ok(), expect_ok, "unexpected result: {res:?}");
    }

    // outline.write / planning.upsert(foreshadowing/subplot) 覆盖校验辅助函数错误路径
    let project_ctx = empty_ctx.for_caller(session::SessionScope::Project);
    for bad_name in [" .md", "foo..md"] {
        assert!(registry
            .call(
                &project_ctx,
                "outline.write",
                &json!({ "filename": bad_name, "content": "# Title" }),
            )
            .await
            .expect("outline.write")
            .is_err());
    }
    let too_many_chs: Vec<u64> = (1..=201).collect();
    let too_many_strs: Vec<String> = (0..101).map(|i| format!("c{i}")).collect();
    for bad_args in [
        json!({ "action": "foreshadowing", "name": "f1", "advancedChapters": "not-array" }),
        json!({ "action": "foreshadowing", "name": "f1", "advancedChapters": too_many_chs }),
        json!({ "action": "foreshadowing", "name": "f1", "description": "bad\0nul" }),
        json!({ "action": "foreshadowing", "name": "f1", "relatedCharacters": "not-array" }),
        json!({ "action": "foreshadowing", "name": "f1", "relatedCharacters": too_many_strs }),
        json!({ "action": "foreshadowing", "name": "f1", "relatedCharacters": [123] }),
        json!({ "action": "foreshadowing", "name": "f1", "relatedCharacters": ["   "] }),
    ] {
        assert!(registry
            .call(&project_ctx, "planning.upsert", &bad_args)
            .await
            .expect("planning.upsert")
            .is_err());
    }
    assert!(registry
        .call(
            &project_ctx,
            "planning.upsert",
            &json!({ "action": "subplot", "title": "s1", "progress": ["ok\0bad"] }),
        )
        .await
        .expect("planning.upsert")
        .is_err());
}

// ── 6. Wave 3B: headless 启动、mock emitter 往返、锁屏拒绝与 Vault 错误透传 ──

struct FailingVault;

impl VaultBackend for FailingVault {
    fn set(&self, _service: &str, _account: &str, _secret: &str) -> Result<(), String> {
        Err("vault set boom".to_string())
    }

    fn get(&self, _service: &str, _account: &str) -> Result<Option<String>, String> {
        Err("vault get boom".to_string())
    }

    fn delete(&self, _service: &str, _account: &str) -> Result<bool, String> {
        Err("vault delete boom".to_string())
    }
}

struct FailingVaultGuard;

impl FailingVaultGuard {
    fn install() -> Self {
        crate::credential_vault::__set_test_backend(Some(
            Arc::new(FailingVault) as Arc<dyn VaultBackend>
        ));
        Self
    }
}

impl Drop for FailingVaultGuard {
    fn drop(&mut self) {
        crate::credential_vault::__set_test_backend(None);
    }
}

#[tokio::test]
async fn mcp_server_start_headless_for_test_and_start_mock_emitter_roundtrip() {
    let headless = start_headless_for_test(test_tokens("headless"), session::SessionScope::Read)
        .await
        .expect("headless start");
    assert!(headless.port > 0);
    headless.stop();

    let (app, _win) = build_mcp_mock_app(Duration::from_secs(2));
    let app_for_listen = app.handle().clone();
    let listener_id = app.listen(REQUEST_EVENT, move |ev| {
        if let Ok(payload) = serde_json::from_str::<Value>(ev.payload()) {
            if let Some(id) = payload["id"].as_str() {
                app_for_listen.state::<StateBridgeState>().resolve(
                    id,
                    BridgeOutcome {
                        ok: true,
                        value: Some(json!({ "echo": 1 })),
                        error: None,
                    },
                );
            }
        }
    });

    let server = start(
        app.handle().clone(),
        app.state::<StateBridgeState>().inner().clone(),
        app.state::<Arc<trusted_workspaces::TrustedWorkspacesStore>>()
            .inner()
            .clone(),
        0,
        test_tokens("mock-start"),
        session::SessionScope::Read,
    )
    .await
    .expect("mock start");
    let resp = server
        .state
        .ctx
        .bridge_query(StateQuery::new("ping"))
        .await
        .expect("bridge ping ok");
    assert_eq!(resp["echo"], 1);
    app.unlisten(listener_id);
    server.stop();
}

#[tokio::test(flavor = "current_thread")]
async fn mcp_server_commands_reject_when_app_is_locked() {
    let _locked = crate::app_lock::TestLockedAppGuard::locked_async().await;
    let (app, _win) = build_mcp_mock_app(Duration::from_secs(1));

    assert!(mcp_server_start(
        app.handle().clone(),
        app.state::<McpServerHandle>(),
        app.state::<StateBridgeState>(),
        app.state::<Arc<trusted_workspaces::TrustedWorkspacesStore>>(),
        None,
    )
    .await
    .is_err());
    assert!(
        mcp_session_grant_full(app.state::<McpServerHandle>(), "sid".to_string())
            .await
            .is_err()
    );
    assert!(
        mcp_session_revoke_full(app.state::<McpServerHandle>(), "sid".to_string())
            .await
            .is_err()
    );
    assert!(
        mcp_session_grant_auto(app.state::<McpServerHandle>(), "sid".to_string())
            .await
            .is_err()
    );
    assert!(
        mcp_session_revoke_auto(app.state::<McpServerHandle>(), "sid".to_string())
            .await
            .is_err()
    );
    assert!(mcp_server_stop(app.state::<McpServerHandle>())
        .await
        .is_err());
    assert!(mcp_server_status(app.state::<McpServerHandle>())
        .await
        .is_err());
    assert!(mcp_server_set_port(
        app.handle().clone(),
        app.state::<McpServerHandle>(),
        app.state::<StateBridgeState>(),
        app.state::<Arc<trusted_workspaces::TrustedWorkspacesStore>>(),
        45872,
    )
    .await
    .is_err());
    assert!(mcp_server_token_status().await.is_err());
    assert!(mcp_server_copy_token(app.state::<McpServerHandle>(), None)
        .await
        .is_err());
    assert!(
        mcp_server_write_antigravity_config(app.state::<McpServerHandle>(), None, None, None)
            .await
            .is_err()
    );
    assert!(mcp_server_rotate_token(
        app.handle().clone(),
        app.state::<McpServerHandle>(),
        app.state::<StateBridgeState>(),
        app.state::<Arc<trusted_workspaces::TrustedWorkspacesStore>>(),
    )
    .await
    .is_err());
    assert!(trusted_workspace_roots_get(
        app.state::<Arc<trusted_workspaces::TrustedWorkspacesStore>>(),
    )
    .await
    .is_err());
    assert!(trusted_workspace_roots_add(
        app.state::<Arc<trusted_workspaces::TrustedWorkspacesStore>>(),
        "/tmp".to_string(),
    )
    .await
    .is_err());
    assert!(trusted_workspace_roots_remove(
        app.state::<Arc<trusted_workspaces::TrustedWorkspacesStore>>(),
        "/tmp".to_string(),
    )
    .await
    .is_err());
    assert!(trusted_workspace_is_trusted(
        app.state::<Arc<trusted_workspaces::TrustedWorkspacesStore>>(),
        "/tmp".to_string(),
    )
    .await
    .is_err());
    assert!(mcp_clipper_token_status().await.is_err());
    assert!(mcp_clipper_rotate_token(app.state::<McpServerHandle>())
        .await
        .is_err());
    assert!(mcp_clipper_get_pairing_token().await.is_err());
    assert!(mcp_clipper_allowed_extensions_get(app.handle().clone())
        .await
        .is_err());
    assert!(mcp_clipper_allowed_extensions_add(
        app.handle().clone(),
        app.state::<McpServerHandle>(),
        "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa".to_string(),
    )
    .await
    .is_err());
    assert!(mcp_clipper_allowed_extensions_remove(
        app.handle().clone(),
        app.state::<McpServerHandle>(),
        "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa".to_string(),
    )
    .await
    .is_err());
}

#[test]
fn mcp_server_commands_propagate_vault_errors() {
    let _gate = global_test_serial();
    let _vault_serial = crate::credential_vault::vault_test_serial();
    let vault_stub = VaultStubGuard::install();
    let _home = EnvHomeGuard::with_temp_home("vault-err");
    let (app, win) = build_mcp_mock_app(Duration::from_secs(2));
    let _stop = ServerStopGuard {
        app: app.handle().clone(),
    };
    app.state::<McpServerHandle>()
        .set_configured_port_memory(pick_ephemeral_test_port());

    invoke_ipc_json(&win, "mcp_server_start", json!({})).expect("start server");
    drop(vault_stub);
    let _fail_vault = FailingVaultGuard::install();

    assert!(invoke_ipc_json(&win, "mcp_server_write_antigravity_config", json!({})).is_err());
    assert!(invoke_ipc_json(&win, "mcp_server_rotate_token", json!({})).is_err());
}

#[test]
fn w3c7_mcp_server_start_propagates_vault_error() {
    let _gate = global_test_serial();
    let _vault_serial = crate::credential_vault::vault_test_serial();
    let _fail_vault = FailingVaultGuard::install();
    let (app, win) = build_mcp_mock_app(Duration::from_secs(2));
    let _stop = ServerStopGuard {
        app: app.handle().clone(),
    };

    // L67: ensure_profile_tokens error propagates out of mcp_server_start.
    assert!(invoke_ipc_json(&win, "mcp_server_start", json!({})).is_err());
}

#[test]
fn w3c10_mcp_server_start_and_rotate_fail_when_default_port_occupied() {
    let _gate = global_test_serial();
    let _vault_serial = crate::credential_vault::vault_test_serial();
    let _vault = VaultStubGuard::install();
    let _home = EnvHomeGuard::with_temp_home("w3c10-occupied");
    let blocker = std::net::TcpListener::bind(("127.0.0.1", 0)).expect("bind occupied test port");
    let occupied_port = blocker.local_addr().expect("occupied test port").port();
    let (app, win) = build_mcp_mock_app(Duration::from_secs(2));
    let _stop = ServerStopGuard {
        app: app.handle().clone(),
    };
    app.state::<McpServerHandle>()
        .set_configured_port_memory(occupied_port);

    // L78: mcp_server_start fails after bind retries when configured port is occupied.
    let start_err = invoke_ipc_json(&win, "mcp_server_start", json!({}))
        .expect_err("start must fail when configured port is occupied");
    assert!(
        start_err
            .as_str()
            .unwrap_or_default()
            .contains("failed after retries"),
        "{start_err}"
    );

    // In-place token rotation swaps tokens on the running server without rebinding occupied port.
    let temp_server = tauri::async_runtime::block_on(start_headless_for_test(
        test_tokens("w3c10-rot"),
        session::SessionScope::Read,
    ))
    .expect("start temp port-0 server");
    app.state::<McpServerHandle>().replace(Some(temp_server));
    let rotated = invoke_ipc_json(&win, "mcp_server_rotate_token", json!({}))
        .expect("in-place token rotation must succeed without rebinding occupied port");
    assert_eq!(rotated["configured"], json!(true));
    assert_eq!(rotated["graceWindowSeconds"], json!(60));
    app.state::<McpServerHandle>().stop();
    drop(blocker);
}

#[test]
fn w3c10_mcp_server_commands_reject_missing_managed_state() {
    let _gate = global_test_serial();
    let (_app, win) = build_mock_app(|builder| {
        builder.invoke_handler(tauri::generate_handler![
            mcp_server_stop,
            mcp_server_status,
            mcp_server_rotate_token,
            trusted_workspace_roots_get,
        ])
    });

    for cmd in [
        "mcp_server_stop",
        "mcp_server_status",
        "mcp_server_rotate_token",
        "trusted_workspace_roots_get",
    ] {
        assert!(
            invoke_ipc_json(&win, cmd, json!({})).is_err(),
            "{cmd} must fail when required Tauri State is not managed"
        );
    }
}

#[test]
fn g23_mcp_clipper_commands_token_isolation_rotation_and_allowlist_via_mock_ipc() {
    let _gate = global_test_serial();
    let _vault_serial = crate::credential_vault::vault_test_serial();
    let vault_guard = VaultStubGuard::install();
    let _home = EnvHomeGuard::with_temp_home("clipper-ipc");
    let (app, win, app_data_dir) =
        build_mcp_mock_app_with_isolated_data_dir(Duration::from_secs(2), "clipper-ipc");
    let _dir_cleanup = DirCleanup(app_data_dir);
    let _stop = ServerStopGuard {
        app: app.handle().clone(),
    };
    let test_port = pick_ephemeral_test_port();
    app.state::<McpServerHandle>()
        .set_configured_port_memory(test_port);

    // 1. 启动前未配置 Clipper 令牌
    let before = invoke_ipc_json(&win, "mcp_clipper_token_status", json!({}))
        .expect("clipper token status before start");
    assert_eq!(before["configured"], json!(false));

    // 2. 启动 MCP 服务端同步生成独立的 Web Clipper 专属令牌
    let port = invoke_ipc_json(&win, "mcp_server_start", json!({}))
        .expect("start mcp server")
        .as_u64()
        .expect("port");
    assert_eq!(port, u64::from(test_port));

    let after = invoke_ipc_json(&win, "mcp_clipper_token_status", json!({}))
        .expect("clipper token status after start");
    assert_eq!(after["configured"], json!(true));
    let preview = after["maskedPreview"].as_str().unwrap_or_default();
    assert!(!preview.is_empty());

    let pairing_token = invoke_ipc_json(&win, "mcp_clipper_get_pairing_token", json!({}))
        .expect("get clipper pairing token")
        .as_str()
        .expect("token string")
        .to_string();
    assert_eq!(pairing_token.len(), 64);
    assert!(
        !preview.contains(&pairing_token),
        "token status must never expose raw clipper token"
    );

    // 验证 Clipper 令牌落在独立凭据键且与 4 档 MCP profile 令牌严格互异
    let vault_entries = lock_recover(&vault_guard.vault.entries).clone();
    let clipper_account =
        crate::credential_vault::account_for(auth::CLIPPER_TOKEN_VAULT_KEY).expect("clipper acct");
    assert_eq!(
        vault_entries.get(&clipper_account).map(String::as_str),
        Some(pairing_token.as_str())
    );
    for profile in session::ToolProfile::ALL {
        let profile_account =
            crate::credential_vault::account_for(auth::vault_key_for_profile(profile))
                .expect("profile acct");
        let mcp_tok = vault_entries
            .get(&profile_account)
            .expect("mcp profile token present");
        assert_ne!(
            mcp_tok, &pairing_token,
            "clipper token must be distinct from MCP {profile:?} token"
        );
    }

    // 3. 轮换 Clipper 令牌：返回脱敏状态、更新凭据库并保留宽限窗
    let rotated_status =
        invoke_ipc_json(&win, "mcp_clipper_rotate_token", json!({})).expect("rotate clipper token");
    assert_eq!(rotated_status["configured"], json!(true));
    let rotated_token = invoke_ipc_json(&win, "mcp_clipper_get_pairing_token", json!({}))
        .expect("get rotated clipper token")
        .as_str()
        .expect("rotated token string")
        .to_string();
    assert_ne!(rotated_token, pairing_token);
    let rot_preview = rotated_status["maskedPreview"].as_str().unwrap_or_default();
    assert!(!rot_preview.contains(&rotated_token));

    // 4. 浏览器扩展白名单 CRUD：拒绝非法 ID、持久化并热同步运行态
    let bad_ext = invoke_ipc_json(
        &win,
        "mcp_clipper_allowed_extensions_add",
        json!({ "extensionId": "../evil" }),
    )
    .expect_err("invalid extension ID must be rejected");
    assert!(bad_ext
        .as_str()
        .unwrap_or_default()
        .contains("Invalid browser extension ID"));

    let test_ext_id = uuid::Uuid::new_v4().simple().to_string();
    let test_origin = format!("chrome-extension://{test_ext_id}");
    assert_eq!(
        app.state::<McpServerHandle>()
            .with_state(|s| s.is_clipper_extension_origin_allowed(&test_origin)),
        Some(false)
    );

    let added = invoke_ipc_json(
        &win,
        "mcp_clipper_allowed_extensions_add",
        json!({ "extensionId": test_ext_id.to_ascii_uppercase() }),
    )
    .expect("add extension id");
    assert!(added
        .as_array()
        .expect("array")
        .iter()
        .any(|v| v.as_str() == Some(test_ext_id.as_str())));
    assert_eq!(
        app.state::<McpServerHandle>()
            .with_state(|s| s.is_clipper_extension_origin_allowed(&test_origin)),
        Some(true)
    );

    let listed = invoke_ipc_json(&win, "mcp_clipper_allowed_extensions_get", json!({}))
        .expect("list extension ids");
    assert!(listed
        .as_array()
        .expect("array")
        .iter()
        .any(|v| v.as_str() == Some(test_ext_id.as_str())));

    let removed = invoke_ipc_json(
        &win,
        "mcp_clipper_allowed_extensions_remove",
        json!({ "extensionId": test_ext_id }),
    )
    .expect("remove extension id");
    assert!(!removed
        .as_array()
        .expect("array")
        .iter()
        .any(|v| v.as_str() == Some(test_ext_id.as_str())));
    assert_eq!(
        app.state::<McpServerHandle>()
            .with_state(|s| s.is_clipper_extension_origin_allowed(&test_origin)),
        Some(false)
    );

    invoke_ipc_json(&win, "mcp_server_stop", json!({})).expect("stop server");
}

#[test]
fn mcp_server_copy_token_writes_selected_profile_directly_to_clipboard_with_zero_ipc_plaintext() {
    let _gate = global_test_serial();
    let _vault_serial = crate::credential_vault::vault_test_serial();
    let vault_guard = VaultStubGuard::install();
    let _home = EnvHomeGuard::with_temp_home("copy-token");
    let (app, win) = build_mcp_mock_app(Duration::from_secs(2));
    let _stop = ServerStopGuard {
        app: app.handle().clone(),
    };

    let copied_secrets = Arc::new(Mutex::new(Vec::<String>::new()));
    let copied_clone = Arc::clone(&copied_secrets);
    let _clip_guard = clipboard::TestClipboardGuard::install(move |secret| {
        lock_recover(&copied_clone).push(secret.to_string());
        Ok(())
    });

    // 1. 未知 profile 必须直接拒绝，不触碰剪贴板
    let bad = invoke_ipc_json(&win, "mcp_server_copy_token", json!({ "profile": "bogus" }))
        .expect_err("unknown profile must fail");
    assert!(bad
        .as_str()
        .unwrap_or_default()
        .contains("Unknown MCP tool profile"));
    assert!(lock_recover(&copied_secrets).is_empty());

    // 2. 停机态调用缺省 profile 自动初始化 4 档令牌并直接写入 writer-sub 明文，IPC 仅返回脱敏状态
    let status_default = invoke_ipc_json(&win, "mcp_server_copy_token", json!({}))
        .expect("copy default profile token when stopped");
    assert_eq!(status_default["configured"], json!(true));
    let _ = &vault_guard;
    let writer_secret =
        crate::credential_vault::vault_get_secret(auth::WRITER_SUB_TOKEN_VAULT_KEY.to_string())
            .expect("read writer-sub token")
            .expect("writer-sub token initialized");
    let reviewer_secret =
        crate::credential_vault::vault_get_secret(auth::REVIEWER_TOKEN_VAULT_KEY.to_string())
            .expect("read reviewer token")
            .expect("reviewer token initialized");
    let architect_secret =
        crate::credential_vault::vault_get_secret(auth::ARCHITECT_TOKEN_VAULT_KEY.to_string())
            .expect("read architect token")
            .expect("architect token initialized");
    let full_secret =
        crate::credential_vault::vault_get_secret(auth::FULL_LEGACY_TOKEN_VAULT_KEY.to_string())
            .expect("read full-legacy token")
            .expect("full-legacy token initialized");

    let status_json = serde_json::to_string(&status_default).expect("serialize status");
    for raw in [
        &writer_secret,
        &reviewer_secret,
        &architect_secret,
        &full_secret,
    ] {
        assert!(
            !status_json.contains(raw),
            "mcp_server_copy_token IPC response must never contain plaintext bearer token"
        );
    }
    assert_eq!(
        lock_recover(&copied_secrets).last().map(String::as_str),
        Some(writer_secret.as_str())
    );

    // 3. 逐档位复制 reviewer / architect / full-legacy 均命中各自独立令牌
    for (profile_name, expected) in [
        ("reviewer", reviewer_secret.as_str()),
        ("architect", architect_secret.as_str()),
        ("full-legacy", full_secret.as_str()),
    ] {
        let resp = invoke_ipc_json(
            &win,
            "mcp_server_copy_token",
            json!({ "profile": profile_name }),
        )
        .expect("copy specific profile token");
        assert_eq!(resp["profiles"][profile_name]["configured"], json!(true));
        let serialized = serde_json::to_string(&resp).expect("serialize resp");
        assert!(!serialized.contains(expected));
        assert_eq!(
            lock_recover(&copied_secrets).last().map(String::as_str),
            Some(expected)
        );
    }

    // 4. 运行态原地轮换后，复制必须命中运行态最新令牌
    let temp_server = tauri::async_runtime::block_on(start_headless_for_test(
        test_tokens("copy-live"),
        session::SessionScope::Read,
    ))
    .expect("start headless server");
    app.state::<McpServerHandle>().replace(Some(temp_server));

    invoke_ipc_json(
        &win,
        "mcp_server_copy_token",
        json!({ "profile": "reviewer" }),
    )
    .expect("copy live reviewer token");
    assert_eq!(
        lock_recover(&copied_secrets).last().map(String::as_str),
        Some("copy-live-reviewer-token-0002")
    );

    let rotated =
        invoke_ipc_json(&win, "mcp_server_rotate_token", json!({})).expect("rotate running tokens");
    assert_eq!(rotated["configured"], json!(true));
    let new_reviewer =
        crate::credential_vault::vault_get_secret(auth::REVIEWER_TOKEN_VAULT_KEY.to_string())
            .expect("read rotated reviewer token")
            .expect("rotated reviewer token");
    assert_ne!(new_reviewer, "copy-live-reviewer-token-0002");

    invoke_ipc_json(
        &win,
        "mcp_server_copy_token",
        json!({ "profile": "reviewer" }),
    )
    .expect("copy rotated live reviewer token");
    assert_eq!(
        lock_recover(&copied_secrets).last().map(String::as_str),
        Some(new_reviewer.as_str())
    );

    // 5. 剪贴板写入失败时透传错误且不泄露明文令牌
    drop(_clip_guard);
    let _fail_clip = clipboard::TestClipboardGuard::install(|_| Err("clipboard busy".to_string()));
    let clip_err = invoke_ipc_json(
        &win,
        "mcp_server_copy_token",
        json!({ "profile": "reviewer" }),
    )
    .expect_err("clipboard error must propagate");
    let err_text = clip_err.as_str().unwrap_or_default();
    assert!(err_text.contains("clipboard busy"), "{err_text}");
    assert!(
        !err_text.contains(&new_reviewer),
        "clipboard error must never leak bearer token"
    );

    app.state::<McpServerHandle>().stop();
}

fn build_mcp_mock_app_with_isolated_data_dir(
    bridge_timeout: Duration,
    label: &str,
) -> (
    tauri::App<tauri::test::MockRuntime>,
    tauri::WebviewWindow<tauri::test::MockRuntime>,
    PathBuf,
) {
    use tauri::Manager;
    let trusted = Arc::new(
        trusted_workspaces::TrustedWorkspacesStore::in_memory_with_protected_dirs(Vec::new()),
    );
    let isolated_dir = unique_temp_dir(label);
    std::fs::create_dir_all(&isolated_dir).expect("create isolated app_data_dir");
    let mut ctx = tauri::test::mock_context(tauri::test::noop_assets());
    ctx.config_mut().identifier = format!(
        "com.nikobuddy.test.{label}.{}",
        uuid::Uuid::new_v4().simple()
    );
    ctx.config_mut().app.app_directories_override = Some(
        tauri::utils::config::AppDirectoriesOverride::Root(isolated_dir),
    );
    let app = tauri::test::mock_builder()
        .manage(McpServerHandle::default())
        .manage(StateBridgeState::with_timeout(bridge_timeout))
        .manage(trusted)
        .invoke_handler(tauri::generate_handler![
            mcp_server_start,
            mcp_server_stop,
            mcp_server_status,
            mcp_server_set_port,
            mcp_server_token_status,
            mcp_server_copy_token,
            mcp_server_write_antigravity_config,
            mcp_session_grant_full,
            mcp_session_revoke_full,
            mcp_session_grant_auto,
            mcp_session_revoke_auto,
            mcp_server_rotate_token,
            trusted_workspace_roots_get,
            trusted_workspace_roots_add,
            trusted_workspace_roots_remove,
            trusted_workspace_is_trusted,
            mcp_clipper_token_status,
            mcp_clipper_rotate_token,
            mcp_clipper_get_pairing_token,
            mcp_clipper_allowed_extensions_get,
            mcp_clipper_allowed_extensions_add,
            mcp_clipper_allowed_extensions_remove,
            state_bridge::mcp_state_respond,
        ])
        .build(ctx)
        .expect("build isolated mock mcp app");
    let win = crate::tauri_test_harness::ensure_main_window(&app);
    let app_data_dir = app.path().app_data_dir().expect("isolated app_data_dir");
    (app, win, app_data_dir)
}

struct DirCleanup(PathBuf);
impl Drop for DirCleanup {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

#[test]
fn mcp_server_set_port_validates_persists_transactional_switches_and_rolls_back_on_conflict() {
    use tauri::Manager;
    let _gate = global_test_serial();
    let _vault_serial = crate::credential_vault::vault_test_serial();
    let _vault_guard = VaultStubGuard::install();
    let home = EnvHomeGuard::with_temp_home("set-port");
    let (app, win, app_data_dir) =
        build_mcp_mock_app_with_isolated_data_dir(Duration::from_secs(2), "setport");
    let _dir_cleanup = DirCleanup(app_data_dir.clone());
    let _stop = ServerStopGuard {
        app: app.handle().clone(),
    };
    let port_file = app_data_dir.join(MCP_SERVER_PORT_FILENAME);
    let _ = std::fs::remove_file(&port_file);

    // 分配三个空闲临时端口，避免受本机已占用 45871 端口干扰
    let pick_free_port = || -> u16 {
        let l = std::net::TcpListener::bind(("127.0.0.1", 0)).expect("bind ephemeral");
        l.local_addr().expect("local addr").port()
    };
    let port_a = pick_free_port();
    let port_b = pick_free_port();
    let busy_listener = std::net::TcpListener::bind(("127.0.0.1", 0)).expect("bind busy");
    let busy_port = busy_listener.local_addr().expect("busy addr").port();

    // 1. 特权端口 <1024 必须拒绝
    let bad = invoke_ipc_json(&win, "mcp_server_set_port", json!({ "port": 80 }))
        .expect_err("privileged port must fail");
    assert!(bad.as_str().unwrap_or_default().contains("1024"));

    // 2. 停止态设置 port_a：持久化到磁盘并立即反映在 endpoint
    let stopped_a = invoke_ipc_json(&win, "mcp_server_set_port", json!({ "port": port_a }))
        .expect("set port while stopped");
    assert_eq!(stopped_a["running"], json!(false));
    assert_eq!(
        stopped_a["endpoint"],
        json!(format!("http://127.0.0.1:{port_a}/mcp"))
    );
    assert_eq!(read_persisted_port(&app_data_dir), port_a);

    // 3. 启动服务应直接绑定 port_a
    let started_port = invoke_ipc_json(&win, "mcp_server_start", json!({ "scope": "project" }))
        .expect("start on configured port_a")
        .as_u64()
        .expect("u64 port");
    assert_eq!(started_port, u64::from(port_a));

    // 预置 Antigravity 配置，验证运行中切端口自动同步新端口
    let cfg_path = home
        .path()
        .join(".gemini")
        .join("config")
        .join("mcp_config.json");
    invoke_ipc_json(
        &win,
        "mcp_server_write_antigravity_config",
        json!({ "profile": "writer-sub" }),
    )
    .expect("write initial antigravity config");
    let initial_cfg = std::fs::read_to_string(&cfg_path).expect("read initial cfg");
    assert!(initial_cfg.contains(&format!("127.0.0.1:{port_a}/mcp")));

    // 4. 运行态切换到相同端口幂等成功
    let same_status = invoke_ipc_json(&win, "mcp_server_set_port", json!({ "port": port_a }))
        .expect("idempotent same port");
    assert_eq!(same_status["running"], json!(true));
    assert_eq!(same_status["port"], json!(port_a));

    // 5. 运行态切换到已被占用的端口：必须失败且保持 port_a 健康运行、磁盘配置不回写
    let conflict_err = invoke_ipc_json(&win, "mcp_server_set_port", json!({ "port": busy_port }))
        .expect_err("occupied port must fail");
    assert!(!conflict_err.as_str().unwrap_or_default().is_empty());
    let still_a = invoke_ipc_json(&win, "mcp_server_status", json!({})).expect("status still a");
    assert_eq!(still_a["running"], json!(true));
    assert_eq!(still_a["port"], json!(port_a));
    assert_eq!(read_persisted_port(&app_data_dir), port_a);
    drop(busy_listener);

    // 6. 运行态切换到空闲 port_b：事务切换成功、保留 project scope 并同步 Antigravity 配置
    let switched_b = invoke_ipc_json(&win, "mcp_server_set_port", json!({ "port": port_b }))
        .expect("switch running port to port_b");
    assert_eq!(switched_b["running"], json!(true));
    assert_eq!(switched_b["port"], json!(port_b));
    assert_eq!(switched_b["scope"], json!("project"));
    assert_eq!(
        switched_b["endpoint"],
        json!(format!("http://127.0.0.1:{port_b}/mcp"))
    );
    assert_eq!(read_persisted_port(&app_data_dir), port_b);
    let synced_cfg = std::fs::read_to_string(&cfg_path).expect("read synced cfg");
    assert!(synced_cfg.contains(&format!("127.0.0.1:{port_b}/mcp")));

    app.state::<McpServerHandle>().stop();
    let _ = std::fs::remove_file(&port_file);
}

#[test]
fn startup_autostart_and_mcp_control_backend_switch_port_and_sync_config_end_to_end() {
    use crate::mcp_server::tools::McpControlBackend;
    use tauri::Manager;
    let _gate = global_test_serial();
    let _vault_serial = crate::credential_vault::vault_test_serial();
    let _vault_guard = VaultStubGuard::install();
    let home = EnvHomeGuard::with_temp_home("autostart-ctrl");
    let (app, _win, app_data_dir) =
        build_mcp_mock_app_with_isolated_data_dir(Duration::from_secs(2), "autostart");
    let _dir_cleanup = DirCleanup(app_data_dir.clone());
    let _stop = ServerStopGuard {
        app: app.handle().clone(),
    };

    let pick_free_port = || -> u16 {
        let l = std::net::TcpListener::bind(("127.0.0.1", 0)).expect("bind ephemeral");
        l.local_addr().expect("local addr").port()
    };
    let port_env = pick_free_port();
    let port_next = pick_free_port();

    // 1. 回水优先级：Env 覆盖 Persisted，且记录 port_source = Env
    write_persisted_port(&app_data_dir, 46111).expect("seed persisted");
    let startup_cfg = McpStartupConfig {
        port_override: Some((port_env, McpPortSource::Env)),
        autostart: true,
        autostart_explicit: true,
        autostart_scope: session::SessionScope::Settings,
        warnings: Vec::new(),
    };
    let handle = app.state::<McpServerHandle>();
    let (hydrated, source) = handle.hydrate_from_startup_config(Some(&app_data_dir), &startup_cfg);
    assert_eq!(hydrated, port_env);
    assert_eq!(source, McpPortSource::Env);
    assert_eq!(handle.port_source(), McpPortSource::Env);

    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .expect("tokio rt");
    rt.block_on(async {
        // 2. autostart 支持全量 5 档权限域（含 Auto / Full），直接绑定 port_env
        autostart_from_startup_config(app.handle().clone(), session::SessionScope::Auto).await;
        assert_eq!(handle.port(), Some(port_env));
        assert_eq!(handle.scope(), Some(session::SessionScope::Auto));

        // 已在运行时再次 autostart 保持幂等（不覆盖当前实例）
        autostart_from_startup_config(app.handle().clone(), session::SessionScope::Settings).await;
        assert_eq!(handle.port(), Some(port_env));
        assert_eq!(handle.scope(), Some(session::SessionScope::Auto));

        // 4. AppHandleMcpControlBackend 执行 mcp.sync_client_config 与 mcp.set_port
        let backend = commands::AppHandleMcpControlBackend::new(app.handle().clone());
        assert_eq!(backend.port_source(), McpPortSource::Env);

        let sync_res = backend
            .sync_client_config(session::ToolProfile::WriterSub, false, true, None, None)
            .await
            .expect("sync_client_config");
        assert_eq!(sync_res["port"], json!(port_env));
        let cfg_path = home
            .path()
            .join(".gemini")
            .join("config")
            .join("mcp_config.json");
        let cfg_before = std::fs::read_to_string(&cfg_path).expect("read cfg before");
        assert!(cfg_before.contains(&format!("127.0.0.1:{port_env}/mcp")));

        let switched = backend
            .set_port(port_next, true)
            .await
            .expect("mcp.set_port via backend");
        assert_eq!(switched["previousPort"], json!(port_env));
        assert_eq!(switched["port"], json!(port_next));
        assert_eq!(switched["persisted"], json!(true));
        assert_eq!(switched["portSource"], json!("persisted"));
        assert_eq!(switched["reconnectRequired"], json!(true));
        assert_eq!(handle.port(), Some(port_next));
        assert_eq!(read_persisted_port(&app_data_dir), port_next);

        let cfg_after = std::fs::read_to_string(&cfg_path).expect("read cfg after");
        assert!(cfg_after.contains(&format!("127.0.0.1:{port_next}/mcp")));

        // 等待延迟关闭旧监听任务完成
        tokio::time::sleep(Duration::from_millis(220)).await;
    });

    handle.stop();
}

#[test]
fn autostart_control_backend_and_clipper_error_branches_are_covered() {
    use crate::mcp_server::tools::McpControlBackend;
    use tauri::Manager;

    let _gate = global_test_serial();
    let home = EnvHomeGuard::with_temp_home("ctrl-edge");
    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .expect("tokio rt");

    // 1. Bare mock apps missing managed states exercise all guard branches of
    //    `autostart_from_startup_config`, `AppHandleMcpControlBackend`, and
    //    `mcp_clipper_allowed_extensions_get` without `McpServerHandle`.
    let (_bare_temp, bare_app) =
        crate::tauri_test_harness::build_isolated_mock_app("ctrledgebare", |b| b);
    let (_ho_temp, handle_only_app) =
        crate::tauri_test_harness::build_isolated_mock_app("ctrledgeho", |b| {
            b.manage(McpServerHandle::default())
        });
    let (_hb_temp, handle_bridge_app) =
        crate::tauri_test_harness::build_isolated_mock_app("ctrledgehb", |b| {
            b.manage(McpServerHandle::default())
                .manage(StateBridgeState::with_timeout(Duration::from_secs(1)))
        });

    rt.block_on(async {
        autostart_from_startup_config(bare_app.handle().clone(), session::SessionScope::Auto).await;
        autostart_from_startup_config(bare_app.handle().clone(), session::SessionScope::Read).await;
        autostart_from_startup_config(
            handle_only_app.handle().clone(),
            session::SessionScope::Read,
        )
        .await;
        autostart_from_startup_config(
            handle_bridge_app.handle().clone(),
            session::SessionScope::Read,
        )
        .await;

        let bare_backend = commands::AppHandleMcpControlBackend::new(bare_app.handle().clone());
        assert_eq!(bare_backend.port_source(), McpPortSource::Default);
        assert!(bare_backend.set_port(46500, false).await.is_err());
        assert!(bare_backend
            .sync_client_config(session::ToolProfile::WriterSub, false, false, None, None)
            .await
            .is_err());

        let ho_backend =
            commands::AppHandleMcpControlBackend::new(handle_only_app.handle().clone());
        assert!(ho_backend.set_port(46500, false).await.is_err());

        let hb_backend =
            commands::AppHandleMcpControlBackend::new(handle_bridge_app.handle().clone());
        assert!(hb_backend.set_port(46500, false).await.is_err());

        // Locked autostart returns early without touching handle.
        {
            let _locked = crate::app_lock::TestLockedAppGuard::locked_async().await;
            autostart_from_startup_config(bare_app.handle().clone(), session::SessionScope::Read)
                .await;
        }

        // mcp_clipper_allowed_extensions_get without McpServerHandle falls back to direct load.
        let list = mcp_clipper_allowed_extensions_get(bare_app.handle().clone())
            .await
            .expect("clipper allowlist without handle");
        assert!(list.is_empty());
    });

    // 2. Full app: failing vault + busy port + already-running autostart + dual_profile sync.
    let _vault_serial = crate::credential_vault::vault_test_serial();
    let (app, win, app_data_dir) =
        build_mcp_mock_app_with_isolated_data_dir(Duration::from_secs(2), "ctrl-edge");
    let _dir_cleanup = DirCleanup(app_data_dir);
    let _stop = ServerStopGuard {
        app: app.handle().clone(),
    };

    {
        let _fail_vault = FailingVaultGuard::install();
        rt.block_on(async {
            autostart_from_startup_config(app.handle().clone(), session::SessionScope::Read).await;
            assert_eq!(app.state::<McpServerHandle>().port(), None);
        });
        assert!(invoke_ipc_json(&win, "mcp_clipper_token_status", json!({})).is_err());
        assert!(invoke_ipc_json(&win, "mcp_clipper_rotate_token", json!({})).is_err());
        assert!(invoke_ipc_json(&win, "mcp_clipper_get_pairing_token", json!({})).is_err());
    }

    let _vault_guard = VaultStubGuard::install();
    let busy_listener = std::net::TcpListener::bind(("127.0.0.1", 0)).expect("bind busy");
    let busy_port = busy_listener.local_addr().expect("busy addr").port();
    app.state::<McpServerHandle>()
        .set_configured_port_memory(busy_port);

    rt.block_on(async {
        // Bind conflict during autostart logs warning and leaves handle stopped.
        autostart_from_startup_config(app.handle().clone(), session::SessionScope::Read).await;
        assert_eq!(app.state::<McpServerHandle>().port(), None);
        drop(busy_listener);

        let free_listener = std::net::TcpListener::bind(("127.0.0.1", 0)).expect("bind free");
        let free_port = free_listener.local_addr().expect("free addr").port();
        drop(free_listener);
        app.state::<McpServerHandle>()
            .set_configured_port_memory(free_port);

        // First autostart binds; second autostart sees port().is_some() and no-ops.
        autostart_from_startup_config(app.handle().clone(), session::SessionScope::Read).await;
        assert_eq!(app.state::<McpServerHandle>().port(), Some(free_port));
        autostart_from_startup_config(app.handle().clone(), session::SessionScope::Read).await;
        assert_eq!(app.state::<McpServerHandle>().port(), Some(free_port));

        // dual_profile = true branch of AppHandleMcpControlBackend::sync_client_config
        let backend = commands::AppHandleMcpControlBackend::new(app.handle().clone());
        let dual_res = backend
            .sync_client_config(session::ToolProfile::WriterSub, true, false, None, None)
            .await
            .expect("dual_profile sync_client_config");
        assert_eq!(dual_res["port"], json!(free_port));
        let cfg_path = home
            .path()
            .join(".gemini")
            .join("config")
            .join("mcp_config.json");
        let cfg_text = std::fs::read_to_string(&cfg_path).expect("read dual cfg");
        assert!(cfg_text.contains(&format!("127.0.0.1:{free_port}/mcp")));
    });

    app.state::<McpServerHandle>().stop();
}

#[test]
fn mcp_server_set_port_write_failure_rollback_sync_warn_and_stopped_sync() {
    use crate::mcp_server::tools::McpControlBackend;
    use tauri::Manager;

    let _gate = global_test_serial();
    let _vault_serial = crate::credential_vault::vault_test_serial();
    let _vault_guard = VaultStubGuard::install();
    let home = EnvHomeGuard::with_temp_home("port-rollback");
    let (app, win, app_data_dir) =
        build_mcp_mock_app_with_isolated_data_dir(Duration::from_secs(2), "port-rollback");
    let _dir_cleanup = DirCleanup(app_data_dir.clone());
    let _stop = ServerStopGuard {
        app: app.handle().clone(),
    };

    let pick_free_port = || -> u16 {
        let l = std::net::TcpListener::bind(("127.0.0.1", 0)).expect("bind ephemeral");
        l.local_addr().expect("local addr").port()
    };
    let port_a = pick_free_port();
    let port_b = pick_free_port();
    app.state::<McpServerHandle>()
        .set_configured_port_memory(port_a);

    let started = invoke_ipc_json(&win, "mcp_server_start", json!({ "scope": "read" }))
        .expect("start on port_a");
    assert_eq!(started, json!(port_a));

    // 1. Place a directory at mcp-server-port.json so write_persisted_port fails -> rollback next_server.
    let port_file = app_data_dir.join(MCP_SERVER_PORT_FILENAME);
    std::fs::create_dir_all(&port_file).expect("mkdir port_file blocker");
    assert!(invoke_ipc_json(&win, "mcp_server_set_port", json!({ "port": port_b })).is_err());
    assert_eq!(app.state::<McpServerHandle>().port(), Some(port_a));
    std::fs::remove_dir_all(&port_file).expect("rm port_file blocker");

    // 2. Place a directory at mcp_config.json so best-effort Antigravity sync warns without failing switch.
    let cfg_path = home
        .path()
        .join(".gemini")
        .join("config")
        .join("mcp_config.json");
    std::fs::create_dir_all(&cfg_path).expect("mkdir cfg_path blocker");
    let switched = invoke_ipc_json(&win, "mcp_server_set_port", json!({ "port": port_b }))
        .expect("switch to port_b succeeds despite sync warning");
    assert_eq!(switched["port"], json!(port_b));
    std::fs::remove_dir_all(&cfg_path).expect("rm cfg_path blocker");

    // 3. Stopped sync_client_config hits configured_port() fallback closure.
    app.state::<McpServerHandle>().stop();
    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .expect("tokio rt");
    rt.block_on(async {
        let backend = commands::AppHandleMcpControlBackend::new(app.handle().clone());
        let res = backend
            .sync_client_config(session::ToolProfile::WriterSub, false, true, None, None)
            .await
            .expect("stopped sync_client_config");
        assert_eq!(res["port"], json!(port_b));
    });
}

#[test]
fn mcp_server_commands_batch5_port_no_sync_write_errors_and_allowlist_edges() {
    use crate::mcp_server::tools::McpControlBackend;
    use tauri::Manager;

    let _gate = global_test_serial();
    let _vault_serial = crate::credential_vault::vault_test_serial();
    let _vault_guard = VaultStubGuard::install();
    let _home = EnvHomeGuard::with_temp_home("cmd-batch5");
    let (app, win, app_data_dir) =
        build_mcp_mock_app_with_isolated_data_dir(Duration::from_secs(2), "cmd-batch5");
    let _dir_cleanup = DirCleanup(app_data_dir.clone());
    let _stop = ServerStopGuard {
        app: app.handle().clone(),
    };

    let pick_free_port = || -> u16 {
        let l = std::net::TcpListener::bind(("127.0.0.1", 0)).expect("bind ephemeral");
        l.local_addr().expect("local addr").port()
    };
    let port_a = pick_free_port();
    let port_b = pick_free_port();
    let port_file = app_data_dir.join(MCP_SERVER_PORT_FILENAME);

    // 1. Stopped write_persisted_port failure (port_file is a directory)
    std::fs::create_dir_all(&port_file).expect("mkdir port_file blocker stopped");
    assert!(invoke_ipc_json(&win, "mcp_server_set_port", json!({ "port": port_a })).is_err());
    std::fs::remove_dir_all(&port_file).expect("rm port_file blocker stopped");

    // 2. Start on port_a, then same-port write_persisted_port failure
    app.state::<McpServerHandle>()
        .set_configured_port_memory(port_a);
    let started = invoke_ipc_json(&win, "mcp_server_start", json!({ "scope": "read" }))
        .expect("start on port_a");
    assert_eq!(started, json!(port_a));

    std::fs::create_dir_all(&port_file).expect("mkdir port_file blocker same-port");
    assert!(invoke_ipc_json(&win, "mcp_server_set_port", json!({ "port": port_a })).is_err());
    std::fs::remove_dir_all(&port_file).expect("rm port_file blocker same-port");

    // 3. Running switch with sync_antigravity = false via AppHandleMcpControlBackend
    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .expect("tokio rt");
    rt.block_on(async {
        let backend = commands::AppHandleMcpControlBackend::new(app.handle().clone());
        let res = backend
            .set_port(port_b, false)
            .await
            .expect("switch port with sync_antigravity=false");
        assert_eq!(res["port"], json!(port_b));
        assert_eq!(res["antigravityConfigSynced"], json!(false));
        tokio::time::sleep(Duration::from_millis(220)).await;
    });

    // 4. Clipper extension allowlist invalid ID rejected on remove; trusted root rejects system root
    assert!(invoke_ipc_json(
        &win,
        "mcp_clipper_allowed_extensions_remove",
        json!({ "extensionId": "not-a-valid-ext-id!" })
    )
    .is_err());
    #[cfg(windows)]
    let sys_root = r"C:\Windows";
    #[cfg(not(windows))]
    let sys_root = "/etc";
    assert!(invoke_ipc_json(
        &win,
        "trusted_workspace_roots_add",
        json!({ "path": sys_root })
    )
    .is_err());

    app.state::<McpServerHandle>().stop();
}

#[test]
fn issue_210_2_rotate_token_result_propagates_project_sync_warnings_without_dropping() {
    let status = McpTokenStatus {
        configured: true,
        prefix: "nb_".to_string(),
        masked_preview: "nb_***".to_string(),
        fingerprint: "1234abcd".to_string(),
        length: 32,
        profiles: None,
    };

    // 1) 全局同步成功但项目级有 warning -> 必须透传至 ide_sync_warning，绝不静默丢弃
    let res_proj_warn = commands::build_rotate_token_result_with_warnings(
        status.clone(),
        Ok(true),
        60,
        vec!["C:/book/.mcp.json".to_string()],
        vec!["C:/missing/.cursor/mcp.json: projectPath is not accessible".to_string()],
    );
    assert!(res_proj_warn.ide_config_synced);
    let warn_text = res_proj_warn
        .ide_sync_warning
        .as_deref()
        .expect("project sync warnings must surface in ide_sync_warning");
    assert!(
        warn_text.contains("C:/missing/.cursor/mcp.json"),
        "warning must include failing project path: {warn_text}"
    );

    // 2) 全局同步失败且项目级也有 warning -> 两者告警信息同时保留
    let res_both = commands::build_rotate_token_result_with_warnings(
        status.clone(),
        Err("global config locked".to_string()),
        60,
        Vec::new(),
        vec!["C:/book/.mcp.json: permission denied".to_string()],
    );
    let both_text = res_both
        .ide_sync_warning
        .as_deref()
        .expect("combined warning must be present");
    assert!(both_text.contains("global config locked"), "{both_text}");
    assert!(
        both_text.contains("C:/book/.mcp.json: permission denied"),
        "{both_text}"
    );

    // 3) 全局与项目全部成功无告警 -> ide_sync_warning 为 None
    let res_clean = commands::build_rotate_token_result_with_warnings(
        status,
        Ok(true),
        60,
        vec!["C:/book/.mcp.json".to_string()],
        Vec::new(),
    );
    assert!(res_clean.ide_config_synced);
    assert!(res_clean.ide_sync_warning.is_none());
}
