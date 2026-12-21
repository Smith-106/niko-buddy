// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

//! Canon 混合检索 + RRF 融合 + 窗口衰减 + 查询缓存 + 读侧图遍历（T12）。
//!
//! 蓝图 §6 T12 / §9 信号因子 ⑤ / F-18 / A-06。本模块依赖 T11
//! [`crate::canon::store`] 与 [`crate::canon::types`]，沿用其
//! **纯逻辑层 + LanceDB IO 层** 二分（与 `store.rs` 同构）。
//!
//! ## 职责分层
//!   1. **纯逻辑层**（无 IO，`cargo test` + proptest 全覆盖）：
//!      - [`rrf_fuse`]：自实现 Reciprocal Rank Fusion（rank_const 起点 = 1）。
//!      - [`decay`] / [`window_decay`]：窗口衰减，函数形式冻结
//!        `decay(d) = 1 / (1 + α·d)^β`（α/β 入 [`SearchConfig`]）。
//!      - [`CanonSearchEngine`]：编排 fuse → decay → 排序 → topK。
//!      - [`CanonQueryCache`]：查询结果缓存，键 = `(filter_canonical,
//!        at_chapter, canon_revision)`；revision 自增即整缓存失效。
//!      - [`tokenizer_verdict`]：T04 spike §4 分词器裁决规则（中文 FTS 通道）。
//!      - [`CanonGraph`]：petgraph 读侧遍历（BFS depth=3 / 连通分量 / 拓扑序）。
//!      - **T32 additive**：[`WindowDecayTable`]（窗口衰减表预计算纯函数）、
//!        [`sweep_decay_params`]（α/β 参数扫，形式不换、非照搬 graphiti）、
//!        CanonGraph 物化邻接表（构建时一次预计算，BFS 每跳 O(1) 取邻居）、
//!        性能基准（`perf_tests` 模块，延迟基线入测试断言）。
//!   2. **LanceDB IO 层** [`CanonSearch`]：包装 [`CanonStore`]，对外提供
//!      `fts_query`（SQL 谓词召回 + Rust 精细过滤）与 `vector_query`
//!      （`Table::vector_search`，与 `vectorstore.rs` 同源 API）。
//!      IPC 命令注册在 T13 `commands.rs`（canon/ 目录）。
//!
//! ## RRF 常量对照（入 decision-log）
//!   - **TS 侧**（`src/lib/novel/search-adapter.ts`）多源 wiki 检索：
//!     `contribution = weight / (SOURCE_RRF_K=60 + sourceRank + 1)`，K=60 适配
//!     多源大池（caption/wiki/canon 等），sourceRank 0-based，`+1` 等价
//!     rank_const=1。
//!   - **Rust 侧**（本模块）canon 小池双源（FTS + 向量）融合：
//!     `score = Σ 1 / (rrf_rank_const + rank)`，rank_const **起点 = 1**
//!     （蓝图 §6 T12 / A-06）。两者同属 RRF 家族，差异在池规模与源数：
//!     TS 用大 K=60 平滑多源噪声，Rust canon 用紧 rank_const=1 保留头部精度。
//!     A-06（P5）若 Niko Buddy 召回池实测调参劣化 → 保留 rank_const=1（蓝图兜底）。
//!
//! ## 分词器裁决（T04 spike §4）
//!   LanceDB 内置 tokenizer 对中文默认空格分词（召回退化）。裁决规则：
//!   若 LanceDB 自定义 tokenizer 通道召回 ≥ jieba 基线 ×(1 − 容差 0.05)
//!   → 采纳内置通道（少一层依赖）；否则降级 jieba-rs / tantivy-jieba。
//!   [`tokenizer_verdict`] 纯函数落档该规则，首日验证复用 T04 结论。
//!
//! ## 设计约束（Niko Buddy 执行纪律）
//!   - 不修改 T11 已落地文件（`store.rs` / `types.rs`）；只新增 +
//!     `lib.rs` 注册一行（`mod canon;`）。本文件位于 `src-tauri/src/canon/`
//!     与 `store.rs` / `types.rs` 同层（非 IPC 命令模块）；T13 `commands.rs`
//!     同域并包装本模块的 async 函数。
//!   - 不引入第二份会话状态文件；canon_revision 复用 `CanonStore` 的写入计数
//!     语义（ingest/supersede 触发自增），缓存层只持有内存计数副本。

use std::collections::{HashMap, HashSet, VecDeque};

use petgraph::graph::{DiGraph, NodeIndex};
use petgraph::visit::EdgeRef;

use crate::canon::bitemporal::{score_fused_with_temporal_proximity, TemporalProximityConfig};
use crate::canon::store_state::{
    edge_fts_text, entity_fts_text, episode_fts_text, tokenize_fts_query,
};
use crate::canon::types::{CanonEdge, CanonEdgeFilter, CanonEntity, CanonEpisode};
use crate::err_ctx::ResultCtxExt;

// M1-2 / T32: retrieval scoring pure layer in `search_scoring.rs` (re-exported for API stability).
#[cfg(test)]
pub use super::search_scoring::decay;
#[cfg(test)]
pub use super::search_scoring::WindowDecayTable;
pub use super::search_scoring::{
    ndcg_at_k, rrf_fuse, window_decay, FusedResult, RecallItem, RecallSource, SearchConfig,
};

// ──────────────────────────────────────────────────────────────────────────
// α/β 参数扫（T32：Niko Buddy 召回池重调参；形式不换，非照搬 graphiti）
// ──────────────────────────────────────────────────────────────────────────
//
// 蓝图 A-06 兑现路径：rank_const 保持 1 不动；只扫窗口衰减 (α, β)，衰减
// 函数形式维持 `1/(1+α·d)^β` 冻结——不引入 graphiti 的指数/半衰期等新
// 形式（ADR-20 纪律：提取「调参在自有召回池上做」的模式，不照搬其函数
// 形式）。真实 LanceDB 召回池接入前的调参底座为确定性 Niko Buddy 形态代理池
// （见 tests::t32_retune_tests::niko_buddy_recall_pool）；重调参结论与债务边界
// 落 docs/decision-log/。

/// 参数扫评估用的单条查询样本（Niko Buddy 召回池代理的最小单元）。
#[derive(Debug, Clone)]
pub struct RecallCase {
    /// 查询名（诊断用）。
    pub name: String,
    pub fts: Vec<RecallItem>,
    pub vector: Vec<RecallItem>,
    pub at_chapter: Option<i32>,
    /// 人工标注相关 id 集合（分级增益：(id, gain)，gain ≥ 1；池构造保证非空）。
    /// 分级而非二元：Niko Buddy 产品语义下近章活跃事实（gain 高）比远期回调
    /// （gain 低）更相关——窗口衰减的调参目标正是这种近章优先序。
    pub relevant: Vec<(String, u32)>,
}

/// 单个 (α, β) 候选在池上的平均 NDCG@k。
#[derive(Debug, Clone, PartialEq)]
pub struct DecaySweepCandidate {
    pub alpha: f64,
    pub beta: f64,
    pub mean_ndcg: f64,
}

/// 参数扫报告：候选按 mean_ndcg 降序（平分时 α 升序、β 升序 → 确定性）。
#[derive(Debug, Clone, PartialEq)]
pub struct DecaySweepReport {
    pub candidates: Vec<DecaySweepCandidate>,
}

impl DecaySweepReport {
    pub fn best(&self) -> Option<&DecaySweepCandidate> {
        self.candidates.first()
    }

    /// 按 (α, β) 精确取候选（浮点精确匹配，供测试回查网格点）。
    pub fn candidate_at(&self, alpha: f64, beta: f64) -> Option<&DecaySweepCandidate> {
        self.candidates
            .iter()
            .find(|c| c.alpha == alpha && c.beta == beta)
    }
}

/// 在召回池上扫描 (α, β)：对每个候选用冻结形式重建引擎跑全池，取平均
/// NDCG@k。`rrf_rank_const` 沿用 [`SearchConfig::default`]（A-06：保持 1，
/// 不入扫参）。返回报告按 mean_ndcg 降序排列（确定性平分裁决）。
///
/// 形式不换（蓝图 §9 因子 ⑤）：每个候选拼装的仍是同一 `decay(d)` 闭式，
/// 只改参数——与 graphiti 的多形式族（指数/线性/半衰期）无关。
pub fn sweep_decay_params(
    pool: &[RecallCase],
    alphas: &[f64],
    betas: &[f64],
    top_k: usize,
) -> DecaySweepReport {
    let mut candidates = Vec::with_capacity(alphas.len() * betas.len());
    for &alpha in alphas {
        for &beta in betas {
            let engine = CanonSearchEngine::new(SearchConfig {
                decay_alpha: alpha,
                decay_beta: beta,
                ..SearchConfig::default()
            });
            let total: f64 = pool
                .iter()
                .map(|case| {
                    let ranked = engine.search(&case.fts, &case.vector, case.at_chapter, top_k);
                    ndcg_at_k(&ranked, &case.relevant, top_k)
                })
                .sum();
            let mean_ndcg = if pool.is_empty() {
                0.0
            } else {
                total / pool.len() as f64
            };
            candidates.push(DecaySweepCandidate {
                alpha,
                beta,
                mean_ndcg,
            });
        }
    }
    candidates.sort_by(|a, b| {
        b.mean_ndcg
            .partial_cmp(&a.mean_ndcg)
            .unwrap_or(std::cmp::Ordering::Equal)
            .then_with(|| {
                a.alpha
                    .partial_cmp(&b.alpha)
                    .unwrap_or(std::cmp::Ordering::Equal)
            })
            .then_with(|| {
                a.beta
                    .partial_cmp(&b.beta)
                    .unwrap_or(std::cmp::Ordering::Equal)
            })
    });
    DecaySweepReport { candidates }
}

// ──────────────────────────────────────────────────────────────────────────
// 检索引擎（纯逻辑编排）
// ──────────────────────────────────────────────────────────────────────────

/// canon 混合检索纯逻辑引擎：fuse → decay → 排序 → topK。
///
/// 无 IO：调用方注入 FTS / 向量两路召回，引擎产出融合衰减后的 ranked
/// 结果。LanceDB IO 层 [`CanonSearch`] 负责实际召回，再委托本引擎融合。
#[derive(Debug, Clone, Default)]
pub struct CanonSearchEngine {
    config: SearchConfig,
}

fn sort_and_truncate_fused(mut results: Vec<FusedResult>, top_k: usize) -> Vec<FusedResult> {
    results.sort_by(|a, b| {
        b.decayed_score
            .partial_cmp(&a.decayed_score)
            .unwrap_or(std::cmp::Ordering::Equal)
            .then_with(|| a.id.cmp(&b.id))
    });
    if top_k < results.len() {
        results.truncate(top_k);
    }
    results
}

impl CanonSearchEngine {
    pub fn new(config: SearchConfig) -> Self {
        Self { config }
    }

    pub fn config(&self) -> &SearchConfig {
        &self.config
    }

    /// 融合 FTS + 向量召回，应用窗口衰减，按 decayed_score 降序取 topK。
    ///
    /// 排序稳定性：同分按 id 字典序（确定性，便于 proptest 与缓存幂等）。
    pub fn search(
        &self,
        fts: &[RecallItem],
        vector: &[RecallItem],
        at_chapter: Option<i32>,
        top_k: usize,
    ) -> Vec<FusedResult> {
        let accum = rrf_fuse(self.config.rrf_rank_const, fts, vector);
        let results = window_decay(accum, at_chapter, &self.config);
        sort_and_truncate_fused(results, top_k)
    }

    /// 可选双时态时间紧密度加权检索：
    /// - 当 `edges` 为 `None` 时与 [`Self::search`] 行为完全等价；
    /// - 当 `edges` 为 `Some` 时，对命中的边（支持裸 id 与 `edge::<id>` 命名空间）
    ///   按 [`temporal_proximity_weight`] 调整 `decayed_score`，其余条目回退标准窗口衰减。
    #[allow(clippy::too_many_arguments)]
    pub fn search_with_temporal_proximity(
        &self,
        fts: &[RecallItem],
        vector: &[RecallItem],
        edges: Option<&HashMap<String, CanonEdge>>,
        at_chapter: Option<i32>,
        as_of_txn_time: Option<i64>,
        proximity_cfg: Option<&TemporalProximityConfig>,
        top_k: usize,
    ) -> Vec<FusedResult> {
        let Some(edge_map) = edges else {
            return self.search(fts, vector, at_chapter, top_k);
        };
        let resolved_cfg = proximity_cfg.copied().unwrap_or_else(|| {
            TemporalProximityConfig::from_decay(self.config.decay_alpha, self.config.decay_beta)
        });
        let accum = rrf_fuse(self.config.rrf_rank_const, fts, vector);
        let results = score_fused_with_temporal_proximity(
            accum,
            edge_map,
            at_chapter,
            as_of_txn_time,
            &resolved_cfg,
            self.config.decay_alpha,
            self.config.decay_beta,
        );
        sort_and_truncate_fused(results, top_k)
    }
}

// ──────────────────────────────────────────────────────────────────────────
// 查询缓存（键含 canon revision；revision 自增即整缓存失效）
// ──────────────────────────────────────────────────────────────────────────

/// 查询缓存键：`(filter 规范串, at_chapter, canon_revision)`。
///
/// 蓝图 §6 T12：键 = filter + at_chapter + canon revision；ingest/supersede
/// 触发 revision 自增 → 旧 revision 的所有键自然失效（整缓存视为 miss）。
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct CacheKey {
    pub filter_canonical: String,
    pub at_chapter: Option<i32>,
    pub canon_revision: u64,
}

/// 把 [`CanonEdgeFilter`] 规范化为稳定字符串（键序稳定，serde_json 保证）。
pub fn canonical_filter_key(filter: &CanonEdgeFilter) -> String {
    match serde_json::to_string(filter) {
        Ok(s) => s,
        Err(_) => "{}".into(),
    }
}

/// 查询结果缓存（内存，纯逻辑）。
///
/// 失效策略：调用方持有 `canon_revision`（ingest/supersede 自增）。查询时
/// 传入当前 revision；键中 revision 不同即视为未命中（等价整缓存失效）。
/// 容量上限到达时按插入序淘汰最早项（简易 FIFO；不依赖 LLM/时间）。
#[derive(Debug, Clone, Default)]
pub struct CanonQueryCache {
    capacity: usize,
    entries: HashMap<String, (CacheKey, Vec<FusedResult>)>,
    /// 插入序（FIFO 淘汰依据）。
    order: Vec<String>,
}

impl CanonQueryCache {
    pub fn new(capacity: usize) -> Self {
        Self {
            capacity,
            entries: HashMap::new(),
            order: Vec::new(),
        }
    }

    /// 查询缓存：命中返回克隆，未命中返回 None。
    pub fn get(&self, key: &CacheKey) -> Option<Vec<FusedResult>> {
        let storage_key = self.storage_key(key);
        self.entries.get(&storage_key).and_then(|(k, v)| {
            if k.canon_revision == key.canon_revision {
                Some(v.clone())
            } else {
                None
            }
        })
    }

    /// 写入缓存（覆盖同 storage_key 旧值；容量超限时 FIFO 淘汰最早项）。
    pub fn put(&mut self, key: CacheKey, value: Vec<FusedResult>) {
        let storage_key = self.storage_key(&key);
        if !self.entries.contains_key(&storage_key) {
            self.order.push(storage_key.clone());
            while self.order.len() > self.capacity && !self.order.is_empty() {
                let evict = self.order.remove(0);
                self.entries.remove(&evict);
            }
        }
        self.entries.insert(storage_key, (key, value));
    }

    /// 按 `(filter_canonical, at_chapter)` 移除单条缓存项，供上层 LRU 淘汰同步。
    pub fn remove_slot(&mut self, filter_canonical: &str, at_chapter: Option<i32>) -> bool {
        let storage_key = Self::storage_key_parts(filter_canonical, at_chapter);
        let removed = self.entries.remove(&storage_key).is_some();
        if removed {
            self.order.retain(|k| k != &storage_key);
        }
        removed
    }

    /// 清空（revision 自增的等价语义也可直接换 key，无需手动清空）。
    pub fn clear(&mut self) {
        self.entries.clear();
        self.order.clear();
    }

    /// 当前条目数（诊断/测试用）。
    pub fn len(&self) -> usize {
        self.entries.len()
    }

    pub fn is_empty(&self) -> bool {
        self.entries.is_empty()
    }

    /// storage_key = 规范串 + at_chapter（不含 revision：revision 差异在 get 时判）。
    fn storage_key(&self, key: &CacheKey) -> String {
        Self::storage_key_parts(&key.filter_canonical, key.at_chapter)
    }

    fn storage_key_parts(filter_canonical: &str, at_chapter: Option<i32>) -> String {
        format!("{filter_canonical}|{at_chapter:?}")
    }
}

// ──────────────────────────────────────────────────────────────────────────
// 分词器裁决（T04 spike §4）
// ──────────────────────────────────────────────────────────────────────────

/// 分词器通道选择。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TokenizerChoice {
    /// LanceDB 内置自定义 tokenizer 通道（少一层依赖）。
    BuiltIn,
    /// jieba-rs / tantivy-jieba 降级通道（中文召回增益）。
    Jieba,
}

/// T04 spike §4 裁决规则：若 LanceDB 自定义 tokenizer 通道召回 ≥ jieba 基线
/// ×(1 − `tolerance`) → 采纳内置通道；否则降级 jieba。
///
/// `tolerance` 默认 0.05（T04 spike `tokenizer_verdict` 容差）。`custom_recall`
/// 与 `jieba_recall` 均为 [0,1] 召回率。纯函数：首日验证复用 T04 结论。
pub fn tokenizer_verdict(custom_recall: f64, jieba_recall: f64, tolerance: f64) -> TokenizerChoice {
    let threshold = jieba_recall * (1.0 - tolerance);
    if custom_recall >= threshold {
        TokenizerChoice::BuiltIn
    } else {
        TokenizerChoice::Jieba
    }
}

// ──────────────────────────────────────────────────────────────────────────
// 读侧图遍历（petgraph，时态/认知过滤后边集物化为内存图）
// ──────────────────────────────────────────────────────────────────────────

/// 图邻域检索默认时间预算（MOD-06-rust：500ms）与节点上限。
pub const DEFAULT_GRAPH_BUDGET_MS: u64 = 500;
pub const DEFAULT_GRAPH_MAX_NODES: usize = 512;

/// 带预算限制的图邻域遍历结果（显式声明截断与原因）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GraphTraversalResult {
    pub nodes: Vec<String>,
    pub truncated: bool,
    pub truncation_reason: Option<String>,
}

/// 读侧内存图：由「时态 + 认知轴过滤后」的边集物化。存储语义零改动。
///
/// 蓝图 §6 T12：BFS depth=3 / 连通分量 / 拓扑序。petgraph DiGraph 承载
/// 图结构；节点 id = 实体 id（`CanonEdge.source_id` / `target_id`）。
/// **T32 邻接物化**：构建时一次预计算排序去重邻接表
/// （[`CanonGraph::adjacency`]），BFS 每跳 O(1) 取邻居，不再经 petgraph
/// 边迭代器重复走边；连通分量/拓扑序仍走 petgraph（需边引用语义）。
#[derive(Debug, Clone, Default)]
pub struct CanonGraph {
    graph: DiGraph<String, ()>,
    /// 实体 id → 节点索引（稳定映射）。
    index: HashMap<String, NodeIndex>,
    /// T32 物化邻接表：实体 id → 排序去重后的出边邻居 id 列表。
    /// 孤立节点也保证有键（空列表）；同向多边折叠为一条邻接项。
    adjacency: HashMap<String, Vec<String>>,
}

impl CanonGraph {
    /// 从过滤后的边集物化内存图（节点 = source/target 去重；T32 同步预计算
    /// 排序去重邻接表，构建成本 O(E log E) 一次性付出）。
    pub fn from_edges(edges: &[CanonEdge]) -> Self {
        let mut g = Self {
            graph: DiGraph::new(),
            index: HashMap::new(),
            adjacency: HashMap::new(),
        };
        for e in edges {
            let s = g.ensure_node(&e.source_id);
            let t = g.ensure_node(&e.target_id);
            g.graph.add_edge(s, t, ());
            // T32 邻接物化：出边方向 source → target；目标侧保证有键（孤立可达）。
            g.adjacency
                .entry(e.source_id.clone())
                .or_default()
                .push(e.target_id.clone());
            g.adjacency.entry(e.target_id.clone()).or_default();
        }
        for neighbors in g.adjacency.values_mut() {
            neighbors.sort();
            neighbors.dedup();
        }
        g
    }

    fn ensure_node(&mut self, id: &str) -> NodeIndex {
        if let Some(&idx) = self.index.get(id) {
            return idx;
        }
        let idx = self.graph.add_node(id.to_string());
        self.index.insert(id.to_string(), idx);
        idx
    }

    /// T32 物化邻接表快照（只读）：实体 id → 排序去重后的出边邻居列表。
    /// 构建后不可变，多次遍历共享同一份预计算结果。
    pub fn adjacency(&self) -> &HashMap<String, Vec<String>> {
        &self.adjacency
    }

    /// 节点数。
    pub fn node_count(&self) -> usize {
        self.graph.node_count()
    }

    /// 边数。
    pub fn edge_count(&self) -> usize {
        self.graph.edge_count()
    }

    /// 从 `start` 出发的 BFS，收集深度 ≤ `max_depth` 的可达节点 id（含 start）。
    ///
    /// 蓝图 §6 T12：depth=3。深度 = 跳数（start 深度 0）。环路安全（visited 守卫）。
    /// T32：每跳直接迭代物化好的邻接切片（O(1) 取邻居），输出语义与原
    /// petgraph 边迭代实现一致（升序去重 id 列表）。
    pub fn bfs_depth(&self, start: &str, max_depth: u32) -> Vec<String> {
        self.bfs_depth_with_budget_hook(start, max_depth, None, Some(usize::MAX), || false)
            .nodes
    }

    /// 带时间预算与节点上限的 BFS 图邻域检索（默认 `500ms` 硬预算）。
    pub fn bfs_depth_with_budget(
        &self,
        start: &str,
        max_depth: u32,
        budget_ms: Option<u64>,
        max_nodes: Option<usize>,
    ) -> GraphTraversalResult {
        let budget = std::time::Duration::from_millis(budget_ms.unwrap_or(DEFAULT_GRAPH_BUDGET_MS));
        let started = std::time::Instant::now();
        self.bfs_depth_with_budget_hook(start, max_depth, budget_ms, max_nodes, || {
            started.elapsed() >= budget
        })
    }

    /// 可注入超时判断的图邻域检索实现（便于单测确定性覆盖预算与上限降级）。
    pub fn bfs_depth_with_budget_hook<F>(
        &self,
        start: &str,
        max_depth: u32,
        budget_ms: Option<u64>,
        max_nodes: Option<usize>,
        mut is_timed_out: F,
    ) -> GraphTraversalResult
    where
        F: FnMut() -> bool,
    {
        self.bfs_depth_with_budget_hook_dyn(
            start,
            max_depth,
            budget_ms,
            max_nodes,
            &mut is_timed_out,
        )
    }

    fn bfs_depth_with_budget_hook_dyn(
        &self,
        start: &str,
        max_depth: u32,
        budget_ms: Option<u64>,
        max_nodes: Option<usize>,
        is_timed_out: &mut dyn FnMut() -> bool,
    ) -> GraphTraversalResult {
        if !self.adjacency.contains_key(start) {
            return GraphTraversalResult {
                nodes: Vec::new(),
                truncated: false,
                truncation_reason: None,
            };
        }
        let budget_label = budget_ms.unwrap_or(DEFAULT_GRAPH_BUDGET_MS);
        let cap = max_nodes.unwrap_or(DEFAULT_GRAPH_MAX_NODES).max(1);
        let mut visited: HashSet<&str> = HashSet::from([start]);
        let mut frontier: VecDeque<(&str, u32)> = VecDeque::from([(start, 0)]);
        let (mut truncated, mut truncation_reason) = (false, None);
        'bfs: while let Some((node, depth)) = frontier.pop_front() {
            if depth >= max_depth {
                continue;
            }
            if is_timed_out() {
                truncated = true;
                truncation_reason = Some(format!(
                    "graph neighborhood traversal exceeded {budget_label}ms budget"
                ));
                break;
            }
            for nxt in &self.adjacency[node] {
                if visited.contains(nxt.as_str()) {
                    continue;
                }
                if visited.len() >= cap {
                    truncated = true;
                    truncation_reason = Some(format!(
                        "graph neighborhood traversal reached node limit ({cap})"
                    ));
                    break 'bfs;
                }
                visited.insert(nxt.as_str());
                frontier.push_back((nxt.as_str(), depth + 1));
            }
        }
        let mut nodes: Vec<String> = visited.into_iter().map(str::to_string).collect();
        nodes.sort();
        GraphTraversalResult {
            nodes,
            truncated,
            truncation_reason,
        }
    }

    /// 连通分量（无向投影）：返回每组的节点 id 列表（组内字典序，组间按首元字典序）。
    ///
    /// 用并查集（union-find）在无向投影上聚合；环路天然安全。
    pub fn connected_components(&self) -> Vec<Vec<String>> {
        let mut parent: HashMap<NodeIndex, NodeIndex> = HashMap::new();
        for idx in self.graph.node_indices() {
            parent.insert(idx, idx);
        }
        let find = |parent: &mut HashMap<NodeIndex, NodeIndex>, x: NodeIndex| -> NodeIndex {
            let mut root = x;
            while parent[&root] != root {
                root = parent[&root];
            }
            // path compression
            let mut cur = x;
            while parent[&cur] != root {
                let next = parent[&cur];
                parent.insert(cur, root);
                cur = next;
            }
            root
        };
        for edge in self.graph.edge_references() {
            let (a, b) = (edge.source(), edge.target());
            let ra = find(&mut parent, a);
            let rb = find(&mut parent, b);
            if ra != rb {
                parent.insert(ra, rb);
            }
        }
        let mut groups: HashMap<NodeIndex, Vec<String>> = HashMap::new();
        for idx in self.graph.node_indices() {
            let root = find(&mut parent, idx);
            groups
                .entry(root)
                .or_default()
                .push(self.graph[idx].clone());
        }
        let mut out: Vec<Vec<String>> = groups
            .into_values()
            .map(|mut g| {
                g.sort();
                g
            })
            .collect();
        out.sort_by(|a, b| a.first().cmp(&b.first()));
        out
    }

    /// 拓扑序（DAG）：返回节点 id 序列；若存在环返回 `Err(环上任意一个节点 id)`。
    ///
    /// 使用 petgraph `algo::toposort`。canon 边集通常近 DAG（时态推进），
    /// 环路由调用方处理（蓝图未要求强连通分解，故返回 Err 诊断）。
    pub fn topo_sort(&self) -> Result<Vec<String>, String> {
        match petgraph::algo::toposort(&self.graph, None) {
            Ok(order) => Ok(order.into_iter().map(|i| self.graph[i].clone()).collect()),
            Err(cycle) => Err(self.graph[cycle.node_id()].clone()),
        }
    }
}

// ──────────────────────────────────────────────────────────────────────────
// LanceDB IO 层：CanonSearch（包装 CanonStore）
// ──────────────────────────────────────────────────────────────────────────
//
// 设计说明（与 store.rs 同构）：
//   - IO 层只负责「召回」（FTS / 向量），融合/衰减/缓存由纯逻辑层承担。
//   - FTS：LanceDB 0.27 内置 tantivy FTS 索引（T04 spike §5 裁决：FTS 与
//     向量列同表共存可行）。[`CanonSearch::ensure_fts_index`] 幂等建索引
//     （`list_indices` 查重），[`CanonSearch::fts_query`] 走
//     `Query::full_text_search`（BM25，`_score` 入 raw_score）；建索引失败/
//     表不存在的运行态降级 [`CanonSearch::fts_query_like`]（SQL `data LIKE`
//     子串召回，与 store.query_edges 的「推 down + 精细过滤」一致）。
//     中文分词通道按 T04 §4 裁决（[`tokenizer_verdict`]）：默认内置 tokenizer
//     对中文退化（空格分词），T32 调参期按裁决接入 jieba 自定义 tokenizer
//     （函数形式不变）。
//   - 向量：`Table::vector_search(query_embedding)`（与 vectorstore.rs 同源 API）；
//     要求表上有向量列（T04 §3 三参数：dimension/normalize/metric）。
//     无 ANN 索引时 LanceDB 暴力扫描。raw_score = 1/(1+_distance)
//     （vectorstore.rs 同款约定，诊断用，不进 RRF）。
//   - 本任务 convergence = `cargo test canon_search 全绿`：纯逻辑层 proptest
//     全覆盖 + LanceDB 集成测试（FTS 索引路径 / 向量召回）在本文件内。

use super::search_io::{
    collect_fts_recall_items, ensure_fts_index_on_table, get_or_open_connection,
    maybe_append_legacy_null_fts_matches, read_table_version_opt, table_has_legacy_null_fts_text,
};
use crate::canon::types::{CANON_TABLE_EDGES, CANON_TABLE_ENTITIES, CANON_TABLE_EPISODES};
use arrow_array::{Array, Float32Array, StringArray};
use futures::TryStreamExt;
use lancedb::index::scalar::FullTextSearchQuery;
#[cfg(test)]
use lancedb::index::IndexType;
use lancedb::query::{ExecutableQuery, QueryBase};

/// canon LanceDB 库路径（与 store.rs 同源约定：<project>/.niko-buddy/lancedb）。
fn db_path(project_path: &str) -> String {
    format!("{}/.niko-buddy/lancedb", project_path.replace('\\', "/"))
}

/// canon 混合检索 IO 包装：持有 LanceDB 连接，提供 FTS / 向量召回。
pub struct CanonSearch {
    db: lancedb::Connection,
    db_key: String,
}

impl CanonSearch {
    /// 复用已有 [`lancedb::Connection`]（如 `CanonStore` 已打开连接）构造检索包装，避免重复建连。
    pub(crate) fn from_connection(project_path: &str, db: lancedb::Connection) -> Self {
        Self {
            db,
            db_key: crate::commands::vectorstore_ann::canonical_cache_key(project_path),
        }
    }

    /// 打开 canon 库连接（与 [`CanonStore::open`] 同库路径），按规范化库路径缓存复用连接句柄。
    pub async fn open(project_path: &str) -> Result<Self, String> {
        crate::commands::vectorstore_ann::validate_absolute_project_path(
            "CanonSearch",
            project_path,
        )?;
        let cache_key =
            crate::commands::vectorstore_ann::canonical_cache_key_async(project_path).await;
        let path = db_path(project_path);
        let db = get_or_open_connection(&cache_key, &path).await?;
        Ok(Self {
            db,
            db_key: cache_key,
        })
    }

    /// 底层连接引用（诊断/T13 包装用）。
    pub fn connection(&self) -> &lancedb::Connection {
        &self.db
    }

    /// 确保 `data` 列上有 LanceDB FTS 索引（幂等：已存在则跳过）。
    pub async fn ensure_fts_index(&self, table_name: &str, column: &str) -> Result<(), String> {
        let db_table = self
            .db
            .open_table(table_name)
            .execute()
            .await
            .ctx_fmt(format_args!("open {table_name}"))?;
        let mut ignored = false;
        let version =
            read_table_version_opt(&db_table, table_name, "ensure_fts", &mut ignored).await;
        ensure_fts_index_on_table(&self.db_key, &db_table, table_name, column, version)
            .await
            .map(|_| ())
    }

    /// FTS 召回（LanceDB tantivy 索引路径）：`full_text_search` + `_score`。
    pub async fn fts_query(
        &self,
        table: CanonFtsTable,
        term: &str,
        limit: usize,
    ) -> Result<Vec<RecallItem>, String> {
        self.fts_query_with_status(table, term, limit)
            .await
            .map(|(items, _)| items)
    }

    /// FTS 召回并回传降级状态（供 `commands_core` 阻止缓存投毒）。
    pub(crate) async fn fts_query_with_status(
        &self,
        table: CanonFtsTable,
        term: &str,
        limit: usize,
    ) -> Result<(Vec<RecallItem>, bool), String> {
        if limit == 0 {
            return Ok((Vec::new(), false));
        }
        let table_name = table.table_name();
        let mut db_table = self
            .db
            .open_table(table_name)
            .execute()
            .await
            .ctx_fmt(format_args!("open {table_name}"))?;
        let schema = db_table
            .schema()
            .await
            .ctx_fmt(format_args!("schema {table_name}"))?;
        let has_archived_col = schema.field_with_name("archived").is_ok();
        let has_fts_text_col = schema.field_with_name("fts_text").is_ok();
        if !has_fts_text_col {
            drop(db_table);
            return self.fts_query_like_with_status(table, term, limit).await;
        }
        let fts_column = "fts_text";
        let fts_query_term = tokenize_fts_query(term);
        let mut degraded = false;
        let mut version = read_table_version_opt(&db_table, table_name, "fts", &mut degraded).await;

        if ensure_fts_index_on_table(&self.db_key, &db_table, table_name, fts_column, version)
            .await?
        {
            db_table = self
                .db
                .open_table(table_name)
                .execute()
                .await
                .ctx_fmt(format_args!("open {table_name}"))?;
            version =
                read_table_version_opt(&db_table, table_name, "fts_post_index", &mut degraded)
                    .await;
        }
        let fts = FullTextSearchQuery::new(fts_query_term)
            .with_column(fts_column.to_string())
            .ctx("fts column")?;
        let mut query = db_table.query().full_text_search(fts).limit(limit);
        if has_archived_col {
            query = query.only_if("(archived = false OR archived IS NULL)");
        }
        let batches = query
            .execute()
            .await
            .ctx("fts query")?
            .try_collect::<Vec<_>>()
            .await
            .ctx("fts collect")?;
        let mut out = collect_fts_recall_items(table, &batches, limit);

        if has_fts_text_col && out.len() < limit && !term.trim().is_empty() {
            degraded |= maybe_append_legacy_null_fts_matches(
                &self.db_key,
                &db_table,
                table,
                version,
                term,
                has_archived_col,
                limit,
                &mut out,
            )
            .await;
        }
        Ok((out, degraded))
    }

    /// FTS 兼容退化：SQL `LOWER(data) LIKE` 子串召回（无 FTS 索引/建索引失败时）。
    pub async fn fts_query_like(
        &self,
        table: CanonFtsTable,
        term: &str,
        limit: usize,
    ) -> Result<Vec<RecallItem>, String> {
        self.fts_query_like_with_status(table, term, limit)
            .await
            .map(|(items, _)| items)
    }

    /// FTS LIKE 召回并回传降级状态（供 `commands_core` 阻止缓存投毒）。
    pub(crate) async fn fts_query_like_with_status(
        &self,
        table: CanonFtsTable,
        term: &str,
        limit: usize,
    ) -> Result<(Vec<RecallItem>, bool), String> {
        if limit == 0 {
            return Ok((Vec::new(), false));
        }
        let table_name = table.table_name();
        let db_table = self
            .db
            .open_table(table_name)
            .execute()
            .await
            .ctx_fmt(format_args!("open {table_name}"))?;
        let schema = db_table
            .schema()
            .await
            .ctx_fmt(format_args!("schema {table_name}"))?;
        let has_archived_col = schema.field_with_name("archived").is_ok();
        let has_fts_text_col = schema.field_with_name("fts_text").is_ok();
        let mut degraded = false;
        let version =
            read_table_version_opt(&db_table, table_name, "fts_like", &mut degraded).await;
        let has_legacy_null = if has_fts_text_col {
            match table_has_legacy_null_fts_text(&self.db_key, &db_table, table_name, version).await
            {
                Ok(flag) => flag,
                Err(e) => {
                    log::warn!(
                        "[canon_search] legacy null fts_text probe failed on {table_name} during LIKE (degraded): {e}"
                    );
                    degraded = true;
                    true
                }
            }
        } else {
            true
        };
        let like = sql_like(term);
        let match_clause = if has_fts_text_col {
            let tokenized = tokenize_fts_query(term);
            let token_like = sql_like(&tokenized);
            if has_legacy_null {
                format!(
                    "(LOWER(fts_text) LIKE LOWER({like}) OR LOWER(fts_text) LIKE LOWER({token_like}) OR (fts_text IS NULL AND LOWER(data) LIKE LOWER({like})))"
                )
            } else {
                format!(
                    "(LOWER(fts_text) LIKE LOWER({like}) OR LOWER(fts_text) LIKE LOWER({token_like}))"
                )
            }
        } else {
            format!("LOWER(data) LIKE LOWER({like})")
        };
        let filter = if has_archived_col {
            format!("(archived = false OR archived IS NULL) AND {match_clause}")
        } else {
            match_clause
        };
        let mut query = db_table.query().only_if(filter);
        // Safe SQL pushdown limit when all rows have clean F-13 fts_text and SQL already filters archived.
        if has_fts_text_col && !has_legacy_null && has_archived_col {
            query = query.limit(limit);
        }
        let mut stream = query.execute().await.ctx("fts like query")?;
        let mut out = Vec::new();
        'like: while let Some(b) = stream.try_next().await.ctx("fts like collect")? {
            let Some(arr) = b
                .column_by_name("data")
                .and_then(|c| c.as_any().downcast_ref::<StringArray>())
            else {
                continue;
            };
            let fts_arr = if has_fts_text_col {
                b.column_by_name("fts_text")
                    .and_then(|c| c.as_any().downcast_ref::<StringArray>())
            } else {
                None
            };
            for i in 0..arr.len() {
                if arr.is_null(i) {
                    continue;
                }
                let json = arr.value(i);
                let needs_safe_filter =
                    !has_fts_text_col || fts_arr.is_none_or(|col| col.is_null(i));
                if needs_safe_filter && !row_matches_safe_fts(table, json, term) {
                    continue;
                }
                let Some((id, ref_ch, archived)) = extract_id_chapter_archived(table, json) else {
                    continue;
                };
                if archived {
                    continue;
                }
                out.push(RecallItem::new(
                    id,
                    RecallSource::Fts,
                    out.len(),
                    1.0,
                    ref_ch,
                ));
                if out.len() >= limit {
                    break 'like;
                }
            }
        }
        Ok((out, degraded))
    }

    /// 向量召回：`Table::vector_search(query_embedding)`（与 vectorstore.rs 同源 API）。
    ///
    /// 要求表上有向量列（T04 §3 三参数：dimension/normalize/metric）。
    /// 返回 ranked 召回（rank = 返回序，raw_score = 距离/相似度）。
    /// 向量列名与度量由调用方与建表约定一致（本任务不在 IO 层硬编码列名，
    /// T13/T32 接入具体 embedding 通道时补齐列名常量）。
    pub async fn vector_query(
        &self,
        table: CanonFtsTable,
        query_embedding: Vec<f32>,
        limit: usize,
        _vector_column: &str,
    ) -> Result<Vec<RecallItem>, String> {
        let table_name = table.table_name();
        let db_table = self
            .db
            .open_table(table_name)
            .execute()
            .await
            .ctx_fmt(format_args!("open {table_name}"))?;
        let has_archived_col = db_table
            .schema()
            .await
            .ctx_fmt(format_args!("schema {table_name}"))?
            .field_with_name("archived")
            .is_ok();
        // LanceDB 0.27 vector_search 默认探测向量列（与 vectorstore.rs 同源
        // API；多向量列场景在 T13/T32 接入具体 embedding 通道时通过
        // `.column(name)` 显式指定，此处保持默认探测）。
        let _ = _vector_column;
        let mut query = db_table
            .vector_search(query_embedding)
            .ctx("vector_search init")?
            .limit(limit);
        if has_archived_col {
            query = query.only_if("(archived = false OR archived IS NULL)");
        }
        let stream = query.execute().await.ctx("vector_search exec")?;
        let batches = stream
            .try_collect::<Vec<_>>()
            .await
            .ctx("vector_search collect")?;
        let mut out = Vec::new();
        for b in &batches {
            let Some(arr) = b
                .column_by_name("data")
                .and_then(|c| c.as_any().downcast_ref::<StringArray>())
            else {
                continue;
            };
            let dists = b
                .column_by_name("_distance")
                .and_then(|c| c.as_any().downcast_ref::<Float32Array>());
            for i in 0..arr.len() {
                if arr.is_null(i) {
                    continue;
                }
                let json = arr.value(i);
                let Some((id, ref_ch, archived)) = extract_id_chapter_archived(table, json) else {
                    continue;
                };
                if archived {
                    continue;
                }
                // raw_score = 1/(1+distance)（vectorstore.rs 同款约定，诊断用）
                let raw = match dists {
                    Some(d) if !d.is_null(i) => {
                        let dist = d.value(i);
                        if !dist.is_finite() {
                            log::warn!(
                                "[canon_search] skipping row '{id}' with non-finite _distance ({dist})"
                            );
                            continue;
                        }
                        1.0 / (1.0 + (dist.max(0.0) as f64))
                    }
                    _ => 1.0,
                };
                out.push(RecallItem::new(
                    id,
                    RecallSource::Vector,
                    out.len(),
                    raw,
                    ref_ch,
                ));
            }
        }
        Ok(out)
    }
}

/// FTS/向量召回的目标表（蓝图 §3 三表）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CanonFtsTable {
    Entities,
    Episodes,
    Edges,
}

impl CanonFtsTable {
    pub fn table_name(self) -> &'static str {
        match self {
            Self::Entities => CANON_TABLE_ENTITIES,
            Self::Episodes => CANON_TABLE_EPISODES,
            Self::Edges => CANON_TABLE_EDGES,
        }
    }
}

/// 从 `data` JSON 列抽取 id、参考章节与 archived 软删标记（按表类型）。
/// 损坏 JSON、缺失 `id` 或空/空白 `id` 一律返回 `None` 并记录警告，禁止把原始 JSON 或空 id 注入 RRF。
pub(crate) fn extract_id_chapter_archived(
    table: CanonFtsTable,
    json: &str,
) -> Option<(String, Option<i32>, bool)> {
    let v: serde_json::Value = match serde_json::from_str(json) {
        Ok(v) => v,
        Err(e) => {
            log::warn!(
                "[canon_search] skipping corrupt JSON row in {}: {e}",
                table.table_name()
            );
            return None;
        }
    };
    let id = match v.get("id").and_then(|x| x.as_str()).map(str::trim) {
        Some(s) if !s.is_empty() => s.to_string(),
        _ => {
            log::warn!(
                "[canon_search] skipping row with missing or empty id in {}",
                table.table_name()
            );
            return None;
        }
    };
    let archived = v.get("archived").and_then(|x| x.as_bool()).unwrap_or(false);
    let ref_ch = match table {
        CanonFtsTable::Entities => v.get("first_seen_chapter").and_then(|x| x.as_i64()),
        CanonFtsTable::Episodes => v.get("chapter_number").and_then(|x| x.as_i64()),
        CanonFtsTable::Edges => v
            .get("source_chapter")
            .and_then(|x| x.as_i64())
            .or_else(|| v.get("reference_time").and_then(|x| x.as_i64())),
    };
    Some((id, ref_ch.map(|x| x as i32), archived))
}

/// 从 `data` JSON 列抽取 id 与参考章节（按表类型）。
#[cfg(test)]
fn extract_id_and_chapter(table: CanonFtsTable, json: &str) -> Option<(String, Option<i32>)> {
    extract_id_chapter_archived(table, json).map(|(id, ref_ch, _)| (id, ref_ch))
}

/// F-13 安全匹配：`fts_text IS NULL` 的 v4 遗留行只允许按安全投影字段匹配，绝不命中 `known_by`/`digest`。
pub(crate) fn row_matches_safe_fts(table: CanonFtsTable, json: &str, term: &str) -> bool {
    let term_lower = term.trim().to_lowercase();
    if term_lower.is_empty() {
        return false;
    }
    let safe_fts = match table {
        CanonFtsTable::Entities => match serde_json::from_str::<CanonEntity>(json) {
            Ok(ent) => entity_fts_text(&ent),
            Err(_) => return false,
        },
        CanonFtsTable::Edges => match serde_json::from_str::<CanonEdge>(json) {
            Ok(edge) => edge_fts_text(&edge),
            Err(_) => return false,
        },
        CanonFtsTable::Episodes => match serde_json::from_str::<CanonEpisode>(json) {
            Ok(ep) => episode_fts_text(&ep),
            Err(_) => return false,
        },
    };
    let safe_lower = safe_fts.to_lowercase();
    if safe_lower.contains(&term_lower) {
        return true;
    }
    let tokenized = tokenize_fts_query(term).to_lowercase();
    let query_tokens: Vec<&str> = tokenized.split_whitespace().collect();
    if query_tokens.is_empty() {
        return false;
    }
    let safe_tokens: HashSet<&str> = safe_lower.split_whitespace().collect();
    query_tokens
        .into_iter()
        .all(|tok| safe_tokens.contains(tok))
}

/// SQL LIKE 转义（先转义 `\` → `\\`，再转义 `%` / `_` 与 SQL 单引号 `'` → `''`，最后以 `'%...%'` 包裹）。
/// DataFusion 52 / arrow-string 默认以 `\` 为 LIKE 转义符，顺序不可颠倒，防通配符与 SQL 注入。
pub(crate) fn sql_like(term: &str) -> String {
    let escaped = term
        .replace('\\', "\\\\")
        .replace('%', "\\%")
        .replace('_', "\\_")
        .replace('\'', "''");
    format!("'%{escaped}%'")
}

// （本任务 IO 层为「契约存在 + 编译通过」，自包含 Connection，不依赖
// CanonStore 私有字段；T13 IPC 包装在 canon/commands.rs 统一落地。）

// ──────────────────────────────────────────────────────────────────────────
// 单元测试（纯逻辑层：RRF / 衰减 / 缓存 / 分词器 / 图遍历）
// ──────────────────────────────────────────────────────────────────────────

// ────────────────────────────────────────────────────────────────────────
// Spec 子模块（T32）：窗口衰减表纯函数规格验证，见同目录
// `search.spec.rs`（经 #[path] 注册为本文件 cfg(test) 子模块，
// 不新增 mod.rs 注册行——改动面收敛在本任务允许的两个文件内）。
// ────────────────────────────────────────────────────────────────────────

#[cfg(test)]
#[path = "search.spec.rs"]
mod canon_search_spec;

#[cfg(test)]
#[path = "search_tests.rs"]
mod tests;

// ──────────────────────────────────────────────────────────────────────────
// proptest 属性测试（融合顺序无关 / 缓存命中幂等 / 衰减单调）
// ──────────────────────────────────────────────────────────────────────────

#[cfg(test)]
#[path = "search_proptest_tests.rs"]
mod proptest_tests;

// ──────────────────────────────────────────────────────────────────────────
// T32 重调参测试：Niko Buddy 召回池代理 + α/β 扫描 + 默认值绑定
// ──────────────────────────────────────────────────────────────────────────

#[cfg(test)]
#[path = "search_t32_retune_tests.rs"]
mod t32_retune_tests;

// ──────────────────────────────────────────────────────────────────────────
// 性能基准（T32：查询延迟基线入测试断言）
// ──────────────────────────────────────────────────────────────────────────
//
// 口径：合成召回 200 FTS + 200 向量、top_k=50 / 2,000 节点图 depth=3 全起
// 点遍历；预算为本机实测值 × 放宽系数（吸收 CI 虚拟化抖动），劣化超量级
// 才报警。基线数字随 decision-log 落档；换机后以本测试重测为准。

#[cfg(test)]
#[path = "search_perf_tests.rs"]
mod perf_tests;

#[cfg(test)]
#[path = "search_w3c6_tests.rs"]
mod w3c6_tests;

#[cfg(test)]
#[path = "search_w3c7_tests.rs"]
mod w3c7_tests;
