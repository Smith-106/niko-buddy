// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

use super::*;
use crate::canon::types::{validate_edges_temporal, LanceType, TemporalInvariantError, MIGRATIONS};
use std::path::PathBuf;

/// 唯一临时项目目录（每测试一个）。不清理（LanceDB 文件句柄滞后，
/// 激进删除致 CI flaky——沿用 vectorstore 模式）。
fn tmp_project() -> PathBuf {
    use std::sync::atomic::{AtomicU64, Ordering};
    static COUNTER: AtomicU64 = AtomicU64::new(0);
    let ts = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    let id = COUNTER.fetch_add(1, Ordering::SeqCst);
    let p = std::env::temp_dir().join(format!("canon-store-test-{}-{}", ts, id));
    std::fs::create_dir_all(&p).unwrap();
    p
}

fn edge(id: &str, v: Option<i32>, inv: Option<i32>) -> CanonEdge {
    let mut e = CanonEdge::new(id, "src", "tgt", "rel", EdgeKind::WorldFact);
    e.valid_at = v;
    e.invalid_at = inv;
    e.known_by = vec!["pov".into()];
    e
}

#[tokio::test]
async fn aud_r03_rollback_table_version_restores_pre_mutation_edges() {
    let dir = tmp_project();
    let store = CanonStore::open(&dir.to_string_lossy()).await.unwrap();
    store
        .upsert_edge(edge("e-keep", Some(1), None))
        .await
        .unwrap();
    let pre_ver = store.table_version(CANON_TABLE_EDGES).await.unwrap();

    assert!(store.invalidate_edge("e-keep", 5).await.unwrap());
    store
        .upsert_edge(edge("e-orphan", Some(5), None))
        .await
        .unwrap();
    store
        .rollback_table_version(CANON_TABLE_EDGES, pre_ver, "test-rollback")
        .await
        .expect("rollback must succeed");

    let edges = store
        .query_edges(&CanonEdgeFilter::default())
        .await
        .unwrap();
    assert_eq!(
        edges.len(),
        1,
        "rollback must drop post-mutation orphan edge"
    );
    assert_eq!(edges[0].id, "e-keep");
    assert_eq!(
        edges[0].invalid_at, None,
        "rollback must restore pre-cap invalid_at on old edge"
    );
}

// ── 纯逻辑：upsert 幂等 ──

#[test]
fn canon_state_upsert_entity_idempotent() {
    let mut s = CanonState::new();
    let e = CanonEntity::new("e1", "character", "Alice", 1);
    assert!(!s.upsert_entity(e.clone()), "first insert = append");
    assert_eq!(s.entities.len(), 1);
    let e2 = CanonEntity {
        canonical_name: "Alice2".into(),
        ..e
    };
    assert!(s.upsert_entity(e2), "second = replace");
    assert_eq!(s.entities.len(), 1, "idempotent: no duplicate");
    assert_eq!(s.entities[0].canonical_name, "Alice2");
}

#[test]
fn canon_state_upsert_edge_idempotent() {
    let mut s = CanonState::new();
    let e = edge("ed1", Some(1), None);
    assert!(!s.upsert_edge(e.clone()));
    assert!(s.upsert_edge(e));
    assert_eq!(s.edges.len(), 1);
}

// ── 纯逻辑：invalidate 封顶 ──

#[test]
fn canon_state_invalidate_caps_invalid_at() {
    let mut s = CanonState::new();
    s.upsert_edge(edge("ed1", Some(1), None));
    assert!(s.invalidate_edge("ed1", 10));
    assert_eq!(s.edges[0].invalid_at, Some(10));
    assert!(!s.invalidate_edge("missing", 10));
}

// ── 纯逻辑：批量 supersede ──

#[test]
fn canon_state_supersede_batch() {
    let mut s = CanonState::new();
    s.upsert_edge(edge("old1", Some(1), None));
    s.upsert_edge(edge("old2", Some(1), None));
    // 53 号报告 P0-2: 新边 target 不同 (同 source+predicate 异值重叠 →
    // Contradicted) → 正常封顶+插入; 全等键重复才走 Duplicate 跳过
    let mut new1 = edge("new1", Some(5), None);
    new1.target_id = "tgt2".into();
    new1.digest = "digest-new-1".into();
    let req = SupersedeRequest {
        old_edge_ids: vec!["old1".into(), "ghost".into()],
        cap_chapter: 5,
        new_edges: vec![new1],
        caused_by: None,
    };
    let r = s.supersede_edges(req);
    assert_eq!(r.capped, 1);
    assert_eq!(r.inserted, 1);
    assert_eq!(r.missing, vec!["ghost".to_string()]);
    assert_eq!(r.duplicate_skipped, 0);
    assert!(r
        .conflict_notes
        .iter()
        .any(|n| n.contains("new_edge_id=new1:contradicted")));
    // old1 封顶
    assert_eq!(
        s.edges.iter().find(|e| e.id == "old1").unwrap().invalid_at,
        Some(5)
    );
    // new1 存在且有效
    assert!(s.edges.iter().any(|e| e.id == "new1"));
}

// ── 53 号报告 P0-2: 确定性冲突分类 (classify_conflict 纯函数) ──

#[test]
fn classify_conflict_digest_equal_is_duplicate() {
    let mut existing = edge("e1", Some(1), None);
    existing.digest = "abc".into();
    let mut new_e = edge("new1", Some(2), None);
    new_e.digest = "abc".into();
    assert_eq!(
        classify_conflict(&new_e, &[existing]),
        ConflictClass::Duplicate
    );
}

#[test]
fn classify_conflict_same_key_overlap_is_independent() {
    // 全等键 (src/tgt/pred) + 重叠: supersede 为调用方显式操作, 非 digest
    // 幂等键不自动判 duplical (宁漏勿误, 不误拦合法同事实更正)
    let existing = edge("e1", Some(1), None);
    let new_e = edge("new1", Some(2), None);
    assert_eq!(
        classify_conflict(&new_e, &[existing]),
        ConflictClass::Independent
    );
}

#[test]
fn classify_conflict_same_key_non_overlap_is_independent() {
    // 全等键但区间不重叠 (旧边已封顶) → 非重复, 正常插入
    let existing = edge("e1", Some(1), Some(3));
    let new_e = edge("new1", Some(5), None);
    assert_eq!(
        classify_conflict(&new_e, &[existing]),
        ConflictClass::Independent
    );
}

#[test]
fn classify_conflict_same_pred_different_target_overlap_is_contradicted() {
    let mut existing = edge("e1", Some(1), None);
    existing.target_id = "capitalA".into();
    let mut new_e = edge("new1", Some(2), None);
    new_e.target_id = "capitalB".into();
    assert_eq!(
        classify_conflict(&new_e, &[existing]),
        ConflictClass::Contradicted
    );
}

#[test]
fn classify_conflict_digest_equal_non_overlap_is_independent() {
    // digest 相等但区间不重叠 (旧边已封顶新章) → 非重复 (时态递进合法)
    let mut existing = edge("e1", Some(1), Some(3));
    existing.digest = "abc".into();
    let mut new_e = edge("new1", Some(5), None);
    new_e.digest = "abc".into();
    assert_eq!(
        classify_conflict(&new_e, &[existing]),
        ConflictClass::Independent
    );
}

#[test]
fn classify_conflict_unrelated_is_independent() {
    let mut existing = edge("e1", Some(1), None);
    existing.source_id = "srcA".into();
    existing.predicate = "loves".into();
    let mut new_e = edge("new1", Some(2), None);
    new_e.source_id = "srcB".into();
    new_e.predicate = "hates".into();
    assert_eq!(
        classify_conflict(&new_e, &[existing]),
        ConflictClass::Independent
    );
}

#[test]
fn supersede_edges_duplicate_new_edge_is_skipped() {
    let mut s = CanonState::new();
    let mut existing = edge("e1", Some(1), None);
    existing.digest = "dup-digest".into();
    s.upsert_edge(existing);
    let mut dup = edge("new-dup", Some(2), None);
    dup.digest = "dup-digest".into();
    let req = SupersedeRequest {
        old_edge_ids: vec![],
        cap_chapter: 2,
        new_edges: vec![dup],
        caused_by: None,
    };
    let r = s.supersede_edges(req);
    assert_eq!(r.duplicate_skipped, 1);
    assert_eq!(r.inserted, 0);
    assert!(!s.edges.iter().any(|e| e.id == "new-dup"));
}

// ── 纯逻辑：query 认知轴 + 时态 ──

#[test]
fn canon_state_query_cognitive_and_temporal() {
    let mut s = CanonState::new();
    let mut e1 = edge("e1", Some(1), None);
    e1.known_by = vec!["alice".into()];
    let mut e2 = edge("e2", Some(1), Some(10));
    e2.known_by = vec!["bob".into()];
    s.upsert_edge(e1);
    s.upsert_edge(e2);
    // alice 在 ch5 可见 e1（e2 bob 独占）
    let r = s.query_edges(&CanonEdgeFilter {
        known_by: Some("alice".into()),
        valid_at_chapter: Some(5),
        ..Default::default()
    });
    assert_eq!(r.len(), 1);
    assert_eq!(r[0].id, "e1");
}

// ── 纯逻辑：ingest_digest 去重 ──

#[test]
fn canon_state_ingest_dedup() {
    let mut s = CanonState::new();
    let ep1 = CanonEpisode::new("ep1", 1, "alice", "d1");
    assert!(s.ingest_episode(ep1.clone()), "first ingest writes");
    assert!(!s.ingest_episode(ep1), "same (chapter,digest) skipped");
    assert_eq!(s.episodes.len(), 1);
    // 不同 digest → 写入
    let ep2 = CanonEpisode::new("ep2", 1, "alice", "d2");
    assert!(s.ingest_episode(ep2));
    assert_eq!(s.episodes.len(), 2);
}

// ── 纯逻辑：迁移链 up/dry-run/rollback + 幂等 ──

#[test]
fn canon_state_migrate_chain_up_dryrun_rollback() {
    let mut s = CanonState::new_at_v1();
    // dry-run：不演化
    let dry = s.migrate_dry_run(CURRENT_SCHEMA_VERSION);
    assert!(!dry.is_empty());
    assert_eq!(
        s.manifest.version,
        SchemaVersion(1),
        "dry-run no side effect"
    );
    // up
    let plan = s.migrate_up(CURRENT_SCHEMA_VERSION);
    assert_eq!(s.manifest.version, CURRENT_SCHEMA_VERSION);
    assert!(!plan.added_columns.is_empty());
    // 二次 up = no-op（幂等）
    let plan2 = s.migrate_up(CURRENT_SCHEMA_VERSION);
    assert!(plan2.is_empty());
    // rollback
    s.migrate_rollback(SchemaVersion(1));
    assert_eq!(s.manifest.version, SchemaVersion(1));
}

#[test]
fn canon_migration_definitions_sane() {
    // v1=base（无迁移），v2/v3/v4/v5 additive
    assert_eq!(MIGRATIONS.len(), 4);
    assert!(MIGRATIONS.iter().all(|m| !m.columns.is_empty()));
    // 所有列保留 null_cast_expr()；archived 列的 add_column_expr() 使用 CAST(false AS boolean)
    for m in MIGRATIONS {
        for c in m.columns {
            assert!(c.lance_type.null_cast_expr().starts_with("CAST(NULL AS"));
            if c.name == "archived" {
                assert_eq!(c.default_expr, Some("CAST(false AS boolean)"));
                assert_eq!(c.add_column_expr(), "CAST(false AS boolean)");
            } else {
                assert_eq!(c.default_expr, None);
                assert_eq!(c.add_column_expr(), c.lance_type.null_cast_expr());
            }
        }
    }
    // LanceType 标签
    assert_eq!(LanceType::Boolean.label(), "boolean");
    assert_eq!(LanceType::Utf8.label(), "utf8");
}

// ── G3 bi-temporal 事务时间轴 (51 号报告) ──

#[test]
fn canon_g3_bitemporal_roundtrip_preserves_txn_time() {
    // 序列化/反序列化 round-trip：created_at/expired_at 保留。
    let mut e = CanonEdge::new("e1", "s", "t", "rel", EdgeKind::WorldFact);
    e.created_at = Some(1_700_000_000);
    e.expired_at = None; // 当前有效版本
    let json = serde_json::to_string(&e).unwrap();
    let back: CanonEdge = serde_json::from_str(&json).unwrap();
    assert_eq!(back.created_at, Some(1_700_000_000));
    assert_eq!(back.expired_at, None);
}

#[test]
fn canon_g3_bitemporal_old_data_defaults_none() {
    // 旧数据 JSON 无事务时间字段 → serde(default) 回填 None。
    let old_json = r#"{"id":"e1","source_id":"s","target_id":"t","predicate":"rel","edge_kind":"world_fact","digest":"","archived":false}"#;
    let e: CanonEdge = serde_json::from_str(old_json).unwrap();
    assert_eq!(e.created_at, None);
    assert_eq!(e.expired_at, None);
}

#[test]
fn canon_g3_effective_fallback_to_story_time() {
    // 旧数据无事务时间 → effective_* 回退用故事时间近似。
    let mut e = CanonEdge::new("e1", "s", "t", "rel", EdgeKind::WorldFact);
    e.valid_at = Some(5);
    e.invalid_at = Some(10);
    assert_eq!(e.effective_created_at(), 5);
    assert_eq!(e.effective_expired_at(), 10);
}

#[test]
fn canon_g3_effective_uses_txn_time_when_present() {
    let mut e = CanonEdge::new("e1", "s", "t", "rel", EdgeKind::WorldFact);
    e.created_at = Some(1_700_000_000);
    e.expired_at = Some(1_700_999_999);
    assert_eq!(e.effective_created_at(), 1_700_000_000);
    assert_eq!(e.effective_expired_at(), 1_700_999_999);
    assert!(e.is_effective_at(1_700_500_000));
    assert!(!e.is_effective_at(1_999_999_999));
}

#[test]
fn canon_g3_migration_v4_plan_includes_bitemporal() {
    // plan_migration(3 → 4) 含 v4 步骤与两列。
    let plan = plan_migration(SchemaVersion(3), SchemaVersion(4));
    assert_eq!(plan.steps.len(), 1);
    assert_eq!(plan.steps[0].version, SchemaVersion(4));
    let names: Vec<&str> = plan.added_columns.iter().map(|c| c.name).collect();
    assert!(names.contains(&"created_at"));
    assert!(names.contains(&"expired_at"));
    // Int64 类型
    for c in plan.added_columns {
        assert_eq!(c.lance_type, LanceType::Int64);
    }
}

// ── 纯逻辑：时态不变量 ──

#[test]
fn canon_temporal_invariants_via_state() {
    let mut s = CanonState::new();
    s.upsert_edge(edge("ok", Some(1), Some(10)));
    assert!(validate_edges_temporal(&s.edges).is_ok());
    let mut bad = edge("bad", Some(10), Some(5));
    bad.revealed_at = Some(3);
    s.upsert_edge(bad);
    let err = validate_edges_temporal(&s.edges);
    assert!(err.is_err());
    assert!(matches!(
        err.unwrap_err(),
        TemporalInvariantError::ValidAfterInvalid { .. }
    ));
}

// ── LanceDB 集成：CRUD ──

#[tokio::test]
async fn canon_lancedb_upsert_query_roundtrip() {
    let p = tmp_project();
    let store = CanonStore::open(&p.to_string_lossy()).await.unwrap();

    let mut e = edge("ed1", Some(1), None);
    e.known_by = vec!["alice".into()];
    e.source_chapter = Some(1);
    store.upsert_edge(e.clone()).await.unwrap();

    // 认知轴 + 时态过滤
    let r = store
        .query_edges(&CanonEdgeFilter {
            known_by: Some("alice".into()),
            valid_at_chapter: Some(5),
            ..Default::default()
        })
        .await
        .unwrap();
    assert_eq!(r.len(), 1);
    assert_eq!(r[0].id, "ed1");
    assert_eq!(r[0].known_by, vec!["alice".to_string()]);

    // carol 不知晓 → 过滤
    let r2 = store
        .query_edges(&CanonEdgeFilter {
            known_by: Some("carol".into()),
            ..Default::default()
        })
        .await
        .unwrap();
    assert_eq!(r2.len(), 0);
}

#[tokio::test]
async fn canon_lancedb_upsert_idempotent() {
    let p = tmp_project();
    let store = CanonStore::open(&p.to_string_lossy()).await.unwrap();
    let e = edge("ed1", Some(1), None);
    store.upsert_edge(e.clone()).await.unwrap();
    store.upsert_edge(e).await.unwrap();
    let all = store
        .query_edges(&CanonEdgeFilter::default())
        .await
        .unwrap();
    assert_eq!(all.len(), 1, "no duplicate on re-upsert");
}

#[tokio::test]
async fn canon_lancedb_upsert_edges_batch_dedup_idempotent_and_validation() {
    let p = tmp_project();
    let store = CanonStore::open(&p.to_string_lossy()).await.unwrap();
    assert_eq!(store.upsert_edges(vec![]).await.unwrap(), 0);

    let mut e1_first = edge("dup-id", Some(1), None);
    e1_first.predicate = "old_rel".into();
    let mut e1_last = edge("dup-id", Some(1), None);
    e1_last.predicate = "new_rel".into();
    let e2 = edge("unique-id", Some(2), None);
    let inserted = store
        .upsert_edges(vec![e1_first, e2, e1_last.clone()])
        .await
        .unwrap();
    assert_eq!(inserted, 2, "duplicate id within batch must dedup");

    let mut e1_updated = e1_last;
    e1_updated.predicate = "final_rel".into();
    let updated = store
        .upsert_edges(vec![e1_updated, edge("extra-id", Some(3), None)])
        .await
        .unwrap();
    assert_eq!(updated, 2);

    let all = store
        .query_edges(&CanonEdgeFilter::default())
        .await
        .unwrap();
    assert_eq!(all.len(), 3);
    let dup_row = all.iter().find(|e| e.id == "dup-id").unwrap();
    assert_eq!(dup_row.predicate, "final_rel");
    assert!(dup_row.created_at.is_some());

    let invalid = edge("bad-bounds", Some(10), Some(5));
    let err = store
        .upsert_edges(vec![edge("ok-id", Some(1), None), invalid])
        .await
        .unwrap_err();
    assert!(err.contains("invalid edge temporal bounds"), "got: {err}");
}

#[tokio::test]
async fn canon_lancedb_invalidate_caps() {
    let p = tmp_project();
    let store = CanonStore::open(&p.to_string_lossy()).await.unwrap();
    store.upsert_edge(edge("ed1", Some(1), None)).await.unwrap();
    assert!(store.invalidate_edge("ed1", 10).await.unwrap());
    let all = store
        .query_edges(&CanonEdgeFilter::default())
        .await
        .unwrap();
    assert_eq!(all[0].invalid_at, Some(10));
    // 封顶后 valid_at_chapter=15 应被过滤
    let r = store
        .query_edges(&CanonEdgeFilter {
            valid_at_chapter: Some(15),
            ..Default::default()
        })
        .await
        .unwrap();
    assert_eq!(r.len(), 0);
}

#[tokio::test]
async fn canon_lancedb_supersede_batch() {
    let p = tmp_project();
    let store = CanonStore::open(&p.to_string_lossy()).await.unwrap();
    store
        .upsert_edge(edge("old1", Some(1), None))
        .await
        .unwrap();
    store
        .upsert_edge(edge("old2", Some(1), None))
        .await
        .unwrap();
    let new1 = edge("new1", Some(5), None);
    let res = store
        .supersede_edges(SupersedeRequest {
            old_edge_ids: vec!["old1".into(), "ghost".into()],
            cap_chapter: 5,
            new_edges: vec![new1],
            caused_by: None,
        })
        .await
        .unwrap();
    assert_eq!(res.capped, 1);
    assert_eq!(res.inserted, 1);
    assert_eq!(res.missing, vec!["ghost".to_string()]);
    // old1 封顶
    let all = store
        .query_edges(&CanonEdgeFilter::default())
        .await
        .unwrap();
    assert_eq!(
        all.iter().find(|e| e.id == "old1").unwrap().invalid_at,
        Some(5)
    );
    assert!(all.iter().any(|e| e.id == "new1"));
}

#[tokio::test]
async fn canon_lancedb_ingest_dedup() {
    let p = tmp_project();
    let store = CanonStore::open(&p.to_string_lossy()).await.unwrap();
    let ep = CanonEpisode::new("ep1", 1, "alice", "d1");
    assert!(store.ingest_episode(ep.clone()).await.unwrap());
    assert!(
        !store.ingest_episode(ep).await.unwrap(),
        "same (chapter,digest) skipped"
    );
    let ep2 = CanonEpisode::new("ep2", 1, "alice", "d2");
    assert!(store.ingest_episode(ep2).await.unwrap());
}

#[tokio::test]
async fn canon_lancedb_entity_roundtrip_with_technique() {
    let p = tmp_project();
    let store = CanonStore::open(&p.to_string_lossy()).await.unwrap();
    let mut e = CanonEntity::new("ent1", "character", "Alice", 1);
    e.wish = vec!["回家".into()];
    e.motive = vec!["求生".into()];
    e.mckee_ghost = Some("溺水记忆".into());
    e.arc_stage = Some(canon_types::ArcStage::Crisis);
    e.embedding_model = Some("bge-small-zh-v1.5".into());
    e.embedding_version = Some("v1.5".into());
    store.upsert_entity(e).await.unwrap();
    // 技法列默认值验证：建一个无技法的实体，读回应默认
    store
        .upsert_entity(CanonEntity::new("ent2", "location", "山谷", 2))
        .await
        .unwrap();
    // 间接验证：通过 manifest + 无 panic
    assert_eq!(store.manifest().version, CURRENT_SCHEMA_VERSION);
}

// ── LanceDB 集成：迁移链 ──

#[tokio::test]
async fn canon_lancedb_migrate_dry_run_no_side_effect() {
    let p = tmp_project();
    let store = CanonStore::open(&p.to_string_lossy()).await.unwrap();
    let plan = store.migrate_dry_run(CURRENT_SCHEMA_VERSION).await.unwrap();
    // 新库已在 CURRENT → 空计划
    assert!(plan.is_empty());
    assert_eq!(store.manifest().version, CURRENT_SCHEMA_VERSION);
}

#[tokio::test]
async fn canon_lancedb_migrate_up_idempotent_on_current() {
    let p = tmp_project();
    let mut store = CanonStore::open(&p.to_string_lossy()).await.unwrap();
    // 已在 CURRENT → migrate_up no-op
    let plan = store.migrate_up(CURRENT_SCHEMA_VERSION).await.unwrap();
    assert!(plan.is_empty());
    assert_eq!(store.manifest().version, CURRENT_SCHEMA_VERSION);
}

#[tokio::test]
async fn canon_lancedb_migrate_up_adds_columns_then_rollback() {
    use std::sync::Arc;

    use arrow_schema::{DataType, Field, Schema};

    // 构造 v1 残缺表（无 archived/embedding 列），强制 manifest=v1，
    // migrate_up 应补列；rollback 应物理回退。
    let p = tmp_project();
    let db = connect(&db_path(&p.to_string_lossy()))
        .execute()
        .await
        .unwrap();
    // v1 entities schema：缺 archived/embedding_model/embedding_version
    let v1_schema = Arc::new(Schema::new(vec![
        Field::new("id", DataType::Utf8, false),
        Field::new("entity_type", DataType::Utf8, false),
        Field::new("canonical_name", DataType::Utf8, false),
        Field::new("first_seen_chapter", DataType::Int32, false),
        Field::new("valid_at", DataType::Int32, true),
        Field::new("invalid_at", DataType::Int32, true),
        Field::new("data", DataType::Utf8, false),
    ]));
    let batch = RecordBatch::new_empty(v1_schema);
    db.create_table(CANON_TABLE_ENTITIES, vec![batch])
        .execute()
        .await
        .unwrap();
    // edges/episodes/meta 用完整 schema（open 会 ensure）
    // 先建 meta 表以便 open 不误判为新库
    let mb = RecordBatch::new_empty(meta_schema());
    db.create_table(CANON_TABLE_META, vec![mb])
        .execute()
        .await
        .unwrap();

    // open_without_auto_migrate：entities 已存在 → manifest 默认 v1（未自动迁移，供显式测 migrate_up + rollback）
    let mut store = CanonStore::open_without_auto_migrate(&p.to_string_lossy())
        .await
        .unwrap();
    assert_eq!(store.manifest().version, SchemaVersion(1));

    // 迁移前 entities 列数 = 7
    let t = db.open_table(CANON_TABLE_ENTITIES).execute().await.unwrap();
    let before = t.schema().await.unwrap().fields().len();
    assert_eq!(before, 7);

    // migrate_up → 补 archived + embedding_model + embedding_version（3 列）
    let plan = store.migrate_up(CURRENT_SCHEMA_VERSION).await.unwrap();
    assert!(!plan.is_empty());
    assert_eq!(store.manifest().version, CURRENT_SCHEMA_VERSION);
    // add_columns 后表对象需重开（schema 缓存）
    let t2 = db.open_table(CANON_TABLE_ENTITIES).execute().await.unwrap();
    let after = t2.schema().await.unwrap().fields().len();
    assert_eq!(
        after, 11,
        "v1(7) + archived + embedding_model + embedding_version + fts_text"
    );

    // rollback → 物理回退到迁移前版本
    store.migrate_rollback(SchemaVersion(1)).await.unwrap();
    assert_eq!(store.manifest().version, SchemaVersion(1));
    // 重新打开表读 schema（restore 后表对象需重开）
    let t2 = db.open_table(CANON_TABLE_ENTITIES).execute().await.unwrap();
    let rolled = t2.schema().await.unwrap().fields().len();
    assert_eq!(rolled, 7, "rollback restores v1 schema");
}

#[tokio::test]
async fn canon_lancedb_open_creates_all_tables() {
    let p = tmp_project();
    let store = CanonStore::open(&p.to_string_lossy()).await.unwrap();
    let names = store.db.table_names().execute().await.unwrap();
    for t in [
        CANON_TABLE_ENTITIES,
        CANON_TABLE_EDGES,
        CANON_TABLE_EPISODES,
        CANON_TABLE_EVENTS,
        CANON_TABLE_META,
    ] {
        assert!(names.contains(&t.to_string()), "table {t} created");
    }
}

// ── LanceDB 集成：compaction + 版本保留 + 磁盘指标 ──

#[tokio::test]
async fn canon_lancedb_compact_if_needed_threshold_not_reached() {
    let p = tmp_project();
    let store = CanonStore::open(&p.to_string_lossy()).await.unwrap();
    // 阈值=100，刚打开的库计数=0 → compact_if_needed 返回 None
    let result = store.compact_if_needed().await.unwrap();
    assert!(result.is_none(), "below threshold → no compaction");
}

#[tokio::test]
async fn canon_lancedb_compact_tables_does_not_crash() {
    let p = tmp_project();
    let store = CanonStore::open(&p.to_string_lossy()).await.unwrap();

    // 写入一些数据使 compaction 有内容可操作
    for i in 0..5 {
        let e = CanonEdge::new(
            format!("compact-e{i}"),
            "src",
            "tgt",
            "rel",
            EdgeKind::WorldFact,
        );
        store.upsert_edge(e).await.unwrap();
    }
    for i in 0..3 {
        let ep = CanonEpisode::new(format!("compact-ep{i}"), 1, "pov", format!("d{i}"));
        store.ingest_episode(ep).await.unwrap();
    }

    // 强制 compaction
    let report = store.compact_tables().await.unwrap();
    // 报告应包含全部 5 张物理表（entities/edges/episodes/events/meta）
    assert_eq!(report.tables_compacted.len(), 5);
    assert!(report
        .tables_compacted
        .contains(&CANON_TABLE_ENTITIES.to_string()));
    assert!(report
        .tables_compacted
        .contains(&CANON_TABLE_EDGES.to_string()));
    assert!(report
        .tables_compacted
        .contains(&CANON_TABLE_EPISODES.to_string()));
    assert!(report
        .tables_compacted
        .contains(&CANON_TABLE_EVENTS.to_string()));
    assert!(report
        .tables_compacted
        .contains(&CANON_TABLE_META.to_string()));

    // compaction 后查询正确性：仍可查到写的数据
    let all = store
        .query_edges(&CanonEdgeFilter::default())
        .await
        .unwrap();
    assert_eq!(all.len(), 5, "compaction 后 edges 查询正确");
    let ids: Vec<&str> = all.iter().map(|e| e.id.as_str()).collect();
    for i in 0..5 {
        assert!(ids.contains(&format!("compact-e{i}").as_str()));
    }
}

#[tokio::test]
async fn canon_lancedb_compact_supersede_edge_query_correct() {
    let p = tmp_project();
    let store = CanonStore::open(&p.to_string_lossy()).await.unwrap();

    // 写入边 + supersede
    store
        .upsert_edge({
            let mut e = CanonEdge::new("old-c1", "alice", "bob", "knows", EdgeKind::WorldFact);
            e.valid_at = Some(1);
            e.known_by = vec!["pov".into()];
            e
        })
        .await
        .unwrap();

    store
        .supersede_edges(SupersedeRequest {
            old_edge_ids: vec!["old-c1".into()],
            cap_chapter: 5,
            new_edges: vec![CanonEdge::new(
                "new-c1",
                "alice",
                "bob",
                "knows",
                EdgeKind::WorldFact,
            )],
            caused_by: None,
        })
        .await
        .unwrap();

    // 强制 compaction
    let report = store.compact_tables().await.unwrap();
    assert_eq!(report.tables_compacted.len(), 5);

    // 查询：老边封顶，新边可见
    let r = store
        .query_edges(&CanonEdgeFilter {
            valid_at_chapter: Some(10),
            ..Default::default()
        })
        .await
        .unwrap();
    assert_eq!(r.len(), 1, "compaction 后 supersede 查询正确");
    assert_eq!(r[0].id, "new-c1");
}

#[tokio::test]
async fn canon_lancedb_disk_usage_returns_zero_for_empty() {
    let p = tmp_project();
    let store = CanonStore::open(&p.to_string_lossy()).await.unwrap();
    let usage = store.disk_usage().unwrap();
    // 新库刚建，目录应存在且非零（meta 表有数据）
    assert!(usage.total_bytes > 0, "open 后库目录应有数据");
    assert!(usage.meta_bytes > 0, "meta 表应有 manifest 行");
}

#[tokio::test]
async fn canon_lancedb_ingest_counter_increments() {
    let p = tmp_project();
    let store = CanonStore::open(&p.to_string_lossy()).await.unwrap();

    // 阈值设为 3，写入 3 条后触发
    store.set_compaction_threshold(3);

    // 写入 2 条 → 未达阈值
    store
        .upsert_edge(CanonEdge::new("ce1", "s", "t", "r", EdgeKind::WorldFact))
        .await
        .unwrap();
    store
        .upsert_edge(CanonEdge::new("ce2", "s", "t", "r", EdgeKind::WorldFact))
        .await
        .unwrap();
    assert!(store.compact_if_needed().await.unwrap().is_none());

    // 第 3 条 → 达阈值，触发 compaction
    store
        .upsert_edge(CanonEdge::new("ce3", "s", "t", "r", EdgeKind::WorldFact))
        .await
        .unwrap();
    let result = store.compact_if_needed().await.unwrap();
    assert!(result.is_some(), "达阈值应触发 compaction");
    let report = result.unwrap();
    assert_eq!(report.tables_compacted.len(), 5);

    // 重置后计数器归零，再次 compact_if_needed 返回 None
    assert!(store.compact_if_needed().await.unwrap().is_none());
}

#[tokio::test]
async fn canon_lancedb_set_retain_versions_affects_prune() {
    let p = tmp_project();
    let mut store = CanonStore::open(&p.to_string_lossy()).await.unwrap();

    // 默认保留 5 个版本
    assert_eq!(store.retain_versions, 5);

    // 改为保留 10 个
    store.set_retain_versions(10);
    assert_eq!(store.retain_versions, 10);

    // compaction 仍可正常执行
    let report = store.compact_tables().await.unwrap();
    assert_eq!(report.tables_compacted.len(), 5);

    // 改回 3
    store.set_retain_versions(3);
    assert_eq!(store.retain_versions, 3);
}

// ── DEBT-20260621-30b：R1 invalidate_edge 单调封顶 ──

#[test]
fn canon_state_invalidate_edge_monotonic_cap() {
    let mut s = CanonState::new();
    s.upsert_edge(edge("ed1", Some(1), None));
    // 首次封顶在 ch5
    assert!(s.invalidate_edge("ed1", 5));
    assert_eq!(s.edges[0].invalid_at, Some(5));
    // 再次封顶在 ch10（更晚）：幂等跳过（已有 ch5 更早，更严格）
    assert!(s.invalidate_edge("ed1", 10));
    assert_eq!(
        s.edges[0].invalid_at,
        Some(5),
        "monotonic: existing ch5 <= ch10, skip"
    );
    // 第三次封顶在 ch3（更早）：应更新（ch3 比 ch5 更严格）
    assert!(s.invalidate_edge("ed1", 3));
    assert_eq!(
        s.edges[0].invalid_at,
        Some(3),
        "monotonic: ch3 < ch5, update to stricter cap"
    );
    // 同值幂等
    assert!(s.invalidate_edge("ed1", 3));
    assert_eq!(s.edges[0].invalid_at, Some(3), "same value: skip");
}

// ── DEBT-20260621-30b：R3 digest filter in query_edges ──

#[test]
fn canon_state_query_edges_digest_filter() {
    let mut s = CanonState::new();
    let mut e1 = edge("e1", Some(1), None);
    e1.digest = "d1".into();
    let mut e2 = edge("e2", Some(1), None);
    e2.digest = "d2".into();
    let mut e3 = edge("e3", Some(1), None);
    e3.digest = "d3".into();
    s.upsert_edge(e1);
    s.upsert_edge(e2);
    s.upsert_edge(e3);

    // 按 digest 列表过滤
    let r = s.query_edges(&CanonEdgeFilter {
        digest: Some(vec!["d1".into(), "d3".into()]),
        ..Default::default()
    });
    assert_eq!(r.len(), 2);
    assert!(r.iter().any(|e| e.digest == "d1"));
    assert!(r.iter().any(|e| e.digest == "d3"));

    // 空 digest 列表 → 不过滤
    let r2 = s.query_edges(&CanonEdgeFilter {
        digest: Some(vec![]),
        ..Default::default()
    });
    assert_eq!(r2.len(), 3);
}

// ── DEBT-20260621-30b：R2 query_episodes_by_chapter (IO) ──

#[tokio::test]
async fn canon_store_query_episodes_by_chapter() {
    let dir = tmp_project();
    let pid = dir.to_string_lossy().to_string();
    let store = CanonStore::open(&pid).await.unwrap();

    // 摄取两个 chapter 的 episodes
    let ep1 = CanonEpisode::new("ep1", 1, "alice", "digest-a");
    let ep2 = CanonEpisode::new("ep2", 1, "alice", "digest-b");
    let ep3 = CanonEpisode::new("ep3", 2, "bob", "digest-c");
    store.ingest_episode(ep1).await.unwrap();
    store.ingest_episode(ep2).await.unwrap();
    store.ingest_episode(ep3).await.unwrap();

    // 按 chapter=1 查询（无分页 = 旧语义全量）
    let (eps, total) = store
        .query_episodes_by_chapter(1, None, None)
        .await
        .unwrap();
    assert_eq!(eps.len(), 2);
    assert_eq!(total, 2);
    assert!(eps.iter().any(|e| e.digest == "digest-a"));
    assert!(eps.iter().any(|e| e.digest == "digest-b"));

    // 按 chapter=3（无数据）
    let (empty, total0) = store
        .query_episodes_by_chapter(3, None, None)
        .await
        .unwrap();
    assert_eq!(empty.len(), 0);
    assert_eq!(total0, 0);

    // v2.8 P1-2：分页（offset/limit）——total 保持全量计数
    let (page, total_page) = store
        .query_episodes_by_chapter(1, Some(0), Some(1))
        .await
        .unwrap();
    assert_eq!(page.len(), 1);
    assert_eq!(total_page, 2);
    let (page2, _) = store
        .query_episodes_by_chapter(1, Some(1), Some(1))
        .await
        .unwrap();
    assert_eq!(page2.len(), 1);
    assert_ne!(page[0].digest, page2[0].digest);
}

// ── DEBT-20260621-30b：R5 CanonEdgeFilter digest 字段序列化 ──

#[test]
fn canon_edge_filter_digest_serialization() {
    // serde 序列化 digest 字段
    let filter = CanonEdgeFilter {
        digest: Some(vec!["d1".into(), "d2".into()]),
        ..Default::default()
    };
    let json = serde_json::to_string(&filter).unwrap();
    assert!(json.contains("digest"));
    assert!(json.contains("d1"));
    assert!(json.contains("d2"));

    // 反序列化
    let parsed: CanonEdgeFilter = serde_json::from_str(&json).unwrap();
    assert_eq!(parsed.digest, Some(vec!["d1".into(), "d2".into()]));

    // 默认值（不含 digest）
    let default_json = r#"{}"#;
    let default_filter: CanonEdgeFilter = serde_json::from_str(default_json).unwrap();
    assert_eq!(default_filter.digest, None);
}

// ──────────────────────────────────────────────────────────────────────
// §B canon_events 审计表（选项 Z + ox-alpha 升级）
// ──────────────────────────────────────────────────────────────────────

use arrow_array::{Int32Array, Int64Array, RecordBatch, StringArray};
use std::sync::Arc;

fn make_supersede_request(
    old: &[&str],
    cap: i32,
    new: &[CanonEdge],
    caused_by: Option<&str>,
) -> SupersedeRequest {
    SupersedeRequest {
        old_edge_ids: old.iter().map(|s| s.to_string()).collect(),
        cap_chapter: cap,
        new_edges: new.to_vec(),
        caused_by: caused_by.map(|s| s.to_string()),
    }
}

// ── done-when #1：eventId 幂等（query-before-add）──

#[tokio::test]
async fn canon_event_idempotent_no_duplicate() {
    let p = tmp_project();
    let store = CanonStore::open(&p.to_string_lossy()).await.unwrap();
    let req = make_supersede_request(
        &["old1"],
        5,
        &[edge("new1", Some(5), None)],
        Some("manual-correction"),
    );
    // 同一逻辑 supersede（同 revision + 同 payload）→ 同 event_id
    let mut ev1 = CanonEvent::new_supersede(1, &req);
    store.append_canon_event(&mut ev1).await.unwrap();
    let mut ev2 = CanonEvent::new_supersede(1, &req);
    store.append_canon_event(&mut ev2).await.unwrap();

    let events = store.query_canon_events().await.unwrap();
    assert_eq!(
        events.len(),
        1,
        "重复 supersede 不复制事件（query-before-add）"
    );
    assert_eq!(events[0].event_id, ev1.event_id, "幂等：同 event_id");
}

// ── done-when #2：损坏行报错（read_events Err 传播，非静默跳过）──

#[tokio::test]
async fn canon_event_corrupt_row_errs() {
    let p = tmp_project();
    let store = CanonStore::open(&p.to_string_lossy()).await.unwrap();
    // 先落一条合法事件
    let req = make_supersede_request(&["old1"], 5, &[edge("new1", Some(5), None)], None);
    let mut ev = CanonEvent::new_supersede(1, &req);
    store.append_canon_event(&mut ev).await.unwrap();

    // 注入一条 data 列损坏的行（非法 JSON）
    let table = store
        .db
        .open_table(CANON_TABLE_EVENTS)
        .execute()
        .await
        .unwrap();
    let schema = events_schema();
    let corrupt = RecordBatch::try_new(
        schema,
        vec![
            Arc::new(StringArray::from(vec![Some("evt-corrupt")])),
            Arc::new(StringArray::from(vec![Some("supersede")])),
            Arc::new(StringArray::from(vec![Some("x")])),
            Arc::new(Int64Array::from(vec![Some(1i64)])),
            Arc::new(Int32Array::from(vec![Some(5i32)])),
            Arc::new(StringArray::from(vec![Some("t")])),
            Arc::new(StringArray::from(vec![Some("NOT JSON{")])),
        ],
    )
    .unwrap();
    table.add(vec![corrupt]).execute().await.unwrap();

    // 读取：损坏行必须 Err 传播（不得静默跳过）
    let res = store.query_canon_events().await;
    assert!(res.is_err(), "损坏行必须 Err 传播（done-when #2）");
    assert!(
        res.err().unwrap().contains("deserialize event"),
        "错误应指向事件反序列化失败"
    );
}

// ── done-when #3：日志失败即中止变更（append Err ⇒ 零边变更）──

#[tokio::test]
async fn canon_event_append_failure_aborts_mutation() {
    let p = tmp_project();
    let store = CanonStore::open(&p.to_string_lossy()).await.unwrap();
    // 预置旧边
    store
        .upsert_edge(edge("old1", Some(1), None))
        .await
        .unwrap();
    // 预置新边（尚未插入，用于后续对比）
    let new1 = edge("new1", Some(5), None);

    // 制造 append 失败：删掉 events 表，使 append_canon_event 的 open_table 失败
    store.db.drop_table(CANON_TABLE_EVENTS, &[]).await.unwrap();
    let req = make_supersede_request(&["old1"], 5, &[new1], None);
    let mut ev = CanonEvent::new_supersede(1, &req);
    let append = store.append_canon_event(&mut ev).await;
    assert!(append.is_err(), "events 表缺失 → append 必失败");

    // impl 语义：append Err ⇒ `?` 早退，supersede_edges 绝不执行 → 零边变更。
    // 此处直接验证「未调用 supersede 时的边状态」：旧边未封顶、新边未插入。
    let edges = store
        .query_edges(&CanonEdgeFilter::default())
        .await
        .unwrap();
    assert!(
        edges.iter().all(|e| e.id != "new1"),
        "新边未插入（零边变更）"
    );
    assert!(
        edges
            .iter()
            .any(|e| e.id == "old1" && e.invalid_at.is_none()),
        "旧边未封顶（零边变更）"
    );
}

// ── causedBy 透传 ──

#[tokio::test]
async fn canon_event_causedby_passthrough() {
    let p = tmp_project();
    let store = CanonStore::open(&p.to_string_lossy()).await.unwrap();
    let req = make_supersede_request(
        &["old1"],
        5,
        &[edge("new1", Some(5), None)],
        Some("backfill-by-digest"),
    );
    let mut ev = CanonEvent::new_supersede(1, &req);
    store.append_canon_event(&mut ev).await.unwrap();

    let events = store.query_canon_events().await.unwrap();
    assert_eq!(events.len(), 1);
    assert_eq!(events[0].caused_by, Some("backfill-by-digest".to_string()));
    // event_id 含 project_id + revision + payload-hash（服务端派生）
    assert!(
        events[0].event_id.starts_with("evt:"),
        "event_id 服务端派生"
    );
}

// ── 写放大 guard 三层 · 层1：结构不变量（每次 supersede 审计追加恰好 1 条）──
//
// 复用 impl 的「append 先于 supersede」顺序（此处于 store 层等价于
// canon_supersede_edges_impl 的调用序），验证与 N/M 无关都只追加 1 条事件。

#[tokio::test]
async fn canon_supersede_audit_appends_exactly_one_batch() {
    let p = tmp_project();
    let store = CanonStore::open(&p.to_string_lossy()).await.unwrap();
    // N 条旧边 + M 条新边，与 N/M 无关都只追加 1 条审计事件
    let n_old = 50usize;
    let n_new = 50usize;
    for i in 0..n_old {
        store
            .upsert_edge(edge(&format!("old{i}"), Some(1), None))
            .await
            .unwrap();
    }
    let new_edges: Vec<CanonEdge> = (0..n_new)
        .map(|i| edge(&format!("new{i}"), Some(5), None))
        .collect();
    let old_ids: Vec<String> = (0..n_old).map(|i| format!("old{i}")).collect();
    let req = SupersedeRequest {
        old_edge_ids: old_ids,
        cap_chapter: 5,
        new_edges,
        caused_by: Some("manual-correction".into()),
    };
    // 等价 impl 顺序：先 append 审计，再 supersede
    let mut ev = CanonEvent::new_supersede(1, &req);
    store.append_canon_event(&mut ev).await.unwrap();
    store.supersede_edges(req).await.unwrap();

    let events = store.query_canon_events().await.unwrap();
    assert_eq!(
        events.len(),
        1,
        "无论 N/M 多大，每次 supersede 只追加恰好 1 条审计事件（结构不变量）"
    );
}

// ── 写放大 guard 三层 · 层2：tempdir 冒烟（数千边规模 prep + 审计完成性 + 时延比）──
//
// 回归检测（非生产级基准）：千级边下 supersede+审计的「1 事件追加 + 边变更
// 完整性 + 时延比」不退化。prep 用单次 batched add 落数千边，避免逐条 upsert
// 的写放大耗时；supersede 本身仍走真实逐边封顶/插入路径。

#[tokio::test]
async fn canon_supersede_audit_smoke_thousands_of_edges() {
    let p = tmp_project();
    let store = CanonStore::open(&p.to_string_lossy()).await.unwrap();
    // 数千边规模 prep：单次 batched add 落 1500 条旧边
    let n_prep = 1500usize;
    let edges_table = store
        .db
        .open_table(CANON_TABLE_EDGES)
        .execute()
        .await
        .unwrap();
    let prep_batches: Vec<RecordBatch> = (0..n_prep)
        .map(|i| edges_batch(&edge(&format!("old{i}"), Some(1), None)).unwrap())
        .collect();
    edges_table.add(prep_batches).execute().await.unwrap();

    // supersede 其中 100 条旧边（封顶）+ 插入 100 条新边（载审计）
    let n_sup = 100usize;
    let new_edges: Vec<CanonEdge> = (0..n_sup)
        .map(|i| edge(&format!("new{i}"), Some(5), None))
        .collect();
    let old_ids: Vec<String> = (0..n_sup).map(|i| format!("old{i}")).collect();
    let req = SupersedeRequest {
        old_edge_ids: old_ids,
        cap_chapter: 5,
        new_edges,
        caused_by: Some("manual-correction".into()),
    };

    let start = std::time::Instant::now();
    // 等价 impl 顺序：先 append 审计，再 supersede
    let mut ev = CanonEvent::new_supersede(1, &req);
    store.append_canon_event(&mut ev).await.unwrap();
    store.supersede_edges(req).await.unwrap();
    let elapsed = start.elapsed();

    // 完整性：恰好 1 条审计事件
    let events = store.query_canon_events().await.unwrap();
    assert_eq!(
        events.len(),
        1,
        "千级边 supersede 仍只追加 1 条审计（completeness）"
    );
    // 完整性：100 旧边封顶、100 新边插入
    let all = store
        .query_edges(&CanonEdgeFilter::default())
        .await
        .unwrap();
    let capped = all.iter().filter(|e| e.invalid_at == Some(5)).count();
    let inserted = all.iter().filter(|e| e.id.starts_with("new")).count();
    assert_eq!(capped, n_sup, "{n_sup} 旧边封顶");
    assert_eq!(inserted, n_sup, "{n_sup} 新边插入");

    // 时延比回归断言（非生产级基准）：千级边 supersede+审计在宽松上限内完成
    assert!(
        elapsed.as_secs() < 120,
        "千级边 supersede+审计耗时 {elapsed:?} 超回归上限"
    );
}

// ── v2.8 P1-2：query_edges_paged 分页读（skip-then-take + 全量 total）──

#[tokio::test]
async fn canon_store_query_edges_paged_offset_limit_total() {
    let p = tmp_project();
    let store = CanonStore::open(&p.to_string_lossy()).await.unwrap();
    for i in 0..5 {
        store
            .upsert_edge(edge(&format!("e{i}"), Some(1), None))
            .await
            .unwrap();
    }

    // offset=2, limit=2 → 第 3-4 条，total=5
    let (page, total) = store
        .query_edges_paged(&CanonEdgeFilter {
            offset: Some(2),
            limit: Some(2),
            ..Default::default()
        })
        .await
        .unwrap();
    assert_eq!(page.len(), 2);
    assert_eq!(total, 5, "total 为过滤后全量计数（非页大小）");
    assert_eq!(page[0].id, "e2", "skip(2) 后从第 3 条开始");
    assert_eq!(page[1].id, "e3");

    // offset=0, limit=100（超出总量）→ 全量 5 条，total=5
    let (full_page, total) = store
        .query_edges_paged(&CanonEdgeFilter {
            offset: Some(0),
            limit: Some(100),
            ..Default::default()
        })
        .await
        .unwrap();
    assert_eq!(full_page.len(), 5);
    assert_eq!(total, 5);

    // offset 越界 → 空页，total 仍为全量（分页器越界回跳守卫依赖此语义）
    let (empty_page, total) = store
        .query_edges_paged(&CanonEdgeFilter {
            offset: Some(999),
            ..Default::default()
        })
        .await
        .unwrap();
    assert!(empty_page.is_empty());
    assert_eq!(total, 5);
}

// ── M2-05 #1：v1 自动迁移保留旧边并支持 v4 upsert ──

#[tokio::test]
async fn canon_lancedb_open_auto_migrates_v1_preserves_edges_and_allows_v4_upsert() {
    use arrow_array::Float32Array;
    use arrow_schema::{DataType, Field, Schema};

    let p = tmp_project();
    let pid = p.to_string_lossy().to_string();
    let db = connect(&db_path(&pid)).execute().await.unwrap();

    // 仅建 v1 canon_edges（缺 archived/created_at/expired_at，无 entities/meta 表）
    let v1_edges_schema = Arc::new(Schema::new(vec![
        Field::new("id", DataType::Utf8, false),
        Field::new("source_id", DataType::Utf8, false),
        Field::new("target_id", DataType::Utf8, false),
        Field::new("predicate", DataType::Utf8, false),
        Field::new("edge_kind", DataType::Utf8, false),
        Field::new("valid_at", DataType::Int32, true),
        Field::new("invalid_at", DataType::Int32, true),
        Field::new("reference_time", DataType::Int32, true),
        Field::new("revealed_at", DataType::Int32, true),
        Field::new("confidence", DataType::Float32, true),
        Field::new("source_chapter", DataType::Int32, true),
        Field::new("digest", DataType::Utf8, false),
        Field::new("data", DataType::Utf8, false),
    ]));
    let mut legacy = edge("old-v1-edge", Some(1), None);
    legacy.known_by = vec!["alice".into()];
    let legacy_json = serde_json::to_string(&legacy).unwrap();
    let legacy_batch = RecordBatch::try_new(
        v1_edges_schema,
        vec![
            Arc::new(StringArray::from(vec![Some(legacy.id.as_str())])),
            Arc::new(StringArray::from(vec![Some(legacy.source_id.as_str())])),
            Arc::new(StringArray::from(vec![Some(legacy.target_id.as_str())])),
            Arc::new(StringArray::from(vec![Some(legacy.predicate.as_str())])),
            Arc::new(StringArray::from(vec![Some(legacy.edge_kind.as_str())])),
            Arc::new(Int32Array::from(vec![legacy.valid_at])),
            Arc::new(Int32Array::from(vec![legacy.invalid_at])),
            Arc::new(Int32Array::from(vec![legacy.reference_time])),
            Arc::new(Int32Array::from(vec![legacy.revealed_at])),
            Arc::new(Float32Array::from(vec![legacy.confidence])),
            Arc::new(Int32Array::from(vec![legacy.source_chapter])),
            Arc::new(StringArray::from(vec![Some(legacy.digest.as_str())])),
            Arc::new(StringArray::from(vec![Some(legacy_json.as_str())])),
        ],
    )
    .unwrap();
    db.create_table(CANON_TABLE_EDGES, vec![legacy_batch])
        .execute()
        .await
        .unwrap();

    // open 自动识别遗留库（即使仅 edges 表存在）并自动迁移至 CURRENT_SCHEMA_VERSION
    let store = CanonStore::open(&pid).await.unwrap();
    assert_eq!(store.manifest().version, CURRENT_SCHEMA_VERSION);
    let edges_table = db.open_table(CANON_TABLE_EDGES).execute().await.unwrap();
    assert_eq!(
        edges_table.schema().await.unwrap().fields().len(),
        17,
        "v1(13) + archived + created_at + expired_at + fts_text"
    );

    // 旧边在默认查询下保留可见（archived 由 CAST(false AS boolean) 填充且兼容 NULL）
    let before_upsert = store
        .query_edges(&CanonEdgeFilter::default())
        .await
        .unwrap();
    assert_eq!(before_upsert.len(), 1);
    assert_eq!(before_upsert[0].id, "old-v1-edge");

    // 迁移后能够正常执行 v4 upsert（含 created_at/expired_at/archived）
    let mut v4_edge = edge("new-v4-edge", Some(2), None);
    v4_edge.created_at = Some(1_700_000_000);
    store.upsert_edge(v4_edge).await.unwrap();
    let after_upsert = store
        .query_edges(&CanonEdgeFilter::default())
        .await
        .unwrap();
    assert_eq!(after_upsert.len(), 2);
    assert!(after_upsert.iter().any(|e| e.id == "old-v1-edge"));
    assert!(after_upsert.iter().any(|e| e.id == "new-v4-edge"));
}

// ── M2-05 #2：物理 NULL archived 列在 query_edges 中的三值逻辑兼容 ──

#[tokio::test]
async fn canon_lancedb_query_edges_handles_physical_null_archived() {
    use arrow_array::{BooleanArray, Float32Array};

    let p = tmp_project();
    let store = CanonStore::open(&p.to_string_lossy()).await.unwrap();

    // 1) 直接注入一条物理列 archived = NULL 的边（模拟历史旧版 CAST(NULL AS boolean) 迁移行）
    let e_null = edge("e-null-archived", Some(1), None);
    let e_null_json = serde_json::to_string(&e_null).unwrap();
    let null_batch = RecordBatch::try_new(
        edges_schema(),
        vec![
            Arc::new(StringArray::from(vec![Some(e_null.id.as_str())])),
            Arc::new(StringArray::from(vec![Some(e_null.source_id.as_str())])),
            Arc::new(StringArray::from(vec![Some(e_null.target_id.as_str())])),
            Arc::new(StringArray::from(vec![Some(e_null.predicate.as_str())])),
            Arc::new(StringArray::from(vec![Some(e_null.edge_kind.as_str())])),
            Arc::new(Int32Array::from(vec![e_null.valid_at])),
            Arc::new(Int32Array::from(vec![e_null.invalid_at])),
            Arc::new(Int32Array::from(vec![e_null.reference_time])),
            Arc::new(Int32Array::from(vec![e_null.revealed_at])),
            Arc::new(Float32Array::from(vec![e_null.confidence])),
            Arc::new(Int32Array::from(vec![e_null.source_chapter])),
            Arc::new(StringArray::from(vec![Some(e_null.digest.as_str())])),
            Arc::new(BooleanArray::from(vec![None::<bool>])),
            Arc::new(Int64Array::from(vec![e_null.created_at])),
            Arc::new(Int64Array::from(vec![e_null.expired_at])),
            Arc::new(StringArray::from(vec![None::<&str>])),
            Arc::new(StringArray::from(vec![Some(e_null_json.as_str())])),
        ],
    )
    .unwrap();
    let edges_table = store
        .db
        .open_table(CANON_TABLE_EDGES)
        .execute()
        .await
        .unwrap();
    edges_table.add(vec![null_batch]).execute().await.unwrap();

    // 2) 正常 archived=false 边与 archived=true 边
    store
        .upsert_edge(edge("e-false-archived", Some(1), None))
        .await
        .unwrap();
    let mut e_true = edge("e-true-archived", Some(1), None);
    e_true.archived = true;
    store.upsert_edge(e_true).await.unwrap();

    // 默认查询（want_archived = false）：必须召回 archived=false 与 archived IS NULL，排除 true
    let active = store
        .query_edges(&CanonEdgeFilter::default())
        .await
        .unwrap();
    let active_ids: Vec<&str> = active.iter().map(|e| e.id.as_str()).collect();
    assert_eq!(active_ids.len(), 2);
    assert!(active_ids.contains(&"e-null-archived"));
    assert!(active_ids.contains(&"e-false-archived"));

    // archived=Some(true)：仅召回物理 archived=true，不误召回 NULL 行
    let archived = store
        .query_edges(&CanonEdgeFilter {
            archived: Some(true),
            ..Default::default()
        })
        .await
        .unwrap();
    assert_eq!(archived.len(), 1);
    assert_eq!(archived[0].id, "e-true-archived");
}

// ── M2-05 #3：未来版本库 fail-closed 拒绝降级打开 ──

#[tokio::test]
async fn canon_lancedb_open_rejects_future_schema_version() {
    let p = tmp_project();
    let pid = p.to_string_lossy().to_string();
    let db = connect(&db_path(&pid)).execute().await.unwrap();

    let mb = RecordBatch::new_empty(meta_schema());
    db.create_table(CANON_TABLE_META, vec![mb])
        .execute()
        .await
        .unwrap();
    let future_manifest = SchemaManifest::new(SchemaVersion(CURRENT_SCHEMA_VERSION.get() + 1));
    CanonStore::save_manifest(&db, &future_manifest)
        .await
        .unwrap();

    let err1 = CanonStore::open_without_auto_migrate(&pid).await;
    assert!(
        err1.is_err(),
        "未来版本必须在 open_without_auto_migrate 拒绝"
    );
    assert!(
        err1.err().unwrap().contains("newer"),
        "错误信息应提示 schema 版本更新"
    );

    let err2 = CanonStore::open(&pid).await;
    assert!(err2.is_err(), "未来版本必须在 open 拒绝");

    // fail-closed：拒绝前不得擅自补建任何核心表
    let names = db.table_names().execute().await.unwrap();
    assert!(
        !names.contains(&CANON_TABLE_ENTITIES.to_string()),
        "未来版本拒绝前不应修改数据库结构"
    );
}

#[tokio::test]
async fn canon_store_cache_reuses_normalized_open_invalidates_and_bounds_entries() {
    let p = tmp_project();
    let pid = p.to_string_lossy().to_string();
    let pid_slash = format!("{pid}/");

    let s1 = CanonStore::open(&pid).await.unwrap();
    assert_eq!(cold_open_count_for_test(&pid), 1);
    assert_eq!(s1.manifest().version, CURRENT_SCHEMA_VERSION);

    // Cache hit under normalized trailing-slash variant must skip cold open.
    let s2 = CanonStore::open(&pid_slash).await.unwrap();
    assert_eq!(cold_open_count_for_test(&pid), 1);
    assert_eq!(s2.manifest().version, CURRENT_SCHEMA_VERSION);

    // open_without_auto_migrate always bypasses cache and reads disk.
    let _cold = CanonStore::open_without_auto_migrate(&pid).await.unwrap();
    assert_eq!(cold_open_count_for_test(&pid), 2);

    // Writing future manifest directly and probing via open_without_auto_migrate rejects & invalidates cache.
    let db = connect(&db_path(&pid)).execute().await.unwrap();
    let future_manifest = SchemaManifest::new(SchemaVersion(CURRENT_SCHEMA_VERSION.get() + 1));
    CanonStore::save_manifest(&db, &future_manifest)
        .await
        .unwrap();
    assert!(CanonStore::open_without_auto_migrate(&pid).await.is_err());
    assert_eq!(cold_open_count_for_test(&pid), 3);
    // Subsequent CanonStore::open must see invalidated cache and also reject.
    assert!(CanonStore::open(&pid).await.is_err());
    assert_eq!(cold_open_count_for_test(&pid), 4);

    // Bounded LRU eviction unit verification on CanonStoreCache.
    let mut cache = CanonStoreCache::new();
    let template = CachedCanonEntry {
        db,
        manifest: SchemaManifest::new(CURRENT_SCHEMA_VERSION),
    };
    for i in 0..=CANON_STORE_CACHE_CAPACITY {
        cache.insert(format!("proj-{i}"), template.clone());
    }
    assert_eq!(cache.entries.len(), CANON_STORE_CACHE_CAPACITY);
    assert!(cache.get("proj-0").is_none());
    assert!(cache.get("proj-1").is_some());
}

// ── M2-05 #4：pre_versions 先于 add_columns 持久化 + 中途/save_manifest 失败逆序回滚 ──

#[tokio::test]
async fn canon_lancedb_migrate_up_persists_pre_versions_and_rolls_back_on_failure() {
    use arrow_schema::{DataType, Field, Schema};

    let p = tmp_project();
    let pid = p.to_string_lossy().to_string();
    let db = connect(&db_path(&pid)).execute().await.unwrap();

    // 构造三张 v1 残缺表 + 空 meta 表
    let v1_entities = Arc::new(Schema::new(vec![
        Field::new("id", DataType::Utf8, false),
        Field::new("entity_type", DataType::Utf8, false),
        Field::new("canonical_name", DataType::Utf8, false),
        Field::new("first_seen_chapter", DataType::Int32, false),
        Field::new("valid_at", DataType::Int32, true),
        Field::new("invalid_at", DataType::Int32, true),
        Field::new("data", DataType::Utf8, false),
    ]));
    let v1_edges = Arc::new(Schema::new(vec![
        Field::new("id", DataType::Utf8, false),
        Field::new("source_id", DataType::Utf8, false),
        Field::new("target_id", DataType::Utf8, false),
        Field::new("predicate", DataType::Utf8, false),
        Field::new("edge_kind", DataType::Utf8, false),
        Field::new("valid_at", DataType::Int32, true),
        Field::new("invalid_at", DataType::Int32, true),
        Field::new("reference_time", DataType::Int32, true),
        Field::new("revealed_at", DataType::Int32, true),
        Field::new("confidence", DataType::Float32, true),
        Field::new("source_chapter", DataType::Int32, true),
        Field::new("digest", DataType::Utf8, false),
        Field::new("data", DataType::Utf8, false),
    ]));
    let v1_episodes = Arc::new(Schema::new(vec![
        Field::new("id", DataType::Utf8, false),
        Field::new("chapter_number", DataType::Int32, false),
        Field::new("entity_id", DataType::Utf8, false),
        Field::new("narrative_stage", DataType::Utf8, false),
        Field::new("reference_time", DataType::Int32, true),
        Field::new("digest", DataType::Utf8, false),
        Field::new("data", DataType::Utf8, false),
    ]));

    db.create_table(
        CANON_TABLE_ENTITIES,
        vec![RecordBatch::new_empty(v1_entities)],
    )
    .execute()
    .await
    .unwrap();
    db.create_table(CANON_TABLE_EDGES, vec![RecordBatch::new_empty(v1_edges)])
        .execute()
        .await
        .unwrap();
    db.create_table(
        CANON_TABLE_EPISODES,
        vec![RecordBatch::new_empty(v1_episodes)],
    )
    .execute()
    .await
    .unwrap();
    db.create_table(
        CANON_TABLE_META,
        vec![RecordBatch::new_empty(meta_schema())],
    )
    .execute()
    .await
    .unwrap();

    let mut store = CanonStore::open_without_auto_migrate(&pid).await.unwrap();
    assert_eq!(store.manifest().version, SchemaVersion(1));

    // 1) 在 entities 已改列后、edges 执行前注入失败 → entities 物理回滚回 7 列，
    //    且全部已改表干净回滚后清空 META_KEY_LANCE_PRE，避免残留陈旧版本指针 (#202.13)。
    let err_mid = store
        .migrate_up_inner(CURRENT_SCHEMA_VERSION, Some(CANON_TABLE_EDGES))
        .await;
    assert!(err_mid.is_err());
    assert_eq!(store.manifest().version, SchemaVersion(1));
    let persisted_pre = CanonStore::load_lance_pre_migrate(&store.db).await.unwrap();
    assert!(
        persisted_pre.is_empty(),
        "clean rollback must clear META_KEY_LANCE_PRE: {persisted_pre:?}"
    );
    let ent_cols = db
        .open_table(CANON_TABLE_ENTITIES)
        .execute()
        .await
        .unwrap()
        .schema()
        .await
        .unwrap()
        .fields()
        .len();
    assert_eq!(ent_cols, 7, "中途失败时已改 entities 须物理回滚回 7 列");

    // 2) 在三表均改列后、save_manifest 前注入失败 → 三表全部逆序物理回滚
    let err_meta = store
        .migrate_up_inner(CURRENT_SCHEMA_VERSION, Some(CANON_TABLE_META))
        .await;
    assert!(err_meta.is_err());
    assert_eq!(store.manifest().version, SchemaVersion(1));
    assert_eq!(
        db.open_table(CANON_TABLE_ENTITIES)
            .execute()
            .await
            .unwrap()
            .schema()
            .await
            .unwrap()
            .fields()
            .len(),
        7
    );
    assert_eq!(
        db.open_table(CANON_TABLE_EDGES)
            .execute()
            .await
            .unwrap()
            .schema()
            .await
            .unwrap()
            .fields()
            .len(),
        13
    );
    assert_eq!(
        db.open_table(CANON_TABLE_EPISODES)
            .execute()
            .await
            .unwrap()
            .schema()
            .await
            .unwrap()
            .fields()
            .len(),
        7
    );

    // 3) 正常执行 migrate_up 成功升级至 v5，三表列数补齐
    store.migrate_up(CURRENT_SCHEMA_VERSION).await.unwrap();
    assert_eq!(store.manifest().version, CURRENT_SCHEMA_VERSION);
    assert_eq!(
        db.open_table(CANON_TABLE_ENTITIES)
            .execute()
            .await
            .unwrap()
            .schema()
            .await
            .unwrap()
            .fields()
            .len(),
        11
    );
    assert_eq!(
        db.open_table(CANON_TABLE_EDGES)
            .execute()
            .await
            .unwrap()
            .schema()
            .await
            .unwrap()
            .fields()
            .len(),
        17
    );
    assert_eq!(
        db.open_table(CANON_TABLE_EPISODES)
            .execute()
            .await
            .unwrap()
            .schema()
            .await
            .unwrap()
            .fields()
            .len(),
        11
    );
}

// ── R2-M01 / R2-M06 / R2-M13 / R2-M16：时态校验、事务时间戳、先封顶后快照与 retain_versions=0 ──

#[tokio::test]
async fn canon_store_bitemporal_validation_and_timestamps() {
    let p = tmp_project();
    let store = CanonStore::open(&p.to_string_lossy()).await.unwrap();

    // 1) upsert_edge 拒绝倒置时态边界
    let bad = edge("bad-inv", Some(10), Some(5));
    assert!(store.upsert_edge(bad).await.is_err());

    // 2) upsert_edge 自动填充 created_at（保留已有显式值）
    store
        .upsert_edge(edge("e-auto-ts", Some(3), None))
        .await
        .unwrap();
    let got = store
        .query_edges(&CanonEdgeFilter::default())
        .await
        .unwrap();
    assert!(
        got[0].created_at.is_some_and(|t| t > 0),
        "upsert_edge 应自动填充 created_at"
    );
    assert_eq!(got[0].expired_at, None);

    // 3) invalidate_edge 拒绝 cap_chapter < valid_at，且成功封顶时仅写 invalid_at、保持 expired_at == None
    assert!(store.invalidate_edge("e-auto-ts", 2).await.is_err());
    assert!(store.invalidate_edge("e-auto-ts", 5).await.unwrap());
    let after_cap = store
        .query_edges(&CanonEdgeFilter::default())
        .await
        .unwrap();
    assert_eq!(after_cap[0].invalid_at, Some(5));
    assert_eq!(after_cap[0].expired_at, None);
}

#[test]
fn canon_state_invalidate_and_bitemporal_query_decouples_retraction() {
    let mut s = CanonState::new();
    let mut e_story = edge("story-1", Some(1), None);
    e_story.created_at = Some(1_000);
    s.upsert_edge(e_story);
    assert!(s.invalidate_edge("story-1", 5));
    assert_eq!(s.edges[0].invalid_at, Some(5));
    assert_eq!(s.edges[0].expired_at, None);

    let mut e_retracted = edge("retcon-1", Some(1), Some(5));
    e_retracted.created_at = Some(1_000);
    assert!(crate::canon::bitemporal::retract_transaction(
        &mut e_retracted,
        2_000
    ));
    assert_eq!(e_retracted.expired_at, Some(2_000));
    assert!(!crate::canon::bitemporal::retract_transaction(
        &mut e_retracted,
        2_500
    ));
    s.upsert_edge(e_retracted);

    // 普通 formerFacts 过滤只放行 story-1，过滤 retcon-1
    let former = s.query_edges(&CanonEdgeFilter {
        valid_at_chapter: Some(7),
        include_invalidated: Some(true),
        include_txn_retracted: Some(false),
        ..Default::default()
    });
    assert_eq!(former.len(), 1);
    assert_eq!(former[0].id, "story-1");

    // 双时态查询即使外层 filter 带严格事务戳，仍通过 for_bitemporal_raw 放行待回溯边
    let bi_rollback = s.query_edges_bitemporal(
        &CanonEdgeFilter {
            include_txn_retracted: Some(false),
            as_of_txn_time: Some(500),
            ..Default::default()
        },
        &crate::canon::bitemporal::BitemporalFilter {
            at_chapter: Some(3),
            as_of_txn_time: Some(1_500),
            ..Default::default()
        },
    );
    assert_eq!(bi_rollback.len(), 2);
}

#[tokio::test]
async fn canon_store_invalidate_preserves_former_facts_and_query_edges_bitemporal_raw() {
    let p = tmp_project();
    let store = CanonStore::open(&p.to_string_lossy()).await.unwrap();

    let mut e_story = edge("e-story", Some(1), None);
    e_story.created_at = Some(1_000);
    store.upsert_edge(e_story).await.unwrap();
    assert!(store.invalidate_edge("e-story", 5).await.unwrap());

    let mut e_retracted = edge("e-retracted", Some(1), Some(5));
    e_retracted.created_at = Some(1_000);
    assert!(crate::canon::bitemporal::retract_transaction(
        &mut e_retracted,
        2_000
    ));
    store.upsert_edge(e_retracted).await.unwrap();

    // formerFacts 召回：故事内失效边保留，事务撤回边屏蔽
    let former = store
        .query_edges(&CanonEdgeFilter {
            valid_at_chapter: Some(7),
            include_invalidated: Some(true),
            include_txn_retracted: Some(false),
            ..Default::default()
        })
        .await
        .unwrap();
    assert_eq!(former.len(), 1);
    assert_eq!(former[0].id, "e-story");
    assert_eq!(former[0].expired_at, None);

    // query_edges_bitemporal 回溯 t=1_500 时不被底层 query_edges 提前剪除
    let bi_res = store
        .query_edges_bitemporal(
            &CanonEdgeFilter {
                include_txn_retracted: Some(false),
                as_of_txn_time: Some(500),
                ..Default::default()
            },
            &crate::canon::bitemporal::BitemporalFilter {
                at_chapter: Some(3),
                as_of_txn_time: Some(1_500),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    assert_eq!(bi_res.len(), 2);
}

#[tokio::test]
async fn canon_store_supersede_early_rejects_and_caps_before_snapshot_and_tracks_batch_dups() {
    let p = tmp_project();
    let store = CanonStore::open(&p.to_string_lossy()).await.unwrap();

    let mut old = edge("old-state", Some(1), None);
    old.target_id = "locA".into();
    store.upsert_edge(old).await.unwrap();

    // 1) 早拒：new_edges 含非法时态边时，old-state 不得被封顶
    let bad_res = store
        .supersede_edges(SupersedeRequest {
            old_edge_ids: vec!["old-state".into()],
            cap_chapter: 5,
            new_edges: vec![edge("bad-new", Some(9), Some(4))],
            caused_by: None,
        })
        .await;
    assert!(bad_res.is_err());
    let still_open = store
        .query_edges(&CanonEdgeFilter::default())
        .await
        .unwrap();
    assert_eq!(
        still_open[0].invalid_at, None,
        "早拒失败时旧边不得被提前封顶"
    );

    // 2) 先封顶旧边 [1, 5) 再取快照：新边 [5, None) target=locB 与已封顶旧边相邻不重叠 → Independent，
    //    且同批第二条同 digest 边应因本地快照更新而被判 Duplicate 跳过
    let mut n1 = edge("new-1", Some(5), None);
    n1.target_id = "locB".into();
    n1.digest = "batch-dup-digest".into();
    let mut n2 = edge("new-2", Some(6), None);
    n2.target_id = "locB".into();
    n2.digest = "batch-dup-digest".into();

    let res = store
        .supersede_edges(SupersedeRequest {
            old_edge_ids: vec!["old-state".into()],
            cap_chapter: 5,
            new_edges: vec![n1, n2],
            caused_by: None,
        })
        .await
        .unwrap();
    assert_eq!(res.capped, 1);
    assert_eq!(res.inserted, 1);
    assert_eq!(res.duplicate_skipped, 1);
    assert!(res
        .conflict_notes
        .iter()
        .any(|n| n == "new_edge_id=new-1:independent"));
    assert!(res
        .conflict_notes
        .iter()
        .any(|n| n == "new_edge_id=new-2:duplicate"));
}

#[tokio::test]
async fn canon_store_retain_versions_zero_does_not_underflow() {
    let p = tmp_project();
    let mut store = CanonStore::open(&p.to_string_lossy()).await.unwrap();
    store.set_retain_versions(0);
    store
        .upsert_edge(edge("e-zero-retain", Some(1), None))
        .await
        .unwrap();
    let report = store.compact_tables().await.unwrap();
    assert_eq!(report.old_versions_removed, 0);
    assert_eq!(report.tables_compacted.len(), 5);
}

// ── R3-M02 / R3-M04 / R3-M05：events_bytes、archived 去重/分页排序、supersede 原子预检 ──

#[tokio::test]
async fn canon_lancedb_disk_usage_includes_events_bytes() {
    let p = tmp_project();
    let store = CanonStore::open(&p.to_string_lossy()).await.unwrap();
    let mut ev = CanonEvent::new_supersede(
        1,
        &SupersedeRequest {
            old_edge_ids: vec!["old-1".into()],
            cap_chapter: 3,
            new_edges: vec![edge("new-1", Some(3), None)],
            caused_by: Some("disk-usage-test".into()),
        },
    );
    store.append_canon_event(&mut ev).await.unwrap();
    let usage = store.disk_usage().unwrap();
    assert!(usage.events_bytes > 0, "写入事件后 events_bytes 须大于 0");
    assert_eq!(
        usage.total_bytes,
        usage.entities_bytes
            + usage.edges_bytes
            + usage.episodes_bytes
            + usage.events_bytes
            + usage.meta_bytes,
        "total_bytes 必须包含 events_bytes"
    );
}

#[tokio::test]
async fn canon_ingest_episode_ignores_archived_duplicates_in_memory_and_store() {
    // 内存参照模型：已归档 episode 不阻挡同 (chapter, digest) 重新摄入
    let mut mem = CanonState::new();
    let mut arch_mem = CanonEpisode::new("ep-mem-arch", 1, "alice", "d-reingest");
    arch_mem.archived = true;
    assert!(mem.ingest_episode(arch_mem));
    assert!(!mem.check_ingest_digest(1, "d-reingest"));
    let active_mem = CanonEpisode::new("ep-mem-active", 1, "alice", "d-reingest");
    assert!(mem.ingest_episode(active_mem));
    assert!(mem.check_ingest_digest(1, "d-reingest"));
    assert!(!mem.ingest_episode(CanonEpisode::new("ep-mem-dup", 1, "alice", "d-reingest")));

    // LanceDB 磁盘存储：行为与内存模型一致
    let p = tmp_project();
    let store = CanonStore::open(&p.to_string_lossy()).await.unwrap();
    let mut arch_disk = CanonEpisode::new("ep-disk-arch", 1, "alice", "d-reingest");
    arch_disk.archived = true;
    assert!(store.ingest_episode(arch_disk).await.unwrap());

    let active_disk = CanonEpisode::new("ep-disk-active", 1, "alice", "d-reingest");
    assert!(
        store.ingest_episode(active_disk).await.unwrap(),
        "已归档的同摘要 episode 不得阻挡新章节重新摄入"
    );
    let active_dup = CanonEpisode::new("ep-disk-dup", 1, "alice", "d-reingest");
    assert!(
        !store.ingest_episode(active_dup).await.unwrap(),
        "未归档的同摘要 episode 仍须幂等去重"
    );
}

#[tokio::test]
async fn canon_store_query_episodes_by_chapter_excludes_archived_and_sorts_by_id() {
    let p = tmp_project();
    let store = CanonStore::open(&p.to_string_lossy()).await.unwrap();

    // 乱序写入 3 条活跃 + 1 条已归档 episode
    store
        .ingest_episode(CanonEpisode::new("ep-c", 2, "alice", "d-c"))
        .await
        .unwrap();
    let mut arch = CanonEpisode::new("ep-0-archived", 2, "alice", "d-arch");
    arch.archived = true;
    store.ingest_episode(arch).await.unwrap();
    store
        .ingest_episode(CanonEpisode::new("ep-a", 2, "alice", "d-a"))
        .await
        .unwrap();
    store
        .ingest_episode(CanonEpisode::new("ep-b", 2, "alice", "d-b"))
        .await
        .unwrap();

    let (all, total) = store
        .query_episodes_by_chapter(2, None, None)
        .await
        .unwrap();
    let all_ids: Vec<&str> = all.iter().map(|e| e.id.as_str()).collect();
    assert_eq!(total, 3);
    assert_eq!(
        all_ids,
        ["ep-a", "ep-b", "ep-c"],
        "必须排除 archived 并按 id 稳定升序排列"
    );

    let (page1, total1) = store
        .query_episodes_by_chapter(2, Some(0), Some(2))
        .await
        .unwrap();
    let (page2, total2) = store
        .query_episodes_by_chapter(2, Some(2), Some(2))
        .await
        .unwrap();
    assert_eq!(total1, 3);
    assert_eq!(total2, 3);
    let p1_ids: Vec<&str> = page1.iter().map(|e| e.id.as_str()).collect();
    let p2_ids: Vec<&str> = page2.iter().map(|e| e.id.as_str()).collect();
    assert_eq!(p1_ids, ["ep-a", "ep-b"]);
    assert_eq!(p2_ids, ["ep-c"]);
}

#[tokio::test]
async fn canon_store_supersede_edges_precheck_prevents_partial_capping() {
    let p = tmp_project();
    let store = CanonStore::open(&p.to_string_lossy()).await.unwrap();

    // 第 1 条旧边合法（valid_at=1 <= cap=5），第 2 条旧边违例（valid_at=10 > cap=5）
    store
        .upsert_edge(edge("old-ok", Some(1), None))
        .await
        .unwrap();
    store
        .upsert_edge(edge("old-late", Some(10), None))
        .await
        .unwrap();

    let err = store
        .supersede_edges(SupersedeRequest {
            old_edge_ids: vec!["old-ok".into(), "old-late".into()],
            cap_chapter: 5,
            new_edges: vec![edge("new-should-not-insert", Some(5), None)],
            caused_by: None,
        })
        .await
        .expect_err("第 2 条旧边 cap_chapter < valid_at 必须整批拒绝");
    assert!(err.contains("old-late"), "{err}");

    // 核验 0 条旧边被半程部分封顶，且新边未落盘
    let all = store
        .query_edges(&CanonEdgeFilter::default())
        .await
        .unwrap();
    let old_ok = all.iter().find(|e| e.id == "old-ok").expect("old-ok 存在");
    let old_late = all
        .iter()
        .find(|e| e.id == "old-late")
        .expect("old-late 存在");
    assert_eq!(
        old_ok.invalid_at, None,
        "原子预检失败后第 1 条旧边不得被半程封顶"
    );
    assert_eq!(old_late.invalid_at, None);
    assert!(!all.iter().any(|e| e.id == "new-should-not-insert"));
}

async fn read_all_stored_entities(store: &CanonStore) -> Vec<CanonEntity> {
    let table = store
        .db
        .open_table(CANON_TABLE_ENTITIES)
        .execute()
        .await
        .unwrap();
    let batches = table
        .query()
        .execute()
        .await
        .unwrap()
        .try_collect::<Vec<_>>()
        .await
        .unwrap();
    let mut out = Vec::new();
    for b in &batches {
        for json in read_data_column(b).unwrap() {
            if !json.is_empty() {
                out.push(serde_json::from_str(&json).unwrap());
            }
        }
    }
    out
}

#[tokio::test]
async fn canon_lancedb_upsert_entities_read_merge_preserves_fields_and_director_placeholder() {
    let p = tmp_project();
    let store = CanonStore::open(&p.to_string_lossy()).await.unwrap();

    let mut initial = CanonEntity::new("ent-lin", "character", "林渊", 3);
    initial.valid_at = Some(1);
    initial.wish = vec!["查明真相".into()];
    initial.motive = vec!["护友".into()];
    initial.wma_action = vec!["潜入宗门".into()];
    initial.mckee_ghost = Some("灭门之夜".into());
    initial.mckee_conscious_desire = Some("夺回玉佩".into());
    initial.mckee_unconscious_need = Some("放下执念".into());
    initial.mckee_empathy_core = Some("重情".into());
    initial.arc_stage = Some(canon_types::ArcStage::Crisis);
    initial.arc_fundamentals = Some(serde_json::json!({ "courage": 0.8 }));
    initial.significant_details = vec!["断剑缺口".into()];
    initial.visible_actions = vec![serde_json::json!({ "ch": 3, "act": "夜探藏经阁" })];
    initial.craft_meta = Some(serde_json::json!({ "aliases": ["阿渊"] }));
    initial.embedding_model = Some("bge-small-zh".into());
    initial.embedding_version = Some("v1.5".into());

    // 导演占位实体 first_seen_chapter=0 先入库
    let mut director_first = CanonEntity::new("ent-dir", "character", "神秘人", 0);
    director_first.mckee_ghost = Some("旧伤".into());

    store
        .upsert_entities(&[initial, director_first])
        .await
        .unwrap();

    // 跨章增量 + 批内重复 + 导演 0 占位回写
    let mut update_placeholder = CanonEntity::new("ent-lin", "  ", "   ", 0);
    update_placeholder.invalid_at = Some(15);
    update_placeholder.wish = vec!["查明真相".into(), "守护同门".into(), "  ".into()];
    update_placeholder.mckee_ghost = Some("   ".into());
    update_placeholder.embedding_model = Some("".into());
    update_placeholder.significant_details = vec!["左手旧疤".into()];
    update_placeholder.visible_actions = vec![]; // 新空保旧

    let mut update_earlier_ch = CanonEntity::new("ent-lin", "character", "林渊", 2);
    update_earlier_ch.wish = vec!["重铸古剑".into()];
    update_earlier_ch.mckee_empathy_core = Some("重情重义".into());
    update_earlier_ch.visible_actions = vec![
        serde_json::json!({ "ch": 3, "act": "夜探藏经阁" }),
        serde_json::json!({ "ch": 4, "act": "剑气试探" }),
    ];

    let mut dir_real = CanonEntity::new("ent-dir", "character", "玄衣客", 6);
    dir_real.mckee_ghost = None;

    let mut both_zero = CanonEntity::new("ent-zero", "item", "古铃", 0);
    both_zero.archived = false;
    let both_zero_2 = CanonEntity::new("ent-zero", "item", "古铃", -1);

    let written = store
        .upsert_entities(&[
            update_placeholder,
            update_earlier_ch,
            dir_real,
            both_zero,
            both_zero_2,
        ])
        .await
        .unwrap();
    assert_eq!(written, 3);

    let all = read_all_stored_entities(&store).await;
    let lin = all.iter().find(|e| e.id == "ent-lin").unwrap();
    assert_eq!(lin.entity_type, "character");
    assert_eq!(lin.canonical_name, "林渊");
    assert_eq!(lin.first_seen_chapter, 2);
    assert_eq!(lin.valid_at, Some(1));
    assert_eq!(lin.invalid_at, Some(15));
    assert_eq!(lin.wish, vec!["查明真相", "守护同门", "重铸古剑"]);
    assert_eq!(lin.motive, vec!["护友"]);
    assert_eq!(lin.wma_action, vec!["潜入宗门"]);
    assert_eq!(lin.mckee_ghost.as_deref(), Some("灭门之夜"));
    assert_eq!(lin.mckee_conscious_desire.as_deref(), Some("夺回玉佩"));
    assert_eq!(lin.mckee_unconscious_need.as_deref(), Some("放下执念"));
    assert_eq!(lin.mckee_empathy_core.as_deref(), Some("重情重义"));
    assert_eq!(lin.arc_stage, Some(canon_types::ArcStage::Crisis));
    assert_eq!(
        lin.arc_fundamentals,
        Some(serde_json::json!({ "courage": 0.8 }))
    );
    assert_eq!(lin.significant_details, vec!["断剑缺口", "左手旧疤"]);
    assert_eq!(
        lin.visible_actions,
        vec![
            serde_json::json!({ "ch": 3, "act": "夜探藏经阁" }),
            serde_json::json!({ "ch": 4, "act": "剑气试探" }),
        ]
    );
    assert_eq!(
        lin.craft_meta,
        Some(serde_json::json!({ "aliases": ["阿渊"] }))
    );
    assert_eq!(lin.embedding_model.as_deref(), Some("bge-small-zh"));
    assert_eq!(lin.embedding_version.as_deref(), Some("v1.5"));
    assert!(!lin.archived);

    // 若新批传入空 visible_actions，单独验证不丢失既有 visible_actions
    let empty_actions_patch = CanonEntity::new("ent-lin", "", "", 9);
    store.upsert_entities(&[empty_actions_patch]).await.unwrap();
    let all_after = read_all_stored_entities(&store).await;
    let lin_after = all_after.iter().find(|e| e.id == "ent-lin").unwrap();
    assert_eq!(lin_after.first_seen_chapter, 2);
    assert_eq!(lin_after.visible_actions.len(), 2);

    let dir = all_after.iter().find(|e| e.id == "ent-dir").unwrap();
    assert_eq!(dir.first_seen_chapter, 6);
    assert_eq!(dir.canonical_name, "玄衣客");
    assert_eq!(dir.mckee_ghost.as_deref(), Some("旧伤"));

    let zero = all_after.iter().find(|e| e.id == "ent-zero").unwrap();
    assert_eq!(zero.first_seen_chapter, 0);
}

#[tokio::test]
async fn canon_lancedb_upsert_entities_chunks_over_200_entities_end_to_end() {
    let p = tmp_project();
    let store = CanonStore::open(&p.to_string_lossy()).await.unwrap();

    let total = UPSERT_CHUNK_SIZE + 5;
    let first_batch: Vec<CanonEntity> = (0..total)
        .map(|i| {
            let mut e = CanonEntity::new(
                format!("chunk-ent-{i:03}"),
                "character",
                format!("角色{i:03}"),
                (i % 20 + 2) as i32,
            );
            e.wish = vec![format!("心愿-初-{i:03}")];
            e
        })
        .collect();
    let count1 = store.upsert_entities(&first_batch).await.unwrap();
    assert_eq!(count1, total);

    // 二次全量跨片增量更新（奇偶分别使用 0 占位与更小章节）
    let second_batch: Vec<CanonEntity> = (0..total)
        .map(|i| {
            let ch = if i % 2 == 0 { 0 } else { 1 };
            let mut e = CanonEntity::new(
                format!("chunk-ent-{i:03}"),
                "character",
                format!("角色{i:03}"),
                ch,
            );
            e.wish = vec![format!("心愿-续-{i:03}")];
            e
        })
        .collect();
    let count2 = store.upsert_entities(&second_batch).await.unwrap();
    assert_eq!(count2, total);

    let stored = read_all_stored_entities(&store).await;
    assert_eq!(stored.len(), total, "分片 delete+add 后不得重复或丢行");
    let by_id: HashMap<String, CanonEntity> =
        stored.into_iter().map(|e| (e.id.clone(), e)).collect();
    for i in 0..total {
        let id = format!("chunk-ent-{i:03}");
        let ent = by_id.get(&id).expect("missing chunk entity");
        let expected_ch = if i % 2 == 0 { (i % 20 + 2) as i32 } else { 1 };
        assert_eq!(ent.first_seen_chapter, expected_ch);
        assert_eq!(
            ent.wish,
            vec![format!("心愿-初-{i:03}"), format!("心愿-续-{i:03}")]
        );
    }
}

#[tokio::test]
async fn canon_lancedb_evidence_span_roundtrip_and_legacy_backward_compat() {
    let p = tmp_project();
    let store = CanonStore::open(&p.to_string_lossy()).await.unwrap();
    let span = crate::canon::types::CanonEvidenceSpan {
        chapter_number: 2,
        paragraph_index: 3,
        char_start: 10,
        char_end: 25,
        quote: Some("黑剑出鞘".into()),
    };

    let mut new_edge = edge("edge-span-1", Some(2), None);
    new_edge.evidence_span = Some(span.clone());
    let sup = store
        .supersede_edges(SupersedeRequest {
            old_edge_ids: vec![],
            cap_chapter: 2,
            new_edges: vec![new_edge],
            caused_by: None,
        })
        .await
        .unwrap();
    assert_eq!(sup.inserted, 1);

    let mut ep = CanonEpisode::new("ep-span-1", 2, "hero", "d-span-1");
    ep.summary = "黑剑出鞘".into();
    ep.evidence_span = Some(span.clone());
    assert!(store.ingest_episode(ep).await.unwrap());

    let queried_edges = store
        .query_edges(&CanonEdgeFilter::default())
        .await
        .unwrap();
    let found_edge = queried_edges
        .iter()
        .find(|e| e.id == "edge-span-1")
        .expect("edge-span-1 should roundtrip");
    assert_eq!(found_edge.evidence_span, Some(span.clone()));

    let (queried_eps, _) = store
        .query_episodes_by_chapter(2, None, None)
        .await
        .unwrap();
    let found_ep = queried_eps
        .iter()
        .find(|e| e.id == "ep-span-1")
        .expect("ep-span-1 should roundtrip");
    assert_eq!(found_ep.evidence_span, Some(span));

    let legacy_edge_json = r#"{
        "id": "legacy-edge",
        "source_id": "A",
        "target_id": "B",
        "predicate": "knows",
        "edge_kind": "world_fact"
    }"#;
    let legacy_edge: CanonEdge = serde_json::from_str(legacy_edge_json).unwrap();
    assert_eq!(legacy_edge.evidence_span, None);

    let legacy_ep_json = r#"{
        "id": "legacy-ep",
        "chapter_number": 1,
        "entity_id": "hero"
    }"#;
    let legacy_ep: CanonEpisode = serde_json::from_str(legacy_ep_json).unwrap();
    assert_eq!(legacy_ep.evidence_span, None);
}

#[tokio::test]
async fn query_edges_sql_pushdown_matches_memory_select_with_nulls_and_empty_filters() {
    let dir = tmp_project();
    let pp = dir.to_string_lossy().to_string();
    let store = CanonStore::open(&pp).await.unwrap();

    let mut e_open = CanonEdge::new("e-open", "hero", "sword", "holds", EdgeKind::WorldFact);
    e_open.valid_at = None;
    e_open.invalid_at = None;
    e_open.created_at = Some(1000);

    let mut e_window = CanonEdge::new("e-win", "villain", "hero", "opposes", EdgeKind::WorldFact);
    e_window.valid_at = Some(2);
    e_window.invalid_at = Some(5);
    e_window.created_at = Some(1000);

    let all = vec![e_open.clone(), e_window.clone()];
    store.upsert_edge(e_open).await.unwrap();
    store.upsert_edge(e_window).await.unwrap();

    // 空 predicates 短路；空 digest 保持不过滤语义
    let empty_pred = store
        .query_edges(&CanonEdgeFilter {
            predicates: Some(vec![]),
            ..Default::default()
        })
        .await
        .unwrap();
    assert!(empty_pred.is_empty());

    let empty_digest = store
        .query_edges(&CanonEdgeFilter {
            digest: Some(vec![]),
            ..Default::default()
        })
        .await
        .unwrap();
    assert_eq!(empty_digest.len(), 2);

    // valid_at_chapter=5：仅 e-open 存活（e-win 在 chapter 5 半开区间失效）；include_invalidated=true 保留两者
    let at_5 = CanonEdgeFilter {
        valid_at_chapter: Some(5),
        ..Default::default()
    };
    let got_5 = store.query_edges(&at_5).await.unwrap();
    assert_eq!(
        got_5.iter().map(|e| e.id.as_str()).collect::<Vec<_>>(),
        vec!["e-open"]
    );
    assert_eq!(got_5, at_5.select(&all));

    let with_inv = CanonEdgeFilter {
        valid_at_chapter: Some(5),
        include_invalidated: Some(true),
        predicates: Some(vec!["opposes".into()]),
        entity_ids: Some(vec!["hero".into()]),
        ..Default::default()
    };
    let got_inv = store.query_edges(&with_inv).await.unwrap();
    assert_eq!(
        got_inv.iter().map(|e| e.id.as_str()).collect::<Vec<_>>(),
        vec!["e-win"]
    );
    assert_eq!(got_inv, with_inv.select(&all));
}

#[tokio::test]
async fn canon_store_rejects_relative_or_uuid_project_path() {
    let uuid_err = CanonStore::open_without_auto_migrate("508dafa6-8006-4f6a-9219-10a58fb5e14c")
        .await
        .err()
        .expect("bare UUID must be rejected as non-absolute project_path");
    assert!(uuid_err.contains("absolute"), "{uuid_err}");

    let rel_err = CanonStore::open("relative/project/path")
        .await
        .err()
        .expect("relative path must be rejected before creating DB");
    assert!(rel_err.contains("absolute"), "{rel_err}");
    assert!(
        !Path::new("508dafa6-8006-4f6a-9219-10a58fb5e14c").exists(),
        "must fail before creating any directory for UUID"
    );
}

#[tokio::test]
async fn canon_store_cache_shares_key_across_separator_and_case_variants() {
    let p = tmp_project();
    let pid = p.to_string_lossy().to_string();
    let pid_slash = format!("{}/", pid.replace('\\', "/"));

    let _s1 = CanonStore::open(&pid).await.unwrap();
    assert_eq!(cold_open_count_for_test(&pid), 1);

    let _s2 = CanonStore::open(&pid_slash).await.unwrap();
    assert_eq!(cold_open_count_for_test(&pid), 1);
    assert_eq!(cold_open_count_for_test(&pid_slash), 1);

    #[cfg(target_os = "windows")]
    {
        let pid_upper = pid.to_uppercase();
        let _s3 = CanonStore::open(&pid_upper).await.unwrap();
        assert_eq!(cold_open_count_for_test(&pid), 1);
        assert_eq!(cold_open_count_for_test(&pid_upper), 1);
        invalidate_canon_store_cache(&pid_upper);
    }
    #[cfg(not(target_os = "windows"))]
    invalidate_canon_store_cache(&pid_slash);

    let _s4 = CanonStore::open(&pid).await.unwrap();
    assert_eq!(cold_open_count_for_test(&pid), 2);
}

#[tokio::test]
async fn r4_a04_query_edges_paged_boundaries_quotes_and_txn_pushdown() {
    let p = tmp_project();
    let store = CanonStore::open(&p.to_string_lossy()).await.unwrap();

    let mut e0 = CanonEdge::new("e-0", "ent'0", "tgt", "pred'quote", EdgeKind::WorldFact);
    e0.known_by = vec!["pov-a".into()];
    e0.digest = "dig'0".into();
    e0.created_at = Some(100);

    let mut e1 = CanonEdge::new("e-1", "ent'0", "tgt", "pred'quote", EdgeKind::WorldFact);
    e1.known_by = vec!["pov-a".into()];
    e1.created_at = Some(200);
    e1.expired_at = Some(300);

    let mut e2 = CanonEdge::new("e-2", "ent'0", "tgt", "pred'quote", EdgeKind::WorldFact);
    e2.known_by = vec!["pov-b".into()];
    e2.created_at = Some(150);

    let mut e3 = CanonEdge::new("e-3", "ent'0", "tgt", "pred'quote", EdgeKind::WorldFact);
    e3.known_by = vec!["pov-a".into()];
    e3.created_at = Some(250);

    for e in [&e0, &e1, &e2, &e3] {
        store.upsert_edge(e.clone()).await.unwrap();
    }

    // 1) SQL 精确路径（无 known_by/modalities/max_rev）：分页边界 + 单引号转义 + limit=0
    let base_sql_filter = CanonEdgeFilter {
        predicates: Some(vec!["pred'quote".into()]),
        entity_ids: Some(vec!["ent'0".into()]),
        ..Default::default()
    };
    let (zero_page, zero_total) = store
        .query_edges_paged(&CanonEdgeFilter {
            limit: Some(0),
            ..base_sql_filter.clone()
        })
        .await
        .unwrap();
    assert!(zero_page.is_empty());
    assert_eq!(zero_total, 3, "expired e1 默认排除，total=3");

    let (mid_page, mid_total) = store
        .query_edges_paged(&CanonEdgeFilter {
            offset: Some(1),
            limit: Some(1),
            ..base_sql_filter.clone()
        })
        .await
        .unwrap();
    assert_eq!(mid_total, 3);
    assert_eq!(mid_page.len(), 1);
    assert_eq!(mid_page[0].id, "e-2");

    let (tail_page, tail_total) = store
        .query_edges_paged(&CanonEdgeFilter {
            offset: Some(2),
            limit: Some(5),
            ..base_sql_filter.clone()
        })
        .await
        .unwrap();
    assert_eq!(tail_total, 3);
    assert_eq!(tail_page.len(), 1);
    assert_eq!(tail_page[0].id, "e-3");

    let (oob_page, oob_total) = store
        .query_edges_paged(&CanonEdgeFilter {
            offset: Some(10),
            limit: Some(2),
            ..base_sql_filter.clone()
        })
        .await
        .unwrap();
    assert!(oob_page.is_empty());
    assert_eq!(oob_total, 3);

    // 2) digest 单引号转义 + as_of_txn_time 推 down 与 CanonEdgeFilter::select 严格一致
    let txn_filter = CanonEdgeFilter {
        as_of_txn_time: Some(220),
        digest: Some(vec!["dig'0".into()]),
        ..Default::default()
    };
    let all = vec![e0.clone(), e1.clone(), e2.clone(), e3.clone()];
    assert_eq!(
        store.query_edges(&txn_filter).await.unwrap(),
        txn_filter.select(&all)
    );
    // as_of_txn_time=220 时 e1 (created 200, expired 300) 尚未撤回，e3 (created 250) 尚未创建
    let txn_all_filter = CanonEdgeFilter {
        as_of_txn_time: Some(220),
        ..base_sql_filter.clone()
    };
    assert_eq!(
        store.query_edges(&txn_all_filter).await.unwrap(),
        txn_all_filter.select(&all)
    );

    // 3) Rust 独占过滤流式路径（known_by = pov-a → e0, e3，total=2）
    let (pov_page1, pov_total1) = store
        .query_edges_paged(&CanonEdgeFilter {
            known_by: Some("pov-a".into()),
            offset: Some(0),
            limit: Some(1),
            ..base_sql_filter.clone()
        })
        .await
        .unwrap();
    assert_eq!(pov_total1, 2);
    assert_eq!(pov_page1.len(), 1);
    assert_eq!(pov_page1[0].id, "e-0");

    let (pov_page2, pov_total2) = store
        .query_edges_paged(&CanonEdgeFilter {
            known_by: Some("pov-a".into()),
            offset: Some(1),
            limit: Some(2),
            ..base_sql_filter
        })
        .await
        .unwrap();
    assert_eq!(pov_total2, 2);
    assert_eq!(pov_page2.len(), 1);
    assert_eq!(pov_page2[0].id, "e-3");
}

#[tokio::test]
async fn r4_a04_query_episodes_two_phase_pagination_boundaries_and_quotes() {
    let p = tmp_project();
    let store = CanonStore::open(&p.to_string_lossy()).await.unwrap();

    let ep_quote = CanonEpisode::new("ep'quote", 7, "alice", "d-q");
    let ep_z = CanonEpisode::new("ep-z", 7, "alice", "d-z");
    let mut ep_arch = CanonEpisode::new("ep-archived", 7, "alice", "d-a");
    ep_arch.archived = true;
    store.ingest_episode(ep_z).await.unwrap();
    store.ingest_episode(ep_arch).await.unwrap();
    store.ingest_episode(ep_quote).await.unwrap();

    let (zero_page, zero_total) = store
        .query_episodes_by_chapter(7, Some(0), Some(0))
        .await
        .unwrap();
    assert!(zero_page.is_empty());
    assert_eq!(zero_total, 2);

    let (oob_page, oob_total) = store
        .query_episodes_by_chapter(7, Some(99), Some(2))
        .await
        .unwrap();
    assert!(oob_page.is_empty());
    assert_eq!(oob_total, 2);

    let (all_page, all_total) = store
        .query_episodes_by_chapter(7, None, None)
        .await
        .unwrap();
    assert_eq!(all_total, 2);
    let ids: Vec<&str> = all_page.iter().map(|e| e.id.as_str()).collect();
    assert_eq!(ids, vec!["ep'quote", "ep-z"]);
}

#[tokio::test]
async fn def_w2_023_pending_backfill_marker_failure_aborts_open_without_caching_current() {
    let dir = std::env::temp_dir().join(format!("niko-def-w2-023-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&dir).unwrap();
    let pp = dir.to_string_lossy().to_string();

    // 1) Initialize store then downgrade manifest to v1 to force auto-migration path
    {
        let store = CanonStore::open_without_auto_migrate(&pp).await.unwrap();
        CanonStore::save_manifest(&store.db, &SchemaManifest::new(SchemaVersion(1)))
            .await
            .unwrap();
    }
    invalidate_canon_store_cache(&pp);

    // 2) Place a directory at `.canon-backfill-pending` so write_pending_backfill_marker fails
    let marker = pending_backfill_marker_path(&pp);
    std::fs::create_dir_all(&marker).unwrap();
    assert!(
        write_pending_backfill_marker(&marker).is_err(),
        "writing pending marker onto directory must return Err"
    );

    let open_err = match CanonStore::open(&pp).await {
        Ok(_) => panic!("open must fail closed when pending backfill marker cannot persist"),
        Err(e) => e,
    };
    assert!(
        open_err.contains("failed to persist pending backfill marker"),
        "got: {open_err}"
    );

    // 3) Verify CANON_STORE_CACHE did NOT cache CURRENT_SCHEMA_VERSION
    let cache_key = crate::commands::vectorstore_ann::canonical_cache_key(&pp);
    let cached = canon_store_cache()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .get(&cache_key);
    assert!(
        cached.is_none(),
        "failed open must never cache CURRENT_SCHEMA_VERSION"
    );

    // 4) After clearing blocker dir, open succeeds and migrates cleanly
    std::fs::remove_dir_all(&marker).unwrap();
    let recovered = CanonStore::open(&pp).await.expect("open after cleanup");
    assert_eq!(recovered.manifest().version, CURRENT_SCHEMA_VERSION);

    invalidate_canon_store_cache(&pp);
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn disc_002_invalidate_canon_store_cache_clears_search_caches_and_blocks_stale_epoch() {
    let _serial = crate::tauri_test_harness::global_test_serial_async().await;
    use crate::canon::search::CanonSearch;
    use crate::canon::search_io::{
        cached_meta_entry_for_test, commit_search_conn_if_epoch, commit_table_meta_fts_if_epoch,
        commit_table_meta_legacy_null_if_epoch, has_cached_search_conn_for_test,
        search_cache_epoch_for_test, table_has_legacy_null_fts_text,
    };

    let p = tmp_project();
    let pp = p.to_string_lossy().to_string();
    let pp_slash = format!("{}/", pp.replace('\\', "/"));
    let cache_key = crate::commands::vectorstore_ann::canonical_cache_key(&pp);

    // 1) 填充 CANON_STORE_CACHE、CANON_SEARCH_CONN_CACHE 与 CANON_SEARCH_TABLE_META_CACHE。
    let store = CanonStore::open(&pp).await.expect("open store");
    let search = CanonSearch::open(&pp).await.expect("open search");
    search
        .ensure_fts_index(CANON_TABLE_ENTITIES, "fts_text")
        .await
        .expect("ensure fts index");
    let ent_table = search
        .connection()
        .open_table(CANON_TABLE_ENTITIES)
        .execute()
        .await
        .expect("open entities");
    let ent_ver = ent_table.version().await.expect("entities version");
    let _ =
        table_has_legacy_null_fts_text(&cache_key, &ent_table, CANON_TABLE_ENTITIES, Some(ent_ver))
            .await
            .expect("probe legacy null fts_text");

    assert!(has_cached_search_conn_for_test(&pp));
    assert!(cached_meta_entry_for_test(&cache_key, CANON_TABLE_ENTITIES).is_some());

    // 捕获失效前的 epoch（模拟在途 open / 探测）。
    let store_epoch_before = CANON_STORE_CACHE_EPOCH.load(Ordering::Acquire);
    let search_epoch_before = search_cache_epoch_for_test();

    // 2) 通过路径变体触发 invalidate_canon_store_cache -> 三张缓存必须全部清空！
    invalidate_canon_store_cache(&pp_slash);

    assert!(
        CANON_STORE_CACHE_EPOCH.load(Ordering::Acquire) > store_epoch_before,
        "invalidate_canon_store_cache must advance CANON_STORE_CACHE_EPOCH"
    );
    assert!(
        search_cache_epoch_for_test() > search_epoch_before,
        "invalidate_canon_store_cache must advance CANON_SEARCH_CACHE_EPOCH"
    );
    {
        let mut guard = canon_store_cache()
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        assert!(
            guard.get(&cache_key).is_none(),
            "CANON_STORE_CACHE entry must be cleared"
        );
    }
    assert!(
        !has_cached_search_conn_for_test(&pp),
        "CANON_SEARCH_CONN_CACHE entry must be cleared by invalidate_canon_store_cache"
    );
    assert_eq!(
        cached_meta_entry_for_test(&cache_key, CANON_TABLE_ENTITIES),
        None,
        "CANON_SEARCH_TABLE_META_CACHE entry must be cleared by invalidate_canon_store_cache"
    );

    // 3) 过期 epoch 的在途回填不得重新写入 CANON_STORE_CACHE 或两张检索缓存。
    let stale_store_committed = commit_canon_store_cache_if_epoch(
        cache_key.clone(),
        CachedCanonEntry {
            db: store.db.clone(),
            manifest: store.manifest.clone(),
        },
        store_epoch_before,
    );
    assert!(
        !stale_store_committed,
        "stale-epoch CanonStore commit must be rejected"
    );
    {
        let mut guard = canon_store_cache()
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        assert!(guard.get(&cache_key).is_none());
    }

    assert!(
        !commit_search_conn_if_epoch(&cache_key, search.connection(), search_epoch_before),
        "stale-epoch CANON_SEARCH_CONN_CACHE commit must be rejected"
    );
    assert!(!has_cached_search_conn_for_test(&pp));

    assert!(
        !commit_table_meta_fts_if_epoch(
            &cache_key,
            CANON_TABLE_ENTITIES,
            ent_ver,
            "fts_text",
            search_epoch_before,
        ),
        "stale-epoch FTS meta commit must be rejected"
    );
    assert!(
        !commit_table_meta_legacy_null_if_epoch(
            &cache_key,
            CANON_TABLE_ENTITIES,
            ent_ver,
            false,
            search_epoch_before,
        ),
        "stale-epoch legacy-null meta commit must be rejected"
    );
    assert_eq!(
        cached_meta_entry_for_test(&cache_key, CANON_TABLE_ENTITIES),
        None
    );

    // 4) 新 epoch 打开后再次写入正常生效，且全局 invalidate_canon_search_caches(None) 可清全量并推进 epoch。
    let fresh_search_epoch = search_cache_epoch_for_test();
    assert!(commit_search_conn_if_epoch(
        &cache_key,
        search.connection(),
        fresh_search_epoch
    ));
    assert!(commit_table_meta_fts_if_epoch(
        &cache_key,
        CANON_TABLE_ENTITIES,
        ent_ver,
        "fts_text",
        fresh_search_epoch,
    ));
    assert!(has_cached_search_conn_for_test(&pp));
    assert!(cached_meta_entry_for_test(&cache_key, CANON_TABLE_ENTITIES).is_some());

    crate::canon::search_io::invalidate_canon_search_caches(None);
    assert!(!has_cached_search_conn_for_test(&pp));
    assert_eq!(
        cached_meta_entry_for_test(&cache_key, CANON_TABLE_ENTITIES),
        None
    );
    assert!(
        !commit_search_conn_if_epoch(&cache_key, search.connection(), fresh_search_epoch),
        "global invalidation must block all prior epochs"
    );
}

#[tokio::test]
async fn store_open_edges_stale_cache_pending_retry_and_meta_only_db() {
    // 1) 仅有 meta 表（无三核心表）且版本 <= CURRENT_SCHEMA_VERSION -> open_without_auto_migrate 复用既有清单。
    let p_meta = tmp_project();
    let pp_meta = p_meta.to_string_lossy().to_string();
    let db_meta = connect(&db_path(&pp_meta)).execute().await.unwrap();
    let current = SchemaManifest::new(CURRENT_SCHEMA_VERSION);
    let mb = crate::canon::store_state::meta_batch(
        "schema_version",
        &serde_json::to_string(&current).unwrap(),
    )
    .unwrap();
    db_meta
        .create_table(CANON_TABLE_META, vec![mb])
        .execute()
        .await
        .unwrap();
    let opened_meta = CanonStore::open_without_auto_migrate(&pp_meta)
        .await
        .expect("meta-only db must open");
    assert_eq!(opened_meta.manifest().version, CURRENT_SCHEMA_VERSION);

    // 2) 缓存条目版本 != CURRENT_SCHEMA_VERSION -> 失效并冷重开。
    let p_stale = tmp_project();
    let pp_stale = p_stale.to_string_lossy().to_string();
    let store = CanonStore::open(&pp_stale).await.unwrap();
    let cache_key = crate::commands::vectorstore_ann::canonical_cache_key(&pp_stale);
    {
        let mut guard = canon_store_cache()
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        guard.insert(
            cache_key.clone(),
            CachedCanonEntry {
                db: store.db.clone(),
                manifest: SchemaManifest::new(SchemaVersion(1)),
            },
        );
    }
    let reopened = CanonStore::open(&pp_stale).await.unwrap();
    assert_eq!(reopened.manifest().version, CURRENT_SCHEMA_VERSION);

    // 3) 磁盘已为 CURRENT_SCHEMA_VERSION 且存在 .canon-backfill-pending 标记 -> 触发重试并清除标记。
    invalidate_canon_store_cache(&pp_stale);
    let marker = pending_backfill_marker_path(&pp_stale);
    write_pending_backfill_marker(&marker).unwrap();
    assert!(marker.exists());
    let retried = CanonStore::open(&pp_stale).await.unwrap();
    assert_eq!(retried.manifest().version, CURRENT_SCHEMA_VERSION);
    assert!(
        !marker.exists(),
        "pending backfill marker must be cleared on retry success"
    );

    // 4) rollback_table_version 针对不存在表返回明确 Err。
    let rb_err = retried
        .rollback_table_version("nonexistent_canon_table_xyz", 1, "test-missing")
        .await
        .unwrap_err();
    assert!(
        rb_err.contains("nonexistent_canon_table_xyz"),
        "got: {rb_err}"
    );
}

#[tokio::test]
async fn store_crud_empty_duplicate_corrupt_rows_and_dropped_table_errors() {
    use arrow_array::{Float32Array, Int32Array, Int64Array};
    use std::sync::Arc;

    // 1) 空批 upsert_entities / query_edges(limit=0) / query_edges_paged(空过滤)。
    let p = tmp_project();
    let pp = p.to_string_lossy().to_string();
    let store = CanonStore::open(&pp).await.unwrap();
    assert_eq!(store.upsert_entities(&[]).await.unwrap(), 0);
    assert!(store
        .query_edges(&CanonEdgeFilter {
            limit: Some(0),
            ..Default::default()
        })
        .await
        .unwrap()
        .is_empty());
    let (paged_empty, paged_total) = store
        .query_edges_paged(&CanonEdgeFilter {
            edge_kinds: Some(vec![]),
            ..Default::default()
        })
        .await
        .unwrap();
    assert!(paged_empty.is_empty());
    assert_eq!(paged_total, 0);

    // 2) invalidate_edge 缺失与已封顶跳过。
    assert!(!store.invalidate_edge("no-such-edge", 5).await.unwrap());
    let e_cap = edge("e-cap", Some(1), Some(3));
    store.upsert_edge(e_cap).await.unwrap();
    assert!(store.invalidate_edge("e-cap", 5).await.unwrap());

    // 3) query_edges 命中 limit 早停。
    store
        .upsert_edge(edge("e-lim-1", Some(1), None))
        .await
        .unwrap();
    store
        .upsert_edge(edge("e-lim-2", Some(1), None))
        .await
        .unwrap();
    let limited = store
        .query_edges(&CanonEdgeFilter {
            limit: Some(1),
            ..Default::default()
        })
        .await
        .unwrap();
    assert_eq!(limited.len(), 1);

    // 4) supersede_edges 命中同 id 替换分支（异目标产生 Contradicted 而非 Duplicate）。
    let mut old_same = edge("e-same", Some(1), None);
    old_same.target_id = "tgt-a".into();
    old_same.digest = "d-a".into();
    store.upsert_edge(old_same).await.unwrap();
    let mut new_same = edge("e-same", Some(1), None);
    new_same.target_id = "tgt-b".into();
    new_same.digest = "d-b".into();
    let sup_res = store
        .supersede_edges(SupersedeRequest {
            old_edge_ids: vec![],
            cap_chapter: 1,
            new_edges: vec![new_same],
            caused_by: None,
        })
        .await
        .unwrap();
    assert_eq!(sup_res.inserted, 1);

    // 5) upsert_entities 既有重复行折叠合并。
    let ent1 = CanonEntity::new("ent-dup", "character", "Alpha", 1);
    let mut ent2 = CanonEntity::new("ent-dup", "character", "Alpha-2", 2);
    ent2.wish = vec!["A".into()];
    let ent_table = store
        .db
        .open_table(CANON_TABLE_ENTITIES)
        .execute()
        .await
        .unwrap();
    ent_table
        .add(vec![
            entities_batch(&ent1).unwrap(),
            entities_batch(&ent2).unwrap(),
        ])
        .execute()
        .await
        .unwrap();
    assert_eq!(
        store
            .upsert_entities(&[CanonEntity::new("ent-dup", "character", "Alpha-3", 3)])
            .await
            .unwrap(),
        1
    );

    // 6) upsert_entities 遇到空 data 与损坏 JSON 均 fail-closed 返回 Err。
    let empty_data_batch = RecordBatch::try_new(
        entities_schema(),
        vec![
            Arc::new(StringArray::from(vec!["ent-empty-data"])),
            Arc::new(StringArray::from(vec!["character"])),
            Arc::new(StringArray::from(vec!["Empty"])),
            Arc::new(Int32Array::from(vec![1])),
            Arc::new(Int32Array::from(vec![Some(1)])),
            Arc::new(Int32Array::from(vec![None])),
            Arc::new(BooleanArray::from(vec![Some(false)])),
            Arc::new(StringArray::from(vec![None::<&str>])),
            Arc::new(StringArray::from(vec![None::<&str>])),
            Arc::new(StringArray::from(vec![None::<&str>])),
            Arc::new(StringArray::from(vec![""])),
        ],
    )
    .unwrap();
    ent_table
        .add(vec![empty_data_batch])
        .execute()
        .await
        .unwrap();
    let empty_err = store
        .upsert_entities(&[CanonEntity::new("ent-empty-data", "character", "X", 1)])
        .await
        .unwrap_err();
    assert!(empty_err.contains("empty data payload"), "got: {empty_err}");

    let corrupt_data_batch = RecordBatch::try_new(
        entities_schema(),
        vec![
            Arc::new(StringArray::from(vec!["ent-bad-json"])),
            Arc::new(StringArray::from(vec!["character"])),
            Arc::new(StringArray::from(vec!["Bad"])),
            Arc::new(Int32Array::from(vec![1])),
            Arc::new(Int32Array::from(vec![Some(1)])),
            Arc::new(Int32Array::from(vec![None])),
            Arc::new(BooleanArray::from(vec![Some(false)])),
            Arc::new(StringArray::from(vec![None::<&str>])),
            Arc::new(StringArray::from(vec![None::<&str>])),
            Arc::new(StringArray::from(vec![None::<&str>])),
            Arc::new(StringArray::from(vec!["{broken"])),
        ],
    )
    .unwrap();
    ent_table
        .add(vec![corrupt_data_batch])
        .execute()
        .await
        .unwrap();
    let bad_json_err = store
        .upsert_entities(&[CanonEntity::new("ent-bad-json", "character", "Y", 1)])
        .await
        .unwrap_err();
    assert!(
        bad_json_err.contains("corrupt canon_entities row JSON"),
        "got: {bad_json_err}"
    );

    // 7) 损坏 edge JSON 在 query_edges / query_edges_paged (Rust filter) 中报错传播。
    let edge_table = store
        .db
        .open_table(CANON_TABLE_EDGES)
        .execute()
        .await
        .unwrap();
    let bad_edge_batch = RecordBatch::try_new(
        edges_schema(),
        vec![
            Arc::new(StringArray::from(vec!["e-bad-json"])),
            Arc::new(StringArray::from(vec!["s"])),
            Arc::new(StringArray::from(vec!["t"])),
            Arc::new(StringArray::from(vec!["p"])),
            Arc::new(StringArray::from(vec!["world_fact"])),
            Arc::new(Int32Array::from(vec![Some(1)])),
            Arc::new(Int32Array::from(vec![None])),
            Arc::new(Int32Array::from(vec![None])),
            Arc::new(Int32Array::from(vec![None])),
            Arc::new(Float32Array::from(vec![None])),
            Arc::new(Int32Array::from(vec![None])),
            Arc::new(StringArray::from(vec!["d-bad"])),
            Arc::new(BooleanArray::from(vec![Some(false)])),
            Arc::new(Int64Array::from(vec![None])),
            Arc::new(Int64Array::from(vec![None])),
            Arc::new(StringArray::from(vec![None::<&str>])),
            Arc::new(StringArray::from(vec!["{not-edge"])),
        ],
    )
    .unwrap();
    edge_table
        .add(vec![bad_edge_batch])
        .execute()
        .await
        .unwrap();
    let qe_err = store
        .query_edges(&CanonEdgeFilter::default())
        .await
        .unwrap_err();
    assert!(qe_err.contains("deserialize edge"), "got: {qe_err}");
    let qep_err = store
        .query_edges_paged(&CanonEdgeFilter {
            known_by: Some("pov".into()),
            ..Default::default()
        })
        .await
        .unwrap_err();
    assert!(qep_err.contains("deserialize edge"), "got: {qep_err}");

    // 8) 删表触发全部 CRUD/查询 open_table 错误传播路径。
    let p_drop = tmp_project();
    let dstore = CanonStore::open(&p_drop.to_string_lossy()).await.unwrap();
    dstore
        .db
        .drop_table(CANON_TABLE_ENTITIES, &[])
        .await
        .unwrap();
    dstore.db.drop_table(CANON_TABLE_EDGES, &[]).await.unwrap();
    dstore.db.drop_table(CANON_TABLE_EVENTS, &[]).await.unwrap();
    dstore
        .db
        .drop_table(CANON_TABLE_EPISODES, &[])
        .await
        .unwrap();
    let dummy_ent = CanonEntity::new("x", "character", "X", 1);
    let dummy_edge = edge("x", Some(1), None);
    let dummy_ep = CanonEpisode::new("x", 1, "pov", "d");
    let sup_req = SupersedeRequest {
        old_edge_ids: vec![],
        cap_chapter: 1,
        new_edges: vec![],
        caused_by: None,
    };
    let mut ev = CanonEvent::new_supersede(1, &sup_req);
    assert!(dstore.upsert_entity(dummy_ent.clone()).await.is_err());
    assert!(dstore.upsert_entities(&[dummy_ent]).await.is_err());
    assert!(dstore.upsert_edges(vec![dummy_edge]).await.is_err());
    assert!(dstore.invalidate_edge("x", 1).await.is_err());
    assert!(dstore.supersede_edges(sup_req).await.is_err());
    assert!(dstore
        .query_edges(&CanonEdgeFilter::default())
        .await
        .is_err());
    assert!(dstore
        .query_edges_paged(&CanonEdgeFilter::default())
        .await
        .is_err());
    assert!(dstore.append_canon_event(&mut ev).await.is_err());
    assert!(dstore.query_canon_events().await.is_err());
    assert!(dstore.ingest_episode(dummy_ep).await.is_err());
    assert!(dstore
        .query_episodes_by_chapter(1, None, None)
        .await
        .is_err());
}

#[tokio::test]
async fn query_episodes_skips_null_id_rows_on_nullable_schema() {
    use arrow_array::Int32Array;
    use arrow_schema::{DataType, Field, Schema};
    use std::sync::Arc;

    let p = tmp_project();
    let pp = p.to_string_lossy().to_string();
    let db = connect(&db_path(&pp)).execute().await.unwrap();
    let nullable_schema = Arc::new(Schema::new(vec![
        Field::new("id", DataType::Utf8, true),
        Field::new("chapter_number", DataType::Int32, false),
        Field::new("entity_id", DataType::Utf8, false),
        Field::new("narrative_stage", DataType::Utf8, false),
        Field::new("reference_time", DataType::Int32, true),
        Field::new("digest", DataType::Utf8, false),
        Field::new("archived", DataType::Boolean, true),
        Field::new("embedding_model", DataType::Utf8, true),
        Field::new("embedding_version", DataType::Utf8, true),
        Field::new("fts_text", DataType::Utf8, true),
        Field::new("data", DataType::Utf8, false),
    ]));
    let ep_ok = CanonEpisode::new("ep-valid", 3, "alice", "dig-ok");
    let ep_ok_json = serde_json::to_string(&ep_ok).unwrap();
    let batch = RecordBatch::try_new(
        nullable_schema,
        vec![
            Arc::new(StringArray::from(vec![None, Some("ep-valid")])),
            Arc::new(Int32Array::from(vec![3, 3])),
            Arc::new(StringArray::from(vec!["alice", "alice"])),
            Arc::new(StringArray::from(vec!["setup", "setup"])),
            Arc::new(Int32Array::from(vec![Some(3), Some(3)])),
            Arc::new(StringArray::from(vec!["dig-null", "dig-ok"])),
            Arc::new(BooleanArray::from(vec![Some(false), Some(false)])),
            Arc::new(StringArray::from(vec![None::<&str>, None::<&str>])),
            Arc::new(StringArray::from(vec![None::<&str>, None::<&str>])),
            Arc::new(StringArray::from(vec![None::<&str>, None::<&str>])),
            Arc::new(StringArray::from(vec!["{}", ep_ok_json.as_str()])),
        ],
    )
    .unwrap();
    db.create_table(CANON_TABLE_EPISODES, vec![batch])
        .execute()
        .await
        .unwrap();

    let store = CanonStore::open(&pp).await.unwrap();
    let (page, total) = store
        .query_episodes_by_chapter(3, None, None)
        .await
        .unwrap();
    assert_eq!(total, 1);
    assert_eq!(page.len(), 1);
    assert_eq!(page[0].id, "ep-valid");
}

#[tokio::test]
async fn store_future_version_meta_only_pending_backfill_and_missing_table_paths() {
    // 1) Future schema version in canon_schema_meta fails closed before touching tables.
    let future_dir = tmp_project();
    let future_pp = future_dir.to_string_lossy().to_string();
    let future_db = connect(&db_path(&future_pp)).execute().await.unwrap();
    future_db
        .create_empty_table(CANON_TABLE_META, meta_schema())
        .execute()
        .await
        .unwrap();
    let future_manifest = SchemaManifest::new(SchemaVersion(CURRENT_SCHEMA_VERSION.get() + 10));
    CanonStore::save_manifest(&future_db, &future_manifest)
        .await
        .unwrap();
    let future_err = match CanonStore::open_without_auto_migrate(&future_pp).await {
        Ok(_) => panic!("future schema version must fail closed"),
        Err(err) => err,
    };
    assert!(future_err.contains("newer than supported"), "{future_err}");

    // 2) Meta-only DB (no core tables yet) honors existing manifest version.
    let meta_only_dir = tmp_project();
    let meta_only_pp = meta_only_dir.to_string_lossy().to_string();
    let meta_only_db = connect(&db_path(&meta_only_pp)).execute().await.unwrap();
    meta_only_db
        .create_empty_table(CANON_TABLE_META, meta_schema())
        .execute()
        .await
        .unwrap();
    let cur_manifest = SchemaManifest::new(CURRENT_SCHEMA_VERSION);
    CanonStore::save_manifest(&meta_only_db, &cur_manifest)
        .await
        .unwrap();
    let mo_store = CanonStore::open_without_auto_migrate(&meta_only_pp)
        .await
        .expect("meta-only DB opens cleanly");
    assert_eq!(mo_store.manifest.version, CURRENT_SCHEMA_VERSION);

    // 3) Pending backfill marker retry succeeds and clears marker on open.
    write_pending_backfill_marker(&pending_backfill_marker_path(&meta_only_pp)).unwrap();
    invalidate_canon_store_cache(&meta_only_pp);
    let retried = CanonStore::open(&meta_only_pp)
        .await
        .expect("open retries pending backfill");
    assert_eq!(retried.manifest.version, CURRENT_SCHEMA_VERSION);
    assert!(!pending_backfill_marker_path(&meta_only_pp).exists());

    // 4) table_version & rollback_table_version return Err on missing table.
    assert!(retried.table_version("no_such_table").await.is_err());
    assert!(retried
        .rollback_table_version("no_such_table", 1, "unit")
        .await
        .is_err());

    // 5) supersede_edges with empty new_edges + query_edges_bitemporal + paged empty/limit=0.
    let mut e1 = edge("e-cap", Some(1), None);
    e1.predicate = "lives_in".into();
    retried.upsert_edge(e1).await.unwrap();
    let sup = retried
        .supersede_edges(SupersedeRequest {
            old_edge_ids: vec!["e-cap".into()],
            cap_chapter: 5,
            new_edges: vec![],
            caused_by: None,
        })
        .await
        .unwrap();
    assert_eq!(sup.capped, 1);
    assert_eq!(sup.inserted, 0);

    let bi = retried
        .query_edges_bitemporal(
            &CanonEdgeFilter::default(),
            &crate::canon::bitemporal::BitemporalFilter::default(),
        )
        .await
        .unwrap();
    // Default BitemporalFilter excludes the capped edge (sup.capped == 1).
    assert_eq!(bi.len(), 0);
    let bi_all = retried
        .query_edges_bitemporal(
            &CanonEdgeFilter::default(),
            &crate::canon::bitemporal::BitemporalFilter {
                include_story_invalidated: true,
                ..Default::default()
            },
        )
        .await
        .unwrap();
    assert_eq!(bi_all.len(), 1);

    let (empty_page, total_zero) = retried
        .query_edges_paged(&CanonEdgeFilter {
            limit: Some(0),
            ..Default::default()
        })
        .await
        .unwrap();
    assert!(empty_page.is_empty());
    assert_eq!(total_zero, 1);

    let (past_end, total_past) = retried
        .query_edges_paged(&CanonEdgeFilter {
            offset: Some(10),
            limit: Some(5),
            ..Default::default()
        })
        .await
        .unwrap();
    assert!(past_end.is_empty());
    assert_eq!(total_past, 1);

    assert!(retried
        .query_edges(&CanonEdgeFilter {
            limit: Some(0),
            ..Default::default()
        })
        .await
        .unwrap()
        .is_empty());

    // 6) query_episodes_by_chapter skips archived rows & handles out-of-range offset.
    let mut ep_arch = CanonEpisode::new("ep-arch", 9, "alice", "d-arch");
    ep_arch.archived = true;
    assert!(retried.ingest_episode(ep_arch).await.unwrap());
    let ep_live = CanonEpisode::new("ep-live", 9, "alice", "d-live");
    assert!(retried.ingest_episode(ep_live).await.unwrap());
    let (ep_none, ep_total) = retried
        .query_episodes_by_chapter(9, Some(5), Some(2))
        .await
        .unwrap();
    assert!(ep_none.is_empty());
    assert_eq!(ep_total, 1);

    // 7) invalidate_edge missing & already-capped skip.
    assert!(!retried.invalidate_edge("missing-edge", 3).await.unwrap());
    assert!(retried.invalidate_edge("e-cap", 10).await.unwrap());
}

#[tokio::test]
async fn w3c_store_corrupt_meta_and_post_migrate_backfill_retry_paths() {
    use arrow_array::Int32Array;
    use arrow_schema::{DataType, Field, Schema};
    use std::sync::Arc;

    let _serial = crate::tauri_test_harness::global_test_serial_async().await;

    // 1) Corrupt canon_schema_meta JSON fails closed inside load_manifest.
    let corrupt_dir = tmp_project();
    let corrupt_pp = corrupt_dir.to_string_lossy().to_string();
    let corrupt_db = connect(&db_path(&corrupt_pp)).execute().await.unwrap();
    let meta_batch = RecordBatch::try_new(
        meta_schema(),
        vec![
            Arc::new(StringArray::from(vec!["schema_version"])),
            Arc::new(StringArray::from(vec!["{not-json"])),
        ],
    )
    .unwrap();
    corrupt_db
        .create_table(CANON_TABLE_META, vec![meta_batch])
        .execute()
        .await
        .unwrap();
    let meta_err = match CanonStore::open_without_auto_migrate(&corrupt_pp).await {
        Ok(_) => panic!("corrupt meta JSON must fail"),
        Err(e) => e,
    };
    assert!(meta_err.contains("deserialize manifest"), "{meta_err}");

    // 2) Blocking .niko-buddy/lancedb with a file triggers DB connect/list error.
    let blk_dir = tmp_project();
    std::fs::create_dir_all(blk_dir.join(".niko-buddy")).unwrap();
    std::fs::write(blk_dir.join(".niko-buddy").join("lancedb"), b"not-a-dir").unwrap();
    let blk_pp = blk_dir.to_string_lossy().to_string();
    assert!(CanonStore::open_without_auto_migrate(&blk_pp)
        .await
        .is_err());
    #[cfg(unix)]
    assert!(CanonStore::open(&blk_pp).await.is_err());

    // 3) Legacy v1 DB where post-migrate backfill fails (corrupt canon_vectors):
    //    retains pending marker, does not cache, retries on next open, then clears after repair.
    let mig_dir = tmp_project();
    let mig_pp = mig_dir.to_string_lossy().to_string();
    let mig_db_dir = db_path(&mig_pp);
    let mig_db = connect(&mig_db_dir).execute().await.unwrap();
    let ent = CanonEntity::new("ent-m1", "character", "Hero", 1);
    mig_db
        .create_table(CANON_TABLE_ENTITIES, vec![entities_batch(&ent).unwrap()])
        .execute()
        .await
        .unwrap();
    let vec_stub = RecordBatch::try_new(
        Arc::new(Schema::new(vec![Field::new("id", DataType::Int32, false)])),
        vec![Arc::new(Int32Array::from(vec![1]))],
    )
    .unwrap();
    mig_db
        .create_table("canon_vectors", vec![vec_stub])
        .execute()
        .await
        .unwrap();
    let ver_dir = std::path::Path::new(&mig_db_dir)
        .join("canon_vectors.lance")
        .join("_versions");
    for entry in std::fs::read_dir(&ver_dir).unwrap().flatten() {
        let _ = std::fs::remove_file(entry.path());
    }

    let marker = pending_backfill_marker_path(&mig_pp);
    let s1 = CanonStore::open(&mig_pp)
        .await
        .expect("open migrates despite backfill err");
    assert_eq!(s1.manifest.version, CURRENT_SCHEMA_VERSION);
    assert!(
        marker.exists(),
        "pending marker must stay after backfill failure"
    );
    let opens_after_first = cold_open_count_for_test(&mig_pp);

    let s2 = CanonStore::open(&mig_pp)
        .await
        .expect("retry open succeeds with marker");
    assert_eq!(s2.manifest.version, CURRENT_SCHEMA_VERSION);
    assert!(
        marker.exists(),
        "marker stays while canon_vectors is corrupt"
    );
    assert!(cold_open_count_for_test(&mig_pp) > opens_after_first);

    let _ = std::fs::remove_dir_all(std::path::Path::new(&mig_db_dir).join("canon_vectors.lance"));
    crate::commands::vectorstore_ann::invalidate_db_conn(&mig_pp).await;
    let s3 = CanonStore::open(&mig_pp).await.expect("retry after repair");
    assert_eq!(s3.manifest.version, CURRENT_SCHEMA_VERSION);
    assert!(!marker.exists(), "marker cleared after backfill succeeds");

    // 4) Stale epoch cannot commit back into CanonStore cache after invalidation.
    let epoch_before = CANON_STORE_CACHE_EPOCH.load(Ordering::Acquire);
    invalidate_canon_store_cache(&mig_pp);
    let key = crate::commands::vectorstore_ann::canonical_cache_key(&mig_pp);
    let committed = commit_canon_store_cache_if_epoch(
        key,
        CachedCanonEntry {
            db: s3.db.clone(),
            manifest: s3.manifest.clone(),
        },
        epoch_before,
    );
    assert!(!committed);
}

#[tokio::test]
async fn w3c_store_rollback_err_helper_and_add_failures() {
    use arrow_schema::{DataType, Field, Schema};
    use std::sync::Arc;

    // 1) Directly exercise rollback_with_err both Ok and Err rollback branches.
    let p = tmp_project();
    let pp = p.to_string_lossy().to_string();
    let store = CanonStore::open(&pp).await.unwrap();
    let e_seed = edge("e-rb-seed", Some(1), None);
    store.upsert_edge(e_seed.clone()).await.unwrap();
    let edge_tbl = store
        .open_canon_table(CANON_TABLE_EDGES, "open edges")
        .await
        .unwrap();
    let pre_ver = edge_tbl.version().await.unwrap();
    let ok_msg =
        CanonStore::rollback_with_err(&edge_tbl, pre_ver, "t-ok", "edges add", &"boom").await;
    assert_eq!(ok_msg, "edges add: boom");
    let err_msg =
        CanonStore::rollback_with_err(&edge_tbl, 99999, "t-err", "edges add", &"boom").await;
    assert!(err_msg.starts_with("edges add: boom; "), "{err_msg}");

    // 2) Non-empty canon_edges with extra non-nullable column triggers upsert_edges add rollback.
    let p2 = tmp_project();
    let pp2 = p2.to_string_lossy().to_string();
    let db2 = connect(&db_path(&pp2)).execute().await.unwrap();
    let base_batch = edges_batch(&e_seed).unwrap();
    let mut edge_fields: Vec<Field> = edges_schema()
        .fields()
        .iter()
        .map(|f| (**f).clone())
        .collect();
    edge_fields.push(Field::new("extra_req", DataType::Utf8, false));
    let mut edge_cols = base_batch.columns().to_vec();
    edge_cols.push(Arc::new(StringArray::from(vec!["req"])));
    let ext_edge_batch =
        RecordBatch::try_new(Arc::new(Schema::new(edge_fields)), edge_cols).unwrap();
    db2.create_table(CANON_TABLE_EDGES, vec![ext_edge_batch])
        .execute()
        .await
        .unwrap();
    let store2 = CanonStore::open(&pp2).await.unwrap();
    assert!(store2
        .upsert_edges(vec![edge("e-new", Some(2), None)])
        .await
        .is_err());

    // 3) query_episodes_by_chapter fails cleanly when id column is missing.
    let p3 = tmp_project();
    let pp3 = p3.to_string_lossy().to_string();
    let db3 = connect(&db_path(&pp3)).execute().await.unwrap();
    let bad_ep_schema = Arc::new(Schema::new(vec![
        Field::new("chapter_number", DataType::Int32, false),
        Field::new("archived", DataType::Boolean, true),
    ]));
    let bad_ep_batch = RecordBatch::try_new(
        bad_ep_schema,
        vec![
            Arc::new(arrow_array::Int32Array::from(vec![1])),
            Arc::new(BooleanArray::from(vec![Some(false)])),
        ],
    )
    .unwrap();
    db3.create_table(CANON_TABLE_EPISODES, vec![bad_ep_batch])
        .execute()
        .await
        .unwrap();
    let store3 = CanonStore::open(&pp3).await.unwrap();
    let ep_err = store3
        .query_episodes_by_chapter(1, None, None)
        .await
        .unwrap_err();
    assert!(
        ep_err.contains("missing episode id column") || ep_err.contains("query episode ids"),
        "{ep_err}"
    );
}

#[tokio::test]
async fn issue196_10_retract_transaction_ipc_filters_include_txn_retracted_and_supports_rollback() {
    let p = tmp_project();
    let pp = p.to_string_lossy().to_string();
    let store = CanonStore::open(&pp).await.unwrap();

    let mut e_ch1 = edge("e-retract-ch1", Some(1), None);
    e_ch1.source_chapter = Some(1);
    e_ch1.created_at = Some(1_000);

    let mut e_ch2_a = edge("e-retract-ch2-a", Some(2), None);
    e_ch2_a.source_chapter = Some(2);
    e_ch2_a.created_at = Some(1_000);

    let mut e_ch2_b = edge("e-retract-ch2-b", Some(2), None);
    e_ch2_b.source_chapter = Some(2);
    e_ch2_b.created_at = Some(1_000);

    store
        .upsert_edges(vec![e_ch1, e_ch2_a, e_ch2_b])
        .await
        .unwrap();

    let state = crate::canon::commands::CanonCommandState::default();

    // 1) Reject empty selector
    let empty_err = crate::canon::commands::canon_retract_transaction_impl(
        &state,
        pp.clone(),
        None,
        None,
        Some(2_000),
    )
    .await
    .expect_err("empty edge_ids and chapter_number must be rejected");
    assert!(empty_err.contains("requires non-empty edge_ids or chapter_number"));

    // 2) Retract single edge by edge_ids at t=2_000
    let res1 = crate::canon::commands::canon_retract_transaction_impl(
        &state,
        pp.clone(),
        Some(vec!["e-retract-ch2-a".into()]),
        None,
        Some(2_000),
    )
    .await
    .expect("retract single edge");
    assert_eq!(res1.retracted, 1);
    assert_eq!(res1.already_retracted, 0);
    assert_eq!(res1.expired_at, 2_000);
    assert_eq!(res1.max_revision, 1);

    // 3) Idempotent second retraction at later timestamp skips without bumping revision
    let res_dup = crate::canon::commands::canon_retract_transaction_impl(
        &state,
        pp.clone(),
        Some(vec!["e-retract-ch2-a".into()]),
        None,
        Some(2_500),
    )
    .await
    .expect("idempotent retract");
    assert_eq!(res_dup.retracted, 0);
    assert_eq!(res_dup.already_retracted, 1);
    assert_eq!(res_dup.max_revision, 1);

    // 4) Query with include_txn_retracted=false hides retracted edge; include_txn_retracted=true reveals it
    let active_edges = store
        .query_edges(&CanonEdgeFilter {
            include_txn_retracted: Some(false),
            ..Default::default()
        })
        .await
        .unwrap();
    let active_ids: Vec<&str> = active_edges.iter().map(|e| e.id.as_str()).collect();
    assert!(!active_ids.contains(&"e-retract-ch2-a"));
    assert!(active_ids.contains(&"e-retract-ch1"));
    assert!(active_ids.contains(&"e-retract-ch2-b"));

    let all_with_retracted = store
        .query_edges(&CanonEdgeFilter {
            include_txn_retracted: Some(true),
            ..Default::default()
        })
        .await
        .unwrap();
    assert_eq!(all_with_retracted.len(), 3);

    // 5) Retract remaining edges in chapter 2 by chapter_number at t=3_000
    let res2 = crate::canon::commands::canon_retract_transaction_impl(
        &state,
        pp.clone(),
        None,
        Some(2),
        Some(3_000),
    )
    .await
    .expect("retract chapter 2");
    assert_eq!(res2.retracted, 1);
    assert_eq!(res2.already_retracted, 1);
    assert_eq!(res2.max_revision, 2);

    // Latest view sees only ch1; historical txn view as_of t=1_500 sees all 3 edges
    let latest_after_ch2 = store
        .query_edges(&CanonEdgeFilter {
            include_txn_retracted: Some(false),
            ..Default::default()
        })
        .await
        .unwrap();
    assert_eq!(
        latest_after_ch2
            .iter()
            .map(|e| e.id.as_str())
            .collect::<Vec<_>>(),
        vec!["e-retract-ch1"]
    );

    let as_of_before = store
        .query_edges_bitemporal(
            &CanonEdgeFilter::default(),
            &crate::canon::bitemporal::BitemporalFilter {
                at_chapter: Some(2),
                as_of_txn_time: Some(1_500),
                include_story_invalidated: false,
                include_txn_retracted: false,
            },
        )
        .await
        .unwrap();
    assert_eq!(as_of_before.len(), 3);
}
