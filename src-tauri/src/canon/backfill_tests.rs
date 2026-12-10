// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

//! `canon::backfill` 向量分区（last-write-wins）与归档实体物理清向量单元测试（P0-3b）。

use super::{
    delete_canon_vectors, is_valid_canon_embedding, maintain_canon_health,
    partition_canon_vector_updates, purge_archived_canon_vectors, upsert_canon_vectors,
    CanonVectorRow, CANON_TABLE_VECTORS,
};
use crate::canon::commands::CanonCommandState;
use crate::canon::commands_core::canon_upsert_entities_impl;
use crate::canon::store::CanonStore;
use crate::canon::types::CanonEntity;
use crate::commands::vectorstore_ann::get_or_connect_db;
use arrow_array::{Array, StringArray};
use futures::TryStreamExt;
use lancedb::query::ExecutableQuery;
use std::path::PathBuf;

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
        super::recall_canon_vectors(&pp, &vec![0.0_f32; 32], None, None, 5)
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
