// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use super::*;
use std::sync::{Arc, Mutex};

struct StubMcpControlBackend {
    source: McpPortSource,
    calls: Mutex<Vec<String>>,
}

impl McpControlBackend for StubMcpControlBackend {
    fn port_source(&self) -> McpPortSource {
        self.source
    }

    fn set_port(
        &self,
        port: u16,
        sync_antigravity_config: bool,
    ) -> ToolFuture<'static, Result<Value, ToolError>> {
        self.calls
            .lock()
            .unwrap()
            .push(format!("set_port:{port}:{sync_antigravity_config}"));
        Box::pin(async move {
            Ok(json!({
                "previousPort": 45871,
                "port": port,
                "endpoint": format!("http://127.0.0.1:{port}/mcp"),
                "persisted": true,
                "portSource": "persisted",
                "antigravityConfigSynced": sync_antigravity_config,
                "reconnectRequired": port != 45871,
            }))
        })
    }

    fn sync_client_config(
        &self,
        profile: ToolProfile,
        dual_profile: bool,
        compact: bool,
        scope: Option<String>,
        project_path: Option<String>,
    ) -> ToolFuture<'static, Result<Value, ToolError>> {
        self.calls.lock().unwrap().push(format!(
            "sync:{}:{dual_profile}:{compact}:{}:{}",
            profile.as_str(),
            scope.as_deref().unwrap_or("global"),
            project_path.as_deref().unwrap_or("")
        ));
        Box::pin(async move {
            Ok(json!({
                "configPath": "/mock/.gemini/config/mcp_config.json",
                "serverNames": if dual_profile {
                    json!(["niko-buddy-writer", "niko-buddy-reviewer"])
                } else {
                    json!(["niko-buddy"])
                },
                "port": 45871,
                "endpoint": "http://127.0.0.1:45871/mcp",
                "compact": compact,
            }))
        })
    }
}

#[tokio::test]
async fn mcp_set_port_validates_bounds_and_dispatches_to_backend() {
    let mut ctx = ToolContext::for_test();
    ctx.port = 45871;
    // 缺后端时报错
    let err = McpSetPortTool
        .call(&ctx, &json!({ "port": 45888 }))
        .await
        .expect_err("missing backend must fail");
    assert!(err.message.contains("MCP 控制后端不可用"));

    let backend = Arc::new(StubMcpControlBackend {
        source: McpPortSource::Env,
        calls: Mutex::new(Vec::new()),
    });
    ctx.mcp_control = Some(backend.clone());

    // 非法端口拒绝
    assert!(McpSetPortTool
        .call(&ctx, &json!({ "port": 80 }))
        .await
        .is_err());
    assert!(McpSetPortTool
        .call(&ctx, &json!({ "port": 70000 }))
        .await
        .is_err());
    assert!(McpSetPortTool.call(&ctx, &json!({})).await.is_err());

    // 合法端口通过
    let out = McpSetPortTool
        .call(
            &ctx,
            &json!({ "port": 45888, "syncAntigravityConfig": false }),
        )
        .await
        .expect("valid port");
    assert_eq!(out["port"], json!(45888));
    assert_eq!(out["endpoint"], json!("http://127.0.0.1:45888/mcp"));
    assert_eq!(out["reconnectRequired"], json!(true));
    assert_eq!(backend.port_source(), McpPortSource::Env);
    assert_eq!(
        *backend.calls.lock().unwrap(),
        vec!["set_port:45888:false".to_string()]
    );
}

#[tokio::test]
async fn mcp_sync_client_config_validates_and_dispatches_to_backend() {
    let mut ctx = ToolContext::for_test();
    let backend = Arc::new(StubMcpControlBackend {
        source: McpPortSource::Default,
        calls: Mutex::new(Vec::new()),
    });
    ctx.mcp_control = Some(backend.clone());

    // 非法 profile 拒绝
    assert!(McpSyncClientConfigTool
        .call(&ctx, &json!({ "profile": "root" }))
        .await
        .is_err());

    // 默认参数与显式双档参数
    let default_res = McpSyncClientConfigTool
        .call(&ctx, &json!({}))
        .await
        .expect("default sync");
    assert_eq!(default_res["serverNames"], json!(["niko-buddy"]));

    let dual_res = McpSyncClientConfigTool
        .call(
            &ctx,
            &json!({ "profile": "architect", "dualProfile": true, "compact": false }),
        )
        .await
        .expect("dual sync");
    assert_eq!(
        dual_res["serverNames"],
        json!(["niko-buddy-writer", "niko-buddy-reviewer"])
    );
    assert_eq!(
        *backend.calls.lock().unwrap(),
        vec![
            "sync:writer-sub:false:true:global:".to_string(),
            "sync:architect:true:false:global:".to_string()
        ]
    );
}

#[tokio::test]
async fn mcp_control_tools_cover_schema_scope_audit_write_and_error_paths() {
    assert_eq!(McpSetPortTool.required_scope(), SessionScope::Settings);
    assert!(!McpSetPortTool.description().is_empty());
    assert!(McpSetPortTool.input_schema().is_object());
    assert_eq!(
        McpSyncClientConfigTool.required_scope(),
        SessionScope::Settings
    );
    assert!(!McpSyncClientConfigTool.description().is_empty());
    assert!(McpSyncClientConfigTool.input_schema().is_object());

    // Missing backend on mcp.sync_client_config
    let empty_ctx = ToolContext::for_test();
    assert!(McpSyncClientConfigTool
        .call(&empty_ctx, &json!({}))
        .await
        .is_err());

    // Temp project + mock bridge emitter so append_best_effort_project_audit writes real JSONL
    let proj = std::env::temp_dir().join(format!(
        "nb-mcp-control-audit-{}",
        uuid::Uuid::new_v4().simple()
    ));
    std::fs::create_dir_all(&proj).expect("create temp project");
    let proj_str = proj.to_string_lossy().into_owned();

    let mut ctx = ToolContext::for_test();
    ctx.port = 45871;
    let bridge = ctx.bridge.clone();
    let proj_for_cb = proj_str.clone();
    ctx.emit_event = Some(Arc::new(move |_ev, payload| {
        let id = payload["id"].as_str().unwrap().to_string();
        bridge.resolve(
            &id,
            crate::mcp_server::state_bridge::BridgeOutcome {
                ok: true,
                value: Some(json!({ "projectPath": proj_for_cb })),
                error: None,
            },
        );
        Ok(())
    }));
    let backend = Arc::new(StubMcpControlBackend {
        source: McpPortSource::Persisted,
        calls: Mutex::new(Vec::new()),
    });
    ctx.mcp_control = Some(backend);

    // Invalid types/unknown params rejected
    assert!(McpSetPortTool
        .call(&ctx, &json!({ "port": "45888" }))
        .await
        .is_err());
    assert!(McpSetPortTool
        .call(
            &ctx,
            &json!({ "port": 45888, "syncAntigravityConfig": "yes" })
        )
        .await
        .is_err());
    assert!(McpSetPortTool
        .call(&ctx, &json!({ "port": 45888, "extra": 1 }))
        .await
        .is_err());
    assert!(McpSyncClientConfigTool
        .call(&ctx, &json!({ "dualProfile": "yes" }))
        .await
        .is_err());
    assert!(McpSyncClientConfigTool
        .call(&ctx, &json!({ "compact": 1 }))
        .await
        .is_err());
    assert!(McpSyncClientConfigTool
        .call(&ctx, &json!({ "extra": true }))
        .await
        .is_err());

    // Successful call records project audit JSONL and injects auditLogPath
    let out = McpSetPortTool
        .call(&ctx, &json!({ "port": 45890 }))
        .await
        .expect("audited mcp.set_port ok");
    let audit_path = out["auditLogPath"]
        .as_str()
        .expect("auditLogPath populated");
    let audit_body = std::fs::read_to_string(audit_path).expect("read audit log");
    assert!(audit_body.contains("mcp.set_port"));
    assert!(audit_body.contains("mcp_server_port"));

    // Best-effort audit skipped cleanly when emit_event is None (project_path fails)
    let mut no_emit_ctx = ToolContext::for_test();
    no_emit_ctx.mcp_control = Some(Arc::new(StubMcpControlBackend {
        source: McpPortSource::Default,
        calls: Mutex::new(Vec::new()),
    }));
    let no_emit_out = McpSetPortTool
        .call(&no_emit_ctx, &json!({ "port": 45891 }))
        .await
        .expect("mcp.set_port ok without emit_event");
    assert!(no_emit_out.get("auditLogPath").is_none());

    // Best-effort audit skipped cleanly when projectPath is a regular file (open_audit_log fails)
    let file_as_proj = proj.join("not-a-dir.txt");
    std::fs::write(&file_as_proj, b"x").expect("write file_as_proj");
    let mut bad_proj_ctx = ToolContext::for_test();
    let bad_bridge = bad_proj_ctx.bridge.clone();
    let bad_proj_str = file_as_proj.to_string_lossy().into_owned();
    bad_proj_ctx.emit_event = Some(Arc::new(move |_ev, payload| {
        let id = payload["id"].as_str().unwrap().to_string();
        bad_bridge.resolve(
            &id,
            crate::mcp_server::state_bridge::BridgeOutcome {
                ok: true,
                value: Some(json!({ "projectPath": bad_proj_str })),
                error: None,
            },
        );
        Ok(())
    }));
    bad_proj_ctx.mcp_control = Some(Arc::new(StubMcpControlBackend {
        source: McpPortSource::Env,
        calls: Mutex::new(Vec::new()),
    }));
    let bad_proj_out = McpSetPortTool
        .call(&bad_proj_ctx, &json!({ "port": 45892 }))
        .await
        .expect("mcp.set_port ok when audit path unwritable");
    assert!(bad_proj_out.get("auditLogPath").is_none());

    // Non-object backend return skips auditLogPath injection cleanly
    struct ScalarBackend;
    impl McpControlBackend for ScalarBackend {
        fn port_source(&self) -> McpPortSource {
            McpPortSource::Cli
        }
        fn set_port(
            &self,
            _port: u16,
            _sync: bool,
        ) -> ToolFuture<'static, Result<Value, ToolError>> {
            Box::pin(async { Ok(json!(true)) })
        }
        fn sync_client_config(
            &self,
            _profile: ToolProfile,
            _dual: bool,
            _compact: bool,
            _scope: Option<String>,
            _project_path: Option<String>,
        ) -> ToolFuture<'static, Result<Value, ToolError>> {
            Box::pin(async { Ok(json!(true)) })
        }
    }
    let mut scalar_ctx = ToolContext::for_test();
    scalar_ctx.mcp_control = Some(Arc::new(ScalarBackend));
    let scalar_out = McpSetPortTool
        .call(&scalar_ctx, &json!({ "port": 45893 }))
        .await
        .expect("scalar backend ok");
    assert_eq!(scalar_out, json!(true));

    let _ = std::fs::remove_dir_all(&proj);
}

#[tokio::test]
async fn wave_b_sync_client_config_validates_project_scope_and_untrusted_path() {
    let proj = std::env::temp_dir().join(format!(
        "niko-buddy-sync-scope-{}",
        uuid::Uuid::new_v4().simple()
    ));
    std::fs::create_dir_all(&proj).expect("mkdir proj");
    let proj_str = proj.to_string_lossy().to_string();

    let backend = Arc::new(StubMcpControlBackend {
        source: McpPortSource::Persisted,
        calls: Mutex::new(Vec::new()),
    });
    let mut ctx = ToolContext::for_test();
    let bridge = ctx.bridge.clone();
    let active_proj = proj_str.clone();
    ctx.emit_event = Some(Arc::new(move |_ev, payload| {
        let id = payload["id"].as_str().unwrap().to_string();
        bridge.resolve(
            &id,
            crate::mcp_server::state_bridge::BridgeOutcome {
                ok: true,
                value: Some(json!({ "projectPath": active_proj })),
                error: None,
            },
        );
        Ok(())
    }));
    ctx.mcp_control = Some(backend.clone());

    // scope = "project" matching active project succeeds
    let out_proj = McpSyncClientConfigTool
        .call(
            &ctx,
            &json!({ "scope": "project", "projectPath": proj_str }),
        )
        .await
        .expect("project scope matching active succeeds");
    assert_eq!(out_proj["port"], json!(45871));

    // scope = "all" dispatches cleanly
    let out_all = McpSyncClientConfigTool
        .call(&ctx, &json!({ "scope": "all" }))
        .await
        .expect("all scope succeeds");
    assert_eq!(out_all["port"], json!(45871));

    // explicit untrusted projectPath outside active project is rejected
    let bad_path = std::env::temp_dir().join(format!(
        "niko-buddy-untrusted-{}",
        uuid::Uuid::new_v4().simple()
    ));
    let err = McpSyncClientConfigTool
        .call(
            &ctx,
            &json!({ "scope": "project", "projectPath": bad_path.to_string_lossy() }),
        )
        .await
        .expect_err("untrusted projectPath must be rejected");
    assert_eq!(err.code, crate::mcp_server::protocol::INVALID_PARAMS);

    let recorded = backend.calls.lock().unwrap().clone();
    assert!(recorded.iter().any(|c| c.contains(":project:")));
    assert!(recorded.iter().any(|c| c.contains(":all:")));

    let _ = std::fs::remove_dir_all(&proj);
}
