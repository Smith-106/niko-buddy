//! Cursor CLI + cursor-api-proxy management.
//!
//! Detects the local `agent` binary and can start `cursor-api-proxy` so the
//! frontend can talk OpenAI-compatible HTTP. Port is chosen dynamically
//! (prefer 8765, else an ephemeral free port) via `CURSOR_BRIDGE_PORT`.

use std::pin::Pin;
use std::sync::Arc;
use std::time::Duration;

use serde::Serialize;
use tauri::State;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;
use tokio::process::{Child, Command};

use super::process_tree::{self, ProcessTree};
use tokio::sync::Mutex;

use super::cli_resolver::{build_safe_cli_command, child_path_env, find_cli_command};
use super::local_cli_config::{
    apply_local_cli_environment, ensure_cli_workspace_dir, resolve_home_dir,
};
use crate::err_ctx::ResultCtxExt;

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
    crate::panic_guard::run_guarded_blocking("cursor_proxy_choose_launcher", move || {
        choose_proxy_launcher(path_bin, npx)
    })
    .await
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
#[cfg(any(unix, test))]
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
        .ctx("Failed to allocate free localhost port")?;
    let port = listener
        .local_addr()
        .ctx("Failed to read allocated port")?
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
    .ctx("health check connect failed")?;

    let req =
        format!("GET {request_path} HTTP/1.1\r\nHost: {host}:{port}\r\nConnection: close\r\n\r\n");
    stream
        .write_all(req.as_bytes())
        .await
        .ctx("health check write failed")?;

    let mut buf = vec![0u8; 1024];
    let n = tokio::time::timeout(Duration::from_secs(2), stream.read(&mut buf))
        .await
        .map_err(|_| "health check timed out reading".to_string())?
        .ctx("health check read failed")?;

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

async fn do_cursor_cli_detect_from(
    find_res: Result<std::path::PathBuf, String>,
    timeout: Duration,
) -> DetectResult {
    let path = match find_res {
        Ok(p) => p,
        Err(error) => {
            return DetectResult {
                installed: false,
                version: None,
                path: None,
                model: None,
                error: Some(error),
            };
        }
    };

    let path_str = path.to_string_lossy().to_string();
    let version_args = ["--version".to_string()];
    let mut cmd = match build_safe_cli_command(&path, &version_args, None) {
        Ok(cmd) => cmd,
        Err(error) => {
            return DetectResult {
                installed: false,
                version: None,
                path: Some(path_str),
                model: None,
                error: Some(error),
            };
        }
    };
    suppress_windows_console(&mut cmd);
    apply_local_cli_environment(&mut cmd);
    if let Some(path_env) = child_path_env().await {
        cmd.env("PATH", path_env);
    }
    cmd.kill_on_drop(true);

    let output = tokio::time::timeout(timeout, cmd.output()).await;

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
            DetectResult {
                installed: true,
                version: Some(version),
                path: Some(path_str),
                model: None,
                error: None,
            }
        }
        Ok(Ok(out)) => {
            let stderr = String::from_utf8_lossy(&out.stderr).trim().to_string();
            DetectResult {
                installed: true,
                version: None,
                path: Some(path_str),
                model: None,
                error: Some(if stderr.is_empty() {
                    format!("`agent --version` exited with {}", out.status)
                } else {
                    stderr
                }),
            }
        }
        Ok(Err(e)) => DetectResult {
            installed: false,
            version: None,
            path: Some(path_str),
            model: None,
            error: Some(format!("Failed to spawn `agent`: {e}")),
        },
        Err(_) => DetectResult {
            installed: true,
            version: None,
            path: Some(path_str),
            model: None,
            error: Some("`agent --version` timed out after 5s".to_string()),
        },
    }
}

/// Detect whether Cursor `agent` CLI is installed on PATH.
pub async fn do_cursor_cli_detect() -> Result<DetectResult, String> {
    let find_res = find_agent_command().await;
    Ok(do_cursor_cli_detect_from(find_res, Duration::from_secs(5)).await)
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

fn read_cursor_api_key_from_home(home: Option<&std::path::Path>) -> Option<String> {
    let home = home?;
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

fn read_cursor_api_key_uncached() -> Option<String> {
    read_cursor_api_key_from_home(resolve_home_dir().as_deref())
}

fn read_agent_credential_store_from_user_files() -> Option<String> {
    read_cached_user_auth(&CREDENTIAL_STORE_CACHE, read_credential_store_uncached)
}

fn read_credential_store_from_home(home: Option<&std::path::Path>) -> Option<String> {
    let home = home?;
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

fn read_credential_store_uncached() -> Option<String> {
    read_credential_store_from_home(resolve_home_dir().as_deref())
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
    let mut reader_opt = Some(reader);
    read_cached_user_auth_dyn(cache, &mut || reader_opt.take().and_then(|f| f()))
}

fn read_cached_user_auth_dyn(
    cache: &std::sync::OnceLock<std::sync::Mutex<AuthCacheEntry>>,
    reader: &mut dyn FnMut() -> Option<String>,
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

#[cfg(any(unix, test))]
fn shell_quote(value: &str) -> String {
    format!("'{}'", value.replace('\'', "'\"'\"'"))
}

async fn spawn_proxy_process_with_launcher(
    launcher: std::path::PathBuf,
    extra_args: Vec<String>,
    port: u16,
    workspace: std::path::PathBuf,
    auth_env: CursorAuthEnvValues,
    path_env: Option<String>,
) -> Result<Child, String> {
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

        cmd.spawn().ctx("Failed to start cursor-api-proxy")
    }

    #[cfg(windows)]
    {
        let mut cmd = build_safe_cli_command(&launcher, &extra_args, Some(&workspace))?;
        suppress_windows_console(&mut cmd);
        apply_local_cli_environment(&mut cmd);
        if let Some(path_env) = path_env {
            cmd.env("PATH", path_env);
        }
        apply_cursor_auth_env_values(&mut cmd, &auth_env);
        cmd.env("CURSOR_BRIDGE_HOST", "127.0.0.1");
        cmd.env("CURSOR_BRIDGE_PORT", port.to_string());
        apply_cursor_proxy_chat_only_env(&mut cmd);
        cmd.stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .kill_on_drop(true);
        process_tree::configure_isolated_process_group(cmd.as_std_mut());

        cmd.spawn().ctx("Failed to start cursor-api-proxy")
    }
}

async fn spawn_proxy_process_with_launcher_res(
    port: u16,
    launcher_res: Result<(std::path::PathBuf, Vec<String>), String>,
    path_env: Option<String>,
) -> Result<Child, String> {
    let (launcher, extra_args) = launcher_res?;
    // 将同步工作区目录创建与本地 shell rc / auth.json 读取移入 blocking 线程池。
    let (workspace, auth_env) =
        crate::panic_guard::run_guarded_blocking("cursor_proxy_prepare_env", || {
            let workspace = ensure_cli_workspace_dir()?;
            let auth_env = resolve_cursor_auth_env_blocking();
            Ok::<_, String>((workspace, auth_env))
        })
        .await?;

    spawn_proxy_process_with_launcher(launcher, extra_args, port, workspace, auth_env, path_env)
        .await
}

async fn spawn_proxy_process(port: u16) -> Result<Child, String> {
    let launcher_res = find_proxy_launcher().await;
    let path_env = child_path_env().await;
    spawn_proxy_process_with_launcher_res(port, launcher_res, path_env).await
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

async fn wait_until_healthy_with_timeout(
    base: &str,
    timeout: Duration,
    poll_interval: Duration,
) -> bool {
    let deadline = tokio::time::Instant::now() + timeout;
    while tokio::time::Instant::now() < deadline {
        if ping_health(base).await {
            return true;
        }
        tokio::time::sleep(poll_interval).await;
    }
    false
}

type SpawnProxyFuture = Pin<Box<dyn std::future::Future<Output = Result<Child, String>> + Send>>;

async fn cursor_proxy_ensure_with<F, Fut>(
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

async fn cursor_proxy_ensure_with_dyn(
    state: &CursorProxyState,
    force_restart: Option<bool>,
    spawn_fn: &mut (dyn FnMut(u16) -> SpawnProxyFuture + Send),
    start_timeout: Duration,
    poll_interval: Duration,
) -> Result<ProxyStatus, String> {
    crate::commands::safe_http::require_air_gap_disabled("cursor-cli")?;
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

    stop_managed_child(state).await;

    let port = allocate_proxy_port()?;
    let base = base_url_for_port(port);
    let child = spawn_fn(port).await?;
    // R5: attach process-tree guard (fail-open).
    let tree = child.id().and_then(process_tree::attach_pid);
    {
        let mut guard = state.managed.lock().await;
        guard.child = Some(child);
        guard.tree = tree;
        guard.base_url = Some(base.clone());
    }

    if wait_until_healthy_with_timeout(&base, start_timeout, poll_interval).await {
        return Ok(ProxyStatus {
            healthy: true,
            base_url: base,
            managed: true,
            error: None,
        });
    }

    stop_managed_child(state).await;
    Err(format!(
        "Started cursor-api-proxy on {base} but /health did not become ready within {}ms. Ensure Node.js 18+, `agent` CLI, and that CURSOR_API_KEY / AGENT_CLI_CREDENTIAL_STORE are set in ~/.zshrc (or auth.json).",
        start_timeout.as_millis()
    ))
}

/// Ensure cursor-api-proxy is healthy. Starts (or force-restarts) on a free port.
#[tauri::command]
pub async fn cursor_proxy_ensure(
    state: State<'_, CursorProxyState>,
    force_restart: Option<bool>,
) -> Result<ProxyStatus, String> {
    crate::panic_guard::run_guarded_async("cursor_proxy_ensure", async move {
        crate::app_lock::require_unlocked_async().await?;
        crate::commands::safe_http::require_air_gap_disabled("cursor-cli")?;
        cursor_proxy_ensure_with(
            &state,
            force_restart,
            spawn_proxy_process,
            Duration::from_millis(PROXY_START_TIMEOUT_MS),
            Duration::from_millis(PROXY_POLL_MS),
        )
        .await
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
#[path = "cursor_cli_tests.rs"]
mod tests;

#[cfg(test)]
#[path = "cursor_cli_w3c2_tests.rs"]
mod w3c2_tests;

#[cfg(test)]
#[path = "cursor_cli_w3c3_tests.rs"]
mod w3c3_tests;

#[cfg(test)]
#[path = "cursor_cli_w3c5_tests.rs"]
mod w3c5_tests;
