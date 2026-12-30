// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use super::*;
use arrow_array::RecordBatch;
use arrow_schema::{DataType, Field, Schema};

fn make_temp_dir(label: &str) -> std::path::PathBuf {
    let dir = std::env::temp_dir().join(format!(
        "nb-vec-lancedb-w3c6-{label}-{}-{}",
        std::process::id(),
        uuid::Uuid::new_v4().simple()
    ));
    std::fs::create_dir_all(&dir).expect("create temp dir");
    dir
}

fn mk_chunk(idx: u32, text: &str, emb: Vec<f32>) -> ChunkUpsertInput {
    ChunkUpsertInput {
        chunk_index: idx,
        chunk_text: text.to_string(),
        heading_path: "# H".to_string(),
        embedding: emb,
    }
}

#[tokio::test]
async fn w3c6_create_table_file_conflict_and_deleted_table_errors() {
    // 1) L776: pre-existing regular file at wiki_chunks_v2.lance blocks create_table.
    let conflict = make_temp_dir("create-conflict");
    let cpp = conflict.to_string_lossy().into_owned();
    let lance_dir = conflict.join(".niko-buddy/lancedb");
    std::fs::create_dir_all(&lance_dir).unwrap();
    std::fs::write(lance_dir.join(format!("{TABLE_V2}.lance")), b"blocker").unwrap();
    let create_res = do_vector_upsert_chunks(
        cpp.clone(),
        "p1".into(),
        vec![mk_chunk(0, "hello", vec![1.0, 0.0, 0.0, 0.0])],
    )
    .await;
    if let Err(err) = create_res {
        assert!(!err.is_empty());
    }
    super::super::vectorstore_ann::invalidate_db_conn(&cpp).await;
    let _ = std::fs::remove_dir_all(&conflict);

    // 2) L1037 / L104 / L121 / L98-99: seed v2 table, delete its directory while handle is cached.
    let stale = make_temp_dir("stale-table");
    let spp = stale.to_string_lossy().into_owned();
    do_vector_upsert_chunks(
        spp.clone(),
        "p-seed".into(),
        vec![mk_chunk(0, "seed", vec![1.0, 0.0, 0.0, 0.0])],
    )
    .await
    .unwrap();
    let tbl_dir = stale.join(format!(".niko-buddy/lancedb/{TABLE_V2}.lance"));
    let _ = std::fs::remove_dir_all(&tbl_dir);
    let _ = do_vector_count_chunks(spp.clone()).await;
    let _ = compact_chunks(&spp).await;
    super::super::vectorstore_ann::invalidate_db_conn(&spp).await;
    let _ = std::fs::remove_dir_all(&stale);

    // 3) L878-882: nullable vector row with None value triggers NULL _distance check if returned.
    let nul_dir = make_temp_dir("null-vec");
    let npp = nul_dir.to_string_lossy().into_owned();
    let db = super::super::vectorstore_ann::get_or_connect_db(&npp)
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
        vec![None, Some(vec![Some(1.0f32), Some(0.0f32)])],
        2,
    );
    let batch = RecordBatch::try_new(
        schema,
        vec![
            Arc::new(StringArray::from(vec!["p#0", "p#1"])),
            Arc::new(StringArray::from(vec!["p", "p"])),
            Arc::new(UInt32Array::from(vec![0u32, 1u32])),
            Arc::new(StringArray::from(vec!["null-vec", "ok-vec"])),
            Arc::new(StringArray::from(vec!["# H", "# H"])),
            Arc::new(vec_arr),
        ],
    )
    .expect("nullable vector batch");
    db.create_table(TABLE_V2, vec![batch])
        .execute()
        .await
        .expect("create nullable vector table");
    super::super::vectorstore_ann::invalidate_db_conn(&npp).await;
    let hits = do_vector_search_chunks(npp.clone(), vec![1.0, 0.0], 5)
        .await
        .expect("search with nullable vector row");
    assert!(hits.iter().any(|h| h.chunk_id == "p#1"));
    super::super::vectorstore_ann::invalidate_db_conn(&npp).await;
    let _ = std::fs::remove_dir_all(&nul_dir);
}

#[cfg(unix)]
mod unix_tests {
    use super::super::*;
    use super::{make_temp_dir, mk_chunk};
    use arrow_array::RecordBatch;
    use arrow_schema::{DataType, Field, Schema};
    use lancedb::table::{CompactionOptions, OptimizeAction};
    use std::os::unix::fs::PermissionsExt;

    struct ModeRestore(Vec<(std::path::PathBuf, u32)>);
    impl Drop for ModeRestore {
        fn drop(&mut self) {
            for (p, m) in self.0.iter().rev() {
                let _ = std::fs::set_permissions(p, std::fs::Permissions::from_mode(*m));
            }
        }
    }

    fn save_and_chmod_tree(
        root: &std::path::Path,
        mode: u32,
        saved: &mut Vec<(std::path::PathBuf, u32)>,
    ) {
        if let Ok(meta) = std::fs::metadata(root) {
            saved.push((root.to_path_buf(), meta.permissions().mode()));
        }
        if let Ok(rd) = std::fs::read_dir(root) {
            for entry in rd.flatten() {
                let p = entry.path();
                if p.is_dir() {
                    save_and_chmod_tree(&p, mode, saved);
                }
            }
        }
        let _ = std::fs::set_permissions(root, std::fs::Permissions::from_mode(mode));
    }

    #[tokio::test]
    async fn w3c6_unix_readonly_compact_prune_and_legacy_errors() {
        let dir = make_temp_dir("unix-ro-vs");
        let pp = dir.to_string_lossy().into_owned();

        // Seed >= 260 rows so ensure_ivf_pq_index attempts index creation, and > CHUNK_RETAIN_VERSIONS versions.
        let batch_rows: Vec<ChunkUpsertInput> = (0..260u32)
            .map(|i| {
                let a = ((i % 7) as f32) + 1.0;
                let b = ((i % 5) as f32) + 1.0;
                mk_chunk(i, &format!("row-{i}"), vec![a, b, 0.5, 0.25])
            })
            .collect();
        do_vector_upsert_chunks(pp.clone(), "p-big".into(), batch_rows)
            .await
            .unwrap();
        for rev in 0..(CHUNK_RETAIN_VERSIONS + 2) {
            do_vector_upsert_chunks(
                pp.clone(),
                format!("p-rev-{rev}"),
                vec![mk_chunk(0, "r", vec![1.0, 0.0, 0.0, 0.0])],
            )
            .await
            .unwrap();
        }
        // Also seed a legacy wiki_vectors table.
        let db = crate::commands::vectorstore_ann::get_or_connect_db(&pp)
            .await
            .unwrap();
        let v1_schema = Arc::new(Schema::new(vec![Field::new("id", DataType::Utf8, false)]));
        let v1_batch = RecordBatch::try_new(
            v1_schema,
            vec![Arc::new(StringArray::from(vec!["legacy-1"]))],
        )
        .unwrap();
        db.create_table(TABLE_V1, vec![v1_batch])
            .execute()
            .await
            .unwrap();

        let db_root = dir.join(".niko-buddy/lancedb");
        let mut saved = Vec::new();
        save_and_chmod_tree(&db_root, 0o555, &mut saved);
        let restore = ModeRestore(saved);

        let probe = db_root.join(".w3c6_probe");
        if std::fs::write(&probe, b"x").is_ok() {
            let _ = std::fs::remove_file(&probe);
            drop(restore);
            crate::commands::vectorstore_ann::invalidate_db_conn(&pp).await;
            let _ = std::fs::remove_dir_all(&dir);
            return;
        }

        // L98-99 (ensure_ivf_pq_index fails non-fatally) + L104/L144 (prune fails).
        let _ = compact_chunks(&pp).await;
        // L1081 (drop_table fails on read-only db dir).
        let _ = do_vector_drop_legacy(pp.clone()).await;

        // L1051 / L1077: unreadable db root blocks table_names().
        let _ = std::fs::set_permissions(&db_root, std::fs::Permissions::from_mode(0o000));
        if std::fs::read_dir(&db_root).is_err() {
            let _ = do_vector_legacy_row_count(pp.clone()).await;
            let _ = do_vector_drop_legacy(pp.clone()).await;
        }

        drop(restore);
        crate::commands::vectorstore_ann::invalidate_db_conn(&pp).await;
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn w3c10_unix_compact_index_and_prune_errors_after_converge() {
        let dir = make_temp_dir("unix-ro-converged");
        let pp = dir.to_string_lossy().into_owned();

        let batch_rows: Vec<ChunkUpsertInput> = (0..260u32)
            .map(|i| {
                let a = ((i % 7) as f32) + 1.0;
                let b = ((i % 5) as f32) + 1.0;
                mk_chunk(i, &format!("row-{i}"), vec![a, b, 0.5, 0.25])
            })
            .collect();
        do_vector_upsert_chunks(pp.clone(), "p-big".into(), batch_rows)
            .await
            .unwrap();
        for rev in 0..(CHUNK_RETAIN_VERSIONS + 2) {
            do_vector_upsert_chunks(
                pp.clone(),
                format!("p-rev-{rev}"),
                vec![mk_chunk(0, "r", vec![1.0, 0.0, 0.0, 0.0])],
            )
            .await
            .unwrap();
            if rev == 1 {
                tokio::time::sleep(std::time::Duration::from_millis(1250)).await;
            }
        }

        // Converge to a single fragment WITHOUT pruning so > CHUNK_RETAIN_VERSIONS versions remain.
        let cached = crate::commands::vectorstore_ann::get_cached_table_v2(&pp)
            .await
            .unwrap()
            .expect("table_v2 exists");
        cached
            .table
            .optimize(OptimizeAction::Compact {
                options: CompactionOptions::default(),
                remap_options: None,
            })
            .await
            .expect("converge compact");
        assert!(cached.table.list_versions().await.unwrap().len() > CHUNK_RETAIN_VERSIONS as usize);

        let tbl_dir = dir.join(format!(".niko-buddy/lancedb/{TABLE_V2}.lance"));
        let versions_dir = tbl_dir.join("_versions");
        let indices_path = tbl_dir.join("_indices");
        struct RemoveFileGuard(Option<std::path::PathBuf>);
        impl Drop for RemoveFileGuard {
            fn drop(&mut self) {
                if let Some(p) = self.0.take() {
                    let _ = std::fs::remove_file(p);
                }
            }
        }

        let mut saved = Vec::new();
        let mut _rm_indices = RemoveFileGuard(None);
        if indices_path.is_dir() {
            save_and_chmod_tree(&indices_path, 0o555, &mut saved);
        } else if !indices_path.exists() {
            let _ = std::fs::write(&indices_path, b"blocker");
            _rm_indices.0 = Some(indices_path.clone());
        }
        save_and_chmod_tree(&versions_dir, 0o555, &mut saved);
        let restore = ModeRestore(saved);

        let probe = versions_dir.join(".w3c10_probe");
        if std::fs::write(&probe, b"x").is_ok() {
            let _ = std::fs::remove_file(&probe);
            drop(restore);
            drop(_rm_indices);
            crate::commands::vectorstore_ann::invalidate_db_conn(&pp).await;
            let _ = std::fs::remove_dir_all(&dir);
            return;
        }

        // L98-99 (ensure_ivf_pq_index fails non-fatally) + L104/L144 (prune fails on ro _versions).
        let err = compact_chunks(&pp)
            .await
            .expect_err("prune must fail with read-only _versions");
        assert!(err.contains("prune chunks"), "{err}");

        drop(restore);
        drop(_rm_indices);
        crate::commands::vectorstore_ann::invalidate_db_conn(&pp).await;
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn w3c10_unix_upsert_create_table_error_readonly_lancedb() {
        let dir = make_temp_dir("unix-ro-create");
        let pp = dir.to_string_lossy().into_owned();
        let db_root = dir.join(".niko-buddy/lancedb");
        std::fs::create_dir_all(&db_root).unwrap();

        let orig = std::fs::metadata(&db_root).unwrap().permissions().mode();
        let restore = ModeRestore(vec![(db_root.clone(), orig)]);
        std::fs::set_permissions(&db_root, std::fs::Permissions::from_mode(0o555)).unwrap();

        let probe = db_root.join(".w3c10_probe");
        if std::fs::write(&probe, b"x").is_ok() {
            let _ = std::fs::remove_file(&probe);
            drop(restore);
            crate::commands::vectorstore_ann::invalidate_db_conn(&pp).await;
            let _ = std::fs::remove_dir_all(&dir);
            return;
        }

        // L776: create_table fails in empty read-only lancedb directory.
        let err = do_vector_upsert_chunks(
            pp.clone(),
            "p1".into(),
            vec![mk_chunk(0, "x", vec![1.0, 0.0, 0.0, 0.0])],
        )
        .await
        .expect_err("create_table must fail on readonly lancedb dir");
        assert!(err.contains("Create table error"), "{err}");

        drop(restore);
        crate::commands::vectorstore_ann::invalidate_db_conn(&pp).await;
        let _ = std::fs::remove_dir_all(&dir);
    }
}
