// Copyright (c) 2024 Niko-hub contributors. MIT License.
// SPDX-License-Identifier: MIT

use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::io::Read;
use std::panic::AssertUnwindSafe;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::mpsc;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;

use md5::{Digest, Md5};
use notify::{Config, Event, RecommendedWatcher, RecursiveMode, Watcher};
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, State};
use walkdir::WalkDir;

use crate::panic_guard::run_guarded;

const SNAPSHOT_FILE: &str = ".niko-buddy/file-snapshot.json";
const QUEUE_FILE: &str = ".niko-buddy/file-change-queue.json";
const EVENT_QUEUE_UPDATED: &str = "file-sync://queue-updated";
const EVENT_CHANGED: &str = "file-sync://changed";
const MAX_HASH_BYTES: u64 = 32 * 1024 * 1024;
const MAX_RETRY_COUNT: u32 = 3;
const APP_WRITE_IGNORE_MS: i64 = 4_000;
const QUEUE_EMIT_EVERY: usize = 25;
const LINUX_RESCAN_INTERVAL_MS: i64 = 10_000;

// M2-1：watch-filter 纯函数层已剥离至 `file_sync_watch.rs`——fs_archive 模式：新文件 + 原文件 re-export，外部 import 面零变化。
#[cfg(test)]
pub(crate) use super::file_sync_watch::normalize_path_key;
pub(crate) use super::file_sync_watch::{
    dedup_event_paths, drain_watcher_overflow, ensure_sync_dir, merge_kind, normalize_key,
    normalize_rel_path, normalize_source_watch_config, now_ms, path_key, read_json,
    should_watch_rel, stable_path_hash, supplemental_watch_dirs, write_json, SourceWatchRules,
};
pub use super::file_sync_watch::{FileChangeKind, SourceWatchConfig};

static QUEUE_LOCKS: OnceLock<Mutex<BTreeMap<String, Arc<Mutex<()>>>>> = OnceLock::new();
static APP_WRITE_IGNORES: OnceLock<Mutex<BTreeMap<String, i64>>> = OnceLock::new();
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
    ) -> Result<(), String> {
        let mut inner = self.inner.lock().map_err(|_| "file sync state poisoned")?;
        inner.watcher = watcher;
        inner.project_id = project_id;
        inner.project_path = project_path;
        Ok(())
    }

    pub(crate) fn clear_watcher(&self) -> Result<(), String> {
        let mut inner = self.inner.lock().map_err(|_| "file sync state poisoned")?;
        inner.watcher = None;
        inner.project_id = None;
        inner.project_path = None;
        Ok(())
    }

    /// 应用退出时的同步清理：递增监听代次以令后台监听线程尽快退出，并用 poison-safe 锁释放 watcher。
    pub fn stop_sync(&self) {
        WATCHER_GENERATION.fetch_add(1, Ordering::SeqCst);
        let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        inner.watcher = None;
        inner.project_id = None;
        inner.project_path = None;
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
    hash: Option<String>,
    size: u64,
    mtime_ms: i64,
}

#[derive(Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct FileSnapshot {
    version: u32,
    updated_at: i64,
    files: BTreeMap<String, FileMeta>,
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
    project_id: String,
    path: String,
    kind: FileChangeKind,
    status: FileChangeStatus,
    hash_before: Option<String>,
    hash_after: Option<String>,
    size: Option<u64>,
    mtime_ms: Option<i64>,
    created_at: i64,
    updated_at: i64,
    retry_count: u32,
    error: Option<String>,
    needs_rerun: bool,
}

#[derive(Debug, Default, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileChangeQueue {
    version: u32,
    tasks: Vec<FileChangeTask>,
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
                    if pending.is_empty() {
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
    crate::app_lock::require_unlocked_async().await?;
    let app_for_task = app.clone();
    let pid_for_task = project_id.clone();
    let (watcher, root, queue) = run_file_sync_blocking("start_project_file_watcher", move || {
        start_project_file_watcher_blocking(
            &app_for_task,
            &pid_for_task,
            &project_path,
            source_watch_config,
        )
    })
    .await?;

    // ISS-20260731-002 去孪生收敛：复用 set_watcher（曾仅被已删 server-facing 孪生簇调用）。
    state.set_watcher(Some(watcher), Some(project_id.clone()), Some(root))?;
    emit_queue(&app, &project_id, &queue);
    Ok(queue)
}

#[tauri::command]
pub fn stop_project_file_watcher(state: State<FileSyncState>) -> Result<(), String> {
    crate::app_lock::require_unlocked()?;
    run_guarded("stop_project_file_watcher", || {
        WATCHER_GENERATION.fetch_add(1, Ordering::SeqCst);
        // ISS-20260731-002 去孪生收敛：复用 clear_watcher（曾仅被已删 server-facing 孪生簇调用）。
        state.clear_watcher()
    })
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
    let changed_tasks = process_queue_inner(&root, project_id, &mut on_queue, on_changed)?;
    let queue = with_queue_lock(&root, || read_queue(&root))?;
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
    process_queue_inner(&root, project_id, &mut on_queue, on_changed)?;
    let queue = with_queue_lock(&root, || read_queue(&root))?;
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
        read_queue(&root)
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

pub fn mark_app_write_path(path: &Path) {
    let key = path_key(path);
    let now = now_ms();
    let mut ignores = APP_WRITE_IGNORES
        .get_or_init(|| Mutex::new(BTreeMap::new()))
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    ignores.retain(|_, expires_at| *expires_at > now);
    ignores.insert(key, now + APP_WRITE_IGNORE_MS);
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
            for entry in WalkDir::new(&path).into_iter().filter_map(Result::ok) {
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
        } else if !path.exists() {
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
    process_queue(app, root, project_id)?;
    let queue = with_queue_lock(root, || read_queue(root))?;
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
    process_queue(app, root, project_id)?;
    let queue = with_queue_lock(root, || read_queue(root))?;
    if !is_active_watcher_generation(watcher_generation) {
        return Ok(());
    }
    emit_queue(app, project_id, &queue);
    Ok(())
}

fn is_active_watcher_generation(generation: u64) -> bool {
    WATCHER_GENERATION.load(Ordering::SeqCst) == generation
}

fn collect_known_paths(
    root: &Path,
    path: &Path,
    snapshot: &FileSnapshot,
    rels: &mut BTreeSet<String>,
    rules: &SourceWatchRules,
) {
    if path.is_dir() {
        for entry in WalkDir::new(path).into_iter().filter_map(Result::ok) {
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
    if !path.exists() {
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
    let mut rels = BTreeSet::<String>::new();
    for entry in WalkDir::new(root).into_iter().filter_map(Result::ok) {
        if entry.file_type().is_file() {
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

    let snapshot = with_queue_lock(root, || read_snapshot(root))?;
    for rel in snapshot.files.keys() {
        if !root.join(rel).exists() {
            rels.insert(rel.clone());
        }
    }
    enqueue_paths(root, project_id, rels)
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
    for prefix in prefixes {
        let path = root.join(prefix);
        if path.is_file() {
            if let Some(rel) = relative_watch_path(
                root,
                &path,
                &rules,
                fs::metadata(&path).ok().map(|m| m.len()),
            ) {
                let old = snapshot.files.get(&rel);
                let fast = read_meta_fast(root, &rel)?;
                if old.map(|m| (m.size, m.mtime_ms)) != fast.as_ref().map(|m| (m.size, m.mtime_ms))
                {
                    rels.insert(rel);
                }
            }
        } else if path.exists() {
            for entry in WalkDir::new(&path).into_iter().filter_map(Result::ok) {
                if entry.file_type().is_file() {
                    if let Some(rel) = relative_watch_path(
                        root,
                        entry.path(),
                        &rules,
                        entry.metadata().ok().map(|m| m.len()),
                    ) {
                        let old = snapshot.files.get(&rel);
                        let fast = read_meta_fast(root, &rel)?;
                        if old.map(|m| (m.size, m.mtime_ms))
                            != fast.as_ref().map(|m| (m.size, m.mtime_ms))
                        {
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
            && !root.join(rel).exists()
        {
            rels.insert(rel.clone());
        }
    }

    enqueue_paths(root, project_id, rels)
}

fn enqueue_paths(root: &Path, project_id: &str, rels: BTreeSet<String>) -> Result<(), String> {
    let snapshot = with_queue_lock(root, || read_snapshot(root))?;
    let now = now_ms();
    let mut changes = Vec::new();

    for rel in rels {
        let old = snapshot.files.get(&rel).cloned();
        // Intentional TOCTOU trade-off: `read_meta` can be expensive
        // because it may hash file contents, so it runs outside the queue
        // lock. If another worker updates the snapshot before this task is
        // enqueued, the task may be redundant; processing it is harmless and
        // self-corrects by writing the current on-disk meta back to snapshot.
        let new = read_meta(root, &rel)?;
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
) -> Result<Vec<FileChangeTask>, String> {
    process_queue_inner(
        root,
        project_id,
        |queue| emit_queue(app, project_id, queue),
        |tasks| emit_changed_batch(app, project_id, tasks),
    )
}

fn process_queue_inner(
    root: &Path,
    project_id: &str,
    mut on_queue: impl FnMut(&FileChangeQueue),
    mut on_changed: impl FnMut(Vec<FileChangeTask>),
) -> Result<Vec<FileChangeTask>, String> {
    let mut changed_tasks = Vec::<FileChangeTask>::new();
    let mut all_changed_tasks = Vec::<FileChangeTask>::new();
    let mut processed_since_emit = 0_usize;
    let mut emitted_processing = false;
    loop {
        let pick_result = with_queue_lock(root, || {
            let mut queue = read_queue(root)?;
            let Some(idx) = queue.tasks.iter().position(|task| {
                task.project_id == project_id && task.status == FileChangeStatus::Pending
            }) else {
                return Ok(None);
            };

            queue.tasks[idx].status = FileChangeStatus::Processing;
            queue.tasks[idx].updated_at = now_ms();
            let task = queue.tasks[idx].clone();
            write_queue(root, &queue)?;
            Ok(Some((task, queue)))
        });
        let picked = match pick_result {
            Ok(result) => result,
            Err(err) => {
                on_changed(changed_tasks);
                return Err(err);
            }
        };
        let Some((task, queue)) = picked else {
            let queue = match with_queue_lock(root, || read_queue(root)) {
                Ok(queue) => queue,
                Err(err) => {
                    on_changed(changed_tasks);
                    return Err(err);
                }
            };
            on_changed(changed_tasks);
            on_queue(&queue);
            return Ok(all_changed_tasks);
        };
        if !emitted_processing {
            emitted_processing = true;
            on_queue(&queue);
        }

        let meta_result = read_meta(root, &task.path);
        let mut emit_after_update = false;
        let update_result = with_queue_lock(root, || {
            let mut queue = read_queue(root)?;
            if let Some(current) = queue.tasks.iter_mut().find(|t| t.id == task.id) {
                if current.status != FileChangeStatus::Processing
                    || current.updated_at != task.updated_at
                {
                    if current.status == FileChangeStatus::Processing && current.needs_rerun {
                        current.status = FileChangeStatus::Pending;
                        current.needs_rerun = false;
                        current.updated_at = now_ms();
                    }
                } else {
                    match meta_result {
                        Ok(meta) => {
                            write_task_meta_to_snapshot(root, &task, meta)?;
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
                    current.updated_at = now_ms();
                    all_changed_tasks.push(task.clone());
                    changed_tasks.push(task.clone());
                    processed_since_emit += 1;
                    if processed_since_emit >= QUEUE_EMIT_EVERY {
                        processed_since_emit = 0;
                        emit_after_update = true;
                    }
                }
            }
            queue
                .tasks
                .retain(|task| task.status != FileChangeStatus::Done);
            write_queue(root, &queue)?;
            read_queue(root)
        });
        let queue = match update_result {
            Ok(queue) => queue,
            Err(err) => {
                on_changed(changed_tasks);
                return Err(err);
            }
        };
        if emit_after_update {
            on_queue(&queue);
        }
    }
}

#[cfg(test)]
fn apply_task_to_snapshot(root: &Path, task: &FileChangeTask) -> Result<(), String> {
    let meta = read_meta(root, &task.path)?;
    with_queue_lock(root, || write_task_meta_to_snapshot(root, task, meta))
}

fn write_task_meta_to_snapshot(
    root: &Path,
    task: &FileChangeTask,
    meta: Option<FileMeta>,
) -> Result<(), String> {
    let mut snapshot = read_snapshot(root)?;
    match meta {
        Some(meta) => {
            snapshot.files.insert(task.path.clone(), meta);
        }
        None => {
            snapshot.files.remove(&task.path);
        }
    }
    snapshot.version = 1;
    snapshot.updated_at = now_ms();
    write_snapshot(root, &snapshot)
}

fn reset_processing_tasks(root: &Path, project_id: &str) -> Result<(), String> {
    let mut queue = read_queue(root)?;
    let mut changed = false;
    queue.tasks.retain(|task| task.project_id == project_id);
    for task in &mut queue.tasks {
        if task.status == FileChangeStatus::Processing {
            task.status = FileChangeStatus::Pending;
            task.needs_rerun = false;
            task.error = None;
            task.updated_at = now_ms();
            changed = true;
        }
    }
    if changed {
        write_queue(root, &queue)?;
    }
    Ok(())
}

fn read_meta(root: &Path, rel: &str) -> Result<Option<FileMeta>, String> {
    let path = root.join(rel);
    if !path.exists() {
        return Ok(None);
    }
    let meta = fs::metadata(&path).map_err(|e| format!("metadata failed for {rel}: {e}"))?;
    if !meta.is_file() {
        return Ok(None);
    }
    let size = meta.len();
    let mtime_ms = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0);
    let hash = if size <= MAX_HASH_BYTES {
        Some(md5_file(&path)?)
    } else {
        None
    };
    Ok(Some(FileMeta {
        hash,
        size,
        mtime_ms,
    }))
}

fn read_meta_fast(root: &Path, rel: &str) -> Result<Option<FileMeta>, String> {
    let path = root.join(rel);
    if !path.exists() {
        return Ok(None);
    }
    let meta = fs::metadata(&path).map_err(|e| format!("metadata failed for {rel}: {e}"))?;
    if !meta.is_file() {
        return Ok(None);
    }
    let size = meta.len();
    let mtime_ms = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0);
    Ok(Some(FileMeta {
        hash: None,
        size,
        mtime_ms,
    }))
}

fn md5_file(path: &Path) -> Result<String, String> {
    let mut file =
        fs::File::open(path).map_err(|e| format!("open failed for '{}': {e}", path.display()))?;
    let mut hasher = Md5::new();
    let mut buf = [0_u8; 64 * 1024];
    loop {
        let n = file
            .read(&mut buf)
            .map_err(|e| format!("read failed for '{}': {e}", path.display()))?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
    }
    Ok(format!("{:x}", hasher.finalize()))
}

fn relative_watch_path(
    root: &Path,
    path: &Path,
    rules: &SourceWatchRules,
    size: Option<u64>,
) -> Option<String> {
    let rel = path.strip_prefix(root).ok()?;
    let rel = normalize_rel_path(rel)?;
    if !should_watch_rel(&rel, rules) {
        return None;
    }
    if rel.starts_with("raw/sources/") && path.exists() {
        let max_bytes = rules.config.max_file_size_mb.saturating_mul(1024 * 1024);
        let size = size.or_else(|| fs::metadata(path).ok().map(|m| m.len()))?;
        if size > max_bytes {
            return None;
        }
    }
    Some(rel)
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

fn read_snapshot(root: &Path) -> Result<FileSnapshot, String> {
    read_json(root.join(SNAPSHOT_FILE)).map(|mut s: FileSnapshot| {
        if s.version == 0 {
            s.version = 1;
        }
        s
    })
}

fn write_snapshot(root: &Path, snapshot: &FileSnapshot) -> Result<(), String> {
    write_json(root.join(SNAPSHOT_FILE), snapshot)
}

fn read_queue(root: &Path) -> Result<FileChangeQueue, String> {
    read_json(root.join(QUEUE_FILE)).map(|mut q: FileChangeQueue| {
        if q.version == 0 {
            q.version = 1;
        }
        q
    })
}

fn write_queue(root: &Path, queue: &FileChangeQueue) -> Result<(), String> {
    write_json(root.join(QUEUE_FILE), queue)
}

fn queue_lock_for(root: &Path) -> Arc<Mutex<()>> {
    let key = path_key(root);
    let mut locks = QUEUE_LOCKS
        .get_or_init(|| Mutex::new(BTreeMap::new()))
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    locks
        .entry(key)
        .or_insert_with(|| Arc::new(Mutex::new(())))
        .clone()
}

fn with_queue_lock<T>(root: &Path, f: impl FnOnce() -> Result<T, String>) -> Result<T, String> {
    let lock = queue_lock_for(root);
    let _guard = lock.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    f()
}

fn is_app_write_ignored(path: &Path) -> bool {
    let key = path_key(path);
    let now = now_ms();
    let mut ignores = APP_WRITE_IGNORES
        .get_or_init(|| Mutex::new(BTreeMap::new()))
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    ignores.retain(|_, expires_at| *expires_at > now);
    ignores
        .keys()
        .any(|ignored| key == *ignored || key.starts_with(&format!("{ignored}/")))
}

// ── Server-facing public API 注记（ISS-20260731-002 处置）────────────────────
// 曾在此处存在与 Tauri 命令路径同构的 server-facing 孪生簇（EventEmitter /
// emit_via_callback / do_start|stop|rescan|retry|ignore / *_with_emit，共 11 处
// #[allow(dead_code)]，约 360 行）：grep 证零外部引用（lib.rs 仅注册 Tauri 命令版；
// tests 用 process_queue_inner 直测），属真死孪生，已整簇删除。若未来需要无 Tauri
// 依赖的服务面，应以 process_queue_inner（已参数化 emit 闭包）为唯一核心重建，
// 不再另起孪生实现。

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
            .and_then(|rest| rest.split("pub fn stop_project_file_watcher(").next())
            .expect("start_project_file_watcher block");
        let stop_block = prod_section
            .split("pub fn stop_project_file_watcher(")
            .nth(1)
            .and_then(|rest| rest.split("fn rescan_project_files_inner(").next())
            .expect("stop_project_file_watcher block");
        assert!(
            start_block.contains("crate::app_lock::require_unlocked_async().await?"),
            "missing require_unlocked_async in start_project_file_watcher"
        );
        assert!(
            stop_block.contains("crate::app_lock::require_unlocked()?"),
            "missing require_unlocked in stop_project_file_watcher"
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
