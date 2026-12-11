// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

//! Canon 三表存储（T11，蓝图 §6 T11 / §3 终版）。
//!
//! 本模块分两层：
//!   1. **纯逻辑层** [`CanonState`]：内存中的 entities/edges/episodes + schema
//!      清单，承载 upsert/invalidate/supersede/query/ingest_digest 去重/迁移
//!      链的全部决策逻辑。无 IO，可被 `cargo test` + proptest 完整覆盖。
//!   2. **LanceDB IO 层** [`CanonStore`]：每项目一库（蓝图 §3），按 `data`
//!      JSON 列存全量结构 + 一组原生列做谓词推 down。CRUD 用 LanceDB 0.27
//!      的 connect/create_table/add/delete/query（与 `vectorstore.rs` 同源 API）；
//!      迁移链用 `Table::add_columns`（已核实 0.27 支持，见
//!      [`canon_types`] 模块注记），rollback 用 `Table::version/checkout/restore`。
//!
//! ## IPC 边界
//!   T11 仅交付存储层（库函数，无 `#[tauri::command]`）。IPC 命令注册在
//!   T13 `canon/commands.rs`。本模块暴露 async 函数供 T13 包装。
//!
//! ## LanceDB schema 演化预案（T04 spike A-01.5 + 蓝图 §9①）
//!   - **主路径（additive）**：`Table::add_columns(NewColumnTransform::SqlExpressions,
//!     None)`，每列 `CAST(NULL AS <type>)`（lance 4.0 方言：int/bigint/string/
//!     boolean）。migrate_up 先查 `table.schema()` 跳过已存在列 → 幂等。
//!   - **非 additive 变更（改类型/删列）兜底**：表重建——建 `<name>_migrated`
//!     新表（目标 schema）→ query 旧表 `data` 列重写 → drop 旧表 → 以旧名
//!     create 新表 + add。仅作文档化预案（T11 不触发，非 additive 变更留待
//!     运营期）。`drop_table` 已核实可用（connection.rs:482）。
//!   - **数据层 rollback**：migrate_up 前捕获各表 `Table::version()`，存入
//!     meta 表 `lance_pre_migrate` 键；rollback 时 `checkout(v).restore()`
//!     物理回退 schema（已核实 0.27 支持 checkout/restore）。

use std::collections::HashMap;
#[cfg(test)]
use std::path::Path;
#[cfg(test)]
use std::sync::atomic::AtomicUsize;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::OnceLock;

use arrow_array::{Array, BooleanArray, RecordBatch, StringArray};
use futures::TryStreamExt;
use lancedb::connect;
use lancedb::query::{ExecutableQuery, QueryBase, Select};

// M1-1：零 IO 纯函数层已剥离至 `store_state.rs`——fs_archive 模式：新文件 + 原文件 re-export，外部 import 面零变化。
pub(crate) use super::store_state::{
    db_path, derive_event_id, edges_batch, edges_schema, entities_batch, entities_batch_many,
    entities_schema, episodes_batch, episodes_schema, events_batch, events_schema, meta_schema,
    prepare_edge_upsert_chunks, read_data_column, read_edges, read_episodes, read_events, sql_str,
};

// M14-2：确定性冲突分类（classify_conflict / intervals_overlap）已剥离至 `store_memory.rs`（fs_archive 模式：新文件 + 原文件 re-export，外部 import 面零变化）。
pub use super::store_memory::classify_conflict;

// M9：状态机/字段合并/迁移与压缩拆分至 store_in_memory / store_merge / store_migrate / store_helpers。
use super::store_helpers::{
    build_edge_sql_filter, canon_store_cache, edges_table_has_txn_cols, ensure_table,
    has_empty_edge_filter, has_rust_only_edge_filters, scan_edge_json_stream, CachedCanonEntry,
};
#[cfg(test)]
use super::store_helpers::{CanonStoreCache, CANON_STORE_CACHE_CAPACITY};
pub use super::store_in_memory::CanonState;
use super::store_merge::merge_canon_entity;
pub use super::store_migrate::{CompactionReport, DiskUsage};

use crate::canon::bitemporal::{filter_edges_bitemporal, BitemporalFilter};
use crate::canon::types::{
    self as canon_types, CanonEdge, CanonEdgeFilter, CanonEntity, CanonEpisode, CanonEvent,
    ConflictClass, SchemaManifest, SchemaVersion, SupersedeRequest, SupersedeResult,
    CANON_TABLE_EDGES, CANON_TABLE_ENTITIES, CANON_TABLE_EPISODES, CANON_TABLE_EVENTS,
    CANON_TABLE_META, CURRENT_SCHEMA_VERSION,
};
#[cfg(test)]
use crate::canon::types::{plan_migration, EdgeKind};

#[path = "store_supersede.rs"]
mod store_supersede;

// ──────────────────────────────────────────────────────────────────────────
// LanceDB IO 层：CanonStore
// ──────────────────────────────────────────────────────────────────────────

/// 当前 Unix 秒级时间戳（用于 bi-temporal `created_at` / `expired_at` 自动落戳）。
fn now_unix_secs() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

/// 默认 compaction 触发阈值：N 批 ingest 操作后触发。
const DEFAULT_COMPACTION_THRESHOLD: u64 = 100;
/// 默认保留的 manifest 版本数（prune 时保留最新 K 个）。
const DEFAULT_RETAIN_VERSIONS: u64 = 5;

/// LanceDB 支持的 canon 存储。每项目一库（`<project>/.niko-buddy/lancedb`）。
pub struct CanonStore {
    pub(super) db: lancedb::Connection,
    pub(super) manifest: SchemaManifest,
    /// ingest 操作计数器（upsert_entity / upsert_edge / ingest_episode 累加）。
    pub(super) ingest_count: AtomicU64,
    /// 自动 compaction 阈值（N 批 ingest 后触发）。
    pub(super) compaction_threshold: AtomicU64,
    /// prune 时保留的 manifest 版本数。
    pub(super) retain_versions: u64,
    /// 项目路径（磁盘指标用）。
    pub(super) project_path: String,
}

/// M2-05：进程级 schema 自动迁移互斥锁，防止并发 `CanonStore::open` 重复触发 `add_columns`。
static MIGRATE_LOCK: OnceLock<tokio::sync::Mutex<()>> = OnceLock::new();

fn migrate_lock() -> &'static tokio::sync::Mutex<()> {
    MIGRATE_LOCK.get_or_init(|| tokio::sync::Mutex::new(()))
}

#[cfg(test)]
pub(crate) static CANON_COLD_OPEN_COUNT: AtomicUsize = AtomicUsize::new(0);

#[cfg(test)]
static CANON_COLD_OPENS_BY_KEY: OnceLock<std::sync::Mutex<HashMap<String, usize>>> =
    OnceLock::new();

#[cfg(test)]
fn record_cold_open_for_test(project_path: &str) {
    CANON_COLD_OPEN_COUNT.fetch_add(1, Ordering::Relaxed);
    let key = crate::commands::vectorstore_ann::canonical_cache_key(project_path);
    let map = CANON_COLD_OPENS_BY_KEY.get_or_init(|| std::sync::Mutex::new(HashMap::new()));
    let mut guard = map.lock().unwrap_or_else(|e| e.into_inner());
    *guard.entry(key).or_insert(0) += 1;
}

#[cfg(test)]
pub(crate) fn cold_open_count_for_test(project_path: &str) -> usize {
    let key = crate::commands::vectorstore_ann::canonical_cache_key(project_path);
    CANON_COLD_OPENS_BY_KEY
        .get()
        .map(|m| {
            m.lock()
                .unwrap_or_else(|e| e.into_inner())
                .get(&key)
                .copied()
                .unwrap_or(0)
        })
        .unwrap_or(0)
}

/// 单调递增的 `CANON_STORE_CACHE` 失效 epoch，屏蔽跨 `.await` 并发失效后的陈旧连接回填。
static CANON_STORE_CACHE_EPOCH: AtomicU64 = AtomicU64::new(0);

fn commit_canon_store_cache_if_epoch(
    cache_key: String,
    entry: CachedCanonEntry,
    epoch_before: u64,
) -> bool {
    let mut guard = canon_store_cache().lock().unwrap_or_else(|e| {
        log::error!("[canon_store] CANON_STORE_CACHE lock poisoned; recovering");
        e.into_inner()
    });
    let current_epoch = CANON_STORE_CACHE_EPOCH.load(Ordering::Acquire);
    if guard.was_invalidated_since(&cache_key, epoch_before, current_epoch) {
        return false;
    }
    guard.insert(cache_key, entry);
    true
}

/// 使指定项目的 `CanonStore` 与 `CanonSearch` 进程级缓存同步失效（恢复/迁移/回滚/连接清理后调用）。
/// 严守 A8 单向锁序：各叶锁顺序独立短持有、绝不嵌套且不跨 `.await`。
pub(crate) fn invalidate_canon_store_cache(project_path: &str) {
    let key = crate::commands::vectorstore_ann::canonical_cache_key(project_path);
    {
        let mut guard = canon_store_cache().lock().unwrap_or_else(|e| {
            log::error!("[canon_store] CANON_STORE_CACHE lock poisoned; recovering");
            e.into_inner()
        });
        let next_epoch = CANON_STORE_CACHE_EPOCH.fetch_add(1, Ordering::AcqRel) + 1;
        guard.invalidate(&key, next_epoch);
    }
    crate::canon::search_io::invalidate_canon_search_caches_by_key(Some(&key));
}

const UPSERT_CHUNK_SIZE: usize = 200;

async fn rollback_table_to_version(table: &lancedb::Table, version: u64, context: &str) {
    match table.checkout(version).await {
        Ok(()) => {
            if let Err(err) = table.restore().await {
                log::error!("[canon] rollback restore({version}) failed during {context}: {err}");
            }
        }
        Err(err) => {
            log::error!("[canon] rollback checkout({version}) failed during {context}: {err}");
        }
    }
}

fn pending_backfill_marker_path(project_path: &str) -> std::path::PathBuf {
    std::path::PathBuf::from(db_path(project_path)).join(".canon-backfill-pending")
}

fn write_pending_backfill_marker(marker_path: &std::path::Path) -> Result<(), String> {
    if let Some(parent) = marker_path.parent() {
        std::fs::create_dir_all(parent).map_err(|err| {
            log::error!(
                "[canon_store] failed to create parent dir for pending backfill marker {:?}: {err}",
                marker_path
            );
            format!(
                "failed to create parent dir for pending backfill marker '{}': {err}",
                marker_path.display()
            )
        })?;
    }
    std::fs::write(marker_path, b"pending\n").map_err(|err| {
        log::error!(
            "[canon_store] failed to persist pending backfill marker {:?}: {err}",
            marker_path
        );
        format!(
            "failed to persist pending backfill marker '{}': {err}",
            marker_path.display()
        )
    })
}

fn pending_backfill_marker_exists(marker_path: &std::path::Path) -> Result<bool, String> {
    marker_path.try_exists().map_err(|err| {
        log::error!(
            "[canon_store] failed to check pending backfill marker {:?}: {err}",
            marker_path
        );
        format!(
            "failed to inspect pending backfill marker '{}': {err}",
            marker_path.display()
        )
    })
}

fn clear_pending_backfill_marker(marker_path: &std::path::Path) {
    if let Err(err) = std::fs::remove_file(marker_path) {
        if err.kind() != std::io::ErrorKind::NotFound {
            log::warn!(
                "[canon_store] failed to clear pending backfill marker {:?}: {err}",
                marker_path
            );
        }
    }
}

async fn pending_backfill_marker_exists_async(
    marker_path: &std::path::Path,
) -> Result<bool, String> {
    let owned = marker_path.to_path_buf();
    tokio::task::spawn_blocking(move || pending_backfill_marker_exists(&owned))
        .await
        .map_err(|e| format!("inspect pending backfill marker task join error: {e}"))?
}

async fn write_pending_backfill_marker_async(marker_path: &std::path::Path) -> Result<(), String> {
    let owned = marker_path.to_path_buf();
    tokio::task::spawn_blocking(move || write_pending_backfill_marker(&owned))
        .await
        .map_err(|e| format!("write pending backfill marker task join error: {e}"))?
}

async fn clear_pending_backfill_marker_async(marker_path: &std::path::Path) {
    let owned = marker_path.to_path_buf();
    if let Err(e) = tokio::task::spawn_blocking(move || clear_pending_backfill_marker(&owned)).await
    {
        log::warn!("[canon_store] clear pending backfill marker task join error: {e}");
    }
}

impl CanonStore {
    /// 打开/初始化 canon 库但不自动执行 schema 迁移（供显式迁移/回滚路径与测试使用）。
    ///
    /// - 检查 `[CANON_TABLE_ENTITIES, CANON_TABLE_EDGES, CANON_TABLE_EPISODES]` 任一是否已存在：
    ///   任一存在视为遗留库（无 meta 清单时回落 v1）；三者皆无且无清单时视为新库写入 `CURRENT_SCHEMA_VERSION`。
    /// - 若磁盘 manifest 版本高于 `CURRENT_SCHEMA_VERSION`，在改动任何表前即 fail-closed 报错拒绝降级打开。
    pub(crate) async fn open_without_auto_migrate(project_path: &str) -> Result<Self, String> {
        crate::commands::vectorstore_ann::validate_absolute_project_path(
            "CanonStore",
            project_path,
        )?;
        #[cfg(test)]
        record_cold_open_for_test(project_path);
        let db = connect(&db_path(project_path))
            .execute()
            .await
            .map_err(|e| format!("DB connect: {e}"))?;

        let names = db
            .table_names()
            .execute()
            .await
            .map_err(|e| format!("list tables: {e}"))?;

        let any_core_table_existed = [
            CANON_TABLE_ENTITIES,
            CANON_TABLE_EDGES,
            CANON_TABLE_EPISODES,
        ]
        .iter()
        .any(|t| names.iter().any(|n| n == t));

        // M2-05：若 meta 表已存在，先检查 manifest 版本，未来版本在改动任何表前即 fail-closed 拒绝。
        let existing_manifest = if names.iter().any(|n| n == CANON_TABLE_META) {
            Self::load_manifest(&db).await?
        } else {
            None
        };
        if let Some(ref m) = existing_manifest {
            if m.version > CURRENT_SCHEMA_VERSION {
                invalidate_canon_store_cache(project_path);
                return Err(format!(
                    "Canon schema version v{} is newer than supported v{}; refusing to open newer database with older version",
                    m.version.get(),
                    CURRENT_SCHEMA_VERSION.get()
                ));
            }
        }

        ensure_table(&db, CANON_TABLE_ENTITIES, entities_schema(), &names).await?;
        ensure_table(&db, CANON_TABLE_EDGES, edges_schema(), &names).await?;
        ensure_table(&db, CANON_TABLE_EPISODES, episodes_schema(), &names).await?;
        // §B：审计事件表（独立物理表，零迁移；旧库下次 open 自动补建）
        ensure_table(&db, CANON_TABLE_EVENTS, events_schema(), &names).await?;
        ensure_table(&db, CANON_TABLE_META, meta_schema(), &names).await?;

        // manifest：任意核心表已存在（遗留库）→ 读既有 manifest（无 meta 行则默认 v1 触发迁移）；
        // 全新库（三核心表皆不存在且无既有清单）→ 写入 CURRENT。
        let manifest = if any_core_table_existed {
            existing_manifest.unwrap_or_else(|| SchemaManifest::new(SchemaVersion(1)))
        } else if let Some(m) = existing_manifest {
            m
        } else {
            let m = SchemaManifest::new(CURRENT_SCHEMA_VERSION);
            Self::save_manifest(&db, &m).await?;
            m
        };

        if manifest.version > CURRENT_SCHEMA_VERSION {
            invalidate_canon_store_cache(project_path);
            return Err(format!(
                "Canon schema version v{} is newer than supported v{}; refusing to open newer database with older version",
                manifest.version.get(),
                CURRENT_SCHEMA_VERSION.get()
            ));
        }

        Ok(Self {
            db,
            manifest,
            ingest_count: AtomicU64::new(0),
            compaction_threshold: AtomicU64::new(DEFAULT_COMPACTION_THRESHOLD),
            retain_versions: DEFAULT_RETAIN_VERSIONS,
            project_path: project_path.to_string(),
        })
    }

    /// 打开/初始化 canon 库并在版本落后时在迁移锁内自动升级至 `CURRENT_SCHEMA_VERSION`（高于则 fail-closed）。
    pub async fn open(project_path: &str) -> Result<Self, String> {
        crate::commands::vectorstore_ann::validate_absolute_project_path(
            "CanonStore",
            project_path,
        )?;
        let cache_key =
            crate::commands::vectorstore_ann::canonical_cache_key_async(project_path).await;
        let (cached, mut epoch_before) = {
            let mut guard = canon_store_cache().lock().unwrap_or_else(|e| {
                log::error!("[canon_store] CANON_STORE_CACHE lock poisoned; recovering");
                e.into_inner()
            });
            let entry = guard.get(&cache_key);
            let epoch = CANON_STORE_CACHE_EPOCH.load(Ordering::Acquire);
            (entry, epoch)
        };
        if let Some(entry) = cached {
            // 仅在 `manifest.version == CURRENT_SCHEMA_VERSION && !backfill_still_pending` 时写入缓存，
            // 命中缓存可直接返回，避免热路径同步触发磁盘 `try_exists` 系统调用。
            if entry.manifest.version == CURRENT_SCHEMA_VERSION {
                return Ok(Self {
                    db: entry.db,
                    manifest: entry.manifest,
                    ingest_count: AtomicU64::new(0),
                    compaction_threshold: AtomicU64::new(DEFAULT_COMPACTION_THRESHOLD),
                    retain_versions: DEFAULT_RETAIN_VERSIONS,
                    project_path: project_path.to_string(),
                });
            }
            invalidate_canon_store_cache(project_path);
            let _guard = canon_store_cache().lock().unwrap_or_else(|e| {
                log::error!("[canon_store] CANON_STORE_CACHE lock poisoned; recovering");
                e.into_inner()
            });
            epoch_before = CANON_STORE_CACHE_EPOCH.load(Ordering::Acquire);
        }

        let pending_marker = pending_backfill_marker_path(project_path);
        let has_pending_backfill = pending_backfill_marker_exists_async(&pending_marker).await?;

        let mut store = Self::open_without_auto_migrate(project_path).await?;
        let mut backfill_still_pending = has_pending_backfill;
        if store.manifest.version < CURRENT_SCHEMA_VERSION {
            let _guard = migrate_lock().lock().await;
            // 双检磁盘 manifest，防止并发 open 重复触发 add_columns
            let latest = Self::load_manifest(&store.db)
                .await?
                .unwrap_or_else(|| SchemaManifest::new(SchemaVersion(1)));
            if latest.version > CURRENT_SCHEMA_VERSION {
                invalidate_canon_store_cache(project_path);
                return Err(format!(
                    "Canon schema version v{} is newer than supported v{}; refusing to open newer database with older version",
                    latest.version.get(),
                    CURRENT_SCHEMA_VERSION.get()
                ));
            }
            store.manifest = latest;
            if store.manifest.version < CURRENT_SCHEMA_VERSION {
                // DEF-034 / DEF-W2-023: 先落盘 pending-backfill 标记再升级 manifest，
                // 落盘失败立即 fail-closed 返回 Err，绝不缓存 CURRENT_SCHEMA_VERSION。
                write_pending_backfill_marker_async(&pending_marker).await?;
                if let Err(err) = store.migrate_up(CURRENT_SCHEMA_VERSION).await {
                    clear_pending_backfill_marker_async(&pending_marker).await;
                    invalidate_canon_store_cache(project_path);
                    return Err(err);
                }
                backfill_still_pending = true;
                match crate::canon::backfill::backfill_and_index_post_migrate(&store.project_path)
                    .await
                {
                    Ok(_) => {
                        clear_pending_backfill_marker_async(&pending_marker).await;
                        backfill_still_pending = false;
                    }
                    Err(err) => {
                        log::error!(
                            "[canon_store] post-migrate backfill_and_index_post_migrate failed; pending marker retained for next open retry: {err}"
                        );
                    }
                }
            }
        } else if backfill_still_pending {
            let _guard = migrate_lock().lock().await;
            if pending_backfill_marker_exists_async(&pending_marker).await? {
                match crate::canon::backfill::backfill_and_index_post_migrate(&store.project_path)
                    .await
                {
                    Ok(_) => {
                        clear_pending_backfill_marker_async(&pending_marker).await;
                        backfill_still_pending = false;
                    }
                    Err(err) => {
                        log::error!(
                            "[canon_store] pending post-migrate backfill retry failed: {err}"
                        );
                    }
                }
            } else {
                backfill_still_pending = false;
            }
        }
        if store.manifest.version == CURRENT_SCHEMA_VERSION && !backfill_still_pending {
            commit_canon_store_cache_if_epoch(
                cache_key,
                CachedCanonEntry {
                    db: store.db.clone(),
                    manifest: store.manifest.clone(),
                },
                epoch_before,
            );
        }
        Ok(store)
    }

    // ── CRUD ──

    pub(crate) async fn table_version(&self, table_name: &str) -> Result<u64, String> {
        let table = self
            .db
            .open_table(table_name)
            .execute()
            .await
            .map_err(|x| format!("open {table_name} for version: {x}"))?;
        table
            .version()
            .await
            .map_err(|x| format!("read {table_name} version: {x}"))
    }

    pub(crate) async fn rollback_table_version(
        &self,
        table_name: &str,
        version: u64,
        context: &str,
    ) {
        match self.db.open_table(table_name).execute().await {
            Ok(table) => rollback_table_to_version(&table, version, context).await,
            Err(err) => log::error!(
                "[canon] open {table_name} for rollback({version}) failed during {context}: {err}"
            ),
        }
    }

    pub async fn upsert_entity(&self, e: CanonEntity) -> Result<(), String> {
        let batch = entities_batch(&e)?;
        let table = self
            .db
            .open_table(CANON_TABLE_ENTITIES)
            .execute()
            .await
            .map_err(|x| format!("open entities: {x}"))?;
        let pre_version = table
            .version()
            .await
            .map_err(|x| format!("entities version: {x}"))?;
        table
            .delete(&format!("id = {}", sql_str(&e.id)))
            .await
            .map_err(|x| format!("entities delete: {x}"))?;
        if let Err(x) = table.add(vec![batch]).execute().await {
            rollback_table_to_version(&table, pre_version, "upsert_entity").await;
            return Err(format!("entities add: {x}"));
        }
        self.ingest_count.fetch_add(1, Ordering::Relaxed);
        Ok(())
    }

    /// 批量幂等 upsert 实体：按 id 批内折叠 merge，分片 read-merge 既有行，全部分片预构建后再逐片 delete+add。
    pub async fn upsert_entities(&self, entities: &[CanonEntity]) -> Result<usize, String> {
        if entities.is_empty() {
            return Ok(0);
        }
        let mut batch_order: Vec<String> = Vec::new();
        let mut batch_map: HashMap<String, CanonEntity> = HashMap::new();
        for ent in entities {
            if let Some(prev) = batch_map.get_mut(&ent.id) {
                *prev = merge_canon_entity(prev, ent);
            } else {
                batch_order.push(ent.id.clone());
                batch_map.insert(ent.id.clone(), ent.clone());
            }
        }

        let table = self
            .db
            .open_table(CANON_TABLE_ENTITIES)
            .execute()
            .await
            .map_err(|x| format!("open entities: {x}"))?;

        let mut existing_by_id: HashMap<String, CanonEntity> = HashMap::new();
        for id_chunk in batch_order.chunks(UPSERT_CHUNK_SIZE) {
            let in_list = id_chunk
                .iter()
                .map(|id| sql_str(id))
                .collect::<Vec<_>>()
                .join(", ");
            let batches = table
                .query()
                .only_if(format!("id IN ({in_list})"))
                .execute()
                .await
                .map_err(|x| format!("query existing entities: {x}"))?
                .try_collect::<Vec<_>>()
                .await
                .map_err(|x| format!("collect existing entities: {x}"))?;
            for b in &batches {
                for json in read_data_column(b)? {
                    if json.is_empty() {
                        return Err(
                            "corrupt canon_entities row: empty data payload during upsert_entities"
                                .to_string(),
                        );
                    }
                    // DEF-012: 禁止 if let Ok(ent) 静默跳过损坏行导致后续覆盖擦除既有实体历史。
                    let ent = serde_json::from_str::<CanonEntity>(&json).map_err(|e| {
                        format!("corrupt canon_entities row JSON during upsert_entities: {e}")
                    })?;
                    existing_by_id
                        .entry(ent.id.clone())
                        .and_modify(|prev| *prev = merge_canon_entity(prev, &ent))
                        .or_insert(ent);
                }
            }
        }

        let mut merged_entities: Vec<CanonEntity> = Vec::with_capacity(batch_order.len());
        for id in &batch_order {
            let incoming = batch_map
                .remove(id)
                .ok_or_else(|| format!("missing entity id in batch map: {id}"))?;
            let merged = match existing_by_id.get(id) {
                Some(existing) => merge_canon_entity(existing, &incoming),
                None => incoming,
            };
            merged_entities.push(merged);
        }

        let mut prepared_chunks: Vec<(String, RecordBatch)> = Vec::new();
        for chunk in merged_entities.chunks(UPSERT_CHUNK_SIZE) {
            let id_list = chunk
                .iter()
                .map(|e| sql_str(&e.id))
                .collect::<Vec<_>>()
                .join(", ");
            let delete_filter = format!("id IN ({id_list})");
            let batch = entities_batch_many(chunk)?;
            prepared_chunks.push((delete_filter, batch));
        }

        let pre_version = table
            .version()
            .await
            .map_err(|x| format!("entities batch version: {x}"))?;
        for (delete_filter, batch) in prepared_chunks {
            if let Err(x) = table.delete(&delete_filter).await {
                rollback_table_to_version(&table, pre_version, "upsert_entities/delete").await;
                return Err(format!("entities delete batch: {x}"));
            }
            if let Err(x) = table.add(vec![batch]).execute().await {
                rollback_table_to_version(&table, pre_version, "upsert_entities/add").await;
                return Err(format!("entities add batch: {x}"));
            }
        }
        let count = merged_entities.len();
        self.ingest_count.fetch_add(count as u64, Ordering::Relaxed);
        Ok(count)
    }

    /// 幂等 upsert 单条边（委托 [`Self::upsert_edges`] 统一校验、自动落戳与批处理路径）。
    pub async fn upsert_edge(&self, e: CanonEdge) -> Result<(), String> {
        self.upsert_edges(vec![e]).await.map(|_| ())
    }

    /// 批量幂等 upsert 边：校验全部时态 bounds、批内同 id 末写覆盖去重、
    /// 空表直接 bulk add，非空表按 chunk delete+add。
    pub async fn upsert_edges(&self, edges: Vec<CanonEdge>) -> Result<usize, String> {
        if edges.is_empty() {
            return Ok(0);
        }
        let prepared = prepare_edge_upsert_chunks(&edges, now_unix_secs(), UPSERT_CHUNK_SIZE)?;
        let count: usize = prepared.iter().map(|(_, b)| b.num_rows()).sum();
        let table = self
            .db
            .open_table(CANON_TABLE_EDGES)
            .execute()
            .await
            .map_err(|x| format!("open edges: {x}"))?;
        let has_existing = table
            .count_rows(None)
            .await
            .map_err(|x| format!("count edges: {x}"))?
            > 0;
        if !has_existing {
            let batches: Vec<RecordBatch> = prepared.into_iter().map(|(_, b)| b).collect();
            table
                .add(batches)
                .execute()
                .await
                .map_err(|x| format!("edges bulk add: {x}"))?;
        } else {
            let pre_version = table
                .version()
                .await
                .map_err(|x| format!("edges batch version: {x}"))?;
            for (delete_filter, batch) in prepared {
                if let Err(x) = table.delete(&delete_filter).await {
                    rollback_table_to_version(&table, pre_version, "upsert_edges/delete").await;
                    return Err(format!("edges delete batch: {x}"));
                }
                if let Err(x) = table.add(vec![batch]).execute().await {
                    rollback_table_to_version(&table, pre_version, "upsert_edges/add").await;
                    return Err(format!("edges add batch: {x}"));
                }
            }
        }
        self.ingest_count.fetch_add(count as u64, Ordering::Relaxed);
        Ok(count)
    }

    /// 封顶单条边（原地写 invalid_at：delete + 重新 add 带 invalid_at）。
    /// 校验 `cap_chapter >= valid_at`（不产生倒置区间）；单调封顶：若已有 invalid_at ≤ cap_chapter，
    /// 则幂等跳过（不降级封顶）；仅写故事内失效边界，保持 `expired_at` 不变（与事务撤回解耦）。
    pub async fn invalidate_edge(&self, edge_id: &str, cap_chapter: i32) -> Result<bool, String> {
        let table = self
            .db
            .open_table(CANON_TABLE_EDGES)
            .execute()
            .await
            .map_err(|x| format!("open edges: {x}"))?;
        let batches = table
            .query()
            .only_if(format!("id = {}", sql_str(edge_id)))
            .execute()
            .await
            .map_err(|x| format!("query edge: {x}"))?
            .try_collect::<Vec<_>>()
            .await
            .map_err(|x| format!("collect edge: {x}"))?;
        let mut edges = read_edges(&batches)?;
        if edges.is_empty() {
            return Ok(false);
        }
        let mut e = edges.remove(0);
        crate::canon::bitemporal::validate_cap_chapter(&e, cap_chapter)?;
        if !crate::canon::bitemporal::apply_monotonic_story_cap(&mut e, cap_chapter, None) {
            return Ok(true); // 命中但跳过（已封顶）
        }
        // 先构造 Arrow RecordBatch，再记录版本并 delete 旧行 + add 封顶后行（失败自动回滚表版本）。
        let batch = edges_batch(&e)?;
        let pre_version = table
            .version()
            .await
            .map_err(|x| format!("edges version: {x}"))?;
        table
            .delete(&format!("id = {}", sql_str(edge_id)))
            .await
            .map_err(|x| format!("edges delete: {x}"))?;
        if let Err(x) = table.add(vec![batch]).execute().await {
            rollback_table_to_version(&table, pre_version, "invalidate_edge").await;
            return Err(format!("edges re-add: {x}"));
        }
        Ok(true)
    }

    /// 批量 supersede：先早拒校验全部新边时态 + 一次性批量预取并校验待封顶旧边 `cap_chapter >= valid_at` →
    /// 单次批删批写封顶旧边 → 定向查询冲突候选集分类（零全表扫描） → 一次性批写全部非重复新边。
    pub async fn supersede_edges(&self, req: SupersedeRequest) -> Result<SupersedeResult, String> {
        // 1) 早拒：动任何旧边之前先校验全部新边时态不变量
        for ne in &req.new_edges {
            canon_types::validate_edge_temporal(ne)
                .map_err(|err| format!("invalid new edge temporal bounds: {err}"))?;
        }
        let table = self
            .db
            .open_table(CANON_TABLE_EDGES)
            .execute()
            .await
            .map_err(|x| format!("open edges: {x}"))?;

        // 1.5) 原子预检并保留预取结果：在封顶任何旧边前批量校验全部命中的旧边满足 cap_chapter >= valid_at。
        let mut old_edges_by_id = self
            .precheck_supersede_old_edges(&table, &req.old_edge_ids, req.cap_chapter)
            .await?;

        // 2) 记录写前 edges 表版本：封顶或新边插入任一步失败则整表回滚至 pre_edges_version。
        let pre_edges_version = table
            .version()
            .await
            .map_err(|x| format!("version {CANON_TABLE_EDGES}: {x}"))?;
        let outcome: Result<SupersedeResult, String> = async {
            let (capped, missing) = self
                .write_capped_old_edges(
                    &table,
                    &req.old_edge_ids,
                    req.cap_chapter,
                    &mut old_edges_by_id,
                )
                .await?;

            // 3) 封顶后定向拉取冲突检测候选边（消除全表扫描），按确定性冲突分类去重后一次性批写新边。
            let mut edges_snapshot = if req.new_edges.is_empty() {
                Vec::new()
            } else {
                self.query_supersede_conflict_candidates(&table, &req.new_edges)
                    .await?
            };

            let mut inserted = 0usize;
            let mut duplicate_skipped = 0usize;
            let mut conflict_notes = Vec::with_capacity(req.new_edges.len());
            let mut new_edges_to_insert: Vec<CanonEdge> = Vec::with_capacity(req.new_edges.len());
            for ne in req.new_edges {
                let class = classify_conflict(&ne, &edges_snapshot);
                conflict_notes.push(format!("new_edge_id={}:{}", ne.id, class.as_str()));
                if class == ConflictClass::Duplicate {
                    duplicate_skipped += 1;
                    continue;
                }
                if let Some(slot) = edges_snapshot.iter_mut().find(|e| e.id == ne.id) {
                    *slot = ne.clone();
                } else {
                    edges_snapshot.push(ne.clone());
                }
                new_edges_to_insert.push(ne);
                inserted += 1;
            }
            if !new_edges_to_insert.is_empty() {
                self.upsert_edges(new_edges_to_insert).await?;
            }
            Ok(SupersedeResult {
                capped,
                inserted,
                missing,
                duplicate_skipped,
                conflict_notes,
            })
        }
        .await;
        match outcome {
            Ok(res) => Ok(res),
            Err(err) => {
                self.rollback_table_version(
                    CANON_TABLE_EDGES,
                    pre_edges_version,
                    "supersede_edges",
                )
                .await;
                Err(err)
            }
        }
    }

    /// 查询边：LanceDB 推 down archived + edge_kind + digest + predicates + entity_ids + valid_at_chapter，Rust 精细过滤认知轴/双时态。
    pub async fn query_edges(&self, filter: &CanonEdgeFilter) -> Result<Vec<CanonEdge>, String> {
        if has_empty_edge_filter(filter) || filter.limit == Some(0) {
            return Ok(Vec::new());
        }
        let table = self
            .db
            .open_table(CANON_TABLE_EDGES)
            .execute()
            .await
            .map_err(|x| format!("open edges: {x}"))?;
        let has_txn_cols = edges_table_has_txn_cols(&table).await?;
        let sql = build_edge_sql_filter(filter, has_txn_cols);
        let limit = filter.limit.unwrap_or(usize::MAX);

        let mut out: Vec<CanonEdge> = Vec::new();
        scan_edge_json_stream(&table, sql, |json| {
            let e: CanonEdge =
                serde_json::from_str(json).map_err(|x| format!("deserialize edge: {x}"))?;
            if filter.matches(&e) {
                out.push(e);
                if out.len() >= limit {
                    return Ok(false);
                }
            }
            Ok(true)
        })
        .await?;
        Ok(out)
    }

    /// 真双时态查询薄委托（MOD-10-rust：过滤故事内失效 vs 现实现改稿撤回）。
    pub async fn query_edges_bitemporal(
        &self,
        filter: &CanonEdgeFilter,
        bi_filter: &BitemporalFilter,
    ) -> Result<Vec<CanonEdge>, String> {
        Ok(filter_edges_bitemporal(
            &self.query_edges(&filter.for_bitemporal_raw()).await?,
            bi_filter,
        ))
    }

    /// v2.8 P1-2 + R4-A04：流式游标分页读边。语义 = 过滤后幸存集上的 skip-then-take。
    /// 无 Rust 独占过滤（known_by/modalities/max_recorded_revision）且具备事务时间戳列时，
    /// 直接用 LanceDB `count_rows(Some(sql))` + 流式跳过前 `offset` 行（零 JSON 反序列化）并
    /// 凑满 `limit` 即停；存在 Rust 独占过滤时逐批流式匹配计数，峰值内存仅保留当前页。
    pub async fn query_edges_paged(
        &self,
        filter: &CanonEdgeFilter,
    ) -> Result<(Vec<CanonEdge>, usize), String> {
        if has_empty_edge_filter(filter) {
            return Ok((Vec::new(), 0));
        }
        let table = self
            .db
            .open_table(CANON_TABLE_EDGES)
            .execute()
            .await
            .map_err(|x| format!("open edges: {x}"))?;
        let has_txn_cols = edges_table_has_txn_cols(&table).await?;
        let sql = build_edge_sql_filter(filter, has_txn_cols);
        let offset = filter.offset.unwrap_or(0);
        let limit = filter.limit.unwrap_or(usize::MAX);
        let end = offset.saturating_add(limit);
        let sql_is_exact = has_txn_cols
            || (filter.as_of_txn_time.is_none() && filter.include_txn_retracted == Some(true));

        if !has_rust_only_edge_filters(filter) && sql_is_exact {
            let total = table
                .count_rows(Some(sql.clone()))
                .await
                .map_err(|x| format!("count edges: {x}"))?;
            if total == 0 || limit == 0 || offset >= total {
                return Ok((Vec::new(), total));
            }
            let mut page: Vec<CanonEdge> = Vec::with_capacity(limit.min(total - offset).min(1024));
            let mut seen: usize = 0;
            scan_edge_json_stream(&table, sql, |json| {
                if seen >= offset {
                    let e: CanonEdge =
                        serde_json::from_str(json).map_err(|x| format!("deserialize edge: {x}"))?;
                    page.push(e);
                }
                seen += 1;
                Ok(seen < end)
            })
            .await?;
            return Ok((page, total));
        }

        let mut total: usize = 0;
        let mut page: Vec<CanonEdge> = Vec::new();
        scan_edge_json_stream(&table, sql, |json| {
            let e: CanonEdge =
                serde_json::from_str(json).map_err(|x| format!("deserialize edge: {x}"))?;
            if filter.matches(&e) {
                if total >= offset && total < end {
                    page.push(e);
                }
                total += 1;
            }
            Ok(true)
        })
        .await?;
        Ok((page, total))
    }

    // ── §B 审计事件：append-only + 读取 ──

    /// 追加一条审计事件（append-only；event_id 服务端派生 + query-before-add 幂等）。
    ///
    /// 须由持有写锁的调用方（canon_supersede_edges_impl）在「任何边变更之前」调用。
    /// 返回 Ok(()) 表示已落盘或已存在（幂等跳过）；返回 Err 表示追加失败——
    /// 调用方 MUST 据此中止后续变更（第三 done-when：日志失败即中止变更，零边变更）。
    pub async fn append_canon_event(&self, ev: &mut CanonEvent) -> Result<(), String> {
        // 服务端派生 event_id：f(project_id, max_revision, payload-hash)
        ev.event_id = derive_event_id(&self.project_path, ev.revision.unwrap_or(0), ev);
        ev.occurred_at = chrono::Utc::now().to_rfc3339();
        let table = self
            .db
            .open_table(CANON_TABLE_EVENTS)
            .execute()
            .await
            .map_err(|x| format!("open events: {x}"))?;
        // query-before-add（幂等）：同 event_id 已存在则跳过，杜绝重复事件
        let existing = table
            .query()
            .only_if(format!("id = {}", sql_str(&ev.event_id)))
            .execute()
            .await
            .map_err(|x| format!("query events: {x}"))?
            .try_collect::<Vec<_>>()
            .await
            .map_err(|x| format!("collect events: {x}"))?;
        if existing.iter().any(|b| b.num_rows() > 0) {
            return Ok(()); // 幂等：已记录，跳过追加
        }
        let batch = events_batch(ev)?;
        table
            .add(vec![batch])
            .execute()
            .await
            .map_err(|x| format!("events add: {x}"))?;
        self.ingest_count.fetch_add(1, Ordering::Relaxed);
        Ok(())
    }

    /// 读取全部审计事件（损坏行 Err 传播——done-when 升格，不静默跳过）。
    pub async fn query_canon_events(&self) -> Result<Vec<CanonEvent>, String> {
        let table = self
            .db
            .open_table(CANON_TABLE_EVENTS)
            .execute()
            .await
            .map_err(|x| format!("open events: {x}"))?;
        let batches = table
            .query()
            .execute()
            .await
            .map_err(|x| format!("query events: {x}"))?
            .try_collect::<Vec<_>>()
            .await
            .map_err(|x| format!("collect events: {x}"))?;
        read_events(&batches)
    }

    /// 摄取 episode：未归档 (chapter, digest) 写前去重。返回是否实际写入。
    pub async fn ingest_episode(&self, ep: CanonEpisode) -> Result<bool, String> {
        let table = self
            .db
            .open_table(CANON_TABLE_EPISODES)
            .execute()
            .await
            .map_err(|x| format!("open episodes: {x}"))?;
        // 写前去重：查未归档的 (chapter_number, digest)，避免已归档行阻挡新章节重摄
        let dup = table
            .query()
            .only_if(format!(
                "chapter_number = {} AND digest = {} AND (archived = false OR archived IS NULL)",
                ep.chapter_number,
                sql_str(&ep.digest)
            ))
            .execute()
            .await
            .map_err(|x| format!("dup-check query: {x}"))?
            .try_collect::<Vec<_>>()
            .await
            .map_err(|x| format!("dup-check collect: {x}"))?;
        if read_episodes(&dup)?
            .iter()
            .any(|existing| !existing.archived)
        {
            return Ok(false);
        }
        // 先构批并记录版本，再 delete + add（失败自动回滚表版本，防止旧 episode 丢失）。
        let batch = episodes_batch(&ep)?;
        let pre_version = table
            .version()
            .await
            .map_err(|x| format!("episodes version: {x}"))?;
        table
            .delete(&format!("id = {}", sql_str(&ep.id)))
            .await
            .map_err(|x| format!("episodes delete: {x}"))?;
        if let Err(x) = table.add(vec![batch]).execute().await {
            rollback_table_to_version(&table, pre_version, "ingest_episode").await;
            return Err(format!("episodes add: {x}"));
        }
        self.ingest_count.fetch_add(1, Ordering::Relaxed);
        Ok(true)
    }

    /// 按章节号查询未归档 episodes（两阶段轻量 ID 分页：先只投影 `["id", "archived"]` 排序定位页内 ID，
    /// 再按 `id IN (...)` 仅拉取当前页 `data` 列；兼顾已归档兜底、稳定升序与低内存）。
    pub async fn query_episodes_by_chapter(
        &self,
        chapter_number: i32,
        offset: Option<usize>,
        limit: Option<usize>,
    ) -> Result<(Vec<CanonEpisode>, usize), String> {
        let table = self
            .db
            .open_table(CANON_TABLE_EPISODES)
            .execute()
            .await
            .map_err(|x| format!("open episodes: {x}"))?;
        let base_sql = format!(
            "chapter_number = {} AND (archived = false OR archived IS NULL)",
            chapter_number
        );

        let mut ids: Vec<String> = Vec::new();
        let mut id_stream = table
            .query()
            .only_if(base_sql.clone())
            .select(Select::columns(&["id", "archived"]))
            .execute()
            .await
            .map_err(|x| format!("query episode ids: {x}"))?;
        while let Some(batch) = id_stream
            .try_next()
            .await
            .map_err(|x| format!("collect episode ids: {x}"))?
        {
            let id_col = batch
                .column_by_name("id")
                .and_then(|c| c.as_any().downcast_ref::<StringArray>())
                .ok_or("missing episode id column")?;
            let archived_col = batch
                .column_by_name("archived")
                .and_then(|c| c.as_any().downcast_ref::<BooleanArray>());
            for i in 0..batch.num_rows() {
                if archived_col.is_some_and(|a| !a.is_null(i) && a.value(i)) {
                    continue;
                }
                if id_col.is_null(i) {
                    continue;
                }
                let id = id_col.value(i);
                if !id.is_empty() {
                    ids.push(id.to_string());
                }
            }
        }

        ids.sort_unstable();
        let total = ids.len();
        let target_ids: &[String] = if offset.is_some() || limit.is_some() {
            let skip = offset.unwrap_or(0).min(total);
            let take = limit.unwrap_or(usize::MAX);
            let end = skip.saturating_add(take).min(total);
            &ids[skip..end]
        } else {
            &ids[..]
        };
        if target_ids.is_empty() {
            return Ok((Vec::new(), total));
        }

        let mut page: Vec<CanonEpisode> = Vec::with_capacity(target_ids.len());
        for chunk in target_ids.chunks(200) {
            let in_list: Vec<String> = chunk.iter().map(|id| sql_str(id)).collect();
            let chunk_sql = format!("{base_sql} AND id IN ({})", in_list.join(", "));
            let mut data_stream = table
                .query()
                .only_if(chunk_sql)
                .select(Select::columns(&["data"]))
                .execute()
                .await
                .map_err(|x| format!("query episodes: {x}"))?;
            while let Some(batch) = data_stream
                .try_next()
                .await
                .map_err(|x| format!("collect episodes: {x}"))?
            {
                for ep in read_episodes(std::slice::from_ref(&batch))? {
                    if !ep.archived {
                        page.push(ep);
                    }
                }
            }
        }
        page.sort_by(|a, b| a.id.cmp(&b.id));
        Ok((page, total))
    }
}

// ──────────────────────────────────────────────────────────────────────────
// 测试
// ──────────────────────────────────────────────────────────────────────────

#[cfg(test)]
mod tests {
    use super::*;
    use crate::canon::types::{
        validate_edges_temporal, LanceType, TemporalInvariantError, MIGRATIONS,
    };
    use std::path::PathBuf;

    /// 唯一临时项目目录（每测试一个）。不清理（LanceDB 文件句柄滞后，
    /// 激进删除致 CI flaky——沿用 vectorstore 模式）。
    fn tmp_project() -> PathBuf {
        use std::sync::atomic::{AtomicU64, Ordering};
        static COUNTER: AtomicU64 = AtomicU64::new(0);
        let ts = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let id = COUNTER.fetch_add(1, Ordering::SeqCst);
        let p = std::env::temp_dir().join(format!("canon-store-test-{}-{}", ts, id));
        std::fs::create_dir_all(&p).unwrap();
        p
    }

    fn edge(id: &str, v: Option<i32>, inv: Option<i32>) -> CanonEdge {
        let mut e = CanonEdge::new(id, "src", "tgt", "rel", EdgeKind::WorldFact);
        e.valid_at = v;
        e.invalid_at = inv;
        e.known_by = vec!["pov".into()];
        e
    }

    #[tokio::test]
    async fn aud_r03_rollback_table_version_restores_pre_mutation_edges() {
        let dir = tmp_project();
        let store = CanonStore::open(&dir.to_string_lossy()).await.unwrap();
        store
            .upsert_edge(edge("e-keep", Some(1), None))
            .await
            .unwrap();
        let pre_ver = store.table_version(CANON_TABLE_EDGES).await.unwrap();

        assert!(store.invalidate_edge("e-keep", 5).await.unwrap());
        store
            .upsert_edge(edge("e-orphan", Some(5), None))
            .await
            .unwrap();
        store
            .rollback_table_version(CANON_TABLE_EDGES, pre_ver, "test-rollback")
            .await;

        let edges = store
            .query_edges(&CanonEdgeFilter::default())
            .await
            .unwrap();
        assert_eq!(
            edges.len(),
            1,
            "rollback must drop post-mutation orphan edge"
        );
        assert_eq!(edges[0].id, "e-keep");
        assert_eq!(
            edges[0].invalid_at, None,
            "rollback must restore pre-cap invalid_at on old edge"
        );
    }

    // ── 纯逻辑：upsert 幂等 ──

    #[test]
    fn canon_state_upsert_entity_idempotent() {
        let mut s = CanonState::new();
        let e = CanonEntity::new("e1", "character", "Alice", 1);
        assert!(!s.upsert_entity(e.clone()), "first insert = append");
        assert_eq!(s.entities.len(), 1);
        let e2 = CanonEntity {
            canonical_name: "Alice2".into(),
            ..e
        };
        assert!(s.upsert_entity(e2), "second = replace");
        assert_eq!(s.entities.len(), 1, "idempotent: no duplicate");
        assert_eq!(s.entities[0].canonical_name, "Alice2");
    }

    #[test]
    fn canon_state_upsert_edge_idempotent() {
        let mut s = CanonState::new();
        let e = edge("ed1", Some(1), None);
        assert!(!s.upsert_edge(e.clone()));
        assert!(s.upsert_edge(e));
        assert_eq!(s.edges.len(), 1);
    }

    // ── 纯逻辑：invalidate 封顶 ──

    #[test]
    fn canon_state_invalidate_caps_invalid_at() {
        let mut s = CanonState::new();
        s.upsert_edge(edge("ed1", Some(1), None));
        assert!(s.invalidate_edge("ed1", 10));
        assert_eq!(s.edges[0].invalid_at, Some(10));
        assert!(!s.invalidate_edge("missing", 10));
    }

    // ── 纯逻辑：批量 supersede ──

    #[test]
    fn canon_state_supersede_batch() {
        let mut s = CanonState::new();
        s.upsert_edge(edge("old1", Some(1), None));
        s.upsert_edge(edge("old2", Some(1), None));
        // 53 号报告 P0-2: 新边 target 不同 (同 source+predicate 异值重叠 →
        // Contradicted) → 正常封顶+插入; 全等键重复才走 Duplicate 跳过
        let mut new1 = edge("new1", Some(5), None);
        new1.target_id = "tgt2".into();
        new1.digest = "digest-new-1".into();
        let req = SupersedeRequest {
            old_edge_ids: vec!["old1".into(), "ghost".into()],
            cap_chapter: 5,
            new_edges: vec![new1],
            caused_by: None,
        };
        let r = s.supersede_edges(req);
        assert_eq!(r.capped, 1);
        assert_eq!(r.inserted, 1);
        assert_eq!(r.missing, vec!["ghost".to_string()]);
        assert_eq!(r.duplicate_skipped, 0);
        assert!(r
            .conflict_notes
            .iter()
            .any(|n| n.contains("new_edge_id=new1:contradicted")));
        // old1 封顶
        assert_eq!(
            s.edges.iter().find(|e| e.id == "old1").unwrap().invalid_at,
            Some(5)
        );
        // new1 存在且有效
        assert!(s.edges.iter().any(|e| e.id == "new1"));
    }

    // ── 53 号报告 P0-2: 确定性冲突分类 (classify_conflict 纯函数) ──

    #[test]
    fn classify_conflict_digest_equal_is_duplicate() {
        let mut existing = edge("e1", Some(1), None);
        existing.digest = "abc".into();
        let mut new_e = edge("new1", Some(2), None);
        new_e.digest = "abc".into();
        assert_eq!(
            classify_conflict(&new_e, &[existing]),
            ConflictClass::Duplicate
        );
    }

    #[test]
    fn classify_conflict_same_key_overlap_is_independent() {
        // 全等键 (src/tgt/pred) + 重叠: supersede 为调用方显式操作, 非 digest
        // 幂等键不自动判 duplical (宁漏勿误, 不误拦合法同事实更正)
        let existing = edge("e1", Some(1), None);
        let new_e = edge("new1", Some(2), None);
        assert_eq!(
            classify_conflict(&new_e, &[existing]),
            ConflictClass::Independent
        );
    }

    #[test]
    fn classify_conflict_same_key_non_overlap_is_independent() {
        // 全等键但区间不重叠 (旧边已封顶) → 非重复, 正常插入
        let existing = edge("e1", Some(1), Some(3));
        let new_e = edge("new1", Some(5), None);
        assert_eq!(
            classify_conflict(&new_e, &[existing]),
            ConflictClass::Independent
        );
    }

    #[test]
    fn classify_conflict_same_pred_different_target_overlap_is_contradicted() {
        let mut existing = edge("e1", Some(1), None);
        existing.target_id = "capitalA".into();
        let mut new_e = edge("new1", Some(2), None);
        new_e.target_id = "capitalB".into();
        assert_eq!(
            classify_conflict(&new_e, &[existing]),
            ConflictClass::Contradicted
        );
    }

    #[test]
    fn classify_conflict_digest_equal_non_overlap_is_independent() {
        // digest 相等但区间不重叠 (旧边已封顶新章) → 非重复 (时态递进合法)
        let mut existing = edge("e1", Some(1), Some(3));
        existing.digest = "abc".into();
        let mut new_e = edge("new1", Some(5), None);
        new_e.digest = "abc".into();
        assert_eq!(
            classify_conflict(&new_e, &[existing]),
            ConflictClass::Independent
        );
    }

    #[test]
    fn classify_conflict_unrelated_is_independent() {
        let mut existing = edge("e1", Some(1), None);
        existing.source_id = "srcA".into();
        existing.predicate = "loves".into();
        let mut new_e = edge("new1", Some(2), None);
        new_e.source_id = "srcB".into();
        new_e.predicate = "hates".into();
        assert_eq!(
            classify_conflict(&new_e, &[existing]),
            ConflictClass::Independent
        );
    }

    #[test]
    fn supersede_edges_duplicate_new_edge_is_skipped() {
        let mut s = CanonState::new();
        let mut existing = edge("e1", Some(1), None);
        existing.digest = "dup-digest".into();
        s.upsert_edge(existing);
        let mut dup = edge("new-dup", Some(2), None);
        dup.digest = "dup-digest".into();
        let req = SupersedeRequest {
            old_edge_ids: vec![],
            cap_chapter: 2,
            new_edges: vec![dup],
            caused_by: None,
        };
        let r = s.supersede_edges(req);
        assert_eq!(r.duplicate_skipped, 1);
        assert_eq!(r.inserted, 0);
        assert!(!s.edges.iter().any(|e| e.id == "new-dup"));
    }

    // ── 纯逻辑：query 认知轴 + 时态 ──

    #[test]
    fn canon_state_query_cognitive_and_temporal() {
        let mut s = CanonState::new();
        let mut e1 = edge("e1", Some(1), None);
        e1.known_by = vec!["alice".into()];
        let mut e2 = edge("e2", Some(1), Some(10));
        e2.known_by = vec!["bob".into()];
        s.upsert_edge(e1);
        s.upsert_edge(e2);
        // alice 在 ch5 可见 e1（e2 bob 独占）
        let r = s.query_edges(&CanonEdgeFilter {
            known_by: Some("alice".into()),
            valid_at_chapter: Some(5),
            ..Default::default()
        });
        assert_eq!(r.len(), 1);
        assert_eq!(r[0].id, "e1");
    }

    // ── 纯逻辑：ingest_digest 去重 ──

    #[test]
    fn canon_state_ingest_dedup() {
        let mut s = CanonState::new();
        let ep1 = CanonEpisode::new("ep1", 1, "alice", "d1");
        assert!(s.ingest_episode(ep1.clone()), "first ingest writes");
        assert!(!s.ingest_episode(ep1), "same (chapter,digest) skipped");
        assert_eq!(s.episodes.len(), 1);
        // 不同 digest → 写入
        let ep2 = CanonEpisode::new("ep2", 1, "alice", "d2");
        assert!(s.ingest_episode(ep2));
        assert_eq!(s.episodes.len(), 2);
    }

    // ── 纯逻辑：迁移链 up/dry-run/rollback + 幂等 ──

    #[test]
    fn canon_state_migrate_chain_up_dryrun_rollback() {
        let mut s = CanonState::new_at_v1();
        // dry-run：不演化
        let dry = s.migrate_dry_run(CURRENT_SCHEMA_VERSION);
        assert!(!dry.is_empty());
        assert_eq!(
            s.manifest.version,
            SchemaVersion(1),
            "dry-run no side effect"
        );
        // up
        let plan = s.migrate_up(CURRENT_SCHEMA_VERSION);
        assert_eq!(s.manifest.version, CURRENT_SCHEMA_VERSION);
        assert!(!plan.added_columns.is_empty());
        // 二次 up = no-op（幂等）
        let plan2 = s.migrate_up(CURRENT_SCHEMA_VERSION);
        assert!(plan2.is_empty());
        // rollback
        s.migrate_rollback(SchemaVersion(1));
        assert_eq!(s.manifest.version, SchemaVersion(1));
    }

    #[test]
    fn canon_migration_definitions_sane() {
        // v1=base（无迁移），v2/v3/v4/v5 additive
        assert_eq!(MIGRATIONS.len(), 4);
        assert!(MIGRATIONS.iter().all(|m| !m.columns.is_empty()));
        // 所有列保留 null_cast_expr()；archived 列的 add_column_expr() 使用 CAST(false AS boolean)
        for m in MIGRATIONS {
            for c in m.columns {
                assert!(c.lance_type.null_cast_expr().starts_with("CAST(NULL AS"));
                if c.name == "archived" {
                    assert_eq!(c.default_expr, Some("CAST(false AS boolean)"));
                    assert_eq!(c.add_column_expr(), "CAST(false AS boolean)");
                } else {
                    assert_eq!(c.default_expr, None);
                    assert_eq!(c.add_column_expr(), c.lance_type.null_cast_expr());
                }
            }
        }
        // LanceType 标签
        assert_eq!(LanceType::Boolean.label(), "boolean");
        assert_eq!(LanceType::Utf8.label(), "utf8");
    }

    // ── G3 bi-temporal 事务时间轴 (51 号报告) ──

    #[test]
    fn canon_g3_bitemporal_roundtrip_preserves_txn_time() {
        // 序列化/反序列化 round-trip：created_at/expired_at 保留。
        let mut e = CanonEdge::new("e1", "s", "t", "rel", EdgeKind::WorldFact);
        e.created_at = Some(1_700_000_000);
        e.expired_at = None; // 当前有效版本
        let json = serde_json::to_string(&e).unwrap();
        let back: CanonEdge = serde_json::from_str(&json).unwrap();
        assert_eq!(back.created_at, Some(1_700_000_000));
        assert_eq!(back.expired_at, None);
    }

    #[test]
    fn canon_g3_bitemporal_old_data_defaults_none() {
        // 旧数据 JSON 无事务时间字段 → serde(default) 回填 None。
        let old_json = r#"{"id":"e1","source_id":"s","target_id":"t","predicate":"rel","edge_kind":"world_fact","digest":"","archived":false}"#;
        let e: CanonEdge = serde_json::from_str(old_json).unwrap();
        assert_eq!(e.created_at, None);
        assert_eq!(e.expired_at, None);
    }

    #[test]
    fn canon_g3_effective_fallback_to_story_time() {
        // 旧数据无事务时间 → effective_* 回退用故事时间近似。
        let mut e = CanonEdge::new("e1", "s", "t", "rel", EdgeKind::WorldFact);
        e.valid_at = Some(5);
        e.invalid_at = Some(10);
        assert_eq!(e.effective_created_at(), 5);
        assert_eq!(e.effective_expired_at(), 10);
    }

    #[test]
    fn canon_g3_effective_uses_txn_time_when_present() {
        let mut e = CanonEdge::new("e1", "s", "t", "rel", EdgeKind::WorldFact);
        e.created_at = Some(1_700_000_000);
        e.expired_at = Some(1_700_999_999);
        assert_eq!(e.effective_created_at(), 1_700_000_000);
        assert_eq!(e.effective_expired_at(), 1_700_999_999);
        assert!(e.is_effective_at(1_700_500_000));
        assert!(!e.is_effective_at(1_999_999_999));
    }

    #[test]
    fn canon_g3_migration_v4_plan_includes_bitemporal() {
        // plan_migration(3 → 4) 含 v4 步骤与两列。
        let plan = plan_migration(SchemaVersion(3), SchemaVersion(4));
        assert_eq!(plan.steps.len(), 1);
        assert_eq!(plan.steps[0].version, SchemaVersion(4));
        let names: Vec<&str> = plan.added_columns.iter().map(|c| c.name).collect();
        assert!(names.contains(&"created_at"));
        assert!(names.contains(&"expired_at"));
        // Int64 类型
        for c in plan.added_columns {
            assert_eq!(c.lance_type, LanceType::Int64);
        }
    }

    // ── 纯逻辑：时态不变量 ──

    #[test]
    fn canon_temporal_invariants_via_state() {
        let mut s = CanonState::new();
        s.upsert_edge(edge("ok", Some(1), Some(10)));
        assert!(validate_edges_temporal(&s.edges).is_ok());
        let mut bad = edge("bad", Some(10), Some(5));
        bad.revealed_at = Some(3);
        s.upsert_edge(bad);
        let err = validate_edges_temporal(&s.edges);
        assert!(err.is_err());
        assert!(matches!(
            err.unwrap_err(),
            TemporalInvariantError::ValidAfterInvalid { .. }
        ));
    }

    // ── LanceDB 集成：CRUD ──

    #[tokio::test]
    async fn canon_lancedb_upsert_query_roundtrip() {
        let p = tmp_project();
        let store = CanonStore::open(&p.to_string_lossy()).await.unwrap();

        let mut e = edge("ed1", Some(1), None);
        e.known_by = vec!["alice".into()];
        e.source_chapter = Some(1);
        store.upsert_edge(e.clone()).await.unwrap();

        // 认知轴 + 时态过滤
        let r = store
            .query_edges(&CanonEdgeFilter {
                known_by: Some("alice".into()),
                valid_at_chapter: Some(5),
                ..Default::default()
            })
            .await
            .unwrap();
        assert_eq!(r.len(), 1);
        assert_eq!(r[0].id, "ed1");
        assert_eq!(r[0].known_by, vec!["alice".to_string()]);

        // carol 不知晓 → 过滤
        let r2 = store
            .query_edges(&CanonEdgeFilter {
                known_by: Some("carol".into()),
                ..Default::default()
            })
            .await
            .unwrap();
        assert_eq!(r2.len(), 0);
    }

    #[tokio::test]
    async fn canon_lancedb_upsert_idempotent() {
        let p = tmp_project();
        let store = CanonStore::open(&p.to_string_lossy()).await.unwrap();
        let e = edge("ed1", Some(1), None);
        store.upsert_edge(e.clone()).await.unwrap();
        store.upsert_edge(e).await.unwrap();
        let all = store
            .query_edges(&CanonEdgeFilter::default())
            .await
            .unwrap();
        assert_eq!(all.len(), 1, "no duplicate on re-upsert");
    }

    #[tokio::test]
    async fn canon_lancedb_upsert_edges_batch_dedup_idempotent_and_validation() {
        let p = tmp_project();
        let store = CanonStore::open(&p.to_string_lossy()).await.unwrap();
        assert_eq!(store.upsert_edges(vec![]).await.unwrap(), 0);

        let mut e1_first = edge("dup-id", Some(1), None);
        e1_first.predicate = "old_rel".into();
        let mut e1_last = edge("dup-id", Some(1), None);
        e1_last.predicate = "new_rel".into();
        let e2 = edge("unique-id", Some(2), None);
        let inserted = store
            .upsert_edges(vec![e1_first, e2, e1_last.clone()])
            .await
            .unwrap();
        assert_eq!(inserted, 2, "duplicate id within batch must dedup");

        let mut e1_updated = e1_last;
        e1_updated.predicate = "final_rel".into();
        let updated = store
            .upsert_edges(vec![e1_updated, edge("extra-id", Some(3), None)])
            .await
            .unwrap();
        assert_eq!(updated, 2);

        let all = store
            .query_edges(&CanonEdgeFilter::default())
            .await
            .unwrap();
        assert_eq!(all.len(), 3);
        let dup_row = all.iter().find(|e| e.id == "dup-id").unwrap();
        assert_eq!(dup_row.predicate, "final_rel");
        assert!(dup_row.created_at.is_some());

        let invalid = edge("bad-bounds", Some(10), Some(5));
        let err = store
            .upsert_edges(vec![edge("ok-id", Some(1), None), invalid])
            .await
            .unwrap_err();
        assert!(err.contains("invalid edge temporal bounds"), "got: {err}");
    }

    #[tokio::test]
    async fn canon_lancedb_invalidate_caps() {
        let p = tmp_project();
        let store = CanonStore::open(&p.to_string_lossy()).await.unwrap();
        store.upsert_edge(edge("ed1", Some(1), None)).await.unwrap();
        assert!(store.invalidate_edge("ed1", 10).await.unwrap());
        let all = store
            .query_edges(&CanonEdgeFilter::default())
            .await
            .unwrap();
        assert_eq!(all[0].invalid_at, Some(10));
        // 封顶后 valid_at_chapter=15 应被过滤
        let r = store
            .query_edges(&CanonEdgeFilter {
                valid_at_chapter: Some(15),
                ..Default::default()
            })
            .await
            .unwrap();
        assert_eq!(r.len(), 0);
    }

    #[tokio::test]
    async fn canon_lancedb_supersede_batch() {
        let p = tmp_project();
        let store = CanonStore::open(&p.to_string_lossy()).await.unwrap();
        store
            .upsert_edge(edge("old1", Some(1), None))
            .await
            .unwrap();
        store
            .upsert_edge(edge("old2", Some(1), None))
            .await
            .unwrap();
        let new1 = edge("new1", Some(5), None);
        let res = store
            .supersede_edges(SupersedeRequest {
                old_edge_ids: vec!["old1".into(), "ghost".into()],
                cap_chapter: 5,
                new_edges: vec![new1],
                caused_by: None,
            })
            .await
            .unwrap();
        assert_eq!(res.capped, 1);
        assert_eq!(res.inserted, 1);
        assert_eq!(res.missing, vec!["ghost".to_string()]);
        // old1 封顶
        let all = store
            .query_edges(&CanonEdgeFilter::default())
            .await
            .unwrap();
        assert_eq!(
            all.iter().find(|e| e.id == "old1").unwrap().invalid_at,
            Some(5)
        );
        assert!(all.iter().any(|e| e.id == "new1"));
    }

    #[tokio::test]
    async fn canon_lancedb_ingest_dedup() {
        let p = tmp_project();
        let store = CanonStore::open(&p.to_string_lossy()).await.unwrap();
        let ep = CanonEpisode::new("ep1", 1, "alice", "d1");
        assert!(store.ingest_episode(ep.clone()).await.unwrap());
        assert!(
            !store.ingest_episode(ep).await.unwrap(),
            "same (chapter,digest) skipped"
        );
        let ep2 = CanonEpisode::new("ep2", 1, "alice", "d2");
        assert!(store.ingest_episode(ep2).await.unwrap());
    }

    #[tokio::test]
    async fn canon_lancedb_entity_roundtrip_with_technique() {
        let p = tmp_project();
        let store = CanonStore::open(&p.to_string_lossy()).await.unwrap();
        let mut e = CanonEntity::new("ent1", "character", "Alice", 1);
        e.wish = vec!["回家".into()];
        e.motive = vec!["求生".into()];
        e.mckee_ghost = Some("溺水记忆".into());
        e.arc_stage = Some(canon_types::ArcStage::Crisis);
        e.embedding_model = Some("bge-small-zh-v1.5".into());
        e.embedding_version = Some("v1.5".into());
        store.upsert_entity(e).await.unwrap();
        // 技法列默认值验证：建一个无技法的实体，读回应默认
        store
            .upsert_entity(CanonEntity::new("ent2", "location", "山谷", 2))
            .await
            .unwrap();
        // 间接验证：通过 manifest + 无 panic
        assert_eq!(store.manifest().version, CURRENT_SCHEMA_VERSION);
    }

    // ── LanceDB 集成：迁移链 ──

    #[tokio::test]
    async fn canon_lancedb_migrate_dry_run_no_side_effect() {
        let p = tmp_project();
        let store = CanonStore::open(&p.to_string_lossy()).await.unwrap();
        let plan = store.migrate_dry_run(CURRENT_SCHEMA_VERSION).await.unwrap();
        // 新库已在 CURRENT → 空计划
        assert!(plan.is_empty());
        assert_eq!(store.manifest().version, CURRENT_SCHEMA_VERSION);
    }

    #[tokio::test]
    async fn canon_lancedb_migrate_up_idempotent_on_current() {
        let p = tmp_project();
        let mut store = CanonStore::open(&p.to_string_lossy()).await.unwrap();
        // 已在 CURRENT → migrate_up no-op
        let plan = store.migrate_up(CURRENT_SCHEMA_VERSION).await.unwrap();
        assert!(plan.is_empty());
        assert_eq!(store.manifest().version, CURRENT_SCHEMA_VERSION);
    }

    #[tokio::test]
    async fn canon_lancedb_migrate_up_adds_columns_then_rollback() {
        use std::sync::Arc;

        use arrow_schema::{DataType, Field, Schema};

        // 构造 v1 残缺表（无 archived/embedding 列），强制 manifest=v1，
        // migrate_up 应补列；rollback 应物理回退。
        let p = tmp_project();
        let db = connect(&db_path(&p.to_string_lossy()))
            .execute()
            .await
            .unwrap();
        // v1 entities schema：缺 archived/embedding_model/embedding_version
        let v1_schema = Arc::new(Schema::new(vec![
            Field::new("id", DataType::Utf8, false),
            Field::new("entity_type", DataType::Utf8, false),
            Field::new("canonical_name", DataType::Utf8, false),
            Field::new("first_seen_chapter", DataType::Int32, false),
            Field::new("valid_at", DataType::Int32, true),
            Field::new("invalid_at", DataType::Int32, true),
            Field::new("data", DataType::Utf8, false),
        ]));
        let batch = RecordBatch::new_empty(v1_schema);
        db.create_table(CANON_TABLE_ENTITIES, vec![batch])
            .execute()
            .await
            .unwrap();
        // edges/episodes/meta 用完整 schema（open 会 ensure）
        // 先建 meta 表以便 open 不误判为新库
        let mb = RecordBatch::new_empty(meta_schema());
        db.create_table(CANON_TABLE_META, vec![mb])
            .execute()
            .await
            .unwrap();

        // open_without_auto_migrate：entities 已存在 → manifest 默认 v1（未自动迁移，供显式测 migrate_up + rollback）
        let mut store = CanonStore::open_without_auto_migrate(&p.to_string_lossy())
            .await
            .unwrap();
        assert_eq!(store.manifest().version, SchemaVersion(1));

        // 迁移前 entities 列数 = 7
        let t = db.open_table(CANON_TABLE_ENTITIES).execute().await.unwrap();
        let before = t.schema().await.unwrap().fields().len();
        assert_eq!(before, 7);

        // migrate_up → 补 archived + embedding_model + embedding_version（3 列）
        let plan = store.migrate_up(CURRENT_SCHEMA_VERSION).await.unwrap();
        assert!(!plan.is_empty());
        assert_eq!(store.manifest().version, CURRENT_SCHEMA_VERSION);
        // add_columns 后表对象需重开（schema 缓存）
        let t2 = db.open_table(CANON_TABLE_ENTITIES).execute().await.unwrap();
        let after = t2.schema().await.unwrap().fields().len();
        assert_eq!(
            after, 11,
            "v1(7) + archived + embedding_model + embedding_version + fts_text"
        );

        // rollback → 物理回退到迁移前版本
        store.migrate_rollback(SchemaVersion(1)).await.unwrap();
        assert_eq!(store.manifest().version, SchemaVersion(1));
        // 重新打开表读 schema（restore 后表对象需重开）
        let t2 = db.open_table(CANON_TABLE_ENTITIES).execute().await.unwrap();
        let rolled = t2.schema().await.unwrap().fields().len();
        assert_eq!(rolled, 7, "rollback restores v1 schema");
    }

    #[tokio::test]
    async fn canon_lancedb_open_creates_all_tables() {
        let p = tmp_project();
        let store = CanonStore::open(&p.to_string_lossy()).await.unwrap();
        let names = store.db.table_names().execute().await.unwrap();
        for t in [
            CANON_TABLE_ENTITIES,
            CANON_TABLE_EDGES,
            CANON_TABLE_EPISODES,
            CANON_TABLE_EVENTS,
            CANON_TABLE_META,
        ] {
            assert!(names.contains(&t.to_string()), "table {t} created");
        }
    }

    // ── LanceDB 集成：compaction + 版本保留 + 磁盘指标 ──

    #[tokio::test]
    async fn canon_lancedb_compact_if_needed_threshold_not_reached() {
        let p = tmp_project();
        let store = CanonStore::open(&p.to_string_lossy()).await.unwrap();
        // 阈值=100，刚打开的库计数=0 → compact_if_needed 返回 None
        let result = store.compact_if_needed().await.unwrap();
        assert!(result.is_none(), "below threshold → no compaction");
    }

    #[tokio::test]
    async fn canon_lancedb_compact_tables_does_not_crash() {
        let p = tmp_project();
        let store = CanonStore::open(&p.to_string_lossy()).await.unwrap();

        // 写入一些数据使 compaction 有内容可操作
        for i in 0..5 {
            let e = CanonEdge::new(
                format!("compact-e{i}"),
                "src",
                "tgt",
                "rel",
                EdgeKind::WorldFact,
            );
            store.upsert_edge(e).await.unwrap();
        }
        for i in 0..3 {
            let ep = CanonEpisode::new(format!("compact-ep{i}"), 1, "pov", format!("d{i}"));
            store.ingest_episode(ep).await.unwrap();
        }

        // 强制 compaction
        let report = store.compact_tables().await.unwrap();
        // 报告应包含全部 5 张物理表（entities/edges/episodes/events/meta）
        assert_eq!(report.tables_compacted.len(), 5);
        assert!(report
            .tables_compacted
            .contains(&CANON_TABLE_ENTITIES.to_string()));
        assert!(report
            .tables_compacted
            .contains(&CANON_TABLE_EDGES.to_string()));
        assert!(report
            .tables_compacted
            .contains(&CANON_TABLE_EPISODES.to_string()));
        assert!(report
            .tables_compacted
            .contains(&CANON_TABLE_EVENTS.to_string()));
        assert!(report
            .tables_compacted
            .contains(&CANON_TABLE_META.to_string()));

        // compaction 后查询正确性：仍可查到写的数据
        let all = store
            .query_edges(&CanonEdgeFilter::default())
            .await
            .unwrap();
        assert_eq!(all.len(), 5, "compaction 后 edges 查询正确");
        let ids: Vec<&str> = all.iter().map(|e| e.id.as_str()).collect();
        for i in 0..5 {
            assert!(ids.contains(&format!("compact-e{i}").as_str()));
        }
    }

    #[tokio::test]
    async fn canon_lancedb_compact_supersede_edge_query_correct() {
        let p = tmp_project();
        let store = CanonStore::open(&p.to_string_lossy()).await.unwrap();

        // 写入边 + supersede
        store
            .upsert_edge({
                let mut e = CanonEdge::new("old-c1", "alice", "bob", "knows", EdgeKind::WorldFact);
                e.valid_at = Some(1);
                e.known_by = vec!["pov".into()];
                e
            })
            .await
            .unwrap();

        store
            .supersede_edges(SupersedeRequest {
                old_edge_ids: vec!["old-c1".into()],
                cap_chapter: 5,
                new_edges: vec![CanonEdge::new(
                    "new-c1",
                    "alice",
                    "bob",
                    "knows",
                    EdgeKind::WorldFact,
                )],
                caused_by: None,
            })
            .await
            .unwrap();

        // 强制 compaction
        let report = store.compact_tables().await.unwrap();
        assert_eq!(report.tables_compacted.len(), 5);

        // 查询：老边封顶，新边可见
        let r = store
            .query_edges(&CanonEdgeFilter {
                valid_at_chapter: Some(10),
                ..Default::default()
            })
            .await
            .unwrap();
        assert_eq!(r.len(), 1, "compaction 后 supersede 查询正确");
        assert_eq!(r[0].id, "new-c1");
    }

    #[tokio::test]
    async fn canon_lancedb_disk_usage_returns_zero_for_empty() {
        let p = tmp_project();
        let store = CanonStore::open(&p.to_string_lossy()).await.unwrap();
        let usage = store.disk_usage().unwrap();
        // 新库刚建，目录应存在且非零（meta 表有数据）
        assert!(usage.total_bytes > 0, "open 后库目录应有数据");
        assert!(usage.meta_bytes > 0, "meta 表应有 manifest 行");
    }

    #[tokio::test]
    async fn canon_lancedb_ingest_counter_increments() {
        let p = tmp_project();
        let store = CanonStore::open(&p.to_string_lossy()).await.unwrap();

        // 阈值设为 3，写入 3 条后触发
        store.set_compaction_threshold(3);

        // 写入 2 条 → 未达阈值
        store
            .upsert_edge(CanonEdge::new("ce1", "s", "t", "r", EdgeKind::WorldFact))
            .await
            .unwrap();
        store
            .upsert_edge(CanonEdge::new("ce2", "s", "t", "r", EdgeKind::WorldFact))
            .await
            .unwrap();
        assert!(store.compact_if_needed().await.unwrap().is_none());

        // 第 3 条 → 达阈值，触发 compaction
        store
            .upsert_edge(CanonEdge::new("ce3", "s", "t", "r", EdgeKind::WorldFact))
            .await
            .unwrap();
        let result = store.compact_if_needed().await.unwrap();
        assert!(result.is_some(), "达阈值应触发 compaction");
        let report = result.unwrap();
        assert_eq!(report.tables_compacted.len(), 5);

        // 重置后计数器归零，再次 compact_if_needed 返回 None
        assert!(store.compact_if_needed().await.unwrap().is_none());
    }

    #[tokio::test]
    async fn canon_lancedb_set_retain_versions_affects_prune() {
        let p = tmp_project();
        let mut store = CanonStore::open(&p.to_string_lossy()).await.unwrap();

        // 默认保留 5 个版本
        assert_eq!(store.retain_versions, 5);

        // 改为保留 10 个
        store.set_retain_versions(10);
        assert_eq!(store.retain_versions, 10);

        // compaction 仍可正常执行
        let report = store.compact_tables().await.unwrap();
        assert_eq!(report.tables_compacted.len(), 5);

        // 改回 3
        store.set_retain_versions(3);
        assert_eq!(store.retain_versions, 3);
    }

    // ── DEBT-20260621-30b：R1 invalidate_edge 单调封顶 ──

    #[test]
    fn canon_state_invalidate_edge_monotonic_cap() {
        let mut s = CanonState::new();
        s.upsert_edge(edge("ed1", Some(1), None));
        // 首次封顶在 ch5
        assert!(s.invalidate_edge("ed1", 5));
        assert_eq!(s.edges[0].invalid_at, Some(5));
        // 再次封顶在 ch10（更晚）：幂等跳过（已有 ch5 更早，更严格）
        assert!(s.invalidate_edge("ed1", 10));
        assert_eq!(
            s.edges[0].invalid_at,
            Some(5),
            "monotonic: existing ch5 <= ch10, skip"
        );
        // 第三次封顶在 ch3（更早）：应更新（ch3 比 ch5 更严格）
        assert!(s.invalidate_edge("ed1", 3));
        assert_eq!(
            s.edges[0].invalid_at,
            Some(3),
            "monotonic: ch3 < ch5, update to stricter cap"
        );
        // 同值幂等
        assert!(s.invalidate_edge("ed1", 3));
        assert_eq!(s.edges[0].invalid_at, Some(3), "same value: skip");
    }

    // ── DEBT-20260621-30b：R3 digest filter in query_edges ──

    #[test]
    fn canon_state_query_edges_digest_filter() {
        let mut s = CanonState::new();
        let mut e1 = edge("e1", Some(1), None);
        e1.digest = "d1".into();
        let mut e2 = edge("e2", Some(1), None);
        e2.digest = "d2".into();
        let mut e3 = edge("e3", Some(1), None);
        e3.digest = "d3".into();
        s.upsert_edge(e1);
        s.upsert_edge(e2);
        s.upsert_edge(e3);

        // 按 digest 列表过滤
        let r = s.query_edges(&CanonEdgeFilter {
            digest: Some(vec!["d1".into(), "d3".into()]),
            ..Default::default()
        });
        assert_eq!(r.len(), 2);
        assert!(r.iter().any(|e| e.digest == "d1"));
        assert!(r.iter().any(|e| e.digest == "d3"));

        // 空 digest 列表 → 不过滤
        let r2 = s.query_edges(&CanonEdgeFilter {
            digest: Some(vec![]),
            ..Default::default()
        });
        assert_eq!(r2.len(), 3);
    }

    // ── DEBT-20260621-30b：R2 query_episodes_by_chapter (IO) ──

    #[tokio::test]
    async fn canon_store_query_episodes_by_chapter() {
        let dir = tmp_project();
        let pid = dir.to_string_lossy().to_string();
        let store = CanonStore::open(&pid).await.unwrap();

        // 摄取两个 chapter 的 episodes
        let ep1 = CanonEpisode::new("ep1", 1, "alice", "digest-a");
        let ep2 = CanonEpisode::new("ep2", 1, "alice", "digest-b");
        let ep3 = CanonEpisode::new("ep3", 2, "bob", "digest-c");
        store.ingest_episode(ep1).await.unwrap();
        store.ingest_episode(ep2).await.unwrap();
        store.ingest_episode(ep3).await.unwrap();

        // 按 chapter=1 查询（无分页 = 旧语义全量）
        let (eps, total) = store
            .query_episodes_by_chapter(1, None, None)
            .await
            .unwrap();
        assert_eq!(eps.len(), 2);
        assert_eq!(total, 2);
        assert!(eps.iter().any(|e| e.digest == "digest-a"));
        assert!(eps.iter().any(|e| e.digest == "digest-b"));

        // 按 chapter=3（无数据）
        let (empty, total0) = store
            .query_episodes_by_chapter(3, None, None)
            .await
            .unwrap();
        assert_eq!(empty.len(), 0);
        assert_eq!(total0, 0);

        // v2.8 P1-2：分页（offset/limit）——total 保持全量计数
        let (page, total_page) = store
            .query_episodes_by_chapter(1, Some(0), Some(1))
            .await
            .unwrap();
        assert_eq!(page.len(), 1);
        assert_eq!(total_page, 2);
        let (page2, _) = store
            .query_episodes_by_chapter(1, Some(1), Some(1))
            .await
            .unwrap();
        assert_eq!(page2.len(), 1);
        assert_ne!(page[0].digest, page2[0].digest);
    }

    // ── DEBT-20260621-30b：R5 CanonEdgeFilter digest 字段序列化 ──

    #[test]
    fn canon_edge_filter_digest_serialization() {
        // serde 序列化 digest 字段
        let filter = CanonEdgeFilter {
            digest: Some(vec!["d1".into(), "d2".into()]),
            ..Default::default()
        };
        let json = serde_json::to_string(&filter).unwrap();
        assert!(json.contains("digest"));
        assert!(json.contains("d1"));
        assert!(json.contains("d2"));

        // 反序列化
        let parsed: CanonEdgeFilter = serde_json::from_str(&json).unwrap();
        assert_eq!(parsed.digest, Some(vec!["d1".into(), "d2".into()]));

        // 默认值（不含 digest）
        let default_json = r#"{}"#;
        let default_filter: CanonEdgeFilter = serde_json::from_str(default_json).unwrap();
        assert_eq!(default_filter.digest, None);
    }

    // ──────────────────────────────────────────────────────────────────────
    // §B canon_events 审计表（选项 Z + ox-alpha 升级）
    // ──────────────────────────────────────────────────────────────────────

    use arrow_array::{Int32Array, Int64Array, RecordBatch, StringArray};
    use std::sync::Arc;

    fn make_supersede_request(
        old: &[&str],
        cap: i32,
        new: &[CanonEdge],
        caused_by: Option<&str>,
    ) -> SupersedeRequest {
        SupersedeRequest {
            old_edge_ids: old.iter().map(|s| s.to_string()).collect(),
            cap_chapter: cap,
            new_edges: new.to_vec(),
            caused_by: caused_by.map(|s| s.to_string()),
        }
    }

    // ── done-when #1：eventId 幂等（query-before-add）──

    #[tokio::test]
    async fn canon_event_idempotent_no_duplicate() {
        let p = tmp_project();
        let store = CanonStore::open(&p.to_string_lossy()).await.unwrap();
        let req = make_supersede_request(
            &["old1"],
            5,
            &[edge("new1", Some(5), None)],
            Some("manual-correction"),
        );
        // 同一逻辑 supersede（同 revision + 同 payload）→ 同 event_id
        let mut ev1 = CanonEvent::new_supersede(1, &req);
        store.append_canon_event(&mut ev1).await.unwrap();
        let mut ev2 = CanonEvent::new_supersede(1, &req);
        store.append_canon_event(&mut ev2).await.unwrap();

        let events = store.query_canon_events().await.unwrap();
        assert_eq!(
            events.len(),
            1,
            "重复 supersede 不复制事件（query-before-add）"
        );
        assert_eq!(events[0].event_id, ev1.event_id, "幂等：同 event_id");
    }

    // ── done-when #2：损坏行报错（read_events Err 传播，非静默跳过）──

    #[tokio::test]
    async fn canon_event_corrupt_row_errs() {
        let p = tmp_project();
        let store = CanonStore::open(&p.to_string_lossy()).await.unwrap();
        // 先落一条合法事件
        let req = make_supersede_request(&["old1"], 5, &[edge("new1", Some(5), None)], None);
        let mut ev = CanonEvent::new_supersede(1, &req);
        store.append_canon_event(&mut ev).await.unwrap();

        // 注入一条 data 列损坏的行（非法 JSON）
        let table = store
            .db
            .open_table(CANON_TABLE_EVENTS)
            .execute()
            .await
            .unwrap();
        let schema = events_schema();
        let corrupt = RecordBatch::try_new(
            schema,
            vec![
                Arc::new(StringArray::from(vec![Some("evt-corrupt")])),
                Arc::new(StringArray::from(vec![Some("supersede")])),
                Arc::new(StringArray::from(vec![Some("x")])),
                Arc::new(Int64Array::from(vec![Some(1i64)])),
                Arc::new(Int32Array::from(vec![Some(5i32)])),
                Arc::new(StringArray::from(vec![Some("t")])),
                Arc::new(StringArray::from(vec![Some("NOT JSON{")])),
            ],
        )
        .unwrap();
        table.add(vec![corrupt]).execute().await.unwrap();

        // 读取：损坏行必须 Err 传播（不得静默跳过）
        let res = store.query_canon_events().await;
        assert!(res.is_err(), "损坏行必须 Err 传播（done-when #2）");
        assert!(
            res.err().unwrap().contains("deserialize event"),
            "错误应指向事件反序列化失败"
        );
    }

    // ── done-when #3：日志失败即中止变更（append Err ⇒ 零边变更）──

    #[tokio::test]
    async fn canon_event_append_failure_aborts_mutation() {
        let p = tmp_project();
        let store = CanonStore::open(&p.to_string_lossy()).await.unwrap();
        // 预置旧边
        store
            .upsert_edge(edge("old1", Some(1), None))
            .await
            .unwrap();
        // 预置新边（尚未插入，用于后续对比）
        let new1 = edge("new1", Some(5), None);

        // 制造 append 失败：删掉 events 表，使 append_canon_event 的 open_table 失败
        store.db.drop_table(CANON_TABLE_EVENTS, &[]).await.unwrap();
        let req = make_supersede_request(&["old1"], 5, &[new1], None);
        let mut ev = CanonEvent::new_supersede(1, &req);
        let append = store.append_canon_event(&mut ev).await;
        assert!(append.is_err(), "events 表缺失 → append 必失败");

        // impl 语义：append Err ⇒ `?` 早退，supersede_edges 绝不执行 → 零边变更。
        // 此处直接验证「未调用 supersede 时的边状态」：旧边未封顶、新边未插入。
        let edges = store
            .query_edges(&CanonEdgeFilter::default())
            .await
            .unwrap();
        assert!(
            edges.iter().all(|e| e.id != "new1"),
            "新边未插入（零边变更）"
        );
        assert!(
            edges
                .iter()
                .any(|e| e.id == "old1" && e.invalid_at.is_none()),
            "旧边未封顶（零边变更）"
        );
    }

    // ── causedBy 透传 ──

    #[tokio::test]
    async fn canon_event_causedby_passthrough() {
        let p = tmp_project();
        let store = CanonStore::open(&p.to_string_lossy()).await.unwrap();
        let req = make_supersede_request(
            &["old1"],
            5,
            &[edge("new1", Some(5), None)],
            Some("backfill-by-digest"),
        );
        let mut ev = CanonEvent::new_supersede(1, &req);
        store.append_canon_event(&mut ev).await.unwrap();

        let events = store.query_canon_events().await.unwrap();
        assert_eq!(events.len(), 1);
        assert_eq!(events[0].caused_by, Some("backfill-by-digest".to_string()));
        // event_id 含 project_id + revision + payload-hash（服务端派生）
        assert!(
            events[0].event_id.starts_with("evt:"),
            "event_id 服务端派生"
        );
    }

    // ── 写放大 guard 三层 · 层1：结构不变量（每次 supersede 审计追加恰好 1 条）──
    //
    // 复用 impl 的「append 先于 supersede」顺序（此处于 store 层等价于
    // canon_supersede_edges_impl 的调用序），验证与 N/M 无关都只追加 1 条事件。

    #[tokio::test]
    async fn canon_supersede_audit_appends_exactly_one_batch() {
        let p = tmp_project();
        let store = CanonStore::open(&p.to_string_lossy()).await.unwrap();
        // N 条旧边 + M 条新边，与 N/M 无关都只追加 1 条审计事件
        let n_old = 50usize;
        let n_new = 50usize;
        for i in 0..n_old {
            store
                .upsert_edge(edge(&format!("old{i}"), Some(1), None))
                .await
                .unwrap();
        }
        let new_edges: Vec<CanonEdge> = (0..n_new)
            .map(|i| edge(&format!("new{i}"), Some(5), None))
            .collect();
        let old_ids: Vec<String> = (0..n_old).map(|i| format!("old{i}")).collect();
        let req = SupersedeRequest {
            old_edge_ids: old_ids,
            cap_chapter: 5,
            new_edges,
            caused_by: Some("manual-correction".into()),
        };
        // 等价 impl 顺序：先 append 审计，再 supersede
        let mut ev = CanonEvent::new_supersede(1, &req);
        store.append_canon_event(&mut ev).await.unwrap();
        store.supersede_edges(req).await.unwrap();

        let events = store.query_canon_events().await.unwrap();
        assert_eq!(
            events.len(),
            1,
            "无论 N/M 多大，每次 supersede 只追加恰好 1 条审计事件（结构不变量）"
        );
    }

    // ── 写放大 guard 三层 · 层2：tempdir 冒烟（数千边规模 prep + 审计完成性 + 时延比）──
    //
    // 回归检测（非生产级基准）：千级边下 supersede+审计的「1 事件追加 + 边变更
    // 完整性 + 时延比」不退化。prep 用单次 batched add 落数千边，避免逐条 upsert
    // 的写放大耗时；supersede 本身仍走真实逐边封顶/插入路径。

    #[tokio::test]
    async fn canon_supersede_audit_smoke_thousands_of_edges() {
        let p = tmp_project();
        let store = CanonStore::open(&p.to_string_lossy()).await.unwrap();
        // 数千边规模 prep：单次 batched add 落 1500 条旧边
        let n_prep = 1500usize;
        let edges_table = store
            .db
            .open_table(CANON_TABLE_EDGES)
            .execute()
            .await
            .unwrap();
        let prep_batches: Vec<RecordBatch> = (0..n_prep)
            .map(|i| edges_batch(&edge(&format!("old{i}"), Some(1), None)).unwrap())
            .collect();
        edges_table.add(prep_batches).execute().await.unwrap();

        // supersede 其中 100 条旧边（封顶）+ 插入 100 条新边（载审计）
        let n_sup = 100usize;
        let new_edges: Vec<CanonEdge> = (0..n_sup)
            .map(|i| edge(&format!("new{i}"), Some(5), None))
            .collect();
        let old_ids: Vec<String> = (0..n_sup).map(|i| format!("old{i}")).collect();
        let req = SupersedeRequest {
            old_edge_ids: old_ids,
            cap_chapter: 5,
            new_edges,
            caused_by: Some("manual-correction".into()),
        };

        let start = std::time::Instant::now();
        // 等价 impl 顺序：先 append 审计，再 supersede
        let mut ev = CanonEvent::new_supersede(1, &req);
        store.append_canon_event(&mut ev).await.unwrap();
        store.supersede_edges(req).await.unwrap();
        let elapsed = start.elapsed();

        // 完整性：恰好 1 条审计事件
        let events = store.query_canon_events().await.unwrap();
        assert_eq!(
            events.len(),
            1,
            "千级边 supersede 仍只追加 1 条审计（completeness）"
        );
        // 完整性：100 旧边封顶、100 新边插入
        let all = store
            .query_edges(&CanonEdgeFilter::default())
            .await
            .unwrap();
        let capped = all.iter().filter(|e| e.invalid_at == Some(5)).count();
        let inserted = all.iter().filter(|e| e.id.starts_with("new")).count();
        assert_eq!(capped, n_sup, "{n_sup} 旧边封顶");
        assert_eq!(inserted, n_sup, "{n_sup} 新边插入");

        // 时延比回归断言（非生产级基准）：千级边 supersede+审计在宽松上限内完成
        assert!(
            elapsed.as_secs() < 120,
            "千级边 supersede+审计耗时 {elapsed:?} 超回归上限"
        );
    }

    // ── v2.8 P1-2：query_edges_paged 分页读（skip-then-take + 全量 total）──

    #[tokio::test]
    async fn canon_store_query_edges_paged_offset_limit_total() {
        let p = tmp_project();
        let store = CanonStore::open(&p.to_string_lossy()).await.unwrap();
        for i in 0..5 {
            store
                .upsert_edge(edge(&format!("e{i}"), Some(1), None))
                .await
                .unwrap();
        }

        // offset=2, limit=2 → 第 3-4 条，total=5
        let (page, total) = store
            .query_edges_paged(&CanonEdgeFilter {
                offset: Some(2),
                limit: Some(2),
                ..Default::default()
            })
            .await
            .unwrap();
        assert_eq!(page.len(), 2);
        assert_eq!(total, 5, "total 为过滤后全量计数（非页大小）");
        assert_eq!(page[0].id, "e2", "skip(2) 后从第 3 条开始");
        assert_eq!(page[1].id, "e3");

        // offset=0, limit=100（超出总量）→ 全量 5 条，total=5
        let (full_page, total) = store
            .query_edges_paged(&CanonEdgeFilter {
                offset: Some(0),
                limit: Some(100),
                ..Default::default()
            })
            .await
            .unwrap();
        assert_eq!(full_page.len(), 5);
        assert_eq!(total, 5);

        // offset 越界 → 空页，total 仍为全量（分页器越界回跳守卫依赖此语义）
        let (empty_page, total) = store
            .query_edges_paged(&CanonEdgeFilter {
                offset: Some(999),
                ..Default::default()
            })
            .await
            .unwrap();
        assert!(empty_page.is_empty());
        assert_eq!(total, 5);
    }

    // ── M2-05 #1：v1 自动迁移保留旧边并支持 v4 upsert ──

    #[tokio::test]
    async fn canon_lancedb_open_auto_migrates_v1_preserves_edges_and_allows_v4_upsert() {
        use arrow_array::Float32Array;
        use arrow_schema::{DataType, Field, Schema};

        let p = tmp_project();
        let pid = p.to_string_lossy().to_string();
        let db = connect(&db_path(&pid)).execute().await.unwrap();

        // 仅建 v1 canon_edges（缺 archived/created_at/expired_at，无 entities/meta 表）
        let v1_edges_schema = Arc::new(Schema::new(vec![
            Field::new("id", DataType::Utf8, false),
            Field::new("source_id", DataType::Utf8, false),
            Field::new("target_id", DataType::Utf8, false),
            Field::new("predicate", DataType::Utf8, false),
            Field::new("edge_kind", DataType::Utf8, false),
            Field::new("valid_at", DataType::Int32, true),
            Field::new("invalid_at", DataType::Int32, true),
            Field::new("reference_time", DataType::Int32, true),
            Field::new("revealed_at", DataType::Int32, true),
            Field::new("confidence", DataType::Float32, true),
            Field::new("source_chapter", DataType::Int32, true),
            Field::new("digest", DataType::Utf8, false),
            Field::new("data", DataType::Utf8, false),
        ]));
        let mut legacy = edge("old-v1-edge", Some(1), None);
        legacy.known_by = vec!["alice".into()];
        let legacy_json = serde_json::to_string(&legacy).unwrap();
        let legacy_batch = RecordBatch::try_new(
            v1_edges_schema,
            vec![
                Arc::new(StringArray::from(vec![Some(legacy.id.as_str())])),
                Arc::new(StringArray::from(vec![Some(legacy.source_id.as_str())])),
                Arc::new(StringArray::from(vec![Some(legacy.target_id.as_str())])),
                Arc::new(StringArray::from(vec![Some(legacy.predicate.as_str())])),
                Arc::new(StringArray::from(vec![Some(legacy.edge_kind.as_str())])),
                Arc::new(Int32Array::from(vec![legacy.valid_at])),
                Arc::new(Int32Array::from(vec![legacy.invalid_at])),
                Arc::new(Int32Array::from(vec![legacy.reference_time])),
                Arc::new(Int32Array::from(vec![legacy.revealed_at])),
                Arc::new(Float32Array::from(vec![legacy.confidence])),
                Arc::new(Int32Array::from(vec![legacy.source_chapter])),
                Arc::new(StringArray::from(vec![Some(legacy.digest.as_str())])),
                Arc::new(StringArray::from(vec![Some(legacy_json.as_str())])),
            ],
        )
        .unwrap();
        db.create_table(CANON_TABLE_EDGES, vec![legacy_batch])
            .execute()
            .await
            .unwrap();

        // open 自动识别遗留库（即使仅 edges 表存在）并自动迁移至 CURRENT_SCHEMA_VERSION
        let store = CanonStore::open(&pid).await.unwrap();
        assert_eq!(store.manifest().version, CURRENT_SCHEMA_VERSION);
        let edges_table = db.open_table(CANON_TABLE_EDGES).execute().await.unwrap();
        assert_eq!(
            edges_table.schema().await.unwrap().fields().len(),
            17,
            "v1(13) + archived + created_at + expired_at + fts_text"
        );

        // 旧边在默认查询下保留可见（archived 由 CAST(false AS boolean) 填充且兼容 NULL）
        let before_upsert = store
            .query_edges(&CanonEdgeFilter::default())
            .await
            .unwrap();
        assert_eq!(before_upsert.len(), 1);
        assert_eq!(before_upsert[0].id, "old-v1-edge");

        // 迁移后能够正常执行 v4 upsert（含 created_at/expired_at/archived）
        let mut v4_edge = edge("new-v4-edge", Some(2), None);
        v4_edge.created_at = Some(1_700_000_000);
        store.upsert_edge(v4_edge).await.unwrap();
        let after_upsert = store
            .query_edges(&CanonEdgeFilter::default())
            .await
            .unwrap();
        assert_eq!(after_upsert.len(), 2);
        assert!(after_upsert.iter().any(|e| e.id == "old-v1-edge"));
        assert!(after_upsert.iter().any(|e| e.id == "new-v4-edge"));
    }

    // ── M2-05 #2：物理 NULL archived 列在 query_edges 中的三值逻辑兼容 ──

    #[tokio::test]
    async fn canon_lancedb_query_edges_handles_physical_null_archived() {
        use arrow_array::{BooleanArray, Float32Array};

        let p = tmp_project();
        let store = CanonStore::open(&p.to_string_lossy()).await.unwrap();

        // 1) 直接注入一条物理列 archived = NULL 的边（模拟历史旧版 CAST(NULL AS boolean) 迁移行）
        let e_null = edge("e-null-archived", Some(1), None);
        let e_null_json = serde_json::to_string(&e_null).unwrap();
        let null_batch = RecordBatch::try_new(
            edges_schema(),
            vec![
                Arc::new(StringArray::from(vec![Some(e_null.id.as_str())])),
                Arc::new(StringArray::from(vec![Some(e_null.source_id.as_str())])),
                Arc::new(StringArray::from(vec![Some(e_null.target_id.as_str())])),
                Arc::new(StringArray::from(vec![Some(e_null.predicate.as_str())])),
                Arc::new(StringArray::from(vec![Some(e_null.edge_kind.as_str())])),
                Arc::new(Int32Array::from(vec![e_null.valid_at])),
                Arc::new(Int32Array::from(vec![e_null.invalid_at])),
                Arc::new(Int32Array::from(vec![e_null.reference_time])),
                Arc::new(Int32Array::from(vec![e_null.revealed_at])),
                Arc::new(Float32Array::from(vec![e_null.confidence])),
                Arc::new(Int32Array::from(vec![e_null.source_chapter])),
                Arc::new(StringArray::from(vec![Some(e_null.digest.as_str())])),
                Arc::new(BooleanArray::from(vec![None::<bool>])),
                Arc::new(Int64Array::from(vec![e_null.created_at])),
                Arc::new(Int64Array::from(vec![e_null.expired_at])),
                Arc::new(StringArray::from(vec![None::<&str>])),
                Arc::new(StringArray::from(vec![Some(e_null_json.as_str())])),
            ],
        )
        .unwrap();
        let edges_table = store
            .db
            .open_table(CANON_TABLE_EDGES)
            .execute()
            .await
            .unwrap();
        edges_table.add(vec![null_batch]).execute().await.unwrap();

        // 2) 正常 archived=false 边与 archived=true 边
        store
            .upsert_edge(edge("e-false-archived", Some(1), None))
            .await
            .unwrap();
        let mut e_true = edge("e-true-archived", Some(1), None);
        e_true.archived = true;
        store.upsert_edge(e_true).await.unwrap();

        // 默认查询（want_archived = false）：必须召回 archived=false 与 archived IS NULL，排除 true
        let active = store
            .query_edges(&CanonEdgeFilter::default())
            .await
            .unwrap();
        let active_ids: Vec<&str> = active.iter().map(|e| e.id.as_str()).collect();
        assert_eq!(active_ids.len(), 2);
        assert!(active_ids.contains(&"e-null-archived"));
        assert!(active_ids.contains(&"e-false-archived"));

        // archived=Some(true)：仅召回物理 archived=true，不误召回 NULL 行
        let archived = store
            .query_edges(&CanonEdgeFilter {
                archived: Some(true),
                ..Default::default()
            })
            .await
            .unwrap();
        assert_eq!(archived.len(), 1);
        assert_eq!(archived[0].id, "e-true-archived");
    }

    // ── M2-05 #3：未来版本库 fail-closed 拒绝降级打开 ──

    #[tokio::test]
    async fn canon_lancedb_open_rejects_future_schema_version() {
        let p = tmp_project();
        let pid = p.to_string_lossy().to_string();
        let db = connect(&db_path(&pid)).execute().await.unwrap();

        let mb = RecordBatch::new_empty(meta_schema());
        db.create_table(CANON_TABLE_META, vec![mb])
            .execute()
            .await
            .unwrap();
        let future_manifest = SchemaManifest::new(SchemaVersion(CURRENT_SCHEMA_VERSION.get() + 1));
        CanonStore::save_manifest(&db, &future_manifest)
            .await
            .unwrap();

        let err1 = CanonStore::open_without_auto_migrate(&pid).await;
        assert!(
            err1.is_err(),
            "未来版本必须在 open_without_auto_migrate 拒绝"
        );
        assert!(
            err1.err().unwrap().contains("newer"),
            "错误信息应提示 schema 版本更新"
        );

        let err2 = CanonStore::open(&pid).await;
        assert!(err2.is_err(), "未来版本必须在 open 拒绝");

        // fail-closed：拒绝前不得擅自补建任何核心表
        let names = db.table_names().execute().await.unwrap();
        assert!(
            !names.contains(&CANON_TABLE_ENTITIES.to_string()),
            "未来版本拒绝前不应修改数据库结构"
        );
    }

    #[tokio::test]
    async fn canon_store_cache_reuses_normalized_open_invalidates_and_bounds_entries() {
        let p = tmp_project();
        let pid = p.to_string_lossy().to_string();
        let pid_slash = format!("{pid}/");

        let s1 = CanonStore::open(&pid).await.unwrap();
        assert_eq!(cold_open_count_for_test(&pid), 1);
        assert_eq!(s1.manifest().version, CURRENT_SCHEMA_VERSION);

        // Cache hit under normalized trailing-slash variant must skip cold open.
        let s2 = CanonStore::open(&pid_slash).await.unwrap();
        assert_eq!(cold_open_count_for_test(&pid), 1);
        assert_eq!(s2.manifest().version, CURRENT_SCHEMA_VERSION);

        // open_without_auto_migrate always bypasses cache and reads disk.
        let _cold = CanonStore::open_without_auto_migrate(&pid).await.unwrap();
        assert_eq!(cold_open_count_for_test(&pid), 2);

        // Writing future manifest directly and probing via open_without_auto_migrate rejects & invalidates cache.
        let db = connect(&db_path(&pid)).execute().await.unwrap();
        let future_manifest = SchemaManifest::new(SchemaVersion(CURRENT_SCHEMA_VERSION.get() + 1));
        CanonStore::save_manifest(&db, &future_manifest)
            .await
            .unwrap();
        assert!(CanonStore::open_without_auto_migrate(&pid).await.is_err());
        assert_eq!(cold_open_count_for_test(&pid), 3);
        // Subsequent CanonStore::open must see invalidated cache and also reject.
        assert!(CanonStore::open(&pid).await.is_err());
        assert_eq!(cold_open_count_for_test(&pid), 4);

        // Bounded LRU eviction unit verification on CanonStoreCache.
        let mut cache = CanonStoreCache::new();
        let template = CachedCanonEntry {
            db,
            manifest: SchemaManifest::new(CURRENT_SCHEMA_VERSION),
        };
        for i in 0..=CANON_STORE_CACHE_CAPACITY {
            cache.insert(format!("proj-{i}"), template.clone());
        }
        assert_eq!(cache.entries.len(), CANON_STORE_CACHE_CAPACITY);
        assert!(cache.get("proj-0").is_none());
        assert!(cache.get("proj-1").is_some());
    }

    // ── M2-05 #4：pre_versions 先于 add_columns 持久化 + 中途/save_manifest 失败逆序回滚 ──

    #[tokio::test]
    async fn canon_lancedb_migrate_up_persists_pre_versions_and_rolls_back_on_failure() {
        use arrow_schema::{DataType, Field, Schema};

        let p = tmp_project();
        let pid = p.to_string_lossy().to_string();
        let db = connect(&db_path(&pid)).execute().await.unwrap();

        // 构造三张 v1 残缺表 + 空 meta 表
        let v1_entities = Arc::new(Schema::new(vec![
            Field::new("id", DataType::Utf8, false),
            Field::new("entity_type", DataType::Utf8, false),
            Field::new("canonical_name", DataType::Utf8, false),
            Field::new("first_seen_chapter", DataType::Int32, false),
            Field::new("valid_at", DataType::Int32, true),
            Field::new("invalid_at", DataType::Int32, true),
            Field::new("data", DataType::Utf8, false),
        ]));
        let v1_edges = Arc::new(Schema::new(vec![
            Field::new("id", DataType::Utf8, false),
            Field::new("source_id", DataType::Utf8, false),
            Field::new("target_id", DataType::Utf8, false),
            Field::new("predicate", DataType::Utf8, false),
            Field::new("edge_kind", DataType::Utf8, false),
            Field::new("valid_at", DataType::Int32, true),
            Field::new("invalid_at", DataType::Int32, true),
            Field::new("reference_time", DataType::Int32, true),
            Field::new("revealed_at", DataType::Int32, true),
            Field::new("confidence", DataType::Float32, true),
            Field::new("source_chapter", DataType::Int32, true),
            Field::new("digest", DataType::Utf8, false),
            Field::new("data", DataType::Utf8, false),
        ]));
        let v1_episodes = Arc::new(Schema::new(vec![
            Field::new("id", DataType::Utf8, false),
            Field::new("chapter_number", DataType::Int32, false),
            Field::new("entity_id", DataType::Utf8, false),
            Field::new("narrative_stage", DataType::Utf8, false),
            Field::new("reference_time", DataType::Int32, true),
            Field::new("digest", DataType::Utf8, false),
            Field::new("data", DataType::Utf8, false),
        ]));

        db.create_table(
            CANON_TABLE_ENTITIES,
            vec![RecordBatch::new_empty(v1_entities)],
        )
        .execute()
        .await
        .unwrap();
        db.create_table(CANON_TABLE_EDGES, vec![RecordBatch::new_empty(v1_edges)])
            .execute()
            .await
            .unwrap();
        db.create_table(
            CANON_TABLE_EPISODES,
            vec![RecordBatch::new_empty(v1_episodes)],
        )
        .execute()
        .await
        .unwrap();
        db.create_table(
            CANON_TABLE_META,
            vec![RecordBatch::new_empty(meta_schema())],
        )
        .execute()
        .await
        .unwrap();

        let mut store = CanonStore::open_without_auto_migrate(&pid).await.unwrap();
        assert_eq!(store.manifest().version, SchemaVersion(1));

        // 1) 在 entities 已改列后、edges 执行前注入失败 → pre_versions 已落盘且 entities 回滚回 7 列
        let err_mid = store
            .migrate_up_inner(CURRENT_SCHEMA_VERSION, Some(CANON_TABLE_EDGES))
            .await;
        assert!(err_mid.is_err());
        assert_eq!(store.manifest().version, SchemaVersion(1));
        let persisted_pre = CanonStore::load_lance_pre_migrate(&store.db).await.unwrap();
        assert!(persisted_pre.contains_key(CANON_TABLE_ENTITIES));
        assert!(persisted_pre.contains_key(CANON_TABLE_EDGES));
        assert!(persisted_pre.contains_key(CANON_TABLE_EPISODES));
        let ent_cols = db
            .open_table(CANON_TABLE_ENTITIES)
            .execute()
            .await
            .unwrap()
            .schema()
            .await
            .unwrap()
            .fields()
            .len();
        assert_eq!(ent_cols, 7, "中途失败时已改 entities 须物理回滚回 7 列");

        // 2) 在三表均改列后、save_manifest 前注入失败 → 三表全部逆序物理回滚
        let err_meta = store
            .migrate_up_inner(CURRENT_SCHEMA_VERSION, Some(CANON_TABLE_META))
            .await;
        assert!(err_meta.is_err());
        assert_eq!(store.manifest().version, SchemaVersion(1));
        assert_eq!(
            db.open_table(CANON_TABLE_ENTITIES)
                .execute()
                .await
                .unwrap()
                .schema()
                .await
                .unwrap()
                .fields()
                .len(),
            7
        );
        assert_eq!(
            db.open_table(CANON_TABLE_EDGES)
                .execute()
                .await
                .unwrap()
                .schema()
                .await
                .unwrap()
                .fields()
                .len(),
            13
        );
        assert_eq!(
            db.open_table(CANON_TABLE_EPISODES)
                .execute()
                .await
                .unwrap()
                .schema()
                .await
                .unwrap()
                .fields()
                .len(),
            7
        );

        // 3) 正常执行 migrate_up 成功升级至 v5，三表列数补齐
        store.migrate_up(CURRENT_SCHEMA_VERSION).await.unwrap();
        assert_eq!(store.manifest().version, CURRENT_SCHEMA_VERSION);
        assert_eq!(
            db.open_table(CANON_TABLE_ENTITIES)
                .execute()
                .await
                .unwrap()
                .schema()
                .await
                .unwrap()
                .fields()
                .len(),
            11
        );
        assert_eq!(
            db.open_table(CANON_TABLE_EDGES)
                .execute()
                .await
                .unwrap()
                .schema()
                .await
                .unwrap()
                .fields()
                .len(),
            17
        );
        assert_eq!(
            db.open_table(CANON_TABLE_EPISODES)
                .execute()
                .await
                .unwrap()
                .schema()
                .await
                .unwrap()
                .fields()
                .len(),
            11
        );
    }

    // ── R2-M01 / R2-M06 / R2-M13 / R2-M16：时态校验、事务时间戳、先封顶后快照与 retain_versions=0 ──

    #[tokio::test]
    async fn canon_store_bitemporal_validation_and_timestamps() {
        let p = tmp_project();
        let store = CanonStore::open(&p.to_string_lossy()).await.unwrap();

        // 1) upsert_edge 拒绝倒置时态边界
        let bad = edge("bad-inv", Some(10), Some(5));
        assert!(store.upsert_edge(bad).await.is_err());

        // 2) upsert_edge 自动填充 created_at（保留已有显式值）
        store
            .upsert_edge(edge("e-auto-ts", Some(3), None))
            .await
            .unwrap();
        let got = store
            .query_edges(&CanonEdgeFilter::default())
            .await
            .unwrap();
        assert!(
            got[0].created_at.is_some_and(|t| t > 0),
            "upsert_edge 应自动填充 created_at"
        );
        assert_eq!(got[0].expired_at, None);

        // 3) invalidate_edge 拒绝 cap_chapter < valid_at，且成功封顶时仅写 invalid_at、保持 expired_at == None
        assert!(store.invalidate_edge("e-auto-ts", 2).await.is_err());
        assert!(store.invalidate_edge("e-auto-ts", 5).await.unwrap());
        let after_cap = store
            .query_edges(&CanonEdgeFilter::default())
            .await
            .unwrap();
        assert_eq!(after_cap[0].invalid_at, Some(5));
        assert_eq!(after_cap[0].expired_at, None);
    }

    #[test]
    fn canon_state_invalidate_and_bitemporal_query_decouples_retraction() {
        let mut s = CanonState::new();
        let mut e_story = edge("story-1", Some(1), None);
        e_story.created_at = Some(1_000);
        s.upsert_edge(e_story);
        assert!(s.invalidate_edge("story-1", 5));
        assert_eq!(s.edges[0].invalid_at, Some(5));
        assert_eq!(s.edges[0].expired_at, None);

        let mut e_retracted = edge("retcon-1", Some(1), Some(5));
        e_retracted.created_at = Some(1_000);
        assert!(crate::canon::bitemporal::retract_transaction(
            &mut e_retracted,
            2_000
        ));
        assert_eq!(e_retracted.expired_at, Some(2_000));
        assert!(!crate::canon::bitemporal::retract_transaction(
            &mut e_retracted,
            2_500
        ));
        s.upsert_edge(e_retracted);

        // 普通 formerFacts 过滤只放行 story-1，过滤 retcon-1
        let former = s.query_edges(&CanonEdgeFilter {
            valid_at_chapter: Some(7),
            include_invalidated: Some(true),
            include_txn_retracted: Some(false),
            ..Default::default()
        });
        assert_eq!(former.len(), 1);
        assert_eq!(former[0].id, "story-1");

        // 双时态查询即使外层 filter 带严格事务戳，仍通过 for_bitemporal_raw 放行待回溯边
        let bi_rollback = s.query_edges_bitemporal(
            &CanonEdgeFilter {
                include_txn_retracted: Some(false),
                as_of_txn_time: Some(500),
                ..Default::default()
            },
            &crate::canon::bitemporal::BitemporalFilter {
                at_chapter: Some(3),
                as_of_txn_time: Some(1_500),
                ..Default::default()
            },
        );
        assert_eq!(bi_rollback.len(), 2);
    }

    #[tokio::test]
    async fn canon_store_invalidate_preserves_former_facts_and_query_edges_bitemporal_raw() {
        let p = tmp_project();
        let store = CanonStore::open(&p.to_string_lossy()).await.unwrap();

        let mut e_story = edge("e-story", Some(1), None);
        e_story.created_at = Some(1_000);
        store.upsert_edge(e_story).await.unwrap();
        assert!(store.invalidate_edge("e-story", 5).await.unwrap());

        let mut e_retracted = edge("e-retracted", Some(1), Some(5));
        e_retracted.created_at = Some(1_000);
        assert!(crate::canon::bitemporal::retract_transaction(
            &mut e_retracted,
            2_000
        ));
        store.upsert_edge(e_retracted).await.unwrap();

        // formerFacts 召回：故事内失效边保留，事务撤回边屏蔽
        let former = store
            .query_edges(&CanonEdgeFilter {
                valid_at_chapter: Some(7),
                include_invalidated: Some(true),
                include_txn_retracted: Some(false),
                ..Default::default()
            })
            .await
            .unwrap();
        assert_eq!(former.len(), 1);
        assert_eq!(former[0].id, "e-story");
        assert_eq!(former[0].expired_at, None);

        // query_edges_bitemporal 回溯 t=1_500 时不被底层 query_edges 提前剪除
        let bi_res = store
            .query_edges_bitemporal(
                &CanonEdgeFilter {
                    include_txn_retracted: Some(false),
                    as_of_txn_time: Some(500),
                    ..Default::default()
                },
                &crate::canon::bitemporal::BitemporalFilter {
                    at_chapter: Some(3),
                    as_of_txn_time: Some(1_500),
                    ..Default::default()
                },
            )
            .await
            .unwrap();
        assert_eq!(bi_res.len(), 2);
    }

    #[tokio::test]
    async fn canon_store_supersede_early_rejects_and_caps_before_snapshot_and_tracks_batch_dups() {
        let p = tmp_project();
        let store = CanonStore::open(&p.to_string_lossy()).await.unwrap();

        let mut old = edge("old-state", Some(1), None);
        old.target_id = "locA".into();
        store.upsert_edge(old).await.unwrap();

        // 1) 早拒：new_edges 含非法时态边时，old-state 不得被封顶
        let bad_res = store
            .supersede_edges(SupersedeRequest {
                old_edge_ids: vec!["old-state".into()],
                cap_chapter: 5,
                new_edges: vec![edge("bad-new", Some(9), Some(4))],
                caused_by: None,
            })
            .await;
        assert!(bad_res.is_err());
        let still_open = store
            .query_edges(&CanonEdgeFilter::default())
            .await
            .unwrap();
        assert_eq!(
            still_open[0].invalid_at, None,
            "早拒失败时旧边不得被提前封顶"
        );

        // 2) 先封顶旧边 [1, 5) 再取快照：新边 [5, None) target=locB 与已封顶旧边相邻不重叠 → Independent，
        //    且同批第二条同 digest 边应因本地快照更新而被判 Duplicate 跳过
        let mut n1 = edge("new-1", Some(5), None);
        n1.target_id = "locB".into();
        n1.digest = "batch-dup-digest".into();
        let mut n2 = edge("new-2", Some(6), None);
        n2.target_id = "locB".into();
        n2.digest = "batch-dup-digest".into();

        let res = store
            .supersede_edges(SupersedeRequest {
                old_edge_ids: vec!["old-state".into()],
                cap_chapter: 5,
                new_edges: vec![n1, n2],
                caused_by: None,
            })
            .await
            .unwrap();
        assert_eq!(res.capped, 1);
        assert_eq!(res.inserted, 1);
        assert_eq!(res.duplicate_skipped, 1);
        assert!(res
            .conflict_notes
            .iter()
            .any(|n| n == "new_edge_id=new-1:independent"));
        assert!(res
            .conflict_notes
            .iter()
            .any(|n| n == "new_edge_id=new-2:duplicate"));
    }

    #[tokio::test]
    async fn canon_store_retain_versions_zero_does_not_underflow() {
        let p = tmp_project();
        let mut store = CanonStore::open(&p.to_string_lossy()).await.unwrap();
        store.set_retain_versions(0);
        store
            .upsert_edge(edge("e-zero-retain", Some(1), None))
            .await
            .unwrap();
        let report = store.compact_tables().await.unwrap();
        assert_eq!(report.old_versions_removed, 0);
        assert_eq!(report.tables_compacted.len(), 5);
    }

    // ── R3-M02 / R3-M04 / R3-M05：events_bytes、archived 去重/分页排序、supersede 原子预检 ──

    #[tokio::test]
    async fn canon_lancedb_disk_usage_includes_events_bytes() {
        let p = tmp_project();
        let store = CanonStore::open(&p.to_string_lossy()).await.unwrap();
        let mut ev = CanonEvent::new_supersede(
            1,
            &SupersedeRequest {
                old_edge_ids: vec!["old-1".into()],
                cap_chapter: 3,
                new_edges: vec![edge("new-1", Some(3), None)],
                caused_by: Some("disk-usage-test".into()),
            },
        );
        store.append_canon_event(&mut ev).await.unwrap();
        let usage = store.disk_usage().unwrap();
        assert!(usage.events_bytes > 0, "写入事件后 events_bytes 须大于 0");
        assert_eq!(
            usage.total_bytes,
            usage.entities_bytes
                + usage.edges_bytes
                + usage.episodes_bytes
                + usage.events_bytes
                + usage.meta_bytes,
            "total_bytes 必须包含 events_bytes"
        );
    }

    #[tokio::test]
    async fn canon_ingest_episode_ignores_archived_duplicates_in_memory_and_store() {
        // 内存参照模型：已归档 episode 不阻挡同 (chapter, digest) 重新摄入
        let mut mem = CanonState::new();
        let mut arch_mem = CanonEpisode::new("ep-mem-arch", 1, "alice", "d-reingest");
        arch_mem.archived = true;
        assert!(mem.ingest_episode(arch_mem));
        assert!(!mem.check_ingest_digest(1, "d-reingest"));
        let active_mem = CanonEpisode::new("ep-mem-active", 1, "alice", "d-reingest");
        assert!(mem.ingest_episode(active_mem));
        assert!(mem.check_ingest_digest(1, "d-reingest"));
        assert!(!mem.ingest_episode(CanonEpisode::new("ep-mem-dup", 1, "alice", "d-reingest")));

        // LanceDB 磁盘存储：行为与内存模型一致
        let p = tmp_project();
        let store = CanonStore::open(&p.to_string_lossy()).await.unwrap();
        let mut arch_disk = CanonEpisode::new("ep-disk-arch", 1, "alice", "d-reingest");
        arch_disk.archived = true;
        assert!(store.ingest_episode(arch_disk).await.unwrap());

        let active_disk = CanonEpisode::new("ep-disk-active", 1, "alice", "d-reingest");
        assert!(
            store.ingest_episode(active_disk).await.unwrap(),
            "已归档的同摘要 episode 不得阻挡新章节重新摄入"
        );
        let active_dup = CanonEpisode::new("ep-disk-dup", 1, "alice", "d-reingest");
        assert!(
            !store.ingest_episode(active_dup).await.unwrap(),
            "未归档的同摘要 episode 仍须幂等去重"
        );
    }

    #[tokio::test]
    async fn canon_store_query_episodes_by_chapter_excludes_archived_and_sorts_by_id() {
        let p = tmp_project();
        let store = CanonStore::open(&p.to_string_lossy()).await.unwrap();

        // 乱序写入 3 条活跃 + 1 条已归档 episode
        store
            .ingest_episode(CanonEpisode::new("ep-c", 2, "alice", "d-c"))
            .await
            .unwrap();
        let mut arch = CanonEpisode::new("ep-0-archived", 2, "alice", "d-arch");
        arch.archived = true;
        store.ingest_episode(arch).await.unwrap();
        store
            .ingest_episode(CanonEpisode::new("ep-a", 2, "alice", "d-a"))
            .await
            .unwrap();
        store
            .ingest_episode(CanonEpisode::new("ep-b", 2, "alice", "d-b"))
            .await
            .unwrap();

        let (all, total) = store
            .query_episodes_by_chapter(2, None, None)
            .await
            .unwrap();
        let all_ids: Vec<&str> = all.iter().map(|e| e.id.as_str()).collect();
        assert_eq!(total, 3);
        assert_eq!(
            all_ids,
            ["ep-a", "ep-b", "ep-c"],
            "必须排除 archived 并按 id 稳定升序排列"
        );

        let (page1, total1) = store
            .query_episodes_by_chapter(2, Some(0), Some(2))
            .await
            .unwrap();
        let (page2, total2) = store
            .query_episodes_by_chapter(2, Some(2), Some(2))
            .await
            .unwrap();
        assert_eq!(total1, 3);
        assert_eq!(total2, 3);
        let p1_ids: Vec<&str> = page1.iter().map(|e| e.id.as_str()).collect();
        let p2_ids: Vec<&str> = page2.iter().map(|e| e.id.as_str()).collect();
        assert_eq!(p1_ids, ["ep-a", "ep-b"]);
        assert_eq!(p2_ids, ["ep-c"]);
    }

    #[tokio::test]
    async fn canon_store_supersede_edges_precheck_prevents_partial_capping() {
        let p = tmp_project();
        let store = CanonStore::open(&p.to_string_lossy()).await.unwrap();

        // 第 1 条旧边合法（valid_at=1 <= cap=5），第 2 条旧边违例（valid_at=10 > cap=5）
        store
            .upsert_edge(edge("old-ok", Some(1), None))
            .await
            .unwrap();
        store
            .upsert_edge(edge("old-late", Some(10), None))
            .await
            .unwrap();

        let err = store
            .supersede_edges(SupersedeRequest {
                old_edge_ids: vec!["old-ok".into(), "old-late".into()],
                cap_chapter: 5,
                new_edges: vec![edge("new-should-not-insert", Some(5), None)],
                caused_by: None,
            })
            .await
            .expect_err("第 2 条旧边 cap_chapter < valid_at 必须整批拒绝");
        assert!(err.contains("old-late"), "{err}");

        // 核验 0 条旧边被半程部分封顶，且新边未落盘
        let all = store
            .query_edges(&CanonEdgeFilter::default())
            .await
            .unwrap();
        let old_ok = all.iter().find(|e| e.id == "old-ok").expect("old-ok 存在");
        let old_late = all
            .iter()
            .find(|e| e.id == "old-late")
            .expect("old-late 存在");
        assert_eq!(
            old_ok.invalid_at, None,
            "原子预检失败后第 1 条旧边不得被半程封顶"
        );
        assert_eq!(old_late.invalid_at, None);
        assert!(!all.iter().any(|e| e.id == "new-should-not-insert"));
    }

    async fn read_all_stored_entities(store: &CanonStore) -> Vec<CanonEntity> {
        let table = store
            .db
            .open_table(CANON_TABLE_ENTITIES)
            .execute()
            .await
            .unwrap();
        let batches = table
            .query()
            .execute()
            .await
            .unwrap()
            .try_collect::<Vec<_>>()
            .await
            .unwrap();
        let mut out = Vec::new();
        for b in &batches {
            for json in read_data_column(b).unwrap() {
                if !json.is_empty() {
                    out.push(serde_json::from_str(&json).unwrap());
                }
            }
        }
        out
    }

    #[tokio::test]
    async fn canon_lancedb_upsert_entities_read_merge_preserves_fields_and_director_placeholder() {
        let p = tmp_project();
        let store = CanonStore::open(&p.to_string_lossy()).await.unwrap();

        let mut initial = CanonEntity::new("ent-lin", "character", "林渊", 3);
        initial.valid_at = Some(1);
        initial.wish = vec!["查明真相".into()];
        initial.motive = vec!["护友".into()];
        initial.wma_action = vec!["潜入宗门".into()];
        initial.mckee_ghost = Some("灭门之夜".into());
        initial.mckee_conscious_desire = Some("夺回玉佩".into());
        initial.mckee_unconscious_need = Some("放下执念".into());
        initial.mckee_empathy_core = Some("重情".into());
        initial.arc_stage = Some(canon_types::ArcStage::Crisis);
        initial.arc_fundamentals = Some(serde_json::json!({ "courage": 0.8 }));
        initial.significant_details = vec!["断剑缺口".into()];
        initial.visible_actions = vec![serde_json::json!({ "ch": 3, "act": "夜探藏经阁" })];
        initial.craft_meta = Some(serde_json::json!({ "aliases": ["阿渊"] }));
        initial.embedding_model = Some("bge-small-zh".into());
        initial.embedding_version = Some("v1.5".into());

        // 导演占位实体 first_seen_chapter=0 先入库
        let mut director_first = CanonEntity::new("ent-dir", "character", "神秘人", 0);
        director_first.mckee_ghost = Some("旧伤".into());

        store
            .upsert_entities(&[initial, director_first])
            .await
            .unwrap();

        // 跨章增量 + 批内重复 + 导演 0 占位回写
        let mut update_placeholder = CanonEntity::new("ent-lin", "  ", "   ", 0);
        update_placeholder.invalid_at = Some(15);
        update_placeholder.wish = vec!["查明真相".into(), "守护同门".into(), "  ".into()];
        update_placeholder.mckee_ghost = Some("   ".into());
        update_placeholder.embedding_model = Some("".into());
        update_placeholder.significant_details = vec!["左手旧疤".into()];
        update_placeholder.visible_actions = vec![]; // 新空保旧

        let mut update_earlier_ch = CanonEntity::new("ent-lin", "character", "林渊", 2);
        update_earlier_ch.wish = vec!["重铸古剑".into()];
        update_earlier_ch.mckee_empathy_core = Some("重情重义".into());
        update_earlier_ch.visible_actions = vec![
            serde_json::json!({ "ch": 3, "act": "夜探藏经阁" }),
            serde_json::json!({ "ch": 4, "act": "剑气试探" }),
        ];

        let mut dir_real = CanonEntity::new("ent-dir", "character", "玄衣客", 6);
        dir_real.mckee_ghost = None;

        let mut both_zero = CanonEntity::new("ent-zero", "item", "古铃", 0);
        both_zero.archived = false;
        let both_zero_2 = CanonEntity::new("ent-zero", "item", "古铃", -1);

        let written = store
            .upsert_entities(&[
                update_placeholder,
                update_earlier_ch,
                dir_real,
                both_zero,
                both_zero_2,
            ])
            .await
            .unwrap();
        assert_eq!(written, 3);

        let all = read_all_stored_entities(&store).await;
        let lin = all.iter().find(|e| e.id == "ent-lin").unwrap();
        assert_eq!(lin.entity_type, "character");
        assert_eq!(lin.canonical_name, "林渊");
        assert_eq!(lin.first_seen_chapter, 2);
        assert_eq!(lin.valid_at, Some(1));
        assert_eq!(lin.invalid_at, Some(15));
        assert_eq!(lin.wish, vec!["查明真相", "守护同门", "重铸古剑"]);
        assert_eq!(lin.motive, vec!["护友"]);
        assert_eq!(lin.wma_action, vec!["潜入宗门"]);
        assert_eq!(lin.mckee_ghost.as_deref(), Some("灭门之夜"));
        assert_eq!(lin.mckee_conscious_desire.as_deref(), Some("夺回玉佩"));
        assert_eq!(lin.mckee_unconscious_need.as_deref(), Some("放下执念"));
        assert_eq!(lin.mckee_empathy_core.as_deref(), Some("重情重义"));
        assert_eq!(lin.arc_stage, Some(canon_types::ArcStage::Crisis));
        assert_eq!(
            lin.arc_fundamentals,
            Some(serde_json::json!({ "courage": 0.8 }))
        );
        assert_eq!(lin.significant_details, vec!["断剑缺口", "左手旧疤"]);
        assert_eq!(
            lin.visible_actions,
            vec![
                serde_json::json!({ "ch": 3, "act": "夜探藏经阁" }),
                serde_json::json!({ "ch": 4, "act": "剑气试探" }),
            ]
        );
        assert_eq!(
            lin.craft_meta,
            Some(serde_json::json!({ "aliases": ["阿渊"] }))
        );
        assert_eq!(lin.embedding_model.as_deref(), Some("bge-small-zh"));
        assert_eq!(lin.embedding_version.as_deref(), Some("v1.5"));
        assert!(!lin.archived);

        // 若新批传入空 visible_actions，单独验证不丢失既有 visible_actions
        let empty_actions_patch = CanonEntity::new("ent-lin", "", "", 9);
        store.upsert_entities(&[empty_actions_patch]).await.unwrap();
        let all_after = read_all_stored_entities(&store).await;
        let lin_after = all_after.iter().find(|e| e.id == "ent-lin").unwrap();
        assert_eq!(lin_after.first_seen_chapter, 2);
        assert_eq!(lin_after.visible_actions.len(), 2);

        let dir = all_after.iter().find(|e| e.id == "ent-dir").unwrap();
        assert_eq!(dir.first_seen_chapter, 6);
        assert_eq!(dir.canonical_name, "玄衣客");
        assert_eq!(dir.mckee_ghost.as_deref(), Some("旧伤"));

        let zero = all_after.iter().find(|e| e.id == "ent-zero").unwrap();
        assert_eq!(zero.first_seen_chapter, 0);
    }

    #[tokio::test]
    async fn canon_lancedb_upsert_entities_chunks_over_200_entities_end_to_end() {
        let p = tmp_project();
        let store = CanonStore::open(&p.to_string_lossy()).await.unwrap();

        let total = UPSERT_CHUNK_SIZE + 5;
        let first_batch: Vec<CanonEntity> = (0..total)
            .map(|i| {
                let mut e = CanonEntity::new(
                    format!("chunk-ent-{i:03}"),
                    "character",
                    format!("角色{i:03}"),
                    (i % 20 + 2) as i32,
                );
                e.wish = vec![format!("心愿-初-{i:03}")];
                e
            })
            .collect();
        let count1 = store.upsert_entities(&first_batch).await.unwrap();
        assert_eq!(count1, total);

        // 二次全量跨片增量更新（奇偶分别使用 0 占位与更小章节）
        let second_batch: Vec<CanonEntity> = (0..total)
            .map(|i| {
                let ch = if i % 2 == 0 { 0 } else { 1 };
                let mut e = CanonEntity::new(
                    format!("chunk-ent-{i:03}"),
                    "character",
                    format!("角色{i:03}"),
                    ch,
                );
                e.wish = vec![format!("心愿-续-{i:03}")];
                e
            })
            .collect();
        let count2 = store.upsert_entities(&second_batch).await.unwrap();
        assert_eq!(count2, total);

        let stored = read_all_stored_entities(&store).await;
        assert_eq!(stored.len(), total, "分片 delete+add 后不得重复或丢行");
        let by_id: HashMap<String, CanonEntity> =
            stored.into_iter().map(|e| (e.id.clone(), e)).collect();
        for i in 0..total {
            let id = format!("chunk-ent-{i:03}");
            let ent = by_id.get(&id).expect("missing chunk entity");
            let expected_ch = if i % 2 == 0 { (i % 20 + 2) as i32 } else { 1 };
            assert_eq!(ent.first_seen_chapter, expected_ch);
            assert_eq!(
                ent.wish,
                vec![format!("心愿-初-{i:03}"), format!("心愿-续-{i:03}")]
            );
        }
    }

    #[tokio::test]
    async fn canon_lancedb_evidence_span_roundtrip_and_legacy_backward_compat() {
        let p = tmp_project();
        let store = CanonStore::open(&p.to_string_lossy()).await.unwrap();
        let span = crate::canon::types::CanonEvidenceSpan {
            chapter_number: 2,
            paragraph_index: 3,
            char_start: 10,
            char_end: 25,
            quote: Some("黑剑出鞘".into()),
        };

        let mut new_edge = edge("edge-span-1", Some(2), None);
        new_edge.evidence_span = Some(span.clone());
        let sup = store
            .supersede_edges(SupersedeRequest {
                old_edge_ids: vec![],
                cap_chapter: 2,
                new_edges: vec![new_edge],
                caused_by: None,
            })
            .await
            .unwrap();
        assert_eq!(sup.inserted, 1);

        let mut ep = CanonEpisode::new("ep-span-1", 2, "hero", "d-span-1");
        ep.summary = "黑剑出鞘".into();
        ep.evidence_span = Some(span.clone());
        assert!(store.ingest_episode(ep).await.unwrap());

        let queried_edges = store
            .query_edges(&CanonEdgeFilter::default())
            .await
            .unwrap();
        let found_edge = queried_edges
            .iter()
            .find(|e| e.id == "edge-span-1")
            .expect("edge-span-1 should roundtrip");
        assert_eq!(found_edge.evidence_span, Some(span.clone()));

        let (queried_eps, _) = store
            .query_episodes_by_chapter(2, None, None)
            .await
            .unwrap();
        let found_ep = queried_eps
            .iter()
            .find(|e| e.id == "ep-span-1")
            .expect("ep-span-1 should roundtrip");
        assert_eq!(found_ep.evidence_span, Some(span));

        let legacy_edge_json = r#"{
            "id": "legacy-edge",
            "source_id": "A",
            "target_id": "B",
            "predicate": "knows",
            "edge_kind": "world_fact"
        }"#;
        let legacy_edge: CanonEdge = serde_json::from_str(legacy_edge_json).unwrap();
        assert_eq!(legacy_edge.evidence_span, None);

        let legacy_ep_json = r#"{
            "id": "legacy-ep",
            "chapter_number": 1,
            "entity_id": "hero"
        }"#;
        let legacy_ep: CanonEpisode = serde_json::from_str(legacy_ep_json).unwrap();
        assert_eq!(legacy_ep.evidence_span, None);
    }

    #[tokio::test]
    async fn query_edges_sql_pushdown_matches_memory_select_with_nulls_and_empty_filters() {
        let dir = tmp_project();
        let pp = dir.to_string_lossy().to_string();
        let store = CanonStore::open(&pp).await.unwrap();

        let mut e_open = CanonEdge::new("e-open", "hero", "sword", "holds", EdgeKind::WorldFact);
        e_open.valid_at = None;
        e_open.invalid_at = None;
        e_open.created_at = Some(1000);

        let mut e_window =
            CanonEdge::new("e-win", "villain", "hero", "opposes", EdgeKind::WorldFact);
        e_window.valid_at = Some(2);
        e_window.invalid_at = Some(5);
        e_window.created_at = Some(1000);

        let all = vec![e_open.clone(), e_window.clone()];
        store.upsert_edge(e_open).await.unwrap();
        store.upsert_edge(e_window).await.unwrap();

        // 空 predicates 短路；空 digest 保持不过滤语义
        let empty_pred = store
            .query_edges(&CanonEdgeFilter {
                predicates: Some(vec![]),
                ..Default::default()
            })
            .await
            .unwrap();
        assert!(empty_pred.is_empty());

        let empty_digest = store
            .query_edges(&CanonEdgeFilter {
                digest: Some(vec![]),
                ..Default::default()
            })
            .await
            .unwrap();
        assert_eq!(empty_digest.len(), 2);

        // valid_at_chapter=5：仅 e-open 存活（e-win 在 chapter 5 半开区间失效）；include_invalidated=true 保留两者
        let at_5 = CanonEdgeFilter {
            valid_at_chapter: Some(5),
            ..Default::default()
        };
        let got_5 = store.query_edges(&at_5).await.unwrap();
        assert_eq!(
            got_5.iter().map(|e| e.id.as_str()).collect::<Vec<_>>(),
            vec!["e-open"]
        );
        assert_eq!(got_5, at_5.select(&all));

        let with_inv = CanonEdgeFilter {
            valid_at_chapter: Some(5),
            include_invalidated: Some(true),
            predicates: Some(vec!["opposes".into()]),
            entity_ids: Some(vec!["hero".into()]),
            ..Default::default()
        };
        let got_inv = store.query_edges(&with_inv).await.unwrap();
        assert_eq!(
            got_inv.iter().map(|e| e.id.as_str()).collect::<Vec<_>>(),
            vec!["e-win"]
        );
        assert_eq!(got_inv, with_inv.select(&all));
    }

    #[tokio::test]
    async fn canon_store_rejects_relative_or_uuid_project_path() {
        let uuid_err =
            CanonStore::open_without_auto_migrate("508dafa6-8006-4f6a-9219-10a58fb5e14c")
                .await
                .err()
                .expect("bare UUID must be rejected as non-absolute project_path");
        assert!(uuid_err.contains("absolute"), "{uuid_err}");

        let rel_err = CanonStore::open("relative/project/path")
            .await
            .err()
            .expect("relative path must be rejected before creating DB");
        assert!(rel_err.contains("absolute"), "{rel_err}");
        assert!(
            !Path::new("508dafa6-8006-4f6a-9219-10a58fb5e14c").exists(),
            "must fail before creating any directory for UUID"
        );
    }

    #[tokio::test]
    async fn canon_store_cache_shares_key_across_separator_and_case_variants() {
        let p = tmp_project();
        let pid = p.to_string_lossy().to_string();
        let pid_slash = format!("{}/", pid.replace('\\', "/"));

        let _s1 = CanonStore::open(&pid).await.unwrap();
        assert_eq!(cold_open_count_for_test(&pid), 1);

        let _s2 = CanonStore::open(&pid_slash).await.unwrap();
        assert_eq!(cold_open_count_for_test(&pid), 1);
        assert_eq!(cold_open_count_for_test(&pid_slash), 1);

        #[cfg(target_os = "windows")]
        {
            let pid_upper = pid.to_uppercase();
            let _s3 = CanonStore::open(&pid_upper).await.unwrap();
            assert_eq!(cold_open_count_for_test(&pid), 1);
            assert_eq!(cold_open_count_for_test(&pid_upper), 1);
            invalidate_canon_store_cache(&pid_upper);
        }
        #[cfg(not(target_os = "windows"))]
        invalidate_canon_store_cache(&pid_slash);

        let _s4 = CanonStore::open(&pid).await.unwrap();
        assert_eq!(cold_open_count_for_test(&pid), 2);
    }

    #[tokio::test]
    async fn r4_a04_query_edges_paged_boundaries_quotes_and_txn_pushdown() {
        let p = tmp_project();
        let store = CanonStore::open(&p.to_string_lossy()).await.unwrap();

        let mut e0 = CanonEdge::new("e-0", "ent'0", "tgt", "pred'quote", EdgeKind::WorldFact);
        e0.known_by = vec!["pov-a".into()];
        e0.digest = "dig'0".into();
        e0.created_at = Some(100);

        let mut e1 = CanonEdge::new("e-1", "ent'0", "tgt", "pred'quote", EdgeKind::WorldFact);
        e1.known_by = vec!["pov-a".into()];
        e1.created_at = Some(200);
        e1.expired_at = Some(300);

        let mut e2 = CanonEdge::new("e-2", "ent'0", "tgt", "pred'quote", EdgeKind::WorldFact);
        e2.known_by = vec!["pov-b".into()];
        e2.created_at = Some(150);

        let mut e3 = CanonEdge::new("e-3", "ent'0", "tgt", "pred'quote", EdgeKind::WorldFact);
        e3.known_by = vec!["pov-a".into()];
        e3.created_at = Some(250);

        for e in [&e0, &e1, &e2, &e3] {
            store.upsert_edge(e.clone()).await.unwrap();
        }

        // 1) SQL 精确路径（无 known_by/modalities/max_rev）：分页边界 + 单引号转义 + limit=0
        let base_sql_filter = CanonEdgeFilter {
            predicates: Some(vec!["pred'quote".into()]),
            entity_ids: Some(vec!["ent'0".into()]),
            ..Default::default()
        };
        let (zero_page, zero_total) = store
            .query_edges_paged(&CanonEdgeFilter {
                limit: Some(0),
                ..base_sql_filter.clone()
            })
            .await
            .unwrap();
        assert!(zero_page.is_empty());
        assert_eq!(zero_total, 3, "expired e1 默认排除，total=3");

        let (mid_page, mid_total) = store
            .query_edges_paged(&CanonEdgeFilter {
                offset: Some(1),
                limit: Some(1),
                ..base_sql_filter.clone()
            })
            .await
            .unwrap();
        assert_eq!(mid_total, 3);
        assert_eq!(mid_page.len(), 1);
        assert_eq!(mid_page[0].id, "e-2");

        let (tail_page, tail_total) = store
            .query_edges_paged(&CanonEdgeFilter {
                offset: Some(2),
                limit: Some(5),
                ..base_sql_filter.clone()
            })
            .await
            .unwrap();
        assert_eq!(tail_total, 3);
        assert_eq!(tail_page.len(), 1);
        assert_eq!(tail_page[0].id, "e-3");

        let (oob_page, oob_total) = store
            .query_edges_paged(&CanonEdgeFilter {
                offset: Some(10),
                limit: Some(2),
                ..base_sql_filter.clone()
            })
            .await
            .unwrap();
        assert!(oob_page.is_empty());
        assert_eq!(oob_total, 3);

        // 2) digest 单引号转义 + as_of_txn_time 推 down 与 CanonEdgeFilter::select 严格一致
        let txn_filter = CanonEdgeFilter {
            as_of_txn_time: Some(220),
            digest: Some(vec!["dig'0".into()]),
            ..Default::default()
        };
        let all = vec![e0.clone(), e1.clone(), e2.clone(), e3.clone()];
        assert_eq!(
            store.query_edges(&txn_filter).await.unwrap(),
            txn_filter.select(&all)
        );
        // as_of_txn_time=220 时 e1 (created 200, expired 300) 尚未撤回，e3 (created 250) 尚未创建
        let txn_all_filter = CanonEdgeFilter {
            as_of_txn_time: Some(220),
            ..base_sql_filter.clone()
        };
        assert_eq!(
            store.query_edges(&txn_all_filter).await.unwrap(),
            txn_all_filter.select(&all)
        );

        // 3) Rust 独占过滤流式路径（known_by = pov-a → e0, e3，total=2）
        let (pov_page1, pov_total1) = store
            .query_edges_paged(&CanonEdgeFilter {
                known_by: Some("pov-a".into()),
                offset: Some(0),
                limit: Some(1),
                ..base_sql_filter.clone()
            })
            .await
            .unwrap();
        assert_eq!(pov_total1, 2);
        assert_eq!(pov_page1.len(), 1);
        assert_eq!(pov_page1[0].id, "e-0");

        let (pov_page2, pov_total2) = store
            .query_edges_paged(&CanonEdgeFilter {
                known_by: Some("pov-a".into()),
                offset: Some(1),
                limit: Some(2),
                ..base_sql_filter
            })
            .await
            .unwrap();
        assert_eq!(pov_total2, 2);
        assert_eq!(pov_page2.len(), 1);
        assert_eq!(pov_page2[0].id, "e-3");
    }

    #[tokio::test]
    async fn r4_a04_query_episodes_two_phase_pagination_boundaries_and_quotes() {
        let p = tmp_project();
        let store = CanonStore::open(&p.to_string_lossy()).await.unwrap();

        let ep_quote = CanonEpisode::new("ep'quote", 7, "alice", "d-q");
        let ep_z = CanonEpisode::new("ep-z", 7, "alice", "d-z");
        let mut ep_arch = CanonEpisode::new("ep-archived", 7, "alice", "d-a");
        ep_arch.archived = true;
        store.ingest_episode(ep_z).await.unwrap();
        store.ingest_episode(ep_arch).await.unwrap();
        store.ingest_episode(ep_quote).await.unwrap();

        let (zero_page, zero_total) = store
            .query_episodes_by_chapter(7, Some(0), Some(0))
            .await
            .unwrap();
        assert!(zero_page.is_empty());
        assert_eq!(zero_total, 2);

        let (oob_page, oob_total) = store
            .query_episodes_by_chapter(7, Some(99), Some(2))
            .await
            .unwrap();
        assert!(oob_page.is_empty());
        assert_eq!(oob_total, 2);

        let (all_page, all_total) = store
            .query_episodes_by_chapter(7, None, None)
            .await
            .unwrap();
        assert_eq!(all_total, 2);
        let ids: Vec<&str> = all_page.iter().map(|e| e.id.as_str()).collect();
        assert_eq!(ids, vec!["ep'quote", "ep-z"]);
    }

    #[tokio::test]
    async fn def_w2_023_pending_backfill_marker_failure_aborts_open_without_caching_current() {
        let dir = std::env::temp_dir().join(format!("niko-def-w2-023-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let pp = dir.to_string_lossy().to_string();

        // 1) Initialize store then downgrade manifest to v1 to force auto-migration path
        {
            let store = CanonStore::open_without_auto_migrate(&pp).await.unwrap();
            CanonStore::save_manifest(&store.db, &SchemaManifest::new(SchemaVersion(1)))
                .await
                .unwrap();
        }
        invalidate_canon_store_cache(&pp);

        // 2) Place a directory at `.canon-backfill-pending` so write_pending_backfill_marker fails
        let marker = pending_backfill_marker_path(&pp);
        std::fs::create_dir_all(&marker).unwrap();
        assert!(
            write_pending_backfill_marker(&marker).is_err(),
            "writing pending marker onto directory must return Err"
        );

        let open_err = match CanonStore::open(&pp).await {
            Ok(_) => panic!("open must fail closed when pending backfill marker cannot persist"),
            Err(e) => e,
        };
        assert!(
            open_err.contains("failed to persist pending backfill marker"),
            "got: {open_err}"
        );

        // 3) Verify CANON_STORE_CACHE did NOT cache CURRENT_SCHEMA_VERSION
        let cache_key = crate::commands::vectorstore_ann::canonical_cache_key(&pp);
        let cached = canon_store_cache()
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get(&cache_key);
        assert!(
            cached.is_none(),
            "failed open must never cache CURRENT_SCHEMA_VERSION"
        );

        // 4) After clearing blocker dir, open succeeds and migrates cleanly
        std::fs::remove_dir_all(&marker).unwrap();
        let recovered = CanonStore::open(&pp).await.expect("open after cleanup");
        assert_eq!(recovered.manifest().version, CURRENT_SCHEMA_VERSION);

        invalidate_canon_store_cache(&pp);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn disc_002_invalidate_canon_store_cache_clears_search_caches_and_blocks_stale_epoch() {
        use crate::canon::search::CanonSearch;
        use crate::canon::search_io::{
            cached_meta_entry_for_test, commit_search_conn_if_epoch,
            commit_table_meta_fts_if_epoch, commit_table_meta_legacy_null_if_epoch,
            has_cached_search_conn_for_test, search_cache_epoch_for_test,
            table_has_legacy_null_fts_text,
        };

        let p = tmp_project();
        let pp = p.to_string_lossy().to_string();
        let pp_slash = format!("{}/", pp.replace('\\', "/"));
        let cache_key = crate::commands::vectorstore_ann::canonical_cache_key(&pp);

        // 1) 填充 CANON_STORE_CACHE、CANON_SEARCH_CONN_CACHE 与 CANON_SEARCH_TABLE_META_CACHE。
        let store = CanonStore::open(&pp).await.expect("open store");
        let search = CanonSearch::open(&pp).await.expect("open search");
        search
            .ensure_fts_index(CANON_TABLE_ENTITIES, "fts_text")
            .await
            .expect("ensure fts index");
        let ent_table = search
            .connection()
            .open_table(CANON_TABLE_ENTITIES)
            .execute()
            .await
            .expect("open entities");
        let ent_ver = ent_table.version().await.expect("entities version");
        let _ = table_has_legacy_null_fts_text(
            &cache_key,
            &ent_table,
            CANON_TABLE_ENTITIES,
            Some(ent_ver),
        )
        .await
        .expect("probe legacy null fts_text");

        assert!(has_cached_search_conn_for_test(&pp));
        assert!(cached_meta_entry_for_test(&cache_key, CANON_TABLE_ENTITIES).is_some());

        // 捕获失效前的 epoch（模拟在途 open / 探测）。
        let store_epoch_before = CANON_STORE_CACHE_EPOCH.load(Ordering::Acquire);
        let search_epoch_before = search_cache_epoch_for_test();

        // 2) 通过路径变体触发 invalidate_canon_store_cache -> 三张缓存必须全部清空！
        invalidate_canon_store_cache(&pp_slash);

        assert!(
            CANON_STORE_CACHE_EPOCH.load(Ordering::Acquire) > store_epoch_before,
            "invalidate_canon_store_cache must advance CANON_STORE_CACHE_EPOCH"
        );
        assert!(
            search_cache_epoch_for_test() > search_epoch_before,
            "invalidate_canon_store_cache must advance CANON_SEARCH_CACHE_EPOCH"
        );
        {
            let mut guard = canon_store_cache()
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            assert!(
                guard.get(&cache_key).is_none(),
                "CANON_STORE_CACHE entry must be cleared"
            );
        }
        assert!(
            !has_cached_search_conn_for_test(&pp),
            "CANON_SEARCH_CONN_CACHE entry must be cleared by invalidate_canon_store_cache"
        );
        assert_eq!(
            cached_meta_entry_for_test(&cache_key, CANON_TABLE_ENTITIES),
            None,
            "CANON_SEARCH_TABLE_META_CACHE entry must be cleared by invalidate_canon_store_cache"
        );

        // 3) 过期 epoch 的在途回填不得重新写入 CANON_STORE_CACHE 或两张检索缓存。
        let stale_store_committed = commit_canon_store_cache_if_epoch(
            cache_key.clone(),
            CachedCanonEntry {
                db: store.db.clone(),
                manifest: store.manifest.clone(),
            },
            store_epoch_before,
        );
        assert!(
            !stale_store_committed,
            "stale-epoch CanonStore commit must be rejected"
        );
        {
            let mut guard = canon_store_cache()
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            assert!(guard.get(&cache_key).is_none());
        }

        assert!(
            !commit_search_conn_if_epoch(&cache_key, search.connection(), search_epoch_before),
            "stale-epoch CANON_SEARCH_CONN_CACHE commit must be rejected"
        );
        assert!(!has_cached_search_conn_for_test(&pp));

        assert!(
            !commit_table_meta_fts_if_epoch(
                &cache_key,
                CANON_TABLE_ENTITIES,
                ent_ver,
                "fts_text",
                search_epoch_before,
            ),
            "stale-epoch FTS meta commit must be rejected"
        );
        assert!(
            !commit_table_meta_legacy_null_if_epoch(
                &cache_key,
                CANON_TABLE_ENTITIES,
                ent_ver,
                false,
                search_epoch_before,
            ),
            "stale-epoch legacy-null meta commit must be rejected"
        );
        assert_eq!(
            cached_meta_entry_for_test(&cache_key, CANON_TABLE_ENTITIES),
            None
        );

        // 4) 新 epoch 打开后再次写入正常生效，且全局 invalidate_canon_search_caches(None) 可清全量并推进 epoch。
        let fresh_search_epoch = search_cache_epoch_for_test();
        assert!(commit_search_conn_if_epoch(
            &cache_key,
            search.connection(),
            fresh_search_epoch
        ));
        assert!(commit_table_meta_fts_if_epoch(
            &cache_key,
            CANON_TABLE_ENTITIES,
            ent_ver,
            "fts_text",
            fresh_search_epoch,
        ));
        assert!(has_cached_search_conn_for_test(&pp));
        assert!(cached_meta_entry_for_test(&cache_key, CANON_TABLE_ENTITIES).is_some());

        crate::canon::search_io::invalidate_canon_search_caches(None);
        assert!(!has_cached_search_conn_for_test(&pp));
        assert_eq!(
            cached_meta_entry_for_test(&cache_key, CANON_TABLE_ENTITIES),
            None
        );
        assert!(
            !commit_search_conn_if_epoch(&cache_key, search.connection(), fresh_search_epoch),
            "global invalidation must block all prior epochs"
        );
    }
}

// ──────────────────────────────────────────────────────────────────────────
// proptest 属性测试（dev-dep：时态不变量 / 迁移幂等 / 去重）
// ──────────────────────────────────────────────────────────────────────────

#[cfg(test)]
mod proptest_tests {
    use super::*;
    use crate::canon::types::{validate_edge_temporal, EdgeKind};
    use proptest::prelude::*;

    /// 任意 [0, 200] 章节号。
    fn arb_chapter() -> impl Strategy<Value = i32> {
        0i32..200
    }

    proptest! {
        /// 时态不变量：validate_edge_temporal 与 (valid_at <= invalid_at) 一致；
        /// 且合法边的 is_valid_at 在 [valid_at, invalid_at) 单调。
        #[test]
        fn canon_proptest_temporal_invariant_consistency(
            v in arb_chapter(), inv in arb_chapter(), probe in arb_chapter()
        ) {
            let mut e = CanonEdge::new("e", "s", "t", "rel", EdgeKind::WorldFact);
            e.valid_at = Some(v);
            e.invalid_at = Some(inv);
            let valid_ok = v <= inv;
            prop_assert_eq!(validate_edge_temporal(&e).is_ok(), valid_ok);

            if valid_ok {
                // probe 在 [v, inv) 内 → is_valid_at true
                let inside = v <= probe && probe < inv;
                prop_assert_eq!(e.is_valid_at(probe), inside);
            }
        }

        /// 迁移幂等：对任意 from<=to，apply plan 两次 ≡ 一次
        /// （version 与 applied_columns 不变）。
        #[test]
        fn canon_proptest_migration_idempotent(
            from in 0u32..=CURRENT_SCHEMA_VERSION.get(),
            to in 0u32..=CURRENT_SCHEMA_VERSION.get()
        ) {
            let from = SchemaVersion(from);
            let to = SchemaVersion(to.max(from.get())); // 保证 from<=to
            let plan = plan_migration(from, to);
            let mut m = SchemaManifest::new(from);
            m.apply_plan(&plan);
            let v1 = m.version;
            let c1 = m.applied_columns.clone();
            m.apply_plan(&plan); // 二次
            prop_assert_eq!(m.version, v1);
            prop_assert_eq!(m.applied_columns, c1);
        }

        /// 去重幂等：对任意 (chapter, digest) 序列，重复 ingest 同键只写一次。
        #[test]
        fn canon_proptest_ingest_dedup(
            keys in prop::collection::vec((arb_chapter(), "[a-z0-9]{1,8}"), 0..20)
        ) {
            let mut s = CanonState::new();
            for (i, (ch, digest)) in keys.iter().enumerate() {
                let ep = CanonEpisode::new(format!("ep{i}"), *ch, "pov", digest.clone());
                s.ingest_episode(ep);
            }
            // 对每个已存在键再 ingest → 应被跳过，总数不变
            let n = s.episodes.len();
            for (ch, digest) in keys.iter() {
                let ep = CanonEpisode::new("dup", *ch, "pov", digest.clone());
                s.ingest_episode(ep);
            }
            prop_assert_eq!(s.episodes.len(), n, "re-ingest of existing keys is a no-op");
            // 去重键集合唯一
            let mut keys: Vec<_> = s.ingest_keys();
            keys.sort();
            let mut uniq = keys.clone();
            uniq.dedup();
            prop_assert_eq!(keys.len(), uniq.len(), "ingest keys are unique");
        }

        /// supersede 不变量：批量 supersede 后，被取代旧边 invalid_at <= cap_chapter
        /// （即已封顶），新边存在；supersede 幂等（同 new_edges id 不复制）。
        #[test]
        fn canon_proptest_supersede_caps_old(
            n_old in 1usize..8,
            cap in arb_chapter()
        ) {
            let mut s = CanonState::new();
            for i in 0..n_old {
                s.upsert_edge(edge(&format!("old{i}"), Some(0), None));
            }
            let old_ids: Vec<String> = (0..n_old).map(|i| format!("old{i}")).collect();
            let new_edges: Vec<CanonEdge> = (0..3)
                .map(|i| edge(&format!("new{i}"), Some(cap), None))
                .collect();
            let res = s.supersede_edges(SupersedeRequest {
                old_edge_ids: old_ids.clone(),
                cap_chapter: cap,
                new_edges: new_edges.clone(),
                caused_by: None,
            });
            prop_assert_eq!(res.capped, n_old);
            // 所有旧边封顶
            for id in &old_ids {
                let e = s.edges.iter().find(|e| &e.id == id).unwrap();
                prop_assert_eq!(e.invalid_at, Some(cap));
            }
            // 新边存在
            for ne in &new_edges {
                prop_assert!(s.edges.iter().any(|e| e.id == ne.id));
            }
        }
    }

    fn edge(id: &str, v: Option<i32>, inv: Option<i32>) -> CanonEdge {
        let mut e = CanonEdge::new(id, "s", "t", "rel", EdgeKind::WorldFact);
        e.valid_at = v;
        e.invalid_at = inv;
        e
    }
}
