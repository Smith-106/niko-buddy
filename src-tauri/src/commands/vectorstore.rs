// SPDX-License-Identifier: GPL-3.0-only

//! Engine-agnostic Tauri IPC command façade for Wiki vector storage (D3.4).
//!
//! All `#[tauri::command]` handlers dispatch exclusively through
//! [`super::vectorstore_backend::default_vector_store_backend`], keeping this module
//! completely decoupled from LanceDB and Arrow internals (which live in
//! `vectorstore_lancedb.rs` behind `LanceDbVectorStoreBackend`).

use crate::panic_guard::run_guarded_async;

pub(super) use super::vectorstore_lancedb::TABLE_V2;
pub use super::vectorstore_lancedb::{
    do_vector_count_chunks, do_vector_search_chunks, do_vector_upsert_chunks,
    wait_for_chunk_compaction_idle, ChunkCompactionReport, ChunkSearchResult, ChunkUpsertInput,
};
pub use super::vectorstore_reconcile::{ExpectedChunkInput, PageReconcileReport, ReconcileReport};

#[tauri::command]
pub async fn vector_upsert_chunks(
    project_path: String,
    page_id: String,
    chunks: Vec<ChunkUpsertInput>,
) -> Result<(), String> {
    run_guarded_async("vector_upsert_chunks", async move {
        crate::app_lock::require_unlocked_async().await?;
        let backend = super::vectorstore_backend::default_vector_store_backend();
        backend.upsert_chunks(project_path, page_id, chunks).await
    })
    .await
}

#[tauri::command]
pub async fn vector_search_chunks(
    project_path: String,
    query_embedding: Vec<f32>,
    top_k: usize,
) -> Result<Vec<ChunkSearchResult>, String> {
    run_guarded_async("vector_search_chunks", async move {
        crate::app_lock::require_unlocked_async().await?;
        let backend = super::vectorstore_backend::default_vector_store_backend();
        backend
            .search_chunks(project_path, query_embedding, top_k)
            .await
    })
    .await
}

#[tauri::command]
pub async fn vector_delete_page(project_path: String, page_id: String) -> Result<(), String> {
    run_guarded_async("vector_delete_page", async move {
        crate::app_lock::require_unlocked_async().await?;
        let backend = super::vectorstore_backend::default_vector_store_backend();
        backend.delete_page(project_path, page_id).await
    })
    .await
}

#[tauri::command]
pub async fn vector_count_chunks(project_path: String) -> Result<usize, String> {
    run_guarded_async("vector_count_chunks", async move {
        crate::app_lock::require_unlocked_async().await?;
        let backend = super::vectorstore_backend::default_vector_store_backend();
        backend.count_chunks(project_path).await
    })
    .await
}

#[tauri::command]
pub async fn vector_legacy_row_count(project_path: String) -> Result<usize, String> {
    run_guarded_async("vector_legacy_row_count", async move {
        crate::app_lock::require_unlocked_async().await?;
        let backend = super::vectorstore_backend::default_vector_store_backend();
        backend.legacy_row_count(project_path).await
    })
    .await
}

#[tauri::command]
pub async fn vector_drop_legacy(project_path: String) -> Result<(), String> {
    run_guarded_async("vector_drop_legacy", async move {
        crate::app_lock::require_unlocked_async().await?;
        let backend = super::vectorstore_backend::default_vector_store_backend();
        backend.drop_legacy(project_path).await
    })
    .await
}

#[tauri::command]
pub async fn vector_run_startup_reconcile(
    project_path: String,
    expected: Vec<ExpectedChunkInput>,
) -> Result<ReconcileReport, String> {
    run_guarded_async("vector_run_startup_reconcile", async move {
        crate::app_lock::require_unlocked_async().await?;
        let backend = super::vectorstore_backend::default_vector_store_backend();
        backend.run_startup_reconcile(project_path, expected).await
    })
    .await
}

#[tauri::command]
pub async fn vector_reconcile_pages(
    project_path: String,
    expected_page_ids: Vec<String>,
    prune_stale: Option<bool>,
) -> Result<PageReconcileReport, String> {
    run_guarded_async("vector_reconcile_pages", async move {
        crate::app_lock::require_unlocked_async().await?;
        let backend = super::vectorstore_backend::default_vector_store_backend();
        backend
            .reconcile_pages(project_path, expected_page_ids, prune_stale)
            .await
    })
    .await
}

#[tauri::command]
pub async fn vector_trigger_idle_compaction(
    project_path: String,
) -> Result<Option<ChunkCompactionReport>, String> {
    run_guarded_async("vector_trigger_idle_compaction", async move {
        crate::app_lock::require_unlocked_async().await?;
        let backend = super::vectorstore_backend::default_vector_store_backend();
        backend.trigger_idle_compaction(project_path).await
    })
    .await
}

#[cfg(test)]
#[path = "vectorstore_facade_w3b_tests.rs"]
mod w3b_tests;
