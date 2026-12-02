//! P0-7 / SEC-1 / SEC-2 / SEC-3 integration verification.
//!
//! Run serially inside `QMAI/src-tauri`:
//!   cargo test --test p0_7_sec_mcp_vault -- --nocapture

use std::fs;
use std::path::{Path, PathBuf};

use niko_buddy_lib::credential_vault::{
    api, validate_webview_vault_key, vault_delete_secret, vault_get_secret, vault_put_secret,
    WEBVIEW_RESERVED_PREFIXES,
};
use niko_buddy_lib::mcp_server::{
    build_token_status, session::SessionScope, start_headless_for_test,
    write_antigravity_mcp_config_to_path, ToolProfile,
};
use serde_json::{json, Value};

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

    for blocked in [
        "mcp-server:bearer-token",
        "applock:passphrase",
        "mcp-remote:srv1",
        "mcp:github",
        "  MCP-SERVER:bearer-token ",
        "\tAPPLOCK:passphrase",
        "  MCP:github ",
        "mcp-remote",
        "mcp",
        "niko-buddy:mcp-server:bearer-token",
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

    let secret_token = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
    let status = build_token_status(Some(secret_token));
    assert!(status.configured);
    assert_eq!(status.prefix, "0123");
    assert_eq!(status.masked_preview, "0123••••••••");
    assert_eq!(status.fingerprint.len(), 8);
    assert_eq!(status.length, 64);

    let serialized_status = serde_json::to_string(&status).expect("serialize status");
    assert!(
        !serialized_status.contains(secret_token),
        "McpTokenStatus serialization leaked plaintext token"
    );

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
        secret_token,
    )
    .expect("write writer-sub config");
    assert_eq!(writer_res.server_name, "niko-buddy");
    assert_eq!(
        writer_res.endpoint,
        "http://127.0.0.1:45871/mcp?profile=writer-sub"
    );
    assert_eq!(writer_res.profile, "writer-sub");
    let serialized_res = serde_json::to_string(&writer_res).expect("serialize write result");
    assert!(
        !serialized_res.contains(secret_token),
        "AntigravityMcpConfigWriteResult leaked plaintext token"
    );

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
        format!("Bearer {secret_token}")
    );

    // FullLegacy explicitly includes ?profile=full-legacy query parameter.
    let legacy_res = write_antigravity_mcp_config_to_path(
        &guard.0,
        &config_path,
        45871,
        ToolProfile::FullLegacy,
        secret_token,
    )
    .expect("write full-legacy config");
    assert_eq!(
        legacy_res.endpoint,
        "http://127.0.0.1:45871/mcp?profile=full-legacy"
    );
    assert_eq!(legacy_res.profile, "full-legacy");

    // Malformed existing JSON must fail closed without overwriting.
    fs::write(&config_path, "{ not-valid-json").expect("write malformed");
    let malformed_err = write_antigravity_mcp_config_to_path(
        &guard.0,
        &config_path,
        45871,
        ToolProfile::Reviewer,
        secret_token,
    )
    .expect_err("malformed JSON must be rejected");
    assert!(!malformed_err.contains(secret_token));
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
            secret_token,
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
    let token = "test-loopback-bearer-0123456789abcdef0123456789abcdef";
    let server = start_headless_for_test(token.to_string(), SessionScope::Read)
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
