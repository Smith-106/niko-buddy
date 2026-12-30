// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

use super::*;

fn test_tokens_with_writer(writer: &str) -> auth::ProfileTokens {
    auth::ProfileTokens {
        writer_sub: writer.to_string(),
        reviewer: format!("{writer}-reviewer"),
        architect: format!("{writer}-architect"),
        full_legacy: format!("{writer}-full-legacy"),
    }
}

fn test_tokens() -> auth::ProfileTokens {
    test_tokens_with_writer("secret-token")
}

fn state(token: &str) -> Arc<ServerState> {
    Arc::new(ServerState {
        tokens: test_tokens_with_writer(token),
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
    })
}

fn req(method: &str, params: Option<Value>) -> JsonRpcRequest {
    JsonRpcRequest {
        jsonrpc: "2.0".into(),
        id: Some(json!(1)),
        method: method.into(),
        params,
    }
}

/// `tools/call` 返回的 content 文本里是紧凑单行 JSON（`serde_json::to_string`）的工具结果。
fn tool_payload(out: &Value) -> Value {
    let text = out["result"]["content"][0]["text"]
        .as_str()
        .expect("tool result text");
    serde_json::from_str(text).expect("app.status payload 必须是 JSON")
}

#[tokio::test]
async fn initialize_returns_server_info() {
    let out = dispatch(&state("t"), &req("initialize", None))
        .await
        .expect("has response");
    assert_eq!(out["result"]["serverInfo"]["name"], protocol::SERVER_NAME);
    assert!(out["result"]["capabilities"]["tools"].is_object());
}

#[tokio::test]
async fn tools_list_contains_read_only_tools() {
    let out = dispatch(&state("t"), &req("tools/list", None))
        .await
        .expect("has response");
    let names: Vec<&str> = out["result"]["tools"]
        .as_array()
        .expect("array")
        .iter()
        .map(|t| t["name"].as_str().unwrap_or(""))
        .collect();
    assert!(names.contains(&"app.info"));
    assert!(names.contains(&"chapter.read"));
    assert!(!names.contains(&"settings.manage"));

    let legacy_read = dispatch_as_with_profile(
        &state("t"),
        &req("tools/list", None),
        session::SessionScope::Read,
        session::ToolProfile::FullLegacy,
    )
    .await
    .expect("has response");
    let legacy_read_names: Vec<&str> = legacy_read["result"]["tools"]
        .as_array()
        .expect("array")
        .iter()
        .map(|t| t["name"].as_str().unwrap_or(""))
        .collect();
    assert!(legacy_read_names.contains(&"app.info"));
    assert!(!legacy_read_names.contains(&"settings.manage"));

    let legacy_settings = dispatch_as_with_profile(
        &state("t"),
        &req("tools/list", None),
        session::SessionScope::Settings,
        session::ToolProfile::FullLegacy,
    )
    .await
    .expect("has response");
    let legacy_settings_names: Vec<&str> = legacy_settings["result"]["tools"]
        .as_array()
        .expect("array")
        .iter()
        .map(|t| t["name"].as_str().unwrap_or(""))
        .collect();
    assert!(legacy_settings_names.contains(&"settings.manage"));
}

#[tokio::test]
async fn tools_call_unknown_tool_is_jsonrpc_error() {
    let out = dispatch(
        &state("t"),
        &req(
            "tools/call",
            Some(json!({"name": "nope.nope", "arguments": {}})),
        ),
    )
    .await
    .expect("has response");
    assert_eq!(out["error"]["code"], METHOD_NOT_FOUND);
    assert!(out["result"].is_null());
}

#[tokio::test]
async fn tools_call_ping_returns_content_block() {
    let out = dispatch(
        &state("t"),
        &req(
            "tools/call",
            Some(json!({"name": "app.ping", "arguments": {}})),
        ),
    )
    .await
    .expect("has response");
    assert_eq!(out["result"]["isError"], false);
    assert_eq!(out["result"]["content"][0]["type"], "text");
}

#[tokio::test]
async fn tools_call_app_status_reports_read_only() {
    let out = dispatch(
        &state("t"),
        &req(
            "tools/call",
            Some(json!({"name": "app.status", "arguments": {}})),
        ),
    )
    .await
    .expect("has response");
    assert_eq!(out["result"]["isError"], false);
    let text = out["result"]["content"][0]["text"].as_str().expect("text");
    assert!(!text.contains('\n'), "compact JSON 必须是单行: {text}");
    let parsed: Value = serde_json::from_str(text).expect("valid JSON");
    assert_eq!(parsed["readOnly"], json!(true), "{text}");
    // 默认 dispatch 没有声明调用方 → 最小权限 + writer-sub profile。
    assert_eq!(parsed["scope"], json!("read"), "{text}");
    assert_eq!(parsed["profile"], json!("writer-sub"), "{text}");
}

/// 五档 scope 各自正确，且请求局部 scope 不污染共享上下文。
#[tokio::test]
async fn app_status_reports_the_request_local_caller_scope() {
    let state = state("t");
    let cases = [
        (session::SessionScope::Read, true, "read"),
        (session::SessionScope::Settings, false, "settings"),
        (session::SessionScope::Project, false, "project"),
        (session::SessionScope::Auto, false, "auto"),
        (session::SessionScope::Full, false, "full"),
    ];
    for (caller, read_only, scope) in cases {
        let out = dispatch_as(
            &state,
            &req(
                "tools/call",
                Some(json!({"name": "app.status", "arguments": {}})),
            ),
            caller,
        )
        .await
        .expect("has response");
        let payload = tool_payload(&out);
        assert_eq!(
            payload["readOnly"],
            json!(read_only),
            "{caller:?}: {payload}"
        );
        assert_eq!(payload["scope"], json!(scope), "{caller:?}: {payload}");
        // 共享 ctx 是全局资源：任何一次请求都不能把自己的 scope 写回去。
        assert_eq!(
            state.ctx.caller_scope,
            session::SessionScope::Read,
            "{caller:?} 的请求 scope 污染了共享上下文"
        );
    }
    // 紧接着的默认（Read）请求仍然只读。
    let out = dispatch(
        &state,
        &req(
            "tools/call",
            Some(json!({"name": "app.status", "arguments": {}})),
        ),
    )
    .await
    .expect("has response");
    assert_eq!(tool_payload(&out)["readOnly"], json!(true));
}

#[tokio::test]
async fn tools_call_without_name_is_invalid_request() {
    let out = dispatch(&state("t"), &req("tools/call", Some(json!({}))))
        .await
        .expect("has response");
    assert_eq!(out["error"]["code"], INVALID_REQUEST);
}

#[tokio::test]
async fn settings_get_without_key_is_invalid_params() {
    // 参数缺失属协议层错误 → JSON-RPC error（不是 200 + isError）。
    // settings.get 经 legacy alias 路由至 settings.manage（需 Settings scope）。
    let out = dispatch_as_with_profile(
        &state("t"),
        &req(
            "tools/call",
            Some(json!({"name": "settings.get", "arguments": {}})),
        ),
        session::SessionScope::Settings,
        session::ToolProfile::FullLegacy,
    )
    .await
    .expect("has response");
    assert_eq!(out["error"]["code"], protocol::INVALID_PARAMS);
}

#[tokio::test]
async fn settings_list_without_app_is_business_error() {
    // 测试上下文无 AppHandle：工具应报内部错误并走 200 + isError，
    // 而不是 panic 或静默返回空值。
    let out = dispatch_as_with_profile(
        &state("t"),
        &req(
            "tools/call",
            Some(json!({"name": "settings.list", "arguments": {}})),
        ),
        session::SessionScope::Settings,
        session::ToolProfile::FullLegacy,
    )
    .await
    .expect("has response");
    assert_eq!(out["result"]["isError"], true);
}

#[tokio::test]
async fn unknown_method_is_method_not_found() {
    let out = dispatch(&state("t"), &req("nope/method", None))
        .await
        .expect("has response");
    assert_eq!(out["error"]["code"], METHOD_NOT_FOUND);
}

#[tokio::test]
async fn notification_gets_no_response() {
    let n = JsonRpcRequest {
        jsonrpc: "2.0".into(),
        id: None,
        method: "notifications/initialized".into(),
        params: None,
    };
    assert!(dispatch(&state("t"), &n).await.is_none());
}

#[test]
fn only_settings_set_carries_write_scope() {
    // P0 只读态由 scope 闸门保证，而不是靠"注册表里没有写工具"：
    // 所有疑似写工具必须声明 Settings / Project / Full scope，只读工具严格声明 Read。
    let reg = tools::build_registry();
    let write_like = contains_write_like_tool(&reg);
    assert!(
        write_like.contains(&"chapter.write"),
        "实际: {write_like:?}"
    );
    assert!(
        write_like.contains(&"outline.write"),
        "实际: {write_like:?}"
    );
    assert!(write_like.contains(&"canon.write"), "实际: {write_like:?}");
    assert!(write_like.contains(&"draft.patch"), "实际: {write_like:?}");
    assert!(
        write_like.contains(&"draft.record_review"),
        "实际: {write_like:?}"
    );
    for new_write in [
        "character.upsert",
        "world.upsert",
        "workflow.settle_arc",
        "rules.upsert",
        "planning.upsert",
        "ops.create_backup",
    ] {
        assert!(
            write_like.contains(&new_write),
            "WRITE_HINTS 必须命中 {new_write}，实际: {write_like:?}"
        );
    }
    assert_eq!(
        reg.required_scope("creative.book_analysis_write"),
        Some(session::SessionScope::Project)
    );
    assert!(reg
        .privileged_tools()
        .contains(&"creative.book_analysis_write"));
    for new_read in ["skills.read", "canon.query", "audit.read", "ops.read"] {
        assert!(
            !write_like.contains(&new_read),
            "WRITE_HINTS 不得误报只读工具 {new_read}，实际: {write_like:?}"
        );
        assert_eq!(
            reg.required_scope(new_read),
            Some(session::SessionScope::Read),
            "{new_read} 必须严格声明 Read scope"
        );
    }
    let privileged = reg.privileged_tools();
    for name in &write_like {
        assert!(privileged.contains(name), "{name} 名字像写却没声明权限");
    }
    assert_eq!(
        reg.required_scope("project.manage"),
        Some(session::SessionScope::Project),
        "project.manage 必须严格声明 Project scope"
    );
    assert!(
        privileged.contains(&"project.manage"),
        "project.manage 必须列入 privileged_tools"
    );
    assert_eq!(
        reg.required_scope("settings.manage"),
        Some(session::SessionScope::Settings)
    );
    assert!(privileged.contains(&"settings.manage"));
}

#[tokio::test]
async fn settings_set_is_rejected_for_read_scope_sessions() {
    // 最小权限：Read + FullLegacy 调写工具必须被拒，且错误要说清怎么开权限。
    let out = dispatch_as_with_profile(
        &state("t"),
        &req(
            "tools/call",
            Some(json!({"name": "settings.set", "arguments": {"key": "theme", "value": "dark"}})),
        ),
        session::SessionScope::Read,
        session::ToolProfile::FullLegacy,
    )
    .await
    .expect("has response");
    let result = &out["result"];
    assert_eq!(result["isError"], json!(true));
    let text = result["content"][0]["text"].as_str().unwrap_or_default();
    assert!(text.contains("权限不足"), "实际: {text}");
    assert!(text.contains("settings"), "实际: {text}");
}

#[tokio::test]
async fn settings_set_passes_the_gate_with_settings_scope() {
    // 有权限时不再被闸门拦，而是走到工具实现（此处无 AppHandle → 桥不可用）。
    let out = dispatch_as_with_profile(
        &state("t"),
        &req(
            "tools/call",
            Some(json!({"name": "settings.set", "arguments": {"key": "theme", "value": "dark"}})),
        ),
        session::SessionScope::Settings,
        session::ToolProfile::FullLegacy,
    )
    .await
    .expect("has response");
    let text = out["result"]["content"][0]["text"]
        .as_str()
        .unwrap_or_default();
    assert!(!text.contains("权限不足"), "不应被权限闸门拦截: {text}");
    assert!(text.contains("状态桥"), "应因缺少 AppHandle 失败: {text}");
}

/// P2：项目动作工具（含 legacy alias）在 Read / Settings 下必须全部被拒。
#[tokio::test]
async fn project_tools_are_rejected_below_project_scope() {
    let project_tools: [(&str, Value); 6] = [
        (
            "chapter.write",
            json!({"chapterName": "第一章", "content": "正文"}),
        ),
        (
            "project.manage",
            json!({"action": "create", "name": "book1", "parentDir": "C:/mock-ws"}),
        ),
        (
            "project.create",
            json!({"name": "book1", "parentDir": "C:/mock-ws"}),
        ),
        ("project.open", json!({"path": "C:/mock-ws/book1"})),
        ("project.switch", json!({"path": "C:/mock-ws/book2"})),
        ("workflow.settle_arc", json!({"action": "commit_phase"})),
    ];
    for caller in [session::SessionScope::Read, session::SessionScope::Settings] {
        for (name, args) in project_tools.clone() {
            let out = dispatch_as_with_profile(
                &state("t"),
                &req("tools/call", Some(json!({"name": name, "arguments": args}))),
                caller,
                session::ToolProfile::FullLegacy,
            )
            .await
            .expect("has response");
            let text = out["result"]["content"][0]["text"]
                .as_str()
                .unwrap_or_default();
            assert!(
                text.contains("权限不足"),
                "{name} 在 {caller:?} 下应被拒，实际: {text}"
            );
            assert!(
                text.contains("project"),
                "{name} 的拒绝信息应点出需要的 scope，实际: {text}"
            );
        }
    }
}

/// 只读会话不得因为新增项目工具而顺带拿到设置写权限，反之亦然。
#[tokio::test]
async fn settings_set_still_works_under_settings_scope_with_project_tools_present() {
    let out = dispatch_as_with_profile(
        &state("t"),
        &req(
            "tools/call",
            Some(json!({"name": "settings.set", "arguments": {"key": "theme", "value": "dark"}})),
        ),
        session::SessionScope::Settings,
        session::ToolProfile::FullLegacy,
    )
    .await
    .expect("has response");
    let text = out["result"]["content"][0]["text"]
        .as_str()
        .unwrap_or_default();
    assert!(
        !text.contains("权限不足"),
        "Settings 应能调 settings.set: {text}"
    );
    // 而 Project scope 不得顺带拿到设置写权限
    let out2 = dispatch_as_with_profile(
        &state("t"),
        &req(
            "tools/call",
            Some(json!({"name": "settings.set", "arguments": {"key": "theme", "value": "dark"}})),
        ),
        session::SessionScope::Project,
        session::ToolProfile::FullLegacy,
    )
    .await
    .expect("has response");
    let text2 = out2["result"]["content"][0]["text"]
        .as_str()
        .unwrap_or_default();
    assert!(
        text2.contains("权限不足"),
        "Project 不应顺带写设置: {text2}"
    );
}

/// Phase 3：物理删除的旧管线幽灵工具绝不再路由，统一返回 JSON-RPC METHOD_NOT_FOUND。
#[tokio::test]
async fn pipeline_run_chapter_rejects_invalid_arguments_before_starting() {
    for ghost in [
        "pipeline.run_chapter",
        "chapter.batch",
        "director.advance",
        "outline.generate",
        "export.run",
    ] {
        let out = dispatch_as_with_profile(
            &state("t"),
            &req("tools/call", Some(json!({"name": ghost, "arguments": {}}))),
            session::SessionScope::Project,
            session::ToolProfile::FullLegacy,
        )
        .await
        .expect("has response");
        assert_eq!(
            out["error"]["code"],
            json!(METHOD_NOT_FOUND),
            "已物理删除的幽灵工具 {ghost} 必须返回 METHOD_NOT_FOUND: {out}"
        );
    }
}

#[tokio::test]
async fn pipeline_status_and_gate_run_require_task_id() {
    for name in [
        "pipeline.status",
        "gate.run",
        "ops.status_dashboard",
        "context.inspect",
    ] {
        let out = dispatch_as_with_profile(
            &state("t"),
            &req("tools/call", Some(json!({"name": name, "arguments": {}}))),
            session::SessionScope::Project,
            session::ToolProfile::FullLegacy,
        )
        .await
        .expect("has response");
        assert_eq!(
            out["error"]["code"],
            json!(METHOD_NOT_FOUND),
            "已物理删除的幽灵工具 {name} 必须返回 METHOD_NOT_FOUND: {out}"
        );
    }
}

#[tokio::test]
async fn draft_write_tools_require_both_fields() {
    let cases: [(&str, Value, session::SessionScope); 2] = [
        (
            "chapter.write",
            json!({"content": "正文"}),
            session::SessionScope::Project,
        ),
        (
            "chapter.write",
            json!({"chapterName": "第一章"}),
            session::SessionScope::Project,
        ),
    ];
    for (name, args, caller) in cases {
        let out = dispatch_as_with_profile(
            &state("t"),
            &req("tools/call", Some(json!({"name": name, "arguments": args}))),
            caller,
            session::ToolProfile::FullLegacy,
        )
        .await
        .expect("has response");
        let text = out["error"]["message"].as_str().unwrap_or_default();
        assert!(
            text.contains("缺少") || text.contains("不能为空"),
            "{name} 缺参数应报错，实际: {text}"
        );
    }
    // Phase 3 已物理删除的直写/全局回滚工具必须返回 METHOD_NOT_FOUND
    for deleted in ["memory.write", "chapter.write_direct", "undo_last"] {
        let out = dispatch_as_with_profile(
            &state("t"),
            &req(
                "tools/call",
                Some(json!({"name": deleted, "arguments": {}})),
            ),
            session::SessionScope::Full,
            session::ToolProfile::FullLegacy,
        )
        .await
        .expect("has response");
        assert_eq!(out["error"]["code"], json!(METHOD_NOT_FOUND));
    }
}

/// P3：4 个 Full 正式提交工具在 full 以下必须全部被拒，且错误点出需要 full。
#[tokio::test]
async fn full_write_tools_are_rejected_below_full_scope() {
    let full_tools: [(&str, Value); 4] = [
        ("draft.accept", json!({"draftId": "d1"})),
        ("snapshot.commit", json!({"chapterNumber": 1})),
        ("chapter.commit_bundle", json!({"chapterNumber": 1})),
        ("canon.write", json!({"action": "ingest_episode"})),
    ];
    for caller in [
        session::SessionScope::Read,
        session::SessionScope::Settings,
        session::SessionScope::Project,
    ] {
        for (name, args) in full_tools.clone() {
            let out = dispatch_as_with_profile(
                &state("t"),
                &req("tools/call", Some(json!({"name": name, "arguments": args}))),
                caller,
                session::ToolProfile::FullLegacy,
            )
            .await
            .expect("has response");
            let text = out["result"]["content"][0]["text"]
                .as_str()
                .unwrap_or_default();
            assert!(
                text.contains("权限不足"),
                "{name} 在 {caller:?} 下应被拒，实际: {text}"
            );
            assert!(
                text.contains("full"),
                "{name} 的拒绝信息应点出需要 full，实际: {text}"
            );
        }
    }
}

/// P3：full 会话不被闸门拦（会因缺少 AppHandle 在桥这一层失败，说明已过闸门）。
#[tokio::test]
async fn full_scope_passes_the_gate() {
    let out = dispatch_as_with_profile(
        &state("t"),
        &req(
            "tools/call",
            Some(json!({"name": "snapshot.commit", "arguments": {"chapterNumber": 1}})),
        ),
        session::SessionScope::Full,
        session::ToolProfile::FullLegacy,
    )
    .await
    .expect("has response");
    let text = out["result"]["content"][0]["text"]
        .as_str()
        .unwrap_or_default();
    assert!(!text.contains("权限不足"), "不应被权限闸门拦截: {text}");
    assert!(text.contains("状态桥"), "应因缺少 AppHandle 失败: {text}");
}

#[tokio::test]
async fn read_tools_are_not_gated_by_scope() {
    // `tools/list` 按 (scope, profile) 过滤：
    // - Read + FullLegacy 包含 app.info、排除 settings.manage / mcp.admin；
    // - Settings + FullLegacy 同时包含 app.info 与 settings.manage / mcp.admin。
    let srv = state("t");
    let read_out = dispatch_as_with_profile(
        &srv,
        &req("tools/list", None),
        session::SessionScope::Read,
        session::ToolProfile::FullLegacy,
    )
    .await
    .expect("has response");
    let read_names: Vec<&str> = read_out["result"]["tools"]
        .as_array()
        .expect("array")
        .iter()
        .filter_map(|t| t["name"].as_str())
        .collect();
    assert!(read_names.contains(&"app.info"));
    assert!(!read_names.contains(&"settings.manage"));
    assert!(!read_names.contains(&"mcp.admin"));

    let settings_out = dispatch_as_with_profile(
        &srv,
        &req("tools/list", None),
        session::SessionScope::Settings,
        session::ToolProfile::FullLegacy,
    )
    .await
    .expect("has response");
    let settings_names: Vec<&str> = settings_out["result"]["tools"]
        .as_array()
        .expect("array")
        .iter()
        .filter_map(|t| t["name"].as_str())
        .collect();
    assert!(settings_names.contains(&"app.info"));
    assert!(settings_names.contains(&"settings.manage"));
    assert!(settings_names.contains(&"mcp.admin"));
}

// ── 端到端：真起监听、真发 HTTP ────────────────────────────────────────

async fn start_test_server() -> RunningServer {
    let state = ServerState {
        tokens: test_tokens(),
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
    };
    serve(state, 0).await.expect("start")
}

/// 经真实 HTTP 入口握一次手，拿到服务端下发的会话 id。
async fn http_initialize(server: &RunningServer) -> String {
    let url = format!("http://127.0.0.1:{}/mcp", server.port);
    let resp = reqwest::Client::new()
        .post(&url)
        .bearer_auth("secret-token")
        .body(r#"{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}"#)
        .send()
        .await
        .expect("initialize");
    assert_eq!(resp.status(), 200);
    resp.headers()
        .get("mcp-session-id")
        .and_then(|v| v.to_str().ok())
        .expect("initialize 必须下发 Mcp-Session-Id")
        .to_string()
}

/// 经真实 HTTP 入口调 `app.status`（`sid` 即请求头 `Mcp-Session-Id`）。
async fn http_app_status(server: &RunningServer, sid: Option<&str>) -> Value {
    let url = format!("http://127.0.0.1:{}/mcp", server.port);
    let mut request = reqwest::Client::new()
        .post(&url)
        .bearer_auth("secret-token")
        .body(
            json!({
                "jsonrpc": "2.0",
                "id": 2,
                "method": "tools/call",
                "params": { "name": "app.status", "arguments": {} }
            })
            .to_string(),
        );
    if let Some(sid) = sid {
        request = request.header("mcp-session-id", sid);
    }
    let resp = request.send().await.expect("tools/call");
    assert_eq!(resp.status(), 200);
    let body: Value = resp.json().await.expect("json");
    tool_payload(&body)
}

/// HTTP 入口读的是注册表里的**有效** scope：逐会话 grant / revoke 必须
/// 真的让 `app.status` 变档，而另一个会话不得被连带升级。
#[tokio::test]
async fn http_app_status_tracks_per_session_grants() {
    let server = start_test_server().await;
    let sid_a = http_initialize(&server).await;
    let sid_b = http_initialize(&server).await;

    let payload = http_app_status(&server, Some(&sid_a)).await;
    assert_eq!(
        payload["readOnly"],
        json!(true),
        "新会话继承的仍是 Read: {payload}"
    );
    assert_eq!(payload["scope"], json!("read"), "{payload}");

    // 逐会话授予 auto：只有被授予的那个会话看到 readOnly=false。
    assert!(
        server.state.sessions.grant_auto(&sid_a),
        "会话表里应有刚握手的会话"
    );
    let payload = http_app_status(&server, Some(&sid_a)).await;
    assert_eq!(payload["readOnly"], json!(false), "{payload}");
    assert_eq!(payload["scope"], json!("auto"), "{payload}");

    let other = http_app_status(&server, Some(&sid_b)).await;
    assert_eq!(
        other["readOnly"],
        json!(true),
        "第二会话不得被连带升级: {other}"
    );
    assert_eq!(other["scope"], json!("read"), "{other}");

    // 叠加 full 以 full 为准；吊销 full 回落 auto；再吊销 auto 回只读。
    assert!(server.state.sessions.grant_full(&sid_a));
    let payload = http_app_status(&server, Some(&sid_a)).await;
    assert_eq!(payload["readOnly"], json!(false), "{payload}");
    assert_eq!(payload["scope"], json!("full"), "{payload}");

    assert!(server.state.sessions.revoke_full(&sid_a));
    let payload = http_app_status(&server, Some(&sid_a)).await;
    assert_eq!(
        payload["scope"],
        json!("auto"),
        "吊销 full 应回落 auto: {payload}"
    );

    assert!(server.state.sessions.revoke_auto(&sid_a));
    let payload = http_app_status(&server, Some(&sid_a)).await;
    assert_eq!(payload["readOnly"], json!(true), "{payload}");
    assert_eq!(payload["scope"], json!("read"), "{payload}");

    server.stop();
}

/// 缺失 / 空白 / 未知 / 已删除 session id 一律 fail-closed（401/404，不隐式创建、不降级放行）。
#[tokio::test]
async fn http_non_initialize_missing_or_unknown_session_fails_closed() {
    let server = start_test_server().await;
    let url = format!("http://127.0.0.1:{}/mcp", server.port);
    let client = reqwest::Client::new();

    let body = json!({
        "jsonrpc": "2.0",
        "id": 2,
        "method": "tools/call",
        "params": { "name": "app.status", "arguments": {} }
    })
    .to_string();

    let missing = client
        .post(&url)
        .bearer_auth("secret-token")
        .body(body.clone())
        .send()
        .await
        .expect("missing sid");
    assert_eq!(
        missing.status(),
        401,
        "missing Mcp-Session-Id must fail closed with 401"
    );

    let blank = client
        .post(&url)
        .bearer_auth("secret-token")
        .header("mcp-session-id", "   ")
        .body(body.clone())
        .send()
        .await
        .expect("blank sid");
    assert_eq!(
        blank.status(),
        401,
        "blank Mcp-Session-Id must fail closed with 401"
    );

    let unknown = client
        .post(&url)
        .bearer_auth("secret-token")
        .header("mcp-session-id", "no-such-session")
        .body(body)
        .send()
        .await
        .expect("unknown sid");
    assert_eq!(
        unknown.status(),
        404,
        "unknown Mcp-Session-Id must fail closed with 404"
    );
    assert_eq!(
        server.state.sessions.len(),
        0,
        "未知 session id 不得被隐式创建"
    );

    let sid = http_initialize(&server).await;
    let del = client
        .delete(&url)
        .bearer_auth("secret-token")
        .header("mcp-session-id", &sid)
        .send()
        .await
        .expect("delete sid");
    assert_eq!(del.status(), 204);

    let reused = client
        .post(&url)
        .bearer_auth("secret-token")
        .header("mcp-session-id", &sid)
        .body(r#"{"jsonrpc":"2.0","id":3,"method":"ping"}"#)
        .send()
        .await
        .expect("reused deleted sid");
    assert_eq!(
        reused.status(),
        404,
        "deleted Mcp-Session-Id must return 404"
    );
    assert_eq!(server.state.sessions.len(), 0);

    server.stop();
}

#[tokio::test]
async fn server_rejects_missing_token() {
    let server = start_test_server().await;
    let url = format!("http://127.0.0.1:{}/mcp", server.port);
    let resp = reqwest::Client::new()
        .post(&url)
        .body(r#"{"jsonrpc":"2.0","id":1,"method":"ping"}"#)
        .send()
        .await
        .expect("request");
    assert_eq!(resp.status(), 401);
    server.stop();
}

#[tokio::test]
async fn server_rejects_wrong_token() {
    let server = start_test_server().await;
    let url = format!("http://127.0.0.1:{}/mcp", server.port);
    let resp = reqwest::Client::new()
        .post(&url)
        .bearer_auth("wrong")
        .body(r#"{"jsonrpc":"2.0","id":1,"method":"ping"}"#)
        .send()
        .await
        .expect("request");
    assert_eq!(resp.status(), 401);
    server.stop();
}

#[tokio::test]
async fn server_serves_tools_list_with_valid_token() {
    let server = start_test_server().await;
    let sid = http_initialize(&server).await;
    let url = format!("http://127.0.0.1:{}/mcp", server.port);
    let resp = reqwest::Client::new()
        .post(&url)
        .bearer_auth("secret-token")
        .header("mcp-session-id", &sid)
        .body(r#"{"jsonrpc":"2.0","id":1,"method":"tools/list"}"#)
        .send()
        .await
        .expect("request");
    assert_eq!(resp.status(), 200);
    let body: Value = resp.json().await.expect("json");
    assert_eq!(body["result"]["tools"][0]["name"], "app.info");
    server.stop();
}

#[tokio::test]
async fn server_returns_202_for_notification() {
    let server = start_test_server().await;
    let url = format!("http://127.0.0.1:{}/mcp", server.port);
    let client = reqwest::Client::new();

    let missing = client
        .post(&url)
        .bearer_auth("secret-token")
        .body(r#"{"jsonrpc":"2.0","method":"notifications/initialized"}"#)
        .send()
        .await
        .expect("notification without session");
    assert_eq!(missing.status(), 401);

    let sid = http_initialize(&server).await;
    let resp = client
        .post(&url)
        .bearer_auth("secret-token")
        .header("mcp-session-id", &sid)
        .body(r#"{"jsonrpc":"2.0","method":"notifications/initialized"}"#)
        .send()
        .await
        .expect("request");
    assert_eq!(resp.status(), 202);
    server.stop();
}

#[tokio::test]
async fn initialize_issues_session_header_and_registers_session() {
    let server = start_test_server().await;
    let url = format!("http://127.0.0.1:{}/mcp", server.port);
    let resp = reqwest::Client::new()
        .post(&url)
        .bearer_auth("secret-token")
        .body(r#"{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}"#)
        .send()
        .await
        .expect("request");
    assert_eq!(resp.status(), 200);
    let sid = resp
        .headers()
        .get("mcp-session-id")
        .and_then(|v| v.to_str().ok())
        .expect("initialize 必须下发 Mcp-Session-Id")
        .to_string();
    let sessions = server.sessions();
    assert_eq!(sessions.len(), 1);
    assert_eq!(sessions[0].id, sid);
    assert_eq!(sessions[0].scope, session::SessionScope::Read);
    assert_eq!(sessions[0].profile, session::ToolProfile::WriterSub);
    server.stop();
}

#[tokio::test]
async fn stop_clears_sessions() {
    let server = start_test_server().await;
    let url = format!("http://127.0.0.1:{}/mcp", server.port);
    reqwest::Client::new()
        .post(&url)
        .bearer_auth("secret-token")
        .body(r#"{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}"#)
        .send()
        .await
        .expect("request");
    assert_eq!(server.sessions().len(), 1);
    server.stop();
    // 监听一停，已握手会话就不该继续显示为「连着」。
    assert_eq!(server.sessions().len(), 0);
}

#[tokio::test]
async fn stop_releases_the_port() {
    let server = start_test_server().await;
    let port = server.port;
    server.stop();
    tokio::time::sleep(std::time::Duration::from_millis(150)).await;
    let rebound = tokio::net::TcpListener::bind(("127.0.0.1", port)).await;
    assert!(rebound.is_ok(), "stop() 必须真正释放端口");
}

#[tokio::test]
async fn server_rejects_disallowed_host_and_origin_before_auth_with_403() {
    let server = start_test_server().await;
    let url = format!("http://127.0.0.1:{}/mcp", server.port);
    let wrong_port = if server.port == u16::MAX {
        server.port - 1
    } else {
        server.port + 1
    };
    let client = reqwest::Client::new();

    // 非法 Host（即使不带 token，也必须在鉴权之前返回 403 而非 401）。
    for bad_host in [
        "evil.com".to_string(),
        format!("evil.com:{}", server.port),
        format!("127.0.0.1.evil.com:{}", server.port),
        format!("127.0.0.1:{wrong_port}"),
        format!("localhost:{wrong_port}"),
        format!("[::1]:{wrong_port}"),
        "127.0.0.1:99999".to_string(),
    ] {
        let resp = client
            .post(&url)
            .header(reqwest::header::HOST, &bad_host)
            .body(r#"{"jsonrpc":"2.0","id":1,"method":"ping"}"#)
            .send()
            .await
            .expect("request");
        assert_eq!(
            resp.status(),
            403,
            "非法 Host `{bad_host}` 必须在鉴权前返回 403"
        );
    }

    // 非法 Origin（即使不带 token，也必须在鉴权之前返回 403 而非 401）。
    for bad_origin in [
        "https://evil.com",
        "http://evil.com:45871",
        "http://localhost.evil.com",
        "http://127.0.0.1@evil.com",
        "http://tauri.localhost.evil.com",
        "null",
        "file:///tmp/index.html",
    ] {
        let resp = client
            .post(&url)
            .header(reqwest::header::ORIGIN, bad_origin)
            .body(r#"{"jsonrpc":"2.0","id":1,"method":"ping"}"#)
            .send()
            .await
            .expect("request");
        assert_eq!(
            resp.status(),
            403,
            "非法 Origin `{bad_origin}` 必须在鉴权前返回 403"
        );
    }

    // 合法 Host 变体（含无端口与匹配端口的回环地址）与已握手会话带合法 token 必须放行 200。
    let sid = http_initialize(&server).await;
    for ok_host in [
        format!("127.0.0.1:{}", server.port),
        format!("localhost:{}", server.port),
        format!("LOCALHOST:{}", server.port),
        format!("[::1]:{}", server.port),
        "127.0.0.1".to_string(),
        "localhost".to_string(),
        "[::1]".to_string(),
    ] {
        let resp = client
            .post(&url)
            .header(reqwest::header::HOST, &ok_host)
            .header("mcp-session-id", &sid)
            .bearer_auth("secret-token")
            .body(r#"{"jsonrpc":"2.0","id":1,"method":"ping"}"#)
            .send()
            .await
            .expect("request");
        assert_eq!(resp.status(), 200, "合法 Host `{ok_host}` 应放行");
    }

    // 合法 Origin（回环与 Tauri WebView 源）与已握手会话带合法 token 必须放行 200。
    for ok_origin in [
        "http://127.0.0.1:1420",
        "http://localhost:2420",
        "https://[::1]:8443",
        "tauri://localhost",
        "http://tauri.localhost",
        "https://tauri.localhost",
    ] {
        let resp = client
            .post(&url)
            .header(reqwest::header::ORIGIN, ok_origin)
            .header("mcp-session-id", &sid)
            .bearer_auth("secret-token")
            .body(r#"{"jsonrpc":"2.0","id":1,"method":"ping"}"#)
            .send()
            .await
            .expect("request");
        assert_eq!(resp.status(), 200, "合法 Origin `{ok_origin}` 应放行");
    }

    // state.port == 0 时允许任意合法 u16 端口，仍拒绝非回环与越界端口。
    let mut headers = HeaderMap::new();
    headers.insert(axum::http::header::HOST, "localhost:12345".parse().unwrap());
    assert!(is_allowed_host(&headers, 0));
    headers.insert(axum::http::header::HOST, "localhost:99999".parse().unwrap());
    assert!(!is_allowed_host(&headers, 0));
    headers.remove(axum::http::header::HOST);
    assert!(!is_allowed_host(&headers, 0));

    server.stop();
}

#[tokio::test]
async fn handle_stop_stops_running_server() {
    let server = start_test_server().await;
    let port = server.port;
    let handle = McpServerHandle::default();
    handle.replace(Some(server));
    assert_eq!(handle.port(), Some(port));

    handle.stop();
    assert_eq!(handle.port(), None);
    tokio::time::sleep(std::time::Duration::from_millis(150)).await;
    let rebound = tokio::net::TcpListener::bind(("127.0.0.1", port)).await;
    assert!(rebound.is_ok(), "McpServerHandle::stop() 必须释放端口");
}

#[tokio::test]
async fn server_rejects_body_exceeding_4_mib_with_413() {
    let server = start_test_server().await;
    let url = format!("http://127.0.0.1:{}/mcp", server.port);
    let oversized = vec![b'a'; MAX_BODY_BYTES + 128];
    let resp = reqwest::Client::new()
        .post(&url)
        .bearer_auth("secret-token")
        .body(oversized)
        .send()
        .await
        .expect("request");
    assert_eq!(resp.status(), 413, "超过 4 MiB 的请求体必须返回 413");
    server.stop();
}

#[tokio::test]
async fn server_rate_limits_auth_failures_and_sliding_window_with_429() {
    // 1) 连续鉴权失败触发指数退避 429 + Retry-After
    let server = start_test_server().await;
    let url = format!("http://127.0.0.1:{}/mcp", server.port);
    let client = reqwest::Client::new();
    for i in 1..AUTH_FAIL_BACKOFF_THRESHOLD {
        let resp = client
            .post(&url)
            .bearer_auth("wrong-token")
            .body(r#"{"jsonrpc":"2.0","id":1,"method":"ping"}"#)
            .send()
            .await
            .expect("request");
        assert_eq!(resp.status(), 401, "第 {i} 次失败应返回 401");
    }
    let resp_backoff = client
        .post(&url)
        .bearer_auth("wrong-token")
        .body(r#"{"jsonrpc":"2.0","id":1,"method":"ping"}"#)
        .send()
        .await
        .expect("request");
    assert_eq!(resp_backoff.status(), 429, "达到阈值后必须返回 429");
    assert!(resp_backoff.headers().get("retry-after").is_some());

    // 冷却期内继续使用错误 token 仍必须被 429 指数退避挡住（且明确返回鉴权失败错误）。
    let resp_wrong_during_cooldown = client
        .post(&url)
        .bearer_auth("wrong-token")
        .body(r#"{"jsonrpc":"2.0","id":1,"method":"ping"}"#)
        .send()
        .await
        .expect("request");
    assert_eq!(resp_wrong_during_cooldown.status(), 429);
    let wrong_body: serde_json::Value = resp_wrong_during_cooldown.json().await.expect("json");
    assert_eq!(wrong_body["error"], "too many authentication failures");

    // 冷却期内持有合法 244-bit Bearer Token 的外部客户端绝不可被同机过期客户端 401 连坐封锁，
    // 必须能够正常 initialize 与 DELETE 会话。
    let resp_valid_during_cooldown = client
        .post(&url)
        .bearer_auth("secret-token")
        .body(r#"{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18"}}"#)
        .send()
        .await
        .expect("request");
    assert_eq!(
        resp_valid_during_cooldown.status(),
        200,
        "合法外部客户端不得被其他过期客户端的 401 退避连坐 429"
    );
    let sid_valid = resp_valid_during_cooldown
        .headers()
        .get("mcp-session-id")
        .expect("session id")
        .to_str()
        .unwrap()
        .to_string();
    let del_valid = client
        .delete(&url)
        .bearer_auth("secret-token")
        .header("mcp-session-id", &sid_valid)
        .send()
        .await
        .expect("delete");
    assert_eq!(del_valid.status(), 204);

    // Issue #113/#89：合法外部请求放行后立即清理 ext:global 活跃退避，后续单次错误 token 重新返回 401 而非卡死旧 429。
    let resp_wrong_after_valid = client
        .post(&url)
        .bearer_auth("wrong-token")
        .body(r#"{"jsonrpc":"2.0","id":1,"method":"ping"}"#)
        .send()
        .await
        .expect("request");
    assert_eq!(resp_wrong_after_valid.status(), 401);
    server.stop();

    // 2) 已鉴权本地并发高频请求彻底不限流（永不返回 429）；未鉴权请求超窗仍返回 429 + Retry-After
    let tight_state = ServerState {
        tokens: test_tokens(),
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
        rate_limiter: RateLimiter::new(Duration::from_secs(60), 3),
    };
    let tight_server = serve(tight_state, 0).await.expect("start tight server");
    let tight_sid = tight_server
        .state
        .sessions
        .create(session::SessionScope::Read);
    let tight_url = format!("http://127.0.0.1:{}/mcp", tight_server.port);
    for _ in 0..12 {
        let resp = client
            .post(&tight_url)
            .bearer_auth("secret-token")
            .header("mcp-session-id", &tight_sid)
            .body(r#"{"jsonrpc":"2.0","id":1,"method":"ping"}"#)
            .send()
            .await
            .expect("request");
        assert_eq!(resp.status(), 200, "已鉴权本地请求绝不应触发 429 限流");
    }
    for _ in 0..3 {
        let resp = client
            .post(&tight_url)
            .bearer_auth("wrong-token")
            .body(r#"{"jsonrpc":"2.0","id":1,"method":"ping"}"#)
            .send()
            .await
            .expect("unauth request");
        assert_eq!(resp.status(), 401);
    }
    let limited = client
        .post(&tight_url)
        .bearer_auth("wrong-token")
        .body(r#"{"jsonrpc":"2.0","id":1,"method":"ping"}"#)
        .send()
        .await
        .expect("unauth limited request");
    assert_eq!(
        limited.status(),
        429,
        "未鉴权请求超过滑动窗口上限仍必须返回 429"
    );
    assert!(limited.headers().get("retry-after").is_some());
    // 即使未鉴权滑动窗口已打满，合法 Bearer 请求依然立即 200 放行
    let still_ok = client
        .post(&tight_url)
        .bearer_auth("secret-token")
        .header("mcp-session-id", &tight_sid)
        .body(r#"{"jsonrpc":"2.0","id":1,"method":"ping"}"#)
        .send()
        .await
        .expect("valid request during unauth flood");
    assert_eq!(still_ok.status(), 200);
    tight_server.stop();
}

#[tokio::test]
async fn handle_port_and_scope_recover_from_poisoned_mutex() {
    let server = start_test_server().await;
    let expected_port = server.port;
    let expected_scope = server.state.granted_scope;
    let handle = Arc::new(McpServerHandle::default());
    handle.replace(Some(server));

    let poisoned = Arc::clone(&handle);
    let _ = std::thread::spawn(move || {
        let _guard = poisoned.inner.lock().unwrap();
        panic!("intentional poison for McpServerHandle::inner");
    })
    .join();

    assert!(handle.inner.is_poisoned());
    assert_eq!(handle.port(), Some(expected_port));
    assert_eq!(handle.scope(), Some(expected_scope));
    handle.stop();
}

#[tokio::test]
async fn streamable_http_post_delete_and_get_405_for_antigravity_mcp() {
    let server = start_test_server().await;
    let url = format!("http://127.0.0.1:{}/mcp", server.port);
    let client = reqwest::Client::new();

    // 1) Antigravity Streamable HTTP 客户端握手（Accept 同时声明 json 与 event-stream）
    let init_resp = client
        .post(&url)
        .bearer_auth("secret-token")
        .header("accept", "application/json, text/event-stream")
        .header("content-type", "application/json")
        .body(r#"{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18"}}"#)
        .send()
        .await
        .expect("init post");
    assert_eq!(init_resp.status(), 200);
    let sid = init_resp
        .headers()
        .get("mcp-session-id")
        .and_then(|v| v.to_str().ok())
        .expect("mcp-session-id header")
        .to_string();
    assert_eq!(server.sessions().len(), 1);

    // 2) GET /mcp 无独立 SSE 流时返回标准 405 Method Not Allowed
    let get_resp = client
        .get(&url)
        .bearer_auth("secret-token")
        .header("accept", "text/event-stream")
        .send()
        .await
        .expect("get probe");
    assert_eq!(get_resp.status(), 405);

    // 3) DELETE /mcp 无鉴权必须被 401 拒绝且保留会话
    let unauth_del = client
        .delete(&url)
        .header("mcp-session-id", &sid)
        .send()
        .await
        .expect("unauth delete");
    assert_eq!(unauth_del.status(), 401);
    assert_eq!(server.sessions().len(), 1);

    // 4) DELETE /mcp 携带正确 Bearer + Mcp-Session-Id 返回 204 并清理会话
    let del_resp = client
        .delete(&url)
        .bearer_auth("secret-token")
        .header("mcp-session-id", &sid)
        .send()
        .await
        .expect("auth delete");
    assert_eq!(del_resp.status(), 204);
    assert!(server.sessions().is_empty());

    server.stop();
}

#[tokio::test]
async fn initialize_captures_and_sanitizes_client_info() {
    let server = start_test_server().await;
    let url = format!("http://127.0.0.1:{}/mcp", server.port);
    let client = reqwest::Client::new();

    // 含控制字符、超长名字与超长版本（含多字节 UTF-8），必须安全剥离并截断至 128 / 64 字符。
    let long_name = format!("  \r\n\t{}\x00\x1f  ", "甲".repeat(140));
    let long_version = format!("\n\x07{}\r\n", "v".repeat(80));
    let body = json!({
        "jsonrpc": "2.0",
        "id": 1,
        "method": "initialize",
        "params": {
            "protocolVersion": "2025-06-18",
            "clientInfo": {
                "name": long_name,
                "version": long_version
            }
        }
    });
    let resp = client
        .post(&url)
        .bearer_auth("secret-token")
        .body(body.to_string())
        .send()
        .await
        .expect("init with clientInfo");
    assert_eq!(resp.status(), 200);
    let sid = resp
        .headers()
        .get("mcp-session-id")
        .and_then(|v| v.to_str().ok())
        .expect("mcp-session-id")
        .to_string();

    // 仅含控制字符与空白时应归一化为 None。
    let blank_body = json!({
        "jsonrpc": "2.0",
        "id": 2,
        "method": "initialize",
        "params": {
            "clientInfo": {
                "name": "\x00\r\n   ",
                "version": "\t\x1b"
            }
        }
    });
    let blank_resp = client
        .post(&url)
        .bearer_auth("secret-token")
        .body(blank_body.to_string())
        .send()
        .await
        .expect("init blank clientInfo");
    assert_eq!(blank_resp.status(), 200);
    let blank_sid = blank_resp
        .headers()
        .get("mcp-session-id")
        .and_then(|v| v.to_str().ok())
        .expect("blank mcp-session-id")
        .to_string();

    let sessions = server.sessions();
    let first = sessions
        .iter()
        .find(|s| s.id == sid)
        .expect("first session");
    assert_eq!(
        first.client_name.as_deref(),
        Some("甲".repeat(MAX_CLIENT_INFO_NAME_CHARS).as_str())
    );
    assert_eq!(
        first.client_version.as_deref(),
        Some("v".repeat(MAX_CLIENT_INFO_VERSION_CHARS).as_str())
    );
    assert!(first
        .client_name
        .as_deref()
        .unwrap()
        .chars()
        .all(|c| !c.is_control()));
    assert!(first
        .client_version
        .as_deref()
        .unwrap()
        .chars()
        .all(|c| !c.is_control()));

    let second = sessions
        .iter()
        .find(|s| s.id == blank_sid)
        .expect("second session");
    assert_eq!(second.client_name, None);
    assert_eq!(second.client_version, None);

    server.stop();
}

#[tokio::test]
async fn running_connection_info_with_scope_delegates_and_recovers_from_poison() {
    let handle = Arc::new(McpServerHandle::default());
    assert_eq!(handle.running_connection_info_with_scope(), None);
    assert_eq!(handle.running_connection_info(), None);

    let project_state = ServerState {
        tokens: test_tokens_with_writer("scoped-secret"),
        port: 0,
        registry: Arc::new(tools::build_registry()),
        ctx: Arc::new(ToolContext::for_test()),
        sessions: Arc::new(session::SessionRegistry::new()),
        trusted_workspaces: Arc::new(trusted_workspaces::TrustedWorkspacesStore::in_memory()),
        granted_scope: session::SessionScope::Project,
        previous_tokens: None,
        live_tokens: std::sync::RwLock::new(None),
        embedded_channel_secret: String::new(),
        revoked: std::sync::atomic::AtomicBool::new(false),
        rate_limiter: RateLimiter::default_policy(),
    };
    let server = serve(project_state, 0).await.expect("start scoped server");
    let port = server.port;
    handle.replace(Some(server));

    assert_eq!(
        handle.running_connection_info_with_scope(),
        Some((
            port,
            "scoped-secret".to_string(),
            session::SessionScope::Project
        ))
    );
    assert_eq!(
        handle.running_connection_info(),
        Some((port, "scoped-secret".to_string()))
    );

    let poisoned = Arc::clone(&handle);
    let _ = std::thread::spawn(move || {
        let _guard = poisoned.inner.lock().unwrap();
        panic!("intentional poison for running_connection_info_with_scope");
    })
    .join();
    assert!(handle.inner.is_poisoned());
    assert_eq!(
        handle.running_connection_info_with_scope(),
        Some((
            port,
            "scoped-secret".to_string(),
            session::SessionScope::Project
        ))
    );
    assert_eq!(
        handle.running_connection_info(),
        Some((port, "scoped-secret".to_string()))
    );

    handle.stop();
    assert_eq!(handle.running_connection_info_with_scope(), None);
}

#[tokio::test]
async fn local_mcp_binding_tracks_generation_redacts_debug_and_recovers_from_poison() {
    let handle = Arc::new(McpServerHandle::default());
    assert_eq!(handle.running_binding_fingerprint().await, None);
    assert_eq!(handle.running_connection_info_with_binding().await, None);

    let tokens_1 = test_tokens_with_writer("super-secret-bearer-token-v1");
    let state_1 = ServerState {
        tokens: tokens_1.clone(),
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
    };
    let server_1 = serve(state_1, 0).await.expect("start server 1");
    let port_1 = server_1.port;
    handle.replace(Some(server_1));

    let binding_1 = handle
        .running_binding_fingerprint()
        .await
        .expect("binding 1");
    assert_eq!(binding_1.port, port_1);
    assert_eq!(binding_1.scope, session::SessionScope::Read);
    assert_eq!(binding_1.generation, 1);
    assert_eq!(binding_1.token_fingerprint, tokens_1.combined_fingerprint());
    assert_eq!(binding_1.token_fingerprint.len(), 64);
    for (_, raw_tok) in tokens_1.entries() {
        assert_ne!(binding_1.token_fingerprint, raw_tok);
    }

    // Debug 输出必须脱敏：严禁泄露任何明文 token 或完整 SHA-256 指纹。
    let debug_str = format!("{binding_1:?}");
    assert!(debug_str.contains("<redacted>"), "{debug_str}");
    for (_, raw_tok) in tokens_1.entries() {
        assert!(!debug_str.contains(raw_tok), "{debug_str}");
    }
    assert!(
        !debug_str.contains(&binding_1.token_fingerprint),
        "{debug_str}"
    );

    let conn_1 = handle
        .running_connection_info_with_binding()
        .await
        .expect("conn info 1");
    assert_eq!(
        conn_1,
        (port_1, tokens_1.writer_sub.clone(), binding_1.clone())
    );
    for profile in ToolProfile::ALL {
        let scoped_conn = handle
            .running_connection_info_with_binding_for_profile(profile)
            .await
            .expect("scoped conn info");
        assert_eq!(
            scoped_conn,
            (
                port_1,
                tokens_1.token_for(profile).to_string(),
                binding_1.clone()
            )
        );
    }

    // 重启（即使 token 与 scope 相同）必须单调递增 generation。
    let state_2 = ServerState {
        tokens: tokens_1.clone(),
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
    };
    let server_2 = serve(state_2, 0).await.expect("start server 2");
    handle.replace(Some(server_2));
    let binding_2 = handle
        .running_binding_fingerprint()
        .await
        .expect("binding 2");
    assert_eq!(binding_2.generation, 2);
    assert_ne!(binding_1, binding_2);

    // 停服后返回 None；再次启动继续单调递增至 3，且仅变更单个 profile token 也会改变 combined token_fingerprint。
    handle.stop();
    assert_eq!(handle.running_binding_fingerprint().await, None);

    let mut tokens_3 = tokens_1.clone();
    tokens_3.reviewer = "rotated-reviewer-bearer-token-v3".to_string();
    let state_3 = ServerState {
        tokens: tokens_3,
        port: 0,
        registry: Arc::new(tools::build_registry()),
        ctx: Arc::new(ToolContext::for_test()),
        sessions: Arc::new(session::SessionRegistry::new()),
        trusted_workspaces: Arc::new(trusted_workspaces::TrustedWorkspacesStore::in_memory()),
        granted_scope: session::SessionScope::Project,
        previous_tokens: None,
        live_tokens: std::sync::RwLock::new(None),
        embedded_channel_secret: String::new(),
        revoked: std::sync::atomic::AtomicBool::new(false),
        rate_limiter: RateLimiter::default_policy(),
    };
    let server_3 = serve(state_3, 0).await.expect("start server 3");
    handle.replace(Some(server_3));
    let binding_3 = handle
        .running_binding_fingerprint()
        .await
        .expect("binding 3");
    assert_eq!(binding_3.generation, 3);
    assert_eq!(binding_3.scope, session::SessionScope::Project);
    assert_ne!(binding_3.token_fingerprint, binding_1.token_fingerprint);

    // Mutex 投毒后仍能安全恢复，不 panic。
    let poisoned = Arc::clone(&handle);
    let _ = std::thread::spawn(move || {
        let _guard = poisoned.inner.lock().unwrap();
        panic!("intentional poison for LocalMcpBinding");
    })
    .join();
    assert!(handle.inner.is_poisoned());
    assert_eq!(
        handle.running_binding_fingerprint().await,
        Some(binding_3.clone())
    );

    handle.stop();
}

/// 注册表驱动的 P2/P3 全量权限矩阵测试：
/// - 遍历注册表中所有工具 × 全部 5 档 scope，验证拒绝边界与放行边界零漂移；
/// - 显式验证 `Auto` 被所有 `Full` 专属工具拒绝；
/// - 显式验证 `outline.write` 需 `Project` 且拒 `Read`/`Settings`；
/// - 显式验证 `context.prepare_write` 与 `director.check` 在 `Read` 下过闸门；
/// - 显式验证 `draft.accept` / `snapshot.commit` / `canon.*` 写口严格要求 `Full` scope 且 `Reviewer` 绝对隔离。
#[tokio::test]
async fn registry_driven_scope_rejection_matrix_enforces_all_tiers_and_auto_isolation() {
    let srv_state = state("t");
    let reg = &srv_state.registry;
    let all_names = reg.names();
    assert_eq!(
        reg.required_scope("draft.accept"),
        Some(session::SessionScope::Full)
    );
    assert!(!session::ToolProfile::Reviewer.allows("draft.accept"));
    assert!(all_names.contains(&"context.prepare_write"));
    assert!(all_names.contains(&"workflow.next"));
    assert!(all_names.contains(&"outline.write"));

    let all_scopes = [
        session::SessionScope::Read,
        session::SessionScope::Settings,
        session::SessionScope::Project,
        session::SessionScope::Auto,
        session::SessionScope::Full,
    ];

    for name in &all_names {
        let required = reg.required_scope(name).expect("registered scope");
        for caller in all_scopes {
            let out = dispatch_as_with_profile(
                &srv_state,
                &req("tools/call", Some(json!({ "name": name, "arguments": {} }))),
                caller,
                session::ToolProfile::FullLegacy,
            )
            .await
            .expect("response");
            if !caller.satisfies(required) {
                assert_eq!(
                    out["result"]["isError"],
                    json!(true),
                    "{name} (required={required:?}) 在 {caller:?} 下必须返回权限拒绝"
                );
                let text = out["result"]["content"][0]["text"]
                    .as_str()
                    .unwrap_or_default();
                assert!(
                    text.contains("权限不足") && text.contains(required.as_str()),
                    "{name} 在 {caller:?} 下拒绝文案异常: {text}"
                );
            } else if let Some(text) = out["result"]["content"][0]["text"].as_str() {
                assert!(
                    !text.contains("权限不足"),
                    "{name} (required={required:?}) 在 {caller:?} 下不应被权限闸门拦截: {text}"
                );
            }
        }
    }

    // 显式核对 Auto 被所有 Full 专属工具拒绝（即使携带合法参数）。
    let full_only_tools: Vec<&str> = all_names
        .iter()
        .copied()
        .filter(|n| reg.required_scope(n) == Some(session::SessionScope::Full))
        .collect();
    assert_eq!(full_only_tools.len(), 4);
    assert!(full_only_tools.contains(&"draft.accept"));
    assert!(full_only_tools.contains(&"snapshot.commit"));
    assert!(full_only_tools.contains(&"chapter.commit_bundle"));
    assert!(full_only_tools.contains(&"canon.write"));
    for full_tool in full_only_tools {
        let out = dispatch_as_with_profile(
            &srv_state,
            &req(
                "tools/call",
                Some(json!({ "name": full_tool, "arguments": {} })),
            ),
            session::SessionScope::Auto,
            session::ToolProfile::FullLegacy,
        )
        .await
        .expect("response");
        let text = out["result"]["content"][0]["text"]
            .as_str()
            .unwrap_or_default();
        assert!(
            text.contains("权限不足") && text.contains("full"),
            "Auto 绝不能调用 Full 工具 {full_tool}: {text}"
        );
    }

    // 显式核对核心只读与分域写入工具的权限档位。
    assert_eq!(
        reg.required_scope("context.prepare_write"),
        Some(session::SessionScope::Read)
    );
    assert_eq!(
        reg.required_scope("workflow.next"),
        Some(session::SessionScope::Read)
    );
    assert_eq!(
        reg.required_scope("outline.write"),
        Some(session::SessionScope::Project)
    );
    for phase2_read in [
        "workflow.next",
        "planning.read",
        "character.read",
        "outline.read",
        "skills.read",
        "chapter.read",
        "draft.read",
        "audit.read",
    ] {
        assert!(all_names.contains(&phase2_read));
        assert_eq!(
            reg.required_scope(phase2_read),
            Some(session::SessionScope::Read),
            "{phase2_read} 必须为 Read scope"
        );
    }
    for phase2_project in [
        "draft.patch",
        "draft.record_review",
        "world.upsert",
        "workflow.settle_arc",
        "rules.upsert",
        "planning.upsert",
        "project.manage",
        "audit.resolve",
    ] {
        assert!(all_names.contains(&phase2_project));
        assert_eq!(
            reg.required_scope(phase2_project),
            Some(session::SessionScope::Project),
            "{phase2_project} 必须为 Project scope"
        );
    }
}

async fn http_call_tool_with_token(
    client: &reqwest::Client,
    url: &str,
    token: &str,
    sid: &str,
    name: &str,
    arguments: Value,
) -> Value {
    let resp = client
        .post(url)
        .bearer_auth(token)
        .header("mcp-session-id", sid)
        .body(
            json!({
                "jsonrpc": "2.0",
                "id": 10,
                "method": "tools/call",
                "params": { "name": name, "arguments": arguments }
            })
            .to_string(),
        )
        .send()
        .await
        .expect("http tools/call");
    assert_eq!(resp.status(), 200);
    resp.json().await.expect("json response")
}

async fn http_call_tool(
    client: &reqwest::Client,
    url: &str,
    sid: &str,
    name: &str,
    arguments: Value,
) -> Value {
    http_call_tool_with_token(client, url, "secret-token", sid, name, arguments).await
}

/// 真实 HTTP `POST /mcp` 集成测试：覆盖全部 6 个零 LLM 只读工具与 `outline.write`
/// （含权限闸门、路径穿越、Windows 保留设备名、非 `.md`、超大正文及 `director.check` 非空参数拒绝）。
#[tokio::test]
async fn http_post_mcp_covers_six_zero_llm_read_tools_and_outline_write() {
    let client = reqwest::Client::new();

    // 1) Read 会话：6 个零 LLM 只读工具均过鉴权+权限+校验到达桥层；`outline.write` 被权限闸门拦截。
    let read_server = start_test_server().await;
    let read_url = format!("http://127.0.0.1:{}/mcp", read_server.port);
    let read_sid = http_initialize(&read_server).await;

    let valid_six_read_calls: [(&str, Value); 6] = [
        ("draft.list", json!({})),
        ("draft.read", json!({ "draftId": "draft_01-ok" })),
        ("rules.get", json!({ "sections": ["antiAi", "bookRules"] })),
        (
            "gate.check_mechanical",
            json!({ "text": "这是一段用于机械门控检查的正文。" }),
        ),
        (
            "context.prepare_write",
            json!({ "targetChapter": 3, "includePlanningView": true }),
        ),
        ("director.check", json!({})),
    ];
    for (name, args) in valid_six_read_calls {
        let body = http_call_tool(&client, &read_url, &read_sid, name, args).await;
        assert!(
            body["error"].is_null(),
            "{name} 合法参数不应触发协议层 error: {body}"
        );
        assert_eq!(body["result"]["isError"], json!(true), "{name}: {body}");
        let text = body["result"]["content"][0]["text"]
            .as_str()
            .unwrap_or_default();
        assert!(!text.contains("权限不足"), "{name} 不应被权限拦截: {text}");
        assert!(
            text.contains("状态桥"),
            "{name} 应通过鉴权/权限/参数校验到达状态桥: {text}"
        );
    }

    // `director.check` 拒绝任何非空参数（协议层 INVALID_PARAMS）。
    let bad_dir = http_call_tool(
        &client,
        &read_url,
        &read_sid,
        "director.check",
        json!({ "unexpected": true }),
    )
    .await;
    assert_eq!(
        bad_dir["error"]["code"],
        json!(protocol::INVALID_PARAMS),
        "{bad_dir}"
    );

    // `context.prepare_write` 拒绝非法参数（协议层 INVALID_PARAMS）。
    let bad_prep = http_call_tool(
        &client,
        &read_url,
        &read_sid,
        "context.prepare_write",
        json!({ "targetChapter": 0 }),
    )
    .await;
    assert_eq!(
        bad_prep["error"]["code"],
        json!(protocol::INVALID_PARAMS),
        "{bad_prep}"
    );

    // Read 会话下调用 `outline.write` 必须被权限闸门拦截。
    let denied_outline = http_call_tool(
        &client,
        &read_url,
        &read_sid,
        "outline.write",
        json!({ "filename": "main.md", "content": "# 大纲" }),
    )
    .await;
    let denied_text = denied_outline["result"]["content"][0]["text"]
        .as_str()
        .unwrap_or_default();
    assert_eq!(denied_outline["result"]["isError"], json!(true));
    assert!(
        denied_text.contains("权限不足") && denied_text.contains("project"),
        "Read 调 outline.write 应被拒绝: {denied_text}"
    );
    read_server.stop();

    // 2) Project 会话：`outline.write` 在 HTTP 层严格拦截所有危险文件名/超大正文，合法入参到达状态桥。
    let project_state = ServerState {
        tokens: test_tokens(),
        port: 0,
        registry: Arc::new(tools::build_registry()),
        ctx: Arc::new(ToolContext::for_test()),
        sessions: Arc::new(session::SessionRegistry::new()),
        trusted_workspaces: Arc::new(trusted_workspaces::TrustedWorkspacesStore::in_memory()),
        granted_scope: session::SessionScope::Project,
        previous_tokens: None,
        live_tokens: std::sync::RwLock::new(None),
        embedded_channel_secret: String::new(),
        revoked: std::sync::atomic::AtomicBool::new(false),
        rate_limiter: RateLimiter::default_policy(),
    };
    let project_server = serve(project_state, 0).await.expect("start project server");
    let project_url = format!("http://127.0.0.1:{}/mcp", project_server.port);
    let project_sid = http_initialize(&project_server).await;

    let bad_outline_cases = [
        json!({ "filename": "../escape.md", "content": "# 穿越" }),
        json!({ "filename": "dir/sub.md", "content": "# 路径" }),
        json!({ "filename": r"dir\sub.md", "content": "# 反斜杠" }),
        json!({ "filename": "CON.md", "content": "# 保留名" }),
        json!({ "filename": "CON .md", "content": "# 保留名尾空格" }),
        json!({ "filename": "nul.md", "content": "# 保留名" }),
        json!({ "filename": "NUL .md", "content": "# 保留名尾空格" }),
        json!({ "filename": "COM1.md", "content": "# 保留名" }),
        json!({ "filename": "lpt9.md", "content": "# 保留名" }),
        json!({ "filename": "outline.txt", "content": "# 非 md" }),
        json!({ "filename": ".md", "content": "# 空主干" }),
        json!({ "filename": ".hidden.md", "content": "# 点开头隐藏文件" }),
        json!({ "filename": "bad:ads.md", "content": "# ADS" }),
        json!({ "filename": "ok.md", "content": "   " }),
        json!({ "filename": "ok.md", "content": "字".repeat(200_001) }),
    ];
    for bad_args in bad_outline_cases {
        let body = http_call_tool(
            &client,
            &project_url,
            &project_sid,
            "outline.write",
            bad_args.clone(),
        )
        .await;
        assert_eq!(
            body["error"]["code"],
            json!(protocol::INVALID_PARAMS),
            "outline.write 非法参数必须返回 INVALID_PARAMS: args={bad_args}, body={body}"
        );
    }

    let valid_outline = http_call_tool(
        &client,
        &project_url,
        &project_sid,
        "outline.write",
        json!({ "filename": "第一卷-总纲.md", "content": "# 第一卷\n大纲内容", "syncModel": true }),
    )
    .await;
    assert!(valid_outline["error"].is_null(), "{valid_outline}");
    let valid_text = valid_outline["result"]["content"][0]["text"]
        .as_str()
        .unwrap_or_default();
    assert!(!valid_text.contains("权限不足"), "{valid_text}");
    assert!(
        valid_text.contains("状态桥"),
        "合法 outline.write 应通过权限与校验到达桥层: {valid_text}"
    );

    project_server.stop();
}

#[test]
fn resolve_requested_profile_fails_closed_on_invalid_duplicate_or_conflicting_inputs() {
    let empty_headers = HeaderMap::new();
    assert_eq!(resolve_requested_profile(None, &empty_headers), Ok(None));
    assert_eq!(
        resolve_requested_profile(Some(""), &empty_headers),
        Ok(None)
    );
    assert_eq!(
        resolve_requested_profile(Some("foo=bar"), &empty_headers),
        Ok(None)
    );
    assert_eq!(
        resolve_requested_profile(Some("profile=writer-sub"), &empty_headers),
        Ok(Some(ToolProfile::WriterSub))
    );
    assert_eq!(
        resolve_requested_profile(Some("foo=1&profile=reviewer&bar=2"), &empty_headers),
        Ok(Some(ToolProfile::Reviewer))
    );

    let mut hdr = HeaderMap::new();
    hdr.insert("x-niko-profile", HeaderValue::from_static("architect"));
    assert_eq!(
        resolve_requested_profile(None, &hdr),
        Ok(Some(ToolProfile::Architect))
    );
    assert_eq!(
        resolve_requested_profile(Some("profile=architect"), &hdr),
        Ok(Some(ToolProfile::Architect))
    );
    // 冲突（query vs header）必须拒绝。
    assert!(resolve_requested_profile(Some("profile=reviewer"), &hdr).is_err());

    // 空值、未知值、重复 query、重复 header 全部 fail-closed。
    for bad_q in [
        "profile",
        "profile=",
        "profile=unknown",
        "profile=WRITER-SUB",
        "profile=writer-sub&profile=writer-sub",
        "profile=writer-sub&profile=reviewer",
    ] {
        assert!(
            resolve_requested_profile(Some(bad_q), &empty_headers).is_err(),
            "bad query `{bad_q}` 必须报错"
        );
    }

    let mut dup_hdr = HeaderMap::new();
    dup_hdr.append("x-niko-profile", HeaderValue::from_static("writer-sub"));
    dup_hdr.append("x-niko-profile", HeaderValue::from_static("writer-sub"));
    assert!(resolve_requested_profile(None, &dup_hdr).is_err());

    let mut bad_hdr = HeaderMap::new();
    bad_hdr.insert("x-niko-profile", HeaderValue::from_static("invalid"));
    assert!(resolve_requested_profile(None, &bad_hdr).is_err());

    let mut empty_hdr = HeaderMap::new();
    empty_hdr.insert("x-niko-profile", HeaderValue::from_static(""));
    assert!(resolve_requested_profile(None, &empty_hdr).is_err());
}

#[tokio::test]
async fn http_mcp_profile_freezing_filtering_guidance_and_anti_escalation() {
    let tokens = test_tokens();
    let project_state = ServerState {
        tokens: tokens.clone(),
        port: 0,
        registry: Arc::new(tools::build_registry()),
        ctx: Arc::new(ToolContext::for_test()),
        sessions: Arc::new(session::SessionRegistry::new()),
        trusted_workspaces: Arc::new(trusted_workspaces::TrustedWorkspacesStore::in_memory()),
        granted_scope: session::SessionScope::Project,
        previous_tokens: None,
        live_tokens: std::sync::RwLock::new(None),
        embedded_channel_secret: String::new(),
        revoked: std::sync::atomic::AtomicBool::new(false),
        rate_limiter: RateLimiter::default_policy(),
    };
    let server = serve(project_state, 0).await.expect("start project server");
    let base_url = format!("http://127.0.0.1:{}/mcp", server.port);
    let client = reqwest::Client::new();

    // 1) 非法/冲突/重复 profile 均返回 HTTP 400（鉴权之后）。
    for (suffix, header) in [
        ("?profile=bogus", None),
        ("?profile=", None),
        ("?profile", None),
        ("?profile=writer-sub&profile=writer-sub", None),
        ("", Some("unknown")),
        ("?profile=reviewer", Some("writer-sub")),
    ] {
        let mut req_builder = client
            .post(format!("{base_url}{suffix}"))
            .bearer_auth("secret-token")
            .body(r#"{"jsonrpc":"2.0","id":1,"method":"ping"}"#);
        if let Some(h) = header {
            req_builder = req_builder.header("X-Niko-Profile", h);
        }
        let resp = req_builder.send().await.expect("send bad profile");
        assert_eq!(
            resp.status(),
            400,
            "suffix={suffix:?} header={header:?} 必须返回 HTTP 400"
        );
    }

    // 2) 以 `?profile=writer-sub` + 匹配 `X-Niko-Profile: writer-sub` 握手并冻结。
    let init_resp = client
        .post(format!("{base_url}?profile=writer-sub"))
        .bearer_auth("secret-token")
        .header("X-Niko-Profile", "writer-sub")
        .body(r#"{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"clientInfo":{"name":"niko-buddy","version":"2.30.0"}}}"#)
        .send()
        .await
        .expect("init writer-sub");
    assert_eq!(init_resp.status(), 200);
    let sid = init_resp
        .headers()
        .get("mcp-session-id")
        .and_then(|v| v.to_str().ok())
        .expect("sid")
        .to_string();
    assert_eq!(
        server.state.sessions.profile_of(&sid),
        Some(ToolProfile::WriterSub)
    );

    // 3) 后续请求不带 profile 时沿用冻结的 `writer-sub`：`tools/list` 返回 83 工具（隐藏 `draft.record_review`）。
    let list_resp = client
        .post(&base_url)
        .bearer_auth("secret-token")
        .header("mcp-session-id", &sid)
        .body(r#"{"jsonrpc":"2.0","id":2,"method":"tools/list"}"#)
        .send()
        .await
        .expect("tools/list");
    assert_eq!(list_resp.status(), 200);
    let list_json: Value = list_resp.json().await.expect("json");
    let list_names: Vec<&str> = list_json["result"]["tools"]
        .as_array()
        .expect("tools")
        .iter()
        .filter_map(|t| t["name"].as_str())
        .collect();
    assert_eq!(list_names.len(), 47);
    assert!(list_names.contains(&"ui.navigate"));
    assert!(list_names.contains(&"tools.invoke"));
    assert!(list_names.contains(&"chapter.write"));
    assert!(list_names.contains(&"planning.upsert"));
    assert!(!list_names.contains(&"draft.accept"));
    assert!(list_names.contains(&"workflow.next"));
    assert!(list_names.contains(&"draft.patch"));
    assert!(!list_names.contains(&"draft.record_review"));
    assert!(list_names.contains(&"draft.read"));
    assert!(list_names.contains(&"audit.read"));
    assert!(list_names.contains(&"project.manage"));
    for new_read in ["skills.read", "canon.query"] {
        assert!(list_names.contains(&new_read));
    }
    for planning_tool in [
        "world.upsert",
        "rules.upsert",
        "planning.upsert",
        "workflow.settle_arc",
    ] {
        assert!(list_names.contains(&planning_tool));
    }
    assert!(!list_names.contains(&"pipeline.run_chapter"));
    assert!(!list_names.contains(&"settings.manage"));

    // `app.status` 回报冻结的 `profile: "writer-sub"`。
    let status_body = http_call_tool(&client, &base_url, &sid, "app.status", json!({})).await;
    let status_payload = tool_payload(&status_body);
    assert_eq!(status_payload["profile"], json!("writer-sub"));
    assert_eq!(status_payload["scope"], json!("project"));

    // 4) WriterSub Token 尝试带不同 profile 提权必须触发 D1 强隔离返回 HTTP 403 MCP_PROFILE_ESCALATION_FORBIDDEN，
    //    且不得刷新会话 calls 计数；FullLegacy Token 携带已冻结为 writer-sub 的会话尝试切换 profile 返回 HTTP 400。
    let calls_before_escalation = server
        .sessions()
        .into_iter()
        .find(|s| s.id == sid)
        .expect("active session")
        .calls;
    let escalate_q = client
        .post(format!("{base_url}?profile=full-legacy"))
        .bearer_auth(&tokens.writer_sub)
        .header("mcp-session-id", &sid)
        .body(r#"{"jsonrpc":"2.0","id":3,"method":"tools/list"}"#)
        .send()
        .await
        .expect("escalate query");
    assert_eq!(escalate_q.status(), 403);
    let escalate_q_body: Value = escalate_q.json().await.expect("403 json");
    assert_eq!(
        escalate_q_body["code"],
        json!("MCP_PROFILE_ESCALATION_FORBIDDEN")
    );

    let escalate_h = client
        .post(&base_url)
        .bearer_auth(&tokens.writer_sub)
        .header("mcp-session-id", &sid)
        .header("X-Niko-Profile", "architect")
        .body(r#"{"jsonrpc":"2.0","id":4,"method":"tools/list"}"#)
        .send()
        .await
        .expect("escalate header");
    assert_eq!(escalate_h.status(), 403);
    let escalate_h_body: Value = escalate_h.json().await.expect("403 json");
    assert_eq!(
        escalate_h_body["code"],
        json!("MCP_PROFILE_ESCALATION_FORBIDDEN")
    );

    let calls_after_escalation = server
        .sessions()
        .into_iter()
        .find(|s| s.id == sid)
        .expect("active session")
        .calls;
    assert_eq!(
        calls_after_escalation, calls_before_escalation,
        "被 403 拒绝的 profile 提权请求不得增加会话 calls 计数"
    );

    // FullLegacy Token 建一个冻结为 writer-sub 的会话，再尝试用同一 Token 切换为 full-legacy/architect -> HTTP 400（冻结不变量）。
    let legacy_w_init = client
        .post(format!("{base_url}?profile=writer-sub"))
        .bearer_auth(&tokens.full_legacy)
        .body(r#"{"jsonrpc":"2.0","id":40,"method":"initialize","params":{}}"#)
        .send()
        .await
        .expect("init legacy writer-sub");
    assert_eq!(legacy_w_init.status(), 200);
    let legacy_w_sid = legacy_w_init
        .headers()
        .get("mcp-session-id")
        .and_then(|v| v.to_str().ok())
        .expect("legacy writer sid")
        .to_string();
    let legacy_freeze_q = client
        .post(format!("{base_url}?profile=full-legacy"))
        .bearer_auth(&tokens.full_legacy)
        .header("mcp-session-id", &legacy_w_sid)
        .body(r#"{"jsonrpc":"2.0","id":41,"method":"tools/list"}"#)
        .send()
        .await
        .expect("legacy freeze query");
    assert_eq!(legacy_freeze_q.status(), 400);
    let legacy_freeze_h = client
        .post(&base_url)
        .bearer_auth(&tokens.full_legacy)
        .header("mcp-session-id", &legacy_w_sid)
        .header("X-Niko-Profile", "architect")
        .body(r#"{"jsonrpc":"2.0","id":42,"method":"tools/list"}"#)
        .send()
        .await
        .expect("legacy freeze header");
    assert_eq!(legacy_freeze_h.status(), 400);
    assert_eq!(
        server
            .sessions()
            .into_iter()
            .find(|s| s.id == legacy_w_sid)
            .expect("legacy writer session")
            .calls,
        0
    );

    // 带匹配的 profile 仍放行 200 并正常计数。
    let matching = client
        .post(format!("{base_url}?profile=writer-sub"))
        .bearer_auth("secret-token")
        .header("mcp-session-id", &sid)
        .header("X-Niko-Profile", "writer-sub")
        .body(r#"{"jsonrpc":"2.0","id":5,"method":"ping"}"#)
        .send()
        .await
        .expect("matching profile");
    assert_eq!(matching.status(), 200);
    let calls_after_matching = server
        .sessions()
        .into_iter()
        .find(|s| s.id == sid)
        .expect("active session")
        .calls;
    assert_eq!(calls_after_matching, calls_before_escalation + 1);

    // 5) 调用被 Profile 隐藏的工具返回 HTTP 200 + isError:true + 紧凑单行 TOOL_HIDDEN_BY_PROFILE JSON；
    //    调用已删除幽灵工具及未知工具均返回 JSON-RPC -32601。
    let deleted_ghost = http_call_tool(
        &client,
        &base_url,
        &sid,
        "pipeline.run_chapter",
        json!({ "userRequest": "写一章" }),
    )
    .await;
    assert_eq!(deleted_ghost["error"]["code"], json!(METHOD_NOT_FOUND));

    let hidden = http_call_tool(
        &client,
        &base_url,
        &sid,
        "settings.manage",
        json!({ "action": "list" }),
    )
    .await;
    assert!(hidden["error"].is_null(), "{hidden}");
    assert_eq!(hidden["result"]["isError"], json!(true));
    let hidden_text = hidden["result"]["content"][0]["text"]
        .as_str()
        .expect("hidden text");
    assert!(
        !hidden_text.contains('\n'),
        "必须紧凑单行 JSON: {hidden_text}"
    );
    let hidden_json: Value = serde_json::from_str(hidden_text).expect("valid JSON");
    assert_eq!(hidden_json["code"], json!("TOOL_HIDDEN_BY_PROFILE"));
    assert_eq!(hidden_json["tool"], json!("settings.manage"));
    assert_eq!(hidden_json["activeProfile"], json!("writer-sub"));
    assert_eq!(
        hidden_json["replacementTools"],
        json!(["app.info", "rules.get", "project.state"])
    );

    let writer_hidden_review =
        http_call_tool(&client, &base_url, &sid, "draft.record_review", json!({})).await;
    assert!(
        writer_hidden_review["error"].is_null(),
        "{writer_hidden_review}"
    );
    assert_eq!(writer_hidden_review["result"]["isError"], json!(true));
    let writer_hidden_review_json: Value = serde_json::from_str(
        writer_hidden_review["result"]["content"][0]["text"]
            .as_str()
            .expect("writer hidden review text"),
    )
    .expect("valid JSON");
    assert_eq!(
        writer_hidden_review_json["code"],
        json!("TOOL_HIDDEN_BY_PROFILE")
    );
    assert_eq!(
        writer_hidden_review_json["tool"],
        json!("draft.record_review")
    );
    assert_eq!(
        writer_hidden_review_json["activeProfile"],
        json!("writer-sub")
    );
    assert_eq!(
        writer_hidden_review_json["replacementTools"],
        json!(["gate.check", "draft.read", "review.audit_bundle"])
    );
    for repl in writer_hidden_review_json["replacementTools"]
        .as_array()
        .expect("replacementTools array")
    {
        let name = repl.as_str().expect("replacement tool name");
        assert!(
            list_names.contains(&name),
            "writer-sub replacement tool `{name}` must remain visible in writer-sub"
        );
    }

    let unknown = http_call_tool(&client, &base_url, &sid, "nope.unknown", json!({})).await;
    assert_eq!(unknown["error"]["code"], json!(METHOD_NOT_FOUND));

    // 6) `reviewer` 会话在 Project 服务端下可见 26 个工具（25 只读 + draft.record_review），且调其余写工具（含旧别名）报 TOOL_HIDDEN_BY_PROFILE。
    let rev_init = client
        .post(format!("{base_url}?profile=reviewer"))
        .bearer_auth(&tokens.reviewer)
        .body(r#"{"jsonrpc":"2.0","id":6,"method":"initialize","params":{}}"#)
        .send()
        .await
        .expect("init reviewer");
    assert_eq!(rev_init.status(), 200);
    let rev_sid = rev_init
        .headers()
        .get("mcp-session-id")
        .and_then(|v| v.to_str().ok())
        .expect("rev sid")
        .to_string();
    let rev_list: Value = client
        .post(&base_url)
        .bearer_auth(&tokens.reviewer)
        .header("mcp-session-id", &rev_sid)
        .body(r#"{"jsonrpc":"2.0","id":7,"method":"tools/list"}"#)
        .send()
        .await
        .expect("rev list")
        .json()
        .await
        .expect("json");
    let rev_names: Vec<&str> = rev_list["result"]["tools"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|t| t["name"].as_str())
        .collect();
    assert_eq!(rev_names.len(), 27);
    assert!(rev_names.contains(&"tools.invoke"));
    assert!(rev_names.contains(&"workflow.next"));
    assert!(rev_names.contains(&"skills.read"));
    assert!(rev_names.contains(&"draft.read"));
    assert!(rev_names.contains(&"audit.read"));
    for new_read in [
        "skills.read",
        "canon.query",
        "creative.book_analysis_read",
        "ops.read",
    ] {
        assert!(rev_names.contains(&new_read));
    }
    assert!(!rev_names.contains(&"draft.patch"));
    assert!(rev_names.contains(&"draft.record_review"));

    for hidden_in_reviewer in [
        "chapter.write",
        "draft.patch",
        "world.upsert",
        "workflow.settle_arc",
        "rules.upsert",
        "planning.upsert",
        "creative.book_analysis_write",
        "project.manage",
        "character.upsert",
        "review.update_anti_ai_rule",
        "ops.export_book",
        "ops.create_backup",
        "ui.navigate",
        // legacy alias 写工具也必须被 Reviewer 严格阻断
        "foreshadowing.upsert",
        "project.create",
    ] {
        assert!(!rev_names.contains(&hidden_in_reviewer));
        let rev_hidden = http_call_tool_with_token(
            &client,
            &base_url,
            &tokens.reviewer,
            &rev_sid,
            hidden_in_reviewer,
            json!({}),
        )
        .await;
        let rev_hidden_json: Value = serde_json::from_str(
            rev_hidden["result"]["content"][0]["text"]
                .as_str()
                .expect("text"),
        )
        .expect("json");
        assert_eq!(rev_hidden_json["code"], json!("TOOL_HIDDEN_BY_PROFILE"));
        assert_eq!(rev_hidden_json["activeProfile"], json!("reviewer"));
    }

    // 7) `architect` 会话在 Project 下可见 38 个工具（25 只读 + 13 共享写），隐藏正文/草稿/去 AI 规则写与整书导出。
    let arch_init = client
        .post(format!("{base_url}?profile=architect"))
        .bearer_auth(&tokens.architect)
        .body(r#"{"jsonrpc":"2.0","id":8,"method":"initialize","params":{}}"#)
        .send()
        .await
        .expect("init architect");
    assert_eq!(arch_init.status(), 200);
    let arch_sid = arch_init
        .headers()
        .get("mcp-session-id")
        .and_then(|v| v.to_str().ok())
        .expect("arch sid")
        .to_string();
    let arch_list: Value = client
        .post(&base_url)
        .bearer_auth(&tokens.architect)
        .header("mcp-session-id", &arch_sid)
        .body(r#"{"jsonrpc":"2.0","id":9,"method":"tools/list"}"#)
        .send()
        .await
        .expect("arch list")
        .json()
        .await
        .expect("json");
    let arch_names: Vec<&str> = arch_list["result"]["tools"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|t| t["name"].as_str())
        .collect();
    assert_eq!(arch_names.len(), 40);
    assert!(arch_names.contains(&"ui.navigate"));
    assert!(arch_names.contains(&"tools.invoke"));
    assert!(arch_names.contains(&"planning.upsert"));
    assert!(!arch_names.contains(&"draft.accept"));
    assert!(arch_names.contains(&"workflow.next"));
    assert!(arch_names.contains(&"outline.read"));
    assert!(arch_names.contains(&"character.read"));
    assert!(arch_names.contains(&"audit.read"));
    assert!(arch_names.contains(&"project.manage"));
    for new_read in ["skills.read", "canon.query"] {
        assert!(arch_names.contains(&new_read));
    }
    for planning_tool in [
        "world.upsert",
        "rules.upsert",
        "planning.upsert",
        "workflow.settle_arc",
        "ops.create_backup",
    ] {
        assert!(arch_names.contains(&planning_tool));
    }
    assert!(!arch_names.contains(&"chapter.write"));
    assert!(!arch_names.contains(&"draft.patch"));
    assert!(!arch_names.contains(&"draft.record_review"));
    assert!(!arch_names.contains(&"review.update_anti_ai_rule"));
    assert!(!arch_names.contains(&"ops.export_book"));

    for hidden_in_architect in [
        "chapter.write",
        "draft.patch",
        "draft.record_review",
        "draft.archive",
        "review.update_anti_ai_rule",
        "ops.export_book",
    ] {
        let arch_hidden = http_call_tool_with_token(
            &client,
            &base_url,
            &tokens.architect,
            &arch_sid,
            hidden_in_architect,
            json!({}),
        )
        .await;
        let arch_hidden_json: Value = serde_json::from_str(
            arch_hidden["result"]["content"][0]["text"]
                .as_str()
                .expect("text"),
        )
        .expect("json");
        assert_eq!(arch_hidden_json["code"], json!("TOOL_HIDDEN_BY_PROFILE"));
        assert_eq!(arch_hidden_json["tool"], json!(hidden_in_architect));
        assert_eq!(arch_hidden_json["activeProfile"], json!("architect"));
        if hidden_in_architect == "draft.patch" {
            assert_eq!(
                arch_hidden_json["replacementTools"],
                json!(["outline.write", "character.upsert", "draft.read"])
            );
        }
    }

    // 8) 核对 Full scope 下：裸端点 initialize 默认收敛为 WriterSub (48 工具)，显式 ?profile=full-legacy 才返回全量 51 工具。
    let full_state = ServerState {
        tokens: tokens.clone(),
        port: 0,
        registry: Arc::new(tools::build_registry()),
        ctx: Arc::new(ToolContext::for_test()),
        sessions: Arc::new(session::SessionRegistry::new()),
        trusted_workspaces: Arc::new(trusted_workspaces::TrustedWorkspacesStore::in_memory()),
        granted_scope: session::SessionScope::Full,
        previous_tokens: None,
        live_tokens: std::sync::RwLock::new(None),
        embedded_channel_secret: String::new(),
        revoked: std::sync::atomic::AtomicBool::new(false),
        rate_limiter: RateLimiter::default_policy(),
    };
    let full_server = serve(full_state, 0).await.expect("start full server");
    let bare_full_url = format!("http://127.0.0.1:{}/mcp", full_server.port);
    let bare_sid = http_initialize(&full_server).await;
    assert_eq!(
        full_server.state.sessions.profile_of(&bare_sid),
        Some(ToolProfile::WriterSub)
    );
    let bare_list: Value = client
        .post(&bare_full_url)
        .bearer_auth(&tokens.writer_sub)
        .header("mcp-session-id", &bare_sid)
        .body(r#"{"jsonrpc":"2.0","id":10,"method":"tools/list"}"#)
        .send()
        .await
        .expect("bare list")
        .json()
        .await
        .expect("json");
    let bare_names: Vec<&str> = bare_list["result"]["tools"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|t| t["name"].as_str())
        .collect();
    assert_eq!(
        bare_names.len(),
        51,
        "bare initialize under Full scope must default to WriterSub (51 tools)"
    );
    assert!(bare_names.contains(&"chapter.commit_bundle"));
    assert!(bare_names.contains(&"ui.navigate"));
    assert!(bare_names.contains(&"draft.accept"));
    assert!(bare_names.contains(&"snapshot.commit"));
    assert!(bare_names.contains(&"canon.write"));
    assert!(!bare_names.contains(&"settings.manage"));
    assert!(!bare_names.contains(&"mcp.admin"));
    assert!(!bare_names.contains(&"draft.record_review"));
    let bare_status = tool_payload(
        &http_call_tool(&client, &bare_full_url, &bare_sid, "app.status", json!({})).await,
    );
    assert_eq!(bare_status["profile"], json!("writer-sub"));

    let full_url = format!(
        "http://127.0.0.1:{}/mcp?profile=full-legacy",
        full_server.port
    );
    let full_init = client
        .post(&full_url)
        .bearer_auth(&tokens.full_legacy)
        .body(r#"{"jsonrpc":"2.0","id":10,"method":"initialize","params":{}}"#)
        .send()
        .await
        .expect("init full");
    assert_eq!(full_init.status(), 200);
    let full_sid = full_init
        .headers()
        .get("mcp-session-id")
        .and_then(|v| v.to_str().ok())
        .expect("full sid")
        .to_string();
    assert_eq!(
        full_server.state.sessions.profile_of(&full_sid),
        Some(ToolProfile::FullLegacy)
    );
    let full_list: Value = client
        .post(&bare_full_url)
        .bearer_auth(&tokens.full_legacy)
        .header("mcp-session-id", &full_sid)
        .body(r#"{"jsonrpc":"2.0","id":11,"method":"tools/list"}"#)
        .send()
        .await
        .expect("full list")
        .json()
        .await
        .expect("json");
    let full_names: Vec<&str> = full_list["result"]["tools"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|t| t["name"].as_str())
        .collect();
    assert_eq!(full_names.len(), 54);
    assert!(full_names.contains(&"planning.read"));
    assert!(full_names.contains(&"review.analyze"));
    assert!(full_names.contains(&"ui.navigate"));
    assert!(full_names.contains(&"chapter.commit_bundle"));
    assert!(full_names.contains(&"draft.accept"));
    assert!(full_names.contains(&"snapshot.commit"));
    assert!(full_names.contains(&"planning.upsert"));
    assert!(full_names.contains(&"canon.write"));
    assert!(full_names.contains(&"settings.manage"));
    assert!(full_names.contains(&"mcp.admin"));
    assert!(full_names.contains(&"knowledge.query"));
    assert!(full_names.contains(&"web.fetch"));
    assert!(full_names.contains(&"workflow.settle_arc"));
    assert!(full_names.contains(&"project.manage"));
    assert!(full_names.contains(&"skills.read"));
    assert!(full_names.contains(&"canon.query"));

    // 验证 deduction.read 在 HTTP 路由下直接于协议层拦截 SEC-4 越狱，而合法 deduction.list 可进入桥接调用
    let bad_deduction_read = http_call_tool_with_token(
        &client,
        &base_url,
        &tokens.reviewer,
        &rev_sid,
        "deduction.read",
        json!({ "relativePath": "../secret.json" }),
    )
    .await;
    assert_eq!(
        bad_deduction_read["error"]["code"],
        json!(crate::mcp_server::protocol::INVALID_PARAMS)
    );
    let ok_deduction_list = http_call_tool_with_token(
        &client,
        &base_url,
        &tokens.reviewer,
        &rev_sid,
        "deduction.list",
        json!({ "category": "frameworks" }),
    )
    .await;
    assert_ne!(
        ok_deduction_list["error"]["code"],
        json!(crate::mcp_server::protocol::INVALID_PARAMS)
    );
    assert_ne!(
        ok_deduction_list["error"]["code"],
        json!(crate::mcp_server::protocol::METHOD_NOT_FOUND)
    );

    full_server.stop();

    server.stop();
}

/// Phase 2 端到端 HTTP `POST /mcp` 测试：覆盖 8 个新零 LLM 工具与 `context.prepare_write`
/// 的 `prepareId` + `page`（含 Read vs Project 权限闸门、INVALID_PARAMS 拦截与桥层可达性）。
#[tokio::test]
async fn http_post_mcp_covers_phase2_eight_tools_and_prepare_id() {
    let client = reqwest::Client::new();
    let valid_sha = "a".repeat(64);

    // 1) Read 会话：6 个 Phase 2 只读工具 + prepareId/page 过闸到达状态桥；
    //    draft.patch 与 draft.record_review 在 Read 下被权限闸门拦截。
    let tokens = test_tokens();
    let read_server = start_test_server().await;
    let read_url = format!("http://127.0.0.1:{}/mcp", read_server.port);
    let read_init = client
        .post(format!("{read_url}?profile=full-legacy"))
        .bearer_auth(&tokens.full_legacy)
        .body(r#"{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}"#)
        .send()
        .await
        .expect("init read full-legacy");
    assert_eq!(read_init.status(), 200);
    let read_sid = read_init
        .headers()
        .get("mcp-session-id")
        .and_then(|v| v.to_str().ok())
        .expect("read sid")
        .to_string();

    let valid_read_calls: [(&str, Value); 7] = [
        (
            "context.prepare_write",
            json!({ "prepareId": "prep_01", "page": 2, "limit": 8000 }),
        ),
        ("workflow.next", json!({ "targetChapter": 5 })),
        (
            "foreshadowing.list",
            json!({ "status": "overdue", "includeDebt": true }),
        ),
        (
            "character.read",
            json!({ "name": "林清", "includeState": true }),
        ),
        ("outline.read", json!({ "chapterNumber": 5, "window": 2 })),
        (
            "style.exemplars",
            json!({ "markTypes": ["style", "voice"], "topK": 5 }),
        ),
        (
            "chapter.search",
            json!({ "query": "黑铁剑", "scope": "chapters", "chapterStart": 1, "chapterEnd": 10 }),
        ),
    ];
    for (name, args) in valid_read_calls {
        let body = http_call_tool_with_token(
            &client,
            &read_url,
            &tokens.full_legacy,
            &read_sid,
            name,
            args,
        )
        .await;
        assert!(
            body["error"].is_null(),
            "{name} 合法参数不应触发协议层 error: {body}"
        );
        assert_eq!(body["result"]["isError"], json!(true), "{name}: {body}");
        let text = body["result"]["content"][0]["text"]
            .as_str()
            .unwrap_or_default();
        assert!(!text.contains("权限不足"), "{name} 不应被权限拦截: {text}");
        assert!(
            text.contains("状态桥"),
            "{name} 应通过鉴权/权限/校验到达状态桥: {text}"
        );
    }

    // Read 工具的非法参数在桥前返回协议层 INVALID_PARAMS。
    for (name, bad_args) in [
        ("context.prepare_write", json!({ "offset": 0, "page": 1 })),
        (
            "outline.read",
            json!({ "filename": "main.md", "volume": 1 }),
        ),
        (
            "chapter.search",
            json!({ "query": "剑", "chapterStart": 8, "chapterEnd": 3 }),
        ),
        ("foreshadowing.list", json!({ "status": "invalid_status" })),
    ] {
        let body = http_call_tool_with_token(
            &client,
            &read_url,
            &tokens.full_legacy,
            &read_sid,
            name,
            bad_args,
        )
        .await;
        assert_eq!(
            body["error"]["code"],
            json!(protocol::INVALID_PARAMS),
            "{name} 非法参数必须返回 INVALID_PARAMS: {body}"
        );
    }

    // Read 会话下调用 draft.patch / draft.record_review 必须被权限闸门拦截。
    for (name, args) in [
        (
            "draft.patch",
            json!({
                "draftId": "d1",
                "expectedSha256": valid_sha,
                "edits": [{ "find": "a", "replace": "b" }]
            }),
        ),
        (
            "draft.record_review",
            json!({
                "draftId": "d1",
                "expectedSha256": valid_sha,
                "gates": { "consistency": "pass", "anti_ai": "pass" }
            }),
        ),
    ] {
        let denied = http_call_tool_with_token(
            &client,
            &read_url,
            &tokens.full_legacy,
            &read_sid,
            name,
            args,
        )
        .await;
        assert_eq!(denied["result"]["isError"], json!(true));
        let text = denied["result"]["content"][0]["text"]
            .as_str()
            .unwrap_or_default();
        assert!(
            text.contains("权限不足") && text.contains("project"),
            "Read 调 {name} 必须被拒绝: {text}"
        );
    }
    read_server.stop();

    // 2) Project 会话：draft.patch 与 draft.record_review 非法参数报 INVALID_PARAMS，合法入参到达状态桥。
    let project_state = ServerState {
        tokens: tokens.clone(),
        port: 0,
        registry: Arc::new(tools::build_registry()),
        ctx: Arc::new(ToolContext::for_test()),
        sessions: Arc::new(session::SessionRegistry::new()),
        trusted_workspaces: Arc::new(trusted_workspaces::TrustedWorkspacesStore::in_memory()),
        granted_scope: session::SessionScope::Project,
        previous_tokens: None,
        live_tokens: std::sync::RwLock::new(None),
        embedded_channel_secret: String::new(),
        revoked: std::sync::atomic::AtomicBool::new(false),
        rate_limiter: RateLimiter::default_policy(),
    };
    let project_server = serve(project_state, 0).await.expect("start project server");
    let project_url = format!("http://127.0.0.1:{}/mcp", project_server.port);
    let project_init = client
        .post(format!("{project_url}?profile=full-legacy"))
        .bearer_auth(&tokens.full_legacy)
        .body(r#"{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}"#)
        .send()
        .await
        .expect("init project full-legacy");
    assert_eq!(project_init.status(), 200);
    let project_sid = project_init
        .headers()
        .get("mcp-session-id")
        .and_then(|v| v.to_str().ok())
        .expect("project sid")
        .to_string();

    for (name, bad_args) in [
        (
            "draft.patch",
            json!({
                "draftId": "d1",
                "expectedSha256": "not-a-sha",
                "edits": [{ "find": "a", "replace": "b" }]
            }),
        ),
        (
            "draft.patch",
            json!({
                "draftId": "d1",
                "expectedSha256": valid_sha,
                "edits": [{ "find": "a", "replace": "b", "startLine": 1 }]
            }),
        ),
        (
            "draft.record_review",
            json!({
                "draftId": "d1",
                "expectedSha256": valid_sha,
                "gates": { "consistency": "warning", "anti_ai": "pass" }
            }),
        ),
    ] {
        let body = http_call_tool_with_token(
            &client,
            &project_url,
            &tokens.full_legacy,
            &project_sid,
            name,
            bad_args,
        )
        .await;
        assert_eq!(
            body["error"]["code"],
            json!(protocol::INVALID_PARAMS),
            "{name} 非法参数必须返回 INVALID_PARAMS: {body}"
        );
    }

    for (name, valid_args) in [
        (
            "draft.patch",
            json!({
                "draftId": "d1",
                "expectedSha256": valid_sha,
                "edits": [{ "startLine": 1, "endLine": 2, "replacement": "修订段落" }],
                "note": "修复 P0 连续性"
            }),
        ),
        (
            "draft.record_review",
            json!({
                "draftId": "d1",
                "expectedSha256": valid_sha,
                "gates": { "consistency": "pass", "anti_ai": "pass", "quality": "pass" },
                "overallScore": 9.1,
                "reviewerRole": "canon-auditor"
            }),
        ),
    ] {
        let body = http_call_tool_with_token(
            &client,
            &project_url,
            &tokens.full_legacy,
            &project_sid,
            name,
            valid_args,
        )
        .await;
        assert!(
            body["error"].is_null(),
            "{name} 合法参数不应报协议错误: {body}"
        );
        let text = body["result"]["content"][0]["text"]
            .as_str()
            .unwrap_or_default();
        assert!(!text.contains("权限不足"), "{name} 不应被权限拦截: {text}");
        assert!(
            text.contains("状态桥"),
            "{name} 合法入参应到达状态桥: {text}"
        );
    }

    project_server.stop();
}

/// Phase 3 端到端 HTTP `POST /mcp` 测试：覆盖 `draft.diff` 与 `audit.longform_health`
/// （合法参数直达状态桥、非法参数协议层 `INVALID_PARAMS`、以及 `architect` 放行 `audit.longform_health` 且隐藏 `draft.diff`）。
#[tokio::test]
async fn http_post_mcp_covers_phase3_draft_diff_and_audit_longform_health() {
    let client = reqwest::Client::new();
    let read_server = start_test_server().await;
    let read_url = format!("http://127.0.0.1:{}/mcp", read_server.port);
    let read_sid = http_initialize(&read_server).await;

    // 1) Read 会话下合法调用全部到达状态桥。
    for (name, args) in [
        (
            "draft.diff",
            json!({ "baseDraftId": "draft_a", "targetDraftId": "draft_b", "contextLines": 2 }),
        ),
        (
            "draft.diff",
            json!({ "draftId": "draft_a", "chapterNumber": 4, "maxHunks": 20, "maxChars": 8000 }),
        ),
        ("audit.longform_health", json!({})),
        (
            "audit.longform_health",
            json!({
                "currentChapter": 25,
                "chapterStart": 1,
                "chapterEnd": 25,
                "sections": ["foreshadowing", "chaseDebt", "emotion", "drafts", "canonRisk"],
                "topK": 10,
                "includeDetails": true,
                "emotionBreakerThreshold": -0.6
            }),
        ),
    ] {
        let body = http_call_tool(&client, &read_url, &read_sid, name, args).await;
        assert!(
            body["error"].is_null(),
            "{name} 合法参数不应触发协议层 error: {body}"
        );
        assert_eq!(body["result"]["isError"], json!(true), "{name}: {body}");
        let text = body["result"]["content"][0]["text"]
            .as_str()
            .unwrap_or_default();
        assert!(!text.contains("权限不足"), "{name} 不应被权限拦截: {text}");
        assert!(
            text.contains("状态桥"),
            "{name} 合法入参应到达状态桥: {text}"
        );
    }

    // 2) 非法参数在桥前被拒绝为协议层 INVALID_PARAMS。
    for (name, bad_args) in [
        ("draft.diff", json!({})),
        (
            "draft.diff",
            json!({ "baseDraftId": "d1", "targetDraftId": "d2", "draftId": "d3" }),
        ),
        (
            "draft.diff",
            json!({ "draftId": "d1", "compareToFormal": false }),
        ),
        (
            "audit.longform_health",
            json!({ "volume": 1, "chapterStart": 1 }),
        ),
        (
            "audit.longform_health",
            json!({ "chapterStart": 10, "chapterEnd": 5 }),
        ),
        ("audit.longform_health", json!({ "sections": [] })),
        (
            "audit.longform_health",
            json!({ "emotionBreakerThreshold": 0.5 }),
        ),
    ] {
        let body = http_call_tool(&client, &read_url, &read_sid, name, bad_args).await;
        assert_eq!(
            body["error"]["code"],
            json!(protocol::INVALID_PARAMS),
            "{name} 非法参数必须返回 INVALID_PARAMS: {body}"
        );
    }

    // 3) `architect` Profile 会话：放行 `audit.longform_health` 至状态桥，隐藏 `draft.diff` 并返回 Architect 允许的替代工具。
    let tokens = test_tokens();
    let arch_init = client
        .post(format!("{read_url}?profile=architect"))
        .bearer_auth(&tokens.architect)
        .body(r#"{"jsonrpc":"2.0","id":101,"method":"initialize","params":{}}"#)
        .send()
        .await
        .expect("init architect");
    assert_eq!(arch_init.status(), 200);
    let arch_sid = arch_init
        .headers()
        .get("mcp-session-id")
        .and_then(|v| v.to_str().ok())
        .expect("arch sid")
        .to_string();

    let arch_health = http_call_tool_with_token(
        &client,
        &read_url,
        &tokens.architect,
        &arch_sid,
        "audit.longform_health",
        json!({ "volume": 1, "sections": ["foreshadowing", "canonRisk"] }),
    )
    .await;
    assert!(arch_health["error"].is_null(), "{arch_health}");
    let arch_health_text = arch_health["result"]["content"][0]["text"]
        .as_str()
        .unwrap_or_default();
    assert!(
        arch_health_text.contains("状态桥"),
        "architect 调用 audit.longform_health 应放行至状态桥: {arch_health_text}"
    );

    // Phase 3 收敛后 draft.diff 归属 draft.read（全部 4 档 Profile 共享只读），architect 放行至状态桥；
    // 而 draft.patch 仍受 architect 隔离并返 TOOL_HIDDEN_BY_PROFILE。
    let arch_diff = http_call_tool_with_token(
        &client,
        &read_url,
        &tokens.architect,
        &arch_sid,
        "draft.diff",
        json!({ "draftId": "d1" }),
    )
    .await;
    assert!(arch_diff["error"].is_null(), "{arch_diff}");
    let arch_diff_text = arch_diff["result"]["content"][0]["text"]
        .as_str()
        .unwrap_or_default();
    assert!(
        arch_diff_text.contains("状态桥"),
        "architect 调用只读别名 draft.diff 应放行至状态桥: {arch_diff_text}"
    );

    let arch_patch = http_call_tool_with_token(
        &client,
        &read_url,
        &tokens.architect,
        &arch_sid,
        "draft.patch",
        json!({}),
    )
    .await;
    assert!(arch_patch["error"].is_null(), "{arch_patch}");
    assert_eq!(arch_patch["result"]["isError"], json!(true));
    let arch_patch_json: Value = serde_json::from_str(
        arch_patch["result"]["content"][0]["text"]
            .as_str()
            .expect("hidden text"),
    )
    .expect("hidden json");
    assert_eq!(arch_patch_json["code"], json!("TOOL_HIDDEN_BY_PROFILE"));
    assert_eq!(arch_patch_json["tool"], json!("draft.patch"));
    assert_eq!(arch_patch_json["activeProfile"], json!("architect"));
    assert_eq!(
        arch_patch_json["replacementTools"],
        json!(["outline.write", "character.upsert", "draft.read"])
    );

    read_server.stop();
}

#[test]
fn token_status_and_antigravity_config_writer_never_expose_plaintext() {
    let absent = build_token_status(None);
    assert!(!absent.configured);
    assert_eq!(absent.length, 0);
    assert_eq!(absent.masked_preview, "");

    let short = build_token_status(Some("abc123"));
    assert!(short.configured);
    assert_eq!(short.prefix, "");
    assert_eq!(short.masked_preview, "••••••••");
    assert_eq!(short.length, 6);

    let tokens = auth::ProfileTokens {
        writer_sub: "9f8e7d6c5b4a32109f8e7d6c5b4a32109f8e7d6c5b4a32109f8e7d6c5b4a3210".into(),
        reviewer: "1a2b3c4d5e6f70811a2b3c4d5e6f70811a2b3c4d5e6f70811a2b3c4d5e6f7081".into(),
        architect: "2b3c4d5e6f7081922b3c4d5e6f7081922b3c4d5e6f7081922b3c4d5e6f708192".into(),
        full_legacy: "3c4d5e6f708192a33c4d5e6f708192a33c4d5e6f708192a33c4d5e6f708192a3".into(),
    };
    let status = build_profile_tokens_status(&tokens);
    assert!(status.configured);
    assert_eq!(status.prefix, "9f8e");
    assert_eq!(status.masked_preview, "9f8e••••••••");
    assert_eq!(status.fingerprint.len(), 8);
    assert_eq!(status.length, 64);
    let profiles_map = status.profiles.as_ref().expect("profiles map");
    assert_eq!(profiles_map.len(), 4);
    for profile in ToolProfile::ALL {
        let entry = profiles_map
            .get(profile.as_str())
            .expect("profile status entry");
        assert!(entry.configured);
        assert!(entry.profiles.is_none());
        assert_eq!(entry.length, 64);
    }
    let status_json = serde_json::to_string(&status).unwrap();
    for (_, tok) in tokens.entries() {
        assert!(!status_json.contains(tok));
    }

    let temp_home = std::env::temp_dir().join(format!(
        "nb-mcp-agy-cfg-{}-{}",
        std::process::id(),
        uuid::Uuid::new_v4().simple()
    ));
    std::fs::create_dir_all(&temp_home).unwrap();
    let cfg_path = temp_home
        .join(".gemini")
        .join("config")
        .join("mcp_config.json");
    std::fs::create_dir_all(cfg_path.parent().unwrap()).unwrap();
    std::fs::write(
        &cfg_path,
        r#"{"theme":"dark","mcpServers":{"other":{"command":"npx"}}}"#,
    )
    .unwrap();

    let written = write_antigravity_mcp_config_to_path(
        &temp_home,
        &cfg_path,
        45871,
        session::ToolProfile::WriterSub,
        &tokens,
    )
    .expect("write config");
    assert_eq!(written.server_name, "niko-buddy");
    assert_eq!(
        written.endpoint,
        "http://127.0.0.1:45871/mcp?profile=writer-sub"
    );
    assert_eq!(written.profile, "writer-sub");
    let written_json = serde_json::to_string(&written).unwrap();
    for (_, tok) in tokens.entries() {
        assert!(!written_json.contains(tok));
    }

    let disk_json: Value =
        serde_json::from_str(&std::fs::read_to_string(&cfg_path).unwrap()).unwrap();
    assert_eq!(disk_json["theme"], "dark");
    assert_eq!(disk_json["mcpServers"]["other"]["command"], "npx");
    assert_eq!(
        disk_json["mcpServers"]["niko-buddy"]["headers"]["Authorization"],
        format!("Bearer {}", tokens.writer_sub)
    );

    let legacy_written = write_antigravity_mcp_config_to_path(
        &temp_home,
        &cfg_path,
        45871,
        session::ToolProfile::FullLegacy,
        &tokens,
    )
    .expect("write full-legacy config");
    assert_eq!(
        legacy_written.endpoint,
        "http://127.0.0.1:45871/mcp?profile=full-legacy"
    );
    assert_eq!(legacy_written.profile, "full-legacy");
    let legacy_disk_json: Value =
        serde_json::from_str(&std::fs::read_to_string(&cfg_path).unwrap()).unwrap();
    assert_eq!(
        legacy_disk_json["mcpServers"]["niko-buddy"]["serverUrl"],
        "http://127.0.0.1:45871/mcp?profile=full-legacy"
    );
    assert_eq!(
        legacy_disk_json["mcpServers"]["niko-buddy"]["headers"]["Authorization"],
        format!("Bearer {}", tokens.full_legacy)
    );

    let _ = std::fs::remove_dir_all(&temp_home);
}

#[tokio::test]
async fn lifecycle_mutex_serializes_config_writer_with_token_rotation() {
    let handle = Arc::new(McpServerHandle::default());
    let events = Arc::new(std::sync::Mutex::new(Vec::<&'static str>::new()));
    let entered = Arc::new(tokio::sync::Notify::new());
    let release = Arc::new(std::sync::Condvar::new());
    let gate_state = Arc::new(std::sync::Mutex::new(false));
    let temp_home = std::env::temp_dir().join(format!(
        "nb-mcp-agy-lock-{}-{}",
        std::process::id(),
        uuid::Uuid::new_v4().simple()
    ));
    std::fs::create_dir_all(temp_home.join(".gemini").join("config")).unwrap();

    let h1 = Arc::clone(&handle);
    let e1 = Arc::clone(&events);
    let entered_w = Arc::clone(&entered);
    let release_w = Arc::clone(&release);
    let gate_w = Arc::clone(&gate_state);
    let home_w = temp_home.clone();
    let writer = tokio::spawn(async move {
        write_antigravity_config_with_handle(
            &h1,
            None,
            Box::new(move |port, profile| {
                e1.lock().unwrap().push("writer-start");
                entered_w.notify_one();
                let mut ready = gate_w.lock().unwrap();
                while !*ready {
                    ready = release_w.wait(ready).unwrap();
                }
                let cfg = home_w
                    .join(".gemini")
                    .join("config")
                    .join("mcp_config.json");
                let lock_tokens = auth::ProfileTokens {
                    writer_sub: "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
                        .into(),
                    reviewer: "1123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
                        .into(),
                    architect: "2123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
                        .into(),
                    full_legacy: "3123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
                        .into(),
                };
                let res = write_antigravity_mcp_config_to_path(
                    &home_w,
                    &cfg,
                    port,
                    profile,
                    &lock_tokens,
                );
                e1.lock().unwrap().push("writer-end");
                res
            }),
        )
        .await
        .expect("config write succeeds")
    });

    entered.notified().await;

    let h2 = Arc::clone(&handle);
    let e2 = Arc::clone(&events);
    let rotator_entered = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let rot_flag = Arc::clone(&rotator_entered);
    let rotator = tokio::spawn(async move {
        let _guard = h2.lifecycle.lock().await;
        rot_flag.store(true, std::sync::atomic::Ordering::SeqCst);
        e2.lock().unwrap().push("rotator-start");
        e2.lock().unwrap().push("rotator-end");
    });

    tokio::task::yield_now().await;
    assert!(
        !rotator_entered.load(std::sync::atomic::Ordering::SeqCst),
        "rotator must remain blocked while config writer holds handle.lifecycle"
    );

    {
        let mut ready = gate_state.lock().unwrap();
        *ready = true;
        release.notify_one();
    }

    let (writer_res, rot_res) = tokio::join!(writer, rotator);
    rot_res.unwrap();
    assert_eq!(writer_res.unwrap().profile, "writer-sub");
    let recorded = events.lock().unwrap().clone();
    assert_eq!(
        recorded,
        vec!["writer-start", "writer-end", "rotator-start", "rotator-end"],
        "handle.lifecycle must strictly serialize config writes and rotation"
    );
    let _ = std::fs::remove_dir_all(&temp_home);
}

struct SessionContextProbeTool;

impl registry::McpTool for SessionContextProbeTool {
    fn name(&self) -> &'static str {
        "app.info"
    }

    fn description(&self) -> &'static str {
        "Probe request-local ToolContext fields and Arc identity"
    }

    fn input_schema(&self) -> Value {
        json!({ "type": "object", "properties": {}, "additionalProperties": false })
    }

    fn call<'a>(
        &'a self,
        ctx: &'a ToolContext,
        _args: &'a Value,
    ) -> tools::ToolFuture<'a, Result<Value, ToolError>> {
        Box::pin(async move {
            let sid = ctx.session_id.clone();
            let binding = sid.as_deref().and_then(|id| {
                ctx.sessions
                    .as_ref()
                    .and_then(|reg| reg.project_binding_of(id))
            });
            let roots = ctx
                .trusted_workspaces
                .as_ref()
                .map(|store| store.get_roots())
                .unwrap_or_default();
            Ok(json!({
                "session_id": sid,
                "has_sessions": ctx.sessions.is_some(),
                "has_trusted_workspaces": ctx.trusted_workspaces.is_some(),
                "trusted_roots": roots,
                "bound_project_path": binding.as_ref().and_then(|(p, _)| p.clone()),
                "project_generation": binding.map(|(_, g)| g).unwrap_or(0),
            }))
        })
    }
}

#[tokio::test]
async fn handle_mcp_threads_session_id_registry_and_trusted_workspaces_per_session() {
    let temp_root =
        std::env::temp_dir().join(format!("qmai_mcp_session_probe_{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&temp_root).expect("create temp workspace");

    let trusted = Arc::new(trusted_workspaces::TrustedWorkspacesStore::in_memory());
    let expected_roots = trusted
        .add_root(&temp_root.to_string_lossy())
        .expect("register temp workspace");

    let mut probe_registry = ToolRegistry::new();
    probe_registry.register(Arc::new(SessionContextProbeTool));
    let sessions = Arc::new(session::SessionRegistry::new());
    let state = ServerState {
        tokens: test_tokens(),
        port: 0,
        registry: Arc::new(probe_registry),
        ctx: Arc::new(ToolContext::for_test()),
        sessions: Arc::clone(&sessions),
        trusted_workspaces: Arc::clone(&trusted),
        granted_scope: session::SessionScope::Read,
        previous_tokens: None,
        live_tokens: std::sync::RwLock::new(None),
        embedded_channel_secret: String::new(),
        revoked: std::sync::atomic::AtomicBool::new(false),
        rate_limiter: RateLimiter::default_policy(),
    };

    // 验证 `dispatch_as_with_session` 也直接共享 ServerState 的 Arc 句柄。
    let sessions_arc_matches = Arc::ptr_eq(
        state
            .ctx
            .for_caller_with_request_context(
                session::SessionScope::Read,
                session::ToolProfile::FullLegacy,
                Some("probe-sid".into()),
                Some(Arc::clone(&state.sessions)),
                Some(Arc::clone(&state.trusted_workspaces)),
            )
            .sessions
            .as_ref()
            .expect("sessions arc"),
        &sessions,
    );
    assert!(sessions_arc_matches);

    let server = serve(state, 0).await.expect("start probe server");
    let url = format!("http://127.0.0.1:{}/mcp", server.port);
    let client = reqwest::Client::new();

    let sid1 = http_initialize(&server).await;
    let sid2 = http_initialize(&server).await;
    assert_ne!(sid1, sid2);

    // 只绑定会话 1，确认会话 2 保持独立未绑定状态。
    let gen1 = sessions
        .bind_project(&sid1, expected_roots[0].clone())
        .expect("bind session 1");
    assert_eq!(gen1, 1);

    let call_probe = |sid: &str| {
        let client = &client;
        let url = &url;
        let sid = sid.to_string();
        async move {
            let resp = client
                .post(url)
                .bearer_auth("secret-token")
                .header("mcp-session-id", &sid)
                .json(&json!({
                    "jsonrpc": "2.0",
                    "id": 10,
                    "method": "tools/call",
                    "params": { "name": "app.info", "arguments": {} }
                }))
                .send()
                .await
                .expect("tools/call");
            assert_eq!(resp.status(), 200);
            let rpc: Value = resp.json().await.expect("json rpc response");
            let text = rpc["result"]["content"][0]["text"]
                .as_str()
                .expect("tool result text");
            serde_json::from_str::<Value>(text).expect("probe json payload")
        }
    };

    let out1 = call_probe(&sid1).await;
    assert_eq!(out1["session_id"], sid1);
    assert_eq!(out1["has_sessions"], true);
    assert_eq!(out1["has_trusted_workspaces"], true);
    assert_eq!(out1["trusted_roots"], json!(expected_roots));
    assert_eq!(out1["bound_project_path"], expected_roots[0]);
    assert_eq!(out1["project_generation"], 1);

    let out2 = call_probe(&sid2).await;
    assert_eq!(out2["session_id"], sid2);
    assert_eq!(out2["has_sessions"], true);
    assert_eq!(out2["has_trusted_workspaces"], true);
    assert_eq!(out2["trusted_roots"], json!(expected_roots));
    assert_eq!(out2["bound_project_path"], Value::Null);
    assert_eq!(out2["project_generation"], 0);

    server.abort.abort();
    let _ = std::fs::remove_dir_all(&temp_root);
}

#[test]
fn trusted_workspace_is_trusted_inner_enforces_fail_closed_trust() {
    let base = std::env::temp_dir().join(format!(
        "qmai-trust-ipc-{}",
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0)
    ));
    let trusted_root = base.join("trusted_root");
    let trusted_child = trusted_root.join("book_a");
    let untrusted_dir = base.join("untrusted_dir");
    std::fs::create_dir_all(&trusted_child).expect("create trusted child");
    std::fs::create_dir_all(&untrusted_dir).expect("create untrusted dir");

    let store = trusted_workspaces::TrustedWorkspacesStore::in_memory();
    store
        .add_root(trusted_root.to_str().expect("utf8 path"))
        .expect("add trusted root");

    assert!(trusted_workspace_is_trusted_inner(&store, trusted_root.to_str().unwrap()).unwrap());
    assert!(trusted_workspace_is_trusted_inner(&store, trusted_child.to_str().unwrap()).unwrap());
    assert!(!trusted_workspace_is_trusted_inner(&store, untrusted_dir.to_str().unwrap()).unwrap());
    assert!(!trusted_workspace_is_trusted_inner(&store, "").unwrap());
    assert!(!trusted_workspace_is_trusted_inner(
        &store,
        base.join("non_existent_dir").to_str().unwrap()
    )
    .unwrap());

    let _ = std::fs::remove_dir_all(&base);
}

#[test]
fn def_w2_076_rotate_token_result_surfaces_ide_sync_warning_and_preserves_token_status() {
    let status = build_token_status(Some("nb_rotated_token_secret_1234"));
    let ok_res = build_rotate_token_result(status.clone(), Ok(true));
    let ok_json = serde_json::to_value(&ok_res).expect("serialize ok rotate result");
    assert_eq!(ok_json["configured"], true);
    assert_eq!(ok_json["prefix"], "nb_r");
    assert_eq!(ok_json["ideConfigSynced"], true);
    assert!(ok_json.get("ideSyncWarning").is_none());

    let warn_res =
        build_rotate_token_result(status, Err("permission denied on mcp_config.json".into()));
    let warn_json = serde_json::to_value(&warn_res).expect("serialize warning rotate result");
    assert_eq!(warn_json["configured"], true);
    assert_eq!(warn_json["length"], 28);
    assert_eq!(warn_json["ideConfigSynced"], false);
    let warning = warn_json["ideSyncWarning"]
        .as_str()
        .expect("ideSyncWarning must be present on sync failure");
    assert!(warning.contains("permission denied on mcp_config.json"));
    assert!(!warning.contains("nb_rotated_token_secret_1234"));
}

#[tokio::test]
async fn d1_d2_http_strict_profile_cap_and_anti_oracle_session_isolation() {
    let tokens = test_tokens();
    let state = ServerState {
        tokens: tokens.clone(),
        port: 0,
        registry: Arc::new(tools::build_registry()),
        ctx: Arc::new(ToolContext::for_test()),
        sessions: Arc::new(session::SessionRegistry::new()),
        trusted_workspaces: Arc::new(trusted_workspaces::TrustedWorkspacesStore::in_memory()),
        granted_scope: session::SessionScope::Full,
        previous_tokens: None,
        live_tokens: std::sync::RwLock::new(None),
        embedded_channel_secret: String::new(),
        revoked: std::sync::atomic::AtomicBool::new(false),
        rate_limiter: RateLimiter::default_policy(),
    };
    let server = serve(state, 0).await.expect("start server");
    assert_eq!(
        server.binding().token_fingerprint,
        tokens.combined_fingerprint(),
        "RunningServer::binding must expose combined_fingerprint across all 4 tokens"
    );
    let base_url = format!("http://127.0.0.1:{}/mcp", server.port);
    let client = reqwest::Client::new();

    // D1：所有受限档位跨档 initialize 均在建会话前返回 HTTP 403 MCP_PROFILE_ESCALATION_FORBIDDEN 且 0 会话创建。
    for (caller_profile, forbidden_targets) in [
        (
            ToolProfile::Reviewer,
            [
                ToolProfile::WriterSub,
                ToolProfile::Architect,
                ToolProfile::FullLegacy,
            ],
        ),
        (
            ToolProfile::WriterSub,
            [
                ToolProfile::Reviewer,
                ToolProfile::Architect,
                ToolProfile::FullLegacy,
            ],
        ),
        (
            ToolProfile::Architect,
            [
                ToolProfile::WriterSub,
                ToolProfile::Reviewer,
                ToolProfile::FullLegacy,
            ],
        ),
    ] {
        let caller_tok = tokens.token_for(caller_profile);
        for target in forbidden_targets {
            let resp = client
                .post(format!("{base_url}?profile={}", target.as_str()))
                .bearer_auth(caller_tok)
                .body(r#"{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}"#)
                .send()
                .await
                .expect("escalate init");
            assert_eq!(
                resp.status(),
                403,
                "{caller_profile:?} -> {target:?} must 403"
            );
            let body: Value = resp.json().await.expect("403 body");
            assert_eq!(body["code"], json!("MCP_PROFILE_ESCALATION_FORBIDDEN"));
            assert_eq!(body["tokenProfile"], json!(caller_profile.as_str()));
            assert_eq!(body["requestedProfile"], json!(target.as_str()));

            let del_resp = client
                .delete(format!("{base_url}?profile={}", target.as_str()))
                .bearer_auth(caller_tok)
                .send()
                .await
                .expect("escalate delete");
            assert_eq!(del_resp.status(), 403);
            let del_body: Value = del_resp.json().await.expect("403 delete body");
            assert_eq!(del_body["code"], json!("MCP_PROFILE_ESCALATION_FORBIDDEN"));
        }
    }
    assert!(
        server.sessions().is_empty(),
        "rejected cross-profile initialize calls must create 0 sessions"
    );

    // FullLegacy 缺省 profile 回落 WriterSub（41 工具），且支持显式初始化全部 4 档。
    let legacy_bare_init = client
        .post(&base_url)
        .bearer_auth(&tokens.full_legacy)
        .body(r#"{"jsonrpc":"2.0","id":2,"method":"initialize","params":{}}"#)
        .send()
        .await
        .expect("legacy bare init");
    assert_eq!(legacy_bare_init.status(), 200);
    let legacy_bare_sid = legacy_bare_init
        .headers()
        .get("mcp-session-id")
        .and_then(|v| v.to_str().ok())
        .expect("legacy bare sid")
        .to_string();
    assert_eq!(
        server.state.sessions.profile_of(&legacy_bare_sid),
        Some(ToolProfile::WriterSub)
    );
    assert_eq!(
        server.state.sessions.token_profile_of(&legacy_bare_sid),
        Some(ToolProfile::FullLegacy)
    );

    // WriterSub Token 创建合法会话，然后验证 D2 跨 Token 反存在性预言机隔离（404 POST / 204 静默 DELETE）。
    let writer_init = client
        .post(&base_url)
        .bearer_auth(&tokens.writer_sub)
        .body(r#"{"jsonrpc":"2.0","id":3,"method":"initialize","params":{}}"#)
        .send()
        .await
        .expect("writer init");
    assert_eq!(writer_init.status(), 200);
    let writer_sid = writer_init
        .headers()
        .get("mcp-session-id")
        .and_then(|v| v.to_str().ok())
        .expect("writer sid")
        .to_string();

    let unknown_post = client
        .post(&base_url)
        .bearer_auth(&tokens.reviewer)
        .header("mcp-session-id", "totally-non-existent-session")
        .body(r#"{"jsonrpc":"2.0","id":4,"method":"ping"}"#)
        .send()
        .await
        .expect("unknown sid post");
    assert_eq!(unknown_post.status(), 404);
    let unknown_body = unknown_post.text().await.expect("unknown body");

    let cross_post = client
        .post(&base_url)
        .bearer_auth(&tokens.reviewer)
        .header("mcp-session-id", &writer_sid)
        .body(r#"{"jsonrpc":"2.0","id":5,"method":"ping"}"#)
        .send()
        .await
        .expect("cross-token post");
    assert_eq!(cross_post.status(), 404);
    let cross_body = cross_post.text().await.expect("cross body");
    assert_eq!(
        cross_body, unknown_body,
        "cross-token POST 404 payload must be byte-for-byte identical to unknown session"
    );

    // 跨 Token DELETE 返回静默 204，但受害者会话仍存活且可继续使用。
    let cross_del = client
        .delete(&base_url)
        .bearer_auth(&tokens.reviewer)
        .header("mcp-session-id", &writer_sid)
        .send()
        .await
        .expect("cross-token delete");
    assert_eq!(cross_del.status(), 204);

    let owner_ping = client
        .post(&base_url)
        .bearer_auth(&tokens.writer_sub)
        .header("mcp-session-id", &writer_sid)
        .body(r#"{"jsonrpc":"2.0","id":6,"method":"ping"}"#)
        .send()
        .await
        .expect("owner ping");
    assert_eq!(
        owner_ping.status(),
        200,
        "victim session must remain usable after cross-token DELETE"
    );

    // 归属 Token DELETE 才真正删除会话。
    let owner_del = client
        .delete(&base_url)
        .bearer_auth(&tokens.writer_sub)
        .header("mcp-session-id", &writer_sid)
        .send()
        .await
        .expect("owner delete");
    assert_eq!(owner_del.status(), 204);

    let owner_after_del = client
        .post(&base_url)
        .bearer_auth(&tokens.writer_sub)
        .header("mcp-session-id", &writer_sid)
        .body(r#"{"jsonrpc":"2.0","id":7,"method":"ping"}"#)
        .send()
        .await
        .expect("owner ping after delete");
    assert_eq!(owner_after_del.status(), 404);

    server.stop();
}

#[tokio::test]
async fn w3c6_start_with_mock_app_emits_and_handles_unknown_tool_and_delete() {
    let _global = crate::tauri_test_harness::global_test_serial_async().await;
    let mut ctx = tauri::test::mock_context(tauri::test::noop_assets());
    ctx.config_mut().identifier = format!(
        "com.nikobuddy.test.msw3c6.{}",
        uuid::Uuid::new_v4().simple()
    );
    let app = tauri::test::mock_builder()
        .build(ctx)
        .expect("build mock app");
    let tokens = test_tokens_with_writer("w3c6-mock-start");
    let bridge = state_bridge::StateBridgeState::new();
    let trusted = Arc::new(trusted_workspaces::TrustedWorkspacesStore::in_memory());
    let server = start(
        app.handle().clone(),
        bridge,
        trusted,
        0,
        tokens.clone(),
        session::SessionScope::Read,
    )
    .await
    .expect("start with MockRuntime");

    // L579: exercise the generic AppHandle emit_event closure created by start().
    let emitter = server.state.ctx.emit_event.as_ref().expect("emit_event");
    let _ = emitter(
        state_bridge::REQUEST_EVENT,
        json!({ "id": "w3c6-emit", "op": "project" }),
    );

    let client = reqwest::Client::builder().no_proxy().build().unwrap();
    let base_url = format!("http://127.0.0.1:{}/mcp", server.port);
    let init = client
        .post(&base_url)
        .bearer_auth(&tokens.writer_sub)
        .header("content-type", "application/json")
        .body(r#"{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}"#)
        .send()
        .await
        .expect("initialize");
    assert_eq!(init.status(), 200);
    let sid = init
        .headers()
        .get("mcp-session-id")
        .and_then(|v| v.to_str().ok())
        .expect("mcp-session-id")
        .to_string();

    // L302: unknown tool returns METHOD_NOT_FOUND error response.
    let unknown = client
        .post(&base_url)
        .bearer_auth(&tokens.writer_sub)
        .header("content-type", "application/json")
        .header("mcp-session-id", &sid)
        .body(r#"{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"w3c6.no_such_tool","arguments":{}}}"#)
        .send()
        .await
        .expect("unknown tool");
    assert_eq!(unknown.status(), 200);
    let body: Value = unknown.json().await.expect("unknown json");
    assert_eq!(body["error"]["code"], METHOD_NOT_FOUND);

    // L479: DELETE /mcp with active session id cleans up session and returns 204.
    let del = client
        .delete(&base_url)
        .bearer_auth(&tokens.writer_sub)
        .header("mcp-session-id", &sid)
        .send()
        .await
        .expect("delete session");
    assert_eq!(del.status(), 204);

    server.stop();
}

#[test]
fn w3c8_emitter_from_app_valid_and_invalid_event_name() {
    let _global = crate::tauri_test_harness::global_test_serial();
    let (app, _win) = crate::tauri_test_harness::build_mock_app(|b| b);
    let emitter = state_bridge::emitter_from_app(app.handle().clone());

    assert!(emitter(
        state_bridge::REQUEST_EVENT,
        json!({ "id": "w3c8-ok", "op": "project" }),
    )
    .is_ok());

    let err = emitter("bad event!", json!({ "id": "w3c8-bad" }))
        .expect_err("invalid event name must return Err");
    assert!(err.contains("bad event!"), "unexpected error: {err}");
}

#[tokio::test]
async fn w3c10_start_captures_managed_canon_state() {
    let _global = crate::tauri_test_harness::global_test_serial_async().await;
    let mut ctx = tauri::test::mock_context(tauri::test::noop_assets());
    ctx.config_mut().identifier = format!(
        "com.nikobuddy.test.msw3c10.{}",
        uuid::Uuid::new_v4().simple()
    );
    let app = tauri::test::mock_builder()
        .manage(crate::canon::commands::CanonCommandState::default())
        .build(ctx)
        .expect("build mock app with CanonCommandState");
    let tokens = test_tokens_with_writer("w3c10-canon-state");
    let bridge = state_bridge::StateBridgeState::new();
    let trusted = Arc::new(trusted_workspaces::TrustedWorkspacesStore::in_memory());
    let server = start(
        app.handle().clone(),
        bridge,
        trusted,
        0,
        tokens,
        session::SessionScope::Read,
    )
    .await
    .expect("start with managed CanonCommandState");

    assert!(server.state.ctx.canon_state.is_some());
    server.stop();
}

#[tokio::test]
async fn agy_1_6_1_client_auto_negotiates_2025_11_25_underscore_tools_annotations_and_profile_guards(
) {
    let tokens = test_tokens_with_writer("agy-161-writer-tok");
    let server = start_headless_for_test(tokens.clone(), session::SessionScope::Project)
        .await
        .expect("start headless mcp server");
    let base_url = format!("http://127.0.0.1:{}/mcp", server.port);
    let client = reqwest::Client::new();

    // 1. Simulate agy 1.6.1 initialize: User-Agent: antigravity-client/1.6.1 + protocolVersion 2025-11-25.
    let init_resp = client
        .post(&base_url)
        .bearer_auth(&tokens.writer_sub)
        .header("user-agent", "antigravity-client/1.6.1")
        .header("x-niko-profile", "writer-sub")
        .json(&json!({
            "jsonrpc": "2.0",
            "id": 1,
            "method": "initialize",
            "params": {
                "protocolVersion": "2025-11-25",
                "capabilities": {},
                "clientInfo": { "name": "antigravity-client", "version": "v1.0.0" }
            }
        }))
        .send()
        .await
        .expect("initialize");
    assert_eq!(init_resp.status(), 200);
    let sid = init_resp
        .headers()
        .get("mcp-session-id")
        .and_then(|v| v.to_str().ok())
        .expect("mcp-session-id")
        .to_string();
    let init_body: Value = init_resp.json().await.expect("init json");
    assert_eq!(init_body["result"]["protocolVersion"], "2025-11-25");

    // 2. tools/list returns underscore names (zero dots) + MCP annotations.
    let list_resp = client
        .post(&base_url)
        .bearer_auth(&tokens.writer_sub)
        .header("user-agent", "antigravity-client/1.6.1")
        .header("x-niko-profile", "writer-sub")
        .header("mcp-session-id", &sid)
        .json(&json!({
            "jsonrpc": "2.0",
            "id": 2,
            "method": "tools/list",
            "params": {}
        }))
        .send()
        .await
        .expect("tools/list");
    assert_eq!(list_resp.status(), 200);
    let list_body: Value = list_resp.json().await.expect("list json");
    let tools = list_body["result"]["tools"]
        .as_array()
        .expect("tools array");
    assert!(!tools.is_empty());
    assert!(tools
        .iter()
        .all(|t| !t["name"].as_str().unwrap().contains('.')));
    let info_tool = tools
        .iter()
        .find(|t| t["name"] == "app_info")
        .expect("app_info present");
    assert_eq!(info_tool["annotations"]["readOnlyHint"], true);
    assert_eq!(info_tool["annotations"]["destructiveHint"], false);
    let write_tool = tools
        .iter()
        .find(|t| t["name"] == "chapter_write")
        .expect("chapter_write present");
    assert_eq!(write_tool["annotations"]["readOnlyHint"], false);
    assert_eq!(write_tool["annotations"]["destructiveHint"], false);

    // 3. tools/call works with canonical (`app_info`/`app.info`) AND legacy aliases (`app_ping`/`app.ping`).
    for (rpc_id, name, args) in [
        (3, "app_info", json!({"action": "ping"})),
        (4, "app_ping", json!({})),
        (5, "app.ping", json!({})),
    ] {
        let call_resp = client
            .post(&base_url)
            .bearer_auth(&tokens.writer_sub)
            .header("mcp-session-id", &sid)
            .json(&json!({
                "jsonrpc": "2.0",
                "id": rpc_id,
                "method": "tools/call",
                "params": { "name": name, "arguments": args }
            }))
            .send()
            .await
            .expect("tools/call");
        assert_eq!(call_resp.status(), 200);
        let call_body: Value = call_resp.json().await.expect("call json");
        assert_eq!(call_body["result"]["isError"], false);
        let text = call_body["result"]["content"][0]["text"]
            .as_str()
            .expect("text");
        let parsed: Value = serde_json::from_str(text).expect("pong json");
        assert_eq!(parsed["pong"], true);
    }

    // 4. Hidden tool (`draft_record_review`) is STILL blocked by WriterSub profile,
    //    and replacementTools are formatted as underscore names for agy 1.6.1.
    let blocked_resp = client
        .post(&base_url)
        .bearer_auth(&tokens.writer_sub)
        .header("mcp-session-id", &sid)
        .json(&json!({
            "jsonrpc": "2.0",
            "id": 6,
            "method": "tools/call",
            "params": { "name": "draft_record_review", "arguments": {} }
        }))
        .send()
        .await
        .expect("blocked call");
    assert_eq!(blocked_resp.status(), 200);
    let blocked_body: Value = blocked_resp.json().await.expect("blocked json");
    assert_eq!(blocked_body["result"]["isError"], true);
    let blocked_text = blocked_body["result"]["content"][0]["text"]
        .as_str()
        .expect("blocked text");
    let blocked_payload: Value = serde_json::from_str(blocked_text).expect("blocked payload");
    assert_eq!(blocked_payload["code"], "TOOL_HIDDEN_BY_PROFILE");
    assert_eq!(blocked_payload["tool"], "draft_record_review");
    let blocked_msg = blocked_payload["message"].as_str().unwrap_or_default();
    assert!(
        blocked_msg.contains("gate_check") && blocked_msg.contains("draft_read"),
        "BUG-06: message should rewrite replacement tool to underscore, got: {blocked_msg}"
    );
    assert!(
        !blocked_msg.contains("gate.check") && !blocked_msg.contains("draft.read"),
        "BUG-06: message must not leak dot tool name, got: {blocked_msg}"
    );
    let replacements = blocked_payload["replacementTools"]
        .as_array()
        .expect("replacementTools");
    assert!(!replacements.is_empty());
    assert!(replacements
        .iter()
        .all(|r| !r.as_str().unwrap().contains('.')));

    server.stop();
}

#[tokio::test]
async fn underscore_naming_rewrites_text_results_errors_and_rejects_bad_http_param() {
    let srv_state = state("t");
    let reg = &srv_state.registry;

    // 1. format_tool_names_in_text: Dot early return, no-dot early return, trailing dots,
    //    unknown dot tokens, plain words, and non-ASCII UTF-8 characters.
    assert_eq!(
        format_tool_names_in_text("call project.state.", reg, session::ToolNamingStyle::Dot),
        "call project.state."
    );
    assert_eq!(
        format_tool_names_in_text("no dots here", reg, session::ToolNamingStyle::Underscore),
        "no dots here"
    );
    let formatted = format_tool_names_in_text(
        "请改用 project.state.. 或 draft.read.，不要调用 foo.bar、v2.49.0、plain 或 a.！",
        reg,
        session::ToolNamingStyle::Underscore,
    );
    assert_eq!(
        formatted,
        "请改用 project_state.. 或 draft_read.，不要调用 foo.bar、v2.49.0、plain 或 a.！"
    );

    // 2. rewrite_tool_result_names: Dot no-op, Underscore across objects, arrays, nested containers, primitives.
    let original = json!({
        "recommendedTools": ["project.state", "not.registered", 42],
        "replacementTools": ["chapter.write", "app.info"],
        "workflowHint": "next call project.state.",
        "nextStep": "run draft.read",
        "hint": "see rules.get",
        "note": "check workflow.next",
        "message": "done with outline.read.",
        "nested": {
            "hint": "use gate.check."
        },
        "steps": [
            { "nextStep": "call app.info." },
            "raw-string"
        ],
        "count": 3
    });
    let mut dot_val = original.clone();
    rewrite_tool_result_names(&mut dot_val, reg, session::ToolNamingStyle::Dot);
    assert_eq!(dot_val, original);

    let mut under_val = original.clone();
    rewrite_tool_result_names(&mut under_val, reg, session::ToolNamingStyle::Underscore);
    assert_eq!(
        under_val["recommendedTools"],
        json!(["project_state", "not.registered", 42])
    );
    assert_eq!(
        under_val["replacementTools"],
        json!(["chapter_write", "app_info"])
    );
    assert_eq!(under_val["workflowHint"], json!("next call project_state."));
    assert_eq!(under_val["nextStep"], json!("run draft_read"));
    assert_eq!(under_val["hint"], json!("see rules_get"));
    assert_eq!(under_val["note"], json!("check workflow_next"));
    assert_eq!(under_val["message"], json!("done with outline_read."));
    assert_eq!(under_val["nested"]["hint"], json!("use gate_check."));
    assert_eq!(under_val["steps"][0]["nextStep"], json!("call app_info."));
    assert_eq!(under_val["steps"][1], json!("raw-string"));

    let mut top_arr = json!([{ "hint": "call app.info." }, 99]);
    rewrite_tool_result_names(&mut top_arr, reg, session::ToolNamingStyle::Underscore);
    assert_eq!(top_arr[0]["hint"], json!("call app_info."));

    let mut top_null = Value::Null;
    rewrite_tool_result_names(&mut top_null, reg, session::ToolNamingStyle::Underscore);
    assert!(top_null.is_null());

    // 3. dispatch_as_with_session_and_naming: unknown tool, insufficient scope, INVALID_PARAMS, business error.
    let unknown = dispatch_as_with_session_and_naming(
        &srv_state,
        &req(
            "tools/call",
            Some(json!({ "name": "no_such_tool", "arguments": {} })),
        ),
        session::SessionScope::Project,
        session::ToolProfile::WriterSub,
        None,
        session::ToolNamingStyle::Underscore,
    )
    .await
    .expect("unknown response");
    assert_eq!(unknown["error"]["code"], json!(METHOD_NOT_FOUND));

    let denied = dispatch_as_with_session_and_naming(
        &srv_state,
        &req(
            "tools/call",
            Some(json!({ "name": "chapter_write", "arguments": {} })),
        ),
        session::SessionScope::Read,
        session::ToolProfile::WriterSub,
        None,
        session::ToolNamingStyle::Underscore,
    )
    .await
    .expect("scope denied response");
    assert_eq!(denied["result"]["isError"], json!(true));
    let denied_text = denied["result"]["content"][0]["text"].as_str().unwrap();
    assert!(denied_text.contains("chapter_write"), "{denied_text}");
    assert!(!denied_text.contains("chapter.write"), "{denied_text}");

    let invalid_params = dispatch_as_with_session_and_naming(
        &srv_state,
        &req(
            "tools/call",
            Some(json!({ "name": "director_check", "arguments": { "unexpected": true } })),
        ),
        session::SessionScope::Read,
        session::ToolProfile::WriterSub,
        None,
        session::ToolNamingStyle::Underscore,
    )
    .await
    .expect("invalid params response");
    assert_eq!(
        invalid_params["error"]["code"],
        json!(protocol::INVALID_PARAMS)
    );

    // Issue #114: direct tools/call enforces full JSON Schema validation (type/range/additionalProperties)
    let bad_type = dispatch_as_with_session_and_naming(
        &srv_state,
        &req(
            "tools/call",
            Some(json!({ "name": "outline.read", "arguments": { "volume": "not-an-int" } })),
        ),
        session::SessionScope::Read,
        session::ToolProfile::WriterSub,
        None,
        session::ToolNamingStyle::Dot,
    )
    .await
    .expect("bad type response");
    assert_eq!(bad_type["error"]["code"], json!(protocol::INVALID_PARAMS));
    assert!(bad_type["error"]["message"]
        .as_str()
        .unwrap_or_default()
        .contains("volume"));

    let bad_range = dispatch_as_with_session_and_naming(
        &srv_state,
        &req(
            "tools/call",
            Some(json!({ "name": "outline.read", "arguments": { "volumeNumber": 0 } })),
        ),
        session::SessionScope::Read,
        session::ToolProfile::WriterSub,
        None,
        session::ToolNamingStyle::Dot,
    )
    .await
    .expect("bad range response via volumeNumber alias");
    assert_eq!(bad_range["error"]["code"], json!(protocol::INVALID_PARAMS));
    assert!(bad_range["error"]["message"]
        .as_str()
        .unwrap_or_default()
        .contains("最小值 1"));

    let biz_err = dispatch_as_with_session_and_naming(
        &srv_state,
        &req(
            "tools/call",
            Some(json!({ "name": "draft_list", "arguments": {} })),
        ),
        session::SessionScope::Read,
        session::ToolProfile::WriterSub,
        None,
        session::ToolNamingStyle::Underscore,
    )
    .await
    .expect("business error response");
    assert_eq!(biz_err["result"]["isError"], json!(true));

    // 4. HTTP POST /mcp rejects invalid tool_names with 400 and invalid JSON / jsonrpc version with JSON-RPC errors.
    let server = start_test_server().await;
    let client = reqwest::Client::new();
    let bad_query = client
        .post(format!(
            "http://127.0.0.1:{}/mcp?tool_names=bogus",
            server.port
        ))
        .bearer_auth("secret-token")
        .body("{}")
        .send()
        .await
        .expect("bad tool_names query");
    assert_eq!(bad_query.status(), 400);

    let bad_json = client
        .post(format!("http://127.0.0.1:{}/mcp", server.port))
        .bearer_auth("secret-token")
        .body("not-json")
        .send()
        .await
        .expect("bad json");
    assert_eq!(bad_json.status(), 200);
    let bad_json_body: Value = bad_json.json().await.expect("parse_error json");
    assert_eq!(bad_json_body["error"]["code"], json!(PARSE_ERROR));

    let bad_ver = client
        .post(format!("http://127.0.0.1:{}/mcp", server.port))
        .bearer_auth("secret-token")
        .json(&json!({ "jsonrpc": "1.0", "id": 7, "method": "ping" }))
        .send()
        .await
        .expect("bad jsonrpc version");
    assert_eq!(bad_ver.status(), 200);
    let bad_ver_body: Value = bad_ver.json().await.expect("invalid_request json");
    assert_eq!(bad_ver_body["error"]["code"], json!(INVALID_REQUEST));

    server.stop();
}

#[tokio::test(flavor = "current_thread")]
async fn http_mcp_returns_423_when_app_is_locked_and_allows_after_unlock() {
    let _locked = crate::app_lock::TestLockedAppGuard::locked_async().await;
    assert!(crate::app_lock::is_currently_locked());

    let server = start_test_server().await;
    let client = reqwest::Client::builder()
        .no_proxy()
        .build()
        .expect("build loopback reqwest client");
    let url = format!("http://127.0.0.1:{}/mcp", server.port);

    // 1a. SEC-P1-5: 锁定态下未认证 / 伪造 Origin / 错令牌探测必须先返回 401/403，绝不通过 423 泄露锁状态
    let unauth_post = client
        .post(&url)
        .json(&json!({ "jsonrpc": "2.0", "id": 0, "method": "initialize" }))
        .send()
        .await
        .expect("unauth locked POST /mcp");
    assert_eq!(unauth_post.status().as_u16(), 401);

    let wrong_tok_post = client
        .post(&url)
        .bearer_auth("wrong-token")
        .json(&json!({ "jsonrpc": "2.0", "id": 0, "method": "initialize" }))
        .send()
        .await
        .expect("wrong token locked POST /mcp");
    assert_eq!(wrong_tok_post.status().as_u16(), 401);

    let evil_origin_post = client
        .post(&url)
        .header("Origin", "https://evil.example")
        .bearer_auth("secret-token")
        .json(&json!({ "jsonrpc": "2.0", "id": 0, "method": "initialize" }))
        .send()
        .await
        .expect("evil origin locked POST /mcp");
    assert_eq!(evil_origin_post.status().as_u16(), 403);

    let unauth_delete = client
        .delete(&url)
        .send()
        .await
        .expect("unauth locked DELETE /mcp");
    assert_eq!(unauth_delete.status().as_u16(), 401);

    // 1b. 已认证请求在锁定态下 POST /mcp 与 DELETE /mcp 一律返回 423 Locked
    let locked_post = client
        .post(&url)
        .bearer_auth("secret-token")
        .json(&json!({ "jsonrpc": "2.0", "id": 1, "method": "initialize" }))
        .send()
        .await
        .expect("locked POST /mcp");
    assert_eq!(locked_post.status().as_u16(), 423);
    let locked_post_body: Value = locked_post.json().await.expect("locked post body");
    assert_eq!(locked_post_body["ok"], json!(false));
    assert_eq!(
        locked_post_body["error"],
        json!("APP_LOCKED: application is locked")
    );

    let locked_delete = client
        .delete(&url)
        .bearer_auth("secret-token")
        .send()
        .await
        .expect("locked DELETE /mcp");
    assert_eq!(locked_delete.status().as_u16(), 423);
    let locked_delete_body: Value = locked_delete.json().await.expect("locked delete body");
    assert_eq!(locked_delete_body["ok"], json!(false));
    assert_eq!(
        locked_delete_body["error"],
        json!("APP_LOCKED: application is locked")
    );

    // 2. 解锁后恢复正常放行
    crate::app_lock::__set_unlocked_for_test(true);
    assert!(!crate::app_lock::is_currently_locked());
    let unlocked_post = client
        .post(&url)
        .bearer_auth("secret-token")
        .json(&json!({ "jsonrpc": "2.0", "id": 2, "method": "initialize" }))
        .send()
        .await
        .expect("unlocked POST /mcp");
    assert_eq!(unlocked_post.status().as_u16(), 200);
    assert!(unlocked_post.headers().get("mcp-session-id").is_some());

    // 3. 主动调用 app_lock_lock_now 后立即再次阻断为 423
    assert_eq!(
        crate::app_lock::app_lock_lock_now().unwrap(),
        crate::app_lock::LockState::Locked
    );
    let relocked_post = client
        .post(&url)
        .bearer_auth("secret-token")
        .json(&json!({ "jsonrpc": "2.0", "id": 3, "method": "ping" }))
        .send()
        .await
        .expect("relocked POST /mcp");
    assert_eq!(relocked_post.status().as_u16(), 423);

    server.stop();
}

#[tokio::test]
async fn g23_http_clipper_token_is_rejected_on_mcp_and_mcp_tokens_rejected_on_clipper() {
    let mcp_tokens = test_tokens();
    let clipper_token = "clipper-only-token-g23-isolated-0123456789abcdef";
    let state = ServerState {
        tokens: mcp_tokens.clone(),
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
    };
    state.configure_clipper_auth(
        clipper_token.to_string(),
        Arc::new(clipper_auth::ClipperExtensionAllowlist::in_memory()),
    );
    let server = serve(state, 0).await.expect("start server");
    let client = reqwest::Client::builder()
        .no_proxy()
        .build()
        .expect("build loopback client");
    let mcp_url = format!("http://127.0.0.1:{}/mcp", server.port);
    let clipper_url = format!("http://127.0.0.1:{}/clipper/status", server.port);

    // 1. Clipper 专属令牌访问 /clipper/status 成功（200）
    let clip_ok = client
        .get(&clipper_url)
        .bearer_auth(clipper_token)
        .send()
        .await
        .expect("GET /clipper/status with clipper token");
    assert_eq!(clip_ok.status().as_u16(), 200);

    // 2. Clipper 专属令牌访问 POST /mcp（initialize / tools/list）与 DELETE /mcp 必须被拒（401）
    for payload in [
        json!({ "jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {} }),
        json!({ "jsonrpc": "2.0", "id": 2, "method": "tools/list", "params": {} }),
    ] {
        let mcp_post_rejected = client
            .post(&mcp_url)
            .bearer_auth(clipper_token)
            .json(&payload)
            .send()
            .await
            .expect("POST /mcp with clipper token");
        assert_eq!(
            mcp_post_rejected.status().as_u16(),
            401,
            "Clipper token MUST NEVER be accepted on POST /mcp"
        );
    }

    let mcp_del_rejected = client
        .delete(&mcp_url)
        .bearer_auth(clipper_token)
        .send()
        .await
        .expect("DELETE /mcp with clipper token");
    assert_eq!(
        mcp_del_rejected.status().as_u16(),
        401,
        "Clipper token MUST NEVER be accepted on DELETE /mcp"
    );

    // 3. 全部 4 档 MCP profile 令牌访问 POST /mcp 成功（200），但访问 /clipper/status 均被拒（401）
    for (profile, tok) in mcp_tokens.entries() {
        let mcp_ok = client
            .post(&mcp_url)
            .bearer_auth(tok)
            .json(&json!({ "jsonrpc": "2.0", "id": 3, "method": "initialize", "params": {} }))
            .send()
            .await
            .expect("POST /mcp with MCP profile token");
        assert_eq!(
            mcp_ok.status().as_u16(),
            200,
            "MCP {profile:?} token should work on /mcp"
        );

        let clip_rejected = client
            .get(&clipper_url)
            .bearer_auth(tok)
            .send()
            .await
            .expect("GET /clipper/status with MCP profile token");
        assert_eq!(
            clip_rejected.status().as_u16(),
            401,
            "MCP {profile:?} token MUST NEVER be accepted on /clipper/*"
        );
    }

    server.stop();
}

#[cfg(test)]
fn seed_resource_fixture_file(root: &std::path::Path, segments: &[&str], content: &str) {
    use std::io::Write as _;
    let mut path = root.to_path_buf();
    for seg in segments {
        path.push(seg);
    }
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).unwrap();
    }
    let mut file = std::fs::File::create(&path).unwrap();
    file.write_all(content.as_bytes()).unwrap();
}

#[tokio::test]
async fn issue_178_3_read_only_resources_prompts_and_32602_guidance_preserve_tool_freeze() {
    // 准备临时小说项目目录，挂载至会话绑定 + 受信任工作区，零写盘验证 4 个只读 URI 与 1 个动态 Prompt。
    let dir = std::env::temp_dir().join(format!(
        "nb-mcp-resources-178-{}",
        uuid::Uuid::new_v4().simple()
    ));
    seed_resource_fixture_file(
        &dir,
        &[".novel", "status.json"],
        r#"{"schema_version":"1","status":"drafting","current_chapter":2}"#,
    );
    seed_resource_fixture_file(
        &dir,
        &["QM", "outlines", "vol-1.md"],
        "# 第一卷\n第一章：青铜钟响。",
    );
    seed_resource_fixture_file(
        &dir,
        &["QM", "chapters", "chapter-001.md"],
        "# 第一章 钟声\n长夜未央，铜钟三鸣。",
    );
    seed_resource_fixture_file(
        &dir,
        &["QM", "entities", "bronze-bell.md"],
        "# 青铜古钟\n镇山重器。",
    );

    let srv = state("res-tok");
    let dir_str = dir.to_string_lossy().replace('\\', "/");
    srv.trusted_workspaces
        .add_root(&dir_str)
        .expect("trust temp dir");
    let sid = srv
        .sessions
        .create_at_with_client_profile_token_naming_and_mode(
            session::SessionScope::Read,
            session::now_ms(),
            None,
            None,
            session::ToolProfile::Reviewer,
            session::ToolProfile::Reviewer,
            session::ToolNamingStyle::Dot,
            session::ToolExposureMode::Full,
        );
    assert!(srv.sessions.bind_project(&sid, dir_str.clone()).is_some());

    // 1. initialize 声明 resources + prompts（不含 notifications），且 tools/list 严格保持 54 顶层 / 28 特权
    let init = dispatch(&srv, &req("initialize", None))
        .await
        .expect("init");
    assert!(init["result"]["capabilities"]["resources"].is_object());
    assert!(init["result"]["capabilities"]["prompts"].is_object());
    assert!(init["result"]["capabilities"]
        .get("notifications")
        .is_none());
    assert_eq!(srv.registry.len(), 54);
    assert_eq!(srv.registry.privileged_tools().len(), 28);

    // 2. resources/list 返回 4 个只读 URI；resources/templates/list 返回 novel://chapter/{n}
    let res_list = dispatch_as_with_session(
        &srv,
        &req("resources/list", None),
        session::SessionScope::Read,
        session::ToolProfile::Reviewer,
        Some(&sid),
    )
    .await
    .expect("resources/list");
    let uris: Vec<&str> = res_list["result"]["resources"]
        .as_array()
        .expect("resources array")
        .iter()
        .filter_map(|r| r["uri"].as_str())
        .collect();
    assert_eq!(
        uris,
        vec![
            "novel://project/status",
            "novel://outline",
            "novel://chapter/{n}",
            "novel://canon/summary"
        ]
    );

    let tpl_list = dispatch_as_with_session(
        &srv,
        &req("resources/templates/list", None),
        session::SessionScope::Read,
        session::ToolProfile::Reviewer,
        Some(&sid),
    )
    .await
    .expect("resources/templates/list");
    assert_eq!(
        tpl_list["result"]["resourceTemplates"][0]["uriTemplate"],
        json!("novel://chapter/{n}")
    );

    // 3. 逐一读取 4 个只读 URI
    let r_status = dispatch_as_with_session(
        &srv,
        &req(
            "resources/read",
            Some(json!({ "uri": "novel://project/status" })),
        ),
        session::SessionScope::Read,
        session::ToolProfile::Reviewer,
        Some(&sid),
    )
    .await
    .expect("read status");
    let status_text = r_status["result"]["contents"][0]["text"]
        .as_str()
        .expect("status text");
    assert!(status_text.contains("\"status\":\"drafting\""));
    assert!(status_text.contains("\"current_chapter\":2"));

    let r_outline = dispatch_as_with_session(
        &srv,
        &req("resources/read", Some(json!({ "uri": "novel://outline" }))),
        session::SessionScope::Read,
        session::ToolProfile::Reviewer,
        Some(&sid),
    )
    .await
    .expect("read outline");
    let outline_text = r_outline["result"]["contents"][0]["text"]
        .as_str()
        .expect("outline text");
    assert!(outline_text.contains("青铜钟响"));

    let r_ch1 = dispatch_as_with_session(
        &srv,
        &req(
            "resources/read",
            Some(json!({ "uri": "novel://chapter/1" })),
        ),
        session::SessionScope::Read,
        session::ToolProfile::Reviewer,
        Some(&sid),
    )
    .await
    .expect("read chapter 1");
    assert_eq!(
        r_ch1["result"]["contents"][0]["mimeType"],
        json!("text/markdown")
    );
    let ch1_text = r_ch1["result"]["contents"][0]["text"]
        .as_str()
        .expect("chapter text");
    assert!(ch1_text.contains("铜钟三鸣"));

    let r_canon = dispatch_as_with_session(
        &srv,
        &req(
            "resources/read",
            Some(json!({ "uri": "novel://canon/summary" })),
        ),
        session::SessionScope::Read,
        session::ToolProfile::Reviewer,
        Some(&sid),
    )
    .await
    .expect("read canon summary");
    let canon_text = r_canon["result"]["contents"][0]["text"]
        .as_str()
        .expect("canon text");
    assert!(canon_text.contains("bronze-bell.md"));

    // 4. 越界 / 穿越 / 非 novel:// URI 一律拒绝（-32602）
    for bad_uri in [
        "file:///etc/passwd",
        "http://127.0.0.1:45871/mcp",
        "novel://../secret",
        "novel://chapter/0",
        "novel://chapter/-1",
        "novel://chapter/1/../2",
        "novel://chapter/{n}",
        "novel://chapter/1?x=1",
        "novel://unknown/path",
    ] {
        let rej = dispatch_as_with_session(
            &srv,
            &req("resources/read", Some(json!({ "uri": bad_uri }))),
            session::SessionScope::Read,
            session::ToolProfile::Reviewer,
            Some(&sid),
        )
        .await
        .expect("bad uri response");
        assert_eq!(
            rej["error"]["code"],
            json!(protocol::INVALID_PARAMS),
            "disallowed uri `{bad_uri}` must return -32602: {rej}"
        );
    }

    // 存在合法语法但章节不存在时返回 -32002 RESOURCE_NOT_FOUND
    let missing_ch = dispatch_as_with_session(
        &srv,
        &req(
            "resources/read",
            Some(json!({ "uri": "novel://chapter/99" })),
        ),
        session::SessionScope::Read,
        session::ToolProfile::Reviewer,
        Some(&sid),
    )
    .await
    .expect("missing chapter response");
    assert_eq!(
        missing_ch["error"]["code"],
        json!(resources::RESOURCE_NOT_FOUND)
    );

    // 5. prompts/list 返回 1 个模板，prompts/get 渲染动态只读简报且拒绝非法参数
    let p_list = dispatch_as_with_session(
        &srv,
        &req("prompts/list", None),
        session::SessionScope::Read,
        session::ToolProfile::Reviewer,
        Some(&sid),
    )
    .await
    .expect("prompts/list");
    let prompts = p_list["result"]["prompts"]
        .as_array()
        .expect("prompts array");
    assert_eq!(prompts.len(), 1);
    assert_eq!(prompts[0]["name"], json!("novel_chapter_brief"));

    let p_get = dispatch_as_with_session(
        &srv,
        &req(
            "prompts/get",
            Some(json!({
                "name": "novel_chapter_brief",
                "arguments": { "chapterNumber": "1", "mode": "review" }
            })),
        ),
        session::SessionScope::Read,
        session::ToolProfile::Reviewer,
        Some(&sid),
    )
    .await
    .expect("prompts/get");
    let prompt_text = p_get["result"]["messages"][0]["content"]["text"]
        .as_str()
        .expect("prompt text");
    assert!(prompt_text.contains("Chapter 1 Brief (mode: review)"));
    assert!(prompt_text.contains("Consistency(P0) > Anti-AI(P1) > Quality(P2)"));
    assert!(prompt_text.contains("青铜钟响"));

    let bad_prompt = dispatch_as_with_session(
        &srv,
        &req(
            "prompts/get",
            Some(json!({
                "name": "novel_chapter_brief",
                "arguments": { "chapterNumber": "0" }
            })),
        ),
        session::SessionScope::Read,
        session::ToolProfile::Reviewer,
        Some(&sid),
    )
    .await
    .expect("bad prompt response");
    assert_eq!(bad_prompt["error"]["code"], json!(protocol::INVALID_PARAMS));

    // 6. 合并工具缺少必填参数经 JSON-RPC dispatch 返回 -32602 并携带当前 action 必填字段与示例调用
    let bad_call = dispatch_as_with_session(
        &srv,
        &req(
            "tools/call",
            Some(json!({
                "name": "canon.query",
                "arguments": { "action": "facts_known_by" }
            })),
        ),
        session::SessionScope::Read,
        session::ToolProfile::Reviewer,
        Some(&sid),
    )
    .await
    .expect("bad consolidated call");
    assert_eq!(bad_call["error"]["code"], json!(protocol::INVALID_PARAMS));
    let err_msg = bad_call["error"]["message"]
        .as_str()
        .expect("error message");
    assert!(err_msg.contains("action `facts_known_by` 必填字段:"));
    assert!(err_msg.contains("pov"));
    assert!(err_msg.contains("示例调用:"));

    let _ = std::fs::remove_dir_all(&dir);
}
