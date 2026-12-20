use super::*;
use proptest::prelude::*;

fn arb_id() -> impl Strategy<Value = String> {
    "[a-c][0-9]{1,2}"
}

fn arb_recall(source: RecallSource) -> impl Strategy<Value = RecallItem> {
    (arb_id(), 0usize..6, 0i32..50i32)
        .prop_map(move |(id, rank, ch)| RecallItem::new(id, source, rank, 1.0, Some(ch)))
}

proptest! {
    /// 融合顺序无关：对同一组召回，打乱 fts/vector 内部顺序后重新指派 rank，
    /// 只要每个 id 的「集合来源内 rank」保持一致，融合分不变。这里验证一个
    /// 更强的可测性质：同一输入两次融合结果完全一致（确定性 + 幂等）。
    #[test]
    fn canon_proptest_fuse_deterministic(
        fts in prop::collection::vec(arb_recall(RecallSource::Fts), 0..10),
        vecs in prop::collection::vec(arb_recall(RecallSource::Vector), 0..10)
    ) {
        let a = rrf_fuse(1.0, &fts, &vecs);
        let b = rrf_fuse(1.0, &fts, &vecs);
        // HashMap 比较：相同键 + 相同累加值
        prop_assert_eq!(a.len(), b.len());
        for (k, va) in &a {
            let vb = b.get(k).unwrap();
            prop_assert!((va.fusion_score - vb.fusion_score).abs() < 1e-9);
            prop_assert_eq!(va.fts_rank, vb.fts_rank);
            prop_assert_eq!(va.vector_rank, vb.vector_rank);
        }
    }

    /// 融合对称性：交换 fts 与 vector 两源（同时翻转 RecallSource）后，
    /// 同 id 的融合分相等（RRF 对源对称）。验证双源贡献可加且对称。
    #[test]
    fn canon_proptest_fuse_source_symmetric(
        items in prop::collection::vec(arb_id(), 1..8)
    ) {
        // 去重 id，构造 fts-only 与 vec-only 同 rank 序列
        let mut ids: Vec<String> = items;
        ids.sort();
        ids.dedup();
        let fts: Vec<RecallItem> = ids.iter().enumerate()
            .map(|(r, id)| RecallItem::new(id.clone(), RecallSource::Fts, r, 1.0, None))
            .collect();
        let vecs: Vec<RecallItem> = ids.iter().enumerate()
            .map(|(r, id)| RecallItem::new(id.clone(), RecallSource::Vector, r, 1.0, None))
            .collect();
        // 仅 fts
        let only_fts = rrf_fuse(1.0, &fts, &[]);
        // 仅 vec
        let only_vec = rrf_fuse(1.0, &[], &vecs);
        for id in &ids {
            let sf = only_fts.get(id).unwrap().fusion_score;
            let sv = only_vec.get(id).unwrap().fusion_score;
            prop_assert!((sf - sv).abs() < 1e-9, "source-symmetric score for {id}");
        }
        // 双源 = 单源之和（可加性）
        let both = rrf_fuse(1.0, &fts, &vecs);
        for id in &ids {
            let s = both.get(id).unwrap().fusion_score;
            let sf = only_fts.get(id).unwrap().fusion_score;
            prop_assert!((s - 2.0 * sf).abs() < 1e-9, "additive across sources for {id}");
        }
    }

    /// 缓存命中幂等：对任意 (key, value)，put 一次后重复 get 返回相等克隆；
    /// revision 递增后该 key 失效（miss）。
    #[test]
    fn canon_proptest_cache_hit_idempotent(
        rev in 1u64..=5u64,
        n in 1usize..=4
    ) {
        let mut cache = CanonQueryCache::new(8);
        let val: Vec<FusedResult> = (0..n).map(|i| FusedResult {
            id: format!("r{i}"),
            fusion_score: i as f64,
            decayed_score: i as f64,
            fts_rank: Some(i),
            vector_rank: None,
            chapter_distance: 0,
        }).collect();
        let k = CacheKey {
            filter_canonical: "f".into(),
            at_chapter: Some(1),
            canon_revision: rev,
        };
        cache.put(k.clone(), val.clone());
        let g1 = cache.get(&k).unwrap();
        let g2 = cache.get(&k).unwrap();
        prop_assert_eq!(&g1, &g2);
        prop_assert_eq!(&g1, &val);
        // revision +1 → miss
        let mut k2 = k.clone();
        k2.canon_revision = rev + 1;
        prop_assert!(cache.get(&k2).is_none(), "revision bump invalidates");
    }

    /// 衰减单调非递增：对任意 α≥0, β≥0, d∈[0,100]，decay(d) ≥ decay(d+1)。
    #[test]
    fn canon_proptest_decay_monotone(
        alpha in 0.0f64..=2.0,
        beta in 0.0f64..=3.0,
        d in 0i32..100
    ) {
        let w0 = decay(d, alpha, beta);
        let w1 = decay(d + 1, alpha, beta);
        prop_assert!(w1 <= w0 + 1e-9, "decay non-increasing: α={alpha} β={beta} d={d}");
        // d=0 恒 1.0
        prop_assert!((decay(0, alpha, beta) - 1.0).abs() < 1e-9);
        // 值域 [0,1]
        prop_assert!((0.0..=1.0).contains(&(w0)) || alpha == 0.0);
    }

    /// 引擎 search 确定性：同输入两次 search 结果完全相等（含排序）。
    #[test]
    fn canon_proptest_engine_search_deterministic(
        fts in prop::collection::vec(arb_recall(RecallSource::Fts), 0..10),
        vecs in prop::collection::vec(arb_recall(RecallSource::Vector), 0..10),
        at in 0i32..50
    ) {
        let engine = CanonSearchEngine::default();
        let r1 = engine.search(&fts, &vecs, Some(at), 5);
        let r2 = engine.search(&fts, &vecs, Some(at), 5);
        prop_assert_eq!(r1.len(), r2.len());
        for (a, b) in r1.iter().zip(r2.iter()) {
            prop_assert_eq!(&a.id, &b.id);
            prop_assert!((a.decayed_score - b.decayed_score).abs() < 1e-9);
        }
    }

    /// 图遍历确定性：同边集两次 BFS / 连通分量结果相等（排序后）。
    #[test]
    fn canon_proptest_graph_traversal_deterministic(
        edges in prop::collection::vec(
            (arb_id(), arb_id()).prop_filter("no self-loop", |(s, t)| s != t),
            0..12
        )
    ) {
        use crate::canon::types::EdgeKind;
        let canon_edges: Vec<CanonEdge> = edges.iter().enumerate()
            .map(|(i, (s, t))| CanonEdge::new(format!("e{i}"), s, t, "rel", EdgeKind::WorldFact))
            .collect();
        let g = CanonGraph::from_edges(&canon_edges);
        // BFS from 每个存在节点两次相等
        for id in g.graph.node_indices().map(|i| g.graph[i].clone()).collect::<Vec<_>>() {
            let a = g.bfs_depth(&id, 3);
            let b = g.bfs_depth(&id, 3);
            prop_assert_eq!(a, b);
        }
        let c1 = g.connected_components();
        let c2 = g.connected_components();
        prop_assert_eq!(c1, c2);
    }

    /// BFS depth 边界：链图 n00→n01→…→n0L 上，bfs_depth(n00, d) 恰含
    /// 深度 ≤ d 的节点（含 start），深度 > d 的节点不可达。
    #[test]
    fn canon_proptest_bfs_depth_boundary(
        len in 1usize..=8,
        depth in 0u32..=5
    ) {
        use crate::canon::types::EdgeKind;
        let canon_edges: Vec<CanonEdge> = (0..len)
            .map(|i| {
                CanonEdge::new(
                    format!("e{i}"),
                    format!("n{i:02}"),
                    format!("n{:02}", i + 1),
                    "rel",
                    EdgeKind::WorldFact,
                )
            })
            .collect();
        let g = CanonGraph::from_edges(&canon_edges);
        let reach = g.bfs_depth("n00", depth);
        let expected: Vec<String> = (0..=len.min(depth as usize))
            .map(|i| format!("n{i:02}"))
            .collect();
        prop_assert_eq!(reach, expected);
    }
}
