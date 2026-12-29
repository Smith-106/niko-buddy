// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

//! CanonStore 进程级缓存 epoch 管理、schema 迁移互斥锁与 pending-backfill 标记文件辅助层。

#[cfg(test)]
use std::collections::HashMap;
#[cfg(test)]
use std::sync::atomic::AtomicUsize;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::OnceLock;

use crate::canon::store_helpers::{canon_store_cache, CachedCanonEntry};
use crate::canon::store_state::db_path;
#[cfg(test)]
use crate::err_ctx::lock_recover;

pub(super) type BoxFut<'a, T> = std::pin::Pin<Box<dyn std::future::Future<Output = T> + Send + 'a>>;

/// M2-05：进程级 schema 自动迁移互斥锁，防止并发 `CanonStore::open` 重复触发 `add_columns`。
static MIGRATE_LOCK: OnceLock<tokio::sync::Mutex<()>> = OnceLock::new();

pub(super) fn migrate_lock() -> &'static tokio::sync::Mutex<()> {
    MIGRATE_LOCK.get_or_init(|| tokio::sync::Mutex::new(()))
}

#[cfg(test)]
pub(crate) static CANON_COLD_OPEN_COUNT: AtomicUsize = AtomicUsize::new(0);

#[cfg(test)]
static CANON_COLD_OPENS_BY_KEY: OnceLock<std::sync::Mutex<HashMap<String, usize>>> =
    OnceLock::new();

#[cfg(test)]
pub(super) fn record_cold_open_for_test(project_path: &str) {
    CANON_COLD_OPEN_COUNT.fetch_add(1, Ordering::Relaxed);
    let key = crate::commands::vectorstore_ann::canonical_cache_key(project_path);
    let map = CANON_COLD_OPENS_BY_KEY.get_or_init(|| std::sync::Mutex::new(HashMap::new()));
    let mut guard = lock_recover(map);
    *guard.entry(key).or_insert(0) += 1;
}

#[cfg(test)]
pub(crate) fn cold_open_count_for_test(project_path: &str) -> usize {
    let key = crate::commands::vectorstore_ann::canonical_cache_key(project_path);
    CANON_COLD_OPENS_BY_KEY
        .get()
        .map(|m| lock_recover(m).get(&key).copied().unwrap_or(0))
        .unwrap_or(0)
}

/// 单调递增的 `CANON_STORE_CACHE` 失效 epoch，屏蔽跨 `.await` 并发失效后的陈旧连接回填。
pub(super) static CANON_STORE_CACHE_EPOCH: AtomicU64 = AtomicU64::new(0);

fn lock_canon_store_cache(
) -> std::sync::MutexGuard<'static, crate::canon::store_helpers::CanonStoreCache> {
    match canon_store_cache().lock() {
        Ok(guard) => guard,
        Err(poisoned) => {
            log::error!("[canon_store] CANON_STORE_CACHE lock poisoned; recovering");
            poisoned.into_inner()
        }
    }
}

pub(super) fn commit_canon_store_cache_if_epoch(
    cache_key: String,
    entry: CachedCanonEntry,
    epoch_before: u64,
) -> bool {
    let mut guard = lock_canon_store_cache();
    let current_epoch = CANON_STORE_CACHE_EPOCH.load(Ordering::Acquire);
    if guard.was_invalidated_since(&cache_key, epoch_before, current_epoch) {
        return false;
    }
    guard.insert(cache_key, entry);
    true
}

/// 使指定项目的 `CanonStore` 与 `CanonSearch` 进程级缓存同步失效（恢复/迁移/回滚/连接清理后调用）。
/// 严守 A8 单向锁序：各叶锁顺序独立短持有、绝不嵌套且不跨 `.await`。
pub(crate) fn invalidate_canon_store_cache(project_path: &str) {
    let key = crate::commands::vectorstore_ann::canonical_cache_key(project_path);
    {
        let mut guard = lock_canon_store_cache();
        let next_epoch = CANON_STORE_CACHE_EPOCH.fetch_add(1, Ordering::AcqRel) + 1;
        guard.invalidate(&key, next_epoch);
    }
    crate::canon::search_io::invalidate_canon_search_caches_by_key(Some(&key));
}

pub(super) const UPSERT_CHUNK_SIZE: usize = 200;

pub(crate) async fn rollback_table_to_version(
    table: &lancedb::Table,
    version: u64,
    context: &str,
) -> Result<(), String> {
    match table.checkout(version).await {
        Ok(()) => match table.restore().await {
            Ok(()) => Ok(()),
            Err(err) => {
                let msg =
                    format!("[canon] rollback restore({version}) failed during {context}: {err}");
                log::error!("{msg}");
                Err(msg)
            }
        },
        Err(err) => {
            let msg =
                format!("[canon] rollback checkout({version}) failed during {context}: {err}");
            log::error!("{msg}");
            Err(msg)
        }
    }
}

pub(super) fn pending_backfill_marker_path(project_path: &str) -> std::path::PathBuf {
    std::path::PathBuf::from(db_path(project_path)).join(".canon-backfill-pending")
}

pub(super) fn write_pending_backfill_marker(marker_path: &std::path::Path) -> Result<(), String> {
    if let Some(parent) = marker_path.parent() {
        std::fs::create_dir_all(parent).map_err(|err| {
            log::error!(
                "[canon_store] failed to create parent dir for pending backfill marker {:?}: {err}",
                marker_path
            );
            format!(
                "failed to create parent dir for pending backfill marker '{}': {err}",
                marker_path.display()
            )
        })?;
    }
    std::fs::write(marker_path, b"pending\n").map_err(|err| {
        log::error!(
            "[canon_store] failed to persist pending backfill marker {:?}: {err}",
            marker_path
        );
        format!(
            "failed to persist pending backfill marker '{}': {err}",
            marker_path.display()
        )
    })
}

pub(super) fn pending_backfill_marker_exists(
    marker_path: &std::path::Path,
) -> Result<bool, String> {
    match marker_path.try_exists() {
        Ok(exists) => Ok(exists),
        Err(err) => {
            log::error!(
                "[canon_store] failed to check pending backfill marker {:?}: {err}",
                marker_path
            );
            Err(format!(
                "failed to inspect pending backfill marker '{}': {err}",
                marker_path.display()
            ))
        }
    }
}

pub(super) fn clear_pending_backfill_marker(marker_path: &std::path::Path) {
    if let Err(err) = std::fs::remove_file(marker_path) {
        if err.kind() != std::io::ErrorKind::NotFound {
            log::warn!(
                "[canon_store] failed to clear pending backfill marker {:?}: {err}",
                marker_path
            );
        }
    }
}

/// #202.7: 实体向量同步失败时持久化 dirty/`pending-reindex` 标记并返回告警串；成功时清除旧标记。
pub(crate) async fn handle_vector_sync_outcome(
    project_id: &str,
    revision: u64,
    affected_ids: Vec<String>,
    archived_ids: &[String],
    sync_res: Result<(), String>,
) -> (Option<String>, bool) {
    let marker_path =
        std::path::PathBuf::from(db_path(project_id)).join(".canon-vector-reindex-pending");
    match sync_res {
        Ok(()) => {
            let _ = tokio::task::spawn_blocking(move || {
                let _ = std::fs::remove_file(&marker_path);
            })
            .await;
            (None, false)
        }
        Err(err) => {
            log::warn!("[canon] sync_entity_vectors failed after upsert_entities: {err}");
            let payload = serde_json::json!({
                "revision": revision,
                "error": err,
                "affectedEntityIds": affected_ids,
                "archivedEntityIds": archived_ids,
                "updatedAtMs": chrono::Utc::now().timestamp_millis(),
            });
            let bytes = serde_json::to_vec_pretty(&payload).unwrap_or_default();
            let persist_res = tokio::task::spawn_blocking(move || {
                if let Some(parent) = marker_path.parent() {
                    std::fs::create_dir_all(parent)
                        .map_err(|e| format!("create marker dir failed: {e}"))?;
                }
                crate::commands::fs::write_atomic_physical_bytes(&marker_path, &bytes)
            })
            .await
            .map_err(|e| format!("join marker task failed: {e}"))
            .and_then(|r| r);
            let warning = match persist_res {
                Ok(()) => format!(
                    "sync_entity_vectors failed (pending-reindex marker persisted): {err}"
                ),
                Err(m_err) => format!(
                    "sync_entity_vectors failed ({err}); failed to persist pending-reindex marker: {m_err}"
                ),
            };
            (Some(warning), true)
        }
    }
}

pub(super) async fn pending_backfill_marker_exists_async(
    marker_path: &std::path::Path,
) -> Result<bool, String> {
    let owned = marker_path.to_path_buf();
    crate::panic_guard::run_guarded_blocking("inspect pending backfill marker", move || {
        pending_backfill_marker_exists(&owned)
    })
    .await
}

pub(super) async fn write_pending_backfill_marker_async(
    marker_path: &std::path::Path,
) -> Result<(), String> {
    let owned = marker_path.to_path_buf();
    crate::panic_guard::run_guarded_blocking("write pending backfill marker", move || {
        write_pending_backfill_marker(&owned)
    })
    .await
}

pub(super) async fn clear_pending_backfill_marker_async(marker_path: &std::path::Path) {
    let owned = marker_path.to_path_buf();
    if let Err(e) = tokio::task::spawn_blocking(move || clear_pending_backfill_marker(&owned)).await
    {
        log::warn!("[canon_store] clear pending backfill marker task join error: {e}");
    }
}

pub(super) fn reconcile_locked_manifest_action(
    project_path: &str,
    loaded: Result<Option<crate::canon::types::SchemaManifest>, String>,
) -> Result<(crate::canon::types::SchemaManifest, bool), String> {
    let latest = loaded?.unwrap_or_else(|| {
        crate::canon::types::SchemaManifest::new(crate::canon::types::SchemaVersion(1))
    });
    if latest.version > crate::canon::types::CURRENT_SCHEMA_VERSION {
        invalidate_canon_store_cache(project_path);
        return Err(format!(
            "Canon schema version v{} is newer than supported v{}; refusing to open newer database with older version",
            latest.version.get(),
            crate::canon::types::CURRENT_SCHEMA_VERSION.get()
        ));
    }
    let needs_migrate = latest.version < crate::canon::types::CURRENT_SCHEMA_VERSION;
    Ok((latest, needs_migrate))
}

pub(super) async fn retry_pending_backfill_with<'a, F, C>(
    marker_exists: Result<bool, String>,
    run_backfill: F,
    clear_marker: C,
) -> Result<bool, String>
where
    F: FnOnce() -> BoxFut<'a, Result<(), String>>,
    C: FnOnce() -> BoxFut<'a, ()>,
{
    if !marker_exists? {
        return Ok(false);
    }
    match run_backfill().await {
        Ok(()) => {
            clear_marker().await;
            Ok(false)
        }
        Err(err) => {
            log::error!("[canon_store] pending post-migrate backfill retry failed: {err}");
            Ok(true)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    struct TempTestDir(std::path::PathBuf);

    impl TempTestDir {
        fn new(tag: &str) -> Self {
            static SEQ: AtomicU64 = AtomicU64::new(0);
            let n = SEQ.fetch_add(1, Ordering::Relaxed);
            let path = std::env::temp_dir().join(format!(
                "niko-buddy-store-cache-{tag}-{}-{n}",
                std::process::id()
            ));
            let _ = std::fs::remove_dir_all(&path);
            std::fs::create_dir_all(&path).expect("create temp test dir");
            Self(path)
        }

        fn path(&self) -> &std::path::Path {
            &self.0
        }
    }

    impl Drop for TempTestDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    #[tokio::test]
    async fn pending_backfill_marker_roundtrip_and_idempotent_clear() {
        let dir = TempTestDir::new("roundtrip");
        let project = dir.path().to_string_lossy().to_string();
        let marker = pending_backfill_marker_path(&project);
        assert!(marker.ends_with(".canon-backfill-pending"));
        assert!(!pending_backfill_marker_exists_async(&marker)
            .await
            .expect("initial check"));

        // 清除不存在的标记文件应幂等静默
        clear_pending_backfill_marker_async(&marker).await;
        assert!(!pending_backfill_marker_exists(&marker).expect("still absent"));

        write_pending_backfill_marker_async(&marker)
            .await
            .expect("write marker");
        assert!(pending_backfill_marker_exists_async(&marker)
            .await
            .expect("exists after write"));

        clear_pending_backfill_marker_async(&marker).await;
        assert!(!pending_backfill_marker_exists_async(&marker)
            .await
            .expect("absent after clear"));
    }

    #[test]
    fn write_pending_backfill_marker_errors_when_target_is_directory() {
        let dir = TempTestDir::new("dir-err");
        let err = write_pending_backfill_marker(dir.path())
            .expect_err("writing marker over existing directory should fail");
        assert!(err.contains("failed to persist pending backfill marker"));
    }

    #[test]
    fn invalidate_canon_store_cache_advances_epoch_and_cold_open_counter_tracks_project() {
        let dir = TempTestDir::new("epoch");
        let project = dir.path().to_string_lossy().to_string();
        let before_epoch = CANON_STORE_CACHE_EPOCH.load(Ordering::Acquire);
        invalidate_canon_store_cache(&project);
        let after_epoch = CANON_STORE_CACHE_EPOCH.load(Ordering::Acquire);
        assert!(after_epoch > before_epoch);

        let before_opens = cold_open_count_for_test(&project);
        record_cold_open_for_test(&project);
        assert_eq!(cold_open_count_for_test(&project), before_opens + 1);
    }

    #[test]
    fn pending_backfill_marker_parent_file_conflict_and_dir_clear_paths() {
        let dir = TempTestDir::new("conflict");
        // 父路径是一个普通文件，触发 create_dir_all 错误分支
        let blocking_file = dir.path().join("not-a-dir");
        std::fs::write(&blocking_file, b"x").expect("write blocking file");
        let bad_marker = blocking_file.join(".canon-backfill-pending");
        let err = write_pending_backfill_marker(&bad_marker)
            .expect_err("parent being a file must fail create_dir_all");
        assert!(err.contains("failed to create parent dir"));

        // 尝试清理一个非空目录，触发非 NotFound 的 remove_file 告警分支（不 panic）
        let subdir = dir.path().join("subdir-as-marker");
        std::fs::create_dir_all(&subdir).expect("mkdir subdir");
        clear_pending_backfill_marker(&subdir);
        assert!(subdir.exists());
    }
}

#[cfg(test)]
#[path = "store_cache_w3b_tests.rs"]
mod w3b_tests;
