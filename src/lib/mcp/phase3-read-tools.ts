// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * phase3-read-tools.ts — Phase 3 两项零 LLM / 零写盘 / 零外网只读 MCP 工具门面（P3-B3）。
 *
 * 严格依赖与安全边界：
 * 1. 所有 novel 域符号均经 `@/lib/novel` 顶层 barrel 导入（零深导入，ESLint `boundaries/dependencies` 强制）；
 * 2. 严格零 LLM 调用、零磁盘写入、零外网请求（`runContinuityMechanicalPreflight` 强制 `readOnly: true`）；
 * 3. 与 Rust 侧 `tools.rs` 1:1 参数校验对齐：
 *    - `draft.diff` (`draft-diff`)
 *    - `audit.longform_health` (`audit-longform-health`)
 * 4. 严守门控优先级 `Consistency(P0) > Anti-AI(P1) > Quality(P2)` 与 Draft-first 只读契约。
 */

import { loadSubplotBoard } from "@/lib/novel/canon"
import { listChapterDrafts } from "@/lib/novel/chapter"
import { loadEmotionLedger, loadEmotionalArcs } from "@/lib/novel/character"
import { loadNovelSessionStatus } from "@/lib/novel/control-plane"
import { loadOutlineModel } from "@/lib/novel/director"
import { loadForeshadowingTracker } from "@/lib/novel/memory"
import { runContinuityMechanicalPreflight } from "@/lib/novel/review"
import { listScopeFiles } from "@/lib/novel/tools"
import {
  assertProjectPath,
  READ_ONLY_META,
  type LongformHealthSection,
} from "./phase3-read-tools-shared"
import {
  collectCanonRiskHealth,
  collectChaseDebtHealth,
  collectDraftsHealth,
  collectEmotionHealth,
  collectForeshadowingHealth,
  loadHealthSources,
  parseAuditHealthParams,
  resolveHealthChapterWindow,
  type AuditLongformHealthDeps,
  type AuditLongformHealthResult,
  type HealthTriggerBuckets,
  type LongformHealthOverallStatus,
} from "./phase3-read-tools-health"

export {
  LONGFORM_HEALTH_SECTIONS,
  type LongformHealthSection,
} from "./phase3-read-tools-shared"
export {
  DRAFT_DIFF_MYERS_CELL_LIMIT,
  runDraftDiff,
  type DraftDiffAlgorithm,
  type DraftDiffDeps,
  type DraftDiffHunk,
  type DraftDiffMode,
  type DraftDiffResult,
  type DraftDiffSideMeta,
  type DraftDiffStats,
  type DraftDiffTruncatedReason,
} from "./phase3-read-tools-diff"
export type {
  AuditLongformHealthDeps,
  AuditLongformHealthResult,
  CanonRiskHealthSummary,
  ChaseDebtHealthSummary,
  DraftsHealthSummary,
  EmotionHealthSummary,
  ForeshadowingHealthSummary,
  LongformDegradedSignal,
  LongformHealthOverallStatus,
} from "./phase3-read-tools-health"

export async function runAuditLongformHealth(
  projectPath: string,
  params: Record<string, unknown> = {},
  depsOverrides?: Partial<AuditLongformHealthDeps>,
): Promise<AuditLongformHealthResult> {
  const toolName = "audit.longform_health"
  assertProjectPath(projectPath, toolName)
  const parsed = parseAuditHealthParams(params, toolName)

  const deps: AuditLongformHealthDeps = {
    loadForeshadowing: loadForeshadowingTracker,
    loadStatus: loadNovelSessionStatus,
    loadSubplotBoard,
    loadEmotionLedger,
    loadEmotionalArcs,
    listDrafts: listChapterDrafts,
    listChapters: (pp) => listScopeFiles(pp, "chapters"),
    loadOutlineModel: async (pp) => {
      const loaded = await loadOutlineModel(pp)
      return { model: loaded.model }
    },
    runContinuityPreflight: (pp, ch, opts) => runContinuityMechanicalPreflight(pp, ch, opts),
    ...depsOverrides,
  }

  const wanted = new Set<LongformHealthSection>(parsed.sectionsRequested)
  const buckets: HealthTriggerBuckets = {
    p0Triggers: [],
    p1Triggers: [],
    p2Triggers: [],
    degradedSignals: [],
  }

  const loaded = await loadHealthSources(
    projectPath,
    wanted,
    parsed.explicitCurrentChapter,
    parsed.volume,
    deps,
    buckets.degradedSignals,
  )
  const windowCtx = resolveHealthChapterWindow(
    loaded,
    parsed.volume,
    parsed.chapterStart,
    parsed.chapterEnd,
    parsed.explicitCurrentChapter,
    buckets.degradedSignals,
  )

  const sections: AuditLongformHealthResult["sections"] = {}
  if (wanted.has("foreshadowing")) {
    sections.foreshadowing = collectForeshadowingHealth(
      loaded.foreshadowingStore,
      windowCtx.hasWindowFilter,
      windowCtx.chapterInWindow,
      windowCtx.effectiveCurrentChapter,
      parsed.topK,
      parsed.includeDetails,
      buckets,
    )
  }
  if (wanted.has("chaseDebt")) {
    sections.chaseDebt = collectChaseDebtHealth(
      loaded.sessionStatus,
      loaded.subplotBoard,
      windowCtx.hasWindowFilter,
      windowCtx.chapterInWindow,
      windowCtx.effectiveCurrentChapter,
      parsed.topK,
      parsed.includeDetails,
      buckets,
    )
  }
  if (wanted.has("emotion")) {
    sections.emotion = collectEmotionHealth(
      loaded.emotionLedger,
      loaded.emotionalArcs,
      windowCtx.hasWindowFilter,
      windowCtx.chapterInWindow,
      parsed.emotionBreakerThreshold,
      parsed.topK,
      parsed.includeDetails,
      buckets,
    )
  }
  if (wanted.has("drafts")) {
    sections.drafts = collectDraftsHealth(
      loaded.drafts,
      windowCtx.hasWindowFilter,
      windowCtx.chapterInWindow,
      parsed.topK,
      parsed.includeDetails,
      buckets,
    )
  }
  // ── 5. canonRisk（强制 readOnly: true，绝不落盘）──────────────────────────
  if (wanted.has("canonRisk")) {
    sections.canonRisk = await collectCanonRiskHealth(
      projectPath,
      windowCtx.effectiveCurrentChapter,
      windowCtx.hasWindowFilter,
      windowCtx.chapterInWindow,
      parsed.topK,
      parsed.includeDetails,
      deps,
      buckets,
    )
  }

  const degradedTriggers = buckets.degradedSignals.length > 0
    ? [`degraded_sources(${buckets.degradedSignals.length})`]
    : []

  // 严格遵守 P0 > P1 > P2 优先级裁决总体健康状态与触发器排序
  const watchTriggers = [...buckets.p1Triggers, ...buckets.p2Triggers, ...degradedTriggers]
  const riskTriggers = [...buckets.p0Triggers, ...watchTriggers]
  const overallStatus: LongformHealthOverallStatus =
    buckets.p0Triggers.length > 0
      ? "at_risk"
      : watchTriggers.length > 0
        ? "watch"
        : "healthy"

  return {
    projectPath,
    overallStatus,
    priorityOrder: ["P0:consistency", "P1:anti_ai", "P2:quality"],
    riskTriggers,
    currentChapter: windowCtx.effectiveCurrentChapter,
    scope: {
      volume: parsed.volume ?? null,
      chapterStart: parsed.chapterStart ?? null,
      chapterEnd: parsed.chapterEnd ?? null,
      matchedChapters: windowCtx.volumeChapterSet !== null ? windowCtx.volumeChapterSet.size : null,
    },
    sectionsRequested: parsed.sectionsRequested,
    topK: parsed.topK,
    includeDetails: parsed.includeDetails,
    emotionBreakerThreshold: parsed.emotionBreakerThreshold,
    sections,
    degradedSignals: buckets.degradedSignals,
    meta: READ_ONLY_META,
  }
}
