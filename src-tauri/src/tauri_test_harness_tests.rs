//! 共享 Tauri `MockRuntime` IPC 测试底座（仅 `#[cfg(test)]` 编译）。
//!
//! 注意：`tauri::test::get_ipc_response` 通过 `std::sync::mpsc::sync_channel::recv()`
//! 同步等待异步命令回包；务必在同步 `#[test]` 线程（或 `spawn_blocking` 内）调用，
//! 切勿在单线程 `#[tokio::test]` 执行器线程上直接调用。

#![allow(dead_code)]

use serde_json::Value;
use tauri::ipc::{CallbackFn, InvokeBody, InvokeResponseBody};
use tauri::test::{
    get_ipc_response, mock_builder, mock_context, noop_assets, MockRuntime, INVOKE_KEY,
};
use tauri::webview::InvokeRequest;
use tauri::{App, WebviewWindow, WebviewWindowBuilder};

/// 返回当前平台对应的 Tauri Mock IPC 原点 URL。
pub(crate) fn mock_origin() -> tauri::Url {
    #[cfg(any(windows, target_os = "android"))]
    const ORIGIN: &str = "http://tauri.localhost";
    #[cfg(not(any(windows, target_os = "android")))]
    const ORIGIN: &str = "tauri://localhost";
    ORIGIN.parse().expect("valid mock origin url")
}

/// 从已构建的 Mock `App` 创建（或获取）默认 `"main"` `WebviewWindow`。
pub(crate) fn ensure_main_window(app: &App<MockRuntime>) -> WebviewWindow<MockRuntime> {
    use tauri::Manager;
    if let Some(win) = app.get_webview_window("main") {
        win
    } else {
        WebviewWindowBuilder::new(app, "main", Default::default())
            .build()
            .expect("build mock main webview window")
    }
}

struct DiscardWrite;

impl std::fmt::Write for DiscardWrite {
    fn write_str(&mut self, _s: &str) -> std::fmt::Result {
        Ok(())
    }
}

struct SilentTestLogger;

impl log::Log for SilentTestLogger {
    fn enabled(&self, metadata: &log::Metadata<'_>) -> bool {
        metadata.target().starts_with("niko_buddy")
    }

    fn log(&self, record: &log::Record<'_>) {
        if self.enabled(record.metadata()) {
            let mut sink = DiscardWrite;
            let _ = std::fmt::Write::write_fmt(&mut sink, *record.args());
        }
    }

    fn flush(&self) {}
}

static SILENT_TEST_LOGGER: SilentTestLogger = SilentTestLogger;
static SILENT_LOGGER_ONCE: std::sync::Once = std::sync::Once::new();

/// 注册进程级静默测试日志接收器，仅放行 `niko_buddy` 目标以零开销覆盖 `log::*!` 格式化分支。
pub(crate) fn ensure_test_logger() {
    SILENT_LOGGER_ONCE.call_once(|| {
        if log::set_logger(&SILENT_TEST_LOGGER).is_ok() {
            log::set_max_level(log::LevelFilter::Trace);
        }
    });
}

/// 构造隔离到 `tempfile::TempDir` 的 `MockRuntime` `App`，强制将 Tauri
/// `app_directories_override` 指向临时目录，杜绝单元测试向用户真实 `%LOCALAPPDATA%` /
/// `%APPDATA%` 写入持久化脏目录并在 `TempDir::drop` 时自动清理（Issue #210-7）。
pub(crate) fn build_isolated_mock_app<F>(
    label: &str,
    configure: F,
) -> (tempfile::TempDir, App<MockRuntime>)
where
    F: FnOnce(tauri::Builder<MockRuntime>) -> tauri::Builder<MockRuntime>,
{
    ensure_test_logger();
    let temp_dir = tempfile::Builder::new()
        .prefix(&format!("niko-mock-{label}-"))
        .tempdir()
        .expect("create isolated temp dir for mock tauri app");
    let mut ctx = mock_context(noop_assets());
    ctx.config_mut().identifier = format!(
        "com.nikobuddy.test.{label}.{}",
        uuid::Uuid::new_v4().simple()
    );
    ctx.config_mut().app.app_directories_override = Some(
        tauri::utils::config::AppDirectoriesOverride::Root(temp_dir.path().to_path_buf()),
    );
    let app = configure(mock_builder())
        .build(ctx)
        .expect("build isolated mock tauri app");
    (temp_dir, app)
}

/// 使用默认 `noop_assets` 构造一个 `MockRuntime` `App`（由调用方传入 `invoke_handler` 与 `.manage(...)`）。
pub(crate) fn build_mock_app<F>(configure: F) -> (App<MockRuntime>, WebviewWindow<MockRuntime>)
where
    F: FnOnce(tauri::Builder<MockRuntime>) -> tauri::Builder<MockRuntime>,
{
    ensure_test_logger();
    let app = configure(mock_builder())
        .build(mock_context(noop_assets()))
        .expect("build mock tauri app");
    let win = ensure_main_window(&app);
    (app, win)
}

/// 端到端分发一条 Tauri IPC 命令并返回原始 `InvokeResponseBody`。
pub(crate) fn invoke_ipc_raw(
    webview: &WebviewWindow<MockRuntime>,
    cmd: &str,
    body: Value,
) -> Result<InvokeResponseBody, Value> {
    get_ipc_response(
        webview,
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

/// 端到端分发一条 Tauri IPC 命令并将成功返回值反序列化为 `serde_json::Value`。
pub(crate) fn invoke_ipc_json(
    webview: &WebviewWindow<MockRuntime>,
    cmd: &str,
    body: Value,
) -> Result<Value, Value> {
    invoke_ipc_raw(webview, cmd, body).map(|resp| {
        resp.deserialize::<Value>()
            .expect("deserialize ipc response as json")
    })
}

/// 复用 `agent_gate::GATE_TEST_LOCK` 串行化共享全局状态（如 app_lock/fs_scope）的 Mock IPC 测试。
pub(crate) fn global_test_serial() -> tokio::sync::MutexGuard<'static, ()> {
    crate::agent_gate::gate_test_serial()
}

/// 与 `global_test_serial` 配合的异步守卫。
#[allow(dead_code)]
pub(crate) async fn global_test_serial_async() -> tokio::sync::MutexGuard<'static, ()> {
    crate::agent_gate::gate_test_serial_async().await
}

/// 构造不含外部 CLI（agy/claude/codex/cursor-api-proxy/npx）的最小系统 `PATH`，
/// 避免测试清空 `PATH` 时与并发运行的子进程测试产生 `ENOENT` 竞态。
pub(crate) fn minimal_system_path_for_test() -> std::ffi::OsString {
    static MINIMAL_PATH: std::sync::OnceLock<std::ffi::OsString> = std::sync::OnceLock::new();
    MINIMAL_PATH
        .get_or_init(|| {
            #[cfg(windows)]
            {
                let root = std::env::var_os("SystemRoot")
                    .or_else(|| std::env::var_os("WINDIR"))
                    .map(std::path::PathBuf::from)
                    .unwrap_or_else(|| std::path::PathBuf::from(r"C:\Windows"));
                let sys32 = root.join("System32");
                let ps_dir = sys32.join("WindowsPowerShell").join("v1.0");
                std::env::join_paths([&sys32, &ps_dir]).unwrap_or_else(|_| sys32.into_os_string())
            }
            #[cfg(not(windows))]
            {
                let bin_dir = std::env::temp_dir()
                    .join(format!("nb-test-min-sys-bin-{}", std::process::id()));
                let _ = std::fs::create_dir_all(&bin_dir);
                let tools = [
                    "sh", "sleep", "cat", "mkfifo", "echo", "true", "false", "env", "printf",
                    "awk", "sed", "head", "tail", "wc", "grep", "cut", "tr", "dd", "whoami",
                    "hostname", "id", "uname", "ls", "rm", "mkdir", "cp", "mv", "chmod", "touch",
                    "pwd", "basename", "dirname", "kill", "ps",
                ];
                for tool in tools {
                    let dst = bin_dir.join(tool);
                    if std::fs::symlink_metadata(&dst).is_ok() {
                        continue;
                    }
                    for dir in ["/bin", "/usr/bin"] {
                        let candidate = std::path::Path::new(dir).join(tool);
                        if candidate.exists() {
                            let _ = std::os::unix::fs::symlink(&candidate, &dst);
                            break;
                        }
                    }
                }
                if let Ok(rustc) = which::which("rustc") {
                    let dst = bin_dir.join("rustc");
                    if std::fs::symlink_metadata(&dst).is_err() {
                        let _ = std::os::unix::fs::symlink(rustc, dst);
                    }
                }
                bin_dir.into_os_string()
            }
        })
        .clone()
}

#[test]
fn issue_210_7_isolated_mock_app_redirects_all_app_dirs_into_tempdir_and_cleans_on_drop() {
    use tauri::Manager;
    let tracked_root: std::path::PathBuf;
    {
        let (temp_dir, app) = build_isolated_mock_app("harness-iso", |b| b);
        tracked_root = temp_dir.path().to_path_buf();
        let data_dir = app.path().app_data_dir().expect("app_data_dir");
        let local_data_dir = app.path().app_local_data_dir().expect("app_local_data_dir");
        assert!(
            data_dir.starts_with(&tracked_root),
            "app_data_dir ({}) must be isolated under TempDir ({})",
            data_dir.display(),
            tracked_root.display()
        );
        assert!(
            local_data_dir.starts_with(&tracked_root),
            "app_local_data_dir ({}) must be isolated under TempDir ({})",
            local_data_dir.display(),
            tracked_root.display()
        );
        std::fs::create_dir_all(&data_dir).expect("create isolated app_data_dir");
        std::fs::write(data_dir.join("probe.json"), b"{}").expect("write probe");
    }
    assert!(
        !tracked_root.exists(),
        "isolated TempDir root ({}) must be removed on drop",
        tracked_root.display()
    );
}
