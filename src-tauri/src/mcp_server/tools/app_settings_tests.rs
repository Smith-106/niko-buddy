use std::path::PathBuf;
use std::sync::Arc;

use super::*;
use crate::mcp_server::protocol::{INTERNAL_ERROR, INVALID_PARAMS};
use crate::mcp_server::registry::McpTool;
use crate::mcp_server::session::ToolProfile;
use crate::mcp_server::state_bridge::{BridgeOutcome, StateBridgeState};

struct TempDirGuard(PathBuf);

impl TempDirGuard {
    fn new(tag: &str) -> Self {
        let path = std::env::temp_dir().join(format!(
            "nb-app-settings-{tag}-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(&path).expect("create temp dir");
        Self(path)
    }
}

impl Drop for TempDirGuard {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

fn ctx_with_bridge<F>(
    port: u16,
    scope: SessionScope,
    profile: ToolProfile,
    handler: F,
) -> ToolContext
where
    F: Fn(&Value) -> BridgeOutcome + Send + Sync + 'static,
{
    let bridge = StateBridgeState::new();
    let bridge_clone = bridge.clone();
    let mut ctx = ToolContext::for_test();
    ctx.bridge = bridge;
    ctx.port = port;
    ctx.caller_scope = scope;
    ctx.caller_profile = profile;
    ctx.emit_event = Some(Arc::new(move |_event, payload| {
        let id = payload["id"]
            .as_str()
            .expect("bridge payload id")
            .to_string();
        let outcome = handler(&payload);
        assert!(bridge_clone.resolve(&id, outcome));
        Ok(())
    }));
    ctx
}

#[test]
fn app_settings_tools_metadata_and_value_hash_contracts() {
    assert_eq!(AppStatusTool.name(), "app.status");
    assert!(!AppStatusTool.description().is_empty());
    assert_eq!(AppStatusTool.input_schema()["type"], "object");

    assert_eq!(SettingsSchemaTool.name(), "settings.schema");
    assert!(!SettingsSchemaTool.description().is_empty());
    assert_eq!(SettingsSchemaTool.input_schema()["type"], "object");

    assert_eq!(SettingsListTool.name(), "settings.list");
    assert!(!SettingsListTool.description().is_empty());
    assert_eq!(SettingsListTool.input_schema()["type"], "object");

    assert_eq!(SettingsGetTool.name(), "settings.get");
    assert!(!SettingsGetTool.description().is_empty());
    assert_eq!(SettingsGetTool.input_schema()["required"][0], "key");

    assert_eq!(SettingsSetTool.name(), "settings.set");
    assert!(!SettingsSetTool.description().is_empty());
    assert_eq!(SettingsSetTool.required_scope(), SessionScope::Settings);
    assert_eq!(SettingsSetTool.input_schema()["required"][1], "value");

    let h_str = value_hash(&json!("1"));
    let h_num = value_hash(&json!(1));
    assert_eq!(h_str.len(), 64);
    assert_ne!(h_str, h_num);
    assert_eq!(value_hash(&Value::Null), value_hash(&json!(null)));
}

#[tokio::test]
async fn app_status_and_read_settings_tools_exercise_bridge_and_validation() {
    let ctx = ctx_with_bridge(
        45871,
        SessionScope::Read,
        ToolProfile::Reviewer,
        |payload| match payload["op"].as_str() {
            Some("schema") => BridgeOutcome {
                ok: true,
                value: Some(json!([{ "key": "theme" }])),
                error: None,
            },
            Some("list") => BridgeOutcome {
                ok: true,
                value: Some(json!({ "theme": "dark" })),
                error: None,
            },
            Some("get") => BridgeOutcome {
                ok: true,
                value: Some(json!({ "key": payload["key"], "value": "dark" })),
                error: None,
            },
            other => BridgeOutcome {
                ok: false,
                value: None,
                error: Some(format!("unexpected op: {other:?}")),
            },
        },
    );

    let status = AppStatusTool.call(&ctx, &json!({})).await.expect("status");
    assert_eq!(status["listen"], "127.0.0.1:45871");
    assert_eq!(status["readOnly"], true);
    assert_eq!(status["scope"], SessionScope::Read.as_str());
    assert_eq!(status["profile"], ToolProfile::Reviewer.as_str());
    assert_eq!(
        status["mode"],
        if cfg!(debug_assertions) {
            "dev"
        } else {
            "production"
        }
    );

    let schema = SettingsSchemaTool
        .call(&ctx, &json!({}))
        .await
        .expect("schema");
    assert_eq!(schema[0]["key"], "theme");

    let list = SettingsListTool.call(&ctx, &json!({})).await.expect("list");
    assert_eq!(list["theme"], "dark");

    // settings.get validation failures
    assert_eq!(
        SettingsGetTool
            .call(&ctx, &json!({}))
            .await
            .unwrap_err()
            .code,
        INVALID_PARAMS
    );
    assert_eq!(
        SettingsGetTool
            .call(&ctx, &json!({ "key": 123 }))
            .await
            .unwrap_err()
            .code,
        INVALID_PARAMS
    );
    assert_eq!(
        SettingsGetTool
            .call(&ctx, &json!({ "key": "   " }))
            .await
            .unwrap_err()
            .code,
        INVALID_PARAMS
    );

    let got = SettingsGetTool
        .call(&ctx, &json!({ "key": "theme" }))
        .await
        .expect("get");
    assert_eq!(got["key"], "theme");
    assert_eq!(got["value"], "dark");
}

#[tokio::test]
async fn settings_set_validates_params_writes_audit_and_reports_post_write_audit_error() {
    let tmp = TempDirGuard::new("set");
    let proj_str = tmp.0.to_string_lossy().to_string();

    let proj_ok = proj_str.clone();
    let ctx = ctx_with_bridge(
        45872,
        SessionScope::Settings,
        ToolProfile::WriterSub,
        move |payload| match payload["op"].as_str() {
            Some("project") => BridgeOutcome {
                ok: true,
                value: Some(json!({ "projectPath": proj_ok })),
                error: None,
            },
            Some("set") => BridgeOutcome {
                ok: true,
                value: Some(json!({
                    "storage": "local",
                    "before": "light",
                    "after": payload["value"],
                })),
                error: None,
            },
            other => BridgeOutcome {
                ok: false,
                value: None,
                error: Some(format!("unexpected op: {other:?}")),
            },
        },
    );

    // Invalid params
    for bad_args in [
        json!({}),
        json!({ "key": 42, "value": "dark" }),
        json!({ "key": "   ", "value": "dark" }),
        json!({ "key": "theme" }),
    ] {
        assert_eq!(
            SettingsSetTool
                .call(&ctx, &bad_args)
                .await
                .unwrap_err()
                .code,
            INVALID_PARAMS,
            "expected INVALID_PARAMS for {bad_args}"
        );
    }

    // Happy path (including explicit null value)
    let res = SettingsSetTool
        .call(&ctx, &json!({ "key": "theme", "value": "dark" }))
        .await
        .expect("settings.set ok");
    assert_eq!(res["key"], "theme");
    assert_eq!(res["storage"], "local");
    assert_eq!(res["before"], "light");
    assert_eq!(res["after"], "dark");
    assert_eq!(res["audit"]["beforeHash"], value_hash(&json!("light")));
    assert_eq!(res["audit"]["afterHash"], value_hash(&json!("dark")));

    let res_null = SettingsSetTool
        .call(&ctx, &json!({ "key": "model", "value": null }))
        .await
        .expect("settings.set null value allowed");
    assert_eq!(res_null["after"], Value::Null);

    let audit_path = tmp
        .0
        .join(".novel")
        .join("audit")
        .join("external-writes.jsonl");
    let lines: Vec<String> = std::fs::read_to_string(&audit_path)
        .expect("read audit log")
        .lines()
        .map(str::to_string)
        .collect();
    assert_eq!(lines.len(), 2);
    assert!(lines[0].contains("\"tool\":\"settings.set\""));
    assert!(lines[0].contains("\"key\":\"theme\""));
    assert!(lines[1].contains("\"key\":\"model\""));

    // Probe failure when projectPath points to a regular file (no bridge set executed)
    let file_proj = tmp.0.join("not-a-dir");
    std::fs::write(&file_proj, b"blocker").expect("write blocker");
    let file_proj_str = file_proj.to_string_lossy().to_string();
    let probe_fail_ctx = ctx_with_bridge(
        45873,
        SessionScope::Settings,
        ToolProfile::WriterSub,
        move |payload| match payload["op"].as_str() {
            Some("project") => BridgeOutcome {
                ok: true,
                value: Some(json!({ "projectPath": file_proj_str })),
                error: None,
            },
            _ => panic!("set must not run when audit probe fails"),
        },
    );
    assert_eq!(
        SettingsSetTool
            .call(&probe_fail_ctx, &json!({ "key": "theme", "value": "dark" }))
            .await
            .unwrap_err()
            .code,
        INTERNAL_ERROR
    );

    // Post-write audit failure: replace audit file with directory during `set` op
    let tmp_fail = TempDirGuard::new("audit-fail");
    let fail_proj = tmp_fail.0.clone();
    let fail_proj_str = fail_proj.to_string_lossy().to_string();
    let fail_ctx = ctx_with_bridge(
        45874,
        SessionScope::Settings,
        ToolProfile::WriterSub,
        move |payload| match payload["op"].as_str() {
            Some("project") => BridgeOutcome {
                ok: true,
                value: Some(json!({ "projectPath": fail_proj_str })),
                error: None,
            },
            Some("set") => {
                let target = fail_proj
                    .join(".novel")
                    .join("audit")
                    .join("external-writes.jsonl");
                let _ = std::fs::remove_file(&target);
                std::fs::create_dir_all(&target).expect("replace audit file with dir");
                BridgeOutcome {
                    ok: true,
                    value: Some(json!({
                        "storage": "local",
                        "before": "a",
                        "after": "b",
                    })),
                    error: None,
                }
            }
            other => BridgeOutcome {
                ok: false,
                value: None,
                error: Some(format!("unexpected op: {other:?}")),
            },
        },
    );
    let err = SettingsSetTool
        .call(&fail_ctx, &json!({ "key": "theme", "value": "dark" }))
        .await
        .expect_err("post-write audit failure must surface error");
    assert_eq!(err.code, INTERNAL_ERROR);
    assert!(err.message.contains("设置已修改（theme），但审计落盘失败"));

    // Bridge error during `set` op propagates before post-write audit append
    let tmp_set_err = TempDirGuard::new("set-err");
    let set_err_proj = tmp_set_err.0.to_string_lossy().to_string();
    let set_err_ctx = ctx_with_bridge(
        45875,
        SessionScope::Settings,
        ToolProfile::WriterSub,
        move |payload| match payload["op"].as_str() {
            Some("project") => BridgeOutcome {
                ok: true,
                value: Some(json!({ "projectPath": set_err_proj })),
                error: None,
            },
            _ => BridgeOutcome {
                ok: false,
                value: None,
                error: Some("bridge set rejected".to_string()),
            },
        },
    );
    let bridge_err = SettingsSetTool
        .call(&set_err_ctx, &json!({ "key": "theme", "value": "dark" }))
        .await
        .expect_err("bridge set error must propagate");
    assert_eq!(bridge_err.code, INTERNAL_ERROR);
    assert!(bridge_err.message.contains("bridge set rejected"));
}

#[tokio::test]
async fn w3c10_external_write_audit_debug_and_missing_project_error() {
    let audit = ExternalWriteAudit {
        ts: "2026-12-23T00:00:00Z".into(),
        source: "external_agent",
        tool: "settings.set",
        key: "theme",
        before_hash: "a".repeat(64),
        after_hash: "b".repeat(64),
    };
    assert!(format!("{audit:?}").contains("settings.set"));

    let no_proj_ctx = ctx_with_bridge(
        45876,
        SessionScope::Settings,
        ToolProfile::WriterSub,
        |_payload| BridgeOutcome {
            ok: false,
            value: None,
            error: Some("no active project".to_string()),
        },
    );
    let err = SettingsSetTool
        .call(&no_proj_ctx, &json!({ "key": "theme", "value": "dark" }))
        .await
        .expect_err("missing project must fail before audit probe");
    assert_eq!(err.code, INTERNAL_ERROR);
    assert!(err.message.contains("no active project"));
}
