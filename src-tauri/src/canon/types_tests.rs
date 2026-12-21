// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use super::*;

fn edge(id: &str, v: Option<i32>, inv: Option<i32>) -> CanonEdge {
    let mut e = CanonEdge::new(id, "s", "t", "rel", EdgeKind::WorldFact);
    e.valid_at = v;
    e.invalid_at = inv;
    e
}

#[test]
fn canon_edge_is_valid_at_respects_temporal_bounds() {
    let e = edge("e1", Some(5), Some(10));
    assert!(e.is_valid_at(5));
    assert!(e.is_valid_at(9));
    assert!(!e.is_valid_at(10), "invalid_at is exclusive cap");
    assert!(!e.is_valid_at(4));
}

#[test]
fn canon_edge_is_valid_at_open_bounds() {
    let e = edge("e1", None, None);
    assert!(e.is_valid_at(0));
    assert!(e.is_valid_at(1000));
}

#[test]
fn canon_edge_known_by_filter() {
    let mut e = edge("e1", None, None);
    e.known_by = vec!["alice".into(), "bob".into()];
    assert!(e.is_known_by("alice"));
    assert!(!e.is_known_by("carol"));
}

#[test]
fn canon_filter_cognitive_axis_excludes_future_pov() {
    let mut e = edge("e1", Some(1), None);
    e.known_by = vec!["alice".into()];
    let all = vec![e];
    // alice 知晓 → 命中
    assert_eq!(
        CanonEdgeFilter {
            known_by: Some("alice".into()),
            ..Default::default()
        }
        .select(&all)
        .len(),
        1
    );
    // carol 不知晓 → 过滤掉（POV 防泄密）
    assert_eq!(
        CanonEdgeFilter {
            known_by: Some("carol".into()),
            ..Default::default()
        }
        .select(&all)
        .len(),
        0
    );
}

#[test]
fn canon_filter_valid_at_chapter_temporal() {
    let e = edge("e1", Some(5), Some(10));
    let all = vec![e];
    assert_eq!(
        CanonEdgeFilter {
            valid_at_chapter: Some(7),
            ..Default::default()
        }
        .select(&all)
        .len(),
        1
    );
    assert_eq!(
        CanonEdgeFilter {
            valid_at_chapter: Some(12),
            ..Default::default()
        }
        .select(&all)
        .len(),
        0
    );
}

// ── C: include_invalidated 过滤（方案 X 全做 M+）──

#[test]
fn canon_filter_include_invalidated_true_keeps_invalidated_window() {
    // valid_at=5, invalid_at=10；查询章节 12 时该边已失效（窗口 [5,10)）。
    let e = edge("e1", Some(5), Some(10));
    let all = vec![e];
    // 旧行为：第 12 章已超出 invalid_at 半开区间 → 0 条。
    assert_eq!(
        CanonEdgeFilter {
            valid_at_chapter: Some(12),
            ..Default::default()
        }
        .select(&all)
        .len(),
        0
    );
    // include_invalidated=true：仅要求 valid_at <= 12 → 保留已失效窗口边（1 条）。
    assert_eq!(
        CanonEdgeFilter {
            valid_at_chapter: Some(12),
            include_invalidated: Some(true),
            ..Default::default()
        }
        .select(&all)
        .len(),
        1
    );
}

#[test]
fn canon_filter_include_invalidated_none_or_false_old_behavior() {
    let e = edge("e1", Some(5), Some(10));
    let all = vec![e];
    // None / Some(false) 均等同旧行为：第 12 章不召回。
    assert_eq!(
        CanonEdgeFilter {
            valid_at_chapter: Some(12),
            ..Default::default()
        }
        .select(&all)
        .len(),
        0
    );
    assert_eq!(
        CanonEdgeFilter {
            valid_at_chapter: Some(12),
            include_invalidated: Some(false),
            ..Default::default()
        }
        .select(&all)
        .len(),
        0
    );
    // 当前仍有效的边（第 7 章 < invalid_at=10）不受 include_invalidated 影响。
    assert_eq!(
        CanonEdgeFilter {
            valid_at_chapter: Some(7),
            include_invalidated: Some(true),
            ..Default::default()
        }
        .select(&all)
        .len(),
        1
    );
}

#[test]
fn canon_technique_columns_default_on_new() {
    let e = CanonEntity::new("e1", "character", "Alice", 1);
    assert!(e.wish.is_empty());
    assert!(e.motive.is_empty());
    assert!(e.mckee_ghost.is_none());
    assert!(e.arc_stage.is_none());
    assert!(!e.archived, "archived defaults false");
    let ep = CanonEpisode::new("ep1", 1, "alice", "d1");
    assert!(ep.beat_hits.is_empty());
    assert!(ep.tension_curve.is_empty());
    assert_eq!(ep.narrative_mode, NarrativeMode::SnyderCommercial);
}

#[test]
fn canon_serde_back_compat_additive_fields() {
    // 旧数据（无技法列）反序列化应回填默认值。
    let old_json = r#"{
        "id":"e1","type":"character","canonical_name":"Alice","first_seen_chapter":1
    }"#;
    let e: CanonEntity = serde_json::from_str(old_json).unwrap();
    assert_eq!(e.id, "e1");
    assert!(e.wish.is_empty());
    assert!(!e.archived);
}

#[test]
fn canon_migration_plan_collects_additive_steps() {
    let plan = plan_migration(SchemaVersion(1), CURRENT_SCHEMA_VERSION);
    assert_eq!(plan.from, SchemaVersion(1));
    assert_eq!(plan.to, CURRENT_SCHEMA_VERSION);
    assert_eq!(plan.steps.len(), 4, "v2 + v3 + v4 + v5");
    // v2: 3 archived; v3: 4 embedding; v4: 2 bitemporal; v5: 3 fts_text → 12 additive columns
    assert_eq!(plan.added_columns.len(), 12);
    assert!(!plan.is_empty());
}

#[test]
fn canon_migration_v5_plan_includes_fts_text() {
    let plan = plan_migration(SchemaVersion(4), SchemaVersion(5));
    assert_eq!(plan.steps.len(), 1);
    assert_eq!(plan.steps[0].version, SchemaVersion(5));
    assert_eq!(plan.added_columns.len(), 3);
    assert!(plan
        .added_columns
        .iter()
        .all(|c| c.name == "fts_text" && c.lance_type == LanceType::Utf8));
}

#[test]
fn canon_migration_plan_noop_when_already_current() {
    let plan = plan_migration(CURRENT_SCHEMA_VERSION, CURRENT_SCHEMA_VERSION);
    assert!(plan.is_empty());
    assert!(plan.dry_run_summary().contains("no migration"));
}

#[test]
fn canon_migration_apply_is_idempotent() {
    let plan = plan_migration(SchemaVersion(1), CURRENT_SCHEMA_VERSION);
    let mut m = SchemaManifest::new(SchemaVersion(1));
    m.apply_plan(&plan);
    let v1 = m.version;
    let cols1 = m.applied_columns.len();
    // 二次 apply 同一 plan → no-op（幂等）
    m.apply_plan(&plan);
    assert_eq!(m.version, v1);
    assert_eq!(m.applied_columns.len(), cols1);
    assert_eq!(m.version, CURRENT_SCHEMA_VERSION);
}

#[test]
fn canon_migration_rollback_marker() {
    let plan = plan_migration(SchemaVersion(1), CURRENT_SCHEMA_VERSION);
    let mut m = SchemaManifest::new(SchemaVersion(1));
    m.apply_plan(&plan);
    assert_eq!(m.version, CURRENT_SCHEMA_VERSION);
    m.rollback_to(SchemaVersion(1));
    assert_eq!(m.version, SchemaVersion(1));
    // applied_columns 保留（additive 列物理保留，仅回退标记）
    assert!(!m.applied_columns.is_empty());
}

#[test]
fn canon_ingest_digest_dedup() {
    let existing = [(1, "d1".into()), (2, "d2".into())];
    assert!(ingest_digest_exists(existing.iter().cloned(), 1, "d1"));
    assert!(
        !ingest_digest_exists(existing.iter().cloned(), 1, "d2"),
        "same chapter different digest → not dup"
    );
    assert!(
        !ingest_digest_exists(existing.iter().cloned(), 3, "d1"),
        "different chapter same digest → not dup"
    );
}

#[test]
fn canon_temporal_invariant_valid() {
    let mut e = edge("e1", Some(5), Some(10));
    e.revealed_at = Some(6);
    assert!(validate_edge_temporal(&e).is_ok());
}

#[test]
fn canon_temporal_invariant_inverted_bounds_rejected() {
    let e = edge("e1", Some(10), Some(5));
    assert!(matches!(
        validate_edge_temporal(&e),
        Err(TemporalInvariantError::ValidAfterInvalid { .. })
    ));
}

#[test]
fn canon_temporal_invariant_revealed_before_valid_rejected() {
    let mut e = edge("e1", Some(5), None);
    e.revealed_at = Some(3);
    assert!(matches!(
        validate_edge_temporal(&e),
        Err(TemporalInvariantError::RevealedBeforeValid { .. })
    ));
}

// ── A: recorded_revision 兼容 + as-of-revision 过滤 ──

#[test]
fn canon_edge_recorded_revision_serde_default_on_old_data() {
    // 旧数据（无 recorded_revision / modality / expired_at）→ 反序列化回填 None / Assertive。
    let old_json = r#"{
        "id":"e1","source_id":"s","target_id":"t","predicate":"rel",
        "edge_kind":"world_fact"
    }"#;
    let e: CanonEdge = serde_json::from_str(old_json).unwrap();
    assert_eq!(
        e.recorded_revision, None,
        "旧数据 recorded_revision 回填 None"
    );
    assert_eq!(e.expired_at, None, "旧数据 expired_at 回填 None");
    assert_eq!(e.created_at, None, "旧数据 created_at 回填 None");
    assert_eq!(
        e.modality,
        Modality::Assertive,
        "旧数据 modality 回填 Assertive"
    );
}

#[test]
fn canon_edge_recorded_revision_serde_roundtrip() {
    let mut e = CanonEdge::new("e1", "s", "t", "rel", EdgeKind::WorldFact);
    e.recorded_revision = Some(7);
    e.modality = Modality::Belief;
    let json = serde_json::to_string(&e).unwrap();
    let back: CanonEdge = serde_json::from_str(&json).unwrap();
    assert_eq!(back.recorded_revision, Some(7));
    assert_eq!(back.modality, Modality::Belief);
}

#[test]
fn canon_filter_max_recorded_revision_keeps_le_and_excludes_gt() {
    let mut e_old = CanonEdge::new("e-old", "s", "t", "rel", EdgeKind::WorldFact);
    e_old.recorded_revision = Some(3);
    let mut e_new = CanonEdge::new("e-new", "s", "t", "rel", EdgeKind::WorldFact);
    e_new.recorded_revision = Some(9);
    let e_none = CanonEdge::new("e-none", "s", "t", "rel", EdgeKind::WorldFact);
    // recorded_revision 默认 None（旧数据无戳）
    let all = vec![e_old.clone(), e_new.clone(), e_none.clone()];

    // max=5：e_new(9) 被排除，e_old(3) 与 e_none(None) 保留。
    let sel = CanonEdgeFilter {
        max_recorded_revision: Some(5),
        ..Default::default()
    }
    .select(&all);
    let ids: Vec<&str> = sel.iter().map(|e| e.id.as_str()).collect();
    assert_eq!(
        ids,
        vec!["e-old", "e-none"],
        "max_recorded_revision as-of-revision 过滤"
    );
    assert!(sel
        .iter()
        .all(|e| e.recorded_revision.is_none_or(|r| r <= 5)));

    // None 过滤：全部保留（不过滤）。
    assert_eq!(CanonEdgeFilter::default().select(&all).len(), 3);
}

// ── D: modality 过滤 ──

#[test]
fn canon_filter_modalities_belief_hypothesis() {
    let mut e_assertive = CanonEdge::new("e-a", "s", "t", "rel", EdgeKind::WorldFact);
    e_assertive.modality = Modality::Assertive;
    let mut e_belief = CanonEdge::new("e-b", "s", "t", "rel", EdgeKind::WorldFact);
    e_belief.modality = Modality::Belief;
    let mut e_hyp = CanonEdge::new("e-h", "s", "t", "rel", EdgeKind::WorldFact);
    e_hyp.modality = Modality::Hypothesis;
    let all = vec![e_assertive, e_belief, e_hyp];

    // 仅选 belief/hypothesis（非断言模态单挑）
    let sel = CanonEdgeFilter {
        modalities: Some(vec![Modality::Belief, Modality::Hypothesis]),
        ..Default::default()
    }
    .select(&all);
    let ids: Vec<&str> = sel.iter().map(|e| e.id.as_str()).collect();
    assert_eq!(ids, vec!["e-b", "e-h"]);

    // None 过滤：全部保留。
    assert_eq!(CanonEdgeFilter::default().select(&all).len(), 3);
}

// ── Enum / SchemaVersion / LanceType / MigrationPlan / Display full coverage ──

#[test]
fn canon_enums_as_str_and_from_str_lossy_roundtrip_all_variants() {
    for (kind, s) in [
        (EdgeKind::WorldFact, "world_fact"),
        (EdgeKind::Motivation, "motivation"),
        (EdgeKind::Arc, "arc"),
        (EdgeKind::Foreshadow, "foreshadow"),
        (EdgeKind::Hook, "hook"),
        (EdgeKind::Attribute, "attribute"),
    ] {
        assert_eq!(kind.as_str(), s);
        assert_eq!(EdgeKind::from_str_lossy(s), Some(kind));
    }
    assert_eq!(EdgeKind::from_str_lossy("unknown_kind"), None);

    for (m, s) in [
        (Modality::Assertive, "assertive"),
        (Modality::Belief, "belief"),
        (Modality::Hypothesis, "hypothesis"),
        (Modality::Retconned, "retconned"),
    ] {
        assert_eq!(m.as_str(), s);
        assert_eq!(Modality::from_str_lossy(s), Some(m));
    }
    assert_eq!(Modality::from_str_lossy("unknown_modality"), None);

    for (stage, s) in [
        (ArcStage::GhostExposed, "ghost_exposed"),
        (ArcStage::Refusal, "refusal"),
        (ArcStage::Commitment, "commitment"),
        (ArcStage::Active, "active"),
        (ArcStage::Crisis, "crisis"),
        (ArcStage::Climax, "climax"),
        (ArcStage::Resolution, "resolution"),
    ] {
        assert_eq!(stage.as_str(), s);
    }

    for (cal, s) in [
        (ConflictCaliber::Edgerton, "edgerton"),
        (ConflictCaliber::Gerke, "gerke"),
        (ConflictCaliber::SnyderLong, "snyder_long"),
    ] {
        assert_eq!(cal.as_str(), s);
    }

    for (mode, s) in [
        (NarrativeMode::SnyderCommercial, "snyder_commercial"),
        (NarrativeMode::LongformPadding, "longform_padding"),
    ] {
        assert_eq!(mode.as_str(), s);
    }
}

#[test]
fn canon_schema_version_lance_types_dry_run_and_manifest_helpers() {
    let v3 = SchemaVersion::new(3);
    assert_eq!(v3.get(), 3);

    for (ty, expr, label) in [
        (LanceType::Boolean, "CAST(NULL AS boolean)", "boolean"),
        (LanceType::Int32, "CAST(NULL AS int)", "int32"),
        (LanceType::Int64, "CAST(NULL AS bigint)", "int64"),
        (LanceType::Float32, "CAST(NULL AS float)", "float32"),
        (LanceType::Utf8, "CAST(NULL AS string)", "utf8"),
    ] {
        assert_eq!(ty.null_cast_expr(), expr);
        assert_eq!(ty.label(), label);
    }

    let plan = plan_migration(SchemaVersion::new(1), SchemaVersion::new(3));
    let summary = plan.dry_run_summary();
    assert!(summary.contains("migrate v1 → v3"));
    assert!(summary.contains("2 step(s)"));
    assert!(summary.contains("canon_entities.archived (boolean)"));

    let mut manifest = SchemaManifest::new(SchemaVersion::new(2));
    assert!(manifest.is_at(SchemaVersion::new(1)));
    assert!(manifest.is_at(SchemaVersion::new(2)));
    assert!(!manifest.is_at(SchemaVersion::new(3)));

    // rollback_to higher version is a no-op
    manifest.rollback_to(SchemaVersion::new(5));
    assert_eq!(manifest.version, SchemaVersion::new(2));
    manifest.rollback_to(SchemaVersion::new(1));
    assert_eq!(manifest.version, SchemaVersion::new(1));
}

#[test]
fn canon_temporal_error_display_and_batch_validation() {
    let inv = TemporalInvariantError::ValidAfterInvalid {
        edge_id: "e1".into(),
        valid_at: 8,
        invalid_at: 3,
    };
    assert_eq!(inv.to_string(), "edge e1: valid_at 8 > invalid_at 3");

    let rev = TemporalInvariantError::RevealedBeforeValid {
        edge_id: "e2".into(),
        revealed_at: 2,
        valid_at: 5,
    };
    assert_eq!(rev.to_string(), "edge e2: revealed_at 2 < valid_at 5");

    let ok_edges = [edge("ok1", Some(1), Some(4)), edge("ok2", Some(2), None)];
    assert!(validate_edges_temporal(&ok_edges).is_ok());
    let bad_edges = [
        edge("ok1", Some(1), Some(4)),
        edge("bad1", Some(9), Some(2)),
    ];
    assert!(matches!(
        validate_edges_temporal(&bad_edges),
        Err(TemporalInvariantError::ValidAfterInvalid { .. })
    ));
}

#[test]
fn w3c9_canon_edge_filter_edge_kinds_and_entity_ids_mismatch() {
    let all = vec![edge("e1", Some(1), None)];

    // types_query.rs L128-130: edge_kinds mismatch filters out the edge.
    assert!(CanonEdgeFilter {
        edge_kinds: Some(vec![EdgeKind::Arc]),
        ..Default::default()
    }
    .select(&all)
    .is_empty());
    assert_eq!(
        CanonEdgeFilter {
            edge_kinds: Some(vec![EdgeKind::WorldFact]),
            ..Default::default()
        }
        .select(&all)
        .len(),
        1
    );

    // types_query.rs L150: entity_ids mismatch filters out the edge.
    assert!(CanonEdgeFilter {
        entity_ids: Some(vec!["unrelated".to_string()]),
        ..Default::default()
    }
    .select(&all)
    .is_empty());
    assert_eq!(
        CanonEdgeFilter {
            entity_ids: Some(vec!["t".to_string()]),
            ..Default::default()
        }
        .select(&all)
        .len(),
        1
    );
}
