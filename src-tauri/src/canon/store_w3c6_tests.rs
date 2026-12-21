// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use std::path::{Path, PathBuf};
use std::sync::Arc;

use arrow_array::{BooleanArray, Int32Array, RecordBatch, StringArray};
use arrow_schema::{DataType, Field, Schema};

use super::*;

fn w3c6_store_project(tag: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!(
        "nb-w3c6-store-{tag}-{}-{}",
        std::process::id(),
        uuid::Uuid::new_v4().simple()
    ));
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

fn w3c6_edge(id: &str, v: Option<i32>, inv: Option<i32>) -> CanonEdge {
    let mut e = CanonEdge::new(id, "src", "tgt", "rel", EdgeKind::WorldFact);
    e.valid_at = v;
    e.invalid_at = inv;
    e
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

fn w3c6_corrupt_manifests(db_root: &Path, table_name: &str) -> usize {
    let versions_dir = db_root
        .join(format!("{table_name}.lance"))
        .join("_versions");
    let mut touched = 0usize;
    if let Ok(rd) = std::fs::read_dir(&versions_dir) {
        for entry in rd.flatten() {
            let p = entry.path();
            if p.extension().and_then(|e| e.to_str()) == Some("manifest") {
                std::fs::remove_file(&p).unwrap();
                std::fs::create_dir(&p).unwrap();
                touched += 1;
            }
        }
    }
    touched
}

#[tokio::test]
async fn w3c6_corrupt_data_and_manifest_trigger_store_collect_and_query_errors() {
    let dir = w3c6_store_project("corrupt-data");
    let pp = dir.to_string_lossy().to_string();
    let store = CanonStore::open(&pp).await.unwrap();
    let db_root = PathBuf::from(db_path(&pp));

    // Seed rows across all 4 core/event tables so each table has a data/*.lance file.
    let ent = CanonEntity::new("e1", "character", "林渊", 1);
    store.upsert_entity(ent.clone()).await.unwrap();
    store
        .upsert_edge(w3c6_edge("ed1", Some(1), None))
        .await
        .unwrap();
    store
        .ingest_episode(CanonEpisode::new("ep1", 1, "e1", "d1"))
        .await
        .unwrap();
    let mut ev = CanonEvent::new_supersede(
        1,
        &SupersedeRequest {
            old_edge_ids: vec![],
            new_edges: vec![],
            cap_chapter: 1,
            caused_by: None,
        },
    );
    store.append_canon_event(&mut ev).await.unwrap();

    // Corrupt data files to trigger collect / count error propagation.
    assert!(w3c6_corrupt_data_files(&db_root, CANON_TABLE_ENTITIES) > 0);
    assert!(store.upsert_entities(&[ent]).await.is_err());

    assert!(w3c6_corrupt_data_files(&db_root, CANON_TABLE_EDGES) > 0);
    assert!(store
        .upsert_edges(vec![w3c6_edge("ed2", Some(1), None)])
        .await
        .is_err());
    assert!(store.invalidate_edge("ed1", 2).await.is_err());
    assert!(store
        .query_edges_paged(&CanonEdgeFilter::default())
        .await
        .is_err());

    assert!(w3c6_corrupt_data_files(&db_root, CANON_TABLE_EVENTS) > 0);
    let mut ev2 = CanonEvent::new_supersede(
        2,
        &SupersedeRequest {
            old_edge_ids: vec![],
            new_edges: vec![],
            cap_chapter: 2,
            caused_by: None,
        },
    );
    assert!(store.append_canon_event(&mut ev2).await.is_err());
    assert!(store.query_canon_events().await.is_err());

    assert!(w3c6_corrupt_data_files(&db_root, CANON_TABLE_EPISODES) > 0);
    assert!(store
        .ingest_episode(CanonEpisode::new("ep2", 1, "e1", "d1"))
        .await
        .is_err());
    assert!(store
        .query_episodes_by_chapter(1, None, None)
        .await
        .is_err());

    // Corrupt canon_edges manifest -> query_edges (L707) and query_edges_paged (L752).
    assert!(w3c6_corrupt_manifests(&db_root, CANON_TABLE_EDGES) > 0);
    assert!(store
        .query_edges(&CanonEdgeFilter::default())
        .await
        .is_err());
    assert!(store
        .query_edges_paged(&CanonEdgeFilter::default())
        .await
        .is_err());

    // Drop canon_events -> query_canon_events open error.
    store.db.drop_table(CANON_TABLE_EVENTS, &[]).await.unwrap();
    assert!(store.query_canon_events().await.is_err());

    invalidate_canon_store_cache(&pp);
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn w3c6_schema_mismatch_triggers_upsert_invalidate_supersede_and_ingest_errors() {
    let dir = w3c6_store_project("schema-mismatch");
    let pp = dir.to_string_lossy().to_string();
    let store = CanonStore::open(&pp).await.unwrap();

    // 1) canon_entities missing `id` column -> upsert_entity delete error (L351, L440).
    let ent_no_id = RecordBatch::try_new(
        Arc::new(Schema::new(vec![Field::new("data", DataType::Utf8, false)])),
        vec![Arc::new(StringArray::from(vec!["{}"]))],
    )
    .unwrap();
    store
        .db
        .drop_table(CANON_TABLE_ENTITIES, &[])
        .await
        .unwrap();
    store
        .db
        .create_table(CANON_TABLE_ENTITIES, vec![ent_no_id])
        .execute()
        .await
        .unwrap();
    assert!(store
        .upsert_entity(CanonEntity::new("e1", "character", "林", 1))
        .await
        .unwrap_err()
        .contains("entities delete"));

    // 2) canon_entities with `id`, `data` + extra non-null column -> upsert_entities add batch error (L533).
    let ent_extra = RecordBatch::try_new(
        Arc::new(Schema::new(vec![
            Field::new("id", DataType::Utf8, false),
            Field::new("data", DataType::Utf8, false),
            Field::new("extra_req", DataType::Int32, false),
        ])),
        vec![
            Arc::new(StringArray::from(vec!["other-id"])),
            Arc::new(StringArray::from(vec!["{}"])),
            Arc::new(Int32Array::from(vec![1])),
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
        .create_table(CANON_TABLE_ENTITIES, vec![ent_extra])
        .execute()
        .await
        .unwrap();
    assert!(store
        .upsert_entities(&[CanonEntity::new("e-new", "character", "林", 1)])
        .await
        .unwrap_err()
        .contains("entities add batch"));

    // 3) canon_edges with full schema + extra non-null column -> invalidate_edge (L611) & supersede_edges (L674).
    let edge = w3c6_edge("e-inv", Some(1), None);
    let base_edge = edges_batch(&edge).unwrap();
    let mut edge_fields: Vec<Field> = edges_schema()
        .fields()
        .iter()
        .map(|f| (**f).clone())
        .collect();
    edge_fields.push(Field::new("extra_req", DataType::Int32, false));
    let mut edge_cols = base_edge.columns().to_vec();
    edge_cols.push(Arc::new(Int32Array::from(vec![7])));
    let edge_extra = RecordBatch::try_new(Arc::new(Schema::new(edge_fields)), edge_cols).unwrap();
    store.db.drop_table(CANON_TABLE_EDGES, &[]).await.unwrap();
    store
        .db
        .create_table(CANON_TABLE_EDGES, vec![edge_extra])
        .execute()
        .await
        .unwrap();
    assert!(store
        .invalidate_edge("e-inv", 2)
        .await
        .unwrap_err()
        .contains("edges re-add"));
    assert!(store
        .supersede_edges(SupersedeRequest {
            old_edge_ids: vec![],
            new_edges: vec![w3c6_edge("e-sup-new", Some(2), None)],
            cap_chapter: 2,
            caused_by: None,
        })
        .await
        .is_err());

    // 4) canon_episodes with required query cols + extra non-null column -> ingest_episode add error (L883).
    let ep_extra = RecordBatch::try_new(
        Arc::new(Schema::new(vec![
            Field::new("id", DataType::Utf8, false),
            Field::new("chapter_number", DataType::Int32, false),
            Field::new("digest", DataType::Utf8, false),
            Field::new("archived", DataType::Boolean, true),
            Field::new("data", DataType::Utf8, false),
            Field::new("extra_req", DataType::Int32, false),
        ])),
        vec![
            Arc::new(StringArray::from(vec!["ep-other"])),
            Arc::new(Int32Array::from(vec![9])),
            Arc::new(StringArray::from(vec!["other"])),
            Arc::new(BooleanArray::from(vec![Some(false)])),
            Arc::new(StringArray::from(vec!["{}"])),
            Arc::new(Int32Array::from(vec![1])),
        ],
    )
    .unwrap();
    store
        .db
        .drop_table(CANON_TABLE_EPISODES, &[])
        .await
        .unwrap();
    store
        .db
        .create_table(CANON_TABLE_EPISODES, vec![ep_extra])
        .execute()
        .await
        .unwrap();
    assert!(store
        .ingest_episode(CanonEpisode::new("ep-new", 1, "e1", "d-new"))
        .await
        .unwrap_err()
        .contains("episodes add"));

    invalidate_canon_store_cache(&pp);
    let _ = std::fs::remove_dir_all(&dir);
}

#[cfg(unix)]
#[tokio::test]
async fn w3c6_unix_unreadable_db_root_and_readonly_meta_save_manifest() {
    use std::os::unix::fs::PermissionsExt;

    struct RestorePerms(Vec<(PathBuf, u32)>);
    impl Drop for RestorePerms {
        fn drop(&mut self) {
            for (p, m) in self.0.iter().rev() {
                let _ = std::fs::set_permissions(p, std::fs::Permissions::from_mode(*m));
            }
        }
    }

    // A) chmod 0o000 on db_root -> open_without_auto_migrate fails at list tables (L143).
    let dir_a = w3c6_store_project("unix-list-tables");
    let pp_a = dir_a.to_string_lossy().to_string();
    let db_root_a = PathBuf::from(db_path(&pp_a));
    std::fs::create_dir_all(&db_root_a).unwrap();
    let mode_a = std::fs::metadata(&db_root_a).unwrap().permissions().mode();
    let guard_a = RestorePerms(vec![(db_root_a.clone(), mode_a)]);
    std::fs::set_permissions(&db_root_a, std::fs::Permissions::from_mode(0o000)).unwrap();
    if std::fs::read_dir(&db_root_a).is_err() {
        assert!(CanonStore::open_without_auto_migrate(&pp_a).await.is_err());
    }
    drop(guard_a);
    invalidate_canon_store_cache(&pp_a);
    let _ = std::fs::remove_dir_all(&dir_a);

    // B) Pre-create empty canon_meta (no core tables, no schema_version row) and make it read-only
    //    so open_without_auto_migrate fails at save_manifest (L190).
    let dir_b = w3c6_store_project("unix-save-manifest");
    let pp_b = dir_b.to_string_lossy().to_string();
    let db_root_b = PathBuf::from(db_path(&pp_b));
    std::fs::create_dir_all(&db_root_b).unwrap();
    let db_b = connect(&db_path(&pp_b)).execute().await.unwrap();
    let empty_meta = RecordBatch::new_empty(meta_schema());
    db_b.create_table(CANON_TABLE_META, vec![empty_meta])
        .execute()
        .await
        .unwrap();
    drop(db_b);
    let meta_dir = db_root_b.join(format!("{CANON_TABLE_META}.lance"));
    if meta_dir.is_dir() {
        let mut saved = vec![(
            meta_dir.clone(),
            std::fs::metadata(&meta_dir).unwrap().permissions().mode(),
        )];
        let mut subdirs = Vec::new();
        if let Ok(rd) = std::fs::read_dir(&meta_dir) {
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
        let guard_b = RestorePerms(saved);
        for p in &subdirs {
            std::fs::set_permissions(p, std::fs::Permissions::from_mode(0o555)).unwrap();
        }
        std::fs::set_permissions(&meta_dir, std::fs::Permissions::from_mode(0o555)).unwrap();
        let probe = meta_dir.join("_versions").join(".w3c6_probe");
        if std::fs::write(&probe, b"x").is_err() {
            assert!(CanonStore::open_without_auto_migrate(&pp_b).await.is_err());
        } else {
            let _ = std::fs::remove_file(&probe);
        }
        drop(guard_b);
    }
    invalidate_canon_store_cache(&pp_b);
    let _ = std::fs::remove_dir_all(&dir_b);
}
