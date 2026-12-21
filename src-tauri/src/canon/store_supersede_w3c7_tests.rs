// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use std::path::{Path, PathBuf};
use std::sync::Arc;

use arrow_array::{RecordBatch, StringArray};
use arrow_schema::{DataType, Field, Schema};

use super::*;
use crate::canon::store::invalidate_canon_store_cache;
use crate::canon::store_state::db_path;
use crate::canon::types::{EdgeKind, CANON_TABLE_EDGES};

struct TempProject(PathBuf);

impl TempProject {
    fn new(tag: &str) -> Self {
        let dir = std::env::temp_dir().join(format!(
            "nb-w3c7-supersede-{tag}-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        Self(dir)
    }

    fn path_str(&self) -> String {
        self.0.to_string_lossy().to_string()
    }
}

impl Drop for TempProject {
    fn drop(&mut self) {
        invalidate_canon_store_cache(&self.path_str());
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
                // Replace data file with a directory to avoid Lance 4.0.0 panics/OOM on corrupt bytes.
                std::fs::remove_file(&p).unwrap();
                std::fs::create_dir(&p).unwrap();
                touched += 1;
            }
        }
    }
    touched
}

#[tokio::test]
async fn w3c7_precheck_old_edges_propagates_stream_collect_and_bad_json_errors() {
    let tmp = TempProject::new("precheck");
    let pp = tmp.path_str();
    let store = CanonStore::open(&pp).await.unwrap();

    // 1) L51: read_edges(&batches)? fails on corrupt JSON row in precheck.
    let bad_batch = RecordBatch::try_new(
        Arc::new(Schema::new(vec![
            Field::new("id", DataType::Utf8, false),
            Field::new("data", DataType::Utf8, false),
        ])),
        vec![
            Arc::new(StringArray::from(vec!["bad-edge"])),
            Arc::new(StringArray::from(vec!["{corrupt"])),
        ],
    )
    .unwrap();
    let bad_table = store
        .db
        .create_table("w3c7_precheck_bad_json", vec![bad_batch])
        .execute()
        .await
        .unwrap();
    let json_err = store
        .precheck_supersede_old_edges(&bad_table, &["bad-edge".to_string()], 5)
        .await;
    assert!(json_err.is_err());

    // 2) L50: collect precheck old edges fails when data/*.lance is replaced with a directory.
    let mut edge = CanonEdge::new("e1", "s1", "t1", "KNOWS", EdgeKind::WorldFact);
    edge.valid_at = Some(1);
    store.upsert_edge(edge).await.unwrap();
    let edge_table = store
        .db
        .open_table(CANON_TABLE_EDGES)
        .execute()
        .await
        .unwrap();
    let db_root = PathBuf::from(db_path(&pp));
    assert!(replace_lance_data_files_with_dirs(&db_root, CANON_TABLE_EDGES) > 0);
    let collect_err = store
        .precheck_supersede_old_edges(&edge_table, &["e1".to_string()], 5)
        .await
        .expect_err("corrupt data file must fail precheck collect");
    assert!(
        collect_err.contains("collect precheck old edges"),
        "{collect_err}"
    );
}
