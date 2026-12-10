// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

//! Canon 命令响应 DTO（自 `commands_core.rs` 剥离以保持单文件体积处于棘轮阈值内）。

use serde::{Deserialize, Serialize};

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
}
