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
