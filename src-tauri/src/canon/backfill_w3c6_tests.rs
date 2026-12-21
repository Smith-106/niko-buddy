// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use std::path::{Path, PathBuf};
use std::sync::Arc;

use arrow_array::{
    BooleanArray, FixedSizeListArray, Float16Array, Int32Array, RecordBatch, StringArray,
};
use arrow_schema::{DataType, Field, Schema};
use half::f16;

use super::*;

fn w3c6_bf_project(tag: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!(
        "nb-w3c6-backfill-{tag}-{}-{}",
        std::process::id(),
        uuid::Uuid::new_v4().simple()
    ));
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

fn w3c6_vec_row(id: &str, v: Vec<f32>) -> CanonVectorRow {
    CanonVectorRow {
        entity_id: id.to_string(),
        entity_type: "character".to_string(),
        canonical_name: "林渊".to_string(),
        first_seen_chapter: 1,
        valid_at: Some(1),
        invalid_at: None,
        archived: false,
        vector: v,
    }
}

fn w3c6_corrupt_table_manifests(db_root: &Path, table_name: &str) -> usize {
    let versions_dir = db_root
        .join(format!("{table_name}.lance"))
        .join("_versions");
    let mut touched = 0usize;
    if let Ok(rd) = std::fs::read_dir(&versions_dir) {
        for entry in rd.flatten() {
            let p = entry.path();
            if p.extension().and_then(|e| e.to_str()) == Some("manifest") {
                // Replace manifest with a directory so Lance fails open cleanly instead of
                // hitting Lance 4.0.0's footer offset underflow panic on malformed bytes.
                std::fs::remove_file(&p).unwrap();
                std::fs::create_dir(&p).unwrap();
                touched += 1;
            }
        }
    }
    touched
}

fn w3c6_corrupt_table_data_files(db_root: &Path, table_name: &str) -> usize {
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
async fn w3c6_corrupt_manifests_trigger_open_table_errors() {
    // 1) Corrupt canon_entities manifest -> backfill, FTS index, maintain_canon_health, collect_archived_entity_ids.
    let dir1 = w3c6_bf_project("manifest-ent");
    let pp1 = dir1.to_string_lossy().to_string();
    let store1 = CanonStore::open(&pp1).await.unwrap();
    upsert_canon_vectors(&pp1, &[w3c6_vec_row("e1", vec![1.0, 0.0])])
        .await
        .unwrap();
    let db_root1 = PathBuf::from(crate::canon::store_state::db_path(&pp1));
    assert!(w3c6_corrupt_table_manifests(&db_root1, CANON_TABLE_ENTITIES) > 0);
    drop(store1);

    assert!(backfill_null_fts_text(&pp1)
        .await
        .unwrap_err()
        .contains("Open"));
    assert!(ensure_all_canon_fts_indices(&pp1)
        .await
        .unwrap_err()
        .contains("Open"));
    assert!(purge_archived_canon_vectors(&pp1)
        .await
        .unwrap_err()
        .contains("Open"));
    // Cached CanonStore lets maintain_canon_health reach backfill_null_fts_text (L413).
    assert!(maintain_canon_health(&pp1).await.is_err());

    crate::canon::store::invalidate_canon_store_cache(&pp1);
    let _ = std::fs::remove_dir_all(&dir1);

    // 2) Corrupt canon_vectors manifest while core tables remain healthy.
    let dir2 = w3c6_bf_project("manifest-vec");
    let pp2 = dir2.to_string_lossy().to_string();
    let _store2 = CanonStore::open(&pp2).await.unwrap();
    upsert_canon_vectors(&pp2, &[w3c6_vec_row("e1", vec![1.0, 0.0])])
        .await
        .unwrap();
    let db_root2 = PathBuf::from(crate::canon::store_state::db_path(&pp2));
    assert!(w3c6_corrupt_table_manifests(&db_root2, CANON_TABLE_VECTORS) > 0);

    assert!(delete_canon_vectors(&pp2, &["e1".to_string()])
        .await
        .unwrap_err()
        .contains("Open"));
    assert!(purge_archived_canon_vectors(&pp2)
        .await
        .unwrap_err()
        .contains("Open"));
    assert!(
        upsert_canon_vectors(&pp2, &[w3c6_vec_row("e2", vec![0.0, 1.0])])
            .await
            .unwrap_err()
            .contains("Open")
    );
    assert!(recall_canon_vectors(&pp2, &[1.0, 0.0], None, None, 5)
        .await
        .unwrap_err()
        .contains("Open"));
    // Core tables are valid so maintain_canon_health reaches L417 purge_archived_canon_vectors.
    assert!(maintain_canon_health(&pp2).await.is_err());

    crate::canon::store::invalidate_canon_store_cache(&pp2);
    let _ = std::fs::remove_dir_all(&dir2);
}

#[tokio::test]
async fn w3c6_corrupt_data_files_trigger_collect_errors_and_zero_vec_recall() {
    // 1) Corrupt canon_entities data file with NULL fts_text and archived row.
    let dir1 = w3c6_bf_project("data-ent");
    let pp1 = dir1.to_string_lossy().to_string();
    let store1 = CanonStore::open(&pp1).await.unwrap();
    let ent_batch = RecordBatch::try_new(
        Arc::new(Schema::new(vec![
            Field::new("id", DataType::Utf8, false),
            Field::new("data", DataType::Utf8, false),
            Field::new("fts_text", DataType::Utf8, true),
            Field::new("archived", DataType::Boolean, true),
        ])),
        vec![
            Arc::new(StringArray::from(vec!["e1"])),
            Arc::new(StringArray::from(vec!["{}"])),
            Arc::new(StringArray::from(vec![Option::<&str>::None])),
            Arc::new(BooleanArray::from(vec![Some(true)])),
        ],
    )
    .unwrap();
    store1
        .db
        .drop_table(CANON_TABLE_ENTITIES, &[])
        .await
        .unwrap();
    store1
        .db
        .create_table(CANON_TABLE_ENTITIES, vec![ent_batch])
        .execute()
        .await
        .unwrap();
    upsert_canon_vectors(&pp1, &[w3c6_vec_row("e1", vec![1.0, 0.0])])
        .await
        .unwrap();
    let db_root1 = PathBuf::from(crate::canon::store_state::db_path(&pp1));
    assert!(w3c6_corrupt_table_data_files(&db_root1, CANON_TABLE_ENTITIES) > 0);
    assert!(backfill_null_fts_text(&pp1).await.is_err());
    assert!(purge_archived_canon_vectors(&pp1).await.is_err());
    crate::canon::store::invalidate_canon_store_cache(&pp1);
    let _ = std::fs::remove_dir_all(&dir1);

    // 2) Corrupt canon_vectors data file -> recall_canon_vectors collect error (L927).
    let dir2 = w3c6_bf_project("data-vec");
    let pp2 = dir2.to_string_lossy().to_string();
    upsert_canon_vectors(&pp2, &[w3c6_vec_row("e1", vec![1.0, 0.0])])
        .await
        .unwrap();
    let db_root2 = PathBuf::from(crate::canon::store_state::db_path(&pp2));
    assert!(w3c6_corrupt_table_data_files(&db_root2, CANON_TABLE_VECTORS) > 0);
    assert!(recall_canon_vectors(&pp2, &[1.0, 0.0], None, None, 5)
        .await
        .is_err());
    crate::canon::store::invalidate_canon_store_cache(&pp2);
    let _ = std::fs::remove_dir_all(&dir2);

    // 3) Zero/Inf Float16 vector in canon_vectors for non-finite cosine distance branch.
    let dir3 = w3c6_bf_project("zero-inf-vec");
    let pp3 = dir3.to_string_lossy().to_string();
    let db3 = get_or_connect_db(&pp3).await.unwrap();
    let vals = Arc::new(Float16Array::from(vec![
        f16::from_f32(0.0),
        f16::from_f32(0.0),
        f16::INFINITY,
        f16::NEG_INFINITY,
    ]));
    let vec_col = Arc::new(
        FixedSizeListArray::try_new(
            Arc::new(Field::new("item", DataType::Float16, true)),
            2,
            vals,
            None,
        )
        .unwrap(),
    );
    let batch = RecordBatch::try_new(
        canon_vectors_schema(2),
        vec![
            Arc::new(StringArray::from(vec!["e-zero", "e-inf"])),
            Arc::new(StringArray::from(vec!["character", "character"])),
            Arc::new(StringArray::from(vec!["零", "极"])),
            Arc::new(Int32Array::from(vec![1, 1])),
            Arc::new(Int32Array::from(vec![Some(1), Some(1)])),
            Arc::new(Int32Array::from(vec![None, None])),
            Arc::new(BooleanArray::from(vec![Some(false), Some(false)])),
            vec_col,
        ],
    )
    .unwrap();
    db3.create_table(CANON_TABLE_VECTORS, vec![batch])
        .execute()
        .await
        .unwrap();
    let _ = recall_canon_vectors(&pp3, &[1.0, 0.0], None, None, 5).await;
    crate::canon::store::invalidate_canon_store_cache(&pp3);
    let _ = std::fs::remove_dir_all(&dir3);
}

#[cfg(unix)]
#[tokio::test]
async fn w3c6_unix_unreadable_db_root_and_readonly_data_and_compact() {
    use std::os::unix::fs::PermissionsExt;

    struct RestorePerms(Vec<(PathBuf, u32)>);
    impl Drop for RestorePerms {
        fn drop(&mut self) {
            for (p, m) in self.0.iter().rev() {
                let _ = std::fs::set_permissions(p, std::fs::Permissions::from_mode(*m));
            }
        }
    }

    // A) chmod 0o000 on db_root triggers list-tables errors (L336, L358, L615, L726, L809, L878).
    let dir_a = w3c6_bf_project("unix-db-root");
    let pp_a = dir_a.to_string_lossy().to_string();
    let _store_a = CanonStore::open(&pp_a).await.unwrap();
    let db_root_a = PathBuf::from(crate::canon::store_state::db_path(&pp_a));
    let mode_a = std::fs::metadata(&db_root_a).unwrap().permissions().mode();
    let guard_a = RestorePerms(vec![(db_root_a.clone(), mode_a)]);
    std::fs::set_permissions(&db_root_a, std::fs::Permissions::from_mode(0o000)).unwrap();
    if std::fs::read_dir(&db_root_a).is_err() {
        assert!(backfill_null_fts_text(&pp_a).await.is_err());
        assert!(ensure_all_canon_fts_indices(&pp_a).await.is_err());
        assert!(delete_canon_vectors(&pp_a, &["e1".to_string()])
            .await
            .is_err());
        assert!(purge_archived_canon_vectors(&pp_a).await.is_err());
        assert!(
            upsert_canon_vectors(&pp_a, &[w3c6_vec_row("e1", vec![1.0, 0.0])])
                .await
                .is_err()
        );
        assert!(recall_canon_vectors(&pp_a, &[1.0, 0.0], None, None, 5)
            .await
            .is_err());
    }
    drop(guard_a);
    crate::canon::store::invalidate_canon_store_cache(&pp_a);
    let _ = std::fs::remove_dir_all(&dir_a);

    // B) Read-only `data/` subdir only (keeping `_versions` writable) hits add error on backfill (L322).
    let dir_b = w3c6_bf_project("unix-ro-data");
    let pp_b = dir_b.to_string_lossy().to_string();
    let store_b = CanonStore::open(&pp_b).await.unwrap();
    let ent = CanonEntity::new("e-add", "character", "林渊", 1);
    let ent_json = serde_json::to_string(&ent).unwrap();
    let ent_batch = RecordBatch::try_new(
        Arc::new(Schema::new(vec![
            Field::new("id", DataType::Utf8, false),
            Field::new("data", DataType::Utf8, false),
            Field::new("fts_text", DataType::Utf8, true),
        ])),
        vec![
            Arc::new(StringArray::from(vec!["e-add"])),
            Arc::new(StringArray::from(vec![ent_json])),
            Arc::new(StringArray::from(vec![Option::<&str>::None])),
        ],
    )
    .unwrap();
    store_b
        .db
        .drop_table(CANON_TABLE_ENTITIES, &[])
        .await
        .unwrap();
    store_b
        .db
        .create_table(CANON_TABLE_ENTITIES, vec![ent_batch])
        .execute()
        .await
        .unwrap();
    let data_dir_b = PathBuf::from(crate::canon::store_state::db_path(&pp_b))
        .join(format!("{CANON_TABLE_ENTITIES}.lance"))
        .join("data");
    if data_dir_b.is_dir() {
        let mode_b = std::fs::metadata(&data_dir_b).unwrap().permissions().mode();
        let guard_b = RestorePerms(vec![(data_dir_b.clone(), mode_b)]);
        std::fs::set_permissions(&data_dir_b, std::fs::Permissions::from_mode(0o555)).unwrap();
        let probe = data_dir_b.join(".w3c6_probe");
        if std::fs::write(&probe, b"x").is_err() {
            assert!(backfill_null_fts_text(&pp_b).await.is_err());
        } else {
            let _ = std::fs::remove_file(&probe);
        }
        drop(guard_b);
    }
    crate::canon::store::invalidate_canon_store_cache(&pp_b);
    let _ = std::fs::remove_dir_all(&dir_b);

    // C) Multiple fragments with NO NULL fts_text -> maintain_canon_health fails in compact_tables (L414).
    let dir_c = w3c6_bf_project("unix-health-compact");
    let pp_c = dir_c.to_string_lossy().to_string();
    let store_c = CanonStore::open(&pp_c).await.unwrap();
    store_c
        .upsert_entity(CanonEntity::new("c1", "character", "甲", 1))
        .await
        .unwrap();
    store_c
        .upsert_entity(CanonEntity::new("c2", "character", "乙", 1))
        .await
        .unwrap();
    let ent_dir_c = PathBuf::from(crate::canon::store_state::db_path(&pp_c))
        .join(format!("{CANON_TABLE_ENTITIES}.lance"));
    if ent_dir_c.is_dir() {
        let mut saved = vec![(
            ent_dir_c.clone(),
            std::fs::metadata(&ent_dir_c).unwrap().permissions().mode(),
        )];
        let mut subdirs = Vec::new();
        if let Ok(rd) = std::fs::read_dir(&ent_dir_c) {
            for e in rd.flatten() {
                let p = e.path();
                if p.is_dir() {
                    saved.push((
                        p.clone(),
                        std::fs::metadata(&p).unwrap().permissions().mode(),
                    ));
                    subdirs.push(p);
                }
            }
        }
        let guard_c = RestorePerms(saved);
        for p in &subdirs {
            std::fs::set_permissions(p, std::fs::Permissions::from_mode(0o555)).unwrap();
        }
        std::fs::set_permissions(&ent_dir_c, std::fs::Permissions::from_mode(0o555)).unwrap();
        let probe = ent_dir_c.join("_versions").join(".w3c6_probe");
        if std::fs::write(&probe, b"x").is_err() {
            assert!(maintain_canon_health(&pp_c).await.is_err());
        } else {
            let _ = std::fs::remove_file(&probe);
        }
        drop(guard_c);
    }
    crate::canon::store::invalidate_canon_store_cache(&pp_c);
    let _ = std::fs::remove_dir_all(&dir_c);
}
