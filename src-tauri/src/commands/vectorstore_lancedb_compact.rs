// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

//! LanceDB 版本感知自动压实与旧版本清理辅助（Issue #113）。
//!
//! 统一治理 `wiki_chunks_v2` 与 `canon_*` 全部 LanceDB 物理表的 `_versions/*.manifest` 膨胀：
//! - 低成本 `read_dir` 统计 `<lancedb_dir>/<table_name>.lance/_versions` 下 `.manifest` 文件数；
//! - 达到 `LANCEDB_VERSION_COMPACT_THRESHOLD`（20）时自动触发文件压实 + 旧版本清理（保留最新 3 个版本，
//!   `delete_unverified = false`，避免误删并发写入中的未验证分片文件）；
//! - 同步承载 `wiki_chunks_v2` 的写计数节流与空闲压实状态，保持 `vectorstore_lancedb.rs` 低于行数红线。

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, LazyLock, Mutex};
use std::time::Duration;

use lancedb::table::{CompactionOptions, OptimizeAction};
use lancedb::Table;

use crate::err_ctx::ResultCtxExt;

/// 触发自动压实与旧版本清理的 `_versions/*.manifest` 文件数阈值（Issue #113）。
pub(crate) const LANCEDB_VERSION_COMPACT_THRESHOLD: usize = 20;
/// 自动版本清理时尽量保留的最新 manifest 版本数（Issue #113）。
pub(crate) const LANCEDB_AUTO_RETAIN_VERSIONS: u64 = 3;

/// Chunk-table compaction trigger threshold (cumulative change count).
pub(super) const CHUNK_COMPACTION_THRESHOLD: u64 = 1_000;
/// Manifest versions retained during chunk-table prune (keep newest K).
pub(super) const CHUNK_RETAIN_VERSIONS: u64 = LANCEDB_AUTO_RETAIN_VERSIONS;

/// Minimum dirty count required before an idle-time compaction is triggered.
pub const IDLE_COMPACTION_DIRTY_THRESHOLD: u64 = 10;
/// Minimum quiet/idle duration (ms) after the last mutation before compaction can run.
pub const IDLE_COMPACTION_WINDOW_MS: u64 = 3_000;

/// v2 chunk-table compaction report.
#[derive(Debug, Clone, Default, serde::Serialize)]
pub struct ChunkCompactionReport {
    pub fragments_removed: usize,
    pub fragments_added: usize,
    pub files_removed: usize,
    pub files_added: usize,
    pub bytes_removed: u64,
    pub old_versions_removed: u64,
}

/// 统计 `<lancedb_dir>/<table_name>.lance/_versions` 目录下的 `.manifest` 文件数。
/// 目录不存在或无法读取时返回 0（容错不阻塞主写路径）。
pub(crate) fn count_table_manifest_versions(lancedb_dir: &Path, table_name: &str) -> usize {
    let versions_dir = lancedb_dir
        .join(format!("{table_name}.lance"))
        .join("_versions");
    let Ok(entries) = std::fs::read_dir(&versions_dir) else {
        return 0;
    };
    entries
        .flatten()
        .filter(|entry| {
            entry
                .path()
                .extension()
                .and_then(|ext| ext.to_str())
                .is_some_and(|ext| ext.eq_ignore_ascii_case("manifest"))
        })
        .count()
}

/// 判断指定 LanceDB 表的 `_versions/*.manifest` 数量是否达到自动压实清理阈值。
pub(crate) fn table_exceeds_version_threshold(
    lancedb_dir: &Path,
    table_name: &str,
    threshold: usize,
) -> bool {
    count_table_manifest_versions(lancedb_dir, table_name) >= threshold
}

/// 计算 `OptimizeAction::Prune` 的安全 `older_than` 窗口（Issue #148）：
/// - 仅当待保留最旧版本严格晚于待清理最新版本（`oldest_to_keep_ts > newest_to_prune_ts`）时，
///   取两者中点（gap==1ns 时取 `oldest_to_keep_ts`）使旧版本严格早于截断点且保留最新 K 个版本；
/// - 若两者时间戳相等或逆序（同毫秒突发写入 / 时钟回拨），或 `now <= cutoff` 无法构造正窗口，
///   返回 `None` 跳过本次清理，绝不返回 `Duration::zero()` 清空保留版本。
pub(crate) fn compute_prune_older_than(
    now: chrono::DateTime<chrono::Utc>,
    oldest_to_keep_ts: chrono::DateTime<chrono::Utc>,
    newest_to_prune_ts: chrono::DateTime<chrono::Utc>,
) -> Option<chrono::Duration> {
    if oldest_to_keep_ts <= newest_to_prune_ts {
        return None;
    }
    let gap = oldest_to_keep_ts - newest_to_prune_ts;
    let midpoint = newest_to_prune_ts + (gap / 2);
    let cutoff = if midpoint > newest_to_prune_ts {
        midpoint
    } else {
        oldest_to_keep_ts
    };
    let age = now - cutoff;
    if age <= chrono::Duration::zero() {
        return None;
    }
    Some(age)
}

/// 清理 LanceDB 表旧版本并尽量保留最新 `retain_versions` 个 manifest（`delete_unverified = false`）。
/// 返回 `(bytes_removed, old_versions_removed)`。
pub(crate) async fn prune_table_versions_with_retain(
    table: &Table,
    retain_versions: u64,
    prune_ctx: &str,
) -> Result<(u64, u64), String> {
    if retain_versions == 0 {
        return Ok((0, 0));
    }
    let versions = table.list_versions().await.ctx("list versions")?;
    let keep = retain_versions as usize;
    if versions.len() <= keep {
        return Ok((0, 0));
    }

    let mut sorted: Vec<_> = versions.iter().collect();
    sorted.sort_by_key(|v| std::cmp::Reverse(v.version));
    let oldest_to_keep = sorted[keep - 1];
    // 同毫秒突发写入保护：跳过与 oldest_to_keep 时间戳碰撞的候选版本，仅清理严格更早的历史版本，
    // 防止误删应保留的最近 `retain_versions` 个 manifest。
    let Some(newest_to_prune) = sorted[keep..]
        .iter()
        .copied()
        .find(|v| v.timestamp < oldest_to_keep.timestamp)
    else {
        return Ok((0, 0));
    };

    let now = chrono::Utc::now();
    let Some(age) =
        compute_prune_older_than(now, oldest_to_keep.timestamp, newest_to_prune.timestamp)
    else {
        return Ok((0, 0));
    };

    let stats = table
        .optimize(OptimizeAction::Prune {
            older_than: Some(age),
            delete_unverified: Some(false),
            error_if_tagged_old_versions: Some(false),
        })
        .await
        .ctx(prune_ctx)?;

    if let Some(ref p) = stats.prune {
        Ok((p.bytes_removed, p.old_versions))
    } else {
        Ok((0, 0))
    }
}

/// 若 `<lancedb_dir>/<table_name>.lance/_versions` 下 `.manifest` 数 >= `LANCEDB_VERSION_COMPACT_THRESHOLD`，
/// 对给定 LanceDB `Table` 执行文件压实 + 旧版本清理（保留最新 3 个版本）。
pub(crate) async fn maybe_compact_and_prune_table_by_versions(
    lancedb_dir: &Path,
    table_name: &str,
    table: &Table,
) -> Result<bool, String> {
    let dir_owned = lancedb_dir.to_path_buf();
    let name_owned = table_name.to_string();
    let version_count =
        tokio::task::spawn_blocking(move || count_table_manifest_versions(&dir_owned, &name_owned))
            .await
            .unwrap_or(0);
    if version_count < LANCEDB_VERSION_COMPACT_THRESHOLD {
        return Ok(false);
    }

    table
        .optimize(OptimizeAction::Compact {
            options: CompactionOptions::default(),
            remap_options: None,
        })
        .await
        .ctx_fmt(format_args!("auto compact {table_name}"))?;

    let (pruned_bytes, pruned_versions) = prune_table_versions_with_retain(
        table,
        LANCEDB_AUTO_RETAIN_VERSIONS,
        &format!("auto prune {table_name}"),
    )
    .await?;

    log::info!(
        "[lancedb] auto-compacted & pruned table '{}' (manifests_before={}, pruned_versions={}, pruned_bytes={})",
        table_name,
        version_count,
        pruned_versions,
        pruned_bytes
    );
    Ok(true)
}

static TABLE_AUTO_COMPACTING: LazyLock<Mutex<HashMap<String, Arc<AtomicBool>>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

const MAX_TABLE_AUTO_COMPACTING_ENTRIES: usize = 128;

fn try_acquire_table_auto_compaction_flag(
    lancedb_dir: &Path,
    table_name: &str,
) -> Option<Arc<AtomicBool>> {
    let dir_key = crate::commands::vectorstore_ann::canonical_dir_key(lancedb_dir);
    let key = format!("{dir_key}/{table_name}");
    let flag = {
        let mut map = lock_recover_logged(&TABLE_AUTO_COMPACTING, "TABLE_AUTO_COMPACTING");
        if !map.contains_key(&key) && map.len() >= MAX_TABLE_AUTO_COMPACTING_ENTRIES {
            map.retain(|_, f| f.load(Ordering::Acquire) || Arc::strong_count(f) > 1);
        }
        map.entry(key)
            .or_insert_with(|| Arc::new(AtomicBool::new(false)))
            .clone()
    };
    if flag
        .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
        .is_ok()
    {
        Some(flag)
    } else {
        None
    }
}

/// 最佳努力、防重入的按版本数触发单表压实与清理（供 `canon_*` 各表写后调用，绝不失败主写路径）。
pub(crate) async fn maybe_auto_compact_table_non_fatal(
    lancedb_dir: &Path,
    table_name: &str,
    table: &Table,
) -> bool {
    let dir_owned = lancedb_dir.to_path_buf();
    let name_owned = table_name.to_string();
    let exceeded = tokio::task::spawn_blocking(move || {
        table_exceeds_version_threshold(&dir_owned, &name_owned, LANCEDB_VERSION_COMPACT_THRESHOLD)
    })
    .await
    .unwrap_or(false);
    if !exceeded {
        return false;
    }
    let Some(flag) = try_acquire_table_auto_compaction_flag(lancedb_dir, table_name) else {
        log::debug!(
            "[lancedb] maybe_auto_compact_table_non_fatal skipped for '{}': already in flight",
            table_name
        );
        return false;
    };
    let _flag_guard = ChunkCompactionFlagGuard(flag);
    match maybe_compact_and_prune_table_by_versions(lancedb_dir, table_name, table).await {
        Ok(ran) => ran,
        Err(err) => {
            log::warn!(
                "[lancedb] auto compaction/prune failed for '{}' (non-fatal): {err}",
                table_name
            );
            false
        }
    }
}

// ──────────────────────────────────────────────────────────────────────
// Chunk-table compaction (wiki_chunks_v2)
// ──────────────────────────────────────────────────────────────────────

/// Threshold-trigger compact: only compacts once cumulative changes reach
/// the threshold; below it returns Ok(None) (no-op). Missing table → Ok(None).
#[cfg(test)]
pub(crate) async fn maybe_compact_chunks(
    project_path: &str,
    total_changes: u64,
) -> Result<Option<ChunkCompactionReport>, String> {
    crate::commands::vectorstore_ann::assert_vectorstore_scope(
        project_path,
        crate::fs_scope::Access::Write,
    )
    .await?;
    if total_changes < CHUNK_COMPACTION_THRESHOLD {
        return Ok(None);
    }
    let Some(flag) = try_acquire_chunk_compaction_flag(project_path) else {
        log::debug!("[vectorstore] maybe_compact_chunks skipped: compaction already in flight");
        return Ok(None);
    };
    let _flag_guard = ChunkCompactionFlagGuard(flag);
    compact_chunks_unchecked(project_path).await.map(Some)
}

/// Force file compaction + old-version prune on wiki_chunks_v2.
/// Missing table returns an empty report (Ok), matching lenient semantics.
pub async fn compact_chunks(project_path: &str) -> Result<ChunkCompactionReport, String> {
    crate::commands::vectorstore_ann::assert_vectorstore_scope(
        project_path,
        crate::fs_scope::Access::Write,
    )
    .await?;
    let Some(flag) = try_acquire_chunk_compaction_flag(project_path) else {
        log::debug!("[vectorstore] compact_chunks skipped: compaction already in flight");
        return Ok(ChunkCompactionReport::default());
    };
    let _flag_guard = ChunkCompactionFlagGuard(flag);
    compact_chunks_unchecked(project_path).await
}

/// 内部压实实现（调用方已确认写作用域），全程持有项目级写锁与写入路径严格串行化，
/// 消除压实 / 索引构建 / 旧版本清理与并发 upsert / delete 的竞争。
pub(super) async fn compact_chunks_unchecked(
    project_path: &str,
) -> Result<ChunkCompactionReport, String> {
    let write_lock = crate::commands::vectorstore_ann::project_write_lock(project_path);
    let _write_guard = write_lock.lock().await;

    let Some(cached) = crate::commands::vectorstore_ann::get_cached_table_v2(project_path).await?
    else {
        return Ok(ChunkCompactionReport::default());
    };
    let table = cached.table;

    let mut report = ChunkCompactionReport::default();

    // Step 1: file compaction (merge small files)
    let cstats = table
        .optimize(OptimizeAction::Compact {
            options: CompactionOptions::default(),
            remap_options: None,
        })
        .await
        .ctx("compact chunks")?;

    // Step 1.5: 行数达到 256 后构建/刷新 Cosine IvfPq ANN 索引（非致命，失败时显式记录告警）
    if let Err(err) = crate::commands::vectorstore_ann::ensure_ivf_pq_index(&table).await {
        log::warn!(
            "[vectorstore] ensure_ivf_pq_index failed during compact_chunks (non-fatal): {err}"
        );
    }

    // Step 2: old-version prune (keep newest K manifest versions)
    let (pruned_bytes, pruned_versions) = prune_chunk_table_versions(&table).await?;

    if let Some(ref c) = cstats.compaction {
        report.fragments_removed += c.fragments_removed;
        report.fragments_added += c.fragments_added;
        report.files_removed += c.files_removed;
        report.files_added += c.files_added;
    }
    report.bytes_removed += pruned_bytes;
    report.old_versions_removed += pruned_versions;

    Ok(report)
}

/// Prune old manifest versions, keeping the newest K. Returns
/// (pruned_bytes, pruned_versions).
pub(super) async fn prune_chunk_table_versions(table: &Table) -> Result<(u64, u64), String> {
    prune_table_versions_with_retain(table, CHUNK_RETAIN_VERSIONS, "prune chunks").await
}

/// Cumulative chunk-row mutations per project, applied through the write path
/// (upsert adds + deletes). Used only to throttle compaction frequency.
pub(super) static CHUNK_WRITE_MUTATIONS: LazyLock<Mutex<HashMap<String, u64>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

/// Timestamp of the last chunk mutation per project (ms since UNIX_EPOCH).
pub(super) static CHUNK_LAST_MUTATION_TS: LazyLock<Mutex<HashMap<String, u64>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

/// Per-project 后台压实在途标志映射（防止同一项目并发重入 `compact_chunks` + IVF-PQ 重训）。
pub(super) static CHUNK_COMPACTING_PROJECTS: LazyLock<Mutex<HashMap<String, Arc<AtomicBool>>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

pub(super) const MAX_CHUNK_COMPACTING_ENTRIES: usize = 64;

pub(super) struct ChunkCompactionFlagGuard(pub(super) Arc<AtomicBool>);

impl Drop for ChunkCompactionFlagGuard {
    fn drop(&mut self) {
        self.0.store(false, Ordering::Release);
    }
}

pub(super) fn chunk_compaction_key(project_path: &str) -> String {
    crate::commands::vectorstore_ann::canonical_cache_key(project_path)
}

pub(super) fn lock_recover_logged<'a, T>(
    mutex: &'a Mutex<T>,
    name: &str,
) -> std::sync::MutexGuard<'a, T> {
    match mutex.lock() {
        Ok(guard) => guard,
        Err(poisoned) => {
            log::error!("[vectorstore] {name} poisoned; recovering");
            poisoned.into_inner()
        }
    }
}

/// Wait until any in-flight background chunk compaction for `project_path` settles.
/// Returns `true` when idle before `timeout`, or `false` if still running on timeout.
pub async fn wait_for_chunk_compaction_idle(project_path: &str, timeout: Duration) -> bool {
    let key = chunk_compaction_key(project_path);
    let deadline = tokio::time::Instant::now() + timeout;
    loop {
        let in_flight = {
            let map = lock_recover_logged(&CHUNK_COMPACTING_PROJECTS, "CHUNK_COMPACTING_PROJECTS");
            map.get(&key)
                .map(|flag| flag.load(Ordering::Acquire))
                .unwrap_or(false)
        };
        if !in_flight {
            return true;
        }
        if tokio::time::Instant::now() >= deadline {
            return false;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
}

pub(super) fn try_acquire_chunk_compaction_flag(project_path: &str) -> Option<Arc<AtomicBool>> {
    let key = chunk_compaction_key(project_path);
    let flag = {
        let mut map = lock_recover_logged(&CHUNK_COMPACTING_PROJECTS, "CHUNK_COMPACTING_PROJECTS");
        if !map.contains_key(&key) && map.len() >= MAX_CHUNK_COMPACTING_ENTRIES {
            map.retain(|_, f| f.load(Ordering::Acquire));
        }
        map.entry(key)
            .or_insert_with(|| Arc::new(AtomicBool::new(false)))
            .clone()
    };
    if flag
        .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
        .is_ok()
    {
        Some(flag)
    } else {
        None
    }
}

pub(super) fn lock_chunk_write_mutations() -> std::sync::MutexGuard<'static, HashMap<String, u64>> {
    lock_recover_logged(&CHUNK_WRITE_MUTATIONS, "CHUNK_WRITE_MUTATIONS")
}

pub(super) fn lock_chunk_last_mutation_ts() -> std::sync::MutexGuard<'static, HashMap<String, u64>>
{
    lock_recover_logged(&CHUNK_LAST_MUTATION_TS, "CHUNK_LAST_MUTATION_TS")
}

pub(super) fn now_epoch_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// Best-effort compaction trigger invoked after a successful chunk-row
/// mutation (upsert / delete). Triggers background compaction when EITHER
/// cumulative row mutations reach `CHUNK_COMPACTION_THRESHOLD` OR on-disk
/// `_versions/*.manifest` reaches `LANCEDB_VERSION_COMPACT_THRESHOLD` (20).
pub(super) async fn maybe_trigger_after_write(project_path: &str, delta: u64) {
    let key = chunk_compaction_key(project_path);
    let now = now_epoch_ms();
    let reached_row_threshold = {
        let mut counters = lock_chunk_write_mutations();
        let mut ts_map = lock_chunk_last_mutation_ts();
        ts_map.insert(key.clone(), now);

        let entry = counters.entry(key.clone()).or_insert(0);
        *entry = entry.saturating_add(delta);
        let reached = *entry >= CHUNK_COMPACTION_THRESHOLD;
        if reached {
            *entry = 0;
        }
        reached
    };

    let reached_version_threshold = if reached_row_threshold {
        false
    } else {
        let db_dir = PathBuf::from(crate::commands::vectorstore_ann::normalized_db_path(
            project_path,
        ));
        let exceeded = tokio::task::spawn_blocking(move || {
            table_exceeds_version_threshold(
                &db_dir,
                super::TABLE_V2,
                LANCEDB_VERSION_COMPACT_THRESHOLD,
            )
        })
        .await
        .unwrap_or(false);
        if exceeded {
            let mut counters = lock_chunk_write_mutations();
            counters.insert(key, 0);
        }
        exceeded
    };

    if !reached_row_threshold && !reached_version_threshold {
        return;
    }

    let Some(flag) = try_acquire_chunk_compaction_flag(project_path) else {
        log::debug!(
            "[vectorstore] maybe_trigger_after_write skipped: compaction already in flight"
        );
        return;
    };
    let owned_path = project_path.to_string();
    tokio::spawn(async move {
        let _flag_guard = ChunkCompactionFlagGuard(flag);
        if let Err(e) = compact_chunks_unchecked(&owned_path).await {
            log::warn!("[vectorstore] background chunk compaction failed (non-fatal): {e}");
        }
    });
}

/// Low-priority adaptive idle compaction.
/// Runs when at least `IDLE_COMPACTION_WINDOW_MS` has elapsed since the last
/// in-memory mutation AND either:
/// - in-memory dirty mutations reached `IDLE_COMPACTION_DIRTY_THRESHOLD`, OR
/// - on-disk `_versions/*.manifest` count exceeds `CHUNK_RETAIN_VERSIONS`
///   (cold-start recovery after app restart when in-memory dirty counter is 0).
pub async fn adaptive_idle_compaction(
    project_path: &str,
) -> Result<Option<ChunkCompactionReport>, String> {
    crate::commands::vectorstore_ann::assert_vectorstore_scope(
        project_path,
        crate::fs_scope::Access::Write,
    )
    .await?;
    let key = chunk_compaction_key(project_path);
    let now = now_epoch_ms();
    let (dirty_reached, idle_elapsed) = {
        let counters = lock_chunk_write_mutations();
        let ts_map = lock_chunk_last_mutation_ts();
        let dirty = counters.get(&key).copied().unwrap_or(0);
        let last_ts = ts_map.get(&key).copied().unwrap_or(0);

        (
            dirty >= IDLE_COMPACTION_DIRTY_THRESHOLD,
            now.saturating_sub(last_ts) >= IDLE_COMPACTION_WINDOW_MS,
        )
    };

    if !idle_elapsed {
        return Ok(None);
    }

    let disk_versions_exceeded = if dirty_reached {
        false
    } else {
        let db_dir = PathBuf::from(crate::commands::vectorstore_ann::normalized_db_path(
            project_path,
        ));
        tokio::task::spawn_blocking(move || {
            count_table_manifest_versions(&db_dir, super::TABLE_V2) > CHUNK_RETAIN_VERSIONS as usize
        })
        .await
        .unwrap_or(false)
    };

    if !dirty_reached && !disk_versions_exceeded {
        return Ok(None);
    }

    let Some(flag) = try_acquire_chunk_compaction_flag(project_path) else {
        log::debug!("[vectorstore] adaptive_idle_compaction skipped: compaction already in flight");
        return Ok(None);
    };
    let _flag_guard = ChunkCompactionFlagGuard(flag);
    {
        let mut counters = lock_chunk_write_mutations();
        counters.insert(key, 0);
    }
    compact_chunks_unchecked(project_path).await.map(Some)
}

#[cfg(test)]
mod compact_tests {
    use super::*;

    struct TempCompactDir(PathBuf);

    impl TempCompactDir {
        fn new(tag: &str) -> Self {
            let dir = std::env::temp_dir().join(format!(
                "nb-lancedb-compact-{tag}-{}-{}",
                std::process::id(),
                uuid::Uuid::new_v4().simple()
            ));
            std::fs::create_dir_all(&dir).expect("create temp dir");
            Self(dir)
        }
    }

    impl Drop for TempCompactDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn version_threshold_helper_counts_only_manifest_files_and_checks_threshold() {
        let tmp = TempCompactDir::new("threshold");
        assert_eq!(count_table_manifest_versions(&tmp.0, "wiki_chunks_v2"), 0);
        assert!(!table_exceeds_version_threshold(
            &tmp.0,
            "wiki_chunks_v2",
            LANCEDB_VERSION_COMPACT_THRESHOLD
        ));

        let versions_dir = tmp.0.join("wiki_chunks_v2.lance").join("_versions");
        std::fs::create_dir_all(&versions_dir).unwrap();
        // 非 .manifest 杂文件不计入
        std::fs::write(versions_dir.join("note.txt"), b"x").unwrap();
        std::fs::write(versions_dir.join("1.tmp"), b"x").unwrap();

        for i in 1..LANCEDB_VERSION_COMPACT_THRESHOLD {
            std::fs::write(versions_dir.join(format!("{i}.manifest")), b"m").unwrap();
        }
        assert_eq!(
            count_table_manifest_versions(&tmp.0, "wiki_chunks_v2"),
            LANCEDB_VERSION_COMPACT_THRESHOLD - 1
        );
        assert!(!table_exceeds_version_threshold(
            &tmp.0,
            "wiki_chunks_v2",
            LANCEDB_VERSION_COMPACT_THRESHOLD
        ));

        std::fs::write(
            versions_dir.join(format!("{LANCEDB_VERSION_COMPACT_THRESHOLD}.manifest")),
            b"m",
        )
        .unwrap();
        assert_eq!(
            count_table_manifest_versions(&tmp.0, "wiki_chunks_v2"),
            LANCEDB_VERSION_COMPACT_THRESHOLD
        );
        assert!(table_exceeds_version_threshold(
            &tmp.0,
            "wiki_chunks_v2",
            LANCEDB_VERSION_COMPACT_THRESHOLD
        ));
    }

    #[test]
    fn compute_prune_older_than_handles_distinct_and_identical_timestamps() {
        let now = chrono::Utc::now();
        let older = now - chrono::Duration::seconds(10);
        let newer = now - chrono::Duration::seconds(4);

        let d_distinct = compute_prune_older_than(now, newer, older)
            .expect("distinct timestamps should yield positive prune duration");
        // 中点在 now - 7s，older_than 应约为 7s（严格位于 4s..10s 之间）
        assert!(d_distinct > chrono::Duration::seconds(4));
        assert!(d_distinct < chrono::Duration::seconds(10));

        // Issue #148: 同时间戳突发写入绝不返回 Duration::zero()（避免误删保留版本），而是安全返回 None 跳过
        assert_eq!(compute_prune_older_than(now, newer, newer), None);
        // 时钟逆序（oldest_to_keep < newest_to_prune）同样安全返回 None
        assert_eq!(compute_prune_older_than(now, older, newer), None);
        // now 落后于截断点（时钟回拨）同样绝不退化为 Duration::zero()
        let future_keep = now + chrono::Duration::seconds(5);
        let future_prune = now + chrono::Duration::seconds(1);
        assert_eq!(
            compute_prune_older_than(now, future_keep, future_prune),
            None
        );
    }

    #[test]
    fn compute_prune_older_than_handles_1ns_gap_without_zero_duration() {
        let now = chrono::Utc::now();
        let older = now - chrono::Duration::milliseconds(50);
        let newer = older + chrono::Duration::nanoseconds(1);

        let d = compute_prune_older_than(now, newer, older)
            .expect("1ns gap strictly before now should yield positive duration");
        assert!(d > chrono::Duration::zero());
        assert_eq!(now - d, newer);
    }

    #[tokio::test]
    async fn maybe_compact_and_prune_table_by_versions_shrinks_manifests_over_threshold() {
        use arrow_array::{RecordBatch, StringArray};
        use arrow_schema::{DataType, Field, Schema};

        let tmp = TempCompactDir::new("real-prune");
        let db = lancedb::connect(&tmp.0.to_string_lossy())
            .execute()
            .await
            .expect("connect");
        let schema = Arc::new(Schema::new(vec![Field::new("id", DataType::Utf8, false)]));
        let mk_batch = |val: &str| {
            RecordBatch::try_new(schema.clone(), vec![Arc::new(StringArray::from(vec![val]))])
                .unwrap()
        };
        let table = db
            .create_table("canon_demo", vec![mk_batch("v0")])
            .execute()
            .await
            .expect("create");

        for i in 1..=(LANCEDB_VERSION_COMPACT_THRESHOLD + 2) {
            table
                .add(vec![mk_batch(&format!("v{i}"))])
                .execute()
                .await
                .expect("add");
        }
        let before = count_table_manifest_versions(&tmp.0, "canon_demo");
        assert!(
            before >= LANCEDB_VERSION_COMPACT_THRESHOLD,
            "before={before}"
        );

        let compacted = maybe_compact_and_prune_table_by_versions(&tmp.0, "canon_demo", &table)
            .await
            .expect("auto compact");
        assert!(compacted);

        let after = count_table_manifest_versions(&tmp.0, "canon_demo");
        assert!(
            after < before,
            "manifests must shrink after auto compact/prune (before={before}, after={after})"
        );
    }
}
