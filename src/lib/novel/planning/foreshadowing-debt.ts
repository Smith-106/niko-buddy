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
