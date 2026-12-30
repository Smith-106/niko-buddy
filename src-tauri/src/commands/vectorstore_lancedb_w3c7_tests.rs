// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use std::path::PathBuf;

use super::*;
use arrow_array::RecordBatch;
use arrow_schema::{DataType, Field, Schema};

struct TempVsDir(PathBuf);

impl TempVsDir {
    fn new(tag: &str) -> Self {
        let dir = std::env::temp_dir().join(format!(
            "nb-vec-lancedb-w3c7-{tag}-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        Self(dir)
    }

    fn path_str(&self) -> String {
        self.0.to_string_lossy().into_owned()
    }
}

impl Drop for TempVsDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

#[tokio::test]
async fn w3c7_search_skips_nan_and_inf_distance_rows() {
    // Targets L886-891: non-finite _distance warning and skip.
    let dir = TempVsDir::new("nonfinite-dist");
    let pp = dir.path_str();
    let db = crate::commands::vectorstore_ann::get_or_connect_db(&pp)
        .await
        .unwrap();
    let vec_field = Arc::new(Field::new("item", DataType::Float32, true));
    let schema = Arc::new(Schema::new(vec![
        Field::new("chunk_id", DataType::Utf8, false),
        Field::new("page_id", DataType::Utf8, false),
        Field::new("chunk_index", DataType::UInt32, false),
        Field::new("chunk_text", DataType::Utf8, false),
        Field::new("heading_path", DataType::Utf8, false),
        Field::new("vector", DataType::FixedSizeList(vec_field, 2), true),
    ]));
    let vec_arr = FixedSizeListArray::from_iter_primitive::<arrow_array::types::Float32Type, _, _>(
        vec![
            Some(vec![Some(f32::NAN), Some(f32::NAN)]),
            Some(vec![Some(f32::INFINITY), Some(f32::NEG_INFINITY)]),
            Some(vec![Some(1.0f32), Some(0.0f32)]),
        ],
        2,
    );
    let batch = RecordBatch::try_new(
        schema,
        vec![
            Arc::new(StringArray::from(vec!["p#0", "p#1", "p#2"])),
            Arc::new(StringArray::from(vec!["p", "p", "p"])),
            Arc::new(UInt32Array::from(vec![0u32, 1u32, 2u32])),
            Arc::new(StringArray::from(vec!["nan", "inf", "ok"])),
            Arc::new(StringArray::from(vec!["# H", "# H", "# H"])),
            Arc::new(vec_arr),
        ],
    )
    .unwrap();
    db.create_table(TABLE_V2, vec![batch])
        .execute()
        .await
        .unwrap();
    crate::commands::vectorstore_ann::invalidate_db_conn(&pp).await;
    let hits = do_vector_search_chunks(pp.clone(), vec![1.0, 0.0], 10)
        .await
        .unwrap();
    assert!(hits.iter().any(|h| h.chunk_id == "p#2"));
    crate::commands::vectorstore_ann::invalidate_db_conn(&pp).await;
}

#[tokio::test]
async fn issue_203_3_concurrent_upsert_and_compact_preserves_all_chunks() {
    let dir = tempfile::tempdir().expect("create tempdir");
    let pp = dir.path().to_string_lossy().into_owned();

    // 先种子化初始分片以创建 v2 表。
    do_vector_upsert_chunks(
        pp.clone(),
        "seed".into(),
        vec![ChunkUpsertInput {
            chunk_index: 0,
            chunk_text: "seed chunk".into(),
            heading_path: "# Seed".into(),
            embedding: vec![1.0, 0.0, 0.0, 0.0],
        }],
    )
    .await
    .expect("seed upsert");

    // 并发执行多批 upsert 与 compact_chunks，验证写锁与压缩协同下零数据丢失。
    let upsert_a = async {
        for i in 0..4 {
            do_vector_upsert_chunks(
                pp.clone(),
                format!("batch-a-{i}"),
                vec![ChunkUpsertInput {
                    chunk_index: 0,
                    chunk_text: format!("alpha payload {i}"),
                    heading_path: "# A".into(),
                    embedding: vec![0.9, 0.1 * (i as f32 + 1.0), 0.0, 0.0],
                }],
            )
            .await?;
        }
        Ok::<(), String>(())
    };
    let upsert_b = async {
        for i in 0..4 {
            do_vector_upsert_chunks(
                pp.clone(),
                format!("batch-b-{i}"),
                vec![ChunkUpsertInput {
                    chunk_index: 0,
                    chunk_text: format!("beta payload {i}"),
                    heading_path: "# B".into(),
                    embedding: vec![0.0, 0.9, 0.1 * (i as f32 + 1.0), 0.0],
                }],
            )
            .await?;
        }
        Ok::<(), String>(())
    };
    let compact_task = compact_chunks(&pp);

    let (res_a, res_b, res_c) = tokio::join!(upsert_a, upsert_b, compact_task);
    res_a.expect("concurrent batch A upserts must succeed");
    res_b.expect("concurrent batch B upserts must succeed");
    res_c.expect("concurrent compact_chunks must succeed");

    let count = do_vector_count_chunks(pp.clone())
        .await
        .expect("count chunks");
    assert_eq!(
        count, 9,
        "seed(1) + batch A(4) + batch B(4) must all survive"
    );

    let hits_a = do_vector_search_chunks(pp.clone(), vec![1.0, 0.0, 0.0, 0.0], 20)
        .await
        .expect("search chunks");
    assert!(hits_a.iter().any(|h| h.chunk_id == "batch-a-0#0"));
    assert!(hits_a.iter().any(|h| h.chunk_id == "batch-b-0#0"));
    crate::commands::vectorstore_ann::invalidate_db_conn(&pp).await;
}

#[tokio::test]
async fn w3c8_compact_prune_and_compaction_flag_eviction() {
    // Targets L106-113 (compaction stats), L146-150 (prune stats), L218-221 (wait timeout), L229-231 (flag retain).
    let dir = TempVsDir::new("w3c8-compact-prune");
    let pp = dir.path_str();
    for rev in 0..(CHUNK_RETAIN_VERSIONS + 3) {
        do_vector_upsert_chunks(
            pp.clone(),
            format!("p-rev-{rev}"),
            vec![ChunkUpsertInput {
                chunk_index: 0,
                chunk_text: format!("rev-{rev}"),
                heading_path: "# H".into(),
                embedding: vec![1.0, 0.0],
            }],
        )
        .await
        .unwrap();
    }
    let report = compact_chunks(&pp).await.expect("compact_chunks");
    let _ = (
        report.fragments_removed,
        report.fragments_added,
        report.bytes_removed,
        report.old_versions_removed,
    );

    let key_prefix = format!("/w3c8-compact-{}", uuid::Uuid::new_v4().simple());
    let key0 = format!("{key_prefix}-0");
    let held_flag = try_acquire_chunk_compaction_flag(&key0).expect("acquire key0");
    let held_guard = ChunkCompactionFlagGuard(held_flag);
    assert!(try_acquire_chunk_compaction_flag(&key0).is_none());
    assert!(!wait_for_chunk_compaction_idle(&key0, Duration::from_millis(25)).await);

    for i in 1..MAX_CHUNK_COMPACTING_ENTRIES {
        let k = format!("{key_prefix}-{i}");
        let f = try_acquire_chunk_compaction_flag(&k).expect("acquire temp flag");
        drop(ChunkCompactionFlagGuard(f));
    }
    let overflow_key = format!("{key_prefix}-overflow");
    let overflow_flag =
        try_acquire_chunk_compaction_flag(&overflow_key).expect("evict idle flags and acquire");
    drop(ChunkCompactionFlagGuard(overflow_flag));

    drop(held_guard);
    assert!(wait_for_chunk_compaction_idle(&key0, Duration::from_millis(50)).await);
    crate::commands::vectorstore_ann::invalidate_db_conn(&pp).await;
}

#[tokio::test]
async fn w3c8_reconcile_mismatch_dim_and_page_reconcile_branches() {
    // Targets L495-500, L582-610, L734-742, L896-903, L941-944.
    let dir = TempVsDir::new("w3c8-reconcile");
    let pp = dir.path_str();

    do_vector_upsert_chunks(
        pp.clone(),
        "p-keep".into(),
        vec![ChunkUpsertInput {
            chunk_index: 0,
            chunk_text: "keep".into(),
            heading_path: "# H".into(),
            embedding: vec![1.0, 0.0],
        }],
    )
    .await
    .unwrap();
    do_vector_upsert_chunks(
        pp.clone(),
        "p-stale".into(),
        vec![ChunkUpsertInput {
            chunk_index: 0,
            chunk_text: "stale".into(),
            heading_path: "# H".into(),
            embedding: vec![0.0, 1.0],
        }],
    )
    .await
    .unwrap();

    // L899-902: Float16 embedding read-back during search.
    let hits = do_vector_search_chunks(pp.clone(), vec![1.0, 0.0], 2)
        .await
        .unwrap();
    assert!(hits
        .iter()
        .any(|h| h.chunk_id == "p-keep#0" && h.embedding.as_ref().map(Vec::len) == Some(2)));

    // L734-742: dim mismatch triggers build_batch_v2_for_spec error and queues reconcile-pending.jsonl.
    let upsert_err = do_vector_upsert_chunks(
        pp.clone(),
        "p-bad-dim".into(),
        vec![ChunkUpsertInput {
            chunk_index: 0,
            chunk_text: "bad".into(),
            heading_path: "# H".into(),
            embedding: vec![1.0, 0.0, 0.0, 0.0],
        }],
    )
    .await
    .expect_err("dim mismatch must fail");
    assert!(!upsert_err.is_empty());

    // L495-500: run_startup_reconcile records failed page when re-provision upsert fails.
    let startup = run_startup_reconcile(
        pp.clone(),
        vec![
            ExpectedChunkInput {
                page_id: "p-keep".into(),
                chunk_index: 0,
                chunk_text: "keep".into(),
                heading_path: "# H".into(),
                embedding: vec![1.0, 0.0],
            },
            ExpectedChunkInput {
                page_id: "p-mismatch".into(),
                chunk_index: 0,
                chunk_text: "mismatch".into(),
                heading_path: "# H".into(),
                embedding: vec![1.0, 0.0, 0.0, 0.0],
            },
        ],
    )
    .await
    .unwrap();
    assert!(startup.failed_pages.iter().any(|p| p == "p-mismatch"));

    // L582-583: read-only page reconcile (prune_stale = false).
    let r_ro = run_page_reconcile(
        pp.clone(),
        vec!["p-keep".into(), "p-missing".into()],
        Some(false),
    )
    .await
    .unwrap();
    assert_eq!(r_ro.drifted, 1);

    // Seed p-stale again so we test both no-op prune (L608-610) and active prune (L584-607).
    do_vector_upsert_chunks(
        pp.clone(),
        "p-stale".into(),
        vec![ChunkUpsertInput {
            chunk_index: 0,
            chunk_text: "stale2".into(),
            heading_path: "# H".into(),
            embedding: vec![0.0, 1.0],
        }],
    )
    .await
    .unwrap();
    let r_noop = run_page_reconcile(
        pp.clone(),
        vec!["p-keep".into(), "p-stale".into(), "p-missing".into()],
        Some(true),
    )
    .await
    .unwrap();
    assert!(r_noop.deleted_pages.is_empty());
    assert_eq!(r_noop.drifted, 1);

    let r_prune = run_page_reconcile(
        pp.clone(),
        vec!["p-keep".into(), "p-missing".into()],
        Some(true),
    )
    .await
    .unwrap();
    assert!(r_prune.deleted_pages.iter().any(|p| p == "p-stale"));
    assert_eq!(r_prune.drifted, 1);

    // L941-944: invalid page_id skipped by batch delete.
    let (deleted, failed) = do_vector_delete_pages_batch(&pp, &["bad'page".into()]).await;
    assert!(deleted.is_empty());
    assert_eq!(failed, vec!["bad'page".to_string()]);

    crate::commands::vectorstore_ann::invalidate_db_conn(&pp).await;
}

#[cfg(unix)]
mod unix_tests {
    use super::super::*;
    use super::TempVsDir;
    use std::os::unix::fs::PermissionsExt;
    use std::path::PathBuf;

    struct RestoreMode(PathBuf, u32);
    impl Drop for RestoreMode {
        fn drop(&mut self) {
            let _ = std::fs::set_permissions(&self.0, std::fs::Permissions::from_mode(self.1));
        }
    }

    #[tokio::test]
    async fn w3c7_unix_reconcile_pending_rewrite_failure_is_non_fatal() {
        // Targets L520 (run_startup_reconcile) and L578 (run_page_reconcile).
        let dir = TempVsDir::new("unix-pending-ro");
        let pp = dir.path_str();

        do_vector_upsert_chunks(
            pp.clone(),
            "p-stale".into(),
            vec![ChunkUpsertInput {
                chunk_index: 0,
                chunk_text: "old".into(),
                heading_path: "# H".into(),
                embedding: vec![1.0, 0.0],
            }],
        )
        .await
        .unwrap();
        do_vector_upsert_chunks(
            pp.clone(),
            "p-keep".into(),
            vec![ChunkUpsertInput {
                chunk_index: 0,
                chunk_text: "keep".into(),
                heading_path: "# H".into(),
                embedding: vec![0.0, 1.0],
            }],
        )
        .await
        .unwrap();

        let pending_file = dir.0.join(".novel/vector-index/reconcile-pending.jsonl");
        let pending_dir = pending_file.parent().unwrap().to_path_buf();
        std::fs::create_dir_all(&pending_dir).unwrap();
        let line1 = serde_json::json!({
            "page_id": "p-stale",
            "digest": "d-stale",
            "ts": "2026-12-21T00:00:00Z"
        });
        let line2 = serde_json::json!({
            "page_id": "p-keep",
            "digest": "d-keep",
            "ts": "2026-12-21T00:00:00Z"
        });
        std::fs::write(&pending_file, format!("{line1}\n{line2}\n")).unwrap();

        let orig_mode = std::fs::metadata(&pending_dir)
            .unwrap()
            .permissions()
            .mode();
        let guard = RestoreMode(pending_dir.clone(), orig_mode);
        std::fs::set_permissions(&pending_dir, std::fs::Permissions::from_mode(0o555)).unwrap();

        let probe = pending_dir.join(".w3c7_probe");
        if std::fs::write(&probe, b"x").is_ok() {
            let _ = std::fs::remove_file(&probe);
            drop(guard);
            crate::commands::vectorstore_ann::invalidate_db_conn(&pp).await;
            return;
        }

        // L520: startup reconcile reads pending, deletes p-stale, upserts p-new, fails rewrite non-fatally.
        let r1 = run_startup_reconcile(
            pp.clone(),
            vec![
                ExpectedChunkInput {
                    page_id: "p-new".into(),
                    chunk_index: 0,
                    chunk_text: "new".into(),
                    heading_path: "# N".into(),
                    embedding: vec![1.0, 0.0],
                },
                ExpectedChunkInput {
                    page_id: "p-keep".into(),
                    chunk_index: 0,
                    chunk_text: "keep".into(),
                    heading_path: "# H".into(),
                    embedding: vec![0.0, 1.0],
                },
            ],
        )
        .await
        .unwrap();
        assert_eq!(r1.pending_consumed, 0);

        // L578: page reconcile reads pending, deletes p-keep, fails rewrite non-fatally.
        let r2 = run_page_reconcile(pp.clone(), vec!["p-new".into()], Some(true))
            .await
            .unwrap();
        assert_eq!(r2.pending_consumed, 0);

        drop(guard);
        crate::commands::vectorstore_ann::invalidate_db_conn(&pp).await;
    }

    struct ModeRestoreVec(Vec<(PathBuf, u32)>);
    impl Drop for ModeRestoreVec {
        fn drop(&mut self) {
            for (p, m) in &self.0 {
                let _ = std::fs::set_permissions(p, std::fs::Permissions::from_mode(*m));
            }
        }
    }

    fn save_and_chmod_dirs(root: &std::path::Path, mode: u32, saved: &mut Vec<(PathBuf, u32)>) {
        if let Ok(meta) = std::fs::metadata(root) {
            saved.push((root.to_path_buf(), meta.permissions().mode()));
        }
        if let Ok(rd) = std::fs::read_dir(root) {
            for entry in rd.flatten() {
                let p = entry.path();
                if p.is_dir() {
                    save_and_chmod_dirs(&p, mode, saved);
                }
            }
        }
        let _ = std::fs::set_permissions(root, std::fs::Permissions::from_mode(mode));
    }

    #[tokio::test]
    async fn w3c8_unix_readonly_table_triggers_delete_fallback_and_upsert_error() {
        // Targets L584-607 (failed_pages branch), L749-752 (upsert delete error),
        // L978-994 (batch delete fallback), and L1018 (per-page delete error).
        let dir = TempVsDir::new("w3c8-unix-ro-tbl");
        let pp = dir.path_str();

        do_vector_upsert_chunks(
            pp.clone(),
            "p-a".into(),
            vec![ChunkUpsertInput {
                chunk_index: 0,
                chunk_text: "a".into(),
                heading_path: "# H".into(),
                embedding: vec![1.0, 0.0],
            }],
        )
        .await
        .unwrap();
        do_vector_upsert_chunks(
            pp.clone(),
            "p-b".into(),
            vec![ChunkUpsertInput {
                chunk_index: 0,
                chunk_text: "b".into(),
                heading_path: "# H".into(),
                embedding: vec![0.0, 1.0],
            }],
        )
        .await
        .unwrap();

        let tbl_dir = dir.0.join(format!(".niko-buddy/lancedb/{TABLE_V2}.lance"));
        let mut saved = Vec::new();
        save_and_chmod_dirs(&tbl_dir, 0o555, &mut saved);
        let restore = ModeRestoreVec(saved);

        let probe = tbl_dir.join(".w3c8_probe");
        if std::fs::write(&probe, b"x").is_ok() {
            let _ = std::fs::remove_file(&probe);
            drop(restore);
            crate::commands::vectorstore_ann::invalidate_db_conn(&pp).await;
            return;
        }

        // L749-752: upsert delete fails on read-only table dir.
        let upsert_err = do_vector_upsert_chunks(
            pp.clone(),
            "p-a".into(),
            vec![ChunkUpsertInput {
                chunk_index: 0,
                chunk_text: "a2".into(),
                heading_path: "# H".into(),
                embedding: vec![1.0, 0.0],
            }],
        )
        .await
        .expect_err("upsert delete must fail on readonly table dir");
        assert!(!upsert_err.is_empty());

        // L978-994 & L1018: batch delete fails and falls back to per-page delete which also fails.
        let (deleted, failed) =
            do_vector_delete_pages_batch(&pp, &["p-a".into(), "p-b".into()]).await;
        assert!(deleted.is_empty());
        assert_eq!(failed.len(), 2);

        // L584-607: run_page_reconcile handles non-empty failed_pages and remaining.contains(p).
        let rec = run_page_reconcile(pp.clone(), vec!["p-missing".into()], Some(true))
            .await
            .unwrap();
        assert!(!rec.failed_pages.is_empty());
        assert!(rec.drifted >= 1);

        drop(restore);
        crate::commands::vectorstore_ann::invalidate_db_conn(&pp).await;
    }
}
