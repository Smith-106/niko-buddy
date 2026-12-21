use super::super::vectorstore::*;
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

    // Reconcile with an INVALID inventory (empty embedding vector) →
    // re-provision fails → the pending entry must survive for the next run.
    let mut bad_expected = expected_inputs("page-a", 1, 16);
    bad_expected[0].embedding.clear();
    let report = run_startup_reconcile(pp.clone(), bad_expected)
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

#[tokio::test]
async fn bug05_reconcile_atomically_rebuilds_table_on_uniform_dimension_switch() {
    let p = tmp_project();
    let pp = p.to_string_lossy().to_string();

    vector_upsert_chunks(pp.clone(), "page-a".into(), make_chunks("page-a", 2, 16))
        .await
        .unwrap();
    assert!(
        vector_upsert_chunks(pp.clone(), "page-a".into(), make_chunks("page-a", 1, 8))
            .await
            .is_err()
    );
    assert_eq!(read_reconcile_pending(&pp).len(), 1);

    // Uniform new dimension (dim 8 vs old table dim 16) atomically rebuilds wiki_chunks_v2.
    let mut next_expected = expected_inputs("page-a", 1, 8);
    next_expected.extend(expected_inputs("page-b", 1, 8));
    let report = run_startup_reconcile(pp.clone(), next_expected)
        .await
        .unwrap();
    assert!(report.failed_pages.is_empty(), "{report:?}");
    assert!(
        read_reconcile_pending(&pp).is_empty(),
        "atomic dimension rebuild must drain pending queue"
    );
    assert_eq!(vector_count_chunks(pp.clone()).await.unwrap(), 2);

    let hits = do_vector_search_chunks(pp.clone(), vec![1.0; 8], 5)
        .await
        .expect("search works immediately at new dimension");
    assert_eq!(hits.len(), 2);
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
    let existing_filtered =
        scan_existing_page_ids_for_pages(&pp, &["page'quote".to_string(), "page-keep".to_string()])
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
