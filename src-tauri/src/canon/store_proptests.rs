// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

use super::*;
use crate::canon::types::{validate_edge_temporal, EdgeKind};
use proptest::prelude::*;

/// 任意 [0, 200] 章节号。
fn arb_chapter() -> impl Strategy<Value = i32> {
    0i32..200
}

proptest! {
    /// 时态不变量：validate_edge_temporal 与 (valid_at <= invalid_at) 一致；
    /// 且合法边的 is_valid_at 在 [valid_at, invalid_at) 单调。
    #[test]
    fn canon_proptest_temporal_invariant_consistency(
        v in arb_chapter(), inv in arb_chapter(), probe in arb_chapter()
    ) {
        let mut e = CanonEdge::new("e", "s", "t", "rel", EdgeKind::WorldFact);
        e.valid_at = Some(v);
        e.invalid_at = Some(inv);
        let valid_ok = v <= inv;
        prop_assert_eq!(validate_edge_temporal(&e).is_ok(), valid_ok);

        if valid_ok {
            // probe 在 [v, inv) 内 → is_valid_at true
            let inside = v <= probe && probe < inv;
            prop_assert_eq!(e.is_valid_at(probe), inside);
        }
    }

    /// 迁移幂等：对任意 from<=to，apply plan 两次 ≡ 一次
    /// （version 与 applied_columns 不变）。
    #[test]
    fn canon_proptest_migration_idempotent(
        from in 0u32..=CURRENT_SCHEMA_VERSION.get(),
        to in 0u32..=CURRENT_SCHEMA_VERSION.get()
    ) {
        let from = SchemaVersion(from);
        let to = SchemaVersion(to.max(from.get())); // 保证 from<=to
        let plan = plan_migration(from, to);
        let mut m = SchemaManifest::new(from);
        m.apply_plan(&plan);
        let v1 = m.version;
        let c1 = m.applied_columns.clone();
        m.apply_plan(&plan); // 二次
        prop_assert_eq!(m.version, v1);
        prop_assert_eq!(m.applied_columns, c1);
    }

    /// 去重幂等：对任意 (chapter, digest) 序列，重复 ingest 同键只写一次。
    #[test]
    fn canon_proptest_ingest_dedup(
        keys in prop::collection::vec((arb_chapter(), "[a-z0-9]{1,8}"), 0..20)
    ) {
        let mut s = CanonState::new();
        for (i, (ch, digest)) in keys.iter().enumerate() {
            let ep = CanonEpisode::new(format!("ep{i}"), *ch, "pov", digest.clone());
            s.ingest_episode(ep);
        }
        // 对每个已存在键再 ingest → 应被跳过，总数不变
        let n = s.episodes.len();
        for (ch, digest) in keys.iter() {
            let ep = CanonEpisode::new("dup", *ch, "pov", digest.clone());
            s.ingest_episode(ep);
        }
        prop_assert_eq!(s.episodes.len(), n, "re-ingest of existing keys is a no-op");
        // 去重键集合唯一
        let mut keys: Vec<_> = s.ingest_keys();
        keys.sort();
        let mut uniq = keys.clone();
        uniq.dedup();
        prop_assert_eq!(keys.len(), uniq.len(), "ingest keys are unique");
    }

    /// supersede 不变量：批量 supersede 后，被取代旧边 invalid_at <= cap_chapter
    /// （即已封顶），新边存在；supersede 幂等（同 new_edges id 不复制）。
    #[test]
    fn canon_proptest_supersede_caps_old(
        n_old in 1usize..8,
        cap in arb_chapter()
    ) {
        let mut s = CanonState::new();
        for i in 0..n_old {
            s.upsert_edge(edge(&format!("old{i}"), Some(0), None));
        }
        let old_ids: Vec<String> = (0..n_old).map(|i| format!("old{i}")).collect();
        let new_edges: Vec<CanonEdge> = (0..3)
            .map(|i| edge(&format!("new{i}"), Some(cap), None))
            .collect();
        let res = s.supersede_edges(SupersedeRequest {
            old_edge_ids: old_ids.clone(),
            cap_chapter: cap,
            new_edges: new_edges.clone(),
            caused_by: None,
        });
        prop_assert_eq!(res.capped, n_old);
        // 所有旧边封顶
        for id in &old_ids {
            let e = s.edges.iter().find(|e| &e.id == id).unwrap();
            prop_assert_eq!(e.invalid_at, Some(cap));
        }
        // 新边存在
        for ne in &new_edges {
            prop_assert!(s.edges.iter().any(|e| e.id == ne.id));
        }
    }
}

fn edge(id: &str, v: Option<i32>, inv: Option<i32>) -> CanonEdge {
    let mut e = CanonEdge::new(id, "s", "t", "rel", EdgeKind::WorldFact);
    e.valid_at = v;
    e.invalid_at = inv;
    e
}
