// SPDX-License-Identifier: GPL-3.0-only

//! 文件同步事件发射与外部 MCP 写入通知辅助（从 `file_sync.rs` 拆分）。

use std::fs;
use std::path::Path;

use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager};

use crate::err_ctx::lock_recover;

use super::{
    now_ms, stable_path_hash, FileChangeKind, FileChangeQueue, FileChangeStatus, FileChangeTask,
    FileSyncState, EVENT_CHANGED, EVENT_QUEUE_UPDATED,
};

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct FileSyncPayload {
    pub(super) project_id: String,
    pub(super) tasks: Vec<FileChangeTask>,
}

pub(super) fn emit_queue<R: tauri::Runtime>(
    app: &AppHandle<R>,
    project_id: &str,
    queue: &FileChangeQueue,
) {
    let payload = FileSyncPayload {
        project_id: project_id.to_string(),
        tasks: queue.tasks.clone(),
    };
    let _ = app.emit(EVENT_QUEUE_UPDATED, payload);
}

pub(super) fn emit_changed_batch<R: tauri::Runtime>(
    app: &AppHandle<R>,
    project_id: &str,
    tasks: Vec<FileChangeTask>,
) {
    if tasks.is_empty() {
        return;
    }
    let payload = FileSyncPayload {
        project_id: project_id.to_string(),
        tasks,
    };
    let _ = app.emit(EVENT_CHANGED, payload);
}

/// #120.1 + #170.2: 供 MCP 外部写入与浏览器剪藏落盘后主动发出 `file-sync://changed`，
/// 清除 UI 回声抑制并立即刷新桌面端编辑器与文件树。
pub(crate) fn emit_external_file_changed<R: tauri::Runtime>(
    app: &AppHandle<R>,
    project_path: &Path,
    rel_path: &str,
    kind: FileChangeKind,
) {
    let normalized_rel = rel_path.replace('\\', "/");
    let full = project_path.join(&normalized_rel);
    crate::commands::file_sync_store::mark_app_write_path_with_origin(
        &full,
        crate::commands::file_sync_store::WriteOrigin::ExternalMcp,
    );
    let project_id = app
        .try_state::<FileSyncState>()
        .and_then(|st| lock_recover(&st.inner).project_id.clone())
        .unwrap_or_else(|| project_path.to_string_lossy().replace('\\', "/"));
    let now = now_ms();
    let task = FileChangeTask {
        id: format!("ext-{now}-{}", stable_path_hash(&normalized_rel)),
        project_id: project_id.clone(),
        path: normalized_rel,
        kind,
        status: FileChangeStatus::Done,
        hash_before: None,
        hash_after: None,
        size: fs::metadata(&full).ok().map(|m| m.len()),
        mtime_ms: Some(now),
        created_at: now,
        updated_at: now,
        retry_count: 0,
        error: None,
        needs_rerun: false,
    };
    emit_changed_batch(app, &project_id, vec![task]);
}
