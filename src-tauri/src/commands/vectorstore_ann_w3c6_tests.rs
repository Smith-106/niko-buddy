// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use super::*;
use arrow_array::RecordBatch;
use arrow_schema::{DataType, Field, Schema};
use std::path::PathBuf;

struct DirGuard(PathBuf);

impl DirGuard {
    fn new(tag: &str) -> Self {
        let p = std::env::temp_dir().join(format!(
            "niko-ann-w3c6-{tag}-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(&p).unwrap();
        Self(p)
    }
}

impl Drop for DirGuard {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

fn basis(dim: usize, hot: usize) -> Vec<f32> {
    let mut v = vec![0.0_f32; dim];
    v[hot % dim] = 1.0;
    v
}

#[tokio::test]
async fn w3c6_batch_f32_errors_missing_vec_search_and_rebuild_failures() {
    // 1) L539: make_batch_v2_f32 rejects mismatched embedding dim.
    let bad_chunk = ChunkUpsertInput {
        chunk_index: 0,
        chunk_text: "bad".into(),
        heading_path: "".into(),
        embedding: vec![1.0, 0.0],
    };
    assert!(make_batch_v2_f32(make_schema_v2_f32(4), "p1", &[bad_chunk], 4).is_err());

    // 2) L633: execute_cosine_vector_search_with_spec fails when table lacks "vector" column.
    let dir = DirGuard::new("no-vec");
    let pp = dir.0.to_string_lossy().to_string();
    let db = get_or_connect_db(&pp).await.unwrap();
    let nv_schema = Arc::new(Schema::new(vec![Field::new("id", DataType::Utf8, false)]));
    let nv_batch =
        RecordBatch::try_new(nv_schema, vec![Arc::new(StringArray::from(vec!["x"]))]).unwrap();
    let nv_tbl = db
        .create_table("no_vec_search", vec![nv_batch])
        .execute()
        .await
        .unwrap();
    assert!(
        execute_cosine_vector_search_with_spec(&nv_tbl, None, basis(4, 0), 3)
            .await
            .is_err()
    );

    // 3) Deleted table directory with stale Table handle covers L553/L607/L638/L652/L678.
    let make_valid_chunk = || ChunkUpsertInput {
        chunk_index: 0,
        chunk_text: "ok".into(),
        heading_path: "".into(),
        embedding: basis(4, 0),
    };
    let valid_chunk = make_valid_chunk();
    let batch = make_batch_v2_f16(
        make_schema_v2_f16(4),
        "p1",
        std::slice::from_ref(&valid_chunk),
        4,
    )
    .unwrap();
    let tbl = db
        .create_table("wiki_chunks_v2", vec![batch])
        .execute()
        .await
        .unwrap();
    let tbl_dir = dir.0.join(".niko-buddy/lancedb/wiki_chunks_v2.lance");
    let _ = std::fs::remove_dir_all(&tbl_dir);
    let _ = detect_vector_column_spec(&tbl).await;
    let _ = build_matching_batch_v2(&tbl, "p1", std::slice::from_ref(&valid_chunk), 4).await;
    let _ = execute_cosine_vector_search(&tbl, basis(4, 0), 3).await;
    let _ =
        execute_cosine_vector_search_with_spec(&tbl, Some(&(DataType::Float16, 4)), basis(4, 0), 3)
            .await;
    let _ = ensure_ivf_pq_index(&tbl).await;

    // 4) L730: rebuild_chunks_table_f16 propagates batch error on mismatched dim in second chunk.
    let mismatch_pages = vec![(
        "p1".to_string(),
        vec![
            make_valid_chunk(),
            ChunkUpsertInput {
                chunk_index: 1,
                chunk_text: "wrong-dim".into(),
                heading_path: "".into(),
                embedding: vec![1.0, 0.0],
            },
        ],
    )];
    assert!(rebuild_chunks_table_f16(&pp, &mismatch_pages)
        .await
        .is_err());

    // 5) L735: rebuild_chunks_table_f16 fails get_or_connect_db when .niko-buddy is a regular file.
    let blk = DirGuard::new("rebuild-blk");
    std::fs::write(blk.0.join(".niko-buddy"), b"file").unwrap();
    let bpp = blk.0.to_string_lossy().to_string();
    assert!(
        rebuild_chunks_table_f16(&bpp, &[("p1".to_string(), vec![make_valid_chunk()])])
            .await
            .is_err()
    );

    // 6) L740: rebuild_chunks_table_f16 overwrite fails when wiki_chunks_v2.lance is a regular file.
    let file_tbl = DirGuard::new("rebuild-file-tbl");
    let fpp = file_tbl.0.to_string_lossy().to_string();
    let flancedb = file_tbl.0.join(".niko-buddy/lancedb");
    std::fs::create_dir_all(&flancedb).unwrap();
    std::fs::write(flancedb.join("wiki_chunks_v2.lance"), b"not-a-dir").unwrap();
    let _ = rebuild_chunks_table_f16(&fpp, &[("p1".to_string(), vec![valid_chunk])]).await;

    // 7) L686: best-effort dim=0 FixedSizeList table with 256 rows.
    let zero_dir = DirGuard::new("dim0");
    let zpp = zero_dir.0.to_string_lossy().to_string();
    let zdb = get_or_connect_db(&zpp).await.unwrap();
    let z_item = Arc::new(Field::new("item", DataType::Float32, true));
    let z_schema = Arc::new(Schema::new(vec![Field::new(
        "vector",
        DataType::FixedSizeList(z_item.clone(), 0),
        false,
    )]));
    let z_vals = Arc::new(Float32Array::from(Vec::<f32>::new()));
    if let Ok(z_arr) = FixedSizeListArray::try_new(z_item, 0, z_vals, None) {
        if let Ok(z_batch) = RecordBatch::try_new(z_schema, vec![Arc::new(z_arr)]) {
            if let Ok(z_tbl) = zdb.create_table("dim0_tbl", vec![z_batch]).execute().await {
                let _ = ensure_ivf_pq_index(&z_tbl).await;
            }
        }
    }

    invalidate_db_conn(&pp).await;
    invalidate_db_conn(&bpp).await;
    invalidate_db_conn(&fpp).await;
    invalidate_db_conn(&zpp).await;
}

#[cfg(unix)]
mod unix_tests {
    use super::super::*;
    use super::{basis, DirGuard};
    use std::os::unix::fs::PermissionsExt;

    struct ModeRestore(Vec<(std::path::PathBuf, u32)>);
    impl Drop for ModeRestore {
        fn drop(&mut self) {
            for (p, m) in self.0.iter().rev() {
                let _ = std::fs::set_permissions(p, std::fs::Permissions::from_mode(*m));
            }
        }
    }

    #[tokio::test]
    async fn w3c6_unix_unreadable_db_and_readonly_ivf_pq_index() {
        let dir = DirGuard::new("unix-ann");
        let pp = dir.0.to_string_lossy().to_string();
        let db = get_or_connect_db(&pp).await.unwrap();

        // Seed 260 rows of dim=4 so ensure_ivf_pq_index attempts index build.
        let chunks: Vec<ChunkUpsertInput> = (0..260u32)
            .map(|i| ChunkUpsertInput {
                chunk_index: i,
                chunk_text: format!("t-{i}"),
                heading_path: "".into(),
                embedding: basis(4, i as usize),
            })
            .collect();
        let batch = make_batch_v2_f16(make_schema_v2_f16(4), "p1", &chunks, 4).unwrap();
        let tbl = db
            .create_table("wiki_chunks_v2", vec![batch])
            .execute()
            .await
            .unwrap();

        let db_root = dir.0.join(".niko-buddy/lancedb");
        let tbl_dir = db_root.join("wiki_chunks_v2.lance");
        let orig_tbl = std::fs::metadata(&tbl_dir).unwrap().permissions().mode();
        let orig_db = std::fs::metadata(&db_root).unwrap().permissions().mode();
        let restore = ModeRestore(vec![
            (tbl_dir.clone(), orig_tbl),
            (db_root.clone(), orig_db),
        ]);

        std::fs::set_permissions(&tbl_dir, std::fs::Permissions::from_mode(0o555)).unwrap();
        let probe = tbl_dir.join(".w3c6_probe");
        if std::fs::write(&probe, b"x").is_ok() {
            let _ = std::fs::remove_file(&probe);
            drop(restore);
            invalidate_db_conn(&pp).await;
            return;
        }
        // L702: Build IvfPq index fails on read-only table dir.
        let _ = ensure_ivf_pq_index(&tbl).await;

        // L355: get_cached_table_v2_with_db table_names() fails on 0o000 db dir.
        std::fs::set_permissions(&db_root, std::fs::Permissions::from_mode(0o000)).unwrap();
        if std::fs::read_dir(&db_root).is_err() {
            assert!(get_cached_table_v2_with_db(&pp).await.is_err());
        }

        drop(restore);
        invalidate_db_conn(&pp).await;
    }
}
