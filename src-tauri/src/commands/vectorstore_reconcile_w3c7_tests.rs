// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use std::path::{Path, PathBuf};

use super::*;
use arrow_schema::{DataType, Field, Schema};

struct DirGuard(PathBuf);

impl DirGuard {
    fn new(tag: &str) -> Self {
        let p = std::env::temp_dir().join(format!(
            "vs-reconcile-w3c7-{tag}-{}-{}",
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

fn replace_lance_data_files_with_dirs(db_root: &Path, table_name: &str) -> usize {
    let data_dir = db_root.join(format!("{table_name}.lance")).join("data");
    let mut touched = 0usize;
    if let Ok(rd) = std::fs::read_dir(&data_dir) {
        for entry in rd.flatten() {
            let p = entry.path();
            if p.extension().and_then(|e| e.to_str()) == Some("lance") {
                // Replace data file with a directory to induce a deterministic read error
                // without triggering Lance 4.0.0 panics/OOM on malformed bytes.
                std::fs::remove_file(&p).unwrap();
                std::fs::create_dir(&p).unwrap();
                touched += 1;
            }
        }
    }
    touched
}

#[tokio::test]
async fn w3c7_corrupt_data_files_propagate_all_scan_stream_collect_errors() {
    let dir = DirGuard::new("corrupt-stream");
    let pp = dir.0.to_string_lossy().into_owned();
    let db = crate::commands::vectorstore_ann::get_or_connect_db(&pp)
        .await
        .unwrap();
    let schema = Arc::new(Schema::new(vec![
        Field::new("page_id", DataType::Utf8, false),
        Field::new("chunk_index", DataType::UInt32, false),
    ]));
    let batch = RecordBatch::try_new(
        schema,
        vec![
            Arc::new(StringArray::from(vec!["p1"])),
            Arc::new(UInt32Array::from(vec![0u32])),
        ],
    )
    .unwrap();
    let tbl = db
        .create_table(crate::commands::vectorstore_lancedb::TABLE_V2, vec![batch])
        .execute()
        .await
        .unwrap();

    let db_root = dir.0.join(".niko-buddy/lancedb");
    assert!(
        replace_lance_data_files_with_dirs(
            &db_root,
            crate::commands::vectorstore_lancedb::TABLE_V2
        ) > 0
    );
    crate::commands::vectorstore_ann::invalidate_db_conn(&pp).await;

    // L585, L615, L651, L682, L709: stream.try_next().await.ctx("Collect scan error")?
    assert!(scan_table_page_counts(&tbl).await.is_err());
    assert!(scan_distinct_page_ids(&pp).await.is_err());
    assert!(scan_existing_page_ids_for_pages(&pp, &["p1".into()])
        .await
        .is_err());
    assert!(scan_actual_chunks(&pp).await.is_err());
    assert!(scan_actual_chunks_for_pages(&pp, &["p1".into()])
        .await
        .is_err());

    crate::commands::vectorstore_ann::invalidate_db_conn(&pp).await;
}

#[tokio::test]
async fn w4_startup_reconcile_classification_rescan_and_empty_table_paths() {
    let mut expected_indexes: HashMap<String, HashSet<u32>> = HashMap::new();
    expected_indexes.insert("p-ok".into(), HashSet::from([0u32]));
    expected_indexes.insert("p-dup".into(), HashSet::from([0u32]));
    expected_indexes.insert("p-miss".into(), HashSet::from([0u32, 1u32]));
    expected_indexes.insert("p-absent".into(), HashSet::from([0u32]));

    let mut actual_scans: HashMap<String, PageChunkScan> = HashMap::new();
    actual_scans.insert(
        "p-ok".into(),
        PageChunkScan {
            total_rows: 1,
            unique_indexes: HashSet::from([0u32]),
        },
    );
    actual_scans.insert(
        "p-dup".into(),
        PageChunkScan {
            total_rows: 1,
            unique_indexes: HashSet::from([0u32]),
        },
    );
    actual_scans.insert(
        "p-miss".into(),
        PageChunkScan {
            total_rows: 1,
            unique_indexes: HashSet::from([0u32]),
        },
    );
    actual_scans.insert(
        "community:exempt".into(),
        PageChunkScan {
            total_rows: 1,
            unique_indexes: HashSet::from([0u32]),
        },
    );
    actual_scans.insert(
        "stale-del".into(),
        PageChunkScan {
            total_rows: 1,
            unique_indexes: HashSet::from([0u32]),
        },
    );

    // 1) mid_scan_mutation = true (total_rows != scanned_total) collects rescan_pages.
    let mut re_prov = HashSet::new();
    let mut deletes = Vec::new();
    let mut unchanged = Vec::new();
    let classified = classify_startup_page_scans(
        &expected_indexes,
        &actual_scans,
        99,
        5,
        &mut re_prov,
        &mut deletes,
        &mut unchanged,
    );
    assert!(!classified.fast_path_ok);
    assert!(re_prov.contains("p-absent"));
    assert_eq!(deletes, vec!["stale-del".to_string()]);
    assert!(unchanged.contains(&"community:exempt".to_string()));
    assert_eq!(classified.rescan_pages.len(), 3);

    // 2) apply_rescan_actual_chunks exercises unchanged, duplicate-pair re-provision, reupsert, and upsert.
    let expected_ids = vec![
        ExpectedChunk {
            page_id: "p-ok".into(),
            chunk_index: 0,
        },
        ExpectedChunk {
            page_id: "p-dup".into(),
            chunk_index: 0,
        },
        ExpectedChunk {
            page_id: "p-miss".into(),
            chunk_index: 0,
        },
        ExpectedChunk {
            page_id: "p-miss".into(),
            chunk_index: 1,
        },
        ExpectedChunk {
            page_id: "p-extra".into(),
            chunk_index: 0,
        },
    ];
    let mismatch_actual = vec![
        ActualChunk {
            page_id: "p-ok".into(),
            chunk_index: 0,
        },
        ActualChunk {
            page_id: "p-dup".into(),
            chunk_index: 0,
        },
        ActualChunk {
            page_id: "p-dup".into(),
            chunk_index: 0,
        },
        ActualChunk {
            page_id: "p-miss".into(),
            chunk_index: 0,
        },
        ActualChunk {
            page_id: "p-extra".into(),
            chunk_index: 0,
        },
        ActualChunk {
            page_id: "p-extra".into(),
            chunk_index: 5,
        },
    ];
    let mut rescan_list = classified.rescan_pages.clone();
    rescan_list.push("p-extra".into());
    apply_rescan_actual_chunks(
        &expected_ids,
        &rescan_list,
        &mismatch_actual,
        &mut unchanged,
        &mut re_prov,
    );
    assert!(unchanged.contains(&"p-ok".to_string()));
    assert!(!unchanged.contains(&"p-dup".to_string()));
    assert!(re_prov.contains("p-dup"));
    assert!(re_prov.contains("p-miss"));
    assert!(re_prov.contains("p-extra"));

    // 3) build_startup_reconcile_workset with missing table and empty (0-row) table.
    let dir = DirGuard::new("empty-workset");
    let pp = dir.0.to_string_lossy().into_owned();
    let expected_input = vec![ExpectedChunkInput {
        page_id: "p1".into(),
        chunk_index: 0,
        chunk_text: "hello".into(),
        heading_path: String::new(),
        embedding: vec![0.0; 4],
    }];
    let missing_ws = build_startup_reconcile_workset(&pp, expected_input.clone())
        .await
        .expect("missing table workset ok");
    assert!(missing_ws.re_provision_pages.contains("p1"));

    let db = crate::commands::vectorstore_ann::get_or_connect_db(&pp)
        .await
        .unwrap();
    let schema = Arc::new(Schema::new(vec![
        Field::new("page_id", DataType::Utf8, false),
        Field::new("chunk_index", DataType::UInt32, false),
    ]));
    let empty_batch = RecordBatch::new_empty(schema);
    let _tbl = db
        .create_table(
            crate::commands::vectorstore_lancedb::TABLE_V2,
            vec![empty_batch],
        )
        .execute()
        .await
        .unwrap();
    let zero_ws = build_startup_reconcile_workset(&pp, expected_input)
        .await
        .expect("zero-row table workset ok");
    assert!(zero_ws.re_provision_pages.contains("p1"));
    crate::commands::vectorstore_ann::invalidate_db_conn(&pp).await;
}
