// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

//! MOD-10-rust：Canon 真双时态（Bi-temporal）事务轴过滤、时间紧密度权重与失效辅助。
//!
//! 明确区分两条正交时间轴：
//! 1. **故事世界时态（Valid Time）**：`valid_at` .. `invalid_at`（章节号）
//!    - 仅封顶 `invalid_at`（`expired_at == None`）表示「故事内状态自然演进失效」
//!      （例如某剑在第 5 章折断），第 1~4 章依然属于正史历史事实。
//! 2. **现实事务时间（Transaction Time）**：`created_at` .. `expired_at`（Unix seconds）
//!    - 设置 `expired_at` 表示「现实现改稿/纠错撤回」，在当前现实视角下不再属于有效正史，
//!      仅在显式 `as_of_txn_time` 回溯或 `include_txn_retracted = true` 时可见。

use std::collections::HashMap;

use serde::{Deserialize, Serialize};

use crate::canon::search_scoring::{chapter_distance, decay, FusedAccum, FusedResult};
use crate::canon::types::CanonEdge;

/// 双时态边语义状态分类。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum BitemporalValidity {
    /// 故事窗内有效且现实事务未撤回。
    Active,
    /// 故事内已失效（已到 `invalid_at`），但未被现实现改稿撤回。
    StoryInvalidated,
    /// 现实事务已撤回（已到 `expired_at`），不属当前有效版本。
    TransactionRetracted,
    /// 尚未到达故事生效章节（`at_chapter < valid_at`）。
    NotYetValid,
}

impl BitemporalValidity {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Active => "active",
            Self::StoryInvalidated => "story_invalidated",
            Self::TransactionRetracted => "transaction_retracted",
            Self::NotYetValid => "not_yet_valid",
        }
    }
}

/// W0-8: 双时态索引校验状态（向 TS 侧显式声明时序过滤是否完成核验，禁止静默假绿）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TemporalIndexStatus {
    /// 双时态索引已完整核验。
    Verified,
    /// 双时态边存储查询失败，结果未经过完整时序核验（降级或 Fail-Closed）。
    Unavailable,
}

impl TemporalIndexStatus {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Verified => "verified",
            Self::Unavailable => "unavailable",
        }
    }
}

/// 真双时态查询过滤器（区分故事内失效 vs 现实现改稿撤回）。
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct BitemporalFilter {
    /// 目标故事章节；`None` 表示不限章节号（仅看未封顶或全量）。
    pub at_chapter: Option<i32>,
    /// 现实事务时刻（Unix seconds）；`None` 表示最新现实态（任意 `expired_at.is_some()` 视为撤回）。
    pub as_of_txn_time: Option<i64>,
    /// 是否保留故事内已失效边（历史正史回忆）。
    pub include_story_invalidated: bool,
    /// 是否保留现实现改稿撤回边（审计/修订回溯）。
    pub include_txn_retracted: bool,
}

/// 时间紧密度权重配置（复用 Canon 冻结衰减形式 `1 / (1 + alpha * d)^beta`）。
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct TemporalProximityConfig {
    pub chapter_decay_alpha: f64,
    pub chapter_decay_beta: f64,
    /// 故事内失效边相对活跃边的折扣因子。
    pub story_invalidated_factor: f64,
    /// 现实现改稿撤回边的默认权重（0.0 = 不参与当前检索加权）。
    pub txn_retracted_factor: f64,
}

impl Default for TemporalProximityConfig {
    fn default() -> Self {
        Self {
            chapter_decay_alpha: 0.08,
            chapter_decay_beta: 0.75,
            story_invalidated_factor: 0.65,
            txn_retracted_factor: 0.0,
        }
    }
}

impl TemporalProximityConfig {
    /// 与 [`crate::canon::search_scoring::SearchConfig`] 的衰减系数对齐构造紧密度配置。
    pub fn from_decay(alpha: f64, beta: f64) -> Self {
        Self {
            chapter_decay_alpha: alpha,
            chapter_decay_beta: beta,
            ..Self::default()
        }
    }
}

/// 判定边在 `as_of_txn_time` 时刻是否已被录入。
#[inline]
pub fn is_created_as_of(edge: &CanonEdge, as_of_txn_time: Option<i64>) -> bool {
    match (as_of_txn_time, edge.created_at) {
        (Some(t), Some(c)) => c <= t,
        _ => true,
    }
}

/// 判定边在 `as_of_txn_time` 视角下是否已被现实改稿撤回。
#[inline]
pub fn is_txn_retracted(edge: &CanonEdge, as_of_txn_time: Option<i64>) -> bool {
    match (as_of_txn_time, edge.expired_at) {
        (Some(t), Some(exp)) => t >= exp,
        (None, Some(_)) => true,
        (_, None) => false,
    }
}

/// 分类边在指定故事章节与现实事务时刻的双时态状态。
pub fn classify_bitemporal(
    edge: &CanonEdge,
    at_chapter: Option<i32>,
    as_of_txn_time: Option<i64>,
) -> BitemporalValidity {
    if is_txn_retracted(edge, as_of_txn_time) {
        return BitemporalValidity::TransactionRetracted;
    }
    match at_chapter {
        Some(ch) => {
            if edge.valid_at.is_some_and(|v| ch < v) {
                BitemporalValidity::NotYetValid
            } else if edge.invalid_at.is_some_and(|inv| ch >= inv) {
                BitemporalValidity::StoryInvalidated
            } else {
                BitemporalValidity::Active
            }
        }
        None => {
            if edge.invalid_at.is_some() {
                BitemporalValidity::StoryInvalidated
            } else {
                BitemporalValidity::Active
            }
        }
    }
}

/// 判定边是否满足真双时态过滤条件。
pub fn edge_matches_bitemporal(edge: &CanonEdge, filter: &BitemporalFilter) -> bool {
    if !is_created_as_of(edge, filter.as_of_txn_time) {
        return false;
    }
    match classify_bitemporal(edge, filter.at_chapter, filter.as_of_txn_time) {
        BitemporalValidity::Active => true,
        BitemporalValidity::StoryInvalidated => filter.include_story_invalidated,
        BitemporalValidity::TransactionRetracted => filter.include_txn_retracted,
        BitemporalValidity::NotYetValid => false,
    }
}

/// 按双时态过滤切片并返回克隆集合。
pub fn filter_edges_bitemporal(edges: &[CanonEdge], filter: &BitemporalFilter) -> Vec<CanonEdge> {
    edges
        .iter()
        .filter(|e| edge_matches_bitemporal(e, filter))
        .cloned()
        .collect()
}

/// 计算时间紧密度权重（支持外部回退参考章节，供 RRF 融合评分与直接调用方共享口径）。
pub fn temporal_proximity_weight_with_fallback(
    edge: &CanonEdge,
    at_chapter: Option<i32>,
    as_of_txn_time: Option<i64>,
    cfg: &TemporalProximityConfig,
    fallback_ref_chapter: Option<i32>,
) -> f64 {
    if !is_created_as_of(edge, as_of_txn_time) {
        return 0.0;
    }
    let validity = classify_bitemporal(edge, at_chapter, as_of_txn_time);
    let factor = match validity {
        BitemporalValidity::Active => 1.0,
        BitemporalValidity::StoryInvalidated => cfg.story_invalidated_factor,
        BitemporalValidity::TransactionRetracted => return cfg.txn_retracted_factor,
        BitemporalValidity::NotYetValid => return 0.0,
    };

    let ref_ch = edge
        .source_chapter
        .or(edge.reference_time)
        .or(edge.valid_at)
        .or(fallback_ref_chapter);
    let d = crate::canon::search_scoring::chapter_distance(at_chapter, ref_ch);
    let base =
        crate::canon::search_scoring::decay(d, cfg.chapter_decay_alpha, cfg.chapter_decay_beta);
    base * factor
}

/// 计算时间紧密度权重：结合故事章节距离衰减与双时态状态折扣。
pub fn temporal_proximity_weight(
    edge: &CanonEdge,
    at_chapter: Option<i32>,
    as_of_txn_time: Option<i64>,
    cfg: &TemporalProximityConfig,
) -> f64 {
    temporal_proximity_weight_with_fallback(edge, at_chapter, as_of_txn_time, cfg, None)
}

/// 校验封顶章节不早于生效章节（`cap_chapter >= valid_at`）。
pub fn validate_cap_chapter(edge: &CanonEdge, cap_chapter: i32) -> Result<(), String> {
    if let Some(valid_at) = edge.valid_at {
        if cap_chapter < valid_at {
            return Err(format!(
                "invalid invalidate_edge cap_chapter: edge {} has valid_at {} > cap_chapter {}",
                edge.id, valid_at, cap_chapter
            ));
        }
    }
    Ok(())
}

/// 单调封顶辅助：若已有 `invalid_at <= cap_chapter` 则幂等跳过返回 `false`；
/// 否则更新 `invalid_at = Some(cap_chapter)`，若提供 `txn_expired_secs` 且尚未置 `expired_at` 则落戳。
pub fn apply_monotonic_story_cap(
    edge: &mut CanonEdge,
    cap_chapter: i32,
    txn_expired_secs: Option<i64>,
) -> bool {
    if let Some(existing) = edge.invalid_at {
        if existing <= cap_chapter {
            return false;
        }
    }
    edge.invalid_at = Some(cap_chapter);
    if let Some(secs) = txn_expired_secs {
        if edge.expired_at.is_none() {
            edge.expired_at = Some(secs);
        }
    }
    true
}

/// 仅标记故事内自然演进失效（写 `invalid_at`，保持 `expired_at` 为 `None` 以保留正史历史）。
#[cfg(test)]
pub fn invalidate_in_story(edge: &mut CanonEdge, cap_chapter: i32) -> Result<bool, String> {
    validate_cap_chapter(edge, cap_chapter)?;
    Ok(apply_monotonic_story_cap(edge, cap_chapter, None))
}

/// 标记现实现改稿撤回（写 `expired_at`，保留故事章节区间供审计回溯）。
#[cfg(test)]
pub fn retract_transaction(edge: &mut CanonEdge, txn_secs: i64) -> bool {
    if edge.expired_at.is_some_and(|existing| existing <= txn_secs) {
        return false;
    }
    edge.expired_at = Some(txn_secs);
    true
}

/// 对 RRF 融合累加项按双时态边时间紧密度与事务轴撤回语义加权（非边项回退标准窗口衰减）。
pub fn score_fused_with_temporal_proximity(
    accum: HashMap<String, FusedAccum>,
    edges: &HashMap<String, CanonEdge>,
    at_chapter: Option<i32>,
    as_of_txn_time: Option<i64>,
    cfg: &TemporalProximityConfig,
    fallback_alpha: f64,
    fallback_beta: f64,
) -> Vec<FusedResult> {
    accum
        .into_iter()
        .map(|(id, a)| {
            let maybe_edge = edges
                .get(&id)
                .or_else(|| id.strip_prefix("edge::").and_then(|raw| edges.get(raw)));
            if let Some(edge) = maybe_edge {
                let ref_ch = edge
                    .source_chapter
                    .or(edge.reference_time)
                    .or(edge.valid_at)
                    .or(a.reference_chapter);
                let d = chapter_distance(at_chapter, ref_ch);
                let w = temporal_proximity_weight_with_fallback(
                    edge,
                    at_chapter,
                    as_of_txn_time,
                    cfg,
                    a.reference_chapter,
                );
                FusedResult {
                    decayed_score: a.fusion_score * w,
                    fusion_score: a.fusion_score,
                    fts_rank: a.fts_rank,
                    vector_rank: a.vector_rank,
                    chapter_distance: d,
                    id,
                }
            } else {
                let d = chapter_distance(at_chapter, a.reference_chapter);
                let w = decay(d, fallback_alpha, fallback_beta);
                FusedResult {
                    decayed_score: a.fusion_score * w,
                    fusion_score: a.fusion_score,
                    fts_rank: a.fts_rank,
                    vector_rank: a.vector_rank,
                    chapter_distance: d,
                    id,
                }
            }
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::canon::types::EdgeKind;

    fn mk_edge(id: &str, valid_at: Option<i32>, invalid_at: Option<i32>) -> CanonEdge {
        let mut e = CanonEdge::new(id, "hero", "sword", "holds", EdgeKind::WorldFact);
        e.valid_at = valid_at;
        e.invalid_at = invalid_at;
        e.source_chapter = valid_at;
        e
    }

    #[test]
    fn old_json_without_expired_at_deserializes_with_none_and_matches_active() {
        let legacy_json = r#"{
            "id": "legacy-edge-1",
            "source_id": "林渊",
            "target_id": "玄铁剑",
            "predicate": "持有",
            "edge_kind": "world_fact",
            "valid_at": 1
        }"#;
        let edge: CanonEdge = serde_json::from_str(legacy_json).unwrap();
        assert_eq!(edge.expired_at, None);
        assert_eq!(edge.created_at, None);

        let active = filter_edges_bitemporal(
            std::slice::from_ref(&edge),
            &BitemporalFilter {
                at_chapter: Some(4),
                ..Default::default()
            },
        );
        assert_eq!(active.len(), 1);
        assert_eq!(active[0].id, "legacy-edge-1");
    }

    #[test]
    fn distinguishes_story_invalidation_from_transaction_retraction() {
        // e_story：故事第 1 章生效，第 5 章折断（故事内失效），未被作者改稿撤回（expired_at = None）
        let mut e_story = mk_edge("story-broken", Some(1), None);
        e_story.created_at = Some(1_000);
        assert!(invalidate_in_story(&mut e_story, 5).unwrap());
        assert_eq!(e_story.expired_at, None);

        // e_retcon：曾写下第 1 章持有秘宝，后来在现实时间 t=2_000 被作者改稿撤回（expired_at = Some(2_000)）
        let mut e_retcon = mk_edge("retcon-draft", Some(1), None);
        e_retcon.created_at = Some(1_000);
        assert!(retract_transaction(&mut e_retcon, 2_000));
        assert_eq!(e_retcon.expired_at, Some(2_000));

        let pool = vec![e_story, e_retcon];

        // 1) 在第 3 章以当前最新现实视角查询：故事失效边在第 3 章仍属有效正史；改稿撤回边已被过滤！
        let ch3_latest = filter_edges_bitemporal(
            &pool,
            &BitemporalFilter {
                at_chapter: Some(3),
                as_of_txn_time: None,
                include_story_invalidated: false,
                include_txn_retracted: false,
            },
        );
        assert_eq!(
            ch3_latest.iter().map(|e| e.id.as_str()).collect::<Vec<_>>(),
            vec!["story-broken"]
        );

        // 2) 在第 7 章查历史正史（include_story_invalidated = true，但仍不放行改稿撤回）：
        //    仅故事失效边被召回，改稿撤回边绝不混入！
        let ch7_history = filter_edges_bitemporal(
            &pool,
            &BitemporalFilter {
                at_chapter: Some(7),
                as_of_txn_time: None,
                include_story_invalidated: true,
                include_txn_retracted: false,
            },
        );
        assert_eq!(
            ch7_history
                .iter()
                .map(|e| e.id.as_str())
                .collect::<Vec<_>>(),
            vec!["story-broken"]
        );

        // 3) 现实时间回溯到改稿前 t=1_500 查询第 3 章：改稿撤回边当时尚未撤回，两条均可见
        let ch3_as_of_1500 = filter_edges_bitemporal(
            &pool,
            &BitemporalFilter {
                at_chapter: Some(3),
                as_of_txn_time: Some(1_500),
                include_story_invalidated: false,
                include_txn_retracted: false,
            },
        );
        assert_eq!(
            ch3_as_of_1500
                .iter()
                .map(|e| e.id.as_str())
                .collect::<Vec<_>>(),
            vec!["story-broken", "retcon-draft"]
        );
    }

    #[test]
    fn temporal_proximity_weight_orders_recent_active_above_distant_and_retracted() {
        let cfg = TemporalProximityConfig::default();
        let near_active = mk_edge("near", Some(9), None);
        let far_active = mk_edge("far", Some(1), None);
        let mut near_story_invalid = mk_edge("invalid", Some(9), Some(10));
        near_story_invalid.expired_at = None;
        let mut retracted = mk_edge("retracted", Some(9), None);
        retracted.expired_at = Some(2_000);

        let w_near = temporal_proximity_weight(&near_active, Some(10), None, &cfg);
        let w_far = temporal_proximity_weight(&far_active, Some(10), None, &cfg);
        let w_inv = temporal_proximity_weight(&near_story_invalid, Some(10), None, &cfg);
        let w_ret = temporal_proximity_weight(&retracted, Some(10), None, &cfg);

        assert!(w_near > w_far);
        assert!(w_near > w_inv);
        assert!(w_inv > 0.0);
        assert_eq!(w_ret, 0.0);
    }

    #[test]
    fn temporal_proximity_respects_not_yet_valid_and_as_of_txn_time_rollback() {
        let cfg = TemporalProximityConfig::from_decay(0.1, 1.0);
        let mut edge = mk_edge("sword-arc", Some(5), Some(8));
        edge.created_at = Some(1_000);
        edge.expired_at = Some(2_000);

        // 故事尚未到第 5 章 → 0.0
        assert_eq!(
            temporal_proximity_weight(&edge, Some(3), Some(1_500), &cfg),
            0.0
        );
        // 现实时间回溯到撤回前 (t=1_500) 且故事第 6 章活跃 → 对齐 search_scoring::decay(1, 0.1, 1.0)
        let w_active = temporal_proximity_weight(&edge, Some(6), Some(1_500), &cfg);
        assert!((w_active - crate::canon::search_scoring::decay(1, 0.1, 1.0)).abs() < 1e-12);
        // 当前最新现实态 (None) 下已撤回 → 0.0
        assert_eq!(temporal_proximity_weight(&edge, Some(6), None, &cfg), 0.0);
    }

    #[test]
    fn score_fused_with_temporal_proximity_uses_fallback_reference_chapter() {
        let cfg = TemporalProximityConfig::from_decay(0.1, 1.0);
        let edge = CanonEdge::new("edge-no-ref", "hero", "sword", "holds", EdgeKind::WorldFact);
        assert_eq!(edge.source_chapter, None);
        assert_eq!(edge.reference_time, None);
        assert_eq!(edge.valid_at, None);

        let mut edges = HashMap::new();
        edges.insert(edge.id.clone(), edge.clone());

        let mut accum = HashMap::new();
        accum.insert(
            "edge::edge-no-ref".to_string(),
            FusedAccum {
                fusion_score: 2.0,
                fts_rank: Some(0),
                vector_rank: None,
                reference_chapter: Some(7),
            },
        );

        let results =
            score_fused_with_temporal_proximity(accum, &edges, Some(10), None, &cfg, 0.1, 1.0);
        assert_eq!(results.len(), 1);
        assert_eq!(results[0].chapter_distance, 3);
        let expected_w =
            temporal_proximity_weight_with_fallback(&edge, Some(10), None, &cfg, Some(7));
        assert!((results[0].decayed_score - 2.0 * expected_w).abs() < 1e-12);
        let expected_decay = crate::canon::search_scoring::decay(3, 0.1, 1.0);
        assert!((expected_w - expected_decay).abs() < 1e-12);
    }
}

#[cfg(test)]
#[path = "bitemporal_w3c6_tests.rs"]
mod w3c6_tests;
