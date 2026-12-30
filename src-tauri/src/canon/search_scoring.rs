// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

//! Canon 检索评分纯函数层——M1-2 自 `search.rs` 增量剥离（S4 单轮收敛，fs_archive 模式）。
//!
//! 收容：检索配置 [`SearchConfig`]、召回/融合结果类型（[`RecallSource`] /
//! [`RecallItem`] / [`FusedResult`] / [`FusedAccum`]）、RRF 融合
//! （[`rrf_contribution`] / [`rrf_fuse`]）与窗口衰减（[`decay`] /
//! [`chapter_distance`] / [`window_decay`]）——全部确定性、无 IO。
//! `search.rs` 经 `pub use` 回引，外部 import 面零变化
//! （存活引用由留守的引擎/参数扫/缓存/IO 层持有：`CanonSearchEngine::search` →
//! `rrf_fuse`/`window_decay`，`sweep_decay_params` → 引擎/配置/召回类型，
//! `WindowDecayTable::new` → `decay`，缓存/IO → `FusedResult`/`RecallItem`）。

use std::collections::HashMap;

use serde::{Deserialize, Serialize};

// ──────────────────────────────────────────────────────────────────────────
// 配置（纯数据，蓝图 §9 因子 ⑤：α/β 入 config）
// ──────────────────────────────────────────────────────────────────────────

/// 混合检索 + 窗口衰减配置。
///
/// 所有参数入 config（蓝图 §9 信号因子 ⑤：「RRF 衰减函数形式冻结
/// decay(d)=1/(1+α·d)^β」，α/β 参数化；T32 在 Niko Buddy 召回池做 α/β 扫描，
/// 函数形式不换）。
#[derive(Debug, Clone, PartialEq)]
pub struct SearchConfig {
    /// RRF rank 常数（起点 1.0，蓝图 §6 T12 / A-06）。
    pub rrf_rank_const: f64,
    /// 窗口衰减 α（距离线性项系数，≥0）。
    pub decay_alpha: f64,
    /// 窗口衰减 β（幂指数，≥0；β=1 退化为调和式衰减）。
    pub decay_beta: f64,
    /// 读侧 BFS 最大深度（蓝图 §6 T12：depth=3）。
    pub bfs_depth: u32,
    /// 查询缓存容量上限（LRU 由调用方约束；本层用 HashMap + revision 失效）。
    pub cache_capacity: usize,
}

impl Default for SearchConfig {
    fn default() -> Self {
        Self {
            // 蓝图 §6 T12 起点；A-06 劣化兜底亦保留 1（T32 不入扫参）。
            rrf_rank_const: 1.0,
            // 窗口衰减默认（T32 重调参定稿，2026-08-22）：Niko Buddy 形态代理池上
            // α/β 网格扫描赢家 (0.08, 0.75)，mean NDCG@10 = 0.9410 vs 调参前
            // (0.1, 1.0) 的 0.9358。函数形式不变；绑定测试
            // t32_default_config_matches_swept_winner 防止池/网格演化后默认值
            // 漂移不同步。真实 LanceDB 召回池接入后须重扫（decision-log 债条目）。
            decay_alpha: 0.08,
            decay_beta: 0.75,
            bfs_depth: 3,
            cache_capacity: 256,
        }
    }
}

// ──────────────────────────────────────────────────────────────────────────
// 召回 / 融合结果类型
// ──────────────────────────────────────────────────────────────────────────

/// 召回来源（双源：FTS 文本召回 + 向量语义召回）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RecallSource {
    Fts,
    Vector,
}

/// 单条召回项（来自 FTS 或向量通道的 ranked list 的一项）。
///
/// `rank` 为该项在其来源 ranked list 中的 0-based 位置；`reference_chapter`
/// 用于窗口衰减的距离计算（None → d=0，不衰减）。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct RecallItem {
    pub id: String,
    pub source: RecallSource,
    /// 在该来源 ranked list 中的 0-based 位置。
    pub rank: usize,
    /// 原始相关性分数（FTS BM25 / 向量相似度；诊断用，不进 RRF）。
    // 四-5：读侧加法兼容 camel（rawScore），主名 snake 不变（内部融合数学，零 IPC 写变更）。
    #[serde(alias = "rawScore")]
    pub raw_score: f64,
    /// 叙事参考章节（窗口衰减距离基准；None=不衰减）。
    #[serde(alias = "referenceChapter")]
    pub reference_chapter: Option<i32>,
}

impl RecallItem {
    /// 便捷构造。
    pub fn new(
        id: impl Into<String>,
        source: RecallSource,
        rank: usize,
        raw_score: f64,
        reference_chapter: Option<i32>,
    ) -> Self {
        Self {
            id: id.into(),
            source,
            rank,
            raw_score,
            reference_chapter,
        }
    }
}

/// 融合后结果项。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct FusedResult {
    pub id: String,
    /// RRF 融合分（Σ 1/(rank_const+rank)，未衰减）。
    // 四-5：同上，读侧 camel alias，主名不变。
    #[serde(alias = "fusionScore")]
    pub fusion_score: f64,
    /// 窗口衰减后最终分（fusion_score × decay(d)）。
    #[serde(alias = "decayedScore")]
    pub decayed_score: f64,
    /// 该 id 在 FTS 通道的 rank（若命中）。
    #[serde(alias = "ftsRank")]
    pub fts_rank: Option<usize>,
    /// 该 id 在向量通道的 rank（若命中）。
    #[serde(alias = "vectorRank")]
    pub vector_rank: Option<usize>,
    /// 用于衰减的章节距离 d（≥0；0=同章或未知）。
    #[serde(alias = "chapterDistance")]
    pub chapter_distance: i32,
}

// ──────────────────────────────────────────────────────────────────────────
// RRF 融合（纯函数）
// ──────────────────────────────────────────────────────────────────────────

/// 计算单条召回的 RRF 贡献分：`1 / (rank_const + rank)`。
///
/// rank 为 0-based；rank_const ≥ 1 防 rank=0 时分母为 0。与 TS 侧
/// `weight / (SOURCE_RRF_K + sourceRank + 1)` 同族（`+1` ≡ rank_const=1）。
#[inline]
pub fn rrf_contribution(rank_const: f64, rank: usize) -> f64 {
    1.0 / (rank_const + rank as f64)
}

/// 将 FTS + 向量两路召回融合为按 id 去重的中间项集合（未排序、未衰减）。
///
/// 同一 `(source, id)` 在同一来源内去重并保留最优（最小）rank，避免重复 ID 双计；
/// 同一 id 在两源均出现 → 贡献相加（RRF 标准做法）。返回 `HashMap<id, FusedAccum>`。
pub fn rrf_fuse(
    rank_const: f64,
    fts: &[RecallItem],
    vector: &[RecallItem],
) -> HashMap<String, FusedAccum> {
    let mut acc: HashMap<String, FusedAccum> = HashMap::new();
    let push = |acc: &mut HashMap<String, FusedAccum>, item: &RecallItem| {
        let entry = acc.entry(item.id.clone()).or_insert(FusedAccum {
            fusion_score: 0.0,
            fts_rank: None,
            vector_rank: None,
            reference_chapter: None,
        });
        let slot = match item.source {
            RecallSource::Fts => &mut entry.fts_rank,
            RecallSource::Vector => &mut entry.vector_rank,
        };
        match *slot {
            None => {
                *slot = Some(item.rank);
                entry.fusion_score += rrf_contribution(rank_const, item.rank);
            }
            Some(prev_rank) if item.rank < prev_rank => {
                entry.fusion_score -= rrf_contribution(rank_const, prev_rank);
                entry.fusion_score += rrf_contribution(rank_const, item.rank);
                *slot = Some(item.rank);
            }
            Some(_) => {}
        }
        // 取最近的参考章节（首次命中即记；多源同 id 一致时无害）
        if entry.reference_chapter.is_none() {
            entry.reference_chapter = item.reference_chapter;
        }
    };
    for r in fts {
        debug_assert_eq!(r.source, RecallSource::Fts);
        push(&mut acc, r);
    }
    for r in vector {
        debug_assert_eq!(r.source, RecallSource::Vector);
        push(&mut acc, r);
    }
    acc
}

/// 融合累加器（内部）。
#[derive(Debug, Clone, PartialEq)]
pub struct FusedAccum {
    pub fusion_score: f64,
    pub fts_rank: Option<usize>,
    pub vector_rank: Option<usize>,
    pub reference_chapter: Option<i32>,
}

// ──────────────────────────────────────────────────────────────────────────
// 窗口衰减（纯函数，蓝图 §9 因子 ⑤ 形式冻结）
// ──────────────────────────────────────────────────────────────────────────

/// 窗口衰减权重：`decay(d) = 1 / (1 + α·d)^β`，d ≥ 0。
///
/// - d=0 → 1.0（同章/未知，不衰减）。
/// - α=0 → 1.0（关闭衰减）。
/// - 单调不增：d 越大权重越小（近章高、远章低）。
///
/// 形式冻结（蓝图 §9 因子 ⑤）；α/β 参数化由 [`SearchConfig`] 承载，
/// T32 在 Niko Buddy 召回池扫描 α/β，函数形式不换。
#[inline]
pub fn decay(d: i32, alpha: f64, beta: f64) -> f64 {
    if d <= 0 || alpha == 0.0 {
        return 1.0;
    }
    let base = 1.0 + alpha * d as f64;
    if beta == 1.0 {
        1.0 / base
    } else if beta == 0.0 {
        1.0
    } else {
        1.0 / base.powf(beta)
    }
}

/// 计算章节距离 d = |at_chapter − reference_chapter|；任一为 None → 0。
#[inline]
pub fn chapter_distance(at_chapter: Option<i32>, reference_chapter: Option<i32>) -> i32 {
    match (at_chapter, reference_chapter) {
        (Some(a), Some(r)) => (a - r).abs(),
        _ => 0,
    }
}

/// 缺章号条目在存在 `at_chapter` 时的中性等效距离（避免缺章号条目误获 `d=0` 满分 1.0）。
pub const MISSING_CHAPTER_NEUTRAL_DISTANCE: i32 = 10;

/// 对一组融合累加项应用窗口衰减，产出 [`FusedResult`] 列表（未排序）。
///
/// 当 `at_chapter` 为 `Some(_)` 且条目 `reference_chapter` 为 `None` 时，使用中性等效距离
/// [`MISSING_CHAPTER_NEUTRAL_DISTANCE`] 计算衰减权重，防止无章号条目无条件压过近期章节。
pub fn window_decay(
    accum: HashMap<String, FusedAccum>,
    at_chapter: Option<i32>,
    cfg: &SearchConfig,
) -> Vec<FusedResult> {
    accum
        .into_iter()
        .map(|(id, a)| {
            let d = chapter_distance(at_chapter, a.reference_chapter);
            let effective_d = if at_chapter.is_some() && a.reference_chapter.is_none() {
                MISSING_CHAPTER_NEUTRAL_DISTANCE
            } else {
                d
            };
            let w = decay(effective_d, cfg.decay_alpha, cfg.decay_beta);
            FusedResult {
                decayed_score: a.fusion_score * w,
                fusion_score: a.fusion_score,
                fts_rank: a.fts_rank,
                vector_rank: a.vector_rank,
                chapter_distance: d,
                id,
            }
        })
        .collect()
}

/// 通道分离窗口衰减：结合 [`channel_separated_temporal_score`] 保留远古高语义伏笔，
/// 同时对缺章号条目应用中性衰减权重。
pub fn window_decay_channel_separated(
    accum: HashMap<String, FusedAccum>,
    at_chapter: Option<i32>,
    cfg: &SearchConfig,
) -> Vec<FusedResult> {
    accum
        .into_iter()
        .map(|(id, a)| {
            let d = chapter_distance(at_chapter, a.reference_chapter);
            let effective_d = if at_chapter.is_some() && a.reference_chapter.is_none() {
                MISSING_CHAPTER_NEUTRAL_DISTANCE
            } else {
                d
            };
            let w = decay(effective_d, cfg.decay_alpha, cfg.decay_beta);
            FusedResult {
                decayed_score: channel_separated_temporal_score(a.fusion_score, w),
                fusion_score: a.fusion_score,
                fts_rank: a.fts_rank,
                vector_rank: a.vector_rank,
                chapter_distance: d,
                id,
            }
        })
        .collect()
}

/// 窗口衰减查找表：对冻结形式 `decay(d)=1/(1+α·d)^β` 在 d ∈ [0, max_distance]
/// 上一次性预计算权重，查询 O(1)。
#[cfg(test)]
#[derive(Debug, Clone, PartialEq)]
pub struct WindowDecayTable {
    alpha: f64,
    beta: f64,
    max_distance: u32,
    /// 索引 = 章节距离 d；长度 = max_distance + 1。
    weights: Vec<f64>,
}

#[cfg(test)]
impl WindowDecayTable {
    pub fn new(alpha: f64, beta: f64, max_distance: u32) -> Self {
        let weights = (0..=max_distance)
            .map(|d| decay(d as i32, alpha, beta))
            .collect();
        Self {
            alpha,
            beta,
            max_distance,
            weights,
        }
    }

    /// O(1) 权重查询（d 越界钳制到边界表项）。
    #[inline]
    pub fn weight(&self, d: i32) -> f64 {
        if d <= 0 {
            return self.weights[0];
        }
        let idx = (d as u32).min(self.max_distance) as usize;
        self.weights[idx]
    }

    pub fn alpha(&self) -> f64 {
        self.alpha
    }

    pub fn beta(&self) -> f64 {
        self.beta
    }

    pub fn max_distance(&self) -> u32 {
        self.max_distance
    }

    /// 表项数 = max_distance + 1（诊断用）。
    pub fn len(&self) -> usize {
        self.weights.len()
    }

    pub fn is_empty(&self) -> bool {
        self.weights.is_empty()
    }
}

/// 分级增益 NDCG@k：增益 `2^gain − 1`（gain=1 → 1，gain=2 → 3），
/// 理想 DCG 由增益降序的前 min(|relevant|, k) 个位置构成。
#[cfg(test)]
pub fn ndcg_at_k(results: &[FusedResult], relevant: &[(String, u32)], k: usize) -> f64 {
    if relevant.is_empty() {
        return 0.0;
    }
    let rel: HashMap<&str, f64> = relevant
        .iter()
        .map(|(id, g)| (id.as_str(), 2f64.powf(*g as f64) - 1.0))
        .collect();
    let dcg: f64 = results
        .iter()
        .take(k)
        .enumerate()
        .map(|(i, r)| {
            rel.get(r.id.as_str())
                .map(|g| g / ((i + 2) as f64).log2())
                .unwrap_or(0.0)
        })
        .sum();
    let mut ideal_gains: Vec<f64> = rel.values().copied().collect();
    ideal_gains.sort_by(|a, b| b.partial_cmp(a).unwrap_or(std::cmp::Ordering::Equal));
    let idcg: f64 = ideal_gains
        .into_iter()
        .take(k)
        .enumerate()
        .map(|(i, g)| g / ((i + 2) as f64).log2())
        .sum();
    if idcg == 0.0 {
        0.0
    } else {
        dcg / idcg
    }
}

// ──────────────────────────────────────────────────────────────────────────
// W1-5 四段融合管线纯函数（Per-Arm 地板过滤 + 确定性破平局 + 纯 RRF + 通道分离时序评分）
// ──────────────────────────────────────────────────────────────────────────

/// 语义主通道权重（0.75）与时序紧密度辅助通道权重（0.25）：
/// 避免远古高语义伏笔被纯乘性时间衰减压杀，同时保持同语义下近章单调优先。
const SEMANTIC_CHANNEL_WEIGHT: f64 = 0.75;
const TEMPORAL_CHANNEL_WEIGHT: f64 = 0.25;

/// Stage 1（Per-Arm 召回过滤与确定性破平局）：
/// 过滤非有限分数与低于原始分数地板 `min_raw_score` 的噪声候选，
/// 按 `(raw_score DESC, id ASC)` 排序并重编号 `rank = 0..n` 确保同分破平局确定性。
pub fn filter_and_rank_arm(items: &[RecallItem], min_raw_score: f64) -> Vec<RecallItem> {
    let mut kept: Vec<RecallItem> = items
        .iter()
        .filter(|item| item.raw_score.is_finite() && item.raw_score >= min_raw_score)
        .cloned()
        .collect();
    kept.sort_by(|a, b| {
        b.raw_score
            .partial_cmp(&a.raw_score)
            .unwrap_or(std::cmp::Ordering::Equal)
            .then_with(|| a.id.cmp(&b.id))
    });
    for (idx, item) in kept.iter_mut().enumerate() {
        item.rank = idx;
    }
    kept
}

/// Stage 2（纯 RRF 融合）：在未叠加时间衰减前，仅按纯 RRF 相关性融合并按 `(fusion_score DESC, id ASC)`
/// 截断至 `recall_limit`，产出确定性候选 ID 集供 Stage 3 按 ID 回表水合。
pub fn stage2_pure_rrf_candidates(
    rank_const: f64,
    fts: &[RecallItem],
    vector: &[RecallItem],
    recall_limit: usize,
) -> Vec<(String, FusedAccum)> {
    let accum = rrf_fuse(rank_const, fts, vector);
    let mut entries: Vec<(String, FusedAccum)> = accum.into_iter().collect();
    entries.sort_by(|(id_a, a), (id_b, b)| {
        b.fusion_score
            .partial_cmp(&a.fusion_score)
            .unwrap_or(std::cmp::Ordering::Equal)
            .then_with(|| id_a.cmp(id_b))
    });
    if recall_limit < entries.len() {
        entries.truncate(recall_limit);
    }
    entries
}

/// 通道分离时间紧密度评分：`rrf_score * (0.75 + 0.25 * temporal_weight)`；
/// 当 `temporal_weight <= 0.0`（如未来章 `NotYetValid` 或已撤回边）时保持严格 0.0 拦截。
#[inline]
pub fn channel_separated_temporal_score(rrf_score: f64, temporal_weight: f64) -> f64 {
    if !rrf_score.is_finite() || rrf_score <= 0.0 {
        return 0.0;
    }
    if !temporal_weight.is_finite() || temporal_weight <= 0.0 {
        return 0.0;
    }
    rrf_score * (SEMANTIC_CHANNEL_WEIGHT + TEMPORAL_CHANNEL_WEIGHT * temporal_weight.min(1.0))
}

#[cfg(test)]
mod w1_5_pipeline_tests {
    use super::*;

    #[test]
    fn filter_and_rank_arm_drops_below_floor_and_breaks_ties_by_id() {
        let items = vec![
            RecallItem::new("edge::z", RecallSource::Vector, 0, 0.85, Some(1)),
            RecallItem::new("edge::a", RecallSource::Vector, 1, 0.85, Some(1)),
            RecallItem::new("edge::noise", RecallSource::Vector, 2, 0.05, Some(1)),
            RecallItem::new("edge::nan", RecallSource::Vector, 3, f64::NAN, Some(1)),
        ];
        let ranked = filter_and_rank_arm(&items, 0.1);
        assert_eq!(ranked.len(), 2);
        assert_eq!(ranked[0].id, "edge::a");
        assert_eq!(ranked[0].rank, 0);
        assert_eq!(ranked[1].id, "edge::z");
        assert_eq!(ranked[1].rank, 1);
    }

    #[test]
    fn channel_separated_scoring_preserves_ancient_high_semantic_foreshadowing() {
        // 第 1 章高语义伏笔（rrf = 1.0, d = 100, decay ≈ 0.19）
        let ancient_w = decay(100, 0.08, 0.75);
        let ancient_score = channel_separated_temporal_score(1.0, ancient_w);
        // 第 100 章低相关噪声（rrf = 0.25, d = 0, decay = 1.0）
        let recent_noise_score = channel_separated_temporal_score(0.25, 1.0);
        assert!(
            ancient_score > recent_noise_score,
            "ancient high-semantic foreshadowing ({ancient_score}) must beat recent weak noise ({recent_noise_score})"
        );
        // 同语义下近章仍严格高于远章
        let recent_same_score = channel_separated_temporal_score(1.0, 1.0);
        assert!(recent_same_score > ancient_score);
        // temporal_weight == 0.0（未来章/撤回边）严格归零
        assert_eq!(channel_separated_temporal_score(1.0, 0.0), 0.0);
        assert_eq!(channel_separated_temporal_score(0.0, 1.0), 0.0);
        assert_eq!(channel_separated_temporal_score(-0.5, 1.0), 0.0);
        assert_eq!(channel_separated_temporal_score(f64::NAN, 1.0), 0.0);
        assert_eq!(channel_separated_temporal_score(1.0, f64::NAN), 0.0);
        assert_eq!(channel_separated_temporal_score(1.0, -0.2), 0.0);
    }

    #[test]
    fn stage2_pure_rrf_candidates_truncates_and_breaks_ties_deterministically() {
        let fts = vec![
            RecallItem::new("doc::z", RecallSource::Fts, 0, 1.0, Some(1)),
            RecallItem::new("doc::b", RecallSource::Fts, 1, 0.5, Some(1)),
        ];
        let vector = vec![
            RecallItem::new("doc::a", RecallSource::Vector, 0, 1.0, Some(1)),
            RecallItem::new("doc::c", RecallSource::Vector, 1, 0.5, Some(1)),
        ];
        // doc::a and doc::z tie at fusion_score=1.0; doc::b and doc::c tie at 0.5; recall_limit=2 truncates
        let top2 = stage2_pure_rrf_candidates(1.0, &fts, &vector, 2);
        assert_eq!(top2.len(), 2);
        assert_eq!(top2[0].0, "doc::a");
        assert_eq!(top2[1].0, "doc::z");

        // Cover BitemporalValidity & TemporalIndexStatus as_str variants
        use crate::canon::bitemporal::{BitemporalValidity, TemporalIndexStatus};
        assert_eq!(BitemporalValidity::Active.as_str(), "active");
        assert_eq!(
            BitemporalValidity::StoryInvalidated.as_str(),
            "story_invalidated"
        );
        assert_eq!(
            BitemporalValidity::TransactionRetracted.as_str(),
            "transaction_retracted"
        );
        assert_eq!(BitemporalValidity::NotYetValid.as_str(), "not_yet_valid");
        assert_eq!(TemporalIndexStatus::Verified.as_str(), "verified");
        assert_eq!(TemporalIndexStatus::Unavailable.as_str(), "unavailable");
    }

    #[test]
    fn issue127_rrf_fuse_dedups_within_source_and_missing_chapter_uses_neutral_decay() {
        // 同一来源重复 ID 保留最优 rank，绝不双计贡献
        let fts = vec![
            RecallItem::new("dup", RecallSource::Fts, 2, 0.5, Some(10)),
            RecallItem::new("dup", RecallSource::Fts, 0, 1.0, Some(10)),
            RecallItem::new("dup", RecallSource::Fts, 4, 0.2, Some(10)),
        ];
        let acc = rrf_fuse(1.0, &fts, &[]);
        let dup = acc.get("dup").expect("dup entry");
        assert_eq!(dup.fts_rank, Some(0));
        assert!((dup.fusion_score - 1.0).abs() < 1e-12);

        // 缺章号条目在 at_chapter=Some 时获得中性衰减（低于同章 1.0，高于远古 d=100）
        let cfg = SearchConfig::default();
        assert!((cfg.rrf_rank_const - 1.0).abs() < 1e-12);
        let items = vec![
            RecallItem::new("same-ch", RecallSource::Fts, 0, 1.0, Some(50)),
            RecallItem::new("missing-ch", RecallSource::Fts, 0, 1.0, None),
            RecallItem::new("far-ch", RecallSource::Fts, 0, 1.0, Some(1)),
        ];
        let mut map = HashMap::new();
        for item in items {
            let mut single = rrf_fuse(cfg.rrf_rank_const, &[item], &[]);
            for (k, v) in single.drain() {
                map.insert(k, v);
            }
        }
        let decayed = window_decay(map.clone(), Some(50), &cfg);
        let by_id: HashMap<&str, f64> = decayed
            .iter()
            .map(|r| (r.id.as_str(), r.decayed_score))
            .collect();
        assert!(by_id["same-ch"] > by_id["missing-ch"]);
        assert!(by_id["missing-ch"] > by_id["far-ch"]);

        // 通道分离版本同步应用中性衰减且保持远古高语义高于极低乘性衰减
        let sep = window_decay_channel_separated(map, Some(50), &cfg);
        let sep_by_id: HashMap<&str, f64> = sep
            .iter()
            .map(|r| (r.id.as_str(), r.decayed_score))
            .collect();
        assert!(sep_by_id["same-ch"] > sep_by_id["missing-ch"]);
        assert!(sep_by_id["far-ch"] > by_id["far-ch"]);
    }
}
