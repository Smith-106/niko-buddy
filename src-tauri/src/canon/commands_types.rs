// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

//! Canon 命令响应 DTO（自 `commands_core.rs` 剥离以保持单文件体积处于棘轮阈值内）。

use serde::{Deserialize, Serialize};

use crate::canon::search::CacheKey;
use crate::canon::types::{CanonEdge, CanonEpisode, SupersedeResult};

/// `canon_query` 响应。
#[derive(Debug, Clone, Serialize)]
pub struct CanonQueryResponse {
    /// 过滤后的边集（时态 + 认知轴 + 类别 + 谓词 + 端点）。
    /// 分页时（filter.offset = Some）为当前页。
    pub edges: Vec<CanonEdge>,
    /// 过滤后全量计数（v2.8 P1-2）：分页时 = 幸存集全量（供分页器）；
    /// 无分页（offset = None，旧行为）= edges.len()（与 episodes 契约一致）。
    pub total: usize,
    /// 当前项目 canon revision（读路径返回当前值，供缓存失效判定）。
    pub max_revision: u64,
}

/// `canon_facts_known_by` 分页响应（P1-1：offset/limit/total）。
#[derive(Debug, Clone, Serialize)]
pub struct CanonFactsKnownByResponse {
    /// 当前页边集（offset/limit 截取后）。
    pub edges: Vec<CanonEdge>,
    /// 该 POV 全量边计数（分页器用；无分页时 = edges.len()）。
    pub total: usize,
    /// 当前项目 canon revision。
    pub max_revision: u64,
}

/// `canon_query_batch` 响应（多查询单次 invoke）。
#[derive(Debug, Clone, Serialize)]
pub struct CanonQueryBatchResponse {
    /// 与入参 `filters` 顺序一一对应的结果集（分页 filter 时为当前页）。
    pub results: Vec<Vec<CanonEdge>>,
    /// 与 `results` 下标一一对应的过滤后全量计数（v2.8 P1-2；
    /// 无分页 filter 时 = results[i].len()）。供 canonEditor 服务端分页器消费。
    pub totals: Vec<usize>,
    /// 当前项目 canon revision。
    pub max_revision: u64,
}

/// `canon_ingest_episode` 写响应。
#[derive(Debug, Clone, Serialize)]
pub struct CanonWriteResponse {
    /// 是否实际写入（false = 同 (chapter, digest) 已存在，幂等跳过）。
    pub inserted: bool,
    /// 写后 revision（自增后）。
    pub max_revision: u64,
}

/// `canon_supersede_edges` 写响应。
#[derive(Debug, Clone, Serialize)]
pub struct CanonSupersedeResponse {
    /// 批量 supersede 结果（封顶数/插入数/缺失 id）。
    pub result: SupersedeResult,
    /// 写后 revision（自增后）。
    pub max_revision: u64,
}

/// `canon_upsert_entities` 批量写入响应。
#[derive(Debug, Clone, Serialize)]
pub struct CanonUpsertEntitiesResponse {
    /// 实际去重后写入/覆盖的实体条数。
    pub upserted: usize,
    /// 写后 revision（写入 > 0 时自增）。
    pub max_revision: u64,
    /// #202.7: 若向量索引同步失败，透传非空告警文案并标记待重建。
    #[serde(skip_serializing_if = "Option::is_none")]
    pub vector_sync_warning: Option<String>,
    /// #202.7: 是否已持久化 dirty/`pending-reindex` 标记以待后续自动补同步。
    #[serde(default)]
    pub vector_reindex_pending: bool,
}

/// `canon_query_episodes` 读响应（DEBT-20260621-30b）。
#[derive(Debug, Clone, Serialize)]
pub struct CanonQueryEpisodesResponse {
    /// 该章 episode 行（分页时为当前页）。
    pub episodes: Vec<CanonEpisode>,
    /// 该章全量 episode 计数（分页器用；无分页时 = episodes.len()）。
    pub total: usize,
    /// 当前项目 canon revision。
    pub max_revision: u64,
}

/// `canon_search` 单条命中投影（F-13 边界：绝不暴露 `known_by` / `digest`）。
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CanonSearchHit {
    pub id: String,
    /// 来源类型：`"entity"` | `"episode"` | `"edge"`。
    pub kind: String,
    /// 细分类型：实体类型 / `"episode"` / edge_kind 小写。
    pub entity_type: String,
    pub title: String,
    pub snippet: String,
    pub reference_chapter: Option<i32>,
    pub score: f64,
    /// W0-8: 边命中的双时态有效性状态（`"active"` / `"story_invalidated"`），实体/章节快照为 `None`。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub temporal_status: Option<String>,
}

/// `canon_search` 响应（含缓存命中诊断、当前 `max_revision`、图检索截断与降级声明）。
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CanonSearchResponse {
    pub hits: Vec<CanonSearchHit>,
    pub cache_hit: bool,
    pub max_revision: u64,
    #[serde(default)]
    pub graph_truncated: bool,
    #[serde(default)]
    pub truncation_reason: Option<String>,
    /// DEF-044: FTS / 向量召回 / 行水合任一阶段发生降级错误时为 true（且禁止写入 revision 缓存）。
    #[serde(default)]
    pub degraded: bool,
    /// W0-8: 双时态索引核验状态（`"verified"` | `"unavailable"`）。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub temporal_index_status: Option<String>,
}

pub(crate) struct GraphExpansionOutcome {
    pub(crate) neighbor_ids: Vec<String>,
    pub(crate) truncated: bool,
    pub(crate) reason: Option<String>,
    pub(crate) temporal_index_unavailable: bool,
    pub(crate) temporal_index_error: Option<String>,
}

pub(crate) fn embedding_cache_hash(embedding: Option<&[f32]>) -> Option<String> {
    let vec = embedding.filter(|v| !v.is_empty())?;
    let mut hash: u64 = 0xcbf29ce484222325;
    hash ^= vec.len() as u64;
    hash = hash.wrapping_mul(0x100000001b3);
    for &x in vec {
        hash ^= x.to_bits() as u64;
        hash = hash.wrapping_mul(0x100000001b3);
    }
    Some(format!("{:016x}", hash))
}

pub(crate) fn hit_matches_filters(
    hit: &CanonSearchHit,
    chapter_min: Option<i32>,
    chapter_max: Option<i32>,
    entity_type_norm: Option<&str>,
) -> bool {
    if let Some(min) = chapter_min {
        if hit.reference_chapter.is_some_and(|ch| ch < min) {
            return false;
        }
    }
    if let Some(max) = chapter_max {
        if hit.reference_chapter.is_some_and(|ch| ch > max) {
            return false;
        }
    }
    if let Some(et) = entity_type_norm {
        if !hit.kind.eq_ignore_ascii_case(et) && !hit.entity_type.eq_ignore_ascii_case(et) {
            return false;
        }
    }
    true
}

/// POV 认知过滤（与 `canon_facts_known_by` 及 `canon-scope-policy.ts` 对齐）：
/// 无 POV、边 `known_by` 为空或含通配符 `"*"` 时可见；否则仅当精确包含 `pov` 时可见。
/// 严守 F-13：`known_by` 仅在服务端内存过滤，绝不进入 `fts_text` 或序列化命中结果。
pub(crate) fn edge_visible_to_pov(edge: &CanonEdge, pov: Option<&str>) -> bool {
    let Some(pov) = pov else {
        return true;
    };
    if edge.known_by.is_empty() || edge.known_by.iter().any(|k| k == "*") {
        return true;
    }
    edge.is_known_by(pov)
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn build_search_cache_key(
    trimmed: &str,
    entity_type_norm: Option<&str>,
    chapter_min: Option<i32>,
    chapter_max: Option<i32>,
    top_k: usize,
    vec_hash: Option<String>,
    pov_norm: Option<&str>,
    include_story_invalidated: bool,
    strict_bitemporal: bool,
    rev: u64,
) -> CacheKey {
    CacheKey {
        filter_canonical: serde_json::json!({
            "q": trimmed.to_lowercase(),
            "entity_type": entity_type_norm,
            "chapter_min": chapter_min,
            "chapter_max": chapter_max,
            "limit": top_k,
            "vec_hash": vec_hash,
            "pov": pov_norm,
            "include_story_invalidated": include_story_invalidated,
            "strict_bitemporal": strict_bitemporal,
        })
        .to_string(),
        at_chapter: chapter_max,
        canon_revision: rev,
    }
}
