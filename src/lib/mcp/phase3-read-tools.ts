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
import { isDraftChapterFile, listChapterDrafts, listSnapshots } from "@/lib/novel/chapter"
import { loadEmotionBreakerRoleScope, loadEmotionLedger, loadEmotionalArcs } from "@/lib/novel/character"
import { collectReadyDraftGapStats, evaluateFormalMemoryGapWarning, loadNovelSessionStatus, type FormalMemoryGapWarning } from "@/lib/novel/control-plane"
import { loadOutlineModel } from "@/lib/novel/director"
import { loadForeshadowingTracker } from "@/lib/novel/memory"
import { runContinuityMechanicalPreflight } from "@/lib/novel/review"
import { listScopeFiles } from "@/lib/novel/tools"
import { logger, toErrorMessage } from "@/lib/utils"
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
  safeLoadHealthSource,
  type AuditLongformHealthDeps,
  type AuditLongformHealthResult,
  type HealthTriggerBuckets,
  type LongformDegradedSignal,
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

async function loadHealthSourcesAndOptionalPreflight(
  projectPath: string,
  wanted: ReadonlySet<LongformHealthSection>,
  explicitCurrentChapter: number | undefined,
  volume: number | undefined,
  deps: AuditLongformHealthDeps,
  hasCustomPreflight: boolean,
  degradedSignals: LongformDegradedSignal[],
) {
  const canParallelPreflight =
    wanted.has("canonRisk")
    && explicitCurrentChapter !== undefined
    && explicitCurrentChapter >= 1

  // 当 explicitCurrentChapter 已知且使用默认 preflight 时，共享 foreshadowing / subplotBoard
  // 读取 Promise，在并发跑 preflight 与 loadHealthSources 的同时消除文件双读。
  const sharedPromises =
    canParallelPreflight && !hasCustomPreflight
      ? {
          ...(wanted.has("foreshadowing") ? { foreshadowing: deps.loadForeshadowing(projectPath) } : {}),
          ...(wanted.has("chaseDebt") ? { subplotBoard: deps.loadSubplotBoard(projectPath) } : {}),
        }
      : undefined
  const hasSharedSources = Boolean(sharedPromises?.foreshadowing || sharedPromises?.subplotBoard)
  const preflightDegraded: LongformDegradedSignal[] = []

  const [loaded, prefetchedCanonFindings] = await Promise.all([
    loadHealthSources(
      projectPath,
      wanted,
      explicitCurrentChapter,
      volume,
      deps,
      degradedSignals,
      sharedPromises,
    ),
    canParallelPreflight
      ? safeLoadHealthSource(
          "continuityPreflight",
          "canonRisk",
          () =>
            deps.runContinuityPreflight(
              projectPath,
              explicitCurrentChapter,
              hasSharedSources
                ? { readOnly: true, includeNonBlockingAudit: true, prefetchedSources: sharedPromises }
                : { readOnly: true, includeNonBlockingAudit: true },
            ),
          [],
          preflightDegraded,
        )
      : Promise.resolve(null),
  ])
  return { loaded, prefetchedCanonFindings, preflightDegraded }
}

function resolveEmotionReferenceChapter(
  windowCtx: ReturnType<typeof resolveHealthChapterWindow>,
  parsed: ReturnType<typeof parseAuditHealthParams>,
): number {
  let refChapter = windowCtx.effectiveCurrentChapter
  if (parsed.chapterEnd !== undefined && parsed.chapterEnd < refChapter) {
    refChapter = parsed.chapterEnd
  }
  if (windowCtx.volumeChapterSet !== null && windowCtx.volumeChapterSet.size > 0) {
    let maxVolChapter = 0
    for (const ch of windowCtx.volumeChapterSet) {
      if (ch > maxVolChapter) maxVolChapter = ch
    }
    if (maxVolChapter > 0 && maxVolChapter < refChapter) {
      refChapter = maxVolChapter
    }
  }
  return refChapter
}

async function collectAuditLongformSections(params: {
  projectPath: string
  wanted: ReadonlySet<LongformHealthSection>
  parsed: ReturnType<typeof parseAuditHealthParams>
  loaded: Awaited<ReturnType<typeof loadHealthSources>>
  windowCtx: ReturnType<typeof resolveHealthChapterWindow>
  deps: AuditLongformHealthDeps
  buckets: HealthTriggerBuckets
  hasCustomPreflight: boolean
  prefetchedCanonFindings: Awaited<ReturnType<typeof runContinuityMechanicalPreflight>> | null
  preflightDegraded: LongformDegradedSignal[]
}): Promise<AuditLongformHealthResult["sections"]> {
  const {
    projectPath,
    wanted,
    parsed,
    loaded,
    windowCtx,
    deps,
    buckets,
    hasCustomPreflight,
    prefetchedCanonFindings,
    preflightDegraded,
  } = params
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
      resolveEmotionReferenceChapter(windowCtx, parsed),
      loaded.emotionBreakerScope,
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
    if (preflightDegraded.length > 0) {
      buckets.degradedSignals.push(...preflightDegraded)
    }
    const postPrefetchedSources =
      prefetchedCanonFindings === null
      && !hasCustomPreflight
      && (loaded.foreshadowingLoadedOk || loaded.subplotBoardLoadedOk)
        ? {
            ...(loaded.foreshadowingLoadedOk ? { foreshadowing: loaded.foreshadowingStore } : {}),
            ...(loaded.subplotBoardLoadedOk ? { subplotBoard: loaded.subplotBoard } : {}),
          }
        : undefined
    sections.canonRisk = await collectCanonRiskHealth(
      projectPath,
      windowCtx.effectiveCurrentChapter,
      windowCtx.hasWindowFilter,
      windowCtx.chapterInWindow,
      parsed.topK,
      parsed.includeDetails,
      deps,
      buckets,
      prefetchedCanonFindings !== null
        ? { rawFindings: prefetchedCanonFindings }
        : postPrefetchedSources
          ? { prefetchedSources: postPrefetchedSources }
          : undefined,
    )
  }
  return sections
}

async function safeAuditGapRead<T>(
  label: string,
  fn: () => Promise<T>,
  fallback: T,
): Promise<T> {
  try {
    return await fn()
  } catch (err) {
    logger.warn("mcp:audit-longform-health", label, { error: toErrorMessage(err) })
    return fallback
  }
}

async function computeAuditMemoryGapWarning(params: {
  projectPath: string
  wanted: ReadonlySet<LongformHealthSection>
  explicitCurrentChapter: number | undefined
  loaded: Awaited<ReturnType<typeof loadHealthSources>>
  depsOverrides?: Partial<AuditLongformHealthDeps>
  buckets: HealthTriggerBuckets
}): Promise<FormalMemoryGapWarning | null> {
  const { projectPath, wanted, explicitCurrentChapter, loaded, depsOverrides, buckets } = params
  if (!wanted.has("drafts") && explicitCurrentChapter !== undefined) return null
  const readyStats = collectReadyDraftGapStats(loaded.drafts, loaded.sessionStatus)
  if (readyStats.readyDraftCount < 2) return null

  let finalChapterCount = 0
  if (explicitCurrentChapter === undefined) {
    finalChapterCount = loaded.chapters.filter((ch) => !isDraftChapterFile(ch.name)).length
  } else if (depsOverrides?.listChapters) {
    const chs = await safeAuditGapRead("listChapters for memory gap", () => depsOverrides.listChapters!(projectPath), [])
    finalChapterCount = chs.filter((ch) => !isDraftChapterFile(ch.name)).length
  } else {
    return null
  }

  const snapshotCount = depsOverrides?.listSnapshots
    ? await safeAuditGapRead(
        "listSnapshots override for memory gap",
        async () => (await depsOverrides.listSnapshots!(projectPath)).length,
        null,
      )
    : await safeAuditGapRead(
        "listSnapshots for memory gap",
        async () => (await listSnapshots(projectPath)).length,
        null,
      )
  const arcBeatCount = wanted.has("emotion") ? loaded.emotionalArcs.beats.length : null
  const warning = evaluateFormalMemoryGapWarning({
    readyDraftCount: readyStats.readyDraftCount,
    finalChapterCount,
    snapshotCount,
    arcBeatCount,
    maxReadyChapterNumber: readyStats.maxReadyChapterNumber,
  })
  if (warning) {
    buckets.p1Triggers.push(
      `P1:formal_memory_gap(ready=${warning.readyDraftCount},final=${warning.finalChapterCount})`,
    )
  }
  return warning
}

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
    loadEmotionBreakerScope: loadEmotionBreakerRoleScope,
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

  const hasCustomPreflight = depsOverrides?.runContinuityPreflight !== undefined
  const { loaded, prefetchedCanonFindings, preflightDegraded } =
    await loadHealthSourcesAndOptionalPreflight(
      projectPath,
      wanted,
      parsed.explicitCurrentChapter,
      parsed.volume,
      deps,
      hasCustomPreflight,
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

  const sections = await collectAuditLongformSections({
    projectPath,
    wanted,
    parsed,
    loaded,
    windowCtx,
    deps,
    buckets,
    hasCustomPreflight,
    prefetchedCanonFindings,
    preflightDegraded,
  })

  const memoryGapWarning = await computeAuditMemoryGapWarning({
    projectPath,
    wanted,
    explicitCurrentChapter: parsed.explicitCurrentChapter,
    loaded,
    depsOverrides,
    buckets,
  })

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
    memoryGapWarning,
    degradedSignals: buckets.degradedSignals,
    meta: READ_ONLY_META,
  }
}
