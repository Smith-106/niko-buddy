import {
  FORESHADOWING_MAX_CHAPTER,
  type Foreshadowing,
  type ForeshadowingHorizon,
  type ForeshadowingStore,
} from "./foreshadowing-tracker"

export type ForeshadowingActiveDebtLevel = "critical" | "warning" | "normal"
export type ForeshadowingDebtLevel = ForeshadowingActiveDebtLevel | "resolved" | "abandoned"
export type ForeshadowingDebtHorizon = ForeshadowingHorizon | "unscheduled"
export type ForeshadowingCalendarBucket =
  | "overdue"
  | "dueSoon"
  | "dormantLongHorizon"
  | "unscheduled"

export interface HorizonStaleThresholds {
  readonly plantedStale: number
  readonly advancedStale: number
}

export interface ForeshadowingDebtItem {
  id: string
  name: string
  description: string
  status: "planted" | "advanced" | "resolved"
  plantedChapter: number
  lastAdvancedChapter?: number
  chaptersSincePlanted: number
  chaptersSinceAdvanced?: number
  debtLevel: ForeshadowingActiveDebtLevel
  horizon?: ForeshadowingDebtHorizon
  nextTouchChapter?: number
  targetPayoffRange?: [number, number]
  chaptersUntilDue?: number
}

export interface ForeshadowingItemDebtClassification {
  debtLevel: ForeshadowingDebtLevel
  lastAdvancedChapter?: number
  chaptersSincePlanted: number
  chaptersSinceAdvanced?: number
  staleChapters: number
  horizon?: ForeshadowingDebtHorizon
  nextTouchChapter?: number
  targetPayoffRange?: [number, number]
  chaptersUntilDue?: number
}

export interface ForeshadowingDebtReport {
  items: ForeshadowingDebtItem[]
  totalUnresolved: number
  criticalCount: number
  warningCount: number
  scheduledCriticalCount?: number
  unscheduledCount?: number
  unscheduledCriticalCount?: number
  debtScore: number
  thresholds: { plantedStale: number; advancedStale: number; densityLimit: number }
}

export interface ForeshadowingDebtOptions {
  plantedStale?: number
  advancedStale?: number
  densityLimit?: number
}

export interface UpcomingForeshadowingCalendarEntry {
  id: string
  name: string
  description: string
  status: "planted" | "advanced"
  plantedChapter: number
  lastAdvancedChapter?: number
  horizon?: ForeshadowingHorizon
  targetVolume?: number
  targetPayoffRange?: [number, number]
  nextTouchChapter?: number
  dueStart?: number
  dueEnd?: number
  chaptersUntilDue?: number
  debtLevel: ForeshadowingActiveDebtLevel
  bucket: ForeshadowingCalendarBucket
}

export interface UpcomingForeshadowingCalendarReport {
  currentChapter: number
  aheadChapters: number
  overdue: UpcomingForeshadowingCalendarEntry[]
  dueSoon: UpcomingForeshadowingCalendarEntry[]
  dormantLongHorizon: UpcomingForeshadowingCalendarEntry[]
  unscheduled: UpcomingForeshadowingCalendarEntry[]
  activeTotal: number
  overdueCount: number
  dueSoonCount: number
  dormantLongHorizonCount: number
  unscheduledCount: number
}

export const DEFAULT_PLANTED_STALE = 5
export const DEFAULT_ADVANCED_STALE = 10
export const DEFAULT_DENSITY_LIMIT = 5
export const APPROACHING_PAYOFF_WINDOW = 5

/** 分层跨度默认滞留阈值：长线伏笔不再触发 5/10 章误报。 */
export const HORIZON_STALE_DEFAULTS: Readonly<
  Record<ForeshadowingHorizon, HorizonStaleThresholds>
> = {
  micro: { plantedStale: 5, advancedStale: 10 },
  arc: { plantedStale: 20, advancedStale: 30 },
  volume: { plantedStale: 45, advancedStale: 60 },
  epic: { plantedStale: 120, advancedStale: 150 },
}

interface NormalizedScheduleMetadata {
  horizon?: ForeshadowingHorizon
  targetVolume?: number
  nextTouchChapter?: number
  targetPayoffRange?: [number, number]
}

interface ScheduledDebtEvaluation {
  debtLevel: ForeshadowingActiveDebtLevel
  dueStart: number
  dueEnd: number
  chaptersUntilDue: number
  staleChapters: number
}

function isValidHorizon(value: unknown): value is ForeshadowingHorizon {
  return (
    value === "micro" ||
    value === "arc" ||
    value === "volume" ||
    value === "epic"
  )
}

function extractOptionalPositiveInt(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 1) {
    return undefined
  }
  return Math.min(Math.floor(value), FORESHADOWING_MAX_CHAPTER)
}

function extractOptionalPayoffRange(value: unknown): [number, number] | undefined {
  if (!Array.isArray(value) || value.length !== 2) return undefined
  const [rawStart, rawEnd] = value
  if (
    typeof rawStart !== "number" ||
    !Number.isFinite(rawStart) ||
    typeof rawEnd !== "number" ||
    !Number.isFinite(rawEnd)
  ) {
    return undefined
  }
  const start = Math.min(Math.max(1, Math.floor(rawStart)), FORESHADOWING_MAX_CHAPTER)
  const end = Math.min(Math.max(1, Math.floor(rawEnd)), FORESHADOWING_MAX_CHAPTER)
  return start <= end ? [start, end] : [end, start]
}

function extractScheduleMetadata(item: Foreshadowing): NormalizedScheduleMetadata {
  return {
    horizon: isValidHorizon(item.horizon) ? item.horizon : undefined,
    targetVolume: extractOptionalPositiveInt(item.targetVolume),
    nextTouchChapter: extractOptionalPositiveInt(item.nextTouchChapter),
    targetPayoffRange: extractOptionalPayoffRange(item.targetPayoffRange),
  }
}

function evaluateScheduledDebt(
  currentChapter: number,
  nextTouchChapter: number | undefined,
  targetPayoffRange: [number, number] | undefined,
): ScheduledDebtEvaluation {
  const dueStart = nextTouchChapter ?? (targetPayoffRange as [number, number])[0]
  const dueEnd = targetPayoffRange?.[1] ?? dueStart

  if (currentChapter > dueEnd) {
    return {
      debtLevel: "critical",
      dueStart,
      dueEnd,
      chaptersUntilDue: dueEnd - currentChapter,
      staleChapters: currentChapter - dueEnd,
    }
  }

  const debtLevel: ForeshadowingActiveDebtLevel =
    currentChapter >= dueStart - APPROACHING_PAYOFF_WINDOW ? "warning" : "normal"
  return {
    debtLevel,
    dueStart,
    dueEnd,
    chaptersUntilDue: Math.max(0, dueStart - currentChapter),
    staleChapters: 0,
  }
}

function resolveEffectiveStaleThresholds(
  horizon: ForeshadowingHorizon | undefined,
  options?: ForeshadowingDebtOptions,
): HorizonStaleThresholds {
  const basePlanted = options?.plantedStale ?? DEFAULT_PLANTED_STALE
  const baseAdvanced = options?.advancedStale ?? DEFAULT_ADVANCED_STALE
  if (!horizon || horizon === "micro") {
    return { plantedStale: basePlanted, advancedStale: baseAdvanced }
  }
  const horizonDefaults = HORIZON_STALE_DEFAULTS[horizon]
  return {
    plantedStale: Math.max(basePlanted, horizonDefaults.plantedStale),
    advancedStale: Math.max(baseAdvanced, horizonDefaults.advancedStale),
  }
}

function isUnscheduledLegacyMetadata(schedule: NormalizedScheduleMetadata): boolean {
  return (
    schedule.horizon === undefined &&
    schedule.nextTouchChapter === undefined &&
    schedule.targetPayoffRange === undefined
  )
}

function attachScheduleFields<T extends object>(
  target: T,
  schedule: {
    horizon?: ForeshadowingDebtHorizon
    nextTouchChapter?: number
    targetPayoffRange?: [number, number]
  },
  chaptersUntilDue?: number,
): T {
  const fields: Partial<{
    horizon: ForeshadowingDebtHorizon
    nextTouchChapter: number
    targetPayoffRange: [number, number]
    chaptersUntilDue: number
  }> = {}
  if (schedule.horizon !== undefined) fields.horizon = schedule.horizon
  if (schedule.nextTouchChapter !== undefined) fields.nextTouchChapter = schedule.nextTouchChapter
  if (schedule.targetPayoffRange !== undefined) fields.targetPayoffRange = schedule.targetPayoffRange
  if (chaptersUntilDue !== undefined) fields.chaptersUntilDue = chaptersUntilDue
  return Object.assign(target, fields)
}

function normalizePositiveChapter(value: unknown, fallback = 1): number {
  const num = typeof value === "number" ? Math.floor(value) : Number.NaN
  return Number.isFinite(num) && num >= 1 ? num : fallback
}

function extractValidAdvancedChapters(chapters: readonly number[] | null | undefined): number[] {
  if (!Array.isArray(chapters)) return []
  const valid: number[] = []
  for (const ch of chapters) {
    if (typeof ch === "number" && Number.isFinite(ch) && ch >= 1) {
      valid.push(Math.floor(ch))
    }
  }
  return valid
}

/**
 * 结合伏笔记录与可选外部章节锚点计算当前章节水位（至少为 1）。
 * 单一真源：状态总览、伏笔工作台与可视化时间链条共用此水位口径。
 */
export function resolveForeshadowingWatermark(
  items: readonly Foreshadowing[] | null | undefined,
  anchor?: number | null,
): number {
  let maxCh =
    typeof anchor === "number" && Number.isFinite(anchor) && anchor >= 1
      ? Math.floor(anchor)
      : 1
  if (!Array.isArray(items)) return maxCh
  for (const item of items) {
    maxCh = Math.max(maxCh, normalizePositiveChapter(item.plantedChapter, 1))
    for (const ch of extractValidAdvancedChapters(item.advancedChapters)) {
      maxCh = Math.max(maxCh, ch)
    }
    if (item.resolvedChapter !== undefined) {
      maxCh = Math.max(maxCh, normalizePositiveChapter(item.resolvedChapter, 1))
    }
  }
  return maxCh
}

/**
 * 单条伏笔的债务分级单一真源（planted/advanced/resolved/abandoned 全状态覆盖）。
 * - 显式排期（`nextTouchChapter` / `targetPayoffRange`）：逾期（`currentChapter > payoffEnd`）→ `critical`，进入 5 章临近窗 → `warning`，休眠期内 → `normal`
 * - 仅标注长跨度 `horizon`（`arc`/`volume`/`epic`）：使用 `Math.max(base, HORIZON_STALE_DEFAULTS[horizon])` 抑制 5/10 章误报
 * - 未标注的存量伏笔与 `micro`：完全保留旧 5/10 章阈值语义
 * - `resolved` / `abandoned` 已退出活跃伏笔链，`staleChapters = 0`
 */
export function classifyForeshadowingDebtItem(
  item: Foreshadowing,
  currentChapter: number,
  options?: ForeshadowingDebtOptions,
): ForeshadowingItemDebtClassification {
  const chaptersSincePlanted = currentChapter - item.plantedChapter
  const validAdvanced = extractValidAdvancedChapters(item.advancedChapters)
  const lastAdvancedChapter = validAdvanced.length > 0 ? Math.max(...validAdvanced) : undefined
  const chaptersSinceAdvanced =
    lastAdvancedChapter !== undefined ? currentChapter - lastAdvancedChapter : undefined
  const schedule = extractScheduleMetadata(item)

  if (item.status === "resolved" || item.status === "abandoned") {
    return attachScheduleFields(
      {
        debtLevel: item.status,
        lastAdvancedChapter,
        chaptersSincePlanted,
        chaptersSinceAdvanced,
        staleChapters: 0,
      },
      schedule,
    )
  }

  if (schedule.nextTouchChapter !== undefined || schedule.targetPayoffRange !== undefined) {
    const evaluated = evaluateScheduledDebt(
      currentChapter,
      schedule.nextTouchChapter,
      schedule.targetPayoffRange,
    )
    return attachScheduleFields(
      {
        debtLevel: evaluated.debtLevel,
        lastAdvancedChapter,
        chaptersSincePlanted,
        chaptersSinceAdvanced,
        staleChapters: evaluated.staleChapters,
      },
      schedule,
      evaluated.chaptersUntilDue,
    )
  }

  const { plantedStale, advancedStale } = resolveEffectiveStaleThresholds(
    schedule.horizon,
    options,
  )
  let debtLevel: ForeshadowingActiveDebtLevel = "normal"
  if (item.status === "planted" && chaptersSincePlanted >= plantedStale) {
    debtLevel = "critical"
  } else if (
    item.status === "advanced" &&
    chaptersSinceAdvanced !== undefined &&
    chaptersSinceAdvanced >= advancedStale
  ) {
    debtLevel = "warning"
  }

  const staleChapters =
    item.status === "planted"
      ? Math.max(0, chaptersSincePlanted)
      : Math.max(0, chaptersSinceAdvanced ?? chaptersSincePlanted)

  const effectiveHorizon: ForeshadowingDebtHorizon | undefined = isUnscheduledLegacyMetadata(schedule)
    ? "unscheduled"
    : schedule.horizon

  return attachScheduleFields(
    {
      debtLevel,
      lastAdvancedChapter,
      chaptersSincePlanted,
      chaptersSinceAdvanced,
      staleChapters,
    },
    {
      horizon: effectiveHorizon,
      nextTouchChapter: schedule.nextTouchChapter,
      targetPayoffRange: schedule.targetPayoffRange,
    },
  )
}

export function analyzeForeshadowingDebt(
  store: ForeshadowingStore,
  currentChapter: number,
  options?: ForeshadowingDebtOptions,
): ForeshadowingDebtReport {
  const plantedStale = options?.plantedStale ?? DEFAULT_PLANTED_STALE
  const advancedStale = options?.advancedStale ?? DEFAULT_ADVANCED_STALE
  const densityLimit = options?.densityLimit ?? DEFAULT_DENSITY_LIMIT

  // abandoned 视为已退出伏笔链（不再计入活跃债务），与 resolved 等价排除。
  const rawItems = Array.isArray(store?.items) ? store.items : []
  const unresolved = rawItems.filter(
    (item): item is Foreshadowing & { status: "planted" | "advanced" } =>
      item.status === "planted" || item.status === "advanced",
  )

  const items: ForeshadowingDebtItem[] = unresolved.map((item) => {
    const classified = classifyForeshadowingDebtItem(item, currentChapter, {
      plantedStale,
      advancedStale,
      densityLimit,
    })
    const debtLevel: ForeshadowingActiveDebtLevel =
      classified.debtLevel === "critical" || classified.debtLevel === "warning"
        ? classified.debtLevel
        : "normal"

    return attachScheduleFields(
      {
        id: item.id,
        name: item.name,
        description: item.description,
        status: item.status,
        plantedChapter: item.plantedChapter,
        lastAdvancedChapter: classified.lastAdvancedChapter,
        chaptersSincePlanted: classified.chaptersSincePlanted,
        chaptersSinceAdvanced: classified.chaptersSinceAdvanced,
        debtLevel,
      },
      {
        horizon: classified.horizon,
        nextTouchChapter: classified.nextTouchChapter,
        targetPayoffRange: classified.targetPayoffRange,
      },
      classified.chaptersUntilDue,
    )
  })

  const criticalCount = items.filter((item) => item.debtLevel === "critical").length
  const warningCount = items.filter((item) => item.debtLevel === "warning").length
  const unscheduledItems = items.filter((item) => item.horizon === "unscheduled")
  const unscheduledCount = unscheduledItems.length
  const unscheduledCriticalCount = unscheduledItems.filter((item) => item.debtLevel === "critical").length
  const scheduledCriticalCount = criticalCount - unscheduledCriticalCount

  let debtScore = 100
  debtScore -= criticalCount * 15
  debtScore -= warningCount * 5
  debtScore -= Math.max(0, unresolved.length - densityLimit) * 2
  debtScore = Math.max(0, debtScore)

  return {
    items,
    totalUnresolved: unresolved.length,
    criticalCount,
    warningCount,
    scheduledCriticalCount,
    unscheduledCount,
    unscheduledCriticalCount,
    debtScore,
    thresholds: { plantedStale, advancedStale, densityLimit },
  }
}

function buildCalendarEntry(
  item: Foreshadowing & { status: "planted" | "advanced" },
  currentChapter: number,
  aheadChapters: number,
): UpcomingForeshadowingCalendarEntry {
  const schedule = extractScheduleMetadata(item)
  const classified = classifyForeshadowingDebtItem(item, currentChapter)
  const debtLevel: ForeshadowingActiveDebtLevel =
    classified.debtLevel === "critical" || classified.debtLevel === "warning"
      ? classified.debtLevel
      : "normal"

  const entry: UpcomingForeshadowingCalendarEntry = {
    id: item.id,
    name: item.name,
    description: item.description,
    status: item.status,
    plantedChapter: item.plantedChapter,
    lastAdvancedChapter: classified.lastAdvancedChapter,
    debtLevel,
    bucket: "unscheduled",
  }
  if (schedule.targetVolume !== undefined) entry.targetVolume = schedule.targetVolume
  attachScheduleFields(entry, schedule, classified.chaptersUntilDue)

  if (schedule.nextTouchChapter === undefined && schedule.targetPayoffRange === undefined) {
    return entry
  }

  const evaluated = evaluateScheduledDebt(
    currentChapter,
    schedule.nextTouchChapter,
    schedule.targetPayoffRange,
  )
  entry.dueStart = evaluated.dueStart
  entry.dueEnd = evaluated.dueEnd
  entry.chaptersUntilDue = evaluated.chaptersUntilDue

  const horizonEnd = currentChapter + aheadChapters
  if (currentChapter > evaluated.dueEnd) {
    entry.bucket = "overdue"
  } else if (evaluated.dueStart <= horizonEnd || evaluated.dueEnd <= horizonEnd) {
    entry.bucket = "dueSoon"
  } else {
    entry.bucket = "dormantLongHorizon"
  }
  return entry
}

function compareScheduledEntries(
  a: UpcomingForeshadowingCalendarEntry,
  b: UpcomingForeshadowingCalendarEntry,
): number {
  const dueDiff = (a.chaptersUntilDue ?? 0) - (b.chaptersUntilDue ?? 0)
  if (dueDiff !== 0) return dueDiff
  const endDiff = (a.dueEnd ?? 0) - (b.dueEnd ?? 0)
  if (endDiff !== 0) return endDiff
  return a.id.localeCompare(b.id)
}

function compareUnscheduledEntries(
  a: UpcomingForeshadowingCalendarEntry,
  b: UpcomingForeshadowingCalendarEntry,
): number {
  const plantedDiff = a.plantedChapter - b.plantedChapter
  if (plantedDiff !== 0) return plantedDiff
  return a.id.localeCompare(b.id)
}

/**
 * 构建多层级伏笔回收日历（Issue #104-1）：
 * 将活跃伏笔按排期归类为 `overdue` / `dueSoon` / `dormantLongHorizon` / `unscheduled`。
 */
export function buildUpcomingForeshadowingCalendar(
  store: ForeshadowingStore,
  currentChapter: number,
  aheadChapters = 15,
): UpcomingForeshadowingCalendarReport {
  const safeCurrentChapter = normalizePositiveChapter(currentChapter, 1)
  const safeAheadChapters =
    typeof aheadChapters === "number" && Number.isFinite(aheadChapters)
      ? Math.max(0, Math.floor(aheadChapters))
      : 15

  const rawItems = Array.isArray(store?.items) ? store.items : []
  const activeItems = rawItems.filter(
    (item): item is Foreshadowing & { status: "planted" | "advanced" } =>
      item.status === "planted" || item.status === "advanced",
  )

  const overdue: UpcomingForeshadowingCalendarEntry[] = []
  const dueSoon: UpcomingForeshadowingCalendarEntry[] = []
  const dormantLongHorizon: UpcomingForeshadowingCalendarEntry[] = []
  const unscheduled: UpcomingForeshadowingCalendarEntry[] = []

  for (const item of activeItems) {
    const entry = buildCalendarEntry(item, safeCurrentChapter, safeAheadChapters)
    if (entry.bucket === "overdue") overdue.push(entry)
    else if (entry.bucket === "dueSoon") dueSoon.push(entry)
    else if (entry.bucket === "dormantLongHorizon") dormantLongHorizon.push(entry)
    else unscheduled.push(entry)
  }

  overdue.sort(compareScheduledEntries)
  dueSoon.sort(compareScheduledEntries)
  dormantLongHorizon.sort(compareScheduledEntries)
  unscheduled.sort(compareUnscheduledEntries)

  return {
    currentChapter: safeCurrentChapter,
    aheadChapters: safeAheadChapters,
    overdue,
    dueSoon,
    dormantLongHorizon,
    unscheduled,
    activeTotal: activeItems.length,
    overdueCount: overdue.length,
    dueSoonCount: dueSoon.length,
    dormantLongHorizonCount: dormantLongHorizon.length,
    unscheduledCount: unscheduled.length,
  }
}

// ── Issue #214.4：已结案伏笔回收质量闭环评分（防草率口播烂尾，纯确定性增量扩展） ──

export type ResolvedForeshadowingQualityGrade = "S" | "A" | "B" | "C" | "D"

export type ResolvedForeshadowingQualityWarningCode =
  | "shallow_echo"
  | "sparse_echo"
  | "missing_resolved_chapter"
  | "missing_resolution_evidence"
  | "weak_payoff_evidence"
  | "flat_emotion_payoff"

export interface ResolvedChapterEvidenceSnapshot {
  characters?: readonly string[]
  items?: readonly string[]
  events?: readonly string[]
  summary?: string
}

export interface ResolvedForeshadowingQualityOptions {
  /** 回收章正文映射（key 为章号），用于核验人物与核心意象实证出场。 */
  chapterContents?: Readonly<Record<number, string>>
  /** 回收章结构化快照映射（key 为章号），可单独或与正文联合参与实证核验。 */
  chapterSnapshots?: Readonly<Record<number, ResolvedChapterEvidenceSnapshot>>
  /** 章节情绪峰强度映射（支持 0..1、0..10 或 0..100 自动归一化）。 */
  emotionPeaks?: Readonly<Record<number, number>>
  /** 长跨度无中段呼应惩罚阈值，默认 20 章。 */
  longSpanThreshold?: number
}

export interface ResolvedForeshadowingQualityItem {
  id: string
  name: string
  plantedChapter: number
  resolvedChapter: number
  spanChapters: number
  midAdvanceCount: number
  /** 呼应密度分（0..40）。 */
  echoDensityScore: number
  /** 回收章实证覆盖分（0..45）。 */
  evidenceCoverageScore: number
  /** 情绪峰联动分（0..15）。 */
  emotionPeakScore: number
  /** 综合回收质量分（0..100）。 */
  qualityScore: number
  grade: ResolvedForeshadowingQualityGrade
  evidenceAvailable: boolean
  characterCoverage: number
  motifCoverage: number
  evidenceCoverageRatio: number
  emotionPeakNormalized: number | null
  warnings: ResolvedForeshadowingQualityWarningCode[]
  warningMessages: string[]
}

export interface ResolvedForeshadowingQualityReport {
  items: ResolvedForeshadowingQualityItem[]
  resolvedCount: number
  averageQualityScore: number
  lowQualityCount: number
  shallowEchoCount: number
  gradeDistribution: Record<ResolvedForeshadowingQualityGrade, number>
}

const DEFAULT_LONG_SPAN_ECHO_THRESHOLD = 20
const MOTIF_SPLIT_RE = /[\s、,，。；;：:（）()【】\[\]「」『』“”"'—\-·/]+/

function normalizeEmotionPeakValue(raw: number | undefined): number | null {
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw < 0) return null
  if (raw <= 1) return Math.round(raw * 1000) / 1000
  if (raw <= 10) return Math.round((raw / 10) * 1000) / 1000
  return Math.round((Math.min(100, raw) / 100) * 1000) / 1000
}

function extractCoreMotifTokens(item: Foreshadowing): string[] {
  const tokens = new Set<string>()
  const cleanName = item.name.trim()
  if (cleanName.length >= 2) {
    tokens.add(cleanName)
    for (const part of cleanName.split(MOTIF_SPLIT_RE)) {
      if (part.length >= 2) tokens.add(part)
    }
  }
  if (Array.isArray(item.relatedEvents)) {
    for (const ev of item.relatedEvents) {
      const trimmed = ev.trim()
      if (trimmed.length >= 2) tokens.add(trimmed)
    }
  }
  if (tokens.size === 0 && item.description.trim().length >= 2) {
    for (const part of item.description.trim().split(MOTIF_SPLIT_RE)) {
      if (part.length >= 2 && part.length <= 16) {
        tokens.add(part)
        if (tokens.size >= 4) break
      }
    }
  }
  return Array.from(tokens)
}

function buildEvidenceHaystack(
  content: string | undefined,
  snapshot: ResolvedChapterEvidenceSnapshot | undefined,
): { available: boolean; text: string; snapshotNames: Set<string> } {
  const parts: string[] = []
  const snapshotNames = new Set<string>()
  if (typeof content === "string" && content.trim().length > 0) {
    parts.push(content)
  }
  if (snapshot) {
    if (snapshot.summary?.trim()) parts.push(snapshot.summary)
    for (const list of [snapshot.characters, snapshot.items, snapshot.events]) {
      if (!Array.isArray(list)) continue
      for (const entry of list) {
        const trimmed = entry.trim()
        if (trimmed) {
          snapshotNames.add(trimmed)
          parts.push(trimmed)
        }
      }
    }
  }
  return {
    available: parts.length > 0,
    text: parts.join("\n"),
    snapshotNames,
  }
}

function evaluateEchoDensity(
  spanChapters: number,
  midAdvanceCount: number,
  longSpanThreshold: number,
  warnings: ResolvedForeshadowingQualityWarningCode[],
  warningMessages: string[],
): number {
  if (spanChapters > longSpanThreshold) {
    if (midAdvanceCount === 0) {
      warnings.push("shallow_echo")
      warningMessages.push(
        `跨度 ${spanChapters} 章（>${longSpanThreshold}）但中段推进记录为空，存在长期失联后突兀口播回收风险`,
      )
      return 5
    }
    const idealEchoes = Math.max(1, Math.floor(spanChapters / longSpanThreshold))
    const ratio = Math.min(1, midAdvanceCount / idealEchoes)
    const score = Math.round(18 + ratio * 22)
    if (ratio < 0.5) {
      warnings.push("sparse_echo")
      warningMessages.push(
        `跨度 ${spanChapters} 章仅呼应 ${midAdvanceCount} 次（建议至少 ${idealEchoes} 次），铺垫密度偏稀`,
      )
    }
    return score
  }
  return midAdvanceCount > 0 ? 40 : 32
}

function evaluateEvidenceCoverage(
  item: Foreshadowing,
  content: string | undefined,
  snapshot: ResolvedChapterEvidenceSnapshot | undefined,
  warnings: ResolvedForeshadowingQualityWarningCode[],
  warningMessages: string[],
): {
  score: number
  available: boolean
  characterCoverage: number
  motifCoverage: number
  ratio: number
} {
  const haystack = buildEvidenceHaystack(content, snapshot)
  if (!haystack.available) {
    warnings.push("missing_resolution_evidence")
    warningMessages.push("未提供回收章正文或结构化快照，按中性实证分计入")
    return {
      score: 22,
      available: false,
      characterCoverage: 0,
      motifCoverage: 0,
      ratio: 0,
    }
  }

  const characters = Array.isArray(item.relatedCharacters)
    ? item.relatedCharacters.map((c) => c.trim()).filter((c) => c.length > 0)
    : []
  const motifs = extractCoreMotifTokens(item)

  let matchedChars = 0
  for (const chName of characters) {
    if (haystack.snapshotNames.has(chName) || haystack.text.includes(chName)) {
      matchedChars += 1
    }
  }
  let matchedMotifs = 0
  for (const motif of motifs) {
    if (haystack.snapshotNames.has(motif) || haystack.text.includes(motif)) {
      matchedMotifs += 1
    }
  }

  const characterCoverage = characters.length > 0 ? matchedChars / characters.length : 1
  const motifCoverage = motifs.length > 0 ? matchedMotifs / motifs.length : 1
  const ratio =
    characters.length > 0 && motifs.length > 0
      ? Math.round((characterCoverage * 0.5 + motifCoverage * 0.5) * 1000) / 1000
      : characters.length > 0
        ? Math.round(characterCoverage * 1000) / 1000
        : Math.round(motifCoverage * 1000) / 1000

  const score = Math.round(ratio * 45)
  if (ratio < 0.5) {
    warnings.push("weak_payoff_evidence")
    warningMessages.push(
      `回收章实证覆盖率仅 ${Math.round(ratio * 100)}%（人物 ${Math.round(characterCoverage * 100)}% / 意象 ${Math.round(motifCoverage * 100)}%），疑似草率口播烂尾`,
    )
  }

  return {
    score,
    available: true,
    characterCoverage: Math.round(characterCoverage * 1000) / 1000,
    motifCoverage: Math.round(motifCoverage * 1000) / 1000,
    ratio,
  }
}

function evaluateEmotionPeakScore(
  spanChapters: number,
  longSpanThreshold: number,
  peakNormalized: number | null,
  warnings: ResolvedForeshadowingQualityWarningCode[],
  warningMessages: string[],
): number {
  if (peakNormalized === null) return 10
  if (peakNormalized >= 0.7) return 15
  if (peakNormalized >= 0.4) return spanChapters > longSpanThreshold ? 10 : 12
  if (spanChapters > longSpanThreshold) {
    warnings.push("flat_emotion_payoff")
    warningMessages.push(
      `长线伏笔回收章情绪峰强度偏低（${Math.round(peakNormalized * 100)}%），建议绑定卷级或小高潮情绪释放点`,
    )
    return 3
  }
  return 8
}

function gradeFromQualityScore(score: number): ResolvedForeshadowingQualityGrade {
  if (score >= 90) return "S"
  if (score >= 80) return "A"
  if (score >= 65) return "B"
  if (score >= 50) return "C"
  return "D"
}

/**
 * 已结案伏笔「回收质量闭环评分」（Issue #214.4，纯确定性引擎）：
 * 综合呼应密度分（跨度 > 20 章无中段呼应扣分并标 `shallow_echo`）、回收章人物/核心意象实证覆盖率、
 * 与情绪峰联动加权，输出 0–100 `qualityScore`、`grade` 与防烂尾告警。
 */
export function auditResolvedForeshadowingQuality(
  store: ForeshadowingStore,
  options?: ResolvedForeshadowingQualityOptions,
): ResolvedForeshadowingQualityReport {
  const longSpanThreshold = Math.max(
    1,
    Math.floor(options?.longSpanThreshold ?? DEFAULT_LONG_SPAN_ECHO_THRESHOLD),
  )
  const rawItems = Array.isArray(store?.items) ? store.items : []
  const resolvedItems = rawItems.filter((item) => item.status === "resolved")

  const gradeDistribution: Record<ResolvedForeshadowingQualityGrade, number> = {
    S: 0,
    A: 0,
    B: 0,
    C: 0,
    D: 0,
  }

  let scoreSum = 0
  let lowQualityCount = 0
  let shallowEchoCount = 0

  const items: ResolvedForeshadowingQualityItem[] = resolvedItems.map((item) => {
    const warnings: ResolvedForeshadowingQualityWarningCode[] = []
    const warningMessages: string[] = []
    const plantedChapter = normalizePositiveChapter(item.plantedChapter, 1)
    let resolvedChapter: number
    if (
      typeof item.resolvedChapter === "number"
      && Number.isFinite(item.resolvedChapter)
      && item.resolvedChapter >= 1
    ) {
      resolvedChapter = Math.floor(item.resolvedChapter)
    } else {
      resolvedChapter = plantedChapter
      warnings.push("missing_resolved_chapter")
      warningMessages.push("已结案伏笔缺少有效 resolvedChapter 字段，回退按埋设章计")
    }

    const spanChapters = Math.max(0, resolvedChapter - plantedChapter)
    const midAdvances = extractValidAdvancedChapters(item.advancedChapters).filter(
      (ch) => ch > plantedChapter && ch < resolvedChapter,
    )
    const midAdvanceCount = new Set(midAdvances).size

    const echoDensityScore = evaluateEchoDensity(
      spanChapters,
      midAdvanceCount,
      longSpanThreshold,
      warnings,
      warningMessages,
    )
    if (warnings.includes("shallow_echo")) {
      shallowEchoCount += 1
    }

    const evidence = evaluateEvidenceCoverage(
      item,
      options?.chapterContents?.[resolvedChapter],
      options?.chapterSnapshots?.[resolvedChapter],
      warnings,
      warningMessages,
    )

    const emotionPeakNormalized = normalizeEmotionPeakValue(options?.emotionPeaks?.[resolvedChapter])
    const emotionPeakScore = evaluateEmotionPeakScore(
      spanChapters,
      longSpanThreshold,
      emotionPeakNormalized,
      warnings,
      warningMessages,
    )

    const qualityScore = Math.max(
      0,
      Math.min(100, Math.round(echoDensityScore + evidence.score + emotionPeakScore)),
    )
    const grade = gradeFromQualityScore(qualityScore)
    gradeDistribution[grade] += 1
    scoreSum += qualityScore
    if (qualityScore < 65) lowQualityCount += 1

    return {
      id: item.id,
      name: item.name,
      plantedChapter,
      resolvedChapter,
      spanChapters,
      midAdvanceCount,
      echoDensityScore,
      evidenceCoverageScore: evidence.score,
      emotionPeakScore,
      qualityScore,
      grade,
      evidenceAvailable: evidence.available,
      characterCoverage: evidence.characterCoverage,
      motifCoverage: evidence.motifCoverage,
      evidenceCoverageRatio: evidence.ratio,
      emotionPeakNormalized,
      warnings,
      warningMessages,
    }
  })

  return {
    items,
    resolvedCount: items.length,
    averageQualityScore: items.length > 0 ? Math.round((scoreSum / items.length) * 100) / 100 : 0,
    lowQualityCount,
    shallowEchoCount,
    gradeDistribution,
  }
}
