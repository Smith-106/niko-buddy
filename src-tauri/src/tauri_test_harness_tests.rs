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
