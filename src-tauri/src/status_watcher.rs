// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

//! 架构-1（审计 30 §6 链路级断点 1）：`{project}/.novel/status.json` 独立监听器。
//!
//! 背景：status.json 是会话状态唯一真源（HARD-1），但 `project-file-sync`
//! 只监视源/wiki 文件，外部/跨进程写入 status.json 不可感知，需重开项目或手动
//! 刷新。本模块提供独立 notify watcher：
//!   - 只盯 `{project}/.novel/status.json` 单文件（NonRecursive）。
//!   - 500ms 去抖（文件系统事件合并窗口）。
//!   - 内容 diff：与上次已发出的内容相同则不再 emit，防止「前端监听到事件 → 写回
//!     相同内容 → 事件再触发」的自写循环（防自写循环要求）。
//!   - 变更时向前端 emit `novel-status-changed` `{projectId, mtime}`。
//!
//! 生命周期：`open_project` 时启动（先停旧后启新，天然覆盖切项目）；进程退出
//! （RunEvent::Exit）停止。`.novel` 目录尚不存在（惰性生成）时退化为监视项目根
//! 目录，待 `.novel` 出现后动态补挂 watch。
//!
//! `projectId` 语义：后端在 open_project 时只掌握项目路径（前端 projectId 是
//! 其 `.niko-buddy/project.json` 里生成的 UUID，属前端域），故事件里的 `projectId`
//! 取归一化（`\`→`/`）后的项目路径；前端订阅方可经 project-registry 反查真实
//! 项目 id 后过滤。

use std::path::{Path, PathBuf};
use std::sync::mpsc;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use crate::err_ctx::ResultCtxExt;
use notify::{Config, Event, RecommendedWatcher, RecursiveMode, Watcher};
use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager};

/// `novel-status-changed` 事件名（前端订阅契约）。
pub const EVENT_STATUS_CHANGED: &str = "novel-status-changed";

/// status.json 文件名。
const STATUS_FILE_NAME: &str = "status.json";
/// `.novel` 目录名。
const NOVEL_DIR_NAME: &str = ".novel";
/// 去抖窗口（毫秒）：文件系统事件合并期。
const DEBOUNCE_MS: Duration = Duration::from_millis(500);

/// `novel-status-changed` 事件负载。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NovelStatusChangedPayload {
    /// 项目路径（归一化 `\`→`/`；前端可经 project-registry 反查真实 id）。
    pub project_id: String,
    /// status.json 修改时间（epoch 毫秒）。
    pub mtime: i64,
}

/// status.json 监听器管理状态（由 `lib.rs` setup 经 `app.manage` 注册）。
///
/// `inner` 持有当前生效 watcher 的共享句柄；置 `None` / 替换即停止旧监听
/// （drop watcher → 事件回调链断开 → 工作线程收到 Disconnected 退出）。
#[derive(Default)]
pub struct StatusWatcherState {
    inner: Mutex<Option<Arc<Mutex<Option<RecommendedWatcher>>>>>,
}

/// 单个轮询/去抖周期的同步状态结果。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum StatusSyncOutcome {
    /// 已成功向前端推送变更，清理 dirty 标记。
    Emitted,
    /// 内容无变化或文件不存在，无需重试，清理 dirty 标记。
    Clean,
    /// 读文件遇共享锁/权限等非 NotFound I/O 错误，或 emit 失败，保留 dirty 标记退避重试。
    RetryNeeded,
}

/// 根据当前 dirty 与连续重试次数计算下一轮等待时长（500ms 起步，指数退避上限 4s）。
fn next_wait_duration(dirty: bool, retry_streak: u32) -> Duration {
    if !dirty || retry_streak == 0 {
        return DEBOUNCE_MS;
    }
    let shift = retry_streak.min(3);
    DEBOUNCE_MS.saturating_mul(1u32 << shift)
}

/// 校验 `.novel` 目录并在其存在时注册 NonRecursive watch：
/// - `NotFound` 返回 `Ok(false)`（允许惰性创建，由项目根目录 watch 兜底）；
/// - 非目录、权限/其他 I/O 错误或 `watch()` 注册失败均返回 `Err`，绝不静默丢弃。
fn watch_novel_dir_with(
    novel_dir: &Path,
    watch_fn: &mut dyn FnMut(&Path) -> Result<(), String>,
) -> Result<bool, String> {
    match std::fs::metadata(novel_dir) {
        Ok(meta) if meta.is_dir() => {
            watch_fn(novel_dir)?;
            Ok(true)
        }
        Ok(_) => Err(format!(
            "Expected directory at '{}' but found non-directory",
            novel_dir.display()
        )),
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(false),
        Err(err) => Err(format!(
            "Failed to inspect '{}': {err}",
            novel_dir.display()
        )),
    }
}

fn watch_dir_non_recursive(watcher: &mut RecommendedWatcher, dir: &Path) -> Result<(), String> {
    watcher
        .watch(dir, RecursiveMode::NonRecursive)
        .map_err(|e| format!("Failed to watch '{}': {e}", dir.display()))
}

/// 归一化监听路径用于跨平台等值比较：
/// - Windows：剥离逐字前缀（`\\?\`、`\\?\UNC\`、`//?/`、`//?/UNC/`），统一分隔符为 `/`，
///   折叠冗余 `/`（保留 UNC 前导 `//` 与驱动器根 `c:/`）并转小写；
/// - 非 Windows：保留大小写敏感语义，折叠冗余 `/` 并剥离非根尾部 `/`。
fn normalize_watch_path_key_for_os(p: &Path, is_windows: bool) -> String {
    let raw = p.to_string_lossy();
    let stripped: std::borrow::Cow<'_, str> = if is_windows {
        if raw
            .get(..8)
            .is_some_and(|prefix| prefix.eq_ignore_ascii_case(r"\\?\UNC\"))
        {
            std::borrow::Cow::Owned(format!(r"\\{}", &raw[8..]))
        } else if let Some(rest) = raw.strip_prefix(r"\\?\") {
            std::borrow::Cow::Borrowed(rest)
        } else if raw
            .get(..8)
            .is_some_and(|prefix| prefix.eq_ignore_ascii_case("//?/UNC/"))
        {
            std::borrow::Cow::Owned(format!("//{}", &raw[8..]))
        } else if let Some(rest) = raw.strip_prefix("//?/") {
            std::borrow::Cow::Borrowed(rest)
        } else {
            raw
        }
    } else {
        raw
    };

    if !is_windows {
        let mut collapsed = String::with_capacity(stripped.len());
        let mut prev_slash = false;
        for ch in stripped.chars() {
            if ch == '/' {
                if !prev_slash {
                    collapsed.push('/');
                    prev_slash = true;
                }
            } else {
                collapsed.push(ch);
                prev_slash = false;
            }
        }
        while collapsed.len() > 1 && collapsed.ends_with('/') {
            collapsed.pop();
        }
        return collapsed;
    }

    let unified = stripped.replace('\\', "/");
    let is_unc = unified.starts_with("//");
    let mut collapsed = String::with_capacity(unified.len());
    if is_unc {
        collapsed.push_str("//");
    }
    let body = if is_unc {
        unified.trim_start_matches('/')
    } else {
        unified.as_str()
    };
    let mut prev_slash = false;
    for ch in body.chars() {
        if ch == '/' {
            if !prev_slash {
                collapsed.push('/');
                prev_slash = true;
            }
        } else {
            collapsed.push(ch);
            prev_slash = false;
        }
    }
    while collapsed.len() > 1 && collapsed.ends_with('/') {
        let bytes = collapsed.as_bytes();
        if (bytes.len() == 3 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':')
            || (is_unc && collapsed.len() <= 2)
        {
            break;
        }
        collapsed.pop();
    }
    collapsed.to_lowercase()
}

fn normalize_watch_path_key(p: &Path) -> String {
    normalize_watch_path_key_for_os(p, cfg!(windows))
}

fn paths_equal_platform(a: &Path, b: &Path) -> bool {
    normalize_watch_path_key(a) == normalize_watch_path_key(b)
}

fn forward_relevant_notify_event(
    result: notify::Result<Event>,
    status_path: &Path,
    novel_dir: &Path,
    tx: &mpsc::Sender<PathBuf>,
) {
    let Ok(event) = result else {
        log::warn!("[status-watcher] notify error: {result:?}");
        return;
    };
    let relevant = event.paths.iter().any(|p| {
        paths_equal_platform(p.as_path(), status_path)
            || paths_equal_platform(p.as_path(), novel_dir)
    });
    if !relevant {
        return;
    }
    for p in event.paths {
        let _ = tx.send(p);
    }
}

#[allow(clippy::too_many_arguments)]
fn run_status_watcher_loop_with(
    rx: mpsc::Receiver<PathBuf>,
    novel_dir: &Path,
    status_path: &Path,
    on_novel_dir_created: &mut dyn FnMut(&Path),
    read_fn: &mut ReadStatusMetaFn<'_>,
    emit_fn: &mut dyn FnMut(NovelStatusChangedPayload) -> Result<(), String>,
    wait_fn: &mut dyn FnMut(bool, u32) -> Duration,
) {
    let mut dirty = false;
    let mut retry_streak: u32 = 0;
    let mut last_content: Option<Vec<u8>> = None;
    loop {
        if !dirty {
            match rx.recv() {
                Ok(path) => {
                    // `.novel` 目录创建事件：动态补挂 NonRecursive watch（惰性生成场景）。
                    if paths_equal_platform(path.as_path(), novel_dir) {
                        on_novel_dir_created(novel_dir);
                    }
                    dirty = true;
                    retry_streak = 0;
                }
                Err(_) => break,
            }
            continue;
        }
        let wait = wait_fn(dirty, retry_streak);
        match rx.recv_timeout(wait) {
            Ok(path) => {
                // `.novel` 目录创建事件：动态补挂 NonRecursive watch（惰性生成场景）。
                if paths_equal_platform(path.as_path(), novel_dir) {
                    on_novel_dir_created(novel_dir);
                }
                dirty = true;
                retry_streak = 0;
            }
            Err(mpsc::RecvTimeoutError::Timeout) => {
                match sync_status_with_meta(
                    novel_dir,
                    status_path,
                    &mut last_content,
                    read_fn,
                    emit_fn,
                ) {
                    StatusSyncOutcome::Emitted | StatusSyncOutcome::Clean => {
                        dirty = false;
                        retry_streak = 0;
                    }
                    StatusSyncOutcome::RetryNeeded => {
                        retry_streak = retry_streak.saturating_add(1);
                    }
                }
            }
            Err(mpsc::RecvTimeoutError::Disconnected) => break,
        }
    }
}

/// 动态为惰性创建的 `.novel` 目录补挂 watch；失败时显式记录 `log::error!` 而非静默吞错。
fn attach_novel_dir_watch_in_worker(
    holder_weak: &std::sync::Weak<Mutex<Option<RecommendedWatcher>>>,
    novel_dir: &Path,
) {
    let Some(holder) = holder_weak.upgrade() else {
        return;
    };
    let mut guard = match holder.lock() {
        Ok(g) => g,
        Err(_) => {
            log::error!(
                "[status-watcher] holder mutex poisoned while attaching watch for '{}'",
                novel_dir.display()
            );
            return;
        }
    };
    let Some(w) = guard.as_mut() else {
        return;
    };
    if let Err(err) = watch_novel_dir_with(novel_dir, &mut |dir| watch_dir_non_recursive(w, dir)) {
        log::error!("[status-watcher] failed to dynamically watch `.novel` directory: {err}");
    }
}

fn format_create_watcher_err(e: notify::Error) -> String {
    format!("Failed to create status watcher: {e}")
}

fn init_watcher_holder(
    holder: &Mutex<Option<RecommendedWatcher>>,
    watcher: RecommendedWatcher,
) -> Result<(), &'static str> {
    let mut guard = holder
        .lock()
        .map_err(|_| "status watcher holder poisoned")?;
    *guard = Some(watcher);
    Ok(())
}

fn watch_project_and_novel(
    holder: &Mutex<Option<RecommendedWatcher>>,
    novel_dir: &Path,
    project: &Path,
) -> Result<(), String> {
    let mut guard = holder
        .lock()
        .map_err(|_| "status watcher holder poisoned")?;
    let w = guard.as_mut().ok_or("status watcher not initialized")?;
    watch_novel_dir_with(novel_dir, &mut |dir| watch_dir_non_recursive(w, dir))?;
    watch_dir_non_recursive(w, project)
}

fn store_watcher_holder(
    state: &StatusWatcherState,
    holder: Arc<Mutex<Option<RecommendedWatcher>>>,
) -> Result<(), &'static str> {
    let mut inner = state
        .inner
        .lock()
        .map_err(|_| "status watcher state poisoned")?;
    *inner = Some(holder);
    Ok(())
}

fn start_status_watcher_inner(
    state: &StatusWatcherState,
    project_path: &str,
    mut emit_fn: Box<dyn FnMut(NovelStatusChangedPayload) -> Result<(), String> + Send>,
) -> Result<(), String> {
    let project = Path::new(project_path);
    let novel_dir = project.join(NOVEL_DIR_NAME);
    let status_path = novel_dir.join(STATUS_FILE_NAME);

    // 停掉旧监听（切项目场景：旧 watcher 先释放，新 worker 启动）。
    let mut inner = state
        .inner
        .lock()
        .map_err(|_| "status watcher state poisoned")?;
    *inner = None;
    drop(inner);

    let (tx, rx) = mpsc::channel::<PathBuf>();
    let novel_for_worker = novel_dir.clone();
    let status_for_worker = status_path.clone();
    let holder: Arc<Mutex<Option<RecommendedWatcher>>> = Arc::new(Mutex::new(None));
    let holder_weak = Arc::downgrade(&holder);

    // ── 工作线程：空载阻塞 rx.recv() 零唤醒；dirty 时 500ms 去抖 + 失败保留 dirty 退避重试 + 内容 diff 防自写循环 ──
    std::thread::spawn(move || {
        run_status_watcher_loop_with(
            rx,
            &novel_for_worker,
            &status_for_worker,
            &mut |dir| attach_novel_dir_watch_in_worker(&holder_weak, dir),
            &mut read_status_bytes_and_mtime,
            &mut *emit_fn,
            &mut next_wait_duration,
        );
    });

    // ── notify 事件回调：只放行 status.json 与 `.novel` 目录事件 ──
    let tx_for_handler = tx.clone();
    let status_for_handler = status_path.clone();
    let novel_for_handler = novel_dir.clone();
    let watcher = RecommendedWatcher::new(
        move |result: notify::Result<Event>| {
            forward_relevant_notify_event(
                result,
                &status_for_handler,
                &novel_for_handler,
                &tx_for_handler,
            );
        },
        Config::default(),
    )
    .map_err(format_create_watcher_err)?;

    init_watcher_holder(&holder, watcher)?;

    // ── watch 路径：`.novel` 存在则单文件目录 NonRecursive；根目录 NonRecursive
    //    兜底捕获 `.novel` 惰性创建（worker 动态补挂）。 ──
    watch_project_and_novel(&holder, &novel_dir, project)?;

    store_watcher_holder(state, holder)?;
    Ok(())
}

/// 启动（或切换）`{project}/.novel/status.json` 监听。已存在的旧监听先停止。
/// 启动失败仅返回 Err，由调用方决定日志降级（不阻断项目打开）。
pub fn start_status_watcher<R: tauri::Runtime>(
    app: &AppHandle<R>,
    project_path: &str,
) -> Result<(), String> {
    let state = app
        .try_state::<StatusWatcherState>()
        .ok_or_else(|| "StatusWatcherState not managed".to_string())?;
    let app_for_worker = app.clone();
    start_status_watcher_inner(
        &state,
        project_path,
        Box::new(move |payload| app_for_worker.emit(EVENT_STATUS_CHANGED, payload).ctx_str()),
    )
}

/// 停止当前 status.json 监听（App 退出 / 关闭项目时调用）。
pub fn stop_status_watcher<R: tauri::Runtime>(app: &AppHandle<R>) {
    let Some(state) = app.try_state::<StatusWatcherState>() else {
        log::warn!("[status-watcher] stop: StatusWatcherState not managed");
        return;
    };
    let Ok(mut inner) = state.inner.lock() else {
        log::warn!("[status-watcher] stop: state poisoned");
        return;
    };
    *inner = None;
}

fn read_bytes_and_mtime_from(
    meta_res: std::io::Result<std::fs::Metadata>,
    reader: &mut dyn std::io::Read,
) -> std::io::Result<(Vec<u8>, i64)> {
    let (mtime, capacity) = match meta_res {
        Ok(meta) => {
            let mtime = meta
                .modified()
                .ok()
                .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                .map(|d| d.as_millis() as i64)
                .unwrap_or(0);
            let cap = usize::try_from(meta.len()).unwrap_or(0).min(1024 * 1024);
            (mtime, cap)
        }
        Err(_) => (0, 0),
    };
    let mut buf = Vec::with_capacity(capacity);
    reader.read_to_end(&mut buf)?;
    Ok((buf, mtime))
}

/// 单次打开文件句柄，同步读取 `file.metadata()`（mtime + 预分配容量）与完整内容，
/// 消除额外的 `std::fs::metadata` 路径解析 syscall。
fn read_status_bytes_and_mtime(path: &Path) -> std::io::Result<(Vec<u8>, i64)> {
    let mut file = std::fs::File::open(path)?;
    read_bytes_and_mtime_from(file.metadata(), &mut file)
}

/// 纯状态机核心：读取 status.json（含 mtime）并按变更决定是否推送：
/// - `ErrorKind::NotFound`：清空 `last_content = None`（确保重建后能重新触发推送），返回 `Clean`；
/// - 其他 I/O 错误（如 Windows 共享锁/权限拒访）：保留 `last_content` 并记告警，返回 `RetryNeeded`；
/// - `emit_fn` 失败：不推进 `last_content` 并记告警，返回 `RetryNeeded`；
/// - `emit_fn` 返回 `Ok(())` 后才推进 `last_content = Some(current)`。
type ReadStatusMetaFn<'a> = dyn FnMut(&Path) -> std::io::Result<(Vec<u8>, i64)> + 'a;

fn sync_status_with_meta(
    novel_dir: &Path,
    status_path: &Path,
    last_content: &mut Option<Vec<u8>>,
    read_fn: &mut ReadStatusMetaFn<'_>,
    emit_fn: &mut dyn FnMut(NovelStatusChangedPayload) -> Result<(), String>,
) -> StatusSyncOutcome {
    let (current, mtime) = match read_fn(status_path) {
        Ok(pair) => pair,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
            *last_content = None;
            return StatusSyncOutcome::Clean;
        }
        Err(err) => {
            log::warn!(
                "[status-watcher] failed to read '{}', retaining dirty for retry: {err}",
                status_path.display()
            );
            return StatusSyncOutcome::RetryNeeded;
        }
    };
    if last_content.as_deref() == Some(current.as_slice()) {
        return StatusSyncOutcome::Clean;
    }
    let project_id = novel_dir
        .parent()
        .map(|p| p.to_string_lossy().replace('\\', "/"))
        .unwrap_or_default();
    if let Err(err) = emit_fn(NovelStatusChangedPayload { project_id, mtime }) {
        log::warn!(
            "[status-watcher] failed to emit `{EVENT_STATUS_CHANGED}`, retaining dirty for retry: {err}"
        );
        return StatusSyncOutcome::RetryNeeded;
    }
    *last_content = Some(current);
    StatusSyncOutcome::Emitted
}

/// 去抖后处理：单次打开读取 status.json 与 mtime，内容与上次已发出的一致则不 emit（防自写循环），
/// 否则 emit `novel-status-changed` {projectId, mtime}。
#[cfg(test)]
fn emit_if_changed<R: tauri::Runtime>(
    app: &AppHandle<R>,
    novel_dir: &Path,
    status_path: &Path,
    last_content: &mut Option<Vec<u8>>,
) -> StatusSyncOutcome {
    sync_status_with_meta(
        novel_dir,
        status_path,
        last_content,
        &mut read_status_bytes_and_mtime,
        &mut |payload| app.emit(EVENT_STATUS_CHANGED, payload).ctx_str(),
    )
}

#[cfg(test)]
#[path = "status_watcher_tests.rs"]
mod tests;

#[cfg(test)]
#[path = "status_watcher_w3b_tests.rs"]
mod w3b_tests;

#[cfg(test)]
#[path = "status_watcher_w3c3_tests.rs"]
mod w3c3_tests;

#[cfg(test)]
#[path = "status_watcher_w3c6_tests.rs"]
mod w3c6_tests;
