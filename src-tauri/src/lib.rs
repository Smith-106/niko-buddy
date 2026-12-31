pub mod agent_gate;
pub mod agent_gate_policy;
pub mod air_gap;
pub mod app_lock;
pub mod batch_replace;
pub mod canon;
pub mod commands;
pub mod credential_vault;
pub(crate) mod err_ctx;
pub(crate) mod fs_scope;
pub(crate) mod fs_scope_path;
pub mod local_index_store;
pub mod mcp_remote;
pub(crate) mod mcp_remote_http;
pub(crate) mod mcp_remote_sse;
// 对外 MCP 控制面（方案 d23eb1df）：仅回环监听、bearer token、P0 零写入。
pub mod mcp_server;
pub mod mcp_transport;
pub mod panic_guard;
pub mod pdf_export;
pub mod pdf_subset;
mod proxy;
pub mod snapshot_timemachine;
mod status_watcher;
pub mod text_chunk_simd;
mod types;

use crate::canon::commands::CanonCommandState;

#[cfg(target_os = "windows")]
fn reinforce_window_focus(window: &tauri::WebviewWindow) {
    use windows::Win32::{
        Foundation::HWND,
        UI::WindowsAndMessaging::{
            BringWindowToTop, SetForegroundWindow, SetWindowPos, ShowWindow, HWND_NOTOPMOST,
            HWND_TOPMOST, SWP_NOMOVE, SWP_NOSIZE, SW_RESTORE,
        },
    };

    if let Ok(hwnd) = window.hwnd() {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();

        let hwnd = HWND(hwnd.0 as _);
        // SAFETY: `window.hwnd()` returns the live main window HWND on this thread;
        // Win32 handles invalid/closed HWNDs by returning an error code we ignore here.
        unsafe {
            let _ = ShowWindow(hwnd, SW_RESTORE);
            let _ = SetWindowPos(
                hwnd,
                Some(HWND_TOPMOST),
                0,
                0,
                0,
                0,
                SWP_NOMOVE | SWP_NOSIZE,
            );
            let _ = SetWindowPos(
                hwnd,
                Some(HWND_NOTOPMOST),
                0,
                0,
                0,
                0,
                SWP_NOMOVE | SWP_NOSIZE,
            );
            let _ = BringWindowToTop(hwnd);
            let _ = SetForegroundWindow(hwnd);
        }

        let _ = window.set_focus();
    }
}

#[cfg(not(target_os = "windows"))]
fn reinforce_window_focus(_window: &tauri::WebviewWindow) {}

/// Apply a proxy configuration to the process env immediately, so the
/// next outbound HTTP request picks it up without needing the user to
/// restart the app. `safe_http_fetch` builds a fresh
/// `reqwest::ClientBuilder` per request and reqwest's system proxy
/// detection re-reads HTTP_PROXY / HTTPS_PROXY / NO_PROXY each time, so
/// updating these env vars is sufficient to flip the proxy on/off live.
///
/// Returns the same human-readable summary `apply_proxy_env` produces
/// for logging.
/// #200.2: Controlled Rust gate for OTA updater checks/downloads enforcing physical Air-Gap mode.
#[tauri::command]
async fn updater_assert_allowed() -> Result<(), String> {
    panic_guard::run_guarded_async("updater_assert_allowed", async move {
        app_lock::require_unlocked_async().await?;
        air_gap::assert_updater_allowed()
    })
    .await
}

/// #147.2: Compute current executable build stamp (version + optional build SHA + binary mtime/size)
/// so even same-version hot reinstalls invalidate stale WebView2 HTTP cache directories.
fn current_webview_build_stamp() -> String {
    let sha = option_env!("NIKO_BUILD_SHA").unwrap_or("dev");
    let exe_sig = std::env::current_exe()
        .ok()
        .and_then(|p| std::fs::metadata(p).ok())
        .map(|m| {
            let secs = m
                .modified()
                .ok()
                .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                .map(|d| d.as_secs())
                .unwrap_or(0);
            format!("{}:{secs}", m.len())
        })
        .unwrap_or_else(|| "unknown".to_string());
    format!("{}|{sha}|{exe_sig}", env!("CARGO_PKG_VERSION"))
}

/// #147.2: Clear stale WebView2 HTTP/Code Cache when the build stamp changed (preserving localStorage/IndexedDB).
pub(crate) fn clear_stale_webview_cache_if_build_changed(
    app_local_data_dir: &std::path::Path,
    build_stamp: &str,
) -> bool {
    let stamp_path = app_local_data_dir.join(".webview-build-stamp");
    if let Ok(existing) = std::fs::read_to_string(&stamp_path) {
        if existing.trim() == build_stamp.trim() {
            return false;
        }
    }
    let cache_dirs = [
        app_local_data_dir
            .join("EBWebView")
            .join("Default")
            .join("Cache"),
        app_local_data_dir
            .join("EBWebView")
            .join("Default")
            .join("Code Cache"),
        app_local_data_dir
            .join("EBWebView")
            .join("Default")
            .join("GPUCache"),
    ];
    for dir in &cache_dirs {
        if let Ok(meta) = std::fs::symlink_metadata(dir) {
            if !agent_gate_policy::metadata_is_symlink_or_reparse_point(&meta) && meta.is_dir() {
                let _ = std::fs::remove_dir_all(dir);
            }
        }
    }
    let _ = std::fs::create_dir_all(app_local_data_dir);
    let _ = std::fs::write(&stamp_path, build_stamp);
    true
}

#[tauri::command]
async fn set_proxy_env(config: proxy::ProxyConfig) -> Result<String, String> {
    panic_guard::run_guarded_async("set_proxy_env", async move {
        app_lock::require_unlocked_async().await?;
        let summary = proxy::apply_proxy_env(&config);
        log::info!("[proxy] live update: {summary}");
        Ok(summary)
    })
    .await
}

struct ResolvedAppPaths {
    app_data_dir: Result<std::path::PathBuf, String>,
    app_config_dir: Result<std::path::PathBuf, String>,
    app_local_data_dir: Result<std::path::PathBuf, String>,
    resource_dir: Option<std::path::PathBuf>,
}

fn init_proxy_from_app_data_dir(app_data_dir: Result<&std::path::Path, &str>) {
    if let Ok(dir) = app_data_dir {
        let store_path = dir.join("app-state.json");
        log::debug!("[proxy] reading from {}", store_path.display());
        match proxy::apply_proxy_env_from_store(&store_path) {
            Ok(summary) => log::info!("[proxy] {summary}"),
            Err(err) => {
                log::error!(
                    "[proxy] failed to load proxy config (preserving existing proxy env): {err}"
                );
            }
        }
    } else {
        log::warn!("[proxy] could not resolve app_data_dir");
    }
}

fn build_fs_scope_app_dirs(paths: &ResolvedAppPaths) -> crate::fs_scope::AppDirs {
    let fs_scope_app_data_dir = match &paths.app_data_dir {
        Ok(dir) => Some(dir.clone()),
        Err(err) => {
            log::error!("[fs_scope] failed to resolve app_data_dir during setup: {err}");
            None
        }
    };
    let fs_scope_app_config_dir = match &paths.app_config_dir {
        Ok(dir) => Some(dir.clone()),
        Err(err) => {
            log::error!("[fs_scope] failed to resolve app_config_dir during setup: {err}");
            None
        }
    };
    let fs_scope_app_local_data_dir = match &paths.app_local_data_dir {
        Ok(dir) => Some(dir.clone()),
        Err(err) => {
            log::error!("[fs_scope] failed to resolve app_local_data_dir during setup: {err}");
            None
        }
    };
    let fs_scope_user_assets_root = fs_scope_app_data_dir
        .as_ref()
        .map(|d| d.join(".niko-buddy").join("user-assets"));
    let executable_dir = match std::env::current_exe() {
        Ok(p) => p.parent().map(std::path::Path::to_path_buf),
        Err(_) => None,
    };
    crate::fs_scope::AppDirs {
        app_data_dir: fs_scope_app_data_dir,
        app_config_dir: fs_scope_app_config_dir,
        app_local_data_dir: fs_scope_app_local_data_dir,
        resource_dir: paths.resource_dir.clone(),
        executable_dir,
        user_assets_root: fs_scope_user_assets_root,
    }
}

fn init_trusted_workspaces_store(
    app_data_dir: Result<&std::path::Path, &str>,
) -> std::sync::Arc<mcp_server::trusted_workspaces::TrustedWorkspacesStore> {
    match app_data_dir {
        Ok(dir) => {
            let dir_buf = dir.to_path_buf();
            let store_path = dir_buf.join("trusted-workspaces.json");
            match mcp_server::trusted_workspaces::TrustedWorkspacesStore::load_or_new_with_protected_dirs(
                store_path,
                vec![dir_buf.clone()],
            ) {
                Ok(store) => std::sync::Arc::new(store),
                Err(e) => {
                    log::error!(
                        "[trusted-workspaces] failed to initialize store (falling back to in-memory with protected app_data_dir): {e}"
                    );
                    std::sync::Arc::new(
                        mcp_server::trusted_workspaces::TrustedWorkspacesStore::in_memory_with_protected_dirs(
                            vec![dir_buf],
                        ),
                    )
                }
            }
        }
        Err(e) => {
            log::error!(
                "[trusted-workspaces] could not resolve app_data_dir (locking store fail-closed): {e}"
            );
            std::sync::Arc::new(
                mcp_server::trusted_workspaces::TrustedWorkspacesStore::in_memory_fail_closed(
                    format!("failed to resolve app_data_dir: {e}"),
                ),
            )
        }
    }
}

fn resolve_path_result(
    res: tauri::Result<std::path::PathBuf>,
) -> Result<std::path::PathBuf, String> {
    match res {
        Ok(p) => Ok(p),
        Err(e) => Err(e.to_string()),
    }
}

struct PreparedAppSetup {
    safe_http_state: commands::safe_http::SafeHttpState,
    mcp_handle: mcp_server::McpServerHandle,
    trusted_workspaces: std::sync::Arc<mcp_server::trusted_workspaces::TrustedWorkspacesStore>,
}

fn prepare_app_setup_products(
    resolved_paths: &ResolvedAppPaths,
    mcp_startup: &mcp_server::McpStartupConfig,
) -> PreparedAppSetup {
    apply_resource_dir_hint(resolved_paths.resource_dir.as_deref());
    let app_data_ref = match &resolved_paths.app_data_dir {
        Ok(dir) => Ok(dir.as_path()),
        Err(err) => Err(err.as_str()),
    };
    // Apply user-configured global HTTP proxy by setting
    // HTTP_PROXY / HTTPS_PROXY / NO_PROXY env vars BEFORE
    // any HTTP request is made. Rust `safe_http_fetch` (and
    // updater / MCP reqwest clients) read these on construction.
    // Lives next to the resource-dir hint so the proxy applies to
    // everything: LLM, embedding, update check, deep
    // research, captioning. See src-tauri/src/proxy.rs.
    init_proxy_from_app_data_dir(app_data_ref);
    if let Ok(app_data_dir) = &resolved_paths.app_data_dir {
        commands::safe_http::init_air_gap_from_app_data_dir(app_data_dir);
    }
    if let Ok(app_local_data_dir) = &resolved_paths.app_local_data_dir {
        let stamp = current_webview_build_stamp();
        if clear_stale_webview_cache_if_build_changed(app_local_data_dir, &stamp) {
            log::info!("[webview-cache] cleared stale HTTP/code cache for build stamp {stamp}");
        }
    }
    // G1 / TASK-002：在 setup 阶段一次性初始化进程级 FsScope 应用目录边界。
    crate::fs_scope::init_app_dirs(build_fs_scope_app_dirs(resolved_paths));
    let safe_http_state = commands::safe_http::SafeHttpState::default();
    commands::safe_http::register_active_state(&safe_http_state);
    // 对外 MCP 控制面句柄：默认未启动，支持通过官方 CLI `--mcp-*` / 环境变量 `NIKO_BUDDY_MCP_*`
    // 与 `app_data_dir/mcp-server-port.json` 配置本地回环监听端口及显式自动启动。
    for warn in &mcp_startup.warnings {
        log::warn!("[mcp_server] startup config warning: {warn}");
    }
    let mcp_handle = mcp_server::McpServerHandle::default();
    let (hydrated_port, port_source) = mcp_handle
        .hydrate_from_startup_config(resolved_paths.app_data_dir.as_deref().ok(), mcp_startup);
    if port_source != mcp_server::McpPortSource::Default {
        log::info!(
            "[mcp_server] hydrated configured port 127.0.0.1:{hydrated_port} (source={})",
            port_source.as_str()
        );
    }
    // 受信任工作区根目录白名单存储（Stage 1 Lifecycle）：持久化至 app_data_dir/trusted-workspaces.json。
    let trusted_workspaces = init_trusted_workspaces_store(app_data_ref);
    crate::fs_scope::set_global_trusted_store(std::sync::Arc::clone(&trusted_workspaces));
    // #210-8: 启动阶段只读探测未注册孤儿派生索引并输出结构化诊断提示（绝不自动删用户索引）。
    if let Ok(app_local_data_dir) = &resolved_paths.app_local_data_dir {
        let mut known_roots: Vec<std::path::PathBuf> = trusted_workspaces
            .get_roots()
            .into_iter()
            .map(std::path::PathBuf::from)
            .collect();
        if let Ok(dir) = app_data_ref {
            for p in mcp_server::project_mcp_config::read_registered_project_configs(dir) {
                known_roots.push(std::path::PathBuf::from(p));
            }
            for e in mcp_server::project_mcp_config::read_registered_project_client_configs(dir) {
                known_roots.push(std::path::PathBuf::from(e.project_path));
            }
        }
        if !known_roots.is_empty() {
            if let Ok(report) =
                local_index_store::detect_orphan_project_indexes(app_local_data_dir, &known_roots)
            {
                if report.total_orphan_count > 0 {
                    log::info!(
                        "[startup-health] detected {} unregistered orphan project index dir(s) ({} bytes) under {}",
                        report.total_orphan_count,
                        report.total_orphan_bytes,
                        report.index_root
                    );
                }
            }
        }
    }
    PreparedAppSetup {
        safe_http_state,
        mcp_handle,
        trusted_workspaces,
    }
}

fn apply_resource_dir_hint(resource_dir: Option<&std::path::Path>) {
    if let Some(dir) = resource_dir {
        commands::fs::set_resource_dir_hint(dir.to_path_buf());
    }
}

fn setup_app_inner<R: tauri::Runtime>(
    app: &mut tauri::App<R>,
    on_focus: &mut dyn FnMut(&tauri::WebviewWindow<R>),
    register_remote_handle: &mut dyn FnMut(&tauri::AppHandle<R>),
) -> Result<(), Box<dyn std::error::Error>> {
    setup_app_inner_with_mcp_config(
        app,
        on_focus,
        register_remote_handle,
        mcp_server::McpStartupConfig::default(),
    )
}

fn setup_app_inner_with_mcp_config<R: tauri::Runtime>(
    app: &mut tauri::App<R>,
    on_focus: &mut dyn FnMut(&tauri::WebviewWindow<R>),
    register_remote_handle: &mut dyn FnMut(&tauri::AppHandle<R>),
    mcp_startup: mcp_server::McpStartupConfig,
) -> Result<(), Box<dyn std::error::Error>> {
    // Let the PDF extractor find the bundled pdfium dynamic
    // library via Tauri's platform-correct resource path.
    use tauri::Manager;
    if let Some(window) = app.get_webview_window("main") {
        on_focus(&window);
    }
    // #200.4: 便携模式早期目录重定向——可写时将 app_data / app_config / app_local_data 统一指向 <exe_dir>/data/。
    let portable_data_dir = commands::app_runtime_info::resolve_portable_data_dir();
    let resolved_paths = if let Some(pdir) = portable_data_dir {
        log::info!(
            "[portable] redirecting app data/config/local_data to {}",
            pdir.display()
        );
        ResolvedAppPaths {
            app_data_dir: Ok(pdir.clone()),
            app_config_dir: Ok(pdir.clone()),
            app_local_data_dir: Ok(pdir),
            resource_dir: app.path().resource_dir().ok(),
        }
    } else {
        ResolvedAppPaths {
            app_data_dir: resolve_path_result(app.path().app_data_dir()),
            app_config_dir: resolve_path_result(app.path().app_config_dir()),
            app_local_data_dir: resolve_path_result(app.path().app_local_data_dir()),
            resource_dir: app.path().resource_dir().ok(),
        }
    };
    let prepared = prepare_app_setup_products(&resolved_paths, &mcp_startup);
    // Registry of running `claude` subprocesses, keyed by the
    // frontend-generated stream id. Populated by claude_cli_spawn,
    // drained on process exit or by claude_cli_kill.
    app.manage(CanonCommandState::default());
    app.manage(commands::claude_cli::ClaudeCliState::default());
    app.manage(commands::antigravity_acp::AntigravityAcpState::default());
    app.manage(commands::antigravity_subagent::AntigravitySubagentState::default());
    app.manage(commands::codex_cli::CodexCliState::default());
    app.manage(commands::mcp_stdio::McpStdioState::default());
    app.manage(prepared.safe_http_state);
    app.manage(commands::cursor_cli::CursorProxyState::default());
    app.manage(commands::file_sync::FileSyncState::default());
    // G2a：手动 / 后台调度器状态（间隔触发 push/pull；全局开关关闭即停机）。
    app.manage(commands::sync_scheduler::SyncSchedulerState::default());
    // 架构-1：{project}/.novel/status.json 独立监听器（novel-status-changed 事件）。
    app.manage(status_watcher::StatusWatcherState::default());
    app.manage(prepared.mcp_handle);
    // MCP 控制面的 Rust⇄WebView 状态桥（待决请求表）。
    app.manage(mcp_server::state_bridge::StateBridgeState::new());
    app.manage(prepared.trusted_workspaces);
    let persisted_autostart_scope = if !mcp_startup.autostart && !mcp_startup.autostart_explicit {
        resolved_paths
            .app_data_dir
            .as_deref()
            .ok()
            .and_then(mcp_server::autostart_prefs::read_persisted_autostart_target)
    } else {
        None
    };
    if mcp_startup.autostart {
        let app_handle = app.handle().clone();
        let scope = mcp_startup.autostart_scope;
        tauri::async_runtime::spawn(async move {
            mcp_server::autostart_from_startup_config(app_handle, scope).await;
        });
    } else if let Some(scope) = persisted_autostart_scope {
        let app_handle = app.handle().clone();
        tauri::async_runtime::spawn(async move {
            mcp_server::autostart_from_startup_config(app_handle, scope).await;
        });
    }
    // D9.1：注册远程 MCP SSE/Streamable HTTP 服务端主动通知事件桥。
    register_remote_handle(app.handle());
    // 启动增量/全量向量对账由前端 src/lib/embedding.ts 经 vector_run_startup_reconcile 携带真实 project_path 触发。
    Ok(())
}

fn setup_app(app: &mut tauri::App) -> Result<(), Box<dyn std::error::Error>> {
    let mut on_focus: fn(&tauri::WebviewWindow) = reinforce_window_focus;
    setup_app_inner_with_mcp_config(
        app,
        &mut on_focus,
        &mut |handle| {
            mcp_remote_sse::set_remote_notification_app_handle(handle.clone());
        },
        mcp_server::McpStartupConfig::from_process(),
    )
}

/// 应用退出时同步中止所有后台子进程树、监听器和调度器（确保 `run()` 体积受控且无孤儿进程残留）。
fn cleanup_on_exit<R: tauri::Runtime>(app: &tauri::AppHandle<R>) {
    use tauri::Manager;
    status_watcher::stop_status_watcher(app);
    if let Some(mcp) = app.try_state::<mcp_server::McpServerHandle>() {
        mcp.stop();
    }
    if let Some(acp) = app.try_state::<commands::antigravity_acp::AntigravityAcpState>() {
        acp.stop_sync();
    }
    if let Some(claude) = app.try_state::<commands::claude_cli::ClaudeCliState>() {
        claude.stop_sync();
    }
    if let Some(subagent) =
        app.try_state::<commands::antigravity_subagent::AntigravitySubagentState>()
    {
        subagent.stop_sync();
    }
    if let Some(codex) = app.try_state::<commands::codex_cli::CodexCliState>() {
        codex.stop_sync();
    }
    if let Some(mcp_stdio) = app.try_state::<commands::mcp_stdio::McpStdioState>() {
        mcp_stdio.stop_sync();
    }
    if let Some(safe_http) = app.try_state::<commands::safe_http::SafeHttpState>() {
        safe_http.stop_sync();
    }
    if let Some(cursor) = app.try_state::<commands::cursor_cli::CursorProxyState>() {
        cursor.stop_sync();
    }
    if let Some(file_sync) = app.try_state::<commands::file_sync::FileSyncState>() {
        file_sync.stop_sync();
    }
    if let Some(scheduler) = app.try_state::<commands::sync_scheduler::SyncSchedulerState>() {
        scheduler.stop_sync();
    }
    // 退出前清理若仍为本应用写入的敏感剪贴板 Token（不误清用户后续复制内容）。
    crate::mcp_server::clipboard::clear_clipboard_if_matches_last_secret();
    // 应用退出前同步刷盘后台审计队列，确保排队中的 Allowed 审计记录在进程终止前落盘。
    crate::agent_gate::flush_gate_audit();
}

#[cfg(windows)]
fn show_startup_error_box(msg: &str) {
    use std::ffi::OsStr;
    use std::os::windows::ffi::OsStrExt;
    extern "system" {
        fn MessageBoxW(
            hwnd: *mut std::ffi::c_void,
            lp_text: *const u16,
            lp_caption: *const u16,
            u_type: u32,
        ) -> i32;
    }
    fn to_wide(s: &str) -> Vec<u16> {
        OsStr::new(s)
            .encode_wide()
            .chain(std::iter::once(0))
            .collect()
    }
    let text = to_wide(msg);
    let caption = to_wide("Niko Buddy Startup Error");
    // SAFETY: `text` and `caption` are valid NUL-terminated UTF-16 vectors
    // kept alive across the synchronous `MessageBoxW` call.
    unsafe {
        MessageBoxW(std::ptr::null_mut(), text.as_ptr(), caption.as_ptr(), 0x10);
    }
}

#[cfg(not(windows))]
fn show_startup_error_box(msg: &str) {
    // #200.15: Record startup error to log and surface native alert on macOS/Linux outside tests.
    log::error!("[startup] {msg}");
    #[cfg(all(target_os = "macos", not(test)))]
    {
        let escaped = msg.replace('\\', "\\\\").replace('"', "\\\"");
        let script =
            format!("display alert \"Niko Buddy Startup Error\" message \"{escaped}\" as critical");
        let _ = std::process::Command::new("osascript")
            .args(["-e", &script])
            .status();
    }
    #[cfg(all(target_os = "linux", not(test)))]
    {
        if std::env::var_os("DISPLAY").is_some() || std::env::var_os("WAYLAND_DISPLAY").is_some() {
            let _ = std::process::Command::new("zenity")
                .args(["--error", "--title=Niko Buddy Startup Error", "--text", msg])
                .status();
        }
    }
}

/// 注册桌面端核心 Tauri 插件（日志、窗口状态、对话框、存储与更新器）。
fn parse_log_level_filter(raw: &str) -> Option<log::LevelFilter> {
    // Support bare levels ("debug", "warn") or RUST_LOG directives ("foo=info,debug").
    for part in raw.split(',').rev() {
        let token = part.trim();
        if token.is_empty() || token.contains('=') {
            continue;
        }
        return match token.to_ascii_lowercase().as_str() {
            "off" => Some(log::LevelFilter::Off),
            "error" => Some(log::LevelFilter::Error),
            "warn" | "warning" => Some(log::LevelFilter::Warn),
            "info" => Some(log::LevelFilter::Info),
            "debug" => Some(log::LevelFilter::Debug),
            "trace" => Some(log::LevelFilter::Trace),
            _ => None,
        };
    }
    None
}

fn resolve_log_level_filter() -> log::LevelFilter {
    for var in ["QMAI_LOG_LEVEL", "RUST_LOG"] {
        if let Ok(val) = std::env::var(var) {
            if let Some(level) = parse_log_level_filter(&val) {
                return level;
            }
        }
    }
    log::LevelFilter::Info
}

/// AUD-S08: WebView 顶层导航白名单——仅允许应用自身原点、空白页以及开发态 Vite 原点，
/// 阻断外部网页或 `file:` / `javascript:` / `data:` 劫持整个 WebView 窗口。
fn is_allowed_webview_navigation(url: &tauri::Url) -> bool {
    match url.scheme() {
        "about" => url.as_str() == "about:blank",
        "tauri" => matches!(url.host_str(), Some("localhost")),
        "http" | "https" => {
            if matches!(url.host_str(), Some("tauri.localhost")) {
                return true;
            }
            #[cfg(debug_assertions)]
            {
                if url.scheme() == "http"
                    && matches!(url.host_str(), Some("localhost" | "127.0.0.1"))
                    && url.port() == Some(2420)
                {
                    return true;
                }
            }
            false
        }
        _ => false,
    }
}

fn handle_navigation_url(url: &tauri::Url) -> bool {
    let allowed = is_allowed_webview_navigation(url);
    if !allowed {
        log::warn!(
            "[navigation-guard] blocked untrusted webview navigation: scheme={} host={:?}",
            url.scheme(),
            url.host_str()
        );
    }
    allowed
}

fn navigation_guard_plugin<R: tauri::Runtime>() -> tauri::plugin::TauriPlugin<R> {
    tauri::plugin::Builder::<R, ()>::new("navigation-guard")
        .on_navigation(|_webview, url| handle_navigation_url(url))
        .build()
}

fn focus_existing_main_window<R: tauri::Runtime>(
    app: &tauri::AppHandle<R>,
    on_focus: &mut dyn FnMut(&tauri::WebviewWindow<R>),
) {
    use tauri::Manager;
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
        on_focus(&window);
    }
}

fn core_log_plugin_builder() -> tauri_plugin_log::Builder {
    let mut builder = tauri_plugin_log::Builder::new()
        .level(resolve_log_level_filter())
        .max_file_size(5 * 1024 * 1024)
        .rotation_strategy(tauri_plugin_log::RotationStrategy::KeepSome(5))
        // #200.13: 统一在落盘格式化层执行凭据脱敏，防止底层库错误日志明文滞留磁盘。
        .format(|out, message, record| {
            let raw = message.to_string();
            let redacted = commands::log_diagnostic::redact_sensitive_text(&raw);
            out.finish(format_args!(
                "[{}][{}] {}",
                record.level(),
                record.target(),
                redacted
            ));
        })
        .level_for("hyper", log::LevelFilter::Warn)
        .level_for("hyper_util", log::LevelFilter::Warn)
        .level_for("reqwest", log::LevelFilter::Warn)
        .level_for("h2", log::LevelFilter::Warn);
    // #200.4: 便携版将日志落盘至 <exe_dir>/data/logs，避免污染宿主机系统日志目录。
    if let Some(portable_dir) = commands::app_runtime_info::resolve_portable_data_dir() {
        builder = builder
            .clear_targets()
            .target(tauri_plugin_log::Target::new(
                tauri_plugin_log::TargetKind::Folder {
                    path: portable_dir.join("logs"),
                    file_name: None,
                },
            ));
    }
    builder
}

fn core_window_state_flags() -> tauri_plugin_window_state::StateFlags {
    tauri_plugin_window_state::StateFlags::all()
        .difference(tauri_plugin_window_state::StateFlags::DECORATIONS)
}

fn register_runtime_plugins<R: tauri::Runtime>(builder: tauri::Builder<R>) -> tauri::Builder<R> {
    let builder = builder
        .plugin(navigation_guard_plugin())
        .plugin(tauri_plugin_opener::init())
        // T34 sentinel hardening:
        //   - window-state: remember main window size/position across restarts.
        //     DECORATIONS 必须从恢复集里排除：插件默认 StateFlags::all() 包含它，
        //     启动时会用持久化的 decorated 值调 set_decorations()，把
        //     tauri.conf.json 的 decorations:false 覆盖回 true —— 老用户的状态文件
        //     里存的就是 decorated:true，无边框因此永远不生效。窗口装饰属于静态
        //     配置，不应被运行时状态恢复。
        .plugin(
            tauri_plugin_window_state::Builder::default()
                .with_state_flags(core_window_state_flags())
                .build(),
        )
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_store::Builder::default().build())
        // D4.3: All outbound HTTP is routed exclusively through DNS-pinned Rust
        // `safe_http_fetch`; tauri-plugin-http is intentionally NOT loaded.
        ;
    // #200.2: 仅在物理 Air-Gap 未阻断更新外联时挂载 updater 插件。
    if air_gap::assert_updater_allowed().is_ok() {
        builder.plugin(tauri_plugin_updater::Builder::new().build())
    } else {
        log::info!("[air-gap] skipping tauri_plugin_updater registration in AIR_GAP_MODE");
        builder
    }
}

fn register_core_plugins(builder: tauri::Builder<tauri::Wry>) -> tauri::Builder<tauri::Wry> {
    register_runtime_plugins(builder)
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            let mut on_focus: fn(&tauri::WebviewWindow) = reinforce_window_focus;
            focus_existing_main_window(app, &mut on_focus);
        }))
        // T34 sentinel hardening + AUD-O03 bounded rotation & env level override:
        //   - log: leveled structured logging, honoring QMAI_LOG_LEVEL / RUST_LOG,
        //     bounded to 5 MB × 5 rotated files so disk usage stays capped.
        .plugin(core_log_plugin_builder().build())
}

fn assert_startup_hard_rules_result(res: Result<(), String>) {
    if let Err(v) = res {
        panic!("[write_authority] hard rule violation at startup: {v}");
    }
}

fn assert_startup_hard_rules() {
    // G-5 / TASK-002 fail-loud 自检：写入权限矩阵的硬规则必须在启动时成立。
    // 真源边界错配属「静默数据损坏」级缺陷，不容降级运行。
    assert_startup_hard_rules_result(canon::write_authority::assert_hard_rules());
}

fn handle_window_event<R: tauri::Runtime>(window: &tauri::Window<R>, event: &tauri::WindowEvent) {
    if let tauri::WindowEvent::CloseRequested { api, .. } = event {
        #[cfg(target_os = "macos")]
        {
            let _ = window.hide();
            api.prevent_close();
        }
        // 非 macOS 平台（Windows / Linux）关闭确认统一交由前端 useUnsavedCloseGuard 单一 i18n 真源接管，
        // 避免 Rust 原生硬编码弹窗与前端未保存确认框竞争或绕过 runLifecycleFlushes()。
        #[cfg(not(target_os = "macos"))]
        {
            let _ = (window, api);
        }
    }
}

fn dispatch_run_event(
    event: &tauri::RunEvent,
    on_ready: &mut dyn FnMut(),
    on_reopen: Option<&mut dyn FnMut(bool)>,
    on_exit: &mut dyn FnMut(),
) {
    match event {
        tauri::RunEvent::Ready => on_ready(),
        #[cfg(target_os = "macos")]
        tauri::RunEvent::Reopen {
            has_visible_windows,
            ..
        } => {
            if let Some(cb) = on_reopen {
                cb(*has_visible_windows);
            }
        }
        // 架构-1：进程退出时停掉 status.json 监听线程（切项目由
        // start_status_watcher 内部先停旧后启新处理）。
        tauri::RunEvent::Exit => on_exit(),
        _ => {}
    }
    #[cfg(not(target_os = "macos"))]
    let _ = on_reopen;
}

#[cfg(any(target_os = "macos", test))]
fn handle_reopen_visibility<R: tauri::Runtime>(
    app: &tauri::AppHandle<R>,
    has_visible_windows: bool,
) {
    use tauri::Manager;
    if !has_visible_windows {
        if let Some(window) = app.get_webview_window("main") {
            let _ = window.show();
            let _ = window.set_focus();
        }
    }
}

fn handle_run_event_inner<R: tauri::Runtime>(
    app: &tauri::AppHandle<R>,
    event: tauri::RunEvent,
    on_focus: &mut dyn FnMut(&tauri::WebviewWindow<R>),
) {
    use tauri::Manager;
    let mut called = false;
    #[cfg(target_os = "macos")]
    let mut reopen_cb = |has_visible_windows| handle_reopen_visibility(app, has_visible_windows);
    #[cfg(target_os = "macos")]
    let on_reopen: Option<&mut dyn FnMut(bool)> = Some(&mut reopen_cb);
    #[cfg(not(target_os = "macos"))]
    let on_reopen: Option<&mut dyn FnMut(bool)> = None;
    dispatch_run_event(
        &event,
        &mut || {
            if !called {
                if let Some(window) = app.get_webview_window("main") {
                    called = true;
                    on_focus(&window);
                }
            }
        },
        on_reopen,
        &mut || cleanup_on_exit(app),
    );
}

fn handle_run_event(app: &tauri::AppHandle, event: tauri::RunEvent) {
    let mut on_focus: fn(&tauri::WebviewWindow) = reinforce_window_focus;
    handle_run_event_inner(app, event, &mut on_focus);
}

fn build_startup_error_message(err: &tauri::Error) -> String {
    format!("STARTUP_ERROR: Failed to launch Niko Buddy: {err}")
}

fn exit_on_build_error<T>(err: tauri::Error) -> T {
    // 启动失败时显示友好的错误信息，而非裸 panic
    let msg = build_startup_error_message(&err);
    eprintln!("{msg}");
    show_startup_error_box(&msg);
    std::process::exit(1);
}

macro_rules! app_invoke_handler {
    ($builder:expr) => {
        $builder.invoke_handler(tauri::generate_handler![
            agent_gate::confirm_gate_classify,
            agent_gate::confirm_gate_pending,
            agent_gate::confirm_gate_resolve,
            agent_gate::confirm_gate_loop_state,
            app_lock::api::app_lock_set_passphrase,
            app_lock::api::app_lock_verify,
            app_lock::api::app_lock_state,
            app_lock::api::app_lock_lock_now,
            credential_vault::api::vault_put_secret,
            credential_vault::api::vault_status,
            credential_vault::api::vault_has_any_llm_key,
            mcp_server::mcp_server_start,
            mcp_server::mcp_server_stop,
            mcp_server::mcp_server_status,
            mcp_server::mcp_server_set_port,
            mcp_server::mcp_server_token_status,
            mcp_server::mcp_server_copy_token,
            mcp_server::mcp_server_write_antigravity_config,
            mcp_server::mcp_server_inspect_antigravity_config,
            mcp_server::mcp_server_write_project_antigravity_config,
            mcp_server::project_mcp_config::mcp_server_write_project_client_mcp_config,
            mcp_server::mcp_server_get_autostart_config,
            mcp_server::mcp_server_set_autostart_config,
            mcp_server::mcp_server_get_auth_diagnostics,
            mcp_server::mcp_server_clear_auth_backoff,
            mcp_server::mcp_record_formal_commit_guard,
            mcp_server::mcp_session_grant_full,
            mcp_server::mcp_session_revoke_full,
            mcp_server::mcp_session_grant_auto,
            mcp_server::mcp_session_revoke_auto,
            mcp_server::mcp_server_rotate_token,
            mcp_server::mcp_clipper_token_status,
            mcp_server::mcp_clipper_rotate_token,
            mcp_server::mcp_clipper_get_pairing_token,
            mcp_server::mcp_clipper_allowed_extensions_get,
            mcp_server::mcp_clipper_allowed_extensions_add,
            mcp_server::mcp_clipper_allowed_extensions_remove,
            mcp_server::trusted_workspace_roots_get,
            mcp_server::trusted_workspace_roots_add,
            mcp_server::trusted_workspace_roots_remove,
            mcp_server::trusted_workspace_is_trusted,
            mcp_server::state_bridge::mcp_state_respond,
            batch_replace::api::batch_replace_preview,
            pdf_export::api::export_pdf,
            batch_replace::api::batch_replace_apply,
            mcp_remote::api::mcp_transport_get_mode,
            mcp_remote::api::mcp_transport_set_mode,
            mcp_remote::api::mcp_transport_set_server_override,
            mcp_remote::api::mcp_remote_connect,
            mcp_remote::api::mcp_remote_request,
            mcp_remote::api::mcp_remote_close,
            mcp_remote::api::mcp_remote_set_credential,
            mcp_remote::api::mcp_remote_has_credential,
            mcp_remote::api::mcp_remote_delete_credential,
            credential_vault::api::vault_get_secret,
            credential_vault::api::vault_has_secret,
            credential_vault::api::vault_delete_secret,
            snapshot_timemachine::snapshot_list_chain,
            snapshot_timemachine::snapshot_preview_point,
            snapshot_timemachine::snapshot_restore_atomic,
            commands::fs::read_file,
            commands::fs::write_file,
            commands::fs::append_file,
            commands::fs::write_file_atomic,
            commands::fs::write_files_atomic,
            commands::fs::list_directory,
            commands::fs::copy_file,
            commands::fs::copy_directory,
            commands::fs::preprocess_file,
            commands::fs::delete_file,
            commands::fs::archive_and_remove_entity_page,
            commands::fs::find_related_wiki_pages,
            commands::fs::create_directory,
            commands::fs::file_exists,
            commands::fs::path_is_directory,
            commands::fs::get_file_modified_time,
            commands::fs::get_file_size,
            commands::fs::get_file_md5,
            commands::fs::read_file_as_base64,
            commands::fs::fs_pick_open,
            commands::fs::fs_pick_save,
            commands::fs::get_executable_dir,
            commands::fs::get_resource_dir,
            commands::app_runtime_info::get_app_runtime_info,
            commands::secret_store::secret_put,
            commands::secret_store::secret_delete,
            commands::secret_store::secret_available,
            commands::skill_bundle::skill_bundle_export,
            commands::skill_bundle::skill_bundle_verify,
            commands::skill_bundle::skill_bundle_import,
            commands::skill_bundle::skill_bundle_list_installed,
            commands::skill_bundle::skill_bundle_list_trusted_publishers,
            commands::skill_bundle::skill_bundle_add_trusted_publisher,
            commands::skill_bundle::skill_bundle_revoke_trusted_publisher,
            commands::skill_bundle::skill_bundle_mark_reviewed,
            commands::skill_bundle::skill_bundle_export_declarative_skill_md,
            commands::sync_target::sync_configure,
            commands::sync_target::sync_config_read,
            commands::sync_target::sync_test,
            commands::sync_target::sync_status,
            commands::sync_target::sync_push,
            commands::sync_target::sync_pull,
            commands::sync_target::sync_conflicts,
            // G2b：批次明细 + 双改逐项 pick-and-apply（含 base 语义）。
            commands::sync_target::sync_batches,
            commands::sync_target::sync_apply_per_item_decision,
            commands::sync_scheduler::sync_scheduler_start,
            commands::sync_scheduler::sync_scheduler_stop,
            commands::sync_scheduler::sync_scheduler_status,
            commands::sync_scheduler::sync_now,
            commands::project::create_project,
            commands::project::open_project,
            commands::project::open_project_folder,
            commands::project::open_file_location,
            commands::vectorstore::vector_upsert_chunks,
            commands::vectorstore::vector_search_chunks,
            commands::vectorstore::vector_delete_page,
            commands::vectorstore::vector_count_chunks,
            commands::vectorstore::vector_legacy_row_count,
            commands::vectorstore::vector_drop_legacy,
            commands::vectorstore::vector_run_startup_reconcile,
            commands::vectorstore::vector_reconcile_pages,
            commands::vectorstore::vector_trigger_idle_compaction,
            commands::claude_cli::claude_cli_detect,
            commands::antigravity_cli::antigravity_cli_detect,
            commands::antigravity_subagent::antigravity_subagent_run,
            commands::antigravity_subagent::antigravity_subagent_cancel,
            commands::antigravity_acp::antigravity_acp_status,
            commands::antigravity_acp::antigravity_acp_connect,
            commands::antigravity_acp::antigravity_acp_disconnect,
            commands::antigravity_acp::antigravity_acp_authenticate,
            commands::antigravity_acp::antigravity_acp_new_session,
            commands::antigravity_acp::antigravity_acp_load_session,
            commands::antigravity_acp::antigravity_acp_prompt,
            commands::antigravity_acp::antigravity_acp_cancel,
            commands::antigravity_acp::antigravity_acp_set_config_option,
            commands::antigravity_acp::antigravity_acp_set_mode,
            commands::antigravity_acp::antigravity_acp_list_sessions,
            commands::antigravity_acp::antigravity_acp_fork_session,
            commands::antigravity_acp::antigravity_acp_ecosystem_info,
            commands::antigravity_acp::antigravity_acp_respond_permission,
            commands::antigravity_acp::antigravity_acp_switch_slot,
            commands::writer_plugin::writer_plugin_status,
            commands::writer_plugin::writer_plugin_sync_project,
            commands::writer_plugin::writer_plugin_install_global,
            commands::claude_cli::claude_cli_spawn,
            commands::claude_cli::claude_cli_kill,
            commands::claude_cli::claude_cli_terminate,
            commands::codex_cli::codex_cli_detect,
            commands::codex_cli::codex_cli_spawn,
            commands::codex_cli::codex_cli_kill,
            commands::mcp_stdio::mcp_stdio_spawn,
            commands::mcp_stdio::mcp_stdio_register,
            commands::mcp_stdio::mcp_stdio_unregister,
            commands::mcp_stdio::mcp_stdio_list_registered,
            commands::mcp_stdio::mcp_stdio_write,
            commands::mcp_stdio::mcp_stdio_read,
            commands::mcp_stdio::mcp_stdio_cancel_read,
            commands::mcp_stdio::mcp_stdio_request,
            commands::mcp_stdio::mcp_stdio_cancel_request,
            commands::mcp_stdio::mcp_stdio_kill,
            commands::cursor_cli::cursor_cli_detect,
            commands::cursor_cli::cursor_proxy_ensure,
            commands::cursor_cli::cursor_proxy_status,
            commands::cursor_cli::cursor_proxy_stop,
            commands::exemplar_commands::mark_style_exemplar,
            commands::exemplar_commands::load_style_exemplars,
            commands::exemplar_commands::delete_style_exemplar,
            commands::file_sync::start_project_file_watcher,
            commands::file_sync::stop_project_file_watcher,
            commands::file_sync::rescan_project_files,
            commands::file_sync::retry_file_change_task,
            commands::file_sync::ignore_file_change_task,
            commands::backup::export_backup,
            commands::backup::import_backup,
            commands::backup::cancel_backup,
            set_proxy_env,
            updater_assert_allowed,
            // T34c：项目级备份/恢复/导出（status.json + drafts + canon LanceDB 快照）
            canon::export::canon_export_project,
            canon::export::canon_restore_project,
            canon::export::canon_verify_export,
            canon::export::canon_auto_backup,
            commands::crypto::get_device_fingerprint_cmd,
            commands::crypto::get_device_key_material_v2_cmd,
            commands::crypto::dpapi_is_supported_cmd,
            commands::crypto::dpapi_encrypt_secret_cmd,
            commands::crypto::dpapi_decrypt_secret_cmd,
            commands::power::acquire_wake_lock,
            commands::power::release_wake_lock,
            commands::docx_export::export_novel_docx,
            commands::epub_export::export_novel_epub,
            commands::log_diagnostic::log_diagnostic,
            commands::log_diagnostic::get_recent_diagnostic_logs,
            // T13 canon 数据面 IPC 命令（TASK-P1-08 / T13 增强）
            canon::commands::canon_query,
            canon::commands::canon_query_batch,
            canon::commands::canon_facts_known_by,
            canon::commands::canon_ingest_episode,
            canon::commands::canon_supersede_edges,
            canon::commands::canon_query_episodes,
            canon::commands::canon_get_revision,
            canon::commands::canon_save_divergence_trace,
            canon::commands::canon_load_divergence_trace,
            canon::commands::canon_search,
            canon::commands::canon_rerank_local,
            canon::commands::canon_upsert_entities,
            canon::commands::canon_retract_transaction,
            commands::web_fetch::safe_fetch_web_page,
            commands::safe_http::safe_http_fetch,
            commands::safe_http::safe_http_cancel,
            commands::safe_http::set_air_gap_mode,
            commands::safe_http::get_air_gap_mode,
            air_gap::air_gap_get_status,
            air_gap::air_gap_set_mode,
            commands::reference_pack::reference_pack_inspect,
            commands::reference_pack::reference_pack_search,
            commands::wiki_fts::wiki_fts_rebuild,
            commands::wiki_fts::wiki_fts_upsert,
            commands::wiki_fts::wiki_fts_delete,
            commands::wiki_fts::wiki_fts_search,
            commands::wiki_fts::wiki_fts_stats,
            commands::wiki_fts_kg_refs::wiki_upsert_chunk_kg_refs,
            commands::wiki_fts_kg_refs::wiki_preview_delete_chunk_kg_refs,
            commands::workspace_safety::crash_recovery_write,
            commands::workspace_safety::crash_recovery_list,
            commands::workspace_safety::crash_recovery_clear,
            commands::workspace_safety::scan_cloud_conflict_copies,
            text_chunk_simd::chunk_texts_simd_batch,
        ])
    };
}

fn register_app_commands<R: tauri::Runtime>(builder: tauri::Builder<R>) -> tauri::Builder<R> {
    app_invoke_handler!(builder)
}

#[doc(hidden)]
pub fn register_app_commands_for_test<R: tauri::Runtime>(
    builder: tauri::Builder<R>,
) -> tauri::Builder<R> {
    register_app_commands(builder)
}

#[doc(hidden)]
pub fn setup_app_for_test<R: tauri::Runtime>(
    app: &mut tauri::App<R>,
) -> Result<(), Box<dyn std::error::Error>> {
    setup_app_inner(app, &mut |_| {}, &mut |_| {})
}

#[doc(hidden)]
pub fn cleanup_on_exit_for_test<R: tauri::Runtime>(app: &tauri::AppHandle<R>) {
    cleanup_on_exit(app);
}

#[doc(hidden)]
pub fn register_fs_scope_root_for_test(root: &std::path::Path) -> Result<(), String> {
    crate::fs_scope::init_app_dirs(crate::fs_scope::AppDirs::default());
    crate::fs_scope::register_project_root(root)
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    panic_guard::install_global_panic_hook();
    assert_startup_hard_rules();
    let builder = register_core_plugins(tauri::Builder::default());

    // MCP Bridge（受控测试控制面）：经 WebSocket 9223 暴露 webview 控制+IPC monitor,
    // 供 GATE-I3 真链路验收驱动真实 webview。
    // 仅 feature=mcp-test 编译(dev/release-test 显式开启);Production release 无此
    // feature→optional dep 不进二进制,测试控制面物理不可启用,最小攻击面。
    #[cfg(feature = "mcp-test")]
    let builder = builder.plugin(tauri_plugin_mcp_bridge::init_with_config(
        tauri_plugin_mcp_bridge::Config::localhost_only(),
    ));

    let builder = builder.setup(setup_app);
    register_app_commands(builder)
        .on_window_event(handle_window_event)
        .build(tauri::generate_context!())
        .unwrap_or_else(exit_on_build_error)
        .run(handle_run_event);
}

#[cfg(test)]
#[path = "tauri_test_harness_tests.rs"]
pub(crate) mod tauri_test_harness;

#[cfg(test)]
#[path = "lib_tests.rs"]
mod lib_tests;

#[cfg(test)]
#[path = "lib_w3c3_tests.rs"]
mod w3c3_tests;

#[cfg(test)]
#[path = "lib_w3c5_tests.rs"]
mod w3c5_tests;
