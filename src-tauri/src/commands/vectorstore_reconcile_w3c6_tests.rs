// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use super::*;
use arrow_array::Int32Array;
use arrow_schema::{DataType, Field, Schema};

struct DirGuard(std::path::PathBuf);

impl DirGuard {
    fn new(tag: &str) -> Self {
        let p = std::env::temp_dir().join(format!(
            "vs-reconcile-w3c6-{tag}-{}-{}",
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

fn expected_input(page_id: &str, chunk_index: u32) -> ExpectedChunkInput {
    ExpectedChunkInput {
        page_id: page_id.to_string(),
        chunk_index,
        chunk_text: "t".to_string(),
        heading_path: "# H".to_string(),
        embedding: vec![1.0, 0.0],
    }
}

#[tokio::test]
async fn w3c6_wrong_column_types_and_blocked_open_propagate_all_qmarks() {
    // 1) page_id: Int32 -> Select(["page_id"]) succeeds, StringArray downcast fails (L589, L619, L655).
    let int_pid_dir = DirGuard::new("int-pid");
    let int_pp = int_pid_dir.0.to_string_lossy().into_owned();
    let db = super::super::vectorstore_ann::get_or_connect_db(&int_pp)
        .await
        .unwrap();
    let int_schema = Arc::new(Schema::new(vec![
        Field::new("page_id", DataType::Int32, false),
        Field::new("chunk_index", DataType::UInt32, false),
    ]));
    let int_batch = RecordBatch::try_new(
        int_schema,
        vec![
            Arc::new(Int32Array::from(vec![1i32])),
            Arc::new(UInt32Array::from(vec![0u32])),
        ],
    )
    .unwrap();
    db.create_table(super::super::vectorstore_lancedb::TABLE_V2, vec![int_batch])
        .execute()
        .await
        .unwrap();
    super::super::vectorstore_ann::invalidate_db_conn(&int_pp).await;
    let int_tbl = open_table_v2_if_exists(&int_pp, crate::fs_scope::Access::Read)
        .await
        .unwrap()
        .expect("table");
    assert_eq!(
        scan_table_page_counts(&int_tbl)
            .await
            .err()
            .expect("non-string page_id column must fail"),
        "Missing page_id column"
    );
    assert_eq!(
        scan_distinct_page_ids(&int_pp).await.unwrap_err(),
        "Missing page_id column"
    );
    assert!(scan_existing_page_ids_for_pages(&int_pp, &["p1".into()])
        .await
        .is_err());

    // 2) page_id: Utf8, chunk_index: Utf8 -> page count scan succeeds, collect_actual_chunk_batch fails
    //    (L683, L710, L811, L848).
    let str_idx_dir = DirGuard::new("str-idx");
    let str_pp = str_idx_dir.0.to_string_lossy().into_owned();
    let sdb = super::super::vectorstore_ann::get_or_connect_db(&str_pp)
        .await
        .unwrap();
    let s_schema = Arc::new(Schema::new(vec![
        Field::new("page_id", DataType::Utf8, false),
        Field::new("chunk_index", DataType::Utf8, false),
    ]));
    let s_batch = RecordBatch::try_new(
        s_schema,
        vec![
            Arc::new(StringArray::from(vec!["p1"])),
            Arc::new(StringArray::from(vec!["zero"])),
        ],
    )
    .unwrap();
    sdb.create_table(super::super::vectorstore_lancedb::TABLE_V2, vec![s_batch])
        .execute()
        .await
        .unwrap();
    super::super::vectorstore_ann::invalidate_db_conn(&str_pp).await;

    assert_eq!(
        scan_actual_chunks(&str_pp).await.unwrap_err(),
        "Missing chunk_index column"
    );
    assert_eq!(
        scan_actual_chunks_for_pages(&str_pp, &["p1".into()])
            .await
            .unwrap_err(),
        "Missing chunk_index column"
    );
    // Count mismatch (1 actual vs 2 expected) forces L811 scan_actual_chunks_for_pages Err.
    assert!(build_startup_reconcile_workset(
        &str_pp,
        vec![expected_input("p1", 0), expected_input("p1", 1)],
    )
    .await
    .is_err());
    // L848: measure_post_reconcile_drift propagates scan_actual_chunks_for_pages Err.
    assert!(measure_post_reconcile_drift(
        &str_pp,
        vec![ExpectedChunk {
            page_id: "p1".into(),
            chunk_index: 0,
        }],
        &["p1".into()],
    )
    .await
    .is_err());

    // 3) Blocked .niko-buddy file triggers open_table_v2_if_exists Err at L638 and L696.
    let blk = DirGuard::new("blocked");
    std::fs::write(blk.0.join(".niko-buddy"), b"file").unwrap();
    let bpp = blk.0.to_string_lossy().into_owned();
    assert!(scan_existing_page_ids_for_pages(&bpp, &["p1".into()])
        .await
        .is_err());
    assert!(scan_actual_chunks_for_pages(&bpp, &["p1".into()])
        .await
        .is_err());

    // 4) Deleted table directory with cached handle exercises L760 count_rows Err.
    let stale = DirGuard::new("stale-count");
    let spp = stale.0.to_string_lossy().into_owned();
    let stdb = super::super::vectorstore_ann::get_or_connect_db(&spp)
        .await
        .unwrap();
    let ok_schema = Arc::new(Schema::new(vec![
        Field::new("page_id", DataType::Utf8, false),
        Field::new("chunk_index", DataType::UInt32, false),
    ]));
    let ok_batch = RecordBatch::try_new(
        ok_schema,
        vec![
            Arc::new(StringArray::from(vec!["p1"])),
            Arc::new(UInt32Array::from(vec![0u32])),
        ],
    )
    .unwrap();
    let ok_tbl = stdb
        .create_table(super::super::vectorstore_lancedb::TABLE_V2, vec![ok_batch])
        .execute()
        .await
        .unwrap();
    let epoch = super::super::vectorstore_ann::db_conn_cache_epoch();
    super::super::vectorstore_ann::put_cached_table_v2_f16(&spp, ok_tbl, 2, epoch).await;
    let _ = std::fs::remove_dir_all(stale.0.join(".niko-buddy/lancedb/wiki_chunks_v2.lance"));
    let _ = build_startup_reconcile_workset(&spp, vec![expected_input("p1", 0)]).await;

    super::super::vectorstore_ann::invalidate_db_conn(&int_pp).await;
    super::super::vectorstore_ann::invalidate_db_conn(&str_pp).await;
    super::super::vectorstore_ann::invalidate_db_conn(&bpp).await;
    super::super::vectorstore_ann::invalidate_db_conn(&spp).await;
}
