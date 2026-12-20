// Copyright (c) 2024 Niko-hub contributors. MIT License.
// SPDX-License-Identifier: MIT

use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::panic::AssertUnwindSafe;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::mpsc;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use notify::{Config, Event, RecommendedWatcher, RecursiveMode, Watcher};
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, State};
use walkdir::WalkDir;

use crate::panic_guard::{run_guarded, run_guarded_async};

const EVENT_QUEUE_UPDATED: &str = "file-sync://queue-updated";
const EVENT_CHANGED: &str = "file-sync://changed";
const MAX_RETRY_COUNT: u32 = 3;
const QUEUE_EMIT_EVERY: usize = 25;
const PROCESS_BATCH_SIZE: usize = QUEUE_EMIT_EVERY;
const LINUX_RESCAN_INTERVAL_MS: i64 = 10_000;

pub use super::file_sync_store::mark_app_write_path;
use super::file_sync_store::{
    fast_meta_matches_snapshot_safely, file_meta_fast_from_metadata, hydrate_meta_hash,
    is_app_write_ignored, read_meta, read_meta_fast, read_queue, read_snapshot,
    relative_watch_path, reset_processing_tasks, resolve_task_meta_reuse_or_hash, with_queue_lock,
    write_queue, write_snapshot,
};
#[cfg(test)]
use super::file_sync_store::{queue_lock_for, write_task_meta_to_snapshot, SNAPSHOT_FILE};

// M2-1：watch-filter 纯函数层已剥离至 `file_sync_watch.rs`——fs_archive 模式：新文件 + 原文件 re-export，外部 import 面零变化。
#[cfg(all(test, windows))]
pub(crate) use super::file_sync_watch::normalize_path_key;
pub(crate) use super::file_sync_watch::{
    dedup_event_paths, drain_watcher_overflow, ensure_sync_dir, merge_kind, normalize_key,
    normalize_rel_path, normalize_source_watch_config, now_ms, should_descend_dir,
    should_watch_rel, stable_path_hash, supplemental_watch_dirs, SourceWatchRules,
};
#[cfg(test)]
pub(crate) use super::file_sync_watch::{path_key, write_json};
pub use super::file_sync_watch::{FileChangeKind, SourceWatchConfig};

static WATCHER_GENERATION: AtomicU64 = AtomicU64::new(0);

#[derive(Default)]
pub struct FileSyncState {
    inner: Mutex<FileSyncInner>,
}

impl FileSyncState {
    pub(crate) fn set_watcher(
        &self,
        watcher: Option<RecommendedWatcher>,
        project_id: Option<String>,
        project_path: Option<PathBuf>,
    ) -> Result<(Option<RecommendedWatcher>, Option<String>), String> {
        let mut inner = self.inner.lock().map_err(|_| "file sync state poisoned")?;
        let prev_watcher = std::mem::replace(&mut inner.watcher, watcher);
        inner.project_id = project_id;
        let prev_root = std::mem::replace(&mut inner.project_path, project_path)
            .map(|p| p.to_string_lossy().to_string());
        Ok((prev_watcher, prev_root))
    }

    pub(crate) fn take_watcher(
        &self,
    ) -> Result<(Option<RecommendedWatcher>, Option<String>), String> {
        self.set_watcher(None, None, None)
    }

    #[cfg(test)]
    pub(crate) fn clear_watcher(&self) -> Result<(), String> {
        self.take_watcher().map(|_| ())
    }

    /// 应用退出时的同步清理：递增监听代次以令后台监听线程尽快退出，并用 poison-safe 锁释放 watcher。
    pub fn stop_sync(&self) {
        WATCHER_GENERATION.fetch_add(1, Ordering::SeqCst);
        let (prev_watcher, prev_root) = {
            let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            inner.project_id = None;
            (inner.watcher.take(), inner.project_path.take())
        };
        drop(prev_watcher);
        if let Some(root) = prev_root {
            super::wiki_fts::evict_wiki_fts_ro_pool_for_project(&root.to_string_lossy());
        }
    }
}

#[derive(Default)]
struct FileSyncInner {
    watcher: Option<RecommendedWatcher>,
    project_id: Option<String>,
    project_path: Option<PathBuf>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileMeta {
    pub(super) hash: Option<String>,
    pub(super) size: u64,
    pub(super) mtime_ms: i64,
}

#[derive(Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct FileSnapshot {
    pub(super) version: u32,
    pub(super) updated_at: i64,
    pub(super) files: BTreeMap<String, FileMeta>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum FileChangeStatus {
    Pending,
    Processing,
    Done,
    Failed,
    Superseded,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileChangeTask {
    id: String,
    pub(super) project_id: String,
    pub(super) path: String,
    kind: FileChangeKind,
    pub(super) status: FileChangeStatus,
    hash_before: Option<String>,
    pub(super) hash_after: Option<String>,
    pub(super) size: Option<u64>,
    pub(super) mtime_ms: Option<i64>,
    created_at: i64,
    pub(super) updated_at: i64,
    retry_count: u32,
    pub(super) error: Option<String>,
    pub(super) needs_rerun: bool,
}

#[derive(Debug, Default, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileChangeQueue {
    pub(super) version: u32,
    pub(super) tasks: Vec<FileChangeTask>,
}

#[derive(Debug, Default, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileChangeRescanResult {
    queue: FileChangeQueue,
    changed_tasks: Vec<FileChangeTask>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct FileSyncPayload {
    project_id: String,
    tasks: Vec<FileChangeTask>,
}

fn prepare_project_file_watcher(
    project_id: &str,
    project_path: &str,
    source_watch_config: Option<SourceWatchConfig>,
    mut on_queue: impl FnMut(&FileChangeQueue),
    on_changed: impl FnMut(Vec<FileChangeTask>),
) -> Result<(PathBuf, SourceWatchConfig, u64), String> {
    crate::fs_scope::assert_path(Path::new(project_path), crate::fs_scope::Access::Write)?;
    let root = PathBuf::from(project_path);
    let source_watch_config = normalize_source_watch_config(source_watch_config);
    let watcher_generation = WATCHER_GENERATION.fetch_add(1, Ordering::SeqCst) + 1;
    ensure_sync_dir(&root)?;
    with_queue_lock(&root, || reset_processing_tasks(&root, project_id))?;
    enqueue_rescan_changes(&root, project_id, &source_watch_config)?;
    process_queue_inner(&root, project_id, &mut on_queue, on_changed)?;
    Ok((root, source_watch_config, watcher_generation))
}

fn spawn_file_watcher_worker(
    rx: mpsc::Receiver<PathBuf>,
    overflow_flag: Arc<AtomicBool>,
    app: AppHandle,
    root: PathBuf,
    project_id: String,
    source_watch_config: SourceWatchConfig,
    watcher_generation: u64,
) {
    std::thread::spawn(move || {
        let mut pending = BTreeSet::<PathBuf>::new();
        let mut last_periodic_rescan = now_ms();
        loop {
            if pending.is_empty() {
                drain_watcher_overflow(&overflow_flag, &mut pending, &root);
                if !pending.is_empty() {
                    continue;
                }
                if cfg!(target_os = "linux") {
                    // Linux 仅按剩余 10s 周期精确计算 recv_timeout，消除 700ms 空载唤醒。
                    let elapsed = now_ms().saturating_sub(last_periodic_rescan).max(0);
                    let remaining_ms = LINUX_RESCAN_INTERVAL_MS.saturating_sub(elapsed).max(0);
                    if remaining_ms == 0 {
                        maybe_periodic_rescan(
                            &app,
                            &root,
                            &project_id,
                            &source_watch_config,
                            watcher_generation,
                            &mut last_periodic_rescan,
                        );
                        continue;
                    }
                    match rx.recv_timeout(Duration::from_millis(remaining_ms as u64)) {
                        Ok(path) => {
                            pending.insert(path);
                            let mut drained: usize = 0;
                            while let Ok(path) = rx.try_recv() {
                                pending.insert(path);
                                drained += 1;
                                if drained.is_multiple_of(256) {
                                    drain_watcher_overflow(&overflow_flag, &mut pending, &root);
                                }
                            }
                            drain_watcher_overflow(&overflow_flag, &mut pending, &root);
                        }
                        Err(mpsc::RecvTimeoutError::Timeout) => {
                            drain_watcher_overflow(&overflow_flag, &mut pending, &root);
                            if pending.is_empty() {
                                maybe_periodic_rescan(
                                    &app,
                                    &root,
                                    &project_id,
                                    &source_watch_config,
                                    watcher_generation,
                                    &mut last_periodic_rescan,
                                );
                            }
                        }
                        Err(mpsc::RecvTimeoutError::Disconnected) => break,
                    }
                } else {
                    // 非 Linux 平台空载时阻塞等待事件或通道关闭，彻底消除 700ms 周期唤醒。
                    match rx.recv() {
                        Ok(path) => {
                            pending.insert(path);
                            let mut drained: usize = 0;
                            while let Ok(path) = rx.try_recv() {
                                pending.insert(path);
                                drained += 1;
                                if drained.is_multiple_of(256) {
                                    drain_watcher_overflow(&overflow_flag, &mut pending, &root);
                                }
                            }
                            drain_watcher_overflow(&overflow_flag, &mut pending, &root);
                        }
                        Err(_) => break,
                    }
                }
                continue;
            }

            // 存在待防抖路径时使用 700ms 静默窗口合并突发事件。
            match rx.recv_timeout(Duration::from_millis(700)) {
                Ok(path) => {
                    pending.insert(path);
                    let mut drained: usize = 0;
                    while let Ok(path) = rx.try_recv() {
                        pending.insert(path);
                        drained += 1;
                        if drained.is_multiple_of(256) {
                            drain_watcher_overflow(&overflow_flag, &mut pending, &root);
                        }
                    }
                    drain_watcher_overflow(&overflow_flag, &mut pending, &root);
                }
                Err(mpsc::RecvTimeoutError::Timeout) => {
                    drain_watcher_overflow(&overflow_flag, &mut pending, &root);
                    let paths = pending.iter().cloned().collect::<Vec<_>>();
                    pending.clear();
                    let result = std::panic::catch_unwind(AssertUnwindSafe(|| {
                        handle_changed_paths(
                            &app,
                            &root,
                            &project_id,
                            &source_watch_config,
                            watcher_generation,
                            paths,
                        )
                    }));
                    match result {
                        Ok(Ok(())) => {}
                        Ok(Err(err)) => log::error!("[file-sync] change handling failed: {err}"),
                        Err(_) => log::error!("[file-sync] watcher worker recovered from panic"),
                    }
                    maybe_periodic_rescan(
                        &app,
                        &root,
                        &project_id,
                        &source_watch_config,
                        watcher_generation,
                        &mut last_periodic_rescan,
                    );
                }
                Err(mpsc::RecvTimeoutError::Disconnected) => break,
            }
        }
    });
}

fn start_project_file_watcher_blocking(
    app: &AppHandle,
    project_id: &str,
    project_path: &str,
    source_watch_config: Option<SourceWatchConfig>,
) -> Result<(RecommendedWatcher, PathBuf, FileChangeQueue), String> {
    let (root, source_watch_config, watcher_generation) = prepare_project_file_watcher(
        project_id,
        project_path,
        source_watch_config,
        |queue| emit_queue(app, project_id, queue),
        |tasks| emit_changed_batch(app, project_id, tasks),
    )?;

    let (tx, rx) = mpsc::sync_channel::<PathBuf>(8_192);
    let overflow_flag = Arc::new(AtomicBool::new(false));
    spawn_file_watcher_worker(
        rx,
        Arc::clone(&overflow_flag),
        app.clone(),
        root.clone(),
        project_id.to_string(),
        source_watch_config,
        watcher_generation,
    );

    let tx_for_watcher = tx.clone();
    let root_for_error = root.clone();
    let overflow_for_watcher = Arc::clone(&overflow_flag);
    let mut watcher = RecommendedWatcher::new(
        move |res: notify::Result<Event>| match res {
            Ok(event) => {
                for path in dedup_event_paths(event.paths) {
                    if tx_for_watcher.try_send(path).is_err() {
                        // per-watcher 溢出标志：channel 已满时 try_send(root) 也会失败
                        overflow_for_watcher.store(true, Ordering::Relaxed);
                        break;
                    }
                }
            }
            Err(err) => {
                log::warn!("[file-sync] watcher error; scheduling rescan: {err}");
                if tx_for_watcher.try_send(root_for_error.clone()).is_err() {
                    overflow_for_watcher.store(true, Ordering::Relaxed);
                }
            }
        },
        Config::default(),
    )
    .map_err(|e| format!("Failed to create file watcher: {e}"))?;
    watcher
        .watch(&root, RecursiveMode::Recursive)
        .map_err(|e| format!("Failed to watch '{}': {e}", root.display()))?;
    for path in supplemental_watch_dirs(&root) {
        if let Err(err) = watcher.watch(&path, RecursiveMode::Recursive) {
            log::warn!(
                "[file-sync] failed to add supplemental watch '{}': {err}",
                path.display()
            );
        }
    }

    let queue = with_queue_lock(&root, || read_queue(&root))?;
    Ok((watcher, root, queue))
}

async fn run_file_sync_blocking<T, F>(op: &'static str, work: F) -> Result<T, String>
where
    T: Send + 'static,
    F: FnOnce() -> Result<T, String> + Send + 'static,
{
    tauri::async_runtime::spawn_blocking(move || run_guarded(op, work))
        .await
        .map_err(|e| format!("{op} task failed: {e}"))?
}

#[tauri::command]
pub async fn start_project_file_watcher(
    app: AppHandle,
    state: State<'_, FileSyncState>,
    project_id: String,
    project_path: String,
    source_watch_config: Option<SourceWatchConfig>,
) -> Result<FileChangeQueue, String> {
    run_guarded_async("start_project_file_watcher", async move {
        crate::app_lock::require_unlocked_async().await?;
        let app_for_task = app.clone();
        let pid_for_task = project_id.clone();
        let (watcher, root, queue) =
            run_file_sync_blocking("start_project_file_watcher", move || {
                start_project_file_watcher_blocking(
                    &app_for_task,
                    &pid_for_task,
                    &project_path,
                    source_watch_config,
                )
            })
            .await?;

        let new_root = root.to_string_lossy().to_string();
        let (prev_watcher, prev_root) =
            state.set_watcher(Some(watcher), Some(project_id.clone()), Some(root))?;
        if let Some(old_root) =
            prev_root.filter(|old| !super::wiki_fts::same_wiki_fts_project(old, &new_root))
        {
            super::wiki_fts::evict_wiki_fts_ro_pool_for_project(&old_root);
        }
        if let Some(prev_watcher) = prev_watcher {
            let _ = tauri::async_runtime::spawn_blocking(move || drop(prev_watcher)).await;
        }
        emit_queue(&app, &project_id, &queue);
        Ok(queue)
    })
    .await
}

#[tauri::command]
pub async fn stop_project_file_watcher(state: State<'_, FileSyncState>) -> Result<(), String> {
    run_guarded_async("stop_project_file_watcher", async move {
        crate::app_lock::require_unlocked_async().await?;
        WATCHER_GENERATION.fetch_add(1, Ordering::SeqCst);
        let (old_watcher, old_root) = state.take_watcher()?;
        if let Some(root) = old_root {
            super::wiki_fts::evict_wiki_fts_ro_pool_for_project(&root);
        }
        if let Some(watcher) = old_watcher {
            let _ = tauri::async_runtime::spawn_blocking(move || drop(watcher)).await;
        }
        Ok(())
    })
    .await
}

fn rescan_project_files_inner(
    project_id: &str,
    project_path: &str,
    source_watch_config: Option<SourceWatchConfig>,
    mut on_queue: impl FnMut(&FileChangeQueue),
    on_changed: impl FnMut(Vec<FileChangeTask>),
) -> Result<FileChangeRescanResult, String> {
    crate::fs_scope::assert_path(Path::new(project_path), crate::fs_scope::Access::Write)?;
    let root = PathBuf::from(project_path);
    let source_watch_config = normalize_source_watch_config(source_watch_config);
    ensure_sync_dir(&root)?;
    enqueue_rescan_changes(&root, project_id, &source_watch_config)?;
    let (changed_tasks, queue) =
        process_queue_with_final_queue(&root, project_id, &mut on_queue, on_changed)?;
    on_queue(&queue);
    Ok(FileChangeRescanResult {
        queue,
        changed_tasks,
    })
}

#[tauri::command]
pub async fn rescan_project_files(
    app: AppHandle,
    project_id: String,
    project_path: String,
    source_watch_config: Option<SourceWatchConfig>,
) -> Result<FileChangeRescanResult, String> {
    run_file_sync_blocking("rescan_project_files", move || {
        rescan_project_files_inner(
            &project_id,
            &project_path,
            source_watch_config,
            |queue| emit_queue(&app, &project_id, queue),
            |tasks| emit_changed_batch(&app, &project_id, tasks),
        )
    })
    .await
}

fn retry_file_change_task_inner(
    project_id: &str,
    project_path: &str,
    task_id: &str,
    mut on_queue: impl FnMut(&FileChangeQueue),
    on_changed: impl FnMut(Vec<FileChangeTask>),
) -> Result<FileChangeQueue, String> {
    crate::fs_scope::assert_path(Path::new(project_path), crate::fs_scope::Access::Write)?;
    let root = PathBuf::from(project_path);
    with_queue_lock(&root, || {
        let mut queue = read_queue(&root)?;
        let now = now_ms();
        for task in &mut queue.tasks {
            if task.id == task_id && task.project_id == project_id {
                task.status = FileChangeStatus::Pending;
                task.error = None;
                task.retry_count = 0;
                task.needs_rerun = false;
                task.updated_at = now;
            }
        }
        write_queue(&root, &queue)
    })?;
    let (_, queue) = process_queue_with_final_queue(&root, project_id, &mut on_queue, on_changed)?;
    on_queue(&queue);
    Ok(queue)
}

#[tauri::command]
pub async fn retry_file_change_task(
    app: AppHandle,
    project_id: String,
    project_path: String,
    task_id: String,
) -> Result<FileChangeQueue, String> {
    run_file_sync_blocking("retry_file_change_task", move || {
        retry_file_change_task_inner(
            &project_id,
            &project_path,
            &task_id,
            |queue| emit_queue(&app, &project_id, queue),
            |tasks| emit_changed_batch(&app, &project_id, tasks),
        )
    })
    .await
}

fn ignore_file_change_task_inner(
    project_id: &str,
    project_path: &str,
    task_id: &str,
    mut on_queue: impl FnMut(&FileChangeQueue),
) -> Result<FileChangeQueue, String> {
    crate::fs_scope::assert_path(Path::new(project_path), crate::fs_scope::Access::Write)?;
    let root = PathBuf::from(project_path);
    let queue = with_queue_lock(&root, || {
        let mut queue = read_queue(&root)?;
        queue
            .tasks
            .retain(|task| !(task.id == task_id && task.project_id == project_id));
        write_queue(&root, &queue)?;
        Ok(queue)
    })?;
    on_queue(&queue);
    Ok(queue)
}

#[tauri::command]
pub async fn ignore_file_change_task(
    app: AppHandle,
    project_id: String,
    project_path: String,
    task_id: String,
) -> Result<FileChangeQueue, String> {
    run_file_sync_blocking("ignore_file_change_task", move || {
        ignore_file_change_task_inner(&project_id, &project_path, &task_id, |q| {
            emit_queue(&app, &project_id, q)
        })
    })
    .await
}

fn handle_changed_paths(
    app: &AppHandle,
    root: &Path,
    project_id: &str,
    source_watch_config: &SourceWatchConfig,
    watcher_generation: u64,
    paths: Vec<PathBuf>,
) -> Result<(), String> {
    if !is_active_watcher_generation(watcher_generation) {
        return Ok(());
    }
    let rules = SourceWatchRules::new(source_watch_config);
    let mut rels = BTreeSet::<String>::new();
    let mut app_written_rels = BTreeSet::<String>::new();
    let snapshot = with_queue_lock(root, || read_snapshot(root))?;
    for path in paths {
        if is_app_write_ignored(&path) {
            collect_known_paths(root, &path, &snapshot, &mut app_written_rels, &rules);
            continue;
        }
        if path.is_dir() {
            for entry in WalkDir::new(&path)
                .into_iter()
                .filter_entry(|e| {
                    !e.file_type().is_dir() || should_descend_dir(root, e.path(), &rules)
                })
                .filter_map(Result::ok)
            {
                if entry.file_type().is_file() && !is_app_write_ignored(entry.path()) {
                    if let Some(rel) = relative_watch_path(
                        root,
                        entry.path(),
                        &rules,
                        entry.metadata().ok().map(|m| m.len()),
                    ) {
                        rels.insert(rel);
                    }
                }
            }
        } else if let Some(rel) = relative_watch_path(root, &path, &rules, None) {
            rels.insert(rel);
        } else if path_is_confirmed_absent(&path) {
            collect_known_paths(root, &path, &snapshot, &mut rels, &rules);
        }
    }
    if !app_written_rels.is_empty() {
        sync_snapshot_paths(root, app_written_rels)?;
    }
    if rels.is_empty() {
        return Ok(());
    }
    if !is_active_watcher_generation(watcher_generation) {
        return Ok(());
    }
    enqueue_paths(root, project_id, rels)?;
    if !is_active_watcher_generation(watcher_generation) {
        return Ok(());
    }
    let (_, queue) = process_queue(app, root, project_id)?;
    if !is_active_watcher_generation(watcher_generation) {
        return Ok(());
    }
    emit_queue(app, project_id, &queue);
    Ok(())
}

fn maybe_periodic_rescan(
    app: &AppHandle,
    root: &Path,
    project_id: &str,
    source_watch_config: &SourceWatchConfig,
    watcher_generation: u64,
    last_periodic_rescan: &mut i64,
) {
    if !cfg!(target_os = "linux") || now_ms() - *last_periodic_rescan < LINUX_RESCAN_INTERVAL_MS {
        return;
    }
    *last_periodic_rescan = now_ms();
    let result = std::panic::catch_unwind(AssertUnwindSafe(|| {
        rescan_watch_roots(
            app,
            root,
            project_id,
            source_watch_config,
            watcher_generation,
        )
    }));
    match result {
        Ok(Ok(())) => {}
        Ok(Err(err)) => log::error!("[file-sync] periodic rescan failed: {err}"),
        Err(_) => log::error!("[file-sync] periodic rescan recovered from panic"),
    }
}

fn rescan_watch_roots(
    app: &AppHandle,
    root: &Path,
    project_id: &str,
    source_watch_config: &SourceWatchConfig,
    watcher_generation: u64,
) -> Result<(), String> {
    if !is_active_watcher_generation(watcher_generation) {
        return Ok(());
    }
    enqueue_rescan_changes_for_prefixes(
        root,
        project_id,
        &["raw/sources", "QM", "wiki", "purpose.md", "schema.md"],
        source_watch_config,
    )?;
    if !is_active_watcher_generation(watcher_generation) {
        return Ok(());
    }
    let (_, queue) = process_queue(app, root, project_id)?;
    if !is_active_watcher_generation(watcher_generation) {
        return Ok(());
    }
    emit_queue(app, project_id, &queue);
    Ok(())
}

fn is_active_watcher_generation(generation: u64) -> bool {
    WATCHER_GENERATION.load(Ordering::SeqCst) == generation
}

/// 仅当操作系统明确返回 `ErrorKind::NotFound` 时才判定路径已删除。
/// 权限拒绝、文件锁或其它瞬态 I/O 错误返回 `false`，避免误触发级联删除。
fn path_is_confirmed_absent(path: &Path) -> bool {
    matches!(fs::symlink_metadata(path), Err(e) if e.kind() == std::io::ErrorKind::NotFound)
}

fn collect_known_paths(
    root: &Path,
    path: &Path,
    snapshot: &FileSnapshot,
    rels: &mut BTreeSet<String>,
    rules: &SourceWatchRules,
) {
    if path.is_dir() {
        for entry in WalkDir::new(path)
            .into_iter()
            .filter_entry(|e| !e.file_type().is_dir() || should_descend_dir(root, e.path(), rules))
            .filter_map(Result::ok)
        {
            if entry.file_type().is_file() {
                if let Some(rel) = relative_watch_path(
                    root,
                    entry.path(),
                    rules,
                    entry.metadata().ok().map(|m| m.len()),
                ) {
                    rels.insert(rel);
                }
            }
        }
        return;
    }

    let Ok(rel_path) = path.strip_prefix(root) else {
        return;
    };
    let Some(rel) = normalize_rel_path(rel_path) else {
        return;
    };
    if path_is_confirmed_absent(path) {
        for known in snapshot.files.keys() {
            if known == &rel || known.starts_with(&format!("{rel}/")) {
                rels.insert(known.clone());
            }
        }
        return;
    }

    if should_watch_rel(&rel, rules) {
        rels.insert(rel);
    }
}

fn sync_snapshot_paths(root: &Path, rels: BTreeSet<String>) -> Result<(), String> {
    let metas = rels
        .into_iter()
        .map(|rel| read_meta(root, &rel).map(|meta| (rel, meta)))
        .collect::<Result<Vec<_>, _>>()?;

    with_queue_lock(root, || {
        let mut snapshot = read_snapshot(root)?;
        for (rel, meta) in metas {
            match meta {
                Some(meta) => {
                    snapshot.files.insert(rel, meta);
                }
                None => {
                    snapshot.files.remove(&rel);
                }
            }
        }
        snapshot.version = 1;
        snapshot.updated_at = now_ms();
        write_snapshot(root, &snapshot)
    })
}

fn enqueue_rescan_changes(
    root: &Path,
    project_id: &str,
    source_watch_config: &SourceWatchConfig,
) -> Result<(), String> {
    let rules = SourceWatchRules::new(source_watch_config);
    let snapshot = with_queue_lock(root, || read_snapshot(root))?;
    let now = now_ms();
    let mut rels = BTreeSet::<String>::new();
    for entry in WalkDir::new(root)
        .into_iter()
        .filter_entry(|e| !e.file_type().is_dir() || should_descend_dir(root, e.path(), &rules))
        .filter_map(Result::ok)
    {
        if entry.file_type().is_file() {
            let meta = entry.metadata().ok();
            let size = meta.as_ref().map(|m| m.len());
            if let Some(rel) = relative_watch_path(root, entry.path(), &rules, size) {
                if let Some(fast) = meta.as_ref().and_then(file_meta_fast_from_metadata) {
                    if fast_meta_matches_snapshot_safely(
                        snapshot.files.get(&rel),
                        &fast,
                        now,
                        snapshot.updated_at,
                    ) {
                        continue;
                    }
                }
                rels.insert(rel);
            }
        }
    }

    for rel in snapshot.files.keys() {
        if path_is_confirmed_absent(&root.join(rel)) {
            rels.insert(rel.clone());
        }
    }
    if rels.is_empty() {
        return Ok(());
    }
    enqueue_paths_with_snapshot(root, project_id, rels, snapshot)
}

fn enqueue_rescan_changes_for_prefixes(
    root: &Path,
    project_id: &str,
    prefixes: &[&str],
    source_watch_config: &SourceWatchConfig,
) -> Result<(), String> {
    let rules = SourceWatchRules::new(source_watch_config);
    let mut rels = BTreeSet::<String>::new();
    let snapshot = with_queue_lock(root, || read_snapshot(root))?;
    let now = now_ms();
    for prefix in prefixes {
        let path = root.join(prefix);
        if path.is_file() {
            let meta = fs::metadata(&path).ok();
            if let Some(rel) =
                relative_watch_path(root, &path, &rules, meta.as_ref().map(|m| m.len()))
            {
                let old = snapshot.files.get(&rel);
                let fast = match meta.as_ref().and_then(file_meta_fast_from_metadata) {
                    Some(fast) => Some(fast),
                    None => read_meta_fast(root, &rel)?,
                };
                let unchanged = fast.as_ref().is_some_and(|fast_meta| {
                    fast_meta_matches_snapshot_safely(old, fast_meta, now, snapshot.updated_at)
                });
                if !unchanged && (old.is_some() || fast.is_some()) {
                    rels.insert(rel);
                }
            }
        } else if path.is_dir() {
            for entry in WalkDir::new(&path)
                .into_iter()
                .filter_entry(|e| {
                    !e.file_type().is_dir() || should_descend_dir(root, e.path(), &rules)
                })
                .filter_map(Result::ok)
            {
                if entry.file_type().is_file() {
                    let meta = entry.metadata().ok();
                    if let Some(rel) = relative_watch_path(
                        root,
                        entry.path(),
                        &rules,
                        meta.as_ref().map(|m| m.len()),
                    ) {
                        let old = snapshot.files.get(&rel);
                        let fast = match meta.as_ref().and_then(file_meta_fast_from_metadata) {
                            Some(fast) => Some(fast),
                            None => read_meta_fast(root, &rel)?,
                        };
                        let unchanged = fast.as_ref().is_some_and(|fast_meta| {
                            fast_meta_matches_snapshot_safely(
                                old,
                                fast_meta,
                                now,
                                snapshot.updated_at,
                            )
                        });
                        if !unchanged && (old.is_some() || fast.is_some()) {
                            rels.insert(rel);
                        }
                    }
                }
            }
        }
    }

    for rel in snapshot.files.keys() {
        if prefixes
            .iter()
            .any(|prefix| rel == *prefix || rel.starts_with(&format!("{prefix}/")))
            && path_is_confirmed_absent(&root.join(rel))
        {
            rels.insert(rel.clone());
        }
    }

    if rels.is_empty() {
        return Ok(());
    }
    enqueue_paths_with_snapshot(root, project_id, rels, snapshot)
}

fn enqueue_paths(root: &Path, project_id: &str, rels: BTreeSet<String>) -> Result<(), String> {
    if rels.is_empty() {
        return Ok(());
    }
    let snapshot = with_queue_lock(root, || read_snapshot(root))?;
    enqueue_paths_with_snapshot(root, project_id, rels, snapshot)
}

fn enqueue_paths_with_snapshot(
    root: &Path,
    project_id: &str,
    rels: BTreeSet<String>,
    snapshot: FileSnapshot,
) -> Result<(), String> {
    let now = now_ms();
    let mut changes = Vec::new();

    for rel in rels {
        let old = snapshot.files.get(&rel).cloned();
        // 先执行廉价 (size, mtime_ms) 比对：对已稳定且与快照一致的文件直接跳过全文件 MD5。
        let fast = read_meta_fast(root, &rel)?;
        let new = match fast {
            None => None,
            Some(fast_meta) => {
                if fast_meta_matches_snapshot_safely(
                    old.as_ref(),
                    &fast_meta,
                    now,
                    snapshot.updated_at,
                ) {
                    continue;
                }
                // Intentional TOCTOU trade-off: hashing runs outside the queue lock;
                // redundant tasks self-correct when committed back to snapshot.
                hydrate_meta_hash(root, &rel, fast_meta)?
            }
        };
        if old.as_ref().map(|m| (&m.hash, m.size)) == new.as_ref().map(|m| (&m.hash, m.size)) {
            continue;
        }

        let kind = match (&old, &new) {
            (None, Some(_)) => FileChangeKind::Created,
            (Some(_), None) => FileChangeKind::Deleted,
            (Some(_), Some(_)) => FileChangeKind::Modified,
            (None, None) => continue,
        };
        changes.push((rel, kind, old, new));
    }

    if changes.is_empty() {
        return Ok(());
    }

    with_queue_lock(root, || {
        let mut queue = read_queue(root)?;
        for (rel, kind, old, new) in changes {
            upsert_task(&mut queue, project_id, &rel, kind, old, new, now);
        }
        write_queue(root, &queue)
    })
}

fn upsert_task(
    queue: &mut FileChangeQueue,
    project_id: &str,
    rel: &str,
    kind: FileChangeKind,
    old: Option<FileMeta>,
    new: Option<FileMeta>,
    now: i64,
) {
    if let Some(task) = queue.tasks.iter_mut().find(|t| {
        t.project_id == project_id
            && normalize_key(&t.path) == normalize_key(rel)
            && matches!(
                t.status,
                FileChangeStatus::Pending | FileChangeStatus::Processing | FileChangeStatus::Failed
            )
    }) {
        task.kind = merge_kind(&task.kind, &kind);
        task.hash_after = new.as_ref().and_then(|m| m.hash.clone());
        task.size = new.as_ref().map(|m| m.size);
        task.mtime_ms = new.as_ref().map(|m| m.mtime_ms);
        task.updated_at = now;
        if task.status == FileChangeStatus::Failed {
            if task.retry_count < MAX_RETRY_COUNT {
                task.status = FileChangeStatus::Pending;
                task.error = None;
            } else {
                task.error = Some(format!("Retry limit reached ({MAX_RETRY_COUNT})"));
            }
        } else if task.status == FileChangeStatus::Processing {
            task.needs_rerun = true;
            task.error = None;
        } else {
            task.error = None;
        }
        return;
    }

    queue.tasks.push(FileChangeTask {
        id: format!("change_{}_{}", now, stable_path_hash(rel)),
        project_id: project_id.to_string(),
        path: rel.to_string(),
        kind,
        status: FileChangeStatus::Pending,
        hash_before: old.and_then(|m| m.hash),
        hash_after: new.as_ref().and_then(|m| m.hash.clone()),
        size: new.as_ref().map(|m| m.size),
        mtime_ms: new.as_ref().map(|m| m.mtime_ms),
        created_at: now,
        updated_at: now,
        retry_count: 0,
        error: None,
        needs_rerun: false,
    });
}

fn process_queue(
    app: &AppHandle,
    root: &Path,
    project_id: &str,
) -> Result<(Vec<FileChangeTask>, FileChangeQueue), String> {
    process_queue_with_final_queue(
        root,
        project_id,
        |queue| emit_queue(app, project_id, queue),
        |tasks| emit_changed_batch(app, project_id, tasks),
    )
}

fn process_queue_inner(
    root: &Path,
    project_id: &str,
    on_queue: impl FnMut(&FileChangeQueue),
    on_changed: impl FnMut(Vec<FileChangeTask>),
) -> Result<Vec<FileChangeTask>, String> {
    process_queue_with_final_queue(root, project_id, on_queue, on_changed).map(|(tasks, _)| tasks)
}

fn process_queue_with_final_queue(
    root: &Path,
    project_id: &str,
    mut on_queue: impl FnMut(&FileChangeQueue),
    mut on_changed: impl FnMut(Vec<FileChangeTask>),
) -> Result<(Vec<FileChangeTask>, FileChangeQueue), String> {
    let mut changed_tasks = Vec::<FileChangeTask>::new();
    let mut all_changed_tasks = Vec::<FileChangeTask>::new();
    let mut processed_since_emit = 0_usize;
    let mut emitted_processing = false;
    loop {
        let pick_result = with_queue_lock(root, || {
            let mut queue = read_queue(root)?;
            let now = now_ms();
            let mut picked = Vec::new();
            for task in &mut queue.tasks {
                if task.project_id == project_id && task.status == FileChangeStatus::Pending {
                    task.status = FileChangeStatus::Processing;
                    task.updated_at = now;
                    picked.push(task.clone());
                    if picked.len() >= PROCESS_BATCH_SIZE {
                        break;
                    }
                }
            }
            if picked.is_empty() {
                return Ok((Vec::new(), queue));
            }
            write_queue(root, &queue)?;
            Ok((picked, queue))
        });
        let (picked, queue) = match pick_result {
            Ok(result) => result,
            Err(err) => {
                on_changed(changed_tasks);
                return Err(err);
            }
        };
        if picked.is_empty() {
            on_changed(changed_tasks);
            on_queue(&queue);
            return Ok((all_changed_tasks, queue));
        }
        if !emitted_processing {
            emitted_processing = true;
            on_queue(&queue);
        }

        // 在队列锁外为整批任务复用或补算元数据（零锁竞争、消除二次 MD5）。
        let batch_metas: Vec<(FileChangeTask, Result<Option<FileMeta>, String>)> = picked
            .into_iter()
            .map(|task| {
                let meta_result = resolve_task_meta_reuse_or_hash(root, &task);
                (task, meta_result)
            })
            .collect();

        // 单次持队列锁合并整批 snapshot 与 queue 变更，每批仅原子落盘一次（保留 sync_all），
        // 并直接返回内存中的 queue，消除尾部冗余 read_queue。
        let update_result = with_queue_lock(root, || {
            let mut queue = read_queue(root)?;
            let mut snapshot = read_snapshot(root)?;
            let mut snapshot_dirty = false;
            let mut batch_done = Vec::with_capacity(batch_metas.len());
            let now = now_ms();

            for (task, meta_result) in batch_metas {
                if let Some(current) = queue.tasks.iter_mut().find(|t| t.id == task.id) {
                    if current.status != FileChangeStatus::Processing
                        || current.updated_at != task.updated_at
                    {
                        if current.status == FileChangeStatus::Processing && current.needs_rerun {
                            current.status = FileChangeStatus::Pending;
                            current.needs_rerun = false;
                            current.updated_at = now;
                        }
                    } else {
                        match meta_result {
                            Ok(meta) => {
                                match meta {
                                    Some(meta) => {
                                        snapshot.files.insert(task.path.clone(), meta);
                                    }
                                    None => {
                                        snapshot.files.remove(&task.path);
                                    }
                                }
                                snapshot_dirty = true;
                                if current.needs_rerun {
                                    current.status = FileChangeStatus::Pending;
                                    current.needs_rerun = false;
                                } else {
                                    current.status = FileChangeStatus::Done;
                                }
                                current.error = None;
                            }
                            Err(err) => {
                                current.status = FileChangeStatus::Failed;
                                current.error = Some(err);
                                current.retry_count += 1;
                            }
                        }
                        current.updated_at = now;
                        batch_done.push(task);
                    }
                }
            }

            if snapshot_dirty {
                snapshot.version = 1;
                snapshot.updated_at = now;
                write_snapshot(root, &snapshot)?;
            }
            queue
                .tasks
                .retain(|task| task.status != FileChangeStatus::Done);
            write_queue(root, &queue)?;
            Ok((queue, batch_done))
        });

        let (queue, batch_done) = match update_result {
            Ok(res) => res,
            Err(err) => {
                on_changed(changed_tasks);
                return Err(err);
            }
        };
        let batch_count = batch_done.len();
        all_changed_tasks.extend(batch_done.iter().cloned());
        changed_tasks.extend(batch_done);
        processed_since_emit += batch_count;
        if processed_since_emit >= QUEUE_EMIT_EVERY {
            processed_since_emit = 0;
            on_queue(&queue);
        }
    }
}

#[cfg(test)]
fn apply_task_to_snapshot(root: &Path, task: &FileChangeTask) -> Result<(), String> {
    let meta = read_meta(root, &task.path)?;
    with_queue_lock(root, || write_task_meta_to_snapshot(root, task, meta))
}

fn emit_queue(app: &AppHandle, project_id: &str, queue: &FileChangeQueue) {
    let payload = FileSyncPayload {
        project_id: project_id.to_string(),
        tasks: queue.tasks.clone(),
    };
    let _ = app.emit(EVENT_QUEUE_UPDATED, payload);
}

fn emit_changed_batch(app: &AppHandle, project_id: &str, tasks: Vec<FileChangeTask>) {
    if tasks.is_empty() {
        return;
    }
    let payload = FileSyncPayload {
        project_id: project_id.to_string(),
        tasks,
    };
    let _ = app.emit(EVENT_CHANGED, payload);
}

#[cfg(test)]
#[path = "file_sync_tests.rs"]
mod tests;

#[cfg(test)]
#[path = "file_sync_w30_coverage_tests.rs"]
mod w30_coverage_tests;
