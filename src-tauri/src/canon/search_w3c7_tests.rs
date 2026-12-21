// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use std::path::PathBuf;
use std::sync::Arc;

use arrow_array::{BooleanArray, FixedSizeListArray, RecordBatch, StringArray};
use arrow_schema::{DataType, Field, Schema};

use super::*;

struct TempSearchDir(PathBuf);

impl TempSearchDir {
    fn new(tag: &str) -> Self {
        let dir = std::env::temp_dir().join(format!(
            "nb-w3c7-search-{tag}-{}-{}",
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

impl Drop for TempSearchDir {
    fn drop(&mut self) {
        crate::canon::search_io::invalidate_canon_search_caches(Some(&self.path_str()));
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

#[tokio::test]
async fn w3c7_vector_query_handles_nullable_and_infinite_distance_rows() {
    // Targets L1022-1025 (non-finite _distance) and L1029 (missing/NULL _distance fallback).
    let dir = TempSearchDir::new("vec-null-inf");
    let pp = dir.path_str();
    let search = CanonSearch::open(&pp).await.unwrap();

    let vec_arr = FixedSizeListArray::from_iter_primitive::<arrow_array::types::Float32Type, _, _>(
        vec![
            None,
            Some(vec![Some(f32::INFINITY), Some(f32::NEG_INFINITY)]),
            Some(vec![Some(1.0f32), Some(0.0f32)]),
        ],
        2,
    );
    let vec_col = Arc::new(vec_arr);
    let batch = RecordBatch::try_new(
        Arc::new(Schema::new(vec![
            Field::new("archived", DataType::Boolean, true),
            Field::new("data", DataType::Utf8, false),
            Field::new("vector", vec_col.data_type().clone(), true),
        ])),
        vec![
            Arc::new(BooleanArray::from(vec![
                Some(false),
                Some(false),
                Some(false),
            ])),
            Arc::new(StringArray::from(vec![
                r#"{"id":"ep-null","chapter_number":1,"archived":false}"#,
                r#"{"id":"ep-inf","chapter_number":2,"archived":false}"#,
                r#"{"id":"ep-ok","chapter_number":3,"archived":false}"#,
            ])),
            vec_col,
        ],
    )
    .unwrap();
    search
        .db
        .create_table(CANON_TABLE_EPISODES, vec![batch])
        .execute()
        .await
        .unwrap();

    let items = search
        .vector_query(CanonFtsTable::Episodes, vec![1.0, 0.0], 10, "vector")
        .await
        .unwrap();
    assert!(items.iter().any(|it| it.id == "ep-ok"));
}
