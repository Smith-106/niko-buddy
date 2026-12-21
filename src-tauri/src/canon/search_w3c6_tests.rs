// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use std::path::{Path, PathBuf};
use std::sync::Arc;

use arrow_array::{BooleanArray, FixedSizeListArray, Float32Array, RecordBatch, StringArray};
use arrow_schema::{DataType, Field, Schema};

use super::*;

fn w3c6_search_dir(tag: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!(
        "nb-w3c6-search-{tag}-{}-{}",
        std::process::id(),
        uuid::Uuid::new_v4().simple()
    ));
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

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

#[test]
fn w3c6_row_matches_safe_fts_empty_tokenized_query_returns_false() {
    let ent = CanonEntity::new("e1", "character", "林渊", 1);
    let json = serde_json::to_string(&ent).unwrap();
    // Non-empty punctuation-only term produces empty query_tokens after tokenize_fts_query (L1133).
    assert!(!row_matches_safe_fts(CanonFtsTable::Entities, &json, "!!!"));
    assert!(!row_matches_safe_fts(CanonFtsTable::Entities, &json, "---"));
}

#[tokio::test]
async fn w3c6_open_fts_like_and_vector_query_error_and_nan_paths() {
    let dir = w3c6_search_dir("errs");
    let pp = dir.to_string_lossy().to_string();

    // 1) CanonSearch::open on child of regular file hits get_or_open_connection error (L711).
    let blocker = dir.join("not-a-dir");
    std::fs::write(&blocker, b"x").unwrap();
    let bad_proj = blocker.join("proj").to_string_lossy().to_string();
    assert!(CanonSearch::open(&bad_proj).await.is_err());

    // 2) Valid CanonSearch with canon_entities (FTS), canon_edges (LIKE), and canon_episodes (Vector).
    let search = CanonSearch::open(&pp).await.unwrap();
    let db_root = PathBuf::from(db_path(&pp));

    // Entities with fts_text -> build FTS index, then corrupt data file to hit FTS collect/query & LIKE degraded probe (L806/L809, L871-L875).
    let ent_json = serde_json::to_string(&CanonEntity::new("e1", "character", "林渊", 1)).unwrap();
    let ent_batch = RecordBatch::try_new(
        Arc::new(Schema::new(vec![
            Field::new("archived", DataType::Boolean, true),
            Field::new("fts_text", DataType::Utf8, true),
            Field::new("data", DataType::Utf8, false),
        ])),
        vec![
            Arc::new(BooleanArray::from(vec![Some(false)])),
            Arc::new(StringArray::from(vec![Some("林渊")])),
            Arc::new(StringArray::from(vec![ent_json])),
        ],
    )
    .unwrap();
    search
        .db
        .create_table(CANON_TABLE_ENTITIES, vec![ent_batch])
        .execute()
        .await
        .unwrap();
    let _ = search
        .fts_query_with_status(CanonFtsTable::Entities, "林渊", 5)
        .await
        .unwrap();
    assert!(w3c6_corrupt_data_files(&db_root, CANON_TABLE_ENTITIES) > 0);
    assert!(search
        .fts_query_with_status(CanonFtsTable::Entities, "林渊", 5)
        .await
        .is_err());
    // Invalidate search cache entry meta so LIKE probes the corrupted table and hits L871-L875 degraded branch.
    crate::canon::search_io::invalidate_canon_search_caches(Some(&pp));
    let search_like = CanonSearch::open(&pp).await.unwrap();
    assert!(search_like
        .fts_query_like_with_status(CanonFtsTable::Entities, "林渊", 5)
        .await
        .is_err());

    // Edges without fts_text -> corrupt data file hits L909 fts like collect error.
    let edge_batch = RecordBatch::try_new(
        Arc::new(Schema::new(vec![
            Field::new("archived", DataType::Boolean, true),
            Field::new("data", DataType::Utf8, false),
        ])),
        vec![
            Arc::new(BooleanArray::from(vec![Some(false)])),
            Arc::new(StringArray::from(vec![r#"{"id":"ed1"}"#])),
        ],
    )
    .unwrap();
    search_like
        .db
        .create_table(CANON_TABLE_EDGES, vec![edge_batch])
        .execute()
        .await
        .unwrap();
    assert!(w3c6_corrupt_data_files(&db_root, CANON_TABLE_EDGES) > 0);
    assert!(search_like
        .fts_query_like_with_status(CanonFtsTable::Edges, "ed1", 5)
        .await
        .is_err());

    // Episodes with Float32[2] vector -> test NaN/Inf distance skip (L1022-L1025) and corrupt data collect error (L994).
    let vec_vals = Arc::new(Float32Array::from(vec![f32::NAN, f32::NAN, 1.0, 0.0]));
    let vec_col = Arc::new(
        FixedSizeListArray::try_new(
            Arc::new(Field::new("item", DataType::Float32, true)),
            2,
            vec_vals,
            None,
        )
        .unwrap(),
    );
    let ep_batch = RecordBatch::try_new(
        Arc::new(Schema::new(vec![
            Field::new("archived", DataType::Boolean, true),
            Field::new("data", DataType::Utf8, false),
            Field::new(
                "vector",
                DataType::FixedSizeList(Arc::new(Field::new("item", DataType::Float32, true)), 2),
                true,
            ),
        ])),
        vec![
            Arc::new(BooleanArray::from(vec![Some(false), Some(false)])),
            Arc::new(StringArray::from(vec![
                r#"{"id":"ep-nan","chapter_number":1,"archived":false}"#,
                r#"{"id":"ep-ok","chapter_number":2,"archived":false}"#,
            ])),
            vec_col,
        ],
    )
    .unwrap();
    search_like
        .db
        .create_table(CANON_TABLE_EPISODES, vec![ep_batch])
        .execute()
        .await
        .unwrap();
    let _ = search_like
        .vector_query(CanonFtsTable::Episodes, vec![1.0, 0.0], 5, "vector")
        .await
        .unwrap();
    assert!(w3c6_corrupt_data_files(&db_root, CANON_TABLE_EPISODES) > 0);
    assert!(search_like
        .vector_query(CanonFtsTable::Episodes, vec![1.0, 0.0], 5, "vector")
        .await
        .is_err());

    crate::canon::search_io::invalidate_canon_search_caches(Some(&pp));
    let _ = std::fs::remove_dir_all(&dir);
}
