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

#[tokio::test]
async fn w3c8_cache_state_eviction_lru_normalize_epoch_and_specs() {
    // 1) L70-83: DbConnCacheState::record_invalidation evicts lowest epoch at capacity.
    let mut state = DbConnCacheState::default();
    for i in 0..MAX_DB_CONN_INVALIDATION_EPOCHS {
        state.record_invalidation(format!("k-{i}"), (i + 1) as u64);
    }
    // Updating an existing key must not evict or bump min_untracked_epoch.
    state.record_invalidation(
        format!("k-{}", MAX_DB_CONN_INVALIDATION_EPOCHS - 1),
        (MAX_DB_CONN_INVALIDATION_EPOCHS + 1) as u64,
    );
    assert_eq!(
        state.invalidated_epochs.len(),
        MAX_DB_CONN_INVALIDATION_EPOCHS
    );
    assert_eq!(state.min_untracked_epoch, 0);
    // Inserting a new key at capacity evicts k-0 (epoch=1) and raises min_untracked_epoch.
    state.record_invalidation(
        "k-overflow".to_string(),
        (MAX_DB_CONN_INVALIDATION_EPOCHS + 2) as u64,
    );
    assert_eq!(
        state.invalidated_epochs.len(),
        MAX_DB_CONN_INVALIDATION_EPOCHS
    );
    assert!(!state.invalidated_epochs.contains_key("k-0"));
    assert!(state.invalidated_epochs.contains_key("k-overflow"));
    assert_eq!(state.min_untracked_epoch, 1);

    let dir = DirGuard::new("w3c8-ann");
    let pp = dir.0.to_string_lossy().to_string();
    // Ensure global DB_CONN_CACHE_EPOCH >= 1 so was_invalidated_since exercises L90-96.
    invalidate_db_conn(&pp).await;
    assert!(state.was_invalidated_since("never-seen", 0));
    assert!(!state.was_invalidated_since("never-seen", 1));
    assert!(state.was_invalidated_since("k-overflow", 200));

    // 2) L115-130: evict_lru_if_full covers empty, under-cap, existing-key, and eviction.
    let conn = get_or_connect_db(&pp).await.unwrap();
    let mut map: HashMap<String, CachedConnection> = HashMap::new();
    assert_eq!(evict_lru_if_full(&mut map, 0, "x"), None);
    map.insert(
        "a".to_string(),
        CachedConnection {
            conn: conn.clone(),
            last_used: AtomicU64::new(10),
            table_v2: None,
        },
    );
    assert_eq!(evict_lru_if_full(&mut map, 2, "b"), None);
    map.insert(
        "b".to_string(),
        CachedConnection {
            conn: conn.clone(),
            last_used: AtomicU64::new(5),
            table_v2: None,
        },
    );
    assert_eq!(evict_lru_if_full(&mut map, 2, "a"), None);
    assert_eq!(evict_lru_if_full(&mut map, 2, "c"), Some("b".to_string()));
    assert!(map.contains_key("a"));

    // 3) L156-163: lexical_normalize_path relative ParentDir and rooted ParentDir.
    assert_eq!(
        lexical_normalize_path(Path::new("../foo/./bar/../baz")),
        PathBuf::from("../foo/baz")
    );
    assert_eq!(
        lexical_normalize_path(Path::new("../../x")),
        PathBuf::from("../../x")
    );
    assert_eq!(
        lexical_normalize_path(Path::new("/../foo")),
        PathBuf::from("/foo")
    );

    // 4) L273-311: commit_cached_db_conn_if_epoch & commit_cached_table_v2_if_epoch.
    let chunk = ChunkUpsertInput {
        chunk_index: 0,
        chunk_text: "seed".into(),
        heading_path: "".into(),
        embedding: basis(4, 0),
    };
    let batch =
        make_batch_v2_f16(make_schema_v2_f16(4), "p1", std::slice::from_ref(&chunk), 4).unwrap();
    let tbl = conn
        .create_table("wiki_chunks_v2", vec![batch])
        .execute()
        .await
        .unwrap();
    let cached_tbl = CachedTableV2 {
        table: tbl,
        vector_spec: Some((DataType::Float16, 4)),
    };
    let test_key = format!("__w3c8_epoch_key_{}", uuid::Uuid::new_v4().simple());
    let missing_key = format!("__w3c8_missing_key_{}", uuid::Uuid::new_v4().simple());
    let epoch_before = db_conn_cache_epoch();

    // Vacant insert + Occupied hit.
    let _ = commit_cached_db_conn_if_epoch(test_key.clone(), conn.clone(), epoch_before).await;
    let _ = commit_cached_db_conn_if_epoch(test_key.clone(), conn.clone(), epoch_before).await;
    assert!(commit_cached_table_v2_if_epoch(&test_key, &cached_tbl, epoch_before).await);
    assert!(!commit_cached_table_v2_if_epoch(&missing_key, &cached_tbl, epoch_before).await);

    // Mark test_key invalidated after epoch_before -> stale commits must be skipped.
    {
        let mut guard = DB_CONN_CACHE.write().await;
        let next_ep = DB_CONN_CACHE_EPOCH.fetch_add(1, Ordering::AcqRel) + 1;
        guard.record_invalidation(test_key.clone(), next_ep);
    }
    let _ = commit_cached_db_conn_if_epoch(test_key.clone(), conn.clone(), epoch_before).await;
    assert!(!commit_cached_table_v2_if_epoch(&test_key, &cached_tbl, epoch_before).await);
    {
        let mut guard = DB_CONN_CACHE.write().await;
        guard.entries.remove(&test_key);
        guard.invalidated_epochs.remove(&test_key);
    }

    // 5) L407-432: l2_normalize boundaries.
    assert!(l2_normalize(&[]).is_err());
    assert!(l2_normalize(&[f32::NAN, 1.0]).is_err());
    assert!(l2_normalize(&[f32::INFINITY, 0.0]).is_err());
    assert!(l2_normalize(&[0.0, 0.0]).is_err());
    let tiny = l2_normalize(&[f32::MIN_POSITIVE, 0.0]).expect("tiny finite");
    assert!((tiny[0] - 1.0).abs() < 1e-6);
    let huge = l2_normalize(&[f32::MAX, f32::MAX]).expect("huge finite in f64");
    assert!((huge[0] - std::f32::consts::FRAC_1_SQRT_2).abs() < 1e-5);

    // 6) L587-589: build_batch_v2_for_spec unsupported vector column type.
    let err = build_batch_v2_for_spec(Some(&(DataType::Int32, 4)), "p1", &[chunk], 4)
        .expect_err("unsupported dtype must fail");
    assert!(err.contains("Unsupported vector column type"), "{err}");

    invalidate_db_conn(&pp).await;
}

#[tokio::test]
async fn w3c9_ensure_ivf_pq_index_skips_large_table_without_vector_column() {
    // Targets vectorstore_ann.rs L682-683: row_count >= IVF_PQ_MIN_ROWS but no "vector" column.
    let dir = DirGuard::new("w3c9-no-vec-large");
    let pp = dir.0.to_string_lossy().to_string();
    let db = get_or_connect_db(&pp).await.unwrap();
    let ids: Vec<String> = (0..260usize).map(|i| format!("r-{i}")).collect();
    let schema = Arc::new(Schema::new(vec![Field::new("id", DataType::Utf8, false)]));
    let batch = RecordBatch::try_new(schema, vec![Arc::new(StringArray::from(ids))]).unwrap();
    let tbl = db
        .create_table("w3c9_no_vec_large", vec![batch])
        .execute()
        .await
        .unwrap();
    assert!(!ensure_ivf_pq_index(&tbl).await.unwrap());
    invalidate_db_conn(&pp).await;
}

#[tokio::test]
async fn w3c10_open_table_err_batch_schema_err_and_collect_err() {
    // 1) L363: empty wiki_chunks_v2.lance/ directory triggers open_table Err.
    let empty_tbl_dir = DirGuard::new("w3c10-open-empty");
    let epp = empty_tbl_dir.0.to_string_lossy().to_string();
    std::fs::create_dir_all(
        empty_tbl_dir
            .0
            .join(".niko-buddy/lancedb/wiki_chunks_v2.lance"),
    )
    .unwrap();
    let err_open = match get_cached_table_v2_with_db(&epp).await {
        Ok(_) => panic!("empty .lance dir must fail open_table"),
        Err(e) => e,
    };
    assert!(err_open.contains("Open table error"), "{err_open}");
    invalidate_db_conn(&epp).await;

    // 2) L516 & L548: mismatched schema passed to make_batch_v2_f16 / make_batch_v2_f32.
    let chunk4 = ChunkUpsertInput {
        chunk_index: 0,
        chunk_text: "ok".into(),
        heading_path: "".into(),
        embedding: basis(4, 0),
    };
    let err_f16 = make_batch_v2_f16(
        make_schema_v2_f16(2),
        "p1",
        std::slice::from_ref(&chunk4),
        4,
    )
    .expect_err("mismatched f16 schema must fail");
    assert!(err_f16.contains("Batch error"), "{err_f16}");
    let err_f32 = make_batch_v2_f32(
        make_schema_v2_f32(2),
        "p1",
        std::slice::from_ref(&chunk4),
        4,
    )
    .expect_err("mismatched f32 schema must fail");
    assert!(err_f32.contains("Batch error"), "{err_f32}");

    // 3) L639: keep _versions/, delete data/, search triggers Collect error.
    let dir = DirGuard::new("w3c10-collect-err");
    let pp = dir.0.to_string_lossy().to_string();
    let db = get_or_connect_db(&pp).await.unwrap();
    let batch = make_batch_v2_f16(
        make_schema_v2_f16(4),
        "p1",
        std::slice::from_ref(&chunk4),
        4,
    )
    .unwrap();
    let tbl = db
        .create_table("wiki_chunks_v2", vec![batch])
        .execute()
        .await
        .unwrap();
    let data_dir = dir.0.join(".niko-buddy/lancedb/wiki_chunks_v2.lance/data");
    std::fs::remove_dir_all(&data_dir).unwrap();
    let err_collect =
        execute_cosine_vector_search_with_spec(&tbl, Some(&(DataType::Float16, 4)), basis(4, 0), 3)
            .await
            .expect_err("deleted data/ must fail stream collect");
    assert!(err_collect.contains("Collect error"), "{err_collect}");
    invalidate_db_conn(&pp).await;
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

    #[tokio::test]
    async fn w3c10_unix_rebuild_chunks_table_f16_overwrite_err_readonly_lancedb() {
        let dir = DirGuard::new("w3c10-ro-rebuild");
        let pp = dir.0.to_string_lossy().to_string();
        let db_root = dir.0.join(".niko-buddy/lancedb");
        std::fs::create_dir_all(&db_root).unwrap();

        let orig = std::fs::metadata(&db_root).unwrap().permissions().mode();
        let restore = ModeRestore(vec![(db_root.clone(), orig)]);
        std::fs::set_permissions(&db_root, std::fs::Permissions::from_mode(0o555)).unwrap();
        let probe = db_root.join(".w3c10_probe");
        if std::fs::write(&probe, b"x").is_ok() {
            let _ = std::fs::remove_file(&probe);
            drop(restore);
            invalidate_db_conn(&pp).await;
            return;
        }

        // L740: Overwrite Float16 fails on empty read-only lancedb directory.
        let chunk = ChunkUpsertInput {
            chunk_index: 0,
            chunk_text: "ok".into(),
            heading_path: "".into(),
            embedding: basis(4, 0),
        };
        let err = rebuild_chunks_table_f16(&pp, &[("p1".to_string(), vec![chunk])])
            .await
            .expect_err("readonly lancedb must fail overwrite");
        assert!(err.contains("Overwrite Float16"), "{err}");

        drop(restore);
        invalidate_db_conn(&pp).await;
    }
}
