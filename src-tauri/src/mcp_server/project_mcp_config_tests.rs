// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use std::collections::HashMap;
use std::sync::{Arc, Mutex};

use super::*;
use crate::credential_vault::VaultBackend;
use crate::err_ctx::lock_recover;
use crate::tauri_test_harness::{ensure_main_window, global_test_serial, invoke_ipc_json};

fn test_tokens() -> auth::ProfileTokens {
    auth::ProfileTokens {
        writer_sub: "nb_writer_project_test_token_01".into(),
        reviewer: "nb_review_project_test_token_02".into(),
        architect: "nb_arch_project_test_token_0003".into(),
        full_legacy: "nb_full_project_test_token_0004".into(),
    }
}

fn temp_dir(tag: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!(
        "niko-buddy-proj-mcp-{tag}-{}-{}",
        std::process::id(),
        uuid::Uuid::new_v4().simple()
    ));
    std::fs::create_dir_all(&dir).expect("create temp dir");
    dir
}

struct DirCleanup(PathBuf);

impl Drop for DirCleanup {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

#[derive(Default)]
struct InMemoryVault {
    entries: Mutex<HashMap<String, String>>,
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

struct VaultStubGuard;

impl VaultStubGuard {
    fn install() -> Self {
        let vault = Arc::new(InMemoryVault::default());
        crate::credential_vault::__set_test_backend(Some(vault as Arc<dyn VaultBackend>));
        Self
    }
}

impl Drop for VaultStubGuard {
    fn drop(&mut self) {
        crate::credential_vault::__set_test_backend(None);
    }
}

#[test]
fn write_project_config_maintains_gitignore_crlf_and_registers_idempotently() {
    let app_data = temp_dir("appdata");
    let book = temp_dir("book");
    std::fs::write(book.join(".gitignore"), "node_modules/\r\n").expect("seed gitignore");

    let res = write_project_antigravity_mcp_config(
        &app_data,
        &book.to_string_lossy(),
        45901,
        session::ToolProfile::WriterSub,
        true,
        true,
        &test_tokens(),
    )
    .expect("write project config");

    assert!(res.gitignore_updated);
    assert!(res.registered);
    assert!(res.config.config_path.contains(".agents"));
    assert!(res.config.config_path.contains("nb-local"));
    assert!(!res.config.endpoint.contains("nb_writer_project"));

    let gi = std::fs::read_to_string(book.join(".gitignore")).expect("read gitignore");
    assert!(gi.contains("\r\n"), "must preserve CRLF");
    assert!(gi.contains(GITIGNORE_ENTRY_CONFIG));
    assert!(gi.contains(GITIGNORE_ENTRY_BACKUPS));

    // 再次写入应幂等（gitignore_updated == false，registered == false）
    let res2 = write_project_antigravity_mcp_config(
        &app_data,
        &book.to_string_lossy(),
        45901,
        session::ToolProfile::WriterSub,
        true,
        true,
        &test_tokens(),
    )
    .expect("re-write project config");
    assert!(!res2.gitignore_updated);
    assert!(!res2.registered);

    let registered = read_registered_project_configs(&app_data);
    assert_eq!(registered.len(), 1);

    // 端口切换 + 令牌轮换应同步更新已登记项目级配置
    let rotated = auth::ProfileTokens {
        writer_sub: "nb_writer_rotated_token_0000001".into(),
        reviewer: "nb_review_rotated_token_0000002".into(),
        architect: "nb_arch_rotated_token_000000003".into(),
        full_legacy: "nb_full_rotated_token_000000004".into(),
    };
    let (synced, warnings) = sync_registered_project_mcp_configs(&app_data, 46002, &rotated);
    assert!(warnings.is_empty(), "warnings={warnings:?}");
    assert_eq!(synced.len(), 1);

    let raw_cfg =
        std::fs::read_to_string(project_mcp_config_path(&book)).expect("read synced config");
    assert!(raw_cfg.contains("127.0.0.1:46002"));
    assert!(raw_cfg.contains("nb_writer_rotated_token_0000001"));
    assert!(raw_cfg.contains("nb_review_rotated_token_0000002"));

    let _ = std::fs::remove_dir_all(&app_data);
    let _ = std::fs::remove_dir_all(&book);
}

#[test]
fn canonicalize_rejects_relative_and_traversal_and_gitignore_creates_when_missing() {
    assert!(canonicalize_safe_project_root("").is_err());
    assert!(canonicalize_safe_project_root("relative/path").is_err());
    assert!(canonicalize_safe_project_root("/tmp/../etc").is_err());

    let book = temp_dir("fresh");
    let (_, updated) = ensure_project_gitignore(&book).expect("create gitignore");
    assert!(updated);
    let gi = std::fs::read_to_string(book.join(".gitignore")).expect("read gitignore");
    assert!(gi.contains(GITIGNORE_ENTRY_CONFIG));
    assert!(!gi.contains("\r\n"));

    let _ = std::fs::remove_dir_all(&book);
}

#[test]
fn issue_89_reconcile_registered_project_configs_only_syncs_drifted_entries() {
    let app_data = temp_dir("appdata-reconcile");
    let book = temp_dir("book-reconcile");
    let initial = test_tokens();

    write_project_antigravity_mcp_config(
        &app_data,
        &book.to_string_lossy(),
        45871,
        session::ToolProfile::WriterSub,
        true,
        true,
        &initial,
    )
    .expect("write initial project config");

    // 无漂移且 force_sync=false -> 不重复写回
    let (synced_clean, warns_clean) =
        reconcile_registered_project_mcp_configs_if_drifted(&app_data, 45871, &initial, false);
    assert!(warns_clean.is_empty());
    assert!(synced_clean.is_empty());

    // 单 Profile 重建漂移 -> force_sync=false 也自动写回修复
    let mut drifted = initial.clone();
    drifted.writer_sub = "nb_writer_rebuilt_after_restart_89".into();
    let (synced_drifted, warns_drifted) =
        reconcile_registered_project_mcp_configs_if_drifted(&app_data, 45871, &drifted, false);
    assert!(warns_drifted.is_empty());
    assert_eq!(synced_drifted.len(), 1);
    let raw_cfg = std::fs::read_to_string(project_mcp_config_path(&book)).unwrap();
    assert!(raw_cfg.contains("nb_writer_rebuilt_after_restart_89"));

    let _ = std::fs::remove_dir_all(&app_data);
    let _ = std::fs::remove_dir_all(&book);
}

#[test]
fn issue_178_4_write_project_client_mcp_config_writes_claude_and_cursor_inside_project_only() {
    let book = temp_dir("client-cfg");
    let tokens = test_tokens();

    // Pre-seed third-party entry in .mcp.json and CRLF .gitignore
    std::fs::write(
        book.join(".mcp.json"),
        r#"{"mcpServers":{"third-party":{"command":"npx"}},"custom":1}"#,
    )
    .expect("seed .mcp.json");
    std::fs::write(book.join(".gitignore"), "dist/\r\n").expect("seed gitignore");

    // 1. Claude Code (.mcp.json) dual profile preserves third-party entries and updates .gitignore
    let claude = write_project_client_mcp_config(
        &book.to_string_lossy(),
        "claude-code",
        45871,
        session::ToolProfile::WriterSub,
        true,
        true,
        &tokens,
    )
    .expect("write claude .mcp.json");
    assert_eq!(claude.client, "claude-code");
    assert!(claude.config_path.ends_with(".mcp.json"));
    assert!(claude.gitignore_updated);
    assert!(!claude.endpoint.contains("nb_writer_project"));
    let claude_json: Value =
        serde_json::from_str(&std::fs::read_to_string(book.join(".mcp.json")).unwrap()).unwrap();
    assert_eq!(claude_json["custom"], json!(1));
    assert_eq!(
        claude_json["mcpServers"]["third-party"]["command"],
        json!("npx")
    );
    assert_eq!(
        claude_json["mcpServers"]["niko-buddy-writer"]["type"],
        json!("http")
    );
    assert_eq!(
        claude_json["mcpServers"]["niko-buddy-writer"]["url"],
        json!("http://127.0.0.1:45871/mcp?profile=writer-sub&compact=1")
    );
    assert_eq!(
        claude_json["mcpServers"]["niko-buddy-reviewer"]["headers"]["Authorization"],
        json!("Bearer nb_review_project_test_token_02")
    );

    // 2. Cursor (.cursor/mcp.json) single profile writes inside project/.cursor/mcp.json
    let cursor = write_project_client_mcp_config(
        &book.to_string_lossy(),
        "cursor",
        45900,
        session::ToolProfile::Architect,
        false,
        false,
        &tokens,
    )
    .expect("write cursor .cursor/mcp.json");
    assert_eq!(cursor.client, "cursor");
    assert!(cursor
        .config_path
        .replace('\\', "/")
        .ends_with(".cursor/mcp.json"));
    assert!(cursor.gitignore_updated);
    let cursor_json: Value = serde_json::from_str(
        &std::fs::read_to_string(book.join(".cursor").join("mcp.json")).unwrap(),
    )
    .unwrap();
    assert!(cursor_json["mcpServers"]["niko-buddy"]
        .get("type")
        .is_none());
    assert_eq!(
        cursor_json["mcpServers"]["niko-buddy"]["url"],
        json!("http://127.0.0.1:45900/mcp?profile=architect")
    );
    assert_eq!(
        cursor_json["mcpServers"]["niko-buddy"]["headers"]["Authorization"],
        json!("Bearer nb_arch_project_test_token_0003")
    );

    // .gitignore preserves CRLF and excludes both client configs
    let gi = std::fs::read_to_string(book.join(".gitignore")).unwrap();
    assert!(gi.contains("\r\n"));
    assert!(gi.contains(".mcp.json"));
    assert!(gi.contains(".cursor/mcp.json"));

    // 3. Codex & unknown clients are strictly rejected (never touch user home)
    assert!(write_project_client_mcp_config(
        &book.to_string_lossy(),
        "codex",
        45871,
        session::ToolProfile::WriterSub,
        true,
        true,
        &tokens,
    )
    .is_err());
    assert!(write_project_client_mcp_config(
        &book.to_string_lossy(),
        "unknown",
        45871,
        session::ToolProfile::WriterSub,
        true,
        true,
        &tokens,
    )
    .is_err());

    // 4. Relative & traversal paths are strictly rejected
    assert!(write_project_client_mcp_config(
        "relative/book",
        "claude-code",
        45871,
        session::ToolProfile::WriterSub,
        true,
        true,
        &tokens,
    )
    .is_err());
    assert!(write_project_client_mcp_config(
        "/tmp/../etc",
        "cursor",
        45871,
        session::ToolProfile::WriterSub,
        true,
        true,
        &tokens,
    )
    .is_err());

    let _ = std::fs::remove_dir_all(&book);
}

#[test]
fn project_antigravity_write_result_serializes_flat_without_nested_config() {
    let res = ProjectAntigravityMcpConfigWriteResult {
        config: crate::mcp_server::AntigravityMcpConfigWriteResult {
            config_path: "/book/.agents/plugins/nb-local/mcp_config.json".to_string(),
            server_name: "niko-buddy".to_string(),
            endpoint: "http://127.0.0.1:45871/mcp?profile=writer-sub&compact=1".to_string(),
            profile: "writer-sub".to_string(),
            token_status: crate::mcp_server::McpTokenStatus {
                configured: true,
                prefix: "nb_".to_string(),
                masked_preview: "nb_***".to_string(),
                fingerprint: "abcd1234".to_string(),
                length: 32,
                profiles: None,
            },
        },
        project_path: "/book".to_string(),
        gitignore_path: "/book/.gitignore".to_string(),
        gitignore_updated: true,
        registered: true,
    };
    let wire =
        serde_json::to_value(&res).expect("serialize ProjectAntigravityMcpConfigWriteResult");
    assert!(
        wire.get("config").is_none(),
        "flattened wire JSON must not nest config"
    );
    assert_eq!(wire["profile"], json!("writer-sub"));
    assert_eq!(
        wire["configPath"],
        json!("/book/.agents/plugins/nb-local/mcp_config.json")
    );
    assert_eq!(wire["tokenStatus"]["configured"], json!(true));
    assert_eq!(wire["registered"], json!(true));
}

#[test]
fn issue_210_2_project_client_configs_register_and_sync_on_token_rotation_port_switch_and_drift() {
    let make_tokens = |tag: &str| auth::ProfileTokens {
        writer_sub: format!("nb_writer_{tag}_project_token_0001"),
        reviewer: format!("nb_review_{tag}_project_token_0002"),
        architect: format!("nb_arch_{tag}_project_token_00003"),
        full_legacy: format!("nb_full_{tag}_project_token_00004"),
    };
    let app_data = temp_dir("issue210-2-appdata");
    let book = temp_dir("issue210-2-book");

    let initial = make_tokens("init");
    // 先写入第三方 MCP 条目，验证同步不破坏非受管配置
    std::fs::write(
        book.join(".mcp.json"),
        r#"{"mcpServers":{"third-party":{"type":"http","url":"http://127.0.0.1:9999/mcp"}}}"#,
    )
    .unwrap();

    let claude_res = write_project_client_mcp_config_with_registry(
        Some(&app_data),
        &book.to_string_lossy(),
        "claude-code",
        45871,
        session::ToolProfile::WriterSub,
        true,
        true,
        &initial,
    )
    .expect("write and register claude-code .mcp.json");
    assert_eq!(claude_res.client, "claude-code");

    let cursor_res = write_project_client_mcp_config_with_registry(
        Some(&app_data),
        &book.to_string_lossy(),
        "cursor",
        45871,
        session::ToolProfile::WriterSub,
        false,
        true,
        &initial,
    )
    .expect("write and register cursor .cursor/mcp.json");
    assert_eq!(cursor_res.client, "cursor");

    let entries = read_registered_project_client_configs(&app_data);
    assert_eq!(entries.len(), 2);

    // 1) 无漂移时 reconcile 零写入
    let (noop_synced, noop_warns) =
        reconcile_registered_project_mcp_configs_if_drifted(&app_data, 45871, &initial, false);
    assert!(noop_synced.is_empty(), "unexpected sync: {noop_synced:?}");
    assert!(noop_warns.is_empty(), "unexpected warns: {noop_warns:?}");

    // 2) Token 轮换 + 端口切换触发全量同步
    let rotated = make_tokens("rot2");
    let (synced, warns) = sync_registered_project_mcp_configs(&app_data, 46123, &rotated);
    assert_eq!(synced.len(), 2, "synced={synced:?}, warns={warns:?}");
    assert!(warns.is_empty(), "warns={warns:?}");

    let claude_doc: Value =
        serde_json::from_str(&std::fs::read_to_string(book.join(".mcp.json")).unwrap()).unwrap();
    assert_eq!(
        claude_doc["mcpServers"]["third-party"]["url"],
        json!("http://127.0.0.1:9999/mcp"),
        "third-party server must be preserved"
    );
    assert_eq!(
        claude_doc["mcpServers"]["niko-buddy-writer"]["type"],
        json!("http")
    );
    assert_eq!(
        claude_doc["mcpServers"]["niko-buddy-writer"]["url"],
        json!("http://127.0.0.1:46123/mcp?profile=writer-sub&compact=1")
    );
    assert_eq!(
        claude_doc["mcpServers"]["niko-buddy-writer"]["headers"]["Authorization"],
        json!(format!("Bearer {}", rotated.writer_sub))
    );
    assert_eq!(
        claude_doc["mcpServers"]["niko-buddy-reviewer"]["headers"]["Authorization"],
        json!(format!("Bearer {}", rotated.reviewer))
    );

    let cursor_doc: Value = serde_json::from_str(
        &std::fs::read_to_string(book.join(".cursor").join("mcp.json")).unwrap(),
    )
    .unwrap();
    assert_eq!(
        cursor_doc["mcpServers"]["niko-buddy"]["url"],
        json!("http://127.0.0.1:46123/mcp?profile=writer-sub&compact=1")
    );
    assert_eq!(
        cursor_doc["mcpServers"]["niko-buddy"]["headers"]["Authorization"],
        json!(format!("Bearer {}", rotated.writer_sub))
    );

    // 3) 仅端口/令牌漂移时非强制 reconcile 自动自愈
    let drifted_tokens = make_tokens("drift3");
    let (healed, heal_warns) = reconcile_registered_project_mcp_configs_if_drifted(
        &app_data,
        46124,
        &drifted_tokens,
        false,
    );
    assert_eq!(healed.len(), 2, "healed={healed:?}, warns={heal_warns:?}");
    assert!(heal_warns.is_empty());

    let _ = std::fs::remove_dir_all(&app_data);
    let _ = std::fs::remove_dir_all(&book);
}

// ── 新增覆盖率补测 ────────────────────────────────────────────────────────────

#[test]
fn project_mcp_client_kind_parse_as_str_config_path_and_gitignore_entries() {
    assert_eq!(
        ProjectMcpClientKind::parse(" CLAUDE-CODE ").unwrap(),
        ProjectMcpClientKind::ClaudeCode
    );
    assert_eq!(
        ProjectMcpClientKind::parse(" Cursor ").unwrap(),
        ProjectMcpClientKind::Cursor
    );
    let codex_err = ProjectMcpClientKind::parse("CODEX").unwrap_err();
    assert!(codex_err.contains("snippet-only"));
    let other_err = ProjectMcpClientKind::parse("vscode").unwrap_err();
    assert!(other_err.contains("Unsupported project MCP client"));
    assert!(ProjectMcpClientKind::parse("").is_err());

    let root = temp_dir("client-kind");
    let _cleanup = DirCleanup(root.clone());
    assert_eq!(ProjectMcpClientKind::ClaudeCode.as_str(), "claude-code");
    assert_eq!(ProjectMcpClientKind::Cursor.as_str(), "cursor");
    assert_eq!(
        ProjectMcpClientKind::ClaudeCode.config_path(&root),
        root.join(".mcp.json")
    );
    assert_eq!(
        ProjectMcpClientKind::Cursor.config_path(&root),
        root.join(".cursor").join("mcp.json")
    );
    assert_eq!(
        ProjectMcpClientKind::ClaudeCode.gitignore_entries(),
        &[
            GITIGNORE_ENTRY_CLAUDE_MCP,
            GITIGNORE_ENTRY_CLAUDE_MCP_BACKUPS
        ]
    );
    assert_eq!(
        ProjectMcpClientKind::Cursor.gitignore_entries(),
        &[
            GITIGNORE_ENTRY_CURSOR_MCP,
            GITIGNORE_ENTRY_CURSOR_MCP_BACKUPS
        ]
    );
}

#[test]
fn canonicalize_safe_project_root_rejects_control_chars_nonexistent_file_and_symlink() {
    let base = temp_dir("canon-edge");
    let _cleanup = DirCleanup(base.clone());

    assert!(canonicalize_safe_project_root("   ").is_err());
    assert!(canonicalize_safe_project_root("/tmp/a\0b")
        .unwrap_err()
        .contains("control"));
    assert!(canonicalize_safe_project_root("/tmp/a\nb")
        .unwrap_err()
        .contains("control"));
    assert!(canonicalize_safe_project_root("a\\..\\b")
        .unwrap_err()
        .contains("traversal"));

    let missing = base.join("does-not-exist");
    assert!(canonicalize_safe_project_root(&missing.to_string_lossy()).is_err());

    let regular_file = base.join("plain.txt");
    std::fs::write(&regular_file, "hello").unwrap();
    let file_err = canonicalize_safe_project_root(&regular_file.to_string_lossy()).unwrap_err();
    assert!(!file_err.is_empty());

    #[cfg(unix)]
    {
        let link_dir = base.join("symlink-book");
        let real_dir = base.join("real-book");
        std::fs::create_dir_all(&real_dir).unwrap();
        std::os::unix::fs::symlink(&real_dir, &link_dir).unwrap();
        let sym_err = canonicalize_safe_project_root(&link_dir.to_string_lossy()).unwrap_err();
        assert!(sym_err.contains("non-symlink directory"));
    }

    let ok_root = canonicalize_safe_project_root(&base.to_string_lossy()).unwrap();
    assert!(ok_root.is_dir());
}

#[test]
fn ensure_project_gitignore_entries_handles_missing_eol_existing_header_dir_and_symlink() {
    // 1. 无尾随换行的 LF 文件，且已有 header + 部分条目时仅补齐缺失项不重复 header
    let book_lf = temp_dir("gi-lf");
    let _c1 = DirCleanup(book_lf.clone());
    std::fs::write(
        book_lf.join(".gitignore"),
        format!("dist\n{GITIGNORE_HEADER_COMMENT}\n{GITIGNORE_ENTRY_CONFIG}"),
    )
    .unwrap();
    let (_, updated) = ensure_project_gitignore(&book_lf).expect("update partial gitignore");
    assert!(updated);
    let content = std::fs::read_to_string(book_lf.join(".gitignore")).unwrap();
    assert_eq!(content.matches(GITIGNORE_HEADER_COMMENT).count(), 1);
    assert!(content.contains(GITIGNORE_ENTRY_BACKUPS));
    assert!(!content.contains("\r\n"));

    // 再次调用应幂等返回 false
    let (_, updated_again) = ensure_project_gitignore(&book_lf).expect("idempotent gitignore");
    assert!(!updated_again);

    // 2. 无尾随换行的 CRLF 文件应保留 CRLF 并自动补换行
    let book_crlf = temp_dir("gi-crlf");
    let _c2 = DirCleanup(book_crlf.clone());
    std::fs::write(book_crlf.join(".gitignore"), "a/\r\nb").unwrap();
    let (_, updated_crlf) = ensure_project_gitignore(&book_crlf).expect("update crlf gitignore");
    assert!(updated_crlf);
    let crlf_content = std::fs::read_to_string(book_crlf.join(".gitignore")).unwrap();
    assert!(crlf_content.starts_with("a/\r\nb\r\n"));
    assert!(crlf_content.contains(GITIGNORE_ENTRY_CONFIG));

    // 3. .gitignore 为目录时拒绝覆写
    let book_dir = temp_dir("gi-dir");
    let _c3 = DirCleanup(book_dir.clone());
    std::fs::create_dir_all(book_dir.join(".gitignore")).unwrap();
    let dir_err = ensure_project_gitignore(&book_dir).unwrap_err();
    assert!(dir_err.contains("Expected regular file"));

    // 4. Unix 下 .gitignore 为符号链接时拒绝
    #[cfg(unix)]
    {
        let book_sym = temp_dir("gi-sym");
        let _c4 = DirCleanup(book_sym.clone());
        let target = book_sym.join("real-ignore");
        std::fs::write(&target, "dist/\n").unwrap();
        std::os::unix::fs::symlink(&target, book_sym.join(".gitignore")).unwrap();
        let sym_err = ensure_project_gitignore(&book_sym).unwrap_err();
        assert!(sym_err.contains("Symlink or reparse point rejected"));
    }
}

#[test]
fn registry_read_write_handles_corrupt_dir_dedup_reordering_and_max_cap_64() {
    let app_missing = temp_dir("reg-missing");
    let _c1 = DirCleanup(app_missing.clone());
    assert!(read_registered_project_configs(&app_missing).is_empty());
    assert!(read_registered_project_client_configs(&app_missing).is_empty());

    // 注册表路径为目录时 fail-safe 返回空列表
    let app_dir = temp_dir("reg-is-dir");
    let _c2 = DirCleanup(app_dir.clone());
    std::fs::create_dir_all(app_dir.join(PROJECT_CONFIGS_REGISTRY_FILENAME)).unwrap();
    assert!(read_registered_project_configs(&app_dir).is_empty());

    // 损坏 JSON 返回空列表
    let app_bad = temp_dir("reg-corrupt");
    let _c3 = DirCleanup(app_bad.clone());
    std::fs::write(app_bad.join(PROJECT_CONFIGS_REGISTRY_FILENAME), "{bad json").unwrap();
    assert!(read_registered_project_configs(&app_bad).is_empty());

    // 过滤空项、非法客户端（codex/unknown）、空白 projectPath，以及 version=0 归正
    std::fs::write(
        app_bad.join(PROJECT_CONFIGS_REGISTRY_FILENAME),
        json!({
            "version": 0,
            "projects": ["  ", "/valid/book-a"],
            "clientEntries": [
                { "projectPath": " ", "client": "claude-code" },
                { "projectPath": "/valid/book-a", "client": "codex" },
                { "projectPath": "/valid/book-a", "client": "unknown" },
                { "projectPath": " /valid/book-a ", "client": "CURSOR" }
            ]
        })
        .to_string(),
    )
    .unwrap();
    let parsed = read_persisted_project_configs(&app_bad);
    assert_eq!(parsed.version, 1);
    assert_eq!(parsed.projects, vec!["/valid/book-a".to_string()]);
    assert_eq!(parsed.client_entries.len(), 1);
    assert_eq!(parsed.client_entries[0].client, "cursor");

    // 去重、最新置前与 MAX_REGISTERED_PROJECT_CONFIGS (64) 截断
    let app_cap = temp_dir("reg-cap");
    let _c4 = DirCleanup(app_cap.clone());
    let base_roots = temp_dir("reg-roots");
    let _c5 = DirCleanup(base_roots.clone());
    let mut created_roots = Vec::new();
    for i in 0..(MAX_REGISTERED_PROJECT_CONFIGS + 3) {
        let p = base_roots.join(format!("book-{i:03}"));
        std::fs::create_dir_all(&p).unwrap();
        let inserted = register_project_config_root(&app_cap, &p).unwrap();
        assert!(inserted);
        let client_inserted =
            register_project_client_config(&app_cap, &p, ProjectMcpClientKind::ClaudeCode).unwrap();
        assert!(client_inserted);
        created_roots.push(p);
    }
    let projects = read_registered_project_configs(&app_cap);
    assert_eq!(projects.len(), MAX_REGISTERED_PROJECT_CONFIGS);
    assert!(projects[0].contains("book-066"));

    // 重复登记已有项返回 false 且置前
    let existing = &created_roots[50];
    assert!(!register_project_config_root(&app_cap, existing).unwrap());
    assert!(read_registered_project_configs(&app_cap)[0].contains("book-050"));

    assert!(
        !register_project_client_config(&app_cap, existing, ProjectMcpClientKind::ClaudeCode)
            .unwrap()
    );
    let client_entries = read_registered_project_client_configs(&app_cap);
    assert_eq!(client_entries.len(), MAX_REGISTERED_PROJECT_CONFIGS);
    assert!(client_entries[0].project_path.contains("book-050"));
    assert_eq!(client_entries[0].client, "claude-code");

    // 同一项目登记 Cursor 应视作独立条目并保留 projects 列表
    assert!(
        register_project_client_config(&app_cap, existing, ProjectMcpClientKind::Cursor).unwrap()
    );
    assert_eq!(
        read_registered_project_client_configs(&app_cap)[0].client,
        "cursor"
    );
    assert_eq!(
        read_registered_project_configs(&app_cap).len(),
        MAX_REGISTERED_PROJECT_CONFIGS
    );

    #[cfg(unix)]
    {
        let app_sym = temp_dir("reg-sym");
        let _c6 = DirCleanup(app_sym.clone());
        let target = app_sym.join("real-reg.json");
        std::fs::write(&target, r#"{"version":1,"projects":["/a"]}"#).unwrap();
        std::os::unix::fs::symlink(&target, app_sym.join(PROJECT_CONFIGS_REGISTRY_FILENAME))
            .unwrap();
        assert!(read_registered_project_configs(&app_sym).is_empty());
    }
}

#[test]
fn write_project_antigravity_single_profile_and_invalid_path() {
    let app_data = temp_dir("agy-single-app");
    let book = temp_dir("agy-single-book");
    let _c1 = DirCleanup(app_data.clone());
    let _c2 = DirCleanup(book.clone());

    let res = write_project_antigravity_mcp_config(
        &app_data,
        &book.to_string_lossy(),
        45910,
        session::ToolProfile::Reviewer,
        false,
        false,
        &test_tokens(),
    )
    .expect("single-profile antigravity write");
    assert_eq!(res.config.profile, "reviewer");
    assert!(res.registered);
    assert!(res.gitignore_updated);
    let raw = std::fs::read_to_string(project_mcp_config_path(&book)).unwrap();
    assert!(raw.contains("127.0.0.1:45910/mcp?profile=reviewer"));
    assert!(!raw.contains("compact=1"));

    assert!(write_project_antigravity_mcp_config(
        &app_data,
        "relative/bad",
        45910,
        session::ToolProfile::Reviewer,
        false,
        false,
        &test_tokens(),
    )
    .is_err());
}

#[test]
fn client_entry_profile_compact_bearer_and_match_helpers_cover_all_branches() {
    // extract_client_entry_profile_and_compact
    assert_eq!(
        extract_client_entry_profile_and_compact(
            "niko-buddy",
            &json!({ "url": "http://127.0.0.1:45871/mcp?profile=architect&compact=1" })
        )
        .unwrap(),
        (session::ToolProfile::Architect, true)
    );
    assert_eq!(
        extract_client_entry_profile_and_compact(
            "niko-buddy-reviewer",
            &json!({ "url": "http://127.0.0.1:45871/mcp?profile=reviewer&compact=true#frag" })
        )
        .unwrap(),
        (session::ToolProfile::Reviewer, true)
    );
    assert_eq!(
        extract_client_entry_profile_and_compact(
            "niko-buddy",
            &json!({ "url": "http://127.0.0.1:45871/mcp?&&bare&profile=full-legacy&compact=0" })
        )
        .unwrap(),
        (session::ToolProfile::FullLegacy, false)
    );
    assert_eq!(
        extract_client_entry_profile_and_compact("niko-buddy-reviewer", &json!({})).unwrap(),
        (session::ToolProfile::Reviewer, false)
    );
    assert_eq!(
        extract_client_entry_profile_and_compact("niko-buddy-writer", &json!({})).unwrap(),
        (session::ToolProfile::WriterSub, false)
    );
    assert!(extract_client_entry_profile_and_compact(
        "niko-buddy",
        &json!({ "url": "http://127.0.0.1:45871/mcp?profile=bogus" })
    )
    .unwrap_err()
    .contains("Unknown MCP tool profile"));

    // extract_client_bearer_token
    assert!(extract_client_bearer_token(&json!({})).is_none());
    assert!(extract_client_bearer_token(&json!({ "headers": "not-obj" })).is_none());
    assert!(extract_client_bearer_token(&json!({ "headers": { "X-Other": "1" } })).is_none());
    assert!(
        extract_client_bearer_token(&json!({ "headers": { "authorization": "Basic abc" } }))
            .is_none()
    );
    assert_eq!(
        extract_client_bearer_token(&json!({
            "headers": { "authorization": "Bearer secret_tok_123" }
        })),
        Some("secret_tok_123")
    );

    // client_entry_matches_expected
    let url = "http://127.0.0.1:45871/mcp?profile=writer-sub&compact=1";
    let tok = "nb_writer_project_test_token_01";
    let claude_entry_ok = json!({
        "type": "http",
        "url": url,
        "headers": { "Authorization": format!("Bearer {tok}") }
    });
    let claude_entry_no_type = json!({
        "url": url,
        "headers": { "Authorization": format!("Bearer {tok}") }
    });
    assert!(client_entry_matches_expected(
        ProjectMcpClientKind::ClaudeCode,
        &claude_entry_ok,
        url,
        tok
    ));
    assert!(!client_entry_matches_expected(
        ProjectMcpClientKind::ClaudeCode,
        &claude_entry_no_type,
        url,
        tok
    ));
    assert!(client_entry_matches_expected(
        ProjectMcpClientKind::Cursor,
        &claude_entry_no_type,
        url,
        tok
    ));
    assert!(!client_entry_matches_expected(
        ProjectMcpClientKind::Cursor,
        &claude_entry_no_type,
        url,
        "wrong_token"
    ));
}

#[test]
fn reconcile_project_client_mcp_config_handles_missing_empty_corrupt_dir_third_party_force_and_drift(
) {
    let book = temp_dir("reconcile-client-edge");
    let _c1 = DirCleanup(book.clone());
    let tokens = test_tokens();

    // 1. 非法 tokens（空值 / 重复值）拒绝
    let mut bad_tokens = tokens.clone();
    bad_tokens.writer_sub.clear();
    assert!(reconcile_project_client_mcp_config_if_drifted(
        &book,
        ProjectMcpClientKind::ClaudeCode,
        45871,
        &bad_tokens,
        false
    )
    .is_err());

    // 2. 配置文件不存在返回 Ok(false)
    assert!(!reconcile_project_client_mcp_config_if_drifted(
        &book,
        ProjectMcpClientKind::ClaudeCode,
        45871,
        &tokens,
        false
    )
    .unwrap());

    // 3. 空文件 -> 无 mcpServers -> Ok(false)
    std::fs::write(book.join(".mcp.json"), "   \n").unwrap();
    assert!(!reconcile_project_client_mcp_config_if_drifted(
        &book,
        ProjectMcpClientKind::ClaudeCode,
        45871,
        &tokens,
        true
    )
    .unwrap());

    // 4. 仅含第三方条目 -> Ok(false)
    std::fs::write(
        book.join(".mcp.json"),
        r#"{"mcpServers":{"third-party":{"command":"npx"}}}"#,
    )
    .unwrap();
    assert!(!reconcile_project_client_mcp_config_if_drifted(
        &book,
        ProjectMcpClientKind::ClaudeCode,
        45871,
        &tokens,
        true
    )
    .unwrap());

    // 5. 损坏 JSON -> Err
    std::fs::write(book.join(".mcp.json"), "{broken").unwrap();
    assert!(reconcile_project_client_mcp_config_if_drifted(
        &book,
        ProjectMcpClientKind::ClaudeCode,
        45871,
        &tokens,
        false
    )
    .unwrap_err()
    .contains("malformed JSON"));

    // 6. 受管条目含未知 profile -> Err
    std::fs::write(
        book.join(".mcp.json"),
        r#"{"mcpServers":{"niko-buddy":{"type":"http","url":"http://127.0.0.1:45871/mcp?profile=invalid"}}}"#,
    )
    .unwrap();
    assert!(reconcile_project_client_mcp_config_if_drifted(
        &book,
        ProjectMcpClientKind::ClaudeCode,
        45871,
        &tokens,
        false
    )
    .unwrap_err()
    .contains("Unknown MCP tool profile"));

    // 7. ClaudeCode 缺少 type:"http" 视为漂移并自动修复；修复后 force_sync=false 返回 false，force_sync=true 返回 true
    std::fs::write(
        book.join(".mcp.json"),
        json!({
            "mcpServers": {
                "niko-buddy": {
                    "url": "http://127.0.0.1:45871/mcp?profile=writer-sub&compact=1",
                    "headers": { "Authorization": format!("Bearer {}", tokens.writer_sub) }
                }
            }
        })
        .to_string(),
    )
    .unwrap();
    assert!(reconcile_project_client_mcp_config_if_drifted(
        &book,
        ProjectMcpClientKind::ClaudeCode,
        45871,
        &tokens,
        false
    )
    .unwrap());
    let repaired: Value =
        serde_json::from_str(&std::fs::read_to_string(book.join(".mcp.json")).unwrap()).unwrap();
    assert_eq!(repaired["mcpServers"]["niko-buddy"]["type"], json!("http"));
    assert!(!reconcile_project_client_mcp_config_if_drifted(
        &book,
        ProjectMcpClientKind::ClaudeCode,
        45871,
        &tokens,
        false
    )
    .unwrap());
    assert!(reconcile_project_client_mcp_config_if_drifted(
        &book,
        ProjectMcpClientKind::ClaudeCode,
        45871,
        &tokens,
        true
    )
    .unwrap());

    // 8. 配置路径为目录时拒绝
    let book_dir = temp_dir("reconcile-is-dir");
    let _c2 = DirCleanup(book_dir.clone());
    std::fs::create_dir_all(book_dir.join(".mcp.json")).unwrap();
    assert!(reconcile_project_client_mcp_config_if_drifted(
        &book_dir,
        ProjectMcpClientKind::ClaudeCode,
        45871,
        &tokens,
        false
    )
    .unwrap_err()
    .contains("Expected regular file"));

    // 9. Unix 下配置路径为符号链接时拒绝
    #[cfg(unix)]
    {
        let book_sym = temp_dir("reconcile-sym");
        let _c3 = DirCleanup(book_sym.clone());
        let real = book_sym.join("real.json");
        std::fs::write(&real, "{}").unwrap();
        std::os::unix::fs::symlink(&real, book_sym.join(".mcp.json")).unwrap();
        assert!(reconcile_project_client_mcp_config_if_drifted(
            &book_sym,
            ProjectMcpClientKind::ClaudeCode,
            45871,
            &tokens,
            false
        )
        .unwrap_err()
        .contains("Symlink or reparse point rejected"));
    }
}

#[test]
fn write_project_client_mcp_config_rejects_bad_json_shapes_and_switches_dual_single_modes() {
    let book = temp_dir("client-shapes");
    let _c1 = DirCleanup(book.clone());
    let tokens = test_tokens();

    // 1. 重复 token 被 tokens.validate() 拒绝
    let mut dup_tokens = tokens.clone();
    dup_tokens.reviewer = dup_tokens.writer_sub.clone();
    assert!(write_project_client_mcp_config(
        &book.to_string_lossy(),
        "claude-code",
        45871,
        session::ToolProfile::WriterSub,
        false,
        false,
        &dup_tokens,
    )
    .is_err());

    // 2. 根节点为数组 -> 拒绝覆写
    std::fs::write(book.join(".mcp.json"), "[1, 2, 3]").unwrap();
    assert!(write_project_client_mcp_config(
        &book.to_string_lossy(),
        "claude-code",
        45871,
        session::ToolProfile::WriterSub,
        false,
        false,
        &tokens,
    )
    .unwrap_err()
    .contains("root must be a JSON object"));

    // 3. mcpServers 字段不是对象 -> 拒绝覆写
    std::fs::write(book.join(".mcp.json"), r#"{"mcpServers":[]}"#).unwrap();
    assert!(write_project_client_mcp_config(
        &book.to_string_lossy(),
        "claude-code",
        45871,
        session::ToolProfile::WriterSub,
        false,
        false,
        &tokens,
    )
    .unwrap_err()
    .contains("`mcpServers` field must be a JSON object"));

    // 4. 损坏 JSON -> 拒绝覆写
    std::fs::write(book.join(".mcp.json"), "{invalid").unwrap();
    assert!(write_project_client_mcp_config(
        &book.to_string_lossy(),
        "claude-code",
        45871,
        session::ToolProfile::WriterSub,
        false,
        false,
        &tokens,
    )
    .unwrap_err()
    .contains("malformed JSON"));

    // 5. 空文件可正常初始化，并在 dual <-> single 间互相清理旧键
    std::fs::write(book.join(".mcp.json"), "   ").unwrap();
    let dual = write_project_client_mcp_config(
        &book.to_string_lossy(),
        "claude-code",
        45871,
        session::ToolProfile::WriterSub,
        true,
        false,
        &tokens,
    )
    .expect("dual write on empty file");
    assert_eq!(dual.profile, "dual-writer-reviewer");
    assert_eq!(dual.server_name, "niko-buddy-writer + niko-buddy-reviewer");

    let single = write_project_client_mcp_config(
        &book.to_string_lossy(),
        "claude-code",
        45871,
        session::ToolProfile::FullLegacy,
        false,
        true,
        &tokens,
    )
    .expect("switch dual -> single");
    assert_eq!(single.profile, "full-legacy");
    assert_eq!(single.server_name, "niko-buddy");
    let doc: Value =
        serde_json::from_str(&std::fs::read_to_string(book.join(".mcp.json")).unwrap()).unwrap();
    assert!(doc["mcpServers"].get("niko-buddy").is_some());
    assert!(doc["mcpServers"].get("niko-buddy-writer").is_none());
    assert!(doc["mcpServers"].get("niko-buddy-reviewer").is_none());

    // 再次切回 dual，应清理 niko-buddy
    write_project_client_mcp_config(
        &book.to_string_lossy(),
        "claude-code",
        45871,
        session::ToolProfile::WriterSub,
        true,
        true,
        &tokens,
    )
    .expect("switch single -> dual");
    let doc2: Value =
        serde_json::from_str(&std::fs::read_to_string(book.join(".mcp.json")).unwrap()).unwrap();
    assert!(doc2["mcpServers"].get("niko-buddy").is_none());
    assert!(doc2["mcpServers"].get("niko-buddy-writer").is_some());
    assert!(doc2["mcpServers"].get("niko-buddy-reviewer").is_some());
}

#[test]
fn reconcile_registered_project_configs_records_warnings_for_missing_roots_and_corrupt_configs() {
    let app_data = temp_dir("reconcile-warn-app");
    let valid_empty = temp_dir("reconcile-warn-empty");
    let valid_corrupt = temp_dir("reconcile-warn-corrupt");
    let valid_cursor = temp_dir("reconcile-warn-cursor");
    let missing_root = app_data.join("deleted-book");
    let _c1 = DirCleanup(app_data.clone());
    let _c2 = DirCleanup(valid_empty.clone());
    let _c3 = DirCleanup(valid_corrupt.clone());
    let _c4 = DirCleanup(valid_cursor.clone());

    let tokens = test_tokens();
    // 1. valid_corrupt 的 Antigravity 与 Claude Code 配置均为损坏 JSON
    let agy_cfg = project_mcp_config_path(&valid_corrupt);
    std::fs::create_dir_all(agy_cfg.parent().unwrap()).unwrap();
    std::fs::write(&agy_cfg, "{broken-agy").unwrap();
    std::fs::write(valid_corrupt.join(".mcp.json"), "{broken-claude").unwrap();

    // 2. valid_cursor 存在旧端口的 Cursor 配置（应被成功自愈）
    write_project_client_mcp_config(
        &valid_cursor.to_string_lossy(),
        "cursor",
        45871,
        session::ToolProfile::WriterSub,
        false,
        true,
        &tokens,
    )
    .expect("seed cursor config");

    // 手动写入注册表，涵盖不存在目录、缺失配置、损坏配置与可自愈配置
    std::fs::write(
        app_data.join(PROJECT_CONFIGS_REGISTRY_FILENAME),
        json!({
            "version": 2,
            "projects": [
                missing_root.to_string_lossy(),
                valid_empty.to_string_lossy(),
                valid_corrupt.to_string_lossy()
            ],
            "clientEntries": [
                { "projectPath": missing_root.to_string_lossy(), "client": "claude-code" },
                { "projectPath": valid_empty.to_string_lossy(), "client": "cursor" },
                { "projectPath": valid_corrupt.to_string_lossy(), "client": "claude-code" },
                { "projectPath": valid_cursor.to_string_lossy(), "client": "cursor" }
            ]
        })
        .to_string(),
    )
    .unwrap();

    let (synced, warnings) =
        reconcile_registered_project_mcp_configs_if_drifted(&app_data, 46200, &tokens, false);
    assert_eq!(synced.len(), 1, "synced={synced:?}, warnings={warnings:?}");
    assert!(synced[0].replace('\\', "/").ends_with(".cursor/mcp.json"));
    // 4 个故障条目（2 个已删目录 + 2 个损坏 JSON）均记为告警，缺失文件条目不告警
    assert_eq!(warnings.len(), 4, "warnings={warnings:?}");
}

#[test]
fn tauri_cmd_write_project_client_mcp_config_ipc_success_and_validation_errors() {
    let _gate = global_test_serial();
    let _vault_serial = crate::credential_vault::vault_test_serial();
    let _vault = VaultStubGuard::install();

    let isolated_root = temp_dir("ipc-appdata");
    let book = temp_dir("ipc-book");
    let _c1 = DirCleanup(isolated_root.clone());
    let _c2 = DirCleanup(book.clone());

    let mut ctx = tauri::test::mock_context(tauri::test::noop_assets());
    ctx.config_mut().identifier = format!(
        "com.nikobuddy.test.projmcp.{}",
        uuid::Uuid::new_v4().simple()
    );
    ctx.config_mut().app.app_directories_override = Some(
        tauri::utils::config::AppDirectoriesOverride::Root(isolated_root),
    );
    let app = tauri::test::mock_builder()
        .manage(McpServerHandle::default())
        .invoke_handler(tauri::generate_handler![
            mcp_server_write_project_client_mcp_config,
        ])
        .build(ctx)
        .expect("build mock app for project_mcp_config");
    let win = ensure_main_window(&app);

    // 1. 越界/相对路径在 fs_scope::assert_path 阶段即被拦截
    let unreg_err = invoke_ipc_json(
        &win,
        "mcp_server_write_project_client_mcp_config",
        json!({
            "projectPath": "relative/unregistered-book",
            "client": "claude-code"
        }),
    )
    .expect_err("relative project root must be denied by fs_scope");
    assert!(unreg_err
        .as_str()
        .unwrap_or_default()
        .contains("FS_SCOPE_DENIED"));

    // 2. 注册项目根后，非法 profile 参数被拒绝
    crate::fs_scope::register_project_root(&book).expect("register book root");
    let bad_profile = invoke_ipc_json(
        &win,
        "mcp_server_write_project_client_mcp_config",
        json!({
            "projectPath": book.to_string_lossy(),
            "client": "claude-code",
            "profile": "not-a-profile"
        }),
    )
    .expect_err("unknown profile must fail");
    assert!(bad_profile
        .as_str()
        .unwrap_or_default()
        .contains("Unknown MCP tool profile"));

    // 3. 缺省可选参数 -> 默认双档 compact=true 写入 .mcp.json 并登记至隔离 app_data_dir
    let ok_claude = invoke_ipc_json(
        &win,
        "mcp_server_write_project_client_mcp_config",
        json!({
            "projectPath": book.to_string_lossy(),
            "client": "claude-code"
        }),
    )
    .expect("default claude-code IPC write must succeed");
    assert_eq!(ok_claude["client"], json!("claude-code"));
    assert_eq!(ok_claude["profile"], json!("dual-writer-reviewer"));
    assert!(book.join(".mcp.json").is_file());

    // 4. 显式单档参数写入 Cursor .cursor/mcp.json
    let ok_cursor = invoke_ipc_json(
        &win,
        "mcp_server_write_project_client_mcp_config",
        json!({
            "projectPath": book.to_string_lossy(),
            "client": "cursor",
            "profile": "architect",
            "dualProfile": false,
            "compact": false
        }),
    )
    .expect("explicit cursor IPC write must succeed");
    assert_eq!(ok_cursor["client"], json!("cursor"));
    assert_eq!(ok_cursor["profile"], json!("architect"));
    assert!(book.join(".cursor").join("mcp.json").is_file());

    let app_data_dir = app.path().app_data_dir().expect("isolated app_data_dir");
    let entries = read_registered_project_client_configs(&app_data_dir);
    assert_eq!(entries.len(), 2);
}
