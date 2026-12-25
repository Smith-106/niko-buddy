use super::*;

fn tmp_dir(tag: &str) -> std::path::PathBuf {
    use std::sync::atomic::{AtomicU64, Ordering};
    static COUNTER: AtomicU64 = AtomicU64::new(0);
    let ts = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    let id = COUNTER.fetch_add(1, Ordering::SeqCst);
    let p = std::env::temp_dir().join(format!("vs-reconcile-{tag}-{ts}-{id}"));
    std::fs::create_dir_all(&p).unwrap();
    p
}

#[test]
fn concurrent_pending_appends_updates_and_reads_never_lose_or_corrupt_entries() {
    let dir = tmp_dir("stress");
    let pp = dir.to_string_lossy().to_string();
    let pp_slash = pp.replace('\\', "/");
    let pp_backslash = pp.replace('/', "\\");

    // 预置将被部分并发清理的条目
    write_reconcile_pending(
        &pp,
        &[
            ReconcilePendingEntry {
                page_id: "seed-consume".into(),
                digest: "d-seed-consume".into(),
                ts: "2026-01-01T00:00:00Z".into(),
            },
            ReconcilePendingEntry {
                page_id: "seed-keep".into(),
                digest: "d-seed-keep".into(),
                ts: "2026-01-01T00:00:00Z".into(),
            },
        ],
    )
    .unwrap();

    let barrier = Arc::new(std::sync::Barrier::new(10));
    let mut handles = Vec::new();

    // 6 个写入线程（交替使用正反斜杠与大小写混合路径，验证项目级锁键归并）
    for t in 0..6usize {
        let b = Arc::clone(&barrier);
        let p_variant = if t % 2 == 0 {
            format!("{pp_slash}/")
        } else if cfg!(windows) {
            pp_backslash.to_uppercase()
        } else {
            pp_backslash.clone()
        };
        handles.push(std::thread::spawn(move || {
            b.wait();
            for k in 0..15usize {
                let page_id = format!("page-{t}-{k}");
                let digest = format!("digest-{t}-{k}");
                append_reconcile_pending(&p_variant, &page_id, &digest);
                // 重复幂等追加
                append_reconcile_pending(&p_variant, &page_id, &digest);
            }
        }));
    }

    // 2 个清理线程（仅移除 seed-consume，绝不丢并发写入条目）
    for _ in 0..2 {
        let b = Arc::clone(&barrier);
        let p_clone = pp.clone();
        handles.push(std::thread::spawn(move || {
            b.wait();
            for _ in 0..10 {
                update_reconcile_pending(&p_clone, |entries| {
                    entries.retain(|e| e.page_id != "seed-consume");
                    Ok(())
                })
                .unwrap();
            }
        }));
    }

    // 2 个并发读取线程，校验任意时刻文件均可完整解析
    for _ in 0..2 {
        let b = Arc::clone(&barrier);
        let p_clone = pp.clone();
        handles.push(std::thread::spawn(move || {
            b.wait();
            for _ in 0..25 {
                let raw_path = reconcile_pending_path(&p_clone);
                if let Ok(text) = std::fs::read_to_string(&raw_path) {
                    for line in text.lines() {
                        assert!(
                            serde_json::from_str::<ReconcilePendingEntry>(line).is_ok(),
                            "pending file line must always be valid JSON: {line}"
                        );
                    }
                }
                let _ = read_reconcile_pending(&p_clone);
            }
        }));
    }

    for h in handles {
        h.join().unwrap();
    }

    let final_entries = read_reconcile_pending(&pp);
    assert_eq!(final_entries.len(), 6 * 15 + 1);
    assert!(!final_entries.iter().any(|e| e.page_id == "seed-consume"));
    assert!(final_entries.iter().any(|e| e.page_id == "seed-keep"));
    for t in 0..6usize {
        for k in 0..15usize {
            let page_id = format!("page-{t}-{k}");
            let digest = format!("digest-{t}-{k}");
            assert_eq!(
                final_entries
                    .iter()
                    .filter(|e| e.page_id == page_id && e.digest == digest)
                    .count(),
                1
            );
        }
    }
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn pending_queue_handles_malformed_lines_dir_conflicts_and_errors() {
    // 1) Blank + malformed JSON lines are skipped gracefully.
    let dir = tmp_dir("malformed");
    let pp = dir.to_string_lossy().to_string();
    let pending_path = std::path::PathBuf::from(reconcile_pending_path(&pp));
    std::fs::create_dir_all(pending_path.parent().unwrap()).unwrap();
    std::fs::write(
        &pending_path,
        "\n   \n{not-json}\n{\"page_id\":\"p1\",\"digest\":\"d1\",\"ts\":\"t1\"}\n",
    )
    .unwrap();
    let entries = read_reconcile_pending(&pp);
    assert_eq!(entries.len(), 1);
    assert_eq!(entries[0].page_id, "p1");

    // 2) update_reconcile_pending propagates callback errors without overwriting.
    let cb_err = update_reconcile_pending(&pp, |_| Err::<(), String>("boom".into()))
        .expect_err("callback error must propagate");
    assert_eq!(cb_err, "boom");
    assert_eq!(read_reconcile_pending(&pp).len(), 1);

    // 3) Pending path is a directory -> read logs warning & returns empty; empty write fails remove; append logs non-fatal warning.
    let dir_conflict = tmp_dir("dir-conflict");
    let pp_dir = dir_conflict.to_string_lossy().to_string();
    let bad_file = std::path::PathBuf::from(reconcile_pending_path(&pp_dir));
    std::fs::create_dir_all(&bad_file).unwrap();
    assert!(read_reconcile_pending(&pp_dir).is_empty());
    let rm_err = write_reconcile_pending(&pp_dir, &[]).expect_err("remove dir as file fails");
    assert!(rm_err.contains("remove pending file"), "got: {rm_err}");
    append_reconcile_pending(&pp_dir, "px", "dx");

    // 4) Parent path blocked by a regular file -> create_dir_all fails.
    let blocked = tmp_dir("parent-blocked");
    let pp_blk = blocked.to_string_lossy().to_string();
    let novel_file = blocked.join(".novel");
    std::fs::write(&novel_file, b"blocker").unwrap();
    let mk_err = write_reconcile_pending(
        &pp_blk,
        &[ReconcilePendingEntry {
            page_id: "p2".into(),
            digest: "d2".into(),
            ts: "t2".into(),
        }],
    )
    .expect_err("blocked parent dir must fail");
    assert!(
        mk_err.contains("create pending dir") || mk_err.contains("failed"),
        "got: {mk_err}"
    );

    let _ = std::fs::remove_dir_all(&dir);
    let _ = std::fs::remove_dir_all(&dir_conflict);
    let _ = std::fs::remove_dir_all(&blocked);
}

#[test]
fn collect_actual_chunk_batch_rejects_missing_columns_and_empty_page_scans() {
    use arrow_schema::{DataType, Field, Schema};
    let schema_empty = Arc::new(Schema::new(vec![Field::new(
        "other",
        DataType::Utf8,
        false,
    )]));
    let batch_no_pid =
        RecordBatch::try_new(schema_empty, vec![Arc::new(StringArray::from(vec!["x"]))]).unwrap();
    let mut out = Vec::new();
    assert_eq!(
        collect_actual_chunk_batch(&batch_no_pid, &mut out).unwrap_err(),
        "Missing page_id column"
    );

    let schema_no_idx = Arc::new(Schema::new(vec![Field::new(
        "page_id",
        DataType::Utf8,
        false,
    )]));
    let batch_no_idx =
        RecordBatch::try_new(schema_no_idx, vec![Arc::new(StringArray::from(vec!["p1"]))]).unwrap();
    assert_eq!(
        collect_actual_chunk_batch(&batch_no_idx, &mut out).unwrap_err(),
        "Missing chunk_index column"
    );

    let dir = tmp_dir("empty-scans");
    let pp = dir.to_string_lossy().to_string();
    tauri::async_runtime::block_on(async {
        assert!(scan_existing_page_ids_for_pages(&pp, &[])
            .await
            .unwrap()
            .is_empty());
        assert!(scan_actual_chunks_for_pages(&pp, &[])
            .await
            .unwrap()
            .is_empty());
        assert!(scan_existing_page_ids_for_pages(&pp, &["p1".into()])
            .await
            .unwrap()
            .is_empty());
        assert!(scan_actual_chunks_for_pages(&pp, &["p1".into()])
            .await
            .unwrap()
            .is_empty());
    });
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn w3c_reconcile_missing_cols_and_empty_remove() {
    use arrow_schema::{DataType, Field, Schema};

    // 1. Empty write on absent pending file returns Ok(()), and missing table scan returns empty.
    let empty_dir = tmp_dir("w3c-empty");
    let empty_pp = empty_dir.to_string_lossy().into_owned();
    assert!(write_reconcile_pending(&empty_pp, &[]).is_ok());
    assert!(scan_actual_chunks(&empty_pp).await.unwrap().is_empty());

    // 2. wiki_chunks_v2 with only unrelated column triggers scan errors across all scan helpers.
    let bad_dir = tmp_dir("w3c-bad-cols");
    let bad_pp = bad_dir.to_string_lossy().into_owned();
    let db = super::super::vectorstore_ann::get_or_connect_db(&bad_pp)
        .await
        .unwrap();
    let schema = Arc::new(Schema::new(vec![Field::new(
        "other",
        DataType::Utf8,
        false,
    )]));
    let batch = RecordBatch::try_new(schema, vec![Arc::new(StringArray::from(vec!["x"]))]).unwrap();
    db.create_table(super::super::vectorstore_lancedb::TABLE_V2, vec![batch])
        .execute()
        .await
        .unwrap();
    super::super::vectorstore_ann::invalidate_db_conn(&bad_pp).await;

    let table = open_table_v2_if_exists(&bad_pp, crate::fs_scope::Access::Read)
        .await
        .unwrap()
        .expect("table should exist");
    assert!(scan_table_page_counts(&table).await.is_err());
    assert!(scan_distinct_page_ids(&bad_pp).await.is_err());
    assert!(scan_existing_page_ids_for_pages(&bad_pp, &["p1".into()])
        .await
        .is_err());
    assert!(scan_actual_chunks(&bad_pp).await.is_err());
    assert!(scan_actual_chunks_for_pages(&bad_pp, &["p1".into()])
        .await
        .is_err());
    assert!(build_startup_reconcile_workset(
        &bad_pp,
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

    let _ = std::fs::remove_dir_all(&empty_dir);
    let _ = std::fs::remove_dir_all(&bad_dir);
}

#[tokio::test]
async fn w3c4_update_reconcile_pending_async_and_blocked_parent_error() {
    let ok_dir = tmp_dir("w3c4-ok");
    let ok_pp = ok_dir.to_string_lossy().into_owned();
    let added = update_reconcile_pending_async(ok_pp.clone(), |entries| {
        entries.push(ReconcilePendingEntry {
            page_id: "p-async".into(),
            digest: "d-async".into(),
            ts: "2026-01-01T00:00:00Z".into(),
        });
        Ok(entries.len())
    })
    .await
    .expect("async update ok");
    assert_eq!(added, 1);

    let err_dir = tmp_dir("w3c4-blocked");
    let err_pp = err_dir.to_string_lossy().into_owned();
    std::fs::write(err_dir.join(".novel"), b"blocker").unwrap();
    let err = update_reconcile_pending_async(err_pp, |entries| {
        entries.push(ReconcilePendingEntry {
            page_id: "p-blk".into(),
            digest: "d-blk".into(),
            ts: "2026-01-01T00:00:00Z".into(),
        });
        Ok(())
    })
    .await
    .expect_err("blocked parent must fail update_reconcile_pending_async");
    assert!(
        err.contains("create pending dir") || err.contains("failed"),
        "got: {err}"
    );

    let _ = std::fs::remove_dir_all(&ok_dir);
    let _ = std::fs::remove_dir_all(&err_dir);
}

#[test]
fn expected_chunk_input_serde_defaults_and_manifest_only_detection() {
    let manifest: ExpectedChunkInput =
        serde_json::from_str(r#"{"page_id":"p1","chunk_index":2}"#).expect("manifest json");
    assert_eq!(manifest.page_id, "p1");
    assert_eq!(manifest.chunk_index, 2);
    assert!(manifest.chunk_text.is_empty());
    assert!(manifest.heading_path.is_empty());
    assert!(manifest.embedding.is_empty());

    let full = ExpectedChunkInput {
        page_id: "p1".into(),
        chunk_index: 0,
        chunk_text: "body".into(),
        heading_path: "# H".into(),
        embedding: vec![0.5, 0.5],
    };

    assert!(!is_manifest_only_chunk_set(&[]));
    assert!(!is_manifest_only_chunk_set(&[&full]));
    assert!(is_manifest_only_chunk_set(&[&manifest]));
    assert!(is_manifest_only_chunk_set(&[&full, &manifest]));
}

#[tokio::test]
async fn w4_workset_and_drift_detect_index_mismatch_and_duplicate_rows() {
    use arrow_array::UInt32Array;
    use arrow_schema::{DataType, Field, Schema};

    let dir = tmp_dir("w4-dup-idx");
    let pp = dir.to_string_lossy().into_owned();
    let db = super::super::vectorstore_ann::get_or_connect_db(&pp)
        .await
        .unwrap();
    let schema = Arc::new(Schema::new(vec![
        Field::new("page_id", DataType::Utf8, false),
        Field::new("chunk_index", DataType::UInt32, false),
    ]));
    // p_ok: [0], p_mismatch: [1] (expected [0]), p_dup: [0, 0] (expected [0]), p_extra: [0] (unexpected -> delete)
    let batch = RecordBatch::try_new(
        schema,
        vec![
            Arc::new(StringArray::from(vec![
                "p_ok",
                "p_mismatch",
                "p_dup",
                "p_dup",
                "p_extra",
            ])),
            Arc::new(UInt32Array::from(vec![0u32, 1, 0, 0, 0])),
        ],
    )
    .unwrap();
    db.create_table(super::super::vectorstore_lancedb::TABLE_V2, vec![batch])
        .execute()
        .await
        .unwrap();
    super::super::vectorstore_ann::invalidate_db_conn(&pp).await;

    let mk = |page_id: &str, chunk_index: u32| ExpectedChunkInput {
        page_id: page_id.to_string(),
        chunk_index,
        chunk_text: "body".into(),
        heading_path: "# H".into(),
        embedding: vec![1.0, 0.0],
    };
    let workset = build_startup_reconcile_workset(
        &pp,
        vec![
            mk("p_ok", 0),
            mk("p_mismatch", 0),
            mk("p_dup", 0),
            mk("p_missing", 0),
        ],
    )
    .await
    .expect("workset ok");
    assert!(workset.unchanged_pages.contains(&"p_ok".to_string()));
    assert!(workset.deletes.contains(&"p_extra".to_string()));
    assert!(workset.re_provision_pages.contains("p_mismatch"));
    assert!(workset.re_provision_pages.contains("p_dup"));
    assert!(workset.re_provision_pages.contains("p_missing"));

    let expected_ids = vec![
        ExpectedChunk {
            page_id: "p_dup".into(),
            chunk_index: 0,
        },
        ExpectedChunk {
            page_id: "p_ok".into(),
            chunk_index: 0,
        },
    ];
    let affected = vec!["p_dup".to_string(), "p_ok".to_string()];
    let drifted = measure_post_reconcile_drift(&pp, expected_ids, &affected)
        .await
        .expect("drift check ok");
    assert!(
        drifted.contains("p_dup"),
        "duplicate chunk row must be flagged drifted"
    );
    assert!(!drifted.contains("p_ok"));

    let _ = std::fs::remove_dir_all(&dir);
}
