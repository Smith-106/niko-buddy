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

/// 使用默认 `noop_assets` 构造一个 `MockRuntime` `App`（由调用方传入 `invoke_handler` 与 `.manage(...)`）。
pub(crate) fn build_mock_app<F>(configure: F) -> (App<MockRuntime>, WebviewWindow<MockRuntime>)
where
    F: FnOnce(tauri::Builder<MockRuntime>) -> tauri::Builder<MockRuntime>,
{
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
