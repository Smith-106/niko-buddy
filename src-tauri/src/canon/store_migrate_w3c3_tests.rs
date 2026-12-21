// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use std::sync::Arc;

use arrow_array::{RecordBatch, StringArray};
use arrow_schema::{DataType, Field, Schema};

use super::*;

fn w3c3_migrate_root(tag: &str) -> std::path::PathBuf {
    let root = std::env::temp_dir().join(format!(
        "nb-w3c3-migrate-{tag}-{}-{}",
        std::process::id(),
        uuid::Uuid::new_v4().simple()
    ));
    std::fs::create_dir_all(&root).unwrap();
    root
}

#[tokio::test]
async fn w3c3_meta_missing_key_column_errors() {
    let root = w3c3_migrate_root("meta-no-key");
    let pp = root.to_string_lossy().to_string();
    let store = CanonStore::open(&pp).await.expect("open store");

    let no_key_meta = RecordBatch::try_new(
        Arc::new(Schema::new(vec![Field::new(
            "value",
            DataType::Utf8,
            false,
        )])),
        vec![Arc::new(StringArray::from(vec!["0"]))],
    )
    .unwrap();
    store.db.drop_table(CANON_TABLE_META, &[]).await.unwrap();
    store
        .db
        .create_table(CANON_TABLE_META, vec![no_key_meta])
        .execute()
        .await
        .unwrap();

    let rev_err = store.load_revision().await.unwrap_err();
    assert!(rev_err.contains("revision"), "{rev_err}");
    let trace_err = store.load_divergence_trace().await.unwrap_err();
    assert!(trace_err.contains("divergence trace"), "{trace_err}");

    super::super::store::invalidate_canon_store_cache(&pp);
    let _ = std::fs::remove_dir_all(&root);
}

#[tokio::test]
async fn w3c3_migrate_v3_to_v4_skips_empty_cols_and_handles_missing_table_and_meta() {
    let root = w3c3_migrate_root("v3-v4-errs");
    let pp = root.to_string_lossy().to_string();
    let mut store = CanonStore::open(&pp).await.expect("open store");

    // 1) SchemaVersion(3) -> SchemaVersion(4) only migrates edges; entities & episodes hit cols.is_empty().
    store.manifest.version = SchemaVersion(3);
    let plan = store
        .migrate_up_inner(SchemaVersion(4), None)
        .await
        .unwrap();
    assert!(!plan.is_empty());
    assert_eq!(store.manifest().version, SchemaVersion(4));

    // 2) migrate_table_add_columns on missing table returns `open {tname}` error.
    let open_err = CanonStore::migrate_table_add_columns(&store.db, "no_such_canon_tbl", &[])
        .await
        .unwrap_err();
    assert!(open_err.contains("open no_such_canon_tbl"), "{open_err}");

    // 3) Dropped canon_meta triggers save_lance_pre_migrate error during migrate_up_inner.
    store.db.drop_table(CANON_TABLE_META, &[]).await.unwrap();
    store.manifest.version = SchemaVersion(1);
    assert!(store
        .migrate_up_inner(SchemaVersion(4), None)
        .await
        .is_err());

    super::super::store::invalidate_canon_store_cache(&pp);
    let _ = std::fs::remove_dir_all(&root);
}

#[cfg(unix)]
#[tokio::test]
async fn w3c3_unix_readonly_table_dir_triggers_add_columns_and_compact_errors() {
    use std::os::unix::fs::PermissionsExt;

    struct RestorePerms(Vec<(std::path::PathBuf, u32)>);
    impl Drop for RestorePerms {
        fn drop(&mut self) {
            for (p, mode) in self.0.drain(..).rev() {
                let _ = std::fs::set_permissions(&p, std::fs::Permissions::from_mode(mode));
            }
        }
    }

    let root = w3c3_migrate_root("unix-ro");
    let pp = root.to_string_lossy().to_string();
    let store = CanonStore::open(&pp).await.expect("open store");

    // Slim canon_entities so add_columns has work to do and must write a new manifest.
    let slim_ent = RecordBatch::try_new(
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
        .create_table(CANON_TABLE_ENTITIES, vec![slim_ent])
        .execute()
        .await
        .unwrap();

    // Probe write restriction on table dir and subdirs (`_versions`/`data`/`_transactions`);
    // skip cleanly if running with root privileges or if filesystem ignores chmod.
    let ent_dir =
        std::path::PathBuf::from(db_path(&pp)).join(format!("{CANON_TABLE_ENTITIES}.lance"));
    let mut saved = Vec::new();
    let orig = std::fs::metadata(&ent_dir).unwrap().permissions().mode();
    saved.push((ent_dir.clone(), orig));
    let mut targets = Vec::new();
    if let Ok(rd) = std::fs::read_dir(&ent_dir) {
        for entry in rd.flatten() {
            let p = entry.path();
            if p.is_dir() {
                let m = std::fs::metadata(&p).unwrap().permissions().mode();
                saved.push((p.clone(), m));
                targets.push(p);
            }
        }
    }
    let _guard = RestorePerms(saved);
    for p in &targets {
        std::fs::set_permissions(p, std::fs::Permissions::from_mode(0o555)).unwrap();
    }
    std::fs::set_permissions(&ent_dir, std::fs::Permissions::from_mode(0o555)).unwrap();
    let versions_dir = ent_dir.join("_versions");
    let probe_dir = if versions_dir.is_dir() {
        &versions_dir
    } else {
        &ent_dir
    };
    let probe = probe_dir.join(".w3c3_probe");
    if std::fs::write(&probe, b"x").is_ok() {
        let _ = std::fs::remove_file(&probe);
        drop(_guard);
        super::super::store::invalidate_canon_store_cache(&pp);
        let _ = std::fs::remove_dir_all(&root);
        return;
    }

    // add_columns on read-only directory hits error arm deterministically.
    let plan = plan_migration(
        SchemaVersion(1),
        crate::canon::types::CURRENT_SCHEMA_VERSION,
    );
    let ent_cols: Vec<_> = plan
        .added_columns
        .iter()
        .copied()
        .filter(|c| c.table == CANON_TABLE_ENTITIES)
        .collect();
    if !ent_cols.is_empty() {
        let add_err =
            CanonStore::migrate_table_add_columns(&store.db, CANON_TABLE_ENTITIES, &ent_cols)
                .await
                .unwrap_err();
        assert!(add_err.contains("add_columns"), "{add_err}");
    }

    // Compact hits error arm on read-only directory (or returns Ok if single fragment).
    let _ = store.compact_tables().await;

    drop(_guard);
    super::super::store::invalidate_canon_store_cache(&pp);
    let _ = std::fs::remove_dir_all(&root);
}

#[tokio::test]
async fn w3c4_revision_divergence_edge_rows_rollback_and_compact() {
    let root = w3c3_migrate_root("rev-div-compact");
    let pp = root.to_string_lossy().to_string();
    let store = CanonStore::open(&pp).await.expect("open store");

    // 1) Compact after multiple inserts hits cstats.compaction Some branch.
    store
        .upsert_entity(crate::canon::types::CanonEntity::new(
            "c1",
            "character",
            "甲",
            1,
        ))
        .await
        .unwrap();
    store
        .upsert_entity(crate::canon::types::CanonEntity::new(
            "c2",
            "character",
            "乙",
            1,
        ))
        .await
        .unwrap();
    let _ = store.compact_tables().await.unwrap();

    // 2) migrate_up_inner with fail_step = Some(CANON_TABLE_META) after mutating tables
    //    exercises rollback_tables_best_effort checkout+restore.
    let v1_root = w3c3_migrate_root("mig-meta-fail");
    let v1_pp = v1_root.to_string_lossy().to_string();
    let mut v1_store = CanonStore::open(&v1_pp).await.unwrap();
    v1_store.manifest = SchemaManifest::new(SchemaVersion(1));
    let target = crate::canon::types::CURRENT_SCHEMA_VERSION;
    if v1_store.manifest.version < target {
        let res = v1_store
            .migrate_up_inner(target, Some(CANON_TABLE_META))
            .await;
        assert!(res.is_err());
    }

    // 3) Empty value row / missing value col in canon_meta for load_revision & load_divergence_trace.
    let no_val = RecordBatch::try_new(
        Arc::new(Schema::new(vec![Field::new("key", DataType::Utf8, false)])),
        vec![Arc::new(StringArray::from(vec![META_KEY_DIVERGENCE_TRACE]))],
    )
    .unwrap();
    store.db.drop_table(CANON_TABLE_META, &[]).await.unwrap();
    store
        .db
        .create_table(CANON_TABLE_META, vec![no_val])
        .execute()
        .await
        .unwrap();
    assert_eq!(store.load_divergence_trace().await.unwrap(), "");

    let null_trace = RecordBatch::try_new(
        Arc::new(Schema::new(vec![
            Field::new("key", DataType::Utf8, false),
            Field::new("value", DataType::Utf8, true),
        ])),
        vec![
            Arc::new(StringArray::from(vec![META_KEY_DIVERGENCE_TRACE])),
            Arc::new(StringArray::from(vec![Option::<&str>::None])),
        ],
    )
    .unwrap();
    store.db.drop_table(CANON_TABLE_META, &[]).await.unwrap();
    store
        .db
        .create_table(CANON_TABLE_META, vec![null_trace])
        .execute()
        .await
        .unwrap();
    assert_eq!(store.load_divergence_trace().await.unwrap(), "");
    assert_eq!(store.load_revision().await.unwrap(), 0);

    super::super::store::invalidate_canon_store_cache(&pp);
    super::super::store::invalidate_canon_store_cache(&v1_pp);
    let _ = std::fs::remove_dir_all(&root);
    let _ = std::fs::remove_dir_all(&v1_root);
}

#[cfg(unix)]
#[tokio::test]
async fn w3c4_unix_migrate_up_inner_readonly_hits_rollback_err() {
    use std::os::unix::fs::PermissionsExt;

    struct RestorePerms(Vec<(std::path::PathBuf, u32)>);
    impl Drop for RestorePerms {
        fn drop(&mut self) {
            for (p, m) in self.0.iter().rev() {
                let _ = std::fs::set_permissions(p, std::fs::Permissions::from_mode(*m));
            }
        }
    }

    let root = w3c3_migrate_root("unix-up-ro");
    let pp = root.to_string_lossy().to_string();
    let mut store = CanonStore::open(&pp).await.expect("open store");
    // Drop one additive column by recreating canon_entities with minimal schema so add_columns fires.
    let min_ent = RecordBatch::try_new(
        Arc::new(Schema::new(vec![
            Field::new("id", DataType::Utf8, false),
            Field::new("data", DataType::Utf8, false),
        ])),
        vec![
            Arc::new(StringArray::from(vec!["e1"])),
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
        .create_table(CANON_TABLE_ENTITIES, vec![min_ent])
        .execute()
        .await
        .unwrap();

    let ent_dir =
        std::path::PathBuf::from(db_path(&pp)).join(format!("{CANON_TABLE_ENTITIES}.lance"));
    if !ent_dir.is_dir() {
        crate::canon::store::invalidate_canon_store_cache(&pp);
        let _ = std::fs::remove_dir_all(&root);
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
        let _ = std::fs::remove_dir_all(&root);
        return;
    }

    store.manifest = SchemaManifest::new(SchemaVersion(1));
    let target = crate::canon::types::CURRENT_SCHEMA_VERSION;
    if store.manifest.version < target {
        let err = store.migrate_up_inner(target, None).await.unwrap_err();
        assert!(err.contains("add_columns"), "{err}");
    }

    drop(_guard);
    crate::canon::store::invalidate_canon_store_cache(&pp);
    let _ = std::fs::remove_dir_all(&root);
}
