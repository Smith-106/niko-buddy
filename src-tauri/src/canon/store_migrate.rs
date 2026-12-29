// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

//! CanonStore 持久化元状态、Schema 迁移、Compaction 与磁盘占用——自 `store.rs` 剥离（M9 收敛拆分）。

use std::collections::HashMap;
use std::path::Path;
use std::sync::atomic::Ordering;

use arrow_array::{Array, StringArray};
use futures::TryStreamExt;
use lancedb::query::{ExecutableQuery, QueryBase};
#[cfg(test)]
use lancedb::table::OptimizeStats;
use lancedb::table::{CompactionOptions, NewColumnTransform, OptimizeAction};
use lancedb::Table;

use super::store::CanonStore;
use super::store_state::{db_path, sql_str};
use crate::canon::types::{
    plan_migration, MigrationPlan, SchemaManifest, SchemaVersion, CANON_TABLE_EDGES,
    CANON_TABLE_ENTITIES, CANON_TABLE_EPISODES, CANON_TABLE_EVENTS, CANON_TABLE_META,
};
use crate::commands::vectorstore_lancedb::compact::{
    maybe_auto_compact_table_non_fatal, prune_table_versions_with_retain,
    table_exceeds_version_threshold, LANCEDB_VERSION_COMPACT_THRESHOLD,
};
use crate::err_ctx::{OptionCtxExt, ResultCtxExt};

const META_KEY_REVISION: &str = "canon_revision";
/// divergence trace 持久化键（DEBT-20260820-15b 偿还：与 META_KEY_REVISION 分离，
/// 避免 revision 写入时被 divergence trace 覆盖）。
const META_KEY_DIVERGENCE_TRACE: &str = "canon_divergence_trace";

/// 磁盘占用指标（各表 + 合计）。
#[derive(Debug, Clone, serde::Serialize)]
pub struct DiskUsage {
    pub entities_bytes: u64,
    pub edges_bytes: u64,
    pub episodes_bytes: u64,
    pub events_bytes: u64,
    pub meta_bytes: u64,
    pub total_bytes: u64,
}

/// Compaction 执行报告。
#[derive(Debug, Clone, serde::Serialize)]
pub struct CompactionReport {
    pub fragments_removed: usize,
    pub fragments_added: usize,
    pub files_removed: usize,
    pub files_added: usize,
    pub bytes_removed: u64,
    pub old_versions_removed: u64,
    pub tables_compacted: Vec<String>,
}

impl CanonStore {
    /// 当前 schema 清单（内存副本）。
    pub fn manifest(&self) -> &SchemaManifest {
        &self.manifest
    }

    // ── revision 持久化（DEBT-20260820-13）──

    /// 从 meta 表加载持久化的 canon revision。
    /// 不存在或不可读时返回 0（新库/未初始化）。
    pub async fn load_revision(&self) -> Result<u64, String> {
        let table = self
            .db
            .open_table(CANON_TABLE_META)
            .execute()
            .await
            .ctx("open meta")?;
        let batches = table
            .query()
            .only_if(format!("key = {}", sql_str(META_KEY_REVISION)))
            .execute()
            .await
            .ctx("query revision")?
            .try_collect::<Vec<_>>()
            .await
            .ctx("collect revision")?;
        for b in &batches {
            if b.num_rows() == 0 {
                continue;
            }
            let arr = b
                .column_by_name("value")
                .and_then(|c| c.as_any().downcast_ref::<StringArray>())
                .ok_or_msg(
                    "corrupt canon_revision: missing StringArray value column in canon_meta",
                )?;
            if !arr.is_empty() {
                if arr.is_null(0) {
                    // DEF-013: canon_revision 行存在但为 NULL 时 fail-closed，禁止静默回零破坏单调性。
                    return Err("corrupt canon_revision: NULL value in canon_meta".to_string());
                }
                let raw = arr.value(0).trim();
                let v = raw.parse::<u64>().ctx_fmt(format_args!(
                    "corrupt canon_revision: non-u64 value '{raw}' in canon_meta"
                ))?;
                return Ok(v);
            }
        }
        Ok(0)
    }

    /// 持久化 canon revision 到 meta 表（预构批 + 版本回滚保护，防止 delete 后 add 失败丢键）。
    pub async fn save_revision(&self, rev: u64) -> Result<(), String> {
        Self::replace_meta_key_transactional(
            &self.db,
            META_KEY_REVISION,
            &rev.to_string(),
            "save_revision",
        )
        .await?;
        self.maybe_auto_compact_table_by_name(CANON_TABLE_META)
            .await;
        Ok(())
    }

    // ── divergence trace 持久化（DEBT-20260820-15b）──

    /// 从 meta 表加载 divergence trace JSON。
    /// 不存在或不可读时返回空字符串。
    /// DEBT-20260820-15b 偿还：改用 META_KEY_DIVERGENCE_TRACE 键（修复与 revision 的键碰撞）。
    pub async fn load_divergence_trace(&self) -> Result<String, String> {
        let table = self
            .db
            .open_table(CANON_TABLE_META)
            .execute()
            .await
            .ctx("open meta")?;
        let batches = table
            .query()
            .only_if(format!("key = {}", sql_str(META_KEY_DIVERGENCE_TRACE)))
            .execute()
            .await
            .ctx("query divergence trace")?
            .try_collect::<Vec<_>>()
            .await
            .ctx("collect divergence trace")?;
        for b in &batches {
            if let Some(arr) = b
                .column_by_name("value")
                .and_then(|c| c.as_any().downcast_ref::<StringArray>())
            {
                for i in 0..arr.len() {
                    if arr.is_null(i) {
                        continue;
                    }
                    return Ok(arr.value(i).to_string());
                }
            }
        }
        Ok(String::new())
    }

    /// 持久化 divergence trace JSON 到 meta 表（预构批 + 版本回滚保护）。
    /// DEBT-20260820-15b 偿还：改用 META_KEY_DIVERGENCE_TRACE 键（修复与 revision 的键碰撞）。
    pub async fn save_divergence_trace(&self, json: &str) -> Result<(), String> {
        Self::replace_meta_key_transactional(
            &self.db,
            META_KEY_DIVERGENCE_TRACE,
            json,
            "save_divergence_trace",
        )
        .await?;
        self.maybe_auto_compact_table_by_name(CANON_TABLE_META)
            .await;
        Ok(())
    }

    // ── schema_version 迁移链（LanceDB IO）──

    /// dry-run：返回迁移计划（仅读 manifest，不演化、不触碰表 schema）。
    pub async fn migrate_dry_run(&self, target: SchemaVersion) -> Result<MigrationPlan, String> {
        Ok(plan_migration(self.manifest.version, target))
    }

    /// up：按计划对各表 `add_columns`（幂等：跳过已存在列），演化 manifest。
    /// 返回执行的计划（空计划=已最新，no-op）。
    ///
    /// M2-05：在任何 `add_columns` 之前先持久化 `pre_versions`，使用 `c.add_column_expr()`，
    /// 若中途或 `save_manifest` 失败则按 `pre_versions` 逆序尽力 `checkout(v) + restore()`。
    pub async fn migrate_up(&mut self, target: SchemaVersion) -> Result<MigrationPlan, String> {
        self.migrate_up_inner(target, None).await
    }

    async fn rollback_tables_best_effort(
        db: &lancedb::Connection,
        mutated_tables: &[&str],
        pre_versions: &HashMap<String, u64>,
    ) {
        for &tname in mutated_tables.iter().rev() {
            if let Some(&v) = pre_versions.get(tname) {
                if let Ok(table) = db.open_table(tname).execute().await {
                    if table.checkout(v).await.is_ok() {
                        let _ = table.restore().await;
                    }
                }
            }
        }
    }

    async fn rollback_err(
        db: &lancedb::Connection,
        mutated_tables: &[&str],
        pre_versions: &HashMap<String, u64>,
        err: String,
    ) -> String {
        Self::rollback_tables_best_effort(db, mutated_tables, pre_versions).await;
        err
    }

    async fn migrate_table_add_columns(
        db: &lancedb::Connection,
        tname: &str,
        cols: &[&crate::canon::types::ColumnSpec],
    ) -> Result<bool, String> {
        let table = db
            .open_table(tname)
            .execute()
            .await
            .ctx_fmt(format_args!("open {tname}"))?;
        let schema = table
            .schema()
            .await
            .ctx_fmt(format_args!("schema {tname}"))?;
        let existing: std::collections::HashSet<&str> =
            schema.fields().iter().map(|f| f.name().as_str()).collect();
        let transforms: Vec<(String, String)> = cols
            .iter()
            .filter(|c| !existing.contains(c.name))
            .map(|c| (c.name.to_string(), c.add_column_expr().to_string()))
            .collect();
        if transforms.is_empty() {
            return Ok(false);
        }
        table
            .add_columns(NewColumnTransform::SqlExpressions(transforms), None)
            .await
            .ctx_fmt(format_args!("add_columns {tname}"))?;
        Ok(true)
    }

    pub(super) async fn migrate_up_inner(
        &mut self,
        target: SchemaVersion,
        fail_step: Option<&str>,
    ) -> Result<MigrationPlan, String> {
        if self.manifest.version >= target {
            return Ok(plan_migration(self.manifest.version, target));
        }
        let plan = plan_migration(self.manifest.version, target);
        if plan.is_empty() {
            return Ok(plan);
        }

        // 1) 捕获各表迁移前 LanceDB 版本（rollback 数据层用）
        let mut pre_versions: HashMap<String, u64> = HashMap::new();
        for tname in [
            CANON_TABLE_ENTITIES,
            CANON_TABLE_EDGES,
            CANON_TABLE_EPISODES,
        ] {
            let t = self
                .db
                .open_table(tname)
                .execute()
                .await
                .ctx_fmt(format_args!("open {tname}"))?;
            pre_versions.insert(tname.to_string(), t.version().await.ctx("version")?);
        }

        // 2) 在任何 add_columns 写盘前先持久化 pre_versions（崩溃/失败可回滚）
        Self::save_lance_pre_migrate(&self.db, &pre_versions).await?;

        // 3) 按表分组 additive 列，跳过已存在列（幂等）；记录已改表以便中途失败逆序回滚
        let mut mutated_tables: Vec<&'static str> = Vec::new();
        for tname in [
            CANON_TABLE_ENTITIES,
            CANON_TABLE_EDGES,
            CANON_TABLE_EPISODES,
        ] {
            let cols: Vec<_> = plan
                .added_columns
                .iter()
                .copied()
                .filter(|c| c.table == tname)
                .collect();
            if cols.is_empty() {
                continue;
            }
            if fail_step == Some(tname) {
                let err = format!("injected migration failure on {tname}");
                return Err(
                    Self::rollback_err(&self.db, &mutated_tables, &pre_versions, err).await,
                );
            }
            match Self::migrate_table_add_columns(&self.db, tname, &cols).await {
                Ok(true) => mutated_tables.push(tname),
                Ok(false) => {}
                Err(e) => {
                    return Err(
                        Self::rollback_err(&self.db, &mutated_tables, &pre_versions, e).await,
                    );
                }
            }
        }

        if fail_step == Some(CANON_TABLE_META) {
            return Err(Self::rollback_err(
                &self.db,
                &mutated_tables,
                &pre_versions,
                "injected save_manifest failure".to_string(),
            )
            .await);
        }

        // 4) 先落盘新 manifest，成功后再更新内存 self.manifest；失败则逆序回滚全部已改表
        let mut next_manifest = self.manifest.clone();
        next_manifest.apply_plan(&plan);
        let save_res = Self::save_manifest(&self.db, &next_manifest).await;
        self.finalize_manifest_after_migrate(
            plan,
            next_manifest,
            save_res,
            &mutated_tables,
            &pre_versions,
        )
        .await
    }

    async fn finalize_manifest_after_migrate(
        &mut self,
        plan: MigrationPlan,
        next_manifest: SchemaManifest,
        save_res: Result<(), String>,
        mutated_tables: &[&str],
        pre_versions: &HashMap<String, u64>,
    ) -> Result<MigrationPlan, String> {
        if let Err(e) = save_res {
            let err = Self::rollback_err(&self.db, mutated_tables, pre_versions, e).await;
            super::store::invalidate_canon_store_cache(&self.project_path);
            return Err(err);
        }
        self.manifest = next_manifest;
        super::store::invalidate_canon_store_cache(&self.project_path);
        Ok(plan)
    }

    fn clear_pre_migrate_and_invalidate_res(
        &self,
        clear_res: Result<(), String>,
    ) -> Result<(), String> {
        clear_res?;
        super::store::invalidate_canon_store_cache(&self.project_path);
        Ok(())
    }

    /// rollback：物理回退各表 schema 到迁移前 LanceDB 版本（checkout+restore），
    /// 并回退 manifest 标记。无捕获版本时仅回退 manifest（文档化降级）。
    pub async fn migrate_rollback(&mut self, target: SchemaVersion) -> Result<(), String> {
        if target >= self.manifest.version {
            return Ok(());
        }
        let pre = Self::load_lance_pre_migrate(&self.db).await?;
        for tname in [
            CANON_TABLE_ENTITIES,
            CANON_TABLE_EDGES,
            CANON_TABLE_EPISODES,
        ] {
            if let Some(&v) = pre.get(tname) {
                let table = self
                    .db
                    .open_table(tname)
                    .execute()
                    .await
                    .ctx_fmt(format_args!("open {tname}"))?;
                table
                    .checkout(v)
                    .await
                    .ctx_fmt(format_args!("checkout {tname}"))?;
                table
                    .restore()
                    .await
                    .ctx_fmt(format_args!("restore {tname}"))?;
            }
        }
        self.manifest.rollback_to(target);
        Self::save_manifest(&self.db, &self.manifest).await?;
        // 清空捕获版本（已回退）
        let clear_res = Self::save_lance_pre_migrate(&self.db, &HashMap::new()).await;
        self.clear_pre_migrate_and_invalidate_res(clear_res)
    }

    // ── compaction + 版本保留 + 磁盘指标 ──

    /// 设置 compaction 阈值（N 批 ingest 后触发）。
    pub fn set_compaction_threshold(&self, n: u64) {
        self.compaction_threshold.store(n, Ordering::Relaxed);
    }

    /// 设置保留版本数（prune 保留最新 K 个）。
    pub fn set_retain_versions(&mut self, n: u64) {
        self.retain_versions = n;
    }

    /// 写后低成本按版本数触发单表自动压实与旧版本清理（非致命，Issue #113）。
    pub(super) async fn maybe_auto_compact_table(&self, table_name: &str, table: &Table) {
        let db_root = std::path::PathBuf::from(db_path(&self.project_path));
        let _ = maybe_auto_compact_table_non_fatal(&db_root, table_name, table).await;
    }

    /// 写后按表名检查 `_versions/*.manifest` 是否达到阈值；未达阈值时零 LanceDB 打开开销。
    pub(super) async fn maybe_auto_compact_table_by_name(&self, table_name: &str) {
        let db_root = std::path::PathBuf::from(db_path(&self.project_path));
        let root_check = db_root.clone();
        let name_check = table_name.to_string();
        let exceeded = tokio::task::spawn_blocking(move || {
            table_exceeds_version_threshold(
                &root_check,
                &name_check,
                LANCEDB_VERSION_COMPACT_THRESHOLD,
            )
        })
        .await
        .unwrap_or(false);
        if !exceeded {
            return;
        }
        if let Ok(table) = self.db.open_table(table_name).execute().await {
            let _ = maybe_auto_compact_table_non_fatal(&db_root, table_name, &table).await;
        }
    }

    /// 检查阈值并触发 compaction（N 批 ingest 或任一物理表 `_versions/*.manifest >= 20` 触发）。
    /// 返回 None 表示未达阈值，Some(report) 表示已执行。
    pub async fn compact_if_needed(&self) -> Result<Option<CompactionReport>, String> {
        let count = self.ingest_count.load(Ordering::Relaxed);
        let threshold = self.compaction_threshold.load(Ordering::Relaxed);
        if count < threshold {
            let db_root = std::path::PathBuf::from(db_path(&self.project_path));
            let any_version_exceeded = tokio::task::spawn_blocking(move || {
                [
                    CANON_TABLE_ENTITIES,
                    CANON_TABLE_EDGES,
                    CANON_TABLE_EPISODES,
                    CANON_TABLE_EVENTS,
                    CANON_TABLE_META,
                ]
                .iter()
                .any(|tname| {
                    table_exceeds_version_threshold(
                        &db_root,
                        tname,
                        LANCEDB_VERSION_COMPACT_THRESHOLD,
                    )
                })
            })
            .await
            .unwrap_or(false);
            if !any_version_exceeded {
                return Ok(None);
            }
        }
        self.compact_tables().await.map(Some)
    }

    /// 强制 compaction（章节里程碑 / 空闲窗口 / 写计数阈值触发）。
    /// 对五表（entities/edges/episodes/events/meta）执行文件 compaction + 旧版本 prune。
    pub async fn compact_tables(&self) -> Result<CompactionReport, String> {
        let mut fragments_removed = 0usize;
        let mut fragments_added = 0usize;
        let mut files_removed = 0usize;
        let mut files_added = 0usize;
        let mut bytes_removed = 0u64;
        let mut old_versions_removed = 0u64;
        let mut tables_compacted = Vec::new();

        // 纳入全部 5 张物理表（含 events 审计表与 meta 表），防止高频 revision 写导致 meta 小文件膨胀。
        let tnames = [
            CANON_TABLE_ENTITIES,
            CANON_TABLE_EDGES,
            CANON_TABLE_EPISODES,
            CANON_TABLE_EVENTS,
            CANON_TABLE_META,
        ];
        for tname in tnames {
            let table = self
                .db
                .open_table(tname)
                .execute()
                .await
                .ctx_fmt(format_args!("open {tname}"))?;

            // Step 1: 文件 compaction（合并小文件）
            let cstats = table
                .optimize(OptimizeAction::Compact {
                    options: CompactionOptions::default(),
                    remap_options: None,
                })
                .await
                .ctx_fmt(format_args!("compact {tname}"))?;

            // Step 2: 旧版本 prune（保留 K 个 manifest 版本）
            let (pruned_bytes, pruned_versions) = self.prune_table_versions(&table).await?;

            if let Some(ref c) = cstats.compaction {
                fragments_removed += c.fragments_removed;
                fragments_added += c.fragments_added;
                files_removed += c.files_removed;
                files_added += c.files_added;
            }
            bytes_removed += pruned_bytes;
            old_versions_removed += pruned_versions;
            tables_compacted.push(tname.to_string());
        }

        // 重置计数器
        self.ingest_count.store(0, Ordering::Relaxed);

        Ok(CompactionReport {
            fragments_removed,
            fragments_added,
            files_removed,
            files_added,
            bytes_removed,
            old_versions_removed,
            tables_compacted,
        })
    }

    /// 保留 K 个 manifest 版本，prune 更旧的版本。
    /// 返回 (pruned_bytes, pruned_versions)。
    async fn prune_table_versions(&self, table: &Table) -> Result<(u64, u64), String> {
        prune_table_versions_with_retain(table, self.retain_versions, "prune").await
    }

    /// 磁盘占用指标（bytes）。遍历 LanceDB 目录按表子目录区分。
    pub fn disk_usage(&self) -> Result<DiskUsage, String> {
        let db_root = db_path(&self.project_path);
        let root = Path::new(&db_root);
        if !root.exists() {
            return Ok(DiskUsage {
                entities_bytes: 0,
                edges_bytes: 0,
                episodes_bytes: 0,
                events_bytes: 0,
                meta_bytes: 0,
                total_bytes: 0,
            });
        }

        let mut entities_bytes = 0u64;
        let mut edges_bytes = 0u64;
        let mut episodes_bytes = 0u64;
        let mut events_bytes = 0u64;
        let mut meta_bytes = 0u64;

        if let Ok(entries) = std::fs::read_dir(root) {
            for entry in entries.flatten() {
                let path = entry.path();
                let name = path
                    .file_name()
                    .and_then(|n| n.to_str())
                    .unwrap_or("")
                    .to_string();
                let size = dir_size(&path);
                if name.contains(CANON_TABLE_ENTITIES) {
                    entities_bytes += size;
                } else if name.contains(CANON_TABLE_EDGES) {
                    edges_bytes += size;
                } else if name.contains(CANON_TABLE_EPISODES) {
                    episodes_bytes += size;
                } else if name.contains(CANON_TABLE_EVENTS) {
                    events_bytes += size;
                } else if name.contains(CANON_TABLE_META) {
                    meta_bytes += size;
                }
            }
        }

        let total_bytes = entities_bytes + edges_bytes + episodes_bytes + events_bytes + meta_bytes;
        Ok(DiskUsage {
            entities_bytes,
            edges_bytes,
            episodes_bytes,
            events_bytes,
            meta_bytes,
            total_bytes,
        })
    }
}

#[cfg(test)]
fn map_prune_stats(stats: &OptimizeStats) -> (u64, u64) {
    match stats.prune {
        Some(ref p) => (p.bytes_removed, p.old_versions),
        None => (0, 0),
    }
}

/// 递归计算目录或文件大小（bytes）。
fn dir_size(path: &Path) -> u64 {
    if path.is_file() {
        return std::fs::metadata(path).map(|m| m.len()).unwrap_or(0);
    }
    let mut total = 0u64;
    if let Ok(entries) = std::fs::read_dir(path) {
        for entry in entries.flatten() {
            total += dir_size(&entry.path());
        }
    }
    total
}

#[cfg(test)]
#[path = "store_migrate_tests.rs"]
mod tests;

#[cfg(test)]
#[path = "store_migrate_w3c3_tests.rs"]
mod w3c3_tests;

#[cfg(test)]
#[path = "store_migrate_w3c6_tests.rs"]
mod w3c6_tests;

#[cfg(test)]
#[path = "store_migrate_w3c7_tests.rs"]
mod w3c7_tests;
