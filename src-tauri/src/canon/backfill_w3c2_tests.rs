// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use std::sync::Arc;

use arrow_array::{
    FixedSizeListArray, Float16Array, Float32Array, Int32Array, RecordBatch, StringArray,
};
use arrow_schema::{DataType, Field, Schema};
use half::f16;

use super::*;

fn w3c2_bf_project(tag: &str) -> std::path::PathBuf {
    let dir = std::env::temp_dir().join(format!(
        "nb-w3c2-backfill-{tag}-{}-{}",
        std::process::id(),
        uuid::Uuid::new_v4().simple()
    ));
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

#[tokio::test]
async fn w3c2_recall_canon_vectors_skips_type_mismatch_and_non_finite_distance() {
    let dir = w3c2_bf_project("recall-skip");
    let pp = dir.to_string_lossy().to_string();
    let db = get_or_connect_db(&pp).await.unwrap();

    // Seed two valid entities (character + item) and one zero/NaN vector row to test skip arms.
    let vec_vals = Float16Array::from(vec![
        f16::from_f32(1.0),
        f16::from_f32(0.0),
        f16::from_f32(0.0),
        f16::from_f32(1.0),
        f16::from_f32(f32::NAN),
        f16::from_f32(f32::NAN),
    ]);
    let batch = RecordBatch::try_new(
        canon_vectors_schema(2),
        vec![
            Arc::new(StringArray::from(vec!["c1", "i1", "nan1"])),
            Arc::new(StringArray::from(vec!["character", "item", "item"])),
            Arc::new(StringArray::from(vec!["林渊", "青锋", "坏向量"])),
            Arc::new(Int32Array::from(vec![1, 2, 3])),
            Arc::new(Int32Array::from(vec![Some(1), Some(2), None])),
            Arc::new(Int32Array::from(vec![None, None, None])),
            Arc::new(BooleanArray::from(vec![
                Some(false),
                Some(false),
                Some(false),
            ])),
            Arc::new(FixedSizeListArray::new(
                Arc::new(Field::new("item", DataType::Float16, true)),
                2,
                Arc::new(vec_vals),
                None,
            )),
        ],
    )
    .unwrap();
    db.create_table(CANON_TABLE_VECTORS, vec![batch])
        .execute()
        .await
        .unwrap();

    // Filtering by "item" skips "character" row and skips NaN distance if LanceDB returns it.
    let hits = recall_canon_vectors(&pp, &[1.0, 0.0], Some("item"), Some(5), 5)
        .await
        .unwrap();
    assert!(hits.iter().any(|h| h.id == "entity::i1"), "{hits:?}");
    assert!(!hits.iter().any(|h| h.id == "entity::c1"), "{hits:?}");
    assert!(!hits.iter().any(|h| h.id == "entity::nan1"), "{hits:?}");

    // Empty embedding / zero limit / episode filter short-circuit to empty Ok.
    assert!(recall_canon_vectors(&pp, &[], None, None, 5)
        .await
        .unwrap()
        .is_empty());
    assert!(recall_canon_vectors(&pp, &[1.0, 0.0], None, None, 0)
        .await
        .unwrap()
        .is_empty());
    assert!(
        recall_canon_vectors(&pp, &[1.0, 0.0], Some("episode"), None, 5)
            .await
            .unwrap()
            .is_empty()
    );

    // Direct check of distance conversion edge cases.
    assert!(canon_distance_to_score(f32::NAN).is_none());
    assert!(canon_distance_to_score(f32::INFINITY).is_none());
    assert!(canon_distance_to_score(-0.5).is_some());

    // Recall on table missing _distance / required columns returns Err cleanly.
    let dir2 = w3c2_bf_project("recall-bad-cols");
    let pp2 = dir2.to_string_lossy().to_string();
    let db2 = get_or_connect_db(&pp2).await.unwrap();
    let bad_batch = RecordBatch::try_new(
        Arc::new(Schema::new(vec![
            Field::new("entity_id", DataType::Utf8, false),
            Field::new(
                "vector",
                DataType::FixedSizeList(Arc::new(Field::new("item", DataType::Float32, true)), 2),
                false,
            ),
        ])),
        vec![
            Arc::new(StringArray::from(vec!["x"])),
            Arc::new(FixedSizeListArray::new(
                Arc::new(Field::new("item", DataType::Float32, true)),
                2,
                Arc::new(Float32Array::from(vec![1.0, 0.0])),
                None,
            )),
        ],
    )
    .unwrap();
    db2.create_table(CANON_TABLE_VECTORS, vec![bad_batch])
        .execute()
        .await
        .unwrap();
    assert!(recall_canon_vectors(&pp2, &[1.0, 0.0], None, None, 5)
        .await
        .is_err());

    let _ = std::fs::remove_dir_all(&dir);
    let _ = std::fs::remove_dir_all(&dir2);
}

#[tokio::test]
async fn w3c2_backfill_and_maintain_error_paths_and_align_edges() {
    let dir = w3c2_bf_project("err-paths");
    let pp = dir.to_string_lossy().to_string();
    let store = CanonStore::open(&pp).await.unwrap();
    store
        .upsert_entity(CanonEntity::new("e1", "character", "林", 1))
        .await
        .unwrap();

    // Full post-migrate and health maintenance run on clean store.
    let post = backfill_and_index_post_migrate(&pp).await.unwrap();
    assert_eq!(post.entities_backfilled, 0);
    let maintained = maintain_canon_health(&pp).await.unwrap();
    assert!(maintained.compacted);

    // Non-existent parent file blocks DB open across backfill / index / purge / delete.
    let blocker = dir.join("file-as-dir");
    std::fs::write(&blocker, b"x").unwrap();
    let bad_pp = blocker.to_string_lossy().to_string();
    assert!(backfill_null_fts_text(&bad_pp).await.is_err());
    assert!(ensure_all_canon_fts_indices(&bad_pp).await.is_err());
    assert!(backfill_and_index_post_migrate(&bad_pp).await.is_err());
    assert!(maintain_canon_health(&bad_pp).await.is_err());
    assert!(purge_archived_canon_vectors(&bad_pp).await.is_err());
    assert!(delete_canon_vectors(&bad_pp, &["e1".to_string()])
        .await
        .is_err());

    // read_id_and_data_rows skips null/empty/duplicate ids and rejects missing columns.
    let no_id = RecordBatch::try_new(
        Arc::new(Schema::new(vec![Field::new("data", DataType::Utf8, true)])),
        vec![Arc::new(StringArray::from(vec![Some("{}")]))],
    )
    .unwrap();
    assert!(read_id_and_data_rows(&[no_id]).is_err());

    let no_data = RecordBatch::try_new(
        Arc::new(Schema::new(vec![Field::new("id", DataType::Utf8, true)])),
        vec![Arc::new(StringArray::from(vec![Some("1")]))],
    )
    .unwrap();
    assert!(read_id_and_data_rows(&[no_data]).is_err());

    crate::canon::store::invalidate_canon_store_cache(&pp);
    let _ = std::fs::remove_dir_all(&dir);
}
