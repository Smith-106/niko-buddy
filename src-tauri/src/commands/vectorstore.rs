use arrow_array::{Array, Float32Array, StringArray, UInt32Array};
use lancedb::table::{CompactionOptions, OptimizeAction};
use lancedb::Table;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::collections::HashSet;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, LazyLock, Mutex};
use std::time::Duration;
use tokio::sync::{Semaphore, SemaphorePermit};

use crate::panic_guard::run_guarded_async;

// ──────────────────────────────────────────────────────────────────────
// Chunk-table compaction (wiki_chunks_v2)
// Pattern mirrors canon/store.rs compact_if_needed / compact_tables /
// optimize. vectorstore keeps no long-lived cross-call state, so the host
// write path (upsert / delete) bumps a cumulative change counter and hands
// it to maybe_compact_chunks; below the threshold this is a no-op.
//
// WIRED: upsert_chunks and delete_page now call maybe_trigger_after_write
// (see do_vector_upsert_chunks / do_vector_delete_page), which routes the
// cumulative counter into maybe_compact_chunks. Compaction is best-effort
// background maintenance and never fails the host write.
// ──────────────────────────────────────────────────────────────────────

/// Chunk-table compaction trigger threshold (cumulative change count).
const CHUNK_COMPACTION_THRESHOLD: u64 = 1_000;
/// Manifest versions retained during prune (keep newest K).
const CHUNK_RETAIN_VERSIONS: u64 = 5;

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

/// Threshold-trigger compact: only compacts once cumulative changes reach
/// the threshold; below it returns Ok(None) (no-op). Missing table → Ok(None).
pub async fn maybe_compact_chunks(
    project_path: &str,
    total_changes: u64,
) -> Result<Option<ChunkCompactionReport>, String> {
    super::vectorstore_ann::assert_vectorstore_scope(project_path, crate::fs_scope::Access::Write)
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
    super::vectorstore_ann::assert_vectorstore_scope(project_path, crate::fs_scope::Access::Write)
        .await?;
    let Some(flag) = try_acquire_chunk_compaction_flag(project_path) else {
        log::debug!("[vectorstore] compact_chunks skipped: compaction already in flight");
        return Ok(ChunkCompactionReport::default());
    };
    let _flag_guard = ChunkCompactionFlagGuard(flag);
    compact_chunks_unchecked(project_path).await
}

/// 内部压实实现（调用方已确认写作用域），复用旁路缓存的 `wiki_chunks_v2` 句柄。
async fn compact_chunks_unchecked(project_path: &str) -> Result<ChunkCompactionReport, String> {
    let Some(cached) = super::vectorstore_ann::get_cached_table_v2(project_path).await? else {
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
        .map_err(|e| format!("compact chunks: {e}"))?;

    // Step 1.5: 行数达到 256 后构建/刷新 Cosine IvfPq ANN 索引（非致命，失败时显式记录告警）
    if let Err(err) = super::vectorstore_ann::ensure_ivf_pq_index(&table).await {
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
/// (pruned_bytes, pruned_versions). Mirrors canon/store.rs prune_table_versions.
async fn prune_chunk_table_versions(table: &Table) -> Result<(u64, u64), String> {
    let versions = table
        .list_versions()
        .await
        .map_err(|e| format!("list versions: {e}"))?;

    if versions.len() <= CHUNK_RETAIN_VERSIONS as usize {
        return Ok((0, 0));
    }

    // Descending by version; keep the newest K, prune everything older.
    let mut sorted: Vec<_> = versions.iter().collect();
    sorted.sort_by_key(|v| std::cmp::Reverse(v.version));
    let oldest_to_keep = &sorted[CHUNK_RETAIN_VERSIONS as usize - 1];

    let now = chrono::Utc::now();
    let age = now - oldest_to_keep.timestamp;
    // +1s buffer to avoid boundary races (same as canon/store.rs).
    let age = age + chrono::Duration::seconds(1);

    let stats = table
        .optimize(OptimizeAction::Prune {
            older_than: Some(age),
            delete_unverified: Some(false),
            error_if_tagged_old_versions: Some(false),
        })
        .await
        .map_err(|e| format!("prune chunks: {e}"))?;

    if let Some(ref p) = stats.prune {
        Ok((p.bytes_removed, p.old_versions))
    } else {
        Ok((0, 0))
    }
}

// ──────────────────────────────────────────────────────────────────────
// Write-path compaction trigger
//
// The cumulative mutation counter is keyed by project_path, so writes to one
// project can never trigger another project's compaction. A small Mutex<HashMap>
// guards only the counter read/write (no lock is held across the compaction
// await). The counter merely decides *when* to compact (a throttle) — it never
// affects correctness.
// ──────────────────────────────────────────────────────────────────────

/// Cumulative chunk-row mutations per project, applied through the write path
/// (upsert adds + deletes). Used only to throttle compaction frequency.
static CHUNK_WRITE_MUTATIONS: LazyLock<Mutex<HashMap<String, u64>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

/// Timestamp of the last chunk mutation per project (ms since UNIX_EPOCH).
static CHUNK_LAST_MUTATION_TS: LazyLock<Mutex<HashMap<String, u64>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

/// Per-project 后台压实在途标志映射（防止同一项目并发重入 `compact_chunks` + IVF-PQ 重训）。
static CHUNK_COMPACTING_PROJECTS: LazyLock<Mutex<HashMap<String, Arc<AtomicBool>>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

const MAX_CHUNK_COMPACTING_ENTRIES: usize = 64;

struct ChunkCompactionFlagGuard(Arc<AtomicBool>);

impl Drop for ChunkCompactionFlagGuard {
    fn drop(&mut self) {
        self.0.store(false, Ordering::Release);
    }
}

fn chunk_compaction_key(project_path: &str) -> String {
    let key = super::vectorstore_ann::normalized_db_path(project_path);
    #[cfg(windows)]
    let key = key.to_lowercase();
    key
}

/// Wait until any in-flight background chunk compaction for `project_path` settles.
/// Returns `true` when idle before `timeout`, or `false` if still running on timeout.
pub async fn wait_for_chunk_compaction_idle(project_path: &str, timeout: Duration) -> bool {
    let key = chunk_compaction_key(project_path);
    let deadline = tokio::time::Instant::now() + timeout;
    loop {
        let in_flight = {
            let map = CHUNK_COMPACTING_PROJECTS.lock().unwrap_or_else(|poisoned| {
                log::error!("[vectorstore] CHUNK_COMPACTING_PROJECTS poisoned; recovering");
                poisoned.into_inner()
            });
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

fn try_acquire_chunk_compaction_flag(project_path: &str) -> Option<Arc<AtomicBool>> {
    let key = chunk_compaction_key(project_path);
    let flag = {
        let mut map = CHUNK_COMPACTING_PROJECTS.lock().unwrap_or_else(|poisoned| {
            log::error!("[vectorstore] CHUNK_COMPACTING_PROJECTS poisoned; recovering");
            poisoned.into_inner()
        });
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

fn lock_chunk_write_mutations() -> std::sync::MutexGuard<'static, HashMap<String, u64>> {
    CHUNK_WRITE_MUTATIONS.lock().unwrap_or_else(|poisoned| {
        log::error!("[vectorstore] CHUNK_WRITE_MUTATIONS poisoned; recovering");
        poisoned.into_inner()
    })
}

fn lock_chunk_last_mutation_ts() -> std::sync::MutexGuard<'static, HashMap<String, u64>> {
    CHUNK_LAST_MUTATION_TS.lock().unwrap_or_else(|poisoned| {
        log::error!("[vectorstore] CHUNK_LAST_MUTATION_TS poisoned; recovering");
        poisoned.into_inner()
    })
}

/// Minimum dirty count required before an idle-time compaction is triggered.
pub const IDLE_COMPACTION_DIRTY_THRESHOLD: u64 = 10;
/// Minimum quiet/idle duration (ms) after the last mutation before compaction can run.
pub const IDLE_COMPACTION_WINDOW_MS: u64 = 3_000;

fn now_epoch_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// Best-effort compaction trigger invoked after a successful chunk-row
/// mutation (upsert / delete). `delta` is the number of rows that changed.
///
/// Fault-tolerance semantics (why this NEVER fails the host write):
///   - Best-effort maintenance: the mutation has already committed; a
///     compaction hiccup must not roll back or error the caller.
///   - Throttle: rows accumulate per project; only once a project's total
///     reaches `>= CHUNK_COMPACTION_THRESHOLD` is `compact_chunks` dispatched,
///     and that project's counter resets to 0 so we compact at most once per
///     THRESHOLD writes to the same project rather than continuously.
///   - Missing table: compact_chunks returns an empty report (Ok) → no-op.
///   - Errors are swallowed (logged on debug builds) and never propagated.
async fn maybe_trigger_after_write(project_path: &str, delta: u64) {
    let key = chunk_compaction_key(project_path);
    let now = now_epoch_ms();
    let reached = {
        let mut counters = lock_chunk_write_mutations();
        let mut ts_map = lock_chunk_last_mutation_ts();
        ts_map.insert(key.clone(), now);

        let entry = counters.entry(key).or_insert(0);
        *entry = entry.saturating_add(delta);
        let reached = *entry >= CHUNK_COMPACTION_THRESHOLD;
        if reached {
            // Threshold reached → reset so we don't compact on every write.
            *entry = 0;
        }
        reached
    };
    if !reached {
        return;
    }

    // 阈值触发的 compact_chunks + IVF-PQ 重训改为带 per-project AtomicBool 防重入的后台任务，
    // 不阻塞同步写 IPC 路径。调用方已在写入口完成 fs_scope(Write) 校验。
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
            // Best-effort background maintenance: log and continue.
            log::warn!("[vectorstore] background chunk compaction failed (non-fatal): {e}");
        }
    });
}

/// Low-priority adaptive idle compaction.
/// Checks whether dirty mutations have accumulated above IDLE_COMPACTION_DIRTY_THRESHOLD
/// AND at least IDLE_COMPACTION_WINDOW_MS has elapsed since the last mutation.
/// If both conditions hold, dispatches compaction and resets the dirty counter.
pub async fn adaptive_idle_compaction(
    project_path: &str,
) -> Result<Option<ChunkCompactionReport>, String> {
    super::vectorstore_ann::assert_vectorstore_scope(project_path, crate::fs_scope::Access::Write)
        .await?;
    let key = chunk_compaction_key(project_path);
    let now = now_epoch_ms();
    let should_run = {
        let counters = lock_chunk_write_mutations();
        let ts_map = lock_chunk_last_mutation_ts();
        let dirty = counters.get(&key).copied().unwrap_or(0);
        let last_ts = ts_map.get(&key).copied().unwrap_or(0);

        dirty >= IDLE_COMPACTION_DIRTY_THRESHOLD
            && now.saturating_sub(last_ts) >= IDLE_COMPACTION_WINDOW_MS
    };

    if !should_run {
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

// ──────────────────────────────────────────────────────────────────────
// Startup reconciliation
//
// reconcile_chunks is deliberately PURE — it compares an expected chunk
// set against the actual table contents and returns an UPSERT / DELETE
// plan without touching the DB. This keeps the decision logic unit-
// testable and independent of LanceDB IO.
//
// WIRED (P1-IMP-10):
//   1. scan_actual_chunks reads the actual (page_id, chunk_index) set.
//   2. run_startup_reconcile executes the plan produced by
//      reconcile_chunks: under-provisioned pages (to_upsert /
//      to_reupsert_pages) are re-provisioned GROUPED BY page_id — each
//      page's full expected set is applied atomically through
//      do_vector_upsert_chunks (delete + add in one page-scoped
//      transaction, ApeRAG DocumentIndexReconciler grouping semantics) —
//      and stale pages (to_delete_pages) are removed via
//      do_vector_delete_page.
//   3. When a page upsert fails mid-flight (delete succeeded, add
//      failed), do_vector_upsert_chunks records the page in
//      .novel/vector-index/reconcile-pending.jsonl (digest-idempotent);
//      run_startup_reconcile consumes the queue with priority once the
//      page is re-provisioned.
// ──────────────────────────────────────────────────────────────────────

// M2-2：startup-reconcile 纯支撑层已剥离至 `vectorstore_reconcile.rs`——file_sync_watch 模式：新文件 + 原文件 re-export，外部 import 面零变化。
// 留守原文件：8 个 Tauri 命令（vector_*）、`run_startup_reconcile`（由 `vector_run_startup_reconcile` 命令引用）、
// `scan_actual_chunks` 等 LanceDB IO 执行层（避碰私有 TABLE_V2 / db_path）。
#[cfg(test)]
use super::vectorstore_reconcile::{
    append_reconcile_pending, read_reconcile_pending, update_reconcile_pending,
    write_reconcile_pending,
};
pub(crate) use super::vectorstore_reconcile::{
    append_reconcile_pending_async, chunk_input_to_upsert, chunk_set_digest,
};
use super::vectorstore_reconcile::{
    build_startup_reconcile_workset, consume_checked_pending_entries_async,
    measure_post_reconcile_drift, scan_existing_page_ids_for_pages, snapshot_pending_entries_async,
    sql_page_in_filter,
};
pub use super::vectorstore_reconcile::{
    reconcile_chunks, reconcile_page_ids, scan_actual_chunks, scan_actual_chunks_for_pages,
    scan_distinct_page_ids, ActualChunk, ExpectedChunk, ExpectedChunkInput, PageReconcilePlan,
    PageReconcileReport, ReconcilePendingEntry, ReconcilePlan, ReconcileReport,
};

#[cfg(test)]
fn snapshot_pending_entries(project_path: &str) -> HashSet<(String, String)> {
    read_reconcile_pending(project_path)
        .into_iter()
        .map(|e| (e.page_id, e.digest))
        .collect()
}

#[cfg(test)]
fn consume_checked_pending_entries(
    project_path: &str,
    checked_entries: &HashSet<(String, String)>,
    still_pending_pages: &HashSet<String>,
) -> Result<usize, String> {
    if checked_entries.is_empty() {
        return Ok(0);
    }
    update_reconcile_pending(project_path, |entries| {
        let mut consumed = 0usize;
        entries.retain(|entry| {
            let was_checked =
                checked_entries.contains(&(entry.page_id.clone(), entry.digest.clone()));
            if was_checked && !still_pending_pages.contains(&entry.page_id) {
                consumed += 1;
                false
            } else {
                true
            }
        });
        Ok(consumed)
    })
}

/// Execute the startup reconcile for a project.
///
/// Pipeline (ApeRAG DocumentIndexReconciler semantics — claim / group-by-
/// document atomic / status):
///   1. O(pages) page-count fast-path / selective chunk scan → plan;
///   2. to_reprovision_pages grouped by page_id → per-page atomic
///      re-provision via do_vector_upsert_chunks;
///   3. to_delete_pages → do_vector_delete_page per page;
///   4. reconcile-pending.jsonl consumed with priority;
///   5. final affected-page re-scan → drifted count.
pub async fn run_startup_reconcile(
    project_path: String,
    expected: Vec<ExpectedChunkInput>,
) -> Result<ReconcileReport, String> {
    run_startup_reconcile_with_post_snapshot_hook(project_path, expected, || {}).await
}

/// 执行启动对账并在完成 `snapshot_pending_entries` 后立即调用 `post_snapshot` 钩子（生产路径为零开销空闭包）。
async fn run_startup_reconcile_with_post_snapshot_hook<F>(
    project_path: String,
    expected: Vec<ExpectedChunkInput>,
    post_snapshot: F,
) -> Result<ReconcileReport, String>
where
    F: FnOnce(),
{
    if expected.is_empty() {
        return Ok(ReconcileReport {
            skipped: true,
            ..Default::default()
        });
    }

    super::vectorstore_ann::assert_vectorstore_scope(&project_path, crate::fs_scope::Access::Write)
        .await?;

    // 异步 upsert/delete 前先快照待检查的 (page_id, digest)，防止异步期间并发新追加条目被误消费。
    let checked_entries = snapshot_pending_entries_async(&project_path).await;
    post_snapshot();

    let workset = build_startup_reconcile_workset(&project_path, expected).await?;
    let mut report = ReconcileReport {
        unchanged_pages: workset.unchanged_pages,
        ..Default::default()
    };

    let mut pages: Vec<&String> = workset.re_provision_pages.iter().collect();
    pages.sort_unstable();
    for page_id in pages {
        let chunks = workset
            .expected_by_page
            .get(page_id)
            .cloned()
            .unwrap_or_default();
        let upserts: Vec<ChunkUpsertInput> = chunks.iter().map(chunk_input_to_upsert).collect();
        match do_vector_upsert_chunks(project_path.clone(), page_id.clone(), upserts).await {
            Ok(()) => report.upserted_pages.push(page_id.clone()),
            Err(e) => {
                report.failed_pages.push(page_id.clone());
                log::warn!(
                    "[vectorstore] startup reconcile re-provision failed for '{page_id}': {e}"
                );
            }
        }
    }

    let mut affected_pages: Vec<String> = workset.re_provision_pages.into_iter().collect();
    affected_pages.extend(workset.deletes.iter().cloned());
    affected_pages.sort_unstable();
    affected_pages.dedup();
    let (deleted_pages, failed_pages) =
        do_vector_delete_pages_batch(&project_path, &workset.deletes).await;
    report.deleted_pages.extend(deleted_pages);
    report.failed_pages.extend(failed_pages);

    let drifted_pages =
        measure_post_reconcile_drift(&project_path, workset.expected_ids, &affected_pages).await?;
    match consume_checked_pending_entries_async(&project_path, &checked_entries, &drifted_pages)
        .await
    {
        Ok(consumed) => report.pending_consumed = consumed,
        Err(e) => {
            log::warn!("[vectorstore] rewrite reconcile-pending failed (non-fatal): {e}");
        }
    }

    report.drifted = drifted_pages.len();
    Ok(report)
}

#[tauri::command]
pub async fn vector_run_startup_reconcile(
    project_path: String,
    expected: Vec<ExpectedChunkInput>,
) -> Result<ReconcileReport, String> {
    run_guarded_async(
        "vector_run_startup_reconcile",
        run_startup_reconcile(project_path, expected),
    )
    .await
}

/// Lightweight page-level reconciliation: compares `expected_page_ids` against
/// the distinct `page_id` set currently stored in `wiki_chunks_v2`, deletes stale
/// non-exempt pages, reports missing pages back to TypeScript without requiring
/// embeddings up front, and settles matching `reconcile-pending.jsonl` entries.
pub async fn run_page_reconcile(
    project_path: String,
    expected_page_ids: Vec<String>,
    prune_stale: Option<bool>,
) -> Result<PageReconcileReport, String> {
    if expected_page_ids.iter().all(|s| s.trim().is_empty()) {
        return Ok(PageReconcileReport {
            skipped: true,
            ..Default::default()
        });
    }

    let should_prune = prune_stale.unwrap_or(true);
    let access = if should_prune {
        crate::fs_scope::Access::Write
    } else {
        crate::fs_scope::Access::Read
    };
    super::vectorstore_ann::assert_vectorstore_scope(&project_path, access).await?;
    let checked_entries = if should_prune {
        snapshot_pending_entries_async(&project_path).await
    } else {
        HashSet::new()
    };
    let mut actual_pages = scan_distinct_page_ids(&project_path).await?;
    let plan = reconcile_page_ids(&expected_page_ids, &actual_pages);

    let mut report = PageReconcileReport {
        unchanged_pages: plan.unchanged_pages,
        missing_pages: plan.missing_pages.clone(),
        ..Default::default()
    };

    if should_prune {
        let (deleted_pages, failed_pages) =
            do_vector_delete_pages_batch(&project_path, &plan.to_delete_pages).await;
        report.deleted_pages.extend(deleted_pages);
        report.failed_pages.extend(failed_pages);

        // prune_stale = false 为只读盘点，不得消费或改写 reconcile-pending.jsonl。
        let mut still_pending: HashSet<String> = report.missing_pages.iter().cloned().collect();
        still_pending.extend(report.failed_pages.iter().cloned());
        match consume_checked_pending_entries_async(&project_path, &checked_entries, &still_pending)
            .await
        {
            Ok(consumed) => report.pending_consumed = consumed,
            Err(err) => log::warn!("[vectorstore] page_reconcile pending write failed: {err}"),
        }
    }

    if !should_prune {
        report.drifted = plan.missing_pages.len() + plan.to_delete_pages.len();
    } else if !report.deleted_pages.is_empty() || !report.failed_pages.is_empty() {
        let check_pages: Vec<String> = plan
            .to_delete_pages
            .iter()
            .cloned()
            .chain(
                expected_page_ids
                    .iter()
                    .map(|s| s.trim().to_string())
                    .filter(|s| !s.is_empty() && !actual_pages.contains(s.as_str())),
            )
            .collect::<HashSet<_>>()
            .into_iter()
            .collect();
        let remaining = scan_existing_page_ids_for_pages(&project_path, &check_pages).await?;
        for p in &check_pages {
            if remaining.contains(p) {
                actual_pages.insert(p.clone());
            } else {
                actual_pages.remove(p);
            }
        }
        let post_plan = reconcile_page_ids(&expected_page_ids, &actual_pages);
        report.drifted = post_plan.missing_pages.len() + post_plan.to_delete_pages.len();
    } else {
        report.drifted = report.missing_pages.len();
    }

    Ok(report)
}

#[tauri::command]
pub async fn vector_reconcile_pages(
    project_path: String,
    expected_page_ids: Vec<String>,
    prune_stale: Option<bool>,
) -> Result<PageReconcileReport, String> {
    run_guarded_async(
        "vector_reconcile_pages",
        run_page_reconcile(project_path, expected_page_ids, prune_stale),
    )
    .await
}

/// v2 per-chunk search result. Surfaces the matching chunk's text + heading path
/// so the chat UI can show "matched in this section" and aggregators on
/// the TS side can group by page_id.
#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct ChunkSearchResult {
    pub chunk_id: String,
    pub page_id: String,
    pub chunk_index: u32,
    pub chunk_text: String,
    pub heading_path: String,
    pub score: f32,
}

/// Input row for `vector_upsert_chunks`. TypeScript side owns the
/// chunk_index / chunk_text / heading_path; the Rust side is purely
/// storage. `chunk_id` is always derived as `${page_id}#${chunk_index}`
/// so we don't trust a client-supplied id.
#[derive(Debug, Deserialize)]
pub struct ChunkUpsertInput {
    pub chunk_index: u32,
    pub chunk_text: String,
    pub heading_path: String,
    pub embedding: Vec<f32>,
}

/// v1 (legacy) table name. One row per page.
const TABLE_V1: &str = "wiki_vectors";
/// v2 (current) table name. One row per CHUNK — a page is typically
/// represented by multiple rows sharing the same `page_id`.
pub(super) const TABLE_V2: &str = "wiki_chunks_v2";

// v2 chunk-level vector store
//
// Each row is one CHUNK of a wiki page. Multiple rows per page are the
// common case. The v2 schema:
//
//   chunk_id      Utf8       "${page_id}#${chunk_index}"   (debug-only; we
//                                                          never filter on
//                                                          this — all
//                                                          mutations scope
//                                                          by page_id)
//   page_id       Utf8       which page this chunk belongs to
//   chunk_index   UInt32     0-based position within the page
//   chunk_text    Utf8       raw chunk content (for UI re-ranking + showing
//                            "matched in this section")
//   heading_path  Utf8       breadcrumb ("## A > ### B") — empty string when
//                            the chunk lives above any heading
//   vector        FixedSizeList<Float32, dim>
//
// Upsert semantics: we DELETE every row with the target page_id and then
// ADD all the new chunks in one batch. Chunk indexes may shift when a
// page is re-ingested (content shrinks / grows / re-splits), so we never
// try to match-and-update by chunk_id — the clean-slate replace is both
// simpler and always correct.
//
// Search returns top-K CHUNKS. The TS layer aggregates to per-page scores
// (max + weighted tail) for the existing page-oriented retrieval API,
// plus exposes the chunk metadata for a future "matched in X section" UI.
// ──────────────────────────────────────────────────────────────────────────

fn validate_page_id_for_v2(page_id: &str) -> Result<(), String> {
    if page_id.is_empty() || page_id.len() > 256 {
        return Err("Invalid page_id: empty or too long".to_string());
    }
    if !page_id
        .chars()
        .all(|c| c.is_alphanumeric() || c == '-' || c == '_' || c == '.')
    {
        return Err(format!(
            "Invalid page_id: contains disallowed characters: {}",
            page_id
        ));
    }
    Ok(())
}

/// Upsert a batch of chunks for a single page. Existing chunks for this
/// page are deleted first so the on-disk state reflects the latest split.
/// An empty `chunks` argument is a no-op — it does NOT clear the page's
/// existing index (for that, call `vector_delete_page` explicitly), so
/// transient ingest failures don't nuke previously-good embeddings.
///
/// Mid-flight failure discipline (P1-IMP-10): if the delete succeeds but
/// the add fails, the page is left with no rows — a reconcile-pending entry
/// is queued to `.novel/vector-index/reconcile-pending.jsonl`
/// (digest-idempotent) so the startup reconcile re-provisions the page with
/// priority. Queueing is best-effort and never masks the original error.
pub async fn do_vector_upsert_chunks(
    project_path: String,
    page_id: String,
    chunks: Vec<ChunkUpsertInput>,
) -> Result<(), String> {
    super::vectorstore_ann::assert_vectorstore_scope(&project_path, crate::fs_scope::Access::Write)
        .await?;
    validate_page_id_for_v2(&page_id)?;

    if chunks.is_empty() {
        return Ok(());
    }

    let dim = chunks[0].embedding.len() as i32;
    if dim == 0 {
        return Err("Chunk #0 has empty embedding".to_string());
    }

    let (db, cached_table) =
        super::vectorstore_ann::get_cached_table_v2_with_db(&project_path).await?;

    if let Some(cached) = cached_table {
        let table = cached.table;
        let batch = match super::vectorstore_ann::build_batch_v2_for_spec(
            cached.vector_spec.as_ref(),
            &page_id,
            &chunks,
            dim,
        ) {
            Ok(b) => b,
            Err(e) => {
                append_reconcile_pending_async(
                    project_path.clone(),
                    page_id.clone(),
                    chunk_set_digest(&page_id, &chunks),
                )
                .await;
                return Err(e);
            }
        };

        // 语义变更：delete 失败必须中止 upsert 并向上传播错误，而不是静默继续。
        // 若在此处宽容失败，旧 chunk（按 page_id 归组）会残留进索引，后续检索
        // 会被过期内容污染。正确性优先于健壮性——调用方收到 Err 后可自行决定
        // 是否重试。风格与 do_vector_delete_page 中的 delete 错误传播一致。
        table
            .delete(&format!("page_id = '{}'", page_id))
            .await
            .map_err(|e| format!("Delete error for page '{}': {e}", page_id))?;

        if let Err(e) = table.add(vec![batch]).execute().await {
            // P1-IMP-10: delete succeeded but add failed → the page's rows
            // are gone with no replacement. Queue the page in
            // .novel/vector-index/reconcile-pending.jsonl (digest-idempotent)
            // so the next startup reconcile re-provisions it with priority.
            // Best-effort: queueing never masks the original add error.
            append_reconcile_pending_async(
                project_path.clone(),
                page_id.clone(),
                chunk_set_digest(&page_id, &chunks),
            )
            .await;
            return Err(format!("Add error: {e}"));
        }
    } else {
        let epoch_before = super::vectorstore_ann::db_conn_cache_epoch();
        let schema = super::vectorstore_ann::make_schema_v2_f16(dim);
        let batch = super::vectorstore_ann::make_batch_v2_f16(schema, &page_id, &chunks, dim)?;
        let created_table = db
            .create_table(TABLE_V2, vec![batch])
            .execute()
            .await
            .map_err(|e| format!("Create table error: {e}"))?;
        super::vectorstore_ann::put_cached_table_v2_f16(
            &project_path,
            created_table,
            dim,
            epoch_before,
        )
        .await;
    }

    // Compaction trigger (best-effort): a successful upsert changes chunk rows,
    // so bump the cumulative counter. Compaction must NOT block or fail the
    // upsert — maybe_trigger_after_write swallows all failures (see its doc).
    maybe_trigger_after_write(&project_path, chunks.len() as u64).await;

    Ok(())
}

#[tauri::command]
pub async fn vector_upsert_chunks(
    project_path: String,
    page_id: String,
    chunks: Vec<ChunkUpsertInput>,
) -> Result<(), String> {
    run_guarded_async(
        "vector_upsert_chunks",
        do_vector_upsert_chunks(project_path, page_id, chunks),
    )
    .await
}

/// Top-K chunk search. Returns every matching chunk's metadata + score
/// (1 / (1 + distance), matching v1's convention for drop-in replacement
/// at the TS layer). TS is responsible for grouping by page_id.
// ──────────────────────────────────────────────────────────────────────
// Search concurrency guard (lancedbStore coreIssue b: 高并发排队超时兜底).
// Embedded LanceDB opens a dataset per call; unbounded concurrent
// searches pile up native threads and can collapse the store. A static
// semaphore bounds in-flight searches; waiters queue up to
// SEARCH_QUEUE_TIMEOUT, then fail fast with a retryable frontend-facing
// error instead of wedging the command pipeline.
// ──────────────────────────────────────────────────────────────────────
/// Max concurrent vector searches (embedded-LanceDB friendly).
const SEARCH_MAX_CONCURRENT: usize = 4;
/// Max time a search waits for a guard slot before failing fast.
const SEARCH_QUEUE_TIMEOUT: Duration = Duration::from_secs(10);

static SEARCH_GUARD: LazyLock<Semaphore> = LazyLock::new(|| Semaphore::new(SEARCH_MAX_CONCURRENT));

/// Acquire one search-guard slot, bounding queue wait. Split out (rather
/// than inlined) so tests exercise the real production path hermetically
/// with a local saturated semaphore and a short timeout.
async fn acquire_search_permit(
    sem: &Semaphore,
    timeout: Duration,
) -> Result<SemaphorePermit<'_>, String> {
    tokio::time::timeout(timeout, sem.acquire())
        .await
        .map_err(|_| "Search queue timeout: too many concurrent searches, retry later".to_string())?
        .map_err(|_| "Search guard closed".to_string())
}

pub async fn do_vector_search_chunks(
    project_path: String,
    query_embedding: Vec<f32>,
    top_k: usize,
) -> Result<Vec<ChunkSearchResult>, String> {
    super::vectorstore_ann::assert_vectorstore_scope(&project_path, crate::fs_scope::Access::Read)
        .await?;
    // Guard first: fail fast before touching disk when saturated.
    let _permit = acquire_search_permit(&SEARCH_GUARD, SEARCH_QUEUE_TIMEOUT).await?;
    let Some(cached) = super::vectorstore_ann::get_cached_table_v2(&project_path).await? else {
        return Ok(vec![]);
    };

    let batches = super::vectorstore_ann::execute_cosine_vector_search_with_spec(
        &cached.table,
        cached.vector_spec.as_ref(),
        query_embedding,
        top_k,
    )
    .await?;

    let mut out: Vec<ChunkSearchResult> = Vec::new();
    for batch in &batches {
        let chunk_ids = batch
            .column_by_name("chunk_id")
            .and_then(|c| c.as_any().downcast_ref::<StringArray>())
            .ok_or("Missing chunk_id column")?;
        let page_ids = batch
            .column_by_name("page_id")
            .and_then(|c| c.as_any().downcast_ref::<StringArray>())
            .ok_or("Missing page_id column")?;
        let chunk_indexes = batch
            .column_by_name("chunk_index")
            .and_then(|c| c.as_any().downcast_ref::<UInt32Array>())
            .ok_or("Missing chunk_index column")?;
        let chunk_texts = batch
            .column_by_name("chunk_text")
            .and_then(|c| c.as_any().downcast_ref::<StringArray>())
            .ok_or("Missing chunk_text column")?;
        let heading_paths = batch
            .column_by_name("heading_path")
            .and_then(|c| c.as_any().downcast_ref::<StringArray>())
            .ok_or("Missing heading_path column")?;
        let distances = batch
            .column_by_name("_distance")
            .and_then(|c| c.as_any().downcast_ref::<Float32Array>())
            .ok_or("Missing _distance column")?;

        for i in 0..batch.num_rows() {
            if distances.is_null(i) {
                log::warn!(
                    "[vectorstore] skipping chunk '{}' with NULL _distance",
                    chunk_ids.value(i)
                );
                continue;
            }
            let distance = distances.value(i);
            let Some(score) = cosine_distance_to_score(distance) else {
                log::warn!(
                    "[vectorstore] skipping chunk '{}' with non-finite _distance ({})",
                    chunk_ids.value(i),
                    distance
                );
                continue;
            };
            out.push(ChunkSearchResult {
                chunk_id: chunk_ids.value(i).to_string(),
                page_id: page_ids.value(i).to_string(),
                chunk_index: chunk_indexes.value(i),
                chunk_text: chunk_texts.value(i).to_string(),
                heading_path: heading_paths.value(i).to_string(),
                score,
            });
        }
    }

    Ok(out)
}

fn cosine_distance_to_score(distance: f32) -> Option<f32> {
    if !distance.is_finite() {
        return None;
    }
    let score = 1.0 / (1.0 + distance.max(0.0));
    score.is_finite().then_some(score)
}

#[tauri::command]
pub async fn vector_search_chunks(
    project_path: String,
    query_embedding: Vec<f32>,
    top_k: usize,
) -> Result<Vec<ChunkSearchResult>, String> {
    run_guarded_async(
        "vector_search_chunks",
        do_vector_search_chunks(project_path, query_embedding, top_k),
    )
    .await
}

/// 使用单条 `page_id IN (...)` 谓词按批删除多页向量块，消除 reconcile 逐页循环删除与版本放大。
/// 调用方已通过 `assert_vectorstore_scope(Write)` 校验；单批失败时回落逐页删除以保持单页容错语义。
async fn do_vector_delete_pages_batch(
    project_path: &str,
    page_ids: &[String],
) -> (Vec<String>, Vec<String>) {
    if page_ids.is_empty() {
        return (Vec::new(), Vec::new());
    }
    let mut valid_pages: Vec<String> = Vec::with_capacity(page_ids.len());
    let mut deleted_pages: Vec<String> = Vec::new();
    let mut failed_pages: Vec<String> = Vec::new();
    for page_id in page_ids {
        if let Err(e) = validate_page_id_for_v2(page_id) {
            log::warn!("[vectorstore] batch delete skipped invalid page_id '{page_id}': {e}");
            failed_pages.push(page_id.clone());
        } else {
            valid_pages.push(page_id.clone());
        }
    }
    if valid_pages.is_empty() {
        return (deleted_pages, failed_pages);
    }

    let cached = match super::vectorstore_ann::get_cached_table_v2(project_path).await {
        Ok(Some(c)) => c,
        Ok(None) => {
            deleted_pages.extend(valid_pages);
            return (deleted_pages, failed_pages);
        }
        Err(e) => {
            log::warn!("[vectorstore] batch delete open table failed: {e}");
            failed_pages.extend(valid_pages);
            return (deleted_pages, failed_pages);
        }
    };

    let mut total_rows_removed: u64 = 0;
    for chunk in valid_pages.chunks(256) {
        let filter = sql_page_in_filter(chunk);
        let rows_removed = cached
            .table
            .count_rows(Some(filter.clone()))
            .await
            .unwrap_or(0);
        match cached.table.delete(&filter).await {
            Ok(_) => {
                deleted_pages.extend(chunk.iter().cloned());
                total_rows_removed = total_rows_removed.saturating_add(rows_removed as u64);
            }
            Err(batch_err) => {
                log::warn!(
                    "[vectorstore] batch page_id IN delete failed ({batch_err}); falling back to per-page delete"
                );
                for page_id in chunk {
                    match do_vector_delete_page(project_path.to_string(), page_id.clone()).await {
                        Ok(()) => deleted_pages.push(page_id.clone()),
                        Err(e) => {
                            log::warn!(
                                "[vectorstore] reconcile fallback delete failed for '{page_id}': {e}"
                            );
                            failed_pages.push(page_id.clone());
                        }
                    }
                }
            }
        }
    }
    if total_rows_removed > 0 {
        maybe_trigger_after_write(project_path, total_rows_removed).await;
    }
    (deleted_pages, failed_pages)
}

/// Delete every chunk belonging to a page. Used when a source document
/// is removed, or before a full re-embed of a page whose content shrank.
pub async fn do_vector_delete_page(project_path: String, page_id: String) -> Result<(), String> {
    super::vectorstore_ann::assert_vectorstore_scope(&project_path, crate::fs_scope::Access::Write)
        .await?;
    validate_page_id_for_v2(&page_id)?;

    let Some(cached) = super::vectorstore_ann::get_cached_table_v2(&project_path).await? else {
        return Ok(());
    };
    let table = cached.table;

    // Count only the chunk rows belonging to the target page (filtered count)
    // before deleting so compaction delta accurately reflects removed chunks.
    let filter = format!("page_id = '{page_id}'");
    let rows_removed = table.count_rows(Some(filter.clone())).await.unwrap_or(0);
    table
        .delete(&filter)
        .await
        .map_err(|e| format!("Delete error: {e}"))?;

    // Compaction trigger (best-effort): the page's chunk rows are gone, so
    // fire the cumulative counter. Failures are swallowed (see
    // maybe_trigger_after_write) and must not fail the delete.
    maybe_trigger_after_write(&project_path, rows_removed as u64).await;

    Ok(())
}

#[tauri::command]
pub async fn vector_delete_page(project_path: String, page_id: String) -> Result<(), String> {
    run_guarded_async(
        "vector_delete_page",
        do_vector_delete_page(project_path, page_id),
    )
    .await
}

/// Total chunk count in the v2 table (not pages — chunks). Useful for
/// "vector index has N chunks" status text.
pub async fn do_vector_count_chunks(project_path: String) -> Result<usize, String> {
    super::vectorstore_ann::assert_vectorstore_scope(&project_path, crate::fs_scope::Access::Read)
        .await?;
    let Some(cached) = super::vectorstore_ann::get_cached_table_v2(&project_path).await? else {
        return Ok(0);
    };

    let count = cached
        .table
        .count_rows(None)
        .await
        .map_err(|e| format!("Count error: {e}"))?;

    Ok(count)
}

#[tauri::command]
pub async fn vector_count_chunks(project_path: String) -> Result<usize, String> {
    run_guarded_async("vector_count_chunks", do_vector_count_chunks(project_path)).await
}

/// Report whether the legacy per-page v1 table exists with any rows —
/// the TS layer uses this to show a one-time "re-index to v2" prompt in
/// Settings → Embedding after upgrading. Returns 0 when v1 is absent or
/// empty; otherwise returns the row count.
pub async fn do_vector_legacy_row_count(project_path: String) -> Result<usize, String> {
    super::vectorstore_ann::assert_vectorstore_scope(&project_path, crate::fs_scope::Access::Read)
        .await?;
    let db = super::vectorstore_ann::get_or_connect_db(&project_path).await?;

    let tables = db
        .table_names()
        .execute()
        .await
        .map_err(|e| format!("List tables error: {e}"))?;

    if !tables.contains(&TABLE_V1.to_string()) {
        return Ok(0);
    }

    let table = db
        .open_table(TABLE_V1)
        .execute()
        .await
        .map_err(|e| format!("Open table error: {e}"))?;

    let count = table
        .count_rows(None)
        .await
        .map_err(|e| format!("Count error: {e}"))?;

    Ok(count)
}

#[tauri::command]
pub async fn vector_legacy_row_count(project_path: String) -> Result<usize, String> {
    run_guarded_async(
        "vector_legacy_row_count",
        do_vector_legacy_row_count(project_path),
    )
    .await
}

/// Drop the legacy v1 table entirely. Called from Settings → Embedding
/// after the user has re-indexed into v2 so the orphaned v1 table stops
/// taking disk space. No-op if v1 isn't present.
pub async fn do_vector_drop_legacy(project_path: String) -> Result<(), String> {
    super::vectorstore_ann::assert_vectorstore_scope(&project_path, crate::fs_scope::Access::Write)
        .await?;
    let db = super::vectorstore_ann::get_or_connect_db(&project_path).await?;

    let tables = db
        .table_names()
        .execute()
        .await
        .map_err(|e| format!("List tables error: {e}"))?;

    if !tables.contains(&TABLE_V1.to_string()) {
        return Ok(());
    }

    // LanceDB 0.27's drop_table takes (name, namespace) — we keep
    // the default namespace by passing an empty slice.
    db.drop_table(TABLE_V1, &[])
        .await
        .map_err(|e| format!("Drop table error: {e}"))?;
    super::vectorstore_ann::invalidate_db_conn(&project_path).await;

    Ok(())
}

#[tauri::command]
pub async fn vector_drop_legacy(project_path: String) -> Result<(), String> {
    run_guarded_async("vector_drop_legacy", do_vector_drop_legacy(project_path)).await
}

pub async fn do_vector_trigger_idle_compaction(
    project_path: String,
) -> Result<Option<ChunkCompactionReport>, String> {
    super::vectorstore_ann::assert_vectorstore_scope(&project_path, crate::fs_scope::Access::Write)
        .await?;
    adaptive_idle_compaction(&project_path).await
}

#[tauri::command]
pub async fn vector_trigger_idle_compaction(
    project_path: String,
) -> Result<Option<ChunkCompactionReport>, String> {
    run_guarded_async(
        "vector_trigger_idle_compaction",
        do_vector_trigger_idle_compaction(project_path),
    )
    .await
}

// ──────────────────────────────────────────────────────────────────────────
// Tests
//
// These exercise the pure data-shape and upsert/search/delete contracts
// of the v2 chunk store against a throwaway LanceDB instance per test.
// The goal is to catch schema drift and misbehaving batch construction
// early — they are NOT end-to-end tests of the embedding pipeline
// (that lives on the TS side).
// ──────────────────────────────────────────────────────────────────────────

#[cfg(test)]
mod tests_v2 {
    use super::*;
    use std::path::PathBuf;

    /// Unique temp project dir per test. `tokio::test` runs tests in
    /// parallel threads so wall-clock nanoseconds aren't sufficient — a
    /// process-wide atomic counter guarantees uniqueness even when two
    /// tests call this at the same tick. Not cleaned up on purpose:
    /// LanceDB's internal file handles can linger briefly after `drop`
    /// and aggressive removal introduces flaky failures on CI.
    fn tmp_project() -> PathBuf {
        use std::sync::atomic::{AtomicU64, Ordering};
        static COUNTER: AtomicU64 = AtomicU64::new(0);
        let ts = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let id = COUNTER.fetch_add(1, Ordering::SeqCst);
        let p = std::env::temp_dir().join(format!("llm-wiki-vtest-{}-{}", ts, id));
        std::fs::create_dir_all(&p).unwrap();
        p
    }

    /// Deterministic toy embedding of fixed dim. Different seeds produce
    /// different vectors so nearest-neighbour ordering is stable but
    /// non-trivial.
    fn fake_embedding(seed: u32, dim: usize) -> Vec<f32> {
        (0..dim)
            .map(|i| {
                let x = ((seed.wrapping_mul(2654435761)) ^ (i as u32)) as f32;
                (x / u32::MAX as f32).sin()
            })
            .collect()
    }

    fn make_chunks(page_id: &str, n: u32, dim: usize) -> Vec<ChunkUpsertInput> {
        (0..n)
            .map(|i| ChunkUpsertInput {
                chunk_index: i,
                chunk_text: format!("{} chunk {}", page_id, i),
                heading_path: format!("## Heading {}", i),
                embedding: fake_embedding(i, dim),
            })
            .collect()
    }

    #[tokio::test]
    async fn search_guard_timeout_trips_when_saturated() {
        // Hermetic: local 1-permit semaphore held by us; the production
        // helper must fail fast with a retryable message, never hang.
        let sem = Semaphore::new(1);
        let _held = sem.acquire().await.unwrap();
        let err = acquire_search_permit(&sem, Duration::from_millis(50))
            .await
            .expect_err("saturated guard must fail");
        assert!(err.contains("retry later"), "got: {err}");
    }

    #[tokio::test]
    async fn search_guard_permits_idle_path() {
        // Production static guard grants immediately when idle.
        let _permit = acquire_search_permit(&SEARCH_GUARD, Duration::from_secs(5))
            .await
            .expect("idle guard must grant");
    }

    #[tokio::test]
    async fn v2_upsert_then_count() {
        let p = tmp_project();
        let pp = p.to_string_lossy().to_string();

        let chunks = make_chunks("my-page", 3, 16);
        vector_upsert_chunks(pp.clone(), "my-page".into(), chunks)
            .await
            .unwrap();

        let count = vector_count_chunks(pp.clone()).await.unwrap();
        assert_eq!(count, 3);
    }

    #[tokio::test]
    async fn v2_upsert_replaces_existing_chunks_for_page() {
        // First insert 5 chunks, then re-upsert 2 — the final count
        // should be 2, not 7 (old rows deleted before insert).
        let p = tmp_project();
        let pp = p.to_string_lossy().to_string();

        vector_upsert_chunks(pp.clone(), "page-a".into(), make_chunks("page-a", 5, 16))
            .await
            .unwrap();
        assert_eq!(vector_count_chunks(pp.clone()).await.unwrap(), 5);

        vector_upsert_chunks(pp.clone(), "page-a".into(), make_chunks("page-a", 2, 16))
            .await
            .unwrap();
        assert_eq!(vector_count_chunks(pp.clone()).await.unwrap(), 2);
    }

    #[tokio::test]
    async fn v2_different_pages_coexist() {
        let p = tmp_project();
        let pp = p.to_string_lossy().to_string();

        vector_upsert_chunks(pp.clone(), "page-a".into(), make_chunks("page-a", 3, 16))
            .await
            .unwrap();
        vector_upsert_chunks(pp.clone(), "page-b".into(), make_chunks("page-b", 4, 16))
            .await
            .unwrap();

        assert_eq!(vector_count_chunks(pp.clone()).await.unwrap(), 7);
    }

    #[tokio::test]
    async fn v2_delete_page_removes_only_its_chunks() {
        let p = tmp_project();
        let pp = p.to_string_lossy().to_string();

        vector_upsert_chunks(pp.clone(), "page-a".into(), make_chunks("page-a", 3, 16))
            .await
            .unwrap();
        vector_upsert_chunks(pp.clone(), "page-b".into(), make_chunks("page-b", 2, 16))
            .await
            .unwrap();
        assert_eq!(vector_count_chunks(pp.clone()).await.unwrap(), 5);

        vector_delete_page(pp.clone(), "page-a".into())
            .await
            .unwrap();
        assert_eq!(vector_count_chunks(pp.clone()).await.unwrap(), 2);
    }

    #[tokio::test]
    async fn v2_search_returns_chunks_with_metadata() {
        let p = tmp_project();
        let pp = p.to_string_lossy().to_string();

        vector_upsert_chunks(pp.clone(), "page-a".into(), make_chunks("page-a", 3, 16))
            .await
            .unwrap();

        let query = fake_embedding(1, 16);
        let results = vector_search_chunks(pp.clone(), query, 10).await.unwrap();
        assert!(!results.is_empty());
        // Every result should carry page_id, chunk_id, chunk_text, heading_path.
        for r in &results {
            assert_eq!(r.page_id, "page-a");
            assert!(r.chunk_id.starts_with("page-a#"));
            assert!(r.chunk_text.contains("chunk"));
            assert!(r.heading_path.starts_with("## Heading"));
        }
    }

    #[tokio::test]
    async fn v2_empty_upsert_is_a_noop_not_an_error() {
        let p = tmp_project();
        let pp = p.to_string_lossy().to_string();

        // Upserting [] should succeed and NOT wipe existing rows — this
        // is the "transient ingest failure shouldn't nuke index" contract.
        vector_upsert_chunks(pp.clone(), "page-a".into(), make_chunks("page-a", 3, 16))
            .await
            .unwrap();
        vector_upsert_chunks(pp.clone(), "page-a".into(), vec![])
            .await
            .unwrap();

        assert_eq!(vector_count_chunks(pp.clone()).await.unwrap(), 3);
    }

    #[tokio::test]
    async fn v2_search_on_missing_table_returns_empty() {
        let p = tmp_project();
        let pp = p.to_string_lossy().to_string();

        let query = fake_embedding(1, 16);
        let results = vector_search_chunks(pp, query, 10).await.unwrap();
        assert!(results.is_empty());
    }

    #[tokio::test]
    async fn v2_count_on_missing_table_returns_zero() {
        let p = tmp_project();
        let pp = p.to_string_lossy().to_string();

        assert_eq!(vector_count_chunks(pp).await.unwrap(), 0);
    }

    #[tokio::test]
    async fn v2_delete_page_is_idempotent() {
        let p = tmp_project();
        let pp = p.to_string_lossy().to_string();

        // Delete on missing table: ok.
        vector_delete_page(pp.clone(), "never-existed".into())
            .await
            .unwrap();

        // Insert + delete + delete again: ok.
        vector_upsert_chunks(pp.clone(), "page-a".into(), make_chunks("page-a", 2, 16))
            .await
            .unwrap();
        vector_delete_page(pp.clone(), "page-a".into())
            .await
            .unwrap();
        vector_delete_page(pp.clone(), "page-a".into())
            .await
            .unwrap();

        assert_eq!(vector_count_chunks(pp).await.unwrap(), 0);
    }

    #[tokio::test]
    async fn v2_rejects_mismatched_embedding_dimensions() {
        let p = tmp_project();
        let pp = p.to_string_lossy().to_string();

        // First chunk sets dim=16; second chunk has dim=8 → should error.
        let bad = vec![
            ChunkUpsertInput {
                chunk_index: 0,
                chunk_text: "ok".into(),
                heading_path: "".into(),
                embedding: fake_embedding(0, 16),
            },
            ChunkUpsertInput {
                chunk_index: 1,
                chunk_text: "bad".into(),
                heading_path: "".into(),
                embedding: fake_embedding(1, 8),
            },
        ];
        let result = vector_upsert_chunks(pp, "page-a".into(), bad).await;
        assert!(result.is_err());
        assert!(result.unwrap_err().to_lowercase().contains("dim"));
    }

    #[tokio::test]
    async fn v2_rejects_invalid_page_id() {
        let p = tmp_project();
        let pp = p.to_string_lossy().to_string();

        // Quote would be a SQL-injection footgun for the delete filter.
        let result = vector_upsert_chunks(pp, "bad'; DROP".into(), make_chunks("x", 1, 16)).await;
        assert!(result.is_err());
    }

    #[tokio::test]
    async fn legacy_row_count_returns_zero_when_absent() {
        let p = tmp_project();
        let pp = p.to_string_lossy().to_string();

        // v1 table doesn't exist in a fresh temp project.
        assert_eq!(vector_legacy_row_count(pp).await.unwrap(), 0);
    }

    #[tokio::test]
    async fn drop_legacy_is_noop_when_v1_missing() {
        let p = tmp_project();
        let pp = p.to_string_lossy().to_string();

        // Should just return Ok(()), not error.
        vector_drop_legacy(pp).await.unwrap();
    }

    // ── reconcile_chunks (pure plan) ──

    #[test]
    fn reconcile_many_deletes_few_upserts() {
        // Expected only page-a chunk 0; actual has page-a 0..2 plus a stale
        // page-b 0..3. Plan: page-a has extra stale chunks 1,2 -> re-provision
        // its full expected set; page-b stale -> delete. Many deletes, few
        // adds.
        let expected = vec![ExpectedChunk {
            page_id: "page-a".into(),
            chunk_index: 0,
        }];
        let actual = vec![
            ActualChunk {
                page_id: "page-a".into(),
                chunk_index: 0,
            },
            ActualChunk {
                page_id: "page-a".into(),
                chunk_index: 1,
            },
            ActualChunk {
                page_id: "page-a".into(),
                chunk_index: 2,
            },
            ActualChunk {
                page_id: "page-b".into(),
                chunk_index: 0,
            },
            ActualChunk {
                page_id: "page-b".into(),
                chunk_index: 1,
            },
            ActualChunk {
                page_id: "page-b".into(),
                chunk_index: 2,
            },
            ActualChunk {
                page_id: "page-b".into(),
                chunk_index: 3,
            },
        ];
        let plan = reconcile_chunks(&expected, &actual);

        // page-b is entirely stale -> delete; page-a has extra chunks so it is
        // re-provisioned (no individually-missing chunks to add).
        assert_eq!(plan.to_delete_pages, vec!["page-b"]);
        assert_eq!(plan.to_reupsert_pages, vec!["page-a"]);
        assert!(plan.to_upsert.is_empty());
    }

    #[test]
    fn reconcile_exact_match_is_unchanged() {
        let expected = vec![
            ExpectedChunk {
                page_id: "p".into(),
                chunk_index: 0,
            },
            ExpectedChunk {
                page_id: "p".into(),
                chunk_index: 1,
            },
        ];
        let actual = vec![
            ActualChunk {
                page_id: "p".into(),
                chunk_index: 0,
            },
            ActualChunk {
                page_id: "p".into(),
                chunk_index: 1,
            },
        ];
        let plan = reconcile_chunks(&expected, &actual);
        assert!(plan.to_upsert.is_empty());
        assert!(plan.to_delete_pages.is_empty());
        assert_eq!(plan.unchanged_pages, vec!["p"]);
    }

    #[test]
    fn reconcile_all_actual_stale_is_deletable() {
        // Nothing expected; table has two pages -> both deleted, nothing upserted.
        let plan = reconcile_chunks(
            &[],
            &[
                ActualChunk {
                    page_id: "a".into(),
                    chunk_index: 0,
                },
                ActualChunk {
                    page_id: "b".into(),
                    chunk_index: 0,
                },
            ],
        );
        assert!(plan.to_upsert.is_empty());
        assert_eq!(plan.to_delete_pages, vec!["a", "b"]);
        assert!(plan.unchanged_pages.is_empty());
    }

    // ── compaction threshold logic ──

    #[tokio::test]
    async fn compaction_below_threshold_is_noop() {
        let p = tmp_project();
        let pp = p.to_string_lossy().to_string();

        // Below threshold -> Ok(None), no DB touched.
        let res = maybe_compact_chunks(&pp, CHUNK_COMPACTION_THRESHOLD - 1)
            .await
            .unwrap();
        assert!(res.is_none());
    }

    #[tokio::test]
    async fn compaction_reaches_threshold_then_compacts() {
        let p = tmp_project();
        let pp = p.to_string_lossy().to_string();

        // Give the table rows so optimize has data to compact.
        vector_upsert_chunks(pp.clone(), "page-a".into(), make_chunks("page-a", 3, 16))
            .await
            .unwrap();

        // At/above threshold -> compact runs (optimize/prune) and data survives.
        let res = maybe_compact_chunks(&pp, CHUNK_COMPACTION_THRESHOLD)
            .await
            .unwrap();
        assert!(res.is_some());
        assert_eq!(vector_count_chunks(pp.clone()).await.unwrap(), 3);
    }

    #[tokio::test]
    async fn write_path_triggered_compaction_keeps_data_intact() {
        let p = tmp_project();
        let pp = p.to_string_lossy().to_string();

        // Pre-seed data so compaction has rows to optimize/prune.
        vector_upsert_chunks(pp.clone(), "page-a".into(), make_chunks("page-a", 3, 16))
            .await
            .unwrap();
        assert_eq!(vector_count_chunks(pp.clone()).await.unwrap(), 3);

        // Arm the per-project cumulative counter to sit just below threshold,
        // then issue a real write that crosses it — proving the write path
        // (upsert) fires compaction without breaking existing data. We drive
        // the internal counter directly because the production threshold is
        // intentionally high (CHUNK_COMPACTION_THRESHOLD) for throttling and this
        // test shouldn't need that many synthetic writes. Reading the counter back as 0 asserts
        // compaction dispatched and reset it. Keying by this project's temp
        // path keeps the test deterministic even though tests run in parallel.
        let key = chunk_compaction_key(&pp);
        lock_chunk_write_mutations().insert(key.clone(), CHUNK_COMPACTION_THRESHOLD - 2);

        let result =
            vector_upsert_chunks(pp.clone(), "page-a".into(), make_chunks("page-a", 2, 16)).await;
        assert!(
            result.is_ok(),
            "write must not fail even if compaction runs"
        );

        // Compaction dispatched ⇒ the project's counter reset to 0.
        let remaining = lock_chunk_write_mutations().get(&key).copied().unwrap_or(0);
        assert_eq!(
            remaining, 0,
            "crossing the threshold resets the project's cumulative counter"
        );

        // Data integrity survives compaction: count + search still work and
        // return exactly the 2 re-upserted chunks (page-a was fully replaced).
        assert_eq!(vector_count_chunks(pp.clone()).await.unwrap(), 2);
        let results = vector_search_chunks(pp.clone(), fake_embedding(1, 16), 10)
            .await
            .unwrap();
        assert!(
            !results.is_empty(),
            "post-compaction search should return rows"
        );
        for r in &results {
            assert_eq!(r.page_id, "page-a");
            assert!(r.chunk_id.starts_with("page-a#"));
        }
    }

    #[tokio::test]
    async fn idle_compaction_below_dirty_threshold_is_noop() {
        let p = tmp_project();
        let pp = p.to_string_lossy().to_string();
        let key = chunk_compaction_key(&pp);

        // Dirty count below threshold -> Ok(None)
        lock_chunk_write_mutations().insert(key.clone(), IDLE_COMPACTION_DIRTY_THRESHOLD - 1);
        lock_chunk_last_mutation_ts().insert(key, 0); // Window elapsed long ago

        let res = adaptive_idle_compaction(&pp).await.unwrap();
        assert!(res.is_none());
    }

    #[tokio::test]
    async fn idle_compaction_triggers_when_dirty_and_idle_window_elapsed() {
        let p = tmp_project();
        let pp = p.to_string_lossy().to_string();
        let key = chunk_compaction_key(&pp);

        vector_upsert_chunks(pp.clone(), "page-b".into(), make_chunks("page-b", 4, 16))
            .await
            .unwrap();

        // Set dirty count at/above threshold, and last mutation timestamp in the past
        lock_chunk_write_mutations().insert(key.clone(), IDLE_COMPACTION_DIRTY_THRESHOLD);
        lock_chunk_last_mutation_ts().insert(
            key.clone(),
            now_epoch_ms().saturating_sub(IDLE_COMPACTION_WINDOW_MS + 100),
        );

        let res = adaptive_idle_compaction(&pp).await.unwrap();
        assert!(res.is_some());

        // Dirty count reset to 0 after compaction
        let remaining = lock_chunk_write_mutations().get(&key).copied().unwrap_or(0);
        assert_eq!(remaining, 0);
    }

    #[tokio::test]
    async fn compaction_entrypoints_coordinate_via_flag_and_unify_project_keys() {
        let p = tmp_project();
        let pp = p.to_string_lossy().to_string();
        let key = chunk_compaction_key(&pp);
        #[cfg(windows)]
        let variant = format!("{}/", pp.replace('\\', "/").to_uppercase());
        #[cfg(not(windows))]
        let variant = format!("{pp}/");
        assert_eq!(chunk_compaction_key(&variant), key);

        vector_upsert_chunks(pp.clone(), "page-c".into(), make_chunks("page-c", 3, 16))
            .await
            .unwrap();

        // 使用路径变体写入脏计数，确认与规范路径命中同一计数器及时间戳键。
        lock_chunk_write_mutations().insert(key.clone(), 0);
        maybe_trigger_after_write(&variant, IDLE_COMPACTION_DIRTY_THRESHOLD).await;
        assert_eq!(
            lock_chunk_write_mutations().get(&key).copied(),
            Some(IDLE_COMPACTION_DIRTY_THRESHOLD)
        );
        lock_chunk_last_mutation_ts().insert(
            key.clone(),
            now_epoch_ms().saturating_sub(IDLE_COMPACTION_WINDOW_MS + 100),
        );

        // 模拟同项目已有压实在途：所有入口必须通过同一原子标志防重入并优雅跳过。
        let flag = try_acquire_chunk_compaction_flag(&variant).expect("acquire in-flight flag");
        let guard = ChunkCompactionFlagGuard(flag);

        let forced = compact_chunks(&pp).await.unwrap();
        assert_eq!(forced.fragments_removed, 0);
        assert_eq!(forced.old_versions_removed, 0);
        assert!(maybe_compact_chunks(&pp, CHUNK_COMPACTION_THRESHOLD)
            .await
            .unwrap()
            .is_none());
        assert!(adaptive_idle_compaction(&pp).await.unwrap().is_none());
        // 被并发跳过时不得清空待压实脏计数。
        assert_eq!(
            lock_chunk_write_mutations().get(&key).copied(),
            Some(IDLE_COMPACTION_DIRTY_THRESHOLD)
        );

        // 释放标志后，空闲压实应正常执行并重置脏计数。
        drop(guard);
        let ran = adaptive_idle_compaction(&pp).await.unwrap();
        assert!(ran.is_some());
        assert_eq!(lock_chunk_write_mutations().get(&key).copied(), Some(0));
    }

    #[tokio::test]
    async fn compaction_mutexes_recover_from_poison() {
        let p = tmp_project();
        let pp = p.to_string_lossy().to_string();
        let key = chunk_compaction_key(&pp);

        let _ = std::thread::spawn(|| {
            let _counters = CHUNK_WRITE_MUTATIONS
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            let _ts = CHUNK_LAST_MUTATION_TS
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            panic!("intentional poison for vectorstore compaction mutexes");
        })
        .join();

        assert!(CHUNK_WRITE_MUTATIONS.is_poisoned());
        assert!(CHUNK_LAST_MUTATION_TS.is_poisoned());

        // 生产写路径与空闲压缩路径在锁被毒化后均须优雅恢复而非 panic。
        maybe_trigger_after_write(&pp, 3).await;
        assert_eq!(lock_chunk_write_mutations().get(&key).copied(), Some(3));
        let idle = adaptive_idle_compaction(&pp).await.unwrap();
        assert!(idle.is_none());

        CHUNK_WRITE_MUTATIONS.clear_poison();
        CHUNK_LAST_MUTATION_TS.clear_poison();
    }

    // ── P1-IMP-10: startup reconcile executor (scan + run) ──

    fn expected_inputs(page_id: &str, n: u32, dim: usize) -> Vec<ExpectedChunkInput> {
        make_chunks(page_id, n, dim)
            .into_iter()
            .map(|c| ExpectedChunkInput {
                page_id: page_id.to_string(),
                chunk_index: c.chunk_index,
                chunk_text: c.chunk_text,
                heading_path: c.heading_path,
                embedding: c.embedding,
            })
            .collect()
    }

    #[tokio::test]
    async fn reconcile_idempotent_second_run_is_empty() {
        let p = tmp_project();
        let pp = p.to_string_lossy().to_string();

        let expected = [
            expected_inputs("page-a", 3, 16),
            expected_inputs("page-b", 2, 16),
        ]
        .concat();

        let first = run_startup_reconcile(pp.clone(), expected.clone())
            .await
            .unwrap();
        assert_eq!(first.upserted_pages.len(), 2);
        assert!(first.deleted_pages.is_empty());
        assert_eq!(
            first.drifted, 0,
            "one pass must fully reconcile seeded pages"
        );

        // 幂等：第二次跑同一清单 → 计划全空（无 upsert / 无 delete / 无 drift）。
        let second = run_startup_reconcile(pp.clone(), expected).await.unwrap();
        assert!(
            second.upserted_pages.is_empty(),
            "second run must not re-upsert"
        );
        assert!(
            second.deleted_pages.is_empty(),
            "second run must not delete"
        );
        assert!(second.failed_pages.is_empty());
        assert_eq!(second.drifted, 0, "second run must observe zero drift");

        assert_eq!(vector_count_chunks(pp).await.unwrap(), 5);
    }

    #[tokio::test]
    async fn reconcile_repairs_injected_hole_in_one_pass() {
        let p = tmp_project();
        let pp = p.to_string_lossy().to_string();
        let expected = expected_inputs("page-a", 3, 16);

        // Seed the full page, then inject a hole: delete chunk_index=1 directly.
        vector_upsert_chunks(pp.clone(), "page-a".into(), make_chunks("page-a", 3, 16))
            .await
            .unwrap();
        let db = super::super::vectorstore_ann::get_or_connect_db(&pp)
            .await
            .unwrap();
        let table = db.open_table(TABLE_V2).execute().await.unwrap();
        table
            .delete("page_id = 'page-a' AND chunk_index = 1")
            .await
            .unwrap();
        assert_eq!(vector_count_chunks(pp.clone()).await.unwrap(), 2);

        // 空洞注入 → 一次对账 drifted==0（缺的 chunk 被整页原子补回）。
        let report = run_startup_reconcile(pp.clone(), expected.clone())
            .await
            .unwrap();
        assert_eq!(report.upserted_pages, vec!["page-a".to_string()]);
        assert!(report.failed_pages.is_empty());
        assert_eq!(
            report.drifted, 0,
            "one reconcile must close the injected hole"
        );
        assert_eq!(vector_count_chunks(pp.clone()).await.unwrap(), 3);

        // And the state is stable afterwards.
        let again = run_startup_reconcile(pp, expected).await.unwrap();
        assert!(again.upserted_pages.is_empty());
        assert_eq!(again.drifted, 0);
    }

    #[tokio::test]
    async fn reconcile_deletes_stale_pages() {
        let p = tmp_project();
        let pp = p.to_string_lossy().to_string();

        vector_upsert_chunks(pp.clone(), "page-a".into(), make_chunks("page-a", 3, 16))
            .await
            .unwrap();
        vector_upsert_chunks(pp.clone(), "page-b".into(), make_chunks("page-b", 2, 16))
            .await
            .unwrap();

        // The expected inventory only knows page-a → page-b is stale and must go.
        let report = run_startup_reconcile(pp.clone(), expected_inputs("page-a", 3, 16))
            .await
            .unwrap();
        assert_eq!(report.deleted_pages, vec!["page-b".to_string()]);
        assert!(report.upserted_pages.is_empty());
        assert_eq!(report.drifted, 0);
        assert_eq!(vector_count_chunks(pp).await.unwrap(), 3);
    }

    #[tokio::test]
    async fn reconcile_empty_expected_is_safe_noop() {
        let p = tmp_project();
        let pp = p.to_string_lossy().to_string();

        vector_upsert_chunks(pp.clone(), "page-a".into(), make_chunks("page-a", 3, 16))
            .await
            .unwrap();

        // 空清单契约：绝不动库（setup 后台 pass 依赖此安全不变量）。
        let report = run_startup_reconcile(pp.clone(), vec![]).await.unwrap();
        assert!(report.skipped);
        assert!(report.deleted_pages.is_empty());
        assert!(report.upserted_pages.is_empty());
        assert_eq!(vector_count_chunks(pp).await.unwrap(), 3);
    }

    #[tokio::test]
    async fn reconcile_midflight_failure_writes_pending() {
        let p = tmp_project();
        let pp = p.to_string_lossy().to_string();

        // Seed a dim=16 page; then attempt a dim=8 upsert: the delete succeeds
        // but the add fails (vector-dim schema mismatch) — the exact
        // delete-成功-add-失败 scenario.
        vector_upsert_chunks(pp.clone(), "page-a".into(), make_chunks("page-a", 3, 16))
            .await
            .unwrap();
        let result =
            vector_upsert_chunks(pp.clone(), "page-a".into(), make_chunks("page-a", 2, 8)).await;
        assert!(result.is_err(), "add must fail after the delete succeeded");

        let pending = read_reconcile_pending(&pp);
        assert_eq!(pending.len(), 1);
        assert_eq!(pending[0].page_id, "page-a");
        assert!(!pending[0].digest.is_empty());
    }

    #[tokio::test]
    async fn reconcile_pending_is_digest_idempotent() {
        let p = tmp_project();
        let pp = p.to_string_lossy().to_string();

        vector_upsert_chunks(pp.clone(), "page-a".into(), make_chunks("page-a", 3, 16))
            .await
            .unwrap();
        // Two identical failing attempts → exactly ONE pending entry.
        assert!(
            vector_upsert_chunks(pp.clone(), "page-a".into(), make_chunks("page-a", 2, 8))
                .await
                .is_err()
        );
        assert!(
            vector_upsert_chunks(pp.clone(), "page-a".into(), make_chunks("page-a", 2, 8))
                .await
                .is_err()
        );

        let pending = read_reconcile_pending(&pp);
        assert_eq!(
            pending.len(),
            1,
            "same (page_id, digest) must not be enqueued twice"
        );
    }

    #[tokio::test]
    async fn reconcile_consumes_pending_after_reprovision() {
        let p = tmp_project();
        let pp = p.to_string_lossy().to_string();

        // Mid-flight failure queues page-a; then a full reconcile with a
        // compatible expected inventory re-provisions it and drains the entry.
        vector_upsert_chunks(pp.clone(), "page-a".into(), make_chunks("page-a", 3, 16))
            .await
            .unwrap();
        assert!(
            vector_upsert_chunks(pp.clone(), "page-a".into(), make_chunks("page-a", 1, 8))
                .await
                .is_err()
        );
        assert_eq!(read_reconcile_pending(&pp).len(), 1);

        let report = run_startup_reconcile(pp.clone(), expected_inputs("page-a", 1, 16))
            .await
            .unwrap();
        assert!(report.failed_pages.is_empty());
        assert_eq!(
            report.pending_consumed, 1,
            "startup reconcile consumes pending entries with priority"
        );
        assert!(
            read_reconcile_pending(&pp).is_empty(),
            "pending queue must be drained"
        );
        assert_eq!(vector_count_chunks(pp).await.unwrap(), 1);
    }

    #[tokio::test]
    async fn reconcile_keeps_pending_for_failed_reprovision() {
        let p = tmp_project();
        let pp = p.to_string_lossy().to_string();

        vector_upsert_chunks(pp.clone(), "page-a".into(), make_chunks("page-a", 3, 16))
            .await
            .unwrap();
        assert!(
            vector_upsert_chunks(pp.clone(), "page-a".into(), make_chunks("page-a", 1, 8))
                .await
                .is_err()
        );

        // Reconcile with an INCOMPATIBLE inventory (dim 8 vs table dim 16) →
        // re-provision fails → the pending entry must survive for the next run.
        let report = run_startup_reconcile(pp.clone(), expected_inputs("page-a", 1, 8))
            .await
            .unwrap();
        assert_eq!(report.failed_pages, vec!["page-a".to_string()]);
        assert!(report.drifted >= 1);
        assert_eq!(
            read_reconcile_pending(&pp).len(),
            1,
            "failed re-provision keeps the pending entry"
        );
    }

    // ── R-5: 向量对账豁免社区摘要命名空间 ──

    #[test]
    fn reconcile_exempts_community_summary_prefixes_and_deletes_stale_others() {
        use super::super::vectorstore_reconcile::{
            is_reconcile_exempt_page, RECONCILE_EXEMPT_PAGE_PREFIXES,
        };

        assert_eq!(
            RECONCILE_EXEMPT_PAGE_PREFIXES,
            ["community-summary-", "community:"]
        );
        assert!(is_reconcile_exempt_page("community-summary-0.1"));
        assert!(is_reconcile_exempt_page("community-summary-1.9"));
        assert!(is_reconcile_exempt_page("community:4"));
        assert!(!is_reconcile_exempt_page("stale-page"));
        assert!(!is_reconcile_exempt_page("community-other"));

        let expected = vec![ExpectedChunk {
            page_id: "page-a".into(),
            chunk_index: 0,
        }];
        let actual = vec![
            ActualChunk {
                page_id: "page-a".into(),
                chunk_index: 0,
            },
            ActualChunk {
                page_id: "community-summary-0.1".into(),
                chunk_index: 0,
            },
            ActualChunk {
                page_id: "community-summary-1.9".into(),
                chunk_index: 0,
            },
            ActualChunk {
                page_id: "community:4".into(),
                chunk_index: 0,
            },
            ActualChunk {
                page_id: "stale-page".into(),
                chunk_index: 0,
            },
            ActualChunk {
                page_id: "community-other".into(),
                chunk_index: 0,
            },
        ];

        let plan = reconcile_chunks(&expected, &actual);
        assert_eq!(
            plan.to_delete_pages,
            vec!["community-other".to_string(), "stale-page".to_string()]
        );
        assert!(plan.to_reupsert_pages.is_empty());
        assert!(plan.to_upsert.is_empty());
        assert_eq!(
            plan.unchanged_pages,
            vec![
                "community-summary-0.1".to_string(),
                "community-summary-1.9".to_string(),
                "community:4".to_string(),
                "page-a".to_string(),
            ]
        );
    }

    #[test]
    fn reconcile_still_reupserts_exempt_page_when_explicitly_expected_and_changed() {
        let expected = vec![
            ExpectedChunk {
                page_id: "community-summary-0.1".into(),
                chunk_index: 0,
            },
            ExpectedChunk {
                page_id: "community-summary-0.1".into(),
                chunk_index: 1,
            },
        ];
        let actual = vec![ActualChunk {
            page_id: "community-summary-0.1".into(),
            chunk_index: 0,
        }];

        let plan = reconcile_chunks(&expected, &actual);
        assert!(plan.to_delete_pages.is_empty());
        assert!(plan.unchanged_pages.is_empty());
        assert_eq!(
            plan.to_reupsert_pages,
            vec!["community-summary-0.1".to_string()]
        );
        assert_eq!(
            plan.to_upsert,
            vec![ExpectedChunk {
                page_id: "community-summary-0.1".into(),
                chunk_index: 1,
            }]
        );
    }

    #[tokio::test]
    async fn startup_reconcile_preserves_community_summaries_and_deletes_stale_page() {
        let p = tmp_project();
        let pp = p.to_string_lossy().to_string();

        // 写入常规页 page-a、过期页 page-b 与新前缀社区摘要 community-summary-0.1。
        vector_upsert_chunks(pp.clone(), "page-a".into(), make_chunks("page-a", 3, 16))
            .await
            .unwrap();
        vector_upsert_chunks(pp.clone(), "page-b".into(), make_chunks("page-b", 2, 16))
            .await
            .unwrap();
        vector_upsert_chunks(
            pp.clone(),
            "community-summary-0.1".into(),
            make_chunks("community-summary-0.1", 1, 16),
        )
        .await
        .unwrap();

        // 直接向真实 LanceDB 表注入旧前缀 community:2（历史存量行）。
        let db = super::super::vectorstore_ann::get_or_connect_db(&pp)
            .await
            .unwrap();
        let table = db.open_table(TABLE_V2).execute().await.unwrap();
        let legacy_batch = super::super::vectorstore_ann::make_batch_v2_f16(
            super::super::vectorstore_ann::make_schema_v2_f16(16),
            "community:2",
            &make_chunks("community:2", 1, 16),
            16,
        )
        .unwrap();
        table.add(vec![legacy_batch]).execute().await.unwrap();

        assert_eq!(vector_count_chunks(pp.clone()).await.unwrap(), 7);

        // expected 仅含常规页 page-a：对账必须删掉 page-b，同时保留两条社区摘要且 drifted == 0。
        let report = run_startup_reconcile(pp.clone(), expected_inputs("page-a", 3, 16))
            .await
            .unwrap();
        assert_eq!(report.deleted_pages, vec!["page-b".to_string()]);
        assert!(report.upserted_pages.is_empty());
        assert!(report.failed_pages.is_empty());
        assert_eq!(report.drifted, 0);
        assert!(report
            .unchanged_pages
            .iter()
            .any(|id| id == "community-summary-0.1"));
        assert!(report.unchanged_pages.iter().any(|id| id == "community:2"));
        assert!(report.unchanged_pages.iter().any(|id| id == "page-a"));

        let remaining_pages: HashSet<String> = scan_actual_chunks(&pp)
            .await
            .unwrap()
            .into_iter()
            .map(|c| c.page_id)
            .collect();
        assert!(remaining_pages.contains("page-a"));
        assert!(remaining_pages.contains("community-summary-0.1"));
        assert!(remaining_pages.contains("community:2"));
        assert!(!remaining_pages.contains("page-b"));
        assert_eq!(vector_count_chunks(pp).await.unwrap(), 5);
    }

    #[tokio::test]
    async fn page_reconcile_deletes_stale_reports_missing_and_preserves_community() {
        let p = tmp_project();
        let pp = p.to_string_lossy().to_string();

        vector_upsert_chunks(pp.clone(), "page-a".into(), make_chunks("page-a", 2, 16))
            .await
            .unwrap();
        vector_upsert_chunks(
            pp.clone(),
            "page-stale".into(),
            make_chunks("page-stale", 2, 16),
        )
        .await
        .unwrap();
        vector_upsert_chunks(
            pp.clone(),
            "community-summary-0.1".into(),
            make_chunks("community-summary-0.1", 1, 16),
        )
        .await
        .unwrap();

        // 空清单保护：skipped = true，零删除。
        let skipped_report = run_page_reconcile(pp.clone(), vec![], None).await.unwrap();
        assert!(skipped_report.skipped);
        assert!(skipped_report.deleted_pages.is_empty());

        // prune_stale = Some(false)：仅盘点漂移，不删除 page-stale。
        let dry_report = run_page_reconcile(
            pp.clone(),
            vec!["page-a".to_string(), "page-missing".to_string()],
            Some(false),
        )
        .await
        .unwrap();
        assert!(!dry_report.skipped);
        assert!(dry_report.deleted_pages.is_empty());
        assert_eq!(dry_report.missing_pages, vec!["page-missing".to_string()]);
        assert_eq!(dry_report.drifted, 2);

        // prune_stale = None (默认 true)：删除 page-stale，保留 community-summary-0.1。
        let report = run_page_reconcile(
            pp.clone(),
            vec!["page-a".to_string(), "page-missing".to_string()],
            None,
        )
        .await
        .unwrap();

        assert_eq!(report.deleted_pages, vec!["page-stale".to_string()]);
        assert_eq!(report.missing_pages, vec!["page-missing".to_string()]);
        assert!(report.failed_pages.is_empty());
        assert_eq!(report.drifted, 1);
        assert!(!report.skipped);
        assert!(report.unchanged_pages.contains(&"page-a".to_string()));
        assert!(report
            .unchanged_pages
            .contains(&"community-summary-0.1".to_string()));

        let remaining_pages: HashSet<String> = scan_actual_chunks(&pp)
            .await
            .unwrap()
            .into_iter()
            .map(|c| c.page_id)
            .collect();
        assert!(remaining_pages.contains("page-a"));
        assert!(remaining_pages.contains("community-summary-0.1"));
        assert!(!remaining_pages.contains("page-stale"));
    }

    #[tokio::test]
    async fn page_reconcile_whitespace_skips_and_dry_run_preserves_pending() {
        let p = tmp_project();
        let pp = p.to_string_lossy().to_string();

        vector_upsert_chunks(pp.clone(), "page-a".into(), make_chunks("page-a", 2, 16))
            .await
            .unwrap();

        // 仅空白串页 ID 必须走空清单保护（skipped = true，零删除）。
        let ws_report = run_page_reconcile(
            pp.clone(),
            vec!["".to_string(), "   \t\n ".to_string()],
            Some(true),
        )
        .await
        .unwrap();
        assert!(ws_report.skipped);
        assert!(ws_report.deleted_pages.is_empty());

        // 预置两条 pending 记录：page-a（实际存在）与 page-missing（仍缺失）。
        let initial_pending = vec![
            ReconcilePendingEntry {
                page_id: "page-a".into(),
                digest: "d-a".into(),
                ts: "2026-01-01T00:00:00Z".into(),
            },
            ReconcilePendingEntry {
                page_id: "page-missing".into(),
                digest: "d-missing".into(),
                ts: "2026-01-01T00:00:00Z".into(),
            },
        ];
        write_reconcile_pending(&pp, &initial_pending).unwrap();

        // prune_stale = Some(false) 只读盘点：绝不消费或改写 reconcile-pending.jsonl。
        let dry_report = run_page_reconcile(
            pp.clone(),
            vec!["page-a".to_string(), "page-missing".to_string()],
            Some(false),
        )
        .await
        .unwrap();
        assert_eq!(dry_report.pending_consumed, 0);
        assert_eq!(read_reconcile_pending(&pp).len(), 2);

        // prune_stale = Some(true)：仅消费已齐备的 page-a，保留仍缺失的 page-missing。
        let prune_report = run_page_reconcile(
            pp.clone(),
            vec!["page-a".to_string(), "page-missing".to_string()],
            Some(true),
        )
        .await
        .unwrap();
        assert_eq!(prune_report.pending_consumed, 1);
        let remaining_pending = read_reconcile_pending(&pp);
        assert_eq!(remaining_pending.len(), 1);
        assert_eq!(remaining_pending[0].page_id, "page-missing");
    }

    #[test]
    fn reconcile_preserves_concurrently_appended_new_page_and_new_digest_entries() {
        let p = tmp_project();
        let pp = p.to_string_lossy().to_string();

        write_reconcile_pending(
            &pp,
            &[
                ReconcilePendingEntry {
                    page_id: "page-a".into(),
                    digest: "digest-old".into(),
                    ts: "2026-01-01T00:00:00Z".into(),
                },
                ReconcilePendingEntry {
                    page_id: "page-still-bad".into(),
                    digest: "digest-bad".into(),
                    ts: "2026-01-01T00:00:00Z".into(),
                },
            ],
        )
        .unwrap();

        // 异步 reconcile 开始前快照
        let checked = snapshot_pending_entries(&pp);

        // 模拟异步 upsert/delete 期间并发追加：同页新 digest 与新页面
        append_reconcile_pending(&pp, "page-a", "digest-new");
        append_reconcile_pending(&pp, "page-concurrent", "digest-c");

        let mut still_pending = HashSet::new();
        still_pending.insert("page-still-bad".to_string());
        let consumed = consume_checked_pending_entries(&pp, &checked, &still_pending).unwrap();
        assert_eq!(consumed, 1);

        let remaining = read_reconcile_pending(&pp);
        let pairs: HashSet<(String, String)> = remaining
            .into_iter()
            .map(|e| (e.page_id, e.digest))
            .collect();
        assert!(!pairs.contains(&("page-a".into(), "digest-old".into())));
        assert!(pairs.contains(&("page-a".into(), "digest-new".into())));
        assert!(pairs.contains(&("page-concurrent".into(), "digest-c".into())));
        assert!(pairs.contains(&("page-still-bad".into(), "digest-bad".into())));
    }

    #[tokio::test]
    async fn concurrent_reconcile_and_pending_appends_never_drop_concurrent_entries() {
        let p = tmp_project();
        let pp = p.to_string_lossy().to_string();

        vector_upsert_chunks(pp.clone(), "page-a".into(), make_chunks("page-a", 2, 16))
            .await
            .unwrap();
        append_reconcile_pending(&pp, "page-a", "digest-initial");

        let (snapshot_tx, snapshot_rx) = std::sync::mpsc::sync_channel::<()>(1);
        let (first_batch_tx, first_batch_rx) = std::sync::mpsc::sync_channel::<()>(1);

        let pp_writer = pp.clone();
        let writer_handle = tokio::task::spawn_blocking(move || {
            // 严格等待对账完成 pending 快照后再开始并发写入，避免测试启动调度抖动导致在快照前入队。
            snapshot_rx.recv().unwrap();
            for i in 0..12 {
                append_reconcile_pending(&pp_writer, &format!("concurrent-{i}"), &format!("d-{i}"));
            }
            // 先让前半批并发条目落盘再放行对账，随后与异步扫描/消费阶段并发写入后半批。
            let _ = first_batch_tx.send(());
            for i in 12..24 {
                append_reconcile_pending(&pp_writer, &format!("concurrent-{i}"), &format!("d-{i}"));
            }
        });

        let report = run_startup_reconcile_with_post_snapshot_hook(
            pp.clone(),
            expected_inputs("page-a", 2, 16),
            move || {
                let _ = snapshot_tx.send(());
                first_batch_rx.recv().unwrap();
            },
        )
        .await
        .unwrap();
        writer_handle.await.unwrap();

        assert_eq!(report.pending_consumed, 1);
        let remaining = read_reconcile_pending(&pp);
        let remaining_pages: HashSet<String> = remaining.into_iter().map(|e| e.page_id).collect();
        assert!(!remaining_pages.contains("page-a"));
        for i in 0..24 {
            assert!(
                remaining_pages.contains(&format!("concurrent-{i}")),
                "concurrent entry concurrent-{i} must survive reconcile drain"
            );
        }
    }

    #[tokio::test]
    async fn vectorstore_commands_reject_out_of_scope_paths_fail_closed() {
        #[cfg(windows)]
        let outside = r"C:\Windows\System32\niko-vectorstore-scope-deny".to_string();
        #[cfg(not(windows))]
        let outside = "/etc/niko-vectorstore-scope-deny".to_string();

        // 空清单调用保持 no-op 契约。
        let prime = run_startup_reconcile(String::new(), Vec::new())
            .await
            .expect("empty startup reconcile prime must stay an unaffected no-op");
        assert!(prime.skipped);
        let page_prime = run_page_reconcile(String::new(), Vec::new(), None)
            .await
            .expect("empty page reconcile must stay a safe no-op");
        assert!(page_prime.skipped);

        for err in [
            do_vector_upsert_chunks(
                outside.clone(),
                "page-a".into(),
                make_chunks("page-a", 1, 16),
            )
            .await
            .expect_err("upsert non-empty must reject out-of-scope"),
            do_vector_upsert_chunks(outside.clone(), "page-a".into(), vec![])
                .await
                .expect_err("upsert empty must reject out-of-scope"),
            do_vector_search_chunks(outside.clone(), fake_embedding(0, 16), 5)
                .await
                .expect_err("search must reject out-of-scope"),
            do_vector_delete_page(outside.clone(), "page-a".into())
                .await
                .expect_err("delete_page must reject out-of-scope"),
            do_vector_count_chunks(outside.clone())
                .await
                .expect_err("count_chunks must reject out-of-scope"),
            do_vector_legacy_row_count(outside.clone())
                .await
                .expect_err("legacy_row_count must reject out-of-scope"),
            do_vector_drop_legacy(outside.clone())
                .await
                .expect_err("drop_legacy must reject out-of-scope"),
            do_vector_trigger_idle_compaction(outside.clone())
                .await
                .expect_err("trigger_idle_compaction must reject out-of-scope"),
            run_startup_reconcile(outside.clone(), expected_inputs("page-a", 1, 16))
                .await
                .expect_err("run_startup_reconcile must reject out-of-scope when non-empty"),
            run_page_reconcile(outside.clone(), vec!["page-a".into()], None)
                .await
                .expect_err("run_page_reconcile must reject out-of-scope when non-empty"),
            compact_chunks(&outside)
                .await
                .expect_err("compact_chunks must reject out-of-scope"),
            maybe_compact_chunks(&outside, CHUNK_COMPACTION_THRESHOLD)
                .await
                .expect_err("maybe_compact_chunks must reject out-of-scope"),
            adaptive_idle_compaction(&outside)
                .await
                .expect_err("adaptive_idle_compaction must reject out-of-scope"),
            scan_actual_chunks(&outside)
                .await
                .expect_err("scan_actual_chunks must reject out-of-scope"),
            scan_distinct_page_ids(&outside)
                .await
                .expect_err("scan_distinct_page_ids must reject out-of-scope"),
        ] {
            assert!(
                err.contains("FS_SCOPE_DENIED"),
                "expected FS_SCOPE_DENIED, got: {err}"
            );
        }
    }

    #[test]
    fn read_only_vector_queries_succeed_within_read_scope() {
        let p = tmp_project();
        let pp = p.to_string_lossy().to_string();

        tauri::async_runtime::block_on(do_vector_upsert_chunks(
            pp.clone(),
            "page-read".into(),
            make_chunks("page-read", 3, 16),
        ))
        .unwrap();

        let ro_dirs = crate::fs_scope::AppDirs {
            app_data_dir: None,
            app_config_dir: None,
            app_local_data_dir: None,
            resource_dir: Some(p.clone()),
            executable_dir: None,
            user_assets_root: None,
        };
        crate::fs_scope::with_test_scope_override(true, Some(ro_dirs), || {
            tauri::async_runtime::block_on(async {
                let count = do_vector_count_chunks(pp.clone()).await.unwrap();
                assert_eq!(count, 3);
                let hits = do_vector_search_chunks(pp.clone(), fake_embedding(1, 16), 5)
                    .await
                    .unwrap();
                assert!(!hits.is_empty());
                assert_eq!(do_vector_legacy_row_count(pp.clone()).await.unwrap(), 0);
                let dry = run_page_reconcile(pp.clone(), vec!["page-read".into()], Some(false))
                    .await
                    .unwrap();
                assert_eq!(dry.unchanged_pages, vec!["page-read".to_string()]);
                let write_denied = do_vector_upsert_chunks(pp, "page-read".into(), vec![])
                    .await
                    .expect_err("write must fail on read-only resource_dir");
                assert!(
                    write_denied.contains("FS_SCOPE_DENIED"),
                    "got: {write_denied}"
                );
            })
        });
    }

    #[tokio::test]
    async fn delete_page_counts_only_removed_page_rows_and_preserves_other_pages() {
        let p = tmp_project();
        let pp = p.to_string_lossy().to_string();

        do_vector_upsert_chunks(pp.clone(), "page-a".into(), make_chunks("page-a", 3, 16))
            .await
            .unwrap();
        do_vector_upsert_chunks(pp.clone(), "page-b".into(), make_chunks("page-b", 5, 16))
            .await
            .unwrap();
        assert_eq!(do_vector_count_chunks(pp.clone()).await.unwrap(), 8);

        let key = chunk_compaction_key(&pp);
        lock_chunk_write_mutations().insert(key.clone(), 0);
        do_vector_delete_page(pp.clone(), "page-a".into())
            .await
            .unwrap();

        assert_eq!(do_vector_count_chunks(pp.clone()).await.unwrap(), 5);
        assert_eq!(lock_chunk_write_mutations().get(&key).copied(), Some(3));
    }

    #[tokio::test]
    async fn test_a03_scan_actual_chunks_for_pages_filters_and_escapes_quotes() {
        let dir = tmp_project();
        let pp = dir.to_string_lossy().to_string();

        do_vector_upsert_chunks(pp.clone(), "page-a".into(), make_chunks("page-a", 2, 16))
            .await
            .unwrap();
        do_vector_upsert_chunks(
            pp.clone(),
            "page-other".into(),
            make_chunks("page-other", 3, 16),
        )
        .await
        .unwrap();

        let all = scan_actual_chunks(&pp).await.unwrap();
        assert_eq!(all.len(), 5);

        let empty = scan_actual_chunks_for_pages(&pp, &[]).await.unwrap();
        assert!(empty.is_empty());

        let subset = scan_actual_chunks_for_pages(&pp, &["page-a".into()])
            .await
            .unwrap();
        assert_eq!(subset.len(), 2);
        assert!(subset.iter().all(|c| c.page_id == "page-a"));

        // 含单引号的 page_id 应正确转义且不触发 SQL 语法错误
        let escaped = scan_actual_chunks_for_pages(&pp, &["page'quote".into(), "page-a".into()])
            .await
            .unwrap();
        assert_eq!(escaped.len(), 2);
        assert!(escaped.iter().all(|c| c.page_id == "page-a"));
    }

    #[tokio::test]
    async fn r4_a04_scan_distinct_page_ids_and_fast_path_startup_reconcile() {
        let missing_dir = tmp_project();
        let missing_pp = missing_dir.to_string_lossy().to_string();
        assert!(scan_distinct_page_ids(&missing_pp)
            .await
            .unwrap()
            .is_empty());

        let dir = tmp_project();
        let pp = dir.to_string_lossy().to_string();

        do_vector_upsert_chunks(pp.clone(), "page-a".into(), make_chunks("page-a", 3, 16))
            .await
            .unwrap();
        do_vector_upsert_chunks(pp.clone(), "page-b".into(), make_chunks("page-b", 2, 16))
            .await
            .unwrap();
        do_vector_upsert_chunks(
            pp.clone(),
            "community-summary-0.1".into(),
            make_chunks("community-summary-0.1", 1, 16),
        )
        .await
        .unwrap();

        assert_eq!(
            sql_page_in_filter(&["page'quote".into(), "page-a".into()]),
            "page_id IN ('page''quote', 'page-a')"
        );

        let pages = scan_distinct_page_ids(&pp).await.unwrap();
        assert_eq!(pages.len(), 3);
        assert!(pages.contains("page-a"));
        assert!(pages.contains("page-b"));
        assert!(pages.contains("community-summary-0.1"));

        // 清洁盘点 fast path：无删除无缺页无数量变化，社区摘要豁免保留。
        let mut expected_clean = expected_inputs("page-a", 3, 16);
        extend_expected_inputs(&mut expected_clean, "page-b", 2, 16);
        let fast_report = run_startup_reconcile(pp.clone(), expected_clean)
            .await
            .unwrap();
        assert!(fast_report.upserted_pages.is_empty());
        assert!(fast_report.deleted_pages.is_empty());
        assert!(fast_report.failed_pages.is_empty());
        assert_eq!(fast_report.drifted, 0);
        assert_eq!(
            fast_report.unchanged_pages,
            vec![
                "community-summary-0.1".to_string(),
                "page-a".to_string(),
                "page-b".to_string()
            ]
        );

        // 漂移修复：page-a 改为 2 块，新增 page-new，page-b 成为过期页应被删除。
        let mut expected_drift = expected_inputs("page-a", 2, 16);
        extend_expected_inputs(&mut expected_drift, "page-new", 1, 16);
        let drift_report = run_startup_reconcile(pp.clone(), expected_drift)
            .await
            .unwrap();
        assert_eq!(drift_report.deleted_pages, vec!["page-b".to_string()]);
        assert_eq!(
            drift_report.upserted_pages,
            vec!["page-a".to_string(), "page-new".to_string()]
        );
        assert_eq!(drift_report.drifted, 0);

        let post_pages = scan_distinct_page_ids(&pp).await.unwrap();
        assert!(post_pages.contains("page-a"));
        assert!(post_pages.contains("page-new"));
        assert!(post_pages.contains("community-summary-0.1"));
        assert!(!post_pages.contains("page-b"));
    }

    fn extend_expected_inputs(
        out: &mut Vec<ExpectedChunkInput>,
        page_id: &str,
        count: u32,
        dim: usize,
    ) {
        out.extend(expected_inputs(page_id, count, dim));
    }

    #[tokio::test]
    async fn r4_a04_page_reconcile_incremental_quote_escape_and_rescan() {
        let dir = tmp_project();
        let pp = dir.to_string_lossy().to_string();

        do_vector_upsert_chunks(
            pp.clone(),
            "page-keep".into(),
            make_chunks("page-keep", 2, 16),
        )
        .await
        .unwrap();
        do_vector_upsert_chunks(
            pp.clone(),
            "page-stale".into(),
            make_chunks("page-stale", 2, 16),
        )
        .await
        .unwrap();

        // 单引号转义与只读存在性扫描验证
        let existing_filtered = scan_existing_page_ids_for_pages(
            &pp,
            &["page'quote".to_string(), "page-keep".to_string()],
        )
        .await
        .unwrap();
        assert_eq!(existing_filtered.len(), 1);
        assert!(existing_filtered.contains("page-keep"));

        let report = run_page_reconcile(
            pp.clone(),
            vec!["page-keep".to_string(), "page'missing".to_string()],
            Some(true),
        )
        .await
        .unwrap();
        assert_eq!(report.deleted_pages, vec!["page-stale".to_string()]);
        assert_eq!(report.missing_pages, vec!["page'missing".to_string()]);
        assert!(report.failed_pages.is_empty());
        assert_eq!(report.drifted, 1);

        let pages = scan_distinct_page_ids(&pp).await.unwrap();
        assert_eq!(pages.len(), 1);
        assert!(pages.contains("page-keep"));
    }

    #[test]
    fn def_w2_049_cosine_distance_to_score_rejects_non_finite() {
        assert_eq!(cosine_distance_to_score(f32::NAN), None);
        assert_eq!(cosine_distance_to_score(f32::INFINITY), None);
        assert_eq!(cosine_distance_to_score(f32::NEG_INFINITY), None);
        assert!((cosine_distance_to_score(0.0).unwrap() - 1.0).abs() < 1e-6);
        assert!((cosine_distance_to_score(-0.01).unwrap() - 1.0).abs() < 1e-6);
        assert!((cosine_distance_to_score(1.0).unwrap() - 0.5).abs() < 1e-6);
    }

    #[tokio::test]
    async fn wait_for_chunk_compaction_idle_observes_flag_lifecycle() {
        let dir = tmp_project();
        let pp = dir.to_string_lossy().to_string();
        assert!(wait_for_chunk_compaction_idle(&pp, Duration::from_millis(50)).await);

        let flag = try_acquire_chunk_compaction_flag(&pp).expect("acquire compaction flag");
        assert!(!wait_for_chunk_compaction_idle(&pp, Duration::from_millis(30)).await);

        let release_flag = flag.clone();
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(25)).await;
            let _guard = ChunkCompactionFlagGuard(release_flag);
        });
        assert!(wait_for_chunk_compaction_idle(&pp, Duration::from_secs(1)).await);
    }
}

// ============================================================================
// S1c hybrid_search: mem0 score_and_rank 多信号融合 (roadmap S1 P1 机械层 · R02)
//
// 思路 (reference/mem0/mem0/utils/scoring.py, 只读借鉴, 非整仓迁移):
//   combined = (semantic + bm25 + entity_boost) / max_possible
//   - semantic 阈值前置门控: 低于 threshold 直接排除 (即使 BM25/entity 能拉高)
//   - max_possible 按激活信号自适应: 仅语义=1.0 / +BM25=2.0 / +entity=2.5
// 本命令为纯 Rust 加性融合器: 输入各信号分数, 输出融合排序。语义检索仍由
// vector_search_chunks 执行, BM25 分数由 TS 侧 (或后续 lexical 层) 提供 —
// Rust 侧只做融合裁决, 不改现有 vector_search/vector_search_chunks。
// ============================================================================
