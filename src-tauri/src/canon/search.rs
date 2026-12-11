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

// M1-2 / T32: retrieval scoring pure layer in `search_scoring.rs` (re-exported for API stability).
#[cfg(test)]
pub use super::search_scoring::{decay, WindowDecayTable};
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
    serde_json::to_string(filter).unwrap_or_else(|_| "{}".into())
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
            .map_err(|e| format!("open {table_name}: {e}"))?;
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
            .map_err(|e| format!("open {table_name}: {e}"))?;
        let schema = db_table
            .schema()
            .await
            .map_err(|e| format!("schema {table_name}: {e}"))?;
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
                .map_err(|e| format!("open {table_name}: {e}"))?;
            version =
                read_table_version_opt(&db_table, table_name, "fts_post_index", &mut degraded)
                    .await;
        }
        let fts = FullTextSearchQuery::new(fts_query_term)
            .with_column(fts_column.to_string())
            .map_err(|e| format!("fts column: {e}"))?;
        let mut query = db_table.query().full_text_search(fts).limit(limit);
        if has_archived_col {
            query = query.only_if("(archived = false OR archived IS NULL)");
        }
        let batches = query
            .execute()
            .await
            .map_err(|e| format!("fts query: {e}"))?
            .try_collect::<Vec<_>>()
            .await
            .map_err(|e| format!("fts collect: {e}"))?;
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
            .map_err(|e| format!("open {table_name}: {e}"))?;
        let schema = db_table
            .schema()
            .await
            .map_err(|e| format!("schema {table_name}: {e}"))?;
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
        let mut stream = query
            .execute()
            .await
            .map_err(|e| format!("fts like query: {e}"))?;
        let mut out = Vec::new();
        'like: while let Some(b) = stream
            .try_next()
            .await
            .map_err(|e| format!("fts like collect: {e}"))?
        {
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
            .map_err(|e| format!("open {table_name}: {e}"))?;
        let has_archived_col = db_table
            .schema()
            .await
            .map_err(|e| format!("schema {table_name}: {e}"))?
            .field_with_name("archived")
            .is_ok();
        // LanceDB 0.27 vector_search 默认探测向量列（与 vectorstore.rs 同源
        // API；多向量列场景在 T13/T32 接入具体 embedding 通道时通过
        // `.column(name)` 显式指定，此处保持默认探测）。
        let _ = _vector_column;
        let mut query = db_table
            .vector_search(query_embedding)
            .map_err(|e| format!("vector_search init: {e}"))?
            .limit(limit);
        if has_archived_col {
            query = query.only_if("(archived = false OR archived IS NULL)");
        }
        let stream = query
            .execute()
            .await
            .map_err(|e| format!("vector_search exec: {e}"))?;
        let batches = stream
            .try_collect::<Vec<_>>()
            .await
            .map_err(|e| format!("vector_search collect: {e}"))?;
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
mod tests {
    use super::*;
    // M1-2：仅单测引用的评分叶子经新路径直引（search.rs 回引收窄保零警告）。
    use crate::canon::search_scoring::{chapter_distance, rrf_contribution};
    use crate::canon::types::EdgeKind;
    use arrow_array::{ArrayRef, FixedSizeListArray, RecordBatch};
    use arrow_schema::{DataType, Field, Schema};
    use std::sync::Arc;

    fn fts(id: &str, rank: usize, ch: Option<i32>) -> RecallItem {
        RecallItem::new(id, RecallSource::Fts, rank, 1.0, ch)
    }
    fn vec_(id: &str, rank: usize, ch: Option<i32>) -> RecallItem {
        RecallItem::new(id, RecallSource::Vector, rank, 1.0, ch)
    }

    #[test]
    fn recall_and_fused_accept_snake_and_camel_spellings() {
        // 四-5：读侧双拼写兼容（主名 snake；camel 经 alias）。
        let snake: RecallItem = serde_json::from_str(
            r#"{"id":"a","source":"fts","rank":0,"raw_score":0.5,"reference_chapter":3}"#,
        )
        .unwrap();
        let camel: RecallItem = serde_json::from_str(
            r#"{"id":"a","source":"fts","rank":0,"rawScore":0.5,"referenceChapter":3}"#,
        )
        .unwrap();
        assert_eq!(snake, camel);
        let fused: FusedResult = serde_json::from_str(
            r#"{"id":"a","fusionScore":1.0,"decayedScore":0.5,"ftsRank":0,"vectorRank":1,"chapterDistance":2}"#,
        )
        .unwrap();
        assert_eq!(fused.fusion_score, 1.0);
        assert_eq!(fused.chapter_distance, 2);
    }

    // ── RRF 融合 ──

    #[test]
    fn rrf_contribution_formula() {
        // rank_const=1: 1/(1+rank)
        assert!((rrf_contribution(1.0, 0) - 1.0).abs() < 1e-9);
        assert!((rrf_contribution(1.0, 1) - 0.5).abs() < 1e-9);
        assert!((rrf_contribution(1.0, 2) - (1.0 / 3.0)).abs() < 1e-9);
        // 与 TS 侧 K=60 对照：rank_const=60 时 1/(60+0)=0.01667 ≈ 1/61
        assert!((rrf_contribution(60.0, 0) - (1.0 / 60.0)).abs() < 1e-9);
    }

    #[test]
    fn rrf_fuse_sums_cross_source() {
        let fts = vec![fts("a", 0, None), fts("b", 1, None)];
        let vecs = vec![vec_("a", 0, None), vec_("c", 2, None)];
        let acc = rrf_fuse(1.0, &fts, &vecs);
        // a: 1/(1+0) + 1/(1+0) = 2.0
        let a = acc.get("a").unwrap();
        assert!((a.fusion_score - 2.0).abs() < 1e-9);
        assert_eq!(a.fts_rank, Some(0));
        assert_eq!(a.vector_rank, Some(0));
        // b: 仅 fts rank 1 → 0.5
        assert!((acc.get("b").unwrap().fusion_score - 0.5).abs() < 1e-9);
        // c: 仅 vec rank 2 → 1/3
        assert!((acc.get("c").unwrap().fusion_score - (1.0 / 3.0)).abs() < 1e-9);
        assert_eq!(acc.len(), 3, "dedup by id");
    }

    #[test]
    fn rrf_fuse_empty_inputs() {
        assert!(rrf_fuse(1.0, &[], &[]).is_empty());
    }

    // ── 窗口衰减 ──

    #[test]
    fn decay_formula_and_monotone() {
        let cfg = SearchConfig {
            decay_alpha: 0.1,
            decay_beta: 1.0,
            ..Default::default()
        };
        // d=0 → 1.0
        assert!((decay(0, cfg.decay_alpha, cfg.decay_beta) - 1.0).abs() < 1e-9);
        // d=10, α=0.1, β=1 → 1/(1+1)=0.5
        assert!((decay(10, cfg.decay_alpha, cfg.decay_beta) - 0.5).abs() < 1e-9);
        // 单调不增
        let mut prev = f64::INFINITY;
        for d in 0..50 {
            let w = decay(d, cfg.decay_alpha, cfg.decay_beta);
            assert!(w <= prev + 1e-12, "decay must be non-increasing at d={d}");
            prev = w;
        }
        // α=0 → 恒 1.0
        assert!((decay(100, 0.0, 1.0) - 1.0).abs() < 1e-9);
    }

    #[test]
    fn decay_beta_power() {
        // β=2: 1/(1+0.1*10)^2 = 1/4 = 0.25
        assert!((decay(10, 0.1, 2.0) - 0.25).abs() < 1e-9);
    }

    #[test]
    fn chapter_distance_logic() {
        assert_eq!(chapter_distance(Some(10), Some(3)), 7);
        assert_eq!(chapter_distance(Some(3), Some(10)), 7);
        assert_eq!(chapter_distance(None, Some(10)), 0);
        assert_eq!(chapter_distance(Some(10), None), 0);
    }

    // ── 搜索引擎 ──

    #[test]
    fn engine_search_orders_by_decayed_score() {
        let engine = CanonSearchEngine::new(SearchConfig {
            rrf_rank_const: 1.0,
            decay_alpha: 0.1,
            decay_beta: 1.0,
            ..Default::default()
        });
        let fts = vec![fts("near", 0, Some(10)), fts("far", 1, Some(1))];
        let vecs = vec![vec_("far", 0, Some(1))];
        let r = engine.search(&fts, &vecs, Some(10), 10);
        // near: fts rank0 (1.0) + no vec; decay d=0 → 1.0
        // far: fts rank1 (0.5) + vec rank0 (1.0) = 1.5; decay d=9 → 1.5/(1+0.9)=0.789
        assert_eq!(r[0].id, "near");
        assert!(r[0].decayed_score > r[1].decayed_score);
    }

    #[test]
    fn engine_search_topk_truncates() {
        let engine = CanonSearchEngine::default();
        let fts: Vec<RecallItem> = (0..5).map(|i| fts(&format!("e{i}"), i, None)).collect();
        let r = engine.search(&fts, &[], None, 3);
        assert_eq!(r.len(), 3);
        // 降序：rank0 最高分
        assert_eq!(r[0].id, "e0");
    }

    #[test]
    fn engine_search_with_temporal_proximity_none_matches_default_search() {
        let engine = CanonSearchEngine::default();
        let fts_items = vec![fts("e1", 0, Some(9)), fts("e2", 1, Some(2))];
        let vec_items = vec![vec_("e2", 0, Some(2))];
        let base = engine.search(&fts_items, &vec_items, Some(10), 5);
        let opt = engine.search_with_temporal_proximity(
            &fts_items,
            &vec_items,
            None,
            Some(10),
            None,
            None,
            5,
        );
        assert_eq!(base, opt);
    }

    #[test]
    fn engine_search_with_temporal_proximity_discounts_invalidated_and_zeros_retracted() {
        let engine = CanonSearchEngine::default();
        let mut active_edge =
            CanonEdge::new("active-1", "hero", "jade", "holds", EdgeKind::WorldFact);
        active_edge.valid_at = Some(8);
        active_edge.source_chapter = Some(8);

        let mut invalidated_edge = CanonEdge::new(
            "story-inv-1",
            "hero",
            "old-sword",
            "holds",
            EdgeKind::WorldFact,
        );
        invalidated_edge.valid_at = Some(8);
        invalidated_edge.source_chapter = Some(8);
        crate::canon::bitemporal::invalidate_in_story(&mut invalidated_edge, 9).unwrap();

        let mut retracted_edge = CanonEdge::new(
            "retracted-1",
            "hero",
            "retcon",
            "holds",
            EdgeKind::WorldFact,
        );
        retracted_edge.valid_at = Some(9);
        retracted_edge.source_chapter = Some(9);
        assert!(crate::canon::bitemporal::retract_transaction(
            &mut retracted_edge,
            2_000
        ));

        let mut edge_map = HashMap::new();
        edge_map.insert(active_edge.id.clone(), active_edge);
        edge_map.insert(invalidated_edge.id.clone(), invalidated_edge);
        edge_map.insert(retracted_edge.id.clone(), retracted_edge);

        let fts_items = vec![
            fts("edge::retracted-1", 0, Some(9)),
            fts("edge::story-inv-1", 1, Some(8)),
            fts("edge::active-1", 2, Some(8)),
            fts("entity::hero", 3, Some(10)),
        ];
        let ranked = engine.search_with_temporal_proximity(
            &fts_items,
            &[],
            Some(&edge_map),
            Some(10),
            None,
            None,
            10,
        );
        let by_id: HashMap<&str, &FusedResult> =
            ranked.iter().map(|r| (r.id.as_str(), r)).collect();

        assert_eq!(by_id["edge::retracted-1"].decayed_score, 0.0);
        assert!(by_id["edge::active-1"].decayed_score > by_id["edge::story-inv-1"].decayed_score);
        assert!(by_id["edge::story-inv-1"].decayed_score > 0.0);
        assert!(by_id["entity::hero"].decayed_score > 0.0);
    }

    // ── 查询缓存 ──

    fn key(rev: u64) -> CacheKey {
        CacheKey {
            filter_canonical: "{\"known_by\":\"alice\"}".into(),
            at_chapter: Some(5),
            canon_revision: rev,
        }
    }

    #[test]
    fn cache_hit_idempotent() {
        let mut cache = CanonQueryCache::new(8);
        let val = vec![FusedResult {
            id: "x".into(),
            fusion_score: 1.0,
            decayed_score: 1.0,
            fts_rank: Some(0),
            vector_rank: None,
            chapter_distance: 0,
        }];
        cache.put(key(1), val.clone());
        // 重复 get 幂等
        let g1 = cache.get(&key(1)).unwrap();
        let g2 = cache.get(&key(1)).unwrap();
        assert_eq!(g1, g2);
        assert_eq!(g1, val);
    }

    #[test]
    fn cache_miss_on_revision_bump() {
        let mut cache = CanonQueryCache::new(8);
        cache.put(key(1), vec![]);
        assert!(cache.get(&key(1)).is_some(), "same revision = hit");
        assert!(
            cache.get(&key(2)).is_none(),
            "different revision = invalidated (miss)"
        );
    }

    #[test]
    fn cache_fifo_eviction() {
        let mut cache = CanonQueryCache::new(2);
        let mut k1 = key(1);
        k1.filter_canonical = "a".into();
        let mut k2 = key(1);
        k2.filter_canonical = "b".into();
        let mut k3 = key(1);
        k3.filter_canonical = "c".into();
        cache.put(k1.clone(), vec![]);
        cache.put(k2.clone(), vec![]);
        cache.put(k3.clone(), vec![]);
        assert!(cache.get(&k1).is_none(), "FIFO evicts earliest");
        assert!(cache.get(&k2).is_some());
        assert!(cache.get(&k3).is_some());
        assert_eq!(cache.len(), 2);
    }

    #[test]
    fn canonical_filter_key_stable() {
        let f = CanonEdgeFilter {
            known_by: Some("alice".into()),
            valid_at_chapter: Some(5),
            edge_kinds: Some(vec![EdgeKind::WorldFact]),
            ..Default::default()
        };
        let k1 = canonical_filter_key(&f);
        let k2 = canonical_filter_key(&f);
        assert_eq!(k1, k2, "stable for equal filters");
        assert!(k1.contains("alice"));
    }

    // ── 分词器裁决 ──

    #[test]
    fn tokenizer_verdict_built_in_when_within_tolerance() {
        // custom=0.90, jieba=0.92, tol=0.05 → threshold=0.874 → 0.90≥0.874 → BuiltIn
        assert_eq!(
            tokenizer_verdict(0.90, 0.92, 0.05),
            TokenizerChoice::BuiltIn
        );
    }

    #[test]
    fn tokenizer_verdict_jieba_when_degraded() {
        // custom=0.60, jieba=0.92, tol=0.05 → threshold=0.874 → 0.60<0.874 → Jieba
        assert_eq!(tokenizer_verdict(0.60, 0.92, 0.05), TokenizerChoice::Jieba);
    }

    #[test]
    fn tokenizer_verdict_exact_boundary() {
        // custom == threshold → BuiltIn (>=)
        assert_eq!(
            tokenizer_verdict(0.874, 0.92, 0.05),
            TokenizerChoice::BuiltIn
        );
        assert_eq!(tokenizer_verdict(0.873, 0.92, 0.05), TokenizerChoice::Jieba);
    }

    // ── 图遍历 ──

    fn edge(id: &str, s: &str, t: &str) -> CanonEdge {
        CanonEdge::new(id, s, t, "rel", EdgeKind::WorldFact)
    }

    #[test]
    fn graph_bfs_depth_3() {
        // a→b→c→d→e（链）
        let edges = vec![
            edge("e1", "a", "b"),
            edge("e2", "b", "c"),
            edge("e3", "c", "d"),
            edge("e4", "d", "e"),
        ];
        let g = CanonGraph::from_edges(&edges);
        // depth=3 from a: a(0), b(1), c(2), d(3)；e(4) 超出
        let reach = g.bfs_depth("a", 3);
        assert_eq!(
            reach,
            vec!["a".to_string(), "b".into(), "c".into(), "d".into()]
        );
    }

    #[test]
    fn graph_bfs_unknown_start_empty() {
        let g = CanonGraph::from_edges(&[edge("e1", "a", "b")]);
        assert!(g.bfs_depth("zzz", 3).is_empty());
    }

    #[test]
    fn graph_bfs_cycle_safe() {
        // a→b→a（自环式环）
        let edges = vec![edge("e1", "a", "b"), edge("e2", "b", "a")];
        let g = CanonGraph::from_edges(&edges);
        let reach = g.bfs_depth("a", 3);
        assert!(reach.contains(&"a".to_string()));
        assert!(reach.contains(&"b".to_string()));
        assert_eq!(reach.len(), 2, "no infinite loop on cycle");
    }

    #[test]
    fn graph_connected_components() {
        // 两个连通分量：{a,b,c} 与 {x,y}
        let edges = vec![
            edge("e1", "a", "b"),
            edge("e2", "b", "c"),
            edge("e3", "x", "y"),
        ];
        let g = CanonGraph::from_edges(&edges);
        let comps = g.connected_components();
        assert_eq!(comps.len(), 2);
        assert!(comps
            .iter()
            .any(|c| c == &vec!["a".to_string(), "b".to_string(), "c".to_string()]));
        assert!(comps
            .iter()
            .any(|c| c == &vec!["x".to_string(), "y".to_string()]));
    }

    #[test]
    fn graph_topo_sort_dag() {
        // a→b→c（DAG）
        let edges = vec![edge("e1", "a", "b"), edge("e2", "b", "c")];
        let g = CanonGraph::from_edges(&edges);
        let order = g.topo_sort().expect("DAG has topo order");
        let pos = |id: &str| order.iter().position(|x| x == id).unwrap();
        assert!(pos("a") < pos("b"));
        assert!(pos("b") < pos("c"));
    }

    #[test]
    fn graph_topo_sort_cycle_returns_err() {
        let edges = vec![edge("e1", "a", "b"), edge("e2", "b", "a")];
        let g = CanonGraph::from_edges(&edges);
        assert!(g.topo_sort().is_err());
    }

    #[test]
    fn graph_node_edge_counts() {
        let g = CanonGraph::from_edges(&[edge("e1", "a", "b"), edge("e2", "b", "c")]);
        assert_eq!(g.node_count(), 3);
        assert_eq!(g.edge_count(), 2);
    }

    // ── extract_id_and_chapter / sql_like ──

    #[test]
    fn extract_id_and_chapter_entities() {
        let (id, ch) = extract_id_and_chapter(
            CanonFtsTable::Entities,
            r#"{"id":"e1","first_seen_chapter":7}"#,
        )
        .unwrap();
        assert_eq!(id, "e1");
        assert_eq!(ch, Some(7));
    }

    #[test]
    fn extract_id_and_chapter_episodes() {
        let (id, ch) = extract_id_and_chapter(
            CanonFtsTable::Episodes,
            r#"{"id":"ep1","chapter_number":3}"#,
        )
        .unwrap();
        assert_eq!(id, "ep1");
        assert_eq!(ch, Some(3));
    }

    #[test]
    fn sql_like_escapes_special_chars() {
        let s = sql_like("a'b%c_d");
        // 单引号加倍、% 与 _ 转义、首尾 % 包裹
        assert!(s.contains("''"));
        assert!(s.contains("\\%"));
        assert!(s.contains("\\_"));
        assert!(s.starts_with("'%") && s.ends_with("%'"));
    }

    // ── LanceDB 集成：FTS 索引路径 + 向量召回 ──

    /// 唯一临时项目目录（每测试一个；不清理——沿用 store 模式）。
    fn tmp_project() -> std::path::PathBuf {
        use std::sync::atomic::{AtomicU64, Ordering};
        static COUNTER: AtomicU64 = AtomicU64::new(0);
        let ts = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let id = COUNTER.fetch_add(1, Ordering::SeqCst);
        let p = std::env::temp_dir().join(format!("canon-search-test-{}-{}", ts, id));
        std::fs::create_dir_all(&p).unwrap();
        p
    }

    #[tokio::test]
    async fn canon_search_open_rejects_relative_or_uuid_project_path() {
        let uuid_err = CanonSearch::open("508dafa6-8006-4f6a-9219-10a58fb5e14c")
            .await
            .err()
            .expect("bare UUID must be rejected as non-absolute project_path");
        assert!(uuid_err.contains("absolute"), "{uuid_err}");

        let rel_err = CanonSearch::open("relative/project/path")
            .await
            .err()
            .expect("relative path must be rejected before creating DB");
        assert!(rel_err.contains("absolute"), "{rel_err}");
        assert!(
            !std::path::Path::new("508dafa6-8006-4f6a-9219-10a58fb5e14c").exists(),
            "must fail before creating any directory for UUID"
        );
    }

    #[tokio::test]
    async fn canon_search_lancedb_fts_roundtrip() {
        let p = tmp_project();
        let search = CanonSearch::open(&p.to_string_lossy()).await.unwrap();
        let db = search.connection();
        // v5 建 canon_entities 表（含 fts_text 列，fts_query 走 Tantivy BM25）
        let schema = Arc::new(Schema::new(vec![
            Field::new("fts_text", DataType::Utf8, true),
            Field::new("data", DataType::Utf8, false),
        ]));
        db.create_table(
            CANON_TABLE_ENTITIES,
            vec![RecordBatch::new_empty(schema.clone())],
        )
        .execute()
        .await
        .unwrap();
        let table = db.open_table(CANON_TABLE_ENTITIES).execute().await.unwrap();
        let e1 = CanonEntity::new("e1", "character", "Alice", 1);
        let e2 = CanonEntity::new("e2", "character", "Bob", 2);
        let e3 = CanonEntity::new("e3", "character", "Alice Smith", 3);
        let rows = RecordBatch::try_new(
            schema,
            vec![
                Arc::new(StringArray::from(vec![
                    Some(entity_fts_text(&e1)),
                    Some(entity_fts_text(&e2)),
                    Some(entity_fts_text(&e3)),
                ])),
                Arc::new(StringArray::from(vec![
                    Some(serde_json::to_string(&e1).unwrap()),
                    Some(serde_json::to_string(&e2).unwrap()),
                    Some(serde_json::to_string(&e3).unwrap()),
                ])),
            ],
        )
        .unwrap();
        table.add(vec![rows]).execute().await.unwrap();

        // FTS 索引路径：BM25 召回 + _score
        let hits = search
            .fts_query(CanonFtsTable::Entities, "Alice", 10)
            .await
            .unwrap();
        let ids: Vec<&str> = hits.iter().map(|h| h.id.as_str()).collect();
        assert!(ids.contains(&"e1"), "Alice entity recalled: {ids:?}");
        assert!(ids.contains(&"e3"), "Alice Smith entity recalled: {ids:?}");
        assert!(!ids.contains(&"e2"), "Bob must not be recalled: {ids:?}");
        assert!(hits.iter().all(|h| h.raw_score > 0.0), "BM25 _score > 0");
        assert!(hits.iter().all(|h| h.source == RecallSource::Fts));
        assert!(
            hits.iter()
                .any(|h| h.id == "e1" && h.reference_chapter == Some(1)),
            "reference_chapter from data JSON"
        );
        let reopened_table = db.open_table(CANON_TABLE_ENTITIES).execute().await.unwrap();
        let indices = reopened_table.list_indices().await.unwrap();
        assert!(
            indices
                .iter()
                .any(|idx| idx.index_type == IndexType::FTS && idx.columns == vec!["fts_text"]),
            "FTS index built on fts_text column only: {indices:?}"
        );
    }

    #[tokio::test]
    async fn canon_search_lancedb_fts_index_idempotent() {
        let p = tmp_project();
        let search = CanonSearch::open(&p.to_string_lossy()).await.unwrap();
        let db = search.connection();
        let schema = Arc::new(Schema::new(vec![Field::new("data", DataType::Utf8, false)]));
        db.create_table(CANON_TABLE_ENTITIES, vec![RecordBatch::new_empty(schema)])
            .execute()
            .await
            .unwrap();
        search
            .ensure_fts_index(CANON_TABLE_ENTITIES, "data")
            .await
            .unwrap();
        // 二次 ensure = no-op（幂等）
        search
            .ensure_fts_index(CANON_TABLE_ENTITIES, "data")
            .await
            .unwrap();
        let table = db.open_table(CANON_TABLE_ENTITIES).execute().await.unwrap();
        let indices = table.list_indices().await.unwrap();
        assert_eq!(indices.len(), 1, "single FTS index, no duplicate");
        assert_eq!(indices[0].index_type, IndexType::FTS);
    }

    #[tokio::test]
    async fn canon_search_lancedb_vector_roundtrip() {
        let p = tmp_project();
        let search = CanonSearch::open(&p.to_string_lossy()).await.unwrap();
        let db = search.connection();
        let dim = 4i32;
        let schema = Arc::new(Schema::new(vec![
            Field::new("data", DataType::Utf8, false),
            Field::new(
                "embedding",
                DataType::FixedSizeList(Arc::new(Field::new("item", DataType::Float32, true)), dim),
                false,
            ),
        ]));
        db.create_table(
            CANON_TABLE_ENTITIES,
            vec![RecordBatch::new_empty(schema.clone())],
        )
        .execute()
        .await
        .unwrap();
        let table = db.open_table(CANON_TABLE_ENTITIES).execute().await.unwrap();
        let emb = |vals: &[f32]| -> ArrayRef {
            Arc::new(FixedSizeListArray::new(
                Arc::new(Field::new("item", DataType::Float32, true)),
                dim,
                Arc::new(Float32Array::from(vals.to_vec())),
                None,
            ))
        };
        let rows = RecordBatch::try_new(
            schema,
            vec![
                Arc::new(StringArray::from(vec![
                    Some(r#"{"id":"v1","first_seen_chapter":1}"#),
                    Some(r#"{"id":"v2","first_seen_chapter":2}"#),
                ])),
                // 2 行 × dim=4（单列 FixedSizeListArray）
                emb(&[1.0, 0.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0]),
            ],
        )
        .unwrap();
        table.add(vec![rows]).execute().await.unwrap();

        let hits = search
            .vector_query(
                CanonFtsTable::Entities,
                vec![1.0, 0.0, 0.0, 0.0],
                10,
                "embedding",
            )
            .await
            .unwrap();
        assert_eq!(hits.len(), 2);
        assert_eq!(hits[0].id, "v1", "nearest embedding first");
        assert!(
            hits[0].raw_score > hits[1].raw_score,
            "raw_score = 1/(1+distance) ordering"
        );
        assert!(hits.iter().all(|h| h.source == RecallSource::Vector));
    }

    #[test]
    fn graph_bfs_uses_true_fifo_shortest_path_not_dfs() {
        // 捷径菱形图：
        //   a -> b -> c -> d（真实最短距离：b=1, c=2, d=3）
        //   a -> z -> y -> b（另一条更长路径：z=1, y=2, b=3）
        // 邻接表排序后 a 的邻居为 ["b", "z"]；若误用 Vec::pop (DFS)，
        // 会先弹 "z" 走 a->z->y->b 把 b 标在 depth=3 处，导致 c、d 被错误剪枝！
        let edges = vec![
            edge("e1", "a", "b"),
            edge("e2", "b", "c"),
            edge("e3", "c", "d"),
            edge("e4", "a", "z"),
            edge("e5", "z", "y"),
            edge("e6", "y", "b"),
        ];
        let g = CanonGraph::from_edges(&edges);
        let reach = g.bfs_depth("a", 3);
        assert!(
            reach.contains(&"c".to_string()),
            "c 距离 2 必须可达: {reach:?}"
        );
        assert!(
            reach.contains(&"d".to_string()),
            "d 距离 3 必须可达: {reach:?}"
        );
    }

    #[tokio::test]
    async fn canon_search_filters_archived_in_fts_like_and_vector_queries() {
        use arrow_array::BooleanArray;

        let p = tmp_project();
        let search = CanonSearch::open(&p.to_string_lossy()).await.unwrap();
        let db = search.connection();
        let dim = 4i32;
        let schema = Arc::new(Schema::new(vec![
            Field::new("archived", DataType::Boolean, true),
            Field::new("data", DataType::Utf8, false),
            Field::new(
                "embedding",
                DataType::FixedSizeList(Arc::new(Field::new("item", DataType::Float32, true)), dim),
                false,
            ),
        ]));
        db.create_table(
            CANON_TABLE_ENTITIES,
            vec![RecordBatch::new_empty(schema.clone())],
        )
        .execute()
        .await
        .unwrap();
        let table = db.open_table(CANON_TABLE_ENTITIES).execute().await.unwrap();
        let emb = |vals: &[f32]| -> ArrayRef {
            Arc::new(FixedSizeListArray::new(
                Arc::new(Field::new("item", DataType::Float32, true)),
                dim,
                Arc::new(Float32Array::from(vals.to_vec())),
                None,
            ))
        };
        let rows = RecordBatch::try_new(
            schema,
            vec![
                Arc::new(BooleanArray::from(vec![
                    Some(false),
                    None,
                    Some(true),
                    Some(false),
                ])),
                Arc::new(StringArray::from(vec![
                    Some(r#"{"id":"active-false","type":"character","canonical_name":"Alice","first_seen_chapter":1,"archived":false}"#),
                    Some(r#"{"id":"active-null","type":"character","canonical_name":"Alice","first_seen_chapter":2}"#),
                    Some(r#"{"id":"phys-archived","type":"character","canonical_name":"Alice","first_seen_chapter":3,"archived":true}"#),
                    Some(r#"{"id":"json-archived","type":"character","canonical_name":"Alice","first_seen_chapter":4,"archived":true}"#),
                ])),
                emb(&[
                    1.0, 0.0, 0.0, 0.0, // active-false
                    0.9, 0.1, 0.0, 0.0, // active-null
                    1.0, 0.0, 0.0, 0.0, // phys-archived
                    1.0, 0.0, 0.0, 0.0, // json-archived
                ]),
            ],
        )
        .unwrap();
        table.add(vec![rows]).execute().await.unwrap();

        let fts_hits = search
            .fts_query(CanonFtsTable::Entities, "Alice", 10)
            .await
            .unwrap();
        let fts_ids: Vec<&str> = fts_hits.iter().map(|h| h.id.as_str()).collect();
        assert!(fts_ids.contains(&"active-false"));
        assert!(fts_ids.contains(&"active-null"));
        assert!(!fts_ids.contains(&"phys-archived"));
        assert!(!fts_ids.contains(&"json-archived"));

        let like_hits = search
            .fts_query_like(CanonFtsTable::Entities, "Alice", 10)
            .await
            .unwrap();
        let like_ids: Vec<&str> = like_hits.iter().map(|h| h.id.as_str()).collect();
        assert!(like_ids.contains(&"active-false"));
        assert!(like_ids.contains(&"active-null"));
        assert!(!like_ids.contains(&"phys-archived"));
        assert!(!like_ids.contains(&"json-archived"));

        let vec_hits = search
            .vector_query(
                CanonFtsTable::Entities,
                vec![1.0, 0.0, 0.0, 0.0],
                10,
                "embedding",
            )
            .await
            .unwrap();
        let vec_ids: Vec<&str> = vec_hits.iter().map(|h| h.id.as_str()).collect();
        assert!(vec_ids.contains(&"active-false"));
        assert!(vec_ids.contains(&"active-null"));
        assert!(!vec_ids.contains(&"phys-archived"));
        assert!(!vec_ids.contains(&"json-archived"));
    }

    #[test]
    fn sql_like_escapes_backslash_before_wildcards_and_quotes() {
        assert_eq!(sql_like(r"a\b"), r"'%a\\b%'");
        assert_eq!(sql_like(r"end\"), r"'%end\\%'");
        assert_eq!(sql_like("100%"), r"'%100\%%'");
        assert_eq!(sql_like("foo_bar"), r"'%foo\_bar%'");
        assert_eq!(sql_like(r"\%_"), r"'%\\\%\_%'");
        assert_eq!(sql_like("O'Brien"), "'%O''Brien%'");
    }

    #[tokio::test]
    async fn canon_search_lancedb_fts_query_like_handles_backslashes_and_wildcards() {
        use arrow_array::BooleanArray;

        let p = tmp_project();
        let search = CanonSearch::open(&p.to_string_lossy()).await.unwrap();
        let db = search.connection();
        let schema = Arc::new(Schema::new(vec![
            Field::new("archived", DataType::Boolean, true),
            Field::new("fts_text", DataType::Utf8, true),
            Field::new("data", DataType::Utf8, false),
        ]));
        db.create_table(
            CANON_TABLE_ENTITIES,
            vec![RecordBatch::new_empty(schema.clone())],
        )
        .execute()
        .await
        .unwrap();
        let table = db.open_table(CANON_TABLE_ENTITIES).execute().await.unwrap();
        let rows = RecordBatch::try_new(
            schema,
            vec![
                Arc::new(BooleanArray::from(vec![Some(false); 10])),
                Arc::new(StringArray::from(vec![
                    None,
                    None,
                    None,
                    None,
                    Some("a\\b"),
                    Some("ab"),
                    Some("aXb"),
                    None,
                    None,
                    None,
                ])),
                Arc::new(StringArray::from(vec![
                    Some(r#"{"id":"pct-hit","type":"character","canonical_name":"100%","first_seen_chapter":1}"#),
                    Some(r#"{"id":"pct-decoy","type":"character","canonical_name":"1000","first_seen_chapter":1}"#),
                    Some(r#"{"id":"us-hit","type":"character","canonical_name":"foo_bar","first_seen_chapter":1}"#),
                    Some(r#"{"id":"us-decoy","type":"character","canonical_name":"fooXbar","first_seen_chapter":1}"#),
                    Some(r#"{"id":"raw:a\\b","type":"character","canonical_name":"a\\b","first_seen_chapter":1}"#),
                    Some(r#"{"id":"raw:ab","type":"character","canonical_name":"ab","first_seen_chapter":1}"#),
                    Some(r#"{"id":"raw:aXb","type":"character","canonical_name":"aXb","first_seen_chapter":1}"#),
                    Some(r#"{"id":"raw:end\\","type":"character","canonical_name":"end\\","first_seen_chapter":1}"#),
                    Some(r#"{"id":"raw:end%","type":"character","canonical_name":"end%","first_seen_chapter":1}"#),
                    Some(r#"{"id":"quote-hit","type":"character","canonical_name":"O'Brien","first_seen_chapter":1}"#),
                ])),
            ],
        )
        .unwrap();
        table.add(vec![rows]).execute().await.unwrap();

        let pct_hits: Vec<String> = search
            .fts_query_like(CanonFtsTable::Entities, "100%", 10)
            .await
            .unwrap()
            .into_iter()
            .map(|h| h.id)
            .collect();
        assert_eq!(pct_hits, ["pct-hit"]);

        let us_hits: Vec<String> = search
            .fts_query_like(CanonFtsTable::Entities, "foo_bar", 10)
            .await
            .unwrap()
            .into_iter()
            .map(|h| h.id)
            .collect();
        assert_eq!(us_hits, ["us-hit"]);

        let mid_bs_hits: Vec<String> = search
            .fts_query_like(CanonFtsTable::Entities, "a\\b", 10)
            .await
            .unwrap()
            .into_iter()
            .map(|h| h.id)
            .collect();
        assert_eq!(mid_bs_hits, ["raw:a\\b"]);

        let trailing_bs_hits: Vec<String> = search
            .fts_query_like(CanonFtsTable::Entities, "end\\", 10)
            .await
            .unwrap()
            .into_iter()
            .map(|h| h.id)
            .collect();
        assert_eq!(trailing_bs_hits, ["raw:end\\"]);

        let quote_hits: Vec<String> = search
            .fts_query_like(CanonFtsTable::Entities, "O'Brien", 10)
            .await
            .unwrap()
            .into_iter()
            .map(|h| h.id)
            .collect();
        assert_eq!(quote_hits, ["quote-hit"]);
    }

    #[tokio::test]
    async fn canon_search_fail_closed_rejects_corrupt_json_even_if_containing_known_by_or_digest() {
        assert!(!row_matches_safe_fts(
            CanonFtsTable::Entities,
            r#"{"id":"bad","canonical_name":"Alice"#,
            "Alice"
        ));
        assert!(!row_matches_safe_fts(
            CanonFtsTable::Edges,
            r#"corrupt known_by secret_leak digest_leak"#,
            "secret_leak"
        ));
        assert!(!row_matches_safe_fts(
            CanonFtsTable::Episodes,
            r#"{"id":"ep-bad","digest":"digest_leak"}"#,
            "digest_leak"
        ));

        let p = tmp_project();
        let search = CanonSearch::open(&p.to_string_lossy()).await.unwrap();
        let db = search.connection();
        let schema = Arc::new(Schema::new(vec![Field::new("data", DataType::Utf8, false)]));
        db.create_table(
            CANON_TABLE_EDGES,
            vec![RecordBatch::new_empty(schema.clone())],
        )
        .execute()
        .await
        .unwrap();
        let table = db.open_table(CANON_TABLE_EDGES).execute().await.unwrap();
        let valid_edge = CanonEdge::new("edge-ok", "alice", "bob", "trusts", EdgeKind::WorldFact);
        let rows = RecordBatch::try_new(
            schema,
            vec![Arc::new(StringArray::from(vec![
                Some(r#"corrupt_row known_by secret_leak digest_leak"#),
                Some(r#"{"id":"missing_required_fields","known_by":["secret_leak"],"digest":"digest_leak"}"#),
                Some(serde_json::to_string(&valid_edge).unwrap().as_str()),
            ]))],
        )
        .unwrap();
        table.add(vec![rows]).execute().await.unwrap();

        assert!(search
            .fts_query(CanonFtsTable::Edges, "secret_leak", 10)
            .await
            .unwrap()
            .is_empty());
        assert!(search
            .fts_query_like(CanonFtsTable::Edges, "digest_leak", 10)
            .await
            .unwrap()
            .is_empty());
        let ok_hits = search
            .fts_query(CanonFtsTable::Edges, "trusts", 10)
            .await
            .unwrap();
        assert_eq!(ok_hits.len(), 1);
        assert_eq!(ok_hits[0].id, "edge-ok");
    }

    #[tokio::test]
    async fn canon_search_v4_without_fts_text_enforces_f13_and_skips_data_fts_index() {
        let p = tmp_project();
        let search = CanonSearch::open(&p.to_string_lossy()).await.unwrap();
        let db = search.connection();
        // v4 表：只有 data 列，无 fts_text 列
        let schema = Arc::new(Schema::new(vec![Field::new("data", DataType::Utf8, false)]));
        db.create_table(
            CANON_TABLE_EDGES,
            vec![RecordBatch::new_empty(schema.clone())],
        )
        .execute()
        .await
        .unwrap();
        let table = db.open_table(CANON_TABLE_EDGES).execute().await.unwrap();

        let mut secret_edge =
            CanonEdge::new("edge-secret", "alice", "bob", "knows", EdgeKind::WorldFact);
        secret_edge.known_by = vec!["secret_pov_only".into()];
        secret_edge.digest = "secret_digest_only".into();

        let mut safe_edge = CanonEdge::new(
            "edge-safe",
            "alice",
            "carol",
            "guards_artifact",
            EdgeKind::WorldFact,
        );
        safe_edge.beat_label = Some("safe_v4_marker".into());

        let rows = RecordBatch::try_new(
            schema,
            vec![Arc::new(StringArray::from(vec![
                Some(serde_json::to_string(&secret_edge).unwrap()),
                Some(serde_json::to_string(&safe_edge).unwrap()),
            ]))],
        )
        .unwrap();
        table.add(vec![rows]).execute().await.unwrap();

        assert!(search
            .fts_query(CanonFtsTable::Edges, "secret_pov_only", 10)
            .await
            .unwrap()
            .is_empty());
        assert!(search
            .fts_query_like(CanonFtsTable::Edges, "secret_digest_only", 10)
            .await
            .unwrap()
            .is_empty());
        assert!(search
            .fts_query(CanonFtsTable::Edges, "safe_v4_marker", 0)
            .await
            .unwrap()
            .is_empty());
        assert!(search
            .fts_query_like(CanonFtsTable::Edges, "safe_v4_marker", 0)
            .await
            .unwrap()
            .is_empty());

        let fts_hits = search
            .fts_query(CanonFtsTable::Edges, "safe_v4_marker", 10)
            .await
            .unwrap();
        assert_eq!(fts_hits.len(), 1);
        assert_eq!(fts_hits[0].id, "edge-safe");

        let like_hits = search
            .fts_query_like(CanonFtsTable::Edges, "guards_artifact", 10)
            .await
            .unwrap();
        assert_eq!(like_hits.len(), 1);
        assert_eq!(like_hits[0].id, "edge-safe");

        // 严禁对 data 列建立 FTS 索引（重开表对象以确认落盘状态）
        let reopened_table = db.open_table(CANON_TABLE_EDGES).execute().await.unwrap();
        assert!(reopened_table.list_indices().await.unwrap().is_empty());
    }

    #[tokio::test]
    async fn canon_search_limit_not_starved_by_leading_known_by_or_digest_decoys() {
        let p = tmp_project();
        let search = CanonSearch::open(&p.to_string_lossy()).await.unwrap();
        let db = search.connection();
        let schema = Arc::new(Schema::new(vec![
            Field::new("archived", DataType::Boolean, true),
            Field::new("fts_text", DataType::Utf8, true),
            Field::new("data", DataType::Utf8, false),
        ]));
        db.create_table(
            CANON_TABLE_EDGES,
            vec![RecordBatch::new_empty(schema.clone())],
        )
        .execute()
        .await
        .unwrap();
        let table = db.open_table(CANON_TABLE_EDGES).execute().await.unwrap();

        let mut archived_flags = Vec::new();
        let mut fts_cols: Vec<Option<String>> = Vec::new();
        let mut data_cols = Vec::new();

        // 25 条前置干扰行：fts_text IS NULL 且仅在 known_by / digest 出现 "starve_token"
        for i in 0..25 {
            let mut decoy = CanonEdge::new(
                format!("decoy-{i:02}"),
                "s",
                "t",
                "other",
                EdgeKind::WorldFact,
            );
            decoy.known_by = vec![format!("starve_token_pov_{i}")];
            decoy.digest = format!("starve_token_digest_{i}");
            archived_flags.push(Some(false));
            fts_cols.push(None);
            data_cols.push(Some(serde_json::to_string(&decoy).unwrap()));
        }
        // 后置 2 条真实命中行（fts_text IS NULL 且 predicate / beat_label 命中 "starve_token"）
        for i in 0..2 {
            let mut valid = CanonEdge::new(
                format!("valid-{i}"),
                "alice",
                "bob",
                "starve_token",
                EdgeKind::WorldFact,
            );
            valid.beat_label = Some("starve_token".into());
            archived_flags.push(Some(false));
            fts_cols.push(None);
            data_cols.push(Some(serde_json::to_string(&valid).unwrap()));
        }

        let rows = RecordBatch::try_new(
            schema,
            vec![
                Arc::new(arrow_array::BooleanArray::from(archived_flags)),
                Arc::new(StringArray::from(fts_cols)),
                Arc::new(StringArray::from(data_cols)),
            ],
        )
        .unwrap();
        table.add(vec![rows]).execute().await.unwrap();

        let like_hits = search
            .fts_query_like(CanonFtsTable::Edges, "starve_token", 2)
            .await
            .unwrap();
        let like_ids: Vec<&str> = like_hits.iter().map(|h| h.id.as_str()).collect();
        assert_eq!(like_ids, ["valid-0", "valid-1"]);

        // 同时验证 v5 fts_query 的 'legacy 分支也不被前置干扰行饿死
        let v5_anchor = CanonEdge::new("v5-unrelated", "x", "y", "unrelated", EdgeKind::WorldFact);
        let v5_batch = RecordBatch::try_new(
            table.schema().await.unwrap(),
            vec![
                Arc::new(arrow_array::BooleanArray::from(vec![Some(false)])),
                Arc::new(StringArray::from(vec![Some(edge_fts_text(&v5_anchor))])),
                Arc::new(StringArray::from(vec![Some(
                    serde_json::to_string(&v5_anchor).unwrap(),
                )])),
            ],
        )
        .unwrap();
        table.add(vec![v5_batch]).execute().await.unwrap();

        let fts_hits = search
            .fts_query(CanonFtsTable::Edges, "starve_token", 2)
            .await
            .unwrap();
        let fts_ids: Vec<&str> = fts_hits.iter().map(|h| h.id.as_str()).collect();
        assert_eq!(fts_ids, ["valid-0", "valid-1"]);
    }
}

// ──────────────────────────────────────────────────────────────────────────
// proptest 属性测试（融合顺序无关 / 缓存命中幂等 / 衰减单调）
// ──────────────────────────────────────────────────────────────────────────

#[cfg(test)]
mod proptest_tests {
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
}

// ──────────────────────────────────────────────────────────────────────────
// T32 重调参测试：Niko Buddy 召回池代理 + α/β 扫描 + 默认值绑定
// ──────────────────────────────────────────────────────────────────────────

#[cfg(test)]
mod t32_retune_tests {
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
}

// ──────────────────────────────────────────────────────────────────────────
// 性能基准（T32：查询延迟基线入测试断言）
// ──────────────────────────────────────────────────────────────────────────
//
// 口径：合成召回 200 FTS + 200 向量、top_k=50 / 2,000 节点图 depth=3 全起
// 点遍历；预算为本机实测值 × 放宽系数（吸收 CI 虚拟化抖动），劣化超量级
// 才报警。基线数字随 decision-log 落档；换机后以本测试重测为准。

#[cfg(test)]
mod perf_tests {
    use super::*;
    use crate::canon::types::EdgeKind;
    use std::time::Instant;

    fn synthetic_fts(n: usize, seed: usize) -> Vec<RecallItem> {
        (0..n)
            .map(|r| {
                let j = (r * 37 + seed * 11) % 400;
                RecallItem::new(
                    format!("ent-{j:03}"),
                    RecallSource::Fts,
                    r,
                    1.0,
                    Some(((j * 7) % 300) as i32),
                )
            })
            .collect()
    }

    fn synthetic_vector(n: usize, seed: usize) -> Vec<RecallItem> {
        (0..n)
            .map(|r| {
                let j = (r * 53 + seed * 29) % 400;
                RecallItem::new(
                    format!("ent-{j:03}"),
                    RecallSource::Vector,
                    r,
                    1.0,
                    Some(((j * 17) % 300) as i32),
                )
            })
            .collect()
    }

    /// 查询延迟基线：fuse → decay → sort → topK 全链路。
    ///
    /// 基线实测（2026-08-22，dev 机，cargo test 默认 debug 构建）：
    /// ≈ 350–450 µs/op（200+200 召回，top_k=50）。预算 2,000 µs ≈ 5× 实测
    /// 上限，拦截量级劣化（如误引入 O(n²) 路径）；release 构建预期低一个量级。
    #[test]
    fn perf_engine_search_latency_baseline() {
        let engine = CanonSearchEngine::default();
        let fts = synthetic_fts(200, 1);
        let vector = synthetic_vector(200, 2);
        // warmup（页缓存/分支预测）
        for i in 0..20 {
            let _ = engine.search(&fts, &vector, Some(150 + i), 50);
        }
        let runs = 400usize;
        let t0 = Instant::now();
        for i in 0..runs {
            let _ = engine.search(&fts, &vector, Some((100 + i % 200) as i32), 50);
        }
        let per_op_us = t0.elapsed().as_secs_f64() * 1e6 / runs as f64;
        const BUDGET_US: f64 = 2_000.0;
        assert!(
            per_op_us < BUDGET_US,
            "search latency {per_op_us:.1}us/op exceeds baseline budget {BUDGET_US}us"
        );
        println!("perf_engine_search: {per_op_us:.1}us/op (budget {BUDGET_US}us)");
    }

    /// 物化邻接表 BFS 延迟基线：2,000 节点主链 + 500 条旁路跳边，
    /// depth=3 从全部起点各遍历一次（图构建成本不计入延迟口径）。
    #[test]
    fn perf_bfs_adjacency_materialized_baseline() {
        let mut edges: Vec<CanonEdge> = (0..2000usize)
            .map(|i| {
                CanonEdge::new(
                    format!("chain{i}"),
                    format!("n{i:04}"),
                    format!("n{:04}", (i + 1) % 2000),
                    "next",
                    EdgeKind::WorldFact,
                )
            })
            .collect();
        edges.extend((0..500usize).map(|i| {
            CanonEdge::new(
                format!("skip{i}"),
                format!("n{i:04}"),
                format!("n{:04}", (i + 7) % 2000),
                "foreshadow",
                EdgeKind::WorldFact,
            )
        }));
        let g = CanonGraph::from_edges(&edges);
        assert_eq!(g.node_count(), 2000);
        assert_eq!(g.edge_count(), 2500);

        let starts: Vec<String> = (0..2000usize).map(|i| format!("n{i:04}")).collect();
        // warmup
        for s in starts.iter().take(50) {
            let _ = g.bfs_depth(s, 3);
        }
        let t0 = Instant::now();
        for s in &starts {
            let reach = g.bfs_depth(s, 3);
            assert!(!reach.is_empty());
        }
        let total_ms = t0.elapsed().as_millis();
        const BUDGET_MS: u128 = 500;
        assert!(
            total_ms < BUDGET_MS,
            "2000x bfs_depth(depth=3) took {total_ms}ms, exceeds budget {BUDGET_MS}ms"
        );
        println!("perf_bfs_adjacency: 2000 traversals in {total_ms}ms (budget {BUDGET_MS}ms)");
    }

    #[test]
    fn bfs_depth_with_budget_handles_timeout_and_node_limit_truncation() {
        let edges = vec![
            CanonEdge::new("e1", "n0", "n1", "rel", EdgeKind::WorldFact),
            CanonEdge::new("e2", "n1", "n2", "rel", EdgeKind::WorldFact),
            CanonEdge::new("e3", "n2", "n3", "rel", EdgeKind::WorldFact),
            CanonEdge::new("e4", "n3", "n4", "rel", EdgeKind::WorldFact),
        ];
        let g = CanonGraph::from_edges(&edges);

        // 1) 充裕 500ms 默认预算完整返回全部节点
        let full = g.bfs_depth_with_budget("n0", 4, None, None);
        assert!(!full.truncated);
        assert_eq!(full.truncation_reason, None);
        assert_eq!(full.nodes, vec!["n0", "n1", "n2", "n3", "n4"]);

        // 2) 0ms 时间预算触发降级并给出非空截断原因
        let zero_budget = g.bfs_depth_with_budget("n0", 4, Some(0), None);
        assert!(zero_budget.truncated);
        assert!(zero_budget
            .truncation_reason
            .as_deref()
            .is_some_and(|r| !r.is_empty() && r.contains("0ms")));
        assert_eq!(zero_budget.nodes, vec!["n0"]);

        // 3) 注入中途超时：先扩展 1 步，随后超时截断保留已访问节点
        let mut checks = 0usize;
        let partial_timeout = g.bfs_depth_with_budget_hook("n0", 4, Some(500), None, || {
            checks += 1;
            checks > 1
        });
        assert!(partial_timeout.truncated);
        assert!(partial_timeout
            .truncation_reason
            .as_deref()
            .is_some_and(|r| r.contains("500ms")));
        assert_eq!(partial_timeout.nodes, vec!["n0", "n1"]);

        // 4) 节点上限限流触发截断
        let capped = g.bfs_depth_with_budget("n0", 4, Some(500), Some(2));
        assert!(capped.truncated);
        assert!(capped
            .truncation_reason
            .as_deref()
            .is_some_and(|r| r.contains("node limit (2)")));
        assert_eq!(capped.nodes, vec!["n0", "n1"]);
    }

    #[test]
    fn def_w2_066_extract_id_chapter_archived_skips_corrupt_and_empty_ids() {
        use arrow_array::{ArrayRef, RecordBatch};
        use arrow_schema::{DataType, Field, Schema};
        use std::sync::Arc;

        assert_eq!(
            extract_id_chapter_archived(CanonFtsTable::Entities, "{not valid json"),
            None
        );
        assert_eq!(
            extract_id_chapter_archived(CanonFtsTable::Entities, r#"{"canonical_name":"no-id"}"#),
            None
        );
        assert_eq!(
            extract_id_chapter_archived(CanonFtsTable::Entities, r#"{"id":""}"#),
            None
        );
        assert_eq!(
            extract_id_chapter_archived(CanonFtsTable::Entities, r#"{"id":"   "}"#),
            None
        );
        assert_eq!(
            extract_id_chapter_archived(
                CanonFtsTable::Entities,
                r#"{"id":"e1","first_seen_chapter":4,"archived":true}"#,
            ),
            Some(("e1".to_string(), Some(4), true))
        );

        // Verify collect_fts_recall_items drops corrupt & empty-id rows instead of polluting RRF
        let schema = Arc::new(Schema::new(vec![
            Field::new("data", DataType::Utf8, false),
            Field::new("_score", DataType::Float32, true),
        ]));
        let batch = RecordBatch::try_new(
            schema,
            vec![
                Arc::new(StringArray::from(vec![
                    "{corrupt json",
                    r#"{"id":"","first_seen_chapter":1}"#,
                    r#"{"id":"ent-good","first_seen_chapter":2}"#,
                ])) as ArrayRef,
                Arc::new(Float32Array::from(vec![Some(1.0), Some(1.0), Some(2.5)])) as ArrayRef,
            ],
        )
        .unwrap();
        let items = collect_fts_recall_items(CanonFtsTable::Entities, &[batch], 10);
        assert_eq!(items.len(), 1);
        assert_eq!(items[0].id, "ent-good");
        assert_eq!(items[0].reference_chapter, Some(2));
    }

    #[tokio::test]
    async fn def_w2_047_050_065_legacy_null_probe_append_and_version_bypass_cache() {
        use crate::canon::search_io::{
            append_legacy_null_fts_matches, cached_meta_entry_for_test, clear_meta_cache_for_test,
        };
        use arrow_array::{ArrayRef, RecordBatch};
        use arrow_schema::{DataType, Field, Schema};
        use std::sync::Arc;

        let dir = std::env::temp_dir().join(format!(
            "canon-search-def-w2-047-050-065-{}",
            uuid::Uuid::new_v4()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let pp = dir.to_string_lossy().to_string();
        let db_key = format!("{}/def-w2-047-050-065", db_path(&pp));
        let search = CanonSearch::open(&pp).await.unwrap();

        // 1) Table WITHOUT `fts_text` column: probe & append must return Err and NOT poison meta cache
        let schema_no_fts = Arc::new(Schema::new(vec![
            Field::new("id", DataType::Utf8, false),
            Field::new("data", DataType::Utf8, false),
        ]));
        let batch_no_fts = RecordBatch::try_new(
            schema_no_fts,
            vec![
                Arc::new(StringArray::from(vec!["e1"])) as ArrayRef,
                Arc::new(StringArray::from(vec![r#"{"id":"e1"}"#])) as ArrayRef,
            ],
        )
        .unwrap();
        let tbl_no_fts = search
            .connection()
            .create_table("legacy_no_fts_col", vec![batch_no_fts])
            .execute()
            .await
            .unwrap();
        clear_meta_cache_for_test(&db_key, "legacy_no_fts_col");

        let probe_err =
            table_has_legacy_null_fts_text(&db_key, &tbl_no_fts, "legacy_no_fts_col", Some(7))
                .await
                .expect_err("probe on table missing fts_text must return Err");
        assert!(
            probe_err.contains("legacy null fts_text probe"),
            "got: {probe_err}"
        );
        assert_eq!(
            cached_meta_entry_for_test(&db_key, "legacy_no_fts_col"),
            None,
            "failed probe must NEVER cache Some(false) or poison CANON_SEARCH_TABLE_META_CACHE"
        );

        let mut out = Vec::new();
        let append_err = append_legacy_null_fts_matches(
            &tbl_no_fts,
            CanonFtsTable::Entities,
            "e1",
            false,
            5,
            &mut out,
        )
        .await
        .expect_err("append_legacy_null_fts_matches must propagate query errors");
        assert!(
            append_err.contains("legacy null fts match"),
            "got: {append_err}"
        );

        // 2) DEF-W2-065: Table WITH `fts_text` column, called with `version = None` must bypass meta cache (no version=0 entry!)
        let schema_with_fts = Arc::new(Schema::new(vec![
            Field::new("id", DataType::Utf8, false),
            Field::new("data", DataType::Utf8, false),
            Field::new("fts_text", DataType::Utf8, true),
        ]));
        let batch_with_fts = RecordBatch::try_new(
            schema_with_fts,
            vec![
                Arc::new(StringArray::from(vec!["e2"])) as ArrayRef,
                Arc::new(StringArray::from(vec![r#"{"id":"e2"}"#])) as ArrayRef,
                Arc::new(StringArray::from(vec![Some("林渊")])) as ArrayRef,
            ],
        )
        .unwrap();
        let tbl_with_fts = search
            .connection()
            .create_table("with_fts_col", vec![batch_with_fts])
            .execute()
            .await
            .unwrap();
        clear_meta_cache_for_test(&db_key, "with_fts_col");

        let has_null = table_has_legacy_null_fts_text(&db_key, &tbl_with_fts, "with_fts_col", None)
            .await
            .expect("probe with version=None succeeds");
        assert!(!has_null);
        assert_eq!(
            cached_meta_entry_for_test(&db_key, "with_fts_col"),
            None,
            "version=None must bypass table meta cache and never write a version=0 entry"
        );

        let _ = std::fs::remove_dir_all(&dir);
    }
}
