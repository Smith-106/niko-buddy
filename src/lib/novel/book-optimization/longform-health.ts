// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * 整书质量门优化 — 纯领域内长篇健康风险摘要（只读、零 MCP 跨层回环）。
 *
 * 直接调用 `src/lib/novel/*` 领域原语聚合 5 项全书风险告警：
 * 1. 严重超期未回收伏笔；
 * 2. 超期追读债；
 * 3. 超期支线；
 * 4. 情绪账本熔断；
 * 5. Canon 正史库机械一致性错误。
 */

import { logger, toErrorMessage } from "@/lib/utils"
import { listScopeFiles } from "../agent-tools"
import { parseChapterOrdinal } from "../chapter/chapter-typography"
import { isDraftChapterFile } from "../chapter/chapter-utils"
import { EMOTION_CB_THRESHOLD } from "../chapter/deep-chapter-runtime-support"
import { listChapterDrafts, readDraftChapterNumber } from "../chapter/draft-manager"
import type { ChapterDraft } from "../lifecycle-types"
import {
  checkEmotionCircuitBreaker,
  getCircuitBreakerStatus,
  loadEmotionBreakerRoleScope,
  loadEmotionLedger,
  type EmotionCircuitBreakerOptions,
  type EmotionLedgerStore,
} from "../planning/emotion-ledger"
import { analyzeForeshadowingDebt } from "../planning/foreshadowing-debt"
import {
  getForeshadowingWatermark,
  loadForeshadowingTracker,
  type ForeshadowingStore,
} from "../planning/foreshadowing-tracker"
import { loadNovelSessionStatus, type NovelSessionStatus } from "../novel-session-status"
import { runContinuityMechanicalPreflight, type NovelReviewResult } from "../review/review-adapter"
import { loadSubplotBoard, type SubplotBoardStore } from "../planning/subplot-board"

export interface LongformHealthWarningDeps {
  listChapters: (projectPath: string) => Promise<Array<{ name: string; path: string }>>
  loadForeshadowing: (projectPath: string) => Promise<ForeshadowingStore>
  loadStatus: (projectPath: string) => Promise<NovelSessionStatus | null>
  loadSubplotBoard: (projectPath: string) => Promise<SubplotBoardStore>
  loadEmotionLedger: (projectPath: string) => Promise<EmotionLedgerStore>
  loadEmotionBreakerScope?: (projectPath: string) => Promise<EmotionCircuitBreakerOptions>
  listDrafts: (projectPath: string) => Promise<ChapterDraft[]>
  runContinuityPreflight: (
    projectPath: string,
    chapterNumber?: number,
    options?: {
      readOnly?: boolean
      includeNonBlockingAudit?: boolean
      prefetchedSources?: {
        foreshadowing?: ForeshadowingStore
        subplotBoard?: SubplotBoardStore
      }
    },
  ) => Promise<NovelReviewResult[]>
}

function resolveChapterFileNumber(name: string): number | undefined {
  const stem = name.replace(/\.md$/i, "")
  const ordinal = parseChapterOrdinal(stem)
  if (ordinal !== null && Number.isSafeInteger(ordinal) && ordinal > 0) return ordinal
  const fromDraft = readDraftChapterNumber(stem)
  if (fromDraft !== undefined) return fromDraft
  const digits = /(\d+)/.exec(stem)
  if (!digits) return undefined
  const num = Number(digits[1])
  return Number.isSafeInteger(num) && num > 0 ? num : undefined
}

async function safeLoadSource<T>(
  projectPath: string,
  source: string,
  loader: () => Promise<T>,
  fallback: T,
): Promise<{ value: T; ok: boolean }> {
  try {
    return { value: await loader(), ok: true }
  } catch (err) {
    logger.warn("book-optimization-preflight", `longform health source unavailable: ${source}`, {
      projectPath,
      source,
      error: toErrorMessage(err),
    })
    return { value: fallback, ok: false }
  }
}

function computeEffectiveCurrentChapter(
  chapters: Array<{ name: string; path: string }>,
  foreshadowingStore: ForeshadowingStore,
  sessionStatus: NovelSessionStatus | null,
  drafts: ChapterDraft[],
): number {
  let maxFormal = 0
  for (const ch of chapters) {
    if (isDraftChapterFile(ch.name)) continue
    const num = resolveChapterFileNumber(ch.name)
    if (num !== undefined && num > maxFormal) maxFormal = num
  }
  const watermark = getForeshadowingWatermark(
    Array.isArray(foreshadowingStore.items) ? foreshadowingStore.items : [],
  )
  const statusChapter = sessionStatus?.current_task?.chapter_number ?? 0
  let maxDraftChapter = 0
  for (const draft of drafts) {
    const num = readDraftChapterNumber(draft.chapterName) ?? 0
    if (num > maxDraftChapter) maxDraftChapter = num
  }
  return Math.max(maxFormal, watermark, statusChapter, maxDraftChapter)
}

/**
 * 采集整书初筛所需的长篇健康风险摘要（只读、best-effort，单项失败自动降级）。
 */
export async function collectLongformHealthWarnings(
  projectPath: string,
  depsOverrides?: Partial<LongformHealthWarningDeps>,
): Promise<string[]> {
  const deps: LongformHealthWarningDeps = {
    listChapters: (pp) => listScopeFiles(pp, "chapters"),
    loadForeshadowing: loadForeshadowingTracker,
    loadStatus: loadNovelSessionStatus,
    loadSubplotBoard,
    loadEmotionLedger,
    loadEmotionBreakerScope: loadEmotionBreakerRoleScope,
    listDrafts: listChapterDrafts,
    runContinuityPreflight: (pp, ch, opts) => runContinuityMechanicalPreflight(pp, ch, opts),
    ...depsOverrides,
  }

  const [chaptersRes, foreshadowingRes, statusRes, subplotRes, emotionRes, draftsRes, breakerScopeRes] = await Promise.all([
    safeLoadSource(projectPath, "chapters", () => deps.listChapters(projectPath), []),
    safeLoadSource(projectPath, "foreshadowingTracker", () => deps.loadForeshadowing(projectPath), {
      items: [],
      lastUpdated: "",
    }),
    safeLoadSource(projectPath, "sessionStatus", () => deps.loadStatus(projectPath), null),
    safeLoadSource(projectPath, "subplotBoard", () => deps.loadSubplotBoard(projectPath), {
      items: [],
      lastUpdated: "",
    }),
    safeLoadSource(projectPath, "emotionLedger", () => deps.loadEmotionLedger(projectPath), {
      entries: [],
      lastUpdated: "",
    }),
    safeLoadSource(projectPath, "chapterDrafts", () => deps.listDrafts(projectPath), []),
    typeof deps.loadEmotionBreakerScope === "function"
      ? safeLoadSource<EmotionCircuitBreakerOptions>(
          projectPath,
          "emotionBreakerScope",
          () => deps.loadEmotionBreakerScope!(projectPath),
          {},
        )
      : Promise.resolve({ value: {} as EmotionCircuitBreakerOptions, ok: true }),
  ])
  const breakerScope = breakerScopeRes.value

  const effectiveCurrentChapter = computeEffectiveCurrentChapter(
    chaptersRes.value,
    foreshadowingRes.value,
    statusRes.value,
    draftsRes.value,
  )

  const warnings: string[] = []

  const foreshadowingReport = analyzeForeshadowingDebt(
    {
      items: Array.isArray(foreshadowingRes.value.items) ? foreshadowingRes.value.items : [],
      lastUpdated: foreshadowingRes.value.lastUpdated ?? "",
    },
    effectiveCurrentChapter,
  )
  if (foreshadowingReport.criticalCount > 0) {
    warnings.push(`全书存在 ${foreshadowingReport.criticalCount} 条严重超期未回收伏笔`)
  }

  const rawDebts = Array.isArray(statusRes.value?.chase_debt?.debts)
    ? statusRes.value!.chase_debt!.debts
    : []
  const overdueDebts = rawDebts.filter(
    (d) =>
      d.status === "overdue"
      || (d.status === "active" && effectiveCurrentChapter > 0 && d.due_chapter < effectiveCurrentChapter),
  ).length
  if (overdueDebts > 0) {
    warnings.push(`全书存在 ${overdueDebts} 条超期追读债`)
  }

  const rawSubplots = Array.isArray(subplotRes.value.items) ? subplotRes.value.items : []
  const overdueSubplots = rawSubplots.filter(
    (s) =>
      s.status !== "resolved"
      && !s.abandoned
      && s.targetResolutionChapter !== undefined
      && effectiveCurrentChapter > 0
      && effectiveCurrentChapter > s.targetResolutionChapter,
  ).length
  if (overdueSubplots > 0) {
    warnings.push(`全书存在 ${overdueSubplots} 条超期支线`)
  }

  const scopedLedger: EmotionLedgerStore = {
    entries: Array.isArray(emotionRes.value.entries) ? emotionRes.value.entries : [],
    lastUpdated: emotionRes.value.lastUpdated ?? "",
  }
  const breakerCheck = checkEmotionCircuitBreaker(
    scopedLedger,
    EMOTION_CB_THRESHOLD,
    effectiveCurrentChapter,
    breakerScope,
  )
  if (breakerCheck.tripped) {
    const breakerStatus = getCircuitBreakerStatus(
      scopedLedger,
      EMOTION_CB_THRESHOLD,
      effectiveCurrentChapter,
      breakerScope,
    )
    warnings.push(`情绪账本已触发熔断：${breakerStatus.reason}`)
  }

  if (effectiveCurrentChapter >= 1) {
    const prefetchedSources: {
      foreshadowing?: ForeshadowingStore
      subplotBoard?: SubplotBoardStore
    } = {}
    if (foreshadowingRes.ok) prefetchedSources.foreshadowing = foreshadowingRes.value
    if (subplotRes.ok) prefetchedSources.subplotBoard = subplotRes.value

    const continuityRes = await safeLoadSource(
      projectPath,
      "continuityPreflight",
      () =>
        deps.runContinuityPreflight(projectPath, effectiveCurrentChapter, {
          readOnly: true,
          includeNonBlockingAudit: true,
          ...(Object.keys(prefetchedSources).length > 0 ? { prefetchedSources } : {}),
        }),
      [],
    )
    const canonErrorCount = continuityRes.value.filter(
      (f) => f.evidence !== "engine_error" && f.evidence !== "audit_error" && f.severity === "error",
    ).length
    if (canonErrorCount > 0) {
      warnings.push(`Canon 正史库检测到 ${canonErrorCount} 项一致性错误`)
    }
  }

  return warnings
}
