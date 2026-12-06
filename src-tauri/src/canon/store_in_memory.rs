// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

//! Canon 纯逻辑层 [`CanonState`]——自 `store.rs` 剥离（M9 收敛拆分）。
//!
//! 持有内存态 entities/edges/episodes 与 schema 清单迁移逻辑，零 LanceDB IO。

use crate::canon::bitemporal::{filter_edges_bitemporal, BitemporalFilter};
use crate::canon::store_memory::classify_conflict;
use crate::canon::types::{
    self as canon_types, plan_migration, CanonEdge, CanonEdgeFilter, CanonEntity, CanonEpisode,
    ConflictClass, IngestKey, MigrationPlan, SchemaManifest, SchemaVersion, SupersedeRequest,
    SupersedeResult, CURRENT_SCHEMA_VERSION,
};

// ──────────────────────────────────────────────────────────────────────────
// 纯逻辑层：CanonState（内存）
// ──────────────────────────────────────────────────────────────────────────

/// 内存中的 canon 三表状态 + schema 清单。承载全部决策逻辑，无 IO。
///
/// LanceDB 层 [`CanonStore`] 在读写前后与此结构语义对齐：纯逻辑在此验证，
/// IO 在 LanceDB 落盘。proptest 直接覆盖本结构。
#[derive(Debug, Clone, Default, PartialEq)]
pub struct CanonState {
    pub entities: Vec<CanonEntity>,
    pub edges: Vec<CanonEdge>,
    pub episodes: Vec<CanonEpisode>,
    pub manifest: SchemaManifest,
}

impl CanonState {
    pub fn new() -> Self {
        Self {
            entities: Vec::new(),
            edges: Vec::new(),
            episodes: Vec::new(),
            manifest: SchemaManifest::new(CURRENT_SCHEMA_VERSION),
        }
    }

    /// 以 v1 初始清单构造（迁移测试用）。
    pub fn new_at_v1() -> Self {
        Self {
            entities: Vec::new(),
            edges: Vec::new(),
            episodes: Vec::new(),
            manifest: SchemaManifest::new(SchemaVersion(1)),
        }
    }

    // ── upsert（幂等：同 id 替换）──

    /// 幂等 upsert 实体：同 id 存在则替换，否则追加。返回是否替换了既有行。
    pub fn upsert_entity(&mut self, e: CanonEntity) -> bool {
        if let Some(slot) = self.entities.iter_mut().find(|x| x.id == e.id) {
            *slot = e;
            true
        } else {
            self.entities.push(e);
            false
        }
    }

    /// 幂等 upsert 边：同 id 替换，否则追加。
    pub fn upsert_edge(&mut self, e: CanonEdge) -> bool {
        if let Some(slot) = self.edges.iter_mut().find(|x| x.id == e.id) {
            *slot = e;
            true
        } else {
            self.edges.push(e);
            false
        }
    }

    // ── invalidate（封顶：写 invalid_at）──

    /// 封顶单条边：写入 `invalid_at = cap_chapter`（原地 UPDATE，graphiti 模式）。
    /// 单调封顶：若已有 invalid_at ≤ cap_chapter，则幂等跳过（不降级封顶）。
    /// 返回是否命中（实际执行了封顶操作）。
    pub fn invalidate_edge(&mut self, edge_id: &str, cap_chapter: i32) -> bool {
        let Some(e) = self.edges.iter_mut().find(|x| x.id == edge_id) else {
            return false;
        };
        crate::canon::bitemporal::apply_monotonic_story_cap(e, cap_chapter, None);
        true
    }

    // ── 批量 supersede ──

    /// 批量 supersede：旧边封顶（invalid_at=cap_chapter），插入新边（全新 uuid）。
    /// 幂等：重复 supersede 同一组 new_edges（同 id）会替换而非复制。
    /// 53 号报告 P0-2: 插入前对每条新边做确定性冲突分类 (classify_conflict) —
    /// Duplicate → 跳过插入 (duplicate_skipped 计数, 幂等去重); Contradicted /
    /// Independent → 正常封顶+插入。分类结果记录 conflict_notes (审计溯源)。
    pub fn supersede_edges(&mut self, req: SupersedeRequest) -> SupersedeResult {
        let mut capped = 0usize;
        let mut missing = Vec::new();
        for old_id in &req.old_edge_ids {
            if self.invalidate_edge(old_id, req.cap_chapter) {
                capped += 1;
            } else {
                missing.push(old_id.clone());
            }
        }
        let mut inserted = 0usize;
        let mut duplicate_skipped = 0usize;
        let mut conflict_notes = Vec::new();
        for ne in req.new_edges {
            let class = classify_conflict(&ne, &self.edges);
            conflict_notes.push(format!("new_edge_id={}:{}", ne.id, class.as_str()));
            if class == ConflictClass::Duplicate {
                // 幂等去重: 同事实已存在且区间重叠 → 跳过插入 (graphiti dedupe 语义)
                duplicate_skipped += 1;
                continue;
            }
            self.upsert_edge(ne);
            inserted += 1;
        }
        SupersedeResult {
            capped,
            inserted,
            missing,
            duplicate_skipped,
            conflict_notes,
        }
    }

    // ── query（时态 + 认知轴过滤，纯投影）──

    /// 按 filter 查询边（时态 + 认知轴 + 类别 + 谓词 + 端点 + archived）。
    pub fn query_edges(&self, filter: &CanonEdgeFilter) -> Vec<CanonEdge> {
        filter.select(&self.edges)
    }

    /// 真双时态查询薄委托（MOD-10-rust：区分故事内失效与现实现改稿撤回）。
    pub fn query_edges_bitemporal(
        &self,
        filter: &CanonEdgeFilter,
        bi_filter: &BitemporalFilter,
    ) -> Vec<CanonEdge> {
        filter_edges_bitemporal(&self.query_edges(&filter.for_bitemporal_raw()), bi_filter)
    }

    // ── ingest_digest 去重 ──

    /// 检查 (chapter, digest) 是否已摄取（写前去重；已归档 episode 不阻挡重摄）。
    pub fn check_ingest_digest(&self, chapter_number: i32, digest: &str) -> bool {
        canon_types::ingest_digest_exists(
            self.episodes
                .iter()
                .filter(|e| !e.archived)
                .map(|e| (e.chapter_number, e.digest.clone())),
            chapter_number,
            digest,
        )
    }

    /// 摄取 episode：若 (chapter_number, digest) 已存在则跳过（幂等），否则插入。
    /// 返回是否实际插入（false=已存在跳过）。
    pub fn ingest_episode(&mut self, ep: CanonEpisode) -> bool {
        if self.check_ingest_digest(ep.chapter_number, &ep.digest) {
            return false;
        }
        // 同 id 替换（防御性），但 (chapter,digest) 不同则追加。
        if let Some(slot) = self.episodes.iter_mut().find(|x| x.id == ep.id) {
            *slot = ep;
        } else {
            self.episodes.push(ep);
        }
        true
    }

    /// 当前摄取键全集（诊断/测试用）。
    pub fn ingest_keys(&self) -> Vec<IngestKey> {
        self.episodes
            .iter()
            .map(|e| IngestKey {
                chapter_number: e.chapter_number,
                digest: e.digest.clone(),
            })
            .collect()
    }

    // ── schema_version 迁移链（纯 manifest 演化）──

    /// dry-run：返回迁移计划（不演化 manifest）。
    pub fn migrate_dry_run(&self, target: SchemaVersion) -> MigrationPlan {
        plan_migration(self.manifest.version, target)
    }

    /// up：演化 manifest 到 target（幂等）。返回执行的计划。
    pub fn migrate_up(&mut self, target: SchemaVersion) -> MigrationPlan {
        let plan = plan_migration(self.manifest.version, target);
        self.manifest.apply_plan(&plan);
        plan
    }

    /// rollback：回退 manifest 版本标记到 target。
    pub fn migrate_rollback(&mut self, target: SchemaVersion) {
        self.manifest.rollback_to(target);
    }
}
