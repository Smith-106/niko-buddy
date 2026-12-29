use super::*;
use std::io::{Read as _, Write as _};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use tauri::Manager;
use tokio::net::TcpListener;

pub(super) async fn cursor_proxy_ensure_with<F, Fut>(
    state: &CursorProxyState,
    force_restart: Option<bool>,
    spawn_fn: F,
    start_timeout: Duration,
    poll_interval: Duration,
) -> Result<ProxyStatus, String>
where
    F: FnOnce(u16) -> Fut + Send,
    Fut: std::future::Future<Output = Result<Child, String>> + Send + 'static,
{
    let mut spawn_opt = Some(spawn_fn);
    let mut boxed = |port: u16| -> SpawnProxyFuture {
        let f = spawn_opt.take().expect("spawn_fn called at most once");
        Box::pin(f(port))
    };
    cursor_proxy_ensure_with_dyn(
        state,
        force_restart,
        &mut boxed,
        start_timeout,
        poll_interval,
    )
    .await
}

// 两个端口分配测试共享 8765 端口，串行化避免 TOCTOU 竞态（68 号 P0-3）
pub(super) static TEST_PORT_LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

struct TempDirGuard {
    path: PathBuf,
}

impl TempDirGuard {
    fn new(tag: &str) -> Self {
        let path = std::env::temp_dir().join(format!(
            "nb-cursor-{tag}-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(&path).expect("create temp dir");
        Self { path }
    }
}

impl Drop for TempDirGuard {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.path);
    }
}

fn write_fake_script(dir: &Path, stem: &str, win_body: &str, unix_body: &str) -> PathBuf {
    #[cfg(windows)]
    {
        let _ = unix_body;
        let path = dir.join(format!("{stem}.cmd"));
        std::fs::write(&path, win_body).expect("write fake .cmd script");
        path
    }
    #[cfg(not(windows))]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = win_body;
        let path = dir.join(format!("{stem}.sh"));
        std::fs::write(&path, unix_body).expect("write fake .sh script");
        let mut perms = std::fs::metadata(&path).expect("stat script").permissions();
        perms.set_mode(0o755);
        std::fs::set_permissions(&path, perms).expect("chmod script");
        path
    }
}

fn spawn_short_lived_child() -> Child {
    #[cfg(windows)]
    let mut cmd = {
        let mut c = Command::new("cmd");
        c.args(["/C", "ping -n 6 127.0.0.1 >NUL"]);
        suppress_windows_console(&mut c);
        c
    };
    #[cfg(not(windows))]
    let mut cmd = {
        let mut c = Command::new("sleep");
        c.arg("5");
        c
    };
    cmd.stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .kill_on_drop(true);
    process_tree::configure_isolated_process_group(cmd.as_std_mut());
    cmd.spawn().expect("spawn short-lived child")
}

fn spawn_blocking_health_server(
    listener: std::net::TcpListener,
) -> (Arc<AtomicBool>, std::thread::JoinHandle<()>) {
    let stop = Arc::new(AtomicBool::new(false));
    let stop_flag = Arc::clone(&stop);
    let handle = std::thread::spawn(move || {
        for stream in listener.incoming() {
            if stop_flag.load(Ordering::SeqCst) {
                break;
            }
            if let Ok(mut sock) = stream {
                let mut buf = [0u8; 256];
                let _ = sock.read(&mut buf);
                let _ = sock.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 0\r\n\r\n");
            }
        }
    });
    (stop, handle)
}

fn stop_blocking_health_server(port: u16, stop: &AtomicBool, handle: std::thread::JoinHandle<()>) {
    stop.store(true, Ordering::SeqCst);
    let _ = std::net::TcpStream::connect(("127.0.0.1", port));
    let _ = handle.join();
}

// ── Existing unit tests (migrated from inline mod tests) ───────────────

#[test]
fn normalize_strips_v1_suffix() {
    assert_eq!(
        normalize_proxy_base(Some("http://127.0.0.1:8765/v1".into())),
        "http://127.0.0.1:8765"
    );
    assert_eq!(
        normalize_proxy_base(Some("http://127.0.0.1:8765/".into())),
        "http://127.0.0.1:8765"
    );
    assert_eq!(normalize_proxy_base(None), DEFAULT_PROXY_BASE);
}

#[test]
fn parse_localhost_url() {
    let (host, port, path) = parse_http_url("http://127.0.0.1:8765").unwrap();
    assert_eq!(host, "127.0.0.1");
    assert_eq!(port, 8765);
    assert_eq!(path, "/");
}

#[test]
fn allocate_prefers_8765_when_free() {
    let _guard = TEST_PORT_LOCK.blocking_lock();
    let mut allocated = allocate_proxy_port().unwrap();
    if allocated == PREFERRED_PROXY_PORT {
        return;
    }
    // On Linux, a concurrent test thread mid-fork() can briefly hold a duplicated
    // O_CLOEXEC fd before execve() completes; retry briefly only if 8765 is free.
    for _ in 0..5 {
        std::thread::sleep(std::time::Duration::from_millis(20));
        if !port_available(PREFERRED_PROXY_PORT) {
            return;
        }
        allocated = allocate_proxy_port().unwrap();
        if allocated == PREFERRED_PROXY_PORT {
            return;
        }
    }
    assert_eq!(allocated, PREFERRED_PROXY_PORT);
}

#[test]
fn allocate_returns_nonzero_when_preferred_taken() {
    let _guard = TEST_PORT_LOCK.blocking_lock();
    let _hold = std::net::TcpListener::bind(("127.0.0.1", PREFERRED_PROXY_PORT));
    if _hold.is_err() {
        let port = allocate_proxy_port().unwrap();
        assert!(port > 0);
        return;
    }
    let port = allocate_proxy_port().unwrap();
    assert_ne!(port, PREFERRED_PROXY_PORT);
    assert!(port > 0);
}

#[test]
fn auth_cache_serves_cached_value_within_ttl() {
    let cache = std::sync::OnceLock::new();
    let calls = std::cell::Cell::new(0);
    let first = read_cached_user_auth(&cache, || {
        calls.set(calls.get() + 1);
        Some("cached-key".to_string())
    });
    let second = read_cached_user_auth(&cache, || {
        calls.set(calls.get() + 1);
        Some("rotated-key".to_string())
    });
    assert_eq!(first.as_deref(), Some("cached-key"));
    assert_eq!(second.as_deref(), Some("cached-key"));
    assert_eq!(calls.get(), 1);
}

#[test]
fn reads_export_lines_from_rc() {
    let dir = TempDirGuard::new("rc-basic");
    let rc = dir.path.join(".zshrc");
    std::fs::write(
        &rc,
        "# comment\nexport CURSOR_API_KEY=crsr_test_key\nexport AGENT_CLI_CREDENTIAL_STORE=file\n",
    )
    .unwrap();
    assert_eq!(
        read_export_from_rc(&rc, "CURSOR_API_KEY").as_deref(),
        Some("crsr_test_key")
    );
    assert_eq!(
        read_export_from_rc(&rc, "AGENT_CLI_CREDENTIAL_STORE").as_deref(),
        Some("file")
    );
}

#[test]
fn npx_fallback_pins_exact_proxy_version() {
    let args = cursor_proxy_npx_args();
    assert_eq!(args.first().map(String::as_str), Some("--yes"));
    let spec = args.last().unwrap();
    let (name, version) = spec.rsplit_once('@').expect("versioned npx spec");
    assert_eq!(name, "cursor-api-proxy");
    let parts: Vec<&str> = version.split('.').collect();
    assert_eq!(parts.len(), 3, "exact x.y.z, got {version}");
    assert!(parts
        .iter()
        .all(|p| !p.is_empty() && p.chars().all(|c| c.is_ascii_digit())));
}

#[test]
fn managed_proxy_env_forces_chat_only() {
    let mut cmd = Command::new("cursor-api-proxy");
    apply_cursor_proxy_chat_only_env(&mut cmd);
    let envs: std::collections::HashMap<String, String> = cmd
        .as_std()
        .get_envs()
        .filter_map(|(k, v)| {
            Some((
                k.to_string_lossy().into_owned(),
                v?.to_string_lossy().into_owned(),
            ))
        })
        .collect();
    for (key, expected) in [
        ("CURSOR_BRIDGE_CHAT_ONLY_WORKSPACE", "true"),
        ("CURSOR_BRIDGE_MODE", "ask"),
        ("CURSOR_BRIDGE_FORCE", "false"),
        ("CURSOR_BRIDGE_APPROVE_MCPS", "false"),
        ("CURSOR_BRIDGE_DSH_AUTO_MODE", "false"),
    ] {
        assert_eq!(envs.get(key).map(String::as_str), Some(expected), "{key}");
    }
}

#[test]
fn unix_proxy_cmdline_reasserts_env_after_profile() {
    let ws = Path::new("/home/u/it's cache/cli-workspace");
    let line = unix_proxy_cmdline("/usr/bin/npx", &cursor_proxy_npx_args(), 8765, Some(ws));
    assert!(
        line.starts_with("cd '/home/u/it'\"'\"'s cache/cli-workspace' && exec env "),
        "{line}"
    );
    let env_at = line.find("exec env ").unwrap();
    let launcher_at = line.find("'/usr/bin/npx'").unwrap();
    let mut expected = vec![
        "CURSOR_BRIDGE_HOST=127.0.0.1".to_string(),
        "CURSOR_BRIDGE_PORT=8765".to_string(),
    ];
    expected.extend(
        CURSOR_PROXY_CHAT_ONLY_ENV
            .iter()
            .map(|(k, v)| format!("{k}={v}")),
    );
    for pair in expected {
        let at = line
            .find(&shell_quote(&pair))
            .unwrap_or_else(|| panic!("{pair} missing"));
        assert!(
            env_at < at && at < launcher_at,
            "{pair} must sit between env and launcher"
        );
    }
    assert!(
        line.ends_with("'/usr/bin/npx' '--yes' 'cursor-api-proxy@1.7.0'"),
        "{line}"
    );
    assert!(!unix_proxy_cmdline("p", &[], 1, None).starts_with("cd "));
}

fn proxy_fixture(layout: &str, version: &str) -> (TempDirGuard, PathBuf) {
    let root = TempDirGuard::new(&format!("pin-{layout}"));
    let (shim, pkg) = match layout {
        "win" => (
            root.path.join("cursor-api-proxy.cmd"),
            root.path.join("node_modules/cursor-api-proxy"),
        ),
        _ => (
            root.path.join("bin/cursor-api-proxy"),
            root.path.join("lib/node_modules/cursor-api-proxy"),
        ),
    };
    std::fs::create_dir_all(&pkg).unwrap();
    std::fs::create_dir_all(shim.parent().unwrap()).unwrap();
    std::fs::write(&shim, b"shim").unwrap();
    std::fs::write(
        pkg.join("package.json"),
        format!(r#"{{"name":"cursor-api-proxy","version":"{version}"}}"#),
    )
    .unwrap();
    (root, shim)
}

#[test]
fn path_proxy_is_used_only_at_the_pinned_version() {
    let pinned = pinned_proxy_version();
    assert_eq!(pinned, "1.7.0");
    let npx = Some(PathBuf::from("/usr/bin/npx"));
    for layout in ["win", "unix"] {
        let (_root, shim) = proxy_fixture(layout, pinned);
        assert_eq!(installed_proxy_version(&shim).as_deref(), Some(pinned));
        let (bin, args) = choose_proxy_launcher(Some(shim.clone()), npx.clone()).unwrap();
        assert_eq!((bin, args), (shim, vec![]));

        let (_root2, shim2) = proxy_fixture(layout, "9.9.9");
        let (bin, args) = choose_proxy_launcher(Some(shim2.clone()), npx.clone()).unwrap();
        assert_eq!((bin, args), (npx.clone().unwrap(), cursor_proxy_npx_args()));
        let err = choose_proxy_launcher(Some(shim2), None).unwrap_err();
        assert!(
            err.contains("9.9.9") && err.contains(CURSOR_PROXY_NPX_SPEC),
            "{err}"
        );
    }
    let bare = std::env::temp_dir().join("niko-proxy-pin-bare-cursor-api-proxy");
    assert_eq!(installed_proxy_version(&bare), None);
    let (bin, _) = choose_proxy_launcher(Some(bare.clone()), npx.clone()).unwrap();
    assert_eq!(bin, npx.clone().unwrap());
    assert!(choose_proxy_launcher(Some(bare), None)
        .unwrap_err()
        .contains("unknown"));
    assert!(choose_proxy_launcher(None, None)
        .unwrap_err()
        .contains("not found on PATH"));
}

#[test]
fn cursor_proxy_stop_sync_is_non_blocking_on_empty_state() {
    let state = CursorProxyState::default();
    state.stop_sync();
}

#[test]
fn dtos_serialize_and_url_helpers_cover_error_and_default_branches() {
    let det = DetectResult {
        installed: false,
        version: None,
        path: Some("/usr/bin/agent".into()),
        model: None,
        error: Some("missing".into()),
    };
    let det_json = serde_json::to_value(&det).expect("serialize DetectResult");
    assert_eq!(det_json["installed"], false);
    assert_eq!(det_json["error"], "missing");

    let status = ProxyStatus {
        healthy: true,
        base_url: base_url_for_port(9876),
        managed: true,
        error: None,
    };
    assert_eq!(status.base_url, "http://127.0.0.1:9876");
    let st_json = serde_json::to_value(&status).expect("serialize ProxyStatus");
    assert_eq!(st_json["healthy"], true);
    assert_eq!(st_json["managed"], true);

    assert_eq!(
        normalize_proxy_base(Some("  http://127.0.0.1:8765/V1///  ".into())),
        "http://127.0.0.1:8765"
    );
    assert_eq!(
        normalize_proxy_base(Some("http://127.0.0.1:8765/api".into())),
        "http://127.0.0.1:8765/api"
    );

    let (h1, p1, path1) = parse_http_url("http://127.0.0.1").expect("default port 80");
    assert_eq!((h1.as_str(), p1, path1.as_str()), ("127.0.0.1", 80, "/"));
    let (h2, p2, path2) =
        parse_http_url("  http://localhost:9000/v1/health  ").expect("custom path");
    assert_eq!(
        (h2.as_str(), p2, path2.as_str()),
        ("localhost", 9000, "/v1/health")
    );
    assert!(parse_http_url("https://127.0.0.1:8765")
        .expect_err("https rejected")
        .contains("http://"));
    assert!(parse_http_url("ftp://127.0.0.1:8765")
        .expect_err("non-http rejected")
        .contains("Invalid proxy base URL"));
    assert!(parse_http_url("http://127.0.0.1:notaport")
        .expect_err("bad port rejected")
        .contains("Invalid port"));

    let mut cmd = Command::new("agent");
    suppress_windows_console(&mut cmd);
    apply_cursor_auth_env(&mut cmd);
    let envs: Vec<(String, Option<String>)> = cmd
        .as_std()
        .get_envs()
        .map(|(k, v)| {
            (
                k.to_string_lossy().into_owned(),
                v.map(|val| val.to_string_lossy().into_owned()),
            )
        })
        .collect();
    assert!(envs
        .iter()
        .any(|(k, v)| k == "AGENT_CLI_CREDENTIAL_STORE" && v.is_some()));
    for proxy_key in [
        "HTTP_PROXY",
        "HTTPS_PROXY",
        "ALL_PROXY",
        "http_proxy",
        "https_proxy",
        "all_proxy",
    ] {
        assert!(
            envs.iter().any(|(k, v)| {
                v.is_none()
                    && if cfg!(windows) {
                        k.eq_ignore_ascii_case(proxy_key)
                    } else {
                        k == proxy_key
                    }
            }),
            "expected {proxy_key} removed"
        );
    }
    assert_eq!(shell_quote("plain"), "'plain'");
    assert_eq!(shell_quote("a'b"), "'a'\"'\"'b'");
}

#[test]
fn rc_parser_auth_cache_expiry_and_proxy_version_edge_cases() {
    let tmp = TempDirGuard::new("rc");
    assert_eq!(read_export_from_rc(&tmp.path.join("missing"), "K"), None);

    let rc = tmp.path.join(".profile");
    std::fs::write(
        &rc,
        "\n# comment\nPLAIN_KEY='single_val'\nexport DOUBLE_KEY=\"double_val\"\nexport EMPTY_KEY=\"\"\n",
    )
    .expect("write rc");
    assert_eq!(
        read_export_from_rc(&rc, "PLAIN_KEY").as_deref(),
        Some("single_val")
    );
    assert_eq!(
        read_export_from_rc(&rc, "DOUBLE_KEY").as_deref(),
        Some("double_val")
    );
    assert_eq!(read_export_from_rc(&rc, "EMPTY_KEY"), None);
    assert_eq!(read_export_from_rc(&rc, "UNKNOWN"), None);

    assert_eq!(
        read_nonempty_env(&["NB_W28_DEFINITELY_UNSET_ENV_VAR_999"]),
        None
    );

    let _ = read_cursor_api_key_uncached();
    let _ = read_credential_store_uncached();
    let _ = read_cursor_api_key_from_user_files();
    let _ = read_agent_credential_store_from_user_files();

    let cache = std::sync::OnceLock::new();
    if let Some(expired) =
        std::time::Instant::now().checked_sub(AUTH_CACHE_TTL + Duration::from_secs(5))
    {
        let _ = cache.set(std::sync::Mutex::new(AuthCacheEntry {
            value: Some("stale".into()),
            fetched: expired,
        }));
        let refreshed = read_cached_user_auth(&cache, || Some("fresh".into()));
        assert_eq!(refreshed.as_deref(), Some("fresh"));
    }

    let pkg = tmp.path.join("pkg");
    let dist = pkg.join("dist");
    std::fs::create_dir_all(&dist).expect("mkdir");
    let cli = dist.join("cli.js");
    std::fs::write(&cli, b"// js").expect("write cli");

    std::fs::write(pkg.join("package.json"), "{bad json").expect("write bad json");
    assert_eq!(installed_proxy_version(&cli), None);

    std::fs::write(
        pkg.join("package.json"),
        r#"{"name":"other-pkg","version":"1.7.0"}"#,
    )
    .expect("write other pkg");
    assert_eq!(installed_proxy_version(&cli), None);

    std::fs::write(pkg.join("package.json"), r#"{"name":"cursor-api-proxy"}"#)
        .expect("write missing version");
    assert_eq!(installed_proxy_version(&cli), None);

    std::fs::write(
        pkg.join("package.json"),
        r#"{"name":"cursor-api-proxy","version":"1.7.0"}"#,
    )
    .expect("write valid pkg");
    assert_eq!(installed_proxy_version(&cli).as_deref(), Some("1.7.0"));

    let npx = PathBuf::from("/usr/bin/npx");
    let (chosen, args) = choose_proxy_launcher(None, Some(npx.clone())).expect("npx fallback");
    assert_eq!(chosen, npx);
    assert_eq!(args, cursor_proxy_npx_args());
}

#[tokio::test]
async fn loopback_http_health_checks_and_wait_until_healthy() {
    assert!(http_get_status("https://127.0.0.1:1", "/health")
        .await
        .is_err());

    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
    let port = listener.local_addr().expect("addr").port();
    let base = base_url_for_port(port);

    let server = tokio::spawn(async move {
        let responses = [
            Some("HTTP/1.1 200 OK\r\nContent-Length: 0\r\n\r\n"),
            Some("HTTP/1.1 200 OK\r\nContent-Length: 0\r\n\r\n"),
            Some("HTTP/1.1 503 Service Unavailable\r\nContent-Length: 0\r\n\r\n"),
            Some("NOT_A_VALID_STATUS\r\n"),
            None,
            Some("HTTP/1.1 503 Service Unavailable\r\nContent-Length: 0\r\n\r\n"),
            Some("HTTP/1.1 200 OK\r\nContent-Length: 0\r\n\r\n"),
        ];
        for resp in responses {
            let Ok((mut socket, _)) = listener.accept().await else {
                break;
            };
            let mut req_buf = [0u8; 512];
            let _ = socket.read(&mut req_buf).await;
            if let Some(payload) = resp {
                let _ = socket.write_all(payload.as_bytes()).await;
            }
        }
    });

    assert_eq!(http_get_status(&base, "/health").await.expect("200"), 200);
    assert_eq!(
        http_get_status(&base, "health")
            .await
            .expect("no slash 200"),
        200
    );
    assert!(!ping_health(&base).await);
    assert!(http_get_status(&base, "/health")
        .await
        .expect_err("malformed status")
        .contains("unexpected health response"));
    assert!(http_get_status(&base, "/health").await.is_err());
    assert!(
        wait_until_healthy_with_timeout(
            &base,
            Duration::from_millis(PROXY_START_TIMEOUT_MS),
            Duration::from_millis(PROXY_POLL_MS),
        )
        .await
    );
    server.await.expect("server join");
}

#[tokio::test]
async fn stop_managed_child_and_stop_sync_cover_base_url_and_real_child() {
    let state = CursorProxyState::default();
    {
        let mut g = state.managed.lock().await;
        g.base_url = Some("http://127.0.0.1:9999".into());
    }
    stop_managed_child(&state).await;
    assert!(state.managed.lock().await.base_url.is_none());

    {
        let mut g = state.managed.lock().await;
        g.base_url = Some("http://127.0.0.1:9998".into());
        state.stop_sync();
        assert!(g.base_url.is_some());
    }
    state.stop_sync();
    assert!(state.managed.lock().await.base_url.is_none());

    let child1 = spawn_short_lived_child();
    let tree1 = child1.id().and_then(process_tree::attach_pid);
    {
        let mut g = state.managed.lock().await;
        g.child = Some(child1);
        g.tree = tree1;
        g.base_url = Some("http://127.0.0.1:18765".to_string());
    }
    stop_managed_child(&state).await;
    {
        let g = state.managed.lock().await;
        assert!(g.child.is_none());
        assert!(g.tree.is_none());
        assert!(g.base_url.is_none());
    }

    let child2 = spawn_short_lived_child();
    let tree2 = child2.id().and_then(process_tree::attach_pid);
    {
        let mut g = state.managed.lock().await;
        g.child = Some(child2);
        g.tree = tree2;
        g.base_url = Some("http://127.0.0.1:18766".to_string());
    }
    state.stop_sync();
    {
        let g = state.managed.lock().await;
        assert!(g.child.is_none());
        assert!(g.tree.is_none());
        assert!(g.base_url.is_none());
    }

    match find_proxy_launcher().await {
        Ok((bin, _)) => assert!(!bin.as_os_str().is_empty()),
        Err(msg) => assert!(!msg.is_empty()),
    }
    match find_agent_command().await {
        Ok(bin) => assert!(!bin.as_os_str().is_empty()),
        Err(msg) => assert!(!msg.is_empty()),
    }
}

#[test]
fn env_cache_auth_dto_and_root_path_helpers() {
    let host_val = read_nonempty_env(&["NB_W30_ABSENT_VAR_999", "PATH", "SYSTEMROOT"]);
    assert!(host_val.is_some());

    #[cfg(windows)]
    let root = Path::new(r"C:\");
    #[cfg(not(windows))]
    let root = Path::new("/");
    assert!(installed_proxy_version(root).is_none());

    let cache = std::sync::OnceLock::new();
    let calls = AtomicUsize::new(0);
    let first = read_cached_user_auth(&cache, || {
        calls.fetch_add(1, Ordering::SeqCst);
        Some("tok-1".to_string())
    });
    let second = read_cached_user_auth(&cache, || {
        calls.fetch_add(1, Ordering::SeqCst);
        Some("tok-2".to_string())
    });
    assert_eq!(first.as_deref(), Some("tok-1"));
    assert_eq!(second.as_deref(), Some("tok-1"));
    assert_eq!(calls.load(Ordering::SeqCst), 1);

    {
        let mut g = cache.get().unwrap().lock().unwrap();
        g.fetched = std::time::Instant::now()
            .checked_sub(AUTH_CACHE_TTL + Duration::from_secs(5))
            .unwrap_or(g.fetched);
    }
    let refreshed = read_cached_user_auth(&cache, || {
        calls.fetch_add(1, Ordering::SeqCst);
        None
    });
    if calls.load(Ordering::SeqCst) == 2 {
        assert!(refreshed.is_none());
    }

    let mut cmd = Command::new("dummy");
    apply_cursor_auth_env(&mut cmd);
    let has_store = cmd
        .as_std()
        .get_envs()
        .any(|(k, _)| k == "AGENT_CLI_CREDENTIAL_STORE");
    assert!(has_store);

    let det = DetectResult {
        installed: false,
        version: None,
        path: None,
        model: Some("auto".to_string()),
        error: Some("missing".to_string()),
    };
    let det_json = serde_json::to_value(&det).unwrap();
    assert_eq!(det_json["installed"], false);
    assert_eq!(det_json["model"], "auto");

    let ps = ProxyStatus {
        healthy: true,
        base_url: DEFAULT_PROXY_BASE.to_string(),
        managed: false,
        error: None,
    };
    let ps_json = serde_json::to_value(&ps).unwrap();
    assert_eq!(ps_json["healthy"], true);
    assert_eq!(ps_json["base_url"], DEFAULT_PROXY_BASE);
}

#[tokio::test]
async fn http_get_status_connect_error_bad_code_and_read_timeout() {
    // Port 1 is outside the ephemeral range so parallel tests cannot steal it before connect.
    let conn_err = http_get_status(&base_url_for_port(1), "/health")
        .await
        .unwrap_err();
    assert!(
        conn_err.contains("health check connect failed")
            || conn_err.contains("health check timed out connecting"),
        "unexpected connect err: {conn_err}"
    );

    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let server = tokio::spawn(async move {
        if let Ok((mut s, _)) = listener.accept().await {
            let mut buf = [0u8; 256];
            let _ = s.read(&mut buf).await;
            let _ = s.write_all(b"HTTP/1.1 ABC OK\r\n\r\n").await;
        }
        if let Ok((_hold, _)) = listener.accept().await {
            tokio::time::sleep(Duration::from_millis(2400)).await;
        }
    });

    let base = base_url_for_port(port);
    let bad_code = http_get_status(&base, "/health").await.unwrap_err();
    assert!(bad_code.contains("unexpected health response"));

    let timeout_err = http_get_status(&base, "/health").await.unwrap_err();
    assert!(timeout_err.contains("health check timed out reading"));

    server.await.unwrap();
}

// ── Wave 1R2 new coverage tests ────────────────────────────────────────

#[tokio::test]
async fn do_cursor_cli_detect_from_covers_all_outcomes() {
    let dir = TempDirGuard::new("detect");

    let missing =
        do_cursor_cli_detect_from(Err("agent missing".into()), Duration::from_secs(1)).await;
    assert!(!missing.installed);
    assert_eq!(missing.error.as_deref(), Some("agent missing"));

    let stdout_ok = write_fake_script(
        &dir.path,
        "agent_stdout",
        "@echo off\r\necho 2.3.4\r\nexit /b 0\r\n",
        "#!/bin/sh\necho 2.3.4\nexit 0\n",
    );
    let r1 = do_cursor_cli_detect_from(Ok(stdout_ok), Duration::from_secs(3)).await;
    assert!(r1.installed);
    assert_eq!(r1.version.as_deref(), Some("2.3.4"));
    assert!(r1.error.is_none());

    let stderr_ok = write_fake_script(
        &dir.path,
        "agent_stderr_ok",
        "@echo off\r\necho 2.3.4-err 1>&2\r\nexit /b 0\r\n",
        "#!/bin/sh\necho 2.3.4-err >&2\nexit 0\n",
    );
    let r2 = do_cursor_cli_detect_from(Ok(stderr_ok), Duration::from_secs(3)).await;
    assert!(r2.installed);
    assert_eq!(r2.version.as_deref(), Some("2.3.4-err"));

    let silent_ok = write_fake_script(
        &dir.path,
        "agent_silent_ok",
        "@echo off\r\nexit /b 0\r\n",
        "#!/bin/sh\nexit 0\n",
    );
    let r3 = do_cursor_cli_detect_from(Ok(silent_ok), Duration::from_secs(3)).await;
    assert!(r3.installed);
    assert_eq!(r3.version.as_deref(), Some("agent"));

    let fail_stderr = write_fake_script(
        &dir.path,
        "agent_fail_err",
        "@echo off\r\necho agent-boom 1>&2\r\nexit /b 2\r\n",
        "#!/bin/sh\necho agent-boom >&2\nexit 2\n",
    );
    let r4 = do_cursor_cli_detect_from(Ok(fail_stderr), Duration::from_secs(3)).await;
    assert!(!r4.installed);
    assert!(r4.version.is_none());
    assert_eq!(r4.error.as_deref(), Some("agent-boom"));

    let fail_silent = write_fake_script(
        &dir.path,
        "agent_fail_silent",
        "@echo off\r\nexit /b 3\r\n",
        "#!/bin/sh\nexit 3\n",
    );
    let r5 = do_cursor_cli_detect_from(Ok(fail_silent), Duration::from_secs(3)).await;
    assert!(!r5.installed);
    assert!(r5.version.is_none());
    assert!(
        r5.error
            .as_deref()
            .is_some_and(|e| e.contains("`agent --version` exited with")),
        "{:?}",
        r5.error
    );

    let missing_bin = dir.path.join("no-such-agent-binary.exe");
    let r6 = do_cursor_cli_detect_from(Ok(missing_bin), Duration::from_secs(2)).await;
    assert!(!r6.installed);
    assert!(
        r6.error
            .as_deref()
            .is_some_and(|e| e.contains("Failed to spawn `agent`")),
        "{:?}",
        r6.error
    );

    let slow_script = write_fake_script(
        &dir.path,
        "agent_slow",
        "@echo off\r\nping -n 6 127.0.0.1 >NUL\r\n",
        "#!/bin/sh\nsleep 5\n",
    );
    let r7 = do_cursor_cli_detect_from(Ok(slow_script), Duration::from_millis(200)).await;
    assert!(!r7.installed);
    assert_eq!(
        r7.error.as_deref(),
        Some("`agent --version` timed out after 5s")
    );

    let _ = do_cursor_cli_detect().await.expect("detect returns Ok");
}

#[test]
fn read_user_auth_from_home_and_apply_cursor_auth_env_values_cover_all_branches() {
    assert_eq!(read_cursor_api_key_from_home(None), None);
    assert_eq!(read_credential_store_from_home(None), None);

    let empty = TempDirGuard::new("home-empty");
    assert_eq!(read_cursor_api_key_from_home(Some(&empty.path)), None);
    assert_eq!(read_credential_store_from_home(Some(&empty.path)), None);

    let rc_home = TempDirGuard::new("home-rc");
    std::fs::write(
        rc_home.path.join(".zshrc"),
        "export CURSOR_API_KEY=crsr_from_rc\n",
    )
    .expect("write zshrc");
    std::fs::write(
        rc_home.path.join(".bashrc"),
        "export AGENT_CLI_CREDENTIAL_STORE=keychain\n",
    )
    .expect("write bashrc");
    assert_eq!(
        read_cursor_api_key_from_home(Some(&rc_home.path)).as_deref(),
        Some("crsr_from_rc")
    );
    assert_eq!(
        read_credential_store_from_home(Some(&rc_home.path)).as_deref(),
        Some("keychain")
    );

    let json_home = TempDirGuard::new("home-json");
    let cursor_dir = json_home.path.join(".cursor");
    std::fs::create_dir_all(&cursor_dir).expect("mkdir .cursor");
    std::fs::write(
        cursor_dir.join("auth.json"),
        r#"{"apiKey":"  crsr_from_json  "}"#,
    )
    .expect("write auth.json");
    assert_eq!(
        read_cursor_api_key_from_home(Some(&json_home.path)).as_deref(),
        Some("crsr_from_json")
    );

    std::fs::write(cursor_dir.join("auth.json"), r#"{"apiKey":"   "}"#).expect("blank key");
    assert_eq!(read_cursor_api_key_from_home(Some(&json_home.path)), None);

    std::fs::write(cursor_dir.join("auth.json"), "{not-json").expect("bad json");
    assert_eq!(read_cursor_api_key_from_home(Some(&json_home.path)), None);

    let mut cmd = Command::new("cursor-api-proxy");
    apply_cursor_auth_env_values(
        &mut cmd,
        &CursorAuthEnvValues {
            api_key: Some("k-test".to_string()),
            store: "keychain".to_string(),
            auth_token: Some("tok-test".to_string()),
        },
    );
    let envs: std::collections::HashMap<String, Option<String>> = cmd
        .as_std()
        .get_envs()
        .map(|(k, v)| {
            (
                k.to_string_lossy().into_owned(),
                v.map(|val| val.to_string_lossy().into_owned()),
            )
        })
        .collect();
    assert_eq!(
        envs.get("CURSOR_API_KEY").and_then(|v| v.as_deref()),
        Some("k-test")
    );
    assert_eq!(
        envs.get("AGENT_CLI_CREDENTIAL_STORE")
            .and_then(|v| v.as_deref()),
        Some("keychain")
    );
    assert_eq!(
        envs.get("CURSOR_AUTH_TOKEN").and_then(|v| v.as_deref()),
        Some("tok-test")
    );
}

#[tokio::test]
async fn spawn_proxy_process_with_launcher_handles_valid_and_missing_binary() {
    let dir = TempDirGuard::new("spawn-proxy");
    let script = write_fake_script(
        &dir.path,
        "fake_proxy",
        "@echo off\r\nping -n 6 127.0.0.1 >NUL\r\n",
        "#!/bin/sh\nsleep 5\n",
    );
    let auth = CursorAuthEnvValues {
        api_key: Some("crsr_dummy".to_string()),
        store: "file".to_string(),
        auth_token: Some("tok_dummy".to_string()),
    };
    let mut child = spawn_proxy_process_with_launcher(
        script,
        Vec::new(),
        18769,
        dir.path.clone(),
        auth,
        Some("/usr/bin".to_string()),
    )
    .await
    .expect("spawn fake proxy succeeds");
    let _ = child.start_kill();
    let _ = child.wait().await;

    let missing_bin = dir.path.join("no-such-proxy.exe");
    #[cfg(windows)]
    {
        let err = spawn_proxy_process_with_launcher(
            missing_bin,
            Vec::new(),
            18770,
            dir.path.clone(),
            CursorAuthEnvValues {
                api_key: None,
                store: "file".to_string(),
                auth_token: None,
            },
            None,
        )
        .await
        .expect_err("missing proxy binary fails");
        assert!(err.contains("Failed to start cursor-api-proxy"), "{err}");
    }
    #[cfg(unix)]
    {
        // On Unix the launcher runs inside `$SHELL -l -c`, so a missing binary
        // exits non-zero in the shell, while a missing workspace fails spawn().
        let mut child = spawn_proxy_process_with_launcher(
            missing_bin.clone(),
            Vec::new(),
            18770,
            dir.path.clone(),
            CursorAuthEnvValues {
                api_key: None,
                store: "file".to_string(),
                auth_token: None,
            },
            None,
        )
        .await
        .expect("unix shell wrapper spawns before exec fails");
        let status = child.wait().await.expect("wait missing proxy child");
        assert!(
            !status.success(),
            "expected non-zero exit status, got {status}"
        );

        let err = spawn_proxy_process_with_launcher(
            missing_bin,
            Vec::new(),
            18770,
            dir.path.join("no-such-workspace"),
            CursorAuthEnvValues {
                api_key: None,
                store: "file".to_string(),
                auth_token: None,
            },
            None,
        )
        .await
        .expect_err("missing workspace fails shell spawn");
        assert!(err.contains("Failed to start cursor-api-proxy"), "{err}");
    }
}

#[tokio::test]
async fn cursor_proxy_ensure_with_covers_reuse_exited_restart_spawn_err_and_timeout() {
    let _port_guard = TEST_PORT_LOCK.lock().await;
    let state = CursorProxyState::default();

    // Case 1: healthy running child with force_restart=false reuses existing child.
    let l1 = std::net::TcpListener::bind("127.0.0.1:0").expect("bind l1");
    let p1 = l1.local_addr().expect("addr l1").port();
    let (stop1, h1) = spawn_blocking_health_server(l1);
    {
        let mut g = state.managed.lock().await;
        g.child = Some(spawn_short_lived_child());
        g.base_url = Some(base_url_for_port(p1));
    }
    let reused = cursor_proxy_ensure_with(
        &state,
        Some(false),
        |_| async { Err("should not respawn healthy child".to_string()) },
        Duration::from_millis(200),
        Duration::from_millis(40),
    )
    .await
    .expect("reuse healthy proxy");
    assert!(reused.healthy && reused.managed);
    assert_eq!(reused.base_url, base_url_for_port(p1));
    stop_blocking_health_server(p1, &stop1, h1);

    // Case 2: already-exited child is cleared, then new child starts and becomes healthy.
    let mut exited = {
        #[cfg(windows)]
        let mut c = Command::new("cmd");
        #[cfg(windows)]
        c.args(["/C", "exit /b 0"]);
        #[cfg(not(windows))]
        let mut c = Command::new("sh");
        #[cfg(not(windows))]
        c.args(["-c", "exit 0"]);
        c.stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .spawn()
            .expect("spawn exited")
    };
    let _ = exited.wait().await;
    {
        let mut g = state.managed.lock().await;
        g.child = Some(exited);
        g.base_url = Some("http://127.0.0.1:1".to_string());
    }
    type HealthServerHandle = (u16, Arc<AtomicBool>, std::thread::JoinHandle<()>);
    let server_slot: Arc<std::sync::Mutex<Option<HealthServerHandle>>> =
        Arc::new(std::sync::Mutex::new(None));
    let slot_for_spawn = Arc::clone(&server_slot);
    let started = cursor_proxy_ensure_with(
        &state,
        Some(false),
        move |port| async move {
            let l = std::net::TcpListener::bind(("127.0.0.1", port))
                .map_err(|e| format!("bind test server: {e}"))?;
            let (s, h) = spawn_blocking_health_server(l);
            *slot_for_spawn.lock().unwrap() = Some((port, s, h));
            Ok(spawn_short_lived_child())
        },
        Duration::from_secs(2),
        Duration::from_millis(40),
    )
    .await
    .expect("start after exited child");
    assert!(started.healthy && started.managed);
    stop_managed_child(&state).await;
    if let Some((p, s, h)) = server_slot.lock().unwrap().take() {
        stop_blocking_health_server(p, &s, h);
    }

    // Case 3: force_restart=true with spawn failure propagates error.
    let err_spawn = cursor_proxy_ensure_with(
        &state,
        Some(true),
        |_| async { Err("spawn boom".to_string()) },
        Duration::from_millis(120),
        Duration::from_millis(30),
    )
    .await
    .err()
    .expect("spawn error propagates");
    assert_eq!(err_spawn, "spawn boom");

    // Case 4: spawned child never serves /health -> times out and cleans up state.
    let err_timeout = cursor_proxy_ensure_with(
        &state,
        Some(false),
        |_| async { Ok(spawn_short_lived_child()) },
        Duration::from_millis(120),
        Duration::from_millis(30),
    )
    .await
    .err()
    .expect("unhealthy proxy times out");
    assert!(
        err_timeout.contains("/health did not become ready"),
        "{err_timeout}"
    );
    assert!(state.managed.lock().await.child.is_none());
}

#[test]
fn ipc_cursor_cli_commands_unlocked_via_mock_runtime() {
    use crate::tauri_test_harness::{build_mock_app, global_test_serial, invoke_ipc_json};

    let _serial = global_test_serial();
    let (app, win) = build_mock_app(|b| {
        b.manage(CursorProxyState::default())
            .invoke_handler(tauri::generate_handler![
                cursor_cli_detect,
                cursor_proxy_status,
                cursor_proxy_ensure,
                cursor_proxy_stop,
            ])
    });

    let det = invoke_ipc_json(&win, "cursor_cli_detect", serde_json::json!({}))
        .expect("cursor_cli_detect ipc ok");
    assert!(det.get("installed").is_some());

    let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("bind ipc health");
    let port = listener.local_addr().expect("addr").port();
    let (stop, handle) = spawn_blocking_health_server(listener);
    let base = base_url_for_port(port);

    // Point state at closed port first to cover unhealthy status branch.
    let closed_listener = std::net::TcpListener::bind("127.0.0.1:0").expect("bind closed");
    let closed_port = closed_listener.local_addr().expect("closed addr").port();
    drop(closed_listener);
    tauri::async_runtime::block_on(async {
        let state = app.state::<CursorProxyState>();
        state.managed.lock().await.base_url = Some(base_url_for_port(closed_port));
    });
    let unhealthy = invoke_ipc_json(&win, "cursor_proxy_status", serde_json::json!({}))
        .expect("status unhealthy ipc ok");
    assert_eq!(unhealthy["healthy"], false);
    assert_eq!(unhealthy["managed"], false);
    assert!(unhealthy["error"].is_string());

    // Attach healthy managed child and cover status + ensure reuse + stop over IPC.
    tauri::async_runtime::block_on(async {
        let state = app.state::<CursorProxyState>();
        let mut g = state.managed.lock().await;
        let child = spawn_short_lived_child();
        g.tree = child.id().and_then(process_tree::attach_pid);
        g.child = Some(child);
        g.base_url = Some(base.clone());
    });
    let healthy = invoke_ipc_json(&win, "cursor_proxy_status", serde_json::json!({}))
        .expect("status healthy ipc ok");
    assert_eq!(healthy["healthy"], true);
    assert_eq!(healthy["managed"], true);
    assert!(healthy["error"].is_null());

    let ensured = invoke_ipc_json(
        &win,
        "cursor_proxy_ensure",
        serde_json::json!({ "forceRestart": false }),
    )
    .expect("ensure reuse ipc ok");
    assert_eq!(ensured["healthy"], true);
    assert_eq!(ensured["managed"], true);
    assert_eq!(ensured["base_url"], base);

    invoke_ipc_json(&win, "cursor_proxy_stop", serde_json::json!({})).expect("stop ipc ok");
    tauri::async_runtime::block_on(async {
        let state = app.state::<CursorProxyState>();
        let g = state.managed.lock().await;
        assert!(g.child.is_none());
        assert!(g.base_url.is_none());
    });

    stop_blocking_health_server(port, &stop, handle);
}

#[test]
fn locked_app_denies_all_cursor_cli_commands() {
    tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .expect("build current_thread runtime")
        .block_on(async {
            let _locked = crate::app_lock::TestLockedAppGuard::locked_async().await;
            let (app, _win) = crate::tauri_test_harness::build_mock_app(|b| {
                b.manage(CursorProxyState::default())
            });

            assert!(cursor_cli_detect().await.is_err());
            assert!(cursor_proxy_status(app.state::<CursorProxyState>())
                .await
                .is_err());
            assert!(cursor_proxy_ensure(app.state::<CursorProxyState>(), None)
                .await
                .is_err());
            assert!(cursor_proxy_stop(app.state::<CursorProxyState>())
                .await
                .is_err());
        });
}

#[test]
fn w3b_cursor_cli_installed_version_mismatch_and_launcher_fallback() {
    let temp = std::env::temp_dir().join(format!("niko-cursor-w3b-{}", uuid::Uuid::new_v4()));
    let pkg_dir = temp.join("node_modules").join("cursor-api-proxy");
    std::fs::create_dir_all(&pkg_dir).unwrap();
    let bin = temp.join("cursor-api-proxy");
    std::fs::write(&bin, b"").unwrap();
    let pkg_json = pkg_dir.join("package.json");

    // Wrong package name -> None
    std::fs::write(&pkg_json, r#"{"name":"other-pkg","version":"9.9.9"}"#).unwrap();
    assert_eq!(installed_proxy_version(&bin), None);

    // Matching name without version -> None
    std::fs::write(&pkg_json, r#"{"name":"cursor-api-proxy"}"#).unwrap();
    assert_eq!(installed_proxy_version(&bin), None);

    // Wrong version with npx fallback -> logs warning and chooses npx
    std::fs::write(
        &pkg_json,
        r#"{"name":"cursor-api-proxy","version":"0.0.1"}"#,
    )
    .unwrap();
    assert_eq!(installed_proxy_version(&bin).as_deref(), Some("0.0.1"));
    let fake_npx = temp.join("npx");
    std::fs::write(&fake_npx, b"").unwrap();
    let (chosen, args) =
        choose_proxy_launcher(Some(bin.clone()), Some(fake_npx.clone())).expect("fallback npx");
    assert_eq!(chosen, fake_npx);
    assert!(!args.is_empty());

    // Exact pinned version -> uses PATH binary directly
    let pinned = pinned_proxy_version();
    std::fs::write(
        &pkg_json,
        format!(r#"{{"name":"cursor-api-proxy","version":"{pinned}"}}"#),
    )
    .unwrap();
    let (chosen_exact, args_exact) =
        choose_proxy_launcher(Some(bin.clone()), Some(fake_npx)).expect("exact pinned");
    assert_eq!(chosen_exact, bin);
    assert!(args_exact.is_empty());

    {
        let _port_guard = TEST_PORT_LOCK.blocking_lock();
        assert!(allocate_proxy_port().expect("port allocation") > 0);
    }
    let _ = std::fs::remove_dir_all(&temp);
}

#[tokio::test]
async fn w3c_cursor_proxy_auth_cache_hit_refresh_and_unhealthy_restart() {
    // 1) read_cached_user_auth: initial fill -> cache hit -> expired refresh
    let cache: std::sync::OnceLock<std::sync::Mutex<AuthCacheEntry>> = std::sync::OnceLock::new();
    let v1 = read_cached_user_auth(&cache, || Some("tok-1".to_string()));
    assert_eq!(v1.as_deref(), Some("tok-1"));
    let v2 = read_cached_user_auth(&cache, || Some("tok-should-not-run".to_string()));
    assert_eq!(v2.as_deref(), Some("tok-1"));
    if let Some(entry) = cache.get() {
        entry.lock().unwrap().fetched =
            std::time::Instant::now() - AUTH_CACHE_TTL - std::time::Duration::from_secs(2);
    }
    let v3 = read_cached_user_auth(&cache, || Some("tok-2".to_string()));
    assert_eq!(v3.as_deref(), Some("tok-2"));

    // 2) installed_proxy_version with invalid JSON returns None
    let temp = std::env::temp_dir().join(format!("niko-cursor-w3c-{}", uuid::Uuid::new_v4()));
    let pkg_dir = temp.join("node_modules").join("cursor-api-proxy");
    std::fs::create_dir_all(&pkg_dir).unwrap();
    let bin = temp.join("cursor-api-proxy");
    std::fs::write(&bin, b"").unwrap();
    std::fs::write(pkg_dir.join("package.json"), "{not-valid-json").unwrap();
    assert_eq!(installed_proxy_version(&bin), None);
    let _ = std::fs::remove_dir_all(&temp);

    // 3) Alive managed child pointing at closed port fails /health and falls through to restart
    let closed_l = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let closed_port = closed_l.local_addr().unwrap().port();
    drop(closed_l);

    let state = CursorProxyState::default();
    {
        let mut g = state.managed.lock().await;
        let child = spawn_short_lived_child();
        g.tree = child.id().and_then(process_tree::attach_pid);
        g.child = Some(child);
        g.base_url = Some(base_url_for_port(closed_port));
    }
    let _port_guard = TEST_PORT_LOCK.lock().await;
    let err = cursor_proxy_ensure_with(
        &state,
        Some(false),
        |_port| async move { Err("restart-triggered".to_string()) },
        std::time::Duration::from_millis(80),
        std::time::Duration::from_millis(20),
    )
    .await
    .err()
    .expect("unhealthy managed child must fall through to spawn_fn");
    assert_eq!(err, "restart-triggered");
}

#[tokio::test]
async fn p1_2_cursor_cli_detect_and_windows_proxy_launcher_enforce_safe_cli() {
    let tmp = TempDirGuard::new("p1-2-safe-cli");
    let ps1 = tmp.path.join("agent.ps1");
    std::fs::write(&ps1, "Write-Output 'agent 1.0'\n").expect("write ps1");

    let det = do_cursor_cli_detect_from(Ok(ps1.clone()), Duration::from_secs(2)).await;
    assert!(!det.installed);
    assert!(
        det.error
            .as_deref()
            .is_some_and(|e| e.contains(".ps1") || e.contains("PowerShell")),
        "unexpected detect error: {:?}",
        det.error
    );

    #[cfg(windows)]
    {
        let err_proxy_ps1 = spawn_proxy_process_with_launcher(
            ps1,
            vec!["--version".to_string()],
            8765,
            tmp.path.clone(),
            CursorAuthEnvValues {
                api_key: None,
                store: "file".to_string(),
                auth_token: None,
            },
            None,
        )
        .await
        .expect_err("Windows proxy launcher must reject .ps1");
        assert!(
            err_proxy_ps1.contains(".ps1") || err_proxy_ps1.contains("PowerShell"),
            "unexpected proxy ps1 err: {err_proxy_ps1}"
        );

        let raw_cmd = tmp.path.join("proxy.cmd");
        std::fs::write(&raw_cmd, "@echo off\r\necho hi\r\n").expect("write cmd");
        let err_proxy_meta = spawn_proxy_process_with_launcher(
            raw_cmd,
            vec!["arg&whoami".to_string()],
            8765,
            tmp.path.clone(),
            CursorAuthEnvValues {
                api_key: None,
                store: "file".to_string(),
                auth_token: None,
            },
            None,
        )
        .await
        .expect_err("Windows proxy launcher must reject batch metachars on non-npm .cmd");
        assert!(
            err_proxy_meta.contains("安全拒绝") || err_proxy_meta.contains("批处理"),
            "unexpected proxy meta err: {err_proxy_meta}"
        );
    }
}
