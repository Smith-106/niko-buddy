//! Cursor CLI + cursor-api-proxy management.
//!
//! Detects the local `agent` binary and can start `cursor-api-proxy` so the
//! frontend can talk OpenAI-compatible HTTP. Port is chosen dynamically
//! (prefer 8765, else an ephemeral free port) via `CURSOR_BRIDGE_PORT`.

use std::sync::Arc;
use std::time::Duration;

use serde::Serialize;
use tauri::State;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;
use tokio::process::{Child, Command};

use super::process_tree::{self, ProcessTree};
use tokio::sync::Mutex;

use super::cli_resolver::{child_path_env, find_cli_command};
use super::local_cli_config::{
    apply_local_cli_environment, ensure_cli_workspace_dir, resolve_home_dir,
};

const PREFERRED_PROXY_PORT: u16 = 8765;
const DEFAULT_PROXY_BASE: &str = "http://127.0.0.1:8765";
const PROXY_START_TIMEOUT_MS: u64 = 15_000;
const PROXY_POLL_MS: u64 = 200;

/// npx fallback is pinned to an exact, reviewed release: an unpinned
/// `npx --yes cursor-api-proxy` silently runs whatever `latest` is at spawn
/// time (supply chain + default drift). Bump only after re-reading that
/// release's README for the `CURSOR_BRIDGE_*` names and defaults used below.
const CURSOR_PROXY_NPX_SPEC: &str = "cursor-api-proxy@1.7.0";

/// The app only uses the proxy as an OpenAI-compatible chat endpoint. Pin the
/// safety-relevant switches explicitly (values = cursor-api-proxy 1.7.0
/// defaults) so a user-level `CURSOR_BRIDGE_*` export inherited by the app
/// cannot turn the app's proxy into a workspace-writing agent. A per-request
/// `mode` / `X-Cursor-Mode` would still take precedence.
const CURSOR_PROXY_CHAT_ONLY_ENV: [(&str, &str); 5] = [
    ("CURSOR_BRIDGE_CHAT_ONLY_WORKSPACE", "true"),
    ("CURSOR_BRIDGE_MODE", "ask"),
    ("CURSOR_BRIDGE_FORCE", "false"),
    ("CURSOR_BRIDGE_APPROVE_MCPS", "false"),
    ("CURSOR_BRIDGE_DSH_AUTO_MODE", "false"),
];

#[derive(Default)]
struct ManagedProxy {
    child: Option<Child>,
    /// R5: process-tree guard (Windows JobObject); drop kills descendants.
    tree: Option<ProcessTree>,
    /// e.g. http://127.0.0.1:8765 — the port this managed child actually bound.
    base_url: Option<String>,
}

#[derive(Default)]
pub struct CursorProxyState {
    managed: Arc<Mutex<ManagedProxy>>,
}

#[derive(Serialize)]
pub struct DetectResult {
    installed: bool,
    version: Option<String>,
    path: Option<String>,
    model: Option<String>,
    error: Option<String>,
}

#[derive(Serialize)]
pub struct ProxyStatus {
    healthy: bool,
    base_url: String,
    managed: bool,
    error: Option<String>,
}

fn suppress_windows_console(_cmd: &mut Command) {
    #[cfg(windows)]
    {
        #[allow(unused_imports)]
        use std::os::windows::process::CommandExt;

        const CREATE_NO_WINDOW: u32 = 0x08000000;
        _cmd.creation_flags(CREATE_NO_WINDOW);
    }
}

async fn find_agent_command() -> Result<std::path::PathBuf, String> {
    find_cli_command("agent", &["agent.cmd", "agent.exe"]).await
}

async fn find_proxy_launcher() -> Result<(std::path::PathBuf, Vec<String>), String> {
    let path_bin = find_cli_command(
        "cursor-api-proxy",
        &["cursor-api-proxy.cmd", "cursor-api-proxy.exe"],
    )
    .await
    .ok();
    let npx = find_cli_command("npx", &["npx.cmd", "npx.exe"]).await.ok();
    tokio::task::spawn_blocking(move || choose_proxy_launcher(path_bin, npx))
        .await
        .map_err(|e| format!("Failed to resolve cursor-api-proxy launcher: {e}"))?
}

/// The pinned version, i.e. the part of [`CURSOR_PROXY_NPX_SPEC`] after `@`.
fn pinned_proxy_version() -> &'static str {
    CURSOR_PROXY_NPX_SPEC
        .rsplit_once('@')
        .map(|(_, v)| v)
        .unwrap_or_default()
}

/// Version of an npm-global `cursor-api-proxy` install, read from its
/// `package.json` next to the PATH shim (never by executing it). Windows npm
/// puts shims in `<prefix>/` and packages in `<prefix>/node_modules`; Unix
/// puts shims in `<prefix>/bin` and packages in `<prefix>/lib/node_modules`.
/// `None` when the layout is unknown (custom shim, other package manager).
fn installed_proxy_version(bin: &std::path::Path) -> Option<String> {
    let real = std::fs::canonicalize(bin).unwrap_or_else(|_| bin.to_path_buf());
    let shim_dir = bin.parent()?;
    let mut candidates = vec![
        shim_dir.join("node_modules/cursor-api-proxy/package.json"),
        shim_dir.join("../lib/node_modules/cursor-api-proxy/package.json"),
    ];
    // Unix shim is a symlink into <pkg>/dist/...; walk up from the real path.
    candidates.extend(
        real.ancestors()
            .skip(1)
            .take(4)
            .map(|d| d.join("package.json")),
    );
    candidates.into_iter().find_map(|path| {
        let text = std::fs::read_to_string(path).ok()?;
        let json: serde_json::Value = serde_json::from_str(&text).ok()?;
        if json.get("name")?.as_str()? != "cursor-api-proxy" {
            return None;
        }
        Some(json.get("version")?.as_str()?.to_string())
    })
}

/// Pick the proxy launcher. A PATH install is used only when it is exactly the
/// pinned version: `CURSOR_PROXY_CHAT_ONLY_ENV` was reviewed against that
/// release, and another version may rename or re-default those switches.
/// Otherwise the pinned npx spec runs; with no npx, fail closed with a fix hint.
fn choose_proxy_launcher(
    path_bin: Option<std::path::PathBuf>,
    npx: Option<std::path::PathBuf>,
) -> Result<(std::path::PathBuf, Vec<String>), String> {
    let pinned = pinned_proxy_version();
    let path_version = path_bin.as_deref().and_then(installed_proxy_version);
    if let Some(bin) = &path_bin {
        if path_version.as_deref() == Some(pinned) {
            return Ok((bin.clone(), vec![]));
        }
    }
    if let Some(npx) = npx {
        if let Some(bin) = &path_bin {
            log::warn!(
                "cursor-api-proxy on PATH ({}) is version {}, not the pinned {pinned}; using npx {CURSOR_PROXY_NPX_SPEC} instead",
                bin.display(),
                path_version.as_deref().unwrap_or("unknown"),
            );
        }
        return Ok((npx, cursor_proxy_npx_args()));
    }
    Err(match (path_bin, path_version) {
        (Some(bin), found) => format!(
            "`cursor-api-proxy` on PATH ({}) is version {}, but the app only runs the reviewed {pinned}. Run `npm i -g {CURSOR_PROXY_NPX_SPEC}`, or install Node.js so `npx` can fetch the pinned version.",
            bin.display(),
            found.as_deref().unwrap_or("unknown"),
        ),
        (None, _) => format!(
            "`cursor-api-proxy` and `npx` not found on PATH. Install Node.js 18+ and `npm i -g {CURSOR_PROXY_NPX_SPEC}`, or ensure `npx` works."
        ),
    })
}

/// npx fallback arguments: exact-version pin (see [`CURSOR_PROXY_NPX_SPEC`]).
fn cursor_proxy_npx_args() -> Vec<String> {
    vec!["--yes".to_string(), CURSOR_PROXY_NPX_SPEC.to_string()]
}

/// Force the app-managed proxy into chat-only mode (see [`CURSOR_PROXY_CHAT_ONLY_ENV`]).
fn apply_cursor_proxy_chat_only_env(cmd: &mut Command) {
    for (key, value) in CURSOR_PROXY_CHAT_ONLY_ENV {
        cmd.env(key, value);
    }
}

/// Unix launch line for `$SHELL -l -c`. A login shell sources the user's
/// profile *after* `cmd.env` is applied, so a profile `export CURSOR_BRIDGE_MODE=agent`
/// (or a `cd`) would win. Re-assert host/port, the chat-only env and the cwd
/// inside the command itself, after profile sourcing.
#[cfg_attr(not(unix), allow(dead_code))]
fn unix_proxy_cmdline(
    launcher: &str,
    extra_args: &[String],
    port: u16,
    workspace: Option<&std::path::Path>,
) -> String {
    let mut parts: Vec<String> = Vec::new();
    if let Some(dir) = workspace {
        parts.push(format!("cd {} &&", shell_quote(&dir.to_string_lossy())));
    }
    parts.push("exec env".to_string());
    parts.push(shell_quote("CURSOR_BRIDGE_HOST=127.0.0.1"));
    parts.push(shell_quote(&format!("CURSOR_BRIDGE_PORT={port}")));
    for (key, value) in CURSOR_PROXY_CHAT_ONLY_ENV {
        parts.push(shell_quote(&format!("{key}={value}")));
    }
    parts.push(shell_quote(launcher));
    for arg in extra_args {
        parts.push(shell_quote(arg));
    }
    parts.join(" ")
}

fn normalize_proxy_base(base_url: Option<String>) -> String {
    let raw = base_url
        .unwrap_or_else(|| DEFAULT_PROXY_BASE.to_string())
        .trim()
        .to_string();
    let trimmed = raw.trim_end_matches('/').to_string();
    if trimmed.to_lowercase().ends_with("/v1") {
        trimmed[..trimmed.len() - 3]
            .trim_end_matches('/')
            .to_string()
    } else {
        trimmed
    }
}

fn parse_http_url(base: &str) -> Result<(String, u16, String), String> {
    let url = base.trim();
    let without_scheme = if let Some(rest) = url.strip_prefix("http://") {
        rest
    } else if url.starts_with("https://") {
        return Err(
            "cursor-api-proxy health check only supports http:// localhost URLs".to_string(),
        );
    } else {
        return Err(format!("Invalid proxy base URL: {base}"));
    };

    let (host_port, path) = match without_scheme.split_once('/') {
        Some((hp, p)) => (hp, format!("/{p}")),
        None => (without_scheme, "/".to_string()),
    };

    let (host, port) = if let Some((h, p)) = host_port.rsplit_once(':') {
        let port: u16 = p
            .parse()
            .map_err(|_| format!("Invalid port in proxy URL: {base}"))?;
        (h.to_string(), port)
    } else {
        (host_port.to_string(), 80)
    };

    Ok((host, port, path))
}

fn port_available(port: u16) -> bool {
    std::net::TcpListener::bind(("127.0.0.1", port)).is_ok()
}

/// Prefer 8765; if taken, bind `:0` once to learn a free ephemeral port.
fn allocate_proxy_port() -> Result<u16, String> {
    if port_available(PREFERRED_PROXY_PORT) {
        return Ok(PREFERRED_PROXY_PORT);
    }
    let listener = std::net::TcpListener::bind(("127.0.0.1", 0))
        .map_err(|e| format!("Failed to allocate free localhost port: {e}"))?;
    let port = listener
        .local_addr()
        .map_err(|e| format!("Failed to read allocated port: {e}"))?
        .port();
    drop(listener);
    Ok(port)
}

fn base_url_for_port(port: u16) -> String {
    format!("http://127.0.0.1:{port}")
}

async fn http_get_status(base: &str, path: &str) -> Result<u16, String> {
    let (host, port, _) = parse_http_url(base)?;
    let request_path = if path.starts_with('/') {
        path.to_string()
    } else {
        format!("/{path}")
    };

    let mut stream = tokio::time::timeout(
        Duration::from_secs(2),
        TcpStream::connect((host.as_str(), port)),
    )
    .await
    .map_err(|_| "health check timed out connecting".to_string())?
    .map_err(|e| format!("health check connect failed: {e}"))?;

    let req =
        format!("GET {request_path} HTTP/1.1\r\nHost: {host}:{port}\r\nConnection: close\r\n\r\n");
    stream
        .write_all(req.as_bytes())
        .await
        .map_err(|e| format!("health check write failed: {e}"))?;

    let mut buf = vec![0u8; 1024];
    let n = tokio::time::timeout(Duration::from_secs(2), stream.read(&mut buf))
        .await
        .map_err(|_| "health check timed out reading".to_string())?
        .map_err(|e| format!("health check read failed: {e}"))?;

    let text = String::from_utf8_lossy(&buf[..n]);
    let status_line = text.lines().next().unwrap_or("");
    let code = status_line
        .split_whitespace()
        .nth(1)
        .and_then(|s| s.parse::<u16>().ok())
        .ok_or_else(|| format!("unexpected health response: {status_line}"))?;
    Ok(code)
}

async fn ping_health(base: &str) -> bool {
    matches!(http_get_status(base, "/health").await, Ok(200))
}

/// Detect whether Cursor `agent` CLI is installed on PATH.
pub async fn do_cursor_cli_detect() -> Result<DetectResult, String> {
    let path = match find_agent_command().await {
        Ok(p) => p,
        Err(error) => {
            return Ok(DetectResult {
                installed: false,
                version: None,
                path: None,
                model: None,
                error: Some(error),
            });
        }
    };

    let path_str = path.to_string_lossy().to_string();
    let mut cmd = Command::new(&path);
    suppress_windows_console(&mut cmd);
    apply_local_cli_environment(&mut cmd);
    if let Some(path_env) = child_path_env().await {
        cmd.env("PATH", path_env);
    }
    cmd.kill_on_drop(true);

    let output = tokio::time::timeout(Duration::from_secs(5), cmd.arg("--version").output()).await;

    match output {
        Ok(Ok(out)) if out.status.success() => {
            let stdout = String::from_utf8_lossy(&out.stdout).trim().to_string();
            let stderr = String::from_utf8_lossy(&out.stderr).trim().to_string();
            let version = if !stdout.is_empty() {
                stdout
            } else if !stderr.is_empty() {
                stderr
            } else {
                "agent".to_string()
            };
            Ok(DetectResult {
                installed: true,
                version: Some(version),
                path: Some(path_str),
                model: None,
                error: None,
            })
        }
        Ok(Ok(out)) => {
            let stderr = String::from_utf8_lossy(&out.stderr).trim().to_string();
            Ok(DetectResult {
                installed: true,
                version: None,
                path: Some(path_str),
                model: None,
                error: Some(if stderr.is_empty() {
                    format!("`agent --version` exited with {}", out.status)
                } else {
                    stderr
                }),
            })
        }
        Ok(Err(e)) => Ok(DetectResult {
            installed: false,
            version: None,
            path: Some(path_str),
            model: None,
            error: Some(format!("Failed to spawn `agent`: {e}")),
        }),
        Err(_) => Ok(DetectResult {
            installed: true,
            version: None,
            path: Some(path_str),
            model: None,
            error: Some("`agent --version` timed out after 5s".to_string()),
        }),
    }
}

#[tauri::command]
pub async fn cursor_cli_detect() -> Result<DetectResult, String> {
    crate::panic_guard::run_guarded_async("cursor_cli_detect", async move {
        crate::app_lock::require_unlocked_async().await?;
        do_cursor_cli_detect().await
    })
    .await
}

#[tauri::command]
pub async fn cursor_proxy_status(
    state: State<'_, CursorProxyState>,
) -> Result<ProxyStatus, String> {
    crate::panic_guard::run_guarded_async("cursor_proxy_status", async move {
        crate::app_lock::require_unlocked_async().await?;
        let (base, managed) = {
            let guard = state.managed.lock().await;
            (
                normalize_proxy_base(guard.base_url.clone()),
                guard.child.is_some(),
            )
        };
        let healthy = ping_health(&base).await;
        Ok(ProxyStatus {
            healthy,
            base_url: base,
            managed,
            error: if healthy {
                None
            } else {
                Some("cursor-api-proxy is not reachable".to_string())
            },
        })
    })
    .await
}

fn read_nonempty_env(keys: &[&str]) -> Option<String> {
    keys.iter().find_map(|key| {
        std::env::var(key)
            .ok()
            .map(|v| v.trim().to_string())
            .filter(|v| !v.is_empty())
    })
}

/// Parse `export NAME=value` / `NAME=value` from a shell rc file. No secret logging.
fn read_export_from_rc(rc_path: &std::path::Path, name: &str) -> Option<String> {
    let content = std::fs::read_to_string(rc_path).ok()?;
    let prefix = format!("{name}=");
    for raw in content.lines() {
        let line = raw.trim();
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        let line = line.strip_prefix("export ").unwrap_or(line).trim();
        if let Some(rest) = line.strip_prefix(&prefix) {
            let value = rest
                .trim()
                .trim_matches(|c| c == '\'' || c == '"')
                .trim()
                .to_string();
            if !value.is_empty() {
                return Some(value);
            }
        }
    }
    None
}

fn read_cursor_api_key_from_user_files() -> Option<String> {
    read_cached_user_auth(&CURSOR_API_KEY_CACHE, read_cursor_api_key_uncached)
}

fn read_cursor_api_key_uncached() -> Option<String> {
    let home = resolve_home_dir()?;
    for rel in [
        ".zshrc",
        ".zprofile",
        ".bashrc",
        ".bash_profile",
        ".profile",
    ] {
        if let Some(v) = read_export_from_rc(&home.join(rel), "CURSOR_API_KEY") {
            return Some(v);
        }
    }
    let auth_path = home.join(".cursor").join("auth.json");
    let content = std::fs::read_to_string(auth_path).ok()?;
    let json: serde_json::Value = serde_json::from_str(&content).ok()?;
    json.get("apiKey")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|v| !v.is_empty())
        .map(ToOwned::to_owned)
}

fn read_agent_credential_store_from_user_files() -> Option<String> {
    read_cached_user_auth(&CREDENTIAL_STORE_CACHE, read_credential_store_uncached)
}

fn read_credential_store_uncached() -> Option<String> {
    let home = resolve_home_dir()?;
    for rel in [
        ".zshrc",
        ".zprofile",
        ".bashrc",
        ".bash_profile",
        ".profile",
    ] {
        if let Some(v) = read_export_from_rc(&home.join(rel), "AGENT_CLI_CREDENTIAL_STORE") {
            return Some(v);
        }
    }
    None
}

/// P1-13：用户文件 auth 读缓存（TTL 60s）。每次 spawn 代理都经
/// apply_cursor_auth_env 读 5 个 rc + auth.json；同步小文件读虽快但走在
/// async spawn 链上，缓存后仅 TTL 过期才重读。密钥轮换最长 60s 生效。
const AUTH_CACHE_TTL: Duration = Duration::from_secs(60);

struct AuthCacheEntry {
    value: Option<String>,
    fetched: std::time::Instant,
}

static CURSOR_API_KEY_CACHE: std::sync::OnceLock<std::sync::Mutex<AuthCacheEntry>> =
    std::sync::OnceLock::new();
static CREDENTIAL_STORE_CACHE: std::sync::OnceLock<std::sync::Mutex<AuthCacheEntry>> =
    std::sync::OnceLock::new();

fn read_cached_user_auth(
    cache: &std::sync::OnceLock<std::sync::Mutex<AuthCacheEntry>>,
    reader: impl FnOnce() -> Option<String>,
) -> Option<String> {
    if let Some(entry) = cache.get() {
        if let Ok(guard) = entry.lock() {
            if guard.fetched.elapsed() < AUTH_CACHE_TTL {
                return guard.value.clone();
            }
        }
    }
    let value = reader();
    if let Some(entry) = cache.get() {
        if let Ok(mut guard) = entry.lock() {
            *guard = AuthCacheEntry {
                value: value.clone(),
                fetched: std::time::Instant::now(),
            };
        }
    } else {
        let _ = cache.set(std::sync::Mutex::new(AuthCacheEntry {
            value: value.clone(),
            fetched: std::time::Instant::now(),
        }));
    }
    value
}

struct CursorAuthEnvValues {
    api_key: Option<String>,
    store: String,
    auth_token: Option<String>,
}

fn resolve_cursor_auth_env_blocking() -> CursorAuthEnvValues {
    let api_key =
        read_nonempty_env(&["CURSOR_API_KEY"]).or_else(read_cursor_api_key_from_user_files);
    let store = read_nonempty_env(&["AGENT_CLI_CREDENTIAL_STORE"])
        .or_else(read_agent_credential_store_from_user_files)
        .unwrap_or_else(|| "file".to_string());
    let auth_token = read_nonempty_env(&["CURSOR_AUTH_TOKEN"]);
    CursorAuthEnvValues {
        api_key,
        store,
        auth_token,
    }
}

fn apply_cursor_auth_env_values(cmd: &mut Command, values: &CursorAuthEnvValues) {
    if let Some(api_key) = values.api_key.as_deref() {
        cmd.env("CURSOR_API_KEY", api_key);
    }
    cmd.env("AGENT_CLI_CREDENTIAL_STORE", &values.store);
    if let Some(token) = values.auth_token.as_deref() {
        cmd.env("CURSOR_AUTH_TOKEN", token);
    }

    for key in [
        "HTTP_PROXY",
        "HTTPS_PROXY",
        "ALL_PROXY",
        "http_proxy",
        "https_proxy",
        "all_proxy",
    ] {
        cmd.env_remove(key);
    }
}

/// GUI apps do not load ~/.zshrc. Inject the same Cursor CLI auth the user
/// exports in shell: CURSOR_API_KEY + AGENT_CLI_CREDENTIAL_STORE.
#[cfg(test)]
fn apply_cursor_auth_env(cmd: &mut Command) {
    let values = resolve_cursor_auth_env_blocking();
    apply_cursor_auth_env_values(cmd, &values);
}

#[allow(dead_code)] // 68 号 E1：预留 shell 引用（调用链经 cursor_proxy_ensure 仅在部分平台编译）
fn shell_quote(value: &str) -> String {
    format!("'{}'", value.replace('\'', "'\"'\"'"))
}

async fn spawn_proxy_process(port: u16) -> Result<Child, String> {
    let (launcher, extra_args) = find_proxy_launcher().await?;
    let path_env = child_path_env().await;
    // 将同步工作区目录创建与本地 shell rc / auth.json 读取移入 blocking 线程池。
    let (workspace, auth_env) = tokio::task::spawn_blocking(|| {
        let workspace = ensure_cli_workspace_dir()?;
        let auth_env = resolve_cursor_auth_env_blocking();
        Ok::<_, String>((workspace, auth_env))
    })
    .await
    .map_err(|e| format!("Failed to prepare cursor-api-proxy environment: {e}"))??;

    #[cfg(unix)]
    {
        let shell = std::env::var("SHELL").unwrap_or_else(|_| "/bin/zsh".to_string());
        let cmdline = unix_proxy_cmdline(
            &launcher.to_string_lossy(),
            &extra_args,
            port,
            Some(workspace.as_path()),
        );

        let mut cmd = Command::new(&shell);
        suppress_windows_console(&mut cmd);
        apply_local_cli_environment(&mut cmd);
        if let Some(path_env) = path_env {
            cmd.env("PATH", path_env);
        }
        apply_cursor_auth_env_values(&mut cmd, &auth_env);
        cmd.env("CURSOR_BRIDGE_HOST", "127.0.0.1");
        cmd.env("CURSOR_BRIDGE_PORT", port.to_string());
        apply_cursor_proxy_chat_only_env(&mut cmd);
        cmd.current_dir(&workspace);
        cmd.args(["-l", "-c", &cmdline]);
        cmd.stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .kill_on_drop(true);
        process_tree::configure_isolated_process_group(cmd.as_std_mut());

        cmd.spawn()
            .map_err(|e| format!("Failed to start cursor-api-proxy: {e}"))
    }

    #[cfg(windows)]
    {
        let mut cmd = Command::new(&launcher);
        suppress_windows_console(&mut cmd);
        apply_local_cli_environment(&mut cmd);
        if let Some(path_env) = path_env {
            cmd.env("PATH", path_env);
        }
        apply_cursor_auth_env_values(&mut cmd, &auth_env);
        cmd.env("CURSOR_BRIDGE_HOST", "127.0.0.1");
        cmd.env("CURSOR_BRIDGE_PORT", port.to_string());
        apply_cursor_proxy_chat_only_env(&mut cmd);
        cmd.current_dir(&workspace);
        cmd.args(&extra_args);
        cmd.stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .kill_on_drop(true);
        process_tree::configure_isolated_process_group(cmd.as_std_mut());

        cmd.spawn()
            .map_err(|e| format!("Failed to start cursor-api-proxy: {e}"))
    }
}

async fn stop_managed_child(state: &CursorProxyState) {
    let (tree, child) = {
        let mut guard = state.managed.lock().await;
        guard.base_url = None;
        (guard.tree.take(), guard.child.take())
    };
    // R5: 先释放异步锁，再异步销毁整棵进程树与直接子进程。
    if let Some(tree) = tree {
        tree.terminate_async().await;
    }
    if let Some(mut child) = child {
        let _ = child.start_kill();
        let _ = tokio::time::timeout(Duration::from_secs(3), child.wait()).await;
    }
}

async fn wait_until_healthy(base: &str) -> bool {
    let deadline = tokio::time::Instant::now() + Duration::from_millis(PROXY_START_TIMEOUT_MS);
    while tokio::time::Instant::now() < deadline {
        if ping_health(base).await {
            return true;
        }
        tokio::time::sleep(Duration::from_millis(PROXY_POLL_MS)).await;
    }
    false
}

/// Ensure cursor-api-proxy is healthy. Starts (or force-restarts) on a free port.
#[tauri::command]
pub async fn cursor_proxy_ensure(
    state: State<'_, CursorProxyState>,
    force_restart: Option<bool>,
) -> Result<ProxyStatus, String> {
    crate::panic_guard::run_guarded_async("cursor_proxy_ensure", async move {
        crate::app_lock::require_unlocked_async().await?;
        let force = force_restart.unwrap_or(false);

        {
            let mut guard = state.managed.lock().await;
            if let Some(child) = guard.child.as_mut() {
                match child.try_wait() {
                    Ok(None) => {
                        if !force {
                            if let Some(base) = guard.base_url.clone() {
                                drop(guard);
                                if ping_health(&base).await {
                                    return Ok(ProxyStatus {
                                        healthy: true,
                                        base_url: base,
                                        managed: true,
                                        error: None,
                                    });
                                }
                            }
                        }
                    }
                    _ => {
                        guard.child = None;
                        guard.base_url = None;
                    }
                }
            }
        }

        stop_managed_child(&state).await;

        let port = allocate_proxy_port()?;
        let base = base_url_for_port(port);
        let child = spawn_proxy_process(port).await?;
        // R5: attach process-tree guard (fail-open).
        let tree = child.id().and_then(process_tree::attach_pid);
        {
            let mut guard = state.managed.lock().await;
            guard.child = Some(child);
            guard.tree = tree;
            guard.base_url = Some(base.clone());
        }

        if wait_until_healthy(&base).await {
            return Ok(ProxyStatus {
                healthy: true,
                base_url: base,
                managed: true,
                error: None,
            });
        }

        stop_managed_child(&state).await;
        Err(format!(
            "Started cursor-api-proxy on {base} but /health did not become ready within {PROXY_START_TIMEOUT_MS}ms. Ensure Node.js 18+, `agent` CLI, and that CURSOR_API_KEY / AGENT_CLI_CREDENTIAL_STORE are set in ~/.zshrc (or auth.json)."
        ))
    })
    .await
}

impl CursorProxyState {
    /// 应用退出时的同步急停：非阻塞 `try_lock` 终止托管代理进程树并清空本地 URL。
    pub fn stop_sync(&self) {
        if let Ok(mut guard) = self.managed.try_lock() {
            if let Some(mut tree) = guard.tree.take() {
                tree.terminate();
            }
            if let Some(mut child) = guard.child.take() {
                let _ = child.start_kill();
            }
            guard.base_url = None;
        }
    }
}

/// Stop the proxy process if this app started it.
#[tauri::command]
pub async fn cursor_proxy_stop(state: State<'_, CursorProxyState>) -> Result<(), String> {
    crate::panic_guard::run_guarded_async("cursor_proxy_stop", async move {
        crate::app_lock::require_unlocked_async().await?;
        stop_managed_child(&state).await;
        Ok(())
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;

    // 两个端口分配测试共享 8765 端口，串行化避免 TOCTOU 竞态（68 号 P0-3）
    static TEST_PORT_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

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
        let _guard = TEST_PORT_LOCK.lock().unwrap();
        if port_available(PREFERRED_PROXY_PORT) {
            assert_eq!(allocate_proxy_port().unwrap(), PREFERRED_PROXY_PORT);
        }
    }

    #[test]
    fn allocate_returns_nonzero_when_preferred_taken() {
        let _guard = TEST_PORT_LOCK.lock().unwrap();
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
        // P1-13：TTL 内不重读用户文件（reader 只调一次）。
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
        let dir = std::env::temp_dir().join(format!("niko-buddy-cursor-rc-{}", std::process::id()));
        let _ = std::fs::create_dir_all(&dir);
        let rc = dir.join(".zshrc");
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
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn npx_fallback_pins_exact_proxy_version() {
        // D4：npx 兜底必须钉死精确版本，不得随 latest 漂移。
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
        // D4：login shell 会在 cmd.env 之后读 profile，强制值必须写进 -c 命令串本身。
        let ws = std::path::Path::new("/home/u/it's cache/cli-workspace");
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

    fn proxy_fixture(layout: &str, version: &str) -> (std::path::PathBuf, std::path::PathBuf) {
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let root = std::env::temp_dir().join(format!("niko-proxy-pin-{layout}-{nanos}"));
        let (shim, pkg) = match layout {
            "win" => (
                root.join("cursor-api-proxy.cmd"),
                root.join("node_modules/cursor-api-proxy"),
            ),
            _ => (
                root.join("bin/cursor-api-proxy"),
                root.join("lib/node_modules/cursor-api-proxy"),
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
        // DEBT-20261029-02：PATH 上的全局安装也必须是审过的版本，否则改走钉版本的 npx。
        let pinned = pinned_proxy_version();
        assert_eq!(pinned, "1.7.0");
        let npx = Some(std::path::PathBuf::from("/usr/bin/npx"));
        for layout in ["win", "unix"] {
            let (root, shim) = proxy_fixture(layout, pinned);
            assert_eq!(installed_proxy_version(&shim).as_deref(), Some(pinned));
            let (bin, args) = choose_proxy_launcher(Some(shim.clone()), npx.clone()).unwrap();
            assert_eq!((bin, args), (shim, vec![]));
            let _ = std::fs::remove_dir_all(&root);

            let (root, shim) = proxy_fixture(layout, "9.9.9");
            let (bin, args) = choose_proxy_launcher(Some(shim.clone()), npx.clone()).unwrap();
            assert_eq!((bin, args), (npx.clone().unwrap(), cursor_proxy_npx_args()));
            let err = choose_proxy_launcher(Some(shim), None).unwrap_err();
            assert!(
                err.contains("9.9.9") && err.contains(CURSOR_PROXY_NPX_SPEC),
                "{err}"
            );
            let _ = std::fs::remove_dir_all(&root);
        }
        // 版本无法确认（非 npm 布局）按不符处理。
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
}

#[cfg(test)]
mod w28_coverage_tests {
    use super::*;
    use std::path::PathBuf;
    use tokio::net::TcpListener;

    struct TempDirGuard {
        path: PathBuf,
    }

    impl TempDirGuard {
        fn new(tag: &str) -> Self {
            let path = std::env::temp_dir().join(format!(
                "nb-w28-cursor-{tag}-{}-{}",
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

        // Passive read-only user file helpers (no panic, exercises uncached + cached paths).
        let _ = read_cursor_api_key_uncached();
        let _ = read_credential_store_uncached();
        let _ = read_cursor_api_key_from_user_files();
        let _ = read_agent_credential_store_from_user_files();

        // Expired cache entry triggers overwrite branch.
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

        // Ancestor package.json walk, wrong package name, invalid JSON, missing version.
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

        // choose_proxy_launcher with path_bin=None and npx=Some.
        let npx = PathBuf::from("/usr/bin/npx");
        let (chosen, args) = choose_proxy_launcher(None, Some(npx.clone())).expect("npx fallback");
        assert_eq!(chosen, npx);
        assert_eq!(args, cursor_proxy_npx_args());
    }

    #[tokio::test]
    async fn loopback_http_health_checks_and_wait_until_healthy() {
        // Invalid URL fails before connecting.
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
                None, // immediate EOF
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

        // wait_until_healthy retries once after 503 then succeeds on 200.
        assert!(wait_until_healthy(&base).await);
        server.await.expect("server join");
    }

    #[tokio::test]
    async fn stop_managed_child_stop_sync_and_locked_detect() {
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
            // While lock is held, stop_sync returns without blocking or clearing.
            state.stop_sync();
            assert!(g.base_url.is_some());
        }
        state.stop_sync();
        assert!(state.managed.lock().await.base_url.is_none());

        let _locked = crate::app_lock::TestLockedAppGuard::locked_async().await;
        let err = cursor_cli_detect().await.err().expect("locked app denies");
        assert!(!err.is_empty());
    }
}

#[cfg(test)]
mod w30_coverage_tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use tokio::net::TcpListener;

    #[test]
    fn env_cache_auth_dto_and_root_path_helpers() {
        // read_nonempty_env 命中宿主 PATH 覆盖 map/filter 闭包
        let host_val = read_nonempty_env(&["NB_W30_ABSENT_VAR_999", "PATH", "SYSTEMROOT"]);
        assert!(host_val.is_some());

        // installed_proxy_version 根路径 parent() == None 分支
        #[cfg(windows)]
        let root = std::path::Path::new(r"C:\");
        #[cfg(not(windows))]
        let root = std::path::Path::new("/");
        assert!(installed_proxy_version(root).is_none());

        // read_cached_user_auth: 首次未命中 + 二次命中缓存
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

        // 过期条目重读刷新缓存（覆盖 cache.get() Some 写入分支）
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

        // apply_cursor_auth_env 只读注入环境变量
        let mut cmd = Command::new("dummy");
        apply_cursor_auth_env(&mut cmd);
        let has_store = cmd
            .as_std()
            .get_envs()
            .any(|(k, _)| k == "AGENT_CLI_CREDENTIAL_STORE");
        assert!(has_store);

        // DetectResult & ProxyStatus 序列化覆盖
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
        // 已关闭端口 -> connect failed
        let closed_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let closed_port = closed_listener.local_addr().unwrap().port();
        drop(closed_listener);
        let conn_err = http_get_status(&base_url_for_port(closed_port), "/health")
            .await
            .unwrap_err();
        assert!(
            conn_err.contains("health check connect failed")
                || conn_err.contains("health check timed out connecting")
        );

        // 非数字状态码 + 读超时 (>2s)
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = tokio::spawn(async move {
            // 请求 1: 非数字状态码
            if let Ok((mut s, _)) = listener.accept().await {
                let mut buf = [0u8; 256];
                let _ = s.read(&mut buf).await;
                let _ = s.write_all(b"HTTP/1.1 ABC OK\r\n\r\n").await;
            }
            // 请求 2: 接受连接但不发送响应触发 2s read timeout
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

    #[tokio::test]
    async fn stop_managed_child_and_stop_sync_terminate_real_child_with_tree() {
        // stop_managed_child 清理真实子进程与 ProcessTree
        let state = CursorProxyState::default();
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

        // stop_sync 同步清理真实子进程与 ProcessTree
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

        // 只读 PATH 查找（不执行任何外部 CLI，不依赖安装状态）
        match find_proxy_launcher().await {
            Ok((bin, _)) => assert!(!bin.as_os_str().is_empty()),
            Err(msg) => assert!(!msg.is_empty()),
        }
        match find_agent_command().await {
            Ok(bin) => assert!(!bin.as_os_str().is_empty()),
            Err(msg) => assert!(!msg.is_empty()),
        }
    }
}
