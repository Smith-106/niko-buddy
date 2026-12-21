// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use super::*;
use arrow_array::{BooleanArray, Int32Array, RecordBatch, StringArray};
use arrow_schema::{DataType, Field, Schema};

#[tokio::test]
async fn w3c6_fts_empty_non_cjk_with_like_error_marks_degraded() {
    let dir = std::env::temp_dir().join(format!(
        "nb-canon-backend-w3c6-{}-{}",
        std::process::id(),
        uuid::Uuid::new_v4().simple()
    ));
    std::fs::create_dir_all(&dir).unwrap();
    let pp = dir.to_string_lossy().to_string();

    let lance = LanceDbCanonBackend::open(&pp).await.unwrap();

    // Seed entities table with Int32 `data` column and one NULL `fts_text` row:
    // - fts_query_with_status returns Ok((vec![], true)) for non-CJK query "nonexistent"
    //   (legacy null probe swallows the LOWER(Int32) error and sets degraded=true);
    // - recall_table_fts_or_like_lancedb falls back to fts_query_like_with_status;
    // - LIKE query fails DataFusion type check on LOWER(data) -> hits backend.rs L450-451.
    let batch = RecordBatch::try_new(
        Arc::new(Schema::new(vec![
            Field::new("archived", DataType::Boolean, true),
            Field::new("fts_text", DataType::Utf8, true),
            Field::new("data", DataType::Int32, false),
        ])),
        vec![
            Arc::new(BooleanArray::from(vec![Some(false), Some(false)])),
            Arc::new(StringArray::from(vec![Some("other"), None])),
            Arc::new(Int32Array::from(vec![1i32, 2i32])),
        ],
    )
    .unwrap();
    lance
        .inner
        .db
        .drop_table(CANON_TABLE_ENTITIES, &[])
        .await
        .unwrap();
    lance
        .inner
        .db
        .create_table(CANON_TABLE_ENTITIES, vec![batch])
        .execute()
        .await
        .unwrap();

    let (items, degraded) = lance.recall_fts("nonexistent", Some("character"), 5).await;
    assert!(items.is_empty());
    assert!(degraded);

    crate::canon::store::invalidate_canon_store_cache(&pp);
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn w3c9_in_memory_recall_fts_limits_multiple_episodes() {
    // Targets backend.rs L946-948: break out of episode loop when rank >= recall_limit.
    let mem = InMemoryCanonBackend::new();
    let mut ep1 = CanonEpisode::new("w3c9-ep-1", 1, "e1", "d1");
    ep1.summary = "共同线索甲".to_string();
    let mut ep2 = CanonEpisode::new("w3c9-ep-2", 2, "e1", "d2");
    ep2.summary = "共同线索乙".to_string();
    mem.ingest_episode(ep1).await.unwrap();
    mem.ingest_episode(ep2).await.unwrap();

    let (items, degraded) = mem.recall_fts("共同线索", Some("episode"), 1).await;
    assert!(!degraded);
    assert_eq!(items.len(), 1);
}
