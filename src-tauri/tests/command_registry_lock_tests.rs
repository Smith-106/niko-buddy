// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors
//! 独立集成测试进程：在无 `#[cfg(test)]` `thread_local!` 绕过的真实生产 `app_lock`
//! 语义下，对全量注册的 Tauri IPC 命令逐一投递合法类型的最小载荷，断言全部
//! fail-closed 拦截（零磁盘/网络/子进程副作用），同时完整覆盖命令包装与守卫入口。

#[cfg(feature = "test-vault-stub")]
use niko_buddy_lib::{
    app_lock::{APP_LOCK_KEY, APP_LOCK_LOCKED_ERR},
    credential_vault::{install_empty_memory_vault_for_integration_test, vault_put_secret},
};
use niko_buddy_lib::{
    cleanup_on_exit_for_test, register_app_commands_for_test, setup_app_for_test,
};
use serde_json::{json, Value};
use tauri::ipc::{CallbackFn, InvokeBody, InvokeResponseBody};
use tauri::test::{get_ipc_response, mock_builder, mock_context, noop_assets, INVOKE_KEY};
use tauri::webview::InvokeRequest;
use tauri::{Manager, WebviewWindowBuilder};

fn mock_origin() -> tauri::Url {
    #[cfg(any(windows, target_os = "android"))]
    const ORIGIN: &str = "http://tauri.localhost";
    #[cfg(not(any(windows, target_os = "android")))]
    const ORIGIN: &str = "tauri://localhost";
    ORIGIN.parse().expect("valid mock origin url")
}

fn invoke(
    win: &tauri::WebviewWindow<tauri::test::MockRuntime>,
    cmd: &str,
    body: Value,
) -> Result<InvokeResponseBody, Value> {
    get_ipc_response(
        win,
        InvokeRequest {
            cmd: cmd.to_string(),
            callback: CallbackFn(0),
            error: CallbackFn(1),
            url: mock_origin(),
            body: InvokeBody::Json(body),
            headers: Default::default(),
            invoke_key: INVOKE_KEY.to_string(),
        },
    )
}

#[cfg(feature = "test-vault-stub")]
#[test]
fn all_guarded_commands_fail_closed_when_app_is_locked() {
    install_empty_memory_vault_for_integration_test();
    vault_put_secret(
        APP_LOCK_KEY.to_string(),
        "integration-dummy-verifier".to_string(),
    )
    .expect("seed dummy app_lock verifier in memory vault");

    let mut app = register_app_commands_for_test(mock_builder())
        .build(mock_context(noop_assets()))
        .expect("build mock app with full command registry");
    setup_app_for_test(&mut app).expect("setup_app_for_test should succeed");
    let win = if let Some(w) = app.get_webview_window("main") {
        w
    } else {
        WebviewWindowBuilder::new(&app, "main", Default::default())
            .build()
            .expect("build mock main window")
    };

    let guarded: Vec<(&str, Value)> = vec![
        (
            "confirm_gate_classify",
            json!({"op": "read", "target": "x"}),
        ),
        ("confirm_gate_pending", json!({})),
        (
            "confirm_gate_resolve",
            json!({"requestId": "r1", "decision": "denied"}),
        ),
        ("confirm_gate_loop_state", json!({})),
        (
            "vault_put_secret",
            json!({"key": "llm-key:demo", "secret": "s"}),
        ),
        ("vault_get_secret", json!({"key": "llm-key:demo"})),
        ("vault_has_secret", json!({"key": "llm-key:demo"})),
        ("vault_has_any_llm_key", json!({})),
        ("vault_delete_secret", json!({"key": "llm-key:demo"})),
        ("mcp_server_start", json!({})),
        ("mcp_server_stop", json!({})),
        ("mcp_server_status", json!({})),
        ("mcp_server_token_status", json!({})),
        ("mcp_server_copy_token", json!({})),
        ("mcp_server_write_antigravity_config", json!({})),
        (
            "mcp_server_write_project_antigravity_config",
            json!({"projectPath": "/tmp/none"}),
        ),
        ("mcp_server_get_autostart_config", json!({})),
        (
            "mcp_server_set_autostart_config",
            json!({"enabled": true, "scope": "read"}),
        ),
        ("mcp_server_get_auth_diagnostics", json!({})),
        ("mcp_server_clear_auth_backoff", json!({})),
        (
            "mcp_record_formal_commit_guard",
            json!({"projectPath": "/tmp/none", "chapterNumber": 1}),
        ),
        ("mcp_session_grant_full", json!({"sessionId": "s1"})),
        ("mcp_session_revoke_full", json!({"sessionId": "s1"})),
        ("mcp_session_grant_auto", json!({"sessionId": "s1"})),
        ("mcp_session_revoke_auto", json!({"sessionId": "s1"})),
        ("mcp_server_rotate_token", json!({})),
        ("mcp_clipper_token_status", json!({})),
        ("mcp_clipper_rotate_token", json!({})),
        ("mcp_clipper_get_pairing_token", json!({})),
        ("mcp_clipper_allowed_extensions_get", json!({})),
        (
            "mcp_clipper_allowed_extensions_add",
            json!({"extensionId": "abcdefghijklmnop"}),
        ),
        (
            "mcp_clipper_allowed_extensions_remove",
            json!({"extensionId": "abcdefghijklmnop"}),
        ),
        ("trusted_workspace_roots_get", json!({})),
        ("trusted_workspace_roots_add", json!({"path": "/tmp/none"})),
        (
            "trusted_workspace_roots_remove",
            json!({"path": "/tmp/none"}),
        ),
        ("trusted_workspace_is_trusted", json!({"path": "/tmp/none"})),
        ("mcp_state_respond", json!({"id": "r1", "ok": false})),
        (
            "batch_replace_preview",
            json!({"projectPath": "p", "files": [], "rule": {"find": "a", "replace": "b"}}),
        ),
        (
            "batch_replace_apply",
            json!({"projectPath": "p", "files": [], "rule": {"find": "a", "replace": "b"}}),
        ),
        (
            "export_pdf",
            json!({"projectPath": "p", "target": "out.pdf", "title": "t", "paragraphs": []}),
        ),
        ("mcp_transport_get_mode", json!({"projectPath": "p"})),
        (
            "mcp_transport_set_mode",
            json!({"projectPath": "p", "transport": "stdio", "allowHttp": false}),
        ),
        (
            "mcp_transport_set_server_override",
            json!({"projectPath": "p", "serverId": "s1"}),
        ),
        (
            "mcp_remote_connect",
            json!({"projectPath": "p", "serverId": "s1"}),
        ),
        (
            "mcp_remote_request",
            json!({"projectPath": "p", "serverId": "s1", "payload": "{}"}),
        ),
        ("mcp_remote_close", json!({"serverId": "s1"})),
        (
            "mcp_remote_set_credential",
            json!({"serverId": "s1", "token": "t"}),
        ),
        ("mcp_remote_has_credential", json!({"serverId": "s1"})),
        ("mcp_remote_delete_credential", json!({"serverId": "s1"})),
        ("snapshot_list_chain", json!({"projectPath": "p"})),
        (
            "snapshot_preview_point",
            json!({"projectPath": "p", "snapshotId": "s1"}),
        ),
        (
            "snapshot_restore_atomic",
            json!({"projectPath": "p", "snapshotId": "s1", "confirmToken": "c"}),
        ),
        ("read_file", json!({"path": "p"})),
        ("write_file", json!({"path": "p", "contents": "c"})),
        ("append_file", json!({"path": "p", "contents": "c"})),
        ("write_file_atomic", json!({"path": "p", "contents": "c"})),
        ("write_files_atomic", json!({"files": [["p", "c"]]})),
        ("list_directory", json!({"path": "p"})),
        ("copy_file", json!({"source": "a", "destination": "b"})),
        ("copy_directory", json!({"source": "a", "destination": "b"})),
        ("preprocess_file", json!({"path": "p"})),
        ("delete_file", json!({"path": "p"})),
        (
            "find_related_wiki_pages",
            json!({"projectPath": "p", "sourceName": "s"}),
        ),
        ("create_directory", json!({"path": "p"})),
        ("file_exists", json!({"path": "p"})),
        ("path_is_directory", json!({"path": "p"})),
        ("get_file_modified_time", json!({"path": "p"})),
        ("get_file_size", json!({"path": "p"})),
        ("get_file_md5", json!({"path": "p"})),
        ("read_file_as_base64", json!({"path": "p"})),
        ("fs_pick_open", json!({})),
        ("fs_pick_save", json!({})),
        ("get_executable_dir", json!({})),
        ("get_resource_dir", json!({})),
        (
            "secret_put",
            json!({"service": "svc", "account": "acc", "secret": "s"}),
        ),
        ("secret_delete", json!({"service": "svc", "account": "acc"})),
        (
            "skill_bundle_export",
            json!({"skillIds": [], "sourceRoot": "s", "destPath": "d"}),
        ),
        ("skill_bundle_verify", json!({"bundlePath": "b"})),
        (
            "skill_bundle_import",
            json!({"bundlePath": "b", "destRoot": "d", "confirmed": false}),
        ),
        ("skill_bundle_list_installed", json!({"destRoot": "d"})),
        ("skill_bundle_list_trusted_publishers", json!({})),
        (
            "skill_bundle_add_trusted_publisher",
            json!({"publisherId": "p", "keyId": "k", "publicKeyBase64": "a", "confirmed": false}),
        ),
        (
            "skill_bundle_revoke_trusted_publisher",
            json!({"publisherId": "p", "keyId": "k", "confirmed": false}),
        ),
        (
            "skill_bundle_mark_reviewed",
            json!({"installedDir": "d", "reviewed": false, "confirmed": false}),
        ),
        (
            "skill_bundle_export_declarative_skill_md",
            json!({"installedDir": "d", "destRoot": "r"}),
        ),
        (
            "sync_configure",
            json!({"projectPath": "p", "config": {"endpoint": "local", "root": "", "credential_ref": "", "enabled": false}}),
        ),
        ("sync_config_read", json!({"projectPath": "p"})),
        ("sync_test", json!({"projectPath": "p"})),
        ("sync_status", json!({"projectPath": "p"})),
        (
            "sync_push",
            json!({"projectPath": "p", "artifactPath": "a", "deviceId": "d"}),
        ),
        (
            "sync_pull",
            json!({"projectPath": "p", "manifestId": "m", "deviceId": "d"}),
        ),
        ("sync_conflicts", json!({"projectPath": "p"})),
        ("sync_batches", json!({"projectPath": "p"})),
        (
            "sync_apply_per_item_decision",
            json!({"projectPath": "p", "manifestId": "m", "revision": 1, "direction": "pull", "ts": "t", "deviceId": "d", "actor": "u", "items": []}),
        ),
        (
            "sync_scheduler_start",
            json!({"projectPath": "p", "deviceId": "d"}),
        ),
        ("sync_scheduler_stop", json!({})),
        ("sync_scheduler_status", json!({})),
        ("sync_now", json!({"projectPath": "p", "deviceId": "d"})),
        ("create_project", json!({"name": "n", "path": "p"})),
        ("open_project", json!({"path": "p"})),
        ("open_project_folder", json!({"path": "p"})),
        ("open_file_location", json!({"path": "p"})),
        (
            "vector_upsert_chunks",
            json!({"projectPath": "p", "pageId": "pg", "chunks": []}),
        ),
        (
            "vector_search_chunks",
            json!({"projectPath": "p", "queryEmbedding": [], "topK": 1}),
        ),
        (
            "vector_delete_page",
            json!({"projectPath": "p", "pageId": "pg"}),
        ),
        ("vector_count_chunks", json!({"projectPath": "p"})),
        ("vector_legacy_row_count", json!({"projectPath": "p"})),
        ("vector_drop_legacy", json!({"projectPath": "p"})),
        (
            "vector_run_startup_reconcile",
            json!({
                "projectPath": "p",
                "expected": [{
                    "page_id": "pg",
                    "chunk_index": 0,
                    "chunk_text": "t",
                    "heading_path": "",
                    "embedding": [0.0]
                }]
            }),
        ),
        (
            "vector_reconcile_pages",
            json!({"projectPath": "p", "expectedPageIds": ["pg"]}),
        ),
        (
            "vector_trigger_idle_compaction",
            json!({"projectPath": "p"}),
        ),
        ("claude_cli_detect", json!({})),
        ("antigravity_cli_detect", json!({})),
        ("antigravity_subagent_run", json!({"task": "t"})),
        ("antigravity_subagent_cancel", json!({"runId": "r1"})),
        ("antigravity_acp_status", json!({})),
        ("antigravity_acp_connect", json!({})),
        ("antigravity_acp_disconnect", json!({})),
        ("antigravity_acp_authenticate", json!({"methodId": "m"})),
        ("antigravity_acp_new_session", json!({"cwd": "p"})),
        (
            "antigravity_acp_load_session",
            json!({"sessionId": "s", "cwd": "p"}),
        ),
        (
            "antigravity_acp_prompt",
            json!({"sessionId": "s", "text": "hi"}),
        ),
        ("antigravity_acp_cancel", json!({"sessionId": "s"})),
        (
            "antigravity_acp_set_config_option",
            json!({"sessionId": "s", "configId": "c", "value": "v"}),
        ),
        (
            "antigravity_acp_respond_permission",
            json!({"requestId": "r"}),
        ),
        ("antigravity_acp_switch_slot", json!({"slot": "writer"})),
        ("writer_plugin_status", json!({})),
        ("writer_plugin_sync_project", json!({"projectPath": "p"})),
        ("writer_plugin_install_global", json!({})),
        (
            "claude_cli_spawn",
            json!({"streamId": "s", "model": "m", "messages": [], "isolateLocalConfig": true}),
        ),
        ("claude_cli_kill", json!({"streamId": "s"})),
        ("claude_cli_terminate", json!({"streamId": "s"})),
        ("codex_cli_detect", json!({})),
        (
            "codex_cli_spawn",
            json!({"streamId": "s", "model": "m", "prompt": "p", "isolateLocalConfig": true}),
        ),
        ("codex_cli_kill", json!({"streamId": "s"})),
        ("mcp_stdio_spawn", json!({"options": {"command": "none"}})),
        (
            "mcp_stdio_register",
            json!({"options": {"command": "none"}}),
        ),
        ("mcp_stdio_unregister", json!({})),
        ("mcp_stdio_list_registered", json!({})),
        ("mcp_stdio_write", json!({"pid": 1, "data": ""})),
        ("mcp_stdio_read", json!({"pid": 1})),
        ("mcp_stdio_cancel_read", json!({"pid": 1})),
        (
            "mcp_stdio_request",
            json!({"pid": 1, "requestId": "r", "data": "{}"}),
        ),
        (
            "mcp_stdio_cancel_request",
            json!({"pid": 1, "requestId": "r"}),
        ),
        ("mcp_stdio_kill", json!({"pid": 1})),
        ("cursor_cli_detect", json!({})),
        ("cursor_proxy_ensure", json!({})),
        ("cursor_proxy_status", json!({})),
        ("cursor_proxy_stop", json!({})),
        (
            "mark_style_exemplar",
            json!({"projectPath": "p", "mark": {"chapterId": "c1", "text": "t", "markType": "style"}}),
        ),
        ("load_style_exemplars", json!({"projectPath": "p"})),
        (
            "delete_style_exemplar",
            json!({"projectPath": "p", "exemplarId": "e1"}),
        ),
        (
            "start_project_file_watcher",
            json!({"projectId": "id", "projectPath": "p"}),
        ),
        ("stop_project_file_watcher", json!({})),
        (
            "rescan_project_files",
            json!({"projectId": "id", "projectPath": "p"}),
        ),
        (
            "retry_file_change_task",
            json!({"projectId": "id", "projectPath": "p", "taskId": "t"}),
        ),
        (
            "ignore_file_change_task",
            json!({"projectId": "id", "projectPath": "p", "taskId": "t"}),
        ),
        (
            "export_backup",
            json!({"params": {"savePath": "s", "localStorageData": {}, "projects": []}}),
        ),
        (
            "import_backup",
            json!({"params": {"zipPath": "z", "strategy": "full"}}),
        ),
        ("set_proxy_env", json!({"config": {}})),
        ("updater_assert_allowed", json!({})),
        (
            "canon_export_project",
            json!({"request": {"projectPath": "p", "outputZipPath": "z"}}),
        ),
        (
            "canon_restore_project",
            json!({"request": {"projectPath": "p", "zipPath": "z"}}),
        ),
        ("canon_verify_export", json!({"request": {"zipPath": "z"}})),
        (
            "canon_auto_backup",
            json!({"request": {"projectPath": "p", "reason": "r"}}),
        ),
        ("get_device_fingerprint_cmd", json!({})),
        ("get_device_key_material_v2_cmd", json!({})),
        ("dpapi_encrypt_secret_cmd", json!({"plaintext": "s"})),
        (
            "dpapi_decrypt_secret_cmd",
            json!({"ciphertext": "enc::v3::AA=="}),
        ),
        ("acquire_wake_lock", json!({})),
        ("release_wake_lock", json!({})),
        (
            "export_novel_docx",
            json!({"chapters": [], "exportPath": "o.docx"}),
        ),
        (
            "export_novel_epub",
            json!({"chapters": [], "exportPath": "o.epub"}),
        ),
        ("canon_query", json!({"projectId": "p", "filter": {}})),
        (
            "canon_query_batch",
            json!({"projectId": "p", "filters": []}),
        ),
        (
            "canon_facts_known_by",
            json!({"projectId": "p", "pov": "a"}),
        ),
        (
            "canon_ingest_episode",
            json!({"projectId": "p", "episode": {"id": "e1", "chapter_number": 1, "entity_id": "a", "summary": "s", "digest": "d"}}),
        ),
        (
            "canon_supersede_edges",
            json!({"projectId": "p", "request": {"old_edge_ids": [], "cap_chapter": 1, "new_edges": []}}),
        ),
        (
            "canon_query_episodes",
            json!({"projectId": "p", "chapterNumber": 1}),
        ),
        ("canon_get_revision", json!({"projectId": "p"})),
        (
            "canon_save_divergence_trace",
            json!({"projectId": "p", "traceJson": "{}"}),
        ),
        ("canon_load_divergence_trace", json!({"projectId": "p"})),
        ("canon_search", json!({"projectId": "p", "query": "q"})),
        (
            "canon_rerank_local",
            json!({"query": "q", "candidates": []}),
        ),
        (
            "canon_upsert_entities",
            json!({"projectId": "p", "entities": []}),
        ),
        ("safe_fetch_web_page", json!({"url": "https://example.com"})),
        ("set_air_gap_mode", json!({"enabled": true})),
        ("reference_pack_inspect", json!({"packPath": "p"})),
        (
            "reference_pack_search",
            json!({"packPath": "p", "query": "q"}),
        ),
        ("wiki_fts_rebuild", json!({"projectPath": "p"})),
        (
            "wiki_fts_upsert",
            json!({"projectPath": "p", "filePath": "f"}),
        ),
        (
            "wiki_fts_delete",
            json!({"projectPath": "p", "filePath": "f"}),
        ),
        ("wiki_fts_search", json!({"projectPath": "p", "query": "q"})),
        ("wiki_fts_stats", json!({"projectPath": "p"})),
        (
            "crash_recovery_write",
            json!({"projectPath": "p", "targetRelPath": "QM/chapters/ch1.md", "content": "c"}),
        ),
        ("crash_recovery_list", json!({"projectPath": "p"})),
        ("crash_recovery_clear", json!({"projectPath": "p"})),
        ("scan_cloud_conflict_copies", json!({"projectPath": "p"})),
        ("get_recent_diagnostic_logs", json!({"maxLines": 10})),
    ];

    let mut failures = Vec::new();
    for (cmd, payload) in guarded {
        match invoke(&win, cmd, payload) {
            Err(err) => {
                let msg = err.as_str().unwrap_or_default();
                if !msg.contains(APP_LOCK_LOCKED_ERR) {
                    failures.push(format!("{cmd}: unexpected err while locked: {err}"));
                }
            }
            Ok(resp) => {
                failures.push(format!(
                    "{cmd}: unexpectedly succeeded while locked: {:?}",
                    resp.deserialize::<Value>().ok()
                ));
            }
        }
    }
    assert!(
        failures.is_empty(),
        "locked command failures ({}):\n{}",
        failures.len(),
        failures.join("\n")
    );

    // 刻意吞掉锁定拒收的命令：验证返回值安全无副作用。
    let sec_avail = invoke(&win, "secret_available", json!({}))
        .expect("secret_available should return false while locked")
        .deserialize::<bool>()
        .expect("bool");
    assert!(!sec_avail);

    invoke(&win, "cancel_backup", json!({}))
        .expect("cancel_backup should return ok noop while locked");

    let cancelled = invoke(&win, "safe_http_cancel", json!({"requestId": "r1"}))
        .expect("safe_http_cancel should return ok false while locked")
        .deserialize::<bool>()
        .expect("bool");
    assert!(!cancelled);

    cleanup_on_exit_for_test(app.handle());
}

#[test]
fn default_feature_command_registry_builds_and_registers_core_commands() {
    let mut app = register_app_commands_for_test(mock_builder())
        .build(mock_context(noop_assets()))
        .expect("build mock app under default features with full command registry");
    setup_app_for_test(&mut app).expect("setup_app_for_test should succeed under default features");
    let win = if let Some(w) = app.get_webview_window("main") {
        w
    } else {
        WebviewWindowBuilder::new(&app, "main", Default::default())
            .build()
            .expect("build mock main window")
    };

    // 验证核心只读/控制命令均已正确注册（不会返回 unknown command 错误）。
    for (cmd, payload) in [
        ("app_lock_state", json!({})),
        ("air_gap_get_status", json!({})),
        ("get_app_runtime_info", json!({})),
        ("updater_assert_allowed", json!({})),
    ] {
        match invoke(&win, cmd, payload) {
            Ok(_) => {}
            Err(err) => {
                let text = err.to_string();
                assert!(
                    !text.contains("not found") && !text.contains("unknown command"),
                    "command {cmd} should be registered in default build, got: {text}"
                );
            }
        }
    }

    cleanup_on_exit_for_test(app.handle());
}
