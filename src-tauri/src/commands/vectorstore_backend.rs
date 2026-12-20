// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

//! VectorStore 存储后端抽象层（D3.4 可替换性端口）。
//!
//! 定义引擎无关的 [`VectorStoreBackend`] trait，隔离 Tauri 命令入口与底层向量引擎：
//!   - [`LanceDbVectorStoreBackend`]：生产默认 LanceDB 持久化实现；
//!   - [`InMemoryVectorStoreBackend`]：零磁盘 IO 内存余弦向量检索实现，供确定性测试与轻量替代后端。

use std::collections::{HashMap, HashSet};
use std::future::Future;
use std::pin::Pin;
use std::sync::{Arc, LazyLock, RwLock};

use super::vectorstore_lancedb::{
    compact_chunks, do_vector_count_chunks, do_vector_delete_page, do_vector_drop_legacy,
    do_vector_legacy_row_count, do_vector_search_chunks, do_vector_trigger_idle_compaction,
    do_vector_upsert_chunks, reconcile_page_ids, run_page_reconcile, run_startup_reconcile,
    ChunkCompactionReport, ChunkSearchResult, ChunkUpsertInput, ExpectedChunkInput,
    PageReconcileReport, ReconcileReport,
};

/// 异步 trait 返回类型别名（免外部 `async-trait` 宏依赖，支持 `dyn VectorStoreBackend`）。
pub type VectorBackendFuture<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;

/// 引擎无关的 Wiki 分块向量存储端口（D3.4 存储可替换抽象）。
pub trait VectorStoreBackend: Send + Sync {
    /// 返回后端标识符（如 `"lancedb"` / `"in_memory"`）。
    fn backend_name(&self) -> &'static str;

    /// 原子替换单页全部向量块（空 `chunks` 为安全 no-op）。
    fn upsert_chunks(
        &self,
        project_path: String,
        page_id: String,
        chunks: Vec<ChunkUpsertInput>,
    ) -> VectorBackendFuture<'_, Result<(), String>>;

    /// 余弦相似度 Top-K 检索（返回分数 `1 / (1 + cosine_distance)`）。
    fn search_chunks(
        &self,
        project_path: String,
        query_embedding: Vec<f32>,
        top_k: usize,
    ) -> VectorBackendFuture<'_, Result<Vec<ChunkSearchResult>, String>>;

    /// 删除指定页面的全部向量块。
    fn delete_page(
        &self,
        project_path: String,
        page_id: String,
    ) -> VectorBackendFuture<'_, Result<(), String>>;

    /// 统计项目向量块总数。
    fn count_chunks(&self, project_path: String) -> VectorBackendFuture<'_, Result<usize, String>>;

    /// 强制压实与清理旧版本。
    fn compact_chunks(
        &self,
        project_path: String,
    ) -> VectorBackendFuture<'_, Result<ChunkCompactionReport, String>>;

    /// 查询遗留 v1 表行数（用于 UI 迁移提示）。
    fn legacy_row_count(
        &self,
        project_path: String,
    ) -> VectorBackendFuture<'_, Result<usize, String>>;

    /// 清理遗留 v1 表。
    fn drop_legacy(&self, project_path: String) -> VectorBackendFuture<'_, Result<(), String>>;

    /// 触发自适应空闲压实。
    fn trigger_idle_compaction(
        &self,
        project_path: String,
    ) -> VectorBackendFuture<'_, Result<Option<ChunkCompactionReport>, String>>;

    /// 页面级向量索引对账（支持只读盘点或清理陈旧页）。
    fn reconcile_pages(
        &self,
        project_path: String,
        expected_page_ids: Vec<String>,
        prune_stale: Option<bool>,
    ) -> VectorBackendFuture<'_, Result<PageReconcileReport, String>>;

    /// 启动期分块级全量向量对账（缺失/变更页重建，陈旧页清理）。
    fn run_startup_reconcile(
        &self,
        project_path: String,
        expected: Vec<ExpectedChunkInput>,
    ) -> VectorBackendFuture<'_, Result<ReconcileReport, String>>;

    /// 失效指定项目的底层连接/表句柄缓存（如备份恢复替换磁盘数据前调用）。
    fn invalidate_project(&self, project_path: String) -> VectorBackendFuture<'_, ()>;
}

/// 生产 LanceDB 向量存储后端适配器。
#[derive(Debug, Default)]
pub struct LanceDbVectorStoreBackend;

impl VectorStoreBackend for LanceDbVectorStoreBackend {
    fn backend_name(&self) -> &'static str {
        "lancedb"
    }

    fn upsert_chunks(
        &self,
        project_path: String,
        page_id: String,
        chunks: Vec<ChunkUpsertInput>,
    ) -> VectorBackendFuture<'_, Result<(), String>> {
        Box::pin(async move { do_vector_upsert_chunks(project_path, page_id, chunks).await })
    }

    fn search_chunks(
        &self,
        project_path: String,
        query_embedding: Vec<f32>,
        top_k: usize,
    ) -> VectorBackendFuture<'_, Result<Vec<ChunkSearchResult>, String>> {
        Box::pin(async move { do_vector_search_chunks(project_path, query_embedding, top_k).await })
    }

    fn delete_page(
        &self,
        project_path: String,
        page_id: String,
    ) -> VectorBackendFuture<'_, Result<(), String>> {
        Box::pin(async move { do_vector_delete_page(project_path, page_id).await })
    }

    fn count_chunks(&self, project_path: String) -> VectorBackendFuture<'_, Result<usize, String>> {
        Box::pin(async move { do_vector_count_chunks(project_path).await })
    }

    fn compact_chunks(
        &self,
        project_path: String,
    ) -> VectorBackendFuture<'_, Result<ChunkCompactionReport, String>> {
        Box::pin(async move { compact_chunks(&project_path).await })
    }

    fn legacy_row_count(
        &self,
        project_path: String,
    ) -> VectorBackendFuture<'_, Result<usize, String>> {
        Box::pin(async move { do_vector_legacy_row_count(project_path).await })
    }

    fn drop_legacy(&self, project_path: String) -> VectorBackendFuture<'_, Result<(), String>> {
        Box::pin(async move { do_vector_drop_legacy(project_path).await })
    }

    fn trigger_idle_compaction(
        &self,
        project_path: String,
    ) -> VectorBackendFuture<'_, Result<Option<ChunkCompactionReport>, String>> {
        Box::pin(async move { do_vector_trigger_idle_compaction(project_path).await })
    }

    fn reconcile_pages(
        &self,
        project_path: String,
        expected_page_ids: Vec<String>,
        prune_stale: Option<bool>,
    ) -> VectorBackendFuture<'_, Result<PageReconcileReport, String>> {
        Box::pin(async move {
            run_page_reconcile(project_path, expected_page_ids, prune_stale).await
        })
    }

    fn run_startup_reconcile(
        &self,
        project_path: String,
        expected: Vec<ExpectedChunkInput>,
    ) -> VectorBackendFuture<'_, Result<ReconcileReport, String>> {
        Box::pin(async move { run_startup_reconcile(project_path, expected).await })
    }

    fn invalidate_project(&self, project_path: String) -> VectorBackendFuture<'_, ()> {
        Box::pin(async move {
            super::vectorstore_ann::invalidate_db_conn(&project_path).await;
        })
    }
}

#[derive(Debug, Clone)]
struct StoredChunk {
    chunk_id: String,
    page_id: String,
    chunk_index: u32,
    chunk_text: String,
    heading_path: String,
    embedding: Vec<f32>,
}

/// 零磁盘 IO 内存余弦向量存储适配器（确定性测试与轻量替代后端）。
#[derive(Debug, Default)]
pub struct InMemoryVectorStoreBackend {
    projects: RwLock<HashMap<String, Vec<StoredChunk>>>,
}

impl InMemoryVectorStoreBackend {
    pub fn new() -> Self {
        Self::default()
    }
}

fn cosine_distance(a: &[f32], b: &[f32]) -> Option<f32> {
    if a.is_empty() || a.len() != b.len() {
        return None;
    }
    let mut dot = 0.0_f64;
    let mut norm_a = 0.0_f64;
    let mut norm_b = 0.0_f64;
    for (x, y) in a.iter().zip(b.iter()) {
        let xf = f64::from(*x);
        let yf = f64::from(*y);
        dot += xf * yf;
        norm_a += xf * xf;
        norm_b += yf * yf;
    }
    let denom = norm_a.sqrt() * norm_b.sqrt();
    if denom <= f64::EPSILON || !denom.is_finite() {
        return None;
    }
    let dist = (1.0 - (dot / denom).clamp(-1.0, 1.0)) as f32;
    dist.is_finite().then_some(dist.max(0.0))
}

impl VectorStoreBackend for InMemoryVectorStoreBackend {
    fn backend_name(&self) -> &'static str {
        "in_memory"
    }

    fn upsert_chunks(
        &self,
        project_path: String,
        page_id: String,
        chunks: Vec<ChunkUpsertInput>,
    ) -> VectorBackendFuture<'_, Result<(), String>> {
        Box::pin(async move {
            if page_id.is_empty() || page_id.len() > 256 {
                return Err("Invalid page_id: empty or too long".to_string());
            }
            if chunks.is_empty() {
                return Ok(());
            }
            let dim = chunks[0].embedding.len();
            if dim == 0 {
                return Err("Chunk #0 has empty embedding".to_string());
            }
            let mut guard = self
                .projects
                .write()
                .map_err(|_| "InMemoryVectorStoreBackend lock poisoned".to_string())?;
            let rows = guard.entry(project_path).or_default();
            rows.retain(|r| r.page_id != page_id);
            for chunk in chunks {
                if chunk.embedding.len() != dim {
                    return Err("Inconsistent embedding dimension".to_string());
                }
                rows.push(StoredChunk {
                    chunk_id: format!("{}#{}", page_id, chunk.chunk_index),
                    page_id: page_id.clone(),
                    chunk_index: chunk.chunk_index,
                    chunk_text: chunk.chunk_text,
                    heading_path: chunk.heading_path,
                    embedding: chunk.embedding,
                });
            }
            Ok(())
        })
    }

    fn search_chunks(
        &self,
        project_path: String,
        query_embedding: Vec<f32>,
        top_k: usize,
    ) -> VectorBackendFuture<'_, Result<Vec<ChunkSearchResult>, String>> {
        Box::pin(async move {
            if top_k == 0 {
                return Ok(Vec::new());
            }
            let guard = self
                .projects
                .read()
                .map_err(|_| "InMemoryVectorStoreBackend lock poisoned".to_string())?;
            let Some(rows) = guard.get(&project_path) else {
                return Ok(Vec::new());
            };
            let mut scored: Vec<(f32, &StoredChunk)> = rows
                .iter()
                .filter_map(|row| {
                    let dist = cosine_distance(&query_embedding, &row.embedding)?;
                    let score = 1.0 / (1.0 + dist.max(0.0));
                    score.is_finite().then_some((score, row))
                })
                .collect();
            scored.sort_by(|a, b| {
                b.0.total_cmp(&a.0)
                    .then_with(|| a.1.chunk_id.cmp(&b.1.chunk_id))
            });
            scored.truncate(top_k);
            Ok(scored
                .into_iter()
                .map(|(score, row)| ChunkSearchResult {
                    chunk_id: row.chunk_id.clone(),
                    page_id: row.page_id.clone(),
                    chunk_index: row.chunk_index,
                    chunk_text: row.chunk_text.clone(),
                    heading_path: row.heading_path.clone(),
                    score,
                    embedding: Some(row.embedding.clone()),
                })
                .collect())
        })
    }

    fn delete_page(
        &self,
        project_path: String,
        page_id: String,
    ) -> VectorBackendFuture<'_, Result<(), String>> {
        Box::pin(async move {
            let mut guard = self
                .projects
                .write()
                .map_err(|_| "InMemoryVectorStoreBackend lock poisoned".to_string())?;
            if let Some(rows) = guard.get_mut(&project_path) {
                rows.retain(|r| r.page_id != page_id);
            }
            Ok(())
        })
    }

    fn count_chunks(&self, project_path: String) -> VectorBackendFuture<'_, Result<usize, String>> {
        Box::pin(async move {
            let guard = self
                .projects
                .read()
                .map_err(|_| "InMemoryVectorStoreBackend lock poisoned".to_string())?;
            Ok(guard.get(&project_path).map_or(0, Vec::len))
        })
    }

    fn compact_chunks(
        &self,
        _project_path: String,
    ) -> VectorBackendFuture<'_, Result<ChunkCompactionReport, String>> {
        Box::pin(async move { Ok(ChunkCompactionReport::default()) })
    }

    fn legacy_row_count(
        &self,
        _project_path: String,
    ) -> VectorBackendFuture<'_, Result<usize, String>> {
        Box::pin(async move { Ok(0) })
    }

    fn drop_legacy(&self, _project_path: String) -> VectorBackendFuture<'_, Result<(), String>> {
        Box::pin(async move { Ok(()) })
    }

    fn trigger_idle_compaction(
        &self,
        _project_path: String,
    ) -> VectorBackendFuture<'_, Result<Option<ChunkCompactionReport>, String>> {
        Box::pin(async move { Ok(None) })
    }

    fn reconcile_pages(
        &self,
        project_path: String,
        expected_page_ids: Vec<String>,
        prune_stale: Option<bool>,
    ) -> VectorBackendFuture<'_, Result<PageReconcileReport, String>> {
        Box::pin(async move {
            let should_prune = prune_stale.unwrap_or(true);
            let mut guard = self
                .projects
                .write()
                .map_err(|_| "InMemoryVectorStoreBackend lock poisoned".to_string())?;
            let actual_pages: HashSet<String> = guard
                .get(&project_path)
                .map(|rows| rows.iter().map(|r| r.page_id.clone()).collect())
                .unwrap_or_default();
            let plan = reconcile_page_ids(&expected_page_ids, &actual_pages);
            let mut report = PageReconcileReport {
                unchanged_pages: plan.unchanged_pages,
                missing_pages: plan.missing_pages.clone(),
                ..Default::default()
            };
            if should_prune && !plan.to_delete_pages.is_empty() {
                let delete_set: HashSet<&str> =
                    plan.to_delete_pages.iter().map(String::as_str).collect();
                if let Some(rows) = guard.get_mut(&project_path) {
                    rows.retain(|r| !delete_set.contains(r.page_id.as_str()));
                }
                report.deleted_pages = plan.to_delete_pages;
                report.drifted = report.missing_pages.len();
            } else {
                report.drifted = plan.missing_pages.len() + plan.to_delete_pages.len();
            }
            Ok(report)
        })
    }

    fn run_startup_reconcile(
        &self,
        project_path: String,
        expected: Vec<ExpectedChunkInput>,
    ) -> VectorBackendFuture<'_, Result<ReconcileReport, String>> {
        Box::pin(async move {
            if expected.is_empty() {
                return Ok(ReconcileReport {
                    skipped: true,
                    ..Default::default()
                });
            }
            let mut expected_by_page: HashMap<String, Vec<ExpectedChunkInput>> = HashMap::new();
            for item in expected {
                expected_by_page
                    .entry(item.page_id.clone())
                    .or_default()
                    .push(item);
            }
            let mut guard = self
                .projects
                .write()
                .map_err(|_| "InMemoryVectorStoreBackend lock poisoned".to_string())?;
            let rows = guard.entry(project_path).or_default();
            let existing_pages: HashSet<String> = rows.iter().map(|r| r.page_id.clone()).collect();
            let mut report = ReconcileReport::default();

            let mut deleted_pages: Vec<String> = existing_pages
                .iter()
                .filter(|p| !expected_by_page.contains_key(*p))
                .cloned()
                .collect();
            deleted_pages.sort();
            if !deleted_pages.is_empty() {
                let del_set: HashSet<&str> = deleted_pages.iter().map(String::as_str).collect();
                rows.retain(|r| !del_set.contains(r.page_id.as_str()));
                report.deleted_pages = deleted_pages;
            }

            let mut page_ids: Vec<String> = expected_by_page.keys().cloned().collect();
            page_ids.sort();
            for page_id in page_ids {
                let mut chunks = expected_by_page.remove(&page_id).unwrap_or_default();
                chunks.sort_by_key(|c| c.chunk_index);
                let current: Vec<&StoredChunk> =
                    rows.iter().filter(|r| r.page_id == page_id).collect();
                let matches = current.len() == chunks.len()
                    && current.iter().zip(chunks.iter()).all(|(cur, exp)| {
                        cur.chunk_index == exp.chunk_index && cur.chunk_text == exp.chunk_text
                    });
                if matches {
                    report.unchanged_pages.push(page_id);
                } else {
                    rows.retain(|r| r.page_id != page_id);
                    for c in chunks {
                        rows.push(StoredChunk {
                            chunk_id: format!("{}#{}", c.page_id, c.chunk_index),
                            page_id: c.page_id,
                            chunk_index: c.chunk_index,
                            chunk_text: c.chunk_text,
                            heading_path: c.heading_path,
                            embedding: c.embedding,
                        });
                    }
                    report.upserted_pages.push(page_id);
                }
            }
            Ok(report)
        })
    }

    fn invalidate_project(&self, _project_path: String) -> VectorBackendFuture<'_, ()> {
        Box::pin(async move {})
    }
}

static ACTIVE_VECTOR_BACKEND: LazyLock<RwLock<Arc<dyn VectorStoreBackend>>> =
    LazyLock::new(|| RwLock::new(Arc::new(LanceDbVectorStoreBackend)));

/// 返回当前生效的向量存储后端实例（支持运行时注入替换，默认生产 LanceDB）。
pub fn default_vector_store_backend() -> Arc<dyn VectorStoreBackend> {
    ACTIVE_VECTOR_BACKEND
        .read()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .clone()
}

/// 替换当前全局向量存储后端并返回先前的后端句柄（支持运行时替代后端注入与确定性测试）。
pub fn swap_vector_store_backend(
    next: Arc<dyn VectorStoreBackend>,
) -> Arc<dyn VectorStoreBackend> {
    let mut guard = ACTIVE_VECTOR_BACKEND
        .write()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    std::mem::replace(&mut *guard, next)
}

#[cfg(test)]
mod tests {
    use super::*;

    static TEST_VECTOR_BACKEND_LOCK: LazyLock<tokio::sync::Mutex<()>> =
        LazyLock::new(|| tokio::sync::Mutex::new(()));

    async fn exercise_vector_backend_contract(
        backend: &dyn VectorStoreBackend,
        project_path: &str,
    ) {
        let pp = project_path.to_string();
        assert_eq!(backend.count_chunks(pp.clone()).await.unwrap(), 0);

        backend
            .upsert_chunks(
                pp.clone(),
                "page-a".to_string(),
                vec![
                    ChunkUpsertInput {
                        chunk_index: 0,
                        chunk_text: "sword technique".to_string(),
                        heading_path: "## Combat".to_string(),
                        embedding: vec![1.0, 0.0, 0.0, 0.0],
                    },
                    ChunkUpsertInput {
                        chunk_index: 1,
                        chunk_text: "alchemy furnace".to_string(),
                        heading_path: "## Alchemy".to_string(),
                        embedding: vec![0.0, 1.0, 0.0, 0.0],
                    },
                ],
            )
            .await
            .expect("upsert page-a");
        assert_eq!(backend.count_chunks(pp.clone()).await.unwrap(), 2);

        let hits = backend
            .search_chunks(pp.clone(), vec![1.0, 0.0, 0.0, 0.0], 1)
            .await
            .expect("search top-1");
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].chunk_id, "page-a#0");
        assert!(hits[0].score > 0.99);

        // Clean-slate replace shrinks page-a from 2 chunks to 1 chunk
        backend
            .upsert_chunks(
                pp.clone(),
                "page-a".to_string(),
                vec![ChunkUpsertInput {
                    chunk_index: 0,
                    chunk_text: "updated sword".to_string(),
                    heading_path: "## Combat".to_string(),
                    embedding: vec![0.0, 0.0, 1.0, 0.0],
                }],
            )
            .await
            .expect("replace page-a");
        assert_eq!(backend.count_chunks(pp.clone()).await.unwrap(), 1);

        backend
            .delete_page(pp.clone(), "page-a".to_string())
            .await
            .expect("delete page-a");
        assert_eq!(backend.count_chunks(pp.clone()).await.unwrap(), 0);
        assert_eq!(backend.legacy_row_count(pp.clone()).await.unwrap(), 0);
        backend.drop_legacy(pp.clone()).await.expect("drop_legacy");
        let _ = backend
            .trigger_idle_compaction(pp.clone())
            .await
            .expect("trigger_idle_compaction");
        let recon = backend
            .reconcile_pages(pp, vec!["page-missing".to_string()], Some(true))
            .await
            .expect("reconcile_pages");
        assert_eq!(recon.missing_pages, vec!["page-missing".to_string()]);
    }

    #[tokio::test]
    async fn runtime_vector_backend_swap_routes_commands_without_lancedb() {
        let _lock = TEST_VECTOR_BACKEND_LOCK.lock().await;
        let mem: Arc<dyn VectorStoreBackend> = Arc::new(InMemoryVectorStoreBackend::new());
        let prev = swap_vector_store_backend(mem);
        let res = super::super::vectorstore::vector_count_chunks("mem://swapped".into()).await;
        let startup = super::super::vectorstore::vector_run_startup_reconcile(
            "mem://swapped".into(),
            vec![ExpectedChunkInput {
                page_id: "p1".into(),
                chunk_index: 0,
                chunk_text: "hello".into(),
                heading_path: "# H1".into(),
                embedding: vec![1.0, 0.0, 0.0, 0.0],
            }],
        )
        .await;
        let after = super::super::vectorstore::vector_count_chunks("mem://swapped".into()).await;
        let _ = swap_vector_store_backend(prev);
        assert_eq!(res.expect("count over swapped in-memory backend"), 0);
        let report = startup.expect("startup reconcile over swapped in-memory backend");
        assert_eq!(report.upserted_pages, vec!["p1".to_string()]);
        assert_eq!(after.expect("count after startup reconcile"), 1);
    }

    #[tokio::test]
    async fn in_memory_and_lancedb_vector_backends_satisfy_identical_contract() {
        let _lock = TEST_VECTOR_BACKEND_LOCK.lock().await;
        let mem: Arc<dyn VectorStoreBackend> = Arc::new(InMemoryVectorStoreBackend::new());
        assert_eq!(mem.backend_name(), "in_memory");
        exercise_vector_backend_contract(mem.as_ref(), "mem://vector-poly").await;

        let dir = std::env::temp_dir().join(format!(
            "niko_buddy_vec_backend_test_{}_{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&dir).expect("create_dir_all");
        let lance = default_vector_store_backend();
        assert_eq!(lance.backend_name(), "lancedb");
        exercise_vector_backend_contract(lance.as_ref(), dir.to_str().unwrap()).await;
        let _ = std::fs::remove_dir_all(&dir);
    }
}
