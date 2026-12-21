// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use super::*;

#[test]
fn w3c5_map_open_trust_error_classifies_missing_non_dir_and_permission() {
    let missing = map_open_trust_error("Trusted workspace directory does not exist".to_string());
    assert_eq!(missing.code, crate::mcp_server::protocol::INVALID_PARAMS);

    let not_dir = map_open_trust_error("Trusted workspace path is not a directory".to_string());
    assert_eq!(not_dir.code, crate::mcp_server::protocol::INVALID_PARAMS);

    let denied = map_open_trust_error("Symlink or reparse point rejected".to_string());
    assert_eq!(denied.code, crate::mcp_server::protocol::PERMISSION_DENIED);
    assert!(denied.message.contains("受信任工作区校验拒绝路径"));
}

#[test]
fn w3c5_validate_project_name_rejects_disallowed_chars_and_whitespace() {
    for bad in [
        "", "  ", "lead ", " trail", "a/b", "a\\b", "a*b", "a?b", "a.", "book..", "CON",
    ] {
        assert!(
            validate_project_name(bad).is_err(),
            "expected err for {bad:?}"
        );
    }
    assert_eq!(validate_project_name("book-01").unwrap(), "book-01");
}

struct W3c9TempDirGuard(PathBuf);

impl W3c9TempDirGuard {
    fn new(tag: &str) -> Self {
        let dir = std::env::temp_dir().join(format!(
            "nb-proj-life-w3c9-{tag}-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(&dir).expect("mkdir");
        Self(dir)
    }
}

impl Drop for W3c9TempDirGuard {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

#[tokio::test]
async fn w3c9_project_lifecycle_tools_call_end_to_end_via_bridge_emitter() {
    use crate::mcp_server::registry::McpTool;
    use crate::mcp_server::session::{SessionRegistry, ToolProfile};
    use crate::mcp_server::state_bridge::{BridgeOutcome, StateBridgeState};

    let tmp = W3c9TempDirGuard::new("e2e");
    let trusted_root = tmp.0.join("ws");
    let existing_b = trusted_root.join("BookBeta");
    std::fs::create_dir_all(existing_b.join("QM")).expect("mkdir BookBeta");
    std::fs::write(existing_b.join("schema.md"), "# schema").expect("write schema");

    let store = Arc::new(TrustedWorkspacesStore::in_memory());
    store
        .add_root(&trusted_root.to_string_lossy())
        .expect("add root");
    let sessions = Arc::new(SessionRegistry::new());
    let sid = sessions.create(SessionScope::Project);

    let bridge = StateBridgeState::new();
    let bridge_clone = bridge.clone();
    let mut ctx = ToolContext::for_test().for_caller_with_request_context(
        SessionScope::Project,
        ToolProfile::WriterSub,
        Some(sid.clone()),
        Some(Arc::clone(&sessions)),
        Some(Arc::clone(&store)),
    );
    ctx.bridge = bridge;
    ctx.emit_event = Some(Arc::new(move |_event, payload| {
        let id = payload["id"].as_str().expect("bridge id").to_string();
        let outcome = match payload["op"].as_str() {
            Some("project-activate") => {
                let path = payload["params"]["path"]
                    .as_str()
                    .expect("activate path")
                    .to_string();
                let name = payload["params"]["name"]
                    .as_str()
                    .expect("activate name")
                    .to_string();
                let mode = payload["params"]["mode"]
                    .as_str()
                    .expect("activate mode")
                    .to_string();
                BridgeOutcome {
                    ok: true,
                    value: Some(json!({
                        "projectPath": path,
                        "projectName": name,
                        "mode": mode,
                    })),
                    error: None,
                }
            }
            other => BridgeOutcome {
                ok: false,
                value: None,
                error: Some(format!("unexpected op: {other:?}")),
            },
        };
        assert!(bridge_clone.resolve(&id, outcome));
        Ok(())
    }));

    // 1) ProjectCreateTool::call (covers L388 bridge_query closure + ensure_app_ready via emitter)
    let created = ProjectCreateTool
        .call(
            &ctx,
            &json!({
                "name": "BookAlpha",
                "parentDir": trusted_root.to_string_lossy(),
            }),
        )
        .await
        .expect("ProjectCreateTool::call ok");
    let alpha_path = created["projectPath"]
        .as_str()
        .expect("alpha path")
        .to_string();
    assert_eq!(created["mode"], "create");
    assert_eq!(created["activated"], true);
    assert_eq!(created["projectGeneration"], 1);
    assert!(trusted_root.join("BookAlpha/schema.md").exists());
    assert_eq!(
        sessions.bound_project_of(&sid).as_deref(),
        Some(alpha_path.as_str())
    );

    // 2) ProjectOpenTool::call (covers L436 bridge_query closure)
    let opened = ProjectOpenTool
        .call(&ctx, &json!({ "path": existing_b.to_string_lossy() }))
        .await
        .expect("ProjectOpenTool::call ok");
    let beta_path = opened["projectPath"]
        .as_str()
        .expect("beta path")
        .to_string();
    assert_eq!(opened["mode"], "open");
    assert_eq!(opened["activated"], true);
    assert_eq!(opened["projectGeneration"], 2);
    assert_eq!(
        sessions.bound_project_of(&sid).as_deref(),
        Some(beta_path.as_str())
    );

    // 3) ProjectSwitchTool::call (covers L484 bridge_query closure)
    let switched = ProjectSwitchTool
        .call(&ctx, &json!({ "path": alpha_path }))
        .await
        .expect("ProjectSwitchTool::call ok");
    assert_eq!(switched["mode"], "switch");
    assert_eq!(switched["activated"], true);
    assert_eq!(switched["projectGeneration"], 3);
    assert_eq!(
        sessions.bound_project_of(&sid).as_deref(),
        Some(alpha_path.as_str())
    );
}

#[tokio::test]
async fn w3c9_project_lifecycle_rejects_protected_dir_paths() {
    let tmp = W3c9TempDirGuard::new("protected");
    let trusted_root = tmp.0.join("ws");
    let protected_dir = tmp.0.join("protected-app-data");
    std::fs::create_dir_all(&trusted_root).expect("mkdir ws");
    std::fs::create_dir_all(&protected_dir).expect("mkdir protected");

    let store = Arc::new(TrustedWorkspacesStore::in_memory_with_protected_dirs(vec![
        protected_dir.clone(),
    ]));
    store
        .add_root(&trusted_root.to_string_lossy())
        .expect("add non-conflicting root");

    let ctx = ToolContext::for_test().for_caller_with_request_context(
        SessionScope::Project,
        crate::mcp_server::session::ToolProfile::WriterSub,
        None,
        None,
        Some(store),
    );

    let err_create = execute_create_with(
        &ctx,
        &json!({ "name": "NewBook", "parentDir": protected_dir.to_string_lossy() }),
        None,
        Box::new(|| Ok(())),
        Box::new(|_| Box::pin(async { Ok(json!({})) })),
    )
    .await
    .expect_err("create under protected dir must fail closed");
    assert_eq!(
        err_create.code,
        crate::mcp_server::protocol::PERMISSION_DENIED
    );

    let err_open = execute_open_or_switch_with(
        &ctx,
        &json!({ "path": protected_dir.to_string_lossy() }),
        "open",
        None,
        Box::new(|| Ok(())),
        Box::new(|_| Box::pin(async { Ok(json!({})) })),
    )
    .await
    .expect_err("open protected dir must fail closed");
    assert_eq!(
        err_open.code,
        crate::mcp_server::protocol::PERMISSION_DENIED
    );
}

#[test]
fn w3c10_resolve_create_parent_rejects_unsafe_existing_parent() {
    let tmp = W3c9TempDirGuard::new("create-unsafe-parent");
    let raw = tmp.0.to_string_lossy().to_string();
    let err = resolve_create_parent_with(
        &tmp.0,
        &raw,
        "BookX",
        LifecyclePathChecks {
            is_ancestor_trusted: &|_| Ok(true),
            is_target_trusted: &|_| Ok(true),
            canon_dir: &|_| Err("unsafe symlink parent".to_string()),
        },
    )
    .expect_err("existing parent failing canon_dir must fail");
    assert_eq!(err.code, crate::mcp_server::protocol::PERMISSION_DENIED);
    assert!(
        err.message.contains("parentDir 目录状态不安全"),
        "{}",
        err.message
    );
}

#[test]
fn w3c10_resolve_create_parent_rejects_untrusted_candidate_target() {
    let tmp = W3c9TempDirGuard::new("create-untrusted-target");
    let raw = tmp.0.to_string_lossy().to_string();
    let err = resolve_create_parent_with(
        &tmp.0,
        &raw,
        "BookY",
        LifecyclePathChecks {
            is_ancestor_trusted: &|_| Ok(true),
            is_target_trusted: &|_| Ok(false),
            canon_dir: &|p| Ok(p.to_string()),
        },
    )
    .expect_err("untrusted candidate target must fail");
    assert_eq!(err.code, crate::mcp_server::protocol::PERMISSION_DENIED);
    assert!(
        err.message.contains("超出受信任工作区范围"),
        "{}",
        err.message
    );
}

#[test]
fn w3c10_resolve_open_path_rejects_untrusted_target() {
    let tmp = W3c9TempDirGuard::new("open-untrusted");
    let raw = tmp.0.to_string_lossy().to_string();
    let err = resolve_open_path_with(
        &tmp.0,
        &raw,
        "open",
        LifecyclePathChecks {
            is_ancestor_trusted: &|_| Ok(true),
            is_target_trusted: &|_| Ok(false),
            canon_dir: &|p| Ok(p.to_string()),
        },
    )
    .expect_err("untrusted open target must fail");
    assert_eq!(err.code, crate::mcp_server::protocol::PERMISSION_DENIED);
    assert!(
        err.message.contains("已拒绝 project.open"),
        "{}",
        err.message
    );
}

#[test]
fn w3c10_resolve_open_path_propagates_canon_error() {
    let tmp = W3c9TempDirGuard::new("open-canon-err");
    let raw = tmp.0.to_string_lossy().to_string();
    let err = resolve_open_path_with(
        &tmp.0,
        &raw,
        "switch",
        LifecyclePathChecks {
            is_ancestor_trusted: &|_| Ok(true),
            is_target_trusted: &|_| Ok(true),
            canon_dir: &|_| Err("canon boom".to_string()),
        },
    )
    .expect_err("canon error must propagate");
    assert_eq!(err.code, crate::mcp_server::protocol::PERMISSION_DENIED);
    assert!(
        err.message.contains("目标项目路径安全校验失败"),
        "{}",
        err.message
    );
}
