// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use std::path::PathBuf;
use std::sync::Arc;

use arrow_array::builder::{FixedSizeListBuilder, Float16Builder};
use arrow_array::{BooleanArray, Int32Array, RecordBatch, StringArray};
use arrow_schema::{DataType, Field, Schema};
use half::f16;

use super::*;

struct TempBfDir(PathBuf);

impl TempBfDir {
    fn new(tag: &str) -> Self {
        let dir = std::env::temp_dir().join(format!(
            "nb-w3c7-backfill-{tag}-{}-{}",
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

impl Drop for TempBfDir {
    fn drop(&mut self) {
        crate::canon::store::invalidate_canon_store_cache(&self.path_str());
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

fn w3c7_vec_row(id: &str, v: Vec<f32>, archived: bool) -> CanonVectorRow {
    CanonVectorRow {
        entity_id: id.to_string(),
        entity_type: "character".to_string(),
        canonical_name: "林渊".to_string(),
        first_seen_chapter: 1,
        valid_at: Some(1),
        invalid_at: None,
        archived,
        vector: v,
    }
}

#[tokio::test]
async fn w3c7_recall_vectors_null_and_nan_and_create_table_file_conflict() {
    // 1) L958-962 & L966-971: nullable FixedSizeList with NULL row and NaN row.
    let dir1 = TempBfDir::new("null-nan");
    let pp1 = dir1.path_str();
    let db1 = get_or_connect_db(&pp1).await.unwrap();

    let mut builder = FixedSizeListBuilder::new(Float16Builder::new(), 2);
    // Row 0: NULL vector (backing values required by FixedSizeListArray).
    builder.values().append_value(f16::from_f32(0.0));
    builder.values().append_value(f16::from_f32(0.0));
    builder.append(false);
    // Row 1: NaN vector.
    builder.values().append_value(f16::NAN);
    builder.values().append_value(f16::NAN);
    builder.append(true);
    // Row 2: valid vector.
    builder.values().append_value(f16::from_f32(1.0));
    builder.values().append_value(f16::from_f32(0.0));
    builder.append(true);
    let vec_col = Arc::new(builder.finish());

    let schema = Arc::new(Schema::new(vec![
        Field::new("entity_id", DataType::Utf8, false),
        Field::new("entity_type", DataType::Utf8, false),
        Field::new("canonical_name", DataType::Utf8, false),
        Field::new("first_seen_chapter", DataType::Int32, false),
        Field::new("valid_at", DataType::Int32, true),
        Field::new("invalid_at", DataType::Int32, true),
        Field::new("archived", DataType::Boolean, true),
        Field::new("vector", vec_col.data_type().clone(), true),
    ]));
    let batch = RecordBatch::try_new(
        schema,
        vec![
            Arc::new(StringArray::from(vec!["e-null", "e-nan", "e-ok"])),
            Arc::new(StringArray::from(vec![
                "character",
                "character",
                "character",
            ])),
            Arc::new(StringArray::from(vec!["空", "非数", "正"])),
            Arc::new(Int32Array::from(vec![1, 1, 1])),
            Arc::new(Int32Array::from(vec![Some(1), Some(1), Some(1)])),
            Arc::new(Int32Array::from(vec![None, None, None])),
            Arc::new(BooleanArray::from(vec![
                Some(false),
                Some(false),
                Some(false),
            ])),
            vec_col,
        ],
    )
    .unwrap();
    db1.create_table(CANON_TABLE_VECTORS, vec![batch])
        .execute()
        .await
        .unwrap();
    let _ = recall_canon_vectors(&pp1, &[1.0, 0.0], None, None, 10).await;

    // 2) L847: pre-existing regular file blocks create_canon_vectors_table.
    let dir2 = TempBfDir::new("create-file-conflict");
    let pp2 = dir2.path_str();
    let _store2 = CanonStore::open(&pp2).await.unwrap();
    let db_root2 = PathBuf::from(crate::canon::store_state::db_path(&pp2));
    std::fs::write(
        db_root2.join(format!("{CANON_TABLE_VECTORS}.lance")),
        b"blocker",
    )
    .unwrap();
    let _ = upsert_canon_vectors(&pp2, &[w3c7_vec_row("e1", vec![1.0, 0.0], false)]).await;
}

#[cfg(unix)]
mod unix_tests {
    use super::super::*;
    use super::{w3c7_vec_row, TempBfDir};
    use arrow_array::{RecordBatch, StringArray};
    use arrow_schema::{DataType, Field, Schema};
    use std::os::unix::fs::PermissionsExt;
    use std::path::{Path, PathBuf};
    use std::sync::Arc;

    struct RestorePerms(Vec<(PathBuf, u32)>);
    impl Drop for RestorePerms {
        fn drop(&mut self) {
            for (p, m) in self.0.iter().rev() {
                let _ = std::fs::set_permissions(p, std::fs::Permissions::from_mode(*m));
            }
        }
    }

    fn save_and_chmod_dirs(root: &Path, mode: u32, saved: &mut Vec<(PathBuf, u32)>) {
        if let Ok(meta) = std::fs::metadata(root) {
            saved.push((root.to_path_buf(), meta.permissions().mode()));
        }
        if let Ok(rd) = std::fs::read_dir(root) {
            for entry in rd.flatten() {
                let p = entry.path();
                if p.is_dir() {
                    save_and_chmod_dirs(&p, mode, saved);
                }
            }
        }
        let _ = std::fs::set_permissions(root, std::fs::Permissions::from_mode(mode));
    }

    fn replace_lance_data_files_with_dirs(db_root: &Path, table_name: &str) -> usize {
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
    async fn w3c7_unix_backfill_delete_and_canon_vectors_errors() {
        // 1) L316: read-only canon_entities dir with NULL fts_text row fails backfill delete.
        let dir1 = TempBfDir::new("unix-bf-del");
        let pp1 = dir1.path_str();
        let store1 = CanonStore::open(&pp1).await.unwrap();
        let ent = CanonEntity::new("e-del-bf", "character", "林渊", 1);
        let ent_json = serde_json::to_string(&ent).unwrap();
        let ent_batch = RecordBatch::try_new(
            Arc::new(Schema::new(vec![
                Field::new("id", DataType::Utf8, false),
                Field::new("data", DataType::Utf8, false),
                Field::new("fts_text", DataType::Utf8, true),
            ])),
            vec![
                Arc::new(StringArray::from(vec!["e-del-bf"])),
                Arc::new(StringArray::from(vec![ent_json])),
                Arc::new(StringArray::from(vec![Option::<&str>::None])),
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
        let db_root1 = PathBuf::from(crate::canon::store_state::db_path(&pp1));
        let ent_dir1 = db_root1.join(format!("{CANON_TABLE_ENTITIES}.lance"));
        if ent_dir1.is_dir() {
            let mut saved1 = Vec::new();
            save_and_chmod_dirs(&ent_dir1, 0o555, &mut saved1);
            let guard1 = RestorePerms(saved1);
            let probe1 = ent_dir1.join("_versions").join(".w3c7_probe");
            if std::fs::write(&probe1, b"x").is_ok() {
                let _ = std::fs::remove_file(&probe1);
                drop(guard1);
                return;
            }
            assert!(backfill_null_fts_text(&pp1).await.is_err());
            drop(guard1);
        }

        // 2) L647/L759 (readonly delete) and L631/L742 (corrupt data count) on canon_vectors.
        let dir2 = TempBfDir::new("unix-vec-err");
        let pp2 = dir2.path_str();
        let _store2 = CanonStore::open(&pp2).await.unwrap();
        upsert_canon_vectors(&pp2, &[w3c7_vec_row("e-v1", vec![1.0, 0.0], true)])
            .await
            .unwrap();
        let db_root2 = PathBuf::from(crate::canon::store_state::db_path(&pp2));
        let vec_dir2 = db_root2.join(format!("{CANON_TABLE_VECTORS}.lance"));
        if vec_dir2.is_dir() {
            let mut saved2 = Vec::new();
            save_and_chmod_dirs(&vec_dir2, 0o555, &mut saved2);
            let guard2 = RestorePerms(saved2);
            let probe2 = vec_dir2.join("_versions").join(".w3c7_probe");
            if std::fs::write(&probe2, b"x").is_err() {
                assert!(delete_canon_vectors(&pp2, &["e-v1".to_string()])
                    .await
                    .is_err());
                assert!(purge_archived_canon_vectors(&pp2).await.is_err());
            } else {
                let _ = std::fs::remove_file(&probe2);
            }
            drop(guard2);
        }

        // Corrupt canon_vectors data/*.lance -> dirs to trigger count_rows errors.
        assert!(replace_lance_data_files_with_dirs(&db_root2, CANON_TABLE_VECTORS) > 0);
        assert!(delete_canon_vectors(&pp2, &["e-v1".to_string()])
            .await
            .is_err());
        assert!(purge_archived_canon_vectors(&pp2).await.is_err());
    }

    #[tokio::test]
    async fn w3c8_unix_fts_index_and_purge_archived_entity_vectors_errors() {
        use arrow_array::builder::{FixedSizeListBuilder, Float16Builder};
        use arrow_array::BooleanArray;
        use half::f16;

        // 1) L385-394: ensure_all_canon_fts_indices create_index error on read-only table dir.
        let dir1 = TempBfDir::new("w3c8-unix-fts");
        let pp1 = dir1.path_str();
        let store1 = CanonStore::open(&pp1).await.unwrap();
        store1
            .upsert_entity(CanonEntity::new("e-fts", "character", "林渊", 1))
            .await
            .unwrap();
        let ent_dir1 = PathBuf::from(crate::canon::store_state::db_path(&pp1))
            .join(format!("{CANON_TABLE_ENTITIES}.lance"));
        if ent_dir1.is_dir() {
            let mut saved1 = Vec::new();
            save_and_chmod_dirs(&ent_dir1, 0o555, &mut saved1);
            let guard1 = RestorePerms(saved1);
            let probe1 = ent_dir1.join("_versions").join(".w3c8_probe");
            if std::fs::write(&probe1, b"x").is_err() {
                assert!(ensure_all_canon_fts_indices(&pp1)
                    .await
                    .unwrap_err()
                    .contains("Create FTS index"));
            } else {
                let _ = std::fs::remove_file(&probe1);
            }
            drop(guard1);
        }

        // 2) L769-774: purge_archived_canon_vectors with archived=false in canon_vectors
        //    and archived=true in canon_entities, while canon_vectors dir is read-only.
        let dir2 = TempBfDir::new("w3c8-unix-purge-ent");
        let pp2 = dir2.path_str();
        let store2 = CanonStore::open(&pp2).await.unwrap();
        upsert_canon_vectors(&pp2, &[w3c7_vec_row("e-arch", vec![1.0, 0.0], false)])
            .await
            .unwrap();
        let mut arch_ent = CanonEntity::new("e-arch", "character", "归档", 1);
        arch_ent.archived = true;
        store2.upsert_entity(arch_ent).await.unwrap();
        let vec_dir2 = PathBuf::from(crate::canon::store_state::db_path(&pp2))
            .join(format!("{CANON_TABLE_VECTORS}.lance"));
        if vec_dir2.is_dir() {
            let mut saved2 = Vec::new();
            save_and_chmod_dirs(&vec_dir2, 0o555, &mut saved2);
            let guard2 = RestorePerms(saved2);
            let probe2 = vec_dir2.join("_versions").join(".w3c8_probe");
            if std::fs::write(&probe2, b"x").is_err() {
                assert!(purge_archived_canon_vectors(&pp2).await.is_err());
            } else {
                let _ = std::fs::remove_file(&probe2);
            }
            drop(guard2);
        }

        // 3) L769-774 deterministic variant: canon_vectors without `archived` column skips L755
        //    and is guaranteed to fail at L769-774.
        let dir3 = TempBfDir::new("w3c8-unix-purge-no-arch-col");
        let pp3 = dir3.path_str();
        let store3 = CanonStore::open(&pp3).await.unwrap();
        let mut builder = FixedSizeListBuilder::new(Float16Builder::new(), 2);
        builder.values().append_value(f16::from_f32(1.0));
        builder.values().append_value(f16::from_f32(0.0));
        builder.append(true);
        let vec_col = Arc::new(builder.finish());
        let no_arch_vec = RecordBatch::try_new(
            Arc::new(Schema::new(vec![
                Field::new("entity_id", DataType::Utf8, false),
                Field::new("vector", vec_col.data_type().clone(), false),
            ])),
            vec![Arc::new(StringArray::from(vec!["e-arch2"])), vec_col],
        )
        .unwrap();
        store3
            .db
            .create_table(CANON_TABLE_VECTORS, vec![no_arch_vec])
            .execute()
            .await
            .unwrap();
        let arch_ent_batch = RecordBatch::try_new(
            Arc::new(Schema::new(vec![
                Field::new("id", DataType::Utf8, false),
                Field::new("archived", DataType::Boolean, true),
            ])),
            vec![
                Arc::new(StringArray::from(vec!["e-arch2"])),
                Arc::new(BooleanArray::from(vec![Some(true)])),
            ],
        )
        .unwrap();
        store3
            .db
            .drop_table(CANON_TABLE_ENTITIES, &[])
            .await
            .unwrap();
        store3
            .db
            .create_table(CANON_TABLE_ENTITIES, vec![arch_ent_batch])
            .execute()
            .await
            .unwrap();
        let vec_dir3 = PathBuf::from(crate::canon::store_state::db_path(&pp3))
            .join(format!("{CANON_TABLE_VECTORS}.lance"));
        if vec_dir3.is_dir() {
            let mut saved3 = Vec::new();
            save_and_chmod_dirs(&vec_dir3, 0o555, &mut saved3);
            let guard3 = RestorePerms(saved3);
            let probe3 = vec_dir3.join("_versions").join(".w3c8_probe");
            if std::fs::write(&probe3, b"x").is_err() {
                assert!(purge_archived_canon_vectors(&pp3)
                    .await
                    .unwrap_err()
                    .contains("Delete archived entity vectors"));
            } else {
                let _ = std::fs::remove_file(&probe3);
            }
            drop(guard3);
        }
    }
}

#[tokio::test]
async fn w3c8_schema_mismatch_backfill_purge_and_recall_errors() {
    // 1) L275: backfill_null_fts_text fails when canon_entities with NULL fts_text lacks `id` or `data`.
    for missing_col in ["id", "data"] {
        let dir = TempBfDir::new(&format!("bf-miss-{missing_col}"));
        let pp = dir.path_str();
        let store = CanonStore::open(&pp).await.unwrap();
        let fields = if missing_col == "id" {
            vec![
                Field::new("data", DataType::Utf8, false),
                Field::new("fts_text", DataType::Utf8, true),
            ]
        } else {
            vec![
                Field::new("id", DataType::Utf8, false),
                Field::new("fts_text", DataType::Utf8, true),
            ]
        };
        let batch = RecordBatch::try_new(
            Arc::new(Schema::new(fields)),
            vec![
                Arc::new(StringArray::from(vec!["x1"])),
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
            .create_table(CANON_TABLE_ENTITIES, vec![batch])
            .execute()
            .await
            .unwrap();
        assert!(backfill_null_fts_text(&pp).await.is_err());
    }

    // 2) L385-394: ensure_all_canon_fts_indices fails when fts_text is Int32 instead of Utf8.
    let dir_fts = TempBfDir::new("fts-int32");
    let pp_fts = dir_fts.path_str();
    let store_fts = CanonStore::open(&pp_fts).await.unwrap();
    let int_fts_batch = RecordBatch::try_new(
        Arc::new(Schema::new(vec![
            Field::new("id", DataType::Utf8, false),
            Field::new("data", DataType::Utf8, false),
            Field::new("fts_text", DataType::Int32, true),
        ])),
        vec![
            Arc::new(StringArray::from(vec!["e1"])),
            Arc::new(StringArray::from(vec!["{}"])),
            Arc::new(Int32Array::from(vec![Some(7)])),
        ],
    )
    .unwrap();
    store_fts
        .db
        .drop_table(CANON_TABLE_ENTITIES, &[])
        .await
        .unwrap();
    store_fts
        .db
        .create_table(CANON_TABLE_ENTITIES, vec![int_fts_batch])
        .execute()
        .await
        .unwrap();
    assert!(ensure_all_canon_fts_indices(&pp_fts)
        .await
        .unwrap_err()
        .contains("Create FTS index"));

    // 3) L683 / L701-706 / L709: collect_archived_entity_ids via purge_archived_canon_vectors.
    let dir_purge = TempBfDir::new("purge-ent-schema");
    let pp_purge = dir_purge.path_str();
    let store_purge = CanonStore::open(&pp_purge).await.unwrap();
    upsert_canon_vectors(&pp_purge, &[w3c7_vec_row("e-keep", vec![1.0, 0.0], false)])
        .await
        .unwrap();

    // 3a) archived column is Int32 -> SQL `archived = true` query fails (L683).
    let bad_arch_batch = RecordBatch::try_new(
        Arc::new(Schema::new(vec![
            Field::new("id", DataType::Utf8, false),
            Field::new("archived", DataType::Int32, true),
        ])),
        vec![
            Arc::new(StringArray::from(vec!["e-keep"])),
            Arc::new(Int32Array::from(vec![Some(1)])),
        ],
    )
    .unwrap();
    store_purge
        .db
        .drop_table(CANON_TABLE_ENTITIES, &[])
        .await
        .unwrap();
    store_purge
        .db
        .create_table(CANON_TABLE_ENTITIES, vec![bad_arch_batch])
        .execute()
        .await
        .unwrap();
    assert!(purge_archived_canon_vectors(&pp_purge).await.is_err());

    // 3b) id column is Int32 (non-Utf8) -> skipped via else { continue; } (L701-702).
    let int_id_batch = RecordBatch::try_new(
        Arc::new(Schema::new(vec![
            Field::new("id", DataType::Int32, false),
            Field::new("archived", DataType::Boolean, true),
        ])),
        vec![
            Arc::new(Int32Array::from(vec![42])),
            Arc::new(BooleanArray::from(vec![Some(true)])),
        ],
    )
    .unwrap();
    store_purge
        .db
        .drop_table(CANON_TABLE_ENTITIES, &[])
        .await
        .unwrap();
    store_purge
        .db
        .create_table(CANON_TABLE_ENTITIES, vec![int_id_batch])
        .execute()
        .await
        .unwrap();
    assert_eq!(purge_archived_canon_vectors(&pp_purge).await.unwrap(), 0);

    // 3c) id column has NULL, empty, whitespace, and duplicate IDs (L705-706 & L709).
    let null_id_batch = RecordBatch::try_new(
        Arc::new(Schema::new(vec![
            Field::new("id", DataType::Utf8, true),
            Field::new("archived", DataType::Boolean, true),
        ])),
        vec![
            Arc::new(StringArray::from(vec![
                None,
                Some(""),
                Some("   "),
                Some("e-dup"),
                Some("e-dup"),
            ])),
            Arc::new(BooleanArray::from(vec![
                Some(true),
                Some(true),
                Some(true),
                Some(true),
                Some(true),
            ])),
        ],
    )
    .unwrap();
    store_purge
        .db
        .drop_table(CANON_TABLE_ENTITIES, &[])
        .await
        .unwrap();
    store_purge
        .db
        .create_table(CANON_TABLE_ENTITIES, vec![null_id_batch])
        .execute()
        .await
        .unwrap();
    assert_eq!(purge_archived_canon_vectors(&pp_purge).await.unwrap(), 0);

    // 4) L889-902 & L931-949: recall_canon_vectors schema mismatch / missing columns.
    let dir_no_vec = TempBfDir::new("recall-no-vec");
    let pp_no_vec = dir_no_vec.path_str();
    let db_no_vec = get_or_connect_db(&pp_no_vec).await.unwrap();
    let no_vec_batch = RecordBatch::try_new(
        Arc::new(Schema::new(vec![Field::new(
            "entity_id",
            DataType::Utf8,
            false,
        )])),
        vec![Arc::new(StringArray::from(vec!["e1"]))],
    )
    .unwrap();
    db_no_vec
        .create_table(CANON_TABLE_VECTORS, vec![no_vec_batch])
        .execute()
        .await
        .unwrap();
    assert!(recall_canon_vectors(&pp_no_vec, &[1.0, 0.0], None, None, 5)
        .await
        .unwrap_err()
        .contains("missing a valid FixedSizeList"));

    // Dim mismatch (L891-896).
    let dir_dim = TempBfDir::new("recall-dim");
    let pp_dim = dir_dim.path_str();
    upsert_canon_vectors(&pp_dim, &[w3c7_vec_row("e1", vec![1.0, 0.0], false)])
        .await
        .unwrap();
    assert!(
        recall_canon_vectors(&pp_dim, &[1.0, 0.0, 0.0], None, None, 5)
            .await
            .unwrap_err()
            .contains("does not match")
    );

    // Missing entity_id (L934), entity_type (L938), and first_seen_chapter (L942).
    for stage in ["no_entity_id", "no_entity_type", "no_first_seen"] {
        let dir_s = TempBfDir::new(&format!("recall-{stage}"));
        let pp_s = dir_s.path_str();
        let db_s = get_or_connect_db(&pp_s).await.unwrap();
        let mut builder = FixedSizeListBuilder::new(Float16Builder::new(), 2);
        builder.values().append_value(f16::from_f32(1.0));
        builder.values().append_value(f16::from_f32(0.0));
        builder.append(true);
        let vec_col = Arc::new(builder.finish());

        let mut fields = vec![
            Field::new("archived", DataType::Boolean, true),
            Field::new("vector", vec_col.data_type().clone(), false),
        ];
        let mut cols: Vec<arrow_array::ArrayRef> =
            vec![Arc::new(BooleanArray::from(vec![Some(false)])), vec_col];
        if stage != "no_entity_id" {
            fields.push(Field::new("entity_id", DataType::Utf8, false));
            cols.push(Arc::new(StringArray::from(vec!["e1"])));
        }
        if stage == "no_first_seen" {
            fields.push(Field::new("entity_type", DataType::Utf8, false));
            cols.push(Arc::new(StringArray::from(vec!["character"])));
        }
        let batch = RecordBatch::try_new(Arc::new(Schema::new(fields)), cols).unwrap();
        db_s.create_table(CANON_TABLE_VECTORS, vec![batch])
            .execute()
            .await
            .unwrap();
        let err = recall_canon_vectors(&pp_s, &[1.0, 0.0], None, None, 5)
            .await
            .unwrap_err();
        assert!(err.contains("Missing canon_vectors."), "{stage}: {err}");
    }
}

fn fake_ldb_err(msg: &str) -> lancedb::Error {
    lancedb::Error::Other {
        message: msg.to_string(),
        source: None,
    }
}

struct FakeCanonTable {
    schema: Option<SchemaRef>,
    schema_err: Option<&'static str>,
    version: u64,
    version_err: Option<&'static str>,
    rollback_err: Option<&'static str>,
    rolled_back_to: std::sync::Mutex<Vec<u64>>,
    null_fts_batches: Option<Vec<RecordBatch>>,
    query_err: Option<&'static str>,
    delete_err: Option<&'static str>,
    add_err: Option<&'static str>,
    count_rows: Option<usize>,
    count_err: Option<&'static str>,
    create_index_err: Option<&'static str>,
}

impl FakeCanonTable {
    fn empty() -> Self {
        Self {
            schema: None,
            schema_err: None,
            version: 7,
            version_err: None,
            rollback_err: None,
            rolled_back_to: std::sync::Mutex::new(Vec::new()),
            null_fts_batches: None,
            query_err: None,
            delete_err: None,
            add_err: None,
            count_rows: None,
            count_err: None,
            create_index_err: None,
        }
    }
}

impl CanonTableOps for FakeCanonTable {
    fn schema(&self) -> BoxFut<'_, lancedb::Result<SchemaRef>> {
        let res = match self.schema_err {
            Some(msg) => Err(fake_ldb_err(msg)),
            None => Ok(self
                .schema
                .clone()
                .expect("fake schema required when schema_err is None")),
        };
        Box::pin(async move { res })
    }

    fn version(&self) -> BoxFut<'_, lancedb::Result<u64>> {
        let res = match self.version_err {
            Some(msg) => Err(fake_ldb_err(msg)),
            None => Ok(self.version),
        };
        Box::pin(async move { res })
    }

    fn rollback_to_version<'a>(
        &'a self,
        version: u64,
        context: &'a str,
    ) -> BoxFut<'a, Result<(), String>> {
        self.rolled_back_to.lock().unwrap().push(version);
        let res = match self.rollback_err {
            Some(msg) => Err(format!("rollback {context}: {msg}")),
            None => Ok(()),
        };
        Box::pin(async move { res })
    }

    fn query_null_fts(
        &self,
    ) -> BoxFut<'_, lancedb::Result<lancedb::arrow::SendableRecordBatchStream>> {
        let res = match self.query_err {
            Some(msg) => Err(fake_ldb_err(msg)),
            None => {
                let batches = self.null_fts_batches.clone().unwrap_or_default();
                let schema = batches
                    .first()
                    .map(|b| b.schema())
                    .or_else(|| self.schema.clone())
                    .expect("fake schema required for query stream");
                let items: Vec<lancedb::Result<RecordBatch>> =
                    batches.into_iter().map(Ok).collect();
                let stream: lancedb::arrow::SendableRecordBatchStream =
                    Box::pin(lancedb::arrow::SimpleRecordBatchStream {
                        schema,
                        stream: futures::stream::iter(items),
                    });
                Ok(stream)
            }
        };
        Box::pin(async move { res })
    }

    fn delete_where<'a>(
        &'a self,
        _predicate: &'a str,
    ) -> BoxFut<'a, lancedb::Result<lancedb::table::DeleteResult>> {
        let res = match self.delete_err {
            Some(msg) => Err(fake_ldb_err(msg)),
            None => Ok(lancedb::table::DeleteResult::default()),
        };
        Box::pin(async move { res })
    }

    fn add_batches(
        &self,
        _batches: Vec<RecordBatch>,
    ) -> BoxFut<'_, lancedb::Result<lancedb::table::AddResult>> {
        let res = match self.add_err {
            Some(msg) => Err(fake_ldb_err(msg)),
            None => Ok(lancedb::table::AddResult::default()),
        };
        Box::pin(async move { res })
    }

    fn count_all(&self) -> BoxFut<'_, lancedb::Result<usize>> {
        let res = match self.count_err {
            Some(msg) => Err(fake_ldb_err(msg)),
            None => Ok(self.count_rows.unwrap_or(0)),
        };
        Box::pin(async move { res })
    }

    fn create_fts_index(&self) -> BoxFut<'_, lancedb::Result<()>> {
        let res = match self.create_index_err {
            Some(msg) => Err(fake_ldb_err(msg)),
            None => Ok(()),
        };
        Box::pin(async move { res })
    }
}

#[test]
fn w3c10_extract_recall_items_missing_distance_and_nullable_filter() {
    use arrow_array::Float32Array;

    // 1) Missing `_distance` column (old L949).
    let no_dist = RecordBatch::try_new(
        Arc::new(Schema::new(vec![
            Field::new("entity_id", DataType::Utf8, false),
            Field::new("entity_type", DataType::Utf8, false),
            Field::new("first_seen_chapter", DataType::Int32, false),
            Field::new("valid_at", DataType::Int32, true),
        ])),
        vec![
            Arc::new(StringArray::from(vec!["e1"])),
            Arc::new(StringArray::from(vec!["character"])),
            Arc::new(Int32Array::from(vec![1])),
            Arc::new(Int32Array::from(vec![Some(1)])),
        ],
    )
    .unwrap();
    let err =
        extract_recall_items(&[no_dist], None, 5).expect_err("missing _distance column must fail");
    assert!(err.contains("Missing canon_vectors._distance"), "{err}");

    // 2) Nullable Float32Array skips None, NaN, and Infinity while keeping finite row (old L957-972).
    let nullable_dist = RecordBatch::try_new(
        Arc::new(Schema::new(vec![
            Field::new("entity_id", DataType::Utf8, false),
            Field::new("entity_type", DataType::Utf8, false),
            Field::new("first_seen_chapter", DataType::Int32, false),
            Field::new("valid_at", DataType::Int32, true),
            Field::new("_distance", DataType::Float32, true),
        ])),
        vec![
            Arc::new(StringArray::from(vec!["e-null", "e-nan", "e-inf", "e-ok"])),
            Arc::new(StringArray::from(vec![
                "character",
                "character",
                "character",
                "character",
            ])),
            Arc::new(Int32Array::from(vec![1, 2, 3, 4])),
            Arc::new(Int32Array::from(vec![Some(1), Some(2), Some(3), None])),
            Arc::new(Float32Array::from(vec![
                None,
                Some(f32::NAN),
                Some(f32::INFINITY),
                Some(0.2),
            ])),
        ],
    )
    .unwrap();
    let items = extract_recall_items(&[nullable_dist], Some("character"), 5)
        .expect("nullable distance batch should filter invalid rows");
    assert_eq!(items.len(), 1);
    assert_eq!(items[0].id, "entity::e-ok");
    assert_eq!(items[0].rank, 0);
    assert_eq!(items[0].reference_chapter, Some(4));
    assert!(items[0].raw_score.is_finite());
}

#[tokio::test]
async fn w3c10_fake_canon_table_ops_error_paths() {
    let target_schema = crate::canon::store_state::entities_schema();
    let ent = CanonEntity::new("e-fk", "character", "林渊", 1);
    let ent_json = serde_json::to_string(&ent).unwrap();
    let null_fts_batch = RecordBatch::try_new(
        Arc::new(Schema::new(vec![
            Field::new("id", DataType::Utf8, false),
            Field::new("data", DataType::Utf8, false),
            Field::new("fts_text", DataType::Utf8, true),
        ])),
        vec![
            Arc::new(StringArray::from(vec!["e-fk"])),
            Arc::new(StringArray::from(vec![ent_json])),
            Arc::new(StringArray::from(vec![Option::<&str>::None])),
        ],
    )
    .unwrap();

    // 1) backfill_table_kind_with: schema Err (old L256).
    let mut f_schema = FakeCanonTable::empty();
    f_schema.schema_err = Some("schema boom");
    let err = backfill_table_kind_with(CANON_TABLE_ENTITIES, &f_schema, CanonTableKind::Entities)
        .await
        .unwrap_err();
    assert!(err.contains("Schema canon_entities error"), "{err}");

    // 2) backfill_table_kind_with: query_null_fts Err (old L267).
    let mut f_query = FakeCanonTable::empty();
    f_query.schema = Some(target_schema.clone());
    f_query.query_err = Some("query boom");
    let err = backfill_table_kind_with(CANON_TABLE_ENTITIES, &f_query, CanonTableKind::Entities)
        .await
        .unwrap_err();
    assert!(
        err.contains("Query NULL fts_text on canon_entities"),
        "{err}"
    );

    // 3) backfill_table_kind_with: delete_where Err rolls back to pre_version.
    let mut f_del = FakeCanonTable::empty();
    f_del.schema = Some(target_schema.clone());
    f_del.null_fts_batches = Some(vec![null_fts_batch.clone()]);
    f_del.delete_err = Some("delete boom");
    let err = backfill_table_kind_with(CANON_TABLE_ENTITIES, &f_del, CanonTableKind::Entities)
        .await
        .unwrap_err();
    assert!(
        err.contains("Delete backfill chunk on canon_entities"),
        "{err}"
    );
    assert_eq!(*f_del.rolled_back_to.lock().unwrap(), vec![7]);

    // 4) backfill_table_kind_with: add_batches Err rolls back to pre_version.
    let mut f_add = FakeCanonTable::empty();
    f_add.schema = Some(target_schema.clone());
    f_add.null_fts_batches = Some(vec![null_fts_batch.clone()]);
    f_add.add_err = Some("add boom");
    let err = backfill_table_kind_with(CANON_TABLE_ENTITIES, &f_add, CanonTableKind::Entities)
        .await
        .unwrap_err();
    assert!(
        err.contains("Add backfill chunk on canon_entities"),
        "{err}"
    );
    assert_eq!(*f_add.rolled_back_to.lock().unwrap(), vec![7]);

    // 4b) backfill_table_kind_with: version Err & rollback Err propagation.
    let mut f_ver = FakeCanonTable::empty();
    f_ver.schema = Some(target_schema.clone());
    f_ver.null_fts_batches = Some(vec![null_fts_batch.clone()]);
    f_ver.version_err = Some("version boom");
    let err = backfill_table_kind_with(CANON_TABLE_ENTITIES, &f_ver, CanonTableKind::Entities)
        .await
        .unwrap_err();
    assert!(
        err.contains("Version canon_entities before backfill"),
        "{err}"
    );
    assert!(f_ver.rolled_back_to.lock().unwrap().is_empty());

    let mut f_rb_err = FakeCanonTable::empty();
    f_rb_err.schema = Some(target_schema.clone());
    f_rb_err.null_fts_batches = Some(vec![null_fts_batch]);
    f_rb_err.add_err = Some("add boom");
    f_rb_err.rollback_err = Some("rb boom");
    let err = backfill_table_kind_with(CANON_TABLE_ENTITIES, &f_rb_err, CanonTableKind::Entities)
        .await
        .unwrap_err();
    assert!(
        err.contains("Add backfill chunk on canon_entities") && err.contains("rb boom"),
        "{err}"
    );
    assert_eq!(*f_rb_err.rolled_back_to.lock().unwrap(), vec![7]);

    let tables = vec![CANON_TABLE_ENTITIES.to_string()];

    // 5) ensure_all_canon_fts_indices_with: schema Err (old L372).
    let err = ensure_all_canon_fts_indices_with(&tables, |_| {
        let mut fake = FakeCanonTable::empty();
        fake.schema_err = Some("fts schema boom");
        Box::pin(async move { Ok(fake) })
    })
    .await
    .unwrap_err();
    assert!(err.contains("Schema canon_entities for FTS index"), "{err}");

    // 6) ensure_all_canon_fts_indices_with: count_all Err (old L381).
    let schema_for_count = target_schema.clone();
    let err = ensure_all_canon_fts_indices_with(&tables, |_| {
        let mut fake = FakeCanonTable::empty();
        fake.schema = Some(schema_for_count.clone());
        fake.count_err = Some("count boom");
        Box::pin(async move { Ok(fake) })
    })
    .await
    .unwrap_err();
    assert!(
        err.contains("Count rows on canon_entities for FTS index"),
        "{err}"
    );

    // 7) ensure_all_canon_fts_indices_with: create_fts_index Err.
    let schema_for_idx = target_schema;
    let err = ensure_all_canon_fts_indices_with(&tables, |_| {
        let mut fake = FakeCanonTable::empty();
        fake.schema = Some(schema_for_idx.clone());
        fake.count_rows = Some(1);
        fake.create_index_err = Some("idx boom");
        Box::pin(async move { Ok(fake) })
    })
    .await
    .unwrap_err();
    assert!(err.contains("Create FTS index on canon_entities"), "{err}");
}

struct FailAddAfterRealDelete(Table);

impl CanonTableOps for FailAddAfterRealDelete {
    fn schema(&self) -> BoxFut<'_, lancedb::Result<SchemaRef>> {
        <Table as CanonTableOps>::schema(&self.0)
    }

    fn version(&self) -> BoxFut<'_, lancedb::Result<u64>> {
        <Table as CanonTableOps>::version(&self.0)
    }

    fn rollback_to_version<'a>(
        &'a self,
        version: u64,
        context: &'a str,
    ) -> BoxFut<'a, Result<(), String>> {
        <Table as CanonTableOps>::rollback_to_version(&self.0, version, context)
    }

    fn query_null_fts(
        &self,
    ) -> BoxFut<'_, lancedb::Result<lancedb::arrow::SendableRecordBatchStream>> {
        <Table as CanonTableOps>::query_null_fts(&self.0)
    }

    fn delete_where<'a>(
        &'a self,
        predicate: &'a str,
    ) -> BoxFut<'a, lancedb::Result<lancedb::table::DeleteResult>> {
        <Table as CanonTableOps>::delete_where(&self.0, predicate)
    }

    fn add_batches(
        &self,
        _batches: Vec<RecordBatch>,
    ) -> BoxFut<'_, lancedb::Result<lancedb::table::AddResult>> {
        Box::pin(async { Err(fake_ldb_err("injected add failure after real delete")) })
    }

    fn count_all(&self) -> BoxFut<'_, lancedb::Result<usize>> {
        <Table as CanonTableOps>::count_all(&self.0)
    }

    fn create_fts_index(&self) -> BoxFut<'_, lancedb::Result<()>> {
        <Table as CanonTableOps>::create_fts_index(&self.0)
    }
}

#[tokio::test]
async fn e4_3_backfill_table_kind_rolls_back_real_table_when_add_fails_after_delete() {
    let dir = TempBfDir::new("e4-3-backfill-rb");
    let pp = dir.path_str();
    let db = get_or_connect_db(&pp).await.unwrap();

    let ent_keep = CanonEntity::new("e-keep-1", "character", "林渊", 1);
    let ent_other = CanonEntity::new("e-other-2", "character", "沈青", 2);
    let seed = RecordBatch::try_new(
        Arc::new(Schema::new(vec![
            Field::new("id", DataType::Utf8, false),
            Field::new("data", DataType::Utf8, false),
            Field::new("fts_text", DataType::Utf8, true),
        ])),
        vec![
            Arc::new(StringArray::from(vec!["e-keep-1", "e-other-2"])),
            Arc::new(StringArray::from(vec![
                serde_json::to_string(&ent_keep).unwrap(),
                serde_json::to_string(&ent_other).unwrap(),
            ])),
            Arc::new(StringArray::from(vec![None, Some("沈青")])),
        ],
    )
    .unwrap();
    db.create_table(CANON_TABLE_ENTITIES, vec![seed])
        .execute()
        .await
        .unwrap();

    let tbl = db.open_table(CANON_TABLE_ENTITIES).execute().await.unwrap();
    let failing = FailAddAfterRealDelete(tbl);
    let err = backfill_table_kind_with(CANON_TABLE_ENTITIES, &failing, CanonTableKind::Entities)
        .await
        .unwrap_err();
    assert!(
        err.contains("Add backfill chunk on canon_entities")
            && err.contains("injected add failure after real delete"),
        "{err}"
    );

    // 重新打开表验证物理 restore 已恢复被 delete 删掉的原始行
    let reopened = db.open_table(CANON_TABLE_ENTITIES).execute().await.unwrap();
    assert_eq!(reopened.count_rows(None).await.unwrap(), 2);
    let restored: Vec<RecordBatch> = reopened
        .query()
        .only_if("id = 'e-keep-1'")
        .execute()
        .await
        .unwrap()
        .try_collect()
        .await
        .unwrap();
    let restored_rows = read_id_and_data_rows(&restored).unwrap();
    assert_eq!(restored_rows.len(), 1);
    assert_eq!(restored_rows[0].0, "e-keep-1");
}

#[tokio::test]
async fn e4_3_upsert_canon_vectors_rolls_back_existing_rows_when_add_fails_after_delete() {
    let dir = TempBfDir::new("e4-3-vec-rb");
    let pp = dir.path_str();
    let original = w3c7_vec_row("e-existing", vec![1.0, 0.0], false);
    upsert_canon_vectors(&pp, std::slice::from_ref(&original))
        .await
        .unwrap();

    let db = get_or_connect_db(&pp).await.unwrap();
    let tbl = db.open_table(CANON_TABLE_VECTORS).execute().await.unwrap();
    let bad_batch = RecordBatch::try_new(
        Arc::new(Schema::new(vec![Field::new(
            "wrong_col",
            DataType::Utf8,
            false,
        )])),
        vec![Arc::new(StringArray::from(vec!["bad"]))],
    )
    .unwrap();

    let incoming = w3c7_vec_row("e-existing", vec![0.0, 1.0], false);
    let err = upsert_existing_canon_vectors_with_rollback(&tbl, &[incoming], vec![bad_batch])
        .await
        .unwrap_err();
    assert!(err.contains("Add canon_vectors"), "{err}");

    let reopened = db.open_table(CANON_TABLE_VECTORS).execute().await.unwrap();
    assert_eq!(reopened.count_rows(None).await.unwrap(), 1);
    let recalled = recall_canon_vectors(&pp, &[1.0, 0.0], None, None, 5)
        .await
        .unwrap();
    assert_eq!(recalled.len(), 1);
    assert_eq!(recalled[0].id, "entity::e-existing");
}
