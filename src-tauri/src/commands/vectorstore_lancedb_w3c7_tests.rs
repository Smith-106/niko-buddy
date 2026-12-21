// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use std::path::PathBuf;

use super::*;
use arrow_array::RecordBatch;
use arrow_schema::{DataType, Field, Schema};

struct TempVsDir(PathBuf);

impl TempVsDir {
    fn new(tag: &str) -> Self {
        let dir = std::env::temp_dir().join(format!(
            "nb-vec-lancedb-w3c7-{tag}-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        Self(dir)
    }

    fn path_str(&self) -> String {
        self.0.to_string_lossy().into_owned()
    }
}

impl Drop for TempVsDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

#[tokio::test]
async fn w3c7_search_skips_nan_and_inf_distance_rows() {
    // Targets L886-891: non-finite _distance warning and skip.
    let dir = TempVsDir::new("nonfinite-dist");
    let pp = dir.path_str();
    let db = crate::commands::vectorstore_ann::get_or_connect_db(&pp)
        .await
        .unwrap();
    let vec_field = Arc::new(Field::new("item", DataType::Float32, true));
    let schema = Arc::new(Schema::new(vec![
        Field::new("chunk_id", DataType::Utf8, false),
        Field::new("page_id", DataType::Utf8, false),
        Field::new("chunk_index", DataType::UInt32, false),
        Field::new("chunk_text", DataType::Utf8, false),
        Field::new("heading_path", DataType::Utf8, false),
        Field::new("vector", DataType::FixedSizeList(vec_field, 2), true),
    ]));
    let vec_arr = FixedSizeListArray::from_iter_primitive::<arrow_array::types::Float32Type, _, _>(
        vec![
            Some(vec![Some(f32::NAN), Some(f32::NAN)]),
            Some(vec![Some(f32::INFINITY), Some(f32::NEG_INFINITY)]),
            Some(vec![Some(1.0f32), Some(0.0f32)]),
        ],
        2,
    );
    let batch = RecordBatch::try_new(
        schema,
        vec![
            Arc::new(StringArray::from(vec!["p#0", "p#1", "p#2"])),
            Arc::new(StringArray::from(vec!["p", "p", "p"])),
            Arc::new(UInt32Array::from(vec![0u32, 1u32, 2u32])),
            Arc::new(StringArray::from(vec!["nan", "inf", "ok"])),
            Arc::new(StringArray::from(vec!["# H", "# H", "# H"])),
            Arc::new(vec_arr),
        ],
    )
    .unwrap();
    db.create_table(TABLE_V2, vec![batch])
        .execute()
        .await
        .unwrap();
    crate::commands::vectorstore_ann::invalidate_db_conn(&pp).await;
    let hits = do_vector_search_chunks(pp.clone(), vec![1.0, 0.0], 10)
        .await
        .unwrap();
    assert!(hits.iter().any(|h| h.chunk_id == "p#2"));
    crate::commands::vectorstore_ann::invalidate_db_conn(&pp).await;
}

#[cfg(unix)]
mod unix_tests {
    use super::super::*;
    use super::TempVsDir;
    use std::os::unix::fs::PermissionsExt;
    use std::path::PathBuf;

    struct RestoreMode(PathBuf, u32);
    impl Drop for RestoreMode {
        fn drop(&mut self) {
            let _ = std::fs::set_permissions(&self.0, std::fs::Permissions::from_mode(self.1));
        }
    }

    #[tokio::test]
    async fn w3c7_unix_reconcile_pending_rewrite_failure_is_non_fatal() {
        // Targets L520 (run_startup_reconcile) and L578 (run_page_reconcile).
        let dir = TempVsDir::new("unix-pending-ro");
        let pp = dir.path_str();

        do_vector_upsert_chunks(
            pp.clone(),
            "p-stale".into(),
            vec![ChunkUpsertInput {
                chunk_index: 0,
                chunk_text: "old".into(),
                heading_path: "# H".into(),
                embedding: vec![1.0, 0.0],
            }],
        )
        .await
        .unwrap();
        do_vector_upsert_chunks(
            pp.clone(),
            "p-keep".into(),
            vec![ChunkUpsertInput {
                chunk_index: 0,
                chunk_text: "keep".into(),
                heading_path: "# H".into(),
                embedding: vec![0.0, 1.0],
            }],
        )
        .await
        .unwrap();

        let pending_file = dir.0.join(".novel/vector-index/reconcile-pending.jsonl");
        let pending_dir = pending_file.parent().unwrap().to_path_buf();
        std::fs::create_dir_all(&pending_dir).unwrap();
        let line1 = serde_json::json!({
            "page_id": "p-stale",
            "digest": "d-stale",
            "ts": "2026-12-21T00:00:00Z"
        });
        let line2 = serde_json::json!({
            "page_id": "p-keep",
            "digest": "d-keep",
            "ts": "2026-12-21T00:00:00Z"
        });
        std::fs::write(&pending_file, format!("{line1}\n{line2}\n")).unwrap();

        let orig_mode = std::fs::metadata(&pending_dir)
            .unwrap()
            .permissions()
            .mode();
        let guard = RestoreMode(pending_dir.clone(), orig_mode);
        std::fs::set_permissions(&pending_dir, std::fs::Permissions::from_mode(0o555)).unwrap();

        let probe = pending_dir.join(".w3c7_probe");
        if std::fs::write(&probe, b"x").is_ok() {
            let _ = std::fs::remove_file(&probe);
            drop(guard);
            crate::commands::vectorstore_ann::invalidate_db_conn(&pp).await;
            return;
        }

        // L520: startup reconcile reads pending, deletes p-stale, upserts p-new, fails rewrite non-fatally.
        let r1 = run_startup_reconcile(
            pp.clone(),
            vec![
                ExpectedChunkInput {
                    page_id: "p-new".into(),
                    chunk_index: 0,
                    chunk_text: "new".into(),
                    heading_path: "# N".into(),
                    embedding: vec![1.0, 0.0],
                },
                ExpectedChunkInput {
                    page_id: "p-keep".into(),
                    chunk_index: 0,
                    chunk_text: "keep".into(),
                    heading_path: "# H".into(),
                    embedding: vec![0.0, 1.0],
                },
            ],
        )
        .await
        .unwrap();
        assert_eq!(r1.pending_consumed, 0);

        // L578: page reconcile reads pending, deletes p-keep, fails rewrite non-fatally.
        let r2 = run_page_reconcile(pp.clone(), vec!["p-new".into()], Some(true))
            .await
            .unwrap();
        assert_eq!(r2.pending_consumed, 0);

        drop(guard);
        crate::commands::vectorstore_ann::invalidate_db_conn(&pp).await;
    }
}
