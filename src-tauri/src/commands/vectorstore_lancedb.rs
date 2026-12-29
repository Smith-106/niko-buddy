use arrow_array::{
    Array, FixedSizeListArray, Float16Array, Float32Array, StringArray, UInt32Array,
};
use serde::{Deserialize, Serialize};
use std::collections::HashSet;
#[cfg(test)]
use std::sync::atomic::AtomicBool;
use std::sync::LazyLock;
#[cfg(test)]
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::sync::{Semaphore, SemaphorePermit};

use crate::err_ctx::ResultCtxExt;

#[path = "vectorstore_lancedb_compact.rs"]
pub(crate) mod compact;

use compact::maybe_trigger_after_write;
pub use compact::{
    adaptive_idle_compaction, compact_chunks, wait_for_chunk_compaction_idle, ChunkCompactionReport,
};
#[cfg(test)]
use compact::{
    chunk_compaction_key, compact_chunks_unchecked, lock_chunk_last_mutation_ts,
    lock_chunk_write_mutations, lock_recover_logged, maybe_compact_chunks, now_epoch_ms,
    try_acquire_chunk_compaction_flag, ChunkCompactionFlagGuard, CHUNK_COMPACTING_PROJECTS,
    CHUNK_COMPACTION_THRESHOLD, CHUNK_LAST_MUTATION_TS, CHUNK_RETAIN_VERSIONS,
    CHUNK_WRITE_MUTATIONS, IDLE_COMPACTION_DIRTY_THRESHOLD, IDLE_COMPACTION_WINDOW_MS,
    MAX_CHUNK_COMPACTING_ENTRIES,
};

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
    is_manifest_only_chunk_set, measure_post_reconcile_drift, scan_existing_page_ids_for_pages,
    snapshot_pending_entries_async, sql_page_in_filter,
};
#[cfg(test)]
use super::vectorstore_reconcile::{
    reconcile_chunks, scan_actual_chunks, scan_actual_chunks_for_pages, ActualChunk, ExpectedChunk,
    ReconcilePendingEntry,
};
pub use super::vectorstore_reconcile::{
    reconcile_page_ids, scan_distinct_page_ids, ExpectedChunkInput, PageReconcileReport,
    ReconcileReport,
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

    // 当用户切换嵌入模型或修改 outputDimensionality 导致整批预期向量维度与现有 Float16 表不一致时，
    // 直接走 LanceDB 原生 `CreateTableMode::Overwrite` 原子重建整张表，打破维度变更死锁。
    if let Some(first) = expected.first() {
        let target_dim = first.embedding.len() as i32;
        if target_dim > 0
            && expected
                .iter()
                .all(|item| item.embedding.len() as i32 == target_dim)
        {
            if let Ok((_, Some(cached))) =
                super::vectorstore_ann::get_cached_table_v2_with_db(&project_path).await
            {
                if let Some((_, existing_dim)) = cached.vector_spec {
                    if existing_dim != target_dim {
                        let mut grouped: std::collections::BTreeMap<String, Vec<ChunkUpsertInput>> =
                            std::collections::BTreeMap::new();
                        for item in &expected {
                            grouped
                                .entry(item.page_id.clone())
                                .or_default()
                                .push(chunk_input_to_upsert(item));
                        }
                        let pages_for_rebuild: Vec<(String, Vec<ChunkUpsertInput>)> =
                            grouped.into_iter().collect();
                        let rebuilt_pages: Vec<String> =
                            pages_for_rebuild.iter().map(|(id, _)| id.clone()).collect();
                        super::vectorstore_ann::rebuild_chunks_table_f16(
                            &project_path,
                            &pages_for_rebuild,
                        )
                        .await?;
                        let rebuilt_page_set: HashSet<&str> =
                            rebuilt_pages.iter().map(String::as_str).collect();
                        let rebuilt_checked_entries: HashSet<(String, String)> = checked_entries
                            .into_iter()
                            .filter(|(pid, _)| rebuilt_page_set.contains(pid.as_str()))
                            .collect();
                        let empty_drift = HashSet::new();
                        let pending_consumed = consume_checked_pending_entries_async(
                            &project_path,
                            &rebuilt_checked_entries,
                            &empty_drift,
                        )
                        .await
                        .unwrap_or(0);
                        return Ok(ReconcileReport {
                            upserted_pages: rebuilt_pages,
                            pending_consumed,
                            drifted: 0,
                            ..Default::default()
                        });
                    }
                }
            }
        }
    }

    let workset = build_startup_reconcile_workset(&project_path, expected).await?;
    let mut report = ReconcileReport {
        unchanged_pages: workset.unchanged_pages,
        ..Default::default()
    };

    let mut pages: Vec<&String> = workset.re_provision_pages.iter().collect();
    pages.sort_unstable();
    for page_id in pages {
        let chunks: &[ExpectedChunkInput] = workset
            .expected_by_page
            .get(page_id)
            .map_or(&[], Vec::as_slice);
        let chunk_refs: Vec<&ExpectedChunkInput> = chunks.iter().collect();
        if is_manifest_only_chunk_set(&chunk_refs) {
            report.failed_pages.push(page_id.clone());
            continue;
        }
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
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub embedding: Option<Vec<f32>>,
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

    let write_lock = super::vectorstore_ann::project_write_lock(&project_path);
    let write_guard = write_lock.lock().await;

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
            .ctx_quoted("Delete error for page", &page_id)?;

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
            .ctx("Create table error")?;
        super::vectorstore_ann::put_cached_table_v2_f16(
            &project_path,
            created_table,
            dim,
            epoch_before,
        )
        .await;
    }

    drop(write_guard);

    // Compaction trigger (best-effort): a successful upsert changes chunk rows,
    // so bump the cumulative counter. The spawned compaction task re-acquires
    // `project_write_lock` internally (`compact_chunks_unchecked`) so compaction
    // and prune remain strictly serialized with subsequent writes without
    // blocking or failing the upsert.
    maybe_trigger_after_write(&project_path, chunks.len() as u64).await;

    Ok(())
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
        let vectors = batch
            .column_by_name("vector")
            .and_then(|c| c.as_any().downcast_ref::<FixedSizeListArray>());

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
            let embedding = vectors
                .and_then(|col| (!col.is_null(i)).then(|| col.value(i)))
                .and_then(|row| {
                    if let Some(f32s) = row.as_any().downcast_ref::<Float32Array>() {
                        Some(f32s.values().to_vec())
                    } else {
                        row.as_any()
                            .downcast_ref::<Float16Array>()
                            .map(|f16s| f16s.values().iter().map(|v| v.to_f32()).collect())
                    }
                })
                .filter(|v| !v.is_empty() && v.iter().all(|x| x.is_finite()));
            out.push(ChunkSearchResult {
                chunk_id: chunk_ids.value(i).to_string(),
                page_id: page_ids.value(i).to_string(),
                chunk_index: chunk_indexes.value(i),
                chunk_text: chunk_texts.value(i).to_string(),
                heading_path: heading_paths.value(i).to_string(),
                score,
                embedding,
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

async fn do_vector_delete_page_locked(project_path: &str, page_id: &str) -> Result<u64, String> {
    let Some(cached) = super::vectorstore_ann::get_cached_table_v2(project_path).await? else {
        return Ok(0);
    };
    let table = cached.table;
    let filter = format!("page_id = '{page_id}'");
    let rows_removed = table.count_rows(Some(filter.clone())).await.unwrap_or(0);
    table.delete(&filter).await.ctx("Delete error")?;
    Ok(rows_removed as u64)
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

    let write_lock = super::vectorstore_ann::project_write_lock(project_path);
    let write_guard = write_lock.lock().await;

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
                    match do_vector_delete_page_locked(project_path, page_id).await {
                        Ok(removed) => {
                            deleted_pages.push(page_id.clone());
                            total_rows_removed = total_rows_removed.saturating_add(removed);
                        }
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
    drop(write_guard);
    if total_rows_removed > 0 {
        // Spawned background compaction re-acquires `project_write_lock` internally.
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

    let write_lock = super::vectorstore_ann::project_write_lock(&project_path);
    let write_guard = write_lock.lock().await;
    let rows_removed = do_vector_delete_page_locked(&project_path, &page_id).await?;
    drop(write_guard);

    // Compaction trigger (best-effort): the page's chunk rows are gone, so
    // fire the cumulative counter. The spawned compaction task re-acquires
    // `project_write_lock` internally so prune never races with writes.
    maybe_trigger_after_write(&project_path, rows_removed).await;

    Ok(())
}

/// Total chunk count in the v2 table (not pages — chunks). Useful for
/// "vector index has N chunks" status text.
pub async fn do_vector_count_chunks(project_path: String) -> Result<usize, String> {
    super::vectorstore_ann::assert_vectorstore_scope(&project_path, crate::fs_scope::Access::Read)
        .await?;
    let Some(cached) = super::vectorstore_ann::get_cached_table_v2(&project_path).await? else {
        return Ok(0);
    };

    let count = cached.table.count_rows(None).await.ctx("Count error")?;

    Ok(count)
}

/// Report whether the legacy per-page v1 table exists with any rows —
/// the TS layer uses this to show a one-time "re-index to v2" prompt in
/// Settings → Embedding after upgrading. Returns 0 when v1 is absent or
/// empty; otherwise returns the row count.
pub async fn do_vector_legacy_row_count(project_path: String) -> Result<usize, String> {
    super::vectorstore_ann::assert_vectorstore_scope(&project_path, crate::fs_scope::Access::Read)
        .await?;
    let db = super::vectorstore_ann::get_or_connect_db(&project_path).await?;

    let tables = db.table_names().execute().await.ctx("List tables error")?;

    if !tables.contains(&TABLE_V1.to_string()) {
        return Ok(0);
    }

    let table = db
        .open_table(TABLE_V1)
        .execute()
        .await
        .ctx("Open table error")?;

    let count = table.count_rows(None).await.ctx("Count error")?;

    Ok(count)
}

/// Drop the legacy v1 table entirely. Called from Settings → Embedding
/// after the user has re-indexed into v2 so the orphaned v1 table stops
/// taking disk space. No-op if v1 isn't present.
pub async fn do_vector_drop_legacy(project_path: String) -> Result<(), String> {
    super::vectorstore_ann::assert_vectorstore_scope(&project_path, crate::fs_scope::Access::Write)
        .await?;
    let write_lock = super::vectorstore_ann::project_write_lock(&project_path);
    let _write_guard = write_lock.lock().await;
    let db = super::vectorstore_ann::get_or_connect_db(&project_path).await?;

    // Drop the legacy v1 table if present; no-op otherwise.
    let tables = db.table_names().execute().await.ctx("List tables error")?;
    if !tables.contains(&TABLE_V1.to_string()) {
        return Ok(());
    }
    db.drop_table(TABLE_V1, &[]).await.ctx("Drop table error")?;
    super::vectorstore_ann::invalidate_db_conn(&project_path).await;
    Ok(())
}

pub async fn do_vector_trigger_idle_compaction(
    project_path: String,
) -> Result<Option<ChunkCompactionReport>, String> {
    super::vectorstore_ann::assert_vectorstore_scope(&project_path, crate::fs_scope::Access::Write)
        .await?;
    adaptive_idle_compaction(&project_path).await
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
#[path = "vectorstore_tests.rs"]
mod tests_v2;

#[cfg(test)]
#[path = "vectorstore_lancedb_tests.rs"]
mod coverage_tests;

#[cfg(test)]
#[path = "vectorstore_lancedb_w3c6_tests.rs"]
mod w3c6_tests;

#[cfg(test)]
#[path = "vectorstore_lancedb_w3c7_tests.rs"]
mod w3c7_tests;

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
