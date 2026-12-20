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
use std::sync::atomic::{AtomicU64, Ordering};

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

#[path = "store_cache.rs"]
mod store_cache;
#[cfg(test)]
pub(crate) use store_cache::cold_open_count_for_test;
pub(crate) use store_cache::invalidate_canon_store_cache;
pub(super) use store_cache::rollback_table_to_version;
use store_cache::{
    clear_pending_backfill_marker_async, commit_canon_store_cache_if_epoch, migrate_lock,
    pending_backfill_marker_exists_async, pending_backfill_marker_path,
    write_pending_backfill_marker_async, CANON_STORE_CACHE_EPOCH, UPSERT_CHUNK_SIZE,
};
#[cfg(test)]
use store_cache::{record_cold_open_for_test, write_pending_backfill_marker};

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
    ) -> Result<(), String> {
        match self.db.open_table(table_name).execute().await {
            Ok(table) => rollback_table_to_version(&table, version, context).await,
            Err(err) => {
                let msg = format!(
                    "[canon] open {table_name} for rollback({version}) failed during {context}: {err}"
                );
                log::error!("{msg}");
                Err(msg)
            }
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
            let rb = rollback_table_to_version(&table, pre_version, "upsert_entity").await;
            return Err(match rb {
                Ok(()) => format!("entities add: {x}"),
                Err(rb_err) => format!("entities add: {x}; {rb_err}"),
            });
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
                let rb =
                    rollback_table_to_version(&table, pre_version, "upsert_entities/delete").await;
                return Err(match rb {
                    Ok(()) => format!("entities delete batch: {x}"),
                    Err(rb_err) => format!("entities delete batch: {x}; {rb_err}"),
                });
            }
            if let Err(x) = table.add(vec![batch]).execute().await {
                let rb =
                    rollback_table_to_version(&table, pre_version, "upsert_entities/add").await;
                return Err(match rb {
                    Ok(()) => format!("entities add batch: {x}"),
                    Err(rb_err) => format!("entities add batch: {x}; {rb_err}"),
                });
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
                    let rb =
                        rollback_table_to_version(&table, pre_version, "upsert_edges/delete").await;
                    return Err(match rb {
                        Ok(()) => format!("edges delete batch: {x}"),
                        Err(rb_err) => format!("edges delete batch: {x}; {rb_err}"),
                    });
                }
                if let Err(x) = table.add(vec![batch]).execute().await {
                    let rb =
                        rollback_table_to_version(&table, pre_version, "upsert_edges/add").await;
                    return Err(match rb {
                        Ok(()) => format!("edges add batch: {x}"),
                        Err(rb_err) => format!("edges add batch: {x}; {rb_err}"),
                    });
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
            let rb = rollback_table_to_version(&table, pre_version, "invalidate_edge").await;
            return Err(match rb {
                Ok(()) => format!("edges re-add: {x}"),
                Err(rb_err) => format!("edges re-add: {x}; {rb_err}"),
            });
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
                let rb = self
                    .rollback_table_version(CANON_TABLE_EDGES, pre_edges_version, "supersede_edges")
                    .await;
                Err(match rb {
                    Ok(()) => err,
                    Err(rb_err) => format!("{err}; {rb_err}"),
                })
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
            let rb = rollback_table_to_version(&table, pre_version, "ingest_episode").await;
            return Err(match rb {
                Ok(()) => format!("episodes add: {x}"),
                Err(rb_err) => format!("episodes add: {x}; {rb_err}"),
            });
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
#[path = "store_tests.rs"]
mod tests;

#[cfg(test)]
#[path = "store_proptests.rs"]
mod proptest_tests;
