// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use super::*;

#[test]
fn dir_size_sums_files_and_nested_directories_and_handles_missing() {
    let root = std::env::temp_dir().join(format!(
        "nb-store-migrate-test-{}-{}",
        std::process::id(),
        uuid::Uuid::new_v4().simple()
    ));
    let missing = root.join("nope");
    assert_eq!(dir_size(&missing), 0);

    let nested = root.join("sub");
    std::fs::create_dir_all(&nested).unwrap();
    std::fs::write(root.join("a.bin"), [1u8, 2, 3]).unwrap();
    std::fs::write(nested.join("b.bin"), [4u8, 5, 6, 7, 8]).unwrap();

    assert_eq!(dir_size(&root.join("a.bin")), 3);
    assert_eq!(dir_size(&root), 8);

    let _ = std::fs::remove_dir_all(&root);
}

#[tokio::test]
async fn w3b_load_revision_and_divergence_trace_edge_cases() {
    use arrow_array::{Int32Array, RecordBatch};
    use arrow_schema::{DataType, Field, Schema};
    use std::sync::Arc;

    let root = std::env::temp_dir().join(format!(
        "nb-w3b-migrate-meta-{}-{}",
        std::process::id(),
        uuid::Uuid::new_v4().simple()
    ));
    std::fs::create_dir_all(&root).unwrap();
    let pp = root.to_string_lossy().to_string();
    let store = CanonStore::open(&pp).await.expect("open store");

    assert_eq!(store.load_revision().await.unwrap(), 0);
    assert_eq!(store.load_divergence_trace().await.unwrap(), "");

    store.save_revision(42).await.unwrap();
    assert_eq!(store.load_revision().await.unwrap(), 42);
    store.save_divergence_trace("{\"t\":1}").await.unwrap();
    assert_eq!(store.load_divergence_trace().await.unwrap(), "{\"t\":1}");

    // NULL values: load_revision fails closed; load_divergence_trace skips NULL.
    let null_schema = Arc::new(Schema::new(vec![
        Field::new("key", DataType::Utf8, false),
        Field::new("value", DataType::Utf8, true),
    ]));
    let null_batch = RecordBatch::try_new(
        null_schema,
        vec![
            Arc::new(StringArray::from(vec![
                META_KEY_REVISION,
                META_KEY_DIVERGENCE_TRACE,
            ])),
            Arc::new(StringArray::from(vec![None::<&str>, None::<&str>])),
        ],
    )
    .unwrap();
    store.db.drop_table(CANON_TABLE_META, &[]).await.unwrap();
    store
        .db
        .create_table(CANON_TABLE_META, vec![null_batch])
        .execute()
        .await
        .unwrap();
    assert!(store
        .load_revision()
        .await
        .unwrap_err()
        .contains("NULL value"));
    assert_eq!(store.load_divergence_trace().await.unwrap(), "");

    // Non-u64 revision fails closed.
    let bad_u64 = RecordBatch::try_new(
        Arc::new(Schema::new(vec![
            Field::new("key", DataType::Utf8, false),
            Field::new("value", DataType::Utf8, false),
        ])),
        vec![
            Arc::new(StringArray::from(vec![META_KEY_REVISION])),
            Arc::new(StringArray::from(vec!["not-a-u64"])),
        ],
    )
    .unwrap();
    store.db.drop_table(CANON_TABLE_META, &[]).await.unwrap();
    store
        .db
        .create_table(CANON_TABLE_META, vec![bad_u64])
        .execute()
        .await
        .unwrap();
    assert!(store.load_revision().await.unwrap_err().contains("non-u64"));

    // Non-StringArray value column fails closed.
    let int_meta = RecordBatch::try_new(
        Arc::new(Schema::new(vec![
            Field::new("key", DataType::Utf8, false),
            Field::new("value", DataType::Int32, false),
        ])),
        vec![
            Arc::new(StringArray::from(vec![META_KEY_REVISION])),
            Arc::new(Int32Array::from(vec![7])),
        ],
    )
    .unwrap();
    store.db.drop_table(CANON_TABLE_META, &[]).await.unwrap();
    store
        .db
        .create_table(CANON_TABLE_META, vec![int_meta])
        .execute()
        .await
        .unwrap();
    assert!(store
        .load_revision()
        .await
        .unwrap_err()
        .contains("missing StringArray"));

    super::super::store::invalidate_canon_store_cache(&pp);
    let _ = std::fs::remove_dir_all(&root);
}

#[tokio::test]
async fn w3b_migrate_rollback_compact_prune_and_disk_usage() {
    let root = std::env::temp_dir().join(format!(
        "nb-w3b-migrate-ops-{}-{}",
        std::process::id(),
        uuid::Uuid::new_v4().simple()
    ));
    std::fs::create_dir_all(&root).unwrap();
    let pp = root.to_string_lossy().to_string();
    let mut store = CanonStore::open(&pp).await.expect("open store");

    // disk_usage on existing root sums all 5 tables.
    let usage = store.disk_usage().unwrap();
    assert!(usage.total_bytes > 0);

    // disk_usage on missing root returns zeros.
    let orig_pp = store.project_path.clone();
    store.project_path = root.join("missing").to_string_lossy().to_string();
    let zero_usage = store.disk_usage().unwrap();
    assert_eq!(zero_usage.total_bytes, 0);
    store.project_path = orig_pp;

    // migrate_up no-op when already at target.
    let current = store.manifest().version;
    let noop = store.migrate_up(current).await.unwrap();
    assert!(noop.is_empty());

    // Injected failures on migrate_up_inner rollback cleanly.
    store.manifest.version = SchemaVersion(1);
    let err_edges = store
        .migrate_up_inner(current, Some(CANON_TABLE_EDGES))
        .await
        .unwrap_err();
    assert!(err_edges.contains("injected"), "{err_edges}");

    let err_meta = store
        .migrate_up_inner(current, Some(CANON_TABLE_META))
        .await
        .unwrap_err();
    assert!(err_meta.contains("save_manifest failure"), "{err_meta}");

    // Restore manifest version then exercise rollback (no-op + real target < current).
    store.manifest.version = current;
    store.migrate_rollback(current).await.unwrap();
    store.migrate_rollback(SchemaVersion(4)).await.unwrap();
    assert_eq!(store.manifest().version, SchemaVersion(4));

    // Generate multiple meta versions and compact with retain_versions = 1 to trigger prune.
    store.set_retain_versions(1);
    for rev in 1..=4 {
        store.save_revision(rev).await.unwrap();
    }
    let report = store.compact_tables().await.unwrap();
    assert_eq!(report.tables_compacted.len(), 5);

    super::super::store::invalidate_canon_store_cache(&pp);
    let _ = std::fs::remove_dir_all(&root);
}

#[tokio::test]
async fn w3b_migrate_dry_run_compact_threshold_and_error_paths() {
    use arrow_array::{RecordBatch, StringArray};
    use arrow_schema::{DataType, Field, Schema};
    use std::sync::Arc;

    let root = std::env::temp_dir().join(format!(
        "nb-w3b-migrate-err-{}-{}",
        std::process::id(),
        uuid::Uuid::new_v4().simple()
    ));
    std::fs::create_dir_all(&root).unwrap();
    let pp = root.to_string_lossy().to_string();
    let mut store = CanonStore::open(&pp).await.expect("open store");

    let current = store.manifest().version;
    let dry = store.migrate_dry_run(current).await.unwrap();
    assert!(dry.is_empty());

    // compact_if_needed：未达阈值返回 None；阈值设为 0 返回 Some
    store.set_compaction_threshold(10);
    assert!(store.compact_if_needed().await.unwrap().is_none());
    store.set_compaction_threshold(0);
    store.set_retain_versions(0);
    let report = store.compact_if_needed().await.unwrap().expect("compacted");
    assert_eq!(report.tables_compacted.len(), 5);
    assert_eq!(report.old_versions_removed, 0);

    // 破坏 canon_entities 使其缺字段，触发 add_columns + 后续失败回滚
    let slim_entities = RecordBatch::try_new(
        Arc::new(Schema::new(vec![Field::new("id", DataType::Utf8, false)])),
        vec![Arc::new(StringArray::from(vec!["e1"]))],
    )
    .unwrap();
    store
        .db
        .drop_table(CANON_TABLE_ENTITIES, &[])
        .await
        .unwrap();
    store
        .db
        .create_table(CANON_TABLE_ENTITIES, vec![slim_entities])
        .execute()
        .await
        .unwrap();
    store.manifest.version = SchemaVersion(1);
    let err_rb = store
        .migrate_up_inner(current, Some(CANON_TABLE_EDGES))
        .await;
    assert!(err_rb.is_err());

    // load_revision / load_divergence_trace 在空表与缺表分支
    let empty_meta = RecordBatch::new_empty(Arc::new(Schema::new(vec![
        Field::new("key", DataType::Utf8, false),
        Field::new("value", DataType::Utf8, false),
    ])));
    store.db.drop_table(CANON_TABLE_META, &[]).await.unwrap();
    store
        .db
        .create_table(CANON_TABLE_META, vec![empty_meta])
        .execute()
        .await
        .unwrap();
    assert_eq!(store.load_revision().await.unwrap(), 0);
    assert_eq!(store.load_divergence_trace().await.unwrap(), "");

    // migrate_rollback：无有效版本 & 目标表缺失
    let mut pre = std::collections::HashMap::new();
    pre.insert(CANON_TABLE_EDGES.to_string(), 999_999u64);
    CanonStore::save_lance_pre_migrate(&store.db, &pre)
        .await
        .unwrap();
    store.manifest.version = current;
    assert!(store.migrate_rollback(SchemaVersion(1)).await.is_err());

    store.db.drop_table(CANON_TABLE_EDGES, &[]).await.unwrap();
    assert!(store.migrate_rollback(SchemaVersion(1)).await.is_err());
    assert!(store.compact_tables().await.is_err());
    store.manifest.version = SchemaVersion(1);
    assert!(store.migrate_up_inner(current, None).await.is_err());

    // 缺 canon_meta 表分支
    store.db.drop_table(CANON_TABLE_META, &[]).await.unwrap();
    assert!(store.load_revision().await.is_err());
    assert!(store.load_divergence_trace().await.is_err());
    store.manifest.version = current;
    assert!(store.migrate_rollback(SchemaVersion(1)).await.is_err());

    super::super::store::invalidate_canon_store_cache(&pp);
    let _ = std::fs::remove_dir_all(&root);
}

#[tokio::test]
async fn w3c2_rollback_err_and_injected_entities_failure() {
    let root = std::env::temp_dir().join(format!(
        "nb-w3c2-migrate-rb-{}-{}",
        std::process::id(),
        uuid::Uuid::new_v4().simple()
    ));
    std::fs::create_dir_all(&root).unwrap();
    let pp = root.to_string_lossy().to_string();
    let mut store = CanonStore::open(&pp).await.expect("open store");
    let current = store.manifest().version;

    // rollback_err returns the exact error string even when mutated_tables is empty or populated.
    let empty_pre = HashMap::new();
    let msg = CanonStore::rollback_err(&store.db, &[], &empty_pre, "boom".to_string()).await;
    assert_eq!(msg, "boom");

    // Injected failure on the first table (entities) hits rollback_err cleanly.
    store.manifest.version = SchemaVersion(1);
    let err = store
        .migrate_up_inner(current, Some(CANON_TABLE_ENTITIES))
        .await
        .unwrap_err();
    assert!(err.contains("injected migration failure"), "{err}");

    super::super::store::invalidate_canon_store_cache(&pp);
    let _ = std::fs::remove_dir_all(&root);
}

#[tokio::test]
async fn e4_4_single_table_writes_preserve_pre_version_without_inline_prune() {
    let root = std::env::temp_dir().join(format!(
        "nb-e4-4-no-inline-prune-{}-{}",
        std::process::id(),
        uuid::Uuid::new_v4().simple()
    ));
    std::fs::create_dir_all(&root).unwrap();
    let pp = root.to_string_lossy().to_string();
    let store = CanonStore::open(&pp).await.expect("open store");

    // 写入初始基线实体与 revision，捕获跨表事务起始 pre_version
    store
        .upsert_entity(crate::canon::types::CanonEntity::new(
            "e-base",
            "character",
            "初始角色",
            1,
        ))
        .await
        .unwrap();
    store.save_revision(1).await.unwrap();

    let ent_tbl = store
        .db
        .open_table(CANON_TABLE_ENTITIES)
        .execute()
        .await
        .unwrap();
    let meta_tbl = store
        .db
        .open_table(CANON_TABLE_META)
        .execute()
        .await
        .unwrap();
    let pre_ent_ver = ent_tbl.version().await.unwrap();
    let pre_meta_ver = meta_tbl.version().await.unwrap();

    // 连续单表写入超过 LANCEDB_VERSION_COMPACT_THRESHOLD（每次 delete+add 推进 2 个版本）
    let iterations = (LANCEDB_VERSION_COMPACT_THRESHOLD / 2) + 2;
    for i in 0..iterations {
        store
            .upsert_entity(crate::canon::types::CanonEntity::new(
                "e-base",
                "character",
                format!("更新角色-{i}"),
                1,
            ))
            .await
            .unwrap();
        store.save_revision(10 + i as u64).await.unwrap();
    }

    let lancedb_dir = super::super::store::shared_lancedb_dir(Path::new(&pp));
    assert!(
        table_exceeds_version_threshold(
            &lancedb_dir,
            CANON_TABLE_ENTITIES,
            LANCEDB_VERSION_COMPACT_THRESHOLD,
        ),
        "single-table entity writes must NOT prune versions inline"
    );
    assert!(
        table_exceeds_version_threshold(
            &lancedb_dir,
            CANON_TABLE_META,
            LANCEDB_VERSION_COMPACT_THRESHOLD,
        ),
        "single-table meta writes must NOT prune versions inline"
    );

    // 验证事务前捕获的 pre_version 依然完整可回滚
    let ent_tbl_after = store
        .db
        .open_table(CANON_TABLE_ENTITIES)
        .execute()
        .await
        .unwrap();
    let meta_tbl_after = store
        .db
        .open_table(CANON_TABLE_META)
        .execute()
        .await
        .unwrap();
    super::super::store::rollback_table_to_version(&ent_tbl_after, pre_ent_ver, "e4_4/entities")
        .await
        .expect("pre_ent_ver must remain restorable after single-table writes");
    super::super::store::rollback_table_to_version(&meta_tbl_after, pre_meta_ver, "e4_4/meta")
        .await
        .expect("pre_meta_ver must remain restorable after save_revision writes");

    assert_eq!(store.load_revision().await.unwrap(), 1);
    let ent_reopened = store
        .db
        .open_table(CANON_TABLE_ENTITIES)
        .execute()
        .await
        .unwrap();
    let batches: Vec<arrow_array::RecordBatch> = ent_reopened
        .query()
        .only_if("id = 'e-base'")
        .execute()
        .await
        .unwrap()
        .try_collect()
        .await
        .unwrap();
    let jsons = super::super::store::read_data_column(&batches[0]).unwrap();
    assert_eq!(jsons.len(), 1);
    let restored: crate::canon::types::CanonEntity = serde_json::from_str(&jsons[0]).unwrap();
    assert_eq!(restored.canonical_name, "初始角色");

    super::super::store::invalidate_canon_store_cache(&pp);
    let _ = std::fs::remove_dir_all(&root);
}
