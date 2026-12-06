// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

//! vectorstore startup-reconcile 纯支撑层——M2-2 自 `vectorstore.rs` 增量剥离（S4 单轮收敛，file_sync_watch 模式）。
//!
//! 收容：reconcile 纯决策（[`ExpectedChunk`] / [`ActualChunk`] / [`ReconcilePlan`] /
//! [`reconcile_chunks`]，零 IO、可单测）与 pending 队列（[`ExpectedChunkInput`] /
//! [`ReconcileReport`] / [`ReconcilePendingEntry`] / digest 幂等入队，`std::fs` 直写）。
//! `vectorstore.rs` 经 `pub` / `pub(crate) use` 回引，外部 import 面零变化
//! （外部引用留守原文件：8 个 Tauri 命令、`run_startup_reconcile`、`scan_actual_chunks` 等 IO 执行层）。

use std::collections::{HashMap, HashSet};
use std::path::Path;
use std::sync::{Arc, LazyLock, Mutex};

use serde::{Deserialize, Serialize};

use super::vectorstore::ChunkUpsertInput;

/// 启动对账豁免的非普通 Wiki 页面命名空间前缀（社区摘要及其历史前缀）。
///
/// 这类向量行不出现在普通 Wiki 页面的 `expected` 清单里，由社区摘要管线独立维护；
/// 对账时若仅存在于实际表而不在 `expected` 中，归入 `unchanged_pages` 保留而不误删。
pub const RECONCILE_EXEMPT_PAGE_PREFIXES: [&str; 2] = ["community-summary-", "community:"];

/// 判断 `page_id` 是否属于启动对账豁免命名空间。
pub fn is_reconcile_exempt_page(page_id: &str) -> bool {
    RECONCILE_EXEMPT_PAGE_PREFIXES
        .iter()
        .any(|prefix| page_id.starts_with(prefix))
}

/// Identity of one expected chunk.
#[derive(Debug, Clone, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub struct ExpectedChunk {
    pub page_id: String,
    pub chunk_index: u32,
}

/// Identity of one chunk currently present in the table.
#[derive(Debug, Clone, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub struct ActualChunk {
    pub page_id: String,
    pub chunk_index: u32,
}

/// Reconciliation plan (pure output; nothing is executed here).
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ReconcilePlan {
    /// Chunk refs expected in the table but missing → these pages should be
    /// upserted (grouped by page_id before execution).
    pub to_upsert: Vec<ExpectedChunk>,
    /// Pages present in the table but with no matching expected chunk set →
    /// the whole page should be deleted.
    pub to_delete_pages: Vec<String>,
    /// Pages in the expected inventory whose actual content differs from the
    /// expected set (missing chunks, extra stale chunks, or page absent) →
    /// the caller must re-provision the page's full expected set.
    pub to_reupsert_pages: Vec<String>,
    /// Pages that match between expected and actual → no action.
    pub unchanged_pages: Vec<String>,
}

/// Pure reconciliation: expected chunk set vs actual table contents.
///
/// Returns a plan describing what to UPSERT and what to DELETE. It performs
/// no IO and never executes the plan — it only returns the decision, so it
/// is trivially unit-testable.
///
/// Semantics:
///   - Any expected chunk with no matching (page_id, chunk_index) row in the
///     actual set lands in `to_upsert` (its page is under-provisioned).
///   - Any page that appears in the actual table but has no expected chunk at
///     all lands in `to_delete_pages` (it is stale / no longer in the source
///     of truth).
///   - A page whose expected chunk set matches the actual chunk set exactly
///     lands in `unchanged_pages`.
pub fn reconcile_chunks(expected: &[ExpectedChunk], actual: &[ActualChunk]) -> ReconcilePlan {
    let mut plan = ReconcilePlan::default();

    // Indexes of actual chunks by page, plus the full page set seen in actual.
    let actual_by_page: std::collections::HashMap<&str, HashSet<u32>> = {
        let mut m: std::collections::HashMap<&str, HashSet<u32>> = std::collections::HashMap::new();
        for a in actual {
            m.entry(a.page_id.as_str())
                .or_default()
                .insert(a.chunk_index);
        }
        m
    };

    // Group expected chunks by page.
    let mut expected_by_page: std::collections::HashMap<&str, HashSet<u32>> =
        std::collections::HashMap::new();
    for e in expected {
        expected_by_page
            .entry(e.page_id.as_str())
            .or_default()
            .insert(e.chunk_index);
    }

    // Page union (dedupe page ids).
    let mut page_ids: Vec<&str> = expected_by_page
        .keys()
        .chain(actual_by_page.keys())
        .cloned()
        .collect::<HashSet<_>>()
        .into_iter()
        .collect();
    page_ids.sort_unstable();

    for page_id in page_ids {
        let expected_idx = expected_by_page.get(page_id).cloned().unwrap_or_default();
        let actual_idx = actual_by_page.get(page_id).cloned().unwrap_or_default();

        if expected_idx.is_empty() && !actual_idx.is_empty() {
            if is_reconcile_exempt_page(page_id) {
                // 豁免命名空间（如社区摘要）不出现在普通页面 expected 清单中，保留现状不删。
                plan.unchanged_pages.push(page_id.to_string());
                continue;
            }
            // Present in table, but nothing expected → delete the page.
            plan.to_delete_pages.push(page_id.to_string());
            continue;
        }
        if expected_idx == actual_idx {
            plan.unchanged_pages.push(page_id.to_string());
            continue;
        }
        // Mismatch (missing and/or extra chunks) → re-provision the page's full
        // expected set. We also emit the individually-missing chunk refs so
        // the caller can add just what's missing when useful.
        plan.to_reupsert_pages.push(page_id.to_string());
        let mut missing: Vec<u32> = expected_idx.difference(&actual_idx).cloned().collect();
        missing.sort_unstable();
        for idx in missing {
            plan.to_upsert.push(ExpectedChunk {
                page_id: page_id.to_string(),
                chunk_index: idx,
            });
        }
    }

    plan
}

/// Full expected chunk payload for the startup reconcile executor. The pure
/// `reconcile_chunks` decides on identities; `run_startup_reconcile` needs
/// the payload (text / heading / embedding) to re-provision pages.
#[derive(Debug, Clone, Deserialize)]
pub struct ExpectedChunkInput {
    pub page_id: String,
    pub chunk_index: u32,
    pub chunk_text: String,
    pub heading_path: String,
    pub embedding: Vec<f32>,
}

pub(crate) fn chunk_input_to_upsert(c: &ExpectedChunkInput) -> ChunkUpsertInput {
    ChunkUpsertInput {
        chunk_index: c.chunk_index,
        chunk_text: c.chunk_text.clone(),
        heading_path: c.heading_path.clone(),
        embedding: c.embedding.clone(),
    }
}

/// Pure page-level reconciliation plan produced by [`reconcile_page_ids`].
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct PageReconcilePlan {
    /// Pages present on disk whose page_id is expected or exempt.
    pub unchanged_pages: Vec<String>,
    /// Stale non-exempt pages present on disk but absent from `expected_page_ids`.
    pub to_delete_pages: Vec<String>,
    /// Expected pages absent from the vector table (TS caller should re-embed).
    pub missing_pages: Vec<String>,
}

/// Result of one [`super::vectorstore::run_page_reconcile`] execution.
/// Provides lightweight stale deletion + drift detection without re-embedding.
#[derive(Debug, Clone, Default, Serialize)]
pub struct PageReconcileReport {
    pub deleted_pages: Vec<String>,
    pub missing_pages: Vec<String>,
    pub unchanged_pages: Vec<String>,
    pub failed_pages: Vec<String>,
    pub drifted: usize,
    pub pending_consumed: usize,
    pub skipped: bool,
}

/// Pure page-level reconciliation helper.
///
/// Exempt pages (`RECONCILE_EXEMPT_PAGE_PREFIXES`) are never marked stale even
/// when absent from `expected_page_ids`, mirroring [`reconcile_chunks`].
pub fn reconcile_page_ids(
    expected_page_ids: &[String],
    actual_page_ids: &std::collections::HashSet<String>,
) -> PageReconcilePlan {
    let expected_set: std::collections::BTreeSet<&str> = expected_page_ids
        .iter()
        .map(|s| s.trim())
        .filter(|s| !s.is_empty())
        .collect();

    let mut actual_sorted: Vec<&str> = actual_page_ids
        .iter()
        .map(String::as_str)
        .filter(|s| !s.is_empty())
        .collect();
    actual_sorted.sort_unstable();
    actual_sorted.dedup();

    let mut plan = PageReconcilePlan::default();
    for page_id in actual_sorted {
        if expected_set.contains(page_id) || is_reconcile_exempt_page(page_id) {
            plan.unchanged_pages.push(page_id.to_string());
        } else {
            plan.to_delete_pages.push(page_id.to_string());
        }
    }

    for &page_id in &expected_set {
        if !actual_page_ids.contains(page_id) {
            plan.missing_pages.push(page_id.to_string());
        }
    }

    plan
}

/// Result of one `run_startup_reconcile` execution. Serialized back to the
/// frontend so the rebuild command's tail call can surface the outcome.
#[derive(Debug, Clone, Default, Serialize)]
pub struct ReconcileReport {
    /// Pages re-provisioned atomically (grouped by page_id: delete + add of
    /// the full expected set in one page-scoped transaction).
    pub upserted_pages: Vec<String>,
    /// Stale pages deleted (present in the table, absent from the expected
    /// inventory).
    pub deleted_pages: Vec<String>,
    /// Pages whose expected set already matched the table (no action).
    pub unchanged_pages: Vec<String>,
    /// Pages whose re-provision / delete failed (still drifted; their
    /// reconcile-pending entries are retained for the next run).
    pub failed_pages: Vec<String>,
    /// Pages still diverged after execution (final re-scan).
    pub drifted: usize,
    /// reconcile-pending.jsonl entries consumed by this run (pages now
    /// consistent with the expected inventory).
    pub pending_consumed: usize,
    /// True when no expected inventory was supplied → safe no-op (nothing
    /// was read, written or deleted). Background startup passes rely on this.
    pub skipped: bool,
}

/// Relative path (project-rooted) of the durable pending queue.
const RECONCILE_PENDING_REL_PATH: &str = ".novel/vector-index/reconcile-pending.jsonl";

/// One durable pending entry: a page whose last upsert failed mid-flight
/// (delete succeeded, add failed) and therefore still needs re-provisioning.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ReconcilePendingEntry {
    pub page_id: String,
    /// sha256 (hex) over the page's chunk descriptors (index/text/heading);
    /// used to keep the queue idempotent — the same (page_id, digest) is
    /// never enqueued twice.
    pub digest: String,
    /// ISO-8601 UTC timestamp of the failed write (diagnostics only).
    pub ts: String,
}

fn reconcile_pending_path(project_path: &str) -> String {
    let p = project_path.replace('\\', "/");
    format!("{}/{}", p.trim_end_matches('/'), RECONCILE_PENDING_REL_PATH)
}

fn to_hex(bytes: impl AsRef<[u8]>) -> String {
    use std::fmt::Write as _;
    let bytes = bytes.as_ref();
    let mut s = String::with_capacity(bytes.len() * 2);
    for b in bytes {
        let _ = write!(s, "{b:02x}");
    }
    s
}

/// Content digest of one page's chunk set. Excludes embeddings — they are
/// derived from the text, so the digest identity stays stable across
/// re-embedding (KbGap / OpenKB atomic-write discipline, vector-layer
/// equivalent).
pub(crate) fn chunk_set_digest(page_id: &str, chunks: &[ChunkUpsertInput]) -> String {
    use sha2::{Digest, Sha256};

    let mut hasher = Sha256::new();
    hasher.update(page_id.as_bytes());
    hasher.update(b"\n");
    let mut sorted: Vec<&ChunkUpsertInput> = chunks.iter().collect();
    sorted.sort_by_key(|c| c.chunk_index);
    for c in sorted {
        hasher.update(c.chunk_index.to_string().as_bytes());
        hasher.update(b"\t");
        hasher.update(c.chunk_text.as_bytes());
        hasher.update(b"\t");
        hasher.update(c.heading_path.as_bytes());
        hasher.update(b"\n");
    }
    to_hex(hasher.finalize())
}

static PENDING_QUEUE_LOCKS: LazyLock<Mutex<HashMap<String, Arc<Mutex<()>>>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

fn pending_queue_lock(project_path: &str) -> Arc<Mutex<()>> {
    let path = reconcile_pending_path(project_path);
    let key = if cfg!(windows) {
        path.to_lowercase()
    } else {
        path
    };
    let mut locks = PENDING_QUEUE_LOCKS
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    Arc::clone(locks.entry(key).or_insert_with(|| Arc::new(Mutex::new(()))))
}

fn read_reconcile_pending_unlocked(project_path: &str) -> Vec<ReconcilePendingEntry> {
    let path = reconcile_pending_path(project_path);
    let Ok(text) = std::fs::read_to_string(&path) else {
        return Vec::new();
    };
    text.lines()
        .filter_map(|l| serde_json::from_str::<ReconcilePendingEntry>(l).ok())
        .collect()
}

fn write_reconcile_pending_unlocked(
    project_path: &str,
    entries: &[ReconcilePendingEntry],
) -> Result<(), String> {
    let path_str = reconcile_pending_path(project_path);
    let path = Path::new(&path_str);
    if entries.is_empty() {
        match std::fs::remove_file(path) {
            Ok(_) => Ok(()),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
            Err(e) => Err(format!("remove pending file: {e}")),
        }
    } else {
        if let Some(dir) = path.parent() {
            std::fs::create_dir_all(dir).map_err(|e| format!("create pending dir: {e}"))?;
        }
        let mut text = String::new();
        for e in entries {
            text.push_str(
                &serde_json::to_string(e).map_err(|err| format!("serialize pending: {err}"))?,
            );
            text.push('\n');
        }
        crate::commands::fs::write_atomic_physical_bytes(path, text.as_bytes())
    }
}

/// 在项目级同步互斥锁保护下读-改-写 `reconcile-pending.jsonl`（严禁跨 `.await` 持锁）。
pub(crate) fn update_reconcile_pending<F, R>(project_path: &str, f: F) -> Result<R, String>
where
    F: FnOnce(&mut Vec<ReconcilePendingEntry>) -> Result<R, String>,
{
    let lock = pending_queue_lock(project_path);
    let _guard = lock.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    let mut entries = read_reconcile_pending_unlocked(project_path);
    let before = entries.clone();
    let result = f(&mut entries)?;
    if entries != before {
        write_reconcile_pending_unlocked(project_path, &entries)?;
    }
    Ok(result)
}

/// Read the pending queue. Malformed / stale lines are skipped (the queue
/// must never block or poison the reconcile).
pub(crate) fn read_reconcile_pending(project_path: &str) -> Vec<ReconcilePendingEntry> {
    let lock = pending_queue_lock(project_path);
    let _guard = lock.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    read_reconcile_pending_unlocked(project_path)
}

/// Rewrite the pending queue; an empty queue removes the file (absence
/// signals "nothing pending").
#[cfg_attr(not(test), allow(dead_code))]
pub(crate) fn write_reconcile_pending(
    project_path: &str,
    entries: &[ReconcilePendingEntry],
) -> Result<(), String> {
    let lock = pending_queue_lock(project_path);
    let _guard = lock.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    write_reconcile_pending_unlocked(project_path, entries)
}

/// Best-effort append of a pending entry. Idempotent by (page_id, digest): an
/// entry with the same identity already on the queue is not duplicated. Never
/// fails the caller — the original write error stays the only error surfaced.
pub(crate) fn append_reconcile_pending(project_path: &str, page_id: &str, digest: &str) {
    let result = update_reconcile_pending(project_path, |entries| {
        if entries
            .iter()
            .any(|e| e.page_id == page_id && e.digest == digest)
        {
            return Ok(()); // digest 幂等：同一 (page_id, digest) 不重复入队
        }
        entries.push(ReconcilePendingEntry {
            page_id: page_id.to_string(),
            digest: digest.to_string(),
            ts: chrono::Utc::now().to_rfc3339(),
        });
        Ok(())
    });
    if let Err(e) = result {
        // Best-effort queueing: a queue hiccup must never mask the original
        // upsert error or fail the host write path.
        #[cfg(debug_assertions)]
        eprintln!("[vectorstore] reconcile-pending append failed (non-fatal): {e}");
        #[cfg(not(debug_assertions))]
        let _ = e;
    }
}

/// 在异步上下文中经由 `spawn_blocking` 读取待对账队列，避免阻塞 Tokio worker 线程。
pub(crate) async fn read_reconcile_pending_async(
    project_path: String,
) -> Vec<ReconcilePendingEntry> {
    tokio::task::spawn_blocking(move || read_reconcile_pending(&project_path))
        .await
        .unwrap_or_default()
}

/// 在异步上下文中经由 `spawn_blocking` 以文件写锁更新待对账队列。
pub(crate) async fn update_reconcile_pending_async<F, R>(
    project_path: String,
    f: F,
) -> Result<R, String>
where
    F: FnOnce(&mut Vec<ReconcilePendingEntry>) -> Result<R, String> + Send + 'static,
    R: Send + 'static,
{
    tokio::task::spawn_blocking(move || update_reconcile_pending(&project_path, f))
        .await
        .map_err(|e| format!("reconcile pending task failed: {e}"))?
}

/// 在异步上下文中经由 `spawn_blocking` 尽最大努力追加待对账条目（幂等，不掩盖原始写入错误）。
pub(crate) async fn append_reconcile_pending_async(
    project_path: String,
    page_id: String,
    digest: String,
) {
    let _ = tokio::task::spawn_blocking(move || {
        append_reconcile_pending(&project_path, &page_id, &digest);
    })
    .await;
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tmp_dir(tag: &str) -> std::path::PathBuf {
        use std::sync::atomic::{AtomicU64, Ordering};
        static COUNTER: AtomicU64 = AtomicU64::new(0);
        let ts = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let id = COUNTER.fetch_add(1, Ordering::SeqCst);
        let p = std::env::temp_dir().join(format!("vs-reconcile-{tag}-{ts}-{id}"));
        std::fs::create_dir_all(&p).unwrap();
        p
    }

    #[test]
    fn concurrent_pending_appends_updates_and_reads_never_lose_or_corrupt_entries() {
        let dir = tmp_dir("stress");
        let pp = dir.to_string_lossy().to_string();
        let pp_slash = pp.replace('\\', "/");
        let pp_backslash = pp.replace('/', "\\");

        // 预置将被部分并发清理的条目
        write_reconcile_pending(
            &pp,
            &[
                ReconcilePendingEntry {
                    page_id: "seed-consume".into(),
                    digest: "d-seed-consume".into(),
                    ts: "2026-01-01T00:00:00Z".into(),
                },
                ReconcilePendingEntry {
                    page_id: "seed-keep".into(),
                    digest: "d-seed-keep".into(),
                    ts: "2026-01-01T00:00:00Z".into(),
                },
            ],
        )
        .unwrap();

        let barrier = Arc::new(std::sync::Barrier::new(10));
        let mut handles = Vec::new();

        // 6 个写入线程（交替使用正反斜杠与大小写混合路径，验证项目级锁键归并）
        for t in 0..6usize {
            let b = Arc::clone(&barrier);
            let p_variant = if t % 2 == 0 {
                format!("{pp_slash}/")
            } else if cfg!(windows) {
                pp_backslash.to_uppercase()
            } else {
                pp_backslash.clone()
            };
            handles.push(std::thread::spawn(move || {
                b.wait();
                for k in 0..15usize {
                    let page_id = format!("page-{t}-{k}");
                    let digest = format!("digest-{t}-{k}");
                    append_reconcile_pending(&p_variant, &page_id, &digest);
                    // 重复幂等追加
                    append_reconcile_pending(&p_variant, &page_id, &digest);
                }
            }));
        }

        // 2 个清理线程（仅移除 seed-consume，绝不丢并发写入条目）
        for _ in 0..2 {
            let b = Arc::clone(&barrier);
            let p_clone = pp.clone();
            handles.push(std::thread::spawn(move || {
                b.wait();
                for _ in 0..10 {
                    update_reconcile_pending(&p_clone, |entries| {
                        entries.retain(|e| e.page_id != "seed-consume");
                        Ok(())
                    })
                    .unwrap();
                }
            }));
        }

        // 2 个并发读取线程，校验任意时刻文件均可完整解析
        for _ in 0..2 {
            let b = Arc::clone(&barrier);
            let p_clone = pp.clone();
            handles.push(std::thread::spawn(move || {
                b.wait();
                for _ in 0..25 {
                    let raw_path = reconcile_pending_path(&p_clone);
                    if let Ok(text) = std::fs::read_to_string(&raw_path) {
                        for line in text.lines() {
                            assert!(
                                serde_json::from_str::<ReconcilePendingEntry>(line).is_ok(),
                                "pending file line must always be valid JSON: {line}"
                            );
                        }
                    }
                    let _ = read_reconcile_pending(&p_clone);
                }
            }));
        }

        for h in handles {
            h.join().unwrap();
        }

        let final_entries = read_reconcile_pending(&pp);
        assert_eq!(final_entries.len(), 6 * 15 + 1);
        assert!(!final_entries.iter().any(|e| e.page_id == "seed-consume"));
        assert!(final_entries.iter().any(|e| e.page_id == "seed-keep"));
        for t in 0..6usize {
            for k in 0..15usize {
                let page_id = format!("page-{t}-{k}");
                let digest = format!("digest-{t}-{k}");
                assert_eq!(
                    final_entries
                        .iter()
                        .filter(|e| e.page_id == page_id && e.digest == digest)
                        .count(),
                    1
                );
            }
        }
    }
}
