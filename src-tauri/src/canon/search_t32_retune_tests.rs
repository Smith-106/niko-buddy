use super::*;
use crate::canon::types::EdgeKind;

/// Niko Buddy 召回池代理（确定性 fixture，零随机源，跨平台位稳定）。
///
/// 长篇形态编码：
/// - 36 条查询，at_chapter ∈ [100, 240] 步进 4（中后期叙事窗）。
/// - 相关集 6 条/查询 = 4 近章事实（d ∈ [0,7]，gain=2：当前场景活跃）与
///   2 远期回调（d ∈ [90,170]，gain=1：「前期伏笔回调」型）。
///   分级增益编码产品语义——近章优先，但远回调并非噪声。
/// - FTS 通道（30 条）：近相关占头部 rank0..3；填充按与 at 的距离升序；
///   远相关固定插中段 rank9/14（BM25 只认文本匹配，回调会命中但不在顶）。
/// - 向量通道（30 条）：语义相似 → 远回调排前部 vrank1/3，近相关散布
///   vrank5..11；填充含头部噪声项（vrank0，模拟高相似非相关命中）。
///
/// 该形态下衰减强度直接改变 NDCG@10：无衰减时向量通道把远回调与噪声
/// 推进头部；过强衰减把合法远引用全部压出窗口。真实 LanceDB 召回池
/// 接入后必须重扫并更新默认值（债条目见 decision-log）。
fn niko_buddy_recall_pool() -> Vec<RecallCase> {
    let mut pool = Vec::with_capacity(36);
    for qi in 0..36usize {
        let at = 100 + qi as i32 * 4;

        // 近相关（gain=2）：d = qi%4 + k, k ∈ 0..4 → d ∈ [0,7]
        let mut near: Vec<(String, i32)> = (0..4usize)
            .map(|k| {
                let d = (qi % 4) as i32 + k as i32;
                (format!("ent-N{qi:02}-{k}"), at - d)
            })
            .collect();
        near.sort();

        // 远相关回调（gain=1）：d ∈ [90,170]
        let far: Vec<(String, i32)> = (0..2usize)
            .map(|k| {
                let d = 90 + 40 * k as i32 + (qi % 7) as i32;
                (format!("ent-F{qi:02}-{k}"), (at - d).max(1))
            })
            .collect();

        // 填充（不相关）24 条：参考章铺满 [0,280)
        let fillers: Vec<(String, i32)> = (0..24usize)
            .map(|j| (format!("ent-X{qi:02}-{j:02}"), ((j * 13) % 280) as i32))
            .collect();

        // 填充按与 at 的距离升序（近填充在前，模拟「邻近章也常被召回」）
        let mut fillers_by_dist = fillers.clone();
        fillers_by_dist.sort_by(|a, b| {
            (a.1 - at)
                .abs()
                .cmp(&(b.1 - at).abs())
                .then_with(|| a.0.cmp(&b.0))
        });

        // FTS 通道顺序：
        // near(0..4) | fd[0..5] | far0@rank9 | fd[5..10] | far1@rank14 | fd[10..]
        let mut fts_order: Vec<(String, i32)> = Vec::with_capacity(30);
        fts_order.extend(near.iter().cloned());
        fts_order.extend(fillers_by_dist[0..5].iter().cloned());
        fts_order.push(far[0].clone());
        fts_order.extend(fillers_by_dist[5..10].iter().cloned());
        fts_order.push(far[1].clone());
        fts_order.extend(fillers_by_dist[10..].iter().cloned());
        let fts: Vec<RecallItem> = fts_order
            .into_iter()
            .enumerate()
            .map(|(rank, (id, ch))| RecallItem::new(id, RecallSource::Fts, rank, 1.0, Some(ch)))
            .collect();

        // 向量通道顺序：
        // fd3 | far0 | fd11 | far1 | fd7 | n0 | fd19 | n1 | fd5 | n2 | fd23 | n3 | 其余填充
        let pick = |j: usize| fillers[j].clone();
        let used: [usize; 6] = [3, 11, 7, 19, 5, 23];
        let mut vec_order: Vec<(String, i32)> = vec![
            pick(3),
            far[0].clone(),
            pick(11),
            far[1].clone(),
            pick(7),
            near[0].clone(),
            pick(19),
            near[1].clone(),
            pick(5),
            near[2].clone(),
            pick(23),
            near[3].clone(),
        ];
        for (j, item) in fillers.iter().enumerate() {
            if !used.contains(&j) {
                vec_order.push(item.clone());
            }
        }
        let vector: Vec<RecallItem> = vec_order
            .into_iter()
            .enumerate()
            .map(|(rank, (id, ch))| {
                RecallItem::new(id, RecallSource::Vector, rank, 1.0, Some(ch))
            })
            .collect();

        let mut relevant: Vec<(String, u32)> =
            near.iter().map(|(id, _)| (id.clone(), 2u32)).collect();
        relevant.extend(far.iter().map(|(id, _)| (id.clone(), 1u32)));

        pool.push(RecallCase {
            name: format!("q{qi:02}-ch{at}"),
            fts,
            vector,
            at_chapter: Some(at),
            relevant,
        });
    }
    pool
}

/// 参数扫网格（α 细于 β：衰减强度是主要自由度；β 形状为次要自由度）。
const SWEEP_ALPHAS: [f64; 9] = [0.0, 0.01, 0.02, 0.03, 0.05, 0.08, 0.1, 0.15, 0.2];
const SWEEP_BETAS: [f64; 4] = [0.75, 1.0, 1.5, 2.0];

/// 调参前基线（T12 落地时的保守起点，decision-log 记录在案）。
const INCUMBENT_ALPHA: f64 = 0.1;
const INCUMBENT_BETA: f64 = 1.0;

fn sweep_on_niko_buddy_pool() -> DecaySweepReport {
    sweep_decay_params(&niko_buddy_recall_pool(), &SWEEP_ALPHAS, &SWEEP_BETAS, 10)
}

/// 扫描赢家（T32 定稿值，2026-08-22）：SearchConfig::default 的 α/β 必须与之
/// 一致——池/网格演化导致赢家变化时，本断言强制显式重定默认值而非静默漂移。
const TUNED_ALPHA: f64 = 0.08;
const TUNED_BETA: f64 = 0.75;

#[test]
fn t32_default_config_matches_swept_winner() {
    let report = sweep_on_niko_buddy_pool();
    let best = report.best().expect("non-empty report");
    assert!(
        (best.alpha - TUNED_ALPHA).abs() < 1e-12 && (best.beta - TUNED_BETA).abs() < 1e-12,
        "sweep winner ({}, {}) drifted from tuned defaults ({TUNED_ALPHA}, {TUNED_BETA});              re-run tuning and consciously update SearchConfig::default + decision-log",
        best.alpha, best.beta
    );
    let d = SearchConfig::default();
    assert!((d.decay_alpha - TUNED_ALPHA).abs() < 1e-12);
    assert!((d.decay_beta - TUNED_BETA).abs() < 1e-12);
    // A-06：rank_const 不入扫参，恒为 1
    assert!((d.rrf_rank_const - 1.0).abs() < 1e-12);
}

#[test]
fn t32_decay_sweep_on_niko_buddy_pool_is_deterministic_and_beats_incumbent() {
    let r1 = sweep_on_niko_buddy_pool();
    let r2 = sweep_on_niko_buddy_pool();
    assert_eq!(r1, r2, "sweep must be deterministic (same grid, same pool)");

    assert_eq!(
        r1.candidates.len(),
        SWEEP_ALPHAS.len() * SWEEP_BETAS.len(),
        "full grid evaluated"
    );
    // 降序排列不变量
    for w in r1.candidates.windows(2) {
        assert!(
            w[0].mean_ndcg >= w[1].mean_ndcg,
            "report must be sorted desc by mean_ndcg"
        );
    }

    let incumbent = r1
        .candidate_at(INCUMBENT_ALPHA, INCUMBENT_BETA)
        .expect("incumbent (0.1, 1.0) must be in grid");
    let best = r1.best().expect("non-empty report");
    assert!(
        best.mean_ndcg >= incumbent.mean_ndcg - 1e-12,
        "winner {best:?} must not lose to incumbent {incumbent:?}"
    );
    assert!(best.mean_ndcg > 0.5, "pool must be rankable above chance");

    println!(
        "T32 sweep winner: alpha={} beta={} mean_ndcg={:.6} | incumbent mean_ndcg={:.6}",
        best.alpha, best.beta, best.mean_ndcg, incumbent.mean_ndcg
    );
    for c in r1.candidates.iter().take(5) {
        println!(
            "  top candidate: alpha={} beta={} ndcg={:.6}",
            c.alpha, c.beta, c.mean_ndcg
        );
    }
}

#[test]
fn t32_strong_decay_pushes_far_callbacks_out_weak_keeps_them() {
    // 形态健全性：强衰减下远回调（d≥90）权重被压到近相关的数十分之一；
    // α=0 时完全不衰减，两者同权。这保证扫参方向有实际区分度。
    let d_far = 130;
    let strong = decay(d_far, 0.2, 2.0);
    let weak_near = decay(3, 0.2, 2.0);
    assert!(strong < weak_near / 100.0, "far under strong decay << near");
    assert!((decay(d_far, 0.0, 2.0) - 1.0).abs() < 1e-12);
}

#[test]
fn t32_ndcg_graded_gains_and_degenerate_cases() {
    let mk = |id: &str| FusedResult {
        id: id.to_string(),
        fusion_score: 1.0,
        decayed_score: 1.0,
        fts_rank: None,
        vector_rank: None,
        chapter_distance: 0,
    };
    let rel = vec![("near".to_string(), 2u32), ("far".to_string(), 1u32)];
    // 完美排序（高增益在前）→ 1.0
    let perfect = vec![mk("near"), mk("far")];
    assert!((ndcg_at_k(&perfect, &rel, 10) - 1.0).abs() < 1e-12);
    // 反序 → < 1.0 且 > 0
    let reversed = vec![mk("far"), mk("near")];
    let rev_ndcg = ndcg_at_k(&reversed, &rel, 10);
    assert!(rev_ndcg > 0.0 && rev_ndcg < 1.0);
    // 空 relevant → 0.0（约定）
    assert_eq!(ndcg_at_k(&perfect, &[], 10), 0.0);
    // k 截断：top-1 命中最高增益 → 满分；低增益居首则只得部分分（< 1）
    assert!((ndcg_at_k(&perfect, &rel, 1) - 1.0).abs() < 1e-12);
    let head_low = ndcg_at_k(&reversed, &rel, 1);
    assert!(head_low > 0.0 && head_low < 1.0);
}

#[test]
fn t32_graph_adjacency_materialized_sorted_deduped() {
    let edges = vec![
        edge("e1", "b", "a"),
        edge("e2", "b", "a"), // 同向多边 → 折叠
        edge("e3", "b", "c"),
    ];
    let g = CanonGraph::from_edges(&edges);
    let adj = g.adjacency();
    assert_eq!(
        adj.get("b").map(|v| v.as_slice()),
        Some(&["a".to_string(), "c".to_string()][..])
    );
    assert!(
        adj.contains_key("a"),
        "isolated target keeps an (empty) key"
    );
    assert!(adj.get("a").unwrap().is_empty());
    // BFS 结果与邻接表一致（物化不改变遍历语义）
    assert_eq!(
        g.bfs_depth("b", 1),
        vec!["a".to_string(), "b".to_string(), "c".to_string()]
    );
}

fn edge(id: &str, s: &str, t: &str) -> CanonEdge {
    CanonEdge::new(id, s, t, "rel", EdgeKind::WorldFact)
}
