// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use std::path::{Path, PathBuf};
use std::sync::Arc;

use arrow_array::{RecordBatch, StringArray};
use arrow_schema::{DataType, Field, Schema};

use super::*;
use crate::canon::store::invalidate_canon_store_cache;
use crate::canon::store_state::db_path;
use crate::canon::types::{SchemaVersion, CANON_TABLE_EDGES};

fn w3c6_corrupt_data_files(db_root: &Path, table_name: &str) -> usize {
    let data_dir = db_root.join(format!("{table_name}.lance")).join("data");
    let mut touched = 0usize;
    if let Ok(rd) = std::fs::read_dir(&data_dir) {
        for entry in rd.flatten() {
            let p = entry.path();
            if p.extension().and_then(|e| e.to_str()) == Some("lance") {
                std::fs::remove_file(&p).unwrap();
                std::fs::create_dir(&p).unwrap();
                touched += 1;
            }
        }
    }
    touched
}

#[tokio::test]
async fn w3c6_corrupt_data_triggers_meta_and_edge_stream_collect_errors() {
    let dir = std::env::temp_dir().join(format!(
        "nb-w3c6-helpers-{}-{}",
        std::process::id(),
        uuid::Uuid::new_v4().simple()
    ));
    std::fs::create_dir_all(&dir).unwrap();
    let pp = dir.to_string_lossy().to_string();
    let store = CanonStore::open(&pp).await.unwrap();
    let db_root = PathBuf::from(db_path(&pp));

    // Seed meta rows + one edge row so data/*.lance exists.
    CanonStore::save_manifest(&store.db, &SchemaManifest::new(SchemaVersion(1)))
        .await
        .unwrap();
    let mut pre = HashMap::new();
    pre.insert(CANON_TABLE_EDGES.to_string(), 1u64);
    CanonStore::save_lance_pre_migrate(&store.db, &pre)
        .await
        .unwrap();

    let edge_data = RecordBatch::try_new(
        Arc::new(Schema::new(vec![Field::new("data", DataType::Utf8, true)])),
        vec![Arc::new(StringArray::from(vec![Some("{}")]))],
    )
    .unwrap();
    let edge_tbl = store
        .db
        .create_table("w3c6_h_corrupt_edges", vec![edge_data])
        .execute()
        .await
        .unwrap();

    // Corrupt meta data files -> load_manifest (L134) & load_lance_pre_migrate (L207).
    assert!(w3c6_corrupt_data_files(&db_root, CANON_TABLE_META) > 0);
    assert!(CanonStore::load_manifest(&store.db).await.is_err());
    assert!(CanonStore::load_lance_pre_migrate(&store.db).await.is_err());

    // Corrupt edge stream table data files -> scan_edge_json_stream (L264).
    assert!(w3c6_corrupt_data_files(&db_root, "w3c6_h_corrupt_edges") > 0);
    assert!(
        scan_edge_json_stream(&edge_tbl, "true".into(), |_| Ok(true))
            .await
            .is_err()
    );

    invalidate_canon_store_cache(&pp);
    let _ = std::fs::remove_dir_all(&dir);
}
