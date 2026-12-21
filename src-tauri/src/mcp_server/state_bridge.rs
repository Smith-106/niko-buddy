//! Rust ⇄ WebView 状态桥（方案 `d23eb1df` P0，只读）。
//!
//! ## 为什么需要它
//!
//! 20 个设置键只活在 WebView 的 `localStorage` 里，Rust 进程读不到；而 MCP 服务端
//! 在 Rust 侧。因此需要一次跨进程往返：Rust `emit` 请求事件，前端处理后用
//! `invoke` 把结果回传给命令 [`mcp_state_respond`]。
//!
//! ## 为什么回传走命令而不是再 emit 一个事件
//!
//! 命令有返回值，前端能立即知道 Rust 是否还在等；事件监听器则依赖注册顺序，
//! 而且失败时没有回执。用命令让「前端已卸载」这类状况立刻暴露为 invoke 失败。
//!
//! ## 超时
//!
//! 15 秒。超时返回 `Err`——**绝不**返回 `Ok(None)`：把"读不到"伪装成"没有值"
//! 会让上层（以及最终的外部 Agent）得出错误结论。

use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde::{Deserialize, Serialize};
use serde_json::Value;
use tauri::{AppHandle, Emitter};

use crate::err_ctx::lock_recover;

/// Rust → WebView 的请求事件名（与 `src/lib/mcp/state-bridge.ts` 必须一致）。
pub const REQUEST_EVENT: &str = "mcp:state-request";
/// 桥请求默认超时（15 秒）。
///
/// 前端已挂载时正常往返在毫秒级；这个超时不是延迟预算，而是"前端卡死时请求不能永远挂着"的兜底。
///
/// 取 15s 而不是随手定的 5s：前端在主线程繁忙时（应用刚启动正在打开项目、
/// 大章节读写）响应会被推迟，而 MCP 调用方多等 10s 的代价远小于一次假失败。
///
/// 已知局限：如果前端在请求待决期间整页重载，这次请求会直接丢失，
/// 无论超时多长都只能等到超时。这是设计上的已知代价（重载即重建监听器），
/// 不在超时值上调优就能解决的范围内。
pub const DEFAULT_TIMEOUT: Duration = Duration::from_secs(15);

/// 前端状态桥在 `activeProjectPath != expectedProjectPath` 时返回的哨兵错误前缀（跨批次 Contract C）。
pub(crate) const PROJECT_DRIFT_ERROR_PREFIX: &str = "__MCP_BRIDGE_PROJECT_DRIFT__:";

/// 桥请求（发往前端的载荷）。
#[derive(Debug, Clone, Serialize)]
pub struct StateRequestPayload {
    pub id: String,
    pub op: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub key: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub offset: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub limit: Option<u64>,
    /// `set` 用：待写入的值（任意 JSON）。
    #[serde(skip_serializing_if = "Option::is_none")]
    pub value: Option<Value>,
    /// 项目动作用：原样透传的参数对象（桥不解释，各 op 自行校验）。
    #[serde(skip_serializing_if = "Option::is_none")]
    pub params: Option<Value>,
    /// 单往返项目漂移预期路径：前端校验激活项目不一致时拒执行目标 op 并回传漂移哨兵错误。
    #[serde(
        rename = "expectedProjectPath",
        skip_serializing_if = "Option::is_none"
    )]
    pub expected_project_path: Option<String>,
}

/// 一次桥查询的参数。
///
/// 用结构体而不是一串可选参数：`project-state` / `chapter-*` 是**不同形状**的请求
/// （不是键值对），继续加位置参数会让调用点变成一串 `None, None, Some(..)`。
#[derive(Debug, Clone, Default)]
pub struct StateQuery {
    pub op: String,
    pub key: Option<String>,
    pub path: Option<String>,
    pub offset: Option<u64>,
    pub limit: Option<u64>,
    pub value: Option<Value>,
    pub params: Option<Value>,
    pub expected_project_path: Option<String>,
}

impl StateQuery {
    pub fn new(op: &str) -> Self {
        Self {
            op: op.to_string(),
            ..Default::default()
        }
    }

    /// `get` 类查询：带一个键。
    pub fn with_key(op: &str, key: &str) -> Self {
        Self {
            key: Some(key.to_string()),
            ..Self::new(op)
        }
    }

    /// `chapter-read` 类查询：带章节选择器。
    pub fn with_path(op: &str, path: &str) -> Self {
        Self {
            path: Some(path.to_string()),
            ..Self::new(op)
        }
    }

    pub fn with_window(mut self, offset: Option<u64>, limit: Option<u64>) -> Self {
        self.offset = offset;
        self.limit = limit;
        self
    }

    /// `set` 查询：带待写入的值。
    pub fn with_value(mut self, value: Value) -> Self {
        self.value = Some(value);
        self
    }

    /// 项目动作查询：带参数对象。
    pub fn with_params(mut self, params: Value) -> Self {
        self.params = Some(params);
        self
    }

    /// 附带单往返项目漂移预期路径（跨批次 Contract C）。
    pub fn with_expected_project_path(mut self, path: impl Into<String>) -> Self {
        self.expected_project_path = Some(path.into());
        self
    }
}

/// 前端回传的结果。
#[derive(Debug, Clone, Deserialize)]
pub struct BridgeOutcome {
    pub ok: bool,
    #[serde(default)]
    pub value: Option<Value>,
    #[serde(default)]
    pub error: Option<String>,
}

impl BridgeOutcome {
    fn into_result(self) -> Result<Value, String> {
        if self.ok {
            Ok(self.value.unwrap_or(Value::Null))
        } else {
            Err(self
                .error
                .unwrap_or_else(|| "前端返回失败但未给出原因".to_string()))
        }
    }
}

/// 校验桥接响应为 JSON 对象且指定字段为非空字符串（DEF-W2-025 fail-closed 守卫，
/// 防止 `ok: true, value: None` 折算出的 `Value::Null` 或缺失/非字符串字段静默绕过校验）。
pub(crate) fn require_non_empty_string_field<'a>(
    value: &'a Value,
    field: &str,
) -> Result<&'a str, String> {
    let obj = value
        .as_object()
        .ok_or_else(|| format!("状态桥响应不是 JSON 对象（缺少字段 `{field}`）"))?;
    let raw = obj
        .get(field)
        .and_then(Value::as_str)
        .ok_or_else(|| format!("状态桥响应缺少字符串字段 `{field}`"))?;
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(format!("状态桥响应字段 `{field}` 不能为空字符串"));
    }
    Ok(trimmed)
}

/// 待决请求表：`id → oneshot 发送端`。
///
/// 状态桥待决请求表上限，防止慢前端或并发突发导致内存无限增长。
const MAX_PENDING_BRIDGE_REQUESTS: usize = 128;

/// RAII 守卫：当 `request_with` Future 在挂起期间被取消/丢弃时立即清理待决槽位。
struct PendingBridgeWaiterGuard<'a> {
    bridge: &'a StateBridgeState,
    id: String,
    armed: bool,
}

impl<'a> PendingBridgeWaiterGuard<'a> {
    fn new(bridge: &'a StateBridgeState, id: String) -> Self {
        Self {
            bridge,
            id,
            armed: true,
        }
    }

    fn disarm(&mut self) {
        self.armed = false;
    }
}

impl Drop for PendingBridgeWaiterGuard<'_> {
    fn drop(&mut self) {
        if self.armed {
            self.bridge.forget(&self.id);
        }
    }
}

/// 内部用 `Arc` 包裹：`ToolContext` 需要把桥句柄带进每个工具，克隆必须是
/// **共享同一张表**而不是复制一张——否则工具 resolve 的是另一份表，响应永远
/// 落不到等待者手里。
#[derive(Clone, Default)]
pub struct StateBridgeState {
    pending: Arc<Mutex<HashMap<String, tokio::sync::oneshot::Sender<BridgeOutcome>>>>,
    /// 超时可覆盖（测试用短超时，生产用 [`DEFAULT_TIMEOUT`]）。
    timeout: Option<Duration>,
}

impl StateBridgeState {
    /// 生产用默认超时。
    pub fn new() -> Self {
        Self::default()
    }

    /// 指定超时（仅测试使用）。
    pub fn with_timeout(timeout: Duration) -> Self {
        Self {
            pending: Arc::new(Mutex::new(HashMap::new())),
            timeout: Some(timeout),
        }
    }

    fn timeout(&self) -> Duration {
        self.timeout.unwrap_or(DEFAULT_TIMEOUT)
    }

    /// 前端回传响应。返回 `true` 表示该 `id` 确实在等（迟到/重复响应返回 `false`）。
    pub fn resolve(&self, id: &str, outcome: BridgeOutcome) -> bool {
        let sender = {
            let mut guard = lock_recover(&self.pending);
            guard.remove(id)
        };
        match sender {
            Some(tx) => tx.send(outcome).is_ok(),
            None => false,
        }
    }

    /// 发起一次请求并等待响应。
    ///
    /// `emit` 抽成闭包是为了可测：测试里直接用闭包模拟前端回传，不需要真实 AppHandle。
    /// 若 `emit` 返回 `Err`，立即清理待决表并 fail-fast，避免无谓阻塞 15s 超时。
    pub async fn request_with<F>(&self, emit: F, query: StateQuery) -> Result<Value, String>
    where
        F: FnOnce(StateRequestPayload) -> Result<(), String>,
    {
        let id = uuid::Uuid::new_v4().to_string();
        let op = query.op.clone();
        let (tx, rx) = tokio::sync::oneshot::channel();
        {
            let mut guard = lock_recover(&self.pending);
            if guard.len() >= MAX_PENDING_BRIDGE_REQUESTS {
                return Err(format!(
                    "状态桥待决请求已满（上限 {MAX_PENDING_BRIDGE_REQUESTS}，op={op}），拒绝新请求"
                ));
            }
            guard.insert(id.clone(), tx);
        }
        let mut waiter_guard = PendingBridgeWaiterGuard::new(self, id.clone());

        if let Err(emit_err) = emit(StateRequestPayload {
            id,
            op: query.op,
            key: query.key,
            path: query.path,
            offset: query.offset,
            limit: query.limit,
            value: query.value,
            params: query.params,
            expected_project_path: query.expected_project_path,
        }) {
            return Err(format!("状态桥事件发送失败（op={op}）：{emit_err}"));
        }

        let timeout = self.timeout();
        match tokio::time::timeout(timeout, rx).await {
            Ok(Ok(outcome)) => {
                // resolve() 已移除待决条目，解除 RAII 守卫避免冗余加锁。
                waiter_guard.disarm();
                outcome.into_result()
            }
            Ok(Err(_)) => {
                // 发送端被 drop：由 waiter_guard 在退出时兜底清理 pending。
                Err(format!("状态桥请求被丢弃（op={op}）"))
            }
            Err(_) => Err(format!(
                "状态桥超时（{}s，op={op}）：前端未响应。常见原因：应用刚启动主线程繁忙、\
                 前端未挂载，或状态桥监听器未安装（非 Tauri 环境）",
                timeout.as_secs()
            )),
        }
    }

    /// 从待决表里移除（超时/取消后的清理，避免 id 泄漏）。
    fn forget(&self, id: &str) {
        let mut guard = lock_recover(&self.pending);
        guard.remove(id);
    }

    /// 当前待决请求数（测试与诊断用）。
    pub fn pending_count(&self) -> usize {
        lock_recover(&self.pending).len()
    }
}

/// 运行时无关的状态桥事件发射钩子（供 `Wry`、`MockRuntime` 与无头单测共用）。
pub type BridgeEmitter = Arc<dyn Fn(&str, Value) -> Result<(), String> + Send + Sync>;

/// 经运行时无关的事件发射钩子发起一次状态桥请求。
pub async fn request_with_emitter(
    emitter: BridgeEmitter,
    bridge: &StateBridgeState,
    query: StateQuery,
) -> Result<Value, String> {
    bridge
        .request_with(
            move |payload| {
                let value = serde_json::to_value(&payload).map_err(|e| e.to_string())?;
                emitter(REQUEST_EVENT, value)
            },
            query,
        )
        .await
}

/// 发起一次请求（生产入口，泛化支持 `Wry` 与 `MockRuntime`）。
pub async fn request<R: tauri::Runtime>(
    app: &AppHandle<R>,
    bridge: &StateBridgeState,
    query: StateQuery,
) -> Result<Value, String> {
    let app = app.clone();
    let emitter: BridgeEmitter = Arc::new(move |event, payload| {
        app.emit(event, payload).map_err(|e| {
            log::warn!("[mcp_server] emit {event} failed: {e}");
            e.to_string()
        })
    });
    request_with_emitter(emitter, bridge, query).await
}

/// 前端回传响应的命令。
#[tauri::command]
pub async fn mcp_state_respond(
    bridge: tauri::State<'_, StateBridgeState>,
    id: String,
    ok: bool,
    value: Option<Value>,
    error: Option<String>,
) -> Result<bool, String> {
    crate::panic_guard::run_guarded_async("mcp_state_respond", async move {
        crate::app_lock::require_unlocked_async().await?;
        Ok(bridge.resolve(&id, BridgeOutcome { ok, value, error }))
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[tokio::test]
    async fn resolves_matching_id() {
        let bridge = std::sync::Arc::new(StateBridgeState::new());
        let b2 = bridge.clone();
        let handle = tokio::spawn(async move {
            bridge
                .request_with(
                    move |payload| {
                        // 模拟前端：收到请求后立刻按 id 回传。
                        let b = b2.clone();
                        tokio::spawn(async move {
                            tokio::time::sleep(Duration::from_millis(10)).await;
                            b.resolve(
                                &payload.id,
                                BridgeOutcome {
                                    ok: true,
                                    value: Some(json!({"v": 42})),
                                    error: None,
                                },
                            );
                        });
                        Ok(())
                    },
                    StateQuery::with_key("get", "k"),
                )
                .await
        });
        let out = handle.await.expect("join").expect("ok");
        assert_eq!(out["v"], 42);
    }

    #[tokio::test]
    async fn times_out_with_explicit_error() {
        // 前端从不回传：必须返回 Err，而不是 Ok(None)。
        let bridge = StateBridgeState::with_timeout(Duration::from_millis(50));
        let err = bridge
            .request_with(|_payload| Ok(()), StateQuery::with_key("get", "k"))
            .await
            .expect_err("must time out");
        assert!(err.contains("超时"), "错误信息要能指向真实原因: {err}");
        assert_eq!(
            bridge.pending_count(),
            0,
            "超时后必须清理待决表，避免 id 泄漏"
        );
    }

    #[tokio::test]
    async fn emit_failure_fails_fast_and_forgets_pending_entry() {
        let bridge = StateBridgeState::with_timeout(Duration::from_secs(15));
        let started = std::time::Instant::now();
        let err = bridge
            .request_with(
                |_payload| Err("webview detached".to_string()),
                StateQuery::with_key("get", "k"),
            )
            .await
            .expect_err("emit failure must fail fast");
        assert!(
            started.elapsed() < Duration::from_secs(1),
            "emit 失败必须立刻返回，不得卡住 15s 超时"
        );
        assert!(err.contains("状态桥事件发送失败"), "{err}");
        assert!(err.contains("webview detached"), "{err}");
        assert_eq!(bridge.pending_count(), 0, "emit 失败后必须清理待决表");
    }

    #[test]
    fn expected_project_path_serializes_camel_case_and_omits_when_none() {
        let query = StateQuery::new("chapter-read").with_expected_project_path("C:/Work/BookA");
        assert_eq!(
            query.expected_project_path.as_deref(),
            Some("C:/Work/BookA")
        );

        let with_expected = StateRequestPayload {
            id: "req-1".to_string(),
            op: query.op,
            key: query.key,
            path: query.path,
            offset: query.offset,
            limit: query.limit,
            value: query.value,
            params: query.params,
            expected_project_path: query.expected_project_path,
        };
        let encoded = serde_json::to_value(&with_expected).expect("serialize payload");
        assert_eq!(encoded["expectedProjectPath"], "C:/Work/BookA");
        assert!(encoded.get("expected_project_path").is_none());

        let without_expected = StateRequestPayload {
            expected_project_path: None,
            ..with_expected
        };
        let encoded_none = serde_json::to_value(&without_expected).expect("serialize payload");
        assert!(encoded_none.get("expectedProjectPath").is_none());
    }

    #[tokio::test]
    async fn resolve_unknown_id_is_false() {
        let bridge = StateBridgeState::new();
        assert!(!bridge.resolve(
            "never-issued",
            BridgeOutcome {
                ok: true,
                value: None,
                error: None,
            }
        ));
    }

    #[tokio::test]
    async fn error_outcome_surfaces_message() {
        let bridge = std::sync::Arc::new(StateBridgeState::new());
        let b2 = bridge.clone();
        let out = bridge
            .request_with(
                move |payload| {
                    let b = b2.clone();
                    tokio::spawn(async move {
                        b.resolve(
                            &payload.id,
                            BridgeOutcome {
                                ok: false,
                                value: None,
                                error: Some("键未登记，拒绝访问: x".into()),
                            },
                        );
                    });
                    Ok(())
                },
                StateQuery::with_key("get", "x"),
            )
            .await;
        assert_eq!(out.expect_err("must be err"), "键未登记，拒绝访问: x");
    }

    #[tokio::test]
    async fn concurrent_requests_do_not_cross_talk() {
        let bridge = std::sync::Arc::new(StateBridgeState::new());
        let mut handles = Vec::new();
        for i in 0..5 {
            let b = bridge.clone();
            handles.push(tokio::spawn(async move {
                // 先克隆一份给闭包，否则闭包 move 掉 `b` 会与 request_with 的借用冲突。
                let b_for_emit = b.clone();
                b.request_with(
                    move |payload| {
                        let b = b_for_emit.clone();
                        tokio::spawn(async move {
                            // 故意乱序回传：id 关联错了就会串号。
                            tokio::time::sleep(Duration::from_millis(5 * (5 - i))).await;
                            b.resolve(
                                &payload.id,
                                BridgeOutcome {
                                    ok: true,
                                    value: Some(json!({ "i": i })),
                                    error: None,
                                },
                            );
                        });
                        Ok(())
                    },
                    StateQuery::new("get"),
                )
                .await
            }));
        }
        for (i, h) in handles.into_iter().enumerate() {
            let out = h.await.expect("join").expect("ok");
            assert_eq!(out["i"], i, "第 {i} 个请求拿到了别人的响应");
        }
    }

    #[test]
    fn def_w2_025_require_non_empty_string_field_rejects_null_missing_and_non_string() {
        let null_outcome = BridgeOutcome {
            ok: true,
            value: None,
            error: None,
        }
        .into_result()
        .expect("ok with None yields Value::Null");
        assert!(require_non_empty_string_field(&null_outcome, "projectPath").is_err());
        assert!(require_non_empty_string_field(&json!({}), "projectPath").is_err());
        assert!(
            require_non_empty_string_field(&json!({ "projectPath": null }), "projectPath").is_err()
        );
        assert!(
            require_non_empty_string_field(&json!({ "projectPath": 42 }), "projectPath").is_err()
        );
        assert!(
            require_non_empty_string_field(&json!({ "projectPath": "   " }), "projectPath")
                .is_err()
        );
        assert_eq!(
            require_non_empty_string_field(&json!({ "projectPath": " /proj/a " }), "projectPath")
                .expect("valid string field"),
            "/proj/a"
        );
    }

    #[tokio::test]
    async fn dropped_in_flight_request_cleans_up_pending_and_enforces_capacity_cap() {
        let bridge = StateBridgeState::with_timeout(Duration::from_secs(30));

        // 1. 单个在途请求被取消（Future drop）后必须立刻释放 pending 槽位。
        let emitted = Arc::new(tokio::sync::Notify::new());
        let emitted_tx = Arc::clone(&emitted);
        {
            let mut fut = Box::pin(bridge.request_with(
                move |_| {
                    emitted_tx.notify_one();
                    Ok(())
                },
                StateQuery::with_key("get", "k"),
            ));
            tokio::select! {
                biased;
                _ = &mut fut => panic!("in-flight future must stay pending"),
                _ = emitted.notified() => {
                    assert_eq!(bridge.pending_count(), 1);
                }
            }
        }
        assert_eq!(
            bridge.pending_count(),
            0,
            "dropping an in-flight request_with future must remove pending entry immediately"
        );

        // 2. 填满 MAX_PENDING_BRIDGE_REQUESTS 后，新请求必须 fail-closed 拒绝且不调用 emit。
        let mut in_flight = Vec::with_capacity(MAX_PENDING_BRIDGE_REQUESTS);
        for i in 0..MAX_PENDING_BRIDGE_REQUESTS {
            let ready = Arc::new(tokio::sync::Notify::new());
            let ready_tx = Arc::clone(&ready);
            let mut fut = Box::pin(bridge.request_with(
                move |_| {
                    ready_tx.notify_one();
                    Ok(())
                },
                StateQuery::with_key("get", &format!("k-{i}")),
            ));
            tokio::select! {
                biased;
                _ = &mut fut => panic!("in-flight future {i} must stay pending"),
                _ = ready.notified() => {}
            }
            in_flight.push(fut);
        }
        assert_eq!(bridge.pending_count(), MAX_PENDING_BRIDGE_REQUESTS);

        let emit_called = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let emit_called_clone = Arc::clone(&emit_called);
        let overflow_err = bridge
            .request_with(
                move |_| {
                    emit_called_clone.store(true, std::sync::atomic::Ordering::SeqCst);
                    Ok(())
                },
                StateQuery::with_key("get", "overflow"),
            )
            .await
            .expect_err("saturated bridge must reject new requests fail-closed");
        assert!(overflow_err.contains("已满"), "{overflow_err}");
        assert!(
            !emit_called.load(std::sync::atomic::Ordering::SeqCst),
            "cap rejection must happen before emit"
        );
        assert_eq!(bridge.pending_count(), MAX_PENDING_BRIDGE_REQUESTS);

        // 批量取消在途 Future 后，待决表瞬间归零且恢复可接收新请求。
        drop(in_flight);
        assert_eq!(bridge.pending_count(), 0);
    }
}

#[cfg(test)]
#[path = "state_bridge_w3b_tests.rs"]
mod w3b_tests;
