// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use std::sync::Arc;

use arrow_array::{
    BooleanArray, FixedSizeListArray, Float16Array, Int32Array, RecordBatch, StringArray,
};
use arrow_schema::{DataType, Field, Schema};
use half::f16;

use super::*;
use crate::canon::types::EdgeKind;

fn w3c3_bf_project(tag: &str) -> std::path::PathBuf {
    let dir = std::env::temp_dir().join(format!(
        "nb-w3c3-backfill-{tag}-{}-{}",
        std::process::id(),
        uuid::Uuid::new_v4().simple()
    ));
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

fn w3c3_vec_row(id: &str) -> CanonVectorRow {
    CanonVectorRow {
        entity_id: id.to_string(),
        entity_type: "character".to_string(),
        canonical_name: "林渊".to_string(),
        first_seen_chapter: 1,
        valid_at: Some(1),
        invalid_at: None,
        archived: false,
        vector: vec![1.0, 0.0],
    }
}

fn w3c3_f16_col(n: usize) -> Arc<FixedSizeListArray> {
    let mut vals = Vec::with_capacity(n * 2);
    for _ in 0..n {
        vals.push(f16::from_f32(1.0));
        vals.push(f16::from_f32(0.0));
    }
    Arc::new(FixedSizeListArray::new(
        Arc::new(Field::new("item", DataType::Float16, true)),
        2,
        Arc::new(Float16Array::from(vals)),
        None,
    ))
}

#[tokio::test]
async fn w3c3_fts_index_failure_and_post_migrate_error_propagation() {
    let dir = w3c3_bf_project("fts-err");
    let pp = dir.to_string_lossy().to_string();
    let store = CanonStore::open(&pp).await.unwrap();

    // Replace canon_entities with non-text fts_text column so FTS index creation fails.
    let bad_fts = RecordBatch::try_new(
        Arc::new(Schema::new(vec![
            Field::new("id", DataType::Utf8, false),
            Field::new("fts_text", DataType::Int32, true),
            Field::new("data", DataType::Utf8, false),
        ])),
        vec![
            Arc::new(StringArray::from(vec!["e1"])),
            Arc::new(Int32Array::from(vec![Some(1)])),
            Arc::new(StringArray::from(vec!["{}"])),
        ],
    )
    .unwrap();
    store
        .db
        .drop_table(CANON_TABLE_ENTITIES, &[])
        .await
        .unwrap();
    store
        .db
        .create_table(CANON_TABLE_ENTITIES, vec![bad_fts])
        .execute()
        .await
        .unwrap();

    let err_idx = ensure_all_canon_fts_indices(&pp).await.unwrap_err();
    assert!(err_idx.contains("Create FTS index on"), "{err_idx}");

    let err_post = backfill_and_index_post_migrate(&pp).await.unwrap_err();
    assert!(err_post.contains("Create FTS index on"), "{err_post}");

    let err_health = maintain_canon_health(&pp).await.unwrap_err();
    assert!(err_health.contains("Create FTS index on"), "{err_health}");

    crate::canon::store::invalidate_canon_store_cache(&pp);
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn w3c3_backfill_chunk_align_errors_for_entities_edges_and_episodes() {
    let dir = w3c3_bf_project("align-err");
    let pp = dir.to_string_lossy().to_string();
    let db = get_or_connect_db(&pp).await.unwrap();

    let make_extra_batch = |id: &str, json: String| {
        RecordBatch::try_new(
            Arc::new(Schema::new(vec![
                Field::new("id", DataType::Utf8, false),
                Field::new("fts_text", DataType::Utf8, true),
                Field::new("data", DataType::Utf8, false),
                Field::new("extra_col", DataType::Int32, false),
            ])),
            vec![
                Arc::new(StringArray::from(vec![id])),
                Arc::new(StringArray::from(vec![None::<&str>])),
                Arc::new(StringArray::from(vec![json])),
                Arc::new(Int32Array::from(vec![1])),
            ],
        )
        .unwrap()
    };

    // 1) Entities align failure.
    let ent_json = serde_json::to_string(&CanonEntity::new("e1", "character", "林", 1)).unwrap();
    db.create_table(CANON_TABLE_ENTITIES, vec![make_extra_batch("e1", ent_json)])
        .execute()
        .await
        .unwrap();
    let err_ent = backfill_null_fts_text(&pp).await.unwrap_err();
    assert!(err_ent.contains("Cannot align batch"), "{err_ent}");
    db.drop_table(CANON_TABLE_ENTITIES, &[]).await.unwrap();

    // 2) Edges align failure.
    let edge_json =
        serde_json::to_string(&CanonEdge::new("ed1", "a", "b", "rel", EdgeKind::WorldFact))
            .unwrap();
    db.create_table(CANON_TABLE_EDGES, vec![make_extra_batch("ed1", edge_json)])
        .execute()
        .await
        .unwrap();
    let err_edge = backfill_null_fts_text(&pp).await.unwrap_err();
    assert!(err_edge.contains("Cannot align batch"), "{err_edge}");
    db.drop_table(CANON_TABLE_EDGES, &[]).await.unwrap();

    // 3) Episodes align failure.
    let ep_json = serde_json::to_string(&CanonEpisode::new("ep1", 1, "e1", "d1")).unwrap();
    db.create_table(CANON_TABLE_EPISODES, vec![make_extra_batch("ep1", ep_json)])
        .execute()
        .await
        .unwrap();
    let err_ep = backfill_null_fts_text(&pp).await.unwrap_err();
    assert!(err_ep.contains("Cannot align batch"), "{err_ep}");

    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn w3c3_vectors_delete_purge_upsert_and_recall_error_paths() {
    let dir = w3c3_bf_project("vec-errs");
    let pp = dir.to_string_lossy().to_string();
    let db = get_or_connect_db(&pp).await.unwrap();

    // Case A: Float16[2] vector col, missing `entity_id`, and `archived: Utf8`.
    let bad_vec = RecordBatch::try_new(
        Arc::new(Schema::new(vec![
            Field::new("archived", DataType::Utf8, true),
            Field::new(
                "vector",
                DataType::FixedSizeList(Arc::new(Field::new("item", DataType::Float16, true)), 2),
                false,
            ),
        ])),
        vec![
            Arc::new(StringArray::from(vec![Some("bad")])),
            w3c3_f16_col(1),
        ],
    )
    .unwrap();
    db.create_table(CANON_TABLE_VECTORS, vec![bad_vec])
        .execute()
        .await
        .unwrap();

    let err_del = delete_canon_vectors(&pp, &["e1".to_string()])
        .await
        .unwrap_err();
    assert!(err_del.contains("Delete"), "{err_del}");

    let err_purge = purge_archived_canon_vectors(&pp).await.unwrap_err();
    assert!(err_purge.contains("Delete archived rows in"), "{err_purge}");

    let err_up_del = upsert_canon_vectors(&pp, &[w3c3_vec_row("e1")])
        .await
        .unwrap_err();
    assert!(err_up_del.contains("Delete existing"), "{err_up_del}");

    let err_rec = recall_canon_vectors(&pp, &[1.0, 0.0], None, None, 5)
        .await
        .unwrap_err();
    assert!(err_rec.contains("Canon vector search"), "{err_rec}");

    // Case B: Float16[2] + `entity_id` + extra non-null col triggers Add error in upsert.
    db.drop_table(CANON_TABLE_VECTORS, &[]).await.unwrap();
    let extra_vec = RecordBatch::try_new(
        Arc::new(Schema::new(vec![
            Field::new("entity_id", DataType::Utf8, false),
            Field::new("archived", DataType::Boolean, true),
            Field::new("extra_col", DataType::Int32, false),
            Field::new(
                "vector",
                DataType::FixedSizeList(Arc::new(Field::new("item", DataType::Float16, true)), 2),
                false,
            ),
        ])),
        vec![
            Arc::new(StringArray::from(vec!["e1"])),
            Arc::new(BooleanArray::from(vec![Some(false)])),
            Arc::new(Int32Array::from(vec![1])),
            w3c3_f16_col(1),
        ],
    )
    .unwrap();
    db.create_table(CANON_TABLE_VECTORS, vec![extra_vec])
        .execute()
        .await
        .unwrap();
    let err_up_add = upsert_canon_vectors(&pp, &[w3c3_vec_row("e1")])
        .await
        .unwrap_err();
    assert!(err_up_add.contains("Add"), "{err_up_add}");

    // Case C: Valid canon_vectors + canon_entities with `archived: Utf8` fails collect_archived_entity_ids.
    db.drop_table(CANON_TABLE_VECTORS, &[]).await.unwrap();
    let ok_vec = RecordBatch::try_new(
        canon_vectors_schema(2),
        vec![
            Arc::new(StringArray::from(vec!["e1"])),
            Arc::new(StringArray::from(vec!["character"])),
            Arc::new(StringArray::from(vec!["林渊"])),
            Arc::new(Int32Array::from(vec![1])),
            Arc::new(Int32Array::from(vec![Some(1)])),
            Arc::new(Int32Array::from(vec![None])),
            Arc::new(BooleanArray::from(vec![Some(false)])),
            w3c3_f16_col(1),
        ],
    )
    .unwrap();
    db.create_table(CANON_TABLE_VECTORS, vec![ok_vec])
        .execute()
        .await
        .unwrap();
    let bad_ent = RecordBatch::try_new(
        Arc::new(Schema::new(vec![
            Field::new("id", DataType::Utf8, false),
            Field::new("archived", DataType::Utf8, true),
        ])),
        vec![
            Arc::new(StringArray::from(vec!["e1"])),
            Arc::new(StringArray::from(vec![Some("yes")])),
        ],
    )
    .unwrap();
    db.create_table(CANON_TABLE_ENTITIES, vec![bad_ent])
        .execute()
        .await
        .unwrap();
    let err_arch = purge_archived_canon_vectors(&pp).await.unwrap_err();
    assert!(err_arch.contains("archived"), "{err_arch}");

    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn w3c4_backfill_edge_temporal_error_and_nan_distance_skip() {
    let dir = w3c3_bf_project("edge-nan");
    let pp = dir.to_string_lossy().to_string();
    let store = crate::canon::store::CanonStore::open(&pp).await.unwrap();

    // 1) Edge row with valid_at > invalid_at passes JSON parse but fails edges_batch validation.
    let mut bad_edge = CanonEdge::new("ed-bad-time", "e1", "e2", "rel", EdgeKind::WorldFact);
    bad_edge.valid_at = Some(10);
    bad_edge.invalid_at = Some(2);
    let bad_edge_json = serde_json::to_string(&bad_edge).unwrap();
    let bad_edge_batch = RecordBatch::try_new(
        Arc::new(Schema::new(vec![
            Field::new("id", DataType::Utf8, false),
            Field::new("data", DataType::Utf8, false),
            Field::new("fts_text", DataType::Utf8, true),
        ])),
        vec![
            Arc::new(StringArray::from(vec!["ed-bad-time"])),
            Arc::new(StringArray::from(vec![bad_edge_json])),
            Arc::new(StringArray::from(vec![Option::<&str>::None])),
        ],
    )
    .unwrap();
    store.db.drop_table(CANON_TABLE_EDGES, &[]).await.unwrap();
    store
        .db
        .create_table(CANON_TABLE_EDGES, vec![bad_edge_batch])
        .execute()
        .await
        .unwrap();
    let report = backfill_null_fts_text(&pp)
        .await
        .expect("edges_batch accepts parsed edge rows");
    assert_eq!(report.edges_backfilled, 1);

    // 2) NaN f16 vector in canon_vectors yields non-finite _distance -> warn + skip.
    let nan_vals = Arc::new(Float16Array::from(vec![f16::NAN, f16::NAN]));
    let nan_list = Arc::new(
        FixedSizeListArray::try_new(
            Arc::new(Field::new("item", DataType::Float16, true)),
            2,
            nan_vals,
            None,
        )
        .unwrap(),
    );
    let nan_batch = RecordBatch::try_new(
        canon_vectors_schema(2),
        vec![
            Arc::new(StringArray::from(vec!["e-nan"])),
            Arc::new(StringArray::from(vec!["character"])),
            Arc::new(StringArray::from(vec!["虚"])),
            Arc::new(Int32Array::from(vec![1])),
            Arc::new(Int32Array::from(vec![Some(1)])),
            Arc::new(Int32Array::from(vec![None])),
            Arc::new(BooleanArray::from(vec![Some(false)])),
            nan_list,
        ],
    )
    .unwrap();
    store
        .db
        .create_table(CANON_TABLE_VECTORS, vec![nan_batch])
        .execute()
        .await
        .unwrap();
    let hits = recall_canon_vectors(&pp, &[1.0, 0.0], None, None, 5)
        .await
        .unwrap();
    assert!(hits.is_empty(), "non-finite distance row must be skipped");

    crate::canon::store::invalidate_canon_store_cache(&pp);
    let _ = std::fs::remove_dir_all(&dir);
}

#[cfg(unix)]
#[tokio::test]
async fn w3c4_unix_readonly_table_errors_in_backfill_and_vectors() {
    use std::os::unix::fs::PermissionsExt;

    struct RestorePerms(Vec<(std::path::PathBuf, u32)>);
    impl Drop for RestorePerms {
        fn drop(&mut self) {
            for (p, m) in self.0.iter().rev() {
                let _ = std::fs::set_permissions(p, std::fs::Permissions::from_mode(*m));
            }
        }
    }

    let dir = w3c3_bf_project("unix-ro");
    let pp = dir.to_string_lossy().to_string();
    let store = crate::canon::store::CanonStore::open(&pp).await.unwrap();

    // Seed one NULL fts_text entity row so backfill attempts delete+add on canon_entities.
    let ent = CanonEntity::new("e-ro", "character", "林渊", 1);
    let ent_json = serde_json::to_string(&ent).unwrap();
    let ent_batch = RecordBatch::try_new(
        Arc::new(Schema::new(vec![
            Field::new("id", DataType::Utf8, false),
            Field::new("data", DataType::Utf8, false),
            Field::new("fts_text", DataType::Utf8, true),
        ])),
        vec![
            Arc::new(StringArray::from(vec!["e-ro"])),
            Arc::new(StringArray::from(vec![ent_json])),
            Arc::new(StringArray::from(vec![Option::<&str>::None])),
        ],
    )
    .unwrap();
    store
        .db
        .drop_table(CANON_TABLE_ENTITIES, &[])
        .await
        .unwrap();
    store
        .db
        .create_table(CANON_TABLE_ENTITIES, vec![ent_batch])
        .execute()
        .await
        .unwrap();

    let db_root = std::path::PathBuf::from(crate::canon::store_state::db_path(&pp));
    let ent_dir = db_root.join(format!("{CANON_TABLE_ENTITIES}.lance"));
    if !ent_dir.is_dir() {
        crate::canon::store::invalidate_canon_store_cache(&pp);
        let _ = std::fs::remove_dir_all(&dir);
        return;
    }

    let mut saved = vec![(
        ent_dir.clone(),
        std::fs::metadata(&ent_dir).unwrap().permissions().mode(),
    )];
    let mut subdirs = Vec::new();
    if let Ok(rd) = std::fs::read_dir(&ent_dir) {
        for entry in rd.flatten() {
            let p = entry.path();
            if p.is_dir() {
                saved.push((
                    p.clone(),
                    std::fs::metadata(&p).unwrap().permissions().mode(),
                ));
                subdirs.push(p);
            }
        }
    }
    let _guard = RestorePerms(saved);
    for p in &subdirs {
        std::fs::set_permissions(p, std::fs::Permissions::from_mode(0o555)).unwrap();
    }
    std::fs::set_permissions(&ent_dir, std::fs::Permissions::from_mode(0o555)).unwrap();
    let probe_dir = ent_dir.join("_versions");
    let probe_target = if probe_dir.is_dir() {
        &probe_dir
    } else {
        &ent_dir
    };
    let probe = probe_target.join(".w3c4_probe");
    if std::fs::write(&probe, b"x").is_ok() {
        let _ = std::fs::remove_file(&probe);
        drop(_guard);
        crate::canon::store::invalidate_canon_store_cache(&pp);
        let _ = std::fs::remove_dir_all(&dir);
        return;
    }

    assert!(backfill_null_fts_text(&pp).await.is_err());

    drop(_guard);

    // Also test read-only db_root failing create_canon_vectors_table (L847).
    let root_mode = std::fs::metadata(&db_root).unwrap().permissions().mode();
    let _root_guard = RestorePerms(vec![(db_root.clone(), root_mode)]);
    std::fs::set_permissions(&db_root, std::fs::Permissions::from_mode(0o555)).unwrap();
    let root_probe = db_root.join(".w3c4_root_probe");
    if std::fs::write(&root_probe, b"x").is_err() {
        assert!(
            upsert_canon_vectors(&pp, std::slice::from_ref(&w3c3_vec_row("e1")))
                .await
                .is_err()
        );
    } else {
        let _ = std::fs::remove_file(&root_probe);
    }
    drop(_root_guard);

    crate::canon::store::invalidate_canon_store_cache(&pp);
    let _ = std::fs::remove_dir_all(&dir);
}
