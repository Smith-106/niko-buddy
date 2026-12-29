// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use std::sync::{Arc, Mutex};

use super::*;
use crate::mcp_server::protocol::{INVALID_PARAMS, PERMISSION_DENIED};
use crate::mcp_server::registry::McpTool;
use crate::mcp_server::session::{SessionRegistry, SessionScope, ToolProfile};
use crate::mcp_server::trusted_workspaces::TrustedWorkspacesStore;

struct TempDir {
    path: PathBuf,
}

impl TempDir {
    fn new(prefix: &str) -> Self {
        let path = std::env::temp_dir().join(format!(
            "qmai_proj_lifecycle_{prefix}_{}",
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(&path).unwrap();
        Self { path }
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.path);
    }
}

#[cfg(windows)]
fn create_dir_junction(link: &std::path::Path, target: &std::path::Path) -> bool {
    std::process::Command::new("cmd")
        .args([
            "/C",
            "mklink",
            "/J",
            &link.to_string_lossy(),
            &target.to_string_lossy(),
        ])
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .status()
        .is_ok_and(|s| s.success())
}

#[test]
fn project_lifecycle_tools_require_project_scope_and_exclude_reviewer() {
    let reg = crate::mcp_server::tools::build_registry();
    assert!(ToolProfile::FullLegacy.allows("project.manage"));
    assert!(ToolProfile::WriterSub.allows("project.manage"));
    assert!(ToolProfile::Architect.allows("project.manage"));
    assert!(
        !ToolProfile::Reviewer.allows("project.manage"),
        "Reviewer 必须严禁访问 project.manage"
    );
    assert_eq!(
        reg.required_scope("project.manage"),
        Some(SessionScope::Project)
    );
    for alias in ["project.create", "project.open", "project.switch"] {
        let resolved = reg.resolve_call(alias, &json!({})).expect("legacy alias");
        assert_eq!(resolved.0.name(), "project.manage");
    }
    assert_eq!(ProjectCreateTool.required_scope(), SessionScope::Project);
    assert_eq!(ProjectOpenTool.required_scope(), SessionScope::Project);
    assert_eq!(ProjectSwitchTool.required_scope(), SessionScope::Project);
}

#[tokio::test]
async fn untrusted_paths_are_rejected_fail_closed_for_create_open_switch() {
    let tmp = TempDir::new("untrusted");
    let trusted_dir = tmp.path.join("trusted");
    let untrusted_dir = tmp.path.join("untrusted");
    std::fs::create_dir_all(&trusted_dir).unwrap();
    std::fs::create_dir_all(&untrusted_dir).unwrap();

    let store = Arc::new(TrustedWorkspacesStore::in_memory());
    let sessions = Arc::new(SessionRegistry::new());
    let sid = sessions.create(SessionScope::Project);
    let ctx = ToolContext::for_test().for_caller_with_request_context(
        SessionScope::Project,
        ToolProfile::WriterSub,
        Some(sid.clone()),
        Some(Arc::clone(&sessions)),
        Some(Arc::clone(&store)),
    );

    let err_empty = ProjectCreateTool
        .call(
            &ctx,
            &json!({
                "name": "book1",
                "parentDir": trusted_dir.to_string_lossy()
            }),
        )
        .await
        .expect_err("empty allowlist must fail closed");
    assert_eq!(err_empty.code, PERMISSION_DENIED);

    store.add_root(&trusted_dir.to_string_lossy()).unwrap();
    let err_outside_open = ProjectOpenTool
        .call(&ctx, &json!({ "path": untrusted_dir.to_string_lossy() }))
        .await
        .expect_err("untrusted path must fail closed");
    assert_eq!(err_outside_open.code, PERMISSION_DENIED);

    let err_outside_switch = ProjectSwitchTool
        .call(&ctx, &json!({ "path": untrusted_dir.to_string_lossy() }))
        .await
        .expect_err("untrusted switch path must fail closed");
    assert_eq!(err_outside_switch.code, PERMISSION_DENIED);

    assert!(sessions.bound_project_of(&sid).is_none());
    assert_eq!(sessions.project_generation_of(&sid), Some(0));
}

#[tokio::test]
async fn rejects_traversal_invalid_names_unknown_fields_and_symlinks() {
    let tmp = TempDir::new("invalid-inputs");
    let trusted_dir = tmp.path.join("trusted");
    let outside_dir = tmp.path.join("outside");
    std::fs::create_dir_all(&trusted_dir).unwrap();
    std::fs::create_dir_all(outside_dir.join("QM")).unwrap();
    std::fs::write(outside_dir.join("schema.md"), "# schema").unwrap();

    let store = Arc::new(TrustedWorkspacesStore::in_memory());
    store.add_root(&trusted_dir.to_string_lossy()).unwrap();
    let sessions = Arc::new(SessionRegistry::new());
    let sid = sessions.create(SessionScope::Project);
    let ctx = ToolContext::for_test().for_caller_with_request_context(
        SessionScope::Project,
        ToolProfile::WriterSub,
        Some(sid),
        Some(sessions),
        Some(store),
    );

    let err_bad_name = ProjectCreateTool
        .call(
            &ctx,
            &json!({
                "name": "../escape",
                "parentDir": trusted_dir.to_string_lossy()
            }),
        )
        .await
        .expect_err("path separator / traversal in name must fail");
    assert_eq!(err_bad_name.code, INVALID_PARAMS);

    let err_unknown = ProjectOpenTool
        .call(
            &ctx,
            &json!({
                "path": trusted_dir.to_string_lossy(),
                "extra": true
            }),
        )
        .await
        .expect_err("unknown parameter must fail");
    assert_eq!(err_unknown.code, INVALID_PARAMS);

    let err_traversal = ProjectSwitchTool
        .call(
            &ctx,
            &json!({ "path": format!("{}/../outside", trusted_dir.to_string_lossy()) }),
        )
        .await
        .expect_err(".. traversal in path must fail");
    assert_eq!(err_traversal.code, INVALID_PARAMS);

    let err_rel = ProjectOpenTool
        .call(&ctx, &json!({ "path": "relative/project" }))
        .await
        .expect_err("relative path must fail");
    assert_eq!(err_rel.code, INVALID_PARAMS);

    let linked_child = trusted_dir.join("linked_project");
    #[cfg(windows)]
    let linked_ok = create_dir_junction(&linked_child, &outside_dir);
    #[cfg(unix)]
    let linked_ok = std::os::unix::fs::symlink(&outside_dir, &linked_child).is_ok();
    assert!(linked_ok, "test requires symlink/junction");

    let err_symlink = ProjectOpenTool
        .call(&ctx, &json!({ "path": linked_child.to_string_lossy() }))
        .await
        .expect_err("symlink/junction project dir must fail closed");
    assert_eq!(err_symlink.code, PERMISSION_DENIED);

    #[cfg(windows)]
    let _ = std::fs::remove_dir(&linked_child);
}

#[tokio::test]
async fn create_open_switch_lifecycle_binds_and_rebinds_session_and_rolls_back_on_bridge_error() {
    let tmp = TempDir::new("happy-path");
    let trusted_root = tmp.path.join("workspace");
    let nested_parent = trusted_root.join("series-a");
    std::fs::create_dir_all(&trusted_root).unwrap();

    let store = Arc::new(TrustedWorkspacesStore::in_memory());
    store.add_root(&trusted_root.to_string_lossy()).unwrap();
    let sessions = Arc::new(SessionRegistry::new());
    let sid = sessions.create(SessionScope::Project);
    let ctx = ToolContext::for_test().for_caller_with_request_context(
        SessionScope::Project,
        ToolProfile::WriterSub,
        Some(sid.clone()),
        Some(Arc::clone(&sessions)),
        Some(Arc::clone(&store)),
    );

    let recorded_queries: Arc<Mutex<Vec<StateQuery>>> = Arc::new(Mutex::new(Vec::new()));

    // 1. project.create（含未预先创建的嵌套 parentDir）
    let q1 = Arc::clone(&recorded_queries);
    let created = execute_create_with(
        &ctx,
        &json!({
            "name": "BookAlpha",
            "parentDir": nested_parent.to_string_lossy()
        }),
        None,
        Box::new(|| Ok(())),
        Box::new(move |query| {
            let params = query.params.as_ref().expect("project-activate params");
            let path = params["path"].as_str().unwrap().to_string();
            let name = params["name"].as_str().unwrap().to_string();
            q1.lock().unwrap().push(query);
            Box::pin(async move {
                Ok(json!({
                    "projectPath": path,
                    "projectName": name,
                    "mode": "create",
                }))
            })
        }),
    )
    .await
    .expect("project.create should succeed");

    let alpha_path = created["projectPath"].as_str().unwrap().to_string();
    assert!(nested_parent.join("BookAlpha/schema.md").exists());
    assert_eq!(created["mode"], "create");
    assert_eq!(created["projectGeneration"], 1);
    assert_eq!(
        sessions.bound_project_of(&sid).as_deref(),
        Some(alpha_path.as_str())
    );
    assert_eq!(sessions.project_generation_of(&sid), Some(1));

    // 2. 创建第二个项目并测试激活失败不更新会话绑定
    let err_bridge = execute_create_with(
        &ctx,
        &json!({
            "name": "BookBeta",
            "parentDir": trusted_root.to_string_lossy()
        }),
        None,
        Box::new(|| Ok(())),
        Box::new(|_| Box::pin(async { Err(ToolError::internal("bridge timeout")) })),
    )
    .await
    .expect_err("bridge failure must propagate error");
    assert_eq!(err_bridge.code, crate::mcp_server::protocol::INTERNAL_ERROR);
    // 关键不变量：bridge 失败时绝不能改写原 bound_project_path 与 project_generation！
    assert_eq!(
        sessions.bound_project_of(&sid).as_deref(),
        Some(alpha_path.as_str())
    );
    assert_eq!(sessions.project_generation_of(&sid), Some(1));

    // 3. project.switch 切换到已落盘的 BookBeta（必须重绑定且 project_generation 单调增至 2）
    let beta_dir = trusted_root.join("BookBeta");
    let switched = execute_open_or_switch_with(
        &ctx,
        &json!({ "path": beta_dir.to_string_lossy() }),
        "switch",
        None,
        Box::new(|| Ok(())),
        Box::new(|query| {
            let params = query.params.as_ref().expect("project-activate params");
            let path = params["path"].as_str().unwrap().to_string();
            let mode = params["mode"].as_str().unwrap().to_string();
            Box::pin(async move {
                Ok(json!({
                    "projectPath": path,
                    "projectName": "BookBeta",
                    "mode": mode,
                }))
            })
        }),
    )
    .await
    .expect("project.switch should succeed");

    let beta_canon = switched["projectPath"].as_str().unwrap().to_string();
    assert_eq!(switched["mode"], "switch");
    assert_eq!(switched["projectGeneration"], 2);
    assert_eq!(
        sessions.bound_project_of(&sid).as_deref(),
        Some(beta_canon.as_str())
    );
    assert_eq!(sessions.project_generation_of(&sid), Some(2));

    // 4. 非 Niko Buddy 项目目录拒绝打开（即使位于受信任目录内）
    let empty_dir = trusted_root.join("plain-folder");
    std::fs::create_dir_all(&empty_dir).unwrap();
    let err_non_project = execute_open_or_switch_with(
        &ctx,
        &json!({ "path": empty_dir.to_string_lossy() }),
        "open",
        None,
        Box::new(|| Ok(())),
        Box::new(|_| Box::pin(async { Ok(json!({})) })),
    )
    .await
    .expect_err("non-project dir must fail");
    assert_eq!(err_non_project.code, INVALID_PARAMS);
    assert_eq!(
        sessions.bound_project_of(&sid).as_deref(),
        Some(beta_canon.as_str())
    );

    let queries = recorded_queries.lock().unwrap();
    assert_eq!(queries.len(), 1);
    assert_eq!(queries[0].op, "project-activate");
    assert_eq!(queries[0].params.as_ref().unwrap()["mode"], "create");
}

#[tokio::test]
async fn def_w2_025_rejects_missing_null_or_non_string_activation_project_path_without_binding() {
    let tmp = TempDir::new("def-w2-025");
    let trusted_root = tmp.path.join("workspace");
    let proj_dir = trusted_root.join("BookGuard");
    std::fs::create_dir_all(proj_dir.join("QM")).unwrap();
    std::fs::write(proj_dir.join("schema.md"), "# schema").unwrap();

    let store = Arc::new(TrustedWorkspacesStore::in_memory());
    store.add_root(&trusted_root.to_string_lossy()).unwrap();
    let sessions = Arc::new(SessionRegistry::new());
    let sid = sessions.create(SessionScope::Project);
    let ctx = ToolContext::for_test().for_caller_with_request_context(
        SessionScope::Project,
        ToolProfile::WriterSub,
        Some(sid.clone()),
        Some(Arc::clone(&sessions)),
        Some(Arc::clone(&store)),
    );

    let invalid_payloads = [
        Value::Null,
        json!({}),
        json!({ "projectPath": null }),
        json!({ "projectPath": 12345 }),
        json!({ "projectPath": "   " }),
        json!({ "projectPath": trusted_root.join("OtherBook").to_string_lossy() }),
    ];

    for payload in invalid_payloads {
        let payload_clone = payload.clone();
        let err = execute_open_or_switch_with(
            &ctx,
            &json!({ "path": proj_dir.to_string_lossy() }),
            "open",
            None,
            Box::new(|| Ok(())),
            Box::new(move |_| Box::pin(async move { Ok(payload_clone) })),
        )
        .await
        .expect_err(&format!(
            "invalid activation bridge payload `{payload}` must fail closed"
        ));
        assert_eq!(err.code, crate::mcp_server::protocol::INTERNAL_ERROR);
        assert!(
            sessions.bound_project_of(&sid).is_none(),
            "session must not bind on invalid payload `{payload}`"
        );
        assert_eq!(sessions.project_generation_of(&sid), Some(0));
    }
}

#[test]
fn coverage_project_lifecycle_validation_and_error_mapping() {
    // require_object_with_allowed_keys non-object
    assert_eq!(
        require_object_with_allowed_keys(&json!("bad"), PATH_ALLOWED_KEYS)
            .unwrap_err()
            .code,
        INVALID_PARAMS
    );
    // require_non_empty_str whitespace-only
    let mut m = serde_json::Map::new();
    m.insert("name".to_string(), json!("   "));
    assert_eq!(
        require_non_empty_str(&m, "name").unwrap_err().code,
        INVALID_PARAMS
    );

    // validate_project_name edge cases
    assert_eq!(
        validate_project_name(" lead ").unwrap_err().code,
        INVALID_PARAMS
    );
    assert_eq!(
        validate_project_name("trail.").unwrap_err().code,
        INVALID_PARAMS
    );
    assert_eq!(
        validate_project_name("bad*name").unwrap_err().code,
        INVALID_PARAMS
    );
    assert_eq!(
        validate_project_name("bad?name").unwrap_err().code,
        INVALID_PARAMS
    );
    assert_eq!(validate_project_name("ValidBook").unwrap(), "ValidBook");

    // require_trusted_store None
    let bare_ctx = ToolContext::for_test();
    assert_eq!(
        require_trusted_store(&bare_ctx).unwrap_err().code,
        crate::mcp_server::protocol::INTERNAL_ERROR
    );

    // map_project_command_error all 3 categories
    assert_eq!(
        map_project_command_error("contains symlink".to_string()).code,
        PERMISSION_DENIED
    );
    assert_eq!(
        map_project_command_error("FS_SCOPE_DENIED: 禁止打开系统根目录".to_string()).code,
        PERMISSION_DENIED
    );
    assert_eq!(
        map_project_command_error("目标目录已存在".to_string()).code,
        INVALID_PARAMS
    );
    assert_eq!(
        map_project_command_error(
            "FS_SCOPE_DENIED: 目录 'x' 缺少项目标识（schema.md、QM/ 或 .novel/）".to_string()
        )
        .code,
        INVALID_PARAMS
    );
    assert_eq!(
        map_project_command_error("disk io boom".to_string()).code,
        crate::mcp_server::protocol::INTERNAL_ERROR
    );

    // bind_session_project_if_present with no session
    assert_eq!(bind_session_project_if_present(&bare_ctx, "/x"), None);
}

#[tokio::test]
async fn coverage_project_lifecycle_create_open_switch_error_branches_and_tool_calls() {
    let tmp = TempDir::new("cov-err-branches");
    let trusted = tmp.path.join("ws");
    let untrusted = tmp.path.join("outside");
    std::fs::create_dir_all(&trusted).unwrap();
    std::fs::create_dir_all(&untrusted).unwrap();

    let regular_file = trusted.join("not-a-dir.txt");
    std::fs::write(&regular_file, b"hello").unwrap();

    let store = Arc::new(TrustedWorkspacesStore::in_memory());
    store.add_root(&trusted.to_string_lossy()).unwrap();
    let sessions = Arc::new(SessionRegistry::new());
    let sid = sessions.create(SessionScope::Project);
    let ctx = ToolContext::for_test().for_caller_with_request_context(
        SessionScope::Project,
        ToolProfile::WriterSub,
        Some(sid),
        Some(sessions),
        Some(store),
    );

    // create with untrusted parentDir
    let err = execute_create_with(
        &ctx,
        &json!({ "name": "B1", "parentDir": untrusted.to_string_lossy() }),
        None,
        Box::new(|| Ok(())),
        Box::new(|_| Box::pin(async { Ok(json!({})) })),
    )
    .await
    .unwrap_err();
    assert_eq!(err.code, PERMISSION_DENIED);

    // create with parentDir pointing to a regular file
    let err = execute_create_with(
        &ctx,
        &json!({ "name": "B1", "parentDir": regular_file.to_string_lossy() }),
        None,
        Box::new(|| Ok(())),
        Box::new(|_| Box::pin(async { Ok(json!({})) })),
    )
    .await
    .unwrap_err();
    assert_eq!(err.code, PERMISSION_DENIED);

    // create with ensure_ready error
    let err = execute_create_with(
        &ctx,
        &json!({ "name": "BReady", "parentDir": trusted.to_string_lossy() }),
        None,
        Box::new(|| Err(ToolError::internal("app not ready"))),
        Box::new(|_| Box::pin(async { Ok(json!({})) })),
    )
    .await
    .unwrap_err();
    assert_eq!(err.code, crate::mcp_server::protocol::INTERNAL_ERROR);

    // create duplicate dir conflict
    let existing_proj = trusted.join("DupBook");
    std::fs::create_dir_all(&existing_proj).unwrap();
    let err = execute_create_with(
        &ctx,
        &json!({ "name": "DupBook", "parentDir": trusted.to_string_lossy() }),
        None,
        Box::new(|| Ok(())),
        Box::new(|_| Box::pin(async { Ok(json!({})) })),
    )
    .await
    .unwrap_err();
    assert_eq!(err.code, INVALID_PARAMS);

    // open non-existent dir -> INVALID_PARAMS
    let err = execute_open_or_switch_with(
        &ctx,
        &json!({ "path": trusted.join("does-not-exist").to_string_lossy() }),
        "open",
        None,
        Box::new(|| Ok(())),
        Box::new(|_| Box::pin(async { Ok(json!({})) })),
    )
    .await
    .unwrap_err();
    assert_eq!(err.code, INVALID_PARAMS);

    // open regular file -> INVALID_PARAMS
    let err = execute_open_or_switch_with(
        &ctx,
        &json!({ "path": regular_file.to_string_lossy() }),
        "open",
        None,
        Box::new(|| Ok(())),
        Box::new(|_| Box::pin(async { Ok(json!({})) })),
    )
    .await
    .unwrap_err();
    assert_eq!(err.code, PERMISSION_DENIED);

    // open ensure_ready failure
    std::fs::create_dir_all(existing_proj.join("QM")).unwrap();
    std::fs::write(existing_proj.join("schema.md"), "# s").unwrap();
    let err = execute_open_or_switch_with(
        &ctx,
        &json!({ "path": existing_proj.to_string_lossy() }),
        "open",
        None,
        Box::new(|| Err(ToolError::internal("not ready"))),
        Box::new(|_| Box::pin(async { Ok(json!({})) })),
    )
    .await
    .unwrap_err();
    assert_eq!(err.code, crate::mcp_server::protocol::INTERNAL_ERROR);

    // Direct McpTool::call entrypoints hit ensure_app_ready() when app is None
    assert_eq!(
        ProjectCreateTool
            .call(
                &ctx,
                &json!({ "name": "CallBook", "parentDir": trusted.to_string_lossy() })
            )
            .await
            .unwrap_err()
            .code,
        crate::mcp_server::protocol::INTERNAL_ERROR
    );
    assert_eq!(
        ProjectOpenTool
            .call(&ctx, &json!({ "path": existing_proj.to_string_lossy() }))
            .await
            .unwrap_err()
            .code,
        crate::mcp_server::protocol::INTERNAL_ERROR
    );
    assert_eq!(
        ProjectSwitchTool
            .call(&ctx, &json!({ "path": existing_proj.to_string_lossy() }))
            .await
            .unwrap_err()
            .code,
        crate::mcp_server::protocol::INTERNAL_ERROR
    );
}

#[tokio::test]
async fn wave3b_project_lifecycle_extra_validation_and_missing_parent_edges() {
    let tmp = TempDir::new("w3b-lifecycle");
    let trusted = tmp.path.join("ws");
    std::fs::create_dir_all(&trusted).unwrap();

    let store = Arc::new(TrustedWorkspacesStore::in_memory());
    store.add_root(&trusted.to_string_lossy()).unwrap();
    let ctx = ToolContext::for_test().for_caller_with_request_context(
        SessionScope::Project,
        ToolProfile::WriterSub,
        None,
        None,
        Some(store),
    );

    // Disallowed filename characters (<, >, ", |)
    for bad in ["a<b", "a>b", "a\"b", "a|b"] {
        assert_eq!(validate_project_name(bad).unwrap_err().code, INVALID_PARAMS);
    }

    // Relative parentDir and path fail basic absolute syntax check
    let err_parent = execute_create_with(
        &ctx,
        &json!({ "name": "NewBook", "parentDir": "relative/dir" }),
        None,
        Box::new(|| Ok(())),
        Box::new(|_| Box::pin(async { Ok(json!({})) })),
    )
    .await
    .unwrap_err();
    assert_eq!(err_parent.code, INVALID_PARAMS);

    let err_path = execute_open_or_switch_with(
        &ctx,
        &json!({ "path": "relative/proj" }),
        "open",
        None,
        Box::new(|| Ok(())),
        Box::new(|_| Box::pin(async { Ok(json!({})) })),
    )
    .await
    .unwrap_err();
    assert_eq!(err_path.code, INVALID_PARAMS);

    // Non-existent nested parentDir inside trusted root falls back to stripped_parent
    // before hitting ensure_ready.
    let nested_missing = trusted.join("future-parent");
    let err_ready = execute_create_with(
        &ctx,
        &json!({ "name": "NestedBook", "parentDir": nested_missing.to_string_lossy() }),
        None,
        Box::new(|| Err(ToolError::internal("stop-before-disk"))),
        Box::new(|_| Box::pin(async { Ok(json!({})) })),
    )
    .await
    .unwrap_err();
    assert_eq!(err_ready.code, crate::mcp_server::protocol::INTERNAL_ERROR);
    assert!(err_ready.message.contains("stop-before-disk"));
}

#[cfg(unix)]
#[tokio::test]
async fn wave3b_unix_project_lifecycle_rejects_symlink_paths() {
    use std::os::unix::fs::symlink;

    let tmp = TempDir::new("w3b-unix-life");
    let trusted = tmp.path.join("ws");
    let outside = tmp.path.join("outside");
    std::fs::create_dir_all(&trusted).unwrap();
    std::fs::create_dir_all(&outside).unwrap();

    let sym_dir = trusted.join("sym-escape");
    symlink(&outside, &sym_dir).unwrap();

    let store = Arc::new(TrustedWorkspacesStore::in_memory());
    store.add_root(&trusted.to_string_lossy()).unwrap();
    let ctx = ToolContext::for_test().for_caller_with_request_context(
        SessionScope::Project,
        ToolProfile::WriterSub,
        None,
        None,
        Some(store),
    );

    let err_create = execute_create_with(
        &ctx,
        &json!({ "name": "EscapeBook", "parentDir": sym_dir.to_string_lossy() }),
        None,
        Box::new(|| Ok(())),
        Box::new(|_| Box::pin(async { Ok(json!({})) })),
    )
    .await
    .unwrap_err();
    assert_eq!(err_create.code, PERMISSION_DENIED);

    let err_open = execute_open_or_switch_with(
        &ctx,
        &json!({ "path": sym_dir.to_string_lossy() }),
        "switch",
        None,
        Box::new(|| Ok(())),
        Box::new(|_| Box::pin(async { Ok(json!({})) })),
    )
    .await
    .unwrap_err();
    assert_eq!(err_open.code, PERMISSION_DENIED);
}

#[tokio::test]
async fn w3b_project_lifecycle_extra_error_paths() {
    let tmp = TempDir::new("w3b-extra-err");
    let trusted = tmp.path.join("ws");
    let outside = tmp.path.join("outside");
    let existing = trusted.join("ExistBook");
    std::fs::create_dir_all(&trusted).unwrap();
    std::fs::create_dir_all(&outside).unwrap();
    std::fs::create_dir_all(existing.join("QM")).unwrap();
    std::fs::write(existing.join("schema.md"), "# schema").unwrap();

    let store = Arc::new(TrustedWorkspacesStore::in_memory());
    store.add_root(&trusted.to_string_lossy()).unwrap();
    let sessions = Arc::new(SessionRegistry::new());
    let sid = sessions.create(SessionScope::Project);
    let ctx = ToolContext::for_test().for_caller_with_request_context(
        SessionScope::Project,
        ToolProfile::WriterSub,
        Some(sid),
        Some(sessions),
        Some(store),
    );

    // 1. execute_create_with: non-object args & missing parentDir
    let err_non_obj = execute_create_with(
        &ctx,
        &json!("bad"),
        None,
        Box::new(|| Ok(())),
        Box::new(|_| Box::pin(async { Ok(json!({})) })),
    )
    .await
    .unwrap_err();
    assert_eq!(err_non_obj.code, INVALID_PARAMS);

    let err_missing_parent = execute_create_with(
        &ctx,
        &json!({ "name": "B" }),
        None,
        Box::new(|| Ok(())),
        Box::new(|_| Box::pin(async { Ok(json!({})) })),
    )
    .await
    .unwrap_err();
    assert_eq!(err_missing_parent.code, INVALID_PARAMS);

    // 2. execute_create_with: candidate_target is symlink / junction inside trusted parentDir
    let linked_target = trusted.join("LinkBook");
    #[cfg(windows)]
    let linked_ok = create_dir_junction(&linked_target, &outside);
    #[cfg(unix)]
    let linked_ok = std::os::unix::fs::symlink(&outside, &linked_target).is_ok();
    assert!(linked_ok, "test requires symlink/junction");

    let err_linked = execute_create_with(
        &ctx,
        &json!({ "name": "LinkBook", "parentDir": trusted.to_string_lossy() }),
        None,
        Box::new(|| Ok(())),
        Box::new(|_| Box::pin(async { Ok(json!({})) })),
    )
    .await
    .unwrap_err();
    assert_eq!(err_linked.code, PERMISSION_DENIED);
    #[cfg(windows)]
    let _ = std::fs::remove_dir(&linked_target);
    #[cfg(unix)]
    let _ = std::fs::remove_file(&linked_target);

    // 3. execute_create_with: activate returns mismatched projectPath
    let wrong_path = trusted.join("WrongBook").to_string_lossy().to_string();
    let err_mismatch = execute_create_with(
        &ctx,
        &json!({ "name": "NewBook", "parentDir": trusted.to_string_lossy() }),
        None,
        Box::new(|| Ok(())),
        Box::new(move |_| {
            let wrong = wrong_path.clone();
            Box::pin(async move { Ok(json!({ "projectPath": wrong })) })
        }),
    )
    .await
    .unwrap_err();
    assert_eq!(
        err_mismatch.code,
        crate::mcp_server::protocol::INTERNAL_ERROR
    );

    // 4. execute_open_or_switch_with: bare ctx without trusted store
    let err_no_store = execute_open_or_switch_with(
        &ToolContext::for_test(),
        &json!({ "path": existing.to_string_lossy() }),
        "open",
        None,
        Box::new(|| Ok(())),
        Box::new(|_| Box::pin(async { Ok(json!({})) })),
    )
    .await
    .unwrap_err();
    assert_eq!(
        err_no_store.code,
        crate::mcp_server::protocol::INTERNAL_ERROR
    );

    // 5. execute_open_or_switch_with: activate error on existing project dir
    let err_activate = execute_open_or_switch_with(
        &ctx,
        &json!({ "path": existing.to_string_lossy() }),
        "open",
        None,
        Box::new(|| Ok(())),
        Box::new(|_| Box::pin(async { Err(ToolError::internal("activate boom")) })),
    )
    .await
    .unwrap_err();
    assert_eq!(
        err_activate.code,
        crate::mcp_server::protocol::INTERNAL_ERROR
    );
    assert!(err_activate.message.contains("activate boom"));
}
