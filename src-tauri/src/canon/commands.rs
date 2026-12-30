// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

//! Canon 数据面 IPC 命令（T13，蓝图 §4 接口终版 / TASK-P1-08）。
//!
//! ## 三 IPC 命令（蓝图 §4 + §3 定稿）
//!   - `canon_query`：按 [`CanonEdgeFilter`]（含 `known_by?` / `valid_at_chapter?`
//!     认知轴 + 时态过滤）查询边。
//!   - `canon_ingest_episode`：幂等摄取 episode（写路径，触发 revision 自增）。
//!   - `canon_supersede_edges`：批量 supersede（旧边封顶 + 新边插入，写路径，
//!     触发 revision 自增）。
//!
//! ## T13 增强（TASK-P1-08）
//!   - `canon_query_batch`：多查询单次 invoke（一批 filter → 一批结果）。
//!   - `canon_facts_known_by`：POV 认知轴便利封装（同 `canon_query` + 固定
//!     `known_by` / `valid_at_chapter`）。
//!   - **响应 `max_revision` 字段**：每条响应带回当前项目 canon revision
//!     （写路径自增，读路径返回当前值），供 TS 侧查询缓存失效（与 T12
//!     `CanonQueryCache` revision 语义对齐）。
//!
//! ## 多项目契约注记（蓝图 §9 ③ / ADR-16）
//!   1. **`project_id` 进每个命令签名**（首参）：canon DB 路径 =
//!      `{project_id}/.niko-buddy/lancedb`，每项目一库（T11 约定）。
//!   2. **无跨库 join**：每条命令只操作单个 `project_id` 的库，绝不在一次
//!      invoke 内跨项目读取/合并。多项目聚合由编排层（TS）在 invoke 之外完成。
//!   3. **`status.json` 单实例锁**：本模块以「每项目一条 `tokio::sync::Mutex`
//!      写锁」守写路径串行化（同项目写不并发），等价于 status.json 单实例锁
//!      契约（ADR-16）。读路径不加锁（只读，可并发）。
//!
//! ## 依赖边界（Niko Buddy 执行纪律）
//!   - 仅包装 T11 [`crate::canon::store::CanonStore`]（结构化时态/认知
//!     过滤查询 + 幂等摄取 + 批量 supersede）。**不修改 T11/T12 源码**。
//!   - T12 [`crate::canon::search`] 为混合检索（FTS+RRF+图遍历）增强层：
//!     `canon_query` 走结构化过滤（§4 契约）；T14/T25 投影客户端与 ContextPack
//!     在 packaging 层叠加 T12 语义召回，不在本 IPC 层混入向量通道。
//!   - 本文件位于 `src-tauri/src/canon/` 目录（与 `search.rs` 同层），由
//!     `lib.rs` 注册 `mod canon;`（其内 `pub mod commands`）+ `invoke_handler` 加 8 命令：
//!     `canon_query` / `canon_query_batch` / `canon_facts_known_by` /
//!     `canon_ingest_episode` / `canon_supersede_edges` /
//!     `canon_query_episodes` / `canon_get_revision` /
//!     `canon_save_divergence_trace`（清单见 lib.rs invoke_handler）。

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

use tauri::State;
use tokio::sync::Mutex as AsyncMutex;

use crate::err_ctx::{lock_recover, ResultCtxExt};

use crate::canon::backend::CanonStorageBackend;
use crate::canon::search::{CacheKey, CanonQueryCache};
use crate::canon::search_scoring::{FusedResult, SearchConfig};
#[cfg(test)]
use crate::canon::store::CanonStore;
#[cfg(test)]
use crate::canon::types::EdgeKind;
use crate::canon::types::{
    CanonEdge, CanonEdgeFilter, CanonEntity, CanonEpisode, SupersedeRequest, CANON_TABLE_EDGES,
};

// M9-3: 响应 DTO + `*_impl` 已剥离至 `commands_core.rs`
// (fs_archive: 新文件 + 回引，外部 import 面零变化)。
pub(crate) use super::commands_core::{
    canon_facts_known_by_impl, canon_get_revision_impl, canon_ingest_episode_impl,
    canon_load_divergence_trace_impl, canon_query_batch_impl, canon_query_episodes_impl,
    canon_query_impl, canon_save_divergence_trace_impl, canon_search_with_bitemporal_impl,
    canon_supersede_edges_impl, canon_upsert_entities_impl, CanonFactsKnownByResponse,
    CanonQueryBatchResponse, CanonQueryEpisodesResponse, CanonQueryResponse, CanonSearchHit,
    CanonSearchResponse, CanonSupersedeResponse, CanonUpsertEntitiesResponse, CanonWriteResponse,
};
#[cfg(test)]
use super::commands_core::{
    canon_search_impl, canon_search_with_budget_impl, canon_search_with_pov_impl,
};
use crate::canon::rerank_local::{LocalRerankCandidate, LocalRerankResponse};

// ──────────────────────────────────────────────────────────────────────────
// 项目键归一化（M2-01：避免不同路径写法分裂锁槽与 revision 缓存）
// ──────────────────────────────────────────────────────────────────────────

/// 归一化 `project_id` 作为进程级缓存与写锁键：
/// - 裁剪首尾空白、`\` 统一为 `/`；
/// - 剥离 Windows 扩展长度前缀（`//?/UNC/` → `//`，`//?/` → ``）；
/// - 折叠多余连续 `/`（保留 UNC 前导 `//`）；
/// - 去除非根尾 `/`（保留 `/`、`//` 与 Windows 盘符根 `X:/`）；
/// - Windows 平台统一转为小写。
pub(crate) fn normalize_project_key(project_id: &str) -> String {
    let replaced = project_id.trim().replace('\\', "/");
    if replaced.is_empty() {
        return String::new();
    }

    let (preserve_unc, body): (bool, &str) = if replaced
        .get(..8)
        .is_some_and(|p| p.eq_ignore_ascii_case("//?/UNC/"))
    {
        (true, &replaced[8..])
    } else if let Some(rest) = replaced.strip_prefix("//?/") {
        (false, rest)
    } else if replaced.starts_with("//") && !replaced.starts_with("///") {
        (true, &replaced[2..])
    } else {
        (false, replaced.as_str())
    };

    let mut collapsed = String::with_capacity(replaced.len());
    if preserve_unc {
        collapsed.push_str("//");
    }
    let body_iter = if preserve_unc {
        body.trim_start_matches('/')
    } else {
        body
    };
    let mut prev_slash = false;
    for ch in body_iter.chars() {
        if ch == '/' {
            if !prev_slash {
                collapsed.push('/');
                prev_slash = true;
            }
        } else {
            collapsed.push(ch);
            prev_slash = false;
        }
    }

    let is_drive_root = |s: &str| {
        let b = s.as_bytes();
        b.len() == 3 && b[0].is_ascii_alphabetic() && b[1] == b':' && b[2] == b'/'
    };
    while collapsed.ends_with('/')
        && collapsed != "/"
        && collapsed != "//"
        && !is_drive_root(&collapsed)
    {
        collapsed.pop();
    }

    #[cfg(windows)]
    let collapsed = collapsed.to_lowercase();

    collapsed
}

// ──────────────────────────────────────────────────────────────────────────
// 多项目契约状态（managed by lib.rs）
// ──────────────────────────────────────────────────────────────────────────

/// 每项目累计写入次数达到此阈值后触发一次 best-effort `compact_tables()`。
pub(crate) const COMPACTION_WRITE_THRESHOLD: u64 = 100;

/// `CanonCommandState` 各按项目索引映射的最大常驻项目数（与 `vectorstore_ann` / `CANON_STORE_CACHE` 对齐）。
pub(crate) const MAX_CANON_STATE_PROJECTS: usize = 32;

fn select_lru_victim(items: &mut dyn Iterator<Item = (&str, u64, bool)>) -> Option<String> {
    let mut best: Option<(u64, &str)> = None;
    for (k, seq, ok) in items {
        if !ok {
            continue;
        }
        let cand = (seq, k);
        if best.is_none_or(|cur| cand < cur) {
            best = Some(cand);
        }
    }
    best.map(|(_, k)| k.to_string())
}

/// 确定性 LRU 淘汰辅助：当插入新键且映射已达上限时，淘汰最久未访问（同序按 key 字典序）且允许淘汰的条目。
fn evict_lru_map_entry<V>(
    map: &mut HashMap<String, V>,
    max_entries: usize,
    incoming_key: &str,
    seq_of: impl Fn(&V) -> u64,
    can_evict: impl Fn(&V) -> bool,
) -> Option<String> {
    if map.contains_key(incoming_key) || map.len() < max_entries {
        return None;
    }
    let mut iter = map
        .iter()
        .filter(|(k, _)| k.as_str() != incoming_key)
        .map(|(k, v)| (k.as_str(), seq_of(v), can_evict(v)));
    let victim = select_lru_victim(&mut iter)?;
    map.remove(&victim);
    Some(victim)
}

/// T13 命令管理的进程级状态：每项目 revision 计数 + 每项目写锁 + 写计数压实桶。
///
/// - `revisions`：canon revision 计数（ingest/supersede 自增；读路径返回当前值
///   作 `max_revision`）。内存计数，进程内单调（与 T12 缓存失效语义对齐）。
/// - `loaded`：已从持久化存储加载 revision 的项目集（避免重复加载）。
/// - `project_locks`：每项目单实例写锁（守 status.json 单实例锁契约：同项目
///   写串行，无跨库 join）。
/// - `write_counts`：每项目成功写入计数桶（T5 叶锁，达 `COMPACTION_WRITE_THRESHOLD`
///   清零并由调用方在释放叶锁后执行 best-effort 压实）。
///
/// ── A8 锁序不变式（2026-08-23 补写；原 1482881e 仅 message 声称，diff 无此文档）──
/// 1. `loaded` → `revisions` 单向顺序：lazy_load_revision 与 invalidate_project
///    均先锁 `loaded` 再锁 `revisions`（短持有，不跨 await）。任何代码不得在持有
///    revisions 的同时获取 loaded（反向顺序 = 死锁面）。
/// 2. `project_locks` 为最外层：所有写路径（ingest/supersede/bump）先取
///    project_locks，锁内才允许触碰 revisions/loaded/write_counts。禁止在
///    revisions 或 write_counts 持有期间获取 project_locks。
/// 3. `write_counts` 为独立 T5 叶锁（短持有、不跨 await、不与其他叶锁嵌套）。
///    `canon::store::CANON_STORE_CACHE` 同为独立 T5 叶锁（cap 32，短持有、不跨 await）。
/// 4. 不跨 await 持有任何 std Mutex（全部短持有；AsyncMutex 允许跨 await，
///    但只用于 project_locks 且无嵌套获取）。
/// 5. 本项目锁序与 TS 侧约定（novel-locks.ts「TS 锁在外 → Rust 命令在内」）
///    共同构成单向嵌套：TS per-key 锁 → project_locks → loaded/revisions / write_counts，
///    不存在回环。
///
/// DEBT-20260820-13 偿还：revision 持久化。bump_revision 后自动持久化到
/// store 的 meta 表；current_revision 在首次访问时从 store 延迟加载。
/// 进程重启后，TS 侧缓存从持久化 revision 预热。
type SearchSlotKey = (String, Option<i32>);

/// 单项目检索缓存：组合 `CanonQueryCache`（RRF+revision 契约）与安全投影结果。
pub(crate) struct ProjectSearchCache {
    capacity: usize,
    access_seq: u64,
    query_cache: CanonQueryCache,
    hits_by_key: HashMap<SearchSlotKey, (u64, u64, Vec<CanonSearchHit>)>,
}

impl Default for ProjectSearchCache {
    fn default() -> Self {
        Self::with_capacity(SearchConfig::default().cache_capacity)
    }
}

impl ProjectSearchCache {
    fn with_capacity(capacity: usize) -> Self {
        let capacity = capacity.max(1);
        Self {
            capacity,
            access_seq: 0,
            query_cache: CanonQueryCache::new(capacity),
            hits_by_key: HashMap::new(),
        }
    }

    fn get(&mut self, key: &CacheKey) -> Option<Vec<CanonSearchHit>> {
        self.query_cache.get(key)?;
        let slot = (key.filter_canonical.clone(), key.at_chapter);
        let next_seq = self.access_seq.wrapping_add(1);
        let entry = self.hits_by_key.get_mut(&slot)?;
        if entry.0 == key.canon_revision {
            self.access_seq = next_seq;
            entry.1 = next_seq;
            Some(entry.2.clone())
        } else {
            None
        }
    }

    fn put(&mut self, key: CacheKey, fused: Vec<FusedResult>, hits: Vec<CanonSearchHit>) {
        let slot = (key.filter_canonical.clone(), key.at_chapter);
        while !self.hits_by_key.contains_key(&slot) && self.hits_by_key.len() >= self.capacity {
            let mut best: Option<(u64, &SearchSlotKey)> = None;
            for (k, (_, s, _)) in &self.hits_by_key {
                let cand = (*s, k);
                if best.is_none_or(|cur| cand < cur) {
                    best = Some(cand);
                }
            }
            let Some((_, victim_ref)) = best else {
                break;
            };
            let victim = victim_ref.clone();
            self.hits_by_key.remove(&victim);
            self.query_cache.remove_slot(&victim.0, victim.1);
        }
        self.access_seq = self.access_seq.wrapping_add(1);
        let seq = self.access_seq;
        let rev = key.canon_revision;
        self.query_cache.put(key, fused);
        self.hits_by_key.insert(slot, (rev, seq, hits));
    }
}

type ProjectLockEntry = (Arc<AsyncMutex<()>>, u64);
type ProjectLockMap = HashMap<String, ProjectLockEntry>;

#[derive(Default)]
struct CanonCommandStateInner {
    /// 单调递增 LRU 访问序号（无锁原子递增，不引入额外锁序依赖）。
    access_seq: AtomicU64,
    /// 每项目 canon revision 及最近访问序号（ingest/supersede 自增；容量上限 `MAX_CANON_STATE_PROJECTS`）。
    revisions: Mutex<HashMap<String, (u64, u64)>>,
    /// 已从 store 加载 revision 的项目及最近访问序号（延迟加载标记；与 `revisions` 同向淘汰）。
    loaded: Mutex<HashMap<String, u64>>,
    /// 每项目单实例写锁及最近访问序号（写路径串行化；仅淘汰无外部引用的空闲锁）。
    project_locks: Mutex<ProjectLockMap>,
    /// 每项目累计成功写入次数及最近访问序号（T5 叶锁，仅用于触发周期性 compaction）。
    write_counts: Mutex<HashMap<String, (u64, u64)>>,
    /// S2-PR3：每项目混合检索缓存及最近访问序号（包装 `CanonQueryCache`，按 `(project, revision)` 自动失效）。
    /// 独立叶锁，绝不与 `loaded`/`revisions`/`project_locks`/`write_counts` 嵌套或跨 `.await` 持有（守 A8）。
    query_caches: Mutex<HashMap<String, (ProjectSearchCache, u64)>>,
    /// 每项目后台压实在途标志及最近访问序号（独立 T5 叶锁，防止同项目重复并发 `compact_tables`）。
    compacting: Mutex<HashMap<String, (Arc<AtomicBool>, u64)>>,
    /// 可选可注入后端工厂（`None` 时默认打开生产 LanceDB 后端）。
    backend_factory: Option<crate::canon::backend::CanonBackendFactory>,
    /// 可选自定义后端失效回调（与 `backend_factory` 搭配，替代 LanceDB 缓存失效）。
    backend_invalidator: Option<crate::canon::backend::CanonBackendInvalidator>,
    /// 单测用压实阈值覆写（0 表示使用默认 `COMPACTION_WRITE_THRESHOLD`）。
    #[cfg(test)]
    compaction_threshold_override: std::sync::atomic::AtomicU64,
}

#[derive(Clone, Default)]
pub struct CanonCommandState {
    inner: Arc<CanonCommandStateInner>,
}

impl CanonCommandState {
    /// 使用自定义 [`CanonBackendFactory`] 构造状态（支持运行时与测试全路径无 LanceDB 后端注入）。
    pub fn with_backend_factory(factory: crate::canon::backend::CanonBackendFactory) -> Self {
        Self {
            inner: Arc::new(CanonCommandStateInner {
                backend_factory: Some(factory),
                ..CanonCommandStateInner::default()
            }),
        }
    }

    /// 使用自定义 [`CanonBackendFactory`] 与项目缓存失效回调构造状态（完全脱离 LanceDB 全局缓存）。
    pub fn with_backend_factory_and_invalidator(
        factory: crate::canon::backend::CanonBackendFactory,
        invalidator: crate::canon::backend::CanonBackendInvalidator,
    ) -> Self {
        Self {
            inner: Arc::new(CanonCommandStateInner {
                backend_factory: Some(factory),
                backend_invalidator: Some(invalidator),
                ..CanonCommandStateInner::default()
            }),
        }
    }

    /// 按状态已配置工厂打开项目存储后端（默认返回 [`LanceDbCanonBackend`]）。
    pub(crate) async fn open_backend(
        &self,
        project_id: &str,
    ) -> Result<Arc<dyn crate::canon::backend::CanonStorageBackend>, String> {
        if let Some(ref factory) = self.inner.backend_factory {
            (factory)(project_id.to_string()).await
        } else {
            crate::canon::backend::open_canon_backend(project_id).await
        }
    }
    fn next_seq(&self) -> u64 {
        self.inner.access_seq.fetch_add(1, Ordering::Relaxed)
    }

    fn lock_revisions(&self) -> std::sync::MutexGuard<'_, HashMap<String, (u64, u64)>> {
        lock_recover(&self.inner.revisions)
    }

    fn lock_loaded(&self) -> std::sync::MutexGuard<'_, HashMap<String, u64>> {
        lock_recover(&self.inner.loaded)
    }

    fn lock_project_locks(&self) -> std::sync::MutexGuard<'_, ProjectLockMap> {
        lock_recover(&self.inner.project_locks)
    }

    fn lock_write_counts(&self) -> std::sync::MutexGuard<'_, HashMap<String, (u64, u64)>> {
        lock_recover(&self.inner.write_counts)
    }

    fn lock_query_caches(
        &self,
    ) -> std::sync::MutexGuard<'_, HashMap<String, (ProjectSearchCache, u64)>> {
        lock_recover(&self.inner.query_caches)
    }

    fn lock_compacting(
        &self,
    ) -> std::sync::MutexGuard<'_, HashMap<String, (Arc<AtomicBool>, u64)>> {
        lock_recover(&self.inner.compacting)
    }

    /// 尝试抢占指定项目的后台压实在途标志；若已有后台压实进行中则返回 `None`。
    /// 严守 T5 叶锁语义：短持有，不跨 `.await`。
    pub(crate) fn try_acquire_compaction_flag(
        &self,
        project_path: &str,
    ) -> Option<Arc<AtomicBool>> {
        let key = normalize_project_key(project_path);
        let seq = self.next_seq();
        let flag = {
            let mut map = self.lock_compacting();
            while evict_lru_map_entry(
                &mut map,
                MAX_CANON_STATE_PROJECTS,
                &key,
                |(_, s)| *s,
                |(f, _)| !f.load(Ordering::Acquire),
            )
            .is_some()
            {}
            let entry = map
                .entry(key)
                .or_insert_with(|| (Arc::new(AtomicBool::new(false)), seq));
            entry.1 = seq;
            entry.0.clone()
        };
        if flag
            .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
            .is_ok()
        {
            Some(flag)
        } else {
            None
        }
    }

    /// 按 A8 `loaded -> revisions` 锁序同步淘汰超出 `MAX_CANON_STATE_PROJECTS` 的最久未用项目。
    fn evict_loaded_and_revisions(
        loaded: &mut HashMap<String, u64>,
        revs: &mut HashMap<String, (u64, u64)>,
        incoming_key: &str,
    ) {
        while let Some(victim) = evict_lru_map_entry(
            loaded,
            MAX_CANON_STATE_PROJECTS,
            incoming_key,
            |&seq| seq,
            |_| true,
        ) {
            revs.remove(&victim);
        }
        while evict_lru_map_entry(
            revs,
            MAX_CANON_STATE_PROJECTS,
            incoming_key,
            |&(_, seq)| seq,
            |_| true,
        )
        .is_some()
        {}
    }

    pub(crate) fn get_cached_search(
        &self,
        project_id: &str,
        key: &CacheKey,
    ) -> Option<Vec<CanonSearchHit>> {
        let proj = normalize_project_key(project_id);
        let mut caches = self.lock_query_caches();
        let entry = caches.get_mut(&proj)?;
        entry.1 = self.next_seq();
        entry.0.get(key)
    }

    pub(crate) fn put_cached_search(
        &self,
        project_id: &str,
        key: CacheKey,
        fused: Vec<FusedResult>,
        hits: Vec<CanonSearchHit>,
    ) {
        let proj = normalize_project_key(project_id);
        let seq = self.next_seq();
        let mut caches = self.lock_query_caches();
        while evict_lru_map_entry(
            &mut caches,
            MAX_CANON_STATE_PROJECTS,
            &proj,
            |(_, s)| *s,
            |_| true,
        )
        .is_some()
        {}
        let entry = caches
            .entry(proj)
            .or_insert_with(|| (ProjectSearchCache::default(), seq));
        entry.1 = seq;
        entry.0.put(key, fused, hits);
    }

    fn compaction_threshold(&self) -> u64 {
        #[cfg(test)]
        {
            let custom = self
                .inner
                .compaction_threshold_override
                .load(std::sync::atomic::Ordering::Relaxed);
            if custom > 0 {
                return custom;
            }
        }
        COMPACTION_WRITE_THRESHOLD
    }

    /// 累加该项目成功写入次数；达到压实阈值时清零当前项目桶并返回 `true`。
    /// 严守 T5 叶锁语义：短临界区，绝不跨 `.await`。
    pub(crate) fn record_writes_and_should_compact(&self, project_path: &str, delta: u64) -> bool {
        if delta == 0 {
            return false;
        }
        let key = normalize_project_key(project_path);
        let threshold = self.compaction_threshold();
        let seq = self.next_seq();
        let mut counts = self.lock_write_counts();
        while evict_lru_map_entry(
            &mut counts,
            MAX_CANON_STATE_PROJECTS,
            &key,
            |&(_, s)| s,
            |_| true,
        )
        .is_some()
        {}
        let entry = counts.entry(key).or_insert((0, seq));
        entry.0 = entry.0.saturating_add(delta);
        entry.1 = seq;
        if entry.0 >= threshold {
            entry.0 = 0;
            true
        } else {
            false
        }
    }

    #[cfg(test)]
    pub(crate) fn set_compaction_threshold_for_test(&self, threshold: u64) {
        self.inner
            .compaction_threshold_override
            .store(threshold, std::sync::atomic::Ordering::Relaxed);
    }

    #[cfg(test)]
    pub(crate) fn write_count_for_test(&self, project_path: &str) -> u64 {
        let key = normalize_project_key(project_path);
        self.lock_write_counts()
            .get(&key)
            .map(|&(count, _)| count)
            .unwrap_or(0)
    }

    #[cfg(test)]
    pub(crate) fn state_sizes_for_test(&self) -> (usize, usize, usize, usize, usize) {
        let (loaded_len, rev_len) = {
            let loaded = self.lock_loaded();
            let revs = self.lock_revisions();
            (loaded.len(), revs.len())
        };
        let locks_len = self.lock_project_locks().len();
        let writes_len = self.lock_write_counts().len();
        let caches_len = self.lock_query_caches().len();
        (rev_len, loaded_len, locks_len, writes_len, caches_len)
    }

    /// 当前 revision（读路径用，无副作用）。
    /// 若该项目尚未从持久化存储加载，返回 0（调用方需在打开 store 后
    /// 调用 `lazy_load_revision` 补充）。
    pub fn current_revision(&self, project_id: &str) -> u64 {
        let key = normalize_project_key(project_id);
        let mut revs = self.lock_revisions();
        if let Some((rev, seq)) = revs.get_mut(&key) {
            *seq = self.next_seq();
            *rev
        } else {
            0
        }
    }

    /// 是否已从持久化存储加载过 revision。
    pub fn is_loaded(&self, project_id: &str) -> bool {
        let key = normalize_project_key(project_id);
        let mut loaded = self.lock_loaded();
        if let Some(seq) = loaded.get_mut(&key) {
            *seq = self.next_seq();
            true
        } else {
            false
        }
    }

    /// 从持久化存储延迟加载 revision（仅首次调用有效）。
    /// M2-01：采用单调上界更新（仅当 `persisted > *entry` 时更新），防止并发读
    /// 在写路径 bump 之后用较旧的持久化值回退内存 revision；严守 A8 `loaded → revisions` 锁序。
    pub async fn lazy_load_revision(
        &self,
        project_id: &str,
        backend: &dyn CanonStorageBackend,
    ) -> Result<(), String> {
        let key = normalize_project_key(project_id);
        // 先检查 loaded 集（短持有锁，不跨 await）
        {
            let mut loaded = self.lock_loaded();
            if let Some(seq) = loaded.get_mut(&key) {
                *seq = self.next_seq();
                return Ok(());
            }
        }
        // 锁已释放，安全 await
        let persisted = backend.load_revision().await?;
        let seq = self.next_seq();
        // A8 单向锁序：先锁 loaded 再锁 revisions，不跨 await，单调上界更新并原子标记已加载。
        let mut loaded = self.lock_loaded();
        let mut revs = self.lock_revisions();
        Self::evict_loaded_and_revisions(&mut loaded, &mut revs, &key);
        if persisted > 0 {
            let entry = revs.entry(key.clone()).or_insert((0, seq));
            if persisted > entry.0 {
                entry.0 = persisted;
            }
            entry.1 = seq;
        }
        loaded.insert(key, seq);
        Ok(())
    }

    /// 使指定项目的内存 revision、延迟加载标记、写计数桶与检索缓存失效（如备份恢复替换 LanceDB 后调用）。
    /// 严守 A8 单向锁序：先锁 `loaded` 再锁 `revisions` 原子清除，释放后再依次清除独立叶锁。
    pub fn invalidate_project(&self, project_id: &str) {
        let key = normalize_project_key(project_id);
        {
            let mut loaded = self.lock_loaded();
            let mut revs = self.lock_revisions();
            loaded.remove(&key);
            revs.remove(&key);
        }
        self.lock_write_counts().remove(&key);
        self.lock_query_caches().remove(&key);
        {
            let mut compacting = self.lock_compacting();
            if compacting
                .get(&key)
                .is_some_and(|(flag, _)| !flag.load(Ordering::Acquire))
            {
                compacting.remove(&key);
            }
        }
        if let Some(ref invalidator) = self.inner.backend_invalidator {
            (invalidator)(project_id);
        } else if self.inner.backend_factory.is_none() {
            crate::canon::store::invalidate_canon_store_cache(project_id);
        }
    }

    /// 写路径落盘成功后设置内存 revision 并标记已加载，同时清除该项目旧检索缓存。
    /// 严守 A8 单向锁序：先锁 `loaded` 再锁 `revisions` 释放，再清理叶锁 `query_caches`。
    pub fn set_revision(&self, project_id: &str, rev: u64) {
        let key = normalize_project_key(project_id);
        let seq = self.next_seq();
        {
            let mut loaded = self.lock_loaded();
            let mut revs = self.lock_revisions();
            Self::evict_loaded_and_revisions(&mut loaded, &mut revs, &key);
            revs.insert(key.clone(), (rev, seq));
            loaded.insert(key.clone(), seq);
        }
        self.lock_query_caches().remove(&key);
    }

    /// 写路径自增并返回新 revision（仅单测辅助；生产写路径已改为落盘后调用 `set_revision`）。
    #[cfg(test)]
    pub fn bump_revision(&self, project_id: &str) -> u64 {
        let key = normalize_project_key(project_id);
        let seq = self.next_seq();
        let next = {
            let mut m = self.lock_revisions();
            while evict_lru_map_entry(
                &mut m,
                MAX_CANON_STATE_PROJECTS,
                &key,
                |&(_, s)| s,
                |_| true,
            )
            .is_some()
            {}
            let e = m.entry(key.clone()).or_insert((0, seq));
            e.0 += 1;
            e.1 = seq;
            e.0
        };
        self.lock_query_caches().remove(&key);
        next
    }

    /// 取（或建）该项目的写锁；首次访问即注册，等价单实例锁。
    /// 容量超限时仅淘汰 `Arc::strong_count == 1` 的空闲锁，避免破坏活跃写串行性。
    pub fn write_lock(&self, project_id: &str) -> Arc<AsyncMutex<()>> {
        let key = normalize_project_key(project_id);
        let seq = self.next_seq();
        let mut m = self.lock_project_locks();
        while evict_lru_map_entry(
            &mut m,
            MAX_CANON_STATE_PROJECTS,
            &key,
            |(_, s)| *s,
            |(lock, _)| Arc::strong_count(lock) == 1,
        )
        .is_some()
        {}
        let entry = m
            .entry(key)
            .or_insert_with(|| (Arc::new(AsyncMutex::new(())), seq));
        entry.1 = seq;
        entry.0.clone()
    }
}

// ──────────────────────────────────────────────────────────────────────────
// `#[tauri::command]` 包装（首参 project_id 进签名；JS 侧 camelCase = projectId）
// ──────────────────────────────────────────────────────────────────────────

async fn assert_canon_project_scope(
    project_id: &str,
    access: crate::fs_scope::Access,
) -> Result<(), String> {
    let owned = project_id.to_string();
    crate::panic_guard::run_scope_guarded_blocking("assert_canon_project_scope", move || {
        crate::fs_scope::assert_path(std::path::Path::new(&owned), access)
    })
    .await
}

#[tauri::command]
pub async fn canon_upsert_entities(
    state: State<'_, CanonCommandState>,
    project_id: String,
    entities: Vec<CanonEntity>,
) -> Result<CanonUpsertEntitiesResponse, String> {
    crate::panic_guard::run_guarded_async("canon_upsert_entities", async move {
        crate::app_lock::require_unlocked_async().await?;
        assert_canon_project_scope(&project_id, crate::fs_scope::Access::Write).await?;
        canon_upsert_entities_impl(state.inner(), project_id, entities).await
    })
    .await
}

#[tauri::command]
pub async fn canon_query(
    state: State<'_, CanonCommandState>,
    project_id: String,
    filter: CanonEdgeFilter,
) -> Result<CanonQueryResponse, String> {
    crate::panic_guard::run_guarded_async("canon_query", async move {
        crate::app_lock::require_unlocked_async().await?;
        assert_canon_project_scope(&project_id, crate::fs_scope::Access::Read).await?;
        canon_query_impl(state.inner(), project_id, filter).await
    })
    .await
}

#[tauri::command]
pub async fn canon_query_batch(
    state: State<'_, CanonCommandState>,
    project_id: String,
    filters: Vec<CanonEdgeFilter>,
) -> Result<CanonQueryBatchResponse, String> {
    crate::panic_guard::run_guarded_async("canon_query_batch", async move {
        crate::app_lock::require_unlocked_async().await?;
        assert_canon_project_scope(&project_id, crate::fs_scope::Access::Read).await?;
        canon_query_batch_impl(state.inner(), project_id, filters).await
    })
    .await
}

/// POV 认知轴便利封装（分页版）。消费方：character-cognition.ts（无分页）
/// 与 canon-facts-known-by-panel（服务端分页）。
#[tauri::command]
pub async fn canon_facts_known_by(
    state: State<'_, CanonCommandState>,
    project_id: String,
    pov: String,
    at_chapter: Option<i32>,
    include_invalidated: Option<bool>,
    offset: Option<usize>,
    limit: Option<usize>,
) -> Result<CanonFactsKnownByResponse, String> {
    crate::panic_guard::run_guarded_async("canon_facts_known_by", async move {
        crate::app_lock::require_unlocked_async().await?;
        assert_canon_project_scope(&project_id, crate::fs_scope::Access::Read).await?;
        canon_facts_known_by_impl(
            state.inner(),
            project_id,
            pov,
            at_chapter,
            include_invalidated,
            offset,
            limit,
        )
        .await
    })
    .await
}

#[tauri::command]
pub async fn canon_ingest_episode(
    state: State<'_, CanonCommandState>,
    project_id: String,
    episode: CanonEpisode,
) -> Result<CanonWriteResponse, String> {
    crate::panic_guard::run_guarded_async("canon_ingest_episode", async move {
        crate::app_lock::require_unlocked_async().await?;
        assert_canon_project_scope(&project_id, crate::fs_scope::Access::Write).await?;
        canon_ingest_episode_impl(state.inner(), project_id, episode).await
    })
    .await
}

#[tauri::command]
pub async fn canon_supersede_edges(
    state: State<'_, CanonCommandState>,
    project_id: String,
    request: SupersedeRequest,
) -> Result<CanonSupersedeResponse, String> {
    crate::panic_guard::run_guarded_async("canon_supersede_edges", async move {
        crate::app_lock::require_unlocked_async().await?;
        assert_canon_project_scope(&project_id, crate::fs_scope::Access::Write).await?;
        canon_supersede_edges_impl(state.inner(), project_id, request).await
    })
    .await
}

#[tauri::command]
pub async fn canon_query_episodes(
    state: State<'_, CanonCommandState>,
    project_id: String,
    chapter_number: i32,
    offset: Option<usize>,
    limit: Option<usize>,
) -> Result<CanonQueryEpisodesResponse, String> {
    crate::panic_guard::run_guarded_async("canon_query_episodes", async move {
        crate::app_lock::require_unlocked_async().await?;
        assert_canon_project_scope(&project_id, crate::fs_scope::Access::Read).await?;
        canon_query_episodes_impl(state.inner(), project_id, chapter_number, offset, limit).await
    })
    .await
}

/// 内部能力：仅程序化消费（canon-dual-write.ts），无直接 UI 入口。
#[tauri::command]
pub async fn canon_get_revision(
    state: State<'_, CanonCommandState>,
    project_id: String,
) -> Result<CanonQueryResponse, String> {
    crate::panic_guard::run_guarded_async("canon_get_revision", async move {
        crate::app_lock::require_unlocked_async().await?;
        assert_canon_project_scope(&project_id, crate::fs_scope::Access::Read).await?;
        canon_get_revision_impl(state.inner(), project_id).await
    })
    .await
}

// ── DEBT-20260820-15b：divergence trace 持久化 ──

#[tauri::command]
pub async fn canon_save_divergence_trace(
    state: State<'_, CanonCommandState>,
    project_id: String,
    trace_json: String,
) -> Result<(), String> {
    crate::panic_guard::run_guarded_async("canon_save_divergence_trace", async move {
        crate::app_lock::require_unlocked_async().await?;
        assert_canon_project_scope(&project_id, crate::fs_scope::Access::Write).await?;
        canon_save_divergence_trace_impl(state.inner(), project_id, trace_json).await
    })
    .await
}

#[tauri::command]
pub async fn canon_load_divergence_trace(
    state: State<'_, CanonCommandState>,
    project_id: String,
) -> Result<String, String> {
    crate::panic_guard::run_guarded_async("canon_load_divergence_trace", async move {
        crate::app_lock::require_unlocked_async().await?;
        assert_canon_project_scope(&project_id, crate::fs_scope::Access::Read).await?;
        canon_load_divergence_trace_impl(state.inner(), project_id).await
    })
    .await
}

/// 混合全文 + 衰减 + 图邻域预算 + per-(project, revision) 缓存检索命令。
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn canon_search(
    state: State<'_, CanonCommandState>,
    project_id: String,
    query: String,
    entity_type: Option<String>,
    chapter_min: Option<i32>,
    chapter_max: Option<i32>,
    limit: Option<usize>,
    budget_ms: Option<u64>,
    query_embedding: Option<Vec<f32>>,
    pov_character: Option<String>,
    include_story_invalidated: Option<bool>,
    strict_bitemporal: Option<bool>,
) -> Result<CanonSearchResponse, String> {
    crate::panic_guard::run_guarded_async("canon_search", async move {
        crate::app_lock::require_unlocked_async().await?;
        assert_canon_project_scope(&project_id, crate::fs_scope::Access::Read).await?;
        canon_search_with_bitemporal_impl(
            state.inner(),
            project_id,
            query,
            entity_type,
            chapter_min,
            chapter_max,
            limit,
            budget_ms,
            query_embedding,
            pov_character,
            include_story_invalidated,
            strict_bitemporal,
        )
        .await
    })
    .await
}

/// 同进程本地候选重排命令（MOD-04：512-token 滑窗 max-pooling + local_files_only 探针 + 超时部分保留）。
#[tauri::command]
pub async fn canon_rerank_local(
    query: String,
    candidates: Vec<LocalRerankCandidate>,
    query_embedding: Option<Vec<f32>>,
    model_path: Option<String>,
    timeout_ms: Option<u64>,
    local_files_only: Option<bool>,
) -> Result<LocalRerankResponse, String> {
    crate::panic_guard::run_guarded_async("canon_rerank_local", async move {
        crate::app_lock::require_unlocked_async().await?;
        if let Some(ref raw_path) = model_path {
            let trimmed = raw_path.trim();
            if !trimmed.is_empty() {
                assert_canon_project_scope(trimmed, crate::fs_scope::Access::Read).await?;
            }
        }
        let offline_only = local_files_only.unwrap_or(true);
        tokio::task::spawn_blocking(move || {
            crate::canon::rerank_local::rerank_local_hybrid_sync(
                &query,
                &candidates,
                query_embedding.as_deref(),
                model_path.as_deref(),
                timeout_ms,
                offline_only,
            )
        })
        .await
        .ctx("canon_rerank_local task join error")
    })
    .await
}

/// `canon_retract_transaction` 双时态事务回滚响应（#196.10）。
#[derive(Debug, Clone, serde::Serialize)]
pub struct CanonRetractTransactionResponse {
    /// 本次新写入 `expired_at` 的边条数。
    pub retracted: usize,
    /// 因已有更早或相等 `expired_at` 而幂等跳过的边条数。
    pub already_retracted: usize,
    /// 生效的现实事务撤回时间戳（Unix seconds）。
    pub expired_at: i64,
    /// 写后 revision（存在实际撤回写入时自增）。
    pub max_revision: u64,
}

fn current_unix_secs() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

/// 双时态现实事务回滚核心逻辑：按 `edge_ids` 与/或 `chapter_number` 定位目标边，
/// 经 `bitemporal::retract_transaction` 写入 `expired_at` 并持久化 revision。
pub async fn canon_retract_transaction_impl(
    state: &CanonCommandState,
    project_id: String,
    edge_ids: Option<Vec<String>>,
    chapter_number: Option<i32>,
    txn_time_secs: Option<i64>,
) -> Result<CanonRetractTransactionResponse, String> {
    let id_set: Option<std::collections::HashSet<String>> = edge_ids.and_then(|ids| {
        let cleaned: std::collections::HashSet<String> = ids
            .into_iter()
            .map(|id| id.trim().to_string())
            .filter(|id| !id.is_empty())
            .collect();
        if cleaned.is_empty() {
            None
        } else {
            Some(cleaned)
        }
    });
    if id_set.is_none() && chapter_number.is_none() {
        return Err(
            "canon_retract_transaction requires non-empty edge_ids or chapter_number".to_string(),
        );
    }

    let lock = state.write_lock(&project_id);
    let _guard = lock.lock().await;
    let backend = state.open_backend(&project_id).await?;
    if !state.is_loaded(&project_id) {
        state
            .lazy_load_revision(&project_id, backend.as_ref())
            .await?;
    }

    let all_edges = backend
        .query_edges(&CanonEdgeFilter {
            include_invalidated: Some(true),
            include_txn_retracted: Some(true),
            archived: Some(false),
            ..Default::default()
        })
        .await?;

    let effective_txn_secs = txn_time_secs.unwrap_or_else(current_unix_secs);
    let mut to_update: Vec<CanonEdge> = Vec::new();
    let mut already_retracted = 0usize;

    for mut edge in all_edges {
        if let Some(ref ids) = id_set {
            if !ids.contains(&edge.id) {
                continue;
            }
        }
        if let Some(ch) = chapter_number {
            let matches_chapter = edge.source_chapter == Some(ch)
                || (edge.source_chapter.is_none() && edge.valid_at == Some(ch));
            if !matches_chapter {
                continue;
            }
        }
        if crate::canon::bitemporal::retract_transaction(&mut edge, effective_txn_secs) {
            to_update.push(edge);
        } else {
            already_retracted += 1;
        }
    }

    if to_update.is_empty() {
        return Ok(CanonRetractTransactionResponse {
            retracted: 0,
            already_retracted,
            expired_at: effective_txn_secs,
            max_revision: state.current_revision(&project_id),
        });
    }

    let pre_edges_version = backend.table_version(CANON_TABLE_EDGES).await?;
    for edge in &to_update {
        if let Err(err) = backend.upsert_edge(edge.clone()).await {
            let rb = backend
                .rollback_table_version(
                    CANON_TABLE_EDGES,
                    pre_edges_version,
                    "canon_retract_transaction_impl/upsert_err",
                )
                .await;
            state.invalidate_project(&project_id);
            return Err(match rb {
                Ok(()) => err,
                Err(rb_err) => format!("{err}; {rb_err}"),
            });
        }
    }

    let next_revision = state.current_revision(&project_id).saturating_add(1);
    if let Err(err) = backend.save_revision(next_revision).await {
        let rb = backend
            .rollback_table_version(
                CANON_TABLE_EDGES,
                pre_edges_version,
                "canon_retract_transaction_impl/save_rev_err",
            )
            .await;
        state.invalidate_project(&project_id);
        return Err(match rb {
            Ok(()) => err,
            Err(rb_err) => format!("{err}; {rb_err}"),
        });
    }

    state.set_revision(&project_id, next_revision);
    let _ = state.record_writes_and_should_compact(&project_id, to_update.len() as u64);
    Ok(CanonRetractTransactionResponse {
        retracted: to_update.len(),
        already_retracted,
        expired_at: effective_txn_secs,
        max_revision: next_revision,
    })
}

/// 双时态事务回滚 IPC（#196.10）：按边 ID 或章节号归档现实事务轴 `expired_at`，
/// 保留故事区间供审计回溯，同时在默认最新现实视角中自动屏蔽已撤回边。
#[tauri::command]
pub async fn canon_retract_transaction(
    state: State<'_, CanonCommandState>,
    project_id: String,
    edge_ids: Option<Vec<String>>,
    chapter_number: Option<i32>,
    txn_time_secs: Option<i64>,
) -> Result<CanonRetractTransactionResponse, String> {
    crate::panic_guard::run_guarded_async("canon_retract_transaction", async move {
        crate::app_lock::require_unlocked_async().await?;
        assert_canon_project_scope(&project_id, crate::fs_scope::Access::Write).await?;
        canon_retract_transaction_impl(
            state.inner(),
            project_id,
            edge_ids,
            chapter_number,
            txn_time_secs,
        )
        .await
    })
    .await
}

// ──────────────────────────────────────────────────────────────────────────
// 单元测试（IPC 冒烟：5 命令全绿 + 多项目契约 + max_revision）
// ──────────────────────────────────────────────────────────────────────────

#[cfg(test)]
#[path = "commands_tests.rs"]
mod tests;

#[cfg(test)]
#[path = "commands_w3c2_tests.rs"]
mod w3c2_tests;
