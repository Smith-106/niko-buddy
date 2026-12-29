// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * phase3-read-tools-health.ts — `audit.longform_health` 类型定义与各维度只读健康诊断采集器。
 */

import type { Subplot, SubplotBoardStore, SubplotStatus } from "@/lib/novel/canon"
import {
  EMOTION_CB_THRESHOLD,
  draftNeedsGateReview,
  getDraftGateStatus,
  isDraftChapterFile,
  readDraftChapterNumber,
} from "@/lib/novel/chapter"
import {
  checkEmotionCircuitBreaker,
  getCircuitBreakerStatus,
  getTopEmotionalDebt,
  type EmotionCircuitBreakerOptions,
  type EmotionLedgerEntry,
  type EmotionLedgerStore,
  type EmotionalArcBeat,
  type EmotionalArcStore,
} from "@/lib/novel/character"
import type {
  ChapterDraft,
  ChaseDebt,
  ChaseDebtStatus,
  ChaseDebtType,
  FormalMemoryGapWarning,
  NovelSessionStatus,
} from "@/lib/novel/control-plane"
import { flattenOutlineChapters, type OutlineModel } from "@/lib/novel/director"
import {
  analyzeForeshadowingDebt,
  classifyForeshadowingDebtItem,
  getForeshadowingWatermark,
  type Foreshadowing,
  type ForeshadowingDebtItem,
  type ForeshadowingDebtReport,
  type ForeshadowingStore,
} from "@/lib/novel/memory"
import type { NovelReviewResult } from "@/lib/novel/review"
import { logger } from "@/lib/utils"
import {
  assertObjectParams,
  errorMessageOf,
  LONGFORM_HEALTH_SECTIONS,
  MAX_CHAPTER_NUMBER,
  MAX_VOLUME_NUMBER,
  READ_ONLY_META,
  readOptionalBoolean,
  readOptionalFiniteNumberInRange,
  readOptionalIntInRange,
  resolveChapterFileNumber,
  type LongformHealthSection,
} from "./phase3-read-tools-shared"

const LONGFORM_HEALTH_SECTION_SET: ReadonlySet<string> = new Set(LONGFORM_HEALTH_SECTIONS)
const AUDIT_LONGFORM_HEALTH_KEYS = new Set([
  "currentChapter",
  "chapterStart",
  "chapterEnd",
  "volume",
  "sections",
  "topK",
  "includeDetails",
  "emotionBreakerThreshold",
])
const AUDIT_DEFAULT_TOP_K = 10
const AUDIT_MAX_TOP_K = 50
const AUDIT_MIN_BREAKER = -10.0
const AUDIT_MAX_BREAKER = 0.0
const SUBPLOT_DORMANT_CHAPTER_GAP = 5

export type LongformHealthOverallStatus = "at_risk" | "watch" | "healthy"

export interface LongformDegradedSignal {
  source: string
  section: LongformHealthSection | "scope"
  error: string
}

export interface ForeshadowingHealthSummary {
  total: number
  totalUnresolved: number
  criticalCount: number
  scheduledCriticalCount: number
  unscheduledCount: number
  unscheduledHintCount: number
  warningCount: number
  debtScore: number
  informationalHint?: string
  topItems: Array<{
    id: string
    name: string
    status: ForeshadowingDebtItem["status"]
    plantedChapter: number
    chaptersSincePlanted: number
    debtLevel: ForeshadowingDebtItem["debtLevel"]
    horizon?: ForeshadowingDebtItem["horizon"]
    nextTouchChapter?: number
    targetPayoffRange?: [number, number]
    chaptersUntilDue?: number
    description?: string
  }>
}

export interface ChaseDebtHealthSummary {
  activeDebts: number
  overdueDebts: number
  totalDebtAmount: number
  activeSubplots: number
  pausedSubplots: number
  overdueSubplots: number
  dormantSubplots: number
  topDebts: Array<{
    id: string
    debtType: ChaseDebtType
    status: ChaseDebtStatus
    sourceChapter: number
    dueChapter: number
    currentAmount: number
    ref?: string
  }>
  topSubplots: Array<{
    id: string
    title: string
    status: SubplotStatus
    startChapter: number
    lastSeenChapter?: number
    targetResolutionChapter?: number
    overdue: boolean
    dormant: boolean
    summary?: string
  }>
}

export interface EmotionHealthSummary {
  trackedCharacters: number
  arcBeatCount: number
  breakerThreshold: number
  breakerStatus: "tripped" | "armed" | "open"
  breakerTripped: boolean
  breakerReason: string
  excludedBreakerCharacters?: string[]
  lowestNetValue: number | null
  topDebtCharacters: Array<{
    characterName: string
    netValue: number
    valence: number
    arousal: number
    dominance: number
    lastUpdatedChapter: number
    historyCount: number
  }>
  recentArcBeats?: EmotionalArcBeat[]
}

export interface DraftsHealthSummary {
  totalDrafts: number
  activeDrafts: number
  needsGateReviewCount: number
  partialCount: number
  blockedCount: number
  manualReviewCount: number
  unassessedCount: number
  maxRevisionRound: number
  topDrafts: Array<{
    draftId: string
    chapterName: string
    chapterNumber: number | null
    status: ChapterDraft["status"]
    gateStatus: string
    needsGateReview: boolean
    partial: boolean
    revisionRound: number
    chars?: number
  }>
}

export interface CanonRiskHealthSummary {
  checkedChapter: number | null
  p0Blocked: boolean
  errorCount: number
  warningCount: number
  infoCount: number
  dataGapCount: number
  topFindings: Array<{
    severity: NovelReviewResult["severity"]
    type: string
    message: string
    chapter?: number
    subtype?: string
    evidence?: string
    suggestion?: string
  }>
}

export interface AuditLongformHealthResult {
  projectPath: string
  overallStatus: LongformHealthOverallStatus
  priorityOrder: readonly ["P0:consistency", "P1:anti_ai", "P2:quality"]
  riskTriggers: string[]
  currentChapter: number
  scope: {
    volume: number | null
    chapterStart: number | null
    chapterEnd: number | null
    matchedChapters: number | null
  }
  sectionsRequested: LongformHealthSection[]
  topK: number
  includeDetails: boolean
  emotionBreakerThreshold: number
  sections: {
    foreshadowing?: ForeshadowingHealthSummary
    chaseDebt?: ChaseDebtHealthSummary
    emotion?: EmotionHealthSummary
    drafts?: DraftsHealthSummary
    canonRisk?: CanonRiskHealthSummary
  }
  memoryGapWarning: FormalMemoryGapWarning | null
  degradedSignals: LongformDegradedSignal[]
  meta: typeof READ_ONLY_META
}

export interface AuditLongformHealthDeps {
  loadForeshadowing: (projectPath: string) => Promise<ForeshadowingStore>
  loadStatus: (projectPath: string) => Promise<NovelSessionStatus | null>
  loadSubplotBoard: (projectPath: string) => Promise<SubplotBoardStore>
  loadEmotionLedger: (projectPath: string) => Promise<EmotionLedgerStore>
  loadEmotionalArcs: (projectPath: string) => Promise<EmotionalArcStore>
  loadEmotionBreakerScope?: (projectPath: string) => Promise<EmotionCircuitBreakerOptions>
  listDrafts: (projectPath: string) => Promise<ChapterDraft[]>
  listChapters: (projectPath: string) => Promise<Array<{ name: string; path: string }>>
  listSnapshots?: (projectPath: string) => Promise<Array<{ chapterNumber: number }>>
  loadOutlineModel: (projectPath: string) => Promise<{ model: OutlineModel | null }>
  runContinuityPreflight: (
    projectPath: string,
    chapterNumber?: number,
    options?: {
      readOnly?: boolean
      includeNonBlockingAudit?: boolean
      prefetchedSources?: {
        foreshadowing?: ForeshadowingStore | Promise<ForeshadowingStore>
        subplotBoard?: SubplotBoardStore | Promise<SubplotBoardStore>
      }
    },
  ) => Promise<NovelReviewResult[]>
}

const DEBT_RANK: Record<ForeshadowingDebtItem["debtLevel"], number> = {
  critical: 0,
  warning: 1,
  normal: 2,
}

const SEVERITY_RANK: Record<NovelReviewResult["severity"], number> = {
  error: 0,
  warning: 1,
  info: 2,
}

export interface HealthTriggerBuckets {
  p0Triggers: string[]
  p1Triggers: string[]
  p2Triggers: string[]
  degradedSignals: LongformDegradedSignal[]
}

export function parseHealthSections(raw: unknown, toolName: string): LongformHealthSection[] {
  if (raw === undefined || raw === null) return [...LONGFORM_HEALTH_SECTIONS]
  if (!Array.isArray(raw)) {
    throw new Error(`${toolName} 的 sections 必须是非空数组`)
  }
  if (raw.length === 0) {
    throw new Error(`${toolName} 的 sections 不能为空数组`)
  }
  if (raw.length > LONGFORM_HEALTH_SECTIONS.length) {
    throw new Error(`${toolName} 的 sections 最多包含 ${LONGFORM_HEALTH_SECTIONS.length} 项`)
  }
  const deduped: LongformHealthSection[] = []
  const seen = new Set<string>()
  for (let i = 0; i < raw.length; i += 1) {
    const item = raw[i]
    if (typeof item !== "string" || !LONGFORM_HEALTH_SECTION_SET.has(item)) {
      throw new Error(
        `${toolName} 的 sections[${i}] 非法：${String(item)}（合法值：${LONGFORM_HEALTH_SECTIONS.join(" / ")}）`,
      )
    }
    if (!seen.has(item)) {
      seen.add(item)
      deduped.push(item as LongformHealthSection)
    }
  }
  return deduped
}

export function parseAuditHealthParams(params: Record<string, unknown>, toolName: string) {
  assertObjectParams(params, AUDIT_LONGFORM_HEALTH_KEYS, toolName)

  const explicitCurrentChapter = readOptionalIntInRange(params, "currentChapter", 1, MAX_CHAPTER_NUMBER, toolName)
  const chapterStart = readOptionalIntInRange(params, "chapterStart", 1, MAX_CHAPTER_NUMBER, toolName)
  const chapterEnd = readOptionalIntInRange(params, "chapterEnd", 1, MAX_CHAPTER_NUMBER, toolName)
  const volume = readOptionalIntInRange(params, "volume", 1, MAX_VOLUME_NUMBER, toolName)

  if (volume !== undefined && (chapterStart !== undefined || chapterEnd !== undefined)) {
    throw new Error(`${toolName}: volume 与 chapterStart/chapterEnd 互斥`)
  }
  if (chapterStart !== undefined && chapterEnd !== undefined && chapterStart > chapterEnd) {
    throw new Error(`${toolName}: chapterStart (${chapterStart}) 不能大于 chapterEnd (${chapterEnd})`)
  }

  return {
    explicitCurrentChapter,
    chapterStart,
    chapterEnd,
    volume,
    sectionsRequested: parseHealthSections(params.sections, toolName),
    topK: readOptionalIntInRange(params, "topK", 1, AUDIT_MAX_TOP_K, toolName) ?? AUDIT_DEFAULT_TOP_K,
    includeDetails: readOptionalBoolean(params, "includeDetails", toolName) ?? false,
    emotionBreakerThreshold:
      readOptionalFiniteNumberInRange(params, "emotionBreakerThreshold", AUDIT_MIN_BREAKER, AUDIT_MAX_BREAKER, toolName)
      ?? EMOTION_CB_THRESHOLD,
  }
}

export async function safeLoadHealthSource<T>(
  source: string,
  section: LongformHealthSection | "scope",
  fn: () => Promise<T>,
  fallback: T,
  degradedSignals: LongformDegradedSignal[],
): Promise<T> {
  try {
    return await fn()
  } catch (err) {
    degradedSignals.push({ source, section, error: errorMessageOf(err) })
    return fallback
  }
}

export async function loadHealthSources(
  projectPath: string,
  wanted: ReadonlySet<LongformHealthSection>,
  explicitCurrentChapter: number | undefined,
  volume: number | undefined,
  deps: AuditLongformHealthDeps,
  degradedSignals: LongformDegradedSignal[],
  sharedPromises?: {
    foreshadowing?: Promise<ForeshadowingStore>
    subplotBoard?: Promise<SubplotBoardStore>
  },
) {
  const slotDegraded: LongformDegradedSignal[][] = [[], [], [], [], [], [], [], []]
  const safeLoadSlot = <T>(
    slot: number,
    source: string,
    section: LongformHealthSection | "scope",
    fn: () => Promise<T>,
    fallback: T,
  ) => safeLoadHealthSource(source, section, fn, fallback, slotDegraded[slot]!)

  // 解析卷范围（若指定 volume）与基线章号所需只读数据；各源错误按固定声明顺序合并，消除微任务竞态
  const [
    chapters,
    outlineLoaded,
    foreshadowingStore,
    sessionStatus,
    subplotBoard,
    emotionLedger,
    emotionalArcs,
    drafts,
    emotionBreakerScope,
  ] = await Promise.all([
    explicitCurrentChapter === undefined
      ? safeLoadSlot(0, "chapters", "scope", () => deps.listChapters(projectPath), [] as Array<{ name: string; path: string }>)
      : Promise.resolve([] as Array<{ name: string; path: string }>),
    volume !== undefined
      ? safeLoadSlot(1, "outlineModel", "scope", () => deps.loadOutlineModel(projectPath), { model: null })
      : Promise.resolve({ model: null as OutlineModel | null }),
    wanted.has("foreshadowing") || explicitCurrentChapter === undefined
      ? safeLoadSlot<ForeshadowingStore>(
          2,
          "foreshadowingTracker",
          "foreshadowing",
          () => sharedPromises?.foreshadowing ?? deps.loadForeshadowing(projectPath),
          { items: [], lastUpdated: "" },
        )
      : Promise.resolve<ForeshadowingStore>({ items: [], lastUpdated: "" }),
    wanted.has("chaseDebt") || explicitCurrentChapter === undefined
      ? safeLoadSlot<NovelSessionStatus | null>(3, "sessionStatus", "chaseDebt", () => deps.loadStatus(projectPath), null)
      : Promise.resolve<NovelSessionStatus | null>(null),
    wanted.has("chaseDebt")
      ? safeLoadSlot<SubplotBoardStore>(
          4,
          "subplotBoard",
          "chaseDebt",
          () => sharedPromises?.subplotBoard ?? deps.loadSubplotBoard(projectPath),
          { items: [], lastUpdated: "" },
        )
      : Promise.resolve<SubplotBoardStore>({ items: [], lastUpdated: "" }),
    wanted.has("emotion")
      ? safeLoadSlot<EmotionLedgerStore>(
          5,
          "emotionLedger",
          "emotion",
          () => deps.loadEmotionLedger(projectPath),
          { entries: [], lastUpdated: "" },
        )
      : Promise.resolve<EmotionLedgerStore>({ entries: [], lastUpdated: "" }),
    wanted.has("emotion")
      ? safeLoadSlot<EmotionalArcStore>(
          6,
          "emotionalArcs",
          "emotion",
          () => deps.loadEmotionalArcs(projectPath),
          { beats: [], lastUpdated: "" },
        )
      : Promise.resolve<EmotionalArcStore>({ beats: [], lastUpdated: "" }),
    wanted.has("drafts") || explicitCurrentChapter === undefined
      ? safeLoadSlot<ChapterDraft[]>(7, "chapterDrafts", "drafts", () => deps.listDrafts(projectPath), [])
      : Promise.resolve<ChapterDraft[]>([]),
    wanted.has("emotion") && typeof deps.loadEmotionBreakerScope === "function"
      ? deps.loadEmotionBreakerScope(projectPath).catch((err) => {
          logger.warn("mcp:audit-longform-health", "emotion breaker scope fallback", {
            projectPath,
            error: errorMessageOf(err),
          })
          return {} as EmotionCircuitBreakerOptions
        })
      : Promise.resolve<EmotionCircuitBreakerOptions>({}),
  ])
  for (const list of slotDegraded) {
    if (list.length > 0) degradedSignals.push(...list)
  }
  const foreshadowingLoadedOk =
    (wanted.has("foreshadowing") || explicitCurrentChapter === undefined) && slotDegraded[2]!.length === 0
  const subplotBoardLoadedOk = wanted.has("chaseDebt") && slotDegraded[4]!.length === 0

  return {
    chapters,
    outlineLoaded,
    foreshadowingStore,
    foreshadowingLoadedOk,
    sessionStatus,
    subplotBoard,
    subplotBoardLoadedOk,
    emotionLedger,
    emotionalArcs,
    drafts,
    emotionBreakerScope,
  }
}

export function resolveHealthChapterWindow(
  loaded: Omit<Awaited<ReturnType<typeof loadHealthSources>>, "emotionBreakerScope"> & {
    emotionBreakerScope?: EmotionCircuitBreakerOptions
  },
  volume: number | undefined,
  chapterStart: number | undefined,
  chapterEnd: number | undefined,
  explicitCurrentChapter: number | undefined,
  degradedSignals: LongformDegradedSignal[],
) {
  let volumeChapterSet: Set<number> | null = null
  if (volume !== undefined) {
    volumeChapterSet = new Set<number>()
    if (loaded.outlineLoaded.model) {
      for (const ch of flattenOutlineChapters(loaded.outlineLoaded.model)) {
        if (ch.volume === volume && Number.isSafeInteger(ch.chapter) && ch.chapter > 0) {
          volumeChapterSet.add(ch.chapter)
        }
      }
    } else {
      degradedSignals.push({
        source: "outlineModel",
        section: "scope",
        error: `volume=${volume} 过滤所需的大纲模型缺失，无法映射卷内章节`,
      })
    }
  }

  const hasWindowFilter = volume !== undefined || chapterStart !== undefined || chapterEnd !== undefined
  const chapterInWindow = (chapter: number | null | undefined): boolean => {
    if (!hasWindowFilter) return true
    if (chapter === null || chapter === undefined || !Number.isFinite(chapter)) return false
    if (volumeChapterSet !== null) return volumeChapterSet.has(chapter)
    if (chapterStart !== undefined && chapter < chapterStart) return false
    if (chapterEnd !== undefined && chapter > chapterEnd) return false
    return true
  }

  let effectiveCurrentChapter = explicitCurrentChapter ?? 0
  if (explicitCurrentChapter === undefined) {
    let maxFormal = 0
    for (const ch of loaded.chapters) {
      if (isDraftChapterFile(ch.name)) continue
      const num = resolveChapterFileNumber(ch.name)
      if (num !== undefined && num > maxFormal) maxFormal = num
    }
    const watermark = getForeshadowingWatermark(
      Array.isArray(loaded.foreshadowingStore.items) ? loaded.foreshadowingStore.items : [],
    )
    const statusChapter = loaded.sessionStatus?.current_task?.chapter_number ?? 0
    let maxDraftChapter = 0
    for (const draft of loaded.drafts) {
      const num = readDraftChapterNumber(draft.chapterName) ?? 0
      if (num > maxDraftChapter) maxDraftChapter = num
    }
    effectiveCurrentChapter = Math.max(maxFormal, watermark, statusChapter, maxDraftChapter)
    if (volumeChapterSet && volumeChapterSet.size > 0) {
      effectiveCurrentChapter = Math.max(effectiveCurrentChapter, ...volumeChapterSet)
    }
    if (chapterEnd !== undefined) {
      effectiveCurrentChapter = Math.max(effectiveCurrentChapter, chapterEnd)
    }
  }

  return { volumeChapterSet, hasWindowFilter, chapterInWindow, effectiveCurrentChapter }
}

function compareForeshadowingHealthItems(a: ForeshadowingDebtItem, b: ForeshadowingDebtItem): number {
  const aIsUnscheduled = a.horizon === "unscheduled"
  const bIsUnscheduled = b.horizon === "unscheduled"
  const aRank = a.debtLevel === "critical" && aIsUnscheduled ? 2 : DEBT_RANK[a.debtLevel]
  const bRank = b.debtLevel === "critical" && bIsUnscheduled ? 2 : DEBT_RANK[b.debtLevel]
  if (aRank !== bRank) return aRank - bRank
  if (a.chaptersUntilDue !== undefined && b.chaptersUntilDue !== undefined && a.chaptersUntilDue !== b.chaptersUntilDue) {
    return a.chaptersUntilDue - b.chaptersUntilDue
  }
  if (b.chaptersSincePlanted !== a.chaptersSincePlanted) {
    return b.chaptersSincePlanted - a.chaptersSincePlanted
  }
  return a.id.localeCompare(b.id)
}

function buildForeshadowingTopItem(
  item: ForeshadowingDebtItem,
  includeDetails: boolean,
): ForeshadowingHealthSummary["topItems"][number] {
  return {
    id: item.id,
    name: item.name,
    status: item.status,
    plantedChapter: item.plantedChapter,
    chaptersSincePlanted: item.chaptersSincePlanted,
    debtLevel: item.debtLevel,
    ...(item.horizon !== undefined ? { horizon: item.horizon } : {}),
    ...(item.nextTouchChapter !== undefined ? { nextTouchChapter: item.nextTouchChapter } : {}),
    ...(item.targetPayoffRange !== undefined ? { targetPayoffRange: item.targetPayoffRange } : {}),
    ...(item.chaptersUntilDue !== undefined ? { chaptersUntilDue: item.chaptersUntilDue } : {}),
    ...(includeDetails ? { description: item.description } : {}),
  }
}

export function collectForeshadowingHealth(
  foreshadowingStore: ForeshadowingStore,
  hasWindowFilter: boolean,
  chapterInWindow: (ch: number | null | undefined) => boolean,
  effectiveCurrentChapter: number,
  topK: number,
  includeDetails: boolean,
  buckets: HealthTriggerBuckets,
): ForeshadowingHealthSummary {
  const allItems = Array.isArray(foreshadowingStore.items) ? foreshadowingStore.items : []
  const scopedItems = hasWindowFilter
    ? allItems.filter(
        (item) =>
          chapterInWindow(item.plantedChapter)
          || (Array.isArray(item.advancedChapters) && item.advancedChapters.some((ch) => chapterInWindow(ch)))
          || chapterInWindow(item.resolvedChapter),
      )
    : allItems
  const report: ForeshadowingDebtReport = analyzeForeshadowingDebt(
    { items: scopedItems, lastUpdated: foreshadowingStore.lastUpdated ?? "" },
    effectiveCurrentChapter,
  )
  const sorted = [...report.items].sort(compareForeshadowingHealthItems)
  const scheduledWarningCount = report.items.filter(
    (item) => item.debtLevel === "warning" && item.horizon !== "unscheduled",
  ).length
  const scheduledCriticalCount = report.scheduledCriticalCount ?? report.criticalCount
  const unscheduledCount = report.unscheduledCount ?? 0
  if (scheduledCriticalCount > 0) {
    buckets.p0Triggers.push(`P0:foreshadowing_critical(${scheduledCriticalCount})`)
  } else if (scheduledWarningCount > 0) {
    buckets.p2Triggers.push(`P2:foreshadowing_warning(${scheduledWarningCount})`)
  }
  const unscheduledHintCount = report.items.filter(
    (item) => item.horizon === "unscheduled" && item.debtLevel !== "normal",
  ).length
  const informationalHint =
    unscheduledCount > 0
      ? `存在 ${unscheduledCount} 条未排期存量伏笔（horizon=unscheduled，其中 ${unscheduledHintCount} 条超传统静默期），已按双轨口径与 P0 逾期阻断分离，建议补充 horizon 或 targetPayoffRange。`
      : undefined
  return {
    total: scopedItems.length,
    totalUnresolved: report.totalUnresolved,
    criticalCount: report.criticalCount,
    scheduledCriticalCount,
    unscheduledCount,
    unscheduledHintCount,
    warningCount: report.warningCount,
    debtScore: report.debtScore,
    ...(informationalHint ? { informationalHint } : {}),
    topItems: sorted.slice(0, topK).map((item) => buildForeshadowingTopItem(item, includeDetails)),
  }
}

export function collectChaseDebtHealth(
  sessionStatus: NovelSessionStatus | null,
  subplotBoard: SubplotBoardStore,
  hasWindowFilter: boolean,
  chapterInWindow: (ch: number | null | undefined) => boolean,
  effectiveCurrentChapter: number,
  topK: number,
  includeDetails: boolean,
  buckets: HealthTriggerBuckets,
): ChaseDebtHealthSummary {
  const rawDebts: ChaseDebt[] = Array.isArray(sessionStatus?.chase_debt?.debts)
    ? sessionStatus!.chase_debt!.debts
    : []
  const scopedDebts = hasWindowFilter
    ? rawDebts.filter((d) => chapterInWindow(d.source_chapter) || chapterInWindow(d.due_chapter))
    : rawDebts
  const isDebtOverdue = (d: ChaseDebt) =>
    d.status === "overdue"
    || (d.status === "active" && effectiveCurrentChapter > 0 && d.due_chapter < effectiveCurrentChapter)
  const activeDebtItems = scopedDebts.filter((d) => d.status === "active" || d.status === "overdue")
  const overdueDebtItems = scopedDebts.filter(isDebtOverdue)
  const totalDebtAmount = Math.round(
    activeDebtItems.reduce((sum, d) => sum + (Number.isFinite(d.current_amount) ? d.current_amount : 0), 0) * 100,
  ) / 100

  const rawSubplots: Subplot[] = Array.isArray(subplotBoard.items) ? subplotBoard.items : []
  const scopedSubplots = hasWindowFilter
    ? rawSubplots.filter(
        (s) =>
          chapterInWindow(s.startChapter)
          || chapterInWindow(s.lastSeenChapter)
          || chapterInWindow(s.targetResolutionChapter),
      )
    : rawSubplots
  const activeSubplots = scopedSubplots.filter((s) => s.status === "active" && !s.abandoned)
  const pausedSubplots = scopedSubplots.filter((s) => s.status === "paused" && !s.abandoned)
  const enrichedSubplots = scopedSubplots
    .filter((s) => s.status !== "resolved" && !s.abandoned)
    .map((s) => {
      const overdue = Boolean(
        s.targetResolutionChapter !== undefined
        && effectiveCurrentChapter > 0
        && effectiveCurrentChapter > s.targetResolutionChapter,
      )
      const lastSeen = s.lastSeenChapter ?? s.startChapter
      const dormant = Boolean(
        s.status === "active"
        && effectiveCurrentChapter > 0
        && effectiveCurrentChapter - lastSeen >= SUBPLOT_DORMANT_CHAPTER_GAP,
      )
      return { subplot: s, overdue, dormant }
    })
  const overdueSubplotCount = enrichedSubplots.filter((x) => x.overdue).length
  const dormantSubplotCount = enrichedSubplots.filter((x) => x.dormant).length

  const sortedDebts = [...activeDebtItems].sort((a, b) => {
    const aOver = isDebtOverdue(a) ? 0 : 1
    const bOver = isDebtOverdue(b) ? 0 : 1
    if (aOver !== bOver) return aOver - bOver
    if (b.current_amount !== a.current_amount) return b.current_amount - a.current_amount
    return a.id.localeCompare(b.id)
  })
  const sortedSubplots = [...enrichedSubplots].sort((a, b) => {
    const aScore = (a.overdue ? 0 : 2) + (a.dormant ? 0 : 1)
    const bScore = (b.overdue ? 0 : 2) + (b.dormant ? 0 : 1)
    if (aScore !== bScore) return aScore - bScore
    return a.subplot.startChapter - b.subplot.startChapter || a.subplot.id.localeCompare(b.subplot.id)
  })

  if (overdueDebtItems.length > 0 || overdueSubplotCount > 0 || dormantSubplotCount > 0) {
    buckets.p2Triggers.push(
      `P2:chase_or_subplot_debt(overdueDebts=${overdueDebtItems.length},overdueSubplots=${overdueSubplotCount},dormantSubplots=${dormantSubplotCount})`,
    )
  }

  return {
    activeDebts: activeDebtItems.length,
    overdueDebts: overdueDebtItems.length,
    totalDebtAmount,
    activeSubplots: activeSubplots.length,
    pausedSubplots: pausedSubplots.length,
    overdueSubplots: overdueSubplotCount,
    dormantSubplots: dormantSubplotCount,
    topDebts: sortedDebts.slice(0, topK).map((d) => ({
      id: d.id,
      debtType: d.debt_type,
      status: d.status,
      sourceChapter: d.source_chapter,
      dueChapter: d.due_chapter,
      currentAmount: d.current_amount,
      ...(includeDetails && d.ref ? { ref: d.ref } : {}),
    })),
    topSubplots: sortedSubplots.slice(0, topK).map(({ subplot, overdue, dormant }) => ({
      id: subplot.id,
      title: subplot.title,
      status: subplot.status,
      startChapter: subplot.startChapter,
      ...(subplot.lastSeenChapter !== undefined ? { lastSeenChapter: subplot.lastSeenChapter } : {}),
      ...(subplot.targetResolutionChapter !== undefined
        ? { targetResolutionChapter: subplot.targetResolutionChapter }
        : {}),
      overdue,
      dormant,
      ...(includeDetails ? { summary: subplot.summary } : {}),
    })),
  }
}

export function collectEmotionHealth(
  emotionLedger: EmotionLedgerStore,
  emotionalArcs: EmotionalArcStore,
  hasWindowFilter: boolean,
  chapterInWindow: (ch: number | null | undefined) => boolean,
  emotionBreakerThreshold: number,
  topK: number,
  includeDetails: boolean,
  buckets: HealthTriggerBuckets,
  effectiveCurrentChapter?: number,
  breakerOptions?: EmotionCircuitBreakerOptions,
): EmotionHealthSummary {
  const rawEntries: EmotionLedgerEntry[] = Array.isArray(emotionLedger.entries) ? emotionLedger.entries : []
  const scopedEntries = hasWindowFilter
    ? rawEntries.filter(
        (e) =>
          chapterInWindow(e.lastUpdatedChapter)
          || (Array.isArray(e.history) && e.history.some((h) => chapterInWindow(h.chapter))),
      )
    : rawEntries
  const scopedLedger: EmotionLedgerStore = {
    entries: scopedEntries,
    lastUpdated: emotionLedger.lastUpdated ?? "",
  }
  const rawBeats: EmotionalArcBeat[] = Array.isArray(emotionalArcs.beats) ? emotionalArcs.beats : []
  const scopedBeats = hasWindowFilter ? rawBeats.filter((b) => chapterInWindow(b.chapterNumber)) : rawBeats

  const breakerStatus = getCircuitBreakerStatus(
    scopedLedger,
    emotionBreakerThreshold,
    effectiveCurrentChapter,
    breakerOptions,
  )
  const breakerCheck = checkEmotionCircuitBreaker(
    scopedLedger,
    emotionBreakerThreshold,
    effectiveCurrentChapter,
    breakerOptions,
  )
  const excludedBreakerCharacters = breakerOptions?.excludedCharacterNames
    ? Array.from(breakerOptions.excludedCharacterNames).filter((name) =>
        scopedEntries.some((entry) => entry.characterName.trim() === name.trim()),
      )
    : []
  const topDebt = getTopEmotionalDebt(scopedLedger, topK)

  if (breakerCheck.tripped) {
    buckets.p0Triggers.push(`P0:emotion_circuit_breaker_tripped(threshold=${emotionBreakerThreshold})`)
  } else if (breakerStatus.status === "armed") {
    buckets.p2Triggers.push(`P2:emotion_circuit_breaker_armed(threshold=${emotionBreakerThreshold})`)
  }

  return {
    trackedCharacters: scopedEntries.length,
    arcBeatCount: scopedBeats.length,
    breakerThreshold: emotionBreakerThreshold,
    breakerStatus: breakerStatus.status,
    breakerTripped: breakerCheck.tripped,
    breakerReason: breakerStatus.reason,
    ...(excludedBreakerCharacters.length > 0 ? { excludedBreakerCharacters } : {}),
    lowestNetValue: topDebt.length > 0 ? topDebt[0]!.netValue : null,
    topDebtCharacters: topDebt.map((e) => ({
      characterName: e.characterName,
      netValue: e.netValue,
      valence: e.valence,
      arousal: e.arousal,
      dominance: e.dominance,
      lastUpdatedChapter: e.lastUpdatedChapter,
      historyCount: Array.isArray(e.history) ? e.history.length : 0,
    })),
    ...(includeDetails
      ? {
          recentArcBeats: [...scopedBeats]
            .sort((a, b) => b.chapterNumber - a.chapterNumber)
            .slice(0, topK),
        }
      : {}),
  }
}

export function collectDraftsHealth(
  drafts: ChapterDraft[],
  hasWindowFilter: boolean,
  chapterInWindow: (ch: number | null | undefined) => boolean,
  topK: number,
  includeDetails: boolean,
  buckets: HealthTriggerBuckets,
): DraftsHealthSummary {
  const scopedDrafts = hasWindowFilter
    ? drafts.filter((d) => chapterInWindow(readDraftChapterNumber(d.chapterName)))
    : drafts
  const activeDrafts = scopedDrafts.filter((d) => d.status === "draft")
  let needsGateReviewCount = 0
  let partialCount = 0
  let blockedCount = 0
  let manualReviewCount = 0
  let unassessedCount = 0
  let maxRevisionRound = 0

  const enrichedDrafts = activeDrafts.map((d) => {
    const gateStatus = getDraftGateStatus(d)
    const needsReview = draftNeedsGateReview(d)
    const isPartial = d.partial === true || d.adoptionGate?.status === "partial"
    const revisionRound = d.revisionRound ?? 0
    if (needsReview) needsGateReviewCount += 1
    if (isPartial) partialCount += 1
    if (gateStatus === "blocked") blockedCount += 1
    if (gateStatus === "manual_review") manualReviewCount += 1
    if (gateStatus === "unassessed") unassessedCount += 1
    if (revisionRound > maxRevisionRound) maxRevisionRound = revisionRound
    return {
      draft: d,
      chapterNumber: readDraftChapterNumber(d.chapterName) ?? null,
      gateStatus,
      needsGateReview: needsReview,
      partial: isPartial,
      revisionRound,
    }
  })

  enrichedDrafts.sort((a, b) => {
    const aUrgency = a.gateStatus === "blocked" || a.gateStatus === "manual_review" ? 0 : a.partial || a.needsGateReview ? 1 : 2
    const bUrgency = b.gateStatus === "blocked" || b.gateStatus === "manual_review" ? 0 : b.partial || b.needsGateReview ? 1 : 2
    if (aUrgency !== bUrgency) return aUrgency - bUrgency
    return b.draft.createdAt - a.draft.createdAt || a.draft.id.localeCompare(b.draft.id)
  })

  if (blockedCount > 0 || manualReviewCount > 0) {
    buckets.p0Triggers.push(`P0:drafts_halted(blocked=${blockedCount},manualReview=${manualReviewCount})`)
  } else if (partialCount > 0 || needsGateReviewCount > 0) {
    buckets.p1Triggers.push(`P1:drafts_attention(partial=${partialCount},needsGateReview=${needsGateReviewCount})`)
  }

  return {
    totalDrafts: scopedDrafts.length,
    activeDrafts: activeDrafts.length,
    needsGateReviewCount,
    partialCount,
    blockedCount,
    manualReviewCount,
    unassessedCount,
    maxRevisionRound,
    topDrafts: enrichedDrafts.slice(0, topK).map((entry) => ({
      draftId: entry.draft.id,
      chapterName: entry.draft.chapterName,
      chapterNumber: entry.chapterNumber,
      status: entry.draft.status,
      gateStatus: entry.gateStatus,
      needsGateReview: entry.needsGateReview,
      partial: entry.partial,
      revisionRound: entry.revisionRound,
      ...(includeDetails ? { chars: entry.draft.content.length } : {}),
    })),
  }
}

const CANON_FORESHADOWING_EVIDENCE_RE = /^(?:confiscated|stale|foreshadowing):(.+)$/

function extractForeshadowingIdFromCanonFinding(finding: NovelReviewResult): string | null {
  const evidence = typeof finding.evidence === "string" ? finding.evidence.trim() : ""
  const match = CANON_FORESHADOWING_EVIDENCE_RE.exec(evidence)
  return match?.[1]?.trim() || null
}

async function resolveCanonForeshadowingIndex(
  projectPath: string,
  rawFindings: readonly NovelReviewResult[],
  deps: AuditLongformHealthDeps,
  prefetchedStore: ForeshadowingStore | Promise<ForeshadowingStore> | undefined,
): Promise<ReadonlyMap<string, Foreshadowing>> {
  const hasForeshadowingFinding = rawFindings.some((f) => extractForeshadowingIdFromCanonFinding(f) !== null)
  if (!hasForeshadowingFinding) return new Map()
  let store: ForeshadowingStore | null = null
  try {
    store = prefetchedStore !== undefined ? await prefetchedStore : await deps.loadForeshadowing(projectPath)
  } catch (err) {
    logger.warn("mcp:audit-longform-health", "resolveCanonForeshadowingIndex fallback to empty", {
      projectPath,
      error: errorMessageOf(err),
    })
    return new Map()
  }
  const index = new Map<string, Foreshadowing>()
  for (const item of Array.isArray(store?.items) ? store.items : []) {
    if (item && typeof item.id === "string" && item.id.trim()) {
      index.set(item.id.trim(), item)
    }
  }
  return index
}

function alignCanonForeshadowingFinding(
  finding: NovelReviewResult,
  foreshadowingById: ReadonlyMap<string, Foreshadowing>,
  checkedChapter: number | null,
): NovelReviewResult | null {
  if (checkedChapter === null || foreshadowingById.size === 0) return finding
  const hookId = extractForeshadowingIdFromCanonFinding(finding)
  if (!hookId) return finding
  if (finding.message.includes("关联角色已死亡")) return finding
  const item = foreshadowingById.get(hookId)
  if (!item) return finding
  if (item.status === "resolved" || item.status === "abandoned") return null

  const classified = classifyForeshadowingDebtItem(item, checkedChapter)
  if (classified.horizon === "unscheduled") {
    return finding.severity === "info" ? finding : { ...finding, severity: "info" }
  }
  if (classified.debtLevel === "normal") return null
  if (classified.debtLevel === "warning" && finding.severity === "error") {
    return { ...finding, severity: "warning" }
  }
  return finding
}

export async function collectCanonRiskHealth(
  projectPath: string,
  effectiveCurrentChapter: number,
  hasWindowFilter: boolean,
  chapterInWindow: (ch: number | null | undefined) => boolean,
  topK: number,
  includeDetails: boolean,
  deps: AuditLongformHealthDeps,
  buckets: HealthTriggerBuckets,
  prefetched?: {
    rawFindings?: NovelReviewResult[]
    prefetchedSources?: {
      foreshadowing?: ForeshadowingStore | Promise<ForeshadowingStore>
      subplotBoard?: SubplotBoardStore | Promise<SubplotBoardStore>
    }
  },
): Promise<CanonRiskHealthSummary> {
  const checkedChapter = effectiveCurrentChapter >= 1 ? effectiveCurrentChapter : null
  const rawFindings: NovelReviewResult[] =
    prefetched?.rawFindings !== undefined
      ? prefetched.rawFindings
      : checkedChapter !== null
        ? await safeLoadHealthSource(
            "continuityPreflight",
            "canonRisk",
            () =>
              deps.runContinuityPreflight(
                projectPath,
                checkedChapter,
                prefetched?.prefetchedSources
                  ? {
                      readOnly: true,
                      includeNonBlockingAudit: true,
                      prefetchedSources: prefetched.prefetchedSources,
                    }
                  : {
                      readOnly: true,
                      includeNonBlockingAudit: true,
                    },
              ),
            [],
            buckets.degradedSignals,
          )
        : []

  const foreshadowingById = await resolveCanonForeshadowingIndex(
    projectPath,
    rawFindings,
    deps,
    prefetched?.prefetchedSources?.foreshadowing,
  )
  const filteredFindings: NovelReviewResult[] = []
  for (const f of rawFindings) {
    if (f.evidence === "engine_error" || f.evidence === "audit_error") {
      buckets.degradedSignals.push({
        source: f.evidence,
        section: "canonRisk",
        error: f.message,
      })
      continue
    }
    const findingChapter = f.continuityMeta?.chapter
    if (hasWindowFilter && findingChapter !== undefined && !chapterInWindow(findingChapter)) {
      continue
    }
    const aligned = alignCanonForeshadowingFinding(f, foreshadowingById, checkedChapter)
    if (aligned) filteredFindings.push(aligned)
  }

  const errorCount = filteredFindings.filter((f) => f.severity === "error").length
  const warningCount = filteredFindings.filter((f) => f.severity === "warning").length
  const infoCount = filteredFindings.filter((f) => f.severity === "info").length
  const dataGapCount = filteredFindings.filter(
    (f) => f.evidence === "data_gap" || f.continuityMeta?.subtype === "data_gap",
  ).length

  const sortedFindings = [...filteredFindings].sort((a, b) => {
    const rankDiff = SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity]
    if (rankDiff !== 0) return rankDiff
    return a.message.localeCompare(b.message)
  })

  if (errorCount > 0) {
    buckets.p0Triggers.push(`P0:canon_risk_errors(${errorCount})`)
  } else if (warningCount > 0) {
    buckets.p1Triggers.push(`P1:canon_risk_warnings(${warningCount})`)
  }

  return {
    checkedChapter,
    p0Blocked: errorCount > 0,
    errorCount,
    warningCount,
    infoCount,
    dataGapCount,
    topFindings: sortedFindings.slice(0, topK).map((f) => ({
      severity: f.severity,
      type: f.type,
      message: f.message,
      ...(f.continuityMeta?.chapter !== undefined ? { chapter: f.continuityMeta.chapter } : {}),
      ...(f.continuityMeta?.subtype ? { subtype: f.continuityMeta.subtype } : {}),
      ...(includeDetails
        ? {
            evidence: f.evidence,
            suggestion: f.suggestion,
          }
        : {}),
    })),
  }
}
