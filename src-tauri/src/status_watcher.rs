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
fn watch_novel_dir_with<F>(novel_dir: &Path, watch_fn: F) -> Result<bool, String>
where
    F: FnOnce(&Path) -> Result<(), String>,
{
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
    if let Err(err) = watch_novel_dir_with(novel_dir, |dir| {
        w.watch(dir, RecursiveMode::NonRecursive)
            .map_err(|e| format!("Failed to watch '{}': {e}", dir.display()))
    }) {
        log::error!("[status-watcher] failed to dynamically watch `.novel` directory: {err}");
    }
}

/// 启动（或切换）`{project}/.novel/status.json` 监听。已存在的旧监听先停止。
/// 启动失败仅返回 Err，由调用方决定日志降级（不阻断项目打开）。
pub fn start_status_watcher(app: &AppHandle, project_path: &str) -> Result<(), String> {
    let project = Path::new(project_path);
    let novel_dir = project.join(NOVEL_DIR_NAME);
    let status_path = novel_dir.join(STATUS_FILE_NAME);

    let state: tauri::State<StatusWatcherState> = app.state();
    // 停掉旧监听（切项目场景：旧 watcher 先释放，新 worker 启动）。
    let mut inner = state
        .inner
        .lock()
        .map_err(|_| "status watcher state poisoned")?;
    *inner = None;
    drop(inner);

    let (tx, rx) = mpsc::channel::<PathBuf>();
    let app_for_worker = app.clone();
    let novel_for_worker = novel_dir.clone();
    let status_for_worker = status_path.clone();
    let holder: Arc<Mutex<Option<RecommendedWatcher>>> = Arc::new(Mutex::new(None));
    let holder_weak = Arc::downgrade(&holder);

    // ── 工作线程：空载阻塞 rx.recv() 零唤醒；dirty 时 500ms 去抖 + 失败保留 dirty 退避重试 + 内容 diff 防自写循环 ──
    std::thread::spawn(move || {
        let mut dirty = false;
        let mut retry_streak: u32 = 0;
        let mut last_content: Option<Vec<u8>> = None;
        loop {
            if !dirty {
                match rx.recv() {
                    Ok(path) => {
                        // `.novel` 目录创建事件：动态补挂 NonRecursive watch（惰性生成场景）。
                        if path == novel_for_worker {
                            attach_novel_dir_watch_in_worker(&holder_weak, &novel_for_worker);
                        }
                        dirty = true;
                        retry_streak = 0;
                    }
                    Err(_) => break,
                }
                continue;
            }
            let wait = next_wait_duration(dirty, retry_streak);
            match rx.recv_timeout(wait) {
                Ok(path) => {
                    // `.novel` 目录创建事件：动态补挂 NonRecursive watch（惰性生成场景）。
                    if path == novel_for_worker {
                        attach_novel_dir_watch_in_worker(&holder_weak, &novel_for_worker);
                    }
                    dirty = true;
                    retry_streak = 0;
                }
                Err(mpsc::RecvTimeoutError::Timeout) => {
                    match emit_if_changed(
                        &app_for_worker,
                        &novel_for_worker,
                        &status_for_worker,
                        &mut last_content,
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
    });

    // ── notify 事件回调：只放行 status.json 与 `.novel` 目录事件 ──
    let tx_for_handler = tx.clone();
    let status_for_handler = status_path.clone();
    let novel_for_handler = novel_dir.clone();
    let watcher = RecommendedWatcher::new(
        move |result: notify::Result<Event>| {
            let Ok(event) = result else {
                log::warn!("[status-watcher] notify error: {result:?}");
                return;
            };
            let relevant = event
                .paths
                .iter()
                .any(|p| *p == status_for_handler || *p == novel_for_handler);
            if !relevant {
                return;
            }
            for p in event.paths {
                let _ = tx_for_handler.send(p);
            }
        },
        Config::default(),
    )
    .map_err(|e| format!("Failed to create status watcher: {e}"))?;

    {
        let mut guard = holder
            .lock()
            .map_err(|_| "status watcher holder poisoned")?;
        *guard = Some(watcher);
    }

    // ── watch 路径：`.novel` 存在则单文件目录 NonRecursive；根目录 NonRecursive
    //    兜底捕获 `.novel` 惰性创建（worker 动态补挂）。 ──
    let watch_root_result = {
        let mut guard = holder
            .lock()
            .map_err(|_| "status watcher holder poisoned")?;
        let w = guard.as_mut().ok_or("status watcher not initialized")?;
        watch_novel_dir_with(&novel_dir, |dir| {
            w.watch(dir, RecursiveMode::NonRecursive)
                .map_err(|e| format!("Failed to watch '{}': {e}", dir.display()))
        })?;
        w.watch(project, RecursiveMode::NonRecursive)
            .map_err(|e| format!("Failed to watch '{}': {e}", project.display()))
    };
    watch_root_result?;

    let mut inner = state
        .inner
        .lock()
        .map_err(|_| "status watcher state poisoned")?;
    *inner = Some(holder);
    Ok(())
}

/// 停止当前 status.json 监听（App 退出 / 关闭项目时调用）。
pub fn stop_status_watcher(app: &AppHandle) {
    let state: tauri::State<StatusWatcherState> = app.state();
    let Ok(mut inner) = state.inner.lock() else {
        log::warn!("[status-watcher] stop: state poisoned");
        return;
    };
    *inner = None;
}

/// 单次打开文件句柄，同步读取 `file.metadata()`（mtime + 预分配容量）与完整内容，
/// 消除额外的 `std::fs::metadata` 路径解析 syscall。
fn read_status_bytes_and_mtime(path: &Path) -> std::io::Result<(Vec<u8>, i64)> {
    use std::io::Read;
    let mut file = std::fs::File::open(path)?;
    let (mtime, capacity) = match file.metadata() {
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
    file.read_to_end(&mut buf)?;
    Ok((buf, mtime))
}

/// 纯状态机核心：读取 status.json（含 mtime）并按变更决定是否推送：
/// - `ErrorKind::NotFound`：清空 `last_content = None`（确保重建后能重新触发推送），返回 `Clean`；
/// - 其他 I/O 错误（如 Windows 共享锁/权限拒访）：保留 `last_content` 并记告警，返回 `RetryNeeded`；
/// - `emit_fn` 失败：不推进 `last_content` 并记告警，返回 `RetryNeeded`；
/// - `emit_fn` 返回 `Ok(())` 后才推进 `last_content = Some(current)`。
fn sync_status_with_meta<R, E>(
    novel_dir: &Path,
    status_path: &Path,
    last_content: &mut Option<Vec<u8>>,
    read_fn: R,
    emit_fn: E,
) -> StatusSyncOutcome
where
    R: FnOnce(&Path) -> std::io::Result<(Vec<u8>, i64)>,
    E: FnOnce(NovelStatusChangedPayload) -> Result<(), String>,
{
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

#[cfg(test)]
fn sync_status_with<R, E>(
    novel_dir: &Path,
    status_path: &Path,
    last_content: &mut Option<Vec<u8>>,
    read_fn: R,
    emit_fn: E,
) -> StatusSyncOutcome
where
    R: FnOnce(&Path) -> std::io::Result<Vec<u8>>,
    E: FnOnce(NovelStatusChangedPayload) -> Result<(), String>,
{
    sync_status_with_meta(
        novel_dir,
        status_path,
        last_content,
        |p| read_fn(p).map(|bytes| (bytes, 0)),
        emit_fn,
    )
}

/// 去抖后处理：单次打开读取 status.json 与 mtime，内容与上次已发出的一致则不 emit（防自写循环），
/// 否则 emit `novel-status-changed` {projectId, mtime}。
fn emit_if_changed(
    app: &AppHandle,
    novel_dir: &Path,
    status_path: &Path,
    last_content: &mut Option<Vec<u8>>,
) -> StatusSyncOutcome {
    sync_status_with_meta(
        novel_dir,
        status_path,
        last_content,
        read_status_bytes_and_mtime,
        |payload| {
            app.emit(EVENT_STATUS_CHANGED, payload)
                .map_err(|e| e.to_string())
        },
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io;

    #[test]
    fn def_w2_033_transient_read_error_preserves_dirty_and_last_content() {
        let novel_dir = PathBuf::from("/tmp/proj/.novel");
        let status_path = novel_dir.join("status.json");
        let mut last_content = Some(br#"{"v":1}"#.to_vec());
        let mut emit_count = 0usize;

        let outcome = sync_status_with(
            &novel_dir,
            &status_path,
            &mut last_content,
            |_| {
                Err(io::Error::new(
                    io::ErrorKind::PermissionDenied,
                    "sharing violation",
                ))
            },
            |_| {
                emit_count += 1;
                Ok(())
            },
        );
        assert_eq!(outcome, StatusSyncOutcome::RetryNeeded);
        assert_eq!(emit_count, 0);
        assert_eq!(last_content.as_deref(), Some(br#"{"v":1}"#.as_slice()));
        assert_eq!(next_wait_duration(true, 0), DEBOUNCE_MS);
        assert_eq!(next_wait_duration(true, 1), Duration::from_millis(1000));
        assert_eq!(next_wait_duration(true, 10), Duration::from_millis(4000));
    }

    #[test]
    fn def_w2_033_not_found_clears_last_content_so_recreation_re_emits() {
        let novel_dir = PathBuf::from("/tmp/proj/.novel");
        let status_path = novel_dir.join("status.json");
        let mut last_content = Some(br#"{"v":1}"#.to_vec());
        let mut emitted = Vec::new();

        let deleted = sync_status_with(
            &novel_dir,
            &status_path,
            &mut last_content,
            |_| Err(io::Error::new(io::ErrorKind::NotFound, "gone")),
            |p| {
                emitted.push(p);
                Ok(())
            },
        );
        assert_eq!(deleted, StatusSyncOutcome::Clean);
        assert!(last_content.is_none());
        assert!(emitted.is_empty());

        // Recreating with identical bytes must trigger a fresh emit.
        let recreated = sync_status_with(
            &novel_dir,
            &status_path,
            &mut last_content,
            |_| Ok(br#"{"v":1}"#.to_vec()),
            |p| {
                emitted.push(p);
                Ok(())
            },
        );
        assert_eq!(recreated, StatusSyncOutcome::Emitted);
        assert_eq!(emitted.len(), 1);
        assert_eq!(last_content.as_deref(), Some(br#"{"v":1}"#.as_slice()));
    }

    #[test]
    fn def_w2_033_emit_failure_does_not_advance_last_content() {
        let novel_dir = PathBuf::from("/tmp/proj/.novel");
        let status_path = novel_dir.join("status.json");
        let mut last_content: Option<Vec<u8>> = None;

        let failed = sync_status_with(
            &novel_dir,
            &status_path,
            &mut last_content,
            |_| Ok(br#"{"v":2}"#.to_vec()),
            |_| Err("window unavailable".to_string()),
        );
        assert_eq!(failed, StatusSyncOutcome::RetryNeeded);
        assert!(last_content.is_none());

        let recovered = sync_status_with(
            &novel_dir,
            &status_path,
            &mut last_content,
            |_| Ok(br#"{"v":2}"#.to_vec()),
            |_| Ok(()),
        );
        assert_eq!(recovered, StatusSyncOutcome::Emitted);
        assert_eq!(last_content.as_deref(), Some(br#"{"v":2}"#.as_slice()));

        let deduped = sync_status_with(
            &novel_dir,
            &status_path,
            &mut last_content,
            |_| Ok(br#"{"v":2}"#.to_vec()),
            |_| panic!("identical content must not emit"),
        );
        assert_eq!(deduped, StatusSyncOutcome::Clean);
    }

    #[test]
    fn def_w2_033_watch_novel_dir_surfaces_watch_and_non_dir_errors() {
        let base = std::env::temp_dir().join(format!("niko-def-w2-033-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&base).unwrap();

        let missing = base.join(".novel");
        assert_eq!(
            watch_novel_dir_with(&missing, |_| Ok(())).expect("missing dir is allowed"),
            false
        );

        let file_novel = base.join(".novel-file");
        std::fs::write(&file_novel, b"not a dir").unwrap();
        let non_dir_err = watch_novel_dir_with(&file_novel, |_| Ok(()))
            .expect_err("non-directory must return Err");
        assert!(non_dir_err.contains("non-directory"), "{non_dir_err}");

        std::fs::create_dir_all(&missing).unwrap();
        let watch_err =
            watch_novel_dir_with(&missing, |_| Err("inotify limit reached".to_string()))
                .expect_err("watch registration error must surface");
        assert!(watch_err.contains("inotify limit reached"), "{watch_err}");
        assert_eq!(
            watch_novel_dir_with(&missing, |_| Ok(())).expect("watch ok"),
            true
        );

        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn read_status_bytes_and_mtime_reads_content_and_timestamp_in_single_open() {
        let base = std::env::temp_dir().join(format!("niko-status-meta-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&base).unwrap();
        let status_path = base.join("status.json");
        std::fs::write(&status_path, br#"{"chapter":42}"#).unwrap();

        let (bytes, mtime) = read_status_bytes_and_mtime(&status_path).expect("read ok");
        assert_eq!(bytes, br#"{"chapter":42}"#);
        assert!(mtime > 0, "expected positive epoch ms mtime, got {mtime}");

        let missing_err = read_status_bytes_and_mtime(&base.join("missing.json"))
            .expect_err("missing file must error");
        assert_eq!(missing_err.kind(), io::ErrorKind::NotFound);

        let _ = std::fs::remove_dir_all(&base);
    }
}
