// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

//! G2a：手动 / 后台调度（按间隔触发 推送 + 拉取）。
//!
//! ## 定位（为什么不是第二套同步引擎）
//! 每次触发只做一件事：按既有编排跑一次 [`push_configured`] + [`pull_configured`]。
//! 传输选型、块寻址、冲突裁决（默认 `keep_both`）、journal 全部复用
//! `commands/sync_target.rs`——本模块**不新增任何同步语义**，只决定「什么时候跑」。
//!
//! ## 门禁（显式 it，不是隐含约定）
//! [`evaluate_gate`] 的第一判据就是全局开关（`SyncConfigFile.enabled` / `sync_enabled`）。
//! 开关关闭时：调度器不做任何 I/O、记一条 `skip` journal 并**自行停机**；手动入口
//! （[`sync_now`]）也走同一条 [`run_cycle`]，因此同样被 `open_target_file` 拒绝。
//! 关窗 / 休眠 / 断网属于「跳过本次」而非失败：记 journal（含 skip 原因）后继续下一档。
//!
//! ## 为什么跳过也要写 journal
//! 「上次同步是 3 小时前」必须能解释。跳过原因（`window_closed` / `sleeping` /
//! `offline` / `no_artifact`）写进既有 `.novel/sync-journal.jsonl`，读取器
//! （`read_journal`）无需改动即可解析——journal 仍是会话态、可清、非第二真源。
//!
//! ## 导出产物的唯一性
//! 后台触发没有「显式传入产物路径」的调用者，因此固定取 `backups/auto/` 下最新的
//! `.zip`（既有自动备份落点）。找不到产物 → `skip:no_artifact`，绝不凭空造一个产物。

use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager, State};

use super::sync_target::{
    append_transport_journal, is_local_endpoint, load_config_file, pull_configured,
    push_configured, remote_head_matches_local, SyncConfigFile,
};

pub(crate) use super::sync_target::{SCHEDULE_DEFAULT_INTERVAL_MINUTES, SCHEDULE_INTERVAL_MINUTES};

/// 自动备份落点（既有约定；后台触发从这里取唯一同步对象）。
pub const AUTO_BACKUP_DIR: &str = "backups/auto";

/// 休眠判定容差（秒）：实际墙钟间隔超出「计划间隔 + 容差」即认为本次休眠过。
///
/// 用墙钟而不是 `Instant`：系统休眠期间墙钟一定前进，`Instant` 在部分平台会暂停。
const SLEEP_DRIFT_TOLERANCE_SECS: i64 = 90;

/// 网络探针超时（毫秒）：只判断「有没有路」，不做业务请求。
const NETWORK_PROBE_TIMEOUT_MS: u64 = 800;

// ── 跳过原因 / 环境快照 / 门禁 ─────────────────────────────────────────────

/// 一次触发被跳过的原因（具名枚举，便于单测与 journal 分类）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SkipReason {
    /// 全局开关关闭（**第一判据**：调度器与一切自动触发全停）。
    Disabled,
    /// 尚未配置传输目标。
    NotConfigured,
    /// 没有任何可见窗口（关窗 / 隐藏）。
    WindowClosed,
    /// 刚从头一次休眠里醒来（墙钟跳变）。
    Sleeping,
    /// 网络不可达。
    Offline,
    /// `backups/auto/` 下没有可推送的导出产物。
    NoArtifact,
    /// 内容未变（manifest 指纹与本地水位一致）→ 本轮不产生新版本、不拉取。
    Unchanged,
}

impl SkipReason {
    /// journal 里的稳定 token（面向诊断，不面向界面文案）。
    pub fn as_str(self) -> &'static str {
        match self {
            SkipReason::Disabled => "disabled",
            SkipReason::NotConfigured => "not_configured",
            SkipReason::WindowClosed => "window_closed",
            SkipReason::Sleeping => "sleeping",
            SkipReason::Offline => "offline",
            SkipReason::NoArtifact => "no_artifact",
            SkipReason::Unchanged => "unchanged",
        }
    }

    /// journal 文案（英文诊断串；界面文案走 i18n `sync.schedule.skip.*`）。
    pub fn message(self) -> &'static str {
        match self {
            SkipReason::Disabled => {
                "[sync_scheduler] skipped: the global sync switch is off; the scheduler and every automatic trigger stay stopped"
            }
            SkipReason::NotConfigured => {
                "[sync_scheduler] skipped: cloud backup is not configured"
            }
            SkipReason::WindowClosed => "[sync_scheduler] skipped: no visible window",
            SkipReason::Sleeping => "[sync_scheduler] skipped: the device just woke from sleep",
            SkipReason::Offline => "[sync_scheduler] skipped: the network is unreachable",
            SkipReason::NoArtifact => {
                "[sync_scheduler] skipped: no export artifact under backups/auto"
            }
            SkipReason::Unchanged => {
                "[sync_scheduler] skipped: the export artifact content is unchanged since the last sync"
            }
        }
    }
}

/// 触发前看到的环境（纯数据，便于单测）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct SyncEnvironment {
    /// 全局开关（`sync_enabled`）。
    pub enabled: bool,
    /// 是否有可见窗口。
    pub window_open: bool,
    /// 本档是否刚从休眠里醒来。
    pub sleeping: bool,
    /// 网络是否可达（本地文件夹目标恒为 true）。
    pub online: bool,
}

/// 显式门禁：全局开关是第一判据，其后依次是关窗 / 休眠 / 断网。
///
/// 顺序不是随意排的：开关关闭必须**优先于**所有其他原因，否则「关窗跳过」会把
/// 「用户明确关掉了同步」这件事掩盖掉。
pub fn evaluate_gate(env: &SyncEnvironment) -> Result<(), SkipReason> {
    if !env.enabled {
        return Err(SkipReason::Disabled);
    }
    if !env.window_open {
        return Err(SkipReason::WindowClosed);
    }
    if env.sleeping {
        return Err(SkipReason::Sleeping);
    }
    if !env.online {
        return Err(SkipReason::Offline);
    }
    Ok(())
}

/// 把「跳过本次」记进既有传输 journal（含 skip 原因）。
///
/// 复用 [`append_transport_journal`] 而不是新增一套格式：journal 仍是一条
/// JSONL 通道，`read_journal` 无需改动即可解析（未知字段被忽略）。
pub fn append_skip_journal(project_path: &Path, reason: SkipReason) -> Result<(), String> {
    append_transport_journal(
        Some(project_path),
        "skip",
        &format!("scheduler:{}", reason.as_str()),
        None,
        reason.message(),
    )
}

// ── 环境探测 ───────────────────────────────────────────────────────────────

/// 是否存在可见窗口（关窗 / 全部隐藏 → 视为关窗）。
fn window_open<R: tauri::Runtime>(app: &AppHandle<R>) -> bool {
    let windows = app.webview_windows();
    if windows.is_empty() {
        return false;
    }
    windows
        .values()
        .any(|window| window.is_visible().unwrap_or(true))
}

/// 端点主机与端口（通过 `url::Url` 解析 http/https；正确处理 `[IPv6]` 字面量，非法或非 http(s) 返回 `None`）。
fn endpoint_host_port(endpoint: &str) -> Option<(String, u16)> {
    let trimmed = endpoint.trim();
    if trimmed.is_empty() {
        return None;
    }
    // WHATWG URL 会把 `http:///only-path` 宽容折叠为 `http://only-path/`，必须先拦截空 authority。
    let (_, after_scheme) = trimmed.split_once("://")?;
    if after_scheme.is_empty() || after_scheme.starts_with('/') {
        return None;
    }
    let parsed = url::Url::parse(trimmed).ok()?;
    let default_port = match parsed.scheme() {
        "https" => 443,
        "http" => 80,
        _ => return None,
    };
    let host = match parsed.host()? {
        url::Host::Domain(d) => {
            let clean = d.trim();
            if clean.is_empty() {
                return None;
            }
            clean.to_string()
        }
        url::Host::Ipv4(v4) => v4.to_string(),
        url::Host::Ipv6(v6) => v6.to_string(),
    };
    let port = parsed.port().unwrap_or(default_port);
    if port == 0 {
        return None;
    }
    Some((host, port))
}

/// 网络可达性探针（本地文件夹目标不依赖网络 → 恒 true）。
///
/// 安全约束 (#164.4 / #137.4c / #126.6f)：
/// - Air-Gap 模式下无条件拒绝探测；
/// - 非法/非 http(s) 端点 fail-closed 返回 `false`；
/// - 任何解析结果命中 `web_fetch::is_blocked_ip`（回环 / 私网 / 元数据 / CGNAT / ULA 等）
///   或 Air-Gap 拦截时，绝不发起 `TcpStream::connect_timeout`（fail-closed 返回 `false`）。
pub fn network_reachable(endpoint: &str) -> bool {
    if crate::commands::safe_http::is_air_gap_mode_enabled() {
        return false;
    }
    if endpoint.trim().is_empty() || is_local_endpoint(endpoint) {
        return true;
    }
    if crate::air_gap::assert_egress_allowed(endpoint, "sync_scheduler").is_err() {
        return false;
    }
    let Some((host, port)) = endpoint_host_port(endpoint) else {
        return false;
    };
    use std::net::ToSocketAddrs;
    let Ok(addresses) = (host.as_str(), port).to_socket_addrs() else {
        return false;
    };
    let resolved: Vec<std::net::SocketAddr> = addresses.collect();
    if resolved.is_empty()
        || resolved
            .iter()
            .any(|addr| crate::commands::web_fetch::is_blocked_ip(addr.ip()))
    {
        return false;
    }
    let timeout = Duration::from_millis(NETWORK_PROBE_TIMEOUT_MS);
    resolved
        .into_iter()
        .any(|address| std::net::TcpStream::connect_timeout(&address, timeout).is_ok())
}

/// 间隔归一化：不在三档之内一律回落到默认档（调度器不因非法档位空转）。
pub fn normalize_interval(interval_minutes: u32) -> u32 {
    if SCHEDULE_INTERVAL_MINUTES.contains(&interval_minutes) {
        interval_minutes
    } else {
        SCHEDULE_DEFAULT_INTERVAL_MINUTES
    }
}

/// 配置里的调度间隔（未配置 → 默认档）。
fn configured_interval(file: Option<&SyncConfigFile>) -> u32 {
    normalize_interval(
        file.map(|file| file.interval_minutes())
            .unwrap_or(SCHEDULE_DEFAULT_INTERVAL_MINUTES),
    )
}

// ── 一次同步周期 ───────────────────────────────────────────────────────────

/// 一次同步周期的结果（前端 raw 字段是 snake_case）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SyncTickResult {
    /// 是否真的执行了推送 / 拉取。
    pub ran: bool,
    /// 跳过原因（`ran == false` 时非空；与 [`SkipReason::as_str`] 同值域）。
    pub skip_reason: Option<String>,
    /// 本次同步对象（导出产物的 manifest id）。
    pub manifest_id: String,
    /// 推送后达到的本地版本水位。
    pub revision: u64,
    /// 拉取裁决（`apply` / `refuse_stale` / `keep_both`）。
    pub decision: String,
    /// 诊断串（Rust 侧英文；界面文案走 i18n）。
    pub message: String,
}

impl SyncTickResult {
    /// 内容未变：没有新版本、没有传输，但**保留真实版本水位**（不是“没跑成”）。
    fn unchanged(manifest_id: String, revision: u64) -> Self {
        SyncTickResult {
            ran: false,
            skip_reason: Some(SkipReason::Unchanged.as_str().to_string()),
            manifest_id,
            revision,
            decision: "unchanged".to_string(),
            message: SkipReason::Unchanged.message().to_string(),
        }
    }

    fn skipped(reason: SkipReason) -> Self {
        SyncTickResult {
            ran: false,
            skip_reason: Some(reason.as_str().to_string()),
            manifest_id: String::new(),
            revision: 0,
            decision: String::new(),
            message: reason.message().to_string(),
        }
    }
}

/// `backups/auto/` 下最新的 `.zip`（按修改时间；目录不存在 → `None`）。
pub fn latest_auto_artifact(project_path: &Path) -> Option<PathBuf> {
    latest_auto_artifact_with(project_path, |entry| {
        entry.metadata().and_then(|meta| meta.modified())
    })
}

fn latest_auto_artifact_with(
    project_path: &Path,
    mut read_mtime: impl FnMut(&std::fs::DirEntry) -> std::io::Result<std::time::SystemTime>,
) -> Option<PathBuf> {
    let dir = project_path.join(AUTO_BACKUP_DIR);
    let entries = std::fs::read_dir(&dir).ok()?;
    let mut best: Option<(std::time::SystemTime, PathBuf)> = None;
    for entry in entries.filter_map(|entry| entry.ok()) {
        let path = entry.path();
        if !path.is_file() {
            continue;
        }
        let is_zip = path
            .extension()
            .map(|ext| ext.eq_ignore_ascii_case("zip"))
            .unwrap_or(false);
        if !is_zip {
            continue;
        }
        let modified = match read_mtime(&entry) {
            Ok(ts) => ts,
            Err(err) => {
                log::warn!(
                    "[sync_scheduler] skipping auto artifact '{}' with unreadable mtime: {err}",
                    path.display()
                );
                continue;
            }
        };
        if best
            .as_ref()
            .map(|(current, _)| modified > *current)
            .unwrap_or(true)
        {
            best = Some((modified, path));
        }
    }
    best.map(|(_, path)| path)
}

/// 跑一次完整同步周期：推送最新导出产物，再把同一清单拉回（快照入库）。
///
/// 手动按钮与后台调度**共用**这一条路径（任务要求「手动按钮复用同一命令」），
/// 因此「开关关闭 / 未配置 / 无产物 / 内容未变」的判定只写一份。
///
/// **幂等**（F-010）：产物内容指纹与本地水位一致时 push 不抬版本、pull 不重拷快照，
/// 本轮记 `skip:unchanged` —— 否则每个调度周期都会造一个新版本 + 一份完整本地快照
/// （15 分钟档 = 一天 96 个完整副本 + 96 次远端 commit）。
pub async fn run_cycle(
    project_path: &Path,
    device_id: &str,
    timestamp: &str,
) -> Result<SyncTickResult, String> {
    let project_owned = project_path.to_path_buf();
    let prep = crate::panic_guard::run_guarded_blocking("run_cycle", move || {
        let Some(file) = load_config_file(&project_owned)? else {
            append_skip_journal(&project_owned, SkipReason::NotConfigured)?;
            return Ok::<_, String>(Err(SyncTickResult::skipped(SkipReason::NotConfigured)));
        };
        if !file.enabled {
            append_skip_journal(&project_owned, SkipReason::Disabled)?;
            return Ok(Err(SyncTickResult::skipped(SkipReason::Disabled)));
        }
        let Some(artifact) = latest_auto_artifact(&project_owned) else {
            append_skip_journal(&project_owned, SkipReason::NoArtifact)?;
            return Ok(Err(SyncTickResult::skipped(SkipReason::NoArtifact)));
        };
        Ok(Ok(artifact))
    })
    .await?;
    let artifact = match prep {
        Ok(artifact) => artifact,
        Err(skipped) => return Ok(skipped),
    };
    let pushed = push_configured(project_path, &artifact, device_id, timestamp).await?;
    // #137.3: 刚推送成功新版本时，远端头部即为本次推送的 revision + content_hash，
    // 跳过无意义的立即 pull_configured，避免双倍带宽与重复快照落盘。
    if !pushed.unchanged {
        return Ok(SyncTickResult {
            ran: true,
            skip_reason: None,
            manifest_id: pushed.manifest_id,
            revision: pushed.revision,
            decision: "apply".to_string(),
            message: "[sync_scheduler] pushed new revision; skipped redundant immediate pull"
                .to_string(),
        });
    }

    // F-010 + #137.3: 本地产物未变时仅轻量核对远端头部 manifest；
    // 若远端 revision <= 本地水位且 content_hash 一致则直接 skip:unchanged（零块下载）；
    // 若远端有其他设备推送的新版本或分叉则再执行 pull_configured。
    if remote_head_matches_local(
        project_path,
        &pushed.manifest_id,
        pushed.revision,
        &pushed.content_hash,
    )
    .await?
    {
        let project_for_journal = project_path.to_path_buf();
        crate::panic_guard::run_guarded_blocking("run_cycle", move || {
            append_skip_journal(&project_for_journal, SkipReason::Unchanged)
        })
        .await?;
        return Ok(SyncTickResult::unchanged(
            pushed.manifest_id,
            pushed.revision,
        ));
    }

    let pulled = pull_configured(project_path, &pushed.manifest_id, device_id, timestamp).await?;
    if pulled.decision == "unchanged" {
        let project_for_journal = project_path.to_path_buf();
        crate::panic_guard::run_guarded_blocking("run_cycle", move || {
            append_skip_journal(&project_for_journal, SkipReason::Unchanged)
        })
        .await?;
        return Ok(SyncTickResult::unchanged(
            pushed.manifest_id,
            pushed.revision,
        ));
    }
    Ok(SyncTickResult {
        ran: true,
        skip_reason: None,
        manifest_id: pushed.manifest_id,
        revision: pushed.revision,
        decision: pulled.decision,
        message: pulled.message,
    })
}

// ── 调度器状态 ─────────────────────────────────────────────────────────────

/// 调度器内部状态（`Mutex` 保护；所有跨 await 的地方都不持锁）。
#[derive(Debug, Default)]
struct SchedulerInner {
    /// 代际：`start` / `stop` 递增；旧循环发现代际变了就自行退出（不得双跑）。
    generation: u64,
    running: bool,
    project_path: Option<PathBuf>,
    device_id: String,
    interval_minutes: u32,
    last_run_at: Option<String>,
    next_run_at: Option<String>,
    last_outcome: Option<String>,
}

/// 调度器句柄（`Arc` 内部共享，供 `tauri::State` 与后台任务同时持有）。
#[derive(Debug, Clone)]
pub struct SyncSchedulerState {
    inner: Arc<Mutex<SchedulerInner>>,
    wake: Arc<tokio::sync::Notify>,
}

impl Default for SyncSchedulerState {
    fn default() -> Self {
        Self {
            inner: Arc::new(Mutex::new(SchedulerInner::default())),
            wake: Arc::new(tokio::sync::Notify::new()),
        }
    }
}

impl SyncSchedulerState {
    fn lock(&self) -> MutexGuard<'_, SchedulerInner> {
        crate::err_ctx::lock_recover(&self.inner)
    }

    fn clone_handle(&self) -> Self {
        SyncSchedulerState {
            inner: Arc::clone(&self.inner),
            wake: Arc::clone(&self.wake),
        }
    }

    fn is_generation_active(&self, generation: u64) -> bool {
        let inner = self.lock();
        inner.running && inner.generation == generation
    }
}

/// 调度器对外状态（前端 raw 字段是 snake_case）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SyncSchedulerStatus {
    /// 调度器是否在跑（全局开关关闭时会自行停机 → false）。
    pub running: bool,
    /// 被调度的项目根。
    pub project_path: Option<String>,
    /// 间隔分钟数（三档之一）。
    pub interval_minutes: u32,
    /// 全局开关（`sync_enabled`）的当前值。
    pub sync_enabled: bool,
    /// 上次触发时间（RFC3339，UTC）。
    pub last_run_at: Option<String>,
    /// 下次预计触发时间（RFC3339，UTC）；未运行时为空。
    pub next_run_at: Option<String>,
    /// 上次结果（`apply:3` / `skip:offline` / `error: …`）。
    pub last_outcome: Option<String>,
}

fn now_rfc3339() -> String {
    chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Secs, true)
}

fn now_plus_minutes(minutes: u32) -> String {
    (chrono::Utc::now() + chrono::Duration::minutes(i64::from(minutes)))
        .to_rfc3339_opts(chrono::SecondsFormat::Secs, true)
}

fn status_of(inner: &SchedulerInner, sync_enabled: bool) -> SyncSchedulerStatus {
    SyncSchedulerStatus {
        running: inner.running,
        project_path: inner
            .project_path
            .as_ref()
            .map(|path| path.to_string_lossy().replace('\\', "/")),
        interval_minutes: inner.interval_minutes,
        sync_enabled,
        last_run_at: inner.last_run_at.clone(),
        next_run_at: if inner.running {
            inner.next_run_at.clone()
        } else {
            None
        },
        last_outcome: inner.last_outcome.clone(),
    }
}

/// 当前配置里的全局开关（缺失/非法 → false，绝不把不可读当成「开着」）。
fn sync_enabled_of(project_path: Option<&Path>) -> bool {
    project_path
        .and_then(|path| load_config_file(path).ok().flatten())
        .map(|file| file.enabled)
        .unwrap_or(false)
}

/// 异步读取配置里的全局开关：避免在持锁或 Tokio worker 线程上执行同步读盘。
async fn sync_enabled_of_async(project_path: Option<PathBuf>) -> bool {
    let Some(path) = project_path else {
        return false;
    };
    tokio::task::spawn_blocking(move || sync_enabled_of(Some(&path)))
        .await
        .unwrap_or(false)
}

fn outcome_label(result: &SyncTickResult) -> String {
    if result.ran {
        format!("{}:{}", result.decision, result.revision)
    } else {
        format!(
            "skip:{}",
            result.skip_reason.as_deref().unwrap_or("unknown")
        )
    }
}

// ── 后台循环 ───────────────────────────────────────────────────────────────

type WindowOpenCheck = Arc<dyn Fn() -> bool + Send + Sync>;

fn window_open_check<R: tauri::Runtime>(app: AppHandle<R>) -> WindowOpenCheck {
    Arc::new(move || window_open(&app))
}

/// 执行单档调度判定与周期任务。返回 `true` 表示继续循环，`false` 表示停机退出。
#[allow(clippy::too_many_arguments)]
async fn scheduler_step_dyn(
    is_window_open: &(dyn Fn() -> bool + Send + Sync),
    state: &SyncSchedulerState,
    project_path: &Path,
    device_id: &str,
    interval_minutes: u32,
    generation: u64,
    sleeping: bool,
    online_override: Option<bool>,
) -> bool {
    // 代际检查：stop / restart 之后旧循环必须自行退出（不得双跑）。
    if !state.is_generation_active(generation) {
        return false;
    }

    // RS-04: 应用锁屏期间禁止后台同步静默访问凭据库与项目磁盘。
    if crate::app_lock::is_locked() {
        let mut inner = state.lock();
        if !inner.running || inner.generation != generation {
            return false;
        }
        inner.last_outcome = Some("skip:locked".to_string());
        inner.next_run_at = Some(now_plus_minutes(interval_minutes));
        return true;
    }

    let cfg_project = project_path.to_path_buf();
    let file =
        match crate::panic_guard::run_guarded_blocking("sync_scheduler_load_config", move || {
            load_config_file(&cfg_project)
        })
        .await
        {
            Ok(cfg) => cfg,
            Err(err) => {
                log::warn!(
                    "[sync_scheduler] transient config read error (keeping scheduler alive): {err}"
                );
                let mut inner = state.lock();
                if !inner.running || inner.generation != generation {
                    return false;
                }
                inner.last_outcome = Some(format!("error:config_read:{err}"));
                inner.next_run_at = Some(now_plus_minutes(interval_minutes));
                return true;
            }
        };
    if !state.is_generation_active(generation) {
        return false;
    }
    let enabled = file.as_ref().map(|file| file.enabled).unwrap_or(false);
    let endpoint = file
        .as_ref()
        .map(|file| file.transport_config().endpoint)
        .unwrap_or_default();
    let probe_endpoint = endpoint.clone();
    let online = match online_override {
        Some(v) => v,
        None => tauri::async_runtime::spawn_blocking(move || network_reachable(&probe_endpoint))
            .await
            .unwrap_or(true),
    };
    if !state.is_generation_active(generation) {
        return false;
    }

    let environment = SyncEnvironment {
        enabled,
        window_open: is_window_open(),
        sleeping,
        online,
    };

    match evaluate_gate(&environment) {
        Err(reason) => {
            let journal_project = project_path.to_path_buf();
            let _ = crate::panic_guard::run_guarded_blocking(
                "sync_scheduler_skip_journal",
                move || append_skip_journal(&journal_project, reason),
            )
            .await;
            let mut inner = state.lock();
            if !inner.running || inner.generation != generation {
                return false;
            }
            inner.last_outcome = Some(format!("skip:{}", reason.as_str()));
            if reason == SkipReason::Disabled {
                // 全局开关关闭：调度器与一切自动触发全停（显式门禁 → 自行停机）。
                inner.running = false;
                inner.next_run_at = None;
                return false;
            }
            inner.next_run_at = Some(now_plus_minutes(interval_minutes));
        }
        Ok(()) => {
            if crate::app_lock::is_locked() {
                let mut inner = state.lock();
                if !inner.running || inner.generation != generation {
                    return false;
                }
                inner.last_outcome = Some("skip:locked".to_string());
                inner.next_run_at = Some(now_plus_minutes(interval_minutes));
                return true;
            }
            let timestamp = chrono::Utc::now().format("%Y%m%d%H%M%S").to_string();
            let outcome = run_cycle(project_path, device_id, &timestamp).await;
            let mut inner = state.lock();
            if !inner.running || inner.generation != generation {
                return false;
            }
            match outcome {
                Ok(result) => {
                    inner.last_outcome = Some(outcome_label(&result));
                    if result.ran {
                        inner.last_run_at = Some(now_rfc3339());
                    }
                }
                Err(reason) => {
                    // 一次失败不算停机：记结果，等下一档重试。
                    inner.last_outcome = Some(format!("error: {reason}"));
                }
            }
            inner.next_run_at = Some(now_plus_minutes(interval_minutes));
        }
    }
    true
}

async fn scheduler_loop_with_sleep_dyn(
    is_window_open: WindowOpenCheck,
    state: SyncSchedulerState,
    project_path: PathBuf,
    device_id: String,
    interval_minutes: u32,
    generation: u64,
    sleep_duration: Duration,
) {
    let interval_secs = i64::from(interval_minutes) * 60;
    let mut last_tick = chrono::Utc::now();
    loop {
        let wake_fut = state.wake.notified();
        tokio::pin!(wake_fut);
        wake_fut.as_mut().enable();
        if !state.is_generation_active(generation) {
            return;
        }
        tokio::select! {
            _ = tokio::time::sleep(sleep_duration) => {}
            _ = &mut wake_fut => {
                if !state.is_generation_active(generation) {
                    return;
                }
                continue;
            }
        }
        // 休眠检测：墙钟跳变超过「计划间隔 + 容差」→ 本档判定为刚醒。
        let now = chrono::Utc::now();
        let elapsed = (now - last_tick).num_seconds();
        let sleeping = elapsed > interval_secs + SLEEP_DRIFT_TOLERANCE_SECS;
        last_tick = now;

        if !scheduler_step_dyn(
            &*is_window_open,
            &state,
            &project_path,
            &device_id,
            interval_minutes,
            generation,
            sleeping,
            None,
        )
        .await
        {
            return;
        }
    }
}

/// 后台间隔循环（每档跑一次 [`run_cycle`]）。
///
/// 退出条件（任一）：代际变了（stop / restart）、全局开关关闭（自行停机）。
async fn scheduler_loop_dyn(
    is_window_open: WindowOpenCheck,
    state: SyncSchedulerState,
    project_path: PathBuf,
    device_id: String,
    interval_minutes: u32,
    generation: u64,
) {
    scheduler_loop_with_sleep_dyn(
        is_window_open,
        state,
        project_path,
        device_id,
        interval_minutes,
        generation,
        Duration::from_secs(u64::from(interval_minutes) * 60),
    )
    .await;
}

// ── Tauri commands ─────────────────────────────────────────────────────────

async fn sync_scheduler_start_inner(
    is_window_open: WindowOpenCheck,
    state: &SyncSchedulerState,
    project_path: String,
    device_id: String,
    interval_minutes: Option<u32>,
) -> Result<SyncSchedulerStatus, String> {
    let project = PathBuf::from(project_path.trim());
    if project.as_os_str().is_empty() {
        return Err("[sync_scheduler] project_path must not be empty".to_string());
    }
    let project_for_check = project.clone();
    let (enabled, interval) =
        crate::panic_guard::run_guarded_blocking("sync_scheduler_start", move || {
            crate::fs_scope::assert_path(&project_for_check, crate::fs_scope::Access::Write)?;
            let file = load_config_file(&project_for_check)?;
            if let Some(ref cfg) = file {
                super::sync_target_config::validate_config_file(cfg)?;
                if cfg.is_local() {
                    if let Some(ref local) = cfg.local {
                        let local_root = super::sync_target_local::validate_local_config(
                            local,
                            &cfg.credential_ref,
                        )?;
                        super::sync_target_local::assert_local_target_scope(
                            &local_root,
                            crate::fs_scope::Access::Write,
                        )?;
                    }
                }
            }
            let enabled = file.as_ref().map(|file| file.enabled).unwrap_or(false);
            if !enabled {
                return Err(
                    "[sync_scheduler] the global sync switch is off; enable it before starting the scheduler"
                        .to_string(),
                );
            }
            let interval = interval_minutes
                .map(normalize_interval)
                .unwrap_or_else(|| configured_interval(file.as_ref()));
            Ok::<_, String>((enabled, interval))
        })
        .await?;

    let generation = {
        let mut inner = state.lock();
        inner.generation += 1;
        inner.running = true;
        inner.project_path = Some(project.clone());
        inner.device_id = device_id.clone();
        inner.interval_minutes = interval;
        inner.next_run_at = Some(now_plus_minutes(interval));
        inner.last_outcome = None;
        inner.generation
    };
    state.wake.notify_waiters();

    let task_state = state.clone_handle();
    tauri::async_runtime::spawn(scheduler_loop_dyn(
        is_window_open,
        task_state,
        project,
        device_id,
        interval,
        generation,
    ));

    let inner = state.lock();
    Ok(status_of(&inner, enabled))
}

/// 启动后台调度（全局开关关闭时**拒绝启动**：这是显式门禁，不是隐式约定）。
#[tauri::command]
pub async fn sync_scheduler_start<R: tauri::Runtime>(
    app: AppHandle<R>,
    state: State<'_, SyncSchedulerState>,
    project_path: String,
    device_id: String,
    interval_minutes: Option<u32>,
) -> Result<SyncSchedulerStatus, String> {
    crate::panic_guard::run_guarded_async("sync_scheduler_start", async move {
        crate::app_lock::require_unlocked_async().await?;
        let is_window_open = window_open_check(app);
        sync_scheduler_start_inner(
            is_window_open,
            &state,
            project_path,
            device_id,
            interval_minutes,
        )
        .await
    })
    .await
}

/// 停止后台调度（代际递增 → 旧循环自行退出）。
#[tauri::command]
pub async fn sync_scheduler_stop(
    state: State<'_, SyncSchedulerState>,
) -> Result<SyncSchedulerStatus, String> {
    crate::panic_guard::run_guarded_async("sync_scheduler_stop", async move {
        crate::app_lock::require_unlocked_async().await?;
        let (mut status, project_path) = {
            let mut inner = state.lock();
            inner.generation += 1;
            inner.running = false;
            inner.next_run_at = None;
            (status_of(&inner, false), inner.project_path.clone())
        };
        state.wake.notify_waiters();
        status.sync_enabled = sync_enabled_of_async(project_path).await;
        Ok(status)
    })
    .await
}

/// 读取调度器状态（不触网、不触盘以外的副作用）。
#[tauri::command]
pub async fn sync_scheduler_status(
    state: State<'_, SyncSchedulerState>,
) -> Result<SyncSchedulerStatus, String> {
    crate::panic_guard::run_guarded_async("sync_scheduler_status", async move {
        crate::app_lock::require_unlocked_async().await?;
        let (mut status, project_path) = {
            let inner = state.lock();
            (status_of(&inner, false), inner.project_path.clone())
        };
        status.sync_enabled = sync_enabled_of_async(project_path).await;
        Ok(status)
    })
    .await
}

/// 「立即同步」：手动触发一次完整周期（与后台调度**同一条** [`run_cycle`] 路径）。
///
/// 全局开关关闭时 `run_cycle` 返回 `skip:disabled`（不是静默成功）；未配置传输目标
/// 时返回 `skip:not_configured`。界面按 `skip_reason` 展示原因，而不是当成异常。
#[tauri::command]
pub async fn sync_now(
    state: State<'_, SyncSchedulerState>,
    project_path: String,
    device_id: String,
) -> Result<SyncTickResult, String> {
    crate::panic_guard::run_guarded_async("sync_now", async move {
        crate::app_lock::require_unlocked_async().await?;
        let project = PathBuf::from(project_path.trim());
        if project.as_os_str().is_empty() {
            return Err("[sync_scheduler] project_path must not be empty".to_string());
        }
        let project_for_scope = project.clone();
        crate::panic_guard::run_guarded_blocking("sync_now", move || {
            crate::fs_scope::assert_path(&project_for_scope, crate::fs_scope::Access::Write)
        })
        .await?;
        let timestamp = chrono::Utc::now().format("%Y%m%d%H%M%S").to_string();
        let result = run_cycle(&project, &device_id, &timestamp).await?;
        {
            let mut inner = state.lock();
            inner.last_outcome = Some(outcome_label(&result));
            if result.ran {
                inner.last_run_at = Some(now_rfc3339());
                if inner.running {
                    inner.next_run_at = Some(now_plus_minutes(inner.interval_minutes));
                }
            }
        }
        Ok(result)
    })
    .await
}

impl SyncSchedulerState {
    /// 应用退出时的同步急停：递增 generation 让调度循环失效并清零运行态（底层 `self.lock()` 已是 poison-safe）。
    pub fn stop_sync(&self) {
        let mut inner = self.lock();
        inner.generation = inner.generation.wrapping_add(1);
        inner.running = false;
        inner.next_run_at = None;
        drop(inner);
        self.wake.notify_waiters();
    }
}

#[cfg(test)]
#[path = "sync_scheduler_tests.rs"]
mod tests;

#[cfg(test)]
use tests::{scheduler_loop_with_sleep, scheduler_step};

#[cfg(test)]
#[path = "sync_scheduler_w3b_tests.rs"]
mod w3b_tests;

#[cfg(test)]
#[path = "sync_scheduler_w3c5_tests.rs"]
mod w3c5_tests;
