// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use super::*;

static TEST_VECTOR_BACKEND_LOCK: LazyLock<tokio::sync::Mutex<()>> =
    LazyLock::new(|| tokio::sync::Mutex::new(()));

struct SwapBackendGuard(Option<Arc<dyn VectorStoreBackend>>);

impl SwapBackendGuard {
    fn install(next: Arc<dyn VectorStoreBackend>) -> Self {
        Self(Some(swap_vector_store_backend(next)))
    }
}

impl Drop for SwapBackendGuard {
    fn drop(&mut self) {
        if let Some(prev) = self.0.take() {
            let _ = swap_vector_store_backend(prev);
        }
    }
}

fn make_temp_dir(label: &str) -> std::path::PathBuf {
    let dir = std::env::temp_dir().join(format!(
        "niko_buddy_vec_backend_{label}_{}_{}",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos()
    ));
    std::fs::create_dir_all(&dir).expect("create_dir_all");
    dir
}

async fn exercise_vector_backend_contract(backend: &dyn VectorStoreBackend, project_path: &str) {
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

    let _ = backend.compact_chunks(pp.clone()).await;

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
        .reconcile_pages(pp.clone(), vec!["page-missing".to_string()], Some(true))
        .await
        .expect("reconcile_pages");
    assert_eq!(recon.missing_pages, vec!["page-missing".to_string()]);

    let startup = backend
        .run_startup_reconcile(
            pp.clone(),
            vec![ExpectedChunkInput {
                page_id: "page-s".to_string(),
                chunk_index: 0,
                chunk_text: "startup text".to_string(),
                heading_path: "# S".to_string(),
                embedding: vec![1.0, 0.0, 0.0, 0.0],
            }],
        )
        .await
        .expect("startup reconcile");
    assert_eq!(startup.upserted_pages, vec!["page-s".to_string()]);
    backend.invalidate_project(pp).await;
}

#[test]
fn cosine_distance_handles_edge_cases() {
    assert_eq!(cosine_distance(&[], &[]), None);
    assert_eq!(cosine_distance(&[1.0, 0.0], &[1.0]), None);
    assert_eq!(cosine_distance(&[0.0, 0.0], &[1.0, 0.0]), None);
    assert_eq!(cosine_distance(&[f32::NAN, 0.0], &[1.0, 0.0]), None);
    let d_same = cosine_distance(&[1.0, 0.0], &[1.0, 0.0]).unwrap();
    assert!(d_same < 1e-6);
    let d_orth = cosine_distance(&[1.0, 0.0], &[0.0, 1.0]).unwrap();
    assert!((d_orth - 1.0).abs() < 1e-5);
}

#[tokio::test]
async fn runtime_vector_backend_swap_routes_commands_without_lancedb() {
    let _lock = TEST_VECTOR_BACKEND_LOCK.lock().await;
    let mem: Arc<dyn VectorStoreBackend> = Arc::new(InMemoryVectorStoreBackend::new());
    let _guard = SwapBackendGuard::install(mem);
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

    let dir = make_temp_dir("contract");
    let lance = default_vector_store_backend();
    assert_eq!(lance.backend_name(), "lancedb");
    exercise_vector_backend_contract(lance.as_ref(), dir.to_str().unwrap()).await;
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn in_memory_backend_covers_validation_reconcile_and_tie_break() {
    let mem = InMemoryVectorStoreBackend::new();
    let pp = "mem://branches".to_string();

    // Validation errors and empty-chunk no-op.
    assert!(mem
        .upsert_chunks(pp.clone(), "".into(), vec![])
        .await
        .is_err());
    assert!(mem
        .upsert_chunks(pp.clone(), "a".repeat(257), vec![])
        .await
        .is_err());
    mem.upsert_chunks(pp.clone(), "empty".into(), vec![])
        .await
        .unwrap();
    assert!(mem
        .upsert_chunks(
            pp.clone(),
            "p".into(),
            vec![ChunkUpsertInput {
                chunk_index: 0,
                chunk_text: "bad".into(),
                heading_path: "".into(),
                embedding: vec![],
            }],
        )
        .await
        .is_err());
    assert!(mem
        .upsert_chunks(
            pp.clone(),
            "p".into(),
            vec![
                ChunkUpsertInput {
                    chunk_index: 0,
                    chunk_text: "a".into(),
                    heading_path: "".into(),
                    embedding: vec![1.0, 0.0],
                },
                ChunkUpsertInput {
                    chunk_index: 1,
                    chunk_text: "b".into(),
                    heading_path: "".into(),
                    embedding: vec![1.0, 0.0, 0.0],
                },
            ],
        )
        .await
        .is_err());
    // Clear partial row left by the dimension-mismatch error on page "p".
    mem.delete_page(pp.clone(), "p".into()).await.unwrap();

    // Search edge cases: top_k=0 and missing project.
    assert!(mem
        .search_chunks(pp.clone(), vec![1.0, 0.0], 0)
        .await
        .unwrap()
        .is_empty());
    assert!(mem
        .search_chunks("mem://absent".into(), vec![1.0, 0.0], 5)
        .await
        .unwrap()
        .is_empty());

    // Insert identical vectors to hit chunk_id tie-breaker, plus stale page.
    mem.upsert_chunks(
        pp.clone(),
        "b-page".into(),
        vec![ChunkUpsertInput {
            chunk_index: 0,
            chunk_text: "same-b".into(),
            heading_path: "# B".into(),
            embedding: vec![1.0, 0.0],
        }],
    )
    .await
    .unwrap();
    mem.upsert_chunks(
        pp.clone(),
        "a-page".into(),
        vec![ChunkUpsertInput {
            chunk_index: 0,
            chunk_text: "same-a".into(),
            heading_path: "# A".into(),
            embedding: vec![1.0, 0.0],
        }],
    )
    .await
    .unwrap();
    let hits = mem
        .search_chunks(pp.clone(), vec![1.0, 0.0], 2)
        .await
        .unwrap();
    assert_eq!(hits[0].chunk_id, "a-page#0");
    assert_eq!(hits[1].chunk_id, "b-page#0");

    // Zero-norm query yields empty results.
    assert!(mem
        .search_chunks(pp.clone(), vec![0.0, 0.0], 2)
        .await
        .unwrap()
        .is_empty());

    // reconcile_pages without pruning reports drifted = missing + stale.
    let no_prune = mem
        .reconcile_pages(
            pp.clone(),
            vec!["a-page".into(), "missing-page".into()],
            Some(false),
        )
        .await
        .unwrap();
    assert_eq!(no_prune.drifted, 2);
    assert!(no_prune.deleted_pages.is_empty());

    // reconcile_pages with pruning deletes stale page b-page.
    let pruned = mem
        .reconcile_pages(
            pp.clone(),
            vec!["a-page".into(), "missing-page".into()],
            Some(true),
        )
        .await
        .unwrap();
    assert_eq!(pruned.deleted_pages, vec!["b-page".to_string()]);
    assert_eq!(pruned.drifted, 1);

    // run_startup_reconcile with empty expected is skipped.
    let skipped = mem.run_startup_reconcile(pp.clone(), vec![]).await.unwrap();
    assert!(skipped.skipped);

    // Re-add stale page then run startup reconcile with unchanged + modified + stale.
    mem.upsert_chunks(
        pp.clone(),
        "stale".into(),
        vec![ChunkUpsertInput {
            chunk_index: 0,
            chunk_text: "old".into(),
            heading_path: "".into(),
            embedding: vec![0.0, 1.0],
        }],
    )
    .await
    .unwrap();
    let report = mem
        .run_startup_reconcile(
            pp.clone(),
            vec![
                ExpectedChunkInput {
                    page_id: "a-page".into(),
                    chunk_index: 0,
                    chunk_text: "same-a".into(),
                    heading_path: "# A".into(),
                    embedding: vec![1.0, 0.0],
                },
                ExpectedChunkInput {
                    page_id: "new-page".into(),
                    chunk_index: 0,
                    chunk_text: "fresh".into(),
                    heading_path: "# N".into(),
                    embedding: vec![0.0, 1.0],
                },
            ],
        )
        .await
        .unwrap();
    assert_eq!(report.deleted_pages, vec!["stale".to_string()]);
    assert_eq!(report.unchanged_pages, vec!["a-page".to_string()]);
    assert_eq!(report.upserted_pages, vec!["new-page".to_string()]);
}

#[tokio::test]
async fn in_memory_backend_reports_poisoned_lock_errors() {
    let mem = Arc::new(InMemoryVectorStoreBackend::new());
    let m2 = Arc::clone(&mem);
    let _ = std::panic::catch_unwind(move || {
        let _g = m2.projects.write().unwrap();
        panic!("poison local InMemoryVectorStoreBackend");
    });

    assert!(mem
        .upsert_chunks(
            "p".into(),
            "pg".into(),
            vec![ChunkUpsertInput {
                chunk_index: 0,
                chunk_text: "t".into(),
                heading_path: "".into(),
                embedding: vec![1.0],
            }],
        )
        .await
        .unwrap_err()
        .contains("poisoned"));
    assert!(mem
        .search_chunks("p".into(), vec![1.0], 1)
        .await
        .unwrap_err()
        .contains("poisoned"));
    assert!(mem
        .delete_page("p".into(), "pg".into())
        .await
        .unwrap_err()
        .contains("poisoned"));
    assert!(mem
        .count_chunks("p".into())
        .await
        .unwrap_err()
        .contains("poisoned"));
    assert!(mem
        .reconcile_pages("p".into(), vec![], None)
        .await
        .unwrap_err()
        .contains("poisoned"));
    assert!(mem
        .run_startup_reconcile(
            "p".into(),
            vec![ExpectedChunkInput {
                page_id: "pg".into(),
                chunk_index: 0,
                chunk_text: "t".into(),
                heading_path: "".into(),
                embedding: vec![1.0],
            }],
        )
        .await
        .unwrap_err()
        .contains("poisoned"));
}
