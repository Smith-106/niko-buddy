// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

//! Canon 存储后端抽象层（D3.4 可替换性端口）。
//!
//! 定义引擎无关的 [`CanonStorageBackend`] trait，隔离上层命令/业务逻辑与底层存储实现：
//!   - [`LanceDbCanonBackend`]：生产默认 LanceDB 持久化实现（委托 [`CanonStore`]）；
//!   - [`InMemoryCanonBackend`]：零磁盘 IO 内存实现（委托 [`CanonState`] + 内存版本/审计表），
//!     供快速确定性测试与轻量/替代后端无缝替换。

use std::collections::{HashMap, HashSet};
use std::future::Future;
use std::pin::Pin;
use std::sync::{Arc, RwLock};

use futures::TryStreamExt;
use lancedb::query::{ExecutableQuery, QueryBase};

use crate::canon::backfill::{
    delete_canon_vectors, recall_canon_vectors, upsert_canon_vectors, CanonVectorRow,
};
use crate::canon::bitemporal::{filter_edges_bitemporal, BitemporalFilter};
use crate::canon::search::{CanonFtsTable, CanonSearch};
use crate::canon::search_scoring::{RecallItem, RecallSource};
use crate::canon::store::{CanonState, CanonStore};
use crate::canon::store_state::{read_data_column, sql_str};
use crate::canon::types::{
    CanonEdge, CanonEdgeFilter, CanonEntity, CanonEpisode, CanonEvent, SchemaVersion,
    SupersedeRequest, SupersedeResult, CANON_TABLE_EDGES, CANON_TABLE_ENTITIES,
    CANON_TABLE_EPISODES, CANON_TABLE_EVENTS,
};

/// 异步 trait 返回类型别名（免外部 `async-trait` 宏依赖，支持 `dyn CanonStorageBackend`）。
pub type BackendFuture<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;

/// 可注入的 Canon 后端工厂（允许运行时或测试替换存储实现而不碰 LanceDB）。
pub type CanonBackendFactory = Arc<
    dyn Fn(String) -> BackendFuture<'static, Result<Arc<dyn CanonStorageBackend>, String>>
        + Send
        + Sync,
>;

/// 可选的自定义后端项目缓存失效回调（搭配 [`CanonBackendFactory`] 使用，避免触碰 LanceDB 全局缓存）。
pub type CanonBackendInvalidator = Arc<dyn Fn(&str) + Send + Sync>;

/// 引擎无关的 Canon 图谱存储端口（D3.4 存储可替换抽象，覆盖全部核心 CRUD / 事务回滚 / 元数据操作）。
pub trait CanonStorageBackend: Send + Sync {
    /// 返回存储后端标识符（如 `"lancedb"` / `"in_memory"`）。
    fn backend_name(&self) -> &'static str;

    /// 当前已打开存储的 schema 版本。
    fn schema_version(&self) -> SchemaVersion;

    /// 批量写入或合并实体节点，返回写入条数。
    fn upsert_entities<'a>(
        &'a self,
        entities: &'a [CanonEntity],
    ) -> BackendFuture<'a, Result<usize, String>>;

    /// 写入单条正典关系边。
    fn upsert_edge<'a>(&'a self, edge: CanonEdge) -> BackendFuture<'a, Result<(), String>>;

    /// 按结构化过滤条件查询正典边集合。
    fn query_edges<'a>(
        &'a self,
        filter: &'a CanonEdgeFilter,
    ) -> BackendFuture<'a, Result<Vec<CanonEdge>, String>>;

    /// 按结构化过滤条件分页查询正典边集合（返回当前页与全量计数）。
    fn query_edges_paged<'a>(
        &'a self,
        filter: &'a CanonEdgeFilter,
    ) -> BackendFuture<'a, Result<(Vec<CanonEdge>, usize), String>>;

    /// 按章节号分页查询未归档 episodes（返回当前页与全量计数）。
    fn query_episodes_by_chapter<'a>(
        &'a self,
        chapter_number: i32,
        offset: Option<usize>,
        limit: Option<usize>,
    ) -> BackendFuture<'a, Result<(Vec<CanonEpisode>, usize), String>>;

    /// 按双时态超代规则封顶旧边并写入新边。
    fn supersede_edges<'a>(
        &'a self,
        req: SupersedeRequest,
    ) -> BackendFuture<'a, Result<SupersedeResult, String>>;

    /// 幂等写入章节事件（`true` 表示首次写入，`false` 表示同 digest 去重跳过）。
    fn ingest_episode<'a>(&'a self, ep: CanonEpisode) -> BackendFuture<'a, Result<bool, String>>;

    /// 从持久化元数据加载 canon revision（未初始化返回 0）。
    fn load_revision(&self) -> BackendFuture<'_, Result<u64, String>>;

    /// 持久化保存 canon revision。
    fn save_revision(&self, revision: u64) -> BackendFuture<'_, Result<(), String>>;

    /// 持久化保存双写对账分歧追踪 JSON。
    fn save_divergence_trace<'a>(&'a self, json: &'a str) -> BackendFuture<'a, Result<(), String>>;

    /// 读取持久化双写对账分歧追踪 JSON（不存在返回空串）。
    fn load_divergence_trace(&self) -> BackendFuture<'_, Result<String, String>>;

    /// 写入不可变审计事件日志（先落日志再改状态）。
    fn append_canon_event<'a>(
        &'a self,
        ev: &'a mut CanonEvent,
    ) -> BackendFuture<'a, Result<(), String>>;

    /// 读取指定表的当前版本号（供失败回滚锚定）。
    fn table_version<'a>(&'a self, table_name: &'a str) -> BackendFuture<'a, Result<u64, String>>;

    /// 将指定表回滚到写前版本号，返回回滚是否成功以便调用方感知部分回滚风险。
    fn rollback_table_version<'a>(
        &'a self,
        table_name: &'a str,
        version: u64,
        context: &'a str,
    ) -> BackendFuture<'a, Result<(), String>>;

    /// 后台压实与旧版本清理（best-effort）。
    fn compact_tables(&self) -> BackendFuture<'_, Result<(), String>>;

    /// 按表名与 ID 集合批量读取原始序列化 JSON 行（返回 `(rows, degraded)`）。
    fn load_raw_rows_by_ids<'a>(
        &'a self,
        table_name: &'a str,
        ids: &'a HashSet<String>,
    ) -> BackendFuture<'a, Result<(Vec<String>, bool), String>>;

    /// 同步实体向量索引（新增/更新非零向量行并清理归档实体向量）。
    fn sync_entity_vectors<'a>(
        &'a self,
        vector_rows: &'a [CanonVectorRow],
        archived_ids: &'a [String],
    ) -> BackendFuture<'a, Result<(), String>>;

    /// 全表 FTS / 关键词召回（返回命名空间化后的 `(RecallItem 列表, degraded)`）。
    fn recall_fts<'a>(
        &'a self,
        query: &'a str,
        entity_type_norm: Option<&'a str>,
        recall_limit: usize,
    ) -> BackendFuture<'a, (Vec<RecallItem>, bool)>;

    /// 实体稠密向量召回（返回 `(RecallItem 列表, degraded)`）。
    fn recall_vectors<'a>(
        &'a self,
        query_embedding: Option<&'a [f32]>,
        entity_type_norm: Option<&'a str>,
        chapter_max: Option<i32>,
        recall_limit: usize,
    ) -> BackendFuture<'a, (Vec<RecallItem>, bool)>;

    /// 双时态边查询（过滤故事内失效与现实现改稿撤回）。
    fn query_edges_bitemporal<'a>(
        &'a self,
        filter: &'a CanonEdgeFilter,
        bi_filter: &'a BitemporalFilter,
    ) -> BackendFuture<'a, Result<Vec<CanonEdge>, String>>;
}

/// 生产 LanceDB 后端适配器（零逃生舱口，全部命令逻辑经由 [`CanonStorageBackend`] 多态调用）。
pub struct LanceDbCanonBackend {
    inner: CanonStore,
}

impl LanceDbCanonBackend {
    pub async fn open(project_path: &str) -> Result<Self, String> {
        let inner = CanonStore::open(project_path).await?;
        Ok(Self { inner })
    }
}

impl CanonStorageBackend for LanceDbCanonBackend {
    fn backend_name(&self) -> &'static str {
        "lancedb"
    }

    fn schema_version(&self) -> SchemaVersion {
        self.inner.manifest.version
    }

    fn upsert_entities<'a>(
        &'a self,
        entities: &'a [CanonEntity],
    ) -> BackendFuture<'a, Result<usize, String>> {
        Box::pin(async move { self.inner.upsert_entities(entities).await })
    }

    fn upsert_edge<'a>(&'a self, edge: CanonEdge) -> BackendFuture<'a, Result<(), String>> {
        Box::pin(async move { self.inner.upsert_edge(edge).await })
    }

    fn query_edges<'a>(
        &'a self,
        filter: &'a CanonEdgeFilter,
    ) -> BackendFuture<'a, Result<Vec<CanonEdge>, String>> {
        Box::pin(async move { self.inner.query_edges(filter).await })
    }

    fn query_edges_paged<'a>(
        &'a self,
        filter: &'a CanonEdgeFilter,
    ) -> BackendFuture<'a, Result<(Vec<CanonEdge>, usize), String>> {
        Box::pin(async move { self.inner.query_edges_paged(filter).await })
    }

    fn query_episodes_by_chapter<'a>(
        &'a self,
        chapter_number: i32,
        offset: Option<usize>,
        limit: Option<usize>,
    ) -> BackendFuture<'a, Result<(Vec<CanonEpisode>, usize), String>> {
        Box::pin(async move {
            self.inner
                .query_episodes_by_chapter(chapter_number, offset, limit)
                .await
        })
    }

    fn supersede_edges<'a>(
        &'a self,
        req: SupersedeRequest,
    ) -> BackendFuture<'a, Result<SupersedeResult, String>> {
        Box::pin(async move { self.inner.supersede_edges(req).await })
    }

    fn ingest_episode<'a>(&'a self, ep: CanonEpisode) -> BackendFuture<'a, Result<bool, String>> {
        Box::pin(async move { self.inner.ingest_episode(ep).await })
    }

    fn load_revision(&self) -> BackendFuture<'_, Result<u64, String>> {
        Box::pin(async move { self.inner.load_revision().await })
    }

    fn save_revision(&self, revision: u64) -> BackendFuture<'_, Result<(), String>> {
        Box::pin(async move { self.inner.save_revision(revision).await })
    }

    fn save_divergence_trace<'a>(&'a self, json: &'a str) -> BackendFuture<'a, Result<(), String>> {
        Box::pin(async move { self.inner.save_divergence_trace(json).await })
    }

    fn load_divergence_trace(&self) -> BackendFuture<'_, Result<String, String>> {
        Box::pin(async move { self.inner.load_divergence_trace().await })
    }

    fn append_canon_event<'a>(
        &'a self,
        ev: &'a mut CanonEvent,
    ) -> BackendFuture<'a, Result<(), String>> {
        Box::pin(async move { self.inner.append_canon_event(ev).await })
    }

    fn table_version<'a>(&'a self, table_name: &'a str) -> BackendFuture<'a, Result<u64, String>> {
        Box::pin(async move { self.inner.table_version(table_name).await })
    }

    fn rollback_table_version<'a>(
        &'a self,
        table_name: &'a str,
        version: u64,
        context: &'a str,
    ) -> BackendFuture<'a, Result<(), String>> {
        Box::pin(async move {
            self.inner
                .rollback_table_version(table_name, version, context)
                .await
        })
    }

    fn compact_tables(&self) -> BackendFuture<'_, Result<(), String>> {
        Box::pin(async move { self.inner.compact_tables().await.map(|_| ()) })
    }

    fn load_raw_rows_by_ids<'a>(
        &'a self,
        table_name: &'a str,
        ids: &'a HashSet<String>,
    ) -> BackendFuture<'a, Result<(Vec<String>, bool), String>> {
        Box::pin(async move {
            if ids.is_empty() {
                return Ok((Vec::new(), false));
            }
            let db_table = match self.inner.db.open_table(table_name).execute().await {
                Ok(t) => t,
                Err(err) => {
                    log::warn!(
                        "[canon] load_raw_rows_by_ids open_table {table_name} failed (degraded): {err}"
                    );
                    return Ok((Vec::new(), true));
                }
            };
            let id_list = ids
                .iter()
                .map(|id| sql_str(id))
                .collect::<Vec<_>>()
                .join(", ");
            let filter = format!("id IN ({id_list})");
            let batches = match db_table.query().only_if(filter).execute().await {
                Ok(stream) => stream
                    .try_collect::<Vec<_>>()
                    .await
                    .map_err(|e| format!("canon_search collect {table_name}: {e}"))?,
                Err(err) => {
                    log::warn!(
                        "[canon] load_raw_rows_by_ids query {table_name} failed (degraded): {err}"
                    );
                    return Ok((Vec::new(), true));
                }
            };
            let mut out = Vec::new();
            for batch in &batches {
                for json in read_data_column(batch)? {
                    if !json.is_empty() {
                        out.push(json);
                    }
                }
            }
            Ok((out, false))
        })
    }

    fn sync_entity_vectors<'a>(
        &'a self,
        vector_rows: &'a [CanonVectorRow],
        archived_ids: &'a [String],
    ) -> BackendFuture<'a, Result<(), String>> {
        Box::pin(async move {
            if !vector_rows.is_empty() {
                upsert_canon_vectors(&self.inner.project_path, vector_rows).await?;
            }
            if !archived_ids.is_empty() {
                delete_canon_vectors(&self.inner.project_path, archived_ids).await?;
            }
            Ok(())
        })
    }

    fn recall_fts<'a>(
        &'a self,
        query: &'a str,
        entity_type_norm: Option<&'a str>,
        recall_limit: usize,
    ) -> BackendFuture<'a, (Vec<RecallItem>, bool)> {
        Box::pin(async move {
            let search =
                CanonSearch::from_connection(&self.inner.project_path, self.inner.db.clone());
            recall_fts_all_tables_lancedb(&search, query, entity_type_norm, recall_limit).await
        })
    }

    fn recall_vectors<'a>(
        &'a self,
        query_embedding: Option<&'a [f32]>,
        entity_type_norm: Option<&'a str>,
        chapter_max: Option<i32>,
        recall_limit: usize,
    ) -> BackendFuture<'a, (Vec<RecallItem>, bool)> {
        Box::pin(async move {
            let Some(emb) = query_embedding.filter(|v| !v.is_empty()) else {
                return (Vec::new(), false);
            };
            match recall_canon_vectors(
                &self.inner.project_path,
                emb,
                entity_type_norm,
                chapter_max,
                recall_limit,
            )
            .await
            {
                Ok(hits) => (hits, false),
                Err(e) => {
                    log::warn!(
                        "[canon] recall_canon_vectors failed for '{}' (degraded, skipping cache): {e}",
                        self.inner.project_path
                    );
                    (Vec::new(), true)
                }
            }
        })
    }

    fn query_edges_bitemporal<'a>(
        &'a self,
        filter: &'a CanonEdgeFilter,
        bi_filter: &'a BitemporalFilter,
    ) -> BackendFuture<'a, Result<Vec<CanonEdge>, String>> {
        Box::pin(async move { self.inner.query_edges_bitemporal(filter, bi_filter).await })
    }
}

fn is_missing_fts_index_error(err: &str) -> bool {
    let lower = err.to_lowercase();
    lower.contains("fts") || lower.contains("index") || lower.contains("not found")
}

fn is_cjk_only_query(query: &str) -> bool {
    let mut has_cjk = false;
    for ch in query.chars() {
        if ch.is_whitespace() {
            continue;
        }
        if matches!(
            ch,
            '\u{4E00}'..='\u{9FFF}' | '\u{3400}'..='\u{4DBF}' | '\u{F900}'..='\u{FAFF}'
        ) {
            has_cjk = true;
        } else {
            return false;
        }
    }
    has_cjk
}

async fn recall_table_fts_or_like_lancedb(
    search: &CanonSearch,
    table: CanonFtsTable,
    kind: &str,
    query: &str,
    recall_limit: usize,
) -> (Vec<RecallItem>, bool) {
    let (items, degraded) = match search
        .fts_query_with_status(table, query, recall_limit)
        .await
    {
        Ok((v, fts_deg)) if !v.is_empty() => (v, fts_deg),
        Ok((v, false)) if is_cjk_only_query(query) => (v, false),
        Ok((_, fts_deg)) => match search
            .fts_query_like_with_status(table, query, recall_limit)
            .await
        {
            Ok((v, like_deg)) => (v, fts_deg || like_deg),
            Err(err) => {
                log::warn!("[canon] fts_query_like failed on {kind} (degraded): {err}");
                (Vec::new(), true)
            }
        },
        Err(fts_err) => {
            let fts_unexpected = !is_missing_fts_index_error(&fts_err);
            match search
                .fts_query_like_with_status(table, query, recall_limit)
                .await
            {
                Ok((v, like_deg)) => {
                    if fts_unexpected {
                        log::warn!(
                            "[canon] fts_query failed on {kind}, fell back to LIKE (degraded): {fts_err}"
                        );
                    }
                    (v, fts_unexpected || like_deg)
                }
                Err(like_err) => {
                    log::warn!(
                        "[canon] both fts_query ({fts_err}) and fts_query_like ({like_err}) failed on {kind} (degraded)"
                    );
                    (Vec::new(), true)
                }
            }
        }
    };
    let namespaced = items
        .into_iter()
        .map(|mut item| {
            item.id = format!("{kind}::{}", item.id);
            item
        })
        .collect();
    (namespaced, degraded)
}

async fn recall_fts_all_tables_lancedb(
    search: &CanonSearch,
    trimmed: &str,
    entity_type_norm: Option<&str>,
    recall_limit: usize,
) -> (Vec<RecallItem>, bool) {
    if trimmed.is_empty() {
        return (Vec::new(), false);
    }
    let recall =
        |tbl, kind| recall_table_fts_or_like_lancedb(search, tbl, kind, trimmed, recall_limit);
    match entity_type_norm {
        Some("episode") => recall(CanonFtsTable::Episodes, "episode").await,
        Some("edge") => recall(CanonFtsTable::Edges, "edge").await,
        Some("world_fact" | "motivation" | "arc" | "foreshadow" | "hook" | "attribute") => {
            let ((mut entities, d1), (edges, d2)) = tokio::join!(
                recall(CanonFtsTable::Entities, "entity"),
                recall(CanonFtsTable::Edges, "edge"),
            );
            entities.extend(edges);
            (entities, d1 || d2)
        }
        Some(_) => recall(CanonFtsTable::Entities, "entity").await,
        None => {
            let ((mut entities, d1), (episodes, d2), (edges, d3)) = tokio::join!(
                recall(CanonFtsTable::Entities, "entity"),
                recall(CanonFtsTable::Episodes, "episode"),
                recall(CanonFtsTable::Edges, "edge"),
            );
            entities.extend(episodes);
            entities.extend(edges);
            (entities, d1 || d2 || d3)
        }
    }
}

fn cosine_sim_f32(a: &[f32], b: &[f32]) -> Option<f64> {
    if a.is_empty() || a.len() != b.len() {
        return None;
    }
    let mut dot = 0.0_f64;
    let mut na = 0.0_f64;
    let mut nb = 0.0_f64;
    for (x, y) in a.iter().zip(b.iter()) {
        let xf = f64::from(*x);
        let yf = f64::from(*y);
        dot += xf * yf;
        na += xf * xf;
        nb += yf * yf;
    }
    let denom = na.sqrt() * nb.sqrt();
    if denom <= f64::EPSILON || !denom.is_finite() {
        return None;
    }
    Some((dot / denom).clamp(-1.0, 1.0))
}

struct InMemoryCanonInner {
    state: CanonState,
    revision: u64,
    divergence_trace: String,
    events: Vec<CanonEvent>,
    edges_history: Vec<Vec<CanonEdge>>,
    events_history: Vec<Vec<CanonEvent>>,
    vectors: HashMap<String, CanonVectorRow>,
}

impl Default for InMemoryCanonInner {
    fn default() -> Self {
        Self {
            state: CanonState::new(),
            revision: 0,
            divergence_trace: String::new(),
            events: Vec::new(),
            edges_history: vec![Vec::new()],
            events_history: vec![Vec::new()],
            vectors: HashMap::new(),
        }
    }
}

/// 零磁盘 IO 内存 Canon 后端适配器（确定性测试与轻量替代存储）。
pub struct InMemoryCanonBackend {
    inner: RwLock<InMemoryCanonInner>,
}

impl InMemoryCanonBackend {
    pub fn new() -> Self {
        Self {
            inner: RwLock::new(InMemoryCanonInner::default()),
        }
    }
}

impl Default for InMemoryCanonBackend {
    fn default() -> Self {
        Self::new()
    }
}

impl CanonStorageBackend for InMemoryCanonBackend {
    fn backend_name(&self) -> &'static str {
        "in_memory"
    }

    fn schema_version(&self) -> SchemaVersion {
        self.inner
            .read()
            .map(|s| s.state.manifest.version)
            .unwrap_or(crate::canon::types::CURRENT_SCHEMA_VERSION)
    }

    fn upsert_entities<'a>(
        &'a self,
        entities: &'a [CanonEntity],
    ) -> BackendFuture<'a, Result<usize, String>> {
        Box::pin(async move {
            let mut guard = self
                .inner
                .write()
                .map_err(|_| "InMemoryCanonBackend lock poisoned".to_string())?;
            for entity in entities {
                guard.state.upsert_entity(entity.clone());
            }
            Ok(entities.len())
        })
    }

    fn upsert_edge<'a>(&'a self, edge: CanonEdge) -> BackendFuture<'a, Result<(), String>> {
        Box::pin(async move {
            let mut guard = self
                .inner
                .write()
                .map_err(|_| "InMemoryCanonBackend lock poisoned".to_string())?;
            guard.state.upsert_edge(edge);
            let snap = guard.state.edges.clone();
            guard.edges_history.push(snap);
            Ok(())
        })
    }

    fn query_edges<'a>(
        &'a self,
        filter: &'a CanonEdgeFilter,
    ) -> BackendFuture<'a, Result<Vec<CanonEdge>, String>> {
        Box::pin(async move {
            let guard = self
                .inner
                .read()
                .map_err(|_| "InMemoryCanonBackend lock poisoned".to_string())?;
            Ok(guard.state.query_edges(filter))
        })
    }

    fn query_edges_paged<'a>(
        &'a self,
        filter: &'a CanonEdgeFilter,
    ) -> BackendFuture<'a, Result<(Vec<CanonEdge>, usize), String>> {
        Box::pin(async move {
            let guard = self
                .inner
                .read()
                .map_err(|_| "InMemoryCanonBackend lock poisoned".to_string())?;
            let mut full_filter = filter.clone();
            full_filter.offset = None;
            full_filter.limit = None;
            let all = guard.state.query_edges(&full_filter);
            let total = all.len();
            let offset = filter.offset.unwrap_or(0);
            let iter = all.into_iter().skip(offset);
            let page: Vec<CanonEdge> = match filter.limit {
                Some(lim) => iter.take(lim).collect(),
                None => iter.collect(),
            };
            Ok((page, total))
        })
    }

    fn query_episodes_by_chapter<'a>(
        &'a self,
        chapter_number: i32,
        offset: Option<usize>,
        limit: Option<usize>,
    ) -> BackendFuture<'a, Result<(Vec<CanonEpisode>, usize), String>> {
        Box::pin(async move {
            let guard = self
                .inner
                .read()
                .map_err(|_| "InMemoryCanonBackend lock poisoned".to_string())?;
            let mut matched: Vec<CanonEpisode> = guard
                .state
                .episodes
                .iter()
                .filter(|ep| ep.chapter_number == chapter_number && !ep.archived)
                .cloned()
                .collect();
            matched.sort_by(|a, b| a.id.cmp(&b.id));
            let total = matched.len();
            let off = offset.unwrap_or(0);
            let iter = matched.into_iter().skip(off);
            let page = match limit {
                Some(lim) => iter.take(lim).collect(),
                None => iter.collect(),
            };
            Ok((page, total))
        })
    }

    fn supersede_edges<'a>(
        &'a self,
        req: SupersedeRequest,
    ) -> BackendFuture<'a, Result<SupersedeResult, String>> {
        Box::pin(async move {
            let mut guard = self
                .inner
                .write()
                .map_err(|_| "InMemoryCanonBackend lock poisoned".to_string())?;
            let res = guard.state.supersede_edges(req);
            let snap = guard.state.edges.clone();
            guard.edges_history.push(snap);
            Ok(res)
        })
    }

    fn ingest_episode<'a>(&'a self, ep: CanonEpisode) -> BackendFuture<'a, Result<bool, String>> {
        Box::pin(async move {
            let mut guard = self
                .inner
                .write()
                .map_err(|_| "InMemoryCanonBackend lock poisoned".to_string())?;
            Ok(guard.state.ingest_episode(ep))
        })
    }

    fn load_revision(&self) -> BackendFuture<'_, Result<u64, String>> {
        Box::pin(async move {
            let guard = self
                .inner
                .read()
                .map_err(|_| "InMemoryCanonBackend lock poisoned".to_string())?;
            Ok(guard.revision)
        })
    }

    fn save_revision(&self, revision: u64) -> BackendFuture<'_, Result<(), String>> {
        Box::pin(async move {
            let mut guard = self
                .inner
                .write()
                .map_err(|_| "InMemoryCanonBackend lock poisoned".to_string())?;
            guard.revision = revision;
            Ok(())
        })
    }

    fn save_divergence_trace<'a>(&'a self, json: &'a str) -> BackendFuture<'a, Result<(), String>> {
        Box::pin(async move {
            let mut guard = self
                .inner
                .write()
                .map_err(|_| "InMemoryCanonBackend lock poisoned".to_string())?;
            guard.divergence_trace = json.to_string();
            Ok(())
        })
    }

    fn load_divergence_trace(&self) -> BackendFuture<'_, Result<String, String>> {
        Box::pin(async move {
            let guard = self
                .inner
                .read()
                .map_err(|_| "InMemoryCanonBackend lock poisoned".to_string())?;
            Ok(guard.divergence_trace.clone())
        })
    }

    fn append_canon_event<'a>(
        &'a self,
        ev: &'a mut CanonEvent,
    ) -> BackendFuture<'a, Result<(), String>> {
        Box::pin(async move {
            let mut guard = self
                .inner
                .write()
                .map_err(|_| "InMemoryCanonBackend lock poisoned".to_string())?;
            if ev.event_id.is_empty() {
                ev.event_id = format!(
                    "mem-ev-{}-{}",
                    ev.revision.unwrap_or(0),
                    guard.events.len() + 1
                );
            }
            if !guard.events.iter().any(|x| x.event_id == ev.event_id) {
                guard.events.push(ev.clone());
                let snap = guard.events.clone();
                guard.events_history.push(snap);
            }
            Ok(())
        })
    }

    fn table_version<'a>(&'a self, table_name: &'a str) -> BackendFuture<'a, Result<u64, String>> {
        Box::pin(async move {
            let guard = self
                .inner
                .read()
                .map_err(|_| "InMemoryCanonBackend lock poisoned".to_string())?;
            let ver = match table_name {
                CANON_TABLE_EDGES => guard.edges_history.len().saturating_sub(1) as u64,
                CANON_TABLE_EVENTS => guard.events_history.len().saturating_sub(1) as u64,
                _ => 0,
            };
            Ok(ver)
        })
    }

    fn rollback_table_version<'a>(
        &'a self,
        table_name: &'a str,
        version: u64,
        _context: &'a str,
    ) -> BackendFuture<'a, Result<(), String>> {
        Box::pin(async move {
            let mut guard = self
                .inner
                .write()
                .map_err(|_| "mock backend lock poisoned during rollback".to_string())?;
            let idx = version as usize;
            match table_name {
                CANON_TABLE_EDGES => {
                    if let Some(snap) = guard.edges_history.get(idx).cloned() {
                        guard.state.edges = snap;
                        guard.edges_history.truncate(idx + 1);
                    }
                }
                CANON_TABLE_EVENTS => {
                    if let Some(snap) = guard.events_history.get(idx).cloned() {
                        guard.events = snap;
                        guard.events_history.truncate(idx + 1);
                    }
                }
                _ => {}
            }
            Ok(())
        })
    }

    fn compact_tables(&self) -> BackendFuture<'_, Result<(), String>> {
        Box::pin(async move { Ok(()) })
    }

    fn load_raw_rows_by_ids<'a>(
        &'a self,
        table_name: &'a str,
        ids: &'a HashSet<String>,
    ) -> BackendFuture<'a, Result<(Vec<String>, bool), String>> {
        Box::pin(async move {
            if ids.is_empty() {
                return Ok((Vec::new(), false));
            }
            let guard = self
                .inner
                .read()
                .map_err(|_| "InMemoryCanonBackend lock poisoned".to_string())?;
            let mut out = Vec::new();
            match table_name {
                CANON_TABLE_ENTITIES => {
                    for ent in &guard.state.entities {
                        if ids.contains(&ent.id) {
                            if let Ok(json) = serde_json::to_string(ent) {
                                out.push(json);
                            }
                        }
                    }
                }
                CANON_TABLE_EPISODES => {
                    for ep in &guard.state.episodes {
                        if ids.contains(&ep.id) {
                            if let Ok(json) = serde_json::to_string(ep) {
                                out.push(json);
                            }
                        }
                    }
                }
                CANON_TABLE_EDGES => {
                    for edge in &guard.state.edges {
                        if ids.contains(&edge.id) {
                            if let Ok(json) = serde_json::to_string(edge) {
                                out.push(json);
                            }
                        }
                    }
                }
                _ => {}
            }
            Ok((out, false))
        })
    }

    fn sync_entity_vectors<'a>(
        &'a self,
        vector_rows: &'a [CanonVectorRow],
        archived_ids: &'a [String],
    ) -> BackendFuture<'a, Result<(), String>> {
        Box::pin(async move {
            let mut guard = self
                .inner
                .write()
                .map_err(|_| "InMemoryCanonBackend lock poisoned".to_string())?;
            for row in vector_rows {
                guard.vectors.insert(row.entity_id.clone(), row.clone());
            }
            for id in archived_ids {
                guard.vectors.remove(id);
            }
            Ok(())
        })
    }

    fn recall_fts<'a>(
        &'a self,
        query: &'a str,
        entity_type_norm: Option<&'a str>,
        recall_limit: usize,
    ) -> BackendFuture<'a, (Vec<RecallItem>, bool)> {
        Box::pin(async move {
            let q = query.trim().to_lowercase();
            if q.is_empty() || recall_limit == 0 {
                return (Vec::new(), false);
            }
            let Ok(guard) = self.inner.read() else {
                return (Vec::new(), true);
            };
            let include_entities = !matches!(entity_type_norm, Some("episode") | Some("edge"));
            let include_episodes = matches!(entity_type_norm, None | Some("episode"));
            let include_edges = matches!(
                entity_type_norm,
                None | Some("edge")
                    | Some(
                        "world_fact" | "motivation" | "arc" | "foreshadow" | "hook" | "attribute"
                    )
            );
            let mut items = Vec::new();
            if include_entities {
                let mut rank = 0usize;
                for ent in &guard.state.entities {
                    if ent.archived {
                        continue;
                    }
                    let hay = format!(
                        "{} {} {}",
                        ent.canonical_name,
                        ent.wish.join(" "),
                        ent.significant_details.join(" ")
                    )
                    .to_lowercase();
                    if hay.contains(&q) {
                        items.push(RecallItem::new(
                            format!("entity::{}", ent.id),
                            RecallSource::Fts,
                            rank,
                            1.0,
                            Some(ent.first_seen_chapter),
                        ));
                        rank += 1;
                        if rank >= recall_limit {
                            break;
                        }
                    }
                }
            }
            if include_episodes {
                let mut rank = 0usize;
                for ep in &guard.state.episodes {
                    if ep.archived {
                        continue;
                    }
                    let hay = format!("{} {}", ep.entity_id, ep.summary).to_lowercase();
                    if hay.contains(&q) {
                        items.push(RecallItem::new(
                            format!("episode::{}", ep.id),
                            RecallSource::Fts,
                            rank,
                            1.0,
                            Some(ep.chapter_number),
                        ));
                        rank += 1;
                        if rank >= recall_limit {
                            break;
                        }
                    }
                }
            }
            if include_edges {
                let mut rank = 0usize;
                for edge in &guard.state.edges {
                    if edge.archived {
                        continue;
                    }
                    let hay = format!("{} {} {}", edge.source_id, edge.predicate, edge.target_id)
                        .to_lowercase();
                    if hay.contains(&q) {
                        items.push(RecallItem::new(
                            format!("edge::{}", edge.id),
                            RecallSource::Fts,
                            rank,
                            1.0,
                            edge.source_chapter.or(edge.valid_at),
                        ));
                        rank += 1;
                        if rank >= recall_limit {
                            break;
                        }
                    }
                }
            }
            (items, false)
        })
    }

    fn recall_vectors<'a>(
        &'a self,
        query_embedding: Option<&'a [f32]>,
        entity_type_norm: Option<&'a str>,
        chapter_max: Option<i32>,
        recall_limit: usize,
    ) -> BackendFuture<'a, (Vec<RecallItem>, bool)> {
        Box::pin(async move {
            let Some(emb) = query_embedding.filter(|v| !v.is_empty()) else {
                return (Vec::new(), false);
            };
            let Ok(guard) = self.inner.read() else {
                return (Vec::new(), true);
            };
            let mut scored: Vec<(f64, &CanonVectorRow)> = Vec::new();
            let mut dim_mismatch = false;
            for row in guard.vectors.values() {
                if row.archived {
                    continue;
                }
                if let Some(et) = entity_type_norm {
                    if et != "entity" && !row.entity_type.eq_ignore_ascii_case(et) {
                        continue;
                    }
                }
                if let Some(cmax) = chapter_max {
                    if row.first_seen_chapter > cmax {
                        continue;
                    }
                }
                if row.vector.len() != emb.len() {
                    dim_mismatch = true;
                    continue;
                }
                if let Some(sim) = cosine_sim_f32(emb, &row.vector) {
                    scored.push((sim, row));
                }
            }
            if dim_mismatch && scored.is_empty() {
                return (Vec::new(), true);
            }
            scored.sort_by(|a, b| {
                b.0.total_cmp(&a.0)
                    .then_with(|| a.1.entity_id.cmp(&b.1.entity_id))
            });
            scored.truncate(recall_limit);
            let items = scored
                .into_iter()
                .enumerate()
                .map(|(rank, (sim, row))| {
                    RecallItem::new(
                        format!("entity::{}", row.entity_id),
                        RecallSource::Vector,
                        rank,
                        sim,
                        Some(row.first_seen_chapter),
                    )
                })
                .collect();
            (items, dim_mismatch)
        })
    }

    fn query_edges_bitemporal<'a>(
        &'a self,
        filter: &'a CanonEdgeFilter,
        bi_filter: &'a BitemporalFilter,
    ) -> BackendFuture<'a, Result<Vec<CanonEdge>, String>> {
        Box::pin(async move {
            let guard = self
                .inner
                .read()
                .map_err(|_| "InMemoryCanonBackend lock poisoned".to_string())?;
            let raw = guard.state.query_edges(&filter.for_bitemporal_raw());
            Ok(filter_edges_bitemporal(&raw, bi_filter))
        })
    }
}

/// 默认工厂：打开项目对应的持久化 [`CanonStorageBackend`] 实例。
pub async fn open_canon_backend(
    project_path: &str,
) -> Result<Arc<dyn CanonStorageBackend>, String> {
    let backend = LanceDbCanonBackend::open(project_path).await?;
    Ok(Arc::new(backend))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::canon::commands::CanonCommandState;
    use crate::canon::commands_core::{
        canon_ingest_episode_with_backend, canon_query_with_backend,
        canon_supersede_edges_with_backend,
    };
    use crate::canon::types::{EdgeKind, CURRENT_SCHEMA_VERSION};

    fn sample_entity() -> CanonEntity {
        CanonEntity::new("ent-hero", "character", "林清", 1)
    }

    fn sample_edge(id: &str, predicate: &str) -> CanonEdge {
        CanonEdge::new(
            id,
            "ent-hero",
            "realm-foundation",
            predicate,
            EdgeKind::Attribute,
        )
    }

    fn sample_episode() -> CanonEpisode {
        CanonEpisode::new("ep-ch1", 1, "ent-hero", "sha256:abc123")
    }

    /// 同一多态契约测试集：对任意 `dyn CanonStorageBackend` 验证实体/边/分页/元数据/事件幂等语义完全等价。
    async fn exercise_polymorphic_contract(backend: &dyn CanonStorageBackend) {
        assert_eq!(backend.schema_version(), CURRENT_SCHEMA_VERSION);
        let written = backend
            .upsert_entities(&[sample_entity()])
            .await
            .expect("upsert_entities");
        assert_eq!(written, 1);

        backend
            .upsert_edge(sample_edge("edge-1", "at_realm"))
            .await
            .expect("upsert_edge");

        let found = backend
            .query_edges(&CanonEdgeFilter {
                entity_ids: Some(vec!["ent-hero".into()]),
                ..Default::default()
            })
            .await
            .expect("query_edges");
        assert_eq!(found.len(), 1);
        assert_eq!(found[0].id, "edge-1");

        let (paged, total) = backend
            .query_edges_paged(&CanonEdgeFilter {
                entity_ids: Some(vec!["ent-hero".into()]),
                offset: Some(0),
                limit: Some(10),
                ..Default::default()
            })
            .await
            .expect("query_edges_paged");
        assert_eq!(total, 1);
        assert_eq!(paged.len(), 1);

        let first_ingest = backend
            .ingest_episode(sample_episode())
            .await
            .expect("first ingest");
        assert!(first_ingest);
        let dup_ingest = backend
            .ingest_episode(sample_episode())
            .await
            .expect("dup ingest");
        assert!(!dup_ingest);

        let (eps, ep_total) = backend
            .query_episodes_by_chapter(1, Some(0), Some(10))
            .await
            .expect("query_episodes_by_chapter");
        assert_eq!(ep_total, 1);
        assert_eq!(eps.len(), 1);

        backend.save_revision(7).await.expect("save_revision");
        assert_eq!(backend.load_revision().await.expect("load_revision"), 7);

        backend
            .save_divergence_trace("{\"ok\":true}")
            .await
            .expect("save_divergence_trace");
        assert_eq!(
            backend
                .load_divergence_trace()
                .await
                .expect("load_divergence_trace"),
            "{\"ok\":true}"
        );
    }

    #[tokio::test]
    async fn in_memory_and_lancedb_backends_satisfy_identical_polymorphic_contract() {
        let mem: Arc<dyn CanonStorageBackend> = Arc::new(InMemoryCanonBackend::new());
        assert_eq!(mem.backend_name(), "in_memory");
        exercise_polymorphic_contract(mem.as_ref()).await;

        let dir = std::env::temp_dir().join(format!(
            "niko_buddy_canon_backend_test_{}_{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&dir).expect("create_dir_all");
        let lance: Arc<dyn CanonStorageBackend> = open_canon_backend(dir.to_str().unwrap())
            .await
            .expect("open_canon_backend");
        assert_eq!(lance.backend_name(), "lancedb");
        exercise_polymorphic_contract(lance.as_ref()).await;
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn command_handlers_execute_polymorphically_against_in_memory_backend() {
        let state = CanonCommandState::default();
        let backend: Arc<dyn CanonStorageBackend> = Arc::new(InMemoryCanonBackend::new());
        let project_id = "mem://project-poly".to_string();

        let ingest_res = canon_ingest_episode_with_backend(
            &state,
            project_id.clone(),
            sample_episode(),
            backend.clone(),
        )
        .await
        .expect("ingest over in-memory backend");
        assert!(ingest_res.inserted);
        assert_eq!(ingest_res.max_revision, 1);

        let mut e1 = sample_edge("e-poly-1", "holds_relic");
        e1.valid_at = Some(1);
        let sup_res = canon_supersede_edges_with_backend(
            &state,
            project_id.clone(),
            SupersedeRequest {
                old_edge_ids: vec![],
                cap_chapter: 1,
                new_edges: vec![e1],
                caused_by: Some("polymorphic-test".into()),
            },
            backend.clone(),
        )
        .await
        .expect("supersede over in-memory backend");
        assert_eq!(sup_res.result.inserted, 1);
        assert_eq!(sup_res.max_revision, 2);

        let query_res = canon_query_with_backend(
            &state,
            project_id,
            CanonEdgeFilter {
                entity_ids: Some(vec!["ent-hero".into()]),
                ..Default::default()
            },
            backend,
        )
        .await
        .expect("query over in-memory backend");
        assert_eq!(query_res.total, 1);
        assert_eq!(query_res.edges[0].id, "e-poly-1");
        assert_eq!(query_res.max_revision, 2);
    }

    #[tokio::test]
    async fn injected_in_memory_factory_runs_upsert_and_hybrid_search_without_lancedb() {
        use crate::canon::commands_core::{canon_search_with_pov_impl, canon_upsert_entities_impl};

        let shared_mem: Arc<dyn CanonStorageBackend> = Arc::new(InMemoryCanonBackend::new());
        let factory_backend = Arc::clone(&shared_mem);
        let state = CanonCommandState::with_backend_factory(Arc::new(move |_project_id| {
            let b = Arc::clone(&factory_backend);
            Box::pin(async move { Ok(b) })
        }));

        let mut hero = CanonEntity::new("ent-mem-1", "character", "沈青霜", 2);
        hero.wish = vec!["寻回玄铁剑".into()];
        hero.embedding = Some(vec![1.0, 0.0, 0.0, 0.0]);
        let upsert = canon_upsert_entities_impl(&state, "mem://factory-proj".into(), vec![hero])
            .await
            .expect("upsert via injected factory");
        assert_eq!(upsert.upserted, 1);
        assert_eq!(upsert.max_revision, 1);

        let search = canon_search_with_pov_impl(
            &state,
            "mem://factory-proj".into(),
            "完全无关语义查询".into(),
            None,
            None,
            None,
            Some(5),
            Some(500),
            Some(vec![1.0, 0.0, 0.0, 0.0]),
            None,
        )
        .await
        .expect("hybrid search via injected factory");
        assert!(!search.degraded);
        assert_eq!(search.hits.len(), 1);
        assert_eq!(search.hits[0].id, "ent-mem-1");

        // D3.4: divergence trace 与 invalidate_project 均经由注入后端，不触碰 LanceDB
        use crate::canon::commands_core::{
            canon_load_divergence_trace_impl, canon_save_divergence_trace_impl,
        };
        let invalidations = Arc::new(std::sync::Mutex::new(Vec::<String>::new()));
        let inv_clone = Arc::clone(&invalidations);
        let factory_backend2 = Arc::clone(&shared_mem);
        let state_with_inv = CanonCommandState::with_backend_factory_and_invalidator(
            Arc::new(move |_project_id| {
                let b = Arc::clone(&factory_backend2);
                Box::pin(async move { Ok(b) })
            }),
            Arc::new(move |pid| {
                inv_clone.lock().unwrap().push(pid.to_string());
            }),
        );
        let trace_payload = r#"[{"digest":"mem-d34","reasons":["injected"]}]"#.to_string();
        canon_save_divergence_trace_impl(
            &state_with_inv,
            "mem://factory-proj".into(),
            trace_payload.clone(),
        )
        .await
        .expect("save divergence trace via injected factory");
        let loaded_trace =
            canon_load_divergence_trace_impl(&state_with_inv, "mem://factory-proj".into())
                .await
                .expect("load divergence trace via injected factory");
        assert_eq!(loaded_trace, trace_payload);
        state_with_inv.invalidate_project("mem://factory-proj");
        assert_eq!(
            invalidations.lock().unwrap().as_slice(),
            &["mem://factory-proj".to_string()]
        );
    }
}
