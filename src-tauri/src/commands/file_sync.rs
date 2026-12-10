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
mod tests {
    use super::*;
    use crate::commands::file_sync_watch::wildcard_match;

    fn temp_root(name: &str) -> PathBuf {
        let stamp = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let root = std::env::temp_dir().join(format!("llm-wiki-file-sync-{name}-{stamp}"));
        fs::create_dir_all(root.join("raw/sources")).unwrap();
        root
    }

    fn default_watch_config() -> SourceWatchConfig {
        SourceWatchConfig::default()
    }

    #[test]
    fn md5_detects_same_size_content_changes() {
        let root = temp_root("same-size");
        let rel = "raw/sources/a.md";
        fs::write(root.join(rel), "aaaa").unwrap();

        ensure_sync_dir(&root).unwrap();
        enqueue_rescan_changes(&root, "p1", &default_watch_config()).unwrap();
        let first = read_queue(&root).unwrap().tasks[0].clone();
        apply_task_to_snapshot(&root, &first).unwrap();
        write_queue(
            &root,
            &FileChangeQueue {
                version: 1,
                tasks: vec![],
            },
        )
        .unwrap();

        fs::write(root.join(rel), "bbbb").unwrap();
        enqueue_paths(&root, "p1", BTreeSet::from([rel.to_string()])).unwrap();
        let queue = read_queue(&root).unwrap();

        assert_eq!(queue.tasks.len(), 1);
        assert_eq!(queue.tasks[0].kind, FileChangeKind::Modified);
        assert_ne!(queue.tasks[0].hash_before, queue.tasks[0].hash_after);

        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn repeated_changes_upsert_one_pending_task() {
        let root = temp_root("dedupe");
        let rel = "raw/sources/a.md";
        fs::write(root.join(rel), "one").unwrap();

        ensure_sync_dir(&root).unwrap();
        enqueue_paths(&root, "p1", BTreeSet::from([rel.to_string()])).unwrap();
        fs::write(root.join(rel), "two").unwrap();
        enqueue_paths(&root, "p1", BTreeSet::from([rel.to_string()])).unwrap();

        let queue = read_queue(&root).unwrap();
        assert_eq!(queue.tasks.len(), 1);
        assert_eq!(queue.tasks[0].status, FileChangeStatus::Pending);
        assert_eq!(queue.tasks[0].path, rel);

        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn directory_delete_expands_snapshot_children() {
        let root = temp_root("dir-delete");
        let a = "raw/sources/folder/a.md";
        let b = "raw/sources/folder/b.md";
        fs::create_dir_all(root.join("raw/sources/folder")).unwrap();
        fs::write(root.join(a), "a").unwrap();
        fs::write(root.join(b), "b").unwrap();

        ensure_sync_dir(&root).unwrap();
        sync_snapshot_paths(&root, BTreeSet::from([a.to_string(), b.to_string()])).unwrap();
        fs::remove_dir_all(root.join("raw/sources/folder")).unwrap();

        let mut rels = BTreeSet::new();
        let snapshot = read_snapshot(&root).unwrap();
        let config = default_watch_config();
        let rules = SourceWatchRules::new(&config);
        collect_known_paths(
            &root,
            &root.join("raw/sources/folder"),
            &snapshot,
            &mut rels,
            &rules,
        );

        assert_eq!(rels, BTreeSet::from([a.to_string(), b.to_string()]));

        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn prefix_rescan_detects_raw_source_mount_style_changes() {
        let root = temp_root("prefix-rescan");
        let old = "raw/sources/old.md";
        let new = "raw/sources/new.md";
        fs::write(root.join(old), "old").unwrap();

        ensure_sync_dir(&root).unwrap();
        sync_snapshot_paths(&root, BTreeSet::from([old.to_string()])).unwrap();
        fs::remove_file(root.join(old)).unwrap();
        fs::write(root.join(new), "new").unwrap();

        enqueue_rescan_changes_for_prefixes(&root, "p1", &["raw/sources"], &default_watch_config())
            .unwrap();
        let queue = read_queue(&root).unwrap();
        let by_path = queue
            .tasks
            .iter()
            .map(|task| (task.path.as_str(), task.kind.clone()))
            .collect::<BTreeMap<_, _>>();

        assert_eq!(by_path.get(old), Some(&FileChangeKind::Deleted));
        assert_eq!(by_path.get(new), Some(&FileChangeKind::Created));

        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn app_written_paths_update_snapshot_without_queueing() {
        let root = temp_root("app-write");
        let rel = "raw/sources/a.md";
        let path = root.join(rel);
        fs::write(&path, "old").unwrap();

        ensure_sync_dir(&root).unwrap();
        sync_snapshot_paths(&root, BTreeSet::from([rel.to_string()])).unwrap();
        fs::write(&path, "new").unwrap();
        mark_app_write_path(&path);

        let mut app_written_rels = BTreeSet::new();
        let snapshot = read_snapshot(&root).unwrap();
        if is_app_write_ignored(&path) {
            let config = default_watch_config();
            let rules = SourceWatchRules::new(&config);
            collect_known_paths(&root, &path, &snapshot, &mut app_written_rels, &rules);
        }
        sync_snapshot_paths(&root, app_written_rels).unwrap();

        let queue = read_queue(&root).unwrap();
        let snapshot = read_snapshot(&root).unwrap();
        assert!(queue.tasks.is_empty());
        assert_eq!(
            snapshot.files.get(rel).and_then(|m| m.hash.clone()),
            read_meta(&root, rel).unwrap().and_then(|m| m.hash)
        );

        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn retry_limit_keeps_failed_task_failed_on_new_changes() {
        let root = temp_root("retry-limit");
        let rel = "raw/sources/a.md";
        fs::write(root.join(rel), "one").unwrap();

        ensure_sync_dir(&root).unwrap();
        let mut queue = FileChangeQueue {
            version: 1,
            tasks: vec![FileChangeTask {
                id: "t1".into(),
                project_id: "p1".into(),
                path: rel.into(),
                kind: FileChangeKind::Modified,
                status: FileChangeStatus::Failed,
                hash_before: None,
                hash_after: None,
                size: None,
                mtime_ms: None,
                created_at: 1,
                updated_at: 1,
                retry_count: MAX_RETRY_COUNT,
                error: Some("failed".into()),
                needs_rerun: false,
            }],
        };
        upsert_task(
            &mut queue,
            "p1",
            rel,
            FileChangeKind::Modified,
            None,
            read_meta(&root, rel).unwrap(),
            now_ms(),
        );

        assert_eq!(queue.tasks.len(), 1);
        assert_eq!(queue.tasks[0].status, FileChangeStatus::Failed);
        assert_eq!(queue.tasks[0].retry_count, MAX_RETRY_COUNT);

        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn watch_rules_exclude_temporary_and_app_dirs() {
        let config = default_watch_config();
        let rules = SourceWatchRules::new(&config);
        assert!(should_watch_rel("raw/sources/document.docx", &rules));
        assert!(should_watch_rel("wiki/concepts/topic.md", &rules));
        assert!(!should_watch_rel(
            ".llm-wiki/file-change-queue.json",
            &rules
        ));
        assert!(!should_watch_rel("raw/sources/~$Document.docx", &rules));
        assert!(!should_watch_rel(
            "raw/sources/.~lock.Document.odt#",
            &rules
        ));
        assert!(!should_watch_rel("raw/sources/Thumbs.db", &rules));
        assert!(!should_watch_rel("raw/sources/desktop.ini", &rules));
        assert!(!should_watch_rel("raw/sources/download.crdownload", &rules));
        assert!(!should_watch_rel(".vscode/settings.json", &rules));
        assert!(!should_watch_rel("wiki/media/image.png", &rules));
    }

    #[test]
    fn source_watch_config_filters_raw_source_extensions_and_dirs() {
        let config = SourceWatchConfig {
            include_extensions: vec!["md".into(), "pdf".into()],
            exclude_dirs: vec!["drafts".into(), "subdir/drafts".into()],
            exclude_globs: vec!["*.private.*".into()],
            ..SourceWatchConfig::default()
        };
        let config = normalize_source_watch_config(Some(config));
        let rules = SourceWatchRules::new(&config);

        assert!(should_watch_rel("raw/sources/final.md", &rules));
        assert!(!should_watch_rel("raw/sources/data.json", &rules));
        assert!(!should_watch_rel("raw/sources/drafts/final.md", &rules));
        assert!(!should_watch_rel(
            "raw/sources/subdir/drafts/final.md",
            &rules
        ));
        assert!(!should_watch_rel("raw/sources/report.private.md", &rules));
        assert!(should_watch_rel("wiki/index.md", &rules));
    }

    #[test]
    fn source_watch_config_skips_oversized_raw_sources() {
        let root = temp_root("max-size");
        let rel = "raw/sources/large.md";
        fs::write(root.join(rel), vec![b'x'; 2 * 1024 * 1024]).unwrap();
        let config = SourceWatchConfig {
            max_file_size_mb: 1,
            ..SourceWatchConfig::default()
        };
        let config = normalize_source_watch_config(Some(config));
        let rules = SourceWatchRules::new(&config);

        assert_eq!(
            relative_watch_path(&root, &root.join(rel), &rules, None),
            None
        );

        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn source_watch_defaults_are_loaded_from_shared_json_and_tolerate_missing_fields() {
        let default = SourceWatchConfig::default();
        assert!(default.include_extensions.contains(&"md".to_string()));
        assert!(default.exclude_dirs.contains(&".git".to_string()));

        let partial: SourceWatchConfig =
            serde_json::from_str(r#"{"enabled":false,"includeExtensions":["md"]}"#).unwrap();
        assert!(!partial.enabled);
        assert!(partial.auto_ingest);
        assert!(partial.exclude_dirs.contains(&".git".to_string()));
    }

    #[test]
    fn wildcard_match_is_unicode_character_based() {
        assert!(wildcard_match("?稿.md", "草稿.md"));
        assert!(wildcard_match("草*.md", "草稿文件.md"));
        assert!(!wildcard_match("??.md", "草稿文件.md"));
    }

    #[test]
    fn normalize_rel_path_tolerates_current_dir_segments() {
        let path = Path::new("raw").join(".").join("sources").join("doc.md");
        assert_eq!(
            normalize_rel_path(&path),
            Some("raw/sources/doc.md".to_string())
        );
    }

    #[test]
    fn queue_lock_recovers_after_poison() {
        let root = temp_root("poison");
        let lock = queue_lock_for(&root);
        let _ = std::thread::spawn(move || {
            let _guard = lock.lock().unwrap();
            panic!("poison file sync lock");
        })
        .join();

        let result = with_queue_lock(&root, || Ok(42));
        assert_eq!(result.unwrap(), 42);

        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn concurrent_enqueue_paths_do_not_drop_tasks() {
        let root = temp_root("concurrent");
        ensure_sync_dir(&root).unwrap();
        let mut handles = Vec::new();
        for i in 0..16 {
            let root = root.clone();
            let rel = format!("raw/sources/{i}.md");
            fs::write(root.join(&rel), format!("content {i}")).unwrap();
            handles.push(std::thread::spawn(move || {
                enqueue_paths(&root, "p1", BTreeSet::from([rel])).unwrap();
            }));
        }
        for handle in handles {
            handle.join().unwrap();
        }

        let queue = with_queue_lock(&root, || read_queue(&root)).unwrap();
        assert_eq!(queue.tasks.len(), 16);

        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn path_key_is_stable_after_leaf_deletion() {
        let root = temp_root("path-key");
        let path = root.join("raw/sources/a.md");
        fs::write(&path, "content").unwrap();
        let before = path_key(&path);
        fs::remove_file(&path).unwrap();
        let after = path_key(&path);

        assert_eq!(before, after);

        let _ = fs::remove_dir_all(root);
    }

    #[test]
    #[cfg(windows)]
    fn windows_path_key_is_case_insensitive() {
        assert_eq!(
            normalize_path_key(Path::new(r"C:\Proj\raw\sources\File.md")),
            normalize_path_key(Path::new(r"c:\proj\RAW\sources\file.md"))
        );
    }

    #[test]
    fn process_queue_updates_snapshot_and_removes_done_tasks() {
        let root = temp_root("process-e2e");
        let rel = "raw/sources/a.md";
        fs::write(root.join(rel), "content").unwrap();

        ensure_sync_dir(&root).unwrap();
        enqueue_paths(&root, "p1", BTreeSet::from([rel.to_string()])).unwrap();

        let mut queue_emits = 0;
        let mut changed_emits = 0;
        process_queue_inner(
            &root,
            "p1",
            |_| queue_emits += 1,
            |tasks| {
                if !tasks.is_empty() {
                    changed_emits += 1;
                }
            },
        )
        .unwrap();

        let queue = with_queue_lock(&root, || read_queue(&root)).unwrap();
        let snapshot = with_queue_lock(&root, || read_snapshot(&root)).unwrap();
        assert!(queue.tasks.is_empty());
        assert!(snapshot.files.contains_key(rel));
        assert!(queue_emits >= 1);
        assert_eq!(changed_emits, 1);

        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn process_queue_flushes_changed_tasks_before_returning_error() {
        let root = temp_root("flush-on-error");
        ensure_sync_dir(&root).unwrap();
        let rels = (0..26)
            .map(|i| {
                let rel = format!("raw/sources/{i}.md");
                fs::write(root.join(&rel), format!("content {i}")).unwrap();
                rel
            })
            .collect::<BTreeSet<_>>();
        enqueue_paths(&root, "p1", rels).unwrap();

        let snapshot_path = root.join(SNAPSHOT_FILE);
        let mut queue_emits = 0;
        let mut changed_count = 0;
        let result = process_queue_inner(
            &root,
            "p1",
            |_| {
                queue_emits += 1;
                if queue_emits == 2 {
                    fs::remove_file(&snapshot_path).unwrap();
                    fs::create_dir_all(&snapshot_path).unwrap();
                }
            },
            |tasks| changed_count += tasks.len(),
        );

        assert!(result.is_err());
        assert_eq!(changed_count, QUEUE_EMIT_EVERY);

        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn should_descend_dir_prunes_ignored_trees_and_batched_queue_reuses_hash() {
        let root = temp_root("prune-and-batch");
        let config = normalize_source_watch_config(Some(SourceWatchConfig {
            exclude_dirs: vec!["drafts".into(), "node_modules".into()],
            ..SourceWatchConfig::default()
        }));
        let rules = SourceWatchRules::new(&config);

        assert!(should_descend_dir(&root, &root, &rules));
        assert!(should_descend_dir(&root, &root.join("QM"), &rules));
        assert!(should_descend_dir(&root, &root.join("QM/chapters"), &rules));
        assert!(should_descend_dir(&root, &root.join("wiki"), &rules));
        assert!(should_descend_dir(&root, &root.join("raw"), &rules));
        assert!(should_descend_dir(&root, &root.join("raw/sources"), &rules));
        assert!(should_descend_dir(
            &root,
            &root.join("raw/sources/valid"),
            &rules
        ));

        assert!(!should_descend_dir(&root, &root.join(".git"), &rules));
        assert!(!should_descend_dir(&root, &root.join(".hidden"), &rules));
        assert!(!should_descend_dir(
            &root,
            &root.join(".niko-buddy"),
            &rules
        ));
        assert!(!should_descend_dir(&root, &root.join("QM/media"), &rules));
        assert!(!should_descend_dir(&root, &root.join("wiki/media"), &rules));
        assert!(!should_descend_dir(
            &root,
            &root.join("raw/sources/node_modules"),
            &rules
        ));
        assert!(!should_descend_dir(
            &root,
            &root.join("raw/sources/drafts"),
            &rules
        ));
        assert!(!should_descend_dir(&root, &root.join("unrelated"), &rules));

        // 2s racy-mtime 窗口内不得复用旧 hash_after（必须重算真实 MD5）；超出窗口且稳定时复用入队哈希。
        let reuse_rel = "raw/sources/reuse.md";
        let reuse_full = root.join(reuse_rel);
        fs::write(&reuse_full, "reuse-body").unwrap();
        let fast_fresh = read_meta_fast(&root, reuse_rel).unwrap().unwrap();
        let racy_task = FileChangeTask {
            id: "reuse-racy".into(),
            project_id: "p1".into(),
            path: reuse_rel.into(),
            kind: FileChangeKind::Created,
            status: FileChangeStatus::Processing,
            hash_before: None,
            hash_after: Some("sentinel-cached-md5".into()),
            size: Some(fast_fresh.size),
            mtime_ms: Some(fast_fresh.mtime_ms),
            created_at: now_ms(),
            updated_at: now_ms(),
            retry_count: 0,
            error: None,
            needs_rerun: false,
        };
        let rehashed = resolve_task_meta_reuse_or_hash(&root, &racy_task)
            .unwrap()
            .unwrap();
        assert_ne!(
            rehashed.hash.as_deref(),
            Some("sentinel-cached-md5"),
            "2s racy 窗口内必须重算真实 MD5 而非复用缓存哈希"
        );

        let old_time = std::time::SystemTime::now() - Duration::from_secs(5);
        fs::OpenOptions::new()
            .write(true)
            .open(&reuse_full)
            .unwrap()
            .set_modified(old_time)
            .unwrap();
        let fast = read_meta_fast(&root, reuse_rel).unwrap().unwrap();
        let sentinel_task = FileChangeTask {
            id: "reuse-1".into(),
            project_id: "p1".into(),
            path: reuse_rel.into(),
            kind: FileChangeKind::Created,
            status: FileChangeStatus::Processing,
            hash_before: None,
            hash_after: Some("sentinel-cached-md5".into()),
            size: Some(fast.size),
            mtime_ms: Some(fast.mtime_ms),
            created_at: now_ms(),
            updated_at: now_ms(),
            retry_count: 0,
            error: None,
            needs_rerun: false,
        };
        let reused = resolve_task_meta_reuse_or_hash(&root, &sentinel_task)
            .unwrap()
            .unwrap();
        assert_eq!(reused.hash.as_deref(), Some("sentinel-cached-md5"));

        // 30 个任务跨批次（PROCESS_BATCH_SIZE = 25）一次性提交并清空队列
        ensure_sync_dir(&root).unwrap();
        let rels = (0..30)
            .map(|i| {
                let rel = format!("raw/sources/batch-{i}.md");
                fs::write(root.join(&rel), format!("batch content {i}")).unwrap();
                rel
            })
            .collect::<BTreeSet<_>>();
        enqueue_paths(&root, "p1", rels).unwrap();
        let done = process_queue_inner(&root, "p1", |_| {}, |_| {}).unwrap();
        assert_eq!(done.len(), 30);
        let queue = with_queue_lock(&root, || read_queue(&root)).unwrap();
        let snapshot = with_queue_lock(&root, || read_snapshot(&root)).unwrap();
        assert!(queue.tasks.is_empty());
        assert_eq!(snapshot.files.len(), 30);

        let _ = fs::remove_dir_all(root);
    }

    static WATCHER_GEN_TEST_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

    #[test]
    fn file_sync_commands_reject_out_of_scope_paths_fail_closed() {
        let _watcher_gen_guard = WATCHER_GEN_TEST_LOCK
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        #[cfg(windows)]
        let outside = r"C:\Windows\System32\niko-file-sync-scope-deny";
        #[cfg(not(windows))]
        let outside = "/etc/niko-file-sync-scope-deny";

        let gen_before = WATCHER_GENERATION.load(Ordering::SeqCst);

        for err in [
            prepare_project_file_watcher("p1", outside, None, |_| {}, |_| {})
                .expect_err("start_project_file_watcher must reject out-of-scope"),
            rescan_project_files_inner("p1", outside, None, |_| {}, |_| {})
                .expect_err("rescan_project_files must reject out-of-scope"),
            retry_file_change_task_inner("p1", outside, "task-1", |_| {}, |_| {})
                .expect_err("retry_file_change_task must reject out-of-scope"),
            ignore_file_change_task_inner("p1", outside, "task-1", |_| {})
                .expect_err("ignore_file_change_task must reject out-of-scope"),
        ] {
            assert!(
                err.contains("FS_SCOPE_DENIED"),
                "expected FS_SCOPE_DENIED, got: {err}"
            );
        }

        assert_eq!(
            WATCHER_GENERATION.load(Ordering::SeqCst),
            gen_before,
            "denied watcher start must not bump watcher generation"
        );
        assert!(!Path::new(outside).exists());
    }

    #[test]
    fn write_json_replaces_existing_file_in_place() {
        let root = temp_root("write-json-replace");
        let target = root.join("state.json");
        let first = serde_json::json!({ "version": 1, "note": "initial" });
        let second = serde_json::json!({ "version": 2, "note": "updated" });

        write_json(target.clone(), &first).unwrap();
        write_json(target.clone(), &second).unwrap();

        let text = fs::read_to_string(&target).unwrap();
        let parsed: serde_json::Value = serde_json::from_str(&text).unwrap();
        assert_eq!(parsed, second);

        let leftover_tmp: Vec<_> = fs::read_dir(&root)
            .unwrap()
            .filter_map(Result::ok)
            .filter(|entry| entry.file_name().to_string_lossy().ends_with(".tmp"))
            .collect();
        assert!(leftover_tmp.is_empty(), "expected no leftover .tmp files");

        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn dedup_event_paths_keeps_first_occurrence_order() {
        let a = PathBuf::from("raw/sources/a.md");
        let b = PathBuf::from("raw/sources/b.md");
        let c = PathBuf::from("QM/c.md");

        let deduped =
            dedup_event_paths(vec![a.clone(), b.clone(), a.clone(), c.clone(), b.clone()]);

        assert_eq!(deduped, vec![a, b, c]);
    }

    #[test]
    fn supplemental_watch_dirs_skips_regular_nested_dirs_under_root() {
        let root = temp_root("supplemental-watch-regular-dirs");
        fs::create_dir_all(root.join("raw/sources")).unwrap();
        fs::create_dir_all(root.join("QM")).unwrap();
        fs::create_dir_all(root.join("wiki")).unwrap();

        let extra = supplemental_watch_dirs(&root);
        assert!(
            extra.is_empty(),
            "regular nested subdirs already covered by recursive root watch must not duplicate watchers: {extra:?}"
        );

        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn file_sync_stop_sync_bumps_generation_even_when_poisoned() {
        let _watcher_gen_guard = WATCHER_GEN_TEST_LOCK
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let before = WATCHER_GENERATION.load(Ordering::SeqCst);
        let state = Arc::new(FileSyncState::default());
        let cloned = Arc::clone(&state);
        let _ = std::thread::spawn(move || {
            let _guard = cloned.inner.lock().unwrap();
            panic!("poison file sync mutex");
        })
        .join();
        state.stop_sync();
        let after = WATCHER_GENERATION.load(Ordering::SeqCst);
        assert!(after > before);
    }

    #[test]
    fn drain_watcher_overflow_only_resets_its_own_flag_and_marks_root() {
        let root = PathBuf::from("E:/tmp/overflow-project");
        let flag_a = Arc::new(AtomicBool::new(true));
        let flag_b = Arc::new(AtomicBool::new(true));
        let mut pending = BTreeSet::new();

        drain_watcher_overflow(&flag_a, &mut pending, &root);

        assert!(!flag_a.load(Ordering::Relaxed));
        assert!(flag_b.load(Ordering::Relaxed));
        assert!(pending.contains(&root));
    }

    #[tokio::test]
    async fn rescan_runs_via_spawn_blocking_without_blocking_executor() {
        let tmp = temp_root("async-spawn-blocking");
        let path_str = tmp.to_string_lossy().to_string();
        let res = tauri::async_runtime::spawn_blocking(move || {
            run_guarded("rescan_project_files_test", || {
                rescan_project_files_inner("p-async", &path_str, None, |_| {}, |_| {})
            })
        })
        .await
        .expect("spawn_blocking task should join");

        assert!(res.is_ok(), "unexpected error: {res:?}");
        let _ = fs::remove_dir_all(tmp);
    }

    #[test]
    fn watcher_commands_enforce_app_lock_gate_in_entry_blocks() {
        let src = include_str!("file_sync.rs");
        let prod_section = src.split("\nmod tests {").next().unwrap_or(src);
        let start_block = prod_section
            .split("pub async fn start_project_file_watcher(")
            .nth(1)
            .and_then(|rest| rest.split("pub async fn stop_project_file_watcher(").next())
            .expect("start_project_file_watcher block");
        let stop_block = prod_section
            .split("pub async fn stop_project_file_watcher(")
            .nth(1)
            .and_then(|rest| rest.split("fn rescan_project_files_inner(").next())
            .expect("stop_project_file_watcher block");
        assert!(
            start_block.contains("crate::app_lock::require_unlocked_async().await?"),
            "missing require_unlocked_async in start_project_file_watcher"
        );
        assert!(
            stop_block.contains("crate::app_lock::require_unlocked_async().await?"),
            "missing require_unlocked_async in stop_project_file_watcher"
        );
    }

    #[tokio::test]
    async fn watcher_app_lock_gates_reject_when_locked_and_allow_when_unlocked() {
        // start_project_file_watcher / stop_project_file_watcher 直接接收无法裸构造的
        // tauri::AppHandle 与 tauri::State<'_, FileSyncState>，结合上方入口源码守卫校验其底层门控行为。
        let _locked = crate::app_lock::TestLockedAppGuard::locked_async().await;
        assert!(crate::app_lock::require_unlocked().is_err());
        assert!(crate::app_lock::require_unlocked_async().await.is_err());

        crate::app_lock::__set_unlocked_for_test(true);
        assert!(crate::app_lock::require_unlocked().is_ok());
        assert!(crate::app_lock::require_unlocked_async().await.is_ok());
    }
}

#[cfg(test)]
mod w30_coverage_tests {
    use super::*;

    struct TempDirGuard {
        path: PathBuf,
    }

    impl TempDirGuard {
        fn new(tag: &str) -> Self {
            let path = std::env::temp_dir().join(format!(
                "nb-w30-filesync-{tag}-{}-{}",
                std::process::id(),
                uuid::Uuid::new_v4().simple()
            ));
            fs::create_dir_all(&path).expect("create temp dir");
            Self { path }
        }
    }

    impl Drop for TempDirGuard {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.path);
        }
    }

    fn sample_task(
        id: &str,
        project_id: &str,
        path: &str,
        status: FileChangeStatus,
        retry_count: u32,
        needs_rerun: bool,
        error: Option<&str>,
    ) -> FileChangeTask {
        FileChangeTask {
            id: id.to_string(),
            project_id: project_id.to_string(),
            path: path.to_string(),
            kind: FileChangeKind::Modified,
            status,
            hash_before: Some("aaa".to_string()),
            hash_after: Some("bbb".to_string()),
            size: Some(4),
            mtime_ms: Some(100),
            created_at: 100,
            updated_at: 100,
            retry_count,
            error: error.map(str::to_string),
            needs_rerun,
        }
    }

    #[test]
    fn dto_derives_and_file_sync_state_poison_paths() {
        let meta = FileMeta {
            hash: Some("h".into()),
            size: 10,
            mtime_ms: 20,
        };
        let meta_rt: FileMeta =
            serde_json::from_str(&serde_json::to_string(&meta).unwrap()).unwrap();
        assert_eq!(meta_rt.size, meta.clone().size);
        assert!(format!("{meta:?}").contains("mtime_ms"));

        let snap = FileSnapshot::default();
        assert!(format!("{snap:?}").contains("files"));
        let snap_rt: FileSnapshot =
            serde_json::from_str(&serde_json::to_string(&snap).unwrap()).unwrap();
        assert!(snap_rt.files.is_empty());

        for st in [
            FileChangeStatus::Pending,
            FileChangeStatus::Processing,
            FileChangeStatus::Done,
            FileChangeStatus::Failed,
            FileChangeStatus::Superseded,
        ] {
            let rt: FileChangeStatus =
                serde_json::from_str(&serde_json::to_string(&st).unwrap()).unwrap();
            assert_eq!(rt, st.clone());
            assert!(!format!("{st:?}").is_empty());
        }

        let task = sample_task(
            "t1",
            "p1",
            "QM/a.md",
            FileChangeStatus::Superseded,
            0,
            false,
            None,
        );
        assert!(format!("{task:?}").contains("Superseded"));
        let rescan = FileChangeRescanResult {
            queue: FileChangeQueue {
                version: 1,
                tasks: vec![task.clone()],
            },
            changed_tasks: vec![task.clone()],
        };
        let rescan_rt: FileChangeRescanResult =
            serde_json::from_str(&serde_json::to_string(&rescan).unwrap()).unwrap();
        assert_eq!(
            rescan_rt.changed_tasks.len(),
            rescan.clone().changed_tasks.len()
        );
        assert!(format!("{rescan:?}").contains("changed_tasks"));

        let payload = FileSyncPayload {
            project_id: "p1".into(),
            tasks: vec![task],
        };
        assert!(format!("{:?}", payload.clone()).contains("project_id"));
        assert_eq!(serde_json::to_value(&payload).unwrap()["projectId"], "p1");

        // FileSyncState 正常 set/take/clear（含旧根路径交接）与 poisoned 错误分支
        let state = FileSyncState::default();
        let (prev_w, prev_r) = state
            .set_watcher(None, Some("p1".into()), Some(PathBuf::from("C:/tmp/p1")))
            .unwrap();
        assert!(prev_w.is_none());
        assert!(prev_r.is_none());
        let (prev_w2, prev_r2) = state
            .set_watcher(None, Some("p2".into()), Some(PathBuf::from("C:/tmp/p2")))
            .unwrap();
        assert!(prev_w2.is_none());
        assert_eq!(prev_r2.as_deref(), Some("C:/tmp/p1"));
        let (taken_w, taken_r) = state.take_watcher().unwrap();
        assert!(taken_w.is_none());
        assert_eq!(taken_r.as_deref(), Some("C:/tmp/p2"));
        state.clear_watcher().unwrap();

        let poisoned = Arc::new(FileSyncState::default());
        let p_clone = Arc::clone(&poisoned);
        let _ = std::thread::spawn(move || {
            let _g = p_clone.inner.lock().unwrap();
            panic!("poison file sync state");
        })
        .join();
        assert!(poisoned
            .set_watcher(None, None, None)
            .unwrap_err()
            .contains("poisoned"));
        assert!(poisoned.clear_watcher().unwrap_err().contains("poisoned"));
        // stop_sync 是 poison-safe 的
        poisoned.stop_sync();
    }

    #[test]
    fn inner_commands_collect_sync_prefixes_upsert_and_process_queue() {
        let tmp = TempDirGuard::new("inner");
        let outside = TempDirGuard::new("outside");
        let root = &tmp.path;
        let proj_str = root.to_string_lossy().to_string();
        fs::create_dir_all(root.join("QM")).unwrap();
        fs::create_dir_all(root.join("wiki")).unwrap();
        fs::write(root.join("QM/ch1.md"), "# ch1").unwrap();
        fs::write(root.join("purpose.md"), "purpose").unwrap();
        fs::write(root.join("ignore.bin"), "bin").unwrap();

        crate::fs_scope::with_test_scope_override(false, None, || {
            // prepare_project_file_watcher 预置 Processing 任务并扫描新文件
            ensure_sync_dir(root).unwrap();
            write_queue(
                root,
                &FileChangeQueue {
                    version: 1,
                    tasks: vec![sample_task(
                        "old-proc",
                        "p1",
                        "QM/ch1.md",
                        FileChangeStatus::Processing,
                        0,
                        true,
                        Some("interrupted"),
                    )],
                },
            )
            .unwrap();
            let mut q_emits = 0usize;
            let mut c_emits = 0usize;
            let (out_root, _cfg, gen) = prepare_project_file_watcher(
                "p1",
                &proj_str,
                None,
                |_| q_emits += 1,
                |tasks| c_emits += tasks.len(),
            )
            .unwrap();
            assert_eq!(out_root, *root);
            assert!(gen > 0);
            assert!(q_emits >= 1 && c_emits >= 1);
            assert!(!is_active_watcher_generation(u64::MAX));

            // rescan_project_files_inner 检测新增与删除
            fs::write(root.join("wiki/added.md"), "# added").unwrap();
            fs::remove_file(root.join("QM/ch1.md")).unwrap();
            let mut rescan_q = 0usize;
            let rescan =
                rescan_project_files_inner("p1", &proj_str, None, |_| rescan_q += 1, |_| {})
                    .unwrap();
            assert!(rescan_q >= 1);
            assert!(rescan
                .changed_tasks
                .iter()
                .any(|t| t.path == "wiki/added.md"));
            assert!(rescan.changed_tasks.iter().any(|t| t.path == "QM/ch1.md"));

            // retry_file_change_task_inner 重试匹配任务并保留其他任务
            fs::write(root.join("wiki/retry.md"), "# retry").unwrap();
            write_queue(
                root,
                &FileChangeQueue {
                    version: 1,
                    tasks: vec![
                        sample_task(
                            "retry-me",
                            "p1",
                            "wiki/retry.md",
                            FileChangeStatus::Failed,
                            MAX_RETRY_COUNT,
                            false,
                            Some("prev err"),
                        ),
                        sample_task(
                            "other-task",
                            "p2",
                            "wiki/other.md",
                            FileChangeStatus::Failed,
                            1,
                            false,
                            Some("keep"),
                        ),
                    ],
                },
            )
            .unwrap();
            let after_retry =
                retry_file_change_task_inner("p1", &proj_str, "retry-me", |_| {}, |_| {}).unwrap();
            assert_eq!(after_retry.tasks.len(), 1);
            assert_eq!(after_retry.tasks[0].id, "other-task");

            // ignore_file_change_task_inner 移除匹配任务
            let mut ign_emits = 0usize;
            let after_ign = ignore_file_change_task_inner("p2", &proj_str, "other-task", |_| {
                ign_emits += 1;
            })
            .unwrap();
            assert_eq!(ign_emits, 1);
            assert!(after_ign.tasks.is_empty());
        });

        // collect_known_paths 全分支
        let cfg = SourceWatchConfig::default();
        let rules = SourceWatchRules::new(&cfg);
        let mut snap = FileSnapshot::default();
        snap.files.insert(
            "QM/deleted.md".into(),
            FileMeta {
                hash: Some("x".into()),
                size: 1,
                mtime_ms: 1,
            },
        );
        snap.files.insert(
            "QM/gone/sub.md".into(),
            FileMeta {
                hash: Some("y".into()),
                size: 1,
                mtime_ms: 1,
            },
        );
        let mut rels = BTreeSet::new();
        collect_known_paths(root, &root.join("wiki"), &snap, &mut rels, &rules);
        collect_known_paths(
            root,
            &outside.path.join("wiki/x.md"),
            &snap,
            &mut rels,
            &rules,
        );
        collect_known_paths(root, &root.join("ignore.bin"), &snap, &mut rels, &rules);
        collect_known_paths(root, &root.join("purpose.md"), &snap, &mut rels, &rules);
        collect_known_paths(root, &root.join("QM/deleted.md"), &snap, &mut rels, &rules);
        collect_known_paths(root, &root.join("QM/gone"), &snap, &mut rels, &rules);
        assert!(rels.contains("wiki/added.md"));
        assert!(rels.contains("purpose.md"));
        assert!(rels.contains("QM/deleted.md"));
        assert!(rels.contains("QM/gone/sub.md"));
        assert!(!rels.contains("ignore.bin"));

        // sync_snapshot_paths 同时插入存在文件与删除已删文件
        fs::write(root.join("QM/live.md"), "live").unwrap();
        let mut sync_set = BTreeSet::new();
        sync_set.insert("QM/live.md".to_string());
        sync_set.insert("wiki/retry.md".to_string());
        fs::remove_file(root.join("wiki/retry.md")).unwrap();
        sync_snapshot_paths(root, sync_set).unwrap();
        let snap_after = read_snapshot(root).unwrap();
        assert!(snap_after.files.contains_key("QM/live.md"));
        assert!(!snap_after.files.contains_key("wiki/retry.md"));

        // enqueue_rescan_changes_for_prefixes（单文件、目录、缺失前缀、未变更跳过与已删检测）
        enqueue_rescan_changes_for_prefixes(root, "p1", &["purpose.md", "QM", "schema.md"], &cfg)
            .unwrap();
        assert!(read_queue(root).unwrap().tasks.is_empty());
        fs::write(root.join("purpose.md"), "purpose updated v2").unwrap();
        fs::remove_file(root.join("QM/live.md")).unwrap();
        enqueue_rescan_changes_for_prefixes(root, "p1", &["purpose.md", "QM", "schema.md"], &cfg)
            .unwrap();
        let prefix_q = read_queue(root).unwrap();
        assert!(prefix_q.tasks.iter().any(|t| t.path == "purpose.md"));
        assert!(prefix_q.tasks.iter().any(|t| t.path == "QM/live.md"));

        // enqueue_paths: 未变更与 (None, None) 缺失文件均跳过
        write_queue(
            root,
            &FileChangeQueue {
                version: 1,
                tasks: vec![],
            },
        )
        .unwrap();
        let mut noop_rels = BTreeSet::new();
        noop_rels.insert("wiki/added.md".to_string());
        noop_rels.insert("wiki/never-existed.md".to_string());
        enqueue_paths(root, "p1", noop_rels).unwrap();
        assert!(read_queue(root).unwrap().tasks.is_empty());

        // upsert_task 全状态分支
        let mut q = FileChangeQueue {
            version: 1,
            tasks: vec![
                sample_task(
                    "f-low",
                    "p1",
                    "QM/fl.md",
                    FileChangeStatus::Failed,
                    1,
                    false,
                    Some("e"),
                ),
                sample_task(
                    "f-max",
                    "p1",
                    "QM/fm.md",
                    FileChangeStatus::Failed,
                    MAX_RETRY_COUNT,
                    false,
                    Some("e"),
                ),
                sample_task(
                    "proc",
                    "p1",
                    "QM/pr.md",
                    FileChangeStatus::Processing,
                    0,
                    false,
                    Some("e"),
                ),
                sample_task(
                    "pend",
                    "p1",
                    "QM/pe.md",
                    FileChangeStatus::Pending,
                    0,
                    false,
                    Some("e"),
                ),
            ],
        };
        upsert_task(
            &mut q,
            "p1",
            "QM/fl.md",
            FileChangeKind::Modified,
            None,
            None,
            200,
        );
        assert_eq!(q.tasks[0].status, FileChangeStatus::Pending);
        assert!(q.tasks[0].error.is_none());
        upsert_task(
            &mut q,
            "p1",
            "QM/fm.md",
            FileChangeKind::Modified,
            None,
            None,
            200,
        );
        assert_eq!(q.tasks[1].status, FileChangeStatus::Failed);
        assert!(q.tasks[1].error.as_deref().unwrap().contains("Retry limit"));
        upsert_task(
            &mut q,
            "p1",
            "QM/pr.md",
            FileChangeKind::Modified,
            None,
            None,
            200,
        );
        assert!(q.tasks[2].needs_rerun);
        assert!(q.tasks[2].error.is_none());
        upsert_task(
            &mut q,
            "p1",
            "QM/pe.md",
            FileChangeKind::Modified,
            None,
            None,
            200,
        );
        assert!(q.tasks[3].error.is_none());

        // process_queue_inner: needs_rerun 二次重跑 + QUEUE_EMIT_EVERY (25) 分批触发
        let mut batch_tasks = vec![sample_task(
            "rerun-1",
            "p1",
            "wiki/added.md",
            FileChangeStatus::Pending,
            0,
            true,
            None,
        )];
        for i in 0..QUEUE_EMIT_EVERY {
            batch_tasks.push(sample_task(
                &format!("bulk-{i}"),
                "p1",
                "wiki/added.md",
                FileChangeStatus::Pending,
                0,
                false,
                None,
            ));
        }
        write_queue(
            root,
            &FileChangeQueue {
                version: 1,
                tasks: batch_tasks,
            },
        )
        .unwrap();
        let mut batch_emits = 0usize;
        let done = process_queue_inner(root, "p1", |_| batch_emits += 1, |_| {}).unwrap();
        assert_eq!(done.len(), QUEUE_EMIT_EVERY + 2);
        assert!(batch_emits >= 3);

        // process_queue_inner: 损坏队列 JSON 触发 pick_result Err
        fs::write(root.join(".niko-buddy/file-change-queue.json"), b"{corrupt").unwrap();
        let mut err_cb_called = false;
        let err = process_queue_inner(root, "p1", |_| {}, |_| err_cb_called = true).unwrap_err();
        assert!(!err.is_empty());
        assert!(err_cb_called);
    }

    #[tokio::test]
    async fn run_file_sync_blocking_returns_ok_and_err() {
        let ok = run_file_sync_blocking("w30_ok", || Ok(42usize))
            .await
            .unwrap();
        assert_eq!(ok, 42);
        let err = run_file_sync_blocking::<(), _>("w30_err", || Err("boom".into()))
            .await
            .unwrap_err();
        assert_eq!(err, "boom");
    }

    #[test]
    fn rescan_prefixes_detects_same_size_same_mtime_overwrite_within_racy_window() {
        let root = std::env::temp_dir().join(format!(
            "nb-rev007-prefix-racy-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4().simple()
        ));
        fs::create_dir_all(root.join("wiki/chapters")).unwrap();
        ensure_sync_dir(&root).unwrap();

        let single_rel = "wiki/single.md";
        let dir_rel = "wiki/chapters/ch-01.md";
        let single_full = root.join(single_rel);
        let dir_full = root.join(dir_rel);
        fs::write(&single_full, b"orig-single-1").unwrap();
        fs::write(&dir_full, b"orig-nested-1").unwrap();
        let mtime_single = fs::metadata(&single_full).unwrap().modified().unwrap();
        let mtime_dir = fs::metadata(&dir_full).unwrap().modified().unwrap();

        let mut files = BTreeMap::new();
        let single_old = read_meta(&root, single_rel).unwrap().unwrap();
        let dir_old = read_meta(&root, dir_rel).unwrap().unwrap();
        files.insert(single_rel.to_string(), single_old.clone());
        files.insert(dir_rel.to_string(), dir_old.clone());
        write_snapshot(
            &root,
            &FileSnapshot {
                version: 1,
                updated_at: now_ms(),
                files,
            },
        )
        .unwrap();

        // 在 2s racy 窗口内以完全相同长度和相同 mtime 覆写文件，分别覆盖单文件与目录前缀两条分支。
        fs::write(&single_full, b"next-single-2").unwrap();
        fs::OpenOptions::new()
            .write(true)
            .open(&single_full)
            .unwrap()
            .set_modified(mtime_single)
            .unwrap();
        fs::write(&dir_full, b"next-nested-2").unwrap();
        fs::OpenOptions::new()
            .write(true)
            .open(&dir_full)
            .unwrap()
            .set_modified(mtime_dir)
            .unwrap();

        let cfg = SourceWatchConfig::default();
        enqueue_rescan_changes_for_prefixes(&root, "p1", &[single_rel, "wiki/chapters"], &cfg)
            .unwrap();

        let queue = read_queue(&root).unwrap();
        let single_task = queue
            .tasks
            .iter()
            .find(|t| t.path == single_rel)
            .expect("single-file prefix overwrite within racy window must be enqueued");
        assert_eq!(single_task.kind, FileChangeKind::Modified);
        assert_ne!(single_task.hash_after, single_old.hash);

        let dir_task = queue
            .tasks
            .iter()
            .find(|t| t.path == dir_rel)
            .expect("directory prefix overwrite within racy window must be enqueued");
        assert_eq!(dir_task.kind, FileChangeKind::Modified);
        assert_ne!(dir_task.hash_after, dir_old.hash);

        let _ = fs::remove_dir_all(&root);
    }
}
