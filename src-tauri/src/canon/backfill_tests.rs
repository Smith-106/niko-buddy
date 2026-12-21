// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

//! `canon::backfill` 向量分区（last-write-wins）与归档实体物理清向量单元测试（P0-3b）。

use super::{
    align_batch_to_schema, backfill_and_index_post_migrate, backfill_null_fts_text,
    backfill_table_kind, build_chunk_batches, canon_distance_to_score, canon_vectors_batch,
    canon_vectors_schema, collect_archived_entity_ids, delete_canon_vectors,
    ensure_all_canon_fts_indices, err_entity, err_table, is_valid_canon_embedding,
    maintain_canon_health, partition_canon_vector_updates, purge_archived_canon_vectors,
    read_id_and_data_rows, recall_canon_vectors, upsert_canon_vectors, CanonTableKind,
    CanonVectorRow, ParsedCanonRow, CANON_TABLE_EDGES, CANON_TABLE_ENTITIES, CANON_TABLE_EPISODES,
    CANON_TABLE_VECTORS,
};
use crate::canon::commands::CanonCommandState;
use crate::canon::commands_core::{canon_search_impl, canon_upsert_entities_impl};
use crate::canon::search::{CanonFtsTable, CanonSearch};
use crate::canon::store::CanonStore;
use crate::canon::store_state::{
    edge_fts_text, edges_batch, entities_batch_many, entity_fts_text, episode_fts_text,
    episodes_batch,
};
use crate::canon::types::{CanonEdge, CanonEntity, CanonEpisode, EdgeKind, CURRENT_SCHEMA_VERSION};
use crate::commands::vectorstore_ann::{get_or_connect_db, invalidate_db_conn};
use arrow_array::{
    Array, ArrayRef, BooleanArray, FixedSizeListArray, Float16Array, Float32Array, Int32Array,
    RecordBatch, StringArray,
};
use arrow_schema::{DataType, Field, Schema, SchemaRef};
use futures::TryStreamExt;
use half::f16;
use lancedb::index::IndexType;
use lancedb::query::ExecutableQuery;
use std::path::PathBuf;
use std::sync::Arc;

fn tmp_vec_project() -> PathBuf {
    use std::sync::atomic::{AtomicU64, Ordering};
    static COUNTER: AtomicU64 = AtomicU64::new(0);
    let ts = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    let id = COUNTER.fetch_add(1, Ordering::SeqCst);
    let p = std::env::temp_dir().join(format!(
        "niko-canon-backfill-vec-{}-{ts}-{id}",
        std::process::id()
    ));
    std::fs::create_dir_all(&p).unwrap();
    p
}

fn vec32(val: f32) -> Vec<f32> {
    let mut v = vec![0.0_f32; 32];
    v[0] = val;
    v
}

async fn read_vector_entity_ids(project_path: &str) -> Vec<String> {
    let db = get_or_connect_db(project_path).await.unwrap();
    let tbl = db.open_table(CANON_TABLE_VECTORS).execute().await.unwrap();
    let batches: Vec<_> = tbl
        .query()
        .execute()
        .await
        .unwrap()
        .try_collect()
        .await
        .unwrap();
    let mut ids = Vec::new();
    for b in &batches {
        let col = b
            .column_by_name("entity_id")
            .and_then(|c| c.as_any().downcast_ref::<StringArray>())
            .unwrap();
        for i in 0..b.num_rows() {
            if !col.is_null(i) {
                ids.push(col.value(i).to_string());
            }
        }
    }
    ids.sort();
    ids
}

#[test]
fn partition_canon_vector_updates_splits_archived_and_enforces_last_write_wins() {
    assert!(!is_valid_canon_embedding(&[]));
    assert!(!is_valid_canon_embedding(&[0.0, 0.0]));
    assert!(!is_valid_canon_embedding(&[f32::NAN, 1.0]));
    assert!(is_valid_canon_embedding(&[1.0, 0.0]));

    // Case 1: 先归档后未归档（无向量）→ 取消待删
    let mut arch_then_unarch_no_vec_1 = CanonEntity::new("e-reopen", "character", "甲", 1);
    arch_then_unarch_no_vec_1.archived = true;
    arch_then_unarch_no_vec_1.embedding = Some(vec32(1.0));
    let arch_then_unarch_no_vec_2 = CanonEntity::new("e-reopen", "character", "甲", 1);

    // Case 2: 先归档后未归档（带向量）→ 取消待删并写入新向量
    let mut arch_then_vec_1 = CanonEntity::new("e-revec", "character", "乙", 1);
    arch_then_vec_1.archived = true;
    let mut arch_then_vec_2 = CanonEntity::new("e-revec", "character", "乙", 2);
    arch_then_vec_2.embedding = Some(vec32(2.5));

    // Case 3: 先未归档（带向量）后归档 → 撤销写入并进待删列表
    let mut vec_then_arch_1 = CanonEntity::new("e-drop", "item", "断剑", 1);
    vec_then_arch_1.embedding = Some(vec32(3.5));
    let mut vec_then_arch_2 = CanonEntity::new("e-drop", "item", "断剑", 1);
    vec_then_arch_2.archived = true;

    // Case 4: 纯归档且无 embedding → 进待删列表
    let mut pure_arch = CanonEntity::new("e-pure-arch", "location", "废墟", 1);
    pure_arch.archived = true;

    // Case 5: 未归档有效向量覆盖同 ID 旧有效向量（last-write-wins）
    let mut dup_1 = CanonEntity::new("e-dup", "character", "丙旧", 1);
    dup_1.embedding = Some(vec32(4.0));
    let mut dup_2 = CanonEntity::new("e-dup", "character", "丙新", 3);
    dup_2.embedding = Some(vec32(9.0));

    // Case 6: 零范数无效向量跳过，不写也不删
    let mut invalid_vec = CanonEntity::new("e-invalid", "item", "灰石", 1);
    invalid_vec.embedding = Some(vec![0.0_f32; 32]);

    let mut batch = vec![
        arch_then_unarch_no_vec_1,
        arch_then_unarch_no_vec_2,
        arch_then_vec_1,
        arch_then_vec_2,
        vec_then_arch_1,
        vec_then_arch_2,
        pure_arch,
        dup_1,
        dup_2,
        invalid_vec,
    ];

    let (rows, delete_ids) = partition_canon_vector_updates(&mut batch);

    // 全部输入实体均已剥离 embedding
    assert!(batch.iter().all(|e| e.embedding.is_none()));

    assert_eq!(
        delete_ids,
        vec!["e-drop".to_string(), "e-pure-arch".to_string()]
    );
    assert_eq!(
        rows.iter()
            .map(|r| r.entity_id.as_str())
            .collect::<Vec<_>>(),
        vec!["e-revec", "e-dup"]
    );
    assert_eq!(rows[0].vector[0], 2.5);
    assert_eq!(rows[1].canonical_name, "丙新");
    assert_eq!(rows[1].vector[0], 9.0);
}

#[tokio::test]
async fn delete_canon_vectors_handles_missing_table_and_deletes_targeted_ids() {
    let dir = tmp_vec_project();
    let pp = dir.to_string_lossy().to_string();

    // 表不存在或空 ID 列表均优雅返回 Ok(0)
    assert_eq!(delete_canon_vectors(&pp, &[]).await.unwrap(), 0);
    assert_eq!(
        delete_canon_vectors(&pp, &["missing".into()])
            .await
            .unwrap(),
        0
    );

    upsert_canon_vectors(
        &pp,
        &[
            CanonVectorRow {
                entity_id: "ent-keep".into(),
                entity_type: "character".into(),
                canonical_name: "林澈".into(),
                first_seen_chapter: 1,
                valid_at: Some(1),
                invalid_at: None,
                archived: false,
                vector: vec32(1.0),
            },
            CanonVectorRow {
                entity_id: "ent-del".into(),
                entity_type: "item".into(),
                canonical_name: "旧符".into(),
                first_seen_chapter: 1,
                valid_at: Some(1),
                invalid_at: None,
                archived: false,
                vector: vec32(2.0),
            },
        ],
    )
    .await
    .unwrap();

    let removed = delete_canon_vectors(
        &pp,
        &[
            "ent-del".into(),
            "ent-del".into(),
            "ghost".into(),
            "  ".into(),
        ],
    )
    .await
    .unwrap();
    assert_eq!(removed, 1);
    assert_eq!(read_vector_entity_ids(&pp).await, vec!["ent-keep"]);

    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn purge_archived_canon_vectors_cleans_both_vector_and_entity_archived_rows() {
    let dir = tmp_vec_project();
    let pp = dir.to_string_lossy().to_string();

    // 缺失向量表返回 Ok(0)
    assert_eq!(purge_archived_canon_vectors(&pp).await.unwrap(), 0);

    let store = CanonStore::open(&pp).await.unwrap();
    let active_ent = CanonEntity::new("ent-active", "character", "顾清河", 1);
    let mut archived_ent = CanonEntity::new("ent-arch-in-entities", "character", "旧长老", 1);
    archived_ent.archived = true;
    store
        .upsert_entities(&[active_ent, archived_ent])
        .await
        .unwrap();
    drop(store);

    // canon_vectors 写入 3 行：
    // 1) ent-active：双表均未归档 → 必须保留；
    // 2) ent-arch-in-entities：vectors 侧 archived=false，但 entities 侧 archived=true → 跨表清理；
    // 3) ent-arch-in-vectors：vectors 侧自身 archived=true → 直接清理。
    upsert_canon_vectors(
        &pp,
        &[
            CanonVectorRow {
                entity_id: "ent-active".into(),
                entity_type: "character".into(),
                canonical_name: "顾清河".into(),
                first_seen_chapter: 1,
                valid_at: Some(1),
                invalid_at: None,
                archived: false,
                vector: vec32(1.0),
            },
            CanonVectorRow {
                entity_id: "ent-arch-in-entities".into(),
                entity_type: "character".into(),
                canonical_name: "旧长老".into(),
                first_seen_chapter: 1,
                valid_at: Some(1),
                invalid_at: None,
                archived: false,
                vector: vec32(2.0),
            },
            CanonVectorRow {
                entity_id: "ent-arch-in-vectors".into(),
                entity_type: "location".into(),
                canonical_name: "旧塔".into(),
                first_seen_chapter: 1,
                valid_at: Some(1),
                invalid_at: None,
                archived: true,
                vector: vec32(3.0),
            },
        ],
    )
    .await
    .unwrap();

    let purged = purge_archived_canon_vectors(&pp).await.unwrap();
    assert_eq!(purged, 2);
    assert_eq!(read_vector_entity_ids(&pp).await, vec!["ent-active"]);

    // 再次运行幂等返回 Ok(0)
    assert_eq!(purge_archived_canon_vectors(&pp).await.unwrap(), 0);

    // maintain_canon_health 收尾同样清理新增归档实体的向量且保留活跃实体
    let store = CanonStore::open(&pp).await.unwrap();
    let mut now_archived = CanonEntity::new("ent-active", "character", "顾清河", 1);
    now_archived.archived = true;
    let keep2 = CanonEntity::new("ent-keep-2", "item", "青冥剑", 2);
    store.upsert_entities(&[now_archived, keep2]).await.unwrap();
    drop(store);

    upsert_canon_vectors(
        &pp,
        &[CanonVectorRow {
            entity_id: "ent-keep-2".into(),
            entity_type: "item".into(),
            canonical_name: "青冥剑".into(),
            first_seen_chapter: 2,
            valid_at: Some(2),
            invalid_at: None,
            archived: false,
            vector: vec32(5.0),
        }],
    )
    .await
    .unwrap();

    maintain_canon_health(&pp).await.unwrap();
    assert_eq!(read_vector_entity_ids(&pp).await, vec!["ent-keep-2"]);

    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn canon_upsert_entities_impl_deletes_archived_and_honors_last_write_wins() {
    let dir = tmp_vec_project();
    let pp = dir.to_string_lossy().to_string();
    let state = CanonCommandState::default();

    let mut e1 = CanonEntity::new("ent-a", "character", "角色A", 1);
    e1.embedding = Some(vec32(1.0));
    let mut e2 = CanonEntity::new("ent-b", "character", "角色B", 1);
    e2.embedding = Some(vec32(2.0));
    canon_upsert_entities_impl(&state, pp.clone(), vec![e1, e2])
        .await
        .unwrap();
    assert_eq!(read_vector_entity_ids(&pp).await, vec!["ent-a", "ent-b"]);

    // 同批：ent-a 归档 → 物理删除向量；ent-b 先归档后取消归档 → 保留原向量不误删
    let mut e1_arch = CanonEntity::new("ent-a", "character", "角色A", 1);
    e1_arch.archived = true;
    let mut e2_arch = CanonEntity::new("ent-b", "character", "角色B", 1);
    e2_arch.archived = true;
    let e2_reopen = CanonEntity::new("ent-b", "character", "角色B", 1);

    canon_upsert_entities_impl(&state, pp.clone(), vec![e1_arch, e2_arch, e2_reopen])
        .await
        .unwrap();
    assert_eq!(read_vector_entity_ids(&pp).await, vec!["ent-b"]);

    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn def_w2_010_upsert_canon_vectors_refuses_drop_on_dim_mismatch_and_preserves_history() {
    let dir = tmp_vec_project();
    let pp = dir.to_string_lossy().to_string();

    upsert_canon_vectors(
        &pp,
        &[
            CanonVectorRow {
                entity_id: "ent-hist-1".into(),
                entity_type: "character".into(),
                canonical_name: "林清".into(),
                first_seen_chapter: 1,
                valid_at: Some(1),
                invalid_at: None,
                archived: false,
                vector: vec32(1.0),
            },
            CanonVectorRow {
                entity_id: "ent-hist-2".into(),
                entity_type: "item".into(),
                canonical_name: "玉佩".into(),
                first_seen_chapter: 2,
                valid_at: Some(2),
                invalid_at: None,
                archived: false,
                vector: vec32(2.0),
            },
        ],
    )
    .await
    .unwrap();

    // Incremental upsert with mismatched dim (16 != 32) MUST return Err and NEVER drop_table
    let mut vec16 = vec![0.0_f32; 16];
    vec16[0] = 1.0;
    let err = upsert_canon_vectors(
        &pp,
        &[CanonVectorRow {
            entity_id: "ent-bad-dim".into(),
            entity_type: "character".into(),
            canonical_name: "维度错".into(),
            first_seen_chapter: 3,
            valid_at: Some(3),
            invalid_at: None,
            archived: false,
            vector: vec16,
        }],
    )
    .await
    .expect_err("dim mismatch during incremental upsert must fail closed");
    assert!(
        err.contains("schema mismatch") && err.contains("rebuild"),
        "got: {err}"
    );
    assert_eq!(
        read_vector_entity_ids(&pp).await,
        vec!["ent-hist-1", "ent-hist-2"],
        "historical vectors must be preserved intact on dim mismatch"
    );

    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn def_w2_049_and_051_canon_vectors_reject_invalid_vectors_and_dim_mismatch_on_recall() {
    assert_eq!(super::canon_distance_to_score(f32::NAN), None);
    assert_eq!(super::canon_distance_to_score(f32::INFINITY), None);
    assert_eq!(super::canon_distance_to_score(f32::NEG_INFINITY), None);
    assert!((super::canon_distance_to_score(0.0).unwrap() - 1.0).abs() < 1e-9);

    let dir = tmp_vec_project();
    let pp = dir.to_string_lossy().to_string();

    // Reject zero-norm / NaN / Inf on upsert
    for bad_vec in [
        vec![0.0_f32; 32],
        {
            let mut v = vec32(1.0);
            v[3] = f32::NAN;
            v
        },
        {
            let mut v = vec32(1.0);
            v[3] = f32::INFINITY;
            v
        },
    ] {
        assert!(
            upsert_canon_vectors(
                &pp,
                &[CanonVectorRow {
                    entity_id: "ent-bad".into(),
                    entity_type: "character".into(),
                    canonical_name: "坏向量".into(),
                    first_seen_chapter: 1,
                    valid_at: Some(1),
                    invalid_at: None,
                    archived: false,
                    vector: bad_vec,
                }],
            )
            .await
            .is_err(),
            "non-finite or zero-norm vector must fail closed on upsert"
        );
    }

    // Seed valid 32-dim row
    upsert_canon_vectors(
        &pp,
        &[CanonVectorRow {
            entity_id: "ent-ok".into(),
            entity_type: "character".into(),
            canonical_name: "正常实体".into(),
            first_seen_chapter: 1,
            valid_at: Some(1),
            invalid_at: None,
            archived: false,
            vector: vec32(1.0),
        }],
    )
    .await
    .unwrap();

    // Recall with NaN / zero-norm fails closed
    assert!(
        super::recall_canon_vectors(&pp, &[0.0_f32; 32], None, None, 5)
            .await
            .is_err()
    );
    let mut nan_q = vec32(1.0);
    nan_q[1] = f32::NAN;
    assert!(super::recall_canon_vectors(&pp, &nan_q, None, None, 5)
        .await
        .is_err());

    // DEF-W2-051: Recall with mismatched dim returns Err (NOT Ok(vec![]))
    let mut dim16_q = vec![0.0_f32; 16];
    dim16_q[0] = 1.0;
    let err = super::recall_canon_vectors(&pp, &dim16_q, None, None, 5)
        .await
        .expect_err("dim mismatch on recall must return Err to trigger degraded flag");
    assert!(err.contains("does not match"), "got: {err}");

    let _ = std::fs::remove_dir_all(&dir);
}

fn schema_with_fts_last(base: SchemaRef) -> SchemaRef {
    let mut fields: Vec<Field> = base
        .fields()
        .iter()
        .filter(|f| f.name() != "fts_text")
        .map(|f| f.as_ref().clone())
        .collect();
    fields.push(Field::new("fts_text", DataType::Utf8, true));
    Arc::new(Schema::new(fields))
}

fn batches_with_null_fts_last(
    batch: RecordBatch,
    corrupt_extra_id: Option<&str>,
) -> (SchemaRef, Vec<RecordBatch>) {
    let target_schema = schema_with_fts_last(batch.schema());
    let src_schema = batch.schema();
    let num_rows = batch.num_rows();
    let cols: Vec<ArrayRef> = target_schema
        .fields()
        .iter()
        .map(|f| {
            if f.name() == "fts_text" {
                let nulls: Vec<Option<&str>> = vec![None; num_rows];
                Arc::new(StringArray::from(nulls)) as ArrayRef
            } else {
                let idx = src_schema.index_of(f.name()).unwrap();
                batch.column(idx).clone()
            }
        })
        .collect();
    let base_batch = RecordBatch::try_new(target_schema.clone(), cols).unwrap();
    let Some(bad_id) = corrupt_extra_id else {
        return (target_schema, vec![base_batch]);
    };
    let bad_cols: Vec<ArrayRef> = target_schema
        .fields()
        .iter()
        .map(|f| match f.name().as_str() {
            "id" => Arc::new(StringArray::from(vec![Some(bad_id)])) as ArrayRef,
            "data" => Arc::new(StringArray::from(vec![Some("{corrupt json")])) as ArrayRef,
            "fts_text" => Arc::new(StringArray::from(vec![Option::<&str>::None])) as ArrayRef,
            "first_seen_chapter" | "chapter_number" => {
                Arc::new(Int32Array::from(vec![Some(1)])) as ArrayRef
            }
            _ => match f.data_type() {
                DataType::Utf8 => Arc::new(StringArray::from(vec![Some("bad")])) as ArrayRef,
                DataType::Int32 => Arc::new(Int32Array::from(vec![None::<i32>])) as ArrayRef,
                DataType::Int64 => {
                    Arc::new(arrow_array::Int64Array::from(vec![None::<i64>])) as ArrayRef
                }
                DataType::Float32 => Arc::new(Float32Array::from(vec![None::<f32>])) as ArrayRef,
                DataType::Boolean => Arc::new(BooleanArray::from(vec![Some(false)])) as ArrayRef,
                other => panic!("unexpected dtype {other:?}"),
            },
        })
        .collect();
    let bad_batch = RecordBatch::try_new(target_schema.clone(), bad_cols).unwrap();
    (target_schema, vec![base_batch, bad_batch])
}

#[tokio::test]
async fn backfill_migrated_null_fts_text_and_prebuild_tantivy() {
    let dir = tmp_vec_project();
    let pp = dir.to_string_lossy().to_string();

    let store = CanonStore::open(&pp).await.unwrap();
    assert_eq!(store.manifest().version, CURRENT_SCHEMA_VERSION);
    drop(store);

    let db = get_or_connect_db(&pp).await.unwrap();
    for t in [
        CANON_TABLE_ENTITIES,
        CANON_TABLE_EDGES,
        CANON_TABLE_EPISODES,
    ] {
        db.drop_table(t, &[]).await.unwrap();
    }
    invalidate_db_conn(&pp).await;
    let db = get_or_connect_db(&pp).await.unwrap();

    let mut ent = CanonEntity::new("ent-mig", "character", "沈青霜", 2);
    ent.wish = vec!["寻回太古剑匣".into()];
    let ent_expected = entity_fts_text(&ent);
    let (_, ent_batches) =
        batches_with_null_fts_last(entities_batch_many(&[ent]).unwrap(), Some("ent-corrupt"));
    db.create_table(CANON_TABLE_ENTITIES, ent_batches)
        .execute()
        .await
        .unwrap();

    let mut edge = CanonEdge::new(
        "edge-mig",
        "ent-mig",
        "青霜古宗",
        "guards",
        EdgeKind::WorldFact,
    );
    edge.valid_at = Some(2);
    edge.reference_time = Some(2);
    edge.known_by = vec!["secret_pov_watcher".into()];
    edge.digest = "secret_edge_digest_no_leak".into();
    edge.beat_label = Some("伏笔".into());
    let edge_expected = edge_fts_text(&edge);
    let (_, edge_batches) = batches_with_null_fts_last(edges_batch(&edge).unwrap(), None);
    db.create_table(CANON_TABLE_EDGES, edge_batches)
        .execute()
        .await
        .unwrap();

    let mut ep = CanonEpisode::new("ep-mig", 4, "ent-mig", "ep_secret_digest");
    ep.summary = "古剑宗山门封印松动".into();
    let ep_expected = episode_fts_text(&ep);
    let (_, ep_batches) = batches_with_null_fts_last(episodes_batch(&ep).unwrap(), None);
    db.create_table(CANON_TABLE_EPISODES, ep_batches)
        .execute()
        .await
        .unwrap();

    assert!(!ent_expected.is_empty() && !edge_expected.is_empty() && !ep_expected.is_empty());

    let report = maintain_canon_health(&pp).await.unwrap();
    assert_eq!(report.entities_backfilled, 1);
    assert_eq!(report.edges_backfilled, 1);
    assert_eq!(report.episodes_backfilled, 1);
    assert_eq!(
        report.skipped_rows, 1,
        "corrupt row must be isolated and skipped"
    );
    assert_eq!(report.fts_indices_built, 3);
    assert!(report.compacted);

    for (tbl_name, allowed_nulls) in [
        (CANON_TABLE_ENTITIES, 1usize),
        (CANON_TABLE_EDGES, 0usize),
        (CANON_TABLE_EPISODES, 0usize),
    ] {
        let tbl = db.open_table(tbl_name).execute().await.unwrap();
        let null_count = tbl
            .count_rows(Some("fts_text IS NULL".into()))
            .await
            .unwrap();
        assert_eq!(null_count, allowed_nulls, "{tbl_name} null count mismatch");
        let indices = tbl.list_indices().await.unwrap();
        assert!(
            indices
                .iter()
                .any(|idx| idx.index_type == IndexType::FTS && idx.columns == vec!["fts_text"]),
            "{tbl_name} missing FTS index on fts_text: {indices:?}"
        );
    }

    let search = CanonSearch::open(&pp).await.unwrap();
    let ent_hits = search
        .fts_query(CanonFtsTable::Entities, "太古剑匣", 5)
        .await
        .unwrap();
    assert!(ent_hits.iter().any(|h| h.id == "ent-mig"));
    let leak_hits = search
        .fts_query(CanonFtsTable::Edges, "secret_pov_watcher", 5)
        .await
        .unwrap();
    assert!(
        leak_hits.is_empty(),
        "F-13 known_by must never enter fts_text"
    );
    let leak_digest = search
        .fts_query(CanonFtsTable::Edges, "secret_edge_digest_no_leak", 5)
        .await
        .unwrap();
    assert!(
        leak_digest.is_empty(),
        "F-13 digest must never enter fts_text"
    );
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn canon_vector_recall_fuses_with_canon_search_impl() {
    let dir = tmp_vec_project();
    let pp = dir.to_string_lossy().to_string();
    let state = CanonCommandState::default();

    let store = CanonStore::open(&pp).await.unwrap();
    let mut ent = CanonEntity::new("ent-vec-only", "character", "顾清河", 3);
    ent.wish = vec!["隐居南山药谷".into()];
    store.upsert_entity(ent).await.unwrap();

    let mut v = vec![0.0_f32; 32];
    v[5] = 4.0;
    let inserted = upsert_canon_vectors(
        &pp,
        &[CanonVectorRow {
            entity_id: "ent-vec-only".into(),
            entity_type: "character".into(),
            canonical_name: "顾清河".into(),
            first_seen_chapter: 3,
            valid_at: Some(3),
            invalid_at: None,
            archived: false,
            vector: v.clone(),
        }],
    )
    .await
    .unwrap();
    assert_eq!(inserted, 1);

    let fts_only = canon_search_impl(
        &state,
        pp.clone(),
        "完全无关词组".into(),
        None,
        None,
        Some(10),
        Some(5),
        None,
    )
    .await
    .unwrap();
    assert!(fts_only.hits.is_empty());

    let hybrid = canon_search_impl(
        &state,
        pp,
        "完全无关词组".into(),
        None,
        None,
        Some(10),
        Some(5),
        Some(v),
    )
    .await
    .unwrap();
    assert!(!hybrid.cache_hit);
    assert_eq!(hybrid.hits.len(), 1);
    assert_eq!(hybrid.hits[0].id, "ent-vec-only");
    assert_eq!(hybrid.hits[0].kind, "entity");
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn backfill_unit_helpers_cover_error_and_edge_branches() {
    // err_table / err_entity 覆盖 Ok 与 Err 路径
    assert_eq!(err_table::<i32, &str>(Ok(1), "Open", "t", ""), Ok(1));
    assert_eq!(
        err_table::<i32, &str>(Err("boom"), "Open", "canon_entities", " error"),
        Err("Open canon_entities error: boom".to_string())
    );
    assert_eq!(err_entity::<i32, &str>(Ok(2), "e1", " is invalid"), Ok(2));
    assert_eq!(
        err_entity::<i32, &str>(Err("bad"), "e1", " is invalid"),
        Err("Canon vector 'e1' is invalid: bad".to_string())
    );

    // align_batch_to_schema 缺失目标列报错
    let src_schema = Arc::new(Schema::new(vec![Field::new("id", DataType::Utf8, false)]));
    let batch = RecordBatch::try_new(
        src_schema,
        vec![Arc::new(StringArray::from(vec!["a"])) as ArrayRef],
    )
    .unwrap();
    let missing_target = Schema::new(vec![Field::new("nope", DataType::Utf8, false)]);
    let err = align_batch_to_schema(batch.clone(), &missing_target).unwrap_err();
    assert!(err.contains("missing from generated batch"), "got: {err}");

    // read_id_and_data_rows 覆盖缺失 id/data、null、空 id、重复 id
    assert!(read_id_and_data_rows(&[batch])
        .unwrap_err()
        .contains("'data'"));
    let only_data_schema = Arc::new(Schema::new(vec![Field::new("data", DataType::Utf8, false)]));
    let only_data = RecordBatch::try_new(
        only_data_schema,
        vec![Arc::new(StringArray::from(vec!["{}"])) as ArrayRef],
    )
    .unwrap();
    assert!(read_id_and_data_rows(&[only_data])
        .unwrap_err()
        .contains("'id'"));

    let mixed_schema = Arc::new(Schema::new(vec![
        Field::new("id", DataType::Utf8, true),
        Field::new("data", DataType::Utf8, true),
    ]));
    let mixed = RecordBatch::try_new(
        mixed_schema,
        vec![
            Arc::new(StringArray::from(vec![
                None,
                Some("x"),
                Some(""),
                Some("ok"),
                Some("ok"),
            ])) as ArrayRef,
            Arc::new(StringArray::from(vec![
                Some("{}"),
                None,
                Some("{}"),
                Some("{\"a\":1}"),
                Some("{\"a\":2}"),
            ])) as ArrayRef,
        ],
    )
    .unwrap();
    let rows = read_id_and_data_rows(&[mixed]).unwrap();
    assert_eq!(rows, vec![("ok".to_string(), "{\"a\":1}".to_string())]);

    // ParsedCanonRow::parse 空白字符串分支
    assert!(ParsedCanonRow::parse(CanonTableKind::Entities, "   ").is_err());

    // canon_distance_to_score 负值钳位到 0.0
    assert!((canon_distance_to_score(-0.5).unwrap() - 1.0).abs() < 1e-9);

    // canon_vectors_batch 维度不匹配报错
    let mismatch = canon_vectors_batch(
        &[CanonVectorRow {
            entity_id: "e-dim".into(),
            entity_type: "character".into(),
            canonical_name: "甲".into(),
            first_seen_chapter: 1,
            valid_at: None,
            invalid_at: None,
            archived: false,
            vector: vec![1.0, 2.0],
        }],
        4,
    )
    .unwrap_err();
    assert!(mismatch.contains("does not match batch dim"));

    // partition_canon_vector_updates: 已有 Upsert 时后续 None / 无效向量不覆盖原 Upsert
    let mut e1 = CanonEntity::new("keep-up", "character", "甲", 1);
    e1.embedding = Some(vec32(2.0));
    let e2 = CanonEntity::new("keep-up", "character", "甲", 2);
    let mut e3 = CanonEntity::new("keep-up", "character", "甲", 3);
    e3.embedding = Some(vec![0.0_f32; 32]);
    let mut batch = vec![e1, e2, e3];
    let (upserts, deletes) = partition_canon_vector_updates(&mut batch);
    assert!(deletes.is_empty());
    assert_eq!(upserts.len(), 1);
    assert_eq!(upserts[0].entity_id, "keep-up");
}

#[tokio::test]
async fn backfill_and_vector_helpers_cover_empty_missing_and_filter_branches() {
    let dir = tmp_vec_project();
    let pp = dir.to_string_lossy().to_string();

    // 空库（无表）回填、建索引、post_migrate 均返回 0
    let rep_empty = backfill_null_fts_text(&pp).await.unwrap();
    assert_eq!(rep_empty.entities_backfilled, 0);
    assert_eq!(ensure_all_canon_fts_indices(&pp).await.unwrap(), 0);
    let rep_post = backfill_and_index_post_migrate(&pp).await.unwrap();
    assert_eq!(rep_post.fts_indices_built, 0);

    // 缺失 fts_text 与 archived 列的旧表跳过
    let db = get_or_connect_db(&pp).await.unwrap();
    let legacy_schema = Arc::new(Schema::new(vec![
        Field::new("id", DataType::Utf8, false),
        Field::new("data", DataType::Utf8, false),
    ]));
    let legacy_batch = RecordBatch::try_new(
        legacy_schema,
        vec![
            Arc::new(StringArray::from(vec!["l1"])) as ArrayRef,
            Arc::new(StringArray::from(vec!["{}"])) as ArrayRef,
        ],
    )
    .unwrap();
    db.create_table(CANON_TABLE_ENTITIES, vec![legacy_batch])
        .execute()
        .await
        .unwrap();
    let tables = db.table_names().execute().await.unwrap();
    assert_eq!(
        backfill_table_kind(&db, &tables, CanonTableKind::Entities)
            .await
            .unwrap(),
        (0, 0)
    );
    assert_eq!(ensure_all_canon_fts_indices(&pp).await.unwrap(), 0);
    assert!(collect_archived_entity_ids(&db, &tables)
        .await
        .unwrap()
        .is_empty());
    assert!(collect_archived_entity_ids(&db, &[])
        .await
        .unwrap()
        .is_empty());

    // upsert_canon_vectors 空行与零维行
    assert_eq!(upsert_canon_vectors(&pp, &[]).await.unwrap(), 0);
    let empty_vec_err = upsert_canon_vectors(
        &pp,
        &[CanonVectorRow {
            entity_id: "e0".into(),
            entity_type: "character".into(),
            canonical_name: "空".into(),
            first_seen_chapter: 1,
            valid_at: None,
            invalid_at: None,
            archived: false,
            vector: vec![],
        }],
    )
    .await
    .unwrap_err();
    assert!(empty_vec_err.contains("empty vector"));

    // recall_canon_vectors 早退与缺表
    assert!(recall_canon_vectors(&pp, &[], None, None, 5)
        .await
        .unwrap()
        .is_empty());
    assert!(recall_canon_vectors(&pp, &vec32(1.0), None, None, 0)
        .await
        .unwrap()
        .is_empty());
    assert!(
        recall_canon_vectors(&pp, &vec32(1.0), Some("episode"), None, 5)
            .await
            .unwrap()
            .is_empty()
    );
    assert!(
        recall_canon_vectors(&pp, &vec32(1.0), Some("edge"), None, 5)
            .await
            .unwrap()
            .is_empty()
    );
    assert!(recall_canon_vectors(&pp, &vec32(1.0), None, None, 5)
        .await
        .unwrap()
        .is_empty());

    // 仅含坏行的 NULL fts_text 表 -> Ok((0, skipped))
    db.drop_table(CANON_TABLE_ENTITIES, &[]).await.unwrap();
    let ent_only_bad = CanonEntity::new("seed", "character", "种子", 1);
    let (_, mut bad_pair) = batches_with_null_fts_last(
        entities_batch_many(&[ent_only_bad]).unwrap(),
        Some("only-bad"),
    );
    let only_bad_batch = bad_pair.pop().unwrap();
    db.create_table(CANON_TABLE_ENTITIES, vec![only_bad_batch])
        .execute()
        .await
        .unwrap();
    let tables = db.table_names().execute().await.unwrap();
    assert_eq!(
        backfill_table_kind(&db, &tables, CanonTableKind::Entities)
            .await
            .unwrap(),
        (0, 1)
    );

    // canon_vectors 缺少 FixedSizeList 列时 recall fail-closed 报错
    let bad_vec_schema = Arc::new(Schema::new(vec![
        Field::new("entity_id", DataType::Utf8, false),
        Field::new("entity_type", DataType::Utf8, false),
    ]));
    let bad_vec_batch = RecordBatch::try_new(
        bad_vec_schema,
        vec![
            Arc::new(StringArray::from(vec!["v1"])) as ArrayRef,
            Arc::new(StringArray::from(vec!["character"])) as ArrayRef,
        ],
    )
    .unwrap();
    db.create_table(CANON_TABLE_VECTORS, vec![bad_vec_batch])
        .execute()
        .await
        .unwrap();
    assert!(recall_canon_vectors(&pp, &vec32(1.0), None, None, 5)
        .await
        .unwrap_err()
        .contains("missing a valid FixedSizeList"));

    // 重建合法 canon_vectors 测试空表 delete/purge 与 chapter_max/entity_type/limit 过滤
    db.drop_table(CANON_TABLE_VECTORS, &[]).await.unwrap();
    invalidate_db_conn(&pp).await;
    upsert_canon_vectors(
        &pp,
        &[
            CanonVectorRow {
                entity_id: "c1".into(),
                entity_type: "character".into(),
                canonical_name: "甲".into(),
                first_seen_chapter: 1,
                valid_at: None,
                invalid_at: None,
                archived: false,
                vector: vec32(1.0),
            },
            CanonVectorRow {
                entity_id: "i1".into(),
                entity_type: "item".into(),
                canonical_name: "剑".into(),
                first_seen_chapter: 2,
                valid_at: Some(2),
                invalid_at: None,
                archived: false,
                vector: vec32(1.0),
            },
            CanonVectorRow {
                entity_id: "c2".into(),
                entity_type: "character".into(),
                canonical_name: "乙".into(),
                first_seen_chapter: 5,
                valid_at: None,
                invalid_at: None,
                archived: false,
                vector: vec32(1.0),
            },
        ],
    )
    .await
    .unwrap();

    let filtered = recall_canon_vectors(&pp, &vec32(1.0), Some("character"), Some(3), 1)
        .await
        .unwrap();
    assert_eq!(filtered.len(), 1);
    assert_eq!(filtered[0].id, "entity::c1");
    assert_eq!(filtered[0].reference_chapter, Some(1));

    // 清空表后 delete / purge 在 before == 0 时返回 Ok(0)
    delete_canon_vectors(&pp, &["c1".into(), "i1".into(), "c2".into()])
        .await
        .unwrap();
    assert_eq!(delete_canon_vectors(&pp, &["c1".into()]).await.unwrap(), 0);
    assert_eq!(purge_archived_canon_vectors(&pp).await.unwrap(), 0);

    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn w3b_backfill_pure_and_archived_id_edge_cases() {
    // 1. build_chunk_batches skips mismatched ParsedCanonRow variants.
    let ent = CanonEntity::new("e1", "character", "甲", 1);
    let edge = CanonEdge::new("g1", "e1", "e2", "REL", EdgeKind::WorldFact);
    let ep = CanonEpisode::new("p1", 1, "e1", "d1");
    let ent_schema = crate::canon::store_state::entities_schema();
    let edge_schema = crate::canon::store_state::edges_schema();
    let ep_schema = crate::canon::store_state::episodes_schema();
    let mixed = vec![
        ParsedCanonRow::Entity(ent.clone()),
        ParsedCanonRow::Edge(edge.clone()),
        ParsedCanonRow::Episode(ep.clone()),
    ];
    let b_ent = super::build_chunk_batches(CanonTableKind::Entities, &mixed, &ent_schema).unwrap();
    assert_eq!(b_ent[0].num_rows(), 1);
    let b_edge = super::build_chunk_batches(CanonTableKind::Edges, &mixed, &edge_schema).unwrap();
    assert_eq!(b_edge.len(), 1);
    let b_ep = super::build_chunk_batches(CanonTableKind::Episodes, &mixed, &ep_schema).unwrap();
    assert_eq!(b_ep.len(), 1);

    // 2. partition_canon_vector_updates handles Some(invalid_vec) with no prior Upsert -> NoOp.
    let mut bad_ent = ent.clone();
    bad_ent.embedding = Some(vec![0.0, 0.0]);
    let (upserts, deletes) = partition_canon_vector_updates(std::slice::from_mut(&mut bad_ent));
    assert!(upserts.is_empty());
    assert!(deletes.is_empty());

    // 3. collect_archived_entity_ids skips NULL id and non-StringArray id column.
    let dir = std::env::temp_dir().join(format!(
        "nb-w3b-backfill-arch-{}-{}",
        std::process::id(),
        uuid::Uuid::new_v4().simple()
    ));
    std::fs::create_dir_all(&dir).unwrap();
    let pp = dir.to_string_lossy().into_owned();
    let db = get_or_connect_db(&pp).await.unwrap();

    let non_str_schema = Arc::new(Schema::new(vec![
        Field::new("id", DataType::Int32, false),
        Field::new("archived", DataType::Boolean, false),
    ]));
    let non_str_batch = RecordBatch::try_new(
        non_str_schema,
        vec![
            Arc::new(Int32Array::from(vec![1])) as ArrayRef,
            Arc::new(BooleanArray::from(vec![true])) as ArrayRef,
        ],
    )
    .unwrap();
    db.create_table(CANON_TABLE_ENTITIES, vec![non_str_batch])
        .execute()
        .await
        .unwrap();
    let tables = db.table_names().execute().await.unwrap();
    assert!(collect_archived_entity_ids(&db, &tables)
        .await
        .unwrap()
        .is_empty());

    db.drop_table(CANON_TABLE_ENTITIES, &[]).await.unwrap();
    let null_id_schema = Arc::new(Schema::new(vec![
        Field::new("id", DataType::Utf8, true),
        Field::new("archived", DataType::Boolean, false),
    ]));
    let null_id_batch = RecordBatch::try_new(
        null_id_schema,
        vec![
            Arc::new(StringArray::from(vec![
                None::<&str>,
                Some("  "),
                Some("a1"),
            ])) as ArrayRef,
            Arc::new(BooleanArray::from(vec![true, true, true])) as ArrayRef,
        ],
    )
    .unwrap();
    db.create_table(CANON_TABLE_ENTITIES, vec![null_id_batch])
        .execute()
        .await
        .unwrap();
    let tables = db.table_names().execute().await.unwrap();
    assert_eq!(
        collect_archived_entity_ids(&db, &tables).await.unwrap(),
        vec!["a1".to_string()]
    );

    // 4. purge_archived_canon_vectors succeeds when canon_vectors lacks `archived` column.
    let no_arch_schema = Arc::new(Schema::new(vec![Field::new(
        "entity_id",
        DataType::Utf8,
        false,
    )]));
    let no_arch_batch = RecordBatch::try_new(
        no_arch_schema,
        vec![Arc::new(StringArray::from(vec!["a1", "keep"])) as ArrayRef],
    )
    .unwrap();
    db.create_table(CANON_TABLE_VECTORS, vec![no_arch_batch])
        .execute()
        .await
        .unwrap();
    assert_eq!(purge_archived_canon_vectors(&pp).await.unwrap(), 1);
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn w3b_backfill_recall_missing_cols_and_blocked_db() {
    let dir = std::env::temp_dir().join(format!(
        "nb-w3b-backfill-cols-{}-{}",
        std::process::id(),
        uuid::Uuid::new_v4().simple()
    ));
    std::fs::create_dir_all(&dir).unwrap();
    let pp = dir.to_string_lossy().into_owned();
    let db = get_or_connect_db(&pp).await.unwrap();

    // 5. recall_canon_vectors reports missing entity_id / entity_type / first_seen_chapter.
    let vec_field = Arc::new(Field::new("item", DataType::Float32, true));
    let mut fields = vec![Field::new(
        "vector",
        DataType::FixedSizeList(vec_field, 4),
        false,
    )];
    for (name, expected) in [
        ("entity_id", "Missing canon_vectors.entity_id"),
        ("entity_type", "Missing canon_vectors.entity_type"),
        (
            "first_seen_chapter",
            "Missing canon_vectors.first_seen_chapter",
        ),
    ] {
        let mut cols: Vec<ArrayRef> = vec![Arc::new(
            arrow_array::FixedSizeListArray::from_iter_primitive::<
                arrow_array::types::Float32Type,
                _,
                _,
            >(
                vec![Some(vec![Some(1.0f32), Some(0.0), Some(0.0), Some(0.0)])],
                4,
            ),
        )];
        for f in &fields[1..] {
            if f.name() == "first_seen_chapter" {
                cols.push(Arc::new(Int32Array::from(vec![1])));
            } else {
                cols.push(Arc::new(StringArray::from(vec!["x"])));
            }
        }
        let mut schema_fields = fields.clone();
        schema_fields.push(Field::new("archived", DataType::Boolean, true));
        cols.push(Arc::new(BooleanArray::from(vec![Some(false)])));
        let batch = RecordBatch::try_new(Arc::new(Schema::new(schema_fields)), cols).unwrap();
        let _ = db.drop_table(CANON_TABLE_VECTORS, &[]).await;
        invalidate_db_conn(&pp).await;
        db.create_table(CANON_TABLE_VECTORS, vec![batch])
            .execute()
            .await
            .unwrap();
        let err = recall_canon_vectors(&pp, &[1.0f32, 0.0, 0.0, 0.0], None, None, 2)
            .await
            .expect_err("missing column");
        assert!(err.contains(expected), "expected {expected}, got {err}");
        let dt = if name == "first_seen_chapter" {
            DataType::Int32
        } else {
            DataType::Utf8
        };
        fields.push(Field::new(name, dt, false));
    }

    // 6. Blocked .niko-buddy triggers get_or_connect_db errors.
    let blocked = std::env::temp_dir().join(format!(
        "nb-w3b-backfill-blk-{}-{}",
        std::process::id(),
        uuid::Uuid::new_v4().simple()
    ));
    std::fs::create_dir_all(&blocked).unwrap();
    std::fs::write(blocked.join(".niko-buddy"), b"file").unwrap();
    let bpp = blocked.to_string_lossy().into_owned();
    assert!(ensure_all_canon_fts_indices(&bpp).await.is_err());
    assert!(purge_archived_canon_vectors(&bpp).await.is_err());
    assert!(recall_canon_vectors(&bpp, &vec32(1.0), None, None, 2)
        .await
        .is_err());
    assert!(delete_canon_vectors(&bpp, &["e1".into()]).await.is_err());

    let _ = std::fs::remove_dir_all(&dir);
    let _ = std::fs::remove_dir_all(&blocked);
}

#[tokio::test]
async fn w3c_backfill_align_errors_blocked_db_and_nan_recall() {
    // 1) build_chunk_batches propagates align_batch_to_schema errors for all 3 table kinds.
    let ent = CanonEntity::new("e-align", "character", "甲", 1);
    let edge = CanonEdge::new("g-align", "e1", "e2", "REL", EdgeKind::WorldFact);
    let ep = CanonEpisode::new("p-align", 1, "e1", "d1");
    let bad_schema = Schema::new(vec![Field::new("no_such_col", DataType::Utf8, false)]);
    let mixed = vec![
        ParsedCanonRow::Entity(ent.clone()),
        ParsedCanonRow::Edge(edge),
        ParsedCanonRow::Episode(ep),
    ];
    assert!(build_chunk_batches(CanonTableKind::Entities, &mixed, &bad_schema).is_err());
    assert!(build_chunk_batches(CanonTableKind::Edges, &mixed, &bad_schema).is_err());
    assert!(build_chunk_batches(CanonTableKind::Episodes, &mixed, &bad_schema).is_err());

    // 2) Blocked .niko-buddy propagates get_or_connect_db errors on all backfill entry points.
    let blocked = std::env::temp_dir().join(format!(
        "nb-w3c-backfill-blk-{}-{}",
        std::process::id(),
        uuid::Uuid::new_v4().simple()
    ));
    std::fs::create_dir_all(&blocked).unwrap();
    std::fs::write(blocked.join(".niko-buddy"), b"file").unwrap();
    let bpp = blocked.to_string_lossy().into_owned();
    assert!(backfill_null_fts_text(&bpp).await.is_err());
    assert!(backfill_and_index_post_migrate(&bpp).await.is_err());
    assert!(maintain_canon_health(&bpp).await.is_err());
    assert!(upsert_canon_vectors(
        &bpp,
        &[CanonVectorRow {
            entity_id: "e1".into(),
            entity_type: "character".into(),
            canonical_name: "甲".into(),
            first_seen_chapter: 1,
            valid_at: Some(1),
            invalid_at: None,
            archived: false,
            vector: vec32(1.0),
        }],
    )
    .await
    .is_err());

    // 3) maintain_canon_health happy path on a valid project with one entity.
    let ok_dir = tmp_vec_project();
    let ok_pp = ok_dir.to_string_lossy().into_owned();
    let store = CanonStore::open(&ok_pp).await.unwrap();
    store.upsert_entity(ent).await.unwrap();
    let report = maintain_canon_health(&ok_pp).await.unwrap();
    assert!(report.compacted);
    assert!(report.fts_indices_built >= 1);

    // 4) backfill_table_kind fails cleanly when fts_text exists but data column is missing.
    let bad_dir = tmp_vec_project();
    let bad_pp = bad_dir.to_string_lossy().into_owned();
    let bad_db = get_or_connect_db(&bad_pp).await.unwrap();
    let no_data_schema = Arc::new(Schema::new(vec![
        Field::new("id", DataType::Utf8, false),
        Field::new("fts_text", DataType::Utf8, true),
    ]));
    let no_data_batch = RecordBatch::try_new(
        no_data_schema,
        vec![
            Arc::new(StringArray::from(vec!["e1"])) as ArrayRef,
            Arc::new(StringArray::from(vec![None::<&str>])) as ArrayRef,
        ],
    )
    .unwrap();
    bad_db
        .create_table(CANON_TABLE_ENTITIES, vec![no_data_batch])
        .execute()
        .await
        .unwrap();
    let tables = bad_db.table_names().execute().await.unwrap();
    let err = backfill_table_kind(&bad_db, &tables, CanonTableKind::Entities)
        .await
        .expect_err("missing data column must fail");
    assert!(err.contains("data"), "{err}");

    // 5) recall_canon_vectors skips rows with non-finite _distance (NaN Float16 vector).
    let nan_dir = tmp_vec_project();
    let nan_pp = nan_dir.to_string_lossy().into_owned();
    let nan_db = get_or_connect_db(&nan_pp).await.unwrap();
    let nan_vals = Float16Array::from(vec![
        f16::NAN,
        f16::from_f32(0.0),
        f16::from_f32(1.0),
        f16::from_f32(0.0),
    ]);
    let vec_col: ArrayRef = Arc::new(FixedSizeListArray::new(
        Arc::new(Field::new("item", DataType::Float16, true)),
        2,
        Arc::new(nan_vals),
        None,
    ));
    let nan_batch = RecordBatch::try_new(
        canon_vectors_schema(2),
        vec![
            Arc::new(StringArray::from(vec!["nan-id", "ok-id"])),
            Arc::new(StringArray::from(vec!["character", "character"])),
            Arc::new(StringArray::from(vec!["NaN", "Ok"])),
            Arc::new(Int32Array::from(vec![1, 1])),
            Arc::new(Int32Array::from(vec![Some(1), Some(1)])),
            Arc::new(Int32Array::from(vec![None, None])),
            Arc::new(BooleanArray::from(vec![Some(false), Some(false)])),
            vec_col,
        ],
    )
    .unwrap();
    nan_db
        .create_table(CANON_TABLE_VECTORS, vec![nan_batch])
        .execute()
        .await
        .unwrap();
    let hits = recall_canon_vectors(&nan_pp, &[1.0, 0.0], None, None, 5)
        .await
        .unwrap();
    assert!(hits.iter().all(|h| h.id != "entity::nan-id"));

    let _ = std::fs::remove_dir_all(&blocked);
    let _ = std::fs::remove_dir_all(&ok_dir);
    let _ = std::fs::remove_dir_all(&bad_dir);
    let _ = std::fs::remove_dir_all(&nan_dir);
}
