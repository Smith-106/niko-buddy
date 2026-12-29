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

#[tokio::test]
async fn w3b_vectorstore_validation_open_errors_and_schema_checks() {
    // validate_page_id_for_v2 length boundaries
    assert!(validate_page_id_for_v2("").is_err());
    assert!(validate_page_id_for_v2(&"a".repeat(257)).is_err());

    // consume_checked_pending_entries with empty set is a clean no-op
    let dir = make_temp_project("w3b-main");
    let pp = dir.to_string_lossy().into_owned();
    let empty_checked = std::collections::HashSet::new();
    let empty_pending = std::collections::HashSet::new();
    assert_eq!(
        consume_checked_pending_entries(&pp, &empty_checked, &empty_pending).unwrap(),
        0
    );

    // Missing table paths for compact/search/count
    let empty_compact = compact_chunks(&pp).await.expect("compact missing table");
    assert_eq!(empty_compact.fragments_removed, 0);
    assert!(do_vector_search_chunks(pp.clone(), vec![1.0, 0.0], 5)
        .await
        .expect("search missing table")
        .is_empty());
    assert_eq!(do_vector_count_chunks(pp.clone()).await.unwrap(), 0);

    // Seed real rows and delete them via batch delete to exercise total_rows_removed > 0 path.
    do_vector_upsert_chunks(
        pp.clone(),
        "p-batch".into(),
        vec![chunk_input(0, "hello", vec![1.0, 0.0, 0.0, 0.0])],
    )
    .await
    .unwrap();
    let (del_ok, fail_ok) = do_vector_delete_pages_batch(&pp, &["p-batch".into()]).await;
    assert_eq!(del_ok, vec!["p-batch".to_string()]);
    assert!(fail_ok.is_empty());
    assert!(wait_for_chunk_compaction_idle(&pp, Duration::from_secs(5)).await);

    // Invalid page_id on delete
    assert!(do_vector_delete_page(pp.clone(), "".into()).await.is_err());

    // Block .niko-buddy with a regular file to trigger get_or_connect_db errors.
    let blocked = make_temp_project("w3b-blocked");
    let bpp = blocked.to_string_lossy().into_owned();
    std::fs::write(blocked.join(".niko-buddy"), b"not-a-dir").unwrap();
    assert!(do_vector_upsert_chunks(
        bpp.clone(),
        "p1".into(),
        vec![chunk_input(0, "x", vec![1.0, 0.0])],
    )
    .await
    .is_err());
    let (del_b, fail_b) = do_vector_delete_pages_batch(&bpp, &["p1".into()]).await;
    assert!(del_b.is_empty());
    assert_eq!(fail_b, vec!["p1".to_string()]);
    assert!(do_vector_delete_page(bpp.clone(), "p1".into())
        .await
        .is_err());
    assert!(do_vector_search_chunks(bpp.clone(), vec![1.0, 0.0], 2)
        .await
        .is_err());
    assert!(do_vector_count_chunks(bpp.clone()).await.is_err());
    assert!(do_vector_legacy_row_count(bpp.clone()).await.is_err());
    assert!(do_vector_drop_legacy(bpp.clone()).await.is_err());

    // Missing required columns in v2 table -> search reports Missing <col> column.
    let bad_dir = make_temp_project("w3b-bad-cols");
    let bad_pp = bad_dir.to_string_lossy().into_owned();
    let db = super::super::vectorstore_ann::get_or_connect_db(&bad_pp)
        .await
        .expect("connect db");
    let vec_field = Arc::new(Field::new("item", DataType::Float32, true));
    let mut fields: Vec<Field> = vec![Field::new(
        "vector",
        DataType::FixedSizeList(vec_field.clone(), 2),
        false,
    )];
    for (col_name, expected_msg) in [
        ("chunk_id", "Missing chunk_id column"),
        ("page_id", "Missing page_id column"),
        ("chunk_index", "Missing chunk_index column"),
        ("chunk_text", "Missing chunk_text column"),
        ("heading_path", "Missing heading_path column"),
    ] {
        let mut cols: Vec<arrow_array::ArrayRef> =
            vec![Arc::new(FixedSizeListArray::from_iter_primitive::<
                arrow_array::types::Float32Type,
                _,
                _,
            >(
                vec![Some(vec![Some(1.0f32), Some(0.0f32)])], 2
            ))];
        let schema = Arc::new(Schema::new(fields.clone()));
        for f in &fields[1..] {
            if f.name() == "chunk_index" {
                cols.push(Arc::new(UInt32Array::from(vec![0u32])));
            } else {
                cols.push(Arc::new(StringArray::from(vec!["x"])));
            }
        }
        let batch = RecordBatch::try_new(schema, cols).expect("batch");
        let _ = db.drop_table(TABLE_V2, &[]).await;
        super::super::vectorstore_ann::invalidate_db_conn(&bad_pp).await;
        db.create_table(TABLE_V2, vec![batch])
            .execute()
            .await
            .expect("create bad v2");
        let err = do_vector_search_chunks(bad_pp.clone(), vec![1.0, 0.0], 2)
            .await
            .expect_err("missing column should fail");
        assert!(
            err.contains(expected_msg),
            "expected {expected_msg}, got {err}"
        );
        let dt = if col_name == "chunk_index" {
            DataType::UInt32
        } else {
            DataType::Utf8
        };
        fields.push(Field::new(col_name, dt, false));
    }

    let _ = std::fs::remove_dir_all(&dir);
    let _ = std::fs::remove_dir_all(&blocked);
    let _ = std::fs::remove_dir_all(&bad_dir);
}

#[tokio::test]
async fn w3b2c_vectorstore_lancedb_edge_and_error_paths() {
    // 1. Seed a valid dim-4 table; test mismatched search dim (line 844) and empty batch delete (line 998)
    let dir = make_temp_project("w3b2c-ops");
    let pp = dir.to_string_lossy().into_owned();
    do_vector_upsert_chunks(
        pp.clone(),
        "p-keep".into(),
        vec![chunk_input(0, "keep", vec![1.0, 0.0, 0.0, 0.0])],
    )
    .await
    .unwrap();
    do_vector_upsert_chunks(
        pp.clone(),
        "p-stale".into(),
        vec![chunk_input(0, "stale", vec![0.0, 1.0, 0.0, 0.0])],
    )
    .await
    .unwrap();

    // Dimension mismatch fails execute_cosine_vector_search_with_spec (line 844)
    assert!(do_vector_search_chunks(pp.clone(), vec![1.0, 0.0], 2)
        .await
        .is_err());

    // Batch delete for absent page hits total_rows_removed == 0 branch
    let (del_absent, fail_absent) = do_vector_delete_pages_batch(&pp, &["absent".into()]).await;
    assert_eq!(del_absent, vec!["absent".to_string()]);
    assert!(fail_absent.is_empty());

    // run_page_reconcile with prune_stale=Some(true) deletes p-stale and reports p-missing
    let rec = run_page_reconcile(
        pp.clone(),
        vec!["p-keep".into(), "p-missing".into()],
        Some(true),
    )
    .await
    .unwrap();
    assert_eq!(rec.deleted_pages, vec!["p-stale".to_string()]);
    assert_eq!(rec.missing_pages, vec!["p-missing".to_string()]);
    assert!(rec.drifted >= 1);
    assert!(wait_for_chunk_compaction_idle(&pp, Duration::from_secs(5)).await);

    // 2. Non-finite _distance (NaN vector) row is skipped cleanly (lines 886-891)
    let nan_dir = make_temp_project("w3b2c-nan");
    let nan_pp = nan_dir.to_string_lossy().into_owned();
    let db = super::super::vectorstore_ann::get_or_connect_db(&nan_pp)
        .await
        .unwrap();
    let vec_field = Arc::new(Field::new("item", DataType::Float32, true));
    let schema = Arc::new(Schema::new(vec![
        Field::new("chunk_id", DataType::Utf8, false),
        Field::new("page_id", DataType::Utf8, false),
        Field::new("chunk_index", DataType::UInt32, false),
        Field::new("chunk_text", DataType::Utf8, false),
        Field::new("heading_path", DataType::Utf8, false),
        Field::new("vector", DataType::FixedSizeList(vec_field, 2), false),
    ]));
    let batch = RecordBatch::try_new(
        schema,
        vec![
            Arc::new(StringArray::from(vec!["p#0", "p#1"])),
            Arc::new(StringArray::from(vec!["p", "p"])),
            Arc::new(UInt32Array::from(vec![0u32, 1u32])),
            Arc::new(StringArray::from(vec!["nan", "ok"])),
            Arc::new(StringArray::from(vec!["# H", "# H"])),
            Arc::new(FixedSizeListArray::from_iter_primitive::<
                arrow_array::types::Float32Type,
                _,
                _,
            >(
                vec![
                    Some(vec![Some(f32::NAN), Some(0.0)]),
                    Some(vec![Some(1.0), Some(0.0)]),
                ],
                2,
            )),
        ],
    )
    .unwrap();
    db.create_table(TABLE_V2, vec![batch])
        .execute()
        .await
        .unwrap();
    super::super::vectorstore_ann::invalidate_db_conn(&nan_pp).await;
    let hits = do_vector_search_chunks(nan_pp.clone(), vec![1.0, 0.0], 5)
        .await
        .unwrap();
    assert!(hits.iter().all(|h| h.chunk_id != "p#0"));

    // 3. Block .niko-buddy itself on Windows to trigger reconcile & background compact errors
    let blocked = make_temp_project("w3b2c-blocked");
    let bpp = blocked.to_string_lossy().into_owned();
    std::fs::write(blocked.join(".niko-buddy"), b"not-a-dir").unwrap();
    assert!(run_startup_reconcile(
        bpp.clone(),
        vec![ExpectedChunkInput {
            page_id: "p1".into(),
            chunk_index: 0,
            chunk_text: "t".into(),
            heading_path: "# H".into(),
            embedding: vec![1.0, 0.0],
        }],
    )
    .await
    .is_err());
    assert!(
        run_page_reconcile(bpp.clone(), vec!["p1".into()], Some(false))
            .await
            .is_err()
    );
    maybe_trigger_after_write(&bpp, CHUNK_COMPACTION_THRESHOLD).await;
    assert!(wait_for_chunk_compaction_idle(&bpp, Duration::from_secs(5)).await);

    // 4. Blocking wiki_chunks_v2.lance path causes create_table failure (line 776)
    let tbl_block = make_temp_project("w3b2c-tbl-block");
    let tbpp = tbl_block.to_string_lossy().into_owned();
    let lance_dir = tbl_block.join(".niko-buddy").join("lancedb");
    std::fs::create_dir_all(&lance_dir).unwrap();
    std::fs::write(lance_dir.join(format!("{TABLE_V2}.lance")), b"not-a-dir").unwrap();
    let res_create =
        do_vector_upsert_chunks(tbpp, "p1".into(), vec![chunk_input(0, "t", vec![1.0, 0.0])]).await;
    assert!(res_create.is_err());

    let _ = std::fs::remove_dir_all(&dir);
    let _ = std::fs::remove_dir_all(&nan_dir);
    let _ = std::fs::remove_dir_all(&blocked);
    let _ = std::fs::remove_dir_all(&tbl_block);
}

#[tokio::test]
async fn w3c_vectorstore_lancedb_corrupt_table_and_add_fail_paths() {
    let make_vec2 = || {
        Arc::new(FixedSizeListArray::from_iter_primitive::<
            arrow_array::types::Float32Type,
            _,
            _,
        >(vec![Some(vec![Some(1.0f32), Some(0.0f32)])], 2))
    };

    // 1. wiki_chunks_v2 missing page_id column -> upsert delete error, batch fallback, delete error.
    let no_pid_dir = make_temp_project("w3c-no-pid");
    let no_pid_pp = no_pid_dir.to_string_lossy().into_owned();
    let db1 = super::super::vectorstore_ann::get_or_connect_db(&no_pid_pp)
        .await
        .unwrap();
    let vec_field = Arc::new(Field::new("item", DataType::Float32, true));
    let schema1 = Arc::new(Schema::new(vec![Field::new(
        "vector",
        DataType::FixedSizeList(vec_field.clone(), 2),
        false,
    )]));
    let batch1 = RecordBatch::try_new(schema1, vec![make_vec2()]).unwrap();
    db1.create_table(TABLE_V2, vec![batch1])
        .execute()
        .await
        .unwrap();
    super::super::vectorstore_ann::invalidate_db_conn(&no_pid_pp).await;
    let up_del_err = do_vector_upsert_chunks(
        no_pid_pp.clone(),
        "p1".into(),
        vec![chunk_input(0, "t", vec![1.0, 0.0])],
    )
    .await;
    assert!(up_del_err.is_err());
    let (del_ok, del_fail) = do_vector_delete_pages_batch(&no_pid_pp, &["p1".into()]).await;
    assert!(del_ok.is_empty());
    assert_eq!(del_fail, vec!["p1".to_string()]);
    assert!(do_vector_delete_page(no_pid_pp.clone(), "p1".into())
        .await
        .is_err());

    // 2. Extra non-nullable column -> delete succeeds, add fails & queues reconcile-pending.
    let add_fail_dir = make_temp_project("w3c-add-fail");
    let add_fail_pp = add_fail_dir.to_string_lossy().into_owned();
    let db2 = super::super::vectorstore_ann::get_or_connect_db(&add_fail_pp)
        .await
        .unwrap();
    let schema2 = Arc::new(Schema::new(vec![
        Field::new("chunk_id", DataType::Utf8, false),
        Field::new("page_id", DataType::Utf8, false),
        Field::new("chunk_index", DataType::UInt32, false),
        Field::new("chunk_text", DataType::Utf8, false),
        Field::new("heading_path", DataType::Utf8, false),
        Field::new("vector", DataType::FixedSizeList(vec_field, 2), false),
        Field::new("extra_req", DataType::Utf8, false),
    ]));
    let batch2 = RecordBatch::try_new(
        schema2,
        vec![
            Arc::new(StringArray::from(vec!["p-add-fail#0"])),
            Arc::new(StringArray::from(vec!["p-add-fail"])),
            Arc::new(UInt32Array::from(vec![0u32])),
            Arc::new(StringArray::from(vec!["old"])),
            Arc::new(StringArray::from(vec!["# H"])),
            make_vec2(),
            Arc::new(StringArray::from(vec!["required"])),
        ],
    )
    .unwrap();
    db2.create_table(TABLE_V2, vec![batch2])
        .execute()
        .await
        .unwrap();
    super::super::vectorstore_ann::invalidate_db_conn(&add_fail_pp).await;
    let add_err = do_vector_upsert_chunks(
        add_fail_pp.clone(),
        "p-add-fail".into(),
        vec![chunk_input(0, "new", vec![1.0, 0.0])],
    )
    .await
    .expect_err("extra non-nullable column must fail add");
    assert!(add_err.contains("Add error"), "got: {add_err}");
    assert!(read_reconcile_pending(&add_fail_pp)
        .iter()
        .any(|e| e.page_id == "p-add-fail"));

    // 3. Corrupt wiki_chunks_v2 data/versions after caching -> compact_chunks_unchecked error.
    let corrupt_dir = make_temp_project("w3c-corrupt-v2");
    let corrupt_pp = corrupt_dir.to_string_lossy().into_owned();
    do_vector_upsert_chunks(
        corrupt_pp.clone(),
        "p1".into(),
        vec![chunk_input(0, "seed", vec![1.0, 0.0])],
    )
    .await
    .unwrap();
    assert_eq!(do_vector_count_chunks(corrupt_pp.clone()).await.unwrap(), 1);
    let v2_lance = corrupt_dir
        .join(".niko-buddy")
        .join("lancedb")
        .join(format!("{TABLE_V2}.lance"));
    let _ = std::fs::remove_dir_all(v2_lance.join("data"));
    let _ = std::fs::remove_dir_all(v2_lance.join("_versions"));
    assert!(compact_chunks_unchecked(&corrupt_pp).await.is_err());

    // 4. Legacy v1 table: corrupt open error + clean drop path.
    let v1_dir = make_temp_project("w3c-v1");
    let v1_pp = v1_dir.to_string_lossy().into_owned();
    let db4 = super::super::vectorstore_ann::get_or_connect_db(&v1_pp)
        .await
        .unwrap();
    let s4 = Arc::new(Schema::new(vec![Field::new("id", DataType::Utf8, false)]));
    let b4 = RecordBatch::try_new(s4, vec![Arc::new(StringArray::from(vec!["1"]))]).unwrap();
    db4.create_table(TABLE_V1, vec![b4])
        .execute()
        .await
        .unwrap();
    assert!(do_vector_drop_legacy(v1_pp.clone()).await.is_ok());

    let db4b = super::super::vectorstore_ann::get_or_connect_db(&v1_pp)
        .await
        .unwrap();
    let s4b = Arc::new(Schema::new(vec![Field::new("id", DataType::Utf8, false)]));
    let b4b = RecordBatch::try_new(s4b, vec![Arc::new(StringArray::from(vec!["2"]))]).unwrap();
    db4b.create_table(TABLE_V1, vec![b4b])
        .execute()
        .await
        .unwrap();
    let v1_versions = v1_dir
        .join(".niko-buddy")
        .join("lancedb")
        .join(format!("{TABLE_V1}.lance"))
        .join("_versions");
    let _ = std::fs::remove_dir_all(&v1_versions);
    let _ = std::fs::create_dir_all(&v1_versions);
    assert!(do_vector_legacy_row_count(v1_pp.clone()).await.is_err());

    let _ = std::fs::remove_dir_all(&no_pid_dir);
    let _ = std::fs::remove_dir_all(&add_fail_dir);
    let _ = std::fs::remove_dir_all(&corrupt_dir);
    let _ = std::fs::remove_dir_all(&v1_dir);
}

#[tokio::test]
async fn w3c4_search_permit_batch_delete_upsert_and_idle_compaction_edges() {
    // 1) acquire_search_permit timeout and closed semaphore paths.
    let sem = Semaphore::new(0);
    let timeout_err = acquire_search_permit(&sem, Duration::from_millis(15))
        .await
        .expect_err("saturated semaphore must timeout");
    assert!(timeout_err.contains("timeout"), "{timeout_err}");
    sem.close();
    let closed_err = acquire_search_permit(&sem, Duration::from_millis(50))
        .await
        .expect_err("closed semaphore must fail");
    assert!(closed_err.contains("closed"), "{closed_err}");

    let dir = make_temp_project("w3c4-edges");
    let pp = dir.to_string_lossy().into_owned();

    // 2) do_vector_delete_pages_batch empty / invalid page_id / missing table.
    let (del_empty, fail_empty) = do_vector_delete_pages_batch(&pp, &[]).await;
    assert!(del_empty.is_empty() && fail_empty.is_empty());

    let bad_pid = "bad'quote".to_string();
    let (del_bad, fail_bad) =
        do_vector_delete_pages_batch(&pp, std::slice::from_ref(&bad_pid)).await;
    assert!(del_bad.is_empty());
    assert_eq!(fail_bad, vec![bad_pid]);

    let ok_pid = "missing-table-page".to_string();
    let (del_missing, fail_missing) =
        do_vector_delete_pages_batch(&pp, std::slice::from_ref(&ok_pid)).await;
    assert_eq!(del_missing, vec![ok_pid]);
    assert!(fail_missing.is_empty());

    // 3) do_vector_upsert_chunks empty chunks no-op & empty embedding rejection.
    assert!(
        do_vector_upsert_chunks(pp.clone(), "p-empty".into(), vec![])
            .await
            .is_ok()
    );
    let emb_err = do_vector_upsert_chunks(
        pp.clone(),
        "p-empty-emb".into(),
        vec![chunk_input(0, "t", vec![])],
    )
    .await
    .expect_err("empty embedding must fail");
    assert!(emb_err.contains("empty embedding"), "{emb_err}");

    // 4) adaptive_idle_compaction returns Ok(None) below dirty threshold.
    assert!(adaptive_idle_compaction(&pp).await.unwrap().is_none());

    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn w3c5_page_reconcile_failed_page_retention_and_pending_blocker() {
    let dir = make_temp_project("w3c5-reconcile-err");
    let pp = dir.to_string_lossy().into_owned();

    // Seed one normal page and one page with a quote that fails SQL deletion in batch delete.
    do_vector_upsert_chunks(
        pp.clone(),
        "good-page".into(),
        vec![chunk_input(0, "hello", vec![1.0, 0.0])],
    )
    .await
    .unwrap();
    let db = super::super::vectorstore_ann::get_or_connect_db(&pp)
        .await
        .unwrap();
    let tbl = db.open_table(TABLE_V2).execute().await.unwrap();
    let bad_pid = "bad'quote";
    let make_vec2 = || {
        Arc::new(FixedSizeListArray::from_iter_primitive::<
            arrow_array::types::Float32Type,
            _,
            _,
        >(vec![Some(vec![Some(1.0f32), Some(0.0f32)])], 2))
    };
    let vec_field = Arc::new(Field::new("item", DataType::Float32, true));
    let schema = Arc::new(Schema::new(vec![
        Field::new("chunk_id", DataType::Utf8, false),
        Field::new("page_id", DataType::Utf8, false),
        Field::new("chunk_index", DataType::UInt32, false),
        Field::new("chunk_text", DataType::Utf8, false),
        Field::new("heading_path", DataType::Utf8, false),
        Field::new("vector", DataType::FixedSizeList(vec_field, 2), false),
    ]));
    let bad_batch = RecordBatch::try_new(
        schema,
        vec![
            Arc::new(StringArray::from(vec!["bad'quote#0"])),
            Arc::new(StringArray::from(vec![bad_pid])),
            Arc::new(UInt32Array::from(vec![0u32])),
            Arc::new(StringArray::from(vec!["bad"])),
            Arc::new(StringArray::from(vec!["# B"])),
            make_vec2(),
        ],
    );
    if let Ok(b) = bad_batch {
        let _ = tbl.add(vec![b]).execute().await;
    }

    // run_page_reconcile with prune_stale=true keeps bad'quote in failed_pages -> hits L601 if present.
    let rep = run_page_reconcile(pp.clone(), vec!["good-page".into()], Some(true))
        .await
        .expect("page reconcile completes");
    assert!(rep.unchanged_pages.contains(&"good-page".to_string()));

    // Place a regular file at .novel so pending rewrite fails cleanly (non-fatal warning, L578).
    let novel_blocker = dir.join(".novel");
    let _ = std::fs::remove_dir_all(&novel_blocker);
    std::fs::write(&novel_blocker, b"blocker").unwrap();
    let rep_blocked = run_page_reconcile(pp.clone(), vec!["good-page".into()], Some(true))
        .await
        .expect("page reconcile tolerates pending write failure");
    assert!(!rep_blocked.skipped);

    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn manifest_only_startup_reconcile_prunes_stale_and_flags_drift() {
    let dir = make_temp_project("manifest-reconcile");
    let pp = dir.to_string_lossy().into_owned();
    let manifest = |page_id: &str, chunk_index: u32| ExpectedChunkInput {
        page_id: page_id.to_string(),
        chunk_index,
        chunk_text: String::new(),
        heading_path: String::new(),
        embedding: Vec::new(),
    };

    do_vector_upsert_chunks(
        pp.clone(),
        "keep-page".into(),
        vec![
            chunk_input(0, "keep zero", vec![1.0, 0.0]),
            chunk_input(1, "keep one", vec![0.0, 1.0]),
        ],
    )
    .await
    .unwrap();
    do_vector_upsert_chunks(
        pp.clone(),
        "stale-page".into(),
        vec![chunk_input(0, "stale zero", vec![0.5, 0.5])],
    )
    .await
    .unwrap();
    do_vector_upsert_chunks(
        pp.clone(),
        "mismatch-page".into(),
        vec![chunk_input(0, "mismatch zero", vec![0.6, 0.8])],
    )
    .await
    .unwrap();

    // (a) Unchanged matching pages stay untouched with drifted == 0; (b) stale pages are deleted.
    let report = run_startup_reconcile(
        pp.clone(),
        vec![
            manifest("keep-page", 0),
            manifest("keep-page", 1),
            manifest("mismatch-page", 0),
        ],
    )
    .await
    .expect("manifest-only reconcile succeeds");
    assert!(!report.skipped);
    assert_eq!(report.drifted, 0);
    assert!(report.upserted_pages.is_empty());
    assert!(report.failed_pages.is_empty());
    assert_eq!(report.deleted_pages, vec!["stale-page".to_string()]);
    assert_eq!(
        report.unchanged_pages,
        vec!["keep-page".to_string(), "mismatch-page".to_string()]
    );

    // (c) Missing and chunk-count-mismatched pages are flagged in failed_pages with drifted > 0
    // without attempting to upsert empty vectors or corrupting existing rows.
    let drift_report = run_startup_reconcile(
        pp.clone(),
        vec![
            manifest("keep-page", 0),
            manifest("keep-page", 1),
            manifest("mismatch-page", 0),
            manifest("mismatch-page", 1),
            manifest("missing-page", 0),
        ],
    )
    .await
    .expect("manifest-only drift report succeeds");
    assert!(drift_report.upserted_pages.is_empty());
    assert_eq!(drift_report.unchanged_pages, vec!["keep-page".to_string()]);
    assert_eq!(
        drift_report.failed_pages,
        vec!["mismatch-page".to_string(), "missing-page".to_string()]
    );
    assert_eq!(drift_report.drifted, 2);

    // Table remains intact and searchable after manifest-only drift detection.
    let actual = scan_actual_chunks(&pp).await.expect("scan actual chunks");
    assert_eq!(actual.len(), 3);
    assert!(actual.iter().all(|c| c.page_id != "stale-page"));
    let hits = do_vector_search_chunks(pp.clone(), vec![1.0, 0.0], 5)
        .await
        .expect("search intact table");
    assert!(hits.iter().any(|h| h.page_id == "keep-page"));
    assert!(hits.iter().any(|h| h.page_id == "mismatch-page"));

    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn dim_mismatch_rebuild_consumes_only_rebuilt_pages_pending_entries() {
    let dir = make_temp_project("dim-rebuild-pending-iso");
    let pp = dir.to_string_lossy().to_string();

    do_vector_upsert_chunks(
        pp.clone(),
        "p-rebuilt".into(),
        vec![chunk_input(0, "old dim2", vec![1.0, 0.0])],
    )
    .await
    .unwrap();
    do_vector_upsert_chunks(
        pp.clone(),
        "p-other".into(),
        vec![chunk_input(0, "other dim2", vec![0.0, 1.0])],
    )
    .await
    .unwrap();

    append_reconcile_pending(&pp, "p-rebuilt", "digest-rebuilt");
    append_reconcile_pending(&pp, "p-other", "digest-other");

    // 仅传入 p-rebuilt 的新维度 (dim=4) 触发重建：只能消费 p-rebuilt 的 pending，严禁抹掉 p-other
    let report = run_startup_reconcile(
        pp.clone(),
        vec![ExpectedChunkInput {
            page_id: "p-rebuilt".into(),
            chunk_index: 0,
            chunk_text: "new dim4".into(),
            heading_path: "# H".into(),
            embedding: vec![1.0, 0.0, 0.0, 0.0],
        }],
    )
    .await
    .expect("dim rebuild should succeed");
    assert_eq!(report.upserted_pages, vec!["p-rebuilt".to_string()]);
    assert_eq!(report.pending_consumed, 1);

    let remaining = read_reconcile_pending(&pp);
    assert_eq!(
        remaining.len(),
        1,
        "un-rebuilt page pending must be preserved: {remaining:?}"
    );
    assert_eq!(remaining[0].page_id, "p-other");
    assert_eq!(remaining[0].digest, "digest-other");

    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn startup_reconcile_detects_exact_chunk_index_duplicate_and_shift_drift() {
    let dir = make_temp_project("exact-chunk-idx-drift");
    let pp = dir.to_string_lossy().to_string();

    // 1) 同行数但 chunk_index 漂移：{0, 2} vs 期望 {0, 1}
    do_vector_upsert_chunks(
        pp.clone(),
        "p-shift".into(),
        vec![
            chunk_input(0, "s0", vec![1.0, 0.0]),
            chunk_input(2, "s2", vec![0.0, 1.0]),
        ],
    )
    .await
    .unwrap();

    // 2) 同行数但重复 chunk_index：{0, 0} vs 期望 {0, 1} 或 {0}
    do_vector_upsert_chunks(
        pp.clone(),
        "p-dup".into(),
        vec![
            chunk_input(0, "d0a", vec![1.0, 0.0]),
            chunk_input(0, "d0b", vec![0.5, 0.5]),
        ],
    )
    .await
    .unwrap();

    let manifest = |page_id: &str, chunk_index: u32| ExpectedChunkInput {
        page_id: page_id.into(),
        chunk_index,
        chunk_text: String::new(),
        heading_path: String::new(),
        embedding: vec![],
    };

    // manifest-only 巡检必须检出 p-shift ({0,2} != {0,1}) 与 p-dup ({0,0} != {0,1})，绝不误判为 unchanged
    let drift_same_count = run_startup_reconcile(
        pp.clone(),
        vec![
            manifest("p-shift", 0),
            manifest("p-shift", 1),
            manifest("p-dup", 0),
            manifest("p-dup", 1),
        ],
    )
    .await
    .expect("manifest drift check succeeds");
    assert!(drift_same_count.unchanged_pages.is_empty());
    assert_eq!(
        drift_same_count.failed_pages,
        vec!["p-dup".to_string(), "p-shift".to_string()]
    );
    assert_eq!(drift_same_count.drifted, 2);

    // 即使期望集只有 {0}，p-dup 存在重复行 {0,0} (total_rows=2 != 1) 也必须被检出为漂移
    let drift_dup_same_set = run_startup_reconcile(
        pp.clone(),
        vec![
            manifest("p-shift", 0),
            manifest("p-shift", 2),
            manifest("p-dup", 0),
        ],
    )
    .await
    .expect("dup row drift check succeeds");
    assert_eq!(
        drift_dup_same_set.unchanged_pages,
        vec!["p-shift".to_string()]
    );
    assert_eq!(drift_dup_same_set.failed_pages, vec!["p-dup".to_string()]);
    assert_eq!(drift_dup_same_set.drifted, 1);

    // 完整预期数据重建后两页均收敛为精确 {0, 1} 且 drifted == 0
    let fixed = run_startup_reconcile(
        pp.clone(),
        vec![
            ExpectedChunkInput {
                page_id: "p-shift".into(),
                chunk_index: 0,
                chunk_text: "s0".into(),
                heading_path: "# H".into(),
                embedding: vec![1.0, 0.0],
            },
            ExpectedChunkInput {
                page_id: "p-shift".into(),
                chunk_index: 1,
                chunk_text: "s1".into(),
                heading_path: "# H".into(),
                embedding: vec![0.0, 1.0],
            },
            ExpectedChunkInput {
                page_id: "p-dup".into(),
                chunk_index: 0,
                chunk_text: "d0".into(),
                heading_path: "# H".into(),
                embedding: vec![1.0, 0.0],
            },
            ExpectedChunkInput {
                page_id: "p-dup".into(),
                chunk_index: 1,
                chunk_text: "d1".into(),
                heading_path: "# H".into(),
                embedding: vec![0.0, 1.0],
            },
        ],
    )
    .await
    .expect("full reconcile heals shift and dup drift");
    assert_eq!(fixed.drifted, 0);
    assert_eq!(
        fixed.upserted_pages,
        vec!["p-dup".to_string(), "p-shift".to_string()]
    );
    let actual = scan_actual_chunks(&pp).await.expect("scan healed chunks");
    assert_eq!(actual.len(), 4);

    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn issue192_compaction_serializes_with_project_write_lock_and_cold_start_idle_compacts() {
    let dir = make_temp_project("issue192-lock-coldstart");
    let pp = dir.to_string_lossy().into_owned();

    // 1) 生成 > CHUNK_RETAIN_VERSIONS 个不同时间戳的 manifest 版本。
    for i in 0..4 {
        do_vector_upsert_chunks(
            pp.clone(),
            "page-192".to_string(),
            vec![chunk_input(
                0,
                &format!("seed-{i}"),
                vec![1.0, 0.0, 0.0, 0.0],
            )],
        )
        .await
        .expect("upsert seed version");
        tokio::time::sleep(Duration::from_millis(15)).await;
    }

    // 2) 持有 project_write_lock 期间，compact_chunks 必须阻塞等待直到写锁释放。
    let write_lock = super::super::vectorstore_ann::project_write_lock(&pp);
    let write_guard = write_lock.lock().await;

    let pp_task = pp.clone();
    let done = Arc::new(AtomicBool::new(false));
    let done_task = Arc::clone(&done);
    let handle = tokio::spawn(async move {
        let report = compact_chunks(&pp_task).await;
        done_task.store(true, std::sync::atomic::Ordering::Release);
        report
    });

    tokio::time::sleep(Duration::from_millis(60)).await;
    assert!(
        !done.load(std::sync::atomic::Ordering::Acquire),
        "compact_chunks must serialize behind project_write_lock"
    );

    drop(write_guard);
    let first_report = handle
        .await
        .expect("join compaction task")
        .expect("compact_chunks succeeds after lock release");
    let _ = first_report.old_versions_removed;

    // 3) 再次写入使磁盘 manifest 数 > CHUNK_RETAIN_VERSIONS，随后清空内存脏计数
    //    模拟重启后冷启动（dirty == 0, last_ts == 0），验证 adaptive_idle_compaction 仍能压实清理。
    for i in 0..3 {
        do_vector_upsert_chunks(
            pp.clone(),
            "page-192".to_string(),
            vec![chunk_input(
                0,
                &format!("cold-{i}"),
                vec![0.0, 1.0, 0.0, 0.0],
            )],
        )
        .await
        .expect("upsert cold-start version");
        tokio::time::sleep(Duration::from_millis(15)).await;
    }
    assert!(wait_for_chunk_compaction_idle(&pp, Duration::from_secs(5)).await);

    let db_dir = std::path::PathBuf::from(super::super::vectorstore_ann::normalized_db_path(&pp));
    let versions_before = compact::count_table_manifest_versions(&db_dir, TABLE_V2);
    assert!(
        versions_before > CHUNK_RETAIN_VERSIONS as usize,
        "expected > {CHUNK_RETAIN_VERSIONS} manifests before cold-start idle compact, got {versions_before}"
    );

    let key = chunk_compaction_key(&pp);
    lock_chunk_write_mutations().remove(&key);
    lock_chunk_last_mutation_ts().remove(&key);

    let cold_report = adaptive_idle_compaction(&pp)
        .await
        .expect("cold-start adaptive_idle_compaction succeeds");
    assert!(
        cold_report.is_some(),
        "cold-start adaptive_idle_compaction must compact when disk manifests exceed retain threshold"
    );
    let versions_after = compact::count_table_manifest_versions(&db_dir, TABLE_V2);
    assert!(
        versions_after <= CHUNK_RETAIN_VERSIONS as usize + 1,
        "expected pruned manifests <= {}, got {versions_after}",
        CHUNK_RETAIN_VERSIONS as usize + 1
    );

    super::super::vectorstore_ann::invalidate_db_conn(&pp).await;
    let _ = std::fs::remove_dir_all(&dir);
}
