// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use super::*;
use crate::commands::vectorstore_lancedb::{
    compact_chunks, do_vector_search_chunks, do_vector_upsert_chunks, ChunkUpsertInput,
};
use arrow_schema::DataType;
use lancedb::index::IndexType;
use std::path::PathBuf;

pub(super) fn tmp_ann_project() -> PathBuf {
    use std::sync::atomic::{AtomicU64, Ordering};
    static COUNTER: AtomicU64 = AtomicU64::new(0);
    let ts = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    let id = COUNTER.fetch_add(1, Ordering::SeqCst);
    let p = std::env::temp_dir().join(format!("niko-ann-test-{ts}-{id}"));
    std::fs::create_dir_all(&p).unwrap();
    p
}

pub(super) fn basis_vec(dim: usize, hot_idx: usize, scale: f32) -> Vec<f32> {
    let mut v = vec![0.0_f32; dim];
    v[hot_idx % dim] = scale;
    v
}

#[tokio::test]
async fn f16_upsert_and_cosine_search_roundtrip() {
    let p = tmp_ann_project();
    let pp = p.to_string_lossy().to_string();

    let chunks = vec![
        ChunkUpsertInput {
            chunk_index: 0,
            chunk_text: "alpha target".into(),
            heading_path: "## A".into(),
            embedding: basis_vec(64, 3, 50.0),
        },
        ChunkUpsertInput {
            chunk_index: 1,
            chunk_text: "beta other".into(),
            heading_path: "## B".into(),
            embedding: basis_vec(64, 7, 0.25),
        },
    ];
    do_vector_upsert_chunks(pp.clone(), "page-f16".into(), chunks)
        .await
        .unwrap();

    let db = get_or_connect_db(&pp).await.unwrap();
    let table = db.open_table("wiki_chunks_v2").execute().await.unwrap();
    let spec = detect_vector_column_spec(&table).await.unwrap();
    assert_eq!(spec, Some((DataType::Float16, 64)));

    let hits = do_vector_search_chunks(pp.clone(), basis_vec(64, 3, 0.01), 2)
        .await
        .unwrap();
    assert_eq!(hits.len(), 2);
    assert_eq!(hits[0].chunk_id, "page-f16#0");
    assert!(hits[0].score > 0.99, "cosine top-1 score={}", hits[0].score);
    assert_eq!(hits[0].embedding.as_ref().map(Vec::len), Some(64));
    assert!(hits[0].embedding.as_ref().unwrap()[3] > 0.9);
}

#[tokio::test]
async fn ivf_pq_index_built_above_threshold() {
    let p = tmp_ann_project();
    let pp = p.to_string_lossy().to_string();
    let dim = 64usize;

    for page_idx in 0..10u32 {
        let batch: Vec<ChunkUpsertInput> = (0..30u32)
            .map(|j| {
                let mut v = vec![0.02_f32; dim];
                let idx = ((page_idx * 30 + j) as usize) % dim;
                v[idx] = 2.5 + (j as f32) * 0.05;
                ChunkUpsertInput {
                    chunk_index: j,
                    chunk_text: format!("p{page_idx} chunk {j}"),
                    heading_path: "## Sec".into(),
                    embedding: v,
                }
            })
            .collect();
        do_vector_upsert_chunks(pp.clone(), format!("page-{page_idx}"), batch)
            .await
            .unwrap();
    }

    let _report = compact_chunks(&pp).await.unwrap();
    let db = get_or_connect_db(&pp).await.unwrap();
    let table = db.open_table("wiki_chunks_v2").execute().await.unwrap();
    let indices = table.list_indices().await.unwrap();
    assert!(
        indices
            .iter()
            .any(|idx| idx.index_type == IndexType::IvfPq && idx.columns == vec!["vector"]),
        "expected IvfPq index on vector, got: {indices:?}"
    );

    let hits = do_vector_search_chunks(pp, basis_vec(dim, 0, 1.0), 5)
        .await
        .unwrap();
    assert!(!hits.is_empty());
}

#[tokio::test]
async fn legacy_f32_table_upsert_and_search_compat() {
    let p = tmp_ann_project();
    let pp = p.to_string_lossy().to_string();
    let db = get_or_connect_db(&pp).await.unwrap();
    let schema = make_schema_v2_f32(16);
    let init_batch = make_batch_v2_f32(
        schema,
        "legacy-p1",
        &[ChunkUpsertInput {
            chunk_index: 0,
            chunk_text: "legacy row".into(),
            heading_path: "".into(),
            embedding: basis_vec(16, 2, 1.0),
        }],
        16,
    )
    .unwrap();
    db.create_table("wiki_chunks_v2", vec![init_batch])
        .execute()
        .await
        .unwrap();

    do_vector_upsert_chunks(
        pp.clone(),
        "legacy-p2".into(),
        vec![ChunkUpsertInput {
            chunk_index: 0,
            chunk_text: "second row".into(),
            heading_path: "".into(),
            embedding: basis_vec(16, 5, 1.0),
        }],
    )
    .await
    .unwrap();

    let hits = do_vector_search_chunks(pp, basis_vec(16, 2, 1.0), 2)
        .await
        .unwrap();
    assert_eq!(hits[0].page_id, "legacy-p1");
    assert!(hits[0].score > 0.99);
}

#[tokio::test]
async fn vectorstore_get_or_connect_db_rejects_relative_or_uuid_project_path() {
    let uuid_err = match get_or_connect_db("508dafa6-8006-4f6a-9219-10a58fb5e14c").await {
        Ok(_) => panic!("bare UUID must be rejected as non-absolute project_path"),
        Err(e) => e,
    };
    assert!(uuid_err.contains("absolute"), "{uuid_err}");

    let rel_err = match get_or_connect_db("relative/project/path").await {
        Ok(_) => panic!("relative path must be rejected before creating DB"),
        Err(e) => e,
    };
    assert!(rel_err.contains("absolute"), "{rel_err}");

    let blank_err = match get_or_connect_db("   ").await {
        Ok(_) => panic!("blank path must be rejected"),
        Err(e) => e,
    };
    assert!(blank_err.contains("absolute"), "{blank_err}");
    assert!(
        !std::path::Path::new("508dafa6-8006-4f6a-9219-10a58fb5e14c").exists(),
        "must fail before creating any directory for UUID"
    );
}

#[test]
fn normalized_db_path_and_cache_key_handle_roots_verbatim_and_lexical_dots() {
    assert_eq!(normalized_db_path("/"), "/.niko-buddy/lancedb");
    assert_eq!(
        normalized_db_path("  /proj///  "),
        "/proj/.niko-buddy/lancedb"
    );
    assert_eq!(strip_verbatim_prefix(r"\\?\C:\Novel"), r"C:\Novel");
    assert_eq!(
        strip_verbatim_prefix(r"\\?\UNC\fileserver\share\Novel"),
        "//fileserver/share/Novel"
    );
    assert_eq!(
        normalized_db_path("/proj/book/draft/.."),
        "/proj/book/.niko-buddy/lancedb"
    );

    #[cfg(windows)]
    {
        assert_eq!(
            normalized_db_path(r"\\?\UNC\fileserver\share\Novel\sub\.."),
            "//fileserver/share/Novel/.niko-buddy/lancedb"
        );
        assert_eq!(normalized_db_path(r"C:\"), "C:/.niko-buddy/lancedb");
        assert_eq!(normalized_db_path("C:/"), "C:/.niko-buddy/lancedb");
        assert_eq!(
            normalized_db_path(r"\\?\C:\Novel\Book\."),
            "C:/Novel/Book/.niko-buddy/lancedb"
        );
        assert_eq!(
            normalized_db_path(r"C:\Novel\Book\draft\.."),
            "C:/Novel/Book/.niko-buddy/lancedb"
        );
        assert_eq!(
            canonical_cache_key(r"c:\NonExistent\Novel\sub\../"),
            canonical_cache_key(r"\\?\C:\nonexistent\novel")
        );
    }

    #[cfg(not(windows))]
    {
        assert_eq!(
            normalized_db_path("/tmp/nonexistent/novel/./sub/.."),
            "/tmp/nonexistent/novel/.niko-buddy/lancedb"
        );
        assert_eq!(
            canonical_cache_key("/tmp/nonexistent/novel/sub/..///"),
            canonical_cache_key("/tmp/nonexistent/novel")
        );
    }
}

#[tokio::test]
async fn vectorstore_cache_key_shares_and_invalidates_across_path_variants() {
    let p = tmp_ann_project();
    let base_str = p.to_string_lossy().to_string();
    let slash_variant = format!("{}/", base_str.replace('\\', "/"));
    let dot_variant = format!(
        "{}{}sub{}..",
        base_str,
        std::path::MAIN_SEPARATOR,
        std::path::MAIN_SEPARATOR
    );

    #[cfg(windows)]
    let alt_variant = format!(r"\\?\{}", base_str.to_uppercase());
    #[cfg(not(windows))]
    let alt_variant = format!("{base_str}/./");

    let expected_key = canonical_cache_key(&base_str);
    assert_eq!(canonical_cache_key(&slash_variant), expected_key);
    assert_eq!(canonical_cache_key(&dot_variant), expected_key);
    assert_eq!(canonical_cache_key(&alt_variant), expected_key);

    let _c1 = get_or_connect_db(&base_str).await.unwrap();
    let _c2 = get_or_connect_db(&slash_variant).await.unwrap();
    let _c3 = get_or_connect_db(&alt_variant).await.unwrap();
    {
        let guard = DB_CONN_CACHE.read().await;
        assert!(guard.entries.contains_key(&expected_key));
    }

    invalidate_db_conn(&slash_variant).await;
    {
        let guard = DB_CONN_CACHE.read().await;
        assert!(
            !guard.entries.contains_key(&expected_key),
            "invalidate via trailing-slash variant must clear canonical cache entry"
        );
    }

    let _ = std::fs::remove_dir_all(&p);
}

#[test]
fn evict_lru_if_full_bounds_capacity_and_preserves_existing_keys() {
    assert_eq!(MAX_DB_CONN_CACHE_ENTRIES, 32);

    let mut empty: HashMap<String, CachedConnection> = HashMap::new();
    assert_eq!(evict_lru_if_full(&mut empty, 0, "k"), None);
    assert_eq!(select_lru_victim(&[]), None);

    let items = vec![("a", 10u64), ("b", 20), ("c", 30)];
    assert_eq!(select_lru_victim(&items).as_deref(), Some("a"));

    let items_next = vec![("b", 40u64), ("c", 30), ("d", 50)];
    assert_eq!(select_lru_victim(&items_next).as_deref(), Some("c"));
}

#[test]
fn ann_invalidation_epoch_eviction_and_lexical_cache_key() {
    let mut state = DbConnCacheState::default();
    for i in 0..(MAX_DB_CONN_INVALIDATION_EPOCHS + 3) {
        state.record_invalidation(format!("k-{i:03}"), (i as u64) + 1);
    }
    assert_eq!(
        state.invalidated_epochs.len(),
        MAX_DB_CONN_INVALIDATION_EPOCHS
    );
    assert!(state.min_untracked_epoch >= 3);
    assert!(!state.invalidated_epochs.contains_key("k-000"));

    // Updating an existing key does not evict anything
    state.record_invalidation("k-005".to_string(), 999);
    assert_eq!(
        state.invalidated_epochs.len(),
        MAX_DB_CONN_INVALIDATION_EPOCHS
    );

    let key = canonical_cache_key_lexical("/tmp/nonexistent/ann/sub/..");
    assert!(key.ends_with(".niko-buddy/lancedb"));
}

#[tokio::test]
async fn ann_cache_occupied_missing_table_v2_and_put_helpers() {
    let p = tmp_ann_project();
    let pp = p.to_string_lossy().to_string();
    let key = canonical_cache_key(&pp);

    let conn = get_or_connect_db(&pp).await.expect("connect");
    let epoch = db_conn_cache_epoch();

    // Occupied arm of commit_cached_db_conn_if_epoch
    let _existing = commit_cached_db_conn_if_epoch(key.clone(), conn.clone(), epoch).await;

    // Missing table_v2 via get_cached_table_v2
    assert!(get_cached_table_v2(&pp).await.expect("missing").is_none());

    // Create table and test put_cached_table_v2_f16 + cache hit
    let batch = make_batch_v2_f16(
        make_schema_v2_f16(4),
        "p1",
        &[ChunkUpsertInput {
            chunk_index: 0,
            chunk_text: "hi".into(),
            heading_path: "".into(),
            embedding: basis_vec(4, 0, 1.0),
        }],
        4,
    )
    .unwrap();
    let tbl = conn
        .create_table("wiki_chunks_v2", vec![batch])
        .execute()
        .await
        .unwrap();
    put_cached_table_v2_f16(&pp, tbl.clone(), 4, epoch).await;
    let cached = get_cached_table_v2(&pp).await.expect("get cached");
    assert_eq!(
        cached.and_then(|c| c.vector_spec),
        Some((DataType::Float16, 4))
    );

    // commit_cached_table_v2_if_epoch missing-key returns false
    let absent_cached = CachedTableV2 {
        table: tbl,
        vector_spec: Some((DataType::Float16, 4)),
    };
    assert!(!commit_cached_table_v2_if_epoch("nonexistent-key", &absent_cached, epoch).await);

    // Regular file at .niko-buddy/lancedb must never yield a phantom v2 table handle.
    let blocked = tmp_ann_project();
    std::fs::create_dir_all(blocked.join(".niko-buddy")).unwrap();
    std::fs::write(blocked.join(".niko-buddy/lancedb"), b"not-a-dir").unwrap();
    let bpp = blocked.to_string_lossy().to_string();
    match get_cached_table_v2_with_db(&bpp).await {
        Ok((_, None)) | Err(_) => {}
        Ok((_, Some(_))) => panic!("regular file must not yield wiki_chunks_v2 table"),
    }

    invalidate_db_conn(&pp).await;
    let _ = std::fs::remove_dir_all(&p);
    let _ = std::fs::remove_dir_all(&blocked);
}

mod w28_coverage_tests {
    use super::super::*;
    use super::{basis_vec, tmp_ann_project};
    use crate::commands::vectorstore::do_vector_search_chunks;
    use arrow_array::Int32Array;

    struct TempDirGuard {
        path: PathBuf,
    }

    impl TempDirGuard {
        fn new(tag: &str) -> Self {
            let path = std::env::temp_dir().join(format!(
                "nb-w28-vec-{tag}-{}-{}",
                std::process::id(),
                uuid::Uuid::new_v4().simple()
            ));
            std::fs::create_dir_all(&path).expect("create temp dir");
            Self { path }
        }
    }

    impl Drop for TempDirGuard {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.path);
        }
    }

    #[test]
    fn evict_lru_tie_breaks_lexically_and_handles_zero_and_full_capacity() {
        let mut empty: HashMap<String, CachedConnection> = HashMap::new();
        assert_eq!(evict_lru_if_full(&mut empty, 0, "k"), None);
        assert_eq!(select_lru_victim(&[]), None);

        let tied = vec![("zeta", 7u64), ("alpha", 7), ("beta", 7)];
        assert_eq!(select_lru_victim(&tied).as_deref(), Some("alpha"));

        let owned: Vec<String> = (0..MAX_DB_CONN_CACHE_ENTRIES)
            .map(|i| format!("proj-{i:02}"))
            .collect();
        let full: Vec<(&str, u64)> = owned
            .iter()
            .enumerate()
            .map(|(i, k)| (k.as_str(), (i as u64) + 100))
            .collect();
        assert_eq!(select_lru_victim(&full).as_deref(), Some("proj-00"));
    }

    #[test]
    fn path_normalization_l2_normalize_and_ivf_pq_params_all_branches() {
        assert_eq!(
            strip_verbatim_prefix("//?/UNC/host/share/book"),
            "//host/share/book"
        );
        assert_eq!(strip_verbatim_prefix("//?/C:/book"), "C:/book");
        assert_eq!(strip_verbatim_prefix("/plain/path"), "/plain/path");

        assert_eq!(
            lexical_normalize_path(Path::new("../a/b/../c")),
            PathBuf::from("../a/c")
        );
        assert_eq!(
            lexical_normalize_path(Path::new("/../../a")),
            PathBuf::from("/a")
        );
        assert_eq!(normalized_db_path("."), "./.niko-buddy/lancedb");

        assert!(l2_normalize(&[]).is_err());
        assert!(l2_normalize(&[0.0, 0.0, 0.0]).is_err());
        assert!(l2_normalize(&[f32::NAN, 1.0]).is_err());
        assert!(l2_normalize(&[f32::INFINITY, 0.0]).is_err());
        let unit = l2_normalize(&[3.0, 4.0]).expect("valid vector must normalize");
        assert!((unit[0] - 0.6).abs() < 1e-5);
        assert!((unit[1] - 0.8).abs() < 1e-5);

        assert_eq!(compute_ivf_pq_params(1024, 1536), (32, 96));
        assert_eq!(compute_ivf_pq_params(256, 128), (16, 16));
        assert_eq!(compute_ivf_pq_params(256, 1032), (16, 129));
        assert_eq!(compute_ivf_pq_params(256, 16), (16, 4));
        assert_eq!(compute_ivf_pq_params(256, 68), (16, 17));
        assert_eq!(compute_ivf_pq_params(256, 65), (16, 1));
        assert_eq!(compute_ivf_pq_params(256, 3), (16, 1));
        assert_eq!(compute_ivf_pq_params(0, 0), (1, 1));
        assert_eq!(compute_ivf_pq_params(1_000_000, 1024), (128, 64));

        let bad_chunk = ChunkUpsertInput {
            chunk_index: 2,
            chunk_text: "bad".into(),
            heading_path: "".into(),
            embedding: vec![1.0, 2.0],
        };
        let err = make_batch_v2_f16(make_schema_v2_f16(4), "p1", &[bad_chunk], 4)
            .expect_err("dim mismatch");
        assert!(err.contains("embedding dim 2"), "{err}");

        let empty_f16 = make_batch_v2_f16(make_schema_v2_f16(4), "p1", &[], 4).expect("empty f16");
        assert_eq!(empty_f16.num_rows(), 0);
        let empty_f32 = make_batch_v2_f32(make_schema_v2_f32(4), "p1", &[], 4).expect("empty f32");
        assert_eq!(empty_f32.num_rows(), 0);
    }

    #[tokio::test]
    async fn table_spec_matching_search_guards_index_and_rebuild_roundtrip() {
        let tmp = TempDirGuard::new("tables");
        let pp = tmp.path.to_string_lossy().to_string();
        let db = get_or_connect_db(&pp).await.expect("connect");

        let make_chunk = || ChunkUpsertInput {
            chunk_index: 0,
            chunk_text: "hello".into(),
            heading_path: "# H".into(),
            embedding: vec![1.0, 0.0, 0.0, 0.0],
        };

        let scalar_schema = Arc::new(Schema::new(vec![Field::new("id", DataType::Utf8, false)]));
        let ids: Vec<String> = (0..(IVF_PQ_MIN_ROWS + 4))
            .map(|i| format!("r{i}"))
            .collect();
        let scalar_batch = RecordBatch::try_new(
            scalar_schema,
            vec![Arc::new(StringArray::from(ids)) as ArrayRef],
        )
        .expect("scalar batch");
        let scalar_table = db
            .create_table("scalar_only", vec![scalar_batch])
            .execute()
            .await
            .expect("create scalar");
        assert_eq!(
            detect_vector_column_spec(&scalar_table)
                .await
                .expect("spec"),
            None
        );
        assert!(!ensure_ivf_pq_index(&scalar_table).await.expect("no index"));
        let fallback_batch = build_matching_batch_v2(&scalar_table, "p1", &[make_chunk()], 4)
            .await
            .expect("fallback f16");
        assert_eq!(fallback_batch.num_rows(), 1);

        let utf8_vec_schema = Arc::new(Schema::new(vec![Field::new(
            "vector",
            DataType::Utf8,
            false,
        )]));
        let utf8_batch = RecordBatch::try_new(
            utf8_vec_schema,
            vec![Arc::new(StringArray::from(vec!["not-a-vec"])) as ArrayRef],
        )
        .expect("utf8 batch");
        let utf8_table = db
            .create_table("utf8_vec", vec![utf8_batch])
            .execute()
            .await
            .expect("create utf8");
        assert_eq!(
            detect_vector_column_spec(&utf8_table).await.expect("spec"),
            None
        );
        assert!(!ensure_ivf_pq_index(&utf8_table)
            .await
            .expect("below threshold"));

        let i32_item = Arc::new(Field::new("item", DataType::Int32, true));
        let i32_schema = Arc::new(Schema::new(vec![Field::new(
            "vector",
            DataType::FixedSizeList(Arc::clone(&i32_item), 4),
            false,
        )]));
        let i32_list = FixedSizeListArray::new(
            i32_item,
            4,
            Arc::new(Int32Array::from(vec![1, 2, 3, 4])),
            None,
        );
        let i32_batch =
            RecordBatch::try_new(i32_schema, vec![Arc::new(i32_list) as ArrayRef]).expect("i32");
        let i32_table = db
            .create_table("i32_vec", vec![i32_batch])
            .execute()
            .await
            .expect("create i32");
        let unsup = build_matching_batch_v2(&i32_table, "p1", &[make_chunk()], 4)
            .await
            .expect_err("unsupported int32");
        assert!(unsup.contains("Unsupported vector column type"), "{unsup}");

        let f16_batch =
            make_batch_v2_f16(make_schema_v2_f16(4), "p1", &[make_chunk()], 4).expect("b");
        let f16_table = db
            .create_table("f16_tbl", vec![f16_batch])
            .execute()
            .await
            .expect("f16");
        assert!(
            build_matching_batch_v2(&f16_table, "p1", &[make_chunk()], 8)
                .await
                .expect_err("f16 dim mismatch")
                .contains("Float16 table dim 4")
        );
        assert!(execute_cosine_vector_search(&f16_table, vec![], 5)
            .await
            .expect("empty query")
            .is_empty());
        assert!(
            execute_cosine_vector_search(&f16_table, vec![1.0, 0.0, 0.0, 0.0], 0)
                .await
                .expect("zero top_k")
                .is_empty()
        );
        assert!(execute_cosine_vector_search(&f16_table, vec![1.0, 0.0], 2)
            .await
            .expect_err("query dim mismatch")
            .contains("does not match table dim 4"));

        let f32_batch =
            make_batch_v2_f32(make_schema_v2_f32(4), "p1", &[make_chunk()], 4).expect("b");
        let f32_table = db
            .create_table("f32_tbl", vec![f32_batch])
            .execute()
            .await
            .expect("f32");
        assert!(
            build_matching_batch_v2(&f32_table, "p1", &[make_chunk()], 8)
                .await
                .expect_err("f32 dim mismatch")
                .contains("Float32 table dim 4")
        );

        #[cfg(windows)]
        let outside = r"C:\Windows\System32\nb-w28-vec-deny";
        #[cfg(not(windows))]
        let outside = "/etc/nb-w28-vec-deny";
        assert!(rebuild_chunks_table_f16(outside, &[])
            .await
            .expect_err("out of scope")
            .contains("FS_SCOPE_DENIED"));

        assert_eq!(rebuild_chunks_table_f16(&pp, &[]).await.expect("empty"), 0);
        assert_eq!(
            rebuild_chunks_table_f16(&pp, &[("p1".into(), vec![])])
                .await
                .expect("empty chunks"),
            0
        );
        let empty_emb = ChunkUpsertInput {
            chunk_index: 0,
            chunk_text: "bad".into(),
            heading_path: "".into(),
            embedding: vec![],
        };
        assert!(
            rebuild_chunks_table_f16(&pp, &[("p1".into(), vec![empty_emb])])
                .await
                .expect_err("empty embedding")
                .contains("empty embedding")
        );

        let inserted = rebuild_chunks_table_f16(&pp, &[("p1".into(), vec![make_chunk()])])
            .await
            .expect("rebuild create");
        assert_eq!(inserted, 1);

        let replaced = rebuild_chunks_table_f16(&pp, &[("p2".into(), vec![make_chunk()])])
            .await
            .expect("rebuild replace");
        assert_eq!(replaced, 1);

        invalidate_db_conn(&pp).await;
    }

    #[tokio::test]
    async fn db_conn_cache_evicts_lru_above_max_entries() {
        let root = TempDirGuard::new("lru33");
        let mut paths = Vec::with_capacity(MAX_DB_CONN_CACHE_ENTRIES + 2);
        for i in 0..(MAX_DB_CONN_CACHE_ENTRIES + 2) {
            let sub = root.path.join(format!("p{i:02}"));
            std::fs::create_dir_all(&sub).expect("mkdir");
            let s = sub.to_string_lossy().to_string();
            let _ = get_or_connect_db(&s).await.expect("connect");
            paths.push(s);
        }
        {
            let guard = DB_CONN_CACHE.read().await;
            assert!(
                guard.entries.len() <= MAX_DB_CONN_CACHE_ENTRIES,
                "cache size {} exceeded max {}",
                guard.entries.len(),
                MAX_DB_CONN_CACHE_ENTRIES
            );
        }
        for s in &paths {
            invalidate_db_conn(s).await;
        }
    }

    #[tokio::test]
    async fn rebuild_chunks_table_f16_overwrites_f32_without_drop_and_preserves_on_error() {
        let p = tmp_ann_project();
        let pp = p.to_string_lossy().to_string();

        let db = get_or_connect_db(&pp).await.expect("connect");
        let f32_schema = make_schema_v2_f32(16);
        let init_batch = make_batch_v2_f32(
            f32_schema,
            "legacy-keep",
            &[ChunkUpsertInput {
                chunk_index: 0,
                chunk_text: "legacy f32 row".into(),
                heading_path: "## Legacy".into(),
                embedding: basis_vec(16, 1, 1.0),
            }],
            16,
        )
        .expect("f32 batch");
        db.create_table("wiki_chunks_v2", vec![init_batch])
            .execute()
            .await
            .expect("create f32 table");

        let bad_pages = vec![(
            "bad-page".to_string(),
            vec![
                ChunkUpsertInput {
                    chunk_index: 0,
                    chunk_text: "ok".into(),
                    heading_path: "".into(),
                    embedding: basis_vec(32, 0, 1.0),
                },
                ChunkUpsertInput {
                    chunk_index: 1,
                    chunk_text: "mismatch".into(),
                    heading_path: "".into(),
                    embedding: basis_vec(8, 0, 1.0),
                },
            ],
        )];
        assert!(rebuild_chunks_table_f16(&pp, &bad_pages).await.is_err());
        let preserved = do_vector_search_chunks(pp.clone(), basis_vec(16, 1, 1.0), 1)
            .await
            .expect("legacy table preserved");
        assert_eq!(preserved[0].page_id, "legacy-keep");

        let migrated = rebuild_chunks_table_f16(
            &pp,
            &[(
                "new-f16".to_string(),
                vec![ChunkUpsertInput {
                    chunk_index: 0,
                    chunk_text: "migrated f16 row".into(),
                    heading_path: "## New".into(),
                    embedding: basis_vec(32, 4, 2.0),
                }],
            )],
        )
        .await
        .expect("overwrite f32 -> f16");
        assert_eq!(migrated, 1);

        let db2 = get_or_connect_db(&pp).await.expect("reconnect");
        let tbl = db2
            .open_table("wiki_chunks_v2")
            .execute()
            .await
            .expect("open overwritten table");
        assert_eq!(
            detect_vector_column_spec(&tbl).await.expect("spec"),
            Some((DataType::Float16, 32))
        );
        assert!(
            tbl.list_versions().await.expect("versions").len() >= 2,
            "Overwrite 应通过新 manifest 版本提交而非 drop 后重建"
        );
        let hits = do_vector_search_chunks(pp.clone(), basis_vec(32, 4, 1.0), 1)
            .await
            .expect("search f16");
        assert_eq!(hits[0].page_id, "new-f16");

        invalidate_db_conn(&pp).await;
        let _ = std::fs::remove_dir_all(&p);
    }

    #[tokio::test]
    async fn def_w2_049_vectorstore_ann_rejects_nan_inf_and_zero_norm_on_ingest_and_query() {
        let p = tmp_ann_project();
        let pp = p.to_string_lossy().to_string();

        for bad_emb in [
            vec![0.0_f32; 8],
            vec![f32::NAN, 1.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0],
            vec![f32::INFINITY, 1.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0],
            vec![f32::NEG_INFINITY, 1.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0],
        ] {
            let res = make_batch_v2_f16(
                make_schema_v2_f16(8),
                "bad-page",
                &[ChunkUpsertInput {
                    chunk_index: 0,
                    chunk_text: "bad".into(),
                    heading_path: "".into(),
                    embedding: bad_emb,
                }],
                8,
            );
            assert!(res.is_err(), "invalid embedding must fail closed on ingest");
        }

        crate::commands::vectorstore::do_vector_upsert_chunks(
            pp.clone(),
            "ok-page".into(),
            vec![ChunkUpsertInput {
                chunk_index: 0,
                chunk_text: "valid".into(),
                heading_path: "".into(),
                embedding: basis_vec(8, 0, 1.0),
            }],
        )
        .await
        .expect("valid upsert");

        let db = get_or_connect_db(&pp).await.expect("connect");
        let tbl = db.open_table("wiki_chunks_v2").execute().await.unwrap();
        for bad_query in [
            vec![0.0_f32; 8],
            vec![f32::NAN, 1.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0],
            vec![f32::INFINITY, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0],
        ] {
            assert!(
                execute_cosine_vector_search(&tbl, bad_query, 3)
                    .await
                    .is_err(),
                "invalid query embedding must fail closed"
            );
        }

        invalidate_db_conn(&pp).await;
        let _ = std::fs::remove_dir_all(&p);
    }

    #[tokio::test]
    async fn disc_001_stale_epoch_cannot_overwrite_db_conn_or_table_v2_after_invalidation() {
        let p = tmp_ann_project();
        let pp = p.to_string_lossy().to_string();
        let cache_key = canonical_cache_key(&pp);

        let stale_db = get_or_connect_db(&pp).await.expect("initial connect");
        let f32_schema = make_schema_v2_f32(16);
        let init_batch = make_batch_v2_f32(
            f32_schema,
            "old-page",
            &[ChunkUpsertInput {
                chunk_index: 0,
                chunk_text: "old f32 row".into(),
                heading_path: "".into(),
                embedding: basis_vec(16, 0, 1.0),
            }],
            16,
        )
        .expect("f32 batch");
        let stale_table = stale_db
            .create_table("wiki_chunks_v2", vec![init_batch])
            .execute()
            .await
            .expect("create f32 table");
        let stale_cached_table = CachedTableV2 {
            table: stale_table,
            vector_spec: Some((DataType::Float32, 16)),
        };

        let epoch_before = db_conn_cache_epoch();

        let rebuilt = rebuild_chunks_table_f16(
            &pp,
            &[(
                "new-page".to_string(),
                vec![ChunkUpsertInput {
                    chunk_index: 0,
                    chunk_text: "new f16 row".into(),
                    heading_path: "".into(),
                    embedding: basis_vec(32, 1, 1.0),
                }],
            )],
        )
        .await
        .expect("rebuild f16");
        assert_eq!(rebuilt, 1);
        invalidate_db_conn(&pp).await;
        let epoch_after_invalidation = db_conn_cache_epoch();
        assert!(
            epoch_after_invalidation > epoch_before,
            "invalidate_db_conn must monotonically advance DB_CONN_CACHE_EPOCH"
        );

        let _returned =
            commit_cached_db_conn_if_epoch(cache_key.clone(), stale_db.clone(), epoch_before).await;
        {
            let guard = DB_CONN_CACHE.read().await;
            assert!(
                !guard.entries.contains_key(&cache_key),
                "stale-epoch connect must not re-populate invalidated DB_CONN_CACHE entry"
            );
        }

        let (_fresh_db, fresh_tbl) = get_cached_table_v2_with_db(&pp)
            .await
            .expect("fresh table open");
        assert_eq!(
            fresh_tbl.as_ref().and_then(|t| t.vector_spec.clone()),
            Some((DataType::Float16, 32))
        );

        assert!(
            !commit_cached_table_v2_if_epoch(&cache_key, &stale_cached_table, epoch_before).await,
            "stale-epoch table_v2 write must be rejected"
        );
        {
            let guard = DB_CONN_CACHE.read().await;
            let entry = guard
                .entries
                .get(&cache_key)
                .expect("fresh epoch entry remains cached");
            assert_eq!(
                entry.table_v2.as_ref().and_then(|t| t.vector_spec.clone()),
                Some((DataType::Float16, 32)),
                "newer epoch table_v2 metadata must remain intact"
            );
        }

        let other = tmp_ann_project();
        let other_pp = other.to_string_lossy().to_string();
        let fresh_epoch = db_conn_cache_epoch();
        invalidate_db_conn(&other_pp).await;
        let fresh_cached_table = fresh_tbl.expect("fresh cached table");
        assert!(
            commit_cached_table_v2_if_epoch(&cache_key, &fresh_cached_table, fresh_epoch).await,
            "unrelated project invalidation must not reject current project's valid epoch"
        );

        invalidate_db_conn(&pp).await;
        let _ = std::fs::remove_dir_all(&p);
        let _ = std::fs::remove_dir_all(&other);
    }
}

#[test]
fn w3c4_invalidation_epoch_eviction_sets_conservative_floor() {
    let mut state = DbConnCacheState::default();
    for idx in 1..=(MAX_DB_CONN_INVALIDATION_EPOCHS + 5) {
        state.record_invalidation(format!("proj-{idx}"), idx as u64);
    }
    assert!(state.invalidated_epochs.len() <= MAX_DB_CONN_INVALIDATION_EPOCHS);
    assert!(state.min_untracked_epoch > 0);
    // Advance global epoch so was_invalidated_since consults invalidated_epochs/floor.
    let _ = DB_CONN_CACHE_EPOCH.fetch_add(1, Ordering::AcqRel);
    assert!(state.was_invalidated_since("proj-1", 0));
}

#[tokio::test]
async fn w3c5_ann_search_with_spec_edges_relative_path_and_non_vector_table() {
    let p = tmp_ann_project();
    let pp = p.to_string_lossy().to_string();

    // L341: relative project_path fails validate_absolute_project_path inside get_cached_table_v2_with_db
    assert!(get_cached_table_v2_with_db("relative/ann/path")
        .await
        .is_err());

    let db = get_or_connect_db(&pp).await.expect("connect");
    let batch = make_batch_v2_f16(
        make_schema_v2_f16(4),
        "p1",
        &[ChunkUpsertInput {
            chunk_index: 0,
            chunk_text: "hi".into(),
            heading_path: "".into(),
            embedding: basis_vec(4, 0, 1.0),
        }],
        4,
    )
    .unwrap();
    let tbl = db
        .create_table("wiki_chunks_v2", vec![batch])
        .execute()
        .await
        .unwrap();

    // L619: execute_cosine_vector_search_with_spec early Ok(Vec::new()) on empty query or top_k=0
    let spec = (DataType::Float16, 4);
    assert!(
        execute_cosine_vector_search_with_spec(&tbl, Some(&spec), vec![], 3)
            .await
            .unwrap()
            .is_empty()
    );
    assert!(
        execute_cosine_vector_search_with_spec(&tbl, Some(&spec), basis_vec(4, 0, 1.0), 0)
            .await
            .unwrap()
            .is_empty()
    );
    // L629: dim mismatch
    assert!(
        execute_cosine_vector_search_with_spec(&tbl, Some(&spec), basis_vec(8, 0, 1.0), 3)
            .await
            .is_err()
    );

    // L682/L686: ensure_ivf_pq_index on >=256-row table without vector column returns Ok(false)
    let nv_schema = Arc::new(Schema::new(vec![Field::new("id", DataType::Int32, false)]));
    let ids: Vec<i32> = (0..(IVF_PQ_MIN_ROWS as i32)).collect();
    let nv_batch = RecordBatch::try_new(
        nv_schema,
        vec![Arc::new(arrow_array::Int32Array::from(ids))],
    )
    .unwrap();
    let nv_tbl = db
        .create_table("no_vec_chunks", vec![nv_batch])
        .execute()
        .await
        .unwrap();
    assert!(!ensure_ivf_pq_index(&nv_tbl).await.unwrap());

    invalidate_db_conn(&pp).await;
    let _ = std::fs::remove_dir_all(&p);
}

#[test]
fn issue192_project_write_lock_unifies_canonical_variants_and_symlinks() {
    let base = tmp_ann_project();
    let real_dir = base.join("RealProj");
    std::fs::create_dir_all(&real_dir).expect("create real project dir");

    let real_str = real_dir.to_string_lossy().into_owned();
    let trailing_slash = format!("{real_str}/");
    let dot_segment = format!("{real_str}/sub/../.");

    let base_lock = project_write_lock(&real_str);
    assert!(Arc::ptr_eq(
        &base_lock,
        &project_write_lock(&trailing_slash)
    ));
    assert!(Arc::ptr_eq(&base_lock, &project_write_lock(&dot_segment)));

    #[cfg(windows)]
    {
        let upper_forward = real_str.replace('\\', "/").to_uppercase();
        let verbatim = format!(r"\\?\{}", real_str.replace('/', r"\"));
        assert!(Arc::ptr_eq(&base_lock, &project_write_lock(&upper_forward)));
        assert!(Arc::ptr_eq(&base_lock, &project_write_lock(&verbatim)));
    }

    // 未创建子路径应沿最深存在祖先规范化，保证大小写/前缀变体共享同一锁。
    let future_a = real_dir.join("future-book");
    let future_a_str = future_a.to_string_lossy().into_owned();
    let future_dot = format!("{real_str}/./future-book/");
    assert!(Arc::ptr_eq(
        &project_write_lock(&future_a_str),
        &project_write_lock(&future_dot)
    ));
    assert_eq!(
        canonical_dir_key(&real_dir.join(".niko-buddy").join("lancedb")),
        canonical_dir_key(&PathBuf::from(format!("{real_str}/./.niko-buddy/lancedb/")))
    );

    // 真实目录链接（Windows junction / Unix symlink）也必须落到同一把锁。
    let link_dir = base.join("LinkedProj");
    let linked = {
        #[cfg(windows)]
        {
            std::process::Command::new("cmd")
                .args([
                    "/C",
                    "mklink",
                    "/J",
                    &link_dir.to_string_lossy(),
                    &real_dir.to_string_lossy(),
                ])
                .output()
                .is_ok_and(|out| out.status.success())
        }
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(&real_dir, &link_dir).is_ok()
        }
    };
    if linked {
        let link_str = link_dir.to_string_lossy().into_owned();
        assert!(Arc::ptr_eq(&base_lock, &project_write_lock(&link_str)));
        assert_eq!(canonical_dir_key(&real_dir), canonical_dir_key(&link_dir));
        let _ = std::fs::remove_dir(&link_dir);
    }

    let _ = std::fs::remove_dir_all(&base);
}
