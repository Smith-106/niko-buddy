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
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde::{Deserialize, Serialize};
use serde_json::Value;
use tauri::{AppHandle, Emitter};
use tokio::sync::Notify;

use crate::err_ctx::lock_recover;

/// Rust → WebView 的请求事件名（与 `src/lib/mcp/state-bridge.ts` 必须一致）。
pub const REQUEST_EVENT: &str = "mcp:state-request";
/// Rust → WebView 的取消事件名（请求超时/丢弃时通知前端中止在途任务，与 `src/lib/mcp/state-bridge.ts` 必须一致）。
pub const CANCEL_EVENT: &str = "state-bridge-cancel";
/// WebView 即将重载/卸载时经 `mcp_state_respond` 回传的保留控制信号 ID（触发在途请求 <50ms fail-fast）。
pub const BRIDGE_UNLOADING_SIGNAL_ID: &str = "__bridge_epoch_unloading__";
/// WebView 重新挂载状态桥监听器后经 `mcp_state_respond` 回传的保留控制信号 ID（唤醒只读透明重试）。
pub const BRIDGE_READY_SIGNAL_ID: &str = "__bridge_epoch_ready__";
/// WebView 重载快速中止错误前缀（避免无谓等待 15s 超时；写操作严禁自动重放）。
pub const STATE_BRIDGE_RELOAD_ERROR_PREFIX: &str = "STATE_BRIDGE_WEBVIEW_RELOADED:";
/// #205.5: 其余状态桥基础故障的稳定结构化错误码前缀（替代脆弱的中文子串匹配）。
pub const STATE_BRIDGE_UNAVAILABLE_PREFIX: &str = "STATE_BRIDGE_UNAVAILABLE:";
pub const STATE_BRIDGE_EMIT_FAILED_PREFIX: &str = "STATE_BRIDGE_EMIT_FAILED:";
pub const STATE_BRIDGE_DROPPED_PREFIX: &str = "STATE_BRIDGE_DROPPED:";
pub const STATE_BRIDGE_TIMEOUT_PREFIX: &str = "STATE_BRIDGE_TIMEOUT:";

/// #205.5: 状态桥错误结构化分类枚举（供 `native_read_offload` 判定可回退故障，零中文子串控制流）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BridgeErrorCode {
    ProjectDrift,
    WebViewReloaded,
    Unavailable,
    EmitFailed,
    Dropped,
    Timeout,
}

impl BridgeErrorCode {
    pub fn classify(err: &str) -> Option<Self> {
        if err.starts_with(PROJECT_DRIFT_ERROR_PREFIX) || err.contains("SESSION_PROJECT_MISMATCH") {
            return Some(Self::ProjectDrift);
        }
        if err.starts_with(STATE_BRIDGE_RELOAD_ERROR_PREFIX) {
            return Some(Self::WebViewReloaded);
        }
        if err.starts_with(STATE_BRIDGE_UNAVAILABLE_PREFIX) {
            return Some(Self::Unavailable);
        }
        if err.starts_with(STATE_BRIDGE_EMIT_FAILED_PREFIX) {
            return Some(Self::EmitFailed);
        }
        if err.starts_with(STATE_BRIDGE_DROPPED_PREFIX) {
            return Some(Self::Dropped);
        }
        if err.starts_with(STATE_BRIDGE_TIMEOUT_PREFIX)
            || err.to_ascii_lowercase().contains("timeout")
        {
            return Some(Self::Timeout);
        }
        None
    }

    pub fn is_fallback_eligible(self) -> bool {
        !matches!(self, Self::ProjectDrift)
    }
}
/// 纯只读 op 命中重载后的最长等待恢复自愈窗口（覆盖中大型项目 WebView 冷重载耗时）。
const READ_RETRY_WAIT_READY_TIMEOUT: Duration = Duration::from_millis(2200);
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
/// 单章重型正式提交 / 投影重建状态桥超时预算（Issue #68：覆盖 50+ 章规模下正文落盘 + 13 项投影 + 图谱/向量同步）。
pub const HEAVY_COMMIT_TIMEOUT: Duration = Duration::from_secs(90);
/// 批量正式提交 / 全量导入状态桥超时预算（Issue #68：覆盖多章顺序转正与批导入）。
pub const BATCH_COMMIT_TIMEOUT: Duration = Duration::from_secs(180);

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

/// 桥请求取消载荷（超时或请求被取消时发往前端，用于触发 WebView `AbortController`）。
#[derive(Debug, Clone, Serialize)]
pub struct StateCancelPayload {
    pub id: String,
    pub op: String,
    pub reason: String,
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
    /// 单次查询的可选超时覆盖（Issue #68：重型提交/重建 op 突破默认 15s 预算）。
    pub timeout: Option<Duration>,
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

    /// 显式覆盖本次桥请求的超时预算（Issue #68）。
    pub fn with_timeout(mut self, timeout: Duration) -> Self {
        self.timeout = Some(timeout);
        self
    }

    /// 计算该查询的有效超时预算：显式 `timeout` > 重型 op 分级预算 > `DEFAULT_TIMEOUT`（15s）。
    pub fn effective_timeout(&self) -> Duration {
        if let Some(explicit) = self.timeout {
            return explicit;
        }
        let is_batch_param = self.params.as_ref().is_some_and(|p| {
            p.get("acceptAllReady").and_then(Value::as_bool) == Some(true)
                || p.get("commitAllStaged").and_then(Value::as_bool) == Some(true)
                || p.get("draftIds")
                    .and_then(Value::as_array)
                    .is_some_and(|arr| arr.len() > 1)
                || p.get("chapterNumbers")
                    .and_then(Value::as_array)
                    .is_some_and(|arr| arr.len() > 1)
        });
        match self.op.as_str() {
            "chapter-batch-import-verified"
            | "bulk-seed-planning-graph"
            | "chapter_commit_bundle" => BATCH_COMMIT_TIMEOUT,
            "draft-accept" | "snapshot-commit" => {
                if is_batch_param {
                    BATCH_COMMIT_TIMEOUT
                } else {
                    HEAVY_COMMIT_TIMEOUT
                }
            }
            "projection-rebuild-community-summary" | "projection-retry-failed" => {
                HEAVY_COMMIT_TIMEOUT
            }
            _ => DEFAULT_TIMEOUT,
        }
    }

    /// 严格判定该 op 是否 100% 只读无副作用（仅白名单内纯读 op 允许在 WebView 重载后透明重试 1 次）。
    pub fn is_read_only(&self) -> bool {
        if self.op == "ops.job_status" {
            // `resume: true` 可能触发后台任务续跑副作用，仅纯查询态允许自动重试
            return self
                .params
                .as_ref()
                .and_then(|p| p.get("resume"))
                .and_then(Value::as_bool)
                != Some(true);
        }
        matches!(
            self.op.as_str(),
            "schema"
                | "list"
                | "get"
                | "project"
                | "project-state"
                | "chapter-list"
                | "chapter-read"
                | "draft-list"
                | "draft-read"
                | "rules-get"
                | "gate-check-mechanical"
                | "formal-path"
                | "context-prepare-poll"
                | "director-check"
                | "workflow-next"
                | "foreshadowing-list"
                | "character-read"
                | "outline-read"
                | "style-exemplars"
                | "chapter-search"
                | "draft-diff"
                | "audit-longform-health"
                | "skills-list"
                | "skills-get"
                | "deduction-list"
                | "deduction-read"
                | "steward-planning-read"
                | "steward-world-read"
                | "steward-character-read"
                | "steward-review-read"
                | "steward-creative-read"
                | "steward-ops-read"
                | "reference-pack-inspect"
                | "reference-pack-search"
                | "workflow-prepare-chapter-bundle"
                | "review-audit-bundle"
                | "review-l9-diagnose"
                | "knowledge-search"
                | "knowledge-list"
                | "knowledge-read"
                | "web-search"
                | "web-read-page"
                | "gate_check_secrecy_locks"
                | "review_macro_fatigue_scan"
                | "audit_pacing_cadence"
                | "batch_prepare_volume_pack"
                | "review_compare_revisions"
                // #170.3: 补齐 Phase 2/3/4 14 项纯只读桥接 op 及拆分后的 canon.auto_supersede_preview。
                | "audit-list-chase-debts"
                | "proposals-list"
                | "foreshadowing_upcoming_calendar"
                | "review_audit_character_voices"
                | "planning_suggest_callbacks"
                | "audit.setup_payoff_sufficiency"
                | "audit.commercial_conversion"
                | "review.scene_info_delta"
                | "audit.outline_drift"
                | "gate.check_spatiotemporal"
                | "editorial.list_annotations"
                | "gate.check_compliance_and_originality"
                | "canon.detect_contradictions"
                | "ops.pipeline_telemetry"
                | "canon.auto_supersede_preview"
                // #210-5: 补齐 3 项纯只读桥接 op 重试白名单，WebView 重载瞬断可透明重试 1 次。
                | "audit-ledger-hygiene"
                | "snapshot-validate"
                | "editorial.batch_unit_status"
                // W4 阶段 B（#212 / #213 / #214）：补齐 ops.list_leases 与 13 项纯只读桥接 op 白名单（不含 review.retcon_plan_create 及任何写 op）。
                | "ops.list_leases"
                | "audit.remaster_queue"
                | "snapshot.rename_titles_preview"
                | "audit.review_ledger_heatmap"
                | "rules.get_canonical_terms"
                | "gate.check_social_address"
                | "gate.check_zh_proofread"
                | "review.cast_balance"
                | "canon.world_replay_diff"
                | "ops.production_cockpit"
                | "ops.refactor_plan"
                | "audit.platform_attribution"
                | "audit.scale_inflation"
                | "review.retcon_plan"
        )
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

/// RAII 守卫：当 `request_with` Future 在挂起期间被取消/丢弃时立即清理待决槽位并广播取消事件。
struct PendingBridgeWaiterGuard<'a> {
    bridge: &'a StateBridgeState,
    id: String,
    op: String,
    on_cancel: Option<Arc<dyn Fn(StateCancelPayload) + Send + Sync>>,
    armed: bool,
}

impl<'a> PendingBridgeWaiterGuard<'a> {
    fn new(
        bridge: &'a StateBridgeState,
        id: String,
        op: String,
        on_cancel: Option<Arc<dyn Fn(StateCancelPayload) + Send + Sync>>,
    ) -> Self {
        Self {
            bridge,
            id,
            op,
            on_cancel,
            armed: true,
        }
    }

    fn disarm(&mut self) {
        self.armed = false;
    }

    fn cancel_with_reason(&mut self, reason: &str) {
        if !self.armed {
            return;
        }
        self.armed = false;
        self.bridge.forget(&self.id);
        if let Some(cb) = self.on_cancel.take() {
            cb(StateCancelPayload {
                id: self.id.clone(),
                op: self.op.clone(),
                reason: reason.to_string(),
            });
        }
    }
}

impl Drop for PendingBridgeWaiterGuard<'_> {
    fn drop(&mut self) {
        self.cancel_with_reason("dropped");
    }
}

/// 内部用 `Arc` 包裹：`ToolContext` 需要把桥句柄带进每个工具，克隆必须是
/// **共享同一张表**而不是复制一张——否则工具 resolve 的是另一份表，响应永远
/// 落不到等待者手里。
#[derive(Clone)]
pub struct StateBridgeState {
    pending: Arc<Mutex<HashMap<String, tokio::sync::oneshot::Sender<BridgeOutcome>>>>,
    /// 超时可覆盖（测试用短超时，生产用 [`DEFAULT_TIMEOUT`]）。
    timeout: Option<Duration>,
    /// 单调递增的 WebView 桥接代际号（每次 unloading/ready 递增）。
    bridge_epoch: Arc<AtomicU64>,
    /// 标记 WebView 当前是否正处于重载/卸载窗口。
    unloading: Arc<AtomicBool>,
    /// WebView 重新就绪通知器，供纯只读 op 快速恢复自愈。
    ready_notify: Arc<Notify>,
}

impl Default for StateBridgeState {
    fn default() -> Self {
        Self {
            pending: Arc::new(Mutex::new(HashMap::new())),
            timeout: None,
            bridge_epoch: Arc::new(AtomicU64::new(1)),
            unloading: Arc::new(AtomicBool::new(false)),
            ready_notify: Arc::new(Notify::new()),
        }
    }
}

impl StateBridgeState {
    /// 生产用默认超时。
    pub fn new() -> Self {
        Self::default()
    }

    /// 指定超时（仅测试使用）。
    pub fn with_timeout(timeout: Duration) -> Self {
        Self {
            timeout: Some(timeout),
            ..Self::default()
        }
    }

    fn timeout_for(&self, query_timeout: Duration) -> Duration {
        self.timeout.unwrap_or(query_timeout)
    }

    /// 读取当前桥接代际号（监控与单测用）。
    pub fn epoch(&self) -> u64 {
        self.bridge_epoch.load(Ordering::Acquire)
    }

    /// WebView 触发 `beforeunload` / `pagehide`：立即递增代际并 fail-fast 全部在途待决请求，
    /// 消除 15s 静默假死；返回被快速中止的在途请求数。
    pub fn signal_webview_unloading(&self) -> usize {
        self.unloading.store(true, Ordering::Release);
        let next_epoch = self.bridge_epoch.fetch_add(1, Ordering::AcqRel) + 1;
        let drained: Vec<tokio::sync::oneshot::Sender<BridgeOutcome>> = {
            let mut guard = lock_recover(&self.pending);
            guard.drain().map(|(_, tx)| tx).collect()
        };
        let count = drained.len();
        for tx in drained {
            let _ = tx.send(BridgeOutcome {
                ok: false,
                value: None,
                error: Some(format!(
                    "{STATE_BRIDGE_RELOAD_ERROR_PREFIX} WebView 正在重载（epoch={next_epoch}），在途请求已快速中止以避免 15s 阻塞；只读操作可安全重试，写操作请先核对草稿/状态。"
                )),
            });
        }
        count
    }

    /// 新 WebView 挂载状态桥监听器完毕：清除卸载标记、递增代际并唤醒等待自愈的纯只读请求。
    pub fn signal_webview_ready(&self) -> u64 {
        self.unloading.store(false, Ordering::Release);
        let next_epoch = self.bridge_epoch.fetch_add(1, Ordering::AcqRel) + 1;
        self.ready_notify.notify_waiters();
        next_epoch
    }

    /// 前端回传响应（同时处理保留的 WebView 重载/就绪生命周期控制信号）。
    /// 返回 `true` 表示该 `id` 确实在等或为已处理的控制信号（迟到/重复响应返回 `false`）。
    pub fn resolve(&self, id: &str, outcome: BridgeOutcome) -> bool {
        if id == BRIDGE_UNLOADING_SIGNAL_ID {
            self.signal_webview_unloading();
            return true;
        }
        if id == BRIDGE_READY_SIGNAL_ID {
            self.signal_webview_ready();
            return true;
        }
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
        let prepared = {
            let mut emit_opt = Some(emit);
            let mut emit_dyn = |payload: StateRequestPayload| -> Result<(), String> {
                let f = emit_opt.take().expect("request_with emit called once");
                f(payload)
            };
            self.register_and_emit_dyn(&mut emit_dyn, query)
        };
        self.await_registered_request(prepared).await
    }

    fn register_and_emit_dyn(
        &self,
        emit: &mut dyn FnMut(StateRequestPayload) -> Result<(), String>,
        query: StateQuery,
    ) -> Result<
        (
            String,
            String,
            Duration,
            tokio::sync::oneshot::Receiver<BridgeOutcome>,
        ),
        String,
    > {
        let id = uuid::Uuid::new_v4().to_string();
        let op = query.op.clone();
        let query_timeout = query.effective_timeout();
        let (tx, rx) = tokio::sync::oneshot::channel();
        {
            let mut guard = lock_recover(&self.pending);
            // 与 `signal_webview_unloading` 共享同一 pending 锁内线性化检查，消除卸载竞态 TOCTOU。
            if self.unloading.load(Ordering::Acquire) {
                return Err(format!(
                    "{STATE_BRIDGE_RELOAD_ERROR_PREFIX} WebView 正在重载（op={op}），请求快速中止"
                ));
            }
            if guard.len() >= MAX_PENDING_BRIDGE_REQUESTS {
                return Err(format!(
                    "状态桥待决请求已满（上限 {MAX_PENDING_BRIDGE_REQUESTS}，op={op}），拒绝新请求"
                ));
            }
            guard.insert(id.clone(), tx);
        }
        let mut waiter_guard = PendingBridgeWaiterGuard::new(self, id.clone(), op.clone(), None);

        if let Err(emit_err) = emit(StateRequestPayload {
            id: id.clone(),
            op: query.op,
            key: query.key,
            path: query.path,
            offset: query.offset,
            limit: query.limit,
            value: query.value,
            params: query.params,
            expected_project_path: query.expected_project_path,
        }) {
            return Err(format!(
                "{STATE_BRIDGE_EMIT_FAILED_PREFIX} 状态桥事件发送失败（op={op}）：{emit_err}"
            ));
        }
        waiter_guard.disarm();
        Ok((id, op, query_timeout, rx))
    }

    async fn await_registered_request(
        &self,
        prepared: Result<
            (
                String,
                String,
                Duration,
                tokio::sync::oneshot::Receiver<BridgeOutcome>,
            ),
            String,
        >,
    ) -> Result<Value, String> {
        self.await_registered_request_with_cancel(prepared, None)
            .await
    }

    async fn await_registered_request_with_cancel(
        &self,
        prepared: Result<
            (
                String,
                String,
                Duration,
                tokio::sync::oneshot::Receiver<BridgeOutcome>,
            ),
            String,
        >,
        on_cancel: Option<Arc<dyn Fn(StateCancelPayload) + Send + Sync>>,
    ) -> Result<Value, String> {
        let (id, op, query_timeout, rx) = prepared?;
        let mut waiter_guard = PendingBridgeWaiterGuard::new(self, id, op.clone(), on_cancel);
        let timeout = self.timeout_for(query_timeout);
        match tokio::time::timeout(timeout, rx).await {
            Ok(Ok(outcome)) => {
                // resolve() 已移除待决条目，解除 RAII 守卫避免冗余加锁或误发取消事件。
                waiter_guard.disarm();
                outcome.into_result()
            }
            Ok(Err(_)) => {
                // 发送端被 drop（如 WebView 卸载）：清理 pending，无需再向已失效端广播取消。
                waiter_guard.disarm();
                self.forget(&waiter_guard.id);
                Err(format!(
                    "{STATE_BRIDGE_DROPPED_PREFIX} 状态桥请求被丢弃（op={op}）"
                ))
            }
            Err(_) => {
                // Issue #215-1：超时后立即向前端广播 `state-bridge-cancel` 触发 AbortController，杜绝僵尸排队。
                waiter_guard.cancel_with_reason("timeout");
                Err(format!(
                    "{STATE_BRIDGE_TIMEOUT_PREFIX} 状态桥超时（{}s，op={op}）：前端未响应。常见原因：应用刚启动主线程繁忙、\
                     前端未挂载，或状态桥监听器未安装（非 Tauri 环境）",
                    timeout.as_secs()
                ))
            }
        }
    }

    /// 从待决表里移除（超时/取消后的清理，避免 id 泄漏）。
    fn forget(&self, id: &str) {
        let mut guard = lock_recover(&self.pending);
        guard.remove(id);
    }

    /// 若当前处于 `unloading` 窗口，先 `pin! + enable()` 注册 `ready_notify` 再二次检查，
    /// 彻底消除 `notify_waiters()` 在检查与 await 之间触发导致的 lost-wakeup。
    pub(crate) async fn wait_until_ready(&self, timeout: Duration) {
        if self.unloading.load(Ordering::Acquire) {
            let notified = self.ready_notify.notified();
            tokio::pin!(notified);
            notified.as_mut().enable();
            if self.unloading.load(Ordering::Acquire) {
                let _ = tokio::time::timeout(timeout, notified).await;
            }
        }
    }

    /// 当前待决请求数（测试与诊断用）。
    pub fn pending_count(&self) -> usize {
        lock_recover(&self.pending).len()
    }
}

/// 运行时无关的状态桥事件发射钩子（供 `Wry`、`MockRuntime` 与无头单测共用）。
pub type BridgeEmitter = Arc<dyn Fn(&str, Value) -> Result<(), String> + Send + Sync>;

/// 经运行时无关的事件发射钩子发起一次状态桥请求。
///
/// 对纯只读 op（`query.is_read_only()`）：若遇 WebView 重载快速中止，自动在
/// `READ_RETRY_WAIT_READY_TIMEOUT`（2200ms）内等待新 WebView 就绪信号后透明重试 1 次；
/// 写 op 绝不自动重放，立即返回 `STATE_BRIDGE_WEBVIEW_RELOADED` 供调用方安全核对。
pub async fn request_with_emitter(
    emitter: BridgeEmitter,
    bridge: &StateBridgeState,
    query: StateQuery,
) -> Result<Value, String> {
    let can_retry_read = query.is_read_only();
    let attempt_once = |q: StateQuery| {
        let emitter = Arc::clone(&emitter);
        async move {
            if bridge.unloading.load(Ordering::Acquire) {
                return Err(format!(
                    "{STATE_BRIDGE_RELOAD_ERROR_PREFIX} WebView 正在重载（op={}），请求快速中止",
                    q.op
                ));
            }
            let prepared = {
                let mut emit_dyn = |payload: StateRequestPayload| -> Result<(), String> {
                    let value = serde_json::to_value(&payload).map_err(|e| e.to_string())?;
                    emitter(REQUEST_EVENT, value)
                };
                bridge.register_and_emit_dyn(&mut emit_dyn, q)
            };
            let cancel_emitter = Arc::clone(&emitter);
            let on_cancel: Arc<dyn Fn(StateCancelPayload) + Send + Sync> = Arc::new(
                move |cancel: StateCancelPayload| match serde_json::to_value(&cancel) {
                    Ok(val) => {
                        if let Err(err) = cancel_emitter(CANCEL_EVENT, val) {
                            log::warn!(
                                "[mcp_server] emit {CANCEL_EVENT} failed (id={}, op={}): {err}",
                                cancel.id,
                                cancel.op
                            );
                        }
                    }
                    Err(err) => {
                        log::warn!(
                            "[mcp_server] serialize {CANCEL_EVENT} failed (id={}, op={}): {err}",
                            cancel.id,
                            cancel.op
                        );
                    }
                },
            );
            bridge
                .await_registered_request_with_cancel(prepared, Some(on_cancel))
                .await
        }
    };

    let outcome = match attempt_once(query.clone()).await {
        Ok(val) => Ok(val),
        Err(err) if can_retry_read && err.starts_with(STATE_BRIDGE_RELOAD_ERROR_PREFIX) => {
            bridge.wait_until_ready(READ_RETRY_WAIT_READY_TIMEOUT).await;
            attempt_once(query.clone()).await
        }
        Err(err) => Err(err),
    };

    match outcome {
        Ok(val) => Ok(val),
        Err(err)
            if super::state_bridge_direct_read::is_bridge_fallback_error(&err)
                && super::state_bridge_direct_read::supports_native_direct_read(&query) =>
        {
            let q_clone = query.clone();
            let fallback = tokio::task::spawn_blocking(move || {
                super::state_bridge_direct_read::try_native_direct_read(
                    q_clone.expected_project_path.as_deref(),
                    &q_clone,
                )
            })
            .await
            .ok()
            .flatten();
            match fallback {
                Some(Ok(val)) => Ok(val),
                _ => Err(err),
            }
        }
        Err(err) => Err(err),
    }
}

/// 将 `AppHandle<R>` 适配为运行时无关的 [`BridgeEmitter`]（失败时记录 warn 并转字符串错误）。
pub(crate) fn emitter_from_app<R: tauri::Runtime>(app: AppHandle<R>) -> BridgeEmitter {
    Arc::new(move |event, payload| {
        app.emit(event, payload).map_err(|e| {
            log::warn!("[mcp_server] emit {event} failed: {e}");
            e.to_string()
        })
    })
}

/// 发起一次请求（生产入口，泛化支持 `Wry` 与 `MockRuntime`）。
pub async fn request<R: tauri::Runtime>(
    app: &AppHandle<R>,
    bridge: &StateBridgeState,
    query: StateQuery,
) -> Result<Value, String> {
    let emitter = emitter_from_app(app.clone());
    request_with_emitter(emitter, bridge, query).await
}

fn is_bridge_lifecycle_signal(id: &str) -> bool {
    id == BRIDGE_READY_SIGNAL_ID || id == BRIDGE_UNLOADING_SIGNAL_ID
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
        if !is_bridge_lifecycle_signal(&id) {
            crate::app_lock::require_unlocked_async().await?;
        }
        Ok(bridge.resolve(&id, BridgeOutcome { ok, value, error }))
    })
    .await
}

#[cfg(test)]
#[path = "state_bridge_tests.rs"]
mod tests;

#[cfg(test)]
#[path = "state_bridge_w3b_tests.rs"]
mod w3b_tests;

#[cfg(test)]
#[path = "state_bridge_w3c3_tests.rs"]
mod w3c3_tests;
