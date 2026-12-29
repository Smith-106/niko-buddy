//! P0-7 / SEC-1 / SEC-2 / SEC-3 integration verification.
//!
//! Run serially inside `QMAI/src-tauri`:
//!   cargo test --test p0_7_sec_mcp_vault -- --nocapture

use std::fs;
use std::path::{Path, PathBuf};

use niko_buddy_lib::credential_vault::{
    account_for, api, validate_webview_vault_key, vault_delete_secret, vault_get_secret,
    vault_put_secret, WEBVIEW_RESERVED_PREFIXES,
};
use niko_buddy_lib::mcp_server::auth::{
    authenticate_authorization, vault_key_for_profile, ARCHITECT_TOKEN_VAULT_KEY,
    FULL_LEGACY_TOKEN_VAULT_KEY, LEGACY_TOKEN_VAULT_KEY, REVIEWER_TOKEN_VAULT_KEY,
    WRITER_SUB_TOKEN_VAULT_KEY,
};
use niko_buddy_lib::mcp_server::{
    build_profile_tokens_status, build_token_status, session::SessionScope,
    start_headless_for_test, sync_existing_mcp_config_token, write_antigravity_mcp_config_to_path,
    write_dual_profile_antigravity_mcp_config_to_path, ProfileTokens, ToolProfile,
};
use serde_json::{json, Value};

fn ensure_test_vault_stub() {
    #[cfg(feature = "test-vault-stub")]
    niko_buddy_lib::credential_vault::install_empty_memory_vault_for_integration_test();
}

fn sample_profile_tokens(seed: &str) -> ProfileTokens {
    ProfileTokens {
        writer_sub: format!("{seed}-writer-0123456789abcdef0123456789abcdef0123456789abcdef"),
        reviewer: format!("{seed}-review-fedcba9876543210fedcba9876543210fedcba9876543210"),
        architect: format!("{seed}-archit-11223344556677889900aabbccddeeff1122334455667788"),
        full_legacy: format!("{seed}-legacy-ffeeddccbbaa00998877665544332211ffeeddccbbaa0099"),
    }
}

struct TempDirGuard(PathBuf);

impl TempDirGuard {
    fn new(tag: &str) -> Self {
        let dir = std::env::temp_dir().join(format!(
            "nb-p07-sec-{tag}-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4().simple()
        ));
        fs::create_dir_all(&dir).expect("create temp dir");
        Self(dir)
    }
}

impl Drop for TempDirGuard {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

#[tokio::test]
async fn sec2_webview_vault_api_blocks_all_reserved_namespaces() {
    assert_eq!(
        WEBVIEW_RESERVED_PREFIXES,
        &["mcp-server:", "applock:", "mcp-remote:", "mcp:"]
    );

    assert_eq!(
        vault_key_for_profile(ToolProfile::WriterSub),
        WRITER_SUB_TOKEN_VAULT_KEY
    );
    assert_eq!(
        vault_key_for_profile(ToolProfile::Reviewer),
        REVIEWER_TOKEN_VAULT_KEY
    );
    assert_eq!(
        vault_key_for_profile(ToolProfile::Architect),
        ARCHITECT_TOKEN_VAULT_KEY
    );
    assert_eq!(
        vault_key_for_profile(ToolProfile::FullLegacy),
        FULL_LEGACY_TOKEN_VAULT_KEY
    );
    for internal_key in [
        LEGACY_TOKEN_VAULT_KEY,
        WRITER_SUB_TOKEN_VAULT_KEY,
        REVIEWER_TOKEN_VAULT_KEY,
        ARCHITECT_TOKEN_VAULT_KEY,
        FULL_LEGACY_TOKEN_VAULT_KEY,
    ] {
        assert!(
            account_for(internal_key).is_ok(),
            "internal credential_vault account_for must accept {internal_key}"
        );
    }

    for blocked in [
        LEGACY_TOKEN_VAULT_KEY,
        WRITER_SUB_TOKEN_VAULT_KEY,
        REVIEWER_TOKEN_VAULT_KEY,
        ARCHITECT_TOKEN_VAULT_KEY,
        FULL_LEGACY_TOKEN_VAULT_KEY,
        "applock:passphrase",
        "mcp-remote:srv1",
        "mcp:github",
        "  MCP-SERVER:bearer-token ",
        "  MCP-SERVER:bearer-token:writer-sub ",
        "  MCP-SERVER:bearer-token:reviewer ",
        "  MCP-SERVER:bearer-token:architect ",
        "  MCP-SERVER:bearer-token:full-legacy ",
        "\tAPPLOCK:passphrase",
        "  MCP:github ",
        "mcp-remote",
        "mcp",
        "niko-buddy:mcp-server:bearer-token",
        "niko-buddy:mcp-server:bearer-token:writer-sub",
        "niko-buddy:mcp-server:bearer-token:full-legacy",
        "niko-buddy:applock:passphrase",
        "niko-buddy:mcp-remote:srv1",
        "niko-buddy:mcp:github",
    ] {
        assert!(
            validate_webview_vault_key(blocked).is_err(),
            "validate_webview_vault_key must reject {blocked}"
        );
        assert!(
            api::vault_put_secret(blocked.to_string(), "attacker-secret".to_string())
                .await
                .is_err(),
            "api::vault_put_secret must reject {blocked}"
        );
        assert!(
            api::vault_get_secret(blocked.to_string()).await.is_err(),
            "api::vault_get_secret must reject {blocked}"
        );
        assert!(
            api::vault_has_secret(blocked.to_string()).await.is_err(),
            "api::vault_has_secret must reject {blocked}"
        );
        assert!(
            api::vault_delete_secret(blocked.to_string()).await.is_err(),
            "api::vault_delete_secret must reject {blocked}"
        );
    }
}

#[tokio::test]
async fn sec2_mcp_remote_credential_key_is_blocked_on_webview_but_works_internally() {
    ensure_test_vault_stub();
    let key = niko_buddy_lib::mcp_remote::credential_key("github");
    assert_eq!(key, "mcp:github");
    assert!(validate_webview_vault_key(&key).is_err());
    assert!(api::vault_put_secret(key.clone(), "pat-123".to_string())
        .await
        .is_err());
    assert!(api::vault_get_secret(key.clone()).await.is_err());
    assert!(api::vault_has_secret(key.clone()).await.is_err());
    assert!(api::vault_delete_secret(key).await.is_err());

    let unique_server = format!("srv-{}", uuid::Uuid::new_v4().simple());
    let internal_key = niko_buddy_lib::mcp_remote::credential_key(&unique_server);
    assert!(niko_buddy_lib::credential_vault::account_for(&internal_key).is_ok());
    let secret = "internal-remote-pat-value";
    match vault_put_secret(internal_key.clone(), secret.to_string()) {
        Ok(_) => {
            assert_eq!(
                vault_get_secret(internal_key.clone())
                    .expect("internal get")
                    .as_deref(),
                Some(secret)
            );
            let _ = vault_delete_secret(internal_key);
        }
        Err(err)
            if cfg!(target_os = "linux")
                && !niko_buddy_lib::credential_vault::vault_available() =>
        {
            assert!(
                !err.contains("Access denied") && !err.contains("reserved"),
                "unexpected access guard rejection on headless Linux: {err}"
            );
        }
        Err(err) => panic!("internal mcp_remote credential put must succeed: {err:?}"),
    }
}

#[test]
fn p07_token_status_and_antigravity_config_writer_preserve_zero_plaintext_boundary() {
    assert!(!build_token_status(None).configured);
    assert!(!build_token_status(Some("   ")).configured);

    let tokens = ProfileTokens {
        writer_sub: "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef".to_string(),
        reviewer: "fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210".to_string(),
        architect: "11223344556677889900aabbccddeeff11223344556677889900aabbccddeeff".to_string(),
        full_legacy: "aabbccddeeff00112233445566778899aabbccddeeff00112233445566778899".to_string(),
    };
    let status = build_token_status(Some(&tokens.writer_sub));
    assert!(status.configured);
    assert_eq!(status.prefix, "0123");
    assert_eq!(status.masked_preview, "0123••••••••");
    assert_eq!(status.fingerprint.len(), 8);
    assert_eq!(status.length, 64);
    assert!(status.profiles.is_none());

    let profile_status = build_profile_tokens_status(&tokens);
    assert!(profile_status.configured);
    assert_eq!(profile_status.prefix, "0123");
    assert_eq!(profile_status.masked_preview, "0123••••••••");
    assert_eq!(profile_status.fingerprint.len(), 8);
    assert_eq!(profile_status.length, 64);
    let profiles_map = profile_status
        .profiles
        .as_ref()
        .expect("profiles map present on 4-token status");
    assert_eq!(profiles_map.len(), 4);
    for (profile, expected_prefix) in [
        ("writer-sub", "0123"),
        ("reviewer", "fedc"),
        ("architect", "1122"),
        ("full-legacy", "aabb"),
    ] {
        let entry = profiles_map
            .get(profile)
            .unwrap_or_else(|| panic!("missing profile key {profile}"));
        assert!(entry.configured);
        assert_eq!(entry.prefix, expected_prefix);
        assert_eq!(entry.length, 64);
        assert!(
            entry.profiles.is_none(),
            "nested profile entry must not recurse"
        );
    }

    let serialized_status = serde_json::to_string(&profile_status).expect("serialize status");
    let status_json: Value = serde_json::from_str(&serialized_status).expect("parse status json");
    assert!(status_json["configured"].is_boolean());
    assert!(status_json["maskedPreview"].is_string());
    assert!(status_json["profiles"]["writer-sub"]["profiles"].is_null());
    for (_, raw) in tokens.entries() {
        assert!(
            !serialized_status.contains(raw),
            "McpTokenStatus serialization leaked plaintext token"
        );
    }

    let guard = TempDirGuard::new("cfg");
    let config_path = guard
        .0
        .join(".gemini")
        .join("config")
        .join("mcp_config.json");
    fs::create_dir_all(config_path.parent().unwrap()).expect("create parent");
    fs::write(
        &config_path,
        r#"{
  "preservedTop": true,
  "mcpServers": {
    "existing-server": {
      "command": "npx",
      "args": ["demo"]
    }
  }
}"#,
    )
    .expect("seed existing config");

    let writer_res = write_antigravity_mcp_config_to_path(
        &guard.0,
        &config_path,
        45871,
        ToolProfile::WriterSub,
        &tokens,
    )
    .expect("write writer-sub config");
    assert_eq!(writer_res.server_name, "niko-buddy");
    assert_eq!(
        writer_res.endpoint,
        "http://127.0.0.1:45871/mcp?profile=writer-sub"
    );
    assert_eq!(writer_res.profile, "writer-sub");
    let serialized_res = serde_json::to_string(&writer_res).expect("serialize write result");
    for (_, raw) in tokens.entries() {
        assert!(
            !serialized_res.contains(raw),
            "AntigravityMcpConfigWriteResult leaked plaintext token"
        );
    }

    let disk_doc: Value =
        serde_json::from_str(&fs::read_to_string(&config_path).expect("read config")).unwrap();
    assert_eq!(disk_doc["preservedTop"], json!(true));
    assert_eq!(disk_doc["mcpServers"]["existing-server"]["command"], "npx");
    assert_eq!(
        disk_doc["mcpServers"]["niko-buddy"]["serverUrl"],
        "http://127.0.0.1:45871/mcp?profile=writer-sub"
    );
    assert_eq!(
        disk_doc["mcpServers"]["niko-buddy"]["headers"]["Authorization"],
        format!("Bearer {}", tokens.writer_sub)
    );

    // FullLegacy explicitly includes ?profile=full-legacy and carries the full-legacy token.
    let legacy_res = write_antigravity_mcp_config_to_path(
        &guard.0,
        &config_path,
        45871,
        ToolProfile::FullLegacy,
        &tokens,
    )
    .expect("write full-legacy config");
    assert_eq!(
        legacy_res.endpoint,
        "http://127.0.0.1:45871/mcp?profile=full-legacy"
    );
    assert_eq!(legacy_res.profile, "full-legacy");
    let legacy_doc: Value =
        serde_json::from_str(&fs::read_to_string(&config_path).expect("read legacy config"))
            .unwrap();
    assert_eq!(
        legacy_doc["mcpServers"]["niko-buddy"]["headers"]["Authorization"],
        format!("Bearer {}", tokens.full_legacy)
    );

    // Syncing single-profile FullLegacy entry updates `niko-buddy` with rotated full-legacy token.
    let single_rotated = sample_profile_tokens("single-rot");
    assert!(
        sync_existing_mcp_config_token(&guard.0, &config_path, 45871, &single_rotated)
            .expect("sync single-profile full-legacy token")
    );
    let single_synced_doc: Value =
        serde_json::from_str(&fs::read_to_string(&config_path).expect("read single synced"))
            .unwrap();
    assert_eq!(
        single_synced_doc["mcpServers"]["niko-buddy"]["headers"]["Authorization"],
        format!("Bearer {}", single_rotated.full_legacy)
    );

    // Dual-profile write replaces single `niko-buddy` with distinct `writer-sub` & `reviewer`
    // entries, and rotation sync updates both with their own new per-profile tokens.
    let dual_res =
        write_dual_profile_antigravity_mcp_config_to_path(&guard.0, &config_path, 45871, &tokens)
            .expect("write dual-profile config");
    let serialized_dual = serde_json::to_string(&dual_res).expect("serialize dual write result");
    for (_, raw) in tokens.entries() {
        assert!(!serialized_dual.contains(raw));
    }
    let dual_doc: Value =
        serde_json::from_str(&fs::read_to_string(&config_path).expect("read dual config")).unwrap();
    assert!(dual_doc["mcpServers"]["niko-buddy"].is_null());
    assert_eq!(
        dual_doc["mcpServers"]["niko-buddy-writer"]["headers"]["Authorization"],
        format!("Bearer {}", tokens.writer_sub)
    );
    assert_eq!(
        dual_doc["mcpServers"]["niko-buddy-reviewer"]["headers"]["Authorization"],
        format!("Bearer {}", tokens.reviewer)
    );
    assert_ne!(
        dual_doc["mcpServers"]["niko-buddy-writer"]["headers"]["Authorization"],
        dual_doc["mcpServers"]["niko-buddy-reviewer"]["headers"]["Authorization"]
    );

    let rotated = sample_profile_tokens("rotated");
    let synced = sync_existing_mcp_config_token(&guard.0, &config_path, 45871, &rotated)
        .expect("sync rotated tokens");
    assert!(synced, "managed entries must be synced in place");
    let synced_doc: Value =
        serde_json::from_str(&fs::read_to_string(&config_path).expect("read synced config"))
            .unwrap();
    assert_eq!(synced_doc["preservedTop"], json!(true));
    assert_eq!(
        synced_doc["mcpServers"]["existing-server"]["command"],
        "npx"
    );
    assert!(synced_doc["mcpServers"]["niko-buddy"].is_null());
    assert_eq!(
        synced_doc["mcpServers"]["niko-buddy-writer"]["headers"]["Authorization"],
        format!("Bearer {}", rotated.writer_sub)
    );
    assert_eq!(
        synced_doc["mcpServers"]["niko-buddy-reviewer"]["headers"]["Authorization"],
        format!("Bearer {}", rotated.reviewer)
    );

    // Malformed existing JSON must fail closed without overwriting.
    fs::write(&config_path, "{ not-valid-json").expect("write malformed");
    let malformed_err = write_antigravity_mcp_config_to_path(
        &guard.0,
        &config_path,
        45871,
        ToolProfile::Reviewer,
        &tokens,
    )
    .expect_err("malformed JSON must be rejected");
    for (_, raw) in tokens.entries() {
        assert!(!malformed_err.contains(raw));
    }
    assert_eq!(
        fs::read_to_string(&config_path).unwrap(),
        "{ not-valid-json"
    );

    // Optional symlink target check (skip gracefully if OS denies unprivileged symlink creation on Windows).
    let link_path = guard.0.join(".gemini").join("config").join("link_mcp.json");
    let real_target = guard.0.join("real.json");
    fs::write(&real_target, "{}").unwrap();
    let created_symlink = {
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(&real_target, &link_path).is_ok()
        }
        #[cfg(windows)]
        {
            std::os::windows::fs::symlink_file(&real_target, &link_path).is_ok()
        }
    };
    if created_symlink {
        let symlink_err = write_antigravity_mcp_config_to_path(
            &guard.0,
            &link_path,
            45871,
            ToolProfile::WriterSub,
            &tokens,
        )
        .expect_err("symlink target must be rejected");
        assert!(
            symlink_err.to_ascii_lowercase().contains("symlink"),
            "unexpected symlink error: {symlink_err}"
        );
    }
}

#[tokio::test]
async fn sec1_http_post_mcp_enforces_session_fail_closed_across_all_non_init_methods() {
    ensure_test_vault_stub();
    let tokens = sample_profile_tokens("sec1");
    let token = tokens.writer_sub.as_str();
    let server = start_headless_for_test(tokens.clone(), SessionScope::Read)
        .await
        .expect("start headless mcp test server");
    let url = format!("http://127.0.0.1:{}/mcp", server.port);
    let client = reqwest::Client::new();

    for payload in [
        r#"{"jsonrpc":"2.0","id":1,"method":"ping"}"#,
        r#"{"jsonrpc":"2.0","method":"notifications/initialized"}"#,
        r#"{"jsonrpc":"2.0","id":2,"method":"tools/list"}"#,
        r#"{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"app.status","arguments":{}}}"#,
    ] {
        let missing = client
            .post(&url)
            .bearer_auth(token)
            .body(payload)
            .send()
            .await
            .expect("send missing sid");
        assert_eq!(
            missing.status(),
            401,
            "missing session must 401 for {payload}"
        );

        let blank = client
            .post(&url)
            .bearer_auth(token)
            .header("mcp-session-id", "   ")
            .body(payload)
            .send()
            .await
            .expect("send blank sid");
        assert_eq!(blank.status(), 401, "blank session must 401 for {payload}");

        let unknown = client
            .post(&url)
            .bearer_auth(token)
            .header("mcp-session-id", "non-existent-session-id")
            .body(payload)
            .send()
            .await
            .expect("send unknown sid");
        assert_eq!(
            unknown.status(),
            404,
            "unknown session must 404 for {payload}"
        );
    }
    assert!(
        server.sessions().is_empty(),
        "unknown sessions must never be implicitly created"
    );

    // Valid initialize grants session id; subsequent notification & tools/list succeed;
    // after DELETE /mcp, the deleted session id must fail closed with 404.
    let init_resp = client
        .post(&url)
        .bearer_auth(token)
        .body(r#"{"jsonrpc":"2.0","id":10,"method":"initialize","params":{}}"#)
        .send()
        .await
        .expect("initialize");
    assert_eq!(init_resp.status(), 200);
    let sid = init_resp
        .headers()
        .get("mcp-session-id")
        .and_then(|v| v.to_str().ok())
        .expect("Mcp-Session-Id header")
        .to_string();

    let notif = client
        .post(&url)
        .bearer_auth(token)
        .header("mcp-session-id", &sid)
        .body(r#"{"jsonrpc":"2.0","method":"notifications/initialized"}"#)
        .send()
        .await
        .expect("notification");
    assert_eq!(notif.status(), 202);

    let list = client
        .post(&url)
        .bearer_auth(token)
        .header("mcp-session-id", &sid)
        .body(r#"{"jsonrpc":"2.0","id":11,"method":"tools/list"}"#)
        .send()
        .await
        .expect("tools/list");
    assert_eq!(list.status(), 200);

    let del = client
        .delete(&url)
        .bearer_auth(token)
        .header("mcp-session-id", &sid)
        .send()
        .await
        .expect("delete session");
    assert_eq!(del.status(), 204);

    let after_del = client
        .post(&url)
        .bearer_auth(token)
        .header("mcp-session-id", &sid)
        .body(r#"{"jsonrpc":"2.0","id":12,"method":"tools/list"}"#)
        .send()
        .await
        .expect("reused deleted sid");
    assert_eq!(after_del.status(), 404);

    server.stop();
}

#[test]
fn p07_and_sec3_lib_rs_command_registration_invariants_hold() {
    let manifest_dir = Path::new(env!("CARGO_MANIFEST_DIR"));
    let lib_rs =
        fs::read_to_string(manifest_dir.join("src").join("lib.rs")).expect("read src/lib.rs");
    let secret_store_rs = fs::read_to_string(
        manifest_dir
            .join("src")
            .join("commands")
            .join("secret_store.rs"),
    )
    .expect("read src/commands/secret_store.rs");

    assert!(
        !lib_rs.contains("mcp_server::mcp_server_token,"),
        "lib.rs must no longer register plaintext mcp_server_token"
    );
    assert!(
        lib_rs.contains("mcp_server::mcp_server_token_status,"),
        "lib.rs must register mcp_server_token_status"
    );
    assert!(
        lib_rs.contains("mcp_server::mcp_server_copy_token,"),
        "lib.rs must register mcp_server_copy_token"
    );
    assert!(
        lib_rs.contains("mcp_server::mcp_server_write_antigravity_config,"),
        "lib.rs must register mcp_server_write_antigravity_config"
    );
    assert!(
        lib_rs.contains("mcp_server::mcp_server_rotate_token,"),
        "lib.rs must register mcp_server_rotate_token"
    );
    assert!(
        !lib_rs.contains("secret_get"),
        "lib.rs must no longer expose secret_get to WebView IPC"
    );
    assert!(
        !secret_store_rs.contains("secret_get"),
        "secret_store.rs must remove secret_get IPC command while retaining internal read_secret_sync"
    );
    assert!(
        secret_store_rs.contains("pub(crate) fn read_secret_sync"),
        "secret_store.rs must retain internal pub(crate) fn read_secret_sync"
    );
    assert!(
        lib_rs.contains("commands::secret_store::secret_put,"),
        "lib.rs must retain secret_put"
    );
    assert!(
        lib_rs.contains("commands::secret_store::secret_delete,"),
        "lib.rs must retain secret_delete"
    );
    assert!(
        lib_rs.contains("commands::secret_store::secret_available,"),
        "lib.rs must retain secret_available"
    );
}

#[tokio::test]
async fn d1_strict_profile_cap_and_full_legacy_superset_enforced_over_http() {
    ensure_test_vault_stub();
    let tokens = sample_profile_tokens("d1-cap");
    // Use Project scope so full-legacy (48 tools, including draft.record_review) is strictly a superset of default writer-sub (47 tools),
    // since Phase 3 consolidated read-only settings.get into Settings-scoped settings.manage (making all 4 profiles share the exact same 26 Read-only tools under SessionScope::Read).
    let server = start_headless_for_test(tokens.clone(), SessionScope::Project)
        .await
        .expect("start headless mcp test server");
    let base_url = format!("http://127.0.0.1:{}/mcp", server.port);
    let client = reqwest::Client::new();
    let init_body = r#"{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}"#;

    // Strict 1:1 forbidden matrix via both ?profile= query and X-Niko-Profile header.
    let forbidden_cases = [
        (tokens.reviewer.as_str(), "full-legacy"),
        (tokens.reviewer.as_str(), "writer-sub"),
        (tokens.reviewer.as_str(), "architect"),
        (tokens.writer_sub.as_str(), "reviewer"),
        (tokens.writer_sub.as_str(), "architect"),
        (tokens.writer_sub.as_str(), "full-legacy"),
        (tokens.architect.as_str(), "writer-sub"),
        (tokens.architect.as_str(), "reviewer"),
        (tokens.architect.as_str(), "full-legacy"),
    ];
    for (bearer, target_profile) in forbidden_cases {
        let query_resp = client
            .post(format!("{base_url}?profile={target_profile}"))
            .bearer_auth(bearer)
            .body(init_body)
            .send()
            .await
            .expect("forbidden query init");
        assert_eq!(
            query_resp.status(),
            403,
            "query ?profile={target_profile} must return 403"
        );
        let query_json: Value = query_resp.json().await.expect("403 json");
        assert_eq!(query_json["code"], "MCP_PROFILE_ESCALATION_FORBIDDEN");

        let header_resp = client
            .post(&base_url)
            .bearer_auth(bearer)
            .header("x-niko-profile", target_profile)
            .body(init_body)
            .send()
            .await
            .expect("forbidden header init");
        assert_eq!(
            header_resp.status(),
            403,
            "X-Niko-Profile: {target_profile} must return 403"
        );
        let header_json: Value = header_resp.json().await.expect("403 header json");
        assert_eq!(header_json["code"], "MCP_PROFILE_ESCALATION_FORBIDDEN");
    }
    assert!(
        server.sessions().is_empty(),
        "403 escalation rejections must create 0 sessions"
    );

    // Invalid profile string retains existing 400 error behavior.
    let invalid_profile_resp = client
        .post(format!("{base_url}?profile=not-a-valid-profile"))
        .bearer_auth(&tokens.reviewer)
        .body(init_body)
        .send()
        .await
        .expect("invalid profile");
    assert_eq!(invalid_profile_resp.status(), 400);
    assert!(server.sessions().is_empty());

    // FullLegacy omitted profile defaults to WriterSub (least privilege) and permits all 4 explicit profiles.
    let default_init = client
        .post(&base_url)
        .bearer_auth(&tokens.full_legacy)
        .body(init_body)
        .send()
        .await
        .expect("full-legacy default init");
    assert_eq!(default_init.status(), 200);
    let default_sid = default_init
        .headers()
        .get("mcp-session-id")
        .and_then(|v| v.to_str().ok())
        .expect("default sid")
        .to_string();
    let default_tools_resp: Value = client
        .post(&base_url)
        .bearer_auth(&tokens.full_legacy)
        .header("mcp-session-id", &default_sid)
        .body(r#"{"jsonrpc":"2.0","id":2,"method":"tools/list"}"#)
        .send()
        .await
        .expect("default tools/list")
        .json()
        .await
        .expect("default tools json");
    let default_tool_count = default_tools_resp["result"]["tools"]
        .as_array()
        .expect("tools array")
        .len();

    let writer_init = client
        .post(&base_url)
        .bearer_auth(&tokens.writer_sub)
        .body(init_body)
        .send()
        .await
        .expect("writer-sub init");
    assert_eq!(writer_init.status(), 200);
    let writer_sid = writer_init
        .headers()
        .get("mcp-session-id")
        .and_then(|v| v.to_str().ok())
        .expect("writer sid")
        .to_string();
    let writer_tools_resp: Value = client
        .post(&base_url)
        .bearer_auth(&tokens.writer_sub)
        .header("mcp-session-id", &writer_sid)
        .body(r#"{"jsonrpc":"2.0","id":3,"method":"tools/list"}"#)
        .send()
        .await
        .expect("writer tools/list")
        .json()
        .await
        .expect("writer tools json");
    let writer_tool_count = writer_tools_resp["result"]["tools"]
        .as_array()
        .expect("writer tools array")
        .len();
    assert_eq!(
        default_tool_count, writer_tool_count,
        "full-legacy omitted profile must default to WriterSub tool set"
    );

    for explicit in ["writer-sub", "reviewer", "architect", "full-legacy"] {
        let resp = client
            .post(format!("{base_url}?profile={explicit}"))
            .bearer_auth(&tokens.full_legacy)
            .body(init_body)
            .send()
            .await
            .expect("full-legacy explicit profile init");
        assert_eq!(
            resp.status(),
            200,
            "full-legacy token must permit explicit ?profile={explicit}"
        );
        let sid = resp
            .headers()
            .get("mcp-session-id")
            .and_then(|v| v.to_str().ok())
            .expect("explicit sid")
            .to_string();
        // Follow-up request without ?profile= must still work on a full-legacy session.
        let follow_up = client
            .post(&base_url)
            .bearer_auth(&tokens.full_legacy)
            .header("mcp-session-id", &sid)
            .body(r#"{"jsonrpc":"2.0","id":4,"method":"tools/list"}"#)
            .send()
            .await
            .expect("follow-up tools/list");
        assert_eq!(follow_up.status(), 200);
        if explicit == "full-legacy" {
            let full_json: Value = follow_up.json().await.expect("full tools json");
            let full_count = full_json["result"]["tools"]
                .as_array()
                .expect("full tools array")
                .len();
            assert!(
                full_count > default_tool_count,
                "explicit full-legacy ({full_count}) must expose more tools than default writer-sub ({default_tool_count})"
            );
        }
    }

    server.stop();
}

#[tokio::test]
async fn d2_cross_token_session_isolation_is_anti_oracle_404_and_204() {
    ensure_test_vault_stub();
    let tokens = sample_profile_tokens("d2-iso");
    let server = start_headless_for_test(tokens.clone(), SessionScope::Read)
        .await
        .expect("start headless mcp test server");
    let base_url = format!("http://127.0.0.1:{}/mcp", server.port);
    let client = reqwest::Client::new();

    // Owner (writer-sub) creates a session and makes 1 call.
    let init_resp = client
        .post(&base_url)
        .bearer_auth(&tokens.writer_sub)
        .body(r#"{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}"#)
        .send()
        .await
        .expect("writer initialize");
    assert_eq!(init_resp.status(), 200);
    let victim_sid = init_resp
        .headers()
        .get("mcp-session-id")
        .and_then(|v| v.to_str().ok())
        .expect("victim sid")
        .to_string();

    let baseline = client
        .post(&base_url)
        .bearer_auth(&tokens.writer_sub)
        .header("mcp-session-id", &victim_sid)
        .body(r#"{"jsonrpc":"2.0","id":2,"method":"tools/list"}"#)
        .send()
        .await
        .expect("baseline tools/list");
    assert_eq!(baseline.status(), 200);
    let baseline_calls = server
        .sessions()
        .into_iter()
        .find(|s| s.id == victim_sid)
        .expect("victim session exists")
        .calls;

    // Compare attacker's cross-token POST against attacker's unknown-SID POST:
    // status (404) and body MUST be byte-for-byte identical (zero existence oracle).
    let list_body = r#"{"jsonrpc":"2.0","id":3,"method":"tools/list"}"#;
    let unknown_probe = client
        .post(&base_url)
        .bearer_auth(&tokens.reviewer)
        .header("mcp-session-id", "unknown-session-id-does-not-exist")
        .body(list_body)
        .send()
        .await
        .expect("unknown probe");
    assert_eq!(unknown_probe.status(), 404);
    let unknown_body = unknown_probe.bytes().await.expect("unknown probe bytes");

    for other_bearer in [
        tokens.reviewer.as_str(),
        tokens.architect.as_str(),
        tokens.full_legacy.as_str(),
    ] {
        let cross_post = client
            .post(&base_url)
            .bearer_auth(other_bearer)
            .header("mcp-session-id", &victim_sid)
            .body(list_body)
            .send()
            .await
            .expect("cross-token POST");
        assert_eq!(cross_post.status(), 404);
        let cross_body = cross_post.bytes().await.expect("cross-token POST bytes");
        assert_eq!(
            cross_body, unknown_body,
            "cross-token POST 404 payload must be byte-identical to unknown session 404"
        );
    }

    let calls_after_probes = server
        .sessions()
        .into_iter()
        .find(|s| s.id == victim_sid)
        .expect("victim session still exists")
        .calls;
    assert_eq!(
        calls_after_probes, baseline_calls,
        "rejected cross-token POST must not touch or increment victim session"
    );

    // Cross-token DELETE with escalated ?profile= is rejected with 403 before session lookup.
    let escalated_del = client
        .delete(format!("{base_url}?profile=writer-sub"))
        .bearer_auth(&tokens.reviewer)
        .header("mcp-session-id", &victim_sid)
        .send()
        .await
        .expect("escalated DELETE");
    assert_eq!(escalated_del.status(), 403);

    // Cross-token DELETE without escalation returns silent 204 AND preserves victim session.
    for other_bearer in [
        tokens.reviewer.as_str(),
        tokens.architect.as_str(),
        tokens.full_legacy.as_str(),
    ] {
        let cross_del = client
            .delete(&base_url)
            .bearer_auth(other_bearer)
            .header("mcp-session-id", &victim_sid)
            .send()
            .await
            .expect("cross-token DELETE");
        assert_eq!(cross_del.status(), 204);
    }

    // Victim owner can still use the session seamlessly.
    let owner_still_ok = client
        .post(&base_url)
        .bearer_auth(&tokens.writer_sub)
        .header("mcp-session-id", &victim_sid)
        .body(r#"{"jsonrpc":"2.0","id":4,"method":"tools/list"}"#)
        .send()
        .await
        .expect("owner follow-up after cross-token DELETE");
    assert_eq!(owner_still_ok.status(), 200);

    // Owner DELETE actually removes the session.
    let owner_del = client
        .delete(&base_url)
        .bearer_auth(&tokens.writer_sub)
        .header("mcp-session-id", &victim_sid)
        .send()
        .await
        .expect("owner DELETE");
    assert_eq!(owner_del.status(), 204);

    let after_owner_del = client
        .post(&base_url)
        .bearer_auth(&tokens.writer_sub)
        .header("mcp-session-id", &victim_sid)
        .body(r#"{"jsonrpc":"2.0","id":5,"method":"tools/list"}"#)
        .send()
        .await
        .expect("owner reuse after DELETE");
    assert_eq!(after_owner_del.status(), 404);

    server.stop();
}

#[test]
fn d3_profile_tokens_validation_constant_time_auth_and_combined_fingerprint() {
    let tokens = sample_profile_tokens("d3-fp");
    tokens
        .validate()
        .expect("4 distinct non-empty tokens validate");

    // Debug formatting redacts every token.
    let debug_text = format!("{tokens:?}");
    for (_, raw) in tokens.entries() {
        assert!(!debug_text.contains(raw));
    }

    // Constant-time multi-token lookup identifies each profile accurately.
    for (profile, raw) in tokens.entries() {
        let header = format!("Bearer {raw}");
        assert_eq!(
            authenticate_authorization(Some(&header), &tokens),
            Some(profile)
        );
    }
    assert_eq!(authenticate_authorization(None, &tokens), None);
    assert_eq!(
        authenticate_authorization(Some("Bearer wrong-token"), &tokens),
        None
    );

    // Duplicate token defense: fail closed on both validate() and authenticate_authorization().
    let mut dup = tokens.clone();
    dup.full_legacy = dup.writer_sub.clone();
    let dup_err = dup
        .validate()
        .expect_err("duplicate tokens must fail validation");
    assert!(!dup_err.contains(&dup.writer_sub));
    let dup_header = format!("Bearer {}", dup.writer_sub);
    assert_eq!(
        authenticate_authorization(Some(&dup_header), &dup),
        None,
        "duplicate token match must fail closed"
    );

    // Empty token rejected.
    let mut empty = tokens.clone();
    empty.architect = "   ".to_string();
    assert!(empty.validate().is_err());

    // Combined fingerprint is 64-hex SHA-256 and sensitive to any single profile token change.
    let base_fp = tokens.combined_fingerprint();
    assert_eq!(base_fp.len(), 64);
    assert_eq!(base_fp, tokens.combined_fingerprint());

    let mut mutated_writer = tokens.clone();
    mutated_writer.writer_sub.push('x');
    assert_ne!(mutated_writer.combined_fingerprint(), base_fp);

    let mut mutated_reviewer = tokens.clone();
    mutated_reviewer.reviewer.push('x');
    assert_ne!(mutated_reviewer.combined_fingerprint(), base_fp);

    let mut mutated_architect = tokens.clone();
    mutated_architect.architect.push('x');
    assert_ne!(mutated_architect.combined_fingerprint(), base_fp);

    let mut mutated_legacy = tokens.clone();
    mutated_legacy.full_legacy.push('x');
    assert_ne!(mutated_legacy.combined_fingerprint(), base_fp);
}
