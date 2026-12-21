// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use super::*;

#[test]
fn w3c3_choose_proxy_launcher_error_branches_and_unix_cmdline() {
    let err_none = choose_proxy_launcher(None, None).expect_err("no proxy or npx must fail");
    assert!(err_none.contains("not found on PATH"), "got: {err_none}");

    let dir = std::env::temp_dir().join(format!(
        "nb-cursor-w3c3-{}-{}",
        std::process::id(),
        uuid::Uuid::new_v4().simple()
    ));
    std::fs::create_dir_all(&dir).expect("mkdir");
    let fake_bin = dir.join("cursor-api-proxy");
    std::fs::write(&fake_bin, b"stub").expect("write stub");
    let err_mismatch =
        choose_proxy_launcher(Some(fake_bin), None).expect_err("unpinned proxy without npx fails");
    assert!(
        err_mismatch.contains("only runs the reviewed"),
        "got: {err_mismatch}"
    );
    let _ = std::fs::remove_dir_all(&dir);

    let cmdline = unix_proxy_cmdline(
        "/opt/bin/cursor's proxy",
        &["--flag".to_string(), "a'b".to_string()],
        9123,
        Some(std::path::Path::new("/tmp/my workspace")),
    );
    assert!(cmdline.contains("cd '/tmp/my workspace' &&"));
    assert!(cmdline.contains("CURSOR_BRIDGE_PORT=9123"));
    assert!(cmdline.contains("CURSOR_BRIDGE_MODE=ask"));
    assert!(cmdline.contains("cursor'\"'\"'s proxy"));
    assert!(cmdline.contains("'a'\"'\"'b'"));
}

#[tokio::test]
async fn w3c3_http_get_status_url_validation_and_detect_spawn_errors() {
    assert!(http_get_status("https://127.0.0.1:8765", "/health")
        .await
        .expect_err("https rejected")
        .contains("only supports http://"));
    assert!(http_get_status("ftp://127.0.0.1:8765", "/health")
        .await
        .expect_err("ftp rejected")
        .contains("Invalid proxy base URL"));
    assert!(http_get_status("http://127.0.0.1:notaport", "/health")
        .await
        .expect_err("bad port rejected")
        .contains("Invalid port"));

    // Closed port triggers connect error branch inside http_get_status.
    let l = std::net::TcpListener::bind("127.0.0.1:0").expect("bind ephemeral");
    let closed_port = l.local_addr().expect("addr").port();
    drop(l);
    let conn_err = http_get_status(&base_url_for_port(closed_port), "health")
        .await
        .expect_err("closed port connect error");
    assert!(
        conn_err.contains("health check connect failed")
            || conn_err.contains("health check timed out connecting"),
        "got: {conn_err}"
    );

    // do_cursor_cli_detect_from error branches (find Err + nonexistent binary spawn Err).
    let missing =
        do_cursor_cli_detect_from(Err("agent missing".to_string()), Duration::from_secs(1)).await;
    assert!(!missing.installed);
    assert_eq!(missing.error.as_deref(), Some("agent missing"));

    let bad_bin = do_cursor_cli_detect_from(
        Ok(std::path::PathBuf::from(
            "/nonexistent-cursor-w3c3-dir/agent",
        )),
        Duration::from_secs(1),
    )
    .await;
    assert!(!bad_bin.installed);
    assert!(bad_bin
        .error
        .unwrap_or_default()
        .contains("Failed to spawn `agent`"));
}

#[tokio::test]
async fn w3c3_spawn_proxy_process_with_launcher_fails_cleanly_on_missing_binary() {
    let dir = std::env::temp_dir().join(format!(
        "nb-cursor-spawn-w3c3-{}-{}",
        std::process::id(),
        uuid::Uuid::new_v4().simple()
    ));
    std::fs::create_dir_all(&dir).expect("mkdir");
    let auth = CursorAuthEnvValues {
        api_key: Some("test-key".to_string()),
        store: "file".to_string(),
        auth_token: Some("test-tok".to_string()),
    };
    let res = spawn_proxy_process_with_launcher(
        dir.join("missing-cursor-api-proxy"),
        vec!["--yes".to_string()],
        18765,
        dir.clone(),
        auth,
        Some("/usr/bin:/bin".to_string()),
    )
    .await;
    let _ = std::fs::remove_dir_all(&dir);
    #[cfg(windows)]
    {
        let err = res.expect_err("missing binary must fail on windows");
        assert!(
            err.contains("Failed to start cursor-api-proxy"),
            "got: {err}"
        );
    }
    #[cfg(unix)]
    {
        // On Unix, `$SHELL -l -c` spawns the shell itself which then exits non-zero when launcher is missing.
        if let Ok(mut child) = res {
            let status = tokio::time::timeout(Duration::from_secs(3), child.wait())
                .await
                .expect("shell exits")
                .expect("wait ok");
            assert!(!status.success());
        }
    }
}

#[test]
fn w3c3_read_cached_user_auth_dyn_miss_hit_and_none() {
    let cache: std::sync::OnceLock<std::sync::Mutex<AuthCacheEntry>> = std::sync::OnceLock::new();
    let mut hits = 0usize;
    let v1 = read_cached_user_auth_dyn(&cache, &mut || {
        hits += 1;
        None
    });
    assert_eq!(v1, None);
    let v2 = read_cached_user_auth_dyn(&cache, &mut || {
        hits += 1;
        Some("should-not-run".to_string())
    });
    assert_eq!(v2, None);
    assert_eq!(hits, 1);

    if let Some(entry) = cache.get() {
        entry.lock().unwrap().fetched = std::time::Instant::now()
            .checked_sub(AUTH_CACHE_TTL + Duration::from_secs(2))
            .unwrap();
    }
    let v3 = read_cached_user_auth_dyn(&cache, &mut || {
        hits += 1;
        Some("refreshed".to_string())
    });
    assert_eq!(v3.as_deref(), Some("refreshed"));
    assert_eq!(hits, 2);
}

#[test]
fn w3c4_installed_proxy_version_rejects_malformed_package_json() {
    let dir = std::env::temp_dir().join(format!(
        "nb-cursor-pkg-w3c4-{}-{}",
        std::process::id(),
        uuid::Uuid::new_v4().simple()
    ));
    let pkg_dir = dir.join("node_modules").join("cursor-api-proxy");
    std::fs::create_dir_all(&pkg_dir).expect("mkdir pkg");
    let fake_bin = dir.join("cursor-api-proxy");
    std::fs::write(&fake_bin, b"stub").expect("write bin");
    let pkg_json = pkg_dir.join("package.json");

    for bad_payload in [
        r#"{"other": 1}"#,
        r#"{"name": 123, "version": "1.7.0"}"#,
        r#"{"name": "wrong-pkg", "version": "1.7.0"}"#,
        r#"{"name": "cursor-api-proxy"}"#,
        r#"{"name": "cursor-api-proxy", "version": 42}"#,
    ] {
        std::fs::write(&pkg_json, bad_payload).expect("write pkg.json");
        assert_eq!(
            installed_proxy_version(&fake_bin),
            None,
            "payload={bad_payload}"
        );
    }

    std::fs::write(
        &pkg_json,
        r#"{"name": "cursor-api-proxy", "version": "1.7.0"}"#,
    )
    .expect("write valid pkg.json");
    assert_eq!(installed_proxy_version(&fake_bin).as_deref(), Some("1.7.0"));

    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn w3c4_read_cached_user_auth_dyn_handles_poisoned_mutex() {
    let cache: std::sync::OnceLock<std::sync::Mutex<AuthCacheEntry>> = std::sync::OnceLock::new();
    let _ = cache.set(std::sync::Mutex::new(AuthCacheEntry {
        value: Some("stale".to_string()),
        fetched: std::time::Instant::now(),
    }));
    let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        let _guard = cache.get().expect("entry").lock().expect("lock");
        panic!("poison local cache mutex");
    }));

    let mut calls = 0usize;
    let res = read_cached_user_auth_dyn(&cache, &mut || {
        calls += 1;
        Some("fallback".to_string())
    });
    assert_eq!(res.as_deref(), Some("fallback"));
    assert_eq!(calls, 1);
}
