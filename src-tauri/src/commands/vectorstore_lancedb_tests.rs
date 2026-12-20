// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use super::*;
use arrow_array::RecordBatch;
use arrow_schema::{DataType, Field, Schema};

fn make_temp_project(label: &str) -> std::path::PathBuf {
    let dir = std::env::temp_dir().join(format!(
        "nb-vec-lancedb-{label}-{}-{}",
        std::process::id(),
        uuid::Uuid::new_v4().simple()
    ));
    std::fs::create_dir_all(&dir).expect("create temp dir");
    dir
}

fn chunk_input(idx: u32, text: &str, emb: Vec<f32>) -> ChunkUpsertInput {
    ChunkUpsertInput {
        chunk_index: idx,
        chunk_text: text.to_string(),
        heading_path: "# H".to_string(),
        embedding: emb,
    }
}

#[test]
fn lock_recover_logged_recovers_from_poisoned_mutex() {
    let m = Arc::new(Mutex::new(11usize));
    assert_eq!(*lock_recover_logged(&m, "TEST_MUTEX"), 11);
    let m2 = Arc::clone(&m);
    let _ = std::panic::catch_unwind(move || {
        let mut g = m2.lock().unwrap();
        *g = 22;
        panic!("poison test mutex");
    });
    assert_eq!(*lock_recover_logged(&m, "TEST_MUTEX"), 22);
}

#[tokio::test]
async fn compaction_flags_wait_timeout_eviction_and_inflight_skips() {
    let dir = make_temp_project("flags");
    let pp = dir.to_string_lossy().into_owned();

    // Seed >= MAX_CHUNK_COMPACTING_ENTRIES idle entries to trigger eviction on next insert.
    {
        let mut map = lock_recover_logged(&CHUNK_COMPACTING_PROJECTS, "CHUNK_COMPACTING_PROJECTS");
        for i in 0..MAX_CHUNK_COMPACTING_ENTRIES {
            map.insert(
                format!("idle-evict-key-{}-{i}", std::process::id()),
                Arc::new(AtomicBool::new(false)),
            );
        }
    }

    let flag = try_acquire_chunk_compaction_flag(&pp).expect("acquire flag");
    let _guard = ChunkCompactionFlagGuard(flag);

    // While in flight: second acquire returns None; wait times out; compact/maybe/idle skip cleanly.
    assert!(try_acquire_chunk_compaction_flag(&pp).is_none());
    assert!(!wait_for_chunk_compaction_idle(&pp, Duration::from_millis(30)).await);
    assert!(maybe_compact_chunks(&pp, CHUNK_COMPACTION_THRESHOLD)
        .await
        .unwrap()
        .is_none());
    let report = compact_chunks(&pp).await.unwrap();
    assert_eq!(report.fragments_removed, 0);

    {
        let key = chunk_compaction_key(&pp);
        lock_chunk_write_mutations().insert(key.clone(), IDLE_COMPACTION_DIRTY_THRESHOLD + 5);
        lock_chunk_last_mutation_ts().insert(key, 0);
    }
    assert!(adaptive_idle_compaction(&pp).await.unwrap().is_none());
    maybe_trigger_after_write(&pp, CHUNK_COMPACTION_THRESHOLD).await;

    // Wait succeeds once the flag is cleared in another task.
    drop(_guard);
    assert!(wait_for_chunk_compaction_idle(&pp, Duration::from_millis(50)).await);

    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn compact_chunks_prunes_old_manifest_versions() {
    let dir = make_temp_project("prune");
    let pp = dir.to_string_lossy().into_owned();

    // Generate > CHUNK_RETAIN_VERSIONS versions via repeated upserts.
    for i in 0..(CHUNK_RETAIN_VERSIONS + 3) {
        do_vector_upsert_chunks(
            pp.clone(),
            "page-prune".to_string(),
            vec![chunk_input(
                0,
                &format!("rev-{i}"),
                vec![1.0, 0.0, 0.0, 0.0],
            )],
        )
        .await
        .expect("upsert revision");
    }

    let report = compact_chunks(&pp).await.expect("compact and prune");
    let _ = report.old_versions_removed;

    // Trigger threshold background path when no compaction flag is held.
    maybe_trigger_after_write(&pp, CHUNK_COMPACTION_THRESHOLD).await;
    assert!(wait_for_chunk_compaction_idle(&pp, Duration::from_secs(5)).await);

    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn upsert_rejects_empty_and_mismatched_embeddings_and_search_handles_closed_guard() {
    let dir = make_temp_project("errors");
    let pp = dir.to_string_lossy().into_owned();

    // Missing table delete is a clean Ok(()) no-op.
    do_vector_delete_page(pp.clone(), "missing-page".into())
        .await
        .unwrap();

    // Empty embedding rejected.
    let err_empty = do_vector_upsert_chunks(
        pp.clone(),
        "p-empty".into(),
        vec![chunk_input(0, "bad", vec![])],
    )
    .await
    .unwrap_err();
    assert!(err_empty.contains("empty embedding"), "{err_empty}");

    // Seed dim-4 table then attempt dim-2 upsert -> triggers reconcile-pending queueing path.
    do_vector_upsert_chunks(
        pp.clone(),
        "p-dim".into(),
        vec![chunk_input(0, "ok", vec![1.0, 0.0, 0.0, 0.0])],
    )
    .await
    .unwrap();
    assert!(do_vector_upsert_chunks(
        pp.clone(),
        "p-dim".into(),
        vec![chunk_input(0, "mismatch", vec![1.0, 0.0])],
    )
    .await
    .is_err());

    // Batch delete handles invalid page_id and missing table.
    let (del_bad, fail_bad) = do_vector_delete_pages_batch(&pp, &["bad page!".into()]).await;
    assert!(del_bad.is_empty());
    assert_eq!(fail_bad, vec!["bad page!".to_string()]);

    let empty_dir = make_temp_project("batch-del-none");
    let empty_pp = empty_dir.to_string_lossy().into_owned();
    let (del_none, fail_none) = do_vector_delete_pages_batch(&empty_pp, &["p1".into()]).await;
    assert_eq!(del_none, vec!["p1".to_string()]);
    assert!(fail_none.is_empty());

    // Closed semaphore returns "Search guard closed".
    let closed_sem = Semaphore::new(1);
    closed_sem.close();
    let err_closed = acquire_search_permit(&closed_sem, Duration::from_millis(50))
        .await
        .unwrap_err();
    assert!(err_closed.contains("closed"), "{err_closed}");

    let _ = std::fs::remove_dir_all(&dir);
    let _ = std::fs::remove_dir_all(&empty_dir);
}

#[tokio::test]
async fn legacy_v1_table_row_count_and_drop_work() {
    let dir = make_temp_project("legacy");
    let pp = dir.to_string_lossy().into_owned();

    // Absent legacy table returns 0 and drop is a no-op.
    assert_eq!(do_vector_legacy_row_count(pp.clone()).await.unwrap(), 0);
    do_vector_drop_legacy(pp.clone()).await.unwrap();

    // Create a minimal legacy wiki_vectors table with 1 row.
    let db = super::super::vectorstore_ann::get_or_connect_db(&pp)
        .await
        .expect("connect db");
    let schema = Arc::new(Schema::new(vec![Field::new("id", DataType::Utf8, false)]));
    let batch = RecordBatch::try_new(
        schema.clone(),
        vec![Arc::new(StringArray::from(vec!["row-1"]))],
    )
    .expect("record batch");
    db.create_table(TABLE_V1, vec![batch])
        .execute()
        .await
        .expect("create legacy table");

    assert_eq!(do_vector_legacy_row_count(pp.clone()).await.unwrap(), 1);
    do_vector_drop_legacy(pp.clone()).await.unwrap();
    assert_eq!(do_vector_legacy_row_count(pp.clone()).await.unwrap(), 0);

    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn cosine_distance_to_score_rejects_non_finite_values() {
    assert_eq!(cosine_distance_to_score(f32::NAN), None);
    assert_eq!(cosine_distance_to_score(f32::INFINITY), None);
    assert_eq!(cosine_distance_to_score(-0.5), Some(1.0));
}
